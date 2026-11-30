import Foundation
import os

/// A server stream from `T3RPC.stream`. Values arrive in `Chunk` batches; the
/// client acknowledges a batch (`Ack`) once its values fit in this stream's
/// buffer, so a slow reader holds back the server instead of growing memory.
/// T3's server keeps up to 8 unacknowledged chunks per stream
/// (`apps/server/src/terminal/OutputProtocol.ts`).
///
/// Ending the stream early sends `Interrupt`: cancelling the reading task, or
/// releasing the stream and its iterator before the server finished it.
///
/// This is an `AsyncSequence` of its own rather than an `AsyncThrowingStream`
/// because the Ack has to follow consumption, which a continuation-fed
/// `AsyncThrowingStream` cannot observe.
public struct T3Stream<Element: Sendable>: AsyncSequence, Sendable {
    let mailbox: T3StreamMailbox
    let transform: @Sendable (Data) throws -> Element

    public func makeAsyncIterator() -> Iterator {
        Iterator(mailbox: mailbox, transform: transform)
    }

    public struct Iterator: AsyncIteratorProtocol {
        let mailbox: T3StreamMailbox
        let transform: @Sendable (Data) throws -> Element

        public mutating func next() async throws -> Element? {
            guard let raw = try await mailbox.next() else { return nil }
            return try transform(raw)
        }
    }

    /// Ends the stream from outside its reading task (a view that closed while
    /// its reader waits): the reader's `next()` throws `CancellationError` and
    /// the server is interrupted once.
    public func cancel() { mailbox.cancel() }

    /// The same stream with each value decoded as `T`.
    public func decoded<T: Decodable & Sendable>(as type: T.Type, decoder: JSONDecoder = JSONDecoder()) -> T3Stream<T> where Element == Data {
        let box = T3DecoderBox(decoder)
        return T3Stream<T>(mailbox: mailbox) { data in try box.decode(T.self, from: data) }
    }
}

/// JSONDecoder is not Sendable; each stream owns its decoder and decodes on the
/// reading task, one value at a time.
final class T3DecoderBox: @unchecked Sendable {
    private let decoder: JSONDecoder
    init(_ decoder: JSONDecoder) { self.decoder = decoder }
    func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try decoder.decode(type, from: data)
    }
}

enum T3MailboxOutcome { case value(Data), end, fail(Error), wait }

/// The buffer between `T3RPC`'s reader and one stream's consumer.
/// `T3RPC` holds it weakly; when the consumer lets go, `deinit` reports an
/// unfinished stream so the server is told to stop.
final class T3StreamMailbox: @unchecked Sendable {
    struct State {
        var buffer: [Data] = []
        var head = 0
        var owedAcks = 0
        var terminal: Result<Void, Error>?
        var waiter: CheckedContinuation<Data?, Error>?
        var cancelled = false
    }

    let requestId: String
    let highWater: Int
    private let lock = OSAllocatedUnfairLock(initialState: State())
    /// Sends `count` owed Acks; called outside the lock.
    private let onAck: @Sendable (Int) -> Void
    /// Tells `T3RPC` the consumer is gone or cancelled before the stream ended.
    private let onAbandon: @Sendable () -> Void

    init(requestId: String, highWater: Int, onAck: @escaping @Sendable (Int) -> Void, onAbandon: @escaping @Sendable () -> Void) {
        self.requestId = requestId
        self.highWater = max(1, highWater)
        self.onAck = onAck
        self.onAbandon = onAbandon
    }

    deinit {
        let unfinished = lock.withLock { $0.terminal == nil && !$0.cancelled }
        if unfinished { onAbandon() }
    }

    /// Adds a chunk's values. Returns true when the chunk may be acknowledged
    /// now; otherwise the Ack is owed until the reader drains the buffer.
    func offer(_ values: [Data]) -> Bool {
        typealias Handoff = (CheckedContinuation<Data?, Error>, Data)
        let (ackNow, handoff): (Bool, Handoff?) = lock.withLock { state in
            guard state.terminal == nil, !state.cancelled else { return (false, nil) }
            var values = values[...]
            var handoff: Handoff?
            if let waiter = state.waiter, let first = values.first {
                state.waiter = nil
                handoff = (waiter, first)
                values = values.dropFirst()
            }
            state.buffer.append(contentsOf: values)
            if state.buffer.count - state.head <= highWater && state.owedAcks == 0 {
                return (true, handoff)
            }
            state.owedAcks += 1
            return (false, handoff)
        }
        if let (waiter, value) = handoff { waiter.resume(returning: value) }
        return ackNow
    }

    func finish(_ result: Result<Void, Error>) {
        let waiter: CheckedContinuation<Data?, Error>? = lock.withLock { state in
            guard state.terminal == nil else { return nil }
            state.terminal = result
            state.owedAcks = 0
            defer { state.waiter = nil }
            return state.waiter
        }
        guard let waiter else { return }
        switch result {
        case .success: waiter.resume(returning: nil)
        case .failure(let error): waiter.resume(throwing: error)
        }
    }

    func next() async throws -> Data? {
        if Task.isCancelled {
            cancel()
            throw CancellationError()
        }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let (outcome, acks): (T3MailboxOutcome, Int) = lock.withLock { state in
                    var acks = 0
                    if state.head < state.buffer.count {
                        let value = state.buffer[state.head]
                        state.head += 1
                        if state.head > 64 && state.head * 2 > state.buffer.count {
                            state.buffer.removeFirst(state.head)
                            state.head = 0
                        }
                        if state.owedAcks > 0 && state.buffer.count - state.head <= highWater {
                            acks = state.owedAcks
                            state.owedAcks = 0
                        }
                        return (.value(value), acks)
                    }
                    if state.cancelled { return (.fail(CancellationError()), 0) }
                    switch state.terminal {
                    case .success: return (.end, 0)
                    case .failure(let error): return (.fail(error), 0)
                    case nil:
                        state.waiter = continuation
                        return (.wait, 0)
                    }
                }
                if acks > 0 { onAck(acks) }
                switch outcome {
                case .value(let value): continuation.resume(returning: value)
                case .end: continuation.resume(returning: nil)
                case .fail(let error): continuation.resume(throwing: error)
                case .wait: break
                }
            }
        } onCancel: {
            cancel()
        }
    }

    /// The consumer stopped reading: end the local stream and interrupt the
    /// server once.
    func cancel() {
        let (waiter, abandon): (CheckedContinuation<Data?, Error>?, Bool) = lock.withLock { state in
            guard !state.cancelled else { return (nil, false) }
            state.cancelled = true
            let abandon = state.terminal == nil
            defer { state.waiter = nil }
            return (state.waiter, abandon)
        }
        waiter?.resume(throwing: CancellationError())
        if abandon { onAbandon() }
    }
}

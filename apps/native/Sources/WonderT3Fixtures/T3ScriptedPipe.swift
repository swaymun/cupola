// Diagnostics and tests only. The app compiles this file itself (it does not
// link WonderT3Fixtures) and only under WONDER_DIAGNOSTICS, so Release has no
// scripted pipe: scripts/check-ios-profiles.py rejects its names there.
#if SWIFT_PACKAGE || WONDER_DIAGNOSTICS
import Foundation
import WonderPairing
import os

/// A pipe driven by a script instead of a server, for tests and fixtures.
/// Each `connect()` hands out a new `T3ScriptedConnection`; the script reads
/// what the client sent with `nextSent()` and answers with `deliver(_:)`, or
/// ends the connection with `drop()`.
public final class T3ScriptedPipe: T3Pipe, @unchecked Sendable {
    /// Connections in the order the client opened them.
    public let connections: AsyncStream<T3ScriptedConnection>
    private let connectionSink: AsyncStream<T3ScriptedConnection>.Continuation
    private let failure = OSAllocatedUnfairLock<T3PipeError?>(initialState: nil)

    public init() {
        (connections, connectionSink) = AsyncStream.makeStream(of: T3ScriptedConnection.self)
    }

    /// Makes later `connect()` calls fail (nil lets them succeed again).
    public func failConnects(_ error: T3PipeError?) {
        failure.withLock { $0 = error }
    }

    public func connect() async throws -> any T3PipeConnection {
        if let error = failure.withLock({ $0 }) { throw error }
        let connection = T3ScriptedConnection()
        connectionSink.yield(connection)
        return connection
    }
}

public final class T3ScriptedConnection: T3PipeConnection, @unchecked Sendable {
    public let frames: AsyncThrowingStream<String, Error>
    private let frameSink: AsyncThrowingStream<String, Error>.Continuation

    private struct Outbox {
        var frames: [String] = []
        var waiter: CheckedContinuation<String?, Never>?
        var ended = false
    }
    private let outbox = OSAllocatedUnfairLock(initialState: Outbox())

    init() {
        (frames, frameSink) = AsyncThrowingStream.makeStream(of: String.self)
    }

    public var isClosed: Bool { outbox.withLock { $0.ended } }

    public func send(_ frame: String) {
        let waiter: CheckedContinuation<String?, Never>? = outbox.withLock { box in
            guard !box.ended else { return nil }
            if let waiter = box.waiter {
                box.waiter = nil
                return waiter
            }
            box.frames.append(frame)
            return nil
        }
        waiter?.resume(returning: frame)
    }

    public func close() {
        endOutbox()
        frameSink.finish()
    }

    /// Delivers a server frame to the client.
    public func deliver(_ frame: String) {
        frameSink.yield(frame)
    }

    /// Ends the connection as if the network dropped.
    public func drop(_ error: Error = T3PipeError.closed) {
        endOutbox()
        frameSink.finish(throwing: error)
    }

    private func endOutbox() {
        let waiter: CheckedContinuation<String?, Never>? = outbox.withLock { box in
            box.ended = true
            defer { box.waiter = nil }
            return box.waiter
        }
        waiter?.resume(returning: nil)
    }

    /// The next frame the client sent, or nil once the connection ended and
    /// every sent frame was read. One reader at a time.
    public func nextSent() async -> String? {
        await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
            let ready: String?? = outbox.withLock { box in
                if !box.frames.isEmpty { return .some(box.frames.removeFirst()) }
                if box.ended { return .some(nil) }
                box.waiter = continuation
                return .none
            }
            if case .some(let frame) = ready { continuation.resume(returning: frame) }
        }
    }

    /// The next sent frame decoded as a JSON object.
    public func nextSentMessage() async -> [String: Any]? {
        guard let frame = await nextSent(),
              let object = try? JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any] else { return nil }
        return object
    }
}
#endif

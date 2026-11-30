import Foundation

/// `T3Pipe` over the sealed channel's `t3.socket` (docs/protocol/RPC.md,
/// "T3 socket"): each `connect()` opens one T3 socket on the current sealed
/// connection. The host parses and allow-lists every frame the phone sends;
/// frames from T3 come back unread.
///
/// The pipe follows the sealed connection's lifetime: `rpc` returns the
/// current signed-in connection, a socket ends when its connection does
/// (`SealedRPCFailure.closed`), and `T3RPC`'s next call connects again,
/// opening a socket on whichever connection `rpc` then returns. A host without
/// the `t3Socket` capability fails `connect()` without being called.
public struct T3SocketPipe: T3Pipe {
    public typealias Connection = @Sendable () async throws -> SealedRPC
    private let rpc: Connection
    private let approvals: T3ApprovalSigner?

    /// `approvals` signs `runtime-request.respond` with the device key; without
    /// it the host refuses approvals and answers (`approval_signature_required`).
    public init(rpc: @escaping Connection, approvals: T3ApprovalSigner? = nil) {
        self.rpc = rpc
        self.approvals = approvals
    }

    public init(_ rpc: SealedRPC, approvals: T3ApprovalSigner? = nil) {
        self.init(rpc: { rpc }, approvals: approvals)
    }

    /// The app's pipe: each socket opens on `api`'s current sealed connection
    /// to `origin` (`PairingAPI.sealedConnection` reuses an open one and signs
    /// in again after a drop), and approvals are signed with the device key.
    public init(api: PairingAPI, origin: String, credential: Credential, pin: String, sign: @escaping SealedRPC.Sign) {
        self.init(rpc: { try await api.sealedConnection(origin: origin, credential: credential, pin: pin, sign: sign) },
                  approvals: T3ApprovalSigner(sign: sign))
    }

    public func connect() async throws -> any T3PipeConnection {
        try await open()
    }

    /// `connect()` with the socket's own type.
    public func open() async throws -> T3SocketConnection {
        let rpc = try await self.rpc()
        do {
            let (id, frames) = try await rpc.t3Open()
            return T3SocketConnection(rpc: rpc, id: id, frames: frames, approvals: approvals)
        } catch let error as CancellationError {
            throw error
        } catch T3SocketFailure.unavailable {
            throw T3PipeError.connectFailed("This computer can't open chats this way yet.")
        } catch SealedRPCFailure.refused(_, let message) {
            throw T3PipeError.connectFailed(message)
        } catch {
            throw T3PipeError.connectFailed(String(describing: error))
        }
    }
}

/// One T3 socket. Frames go out in call order and pipeline: each is sealed
/// and queued behind the previous one without waiting for its answer (at most
/// `SealedRPC.t3InFlightLimit` `t3.send` calls in flight per connection). A
/// refused frame is reported on `refusals` and the socket stays open; any
/// other send failure ends `frames` with its error.
public final class T3SocketConnection: T3PipeConnection, @unchecked Sendable {
    public let id: String
    public let frames: AsyncThrowingStream<String, Error>
    /// Frames the host refused (or the phone, for size or a failed signature),
    /// with the Request's id: that request gets no `Exit`, so `T3RPC` fails it
    /// with the refusal's message.
    public let refusals: AsyncStream<T3SocketRefusal>?

    private let rpc: SealedRPC
    private let approvals: T3ApprovalSigner?
    private let refused: AsyncStream<T3SocketRefusal>.Continuation
    private let lock = NSLock()
    private var queue: [String] = []
    private var draining = false
    private var closed = false

    static let unsignedMessage = "This device couldn't sign the answer. Try again."

    init(rpc: SealedRPC, id: String, frames: AsyncThrowingStream<String, Error>, approvals: T3ApprovalSigner?) {
        self.rpc = rpc
        self.id = id
        self.frames = frames
        self.approvals = approvals
        let (refusals, refused) = AsyncStream.makeStream(of: T3SocketRefusal.self, bufferingPolicy: .bufferingNewest(SealedRPC.t3BufferLimit))
        self.refusals = refusals
        self.refused = refused
    }

    deinit { refused.finish() }

    public func send(_ frame: String) {
        let start: Bool = lock.withLock {
            guard !closed else { return false }
            queue.append(frame)
            defer { draining = true }
            return !draining
        }
        if start { Task { await drain() } }
    }

    /// Stops taking frames, queues the ones already taken, then closes the
    /// socket: `frames` ends without an error and nothing more arrives.
    public func close() {
        let now: Bool = lock.withLock {
            defer { closed = true }
            return !closed && !draining
        }
        if now { closeSocket() }
    }

    private func closeSocket() {
        refused.finish()
        let rpc = rpc, id = id
        Task { await rpc.t3Close(id) }
    }

    /// The next queued frame; nil when the queue is empty, after which the
    /// drain ends, closing the socket when `close()` came meanwhile.
    private func next() -> (frame: String?, close: Bool) {
        lock.withLock {
            guard !queue.isEmpty else { draining = false; return (nil, closed) }
            return (queue.removeFirst(), false)
        }
    }

    private func drain() async {
        while true {
            let (queued, close) = next()
            guard var frame = queued else {
                if close { closeSocket() }
                return
            }
            if let approvals, T3ApprovalSigner.needsSignature(frame) {
                do {
                    guard let credential = await rpc.signedIn else { throw SealedRPCFailure.closed }
                    frame = try await approvals.signed(frame, credential: credential)
                } catch {
                    refuse(T3SocketRefusal(requestId: Self.requestId(frame), code: -32001, message: Self.unsignedMessage))
                    continue
                }
            }
            let sent = frame, refused = refused
            await rpc.t3Post(id, frame: frame) { [weak self] error in
                guard let error else { return }
                if var refusal = error as? T3SocketRefusal {
                    refusal.requestId = Self.requestId(sent)
                    refused.yield(refusal)
                } else {
                    // `t3Post` already ended `frames` with this error.
                    self?.stop()
                }
            }
        }
    }

    private func refuse(_ refusal: T3SocketRefusal) { refused.yield(refusal) }

    private func stop() {
        lock.withLock { closed = true; queue = [] }
        refused.finish()
    }

    /// The `id` of a Request frame.
    static func requestId(_ frame: String) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any],
              object["_tag"] as? String == "Request" else { return nil }
        return object["id"] as? String
    }
}

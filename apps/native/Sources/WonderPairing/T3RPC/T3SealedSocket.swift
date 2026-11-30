import Foundation

// The phone's side of `t3.socket` (docs/protocol/RPC.md, "T3 socket"): T3
// Code's own frames inside the sealed connection. `SealedRPC` keeps one
// `T3SocketTable` and hands `t3.frame`/`t3.closed` notifications to
// `routeT3`; everything else about the sockets lives here.

/// What the host's `t3Socket` capability promises. Absent on hosts that do
/// not serve it: the phone then keeps its current routes.
public struct T3SocketCapability: Sendable, Equatable {
    public let orchestrationProtocol: Int
    /// The allow-list this connection gets: `phone` or `browser`.
    public let deviceKind: String
    /// The largest frame the phone sends, assembled.
    public let maxInboundFrameBytes: Int
    /// The largest frame T3 sends, assembled from `t3.frame` parts.
    public let maxOutboundFrameBytes: Int
    public let maxSockets: Int

    /// The spec's values, each bounding what a host advertises: the phone never
    /// sends a frame the host would refuse for size, nor holds more of one from
    /// T3 than the body budget it reads anywhere else.
    static let inboundLimit = 256 * 1024
    static let outboundLimit = SealedBudget.decodedBody

    init?(_ value: Any?) {
        guard let object = value as? [String: Any] else { return nil }
        orchestrationProtocol = object["orchestrationProtocol"] as? Int ?? 2
        deviceKind = object["deviceKind"] as? String ?? "phone"
        maxInboundFrameBytes = min(max(object["maxInboundFrameBytes"] as? Int ?? Self.inboundLimit, 1), Self.inboundLimit)
        maxOutboundFrameBytes = min(max(object["maxOutboundFrameBytes"] as? Int ?? Self.outboundLimit, 1), Self.outboundLimit)
        maxSockets = object["maxSockets"] as? Int ?? 4
    }
}

/// Why a T3 socket's frames ended with an error. A dropped sealed connection
/// ends them with `SealedRPCFailure.closed`.
public enum T3SocketFailure: Error, Equatable, Sendable {
    /// The host does not advertise `t3Socket`.
    case unavailable
    /// `t3.closed`: T3's socket ended (`1006` dropped, `1009` frame too large,
    /// `1012` the host restarted T3 on purpose).
    case closed(code: Int, reason: String)
    /// T3 sent a frame past `maxOutboundFrameBytes`.
    case frameTooLarge
    /// The socket's reader fell behind by more than `SealedRPC.t3BufferLimit`
    /// frames. The socket is closed rather than losing a frame.
    case overflow
}

/// A frame the host (or the phone, for size) refused. Nothing of it reached T3
/// and the socket stays open; the caller fails the request it was sending
/// with `message`.
public struct T3SocketRefusal: Error, Equatable, Sendable {
    /// The refused Request's `id`, when the frame was a Request.
    public var requestId: String?
    public let code: Int
    public let message: String

    public init(requestId: String? = nil, code: Int, message: String) {
        self.requestId = requestId
        self.code = code
        self.message = message
    }

    static let tooLargeCode = -32013
    static let tooLargeMessage = "This message is too large to send."
    /// The spec's per-frame refusals (its refusal table). Any other error on
    /// `t3.send` (`socket_not_open`, `socket_closed`, busy, a deadline) means
    /// the frame's fate is unknown or the socket is gone, so it ends the socket.
    static let codes: Set<Int> = [-32003, -32602, -32001, -32012, -32009, -32013]
}

/// One open T3 socket's inbound side: whole frames, joined from their parts.
struct T3SocketInbox {
    let frames: AsyncThrowingStream<String, Error>.Continuation
    var partial = ""
    var partialBytes = 0
}

/// A sealed connection's T3 sockets.
struct T3SocketTable {
    /// Open sockets, by the host's id.
    var sockets: [String: T3SocketInbox] = [:]
    /// Notifications for a socket whose `t3.open` answer is still on its way.
    var early: [String: [(method: String, params: [String: Any])]] = [:]
    var earlyOverflow: Set<String> = []
    var opening = 0
    /// `t3.send` calls awaiting their answer, and senders waiting for room.
    var inFlight = 0
    var waitingForRoom: [CheckedContinuation<Void, Never>] = []

    /// The connection ended: every socket ends without a notification.
    mutating func endAll() {
        for socket in sockets.values { socket.frames.finish(throwing: SealedRPCFailure.closed) }
        let waiting = waitingForRoom
        self = T3SocketTable()
        for sender in waiting { sender.resume() }
    }
}

extension SealedRPC {
    /// Frames one socket holds for a reader that has not taken them. T3
    /// streams wait for an `Ack` per chunk, so a reader this far behind is stuck.
    static let t3BufferLimit = 512
    /// Notifications held for sockets whose `t3.open` answer has not been read.
    static let t3EarlyLimit = 64
    /// `t3.send` calls in flight at once, across this connection's sockets:
    /// half the host's 32, leaving room for every other call.
    static let t3InFlightLimit = 16
    /// `t3.send` parts: at most this many UTF-8 bytes of frame text, and at most
    /// `t3PartEscapedBytes` once escaped as a JSON string, so every call fits
    /// `SealedBudget.request` with its envelope.
    static let t3PartBytes = 128 * 1024
    static let t3PartEscapedBytes = 176 * 1024

    /// Opens a socket to the host's T3 server, answering with the host's socket
    /// id and T3's frames, whole, in T3's order. The frames end after
    /// `t3Close`, and with an error when the socket or the connection ends
    /// (`T3SocketFailure`, `SealedRPCFailure.closed`). Throws
    /// `T3SocketFailure.unavailable` on a host without `t3Socket`, without
    /// calling it, and the host's refusal (`-32103` while T3 is starting,
    /// `-32092` past `maxSockets`).
    public func t3Open() async throws -> (id: String, frames: AsyncThrowingStream<String, Error>) {
        guard t3Socket != nil else { throw T3SocketFailure.unavailable }
        t3.opening += 1
        defer {
            t3.opening -= 1
            if t3.opening == 0 { t3.early = [:]; t3.earlyOverflow = [] }
        }
        struct Opened: Decodable { let id: String }
        let id = try JSONDecoder().decode(Opened.self, from: try await call("t3.open", params: Data("{}".utf8))).id
        guard !ended else { throw SealedRPCFailure.closed }
        let (frames, continuation) = AsyncThrowingStream.makeStream(of: String.self, throwing: Error.self,
                                                                   bufferingPolicy: .bufferingOldest(Self.t3BufferLimit))
        continuation.onTermination = { [weak self] _ in Task { await self?.t3Close(id) } }
        t3.sockets[id] = T3SocketInbox(frames: continuation)
        if t3.earlyOverflow.remove(id) != nil {
            endT3(id, throwing: T3SocketFailure.overflow)
        } else {
            for held in t3.early.removeValue(forKey: id) ?? [] { deliverT3(held.method, held.params) }
        }
        return (id, frames)
    }

    /// Queues one T3 message on socket `id`, in parts when it is long, behind
    /// every frame queued before it. Returns once it is sealed and queued,
    /// without waiting for the host's answers (the host keeps the order it
    /// read them in), so frames pipeline. `answered` runs on this actor once:
    /// nil when the host wrote the frame to T3, a `T3SocketRefusal` when it
    /// (or the phone, for size) refused it and the socket stays open. Any
    /// other failure (the socket or connection ended, busy, no answer by the
    /// deadline) also ends the socket's frames, since later frames may already
    /// have gone out of order.
    func t3Post(_ id: String, frame: String, answered: @escaping (Error?) -> Void) async {
        guard let capability = t3Socket else { return answered(T3SocketFailure.unavailable) }
        guard t3.sockets[id] != nil else { return answered(SealedRPCFailure.closed) }
        guard frame.utf8.count <= capability.maxInboundFrameBytes else {
            return answered(T3SocketRefusal(code: T3SocketRefusal.tooLargeCode, message: T3SocketRefusal.tooLargeMessage))
        }
        let parts = Self.t3Parts(frame)
        // The frame's outcome is its first failing part's, or the last part's.
        var outstanding = parts.count
        var failure: Error?
        let partAnswered: (Result<Data, Error>) -> Void = { result in
            self.t3.inFlight = max(self.t3.inFlight - 1, 0)
            if !self.t3.waitingForRoom.isEmpty { self.t3.waitingForRoom.removeFirst().resume() }
            if case .failure(let error) = result, failure == nil {
                if case SealedRPCFailure.refused(let code, let message) = error, T3SocketRefusal.codes.contains(code) {
                    // The host discards a refused frame and its later parts
                    // until the last, which this frame always sends.
                    failure = T3SocketRefusal(code: code, message: message)
                } else {
                    failure = error
                    self.endT3(id, throwing: error)
                }
            }
            outstanding -= 1
            if outstanding == 0 { answered(failure) }
        }
        for (index, part) in parts.enumerated() {
            while t3.inFlight >= Self.t3InFlightLimit, !ended {
                await withCheckedContinuation { t3.waitingForRoom.append($0) }
            }
            var params: [String: Any] = ["id": id, "frame": String(part)]
            if index < parts.count - 1 { params["more"] = true }
            t3.inFlight += 1
            post("t3.send", params: try? JSONSerialization.data(withJSONObject: params), answered: partAnswered)
        }
    }

    /// Sends one T3 message and waits for the host's answer: `t3Post` for a
    /// caller that wants the outcome.
    public func t3Send(_ id: String, frame: String) async throws {
        final class Outcome {
            var error: Error??
            var waiter: CheckedContinuation<Error?, Never>?
        }
        let outcome = Outcome()
        await t3Post(id, frame: frame) { error in
            if let waiter = outcome.waiter { waiter.resume(returning: error) } else { outcome.error = .some(error) }
        }
        let error: Error? = if let known = outcome.error { known } else {
            await withCheckedContinuation { outcome.waiter = $0 }
        }
        if let error { throw error }
    }

    /// Closes socket `id`: its frames end without an error and nothing more
    /// arrives for it. Does nothing for a socket that already ended.
    public func t3Close(_ id: String) async {
        guard let socket = t3.sockets.removeValue(forKey: id) else { return }
        socket.frames.finish()
        _ = try? await call("t3.close", params: JSONSerialization.data(withJSONObject: ["id": id]))
    }

    /// Splits a frame between Unicode scalars into parts that each fit one
    /// `t3.send` call: by UTF-8 size, and by size once JSON escapes it
    /// (Foundation escapes `/` too; a control character can take six bytes).
    static func t3Parts(_ frame: String) -> [Substring] {
        // Escaping takes a byte to at most six.
        guard frame.utf8.count > t3PartBytes || frame.utf8.count * 6 > t3PartEscapedBytes else { return [frame[...]] }
        var parts: [Substring] = []
        var start = frame.startIndex
        var bytes = 0, escaped = 0
        let scalars = frame.unicodeScalars
        var index = scalars.startIndex
        while index != scalars.endIndex {
            let scalar = scalars[index]
            let size = String(scalar).utf8.count
            let escape: Int = switch scalar {
            case "\"", "\\", "/": 2
            case _ where scalar.value < 0x20: 6
            default: size
            }
            if bytes + size > t3PartBytes || escaped + escape > t3PartEscapedBytes {
                parts.append(frame[start..<index])
                start = index
                bytes = 0; escaped = 0
            }
            bytes += size; escaped += escape
            index = scalars.index(after: index)
        }
        parts.append(frame[start...])
        return parts
    }

    /// A `t3.frame` or `t3.closed` notification.
    func routeT3(_ method: String, _ params: [String: Any]) {
        guard let id = params["id"] as? String else { return }
        guard t3.sockets[id] == nil else { return deliverT3(method, params) }
        // A socket whose open answer is still being read; any other id was
        // closed by the phone, and nothing for it follows.
        guard t3.opening > 0, !t3.earlyOverflow.contains(id) else { return }
        if t3.early.values.reduce(0, { $0 + $1.count }) >= Self.t3EarlyLimit {
            t3.early[id] = nil
            t3.earlyOverflow.insert(id)
        } else {
            t3.early[id, default: []].append((method, params))
        }
    }

    private func deliverT3(_ method: String, _ params: [String: Any]) {
        guard let id = params["id"] as? String, var socket = t3.sockets[id], let capability = t3Socket else { return }
        if method == "t3.closed" {
            t3.sockets[id] = nil
            socket.frames.finish(throwing: T3SocketFailure.closed(code: params["code"] as? Int ?? 1006,
                                                                  reason: params["reason"] as? String ?? ""))
            return
        }
        guard method == "t3.frame", let text = params["frame"] as? String else { return }
        socket.partialBytes += text.utf8.count
        guard socket.partialBytes <= capability.maxOutboundFrameBytes else {
            return endT3(id, throwing: T3SocketFailure.frameTooLarge)
        }
        socket.partial += text
        guard params["more"] as? Bool != true else {
            t3.sockets[id] = socket
            return
        }
        let frame = socket.partial
        socket.partial = ""; socket.partialBytes = 0
        t3.sockets[id] = socket
        switch socket.frames.yield(frame) {
        case .enqueued: break
        case .dropped: endT3(id, throwing: T3SocketFailure.overflow)
        case .terminated: endT3(id, throwing: SealedRPCFailure.closed)
        @unknown default: break
        }
    }

    /// Ends socket `id`'s frames with `error` and closes it on the host.
    private func endT3(_ id: String, throwing error: Error) {
        guard let socket = t3.sockets.removeValue(forKey: id) else { return }
        socket.frames.finish(throwing: error)
        guard !ended else { return }
        post("t3.close", params: try? JSONSerialization.data(withJSONObject: ["id": id])) { _ in }
    }
}

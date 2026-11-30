import Foundation

/// A typed failure from a T3 RPC: the handler failed with an error from the
/// method's `error` schema (`Exit` → `Failure` → `Fail`). `tag` is the error's
/// `_tag`, such as `OrchestrationV2GetThreadProjectionError`.
public struct T3Failure: Sendable, Equatable, CustomStringConvertible {
    public let tag: String?
    public let message: String?
    /// The encoded error, for decoding into a contract type.
    public let raw: Data

    public func decode<E: Decodable>(_ type: E.Type, decoder: JSONDecoder = JSONDecoder()) throws -> E {
        try decoder.decode(type, from: raw)
    }

    public var description: String {
        [tag, message].compactMap { $0 }.joined(separator: ": ")
    }
}

public enum T3RPCError: Error, Sendable, Equatable, CustomStringConvertible {
    /// The method failed with one of its declared errors.
    case failure(T3Failure)
    /// The server died handling the request (`Die`), or reported a defect that
    /// ends every request on the connection (`Defect`). Unknown method tags
    /// arrive this way: "Unknown request tag: …".
    case defect(String)
    /// The server interrupted the request.
    case interrupted
    /// The transport refused the request before it reached T3 (the sealed
    /// `t3.socket`'s allow-list or approval signature); `message` is for the
    /// person. The connection stays up.
    case refused(code: Int, message: String)
    /// The connection ended before the request did. Streams resume by
    /// subscribing again (T3's subscriptions take `afterSequence`).
    case disconnected(String)
    /// No frame arrived within the ping timeout; the connection was closed.
    case pingTimeout
    /// `close()` was called; this client takes no more requests.
    case closed
    /// A frame for this request did not match Effect RPC's JSON shapes.
    case malformed(String)

    public var description: String {
        switch self {
        case .failure(let failure): return "T3 failure \(failure)"
        case .defect(let text): return "T3 defect: \(text)"
        case .interrupted: return "T3 request interrupted"
        case .refused(_, let message): return message
        case .disconnected(let reason): return "T3 connection lost: \(reason)"
        case .pingTimeout: return "T3 connection timed out"
        case .closed: return "T3 client closed"
        case .malformed(let text): return "T3 malformed frame: \(text)"
        }
    }

    /// Ends because of the connection, not the request: subscribe or call again.
    public var isConnectionLoss: Bool {
        switch self {
        case .disconnected, .pingTimeout: return true
        default: return false
        }
    }
}

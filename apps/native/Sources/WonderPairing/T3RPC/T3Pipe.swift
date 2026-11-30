import Foundation

/// A byte pipe that carries T3's Effect RPC JSON frames: one text frame per
/// message (or a JSON array of messages). The app uses the sealed `t3.socket`;
/// development uses `T3WebSocketPipe` against a loopback T3 server; tests and
/// fixtures use `T3ScriptedPipe` (WonderT3Fixtures, never in Release).
///
/// Each `connect()` opens a fresh connection. `T3RPC` calls it again to
/// reconnect after a drop, so a pipe is a connection factory.
public protocol T3Pipe: Sendable {
    func connect() async throws -> any T3PipeConnection
}

/// One open connection. `frames` yields server text frames in order and
/// finishes when the connection ends: normally after `close()`, with an error
/// when it dropped.
public protocol T3PipeConnection: Sendable {
    var frames: AsyncThrowingStream<String, Error> { get }
    /// Enqueues a client frame. Frames go out in call order. A failed write
    /// surfaces as `frames` ending with an error, not here.
    func send(_ frame: String)
    func close()
    /// Request frames the transport refused before they reached T3, each
    /// with its Request id: the sealed `t3.socket` refuses frames outside the
    /// device's allow-list or without a valid approval signature. Such a
    /// request gets no `Exit`, so `T3RPC` fails it with the refusal. Nil for
    /// pipes that pass every frame on.
    var refusals: AsyncStream<T3SocketRefusal>? { get }
}

extension T3PipeConnection {
    public var refusals: AsyncStream<T3SocketRefusal>? { nil }
}

public enum T3PipeError: Error, Equatable, Sendable {
    /// The pipe ended before it opened, or the server refused the upgrade.
    case connectFailed(String)
    case closed
}

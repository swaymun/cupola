import Foundation
import os

/// A plain WebSocket to a T3 server's `/ws`, for development against a fork
/// server on loopback. The app reaches T3 through the sealed `t3.socket`
/// instead; nothing in the app uses this pipe.
///
/// T3 authenticates the upgrade with `Authorization: Bearer …` (or a
/// `wsTicket` query parameter) and refuses clients without
/// `orchestrationProtocol=2` with HTTP 426.
public struct T3WebSocketPipe: T3Pipe {
    public let url: URL
    public let headers: [String: String]
    /// T3 thread snapshots can be several megabytes; URLSession's default
    /// limit is 1 MiB. The sealed channel's response limit is 16 MB.
    public let maximumMessageSize: Int

    public init(url: URL, headers: [String: String] = [:], maximumMessageSize: Int = 16 * 1024 * 1024) {
        self.url = url
        self.headers = headers
        self.maximumMessageSize = maximumMessageSize
    }

    /// `ws://host:port/ws?orchestrationProtocol=2` with a bearer token.
    public static func loopback(port: Int, bearerToken: String, host: String = "127.0.0.1") -> T3WebSocketPipe {
        var components = URLComponents()
        components.scheme = "ws"
        components.host = host
        components.port = port
        components.path = "/ws"
        components.queryItems = [URLQueryItem(name: "orchestrationProtocol", value: "2")]
        return T3WebSocketPipe(url: components.url!, headers: ["Authorization": "Bearer \(bearerToken)"])
    }

    public func connect() async throws -> any T3PipeConnection {
        let connection = T3WebSocketConnection()
        var request = URLRequest(url: url)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        try await connection.open(request: request, maximumMessageSize: maximumMessageSize)
        return connection
    }
}

final class T3WebSocketConnection: NSObject, T3PipeConnection, URLSessionWebSocketDelegate, @unchecked Sendable {
    let frames: AsyncThrowingStream<String, Error>
    private let frameSink: AsyncThrowingStream<String, Error>.Continuation
    private struct State {
        var session: URLSession?
        var task: URLSessionWebSocketTask?
        var opening: CheckedContinuation<Void, Error>?
        var ended = false
    }
    private let state = OSAllocatedUnfairLock(initialState: State())

    override init() {
        (frames, frameSink) = AsyncThrowingStream.makeStream(of: String.self)
        super.init()
    }

    func open(request: URLRequest, maximumMessageSize: Int) async throws {
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = maximumMessageSize
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let ended = state.withLock { state in
                    if state.ended { return true }
                    state.session = session
                    state.task = task
                    state.opening = continuation
                    return false
                }
                if ended {
                    session.invalidateAndCancel()
                    return continuation.resume(throwing: T3PipeError.connectFailed("cancelled"))
                }
                task.resume()
            }
        } onCancel: {
            self.end(T3PipeError.connectFailed("cancelled"))
        }
        receiveNext(task)
    }

    func send(_ frame: String) {
        guard let task = state.withLock({ $0.ended ? nil : $0.task }) else { return }
        task.send(.string(frame)) { [weak self] error in
            if let error { self?.end(error) }
        }
    }

    func close() {
        let task = state.withLock { $0.ended ? nil : $0.task }
        task?.cancel(with: .normalClosure, reason: nil)
        end(nil)
    }

    private func receiveNext(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(.string(let text)):
                self.frameSink.yield(text)
                self.receiveNext(task)
            case .success(.data(let data)):
                self.frameSink.yield(String(decoding: data, as: UTF8.self))
                self.receiveNext(task)
            case .success:
                self.receiveNext(task)
            case .failure(let error):
                self.end(error)
            }
        }
    }

    /// Ends the connection once: fails a pending open, finishes `frames`
    /// (normally for nil) and invalidates the session.
    private func end(_ error: Error?) {
        let (first, opening, session): (Bool, CheckedContinuation<Void, Error>?, URLSession?) = state.withLock { state in
            guard !state.ended else { return (false, nil, nil) }
            state.ended = true
            defer { state.opening = nil }
            return (true, state.opening, state.session)
        }
        guard first else { return }
        opening?.resume(throwing: T3PipeError.connectFailed(error.map { "\($0)" } ?? "closed"))
        if let error { frameSink.finish(throwing: error) } else { frameSink.finish() }
        session?.invalidateAndCancel()
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        let opening = state.withLock { state in
            defer { state.opening = nil }
            return state.opening
        }
        opening?.resume()
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        end(closeCode == .normalClosure ? nil : T3PipeError.connectFailed("closed with code \(closeCode.rawValue)"))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let response = task.response as? HTTPURLResponse, !(200..<300).contains(response.statusCode), response.statusCode != 101 {
            end(T3PipeError.connectFailed("HTTP \(response.statusCode)"))
        } else {
            end(error)
        }
    }
}

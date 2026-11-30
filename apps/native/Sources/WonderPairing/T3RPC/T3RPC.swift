import Foundation

/// A client for T3 Code's Effect RPC JSON wire (`RpcSerialization.layerJson`,
/// T3's `apps/server/src/ws.ts`), over any `T3Pipe`.
///
/// Client frames: `Request {id, tag, payload, headers}`, `Ack {requestId}` (one
/// per received `Chunk`), `Interrupt {requestId}`, `Ping`. Server frames:
/// `Chunk {requestId, values}`, `Exit {requestId, exit}`, `Defect {defect}`,
/// `Pong`. Anything else is ignored and reported as `.ignoredFrame`.
///
/// A dropped connection ends every open call and stream with
/// `T3RPCError.disconnected`; the next call reconnects. Subscribers resume by
/// subscribing again with their last `afterSequence`; `events` says when.
public actor T3RPC {
    public struct Options: Sendable {
        /// How often to send `Ping` while connected; nil turns the heartbeat off.
        public var pingInterval: Duration?
        /// With the heartbeat on, the connection is closed when no frame has
        /// arrived for this long.
        public var pingTimeout: Duration
        /// Values a stream buffers before it stops acknowledging chunks.
        public var streamBuffer: Int

        public init(pingInterval: Duration? = .seconds(10), pingTimeout: Duration = .seconds(25), streamBuffer: Int = 64) {
            self.pingInterval = pingInterval
            self.pingTimeout = pingTimeout
            self.streamBuffer = streamBuffer
        }
    }

    public enum Event: Sendable, Equatable {
        case connected(generation: Int)
        case disconnected(generation: Int, error: T3RPCError)
        /// A frame that is not an Effect RPC server message, or names no open
        /// request. `kind` is its `_tag`, or "unparsable".
        case ignoredFrame(kind: String)
    }

    /// Connection changes and ignored frames, newest kept when nobody reads.
    public nonisolated let events: AsyncStream<Event>
    private let eventSink: AsyncStream<Event>.Continuation

    private let pipe: any T3Pipe
    private let options: Options
    private var connection: (any T3PipeConnection)?
    private var generation = 0
    private var connecting: Task<any T3PipeConnection, Error>?
    private var isClosed = false
    private var nextRequestId = 0
    private var calls: [String: CheckedContinuation<Data, Error>] = [:]
    private var streams: [String: WeakMailbox] = [:]
    private var pings: [PendingPing] = []
    private var lastInbound = ContinuousClock.now
    private var readerTask: Task<Void, Never>?
    private var refusalTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?

    private struct WeakMailbox { weak var mailbox: T3StreamMailbox? }
    private enum PendingPing {
        case heartbeat
        case caller(CheckedContinuation<Void, Error>)
    }

    public init(pipe: any T3Pipe, options: Options = Options()) {
        self.pipe = pipe
        self.options = options
        (events, eventSink) = AsyncStream.makeStream(of: Event.self, bufferingPolicy: .bufferingNewest(64))
    }

    deinit {
        connection?.close()
        readerTask?.cancel()
        refusalTask?.cancel()
        heartbeatTask?.cancel()
        eventSink.finish()
    }

    // MARK: Calls

    /// A unary call. Returns the encoded success value (`null` for void).
    public func call(_ tag: String, payload: some Encodable & Sendable, headers: [(String, String)] = []) async throws -> Data {
        try await call(tag, payloadJSON: Self.encode(payload), headers: headers)
    }

    public func call<Response: Decodable & Sendable>(
        _ tag: String,
        payload: some Encodable & Sendable,
        headers: [(String, String)] = [],
        as type: Response.Type
    ) async throws -> Response {
        let data = try await call(tag, payload: payload, headers: headers)
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw T3RPCError.malformed("\(tag) success: \(error)") }
    }

    /// A unary call with an already encoded payload.
    public func call(_ tag: String, payloadJSON: Data, headers: [(String, String)] = []) async throws -> Data {
        try await ensureConnected()
        let id = makeRequestId()
        let frame = try Self.requestFrame(id: id, tag: tag, payloadJSON: payloadJSON, headers: headers)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
                if Task.isCancelled { return continuation.resume(throwing: CancellationError()) }
                guard let connection else {
                    return continuation.resume(throwing: T3RPCError.disconnected("connection lost before sending"))
                }
                calls[id] = continuation
                connection.send(frame)
            }
        } onCancel: {
            Task { await self.cancelCall(id) }
        }
    }

    /// A streaming call. The stream ends at the server's `Exit`, throws its
    /// failure, or throws `.disconnected` when the connection drops.
    public func stream(_ tag: String, payload: some Encodable & Sendable, headers: [(String, String)] = []) async throws -> T3Stream<Data> {
        try await stream(tag, payloadJSON: Self.encode(payload), headers: headers)
    }

    public func stream(_ tag: String, payloadJSON: Data, headers: [(String, String)] = []) async throws -> T3Stream<Data> {
        try await ensureConnected()
        guard let connection else { throw T3RPCError.disconnected("connection lost before sending") }
        let id = makeRequestId()
        let frame = try Self.requestFrame(id: id, tag: tag, payloadJSON: payloadJSON, headers: headers)
        let generation = self.generation
        let mailbox = T3StreamMailbox(
            requestId: id,
            highWater: options.streamBuffer,
            onAck: { [weak self] count in
                Task { await self?.sendAcks(id, count: count, generation: generation) }
            },
            onAbandon: { [weak self] in
                Task { await self?.abandonStream(id, generation: generation) }
            }
        )
        streams[id] = WeakMailbox(mailbox: mailbox)
        connection.send(frame)
        return T3Stream(mailbox: mailbox) { $0 }
    }

    /// Sends `Ping` and returns the round trip to its `Pong`.
    public func ping() async throws -> Duration {
        try await ensureConnected()
        let start = ContinuousClock.now
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            guard let connection else {
                return continuation.resume(throwing: T3RPCError.disconnected("connection lost before sending"))
            }
            pings.append(.caller(continuation))
            connection.send(Self.pingFrame)
        }
        return ContinuousClock.now - start
    }

    // MARK: Connection

    /// Opens the pipe now instead of on the first call.
    public func connect() async throws {
        try await ensureConnected()
    }

    /// Drops the current connection (ending its calls and streams with
    /// `.disconnected`) and opens a new one.
    public func reconnect() async throws {
        if let connection {
            connection.close()
            connectionLost(generation: generation, error: .disconnected("reconnect requested"))
        }
        try await ensureConnected()
    }

    /// Ends every call and stream with `.closed` and refuses new ones.
    public func close() {
        guard !isClosed else { return }
        isClosed = true
        connection?.close()
        connecting?.cancel()
        failAll(.closed)
        connection = nil
        readerTask?.cancel()
        refusalTask?.cancel()
        heartbeatTask?.cancel()
        eventSink.finish()
    }

    public var isConnected: Bool { connection != nil }

    private func ensureConnected() async throws {
        while true {
            if isClosed { throw T3RPCError.closed }
            if connection != nil { return }
            if let connecting {
                try await finishConnecting(connecting)
                continue
            }
            let pipe = self.pipe
            let task = Task { try await pipe.connect() }
            connecting = task
            try await finishConnecting(task)
        }
    }

    /// Waits for `task` and installs its connection once, whichever caller
    /// resumes first. A finished task's `value` returns without suspending, so
    /// a waiter that only looped back would spin on the actor before the
    /// caller that started the task could install it.
    private func finishConnecting(_ task: Task<any T3PipeConnection, Error>) async throws {
        let opened: any T3PipeConnection
        do {
            opened = try await task.value
        } catch {
            if connecting == task { connecting = nil }
            throw Self.connectError(error)
        }
        guard connecting == task else { return }
        connecting = nil
        if isClosed {
            opened.close()
            throw T3RPCError.closed
        }
        install(opened)
    }

    private static func connectError(_ error: Error) -> T3RPCError {
        (error as? T3RPCError) ?? .disconnected("connect failed: \(error)")
    }

    private func install(_ opened: any T3PipeConnection) {
        generation += 1
        let generation = self.generation
        connection = opened
        lastInbound = .now
        readerTask = Task { [weak self] in
            do {
                for try await frame in opened.frames {
                    guard let self else { return }
                    await self.receive(frame, generation: generation)
                }
                await self?.connectionLost(generation: generation, error: .disconnected("connection closed"))
            } catch {
                await self?.connectionLost(generation: generation, error: .disconnected("\(error)"))
            }
        }
        if let refusals = opened.refusals {
            refusalTask = Task { [weak self] in
                for await refusal in refusals {
                    guard let self else { return }
                    await self.refused(refusal, generation: generation)
                }
            }
        }
        if let interval = options.pingInterval {
            heartbeatTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: interval)
                    guard let self, await self.heartbeat(generation: generation) else { return }
                }
            }
        }
        eventSink.yield(.connected(generation: generation))
    }

    private func heartbeat(generation: Int) -> Bool {
        guard generation == self.generation, let connection, !Task.isCancelled else { return false }
        if ContinuousClock.now - lastInbound > options.pingTimeout {
            connection.close()
            connectionLost(generation: generation, error: .pingTimeout)
            return false
        }
        pings.append(.heartbeat)
        connection.send(Self.pingFrame)
        return true
    }

    private func connectionLost(generation: Int, error: T3RPCError) {
        guard generation == self.generation, connection != nil else { return }
        connection = nil
        readerTask?.cancel()
        refusalTask?.cancel()
        heartbeatTask?.cancel()
        readerTask = nil
        refusalTask = nil
        heartbeatTask = nil
        failAll(error)
        eventSink.yield(.disconnected(generation: generation, error: error))
    }

    private func failAll(_ error: T3RPCError) {
        let pendingCalls = calls
        let pendingStreams = streams
        let pendingPings = pings
        calls = [:]
        streams = [:]
        pings = []
        for continuation in pendingCalls.values { continuation.resume(throwing: error) }
        for entry in pendingStreams.values { entry.mailbox?.finish(.failure(error)) }
        for case .caller(let continuation) in pendingPings { continuation.resume(throwing: error) }
    }

    // MARK: Cancellation and flow control

    private func cancelCall(_ id: String) {
        guard let continuation = calls.removeValue(forKey: id) else { return }
        connection?.send(Self.controlFrame("Interrupt", requestId: id))
        continuation.resume(throwing: CancellationError())
    }

    private func abandonStream(_ id: String, generation: Int) {
        guard generation == self.generation, streams.removeValue(forKey: id) != nil else { return }
        connection?.send(Self.controlFrame("Interrupt", requestId: id))
    }

    private func sendAcks(_ id: String, count: Int, generation: Int) {
        guard generation == self.generation, streams[id] != nil, let connection else { return }
        for _ in 0..<count { connection.send(Self.controlFrame("Ack", requestId: id)) }
    }

    // MARK: Receiving

    /// A request the transport refused: it never reached T3, so it gets no
    /// `Exit`; fail it with the refusal.
    private func refused(_ refusal: T3SocketRefusal, generation: Int) {
        guard generation == self.generation, let id = refusal.requestId else { return }
        let error = T3RPCError.refused(code: refusal.code, message: refusal.message)
        if let continuation = calls.removeValue(forKey: id) {
            continuation.resume(throwing: error)
        } else if let entry = streams.removeValue(forKey: id) {
            entry.mailbox?.finish(.failure(error))
        }
    }

    private func receive(_ frame: String, generation: Int) {
        guard generation == self.generation else { return }
        lastInbound = .now
        guard let parsed = try? JSONSerialization.jsonObject(with: Data(frame.utf8), options: [.fragmentsAllowed]) else {
            eventSink.yield(.ignoredFrame(kind: "unparsable"))
            return
        }
        if let batch = parsed as? [Any] {
            for message in batch { handle(message) }
        } else {
            handle(parsed)
        }
    }

    private func handle(_ message: Any) {
        guard let message = message as? [String: Any], let tag = message["_tag"] as? String else {
            eventSink.yield(.ignoredFrame(kind: "unparsable"))
            return
        }
        switch tag {
        case "Pong":
            guard !pings.isEmpty else { return }
            if case .caller(let continuation) = pings.removeFirst() { continuation.resume() }
        case "Chunk":
            guard let id = Self.requestId(message["requestId"]), let values = message["values"] as? [Any] else {
                return ignored(tag)
            }
            handleChunk(id: id, values: values, tag: tag)
        case "Exit":
            guard let id = Self.requestId(message["requestId"]), let exit = message["exit"] as? [String: Any] else {
                return ignored(tag)
            }
            handleExit(id: id, exit: exit, tag: tag)
        case "Defect":
            // Effect's client ends every request on a Defect; the connection stays.
            failAll(.defect(Self.text(message["defect"])))
        default:
            ignored(tag)
        }
    }

    private func handleChunk(id: String, values: [Any], tag: String) {
        guard let entry = streams[id] else { return ignored(tag) }
        guard let mailbox = entry.mailbox else {
            streams[id] = nil
            connection?.send(Self.controlFrame("Interrupt", requestId: id))
            return
        }
        let encoded: [Data]
        do {
            encoded = try values.map { try JSONSerialization.data(withJSONObject: $0, options: [.fragmentsAllowed]) }
        } catch {
            streams[id] = nil
            connection?.send(Self.controlFrame("Interrupt", requestId: id))
            mailbox.finish(.failure(T3RPCError.malformed("chunk values: \(error)")))
            return
        }
        if mailbox.offer(encoded) {
            connection?.send(Self.controlFrame("Ack", requestId: id))
        }
    }

    private func handleExit(id: String, exit: [String: Any], tag: String) {
        let outcome = Self.decodeExit(exit)
        if let continuation = calls.removeValue(forKey: id) {
            continuation.resume(with: outcome)
        } else if let entry = streams.removeValue(forKey: id) {
            entry.mailbox?.finish(outcome.map { _ in () })
        } else {
            ignored(tag)
        }
    }

    private func ignored(_ kind: String) {
        eventSink.yield(.ignoredFrame(kind: kind))
    }

    // MARK: Wire encoding

    private func makeRequestId() -> String {
        nextRequestId += 1
        return String(nextRequestId)
    }

    static let pingFrame = #"{"_tag":"Ping"}"#

    static func controlFrame(_ tag: String, requestId: String) -> String {
        #"{"_tag":"\#(tag)","requestId":\#(jsonString(requestId))}"#
    }

    static func requestFrame(id: String, tag: String, payloadJSON: Data, headers: [(String, String)]) throws -> String {
        guard let payload = String(data: payloadJSON, encoding: .utf8) else {
            throw T3RPCError.malformed("payload is not UTF-8 JSON")
        }
        let headerList = headers.map { "[\(jsonString($0.0)),\(jsonString($0.1))]" }.joined(separator: ",")
        return #"{"_tag":"Request","id":\#(jsonString(id)),"tag":\#(jsonString(tag)),"payload":\#(payload),"headers":[\#(headerList)]}"#
    }

    static func encode(_ payload: some Encodable) throws -> Data {
        do { return try JSONEncoder().encode(payload) }
        catch { throw T3RPCError.malformed("payload: \(error)") }
    }

    private static func jsonString(_ value: String) -> String {
        // A JSON string literal via the encoder, so every escape is right.
        (try? String(data: JSONEncoder().encode(value), encoding: .utf8)) ?? "\"\""
    }

    private static func requestId(_ value: Any?) -> String? {
        if let string = value as? String { return string }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }

    private static func text(_ value: Any?) -> String {
        if let string = value as? String { return string }
        guard let value, let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]) else {
            return "unknown defect"
        }
        return String(decoding: data, as: UTF8.self)
    }

    /// Effect's encoded `Exit`: `{_tag: "Success", value}` or
    /// `{_tag: "Failure", cause: [{_tag: "Fail", error} | {_tag: "Die", defect} | {_tag: "Interrupt"}]}`.
    static func decodeExit(_ exit: [String: Any]) -> Result<Data, Error> {
        switch exit["_tag"] as? String {
        case "Success":
            let value = exit["value"] ?? NSNull()
            do { return .success(try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])) }
            catch { return .failure(T3RPCError.malformed("exit value: \(error)")) }
        case "Failure":
            let causes = (exit["cause"] as? [[String: Any]]) ?? []
            if let fail = causes.first(where: { $0["_tag"] as? String == "Fail" }) {
                let error = fail["error"] ?? NSNull()
                let raw = (try? JSONSerialization.data(withJSONObject: error, options: [.fragmentsAllowed])) ?? Data("null".utf8)
                let object = error as? [String: Any]
                return .failure(T3RPCError.failure(T3Failure(
                    tag: object?["_tag"] as? String,
                    message: object?["message"] as? String,
                    raw: raw
                )))
            }
            if let die = causes.first(where: { $0["_tag"] as? String == "Die" }) {
                return .failure(T3RPCError.defect(text(die["defect"])))
            }
            if causes.contains(where: { $0["_tag"] as? String == "Interrupt" }) {
                return .failure(T3RPCError.interrupted)
            }
            return .failure(T3RPCError.malformed("failure without a known cause"))
        default:
            return .failure(T3RPCError.malformed("exit without Success or Failure"))
        }
    }
}

/// The payload for methods that take none (`payload: null` on the wire).
public struct T3NoPayload: Encodable, Sendable {
    public init() {}
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encodeNil()
    }
}

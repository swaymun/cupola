import Foundation
import XCTest
@testable import WonderPairing
import WonderT3Fixtures

/// The Effect RPC JSON wire contract `T3RPC` speaks to T3 Code's server
/// (t3code@24e77473, `RpcSerialization.layerJson` in `apps/server/src/ws.ts`).
///
/// Vectors marked "T3 test" are copied from T3's own tests at that commit:
/// - `apps/server/src/terminal/OutputProtocol.test.ts:59-83` (Request, Chunk, Ack, Interrupt)
/// - `packages/client-runtime/src/connection/outdatedHostUpdate.test.ts:130-151` (Chunk, Exit Success)
/// Vectors marked "recorded" were sent by that server, built from a scratch
/// clone and run on loopback with a throwaway home, on 2026-11-15.
final class T3RPCTests: XCTestCase {
    // T3 test: outdatedHostUpdate.test.ts:144-151
    static let exitSuccess = #"{"_tag":"Exit","requestId":"%ID%","exit":{"_tag":"Success","value":{"targetVersion":"0.0.46","method":"boot-service","updateId":"update-1"}}}"#
    // T3 test: outdatedHostUpdate.test.ts:130-137
    static let progressChunk = #"{"_tag":"Chunk","requestId":"%ID%","values":[{"type":"progress","stage":"downloading"}]}"#
    // Recorded: orchestration.getThreadProjection for an unknown thread.
    static let typedFailure = #"{"_tag":"Exit","requestId":"%ID%","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestrationV2GetThreadProjectionError","threadId":"nope","message":"Failed to load orchestration V2 thread nope","cause":{"name":"OrchestratorProjectionError","message":"Failed to load orchestration projection for thread nope.","cause":{"name":"ProjectionStoreThreadNotFoundError","message":"No orchestration projection exists for thread nope."}}}}]}}"#
    // Recorded: a request whose tag the server does not know.
    static let unknownTagDefect = #"{"_tag":"Exit","requestId":"%ID%","exit":{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Unknown request tag: no.such.method"}]}}"#
    // Recorded: the Exit after the client interrupted orchestration.subscribeShell.
    static let interruptedExit = #"{"_tag":"Exit","requestId":"%ID%","exit":{"_tag":"Failure","cause":[{"_tag":"Interrupt","fiberId":1666}]}}"#

    static func frame(_ template: String, id: String) -> String {
        template.replacingOccurrences(of: "%ID%", with: id)
    }

    /// Callers that start together both get the connection (the chat store
    /// subscribes the chat list and an open chat at once on a cold start).
    /// Before the fix the second caller spun on the actor forever.
    func testConcurrentFirstCallsShareOneConnection() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            async let first: Void = rpc.connect()
            async let second: Void = rpc.connect()
            _ = try await (first, second)
            let connected = await rpc.isConnected
            XCTAssertTrue(connected)
            _ = pipe
        }
    }

    // MARK: Unary

    func testUnaryCallSendsEffectRequestAndResolvesOnExitSuccess() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            let call = Task {
                try await rpc.call("server.updateServer", payload: T3NoPayload(), headers: [("x-trace", "a\"b")], as: UpdateResult.self)
            }
            let connection = try await firstConnection(pipe)
            let request = try await nextMessage(connection)
            // T3 test shape: { _tag: "Request", id: "1", tag, payload: null, headers: [] }
            XCTAssertEqual(request["_tag"] as? String, "Request")
            XCTAssertEqual(request["tag"] as? String, "server.updateServer")
            XCTAssertTrue(request["payload"] is NSNull)
            XCTAssertEqual(request["headers"] as? [[String]], [["x-trace", "a\"b"]])
            let id = try XCTUnwrap(request["id"] as? String)

            connection.deliver(T3RPCTests.frame(T3RPCTests.exitSuccess, id: id))
            let result = try await call.value
            XCTAssertEqual(result, UpdateResult(targetVersion: "0.0.46", method: "boot-service", updateId: "update-1"))
        }
    }

    func testTypedFailureAndDefectsReachTheCaller() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            let missing = Task { try await rpc.call("orchestration.getThreadProjection", payload: ["threadId": "nope"]) }
            let connection = try await firstConnection(pipe)
            let first = try await nextMessage(connection)
            let unknown = Task { try await rpc.call("no.such.method", payload: [String: String]()) }
            let second = try await nextMessage(connection)
            XCTAssertEqual((first["payload"] as? [String: String])?["threadId"], "nope")

            // Replies out of order, as the recorded server sent them.
            connection.deliver(T3RPCTests.frame(T3RPCTests.unknownTagDefect, id: try XCTUnwrap(second["id"] as? String)))
            connection.deliver(T3RPCTests.frame(T3RPCTests.typedFailure, id: try XCTUnwrap(first["id"] as? String)))

            do {
                _ = try await missing.value
                XCTFail("expected a typed failure")
            } catch let T3RPCError.failure(failure) {
                XCTAssertEqual(failure.tag, "OrchestrationV2GetThreadProjectionError")
                XCTAssertEqual(failure.message, "Failed to load orchestration V2 thread nope")
                struct Contract: Decodable { let _tag: String; let threadId: String }
                XCTAssertEqual(try failure.decode(Contract.self).threadId, "nope")
            }
            do {
                _ = try await unknown.value
                XCTFail("expected a defect")
            } catch {
                XCTAssertEqual(error as? T3RPCError, .defect("Unknown request tag: no.such.method"))
            }

            // A Defect frame ends every open request, as Effect's client does.
            let pending = Task { try await rpc.call("server.getConfig", payload: T3NoPayload()) }
            _ = try await nextMessage(connection)
            connection.deliver(#"{"_tag":"Defect","defect":{"message":"boom"}}"#)
            do {
                _ = try await pending.value
                XCTFail("expected a defect")
            } catch {
                XCTAssertEqual(error as? T3RPCError, .defect(#"{"message":"boom"}"#))
            }
        }
    }

    // MARK: Streams

    func testStreamYieldsChunksAcksEachBatchAndEndsOnExit() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            let stream = try await rpc.stream("orchestration.subscribeShell", payload: ShellInput())
            let connection = try await firstConnection(pipe)
            let request = try await nextMessage(connection)
            XCTAssertEqual(request["payload"] as? [String: Int], [:])
            let id = try XCTUnwrap(request["id"] as? String)

            connection.deliver(T3RPCTests.frame(T3RPCTests.progressChunk, id: id))
            let ack = try await nextMessage(connection)
            XCTAssertEqual(ack["_tag"] as? String, "Ack")
            XCTAssertEqual(ack["requestId"] as? String, id)

            // A frame may carry a JSON array of messages (Effect's json parser).
            let batch = #"[{"_tag":"Chunk","requestId":"\#(id)","values":[{"kind":"synchronized"},{"kind":"snapshot-required"}]},{"_tag":"Exit","requestId":"\#(id)","exit":{"_tag":"Success","value":null}}]"#
            connection.deliver(batch)
            let secondAck = try await nextMessage(connection)
            XCTAssertEqual(secondAck["_tag"] as? String, "Ack")

            struct Item: Decodable, Sendable { let type: String?; let kind: String? }
            var seen: [String] = []
            for try await item in stream.decoded(as: Item.self) {
                seen.append(item.type ?? item.kind ?? "?")
            }
            XCTAssertEqual(seen, ["progress", "synchronized", "snapshot-required"])
        }
    }

    func testAckWaitsUntilTheReaderDrainsAFullBuffer() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient(streamBuffer: 1)
            let stream = try await rpc.stream("orchestration.subscribeThread", payload: ["threadId": "t1"])
            let connection = try await firstConnection(pipe)
            let id = try await nextId(connection)

            connection.deliver(#"{"_tag":"Chunk","requestId":"\#(id)","values":[1,2,3]}"#)
            // Nothing was read, so the chunk stays unacknowledged: the next
            // frame out is this Ping, not an Ack.
            let ping = Task { try await rpc.ping() }
            let next = try await nextMessage(connection)
            XCTAssertEqual(next["_tag"] as? String, "Ping")
            connection.deliver(#"{"_tag":"Pong"}"#)
            _ = try await ping.value

            var iterator = stream.makeAsyncIterator()
            let firstValue = try await iterator.next()
            XCTAssertEqual(firstValue, Data("1".utf8))
            let notYet = Task { try await rpc.ping() }
            let tag = try await nextMessage(connection)["_tag"] as? String
            XCTAssertEqual(tag, "Ping")
            connection.deliver(#"{"_tag":"Pong"}"#)
            _ = try await notYet.value

            let secondValue = try await iterator.next()
            XCTAssertEqual(secondValue, Data("2".utf8))
            let ack = try await nextMessage(connection)
            XCTAssertEqual(ack["_tag"] as? String, "Ack")
            XCTAssertEqual(ack["requestId"] as? String, id)
        }
    }

    // MARK: Cancellation

    func testCancellingTheReaderOrTheCallSendsInterrupt() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            let stream = try await rpc.stream("orchestration.subscribeShell", payload: ShellInput())
            let connection = try await firstConnection(pipe)
            let streamId = try await nextId(connection)

            let reader = Task {
                var count = 0
                for try await _ in stream { count += 1 }
                return count
            }
            connection.deliver(T3RPCTests.frame(T3RPCTests.progressChunk, id: streamId))
            let tag = try await nextMessage(connection)["_tag"] as? String
            XCTAssertEqual(tag, "Ack")
            reader.cancel()
            let interrupt = try await nextMessage(connection)
            XCTAssertEqual(interrupt["_tag"] as? String, "Interrupt")
            XCTAssertEqual(interrupt["requestId"] as? String, streamId)
            do {
                _ = try await reader.value
                XCTFail("expected cancellation")
            } catch {
                XCTAssertTrue(error is CancellationError, "\(error)")
            }
            // The server's Exit for the interrupted stream is then ignored.
            connection.deliver(T3RPCTests.frame(T3RPCTests.interruptedExit, id: streamId))

            let call = Task { try await rpc.call("git.status", payload: ["cwd": "/tmp"]) }
            let callId = try await nextId(connection)
            call.cancel()
            let callInterrupt = try await nextMessage(connection)
            XCTAssertEqual(callInterrupt["_tag"] as? String, "Interrupt")
            XCTAssertEqual(callInterrupt["requestId"] as? String, callId)
            do {
                _ = try await call.value
                XCTFail("expected cancellation")
            } catch {
                XCTAssertTrue(error is CancellationError, "\(error)")
            }

            // Releasing an unfinished stream interrupts it too.
            var released: T3Stream<Data>? = try await rpc.stream("orchestration.subscribeShell", payload: ShellInput())
            let releasedId = try await nextId(connection)
            XCTAssertNotNil(released)
            released = nil
            let releasedInterrupt = try await nextMessage(connection)
            XCTAssertEqual(releasedInterrupt["_tag"] as? String, "Interrupt")
            XCTAssertEqual(releasedInterrupt["requestId"] as? String, releasedId)
        }
    }

    // MARK: Scripted server

    /// The shared fixture recipes (T3ScriptedServer) speak the same wire: the
    /// shell snapshot arrives through `orchestration.subscribeShell`, decodes
    /// with the generated contracts, and a pushed `thread.updated` follows it.
    func testScriptedServerServesTheRecipeShellOverTheWire() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            let recipe = try XCTUnwrap(T3FixtureRecipe(names: "all"))
            XCTAssertNil(T3FixtureRecipe(names: "projects,typo"))
            let server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)

            let stream = try await rpc.stream(T3ScriptedServer.shellTag, payload: T3SubscribeShellInput(requestCompletionMarker: true))
            var items = stream.decoded(as: T3ShellStreamItem.self).makeAsyncIterator()
            guard case .snapshot(let snapshot)? = try await items.next() else { return XCTFail("expected the snapshot first") }
            XCTAssertEqual(snapshot.snapshot, recipe.shell)
            XCTAssertEqual(snapshot.snapshot.projects.map(\.id), [T3FixtureRecipe.IDs.cupolaProject, T3FixtureRecipe.IDs.notesProject])
            let threads = Dictionary(uniqueKeysWithValues: snapshot.snapshot.threads.map { ($0.id, $0) })
            XCTAssertEqual(threads[T3FixtureRecipe.IDs.runningThread]?.status, .running)
            XCTAssertEqual(threads[T3FixtureRecipe.IDs.approvalThread]?.pendingRuntimeRequest?.kind, .command)
            XCTAssertEqual(threads[T3FixtureRecipe.IDs.longHistoryThread]?.itemCount, T3FixtureRecipe.longHistoryItems)
            guard case .synchronized? = try await items.next() else { return XCTFail("expected the completion marker") }

            let running = try XCTUnwrap(threads[T3FixtureRecipe.IDs.runningThread])
            try await server.updateThread(T3FixtureRecipe.finished(running, reply: "Done.", minute: 30))
            guard case .threadUpdated(let update)? = try await items.next() else { return XCTFail("expected thread.updated") }
            XCTAssertEqual(update.sequence, recipe.shell.snapshotSequence + 1)
            XCTAssertEqual(update.thread.status, .completed)
            XCTAssertEqual(update.thread.latestVisibleMessage?.text, "Done.")

            // Unscripted tags fail the way T3's server does.
            do {
                _ = try await rpc.call("no.such.method", payload: T3NoPayload())
                XCTFail("expected a defect")
            } catch {
                XCTAssertEqual(error as? T3RPCError, .defect("Unknown request tag: no.such.method"))
            }
            let tags = await server.requests.map(\.tag)
            XCTAssertEqual(tags, [T3ScriptedServer.shellTag, "no.such.method"])
            await server.stop()
        }
    }

    // MARK: Robustness

    func testUnknownAndStrayFramesAreIgnored() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            var events = rpc.events.makeAsyncIterator()
            let call = Task { try await rpc.call("server.getConfig", payload: T3NoPayload()) }
            let connection = try await firstConnection(pipe)
            let id = try await nextId(connection)
            let connected = await events.next()
            XCTAssertEqual(connected, .connected(generation: 1))

            connection.deliver(#"{"_tag":"SomethingNew","requestId":"\#(id)","values":[1]}"#)
            connection.deliver("not json {")
            connection.deliver(#"{"no":"tag"}"#)
            connection.deliver(T3RPCTests.frame(T3RPCTests.progressChunk, id: "999"))
            connection.deliver(T3RPCTests.frame(T3RPCTests.exitSuccess, id: "998"))
            connection.deliver(#"{"_tag":"Pong"}"#)
            connection.deliver(#"{"_tag":"Exit","requestId":"\#(id)","exit":{"_tag":"Success","value":{"ok":true}}}"#)

            let value = try await call.value
            XCTAssertEqual(String(decoding: value, as: UTF8.self), #"{"ok":true}"#)
            var ignored: [String] = []
            for _ in 0..<5 {
                let event = await events.next()
                if case .ignoredFrame(let kind) = event { ignored.append(kind) }
            }
            XCTAssertEqual(ignored, ["SomethingNew", "unparsable", "unparsable", "Chunk", "Exit"])
        }
    }

    func testDroppedPipeEndsOpenWorkAndTheNextCallReconnects() async throws {
        try await withHangGuard(seconds: 20) {
            let (rpc, pipe) = makeClient()
            var events = rpc.events.makeAsyncIterator()
            var connections = pipe.connections.makeAsyncIterator()
            let stream = try await rpc.stream("orchestration.subscribeShell", payload: ShellInput(afterSequence: 3))
            let firstOpened = await connections.next()
            let first = try XCTUnwrap(firstOpened)
            let request = try await nextMessage(first)
            XCTAssertEqual(request["payload"] as? [String: Int], ["afterSequence": 3])
            let connected = await events.next()
            XCTAssertEqual(connected, .connected(generation: 1))

            first.drop()
            do {
                for try await _ in stream {}
                XCTFail("expected a connection loss")
            } catch {
                XCTAssertEqual((error as? T3RPCError)?.isConnectionLoss, true, "\(error)")
            }
            let lost = await events.next()
            guard case .disconnected(generation: 1, _) = lost else {
                return XCTFail("expected a disconnect event")
            }

            let call = Task { try await rpc.call("server.getConfig", payload: T3NoPayload()) }
            let secondOpened = await connections.next()
            let second = try XCTUnwrap(secondOpened)
            let reconnected = await events.next()
            XCTAssertEqual(reconnected, .connected(generation: 2))
            let id = try await nextId(second)
            second.deliver(#"{"_tag":"Exit","requestId":"\#(id)","exit":{"_tag":"Success","value":1}}"#)
            let reply = try await call.value
            XCTAssertEqual(reply, Data("1".utf8))
        }
    }
}

fileprivate struct UpdateResult: Decodable, Equatable, Sendable {
    let targetVersion: String
    let method: String
    let updateId: String
}

fileprivate struct ShellInput: Encodable, Sendable {
    var afterSequence: Int?
}

fileprivate func makeClient(streamBuffer: Int = 64) -> (T3RPC, T3ScriptedPipe) {
    let pipe = T3ScriptedPipe()
    let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil, streamBuffer: streamBuffer))
    return (rpc, pipe)
}

fileprivate func firstConnection(_ pipe: T3ScriptedPipe) async throws -> T3ScriptedConnection {
    var iterator = pipe.connections.makeAsyncIterator()
    let connection = await iterator.next()
    return try XCTUnwrap(connection)
}

fileprivate func nextMessage(_ connection: T3ScriptedConnection, file: StaticString = #filePath, line: UInt = #line) async throws -> [String: Any] {
    let message = await connection.nextSentMessage()
    return try XCTUnwrap(message, "the client sent nothing more", file: file, line: line)
}


fileprivate func nextId(_ connection: T3ScriptedConnection, file: StaticString = #filePath, line: UInt = #line) async throws -> String {
    let message = try await nextMessage(connection, file: file, line: line)
    return try XCTUnwrap(message["id"] as? String, file: file, line: line)
}

/// Fails the test instead of hanging when `body` does not finish in time.
/// The guard does not wait for a stuck body (a task group would), so a hung
/// await fails this test and the run moves on.
func withHangGuard(seconds: Double, _ body: @escaping @Sendable () async throws -> Void, file: StaticString = #filePath, line: UInt = #line) async throws {
    let gate = HangGate()
    let work = Task {
        do { try await body(); gate.finish(.success(true)) } catch { gate.finish(.failure(error)) }
    }
    let timer = Task {
        try? await Task.sleep(for: .seconds(seconds))
        gate.finish(.success(false))
    }
    let finished = try await gate.wait()
    timer.cancel()
    if !finished {
        work.cancel()
        XCTFail("hang guard: not finished within \(seconds) s", file: file, line: line)
    }
}

/// The first of the body or the timer to finish resumes the guard.
private final class HangGate: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<Bool, Error>?
    private var waiter: CheckedContinuation<Bool, Error>?

    func finish(_ outcome: Result<Bool, Error>) {
        lock.lock()
        guard result == nil else { lock.unlock(); return }
        result = outcome
        let waiter = self.waiter
        self.waiter = nil
        lock.unlock()
        waiter?.resume(with: outcome)
    }

    func wait() async throws -> Bool {
        try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            if let result {
                lock.unlock()
                continuation.resume(with: result)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }
}

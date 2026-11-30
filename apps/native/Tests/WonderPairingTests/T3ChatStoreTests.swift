import Foundation
import XCTest
@testable import WonderPairing
import WonderT3Fixtures

/// Recorded T3 streams (clients/t3/schema/fixtures/recorded, replays of T3's
/// providers through OrchestratorV2) and how the phone's reducer reads them.
enum T3RecordedStream {
    static var root: URL {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        return root.appendingPathComponent("clients/t3/schema/fixtures/recorded")
    }

    static func names() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: root.path)
            .filter { $0.hasSuffix(".json") && $0 != "INDEX.json" }.sorted()
    }

    /// The encoded values of one root, in recorded order.
    static func values(_ name: String, root key: String) throws -> [Data] {
        let data = try Data(contentsOf: root.appendingPathComponent(name))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let roots = try XCTUnwrap(object["roots"] as? [String: [Any]])
        return try (roots[key] ?? []).map { try JSONSerialization.data(withJSONObject: $0, options: [.fragmentsAllowed]) }
    }

    static func threadItems(_ name: String) throws -> [T3ThreadStreamItem] {
        try values(name, root: "ThreadStreamItem").map { try JSONDecoder().decode(T3ThreadStreamItem.self, from: $0) }
    }
}

final class T3ChatStoreReducerTests: XCTestCase {
    /// Contract: replaying a recorded thread's events from its creation reaches
    /// the snapshot T3's server recorded at the same sequence. Covers every
    /// event type the recordings produce (INDEX.json lists them).
    /// Contract: opening a chat. T3 Code v0.1.10 answers `thread.visit` with
    /// `thread.visit-recorded` (the visit alone); a host on v0.1.9 still sends
    /// `thread.visited` (the whole thread). Either sets the visit and neither counts as activity.
    func testAVisitSetsLastVisitedFromEitherServerVersion() throws {
        let shell = try XCTUnwrap(T3FixtureRecipe(names: "projects,chats")?.shell.threads.first)
        let opened = T3FixtureRecipe.projection(shell)
        let id = opened.thread.id, at = "2026-11-19T20:00:00.000Z"
        func apply(_ json: String, to projection: inout T3ThreadProjection) throws -> T3ThreadReducer.Outcome {
            let event = try JSONDecoder().decode(T3DomainEvent.self, from: Data(json.utf8))
            var history = T3ThreadHistory()
            return T3ThreadReducer.apply(&projection, event, history: &history)
        }

        var current = opened
        _ = try apply(#"{"id":"e1","type":"thread.visit-recorded","threadId":"\#(id)","occurredAt":"\#(at)","payload":{"lastVisitedAt":"\#(at)","opens":{"openedAt":1795118400000,"picks":[],"score":1}}}"#, to: &current)
        XCTAssertEqual(current.thread.lastVisitedAt, at)
        XCTAssertNotNil(current.thread.opens)
        XCTAssertEqual(current.updatedAt, opened.updatedAt)
        XCTAssertEqual(current.thread.title, opened.thread.title)
        // Without `opens` the thread keeps the ones it had.
        let later = "2026-11-19T21:00:00.000Z"
        _ = try apply(#"{"id":"e2","type":"thread.visit-recorded","threadId":"\#(id)","occurredAt":"\#(later)","payload":{"lastVisitedAt":"\#(later)"}}"#, to: &current)
        XCTAssertEqual(current.thread.lastVisitedAt, later)
        XCTAssertNotNil(current.thread.opens)
        // Another chat's visit changes nothing here.
        _ = try apply(#"{"id":"e3","type":"thread.visit-recorded","threadId":"thread:other","occurredAt":"\#(at)","payload":{"lastVisitedAt":"\#(at)"}}"#, to: &current)
        XCTAssertEqual(current.thread.lastVisitedAt, later)

        var older = opened
        var visited = opened.thread
        visited.lastVisitedAt = at
        let payload = String(decoding: try JSONEncoder().encode(visited), as: UTF8.self)
        _ = try apply(#"{"id":"e4","type":"thread.visited","threadId":"\#(id)","occurredAt":"\#(at)","payload":\#(payload)}"#, to: &older)
        XCTAssertEqual(older.thread.lastVisitedAt, at)
        XCTAssertEqual(older.updatedAt, opened.updatedAt)
    }

    /// Contract: T3 Code v0.1.11 links issues to a thread and says so with
    /// `thread.issue-synced` (the whole thread, as `thread.pull-request-synced`).
    /// The thread takes the links and the change counts as activity; a host
    /// from before v0.1.11 sends neither the event nor `issues`, and still reads.
    func testAnIssueSyncReplacesTheThreadWithItsLinks() throws {
        let shell = try XCTUnwrap(T3FixtureRecipe(names: "projects,chats")?.shell.threads.first)
        let opened = T3FixtureRecipe.projection(shell)
        XCTAssertNil(opened.thread.issues)
        let at = "2026-11-20T20:00:00.000Z"
        var linked = opened.thread
        linked.issues = [T3ThreadIssueLink(displayKey: "#31", host: "github.com", key: "31", linkedAt: at,
                                           projectId: linked.projectId, scope: "fixture/cupola", source: .agent,
                                           title: "New owners need a welcome flow", tracker: "github",
                                           url: "https://github.com/fixture/cupola/issues/31")]
        let payload = String(decoding: try JSONEncoder().encode(linked), as: UTF8.self)
        let json = #"{"id":"e1","type":"thread.issue-synced","threadId":"\#(linked.id)","occurredAt":"\#(at)","payload":\#(payload)}"#
        let event = try JSONDecoder().decode(T3DomainEvent.self, from: Data(json.utf8))
        guard case .threadArchived(let value) = event else { return XCTFail("thread.issue-synced decoded as \(event)") }
        XCTAssertEqual(value.type, .threadIssueSynced)
        var current = opened, history = T3ThreadHistory()
        XCTAssertEqual(T3ThreadReducer.apply(&current, event, history: &history), .changed)
        XCTAssertEqual(current.thread.issues, linked.issues)
        XCTAssertEqual(current.updatedAt, at)
        // The same thread as a v0.1.10 host writes it: no `issues` key.
        let before = String(decoding: try JSONEncoder().encode(opened.thread), as: UTF8.self)
        XCTAssertFalse(before.contains(#""issues""#))
        XCTAssertNil(try JSONDecoder().decode(T3AppThread.self, from: Data(before.utf8)).issues)
    }

    func testRecordedEventsReplayToTheRecordedSnapshot() throws {
        var compared = 0
        for name in try T3RecordedStream.names() {
            let items = try T3RecordedStream.threadItems(name)
            let snapshots = items.compactMap { item -> T3ThreadStreamItemSnapshot? in
                if case .snapshot(let snapshot) = item { return snapshot }
                return nil
            }
            for recorded in snapshots {
                let threadId = recorded.projection.thread.id
                var projection = Self.empty(recorded.projection)
                var history = T3ThreadHistory()
                for case .event(let event) in items where event.sequence <= recorded.snapshotSequence {
                    _ = T3ThreadReducer.apply(&projection, event.event, history: &history)
                }
                let place = "\(name) \(threadId)"
                Self.assertSameRows(projection, recorded.projection, place)
                compared += 1
            }
        }
        XCTAssertGreaterThanOrEqual(compared, 18, "recorded thread snapshots compared")
    }

    /// What events carry, compared without the server's row order. The
    /// server keeps `thread.updatedAt` and `activeProviderThreadId` without
    /// emitting an event, and a fork's inherited rows exist only in snapshots;
    /// T3's own client reads them the same way (orchestrationV2Projection.ts).
    static func assertSameRows(_ replayed: T3ThreadProjection, _ recorded: T3ThreadProjection, _ place: String,
                               file: StaticString = #filePath, line: UInt = #line) {
        func serverOnly(_ thread: T3AppThread) -> T3AppThread {
            var thread = thread
            thread.updatedAt = ""; thread.activeProviderThreadId = nil
            return thread
        }
        func byId<T>(_ rows: [T], _ id: (T) -> String?) -> [String: T] {
            Dictionary(rows.compactMap { row in id(row).map { ($0, row) } }, uniquingKeysWith: { _, last in last })
        }
        XCTAssertEqual(serverOnly(replayed.thread), serverOnly(recorded.thread), "\(place) thread", file: file, line: line)
        XCTAssertEqual(byId(replayed.runs) { $0.id }, byId(recorded.runs) { $0.id }, "\(place) runs", file: file, line: line)
        XCTAssertEqual(byId(replayed.attempts) { $0.id }, byId(recorded.attempts) { $0.id }, "\(place) attempts", file: file, line: line)
        XCTAssertEqual(byId(replayed.messages) { $0.id }, byId(recorded.messages) { $0.id }, "\(place) messages", file: file, line: line)
        XCTAssertEqual(byId(replayed.turnItems) { $0.key?.id }, byId(recorded.turnItems) { $0.key?.id }, "\(place) turn items", file: file, line: line)
        XCTAssertEqual(byId(replayed.runtimeRequests) { $0.id }, byId(recorded.runtimeRequests) { $0.id }, "\(place) requests", file: file, line: line)
        XCTAssertEqual(byId(replayed.plans) { $0.planId }, byId(recorded.plans) { $0.planId }, "\(place) plans", file: file, line: line)
        XCTAssertEqual(byId(replayed.subagents) { $0.id }, byId(recorded.subagents) { $0.id }, "\(place) subagents", file: file, line: line)
        XCTAssertEqual(byId(replayed.checkpoints) { $0.id }, byId(recorded.checkpoints) { $0.id }, "\(place) checkpoints", file: file, line: line)
        // The timeline the user reads: local rows, in order.
        let local = { (rows: [T3ThreadProjectionVisibleTurnItemsItem]) in rows.filter { $0.visibility == .local }.map(\.item) }
        XCTAssertEqual(local(replayed.visibleTurnItems), local(recorded.visibleTurnItems), "\(place) timeline", file: file, line: line)
    }

    /// The recorded projection with nothing in it yet: what the phone holds
    /// before the thread's first event.
    static func empty(_ projection: T3ThreadProjection) -> T3ThreadProjection {
        var empty = projection
        empty.attempts = []; empty.checkpointScopes = []; empty.checkpoints = []; empty.contextHandoffs = []
        empty.contextTransfers = []; empty.messages = []; empty.nodes = []; empty.plans = []
        empty.providerSessions = []; empty.providerThreads = []; empty.providerTurns = []; empty.runs = []
        empty.runtimeRequests = []; empty.subagents = []; empty.turnItems = []; empty.visibleTurnItems = []
        return empty
    }
}

// MARK: - Store

/// `T3ChatStore` over the scripted pipe (T3-IOS-RPC) with the recorded
/// `simple.pi` replay (T3-IOS-SCHEMA): a Pi turn that thinks, answers
/// "fixture simple ok" and checkpoints, 37 events.
@MainActor
final class T3ChatStoreTests: XCTestCase {
    static let fixture = "simple.pi.json"

    // MARK: Shell snapshot then events

    /// The chat list subscribes once with a completion marker, shows the
    /// server's snapshot, then applies live `thread.updated` pushes.
    func testShellSnapshotThenLiveEvents() async throws {
        try await withHangGuard(seconds: 20) { @MainActor in
            let harness = Harness()
            let recipe = T3FixtureRecipe([.projects, .chats, .runningTurn])
            let server = T3ScriptedServer(recipe: recipe)
            await server.serve(harness.pipe)
            harness.store.start()

            try await harness.waitUntil("snapshot shown") { $0.shell.status == .live && $0.shell.snapshot?.threads.count == 4 }
            XCTAssertEqual(harness.store.shell.snapshot?.snapshotSequence, 40)
            let running = try XCTUnwrap(recipe.shell.threads.first { $0.id == T3FixtureRecipe.IDs.runningThread })
            XCTAssertEqual(harness.store.shell.snapshot?.threads.first { $0.id == running.id }?.status, .running)

            try await server.updateThread(T3FixtureRecipe.finished(running, reply: "Dark mode is in Settings.", minute: 30))
            try await harness.waitUntil("live update applied") {
                $0.shell.snapshot?.threads.first { $0.id == running.id }?.status == .completed
            }
            XCTAssertEqual(harness.store.shell.snapshot?.snapshotSequence, 41)
            XCTAssertEqual(harness.store.shell.snapshot?.threads.count, 4, "an update replaces its row")

            let requests = await server.requests
            XCTAssertEqual(requests.map(\.tag), [T3ScriptedServer.shellTag], "one subscription")
            let payload = try JSONSerialization.jsonObject(with: requests[0].payload) as? [String: Any]
            XCTAssertEqual(payload?["requestCompletionMarker"] as? Bool, true)
            XCTAssertNil(payload?["afterSequence"], "nothing held, nothing to resume")
            await harness.store.shutdown()
            await server.stop()
        }
    }

    /// A Project the computer answered a create with is in the chat list at
    /// once and in every list published before its own delta: the scripted
    /// server, like T3, answers first and then refreshes the list for the new
    /// folder's repository. The delta moves the cursor and adds no second row.
    func testACreatedProjectStaysListedUntilItsDelta() async throws {
        try await withHangGuard(seconds: 20) { @MainActor in
            let harness = Harness()
            let server = T3ScriptedServer(recipe: T3FixtureRecipe([.projects, .chats]))
            await server.serve(harness.pipe)
            harness.store.start()
            try await harness.waitUntil("snapshot shown") { $0.shell.status == .live && $0.shell.snapshot != nil }
            let before = try XCTUnwrap(harness.store.shell.snapshot)

            let id = T3ProjectMutation.projectId(requestId: "recipes")
            let answer = try await harness.store.call(T3ProjectMutation.tag, payload: T3ProjectMutation.create(
                commandId: "create-recipes", projectId: id, title: "Recipes", workspaceRoot: "/Users/fixture/Recipes",
                createFolder: true), as: T3ProjectMutation.Result.self)
            let updates = harness.store.updates()
            let lists = Task { @MainActor in
                var lists: [[String]] = []
                for await update in updates {
                    guard let snapshot = update.shell?.snapshot else { continue }
                    lists.append(snapshot.projects.map(\.id))
                    if snapshot.snapshotSequence > before.snapshotSequence { break }
                }
                return lists
            }
            harness.store.adopt(created: answer.shell)
            XCTAssertEqual(harness.store.shell.snapshot?.projects.last?.id, id, "listed with the answer")
            XCTAssertEqual(harness.store.shell.snapshot?.snapshotSequence, before.snapshotSequence, "the delta is still to come")

            let published = await lists.value
            XCTAssertGreaterThan(published.count, 1, "the refresh and the delta each published")
            XCTAssertTrue(published.allSatisfy { $0.contains(id) }, "never a list without it: \(published)")
            XCTAssertEqual(harness.store.shell.snapshot?.projects.map(\.id), before.projects.map(\.id) + [id], "one row")
            XCTAssertEqual(harness.store.shell.snapshot?.snapshotSequence, before.snapshotSequence + 1)
            await harness.store.shutdown()
            await server.stop()
        }
    }

    // MARK: Thread open and close; live streaming

    /// Opening a chat subscribes its thread; the recorded turn streams in event
    /// by event and the reply types out: every published state between the
    /// first and last word shows a longer prefix of it. Closing the chat
    /// interrupts only its stream.
    func testOpenStreamsTheRecordedTurnLiveAndCloseEndsIt() async throws {
        try await withHangGuard(seconds: 30) { @MainActor in
            let script = try LiveScript(Self.fixture)
            let harness = Harness()
            var published: [String] = []
            let updates = harness.store.updates()
            let collector = Task { @MainActor in
                for await update in updates {
                    if let text = update.threads[script.threadId]?.projection.flatMap(script.assistantText) { published.append(text) }
                }
            }
            harness.store.open(script.threadId)
            harness.store.start()
            let peer = try await harness.nextPeer()
            let shell = try await peer.request(T3ChatStoreWire.subscribeShell)
            try peer.send(shell.id, script.shellItems + [Self.synchronized])
            let thread = try await peer.request(T3ChatStoreWire.subscribeThread)
            XCTAssertEqual(thread.payload["threadId"] as? String, script.threadId)
            XCTAssertEqual(thread.payload["acceptBoundedSnapshot"] as? Bool, true)
            XCTAssertEqual(thread.payload["requestCompletionMarker"] as? Bool, true)
            XCTAssertNil(thread.payload["afterSequence"])

            try peer.send(thread.id, [script.openingSnapshot, Self.synchronized])
            try await harness.waitUntil("opening snapshot") { $0.thread(script.threadId)?.status == .live }
            for event in script.liveEvents {
                try peer.send(thread.id, [event.item])
                try await harness.waitUntil("event \(event.sequence)") { $0.thread(script.threadId)?.sequence == event.sequence }
            }
            let state = try XCTUnwrap(harness.store.thread(script.threadId))
            T3ChatStoreReducerTests.assertSameRows(try XCTUnwrap(state.projection), script.recorded, "live replay")
            // Later events republish the finished text; what changed, in order:
            let typed = published.reduce(into: [String]()) { if $0.last != $1 { $0.append($1) } }
            XCTAssertEqual(typed, script.assistantPrefixes, "each streamed word was published, in order")
            XCTAssertGreaterThan(typed.count, 2)

            harness.store.close(script.threadId)
            let interrupt = try await peer.next { $0["_tag"] as? String == "Interrupt" }
            XCTAssertEqual(interrupt["requestId"] as? String, thread.id, "only the chat's stream ends")
            XCTAssertNil(harness.store.thread(script.threadId))
            XCTAssertEqual(harness.store.shell.status, .live)
            collector.cancel()
            await harness.store.shutdown()
        }
    }

    /// Streaming updates arriving together publish together; the final text,
    /// the run's completion and every row still land.
    func testStreamingUpdatesCoalesceWithoutLosingTheEnd() async throws {
        try await withHangGuard(seconds: 30) { @MainActor in
            let script = try LiveScript(Self.fixture)
            let harness = Harness(publishInterval: .milliseconds(100))
            var publishes = 0
            let updates = harness.store.updates()
            let counter = Task { @MainActor in
                for await update in updates where update.threads[script.threadId] != nil { publishes += 1 }
            }
            harness.store.open(script.threadId)
            harness.store.start()
            let peer = try await harness.nextPeer()
            let shell = try await peer.request(T3ChatStoreWire.subscribeShell)
            try peer.send(shell.id, script.shellItems + [Self.synchronized])
            let thread = try await peer.request(T3ChatStoreWire.subscribeThread)
            try peer.send(thread.id, [script.openingSnapshot, Self.synchronized])
            try await harness.waitUntil("opening snapshot") { $0.thread(script.threadId)?.status == .live }
            let before = publishes
            try peer.send(thread.id, script.liveEvents.map(\.item))
            try await harness.waitUntil("whole turn") { $0.thread(script.threadId)?.sequence == script.lastSequence }
            let state = try XCTUnwrap(harness.store.thread(script.threadId))
            T3ChatStoreReducerTests.assertSameRows(try XCTUnwrap(state.projection), script.recorded, "coalesced replay")
            XCTAssertEqual(state.projection.flatMap(script.assistantText), script.assistantPrefixes.last)
            XCTAssertLessThan(publishes - before, script.liveEvents.count, "one chunk of \(script.liveEvents.count) events")
            counter.cancel()
            await harness.store.shutdown()
        }
    }

    // MARK: Resume after a dropped pipe

    /// A dropped connection resubscribes both streams from what the phone
    /// applied; the server's replay overlaps it and nothing duplicates.
    func testResumeAfterDroppedPipeSkipsTheOverlap() async throws {
        try await withHangGuard(seconds: 30) { @MainActor in
            let script = try LiveScript(Self.fixture)
            let harness = Harness()
            harness.store.open(script.threadId)
            harness.store.start()
            let first = try await harness.nextPeer()
            let shell = try await first.request(T3ChatStoreWire.subscribeShell)
            try first.send(shell.id, script.shellItems + [Self.synchronized])
            let thread = try await first.request(T3ChatStoreWire.subscribeThread)
            let half = script.liveEvents.count / 2
            let applied = script.liveEvents[half - 1].sequence
            try first.send(thread.id, [script.openingSnapshot] + script.liveEvents.prefix(half).map(\.item) + [Self.synchronized])
            try await harness.waitUntil("first half") { $0.thread(script.threadId)?.sequence == applied }

            first.connection.drop()
            let second = try await harness.nextPeer()
            let shellAgain = try await second.request(T3ChatStoreWire.subscribeShell)
            XCTAssertEqual(shellAgain.payload["afterSequence"] as? Int, script.shellSequence)
            XCTAssertEqual(shellAgain.payload["httpSnapshotFallback"] as? Bool, true, "held rows may be refused")
            let threadAgain = try await second.request(T3ChatStoreWire.subscribeThread)
            XCTAssertEqual(threadAgain.payload["afterSequence"] as? Int, applied)

            // T3 subscribes before reading the store, so its replay overlaps.
            try second.send(shellAgain.id, script.shellItems.suffix(1) + [Self.synchronized])
            let overlap = script.liveEvents[(half - 3)...].map(\.item)
            try second.send(threadAgain.id, overlap + [Self.synchronized])
            try await harness.waitUntil("caught up") {
                $0.thread(script.threadId)?.sequence == script.lastSequence && $0.thread(script.threadId)?.status == .live
            }
            let projection = try XCTUnwrap(harness.store.thread(script.threadId)?.projection)
            T3ChatStoreReducerTests.assertSameRows(projection, script.recorded, "resumed")
            XCTAssertEqual(projection.turnItems.count, script.recorded.turnItems.count, "no duplicate items")
            XCTAssertEqual(projection.visibleTurnItems.count, script.recorded.visibleTurnItems.count, "no duplicate rows")
            XCTAssertEqual(projection.messages.count, script.recorded.messages.count, "no duplicate messages")
            XCTAssertEqual(harness.store.shell.snapshot?.threads.count, 1)
            await harness.store.shutdown()
        }
    }

    // MARK: Snapshot fallback

    /// `snapshot-required` reloads the chat list over HTTP, then resumes from
    /// the HTTP snapshot without offering the fallback again, so a refusal
    /// cannot loop. A chat opened with nothing held loads its bounded HTTP
    /// snapshot first and subscribes after it; a missing chat is deleted
    /// without subscribing.
    func testSnapshotFallbackOverHTTP() async throws {
        try await withHangGuard(seconds: 30) { @MainActor in
            let script = try LiveScript(Self.fixture)
            var http = script.recordedShell
            http.snapshotSequence = 50
            http.threads.append(T3FixtureRecipe([.chats]).shell.threads[0])
            let source = ScriptedSnapshots(shell: nil, threads: [
                script.threadId: .present(T3ThreadBoundedSnapshot(hasMoreHistory: false, projection: script.opening.projection,
                                                                  snapshotSequence: script.opening.snapshotSequence)),
                "thread:missing": .missing,
            ])
            let harness = Harness(snapshots: source)
            harness.store.start()
            let first = try await harness.nextPeer()
            let cold = try await first.request(T3ChatStoreWire.subscribeShell)
            XCTAssertNil(cold.payload["afterSequence"], "HTTP unavailable: the socket sends the snapshot")
            try first.send(cold.id, script.shellItems + [Self.synchronized])
            try await harness.waitUntil("socket snapshot") { $0.shell.status == .live }

            await source.setShell(http)
            first.connection.drop()
            let second = try await harness.nextPeer()
            let resume = try await second.request(T3ChatStoreWire.subscribeShell)
            XCTAssertEqual(resume.payload["httpSnapshotFallback"] as? Bool, true)
            try second.send(resume.id, [Data(#"{"kind":"snapshot-required"}"#.utf8)])
            second.exit(resume.id)
            let reload = try await second.request(T3ChatStoreWire.subscribeShell)
            XCTAssertEqual(reload.payload["afterSequence"] as? Int, 50, "resumes from the HTTP snapshot")
            XCTAssertNil(reload.payload["httpSnapshotFallback"], "a fresh cursor is not refused again")
            XCTAssertEqual(harness.store.shell.snapshot?.threads.count, 2)
            let shellCalls = await source.shellCalls
            XCTAssertEqual(shellCalls, 2, "cold start tried HTTP; snapshot-required reloaded it")

            harness.store.open(script.threadId)
            let thread = try await second.request(T3ChatStoreWire.subscribeThread)
            XCTAssertEqual(thread.payload["afterSequence"] as? Int, script.opening.snapshotSequence, "after the HTTP snapshot")
            XCTAssertEqual(harness.store.thread(script.threadId)?.projection, script.opening.projection)
            try second.send(thread.id, script.liveEvents.map(\.item) + [Self.synchronized])
            try await harness.waitUntil("live after HTTP") { $0.thread(script.threadId)?.sequence == script.lastSequence }

            harness.store.open("thread:missing")
            try await harness.waitUntil("missing chat") { $0.thread("thread:missing")?.status == .deleted }
            let threadCalls = await source.threadCalls
            XCTAssertEqual(threadCalls, [script.threadId, "thread:missing"])
            await harness.store.shutdown()
            let extra = second.unreadRequests().filter { $0.payload["threadId"] as? String == "thread:missing" }
            XCTAssertTrue(extra.isEmpty, "a missing chat is not subscribed")
        }
    }

    // MARK: Foreground end and restart

    /// Leaving the foreground interrupts every stream and keeps the rows;
    /// returning resumes from them instead of reloading.
    func testForegroundEndInterruptsAndRestartResumes() async throws {
        try await withHangGuard(seconds: 30) { @MainActor in
            let script = try LiveScript(Self.fixture)
            let harness = Harness()
            harness.store.open(script.threadId)
            harness.store.start()
            let peer = try await harness.nextPeer()
            let shell = try await peer.request(T3ChatStoreWire.subscribeShell)
            try peer.send(shell.id, script.shellItems + [Self.synchronized])
            let thread = try await peer.request(T3ChatStoreWire.subscribeThread)
            try peer.send(thread.id, [script.openingSnapshot] + script.liveEvents.map(\.item) + [Self.synchronized])
            try await harness.waitUntil("live") { $0.thread(script.threadId)?.sequence == script.lastSequence }

            await harness.store.stop()
            XCTAssertFalse(harness.store.isForeground)
            var interrupted: Set<String> = []
            for _ in 0..<2 {
                let frame = try await peer.next { $0["_tag"] as? String == "Interrupt" }
                interrupted.insert(try XCTUnwrap(frame["requestId"] as? String))
            }
            XCTAssertEqual(interrupted, [shell.id, thread.id])
            XCTAssertEqual(harness.store.shell.status, .offline)
            XCTAssertEqual(harness.store.thread(script.threadId)?.status, .offline)
            XCTAssertEqual(harness.store.thread(script.threadId)?.sequence, script.lastSequence, "rows kept")
            XCTAssertTrue(peer.unreadRequests().isEmpty, "nothing subscribes in the background")

            harness.store.start()
            let shellAgain = try await peer.request(T3ChatStoreWire.subscribeShell)
            let threadAgain = try await peer.request(T3ChatStoreWire.subscribeThread)
            XCTAssertEqual(shellAgain.payload["afterSequence"] as? Int, script.shellSequence)
            XCTAssertEqual(threadAgain.payload["afterSequence"] as? Int, script.lastSequence)
            try peer.send(threadAgain.id, [Self.synchronized])
            try await harness.waitUntil("live again") { $0.thread(script.threadId)?.status == .live }
            await harness.store.shutdown()
        }
    }

    // MARK: Cache re-key

    /// The offline cache is keyed by threadId and stamped with
    /// snapshotSequence: a cold store shows the cached chat list and chat at
    /// once and resumes both from their cursors. The old read projection is
    /// removed once; drafts and staged files stay.
    func testCacheRekeyedByThreadAndSnapshotSequence() async throws {
        try await withHangGuard(seconds: 30) { @MainActor in
            let script = try LiveScript(Self.fixture)
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("t3-chat-store-\(UUID().uuidString)")
            defer { try? FileManager.default.removeItem(at: root) }
            let legacy = ReadStore(root: root.appendingPathComponent("Hosts"), host: "host-1", device: "device-1")
            try FileManager.default.createDirectory(at: legacy.directory.appendingPathComponent("staged-abc"), withIntermediateDirectories: true)
            for name in ["read-cache-v4.json", "history-1.json", "segment-2.json", "intent-abc.json"] {
                try Data("{}".utf8).write(to: legacy.directory.appendingPathComponent(name))
            }
            let cache = T3ChatStoreCache(root: root.appendingPathComponent("T3"), host: "host-1", device: "device-1", delay: .milliseconds(10))
            let removed = await cache.retireLegacyReadCache(legacy)
            XCTAssertEqual(removed, 3)
            let left = try FileManager.default.contentsOfDirectory(atPath: legacy.directory.path).sorted()
            XCTAssertEqual(left, ["intent-abc.json", "staged-abc"], "drafts and staged files are not on the server")
            let again = await cache.retireLegacyReadCache(legacy)
            XCTAssertEqual(again, 0, "once")

            let first = Harness(cache: cache)
            first.store.open(script.threadId)
            first.store.start()
            let peer = try await first.nextPeer()
            let shell = try await peer.request(T3ChatStoreWire.subscribeShell)
            try peer.send(shell.id, script.shellItems + [Self.synchronized])
            let thread = try await peer.request(T3ChatStoreWire.subscribeThread)
            try peer.send(thread.id, [script.openingSnapshot] + script.liveEvents.map(\.item) + [Self.synchronized])
            try await first.waitUntil("live") { $0.thread(script.threadId)?.sequence == script.lastSequence }
            await first.store.shutdown()

            let saved = await cache.loadThread(script.threadId)
            XCTAssertEqual(saved?.threadId, script.threadId)
            XCTAssertEqual(saved?.snapshotSequence, script.lastSequence)
            let otherThread = await cache.loadThread("thread:other")
            XCTAssertNil(otherThread)
            let savedShell = await cache.loadShell()
            XCTAssertEqual(savedShell?.snapshot.snapshotSequence, script.shellSequence)
            XCTAssertNotNil(savedShell?.origin)

            let cold = Harness(cache: cache)
            cold.store.open(script.threadId)
            cold.store.start()
            try await cold.waitUntil("cached rows") {
                $0.shell.status == .cached && $0.thread(script.threadId)?.status == .cached
            }
            XCTAssertEqual(cold.store.thread(script.threadId)?.projection, saved?.projection)
            let coldPeer = try await cold.nextPeer()
            let shellResume = try await coldPeer.request(T3ChatStoreWire.subscribeShell)
            XCTAssertEqual(shellResume.payload["afterSequence"] as? Int, script.shellSequence)
            XCTAssertEqual(shellResume.payload["httpSnapshotFallback"] as? Bool, true)
            let threadResume = try await coldPeer.request(T3ChatStoreWire.subscribeThread)
            XCTAssertEqual(threadResume.payload["afterSequence"] as? Int, script.lastSequence)
            await cold.store.shutdown()
        }
    }

    static let synchronized = Data(#"{"kind":"synchronized"}"#.utf8)
}

// MARK: - Harness

@MainActor
final class Harness {
    let pipe = T3ScriptedPipe()
    let rpc: T3RPC
    let store: T3ChatStore
    private let connections: ConnectionQueue

    init(snapshots: (any T3SnapshotSource)? = nil, cache: T3ChatStoreCache? = nil, publishInterval: Duration = .zero) {
        rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
        store = T3ChatStore(rpc: rpc, snapshots: snapshots, cache: cache,
                            options: .init(publishInterval: publishInterval, retryDelays: [.zero]))
        connections = ConnectionQueue(pipe)
    }

    func nextPeer() async throws -> Peer {
        let connection = await connections.next()
        return Peer(try XCTUnwrap(connection, "the store opened no connection"))
    }

    /// Waits for a publish after which `condition` holds (the hang guard bounds it).
    func waitUntil(_ what: String, _ condition: (T3ChatStore) -> Bool) async throws {
        let updates = store.updates()
        if condition(store) { return }
        for await _ in updates where condition(store) { return }
        XCTFail("the store stopped publishing before: \(what)")
    }
}

/// The scripted pipe's connections, in the order the client opened them.
final class ConnectionQueue: @unchecked Sendable {
    private var iterator: AsyncStream<T3ScriptedConnection>.Iterator
    init(_ pipe: T3ScriptedPipe) { iterator = pipe.connections.makeAsyncIterator() }
    /// One caller at a time (the test).
    func next() async -> T3ScriptedConnection? { await iterator.next() }
}

/// The server end of one scripted connection.
@MainActor
final class Peer {
    struct Request {
        let id: String
        let tag: String
        let payload: [String: Any]
    }

    let connection: T3ScriptedConnection
    private var unread: [[String: Any]] = []

    init(_ connection: T3ScriptedConnection) { self.connection = connection }

    /// The next client frame matching `match`; others wait in order (Acks are dropped).
    func next(_ match: ([String: Any]) -> Bool) async throws -> [String: Any] {
        if let index = unread.firstIndex(where: match) { return unread.remove(at: index) }
        while let message = await connection.nextSentMessage() {
            if message["_tag"] as? String == "Ack" { continue }
            if match(message) { return message }
            unread.append(message)
        }
        throw XCTSkip("the connection ended") as Error
    }

    func request(_ tag: String) async throws -> Request {
        let message = try await next { $0["_tag"] as? String == "Request" && $0["tag"] as? String == tag }
        return Request(id: try XCTUnwrap(message["id"] as? String), tag: tag,
                       payload: (message["payload"] as? [String: Any]) ?? [:])
    }

    func unreadRequests() -> [Request] {
        unread.compactMap { message in
            guard message["_tag"] as? String == "Request", let id = message["id"] as? String,
                  let tag = message["tag"] as? String else { return nil }
            return Request(id: id, tag: tag, payload: (message["payload"] as? [String: Any]) ?? [:])
        }
    }

    func send(_ requestId: String, _ values: [Data]) throws {
        let list = values.map { String(decoding: $0, as: UTF8.self) }.joined(separator: ",")
        connection.deliver(#"{"_tag":"Chunk","requestId":"\#(requestId)","values":[\#(list)]}"#)
    }

    func exit(_ requestId: String) {
        connection.deliver(#"{"_tag":"Exit","requestId":"\#(requestId)","exit":{"_tag":"Success","value":null}}"#)
    }
}

actor ScriptedSnapshots: T3SnapshotSource {
    private var shell: T3ShellSnapshot?
    private let threads: [String: T3ThreadSnapshotResult]
    private(set) var shellCalls = 0
    private(set) var threadCalls: [String] = []

    init(shell: T3ShellSnapshot?, threads: [String: T3ThreadSnapshotResult]) {
        self.shell = shell
        self.threads = threads
    }

    func setShell(_ snapshot: T3ShellSnapshot?) { shell = snapshot }

    func shellSnapshot() async -> T3ShellSnapshot? {
        shellCalls += 1
        return shell
    }

    func threadSnapshot(_ threadId: String) async -> T3ThreadSnapshotResult {
        threadCalls.append(threadId)
        return threads[threadId] ?? .unavailable
    }
}

/// The recorded `simple.pi` turn as a live stream. The recording keeps each
/// reply's final text only (T3's server coalesces deltas), so the reasoning
/// and assistant items are expanded into word-by-word prefix updates, the way
/// T3 streams `turn-item.updated` while a reply is written, and the events
/// are renumbered. Everything else is the recording, byte for byte.
struct LiveScript {
    struct Event {
        let sequence: Int
        let item: Data
    }

    let threadId: String
    /// The recorded final projection (sequence 37).
    let recorded: T3ThreadProjection
    let recordedShell: T3ShellSnapshot
    let shellItems: [Data]
    let shellSequence: Int
    /// What the phone gets on open: the recorded events through the user's
    /// message, applied with the reducer.
    let opening: T3ThreadStreamItemSnapshot
    let openingSnapshot: Data
    let liveEvents: [Event]
    let lastSequence: Int
    /// Every text the assistant item takes, in order.
    let assistantPrefixes: [String]
    let assistantItemId: String

    init(_ name: String) throws {
        let items = try T3RecordedStream.values(name, root: "ThreadStreamItem")
        var events: [[String: Any]] = []
        var recordedSnapshot: T3ThreadStreamItemSnapshot?
        for data in items {
            let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            switch object["kind"] as? String {
            case "event": events.append(object)
            case "snapshot":
                if case .snapshot(let snapshot) = try JSONDecoder().decode(T3ThreadStreamItem.self, from: data) { recordedSnapshot = snapshot }
            default: break
            }
        }
        let snapshot = try XCTUnwrap(recordedSnapshot)
        recorded = snapshot.projection
        threadId = snapshot.projection.thread.id

        // Expand the reasoning and assistant items into prefix updates.
        var expanded: [[String: Any]] = []
        var assistantPrefixes: [String] = []
        var assistantItemId = ""
        for object in events {
            let event = try XCTUnwrap(object["event"] as? [String: Any])
            let payload = event["payload"] as? [String: Any]
            let type = payload?["type"] as? String
            guard event["type"] as? String == "turn-item.updated", type == "assistant_message" || type == "reasoning",
                  let text = payload?["text"] as? String else {
                expanded.append(object)
                continue
            }
            var prefixes: [String] = []
            var words = text.split(separator: " ", omittingEmptySubsequences: false)[...]
            var built = ""
            while let word = words.popFirst() {
                built += (built.isEmpty ? "" : " ") + word
                prefixes.append(built)
            }
            for (index, prefix) in prefixes.enumerated() {
                var copy = object
                var copiedEvent = event
                var copiedPayload = try XCTUnwrap(payload)
                copiedPayload["text"] = prefix
                if index < prefixes.count - 1 {
                    copiedPayload["status"] = "running"
                    copiedPayload["completedAt"] = NSNull()
                }
                copiedEvent["payload"] = copiedPayload
                copy["event"] = copiedEvent
                expanded.append(copy)
            }
            if type == "assistant_message" {
                assistantPrefixes = prefixes
                assistantItemId = try XCTUnwrap(payload?["id"] as? String)
            }
        }
        for index in expanded.indices { expanded[index]["sequence"] = index + 1 }
        self.assistantPrefixes = assistantPrefixes
        self.assistantItemId = assistantItemId

        // Open after the user's message (the first turn-item.updated).
        let split = try XCTUnwrap(expanded.firstIndex {
            (($0["event"] as? [String: Any])?["type"] as? String) == "turn-item.updated"
        }) + 1
        let decoded = try expanded.map {
            try JSONDecoder().decode(T3ThreadStreamItem.self, from: JSONSerialization.data(withJSONObject: $0))
        }
        var projection = T3ChatStoreReducerTests.empty(snapshot.projection)
        var history = T3ThreadHistory()
        for case .event(let event) in decoded.prefix(split) {
            _ = T3ThreadReducer.apply(&projection, event.event, history: &history)
        }
        opening = T3ThreadStreamItemSnapshot(kind: "snapshot", projection: projection, snapshotSequence: split)
        openingSnapshot = try JSONEncoder().encode(T3ThreadStreamItem.snapshot(opening))
        liveEvents = try expanded[split...].map {
            Event(sequence: try XCTUnwrap($0["sequence"] as? Int), item: try JSONSerialization.data(withJSONObject: $0))
        }
        lastSequence = expanded.count

        shellItems = try T3RecordedStream.values(name, root: "ShellStreamItem")
        guard case .snapshot(let shell) = try JSONDecoder().decode(T3ShellStreamItem.self, from: shellItems[0]) else {
            throw XCTSkip("the recording has no shell snapshot")
        }
        recordedShell = shell.snapshot
        shellSequence = try shellItems.map { try JSONDecoder().decode(T3ShellStreamItem.self, from: $0) }
            .reduce(shell.snapshot.snapshotSequence) { max($0, $1.deltaSequence ?? 0) }
    }

    /// The assistant item's text as the timeline shows it.
    func assistantText(_ projection: T3ThreadProjection) -> String? {
        for row in projection.visibleTurnItems {
            if case .assistantMessage(let item) = row.item, item.id == assistantItemId { return item.text }
        }
        return nil
    }
}

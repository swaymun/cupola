import Foundation
import ImageIO
import XCTest
@testable import WonderPairing
import WonderT3Fixtures

/// The phone's chat screens on T3 (`T3ChatStore`, `T3Projection`, `T3Outgoing`)
/// against the scripted T3 server the Diagnostics scenarios use: the Chats
/// list, an open chat, a send whose reply streams, and a dropped connection.
@MainActor
final class T3WireTests: XCTestCase {
    private let ids = T3FixtureRecipe.IDs.self

    private struct Rig {
        let server: T3ScriptedServer
        let store: T3ChatStore
    }

    private func rig(_ names: String = "projects,chats,running-turn", interval: Duration = .milliseconds(5)) async throws -> Rig {
        var recipe = try XCTUnwrap(T3FixtureRecipe(names: names))
        recipe.replyInterval = interval
        let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
        await server.serve(pipe)
        let store = T3ChatStore(rpc: T3RPC(pipe: pipe, options: .init(pingInterval: nil)),
                                options: .init(publishInterval: .zero, retryDelays: [.zero]))
        addTeardownBlock { await store.shutdown(); await server.stop() }
        return Rig(server: server, store: store)
    }

    /// Waits for a publish after which `condition` holds (the hang guard bounds it).
    private func wait(_ store: T3ChatStore, _ what: String, _ condition: (T3ChatStore) -> Bool) async {
        let updates = store.updates()
        if condition(store) { return }
        for await _ in updates where condition(store) { return }
        XCTFail("the store stopped publishing before: \(what)")
    }

    private func reply(_ store: T3ChatStore, _ threadId: String) -> (text: String, streaming: Bool)? {
        guard let projection = store.thread(threadId)?.projection else { return nil }
        let turn = T3Projection.conversation(projection).thread.turns?.last
        return turn?.items.last { $0.type == "agentMessage" }.map { ($0.text ?? "", $0.state == "streaming") }
    }

    /// Contract: the shell is the sidebar's catalog. Each Project lists its
    /// threads newest first with pinned ones leading, every thread has the
    /// detail an open chat needs, and no row names T3.
    func testShellCatalogListsProjectsThreadsAndDetails() throws {
        var shell = try XCTUnwrap(T3FixtureRecipe(names: "all")).shell
        let pinned = try XCTUnwrap(shell.threads.firstIndex { $0.id == ids.finishedChats[0] })
        shell.threads[pinned].pinnedAt = "2030-01-01T00:11:00.000Z"
        let plan = try XCTUnwrap(shell.threads.firstIndex { $0.id == ids.finishedChats[1] })
        shell.threads[plan].interactionMode = .plan
        shell.threads[plan].runtimeMode = .fullAccess
        shell.threads[plan].archivedAt = "2030-01-01T00:40:00.000Z"

        let catalog = T3Projection.catalog(shell)
        XCTAssertEqual(catalog.projects.map(\.id), [ids.cupolaProject, ids.notesProject])
        // Pinned first, then newest; the archived thread is not listed.
        XCTAssertEqual(catalog.threads[ids.cupolaProject]?.compactMap(\.conversationId),
                       [ids.finishedChats[0], ids.queueThread, ids.questionThread, ids.runningThread, ids.longHistoryThread])
        XCTAssertEqual(catalog.threads[ids.notesProject]?.compactMap(\.conversationId), [ids.approvalThread, ids.finishedChats[2]])
        XCTAssertEqual(catalog.pinned.map(\.thread.conversationId), [ids.finishedChats[0]])
        XCTAssertEqual(catalog.pinned.first?.projectId, ids.cupolaProject)
        XCTAssertEqual(catalog.families, [.claude])

        let detail = try XCTUnwrap(catalog.details[ids.runningThread])
        XCTAssertEqual(detail.projectId, ids.cupolaProject)
        XCTAssertEqual(detail.projectName, "Cupola")
        XCTAssertEqual(detail.title, "Add a dark mode toggle")
        XCTAssertEqual(detail.family, .claude)
        XCTAssertEqual(detail.model, "claude-haiku-4-5")
        XCTAssertEqual(detail.workingFolder, "/Users/fixture/Code/cupola")
        XCTAssertEqual(detail.workingFolderName, "cupola")
        XCTAssertEqual(detail.accessMode, .workspace)
        XCTAssertNil(detail.readOnlyReason)

        let archived = try XCTUnwrap(catalog.details[ids.finishedChats[1]])
        XCTAssertEqual(archived.isArchived, true)
        XCTAssertEqual(archived.accessMode, .fullAccess)
        XCTAssertEqual(archived.planMode, true)
    }

    /// Contract: a send is T3's `message.dispatch` keyed by the phone's client
    /// message ID, so a resend is the same command and the durable message is
    /// the bubble the composer already shows.
    func testOutgoingMessageIsKeyedByTheClientMessage() throws {
        let request = SendRequest(deviceId: "device", clientMessageId: "CLIENT-1", body: "Hello", attachmentIds: [])
        guard case .messageDispatch(let now) = T3Outgoing.message(threadId: "thread:1", request: request, queue: false) else {
            return XCTFail("not a message.dispatch")
        }
        XCTAssertEqual(now.type, "message.dispatch")
        XCTAssertEqual(now.commandId, T3Outgoing.commandId(clientMessageId: "CLIENT-1"))
        XCTAssertEqual(now.messageId, T3Outgoing.messageId(clientMessageId: "CLIENT-1"))
        XCTAssertEqual(now.text, "Hello")
        XCTAssertEqual(now.createdBy, .user)
        XCTAssertEqual(now.creationSource, .mobile)
        XCTAssertEqual(now.deliveryIntent, .auto)
        let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(T3Command.messageDispatch(now))) as? [String: Any])
        XCTAssertEqual((wire["dispatchMode"] as? [String: Any])?["type"] as? String, "start_immediately")
        XCTAssertEqual(wire["attachments"] as? [String], [])

        guard case .messageDispatch(let queued) = T3Outgoing.message(threadId: "thread:1", request: request, queue: true) else {
            return XCTFail("not a message.dispatch")
        }
        XCTAssertNil(queued.deliveryIntent)
        let queuedWire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(T3Command.messageDispatch(queued))) as? [String: Any])
        XCTAssertEqual((queuedWire["dispatchMode"] as? [String: Any])?["type"] as? String, "queue_after_active")

        // The receipt the composer keeps matches what it sent, so its pending
        // bubble clears when T3's message with that ID arrives.
        var intent = ComposerIntent()
        intent.draft = "Hello"
        try intent.begin(device: "device", clientMessageID: "CLIENT-1")
        let pending = try XCTUnwrap(intent.pending)
        try intent.accept(T3Outgoing.receipt(pending.request, threadId: "thread:1", queued: false), conversation: "thread:1")
        XCTAssertEqual(intent.pending?.receipt?.wonderMessageId, T3Outgoing.messageId(clientMessageId: "CLIENT-1"))
    }

    /// Contract: after a send the open chat shows the owner's message at once
    /// and the reply grows while its run is running (several publishes, each
    /// longer than the last), then ends complete; the Chats row follows.
    func testSendStreamsTheReplyLive() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig()
            let store = rig.store, thread = ids.finishedChats[0]
            store.start()
            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.status == .live && $0.shell.status == .live }
            XCTAssertEqual(reply(store, thread)?.text, "Settings now group appearance and notifications.")

            // Record every published length of the streaming reply.
            let updates = store.updates()
            let request = SendRequest(deviceId: "device", clientMessageId: "CLIENT-2", body: "Add a dark mode toggle", attachmentIds: [])
            let result = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: false))
            XCTAssertGreaterThan(result.sequence, 40)

            var lengths: [Int] = []
            for await _ in updates {
                guard let projection = store.thread(thread)?.projection else { continue }
                let run = projection.runs.last
                if run?.userMessageId == T3Outgoing.messageId(clientMessageId: "CLIENT-2"), let reply = reply(store, thread),
                   reply.streaming, lengths.last != reply.text.count {
                    lengths.append(reply.text.count)
                }
                if run?.status == .completed, run?.userMessageId == T3Outgoing.messageId(clientMessageId: "CLIENT-2") { break }
            }
            XCTAssertGreaterThanOrEqual(lengths.count, 5, "the reply arrived in one piece: \(lengths)")
            XCTAssertEqual(lengths, lengths.sorted(), "the reply never shrinks while it streams")

            let projection = try XCTUnwrap(store.thread(thread)?.projection)
            let conversation = T3Projection.conversation(projection)
            let recipeText = try XCTUnwrap(T3FixtureRecipe(names: "chats")).replyText
            XCTAssertEqual(reply(store, thread)?.text, recipeText)
            XCTAssertEqual(reply(store, thread)?.streaming, false)
            XCTAssertEqual(conversation.thread.turns?.last?.status, "completed")
            // The durable message is the one the composer sent.
            XCTAssertEqual(conversation.messages.last?.messageId, T3Outgoing.messageId(clientMessageId: "CLIENT-2"))
            XCTAssertEqual(conversation.messages.last?.body, "Add a dark mode toggle")
            XCTAssertEqual(conversation.thread.turns?.last?.items.filter { $0.type == "userMessage" }.count, 1)

            await wait(store, "the Chats row finished") { store in
                let row = store.shell.snapshot?.threads.first { $0.id == thread }
                return row?.status == .completed && row?.latestVisibleMessage?.text == recipeText
            }
            let row = try XCTUnwrap(store.shell.snapshot.map(T3Projection.catalog)?.threads[ids.cupolaProject]?.first { $0.conversationId == thread })
            XCTAssertFalse(row.isWorking)
            XCTAssertFalse(row.hasUnread, "a reply read in the open chat is not unread")
        }
    }

    /// Contract: a resend of the same client message is the same command; the
    /// server answers with the first receipt and starts no second run.
    func testResendIsTheSameCommand() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig()
            let store = rig.store, thread = ids.finishedChats[0]
            store.start()
            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.status == .live }
            let request = SendRequest(deviceId: "device", clientMessageId: "CLIENT-3", body: "Once", attachmentIds: [])
            let first = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: false))
            let second = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: false))
            XCTAssertEqual(first.sequence, second.sequence)
            await wait(store, "the reply finished") { $0.thread(thread)?.projection?.runs.last?.status == .completed }
            XCTAssertEqual(store.thread(thread)?.projection?.runs.count, 2, "the recipe's run and one for the message")
            let dispatched = await rig.server.dispatched
            XCTAssertEqual(dispatched.map(\.commandId), Array(repeating: T3Outgoing.commandId(clientMessageId: "CLIENT-3"), count: 2))
        }
    }

    /// Contract: a connection that drops while a reply streams resumes from
    /// the last applied sequence: the reply ends complete, with no duplicated
    /// message or item, and the chat list is live again.
    func testDroppedConnectionResumesTheStreamingReply() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig(interval: .milliseconds(20))
            let store = rig.store, thread = ids.finishedChats[0]
            store.start()
            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.status == .live && $0.shell.status == .live }
            let request = SendRequest(deviceId: "device", clientMessageId: "CLIENT-4", body: "Keep going", attachmentIds: [])
            _ = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: false))
            await wait(store, "the reply started") { [self] in (reply($0, thread)?.streaming ?? false) && (reply($0, thread)?.text.count ?? 0) > 10 }
            let sequenceAtDrop = try XCTUnwrap(store.thread(thread)?.sequence)

            await rig.server.dropConnections()
            await wait(store, "the reply finished after the drop") {
                $0.thread(thread)?.projection?.runs.last?.status == .completed && $0.thread(thread)?.status == .live && $0.shell.status == .live
            }
            let recipeText = try XCTUnwrap(T3FixtureRecipe(names: "chats")).replyText
            XCTAssertEqual(reply(store, thread)?.text, recipeText)
            let projection = try XCTUnwrap(store.thread(thread)?.projection)
            XCTAssertEqual(Set(projection.turnItems.compactMap { $0.key?.id }).count, projection.turnItems.count, "an item was duplicated")
            XCTAssertEqual(projection.messages.filter { $0.role == .user }.count, 2)
            XCTAssertEqual(projection.runs.count, 2)

            // The thread resumed from its cursor instead of reloading.
            let resumes = await rig.server.requests.filter { $0.tag == T3ScriptedServer.threadTag }.compactMap {
                (try? JSONSerialization.jsonObject(with: $0.payload) as? [String: Any])?["afterSequence"] as? Int
            }
            XCTAssertEqual(resumes.count, 1, "one resubscription after the drop")
            XCTAssertGreaterThanOrEqual(try XCTUnwrap(resumes.first), sequenceAtDrop - 1)
        }
    }

    /// Contract: Stop sends `run.interrupt` for the thread's active run; the
    /// run ends interrupted and nothing more streams.
    func testInterruptEndsTheRun() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig(interval: .milliseconds(50))
            let store = rig.store, thread = ids.finishedChats[0]
            store.start()
            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.status == .live }
            let request = SendRequest(deviceId: "device", clientMessageId: "CLIENT-5", body: "Long task", attachmentIds: [])
            _ = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: false))
            await wait(store, "the reply started") { [self] in reply($0, thread)?.streaming ?? false }
            let run = try XCTUnwrap(store.thread(thread)?.projection.flatMap(T3Outgoing.activeRun))
            _ = try await store.dispatch(T3Outgoing.interrupt(threadId: thread, runId: run, commandId: "stop-1"))
            await wait(store, "the run ended") { $0.thread(thread)?.projection?.runs.last?.status == .interrupted }
            XCTAssertNil(store.thread(thread)?.projection.flatMap(T3Outgoing.activeRun))
            XCTAssertEqual(T3Projection.conversation(try XCTUnwrap(store.thread(thread)?.projection)).thread.turns?.last?.status, "interrupted")
        }
    }

    /// Contract: a chat's modes are T3's own. The detail carries both; a change
    /// is `thread.runtime-mode.set` and `thread.interaction-mode.set` (only
    /// what changes, permission first), and the chat list then says the new
    /// modes. Labels are plain words and never name T3.
    func testModesAreSentAsT3CommandsAndComeBackInTheChatList() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig()
            let store = rig.store, thread = ids.finishedChats[0]
            store.start()
            await wait(store, "the chat list arrived") { $0.shell.snapshot != nil }
            let before = try XCTUnwrap(T3Projection.catalog(try XCTUnwrap(store.shell.snapshot)).details[thread]?.t3Modes)
            XCTAssertEqual(before, T3ThreadModes(runtimeMode: .approvalRequired, interactionMode: .default))

            var counter = 0
            let next = { () -> String in counter += 1; return "mode-\(counter)" }
            let desired = T3ThreadModes(runtimeMode: .fullAccess, interactionMode: .plan)
            let commands = T3Outgoing.modes(threadId: thread, from: before, to: desired, commandId: next)
            let wire = try commands.map { try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) as? [String: String]) }
            XCTAssertEqual(wire, [
                ["type": "thread.runtime-mode.set", "commandId": "mode-1", "threadId": thread, "runtimeMode": "full-access"],
                ["type": "thread.interaction-mode.set", "commandId": "mode-2", "threadId": thread, "interactionMode": "plan"],
            ])
            XCTAssertEqual(T3Outgoing.modes(threadId: thread, from: desired, to: desired, commandId: next).count, 0)
            XCTAssertEqual(T3Outgoing.modes(threadId: thread, from: desired,
                                            to: T3ThreadModes(runtimeMode: .fullAccess, interactionMode: .default), commandId: next).count, 1)

            for command in commands { _ = try await store.dispatch(command) }
            await wait(store, "the chat list said the new modes") {
                $0.shell.snapshot.flatMap { T3Projection.catalog($0).details[thread]?.t3Modes } == desired
            }
            let detail = try XCTUnwrap(T3Projection.catalog(try XCTUnwrap(store.shell.snapshot)).details[thread])
            XCTAssertEqual(detail.accessMode, .fullAccess)
            XCTAssertEqual(detail.planMode, true)
            let sent = await rig.server.requests.filter { $0.tag == T3ScriptedServer.dispatchTag }.compactMap {
                (try? JSONSerialization.jsonObject(with: $0.payload) as? [String: Any])?["type"] as? String
            }
            XCTAssertEqual(sent, ["thread.runtime-mode.set", "thread.interaction-mode.set"])

            // Every mode has words of its own, and none of them name T3.
            let words = T3ThreadModes.runtimeChoices.flatMap { [T3ThreadModes.title($0), T3ThreadModes.detail($0)] }
                + [T3ThreadModes.planTitle, T3ThreadModes.planDetail, desired.detail]
            XCTAssertEqual(Set(T3ThreadModes.runtimeChoices.map(T3ThreadModes.title)).count, 4)
            XCTAssertFalse(words.contains { $0.contains("T3") }, "\(words)")
            XCTAssertEqual(T3ThreadModes(runtimeMode: .unknown("future"), interactionMode: .default).title, "Mode unavailable")
        }
    }

    // MARK: Thread and Project actions

    private func wireObject(_ value: some Encodable) throws -> [String: AnyHashable] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: AnyHashable])
    }

    /// Contract: the Chats list's actions, fork, Edit from here and Project
    /// management go out in the shapes T3's contracts take (`orchestrationV2.ts`
    /// commands, `ProjectMutation`, `FilesystemBrowseInput`), Edit from here
    /// picks the restore point before the edited message's run, and T3's
    /// answers move the chat list (archive leaves it, the rollback shortens the history).
    func testThreadAndProjectActionsAreT3Commands() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let thread = ids.finishedChats[0]
            let at = "2030-01-01T00:00:00.000Z"
            let sent = try [
                T3ThreadActions.command(.title("New"), threadId: thread, commandId: "c1", visitedAt: at),
                T3ThreadActions.command(.pinned(true), threadId: thread, commandId: "c2", visitedAt: at),
                T3ThreadActions.command(.unread(true), threadId: thread, commandId: "c3", visitedAt: at),
                T3ThreadActions.command(.unread(false), threadId: thread, commandId: "c4", visitedAt: at),
                T3ThreadActions.command(.archived(true), threadId: thread, commandId: "c5", visitedAt: at),
                T3ThreadActions.delete(threadId: thread, commandId: "c6"),
                T3ThreadActions.command(.settled(true), threadId: thread, commandId: "c7", visitedAt: at),
                T3ThreadActions.command(.settled(false), threadId: thread, commandId: "c8", visitedAt: at),
                T3ThreadActions.command(.snoozed(until: at), threadId: thread, commandId: "c9", visitedAt: at),
                T3ThreadActions.command(.snoozed(until: nil), threadId: thread, commandId: "c10", visitedAt: at),
            ].map(wireObject)
            XCTAssertEqual(sent, [
                ["type": "thread.metadata.update", "commandId": "c1", "threadId": thread, "title": "New"],
                ["type": "thread.pin", "commandId": "c2", "threadId": thread],
                ["type": "thread.mark-unread", "commandId": "c3", "threadId": thread],
                ["type": "thread.visit", "commandId": "c4", "threadId": thread, "opened": false, "visitedAt": at],
                ["type": "thread.archive", "commandId": "c5", "threadId": thread],
                ["type": "thread.delete", "commandId": "c6", "threadId": thread],
                // The Settled shelf: un-settle is the owner's own choice, which T3's auto-settle then leaves alone.
                ["type": "thread.settle", "commandId": "c7", "threadId": thread],
                ["type": "thread.unsettle", "commandId": "c8", "threadId": thread, "reason": "user"],
                // Snooze until a time; waking it is the owner's own choice.
                ["type": "thread.snooze", "commandId": "c9", "threadId": thread, "snoozedUntil": at],
                ["type": "thread.unsnooze", "commandId": "c10", "threadId": thread, "reason": "user"],
            ])
            XCTAssertEqual(T3ThreadActions.changes(["isSettled": true]), [.settled(true)])
            XCTAssertEqual(T3ThreadActions.changes(["snoozedUntil": at]), [.snoozed(until: at)])
            XCTAssertEqual(T3ThreadActions.changes(["snoozedUntil": NSNull()]), [.snoozed(until: nil)])
            // T3's thread list (`isListedThreadLineage`, `settledOverride`): an agent task's thread and a side
            // chat are never rows, an archived chat is not listed, and a settled chat stays in its Project's
            // rows marked for the shelf, newest settled first there, and is never a pinned row.
            var shelves = T3FixtureRecipe([.chats, .shelves]).shell
            shelves.threads[shelves.threads.firstIndex { $0.id == ids.settledChat(3) }!].pinnedAt = at
            let listed = T3Projection.catalog(shelves)
            let rows = listed.threads.values.flatMap { $0 }
            XCTAssertEqual(rows.filter(\.settled).count, ids.settledCount)
            XCTAssertEqual(rows.filter { !$0.settled }.compactMap(\.conversationId).sorted(), ids.finishedChats.sorted())
            XCTAssertFalse(rows.contains { [ids.childThread, ids.sideChatThread].contains($0.conversationId) || ids.archivedChats.contains($0.conversationId ?? "") })
            XCTAssertEqual(listed.pinned, [])
            let host = SidebarHostProjects(hostID: "h", name: "Mac", isOnline: true, supportsProjects: true, projects: listed.projects,
                                           threads: listed.threads.mapValues { rows in var state = ProjectThreadsState(); state.threads = rows; state.hasLoaded = true; return state })
            func shelf(_ rows: [SidebarRow]) -> [String] {
                rows.compactMap { row in
                    switch row {
                    case .settledHeader(_, let count, let open): "Settled \(count) \(open ? "open" : "closed")"
                    case .settled(_, _, _, _, let thread, _): thread.conversationId
                    case .moreSettled(_, let hidden, _, _): "more \(hidden)"
                    case .snoozedHeader(_, let count, let open): "Snoozed \(count) \(open ? "open" : "closed")"
                    case .snoozed(_, _, _, _, let thread, _): thread.conversationId
                    default: nil
                    }
                }
            }
            let closed = SidebarProjection.rows(hosts: [host], expanded: [], selectedConversation: ids.settledChat(5), layout: .allChats)
            XCTAssertEqual(shelf(closed), ["Settled 12 closed", ids.settledChat(5)], "a closed shelf still lists the open chat")
            XCTAssertEqual(closed.last.map { shelf([$0]) }, [ids.settledChat(5)], "the shelf is last")
            let open = SidebarProjection.rows(hosts: [host], expanded: [], selectedConversation: nil, layout: .allChats,
                                              shownRows: SidebarProjection.ShownRows(), settledExpanded: [SidebarProjection.chatsShelf])
            XCTAssertEqual(shelf(open), ["Settled 12 open"] + (1...10).map(ids.settledChat) + ["more 2"])
            // Projects: each Project has its own shelf, under its chats.
            let notes = SidebarProjection.expansionKey(host: "h", project: ids.notesProject)
            let grouped = SidebarProjection.rows(hosts: [host], expanded: [notes], selectedConversation: nil, layout: .byProject, settledExpanded: [notes])
            XCTAssertEqual(shelf(grouped), ["Settled 4 open"] + [3, 6, 9, 12].map(ids.settledChat))

            // T3's snooze (`effectiveSnoozed`): until its time the chat is on the Snoozed shelf, above
            // Settled, soonest wake first; after it, back in its list where it was. A question asked
            // after it was snoozed wakes it early.
            let snoozedUntil = Int(T3Projection.milliseconds(at)!) + 3_600_000
            var snoozing = T3FixtureRecipe([.chats, .shelves]).shell
            let index = snoozing.threads.firstIndex { $0.id == ids.finishedChats[1] }!
            snoozing.threads[index].snoozedUntil = "2030-01-01T01:00:00.000Z"
            snoozing.threads[index].snoozedAt = at
            let snoozedRow = T3Projection.catalog(snoozing).threads.values.flatMap { $0 }.first { $0.conversationId == ids.finishedChats[1] }!
            XCTAssertEqual(snoozedRow.snoozedUntil, snoozedUntil)
            let snoozedHost = SidebarHostProjects(hostID: "h", name: "Mac", isOnline: true, supportsProjects: true, projects: listed.projects,
                                                  threads: T3Projection.catalog(snoozing).threads.mapValues { rows in
                                                      var state = ProjectThreadsState(); state.threads = rows; state.hasLoaded = true; return state })
            let asleep = SidebarProjection.rows(hosts: [snoozedHost], expanded: [], selectedConversation: nil, layout: .allChats,
                                                settledExpanded: [SidebarProjection.snoozedKey(SidebarProjection.chatsShelf)], now: snoozedUntil - 1)
            XCTAssertEqual(shelf(asleep), ["Snoozed 1 open", ids.finishedChats[1], "Settled 12 closed"])
            XCTAssertFalse(asleep.contains { if case .chat(_, _, _, let row, _) = $0 { row.conversationId == ids.finishedChats[1] } else { false } })
            let awake = SidebarProjection.rows(hosts: [snoozedHost], expanded: [], selectedConversation: nil, layout: .allChats, now: snoozedUntil)
            XCTAssertEqual(awake.compactMap { if case .chat(_, _, _, let row, _) = $0 { row.conversationId } else { nil } },
                           [ids.finishedChats[2], ids.finishedChats[1], ids.finishedChats[0]], "a woken chat is back where it was")
            snoozing.threads[index].pendingRuntimeRequest = T3PendingRuntimeRequestSummary(createdAt: "2030-01-01T00:10:00.000Z", id: "r", kind: .userInput)
            XCTAssertNil(T3Projection.catalog(snoozing).threads.values.flatMap { $0 }.first { $0.conversationId == ids.finishedChats[1] }!.snoozedUntil)

            // T3's older settled threads: a list subscribed with `omitOlderSettled` holds the 25 newest
            // settled and counts the rest per Project; pages read below the cut join the shelf, and a
            // row below what has been read stays off it, so the shelf never skips a thread.
            let full = T3FixtureRecipe([.chats, .shelves, .manySettled]).shell
            let trimmed = T3FixtureRecipe.omittingOlderSettled(full)
            XCTAssertEqual(trimmed.olderSettled?.counts.map(\.count).reduce(0, +), ids.settledCount + ids.manySettledCount - 25)
            var older = T3Projection.catalog(trimmed)
            XCTAssertEqual(older.threads.values.flatMap { $0 }.filter(\.settled).count, 25)
            XCTAssertEqual(older.olderSettled.values.reduce(0, +), ids.settledCount + ids.manySettledCount - 25)
            var paging = T3OlderSettledPaging()
            var held = trimmed
            let cut = T3OlderSettledCursor(settledAt: trimmed.olderSettled!.before)
            XCTAssertEqual(paging.frontier(trimmed.olderSettled!), cut)
            let first = T3FixtureRecipe.olderSettledPage(full, before: cut, projectIds: nil, limit: T3OlderSettledPaging.pageSize)
            XCTAssertEqual(first.threads.count, 25)
            held.threads += first.threads
            paging.read(first.threads)
            // A delta touched a much older settled chat that no page has reached yet.
            held.threads.append(full.threads.first { $0.id == ids.olderSettledChat(ids.manySettledCount) }!)
            older = T3Projection.catalog(held, paging: [T3OlderSettledShelf.allProjects: paging])
            XCTAssertEqual(older.threads.values.flatMap { $0 }.filter(\.settled).count, 50)
            XCTAssertEqual(older.olderSettled.values.reduce(0, +), ids.settledCount + ids.manySettledCount - 50)
            XCTAssertFalse(older.threads.values.flatMap { $0 }.contains { $0.conversationId == ids.olderSettledChat(ids.manySettledCount) })
            var pages = 1
            while let next = paging.frontier(trimmed.olderSettled!) {
                let page = T3FixtureRecipe.olderSettledPage(full, before: next, projectIds: nil, limit: T3OlderSettledPaging.pageSize)
                held.threads += page.threads.filter { row in !held.threads.contains { $0.id == row.id } }
                paging.read(page.threads)
                pages += 1
            }
            XCTAssertEqual(pages, 5)
            older = T3Projection.catalog(held, paging: [T3OlderSettledShelf.allProjects: paging])
            XCTAssertEqual(older.threads.values.flatMap { $0 }.filter(\.settled).count, ids.settledCount + ids.manySettledCount)
            XCTAssertEqual(older.olderSettled, [:])
            // Needs you, then working, then recent.
            let active = T3Projection.catalog(T3FixtureRecipe([.chats, .runningTurn, .approval]).shell)
            let activeHost = SidebarHostProjects(hostID: "h", name: "Mac", isOnline: true, supportsProjects: true, projects: active.projects,
                                                 threads: active.threads.mapValues { rows in var state = ProjectThreadsState(); state.threads = rows; state.hasLoaded = true; return state })
            let waiting = SidebarSessionFilter.attentionKey(host: "h", thread: "claude:" + ids.approvalThread)
            let order = SidebarProjection.rows(hosts: [activeHost], expanded: [], selectedConversation: nil, needsInput: [waiting], layout: .allChats)
                .compactMap { $0.chatRow?.thread.conversationId }
            XCTAssertEqual(order, [ids.approvalThread, ids.runningThread, ids.finishedChats[2], ids.finishedChats[1], ids.finishedChats[0]])
            XCTAssertEqual(T3ThreadActions.changes(["title": "A", "isPinned": false, "hasUnread": true, "isArchived": false, "other": 1]),
                           [.title("A"), .pinned(false), .unread(true), .archived(false)])
            // A composer model choice is T3's model-selection.set on the chat's own provider instance.
            XCTAssertEqual(T3ThreadActions.changes(["model": "haiku", "effort": "high"], instanceId: "claudeAgent"),
                           [.model(instanceId: "claudeAgent", model: "haiku")])
            XCTAssertEqual(T3ThreadActions.changes(["model": "haiku"]), [])
            XCTAssertEqual(try wireObject(T3ThreadActions.command(.model(instanceId: "claudeAgent", model: "haiku"), threadId: thread,
                                                                  commandId: "m1", visitedAt: at)),
                           ["type": "thread.model-selection.set", "commandId": "m1", "threadId": thread,
                            "modelSelection": ["instanceId": "claudeAgent", "model": "haiku"] as [String: AnyHashable]])
            // Another agent is T3's provider.switch to that agent's instance, with the model it starts on.
            XCTAssertEqual(try wireObject(T3ThreadActions.switchProvider(threadId: thread, instanceId: "codex", model: "gpt-fixture", commandId: "s1")),
                           ["type": "provider.switch", "commandId": "s1", "threadId": thread,
                            "modelSelection": ["instanceId": "codex", "model": "gpt-fixture"] as [String: AnyHashable]])
            let fork = try wireObject(T3ThreadActions.fork(sourceThreadId: thread, targetThreadId: "t2", runId: "run:1", commandId: "f"))
            XCTAssertEqual(fork["sourcePoint"], ["type": "run", "runId": "run:1"] as [String: AnyHashable])
            XCTAssertEqual(fork["targetThreadId"], "t2")
            XCTAssertEqual(try wireObject(T3ThreadActions.fork(sourceThreadId: thread, targetThreadId: "t2", runId: nil, commandId: "f"))["sourcePoint"],
                           ["type": "latest_stable"] as [String: AnyHashable])

            // Projects and folders.
            XCTAssertEqual(try wireObject(T3ProjectMutation.create(commandId: "p1", projectId: "project:x", title: "X", workspaceRoot: "/a/x", createFolder: true)),
                           ["type": "project.create", "commandId": "p1", "projectId": "project:x", "title": "X", "workspaceRoot": "/a/x",
                            "createWorkspaceRootIfMissing": true])
            XCTAssertEqual(try wireObject(T3ProjectMutation.update(commandId: "p2", projectId: "project:x", title: nil, workspaceRoot: nil, archived: true)),
                           ["type": "project.update", "commandId": "p2", "projectId": "project:x", "archived": true])
            XCTAssertEqual(try wireObject(T3ProjectMutation.delete(commandId: "p3", projectId: "project:x")),
                           ["type": "project.delete", "commandId": "p3", "projectId": "project:x", "force": true])
            XCTAssertEqual(T3FolderBrowse.Input(folder: nil).partialPath, "~/")
            XCTAssertEqual(T3FolderBrowse.Input(folder: "/Users/a").partialPath, "/Users/a/")
            XCTAssertEqual(T3FolderBrowse.parent(of: "/Users/a"), "/Users")
            XCTAssertEqual(T3FolderBrowse.parent(of: "/Users"), "/")
            XCTAssertNil(T3FolderBrowse.parent(of: "/"))
            XCTAssertEqual(T3ThreadSearch.mark("The <b>Garden</b> and garden", query: "garden"),
                           "The b<mark>Garden</mark>/b and <mark>garden</mark>")

            // Against the scripted server: archive leaves the chat list; Edit from here rolls back.
            let rig = try await rig("projects,chats")
            let store = rig.store
            store.start()
            await wait(store, "the chat list arrived") { $0.shell.snapshot != nil }
            _ = try await store.dispatch(T3ThreadActions.command(.archived(true), threadId: ids.finishedChats[1], commandId: "a", visitedAt: at))
            await wait(store, "the archived chat left the list") { !($0.shell.snapshot?.threads.contains { $0.id == self.ids.finishedChats[1] } ?? true) }

            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.projection != nil }
            let projection = try XCTUnwrap(store.thread(thread)?.projection)
            let run = try XCTUnwrap(projection.runs.first)
            XCTAssertThrowsError(try T3ThreadActions.rollback(projection, beforeRunId: "run:missing", restoreFiles: false, commandId: "r"))
            let rollback = try wireObject(T3ThreadActions.rollback(projection, beforeRunId: run.id, restoreFiles: false, commandId: "r"))
            XCTAssertEqual(rollback["checkpointId"], "checkpoint:\(thread):0")
            XCTAssertEqual(rollback["scopeId"], "scope:\(thread)")
            XCTAssertEqual(rollback["restoreFiles"], false)
            XCTAssertEqual(T3ThreadActions.removedTurns(projection, from: run.id), 1)
            _ = try await store.dispatch(T3ThreadActions.rollback(projection, beforeRunId: run.id, restoreFiles: false, commandId: "r"))
            await wait(store, "the history went back to before the message") { $0.thread(thread)?.projection?.runs.isEmpty == true }
        }
    }

    // MARK: Queue

    private func queue(_ store: T3ChatStore, _ threadId: String) -> [QueuedMessage] {
        store.thread(threadId)?.projection.map(T3Queue.items) ?? []
    }

    /// Contract: T3's queued runs are the queue dock's items in T3's delivery
    /// order, kept out of the timeline, and Edit, Move, Remove and Send now go
    /// out as T3's queue commands with the result T3 applies. A command for a
    /// run no longer queued is refused, not applied.
    func testQueuedMessagesEditMoveRemoveAndSteer() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig("projects,queue")
            let store = rig.store, thread = ids.queueThread
            store.start()
            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.status == .live }
            let projection = try XCTUnwrap(store.thread(thread)?.projection)
            XCTAssertEqual(queue(store, thread).map(\.body), T3FixtureRecipe.queuedTexts)
            XCTAssertEqual(queue(store, thread).map(\.id), ids.queuedRuns)
            let running = "run:\(thread):1"
            XCTAssertEqual(T3Outgoing.activeRun(projection), running, "Stop targets the running turn, not a queued one")
            XCTAssertEqual(T3Queue.steerTarget(projection), running)
            let page = T3Projection.conversation(projection)
            XCTAssertEqual(page.activeTurnID, running, "a queued run is not the active turn")
            XCTAssertFalse(page.thread.turns?.contains { ids.queuedRuns.contains($0.id) } ?? true, "queued runs are not turns")

            // A send behind the running turn joins the end of the queue.
            let request = SendRequest(deviceId: "device", clientMessageId: "CLIENT-Q", body: "And the screenshots.", attachmentIds: [])
            _ = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: true))
            await wait(store, "the send was queued") { [self] in queue($0, thread).count == 3 }
            XCTAssertEqual(queue(store, thread).last?.clientMessageId, T3Outgoing.messageId(clientMessageId: "CLIENT-Q"))

            // Edit.
            _ = try await store.dispatch(T3Queue.edit(threadId: thread, runId: ids.queuedRuns[1], text: "Also update the changelog and README.", commandId: "edit-1"))
            await wait(store, "the edit applied") { [self] in queue($0, thread)[1].body == "Also update the changelog and README." }

            // Move the second earlier: it goes in front of the first.
            let items = queue(store, thread)
            let earlier = try XCTUnwrap(T3Queue.reorderTarget(items, moving: items[1].id, by: -1))
            XCTAssertEqual(earlier, items[0].id)
            _ = try await store.dispatch(T3Queue.reorder(threadId: thread, runId: items[1].id, beforeRunId: earlier, commandId: "move-1"))
            await wait(store, "the move applied") { [self] in queue($0, thread).map(\.id) == [items[1].id, items[0].id, items[2].id] }
            // Moving the first later goes in front of the third; moving the last later leaves the list.
            let moved = queue(store, thread)
            XCTAssertEqual(T3Queue.reorderTarget(moved, moving: moved[0].id, by: 1), .some(moved[2].id))
            XCTAssertEqual(T3Queue.reorderTarget(moved, moving: moved[1].id, by: 1), .some(nil), "nil: the end of the queue")
            XCTAssertNil(T3Queue.reorderTarget(moved, moving: moved[2].id, by: 1) as Any?)

            // Remove: the message leaves the queue and shows nowhere.
            _ = try await store.dispatch(T3Queue.cancel(threadId: thread, runId: ids.queuedRuns[0], commandId: "cancel-1"))
            await wait(store, "the removal applied") { [self] in !queue($0, thread).contains { $0.id == ids.queuedRuns[0] } }
            let rows = T3Projection.conversation(try XCTUnwrap(store.thread(thread)?.projection)).rows(author: "Agent")
            XCTAssertFalse(rows.contains { $0.text == T3FixtureRecipe.queuedTexts[0] }, "a removed message is not in the conversation")

            // Send now: the message joins the running turn.
            _ = try await store.dispatch(T3Queue.promote(threadId: thread, queuedRunId: ids.queuedRuns[1], targetRunId: running, commandId: "steer-1"))
            @MainActor func steered(_ store: T3ChatStore) -> [String?] {
                guard let projection = store.thread(thread)?.projection else { return [] }
                return T3Projection.conversation(projection).rows(author: "Agent")
                    .filter { $0.isUser && $0.text == "Also update the changelog and README." }.map(\.turnId)
            }
            await wait(store, "the steer applied") { [self] in !queue($0, thread).contains { $0.id == ids.queuedRuns[1] } && !steered($0).isEmpty }
            XCTAssertEqual(steered(store), [running], "the message shows once, in the running turn")
            XCTAssertEqual(queue(store, thread).map(\.body), ["And the screenshots."])

            // A run that is no longer queued: T3 refuses, nothing changes.
            do {
                _ = try await store.dispatch(T3Queue.edit(threadId: thread, runId: ids.queuedRuns[0], text: "Too late", commandId: "edit-2"))
                XCTFail("editing a removed message should be refused")
            } catch let error as T3RPCError {
                XCTAssertFalse(error.isConnectionLoss, "\(error)")
            }
            let sent = await rig.server.queueCommands.map { command -> String in
                switch command {
                case .queuedRunEdit: "edit"; case .queuedRunReorder: "reorder"; case .queuedRunCancel: "cancel"
                case .queuedMessagePromoteToSteer: "promote"; default: "other"
                }
            }
            XCTAssertEqual(sent, ["edit", "reorder", "cancel", "promote", "edit"])
        }
    }

    /// Contract: the next queued message starts when the turn before it ends;
    /// after Stop (which holds the queue) it waits.
    func testQueueStartsNextAfterTheTurnUnlessStopped() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig(interval: .milliseconds(20))
            let store = rig.store, thread = ids.finishedChats[0]
            store.start()
            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.status == .live }
            func send(_ id: String, queue: Bool) async throws {
                let request = SendRequest(deviceId: "device", clientMessageId: id, body: "Message \(id)", attachmentIds: [])
                _ = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: queue))
            }
            try await send("A", queue: false)
            await wait(store, "A is running") { $0.thread(thread)?.projection.flatMap(T3Outgoing.activeRun) != nil }
            try await send("B", queue: true)
            await wait(store, "B is queued") { [self] in queue($0, thread).map(\.body) == ["Message B"] }
            await wait(store, "B started after A") { [self] in
                queue($0, thread).isEmpty && $0.thread(thread)?.projection.flatMap(T3Queue.activeRun)?.userMessageId == T3Outgoing.messageId(clientMessageId: "B")
            }
            try await send("C", queue: true)
            await wait(store, "C is queued") { [self] in queue($0, thread).map(\.body) == ["Message C"] }
            let run = try XCTUnwrap(store.thread(thread)?.projection.flatMap(T3Outgoing.activeRun))
            _ = try await store.dispatch(T3Outgoing.interrupt(threadId: thread, runId: run, commandId: "stop-q"))
            await wait(store, "B stopped") { $0.thread(thread)?.projection.flatMap(T3Queue.activeRun) == nil }
            let projection = try XCTUnwrap(store.thread(thread)?.projection)
            XCTAssertEqual(T3Queue.items(projection).map(\.body), ["Message C"], "Stop holds the queue")
            XCTAssertEqual(T3Queue.queuedRuns(projection).first?.queueHeld, true)
            XCTAssertNil(T3Queue.steerTarget(projection), "nothing is running to steer into")
        }
    }

    // MARK: Alerts

    /// Contract: a reply that finishes or fails in T3's chat list alerts once
    /// (with the agent's last words when it finished); a stop, a chat that
    /// was not known to be working, and the chat on screen do not.
    func testEndedRepliesAlertOnce() throws {
        let recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,chats,running-turn,queue"))
        let before = recipe.shell.threads
        var after = before
        let running = try XCTUnwrap(after.firstIndex { $0.id == ids.runningThread })
        after[running] = T3FixtureRecipe.finished(after[running], reply: "Dark mode is in Settings › Appearance.", minute: 25)
        let queued = try XCTUnwrap(after.firstIndex { $0.id == ids.queueThread })
        after[queued] = T3FixtureRecipe.finished(after[queued], reply: "", minute: 28)
        after[queued].status = .interrupted
        var failedAfter = after
        failedAfter[running].status = .failed

        let ended = T3Alerts.ended(before: before, after: after)
        XCTAssertEqual(ended.map(\.conversation), [ids.runningThread], "the stopped chat does not alert")
        XCTAssertEqual(ended.first?.reply, "Dark mode is in Settings › Appearance.")
        XCTAssertEqual(T3Alerts.ended(before: failedAfter, after: failedAfter), [], "not working before: no news")
        XCTAssertEqual(T3Alerts.ended(before: before, after: failedAfter).first?.failed, true)
        XCTAssertNil(T3Alerts.ended(before: before, after: failedAfter).first?.reply)

        var alerts = InAppAlertQueue()
        let address = InAppAlertAddress(host: "host", conversation: ids.runningThread)
        let end = try XCTUnwrap(ended.first)
        let now = Date()
        XCTAssertTrue(alerts.receiveReplyEnded(address, key: end.key, failed: end.failed, reply: end.reply,
                                               occurredAt: end.occurredAt, onScreen: [], now: now))
        XCTAssertEqual(alerts.alerts.map(\.kind), [.finished])
        XCTAssertEqual(alerts.alerts.first?.summary, "Dark mode is in Settings › Appearance.")
        XCTAssertFalse(alerts.receiveReplyEnded(address, key: end.key, failed: false, reply: end.reply,
                                                occurredAt: end.occurredAt, onScreen: [], now: now), "the same end alerts once")
        var watching = InAppAlertQueue()
        XCTAssertFalse(watching.receiveReplyEnded(address, key: end.key, failed: false, reply: end.reply,
                                                  occurredAt: end.occurredAt, onScreen: [address], now: now))
        XCTAssertTrue(watching.alerts.isEmpty, "the chat on screen stays quiet")
    }

    // MARK: New chat's agents

    /// Contract: New chat lists every provider T3 reports in T3's order, ACP
    /// agents included, except ones turned off in settings (T3's picker leaves
    /// those out too). One that can't start a chat stays listed, with why in
    /// plain words; models carry their provider's agent; names follow T3.
    func testProvidersBecomeNewChatAgentsWithReasons() throws {
        let catalog = T3ProviderCatalog(T3FixtureRecipe.providers() + [nil], computer: "Studio")
        XCTAssertEqual(catalog.families.map(\.rawValue), ["claude", "codex", "acp_gemini", "cursor", "opencode"])
        XCTAssertEqual(catalog.providers.map(\.name), ["Claude", "Codex", "Gemini CLI", "Cursor", "OpenCode"])
        XCTAssertEqual(catalog.providers.map(\.unavailableReason), [
            nil, nil, nil, "Signed out. Sign in to Cursor on Studio.", "Not installed on Studio."])
        let acp = try XCTUnwrap(catalog.provider(.other("acp_gemini")))
        XCTAssertTrue(acp.isACP)
        XCTAssertEqual(acp.initials, "GC")
        XCTAssertEqual(acp.accentColor, "#4285f4")
        XCTAssertEqual(acp.runtimeModes, ["approval-required", "full-access"])
        XCTAssertEqual(catalog.provider(.claude)?.runtimeModes, ["approval-required", "auto-accept-edits", "auto", "full-access"])
        XCTAssertEqual(catalog.options.models.filter { $0.family == .other("acp_gemini") }.map(\.id), ["default", "gemini-3-pro"])
        XCTAssertEqual(catalog.options.models.filter { $0.family == .claude }.first { $0.isDefault == true }?.id, "claude-opus-5-5")
        XCTAssertFalse(catalog.providers.compactMap(\.unavailableReason).contains { $0.contains("T3") })
        // The composer's send check: signed out first, then a model the computer no longer lists; an unlisted provider is T3's call.
        XCTAssertEqual(catalog.sendIssue(family: .cursor, model: "anything", computer: "Studio"),
                       "Cursor is signed out. Sign in to Cursor on Studio, then try again.")
        XCTAssertEqual(catalog.sendIssue(family: .claude, model: "claude-gone", computer: "Studio"),
                       "This model is no longer available on Studio. Choose another model.")
        XCTAssertNil(catalog.sendIssue(family: .claude, model: "claude:claude-opus-5-5", computer: "Studio"))
        XCTAssertNil(catalog.sendIssue(family: .claude, model: nil, computer: "Studio"))
        XCTAssertNil(catalog.sendIssue(family: .other("kiro"), model: "x", computer: "Studio"))

        // A provider that is limited or broken says so, with T3's own message when it has one.
        func reason(_ status: T3ServerProviderState, auth: T3ServerProviderAuthStatus = .authenticated, message: String? = nil,
                    availability: T3ServerProviderAvailability? = nil, why: String? = nil, models: Int = 1) -> String? {
            let snapshot = T3ServerProvider(auth: .init(status: auth), availability: availability, checkedAt: "2030-01-01T00:00:00.000Z",
                                            driver: "grok", enabled: true, installed: true, instanceId: "grok", message: message,
                                            models: Array(repeating: T3ServerProviderModel(isCustom: false, name: "Grok", slug: "grok-build"), count: models),
                                            status: status, unavailableReason: why)
            return T3ProviderCatalog([snapshot], computer: "Studio").providers.first?.unavailableReason
        }
        XCTAssertNil(reason(.ready))
        XCTAssertEqual(reason(.ready, models: 0), "No models available on Studio.")
        XCTAssertEqual(reason(.warning), "Still checking on Studio. Try again in a moment.")
        XCTAssertEqual(reason(.error, message: "Grok needs an update."), "Grok needs an update.")
        XCTAssertEqual(reason(.error), "Not working on Studio right now.")
        XCTAssertEqual(reason(.ready, availability: .unavailable, why: "Your organization doesn’t allow Grok."), "Your organization doesn’t allow Grok.")

        // T3's naming: an instance's own name, else a second instance's id in words.
        func name(_ instance: String, driver: String, displayName: String? = nil) -> String {
            T3ProviderCatalog.displayName(T3ServerProvider(auth: .init(status: .authenticated), checkedAt: "", displayName: displayName,
                                                           driver: driver, enabled: true, installed: true, instanceId: instance,
                                                           models: [], status: .ready))
        }
        XCTAssertEqual(name("codex", driver: "codex"), "Codex")
        XCTAssertEqual(name("codex_work", driver: "codex"), "Codex Work")
        XCTAssertEqual(name("codex", driver: "codex", displayName: "Codex"), "Codex")
        XCTAssertEqual(name("acp_gemini", driver: "acpRegistry", displayName: "Gemini CLI"), "Gemini CLI")
        XCTAssertEqual(name("acpRegistry", driver: "acpRegistry"), "ACP agent")

        // Usage: T3's account limits on the provider snapshot, not a Cupola route.
        guard case .limits(let claude)? = T3UsageLimits.read(catalog.provider(.claude)) else { return XCTFail("Claude's limits") }
        XCTAssertEqual(claude.windows.map(\.id), ["five_hour", "seven_day", "seven_day_fable"])
        XCTAssertEqual(claude.windows.map(\.usedPercent), [14, 8, 22])
        XCTAssertEqual(claude.windows.first?.windowDurationMins, 300)
        let reset = try XCTUnwrap(claude.windows.first?.resetsAt)
        XCTAssertEqual(reset.timeIntervalSinceNow, 2 * 3_600, accuracy: 60)
        XCTAssertEqual(claude.accountEmail, "owner@example.com")
        XCTAssertNotNil(claude.checkedAt)
        XCTAssertNil(T3UsageLimits.read(acp), "an agent T3 reads no limits for has no Usage entry")
        var limits = T3FixtureRecipe.usageLimits([])
        limits.unavailable = .init(message: "Sign in to Codex.", reason: .probeFailed)
        func read(_ limits: T3ServerProviderUsageLimits) -> T3UsageLimits.Read? {
            let snapshot = T3ServerProvider(auth: .init(status: .authenticated), checkedAt: "", driver: "codex", enabled: true,
                                            installed: true, instanceId: "codex", models: [], status: .ready, usageLimits: limits)
            return T3UsageLimits.read(T3ProviderCatalog([snapshot], computer: "Studio").providers.first)
        }
        XCTAssertEqual(read(limits), .unavailable("Sign in to Codex."))
        limits.unavailable = .init(reason: .unsupported)
        XCTAssertEqual(read(limits), .unsupported)
        // After a failed probe T3 keeps the last good bars, and so does the phone.
        var kept = T3FixtureRecipe.usageLimits([("primary", .session, "Session", 50, 300)])
        kept.unavailable = .init(reason: .probeFailed)
        guard case .limits(let last)? = read(kept) else { return XCTFail("the last good bars") }
        XCTAssertEqual(last.windows.map(\.usedPercent), [50])
    }

    /// Contract: `subscribeServerConfig` gives the whole provider list first
    /// and each recheck after (`providerStatuses`); fields the picker does not
    /// read, and other event types, never fail it.
    func testProviderStreamGivesTheListThenEachRecheck() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,providers"))
            let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)
            let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
            addTeardownBlock { await rpc.close(); await server.stop() }
            let stream = try await rpc.stream(T3ProviderConfigEvent.tag, payload: T3ProviderConfigEvent.payload)
            var lists: [[String?]] = []
            for try await event in stream.decoded(as: T3ProviderConfigEvent.self) {
                guard case .providers(let list) = event else { continue }
                let catalog = T3ProviderCatalog(list, computer: "Studio")
                lists.append(catalog.providers.map(\.unavailableReason))
                if lists.count == 1 { await server.updateProviders(T3FixtureRecipe.providers(cursorSignedIn: true)) }
                else { break }
            }
            XCTAssertEqual(lists, [[nil, nil, nil, "Signed out. Sign in to Cursor on Studio.", "Not installed on Studio."],
                                   [nil, nil, nil, nil, "Not installed on Studio."]])
            let sent = await server.requests.first { $0.tag == T3ProviderConfigEvent.tag }
            let payload = try XCTUnwrap(sent.flatMap { try JSONSerialization.jsonObject(with: $0.payload) as? [String: Bool] })
            XCTAssertEqual(payload, ["workspaceSnapshotsOnDemand": true, "providerCatalogsOnDemand": true])
        }
        // A whole config (other fields included) and unknown events decode.
        let config = #"{"version":1,"type":"snapshot","config":{"cwd":"/x","keybindings":[],"settings":{"future":1},"providers":[null]}}"#
        XCTAssertEqual(try JSONDecoder().decode(T3ProviderConfigEvent.self, from: Data(config.utf8)), .providers([nil]))
        let other = #"{"version":1,"type":"keybindingsUpdated","payload":{"keybindings":[],"issues":[]}}"#
        XCTAssertEqual(try JSONDecoder().decode(T3ProviderConfigEvent.self, from: Data(other.utf8)), .other)
    }

    // MARK: Provider settings

    /// Contract: Settings › Providers on T3. Each provider gets one status
    /// word from its snapshot; sign-in runs T3's `provider.auth.start` and
    /// follows `provider.auth.subscribe` to the device code and success, with
    /// the computer taking any browser callback (`callbackMode: server`);
    /// sign-out is `provider.auth.logout`; install follows
    /// `provider.install.subscribe` until T3 lists the provider ready; a hidden
    /// model (`setModelsHidden`) leaves New chat's picker but stays in Settings.
    func testProviderSettingsSignInInstallAndModelsShownOnT3() async throws {
        let words = T3ProviderCatalog(T3FixtureRecipe.providers(), computer: "Studio").providers.map(\.setup.status.word)
        XCTAssertEqual(words, ["Ready", "Ready", "Ready", "Sign in", "Not installed"])
        let claude = try XCTUnwrap(T3ProviderCatalog(T3FixtureRecipe.providers(), computer: "Studio").provider(.claude))
        XCTAssertEqual(claude.setup.account, "owner@example.com")
        XCTAssertTrue(claude.setup.canLogout)
        let opus = try XCTUnwrap(claude.settingsModels.first)
        XCTAssertEqual(opus.efforts.map(\.id), ["low", "medium", "high", "max"])
        XCTAssertEqual(opus.defaultEffort, "high")
        XCTAssertEqual(opus.speeds.map(\.id), ["default", "fast"], "T3's fast switch is Cupola's fast tier")
        XCTAssertEqual(claude.settingsModels.last?.efforts, [], "a model without T3's choices offers none")
        // T3 Code v0.1.13: an agent's own session mode (`role: mode`) is not an effort or a speed, whatever its id.
        let gemini = try XCTUnwrap(T3FixtureRecipe.providers().first { $0.instanceId == "acp_gemini" }?.models.last)
        XCTAssertEqual(gemini.capabilities?.optionDescriptors?.count, 1)
        XCTAssertEqual(T3ProviderSettingsModel(gemini, hidden: false).options(effort: "yolo", speed: "yolo"), [])
        let modes = try JSONDecoder().decode(T3ServerProviderModel.self, from: Data(#"""
            {"slug":"m","name":"M","isCustom":false,"capabilities":{"optionDescriptors":[
              {"id":"effort","label":"Mode","type":"select","role":"mode","options":[{"id":"yolo","label":"YOLO"}]},
              {"id":"fastMode","label":"Skip approvals","type":"boolean","role":"mode","currentValue":true},
              {"id":"thought_level","label":"Thinking","type":"select","role":"reasoning","options":[{"id":"deep","label":"Deep"}]}]}}
            """#.utf8))
        let picked = T3ProviderSettingsModel(modes, hidden: false)
        XCTAssertEqual(picked.efforts.map(\.id), ["deep"])
        XCTAssertEqual(picked.speeds, [])

        try await withHangGuard(seconds: 30) { @MainActor in
            let recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,providers"))
            let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)
            let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
            defer { Task { await rpc.close(); await server.stop() } }
            var config = try await rpc.stream(T3ProviderConfigEvent.tag, payload: T3ProviderConfigEvent.payload).makeAsyncIterator()
            var hidden: [String: [String]] = [:]
            /// The next provider list on the config stream, with the hidden models seen so far.
            func nextCatalog() async throws -> T3ProviderCatalog {
                while let item = try await config.next() {
                    if case .hidden(let models) = try JSONDecoder().decode(T3ModelPreferencesEvent.self, from: item) { hidden = models }
                    if case .providers(let list) = try JSONDecoder().decode(T3ProviderConfigEvent.self, from: item) {
                        return T3ProviderCatalog(list, computer: "Studio", hiddenModels: hidden)
                    }
                }
                throw T3RPCError.closed
            }
            _ = try await nextCatalog()

            // Sign in to Cursor: starting, then a device code to enter anywhere, then signed in.
            var signIn = try await rpc.stream(T3ProviderSetupCalls.authSubscribe, payload: T3ProviderSetupCalls.Instance("cursor"))
                .decoded(as: T3ProviderAuthState.self).makeAsyncIterator()
            let idle = try await signIn.next()
            XCTAssertEqual(idle?.phase, .idle)
            let started = try await rpc.call(T3ProviderSetupCalls.authStart, payload: T3ProviderSetupCalls.Start(instanceId: "cursor", methodId: nil),
                                             as: T3ProviderAuthState.self)
            XCTAssertEqual(started.phase, .starting)
            XCTAssertTrue(started.isActive)
            let waiting = try await signIn.next()
            XCTAssertEqual(waiting?.interaction, .deviceCode(id: "device:1", url: URL(string: "https://cursor.example/device")!, userCode: "QXRT-7KPM"))
            await server.finishSignIn()
            var phases: [T3ProviderAuthState.Phase] = []
            while let state = try await signIn.next() { phases.append(state.phase); if state.phase == .succeeded { break } }
            XCTAssertEqual(phases, [.verifying, .succeeded])
            let signedIn = try await nextCatalog()
            XCTAssertEqual(signedIn.provider(instanceId: "cursor")?.setup.status, .ready)
            XCTAssertEqual(signedIn.provider(instanceId: "cursor")?.setup.account, "owner@example.net")
            let start = await server.requests.first { $0.tag == T3ProviderSetupCalls.authStart }
            let startPayload = try XCTUnwrap(start.flatMap { try JSONSerialization.jsonObject(with: $0.payload) as? [String: String] })
            XCTAssertEqual(startPayload, ["instanceId": "cursor", "callbackMode": "server"])

            // Sign out of Codex.
            let out = try await rpc.call(T3ProviderSetupCalls.authLogout, payload: T3ProviderSetupCalls.Instance("codex"), as: T3ProviderAuthState.self)
            XCTAssertEqual(out.phase, .idle)
            let signedOut = try await nextCatalog()
            XCTAssertEqual(signedOut.provider(instanceId: "codex")?.setup.status, .signIn)

            // Install OpenCode: progress, then T3 lists it ready.
            var install = try await rpc.stream(T3ProviderSetupCalls.installSubscribe, payload: T3ProviderSetupCalls.Instance("opencode"))
                .decoded(as: T3ProviderInstallState.self).makeAsyncIterator()
            _ = try await install.next()
            let begun = try await rpc.call(T3ProviderSetupCalls.installStart, payload: T3ProviderSetupCalls.Instance("opencode"),
                                           as: T3ProviderInstallState.self)
            XCTAssertEqual(begun.fraction, 0)
            var lines: [String] = []
            while let state = try await install.next() { lines.append(state.line(computer: "Studio")); if !state.isActive { break } }
            XCTAssertEqual(lines.first, "Downloading 14 MB of 42 MB")
            XCTAssertEqual(lines.suffix(3), ["Unpacking on Studio…", "Checking the download on Studio…", "Installed version 1.4.0."])
            let installed = try await nextCatalog()
            XCTAssertEqual(installed.provider(instanceId: "opencode")?.setup.status, .ready)

            // Models shown: hiding Sonnet leaves the picker; Settings still lists it, marked hidden.
            _ = try await rpc.call(T3ProviderSetupCalls.updateSettings,
                                   payload: T3ProviderSetupCalls.ModelHidden(instanceId: "claudeAgent", model: "claude-sonnet-5-5", hidden: true), as: T3JSON.self)
            await server.updateProviders(await server.providers)
            let after = try await nextCatalog()
            XCTAssertEqual(hidden, ["claudeAgent": ["claude-sonnet-5-5"]])
            XCTAssertEqual(after.options.models.filter { $0.family == .claude && !$0.hidden }.map(\.id), ["claude-opus-5-5", "claude-haiku-5-5"])
            XCTAssertEqual(after.provider(.claude)?.settingsModels.filter(\.hidden).map(\.id), ["claude-sonnet-5-5"])
        }

        // A sign-in interaction this build does not know, or a link that isn't a web page, waits on the computer.
        let odd = #"{"instanceId":"x","phase":"waiting","flowId":"f","authorizationUrl":null,"expiresAt":null,"message":null,"interaction":{"type":"hologram","id":"h"}}"#
        XCTAssertEqual(try JSONDecoder().decode(T3ProviderAuthState.self, from: Data(odd.utf8)).interaction, .unknown)
        let file = #"{"instanceId":"x","phase":"waiting","flowId":"f","authorizationUrl":null,"expiresAt":null,"message":null,"interaction":{"type":"browser","id":"b","url":"file:///etc/passwd","requiresConsent":false}}"#
        XCTAssertEqual(try JSONDecoder().decode(T3ProviderAuthState.self, from: Data(file.utf8)).interaction, .unknown)
    }

    /// Contract: T3's provider and settings payloads as Settings › Providers
    /// and the composer read and write them.
    /// - A provider turned off (`enabled: false`) stays out of New chat and is
    ///   listed in Settings as "Off"; turning it on is `server.updateSettings`
    ///   with a `providerInstanceMutation` upsert of the instance as T3 keeps it.
    /// - A model's effort and speed come from its `optionDescriptors` and go
    ///   back as the selection's `options` (`{id, value}`, the descriptor's own id).
    /// - The default model is `settings.defaultModelSelection`, written with
    ///   `server.updateSettings` `{patch: {defaultModelSelection}}`.
    /// - A provider this build cannot read is left out; the others still decode.
    func testProviderEnableDefaultModelAndOptionsOnT3() async throws {
        let catalog = T3ProviderCatalog(T3FixtureRecipe.providers(), computer: "Studio")
        XCTAssertEqual(catalog.all.filter { !$0.enabled }.map(\.instanceId), ["kiro", "antigravity"])
        XCTAssertFalse(catalog.providers.contains { !$0.enabled }, "New chat offers only providers that are on")
        let off = try XCTUnwrap(catalog.provider(instanceId: "antigravity"))
        XCTAssertEqual(off.name, "Antigravity")
        XCTAssertEqual(off.setup.status.word, "Off")
        XCTAssertEqual(off.unavailableReason, "Turned off on Studio. Turn it on in Settings.")

        // Effort and speed, as the composer's choices.
        let opus = try XCTUnwrap(catalog.options.models.first { $0.id == "claude-opus-5-5" })
        XCTAssertEqual(opus.reasoningEfforts.map(\.id), ["low", "medium", "high", "max"])
        XCTAssertEqual(opus.defaultReasoningEffort, "high")
        XCTAssertEqual(opus.serviceTiers?.map(\.id), ["default", "fast"])
        let astra = try XCTUnwrap(catalog.options.models.first { $0.id == "gpt-6-astra" })
        XCTAssertEqual(astra.serviceTiers?.map(\.id), ["default", "flex"])
        XCTAssertNil(catalog.options.models.first { $0.id == "claude-haiku-5-5" }?.serviceTiers)

        // The chosen ones go back under each model's own option ids; one the model does not offer is left out.
        func json(_ value: some Encodable) throws -> NSDictionary {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? NSDictionary)
        }
        XCTAssertEqual(try json(catalog.selection(instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "max", speed: "fast")),
                       ["instanceId": "claudeAgent", "model": "claude-opus-5-5",
                        "options": [["id": "effort", "value": "max"], ["id": "fastMode", "value": true]]])
        XCTAssertEqual(try json(catalog.selection(instanceId: "codex", model: "gpt-6-astra", effort: "high", speed: "flex")),
                       ["instanceId": "codex", "model": "gpt-6-astra",
                        "options": [["id": "reasoningEffort", "value": "high"], ["id": "serviceTier", "value": "flex"]]])
        XCTAssertEqual(try json(catalog.selection(instanceId: "claudeAgent", model: "claude-haiku-5-5", effort: "max", speed: "fast")),
                       ["instanceId": "claudeAgent", "model": "claude-haiku-5-5"])
        let claudeModels = try XCTUnwrap(catalog.provider(.claude)?.settingsModels)
        let create = T3Outgoing.createThread(threadId: "t", projectId: "p", body: "Hi", instanceId: "claudeAgent", model: "claude-opus-5-5",
                                             options: claudeModels[0].options(effort: "low", speed: nil),
                                             runtimeMode: .fullAccess, plan: false, requestID: "R")
        XCTAssertEqual((try json(create))["modelSelection"] as? NSDictionary,
                       ["instanceId": "claudeAgent", "model": "claude-opus-5-5", "options": [["id": "effort", "value": "low"]]])
        // A composer change to the effort alone sends the chat's whole selection: its model and speed stay.
        let current = T3DefaultModel(instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high", speed: "fast")
        let changes = T3ThreadActions.changes(["effort": "low"], instanceId: "claudeAgent", current: current, models: claudeModels)
        XCTAssertEqual(changes, [.model(instanceId: "claudeAgent", model: "claude-opus-5-5", options: [
            .object(["id": .string("effort"), "value": .string("low")]), .object(["id": .string("fastMode"), "value": .bool(true)])])])
        XCTAssertEqual(T3ThreadActions.changes(["title": "Renamed"], instanceId: "claudeAgent", current: current, models: claudeModels), [.title("Renamed")])

        // A chat's selection reads back as its effort and speed: T3's list, and its older object of values.
        var shell = try XCTUnwrap(T3FixtureRecipe(names: "projects,chats")?.shell.threads.first)
        shell.modelSelection = catalog.selection(instanceId: "codex", model: "gpt-6-astra", effort: "high", speed: "flex")
        let detail = T3Projection.detail(shell, project: nil)
        XCTAssertEqual([detail.model, detail.effort, detail.serviceTier], ["gpt-6-astra", "high", "flex"])
        let legacy = T3DefaultModel(.object(["provider": .string("claudeAgent"), "model": .string("claude-opus-5-5"),
                                             "options": .object(["effort": .string("max"), "fastMode": .bool(false)])]))
        XCTAssertEqual(legacy, T3DefaultModel(instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "max", speed: "default"))
        XCTAssertNil(T3DefaultModel(T3JSON.null))

        // The writes' payloads.
        XCTAssertEqual(try json(T3ProviderSetupCalls.Enabled(instanceId: "cursor", driver: "cursor", enabled: true, record: nil)),
                       ["patch": [:] as NSDictionary, "providerInstanceMutation": [
                        "operation": "upsert", "instanceId": "cursor", "instance": ["driver": "cursor", "enabled": true]]])
        let kept = T3JSON.object(["driver": .string("cursor"), "displayName": .string("Cursor Work"), "enabled": .bool(true),
                                  "config": .object(["binaryPath": .string("/opt/cursor")])])
        XCTAssertEqual((try json(T3ProviderSetupCalls.Enabled(instanceId: "cursor", driver: "cursor", enabled: false, record: kept)))["providerInstanceMutation"] as? NSDictionary,
                       ["operation": "upsert", "instanceId": "cursor", "instance": [
                        "driver": "cursor", "displayName": "Cursor Work", "enabled": false, "config": ["binaryPath": "/opt/cursor"]]])

        try await withHangGuard(seconds: 30) { @MainActor in
            let recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,providers"))
            let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)
            let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
            defer { Task { await rpc.close(); await server.stop() } }
            var config = try await rpc.stream(T3ProviderConfigEvent.tag, payload: T3ProviderConfigEvent.payload).makeAsyncIterator()
            var settings = T3ProviderSettings()
            func nextCatalog() async throws -> T3ProviderCatalog {
                while let item = try await config.next() {
                    if case .settings(let read) = try JSONDecoder().decode(T3ProviderSettingsEvent.self, from: item) { settings = read }
                    if case .providers(let list) = try T3ProviderConfigEvent.read(item).event {
                        return T3ProviderCatalog(list, computer: "Studio", defaultModel: settings.defaultModel)
                    }
                }
                throw T3RPCError.closed
            }
            let first = try await nextCatalog()
            XCTAssertNil(settings.defaultModel)
            XCTAssertNil(first.providers.first { $0.instanceId == "antigravity" })

            // Turn Antigravity on: T3 answers with its settings, and its provider list follows.
            let answer = try await rpc.call(T3ProviderSetupCalls.updateSettings,
                                            payload: T3ProviderSetupCalls.Enabled(instanceId: "antigravity", driver: "antigravity", enabled: true,
                                                                                  record: settings.instances["antigravity"]), as: T3JSON.self)
            XCTAssertEqual(T3ProviderSettings(settings: answer).instances["antigravity"],
                           .object(["driver": .string("antigravity"), "enabled": .bool(true)]))
            let on = try await nextCatalog()
            XCTAssertEqual(on.providers.first { $0.instanceId == "antigravity" }?.setup.status, .ready)
            XCTAssertEqual(settings.instances["antigravity"], .object(["driver": .string("antigravity"), "enabled": .bool(true)]))
            // And off again, sending back the instance T3 keeps.
            _ = try await rpc.call(T3ProviderSetupCalls.updateSettings,
                                   payload: T3ProviderSetupCalls.Enabled(instanceId: "antigravity", driver: "antigravity", enabled: false,
                                                                         record: settings.instances["antigravity"]), as: T3JSON.self)
            let offAgain = try await nextCatalog()
            XCTAssertEqual(offAgain.provider(instanceId: "antigravity")?.setup.status, .off)
            XCTAssertNil(offAgain.providers.first { $0.instanceId == "antigravity" })

            // The default model: Sonnet at low effort becomes Claude's default in the picker.
            let chosen = on.selection(instanceId: "claudeAgent", model: "claude-sonnet-5-5", effort: "low")
            let saved = try await rpc.call(T3ProviderSetupCalls.updateSettings, payload: T3ProviderSetupCalls.DefaultModel(chosen), as: T3JSON.self)
            XCTAssertEqual(T3ProviderSettings(settings: saved).defaultModel,
                           T3DefaultModel(instanceId: "claudeAgent", model: "claude-sonnet-5-5", effort: "low"))
            let sent = await server.requests.last { $0.tag == T3ProviderSetupCalls.updateSettings }
            XCTAssertEqual(try sent.map { try JSONSerialization.jsonObject(with: $0.payload) as? NSDictionary },
                           ["patch": ["defaultModelSelection": ["instanceId": "claudeAgent", "model": "claude-sonnet-5-5",
                                                                "options": [["id": "effort", "value": "low"]]]]])
            await server.updateProviders(await server.providers)
            let defaulted = try await nextCatalog()
            XCTAssertEqual(settings.defaultModel?.model, "claude-sonnet-5-5")
            let models = defaulted.options.models.filter { $0.family == .claude }
            XCTAssertEqual(models.filter { $0.isDefault == true }.map(\.id), ["claude-sonnet-5-5"])
            XCTAssertEqual(models.first { $0.id == "claude-sonnet-5-5" }?.defaultReasoningEffort, "low")
            XCTAssertEqual(defaulted.options.models.filter { $0.family == .codex && $0.isDefault == true }.map(\.id), ["gpt-6-astra"],
                           "another provider keeps T3's own default")
        }

        // One provider this build cannot read (a newer server's shape) is left out and named; the rest still list.
        let good = String(decoding: try JSONEncoder().encode(T3FixtureRecipe.providers()[0]), as: UTF8.self)
        let mixed = Data(#"{"version":1,"type":"providerStatuses","payload":{"providers":[\#(good),{"instanceId":"future","driver":7},null]}}"#.utf8)
        XCTAssertThrowsError(try JSONDecoder().decode(T3ProviderConfigEvent.self, from: mixed))
        let read = try T3ProviderConfigEvent.read(mixed)
        guard case .providers(let list) = read.event else { return XCTFail("providers expected") }
        XCTAssertEqual(list.map { $0?.instanceId }, ["claudeAgent", nil, nil])
        XCTAssertEqual(read.unreadable.count, 1)
        XCTAssertEqual(try T3ProviderConfigEvent.read(Data(#"{"version":1,"type":"keybindingsUpdated","payload":{}}"#.utf8)).event, .other)
    }

    /// Contract: a provider page offers Update where T3's own settings page
    /// does (enabled, behind the newest version, `canUpdate` with an
    /// `updateCommand`, the newest not broken or unsupported) and reads the
    /// update from the provider's `updateState`. `server.updateProvider`
    /// takes `{provider, instanceId}` and answers with the provider list when
    /// the update ends; a provider T3 has no updater for is T3's
    /// `ServerProviderUpdateError`, shown in its words.
    func testProviderUpdateFollowsT3sRuleAndReadsItsAnswer() async throws {
        var states = T3ProviderStates()
        states.claudeBehind = true
        let behind = try XCTUnwrap(states.providers.first)
        XCTAssertEqual(T3ProviderUpdate(behind).latest, "2.2.0")
        XCTAssertTrue(T3ProviderUpdate(behind).available)
        let cases: [(String, (inout T3ServerProvider) -> Void)] = [
            ("no updater command", { $0.versionAdvisory?.updateCommand = nil }),
            ("T3 can't update it", { $0.versionAdvisory?.canUpdate = false }),
            ("disabled", { $0.enabled = false }),
            ("the newest version is broken", { $0.compatibilityAdvisory = T3ServerProviderCompatibilityAdvisory(latestVersionStatus: .broken, status: .supported) }),
            ("the newest version is unsupported", { $0.compatibilityAdvisory = T3ServerProviderCompatibilityAdvisory(latestVersionStatus: .unsupported, status: .supported) }),
        ]
        for (name, change) in cases {
            var provider = behind
            change(&provider)
            XCTAssertFalse(T3ProviderUpdate(provider).available, name)
            XCTAssertEqual(T3ProviderUpdate(provider).latest, "2.2.0", name)
        }
        var current = behind
        current.versionAdvisory?.status = .current
        XCTAssertEqual(T3ProviderUpdate(current), T3ProviderUpdate(), "a current provider shows no newest version and no Update")
        var state = behind
        state.updateState = T3ServerProviderUpdateState(message: "Running claude update", status: .running)
        XCTAssertEqual(T3ProviderUpdate(state).phase, .running("Running claude update"))
        state.updateState = T3ServerProviderUpdateState(status: .queued)
        XCTAssertEqual(T3ProviderUpdate(state).phase, .running(nil))
        state.updateState = T3ServerProviderUpdateState(message: "Update command exited with code 1.", status: .failed)
        XCTAssertEqual(T3ProviderUpdate(state).phase, .failed("Update command exited with code 1."))
        state.updateState = T3ServerProviderUpdateState(message: "The version did not change.", status: .unchanged)
        XCTAssertEqual(T3ProviderUpdate(state).phase, .failed("The version did not change."))
        state.updateState = T3ServerProviderUpdateState(status: .succeeded)
        XCTAssertEqual(T3ProviderUpdate(state).phase, .idle)

        let sent = try JSONSerialization.jsonObject(with: JSONEncoder().encode(T3ProviderSetupCalls.Update(driver: "claudeAgent", instanceId: "work"))) as? [String: String]
        XCTAssertEqual(sent, ["provider": "claudeAgent", "instanceId": "work"])

        try await withHangGuard(seconds: 30) { @MainActor in
            var recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,providers"))
            recipe.providerList = states.providers
            let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)
            let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
            defer { Task { await rpc.close(); await server.stop() } }
            let answer = try await rpc.call(T3ProviderSetupCalls.updateProvider, payload: T3ProviderSetupCalls.Update(driver: "claudeAgent", instanceId: "claudeAgent"),
                                            as: T3ServerProviderUpdatedPayload.self)
            let updated = try XCTUnwrap(T3ProviderCatalog(answer.providers, computer: "Studio").provider(instanceId: "claudeAgent"))
            XCTAssertEqual(updated.setup.version, "2.2.0")
            XCTAssertEqual(updated.setup.update, T3ProviderUpdate())
            do {
                _ = try await rpc.call(T3ProviderSetupCalls.updateProvider, payload: T3ProviderSetupCalls.Update(driver: "opencode", instanceId: "opencode"),
                                       as: T3ServerProviderUpdatedPayload.self)
                XCTFail("T3 has no updater for OpenCode here")
            } catch {
                XCTAssertEqual(T3ProviderSetupCalls.failure(error, computer: "Studio"), "This provider does not support one-click updates.")
            }
        }
    }

    /// Contract: Settings › Agents › New chats and Keep working read T3's own
    /// server settings from `subscribeServerConfig` (the snapshot, with its
    /// `managedPolicy`, then each `settingsUpdated`) and write them with
    /// `server.updateSettings` `{patch}`. Missing keys read as T3's defaults;
    /// off for idle settling is `null`; a refused write says so in plain words;
    /// a later `settingsUpdated` keeps the snapshot's policy.
    func testAgentSettingsReadAndWriteT3Keys() async throws {
        let defaults = T3AgentSettings(settings: .object([:]))
        XCTAssertEqual(defaults, T3AgentSettings(), "T3's defaults: full access, settle after 7 days and on merge, continue after restarts")
        let locked = T3AgentSettings(settings: .object(["defaultRuntimeMode": .string("approval-required"), "sidebarAutoSettleAfterDays": .null,
                                                        "defaultThreadEnvMode": .string("worktree")]),
                                     policy: .object(["organization": .string("Acme"), "lockedSettings": .array([.string("defaultRuntimeMode")])]))
        XCTAssertEqual(locked.runtimeMode, .approvalRequired)
        XCTAssertNil(locked.settleAfterDays)
        XCTAssertEqual(locked.workspace, .worktree)
        XCTAssertTrue(locked.isLocked(.runtimeMode))
        XCTAssertFalse(locked.isLocked(.workspace))
        XCTAssertEqual(locked.managedBy, "Acme")
        let off = T3AgentSettings.update(.settleAfterDays, .null)
        XCTAssertEqual(String(decoding: try JSONEncoder().encode(off), as: UTF8.self), #"{"patch":{"sidebarAutoSettleAfterDays":null}}"#)

        try await withHangGuard(seconds: 30) { @MainActor in
            var recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,providers"))
            recipe.managedPolicy = .object(["organization": .string("Acme"), "lockedSettings": .array([.string("sidebarAutoSettleKeepPullRequests")])])
            let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)
            let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
            defer { Task { await rpc.close(); await server.stop() } }
            var config = try await rpc.stream(T3ProviderConfigEvent.tag, payload: T3ProviderConfigEvent.payload).makeAsyncIterator()
            func nextSettings() async throws -> (T3AgentSettings, Bool) {
                while let item = try await config.next() {
                    if case .settings(let settings, let policyKnown) = try JSONDecoder().decode(T3AgentSettingsEvent.self, from: item) {
                        return (settings, policyKnown)
                    }
                }
                throw T3RPCError.closed
            }
            let (first, policyKnown) = try await nextSettings()
            XCTAssertTrue(policyKnown)
            XCTAssertTrue(first.resumeAfterLimits)
            XCTAssertEqual(first.settleAfterDays, 7)
            XCTAssertTrue(first.isLocked(.keepPullRequests))
            XCTAssertEqual(first.keepWorkingSummary, "Resume on")
            XCTAssertEqual(first.newChatsSummary, "Full access")

            // Ask first for new chats; settling after idle turns off.
            let answer = try await rpc.call(T3AcpRegistry.updateSettingsTag, payload: T3AgentSettings.update(.runtimeMode, .string("approval-required")), as: T3JSON.self)
            XCTAssertEqual(T3AgentSettings(settings: answer).runtimeMode, .approvalRequired, "T3 answers with its whole settings")
            let (asked, later) = try await nextSettings()
            XCTAssertFalse(later, "settingsUpdated carries no policy; the phone keeps the snapshot's")
            XCTAssertEqual(asked.runtimeMode, .approvalRequired)
            XCTAssertTrue(asked.resumeAfterLimits, "keys the write did not name stay")
            _ = try await rpc.call(T3AcpRegistry.updateSettingsTag, payload: off, as: T3JSON.self)
            let (settled, _) = try await nextSettings()
            XCTAssertNil(settled.settleAfterDays)
            let patches = await server.settingsPatches
            XCTAssertEqual(patches, [["defaultRuntimeMode": .string("approval-required")], ["sidebarAutoSettleAfterDays": .null]])

            // A write T3 refuses names the computer.
            await server.refuseNext("continueThreadsAfterServerUpdate")
            do {
                _ = try await rpc.call(T3AcpRegistry.updateSettingsTag, payload: T3AgentSettings.update(.continueAfterRestart, .bool(false)), as: T3JSON.self)
                XCTFail("the write should fail")
            } catch {
                XCTAssertEqual(T3AgentSettings.failure(error, computer: "Studio"), "Studio couldn’t save that setting. Try again.")
            }
            let kept = await server.agentSettings
            XCTAssertEqual(kept["continueThreadsAfterServerUpdate"], .bool(true))
        }
    }

    // MARK: ACP agents

    /// Contract: an ACP registry agent installs the way T3's own settings do
    /// it (`server.prepareAcpRegistryAgent`, then `server.updateSettings` with
    /// an `acpRegistry` instance `create`), after which `subscribeServerConfig`
    /// lists it for New chat and its settings mark it installed; removing it
    /// sends the instance's `remove` and `server.uninstallAcpRegistryManagedBinary`.
    /// A failed install says why in plain words.
    func testAcpAgentInstallsIntoNewChatAndRemoves() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            var recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,acp-registry"))
            recipe.acpPrepareDelay = .zero
            let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)
            let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
            addTeardownBlock { await rpc.close(); await server.stop() }

            let all = try await rpc.call(T3AcpRegistry.searchTag, payload: T3AcpRegistry.SearchInput(query: "  "), as: T3AcpRegistry.SearchResult.self)
            XCTAssertEqual(all.agents.map(\.id), ["gemini", "harbor", "quill", "tundra"])
            let hits = try await rpc.call(T3AcpRegistry.searchTag, payload: T3AcpRegistry.SearchInput(query: "Harb"), as: T3AcpRegistry.SearchResult.self)
            let harbor = try XCTUnwrap(hits.agents.first)
            XCTAssertEqual(hits.agents.map(\.id), ["harbor"])

            let stream = try await rpc.stream(T3ProviderConfigEvent.tag, payload: T3ProviderConfigEvent.payload)
            var items = stream.makeAsyncIterator()
            func next() async throws -> (providers: [String]?, installed: [T3AcpRegistry.Installed]?) {
                let next = try await items.next()
                let item = try XCTUnwrap(next)
                var providers: [String]?
                if case .providers(let list) = try JSONDecoder().decode(T3ProviderConfigEvent.self, from: item) {
                    providers = T3ProviderCatalog(list, computer: "Studio").providers.map(\.instanceId)
                }
                var installed: [T3AcpRegistry.Installed]?
                if case .instances(let instances) = try JSONDecoder().decode(T3ProviderInstancesEvent.self, from: item) {
                    installed = T3AcpRegistry.installed(instances)
                }
                return (providers, installed)
            }
            let first = try await next()
            XCTAssertEqual(first.providers, ["claudeAgent", "codex", "acp_gemini", "cursor", "opencode"])
            XCTAssertEqual(first.installed, [.init(instanceId: "acp_gemini", agentId: "gemini", name: "Gemini CLI")])

            // Install: prepare, then the instance T3's dialog creates.
            _ = try await rpc.call(T3AcpRegistry.prepareTag, payload: T3AcpRegistry.AgentInput(agentId: harbor.id), as: T3AcpRegistry.PrepareResult.self)
            let instanceId = T3AcpRegistry.instanceId(name: harbor.name, existing: ["acp_gemini", "codex"])
            XCTAssertEqual(instanceId, "acpRegistry_harbor_code")
            _ = try await rpc.call(T3AcpRegistry.updateSettingsTag, payload: T3AcpRegistry.install(harbor, instanceId: instanceId), as: T3JSON.self)
            let sent = await server.requests.last { $0.tag == T3AcpRegistry.updateSettingsTag }
            let body = try XCTUnwrap(sent.flatMap { try JSONSerialization.jsonObject(with: $0.payload) as? NSDictionary })
            XCTAssertEqual(body, [
                "patch": [:],
                "providerInstanceMutation": [
                    "operation": "create", "instanceId": "acpRegistry_harbor_code",
                    "instance": ["driver": "acpRegistry", "enabled": true, "displayName": "Harbor Code",
                                 "config": ["agentId": "harbor", "distribution": "auto",
                                            "registryIconUrl": "https://cdn.agentclientprotocol.com/registry/v1/latest/harbor.svg"]],
                ],
            ] as NSDictionary)
            var installed: [String] = [], providers: [String] = []
            while installed.isEmpty || providers.isEmpty {
                let item = try await next()
                if let list = item.providers { providers = list }
                if let list = item.installed { installed = list.map(\.agentId) }
            }
            XCTAssertEqual(providers.last, "acpRegistry_harbor_code", "New chat lists the new agent")
            XCTAssertEqual(installed, ["gemini", "harbor"])

            // Remove: the instance, then the agent's files.
            _ = try await rpc.call(T3AcpRegistry.updateSettingsTag, payload: T3AcpRegistry.remove(instanceId: instanceId), as: T3JSON.self)
            let removed = try await rpc.call(T3AcpRegistry.uninstallTag, payload: T3AcpRegistry.AgentInput(agentId: "harbor"),
                                             as: T3AcpRegistry.UninstallResult.self)
            XCTAssertTrue(removed.removed)
            installed = []; providers = []
            while installed.isEmpty || providers.isEmpty {
                let item = try await next()
                if let list = item.providers { providers = list }
                if let list = item.installed { installed = list.map(\.agentId) }
            }
            XCTAssertFalse(providers.contains("acpRegistry_harbor_code"))
            XCTAssertEqual(installed, ["gemini"])

            // A failed install: T3's typed error, in plain words.
            do {
                _ = try await rpc.call(T3AcpRegistry.prepareTag, payload: T3AcpRegistry.AgentInput(agentId: "tundra"), as: T3AcpRegistry.PrepareResult.self)
                XCTFail("tundra has no build for this computer")
            } catch {
                XCTAssertEqual(T3AcpRegistry.failure(error, computer: "Studio"), "This agent doesn’t run on Studio’s system.")
            }
        }
        // T3's instance IDs: a slug of the name, then _2, _3… when taken.
        XCTAssertEqual(T3AcpRegistry.instanceId(name: "Gemini CLI", existing: ["acpRegistry_gemini_cli"]), "acpRegistry_gemini_cli_2")
        XCTAssertEqual(T3AcpRegistry.instanceId(name: "  ", existing: []), "acpRegistry_agent")
        XCTAssertNil(T3AcpRegistry.officialIcon("https://example.com/x.svg"))
        // A local agent is not a registry install.
        XCTAssertEqual(T3AcpRegistry.installed(["acp_local": .init(driver: "acpRegistry", agentId: "x", source: "local")]), [])
    }

    // MARK: Workspace helpers

    /// Contract: a chat's workspace helpers come from T3. Its pull requests
    /// are the ones T3 linked on the shell row (newest first, T3's synced
    /// state and checks); the Git pill is `vcs.refreshStatus` of its folder;
    /// an agent task's own thread stays out of the lists but opens; a running
    /// task stops with `subagent.stop` and the dock follows T3's update; a
    /// provider's native task opens to its brief and result.
    func testWorkspaceChatPullRequestsGitAndAgentTasksComeFromT3() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig("projects,workspace")
            let store = rig.store, chat = ids.workspaceThread
            store.start()
            await wait(store, "the chat list arrived") { $0.shell.snapshot != nil }
            let shell = try XCTUnwrap(store.shell.snapshot)

            // The task's thread is not a chat of its own, but an open chat can read it.
            let catalog = T3Projection.catalog(shell)
            XCTAssertEqual(catalog.threads[ids.cupolaProject]?.compactMap(\.conversationId), [chat])
            XCTAssertNotNil(catalog.details[ids.workspaceTaskThread])

            let row = try XCTUnwrap(shell.threads.first { $0.id == chat })
            let pulls = T3Workspace.pullRequests(row)
            XCTAssertTrue(pulls.showsPill)
            XCTAssertEqual(pulls.pullRequests.map(\.number), [42, 38])
            XCTAssertEqual(pulls.pullRequests.map(\.state), [.open, .merged])
            XCTAssertEqual(pulls.pullRequests.first?.checks.state, .failing)
            XCTAssertEqual(pulls.pullRequests.first?.title, "Onboarding: three welcome screens")
            XCTAssertEqual(pulls.pullRequests.first?.details?.reviewTitle, "Review required")
            XCTAssertTrue(pulls.pullRequests.first?.needsAttention ?? false)
            XCTAssertEqual(pulls.counts, .init(open: 1, merged: 1))
            XCTAssertEqual(pulls.branch, .init(name: "feature/onboarding", pushed: true,
                                               pullRequest: .init(number: 42, url: URL(string: "https://github.com/fixture/cupola/pull/42")!)))
            // A link T3 has not synced yet is listed by number; a page off github.com is not listed.
            var unsynced = row
            unsynced.pullRequests = [T3ThreadPullRequestLink(host: "github.com", linkedAt: row.updatedAt, number: 50,
                                                             repository: "fixture/cupola", source: .agent,
                                                             url: "https://github.com/fixture/cupola/pull/50"),
                                     T3ThreadPullRequestLink(host: "gitlab.com", linkedAt: row.updatedAt, number: 7,
                                                             repository: "fixture/cupola", source: .agent,
                                                             url: "https://gitlab.com/fixture/cupola/-/merge_requests/7")]
            unsynced.branchPullRequest = nil
            XCTAssertEqual(T3Workspace.pullRequests(unsynced).pullRequests.map(\.title), ["Pull request #50"])
            XCTAssertEqual(T3Workspace.pullRequests(unsynced).pullRequests.first?.state, .unknown)

            // Git: T3's answer for the chat's own folder.
            let detail = try XCTUnwrap(catalog.details[chat])
            XCTAssertEqual(detail.workingFolder, "/Users/fixture/Code/cupola-onboarding")
            let status = try await store.call(T3Workspace.statusTag, payload: T3Workspace.StatusInput(cwd: detail.workingFolder),
                                                  as: T3Workspace.Status.self)
            let git = T3Workspace.gitSummary(status, worktree: true)
            XCTAssertTrue(git.showsChip)
            XCTAssertEqual(git.branch, "feature/onboarding")
            XCTAssertEqual(git.ahead, 2)
            XCTAssertEqual(git.behind, 0)
            XCTAssertEqual(git.uncommitted, .init(files: 2, additions: 24, deletions: 6))
            XCTAssertEqual(git.baseRef, "main")
            XCTAssertFalse(T3Workspace.gitSummary(try JSONDecoder().decode(T3Workspace.Status.self, from: Data(
                #"{"isRepo":false,"hasPrimaryRemote":false,"isDefaultRef":false,"refName":null,"hasWorkingTreeChanges":false,"workingTree":{"files":[],"insertions":0,"deletions":0},"hasUpstream":false,"aheadCount":0,"behindCount":0,"pr":null}"#.utf8)),
                worktree: false).showsChip)

            // Agent tasks: the running one stops, the finished one does not.
            store.open(chat)
            await wait(store, "the chat opened") { $0.thread(chat)?.status == .live }
            let projection = try XCTUnwrap(store.thread(chat)?.projection)
            let tasks = T3Projection.subagents(projection)
            // After them, the background work T3 lists for the chat: a command and a monitor.
            let server = T3Workspace.BackgroundWork.rowPrefix + ids.workspaceBackground[0]
            let monitor = T3Workspace.BackgroundWork.rowPrefix + ids.workspaceBackground[1]
            XCTAssertEqual(tasks.map(\.threadId), [ids.workspaceTaskThread, ids.workspaceTasks[1], server, monitor])
            XCTAssertEqual(tasks.map(\.isStoppable), [true, false, false, false])
            XCTAssertEqual(tasks.map(\.status), ["running", "completed", "running", "running"])
            XCTAssertEqual(tasks.map(\.title), ["Run the onboarding tests", "Audit the onboarding copy",
                                                "Onboarding dev server", "Watch the build log"])
            XCTAssertEqual(tasks.map(\.kindLabel), ["Agent", "Agent", "Background command", "Monitor"])
            // T3's Waiting: the agent waits for the monitor it marked awaited, not for the dev server.
            XCTAssertEqual(tasks.map(\.holdsCompletion), [nil, nil, false, true])
            XCTAssertEqual(tasks.map(\.statusLabel), ["Running", "Completed", "Running", "Waiting"])
            // The chat's row says work is still running after the reply, and that the agent waits on it.
            XCTAssertEqual(catalog.threads[ids.cupolaProject]?.first?.backgroundWork, true)
            XCTAssertEqual(catalog.threads[ids.cupolaProject]?.first?.backgroundWorkStatus, "Waiting on background work")
            XCTAssertFalse(T3Workspace.holdsCompletion(Array(row.pendingBackgroundTasks?.prefix(1) ?? [])))
            // A command opens to the command and its item's output so far; a monitor
            // the thread has no item for opens to its command.
            let serverWork = try XCTUnwrap(T3Workspace.backgroundWork(projection, row: server))
            XCTAssertEqual(T3Workspace.transcript(serverWork, parent: projection).thread.turns?.flatMap(\.items).compactMap(\.text),
                           ["```\nnpm run dev -- --port 5173\n```\n\nOutput so far:\n\n```\nVITE v7.1.0  ready in 412 ms\n  Local:   http://localhost:5173/\n```"])
            let monitorWork = try XCTUnwrap(T3Workspace.backgroundWork(projection, row: monitor))
            XCTAssertEqual(T3Workspace.transcript(monitorWork, parent: projection).thread.turns?.flatMap(\.items).compactMap(\.text),
                           ["```\ntail -f build.log\n```"])
            XCTAssertNil(T3Workspace.backgroundWork(projection, row: ids.workspaceTaskThread))
            // T3's rules: a live run's own items are foreground work, so while a later run
            // is live the roster drops entries naming them; an item that ended is not listed;
            // an agent task T3 already lists as a task is not listed twice.
            var later = projection
            later.runs.append(T3Run(id: "run:\(chat):2", modelSelection: later.runs[0].modelSelection, ordinal: 2,
                                    providerInstanceId: "claudeAgent", requestedAt: later.updatedAt, status: .running,
                                    threadId: chat, userMessageId: "message:\(chat):next"))
            XCTAssertEqual(T3Workspace.backgroundWork(later).map(\.taskId), ids.workspaceBackground)
            later.providerThreads[0].pendingBackgroundTasks = [
                .subagent(T3PendingBackgroundTaskSubagent(childThreadId: ids.workspaceTaskThread, kind: "subagent", taskId: "task:x")),
                .unknown(kind: "watcher", json: .object(["kind": .string("watcher"), "taskId": .string("w1")])),
            ]
            // The dev server's item is still running, so it stays listed without its roster entry.
            XCTAssertEqual(T3Projection.subagents(later).map(\.threadId),
                           [ids.workspaceTaskThread, ids.workspaceTasks[1], T3Workspace.BackgroundWork.rowPrefix + "w1",
                            T3Workspace.BackgroundWork.rowPrefix + "toolu_fixture_dev"])
            XCTAssertEqual(T3Projection.subagents(later).map(\.kindLabel), ["Agent", "Agent", "Background task", "Background command"])
            // An unknown kind holds as T3's background task; a command's item alone (no `awaited`) does not.
            XCTAssertEqual(T3Projection.subagents(later).map(\.holdsCompletion), [nil, nil, true, false])
            later.runs[0].status = .running
            later.runs.removeLast()
            XCTAssertEqual(T3Workspace.backgroundWork(later), [])
            let running = try XCTUnwrap(T3Workspace.task(projection, row: ids.workspaceTaskThread))
            let finished = try XCTUnwrap(T3Workspace.task(projection, row: ids.workspaceTasks[1]))
            XCTAssertNil(T3Workspace.stop(finished, parentThreadId: chat, commandId: "stop-0"))

            // The finished native task opens to its brief and result.
            let transcript = T3Workspace.transcript(finished, parent: projection)
            XCTAssertEqual(transcript.thread.threadId, ids.workspaceTasks[1])
            XCTAssertEqual(transcript.thread.turns?.flatMap(\.items).compactMap(\.text),
                           ["Check the onboarding copy for jargon and length.",
                            "All three screens read plainly; the second title was shortened to fit."])

            // The running task's own thread opens as a conversation.
            store.open(ids.workspaceTaskThread)
            await wait(store, "the task's thread opened") { $0.thread(self.ids.workspaceTaskThread)?.status == .live }

            let command = try XCTUnwrap(T3Workspace.stop(running, parentThreadId: chat, commandId: "stop-1"))
            _ = try await store.dispatch(command)
            await wait(store, "the task stopped") {
                $0.thread(chat)?.projection?.subagents.first { $0.id == self.ids.workspaceTasks[0] }?.status == .interrupted
            }
            let stopped = await rig.server.subagentStops
            XCTAssertEqual(stopped, [ids.workspaceTasks[0]])
            XCTAssertEqual(T3Projection.subagents(try XCTUnwrap(store.thread(chat)?.projection)).map(\.isStoppable), [false, false, false, false])
            await wait(store, "the task's thread stopped") {
                $0.shell.snapshot?.threads.first { $0.id == self.ids.workspaceTaskThread }?.status == .interrupted
            }

            // Background work stops all at once with `thread.stop`, which T3's config offers.
            let config = T3FixtureRecipe.providerSnapshot(T3FixtureRecipe.providers())
            XCTAssertEqual(try JSONDecoder().decode(T3EnvironmentEvent.self, from: config), .capabilities(.init(threadStop: true)))
            XCTAssertEqual(try JSONDecoder().decode(T3EnvironmentEvent.self, from: Data(#"{"type":"snapshot","config":{}}"#.utf8)),
                           .capabilities(.init(threadStop: false)))
            let stopAll = T3Workspace.stopBackgroundWork(threadId: chat, commandId: "stop-2")
            let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(stopAll)) as? [String: String])
            XCTAssertEqual(sent, ["type": "thread.stop", "commandId": "stop-2", "threadId": chat])
            _ = try await store.dispatch(stopAll)
            await wait(store, "the background work stopped") {
                $0.thread(chat)?.projection.map(T3Workspace.backgroundWork) == []
                    && $0.shell.snapshot?.threads.first { $0.id == chat }?.pendingBackgroundTasks == []
            }
            let threadStops = await rig.server.threadStops
            XCTAssertEqual(threadStops, [chat])
            XCTAssertEqual(T3Projection.subagents(try XCTUnwrap(store.thread(chat)?.projection)).map(\.threadId),
                           [ids.workspaceTaskThread, ids.workspaceTasks[1]])
            let after = T3Projection.catalog(try XCTUnwrap(store.shell.snapshot)).threads[ids.cupolaProject]?.first
            XCTAssertEqual(after?.backgroundWork, false)
            XCTAssertNil(after?.backgroundWorkStatus)
        }
    }
    /// Contract: Files on T3 lists a folder with `projects.listEntries`
    /// (folders first, hidden files only when asked, each with its parent),
    /// searches with `projects.searchEntries` and reads with
    /// `projects.readFile`; T3's typed refusals (binary, missing, another
    /// folder) become the messages Files shows, and a truncated read is partial.
    func testFilesListSearchAndReadComeFromT3() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig("projects,workspace,files")
            let store = rig.store
            store.start()
            await wait(store, "the chat list arrived") { $0.shell.snapshot != nil }
            let root = try XCTUnwrap(T3Files.root(folder: T3FilesRecipe.folder))
            XCTAssertNil(T3Files.root(folder: ""))

            let top = try await store.call(T3Files.listTag, payload: T3Files.ListInput(cwd: root.path, directoryPath: ""),
                                           as: T3Files.Entries.self)
            let page = T3Files.page(top, path: "", showHidden: false)
            XCTAssertEqual(page.entries.map(\.name), ["assets", "docs", "Sources", "Package.swift", "README.md"])
            XCTAssertNil(page.parentPath)
            XCTAssertNil(page.nextOffset)
            XCTAssertEqual(page.entries.first { $0.name == "README.md" }?.mimeType, "text/markdown")
            XCTAssertEqual(T3Files.page(top, path: "", showHidden: true).entries.map(\.name),
                           [".github", "assets", "docs", "Sources", ".gitignore", "Package.swift", "README.md"])

            let nested = try await store.call(T3Files.listTag, payload: T3Files.ListInput(cwd: root.path, directoryPath: "Sources/Onboarding"),
                                              as: T3Files.Entries.self)
            let inner = T3Files.page(nested, path: "Sources/Onboarding", showHidden: false)
            XCTAssertEqual(inner.entries.map(\.path), ["Sources/Onboarding/Copy.strings", "Sources/Onboarding/WelcomeView.swift"])
            XCTAssertEqual(inner.parentPath, "Sources")

            let found = try await store.call(T3Files.searchTag, payload: T3Files.SearchInput(cwd: root.path, query: "welcome"),
                                             as: T3Files.Entries.self)
            XCTAssertEqual(T3Files.results(found).map(\.path), ["Sources/Onboarding/WelcomeView.swift"])

            let readme = try await store.call(T3Files.readTag, payload: T3Files.ReadInput(cwd: root.path, relativePath: "README.md"),
                                              as: T3Files.File.self)
            let read = T3Files.read(readme)
            XCTAssertFalse(read.isPartial)
            XCTAssertTrue(String(decoding: read.data, as: UTF8.self).hasPrefix("# Cupola onboarding"))
            // T3 stops at 1 MB and says so; the preview is then partial.
            XCTAssertTrue(T3Files.read(.init(relativePath: "big.log", contents: "abc", byteLength: 4_000_000, truncated: true)).isPartial)

            // Refusals Files names: not text, gone, another folder.
            func message(_ tag: String, _ payload: some Encodable & Sendable) async -> String? {
                do { _ = try await store.call(tag, payloadJSON: try JSONEncoder().encode(payload)); return nil }
                catch { return (T3Files.failure(error, computer: "Mac") as? PairingFailure)?.errorDescription }
            }
            let binary = await message(T3Files.readTag, T3Files.ReadInput(cwd: root.path, relativePath: "assets/cache"))
            XCTAssertEqual(binary, "This file isn’t text, so it can’t be shown here. Open it on Mac.")
            let gone = await message(T3Files.readTag, T3Files.ReadInput(cwd: root.path, relativePath: "docs/old.md"))
            XCTAssertEqual(gone, "This file is no longer there. It may have moved or been deleted.")
            let elsewhere = await message(T3Files.listTag, T3Files.ListInput(cwd: "/Users/fixture/Elsewhere", directoryPath: ""))
            XCTAssertEqual(elsewhere, "This chat’s folder is no longer on Mac.")
            XCTAssertTrue(T3Files.failure(T3RPCError.disconnected("drop"), computer: "Mac") is URLError)

            // Pictures and other binary types are not asked for; text and code are.
            XCTAssertFalse(T3Files.readable(mimeType: T3Files.mimeType("hero.png")))
            XCTAssertTrue(T3Files.readable(mimeType: T3Files.mimeType("WelcomeView.swift")))
            XCTAssertTrue(T3Files.readable(mimeType: T3Files.mimeType("package.json")))
            XCTAssertTrue(T3Files.readable(mimeType: T3Files.mimeType("Makefile")))
        }
    }
    /// Contract: an agent's `request_secret` card on T3 is the phone's secret
    /// card while T3 waits for it, and the answer is T3's own
    /// `secrets.answerRequest` (`SecretRequestAnswerInput`). Once T3 says it is
    /// saved the card is gone; answering it again is T3's `already_answered`.
    func testSecretRequestIsAnsweredWithT3SecretsAnswerRequest() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig("projects,notices")
            let store = rig.store, chat = ids.noticesThread
            store.start()
            store.open(chat)
            await wait(store, "the chat opened") { $0.thread(chat)?.status == .live }
            let requests = T3Requests.attention(try XCTUnwrap(store.thread(chat)?.projection))
            let card = try XCTUnwrap(requests.first { $0.isSecretRequest })
            XCTAssertEqual(requests.count, 1, "the notices chat waits only on its secret")
            XCTAssertEqual(card.id, "item:\(chat):secret")
            XCTAssertEqual(card.params.secretRequest?.label, "Staging API key")
            XCTAssertEqual(card.params.secretRequest?.purpose, "To deploy the preview to staging.")
            XCTAssertNil(card.params.secretRequest?.expiresAtMs)
            XCTAssertTrue(card.belongs(to: chat))

            let payload = try XCTUnwrap(T3Requests.secretAnswer(card, value: "sk-staging-1"))
            let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as? [String: Any]
            XCTAssertEqual(encoded?["threadId"] as? String, chat)
            XCTAssertEqual(encoded?["turnItemId"] as? String, card.id)
            XCTAssertEqual(encoded?["answer"] as? [String: String], ["type": "save", "secret": "sk-staging-1"])
            let decline = try JSONSerialization.jsonObject(with: JSONEncoder().encode(XCTUnwrap(T3Requests.secretAnswer(card, value: nil)))) as? [String: Any]
            XCTAssertEqual(decline?["answer"] as? [String: String], ["type": "decline"])

            _ = try await store.call(T3Requests.SecretAnswer.tag, payloadJSON: JSONEncoder().encode(payload))
            await wait(store, "T3 saved the secret") {
                guard let items = $0.thread(chat)?.projection?.turnItems else { return false }
                return items.contains { if case .secretRequest(let item) = $0 { item.secretStatus == .saved } else { false } }
            }
            XCTAssertTrue(T3Requests.attention(try XCTUnwrap(store.thread(chat)?.projection)).isEmpty)
            let answered = await rig.server.secretAnswers
            XCTAssertEqual(answered, [.init(turnItemId: card.id, type: "save", length: 12)])

            do {
                _ = try await store.call(T3Requests.SecretAnswer.tag, payloadJSON: JSONEncoder().encode(payload))
                XCTFail("a saved card takes no second answer")
            } catch T3RPCError.failure(let failure) {
                XCTAssertEqual(T3Requests.secretFailure(failure), .closed("This secret request was already answered."))
            }
        }
    }

    /// Contract: the composer's `/` list, `@` files and photos come from T3's
    /// own records and calls. Commands and skills are the chat provider's for
    /// its folder, skills insert `$name` and a command named like a skill is
    /// listed once; `@` inserts T3's Markdown file link; a photo and a file go
    /// to T3's upload link in chunks (resuming after a lost answer) and are
    /// named on the message; each refusal has its own sentence.
    func testComposerCommandsFilesAndPhotosComeFromT3() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let claude = try XCTUnwrap(T3ComposerRecipe.providers().first { $0.instanceId == "claudeAgent" })
            let folder = T3Composer.catalog(provider: claude, cwd: T3ComposerRecipe.cwd + "/")
            XCTAssertEqual(folder.availability, .ready)
            XCTAssertEqual(folder.commands.map(\.name), ["context", "ask", "skill:review", "skill:release-notes"])
            XCTAssertEqual(folder.commands.map(\.insertion), ["/context", "/ask", "$review", "$release-notes"])
            XCTAssertEqual(folder.commands[1].argumentHint, "question")
            XCTAssertEqual(folder.matching("rev").map(\.name), ["skill:review"])
            // Another folder has the provider's own list; no provider has none.
            XCTAssertEqual(T3Composer.catalog(provider: claude, cwd: "/Users/fixture/Code/notes").commands.map(\.name), ["usage"])
            XCTAssertEqual(T3Composer.catalog(provider: nil, cwd: nil).availability, .unavailable)

            XCTAssertEqual(T3Composer.fileLink("docs/design (draft).md"), "[design (draft).md](docs/design%20%28draft%29.md)")
            XCTAssertEqual(T3Composer.fileLink("a/[x]#é?.md"), "[\\[x\\]#é?.md](a/%5Bx%5D%23%C3%A9%3F.md)")

            let rig = try await rig("composer")
            let store = rig.store, thread = ids.finishedChats[0]
            store.start()
            store.open(thread)
            await wait(store, "the chat opened") { $0.thread(thread)?.status == .live }

            let found = try await store.call(T3Composer.searchTag, payload: T3Composer.SearchInput(cwd: T3ComposerRecipe.cwd, query: " settings "),
                                             as: T3Composer.SearchResult.self)
            let files = T3Composer.files(found)
            XCTAssertEqual(files.entries.map(\.path), ["Sources/App/Settings View.swift", "Sources/App/SettingsStore.swift"])
            XCTAssertEqual(files.entries.first?.mention, "[Settings View.swift](Sources/App/Settings%20View.swift)")
            XCTAssertEqual(files.entries.first?.name, "Settings View.swift")

            // A photo of several chunks and a PDF go to T3's upload link through the
            // computer's staging route, and the message names both as T3 minted them.
            let png = try XCTUnwrap(Self.noisePNG(side: 400))
            XCTAssertGreaterThan(png.count, 2 * T3Upload.chunkBytes)
            let call: (String, Data) async throws -> Data = { tag, payload in try await store.call(tag, payloadJSON: payload) }
            var offsets: [Int] = [], lose = true, heard: [Int] = []
            let send: T3Upload.Send = { path, chunk, offset, total, sha256, contentType in
                XCTAssertLessThanOrEqual(chunk.count, T3Upload.chunkBytes)
                XCTAssertTrue(path.hasPrefix("/api/v1/t3/attachments/upload/fixture-upload-"), path)
                offsets.append(offset)
                let answer = T3ComposerRecipe.uploadAnswer(path: path, chunk: chunk, offset: offset, total: total, sha256: sha256,
                                                           contentType: contentType)
                // The first chunk's answer is lost once: the computer holds it, the phone does not know.
                if offset == 0, lose { lose = false; throw URLError(.networkConnectionLost) }
                return answer
            }
            let before = T3ComposerRecipe.uploaded.count
            let photo = try await T3Upload.upload(png, sha256: ConversationFile.digest(png), name: "Garden.png", mimeType: "image/png",
                                                  call: call, send: send, progress: { received, _ in heard.append(received) })
            // Sent again, answered `upload_offset` with what is staged, resumed from there.
            XCTAssertEqual(Array(offsets.prefix(3)), [0, 0, T3Upload.chunkBytes])
            XCTAssertEqual(heard.last, png.count)
            guard case .image(let image) = photo else { return XCTFail("a PNG is one of T3's image types") }
            XCTAssertEqual([image.name, image.mimeType, "\(image.sizeBytes)"], ["Garden.png", "image/png", "\(png.count)"])

            let pdf = Data("%PDF-1.4\n% a small document\n".utf8)
            let document = try await T3Upload.upload(pdf, sha256: ConversationFile.digest(pdf), name: "Trip plan.pdf",
                                                     mimeType: "application/pdf", call: call, send: send)
            guard case .file(let file) = document else { return XCTFail("a PDF is a file") }
            XCTAssertEqual(T3ComposerRecipe.uploaded.dropFirst(before).map(\.name), ["Garden.png", "Trip plan.pdf"])
            XCTAssertEqual(T3ComposerRecipe.uploaded.last?.sha256, ConversationFile.digest(pdf))

            let records = [photo, document].compactMap { T3Composer.file($0, sha256: nil, updatedAt: "2030-01-01T00:30:00.000Z") }
            var request = SendRequest(deviceId: "device", clientMessageId: "CLIENT-PHOTO", body: "What grows here?",
                                      attachmentIds: [image.id, file.id])
            request.attachmentFiles = records
            let attachments = try XCTUnwrap(T3Composer.attachments(ids: request.attachmentIds, files: records))
            XCTAssertEqual(attachments, [photo, document])
            _ = try await store.dispatch(T3Outgoing.message(threadId: thread, request: request, queue: false, attachments: attachments))
            await wait(store, "the message with both arrived") { store in
                store.thread(thread)?.projection.map { T3Projection.conversation($0) }?.messages.last?.body == "What grows here?"
            }
            let projection = try XCTUnwrap(store.thread(thread)?.projection)
            XCTAssertEqual(T3Projection.conversation(projection).messages.last?.attachmentIds, [image.id, file.id])
            // The sent bubble names both from T3's message.
            XCTAssertEqual(T3Composer.files(projection).suffix(2).map(\.name), ["Garden.png", "Trip plan.pdf"])
            XCTAssertNil(T3Composer.attachments(ids: ["unknown"], files: records))

            // Each refusal is its own sentence.
            @MainActor func refusal(_ data: Data, name: String, mimeType: String, sha256: String? = nil) async -> T3Upload.Failure? {
                do {
                    _ = try await T3Upload.upload(data, sha256: sha256 ?? ConversationFile.digest(data), name: name, mimeType: mimeType,
                                                  call: call, send: send)
                    return nil
                } catch { return error as? T3Upload.Failure }
            }
            let busy = Data("later\n".utf8), busyName = T3ComposerRecipe.busyOncePrefix + " \(UUID().uuidString).txt"
            let first = await refusal(busy, name: busyName, mimeType: "text/plain")
            XCTAssertEqual(first, .busy)
            let second = await refusal(busy, name: busyName, mimeType: "text/plain")
            XCTAssertNil(second, "Retry sends the file once the computer has room")
            let mislabeled = await refusal(Data("not a picture".utf8), name: "Chart.gif", mimeType: "image/gif")
            XCTAssertEqual(mislabeled, .wrongType)
            let changed = await refusal(pdf, name: "Trip plan.pdf", mimeType: "application/pdf", sha256: String(repeating: "0", count: 64))
            XCTAssertEqual(changed, .integrity)
            XCTAssertThrowsError(try T3Upload.mintInput(name: "Holiday.mp4", mimeType: "video/mp4", sizeBytes: T3Upload.maxFileBytes + 1)) {
                XCTAssertEqual($0 as? T3Upload.Failure, .tooLarge(limit: T3Upload.maxFileBytes))
            }
            XCTAssertEqual(T3Upload.Failure.tooLarge(limit: T3Upload.maxFileBytes).sentence,
                           "This file is too large to attach. Files can be up to 50 MB.")
            // A picture over T3's image limit, or of a type it shows no provider, is a file.
            XCTAssertEqual(try T3Upload.mintInput(name: "Scan.png", mimeType: "image/png", sizeBytes: T3Upload.maxImageBytes + 1).type, "file")
            XCTAssertEqual(try T3Upload.mintInput(name: "Logo.svg", mimeType: "image/svg+xml", sizeBytes: 900).type, "file")
            XCTAssertNil(T3Upload.sealedPath("/api/attachments/upload/a/../b?sig=s"))
            XCTAssertEqual(T3Upload.sealedPath("/api/attachments/upload/att-1?sig=s&exp=1"), "/api/v1/t3/attachments/upload/att-1?sig=s&exp=1")
        }
    }

    private static func noisePNG(side: Int) -> Data? {
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        var seed: UInt64 = 42
        for index in pixels.indices {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            pixels[index] = index % 4 == 3 ? 255 : UInt8(truncatingIfNeeded: seed >> 33)
        }
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                                  provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent) else { return nil }
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, "public.png" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, nil)
        return CGImageDestinationFinalize(destination) ? out as Data : nil
    }

    /// Contract: a T3 chat's diffs are read-only reads of T3's own requests.
    /// A reply's turn diff asks from the turn count before its run's to its
    /// run's, the chat's diff up to its latest ready turn, and the branch
    /// review reads uncommitted work, the branch, its commits, a file the
    /// diff left out, and a file's both sides; each splits per file.
    func testDiffsAndBranchReviewComeFromT3() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let rig = try await rig("projects,diffs")
            let store = rig.store, chat = ids.diffsThread, folder = T3DiffsRecipe.folder
            store.start()
            store.open(chat)
            await wait(store, "the diffs chat opened") { $0.thread(chat)?.projection != nil }
            let projection = try XCTUnwrap(store.thread(chat)?.projection)

            // The timeline's "Changed N files" rows come from T3's checkpoints, without patches.
            let turns = T3Projection.conversation(projection).thread.turns ?? []
            XCTAssertEqual(turns.filter { $0.editedFiles != nil }.map(\.id), ["run:\(chat):1", "run:\(chat):2"])

            // One reply: from the turn before it to its own.
            let second = try XCTUnwrap(T3Diffs.turnInput(projection, runId: "run:\(chat):2"))
            XCTAssertEqual(second, T3Diffs.TurnDiffInput(threadId: chat, fromTurnCount: 1, toTurnCount: 2))
            let turn = try await store.call(T3Diffs.turnDiffTag, payload: second, as: T3Diffs.DiffResult.self)
            let turnFiles = T3Diffs.files(turn.diff)
            XCTAssertEqual(turnFiles.map(\.path), ["Sources/Onboarding/WelcomeView.swift", "docs/onboarding.md"])
            XCTAssertEqual(turnFiles.map(\.additions), [2, 4])
            XCTAssertEqual(turnFiles.map(\.deletions), [1, 0])
            XCTAssertTrue(turnFiles[1].patch.hasPrefix("diff --git a/docs/onboarding.md"))
            XCTAssertNil(T3Diffs.turnInput(projection, runId: "run:\(chat):3"), "no checkpoint, no request")

            // The whole chat: up to its latest turn.
            let full = try XCTUnwrap(T3Diffs.fullInput(projection))
            XCTAssertEqual(full, T3Diffs.FullThreadDiffInput(threadId: chat, toTurnCount: 2))
            let chatDiff = try await store.call(T3Diffs.fullThreadDiffTag, payload: full, as: T3Diffs.DiffResult.self)
            XCTAssertEqual(T3Diffs.files(chatDiff.diff).map(\.path),
                           ["Sources/Onboarding/WelcomeView.swift", "Sources/Onboarding/Copy.strings", "docs/onboarding.md"])

            // A range T3 has no checkpoints for is T3's typed failure.
            do {
                _ = try await store.call(T3Diffs.turnDiffTag, payload: T3Diffs.TurnDiffInput(threadId: chat, fromTurnCount: 2, toTurnCount: 3),
                                         as: T3Diffs.DiffResult.self)
                XCTFail("T3 has no turn 3")
            } catch T3RPCError.failure(let failure) {
                XCTAssertEqual(failure.tag, "OrchestrationGetTurnDiffError")
            }

            // Uncommitted work: one patch, and a file T3 counted but left out, read alone.
            let working = try await store.call(T3Diffs.diffPreviewTag, payload: T3Diffs.PreviewInput(cwd: folder, sourceKind: .workingTree),
                                               as: T3Diffs.Preview.self)
            let source = try XCTUnwrap(working.sources.first)
            XCTAssertEqual(source.kind, .workingTree)
            let workingFiles = T3Diffs.files(source)
            XCTAssertEqual(workingFiles.map(\.path), ["Sources/Onboarding/WelcomeView.swift", "Sources/Onboarding/Strings.swift"])
            XCTAssertEqual(workingFiles.map(\.patch.isEmpty), [false, true])
            let leftOut = workingFiles[1]
            let alone = try await store.call(T3Diffs.diffPreviewTag, payload: T3Diffs.PreviewInput(
                cwd: folder, sourceKind: .workingTree, file: .init(path: leftOut.path, previousPath: nil, sourceKind: .workingTree)),
                as: T3Diffs.Preview.self)
            XCTAssertEqual(alone.sources.flatMap { T3Diffs.files($0.diff) }.map(\.path), [leftOut.path])
            // T3 requires `previousPath` and both refs, null when absent.
            let fileWire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(
                T3Diffs.PreviewInput.File(path: "a", previousPath: nil, sourceKind: .commit))) as? [String: Any])
            XCTAssertTrue(fileWire["previousPath"] is NSNull)

            // The branch, its commits and one commit's files.
            let branch = try await store.call(T3Diffs.diffPreviewTag, payload: T3Diffs.PreviewInput(cwd: folder, sourceKind: .branchRange),
                                              as: T3Diffs.Preview.self)
            XCTAssertEqual(branch.sources.first.map(T3Diffs.files)?.count, 3)
            let commits = try await store.call(T3Diffs.branchCommitsTag, payload: T3Diffs.BranchCommitsInput(cwd: folder),
                                               as: T3Diffs.BranchCommits.self)
            XCTAssertEqual(commits.commits.map(\.subject).first, "Add the onboarding guide")
            let commit = try await store.call(T3Diffs.diffPreviewTag, payload: T3Diffs.PreviewInput(cwd: folder, commitSha: commits.commits[0].sha),
                                              as: T3Diffs.Preview.self)
            XCTAssertEqual(commit.sources.first?.kind, .commit)
            XCTAssertEqual(commit.sources.first.map(T3Diffs.files)?.map(\.path), ["docs/onboarding.md"])

            // The whole file: both sides from Git, every line, the changes marked.
            let welcome = try XCTUnwrap(T3Diffs.files(branch.sources[0]).first)
            let input = T3Diffs.contentsInput(welcome, source: branch.sources[0], cwd: folder)
            XCTAssertEqual(input.changeType, .change)
            let contentsWire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(
                T3Diffs.contentsInput(workingFiles[0], source: source, cwd: folder))) as? [String: Any])
            XCTAssertTrue(contentsWire["headRef"] is NSNull)
            let contents = try await store.call(T3Diffs.fileContentsTag, payload: input, as: T3Diffs.FileContents.self)
            let whole = T3Diffs.wholeFilePatch(path: welcome.path, old: contents.oldContents, new: contents.newContents)
            let body = whole.split(separator: "\n", omittingEmptySubsequences: false).dropFirst(3)
            XCTAssertEqual(body.count, 19, "13 shared lines once, 2 removed, 4 added")
            XCTAssertEqual(body.filter { $0.hasPrefix("-") }.map(String.init),
                           ["-            Text(\"Welcome to Cupola, the place for all of your agent conversations\")", "-                .font(.title)"])
            XCTAssertEqual(body.filter { $0.hasPrefix("+") }.count, 4)
            XCTAssertEqual(T3Diffs.contentsInput(T3Diffs.files(commit.sources[0])[0], source: commit.sources[0], cwd: folder).changeType, .new)

            // Splitting: text before the first file is dropped, a rename keeps its old name, a binary file has no patch.
            let mixed = """
            warning: noise
            diff --git a/old.txt b/new.txt
            similarity index 90%
            rename from old.txt
            rename to new.txt
            @@ -1 +1 @@
            -a
            +b
            diff --git a/logo.png b/logo.png
            Binary files a/logo.png and b/logo.png differ
            """
            let parts = T3Diffs.files(mixed)
            XCTAssertEqual(parts.map(\.path), ["new.txt", "logo.png"])
            XCTAssertEqual(parts[0].previousPath, "old.txt")
            XCTAssertEqual(parts[1].binary, true)
            XCTAssertEqual(parts[1].patch, "")
        }
    }

    /// Contract: Automations are T3's scheduled tasks. The list is
    /// `scheduledTasks.subscribe`, sent again after every change; a new task,
    /// an edit, pause, Run now and delete are `upsert`, `setEnabled`, `runNow`
    /// and `delete` in T3's shapes (packages/contracts/src/scheduledTask.ts);
    /// a refusal arrives in T3's words; a task this build cannot read is left out.
    func testAutomationsAreT3ScheduledTasks() async throws {
        try await withHangGuard(seconds: 30) { @MainActor [self] in
            let recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,chats,providers,scheduled-tasks"))
            let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
            await server.serve(pipe)
            let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
            addTeardownBlock { await rpc.close(); await server.stop() }
            var lists = try await rpc.stream(T3ScheduledTasks.subscribeTag, payload: T3ScheduledTasks.ListInput())
                .decoded(as: T3ScheduledTasks.List.self).makeAsyncIterator()
            func item() async throws -> T3ScheduledTasks.List {
                let value = try await lists.next()
                return try XCTUnwrap(value)
            }
            func next() async throws -> [String] { try await item().tasks.map(\.title) }
            let seeded = try await item()
            XCTAssertEqual(seeded.tasks.map(\.id), ids.scheduledTasks)
            XCTAssertEqual(seeded.timeZone, "UTC")
            let zone = TimeZone(identifier: "UTC")!, english = Locale(identifier: "en_US")
            XCTAssertEqual(seeded.tasks.map { T3ScheduledTasks.scheduleText($0.schedule, timeZone: seeded.timeZone, locale: english, deviceZone: zone) },
                           ["Every day at 9:00\u{202F}AM", "Every 2 hours", "When its webhook is called"])
            // The computer's clock is named from a device in another zone.
            XCTAssertEqual(T3ScheduledTasks.scheduleText(.fixedTime(timeOfDay: "9:05", weekdays: [1, 4]), timeZone: "Asia/Tokyo", locale: english, deviceZone: zone),
                           "Mon, Thu at 9:05\u{202F}AM, Japan Standard Time")

            // New: no id, a command of its own, the Project's folder, a new chat each run.
            let catalog = T3ProviderCatalog(T3FixtureRecipe.providers().map(Optional.some), computer: "Studio")
            let model = try XCTUnwrap(T3ScheduledTasks.defaultModel(catalog, preferred: nil))
            let draft = T3ScheduledTasks.Draft(title: " Weekly tidy ", prompt: "Tidy the notes.", enabled: true,
                                               schedule: .fixedTime(timeOfDay: "08:30", weekdays: [1, 2, 3, 4, 5]),
                                               projectId: ids.notesProject, threadId: nil)
            let create = T3ScheduledTasks.create(draft, model: model, runtimeMode: .approvalRequired, requestID: "R1")
            var sent = try wireObject(create)
            XCTAssertNotNil(sent.removeValue(forKey: "modelSelection"))
            XCTAssertEqual(sent as NSDictionary, [
                "commandId": "cupola:scheduled-task:r1", "title": "Weekly tidy", "prompt": "Tidy the notes.", "enabled": true,
                "schedule": ["type": "fixed_time", "timeOfDay": "08:30", "weekdays": [1, 2, 3, 4, 5]], "projectId": ids.notesProject,
                "threadId": NSNull(), "threadMode": "new_thread", "workspaceStrategy": ["type": "root"],
                "runtimeMode": "approval-required", "interactionMode": "default", "creationSource": "mobile",
            ] as NSDictionary)
            let created = try await rpc.call(T3ScheduledTasks.upsertTag, payload: create, as: T3ScheduledTasks.Changed.self).task
            XCTAssertEqual(created.id, "scheduled-task:cupola:scheduled-task:r1")
            XCTAssertNotNil(created.nextRunAt)
            let afterCreate = try await next()
            XCTAssertEqual(afterCreate.last, "Weekly tidy")
            // The same save again (a lost answer) is the same task.
            _ = try await rpc.call(T3ScheduledTasks.upsertTag, payload: create, as: T3ScheduledTasks.Changed.self)
            let afterRetry = try await next()
            XCTAssertEqual(afterRetry.count, 4)

            // Edit: names the task, must find it, and keeps what the form does not show.
            let deploys = seeded.tasks[1]
            var edited = T3ScheduledTasks.Draft(title: "Watch deploys closely", prompt: deploys.prompt, enabled: true,
                                                schedule: .interval(everyMs: 900_000), projectId: deploys.projectId, threadId: nil)
            let edit = T3ScheduledTasks.edit(deploys, edited)
            XCTAssertEqual(edit.id, deploys.id)
            XCTAssertEqual(edit.requireExisting, true)
            XCTAssertNil(edit.commandId)
            XCTAssertEqual(edit.workspaceStrategy, deploys.workspaceStrategy)
            XCTAssertEqual(edit.runtimeMode, .fullAccess)
            let changed = try await rpc.call(T3ScheduledTasks.upsertTag, payload: edit, as: T3ScheduledTasks.Changed.self).task
            XCTAssertEqual(changed.schedule, .interval(everyMs: 900_000))
            _ = try await next()
            // T3 refuses an interval under a minute and an edit of a task that is gone, in its own words.
            edited.schedule = .interval(everyMs: 30_000)
            for refused in [T3ScheduledTasks.edit(deploys, edited),
                            T3ScheduledTasks.edit(T3ScheduledTasks.Task(id: "scheduled-task:gone", title: "x", prompt: "x", enabled: true,
                                                                        schedule: .interval(everyMs: 60_000), projectId: ids.notesProject,
                                                                        modelSelection: model, runtimeMode: .fullAccess), draft)] {
                do {
                    _ = try await rpc.call(T3ScheduledTasks.upsertTag, payload: refused, as: T3ScheduledTasks.Changed.self)
                    XCTFail("expected a refusal")
                } catch T3RPCError.failure(let failure) {
                    XCTAssertEqual(failure.tag, "ScheduledTaskError")
                    XCTAssertFalse(failure.message?.isEmpty ?? true)
                }
            }

            // Pause, Run now (once: a second is refused while it runs; a webhook task never), delete.
            let paused = try await rpc.call(T3ScheduledTasks.setEnabledTag, payload: T3ScheduledTasks.SetEnabled(id: ids.scheduledTasks[0], enabled: false),
                                            as: T3ScheduledTasks.Changed.self).task
            XCTAssertFalse(paused.enabled)
            XCTAssertNil(paused.nextRunAt)
            _ = try await next()
            let running = try await rpc.call(T3ScheduledTasks.runNowTag, payload: T3ScheduledTasks.Reference(id: ids.scheduledTasks[0]),
                                             as: T3ScheduledTasks.Changed.self).task
            XCTAssertTrue(running.isRunning)
            XCTAssertEqual(running.runCount, 13)
            _ = try await next()
            for (id, message) in [(ids.scheduledTasks[0], "Schedule task is already running."),
                                  (ids.scheduledTasks[2], "Webhook tasks run when their URL receives a request.")] {
                do {
                    _ = try await rpc.call(T3ScheduledTasks.runNowTag, payload: T3ScheduledTasks.Reference(id: id), as: T3ScheduledTasks.Changed.self)
                    XCTFail("expected a refusal")
                } catch T3RPCError.failure(let failure) { XCTAssertEqual(failure.message, message) }
            }
            await server.finishScheduledRuns()
            _ = try await next()
            let finished = await server.scheduledTasks.first?.lastRunStatus
            XCTAssertEqual(finished, "succeeded")
            let gone = try await rpc.call(T3ScheduledTasks.deleteTag, payload: T3ScheduledTasks.Reference(id: ids.scheduledTasks[0]),
                                          as: T3ScheduledTasks.Reference.self)
            XCTAssertEqual(gone.id, ids.scheduledTasks[0])
            let afterDelete = try await next()
            XCTAssertEqual(afterDelete, ["Watch deploys closely", "Review each push", "Weekly tidy"])

            // T3's `ScheduledTaskListInput` is an empty object.
            let subscribed = await server.requests.first { $0.tag == T3ScheduledTasks.subscribeTag }
            XCTAssertEqual(subscribed.map { String(decoding: $0.payload, as: UTF8.self) }, "{}")
            let tags = await server.requests.map(\.tag).filter(T3ScheduledTasks.tags.contains)
            XCTAssertEqual(tags, ["scheduledTasks.subscribe", "scheduledTasks.upsert", "scheduledTasks.upsert", "scheduledTasks.upsert",
                                  "scheduledTasks.upsert", "scheduledTasks.upsert", "scheduledTasks.setEnabled", "scheduledTasks.runNow",
                                  "scheduledTasks.runNow", "scheduledTasks.runNow", "scheduledTasks.delete"])
        }
        // A task with a field this build cannot read is left out; the rest of the list stays.
        let mixed = #"{"tasks":[{"id":"a","title":"Kept","prompt":"p","enabled":true,"schedule":{"type":"cron","expression":"* * * * *"},"projectId":"p","threadId":null,"workspaceStrategy":{"type":"root"},"modelSelection":{"instanceId":"codex","model":"m"},"runtimeMode":"full-access","interactionMode":"default","lastRunStatus":"never","lastRunError":null,"runCount":0,"nextRunAt":null,"lastRunAt":null},{"id":"b","title":7}]}"#
        let list = try JSONDecoder().decode(T3ScheduledTasks.List.self, from: Data(mixed.utf8))
        XCTAssertEqual(list.tasks.map(\.title), ["Kept"])
        XCTAssertFalse(list.tasks[0].schedule.isEditable)
    }
}

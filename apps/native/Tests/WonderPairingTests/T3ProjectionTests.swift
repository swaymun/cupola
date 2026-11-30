import XCTest
@testable import WonderPairing
import WonderT3Fixtures

// Contract: T3Projection turns T3's wire records (clients/t3/schema/fixtures, the replays of T3's own
// test provider) into the phone's view models without losing a turn, an owner message or a reply, and
// shows every one of T3's 25 turn item types: through the renderer for that kind of work, folded into
// something else that says it, or as the safe generic row. The projected conversation survives the
// on-device cache (Codable) and the row projection the timeline uses.
final class T3ProjectionTests: XCTestCase {
    private static var fixtureRoot: URL {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        return root.appendingPathComponent("clients/t3/schema/fixtures")
    }

    private func roots(_ directory: String) throws -> [(file: String, roots: [String: [Any]])] {
        let folder = Self.fixtureRoot.appendingPathComponent(directory)
        return try FileManager.default.contentsOfDirectory(atPath: folder.path)
            .filter { $0.hasSuffix(".json") && $0 != "INDEX.json" }.sorted()
            .map { name in
                let object = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent(name)))
                return (name, try XCTUnwrap((object as? [String: Any])?["roots"] as? [String: [Any]], name))
            }
    }

    private func decode<T: Decodable>(_ type: T.Type, _ value: Any) throws -> T {
        try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]))
    }

    /// Every thread projection the recorded replays produced, by fixture.
    private func recordedProjections() throws -> [(name: String, projection: T3ThreadProjection)] {
        var found: [(String, T3ThreadProjection)] = []
        for (file, roots) in try roots("recorded") {
            for value in roots["ThreadStreamItem"] ?? [] {
                if case .snapshot(let snapshot) = try decode(T3ThreadStreamItem.self, value) {
                    found.append((file + " " + snapshot.projection.thread.title, snapshot.projection))
                }
            }
            for value in roots["ThreadProjection"] ?? [] { found.append((file + " ThreadProjection", try decode(T3ThreadProjection.self, value))) }
        }
        return found
    }

    private static func tag(_ item: T3TurnItem) throws -> String {
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item)) as? [String: Any]
        return try XCTUnwrap(object?["type"] as? String)
    }

    func testCoverageNamesEveryTurnItemTypeOnce() throws {
        var tags = Set<String>()
        for (_, roots) in try roots("generated") {
            for value in roots["GetTurnItemResult"] ?? [] {
                guard let item = try decode(T3GetTurnItemResult.self, value).item else { continue }
                tags.insert(try Self.tag(item))
            }
        }
        XCTAssertEqual(tags.count, 26, "T3 v0.1.12 has 26 turn item types; the generated samples name \(tags.sorted())")
        XCTAssertEqual(Set(T3Projection.itemCoverage.keys), tags,
                       "T3Projection.itemCoverage must say how each T3 turn item type shows; add the new type there and in readItem")
    }

    /// Every generated sample (seeded, including extreme values) projects as its coverage says.
    func testEveryGeneratedTurnItemProjectsAsItsCoverageSays() throws {
        var checked = 0
        for (file, roots) in try roots("generated") {
            for (index, value) in (roots["GetTurnItemResult"] ?? []).enumerated() {
                guard let item = try decode(T3GetTurnItemResult.self, value).item else { continue }
                let tag = try Self.tag(item)
                let coverage = try XCTUnwrap(T3Projection.itemCoverage[tag], tag)
                let projected = T3Projection.readItem(item, provider: "codex")
                let place = "\(file)[\(index)] \(tag)"
                switch coverage.coverage {
                case .rendered:
                    if case .userInputRequest(let question) = item, question.questionAnswer == nil, projected?.type == "approval" {
                        // Still waiting: the question card asks it (testQuestionsAnswered...).
                        XCTAssertTrue([.idle, .pending, .running, .waiting].contains(question.status), place)
                        checked += 1
                        continue
                    }
                    let type: String = try XCTUnwrap(projected?.type, place)
                    XCTAssertTrue(coverage.as.hasPrefix(type), "\(place) projected to \(type), coverage says \(coverage.as)")
                    let row = ReadRow(id: "r", author: "Codex", text: projected?.text ?? "", isUser: type == "userMessage",
                                      timestamp: projected?.createdAt ?? "", item: projected)
                    if !["userMessage", "agentMessage"].contains(type) {
                        // A checklist has its own view; every other kind has an activity row.
                        XCTAssertTrue(row.taskChecklist != nil || row.activity?.title != "New activity", "\(place) should reach its renderer")
                    }
                case .folded:
                    XCTAssertTrue(projected == nil || projected?.type == "approval", "\(place) should fold, got \(String(describing: projected?.type))")
                case .generic:
                    XCTAssertEqual(projected?.type, "unknown", place)
                }
                checked += 1
            }
        }
        XCTAssertGreaterThan(checked, 25)
    }

    /// Recorded replays: no turn, owner message or reply is lost; the result
    /// survives the cache and the timeline's row projection.
    func testRecordedThreadsProjectWithoutLosingWork() throws {
        let projections = try recordedProjections()
        XCTAssertGreaterThan(projections.count, 15, "no recorded thread snapshots under \(Self.fixtureRoot.path)")
        var renderedTypes = Set<String>()
        for (name, projection) in projections {
            let snapshot = T3Projection.conversation(projection)
            let turns = snapshot.thread.turns ?? []
            // A run that reached the provider is a turn. One still queued is in
            // the queue dock, and one removed from the queue before it started
            // shows nowhere, as in T3's own timeline.
            let rows = snapshot.rows(author: "Agent")
            let queued = Set(T3Queue.items(projection).map(\.clientMessageId))
            for run in projection.runs {
                if T3Projection.started(run) {
                    XCTAssertTrue(turns.contains { $0.id == run.id }, "\(name): run \(run.id) has no turn")
                } else {
                    XCTAssertFalse(turns.contains { $0.id == run.id }, "\(name): unstarted run \(run.id) shows as a turn")
                    let shown = rows.contains { $0.id == "user-" + run.userMessageId }
                    XCTAssertEqual(shown, queued.contains(run.userMessageId),
                                   "\(name): run \(run.id)'s message should show only while queued (the dock hides it then)")
                }
            }
            let items = projection.visibleTurnItems.isEmpty ? projection.turnItems : projection.visibleTurnItems.map(\.item)
            let projectedIDs = Set(turns.flatMap(\.items).map(\.id))
            for item in items {
                let tag = try Self.tag(item)
                if T3Projection.itemCoverage[tag]?.coverage != .folded {
                    let id: String = if case .userMessage(let message) = item { message.messageId } else { item.common.id }
                    XCTAssertTrue(projectedIDs.contains(id), "\(name): \(tag) \(id) is missing from the conversation")
                }
                if T3Projection.itemCoverage[tag]?.coverage == .rendered { renderedTypes.insert(tag) }
            }
            // The cache stores the snapshot as JSON and reads it back unchanged.
            let cached = try JSONDecoder().decode(ConversationSnapshot.self, from: JSONEncoder().encode(snapshot))
            XCTAssertEqual(cached, snapshot, name)

            for message in items.compactMap({ item -> T3TurnItemUserMessage? in
                if case .userMessage(let message) = item { return message }; return nil
            }) where !message.text.isEmpty {
                XCTAssertEqual(rows.filter { $0.isUser && $0.text == OwnerDisplayText.render(message.text) }.count, 1,
                               "\(name): the owner's message should show once")
            }
            for case .assistantMessage(let reply) in items where !reply.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                XCTAssertTrue(rows.contains { !$0.isUser && $0.item?.type == "agentMessage" && $0.item?.text == reply.text },
                              "\(name): a reply is missing")
            }
        }
        // The replays reach most renderers; the generated samples cover the rest.
        XCTAssertGreaterThanOrEqual(renderedTypes.count, 12, "rendered types seen: \(renderedTypes.sorted())")
    }

    /// A message queued during a reply keeps its queue time in T3's message
    /// table; once its run starts it shows after that reply, where it joined.
    func testQueuedMessageShowsAfterTheReplyItWaitedBehind() throws {
        let (name, recorded) = try XCTUnwrap(recordedProjections().first { _, projection in
            projection.runs.filter(T3Projection.started).count >= 2 &&
                projection.turnItems.contains { if case .assistantMessage(let reply) = $0 { return reply.runId == projection.runs.sorted { $0.ordinal < $1.ordinal }.first?.id && !reply.text.isEmpty }; return false }
        })
        var projection = recorded
        let runs = projection.runs.filter(T3Projection.started).sorted { $0.ordinal < $1.ordinal }
        let first = runs[0], second = runs[1]
        // Sent (queued) while the first run worked: before its reply started.
        let index = try XCTUnwrap(projection.messages.firstIndex { $0.id == second.userMessageId }, name)
        projection.messages[index].createdAt = try XCTUnwrap(first.startedAt ?? Optional(first.requestedAt))
        let rows = T3Projection.conversation(projection).rows(author: "Agent")
        let message = try XCTUnwrap(rows.firstIndex { $0.id == "user-" + second.userMessageId }, name)
        let reply = try XCTUnwrap(rows.lastIndex { !$0.isUser && $0.turnId == first.id && $0.item?.type == "agentMessage" }, name)
        XCTAssertGreaterThan(message, reply, "\(name): the started queued message shows before the reply it waited behind")
    }

    func testRecordedRunsKeepTheirOutcomeAndWork() throws {
        let projections = Dictionary(try recordedProjections().map { ($0.name, $0.projection) }, uniquingKeysWith: { first, _ in first })
        func snapshot(_ prefix: String) throws -> ConversationSnapshot {
            // The fixture's main thread, not a child thread its replay also made.
            let key = try XCTUnwrap(projections.keys.sorted().first { $0.hasPrefix(prefix + " Replay fixture") }, prefix)
            return T3Projection.conversation(projections[key]!)
        }
        func items(_ snapshot: ConversationSnapshot) -> [ReadItem] { (snapshot.thread.turns ?? []).flatMap(\.items) }

        // A stopped run reads "Stopped"; the interrupt items fold into it.
        let stopped = try snapshot("turn_interrupt.codex.json")
        XCTAssertEqual(stopped.thread.turns?.first?.terminalLabel, "Stopped")
        XCTAssertNil(stopped.activeTurnID)

        let todo = try snapshot("todo_list.codex.json")
        let checklist = try XCTUnwrap(items(todo).first { $0.type == "taskChecklist" }.flatMap(TaskChecklist.prepare))
        XCTAssertEqual(checklist.current.entries.first?.text, "Inspect package.json")

        let commands = try snapshot("grok_auto_blocked_command.grok.json")
        let command = try XCTUnwrap(items(commands).first { $0.type == "commandExecution" }.flatMap { CommandSummary.prepare(item: $0) })
        XCTAssertEqual(command.displayCommand, "echo grok-auto-routine-ok")
        XCTAssertFalse(command.failed)

        let edit = try snapshot("kiro_supervised_write.kiro.json")
        let change = try XCTUnwrap(items(edit).first { $0.type == "fileChange" }.flatMap(FileChangeSummary.prepare))
        XCTAssertEqual(change.title, "Edited kiro-permission-probe.txt")

        let plan = try snapshot("proposed_plan.codex.json")
        let planRows = plan.rows(author: "Codex").filter(\.isPlan)
        XCTAssertEqual(planRows.count, 1)
        XCTAssertNotNil(planRows.first?.planText)

        let failed = try snapshot("stop_background_work_after_failed_turn.acpRegistry.json")
        XCTAssertTrue(items(failed).contains { $0.type == "error" && $0.text == "Internal error" })

        // Replies name the provider that wrote them.
        let claude = try snapshot("web_search.claudeAgent.json")
        let reply = try XCTUnwrap(claude.rows(author: "Agent").last { $0.item?.type == "agentMessage" })
        XCTAssertEqual(reply.author, "Claude")
        XCTAssertTrue(items(claude).contains { $0.type == "webSearch" && $0.payload?["query"]?.string == "FIFA World Cup 2026 ticket pricing" })

        let key = try XCTUnwrap(projections.keys.sorted().first { $0.hasPrefix("opencode2_subagent.opencode.json Replay fixture") })
        let tasks = T3Projection.subagents(projections[key]!)
        XCTAssertEqual(tasks.first?.status, "completed")
        XCTAssertEqual(tasks.first?.title, "List files in current directory")
        XCTAssertNotNil(tasks.first?.durationLabel)
    }

    /// The shared fixture shell (T3FixtureRecipe) as the Chats list and Projects show it.
    func testShellProjectsOntoChatsAndProjects() throws {
        let shell = try XCTUnwrap(T3FixtureRecipe(names: "all")).shell
        let ids = T3FixtureRecipe.IDs.self
        let projects = shell.projects.map { T3Projection.project($0, threads: shell.threads) }
        XCTAssertEqual(projects.map(\.name), ["Cupola", "Notes"])
        XCTAssertEqual(projects.first?.primaryFolder?.path, "/Users/fixture/Code/cupola")
        XCTAssertEqual(projects.first?.lastFamily, .claude)

        let threads = Dictionary(uniqueKeysWithValues: shell.threads.map { ($0.id, T3Projection.projectThread($0)) })
        let running = try XCTUnwrap(threads[ids.runningThread])
        XCTAssertTrue(running.isWorking)
        XCTAssertEqual(running.family, .claude)
        XCTAssertEqual(running.nativeID, ids.runningThread)
        XCTAssertEqual(running.conversationId, ids.runningThread)
        XCTAssertTrue(try XCTUnwrap(threads[ids.approvalThread]).isWorking)
        XCTAssertFalse(try XCTUnwrap(threads[ids.finishedChats[0]]).isWorking)
        XCTAssertGreaterThan(try XCTUnwrap(threads[ids.finishedChats[2]]).updatedAt, try XCTUnwrap(threads[ids.finishedChats[0]]).updatedAt)

        // The reply came after the owner last looked: unread; looking again reads it.
        var chat = try XCTUnwrap(shell.threads.first { $0.id == ids.finishedChats[0] })
        XCTAssertTrue(T3Projection.chat(chat).hasUnread)
        chat.lastVisitedAt = chat.latestVisibleMessage?.updatedAt
        XCTAssertFalse(T3Projection.chat(chat).hasUnread)
        XCTAssertEqual(T3Projection.chat(chat).lastMessagePreview, "Settings now group appearance and notifications.")

        XCTAssertEqual(T3Projection.family("grok"), .other("grok"))
        XCTAssertEqual(T3Projection.family("codex"), .codex)
    }

    /// The context ring reads what T3 recorded for the thread's provider
    /// thread in the replays: the tokens used, the window only when T3 states
    /// one (no window: tokens without a fill), and nothing where T3 has none.
    func testRecordedContextUsageBecomesTheRingsReading() throws {
        var readings = 0, withWindow = 0
        for (name, projection) in try recordedProjections() {
            let recorded = projection.providerThreads.compactMap(\.contextUsage)
            guard let usage = T3Projection.contextUsage(projection) else {
                XCTAssertFalse(recorded.contains { $0.usedTokens > 0 }, name)
                continue
            }
            readings += 1
            let source = try XCTUnwrap(recorded.first { $0.usedTokens == usage.usedTokens }, name)
            XCTAssertEqual(usage.windowTokens, source.maxTokens ?? 0, name)
            XCTAssertEqual(usage.hasWindow, source.maxTokens != nil, name)
            XCTAssertNil(usage.atMs, name)
            if usage.hasWindow { withWindow += 1 }
        }
        XCTAssertGreaterThan(readings, 0, "the replays record context usage")
        XCTAssertGreaterThan(withWindow, 0, "and at least one states its window")
    }

    // MARK: Requests

    /// The recorded replays' approvals and questions (Grok, Kiro, the fx
    /// provider) become the phone's request card while T3 says they are
    /// pending, with T3's own choices (Allow first) and question options, and
    /// leave it once resolved or no longer answerable.
    func testRecordedRequestsBecomeTheRequestCardWhilePending() throws {
        var approvals = 0, questions = 0
        for (name, recorded) in try recordedProjections() where !recorded.runtimeRequests.isEmpty {
            XCTAssertEqual(T3Requests.attention(recorded).count, 0, "\(name): every recorded request is resolved")
            var projection = recorded
            for index in projection.runtimeRequests.indices { projection.runtimeRequests[index].status = .pending }
            let requests = T3Requests.attention(projection)
            XCTAssertFalse(requests.isEmpty, name)
            for request in requests {
                XCTAssertTrue(request.belongs(to: projection.thread.id), name)
                XCTAssertEqual(request.t3?.threadId, projection.thread.id)
                XCTAssertEqual(request.t3?.requestId, request.id)
                XCTAssertEqual(request.actionNonce, request.id)
                let item = projection.turnItems.first {
                    switch $0 {
                    case .approvalRequest(let value): value.requestId == request.id
                    case .userInputRequest(let value): value.requestId == request.id
                    default: false
                    }
                }
                switch item {
                case .approvalRequest(let value):
                    approvals += 1
                    XCTAssertFalse(request.isQuestion)
                    XCTAssertNil(request.unsupportedReason, name)
                    let offered = value.options ?? []
                    XCTAssertEqual(Set(request.phoneChoices.map(\.decision)),
                                   value.options == nil ? ["accept", "acceptForSession", "decline", "cancel"] : Set(offered.map(\.decision.rawValue)), name)
                    XCTAssertEqual(request.phoneChoices.first?.decision, "accept", "\(name): Allow comes first")
                    for option in offered {
                        XCTAssertEqual(request.phoneChoices.first { $0.decision == option.decision.rawValue }?.title, option.label)
                    }
                    if let cancel = request.phoneChoices.first(where: { $0.decision == "cancel" }) { XCTAssertTrue(cancel.isDestructive) }
                    if value.requestKind == .fileChange { XCTAssertEqual(request.method, "item/fileChange/requestApproval") }
                case .userInputRequest(let value):
                    questions += 1
                    XCTAssertTrue(request.isQuestion)
                    XCTAssertEqual(request.params.questions?.map(\.id), value.questions.map(\.id))
                    XCTAssertEqual(request.params.questions?.first?.options?.map(\.label), value.questions.first?.options.map(\.label))
                    // Choosing each question's first option answers with T3's value for it.
                    var drafts: [String: String] = [:]
                    for question in value.questions {
                        let label = try XCTUnwrap(question.options.first?.label)
                        drafts[question.id] = question.multiSelect == true ? String(decoding: try JSONEncoder().encode([label]), as: UTF8.self) : label
                    }
                    let answers = try XCTUnwrap(T3Requests.answers(request, drafts: drafts), name)
                    for question in value.questions {
                        let first = try XCTUnwrap(question.options.first)
                        let expected = T3JSON.string(first.value ?? first.label)
                        XCTAssertEqual(answers[question.id], question.multiSelect == true ? .array([expected]) : expected)
                    }
                    XCTAssertNil(T3Requests.answers(request, drafts: [:]), "an unanswered question is not sent")
                default:
                    XCTFail("\(name): \(request.id) has no turn item")
                }
            }
            for index in projection.runtimeRequests.indices {
                projection.runtimeRequests[index].responseCapability = .notResumable(.init(reason: "fixture", type: "not_resumable"))
            }
            XCTAssertEqual(T3Requests.attention(projection).count, 0, "\(name): a request T3 can no longer answer is not offered")
        }
        XCTAssertGreaterThanOrEqual(approvals, 3)
        XCTAssertGreaterThanOrEqual(questions, 1)
    }

    /// An approval without options gets T3's four defaults in the phone's
    /// words; a custom answer to a question is sent as typed.
    func testDefaultChoicesAndCustomAnswers() throws {
        let approval = try XCTUnwrap(T3Requests.approval(T3TurnItemApprovalRequest(
            id: "item-1", ordinal: 1, prompt: "rm -r drafts", requestId: "rr-1", requestKind: .command, runId: "run-1",
            status: .waiting, threadId: "thread-1", type: "approval_request", updatedAt: "2030-01-01T00:00:00.000Z"), thread: "thread-1"))
        XCTAssertEqual(approval.phoneChoices.map(\.decision), ["accept", "acceptForSession", "decline", "cancel"])
        XCTAssertEqual(approval.approvalTitle, "Run command")
        XCTAssertEqual(approval.params.command, "rm -r drafts")
        XCTAssertEqual(approval.params.turnId, "run-1")
        guard case .runtimeRequestRespond(let respond)? = T3Requests.respond(approval, decision: "decline", answers: nil, commandId: "c") else {
            return XCTFail("not a respond")
        }
        XCTAssertEqual(respond.decision, .decline)
        XCTAssertEqual(respond.requestId, "rr-1")
        XCTAssertEqual(respond.threadId, "thread-1")

        let question = try XCTUnwrap(T3Requests.question(T3TurnItemUserInputRequest(
            id: "item-2", ordinal: 2, questions: [T3UserInputQuestion(header: "Name", id: "q1", options: [
                T3UserInputQuestionOptionsItem(description: "", label: "Keep it", value: "keep")], question: "What should it be called?")],
            requestId: "rr-2", status: .waiting, threadId: "thread-1", type: "user_input_request", updatedAt: "2030-01-01T00:00:00.000Z"),
            thread: "thread-1"))
        XCTAssertEqual(question.params.questions?.first?.isOther, true)
        XCTAssertEqual(T3Requests.answers(question, drafts: ["q1": "Keep it"]), ["q1": .string("keep")])
        XCTAssertEqual(T3Requests.answers(question, drafts: ["q1": "  Notes 2030 "]), ["q1": .string("Notes 2030")])
    }
    // MARK: Notices

    private static let at = "2030-01-01T00:10:00.000Z"

    private func notice(_ item: T3TurnItem, requests: [String: T3RuntimeRequest] = [:], inherited: Bool = false,
                        file: StaticString = #filePath, line: UInt = #line) throws -> ThreadNotice {
        let projected = try XCTUnwrap(T3Projection.readItem(item, provider: "claudeAgent", requests: requests, inherited: inherited),
                                      file: file, line: line)
        XCTAssertEqual(projected.type, "threadNotice", file: file, line: line)
        let row = ReadRow(id: projected.id, author: "Claude", text: projected.text ?? "", isUser: false,
                          timestamp: projected.createdAt, item: projected)
        // Its own line in the timeline, outside Working, and never the generic row.
        XCTAssertTrue(ChatFeedEntry.grouping([row]).first?.isTimelineMarker == true, file: file, line: line)
        XCTAssertNotEqual(row.activity?.title, "New activity", file: file, line: line)
        // The conversation cache keeps it.
        let cached = try JSONDecoder().decode(ReadItem.self, from: JSONEncoder().encode(projected))
        XCTAssertEqual(cached, projected, file: file, line: line)
        return try XCTUnwrap(row.threadNotice, file: file, line: line)
    }

    /// system_notice, fork, thread_created, secret_request and link_request
    /// each show as one line saying what happened, in the owner's words, and a
    /// request says where it stands and where it is answered.
    func testNoticesForksCreatedChatsSecretsAndLinksSayWhatHappened() throws {
        let at = Self.at
        let system = try notice(.systemNotice(T3TurnItemSystemNotice(
            id: "n1", message: "Claude Code was updated to 2.3; the next run uses it.", ordinal: 1, status: .completed,
            threadId: "t", type: "system_notice", updatedAt: at)))
        XCTAssertEqual(system.kind, .notice)
        XCTAssertEqual(system.title, "Claude Code was updated to 2.3; the next run uses it.")
        // T3 Code v0.1.10's restart notice has a title and a reason; `level` is optional.
        let restarted = try notice(.systemNotice(T3TurnItemSystemNotice(
            id: "turn-item:run:r:signal:server-recovery", level: .warning,
            message: "Cancelled because the server restarted before the provider work completed.", ordinal: 2,
            status: .completed, threadId: "t", title: "Server restarted", type: "system_notice", updatedAt: at)))
        XCTAssertEqual(restarted.title, "Server restarted")
        XCTAssertEqual(restarted.detail, "Cancelled because the server restarted before the provider work completed.")

        let forkedFrom = try notice(.fork(T3TurnItemFork(
            id: "f1", ordinal: 2, source: .run(T3AppThreadForkedFromRun(runId: "r0", threadId: "t0", type: "run")),
            status: .completed, targetThreadId: "t0", threadId: "t", type: "fork", updatedAt: at)))
        XCTAssertEqual(forkedFrom.title, "Forked from another chat")
        XCTAssertEqual(forkedFrom.threadId, "t0")
        XCTAssertEqual(forkedFrom.symbol, "arrow.triangle.branch")
        let forkedInto = try notice(.fork(T3TurnItemFork(
            id: "f2", ordinal: 3, source: .node(T3AppThreadForkedFromNode(nodeId: "n", type: "node")),
            status: .completed, targetThreadId: "t2", threadId: "t", title: "Try the other layout", type: "fork", updatedAt: at)))
        XCTAssertEqual(forkedInto.title, "Forked into “Try the other layout”")

        let created = try notice(.threadCreated(T3TurnItemThreadCreated(
            id: "c1", ordinal: 4, status: .completed, targetModel: "gpt-5.5", targetProviderInstanceId: "codex",
            targetThreadId: "t3", threadId: "t", title: "Fix the flaky test", type: "thread_created", updatedAt: at)))
        XCTAssertEqual(created.title, "Started a Codex chat · Fix the flaky test")
        XCTAssertEqual(created.threadId, "t3")

        func secret(_ status: T3SecretRequestStatus) -> T3TurnItem {
            .secretRequest(T3TurnItemSecretRequest(id: "s-\(status.rawValue)", label: "Staging API key", ordinal: 5,
                                                   reason: "To deploy the preview to staging.", secretStatus: status,
                                                   status: status == .pending ? .waiting : .completed, threadId: "t",
                                                   type: "secret_request", updatedAt: at))
        }
        let expectedSecrets: [(T3SecretRequestStatus, String, ThreadNotice.Outcome, String)] = [
            (.pending, "Staging API key · Waiting for you", .waiting, "lock"),
            (.saved, "Staging API key · Saved securely and kept private", .done, "checkmark"),
            (.declined, "Staging API key · Declined", .declined, "minus"),
            (.cancelled, "Staging API key · Request ended", .ended, "minus"),
        ]
        for (status, title, outcome, symbol) in expectedSecrets {
            let row = try notice(secret(status))
            XCTAssertEqual(row.title, title)
            XCTAssertEqual(row.outcome, outcome)
            XCTAssertEqual(row.symbol, symbol)
            XCTAssertEqual(row.detail, "To deploy the preview to staging.")
        }
        // The secret value is never in the item, so never on the phone.
        XCTAssertEqual(try notice(secret(.pending), inherited: true).title,
                       "Staging API key · Waiting for an answer in the original chat")

        func link(_ status: T3LinkRequestStatus, _ edit: (inout T3TurnItemLinkRequest) -> Void = { _ in }) -> T3TurnItem {
            var value = T3TurnItemLinkRequest(id: "l-\(status.rawValue)", linkStatus: status, ordinal: 6,
                                              reason: "To read the build logs on the build machine.",
                                              status: status == .pending ? .waiting : .completed, threadId: "t",
                                              type: "link_request", updatedAt: at, url: "https://build.local:3773/")
            edit(&value)
            return .linkRequest(value)
        }
        XCTAssertEqual(try notice(link(.pending)).title, "Link to build.local · Answer it on your computer")
        XCTAssertEqual(try notice(link(.linked) { $0.linkedLabel = "Studio"; $0.linkedAccess = .autoAcceptEdits }).title,
                       "Linked Studio · Auto-accept edits")
        XCTAssertEqual(try notice(link(.linked) { $0.linkedAccess = .readOnly }).title, "Linked build.local · Read only")
        XCTAssertEqual(try notice(link(.declined)).title, "Link to build.local declined")
        let failed = try notice(link(.failed) { $0.failure = "the code expired" })
        XCTAssertEqual(failed.title, "Couldn’t link: the code expired")
        XCTAssertEqual(failed.symbol, "xmark")
        XCTAssertEqual(try notice(link(.cancelled)).title, "Link request ended")
        XCTAssertEqual(try notice(link(.pending) { $0.url = nil }).title, "Link to another computer · Answer it on your computer")
    }

    /// A question is the question card while T3 waits; after, its line lists
    /// each question with the answer, T3's option values shown as their
    /// labels, whether the answers are on the item or only on the resolved
    /// request (as T3's own client reads them).
    func testQuestionsAnsweredShowTheAnswersAndPendingOnesStayTheCard() throws {
        let shell = try XCTUnwrap(T3FixtureRecipe(names: "projects,question")).shell
        let projection = T3FixtureRecipe.projection(try XCTUnwrap(shell.threads.first))
        guard case .userInputRequest(let asked)? = projection.turnItems.last else { return XCTFail("no question") }
        let requestID = T3FixtureRecipe.IDs.questionRequest

        // Waiting: the hidden approval item; the card is T3Requests.attention's.
        XCTAssertEqual(T3Projection.conversation(projection).thread.turns?.last?.items.last?.type, "approval")
        XCTAssertEqual(T3Requests.attention(projection).map(\.id), [requestID])

        var answered = projection
        answered.runtimeRequests[0].status = .resolved
        answered.runtimeRequests[0].answers = ["tone": .string("plain"), "sections": .array([.string("New features"), .string("Fixes")])]
        let item = try XCTUnwrap(T3Projection.conversation(answered).thread.turns?.last?.items.last)
        XCTAssertEqual(item.type, "threadNotice")
        let row = ReadRow(id: item.id, author: "Claude", text: item.text ?? "", isUser: false, timestamp: item.createdAt, item: item)
        let card = try XCTUnwrap(row.threadNotice)
        XCTAssertEqual(card.title, "Answered 2 questions")
        XCTAssertEqual(card.detail, "How should the release notes read?\nPlain\n\nWhich sections should they have?\nNew features, Fixes")
        XCTAssertEqual(card.symbol, "checkmark.bubble")
        XCTAssertEqual(card.accessibilityLabel,
                       "Answered 2 questions. How should the release notes read?: Plain. Which sections should they have?: New features, Fixes")
        XCTAssertTrue(T3Requests.attention(answered).isEmpty)

        // Answers already on the item (a newer server) win; one question reads singular.
        var onItem = asked
        onItem.status = .completed
        onItem.questionAnswer = T3UserInputAttachmentAnswerPayload(answers: ["tone": .string("detailed")], attachmentsByQuestionId: [:],
                                                                   requestId: requestID)
        XCTAssertEqual(try notice(.userInputRequest(onItem)).title, "Answered a question")
        XCTAssertEqual(try notice(.userInputRequest(onItem)).detail, "How should the release notes read?\nDetailed")

        // Closed with no answer (the run stopped), one T3 can no longer take, and one asked before a fork.
        var closed = asked
        closed.status = .cancelled
        XCTAssertEqual(try notice(.userInputRequest(closed)).title, "Question closed without an answer")
        var lost = projection.runtimeRequests[0]
        lost.responseCapability = .notResumable(.init(reason: "session ended", type: "not_resumable"))
        XCTAssertEqual(try notice(.userInputRequest(asked), requests: [requestID: lost]).title, "Question · Can no longer be answered")
        XCTAssertEqual(try notice(.userInputRequest(asked), inherited: true).title,
                       "Question · Waiting for an answer in the original chat")
    }
    /// The `notices` fixture chat the t3-render scenario opens shows each
    /// line in order, around the owner's message and the reply.
    func testNoticesFixtureChatShowsEachLine() throws {
        let recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,notices"))
        XCTAssertNil(T3FixtureRecipe(names: "all")?.shell.threads.first { $0.id == T3FixtureRecipe.IDs.noticesThread })
        let shell = try XCTUnwrap(recipe.shell.threads.first { $0.id == T3FixtureRecipe.IDs.noticesThread })
        let rows = T3Projection.conversation(T3FixtureRecipe.projection(shell)).rows(author: "Claude")
        // t3-render.wctl waits for `thread-notice:` + these row IDs (turn, then item).
        XCTAssertEqual(rows.filter(\.isThreadNotice).map(\.id).last,
                       "run:thread:fixture:notices:1/item:thread:fixture:notices:link")
        XCTAssertEqual(rows.compactMap { $0.threadNotice?.title }, [
            "Forked from another chat",
            "Claude Code was updated to 2.3. New runs use it.",
            "Server restarted",
            "Answered 2 questions",
            "Started a Codex chat · Write the release notes",
            "Staging API key · Waiting for you",
            "Linked Studio · Auto-accept edits",
        ])
        XCTAssertEqual(rows.first { $0.threadNotice?.kind == .answers }?.threadNotice?.detail,
                       "Which branch should the preview build from?\nThe release branch\n\nWhat should the preview include?\nChangelog")
        XCTAssertTrue(rows.contains { $0.isUser && $0.text == "Ship the staging preview" })
        XCTAssertEqual(rows.last?.item?.type, "agentMessage")
        XCTAssertFalse(rows.contains { $0.activity?.title == "New activity" })
    }

    // Contract: a page published with T3's html_render shows as the page (T3's own rule,
    // htmlRenderFromToolItem): T3's tool by any provider name, a result that is not an
    // error, a valid reference. Anything else stays a tool row.
    func testHtmlRenderShowsThePageOnlyForT3sToolAndAGoodResult() throws {
        let recipe = try XCTUnwrap(T3FixtureRecipe(names: "projects,pages"))
        let shell = try XCTUnwrap(recipe.shell.threads.first { $0.id == T3FixtureRecipe.IDs.pageThread })
        let rows = T3Projection.conversation(T3FixtureRecipe.projection(shell)).rows(author: "Claude")
        let render = try XCTUnwrap(rows.first { $0.item?.id == T3FixtureRecipe.IDs.pageItem })
        let page = try XCTUnwrap(render.shownFiles.first)
        XCTAssertEqual(render.shownFiles.count, 1)
        XCTAssertEqual(page.id, T3HtmlRender.filePrefix + T3FixtureRecipe.IDs.pageAttachment)
        XCTAssertEqual(page.name, "Weekend walk.html")
        XCTAssertTrue(page.isPublishedPage)
        XCTAssertEqual(page.height, 520)
        XCTAssertEqual(T3HtmlRender.attachmentId(of: page), T3FixtureRecipe.IDs.pageAttachment)
        XCTAssertEqual(render.activity?.title, "Published page")

        let good: ThreadValue = .object(["structuredContent": .object(["htmlRender": .object([
            "attachmentId": .string("a1"), "title": .string("  "), "height": .number(9_000)])])])
        for name in ["html_render", "mcp__t3-code__html_render", "t3-code.html_render", "mcp_t3code__html_render",
                     "t3-code-thread_x_html_render", "html_render completed"] {
            let found = T3HtmlRender.from(toolName: name, output: good)
            XCTAssertEqual(found?.attachmentId, "a1", name)
            XCTAssertEqual(found?.title, "HTML", name)
            XCTAssertEqual(found?.height, 2000, name)
        }
        // The same result as JSON text in a content block, as some providers report it.
        let text: ThreadValue = .array([.object(["type": .string("text"),
            "text": .string(#"{"htmlRender":{"attachmentId":"a2","title":"Plan","height":40}}"#)])])
        XCTAssertEqual(T3HtmlRender.from(toolName: "html_render", output: text)?.height, 80)
        XCTAssertNil(T3HtmlRender.from(toolName: "mcp__other__html_render", output: good))
        XCTAssertNil(T3HtmlRender.from(toolName: "html_preview", output: good))
        guard case .object(var failed) = good else { return XCTFail() }
        failed["isError"] = .bool(true)
        XCTAssertNil(T3HtmlRender.from(toolName: "html_render", output: .object(failed)))
        XCTAssertNil(T3HtmlRender.from(toolName: "html_render", output: .object(["htmlRender": .object([
            "attachmentId": .string(""), "title": .string("Plan"), "height": .number(100)])])))
        XCTAssertEqual(T3HtmlRender.fileName("a/b: <c>\n"), "a b c.html")
    }

    // Contract (integrity): a page's bytes are shown only when the host's answer is a 200
    // of the minted type whose bytes hash to its sha256; a refused URL is minted once more.
    func testPageBytesAreShownOnlyWhenTheHostsHashAndTypeMatch() async throws {
        var mints = 0
        let mint: (String, Data) async throws -> Data = { tag, payload in
            XCTAssertEqual(tag, T3PageAsset.mintTag)
            let resource = try XCTUnwrap((try JSONSerialization.jsonObject(with: payload) as? [String: Any])?["resource"] as? [String: Any])
            XCTAssertEqual(resource["_tag"] as? String, "attachment")
            XCTAssertEqual(resource["attachmentId"] as? String, T3FixtureRecipe.IDs.pageAttachment)
            mints += 1
            return Data(#"{"relativeUrl":"\#(T3FixtureRecipe.pageRelativeUrl)","expiresAt":1}"#.utf8)
        }
        let data = try await T3PageAsset.load(attachmentId: T3FixtureRecipe.IDs.pageAttachment, mint: mint,
                                              fetch: { T3FixtureRecipe.pageAnswer(path: $0) })
        XCTAssertEqual(String(decoding: data, as: UTF8.self), T3FixtureRecipe.pageHTML)
        XCTAssertEqual(mints, 1)

        do {
            _ = try await T3PageAsset.load(attachmentId: T3FixtureRecipe.IDs.pageAttachment, mint: mint,
                                           fetch: { T3FixtureRecipe.pageAnswer(path: $0, tampered: true) })
            XCTFail("tampered bytes were accepted")
        } catch { XCTAssertEqual(error as? T3Assets.Failure, .integrity) }

        var fetches = 0
        mints = 0
        _ = try await T3PageAsset.load(attachmentId: T3FixtureRecipe.IDs.pageAttachment, mint: mint, fetch: { path in
            fetches += 1
            return fetches == 1 ? T3FixtureRecipe.pageAnswer(path: "/expired") : T3FixtureRecipe.pageAnswer(path: path)
        })
        XCTAssertEqual(mints, 2)

        let body = Data("<p>hi</p>".utf8), digest = ConversationFile.digest(body)
        XCTAssertNoThrow(try T3Assets.verify(body, status: 200, contentType: "text/html; charset=utf-8", sha256: digest,
                                             errorCode: nil, minted: "text/html"))
        for (status, type, sha, code) in [(200, "image/png", digest, nil), (200, "text/html", nil, nil),
                                          (422, "application/json", nil, "asset_type_mismatch"), (503, "application/json", nil, "t3_unavailable")] as [(Int, String, String?, String?)] {
            XCTAssertThrowsError(try T3Assets.verify(body, status: status, contentType: type, sha256: sha, errorCode: code, minted: "text/html"))
        }
        XCTAssertThrowsError(try T3Assets.verify(Data([0xff, 0xfe]), status: 200, contentType: "text/html",
                                                 sha256: ConversationFile.digest(Data([0xff, 0xfe])), errorCode: nil, minted: "text/html"))
        XCTAssertNil(T3Assets.sealedPath("/api/other/x"))
        XCTAssertNil(T3Assets.sealedPath("/api/assets/../v1/secrets"))
        XCTAssertEqual(T3Assets.sealedPath("/api/assets/t/f.html?x=1"), "/api/v1/t3/assets/t/f.html?x=1")
    }
}

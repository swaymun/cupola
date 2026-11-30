import Foundation

/// T3's records (WonderPairing/T3Contracts) as the phone's existing view
/// models: Chats rows, Projects and their threads, and an open conversation,
/// so the views keep their code and accessibility identifiers while the data
/// comes from T3's orchestration protocol (plan 2.1 layer 4).
///
/// Pure functions of their inputs. A T3 run is the phone's turn; each turn
/// item becomes the `ReadItem` type whose renderer already shows that kind of
/// work. Item types no renderer shows yet become the generic `unknown` row
/// ("New activity", details unavailable), never a crash and never a guess:
/// `itemCoverage` lists how every type is shown.
public enum T3Projection {
    /// `ConversationSnapshot.hostEpoch` for T3 histories: T3 has one store per
    /// computer and its IDs never restart, so one constant epoch is enough.
    public static let hostEpoch = "t3"

    // MARK: Provider identity

    /// The phone's agent for a T3 provider instance. T3 names Claude
    /// `claudeAgent`; Codex, OpenCode and Cursor keep their own names; any
    /// other harness (Grok, Kiro, an ACP registry agent) is listed by its name.
    public static func family(_ providerInstanceId: String) -> AgentFamily {
        AgentFamily(host: providerInstanceId == "claudeAgent" ? AgentFamily.claude.rawValue : providerInstanceId)
    }

    // MARK: Chats and Projects

    public static func chat(_ thread: T3ThreadShell) -> ChatSummary {
        ChatSummary(conversationId: thread.id, title: thread.title,
                    lastMessagePreview: thread.latestVisibleMessage?.text,
                    lastMessageAt: thread.latestVisibleMessage?.updatedAt ?? thread.updatedAt,
                    messageCount: thread.visibleItemCount,
                    deliveryState: isWorking(thread) ? "streaming" : "completed",
                    hasUnread: hasUnread(thread), isArchived: thread.archivedAt != nil, isPinned: thread.pinnedAt != nil)
    }

    /// A Project row. `threads` are the shell's threads (any Project); the
    /// newest of this Project's names its last agent and use.
    public static func project(_ project: T3ProjectShell, threads: [T3ThreadShell] = []) -> ProjectSummary {
        let own = threads.filter { $0.projectId == project.id }
        let newest = own.max { (milliseconds($0.updatedAt) ?? 0) < (milliseconds($1.updatedAt) ?? 0) }
        let root = project.workspaceRoot.trimmingCharacters(in: .whitespaces)
        let folders = root.isEmpty ? [] : [ProjectFolder(id: project.id + ":root", path: root,
                                                       name: lastPathComponent(root), isPrimary: true, isAvailable: true)]
        let defaultFamily = project.defaultModelSelection.flatMap { selection -> AgentFamily? in
            guard case .string(let instance) = selection.instanceId ?? selection.provider ?? .null else { return nil }
            return family(instance)
        }
        return ProjectSummary(id: project.id, name: project.title, isIncluded: project.archivedAt == nil,
                              isPinned: project.pinnedAt != nil, rootsRevision: 1, folders: folders,
                              lastFamily: newest.map { family($0.providerInstanceId) } ?? defaultFamily,
                              lastUsedAt: newest?.updatedAt, createdAt: project.createdAt)
    }

    public static func projectThread(_ thread: T3ThreadShell) -> ProjectThreadSummary {
        let family = family(thread.providerInstanceId)
        return ProjectThreadSummary(
            reference: family.rawValue + ":" + thread.id, conversationId: thread.id, title: thread.title, family: family,
            updatedAt: Int(milliseconds(thread.updatedAt) ?? 0), isPinned: thread.pinnedAt != nil,
            hasUnread: hasUnread(thread), isWorking: isWorking(thread),
            worktreeLabel: thread.worktreePath.map(lastPathComponent),
            backgroundWork: thread.pendingBackgroundTasks.map { !$0.isEmpty },
            branch: thread.branch,
            resumesAt: thread.lastErrorClass == .usageLimit ? thread.usageLimitResetAt : nil,
            isSettled: isSettled(thread), settledAt: isSettled(thread) ? settledAt(thread) : nil,
            backgroundWaiting: thread.pendingBackgroundTasks.map(T3Workspace.holdsCompletion),
            snoozedUntil: snoozedUntil(thread))
    }

    /// When T3's snooze ends, in milliseconds, unless the thread already raised
    /// its hand (T3's `effectiveSnoozed` without the clock, which the list
    /// applies: `ProjectThreadSummary.snoozed(at:)`). Nil when not snoozed.
    static func snoozedUntil(_ thread: T3ThreadShell) -> Int? {
        guard let until = thread.snoozedUntil.flatMap(milliseconds), !raisedHandWhileSnoozed(thread) else { return nil }
        return Int(until)
    }

    /// T3's `threadRaisedHandWhileSnoozed` (client-runtime `threadSettled.ts`):
    /// only a request for the owner or a fresh failure ends a snooze early.
    /// A question already waiting when it was snoozed means "ask me later".
    /// (T3 also wakes for a child's pending request, which the shell row does not carry.)
    static func raisedHandWhileSnoozed(_ thread: T3ThreadShell) -> Bool {
        let snoozedAt = thread.snoozedAt.flatMap(milliseconds)
        if let request = thread.pendingRuntimeRequest {
            guard request.kind == .userInput else { return true }
            guard let snoozedAt, let asked = milliseconds(request.createdAt), asked <= snoozedAt else { return true }
        }
        if (thread.pendingGuestMessageCount ?? 0) > 0 { return true }
        guard thread.status == .failed else { return false }
        guard let snoozedAt else { return true }
        let failedAt = (thread.latestRunCompletedAt ?? thread.updatedAt)
        return milliseconds(failedAt).map { $0 > snoozedAt } ?? false
    }

    /// T3's Settled shelf (`settledOverride === "settled"`, apps/mobile
    /// `threadListV2.ts`): the user or T3's auto-settle put the thread away.
    public static func isSettled(_ thread: T3ThreadShell) -> Bool { thread.settledOverride == .settled }

    /// The shelf's sort key, as T3's `resolveSettledThreadTimestamp`: when it
    /// settled, else its last activity.
    static func settledAt(_ thread: T3ThreadShell) -> Int {
        if let at = thread.settledAt.flatMap(milliseconds) { return Int(at) }
        let activity = [thread.latestUserMessageAt, thread.latestRunRequestedAt, thread.latestRunStartedAt, thread.latestRunCompletedAt]
            .compactMap { $0.flatMap(milliseconds) }.max()
        return Int(activity ?? milliseconds(thread.updatedAt) ?? 0)
    }

    /// The whole sidebar from one shell snapshot: Projects, each Project's
    /// threads (pinned first, then newest), the pinned threads, and for every
    /// thread the detail an open chat reads. Archived threads keep their detail
    /// (an open chat stays readable) and leave the lists. Settled threads stay
    /// in their Project's rows, marked (`ProjectThreadSummary.isSettled`), for
    /// the Settled shelf; they are never pinned rows (T3 shelves settled first).
    public struct Catalog: Equatable, Sendable {
        public var projects: [ProjectSummary] = []
        public var threads: [String: [ProjectThreadSummary]] = [:]
        public var pinned: [PinnedProjectThread] = []
        public var details: [String: ProjectConversationDetail] = [:]
        /// The agents the shell's threads and Project defaults use, in first-use order.
        public var families: [AgentFamily] = []
        /// Older settled threads still on the computer, per Project (T3's
        /// `olderSettled` counts less the rows read so far).
        public var olderSettled: [String: Int] = [:]
        /// Settled shelves reading a page now, and those whose read failed, by
        /// `T3OlderSettledShelf.allProjects` or Project ID.
        public var olderSettledLoading: Set<String> = []
        public var olderSettledFailed: Set<String> = []
    }

    /// `paging`: the pages of older settled threads read so far
    /// (`T3ChatStore.ShellState.olderSettled`).
    public static func catalog(_ shell: T3ShellSnapshot) -> Catalog { catalog(shell, paging: [:]) }

    public static func catalog(_ shell: T3ShellSnapshot, paging: [String: T3OlderSettledPaging]) -> Catalog {
        var catalog = Catalog()
        let older = T3OlderSettledShelf(shell, paging: paging)
        // Agent tasks and side chats live inside their parent's chat, never in a list;
        // an older settled thread below what the shelf has read waits for its page.
        let listed = shell.threads.filter { $0.archivedAt == nil && isListed($0) && older?.isListed($0) != false }
        if let older {
            catalog.olderSettled = older.unloaded(shell.threads)
            catalog.olderSettledLoading = older.loading
            catalog.olderSettledFailed = older.failed
        }
        catalog.projects = shell.projects.map { project($0, threads: listed) }
        let projects = Dictionary(shell.projects.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var grouped: [String: [T3ThreadShell]] = [:]
        for thread in listed { grouped[thread.projectId, default: []].append(thread) }
        func newestFirst(_ left: T3ThreadShell, _ right: T3ThreadShell) -> Bool {
            if (left.pinnedAt != nil) != (right.pinnedAt != nil) { return left.pinnedAt != nil }
            let l = milliseconds(left.updatedAt) ?? 0, r = milliseconds(right.updatedAt) ?? 0
            return l == r ? left.id < right.id : l > r
        }
        for project in shell.projects {
            catalog.threads[project.id] = (grouped[project.id] ?? []).sorted(by: newestFirst).map(projectThread)
        }
        catalog.pinned = listed.filter { $0.pinnedAt != nil && !isSettled($0) && projects[$0.projectId] != nil }.sorted(by: newestFirst)
            .map { PinnedProjectThread(projectId: $0.projectId, thread: projectThread($0)) }
        for thread in shell.threads + shell.archivedThreads {
            catalog.details[thread.id] = detail(thread, project: projects[thread.projectId])
            let family = family(thread.providerInstanceId)
            if !catalog.families.contains(family) { catalog.families.append(family) }
        }
        for family in catalog.projects.compactMap(\.lastFamily) where !catalog.families.contains(family) {
            catalog.families.append(family)
        }
        return catalog
    }

    /// What an open chat reads about its thread. T3's permission modes map
    /// onto the phone's access: `full-access` is full access, every other mode
    /// works in the Project and asks as T3 decides; `plan` is plan mode.
    public static func detail(_ thread: T3ThreadShell, project: T3ProjectShell?) -> ProjectConversationDetail {
        let folder = thread.worktreePath ?? project?.workspaceRoot ?? ""
        var model: String?
        if case .string(let name) = thread.modelSelection.model { model = name }
        // The effort and speed the chat's next message runs with (the selection's options).
        let chosen = T3DefaultModel.choices(thread.modelSelection.options)
        return ProjectConversationDetail(
            conversationId: thread.id, projectId: thread.projectId, projectName: project?.title ?? "",
            title: thread.title, family: family(thread.providerInstanceId), model: model,
            effort: chosen.effort, serviceTier: chosen.speed,
            accessMode: thread.runtimeMode == .fullAccess ? .fullAccess : .workspace,
            workingFolder: folder, worktreeLabel: thread.worktreePath.map(lastPathComponent),
            workingFolderName: folder.isEmpty ? "" : lastPathComponent(folder),
            isPinned: thread.pinnedAt != nil, hasUnread: hasUnread(thread), hasNativeSession: true,
            isArchived: thread.archivedAt != nil, folderInProject: true,
            resumesAt: thread.lastErrorClass == .usageLimit ? thread.usageLimitResetAt : nil,
            planMode: thread.interactionMode == .plan,
            t3Modes: T3ThreadModes(runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode))
    }

    /// T3's `isListedThreadLineage` (packages/contracts `orchestrationV2.ts`):
    /// subagents and side chats live inside their parent's view, never in
    /// thread lists. A fork is a chat of its own.
    public static func isListed(_ thread: T3ThreadShell) -> Bool {
        thread.lineage.relationshipToParent != .subagent && thread.lineage.sideChat != true
    }

    /// A thread T3 started for a parent's agent task (`lineage.relationshipToParent`).
    public static func isAgentTask(_ thread: T3ThreadShell) -> Bool {
        thread.lineage.parentThreadId != nil && thread.lineage.relationshipToParent == .subagent
    }

    /// A run is active, or about to be.
    static func isWorking(_ thread: T3ThreadShell) -> Bool {
        if thread.activeRunId != nil || thread.activityRunStatus != nil { return true }
        switch thread.status {
        case .preparing, .queued, .starting, .running, .waiting: return true
        default: return false
        }
    }

    /// The newest visible message arrived after the owner last opened the thread.
    static func hasUnread(_ thread: T3ThreadShell) -> Bool {
        guard let latest = thread.latestVisibleMessage, latest.role != .user,
              let at = milliseconds(latest.updatedAt) else { return false }
        guard let visited = thread.lastVisitedAt.flatMap(milliseconds) else { return true }
        return at > visited
    }

    // MARK: Conversation

    /// An open conversation from T3's thread projection (`getThreadProjection`,
    /// a `subscribeThread` snapshot or the HTTP bounded snapshot).
    public static func conversation(_ projection: T3ThreadProjection, snapshotSequence: Int = 0,
                                    historyCursor: String? = nil) -> ConversationSnapshot {
        let thread = projection.thread
        let runs = Dictionary(projection.runs.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
        // Inherited items came with a fork: their requests are answered in the
        // chat that asked them.
        let items: [(item: T3TurnItem, inherited: Bool)] = projection.visibleTurnItems.isEmpty
            ? projection.turnItems.sorted { $0.common.ordinal < $1.common.ordinal }.map { ($0, false) }
            : projection.visibleTurnItems.sorted { $0.position < $1.position }.map { ($0.item, $0.visibility == .inherited) }
        let requests = Dictionary(projection.runtimeRequests.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })

        // A run is a turn. Items of runs this thread does not hold (history a
        // fork inherited) and items outside any run get turns of their own.
        var order: [String] = []
        var grouped: [String: [ReadItem]] = [:]
        var edited: [String: [String: ThreadValue]] = [:]
        for (item, inherited) in items {
            let common = item.common
            let turn = common.runId ?? "t3-item:" + common.id
            if grouped[turn] == nil { order.append(turn); grouped[turn] = [] }
            if case .checkpoint(let checkpoint) = item {
                if let files = editedFiles(checkpoint) { edited[turn] = files }
                continue
            }
            let provider = common.runId.flatMap { runs[$0]?.providerInstanceId } ?? thread.providerInstanceId
            if let projected = readItem(item, provider: provider, requests: requests, inherited: inherited) {
                grouped[turn]?.append(projected)
            }
        }
        // Runs with no visible item yet (just started) still show as turns. A
        // queued run is not a turn yet (the queue dock lists it), and one
        // removed from the queue before it started never was.
        for run in projection.runs.sorted(by: { $0.ordinal < $1.ordinal }) where grouped[run.id] == nil && started(run) {
            order.append(run.id); grouped[run.id] = []
        }
        let turns = order.map { id -> ReadTurn in
            let run = runs[id]
            return ReadTurn(id: id, items: grouped[id] ?? [], startedAt: run.map { $0.startedAt ?? $0.requestedAt },
                            completedAt: run?.completedAt, status: run.map { turnStatus($0.status) } ?? "completed",
                            editedFiles: edited[id])
        }
        // Owner messages in T3's message table, so a queued message with no
        // item yet still shows; the item with the same ID is the same bubble.
        let messages = projection.messages.filter { $0.role == .user }.map { message in
            // A message whose run has not started has no turn: queued, or
            // removed before it started (which hides it, as Remove does).
            let turn = message.runId.flatMap { (runs[$0].map(started) ?? true) ? $0 : nil }
            // A queued message joins the conversation when its run starts, so
            // it follows the reply it waited behind rather than its queue time.
            let startedAt = turn.flatMap { runs[$0] }.flatMap { $0.userMessageId == message.id ? $0.startedAt : nil }
            return ConversationMessage(clientMessageId: nil, codexTurnId: turn, codexThreadId: turn == nil ? nil : thread.id,
                                originalBodySha256: nil, messageId: message.id, body: message.text,
                                state: runs[message.runId ?? ""].map { messageState($0.status) } ?? "accepted_by_wonder",
                                createdAt: startedAt.map { max($0, message.createdAt) } ?? message.createdAt,
                                attachmentIds: message.attachments.compactMap(attachmentID),
                                source: nil, deliveryError: nil)
        }
        return ConversationSnapshot(conversationId: thread.id, hostEpoch: hostEpoch,
                                    lastSequence: UInt64(max(snapshotSequence, 0)), historyRevision: nil,
                                    messages: messages, assistantMessages: [],
                                    thread: ThreadProjection(threadId: thread.id, nextCursor: historyCursor, hydrated: true, turns: turns),
                                    messageRecords: [])
    }

    public static func conversation(_ snapshot: T3ThreadBoundedSnapshot) -> ConversationSnapshot {
        conversation(snapshot.projection, snapshotSequence: snapshot.snapshotSequence,
                     historyCursor: snapshot.hasMoreHistory ? snapshot.historyCursor : nil)
    }

    /// The thread's agent tasks, as the task dock lists them.
    public static func subagents(_ projection: T3ThreadProjection) -> [ProjectSubagentSummary] {
        let tasks = agentTasks(projection)
        // Background work T3 lists that is not already a task row: commands,
        // monitors and a provider's own background tasks.
        let children = Set(projection.subagents.compactMap(\.childThreadId))
        let natives = Set(projection.subagents.compactMap { $0.nativeTaskRef?.nativeId }.flatMap { [$0, "task:" + $0] })
        let background = T3Workspace.backgroundWork(projection).filter { work in
            guard work.kind == .subagent else { return true }
            if let child = work.childThreadId { return !children.contains(child) }
            return !natives.contains(work.taskId)
        }.map { work in
            let fallback = switch work.kind {
            case .subagent: "Agent task"
            case .command: "Command"
            case .monitor: "Monitor"
            case .backgroundTask: "Background task"
            }
            return ProjectSubagentSummary(
                parentConversationId: projection.thread.id, threadId: work.rowId,
                title: String((work.description ?? work.command ?? fallback).split(separator: "\n").first?.prefix(120) ?? Substring(fallback)),
                agentNickname: nil, agentRole: nil, status: "running", isArchived: false, canAcceptDirectInput: false,
                namedSubagents: false, kind: work.kind == .subagent ? "agent" : work.kind.rawValue, canStop: false,
                runningElsewhere: false, updatedAt: work.item?.common.startedAt, durationSeconds: nil)
            // No Stop of its own: T3 stops a chat's background work all at once (`thread.stop`).
            .holding(work.holdsCompletion)
        }
        return tasks + background
    }

    static func agentTasks(_ projection: T3ThreadProjection) -> [ProjectSubagentSummary] {
        projection.subagents.map { task in
            let started = task.startedAt.flatMap(milliseconds), ended = task.completedAt.flatMap(milliseconds)
            let title = task.title.flatMap { $0.isEmpty ? nil : $0 }
                ?? task.prompt.split(separator: "\n").first.map { String($0.prefix(120)) } ?? "Agent task"
            var summary = ProjectSubagentSummary(
                parentConversationId: projection.thread.id, threadId: task.childThreadId ?? task.id, title: title,
                agentNickname: nil, agentRole: nil, status: subagentStatus(task.status), isArchived: false,
                canAcceptDirectInput: false, namedSubagents: false, kind: "agent", canStop: T3Workspace.canStop(task),
                runningElsewhere: false,
                updatedAt: task.updatedAt,
                durationSeconds: started.flatMap { start in ended.map { Int(max(0, $0 - start) / 1000) } })
            summary.progressSummary = task.progress
            return summary
        }
    }

    /// How full the thread's context window is, as T3 last recorded it for
    /// the provider thread in use (`ProviderThread.contextUsage`): the active
    /// one, else the newest that has a reading. Nil when T3 has none. T3
    /// states the window only when the provider did (`maxTokens`), so there
    /// is no typical-window guess here, and it states no time for the reading.
    public static func contextUsage(_ projection: T3ThreadProjection) -> ContextUsage? {
        let own = projection.providerThreads.filter { $0.appThreadId == nil || $0.appThreadId == projection.thread.id }
        let active = own.first { $0.id == projection.thread.activeProviderThreadId && $0.contextUsage != nil }
        let newest = own.filter { $0.contextUsage != nil }
            .max { (milliseconds($0.updatedAt) ?? 0) < (milliseconds($1.updatedAt) ?? 0) }
        guard let thread = active ?? newest, let usage = thread.contextUsage else { return nil }
        return ContextUsage(usedTokens: usage.usedTokens, windowTokens: usage.maxTokens ?? 0).known
    }

    // MARK: Items

    /// How each T3 turn item type shows. `rendered` types reach a renderer that
    /// already shows that kind of work; `folded` ones are said by something
    /// else (the turn's outcome, its edited files, an approval card); `generic`
    /// ones show the safe "New activity" row until a renderer unit takes them.
    /// A question is the question card while T3 waits for its answers and a
    /// `threadNotice` line with the answers after.
    public enum Coverage: String, Sendable { case rendered, folded, generic }

    public static let itemCoverage: [String: (coverage: Coverage, as: String)] = [
        "user_message": (.rendered, "userMessage"),
        "assistant_message": (.rendered, "agentMessage"),
        "reasoning": (.rendered, "reasoning"),
        "proposed_plan": (.rendered, "plan"),
        "todo_list": (.rendered, "taskChecklist"),
        "file_change": (.rendered, "fileChange"),
        "command_execution": (.rendered, "commandExecution"),
        "file_search": (.rendered, "dynamicToolCall (search action)"),
        "web_search": (.rendered, "webSearch"),
        "dynamic_tool": (.rendered, "dynamicToolCall"),
        "subagent": (.rendered, "collabAgentToolCall"),
        "notification": (.rendered, "taskNotification"),
        "error": (.rendered, "error"),
        "compaction": (.rendered, "contextCompaction"),
        "handoff": (.rendered, "providerSwitch"),
        "approval_request": (.folded, "approval (hidden; the pending request is the approval card)"),
        "checkpoint": (.folded, "the turn's editedFiles"),
        "run_interrupt_request": (.folded, "the turn's Stopped outcome"),
        "run_interrupt_result": (.folded, "the turn's Stopped outcome"),
        "user_input_request": (.rendered, "threadNotice (answers; while pending, the question card)"),
        "system_notice": (.rendered, "threadNotice"),
        "fork": (.rendered, "threadNotice"),
        "thread_created": (.rendered, "threadNotice"),
        "secret_request": (.rendered, "threadNotice"),
        "link_request": (.rendered, "threadNotice"),
        // T3 Code v0.1.12: an agent's report about the app, asked for or filed (Agent feedback, off by default).
        "feedback_request": (.generic, "unknown (\"New activity\" until a renderer takes it)"),
    ]

    /// One turn item as the phone's item, or nil when another part of the
    /// conversation says it (`itemCoverage` `.folded`, except approvals,
    /// which keep their hidden `approval` item like other providers').
    /// `requests` are the thread's runtime requests by ID (a question's
    /// answers live there); `inherited` items came with a fork.
    static func readItem(_ item: T3TurnItem, provider: String, requests: [String: T3RuntimeRequest] = [:],
                         inherited: Bool = false) -> ReadItem? {
        let common = item.common
        let state = itemState(common.status)
        func make(_ type: String, text: String? = nil, state: String = state, _ payload: [String: ThreadValue]? = nil) -> ReadItem {
            ReadItem(id: common.id, type: type, state: state, text: text,
                     createdAt: common.startedAt ?? common.updatedAt, payload: payload)
        }
        let duration = durationMs(common)
        switch item {
        case .userMessage(let message):
            // The message's own ID, so the durable message joins this bubble.
            return ReadItem(id: message.messageId, type: "userMessage", state: state, text: message.text,
                            createdAt: common.startedAt ?? common.updatedAt,
                            payload: message.attachments.isEmpty ? nil
                                : ["attachmentIds": .array(message.attachments.compactMap(attachmentID).map(ThreadValue.string))])
        case .assistantMessage(let message):
            return make("agentMessage", text: message.text, state: message.streaming && state == "started" ? "streaming" : state,
                        ["t3Provider": .string(provider)])
        case .reasoning(let reasoning):
            var payload: [String: ThreadValue]?
            if let start = common.startedAt.flatMap(milliseconds) {
                var timing: [String: ThreadValue] = ["startedAtMs": .number(start), "finished": .bool(common.completedAt != nil),
                                                     "hostEpoch": .string(hostEpoch)]
                if let end = common.completedAt.flatMap(milliseconds) { timing["completedAtMs"] = .number(end) }
                payload = ["thinkingTiming": .object(timing)]
            }
            return make("reasoning", text: reasoning.text, state: reasoning.streaming && state == "started" ? "streaming" : state, payload)
        case .proposedPlan(let plan):
            return make("plan", text: plan.markdown, state: plan.streaming && state == "started" ? "streaming" : state)
        case .todoList(let list):
            let entries = list.steps.map { step -> ThreadValue in
                let status: String = switch step.status {
                case .pending: "pending"
                case .running: "inProgress"
                case .completed: "completed"
                case .unknown: "unknown"
                }
                return .object(["text": .string(step.text), "status": .string(status)])
            }
            let done = list.steps.filter { $0.status == .completed }.count
            // The checklist shows the agent's latest list whether or not its run goes on.
            return make("taskChecklist", text: list.explanation, state: "completed",
                        ["taskChecklist": .object(["entries": .array(entries), "total": .number(Double(list.steps.count)),
                                                   "completed": .number(Double(done))])])
        case .fileChange(let change):
            return make("fileChange", fileChangePayload(change, duration: duration))
        case .commandExecution(let command):
            var payload: [String: ThreadValue] = ["command": .string(command.input)]
            if let output = command.output { payload["output"] = .string(output) }
            if let exit = command.exitCode { payload["exitCode"] = .number(Double(exit)) }
            if command.outputIndicatesFailure == true, command.exitCode == nil { payload["success"] = .bool(false) }
            if let duration { payload["durationMs"] = .number(duration) }
            return make("commandExecution", payload)
        case .fileSearch(let search):
            var payload: [String: ThreadValue] = ["tool": .string("search"),
                                                  "toolAction": .object(["kind": .string("search"),
                                                                         "query": search.pattern.map(ThreadValue.string) ?? .null])]
            if let pattern = search.pattern { payload["arguments"] = .object(["pattern": .string(pattern)]) }
            if let results = search.results {
                let lines = results.map { result in
                    [result.fileName, result.line.map { "line \($0)" }, result.preview].compactMap { $0 }.joined(separator: " · ")
                }
                payload["result"] = .string(lines.joined(separator: "\n"))
            }
            return make("dynamicToolCall", payload)
        case .webSearch(let search):
            var payload: [String: ThreadValue] = [:]
            if let patterns = search.patterns, let first = patterns.first {
                payload["query"] = .string(first)
                if patterns.count > 1 { payload["action"] = .object(["queries": .array(patterns.map(ThreadValue.string))]) }
            }
            if let results = search.results { payload["resultCount"] = .number(Double(results.count)) }
            return make("webSearch", payload)
        case .dynamicTool(let tool):
            var payload: [String: ThreadValue] = ["arguments": threadValue(tool.input)]
            if let name = tool.toolName { payload["tool"] = .string(name) }
            if let output = tool.output { payload["result"] = threadValue(output) }
            // A page published with T3's html_render shows as the page (`ReadRow.publishedPage`).
            if let page = T3HtmlRender.from(toolName: tool.toolName, output: payload["result"]) { payload["htmlRender"] = page.payload }
            return make("dynamicToolCall", payload)
        case .subagent(let task):
            // The agent started a task: the same item a Codex spawn is, so the
            // Worked summary counts it and its row links the task by thread.
            var payload: [String: ThreadValue] = ["tool": .string("spawnAgent"), "arguments": .object(["prompt": .string(task.prompt)])]
            if let child = task.childThreadId {
                payload["agentThreadId"] = .string(child)
                payload["receiverThreadIds"] = .array([.string(child)])
            }
            if let result = task.result { payload["result"] = .string(result) }
            return make("collabAgentToolCall", payload)
        case .notification(let notice):
            let kind: String = switch notice.source {
            case .subagent, .delegatedTask, .backgroundTask: "agent"
            case .monitor: "monitor"
            default: "command"
            }
            return make("taskNotification", text: notice.summary, ["kind": .string(kind)])
        case .error(let error):
            return make("error", text: error.failure.message, state: "failed")
        case .compaction:
            return make("contextCompaction")
        case .handoff(let handoff):
            let to = family(handoff.toProviderInstanceId)
            var payload: [String: ThreadValue] = ["toFamily": .string(to.rawValue)]
            if let from = handoff.fromProviderInstanceIds.last { payload["fromFamily"] = .string(family(from).rawValue) }
            return make("providerSwitch", text: "Switched to " + (handoff.toModel ?? to.title), payload)
        case .approvalRequest:
            return make("approval")
        case .userInputRequest(let request):
            // Waiting: the question card asks it. After: the answers, in the
            // place the agent asked.
            guard let notice = questionNotice(request, request: requests[request.requestId], inherited: inherited) else {
                return make("approval")
            }
            return make(ThreadNotice.itemType, text: notice.title, notice.payload)
        case .systemNotice(let notice):
            // A notice with both (T3 Code v0.1.10's "Server restarted" under a run its restart
            // cancelled) leads with its title and gives the reason under it.
            let text = notice.message.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = notice.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !title.isEmpty, !text.isEmpty, title != text {
                return make(ThreadNotice.itemType, text: title, ThreadNotice.payload(.notice, detail: text))
            }
            return make(ThreadNotice.itemType, text: text.isEmpty ? (title.isEmpty ? "Notice" : title) : text,
                        ThreadNotice.payload(.notice))
        case .fork(let fork):
            // This chat began as a fork of another one, or a fork of it began here.
            let title = fork.title.flatMap { $0.isEmpty ? nil : $0 }
            let text: String = if case .run = fork.source { "Forked from another chat" }
                else { title.map { "Forked into “\($0)”" } ?? "Forked into a new chat" }
            return make(ThreadNotice.itemType, text: text, ThreadNotice.payload(.fork, thread: fork.targetThreadId))
        case .threadCreated(let created):
            let agent = family(created.targetProviderInstanceId).title
            let title = created.title.flatMap { $0.isEmpty ? nil : $0 }
            return make(ThreadNotice.itemType, text: "Started a \(agent) chat" + (title.map { " · " + $0 } ?? ""),
                        ThreadNotice.payload(.chatCreated, thread: created.targetThreadId))
        case .secretRequest(let secret):
            let (outcome, words) = secretOutcome(secret.secretStatus, inherited: inherited)
            let label = secret.label.trimmingCharacters(in: .whitespacesAndNewlines)
            return make(ThreadNotice.itemType, text: (label.isEmpty ? "Secret" : label) + " · " + words,
                        ThreadNotice.payload(.secret, outcome: outcome, detail: secret.reason))
        case .linkRequest(let link):
            let (outcome, text) = linkOutcome(link, inherited: inherited)
            return make(ThreadNotice.itemType, text: text, ThreadNotice.payload(.link, outcome: outcome, detail: link.reason))
        case .checkpoint, .runInterruptRequest, .runInterruptResult:
            return nil
        case .feedbackRequest, .unknown:
            // `itemCoverage` `.generic`: the safe "New activity" row.
            return make("unknown")
        }
    }

    // MARK: Notices

    /// A question's line once T3 no longer waits for it: each question with
    /// the owner's answer (T3's option values shown as their labels), as T3's
    /// own client fills `questionAnswer` from the resolved request. Nil while
    /// the question card asks it.
    static func questionNotice(_ item: T3TurnItemUserInputRequest, request: T3RuntimeRequest?,
                               inherited: Bool) -> (title: String, payload: [String: ThreadValue])? {
        let answers = item.questionAnswer?.answers ?? (request?.status == .resolved ? request?.answers : nil)
        if let answers, !answers.isEmpty {
            let lines = item.questions.compactMap { question -> String? in
                guard let answer = answers[question.id] else { return nil }
                let labels = Dictionary(question.options.map { ($0.value ?? $0.label, $0.label) }, uniquingKeysWith: { first, _ in first })
                func words(_ value: T3JSON) -> String? {
                    switch value {
                    case .string(let text): return labels[text] ?? text
                    case .array(let values): return values.compactMap(words).joined(separator: ", ")
                    case .number(let number): return number.formatted()
                    case .bool(let flag): return flag ? "Yes" : "No"
                    case .null, .object: return nil
                    }
                }
                guard let text = words(answer), !text.isEmpty else { return nil }
                let asked = item.questionAnswer?.questionTextById?[question.id] ?? question.question
                return asked + "\n" + text
            }
            let title = lines.count == 1 ? "Answered a question" : "Answered \(lines.count) questions"
            return (lines.isEmpty ? "Answered" : title,
                    ThreadNotice.payload(.answers, outcome: .done, detail: lines.joined(separator: "\n\n")))
        }
        let waiting = request.map { $0.status == .pending } ?? [.idle, .pending, .running, .waiting].contains(item.status)
        if waiting {
            if inherited {
                return ("Question · Waiting for an answer in the original chat", ThreadNotice.payload(.answers, outcome: .waiting))
            }
            if case .notResumable? = request?.responseCapability {
                return ("Question · Can no longer be answered", ThreadNotice.payload(.answers, outcome: .ended))
            }
            return nil
        }
        return ("Question closed without an answer", ThreadNotice.payload(.answers, outcome: .ended))
    }

    static func secretOutcome(_ status: T3SecretRequestStatus, inherited: Bool) -> (ThreadNotice.Outcome, String) {
        switch status {
        case .pending: inherited ? (.waiting, "Waiting for an answer in the original chat") : (.waiting, "Waiting for you")
        case .saved: (.done, "Saved securely and kept private")
        case .declined: (.declined, "Declined")
        case .cancelled: (.ended, "Request ended")
        case .unknown(let raw): (.ended, raw)
        }
    }

    static func linkOutcome(_ link: T3TurnItemLinkRequest, inherited: Bool) -> (ThreadNotice.Outcome, String) {
        let target = link.url.flatMap { URL(string: $0)?.host() } ?? "another computer"
        switch link.linkStatus {
        case .pending:
            return (.waiting, "Link to " + target + " · "
                    + (inherited ? "Waiting for an answer in the original chat" : "Answer it on your computer"))
        case .linked:
            let access = link.linkedAccess.map { access in
                access == .readOnly ? "Read only" : T3Permissions.title(access.rawValue)
            }
            return (.done, "Linked " + (link.linkedLabel ?? target) + (access.map { " · " + $0 } ?? ""))
        case .declined: return (.declined, "Link to " + target + " declined")
        case .failed: return (.failed, "Couldn’t link: " + (link.failure ?? "the other computer refused"))
        case .cancelled: return (.ended, "Link request ended")
        case .unknown(let raw): return (.ended, "Link request · " + raw)
        }
    }

    // MARK: Helpers

    static func fileChangePayload(_ change: T3TurnItemFileChange, duration: Double?) -> [String: ThreadValue] {
        let details = change.changes ?? []
        let paths = details.isEmpty ? [change.fileName] : details.map(\.path)
        func kind(_ operation: String?) -> String {
            switch operation {
            case "create", "add", "added", "write": "add"
            case "delete", "deleted", "remove": "delete"
            default: "update"
            }
        }
        var diff: [String: ThreadValue] = ["path": .string(change.fileName),
                                           "kind": .string(kind(details.first { $0.path == change.fileName }?.operation
                                                                ?? (change.oldStr == nil && change.newStr != nil ? "create" : nil)))]
        if let text = change.diffStr { diff["diff"] = .string(text) }
        var payload: [String: ThreadValue] = ["paths": .array(paths.map(ThreadValue.string)), "diffs": .array([.object(diff)])]
        if let additions = change.additions { payload["additions"] = .number(Double(additions)) }
        if let deletions = change.deletions { payload["deletions"] = .number(Double(deletions)) }
        if let duration { payload["durationMs"] = .number(duration) }
        return payload
    }

    static func editedFiles(_ checkpoint: T3TurnItemCheckpoint) -> [String: ThreadValue]? {
        guard !checkpoint.files.isEmpty else { return nil }
        let diffs = checkpoint.files.map { file -> ThreadValue in
            .object(["path": .string(file.path), "kind": .string(file.kind),
                     "additions": .number(Double(file.additions)), "deletions": .number(Double(file.deletions))])
        }
        return ["paths": .array(checkpoint.files.map { .string($0.path) }), "diffs": .array(diffs)]
    }

    /// The run reached the provider: not waiting in the queue, and not
    /// removed from it before it started.
    static func started(_ run: T3Run) -> Bool {
        switch run.status {
        case .queued: false
        case .cancelled: run.startedAt != nil
        default: true
        }
    }

    static func turnStatus(_ status: T3RunStatus) -> String {
        switch status {
        case .preparing, .queued, .starting, .running, .waiting: "inProgress"
        case .completed: "completed"
        case .interrupted, .cancelled: "interrupted"
        case .failed: "failed"
        case .rolledBack: "rolledBack"
        case .unknown(let raw): raw
        }
    }

    static func messageState(_ status: T3RunStatus) -> String {
        switch status {
        case .queued, .preparing: "accepted_by_wonder"
        case .starting, .running, .waiting: "dispatched_to_codex"
        case .completed, .rolledBack: "completed"
        case .interrupted, .cancelled: "interrupted"
        case .failed: "failed"
        case .unknown(let raw): raw
        }
    }

    static func itemState(_ status: T3TurnItemStatus) -> String {
        switch status {
        case .idle, .pending, .running: "started"
        case .waiting: "waiting"
        case .completed: "completed"
        case .failed: "failed"
        case .cancelled, .interrupted: "interrupted"
        case .unknown(let raw): raw
        }
    }

    static func subagentStatus(_ status: T3TurnItemStatus) -> String {
        switch status {
        case .idle: "idle"
        case .pending, .waiting: "waiting"
        case .running: "running"
        case .completed: "completed"
        case .failed: "failed"
        case .cancelled, .interrupted: "interrupted"
        case .unknown(let raw): raw
        }
    }

    static func attachmentID(_ attachment: T3ChatAttachment) -> String? {
        switch attachment {
        case .image(let image): image.id
        case .file(let file): file.id
        case .other, .unknown: nil
        }
    }

    static func durationMs(_ common: T3TurnItemCommon) -> Double? {
        guard let start = common.startedAt.flatMap(milliseconds), let end = common.completedAt.flatMap(milliseconds),
              end >= start else { return nil }
        return end - start
    }

    public static func milliseconds(_ iso: String) -> Double? {
        ReadTimestamp.seconds(iso).map { ($0 * 1000).rounded() }
    }

    static func lastPathComponent(_ path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? path
    }

    static func threadValue(_ json: T3JSON) -> ThreadValue {
        switch json {
        case .null: .null
        case .bool(let value): .bool(value)
        case .number(let value): .number(value)
        case .string(let value): .string(value)
        case .array(let values): .array(values.map(threadValue))
        case .object(let fields): .object(fields.mapValues(threadValue))
        }
    }
}

/// The fields every turn item has, whatever its type.
struct T3TurnItemCommon: Sendable {
    let id: String
    let ordinal: Int
    let runId: String?
    let status: T3TurnItemStatus
    let startedAt: String?
    let completedAt: String?
    let updatedAt: String
}

extension T3TurnItem {
    /// The run the item belongs to; nil for an item outside any run.
    public var runId: String? { common.runId }

    var common: T3TurnItemCommon {
        func c(_ id: String, _ ordinal: Int, _ runId: String?, _ status: T3TurnItemStatus,
               _ startedAt: String?, _ completedAt: String?, _ updatedAt: String) -> T3TurnItemCommon {
            T3TurnItemCommon(id: id, ordinal: ordinal, runId: runId, status: status,
                             startedAt: startedAt, completedAt: completedAt, updatedAt: updatedAt)
        }
        switch self {
        case .notification(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .userMessage(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .assistantMessage(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .reasoning(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .proposedPlan(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .todoList(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .userInputRequest(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .fileChange(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .commandExecution(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .fileSearch(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .webSearch(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .approvalRequest(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .checkpoint(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .runInterruptRequest(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .runInterruptResult(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .systemNotice(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .error(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .compaction(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .handoff(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .fork(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .threadCreated(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .secretRequest(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .linkRequest(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .subagent(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .dynamicTool(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .feedbackRequest(let v): return c(v.id, v.ordinal, v.runId, v.status, v.startedAt, v.completedAt, v.updatedAt)
        case .unknown(let type, let json):
            guard case .object(let fields) = json else {
                return c("t3-unknown:" + (type ?? "item"), 0, nil, .unknown("unknown"), nil, nil, "")
            }
            func string(_ key: String) -> String? { if case .string(let value) = fields[key] { return value }; return nil }
            var ordinal = 0
            if case .number(let value) = fields["ordinal"], value.isFinite, abs(value) < 1e15 { ordinal = Int(value) }
            return c(string("id") ?? "t3-unknown:" + (type ?? "item"), ordinal, string("runId"),
                     string("status").map { T3TurnItemStatus(rawValue: $0) } ?? .unknown("unknown"),
                     string("startedAt"), string("completedAt"), string("updatedAt") ?? "")
        }
    }
}

private extension ProjectSubagentSummary {
    func holding(_ holds: Bool) -> Self {
        var copy = self
        copy.holdsCompletion = holds
        return copy
    }
}

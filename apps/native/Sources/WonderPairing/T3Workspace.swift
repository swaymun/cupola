import Foundation

/// What a chat's workspace helpers read from T3 on a computer that serves T3:
/// the Git pill (`vcs.refreshStatus`), Pull requests (the pull requests T3
/// keeps on the thread's shell row), and the agent task dock's Stop and
/// transcript (T3's `subagents` and `subagent.stop`). Pure functions of T3's
/// records, as `T3Projection` is.
public enum T3Workspace {
    // MARK: Git

    /// `vcs.refreshStatus`'s payload: the folder Git is read in.
    public struct StatusInput: Encodable, Sendable {
        public let cwd: String
        public init(cwd: String) { self.cwd = cwd }
    }

    public static let statusTag = "vcs.refreshStatus"

    /// T3's `VcsStatusResult` (packages/contracts/src/git.ts at t3code@24e77473),
    /// the fields the Git pill shows. Unknown fields are ignored.
    public struct Status: Decodable, Equatable, Sendable {
        public struct WorkingTree: Decodable, Equatable, Sendable {
            public struct File: Decodable, Equatable, Sendable {
                public var path: String
                public var insertions: Int
                public var deletions: Int
            }
            public var files: [File]
            public var insertions: Int
            public var deletions: Int
        }
        public struct BranchChanges: Decodable, Equatable, Sendable {
            public var baseRef: String?
            public var insertions: Int
            public var deletions: Int
        }
        public var isRepo: Bool
        public var hasPrimaryRemote: Bool
        public var isDefaultRef: Bool
        public var refName: String?
        public var hasWorkingTreeChanges: Bool
        public var workingTree: WorkingTree
        public var branchChanges: BranchChanges?
        public var hasUpstream: Bool
        public var aheadCount: Int
        public var behindCount: Int
    }

    /// The Git pill's summary. T3 names no detached HEAD: a repository with no
    /// branch name is one. Branch changes have no file count in T3's answer.
    public static func gitSummary(_ status: Status, worktree: Bool) -> WorkspaceGitSummary {
        guard status.isRepo else { return WorkspaceGitSummary(repository: false, branch: nil) }
        let uncommitted = WorkspaceGitSummary.Totals(files: status.workingTree.files.count,
                                                     additions: status.workingTree.insertions,
                                                     deletions: status.workingTree.deletions)
        let branch = status.branchChanges.map {
            WorkspaceGitSummary.Totals(files: 0, additions: $0.insertions, deletions: $0.deletions)
        }
        return WorkspaceGitSummary(
            repository: true, branch: status.refName, detached: status.refName == nil, worktree: worktree,
            baseRef: status.branchChanges?.baseRef,
            ahead: status.hasUpstream ? status.aheadCount : nil, behind: status.hasUpstream ? status.behindCount : nil,
            uncommitted: uncommitted, branchChanges: branch)
    }

    // MARK: Pull requests

    /// The thread's pull requests as T3 linked and last synced them, newest
    /// first. Only github.com pull requests are listed, as the Mac's list is.
    /// A link T3 has not synced yet has no title or state; it is listed by
    /// number with its state unknown.
    public static func pullRequests(_ thread: T3ThreadShell) -> ThreadPullRequests {
        var links = thread.pullRequests ?? []
        // The branch's and the linked pull request count even before T3 synced them onto the list.
        for extra in [thread.linkedPullRequest, thread.branchPullRequest].compactMap({ $0 })
        where !links.contains(where: { $0.repository == extra.repository && $0.number == extra.number }) {
            links.append(T3ThreadPullRequestLink(host: "github.com", linkedAt: thread.updatedAt, number: extra.number,
                                                 repository: extra.repository, source: .manual, url: extra.url))
        }
        let items: [(ThreadPullRequests.PullRequest, String)] = links.compactMap { link in
            guard let url = URL(string: link.url), url.scheme == "https", url.host == "github.com",
                  url.path.contains("/pull/") else { return nil }
            let snapshot = link.snapshot
            var state: ThreadPullRequests.PullRequest.State = .unknown
            switch snapshot?.state {
            case .open: state = snapshot?.isDraft == true ? .draft : .open
            case .merged: state = .merged
            case .closed: state = .closed
            case .unknown, nil: state = .unknown
            }
            let checks: ThreadPullRequests.PullRequest.Checks.State
            switch snapshot?.checksState {
            case .passing: checks = .passing
            case .failing: checks = .failing
            case .pending: checks = .pending
            case .unknown: checks = .unknown
            case nil: checks = snapshot == nil ? .unknown : .none
            }
            let review: String? = switch snapshot?.reviewDecision {
            case .approved: "APPROVED"
            case .changesRequested: "CHANGES_REQUESTED"
            case .reviewRequired: "REVIEW_REQUIRED"
            default: nil
            }
            let mergeable: String? = switch snapshot?.mergeability {
            case .mergeable: "MERGEABLE"
            case .conflicting: "CONFLICTING"
            case .unknownValue: "UNKNOWN"
            default: nil
            }
            let details = snapshot.map {
                PullRequestDetails(reviewDecision: review, mergeable: mergeable, changedFiles: $0.changedFiles)
            }
            let pull = ThreadPullRequests.PullRequest(
                number: link.number, repository: link.repository,
                title: snapshot?.title ?? "Pull request #\(link.number)", state: state,
                checks: .init(state: checks), url: url, details: details,
                updatedAt: snapshot?.updatedAt ?? snapshot?.syncedAt, headRef: snapshot?.headBranch,
                baseRef: snapshot?.baseBranch, additions: snapshot?.additions, deletions: snapshot?.deletions,
                author: snapshot?.author?.login)
            return (pull, snapshot?.updatedAt ?? link.linkedAt)
        }
        let newest = items.sorted { $0.1 == $1.1 ? $0.0.number > $1.0.number : $0.1 > $1.1 }.map(\.0)
        var branch: ThreadPullRequests.Branch?
        if let name = thread.branch, let opened = thread.branchPullRequest, let url = URL(string: opened.url) {
            branch = .init(name: name, pushed: true, pullRequest: .init(number: opened.number, url: url))
        }
        return ThreadPullRequests(available: true, pullRequests: newest, total: newest.count, complete: true, branch: branch)
    }

    // MARK: Agent tasks

    /// The task a dock row stands for (`T3Projection.subagents` names a row by
    /// its child thread, else by the task).
    public static func task(_ projection: T3ThreadProjection, row threadId: String) -> T3Subagent? {
        projection.subagents.first { ($0.childThreadId ?? $0.id) == threadId }
    }

    /// T3 stops a task that belongs to a run and has not ended
    /// (apps/server/src/orchestration-v2/Orchestrator.ts, `subagent.stop`).
    public static func canStop(_ task: T3Subagent) -> Bool {
        guard task.runId != nil else { return false }
        switch task.status {
        case .pending, .running, .waiting: return true
        default: return false
        }
    }

    /// `subagent.stop`, as T3's own clients send it
    /// (packages/client-runtime/src/operations/commands.ts at t3code@24e77473).
    public static func stop(_ task: T3Subagent, parentThreadId: String, commandId: String) -> T3Command? {
        guard let run = task.runId, canStop(task) else { return nil }
        return .subagentStop(T3CommandSubagentStop(commandId: commandId, runId: run, subagentId: task.id,
                                                   threadId: parentThreadId, type: "subagent.stop"))
    }

    /// A task with no thread of its own (a provider's native task): its brief
    /// and its result, or its progress while it runs, as a two-line transcript.
    public static func transcript(_ task: T3Subagent, parent: T3ThreadProjection) -> ConversationSnapshot {
        let id = task.childThreadId ?? task.id, at = task.startedAt ?? task.updatedAt
        var items: [T3TurnItem] = []
        if !task.prompt.isEmpty {
            items.append(.userMessage(T3TurnItemUserMessage(
                attachments: [], createdBy: .agent, creationSource: .provider, id: "item:\(id):brief", inputIntent: .turnStart,
                messageId: "message:\(id):brief", ordinal: 1, runId: task.runId, startedAt: at, status: .completed,
                text: task.prompt, threadId: id, type: "user_message", updatedAt: at)))
        }
        let running = canStop(task)
        if let words = task.result ?? task.progress, !words.isEmpty {
            items.append(.assistantMessage(T3TurnItemAssistantMessage(
                completedAt: task.completedAt, id: "item:\(id):result", messageId: "message:\(id):result", ordinal: 2,
                runId: task.runId, startedAt: at, status: running ? .running : .completed, streaming: false, text: words,
                threadId: id, type: "assistant_message", updatedAt: task.updatedAt)))
        }
        var thread = parent.thread
        thread.id = id
        thread.title = task.title ?? thread.title
        let projection = T3ThreadProjection(
            attempts: [], checkpointScopes: [], checkpoints: [], contextHandoffs: [], contextTransfers: [], messages: [],
            nodes: [], plans: [], providerSessions: [], providerThreads: [], providerTurns: [], runs: [],
            runtimeRequests: [], subagents: [], thread: thread, turnItems: items, updatedAt: task.updatedAt,
            visibleTurnItems: [])
        return T3Projection.conversation(projection)
    }

    // MARK: Background work

    /// Work the agent left running after a run ended: a command, a monitor,
    /// a provider's own background task, or an agent task.
    public struct BackgroundWork: Equatable, Sendable {
        public enum Kind: String, Sendable { case subagent, command, monitor, backgroundTask }
        public var taskId: String
        public var kind: Kind
        public var description: String?
        public var command: String?
        public var childThreadId: String?
        /// The turn item that started it, when the thread holds it.
        public var item: T3TurnItem?
        /// The agent waits for it before its run counts as done (T3's
        /// `backgroundWorkHoldsCompletion`): agent tasks and a provider's own
        /// background tasks always, a command or monitor only when the agent
        /// marked it awaited. A dev server the agent left running does not.
        public var holdsCompletion = true
        /// The dock row's ID.
        public var rowId: String { BackgroundWork.rowPrefix + taskId }
        public static let rowPrefix = "background:"
    }

    /// The thread's pending background work, as T3's clients derive it for the
    /// open chat (apps/web ChatView.logic.ts `deriveThreadPendingBackgroundTasks`
    /// over packages/shared `derivePendingBackgroundWork`, T3 Code v0.1.11): the
    /// active provider thread's roster, then turn items still active outside a
    /// live run. A live run's own items are its foreground work. Listed only
    /// once the latest run that is not live has settled. Pull request watches
    /// are left to the chat's Pull requests tool.
    public static func backgroundWork(_ projection: T3ThreadProjection) -> [BackgroundWork] {
        let live = Set(projection.runs.filter { [.queued, .preparing, .starting, .running].contains($0.status) }.map(\.id))
        let rolledBack = Set(projection.runs.filter { $0.status == .rolledBack }.map(\.id))
        let settled = projection.runs.filter { !live.contains($0.id) && $0.status != .rolledBack }
            .max { $0.ordinal < $1.ordinal }
        guard let settled, [.cancelled, .completed, .failed, .interrupted, .waiting].contains(settled.status) else { return [] }
        var foreground = Set<String>(), byNative: [String: T3TurnItem] = [:], byItem: [String: T3TurnItem] = [:]
        var pending: [(id: String, item: T3TurnItem)] = []
        for item in projection.turnItems {
            let common = item.common, native = item.backgroundNativeId
            byItem[common.id] = item
            if let native { byNative[native] = item }
            if let run = common.runId, live.contains(run) {
                if let native { foreground.insert(native) }
                continue
            }
            guard item.startsBackgroundWork, [.pending, .running, .waiting].contains(common.status),
                  common.runId.map({ !rolledBack.contains($0) }) ?? true else { continue }
            pending.append((native ?? common.id, item))
        }
        // `claimed`: items a roster entry names (`itemId`, `nativeItemId`), so one
        // piece of work is not listed again under its item's own ID.
        var seen = Set<String>(), children = Set<String>(), claimed = Set<String>(), work: [BackgroundWork] = []
        func add(_ entry: BackgroundWork) {
            guard !entry.taskId.isEmpty, seen.insert(entry.taskId).inserted else { return }
            if let item = entry.item?.common.id, !claimed.insert(item).inserted { return }
            if entry.kind == .subagent, let child = entry.childThreadId, !children.insert(child).inserted { return }
            work.append(entry)
        }
        let active = projection.thread.activeProviderThreadId
        for thread in projection.providerThreads where active == nil || thread.id == active {
            for task in thread.pendingBackgroundTasks ?? [] {
                guard var entry = task.backgroundWork, !foreground.contains(entry.taskId) else { continue }
                entry.item = task.itemId.flatMap { byItem[$0] } ?? task.nativeItemId.flatMap { byNative[$0] } ?? byNative[entry.taskId]
                add(entry)
            }
        }
        for (id, item) in pending {
            var description = item.backgroundTitle
            var kind = BackgroundWork.Kind.backgroundTask, child: String?, command: String?
            switch item {
            case .subagent(let task):
                kind = .subagent; child = task.childThreadId
                description = description ?? clean(task.prompt)
            case .commandExecution(let run):
                kind = run.monitor == true ? .monitor : .command
                command = clean(run.input)
                description = description ?? command
            case .dynamicTool(let tool): description = description ?? clean(tool.toolName)
            default: break
            }
            // A turn item carries no `awaited`: T3 holds for it by kind alone.
            add(BackgroundWork(taskId: id, kind: kind, description: description, command: command, childThreadId: child,
                               item: item, holdsCompletion: kind == .subagent || kind == .backgroundTask))
        }
        return work
    }

    /// Whether any of `tasks` holds the thread's completion: T3 then reads
    /// the thread as Waiting; otherwise (a dev server left running) it
    /// shows the run's own outcome (packages/shared
    /// `backgroundWorkHoldsCompletion`, T3 Code v0.1.11).
    public static func holdsCompletion(_ tasks: [T3PendingBackgroundTask]) -> Bool {
        tasks.contains { $0.backgroundWork?.holdsCompletion ?? true }
    }

    /// `thread.stop`: T3's one Stop for a chat's background work. With no
    /// run live it ends every command, monitor and agent task the chat left
    /// running (`stopDelegatedTasks` defaults on), as T3's own clients send
    /// it when the host offers it (`environment.capabilities.threadStop`,
    /// packages/client-runtime `interruptThreadTurn`).
    public static func stopBackgroundWork(threadId: String, commandId: String) -> T3Command {
        .threadStop(T3CommandThreadStop(commandId: commandId, threadId: threadId, type: "thread.stop"))
    }

    /// The background work a dock row stands for.
    public static func backgroundWork(_ projection: T3ThreadProjection, row: String) -> BackgroundWork? {
        guard row.hasPrefix(BackgroundWork.rowPrefix) else { return nil }
        return backgroundWork(projection).first { $0.rowId == row }
    }

    /// What a background command's row opens to: the command, then its output
    /// so far when the thread holds its item. Plain text, since the chat's own
    /// command rows fold into a "Worked" summary that would hide the one thing
    /// this page is for.
    public static func transcript(_ work: BackgroundWork, parent: T3ThreadProjection) -> ConversationSnapshot {
        var command = work.command, output: String?
        if case .commandExecution(let run) = work.item {
            command = command ?? clean(run.input)
            output = clean(run.output)
        }
        func block(_ text: String) -> String { "```\n\(text)\n```" }
        var parts: [String] = []
        if let command { parts.append(block(command)) } else if let words = work.description { parts.append(words) }
        if let output { parts.append("Output so far:\n\n" + block(output)) }
        var items: [T3TurnItem] = []
        if !parts.isEmpty {
            let at = work.item?.common.startedAt ?? parent.updatedAt
            items = [.assistantMessage(T3TurnItemAssistantMessage(
                id: "item:\(work.rowId)", messageId: "message:\(work.rowId)", ordinal: 1, runId: nil, startedAt: at,
                status: .running, streaming: false, text: parts.joined(separator: "\n\n"),
                threadId: work.rowId, type: "assistant_message", updatedAt: at))]
        }
        var thread = parent.thread
        thread.id = work.rowId
        let projection = T3ThreadProjection(
            attempts: [], checkpointScopes: [], checkpoints: [], contextHandoffs: [], contextTransfers: [], messages: [],
            nodes: [], plans: [], providerSessions: [], providerThreads: [], providerTurns: [], runs: [],
            runtimeRequests: [], subagents: [], thread: thread, turnItems: items, updatedAt: parent.updatedAt,
            visibleTurnItems: [])
        return T3Projection.conversation(projection)
    }

    static func clean(_ text: String?) -> String? {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        return text
    }
}

extension T3TurnItem {
    /// T3 derives background work from these item types (`BACKGROUND_TURN_ITEM_TYPES`);
    /// a persistent dynamic tool is a standing tool, not work.
    var startsBackgroundWork: Bool {
        switch self {
        case .commandExecution, .subagent: return true
        case .dynamicTool(let tool):
            if case .object(let input) = tool.input, case .bool(true) = input["persistent"] { return false }
            return true
        default: return false
        }
    }

    var backgroundNativeId: String? {
        let id: String? = switch self {
        case .commandExecution(let v): v.nativeItemRef?.nativeId
        case .subagent(let v): v.nativeItemRef?.nativeId
        case .dynamicTool(let v): v.nativeItemRef?.nativeId
        default: nil
        }
        return id.flatMap { $0.isEmpty ? nil : $0 }
    }

    var backgroundTitle: String? {
        switch self {
        case .commandExecution(let v): T3Workspace.clean(v.title)
        case .subagent(let v): T3Workspace.clean(v.title)
        case .dynamicTool(let v): T3Workspace.clean(v.title)
        default: nil
        }
    }
}

extension T3PendingBackgroundTask {
    var itemId: String? {
        switch self {
        case .subagent(let v): v.itemId
        case .command(let v): v.itemId
        case .monitor(let v): v.itemId
        case .backgroundTask(let v): v.itemId
        case .unknown: nil
        }
    }

    var nativeItemId: String? {
        switch self {
        case .subagent(let v): v.nativeItemId
        case .command(let v): v.nativeItemId
        case .monitor(let v): v.nativeItemId
        case .backgroundTask(let v): v.nativeItemId
        case .unknown: nil
        }
    }

    /// The roster entry; a kind this build does not know is a background
    /// task, as T3's own fallback reads it.
    var backgroundWork: T3Workspace.BackgroundWork? {
        typealias Work = T3Workspace.BackgroundWork
        switch self {
        case .subagent(let v):
            return Work(taskId: v.taskId, kind: .subagent, description: T3Workspace.clean(v.description),
                        command: T3Workspace.clean(v.command), childThreadId: v.childThreadId)
        case .command(let v):
            return Work(taskId: v.taskId, kind: .command, description: T3Workspace.clean(v.description),
                        command: T3Workspace.clean(v.command), holdsCompletion: v.awaited == true)
        case .monitor(let v):
            return Work(taskId: v.taskId, kind: .monitor, description: T3Workspace.clean(v.description),
                        command: T3Workspace.clean(v.command), holdsCompletion: v.awaited == true)
        case .backgroundTask(let v):
            return Work(taskId: v.taskId, kind: .backgroundTask, description: T3Workspace.clean(v.description),
                        command: T3Workspace.clean(v.command))
        case .unknown(_, let json):
            guard case .object(let fields) = json, case .string(let id) = fields["taskId"] else { return nil }
            var description: String?
            if case .string(let text) = fields["description"] { description = T3Workspace.clean(text) }
            return Work(taskId: id, kind: .backgroundTask, description: description)
        }
    }
}

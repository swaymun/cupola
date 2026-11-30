import Foundation

/// The phone's thread and Project actions on T3's own commands and RPCs, built
/// as T3's clients build them (`packages/client-runtime/src/operations/commands.ts`
/// and `packages/contracts/src/{project,filesystem,threadSearch}.ts` at
/// t3code@24e77473): rename, pin, unread, archive, delete, switch agent, fork and Edit
/// from here (`checkpoint.rollback`) on `orchestration.dispatchCommand`; add, rename
/// and remove Projects on `projects.mutate`; folders on `filesystem.browse`;
/// message search on `orchestration.searchThreads`.
///
/// Pure functions of their inputs: the app sends what they return.
public enum T3ThreadActions {
    /// The archived chats (`OrchestrationV2ArchivedShellSnapshot`); its input is `{}`.
    public static let archiveTag = "orchestration.getArchivedShellSnapshot"
    // MARK: Thread commands

    /// One change the sidebar or a chat's menu makes to a thread.
    public enum Change: Equatable, Sendable {
        case title(String)
        case pinned(Bool)
        case unread(Bool)
        case archived(Bool)
        /// T3's Settled shelf: `thread.settle`, and `thread.unsettle` as the
        /// owner's own choice (`reason: "user"`), which T3's auto-settle then leaves alone.
        case settled(Bool)
        /// T3's snooze: off the list until this time (ISO 8601), `thread.snooze`;
        /// nil wakes it now as the owner's own choice, `thread.unsnooze`.
        case snoozed(until: String?)
        /// The next message's model on the chat's own provider instance
        /// (T3's `thread.model-selection.set`; another provider is `provider.switch`),
        /// with its effort and speed as that model's own options.
        case model(instanceId: String, model: String, options: [T3JSON] = [])
    }

    /// The command for `change`. `visitedAt` (ISO 8601) is when a chat
    /// marked read was read; `commandId` names the command (a retry of the
    /// same change reuses it).
    public static func command(_ change: Change, threadId: String, commandId: String, visitedAt: String) -> T3Command {
        switch change {
        case .title(let title):
            return .threadMetadataUpdate(T3CommandThreadMetadataUpdate(
                commandId: commandId, threadId: threadId, title: title, type: "thread.metadata.update"))
        case .pinned(true):
            return .threadPin(T3CommandThreadPin(commandId: commandId, threadId: threadId, type: "thread.pin"))
        case .pinned(false):
            return .threadUnpin(T3CommandThreadUnpin(commandId: commandId, threadId: threadId, type: "thread.unpin"))
        case .unread(true):
            return .threadMarkUnread(T3CommandThreadMarkUnread(commandId: commandId, threadId: threadId, type: "thread.mark-unread"))
        case .unread(false):
            return .threadVisit(T3CommandThreadVisit(commandId: commandId, opened: false, threadId: threadId,
                                                     type: "thread.visit", visitedAt: visitedAt))
        case .archived(true):
            return .threadArchive(T3CommandThreadArchive(commandId: commandId, threadId: threadId, type: "thread.archive"))
        case .archived(false):
            return .threadUnarchive(T3CommandThreadUnarchive(commandId: commandId, threadId: threadId, type: "thread.unarchive"))
        case .settled(true):
            return .threadSettle(T3CommandThreadSettle(commandId: commandId, threadId: threadId, type: "thread.settle"))
        case .settled(false):
            return .threadUnsettle(T3CommandThreadUnsettle(commandId: commandId, reason: "user", threadId: threadId, type: "thread.unsettle"))
        case .snoozed(let until?):
            return .threadSnooze(T3CommandThreadSnooze(commandId: commandId, snoozedUntil: until, threadId: threadId, type: "thread.snooze"))
        case .snoozed(nil):
            return .threadUnsnooze(T3CommandThreadUnsnooze(commandId: commandId, reason: "user", threadId: threadId, type: "thread.unsnooze"))
        case .model(let instanceId, let model, let options):
            return .threadModelSelectionSet(T3CommandThreadModelSelectionSet(
                commandId: commandId, modelSelection: T3ModelSelection(instanceId: .string(instanceId), model: .string(model),
                                                                       options: options.isEmpty ? nil : .array(options)),
                threadId: threadId, type: "thread.model-selection.set"))
        }
    }

    /// The changes in a sidebar or composer PATCH body (`title`, `isPinned`,
    /// `hasUnread`, `isArchived`, `isSettled`, `snoozedUntil` (a time, or null to wake), then the model on the chat's provider
    /// `instanceId`), in that order. Other keys have no T3 command. T3 keeps a
    /// chat's model, effort and speed as one selection, so a body that changes
    /// any of `model`, `effort` and `serviceTier` sends all three: the body's
    /// where it names them, else the chat's `current` ones. `models` are the
    /// provider's, for the options T3 reads the effort and speed as.
    public static func changes(_ fields: [String: Any], instanceId: String? = nil, current: T3DefaultModel? = nil,
                               models: [T3ProviderSettingsModel] = []) -> [Change] {
        var changes: [Change] = []
        if let title = fields["title"] as? String { changes.append(.title(title)) }
        if let pinned = fields["isPinned"] as? Bool { changes.append(.pinned(pinned)) }
        if let unread = fields["hasUnread"] as? Bool { changes.append(.unread(unread)) }
        if let archived = fields["isArchived"] as? Bool { changes.append(.archived(archived)) }
        if let settled = fields["isSettled"] as? Bool { changes.append(.settled(settled)) }
        if let until = fields["snoozedUntil"] { changes.append(.snoozed(until: until as? String)) }
        let touches = ["model", "effort", "serviceTier"].contains { fields[$0] != nil }
        if touches, let instanceId, let model = (fields["model"] as? String ?? current?.model), !model.isEmpty {
            // A key the body names with no value (JSON null) clears it; an absent key keeps the chat's.
            let effort = fields["effort"] != nil ? fields["effort"] as? String : current?.effort
            let speed = fields["serviceTier"] != nil ? fields["serviceTier"] as? String : current?.speed
            let options = models.first { $0.id == model }?.options(effort: effort, speed: speed) ?? []
            changes.append(.model(instanceId: instanceId, model: model, options: options))
        }
        return changes
    }

    /// `provider.switch`: the chat moves to another agent's provider instance,
    /// starting on `model` there; T3 hands the history over. A model of the
    /// chat's own agent is `Change.model` instead.
    public static func switchProvider(threadId: String, instanceId: String, model: String, commandId: String) -> T3Command {
        .providerSwitch(T3CommandProviderSwitch(
            commandId: commandId, modelSelection: T3ModelSelection(instanceId: .string(instanceId), model: .string(model)),
            threadId: threadId, type: "provider.switch"))
    }

    /// `thread.delete`: T3 removes the thread and its history.
    public static func delete(threadId: String, commandId: String) -> T3Command {
        .threadDelete(T3CommandThreadDelete(commandId: commandId, threadId: threadId, type: "thread.delete"))
    }

    /// `thread.fork` into `targetThreadId` (the phone names it, so a lost answer
    /// retried with the same IDs makes one fork): through `runId` when given,
    /// else the source's latest finished state.
    public static func fork(sourceThreadId: String, targetThreadId: String, runId: String?, commandId: String) -> T3Command {
        let point: T3ThreadForkSourcePoint = runId.map { .run(.init(runId: $0, type: "run")) }
            ?? .latestStable(.init(type: "latest_stable"))
        return .threadFork(T3CommandThreadFork(commandId: commandId, createdBy: .user, creationSource: .mobile,
                                               sourcePoint: point, sourceThreadId: sourceThreadId,
                                               targetThreadId: targetThreadId, type: "thread.fork"))
    }

    /// Why Edit from here can't be sent for a run.
    public enum RollbackFailure: Error, Equatable, Sendable {
        /// The run is not in the thread's history.
        case unknownRun
        /// T3 kept no restorable checkpoint from before the run.
        case noCheckpoint
    }

    /// Edit from here on the owner's message that opened `runId`: T3 rolls the
    /// thread back to the checkpoint taken before that run, the one after the
    /// run before it (or the thread's first, before any run), as
    /// `revertThreadCheckpoint` picks it from a run count. Files stay as they
    /// are unless `restoreFiles`.
    public static func rollback(_ projection: T3ThreadProjection, beforeRunId runId: String, restoreFiles: Bool,
                                commandId: String) throws(RollbackFailure) -> T3Command {
        guard let run = projection.runs.first(where: { $0.id == runId }) else { throw .unknownRun }
        let kept = run.ordinal - 1
        let checkpoint = projection.checkpoints.last { candidate in
            kept == 0 ? candidate.ordinalWithinScope == 0 && candidate.appRunOrdinal == nil : candidate.appRunOrdinal == kept
        }
        guard let checkpoint, checkpoint.status == .ready else { throw .noCheckpoint }
        return .checkpointRollback(T3CommandCheckpointRollback(
            checkpointId: checkpoint.id, commandId: commandId, restoreFiles: restoreFiles,
            scopeId: checkpoint.scopeId, threadId: projection.thread.id, type: "checkpoint.rollback"))
    }

    /// How many turns Edit from here removes: `runId`'s and every later one.
    public static func removedTurns(_ projection: T3ThreadProjection, from runId: String) -> Int {
        guard let run = projection.runs.first(where: { $0.id == runId }) else { return 0 }
        return projection.runs.filter { $0.ordinal >= run.ordinal }.count
    }
}

// MARK: Projects

/// `projects.mutate`'s payload (`ProjectMutation`): create, update or delete one Project.
public enum T3ProjectMutation: Encodable, Equatable, Sendable {
    public static let tag = "projects.mutate"

    /// A Project on `workspaceRoot`. `createFolder` makes the folder when it is missing.
    case create(commandId: String, projectId: String, title: String, workspaceRoot: String, createFolder: Bool)
    /// The fields that are set change: name, folder, pinned, and archived
    /// (hidden from the sidebar; its threads and folder stay).
    case update(commandId: String, projectId: String, title: String?, workspaceRoot: String?, pinned: Bool? = nil, archived: Bool? = nil)
    /// Removes the Project with its threads (`force`); its folder stays on the computer.
    case delete(commandId: String, projectId: String)

    private enum Keys: String, CodingKey {
        case type, commandId, projectId, title, workspaceRoot, createWorkspaceRootIfMissing, force, pinned, archived
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        switch self {
        case .create(let commandId, let projectId, let title, let workspaceRoot, let createFolder):
            try container.encode("project.create", forKey: .type)
            try container.encode(commandId, forKey: .commandId)
            try container.encode(projectId, forKey: .projectId)
            try container.encode(title, forKey: .title)
            try container.encode(workspaceRoot, forKey: .workspaceRoot)
            if createFolder { try container.encode(true, forKey: .createWorkspaceRootIfMissing) }
        case .update(let commandId, let projectId, let title, let workspaceRoot, let pinned, let archived):
            try container.encode("project.update", forKey: .type)
            try container.encode(commandId, forKey: .commandId)
            try container.encode(projectId, forKey: .projectId)
            try container.encodeIfPresent(title, forKey: .title)
            try container.encodeIfPresent(workspaceRoot, forKey: .workspaceRoot)
            try container.encodeIfPresent(pinned, forKey: .pinned)
            try container.encodeIfPresent(archived, forKey: .archived)
        case .delete(let commandId, let projectId):
            try container.encode("project.delete", forKey: .type)
            try container.encode(commandId, forKey: .commandId)
            try container.encode(projectId, forKey: .projectId)
            try container.encode(true, forKey: .force)
        }
    }

    /// The Project T3 answers with: the fields the phone reads.
    public struct Result: Decodable, Equatable, Sendable {
        public let id: String
        public let title: String
        public let workspaceRoot: String
        public let createdAt: String
        public let updatedAt: String
        public let pinnedAt: String?
        public let archivedAt: String?

        /// The answer as a chat-list row, for `T3ChatStore.adopt(created:)`.
        public var shell: T3ProjectShell {
            T3ProjectShell(archivedAt: archivedAt, createdAt: createdAt, id: id, pinnedAt: pinnedAt, scripts: [],
                           title: title, updatedAt: updatedAt, workspaceRoot: workspaceRoot)
        }

        /// The Project's sidebar row; an existing row keeps what T3 did not answer (its last agent and use).
        public func summary(keeping current: ProjectSummary?) -> ProjectSummary {
            let row = T3Projection.project(shell)
            guard let current else { return row }
            return ProjectSummary(id: row.id, name: row.name, isIncluded: row.isIncluded, isPinned: row.isPinned,
                                  rootsRevision: row.rootsRevision, folders: row.folders, lastFamily: current.lastFamily,
                                  lastUsedAt: current.lastUsedAt, createdAt: row.createdAt,
                                  lastModels: current.lastModels)
        }
    }

    /// A Project ID for a create, stable for its request so a retry names the same Project.
    public static func projectId(requestId: String) -> String { "project:cupola:" + requestId }
}

/// `filesystem.browse`: the folders in one folder of the computer, by name.
public enum T3FolderBrowse {
    public static let tag = "filesystem.browse"

    public struct Input: Encodable, Equatable, Sendable {
        public let partialPath: String
        public init(folder: String?) {
            // A trailing separator lists the folder itself; "~" is the home folder.
            guard let folder, !folder.isEmpty else { partialPath = "~/"; return }
            partialPath = folder.hasSuffix("/") ? folder : folder + "/"
        }
    }

    public struct Result: Decodable, Equatable, Sendable {
        public struct Entry: Decodable, Equatable, Sendable {
            public let name: String
            public let fullPath: String
        }
        public let parentPath: String
        public let entries: [Entry]
    }

    /// The folder above `path`, or nil at the top.
    public static func parent(of path: String) -> String? {
        let trimmed = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
        guard trimmed != "/", let slash = trimmed.lastIndex(of: "/") else { return nil }
        let parent = String(trimmed[..<slash])
        return parent.isEmpty ? "/" : parent
    }

    /// The page the browser shows: `result`'s folders, hidden ones only when asked.
    public static func page(_ result: Result, showHidden: Bool) -> MacLocationPage {
        let entries = result.entries.filter { showHidden || !$0.name.hasPrefix(".") }.map {
            MacLocationPage.Entry(name: $0.name, path: $0.fullPath, isDirectory: true)
        }
        return MacLocationPage(path: result.parentPath, parentPath: parent(of: result.parentPath), entries: entries, nextOffset: nil)
    }
}

// MARK: Search

/// `orchestration.searchThreads`: message text across the computer's threads.
public enum T3ThreadSearch {
    public static let tag = "orchestration.searchThreads"
    /// T3 takes 2 to 200 characters and at most 50 matches.
    public static let maxQuery = 200
    public static let limit = 50

    public struct Input: Encodable, Equatable, Sendable {
        public let query: String
        public let limit: Int
        public init(query: String) {
            self.query = String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(T3ThreadSearch.maxQuery))
            self.limit = T3ThreadSearch.limit
        }
    }

    public struct Match: Decodable, Equatable, Sendable {
        public let threadId: String
        public let projectId: String
        public let source: String
        public let snippet: String
        public let messageCreatedAt: String?
        public let messageId: String?
    }

    public struct Result: Decodable, Equatable, Sendable {
        public let matches: [Match]
    }

    /// The results page: one row per match in a thread the shell lists, named
    /// by the thread's title, with the query's words marked in the snippet.
    /// Matches in threads the shell does not hold (an agent task's own thread,
    /// one deleted since) are left out: the phone could not open them.
    public static func page(_ result: Result, query: String, shell: T3ShellSnapshot) -> MessageSearchPage {
        let threads = Dictionary((shell.threads + shell.archivedThreads).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var seen = Set<String>()
        let results = result.matches.compactMap { match -> MessageSearchResult? in
            guard let thread = threads[match.threadId], T3Projection.isListed(thread) else { return nil }
            let id = match.messageId ?? match.threadId + ":" + match.snippet
            guard seen.insert(id).inserted else { return nil }
            let at = T3Projection.milliseconds(match.messageCreatedAt ?? thread.updatedAt) ?? 0
            return MessageSearchResult(kind: "t3_" + match.source, id: id, title: thread.title,
                                       snippet: mark(match.snippet, query: query), conversationId: thread.id,
                                       updatedAt: String(Int(at)), projectId: thread.projectId, itemId: match.messageId)
        }
        return MessageSearchPage(results: results, limitReached: result.matches.count >= limit)
    }

    /// `snippet` with each of the query's words wrapped in `<mark>`, ignoring
    /// case. `<` and `>` already in the snippet are dropped so they can't be read as marks.
    public static func mark(_ snippet: String, query: String) -> String {
        let clean = snippet.replacingOccurrences(of: "<", with: "").replacingOccurrences(of: ">", with: "")
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init).filter { !$0.isEmpty }
        guard !words.isEmpty else { return clean }
        var ranges: [Range<String.Index>] = []
        for word in words {
            var from = clean.startIndex
            while let found = clean.range(of: word, options: [.caseInsensitive, .diacriticInsensitive], range: from..<clean.endIndex) {
                ranges.append(found)
                from = found.upperBound
            }
        }
        guard !ranges.isEmpty else { return clean }
        ranges.sort { $0.lowerBound < $1.lowerBound }
        var merged: [Range<String.Index>] = []
        for range in ranges {
            if let last = merged.last, range.lowerBound <= last.upperBound {
                merged[merged.count - 1] = last.lowerBound..<max(last.upperBound, range.upperBound)
            } else { merged.append(range) }
        }
        var out = "", cursor = clean.startIndex
        for range in merged {
            out += clean[cursor..<range.lowerBound] + "<mark>" + clean[range] + "</mark>"
            cursor = range.upperBound
        }
        return out + clean[cursor...]
    }
}

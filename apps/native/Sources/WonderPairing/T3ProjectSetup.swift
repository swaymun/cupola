import CryptoKit
import Foundation

// Project setup on a computer that serves T3, through T3's own RPCs:
// clone a repository into a new Project (`projectClone.*`), a Project's
// settings (`projects.mutate` update: icon, actions, new-chat defaults),
// the branches and worktrees a new chat can start in (`vcs.listRefs`), and
// starting a chat in one (`orchestration.launchThread`), as T3's web client
// does in `useComposerSend` and `ProjectCloneToastCoordinator`.

// MARK: Clone a repository

/// `projectClone.start`, `.cancel`, `.retry` and `subscribeProjectClones`
/// (contracts `projectClone.ts`). T3 adds the Project at once and clones in
/// the background; the subscription carries every clone's progress.
public enum T3ProjectClone {
    public static let startTag = "projectClone.start"
    public static let cancelTag = "projectClone.cancel"
    public static let retryTag = "projectClone.retry"
    public static let subscribeTag = "subscribeProjectClones"

    public struct StartInput: Encodable, Equatable, Sendable {
        public let projectId: String
        public let title: String
        public let createdAt: String
        public let remoteUrl: String
        public let destinationPath: String
        public init(projectId: String, title: String, createdAt: String, remoteUrl: String, destinationPath: String) {
            self.projectId = projectId; self.title = title; self.createdAt = createdAt
            self.remoteUrl = remoteUrl; self.destinationPath = destinationPath
        }
    }

    public struct StartResult: Decodable, Equatable, Sendable {
        public let projectId: String
        public let cwd: String
        public let remoteUrl: String
    }

    public struct Action: Encodable, Equatable, Sendable {
        public let projectId: String
        public init(projectId: String) { self.projectId = projectId }
    }

    public struct ActionResult: Decodable, Equatable, Sendable { public let applied: Bool }

    public struct Subscribe: Encodable, Equatable, Sendable { public init() {} }

    /// One clone's state (`ProjectCloneSnapshot`).
    public struct Snapshot: Decodable, Equatable, Sendable {
        public enum Phase: String, Decodable, Sendable { case running, done, failed, cancelled }
        public let projectId: String
        public let remoteUrl: String
        public let destinationPath: String
        public let phase: Phase
        public let stage: String
        public let percent: Int?
        public let detail: String?
        public let stalled: Bool?
        public let error: String?
        public let sequence: Int

        /// T3's progress line (`projectCloneProgressSummary`).
        public var progress: String {
            var parts = [Self.stageLabel(stage)]
            if let percent { parts.append("\(percent)%") }
            if stalled == true { parts.append("Stalled") } else if let detail, !detail.isEmpty { parts.append(detail) }
            return parts.joined(separator: " · ")
        }

        static func stageLabel(_ stage: String) -> String {
            switch stage {
            case "connecting": "Connecting"
            case "counting": "Counting objects"
            case "receiving": "Receiving objects"
            case "resolving": "Resolving deltas"
            case "checkout": "Checking out files"
            default: "Cloning"
            }
        }
    }

    /// The folder name a repository address suggests: its last path part without `.git`.
    public static func folderName(for remote: String) -> String {
        var text = remote.trimmingCharacters(in: .whitespacesAndNewlines)
        while text.hasSuffix("/") { text.removeLast() }
        if text.hasSuffix(".git") { text.removeLast(4) }
        let last = text.split(whereSeparator: { $0 == "/" || $0 == ":" }).last.map(String.init) ?? ""
        return last
    }

    /// Whether `remote` looks like something git clones: a URL, `user@host:path`, or `owner/name`.
    public static func isCloneable(_ remote: String) -> Bool {
        let text = remote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !text.contains(" "), !folderName(for: text).isEmpty else { return false }
        if let url = URL(string: text), let scheme = url.scheme?.lowercased(),
           ["https", "http", "ssh", "git", "file"].contains(scheme), url.host != nil || scheme == "file" { return true }
        if text.contains("@"), text.contains(":") { return true }
        return false
    }
}

// MARK: Project settings

/// A Project's settings as T3 keeps them (`Project`): icon, actions and the
/// defaults new chats start with. `projects.mutate` replaces each field sent.
public struct T3ProjectSettings: Equatable, Sendable {
    /// What the phone can set: an emoji or letters on a color. A T3 icon the
    /// phone cannot draw (a named symbol from the desktop) is kept as it is.
    public enum Icon: Equatable, Sendable {
        case none
        case emoji(String)
        case letters(String, color: T3ProjectIconColor)
        case other(T3ReceivedProjectIcon)
    }

    public var icon: Icon
    public var scripts: [T3ProjectScript]
    /// Where new chats start: nil follows the computer's setting.
    public var newChatWorkspace: T3ThreadEnvMode?
    public var autoPull: Bool

    public init(icon: Icon = .none, scripts: [T3ProjectScript] = [], newChatWorkspace: T3ThreadEnvMode? = nil, autoPull: Bool = false) {
        self.icon = icon; self.scripts = scripts; self.newChatWorkspace = newChatWorkspace; self.autoPull = autoPull
    }

    public init(_ project: T3ProjectShell) {
        switch project.projectIcon {
        case nil: icon = .none
        case .emoji(let value)?: icon = .emoji(value.emoji)
        case .monogram(let value)?: icon = .letters(value.text, color: value.color)
        case let other?: icon = .other(other)
        }
        scripts = project.scripts
        newChatWorkspace = project.defaultThreadEnvMode
        autoPull = project.autoPull ?? false
    }

    /// The `projects.mutate` update that saves the fields that differ from `current`.
    public func mutation(commandId: String, projectId: String, from current: T3ProjectSettings) -> Mutation {
        Mutation(commandId: commandId, projectId: projectId,
                 icon: icon == current.icon ? nil : .some(icon),
                 scripts: scripts == current.scripts ? nil : scripts,
                 newChatWorkspace: newChatWorkspace == current.newChatWorkspace ? nil : .some(newChatWorkspace),
                 autoPull: autoPull == current.autoPull ? nil : autoPull)
    }

    /// A `project.update` carrying only settings. A nil field is left alone;
    /// `.some(nil)` clears it on the computer.
    public struct Mutation: Encodable, Equatable, Sendable {
        public let commandId: String
        public let projectId: String
        public let icon: Icon??
        public let scripts: [T3ProjectScript]?
        public let newChatWorkspace: T3ThreadEnvMode??
        public let autoPull: Bool?

        public var isEmpty: Bool { icon == nil && scripts == nil && newChatWorkspace == nil && autoPull == nil }

        private enum Keys: String, CodingKey { case type, commandId, projectId, projectIcon, scripts, defaultThreadEnvMode, autoPull }
        private enum IconKeys: String, CodingKey { case kind, emoji, text, color }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: Keys.self)
            try container.encode("project.update", forKey: .type)
            try container.encode(commandId, forKey: .commandId)
            try container.encode(projectId, forKey: .projectId)
            if let icon {
                switch icon {
                case .none?, nil: try container.encodeNil(forKey: .projectIcon)
                case .emoji(let emoji)?:
                    var nested = container.nestedContainer(keyedBy: IconKeys.self, forKey: .projectIcon)
                    try nested.encode("emoji", forKey: .kind); try nested.encode(emoji, forKey: .emoji)
                case .letters(let text, let color)?:
                    var nested = container.nestedContainer(keyedBy: IconKeys.self, forKey: .projectIcon)
                    try nested.encode("monogram", forKey: .kind); try nested.encode(text, forKey: .text)
                    try nested.encode(color, forKey: .color)
                case .other(let kept)?: try container.encode(kept, forKey: .projectIcon)
                }
            }
            try container.encodeIfPresent(scripts, forKey: .scripts)
            if let newChatWorkspace {
                if let mode = newChatWorkspace { try container.encode(mode, forKey: .defaultThreadEnvMode) }
                else { try container.encodeNil(forKey: .defaultThreadEnvMode) }
            }
            try container.encodeIfPresent(autoPull, forKey: .autoPull)
        }
    }

    /// A script ID for a new action named `name`, unique in `existing`
    /// (T3's `nextProjectScriptId`: a lowercase slug of at most 24 characters).
    public static func scriptId(for name: String, existing: [String]) -> String {
        let limit = 24
        var slug = name.lowercased().map { ($0.isASCII && ($0.isLetter || $0.isNumber)) ? $0 : "-" }
            .reduce(into: "") { result, character in
                if character == "-", result.last == "-" { return }
                result.append(character)
            }
        slug = slug.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        if slug.isEmpty { slug = "script" }
        if slug.count > limit { slug = String(slug.prefix(limit)).trimmingCharacters(in: CharacterSet(charactersIn: "-")) }
        let taken = Set(existing)
        if !taken.contains(slug) { return slug }
        for suffix in 2..<10_000 {
            let tail = "-\(suffix)"
            let candidate = String(slug.prefix(limit - tail.count)) + tail
            if !taken.contains(candidate) { return candidate }
        }
        return String((slug + "-\(Int(Date().timeIntervalSince1970))").prefix(limit))
    }
}

// MARK: Branches and worktrees

/// `vcs.listRefs` for one folder: whether it is a Git repository, its
/// branches, and the worktrees checked out from them.
public enum T3VcsRefs {
    public static let tag = "vcs.listRefs"

    public struct Input: Encodable, Equatable, Sendable {
        public let cwd: String
        public let refKind: String
        public let limit: Int
        public init(cwd: String, limit: Int = 100) { self.cwd = cwd; self.refKind = "local"; self.limit = limit }
    }

    public struct Ref: Decodable, Equatable, Sendable {
        public let name: String
        public let current: Bool
        public let isDefault: Bool
        public let worktreePath: String?
    }

    public struct Result: Decodable, Equatable, Sendable {
        public let isRepo: Bool
        public let refs: [Ref]

        /// The base a new worktree gets when none is picked (T3's `resolveDefaultWorktreeBaseBranch`).
        public var defaultBase: String? { (refs.first(where: \.isDefault) ?? refs.first(where: \.current))?.name }

        /// Worktrees other than the Project's own folder, by branch.
        public func worktrees(excluding root: String) -> [Ref] {
            let base = root.hasSuffix("/") ? String(root.dropLast()) : root
            return refs.filter { ref in
                guard let path = ref.worktreePath else { return false }
                return (path.hasSuffix("/") ? String(path.dropLast()) : path) != base
            }
        }
    }
}

/// Where a new chat works: the Project's folder as it is, a new worktree from
/// a branch, or a worktree that already exists.
public enum T3NewChatWorkspace: Codable, Hashable, Sendable {
    case currentCheckout
    case newWorktree(base: String)
    case existingWorktree(path: String, branch: String)

    public var isWorktree: Bool { self != .currentCheckout }

    /// `startFromOrigin`: a new worktree starts from the branch on the remote
    /// (Settings › Agents › New chats, "New worktrees start from remote").
    public func strategy(startFromOrigin: Bool = false) -> T3ThreadLaunchWorkspaceStrategy {
        switch self {
        case .currentCheckout: .root(T3ThreadLaunchWorkspaceStrategyRoot(type: "root"))
        case .newWorktree(let base):
            .worktree(T3ThreadLaunchWorkspaceStrategyWorktree(baseRef: base, startFromOrigin: startFromOrigin ? true : nil, type: "worktree"))
        case .existingWorktree(let path, let branch):
            .existingWorktree(T3ThreadLaunchWorkspaceStrategyExistingWorktree(branch: branch, type: "existing_worktree", worktreePath: path))
        }
    }
}

extension T3Outgoing {
    /// `orchestration.launchThread` for a New chat that picked where it works,
    /// as T3's `startThreadTurn` builds it: the thread, its first message and
    /// the workspace T3 prepares before the run starts, in one call. IDs follow
    /// the request, so a retry after a lost answer resumes the same chat.
    public static let launchTag = "orchestration.launchThread"

    /// The receipt for a launch's first message, which T3 accepted with the chat.
    public static func launchReceipt(requestID: String, body: String, threadId: String) -> SendReceipt {
        SendReceipt(clientMessageId: requestID, wonderMessageId: messageId(clientMessageId: requestID),
                    bodySha256: SHA256.hash(data: Data(body.utf8)).map { String(format: "%02x", $0) }.joined(),
                    conversationId: threadId, deliveryState: "accepted_by_wonder", queued: false)
    }

    public static func launchThread(threadId: String, projectId: String, body: String, instanceId: String, model: String,
                                    options: [T3JSON] = [], runtimeMode: T3RuntimeMode, plan: Bool, requestID: String,
                                    workspace: T3NewChatWorkspace, startFromOrigin: Bool = false) -> T3ThreadLaunchInput {
        let line = body.split(whereSeparator: \.isNewline).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
        let title = line.isEmpty ? "New chat" : line.count > 60 ? String(line.prefix(59)) + "…" : line
        return T3ThreadLaunchInput(
            commandId: "cupola:launch:" + requestID.lowercased(), creationSource: .mobile, generateTitle: true,
            initialMessage: T3ThreadLaunchInputInitialMessage(attachments: [], messageId: messageId(clientMessageId: requestID), text: body),
            interactionMode: plan ? .plan : .default,
            modelSelection: T3ModelSelection(instanceId: .string(instanceId), model: .string(model),
                                             options: options.isEmpty ? nil : .array(options)),
            projectId: projectId, runtimeMode: runtimeMode, threadId: threadId, title: title,
            workspaceStrategy: workspace.strategy(startFromOrigin: startFromOrigin))
    }
}

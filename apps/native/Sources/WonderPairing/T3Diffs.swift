import Foundation

/// A T3 chat's code changes, read-only: one turn's diff and the whole chat's
/// (`orchestration.getTurnDiff`, `orchestration.getFullThreadDiff`, from T3's
/// checkpoints), and the branch review (`review.getBranchCommits`,
/// `review.getDiffPreview`, `review.getDiffFileContents`, from Git in the
/// chat's folder). Shapes are T3's (packages/contracts/src/checkpointDiff.ts
/// and review.ts at t3code@24e77473); the phone never stages or commits.
public enum T3Diffs {
    public static let turnDiffTag = "orchestration.getTurnDiff"
    public static let fullThreadDiffTag = "orchestration.getFullThreadDiff"
    public static let branchCommitsTag = "review.getBranchCommits"
    public static let diffPreviewTag = "review.getDiffPreview"
    public static let fileContentsTag = "review.getDiffFileContents"

    // MARK: Checkpoint diffs

    /// `OrchestrationGetTurnDiffInput`: the changes between two turn counts.
    public struct TurnDiffInput: Codable, Equatable, Sendable {
        public let threadId: String
        public let fromTurnCount: Int
        public let toTurnCount: Int
        public init(threadId: String, fromTurnCount: Int, toTurnCount: Int) {
            self.threadId = threadId; self.fromTurnCount = fromTurnCount; self.toTurnCount = toTurnCount
        }
    }

    /// `OrchestrationGetFullThreadDiffInput`: everything up to a turn count.
    public struct FullThreadDiffInput: Codable, Equatable, Sendable {
        public let threadId: String
        public let toTurnCount: Int
        public init(threadId: String, toTurnCount: Int) { self.threadId = threadId; self.toTurnCount = toTurnCount }
    }

    /// `ThreadTurnDiff`, both requests' answer: one unified diff.
    public struct DiffResult: Codable, Equatable, Sendable {
        public let threadId: String
        public let fromTurnCount: Int
        public let toTurnCount: Int
        public let diff: String
        public init(threadId: String, fromTurnCount: Int, toTurnCount: Int, diff: String) {
            self.threadId = threadId; self.fromTurnCount = fromTurnCount; self.toTurnCount = toTurnCount; self.diff = diff
        }
    }

    /// The checkpoints T3 diffs between: ready, numbered (`appRunOrdinal`, the
    /// turn count), and of a run that completed
    /// (apps/server/src/checkpointing/CheckpointDiffQuery.ts).
    static func diffable(_ projection: T3ThreadProjection) -> [T3Checkpoint] {
        let completed = Set(projection.runs.filter { $0.status == .completed }.map(\.id))
        return projection.checkpoints.filter {
            $0.status == .ready && $0.appRunOrdinal != nil && $0.runId.map(completed.contains) == true
        }
    }

    /// One turn's diff request, as T3's diff panel asks it: from the turn
    /// count before the run's to the run's. Nil while the run has no ready
    /// checkpoint (still running, or T3 could not capture it).
    public static func turnInput(_ projection: T3ThreadProjection, runId: String) -> TurnDiffInput? {
        guard let count = diffable(projection).first(where: { $0.runId == runId })?.appRunOrdinal, count > 0 else { return nil }
        return TurnDiffInput(threadId: projection.thread.id, fromTurnCount: count - 1, toTurnCount: count)
    }

    /// The whole chat's diff request: up to its latest ready turn. Nil when no
    /// turn has a checkpoint yet.
    public static func fullInput(_ projection: T3ThreadProjection) -> FullThreadDiffInput? {
        guard let latest = diffable(projection).compactMap(\.appRunOrdinal).max(), latest > 0 else { return nil }
        return FullThreadDiffInput(threadId: projection.thread.id, toTurnCount: latest)
    }

    // MARK: Files

    /// One file's part of a unified diff.
    public struct FilePatch: Identifiable, Equatable, Sendable {
        public let path: String
        /// The file's earlier name, for a rename.
        public let previousPath: String?
        public var patch: String
        public var additions: Int
        public var deletions: Int
        public var binary: Bool
        public var id: String { path }
        public var name: String { FileChangeSummary.filename(path) }
        public init(path: String, previousPath: String? = nil, patch: String, additions: Int, deletions: Int, binary: Bool = false) {
            self.path = path; self.previousPath = previousPath; self.patch = patch
            self.additions = additions; self.deletions = deletions; self.binary = binary
        }
        /// The row and the diff page as the phone's other changed-file lists show them.
        public var editedFile: ResponseEditedFile {
            let shown = T3Diffs.withoutGitHeader(patch)
            return ResponseEditedFile(path: path, additions: additions, deletions: deletions, patches: shown.isEmpty ? [] : [shown])
        }
    }

    /// A unified diff (`git diff` output, several files) split per file, in
    /// its order. Each part starts at its `diff --git` line; text before the
    /// first one is dropped. A diff with no `diff --git` line (one bare file)
    /// is one part named by its `+++`/`---` header.
    public static func files(_ diff: String) -> [FilePatch] {
        guard !diff.isEmpty else { return [] }
        var parts: [[Substring]] = []
        let lines = diff.split(separator: "\n", omittingEmptySubsequences: false)
        for line in lines {
            if line.hasPrefix("diff --git ") || parts.isEmpty { parts.append([]) }
            parts[parts.count - 1].append(line)
        }
        if parts.count > 1, !(parts[0].first?.hasPrefix("diff --git ") ?? false) { parts.removeFirst() }
        return parts.compactMap { part in
            var text = part.joined(separator: "\n")
            while text.hasSuffix("\n") { text.removeLast() }
            guard !text.isEmpty else { return nil }
            var additions = 0, deletions = 0, binary = false, inHunk = false
            var renamedFrom: String?, renamedTo: String?
            for line in part {
                if line.hasPrefix("@@") { inHunk = true; continue }
                if !inHunk {
                    if line.hasPrefix("Binary files ") || line.hasPrefix("GIT binary patch") { binary = true }
                    if line.hasPrefix("rename from ") { renamedFrom = String(line.dropFirst("rename from ".count)) }
                    if line.hasPrefix("rename to ") { renamedTo = String(line.dropFirst("rename to ".count)) }
                    continue
                }
                if line.hasPrefix("+") { additions += 1 } else if line.hasPrefix("-") { deletions += 1 }
            }
            guard let path = renamedTo ?? FileChangeSummary.patchPath(text) ?? gitPath(part.first) else { return nil }
            return FilePatch(path: path, previousPath: renamedFrom, patch: binary ? "" : text,
                             additions: additions, deletions: deletions, binary: binary)
        }
    }

    /// The patch from its `---`/`+++` lines on: git's own header lines
    /// (`diff --git`, `index`, `new file mode`) say nothing the page's title
    /// and counts don't, and the diff page would show them as text.
    static func withoutGitHeader(_ patch: String) -> String {
        guard patch.hasPrefix("diff --git ") else { return patch }
        let lines = patch.split(separator: "\n", omittingEmptySubsequences: false)
        guard let start = lines.firstIndex(where: { $0.hasPrefix("--- ") || $0.hasPrefix("@@") }) else { return "" }
        return lines[start...].joined(separator: "\n")
    }

    /// The `b/` path of a `diff --git a/x b/y` line (a deleted file's patch
    /// names no `+++` file).
    private static func gitPath(_ line: Substring?) -> String? {
        guard let line, line.hasPrefix("diff --git "), let split = line.range(of: " b/", options: .backwards) else { return nil }
        return String(line[split.upperBound...])
    }

    /// A turn's or a chat's files as a reply's changed-file list.
    public static func edits(turnID: String, diff: String) -> ResponseEditedFiles {
        ResponseEditedFiles(turnID: turnID, files: files(diff).map(\.editedFile))
    }

    // MARK: Branch review

    /// `ReviewBranchCommitsInput`.
    public struct BranchCommitsInput: Codable, Equatable, Sendable {
        public let cwd: String
        public let baseRef: String?
        public init(cwd: String, baseRef: String? = nil) { self.cwd = cwd; self.baseRef = baseRef }
    }

    /// `ReviewBranchCommitsResult`: the branch's own commits, newest first.
    public struct BranchCommits: Codable, Equatable, Sendable {
        public struct Commit: Codable, Equatable, Identifiable, Sendable {
            public let sha: String
            public let subject: String
            public let committedAt: String
            public var id: String { sha }
            public var shortSha: String { String(sha.prefix(7)) }
            public init(sha: String, subject: String, committedAt: String) {
                self.sha = sha; self.subject = subject; self.committedAt = committedAt
            }
        }
        public let commits: [Commit]
        public let truncated: Bool
        public init(commits: [Commit], truncated: Bool) { self.commits = commits; self.truncated = truncated }
    }

    public enum SourceKind: String, Codable, Sendable {
        case workingTree = "working-tree"
        case branchRange = "branch-range"
        case commit
    }

    /// `ReviewDiffPreviewInput`. `file` asks for one file's patch when the
    /// source left it out (`patchesDeferred`, or a truncated diff).
    public struct PreviewInput: Codable, Equatable, Sendable {
        public struct File: Codable, Equatable, Sendable {
            public let path: String
            public let previousPath: String?
            public let sourceKind: SourceKind
            public init(path: String, previousPath: String?, sourceKind: SourceKind) {
                self.path = path; self.previousPath = previousPath; self.sourceKind = sourceKind
            }
            public func encode(to encoder: Encoder) throws {
                // T3 requires `previousPath`, null when there is none.
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(path, forKey: .path)
                try container.encode(previousPath, forKey: .previousPath)
                try container.encode(sourceKind, forKey: .sourceKind)
            }
        }
        public let cwd: String
        public let baseRef: String?
        public let commitSha: String?
        public let sourceKind: SourceKind?
        public let file: File?
        public init(cwd: String, baseRef: String? = nil, commitSha: String? = nil, sourceKind: SourceKind? = nil, file: File? = nil) {
            self.cwd = cwd; self.baseRef = baseRef; self.commitSha = commitSha; self.sourceKind = sourceKind; self.file = file
        }
    }

    /// `ReviewDiffFileStat`.
    public struct FileStat: Codable, Equatable, Sendable {
        public let path: String
        public let previousPath: String?
        public let additions: Int
        public let deletions: Int
        public init(path: String, previousPath: String? = nil, additions: Int, deletions: Int) {
            self.path = path; self.previousPath = previousPath; self.additions = additions; self.deletions = deletions
        }
    }

    /// `ReviewDiffPreviewSource`: uncommitted work, the branch against its
    /// base, or one commit.
    public struct Source: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public let kind: SourceKind
        public let title: String
        public let commitSubject: String?
        public let baseRef: String?
        public let headRef: String?
        public let diff: String
        public let diffHash: String
        public let truncated: Bool
        public let patchesDeferred: Bool?
        public let files: [FileStat]?
        public init(id: String, kind: SourceKind, title: String, commitSubject: String? = nil, baseRef: String?, headRef: String?,
                    diff: String, diffHash: String, truncated: Bool, patchesDeferred: Bool? = nil, files: [FileStat]? = nil) {
            self.id = id; self.kind = kind; self.title = title; self.commitSubject = commitSubject
            self.baseRef = baseRef; self.headRef = headRef; self.diff = diff; self.diffHash = diffHash
            self.truncated = truncated; self.patchesDeferred = patchesDeferred; self.files = files
        }
    }

    /// `ReviewDiffPreviewResult`.
    public struct Preview: Codable, Equatable, Sendable {
        public let cwd: String
        public let generatedAt: String
        public let sources: [Source]
        public let incomplete: Bool?
        public init(cwd: String, generatedAt: String, sources: [Source], incomplete: Bool? = nil) {
            self.cwd = cwd; self.generatedAt = generatedAt; self.sources = sources; self.incomplete = incomplete
        }
    }

    /// A source's files: each patch in its diff, then each file T3 counted but
    /// left out of the diff (truncated or deferred), with no patch yet.
    public static func files(_ source: Source) -> [FilePatch] {
        var result = files(source.diff)
        let present = Set(result.map(\.path))
        for stat in source.files ?? [] where !present.contains(stat.path) {
            result.append(FilePatch(path: stat.path, previousPath: stat.previousPath, patch: "",
                                    additions: stat.additions, deletions: stat.deletions))
        }
        // T3's counts describe the whole change; a cut patch would count less.
        let stats = Dictionary((source.files ?? []).map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
        return result.map { file in
            guard let stat = stats[file.path] else { return file }
            var counted = file
            counted.additions = stat.additions; counted.deletions = stat.deletions
            return counted
        }
    }

    /// `ReviewDiffFileContentsInput`: both sides of one file, for the whole file.
    public struct FileContentsInput: Codable, Equatable, Sendable {
        public enum ChangeType: String, Codable, Sendable {
            case change, renamePure = "rename-pure", renameChanged = "rename-changed", new, deleted
        }
        public let cwd: String
        public let sourceKind: SourceKind
        public let changeType: ChangeType
        public let baseRef: String?
        public let headRef: String?
        public let oldPath: String
        public let newPath: String
        public init(cwd: String, sourceKind: SourceKind, changeType: ChangeType, baseRef: String?, headRef: String?,
                    oldPath: String, newPath: String) {
            self.cwd = cwd; self.sourceKind = sourceKind; self.changeType = changeType
            self.baseRef = baseRef; self.headRef = headRef; self.oldPath = oldPath; self.newPath = newPath
        }
        public func encode(to encoder: Encoder) throws {
            // T3 requires both refs, null for the working tree's side.
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(cwd, forKey: .cwd)
            try container.encode(sourceKind, forKey: .sourceKind)
            try container.encode(changeType, forKey: .changeType)
            try container.encode(baseRef, forKey: .baseRef)
            try container.encode(headRef, forKey: .headRef)
            try container.encode(oldPath, forKey: .oldPath)
            try container.encode(newPath, forKey: .newPath)
        }
    }

    /// `ReviewDiffFileContentsResult`.
    public struct FileContents: Codable, Equatable, Sendable {
        public let oldContents: String
        public let newContents: String
        public init(oldContents: String, newContents: String) { self.oldContents = oldContents; self.newContents = newContents }
    }

    /// The contents request for a file of `source`: its change read from the
    /// file's patch header (new, deleted, renamed), else a change.
    public static func contentsInput(_ file: FilePatch, source: Source, cwd: String) -> FileContentsInput {
        let header = file.patch.split(separator: "\n", maxSplits: 8).prefix(8)
        let type: FileContentsInput.ChangeType
        if header.contains(where: { $0.hasPrefix("new file mode") }) { type = .new }
        else if header.contains(where: { $0.hasPrefix("deleted file mode") }) { type = .deleted }
        else if file.previousPath != nil { type = file.additions + file.deletions == 0 ? .renamePure : .renameChanged }
        else { type = .change }
        return FileContentsInput(cwd: cwd, sourceKind: source.kind, changeType: type, baseRef: source.baseRef,
                                 headRef: source.headRef, oldPath: file.previousPath ?? file.path, newPath: file.path)
    }

    /// The whole file as one hunk: every line, the changed ones marked, so the
    /// diff page shows a file T3 counted but did not send a patch for, or the
    /// unchanged lines around a patch's hunks.
    public static func wholeFilePatch(path: String, old: String, new: String) -> String {
        func lines(_ text: String) -> [Substring] {
            guard !text.isEmpty else { return [] }
            var split = text.split(separator: "\n", omittingEmptySubsequences: false)
            if text.hasSuffix("\n") { split.removeLast() }
            return split
        }
        let before = lines(old), after = lines(new)
        let difference = after.difference(from: before)
        var removed = Set<Int>(), inserted = Set<Int>()
        for change in difference {
            switch change {
            case .remove(let offset, _, _): removed.insert(offset)
            case .insert(let offset, _, _): inserted.insert(offset)
            }
        }
        var body: [String] = []
        var i = 0, j = 0
        while i < before.count || j < after.count {
            if i < before.count, removed.contains(i) { body.append("-" + before[i]); i += 1 }
            else if j < after.count, inserted.contains(j) { body.append("+" + after[j]); j += 1 }
            else if i < before.count, j < after.count { body.append(" " + before[i]); i += 1; j += 1 }
            else if i < before.count { body.append("-" + before[i]); i += 1 }
            else { body.append("+" + after[j]); j += 1 }
        }
        let oldRange = before.isEmpty ? "0,0" : "1,\(before.count)", newRange = after.isEmpty ? "0,0" : "1,\(after.count)"
        return (["--- a/\(path)", "+++ b/\(path)", "@@ -\(oldRange) +\(newRange) @@"] + body).joined(separator: "\n")
    }

    // MARK: Words

    /// A diff request's failure in the phone's words.
    public static func failure(_ error: Error, computer: String) -> String {
        if case PairingFailure.hostMessage(_, let detail) = error { return detail }
        if let failure = error as? T3RPCError {
            if failure.isConnectionLoss { return "\(computer) isn’t answering. Try again when it’s back." }
            if case .failure(let typed) = failure, let message = typed.message, !message.isEmpty { return message }
        }
        return "\(computer) couldn’t read these changes. Try again."
    }
}

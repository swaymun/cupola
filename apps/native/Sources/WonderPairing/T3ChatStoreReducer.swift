import Foundation

// Pure reducers for `T3ChatStore`: a Swift port of T3 Code's client reducers at
// t3code@24e77473 (clients/t3/upstream, v0.1.9):
// - shell: `packages/client-runtime/src/state/shellReducer.ts`
//   (`applyShellStreamEvents`, `mergeShellSnapshotProjects`)
// - thread: `packages/client-runtime/src/state/orchestrationV2Projection.ts`
//   (`applyOrchestrationV2ProjectionEvent`) with the visibility rule from
//   `packages/shared/src/orchestrationV2Timeline.ts`.
// The store subscribes without deduped bodies, compact IDs, compact turn items
// or deferred work, so the body-restoring and ID-table steps are not ported.

// MARK: Shell

public enum T3ShellReducer {
    /// Applies ordered shell deltas. Deltas at or below the snapshot's sequence
    /// were already applied (a resume overlaps what the client held) and are
    /// skipped, so a replay never duplicates a row.
    public static func apply(_ snapshot: T3ShellSnapshot, _ items: [T3ShellStreamItem]) -> T3ShellSnapshot {
        var next = snapshot
        for item in items { apply(&next, item) }
        return next
    }

    /// One delta; returns whether it advanced the cursor.
    @discardableResult
    public static func apply(_ snapshot: inout T3ShellSnapshot, _ item: T3ShellStreamItem) -> Bool {
        guard let sequence = item.deltaSequence, sequence > snapshot.snapshotSequence else { return false }
        switch item {
        case .projectUpdated(let delta):
            let previous = snapshot.projects.first { $0.id == delta.project.id }
            upsert(&snapshot.projects, retainRepositoryIdentity(previous, delta.project)) { $0.id }
        case .projectRemoved(let delta):
            snapshot.projects.removeAll { $0.id == delta.projectId }
        case .threadUpdated(let delta):
            let id = delta.thread.id
            if delta.location == .active {
                if let index = snapshot.threads.lastIndex(where: { $0.id == id }) {
                    if snapshot.threads[index] != delta.thread { snapshot.threads[index] = delta.thread }
                } else {
                    snapshot.threads.append(delta.thread)
                }
            } else {
                snapshot.threads.removeAll { $0.id == id }
            }
            // The archive has its own query; archive-located deltas only leave the shell.
            snapshot.archivedThreads.removeAll { $0.id == id }
        case .threadRemoved(let delta):
            snapshot.threads.removeAll { $0.id == delta.threadId }
            snapshot.archivedThreads.removeAll { $0.id == delta.threadId }
        default:
            return false
        }
        snapshot.snapshotSequence = sequence
        return true
    }

    /// A `snapshot` item over what the client holds. An authoritative snapshot
    /// (no `resolvedRepositoryIdentityRoots`) replaces the rows and cursor; an
    /// enrichment refresh only updates the listed roots' repository identity and
    /// never changes structure or sequence.
    public static func merge(_ previous: T3ShellSnapshot?, _ next: T3ShellSnapshot, resolvedRoots: [String]?) -> T3ShellSnapshot {
        guard let previous else {
            // An enrichment without rows to enrich has nothing to apply to.
            return resolvedRoots == nil ? next : T3ShellSnapshot(
                archivedThreads: [], projects: [], schemaVersion: next.schemaVersion, snapshotSequence: 0, threads: [])
        }
        if let resolvedRoots {
            let roots = Set(resolvedRoots)
            let byId = Dictionary(next.projects.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            var merged = previous
            for index in merged.projects.indices {
                let project = merged.projects[index]
                guard let candidate = byId[project.id], candidate.workspaceRoot == project.workspaceRoot else { continue }
                if roots.contains(project.workspaceRoot) {
                    merged.projects[index].repositoryIdentity = candidate.repositoryIdentity
                } else if project.repositoryIdentity == nil, candidate.repositoryIdentity != nil {
                    merged.projects[index].repositoryIdentity = candidate.repositoryIdentity
                }
            }
            return merged
        }
        let previousById = Dictionary(previous.projects.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var merged = next
        merged.projects = next.projects.map { retainRepositoryIdentity(previousById[$0.id], $0) }
        return merged
    }

    /// A project update can arrive with a null identity while an earlier
    /// snapshot already resolved it for the same workspace root.
    static func retainRepositoryIdentity(_ previous: T3ProjectShell?, _ next: T3ProjectShell) -> T3ProjectShell {
        guard next.repositoryIdentity == nil, let previous, let identity = previous.repositoryIdentity,
              previous.workspaceRoot == next.workspaceRoot else { return next }
        var kept = next
        kept.repositoryIdentity = identity
        return kept
    }
}

extension T3ShellStreamItem {
    /// The cursor a delta advances to; nil for snapshots, markers and unknown kinds.
    public var deltaSequence: Int? {
        switch self {
        case .projectUpdated(let delta): return delta.sequence
        case .projectRemoved(let delta): return delta.sequence
        case .threadUpdated(let delta): return delta.sequence
        case .threadRemoved(let delta): return delta.sequence
        default: return nil
        }
    }
}

// MARK: Thread

/// Progressive history around a bounded thread snapshot.
public struct T3ThreadHistory: Codable, Sendable, Equatable {
    public var hasMoreHistory: Bool
    public var historyCursor: String?
    public var latestLocalTurnOrdinal: Int?

    public init(hasMoreHistory: Bool = false, historyCursor: String? = nil, latestLocalTurnOrdinal: Int? = nil) {
        self.hasMoreHistory = hasMoreHistory
        self.historyCursor = historyCursor
        self.latestLocalTurnOrdinal = latestLocalTurnOrdinal
    }

    /// An incomplete window: older items exist that the projection does not hold.
    public var isPartial: Bool { hasMoreHistory || historyCursor != nil }
}

public enum T3ThreadReducer {
    public enum Outcome: Equatable, Sendable {
        case unchanged
        case changed
        /// `thread.deleted`: the thread is gone.
        case deleted
    }

    /// Applies one domain event to `projection`, as T3's web and mobile
    /// clients do. `history` marks a bounded window: items older than it are
    /// not inserted, and `latestLocalTurnOrdinal` follows new items.
    public static func apply(_ projection: inout T3ThreadProjection, _ event: T3DomainEvent,
                             history: inout T3ThreadHistory) -> Outcome {
        guard let envelope = event.envelope, envelope.threadId == projection.thread.id else { return .unchanged }
        let partial = history.isPartial
        let watermark = history.latestLocalTurnOrdinal
        let before = projection
        projection.updatedAt = envelope.occurredAt
        switch event {
        case .threadCreated(let value):
            projection.thread = value.payload
        case .threadArchived(let value):
            switch value.type {
            case .threadDeleted:
                projection = before
                return .deleted
            case .threadVisited, .threadTagsUpdated, .threadMarkedUnread:
                // Visits and tags are not activity: no updatedAt bump.
                projection.updatedAt = before.updatedAt
            default:
                break
            }
            projection.thread = value.payload
        case .threadVisitRecorded(let value):
            // T3 Code v0.1.10 answers `thread.visit` with the visit alone, not the whole
            // thread (orchestrationV2.ts applyOrchestrationV2ThreadVisit). A visit is not
            // activity: no updatedAt bump.
            projection.updatedAt = before.updatedAt
            projection.thread.lastVisitedAt = value.payload.lastVisitedAt
            if let opens = value.payload.opens { projection.thread.opens = opens }
        case .threadPullRequestLinkUpdated(let value):
            let updated = value.payload
            projection.thread.pullRequests = (projection.thread.pullRequests ?? []).map {
                samePullRequest($0, updated) ? updated : $0
            }
        case .runCreated(let value):
            upsert(&projection.runs, value.payload) { $0.id }
            refreshVisibility(&projection)
        case .runUpdated(let value):
            upsert(&projection.runs, value.payload) { $0.id }
            refreshVisibility(&projection)
        case .runBackgroundWorkCancelled(let value):
            for index in projection.runs.indices where projection.runs[index].id == value.payload.runId {
                projection.runs[index].restartCancelledBackgroundWork = value.payload.restartCancelledBackgroundWork
            }
        case .runAttemptCreated(let value):
            upsert(&projection.attempts, value.payload) { $0.id }
            refreshVisibility(&projection)
        case .runAttemptUpdated(let value):
            upsert(&projection.attempts, value.payload) { $0.id }
            refreshVisibility(&projection)
        case .nodeUpdated(let value):
            upsert(&projection.nodes, value.payload) { $0.id }
        case .subagentUpdated(let value):
            upsert(&projection.subagents, value.payload) { $0.id }
        case .providerSessionAttached(let value):
            upsert(&projection.providerSessions, value.payload) { $0.id }
        case .providerSessionDetached(let value):
            projection.providerSessions.removeAll { $0.id == value.payload.providerSessionId }
        case .providerThreadUpdated(let value):
            upsert(&projection.providerThreads, value.payload) { $0.id }
        case .providerTurnUpdated(let value):
            var turn = value.payload
            if turn.tokenUsage == nil {
                turn.tokenUsage = projection.providerTurns.last { $0.id == turn.id }?.tokenUsage
            }
            upsert(&projection.providerTurns, turn) { $0.id }
        case .runtimeRequestUpdated(let value):
            upsert(&projection.runtimeRequests, value.payload) { $0.id }
        case .messageUpdated(let value):
            upsert(&projection.messages, value.payload) { $0.id }
        case .planUpdated(let value):
            upsert(&projection.plans, value.payload) { $0.planId ?? "" }
        case .turnItemUpdated(let value):
            let item = value.payload
            guard let key = item.key else {
                projection = before
                return .unchanged
            }
            let itemIndex = projection.turnItems.lastIndex { $0.key?.id == key.id }
            if partial, itemIndex == nil,
               shouldDropMissingPartialItem(projection, key, latestLocalTurnOrdinal: watermark) {
                projection = before
                return .unchanged
            }
            let previous = itemIndex.map { projection.turnItems[$0] }
            if let itemIndex { projection.turnItems[itemIndex] = item } else { projection.turnItems.append(item) }
            // Only interrupt requests change another item's visibility; streamed
            // text and tool updates do not recheck every row.
            if item.isInterruptRequest || previous?.isInterruptRequest == true { refreshVisibility(&projection) }
            if isVisible(item, in: projection) {
                upsertVisibleItem(&projection, item, key: key, partial: partial, latestLocalTurnOrdinal: watermark)
            } else {
                removeVisibleItem(&projection, id: key.id)
            }
            if partial, (watermark ?? Int.min) < key.ordinal { history.latestLocalTurnOrdinal = key.ordinal }
        case .checkpointScopeCreated(let value):
            upsert(&projection.checkpointScopes, value.payload) { $0.id }
        case .checkpointCaptured(let value):
            upsert(&projection.checkpoints, value.payload) { $0.id }
        case .checkpointRollbackRequested:
            break
        case .contextHandoffUpdated(let value):
            upsert(&projection.contextHandoffs, value.payload) { $0.id }
        case .contextTransferCreated(let value):
            upsert(&projection.contextTransfers, value.payload) { $0.id }
        case .contextTransferUpdated(let value):
            upsert(&projection.contextTransfers, value.payload) { $0.id }
        case .unknown, .runOutputSubmitted:
            projection = before
            return .unchanged
        }
        return projection == before ? .unchanged : .changed
    }

    // MARK: Visibility (orchestrationV2Timeline.ts)

    static func isVisible(_ item: T3TurnItem, in projection: T3ThreadProjection) -> Bool {
        guard let key = item.key else { return false }
        if let runId = key.runId {
            if projection.runs.contains(where: { $0.id == runId && $0.status == .rolledBack }) { return false }
            if case .userMessage(let message) = item, message.inputIntent == .queuedTurn,
               projection.runs.contains(where: { $0.id == runId && $0.status == .cancelled }) { return false }
        }
        return !isSupersededInterrupt(item, key: key, projection: projection)
    }

    private static func isSupersededInterrupt(_ item: T3TurnItem, key: T3TurnItem.Key, projection: T3ThreadProjection) -> Bool {
        guard case .runInterruptResult = item, let runId = key.runId, let nodeId = key.nodeId else { return false }
        let superseded = projection.attempts.contains {
            $0.runId == runId && $0.rootNodeId == nodeId && $0.status == .superseded
        }
        guard superseded else { return false }
        // Paired stop-then-steer results stay; legacy plain-steer results hide.
        return !projection.turnItems.contains { $0.isInterruptRequest && $0.key?.runId == runId }
    }

    /// Drops local rows a run or attempt change hid (`activeVisibleTurnItems`).
    static func refreshVisibility(_ projection: inout T3ThreadProjection) {
        let current = projection
        var rows = current.visibleTurnItems
        rows.removeAll { $0.visibility == .local && !isVisible($0.item, in: current) }
        guard rows.count != current.visibleTurnItems.count else { return }
        renumber(&rows)
        projection.visibleTurnItems = rows
    }

    private static let unfinishedRunStatuses: [T3RunStatus] = [.preparing, .queued, .starting, .running, .waiting]

    private static func shouldDropMissingPartialItem(_ projection: T3ThreadProjection, _ key: T3TurnItem.Key,
                                                     latestLocalTurnOrdinal: Int?) -> Bool {
        if projection.visibleTurnItems.contains(where: { $0.sourceItemId == key.id }) { return false }
        guard let runId = key.runId else {
            return isBelowPartialWindow(projection, key, latestLocalTurnOrdinal: latestLocalTurnOrdinal)
        }
        // Items of an unfinished run are new, not unloaded history.
        if projection.runs.contains(where: { $0.id == runId && unfinishedRunStatuses.contains($0.status) }) { return false }
        if projection.visibleTurnItems.contains(where: {
            $0.visibility == .local && $0.item.key?.runId == runId && ($0.item.key?.ordinal ?? .max) <= key.ordinal
        }) { return false }
        return isBelowPartialWindow(projection, key, latestLocalTurnOrdinal: latestLocalTurnOrdinal)
    }

    private static func isBelowPartialWindow(_ projection: T3ThreadProjection, _ key: T3TurnItem.Key,
                                             latestLocalTurnOrdinal: Int?) -> Bool {
        if let latestLocalTurnOrdinal, key.ordinal <= latestLocalTurnOrdinal { return true }
        let oldest = projection.visibleTurnItems.lazy.filter { $0.visibility == .local }.compactMap { $0.item.key?.ordinal }.min()
        return oldest.map { key.ordinal < $0 } ?? false
    }

    private static func upsertVisibleItem(_ projection: inout T3ThreadProjection, _ item: T3TurnItem, key: T3TurnItem.Key,
                                          partial: Bool, latestLocalTurnOrdinal: Int?) {
        var rows = projection.visibleTurnItems
        // Streamed updates land on the newest rows; search from the end.
        let index = rows.lastIndex { $0.sourceItemId == key.id }
        var next = T3ThreadProjectionVisibleTurnItemsItem(
            item: item, position: 0, sourceItemId: key.id, sourceThreadId: key.threadId, visibility: .local)
        if let index {
            let previous = rows[index]
            if previous.visibility == .local, previous.sourceThreadId == key.threadId {
                if previous.item == item { return }
                if previous.item.key?.ordinal == key.ordinal {
                    next.position = previous.position
                    projection.visibleTurnItems[index] = next
                    return
                }
            }
        }
        if index == nil, partial, shouldDropMissingPartialItem(projection, key, latestLocalTurnOrdinal: latestLocalTurnOrdinal) {
            return
        }
        // The item goes before the first later local row, as if its old row
        // were removed first.
        var insertion = rows.count
        for (candidate, row) in rows.enumerated() where candidate != index && row.visibility == .local {
            guard let other = row.item.key else { continue }
            if other.ordinal > key.ordinal || (other.ordinal == key.ordinal && other.id > key.id) {
                insertion = candidate
                break
            }
        }
        var updated: [T3ThreadProjectionVisibleTurnItemsItem] = []
        updated.reserveCapacity(rows.count + 1)
        for source in rows.indices {
            if source == insertion { updated.append(next) }
            if source != index { updated.append(rows[source]) }
        }
        if insertion == rows.count { updated.append(next) }
        rows = updated
        renumber(&rows)
        projection.visibleTurnItems = rows
    }

    private static func removeVisibleItem(_ projection: inout T3ThreadProjection, id: String) {
        guard let index = projection.visibleTurnItems.firstIndex(where: { $0.sourceItemId == id }) else { return }
        projection.visibleTurnItems.remove(at: index)
        renumber(&projection.visibleTurnItems)
    }

    private static func renumber(_ rows: inout [T3ThreadProjectionVisibleTurnItemsItem]) {
        for position in rows.indices where rows[position].position != position { rows[position].position = position }
    }

    /// T3 compares normalized keys (host, repository, number).
    private static func samePullRequest(_ left: T3ThreadPullRequestLink, _ right: T3ThreadPullRequestLink) -> Bool {
        left.number == right.number && left.host.lowercased() == right.host.lowercased()
            && left.repository.lowercased() == right.repository.lowercased()
    }
}

/// Replaces the row with the same ID (searching from the newest, where streamed
/// updates land) or appends it.
func upsert<T>(_ rows: inout [T], _ row: T, id: (T) -> String) {
    let key = id(row)
    if let index = rows.lastIndex(where: { id($0) == key }) { rows[index] = row } else { rows.append(row) }
}

// MARK: Contract accessors

extension T3DomainEvent {
    struct Envelope {
        let threadId: String
        let occurredAt: String
    }

    /// The fields every domain event carries; nil for an unknown event type.
    var envelope: Envelope? {
        switch self {
        case .threadCreated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .threadArchived(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .threadPullRequestLinkUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .threadVisitRecorded(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .runCreated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .runUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .runBackgroundWorkCancelled(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .runAttemptCreated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .runAttemptUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .nodeUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .subagentUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .providerSessionAttached(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .providerSessionDetached(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .providerThreadUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .providerTurnUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .runtimeRequestUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .messageUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .turnItemUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .planUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .checkpointScopeCreated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .checkpointCaptured(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .checkpointRollbackRequested(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .contextHandoffUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .contextTransferCreated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .contextTransferUpdated(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .runOutputSubmitted(let v): return Envelope(threadId: v.threadId, occurredAt: v.occurredAt)
        case .unknown: return nil
        }
    }

    /// `thread.deleted` arrives as a thread lifecycle event.
    var isThreadDeleted: Bool {
        if case .threadArchived(let value) = self, value.type == .threadDeleted { return true }
        return false
    }
}

extension T3TurnItem {
    /// The fields every turn item carries.
    public struct Key: Equatable, Sendable {
        public let id: String
        public let ordinal: Int
        public let runId: String?
        public let threadId: String
        public let nodeId: String?
    }

    /// Nil for a type this build does not know.
    public var key: Key? {
        switch self {
        case .notification(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .userMessage(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .assistantMessage(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .reasoning(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .proposedPlan(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .todoList(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .userInputRequest(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .fileChange(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .commandExecution(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .fileSearch(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .webSearch(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .approvalRequest(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .checkpoint(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .runInterruptRequest(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .runInterruptResult(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .systemNotice(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .error(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .compaction(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .handoff(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .fork(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .threadCreated(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .secretRequest(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .linkRequest(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .subagent(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .dynamicTool(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .feedbackRequest(let v): return Key(id: v.id, ordinal: v.ordinal, runId: v.runId, threadId: v.threadId, nodeId: v.nodeId)
        case .unknown: return nil
        }
    }

    var isInterruptRequest: Bool {
        if case .runInterruptRequest = self { return true }
        return false
    }
}

extension T3PlanArtifact {
    var planId: String? {
        switch self {
        case .proposedPlan(let v): return v.id
        case .todoList(let v): return v.id
        case .unknown(_, let json):
            if case .object(let fields) = json, case .string(let id)? = fields["id"] { return id }
            return nil
        }
    }
}

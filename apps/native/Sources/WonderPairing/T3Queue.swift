import Foundation

/// A T3 thread's waiting messages as the queue dock lists them, and the
/// commands behind its actions: Edit (`queued-run.edit`), Remove
/// (`queued-run.cancel`), Move earlier/later (`queued-run.reorder`) and Send
/// now (`queued-message.promote-to-steer`).
///
/// T3 keeps a waiting message as a run with status `queued` and its owner
/// message (`packages/client-runtime/src/state/threadWorkflows.ts`,
/// `deriveThreadQueueWorkflowState`, at t3code@24e77473). Deliveries T3 makes
/// by itself (an agent task's completion, a notification) wait in the same
/// queue but are not the owner's to change, so they are not listed. The
/// phone's allow-list has no `queued-run.start` or `queue.resume`, so a
/// held queue is not started from the phone.
public enum T3Queue {
    /// The owner's queued messages in delivery order. Each item's `id` is the
    /// queued run's ID and its `clientMessageId` the message's T3 ID, which is
    /// the conversation row the dock stands in for.
    public static func items(_ projection: T3ThreadProjection) -> [QueuedMessage] {
        let messages = Dictionary(projection.messages.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
        return queuedRuns(projection).map { run in
            let message = messages[run.userMessageId]
            return QueuedMessage(id: run.id, clientMessageId: run.userMessageId, body: message?.text ?? "Queued message",
                                 revision: 0, attachmentIds: message?.attachments.compactMap(T3Projection.attachmentID) ?? [])
        }
    }

    /// T3's delivery order of the owner's queued runs.
    public static func queuedRuns(_ projection: T3ThreadProjection) -> [T3Run] {
        let automatic = Set(projection.messages.filter { $0.delegatedCompletion != nil || $0.notification != nil }.map(\.id))
        return projection.runs.filter { $0.status == .queued && !automatic.contains($0.userMessageId) }
            .sorted { ($0.queuePosition ?? $0.ordinal, $0.ordinal) < ($1.queuePosition ?? $1.ordinal, $1.ordinal) }
    }

    /// The run that is working now (`resolveActiveThreadRun`): the newest one
    /// preparing, starting, running or waiting. Queued runs are not active.
    public static func activeRun(_ projection: T3ThreadProjection) -> T3Run? {
        projection.runs.sorted { $0.ordinal < $1.ordinal }.last {
            switch $0.status {
            case .preparing, .starting, .running, .waiting: true
            default: false
            }
        }
    }

    /// The run Send now puts a queued message into, or nil when T3 would not
    /// take it: T3's `canPromoteToSteer`, the active run running and, where the
    /// thread names its provider session, that session able to steer.
    public static func steerTarget(_ projection: T3ThreadProjection) -> String? {
        guard let run = activeRun(projection), run.status == .running else { return nil }
        if let turns = providerSession(projection, active: run)?.capabilities.turns,
           !turns.supportsActiveSteering, !turns.supportsSteeringByInterruptRestart { return nil }
        if run.activeAttemptId != nil, !projection.providerTurns.isEmpty,
           !projection.providerTurns.contains(where: { $0.runAttemptId == run.activeAttemptId && $0.status == .running }) {
            return nil
        }
        return run.id
    }

    /// `resolveThreadProviderSession`: the active run's provider thread's
    /// session, else the newest session still open.
    static func providerSession(_ projection: T3ThreadProjection, active: T3Run?) -> T3ProviderSession? {
        let threadId = active?.providerThreadId ?? projection.thread.activeProviderThreadId
        let attached = projection.providerThreads.first { $0.id == threadId }
            ?? projection.providerThreads.first { $0.appThreadId == projection.thread.id && $0.providerSessionId != nil }
        if let session = attached?.providerSessionId { return projection.providerSessions.first { $0.id == session } }
        return projection.providerSessions.last { $0.status != .stopped && $0.status != .error }
    }

    /// The run `queued` moves in front of when it goes `offset` places (-1
    /// earlier, +1 later), as `queued-run.reorder` reads `beforeRunId`: nil
    /// is the end of the queue. Nil when the move would leave the list.
    public static func reorderTarget(_ items: [QueuedMessage], moving id: String, by offset: Int) -> String?? {
        guard let from = items.firstIndex(where: { $0.id == id }), items.indices.contains(from + offset) else { return nil }
        let without = items.filter { $0.id != id }
        let to = from + offset
        return .some(to < without.count ? without[to].id : nil)
    }

    // MARK: Commands

    public static func edit(threadId: String, runId: String, text: String, commandId: String) -> T3Command {
        .queuedRunEdit(T3CommandQueuedRunEdit(commandId: commandId, runId: runId, text: text, threadId: threadId,
                                              type: "queued-run.edit"))
    }

    public static func cancel(threadId: String, runId: String, commandId: String) -> T3Command {
        .queuedRunCancel(T3CommandQueuedRunCancel(commandId: commandId, runId: runId, threadId: threadId,
                                                  type: "queued-run.cancel"))
    }

    public static func reorder(threadId: String, runId: String, beforeRunId: String?, commandId: String) -> T3Command {
        .queuedRunReorder(T3CommandQueuedRunReorder(beforeRunId: beforeRunId, commandId: commandId, runId: runId,
                                                    threadId: threadId, type: "queued-run.reorder"))
    }

    public static func promote(threadId: String, queuedRunId: String, targetRunId: String, commandId: String) -> T3Command {
        .queuedMessagePromoteToSteer(T3CommandQueuedMessagePromoteToSteer(
            commandId: commandId, queuedRunId: queuedRunId, targetRunId: targetRunId, threadId: threadId,
            type: "queued-message.promote-to-steer"))
    }
}

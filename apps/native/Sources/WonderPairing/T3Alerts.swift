import Foundation

/// Replies that ended between two readings of T3's chat list, for the in-app
/// banners other chats raise (`InAppAlertQueue.receiveReplyEnded`). T3's
/// shell says when a thread stops working and how its run ended; the phone
/// has no event stream for chats it has not opened.
public enum T3Alerts {
    public struct Ended: Equatable, Sendable {
        public let conversation: String
        /// The run that ended, so the same end alerts once.
        public let key: String
        public let failed: Bool
        /// The agent's last words, when the run finished with a reply.
        public let reply: String?
        public let occurredAt: String?
    }

    /// Threads that were working in `before` and in `after` have finished or
    /// failed. A stopped or cancelled run is the owner's doing and does not
    /// alert; nor does a thread that was not known working (the first read).
    public static func ended(before: [T3ThreadShell], after: [T3ThreadShell]) -> [Ended] {
        let working = Set(before.filter(T3Projection.isWorking).map(\.id))
        guard !working.isEmpty else { return [] }
        return after.compactMap { thread in
            guard working.contains(thread.id), thread.archivedAt == nil, thread.deletedAt == nil,
                  !T3Projection.isWorking(thread) else { return nil }
            let failed: Bool
            switch thread.status {
            case .completed: failed = false
            case .failed: failed = true
            default: return nil
            }
            let reply = thread.latestVisibleMessage.flatMap { $0.role == .assistant && !$0.text.isEmpty ? $0.text : nil }
            return Ended(conversation: thread.id, key: thread.latestRunId ?? thread.updatedAt, failed: failed,
                         reply: failed ? nil : reply, occurredAt: thread.latestRunCompletedAt ?? thread.updatedAt)
        }
    }
}

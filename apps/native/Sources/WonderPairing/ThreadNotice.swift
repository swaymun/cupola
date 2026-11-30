import Foundation

/// A line in a conversation that is not the agent's work: a notice from the
/// computer, a fork, a chat the agent started, a secret or link it asked for,
/// and the owner's answers to its questions. One quiet row in the timeline,
/// like a background task's report; a reason or the answers show under it.
///
/// T3Projection writes these as `threadNotice` items (`kind`, `outcome`,
/// `detail`, `threadId` in the payload, the line in the text).
public struct ThreadNotice: Equatable, Sendable {
    public static let itemType = "threadNotice"

    public enum Kind: String, Sendable { case notice, fork, chatCreated, secret, link, answers }
    /// Where a request stands. Lines that are not requests are `done`.
    public enum Outcome: String, Sendable { case waiting, done, declined, failed, ended }

    public let kind: Kind
    public let outcome: Outcome
    public let title: String
    /// The agent's reason for a request, or each question with its answer.
    public let detail: String?
    /// The chat a fork or a started chat is.
    public let threadId: String?

    public var symbol: String {
        switch (kind, outcome) {
        case (.notice, _): "info.circle"
        case (.fork, _): "arrow.triangle.branch"
        case (.chatCreated, _): "bubble.left.and.bubble.right"
        case (.secret, .waiting): "lock"
        case (.link, .waiting): "link"
        case (.answers, .waiting): "questionmark.bubble"
        case (.answers, .done): "checkmark.bubble"
        case (_, .done): "checkmark"
        case (_, .failed): "xmark"
        case (_, .declined), (_, .ended): "minus"
        }
    }

    /// Read aloud: the line, then its reason or answers.
    public var accessibilityLabel: String {
        guard let detail else { return title }
        return title + ". " + detail.replacingOccurrences(of: "\n\n", with: ". ").replacingOccurrences(of: "\n", with: ": ")
    }

    static func payload(_ kind: Kind, outcome: Outcome = .done, detail: String? = nil,
                        thread: String? = nil) -> [String: ThreadValue] {
        var payload: [String: ThreadValue] = ["kind": .string(kind.rawValue), "outcome": .string(outcome.rawValue)]
        if let detail = detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty { payload["detail"] = .string(detail) }
        if let thread { payload["threadId"] = .string(thread) }
        return payload
    }

    init?(_ item: ReadItem) {
        guard item.type == Self.itemType, let kind = item.payload?["kind"]?.string.flatMap(Kind.init(rawValue:)) else { return nil }
        self.kind = kind
        outcome = item.payload?["outcome"]?.string.flatMap(Outcome.init(rawValue:)) ?? .done
        let text = item.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        title = text.isEmpty ? "Notice" : text
        detail = item.payload?["detail"]?.string
        threadId = item.payload?["threadId"]?.string
    }
}

extension ReadRow {
    public var isThreadNotice: Bool { !isUser && item?.type == ThreadNotice.itemType }
    public var threadNotice: ThreadNotice? { isThreadNotice ? item.flatMap(ThreadNotice.init) : nil }
}

import Foundation
public struct QueuedMessage: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let clientMessageId: String
    public let body: String
    public let revision: Int
    public let attachmentIds: [String]
    public var codexSkills: [CodexSkillSelection]? = nil
}

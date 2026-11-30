import Foundation

/// The agent a conversation runs on. The four known agents have their own
/// marks and capabilities; a host may list a thread on an agent this app does
/// not know yet, which stays `.other` with the host's name, never Codex.
public enum AgentFamily: RawRepresentable, Hashable, Codable, CaseIterable, Sendable, Identifiable {
    case codex, claude, opencode, cursor
    /// An agent this app does not know, by the host's name for it.
    case other(String)
    /// The agents this app can start and configure; `.other` is only listed.
    public static let allCases: [AgentFamily] = [.codex, .claude, .opencode, .cursor] // provider identity: host names
    /// A known agent only: settings, links and fixtures name one of those.
    public init?(rawValue: String) {
        guard let known = Self.allCases.first(where: { $0.rawValue == rawValue }) else { return nil }
        self = known
    }
    public var rawValue: String {
        switch self { // provider identity: host names
        case .codex: "codex" // provider identity
        case .claude: "claude" // provider identity
        case .opencode: "opencode" // provider identity
        case .cursor: "cursor" // provider identity
        case .other(let name): name
        }
    }
    public var id: String { rawValue }
    public var title: String {
        switch self { // provider identity: names
        case .codex: "Codex" // provider identity
        case .claude: "Claude" // provider identity
        case .opencode: "OpenCode" // provider identity
        case .cursor: "Cursor" // provider identity
        case .other(let name): name.prefix(1).uppercased() + name.dropFirst()
        }
    }
    /// False for an agent this app does not know: it is listed, never started
    /// or configured from here.
    public var isKnown: Bool { if case .other = self { false } else { true } }
    /// The family the host sent. A host that sends none predates Claude, so the
    /// conversation is Codex; the family is never read from a model id.
    public init(host value: String?) { // provider identity
        guard let value, !value.isEmpty else { self = .codex; return } // provider identity
        self = AgentFamily(rawValue: value) ?? .other(value)
    }
    public init(from decoder: Decoder) throws {
        self.init(host: try decoder.singleValueContainer().decode(String.self))
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// Durable request identity and payload live together: retries reuse both.
public struct ManagementDraft: Codable, Equatable, Sendable {
    public var requestId = UUID().uuidString
    public var values: [String: String] = [:]
    public init() {}
}
public struct ManagementDraftStore {
    public let host: String
    public let defaults: UserDefaults
    public init(host: String, defaults: UserDefaults = .standard) { self.host = host; self.defaults = defaults }
    private var prefix: String { "wonder.management." + Data(host.utf8).base64EncodedString() + "." }
    public func load(_ key: String) -> ManagementDraft? {
        defaults.data(forKey: prefix + key).flatMap { try? JSONDecoder().decode(ManagementDraft.self, from: $0) }
    }
    public func save(_ draft: ManagementDraft, key: String) throws { defaults.set(try JSONEncoder().encode(draft), forKey: prefix + key) }
    public func remove(_ key: String) { defaults.removeObject(forKey: prefix + key) }
    public func removeAll() { for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) { defaults.removeObject(forKey: key) } }
}

public struct MacLocationPage: Decodable, Sendable {
    public struct Entry: Decodable, Identifiable, Sendable {
        public let name: String
        public let path: String
        public let isDirectory: Bool
        public var id: String { path + "\u{0}" + name }
        public init(name: String, path: String, isDirectory: Bool) { self.name = name; self.path = path; self.isDirectory = isDirectory }
    }
    public let path: String
    public let parentPath: String?
    public let entries: [Entry]
    public let nextOffset: Int?
    public init(path: String, parentPath: String?, entries: [Entry], nextOffset: Int?) {
        self.path = path; self.parentPath = parentPath; self.entries = entries; self.nextOffset = nextOffset
    }
}

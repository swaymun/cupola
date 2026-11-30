import Foundation

/// The agent settings Settings › Agents shows on a computer that serves T3,
/// read from T3's own server settings and written with `server.updateSettings`
/// (T3's keys; Cupola keeps no copy):
/// - New chats: `defaultRuntimeMode`, `defaultThreadEnvMode`, `newWorktreesStartFromOrigin`;
/// - Keep working: `autoResumeLimitedThreads`, `snoozeLimitedThreads`,
///   `continueThreadsAfterServerUpdate`, `sidebarAutoSettleOnMerge`,
///   `sidebarAutoSettleAfterDays`, `sidebarAutoSettleKeepPullRequests`.
///
/// A missing key reads as T3's own default (`packages/contracts/src/settings.ts`
/// at t3code@24e77473), so the page shows what the computer does.
public struct T3AgentSettings: Equatable, Sendable {
    public var runtimeMode: T3RuntimeMode
    /// `defaultThreadEnvMode`: nil inherits the Project's `t3.json`, then the checkout.
    public var workspace: T3ThreadEnvMode?
    public var startFromRemote: Bool
    public var resumeAfterLimits: Bool
    public var snoozeLimited: Bool
    public var continueAfterRestart: Bool
    public var settleOnMerge: Bool
    /// Days idle before a chat settles; nil is off.
    public var settleAfterDays: Int?
    public var keepPullRequests: Bool
    /// Dot paths an administrator's policy locks (`managedPolicy.lockedSettings`).
    public var locked: Set<String>
    /// Who manages them (`managedPolicy.organization`).
    public var managedBy: String?

    public init(runtimeMode: T3RuntimeMode = .fullAccess, workspace: T3ThreadEnvMode? = nil, startFromRemote: Bool = true,
                resumeAfterLimits: Bool = false, snoozeLimited: Bool = false, continueAfterRestart: Bool = true,
                settleOnMerge: Bool = true, settleAfterDays: Int? = 7, keepPullRequests: Bool = false,
                locked: Set<String> = [], managedBy: String? = nil) {
        self.runtimeMode = runtimeMode; self.workspace = workspace; self.startFromRemote = startFromRemote
        self.resumeAfterLimits = resumeAfterLimits; self.snoozeLimited = snoozeLimited
        self.continueAfterRestart = continueAfterRestart; self.settleOnMerge = settleOnMerge
        self.settleAfterDays = settleAfterDays; self.keepPullRequests = keepPullRequests
        self.locked = locked; self.managedBy = managedBy
    }

    /// The idle days T3 accepts (`MIN/MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS`) the page offers.
    public static let settleDayChoices = [1, 3, 7, 14, 30]
    public static let settleDayRange = 1...90

    /// Whether the owner can change `key` (T3's `isManagedSettingPath`).
    public func isLocked(_ key: Key) -> Bool {
        locked.contains { $0 == key.rawValue || $0.hasPrefix(key.rawValue + ".") || key.rawValue.hasPrefix($0 + ".") }
    }

    /// The settings this page writes, by T3's key.
    public enum Key: String, CaseIterable, Sendable {
        case runtimeMode = "defaultRuntimeMode"
        case workspace = "defaultThreadEnvMode"
        case startFromRemote = "newWorktreesStartFromOrigin"
        case resumeAfterLimits = "autoResumeLimitedThreads"
        case snoozeLimited = "snoozeLimitedThreads"
        case continueAfterRestart = "continueThreadsAfterServerUpdate"
        case settleOnMerge = "sidebarAutoSettleOnMerge"
        case settleAfterDays = "sidebarAutoSettleAfterDays"
        case keepPullRequests = "sidebarAutoSettleKeepPullRequests"
    }

    /// Reads T3's `ServerSettings` (or a client-redacted copy); unknown or
    /// missing values read as T3's defaults.
    public init(settings: T3JSON, policy: T3JSON? = nil) {
        self.init()
        guard case .object(let fields) = settings else { return }
        func bool(_ key: Key) -> Bool? { if case .bool(let value)? = fields[key.rawValue] { return value }; return nil }
        if case .string(let mode)? = fields[Key.runtimeMode.rawValue] {
            let parsed = T3RuntimeMode(rawValue: mode)
            if case .unknown = parsed {} else { runtimeMode = parsed }
        }
        if case .string(let mode)? = fields[Key.workspace.rawValue] {
            let parsed = T3ThreadEnvMode(rawValue: mode)
            if case .unknown = parsed {} else { workspace = parsed }
        }
        startFromRemote = bool(.startFromRemote) ?? startFromRemote
        resumeAfterLimits = bool(.resumeAfterLimits) ?? resumeAfterLimits
        snoozeLimited = bool(.snoozeLimited) ?? snoozeLimited
        continueAfterRestart = bool(.continueAfterRestart) ?? continueAfterRestart
        settleOnMerge = bool(.settleOnMerge) ?? settleOnMerge
        keepPullRequests = bool(.keepPullRequests) ?? keepPullRequests
        switch fields[Key.settleAfterDays.rawValue] {
        case .null?: settleAfterDays = nil
        case .number(let days)? where days.isFinite: settleAfterDays = Int(days.rounded())
        default: break
        }
        if case .object(let summary)? = policy {
            if case .array(let paths)? = summary["lockedSettings"] {
                locked = Set(paths.compactMap { if case .string(let path) = $0 { return path }; return nil })
            }
            if case .string(let organization)? = summary["organization"] { managedBy = organization }
        }
    }

    // MARK: Words

    /// The root's New chats summary: the permission new chats start with.
    public var newChatsSummary: String { T3ThreadModes.title(runtimeMode) }
    /// The root's Keep working summary.
    public var keepWorkingSummary: String { resumeAfterLimits ? "Resume on" : snoozeLimited ? "Wait on" : "Off" }

    public static func workspaceTitle(_ mode: T3ThreadEnvMode?) -> String {
        switch mode {
        case .worktree: "New worktree"
        default: "This checkout"
        }
    }

    public static func workspaceDetail(_ mode: T3ThreadEnvMode?) -> String {
        switch mode {
        case .worktree: "Each chat works in a worktree of its own, so its changes stay apart from yours."
        default: "Chats work in the Project’s folder, beside your own changes."
        }
    }

    public static func settleTitle(_ days: Int?) -> String {
        guard let days else { return "Off" }
        return days == 1 ? "1 day" : "\(days) days"
    }

    /// A failed write in plain words: who manages a locked setting, or that
    /// the computer couldn't save it (T3's `ServerSettingsError`).
    public static func failure(_ error: Error, computer: String) -> String {
        struct SettingsError: Decodable { let operation: String?; let managedBy: String? }
        if case .failure(let failure)? = error as? T3RPCError, failure.tag == "ServerSettingsError" {
            let detail = try? failure.decode(SettingsError.self)
            if detail?.operation == "write-managed-setting" {
                return "\(detail?.managedBy ?? "Your organization") manages this setting, so it can’t be changed."
            }
            return "\(computer) couldn’t save that setting. Try again."
        }
        return T3ProviderSetupCalls.failure(error, computer: computer)
    }

    /// The change's `server.updateSettings` payload.
    public static func update(_ key: Key, _ value: T3JSON) -> Update { Update(patch: [key.rawValue: value]) }

    /// `server.updateSettings`'s payload: a settings patch and no provider change.
    public struct Update: Encodable, Equatable, Sendable {
        public let patch: [String: T3JSON]
    }

    /// This value with one patch applied, as the page shows it until T3 answers.
    public func applying(_ update: Update) -> T3AgentSettings {
        guard case .object(var fields) = encoded else { return self }
        for (key, value) in update.patch { fields[key] = value }
        var next = T3AgentSettings(settings: .object(fields))
        next.locked = locked; next.managedBy = managedBy
        return next
    }

    /// The keys this page owns, as T3 writes them.
    public var encoded: T3JSON {
        var fields: [String: T3JSON] = [
            Key.runtimeMode.rawValue: .string(runtimeMode.rawValue),
            Key.startFromRemote.rawValue: .bool(startFromRemote),
            Key.resumeAfterLimits.rawValue: .bool(resumeAfterLimits),
            Key.snoozeLimited.rawValue: .bool(snoozeLimited),
            Key.continueAfterRestart.rawValue: .bool(continueAfterRestart),
            Key.settleOnMerge.rawValue: .bool(settleOnMerge),
            Key.settleAfterDays.rawValue: settleAfterDays.map { .number(Double($0)) } ?? .null,
            Key.keepPullRequests.rawValue: .bool(keepPullRequests),
        ]
        if let workspace { fields[Key.workspace.rawValue] = .string(workspace.rawValue) }
        return .object(fields)
    }
}

/// T3's server settings from `subscribeServerConfig`: the first snapshot's
/// `config.settings` (with `config.managedPolicy`), then each `settingsUpdated`.
/// Other items read as `.other`.
public enum T3AgentSettingsEvent: Decodable, Sendable, Equatable {
    /// `policy` is nil on `settingsUpdated`, which does not carry it: keep the last.
    case settings(T3AgentSettings, policyKnown: Bool)
    case other

    private enum Keys: String, CodingKey { case type, config, payload }
    private struct Holder: Decodable { let settings: T3JSON?; let managedPolicy: T3JSON? }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        switch try container.decodeIfPresent(String.self, forKey: .type) {
        case "snapshot":
            guard let holder = try? container.decode(Holder.self, forKey: .config), let settings = holder.settings else { self = .other; return }
            self = .settings(T3AgentSettings(settings: settings, policy: holder.managedPolicy), policyKnown: true)
        case "settingsUpdated":
            guard let holder = try? container.decode(Holder.self, forKey: .payload), let settings = holder.settings else { self = .other; return }
            self = .settings(T3AgentSettings(settings: settings), policyKnown: false)
        default: self = .other
        }
    }
}

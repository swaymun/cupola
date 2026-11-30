import Foundation

/// The agents a computer that serves T3 offers for a new chat, read from
/// T3's server config (`subscribeServerConfig`: a snapshot of
/// `server.getConfig`, then `providerStatuses` whenever a provider changes).
///
/// `providers` is every provider T3 lists that is turned on, ACP agents
/// included, in T3's order: what New chat and the composer offer (T3's own
/// picker leaves the others out too). `all` adds the ones turned off, which
/// Settings lists so they can be turned on. A provider that can't start a chat
/// now stays listed with the reason in plain words, so the picker never hides
/// why an agent is missing.
public struct T3ProviderCatalog: Equatable, Sendable {
    public struct Provider: Equatable, Sendable, Identifiable {
        /// T3's provider instance, which is also the chat's agent on the phone.
        public let instanceId: String
        /// T3's driver kind ("claudeAgent", "codex", "acpRegistry", …).
        public let driver: String
        public let family: AgentFamily
        public let name: String
        /// An agent installed from the ACP registry.
        public let isACP: Bool
        /// T3's accent for this instance, as `#rrggbb`; nil when none is set.
        public let accentColor: String?
        /// Up to two letters for a provider without bundled artwork.
        public let initials: String
        /// Why a chat can't start on it now; nil when it can.
        public let unavailableReason: String?
        /// The permission modes it supports, safest first.
        public let runtimeModes: [String]
        public let models: [AgentOptions.Model]
        /// The account limits T3 last read for it (`usageLimits`); nil when T3 reads none.
        public var usageLimits: T3ServerProviderUsageLimits? = nil
        /// The signed-in account T3 names, for the owner to recognise it.
        public var accountEmail: String? = nil
        /// Settings' view of it: one status word, its account and what the phone can set up.
        public var setup: T3ProviderSetupState = T3ProviderSetupState()
        /// Every model T3 lists for it, hidden ones included, with their effort and speed choices.
        public var settingsModels: [T3ProviderSettingsModel] = []
        /// False when it is turned off in T3's settings (T3 ships most built-in ones off).
        public var enabled = true
        public var id: String { instanceId }
        public var isAvailable: Bool { unavailableReason == nil }
    }

    /// The providers that are turned on: New chat's and the composer's.
    public let providers: [Provider]
    /// Every provider T3 lists, the ones turned off included: Settings › Providers.
    public let all: [Provider]

    public init(providers: [Provider]) {
        all = providers
        self.providers = providers.filter(\.enabled)
    }

    /// `computer` is the computer's name, for the reasons ("Signed out on Studio").
    /// `hiddenModels` is T3's `providerModelPreferences[instance].hiddenModels`:
    /// models the owner hid stay in Settings but leave New chat's picker.
    /// `defaultModel` is T3's `defaultModelSelection`: its model is its
    /// provider's default, with its effort and speed.
    public init(_ snapshots: [T3ServerProvider?], computer: String, hiddenModels: [String: [String]] = [:],
                defaultModel: T3DefaultModel? = nil) {
        self.init(providers: snapshots.compactMap { $0 }.map {
            Self.provider($0, computer: computer, hidden: Set(hiddenModels[$0.instanceId] ?? []),
                          defaultModel: defaultModel?.instanceId == $0.instanceId ? defaultModel : nil)
        })
    }

    /// Any provider T3 lists, turned on or not.
    public func provider(instanceId: String) -> Provider? { all.first { $0.instanceId == instanceId } }

    public func provider(_ family: AgentFamily?) -> Provider? {
        guard let family else { return nil }
        return providers.first { $0.family == family }
    }

    /// A family's provider for Settings, which also opens one that is turned off.
    public func settingsProvider(_ family: AgentFamily) -> Provider? { all.first { $0.family == family } }

    public var families: [AgentFamily] { providers.map(\.family) }

    /// Why a message to a chat on `family` with `model` (T3's slug) would not
    /// run on the computer, in the composer's words; nil when it would or
    /// when T3 does not list the provider (T3 then decides). A signed-out
    /// provider comes first: signing in may also bring its models back.
    public func sendIssue(family: AgentFamily?, model: String?, computer: String) -> String? {
        guard let provider = provider(family) else { return nil }
        if provider.setup.status == .signIn {
            return "\(provider.name) is signed out. Sign in to \(provider.name) on \(computer), then try again."
        }
        let slug = model.map { $0.hasPrefix(provider.family.rawValue + ":") ? String($0.dropFirst(provider.family.rawValue.count + 1)) : $0 }
        if let slug, !slug.isEmpty, !provider.models.isEmpty, !provider.models.contains(where: { $0.id == slug }) {
            return "This model is no longer available on \(computer). Choose another model."
        }
        return nil
    }

    /// The models as the picker reads them: each tagged with its provider's agent.
    public var options: AgentOptions {
        AgentOptions(models: providers.flatMap(\.models), timezone: nil, allowedApprovalPolicies: [])
    }

    // MARK: Reading T3's records

    static func provider(_ snapshot: T3ServerProvider, computer: String, hidden: Set<String> = [],
                         defaultModel: T3DefaultModel? = nil) -> Provider {
        let family = T3Projection.family(snapshot.instanceId)
        let name = displayName(snapshot)
        // T3 never hides every model: with all hidden, the picker keeps them all (as T3's own does).
        let hides = snapshot.models.contains { !hidden.contains($0.slug) }
        let settingsModels = snapshot.models.map { T3ProviderSettingsModel($0, hidden: hidden.contains($0.slug)) }
        // The owner's default model on this provider, when T3 still lists it.
        let chosen = defaultModel.flatMap { choice in settingsModels.contains { $0.id == choice.model } ? choice : nil }
        let models = zip(snapshot.models, settingsModels).map { model, choices in
            // The effort and speed T3 describes for the model (`optionDescriptors`), as the composer's choices.
            let mine = chosen?.model == model.slug ? chosen : nil
            return AgentOptions.Model(
                agentFamily: family.rawValue, id: model.slug, displayName: model.name, hidden: hides && hidden.contains(model.slug),
                reasoningEfforts: choices.efforts.map { AgentOptions.Choice(id: $0.id, label: $0.label, description: nil) },
                serviceTiers: choices.speeds.isEmpty ? nil : choices.speeds.map { AgentOptions.Choice(id: $0.id, label: $0.label, description: nil) },
                defaultServiceTier: mine?.speed.flatMap { speed in choices.speeds.contains { $0.id == speed } ? speed : nil } ?? choices.defaultSpeed,
                defaultReasoningEffort: mine?.effort.flatMap { effort in choices.efforts.contains { $0.id == effort } ? effort : nil } ?? choices.defaultEffort,
                isDefault: chosen.map { $0.model == model.slug } ?? model.isDefault)
        }
        let modes = (snapshot.supportedRuntimeModes ?? []).compactMap { $0?.rawValue }
        return Provider(instanceId: snapshot.instanceId, driver: snapshot.driver, family: family, name: name,
                        isACP: snapshot.driver == "acpRegistry", accentColor: accent(snapshot.accentColor),
                        initials: initials(name), unavailableReason: reason(snapshot, name: name, computer: computer),
                        runtimeModes: T3Permissions.order(modes.isEmpty ? defaultModes : modes), models: models,
                        usageLimits: snapshot.usageLimits, accountEmail: snapshot.auth.email?.trimmingCharacters(in: .whitespaces).nonEmpty,
                        setup: T3ProviderSetupState(snapshot), settingsModels: settingsModels, enabled: snapshot.enabled)
    }

    /// T3 assumes every mode when a provider does not say.
    static let defaultModes = ["approval-required", "auto-accept-edits", "auto", "full-access"]

    /// T3's names for its built-in drivers; an instance's own name wins.
    static let driverNames = [ // provider identity: T3's driver names
        "claudeAgent": "Claude", "codex": "Codex", "cursor": "Cursor", "opencode": "OpenCode", // provider identity
        "grok": "Grok", "kiro": "Kiro", "pi": "Pi", "muse": "Muse Code", "fx": "fx", // provider identity
        "antigravity": "Antigravity", "acpRegistry": "ACP agent", // provider identity
    ]

    /// T3's rule (`resolveProviderInstanceDisplayName`): the instance's own
    /// name when it differs from the driver's, else a named second instance's
    /// id in words, else the driver's name.
    static func displayName(_ snapshot: T3ServerProvider) -> String {
        let own = snapshot.displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let kind = driverNames[snapshot.driver] ?? words(snapshot.driver)
        if !own.isEmpty, own != kind { return own }
        if snapshot.instanceId != snapshot.driver {
            let named = words(snapshot.instanceId)
            if !named.isEmpty { return named }
        }
        return own.isEmpty ? kind : own
    }

    static func words(_ slug: String) -> String {
        var spaced = ""
        for character in slug {
            if character == "_" || character == "-" || character == "." { spaced.append(" "); continue }
            if character.isUppercase, let last = spaced.last, last.isLowercase { spaced.append(" ") }
            spaced.append(character)
        }
        return spaced.split(separator: " ").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }

    static func initials(_ name: String) -> String {
        let parts = name.split { !$0.isLetter && !$0.isNumber }
        let letters = parts.count > 1 ? parts.prefix(2).compactMap(\.first) : Array(parts.first?.prefix(2) ?? "")
        return String(letters).uppercased()
    }

    static func accent(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespaces).lowercased(), value.count == 7, value.hasPrefix("#"),
              value.dropFirst().allSatisfy(\.isHexDigit) else { return nil }
        return value
    }

    /// In the order T3's own picker checks: unavailable to this build or
    /// policy, not installed, signed out, then not ready.
    static func reason(_ snapshot: T3ServerProvider, name: String, computer: String) -> String? {
        let message = snapshot.message?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        if !snapshot.enabled { return "Turned off on \(computer). Turn it on in Settings." }
        if snapshot.availability == .unavailable {
            return snapshot.unavailableReason?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
                ?? "Not available on \(computer)."
        }
        if !snapshot.installed { return "Not installed on \(computer)." }
        if snapshot.auth.status == .unauthenticated { return "Signed out. Sign in to \(name) on \(computer)." }
        switch snapshot.status {
        case .ready:
            return snapshot.models.isEmpty ? "No models available on \(computer)." : nil
        case .warning:
            return message ?? "Still checking on \(computer). Try again in a moment."
        case .error, .disabled, .unknown:
            return message ?? "Not working on \(computer) right now."
        }
    }
}

/// A provider's account limits as T3 reports them on its provider snapshot
/// (`ServerProvider.usageLimits`, kept fresh by T3's own probes), for the
/// phone's Usage page and its limit gate. Replaces Cupola's account-usage route.
public struct T3UsageLimits: Equatable, Sendable {
    public struct Window: Equatable, Sendable {
        public let id: String
        public let label: String
        public let usedPercent: Double
        public let windowDurationMins: Int?
        public let resetsAt: Date?
    }
    public enum Read: Equatable, Sendable {
        /// The windows T3 read, with when.
        case limits(T3UsageLimits)
        /// T3 cannot read limits for this provider at all.
        case unsupported
        /// T3's last probe failed (signed out, offline); its message if any.
        case unavailable(String?)
    }

    public let checkedAt: Date?
    public let windows: [Window]
    public let accountEmail: String?

    /// Nil when T3 reports nothing for the provider (no Usage entry for it).
    public static func read(_ provider: T3ProviderCatalog.Provider?) -> Read? {
        guard let provider, let limits = provider.usageLimits else { return nil }
        if let unavailable = limits.unavailable {
            if case .unsupported = unavailable.reason { return .unsupported }
            // T3 keeps the last good bars after a failed probe; show them when there are any.
            if limits.windows.compactMap({ $0 }).isEmpty { return .unavailable(unavailable.message) }
        }
        let windows = limits.windows.compactMap { $0 }.map { window in
            Window(id: window.id, label: window.label, usedPercent: percent(window.usedPercent),
                   windowDurationMins: window.windowDurationMins, resetsAt: window.resetsAt.flatMap(date))
        }
        return .limits(T3UsageLimits(checkedAt: date(limits.checkedAt), windows: windows, accountEmail: provider.accountEmail))
    }

    static func percent(_ value: T3SidebarAutoSettleAfterDays) -> Double {
        if case .double(let number) = value { return min(max(number, 0), 100) }
        return 0
    }

    static func date(_ iso: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    }
}

/// The part of T3's `subscribeServerConfig` stream the picker reads: the
/// providers of the first snapshot and of every `providerStatuses` change.
/// Decoding only this keeps a newer server's other config fields (keybindings,
/// settings, themes) from failing the picker.
public enum T3ProviderConfigEvent: Decodable, Sendable, Equatable {
    case providers([T3ServerProvider?])
    case other

    private struct Providers: Decodable { let providers: [T3ServerProvider?] }
    private enum Keys: String, CodingKey { case type, config, payload }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        switch try container.decodeIfPresent(String.self, forKey: .type) {
        case "snapshot": self = .providers(try container.decode(Providers.self, forKey: .config).providers)
        case "providerStatuses": self = .providers(try container.decode(Providers.self, forKey: .payload).providers)
        default: self = .other
        }
    }

    /// One stream item read provider by provider: a provider this build
    /// cannot read is left out with its error in `unreadable`, so the others
    /// still reach the picker. Throws only when the item itself is unreadable.
    public static func read(_ item: Data) throws -> (event: T3ProviderConfigEvent, unreadable: [String]) {
        let lenient = try JSONDecoder().decode(Lenient.self, from: item)
        guard let elements = lenient.elements else { return (.other, []) }
        return (.providers(elements.map(\.provider)), elements.compactMap(\.error))
    }

    private struct Lenient: Decodable {
        struct Element: Decodable {
            let provider: T3ServerProvider?
            let error: String?
            init(from decoder: any Decoder) throws {
                do { provider = try decoder.singleValueContainer().decode(T3ServerProvider?.self); error = nil }
                catch { provider = nil; self.error = String(describing: error) }
            }
        }
        struct Holder: Decodable { let providers: [Element] }
        let elements: [Element]?
        init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: Keys.self)
            switch try container.decodeIfPresent(String.self, forKey: .type) {
            case "snapshot": elements = try container.decode(Holder.self, forKey: .config).providers
            case "providerStatuses": elements = try container.decode(Holder.self, forKey: .payload).providers
            default: elements = nil
            }
        }
    }

    public static let tag = "subscribeServerConfig"
    /// Leaves out per-folder snapshots, skills and commands, which the picker does not read.
    public static let payload = ["workspaceSnapshotsOnDemand": true, "providerCatalogsOnDemand": true]
}

/// T3's permission modes, in the order and words the composer shows.
public enum T3Permissions {
    public static func order(_ modes: [String]) -> [String] {
        let known = ["approval-required", "auto-accept-edits", "auto", "full-access"]
        return modes.enumerated().sorted { left, right in
            let (a, b) = (known.firstIndex(of: left.element) ?? known.count, known.firstIndex(of: right.element) ?? known.count)
            return a == b ? left.offset < right.offset : a < b
        }.map(\.element)
    }
    public static func title(_ mode: String) -> String {
        switch mode {
        case "approval-required": "Supervised"
        case "auto-accept-edits": "Auto-accept edits"
        case "auto": "Auto"
        case "full-access": "Full access"
        default: mode
        }
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

/// What the computer's T3 server says it can do, from the first
/// `subscribeServerConfig` item (`config.environment.capabilities`, T3's
/// `ExecutionEnvironmentDescriptor`). Only the snapshot carries it; later
/// items read as `.other` and the last answer stays.
public enum T3EnvironmentEvent: Decodable, Sendable, Equatable {
    case capabilities(T3EnvironmentCapabilities)
    case other

    private enum Keys: String, CodingKey { case type, config }
    private struct Config: Decodable { let environment: Environment? }
    private struct Environment: Decodable { let capabilities: T3EnvironmentCapabilities? }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        guard try container.decodeIfPresent(String.self, forKey: .type) == "snapshot" else { self = .other; return }
        // A server that names no capabilities offers none of them.
        let config = try? container.decode(Config.self, forKey: .config)
        self = .capabilities(config?.environment?.capabilities ?? T3EnvironmentCapabilities())
    }
}

/// The server capabilities the phone reads. A newer server's others are ignored.
public struct T3EnvironmentCapabilities: Decodable, Sendable, Equatable {
    /// `thread.stop`: one Stop for a chat's background work (T3 Code v0.1.11).
    public var threadStop: Bool

    public init(threadStop: Bool = false) { self.threadStop = threadStop }

    private enum Keys: String, CodingKey { case threadStop }
    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        threadStop = (try? container.decodeIfPresent(Bool.self, forKey: .threadStop)) == true
    }
}

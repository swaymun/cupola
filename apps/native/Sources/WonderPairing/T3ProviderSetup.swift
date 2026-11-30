import Foundation

/// Settings › Agents › Providers on a computer that serves T3: what each
/// provider's row and page show, read from T3's provider snapshot, and the
/// sign-in and install calls the page makes (`provider.auth.*`,
/// `provider.install.*`, all on the phone's allow-list).
public struct T3ProviderSetupState: Equatable, Sendable {
    /// One word for the provider list, with its dot.
    public enum Status: String, Equatable, Sendable {
        case ready, signIn, notInstalled, unavailable, checking, notWorking
        /// Turned off in T3's settings: T3 does not check it or offer it for chats.
        case off

        public var word: String {
            switch self {
            case .off: "Off"
            case .ready: "Ready"
            case .signIn: "Sign in"
            case .notInstalled: "Not installed"
            case .unavailable: "Unavailable"
            case .checking: "Checking"
            case .notWorking: "Not working"
            }
        }

        /// The dot's meaning: ready is green, needs the owner is orange, broken is red, otherwise grey.
        public enum Tone: Equatable, Sendable { case good, attention, failure, neutral }
        public var tone: Tone {
            switch self {
            case .ready: .good
            case .signIn, .notInstalled: .attention
            case .notWorking: .failure
            case .unavailable, .checking, .off: .neutral
            }
        }
    }

    public var status: Status = .ready
    public var installed = true
    /// T3 can install it for the owner (`provider.install.start`).
    public var canInstall = false
    /// T3 can sign it in (`provider.auth.start`).
    public var canAuthenticate = false
    /// T3 can sign it out (`provider.auth.logout`).
    public var canLogout = false
    /// T3 knows it is signed in.
    public var signedIn = false
    /// The account it is signed in with, as T3 names it (email or label).
    public var account: String?
    /// The installed version, when T3 read one.
    public var version: String?
    /// Where the provider explains its own setup.
    public var documentationURL: URL?
    /// T3's own words about the provider's state, when it has some.
    public var message: String?
    /// T3's newest version of it and its update on the computer.
    public var update = T3ProviderUpdate()

    public init() {}

    public init(_ snapshot: T3ServerProvider) {
        installed = snapshot.installed
        canInstall = snapshot.setup?.canInstall ?? false
        canAuthenticate = snapshot.setup?.canAuthenticate ?? false
        signedIn = snapshot.auth.status == .authenticated
        canLogout = signedIn && (snapshot.auth.canLogout ?? canAuthenticate)
        account = (snapshot.auth.email ?? snapshot.auth.label)?.trimmingCharacters(in: .whitespaces).nonEmpty
        version = (snapshot.installedVersion ?? snapshot.version)?.trimmingCharacters(in: .whitespaces).nonEmpty
        documentationURL = snapshot.setup?.documentationUrl.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
        message = (snapshot.unavailableReason ?? snapshot.message)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        status = Self.status(snapshot)
        update = T3ProviderUpdate(snapshot)
    }

    /// In the order the picker's reasons check (`T3ProviderCatalog.reason`).
    static func status(_ snapshot: T3ServerProvider) -> Status {
        if !snapshot.enabled { return .off }
        if snapshot.availability == .unavailable { return .unavailable }
        if !snapshot.installed { return .notInstalled }
        if snapshot.auth.status == .unauthenticated { return .signIn }
        switch snapshot.status {
        case .ready: return snapshot.models.isEmpty ? .notWorking : .ready
        case .warning: return .checking
        case .error, .disabled, .unknown: return .notWorking
        }
    }
}

/// One of a provider's models as Settings lists it: whether the owner hid it
/// from New chat, and the reasoning effort and speed choices T3 describes for
/// it (`capabilities.optionDescriptors`).
public struct T3ProviderSettingsModel: Equatable, Sendable, Identifiable {
    public struct Choice: Equatable, Sendable, Identifiable {
        public let id: String
        public let label: String
    }
    public let id: String
    public let name: String
    public let isDefault: Bool
    public var hidden: Bool
    public let efforts: [Choice]
    public let defaultEffort: String?
    public let speeds: [Choice]
    public let defaultSpeed: String?
    /// T3's option the effort is sent as ("effort", "reasoningEffort"); nil when the model has none.
    public let effortOption: String?
    /// T3's option the speed is sent as: a tier's name, or its fast switch.
    public enum SpeedOption: Equatable, Sendable { case tier(String), fastSwitch(String) }
    public let speedOption: SpeedOption?

    /// The model selection's `options` for a chosen effort and speed, as T3
    /// reads them (`ProviderOptionSelection`). A value the model does not
    /// offer is left out, so T3 keeps its own default for it.
    public func options(effort: String?, speed: String?) -> [T3JSON] {
        var options: [T3JSON] = []
        if let effortOption, let effort, efforts.contains(where: { $0.id == effort }) {
            options.append(.object(["id": .string(effortOption), "value": .string(effort)]))
        }
        if let speed, speeds.contains(where: { $0.id == speed }) {
            switch speedOption {
            case .tier(let id): options.append(.object(["id": .string(id), "value": .string(speed)]))
            case .fastSwitch(let id): options.append(.object(["id": .string(id), "value": .bool(speed == "fast")]))
            case nil: break
            }
        }
        return options
    }

    public init(_ model: T3ServerProviderModel, hidden: Bool) {
        id = model.slug
        name = model.name
        isDefault = model.isDefault == true
        self.hidden = hidden
        var efforts: [Choice] = [], defaultEffort: String?
        var speeds: [Choice] = [], defaultSpeed: String?
        var effortOption: String?, speedOption: SpeedOption?
        for descriptor in model.capabilities?.optionDescriptors ?? [] {
            switch descriptor {
            // T3 Code v0.1.13 marks an agent's own session mode (`role: mode`); it can skip
            // approvals, so it is never offered as an effort or a speed, whatever its id.
            case .select(let select) where select.role == .mode: continue
            case .boolean(let boolean) where boolean.role == "mode": continue
            case .select(let select) where efforts.isEmpty && (select.role == .reasoning || Self.effortIDs.contains(select.id)):
                efforts = select.options.map { Choice(id: $0.id, label: $0.label) }
                defaultEffort = select.currentValue ?? select.options.first { $0.isDefault == true }?.id
                effortOption = select.id
            case .select(let select) where speeds.isEmpty && select.id == "serviceTier":
                speeds = select.options.map { Choice(id: $0.id, label: $0.label) }
                defaultSpeed = select.currentValue ?? select.options.first { $0.isDefault == true }?.id
                speedOption = .tier(select.id)
            case .boolean(let boolean) where speeds.isEmpty && boolean.id == "fastMode":
                // Cupola stores speed as a service tier; T3's fast switch is the "fast" tier.
                speeds = [Choice(id: "default", label: "Standard"), Choice(id: "fast", label: "Fast")]
                defaultSpeed = boolean.currentValue == true ? "fast" : "default"
                speedOption = .fastSwitch(boolean.id)
            default: continue
            }
        }
        self.efforts = efforts; self.defaultEffort = defaultEffort
        self.speeds = speeds; self.defaultSpeed = defaultSpeed
        self.effortOption = effortOption; self.speedOption = speedOption
    }

    /// T3's drivers name their reasoning control one of these.
    static let effortIDs: Set<String> = ["effort", "reasoningEffort", "effortLevel"]
}

/// A model with its effort and speed as T3 keeps them in a `ModelSelection`
/// (`{instanceId, model, options}`): the computer's default for new chats
/// (`settings.defaultModelSelection`) and a chat's own (`thread.modelSelection`).
public struct T3DefaultModel: Equatable, Sendable {
    public var instanceId: String
    public var model: String
    public var effort: String?
    /// A service tier's name, or "fast"/"default" for T3's fast switch.
    public var speed: String?

    public init(instanceId: String, model: String, effort: String? = nil, speed: String? = nil) {
        self.instanceId = instanceId; self.model = model; self.effort = effort; self.speed = speed
    }

    /// Nil for no selection (T3's `null`) or one without an instance and a model.
    public init?(_ selection: T3JSON?) {
        guard case .object(let fields)? = selection, case .string(let model)? = fields["model"], !model.isEmpty else { return nil }
        // T3's older selections name the instance `provider`.
        guard case .string(let instance)? = fields["instanceId"] ?? fields["provider"], !instance.isEmpty else { return nil }
        self.init(instanceId: instance, model: model)
        (effort, speed) = Self.choices(fields["options"])
    }

    public init?(_ selection: T3ModelSelection) {
        var fields: [String: T3JSON] = ["model": selection.model]
        fields["instanceId"] = selection.instanceId ?? selection.provider
        fields["options"] = selection.options
        self.init(.object(fields))
    }

    /// The effort and speed among a selection's `options`: T3's list of
    /// `{id, value}`, or its older object of values by id.
    public static func choices(_ options: T3JSON?) -> (effort: String?, speed: String?) {
        var values: [String: T3JSON] = [:]
        switch options {
        case .array(let list)?:
            for case .object(let option) in list { if case .string(let id)? = option["id"] { values[id] = option["value"] } }
        case .object(let byID)?: values = byID
        default: break
        }
        var effort: String?, speed: String?
        for id in T3ProviderSettingsModel.effortIDs.sorted() { if effort == nil, case .string(let value)? = values[id] { effort = value } }
        if case .string(let tier)? = values["serviceTier"] { speed = tier }
        else if case .bool(let fast)? = values["fastMode"] { speed = fast ? "fast" : "default" }
        return (effort, speed)
    }
}

public extension T3ProviderCatalog {
    /// The `ModelSelection` T3 takes for a model on a provider with the
    /// chosen effort and speed, sent as that model's own options.
    func selection(instanceId: String, model: String, effort: String? = nil, speed: String? = nil) -> T3ModelSelection {
        let options = provider(instanceId: instanceId)?.settingsModels.first { $0.id == model }?.options(effort: effort, speed: speed) ?? []
        return T3ModelSelection(instanceId: .string(instanceId), model: .string(model), options: options.isEmpty ? nil : .array(options))
    }
}

/// A provider's newest version as T3 read it (`versionAdvisory`) and its
/// update on the computer (`updateState`, which `server.updateProvider` and
/// T3's provider list both carry).
public struct T3ProviderUpdate: Equatable, Sendable {
    public enum Phase: Equatable, Sendable {
        case idle
        /// The computer is updating it; T3's words for the step, when it has some.
        case running(String?)
        /// The last update did not change the version; T3's sentence.
        case failed(String)
    }

    /// The newest version, when T3 says the installed one is behind it.
    public var latest: String?
    /// T3 can run this provider's updater: the rule T3's own settings page
    /// applies before it offers Update (`isProviderSettingsUpdateCandidate`).
    public var available = false
    public var phase: Phase = .idle

    public init() {}

    public init(_ snapshot: T3ServerProvider) {
        let advisory = snapshot.versionAdvisory
        let behind = advisory?.status == .behindLatest
        latest = behind ? advisory?.latestVersion?.trimmingCharacters(in: .whitespaces).nonEmpty : nil
        let newest = snapshot.compatibilityAdvisory?.latestVersionStatus
        available = snapshot.enabled && behind && newest != .broken && newest != .unsupported
            && advisory?.canUpdate == true && advisory?.updateCommand != nil
        let words = snapshot.updateState?.message?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        switch snapshot.updateState?.status {
        case .queued, .running: phase = .running(words)
        case .failed, .unchanged: phase = .failed(words ?? "The update didn’t finish.")
        default: phase = .idle
        }
    }

    public var running: Bool { if case .running = phase { true } else { false } }
}

// MARK: Sign-in and install

/// T3's `ProviderAuthState`: one sign-in flow on the computer, from
/// `provider.auth.start` and every item of `provider.auth.subscribe`.
public struct T3ProviderAuthState: Decodable, Equatable, Sendable {
    public enum Phase: String, Decodable, Sendable {
        case idle, starting, waiting, verifying, succeeded, failed, cancelled, unknown
        public init(from decoder: any Decoder) throws {
            self = Phase(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }

    /// A way to sign in T3 offers (`ProviderAuthMethod`).
    public struct Method: Decodable, Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let description: String?
        public let type: String
    }

    /// What the flow waits for from the owner (`ProviderAuthInteraction`).
    public enum Interaction: Equatable, Sendable {
        /// Open `url` in a browser; with `requiresConsent`, the owner first agrees.
        case browser(id: String, url: URL, requiresConsent: Bool)
        /// Enter `userCode` at `url`, on any device.
        case deviceCode(id: String, url: URL, userCode: String)
        /// The provider's own sign-in runs in a terminal on the computer.
        case terminal(id: String, output: String)
        /// The provider asks for values (an API key).
        case credentials(id: String, fields: [Field])
        /// A newer interaction this build does not know.
        case unknown

        public struct Field: Decodable, Equatable, Sendable, Identifiable {
            public let name: String
            public let label: String
            public let secret: Bool
            public var id: String { name }
        }

        public var id: String? {
            switch self {
            case .browser(let id, _, _), .deviceCode(let id, _, _), .terminal(let id, _), .credentials(let id, _): id
            case .unknown: nil
            }
        }
    }

    public let instanceId: String
    public let phase: Phase
    public let flowId: String?
    public let message: String?
    public let methods: [Method]
    public let interaction: Interaction?

    public var isActive: Bool { [.starting, .waiting, .verifying].contains(phase) }

    private enum Keys: String, CodingKey { case instanceId, phase, flowId, message, methods, interaction }
    private struct Raw: Decodable {
        let type: String
        let id: String?
        let url: String?
        let requiresConsent: Bool?
        let userCode: String?
        let output: String?
        let fields: [Interaction.Field]?
    }
    /// One method that fails to read is left out, as T3 drops unknown ones.
    private struct Lenient<T: Decodable>: Decodable {
        let value: T?
        init(from decoder: any Decoder) throws { value = try? T(from: decoder) }
    }

    public init(instanceId: String, phase: Phase, flowId: String? = nil, message: String? = nil,
                methods: [Method] = [], interaction: Interaction? = nil) {
        self.instanceId = instanceId; self.phase = phase; self.flowId = flowId; self.message = message
        self.methods = methods; self.interaction = interaction
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        instanceId = try container.decode(String.self, forKey: .instanceId)
        phase = try container.decode(Phase.self, forKey: .phase)
        flowId = try container.decodeIfPresent(String.self, forKey: .flowId)
        message = try container.decodeIfPresent(String.self, forKey: .message)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        methods = ((try? container.decodeIfPresent([Lenient<Method>].self, forKey: .methods)) ?? nil)?.compactMap(\.value) ?? []
        guard let raw = (try? container.decodeIfPresent(Raw.self, forKey: .interaction)) ?? nil else {
            interaction = nil; return
        }
        let id = raw.id ?? ""
        // Only web links open from the phone; anything else waits on the computer.
        let url = raw.url.flatMap(URL.init(string:)).flatMap { ["https", "http"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
        switch raw.type {
        case "browser":
            interaction = url.map { .browser(id: id, url: $0, requiresConsent: raw.requiresConsent ?? false) } ?? .unknown
        case "deviceCode":
            if let url, let code = raw.userCode { interaction = .deviceCode(id: id, url: url, userCode: code) } else { interaction = .unknown }
        case "terminal": interaction = .terminal(id: id, output: raw.output ?? "")
        case "credentials": interaction = .credentials(id: id, fields: raw.fields ?? [])
        default: interaction = .unknown
        }
    }
}

/// T3's `ProviderInstallState`: the computer downloading and checking a
/// provider, from `provider.install.start` and `provider.install.subscribe`.
public struct T3ProviderInstallState: Decodable, Equatable, Sendable {
    public enum Phase: String, Decodable, Sendable {
        case idle, downloading, extracting, verifying, succeeded, failed, cancelled, unknown
        public init(from decoder: any Decoder) throws {
            self = Phase(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    public let phase: Phase
    public let operationId: String?
    public let downloadedBytes: Int
    public let totalBytes: Int?
    public let version: String?
    public let message: String?

    public init(phase: Phase, operationId: String? = nil, downloadedBytes: Int = 0, totalBytes: Int? = nil,
                version: String? = nil, message: String? = nil) {
        self.phase = phase; self.operationId = operationId; self.downloadedBytes = downloadedBytes
        self.totalBytes = totalBytes; self.version = version; self.message = message
    }

    public var isActive: Bool { [.downloading, .extracting, .verifying].contains(phase) }

    /// 0...1 while the size is known.
    public var fraction: Double? {
        guard phase == .downloading, let totalBytes, totalBytes > 0 else { return nil }
        return min(max(Double(downloadedBytes) / Double(totalBytes), 0), 1)
    }

    /// The progress line under the provider's name.
    public func line(computer: String) -> String {
        switch phase {
        case .downloading:
            guard let totalBytes, totalBytes > 0 else { return "Downloading on \(computer)…" }
            let style = ByteCountFormatter()
            style.countStyle = .file
            return "Downloading \(style.string(fromByteCount: Int64(downloadedBytes))) of \(style.string(fromByteCount: Int64(totalBytes)))"
        case .extracting: return "Unpacking on \(computer)…"
        case .verifying: return "Checking the download on \(computer)…"
        case .succeeded: return version.map { "Installed version \($0)." } ?? "Installed."
        case .failed: return message?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? "The install didn’t finish on \(computer)."
        case .cancelled: return "Install stopped."
        case .idle, .unknown: return ""
        }
    }
}

/// The requests the provider page sends; every tag is on the phone's allow-list.
public enum T3ProviderSetupCalls {
    public static let authStart = "provider.auth.start"
    public static let authSubscribe = "provider.auth.subscribe"
    public static let authRespond = "provider.auth.respond"
    public static let authCancel = "provider.auth.cancel"
    public static let authLogout = "provider.auth.logout"
    public static let installStart = "provider.install.start"
    public static let installSubscribe = "provider.install.subscribe"
    public static let installCancel = "provider.install.cancel"
    public static let updateSettings = "server.updateSettings"
    public static let updateProvider = "server.updateProvider"
    public static let tags: Set<String> = [authStart, authSubscribe, authRespond, authCancel, authLogout,
                                           installStart, installSubscribe, installCancel]

    public struct Instance: Encodable, Sendable { public let instanceId: String; public init(_ id: String) { instanceId = id } }
    public struct Start: Encodable, Sendable {
        public let instanceId: String
        public let methodId: String?
        /// The computer receives any browser callback; the phone never listens on localhost.
        public let callbackMode = "server"
        public init(instanceId: String, methodId: String?) { self.instanceId = instanceId; self.methodId = methodId }
    }
    public struct Flow: Encodable, Sendable {
        public let instanceId: String
        public let flowId: String
        public init(instanceId: String, flowId: String) { self.instanceId = instanceId; self.flowId = flowId }
    }
    public struct InstallOperation: Encodable, Sendable {
        public let instanceId: String
        public let operationId: String
        public init(instanceId: String, operationId: String) { self.instanceId = instanceId; self.operationId = operationId }
    }

    /// `server.updateProvider`: T3 runs the updater of one provider instance.
    /// It answers with its provider list when the update ends, whose
    /// `updateState` says how it went.
    public struct Update: Encodable, Sendable {
        public let provider: String
        public let instanceId: String
        public init(driver: String, instanceId: String) { provider = driver; self.instanceId = instanceId }
    }

    /// `provider.auth.respond`: the owner's answer to an interaction.
    public struct Respond: Encodable, Sendable {
        public let instanceId: String
        public let flowId: String
        public let interactionId: String
        public let response: T3JSON
        public static func browser(instanceId: String, flowId: String, interactionId: String, accept: Bool) -> Respond {
            Respond(instanceId: instanceId, flowId: flowId, interactionId: interactionId,
                    response: .object(["type": .string("browser"), "action": .string(accept ? "accept" : "decline")]))
        }
        public static func credentials(instanceId: String, flowId: String, interactionId: String, values: [String: String]) -> Respond {
            Respond(instanceId: instanceId, flowId: flowId, interactionId: interactionId,
                    response: .object(["type": .string("credentials"), "values": .object(values.mapValues(T3JSON.string))]))
        }
    }

    /// `server.updateSettings` hiding or showing one model of a provider (T3's `setModelsHidden`).
    public struct ModelHidden: Encodable, Sendable {
        public let patch: T3JSON
        public init(instanceId: String, model: String, hidden: Bool) {
            patch = .object(["setModelsHidden": .array([.object([
                "provider": .string(instanceId), "model": .string(model), "hidden": .bool(hidden)])])])
        }
    }

    /// `server.updateSettings` making a model the one new chats on the computer
    /// start with (T3's `defaultModelSelection`, which names its provider instance).
    public struct DefaultModel: Encodable, Sendable {
        public let patch: [String: T3ModelSelection]
        public init(_ selection: T3ModelSelection) { patch = ["defaultModelSelection": selection] }
    }

    /// `server.updateSettings` turning a provider instance on or off, as T3's
    /// settings page does: an `upsert` of the instance as T3 keeps it (`record`,
    /// from `settings.providerInstances`; a built-in one T3 has no record of is
    /// only its driver) with `enabled` set.
    public struct Enabled: Encodable, Sendable {
        public let patch: [String: T3JSON] = [:]
        public let providerInstanceMutation: [String: T3JSON]
        public init(instanceId: String, driver: String, enabled: Bool, record: T3JSON?) {
            var instance: [String: T3JSON] = ["driver": .string(driver)]
            if case .object(let fields)? = record { instance.merge(fields) { _, kept in kept } }
            instance["enabled"] = .bool(enabled)
            providerInstanceMutation = ["operation": .string("upsert"), "instanceId": .string(instanceId), "instance": .object(instance)]
        }
    }

    /// `server.updateSettings` saving how the computer starts a provider: an
    /// `upsert` of the instance as T3 keeps it with the program, arguments,
    /// home folder (its driver `config`) and environment replaced. A secret
    /// the owner left alone goes back as T3 sent it (redacted), so T3 keeps
    /// the value in its own secret store.
    public struct Runtime: Encodable, Sendable {
        public let patch: [String: T3JSON] = [:]
        public let providerInstanceMutation: [String: T3JSON]
        public init(instanceId: String, driver: String, entry: ProviderRuntimeSettings.Entry, record: T3JSON?) {
            var instance: [String: T3JSON] = ["driver": .string(driver)]
            if case .object(let fields)? = record { instance.merge(fields) { _, kept in kept } }
            var config: [String: T3JSON] = [:]
            if case .object(let fields)? = instance["config"] { config = fields }
            func set(_ key: String, _ text: String?) {
                let value = (text ?? "").trimmingCharacters(in: .whitespaces)
                config[key] = value.isEmpty ? nil : .string(value)
            }
            set("binaryPath", entry.binary); set("launchArgs", entry.arguments); set("homePath", entry.home)
            instance["config"] = config.isEmpty ? nil : .object(config)
            let kept = T3ProviderRuntime.variables(record)
            let environment: [T3JSON] = entry.env.map { variable in
                let name = variable.name.trimmingCharacters(in: .whitespaces)
                if variable.secret, !variable.replaced, let original = kept[name] { return original }
                return .object(["name": .string(name), "value": .string(variable.value ?? ""), "sensitive": .bool(variable.secret)])
            }
            instance["environment"] = environment.isEmpty ? nil : .array(environment)
            providerInstanceMutation = ["operation": .string("upsert"), "instanceId": .string(instanceId), "instance": .object(instance)]
        }
    }

    /// Plain words for a failed call.
    public static func failure(_ error: Error, computer: String) -> String {
        guard let error = error as? T3RPCError else { return "\(computer) couldn’t do that. Try again." }
        switch error {
        case .failure(let failure):
            if failure.tag == "EnvironmentAuthorizationError" {
                return "\(computer) doesn’t let this device manage providers. Pair again to get full access."
            }
            if let detail = (try? failure.decode(SetupError.self))?.detail.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty {
                return detail
            }
            if failure.tag == "ServerProviderUpdateError",
               let reason = (try? failure.decode(UpdateError.self))?.reason.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty {
                return reason
            }
            return failure.message ?? "\(computer) couldn’t do that. Try again."
        case .refused(_, let message): return message
        case .disconnected, .pingTimeout, .closed: return "\(computer) isn’t answering. Try again when it’s back."
        case .defect(let text) where text.contains("Unknown request tag"):
            return "\(computer) can’t do this yet. Update Cupola on \(computer)."
        default: return "\(computer) couldn’t do that. Try again."
        }
    }

    /// `ProviderSetupError`.
    struct SetupError: Decodable { let detail: String }
    /// `ServerProviderUpdateError`.
    struct UpdateError: Decodable { let reason: String }
}

/// T3's per-provider model preferences (`settings.providerModelPreferences`)
/// from `subscribeServerConfig`: the models the owner hid, by provider instance.
public enum T3ModelPreferencesEvent: Decodable, Sendable, Equatable {
    case hidden([String: [String]])
    case other

    private enum Keys: String, CodingKey { case type, config, payload }
    private struct Holder: Decodable { let settings: Settings? }
    private struct Settings: Decodable { let providerModelPreferences: [String: Preferences]? }
    private struct Preferences: Decodable { let hiddenModels: [String]? }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let holder: Holder?
        switch try container.decodeIfPresent(String.self, forKey: .type) {
        case "snapshot": holder = try? container.decode(Holder.self, forKey: .config)
        case "settingsUpdated": holder = try? container.decode(Holder.self, forKey: .payload)
        default: holder = nil
        }
        guard let preferences = holder?.settings?.providerModelPreferences else { self = .other; return }
        self = .hidden(preferences.compactMapValues { $0.hiddenModels })
    }
}

/// What Settings › Providers reads of T3's server settings beside the
/// providers themselves, from `subscribeServerConfig` (the first snapshot's
/// `config.settings`, then each `settingsUpdated`) and from
/// `server.updateSettings`' answer: the model new chats start with and each
/// provider instance as T3 keeps it (sent back whole when one is turned on or off).
public struct T3ProviderSettings: Equatable, Sendable {
    public var defaultModel: T3DefaultModel?
    public var instances: [String: T3JSON]

    public init(defaultModel: T3DefaultModel? = nil, instances: [String: T3JSON] = [:]) {
        self.defaultModel = defaultModel; self.instances = instances
    }

    /// Reads T3's `ServerSettings` (or a client-redacted copy).
    public init(settings: T3JSON) {
        self.init()
        guard case .object(let fields) = settings else { return }
        defaultModel = T3DefaultModel(fields["defaultModelSelection"])
        if case .object(let instances)? = fields["providerInstances"] { self.instances = instances }
    }
}

public enum T3ProviderSettingsEvent: Decodable, Sendable, Equatable {
    case settings(T3ProviderSettings)
    case other

    private enum Keys: String, CodingKey { case type, config, payload }
    private struct Holder: Decodable { let settings: T3JSON? }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let holder: Holder?
        switch try container.decodeIfPresent(String.self, forKey: .type) {
        case "snapshot": holder = try container.decode(Holder.self, forKey: .config)
        case "settingsUpdated": holder = try container.decode(Holder.self, forKey: .payload)
        default: holder = nil
        }
        guard let settings = holder?.settings else { self = .other; return }
        self = .settings(T3ProviderSettings(settings: settings))
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

/// How the computer starts a built-in provider, read from T3's provider
/// instance (`settings.providerInstances`): the program, launch arguments and
/// home folder of its driver `config`, and its `environment`. T3 applies them
/// to the next session it starts, and keeps a sensitive variable's value in
/// its own secret store, sending back only that one is set.
public enum T3ProviderRuntime {
    /// The drivers whose `config` has `binaryPath`, `homePath` and `launchArgs`
    /// (`CodexSettings`, `ClaudeSettings` in T3's contracts).
    private static let driversWithLaunchSettings: Set<String> = ["codex", "claudeAgent"]
    public static func supported(driver: String) -> Bool { driversWithLaunchSettings.contains(driver) }

    static func variables(_ record: T3JSON?) -> [String: T3JSON] {
        guard case .object(let fields)? = record, case .array(let list)? = fields["environment"] else { return [:] }
        var byName: [String: T3JSON] = [:]
        for item in list { if case .object(let variable) = item, case .string(let name)? = variable["name"] { byName[name] = item } }
        return byName
    }

    public static func entry(family: AgentFamily, record: T3JSON?) -> ProviderRuntimeSettings.Entry {
        var entry = ProviderRuntimeSettings.Entry(family: family.rawValue, supportsHome: true)
        guard case .object(let fields)? = record else { return entry }
        if case .object(let config)? = fields["config"] {
            if case .string(let path)? = config["binaryPath"], !path.isEmpty { entry.binary = path }
            if case .string(let arguments)? = config["launchArgs"] { entry.arguments = arguments }
            if case .string(let home)? = config["homePath"], !home.isEmpty { entry.home = home }
        }
        if case .array(let list)? = fields["environment"] {
            entry.env = list.compactMap { item in
                guard case .object(let variable) = item, case .string(let name)? = variable["name"] else { return nil }
                var sensitive = false
                if case .bool(let flag)? = variable["sensitive"] { sensitive = flag }
                // A reference into a secret provider is kept as it is, like a redacted value.
                guard case .string(let value)? = variable["value"], !sensitive else {
                    return ProviderRuntimeSettings.Variable(name: name, secret: true, set: true)
                }
                return ProviderRuntimeSettings.Variable(name: name, secret: false, value: value)
            }
        }
        return entry
    }

    /// Why T3 would refuse these variables, in the owner's words; nil when it would not.
    public static func refusal(_ entry: ProviderRuntimeSettings.Entry) -> String? {
        var seen: Set<String> = []
        for variable in entry.env {
            let name = variable.name.trimmingCharacters(in: .whitespaces)
            guard name.range(of: "^[A-Za-z_][A-Za-z0-9_]{0,127}$", options: .regularExpression) != nil else {
                return name.isEmpty ? "Give every variable a name." : "“\(name)” can’t be a variable name. Use letters, numbers and underscores, not starting with a number."
            }
            guard seen.insert(name).inserted else { return "“\(name)” is listed twice." }
            if variable.secret, variable.replaced, (variable.value ?? "").isEmpty { return "Type a value for \(name), or remove it." }
        }
        return nil
    }
}

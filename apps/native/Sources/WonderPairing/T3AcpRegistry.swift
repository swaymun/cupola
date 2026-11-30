import Foundation

/// Agents from the ACP registry on a computer that serves T3: search the
/// registry, install one so it shows in New chat, and remove it again.
///
/// It is T3's own flow (`AcpRegistrySearchStep.tsx`, `AddProviderInstanceDialog.tsx`
/// and `ProviderSettingsPanel.tsx` in T3's web app), on the RPCs the sealed
/// `t3.socket` lets a phone call (clients/t3/cupola/modules/t3-socket/src/allowList.ts):
/// - search: `server.searchAcpRegistry`;
/// - install: `server.prepareAcpRegistryAgent` (the computer downloads and
///   checks the agent), then `server.updateSettings` with a provider instance
///   `create` for driver `acpRegistry`. T3 then lists the new provider in
///   `subscribeServerConfig`, which is where New chat reads its agents;
/// - remove: `server.updateSettings` with the instance's `remove`, then
///   `server.uninstallAcpRegistryManagedBinary` (the computer keeps the files
///   while another instance still uses the agent).
public enum T3AcpRegistry {
    public static let searchTag = "server.searchAcpRegistry"
    public static let prepareTag = "server.prepareAcpRegistryAgent"
    public static let uninstallTag = "server.uninstallAcpRegistryManagedBinary"
    public static let updateSettingsTag = "server.updateSettings"
    public static let driver = "acpRegistry"

    /// One registry agent (`AcpRegistrySearchAgent`).
    public struct Agent: Codable, Sendable, Equatable, Identifiable {
        public let id: String
        public let name: String
        public let version: String
        public let description: String
        public let authors: [String]
        public let license: String?
        public let website: String?
        public let repository: String?
        public let icon: String?
        /// "binary", "npx" or "uvx".
        public let distribution: String
        /// "sha256" or "registry".
        public let integrity: String

        public init(id: String, name: String, version: String, description: String, authors: [String] = [],
                    license: String? = nil, website: String? = nil, repository: String? = nil, icon: String? = nil,
                    distribution: String, integrity: String) {
            self.id = id; self.name = name; self.version = version; self.description = description
            self.authors = authors; self.license = license; self.website = website; self.repository = repository
            self.icon = icon; self.distribution = distribution; self.integrity = integrity
        }
    }

    public struct SearchInput: Codable, Sendable, Equatable {
        public let query: String
        public let limit: Int?
        public init(query: String, limit: Int? = nil) {
            // T3 trims the query and takes at most 120 characters.
            self.query = String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))
            self.limit = limit
        }
    }

    public struct SearchResult: Codable, Sendable, Equatable {
        public let agents: [Agent]
        public init(agents: [Agent]) { self.agents = agents }
    }

    public struct AgentInput: Codable, Sendable, Equatable {
        public let agentId: String
        public init(agentId: String) { self.agentId = agentId }
    }

    public struct PrepareResult: Codable, Sendable, Equatable {
        public let agentId: String
        public let version: String
        public let distribution: String
        public let prepared: Bool
        public init(agentId: String, version: String, distribution: String) {
            self.agentId = agentId; self.version = version; self.distribution = distribution; prepared = true
        }
    }

    public struct UninstallResult: Codable, Sendable, Equatable {
        public let agentId: String
        public let removed: Bool
        public init(agentId: String, removed: Bool) { self.agentId = agentId; self.removed = removed }
    }

    /// `server.updateSettings`'s payload: an empty settings patch and one
    /// provider instance change.
    public struct SettingsUpdate: Codable, Sendable, Equatable {
        public let patch: [String: T3JSON]
        public let providerInstanceMutation: [String: T3JSON]
    }

    /// The instance T3 creates for a registry agent, as T3's dialog builds it:
    /// enabled, named after the agent, `distribution: auto`, and the agent's
    /// icon only when it is the registry's own CDN.
    public static func install(_ agent: Agent, instanceId: String) -> SettingsUpdate {
        var config: [String: T3JSON] = ["agentId": .string(agent.id), "distribution": .string("auto")]
        if let icon = officialIcon(agent.icon) { config["registryIconUrl"] = .string(icon) }
        let instance: [String: T3JSON] = [
            "driver": .string(driver), "enabled": .bool(true),
            "displayName": .string(agent.name.trimmingCharacters(in: .whitespacesAndNewlines)), "config": .object(config),
        ]
        return SettingsUpdate(patch: [:], providerInstanceMutation: [
            "operation": .string("create"), "instanceId": .string(instanceId), "instance": .object(instance),
        ])
    }

    public static func remove(instanceId: String) -> SettingsUpdate {
        SettingsUpdate(patch: [:], providerInstanceMutation: ["operation": .string("remove"), "instanceId": .string(instanceId)])
    }

    /// T3's instance ID for a new agent (`deriveInstanceId`, `deriveAvailableInstanceId`):
    /// `acpRegistry_<slug of the name>`, with `_2`, `_3`… when taken.
    public static func instanceId(name: String, existing: Set<String>) -> String {
        var slug = ""
        var gap = false
        for scalar in name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().unicodeScalars {
            if ("a"..."z").contains(scalar) || ("0"..."9").contains(scalar) {
                if gap, !slug.isEmpty { slug.append("_") }
                gap = false
                slug.unicodeScalars.append(scalar)
            } else {
                gap = true
            }
        }
        // T3 cuts after trimming, so a cut may end on "_".
        slug = String(slug.prefix(48))
        let base = driver + "_" + (slug.isEmpty ? "agent" : slug)
        guard existing.contains(base) else { return base }
        var suffix = 2
        while true {
            let tail = "_\(suffix)"
            let candidate = String(base.prefix(64 - tail.count)) + tail
            if !existing.contains(candidate) { return candidate }
            suffix += 1
        }
    }

    /// T3 shows an agent's icon only from the registry's own CDN (`resolveOfficialAcpRegistryIconUrl`).
    public static func officialIcon(_ icon: String?) -> String? {
        guard let icon, let url = URL(string: icon), url.scheme == "https", url.host == "cdn.agentclientprotocol.com",
              url.port == nil, url.user == nil, url.password == nil else { return nil }
        return url.absoluteString
    }

    /// A failed registry call in plain words. T3's `AcpRegistryOperationError`
    /// says why; the rest are the connection's.
    public static func failure(_ error: Error, computer: String) -> String {
        if let error = error as? T3RPCError {
            switch error {
            case .failure(let failure):
                if let typed = try? failure.decode(OperationError.self) { return typed.words(computer: computer) }
                if failure.tag == "EnvironmentAuthorizationError" {
                    return "\(computer) doesn’t let this device manage agents. Pair again to get full access."
                }
                return failure.message ?? "\(computer) couldn’t do that. Try again."
            case .refused(_, let message): return message
            case .disconnected, .pingTimeout, .closed: return "\(computer) isn’t answering. Try again when it’s back."
            case .defect(let text) where text.contains("Unknown request tag"):
                return "\(computer) can’t install agents yet. Update Cupola on \(computer)."
            default: return "\(computer) couldn’t do that. Try again."
            }
        }
        return "\(computer) couldn’t do that. Try again."
    }

    /// `AcpRegistryOperationError`.
    public struct OperationError: Decodable, Sendable, Equatable {
        public let reason: String
        public let message: String

        func words(computer: String) -> String {
            switch reason {
            case "registry_unavailable": return "The ACP registry can’t be reached from \(computer). Check its internet connection."
            case "agent_not_found": return "This agent is no longer in the registry."
            case "download_failed": return "\(computer) couldn’t download the agent. Try again."
            case "checksum_mismatch", "archive_invalid":
                return "The download didn’t match the registry’s checksum, so \(computer) didn’t install it."
            case "unsupported_platform": return "This agent doesn’t run on \(computer)’s system."
            case "unsupported_distribution": return "\(computer) can’t run this kind of agent."
            case "runner_unavailable": return "\(computer) needs its package runner (npx or uvx) for this agent. " + message
            default: return message.isEmpty ? "\(computer) couldn’t do that. Try again." : message
            }
        }
    }

    // MARK: What is installed

    /// A registry agent the computer has as a provider instance (T3's
    /// `isConfiguredAcpRegistryAgent`: driver `acpRegistry`, not `source: local`).
    public struct Installed: Sendable, Equatable, Identifiable {
        public let instanceId: String
        public let agentId: String
        public let name: String
        public var id: String { instanceId }
        public init(instanceId: String, agentId: String, name: String) {
            self.instanceId = instanceId; self.agentId = agentId; self.name = name
        }
    }

    /// The registry agents among T3's provider instances, by name.
    public static func installed(_ instances: [String: T3ProviderInstanceRecord]) -> [Installed] {
        instances.compactMap { id, record -> Installed? in
            guard record.driver == driver, record.source != "local", let agent = record.agentId else { return nil }
            let name = record.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            return Installed(instanceId: id, agentId: agent, name: (name?.isEmpty == false ? name : nil) ?? agent)
        }.sorted { ($0.name.localizedLowercase, $0.instanceId) < ($1.name.localizedLowercase, $1.instanceId) }
    }
}

/// One of T3's provider instances (`ProviderInstanceConfig`), read for its
/// registry agent.
public struct T3ProviderInstanceRecord: Decodable, Sendable, Equatable {
    public let driver: String
    public let displayName: String?
    public let enabled: Bool?
    public let agentId: String?
    public let source: String?

    public init(driver: String, displayName: String? = nil, enabled: Bool? = nil, agentId: String? = nil, source: String? = nil) {
        self.driver = driver; self.displayName = displayName; self.enabled = enabled; self.agentId = agentId; self.source = source
    }

    private enum Keys: String, CodingKey { case driver, displayName, enabled, config }
    private struct Config: Decodable { let agentId: String?; let source: String? }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        driver = try container.decode(String.self, forKey: .driver)
        displayName = try? container.decodeIfPresent(String.self, forKey: .displayName)
        enabled = try? container.decodeIfPresent(Bool.self, forKey: .enabled)
        // `config` is the driver's own shape; anything else reads as none.
        let config = (try? container.decodeIfPresent(Config.self, forKey: .config)) ?? nil
        agentId = config?.agentId
        source = config?.source
    }
}

/// The provider instances in T3's settings, from `subscribeServerConfig`'s
/// first snapshot (`config.settings`) and each `settingsUpdated`. Other items
/// read as `.other`.
public enum T3ProviderInstancesEvent: Decodable, Sendable, Equatable {
    case instances([String: T3ProviderInstanceRecord])
    case other

    private enum Keys: String, CodingKey { case type, config, payload }
    private struct Holder: Decodable { let settings: Settings? }
    private struct Settings: Decodable {
        let providerInstances: [String: Lenient]?
    }
    /// One instance that fails to read is left out instead of failing the list.
    private struct Lenient: Decodable {
        let record: T3ProviderInstanceRecord?
        init(from decoder: any Decoder) throws { record = try? T3ProviderInstanceRecord(from: decoder) }
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        let holder: Holder?
        switch try container.decodeIfPresent(String.self, forKey: .type) {
        case "snapshot": holder = try? container.decode(Holder.self, forKey: .config)
        case "settingsUpdated": holder = try? container.decode(Holder.self, forKey: .payload)
        default: holder = nil
        }
        guard let settings = holder?.settings else { self = .other; return }
        self = .instances((settings.providerInstances ?? [:]).compactMapValues(\.record))
    }
}

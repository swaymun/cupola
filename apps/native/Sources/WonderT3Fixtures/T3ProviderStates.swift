// Diagnostics and tests only, compiled into the app under WONDER_DIAGNOSTICS
// as ScriptedPipeRecipes.swift is.
#if SWIFT_PACKAGE || WONDER_DIAGNOSTICS
import Foundation
import WonderPairing

/// The provider list a route-era fixture computer's T3 sends
/// (`--fixture t3-providers` with `subagent-fixture`): Claude, Codex and
/// OpenCode with the models, accounts and versions the route-era provider
/// scenarios read, in the state each scenario asks for. The scripted server
/// serves it as T3's `subscribeServerConfig` provider snapshot.
public struct T3ProviderStates: Sendable, Equatable {
    /// One model as T3 lists it: its slug, name, reasoning efforts (first is
    /// T3's current one) and whether it has a speed choice.
    public struct Model: Sendable, Equatable {
        public var slug: String
        public var name: String
        public var isDefault: Bool
        public var efforts: [String]
        public var speeds: Bool
        public init(_ slug: String, _ name: String, isDefault: Bool = false, efforts: [String] = [], speeds: Bool = false) {
            self.slug = slug; self.name = name; self.isDefault = isDefault; self.efforts = efforts; self.speeds = speeds
        }
    }

    public var claudeSignedIn = true
    /// Claude and OpenCode are still starting on the computer (T3 is checking them).
    public var starting = false
    /// T3's version advisory says Codex is behind its newest release.
    public var codexBehind = false
    /// T3's version advisory says Claude is behind its newest release (2.2.0), and T3 can run its updater.
    public var claudeBehind = false
    public var claudeModels: [Model] = Self.claudeFixtureModels
    public var codexModels: [Model] = Self.codexFixtureModels
    public var openCodeModels: [Model] = [Model("opencode/free-fixture", "Free fixture", isDefault: true)]

    /// The account limits T3 reads for Claude and Codex (`usage-fixture`); nil serves none,
    /// which the Usage page shows as a version without usage details.
    public var claudeUsage: T3ServerProviderUsageLimits?
    public var codexUsage: T3ServerProviderUsageLimits?

    public init() {}

    /// The limits the route-era `usage-*` fixtures describe, as T3 reports
    /// them on the provider: Claude 14% (session) and 8% (weekly) used, Codex
    /// 27% and 41%; `exhausted` spends the session, `ahead` both windows
    /// faster than their time passes, `weeklyOnly` gives Codex one weekly
    /// window (a Pro plan) and `empty` none. `live` (or `ahead`) puts the
    /// resets two hours and three days out; otherwise they are long past.
    public static func usage(codex: Bool, exhausted: Bool = false, empty: Bool = false, weeklyOnly: Bool = false,
                             ahead: Bool = false, live: Bool = false, scopedExhausted: Bool = false) -> T3ServerProviderUsageLimits {
        let now = Date()
        func reset(_ minutes: Int) -> String {
            let fixed: TimeInterval = minutes <= 300 ? 1_700_018_000 : 1_700_604_800
            return ISO8601DateFormatter().string(from: live || ahead
                ? now.addingTimeInterval(minutes <= 300 ? 2 * 3_600 : 3 * 86_400) : Date(timeIntervalSince1970: fixed))
        }
        func window(_ id: String, _ kind: T3ServerProviderUsageWindowKind, _ label: String, _ used: Double, _ minutes: Int) -> T3ServerProviderUsageWindow {
            T3ServerProviderUsageWindow(id: id, kind: kind, label: label, resetsAt: reset(minutes), usedPercent: .double(used), windowDurationMins: minutes)
        }
        let fiveUsed: Double = exhausted ? 100 : ahead ? 85 : (codex ? 27 : 14)
        let weekUsed: Double = ahead ? 78 : (codex ? 41 : 8)
        var windows: [T3ServerProviderUsageWindow]
        if codex && empty { windows = [] }
        else if codex && weeklyOnly { windows = [window("primary", .weekly, "Weekly", 34, 10_080)] }
        else {
            windows = [window(codex ? "five-hours" : "five_hour", .session, "5 hours", fiveUsed, 300),
                       window(codex ? "weekly" : "seven_day", .weekly, "Weekly", weekUsed, 10_080)]
            // Claude's model-scoped weekly allowance, spent: it limits only Fable.
            if !codex && scopedExhausted { windows.append(window("seven_day_fable", .weekly, "Weekly · Fable", 100, 10_080)) }
        }
        return T3ServerProviderUsageLimits(checkedAt: ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: 1_700_000_000)),
                                           windows: windows)
    }

    /// Claude's models on the route-era fixtures that read Claude's own (recovery).
    public static let claudeFixtureModels = [
        Model("sonnet", "Sonnet fixture", isDefault: true, efforts: ["medium", "high", "ultracode"], speeds: true),
        Model("haiku", "Haiku fixture"),
    ]
    /// Codex's and Claude's models as the default-models fixture lists them.
    public static let codexFixtureModels = [
        Model("gpt-fixture", "Codex Fixture", isDefault: true, efforts: ["medium", "high"], speeds: true),
        Model("gpt-fixture-mini", "Codex Fixture Mini", efforts: ["low", "medium"]),
    ]
    public static let claudeDefaultModels = [
        Model("claude-fixture", "Claude Fixture", isDefault: true, efforts: ["medium", "high"]),
        Model("claude-fixture-small", "Claude Fixture Small", efforts: ["low"]),
    ]
    /// OpenCode's long list from several providers, in no order (model-lists).
    public static let openCodeLongList: [Model] = [
        ("opencode/crouton-alpha-free", "Crouton Alpha Free"), ("opencode/pulse-alpha-free", "Pulse Alpha Free"),
        ("openrouter/deepseek-v4-pro", "DeepSeek V4 Pro"), ("opencode/gpt-6.1-terra", "GPT-6.1 Terra"),
        ("opencode/gpt-6.1-terra-fast", "GPT-6.1 Terra Fast"), ("opencode/flint-40b-free", "Flint 40B Free"),
        ("opencode/nemotron-3.5-super-vl-free", "Nemotron 3.5 Super VL Free"), ("opencode/gemini-4-argon", "Gemini 4 Argon"),
        ("openrouter/qwen-4-coder", "Qwen 4 Coder"), ("opencode/beam-free", "Beam Free"),
        ("anthropic/claude-haiku-5-5", "Claude Haiku 5.5"), ("opencode/deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash Free"),
        ("openrouter/llama-5-scout", "Llama 5 Scout"), ("opencode/gpt-6.1-terra-pro", "GPT-6.1 Terra Pro"),
    ].enumerated().map { index, entry in Model(entry.0, entry.1, isDefault: index == 0) }

    /// Claude, Codex and OpenCode, in T3's order. T3 can sign Claude and Codex in and out.
    public var providers: [T3ServerProvider] {
        let signsIn = T3ServerProviderSetup(canAuthenticate: true, canInstall: false)
        let checked = T3FixtureRecipe.time(minute: 2)
        func models(_ list: [Model]) -> [T3ServerProviderModel] {
            list.map { model in
                var options: [T3ProviderOptionDescriptor] = []
                if let current = model.efforts.first {
                    options.append(.select(T3SelectProviderOptionDescriptor(currentValue: current, id: "effort", label: "Reasoning", options: model.efforts.map {
                        T3ProviderOptionChoice(id: $0, label: $0.prefix(1).uppercased() + $0.dropFirst())
                    }, type: "select")))
                }
                if model.speeds {
                    options.append(.select(T3SelectProviderOptionDescriptor(currentValue: "default", id: "serviceTier", label: "Speed", options: [
                        T3ProviderOptionChoice(id: "default", label: "Standard"), T3ProviderOptionChoice(id: "fast", label: "Fast")], type: "select")))
                }
                return T3ServerProviderModel(capabilities: options.isEmpty ? nil : T3ModelCapabilities(optionDescriptors: options),
                                             isCustom: false, isDefault: model.isDefault ? true : nil, name: model.name, slug: model.slug)
            }
        }
        // A provider still starting: T3 has not read its account yet.
        let checking = T3ServerProviderAuth(status: .unknownValue)
        let claudeAuth = starting ? checking
            : claudeSignedIn ? T3ServerProviderAuth(canLogout: true, email: claudeUsage == nil ? nil : "owner@example.com", label: "Claude Max", // provider identity: route-era fixture
                                                    status: .authenticated)
            : T3ServerProviderAuth(status: .unauthenticated)
        return [
            T3ServerProvider(auth: claudeAuth, checkedAt: checked, driver: "claudeAgent", enabled: true, installed: true, instanceId: "claudeAgent", // provider identity: route-era fixture
                             message: starting ? "Claude is starting on the computer." : nil, models: models(claudeModels), setup: signsIn,
                             status: starting ? .warning : claudeSignedIn ? .ready : .error, usageLimits: claudeUsage, version: "2.1.4",
                             versionAdvisory: T3ServerProviderVersionAdvisory(canUpdate: true, currentVersion: "2.1.4", latestVersion: claudeBehind ? "2.2.0" : "2.1.4",
                                                                              status: claudeBehind ? .behindLatest : .current, updateCommand: "claude update")),
            T3ServerProvider(auth: T3ServerProviderAuth(canLogout: true, email: "owner@example.org", status: .authenticated), checkedAt: checked,
                             driver: "codex", enabled: true, installed: true, instanceId: "codex", models: models(codexModels), setup: signsIn, // provider identity: route-era fixture
                             status: .ready, usageLimits: codexUsage, version: "0.163.0",
                             versionAdvisory: T3ServerProviderVersionAdvisory(canUpdate: true, currentVersion: "0.163.0", latestVersion: codexBehind ? "0.170.0" : "0.163.0",
                                                                              status: codexBehind ? .behindLatest : .current,
                                                                              updateCommand: "npm install -g @openai/codex@latest")),
            T3ServerProvider(auth: starting ? checking : T3ServerProviderAuth(status: .unknownValue), checkedAt: checked, driver: "opencode", enabled: true, // provider identity: route-era fixture
                             installed: true, instanceId: "opencode", message: starting ? "OpenCode is starting on the computer." : nil,
                             models: models(openCodeModels),
                             // T3 Code v0.1.11: a provider can keep its last model list and name its backends.
                             modelsRetained: starting, setup: T3ServerProviderSetup(canAuthenticate: false, canInstall: true),
                             status: starting ? .warning : .ready,
                             subProviders: [T3ServerProviderSubProvider(name: "opencode"),
                                            T3ServerProviderSubProvider(name: "anthropic", unavailableReason: "Not signed in.")],
                             version: "1.18.27"),
        ]
    }
}
#endif

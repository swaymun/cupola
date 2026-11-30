import Foundation
import SwiftUI
import WonderPairing

/// One connection's chats on T3: the RPC client over the connection's T3
/// pipe (the sealed `t3.socket`; a scripted server in Diagnostics scenarios)
/// and the store that keeps the chat list and the open chats current.
///
/// `ConnectionModel` creates one when its computer advertises `t3Socket` and
/// projects every publish onto the state its screens already read
/// (`ConnectionModel.t3Apply`), so the views do not know which path fed them.
/// The streams follow the app's foreground: `start()` and `stop()`.
@MainActor final class T3ChatWire {
    let store: T3ChatStore
    private let rpc: T3RPC
    private var observer: Task<Void, Never>?
    /// T3's providers for New chat (`subscribeServerConfig`), while started.
    private var providerReader: Task<Void, Never>?
    private let applyProviders: @MainActor (Result<[T3ServerProvider?], Error>) -> Void
    /// The computer's host events, read for the upgrade's progress while
    /// started: today's event stream is closed on a T3 computer.
    private let hostEvents: (@MainActor () async throws -> HostEventFeed)?
    private let applyUpgrade: @MainActor (HostUpgradeProgress) -> Void
    private var upgradeReader: Task<Void, Never>?
    /// T3's provider instances (its settings), for the ACP agents screen.
    var providerInstances: [String: T3ProviderInstanceRecord] = [:] {
        didSet { if providerInstances != oldValue { applyInstances(providerInstances) } }
    }
    private let applyInstances: @MainActor ([String: T3ProviderInstanceRecord]) -> Void
    /// The models the owner hid per provider instance (T3's `providerModelPreferences`).
    var hiddenModels: [String: [String]] = [:] {
        didSet { if hiddenModels != oldValue { applyHidden(hiddenModels) } }
    }
    private let applyHidden: @MainActor ([String: [String]]) -> Void
    /// T3's agent settings (New chats, Keep working) and who manages them.
    var agentSettings: T3AgentSettings? {
        didSet { if let agentSettings, agentSettings != oldValue { applyAgentSettings(agentSettings) } }
    }
    private let applyAgentSettings: @MainActor (T3AgentSettings) -> Void
    /// The model new chats start with and each provider instance as T3 keeps it.
    var providerSettings = T3ProviderSettings() {
        didSet { if providerSettings != oldValue { applyProviderSettings(providerSettings) } }
    }
    private let applyProviderSettings: @MainActor (T3ProviderSettings) -> Void
    /// What T3's server says it can do (`config.environment.capabilities`).
    var environment: T3EnvironmentCapabilities? {
        didSet { if let environment, environment != oldValue { applyEnvironment(environment) } }
    }
    private let applyEnvironment: @MainActor (T3EnvironmentCapabilities) -> Void
    #if WONDER_DIAGNOSTICS
    /// Parts of T3's config stream this build could not read, newest last (the
    /// rest of each item still applied): what was being read, and the decoder's error.
    private(set) var configDecodeFailures: [String] = []
    /// Publishes in which a streaming reply was longer than in the one before:
    /// a reply that typed out has many, one that arrived whole has none.
    private(set) var replyGrowths = 0
    private var replyLengths: [String: Int] = [:]
    #endif

    init(pipe: any T3Pipe, cache: T3ChatStoreCache?, apply: @escaping @MainActor (T3ChatStore.Update) -> Void,
         providers: @escaping @MainActor (Result<[T3ServerProvider?], Error>) -> Void,
         hostEvents: (@MainActor () async throws -> HostEventFeed)? = nil,
         upgrade: @escaping @MainActor (HostUpgradeProgress) -> Void = { _ in },
         instances: @escaping @MainActor ([String: T3ProviderInstanceRecord]) -> Void = { _ in },
         hidden: @escaping @MainActor ([String: [String]]) -> Void = { _ in },
         agentSettings: @escaping @MainActor (T3AgentSettings) -> Void = { _ in },
         providerSettings: @escaping @MainActor (T3ProviderSettings) -> Void = { _ in },
         environment: @escaping @MainActor (T3EnvironmentCapabilities) -> Void = { _ in }) {
        let rpc = T3RPC(pipe: pipe)
        self.rpc = rpc
        applyHidden = hidden
        applyAgentSettings = agentSettings
        applyProviderSettings = providerSettings
        applyEnvironment = environment
        applyProviders = providers
        self.hostEvents = hostEvents
        applyUpgrade = upgrade
        applyInstances = instances
        store = T3ChatStore(rpc: rpc, cache: cache)
        let updates = store.updates()
        observer = Task { @MainActor [weak self] in
            for await update in updates {
                #if WONDER_DIAGNOSTICS
                self?.noteGrowth(update)
                #endif
                apply(update)
            }
        }
    }

    func start() {
        store.start()
        if providerReader == nil { providerReader = readProviders() }
        if upgradeReader == nil, let hostEvents { upgradeReader = readUpgrade(hostEvents) }
    }

    /// The upgrade's `host_upgrade` events among the host's events, from the
    /// subscription's start (a late reader sees the next one, at most a
    /// second away while chats move). A subscription that ends or fails is
    /// opened again after a short wait.
    private func readUpgrade(_ open: @escaping @MainActor () async throws -> HostEventFeed) -> Task<Void, Never> {
        Task { @MainActor [weak self] in
            let waits: [Duration] = [.seconds(1), .seconds(2), .seconds(5), .seconds(15)]
            var attempt = 0
            while !Task.isCancelled {
                var feed: HostEventFeed?
                do {
                    let opened = try await open()
                    feed = opened
                    for try await frame in opened.frames {
                        attempt = 0
                        // A frame that is not an event (or a newer shape) is not the upgrade's.
                        guard let events = try? ReplayEvent.frame(frame).events,
                              let progress = HostUpgradeProgress.latest(in: events) else { continue }
                        self?.applyUpgrade(progress)
                    }
                } catch {}
                await feed?.close()
                if Task.isCancelled { return }
                do { try await Task.sleep(for: waits[min(attempt, waits.count - 1)]) } catch { return }
                attempt += 1
            }
        }
    }

    /// The first item is T3's whole provider list, then each recheck's. A
    /// stream that ends or fails is opened again after a short wait; the
    /// last list stays meanwhile.
    private func readProviders() -> Task<Void, Never> {
        let rpc = rpc
        return Task { @MainActor [weak self] in
            let waits: [Duration] = [.seconds(1), .seconds(2), .seconds(5), .seconds(15)]
            var attempt = 0
            while !Task.isCancelled {
                do {
                    let stream = try await rpc.stream(T3ProviderConfigEvent.tag, payload: T3ProviderConfigEvent.payload)
                    for try await item in stream {
                        // Each part reads by itself: one that fails is logged and the others still apply.
                        // Settings' provider instances say which registry agents are installed.
                        if case .instances(let instances)? = self?.read(T3ProviderInstancesEvent.self, item) {
                            self?.providerInstances = instances
                        }
                        if case .hidden(let models)? = self?.read(T3ModelPreferencesEvent.self, item) {
                            self?.hiddenModels = models
                        }
                        if case .settings(let settings, let policyKnown)? = self?.read(T3AgentSettingsEvent.self, item) {
                            self?.noteAgentSettings(settings, policyKnown: policyKnown)
                        }
                        if case .settings(let settings)? = self?.read(T3ProviderSettingsEvent.self, item) {
                            self?.providerSettings = settings
                        }
                        if case .capabilities(let capabilities)? = self?.read(T3EnvironmentEvent.self, item) {
                            self?.environment = capabilities
                        }
                        let providers: (event: T3ProviderConfigEvent, unreadable: [String])
                        do { providers = try T3ProviderConfigEvent.read(item) } catch {
                            self?.noteDecodeFailure("providers", error: String(describing: error))
                            throw error
                        }
                        // A provider this build cannot read is left out; the rest are still offered.
                        for unreadable in providers.unreadable { self?.noteDecodeFailure("provider", error: unreadable) }
                        guard case .providers(let list) = providers.event else { continue }
                        attempt = 0
                        self?.applyProviders(.success(list))
                    }
                } catch {
                    if Task.isCancelled || error is CancellationError { return }
                    self?.applyProviders(.failure(error))
                }
                do { try await Task.sleep(for: waits[min(attempt, waits.count - 1)]) } catch { return }
                attempt += 1
            }
        }
    }

    /// One part of a config stream item; nil with the failure noted when this build cannot read it.
    private func read<Part: Decodable>(_ type: Part.Type, _ item: Data) -> Part? {
        do { return try JSONDecoder().decode(type, from: item) } catch {
            noteDecodeFailure(String(describing: type), error: String(describing: error))
            return nil
        }
    }

    /// Diagnostics builds keep what could not be read and log it; Release drops it.
    private func noteDecodeFailure(_ part: String, error: String) {
        #if WONDER_DIAGNOSTICS
        configDecodeFailures.append(part + ": " + error)
        if configDecodeFailures.count > 20 { configDecodeFailures.removeFirst(configDecodeFailures.count - 20) }
        DiagnosticJournal.shared.record(DiagnosticEvent(operation: "t3.config.decode", phase: "failed"))
        NSLog("Cupola: T3 config %@ unreadable: %@", part, error)
        #endif
    }

    /// T3's settings as a stream item or `server.updateSettings` answer said
    /// them. Only the snapshot carries the policy; later items keep the last.
    func noteAgentSettings(_ settings: T3AgentSettings, policyKnown: Bool) {
        var next = settings
        if !policyKnown, let current = agentSettings { next.locked = current.locked; next.managedBy = current.managedBy }
        agentSettings = next
    }

    /// Writes T3 settings (`server.updateSettings`); T3 answers with the whole
    /// settings, which the page shows at once (the stream says it again).
    func updateSettings(_ update: T3AgentSettings.Update) async throws {
        let answer = try await store.call(T3AcpRegistry.updateSettingsTag, payload: update, as: T3JSON.self)
        noteAgentSettings(T3AgentSettings(settings: answer), policyKnown: false)
    }

    /// Writes T3's provider settings (the default model, a provider turned on
    /// or off). T3 answers with the whole settings, shown at once; the stream
    /// says them again, and the provider list follows by itself.
    func updateProviderSettings(_ update: some Encodable & Sendable) async throws {
        let answer = try await store.call(T3ProviderSetupCalls.updateSettings, payload: update, as: T3JSON.self)
        providerSettings = T3ProviderSettings(settings: answer)
    }

    /// A stream beside the chat streams on the same connection (a provider's
    /// sign-in or install progress), decoded item by item.
    func stream<Item: Decodable & Sendable>(_ tag: String, payload: some Encodable & Sendable, as type: Item.Type) async throws -> T3Stream<Item> {
        try await rpc.stream(tag, payload: payload).decoded(as: type)
    }

    /// The app left the foreground: the streams end and the cache is written.
    func stop() {
        providerReader?.cancel(); providerReader = nil
        upgradeReader?.cancel(); upgradeReader = nil
        let store = store
        Task { await store.stop() }
    }

    /// The pairing ended or changed.
    func shutdown() {
        observer?.cancel()
        providerReader?.cancel(); providerReader = nil
        upgradeReader?.cancel(); upgradeReader = nil
        let store = store, rpc = rpc
        Task {
            await store.shutdown()
            await rpc.close()
        }
    }

    #if WONDER_DIAGNOSTICS
    private func noteGrowth(_ update: T3ChatStore.Update) {
        for (id, state) in update.threads {
            guard let items = state.projection?.turnItems else { continue }
            var streaming: Int?
            for case .assistantMessage(let message) in items where message.streaming { streaming = message.text.count }
            guard let streaming else { replyLengths[id] = nil; continue }
            if let before = replyLengths[id], streaming > before { replyGrowths += 1 }
            replyLengths[id] = streaming
        }
    }
    #endif
}

/// One subscription to the computer's host events: its frames (an event's
/// JSON, or an array of them) and how to end it.
struct HostEventFeed {
    let frames: AsyncThrowingStream<Data, Error>
    let close: @Sendable () async -> Void
}

/// The upgrade's progress for the Chats list. Its own object, so only the
/// list's progress line follows it, not every view of the connection.
@MainActor final class HostUpgradeState: ObservableObject {
    @Published private(set) var progress: HostUpgradeProgress?
    func note(_ next: HostUpgradeProgress?) {
        if progress != next { progress = next }
    }
}

/// Computers whose Cupola predates T3 (their sealed channel advertises no
/// `t3Socket`), by host installation ID. The phone reads no chats from them;
/// the shell shows "Update Cupola on your computer" instead.
@MainActor final class HostUpdateRegistry: ObservableObject {
    static let shared = HostUpdateRegistry()
    @Published private(set) var olderHosts: Set<String> = []
    func set(_ host: String, older: Bool) {
        if older { if !olderHosts.contains(host) { olderHosts.insert(host) } }
        else if olderHosts.contains(host) { olderHosts.remove(host) }
    }
    func older(_ host: String) -> Bool { olderHosts.contains(host) }
}

// MARK: Modes

extension ConnectionModel {
    /// The modes a T3 chat's composer shows: a change on its way, else what
    /// the chat list says. Nil for chats that are not T3's.
    func t3Modes(_ chatID: String) -> T3ThreadModes? {
        guard t3Active else { return nil }
        return t3ModeChanges[chatID] ?? projects.details[chatID]?.t3Modes
    }

    /// Sends T3 what changes between the chat's modes and `desired`. Sending
    /// waits until T3 has them; a refusal puts the chat's own modes back and
    /// says so in the composer.
    func setT3Modes(_ desired: T3ThreadModes, chatID: String) {
        guard let wire = t3, !accessEnded, !previewMode, !savingComposerSettings.contains(chatID),
              let current = t3Modes(chatID) else { return }
        let commands = T3Outgoing.modes(threadId: chatID, from: current, to: desired) { "cupola:mode:" + UUID().uuidString }
        guard !commands.isEmpty else { return }
        let scope = assignmentScope
        savingComposerSettings.insert(chatID); controlErrors[chatID] = nil
        t3ModeChanges[chatID] = desired
        Task { [weak self] in
            var failure: Error?
            for command in commands {
                do { _ = try await wire.store.dispatch(command) } catch { failure = error; break }
            }
            guard let self, scope == self.assignmentScope else { return }
            self.savingComposerSettings.remove(chatID)
            if self.projects.details[chatID]?.t3Modes == desired { self.t3ModeChanges[chatID] = nil }
            guard let failure else { return }
            self.t3ModeChanges[chatID] = nil
            let lost = (failure as? T3RPCError)?.isConnectionLoss ?? true
            self.controlErrors[chatID] = lost
                ? "The mode wasn’t changed: \(self.macName) isn’t answering. Try again when it’s back."
                : "\(self.macName) didn’t take the mode change. The chat keeps its current mode."
        }
    }
}

// MARK: ACP agents

extension ConnectionModel {
    /// The registry agents this computer has installed, by name.
    var t3AcpInstalled: [T3AcpRegistry.Installed] { T3AcpRegistry.installed(t3ProviderInstances) }

    /// Searches the computer's ACP registry. An empty query lists every agent.
    func t3AcpSearch(_ query: String) async throws -> [T3AcpRegistry.Agent] {
        guard let wire = t3 else { throw PairingFailure.response(404) }
        return try await wire.store.call(T3AcpRegistry.searchTag, payload: T3AcpRegistry.SearchInput(query: query),
                                         as: T3AcpRegistry.SearchResult.self).agents
    }

    /// The computer downloads and checks the agent, then adds it as a
    /// provider so New chat offers it (T3 lists it in `subscribeServerConfig`).
    func t3AcpInstall(_ agent: T3AcpRegistry.Agent) async throws {
        guard let wire = t3 else { throw PairingFailure.response(404) }
        _ = try await wire.store.call(T3AcpRegistry.prepareTag, payload: T3AcpRegistry.AgentInput(agentId: agent.id),
                                      as: T3AcpRegistry.PrepareResult.self)
        let taken = Set(t3ProviderInstances.keys).union(projects.t3Providers?.providers.map(\.instanceId) ?? [])
        let update = T3AcpRegistry.install(agent, instanceId: T3AcpRegistry.instanceId(name: agent.name, existing: taken))
        _ = try await wire.store.call(T3AcpRegistry.updateSettingsTag, payload: update, as: T3JSON.self)
    }

    /// Removes the agent from New chat, then its downloaded files. Nil when
    /// both went; a message when the agent is gone but its files stay.
    func t3AcpRemove(_ installed: T3AcpRegistry.Installed) async throws -> String? {
        guard let wire = t3 else { throw PairingFailure.response(404) }
        _ = try await wire.store.call(T3AcpRegistry.updateSettingsTag, payload: T3AcpRegistry.remove(instanceId: installed.instanceId),
                                      as: T3JSON.self)
        do {
            _ = try await wire.store.call(T3AcpRegistry.uninstallTag, payload: T3AcpRegistry.AgentInput(agentId: installed.agentId),
                                          as: T3AcpRegistry.UninstallResult.self)
            return nil
        } catch {
            return "\(installed.name) is removed, but its files are still on \(macName)."
        }
    }
}

/// Settings › a computer that serves T3 › ACP agents: the agents installed
/// from the ACP registry, and the registry to search. Install puts an agent
/// in New chat's picker; swiping one away removes it from the computer.
struct ACPAgentsView: View {
    @ObservedObject var model: ConnectionModel
    @State private var query = ""
    @State private var results: [T3AcpRegistry.Agent] = []
    @State private var searched = false
    @State private var searchFailure: String?
    /// Agents being installed or removed: their row shows progress and takes no second tap.
    @State private var busy: Set<String> = []
    /// A failed install or removal: what failed, and why.
    @State private var failure: (title: String, message: String)?

    private var installed: [T3AcpRegistry.Installed] { model.t3AcpInstalled }
    private var installedAgents: Set<String> { Set(installed.map(\.agentId)) }
    private var catalog: T3ProviderCatalog? { model.projects.t3Providers }
    /// Which agents are installed comes with T3's provider list; until it is
    /// read, Install would offer agents the computer already has.
    private var installedKnown: Bool { catalog != nil }

    var body: some View {
        WonderList {
            if !installed.isEmpty {
                Section {
                    ForEach(installed) { agent in installedRow(agent) }
                        .onDelete { offsets in offsets.map { installed[$0] }.forEach(remove) }
                } header: {
                    Text("On \(model.macName)")
                }
            }
            Section {
                if let searchFailure {
                    Text(searchFailure).foregroundStyle(.secondary).accessibilityIdentifier("acp-search-failure")
                } else if !searched || (!installedKnown && !model.projects.t3ProvidersUnreadable) {
                    HStack { Spacer(); ProgressView(); Spacer() }.frame(minHeight: 44)
                } else if results.isEmpty {
                    Text(query.isEmpty ? "The registry has no agents for \(model.macName)." : "No agents match “\(query)”.")
                        .foregroundStyle(.secondary).accessibilityIdentifier("acp-search-empty")
                }
                if searched, searchFailure == nil, installedKnown || model.projects.t3ProvidersUnreadable {
                    ForEach(results) { agent in registryRow(agent) }
                }
            } header: {
                Text("ACP registry")
            } footer: {
                if installedKnown {
                    Text("\(model.macName) downloads the agent and checks it against the registry. Installed agents appear in New chat.")
                } else if model.projects.t3ProvidersUnreadable {
                    Text("\(model.macName) didn’t say which agents it has, so installing waits until it does.")
                }
            }
        }
        .searchable(text: $query, prompt: "Search agents")
        .navigationTitle("ACP agents").navigationBarTitleDisplayMode(.inline)
        .task(id: query) {
            // Typing settles before the computer is asked.
            if !query.isEmpty { do { try await Task.sleep(for: .milliseconds(300)) } catch { return } }
            await search()
        }
        .refreshable { await search() }
        .alert(failure?.title ?? "", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(failure?.message ?? "") }
        .accessibilityIdentifier("acp-agents")
    }

    private func search() async {
        do {
            let found = try await model.t3AcpSearch(query)
            guard !Task.isCancelled else { return }
            results = found; searchFailure = nil
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            searchFailure = T3AcpRegistry.failure(error, computer: model.macName)
        }
        searched = true
    }

    private func installedRow(_ agent: T3AcpRegistry.Installed) -> some View {
        let provider = catalog?.providers.first { $0.instanceId == agent.instanceId }
        return HStack(spacing: 12) {
            ACPAgentTile(name: agent.name, accent: provider?.accentColor)
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.name)
                // Why New chat can't use it yet, in T3's words; nothing when it can.
                if let reason = provider?.unavailableReason {
                    Text(reason).font(.footnote).foregroundStyle(.secondary)
                } else if provider == nil {
                    Text("Starting on \(model.macName)…").font(.footnote).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            if busy.contains(agent.agentId) { ProgressView() }
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("acp-installed:" + agent.agentId)
        .swipeActions {
            Button("Remove", role: .destructive) { remove(agent) }.disabled(busy.contains(agent.agentId))
        }
        .contextMenu {
            Button("Remove from \(model.macName)", systemImage: "trash", role: .destructive) { remove(agent) }
        }
    }

    private func registryRow(_ agent: T3AcpRegistry.Agent) -> some View {
        let isInstalled = installedAgents.contains(agent.id)
        // An installed agent keeps the tile it has in New chat.
        let accent = installed.first { $0.agentId == agent.id }
            .flatMap { mine in catalog?.providers.first { $0.instanceId == mine.instanceId }?.accentColor }
        return HStack(alignment: .top, spacing: 12) {
            ACPAgentTile(name: agent.name, accent: accent)
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.name)
                if !agent.description.isEmpty {
                    Text(agent.description).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
                Text(([agent.authors.first, "Version \(agent.version)"] as [String?]).compactMap { $0 }.joined(separator: " · "))
                    .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            Group {
                if busy.contains(agent.id) {
                    ProgressView().accessibilityLabel("Installing \(agent.name)")
                } else if isInstalled {
                    Text("Installed").font(.subheadline).foregroundStyle(.secondary)
                        .accessibilityIdentifier("acp-installed-badge:" + agent.id)
                } else {
                    Button("Install") { install(agent) }
                        .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small)
                        .disabled(model.accessEnded || !installedKnown)
                        .accessibilityLabel("Install \(agent.name)")
                        .accessibilityIdentifier("acp-install:" + agent.id)
                }
            }
            .frame(minHeight: 30)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("acp-agent:" + agent.id)
    }

    private func install(_ agent: T3AcpRegistry.Agent) {
        guard busy.insert(agent.id).inserted else { return }
        Task {
            defer { busy.remove(agent.id) }
            do { try await model.t3AcpInstall(agent) }
            catch { failure = ("Couldn’t install \(agent.name)", T3AcpRegistry.failure(error, computer: model.macName)) }
        }
    }

    private func remove(_ agent: T3AcpRegistry.Installed) {
        guard busy.insert(agent.agentId).inserted else { return }
        Task {
            defer { busy.remove(agent.agentId) }
            do {
                if let leftover = try await model.t3AcpRemove(agent) { failure = ("Files left on \(model.macName)", leftover) }
            } catch { failure = ("Couldn’t remove \(agent.name)", T3AcpRegistry.failure(error, computer: model.macName)) }
        }
    }
}

/// An ACP agent's initials on a tile, as New chat shows agents without artwork.
struct ACPAgentTile: View {
    let name: String
    let accent: String?
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 28
    private var initials: String {
        let parts = name.split { !$0.isLetter && !$0.isNumber }
        let letters = parts.count > 1 ? parts.prefix(2).compactMap(\.first) : Array(parts.first?.prefix(2) ?? "")
        return String(letters).uppercased()
    }
    var body: some View {
        Text(initials)
            .font(.system(size: size * (initials.count > 1 ? 0.42 : 0.55), weight: .bold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(ProviderIcon.tile(accent), in: RoundedRectangle(cornerRadius: size * 0.22, style: .continuous))
            .accessibilityHidden(true)
    }
}

// MARK: Projects, search and thread actions

extension ConnectionModel {
    /// T3's chat list as last received, for actions that read it (archived chats, search titles).
    var t3ShellSnapshot: T3ShellSnapshot? { t3?.store.shell.snapshot }

    /// A Project T3 just answered a create with joins the chat list now, ahead of the list's own delta.
    func t3Adopt(created project: T3ProjectShell) { t3?.store.adopt(created: project) }

    /// The open thread's projection, for Edit from here.
    func t3Projection(_ threadId: String) -> T3ThreadProjection? { t3?.store.thread(threadId)?.projection }

    /// Sends one command to T3 (`orchestration.dispatchCommand`).
    func t3Send(_ command: T3Command) async throws {
        guard let wire = t3, !accessEnded else { throw PairingFailure.response(401) }
        do { _ = try await wire.store.dispatch(command) } catch { throw Self.t3Mapped(error) }
    }

    /// A unary T3 RPC beside the chat streams.
    func t3Call<Response: Decodable & Sendable>(_ tag: String, payload: some Encodable & Sendable, as type: Response.Type) async throws -> Response {
        guard let wire = t3, !accessEnded else { throw PairingFailure.response(401) }
        do { return try await wire.store.call(tag, payload: payload, as: type) } catch { throw Self.t3Mapped(error) }
    }

    /// T3's answers in the shapes the management screens already read: a
    /// failure T3 or the host stated is a refusal (nothing changed, in their
    /// words), a lost connection stays unconfirmed, a server crash is a 500.
    static func t3Mapped(_ error: Error) -> Error {
        guard let failure = error as? T3RPCError else { return error }
        switch failure {
        case .failure(let typed):
            return PairingFailure.hostMessage(422, typed.message.flatMap { $0.isEmpty ? nil : $0 } ?? "Your computer didn’t accept this change.")
        case .refused(_, let message): return PairingFailure.hostMessage(403, message)
        case .defect: return PairingFailure.response(500)
        case .disconnected, .pingTimeout, .interrupted, .closed: return URLError(.networkConnectionLost)
        case .malformed: return PairingFailure.response(502)
        }
    }

    /// A T3 command ID for one action.
    static func t3CommandId(_ action: String) -> String { "cupola:\(action):" + UUID().uuidString.lowercased() }

    /// Message search on T3 (`orchestration.searchThreads`), named by the chat list's titles.
    func t3SearchMessages(_ query: String) async throws -> MessageSearchPage {
        let result = try await t3Call(T3ThreadSearch.tag, payload: T3ThreadSearch.Input(query: query), as: T3ThreadSearch.Result.self)
        guard let shell = t3ShellSnapshot else { return MessageSearchPage() }
        return T3ThreadSearch.page(result, query: query, shell: shell)
    }

    /// One folder's subfolders on T3 (`filesystem.browse`); nil is the home folder.
    func t3Folders(_ path: String?, showHidden: Bool) async throws -> MacLocationPage {
        let result = try await t3Call(T3FolderBrowse.tag, payload: T3FolderBrowse.Input(folder: path), as: T3FolderBrowse.Result.self)
        return T3FolderBrowse.page(result, showHidden: showHidden)
    }

    // MARK: Composer

    /// One staged photo or file sent to T3's upload link (`T3Upload`), as the
    /// record Send names it by. The computer checks its size, hash and type;
    /// a refusal is a `T3Upload.Failure` with the sentence for its chip.
    func t3UploadAttachment(_ file: StagedFile, chat: String, wire: T3ChatWire,
                            progress: @escaping @MainActor (Int, Int) -> Void = { _, _ in }) async throws -> ConversationFile {
        guard let send = t3UploadSend, !accessEnded else { throw PairingFailure.missingIdentity }
        let (data, mime, name) = (file.data, file.mimeType, file.name)
        let ready = await Task.detached(priority: .userInitiated) { () -> (data: Data, mime: String, name: String, sha256: String) in
            let prepared = T3Composer.prepared(data, mimeType: mime, name: name)
            return (prepared.data, prepared.mimeType, prepared.name, ConversationFile.digest(prepared.data))
        }.value
        try Task.checkCancellation()
        let attachment = try await T3Upload.upload(ready.data, sha256: ready.sha256, name: ready.name, mimeType: ready.mime,
            call: { tag, payload in try await wire.store.call(tag, payloadJSON: payload) },
            send: send, progress: { received, total in progress(received, total) })
        let now = Date().formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        guard let record = T3Composer.file(attachment, sha256: ready.sha256, updatedAt: now) else { throw FileFailure.integrity }
        // The sent bubble and the composer's chip read the chat's files.
        files[chat, default: []].removeAll { $0.id == record.id }
        files[chat, default: []].append(record)
        return record
    }

    /// The `/` list on T3: the chat's provider's commands and skills for its folder.
    func t3ComposerCommands(_ conversationID: String) -> ComposerCommandCatalog {
        T3Composer.catalog(provider: t3Provider(conversationID), cwd: projects.details[conversationID]?.workingFolder)
    }

    /// `@` on T3: `projects.searchEntries` in the chat's folder.
    func t3SearchFiles(_ conversationID: String, query: String) async throws -> WorkspaceSearchResults {
        guard let cwd = projects.details[conversationID]?.workingFolder, !cwd.isEmpty else { return WorkspaceSearchResults(entries: []) }
        let result = try await t3Call(T3Composer.searchTag, payload: T3Composer.SearchInput(cwd: cwd, query: query),
                                      as: T3Composer.SearchResult.self)
        return T3Composer.files(result)
    }
}

// MARK: Files

extension ConnectionModel {
    /// The folder Files reads on T3: the chat's own (its worktree, else its
    /// Project's), or a Project folder New chat named (`project-files:…`).
    func t3FilesFolder(_ chat: ChatSummary) -> String? {
        if chat.id.hasPrefix("project-files:") {
            for project in projects.projects {
                for folder in project.folders where "project-files:\(project.id):\(folder.id)" == chat.id { return folder.path }
            }
            return nil
        }
        if let folder = projects.details[chat.id]?.workingFolder, !folder.isEmpty { return folder }
        guard let snapshot = t3?.store.shell.snapshot,
              let row = snapshot.threads.first(where: { $0.id == chat.id }) ?? snapshot.archivedThreads.first(where: { $0.id == chat.id })
        else { return nil }
        let folder = T3Projection.detail(row, project: snapshot.projects.first { $0.id == row.projectId }).workingFolder
        return folder.isEmpty ? nil : folder
    }

    /// Files' one root on T3, the chat's folder. A chat T3 gave no folder has none to show.
    func t3WorkspaceRoots(_ chat: ChatSummary) throws -> WorkspaceRootsResponse {
        guard let root = t3FilesFolder(chat).flatMap(T3Files.root) else {
            throw PairingFailure.hostMessage(404, "This chat has no folder on \(macName).")
        }
        return WorkspaceRootsResponse(available: true, detail: nil, roots: [root], attachments: files[chat.id] ?? [])
    }

    /// One folder of the chat's workspace, whole (T3 does not page).
    func t3WorkspaceDirectory(_ wire: T3ChatWire, root: WorkspaceRoot, path: String, showHidden: Bool) async throws -> WorkspaceDirectoryPage {
        do {
            let result = try await wire.store.call(T3Files.listTag, payload: T3Files.ListInput(cwd: root.path, directoryPath: path),
                                                   as: T3Files.Entries.self)
            return T3Files.page(result, path: path, showHidden: showHidden)
        } catch { throw T3Files.failure(error, computer: macName) }
    }

    /// A text file's first megabyte, as T3 reads it.
    func t3WorkspaceFile(_ wire: T3ChatWire, root: WorkspaceRoot, entry: WorkspaceEntry) async throws -> WorkspaceFileRead {
        guard T3Files.readable(mimeType: entry.mimeType) else {
            throw PairingFailure.hostMessage(415, "This file isn’t text, so it can’t be shown here. Open it on \(macName).")
        }
        do {
            let file = try await wire.store.call(T3Files.readTag, payload: T3Files.ReadInput(cwd: root.path, relativePath: entry.path),
                                                 as: T3Files.File.self)
            return T3Files.read(file)
        } catch { throw T3Files.failure(error, computer: macName) }
    }

    /// Files and folders in the chat's workspace whose path matches `query`,
    /// best match first. Only a T3 computer can search.
    var workspaceSearchAvailable: Bool { t3Active && !previewMode }

    func searchWorkspace(_ root: WorkspaceRoot, query: String) async throws -> [WorkspaceEntry] {
        guard let wire = t3, !accessEnded else { throw PairingFailure.missingIdentity }
        let trimmed = String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(256))
        guard !trimmed.isEmpty else { return [] }
        do {
            let result = try await wire.store.call(T3Files.searchTag, payload: T3Files.SearchInput(cwd: root.path, query: trimmed),
                                                   as: T3Files.Entries.self)
            return T3Files.results(result)
        } catch { throw T3Files.failure(error, computer: macName) }
    }
}

// MARK: Diffs and review

extension ConnectionModel {
    /// The folder T3 reviews a chat's branch in: its worktree, else its Project's folder.
    func t3ReviewFolder(_ chatID: String) -> String? {
        guard t3Active, let folder = projects.details[chatID]?.workingFolder, !folder.isEmpty else { return nil }
        return folder
    }

    /// Code changes in the chat's title menu: a Project chat on T3 with a folder.
    func offersT3CodeChanges(_ chat: ChatSummary) -> Bool {
        isProject(chat) && t3ReviewFolder(chat.id) != nil
    }

    /// Reads a reply's patches from T3 when its saved edits carry none (T3's
    /// checkpoints list files and counts; the diff is a request away). Nil
    /// off T3.
    func t3TurnPatches(_ chatID: String, turnID: String) -> (@MainActor () async throws -> [T3Diffs.FilePatch])? {
        guard let wire = t3 else { return nil }
        return { @MainActor [weak self] in
            guard let projection = wire.store.thread(chatID)?.projection,
                  let input = T3Diffs.turnInput(projection, runId: turnID) else {
                throw PairingFailure.hostMessage(404, "\(self?.macName ?? "Your computer") has no saved diff for this reply.")
            }
            let result = try await wire.store.call(T3Diffs.turnDiffTag, payload: input, as: T3Diffs.DiffResult.self)
            return T3Diffs.files(result.diff)
        }
    }

    /// Every change the chat made, from its first turn to its latest. Empty
    /// when no turn changed files yet.
    func t3ChatPatches(_ chatID: String) async throws -> [T3Diffs.FilePatch] {
        guard let wire = t3 else { throw PairingFailure.response(404) }
        // Opened with the chat (or at launch): its thread's first snapshot is a moment away.
        let deadline = ContinuousClock.now + .seconds(15)
        while wire.store.thread(chatID)?.projection == nil, ContinuousClock.now < deadline {
            if case .failed = wire.store.thread(chatID)?.status { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        guard let projection = wire.store.thread(chatID)?.projection else {
            throw PairingFailure.hostMessage(503, "This chat couldn’t be read from \(macName). Try again.")
        }
        guard let input = T3Diffs.fullInput(projection) else { return [] }
        return T3Diffs.files(try await wire.store.call(T3Diffs.fullThreadDiffTag, payload: input, as: T3Diffs.DiffResult.self).diff)
    }

    /// Uncommitted work, the branch against its base, or one commit.
    func t3ReviewSource(_ chatID: String, kind: T3Diffs.SourceKind, commit: String? = nil) async throws -> T3Diffs.Source? {
        guard let wire = t3, let folder = t3ReviewFolder(chatID) else { throw PairingFailure.response(404) }
        let input = T3Diffs.PreviewInput(cwd: folder, commitSha: commit, sourceKind: commit == nil ? kind : nil)
        let preview = try await wire.store.call(T3Diffs.diffPreviewTag, payload: input, as: T3Diffs.Preview.self)
        return preview.sources.first { $0.kind == kind } ?? preview.sources.first
    }

    /// The branch's own commits, newest first.
    func t3BranchCommits(_ chatID: String) async throws -> T3Diffs.BranchCommits {
        guard let wire = t3, let folder = t3ReviewFolder(chatID) else { throw PairingFailure.response(404) }
        return try await wire.store.call(T3Diffs.branchCommitsTag, payload: T3Diffs.BranchCommitsInput(cwd: folder),
                                         as: T3Diffs.BranchCommits.self)
    }

    /// One file's patch that its source left out (cut or deferred).
    func t3ReviewPatch(_ chatID: String, file: T3Diffs.FilePatch, source: T3Diffs.Source) async throws -> String {
        guard let wire = t3, let folder = t3ReviewFolder(chatID) else { throw PairingFailure.response(404) }
        let commit = source.kind == .commit ? source.headRef : nil
        let input = T3Diffs.PreviewInput(cwd: folder, commitSha: commit, sourceKind: commit == nil ? source.kind : nil,
                                         file: .init(path: file.path, previousPath: file.previousPath, sourceKind: source.kind))
        let preview = try await wire.store.call(T3Diffs.diffPreviewTag, payload: input, as: T3Diffs.Preview.self)
        return preview.sources.lazy.compactMap { T3Diffs.files($0.diff).first { $0.path == file.path }?.patch }.first ?? ""
    }

    /// The whole file with the branch's changes marked, for reading a change in context.
    func t3WholeFile(_ chatID: String, file: T3Diffs.FilePatch, source: T3Diffs.Source) async throws -> String {
        guard let wire = t3, let folder = t3ReviewFolder(chatID) else { throw PairingFailure.response(404) }
        let contents = try await wire.store.call(T3Diffs.fileContentsTag, payload: T3Diffs.contentsInput(file, source: source, cwd: folder),
                                                 as: T3Diffs.FileContents.self)
        return T3Diffs.wholeFilePatch(path: file.path, old: contents.oldContents, new: contents.newContents)
    }
}

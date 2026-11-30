import SwiftUI
import WonderPairing

// Settings › Agents › Providers on a computer that serves T3: one row per
// provider T3 reports (built-in and ACP agents, the ones turned off too) with a status word, then
// "Add an agent…"; each opens its page: Account (sign in, sign out, install),
// Usage, Defaults, the instruction and extras Cupola adds, and Advanced.

// MARK: - Calls

extension ConnectionModel {
    private var t3Setup: T3ChatWire {
        get throws { guard let t3 else { throw PairingFailure.response(404) }; return t3 }
    }

    /// The provider's sign-in flow on the computer, from its current state on.
    func t3ProviderSignIns(_ instanceId: String) async throws -> T3Stream<T3ProviderAuthState> {
        try await t3Setup.stream(T3ProviderSetupCalls.authSubscribe, payload: T3ProviderSetupCalls.Instance(instanceId), as: T3ProviderAuthState.self)
    }

    /// The provider's install on the computer, from its current state on.
    func t3ProviderInstalls(_ instanceId: String) async throws -> T3Stream<T3ProviderInstallState> {
        try await t3Setup.stream(T3ProviderSetupCalls.installSubscribe, payload: T3ProviderSetupCalls.Instance(instanceId), as: T3ProviderInstallState.self)
    }

    func t3ProviderSignIn(_ instanceId: String) async throws -> T3ProviderAuthState {
        try await t3Setup.store.call(T3ProviderSetupCalls.authStart, payload: T3ProviderSetupCalls.Start(instanceId: instanceId, methodId: nil),
                                     as: T3ProviderAuthState.self)
    }

    func t3ProviderCancelSignIn(_ instanceId: String, flowId: String) async throws {
        _ = try await t3Setup.store.call(T3ProviderSetupCalls.authCancel, payload: T3ProviderSetupCalls.Flow(instanceId: instanceId, flowId: flowId),
                                         as: T3ProviderAuthState.self)
    }

    func t3ProviderRespond(_ respond: T3ProviderSetupCalls.Respond) async throws {
        _ = try await t3Setup.store.call(T3ProviderSetupCalls.authRespond, payload: respond, as: T3ProviderAuthState.self)
    }

    func t3ProviderSignOut(_ instanceId: String) async throws {
        _ = try await t3Setup.store.call(T3ProviderSetupCalls.authLogout, payload: T3ProviderSetupCalls.Instance(instanceId), as: T3ProviderAuthState.self)
    }

    func t3ProviderInstall(_ instanceId: String) async throws -> T3ProviderInstallState {
        try await t3Setup.store.call(T3ProviderSetupCalls.installStart, payload: T3ProviderSetupCalls.Instance(instanceId), as: T3ProviderInstallState.self)
    }

    func t3ProviderCancelInstall(_ instanceId: String, operationId: String) async throws {
        _ = try await t3Setup.store.call(T3ProviderSetupCalls.installCancel,
                                         payload: T3ProviderSetupCalls.InstallOperation(instanceId: instanceId, operationId: operationId),
                                         as: T3ProviderInstallState.self)
    }

    /// Runs the provider's updater on the computer (`server.updateProvider`).
    /// T3 answers when the update ends with its provider list, which says how
    /// it went; its list stream carries each step meanwhile.
    func t3ProviderUpdate(_ provider: T3ProviderCatalog.Provider) async throws {
        let wire = try t3Setup
        let result = try await wire.store.call(T3ProviderSetupCalls.updateProvider,
                                               payload: T3ProviderSetupCalls.Update(driver: provider.driver, instanceId: provider.instanceId),
                                               as: T3ServerProviderUpdatedPayload.self)
        // Another computer's answer never lands on this one.
        if t3 === wire { t3ApplyProviders(.success(result.providers)) }
    }

    /// Hides a model from New chat on this computer (T3's own picker too), or shows it again.
    func t3SetModelHidden(_ instanceId: String, model: String, hidden: Bool) async throws {
        _ = try await t3Setup.store.call(T3ProviderSetupCalls.updateSettings,
                                         payload: T3ProviderSetupCalls.ModelHidden(instanceId: instanceId, model: model, hidden: hidden), as: T3JSON.self)
    }

    /// Makes a model the one new chats on this computer start with, with its
    /// effort and speed (T3's `defaultModelSelection`; T3's own apps follow it too).
    func t3SetDefaultModel(_ choice: T3DefaultModel) async throws {
        let wire = try t3Setup
        guard let catalog = projects.t3Providers else { throw PairingFailure.response(404) }
        let selection = catalog.selection(instanceId: choice.instanceId, model: choice.model, effort: choice.effort, speed: choice.speed)
        try await wire.updateProviderSettings(T3ProviderSetupCalls.DefaultModel(selection))
    }

    /// Turns a provider on or off on this computer (T3's provider instance
    /// `enabled`). T3 answers with its settings; its provider list follows.
    func t3SetProviderEnabled(_ provider: T3ProviderCatalog.Provider, enabled: Bool) async throws {
        let wire = try t3Setup
        try await wire.updateProviderSettings(T3ProviderSetupCalls.Enabled(
            instanceId: provider.instanceId, driver: provider.driver, enabled: enabled,
            record: t3ProviderSettings.instances[provider.instanceId]))
    }

    /// Saves how the computer starts a provider (T3's provider instance: its
    /// driver config and environment); the next session it starts uses it.
    func t3SetProviderRuntime(_ provider: T3ProviderCatalog.Provider, _ entry: ProviderRuntimeSettings.Entry) async throws {
        let wire = try t3Setup
        try await wire.updateProviderSettings(T3ProviderSetupCalls.Runtime(
            instanceId: provider.instanceId, driver: provider.driver, entry: entry,
            record: t3ProviderSettings.instances[provider.instanceId]))
    }
}

// MARK: - Provider list

/// The status word with its dot, as the provider list and page header show it.
struct T3ProviderStatusLabel: View {
    let status: T3ProviderSetupState.Status
    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
            Text(status.word).foregroundStyle(.secondary)
        }
    }
    private var color: Color {
        switch status.tone {
        case .good: .green
        case .attention: .orange
        case .failure: .red
        case .neutral: Color(uiColor: .tertiaryLabel)
        }
    }
}

/// Agents › Providers on T3: every provider T3 reports, in T3's order, then
/// "Add an agent…" for the ACP registry. One that is turned off (T3 ships
/// most built-in ones off) reads "Off"; its page turns it on.
struct T3ProvidersSection: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var projects: ProjectLibrary
    @ObservedObject var library: ConnectionLibrary

    var body: some View {
        Section {
            if let catalog = projects.t3Providers {
                ForEach(catalog.all) { provider in
                    SettingsDestinationLink { T3ProviderPage(model: model, instanceId: provider.instanceId, library: library) } label: {
                        HStack(spacing: 12) {
                            ProviderIcon(family: provider.family, size: 22, provider: provider).frame(width: 28).accessibilityHidden(true)
                            Text(provider.name).lineLimit(1)
                            Spacer(minLength: 8)
                            T3ProviderStatusLabel(status: provider.setup.status)
                        }
                        .frame(minHeight: 36)
                        .accessibilityElement(children: .combine)
                    }
                    .accessibilityIdentifier("settings-provider:" + provider.instanceId).settingsRow("settings-provider:" + provider.instanceId)
                }
            } else if projects.t3ProvidersUnreadable {
                Text(computerIsOffline(model) ? (model.awaySentence ?? "\(model.macName) is offline.") : "\(model.macName) didn’t say which agents it has.")
                    .foregroundStyle(.secondary).frame(minHeight: 44, alignment: .leading)
                    .accessibilityIdentifier("t3-providers-unreadable")
            } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 44).accessibilityLabel("Loading providers")
            }
            SettingsDestinationLink { ACPAgentsView(model: model) } label: {
                Text("Add an agent…").foregroundStyle(Color.accentColor).frame(minHeight: 36)
            }
            .accessibilityIdentifier("settings-acp-agents").settingsRow("settings-acp-agents")
        } footer: {
            Text("Agents from the ACP registry install on \(model.macName) and appear in New chat.")
        }
    }
}

// MARK: - Provider page

/// One provider on a computer that serves T3.
struct T3ProviderPage: View {
    @ObservedObject var model: ConnectionModel
    let instanceId: String
    var library: ConnectionLibrary?
    @ObservedObject private var projects: ProjectLibrary
    @Environment(\.dismiss) private var dismiss
    @State private var removing = false
    @State private var confirmRemove = false
    @State private var removeFailure: String?

    init(model: ConnectionModel, instanceId: String, library: ConnectionLibrary?) {
        self.model = model; self.instanceId = instanceId; self.library = library
        _projects = ObservedObject(wrappedValue: model.projects)
    }

    private var provider: T3ProviderCatalog.Provider? { projects.t3Providers?.provider(instanceId: instanceId) }
    /// The built-in providers whose start (program, arguments, environment) can be set here.
    private var known: AgentFamily? { provider.flatMap { AgentFamily(rawValue: $0.family.rawValue) } }
    private var installed: T3AcpRegistry.Installed? { model.t3AcpInstalled.first { $0.instanceId == instanceId } }

    var body: some View {
        WonderForm {
            if let provider {
                // Off: the switch is the page. On: it sits below everything else, since turning one off is rare.
                if !provider.enabled { T3ProviderEnabledSection(model: model, provider: provider) }
                if provider.enabled {
                    T3ProviderAccountSection(model: model, provider: provider)
                    if T3UsageLimits.read(provider) != nil {
                        SettingsProviderUsageSection(model: model, family: provider.family)
                    }
                    T3ProviderDefaultsSection(model: model, provider: provider)
                    if let known, provider.setup.installed, T3ProviderRuntime.supported(driver: provider.driver) {
                        Section {
                            T3ProviderRuntimeRow(model: model, provider: provider, family: known)
                        } header: { Text("Advanced") }
                        .id(SettingsSearch.Anchor.runtime.id)
                    }
                    // A registry agent is removed instead (below).
                    if !provider.isACP { T3ProviderEnabledSection(model: model, provider: provider) }
                }
                if let installed {
                    Section {
                        Button(role: .destructive) { confirmRemove = true } label: {
                            HStack {
                                Text("Remove from \(model.macName)")
                                if removing { Spacer(); ProgressView() }
                            }
                        }
                        .disabled(removing || model.accessEnded)
                        .accessibilityIdentifier("provider-remove:" + instanceId)
                        if let removeFailure {
                            Text(removeFailure).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("provider-remove-failure")
                        }
                    } footer: {
                        Text("\(installed.name) leaves New chat. Its chats stay.")
                    }
                    .confirmationDialog("Remove \(installed.name) from \(model.macName)?", isPresented: $confirmRemove, titleVisibility: .visible) {
                        Button("Remove", role: .destructive) { remove(installed) }
                    }
                }
            } else {
                Section {
                    Text("\(model.macName) no longer lists this agent.").foregroundStyle(.secondary)
                        .accessibilityIdentifier("provider-gone")
                }
            }
        }
        // The page's id sits inside the title modifier, so the Duo's own Back keeps its id.
        .accessibilityIdentifier("provider-page:" + instanceId)
        .settingsNavigationTitle(provider?.name ?? "Provider").navigationBarTitleDisplayMode(.inline)
    }

    private func remove(_ agent: T3AcpRegistry.Installed) {
        guard !removing else { return }
        removing = true; removeFailure = nil
        Task {
            defer { removing = false }
            do {
                if let leftover = try await model.t3AcpRemove(agent) { removeFailure = leftover } else { dismiss() }
            } catch {
                removeFailure = T3AcpRegistry.failure(error, computer: model.macName)
            }
        }
    }
}

// MARK: On or off

/// Whether the computer offers this provider at all (T3's provider instance
/// `enabled`). Off, T3 neither checks it nor lists it in New chat, here or in
/// Chrome. The switch shows the change while the computer applies it and goes
/// back, saying why, when the computer refuses.
struct T3ProviderEnabledSection: View {
    @ObservedObject var model: ConnectionModel
    let provider: T3ProviderCatalog.Provider
    /// The change on its way, until T3's provider list agrees.
    @State private var pending: Bool?
    @State private var failure: String?

    private var id: String { provider.instanceId }

    var body: some View {
        Section {
            Toggle(isOn: Binding(get: { pending ?? provider.enabled }, set: { set($0) })) {
                HStack(spacing: 10) {
                    // The page is already titled with the provider's name.
                    Text("Use on \(model.macName)").lineLimit(1)
                    if pending != nil { ProgressView().accessibilityLabel(pending == true ? "Turning on" : "Turning off") }
                }
            }
            .systemSwitch()
            .disabled(pending != nil || model.accessEnded || model.macConnected != true)
            .accessibilityIdentifier("provider-enabled:" + id)
            if let failure {
                Text(failure).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("provider-enabled-failure:" + id)
            }
        }
        .onChange(of: provider.enabled) { _, now in if pending == now { pending = nil } }
    }

    private func set(_ enabled: Bool) {
        guard pending == nil, enabled != provider.enabled else { return }
        pending = enabled; failure = nil
        Task {
            do {
                try await model.t3SetProviderEnabled(provider, enabled: enabled)
                // T3's provider list follows its settings; a list that never does ends the wait.
                try? await Task.sleep(for: .seconds(15))
                if pending == enabled { pending = nil }
            } catch {
                pending = nil
                failure = T3AgentSettings.failure(error, computer: model.macName)
            }
        }
    }
}

// MARK: Account

/// Signed in as whom, with Sign out; else Sign in, or Install when it is
/// missing. Sign-in and install run on the computer; this follows them
/// (`provider.auth.subscribe`, `provider.install.subscribe`) while the page is open.
struct T3ProviderAccountSection: View {
    @ObservedObject var model: ConnectionModel
    let provider: T3ProviderCatalog.Provider
    @State private var signIn: T3ProviderAuthState?
    @State private var install: T3ProviderInstallState?
    @State private var busy = false
    /// This page's `server.updateProvider` is unanswered.
    @State private var updating = false
    @State private var failure: String?
    @State private var confirmSignOut = false
    @State private var values: [String: String] = [:]
    /// The version this page's Update started from, until the page closes.
    @State private var updatedFrom: String?
    @Environment(\.openURL) private var openURL

    private var setup: T3ProviderSetupState { provider.setup }
    private var id: String { provider.instanceId }
    private var computer: String { model.macName }
    private var blocked: Bool { busy || model.accessEnded || model.macConnected != true }

    var body: some View {
        Section {
            HStack {
                // Signed in: the account itself names the row.
                Text(setup.installed ? (setup.signedIn ? (setup.account ?? "Signed in") : provider.name) : "On \(computer)")
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 8)
                T3ProviderStatusLabel(status: setup.status)
            }
            .frame(minHeight: 36)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("provider-status:" + id)
            content
            if let failure {
                Text(failure).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("provider-setup-failure:" + id)
            }
        } header: {
            Text(setup.installed ? "Account" : "Install")
        } footer: {
            footer
        }
        .id(SettingsSearch.Anchor.providerStatus.id)
        // Follows the computer's sign-in and install for this provider while the page is open.
        .task(id: model.assignmentScope + id) { await followSignIn() }
        .task(id: model.assignmentScope + id) { await followInstall() }
        .confirmationDialog("Sign out of \(provider.name) on \(computer)?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) { run { try await model.t3ProviderSignOut(id) } }
                .accessibilityIdentifier("provider-sign-out-confirm:" + id)
        } message: {
            Text("New chats with \(provider.name) can’t start until you sign in again.")
        }
    }

    @ViewBuilder private var content: some View {
        if let install, install.isActive {
            installProgress(install)
        } else if !setup.installed {
            if let install, install.phase == .failed || install.phase == .cancelled {
                Text(install.line(computer: computer)).font(.footnote).foregroundStyle(.secondary)
            }
            if setup.canInstall {
                Button("Install on \(computer)") {
                    run { install = try await model.t3ProviderInstall(id) }
                }
                .disabled(blocked)
                .accessibilityIdentifier("provider-install:" + id)
            } else if let url = setup.documentationURL {
                Link("How to install \(provider.name)", destination: url)
            }
        } else if let signIn, signIn.isActive || signIn.phase == .failed {
            flow(signIn)
        } else if setup.signedIn {
            if setup.canLogout {
                Button("Sign Out", role: .destructive) { confirmSignOut = true }
                    .disabled(blocked)
                    .accessibilityIdentifier("provider-sign-out:" + id)
            }
        } else if setup.status == .signIn {
            if setup.canAuthenticate {
                Button("Sign In") { run { signIn = try await model.t3ProviderSignIn(id) } }
                    .disabled(blocked)
                    .accessibilityIdentifier("provider-sign-in:" + id)
            }
        } else if let message = setup.message, setup.status != .ready {
            Text(message).font(.footnote).foregroundStyle(.secondary)
        }
        if let version = setup.version, setup.installed {
            LabeledContent("Version", value: setup.update.latest.map { "\(version) · Latest \($0)" } ?? version)
                .accessibilityIdentifier("provider-version:" + id)
            update(from: version)
        }
    }

    /// T3's update of the provider on the computer: Update while T3 can run
    /// it and the provider is behind, each step while it runs, then the new
    /// version above or T3's sentence for why it didn't change.
    @ViewBuilder private func update(from version: String) -> some View {
        let update = setup.update
        if update.running || updating {
            HStack(spacing: 10) {
                ProgressView()
                VStack(alignment: .leading, spacing: 2) {
                    Text("Updating on \(computer)…")
                    if case .running(let step?) = update.phase {
                        Text(step).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("provider-update-progress:" + id)
        } else {
            if case .failed(let sentence) = update.phase {
                Text(sentence).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("provider-update-failure:" + id)
            } else if let updatedFrom, updatedFrom != version, update.latest == nil {
                Text("Updated from \(updatedFrom).").font(.footnote).foregroundStyle(.secondary)
                    .accessibilityIdentifier("provider-update-result:" + id)
            }
            if update.available {
                Button("Update on \(computer)") {
                    updatedFrom = version
                    run(updating: true) { try await model.t3ProviderUpdate(provider) }
                }
                .disabled(blocked)
                .accessibilityIdentifier("provider-update:" + id)
            }
        }
    }

    @ViewBuilder private var footer: some View {
        if !setup.installed, setup.canInstall, install?.isActive != true {
            Text("\(computer) downloads \(provider.name) and checks it before it runs.")
        } else if setup.status == .signIn, !setup.canAuthenticate {
            Text("Sign in to \(provider.name) on \(computer), then come back.")
        } else if setup.status == .signIn, signIn?.isActive != true {
            Text("\(provider.name) signs in on \(computer). You finish in a browser here or there.")
        }
    }

    private func installProgress(_ state: T3ProviderInstallState) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let fraction = state.fraction {
                ProgressView(value: fraction)
            } else {
                ProgressView().frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Text(state.line(computer: computer)).font(.footnote).foregroundStyle(.secondary)
                Spacer(minLength: 8)
                if let operation = state.operationId {
                    Button("Stop") { run { try await model.t3ProviderCancelInstall(id, operationId: operation) } }
                        .font(.footnote).disabled(busy)
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("provider-install-progress:" + id)
    }

    /// One step of a sign-in on the computer.
    @ViewBuilder private func flow(_ state: T3ProviderAuthState) -> some View {
        switch state.phase {
        case .failed:
            Text(state.message ?? "Signing in didn’t finish on \(computer).").font(.footnote).foregroundStyle(.secondary)
            Button("Try Again") { run { signIn = try await model.t3ProviderSignIn(id) } }.disabled(blocked)
        case .starting, .verifying:
            HStack(spacing: 10) {
                ProgressView()
                Text(state.phase == .starting ? "Starting sign-in on \(computer)…" : "Checking with \(provider.name)…").foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("provider-sign-in-progress:" + id)
        default:
            switch state.interaction {
            case .deviceCode(_, let url, let code):
                VStack(alignment: .leading, spacing: 8) {
                    Text("Enter this code on \(provider.name)’s sign-in page:").font(.subheadline)
                    HStack {
                        Text(code).font(.title2.monospaced().weight(.semibold)).textSelection(.enabled)
                            .accessibilityIdentifier("provider-device-code:" + id)
                        Spacer(minLength: 8)
                        Button { UIPasteboard.general.string = code } label: { Image(systemName: "doc.on.doc") }
                            .buttonStyle(.borderless).accessibilityLabel("Copy code")
                    }
                }
                .padding(.vertical, 4)
                Button("Open Sign-In Page") { openURL(url) }.accessibilityIdentifier("provider-sign-in-open:" + id)
            case .browser(let interaction, let url, let consent):
                Text("\(provider.name) opens a sign-in page. When you finish, \(computer) is signed in.").font(.subheadline)
                Button("Open Sign-In Page") {
                    if consent, let flow = state.flowId {
                        run { try await model.t3ProviderRespond(.browser(instanceId: id, flowId: flow, interactionId: interaction, accept: true)) }
                    }
                    openURL(url)
                }
                .accessibilityIdentifier("provider-sign-in-open:" + id)
            case .credentials(let interaction, let fields):
                ForEach(fields) { field in
                    if field.secret {
                        SecureField(field.label, text: binding(field.name)).textContentType(.password)
                    } else {
                        TextField(field.label, text: binding(field.name)).textInputAutocapitalization(.never).autocorrectionDisabled()
                    }
                }
                Button("Sign In") {
                    guard let flow = state.flowId else { return }
                    let sent = values
                    run {
                        try await model.t3ProviderRespond(.credentials(instanceId: id, flowId: flow, interactionId: interaction, values: sent))
                        values = [:]
                    }
                }
                .disabled(blocked || fields.contains { (values[$0.name] ?? "").isEmpty })
            case .terminal(_, let output):
                Text("\(provider.name) is signing in in a terminal on \(computer). Finish there.").font(.subheadline)
                if let last = output.split(whereSeparator: \.isNewline).suffix(3).joined(separator: "\n").nonEmptyText {
                    Text(last).font(.footnote.monospaced()).foregroundStyle(.secondary).lineLimit(3)
                }
            case .unknown, nil:
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Finish signing in on \(computer).").foregroundStyle(.secondary)
                }
            }
            if let flow = state.flowId {
                Button("Cancel", role: .cancel) { run { try await model.t3ProviderCancelSignIn(id, flowId: flow) } }
                    .disabled(busy).accessibilityIdentifier("provider-sign-in-cancel:" + id)
            }
        }
    }

    private func binding(_ name: String) -> Binding<String> {
        Binding(get: { values[name] ?? "" }, set: { values[name] = $0 })
    }

    private func run(updating update: Bool = false, _ action: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true; failure = nil; updating = update
        Task {
            defer { busy = false; updating = false }
            do { try await action() } catch is CancellationError { return } catch {
                failure = T3ProviderSetupCalls.failure(error, computer: computer)
            }
        }
    }

    private func followSignIn() async {
        guard model.t3Active, !model.previewMode, let states = try? await model.t3ProviderSignIns(id) else { return }
        do { for try await state in states { signIn = state } } catch {}
    }

    private func followInstall() async {
        guard model.t3Active, !model.previewMode, let states = try? await model.t3ProviderInstalls(id) else { return }
        do { for try await state in states { install = state } } catch {}
    }
}

private extension String {
    var nonEmptyText: String? { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : self }
}

// MARK: Defaults

/// The model, reasoning effort and speed new chats start with, from T3's
/// models and saved as T3's own default (`settings.defaultModelSelection`), so
/// every provider T3 lists has it, and which models New chat shows. T3 keeps
/// one default: choosing here names this provider's model, replacing another
/// provider's.
struct T3ProviderDefaultsSection: View {
    @ObservedObject var model: ConnectionModel
    let provider: T3ProviderCatalog.Provider
    /// The choice on its way, shown until the computer answers.
    @State private var sent: T3DefaultModel?
    @State private var failure: String?

    private var saving: Bool { sent != nil }
    private var shown: [T3ProviderSettingsModel] { provider.settingsModels.filter { !$0.hidden } }
    /// The computer's default when it is one of this provider's models.
    private var stored: T3DefaultModel? {
        let choice = sent ?? model.t3ProviderSettings.defaultModel
        return choice?.instanceId == provider.instanceId ? choice : nil
    }
    private var selected: T3ProviderSettingsModel? {
        shown.first { $0.id == stored?.model } ?? shown.first(where: \.isDefault) ?? shown.first
    }
    /// Another provider whose model is the computer's default now.
    private var otherDefault: String? {
        guard stored == nil, let other = model.t3ProviderSettings.defaultModel else { return nil }
        return model.projects.t3Providers?.provider(instanceId: other.instanceId)?.name
    }

    var body: some View {
        if !provider.settingsModels.isEmpty {
            Section {
                if let selected {
                    Picker("Model", selection: Binding(get: { selected.id }, set: { save(model: $0, effort: nil, speed: nil) })) {
                        ForEach(shown) { Text($0.name).tag($0.id) }
                    }
                    .disabled(saving || model.accessEnded)
                    .accessibilityIdentifier("provider-default-model:" + provider.instanceId)
                    .settingsRow("provider-default-model:" + provider.family.rawValue)
                    if !selected.efforts.isEmpty {
                        Picker("Reasoning effort", selection: Binding(
                            get: { stored?.model == selected.id ? (stored?.effort ?? selected.defaultEffort ?? "") : (selected.defaultEffort ?? "") },
                            set: { save(model: selected.id, effort: $0, speed: stored?.speed) })) {
                            ForEach(selected.efforts) { Text($0.label).tag($0.id) }
                        }
                        .disabled(saving || model.accessEnded)
                        .accessibilityIdentifier("provider-default-effort:" + provider.instanceId)
                    }
                    if !selected.speeds.isEmpty {
                        Picker("Speed", selection: Binding(
                            get: { stored?.model == selected.id ? (stored?.speed ?? selected.defaultSpeed ?? "") : (selected.defaultSpeed ?? "") },
                            set: { save(model: selected.id, effort: stored?.effort, speed: $0) })) {
                            ForEach(selected.speeds) { Text($0.label).tag($0.id) }
                        }
                        .disabled(saving || model.accessEnded)
                        .accessibilityIdentifier("provider-default-speed:" + provider.instanceId)
                    }
                }
                SettingsDestinationLink { T3ModelsShownView(model: model, instanceId: provider.instanceId) } label: {
                    LabeledContent("Models shown", value: "\(shown.count) of \(provider.settingsModels.count)")
                }
                .accessibilityIdentifier("provider-models-shown:" + provider.instanceId)
                if let failure {
                    Text(failure).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("provider-default-failure:" + provider.instanceId)
                }
            } header: {
                Text("New chats")
            } footer: {
                if stored != nil {
                    Text("The default for new chats on \(model.macName), here and in Chrome.")
                        .accessibilityIdentifier("provider-default-note:" + provider.instanceId)
                } else if let otherDefault {
                    Text("\(model.macName) keeps one default model, now \(otherDefault)’s. Choosing one here replaces it.")
                        .accessibilityIdentifier("provider-default-note:" + provider.instanceId)
                }
            }
            .id(SettingsSearch.Anchor.providerDefaults.id)
        }
    }

    private func save(model chosen: String, effort: String?, speed: String?) {
        let choice = T3DefaultModel(instanceId: provider.instanceId, model: chosen, effort: effort, speed: speed)
        guard choice != stored, !saving, !model.previewMode else { return }
        sent = choice; failure = nil
        Task {
            defer { sent = nil }
            do { try await model.t3SetDefaultModel(choice) } catch {
                failure = computerIsOffline(model, error) ? "\(model.awaySentence ?? "\(model.macName) is offline.") The default didn’t change."
                    : T3AgentSettings.failure(error, computer: model.macName)
            }
        }
    }
}

/// Which of a provider's models New chat offers on this computer (T3's
/// hidden models, so T3's own picker agrees). At least one stays shown.
struct T3ModelsShownView: View {
    @ObservedObject var model: ConnectionModel
    let instanceId: String
    @ObservedObject private var projects: ProjectLibrary
    /// Changes on their way, by model: the switch shows them until T3 confirms.
    @State private var pending: [String: Bool] = [:]
    @State private var failure: String?

    init(model: ConnectionModel, instanceId: String) {
        self.model = model; self.instanceId = instanceId
        _projects = ObservedObject(wrappedValue: model.projects)
    }

    private var models: [T3ProviderSettingsModel] { projects.t3Providers?.provider(instanceId: instanceId)?.settingsModels ?? [] }

    var body: some View {
        WonderForm {
            Section {
                ForEach(models) { item in
                    let isShown = pending[item.id] ?? !item.hidden
                    let lastShown = isShown && models.filter { !(pending[$0.id].map { !$0 } ?? $0.hidden) }.count == 1
                    Toggle(item.name, isOn: Binding(get: { isShown }, set: { set(item.id, shown: $0) }))
                        .systemSwitch()
                        .disabled(lastShown || model.accessEnded || pending[item.id] != nil)
                        .accessibilityIdentifier("provider-model-shown:" + item.id)
                }
                if let failure { Text(failure).font(.footnote).foregroundStyle(.red) }
            } footer: {
                Text("Hidden models leave New chat on \(model.macName), here and in Chrome.")
            }
        }
        .accessibilityIdentifier("provider-models-shown-page")
        .settingsNavigationTitle("Models shown").navigationBarTitleDisplayMode(.inline)
        .onChange(of: models) { _, now in
            for (id, shown) in pending where now.first(where: { $0.id == id }).map({ !$0.hidden == shown }) ?? true { pending[id] = nil }
        }
    }

    private func set(_ id: String, shown: Bool) {
        pending[id] = shown; failure = nil
        Task {
            do { try await model.t3SetModelHidden(instanceId, model: id, hidden: !shown) } catch {
                pending[id] = nil
                failure = T3ProviderSetupCalls.failure(error, computer: model.macName)
            }
        }
    }
}

// MARK: Runtime

/// The row that opens how this computer starts the provider: its program,
/// launch arguments, home folder and environment (T3's provider instance).
/// What is customized shows under the title.
struct T3ProviderRuntimeRow: View {
    @ObservedObject var model: ConnectionModel
    let provider: T3ProviderCatalog.Provider
    let family: AgentFamily
    #if WONDER_DIAGNOSTICS
    /// `-diagnostics-provider-runtime-open` opens the editor for the captures that cannot tap (Duo, #387).
    @State private var diagnosticOpen = false
    #endif

    var body: some View {
        let entry = T3ProviderRuntime.entry(family: family, record: model.t3ProviderSettings.instances[provider.instanceId])
        NavigationLink {
            ProviderRuntimeEditor(model: model, family: family, t3: provider)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text("Runtime")
                Text(entry.summary).font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("provider-runtime-summary:" + family.rawValue)
            }
        }
        .accessibilityIdentifier("provider-runtime:" + family.rawValue).settingsRow("provider-runtime:" + family.rawValue)
        #if WONDER_DIAGNOSTICS
        .navigationDestination(isPresented: $diagnosticOpen) { ProviderRuntimeEditor(model: model, family: family, t3: provider) }
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-diagnostics-provider-runtime-open") else { return }
            try? await Task.sleep(for: .seconds(1))
            diagnosticOpen = true
        }
        #endif
    }
}

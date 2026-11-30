import SwiftUI
import WonderPairing

func managementError(_ error: Error) -> String {
    if (error as NSError).domain == "Wonder" { return error.localizedDescription }
    if case PairingFailure.hostMessage(_, let message) = error { return message }
    // The one case where an archive or other change can't happen: the computer is out of reach.
    if error is URLError { return "Your computer can’t be reached right now. Try again once it’s connected." }
    if case PairingFailure.response(let status) = error {
        switch status {
        case 400, 422: return "These settings could not be saved. Check the fields and try again."
        case 401, 403: return "Access has ended. Reconnect to your computer in Settings."
        case 404: return "This item is no longer available. Refresh to see the latest changes."
        case 409: return "This change is blocked. Stop any active work on your computer, then try again."
        default: break
        }
    }
    return "Your computer could not confirm this change. Your choices are saved; reconnect and retry."
}
/// The one state for a computer that is off: a plain line with no error text
/// and no Try again. Pages reload on their own when the computer is back.
struct ComputerOfflineRow: View {
    @ObservedObject var model: ConnectionModel
    var body: some View {
        // The reachability sentence (why the computer can't be reached), as Chats and the composer say it.
        Label(model.awaySentence ?? "\(model.macName) is offline.", systemImage: "wifi.slash").foregroundStyle(.secondary)
            .accessibilityIdentifier("computer-offline")
    }
}

/// Whether a failed request is only the computer being off, not something to retry.
@MainActor func computerIsOffline(_ model: ConnectionModel, _ error: Error? = nil) -> Bool {
    !model.accessEnded && (model.macConnected == false || error is URLError)
}

extension ConnectionModel {
    func manage<T: Decodable & Sendable>(_ path: String, method: String = "GET", values: [String: String]? = nil,
                                          body: Data? = nil, decodingStatuses: Set<Int> = []) async throws -> T {
        guard let saved = connection, !accessEnded else { throw PairingFailure.response(401) }
        let value: T = try await api.request(
            path,
            origin: saved.origin,
            body: try body ?? values.map { try JSONEncoder().encode($0) },
            credential: saved.credential,
            method: method,
            decodingStatuses: decodingStatuses
        )
        guard connection?.credential.hostInstallationId == saved.credential.hostInstallationId,
            connection?.credential.deviceId == saved.credential.deviceId, !accessEnded else { throw CancellationError() }
        return value
    }
    var managementDrafts: ManagementDraftStore? { connection.map { ManagementDraftStore(host: $0.credential.hostInstallationId) } }
}

// MARK: - Provider runtime (Settings > computer > provider > Runtime)

/// Edits one provider's runtime on this computer. Save sends everything at
/// once; the computer checks it and a refusal stays here in its words, with
/// what was saved unchanged. A saved change reaches the next session the
/// computer starts. Secret values go to the computer's Keychain: they show as
/// dots, are never read back, and a variable left alone keeps its value.
struct ProviderRuntimeEditor: View {
    @ObservedObject var model: ConnectionModel
    let family: AgentFamily
    /// The T3 provider whose instance holds these settings.
    private let t3: T3ProviderCatalog.Provider
    @State private var draft: ProviderRuntimeSettings.Entry
    @State private var saving = false
    @State private var failure: String?
    @Environment(\.dismiss) private var dismiss

    /// T3's provider instance: saved with `server.updateSettings`, applied to the next session.
    init(model: ConnectionModel, family: AgentFamily, t3 provider: T3ProviderCatalog.Provider) {
        self.model = model
        self.family = family
        t3 = provider
        _draft = State(initialValue: T3ProviderRuntime.entry(family: family, record: model.t3ProviderSettings.instances[provider.instanceId]))
    }

    private var saved: ProviderRuntimeSettings.Entry? {
        T3ProviderRuntime.entry(family: family, record: model.t3ProviderSettings.instances[t3.instanceId])
    }
    private var changed: Bool { draft != saved }
    private var canSave: Bool { changed && !saving && !model.accessEnded && !model.previewMode && model.macConnected == true }

    var body: some View {
        WonderForm {
            Section {
                TextField("Default", text: Binding(get: { draft.binary ?? "" }, set: { draft.binary = $0 }))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .disabled(saving)
                    .accessibilityLabel("Program")
                    .accessibilityIdentifier("provider-runtime-program:" + family.rawValue)
            } header: { Text("Program") }
            Section {
                TextField("None", text: $draft.arguments)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .disabled(saving)
                    .accessibilityLabel("Arguments")
                    .accessibilityIdentifier("provider-runtime-arguments:" + family.rawValue)
            } header: { Text("Arguments") }
            if draft.supportsHome {
                Section {
                    TextField("Default", text: Binding(get: { draft.home ?? "" }, set: { draft.home = $0 }))
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .disabled(saving)
                        .accessibilityLabel("Home folder")
                        .accessibilityIdentifier("provider-runtime-home:" + family.rawValue)
                } header: { Text("Home folder") }
            }
            if let keyName = draft.apiKeyVariable {
                apiKeySection(keyName)
            }
            Section {
                // By position: a name changes with every keystroke.
                ForEach(draft.env.indices, id: \.self) { index in
                    // The API key has its own section above.
                    if draft.env[index].name != draft.apiKeyVariable { variableRow(index) }
                }
                .onDelete { offsets in
                    draft.env.remove(atOffsets: offsets)
                }
                Button {
                    draft.env.append(.init(name: "", secret: false, value: ""))
                } label: { Label("Add variable", systemImage: "plus") }
                    .disabled(saving || draft.env.count >= 32)
                    .accessibilityIdentifier("provider-runtime-add-variable:" + family.rawValue)
            } header: { Text("Environment") }
            if let failure {
                Section {
                    Text(failure).foregroundStyle(.red)
                        .accessibilityIdentifier("provider-runtime-failure:" + family.rawValue)
                }
            } else if let notice = saved?.notice, !changed {
                Section {
                    Text(notice).foregroundStyle(.secondary)
                        .accessibilityIdentifier("provider-runtime-notice:" + family.rawValue)
                }
            }
            #if WONDER_DIAGNOSTICS
            if let launch = saved?.lastLaunch {
                Section {
                    Text(launchProbe(launch)).font(.caption.monospaced()).textSelection(.enabled)
                        .accessibilityIdentifier("provider-runtime-last-launch:" + family.rawValue)
                } header: { Text("Last launch") }
            }
            #endif
        }
        // Save sits in the title row on the Duo and in the toolbar elsewhere: one row, not two.
        .settingsNavigationTitle("Runtime") {
            if saving {
                ProgressView().accessibilityLabel("Saving")
            } else {
                Button("Save") { Task { await save() } }
                    .disabled(!canSave)
                    .accessibilityIdentifier("provider-runtime-save:" + family.rawValue)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
    }

    /// An API key makes the runtime use the key instead of the subscription login;
    /// removing it returns to the login. It is a secret variable under the hood:
    /// the computer keeps it in its Keychain and never sends it back.
    @ViewBuilder private func apiKeySection(_ keyName: String) -> some View {
        let index = draft.env.firstIndex { $0.name == keyName }
        Section {
            if let index, draft.env[index].set == true, !draft.env[index].replaced {
                HStack {
                    Text("API key").foregroundStyle(.secondary)
                    Spacer()
                    Text("••••••••").foregroundStyle(.secondary)
                        .accessibilityIdentifier("provider-api-key-set:" + family.rawValue)
                }
                Button("Remove API key", role: .destructive) { draft.env.remove(at: index) }
                    .disabled(saving)
                    .accessibilityIdentifier("provider-api-key-remove:" + family.rawValue)
            } else {
                SecureField("Paste API key", text: Binding(
                    get: { index.flatMap { draft.env[$0].value } ?? "" },
                    set: { text in
                        if text.isEmpty {
                            if let at = draft.env.firstIndex(where: { $0.name == keyName }) { draft.env.remove(at: at) }
                        } else if let at = draft.env.firstIndex(where: { $0.name == keyName }) {
                            draft.env[at].value = text; draft.env[at].replaced = true
                        } else {
                            var variable = ProviderRuntimeSettings.Variable(name: keyName, secret: true, value: text)
                            variable.replaced = true
                            draft.env.append(variable)
                        }
                    }))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    // A provider key is not a login: no Save Password offer.
                    .textContentType(.oneTimeCode)
                    .disabled(saving)
                    .accessibilityLabel("API key")
                    .accessibilityIdentifier("provider-api-key-field:" + family.rawValue)
            }
        } header: { Text("API key") } footer: {
            Text(draft.env.contains { $0.name == keyName }
                 ? "\(family.title) uses this key on \(model.macName) instead of its login."
                 : "Without a key, \(family.title) uses its login on \(model.macName).")
        }
    }

    @ViewBuilder private func variableRow(_ index: Int) -> some View {
        let variable = $draft.env[index]
        HStack(spacing: 8) {
            // The name sits over the value so a long name (ANTHROPIC_BASE_URL) is never cut off.
            VStack(alignment: .leading, spacing: 4) {
                TextField("NAME", text: variable.name)
                    .textInputAutocapitalization(.characters).autocorrectionDisabled()
                    .font(.footnote.monospaced()).foregroundStyle(.secondary)
                    .accessibilityIdentifier("provider-runtime-variable-name:\(index)")
                if variable.wrappedValue.secret {
                    SecureField(variable.wrappedValue.set == true && !variable.wrappedValue.replaced ? "••••••••" : "Value",
                                text: Binding(get: { variable.wrappedValue.value ?? "" },
                                              set: { variable.wrappedValue.value = $0; variable.wrappedValue.replaced = true }))
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        // A provider key is not a login: no Save Password offer.
                        .textContentType(.oneTimeCode)
                        .accessibilityIdentifier("provider-runtime-variable-value:\(index)")
                } else {
                    TextField("Value", text: Binding(get: { variable.wrappedValue.value ?? "" }, set: { variable.wrappedValue.value = $0 }))
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("provider-runtime-variable-value:\(index)")
                }
            }
            Button {
                variable.wrappedValue.secret.toggle()
                variable.wrappedValue.value = nil
                variable.wrappedValue.set = nil
                variable.wrappedValue.replaced = variable.wrappedValue.secret
            } label: {
                Image(systemName: variable.wrappedValue.secret ? "lock.fill" : "lock.open")
                    .foregroundStyle(variable.wrappedValue.secret ? Color.accentColor : Color.secondary)
                    .frame(minWidth: 44, minHeight: 44)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(variable.wrappedValue.secret ? "Secret value. Tap to make it visible" : "Keep this value secret")
            .accessibilityIdentifier("provider-runtime-variable-secret:\(index)")
        }
        .disabled(saving)
    }

    #if WONDER_DIAGNOSTICS
    /// What the computer last started this provider with: names and arguments, no values.
    private func launchProbe(_ launch: ProviderRuntimeSettings.LastLaunch) -> String {
        "program: \(launch.binary ?? "default")\narguments: \(launch.arguments.joined(separator: " "))\n"
            + "environment: \(launch.environmentNames.joined(separator: ", "))\nhome: \(launch.home ?? "default")"
    }
    #endif

    private func save() async {
        guard canSave else { return }
        saving = true; failure = nil
        defer { saving = false }
        if let refusal = T3ProviderRuntime.refusal(draft) { failure = refusal; return }
        do {
            try await model.t3SetProviderRuntime(t3, draft)
            dismiss()
        } catch is CancellationError {
        } catch {
            failure = T3ProviderSetupCalls.failure(error, computer: model.macName)
        }
    }
}

/// Cupola on the computer, in that computer's page header: its version and the
/// newest, and the command that updates it only when it is outdated. A computer that reports no Cupola
/// version is older than this app needs, and says so plainly. The host's only
/// update entry points for a device (`update.work`, `update.prepare`) pause work
/// for the supported `cupola update` on the computer; none installs, and an
/// install restarts Cupola, so the app shows the command to run there and says why.
struct ComputerCupolaSection: View {
    let macName: String
    let host: MacHostCupola?
    /// The providers list was read (or the computer has no such list).
    let loaded: Bool
    /// The computer has no providers list at all: an earlier Cupola.
    let noProviderList: Bool
    @State private var copied = false

    private var olderThanNeeded: Bool { noProviderList || (loaded && host == nil) }

    var body: some View {
        if olderThanNeeded || host != nil {
            VStack(alignment: .leading, spacing: 6) {
                if olderThanNeeded {
                    updateNote(MacHostCupola.defaultCommand)
                    copyButton(MacHostCupola.defaultCommand)
                } else if let host {
                    Text(host.versions).font(.subheadline).foregroundStyle(.secondary)
                        .accessibilityIdentifier("host-versions")
                    if host.updateNote(macName: macName) != nil {
                        updateNote(host.command ?? MacHostCupola.defaultCommand)
                        copyButton(host.command ?? MacHostCupola.defaultCommand)
                    }
                }
                if olderThanNeeded || host?.available == true {
                    Text("Cupola restarts to update, so it can’t update itself from this device. Run this on \(macName).")
                        .font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("host-update-why")
                }
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("host-cupola")
        }
    }

    /// "Update Cupola on <computer>:" with the command under it, one element for VoiceOver.
    private func updateNote(_ command: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Update Cupola on \(macName):").font(.callout)
            Text(command).font(.callout.monospaced())
        }
        .textSelection(.enabled)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Update Cupola on \(macName): \(command)")
        .accessibilityIdentifier("host-update-note")
    }

    private func copyButton(_ command: String) -> some View {
        Button(copied ? "Copied" : "Copy command") {
            UIPasteboard.general.string = command
            copied = true
        }
        .buttonStyle(.bordered).controlSize(.small)
        .accessibilityIdentifier("host-copy-command")
    }
}

// MARK: - Settings > a computer: status, screen sharing permissions and paired devices

/// What the computer itself says, read again whenever the page opens or the
/// connection comes back. Only what the host lets a paired phone read or do:
/// the computer's own settings, checks and System Settings stay on the computer.
@MainActor final class HostControlsState: ObservableObject {
    @Published private(set) var health: HostHealth?
    @Published private(set) var permissions: MacPermissions?
    @Published private(set) var devices: [PairedDevice]?
    @Published private(set) var waiting: [WaitingDevice] = []

    func load(_ model: ConnectionModel) async {
        guard model.connection != nil, model.macConnected == true, !model.accessEnded else { return }
        async let health = try? model.hostHealth()
        async let permissions = try? model.macPermissions()
        async let devices = try? model.pairedDevices()
        async let waiting = try? model.waitingDevices()
        let (h, p, d, w) = await (health, permissions, devices, waiting)
        guard !Task.isCancelled else { return }
        // An unread answer keeps what was shown: a computer that went away
        // shows as offline in the header, not as empty rows.
        if let h { self.health = h }
        if let p { self.permissions = p }
        if let d { self.devices = d }
        if let w { self.waiting = w }
    }

    func reloadDevices(_ model: ConnectionModel) async {
        if let devices = try? await model.pairedDevices() { self.devices = devices }
        if let waiting = try? await model.waitingDevices() { self.waiting = waiting }
    }

    func dropWaiting(_ id: String) { waiting.removeAll { $0.deviceId == id } }
    func dropDevice(_ id: String) { devices?.removeAll { $0.id == id } }
}

/// The computer's agent problems, one line each, under its connection state.
/// Nothing when it is ready: the header already says Connected.
struct HostHealthRows: View {
    let health: HostHealth?
    let macName: String
    var body: some View {
        if let problems = health?.problems, !problems.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(problems, id: \.self) { problem in
                    Label { Text(problem).font(.callout) } icon: {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    }
                }
                Text("For every check and its fix, open Settings → Connections → This computer in Cupola on \(macName).")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("host-health-problems").settingsRow("host-health-problems")
        }
    }
}

/// Screen Recording and Accessibility on the Mac. Opening System Settings is
/// refused to a phone, so the footer says where to change them instead of a
/// button that always fails.
struct MacPermissionsSection: View {
    let permissions: MacPermissions?
    let macName: String
    var body: some View {
        if let permissions, permissions.applies {
            Section {
                row("Screen Recording", permissions.screenRecordingGrant, id: "mac-permission:screenRecording")
                row("Accessibility", permissions.accessibilityGrant, id: "mac-permission:accessibility")
            } header: { Text("Screen sharing") } footer: {
                Text(permissions.note(computer: macName)).accessibilityIdentifier("mac-permissions-note")
            }
        }
    }

    private func row(_ title: String, _ grant: MacPermissions.Grant, id: String) -> some View {
        LabeledContent(title) {
            HStack(spacing: 6) {
                Image(systemName: grant == .allowed ? "checkmark.circle.fill" : grant == .notAllowed ? "xmark.circle.fill" : "questionmark.circle")
                    .foregroundStyle(grant == .allowed ? Color.green : grant == .notAllowed ? Color.red : Color.secondary)
                    .accessibilityHidden(true)
                Text(grant.title)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(id).settingsRow(id)
    }
}

/// Settings > a computer: one row to its paired devices, saying how many and
/// whether a phone is waiting to connect.
struct PairedDevicesLink: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var state: HostControlsState
    var body: some View {
        if let devices = state.devices {
            Section {
                NavigationLink { PairedDevicesPage(model: model, state: state) } label: {
                    LabeledContent("Paired devices") {
                        if !state.waiting.isEmpty {
                            Text("\(state.waiting.count) waiting").foregroundStyle(.orange)
                        } else {
                            Text("\(devices.count)")
                        }
                    }
                }
                .accessibilityIdentifier("connection-paired-devices").settingsRow("connection-paired-devices")
            }
        }
    }
}

/// The computer's paired devices with Remove, and phones waiting to connect
/// with Approve and Decline: what `cupola pair --approve|--deny` and the
/// owner's revoke do on the computer, through the same host code.
struct PairedDevicesPage: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var state: HostControlsState
    @State private var removing: PairedDevice?
    @State private var approving: WaitingDevice?
    @State private var code = ""
    @State private var working: Set<String> = []
    /// The last refused step, shown under the row it was about.
    @State private var failure: (id: String, message: String)?

    private var thisDevice: String? { model.connection?.credential.deviceId }

    var body: some View {
        WonderForm {
            if !state.waiting.isEmpty {
                Section {
                    ForEach(state.waiting) { waiting in
                        waitingRow(waiting)
                        failureRow(for: waiting.deviceId)
                    }
                } header: { Text("Waiting to connect") } footer: {
                    Text("Approve only a device you are pairing now.")
                }
            }
            Section {
                ForEach(state.devices ?? []) { device in
                    deviceRow(device)
                    failureRow(for: device.id)
                }
                // A request that ended (withdrawn, gone) has no row left to sit under.
                if let failure, !state.waiting.contains(where: { $0.deviceId == failure.id }),
                   !(state.devices ?? []).contains(where: { $0.id == failure.id }) {
                    failureRow(for: failure.id)
                }
            }
        }
        .accessibilityIdentifier("paired-devices")
        .settingsNavigationTitle("Paired devices").navigationBarTitleDisplayMode(.inline)
        .refreshable { await state.reloadDevices(model) }
        .task(id: model.assignmentScope + ":\(model.macConnected == true)") { await state.reloadDevices(model) }
        .alert("Remove \(removing?.label ?? "device")?", isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), presenting: removing) { device in
            Button("Cancel", role: .cancel) { }
            Button("Remove", role: .destructive) { remove(device) }
        } message: { _ in
            Text("It disconnects from \(model.macName) now and needs to pair again to reach it.")
        }
        .alert("Approve \(approving.map(name) ?? "device")?", isPresented: Binding(
            get: { approving != nil }, set: { if !$0 { approving = nil } }
        ), presenting: approving) { waiting in
            TextField("Six-digit code", text: $code)
                .keyboardType(.numberPad)
                .accessibilityIdentifier("waiting-device-code")
            Button("Cancel", role: .cancel) { }
            Button("Approve") { approve(waiting, typed: code) }
        } message: { waiting in
            Text("Type the six digits the \(waiting.kind.rawValue) shows.")
        }
    }

    @ViewBuilder private func failureRow(for id: String) -> some View {
        if let failure, failure.id == id {
            Text(failure.message).font(.callout).foregroundStyle(.red).accessibilityIdentifier("paired-devices-failure")
        }
    }

    private func icon(_ kind: PairedDevice.Kind) -> String {
        switch kind { case .phone: "iphone"; case .tablet: "ipad"; case .browser: "globe" }
    }

    private func deviceRow(_ device: PairedDevice) -> some View {
        let isThis = device.id == thisDevice
        return HStack(spacing: 12) {
            Image(systemName: icon(device.kind)).foregroundStyle(.secondary).frame(width: 24).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(device.label.isEmpty ? "Unnamed device" : device.label).lineLimit(1)
                Text(isThis ? "This device" : seen(device)).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if working.contains(device.id) { ProgressView() }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("paired-device:" + device.id)
        .swipeActions(edge: .trailing) {
            if !isThis {
                Button("Remove", role: .destructive) { removing = device }
                    .accessibilityIdentifier("paired-device-remove:" + device.id)
            }
        }
        .contextMenu {
            if !isThis {
                Button("Remove", systemImage: "minus.circle", role: .destructive) { removing = device }
            }
        }
    }

    private func seen(_ device: PairedDevice) -> String {
        guard let date = device.lastSeen else { return "Not seen yet" }
        return "Last seen " + date.formatted(.relative(presentation: .named))
    }

    private func waitingRow(_ waiting: WaitingDevice) -> some View {
        // The name keeps its whole width; on a narrow screen the buttons go under it.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                waitingName(waiting).fixedSize()
                Spacer(minLength: 8)
                waitingButtons(waiting)
            }
            VStack(alignment: .leading, spacing: 8) {
                waitingName(waiting)
                HStack { Spacer(minLength: 0); waitingButtons(waiting) }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("waiting-device:" + waiting.deviceId)
    }

    /// The waiting device's label, or its kind (a browser, tablet or phone) when it has none.
    private func name(_ waiting: WaitingDevice) -> String {
        guard waiting.label.isEmpty else { return waiting.label }
        switch waiting.kind {
        case .phone: return "A mobile device"
        case .tablet: return "A tablet"
        case .browser: return "A browser"
        }
    }

    private func waitingName(_ waiting: WaitingDevice) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon(waiting.kind)).foregroundStyle(.secondary).frame(width: 24).accessibilityHidden(true)
            Text(name(waiting))
        }
    }

    @ViewBuilder private func waitingButtons(_ waiting: WaitingDevice) -> some View {
        HStack(spacing: 8) {
            if working.contains(waiting.deviceId) {
                ProgressView()
            } else {
                Button("Decline") { decline(waiting) }
                    .buttonStyle(.bordered).controlSize(.small)
                    .accessibilityIdentifier("waiting-device-decline:" + waiting.deviceId)
                Button("Approve") { code = ""; approving = waiting }
                    .buttonStyle(.wonderProminent).controlSize(.small)
                    .accessibilityIdentifier("waiting-device-approve:" + waiting.deviceId)
            }
        }
    }

    private func remove(_ device: PairedDevice) {
        run(device.id) {
            try await model.removePairedDevice(device.id)
            state.dropDevice(device.id)
        } failed: { error in
            DeviceControl.refusalMessage(error, computer: model.macName)
        }
    }

    private func approve(_ waiting: WaitingDevice, typed: String) {
        guard let code = DeviceControl.code(typed) else {
            failure = (waiting.deviceId, "Type the six-digit code the \(waiting.kind.rawValue) shows."); return
        }
        run(waiting.deviceId) {
            do {
                try await model.approveWaitingDevice(waiting.deviceId, code: code)
                state.dropWaiting(waiting.deviceId)
            } catch let refused as DeviceStepFailure {
                if refused.ended { state.dropWaiting(waiting.deviceId) }
                throw refused
            }
        } failed: { error in
            (error as? DeviceStepFailure)?.message ?? DeviceControl.refusalMessage(error, computer: model.macName)
        }
    }

    private func decline(_ waiting: WaitingDevice) {
        run(waiting.deviceId) {
            try await model.declineWaitingDevice(waiting.deviceId)
            state.dropWaiting(waiting.deviceId)
        } failed: { error in
            DeviceControl.refusalMessage(error, computer: model.macName)
        }
    }

    private func run(_ id: String, _ step: @escaping @MainActor () async throws -> Void,
                     failed: @escaping @MainActor (Error) -> String) {
        guard !working.contains(id) else { return }
        working.insert(id); failure = nil
        Task {
            defer { working.remove(id) }
            do {
                try await step()
                await state.reloadDevices(model)
            } catch is CancellationError {
            } catch {
                failure = (id, failed(error))
            }
        }
    }
}

extension DeviceControl {
    /// A failed step on the paired devices, in plain words.
    @MainActor static func refusalMessage(_ error: Error, computer: String) -> String {
        if case PairingFailure.response(let status) = error { return refusal(status) }
        if error is URLError { return "\(computer) can’t be reached right now. Try again once it’s connected." }
        return "\(computer) couldn’t do this right now. Try again."
    }
}

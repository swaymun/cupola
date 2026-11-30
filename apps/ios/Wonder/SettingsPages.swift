import GameController
import SwiftUI
import WonderPairing

// Settings' pages one level below the root: Agents (what runs on a computer)
// and This iPhone (this device's own preferences). The root lists Computers,
// Agents, This iPhone and Help & About; each row here opens one page.

/// "This iPhone" or "This iPad" (the device's own model name): the header over its own settings.
@MainActor enum ThisDevice {
    static var title: String { "This " + UIDevice.current.model }
    /// Search paths say "This device"; results show the device's own name.
    static func path(_ path: String) -> String { path.replacingOccurrences(of: SettingsSearch.scopeLabel(.phone), with: title) }
}

// MARK: - Agents

/// The computer an Agents page applies to. With one computer the page shows its
/// name only; with several, the title is a menu that switches computers.
struct AgentsComputerPage<Content: View>: View {
    @ObservedObject var library: ConnectionLibrary
    let title: String
    /// The computer the page opens on (a search result names one); else the one in use.
    var initialHost: String?
    @ViewBuilder let content: (ConnectionModel) -> Content
    @State private var selectedHost: String?

    private var hosts: [String] { library.paired.map(\.credential.hostInstallationId) }
    private var host: String? {
        if let selectedHost, hosts.contains(selectedHost) { return selectedHost }
        if let initialHost, hosts.contains(initialHost) { return initialHost }
        return library.activeComputer?.credential.hostInstallationId ?? hosts.first
    }

    var body: some View {
        Group {
            if let host, let saved = library.paired.first(where: { $0.credential.hostInstallationId == host }) {
                AgentsComputerContent(model: library.model(for: saved), content: content).id(host)
            } else {
                WonderList {
                    Text("Add a computer to set up its agents.").foregroundStyle(.secondary)
                        .accessibilityIdentifier("agents-no-computer")
                }
            }
        }
        .settingsNavigationTitle(title, menu: computerMenu)
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Nil with one computer: nothing extra shows.
    private var computerMenu: AnyView? {
        guard library.paired.count > 1, let host else { return nil }
        let name = library.paired.first { $0.credential.hostInstallationId == host }.map { library.model(for: $0).macName } ?? ""
        return AnyView(Menu {
            Picker("Computer", selection: Binding(get: { host }, set: { selectedHost = $0 })) {
                ForEach(library.paired, id: \.credential.hostInstallationId) { saved in
                    Text(library.model(for: saved).macName).tag(saved.credential.hostInstallationId)
                        .accessibilityIdentifier("settings-computer-menu:" + saved.credential.hostInstallationId)
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(name).font(.headline).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption.weight(.semibold)).accessibilityHidden(true)
            }
            .foregroundStyle(.primary)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("\(title) on \(name)")
        .accessibilityHint("Chooses the computer")
        .accessibilityIdentifier("settings-computer-menu"))
    }
}

/// One computer's Agents page. What the page shows depends on whether the
/// computer's chats and settings are T3's, which the phone learns when it
/// reaches the computer: a computer not asked yet (another one's chat was
/// open, or it was out of reach the last time) is asked here first, so its
/// page is never the one for a computer that does not serve T3 by mistake.
private struct AgentsComputerContent<Content: View>: View {
    @ObservedObject var model: ConnectionModel
    @ViewBuilder let content: (ConnectionModel) -> Content
    /// The computer answered, or could not be reached: the page shows what is known.
    @State private var asked = false

    var body: some View {
        Group {
            if model.t3Active || asked || model.previewMode || model.accessEnded {
                content(model)
            } else {
                WonderList {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Reading \(model.macName)…").foregroundStyle(.secondary)
                    }
                    .frame(minHeight: 44)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("agents-computer-reading")
                }
            }
        }
        .task {
            guard !model.t3Active, !model.previewMode, !model.accessEnded else { asked = true; return }
            // Asks again even after a remembered no: the computer may have been updated since.
            await model.checkHostUpdated()
            asked = true
        }
    }
}

/// Agents › Providers: each agent on the computer, opening its page (status,
/// default model, its apps, runtime and instruction). On a computer that
/// serves T3 the list is T3's (built-in and ACP agents, with a status word)
/// and ends with "Add an agent…" for the ACP registry.
struct AgentsProvidersList: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var library: ConnectionLibrary
    var body: some View {
        WonderList {
            if model.t3Active {
                // T3 says which agents this computer has, ACP agents included.
                T3ProvidersSection(model: model, projects: model.projects, library: library).id(SettingsSearch.Anchor.providers.id)
            } else {
                Section {
                    ForEach(AgentFamily.allCases, id: \.settingsProviderID) { family in
                        // Not installed: greyed, and its page says how to install it.
                        let missing = model.projects.families.isNotInstalled(family)
                        SettingsDestinationLink { ProviderSettingsView(model: model, family: family, library: library) } label: {
                            HStack(spacing: 12) {
                                ProviderIcon(family: family, size: 22).frame(width: 28).accessibilityHidden(true)
                                    .opacity(missing ? 0.5 : 1)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(family.title)
                                    if missing { Text("Not installed").font(.footnote) }
                                }
                                .foregroundStyle(missing ? .secondary : .primary)
                            }
                            .frame(minHeight: 36)
                        }
                        .accessibilityIdentifier("settings-provider:" + family.rawValue).settingsRow("settings-provider:" + family.rawValue)
                    }
                }.id(SettingsSearch.Anchor.providers.id)
            }
        }
        .accessibilityIdentifier("agents-providers")
    }
}

/// Agents › Keep working: what the computer does without you. Usage limits and
/// restarts (continuation), and tidying finished chats (auto-archive). Values
/// stay readable after access ends; changes would not reach the computer.
struct AgentsKeepWorkingList: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var projects: ProjectLibrary
    var body: some View {
        if model.t3Active {
            // T3's own keys; Cupola's copies are not read on this computer.
            T3AgentSettingsForm(model: model, identifier: "agents-keep-working") { settings, change in
                T3KeepWorkingSections(settings: settings, change: change)
            }
        } else {
            routesBody
        }
    }

    private var routesBody: some View {
        WonderForm {
            if projects.continuation == nil {
                Section {
                    if computerIsOffline(model) {
                        ComputerOfflineRow(model: model).frame(minHeight: 44)
                    } else if let failure = projects.worktreesFailure {
                        Text(failure).foregroundStyle(.secondary).frame(minHeight: 44, alignment: .leading)
                            .accessibilityIdentifier("keep-working-failure")
                        Button("Try again") { Task { await projects.refreshWorktreeSettings() } }
                            .accessibilityIdentifier("keep-working-retry")
                    } else {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 44).accessibilityLabel("Loading")
                    }
                }
            }
            ContinuationSection(library: projects, computer: model.macName).disabled(model.accessEnded)
                .id(SettingsSearch.Anchor.continuation.id)
        }
        .accessibilityIdentifier("agents-keep-working")
        .task(id: model.assignmentScope + ":\(model.macConnected == true)") {
            if !model.accessEnded { await projects.refreshWorktreeSettings() }
        }
    }
}

// MARK: - Agents on T3

/// A page of T3's agent settings on one computer: the form once T3 has said
/// them, the computer's state until then, and the last write's failure.
struct T3AgentSettingsForm<Sections: View>: View {
    @ObservedObject var model: ConnectionModel
    let identifier: String
    @ViewBuilder let sections: (T3AgentSettings, @escaping (T3AgentSettings.Key, T3JSON) -> Void) -> Sections
    @State private var failure: String?
    @State private var saving: Set<T3AgentSettings.Key> = []

    var body: some View {
        WonderForm {
            if let settings = model.t3AgentSettings {
                sections(settings) { key, value in change(key, value) }
                    .disabled(model.accessEnded)
                    .environment(\.t3SettingsSaving, saving)
                if let failure {
                    Section {
                        Text(failure).foregroundStyle(.secondary).accessibilityIdentifier("t3-settings-error")
                    }
                }
            } else {
                Section {
                    if computerIsOffline(model) {
                        ComputerOfflineRow(model: model).frame(minHeight: 44)
                    } else {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 44).accessibilityLabel("Loading")
                    }
                }
            }
        }
        .accessibilityIdentifier(identifier)
    }

    private func change(_ key: T3AgentSettings.Key, _ value: T3JSON) {
        guard !saving.contains(key) else { return }
        saving.insert(key); failure = nil
        Task {
            defer { saving.remove(key) }
            do { try await model.t3UpdateAgentSetting(key, value) } catch {
                failure = T3AgentSettings.failure(error, computer: model.macName)
            }
        }
    }
}

extension EnvironmentValues {
    /// The T3 settings a page is writing, so their rows wait for the answer.
    @Entry var t3SettingsSaving: Set<T3AgentSettings.Key> = []
}

/// One choice in a checkmark list: its title, a line under it, and a check
/// when chosen. The row waits while its setting saves.
private struct T3ChoiceRow: View {
    let title: String
    var detail: String?
    let chosen: Bool
    let key: T3AgentSettings.Key
    let identifier: String
    let choose: () -> Void
    @Environment(\.t3SettingsSaving) private var saving
    var body: some View {
        Button(action: choose) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(.primary)
                    if let detail { Text(detail).font(.footnote).foregroundStyle(.secondary) }
                }
                Spacer(minLength: 8)
                if chosen {
                    Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(.tint).accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(saving.contains(key))
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityIdentifier(identifier).settingsRow(identifier)
    }
}

/// A switch for one of T3's settings.
private struct T3SettingToggle: View {
    let title: String
    let isOn: Bool
    let key: T3AgentSettings.Key
    let identifier: String
    let change: (T3AgentSettings.Key, T3JSON) -> Void
    @Environment(\.t3SettingsSaving) private var saving
    var body: some View {
        Toggle(title, isOn: Binding(get: { isOn }, set: { change(key, .bool($0)) }))
            .systemSwitch()
            .disabled(saving.contains(key))
            .accessibilityIdentifier(identifier).settingsRow(identifier)
    }
}

/// "Managed by <organization>" under a setting an administrator locked.
private func managedFooter(_ settings: T3AgentSettings, _ keys: T3AgentSettings.Key...) -> Text? {
    guard keys.contains(where: settings.isLocked) else { return nil }
    return Text("\(settings.managedBy ?? "Your organization") manages this setting.")
}

/// Agents › New chats: how a new chat starts on this computer (T3's
/// `defaultRuntimeMode`, `defaultThreadEnvMode`, `newWorktreesStartFromOrigin`),
/// and this phone's own plan-mode default.
struct AgentsNewChatsPage: View {
    @ObservedObject var model: ConnectionModel
    @AppStorage(NewChatPlanDefault.storageKey) private var startInPlan = false
    var body: some View {
        if model.t3Active {
            T3AgentSettingsForm(model: model, identifier: "agents-new-chats") { settings, change in
                Section {
                    ForEach(T3ThreadModes.runtimeChoices, id: \.self) { mode in
                        T3ChoiceRow(title: T3ThreadModes.title(mode), detail: T3ThreadModes.detail(mode), chosen: settings.runtimeMode == mode,
                                    key: .runtimeMode, identifier: "new-chats-permission:" + mode.rawValue) {
                            change(.runtimeMode, .string(mode.rawValue))
                        }
                        .disabled(settings.isLocked(.runtimeMode))
                    }
                } header: { Text("Permissions") } footer: { managedFooter(settings, .runtimeMode) }
                    .id(SettingsSearch.Anchor.newChatPermissions.id)
                Section {
                    Toggle("Start in plan mode", isOn: $startInPlan)
                        .systemSwitch()
                        .accessibilityIdentifier("new-chats-plan").settingsRow("new-chats-plan")
                } footer: {
                    Text(T3ThreadModes.planDetail + " Applies to new chats from this \(UIDevice.current.model).")
                }
                Section {
                    ForEach([T3ThreadEnvMode.local, .worktree], id: \.self) { mode in
                        T3ChoiceRow(title: T3AgentSettings.workspaceTitle(mode), detail: T3AgentSettings.workspaceDetail(mode),
                                    chosen: (settings.workspace ?? .local) == mode,
                                    key: .workspace, identifier: "new-chats-workspace:" + mode.rawValue) {
                            change(.workspace, .string(mode.rawValue))
                        }
                        .disabled(settings.isLocked(.workspace))
                    }
                    T3SettingToggle(title: "New worktrees start from remote", isOn: settings.startFromRemote, key: .startFromRemote,
                                    identifier: "new-chats-from-remote", change: change)
                        .disabled(settings.isLocked(.startFromRemote))
                } header: { Text("Workspace") } footer: {
                    (managedFooter(settings, .workspace, .startFromRemote)
                        ?? Text("A new worktree starts from the remote’s latest commit, not your local branch."))
                        .accessibilityIdentifier("new-chats-workspace-footer")
                }
                .id(SettingsSearch.Anchor.newChatWorkspace.id)
            }
        } else {
            WonderForm {
                Section {
                    Text("Update Cupola on \(model.macName) to choose how its new chats start.")
                        .foregroundStyle(.secondary).frame(minHeight: 44, alignment: .leading)
                        .accessibilityIdentifier("new-chats-unavailable")
                }
            }
        }
    }
}

/// Agents › Keep working on a T3 computer: usage limits, restarts and
/// settling finished chats (T3's own keys).
struct T3KeepWorkingSections: View {
    let settings: T3AgentSettings
    let change: (T3AgentSettings.Key, T3JSON) -> Void
    @Environment(\.t3SettingsSaving) private var saving
    private var dayChoices: [Int?] {
        let days = T3AgentSettings.settleDayChoices
        let all = settings.settleAfterDays.map { days.contains($0) ? days : (days + [$0]).sorted() } ?? days
        return [nil] + all.map(Optional.some)
    }
    var body: some View {
        Section {
            T3SettingToggle(title: "Resume when limits reset", isOn: settings.resumeAfterLimits, key: .resumeAfterLimits,
                            identifier: "continue-after-limit", change: change)
                .disabled(settings.isLocked(.resumeAfterLimits))
            T3SettingToggle(title: "Wait for the reset", isOn: settings.snoozeLimited, key: .snoozeLimited,
                            identifier: "keep-working-snooze", change: change)
                .disabled(settings.isLocked(.snoozeLimited))
        } header: { Text("Usage limits") } footer: {
            managedFooter(settings, .resumeAfterLimits, .snoozeLimited)
                ?? Text("A chat stopped by a usage limit continues when the limit resets. Waiting moves it out of the way until then.")
        }
        .id(SettingsSearch.Anchor.continuation.id)
        Section {
            T3SettingToggle(title: "Continue after restarts", isOn: settings.continueAfterRestart, key: .continueAfterRestart,
                            identifier: "continue-after-restart", change: change)
                .disabled(settings.isLocked(.continueAfterRestart))
        } header: { Text("Restarts") } footer: {
            managedFooter(settings, .continueAfterRestart)
                ?? Text("A chat that was working when the computer or Cupola restarted picks up where it stopped.")
        }
        Section {
            T3SettingToggle(title: "Settle when the pull request merges", isOn: settings.settleOnMerge, key: .settleOnMerge,
                            identifier: "keep-working-settle-merge", change: change)
                .disabled(settings.isLocked(.settleOnMerge))
            Picker(selection: Binding(get: { settings.settleAfterDays }, set: { days in
                change(.settleAfterDays, days.map { .number(Double($0)) } ?? .null)
            })) {
                ForEach(dayChoices, id: \.self) { Text(T3AgentSettings.settleTitle($0)).tag($0) }
            } label: { Text("Settle after idle") }
                .disabled(saving.contains(.settleAfterDays) || settings.isLocked(.settleAfterDays))
                .accessibilityIdentifier("keep-working-settle-days").settingsRow("keep-working-settle-days")
            T3SettingToggle(title: "Keep chats with a pull request", isOn: settings.keepPullRequests, key: .keepPullRequests,
                            identifier: "keep-working-keep-prs", change: change)
                .disabled(settings.isLocked(.keepPullRequests))
        } header: { Text("Finished chats") } footer: {
            (managedFooter(settings, .settleOnMerge, .settleAfterDays, .keepPullRequests)
                ?? Text("Settled chats leave the active list and stay in their Project. Pinned chats and chats that are working or waiting for you stay."))
                .accessibilityIdentifier("keep-working-finished-footer")
        }
        .id(SettingsSearch.Anchor.finishedChats.id)
    }
}

/// A root row's title with the computer's T3 value beside it; the title
/// alone until T3 says it (and on a computer that keeps today's routes).
struct T3AgentSettingsSummary: View {
    @ObservedObject var model: ConnectionModel
    let title: String
    let value: (T3AgentSettings) -> String
    var body: some View {
        if let settings = model.t3AgentSettings { LabeledContent(title, value: value(settings)) } else { Text(title) }
    }
}

/// This iPhone › Chats: a hardware keyboard's Return sends (Shift-Return
/// starts a line); off, Return starts a line and ⌘Return sends.
enum ReturnKeySends {
    static let storageKey = "wonder.composer.returnSends"
    static var isOn: Bool { UserDefaults.standard.bool(forKey: storageKey) }
}

/// This iPhone › Appearance › Agent work in chats: one choice for every chat
/// on a computer that serves T3 (a chat's own choice in its menu still wins).
/// A computer on today's routes keeps its per-provider choice, because its
/// host sends thinking only at that level.
enum PhoneChatDetail {
    static let storageKey = "wonder.chatDetail.phone"
    static let defaultLevel = ChatDetailLevel.everything

    /// One chat's own choice (its Show menu) is this device's too, kept per
    /// computer: T3 has no such setting, and it only changes what this app draws.
    private static func chatsKey(_ host: String) -> String { "wonder.chatDetail.chats." + host }

    static func chats(host: String) -> [String: ChatDetailLevel] {
        (UserDefaults.standard.dictionary(forKey: chatsKey(host)) as? [String: String] ?? [:]).compactMapValues(ChatDetailLevel.init(rawValue:))
    }

    /// `level` nil follows This device › Appearance again.
    static func set(host: String, chat: String, to level: ChatDetailLevel?) {
        var stored = UserDefaults.standard.dictionary(forKey: chatsKey(host)) as? [String: String] ?? [:]
        stored[chat] = level?.rawValue
        if stored.isEmpty { UserDefaults.standard.removeObject(forKey: chatsKey(host)) }
        else { UserDefaults.standard.set(stored, forKey: chatsKey(host)) }
    }

    static func level(_ settings: ChatDetailSettings?, family: AgentFamily?, chat: String, t3: Bool, phone: ChatDetailLevel) -> ChatDetailLevel {
        if let chosen = settings?.chats[chat] { return chosen }
        return t3 ? phone : settings?.detail(for: family) ?? .everything
    }
}

/// This phone's plan-mode default for new chats (Agents › New chats).
enum NewChatPlanDefault {
    static let storageKey = "wonder.newChat.startInPlan"
    static var isOn: Bool { UserDefaults.standard.bool(forKey: storageKey) }
}

// MARK: - This iPhone

/// This iPhone › Notifications: push, Live Activities and the Cupola account.
/// Each page's id goes on its form, before `settingsNavigationTitle`: outside it,
/// the id would replace the Duo title row's `settings-subsection-back`.
struct SettingsNotificationsPage: View {
    @ObservedObject var library: ConnectionLibrary
    var body: some View {
        WonderForm { NotificationsSettingsSection(library: library) }
            .accessibilityIdentifier("settings-notifications-page")
            .settingsNavigationTitle("Notifications").navigationBarTitleDisplayMode(.inline)
    }
}

/// This iPhone › Chats: what Send does while a reply runs, taking over, links,
/// pills and the confirmations.
struct SettingsChatsPage: View {
    @AppStorage(TakeOverWarning.storageKey) private var warnBeforeTakeOver = true
    @AppStorage(FollowUpBehavior.storageKey) private var followUp = FollowUpBehavior.defaultChoice
    @AppStorage(ActionConfirmation.deleteKey) private var confirmDelete = ActionConfirmation.deleteDefault
    @AppStorage(LinkOpening.storageKey) private var linkOpening = LinkOpening.standard
    @AppStorage(ReturnKeySends.storageKey) private var returnSends = false
    /// Return only matters with a hardware keyboard: always offered on iPad,
    /// on iPhone once one is connected.
    @State private var keyboardAttached = UIDevice.current.userInterfaceIdiom == .pad || GCKeyboard.coalesced != nil
    var body: some View {
        WonderForm {
            Section {
                Picker("While a reply runs", selection: $followUp) {
                    Text("Queue").tag(FollowUpBehavior.queue)
                    Text("Steer").tag(FollowUpBehavior.steer)
                }
                .accessibilityIdentifier("settings-follow-up").settingsRow("settings-follow-up")
                Toggle("Warn before taking over", isOn: $warnBeforeTakeOver)
                    .systemSwitch()
                    .accessibilityIdentifier("settings-take-over-warning").settingsRow("settings-take-over-warning")
                Picker("Open links", selection: $linkOpening) {
                    ForEach(LinkOpening.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .accessibilityIdentifier("settings-open-links").settingsRow("settings-open-links")
                SettingsDestinationLink("Pills") { PillsSettingsView() }
                    .accessibilityIdentifier("settings-pills").settingsRow("settings-pills")
            } footer: {
                Text("Touch and hold Send for the other choice. Taking over a chat open in another app on your computer stops it there and continues it here.")
            }.id(SettingsSearch.Anchor.chats.id)
            if keyboardAttached || returnSends {
                Section {
                    Toggle("Return key sends", isOn: $returnSends)
                        .systemSwitch()
                        .accessibilityIdentifier("settings-return-sends").settingsRow("settings-return-sends")
                } footer: {
                    Text(returnSends ? "With a keyboard, Shift-Return starts a new line." : "With a keyboard, Return starts a new line and ⌘Return sends.")
                }.id(SettingsSearch.Anchor.keyboard.id)
            }
            Section {
                Toggle("Confirm before deleting automations", isOn: $confirmDelete)
                    .systemSwitch()
                    .accessibilityIdentifier("settings-confirm-delete").settingsRow("settings-confirm-delete")
            }.id(SettingsSearch.Anchor.confirmations.id)
        }
        .accessibilityIdentifier("settings-chats-page")
        .settingsNavigationTitle("Chats").navigationBarTitleDisplayMode(.inline)
        .onReceive(NotificationCenter.default.publisher(for: .GCKeyboardDidConnect)) { _ in keyboardAttached = true }
    }
}

/// This iPhone › Appearance: theme and fonts.
struct SettingsAppearancePage: View {
    @AppStorage(WonderTheme.storageKey) private var themeID = WonderThemeCatalog.defaultID
    @AppStorage(PhoneChatDetail.storageKey) private var chatDetail = PhoneChatDetail.defaultLevel
    @Environment(\.wonderTypography) private var typography
    private var fontSummary: String {
        typography.code == .system ? typography.message.name : "\(typography.message.name), \(typography.code.name)"
    }
    var body: some View {
        WonderForm {
            Section {
                SettingsDestinationLink { ThemePickerView() } label: {
                    LabeledContent("Theme", value: WonderThemeCatalog.theme(id: ProcessInfo.processInfo.diagnosticThemeOverride ?? themeID).name)
                }
                .accessibilityIdentifier("settings-theme").settingsRow("settings-theme")
                SettingsDestinationLink { FontPickerView() } label: {
                    LabeledContent("Font", value: fontSummary)
                }
                .accessibilityIdentifier("settings-font").settingsRow("settings-font")
            }.id(SettingsSearch.Anchor.appearance.id)
            Section {
                ForEach(ChatDetailLevel.allCases) { level in
                    Button { chatDetail = level } label: {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(level.title).foregroundStyle(.primary)
                                Text(level.summary).font(.footnote).foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 8)
                            if chatDetail == level {
                                Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(.tint).accessibilityHidden(true)
                            }
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(chatDetail == level ? .isSelected : [])
                    .accessibilityIdentifier("settings-agent-work:" + level.rawValue).settingsRow("settings-agent-work:" + level.rawValue)
                }
            } header: { Text("Agent work in chats") } footer: {
                Text("A chat can choose its own in its menu.")
            }.id(SettingsSearch.Anchor.agentWork.id)
        }
        .accessibilityIdentifier("settings-appearance-page")
        .settingsNavigationTitle("Appearance").navigationBarTitleDisplayMode(.inline)
    }
}

/// This iPad › Computer view: the computer view's landscape layout.
struct SettingsComputerViewPage: View {
    @AppStorage(ComputerLandscapePreference.padLayoutKey) private var experimentalPadLayout = false
    var body: some View {
        WonderForm {
            Section {
                Toggle("Trackpad and keyboard layout", isOn: $experimentalPadLayout)
                    .systemSwitch()
                    .accessibilityIdentifier("computer-experimental-ipad-layout")
            } footer: {
                Text("In landscape, the computer view puts a trackpad on one side and a one-hand keyboard on the other. Portrait is unchanged.")
            }
        }
        .settingsNavigationTitle("Computer view").navigationBarTitleDisplayMode(.inline)
    }
}

/// Help & About: where to start when something breaks, and what testers report.
struct SettingsHelpAboutPage: View {
    var body: some View {
        WonderForm {
            Section {
                Link("Something not working?", destination: AppInfo.triageURL)
                    .accessibilityIdentifier("settings-triage").settingsRow("settings-triage")
            } footer: {
                Text("On your computer, run `cupola triage`, then give the result to a coding agent. TRIAGE.md has the steps.")
            }
            // Testers report the version and build shown here.
            Section {
                LabeledContent("Version", value: AppInfo.versionLabel)
                    .accessibilityIdentifier("settings-version").settingsRow("settings-version")
                Link("Privacy policy", destination: AppInfo.privacyURL)
                    .accessibilityIdentifier("settings-privacy").settingsRow("settings-privacy")
                SettingsDestinationLink("Acknowledgements") { AcknowledgementsView() }
                    .accessibilityIdentifier("settings-acknowledgements").settingsRow("settings-acknowledgements")
            }.id(SettingsSearch.Anchor.about.id)
        }
        .accessibilityIdentifier("settings-help-about-page")
        .settingsNavigationTitle("Help & About").navigationBarTitleDisplayMode(.inline)
    }
}

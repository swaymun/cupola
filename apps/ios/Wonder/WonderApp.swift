import SwiftUI
import Combine
import WonderComputerView
import AppIntents
import WonderPairing
import VisionKit
import UniformTypeIdentifiers

@main struct WonderApp: App {
    @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var pushDelegate
    @StateObject private var library: ConnectionLibrary
    @StateObject private var preview = ConnectionModel(saved: nil, persistConnection: { _ in })
    init() {
        #if WONDER_DIAGNOSTICS
        ComputerOpenTimeline.shared.enable()
        if DiagnosticSubagentFixture.performanceFixture { DiagnosticPerformanceRun.start() }
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("-diagnostics") }) {
            // Settings → Pills, the voice key's computer and Hold to talk are this device's choices:
            // each fixture launch starts from the defaults, whatever an earlier run chose.
            UserDefaults.standard.removeObject(forKey: ComposerPillLayout.storageKey)
            UserDefaults.standard.removeObject(forKey: VoiceKeySource.storageKey)
            UserDefaults.standard.removeObject(forKey: VoiceTalkMode.defaultsKey)
        }
        // The companion pane's side and size too, for fixture and preview launches alike.
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("-diagnostics") || $0.hasSuffix("-preview") }) {
            for key in [CompanionPanePreferences.flippedKey, CompanionPanePreferences.landscapeFractionKey,
                        CompanionPanePreferences.portraitFractionKey] {
                UserDefaults.standard.removeObject(forKey: key)
            }
        }
        #endif
        let library = ConnectionLibrary()
        _library = StateObject(wrappedValue: library)
        AppDependencyManager.shared.add(dependency: library)
        // No voice session survives a relaunch; drop its leftover Live Activity.
        VoiceLiveActivity.endOrphans()
        Task.detached(priority: .utility) { InlineMediaFiles.removeEarlierLaunches() }
    }

    var body: some Scene {
        // WindowGroup can invoke its lazy builder on SwiftUI.AsyncRenderer.
        // Read app-owned state here; let the View body own actor-isolated work.
        let root = WonderRoot(library: library, preview: preview)
        let makeContent: @Sendable () -> WonderRoot = { root }
        WindowGroup(makeContent: makeContent)
    }
}

private struct WonderRoot: View {
    @ObservedObject var library: ConnectionLibrary
    @ObservedObject var preview: ConnectionModel
    #if WONDER_DIAGNOSTICS
    @Environment(\.scenePhase) private var driverPhase
    #endif

    var body: some View {
        content
            // Tools beside a conversation draw here, outside every navigation stack.
            .modifier(CompanionPaneOverlayHost())
            .environmentObject(library)
            // "Try a demo" only while nothing is paired, like the empty Add a computer screen.
            .onboarding(tryDemo: library.paired.isEmpty ? { library.startDemo() } : nil)
            // The theme owns the tint (plain text, not blue links), the forced
            // appearance and the accent; switches use `.systemSwitch()`.
            .modifier(WonderThemeHost())
            // Web links, onboarding's included, open where Settings > Open links says.
            .modifier(LinkOpeningHost())
            #if WONDER_DIAGNOSTICS
            .overlay(alignment: .topLeading) {
                if ProcessInfo.processInfo.arguments.contains("-diagnostics-live-activity-probe") { LiveActivityProbe() }
            }
            .task { await LiveActivityProbe.showRequestedFixture() }
            .task { DiagnosticTestDriver.shared.start() }
            .task { await DiagnosticT3Fixture.watchLiveAttachSignals(library) }
            .onChange(of: driverPhase) { _, phase in
                if phase == .active { DiagnosticTestDriver.shared.start() }
                else if phase == .background { DiagnosticTestDriver.shared.stop() }
            }
            #endif
    }

    @ViewBuilder private var content: some View {
        #if WONDER_DIAGNOSTICS
        if ProcessInfo.processInfo.arguments.contains("-diagnostics-ux6-settings-fixture") { UX6SettingsFixtureView() }
        else if DiagnosticT3Fixture.wire { DiagnosticT3WireFixtureView() }
        else if DiagnosticT3Fixture.requested { DiagnosticT3FixtureView() }
        else if DiagnosticShareFixture.requested { DiagnosticShareFixtureView() }
        else if DiagnosticSubagentFixture.chatLayoutFixture { DiagnosticChatLayoutFixtureView() }
        else if ProcessInfo.processInfo.arguments.contains("-diagnostics-subagent-fixture") { DiagnosticSubagentFixtureView() }
        else if ProcessInfo.processInfo.arguments.contains("-diagnostics-computer-session-fixture") { ComputerSessionDiagnosticFixtureView() }
        else if ProcessInfo.processInfo.arguments.contains("-diagnostics-fixtures") { DiagnosticFixtureView() }
        else if DiagnosticScenarioLaunch.requested { DiagnosticLaunchView(library: library) }
        else { normalRoot }
        #else
        normalRoot
        #endif
    }
    @ViewBuilder private var normalRoot: some View {
        #if DEBUG || WONDER_DIAGNOSTICS
        if preview.previewMode && !library.isPreview { PreviewConversationRoot(model: preview) }
        else { ChatShell(library: library) }
        #else
        ChatShell(library: library)
        #endif
    }
}

#if WONDER_DIAGNOSTICS
/// Offline acceptance states through the production Settings views. All values
/// are synthetic; an empty library never reads or changes the owner's pairings.
private struct UX6SettingsFixtureView: View {
    @StateObject private var library: ConnectionLibrary
    @State private var showingSettings = true
    private let routes: ConnectionModel

    init() {
        let sample = DiagnosticSubagentFixture.savedConnection()
        // `-diagnostics-ux6-routes-duplicate`: a second address of the home kind, as a re-paired computer keeps.
        let extraHome = ProcessInfo.processInfo.arguments.contains("-diagnostics-ux6-routes-duplicate")
            ? [ConnectionRoute(kind: .home, origin: "http://fixture-studio.local:8787")] : []
        let saved = try! SavedConnection(routes: [
            ConnectionRoute(kind: .home, origin: "http://192.168.50.20:8787"),
            ConnectionRoute(kind: .tailscale, origin: "https://fixture.tail000000.ts.net"),
            ConnectionRoute(kind: .relay, origin: "https://relay.example.invalid")
        ] + extraHome, credential: sample.credential, hostName: "Fixture computer",
           hostKeyPin: Data(repeating: 7, count: 32).base64URL)
        routes = ConnectionModel(saved: saved, persistConnection: { _ in })
        // `-diagnostics-ux6-routes-in-use`: the first route carries the connection, so its row shows In use.
        if ProcessInfo.processInfo.arguments.contains("-diagnostics-ux6-routes-in-use") { routes.macConnected = true }
        _library = StateObject(wrappedValue: ConnectionLibrary(diagnosticModels: []))
    }

    var body: some View {
        NavigationStack {
            if ProcessInfo.processInfo.arguments.contains("-diagnostics-ux6-routes") {
                ConnectionRoutesDetail(model: routes)
            } else if ProcessInfo.processInfo.arguments.contains("-diagnostics-ux6-themes") {
                ThemePickerView()
            } else if showingSettings {
                ConnectionsView(library: library, backToChats: { showingSettings = false })
            } else {
                Text("Settings closed").accessibilityIdentifier("ux6-settings-closed")
            }
        }
        .wonderPage()
    }
}

/// Scenario evidence: what ActivityKit reports for Wonder's Live Activities,
/// as an accessibility element the Lock Screen itself cannot offer.
private struct LiveActivityProbe: View {
    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { _ in
            Color.clear.frame(width: 2, height: 2)
                .accessibilityElement()
                .accessibilityLabel(AgentLiveActivities.probe())
                .accessibilityIdentifier("live-activity-status")
        }
    }

    /// `-diagnostics-live-activity-fixture <phase> [running] [stale]`: a local
    /// activity in that state for Lock Screen and Dynamic Island captures.
    @MainActor static func showRequestedFixture() async {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-diagnostics-live-activity-fixture"), index + 1 < arguments.count,
              let phase = AgentActivityAttributes.Phase(rawValue: arguments[index + 1]) else { return }
        let running = index + 2 < arguments.count ? Int(arguments[index + 2]) ?? 1 : 1
        await AgentLiveActivities.shared.showFixture(phase, running: running, stale: arguments.contains("stale"))
    }
}
#endif

extension View {
    /// The app's one switch: system blue when on, in every theme. The app-wide
    /// tint follows the theme's text colour, which would draw an on switch black.
    func systemSwitch() -> some View { toggleStyle(.switch).tint(Color(uiColor: .systemBlue)) }
}

#if DEBUG || WONDER_DIAGNOSTICS
/// The synthetic `-read-preview` fixture: its one conversation, shown directly
/// so the shared timeline and composer can be exercised without pairing.
private struct PreviewConversationRoot: View {
    @ObservedObject var model: ConnectionModel
    var body: some View {
        NavigationStack { // theme-exempt: Diagnostics host; ConversationView draws ThemeBackdrop
            if let chat = model.chats.first { ConversationView(model: model, chat: chat).id(chat.id) }
            else { ProgressView() }
        }
    }
}
#endif

/// Settings. It is pushed onto the main navigation stack with a Back button;
/// the Diagnostics `-show-connections` flag presents it as a sheet, which needs its own Done.
struct ConnectionsView: View {
    @ObservedObject var library: ConnectionLibrary
    var isSheet = false
    var searchEnabled = true
    /// Set when this is the root column of two-column Settings (iPad, unfolded Duo):
    /// rows select the page shown beside the list instead of pushing it.
    var splitSelection: Binding<SettingsPage?>? = nil
    /// Bumped by ⌘F (ShellState.settingsSearchFocus): the search field takes focus.
    var searchFocusRequest = 0
    @Environment(\.voiceScene) private var voiceScene
    var backToChats: (() -> Void)? = nil
    @Environment(\.wonderTheme) private var theme
    @State private var searchQuery = ""
    @FocusState private var searchFocused: Bool
    /// Two-column root: the row with keyboard focus.
    @FocusState private var rowFocus: SettingsPage?
    #if WONDER_DIAGNOSTICS
    @State private var seededSearch = false
    @State private var showingVoice = false
    #endif
    @State private var searchTarget: SettingsSearchTarget?
    #if WONDER_DIAGNOSTICS
    #endif
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dismiss) private var dismiss
    @AppStorage(WonderTheme.storageKey) private var themeID = WonderThemeCatalog.defaultID
    @AppStorage(FollowUpBehavior.storageKey) private var followUp = FollowUpBehavior.defaultChoice
    @State private var adding = false
    @State private var removingUnreadable = false
    @ObservedObject private var push = PushNotifications.shared
    @ObservedObject private var account = WonderAccount.shared
    /// The root's Notifications value: what the switch on its page reads.
    private var notificationsSummary: String {
        account.isSignedIn && !library.paired.isEmpty && push.alertsEnabled ? "On" : "Off"
    }
    /// The installed agents of the computer in use: "Codex, Claude +2".
    private var providersSummary: String {
        guard let saved = library.activeComputer else { return "" }
        let model = library.model(for: saved)
        let families = model.projects.families
        // On T3: the providers T3 lists that are installed, in its order, ACP agents included.
        let installed = model.t3Active
            ? (model.projects.t3Providers?.providers.filter(\.setup.installed).map(\.name) ?? [])
            : AgentFamily.allCases.filter { !families.isNotInstalled($0) }.map(\.title)
        return installed.count > 2 ? installed.prefix(2).joined(separator: ", ") + " +\(installed.count - 2)" : installed.joined(separator: ", ")
    }
    var body: some View {
        if isSheet {
            NavigationStack {
                content()
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.accessibilityIdentifier("settings-done") } }
            }
        } else {
            // One column: subsections push. iPad beside Chats and the unfolded Duo show
            // SettingsSplitOverlay instead (list beside page), per DESIGN.md's max-space rule.
            content()
            .environment(\.settingsInlineNavigation, backToChats != nil)
            #if WONDER_DIAGNOSTICS
            .onAppear {
                if ProcessInfo.processInfo.arguments.contains("-diagnostics-settings-voice") {
                    if let splitSelection { splitSelection.wrappedValue = .voice } else { showingVoice = true }
                }
            }
            #endif
        }
    }
    @ViewBuilder private func content() -> some View {
        settingsList(backAction: backToChats)
        #if WONDER_DIAGNOSTICS
        .onAppear {
            guard searchEnabled, !seededSearch else { return }
            seededSearch = true
            let args = ProcessInfo.processInfo.arguments
            if let flag = args.firstIndex(of: "-diagnostics-settings-search-query"), args.indices.contains(flag + 1) { searchQuery = args[flag + 1] }
            if let flag = args.firstIndex(of: "-diagnostics-settings-search-row"), args.indices.contains(flag + 1),
               let row = SettingsSearch.rows.first(where: { $0.id == args[flag + 1] }) {
                open(SettingsSearchTarget(rowID: row.id, hostID: row.scope == .computer ? library.activeComputer?.credential.hostInstallationId : nil))
            }
            // Bare flag for preview recipes (no value): the active computer's own page.
            if args.contains("-diagnostics-open-computer-settings") {
                open(SettingsSearchTarget(rowID: "connection-rename", hostID: library.activeComputer?.credential.hostInstallationId))
            }
            if let splitSelection, let flag = args.firstIndex(of: "-diagnostics-settings-page"), args.indices.contains(flag + 1),
               let page = SettingsPage.rootPages(library: library).first(where: { $0.diagnosticName == args[flag + 1] }) {
                splitSelection.wrappedValue = page
            }
        }
        #endif
        .onChange(of: searchQuery) { _, query in
            if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { open(nil) }
        }
        .onReceive(voiceScene?.$settingsRowRequest.compactMap { $0 }.receive(on: DispatchQueue.main).eraseToAnyPublisher()
                    ?? Empty<String, Never>().eraseToAnyPublisher()) { request in
            // Voice named a page: the same destination a search result opens.
            guard let row = SettingsSearch.rows.first(where: { $0.id == request }) else { return }
            voiceScene?.settingsRowRequest = nil
            open(SettingsSearchTarget(rowID: row.id, hostID: row.scope == .computer ? library.activeComputer?.credential.hostInstallationId : nil))
        }
        // ⌘F while Settings shows searches Settings.
        .onChange(of: searchFocusRequest) { _, _ in
            if searchEnabled { searchFocused = true }
        }
        .navigationDestination(item: Binding(
            get: { searchTarget },
            set: { searchTarget = $0 }
        )) { target in SettingsSearchDestination(library: library, target: target) }
        #if WONDER_DIAGNOSTICS
        .navigationDestination(isPresented: $showingVoice) { VoiceSettingsView(library: library) }
        #endif
    }
    /// A search result's page: pushed in one column, shown beside the list in two.
    private func open(_ target: SettingsSearchTarget?) {
        guard let splitSelection else { searchTarget = target; return }
        if let target { splitSelection.wrappedValue = .search(target) }
        else if case .search = splitSelection.wrappedValue { splitSelection.wrappedValue = nil }
    }
    /// The two-column root's next or previous row, as ↑/↓ in the system's Settings.
    private func moveSelection(_ step: Int) {
        guard let splitSelection else { return }
        let pages = SettingsPage.rootPages(library: library)
        guard !pages.isEmpty else { return }
        let current = splitSelection.wrappedValue.flatMap { pages.firstIndex(of: $0) } ?? 0
        splitSelection.wrappedValue = pages[min(pages.count - 1, max(0, current + step))]
    }
    private func settingsList(backAction: (() -> Void)?) -> some View {
        WonderList {
            if searchEnabled {
                Section {
                    HStack {
                        Image(systemName: "magnifyingglass").foregroundStyle(theme.secondaryText).accessibilityHidden(true)
                        TextField("Search settings", text: $searchQuery,
                                  prompt: Text("Search settings").foregroundStyle(theme.secondaryText))
                            .focused($searchFocused)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("settings-search-field")
                        if !searchQuery.isEmpty {
                            Button { searchQuery = ""; open(nil) } label: { Image(systemName: "xmark.circle.fill") }
                                .foregroundStyle(.secondary).accessibilityLabel("Clear search")
                                .accessibilityIdentifier("settings-search-clear")
                        }
                    }
                }
            }
            if searchEnabled && !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                searchResults
            } else {
                settingsSections
            }
        }
        .contentMargins(.top, 8, for: .scrollContent)
        .environment(\.settingsSplit, splitSelection.map { selection in
            SettingsSplitContext(selected: selection.wrappedValue, select: { selection.wrappedValue = $0 }, focus: $rowFocus)
        })
        // ↑/↓ start from the selected row rather than the search field, and the selection follows focus.
        .defaultFocus($rowFocus, splitSelection?.wrappedValue)
        .onChange(of: rowFocus) { _, page in if let page, let splitSelection { splitSelection.wrappedValue = page } }
        .background {
            if splitSelection != nil {
                // ↑/↓ move the selection while no list or field has keyboard focus.
                ZStack {
                    Button("Previous Setting") { moveSelection(-1) }.keyboardShortcut(.upArrow, modifiers: [])
                    Button("Next Setting") { moveSelection(1) }.keyboardShortcut(.downArrow, modifiers: [])
                }
                .frame(width: 0, height: 0).opacity(0).accessibilityHidden(true)
            }
        }
        .accessibilityIdentifier("settings-root-list")
        .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { drag in
            guard !isSheet, drag.startLocation.x < 28, drag.translation.width > 70,
                  abs(drag.translation.height) < drag.translation.width / 2 else { return }
            // This recognizer also participates in the compact navigation stack.
            // Give that path its real dismiss action instead of consuming a
            // left-edge drag with a nil pane callback.
            if let backAction { backAction() } else { dismiss() }
        })
        .navigationTitle(backAction == nil ? "Settings" : "")
        .navigationBarBackButtonHidden(backAction != nil)
        // A bar, not a plain inset: rows scrolled under the title fade out behind it.
        .safeAreaBar(edge: .top, spacing: 0) {
            if let backAction {
                // The whole title row goes back, not only the arrow, and a swipe from
                // the left edge does too (the hidden back button takes the system's away).
                Button(action: backAction) {
                    HStack(spacing: 8) {
                        Image(systemName: "chevron.left").font(.body.weight(.semibold))
                            .frame(width: 44, height: 52)
                        Text("Settings").font(.headline)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("settings-root-title")
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Back to chats")
                .accessibilityIdentifier("settings-back-to-chats")
                .padding(.horizontal, 8)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $adding) { PairComputerView(model: library.pairingModel()) }
        .alert("Remove saved computers?", isPresented: $removingUnreadable) {
            Button("Cancel", role: .cancel) { }
            Button("Remove", role: .destructive) { library.removeUnreadableComputers() }
        } message: {
            Text("This device forgets the computers it couldn’t read. Chats stay on your computers; pair each one again to see them here.")
        }
    }
    @ViewBuilder private var searchResults: some View {
        let matches = SettingsSearch.matches(searchQuery)
        let phone = matches.filter { $0.scope == .phone }
        let computers = matches.filter { $0.scope == .computer }
        if phone.isEmpty && (computers.isEmpty || library.paired.isEmpty) {
            Text("No settings match").foregroundStyle(.secondary)
                .listRowBackground(Color.clear).accessibilityIdentifier("settings-search-empty")
        }
        if !phone.isEmpty {
            Section(SettingsSearch.scopeLabel(.phone)) {
                ForEach(phone) { row in searchResult(row, host: nil) }
            }
        }
        if !computers.isEmpty {
            ForEach(library.paired, id: \.credential.hostInstallationId) { saved in
                let model = library.model(for: saved)
                Section(SettingsSearch.scopeLabel(.computer, computer: model.macName)) {
                    ForEach(computers.filter { SettingsSearch.offered($0, t3: model.t3Active) }) { row in
                        searchResult(row, host: saved.credential.hostInstallationId)
                    }
                }
            }
        }
    }
    private func searchResult(_ row: SettingsSearch.Row, host: String?) -> some View {
        Button {
            searchFocused = false
            let target = SettingsSearchTarget(rowID: row.id, hostID: host)
            if reduceMotion { var transaction = Transaction(); transaction.disablesAnimations = true; withTransaction(transaction) { open(target) } }
            else { open(target) }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text(row.title).foregroundStyle(.primary)
                Text(ThisDevice.path(row.path)).font(.caption).foregroundStyle(.secondary)
            }.frame(maxWidth: .infinity, alignment: .leading).frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .accessibilityIdentifier("settings-search-result:" + row.id + (host.map { ":" + $0 } ?? ""))
    }
    @ViewBuilder private var settingsSections: some View {
        if let error = library.error {
            FailureDetails("Connection problem", message: error)
            if library.savedComputersFailure == .unreadable {
                Button("Remove saved computers", role: .destructive) { removingUnreadable = true }
                    .accessibilityIdentifier("settings-remove-unreadable-computers")
            } else if !library.loaded { Button("Try again") { library.load() } }
        }
        // Three kinds of settings: each computer's connection, the agents that
        // run on computers, and this device's own preferences.
        Section {
            ForEach(library.paired, id: \.credential.hostInstallationId) { saved in
                SettingsDestinationLink(page: .computer(saved.credential.hostInstallationId)) {
                    SettingsPageView(library: library, page: .computer(saved.credential.hostInstallationId))
                } label: {
                    ComputerRow(model: library.model(for: saved), savedName: library.saved.name(for: saved))
                }
                .accessibilityIdentifier("settings-computer:" + saved.credential.hostInstallationId)
            }
            if let demo = library.demo {
                // The demo computer is not paired: its page offers its providers and the ways out.
                SettingsDestinationLink(page: .demo) {
                    DemoComputerSettings(model: demo, addComputer: { adding = true }, leave: { Task { await library.leaveDemo() } })
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: ConceptSymbol.computer).font(.title3).foregroundStyle(.secondary)
                            .dynamicTypeSize(...DynamicTypeSize.accessibility1).frame(width: 28)
                            .accessibilityHidden(true)
                        Text(DemoMode.computerName).lineLimit(1)
                        DemoBadge()
                    }
                    .frame(minHeight: 36)
                }
                .accessibilityIdentifier("settings-computer:" + DemoMode.hostID)
            }
            Button("Add computer", systemImage: "plus") { adding = true }.disabled(!library.loaded).accessibilityIdentifier("settings-add-computer").settingsRow("settings-add-computer")
        } header: { Text("Computers") }.id(SettingsSearch.Anchor.computers.id)
        if !library.paired.isEmpty {
            // What runs on a computer. With several computers, each page's title picks one.
            Section {
                SettingsDestinationLink(page: .providers) {
                    SettingsPageView(library: library, page: .providers)
                } label: {
                    // With nothing to summarize yet the row still needs its name for VoiceOver:
                    // LabeledContent with an empty value reads as an unlabelled button.
                    if providersSummary.isEmpty { Text("Providers") } else { LabeledContent("Providers", value: providersSummary) }
                }
                .accessibilityIdentifier("settings-agents-providers").settingsRow("settings-agents-providers")
                // The summaries are those of the computer in use, as each page opens on it.
                let first = library.model(for: library.activeComputer ?? library.paired[0])
                SettingsDestinationLink(page: .newChats) {
                    SettingsPageView(library: library, page: .newChats)
                } label: {
                    T3AgentSettingsSummary(model: first, title: "New chats") { $0.newChatsSummary }
                }
                .accessibilityIdentifier("settings-new-chats").settingsRow("settings-new-chats")
                SettingsDestinationLink(page: .keepWorking) {
                    SettingsPageView(library: library, page: .keepWorking)
                } label: {
                    T3AgentSettingsSummary(model: first, title: "Keep working") { $0.keepWorkingSummary }
                }
                .accessibilityIdentifier("settings-keep-working").settingsRow("settings-keep-working")
                // A computer's archived chats: the one place they are listed, as in T3.
                SettingsDestinationLink("Archive", page: .archive) { SettingsPageView(library: library, page: .archive) }
                    .accessibilityIdentifier("settings-archive").settingsRow("settings-archive")
            } header: { Text("Agents") }.id(SettingsSearch.Anchor.agents.id)
        }
        Section {
            SettingsDestinationLink(page: .notifications) { SettingsPageView(library: library, page: .notifications) } label: {
                LabeledContent("Notifications", value: notificationsSummary)
            }
            .accessibilityIdentifier("settings-notifications-row").settingsRow("settings-notifications-row")
            SettingsDestinationLink(page: .chats) { SettingsPageView(library: library, page: .chats) } label: {
                LabeledContent("Chats", value: followUp == FollowUpBehavior.queue ? "Queue" : "Steer")
            }
            .accessibilityIdentifier("settings-chats").settingsRow("settings-chats")
            SettingsDestinationLink("Voice", page: .voice) { SettingsPageView(library: library, page: .voice) }
                .accessibilityIdentifier("settings-voice").settingsRow("settings-voice")
            SettingsDestinationLink(page: .appearance) { SettingsPageView(library: library, page: .appearance) } label: {
                LabeledContent("Appearance", value: WonderThemeCatalog.theme(id: ProcessInfo.processInfo.diagnosticThemeOverride ?? themeID).name)
            }
            .accessibilityIdentifier("settings-appearance").settingsRow("settings-appearance")
            if UIDevice.current.userInterfaceIdiom == .pad {
                SettingsDestinationLink("Computer view", page: .computerView) { SettingsPageView(library: library, page: .computerView) }
                    .accessibilityIdentifier("settings-computer-view")
            }
        } header: { Text(ThisDevice.title) }.id(SettingsSearch.Anchor.thisDevice.id)
        Section {
            SettingsDestinationLink(page: .helpAbout) { SettingsPageView(library: library, page: .helpAbout) } label: {
                LabeledContent("Help & About", value: AppInfo.versionLabel)
            }
            .accessibilityIdentifier("settings-help-about").settingsRow("settings-help-about")
        }.id(SettingsSearch.Anchor.helpAbout.id)
        #if WONDER_DIAGNOSTICS
        Section { SettingsDestinationLink("Diagnostics", page: .diagnostics) { SettingsPageView(library: library, page: .diagnostics) }.accessibilityIdentifier("diagnostics-settings") }
            header: { Text("Developer details") }
        #endif
    }
}

/// Settings links push onto the page's navigation stack. A root row (one with a
/// `page`) in two-column Settings is a selectable row of the root's List instead.
struct SettingsDestinationLink<Destination: View, Label: View>: View {
    var page: SettingsPage? = nil
    let destination: Destination
    let label: Label
    @Environment(\.settingsSplit) private var split
    @Environment(\.wonderTheme) private var theme
    init(page: SettingsPage? = nil, @ViewBuilder destination: () -> Destination, @ViewBuilder label: () -> Label) {
        self.page = page; self.destination = destination(); self.label = label()
    }
    init(_ title: String, page: SettingsPage? = nil, @ViewBuilder destination: () -> Destination) where Label == Text {
        self.page = page; self.destination = destination(); self.label = Text(title)
    }
    var body: some View {
        if let page, let split {
            // The two-column root: the row selects its page beside the list and keeps the selection fill.
            let selected = split.selected == page
            label.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                // The sidebar's selection fill, drawn to the row's edges inside its card.
                .background {
                    if selected {
                        RoundedRectangle(cornerRadius: 10, style: .continuous).fill(SidebarSelection.fill(theme))
                            .padding(.horizontal, -12).padding(.vertical, -6)
                    }
                }
                .onTapGesture { split.select(page) }
                // Hardware keyboard: ↑/↓ move focus between rows and the selection follows it.
                .focusable()
                .focused(split.focus, equals: page)
                .focusEffectDisabled()
                // One element per row, as a NavigationLink row is.
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { split.select(page) }
        } else {
            NavigationLink { destination } label: { label }
        }
    }
}

/// Two-column Settings (iPad beside Chats, unfolded Duo): the root in Chats' column and the
/// selected page beside it in its own navigation stack, so a page's pushes stay in its column
/// and both stay visible. Shown over the shell, which stays mounted underneath.
struct SettingsSplitOverlay: View {
    @ObservedObject var library: ConnectionLibrary
    @ObservedObject var shell: ShellState
    /// The root's column (Chats' width; an unfolded Duo's leading display) and the page's.
    let root: CGRect
    let page: CGRect
    /// The unfolded Duo: each column's title is an inline row at the same height (the page column's bar is
    /// hidden), so the two titles line up across the hinge; pushes keep Back beside the title, as folded.
    var inlineTitles = false
    @Environment(\.wonderTheme) private var theme
    var body: some View {
        let pages = SettingsPage.rootPages(library: library)
        let selected: SettingsPage? = {
            guard let chosen = shell.settingsSelection else { return pages.first }
            if case .search = chosen { return chosen }
            return pages.contains(chosen) ? chosen : pages.first
        }()
        // Each column's colour reaches the middle of any gap between them (the Duo's hinge).
        let middle = (root.maxX + page.minX) / 2
        ZStack(alignment: .topLeading) {
            theme.page.ignoresSafeArea()
            theme.sidebar.frame(width: max(0, middle)).frame(maxHeight: .infinity).ignoresSafeArea()
            ConnectionsView(library: library,
                            splitSelection: Binding(get: { selected }, set: { shell.settingsSelection = $0 }),
                            searchFocusRequest: shell.settingsSearchFocus,
                            backToChats: { shell.page = nil })
                .frame(width: root.width).frame(maxHeight: .infinity)
                .offset(x: root.minX)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("settings-split-root")
            NavigationStack { // theme-exempt: the page column's own stack; its pages theme themselves
                if let selected { SettingsPageView(library: library, page: selected) }
            }
            .environment(\.settingsInlineNavigation, inlineTitles)
            .environment(\.settingsHidesBar, inlineTitles)
            // Another row starts its page afresh, without the previous page's pushes.
            .id(selected)
            .frame(width: page.width).frame(maxHeight: .infinity)
            .offset(x: page.minX)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("settings-split-page")
        }
    }
}

/// The two-column root's selected page and how a row selects its own. Equal when the selection is,
/// so rows redraw their fill when it changes.
struct SettingsSplitContext: Equatable {
    let selected: SettingsPage?
    let select: (SettingsPage) -> Void
    /// The row with keyboard focus; the selection follows it.
    let focus: FocusState<SettingsPage?>.Binding
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.selected == rhs.selected }
}

/// One Settings root row's page. Rows push it in one column; two-column Settings
/// (iPad, unfolded Duo) shows the selected one beside the list.
enum SettingsPage: Hashable {
    case computer(String)
    case demo
    case providers, newChats, keepWorking, archive
    case notifications, chats, voice, appearance, computerView, helpAbout
    case diagnostics
    /// A search result or a page voice asked for.
    case search(SettingsSearchTarget)

    /// The root's selectable rows, top to bottom: ↑/↓ order and the first page shown.
    @MainActor static func rootPages(library: ConnectionLibrary) -> [SettingsPage] {
        var pages = library.paired.map { SettingsPage.computer($0.credential.hostInstallationId) }
        if library.demo != nil { pages.append(.demo) }
        if !library.paired.isEmpty {
            pages += [.providers, .newChats, .keepWorking, .archive]
        }
        pages += [.notifications, .chats, .voice, .appearance]
        if UIDevice.current.userInterfaceIdiom == .pad { pages.append(.computerView) }
        pages.append(.helpAbout)
        #if WONDER_DIAGNOSTICS
        pages.append(.diagnostics)
        #endif
        return pages
    }
    /// The `-diagnostics-settings-page` name that selects it.
    var diagnosticName: String {
        switch self {
        case .computer: "computer"
        case .demo: "demo"
        case .providers: "providers"
        case .newChats: "new-chats"
        case .keepWorking: "keep-working"
        case .archive: "archive"
        case .notifications: "notifications"
        case .chats: "chats"
        case .voice: "voice"
        case .appearance: "appearance"
        case .computerView: "computer-view"
        case .helpAbout: "help-about"
        case .diagnostics: "diagnostics"
        case .search: "search"
        }
    }
}

/// The page a Settings root row opens, pushed or beside the list.
struct SettingsPageView: View {
    @ObservedObject var library: ConnectionLibrary
    let page: SettingsPage
    @State private var adding = false
    var body: some View {
        switch page {
        case .computer(let host):
            if let saved = library.paired.first(where: { $0.credential.hostInstallationId == host }) {
                ConnectionDetail(model: library.model(for: saved), library: library)
            } else {
                ContentUnavailableView("Computer removed", systemImage: ConceptSymbol.computer)
            }
        case .demo:
            if let demo = library.demo {
                DemoComputerSettings(model: demo, addComputer: { adding = true }, leave: { Task { await library.leaveDemo() } })
                    .sheet(isPresented: $adding) { PairComputerView(model: library.pairingModel()) }
            }
        case .providers:
            AgentsComputerPage(library: library, title: "Providers") { model in AgentsProvidersList(model: model, library: library) }
        case .newChats:
            AgentsComputerPage(library: library, title: "New chats") { model in AgentsNewChatsPage(model: model) }
        case .keepWorking:
            AgentsComputerPage(library: library, title: "Keep working") { model in AgentsKeepWorkingList(model: model, projects: model.projects) }
        case .archive:
            AgentsComputerPage(library: library, title: "Archive") { model in ArchivedThreadsView(model: model, library: model.projects) }
        case .notifications: SettingsNotificationsPage(library: library)
        case .chats: SettingsChatsPage()
        case .voice: VoiceSettingsView(library: library)
        case .appearance: SettingsAppearancePage()
        case .computerView: SettingsComputerViewPage()
        case .helpAbout: SettingsHelpAboutPage()
        case .diagnostics:
            #if WONDER_DIAGNOSTICS
            DiagnosticsView(library: library)
            #else
            EmptyView()
            #endif
        case .search(let target): SettingsSearchDestination(library: library, target: target)
        }
    }
}

extension EnvironmentValues {
    @Entry var settingsInlineNavigation = false
    /// Settings pages hide their navigation bar: the unfolded Duo's page column, whose titles are inline rows.
    @Entry var settingsHidesBar = false
    /// The two-column root's selection; nil in one-column Settings and on every pushed page.
    @Entry var settingsSplit: SettingsSplitContext? = nil
}

/// The Duo puts native navigation controls in its side rail. Settings keeps
/// subsection Back beside the title, while other devices keep native navigation.
private struct SettingsNavigationTitle: ViewModifier {
    let title: String
    /// A page action (Save). In the Duo's title row it shares the Back row; elsewhere it is the toolbar's.
    var trailing: AnyView?
    /// Replaces the title text: Agents pages' computer menu ("Studio Mac ⌄").
    var menu: AnyView?
    @Environment(\.settingsInlineNavigation) private var inline
    @Environment(\.settingsHidesBar) private var hidesBar
    @Environment(\.isPresented) private var isPresented
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .toolbar(hidesBar ? .hidden : .automatic, for: .navigationBar)
            .navigationTitle(inline ? "" : title)
            .navigationBarBackButtonHidden(inline)
            .toolbar {
                if !inline, let trailing { ToolbarItem(placement: .confirmationAction) { trailing } }
                if !inline, let menu { ToolbarItem(placement: .principal) { menu } }
            }
            .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { drag in
                guard inline, isPresented, drag.startLocation.x < 28, drag.translation.width > 70,
                      abs(drag.translation.height) < drag.translation.width / 2 else { return }
                dismiss()
            })
            .safeAreaBar(edge: .top, spacing: 0) {
                if inline, let menu {
                    // The menu takes the title's place, so Back is the arrow alone.
                    HStack(spacing: 8) {
                        if isPresented {
                            Button { dismiss() } label: {
                                Image(systemName: "chevron.left").font(.body.weight(.semibold))
                                    .frame(width: 44, height: 52).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Back")
                            .accessibilityIdentifier("settings-subsection-back")
                        }
                        menu
                        Spacer(minLength: 0)
                        if let trailing { trailing }
                    }
                    .frame(minHeight: 44)
                    .padding(.horizontal, 8)
                    .background { ThemeBackdrop() }
                } else if inline {
                    // The whole title row is the Back target, and the left-edge swipe
                    // (which hiding the system back button removes) goes back too.
                    let row = HStack(spacing: 8) {
                        if isPresented {
                            Image(systemName: "chevron.left").font(.body.weight(.semibold))
                                .frame(width: 44, height: 52)
                                .accessibilityHidden(true)
                        }
                        Text(title).font(.headline)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("settings-subsection-title")
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                    HStack(spacing: 8) {
                        Group {
                            if isPresented {
                                Button { dismiss() } label: { row }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Back")
                                    .accessibilityIdentifier("settings-subsection-back")
                            } else { row }
                        }
                        if let trailing { trailing }
                    }
                    // As tall as Settings' own title row, so the two columns' titles line up on the unfolded Duo.
                    .frame(minHeight: 52)
                    .padding(.horizontal, 8)
                    .background { ThemeBackdrop() }
                }
            }
    }
}

extension View {
    func settingsNavigationTitle(_ title: String) -> some View {
        modifier(SettingsNavigationTitle(title: title))
    }
    /// With a menu in the title's place (nil shows the plain title).
    func settingsNavigationTitle(_ title: String, menu: AnyView?) -> some View {
        modifier(SettingsNavigationTitle(title: title, menu: menu))
    }
    /// With a page action that sits in the title row on the Duo and in the toolbar elsewhere.
    func settingsNavigationTitle<Trailing: View>(_ title: String, @ViewBuilder trailing: () -> Trailing) -> some View {
        modifier(SettingsNavigationTitle(title: title, trailing: AnyView(trailing())))
    }
}

/// Settings → Pills: which composer pills this device shows, in what order.
/// Read once from UserDefaults and kept parsed; views read `layout`.
@MainActor final class ComposerPillPreferences: ObservableObject {
    static let shared = ComposerPillPreferences()
    @Published private(set) var layout: ComposerPillLayout
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let stored = defaults.string(forKey: ComposerPillLayout.storageKey)
        layout = ComposerPillLayout(stored: stored)
        if let stored, stored.split(separator: ",").contains(where: { $0 == "git" || $0 == "-git" }) {
            defaults.set(layout.stored, forKey: ComposerPillLayout.storageKey)
        }
    }

    func update(_ change: (inout ComposerPillLayout) -> Void) {
        var next = layout
        change(&next)
        guard next != layout else { return }
        layout = next
        defaults.set(next.stored, forKey: ComposerPillLayout.storageKey)
    }

    func reset() {
        layout = .standard
        defaults.removeObject(forKey: ComposerPillLayout.storageKey)
    }
}

struct PillsSettingsView: View {
    @ObservedObject private var preferences = ComposerPillPreferences.shared

    var body: some View {
        WonderList {
            Section {
                ForEach(preferences.layout.order, id: \.settingsSearchID) { pill in
                    row(pill)
                }
                .onMove { offsets, destination in
                    preferences.update { $0.move(fromOffsets: offsets, toOffset: destination) }
                }
            } footer: {
                Text(SettingsSearch.scopeLabel(.phone) + ". Drag to change the order above the message box. What a turned-off pill opens stays in the menu under the chat’s title.")
            }.id(SettingsSearch.Anchor.pills.id)
            if preferences.layout != .standard {
                Section {
                    Button("Restore default order") { preferences.reset() }
                        .accessibilityIdentifier("pills-reset").settingsRow("pills-reset")
                } header: { Text(SettingsSearch.scopeLabel(.phone)) }.id(SettingsSearch.Anchor.pillsReset.id)
            }
        }
        // Handles always show: reordering is this page's purpose.
        .environment(\.editMode, .constant(.active))
        .settingsNavigationTitle("Pills").navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private func row(_ pill: ComposerPill) -> some View {
        let label = Label { Text(pill.title) } icon: { pill.menuIcon }
        Group {
            if pill.alwaysShown {
                LabeledContent { Text("Always shown").foregroundStyle(.secondary) } label: { label }
            } else {
                Toggle(isOn: Binding(get: { preferences.layout.isShown(pill) },
                                     set: { shown in preferences.update { $0.setShown(pill, shown) } })) { label }
                    .systemSwitch()
            }
        }
        .accessibilityIdentifier("pills-row:" + pill.rawValue).settingsRow("pills-row:" + pill.rawValue)
        .contextMenu {
            // A drag needs a precise hold; these do the same in one tap.
            let index = preferences.layout.order.firstIndex(of: pill) ?? 0
            Button("Move up", systemImage: "arrow.up") {
                preferences.update { $0.move(fromOffsets: IndexSet(integer: index), toOffset: index - 1) }
            }
            .disabled(index == 0)
            .accessibilityIdentifier("pills-move-up")
            Button("Move down", systemImage: "arrow.down") {
                preferences.update { $0.move(fromOffsets: IndexSet(integer: index), toOffset: index + 2) }
            }
            .disabled(index == preferences.layout.order.count - 1)
            .accessibilityIdentifier("pills-move-down")
        }
    }
}

/// Offline notices for bundled components and the connected computer's sharing
/// helper, alongside the fonts, artwork and theme palettes derived from others.
struct AcknowledgementsView: View {
    struct Entry: Identifiable {
        let title: String
        let detail: String
        let text: () -> String?
        var id: String { title }
    }
    private static func resource(_ name: String, _ ext: String) -> String? {
        Bundle.main.url(forResource: name, withExtension: ext).flatMap { try? String(contentsOf: $0, encoding: .utf8) }
    }
    /// The framework ships only WebRTC's own license; the libraries compiled into
    /// it (libvpx, Opus, BoringSSL and others) follow, from
    /// fastlane/app-store/collect-webrtc-notices.py.
    private static func webRTCNotice() -> String? {
        guard let license = resource("WebRTC-LICENSE", "md"), let bundled = resource("WebRTC-NOTICES", "txt") else { return nil }
        return license + "\n\n" + bundled
    }
    static var sections: [(String, [Entry])] {
        [
            ("Fonts", BundledFonts.licenses.map { license in
                Entry(title: license.family, detail: "SIL Open Font License 1.1") { BundledFonts.licenseText(license.file) }
            }),
            ("Software", [
                Entry(title: "WebRTC", detail: "Computer view · BSD 3-Clause, with libvpx, Opus and more") { Self.webRTCNotice() },
                Entry(title: "Linux computer sharing", detail: "WebRTC, LiveKit and Rust dependencies") { Self.resource("ComputerSharing-Linux", "md") },
                Entry(title: "Windows computer sharing", detail: "WebRTC, LiveKit and Rust dependencies") { Self.resource("ComputerSharing-Windows", "md") },
                Entry(title: "SwiftTerm", detail: "Terminal · MIT") { Self.resource("SwiftTerm-LICENSE", "md") },
                Entry(title: "highlight.js", detail: "Code colours · BSD 3-Clause") { HighlightJS.licenseText },
            ]),
            ("Artwork", [
                Entry(title: "Git logo", detail: "Code changes pill · Jason Long · CC BY 3.0") { Self.gitLogoNotice },
            ]),
            ("Themes", ThemeCredits.all.map { credit in
                Entry(title: credit.title, detail: credit.detail) { credit.license }
            }),
        ]
    }
    /// CC BY 3.0 asks for the author, the license's address and any changes.
    private static let gitLogoNotice = """
        The Git logo by Jason Long (git-scm.com/downloads/logos) is licensed under \
        the Creative Commons Attribution 3.0 Unported License \
        (creativecommons.org/licenses/by/3.0/).

        Cupola shows it, unaltered in shape, as a single-colour mark tinted to the \
        current theme on the composer's Code changes pill.
        """
    var body: some View {
        WonderList {
            ForEach(Self.sections.filter { !$0.1.isEmpty }, id: \.0) { section in
                Section(section.0) {
                    ForEach(section.1) { entry in
                        NavigationLink { LicenseTextView(title: entry.title, text: entry.text()) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(entry.title)
                                Text(entry.detail).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityIdentifier("acknowledgement:" + entry.title)
                    }
                }
            }
        }
        .settingsNavigationTitle("Acknowledgements")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("acknowledgements")
    }
}

struct ConnectionDetail: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var library: ConnectionLibrary
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var removing = false
    @State private var pairing = false
    @State private var settingsFailed = false
    @State private var renaming = false
    @State private var connectionName = ""
    @State private var renameError: String?
    /// Import chats from T3 Code: the computer's offer and the running import.
    @StateObject private var t3Import = T3ImportOffer()
    /// The computer's status, permissions and paired devices, as it reports them.
    @StateObject private var hostControls = HostControlsState()
    /// Read from the computer itself: never a demo, a preview or a computer that is away.
    private var showsHostControls: Bool {
        model.connection != nil && !model.isDemo && !model.previewMode && model.macConnected == true
    }
    /// Cupola on the computer: its own update entry, or from the providers read of an earlier Cupola;
    /// nil from a computer older than this app needs.
    @State private var cupola: MacHostCupola?
    @State private var cupolaLoaded = false
    @State private var noCupolaList = false
    private func loadCupola() async {
        guard !model.previewMode, model.connection != nil else { return }
        // A T3-era Cupola answers for itself and has no providers list: asking only that list read
        // every such computer as older than this app needs.
        do {
            cupola = try await model.manage("/api/v1/host/update") as MacHostCupola
            noCupolaList = false; cupolaLoaded = true
            return
        } catch is CancellationError {
            return
        } catch PairingFailure.response(404) {
            // An earlier Cupola, older than this app needs.
            noCupolaList = true; cupolaLoaded = true
        } catch {
            // Unread: show nothing rather than a wrong "older than needed".
        }
    }

    var body: some View {
        WonderForm {
            Section {
                ComputerHeader(model: model)
                if showsHostControls { HostHealthRows(health: hostControls.health, macName: model.macName) }
                // Cupola on the computer: its version, and the update command only when it is outdated.
                if model.connection != nil, !model.isDemo { ComputerCupolaSection(macName: model.macName, host: cupola, loaded: cupolaLoaded, noProviderList: noCupolaList) }
                if model.connection != nil {
                    Button {
                        connectionName = model.connection?.hostName ?? ""
                        renaming = true
                    } label: {
                        LabeledContent("Name", value: model.macName).lineLimit(1)
                    }
                    .accessibilityIdentifier("connection-rename").settingsRow("connection-rename")
                }
                // Recovery stays here; the routes themselves are under Advanced.
                if model.homeNetworkDenied, model.connection?.routes.contains(where: { $0.kind == .home }) == true {
                    Text("Allow Local Network for Cupola in iOS Settings to connect on this Wi-Fi.")
                        .font(.callout).foregroundStyle(.secondary)
                        .accessibilityIdentifier("connection-local-network-denied")
                    Button("Open Settings") {
                        guard let url = URL(string: UIApplication.openSettingsURLString) else { settingsFailed = true; return }
                        openURL(url) { accepted in settingsFailed = !accepted }
                    }
                    .accessibilityIdentifier("connection-open-settings")
                }
                Button("Check connection") { Task { await model.check(renew: true, userInitiated: true) } }.disabled(model.busy)
                if model.accessEnded || model.macConnected == false {
                    Button("Pair again") { pairing = true }
                        .disabled(model.busy || model.checkingConnection)
                        .accessibilityIdentifier("connection-pair-again")
                }
            } header: { Text("Computer") } footer: {
                if model.macConnected == false && !model.accessEnded {
                    Text("If your computer’s address changed, pair again using a fresh link or code from cupola pair on your computer.")
                } else if model.connection != nil {
                    Text("Your computer and your other devices show this name too.")
                }
            }.id(SettingsSearch.Anchor.computer.id)
            if model.connection != nil, !model.isDemo, !model.previewMode {
                RemoteAccessSection(computer: model.macName, usingRelay: model.usingRelay, origin: model.connection?.origin,
                                    keyPinned: model.connection?.hostKeyPin != nil,
                                    pairAgain: { pairing = true },
                                    status: { [model] in try await model.relayStatus() },
                                    enable: { [model] account in try await model.enableRelay(account: account) },
                                    failureText: { [model] error in model.relayFailure(error) })
            }
            if showsHostControls {
                MacPermissionsSection(permissions: hostControls.permissions, macName: model.macName)
                PairedDevicesLink(model: model, state: hostControls)
            }
            if t3Import.answer?.offered == true {
                Section { T3ImportRow(offer: t3Import, model: model) }.id(SettingsSearch.Anchor.t3Import.id)
            }
            if model.connection != nil {
                // Routes, relay and the paired key: transport detail, kept out of the page above.
                Section {
                    NavigationLink("Connection details") { ConnectionRoutesDetail(model: model) }
                        .accessibilityIdentifier("connection-details").settingsRow("connection-details")
                } header: {
                    Text("Advanced")
                }
            }
            Section {
                Button("Remove connection", role: .destructive) { removing = true }.disabled(model.busy)
            } header: { Text(SettingsSearch.scopeLabel(.phone)) }
            if let error = model.error { FailureDetails("Couldn’t connect", message: error) }
        }
        .accessibilityIdentifier("connection-settings")
        .settingsNavigationTitle(model.macName).navigationBarTitleDisplayMode(.inline)
        .task(id: model.assignmentScope) { await loadCupola() }
        .task(id: model.assignmentScope + ":\(model.macConnected == true)") { await t3Import.load(model) }
        .task(id: model.assignmentScope + ":hosts:\(model.macConnected == true)") { await hostControls.load(model) }
        .onDisappear { t3Import.stop() }
        .task {
            await model.check()
        }
        .alert("Rename computer", isPresented: $renaming) {
            TextField(model.macName, text: $connectionName)
                .accessibilityIdentifier("connection-name")
            Button("Cancel", role: .cancel) { }
            Button("Save") {
                let name = connectionName
                Task { renameError = await model.renameHost(name) }
            }
        } message: { Text("Leave empty to use the computer’s own name.") }
        .alert("Couldn’t open Settings", isPresented: $settingsFailed) {
            Button("OK", role: .cancel) { }
        } message: { Text("Open Settings, choose Cupola, then allow Local Network.") }
        .alert("Couldn’t rename computer", isPresented: Binding(
            get: { renameError != nil }, set: { if !$0 { renameError = nil } }
        )) { Button("OK", role: .cancel) { renameError = nil } } message: {
            Text(renameError ?? "")
        }
        .onChange(of: model.connection == nil) { _, removed in if removed { dismiss() } }
        .sheet(isPresented: $pairing, onDismiss: {
            if let host = model.connection?.credential.hostInstallationId,
               let latest = library.saved.connections.first(where: { $0.credential.hostInstallationId == host }),
               library.model(for: latest) !== model { dismiss() }
        }) { PairComputerView(model: library.pairingModel()) }
        .alert("Remove \(model.macName)?", isPresented: $removing) {
            Button("Cancel", role: .cancel) { }
            Button("Remove connection", role: .destructive) { Task { await model.forget() } }
        } message: {
            Text("This removes this computer’s saved chats, drafts and credentials from this device, and asks the computer to disconnect it. Other connections stay saved. If the computer can’t be reached or can’t prove its security key, remove this device there in Cupola’s Settings → Connections.")
        }
    }

}

/// Reach from anywhere: the owner allows the relay on the computer, then
/// this iPhone finishes turning it on with its Cupola account. Off and
/// unavailable states say what to do on the computer instead.
private struct RemoteAccessSection: View {
    let computer: String
    let usingRelay: Bool
    /// The route in use; the state is read again when it changes.
    let origin: String?
    /// False when paired with a code: no saved security key, so pairing again
    /// with the QR code or link is the way to turn it on.
    let keyPinned: Bool
    let pairAgain: @MainActor () -> Void
    let status: @MainActor () async throws -> RelayStatus
    let enable: @MainActor (WonderAccount) async throws -> RelayStatus
    let failureText: @MainActor (Error) -> String
    @ObservedObject private var account = WonderAccount.shared
    @State private var relay: RelayStatus?
    @State private var loaded = false
    @State private var working = false
    @State private var failure: String?
    /// The computer's Cupola predates the relay: nothing to show.
    @State private var unsupported = false

    var body: some View {
        if !unsupported { content }
    }

    @ViewBuilder private var content: some View {
        let shown = RemoteAccessPresentation(status: relay, signedIn: account.isSignedIn, computer: computer,
                                             usingRelay: usingRelay, keyPinned: keyPinned)
        Section {
            switch shown.control {
            case .on(let value):
                LabeledContent(RemoteAccessPresentation.name, value: value)
                    .accessibilityIdentifier("connection-remote-access").settingsRow("connection-remote-access")
            case .available, .unavailable:
                Toggle(RemoteAccessPresentation.name, isOn: Binding(get: { working }, set: { if $0 { turnOn() } }))
                    .systemSwitch()
                    .disabled(shown.control == .unavailable || working || !loaded)
                    .accessibilityIdentifier("connection-remote-access").settingsRow("connection-remote-access")
            }
            if loaded, shown.pairAgain {
                Button("Pair again") { pairAgain() }
                    .accessibilityIdentifier("connection-remote-access-pair-again")
            }
            if working {
                HStack(spacing: 8) { ProgressView(); Text("Turning on…").foregroundStyle(.secondary) }
                    .accessibilityIdentifier("connection-remote-access-working")
            }
            if let failure {
                Text(Self.inline(failure)).font(.callout).foregroundStyle(.red)
                    .accessibilityIdentifier("connection-remote-access-failure")
            }
        } footer: {
            Text(loaded ? Self.inline(shown.note) : AttributedString("Checking \(computer)…"))
        }.id(SettingsSearch.Anchor.remoteAccess.id)
        .task(id: origin) { await load() }
    }

    /// Commands read as code (`cupola relay on`).
    private static func inline(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }

    private func load() async {
        do { relay = try await status() }
        catch is CancellationError { return }
        catch PairingFailure.response(404) { unsupported = true }
        catch { relay = nil }
        loaded = true
    }

    private func turnOn() {
        guard !working else { return }
        working = true; failure = nil
        Task {
            defer { working = false }
            do { relay = try await enable(account) }
            catch is CancellationError {}
            catch { failure = failureText(error) }
        }
    }
}

/// Settings > computer > Advanced: the transport names, kept off the computer's
/// ordinary page. Local Network recovery is on that page, not here.
struct ConnectionRoutesDetail: View {
    @ObservedObject var model: ConnectionModel
    /// Addresses and the key stay hidden until tapped; leaving the page hides them again.
    @State private var revealed: Set<String> = []
    var body: some View {
        WonderForm {
            if let saved = model.connection {
                Section {
                    ForEach(kinds(of: saved), id: \.self) { kind in
                        let route = shown(kind, saved: saved)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(title(kind))
                                Spacer(minLength: 8)
                                badge(kind, route: route, saved: saved)
                            }
                            if kind == .relay {
                                // The relay's address is never shown.
                                Text("Used when home network and Tailscale aren’t available.").font(.caption).foregroundStyle(.secondary)
                            } else {
                                reveal(id: kind.rawValue, secret: route.origin, label: title(kind) + " address")
                            }
                        }
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("connection-route:" + kind.rawValue).settingsRow("connection-route:" + kind.rawValue)
                    }
                } header: { SettingsScopeHeader(title: "Routes") }.id(SettingsSearch.Anchor.routes.id)
                if let pin = saved.hostKeyPin {
                    Section {
                        reveal(id: "key", secret: pin, label: "Paired computer key", monospaced: true)
                    } header: { SettingsScopeHeader(title: "Paired computer key") }
                }
            }
        }
        .settingsNavigationTitle("Connection details").navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("connection-routes")
        #if WONDER_DIAGNOSTICS
        .onAppear {
            if ProcessInfo.processInfo.arguments.contains("-diagnostics-ux6-routes-revealed") {
                revealed = ["home", "tailscale", "key"]
            }
        }
        #endif
    }
    /// One row per kind, in the order the routes were saved; a computer can keep several addresses of one kind.
    private func kinds(of saved: SavedConnection) -> [ConnectionRoute.Kind] {
        var seen: [ConnectionRoute.Kind] = []
        for route in saved.routes where !seen.contains(route.kind) { seen.append(route.kind) }
        return seen
    }
    /// The address in use if this kind carries the connection, otherwise the first saved.
    private func shown(_ kind: ConnectionRoute.Kind, saved: SavedConnection) -> ConnectionRoute {
        let group = saved.routes.filter { $0.kind == kind }
        return group.first { $0.origin == saved.origin } ?? group[0]
    }
    @ViewBuilder private func badge(_ kind: ConnectionRoute.Kind, route: ConnectionRoute, saved: SavedConnection) -> some View {
        if kind == .home && model.homeNetworkDenied {
            Text("Unavailable").foregroundStyle(.secondary)
        } else if route.origin == saved.origin && model.macConnected == true {
            Text("In use").font(.footnote.weight(.semibold)).foregroundStyle(.green)
                .padding(.horizontal, 8).padding(.vertical, 2)
                .background(Color.green.opacity(0.15), in: Capsule())
                .accessibilityIdentifier("connection-in-use:" + kind.rawValue)
        }
    }
    private func reveal(id: String, secret: String, label: String, monospaced: Bool = false) -> some View {
        let shown = revealed.contains(id)
        return Button {
            if shown { revealed.remove(id) } else { revealed.insert(id) }
        } label: {
            HStack(spacing: 8) {
                Text(shown ? secret : "••••••••••••")
                    .font(monospaced ? .caption.monospaced() : .caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Text(shown ? "Hide" : "Show").font(.caption).foregroundStyle(.tint)
            }
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // Touch and hold copies the value without showing it.
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") {
                // Addresses and the key pin stay on this phone (no Universal Clipboard) and expire.
                UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: secret]],
                                              options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
            }
        }
        .accessibilityLabel(label)
        .accessibilityValue(shown ? secret : "Hidden")
        .accessibilityHint(shown ? "Hides it. Touch and hold to copy." : "Shows it. Touch and hold to copy.")
        .accessibilityIdentifier("connection-reveal:" + id)
    }
    private func title(_ kind: ConnectionRoute.Kind) -> String {
        switch kind { case .home: "Home network"; case .tailscale: "Tailscale"; case .relay: "Cupola relay" }
    }
}

/// The phone-wide choice to confirm before deleting an automation, as T3 Code offers.
enum ActionConfirmation {
    static let deleteKey = "wonder.confirm.delete"
    static let deleteDefault = true
}

/// Whether the computer continues work without the owner. Hidden on hosts
/// that cannot.
struct ContinuationSection: View {
    @ObservedObject var library: ProjectLibrary
    let computer: String
    var body: some View {
        if let settings = library.continuation {
            Section {
                Toggle(isOn: Binding(get: { settings.resumeAfterLimit }, set: { on in
                    var next = settings; next.resumeAfterLimit = on
                    Task { await library.setContinuation(next) }
                })) {
                    HStack {
                        Text("Resume after usage limits")
                        if library.savingContinuation { ProgressView().controlSize(.small) }
                    }
                }
                .systemSwitch()
                .disabled(library.savingContinuation)
                .accessibilityIdentifier("continue-after-limit").settingsRow("continue-after-limit")
                Toggle("Continue after restarts", isOn: Binding(get: { settings.continueAfterRestart }, set: { on in
                    var next = settings; next.continueAfterRestart = on
                    Task { await library.setContinuation(next) }
                }))
                .systemSwitch()
                .disabled(library.savingContinuation)
                .accessibilityIdentifier("continue-after-restart").settingsRow("continue-after-restart")
                if let failure = library.continuationFailure {
                    Text(failure).font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("continuation-error")
                }
            } header: {
                Text("Continuing work")
            } footer: {
                Text("A chat stopped by a usage limit, a crash or a restart continues where it stopped. You can cancel that in the chat.")
            }
        }
    }
}

/// A computer's short connection state, shared by its Settings row and page.
enum ComputerState: Equatable {
    case connected, checking, offline, pairAgain
    @MainActor init(_ model: ConnectionModel) {
        if model.accessEnded || model.connection == nil { self = .pairAgain }
        else if model.macConnected == true { self = .connected }
        else if model.macConnected == false { self = .offline }
        else { self = .checking }
    }
    var title: String {
        switch self {
        case .connected: "Connected"
        case .checking: "Checking…"
        case .offline: "Not connected"
        case .pairAgain: "Pair again to connect"
        }
    }
    var color: Color {
        switch self {
        case .connected: .green
        case .checking: .orange
        case .offline, .pairAgain: .red
        }
    }
}

/// Settings > Computers: the name with its connection state beneath it.
private struct ComputerRow: View {
    @ObservedObject var model: ConnectionModel
    /// The library's copy can lag a rename; the model holds the host's
    /// confirmed name as soon as it saves it.
    let savedName: String
    var body: some View {
        let state = ComputerState(model)
        let name = model.connection?.hostName ?? savedName
        HStack(spacing: 12) {
            // The 28 pt column holds the glyph up to AX1; beyond it the glyph drew over the name and status.
            Image(systemName: ConceptSymbol.computer).font(.title3).foregroundStyle(.secondary)
                .dynamicTypeSize(...DynamicTypeSize.accessibility1).frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).lineLimit(1)
                HStack(spacing: 4) {
                    Circle().fill(state.color).frame(width: 8, height: 8).accessibilityHidden(true)
                    Text(state.title).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue(state.title)
    }
}

/// The computer page's lead: what it is and whether Wonder reaches it, with
/// the reason in the Mac's words when it doesn't.
private struct ComputerHeader: View {
    @ObservedObject var model: ConnectionModel
    var body: some View {
        let state = ComputerState(model)
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                if state == .checking || model.checkingConnection { ProgressView().controlSize(.mini) }
                else { Circle().fill(state.color).frame(width: 8, height: 8) }
                Text(state.title).font(.subheadline).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("connection-state")
            if state != .connected {
                Text(model.status).font(.footnote).foregroundStyle(.secondary)
                    .accessibilityIdentifier("connection-status")
            }
        }
        .padding(.vertical, 6)
    }
}

/// Agents › Providers › a provider, on one computer: T3's provider page.
/// Every read and action uses this computer's model.
struct ProviderSettingsView: View {
    @ObservedObject var model: ConnectionModel
    let family: AgentFamily
    /// Default models are saved on this device for every computer; without a library the row is left out.
    var library: ConnectionLibrary?
    var body: some View {
        // Search results and links land here too.
        if model.t3Active, let provider = model.projects.t3Providers?.settingsProvider(family) {
            T3ProviderPage(model: model, instanceId: provider.instanceId, library: library)
        } else {
            WonderForm {
                Text(model.t3Active ? "\(family.title) isn’t set up on \(model.macName)." : "Connect to \(model.macName) to see \(family.title).")
                    .foregroundStyle(.secondary).accessibilityIdentifier("provider-missing:" + family.rawValue)
            }
            .settingsNavigationTitle(family.title).navigationBarTitleDisplayMode(.inline)
        }
    }
}

/// Usage refreshes on its own while visible: cached values first, then a fresh
/// check every minute until the section disappears.
enum UsageAutoRefresh {
    /// Values older than this are fetched again; a restarted view keeps the pace.
    static var maxAge: TimeInterval {
        #if WONDER_DIAGNOSTICS
        if ProcessInfo.processInfo.arguments.contains("-diagnostics-usage-fast-refresh") { return 2 }
        #endif
        return 60
    }
    @MainActor static func run(_ load: @MainActor (Bool) async -> Void) async {
        while !Task.isCancelled {
            await load(false)
            try? await Task.sleep(for: .seconds(maxAge))
        }
    }
}

struct PairComputerView: View {
    @StateObject var model: ConnectionModel
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var address = ""
    @State private var code = ""
    @State private var enteringCode = false
    @State private var scanning = false
    var body: some View {
        let canScan = DataScannerViewController.isSupported && DataScannerViewController.isAvailable
        // Only the QR code and link carry the key a home address needs.
        let homeAddress = enteringCode && HomeNetworkTrust.isHomeOrigin((try? PairingLink.address(address)) ?? "")
        NavigationStack {
            WonderForm {
                if model.busy {
                    Section {
                        ProgressView(model.status)
                        if let verification = model.verification {
                            Text(Challenge.display(verification)).font(.title2.monospaced()).textSelection(.enabled)
                                .accessibilityLabel("Verification code \(verification.map(String.init).joined(separator: " "))")
                                .accessibilityIdentifier("pairing-verification")
                        }
                        Button("Stop pairing", role: .cancel) { model.cancel() }
                    }
                } else {
                    if enteringCode {
                        Section {
                            TextField("Computer address", text: $address, prompt: Text("Address, like studio.tail1234.ts.net"))
                                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                                .accessibilityIdentifier("pairing-mac-address")
                            TextField("Pairing code", text: $code)
                                .textInputAutocapitalization(.characters).autocorrectionDisabled()
                                .accessibilityIdentifier("pairing-code")
                        } footer: {
                            Text("On your computer, run cupola pair.")
                        }
                    } else {
                        Section {
                            if canScan {
                                Button("Scan QR code", systemImage: "qrcode.viewfinder") { scanning = true }
                            }
                            TextField("Paste pairing link", text: $link).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                                .accessibilityIdentifier("pairing-link")
                        } footer: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("On your computer, run cupola pair.")
                                if !canScan { Text("QR scanning is unavailable on this device.") }
                            }
                        }
                    }
                    Section {
                        if homeAddress {
                            Text(PairingFailure.homeNetworkCode.errorDescription ?? "")
                                .accessibilityIdentifier("pairing-home-code-refusal")
                        }
                        Button(enteringCode ? (canScan ? "Use QR or pairing link" : "Use pairing link") : "Use pairing code") {
                            enteringCode.toggle()
                        }
                        .accessibilityIdentifier("pairing-entry-mode")
                    }
                }
                if let error = model.error { FailureDetails("Couldn’t connect", message: error) }
            }
            .safeAreaInset(edge: .bottom) {
                if !model.busy {
                    Button(enteringCode ? "Connect with code" : "Connect to computer") {
                        model.pair(link: enteringCode ? "" : link,
                                   address: enteringCode ? address : "",
                                   code: enteringCode ? code : "")
                    }
                    .disabled(enteringCode
                        ? homeAddress || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                          code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        : link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier(enteringCode ? "pairing-connect-code" : "pairing-connect-link")
                    .buttonStyle(.wonderProminent).controlSize(.large)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal)
                    .padding(.vertical, 8)
                    .background(.regularMaterial)
                }
            }
            .navigationTitle("Add computer").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.cancel(); dismiss() } } }
            .onChange(of: model.connection != nil) { _, paired in if paired { dismiss() } }
            .onDisappear { model.cancel() }
            .sheet(isPresented: $scanning) {
                NavigationStack {
                    QRScanner(scanned: { value in scanning = false; link = value; model.pair(link: value, address: "", code: "") }, failed: { message in scanning = false; model.error = message + " Paste a pairing link to connect." })
                        .navigationTitle("Scan your computer’s code").navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { scanning = false } } }
                }
            }
        }
    }
}

struct QRScanner: UIViewControllerRepresentable {
    var scanned: (String) -> Void
    var failed: (String) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(scanned: scanned, failed: failed) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, recognizesMultipleItems: false, isGuidanceEnabled: true, isHighlightingEnabled: true)
        controller.delegate = context.coordinator
        do { try controller.startScanning() } catch {
            Task { @MainActor in context.coordinator.failed(error.localizedDescription) }
        }
        return controller
    }
    func updateUIViewController(_ uiViewController: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ uiViewController: DataScannerViewController, coordinator: Coordinator) { uiViewController.stopScanning() }
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let scanned: (String) -> Void
        var used = false
        let failed: (String) -> Void
        init(scanned: @escaping (String) -> Void, failed: @escaping (String) -> Void) { self.scanned = scanned; self.failed = failed }
        func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) { failed("Camera scanning is unavailable.") }
        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !used else { return }
            for case .barcode(let barcode) in addedItems {
                if let value = barcode.payloadStringValue { used = true; dataScanner.stopScanning(); scanned(value); break }
            }
        }
    }
}

struct ConnectedApp: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let description: String?
    let status: String
    let logoUrl: String?
    let logoUrlDark: String?
    /// The host's validated place to link the app's account (older hosts omit it).
    let setupUrl: String?
    /// Where Connect goes: only for an app that isn't usable yet, and only to
    /// the vendor pages the host allows (connected_apps.rs `safe_url`).
    var connectURL: URL? {
        guard status == "not_connected" || status == "disabled", let setupUrl,
              let components = URLComponents(string: setupUrl), components.scheme == "https",
              components.user == nil, components.password == nil, components.port == nil,
              components.query == nil, components.fragment == nil else { return nil }
        let allowed = (components.host == "chatgpt.com" && components.path.hasPrefix("/apps/"))
            || (components.host == "claude.ai" && components.path == "/settings/connectors")
        return allowed ? components.url : nil
    }
    var displayName: String {
        // Older Claude hosts included the account namespace in connector names. Rows read this
        // several times per render; only a name that carries the prefix pays for the regex.
        guard name.range(of: "claude.ai", options: [.caseInsensitive, .anchored]) != nil else { return name }
        let normalized = name.replacingOccurrences(of: #"(?i)^claude\.ai(?:\s*[:/·-]\s*|\s+)"#, with: "", options: .regularExpression)
        return normalized.isEmpty ? name : normalized
    }
    var bundledIcon: String? {
        switch displayName.lowercased() {
        case "gmail": "ConnectorGmail"
        case "google calendar": "ConnectorGoogleCalendar"
        case "google drive": "ConnectorGoogleDrive"
        case "claude docs": "ConnectorClaudeDocs"
        case "github": "ConnectorGitHub"
        case "openai platform": "ConnectorOpenAIPlatform"
        case "linear": "ConnectorLinear"
        case "sites": "ConnectorSites"
        case "flashloop": "ConnectorFlashloop"
        case "adobe acrobat": "ConnectorAdobeAcrobat"
        default: nil
        }
    }
    var label: String {
        switch status {
        case "available": "Available"
        case "disabled": "Disabled"
        case "not_connected": "Not connected"
        case "unavailable": "Unavailable"
        default: "Not verified"
        }
    }
}
struct ConnectedAppPage: Decodable, Sendable {
    let agentFamily: String?
    let hostInstallationId: String
    let conversationId: String?
    let apps: [ConnectedApp]
    let nextCursor: String?
    let warning: String?
}
struct ConnectedAppCacheEntry {
    let page: ConnectedAppPage
    let fetchedAt: Date
}

/// Settings > computer > Projects > Import chats from T3 Code: the computer's
/// answer on `/api/v1/t3-code/import`, read when the page opens and every
/// second while an import runs. A computer without T3 Code's chats, or one
/// that does not serve the import (404), shows no row.
@MainActor final class T3ImportOffer: ObservableObject {
    @Published private(set) var answer: T3CodeImport?
    @Published private(set) var starting = false
    /// Why the last start or read failed, in words for the owner.
    @Published private(set) var failure: String?
    private var following: Task<Void, Never>?
    private var scope: String?

    func load(_ model: ConnectionModel) async {
        if scope != model.assignmentScope { scope = model.assignmentScope; answer = nil; failure = nil; stop() }
        await read(model)
        follow(model)
    }

    func start(_ model: ConnectionModel) {
        guard !starting, answer?.canStart == true else { return }
        starting = true; failure = nil
        let scope = model.assignmentScope
        Task {
            defer { starting = false }
            do {
                let next: T3CodeImport = try await model.manage(T3CodeImport.path, method: "POST", body: Data("{}".utf8))
                guard scope == model.assignmentScope else { return }
                answer = next
                follow(model)
            } catch is CancellationError {
            } catch {
                failure = "The import didn’t start. " + managementError(error)
            }
        }
    }

    func stop() { following?.cancel(); following = nil }

    private func read(_ model: ConnectionModel) async {
        guard model.connection != nil, !model.accessEnded else { answer = nil; return }
        let scope = model.assignmentScope
        do {
            let next: T3CodeImport = try await model.manage(T3CodeImport.path)
            guard scope == model.assignmentScope else { return }
            answer = next; failure = nil
        } catch is CancellationError {
        } catch PairingFailure.response(let status) where [403, 404, 501].contains(status) {
            answer = nil
        } catch {
            // Offline: the row keeps what it last said; the page reloads once the computer is back.
        }
    }

    private func follow(_ model: ConnectionModel) {
        guard following == nil, answer?.isRunning == true else { return }
        following = Task { [weak self] in
            while let self, !Task.isCancelled, self.answer?.isRunning == true {
                do { try await Task.sleep(for: .seconds(1)) } catch { break }
                await self.read(model)
            }
            self?.following = nil
        }
    }
}

/// The row: Import while T3 Code has new chats, a bar while it runs, and the
/// last run's result under the title.
struct T3ImportRow: View {
    @ObservedObject var offer: T3ImportOffer
    @ObservedObject var model: ConnectionModel

    var body: some View {
        if let answer = offer.answer, answer.offered {
            // Tappable only when an import can start; otherwise the row reports, at full contrast.
            if answer.canStart {
                Button { offer.start(model) } label: { content(answer, title: .tint) }
                    .disabled(offer.starting || model.accessEnded || model.macConnected != true)
                    .accessibilityIdentifier("t3-import").settingsRow("t3-import")
            } else {
                content(answer, title: .primary)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("t3-import").settingsRow("t3-import")
            }
        }
    }

    private func content(_ answer: T3CodeImport, title: some ShapeStyle) -> some View {
        let failed: Bool = { if case .failed = answer { return true }; return offer.failure != nil }()
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(answer.actionTitle).foregroundStyle(title)
                Spacer(minLength: 8)
                if offer.starting { ProgressView().accessibilityHidden(true) }
            }
            Text(offer.failure ?? answer.detail).font(.footnote)
                .foregroundStyle(failed ? Color.orange : Color.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if case .running(let done, let total) = answer, total > 0 {
                ProgressView(value: Double(done), total: Double(total)).accessibilityHidden(true)
            }
        }
        .frame(minHeight: 36)
    }
}

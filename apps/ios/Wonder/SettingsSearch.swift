import SwiftUI
import WonderPairing

/// One local catalog for search, navigation, focus and the row coverage contract.
/// No connection model or network work is involved in matching a query.
enum SettingsSearch {
    enum Scope: String, Sendable { case phone, computer }
    enum Screen: Hashable, Sendable {
        case settings, theme, font, pills, voice, computer, routes
        case notifications, chats, appearance, helpAbout, providers, keepWorking, newChats, archive
        case provider(AgentFamily), defaultModel(AgentFamily)
    }
    enum Anchor: String, Sendable {
        case computers, agents, thisDevice, helpAbout, chats, confirmations, keyboard, agentWork, appearance, about, pills, pillsReset, notifications, account, notificationPrivacy
        case computer, remoteAccess, t3Import, providers, finishedChats, continuation, advanced, newChatPermissions, newChatWorkspace
        case messageFonts, codeFonts, voiceSource, voiceKey, voiceTalking, voiceAsk, voiceAnnounce, voiceLimits, voiceTranscripts
        case defaultFields, hiddenModels, providerStatus, providerDefaults, claudeApp, runtime, rewind, providerAdditions, chatDetail, instructionEnabled, instructionText, routes
        var id: String { "settings-section:" + rawValue }
    }
    static func themeSectionID(_ group: ThemeGroup) -> String { "settings-section:theme:" + (group.title ?? "system") }
    struct DestinationKey: Hashable, Sendable {
        let screen: Screen
        let hostID: String?
    }
    struct Row: Identifiable, Sendable {
        let id: String
        let title: String
        let synonyms: [String]
        let path: String
        let screen: Screen
        let scope: Scope
        /// Link results open their destination and focus its first relevant control.
        var focusID: String {
            switch id {
            case "settings-theme": "theme-option:" + WonderThemeCatalog.defaultID
            case "settings-font": "message-font:system"
            case "settings-pills": "pills-row:computer"
            case "settings-voice": "voice-talk-mode"
            case "settings-archive": "archived-threads"
            case "settings-agents-providers": "settings-provider:codex"
            case "settings-keep-working": "continue-after-limit"
            case "settings-new-chats": "new-chats-plan"
            case "connection-details": "connection-route:home"
            default: id.hasPrefix("settings-provider:") ? "provider:" + id.dropFirst("settings-provider:".count) : id
            }
        }
        /// The list knows its section identity before lazily creating the row.
        /// Reveal that section first, then the row's exact accessibility anchor.
        var scrollAnchor: String {
            switch screen {
            case .settings:
                if id == "settings-add-computer" { return Anchor.computers.id }
                return Anchor.thisDevice.id
            case .notifications: return id.hasPrefix("account-") && id != "account-provider" ? Anchor.account.id : Anchor.notifications.id
            case .chats:
                if id == "settings-return-sends" { return Anchor.keyboard.id }
                return id.hasPrefix("settings-confirm-") ? Anchor.confirmations.id : Anchor.chats.id
            case .appearance: return id.hasPrefix("settings-agent-work") ? Anchor.agentWork.id : Anchor.appearance.id
            case .helpAbout: return Anchor.about.id
            case .providers: return Anchor.providers.id
            case .keepWorking:
                return focusID.hasPrefix("keep-working-settle") || focusID == "keep-working-keep-prs"
                    ? Anchor.finishedChats.id : Anchor.continuation.id
            case .newChats:
                return focusID.hasPrefix("new-chats-workspace") || focusID == "new-chats-from-remote" ? Anchor.newChatWorkspace.id : Anchor.newChatPermissions.id
            case .theme:
                let themeID = String(focusID.dropFirst("theme-option:".count))
                return WonderThemeCatalog.groups.first { $0.themes.contains { $0.id == themeID } }.map(SettingsSearch.themeSectionID) ?? focusID
            case .font: return focusID.hasPrefix("code-font:") ? Anchor.codeFonts.id : Anchor.messageFonts.id
            case .pills: return id == "pills-reset" ? Anchor.pillsReset.id : Anchor.pills.id
            case .voice:
                if focusID == "voice-key-computer" { return Anchor.voiceSource.id }
                if focusID.hasPrefix("voice-key-") { return Anchor.voiceKey.id }
                if focusID == "voice-talk-mode" || id == "settings-voice" { return Anchor.voiceTalking.id }
                if focusID.hasPrefix("voice-ask-") { return Anchor.voiceAsk.id }
                if focusID == "voice-announce" { return Anchor.voiceAnnounce.id }
                if focusID.contains("transcripts") { return Anchor.voiceTranscripts.id }
                return Anchor.voiceLimits.id
            case .computer:
                if focusID == "connection-remote-access" { return Anchor.remoteAccess.id }
                if focusID == "t3-import" { return Anchor.t3Import.id }
                return Anchor.computer.id
            case .archive: return "archived-threads"
            case .defaultModel: return id.hasPrefix("hidden-models-") ? Anchor.hiddenModels.id : Anchor.defaultFields.id
            case .provider:
                if focusID.hasPrefix("provider-runtime:") { return Anchor.runtime.id }
                if focusID.hasPrefix("provider-default-model:") { return Anchor.providerDefaults.id }
                return Anchor.providerStatus.id
            case .routes: return Anchor.routes.id
            }
        }
        init(_ id: String, _ title: String, _ synonyms: [String] = [], _ path: String,
             _ screen: Screen = .settings, _ scope: Scope = .phone) {
            self.id = id; self.title = title; self.synonyms = synonyms
            self.path = path; self.screen = screen; self.scope = scope
        }
    }
    static let rows: [Row] = {
        var rows: [Row] = [
            Row("settings-add-computer", "Add computer", ["pair", "connect", "qr"], "Computers"),
            Row("settings-agents-providers", "Providers", ["agents", "codex", "claude", "acp"], "Agents", .providers, .computer),
            Row("settings-new-chats", "New chats", ["agents", "permissions", "plan", "worktree", "workspace"], "Agents", .newChats, .computer),
            Row("settings-keep-working", "Keep working", ["agents", "continue", "archive", "settle"], "Agents", .keepWorking, .computer),
            Row("settings-archive", "Archive", ["archived chats", "unarchive", "restore"], "Agents", .archive, .computer),
            Row("settings-notifications", "Notifications", ["push", "alerts", "banners", "sign out", "delete account"], "This device › Notifications", .notifications),
            Row("settings-live-activities", "Live Activities", ["lock screen", "dynamic island", "progress"], "This device › Notifications", .notifications),
            Row("account-sign-in-apple", "Sign in with Apple", ["account", "notifications"], "This device › Notifications", .notifications),
            Row("account-provider", "Cupola account", ["account", "apple", "sign in"], "This device › Notifications", .notifications),
            Row("settings-follow-up", "While a reply runs", ["queue", "steer", "follow up", "default send behavior"], "This device › Chats", .chats),
            Row("settings-take-over-warning", "Warn before taking over", ["handoff", "confirmation"], "This device › Chats", .chats),
            Row("settings-open-links", "Open links", ["browser", "safari"], "This device › Chats", .chats),
            Row("settings-pills", "Pills", ["toolbar", "composer", "buttons"], "This device › Chats", .pills),
            Row("pills-reset", "Restore default order", ["reset", "pills"], "This device › Chats › Pills", .pills),
            Row("settings-return-sends", "Return key sends", ["keyboard", "enter", "hardware keyboard", "send shortcut"], "This device › Chats", .chats),
            Row("settings-agent-work:everything", "Agent work in chats", ["tool calls", "thinking", "commentary", "chat detail", "density"], "This device › Appearance", .appearance),
            Row("settings-confirm-delete", "Confirm before deleting automations", ["delete", "confirmation"], "This device › Chats", .chats),
            Row("settings-voice", "Voice", ["talk", "speech", "openai", "key"], "This device › Voice", .voice),
            Row("voice-key-remove", "Remove voice key", ["voice", "openai", "api key"], "Voice › OpenAI key", .voice, .computer),
            Row("voice-delete-transcripts", "Delete saved transcripts", ["voice", "privacy", "history"], "Voice › Transcripts", .voice, .computer),
            Row("settings-theme", "Theme", ["appearance", "colour", "color"], "This device › Appearance", .theme),
            Row("settings-font", "Font", ["text size", "typeface", "typography"], "This device › Appearance", .font),
            Row("settings-triage", "Something not working?", ["help", "triage", "diagnose", "problem", "troubleshoot", "support"], "Help & About", .helpAbout),
            Row("settings-version", "Version", ["build", "about"], "Help & About", .helpAbout),
            Row("settings-privacy", "Privacy policy", ["data"], "Help & About", .helpAbout),
            Row("settings-acknowledgements", "Acknowledgements", ["licenses", "credits"], "Help & About", .helpAbout),
            Row("connection-rename", "Computer name", ["rename"], "Computer", .computer, .computer),
            Row("connection-remote-access", "Reach from anywhere", ["reach", "relay", "remote", "tailscale"], "Computer", .computer, .computer),
            Row("mac-permission:screenRecording", "Screen Recording", ["permissions", "screen sharing", "privacy", "system settings"], "Computer › Screen sharing", .computer, .computer),
            Row("mac-permission:accessibility", "Accessibility", ["permissions", "screen sharing", "control", "system settings"], "Computer › Screen sharing", .computer, .computer),
            Row("connection-paired-devices", "Paired devices", ["devices", "phones", "browsers", "remove", "approve", "pair"], "Computer", .computer, .computer),
            Row("t3-import", "Import chats from T3 Code", ["t3", "t3 code", "import", "move chats"], "Computer", .computer, .computer),
            Row("continue-after-limit", "Resume when limits reset", ["quota", "continue", "usage limits"], "Agents › Keep working", .keepWorking, .computer),
            Row("continue-after-restart", "Continue after restarts", ["crash", "recovery"], "Agents › Keep working", .keepWorking, .computer),
            Row("keep-working-snooze", "Wait for the reset", ["snooze", "usage limits", "quota"], "Agents › Keep working", .keepWorking, .computer),
            Row("keep-working-settle-days", "Settle after idle", ["archive", "auto settle", "days", "inactive"], "Agents › Keep working", .keepWorking, .computer),
            Row("keep-working-settle-merge", "Settle when the pull request merges", ["archive", "merge", "pr"], "Agents › Keep working", .keepWorking, .computer),
            Row("keep-working-keep-prs", "Keep chats with a pull request", ["settle", "pr"], "Agents › Keep working", .keepWorking, .computer),
            Row("new-chats-permission:approval-required", "Default permissions", ["ask first", "access", "full access", "runtime mode", "approval"], "Agents › New chats", .newChats, .computer),
            Row("new-chats-plan", "Start in plan mode", ["plan", "plan first"], "Agents › New chats", .newChats),
            Row("new-chats-workspace:worktree", "Workspace for new chats", ["worktree", "checkout"], "Agents › New chats", .newChats, .computer),
            Row("new-chats-from-remote", "New worktrees start from remote", ["origin", "worktree", "remote"], "Agents › New chats", .newChats, .computer),
            Row("connection-details", "Connection details", ["routes", "network", "address"], "Computer › Advanced", .routes, .computer),
            Row("connection-route:home", "Home network", ["wifi", "wi fi", "address", "routes"], "Computer › Connection details", .routes, .computer),
            Row("connection-route:tailscale", "Tailscale", ["tailnet", "routes", "address"], "Computer › Connection details", .routes, .computer),
            Row("connection-route:relay", "Cupola relay", ["relay", "routes"], "Computer › Connection details", .routes, .computer),
            Row("voice-key-computer", "Use the key on", ["voice", "openai", "key", "computer"], "Voice › OpenAI key", .voice),
            Row("voice-key-add", "Add a key", ["voice", "openai", "api key"], "Voice › OpenAI key", .voice, .computer),
            Row("voice-talk-mode", "Talking", ["voice", "hands free", "hold to talk"], "Voice", .voice),
            Row("voice-ask-send", "Sending messages", ["voice", "ask before", "confirm"], "Voice › Ask before", .voice),
            Row("voice-ask-start-thread", "Starting chats", ["voice", "ask before"], "Voice › Ask before", .voice),
            Row("voice-ask-stop", "Stopping replies", ["voice", "ask before"], "Voice › Ask before", .voice),
            Row("voice-ask-approval", "Answering approvals", ["voice", "ask before"], "Voice › Ask before", .voice),
            Row("voice-ask-create-project", "Creating Projects", ["voice", "ask before"], "Voice › Ask before", .voice),
            Row("voice-announce", "Announcements", ["voice", "announce", "tell me", "finished", "approval", "question"], "Voice › Announcements", .voice),
            Row("voice-session-limit", "Session length", ["voice", "minutes", "limit"], "Voice › Limits", .voice, .computer),
            Row("voice-daily-minutes", "Daily minutes", ["voice", "limit"], "Voice › Limits", .voice, .computer),
            Row("voice-daily-dollars", "Daily spending", ["voice", "budget", "cost"], "Voice › Limits", .voice, .computer),
            Row("voice-keep-transcripts", "Keep transcripts", ["voice", "history", "privacy"], "Voice › Transcripts", .voice, .computer),
        ]
        rows += WonderThemeCatalog.themes.map { theme in
            Row("theme-option:" + theme.id, theme.name,
                ["theme", "appearance"] + (theme.id == "cupola-dark" ? ["dark"] : theme.id == "cupola-light" ? ["light"] : []),
                "Appearance › Theme", .theme)
        }
        rows += MessageFont.allCases.map { Row("message-font:" + $0.rawValue, $0.name + " message font", ["font", "typeface"], "Appearance › Font", .font) }
        rows += CodeFont.allCases.map { Row("code-font:" + $0.rawValue, $0.name + " code font", ["font", "monospace"], "Appearance › Font", .font) }
        rows += ComposerPill.layoutCases.map { Row("pills-row:" + $0.rawValue, $0.title + " pill", ["pills", "toolbar"], "Chats › Pills", .pills) }
        for family in AgentFamily.allCases {
            rows += [
                Row("settings-provider:" + family.rawValue, family.title, ["provider", "sign in", "account"], "Agents › Providers", .provider(family), .computer),
                Row("provider:" + family.rawValue, family.title + " sign-in", ["provider", "account", "status"], "Providers › " + family.title, .provider(family), .computer),
                Row("provider-default-model:" + family.rawValue, family.title + " default model", ["model", "reasoning", "speed"], "Providers › " + family.title, .provider(family), .computer),
                Row("default-model-" + family.rawValue, family.title + " model", ["default model"], "Providers › " + family.title + " › Default model", .defaultModel(family), .computer),
                Row("default-effort-" + family.rawValue, family.title + " reasoning effort", ["thinking", "default model"], "Providers › " + family.title + " › Default model", .defaultModel(family), .computer),
                Row("provider-runtime:" + family.rawValue, family.title + " runtime", ["program", "binary", "path", "arguments", "environment", "variables", "home folder", "api key"], "Providers › " + family.title, .provider(family), .computer),
                Row("hidden-models-" + family.rawValue, family.title + " hidden models", ["hide models", "models", "delegate"], "Providers › " + family.title + " › Default model", .defaultModel(family), .computer),
                Row("default-speed-" + family.rawValue, family.title + " speed", ["fast", "default model"], "Providers › " + family.title + " › Default model", .defaultModel(family), .computer),
            ]
        }
        return rows
    }()

    private struct SearchEntry: Sendable {
        let row: Row
        let title: String
        let aliases: [String]
        let terms: [String]
    }
    private static let searchEntries: [SearchEntry] = rows.map { row in
        let title = normalized(row.title)
        let aliases = row.synonyms.map(normalized)
        return SearchEntry(row: row, title: title, aliases: aliases, terms: [title, normalized(row.path)] + aliases)
    }
    /// Rows only a computer that serves T3 has (its settle keys, its archive).
    /// A result is offered only for a computer whose page shows it.
    static let t3OnlyRows: Set<String> = ["keep-working-snooze", "keep-working-settle-days", "keep-working-settle-merge", "keep-working-keep-prs", "settings-archive"]
    static func offered(_ row: Row, t3: Bool) -> Bool {
        t3 || !t3OnlyRows.contains(row.id)
    }
    static func matches(_ query: String) -> [Row] {
        let query = normalized(query)
        guard !query.isEmpty else { return [] }
        let words = query.split(separator: " ").map(String.init)
        let ranked = searchEntries.compactMap { entry -> (Row, Int)? in
            guard words.allSatisfy({ word in entry.terms.contains { $0.contains(word) } }) else { return nil }
            let score = entry.title == query ? 0 : entry.title.hasPrefix(query) ? 1 : entry.aliases.contains(query) ? 2 : entry.title.contains(query) ? 3 : 4
            return (entry.row, score)
        }.sorted { $0.1 == $1.1 ? $0.0.title.localizedStandardCompare($1.0.title) == .orderedAscending : $0.1 < $1.1 }.map(\.0)
        var destinations: Set<MatchDestination> = []
        return ranked.filter { destinations.insert(MatchDestination(screen: $0.screen, scope: $0.scope, focusID: $0.focusID)).inserted }
    }
    private struct MatchDestination: Hashable {
        let screen: Screen
        let scope: Scope
        let focusID: String
    }
    private static func normalized(_ text: String) -> String {
        let folded = text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
        return folded.unicodeScalars.map { scalar in
            if CharacterSet.alphanumerics.contains(scalar) { return String(scalar) }
            return scalar.value == 0x27 || scalar.value == 0x2019 ? "" : " "
        }.joined().split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
    /// The header over settings kept on every paired computer: their names while
    /// that stays short, "All computers" once there are more than two.
    static func computersScopeLabel(_ names: [String]) -> String {
        names.count > 2 ? "All computers" : scopeLabel(.computer, computer: names.formatted(.list(type: .and)))
    }
    static func scopeLabel(_ scope: Scope, computer: String? = nil) -> String {
        if scope == .phone { return "This device" }
        let name = computer?.trimmingCharacters(in: .whitespacesAndNewlines)
        return "On " + ((name?.isEmpty == false ? name : nil) ?? "your computer")
    }
}

struct SettingsSearchTarget: Identifiable, Hashable, Sendable {
    let rowID: String
    let hostID: String?
    var focusOverride: String? = nil
    var focusID: String { focusOverride ?? SettingsSearch.rows.first { $0.id == rowID }?.focusID ?? rowID }
    var destinationKey: SettingsSearch.DestinationKey? {
        guard let row = SettingsSearch.rows.first(where: { $0.id == rowID }) else { return nil }
        // Moving between fields preserves the form's owner and any unsaved text.
        return SettingsSearch.DestinationKey(screen: row.screen, hostID: hostID)
    }
    // Each selection owns its focus lifetime, including a repeated selection.
    let id = UUID()
}

private struct SettingsViewportKey: EnvironmentKey { static let defaultValue = CGRect.zero }
private struct SettingsFocusKey: EnvironmentKey { static let defaultValue: SettingsSearchTarget? = nil }
private struct SettingsFocusModelKey: EnvironmentKey { static let defaultValue: SettingsSearchFocusModel? = nil }
extension EnvironmentValues {
    var settingsSearchViewport: CGRect {
        get { self[SettingsViewportKey.self] }
        set { self[SettingsViewportKey.self] = newValue }
    }
    var settingsSearchFocusModel: SettingsSearchFocusModel? {
        get { self[SettingsFocusModelKey.self] }
        set { self[SettingsFocusModelKey.self] = newValue }
    }
    var settingsSearchTarget: SettingsSearchTarget? {
        get { self[SettingsFocusKey.self] }
        set { self[SettingsFocusKey.self] = newValue }
    }
}

/// The destination owns expiry, so cell recycling or a scroll correction cannot
/// cancel a row's fade and leave a permanent highlight.
@MainActor final class SettingsSearchFocusModel: ObservableObject {
    @Published private(set) var locatedID: UUID?
    @Published private(set) var highlightedID: UUID?
    private var expiry: Task<Void, Never>?
    private let waitForExpiry: @Sendable () async throws -> Void
    init(waitForExpiry: @escaping @Sendable () async throws -> Void = { try await Task.sleep(for: .seconds(3)) }) {
        self.waitForExpiry = waitForExpiry
    }
    func reveal(_ request: UUID, reduceMotion: Bool) {
        guard locatedID != request else { return }
        expiry?.cancel()
        locatedID = request; highlightedID = request
        expiry = Task { @MainActor [weak self, waitForExpiry] in
            do { try await waitForExpiry() } catch { return }
            guard let self, self.highlightedID == request else { return }
            if reduceMotion { self.highlightedID = nil }
            else { withAnimation(.easeOut(duration: 0.2)) { self.highlightedID = nil } }
        }
    }
    func cancel() { expiry?.cancel(); expiry = nil; highlightedID = nil }
    deinit { expiry?.cancel() }
}

/// The existing accessibility ID also becomes a stable scroll/focus anchor.
private struct SettingsRowFocus: ViewModifier {
    let id: String
    @Environment(\.settingsSearchTarget) private var target
    @Environment(\.settingsSearchFocusModel) private var focus
    @Environment(\.settingsSearchViewport) private var viewport
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var visible = false
    private struct Request: Equatable { let id: UUID?; let visible: Bool }
    func body(content: Content) -> some View {
        content.id(id)
            .overlay {
                if let target, let focus, target.focusID == id, visible {
                    SettingsSearchPulse(focus: focus, requestID: target.id, rowID: id)
                }
            }
            .onGeometryChange(for: Bool.self) { geometry in
                guard target?.focusID == id, !viewport.isEmpty else { return false }
                let frame = geometry.frame(in: .global)
                return viewport.contains(CGPoint(x: frame.midX, y: frame.midY))
            } action: { visible = $0 }
            .task(id: Request(id: target?.id, visible: visible)) {
                guard let target, target.focusID == id, visible else { return }
                focus?.reveal(target.id, reduceMotion: reduceMotion)
            }
    }
}
private struct SettingsSearchPulse: View {
    @ObservedObject var focus: SettingsSearchFocusModel
    let requestID: UUID
    let rowID: String
    var body: some View {
        if focus.highlightedID == requestID {
            Rectangle().fill(Color.accentColor.opacity(0.16))
                .allowsHitTesting(false)
                .accessibilityElement().accessibilityLabel("Search match")
                .accessibilityIdentifier("settings-search-highlight:" + rowID)
        }
    }
}
extension View {
    func settingsRow(_ id: String) -> some View { modifier(SettingsRowFocus(id: id)) }
}

struct SettingsScopeHeader: View {
    let title: String
    var scope: SettingsSearch.Scope = .phone
    var computer: String? = nil
    var body: some View {
        Text(scope == .phone ? title : title + " · " + SettingsSearch.scopeLabel(scope, computer: computer))
    }
}

/// Geometry may describe the destination before its push transition has ended.
/// Start reveal/expiry only after UIKit has presented its final viewport, as the
/// conversation reading-anchor owner does with ConversationPresentationReady.
private struct SettingsPresentationReady: UIViewControllerRepresentable {
    let onReady: () -> Void
    func makeUIViewController(context: Context) -> Controller { Controller(onReady: onReady) }
    func updateUIViewController(_ controller: Controller, context: Context) { controller.onReady = onReady }
    final class Controller: UIViewController {
        var onReady: () -> Void
        init(onReady: @escaping () -> Void) { self.onReady = onReady; super.init(nibName: nil, bundle: nil) }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func loadView() { view = UIView(); view.isUserInteractionEnabled = false }
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            if let coordinator = transitionCoordinator, coordinator.isAnimated,
               coordinator.animate(alongsideTransition: nil, completion: { [weak self] context in
                   guard !context.isCancelled else { return }
                   self?.onReady()
               }) { return }
            onReady()
        }
    }
}

/// Used in the existing shell's detail column on wide devices, or pushed on iPhone.
struct SettingsSearchDestination: View {
    @ObservedObject var library: ConnectionLibrary
    let target: SettingsSearchTarget
    @StateObject private var focus = SettingsSearchFocusModel()
    @State private var unavailable = false
    @State private var viewport = CGRect.zero
    @State private var presented = false
    private struct RevealRequest: Equatable { let id: UUID; let presented: Bool }
    @Environment(\.wonderTheme) private var theme
    private var row: SettingsSearch.Row? { SettingsSearch.rows.first { $0.id == target.rowID } }
    private var computer: ConnectionModel? {
        library.paired.first { $0.credential.hostInstallationId == target.hostID }.map { library.model(for: $0) }
    }
    private var focusedTarget: SettingsSearchTarget {
        var focused = target
        if target.rowID == "connection-details", let kind = computer?.connection?.routes.first?.kind {
            focused.focusOverride = "connection-route:" + kind.rawValue
        }
        return focused
    }
    var body: some View {
        ScrollViewReader { proxy in
            destination
                .id(target.destinationKey)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { viewport = $0 }
                .environment(\.settingsSearchViewport, viewport)
                .environment(\.settingsSearchTarget, presented ? focusedTarget : nil)
                .background(SettingsPresentationReady { presented = true })
                .environment(\.settingsSearchFocusModel, focus)
                .onChange(of: focus.locatedID) { _, id in if id == target.id { unavailable = false } }
                .onDisappear { presented = false; focus.cancel() }
                .safeAreaInset(edge: .bottom) {
                    if unavailable {
                        Text(row?.scope == .computer ? "This setting isn’t available on this computer. Check its connection and supported settings." : "This setting isn’t available in the current configuration.")
                            .font(.callout).foregroundStyle(.secondary).padding()
                            .frame(maxWidth: .infinity).background(theme.page)
                            .accessibilityIdentifier("settings-search-unavailable")
                    }
                }
                .task(id: RevealRequest(id: target.id, presented: presented)) {
                    guard presented else { return }
                    unavailable = false
                    // Rows whose values arrive with the destination's normal read
                    // may not exist on its first layout. Retry only local scrolling.
                    for delay in [150, 350, 700, 1_400, 2_000] {
                        do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
                        guard !Task.isCancelled else { return }
                        let anchor = SettingsSearch.rows.first { $0.id == focusedTarget.focusID }?.scrollAnchor ?? row?.scrollAnchor ?? focusedTarget.focusID
                        proxy.scrollTo(anchor, anchor: .top)
                        do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                        proxy.scrollTo(focusedTarget.focusID, anchor: .center)
                        if focus.locatedID == target.id { return }
                    }
                    unavailable = focus.locatedID != target.id
                }
        }
    }
    @ViewBuilder private var destination: some View {
        if let row {
            switch row.screen {
            case .settings: ConnectionsView(library: library, searchEnabled: false)
            case .theme: ThemePickerView()
            case .font: FontPickerView()
            case .pills: PillsSettingsView()
            case .voice: VoiceSettingsView(library: library, settingsHost: target.hostID)
            case .notifications: SettingsNotificationsPage(library: library)
            case .chats: SettingsChatsPage()
            case .appearance: SettingsAppearancePage()
            case .helpAbout: SettingsHelpAboutPage()
            case .providers:
                AgentsComputerPage(library: library, title: "Providers", initialHost: target.hostID) { model in AgentsProvidersList(model: model, library: library) }
            case .keepWorking:
                AgentsComputerPage(library: library, title: "Keep working", initialHost: target.hostID) { model in AgentsKeepWorkingList(model: model, projects: model.projects) }
            case .newChats:
                AgentsComputerPage(library: library, title: "New chats", initialHost: target.hostID) { model in AgentsNewChatsPage(model: model) }
            case .archive:
                AgentsComputerPage(library: library, title: "Archive", initialHost: target.hostID) { model in ArchivedThreadsView(model: model, library: model.projects) }
            case .defaultModel(let family):
                // T3 keeps the default and hidden models on the provider's own page.
                if let computer { SettingsProviderDestination(model: computer, projects: computer.projects, family: family, library: library) }
            case .computer:
                if let computer { ConnectionDetail(model: computer, library: library) }
            case .provider(let family):
                if let computer { SettingsProviderDestination(model: computer, projects: computer.projects, family: family, library: library) }
            case .routes:
                if let computer { ConnectionRoutesDetail(model: computer) }
            }
        }
    }
}

/// A provider's page from a search result: T3's page on a computer that
/// serves T3 (once T3 says which agents it has), the route page otherwise.
private struct SettingsProviderDestination: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var projects: ProjectLibrary
    let family: AgentFamily
    let library: ConnectionLibrary

    var body: some View {
        if model.t3Active {
            if let provider = projects.t3Providers?.settingsProvider(family) {
                T3ProviderPage(model: model, instanceId: provider.instanceId, library: library)
            } else if projects.t3Providers != nil || projects.t3ProvidersUnreadable {
                WonderForm {
                    Text(projects.t3Providers == nil ? "\(model.macName) didn’t say which agents it has." : "\(model.macName) doesn’t list \(family.title).")
                        .foregroundStyle(.secondary).accessibilityIdentifier("provider-gone")
                }
                .settingsNavigationTitle(family.title).navigationBarTitleDisplayMode(.inline)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).accessibilityLabel("Loading providers")
            }
        } else {
            ProviderSettingsView(model: model, family: family, library: library)
        }
    }
}

// Native List identities match the catalog even before an offscreen cell exists.
extension WonderThemeSpec { var settingsSearchID: String { "theme-option:" + id } }
extension MessageFont { var settingsSearchID: String { "message-font:" + rawValue } }
extension CodeFont { var settingsSearchID: String { "code-font:" + rawValue } }
extension ComposerPill { var settingsSearchID: String { "pills-row:" + rawValue } }
extension AgentFamily {
    var settingsProviderID: String { "settings-provider:" + rawValue }
}

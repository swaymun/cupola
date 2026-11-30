// Diagnostics and tests only. The app compiles this file itself (it does not
// link WonderT3Fixtures) and only under WONDER_DIAGNOSTICS, so Release has no
// scripted pipe: scripts/check-ios-profiles.py rejects its names there.
#if SWIFT_PACKAGE || WONDER_DIAGNOSTICS
import Foundation
import WonderPairing

/// What a `T3ScriptedServer` answers: T3's shell plus per-tag replies and
/// stream items. Shared fixture state for Diagnostics scenarios and tests;
/// area units add their own replies and streams (`reply`, `stream`) on top of
/// the shared ingredients instead of defining new shells.
///
/// The values are T3's generated contract types (T3Contracts), shaped after the
/// recorded fixtures in clients/t3/schema/fixtures/recorded (schemaVersion,
/// ID scheme, timestamps in 2030), so a contract regeneration that changes them
/// fails to compile here instead of drifting.
public struct T3FixtureRecipe: Sendable {
    public enum Ingredient: String, CaseIterable, Sendable {
        /// Two Projects.
        case projects
        /// Three finished chats across the Projects.
        case chats
        /// A chat whose turn is running, with a streamed reply so far.
        case runningTurn = "running-turn"
        /// A chat waiting on a blocking command approval.
        case approval
        /// A chat waiting on the owner's answers to two questions (one
        /// single-choice, one multiple-choice).
        case question
        /// A chat with a long history (1,200 items).
        case longHistory = "long-history"
        /// A chat whose turn is running with two of the owner's messages
        /// queued behind it (`queuedTexts`, in that order).
        case queue
        /// A forked chat whose turn holds each line that is not work: a
        /// notice, the fork, a chat it started, a secret and a link request,
        /// and answered questions (T3NoticesRecipe). Named explicitly; `all`
        /// is the shared set above.
        case notices
        /// The agents for a new chat (`subscribeServerConfig`): Claude and
        /// Codex ready, an ACP agent ready, Cursor signed out, OpenCode not
        /// installed and Kiro turned off (`T3FixtureRecipe.providers`).
        /// Named explicitly; `all` is the shared set above.
        case providers
        /// A chat working on a feature branch (T3WorkspaceRecipe): two pull
        /// requests T3 linked to it, Git's status of its folder
        /// (`vcs.refreshStatus`), and two agent tasks, one still running in a
        /// thread of its own. Named explicitly; `all` is the shared set above.
        case workspace
        /// A chat whose agent published a page with T3's html_render
        /// (T3PageRecipe), and `assets.createUrl` minting its URL; the bytes
        /// come over the sealed http.request (`T3FixtureRecipe.pageAnswer`).
        /// Named explicitly; `all` is the shared set above.
        case pages
        /// The ACP registry (`T3AcpRegistryRecipe`): four agents to find, one
        /// of them (Gemini CLI) already installed as the `providers`
        /// ingredient's ACP agent, one that fails to install on this computer.
        /// Serves the `providers` agents too, with T3's settings, so install
        /// and remove change New chat's agents. Named explicitly; `all` is the
        /// shared set above.
        case acpRegistry = "acp-registry"
        /// Two finished Project chats at the addresses the route-era fixtures
        /// used (`IDs.fixtureParent`, `IDs.fixtureFork`), so a scenario that opens it reaches the
        /// tools beside a chat (computer, terminal, voice, simulators) on T3.
        /// Named explicitly; `all` is the shared set above.
        case fixtureParent = "fixture-parent"
        /// With `fixture-parent`: the parent chat starts with the owner's
        /// desktop paste and a reply with a Swift code block
        /// (`pastedCodeQuestion`, `pastedCodeReply`), as the route-era
        /// `project-actions` fixture showed, so font and theme captures have
        /// code to render. Named explicitly; `all` is the shared set above.
        case pastedCode = "pasted-code"
        /// The composer's helpers (T3ComposerRecipe): the `providers` agents
        /// with Claude's `/` commands and skills for the Cupola folder,
        /// `projects.searchEntries` over a small file tree, and
        /// `assets.persistChatAttachments` taking images. Named explicitly;
        /// `all` is the shared set above.
        case composer
        /// The `workspace` chat's folder as T3 lists, searches and reads it
        /// (`T3FilesRecipe`): folders, hidden files, text, a picture and a
        /// binary file T3 refuses. With `fixture-parent`, that chat works in it
        /// too. Named explicitly; `all` is the shared set above.
        case files
        /// A chat whose two finished turns changed files (T3DiffsRecipe):
        /// T3's checkpoints, each turn's and the whole chat's diff
        /// (`orchestration.getTurnDiff`, `getFullThreadDiff`), and the review
        /// of its branch (`review.*`): uncommitted work with one file whose
        /// patch T3 left out, the branch against main, and three commits.
        /// Named explicitly; `all` is the shared set above.
        case diffs
        /// 320 more finished chats in the Notes Project (`IDs.manyChat`), each
        /// newer than every other ingredient's chat, so Notes is the newest
        /// Project and its list is longer than a page (Show more). Named
        /// explicitly; `all` is the shared set above.
        case manyChats = "many-chats"
        /// What T3's thread list puts away (`T3FixtureRecipe.shelfThreads`):
        /// twelve settled chats across the Projects (one on Codex), an agent
        /// task's own thread and a side chat under the first finished chat
        /// (never listed), and two archived chats (`orchestration.getArchivedShellSnapshot`).
        /// Named explicitly; `all` is the shared set above.
        case shelves
        /// T3's older settled threads (`T3FixtureRecipe.manySettledThreads`):
        /// 120 more settled chats across the Projects, settled before every
        /// `shelves` one, so a list subscribed with `omitOlderSettled` holds
        /// the 25 newest and pages the rest (`orchestration.getOlderSettledThreads`),
        /// and one finished chat snoozed for two hours from when the recipe is
        /// made (the Snoozed shelf). Named explicitly; `all` is the shared set above.
        case manySettled = "many-settled"
        /// Three scheduled tasks (`T3FixtureRecipe.scheduledTaskSeed`): one
        /// that continues a Cupola chat every day at 9:00, one in Notes that
        /// starts a chat every 2 hours and whose last run failed, and a paused
        /// webhook task. Without it the server keeps none; it answers
        /// `scheduledTasks.*` either way. Named explicitly; `all` is the
        /// shared set above.
        case scheduledTasks = "scheduled-tasks"
        /// With `workspace`: a second chat whose agent only left a dev server
        /// running, which it does not wait for (T3 reads it as Running, not
        /// Waiting, `IDs.previewThread`). Named explicitly; `all` is the
        /// shared set above.
        case backgroundWork = "background-work"
        /// With `fixture-parent`: that chat's agent has two tasks still
        /// running, Scout and Builder (`IDs.fixtureAgentTasks`), so its agent
        /// task pill reads "2 agent tasks running". Named explicitly; `all`
        /// is the shared set above.
        case agentTasks = "agent-tasks"

        /// What `all` and the default recipe serve.
        public static let shared: [Ingredient] = [.projects, .chats, .runningTurn, .approval, .question, .longHistory, .queue]
    }

    /// Stable IDs scenarios and tests assert on.
    public enum IDs {
        public static let cupolaProject = "project:fixture:cupola"
        public static let notesProject = "project:fixture:notes"
        public static let finishedChats = ["thread:fixture:chat-1", "thread:fixture:chat-2", "thread:fixture:chat-3"]
        public static let runningThread = "thread:fixture:running"
        public static let approvalThread = "thread:fixture:approval"
        public static let longHistoryThread = "thread:fixture:long-history"
        public static let approvalRequest = "runtime-request:fixture:approval"
        public static let questionThread = "thread:fixture:question"
        public static let questionRequest = "runtime-request:fixture:question"
        public static let noticesThread = "thread:fixture:notices"
        public static let queueThread = "thread:fixture:queue"
        public static let workspaceThread = "thread:fixture:workspace"
        public static let pageThread = "thread:fixture:page"
        /// The html_render item and the attachment it published.
        public static let pageItem = "item:thread:fixture:page:render"
        public static let pageAttachment = "attachment:fixture:weekend-report"
        public static let fixtureParent = "fixture-parent-conversation"
        public static let fixtureFork = "fixture-fork-conversation"
        /// The `diffs` chat.
        public static let diffsThread = "thread:fixture:diffs"
        /// The workspace chat's running agent task's own thread.
        public static let workspaceTaskThread = "thread:fixture:workspace:task"
        /// The `agent-tasks` chat's two running tasks, as (task, title).
        public static let fixtureAgentTasks = [("subagent:fixture:parent:scout", "Scout"), ("subagent:fixture:parent:builder", "Builder")]
        /// Its agent tasks: running (with `workspaceTaskThread`) and finished (no thread).
        public static let workspaceTasks = ["subagent:fixture:workspace:tests", "subagent:fixture:workspace:audit"]
        /// Its background work: a dev server (with `workspaceCommandItem`) and a monitor.
        public static let workspaceBackground = ["bfixturedev", "bfixturelog"]
        public static let workspaceCommandItem = "item:thread:fixture:workspace:dev-server"
        public static let workspaceProviderThread = "provider-thread:fixture:workspace"
        /// The `background-work` chat, its provider thread, its dev server's task and command item.
        public static let previewThread = "thread:fixture:preview"
        public static let previewProviderThread = "provider-thread:fixture:preview"
        public static let previewServerTask = "bfixturepreview"
        public static let previewServerItem = "item:thread:fixture:preview:dev-server"
        /// The `many-chats` chats, 1 (the newest) to `manyChatsCount`.
        public static func manyChat(_ number: Int) -> String { String(format: "thread:fixture:many-%03d", number) }
        /// The `shelves` settled chats, 1 (settled last) to `settledCount`.
        public static func settledChat(_ number: Int) -> String { String(format: "thread:fixture:settled-%02d", number) }
        public static let settledCount = 12
        /// The `many-settled` chats, 1 (settled last) to `manySettledCount`, and its snoozed chat.
        public static func olderSettledChat(_ number: Int) -> String { String(format: "thread:fixture:older-settled-%03d", number) }
        public static let manySettledCount = 120
        public static let snoozedThread = "thread:fixture:snoozed"
        /// The `shelves` threads T3 never lists: an agent task's and a side chat.
        public static let childThread = "thread:fixture:child-task"
        public static let sideChatThread = "thread:fixture:side-chat"
        public static let archivedChats = ["thread:fixture:archived-1", "thread:fixture:archived-2"]
        /// The queue chat's queued runs, in delivery order.
        public static let queuedRuns = ["run:thread:fixture:queue:q1", "run:thread:fixture:queue:q2"]
        /// The `scheduled-tasks` tasks: daily into a chat, every 2 hours into new chats, a webhook.
        public static let scheduledTasks = ["scheduled-task:fixture:morning", "scheduled-task:fixture:deploys", "scheduled-task:fixture:push"]
    }

    /// The `pasted-code` turn of the parent chat: a paste from the desktop
    /// (already unwrapped, as the host projects it) and a reply with code.
    public static let pastedCodeQuestion = "Please continue\n\n```\nContinue the project at:\n/p/app\n```"
    public static let pastedCodeReply = "Continuing the project at /p/app.\n\n```swift\nstruct Trip { let days: Int }\nlet trip = Trip(days: 2) // short\nprint(\"Days: \\(trip.days)\", 42, true)\n```"

    /// The queue chat's waiting messages, in delivery order.
    public static let queuedTexts = ["Then add a test for the empty state.", "Also update the changelog."]

    public static let longHistoryItems = 1_200
    public static let manyChatsCount = 320

    public var ingredients: [Ingredient]
    public var shell: T3ShellSnapshot
    /// Unary replies by request tag, each an encoded JSON value.
    public var replies: [String: Data] = [:]
    /// Stream items by request tag, sent as one chunk when the stream opens.
    /// `orchestration.subscribeShell` is always served from `shell`.
    public var streams: [String: [Data]] = [:]
    /// The ACP registry the server searches (the `acp-registry` ingredient); nil serves none.
    public var acpRegistry: [T3AcpRegistry.Agent]?
    /// T3's provider instances (`settings.providerInstances`) for the `acp-registry` ingredient.
    public var providerInstances: [String: T3JSON] = [:]
    /// T3's agent settings (New chats and Keep working keys), sent in every
    /// config snapshot and `settingsUpdated` as T3 sends its whole settings.
    /// T3's defaults, except that this computer resumes after usage limits.
    public var serverSettings: [String: T3JSON] = T3FixtureRecipe.agentSettings
    /// `managedPolicy` in the config snapshot; nil when nothing is managed.
    public var managedPolicy: T3JSON?
    /// The scheduled tasks T3 keeps (the `scheduled-tasks` ingredient), and
    /// the computer's time zone for their fixed times.
    public var scheduledTasks: [T3ScheduledTasks.Task] = []
    public var scheduledTaskTimeZone: String? = "UTC"
    /// T3 refuses these `scheduledTasks.*` calls with the message, every time
    /// (by request tag); the first `subscribe`s named here fail and a later one lists.
    public var scheduledTaskRefusals: [String: String] = [:]
    public var scheduledTaskListFailures = 0
    /// T3 refuses the first `thread.delete` with this message, then deletes
    /// (route-era `-diagnostics-delete-fail-once`); nil deletes every time.
    public var deleteRefusalOnce: String?
    /// How long the computer takes to download and check an agent.
    public var acpPrepareDelay: Duration = .milliseconds(900)
    /// The providers T3 lists in place of the `providers` ingredient's
    /// (`T3ProviderStates` for the route-era fixtures); setting it serves
    /// `subscribeServerConfig` with them.
    public var providerList: [T3ServerProvider]? {
        didSet {
            if let providerList { streams[T3ProviderConfigEvent.tag] = [Self.providerSnapshot(providerList, settings: serverSettings)] }
        }
    }

    public init(_ ingredients: [Ingredient] = Ingredient.shared) {
        self.ingredients = ingredients
        var projects: [T3ProjectShell] = []
        var threads: [T3ThreadShell] = []
        let set = Set(ingredients)
        // Chats need a Project to live in.
        if !set.isDisjoint(with: [.projects, .chats, .runningTurn, .approval, .question, .longHistory, .notices, .queue, .workspace, .backgroundWork, .pages, .fixtureParent, .composer, .diffs, .manyChats, .shelves, .manySettled]) {
            projects = [Self.project(IDs.cupolaProject, "Cupola", "/Users/fixture/Code/cupola", minute: 0),
                        Self.project(IDs.notesProject, "Notes", "/Users/fixture/Code/notes", minute: 1)]
        }
        if set.contains(.chats) || set.contains(.composer) {
            threads += [
                Self.thread(IDs.finishedChats[0], IDs.cupolaProject, "Tidy the settings screen", minute: 10,
                            reply: "Settings now group appearance and notifications."),
                Self.thread(IDs.finishedChats[1], IDs.cupolaProject, "Why does the build warn?", minute: 12,
                            reply: "The warning comes from an unused import; it is removed."),
                Self.thread(IDs.finishedChats[2], IDs.notesProject, "Summarize this week's notes", minute: 14,
                            reply: "Three themes: travel plans, the garden, and a reading list."),
            ]
        }
        if set.contains(.fixtureParent) {
            // Pinned, on Codex and named as the route-era fixture's chat was.
            var parent = Self.thread(IDs.fixtureParent, IDs.cupolaProject, "Read status fixture", minute: 16,
                                     reply: "The crash came from a missing token check; it is fixed.")
            parent.modelSelection = T3ModelSelection(instanceId: .string("codex"), model: .string("gpt-6-astra"))
            parent.providerInstanceId = "codex"
            parent.providerInstanceHistory = ["codex"]
            parent.pinnedAt = Self.time(minute: 16)
            // With `diffs`, the chat the route-era fixtures open is the diffs chat too (previews open it at launch).
            // With `files`, the chat works in the folder T3 lists, searches and reads.
            if set.contains(.files) { parent.worktreePath = T3FilesRecipe.folder }
            if set.contains(.agentTasks) {
                parent.pendingBackgroundTasks = IDs.fixtureAgentTasks.map {
                    .subagent(T3PendingBackgroundTaskSubagent(description: $0.1, kind: "subagent",
                                                              providerInstanceId: "codex", taskId: $0.0))
                }
            }
            if set.contains(.diffs) { T3DiffsRecipe.carry(&parent) }
            else if set.contains(.pastedCode) { parent.itemCount = 6; parent.visibleItemCount = 6 }
            threads.append(parent)
            threads.append(Self.thread(IDs.fixtureFork, IDs.cupolaProject, "Forked fixture", minute: 17,
                                       reply: "The fork keeps the parent's history."))
        }
        if set.contains(.runningTurn) {
            var running = Self.thread(IDs.runningThread, IDs.cupolaProject, "Add a dark mode toggle", minute: 20,
                                      reply: "Reading the theme files first…")
            running.status = .running
            running.activeRunId = "run:fixture:running:1"
            running.latestRunId = running.activeRunId
            running.activityRunStatus = .running
            running.activityRunStartedAt = Self.time(minute: 20)
            running.latestRunStartedAt = running.activityRunStartedAt
            running.latestRunCompletedAt = nil
            threads.append(running)
        }
        if set.contains(.approval) {
            var waiting = Self.thread(IDs.approvalThread, IDs.notesProject, "Clean up old drafts", minute: 22,
                                      reply: "I want to delete 4 files in drafts/.")
            waiting.status = .waiting
            waiting.activeRunId = "run:fixture:approval:1"
            waiting.latestRunId = waiting.activeRunId
            waiting.activityRunStatus = .waiting
            waiting.latestRunCompletedAt = nil
            waiting.pendingRuntimeRequest = T3PendingRuntimeRequestSummary(
                blocking: true, createdAt: Self.time(minute: 22), id: IDs.approvalRequest, kind: .command)
            threads.append(waiting)
        }
        if set.contains(.question) {
            var waiting = Self.thread(IDs.questionThread, IDs.cupolaProject, "Plan the release notes", minute: 24,
                                      reply: "Two questions before I write them.")
            waiting.status = .waiting
            waiting.activeRunId = "run:fixture:question:1"
            waiting.latestRunId = waiting.activeRunId
            waiting.activityRunStatus = .waiting
            waiting.latestRunCompletedAt = nil
            waiting.pendingRuntimeRequest = T3PendingRuntimeRequestSummary(
                blocking: true, createdAt: Self.time(minute: 24), id: IDs.questionRequest, kind: .userInput)
            threads.append(waiting)
        }
        if set.contains(.notices) {
            threads.append(Self.noticesThread())
        }
        if set.contains(.scheduledTasks) { scheduledTasks = Self.scheduledTaskSeed }
        if set.contains(.queue) {
            var running = Self.thread(IDs.queueThread, IDs.cupolaProject, "Write the onboarding copy", minute: 26,
                                      reply: "Drafting the three welcome screens…")
            running.status = .running
            running.activeRunId = "run:\(IDs.queueThread):1"
            running.latestRunId = running.activeRunId
            running.activityRunStatus = .running
            running.activityRunStartedAt = Self.time(minute: 26)
            running.latestRunStartedAt = running.activityRunStartedAt
            running.latestRunCompletedAt = nil
            threads.append(running)
        }
        if set.contains(.workspace) {
            threads += Self.workspaceThreads()
        }
        if set.contains(.backgroundWork) {
            threads.append(Self.previewThread())
        }
        if set.contains(.diffs) {
            threads.append(T3DiffsRecipe.thread())
        }
        if set.contains(.pages) {
            var page = Self.thread(IDs.pageThread, IDs.cupolaProject, "Report on the weekend walk", minute: 16,
                                   reply: "The report is above: 12 km, three parks, and a rain plan.")
            page.itemCount = 5
            page.visibleItemCount = 5
            threads.append(page)
        }
        if set.contains(.longHistory) {
            var long = Self.thread(IDs.longHistoryThread, IDs.cupolaProject, "Port the release scripts", minute: 5,
                                   reply: "All twelve scripts are ported; the last one needed a new flag.")
            long.itemCount = Self.longHistoryItems
            long.visibleItemCount = Self.longHistoryItems
            threads.append(long)
        }
        if set.contains(.manyChats) {
            // One a minute, the first the newest, all after the other ingredients' chats.
            threads += (1...Self.manyChatsCount).map { number in
                Self.thread(IDs.manyChat(number), IDs.notesProject, String(format: "Trip note %03d", number), minute: 500 - number,
                            reply: "Filed under the week it was written.")
            }
        }
        if set.contains(.shelves) { threads += Self.shelfThreads() }
        if set.contains(.manySettled) { threads += Self.manySettledThreads() }
        shell = T3ShellSnapshot(archivedThreads: set.contains(.shelves) ? Self.archivedThreads() : [], projects: projects,
                                schemaVersion: 2, snapshotSequence: 40, threads: threads)
        if set.contains(.providers) {
            streams[T3ProviderConfigEvent.tag] = [Self.providerSnapshot(Self.providers(), settings: serverSettings)]
        }
        if set.contains(.composer) {
            streams[T3ProviderConfigEvent.tag] = [Self.providerSnapshot(T3ComposerRecipe.providers())]
        }
        if set.contains(.acpRegistry) {
            acpRegistry = T3AcpRegistryRecipe.agents
            providerInstances = T3AcpRegistryRecipe.instances
            streams[T3ProviderConfigEvent.tag] = [Self.providerSnapshot(Self.providers(), instances: providerInstances, settings: serverSettings)]
        }
        if set.contains(.workspace) {
            replies[T3Workspace.statusTag] = Data(Self.workspaceStatus.utf8)
        }
        if set.contains(.pages) {
            replies[T3PageAsset.mintTag] = Data(#"{"relativeUrl":"\#(Self.pageRelativeUrl)","expiresAt":1893456000000}"#.utf8)
        }
    }

    // MARK: Providers

    /// The `providers` ingredient's agents, in T3's order. `cursorSignedIn`
    /// is the same list after the owner signed in to Cursor on the computer.
    /// T3 can sign Claude, Codex and Cursor in and out, and install OpenCode
    /// (`setup`); Claude's and Codex's default models describe their effort and
    /// speed choices as T3's drivers do (`optionDescriptors`).
    public static func providers(cursorSignedIn: Bool = false) -> [T3ServerProvider] {
        func model(_ slug: String, _ name: String, isDefault: Bool = false,
                   options: [T3ProviderOptionDescriptor]? = nil) -> T3ServerProviderModel {
            T3ServerProviderModel(capabilities: options.map { T3ModelCapabilities(optionDescriptors: $0) },
                                  isCustom: false, isDefault: isDefault ? true : nil, name: name, slug: slug)
        }
        // T3's drivers label each level; the composer shows these labels as they are.
        let levelLabels = ["low": "Low", "medium": "Medium", "high": "High", "max": "Max"]
        func effort(_ id: String, _ levels: [String], current: String) -> T3ProviderOptionDescriptor {
            .select(T3SelectProviderOptionDescriptor(currentValue: current, id: id, label: "Reasoning", options: levels.map {
                T3ProviderOptionChoice(id: $0, label: levelLabels[$0] ?? $0)
            }, type: "select"))
        }
        let fast = T3ProviderOptionDescriptor.boolean(T3BooleanProviderOptionDescriptor(currentValue: false, id: "fastMode", label: "Fast mode", type: "boolean"))
        let tiers = T3ProviderOptionDescriptor.select(T3SelectProviderOptionDescriptor(currentValue: "default", id: "serviceTier", label: "Speed", options: [
            T3ProviderOptionChoice(id: "default", label: "Standard"), T3ProviderOptionChoice(id: "flex", label: "Flex")], type: "select"))
        // An ACP agent's own session mode, as T3 Code v0.1.13 describes it (`provider-acp` sessionConfig.ts):
        // not an effort or a speed, so the composer offers neither for it.
        let sessionMode = T3ProviderOptionDescriptor.select(T3SelectProviderOptionDescriptor(
            currentValue: "default", description: "Session mode advertised by the ACP agent.", id: "_t3/session-mode", label: "Mode",
            options: [T3ProviderOptionChoice(id: "default", label: "Default"), T3ProviderOptionChoice(id: "autoEdit", label: "Auto Edit"),
                      T3ProviderOptionChoice(id: "yolo", label: "YOLO")], role: .mode, type: "select"))
        func provider(_ instance: String, driver: String, name: String? = nil, status: T3ServerProviderState = .ready,
                      auth: T3ServerProviderAuthStatus = .authenticated, enabled: Bool = true, installed: Bool = true,
                      message: String? = nil, accent: String? = nil, modes: [T3RuntimeMode]? = nil, email: String? = nil,
                      version: String? = nil, setup: T3ServerProviderSetup? = nil,
                      usage: T3ServerProviderUsageLimits? = nil, models: [T3ServerProviderModel]) -> T3ServerProvider {
            T3ServerProvider(accentColor: accent, auth: T3ServerProviderAuth(canLogout: setup?.canAuthenticate, email: email, status: auth),
                             checkedAt: time(minute: 2), displayName: name, driver: driver, enabled: enabled, installed: installed,
                             instanceId: instance, message: message, models: models, setup: setup, status: status,
                             supportedRuntimeModes: modes, usageLimits: usage, version: version)
        }
        let signsIn = T3ServerProviderSetup(canAuthenticate: true, canInstall: false)
        return [
            provider("claudeAgent", driver: "claudeAgent", email: "owner@example.com", version: "2.4.1", setup: signsIn, usage: usageLimits([ // provider identity: T3 fixture
                ("five_hour", .session, "Session", 14, 300), ("seven_day", .weekly, "Weekly", 8, 10_080),
                ("seven_day_fable", .weekly, "Weekly · Fable", 22, 10_080)]), models: [
                model("claude-opus-5-5", "Claude Opus 5.5", isDefault: true, options: [effort("effort", ["low", "medium", "high", "max"], current: "high"), fast]),
                model("claude-sonnet-5-5", "Claude Sonnet 5.5", options: [effort("effort", ["low", "medium", "high"], current: "medium")]),
                model("claude-haiku-5-5", "Claude Haiku 5.5")]),
            provider("codex", driver: "codex", email: "owner@example.org", version: "0.98.0", setup: signsIn, usage: usageLimits([ // provider identity: T3 fixture
                ("primary", .session, "Session", 27, 300), ("secondary", .weekly, "Weekly", 41, 10_080)]), models: [
                model("gpt-6-astra", "GPT-6 Astra", isDefault: true, options: [effort("reasoningEffort", ["low", "medium", "high"], current: "medium"), tiers]),
                model("gpt-6-luna", "GPT-6 Luna")]),
            provider("acp_gemini", driver: "acpRegistry", name: "Gemini CLI", accent: "#4285f4", // provider identity: T3 fixture
                     modes: [.approvalRequired, .fullAccess],
                     models: [model("default", "Default", isDefault: true), model("gemini-3-pro", "Gemini 3 Pro", options: [sessionMode])]),
            cursorSignedIn
                ? provider("cursor", driver: "cursor", email: "owner@example.net", setup: signsIn, models: [model("auto", "Auto", isDefault: true), model("composer-2", "Composer 2")]) // provider identity: T3 fixture
                : provider("cursor", driver: "cursor", status: .error, auth: .unauthenticated, setup: signsIn, models: []), // provider identity: T3 fixture
            provider("opencode", driver: "opencode", status: .error, installed: false, // provider identity: T3 fixture
                     message: "OpenCode CLI (`opencode`) is not installed or not on PATH.",
                     setup: T3ServerProviderSetup(canAuthenticate: false, canInstall: true), models: []),
            provider("kiro", driver: "kiro", status: .disabled, enabled: false, models: []), // provider identity: T3 fixture
            // Installed on the computer, and off as T3 ships it.
            provider("antigravity", driver: "antigravity", status: .disabled, enabled: false, version: "1.2.0", models: []), // provider identity: T3 fixture
        ]
    }

    /// OpenCode after T3 installed it (`provider.install.*`).
    public static let installedOpenCode = T3ServerProvider( // provider identity: T3 fixture
        auth: T3ServerProviderAuth(status: .unknownValue), checkedAt: time(minute: 3), driver: "opencode", enabled: true, installed: true,
        instanceId: "opencode", models: [T3ServerProviderModel(isCustom: false, isDefault: true, name: "Big Pickle", slug: "big-pickle")],
        setup: T3ServerProviderSetup(canAuthenticate: false, canInstall: true), status: .ready, version: "1.4.0")

    /// T3's account limits for a provider (`ServerProviderUsageLimits`). As
    /// the other usage fixtures do, a session resets two hours from now and a
    /// longer window three days from now, so the page shows a live countdown
    /// and pace.
    public static func usageLimits(_ windows: [(id: String, kind: T3ServerProviderUsageWindowKind, label: String, used: Double, minutes: Int)])
        -> T3ServerProviderUsageLimits {
        T3ServerProviderUsageLimits(checkedAt: time(minute: 2), windows: windows.map {
            T3ServerProviderUsageWindow(id: $0.id, kind: $0.kind, label: $0.label, resetsAt: usageReset(minutes: $0.minutes),
                                        usedPercent: .double($0.used), windowDurationMins: $0.minutes)
        })
    }

    static func usageReset(minutes: Int, now: Date = Date()) -> String {
        ISO8601DateFormatter().string(from: now.addingTimeInterval(minutes <= 300 ? 2 * 3_600 : 3 * 86_400))
    }

    /// The first `subscribeServerConfig` item: the config's providers (the
    /// other config fields are T3's own and the picker does not read them).
    public static func providerSnapshot(_ providers: [T3ServerProvider], settings: [String: T3JSON] = [:], policy: T3JSON? = nil) -> Data {
        // T3 Code v0.1.12 sends its feature flags in every config (`ServerConfig.featureFlags`).
        // T3 Code v0.1.11 says what its server can do (`ExecutionEnvironmentDescriptor.capabilities`).
        var config: [String: Any] = ["providers": providers,
                                     "featureFlags": T3JSON.object(["secretProviders": .bool(false), "tanstackSource": .bool(false)]),
                                     "environment": T3JSON.object(["capabilities": .object(["threadStop": .bool(true)])])]
        if !settings.isEmpty { config["settings"] = T3JSON.object(settings) }
        if let policy { config["managedPolicy"] = policy }
        return configEvent(["version": 1, "type": "snapshot", "config": config])
    }

    /// The same with T3's settings' provider instances, as T3 sends it.
    public static func providerSnapshot(_ providers: [T3ServerProvider], instances: [String: T3JSON],
                                        settings: [String: T3JSON] = [:], policy: T3JSON? = nil) -> Data {
        providerSnapshot(providers, settings: settings.merging(["providerInstances": .object(instances)]) { $1 }, policy: policy)
    }

    /// A later `subscribeServerConfig` item: T3's settings changed.
    public static func settingsUpdated(_ instances: [String: T3JSON], settings: [String: T3JSON] = [:]) -> Data {
        configEvent(["version": 1, "type": "settingsUpdated",
                     "payload": ["settings": T3JSON.object(settings.merging(["providerInstances": .object(instances)]) { $1 })]])
    }

    /// The `scheduled-tasks` ingredient's tasks, as T3 lists them.
    public static var scheduledTaskSeed: [T3ScheduledTasks.Task] {
        let model = T3ModelSelection(instanceId: .string("claudeAgent"), model: .string("claude-haiku-4-5")) // provider identity: fixture
        return [
            T3ScheduledTasks.Task(
                id: IDs.scheduledTasks[0], title: "Morning brief", prompt: "Summarize what changed since yesterday.", enabled: true,
                schedule: .fixedTime(timeOfDay: "09:00", weekdays: []), projectId: IDs.cupolaProject, threadId: IDs.finishedChats[0],
                threadMode: "continue", modelSelection: model, runtimeMode: .fullAccess, creationSource: .web,
                createdAt: time(minute: 2), updatedAt: time(minute: 2), nextRunAt: "2030-01-01T09:00:00.000Z",
                lastRunAt: "2029-12-31T09:00:00.000Z", lastRunStatus: "succeeded", runCount: 12),
            T3ScheduledTasks.Task(
                id: IDs.scheduledTasks[1], title: "Watch deploys", prompt: "Check the deploy log and report failures.", enabled: true,
                schedule: .interval(everyMs: 7_200_000), projectId: IDs.notesProject, threadMode: "new_thread",
                workspaceStrategy: .object(["type": .string("worktree"), "baseRef": .string("main"), "startFromOrigin": .bool(true)]),
                modelSelection: model, runtimeMode: .fullAccess, createdBy: .agent, creationSource: .mcp,
                createdAt: time(minute: 3), updatedAt: time(minute: 3), nextRunAt: "2030-01-01T02:00:00.000Z",
                lastRunAt: "2030-01-01T00:00:00.000Z", lastRunStatus: "failed", lastRunError: "The run failed.", runCount: 4),
            T3ScheduledTasks.Task(
                id: IDs.scheduledTasks[2], title: "Review each push", prompt: "Review the pushed commits: {{body.compare}}", enabled: false,
                schedule: .webhook(.object(["type": .string("webhook"), "signature": .null])), projectId: IDs.cupolaProject,
                threadMode: "new_thread", modelSelection: model, runtimeMode: .fullAccess, creationSource: .web,
                createdAt: time(minute: 4), updatedAt: time(minute: 4),
                webhook: .object(["path": .string("/api/webhooks/scheduled-tasks/fixture"), "url": .null, "hasSecret": .bool(false)])), // phone-routes: not a call (a T3 schedule's webhook, shown as text)
        ]
    }

    /// T3's defaults for the keys Settings › Agents shows (`ServerSettings` at
    /// t3code@24e77473), with `autoResumeLimitedThreads` on.
    public static let agentSettings: [String: T3JSON] = [
        "defaultRuntimeMode": .string("full-access"),
        "newWorktreesStartFromOrigin": .bool(true),
        "autoResumeLimitedThreads": .bool(true),
        "snoozeLimitedThreads": .bool(false),
        "continueThreadsAfterServerUpdate": .bool(true),
        "sidebarAutoSettleOnMerge": .bool(true),
        "sidebarAutoSettleAfterDays": .number(7),
        "sidebarAutoSettleKeepPullRequests": .bool(false),
        // New in T3 Code v0.1.11; the phone shows neither.
        "enablePreviewTunnel": .bool(true),
        "usageHistoryRetentionDays": .number(92),
        // New in T3 Code v0.1.12, at its defaults; the phone shows none of them. Agent feedback
        // stays off: on, it asks to send a report to T3's team.
        "agentFeedback": .object(["mode": .string("off")]),
        "workflowsEnabled": .bool(false),
        "workflowSkippedRunsKept": .number(500),
    ]

    /// A later `subscribeServerConfig` item: T3 rechecked its providers.
    public static func providerStatuses(_ providers: [T3ServerProvider]) -> Data {
        configEvent(["version": 1, "type": "providerStatuses", "payload": ["providers": providers]])
    }

    private static func configEvent(_ object: [String: Any]) -> Data {
        func plain(_ value: Any) -> Any {
            if let providers = value as? [T3ServerProvider] {
                // Fixture data only: a failure here is a broken fixture.
                return try! JSONSerialization.jsonObject(with: JSONEncoder().encode(providers))
            }
            if let json = value as? T3JSON {
                return try! JSONSerialization.jsonObject(with: JSONEncoder().encode(json), options: [.fragmentsAllowed])
            }
            if let dictionary = value as? [String: Any] { return dictionary.mapValues(plain) }
            return value
        }
        return try! JSONSerialization.data(withJSONObject: plain(object), options: [.sortedKeys])
    }

    /// Parses a comma-separated ingredient list such as "projects,chats,running-turn".
    /// Nil when a name is unknown, so a scenario typo fails instead of serving less.
    public init?(names: String) {
        var ingredients: [Ingredient] = []
        for name in names.split(separator: ",").map({ $0.trimmingCharacters(in: .whitespaces) }) where !name.isEmpty {
            if name == "all" { ingredients += Ingredient.shared; continue }
            // A fresh computer: T3 serves no Projects and no chats.
            if name == "none" { continue }
            guard let ingredient = Ingredient(rawValue: name) else { return nil }
            ingredients.append(ingredient)
        }
        self.init(ingredients)
    }

    public mutating func reply(_ tag: String, _ value: some Encodable) throws {
        replies[tag] = try JSONEncoder().encode(value)
    }

    public mutating func stream(_ tag: String, _ items: [some Encodable]) throws {
        streams[tag] = try items.map { try JSONEncoder().encode($0) }
    }

    /// The running chat after its turn finished, for a scenario to push.
    public static func finished(_ thread: T3ThreadShell, reply: String, minute: Int) -> T3ThreadShell {
        var done = thread
        done.status = .completed
        done.activeRunId = nil
        done.activityRunStatus = nil
        done.activityRunStartedAt = nil
        done.pendingRuntimeRequest = nil
        done.latestRunCompletedAt = time(minute: minute)
        done.updatedAt = time(minute: minute)
        done.itemCount += 1
        done.visibleItemCount += 1
        done.latestVisibleMessage = T3LatestVisibleMessageSummary(
            id: "message:\(thread.id):\(done.itemCount)", role: .assistant, text: reply, updatedAt: time(minute: minute))
        return done
    }

    /// The reply a `message.dispatch` gets, streamed a few words at a time.
    public var replyText = "I looked at the theme files. The toggle belongs in Settings under Appearance, next to the accent color. I added it there and it follows the system setting until you choose Light or Dark."
    /// The wait between streamed parts of that reply.
    public var replyInterval: Duration = .milliseconds(120)

    /// What `orchestration.subscribeThread` holds for a shell thread: turns of
    /// a question, a `fixture check` command and a reply (three items a turn,
    /// as many turns as the shell's item count says). The last reply is the
    /// shell's preview; the running chat's last turn is still running with its
    /// reply streaming, and the approval chat's is waiting.
    public static func projection(_ shell: T3ThreadShell) -> T3ThreadProjection {
        if shell.id == IDs.noticesThread { return noticesProjection(shell) }
        if shell.id == IDs.workspaceThread { return workspaceProjection(shell) }
        if shell.id == IDs.previewThread { return previewProjection(shell) }
        if shell.id == IDs.pageThread { return pageProjection(shell) }
        if shell.worktreePath == T3DiffsRecipe.folder { return T3DiffsRecipe.projection(shell) }
        var projection = turnsProjection(shell)
        // The `agent-tasks` chat: each task its shell lists as pending runs under its last turn.
        if shell.id == IDs.fixtureParent, shell.pendingBackgroundTasks?.isEmpty == false {
            let run = projection.runs.last?.id ?? "", at = time(minute: 16)
            projection.subagents = IDs.fixtureAgentTasks.map { task, title in
                T3Subagent(createdBy: .agent, driver: "codex", id: task, origin: .appOwned, parentNodeId: "node:\(run)",
                           prompt: title + " is working on the fixture.", providerInstanceId: "codex", runId: run,
                           startedAt: at, status: .running, threadId: shell.id, title: title, updatedAt: at)
            }
        }
        return projection
    }

    /// The question, command and reply turns of `projection`.
    static func turnsProjection(_ shell: T3ThreadShell) -> T3ThreadProjection {
        let id = shell.id, provider = shell.providerInstanceId
        let turns = max(1, shell.itemCount / 3)
        let start = shell.latestRunStartedAt ?? shell.createdAt
        let done = shell.latestRunCompletedAt ?? shell.updatedAt
        var runs: [T3Run] = [], messages: [T3ConversationMessage] = [], items: [T3TurnItem] = []
        for index in 1...turns {
            let last = index == turns
            let run = "run:\(id):\(index)", message = "message:\(id):question-\(index)"
            let status: T3RunStatus = last ? (shell.status == .running ? .running : shell.status == .waiting ? .waiting : .completed) : .completed
            let finished = status == .completed
            runs.append(T3Run(completedAt: finished ? done : nil, id: run, modelSelection: shell.modelSelection, ordinal: index,
                              providerInstanceId: provider, requestedAt: start, startedAt: start, status: status,
                              threadId: id, userMessageId: message))
            // The parent chat's first turn, when it carries `pasted-code`.
            let pasted = id == IDs.fixtureParent && index == 1 && !last
            let question = last ? shell.title : pasted ? pastedCodeQuestion : "Earlier question \(index)"
            messages.append(T3ConversationMessage(attachments: [], createdAt: start, createdBy: .user, creationSource: .mobile,
                                                  id: message, role: .user, runId: run, streaming: false, text: question,
                                                  threadId: id, updatedAt: start))
            items.append(.userMessage(T3TurnItemUserMessage(
                attachments: [], completedAt: start, createdBy: .user, creationSource: .mobile, id: "item:" + message,
                inputIntent: .turnStart, messageId: message, ordinal: index * 10, runId: run, startedAt: start,
                status: .completed, text: question, threadId: id, type: "user_message", updatedAt: start)))
            items.append(.commandExecution(T3TurnItemCommandExecution(
                completedAt: start, exitCode: 0, id: "item:\(id):work-\(index)", input: "fixture check", ordinal: index * 10 + 1,
                runId: run, startedAt: start, status: .completed, threadId: id, type: "command_execution", updatedAt: start)))
            let reply = last ? shell.latestVisibleMessage?.text ?? "Done." : pasted ? pastedCodeReply : "Earlier reply \(index)."
            let replyId = last ? shell.latestVisibleMessage?.id ?? "message:\(id):reply-\(index)" : "message:\(id):reply-\(index)"
            items.append(.assistantMessage(T3TurnItemAssistantMessage(
                completedAt: status == .running ? nil : done, id: "item:" + replyId, messageId: replyId, ordinal: index * 10 + 2,
                // A run waiting on the owner has finished saying what it wants.
                runId: run, startedAt: start, status: status == .running ? .running : .completed, streaming: status == .running,
                text: reply, threadId: id, type: "assistant_message", updatedAt: done)))
        }
        if id == IDs.queueThread {
            // The owner's messages waiting behind the running turn.
            for (index, text) in queuedTexts.enumerated() {
                let run = IDs.queuedRuns[index], message = "message:\(id):queued-\(index + 1)"
                let at = time(minute: 27 + index)
                runs.append(T3Run(id: run, modelSelection: shell.modelSelection, ordinal: turns + index + 1,
                                  providerInstanceId: provider, queuePosition: index + 1, requestedAt: at, status: .queued,
                                  threadId: id, userMessageId: message))
                messages.append(T3ConversationMessage(attachments: [], createdAt: at, createdBy: .user, creationSource: .mobile,
                                                      id: message, role: .user, runId: run, streaming: false, text: text,
                                                      threadId: id, updatedAt: at))
            }
        }
        var requests: [T3RuntimeRequest] = []
        if let pending = shell.pendingRuntimeRequest, let run = runs.last {
            let item = requestItem(shell, request: pending, run: run.id, ordinal: turns * 10 + 3)
            items.append(item)
            requests.append(T3RuntimeRequest(createdAt: pending.createdAt, id: pending.id, kind: pending.kind, nodeId: "node:" + pending.id,
                                             responseCapability: .live(.init(providerSessionId: "session:fixture", type: "live")),
                                             status: .pending))
        }
        let app = T3AppThread(createdAt: shell.createdAt, createdBy: .user, creationSource: .mobile, id: id,
                              interactionMode: shell.interactionMode, issues: shell.issues,
                              lastVisitedAt: shell.lastVisitedAt, lineage: shell.lineage,
                              modelSelection: shell.modelSelection, pinnedAt: shell.pinnedAt, projectId: shell.projectId,
                              providerInstanceId: provider, runtimeMode: shell.runtimeMode, title: shell.title,
                              titleRenamed: false, updatedAt: shell.updatedAt)
        // T3 lists what the timeline shows; live items join this list.
        let visible = items.enumerated().map { position, item in
            T3ThreadProjectionVisibleTurnItemsItem(item: item, position: position, sourceItemId: item.key?.id ?? "",
                                                   sourceThreadId: id, visibility: .local)
        }
        return T3ThreadProjection(attempts: [], checkpointScopes: [], checkpoints: checkpoints(id, runs: runs, at: start),
                                  contextHandoffs: [], contextTransfers: [],
                                  messages: messages, nodes: [], plans: [], providerSessions: [], providerThreads: [],
                                  providerTurns: [], runs: runs, runtimeRequests: requests, subagents: [], thread: app,
                                  turnItems: items, updatedAt: shell.updatedAt, visibleTurnItems: visible)
    }

    /// T3's restore points for a thread: one before any run, then one after
    /// each finished run, all in one scope (Edit from here rolls back to them).
    static func checkpoints(_ threadId: String, runs: [T3Run], at: String) -> [T3Checkpoint] {
        let scope = "scope:\(threadId)"
        let first = T3Checkpoint(capturedAt: at, files: [], id: "checkpoint:\(threadId):0", nodeId: "node:\(threadId):0",
                                 ordinalWithinScope: 0, ref: "refs/fixture/0", scopeId: scope, status: .ready, threadId: threadId)
        return [first] + runs.filter { $0.status == .completed }.map { run in
            T3Checkpoint(appRunOrdinal: run.ordinal, capturedAt: run.completedAt ?? at, files: [], id: "checkpoint:\(threadId):\(run.ordinal)",
                         nodeId: "node:\(run.id)", ordinalWithinScope: run.ordinal, ref: "refs/fixture/\(run.ordinal)", runId: run.id,
                         scopeId: scope, status: .ready, threadId: threadId)
        }
    }

    /// The approval or question a waiting chat's last turn asks: deleting four
    /// drafts (T3's own options), or two questions about the release notes.
    static func requestItem(_ shell: T3ThreadShell, request: T3PendingRuntimeRequestSummary, run: String, ordinal: Int) -> T3TurnItem {
        let at = request.createdAt
        if request.kind == .userInput {
            return .userInputRequest(T3TurnItemUserInputRequest(
                id: "item:" + request.id, ordinal: ordinal, questions: [
                    T3UserInputQuestion(header: "Tone", id: "tone", options: [
                        T3UserInputQuestionOptionsItem(description: "Short sentences, no jargon.", label: "Plain", value: "plain"),
                        T3UserInputQuestionOptionsItem(description: "Names every change and its ticket.", label: "Detailed", value: "detailed"),
                    ], question: "How should the release notes read?"),
                    T3UserInputQuestion(header: "Sections", id: "sections", multiSelect: true, options: [
                        T3UserInputQuestionOptionsItem(description: "", label: "New features"),
                        T3UserInputQuestionOptionsItem(description: "", label: "Fixes"),
                        T3UserInputQuestionOptionsItem(description: "", label: "Known issues"),
                    ], question: "Which sections should they have?"),
                ], requestId: request.id, runId: run, startedAt: at, status: .waiting, threadId: shell.id,
                type: "user_input_request", updatedAt: at))
        }
        return .approvalRequest(T3TurnItemApprovalRequest(
            id: "item:" + request.id, options: [
                T3ProviderApprovalOption(decision: .cancel, label: "Cancel"),
                T3ProviderApprovalOption(decision: .decline, label: "Decline"),
                T3ProviderApprovalOption(decision: .acceptForSession, label: "Always allow this session"),
                T3ProviderApprovalOption(decision: .accept, label: "Approve"),
            ], ordinal: ordinal, prompt: "rm drafts/2029-*.md", reason: "Delete the four drafts from 2029.",
            requestId: request.id, requestKind: .command, runId: run, startedAt: at, status: .waiting, threadId: shell.id,
            type: "approval_request", updatedAt: at))
    }

    static func time(minute: Int) -> String {
        String(format: "2030-01-01T%02d:%02d:00.000Z", minute / 60, minute % 60)
    }

    static func project(_ id: String, _ title: String, _ root: String, minute: Int) -> T3ProjectShell {
        T3ProjectShell(createdAt: time(minute: minute), id: id, scripts: [], title: title,
                       updatedAt: time(minute: minute), workspaceRoot: root)
    }

    static func thread(_ id: String, _ projectId: String, _ title: String, minute: Int, reply: String) -> T3ThreadShell {
        let model = T3ModelSelection(instanceId: .string("claudeAgent"), model: .string("claude-haiku-4-5"))
        return T3ThreadShell(
            activeProviderThreadId: nil, blockedOnThreadWait: false, createdAt: time(minute: minute),
            createdBy: .user, creationSource: .mobile, hasActionableProposedPlan: false, id: id,
            interactionMode: .default, itemCount: 4, lastVisitedAt: time(minute: minute),
            latestRunBackgroundWake: false, latestRunCompletedAt: time(minute: minute + 1),
            latestRunId: "run:\(id):1", latestRunRequestedAt: time(minute: minute),
            latestRunStartedAt: time(minute: minute), latestRunStopRequested: false,
            latestUserAuthoredMessageAt: time(minute: minute), latestUserMessageAt: time(minute: minute),
            latestVisibleMessage: T3LatestVisibleMessageSummary(
                id: "message:\(id):4", role: .assistant, text: reply, updatedAt: time(minute: minute + 1)),
            lineage: T3AppThreadLineage(rootThreadId: id), modelSelection: model,
            pendingBackgroundTasks: [], pendingGuestMessageCount: 0, projectId: projectId,
            providerInstanceHistory: ["claudeAgent"], providerInstanceId: "claudeAgent", pullRequests: [],
            runtimeMode: .approvalRequired, status: .completed, title: title, updatedAt: time(minute: minute + 1),
            visibleItemCount: 4)
    }
}
/// The `shelves` threads. In this file because the app compiles the recipe
/// files by name, not the whole folder.
extension T3FixtureRecipe {
    static let settledTitles = [
        "Rename the export button", "Fix the flaky login test", "Draft the changelog", "Compare two map libraries",
        "Trim the launch images", "Explain the cache warning", "Sort the reading list", "Plan the garden beds",
        "Update the privacy text", "Check the tablet layout", "Archive last month's notes", "Benchmark the search index",
    ]

    static func shelfThreads() -> [T3ThreadShell] {
        // Settled one a minute, the first last; every third lives in Notes, the second runs on Codex.
        var threads = (1...IDs.settledCount).map { number -> T3ThreadShell in
            var thread = Self.thread(IDs.settledChat(number), number % 3 == 0 ? IDs.notesProject : IDs.cupolaProject,
                                     settledTitles[number - 1], minute: 2, reply: "Done.")
            thread.settledOverride = .settled
            thread.settledAt = time(minute: 200 - number)
            thread.lastVisitedAt = time(minute: 5)
            if number == 2 {
                thread.modelSelection = T3ModelSelection(instanceId: .string("codex"), model: .string("gpt-6-astra"))
                thread.providerInstanceId = "codex"; thread.providerInstanceHistory = ["codex"]
            }
            return thread
        }
        var child = Self.thread(IDs.childThread, IDs.cupolaProject, "Agent task: read the theme files", minute: 21, reply: "Three files read.")
        child.lineage = T3AppThreadLineage(parentThreadId: IDs.finishedChats[0], relationshipToParent: .subagent, rootThreadId: IDs.finishedChats[0])
        var side = Self.thread(IDs.sideChatThread, IDs.cupolaProject, "Side chat: what does this flag do?", minute: 22, reply: "It skips the cache.")
        side.lineage = T3AppThreadLineage(parentThreadId: IDs.finishedChats[0], relationshipToParent: .fork, rootThreadId: IDs.finishedChats[0], sideChat: true)
        threads += [child, side]
        return threads
    }

    static func manySettledThreads(now: Date = Date()) -> [T3ThreadShell] {
        // Settled one a minute before the `shelves` ones, the first last; every fourth lives in Notes.
        var threads = (1...IDs.manySettledCount).map { number -> T3ThreadShell in
            var thread = Self.thread(IDs.olderSettledChat(number), number % 4 == 0 ? IDs.notesProject : IDs.cupolaProject,
                                     String(format: "Older settled chat %03d", number), minute: 1, reply: "Done.")
            thread.settledOverride = .settled
            thread.settledAt = time(minute: 180 - number)
            thread.lastVisitedAt = time(minute: 5)
            return thread
        }
        var snoozed = Self.thread(IDs.snoozedThread, IDs.cupolaProject, "Follow up on the beta feedback", minute: 18,
                                  reply: "I'll check the replies again later.")
        snoozed.snoozedAt = time(minute: 30)
        snoozed.snoozedUntil = now.addingTimeInterval(2 * 60 * 60).formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        threads.append(snoozed)
        return threads
    }

    /// T3's `omitOlderSettledShells` (server `ShellStream.ts`): the 25 newest
    /// settled top-level threads and ties stay, the rest are counted per
    /// Project; older rows stay while pinned or snoozed.
    public static func omittingOlderSettled(_ shell: T3ShellSnapshot) -> T3ShellSnapshot {
        let settledTimes = shell.threads.filter { T3Projection.isListed($0) && $0.settledOverride == .settled }
            .compactMap { $0.settledAt.flatMap(T3Projection.milliseconds) }.sorted(by: >)
        guard let cut = settledTimes.count >= 25 ? settledTimes[24] : settledTimes.last else { return shell }
        let before = Date(timeIntervalSince1970: cut / 1000).formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        var counts: [String: Int] = [:]
        var trimmed = shell
        trimmed.threads = shell.threads.filter { thread in
            guard isOlderSettled(thread, beforeMs: cut) else { return true }
            counts[thread.projectId, default: 0] += 1
            return thread.pinnedAt != nil || thread.snoozedUntil != nil
        }
        trimmed.olderSettled = T3OlderSettledThreads(asOfSequence: shell.snapshotSequence, before: before,
                                                     counts: counts.sorted { $0.key < $1.key }.map { T3OlderSettledCount(count: $0.value, projectId: $0.key) })
        return trimmed
    }

    static func isOlderSettled(_ thread: T3ThreadShell, beforeMs: Double) -> Bool {
        guard T3Projection.isListed(thread), thread.settledOverride == .settled,
              let at = thread.settledAt.flatMap(T3Projection.milliseconds) else { return false }
        return at < beforeMs
    }

    /// T3's `getOlderSettledThreads`: settled threads below the cursor (settle
    /// time desc, then id asc; a cursor without an id is strict), of the named Projects.
    public static func olderSettledPage(_ shell: T3ShellSnapshot, before: T3OlderSettledCursor, projectIds: [String]?, limit: Int)
        -> T3OlderSettledThreadsPage {
        let edge = T3Projection.milliseconds(before.settledAt) ?? 0
        let rows = shell.threads.filter { thread in
            guard T3Projection.isListed(thread), thread.settledOverride == .settled, thread.archivedAt == nil,
                  projectIds.map({ $0.contains(thread.projectId) }) ?? true,
                  let at = thread.settledAt.flatMap(T3Projection.milliseconds) else { return false }
            if at != edge { return at < edge }
            guard let id = before.threadId else { return false }
            return thread.id > id
        }.sorted { left, right in
            let a = left.settledAt.flatMap(T3Projection.milliseconds) ?? 0, b = right.settledAt.flatMap(T3Projection.milliseconds) ?? 0
            return a == b ? left.id < right.id : a > b
        }
        return T3OlderSettledThreadsPage(counts: [], snapshotSequence: shell.snapshotSequence, threads: Array(rows.prefix(limit)))
    }

    static func archivedThreads() -> [T3ThreadShell] {
        var first = Self.thread(IDs.archivedChats[0], IDs.cupolaProject, "Old onboarding ideas", minute: 3, reply: "Kept for reference.")
        first.archivedAt = time(minute: 30)
        var second = Self.thread(IDs.archivedChats[1], IDs.notesProject, "Packing list for May", minute: 4, reply: "Twelve items.")
        second.archivedAt = time(minute: 31)
        return [first, second]
    }
}

/// The `notices` chat (T3's lines that are not work). In this file because
/// the app compiles the recipe files by name, not the whole folder.
extension T3FixtureRecipe {
    static func noticesThread() -> T3ThreadShell {
        var shell = thread(IDs.noticesThread, IDs.cupolaProject, "Ship the staging preview", minute: 26,
                           reply: "The preview is ready to deploy once the staging key is saved.")
        shell.lineage = T3AppThreadLineage(rootThreadId: IDs.finishedChats[0])
        shell.itemCount = 10
        shell.visibleItemCount = 10
        return shell
    }

    /// A fork of the settings chat: the fork line and a notice, then a turn
    /// that asks two questions (answered), starts a Codex chat, asks for a
    /// secret (still waiting, answered on the computer) and links the build
    /// machine, then replies.
    static func noticesProjection(_ shell: T3ThreadShell) -> T3ThreadProjection {
        let id = shell.id, run = "run:\(id):1", start = shell.createdAt, done = shell.updatedAt
        let message = "message:\(id):question-1", requestId = "runtime-request:fixture:notices-question"
        let items: [T3TurnItem] = [
            .fork(T3TurnItemFork(id: "item:\(id):fork", ordinal: 1, source: .run(T3AppThreadForkedFromRun(
                runId: "run:\(IDs.finishedChats[0]):1", threadId: IDs.finishedChats[0], type: "run")),
                startedAt: start, status: .completed, targetThreadId: IDs.finishedChats[0], threadId: id, type: "fork", updatedAt: start)),
            .systemNotice(T3TurnItemSystemNotice(id: "item:\(id):notice", level: .info, message: "Claude Code was updated to 2.3. New runs use it.",
                                                 ordinal: 2, startedAt: start, status: .completed, threadId: id,
                                                 type: "system_notice", updatedAt: start)),
            // T3 Code v0.1.10 leaves this under each run a restart of the computer's server cancelled
            // (ProviderRuntimeRecoveryService.ts): a title and the reason, no level.
            .systemNotice(T3TurnItemSystemNotice(completedAt: start, id: "item:\(id):server-recovery",
                                                 message: "Cancelled because the server restarted before the provider work completed.",
                                                 ordinal: 3, startedAt: start, status: .completed, threadId: id,
                                                 title: "Server restarted", type: "system_notice", updatedAt: start)),
            .userMessage(T3TurnItemUserMessage(
                attachments: [], completedAt: start, createdBy: .user, creationSource: .mobile, id: "item:" + message,
                inputIntent: .turnStart, messageId: message, ordinal: 10, runId: run, startedAt: start,
                status: .completed, text: shell.title, threadId: id, type: "user_message", updatedAt: start)),
            .userInputRequest(T3TurnItemUserInputRequest(
                completedAt: start, id: "item:\(id):question", ordinal: 11, questions: [
                    T3UserInputQuestion(header: "Branch", id: "branch", options: [
                        T3UserInputQuestionOptionsItem(description: "", label: "main", value: "main"),
                        T3UserInputQuestionOptionsItem(description: "", label: "The release branch", value: "release"),
                    ], question: "Which branch should the preview build from?"),
                    T3UserInputQuestion(header: "Notes", id: "notes", multiSelect: true, options: [
                        T3UserInputQuestionOptionsItem(description: "", label: "Changelog"),
                        T3UserInputQuestionOptionsItem(description: "", label: "Screenshots"),
                    ], question: "What should the preview include?"),
                ], requestId: requestId, runId: run, startedAt: start, status: .completed, threadId: id,
                type: "user_input_request", updatedAt: start)),
            .threadCreated(T3TurnItemThreadCreated(
                id: "item:\(id):created", ordinal: 12, runId: run, startedAt: start, status: .completed, targetModel: "gpt-5.5",
                targetProviderInstanceId: "codex", targetThreadId: IDs.finishedChats[1], threadId: id,
                title: "Write the release notes", type: "thread_created", updatedAt: start)),
            .secretRequest(T3TurnItemSecretRequest(
                id: "item:\(id):secret", label: "Staging API key", ordinal: 13, reason: "To deploy the preview to staging.",
                runId: run, secretStatus: .pending, startedAt: start, status: .waiting, threadId: id,
                type: "secret_request", updatedAt: start)),
            .linkRequest(T3TurnItemLinkRequest(
                completedAt: start, id: "item:\(id):link", linkStatus: .linked, linkedAccess: .autoAcceptEdits,
                linkedLabel: "Studio", ordinal: 14, reason: "To read the build logs on the build machine.", runId: run,
                startedAt: start, status: .completed, threadId: id, type: "link_request", updatedAt: start,
                url: "https://build.local:3773/")),
            .assistantMessage(T3TurnItemAssistantMessage(
                completedAt: done, id: "item:" + (shell.latestVisibleMessage?.id ?? "reply"),
                messageId: shell.latestVisibleMessage?.id ?? "reply", ordinal: 15, runId: run, startedAt: start,
                status: .completed, streaming: false, text: shell.latestVisibleMessage?.text ?? "Done.", threadId: id,
                type: "assistant_message", updatedAt: done)),
        ]
        let runs = [T3Run(completedAt: done, id: run, modelSelection: shell.modelSelection, ordinal: 1,
                          providerInstanceId: shell.providerInstanceId, requestedAt: start, startedAt: start,
                          status: .completed, threadId: id, userMessageId: message)]
        let messages = [T3ConversationMessage(attachments: [], createdAt: start, createdBy: .user, creationSource: .mobile,
                                              id: message, role: .user, runId: run, streaming: false, text: shell.title,
                                              threadId: id, updatedAt: start)]
        // The answers are on the resolved request, as T3 keeps them.
        let requests = [T3RuntimeRequest(answers: ["branch": .string("release"), "notes": .array([.string("Changelog")])],
                                         createdAt: start, id: requestId, kind: .userInput, nodeId: "node:" + requestId,
                                         resolvedAt: start, responseCapability: .live(.init(providerSessionId: "session:fixture", type: "live")),
                                         status: .resolved)]
        let app = T3AppThread(createdAt: shell.createdAt, createdBy: .user, creationSource: .mobile, id: id,
                              interactionMode: shell.interactionMode, issues: shell.issues,
                              lastVisitedAt: shell.lastVisitedAt, lineage: shell.lineage,
                              modelSelection: shell.modelSelection, pinnedAt: shell.pinnedAt, projectId: shell.projectId,
                              providerInstanceId: shell.providerInstanceId, runtimeMode: shell.runtimeMode, title: shell.title,
                              titleRenamed: false, updatedAt: shell.updatedAt)
        let visible = items.enumerated().map { position, item in
            T3ThreadProjectionVisibleTurnItemsItem(item: item, position: position, sourceItemId: item.key?.id ?? "",
                                                   sourceThreadId: id, visibility: .local)
        }
        return T3ThreadProjection(attempts: [], checkpointScopes: [], checkpoints: checkpoints(id, runs: runs, at: start),
                                  contextHandoffs: [], contextTransfers: [],
                                  messages: messages, nodes: [], plans: [], providerSessions: [], providerThreads: [],
                                  providerTurns: [], runs: runs, runtimeRequests: requests, subagents: [], thread: app,
                                  turnItems: items, updatedAt: shell.updatedAt, visibleTurnItems: visible)
    }
}
/// The `workspace` chat. In this file because the app compiles the recipe
/// files by name, not the whole folder.
extension T3FixtureRecipe {
    /// The chat and its running task's thread (a child T3 keeps out of the lists).
    static func workspaceThreads() -> [T3ThreadShell] {
        var shell = thread(IDs.workspaceThread, IDs.cupolaProject, "Build the onboarding flow", minute: 28,
                           reply: "The three screens are in; two agents are checking tests and copy.")
        shell.branch = "feature/onboarding"
        shell.worktreePath = "/Users/fixture/Code/cupola-onboarding"
        let open = "https://github.com/fixture/cupola/pull/42", merged = "https://github.com/fixture/cupola/pull/38"
        shell.branchPullRequest = T3ThreadLinkedPullRequest(number: 42, projectId: IDs.cupolaProject,
                                                            repository: "fixture/cupola", url: open)
        shell.pullRequests = [
            T3ThreadPullRequestLink(host: "github.com", linkedAt: time(minute: 29), number: 42, repository: "fixture/cupola",
                                    snapshot: T3ThreadPullRequestSnapshot(
                                        additions: 412, author: T3IssueActor(login: "fixture-dev"), baseBranch: "main",
                                        changedFiles: 9, checksState: .failing, deletions: 37, headBranch: "feature/onboarding",
                                        isDraft: false, mergeability: .mergeable, reviewDecision: .reviewRequired,
                                        state: .open, syncedAt: time(minute: 30), title: "Onboarding: three welcome screens",
                                        updatedAt: time(minute: 30)),
                                    source: .created, url: open,
                                    // T3 Code v0.1.11: a watch can run until the merge (`until`).
                                    watch: T3ThreadPullRequestWatch(
                                        checksPending: false, conflicting: false, failedChecks: ["ui-tests"], passed: false,
                                        remarkIds: [], remarksThrough: time(minute: 30), startedAt: time(minute: 29),
                                        until: "merged", wakes: 1)),
            T3ThreadPullRequestLink(host: "github.com", linkedAt: time(minute: 8), number: 38, repository: "fixture/cupola",
                                    snapshot: T3ThreadPullRequestSnapshot(
                                        additions: 64, author: T3IssueActor(login: "fixture-dev"), baseBranch: "main",
                                        changedFiles: 3, checksState: .passing, deletions: 12, headBranch: "copy/welcome",
                                        isDraft: false, mergedAt: time(minute: 9), state: .merged, syncedAt: time(minute: 9),
                                        title: "Welcome copy for the first screen", updatedAt: time(minute: 9)),
                                    source: .manual, url: merged),
        ]
        // T3 Code v0.1.11 links issues to a thread (`ThreadShell.issues`, `AppThread.issues`).
        shell.issues = [
            T3ThreadIssueLink(displayKey: "#31", host: "github.com", key: "31", linkedAt: time(minute: 28),
                              projectId: IDs.cupolaProject, scope: "fixture/cupola", source: .manual,
                              title: "New owners need a welcome flow", tracker: "github",
                              url: "https://github.com/fixture/cupola/issues/31"),
        ]
        shell.pendingBackgroundTasks = workspaceBackground + [
            .subagent(T3PendingBackgroundTaskSubagent(childThreadId: IDs.workspaceTaskThread, description: "Run the onboarding tests",
                                                      kind: "subagent", providerInstanceId: "claudeAgent",
                                                      taskId: "task:fixture-tests")),
        ]
        var task = thread(IDs.workspaceTaskThread, IDs.cupolaProject, "Run the onboarding tests", minute: 29,
                          reply: "Running the onboarding UI tests…")
        task.lineage = T3AppThreadLineage(parentThreadId: IDs.workspaceThread, relationshipToParent: .subagent,
                                          rootThreadId: IDs.workspaceThread)
        task.status = .running
        task.activeRunId = "run:\(IDs.workspaceTaskThread):1"
        task.latestRunId = task.activeRunId
        task.activityRunStatus = .running
        task.latestRunCompletedAt = nil
        return [shell, task]
    }

    /// The chat's turns, and its agent tasks.
    static func workspaceProjection(_ shell: T3ThreadShell) -> T3ThreadProjection {
        var projection = turnsProjection(shell)
        let run = "run:\(shell.id):1", at = time(minute: 28)
        projection.subagents = [
            T3Subagent(childThreadId: IDs.workspaceTaskThread, createdBy: .agent, driver: "claudeAgent",
                       id: IDs.workspaceTasks[0], origin: .appOwned, parentNodeId: "node:\(run)",
                       progress: "Running the onboarding UI tests", prompt: "Run the onboarding UI tests and report failures.",
                       providerInstanceId: "claudeAgent", runId: run, startedAt: at, status: .running,
                       threadId: shell.id, title: "Run the onboarding tests", updatedAt: time(minute: 29)),
            T3Subagent(completedAt: time(minute: 29), createdBy: .agent, driver: "claudeAgent", id: IDs.workspaceTasks[1],
                       origin: .providerNative, parentNodeId: "node:\(run)",
                       prompt: "Check the onboarding copy for jargon and length.", providerInstanceId: "claudeAgent",
                       result: "All three screens read plainly; the second title was shortened to fit.", runId: run,
                       startedAt: at, status: .completed, threadId: shell.id, title: "Audit the onboarding copy",
                       updatedAt: time(minute: 29)),
        ]
        // Work the agent left running after its reply, as Claude's adapter lists it on the
        // provider thread (T3 Code v0.1.11, `ProviderThread.pendingBackgroundTasks`): a dev
        // server whose command item is still running, and a monitor it waits on.
        let server = T3TurnItem.commandExecution(T3TurnItemCommandExecution(
            id: IDs.workspaceCommandItem, input: "npm run dev -- --port 5173",
            nativeItemRef: T3ProviderRef(driver: "claudeAgent", nativeId: "toolu_fixture_dev", strength: .strong),
            ordinal: 13, output: "VITE v7.1.0  ready in 412 ms\n  Local:   http://localhost:5173/", runId: run,
            startedAt: at, status: .running, threadId: shell.id, title: "Onboarding dev server", type: "command_execution",
            updatedAt: time(minute: 29)))
        projection.turnItems.append(server)
        projection.thread.activeProviderThreadId = IDs.workspaceProviderThread
        projection.providerThreads = [T3ProviderThread(
            appThreadId: shell.id, createdAt: at, driver: "claudeAgent", handoffIds: [], id: IDs.workspaceProviderThread,
            pendingBackgroundTasks: workspaceBackground, providerInstanceId: "claudeAgent", status: .idle,
            updatedAt: time(minute: 29))]
        return projection
    }

    /// The `background-work` chat: its reply is done and it left a dev
    /// server running, unawaited.
    static func previewThread() -> T3ThreadShell {
        var shell = thread(IDs.previewThread, IDs.cupolaProject, "Preview the landing page", minute: 27,
                           reply: "The landing page is up at http://localhost:4321.")
        shell.pendingBackgroundTasks = previewBackground
        return shell
    }

    static func previewProjection(_ shell: T3ThreadShell) -> T3ThreadProjection {
        var projection = turnsProjection(shell)
        let run = "run:\(shell.id):1", at = time(minute: 27)
        projection.turnItems.append(.commandExecution(T3TurnItemCommandExecution(
            id: IDs.previewServerItem, input: "npm run preview -- --port 4321",
            nativeItemRef: T3ProviderRef(driver: "claudeAgent", nativeId: "toolu_fixture_preview", strength: .strong),
            ordinal: 13, output: "astro  v5.2.0 ready in 280 ms\n  Local:   http://localhost:4321/", runId: run,
            startedAt: at, status: .running, threadId: shell.id, title: "Landing page preview server", type: "command_execution",
            updatedAt: at)))
        projection.thread.activeProviderThreadId = IDs.previewProviderThread
        projection.providerThreads = [T3ProviderThread(
            appThreadId: shell.id, createdAt: at, driver: "claudeAgent", handoffIds: [], id: IDs.previewProviderThread,
            pendingBackgroundTasks: previewBackground, providerInstanceId: "claudeAgent", status: .idle, updatedAt: at)]
        return projection
    }

    static let previewBackground: [T3PendingBackgroundTask] = [
        .command(T3PendingBackgroundTaskCommand(command: "npm run preview -- --port 4321", description: "Landing page preview server",
                                                itemId: IDs.previewServerItem, kind: "command", taskId: IDs.previewServerTask)),
    ]

    /// The chat's background work: on its provider thread and, derived, on its row.
    static let workspaceBackground: [T3PendingBackgroundTask] = [
        .command(T3PendingBackgroundTaskCommand(command: "npm run dev -- --port 5173", description: "Onboarding dev server",
                                                itemId: IDs.workspaceCommandItem, kind: "command",
                                                taskId: IDs.workspaceBackground[0])),
        .monitor(T3PendingBackgroundTaskMonitor(awaited: true, command: "tail -f build.log", description: "Watch the build log",
                                                kind: "monitor", taskId: IDs.workspaceBackground[1])),
    ]

    /// The page chat's turn with T3's html_render call before the reply, as
    /// Claude reports T3's tool: its MCP name and T3's structured result.
    static func pageProjection(_ shell: T3ThreadShell) -> T3ThreadProjection {
        var projection = turnsProjection(shell)
        let run = "run:\(shell.id):1", at = time(minute: 16)
        let result: T3JSON = .object([
            "content": .array([.object(["type": .string("text"), "text": .string("Shown to the reader above your reply.")])]),
            "structuredContent": .object(["htmlRender": .object([
                "attachmentId": .string(IDs.pageAttachment), "title": .string(pageTitle), "height": .number(520)])]),
        ])
        let render = T3TurnItem.dynamicTool(T3TurnItemDynamicTool(
            completedAt: at, id: IDs.pageItem, input: .object(["title": .string(pageTitle), "html": .string("[HTML page]")]),
            ordinal: 11, output: result, runId: run, startedAt: at, status: .completed, threadId: shell.id,
            toolName: "mcp__t3-code__html_render", type: "dynamic_tool", updatedAt: at))
        if let reply = projection.turnItems.lastIndex(where: { if case .assistantMessage = $0 { true } else { false } }) {
            projection.turnItems.insert(render, at: reply)
            projection.visibleTurnItems = projection.turnItems.enumerated().map { position, item in
                T3ThreadProjectionVisibleTurnItemsItem(item: item, position: position, sourceItemId: item.key?.id ?? "",
                                                       sourceThreadId: shell.id, visibility: .local)
            }
        }
        return projection
    }

    public static let pageTitle = "Weekend walk"
    /// What `assets.createUrl` mints for the page (T3's signed relative URL).
    public static let pageRelativeUrl = "/api/assets/fixture-token/weekend-walk.html"
    /// The page T3 stored: themed with T3's variables, a script-built list,
    /// a table and an SVG chart. Nothing in it loads from the network.
    public static let pageHTML = #"""
    <!doctype html><html><head><meta charset="utf-8"><style>
    h1{font-size:20px;margin:0 0 8px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px}
    .card{padding:12px;border-radius:var(--radius);background:var(--card);border:1px solid var(--border)}
    .n{font-size:24px;font-weight:600;color:var(--primary)}.muted{color:var(--muted-foreground)}
    table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px;border-bottom:1px solid var(--border)}
    .note{padding:10px;border-radius:var(--radius);background:var(--warning-surface,var(--muted));color:var(--foreground)}
    </style></head><body>
    <h1>Weekend walk</h1>
    <section class="grid"><div class="card"><div class="n">12 km</div><div class="muted">walked on Saturday</div></div>
    <div class="card"><div class="n">3</div><div class="muted">parks visited</div></div></section>
    <h2>Stops</h2><table><thead><tr><th>Stop</th><th>Time</th></tr></thead><tbody id="stops"></tbody></table>
    <script>document.getElementById("stops").innerHTML=[["Station","9:00"],["Riverside","10:30"],["Park café","12:15"]].map(r=>`<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join("")</script>
    <h2>Distance by hour</h2>
    <svg viewBox="0 0 300 100" role="img" aria-label="Distance by hour" style="width:100%;height:100px"><g fill="var(--chart-1)">
    <rect x="20" y="60" width="50" height="40"/><rect x="90" y="30" width="50" height="70"/><rect x="160" y="45" width="50" height="55"/><rect x="230" y="70" width="50" height="30"/></g></svg>
    <p class="note"><b>Rain plan:</b> the covered market opens at 10.</p>
    </body></html>
    """#

    /// The sealed http.request answer for `path` as the host gives it
    /// (docs/protocol/RPC.md, Assets): the page with its SHA-256 for the
    /// minted URL, 404 `asset_not_found` for any other. `tampered` answers
    /// a hash that does not match the bytes.
    public static func pageAnswer(path: String, html: String = pageHTML, tampered: Bool = false)
        -> (status: Int, contentType: String?, sha256: String?, errorCode: String?, body: Data) {
        guard path == T3Assets.sealedPath(pageRelativeUrl) else {
            return (404, "application/json", nil, "asset_not_found", Data(#"{"error":"asset_not_found"}"#.utf8))
        }
        let body = Data(html.utf8)
        let digest = ConversationFile.digest(tampered ? body + Data("x".utf8) : body)
        return (200, "text/html; charset=utf-8", digest, nil, body)
    }

    /// `vcs.refreshStatus` for the workspace chat's folder: two files changed,
    /// two commits not pushed yet.
    static let workspaceStatus = #"{"isRepo":true,"hasPrimaryRemote":true,"isDefaultRef":false,"refName":"feature/onboarding","hasWorkingTreeChanges":true,"workingTree":{"rootPath":"/Users/fixture/Code/cupola-onboarding","files":[{"path":"Sources/Onboarding/WelcomeView.swift","insertions":18,"deletions":4},{"path":"Sources/Onboarding/Copy.strings","insertions":6,"deletions":2}],"insertions":24,"deletions":6},"branchChanges":{"baseRef":"main","insertions":412,"deletions":37},"hasUpstream":true,"aheadCount":2,"behindCount":0,"pr":null}"#
}
/// The `acp-registry` ingredient's registry and T3's provider instances.
public enum T3AcpRegistryRecipe {
    /// Installed already, as the `providers` ingredient's `acp_gemini`.
    public static let installedAgent = "gemini"
    public static let installedInstance = "acp_gemini"
    /// Prepare fails with `unsupported_platform`.
    public static let unsupportedAgent = "tundra"
    /// The requests the server answers from the registry.
    public static let tags: Set<String> = [T3AcpRegistry.searchTag, T3AcpRegistry.prepareTag, T3AcpRegistry.uninstallTag,
                                           T3AcpRegistry.updateSettingsTag]

    public static let agents: [T3AcpRegistry.Agent] = [
        .init(id: "gemini", name: "Gemini CLI", version: "0.21.0", // provider identity: T3 fixture
              description: "Google's open-source agent for the terminal.", authors: ["Google"], license: "Apache-2.0", // provider identity: T3 fixture
              icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/gemini.svg", distribution: "npx", integrity: "registry"),
        .init(id: "harbor", name: "Harbor Code", version: "1.4.2", // provider identity: T3 fixture
              description: "Plans changes across a repository, then edits and tests them.", authors: ["Harbor Labs"],
              license: "MIT", icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/harbor.svg",
              distribution: "binary", integrity: "sha256"),
        .init(id: "quill", name: "Quill", version: "0.9.0", // provider identity: T3 fixture
              description: "A small agent for writing and reviewing documentation.", authors: ["Quill contributors"],
              license: "MIT", distribution: "uvx", integrity: "registry"),
        .init(id: unsupportedAgent, name: "Tundra Agent", version: "2.0.0", // provider identity: T3 fixture
              description: "A coding agent built for Linux servers.", authors: ["Tundra"], license: nil,
              distribution: "binary", integrity: "sha256"),
    ]

    public static let instances: [String: T3JSON] = [
        installedInstance: .object(["driver": .string("acpRegistry"), "enabled": .bool(true), "displayName": .string("Gemini CLI"), // provider identity: T3 fixture
                                    "config": .object(["agentId": .string(installedAgent), "distribution": .string("auto")])]),
    ]

    /// The provider T3 lists once an instance for `agent` is created.
    public static func provider(instanceId: String, name: String) -> T3ServerProvider {
        T3ServerProvider(accentColor: nil, auth: T3ServerProviderAuth(status: .authenticated), checkedAt: T3FixtureRecipe.time(minute: 3),
                         displayName: name, driver: "acpRegistry", enabled: true, installed: true, instanceId: instanceId, // provider identity: T3 fixture
                         message: nil, models: [T3ServerProviderModel(isCustom: false, isDefault: true, name: "Default", slug: "default")],
                         status: .ready, supportedRuntimeModes: [.approvalRequired, .fullAccess])
    }
}


/// What the scripted server answers for Projects, folders, search and the
/// archive: `projects.mutate` (create, rename or move, delete with `force`),
/// `filesystem.browse` over the small folder tree below, message search over
/// the served threads, and `orchestration.getArchivedShellSnapshot`.
public enum T3ProjectsRecipe {
    public static let tags: Set<String> = [T3ProjectMutation.tag, T3FolderBrowse.tag, T3ThreadSearch.tag, T3ThreadActions.archiveTag,
                                           T3VcsRefs.tag]
    public static let home = "/Users/fixture"
    /// `vcs.listRefs` for any Project folder: a repository on `main` (the
    /// default), a `release` branch, and `feature/notes` checked out in a worktree.
    public static func refs(root: String) -> T3JSON {
        func ref(_ name: String, current: Bool, isDefault: Bool, worktree: String?) -> T3JSON {
            .object(["name": .string(name), "current": .bool(current), "isDefault": .bool(isDefault),
                     "worktreePath": worktree.map(T3JSON.string) ?? .null])
        }
        return .object(["isRepo": .bool(true), "hasPrimaryRemote": .bool(true), "nextCursor": .null, "totalCount": .number(3),
                        "refs": .array([ref("main", current: true, isDefault: true, worktree: root),
                                        ref("release", current: false, isDefault: false, worktree: nil),
                                        ref("feature/notes", current: false, isDefault: false, worktree: root + "-notes")])])
    }
    /// Each folder's subfolders, by path. `.config` is hidden.
    public static let folders: [String: [String]] = [
        "/": ["Users"],
        "/Users": ["fixture"],
        home: [".config", "Code", "Documents"],
        home + "/.config": [],
        home + "/Code": ["cupola", "garden", "notes"],
        home + "/Code/cupola": [], home + "/Code/garden": [], home + "/Code/notes": [],
        home + "/Documents": [],
    ]
}

/// What the scripted server serves for the composer (the `composer`
/// ingredient), shaped after T3's records: Claude's commands and skills as T3
/// reads them for the Cupola folder (`workspaceSnapshots`), a small file tree
/// for `projects.searchEntries`, and attachment uploads: T3's
/// `attachments.createUploadUrl` and the computer's upload route, which
/// stages chunks and checks the whole file as the host does
/// (`clients/t3/cupola/modules/http-bridge/src/uploads.ts`).
public enum T3ComposerRecipe {
    public static let tags: Set<String> = [T3Composer.searchTag, T3Upload.mintTag, T3PageAsset.mintTag]

    /// The bytes T3 holds, by attachment ID, for `assets.createUrl` and the
    /// sealed fetch of its URL (fixture state shared with the app's fetch).
    final class Images: @unchecked Sendable {
        private let lock = NSLock()
        private var bytes: [String: (mime: String, data: Data)] = [:]
        func put(_ id: String, _ mime: String, _ data: Data) { lock.withLock { bytes[id] = (mime, data) } }
        func get(_ id: String) -> (mime: String, data: Data)? { lock.withLock { bytes[id] } }
    }
    static let images = Images()
    static let tokenPrefix = "/api/assets/fixture-image/"

    /// `assets.createUrl` for an uploaded attachment: its signed URL, else nil.
    public static func mint(_ payload: [String: Any]) -> [String: Any]? {
        guard let id = (payload["resource"] as? [String: Any])?["attachmentId"] as? String, images.get(id) != nil else { return nil }
        return ["relativeUrl": tokenPrefix + id, "expiresAt": 1893456000000]
    }

    /// The host's sealed answer for a minted image URL, else nil.
    public static func imageAnswer(path: String)
        -> (status: Int, contentType: String?, sha256: String?, errorCode: String?, body: Data)? {
        guard let sealed = T3Assets.sealedPath(tokenPrefix), path.hasPrefix(sealed) else { return nil }
        guard let image = images.get(String(path.dropFirst(sealed.count))) else {
            return (404, "application/json", nil, "asset_not_found", Data(#"{"error":"asset_not_found"}"#.utf8))
        }
        return (200, image.mime, ConversationFile.digest(image.data), nil, image.data)
    }
    public static let cwd = "/Users/fixture/Code/cupola"

    /// Claude's commands for the folder, in T3's order; `review` is also a
    /// skill and is listed once, as the skill.
    public static let slashCommands = [
        T3ServerProviderSlashCommand(description: "Review the current changes", name: "review"),
        T3ServerProviderSlashCommand(description: "Show the context window's use", name: "context"),
        T3ServerProviderSlashCommand(description: "Ask about the code without changing it",
                                     input: T3ServerProviderSlashCommandInput(hint: "question"), name: "ask"),
        T3ServerProviderSlashCommand(description: "Clear the conversation", name: "clear"),
    ]
    /// Its skills: two the owner can start, one the agent alone uses, one turned off.
    public static let skills = [
        T3ServerProviderSkill(description: "Review a diff for bugs", enabled: true, name: "review",
                              path: cwd + "/.claude/skills/review/SKILL.md", scope: "project",
                              shortDescription: "Review the diff for bugs"),
        T3ServerProviderSkill(description: "Write release notes from merged changes", enabled: true, name: "release-notes",
                              path: "/Users/fixture/.claude/skills/release-notes/SKILL.md", scope: "personal"),
        T3ServerProviderSkill(enabled: true, name: "internal-index", path: "/Users/fixture/.claude/skills/internal-index/SKILL.md",
                              userInvocable: false),
        T3ServerProviderSkill(enabled: false, name: "old-skill", path: "/Users/fixture/.claude/skills/old/SKILL.md"),
    ]

    /// The `providers` agents, Claude reading the Cupola folder.
    public static func providers() -> [T3ServerProvider] {
        T3FixtureRecipe.providers().map { provider in
            guard provider.instanceId == "claudeAgent" else { return provider }
            var claude = provider
            claude.slashCommands = [T3ServerProviderSlashCommand(description: "Show usage", name: "usage")]
            // The chats' own model (`thread(...)`), so a send isn't stopped as "no longer available".
            if var haiku = claude.models.last, !claude.models.contains(where: { $0.slug == "claude-haiku-4-5" }) {
                haiku.slug = "claude-haiku-4-5"; haiku.name = "Claude Haiku 4.5"; haiku.isDefault = nil
                claude.models.append(haiku)
            }
            claude.workspaceSnapshots = [T3ServerProviderWorkspaceSnapshot(
                checkedAt: "2030-01-01T00:03:00.000Z", cwd: cwd, skills: skills, slashCommands: slashCommands)]
            return claude
        }
    }

    /// The Cupola folder's files, as T3 lists entries (relative paths).
    public static let entries: [(path: String, kind: String)] = [
        ("README.md", "file"), ("Sources", "directory"), ("Sources/App", "directory"),
        ("Sources/App/Settings View.swift", "file"), ("Sources/App/Theme.swift", "file"),
        ("Sources/App/SettingsStore.swift", "file"), ("docs/design (draft).md", "file"),
    ]

    /// `projects.searchEntries`: entries whose path contains the query, case-insensitively.
    public static func search(_ payload: [String: Any]) -> [String: Any] {
        let query = (payload["query"] as? String ?? "").lowercased()
        let limit = payload["limit"] as? Int ?? 20
        let matched = entries.filter { query.isEmpty || $0.path.lowercased().contains(query) }
        return ["entries": matched.prefix(limit).map { ["path": $0.path, "kind": $0.kind] }, "truncated": matched.count > limit]
    }

    public struct Refusal: Error, Equatable { public let message: String }

    // MARK: Uploads

    /// One link T3 minted, and what the computer has staged for it.
    struct Pending {
        let type: String, name: String, mime: String, size: Int
        var staged = Data()
        var first: (total: Int, sha256: String, contentType: String)?
    }

    /// What the scripted T3 and the scripted computer hold between them:
    /// minted links, staged chunks, and a log for the driver.
    final class Uploads: @unchecked Sendable {
        private let lock = NSLock()
        private var pending: [String: Pending] = [:]
        private var minted = 0
        private var busyLeft: [String: Int] = [:]
        private(set) var done: [(name: String, mime: String, size: Int, sha256: String)] = []
        private(set) var refused: [String] = []
        func with<T>(_ body: (inout [String: Pending], inout Int, inout [String: Int]) -> T) -> T {
            lock.withLock { body(&pending, &minted, &busyLeft) }
        }
        func finish(_ id: String, _ entry: Pending, sha256: String) {
            lock.withLock { pending[id] = nil; done.append((entry.name, entry.mime, entry.size, sha256)) }
        }
        func refuse(_ code: String) { lock.withLock { refused.append(code) } }
        var log: (done: [(name: String, mime: String, size: Int, sha256: String)], refused: [String]) {
            lock.withLock { (done: done, refused: refused) }
        }
    }
    static let uploads = Uploads()
    static let uploadPrefix = "/api/attachments/upload/"

    /// Files the computer took for T3, in order, and the refusals it gave by code.
    public static var uploaded: [(name: String, mime: String, size: Int, sha256: String)] { uploads.log.done }
    public static var uploadRefusals: [String] { uploads.log.refused }

    /// A file whose name starts with this is answered `upload_busy` once
    /// (the computer holds four of the phone's uploads), then taken.
    public static let busyOncePrefix = "Busy-once"

    /// `attachments.createUploadUrl`, checked as T3's schema checks it
    /// (`AttachmentCreateUploadUrlInput`): an image is one of T3's four types
    /// within 10 MiB, a file is at most 50 MiB, and neither is empty.
    public static func mintUpload(_ payload: [String: Any]) -> Result<[String: Any], Refusal> {
        let type = payload["type"] as? String ?? "image"
        guard let name = payload["name"] as? String, !name.trimmingCharacters(in: .whitespaces).isEmpty, name.count <= 255,
              let mime = payload["mimeType"] as? String, !mime.isEmpty, mime.count <= 100,
              let size = payload["sizeBytes"] as? Int, size >= 1,
              type == "image" ? T3Composer.imageTypes.contains(mime) && size <= T3Upload.maxImageBytes
                              : type == "file" && size <= T3Upload.maxFileBytes
        else { return .failure(Refusal(message: "Invalid attachment upload request.")) }
        let id = uploads.with { pending, minted, busy -> String in
            minted += 1
            let id = "fixture-upload-\(minted)"
            pending[id] = Pending(type: type, name: name, mime: mime, size: size)
            if name.hasPrefix(busyOncePrefix), busy[name] == nil { busy[name] = 1 }
            return id
        }
        return .success(["attachmentId": id, "relativeUrl": uploadPrefix + id + "?sig=fixture&exp=1893456000000",
                         "expiresAt": 1893456000000])
    }

    /// The computer's answer to one chunk of an upload (`http.request` with
    /// `upload`): staged until whole, then checked (SHA-256, the format the
    /// type promises) and handed to T3, which checks it against what it minted.
    public static func uploadAnswer(path: String, chunk: Data, offset: Int, total: Int, sha256: String, contentType: String) -> T3Upload.Answer {
        func refusal(_ status: Int, _ code: String, staged: Int? = nil) -> T3Upload.Answer {
            uploads.refuse(code)
            return T3Upload.Answer(status: status, staged: staged, errorCode: code, body: Data(#"{"error":"\#(code)"}"#.utf8))
        }
        guard let sealed = T3Upload.sealedPath(uploadPrefix + "x"), path.hasPrefix(sealed.dropLast(1)) else { return T3Upload.Answer(status: 404) }
        let id = String(path.dropFirst(sealed.count - 1).split(separator: "?", maxSplits: 1).first ?? "")
        if total > T3Upload.maxFileBytes || chunk.count > T3Upload.chunkBytes { return refusal(413, "upload_too_large") }
        enum Step { case answer(T3Upload.Answer), busy, offset(Int), whole(Pending) }
        let step = uploads.with { pending, _, busy -> Step in
            guard var entry = pending[id] else { return .answer(T3Upload.Answer(status: 404)) }
            if offset == 0, let left = busy[entry.name], left > 0 { busy[entry.name] = left - 1; return .busy }
            // A first chunk naming another file starts over.
            if offset == 0, let first = entry.first, first != (total, sha256, contentType) { entry.staged = Data(); entry.first = nil }
            if entry.first == nil {
                guard offset == 0 else { return .offset(0) }
                entry.first = (total, sha256, contentType)
            }
            guard offset == entry.staged.count, let first = entry.first, first == (total, sha256, contentType) else { return .offset(entry.staged.count) }
            entry.staged.append(chunk)
            pending[id] = entry
            if entry.staged.count > total { pending[id]?.staged = Data(); pending[id]?.first = nil; return .answer(T3Upload.Answer(status: 413, errorCode: "upload_too_large")) }
            return entry.staged.count < total ? .answer(T3Upload.Answer(status: 202, staged: entry.staged.count)) : .whole(entry)
        }
        switch step {
        case .answer(let answer):
            if let code = answer.errorCode { uploads.refuse(code) }
            return answer
        case .busy: return refusal(429, "upload_busy")
        case .offset(let staged): return refusal(409, "upload_offset", staged: staged)
        case .whole(let entry):
            // The staged bytes are dropped after the post, whatever its answer.
            uploads.with { pending, _, _ in pending[id]?.staged = Data(); pending[id]?.first = nil }
            guard ConversationFile.digest(entry.staged) == sha256 else { return refusal(422, "upload_integrity") }
            guard matches(entry.staged, mime: contentType) else { return refusal(415, "upload_type_mismatch") }
            // T3's own checks of the link's file.
            guard contentType == entry.mime, entry.staged.count == entry.size else {
                return T3Upload.Answer(status: 400, body: Data("Attachment upload does not match its signed link.".utf8))
            }
            images.put(id, entry.mime, entry.staged)
            uploads.finish(id, entry, sha256: sha256)
            return T3Upload.Answer(status: 204)
        }
    }

    /// Whether `data` is the format `mime` promises, by its first bytes (`mime.ts`).
    static func matches(_ data: Data, mime: String) -> Bool {
        if mime == "image/gif" { return data.starts(with: Data("GIF87a".utf8)) || data.starts(with: Data("GIF89a".utf8)) }
        if mime == "image/webp" { return data.starts(with: Data("RIFF".utf8)) && data.dropFirst(8).starts(with: Data("WEBP".utf8)) }
        return (try? ConversationFile.validateContent(data, mime: mime)) != nil
    }
}

/// The `files` ingredient's folder: what `projects.listEntries`,
/// `projects.searchEntries` and `projects.readFile` answer for the
/// `workspace` chat's worktree. T3 lists one folder's children with
/// workspace-relative paths, refuses a file holding a NUL byte
/// (`binary_file`), and reads any other as text.
public enum T3FilesRecipe {
    public static let folder = "/Users/fixture/Code/cupola-onboarding"
    public static let tags: Set<String> = [T3Files.listTag, T3Files.searchTag, T3Files.readTag]
    /// Folders by path ("" is the top).
    public static let directories: Set<String> = ["", ".github", "Sources", "Sources/Onboarding", "docs", "assets"]
    /// Text files and their contents; `binary` T3 refuses.
    public static let texts: [String: String] = [
        ".gitignore": ".build/\nDerivedData/\n",
        ".github/ci.yml": "name: CI\non: push\n",
        "README.md": "# Cupola onboarding\n\nThree welcome screens for new people: **Pair**, **Chats** and **Projects**.\n\n- Plain words, one idea per screen\n- Short enough to read at a glance\n\nSee `docs/plan.md` for the schedule.\n",
        "Package.swift": "// swift-tools-version: 6.0\nimport PackageDescription\n\nlet package = Package(name: \"Onboarding\", targets: [.target(name: \"Onboarding\")])\n",
        "Sources/Onboarding/WelcomeView.swift": "import SwiftUI\n\nstruct WelcomeView: View {\n    var body: some View {\n        Text(\"Welcome to Cupola\")\n    }\n}\n",
        "Sources/Onboarding/Copy.strings": "\"welcome.title\" = \"Welcome to Cupola\";\n\"welcome.pair\" = \"Pair your computer\";\n",
        "docs/plan.md": "# Plan\n\n1. Draft the copy\n2. Check it for jargon\n3. Ship to testers\n",
    ]
    public static let binary: Set<String> = ["assets/hero.png", "assets/cache"]

    static func children(of directory: String) -> [[String: Any]] {
        let prefix = directory.isEmpty ? "" : directory + "/"
        func isChild(_ path: String) -> Bool {
            path.hasPrefix(prefix) && !path.isEmpty && !path.dropFirst(prefix.count).contains("/")
        }
        let folders = directories.filter(isChild).map { ["path": $0, "kind": "directory"] as [String: Any] }
        let files = (Set(texts.keys).union(binary)).filter(isChild).map { ["path": $0, "kind": "file"] as [String: Any] }
        // readdir order: not sorted, so the phone's own order shows.
        return (files + folders).sorted { ($0["path"] as! String).reversed().lexicographicallyPrecedes(($1["path"] as! String).reversed()) }
    }

    static func search(_ query: String, limit: Int) -> [[String: Any]] {
        let needle = query.lowercased()
        let all = directories.filter { !$0.isEmpty }.map { ($0, "directory") } + Set(texts.keys).union(binary).map { ($0, "file") }
        let hits = all.filter { $0.0.lowercased().contains(needle) }
            // Best first: a name match before a folder match, then the shorter path.
            .sorted { lhs, rhs in
                let l = (lhs.0 as NSString).lastPathComponent.lowercased().contains(needle)
                let r = (rhs.0 as NSString).lastPathComponent.lowercased().contains(needle)
                return l != r ? l : (lhs.0.count, lhs.0) < (rhs.0.count, rhs.0)
            }
        return hits.prefix(limit).map { ["path": $0.0, "kind": $0.1] }
    }
}

/// The `diffs` chat: two finished turns that changed files, T3's diffs of
/// them and the review of the chat's branch. The server checks each diff
/// request's turn counts and answers as T3 does (`answer(tag:payload:)`).
public enum T3DiffsRecipe {
    public static let folder = "/Users/fixture/Code/cupola-welcome"
    public static let branch = "feature/welcome-copy"
    /// The requests the server answers from this recipe.
    public static let tags: Set<String> = [T3Diffs.turnDiffTag, T3Diffs.fullThreadDiffTag, T3Diffs.branchCommitsTag,
                                           T3Diffs.diffPreviewTag, T3Diffs.fileContentsTag]

    /// The chats that carry this recipe: its own, and the route-era parent when both are served.
    public static let threads: Set<String> = [T3FixtureRecipe.IDs.diffsThread, T3FixtureRecipe.IDs.fixtureParent]

    static func thread() -> T3ThreadShell {
        var shell = T3FixtureRecipe.thread(T3FixtureRecipe.IDs.diffsThread, T3FixtureRecipe.IDs.cupolaProject,
                                           "Polish the welcome copy", minute: 18,
                                           reply: "The welcome screen reads shorter now, and the guide explains each step.")
        carry(&shell)
        return shell
    }

    /// Two turns, on the recipe's branch in its folder (which selects its projection).
    static func carry(_ shell: inout T3ThreadShell) {
        shell.itemCount = 6
        shell.visibleItemCount = 6
        shell.branch = branch
        shell.worktreePath = folder
    }

    /// Each turn's files, as T3's checkpoint summaries count them.
    public static let turnFiles: [[T3CheckpointFileSummary]] = [
        [T3CheckpointFileSummary(additions: 3, deletions: 2, kind: "modified", path: "Sources/Onboarding/WelcomeView.swift"),
         T3CheckpointFileSummary(additions: 2, deletions: 2, kind: "modified", path: "Sources/Onboarding/Copy.strings")],
        [T3CheckpointFileSummary(additions: 2, deletions: 1, kind: "modified", path: "Sources/Onboarding/WelcomeView.swift"),
         T3CheckpointFileSummary(additions: 4, deletions: 0, kind: "added", path: "docs/onboarding.md")],
    ]

    /// The two turns with a ready checkpoint each (turn counts 1 and 2), and
    /// each turn's checkpoint line, which the timeline folds into "Changed N files".
    static func projection(_ shell: T3ThreadShell) -> T3ThreadProjection {
        var projection = T3FixtureRecipe.turnsProjection(shell)
        let id = shell.id, at = T3FixtureRecipe.time(minute: 19)
        let scope = "scope:\(id):root"
        projection.checkpointScopes = [T3CheckpointScope(advancesAppRunCount: true, createdAt: at, cwd: folder, id: scope,
                                                         kind: .rootRun, nodeId: "node:\(id)", ordinalWithinParent: 0,
                                                         threadId: id)]
        projection.checkpoints = turnFiles.enumerated().map { index, files in
            T3Checkpoint(appRunOrdinal: index + 1, capturedAt: at, files: files, id: "checkpoint:\(id):\(index + 1)",
                         nodeId: "node:\(id)", ordinalWithinScope: index + 1, ref: "refs/t3/checkpoints/\(index + 1)",
                         runId: "run:\(id):\(index + 1)", scopeId: scope, status: .ready, threadId: id)
        }
        for (index, files) in turnFiles.enumerated() {
            let run = "run:\(id):\(index + 1)"
            let line = T3TurnItem.checkpoint(T3TurnItemCheckpoint(
                checkpointId: "checkpoint:\(id):\(index + 1)", completedAt: at, files: files, id: "item:\(id):checkpoint-\(index + 1)",
                ordinal: (index + 1) * 10 + 5, runId: run, scopeId: scope, startedAt: at, status: .completed, threadId: id,
                type: "checkpoint", updatedAt: at))
            let end = projection.turnItems.lastIndex { $0.key?.runId == run }.map { $0 + 1 } ?? projection.turnItems.count
            projection.turnItems.insert(line, at: end)
        }
        projection.visibleTurnItems = projection.turnItems.enumerated().map { position, item in
            T3ThreadProjectionVisibleTurnItemsItem(item: item, position: position, sourceItemId: item.key?.id ?? "",
                                                   sourceThreadId: id, visibility: .local)
        }
        return projection
    }

    // MARK: Diffs

    static let welcomeTurn1 = """
    diff --git a/Sources/Onboarding/WelcomeView.swift b/Sources/Onboarding/WelcomeView.swift
    index 3f2a1c0..8b9d4e2 100644
    --- a/Sources/Onboarding/WelcomeView.swift
    +++ b/Sources/Onboarding/WelcomeView.swift
    @@ -12,9 +12,10 @@ struct WelcomeView: View {
         var body: some View {
             VStack(alignment: .leading, spacing: 16) {
    -            Text("Welcome to Cupola, the place for all of your agent conversations")
    -                .font(.title)
    +            Text("Welcome to Cupola")
    +                .font(.largeTitle.bold())
    +            Text("Your agents, one conversation each.")
                 Button("Get started", action: start)
                     .buttonStyle(.borderedProminent)
             }
             .padding()
    """
    static let copyTurn1 = """
    diff --git a/Sources/Onboarding/Copy.strings b/Sources/Onboarding/Copy.strings
    index 9a01b33..c4e7d10 100644
    --- a/Sources/Onboarding/Copy.strings
    +++ b/Sources/Onboarding/Copy.strings
    @@ -1,4 +1,4 @@
    -"welcome.title" = "Welcome to Cupola, the place for all of your agent conversations";
    -"welcome.start" = "Let's get started!";
    +"welcome.title" = "Welcome to Cupola";
    +"welcome.start" = "Get started";
     "pairing.title" = "Pair your computer";
     "pairing.body" = "Scan the code on your computer.";
    """
    static let welcomeTurn2 = """
    diff --git a/Sources/Onboarding/WelcomeView.swift b/Sources/Onboarding/WelcomeView.swift
    index 8b9d4e2..e15c7a9 100644
    --- a/Sources/Onboarding/WelcomeView.swift
    +++ b/Sources/Onboarding/WelcomeView.swift
    @@ -14,7 +14,8 @@ struct WelcomeView: View {
                 Text("Welcome to Cupola")
                     .font(.largeTitle.bold())
    -            Text("Your agents, one conversation each.")
    +            Text("Your agents, one conversation each.")
    +                .foregroundStyle(.secondary)
                 Button("Get started", action: start)
                     .buttonStyle(.borderedProminent)
             }
    """
    static let guideTurn2 = """
    diff --git a/docs/onboarding.md b/docs/onboarding.md
    new file mode 100644
    index 0000000..5d1f0b7
    --- /dev/null
    +++ b/docs/onboarding.md
    @@ -0,0 +1,4 @@
    +# Onboarding
    +
    +1. Welcome: what Cupola is, in one line.
    +2. Pairing: scan the code on your computer.
    """
    static let welcomeWhole = """
    diff --git a/Sources/Onboarding/WelcomeView.swift b/Sources/Onboarding/WelcomeView.swift
    index 3f2a1c0..e15c7a9 100644
    --- a/Sources/Onboarding/WelcomeView.swift
    +++ b/Sources/Onboarding/WelcomeView.swift
    @@ -12,9 +12,11 @@ struct WelcomeView: View {
         var body: some View {
             VStack(alignment: .leading, spacing: 16) {
    -            Text("Welcome to Cupola, the place for all of your agent conversations")
    -                .font(.title)
    +            Text("Welcome to Cupola")
    +                .font(.largeTitle.bold())
    +            Text("Your agents, one conversation each.")
    +                .foregroundStyle(.secondary)
                 Button("Get started", action: start)
                     .buttonStyle(.borderedProminent)
             }
             .padding()
    """
    static let stringsWorking = """
    diff --git a/Sources/Onboarding/Strings.swift b/Sources/Onboarding/Strings.swift
    index 41aa0c2..7f3e9d1 100644
    --- a/Sources/Onboarding/Strings.swift
    +++ b/Sources/Onboarding/Strings.swift
    @@ -3,6 +3,7 @@ enum Strings {
         static let welcomeTitle = String(localized: "welcome.title")
         static let welcomeStart = String(localized: "welcome.start")
    +    static let welcomeSubtitle = String(localized: "welcome.subtitle")
         static let pairingTitle = String(localized: "pairing.title")
         static let pairingBody = String(localized: "pairing.body")
     }
    """
    static let welcomeWorking = """
    diff --git a/Sources/Onboarding/WelcomeView.swift b/Sources/Onboarding/WelcomeView.swift
    index e15c7a9..0aa4b1f 100644
    --- a/Sources/Onboarding/WelcomeView.swift
    +++ b/Sources/Onboarding/WelcomeView.swift
    @@ -16,6 +16,6 @@ struct WelcomeView: View {
    -            Text("Your agents, one conversation each.")
    +            Text(Strings.welcomeSubtitle)
                     .foregroundStyle(.secondary)
                 Button("Get started", action: start)
                     .buttonStyle(.borderedProminent)
             }
             .padding()
    """

    /// The answer T3 gives `turn` (1 or 2), or nil for a range T3 has no checkpoints for.
    public static func turnDiff(from: Int, to: Int) -> String? {
        switch (from, to) {
        case (0, 1): [welcomeTurn1, copyTurn1].joined(separator: "\n")
        case (1, 2): [welcomeTurn2, guideTurn2].joined(separator: "\n")
        case (0, 2): fullDiff
        case let (a, b) where a == b && b <= 2: ""
        default: nil
        }
    }
    public static let fullDiff = [welcomeWhole, copyTurn1, guideTurn2].joined(separator: "\n")

    // MARK: Review

    public static let commits = T3Diffs.BranchCommits(commits: [
        .init(sha: "c3a91f4e8d2b7a6051c4e9f3b2d1a0e8f7c6b5a4", subject: "Add the onboarding guide", committedAt: T3FixtureRecipe.time(minute: 19)),
        .init(sha: "9b2e7d6c5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d", subject: "Shorten the welcome title", committedAt: T3FixtureRecipe.time(minute: 18)),
        .init(sha: "4f1e0d9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e", subject: "Start the welcome copy branch", committedAt: T3FixtureRecipe.time(minute: 17)),
    ], truncated: false)

    static func source(_ kind: T3Diffs.SourceKind, id: String, title: String, subject: String? = nil, base: String?,
                       head: String?, diff: String, truncated: Bool = false, files: [T3Diffs.FileStat]? = nil) -> T3Diffs.Source {
        T3Diffs.Source(id: id, kind: kind, title: title, commitSubject: subject, baseRef: base, headRef: head, diff: diff,
                       diffHash: "sha256:" + String(diff.utf8.count), truncated: truncated, files: files)
    }

    /// Uncommitted work: WelcomeView.swift with its patch, and Strings.swift,
    /// which T3 counted but cut from the diff (the phone asks for it alone).
    public static let workingTree = source(.workingTree, id: "working-tree", title: "Uncommitted changes", base: "HEAD", head: nil,
                                           diff: welcomeWorking, truncated: true, files: [
                                               .init(path: "Sources/Onboarding/WelcomeView.swift", additions: 1, deletions: 1),
                                               .init(path: "Sources/Onboarding/Strings.swift", additions: 1, deletions: 0),
                                           ])
    public static let branchRange = source(.branchRange, id: "branch-range", title: "Changes from main", base: "main", head: branch,
                                           diff: fullDiff)

    static func commitSource(_ sha: String) -> T3Diffs.Source? {
        guard let commit = commits.commits.first(where: { $0.sha == sha }) else { return nil }
        let diff = switch commit.subject {
        case "Add the onboarding guide": guideTurn2
        case "Shorten the welcome title": [welcomeTurn1, copyTurn1].joined(separator: "\n")
        default: welcomeTurn2
        }
        return source(.commit, id: "commit:" + sha, title: commit.subject, subject: commit.subject, base: sha + "^", head: sha, diff: diff)
    }

    /// WelcomeView.swift before and after the branch.
    public static let welcomeBefore = """
    import SwiftUI

    struct WelcomeView: View {
        let start: () -> Void

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                Text("Welcome to Cupola, the place for all of your agent conversations")
                    .font(.title)
                Button("Get started", action: start)
                    .buttonStyle(.borderedProminent)
            }
            .padding()
        }
    }

    """
    public static let welcomeAfter = """
    import SwiftUI

    struct WelcomeView: View {
        let start: () -> Void

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                Text("Welcome to Cupola")
                    .font(.largeTitle.bold())
                Text(Strings.welcomeSubtitle)
                    .foregroundStyle(.secondary)
                Button("Get started", action: start)
                    .buttonStyle(.borderedProminent)
            }
            .padding()
        }
    }

    """

    /// T3's answer to one of `tags`: a JSON value, or a typed failure as
    /// T3 sends it (`_tag`, `message`).
    public static func answer(tag: String, payload: [String: Any]) -> Result<Data, T3FixtureFailure> {
        func encode(_ value: some Encodable) -> Result<Data, T3FixtureFailure> {
            .success((try? JSONEncoder().encode(value)) ?? Data("null".utf8))
        }
        let thread = payload["threadId"] as? String
        switch tag {
        case T3Diffs.turnDiffTag, T3Diffs.fullThreadDiffTag:
            let to = payload["toTurnCount"] as? Int ?? -1
            let from = tag == T3Diffs.fullThreadDiffTag ? 0 : payload["fromTurnCount"] as? Int ?? -1
            let error = tag == T3Diffs.turnDiffTag ? "OrchestrationGetTurnDiffError" : "OrchestrationGetFullThreadDiffError"
            guard let thread, threads.contains(thread), let diff = turnDiff(from: from, to: to) else {
                return .failure(.init(tag: error, message: "Turn diff range exceeds available checkpoints."))
            }
            return encode(T3Diffs.DiffResult(threadId: thread, fromTurnCount: from, toTurnCount: to, diff: diff))
        case T3Diffs.branchCommitsTag:
            guard payload["cwd"] as? String == folder else { return .failure(.init(tag: "VcsError", message: "Not a Git repository.")) }
            return encode(commits)
        case T3Diffs.diffPreviewTag:
            guard payload["cwd"] as? String == folder else { return .failure(.init(tag: "VcsError", message: "Not a Git repository.")) }
            var sources: [T3Diffs.Source]
            if let sha = payload["commitSha"] as? String {
                sources = commitSource(sha).map { [$0] } ?? []
            } else {
                switch payload["sourceKind"] as? String {
                case "working-tree": sources = [workingTree]
                case "branch-range": sources = [branchRange]
                default: sources = [workingTree, branchRange]
                }
            }
            if let file = payload["file"] as? [String: Any], let path = file["path"] as? String {
                // One file's patch: what the source left out.
                sources = sources.map { source in
                    let patch = path == "Sources/Onboarding/Strings.swift" ? stringsWorking
                        : T3Diffs.files(source.diff).first { $0.path == path }?.patch ?? ""
                    return T3FixtureRecipe.diffSource(source, diff: patch)
                }
            }
            return encode(T3Diffs.Preview(cwd: folder, generatedAt: T3FixtureRecipe.time(minute: 20), sources: sources))
        case T3Diffs.fileContentsTag:
            guard payload["cwd"] as? String == folder else { return .failure(.init(tag: "VcsError", message: "Not a Git repository.")) }
            if payload["newPath"] as? String == "Sources/Onboarding/WelcomeView.swift" {
                return encode(T3Diffs.FileContents(oldContents: welcomeBefore, newContents: welcomeAfter))
            }
            return .failure(.init(tag: "GitCommandError", message: "git show failed for this file."))
        default:
            return .failure(.init(tag: "Unknown", message: "Unknown request tag: \(tag)"))
        }
    }
}

/// A typed failure the scripted server answers with.
public struct T3FixtureFailure: Error, Sendable {
    public let tag: String
    public let message: String
}

extension T3FixtureRecipe {
    static func diffSource(_ source: T3Diffs.Source, diff: String) -> T3Diffs.Source {
        T3Diffs.Source(id: source.id, kind: source.kind, title: source.title, commitSubject: source.commitSubject,
                       baseRef: source.baseRef, headRef: source.headRef, diff: diff, diffHash: source.diffHash,
                       truncated: false, files: nil)
    }
}

#endif

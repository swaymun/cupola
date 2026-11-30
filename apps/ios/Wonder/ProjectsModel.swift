import SwiftUI
import WonderPairing

/// Projects on one paired Mac. Requests are fenced by the connection scope so a
/// late response from a replaced pairing or another Mac is never applied.
@MainActor final class ProjectLibrary: ObservableObject {
    private weak var model: ConnectionModel?
    /// Shared by every computer library; one phone-local document, never a host setting.
    let sidebarOrder = SidebarOrderStore.shared
    private func observeOrderMembership() {
        guard matchesCurrentConnection, let host = model?.connection?.credential.hostInstallationId else { return }
        sidebarOrder.observe([SidebarHostProjects(hostID: host, name: "", isOnline: true,
            supportsProjects: supportsProjects, projects: projects, threads: threads, pinned: pinned)])
    }
    /// nil until the Mac first answers, then true.
    @Published private(set) var supportsProjects: Bool?
    @Published private(set) var projects: [ProjectSummary] = [] { didSet { observeOrderMembership() } }
    @Published private(set) var includeWorktrees: Bool?
    @Published private(set) var savingWorktrees = false
    @Published private(set) var worktreesFailure: String?
    private var worktreesRevision = 0
    /// Whether the computer continues work by itself; nil until it answers or
    /// on hosts without it.
    @Published private(set) var continuation: ContinuationSettings?
    @Published private(set) var savingContinuation = false
    @Published private(set) var continuationFailure: String?
    private var continuationRevision = 0
    /// Conversations whose scheduled resume is being cancelled.
    @Published private(set) var cancellingResume: Set<String> = []
    @Published private(set) var resumeFailures: [String: String] = [:]
    @Published private(set) var families: [ProjectFamilyAvailability] = []
    @Published private(set) var threads: [String: ProjectThreadsState] = [:] { didSet { noteMacPermissionWaits(); observeOrderMembership() } }
    @Published private(set) var details: [String: ProjectConversationDetail] = [:]
    /// This Mac's chat detail per provider. The Mac owns it; this is its last
    /// answer, kept in the offline cache so a saved conversation still shows it.
    @Published private(set) var chatDetail: ChatDetailSettings?
    @Published private(set) var loadingProjects = false
    /// The host accepts Claude approval modes and plan mode.
    /// The Mac can open a terminal in a Project conversation's folder.
    @Published private(set) var supportsTerminal = false
    @Published private(set) var supportsModes = false
    @Published private(set) var supportsArchive = false
    @Published private(set) var supportsDelete = false
    /// The Mac deletes a Project's Cupola copy: its chats go, its folders and agent history stay.
    @Published private(set) var supportsProjectDelete = false
    /// The Mac archives Claude Code threads in Wonder and lists archived threads.
    @Published private(set) var supportsArchiveList = false
    /// Pinned threads across this Mac's included projects.
    @Published private(set) var pinned: [PinnedProjectThread] = [] { didSet { noteMacPermissionWaits(); observeOrderMembership() } }
    /// Conversations last listed as waiting on a macOS dialog.
    private var macPermissionWaits: Set<String> = []
    /// Conversations the Mac reported gone while a saved copy was still open.
    @Published private(set) var unavailable: Set<String> = []
    // Detail and history load independently. A late detail response must not
    // erase a history 404; only a successful history read can do that.
    private var unavailableHistory: Set<String> = []
    private var unavailableDetails: Set<String> = []
    func historyNotFound(_ conversation: String) {
        unavailableHistory.insert(conversation)
        unavailable.insert(conversation)
    }
    func historyLoaded(_ conversation: String) {
        if unavailableHistory.remove(conversation) != nil, !unavailableDetails.contains(conversation) { unavailable.remove(conversation) }
    }
    /// An explicit unread action stays unread until the owner opens the thread
    /// again, even when its conversation is still visible beside an iPad sidebar.
    @Published private(set) var manuallyUnread: Set<String> = []
    /// Library working-status refresh only; each Project owns its thread-page failures.
    @Published private(set) var partial: [ProjectPartialFailure] = []
    /// Settled chats T3 counted but has not sent yet; the Settled shelf reads them a page at a time.
    @Published private(set) var olderSettled = SidebarOlderSettled()
    @Published var failure: String?
    /// Model catalog for project composer settings, per connection scope.
    @Published var options: AgentOptions?
    /// On a computer that serves T3: the agents it offers for a new chat,
    /// from T3's server config. Nil until read (and on other computers).
    @Published private(set) var t3Providers: T3ProviderCatalog?
    /// T3's providers couldn't be read and none were read before.
    @Published private(set) var t3ProvidersUnreadable = false
    /// The agents of T3's chats, kept so a provider list read later merges with them.
    private var t3ChatFamilies: [AgentFamily] = []
    var widgetSnapshotChanged: (() -> Void)?
    var owner: ConnectionModel? { model }
    /// A replaced pairing cannot render the previous connection’s catalog.
    var matchesCurrentConnection: Bool { scope == model?.assignmentScope }
    private var scope: String?
    private var threadTasks: [String: Task<Void, Never>] = [:]
    /// A first-page read may have started before a prepare-only conversation was created.
    private var createdDuringThreadRead: [String: Set<String>] = [:]
    /// Projects whose Show more waits for a refresh already reading them.
    private var pendingMore: Set<String> = []
    /// Consecutive answers per Project that came back while the Mac was
    /// still reading a provider; reset by a complete answer.
    private var stillReadingAnswers: [String: Int] = [:]
    /// The automatic re-read after a still-reading answer, per Project.
    private var continuations: [String: Task<Void, Never>] = [:]
    private var refreshTask: Task<Void, Never>?
    private var refreshID: UUID?
    /// Newest first; bounded so saved history stays small (see `retainedConversationIDs`).
    private var recentlyOpened = RecentlyOpenedConversations()
    /// Bumped by every local pin change so an older refresh cannot undo it.
    private var pinRevision = 0
    /// Bumped when a Project is saved, so a catalog read that began earlier
    /// cannot put the old hide/show or pin state back.
    private var projectSaveRevision = 0
    private var pendingPins: [String: Bool] = [:]
    /// A response begun before a successful archive cannot put that row back.
    private var archivedReferences: Set<String> = []
    private var detailRevisions: [String: Int] = [:]
    private var updatingDetails: Set<String> = []
    /// Fences older catalog/detail reads and automatic acknowledgements against
    /// an explicit read-status change, independently of pin changes.
    private var readRevisions: [String: Int] = [:]
    #if WONDER_DIAGNOSTICS
    private var previewFilesDetail: ProjectConversationDetail?
    private var previewFilesScope: String?
    func installPreviewFilesConversation(_ detail: ProjectConversationDetail) {
        previewFilesDetail = detail
        previewFilesScope = model?.assignmentScope
        details[detail.conversationId] = detail
    }
    #endif
    #if DEBUG || WONDER_DIAGNOSTICS
    /// The provider records a synthetic preview's Mac sends; previews never refresh Projects.
    func installPreviewFamilies(_ records: [ProjectFamilyAvailability]) {
        families = records
    }
    #endif

    init(model: ConnectionModel) {
        self.model = model
        scope = model.assignmentScope
        restoreCache()
        installPreviewFilesProject()
    }

    private func installPreviewFilesProject() {
        #if WONDER_DIAGNOSTICS
        if model?.previewMode == true && (ProcessInfo.processInfo.arguments.contains("-project-files-preview") ||
            ProcessInfo.processInfo.arguments.contains("-project-files-conversation-preview")) {
            // A read-only new-chat destination for the Files UI fixture.
            supportsProjects = true
            var folders = [ProjectFolder(id: "preview-folder", path: "/preview", name: "Preview",
                                         isPrimary: true, isAvailable: true)]
            if ProcessInfo.processInfo.arguments.contains("-project-files-multiple-folders-preview") {
                folders.append(ProjectFolder(id: "second-folder", path: "/second", name: "Second",
                                             isPrimary: false, isAvailable: true))
            }
            projects = [ProjectSummary(id: "preview-project", name: "Preview project", folders: folders)]
        }
        if model?.previewMode == true, DiagnosticTerminalTransport.enabled { supportsTerminal = true }
        if previewFilesScope == model?.assignmentScope, let previewFilesDetail {
            details[previewFilesDetail.conversationId] = previewFilesDetail
        }
        #endif
    }

    /// Refreshes write through this: @Published emits on every assignment, so
    /// an unchanged catalog, flag or page must leave the value alone.
    private func setIfChanged<Value: Equatable>(_ path: ReferenceWritableKeyPath<ProjectLibrary, Value>, _ value: Value) {
        if self[keyPath: path] != value { self[keyPath: path] = value }
    }

    var includedProjects: [ProjectSummary] { SidebarProjection.sorted(projects.filter(\.isIncluded)) }

    func isAvailable(_ family: AgentFamily) -> Bool {
        families.first { $0.family == family }?.available ?? false
    }

    /// A new chat may start on `family` by default: offered, listed and not signed out.
    func isStartable(_ family: AgentFamily) -> Bool {
        families.lists(family) && isAvailable(family) && families.first { $0.family == family }?.signedOut != true
    }

    /// What `family` offers on this Mac; views gate features on this record.
    func capabilities(_ family: AgentFamily) -> ProviderCapabilities {
        families.capabilities(for: family)
    }

    private func fenced() -> String? {
        guard let model, !model.accessEnded, model.connection != nil else { return nil }
        let current = model.assignmentScope
        if scope != current {
            // A different pairing or Mac: nothing from the previous scope applies.
            scope = current
            threadTasks.values.forEach { $0.cancel() }
            refreshTask?.cancel(); refreshTask = nil; refreshID = nil
            threadTasks = [:]
            pendingMore = []
            continuations.values.forEach { $0.cancel() }; continuations = [:]; stillReadingAnswers = [:]
            createdDuringThreadRead = [:]
            includeWorktrees = nil; savingWorktrees = false; worktreesFailure = nil
            continuation = nil; savingContinuation = false; continuationFailure = nil
            cancellingResume = []; resumeFailures = [:]
            projects = []; families = []; loadingProjects = false; failure = nil; partial = []
            threads = [:]; details = [:]; supportsProjects = nil; options = nil; chatDetail = nil
            t3Providers = nil; t3ProvidersUnreadable = false; t3ChatFamilies = []
            supportsTerminal = false; supportsModes = false; supportsArchive = false; supportsArchiveList = false; pinned = []; unavailable = []; unavailableHistory = []; unavailableDetails = []; manuallyUnread = []; recentlyOpened = RecentlyOpenedConversations()
            supportsDelete = false; supportsProjectDelete = false
            archivedReferences = []
            pendingPins = [:]; detailRevisions = [:]; updatingDetails = []; readRevisions = [:]
            restoreCache()
            installPreviewFilesProject()
        }
        return current
    }

    private func isCurrent(_ expected: String) -> Bool {
        scope == expected && model?.assignmentScope == expected && model?.accessEnded == false && !Task.isCancelled
    }

    /// T3's chat list stream keeps Projects and threads current (`installT3`),
    /// so a refresh has only the open chat's detail to settle.
    func refresh(refreshVisibleDetail: Bool = true) async {
        guard let expected = fenced(), isCurrent(expected), refreshVisibleDetail,
              let current = model?.selectedChat, model?.isProject(current) == true else { return }
        await refreshDetail(current.id)
    }

    /// Event-driven list reads never reload an unrelated open chat's detail.
    /// Unknown/newly running chats and pins need the catalog for discovery;
    /// known rows need only their affected Project pages.
    func refreshEventRows(_ conversations: Set<String>, discover: Bool) async {
        guard let expected = fenced() else { return }
        var affected: Set<String> = []
        var needsCatalog = discover || conversations.isEmpty
        for id in conversations {
            if pinned.contains(where: { $0.thread.conversationId == id }) { needsCatalog = true }
            if let project = details[id]?.projectId ?? threads.first(where: {
                $0.value.threads.contains(where: { $0.conversationId == id })
            })?.key {
                affected.insert(project)
                if threads[project] == nil { needsCatalog = true }
            }
            else { needsCatalog = true }
        }
        // A direct foreground read may already own the catalog or pages.
        // Wait for those reads, then start this event's pass; joining an older
        // page alone could miss the update that requested this refresh.
        if let task = refreshTask {
            let id = refreshID
            await task.value
            guard isCurrent(expected) else { return }
            if refreshID == id { refreshTask = nil; refreshID = nil }
        }
        let previousPages = needsCatalog ? Array(threadTasks.values) : affected.compactMap { threadTasks[$0] }
        for task in previousPages { await task.value }
        guard isCurrent(expected) else { return }
        if needsCatalog { await refresh(refreshVisibleDetail: false) }
        guard isCurrent(expected) else { return }
        for project in affected where threads[project] != nil { loadThreads(project) }
        // Catalog reads start loaded pages too. Keep those reads in this pass,
        // so a notice during a page read receives a trailing refresh.
        let tasks = needsCatalog ? Array(threadTasks.values) : affected.compactMap { threadTasks[$0] }
        for task in tasks { await task.value }
    }

    /// The sidebar from T3's shell (`T3Projection.catalog`), in place of the
    /// catalog, thread-page and detail reads: T3 sends the whole list and
    /// every later change, so nothing here pages or polls.
    func installT3(_ catalog: T3Projection.Catalog) {
        guard let model, fenced() != nil else { return }
        let host = model.connection?.credential.hostInstallationId
        setIfChanged(\.supportsProjects, true)
        // T3 opens a thread's shell in its folder (`T3Terminal`).
        setIfChanged(\.supportsTerminal, true)
        // Each chat's own Show choice is kept on this device for this computer.
        if let host {
            let chats = PhoneChatDetail.chats(host: host)
            if chatDetail?.chats != chats { chatDetail = ChatDetailSettings(providers: chatDetail?.providers ?? [], chats: chats) }
        }
        // T3 renames, pins, archives, deletes and lists archived chats one at a
        // time (`T3ThreadActions`), and removes Projects (`projects.mutate`).
        setIfChanged(\.supportsDelete, true)
        setIfChanged(\.supportsProjectDelete, true)
        setIfChanged(\.supportsArchive, true)
        setIfChanged(\.supportsArchiveList, true)
        let removed = Set(projects.map(\.id)).subtracting(catalog.projects.map(\.id))
        if let host, !removed.isEmpty { sidebarOrder.removeProjects(host: host, ids: removed) }
        setIfChanged(\.projects, catalog.projects)
        t3ChatFamilies = catalog.families
        setIfChanged(\.families, t3Families())
        setIfChanged(\.partial, [])
        setIfChanged(\.olderSettled, SidebarOlderSettled(unread: catalog.olderSettled, loading: catalog.olderSettledLoading,
                                                         failed: catalog.olderSettledFailed))
        if let host { sidebarOrder.reconcilePinned(host: host, threads: catalog.pinned.map(\.thread)) }
        setIfChanged(\.pinned, catalog.pinned)
        for (project, rows) in catalog.threads {
            var state = ProjectThreadsState()
            state.threads = rows
            state.hasLoaded = true
            if let host { sidebarOrder.reconcileThreads(host: host, project: project, state: state) }
            setIfChanged(\.threads[project], state)
        }
        for project in threads.keys where catalog.threads[project] == nil { threads[project] = nil }
        // A chat archived here leaves T3's live list; its detail stays so an open chat still reads as archived.
        var nextDetails = catalog.details
        for (id, detail) in details where nextDetails[id] == nil && detail.isArchived == true { nextDetails[id] = detail }
        setIfChanged(\.details, nextDetails)
        let gone = unavailable.subtracting(unavailableHistory)
        if !gone.isEmpty { unavailable.subtract(gone); unavailableDetails = [] }
        setIfChanged(\.failure, nil)
        if loadingProjects { loadingProjects = false }
        saveCache(refreshed: true)
    }

    /// T3's providers first, in its order; an agent only a chat names is
    /// listed after them, chosen only when T3 has not said otherwise.
    private func t3Families() -> [ProjectFamilyAvailability] {
        guard let t3Providers else {
            return t3ChatFamilies.map { ProjectFamilyAvailability(family: $0, available: true, capabilities: .t3) }
        }
        return t3Providers.providers.map { provider in
            // Usage shows for an agent T3 reads account limits for (`T3UsageLimits`).
            var capabilities = ProviderCapabilities.t3
            capabilities.usageLimits = provider.usageLimits != nil
            return ProjectFamilyAvailability(family: provider.family, available: provider.isAvailable, capabilities: capabilities)
        } + t3ChatFamilies.filter { t3Providers.provider($0) == nil }.map {
            ProjectFamilyAvailability(family: $0, available: false, capabilities: .t3)
        }
    }

    func installT3Providers(_ catalog: T3ProviderCatalog) {
        guard fenced() != nil else { return }
        setIfChanged(\.t3Providers, catalog)
        setIfChanged(\.t3ProvidersUnreadable, false)
        setIfChanged(\.options, catalog.options)
        setIfChanged(\.families, t3Families())
    }

    func t3ProvidersFailed() {
        guard fenced() != nil, t3Providers == nil else { return }
        setIfChanged(\.t3ProvidersUnreadable, true)
    }

    /// First page on expansion, then explicit Show more. Identical requests
    /// share one task; a replaced connection cancels them.
    /// Nothing to read: T3's chat list carries every thread of every Project
    /// (`installT3`). The sidebar's retry and Show more rows that call this
    /// can no longer appear; removing them with `SidebarProjection`'s paging
    /// is its own change.
    func loadThreads(_ projectID: String, more: Bool = false) {}

    func project(_ id: String) -> ProjectSummary? { projects.first { $0.id == id } }

    func upsert(_ project: ProjectSummary) {
        projectSaveRevision += 1
        if let index = projects.firstIndex(where: { $0.id == project.id }) { projects[index] = project }
        else { projects.insert(project, at: 0) }
        saveCache()
    }

    func createProject(requestID: String, name: String, folders: [String], primaryIndex: Int) async throws -> ProjectSummary {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        if model.t3Active {
            // A T3 Project is one folder: the primary one.
            guard folders.indices.contains(primaryIndex) else { throw PairingFailure.response(422) }
            return try await t3Create(requestID: requestID, name: name, folder: folders[primaryIndex], createFolder: false, scope: scope)
        }
        throw PairingFailure.missingIdentity
    }

    /// Creates an empty folder named `name` in `parent` (the Mac's home folder
    /// when nil) and a project for it. A retry with the same request reuses it.
    func createProject(requestID: String, name: String, newFolderParent parent: String?) async throws -> ProjectSummary {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        if model.t3Active {
            // No parent is the computer's home folder, as T3 resolves "~".
            let base: String
            if let parent { base = parent } else { base = try await model.t3Folders(nil, showHidden: false).path }
            guard isCurrent(scope) else { throw CancellationError() }
            let folder = (base.hasSuffix("/") ? base : base + "/") + name
            return try await t3Create(requestID: requestID, name: name, folder: folder, createFolder: true, scope: scope)
        }
        throw PairingFailure.missingIdentity
    }

    /// `projects.mutate` create. The Project's ID follows the request, so a
    /// retry after a lost answer names the same Project; T3 refuses it as a
    /// duplicate, and the chat list already shows it.
    private func t3Create(requestID: String, name: String, folder: String, createFolder: Bool, scope: String) async throws -> ProjectSummary {
        guard let model else { throw PairingFailure.response(401) }
        let projectId = T3ProjectMutation.projectId(requestId: requestID)
        let result = try await model.t3Call(T3ProjectMutation.tag, payload: T3ProjectMutation.create(
            commandId: "cupola:project-create:" + requestID, projectId: projectId, title: name, workspaceRoot: folder,
            createFolder: createFolder), as: T3ProjectMutation.Result.self)
        guard isCurrent(scope) else { throw CancellationError() }
        // The chat list holds it from here, so a list published before T3's own delta keeps it
        // (without it, New chat fell back to an older Project and stayed there).
        model.t3Adopt(created: result.shell)
        let created = result.summary(keeping: nil)
        upsert(created)
        return created
    }

    func update(_ projectID: String, fields: [String: Any]) async throws -> ProjectSummary {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        if model.t3Active {
            guard let current = project(projectID) else { throw PairingFailure.response(404) }
            let title = fields["name"] as? String
            var root: String?
            if let folders = fields["folders"] as? [String] {
                let index = fields["primaryIndex"] as? Int ?? 0
                guard folders.indices.contains(index) else { throw PairingFailure.response(422) }
                if folders[index] != current.folders.first(where: \.isPrimary)?.path { root = folders[index] }
            }
            let result = try await model.t3Call(T3ProjectMutation.tag, payload: T3ProjectMutation.update(
                commandId: ConnectionModel.t3CommandId("project-update"), projectId: projectID, title: title, workspaceRoot: root,
                pinned: fields["isPinned"] as? Bool, archived: (fields["isIncluded"] as? Bool).map { !$0 }),
                as: T3ProjectMutation.Result.self)
            guard isCurrent(scope) else { throw CancellationError() }
            let updated = result.summary(keeping: current)
            upsert(updated)
            return updated
        }
        throw PairingFailure.missingIdentity
    }

    /// Saves a Project's icon, actions and new-chat defaults on T3 (`projects.mutate` update).
    /// T3's chat list carries the saved Project back to every device.
    func updateT3Settings(_ projectID: String, _ settings: T3ProjectSettings, from current: T3ProjectSettings) async throws {
        guard let model, model.t3Active, let scope = fenced() else { throw PairingFailure.response(401) }
        let mutation = settings.mutation(commandId: ConnectionModel.t3CommandId("project-settings"), projectId: projectID, from: current)
        guard !mutation.isEmpty else { return }
        _ = try await model.t3Call(T3ProjectMutation.tag, payload: mutation, as: T3ProjectMutation.Result.self)
        guard isCurrent(scope) else { throw CancellationError() }
    }

    /// `conversationIds`: every Cupola chat the computer deleted with the Project, so chats this
    /// device cached in earlier sessions (outside the loaded pages) are forgotten too.
    private struct ProjectDeleteResponse: Decodable { let projectId: String; let deleted: Bool; let conversationIds: [String]? }

    /// Deletes the Project and its Cupola chats on the computer, then forgets them here. The
    /// computer's folders and the agents' own history are untouched. A refused delete (a chat
    /// still working) leaves everything as it was.
    func delete(project: ProjectSummary) async throws {
        guard supportsProjectDelete, let model, let scope = fenced() else { throw PairingFailure.response(422) }
        guard model.t3Active else { throw PairingFailure.missingIdentity }
        let response: ProjectDeleteResponse
        do {
            // T3 deletes the Project with its threads (`force`); the folders stay.
            let chats = model.t3ShellSnapshot.map { shell in
                (shell.threads + shell.archivedThreads).filter { $0.projectId == project.id }.map(\.id)
            } ?? []
            _ = try await model.t3Call(T3ProjectMutation.tag, payload: T3ProjectMutation.delete(
                commandId: ConnectionModel.t3CommandId("project-delete"), projectId: project.id),
                as: T3JSON.self)
            response = ProjectDeleteResponse(projectId: project.id, deleted: true, conversationIds: chats)
        }
        guard isCurrent(scope) else { throw CancellationError() }
        guard response.deleted, response.projectId == project.id else { throw ReadFailure.wrongConversation }
        let chats = Set((threads[project.id]?.threads.compactMap(\.conversationId) ?? [])
            + pinned.filter { $0.projectId == project.id }.compactMap(\.thread.conversationId)
            + details.values.filter { $0.projectId == project.id }.map(\.conversationId)
            + (response.conversationIds ?? []))
        let references = Set((threads[project.id]?.threads.map(\.reference) ?? [])
            + pinned.filter { $0.projectId == project.id }.map(\.thread.reference))
        projectSaveRevision += 1
        threadTasks[project.id]?.cancel(); threadTasks[project.id] = nil; pendingMore.remove(project.id)
        projects.removeAll { $0.id == project.id }
        threads[project.id] = nil
        pinned.removeAll { $0.projectId == project.id }
        for chat in chats {
            removeArchivedRows(chat)
            details.removeValue(forKey: chat)
            manuallyUnread.remove(chat)
            historyNotFound(chat)
            // The computer already deleted it; a local cleanup error only closes the chat.
            do { try model.removeDeletedConversation(chat) } catch { model.leaveDeletedConversation(chat) }
        }
        #if WONDER_DIAGNOSTICS
        DiagnosticSubagentFixture.projectDeleteReceipt = [
            "projectId": project.id, "purged": chats.sorted(),
            "stillCached": chats.intersection(model.cachedConversationIds).sorted(),
            "stillListed": chats.intersection(Set(model.chats.map(\.id))).sorted()]
        #endif
        if let host = model.connection?.credential.hostInstallationId {
            sidebarOrder.removeProjects(host: host, ids: [project.id])
            sidebarOrder.removeThreads(host: host, references: references)
        }
        saveCache()
    }

    func candidates() async throws -> ProjectCandidatesResponse {
        guard fenced() != nil else { throw PairingFailure.response(401) }
        // T3 has no folder suggestions; Add Project offers T3 Code's chats instead.
        return ProjectCandidatesResponse(candidates: [], partial: [])
    }

    /// Opening a catalog thread attaches it; this starts no model work.
    func attach(_ projectID: String, thread: ProjectThreadSummary) async throws -> String {
        // Reattach native sessions of providers that sync desktop projects (Codex) so
        // a missing desktop project assignment is repaired on open. Drafts have no
        // native metadata to synchronize.
        if let id = thread.conversationId, !capabilities(thread.family).desktopProjectSync || thread.reference.hasPrefix("wonder:") {
            return id
        }
        return try await attach(projectID, reference: thread.reference, expected: thread.conversationId)
    }

    /// Attaches a native thread by its catalog reference (a list row or a
    /// search result) and returns its conversation; this starts no model work.
    func attach(_ projectID: String, reference: String, expected: String? = nil) async throws -> String {
        guard fenced() != nil else { throw PairingFailure.response(401) }
        // T3's chat list names each thread `family:threadId`; nothing is attached on the computer.
        let parts = reference.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2, !parts[1].isEmpty else { throw PairingFailure.response(404) }
        if let expected, expected != parts[1] { throw ReadFailure.wrongConversation }
        return parts[1]
    }

    @discardableResult func loadDetail(_ conversationID: String, afterCurrentRead: Bool = false) async throws -> ProjectConversationDetail {
        guard let model else { throw PairingFailure.response(401) }
        var result: ProjectConversationDetail?
        try await model.refreshCoordinator.read(.detail(conversationID), afterCurrent: afterCurrentRead) { [self] in
            result = try await performDetailRead(conversationID)
        }
        guard let detail = result ?? details[conversationID] else { throw ReadFailure.wrongConversation }
        return detail
    }

    private func performDetailRead(_ conversationID: String) async throws -> ProjectConversationDetail {
        // T3's shell already says everything a detail holds.
        guard fenced() != nil, let detail = details[conversationID] else { throw PairingFailure.response(404) }
        return detail
    }

    /// Refreshes a conversation that is already on screen from its saved copy.
    /// Only a 404 replaces it; any other failure keeps the saved view.
    func refreshDetail(_ conversationID: String, afterCurrentRead: Bool = false) async {
        guard let scope = fenced() else { return }
        do { try await loadDetail(conversationID, afterCurrentRead: afterCurrentRead) }
        catch PairingFailure.response(404) {
            guard isCurrent(scope) else { return }
            unavailableDetails.insert(conversationID)
            unavailable.insert(conversationID)
            widgetSnapshotChanged?()
        } catch {}
    }

    func updateConversation(_ conversationID: String, fields: [String: Any]) async throws {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        guard updatingDetails.insert(conversationID).inserted else { throw PairingFailure.response(409) }
        let changesPin = fields["isPinned"] != nil
        let changesRead = fields["hasUnread"] != nil
        let changesArchive = fields["isArchived"] != nil
        detailRevisions[conversationID, default: 0] += 1
        if changesPin || changesArchive { pinRevision += 1 }
        if changesRead { readRevisions[conversationID, default: 0] += 1 }
        defer {
            if self.scope == scope, model.assignmentScope == scope {
                updatingDetails.remove(conversationID)
                detailRevisions[conversationID, default: 0] += 1
                if changesPin || changesArchive { pinRevision += 1 }
                if changesRead { readRevisions[conversationID, default: 0] += 1 }
            }
        }
        let detail: ProjectConversationDetail
        if model.t3Active {
            // One T3 command per change, in order; the chat list confirms them
            // as it moves, and meanwhile the detail shows what was sent.
            guard let current = details[conversationID] else { throw PairingFailure.response(404) }
            let now = Date().formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
            // T3 keeps the chat's model, effort and speed as one selection: a change to one sends all three.
            let provider = t3Providers?.provider(current.family)
            let selection = provider.flatMap { provider in
                current.model.map { T3DefaultModel(instanceId: provider.instanceId, model: $0, effort: current.effort, speed: current.serviceTier) }
            }
            for change in T3ThreadActions.changes(fields, instanceId: provider?.instanceId, current: selection,
                                                  models: provider?.settingsModels ?? []) {
                try await model.t3Send(T3ThreadActions.command(change, threadId: conversationID,
                                                               commandId: ConnectionModel.t3CommandId("thread"), visitedAt: now))
            }
            detail = Self.applying(fields, to: current)
        } else {
            throw PairingFailure.missingIdentity
        }
        guard isCurrent(scope) else { throw CancellationError() }
        if let unread = fields["hasUnread"] as? Bool {
            if unread { manuallyUnread.insert(conversationID) }
            else { manuallyUnread.remove(conversationID) }
        }
        details[conversationID] = detail
        if detail.isArchived == true {
            removeArchivedRows(conversationID)
            saveCache()
            return
        }
        for (project, var state) in threads {
            guard let index = state.threads.firstIndex(where: { $0.conversationId == conversationID }) else { continue }
            let old = state.threads[index]
            state.threads[index] = old.updatingDetails(title: detail.title, isPinned: detail.isPinned, hasUnread: detail.hasUnread)
            threads[project] = state
        }
        if detail.isPinned, !pinned.contains(where: { $0.thread.conversationId == conversationID }),
           let row = threads[detail.projectId]?.threads.first(where: { $0.conversationId == conversationID }) {
            pinned.insert(PinnedProjectThread(projectId: detail.projectId, thread: row), at: 0)
        }
        for index in pinned.indices.reversed() where pinned[index].thread.conversationId == conversationID {
            if detail.isPinned {
                let old = pinned[index].thread
                pinned[index] = PinnedProjectThread(projectId: pinned[index].projectId,
                    thread: old.updatingDetails(title: detail.title, isPinned: true, hasUnread: detail.hasUnread))
            } else { pinned.remove(at: index) }
        }
        saveCache()
    }

    /// Moves an open T3 chat to another agent (`provider.switch`), starting on
    /// `next`'s model there. Once the computer takes it, the chat reads as that
    /// agent's here too; the chat list then confirms it. Throws what the
    /// computer answered and leaves the chat as it was.
    func switchProvider(_ conversationID: String, to next: ProjectMessageModel) async throws {
        guard let model, let scope = fenced(), model.t3Active else { throw PairingFailure.response(401) }
        guard let current = details[conversationID], let instance = t3Providers?.provider(next.family)?.instanceId
        else { throw PairingFailure.response(404) }
        guard updatingDetails.insert(conversationID).inserted else { throw PairingFailure.response(409) }
        detailRevisions[conversationID, default: 0] += 1
        defer {
            if self.scope == scope, model.assignmentScope == scope {
                updatingDetails.remove(conversationID)
                detailRevisions[conversationID, default: 0] += 1
            }
        }
        try await model.t3Send(T3ThreadActions.switchProvider(threadId: conversationID, instanceId: instance, model: next.model,
                                                              commandId: ConnectionModel.t3CommandId("switch")))
        guard isCurrent(scope) else { throw CancellationError() }
        // The chat list may already have moved the chat while the answer was on its way.
        let latest = details[conversationID] ?? current
        guard latest.family != next.family || latest.model != next.model else { return }
        details[conversationID] = Self.applying(["family": next.family.rawValue, "model": next.model], keys: ["family", "model"], to: latest)
        saveCache()
    }

    // MARK: Opening, pinning and renaming threads

    /// Remembers that a thread was opened. The most recent ones keep their saved
    /// history and detail on this phone.
    func noteOpened(_ conversationID: String) {
        if manuallyUnread.contains(conversationID) { manuallyUnread.remove(conversationID) }
        guard recentlyOpened.ids.first != conversationID else { return }
        recentlyOpened.note(conversationID)
        if model?.previewMode == false, let recentKey, let data = try? JSONEncoder().encode(recentlyOpened) {
            UserDefaults.standard.set(data, forKey: recentKey)
        }
        widgetSnapshotChanged?()
    }

    /// Pin ownership is independent of recent-list and resident-cache limits.
    var pinnedConversationIDs: Set<String> {
        var ids = Set(pinned.compactMap(\.thread.conversationId))
        ids.formUnion(details.values.lazy.filter(\.isPinned).map(\.conversationId))
        for state in threads.values { ids.formUnion(state.threads.lazy.filter(\.isPinned).compactMap(\.conversationId)) }
        return ids
    }

    /// Detail records kept handy for pinned and recently opened threads.
    /// Body files have their own independent lifetime in the history cache.
    var retainedConversationIDs: Set<String> {
        var ids = Set(recentlyOpened.ids)
        ids.formUnion(pinnedConversationIDs)
        return ids
    }

    /// Pinning shows in the Pinned list at once; a failure puts everything back.
    /// Puts a chat on T3's Settled shelf, or brings it back (`thread.settle`,
    /// `thread.unsettle`). T3's chat list moves the row when it confirms.
    func setSettled(_ projectID: String, thread: ProjectThreadSummary, _ value: Bool) async throws -> String {
        guard model?.t3Active == true else { throw PairingFailure.response(422) }
        let conversation = try await attach(projectID, thread: thread)
        try await updateConversation(conversation, fields: ["isSettled": value])
        return conversation
    }

    /// Snoozes a chat until `until`, or wakes it now (nil): T3's `thread.snooze`
    /// and `thread.unsnooze`. T3's chat list moves the row when it confirms.
    func setSnoozed(_ projectID: String, thread: ProjectThreadSummary, until: Date?) async throws -> String {
        guard model?.t3Active == true else { throw PairingFailure.response(422) }
        let conversation = try await attach(projectID, thread: thread)
        let value: Any = until.map { $0.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)) } ?? NSNull()
        try await updateConversation(conversation, fields: ["snoozedUntil": value])
        return conversation
    }

    func setPinned(_ projectID: String, thread: ProjectThreadSummary, _ value: Bool) async throws {
        guard let scope = fenced() else { throw PairingFailure.response(401) }
        let reference = thread.reference
        guard pendingPins[reference] == nil else { throw PairingFailure.response(409) }
        pendingPins[reference] = value
        defer { if self.scope == scope, model?.assignmentScope == scope { pendingPins.removeValue(forKey: reference) } }
        let previousEntry = pinned.first { $0.thread.reference == reference }
        let previousIndex = pinned.firstIndex { $0.thread.reference == reference }
        let previousThread = threads[projectID]?.threads.first { $0.reference == reference }
        pinRevision += 1
        pinned.removeAll { $0.thread.reference == reference }
        if value { pinned.insert(PinnedProjectThread(projectId: projectID, thread: thread.settingPinned(true)), at: 0) }
        replaceThread(projectID, reference: reference) { $0.settingPinned(value) }
        do {
            // Pinning a provider-only thread first attaches it, without work.
            let conversation = try await attach(projectID, thread: thread)
            try await updateConversation(conversation, fields: ["isPinned": value])
            if value, let index = pinned.firstIndex(where: { $0.thread.reference == reference }),
               let latest = threads[projectID]?.threads.first(where: { $0.reference == reference }) {
                pinned[index] = PinnedProjectThread(projectId: projectID, thread: latest)
            }
        } catch {
            guard self.scope == scope, model?.assignmentScope == scope else { throw error }
            pinRevision += 1
            pinned.removeAll { $0.thread.reference == reference }
            if let previousEntry { pinned.insert(previousEntry, at: min(previousIndex ?? 0, pinned.count)) }
            if let previousThread { replaceThread(projectID, reference: reference) { _ in previousThread } }
            saveCache()
            throw error
        }
        pendingPins.removeValue(forKey: reference)
        saveCache()
        await refresh()
    }

    func rename(_ projectID: String, thread: ProjectThreadSummary, to title: String) async throws {
        let conversation = try await attach(projectID, thread: thread)
        try await updateConversation(conversation, fields: ["title": title])
    }

    /// Whether an open conversation can be archived: a provider archives it once it
    /// has a provider session.
    func canArchive(_ detail: ProjectConversationDetail) -> Bool {
        switch capabilities(detail.family).archive {
        case .provider: supportsArchive && detail.hasNativeSession
        case .wonder: supportsArchiveList
        }
    }

    func listsWorking(_ conversationID: String) -> Bool {
        pinned.contains { $0.thread.conversationId == conversationID && $0.thread.isWorking }
            || threads.values.contains { $0.threads.contains { $0.conversationId == conversationID && $0.isWorking } }
    }

    /// Where archiving or restoring this kind of thread also takes effect, for
    /// the confirmation and Undo; nil when it changes Cupola only.
    func archiveAlsoIn(_ family: AgentFamily) -> String? {
        capabilities(family).archive == .provider ? family.title : nil
    }

    /// Archives an attached conversation, such as the one open on screen.
    func archive(conversation: String) async throws {
        try await updateConversation(conversation, fields: ["isArchived": true])
        guard details[conversation]?.isArchived == true else { throw PairingFailure.response(503) }
    }

    private struct DeleteResponse: Decodable { let conversationId: String; let deleted: Bool }

    /// The host commits before removing the cached chat. Draft preservation is
    /// shared with a history 404; a dropped response can safely retry DELETE.
    func delete(conversation: String) async throws {
        guard supportsDelete, let model, let scope = fenced() else { throw PairingFailure.response(422) }
        guard updatingDetails.insert(conversation).inserted else { throw PairingFailure.response(409) }
        pinRevision += 1; detailRevisions[conversation, default: 0] += 1
        defer {
            if isCurrent(scope) {
                updatingDetails.remove(conversation)
                pinRevision += 1; detailRevisions[conversation, default: 0] += 1
            }
        }
        let response: DeleteResponse
        if model.t3Active {
            try await model.t3Send(T3ThreadActions.delete(threadId: conversation, commandId: ConnectionModel.t3CommandId("delete")))
            response = DeleteResponse(conversationId: conversation, deleted: true)
        } else {
            throw PairingFailure.missingIdentity
        }
        guard isCurrent(scope) else { throw CancellationError() }
        guard response.deleted, response.conversationId == conversation else { throw ReadFailure.wrongConversation }
        removeArchivedRows(conversation)
        details.removeValue(forKey: conversation)
        manuallyUnread.remove(conversation)
        historyNotFound(conversation)
        saveCache()
        // The delete already happened on the computer; a local cleanup error
        // must not report it as failed. The chat just closes.
        do {
            #if WONDER_DIAGNOSTICS
            if ProcessInfo.processInfo.arguments.contains("-diagnostics-delete-cleanup-fails") { throw CocoaError(.fileWriteUnknown) }
            #endif
            try model.removeDeletedConversation(conversation)
        }
        catch { model.leaveDeletedConversation(conversation) }
    }

    /// A computer's archived chats grouped by Project, each newest first
    /// (T3's `orchestration.getArchivedShellSnapshot`): Settings › Archive
    /// is the one place they are listed. Agent tasks and side chats are
    /// never listed, as in every thread list.
    struct ArchivedChats: Equatable {
        struct Row: Equatable, Identifiable {
            let thread: ProjectThreadSummary
            let archivedAt: Date?
            var id: String { thread.reference }
        }
        struct Group: Equatable, Identifiable {
            let id: String
            let name: String
            var rows: [Row]
        }
        var groups: [Group]
        var isEmpty: Bool { groups.isEmpty }
        func removing(_ reference: String) -> ArchivedChats {
            ArchivedChats(groups: groups.compactMap { group in
                var next = group
                next.rows.removeAll { $0.thread.reference == reference }
                return next.rows.isEmpty ? nil : next
            })
        }
    }

    func archivedChats() async throws -> ArchivedChats {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        guard model.t3Active else { throw PairingFailure.response(404) }
        // The archive is its own query on T3; the live chat list only drops archived chats.
        let archive = try await model.t3Call(T3ThreadActions.archiveTag, payload: T3JSON.object([:]), as: T3ArchivedShellSnapshot.self)
        guard isCurrent(scope) else { throw CancellationError() }
        func at(_ thread: T3ThreadShell) -> Double { T3Projection.milliseconds(thread.archivedAt ?? thread.updatedAt) ?? 0 }
        let listed = archive.threads.filter(T3Projection.isListed)
        // Projects in T3's order; a chat whose Project is gone is listed last under its own heading.
        var groups = archive.projects.map { ArchivedChats.Group(id: $0.id, name: $0.title, rows: []) }
        var orphans = ArchivedChats.Group(id: "", name: "Other chats", rows: [])
        for thread in listed.sorted(by: { at($0) == at($1) ? $0.id < $1.id : at($0) > at($1) }) {
            let row = ArchivedChats.Row(thread: T3Projection.projectThread(thread),
                                        archivedAt: thread.archivedAt.flatMap(T3Projection.milliseconds).map { Date(timeIntervalSince1970: $0 / 1000) })
            if let index = groups.firstIndex(where: { $0.id == thread.projectId }) { groups[index].rows.append(row) }
            else { orphans.rows.append(row) }
        }
        return ArchivedChats(groups: (groups + [orphans]).filter { !$0.rows.isEmpty })
    }

    /// Restores an attached conversation (Undo, or Restore on an archived
    /// chat's screen). The detail the computer returns is saved before this
    /// returns, so a screen showing "Chat archived" can reopen the chat.
    func unarchive(conversation: String, reference: String? = nil) async throws {
        try await updateConversation(conversation, fields: ["isArchived": false])
        goneFromSearch.remove(conversation)
        if let reference { archivedReferences.remove(reference) }
        await refresh()
        if let projectID = details[conversation]?.projectId, threads[projectID] != nil { loadThreads(projectID) }
    }

    /// Chats deleted or archived from this phone since it connected: message
    /// search shows neither. Posted with the chats' IDs and references.
    static let chatsLeftSearch = Notification.Name("ProjectLibrary.chatsLeftSearch")
    private(set) var goneFromSearch: Set<String> = []

    private func removeArchivedRows(_ conversationID: String) {
        removeArchivedRows(conversationIDs: [conversationID], references: [])
    }

    private func removeArchivedRows(conversationIDs: Set<String>, references: Set<String>) {
        func matches(_ row: ProjectThreadSummary) -> Bool {
            references.contains(row.reference) || row.conversationId.map { conversationIDs.contains($0) } == true
        }
        // Search results already on screen drop these chats now, and a search
        // answered from a list read before the computer's own update skips them.
        goneFromSearch.formUnion(conversationIDs)
        NotificationCenter.default.post(name: Self.chatsLeftSearch, object: self,
                                        userInfo: ["conversations": conversationIDs, "references": references])
        archivedReferences.formUnion(references)
        for (project, var state) in threads {
            let oldCount = state.threads.count
            for row in state.threads where matches(row) { archivedReferences.insert(row.reference) }
            state.threads.removeAll(where: matches)
            if state.threads.count != oldCount { threads[project] = state }
        }
        for row in pinned where matches(row.thread) { archivedReferences.insert(row.thread.reference) }
        if pinned.contains(where: { matches($0.thread) }) { pinned.removeAll { matches($0.thread) } }
        if let host = model?.connection?.credential.hostInstallationId {
            sidebarOrder.removeThreads(host: host, references: archivedReferences)
        }
    }

    func hasUnread(_ conversationID: String) -> Bool {
        details[conversationID]?.hasUnread == true
            || pinned.contains { $0.thread.conversationId == conversationID && $0.thread.hasUnread }
            || threads.values.contains { $0.threads.contains { $0.conversationId == conversationID && $0.hasUnread } }
    }

    private func noteMacPermissionWaits() {
        var waiting = Set<String>()
        for thread in pinned.map(\.thread) + threads.values.flatMap(\.threads) where thread.waitsOnMacPermission {
            if let id = thread.conversationId { waiting.insert(id) }
        }
        guard waiting != macPermissionWaits else { return }
        let ended = macPermissionWaits.subtracting(waiting)
        macPermissionWaits = waiting
        if !ended.isEmpty, let host = model?.connection?.credential.hostInstallationId {
            MacPermissionNotifications.clear(host: host, conversations: ended)
        }
    }

    /// A macOS dialog is open on the Mac while this conversation's turn runs.
    func waitsOnMacPermission(_ conversationID: String) -> Bool {
        pinned.contains { $0.thread.conversationId == conversationID && $0.thread.waitsOnMacPermission }
            || threads.values.contains { $0.threads.contains { $0.conversationId == conversationID && $0.waitsOnMacPermission } }
    }

    func readRevision(_ conversationID: String) -> Int { readRevisions[conversationID, default: 0] }

    /// Applies a read acknowledgement the Mac has confirmed.
    func markRead(_ conversationID: String) {
        readRevisions[conversationID, default: 0] += 1
        detailRevisions[conversationID, default: 0] += 1
        for (project, var state) in threads where state.threads.contains(where: { $0.conversationId == conversationID && $0.hasUnread }) {
            state.threads = state.threads.map { $0.conversationId == conversationID ? $0.settingUnread(false) : $0 }
            threads[project] = state
        }
        if pinned.contains(where: { $0.thread.conversationId == conversationID && $0.thread.hasUnread }) {
            pinned = pinned.map { $0.thread.conversationId == conversationID ? PinnedProjectThread(projectId: $0.projectId, thread: $0.thread.settingUnread(false)) : $0 }
        }
        if let detail = details[conversationID], detail.hasUnread,
           var fields = (try? JSONEncoder().encode(detail)).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) {
            fields["hasUnread"] = false
            if let data = try? JSONSerialization.data(withJSONObject: fields),
               let read = try? JSONDecoder().decode(ProjectConversationDetail.self, from: data) { details[conversationID] = read }
        }
        saveCache()
    }

    /// `detail` with a sidebar or composer PATCH body's changes, as the computer
    /// will report it: the model, effort and speed just chosen show at once.
    static func applying(_ fields: [String: Any],
                         keys: [String] = ["title", "isPinned", "hasUnread", "isArchived", "model", "effort", "serviceTier"],
                         to detail: ProjectConversationDetail) -> ProjectConversationDetail {
        guard var object = (try? JSONEncoder().encode(detail)).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        else { return detail }
        for key in keys {
            guard let value = fields[key] else { continue }
            // A cleared effort or speed (JSON null) leaves the detail without one.
            if value is NSNull { object[key] = nil } else { object[key] = value }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let next = try? JSONDecoder().decode(ProjectConversationDetail.self, from: data) else { return detail }
        return next
    }

    private func replaceThread(_ projectID: String, reference: String, _ transform: (ProjectThreadSummary) -> ProjectThreadSummary) {
        guard var state = threads[projectID], let index = state.threads.firstIndex(where: { $0.reference == reference }) else { return }
        state.threads[index] = transform(state.threads[index])
        threads[projectID] = state
    }

    private func detailIDsToPersist() -> Set<String> {
        var ids = retainedConversationIDs
        for state in threads.values {
            ids.formUnion(state.threads.prefix(SidebarProjection.initialThreads + 10).compactMap(\.conversationId))
        }
        return ids
    }

    /// The first message creates the native thread; the request ID makes a
    /// lost response retry the same creation instead of starting another.
    /// New chat on T3: `thread.create` for the request's own thread, then the
    /// chat once T3's chat list has it (its detail is read from there). The
    /// first message is the chat's pending send, dispatched as any other.
    /// The permission mode a New chat on T3 starts in: the draft's own choice,
    /// else the computer's default for new chats (Settings › Agents › New
    /// chats), else Ask first while that default has not been read.
    static func t3NewChatRuntimeMode(_ draft: NewChatDraft, settings: T3AgentSettings?) -> T3RuntimeMode {
        draft.t3RuntimeMode ?? settings?.runtimeMode ?? .approvalRequired
    }

    private func t3CreateThread(projectID: String, draft: NewChatDraft, body: String, family: AgentFamily,
                                modelID: String) async throws -> CreateProjectThreadResponse {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        let threadId = T3Outgoing.newThreadId(requestID: draft.requestID)
        let instance = t3Providers?.provider(family)?.instanceId ?? (family == .claude ? "claudeAgent" : family.rawValue) // provider identity: T3 names Claude claudeAgent
        let slug = modelID.hasPrefix(family.rawValue + ":") ? String(modelID.dropFirst(family.rawValue.count + 1)) : modelID
        // A refusal (an unknown Project) comes back in T3's words; a lost connection retries.
        // The draft's effort and speed go as the model's own options.
        let options = t3Providers?.provider(instanceId: instance)?.settingsModels.first { $0.id == slug }?
            .options(effort: draft.effort, speed: draft.serviceTier) ?? []
        if let workspace = draft.t3Workspace, workspace.isWorktree {
            // A worktree is prepared by T3 before the first run, so the chat and its first
            // message go together (`orchestration.launchThread`, as T3's own composer sends them).
            let launch = T3Outgoing.launchThread(threadId: threadId, projectId: projectID, body: body, instanceId: instance, model: slug,
                                                 options: options, runtimeMode: Self.t3NewChatRuntimeMode(draft, settings: model.t3AgentSettings),
                                                 plan: draft.planMode == true, requestID: draft.requestID, workspace: workspace,
                                                 startFromOrigin: model.t3AgentSettings?.startFromRemote == true)
            let result = try await model.t3Call(T3Outgoing.launchTag, payload: launch, as: T3ThreadLaunchResult.self)
            guard isCurrent(scope) else { throw CancellationError() }
            let deadline = ContinuousClock.now + .seconds(15)
            while model.t3ShellSnapshot?.threads.first(where: { $0.id == result.threadId }) == nil {
                guard isCurrent(scope), ContinuousClock.now < deadline else { throw isCurrent(scope) ? URLError(.timedOut) : CancellationError() }
                try await Task.sleep(for: .milliseconds(100))
            }
            guard let shell = model.t3ShellSnapshot?.threads.first(where: { $0.id == result.threadId }) else { throw CancellationError() }
            let receipt = T3Outgoing.launchReceipt(requestID: draft.requestID, body: body, threadId: result.threadId)
            return CreateProjectThreadResponse(conversation: T3Projection.projectThread(shell), receipt: receipt)
        }
        try await model.t3Send(T3Outgoing.createThread(threadId: threadId, projectId: projectID, body: body, instanceId: instance,
                                                       model: slug, options: options, runtimeMode: Self.t3NewChatRuntimeMode(draft, settings: model.t3AgentSettings),
                                                       plan: draft.planMode == true, requestID: draft.requestID))
        // The chat list's stream brings the new chat; give it the time a slow link needs.
        let deadline = ContinuousClock.now + .seconds(15)
        while model.t3ShellSnapshot?.threads.first(where: { $0.id == threadId }) == nil || details[threadId] == nil {
            guard isCurrent(scope), ContinuousClock.now < deadline else { throw isCurrent(scope) ? URLError(.timedOut) : CancellationError() }
            try await Task.sleep(for: .milliseconds(100))
        }
        guard isCurrent(scope), let shell = model.t3ShellSnapshot?.threads.first(where: { $0.id == threadId }) else { throw CancellationError() }
        return CreateProjectThreadResponse(conversation: T3Projection.projectThread(shell))
    }

    func createThread(projectID: String, draft: NewChatDraft, body: String, deviceID: String) async throws -> CreateProjectThreadResponse {
        guard let model, let scope = fenced(), let family = draft.family, let modelID = draft.model else { throw PairingFailure.response(422) }
        if model.t3Active { return try await t3CreateThread(projectID: projectID, draft: draft, body: body, family: family, modelID: modelID) }
        var fields: [String: Any] = ["deviceId": deviceID, "clientMessageId": draft.requestID, "family": family.rawValue,
                                     "model": modelID, "body": body, "prepareOnly": true]
        let provider = capabilities(family)
        if provider.accessChoices { fields["accessMode"] = draft.accessMode.rawValue }
        if let effort = draft.effort { fields["effort"] = effort }
        if let serviceTier = draft.serviceTier { fields["serviceTier"] = serviceTier }
        if supportsModes {
            if provider.allowsApprovalChoice { fields["claudeApproval"] = (draft.claudeApproval ?? .standard).rawValue }
            if draft.planMode == true { fields["planMode"] = true }
        }
        if let folder = draft.folderId { fields["folderId"] = folder }
        if let revision = draft.rootsRevision { fields["rootsRevision"] = revision }
        let response: CreateProjectThreadResponse = try await model.manage(
            "/api/v1/projects/\(ConnectionModel.escape(projectID))/threads", method: "POST",
            body: JSONSerialization.data(withJSONObject: fields))
        guard isCurrent(scope) else { throw CancellationError() }
        var state = threads[projectID] ?? ProjectThreadsState()
        if !state.threads.contains(where: { $0.conversationId == response.conversation.conversationId }) {
            if let host = model.connection?.credential.hostInstallationId {
                sidebarOrder.insertedThread(host: host, thread: response.conversation)
            }
            state.threads.insert(response.conversation, at: 0)
            state.hasLoaded = true
        }
        threads[projectID] = state
        if threadTasks[projectID] != nil, let id = response.conversation.conversationId {
            createdDuringThreadRead[projectID, default: []].insert(id)
        }
        if let index = projects.firstIndex(where: { $0.id == projectID }) {
            projects[index] = projects[index].recording(family, model: modelID, effort: draft.effort, startsThread: true)
        }
        saveCache()
        return response
    }

    /// A model saved on a thread is its Project's last one for that provider,
    /// as the Mac records it; shown here until the next list arrives.
    func recordModelChoice(projectID: String, family: AgentFamily, model: String, effort: String?) {
        guard let index = projects.firstIndex(where: { $0.id == projectID }) else { return }
        projects[index] = projects[index].recording(family, model: model, effort: effort, startsThread: false)
        saveCache()
    }

    /// Copies a started thread, through `lastTurnID` when given, into a new
    /// thread in the same project. The Mac never changes the source. Returns
    /// the new conversation's ID.
    func fork(_ conversationID: String, lastTurnID: String?) async throws -> String {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        if model.t3Active {
            // The phone names the fork, so the chat it opens is the one T3 made.
            let target = "thread:cupola:" + UUID().uuidString.lowercased()
            try await model.t3Send(T3ThreadActions.fork(sourceThreadId: conversationID, targetThreadId: target,
                                                        runId: lastTurnID, commandId: ConnectionModel.t3CommandId("fork")))
            guard isCurrent(scope) else { throw CancellationError() }
            return target
        }
        throw PairingFailure.missingIdentity
    }

    /// Edit from here: the Mac cuts the provider's history back to before the
    /// owner's message that opened `turnID` (`ConversationRewind`).
    func rewind(_ conversationID: String, turnID: String, restoreFiles: Bool) async throws -> RewindConversationResponse {
        guard let model, let scope = fenced() else { throw PairingFailure.response(401) }
        if model.t3Active {
            guard let projection = model.t3Projection(conversationID) else { throw PairingFailure.response(409) }
            let command: T3Command
            do {
                command = try T3ThreadActions.rollback(projection, beforeRunId: turnID, restoreFiles: restoreFiles,
                                                       commandId: ConnectionModel.t3CommandId("rollback"))
            } catch .unknownRun {
                throw PairingFailure.hostMessage(409, "This message changed on \(model.macName). Reopen the chat and try again.")
            } catch .noCheckpoint {
                throw PairingFailure.hostMessage(422, "\(model.macName) kept no restore point from before this message, so the chat can’t go back to it.")
            }
            let removed = T3ThreadActions.removedTurns(projection, from: turnID)
            try await model.t3Send(command)
            guard isCurrent(scope) else { throw CancellationError() }
            return RewindConversationResponse(historyRevision: 0, removedTurns: removed, filesRestored: restoreFiles)
        }
        throw PairingFailure.missingIdentity
    }

    func refreshWorktreeSettings() async {
        guard let model, let scope = fenced() else { return }
        let revision = worktreesRevision
        let continuing = continuationRevision
        do {
            let settings: ProjectDiscoverySettings = try await model.manage(ProjectDiscoverySettings.path)
            guard isCurrent(scope) else { return }
            if continuing == continuationRevision, !savingContinuation {
                continuation = settings.continuation; continuationFailure = nil
            }
            guard revision == worktreesRevision, !savingWorktrees else { return }
            includeWorktrees = settings.includeWorktrees
            worktreesFailure = nil
        } catch {
            guard isCurrent(scope), revision == worktreesRevision else { return }
            worktreesFailure = "Project settings could not be loaded. Try again."
        }
    }

    func setContinuation(_ settings: ContinuationSettings) async {
        guard let model, let scope = fenced(), !savingContinuation else { return }
        continuationRevision += 1
        savingContinuation = true; continuationFailure = nil
        defer { if isCurrent(scope) { savingContinuation = false } }
        do {
            let saved: ProjectDiscoverySettings = try await model.manage(ProjectDiscoverySettings.path,
                method: "PUT", body: JSONEncoder().encode(settings))
            guard isCurrent(scope) else { return }
            continuation = saved.continuation
        } catch {
            guard isCurrent(scope) else { return }
            continuationFailure = "This choice could not be saved. Try again."
        }
    }

    /// Cancels the computer's scheduled resume of a thread a usage limit
    /// stopped, then rereads the thread so its row and header drop "Resumes at".
    func cancelResume(_ conversationID: String) async {
        guard let model, let scope = fenced(), cancellingResume.insert(conversationID).inserted else { return }
        resumeFailures[conversationID] = nil
        defer { if isCurrent(scope) { cancellingResume.remove(conversationID) } }
        struct Empty: Decodable, Sendable {}
        do {
            let _: Empty = try await model.manage(
                "/api/v1/conversations/\(ConnectionModel.escape(conversationID))/usage-resume", method: "DELETE")
        } catch PairingFailure.response(404) {
            // Already resumed or cancelled elsewhere; the reread shows which.
        } catch {
            guard isCurrent(scope) else { return }
            resumeFailures[conversationID] = "The resume could not be cancelled. Try again."
            return
        }
        guard isCurrent(scope) else { return }
        await refreshDetail(conversationID, afterCurrentRead: true)
        if let projectID = details[conversationID]?.projectId { loadThreads(projectID) }
    }


    /// What `family`'s conversations show on this Mac.
    func chatDetail(for family: AgentFamily?) -> ChatDetailLevel { chatDetail?.detail(for: family) ?? .everything }

    /// The level `conversationID` overrides its provider with, if it does.
    func chatDetailOverride(_ conversationID: String?) -> ChatDetailLevel? {
        conversationID.flatMap { chatDetail?.chats[$0] }
    }

    /// Shows `level` in one chat (nil follows its provider again). On T3 the
    /// choice is this device's (`PhoneChatDetail`): saved here, shown at once.
    func setChatDetail(chat conversationID: String, to level: ChatDetailLevel?) async throws {
        guard let model, fenced() != nil else { throw PairingFailure.response(401) }
        guard model.t3Active, let host = model.connection?.credential.hostInstallationId else { throw PairingFailure.missingIdentity }
        PhoneChatDetail.set(host: host, chat: conversationID, to: level)
        chatDetail = ChatDetailSettings(providers: chatDetail?.providers ?? [], chats: PhoneChatDetail.chats(host: host))
    }

    private struct Cache: Codable, Equatable, Sendable {
        let projects: [ProjectSummary]
        let threads: [String: [ProjectThreadSummary]]
        let details: [String: ProjectConversationDetail]?
        let pinned: [PinnedProjectThread]?
        let supportsModes: Bool?
        let supportsProjects: Bool?
        let chatDetail: ChatDetailSettings?
        /// Each provider's capability record, so a cached launch keeps the
        /// controls the Mac offered before it answers again.
        let families: [ProjectFamilyAvailability]?
    }
    static func cacheKeySuffix(_ connection: SavedConnection) -> String {
        Data((connection.credential.hostInstallationId + ":" + connection.credential.deviceId).utf8).base64EncodedString()
    }
    private func hostKey() -> String? { model?.connection.map(Self.cacheKeySuffix) }
    private var cacheKey: String? { hostKey().map { "wonder.projects." + $0 } }
    private var recentKey: String? { hostKey().map { "wonder.projects.recent." + $0 } }
    /// The catalog last handed to the writer, so an unchanged one is
    /// compared in memory instead of encoded on the main thread.
    private var savedCache: (key: String, value: Cache)?
    /// A refresh saves after the catalog and after each loaded Project's page;
    /// an unchanged catalog (most refreshes) writes nothing. `refreshed`: a
    /// successful read from the Mac, which tells the widget its rows are
    /// current even when unchanged (the publisher renews its timestamp at
    /// most every 15 minutes, so the widget doesn't ask to open Cupola).
    private func saveCache(refreshed: Bool = false) {
        guard let cacheKey, model?.previewMode == false else { return }
        let firstPages = threads.mapValues { Array($0.threads.prefix(SidebarProjection.initialThreads + 10)) }
        let persisted = detailIDsToPersist()
        let cache = Cache(projects: projects, threads: firstPages,
            details: details.filter { persisted.contains($0.key) },
            pinned: pinned, supportsModes: supportsModes, supportsProjects: supportsProjects, chatDetail: chatDetail,
            families: families)
        if savedCache?.key != cacheKey || savedCache?.value != cache {
            savedCache = (cacheKey, cache)
            ProjectCatalogWriter.shared.schedule(cacheKey) {
                // Sorted keys: unsorted ones come out in a different order on
                // each encoding, so an unchanged catalog would never compare equal.
                let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
                return try? encoder.encode(cache)
            }
        } else if !refreshed { return }
        widgetSnapshotChanged?()
    }
    private func restoreCache() {
        if let recentKey, let data = UserDefaults.standard.data(forKey: recentKey),
           let recent = try? JSONDecoder().decode(RecentlyOpenedConversations.self, from: data) {
            recentlyOpened = RecentlyOpenedConversations(ids: recent.ids)
        }
        guard let cacheKey, let data = UserDefaults.standard.data(forKey: cacheKey),
              let cache = try? JSONDecoder().decode(Cache.self, from: data) else { return }
        projects = cache.projects
        details = cache.details ?? [:]
        pinned = (cache.pinned ?? []).map(\.saved)
        supportsModes = cache.supportsModes ?? false
        supportsProjects = cache.supportsProjects
        chatDetail = cache.chatDetail
        families = cache.families ?? []
        for (project, rows) in cache.threads where threads[project] == nil {
            #if WONDER_DIAGNOSTICS
            // The slow-Project fixture starts with that Project unanswered, so
            // rows an earlier run saved for it are not restored.
            if DiagnosticSubagentFixture.slowProjectFixture, project == "slow-project" { continue }
            #endif
            threads[project] = ProjectThreadsState(saved: rows)
        }
    }
    func forgetCache() {
        if let cacheKey { ProjectCatalogWriter.shared.forget(cacheKey) }
        savedCache = nil
        if let recentKey { UserDefaults.standard.removeObject(forKey: recentKey) }
        widgetSnapshotChanged?()
    }
}

/// One model-owned order store shared by the computer libraries. Writes happen
/// on catalog membership changes and completed moves, never while a finger moves.
@MainActor final class SidebarOrderStore: ObservableObject {
    static let shared = SidebarOrderStore()
    @Published private(set) var value: SidebarOrder
    private let defaults: UserDefaults
    private let key: String

    init(defaults: UserDefaults = .standard, key: String? = nil) {
        self.defaults = defaults
        #if WONDER_DIAGNOSTICS
        let arguments = ProcessInfo.processInfo.arguments
        let fixture = arguments.contains("-diagnostics-sidebar-reorder")
        let diagnostics = arguments.contains { $0.hasPrefix("-diagnostics-") }
        self.key = key ?? (fixture ? "cupola.sidebarOrder.reorderFixture" : diagnostics ? "cupola.sidebarOrder.diagnostics" : "cupola.sidebarOrder.v1")
        if key == nil && ((fixture && arguments.contains("-diagnostics-sidebar-reorder-reset")) || (diagnostics && !fixture)) {
            defaults.removeObject(forKey: self.key)
        }
        #else
        self.key = key ?? "cupola.sidebarOrder.v1"
        #endif
        value = defaults.data(forKey: self.key).flatMap { try? JSONDecoder().decode(SidebarOrder.self, from: $0) } ?? SidebarOrder()
    }

    private enum Member: Hashable {
        case project(String, Bool)
        case thread(String, String?, Bool)
        case pin(String, String?)
    }
    private var observedMembership: [String: Set<Member>] = [:]
    func observe(_ hosts: [SidebarHostProjects]) {
        // Status, title, activity and loading changes do not sort or persist order.
        let changed = hosts.filter { host in
            var members = Set<Member>()
            for project in host.projects { members.insert(.project(project.id, project.isIncluded)) }
            for state in host.threads.values {
                for thread in state.threads { members.insert(.thread(thread.reference, thread.conversationId, thread.isPinned)) }
            }
            for pin in host.pinned { members.insert(.pin(pin.thread.reference, pin.thread.conversationId)) }
            guard observedMembership[host.hostID] != members else { return false }
            observedMembership[host.hostID] = members
            return true
        }
        guard !changed.isEmpty, SidebarOrder.Section.allCases.contains(where: value.isManual) else { return }
        var next = value
        let projects = changed.flatMap { host in
            SidebarProjection.sorted(host.projects.filter(\.isIncluded)).map { SidebarOrderID(host: host.hostID, item: $0.id) }
        }
        typealias Entry = (host: String, thread: ProjectThreadSummary)
        var threads: [Entry] = [], pins: [Entry] = []
        for host in changed {
            for state in host.threads.values {
                for thread in state.threads { threads.append((host.hostID, thread)) }
            }
            for pin in SidebarProjection.pinnedThreads(host) { pins.append((host.hostID, pin.thread)) }
        }
        func newest(_ left: Entry, _ right: Entry) -> Bool {
            if left.thread.updatedAt != right.thread.updatedAt { return left.thread.updatedAt > right.thread.updatedAt }
            if left.thread.reference != right.thread.reference { return left.thread.reference < right.thread.reference }
            return left.host < right.host
        }
        threads.sort(by: newest)
        pins.sort(by: newest)
        for entry in threads + pins { next.recordThread(host: entry.host, thread: entry.thread) }
        if next.isManual(.projects) { next.observe(projects, in: .projects) }
        if next.isManual(.chats) { next.observe(threads.map { SidebarOrderID(host: $0.host, item: $0.thread.reference) }, in: .chats) }
        if next.isManual(.pinned) { next.observe(pins.map { SidebarOrderID(host: $0.host, item: $0.thread.reference) }, in: .pinned) }
        save(next)
    }

    func reconcilePinned(host: String, threads: [ProjectThreadSummary]) {
        guard value.isManual(.pinned) else { return }
        var next = value
        next.reconcilePinned(host: host, threads: threads)
        save(next)
    }

    func reconcileThreads(host: String, project: String, state: ProjectThreadsState) {
        guard value.isManual(.chats) || value.isManual(.pinned) else { return }
        var next = value
        next.reconcileThreads(host: host, project: project, threads: state.threads,
            complete: state.hasLoaded && state.nextCursor == nil && state.partial.isEmpty && !state.isStillReading && state.failure == nil)
        save(next)
    }

    /// Creation is known locally, independent of computer clock skew. A retry
    /// naming an already-known ID must preserve any intervening manual move.
    func insertedThread(host: String, thread: ProjectThreadSummary) {
        guard value.isManual(.chats) || value.isManual(.pinned) else { return }
        var next = value
        let id = SidebarOrderID(host: host, item: thread.reference)
        next.recordThread(host: host, thread: thread)
        if next.isManual(.chats) { next.observe([id], in: .chats) }
        if thread.isPinned && next.isManual(.pinned) { next.observe([id], in: .pinned) }
        save(next)
    }

    @discardableResult func move(_ source: SidebarOrderID, relativeTo target: SidebarOrderID, after: Bool,
                                 visible: [SidebarOrderID], section: SidebarOrder.Section, catalogs: [SidebarHostProjects]) -> Bool {
        var next = value
        // Seed every known slot once at the first manual move, including hidden
        // computers and collapsed Projects. Later observation only adds membership.
        if !next.isManual(section) {
            for host in catalogs {
                for (project, state) in host.threads {
                    next.reconcileThreads(host: host.hostID, project: project, threads: state.threads, complete: false)
                }
                let ids: [SidebarOrderID]
                switch section {
                case .projects:
                    ids = SidebarProjection.sorted(host.projects.filter(\.isIncluded)).map { SidebarOrderID(host: host.hostID, item: $0.id) }
                case .pinned:
                    ids = SidebarProjection.pinnedThreads(host).map { SidebarOrderID(host: host.hostID, item: $0.thread.reference) }
                case .chats:
                    ids = host.threads.values.flatMap(\.threads).sorted { $0.updatedAt > $1.updatedAt }.map { SidebarOrderID(host: host.hostID, item: $0.reference) }
                }
                next.observe(ids, in: section)
            }
        }
        guard next.move(source, relativeTo: target, after: after, visible: visible, in: section) else { return false }
        save(next)
        return true
    }

    func removeProjects(host: String, ids: Set<String>) {
        var next = value
        next.removeProjects(host: host, ids: ids)
        save(next)
    }

    func removeThreads(host: String, references: Set<String>) {
        var next = value
        let ids = Set(references.map { SidebarOrderID(host: host, item: $0) })
        next.remove(ids, from: .pinned)
        next.remove(ids, from: .chats)
        save(next)
    }

    private func save(_ next: SidebarOrder) {
        guard next != value, let data = try? JSONEncoder().encode(next) else { return }
        defaults.set(data, forKey: key)
        value = next
    }
}

/// Writes the saved Projects catalog off the main thread. A burst of saves
/// collapses to the newest snapshot per key, writes run in order on one queue
/// as soon as it is free (so suspension finds nothing waiting on a timer), and
/// `forget` fences every write scheduled before it, so a late write never
/// restores a forgotten pairing's catalog. Keys name the host and device, so
/// a write cannot land in another pairing's cache. Suspension holds a
/// background grant until the queue drains (`flushBeforeSuspension`).
final class ProjectCatalogWriter: @unchecked Sendable {
    static let shared = ProjectCatalogWriter()
    private let queue = DispatchQueue(label: "com.swaymun.wonder.project-catalog", qos: .utility)
    private let lock = NSLock()
    private var pending: [String: (generation: UInt64, encode: @Sendable () -> Data?)] = [:]
    private var generations: [String: UInt64] = [:]

    func schedule(_ key: String, encode: @escaping @Sendable () -> Data?) {
        let first = lock.withLock {
            defer { pending[key] = (generations[key, default: 0], encode) }
            return pending[key] == nil
        }
        if first { queue.async { self.write(key) } }
    }

    func forget(_ key: String) {
        lock.withLock {
            generations[key, default: 0] &+= 1
            pending[key] = nil
            UserDefaults.standard.removeObject(forKey: key)
        }
    }

    private func write(_ key: String) {
        guard let next = lock.withLock({ pending.removeValue(forKey: key) }), let data = next.encode() else { return }
        lock.withLock {
            // An unchanged catalog (most refreshes) is not written again.
            guard generations[key, default: 0] == next.generation, UserDefaults.standard.data(forKey: key) != data else { return }
            UserDefaults.standard.set(data, forKey: key)
        }
    }

    /// Runs `done` once every write scheduled before the call has finished.
    func flush(_ done: @escaping @Sendable () -> Void) { queue.async(execute: done) }

    /// Leaving the foreground: a background grant keeps the app running until
    /// the newest catalog is written, without blocking the main thread.
    @MainActor func flushBeforeSuspension(grant: CacheBackgroundTask = CacheBackgroundTask(
        begin: { UIApplication.shared.beginBackgroundTask(withName: "Save Projects", expirationHandler: $0) })) {
        flush { Task { @MainActor in grant.finish() } }
    }

    #if WONDER_DIAGNOSTICS
    /// Returns once every write scheduled before the call has finished.
    func settle() async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in flush { done.resume() } }
    }
    #endif
}

extension ConnectionModel {
    /// Present a project thread through the shared conversation surface. It is
    /// identified by its Project and provider thread.
    func projectChat(_ detail: ProjectConversationDetail) -> ChatSummary {
        ChatSummary(conversationId: detail.conversationId, title: detail.title, lastMessagePreview: nil,
                    lastMessageAt: nil, messageCount: 0, deliveryState: nil, hasUnread: detail.hasUnread,
                    isArchived: detail.isArchived == true, isPinned: detail.isPinned)
    }
    func projectDetail(_ chat: ChatSummary) -> ProjectConversationDetail? { projects.details[chat.id] }
    /// Whether work holds back archiving this chat: its own activity says it is
    /// working, or Chats lists it as working (the chat's activity may still be
    /// loading, or have failed to load). The open chat's Archive and its
    /// confirmation both check this, like the Chats row.
    func archiveWaitsForWork(_ chatID: String) -> Bool {
        conversationWorking(chatID) || projects.listsWorking(chatID)
    }
}

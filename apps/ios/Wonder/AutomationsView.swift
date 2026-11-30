import SwiftUI
import WonderPairing

// Automations are T3's scheduled tasks (`T3ScheduledTasks`): the computer
// keeps, schedules and runs them. This screen lists what each paired computer
// keeps and sends T3's own commands; it schedules nothing itself.

extension ConnectionModel {
    /// The computer's scheduled tasks, sent again after every change (`scheduledTasks.subscribe`).
    func t3ScheduledTaskLists() async throws -> T3Stream<T3ScheduledTasks.List> {
        guard let wire = t3, !accessEnded else { throw PairingFailure.response(401) }
        do {
            return try await wire.stream(T3ScheduledTasks.subscribeTag, payload: T3ScheduledTasks.ListInput(), as: T3ScheduledTasks.List.self)
        } catch { throw Self.t3Mapped(error) }
    }
}

/// One computer's automations as the screen shows them.
struct AutomationHostState: Equatable {
    var tasks: [T3ScheduledTasks.Task] = []
    /// The computer's time zone, for fixed-time schedules.
    var timeZone: String?
    var loaded = false
    var loading = false
    var failure: String?
    var changing: Set<String> = []
    /// What the busy row is doing (pausing, starting a run, deleting).
    var progress: [String: String] = [:]
    var changeFailures: [String: String] = [:]
    var notices: [String: String] = [:]
}

/// Follows every listed computer's scheduled tasks while the Automations
/// screen is open, and sends its changes. Each computer has one subscription;
/// a lost one is opened again when the computer is back or the owner asks.
@MainActor final class AutomationFeeds: ObservableObject {
    @Published private(set) var states: [String: AutomationHostState] = [:]
    private var kicks: [String: AsyncStream<Void>.Continuation] = [:]

    func state(_ model: ConnectionModel) -> AutomationHostState { states[model.assignmentScope] ?? AutomationHostState() }

    /// Runs until cancelled (the screen closed or the computers changed).
    func follow(_ models: [ConnectionModel]) async {
        let scopes = Set(models.map(\.assignmentScope))
        states = states.filter { scopes.contains($0.key) }
        await withTaskGroup(of: Void.self) { group in
            for model in models { group.addTask { await self.follow(model) } }
        }
    }

    /// Opens the computer's list again: Try again, or the computer came back.
    func retry(_ model: ConnectionModel) { kicks[model.assignmentScope]?.yield() }

    private func follow(_ model: ConnectionModel) async {
        let scope = model.assignmentScope
        let (wake, kick) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        kicks[scope] = kick
        defer { kicks[scope] = nil }
        kick.yield()
        for await _ in wake {
            guard !Task.isCancelled, model.assignmentScope == scope else { return }
            guard model.macConnected == true, !model.accessEnded, model.t3 != nil else { continue }
            states[scope, default: .init()].loading = true
            states[scope]?.failure = nil
            do {
                for try await list in try await model.t3ScheduledTaskLists() {
                    var state = states[scope] ?? .init()
                    state.tasks = list.tasks; state.timeZone = list.timeZone
                    state.loaded = true; state.loading = false; state.failure = nil
                    let ids = Set(list.tasks.map(\.id))
                    state.changeFailures = state.changeFailures.filter { ids.contains($0.key) }
                    state.notices = state.notices.filter { ids.contains($0.key) }
                    states[scope] = state
                }
                // T3 ended the list; ask again when the computer is reachable.
                states[scope]?.loading = false
            } catch {
                guard !Task.isCancelled else { return }
                // A failure T3 sends on the open list arrives here unmapped.
                let error = ConnectionModel.t3Mapped(error)
                states[scope]?.loading = false
                if error is URLError {
                    // The connection dropped. The rows stay; the list opens again by itself.
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                    kick.yield()
                } else {
                    states[scope]?.failure = Self.words(error, fallback: "Automations couldn’t be loaded.")
                }
            }
        }
    }

    static func words(_ error: Error, fallback: String) -> String {
        if case PairingFailure.hostMessage(_, let detail) = error { return detail }
        if error is URLError { return "Couldn’t reach your computer. Check the connection and try again." }
        return fallback
    }

    /// The task as T3 answered a change, shown before the list says it again.
    func took(_ task: T3ScheduledTasks.Task, on model: ConnectionModel) {
        let scope = model.assignmentScope
        guard var state = states[scope] else { return }
        if let index = state.tasks.firstIndex(where: { $0.id == task.id }) { state.tasks[index] = task } else { state.tasks.append(task) }
        states[scope] = state
    }

    /// One change to one task: the row is busy while T3 answers, and a
    /// refusal shows on the row in T3's words.
    private func change(_ task: T3ScheduledTasks.Task, on model: ConnectionModel, progress: String, failure: String,
                        _ send: () async throws -> Void) async {
        let scope = model.assignmentScope
        guard states[scope]?.changing.contains(task.id) != true, !model.accessEnded, model.macConnected == true else { return }
        states[scope, default: .init()].changing.insert(task.id)
        states[scope]?.progress[task.id] = progress
        states[scope]?.changeFailures[task.id] = nil
        states[scope]?.notices[task.id] = nil
        defer { states[scope]?.changing.remove(task.id); states[scope]?.progress[task.id] = nil }
        do { try await send() } catch {
            guard !Task.isCancelled else { return }
            states[scope]?.changeFailures[task.id] = "\(failure) \(Self.words(error, fallback: "Try again."))"
        }
    }

    func setEnabled(_ task: T3ScheduledTasks.Task, _ enabled: Bool, on model: ConnectionModel) async {
        await change(task, on: model, progress: enabled ? "Resuming…" : "Pausing…",
                     failure: "Couldn’t \(enabled ? "resume" : "pause") this automation.") {
            let answer = try await model.t3Call(T3ScheduledTasks.setEnabledTag, payload: T3ScheduledTasks.SetEnabled(id: task.id, enabled: enabled),
                                                as: T3ScheduledTasks.Changed.self)
            took(answer.task, on: model)
        }
    }

    func runNow(_ task: T3ScheduledTasks.Task, on model: ConnectionModel) async {
        await change(task, on: model, progress: "Starting…", failure: "Couldn’t run this automation.") {
            let answer = try await model.t3Call(T3ScheduledTasks.runNowTag, payload: T3ScheduledTasks.Reference(id: task.id),
                                                as: T3ScheduledTasks.Changed.self)
            took(answer.task, on: model)
            states[model.assignmentScope]?.notices[task.id] = answer.task.resolvedThreadMode == "new_thread"
                ? "The reply appears in a new chat." : "The reply appears in its chat."
        }
    }

    func delete(_ task: T3ScheduledTasks.Task, on model: ConnectionModel) async {
        await change(task, on: model, progress: "Deleting…", failure: "Couldn’t delete this automation.") {
            _ = try await model.t3Call(T3ScheduledTasks.deleteTag, payload: T3ScheduledTasks.Reference(id: task.id),
                                       as: T3ScheduledTasks.Reference.self)
            states[model.assignmentScope]?.tasks.removeAll { $0.id == task.id }
        }
    }
}

/// The form the page has open: one computer's automation, or a new one for it.
/// The page owns it (not the lazy rows), so scrolling cannot drop the form.
private struct AutomationEditorContext: Identifiable, Hashable {
    let id = UUID()
    let scope: String
    let task: T3ScheduledTasks.Task?
    let timeZone: String?
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// Where a task's runs go, in words, from the computer's Projects and chats.
@MainActor private func automationDestination(_ task: T3ScheduledTasks.Task, on model: ConnectionModel) -> (text: String, chat: String?) {
    let shell = model.t3ShellSnapshot
    let project = shell?.projects.first { $0.id == task.projectId }?.title ?? "Project unavailable"
    if let thread = task.threadId {
        let title = (shell?.threads.first { $0.id == thread } ?? shell?.archivedThreads.first { $0.id == thread })?.title
        return ("\(project) · \(title ?? "Chat")", title == nil ? nil : thread)
    }
    return (task.resolvedThreadMode == "new_thread" ? "\(project) · New chat each run" : "\(project) · Its own chat, from the first run", nil)
}

/// Automations of every paired computer in one list, opened from the sidebar as
/// a full screen in the chat column. Each card names its computer when several
/// are paired; its actions go to that computer. New and Edit push their form.
struct AutomationsView: View {
    let models: [ConnectionModel]
    /// Opens the chat an automation posts into, on its computer (its host
    /// installation and the chat). Without it rows only name the chat.
    var openChat: ((_ host: String, _ conversation: String) -> Void)? = nil
    @StateObject private var feeds = AutomationFeeds()
    @State private var editor: AutomationEditorContext?

    private var listable: [ConnectionModel] { models.filter { $0.macConnected == true && !$0.accessEnded && $0.t3 != nil } }
    /// Only computers whose list was actually read count: an offline or failed
    /// one says so in its own rows and says nothing about being empty.
    /// A computer that went offline after its list loaded is not counted either.
    private var everyLoaded: Bool { !models.isEmpty && models.allSatisfy { model in listable.contains { $0 === model } && feeds.state(model).loaded } }
    private var isEmpty: Bool { models.allSatisfy { feeds.state($0).tasks.isEmpty } }
    private var canCreate: Bool { !listable.isEmpty }

    var body: some View {
        WonderForm {
            ForEach(models, id: \.assignmentScope) { model in
                AutomationsHostRows(model: model, feeds: feeds, labelled: models.count > 1, openChat: openChat, editor: $editor,
                                    startNew: canCreate && listable.contains { $0 === model } ? { startNew(on: model) } : nil)
            }
            if everyLoaded && isEmpty {
                Section {
                    Text("No automations yet.")
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("automations-empty")
                }
            }
            Section {
                newAutomationControl
            } footer: {
                Text(canCreate ? "Runs a task on a schedule, in a Project on your computer."
                         : "New automations need a connected computer.")
            }
        }
        .settingsNavigationTitle("Automations")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: models.map(\.assignmentScope)) { await feeds.follow(models) }
        .navigationDestination(item: $editor) { context in
            if let model = models.first(where: { $0.assignmentScope == context.scope }) {
                AutomationEditor(model: model, task: context.task, timeZone: context.timeZone) { saved in
                    feeds.took(saved, on: model)
                    editor = nil
                }
            }
        }
    }

    private func startNew(on model: ConnectionModel) {
        editor = AutomationEditorContext(scope: model.assignmentScope, task: nil, timeZone: feeds.state(model).timeZone)
    }

    /// One computer creates directly; several ask which one first.
    @ViewBuilder private var newAutomationControl: some View {
        if models.count > 1 {
            Menu {
                ForEach(models, id: \.assignmentScope) { model in
                    Button(model.macName) { startNew(on: model) }
                        .disabled(!listable.contains { $0 === model })
                }
            } label: {
                Label("New automation", systemImage: "plus")
            }
            .disabled(!canCreate)
            .accessibilityIdentifier("project-automation-new")
        } else {
            Button("New automation", systemImage: "plus") { if let model = models.first { startNew(on: model) } }
                .disabled(!canCreate)
                .accessibilityIdentifier("project-automation-new")
        }
    }
}

/// One computer's automations as rows of the shared list. Every request goes
/// to this computer.
private struct AutomationsHostRows: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject var feeds: AutomationFeeds
    let labelled: Bool
    var openChat: ((_ host: String, _ conversation: String) -> Void)?
    @Binding var editor: AutomationEditorContext?
    /// New automation on this computer, for the Diagnostics driver (the page's own button is outside these rows).
    var startNew: (() -> Void)? = nil
    @State private var deleting: T3ScheduledTasks.Task?
    @AppStorage(ActionConfirmation.deleteKey) private var confirmDelete = ActionConfirmation.deleteDefault

    private var state: AutomationHostState { feeds.state(model) }
    private var reachable: Bool { model.macConnected == true && !model.accessEnded }

    var body: some View {
        Section {
            // One message per state. Offline is the computer's name with a red dot and nothing to
            // press: it reconnects on its own and its automations load when it answers.
            if model.accessEnded {
                Label("Access ended on \(model.macName). Pair this device again to manage automations.", systemImage: "wifi.slash")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("automations-offline")
            } else if model.macConnected != true {
                HStack(spacing: 8) {
                    Text(model.macName).foregroundStyle(.secondary)
                    Circle().fill(Color.red).frame(width: 8, height: 8).accessibilityHidden(true)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(model.macName), offline")
                .accessibilityIdentifier("automations-offline")
            } else if model.t3 == nil {
                Text("Update Cupola on \(model.macName) to use automations.")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("automations-unavailable")
            } else if let failure = state.failure {
                VStack(alignment: .leading, spacing: 4) {
                    Text(labelled ? "\(model.macName): \(failure)" : failure).foregroundStyle(.secondary)
                        .accessibilityIdentifier("automations-failure")
                    Button("Try again") { feeds.retry(model) }
                        .disabled(state.loading)
                        .accessibilityIdentifier("automations-retry")
                }
            }
            // Only while nothing can show yet. Shown from the first render, not from the
            // load's start, so a connected computer is never a blank section.
            if reachable, model.t3 != nil, state.failure == nil, !state.loaded {
                ProgressView("Loading automations…")
                    .accessibilityIdentifier("automations-loading")
            }
            ForEach(state.tasks) { task in
                automationRow(task)
            }
        }
        #if WONDER_DIAGNOSTICS
        .background(DiagnosticDriverSurface(surface: driverSurface))
        #endif
        .onChange(of: model.macConnected) { _, connected in
            if connected == true { feeds.retry(model) }
        }
        .confirmationDialog("Delete \(deleting?.title ?? "automation")?", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible, presenting: deleting) { task in
            Button("Delete automation", role: .destructive) { Task { await feeds.delete(task, on: model) } }
                .accessibilityIdentifier("automation-delete-confirm")
        } message: { _ in
            Text("It stops running. Messages it already posted stay in their chat.")
        }
    }

    @ViewBuilder private func automationRow(_ task: T3ScheduledTasks.Task) -> some View {
        let busy = state.changing.contains(task.id)
        let destination = automationDestination(task, on: model)
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(task.title).font(.headline)
                Spacer(minLength: 8)
                if labelled {
                    Label(model.macName, systemImage: "desktopcomputer")
                        .font(.caption).foregroundStyle(.secondary)
                        .lineLimit(1)
                        .accessibilityIdentifier("automation-computer:\(task.id)")
                }
            }
            if let openChat, let chat = destination.chat, let host = model.connection?.credential.hostInstallationId {
                // Saved history opens offline too, so this stays available.
                Button {
                    openChat(host, chat)
                } label: {
                    Label(destination.text, systemImage: "bubble.left.and.bubble.right")
                        .font(.subheadline)
                        .frame(minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Open chat: \(destination.text)")
                .accessibilityIdentifier("automation-open-chat:\(task.id)")
            } else {
                Text(destination.text)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("automation-destination:\(task.id)")
            }
            VStack(alignment: .leading, spacing: 3) {
                Label(T3ScheduledTasks.scheduleText(task.schedule, timeZone: state.timeZone), systemImage: "repeat")
                    .accessibilityIdentifier("automation-repeat:\(task.id)")
                if !task.enabled {
                    Label("Paused", systemImage: "pause.circle")
                        .accessibilityIdentifier("automation-paused:\(task.id)")
                } else if !task.schedule.isWebhook {
                    Label("Next: \(Self.time(task.nextRunAt) ?? "not scheduled")", systemImage: "calendar")
                }
                lastRunLabel(task)
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            if let notice = state.notices[task.id] {
                Text(notice).font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("automation-run-notice:\(task.id)")
            }
            if let error = state.changeFailures[task.id] {
                Text(error).font(.caption).foregroundStyle(.red)
                    .accessibilityIdentifier("automation-change-failure:\(task.id)")
            }
            HStack(spacing: 20) {
                rowButton(task.enabled ? "Pause" : "Resume", id: "automation-toggle:\(task.id)", disabled: busy || !reachable) {
                    Task { await feeds.setEnabled(task, !task.enabled, on: model) }
                }
                // A webhook's settings are changed on the computer; T3 runs it only when its webhook is called.
                if task.schedule.isEditable {
                    rowButton("Edit", id: "automation-edit:\(task.id)", disabled: busy || !reachable) {
                        editor = AutomationEditorContext(scope: model.assignmentScope, task: task, timeZone: state.timeZone)
                    }
                }
                if !task.schedule.isWebhook {
                    rowButton("Run now", id: "automation-run:\(task.id)", disabled: busy || task.isRunning || !reachable) {
                        Task { await feeds.runNow(task, on: model) }
                    }
                }
                Spacer(minLength: 0)
                Button(role: .destructive) {
                    if confirmDelete { deleting = task } else { Task { await feeds.delete(task, on: model) } }
                } label: {
                    Text("Delete")
                        .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(busy || !reachable)
                .accessibilityIdentifier("automation-delete:\(task.id)")
            }
            if busy, let progress = state.progress[task.id] {
                ProgressView(progress)
                    .font(.caption)
                    .accessibilityIdentifier("automation-changing:\(task.id)")
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("automation-row:\(task.id)")
    }

    #if WONDER_DIAGNOSTICS
    /// The rows as the Diagnostics driver reads and presses them, for the Duo
    /// whose taps are gated (#387). Same ids and actions as the visible rows;
    /// with several computers each one's rows register their own surface.
    private var driverSurface: DiagnosticTestDriver.Surface {
        .init(priority: 20, state: { ["route": "automations"] }, controls: {
            typealias Control = DiagnosticTestDriver.Control
            if let task = deleting {
                return [Control(id: "automation-delete-confirm", label: "Delete automation", tap: {
                    deleting = nil
                    Task { await feeds.delete(task, on: model) }
                })]
            }
            var controls: [Control] = []
            if model.accessEnded || model.macConnected != true { controls.append(Control(id: "automations-offline", label: model.macName)) }
            if let failure = state.failure {
                controls.append(Control(id: "automations-failure", label: failure))
                controls.append(Control(id: "automations-retry", label: "Try again", enabled: !state.loading, tap: { feeds.retry(model) }))
            }
            for task in state.tasks {
                let busy = state.changing.contains(task.id)
                controls.append(Control(id: "automation-row:\(task.id)", label: task.title))
                let destination = automationDestination(task, on: model)
                if let openChat, let chat = destination.chat, let host = model.connection?.credential.hostInstallationId {
                    controls.append(Control(id: "automation-open-chat:\(task.id)", label: "Open chat: \(destination.text)", tap: { openChat(host, chat) }))
                } else {
                    controls.append(Control(id: "automation-destination:\(task.id)", label: destination.text))
                }
                controls.append(Control(id: "automation-repeat:\(task.id)", label: T3ScheduledTasks.scheduleText(task.schedule, timeZone: state.timeZone)))
                if !task.enabled { controls.append(Control(id: "automation-paused:\(task.id)", label: "Paused")) }
                if task.isRunning { controls.append(Control(id: "automation-running:\(task.id)", label: "Running now")) }
                if task.lastRunStatus == "failed" {
                    controls.append(Control(id: "automation-last-failure:\(task.id)", label: task.lastRunError ?? "Open its chat for details."))
                }
                if let notice = state.notices[task.id] { controls.append(Control(id: "automation-run-notice:\(task.id)", label: notice)) }
                if let error = state.changeFailures[task.id] { controls.append(Control(id: "automation-change-failure:\(task.id)", label: error)) }
                controls.append(Control(id: "automation-toggle:\(task.id)", label: task.enabled ? "Pause" : "Resume", enabled: !busy && reachable, tap: {
                    Task { await feeds.setEnabled(task, !task.enabled, on: model) }
                }))
                if task.schedule.isEditable {
                    controls.append(Control(id: "automation-edit:\(task.id)", label: "Edit", enabled: !busy && reachable, tap: {
                        editor = AutomationEditorContext(scope: model.assignmentScope, task: task, timeZone: state.timeZone)
                    }))
                }
                if !task.schedule.isWebhook {
                    controls.append(Control(id: "automation-run:\(task.id)", label: "Run now", enabled: !busy && !task.isRunning && reachable, tap: {
                        Task { await feeds.runNow(task, on: model) }
                    }))
                }
                controls.append(Control(id: "automation-delete:\(task.id)", label: "Delete", enabled: !busy && reachable, tap: {
                    if confirmDelete { deleting = task } else { Task { await feeds.delete(task, on: model) } }
                }))
            }
            controls.append(Control(id: "project-automation-new", label: "New automation", enabled: startNew != nil, tap: { startNew?() }))
            return controls
        })
    }
    #endif

    private func rowButton(_ title: String, id: String, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .disabled(disabled)
        .accessibilityIdentifier(id)
    }

    /// The newest run: why the task cannot run, a failure in the computer's
    /// words, a run in progress, or when it last ran.
    @ViewBuilder private func lastRunLabel(_ task: T3ScheduledTasks.Task) -> some View {
        if let blocked = task.blockedByPolicy {
            Label(blocked, systemImage: "exclamationmark.triangle")
                .foregroundStyle(.red)
                .accessibilityIdentifier("automation-blocked:\(task.id)")
        } else if task.isRunning {
            Label("Running now", systemImage: "clock.arrow.circlepath")
                .accessibilityIdentifier("automation-running:\(task.id)")
        } else if task.lastRunStatus == "failed" {
            Label("Last run failed\(Self.time(task.lastRunAt).map { " (\($0))" } ?? ""): \(task.lastRunError ?? "Open its chat for details.")",
                  systemImage: "clock.badge.exclamationmark")
                .foregroundStyle(.red)
                .accessibilityIdentifier("automation-last-failure:\(task.id)")
        } else {
            Label("Last: \(Self.time(task.lastRunAt) ?? "never")", systemImage: "clock")
        }
    }

    private static func time(_ value: String?) -> String? {
        T3ScheduledTasks.date(value)?.formatted(date: .abbreviated, time: .shortened)
    }
}

/// How the form's schedule repeats.
private enum AutomationRepeat: String, CaseIterable, Identifiable {
    case fixed, interval, once
    var id: String { rawValue }
    var title: String {
        switch self {
        case .fixed: "At a set time"
        case .interval: "Every so often"
        case .once: "Once"
        }
    }
}

/// The days a fixed-time task runs on, as the form offers them. `days` keeps
/// a set saved elsewhere (Monday and Thursday) until the owner picks another.
private enum AutomationDays: Hashable {
    case everyDay, weekdays, one(Int), days([Int])

    init(_ weekdays: [Int]) {
        let set = Set(weekdays)
        if set.isEmpty || set.count == 7 { self = .everyDay }
        else if set == [1, 2, 3, 4, 5] { self = .weekdays }
        else if set.count == 1, let day = set.first { self = .one(day) }
        else { self = .days(set.sorted()) }
    }

    var weekdays: [Int] {
        switch self {
        case .everyDay: []
        case .weekdays: [1, 2, 3, 4, 5]
        case .one(let day): [day]
        case .days(let days): days
        }
    }

    var title: String {
        switch self {
        case .everyDay: "Every day"
        case .weekdays: "Weekdays"
        case .one(let day): "Every \(T3ScheduledTasks.weekdayName(day))"
        case .days(let days): days.map { T3ScheduledTasks.weekdayName($0, short: true) }.joined(separator: ", ")
        }
    }
}

/// New automation, or an edit of one: its name and prompt, when it runs and
/// whether it is on. A new one also picks its Project and where its runs go.
/// What T3 keeps beyond that (model, permissions, workspace) is sent back as
/// it is on an edit.
private struct AutomationEditor: View {
    @ObservedObject var model: ConnectionModel
    @ObservedObject private var projects: ProjectLibrary
    let task: T3ScheduledTasks.Task?
    /// The computer's time zone, for fixed times.
    let timeZone: String?
    let onSaved: (T3ScheduledTasks.Task) -> Void

    @State private var name: String
    @State private var prompt: String
    @State private var isActive: Bool
    @State private var repeats: AutomationRepeat
    @State private var days: AutomationDays
    @State private var time: Date
    @State private var everyMinutes: Int
    @State private var runAt: Date
    @State private var projectID = ""
    /// Empty starts a new chat each run.
    @State private var threadID = ""
    @State private var saveFailure: String?
    @State private var saving = false
    /// One per form: a save retried after a lost answer is the same task.
    @State private var requestID = UUID().uuidString
    #if WONDER_DIAGNOSTICS
    /// The field the Diagnostics driver types into: the last one it pressed.
    @State private var driverField = "name"
    #endif
    private let savedDays: AutomationDays?
    private let savedRunAt: String?

    private static let intervals = [5, 15, 30, 60, 120, 240, 360, 720, 1440]

    init(model: ConnectionModel, task: T3ScheduledTasks.Task?, timeZone: String?, onSaved: @escaping (T3ScheduledTasks.Task) -> Void) {
        self.model = model; self.task = task; self.timeZone = timeZone; self.onSaved = onSaved
        projects = model.projects
        _name = State(initialValue: task?.title ?? "")
        _prompt = State(initialValue: task?.prompt ?? "")
        _isActive = State(initialValue: task?.enabled ?? true)
        var repeats = AutomationRepeat.fixed, days = AutomationDays.everyDay, clock = (hour: 9, minute: 0), minutes = 60
        var runAt = Calendar.current.date(byAdding: .day, value: 1, to: Date()) ?? Date(), savedRunAt: String?
        switch task?.schedule {
        case .interval(let everyMs)?:
            repeats = .interval
            minutes = max(1, everyMs / 60_000)
        case .fixedTime(let timeOfDay, let weekdays)?:
            days = AutomationDays(weekdays)
            clock = T3ScheduledTasks.clock(timeOfDay) ?? clock
        case .once(let at)?:
            repeats = .once
            savedRunAt = at
            runAt = T3ScheduledTasks.date(at) ?? runAt
        default: break
        }
        _repeats = State(initialValue: repeats)
        _days = State(initialValue: days)
        _everyMinutes = State(initialValue: minutes)
        _runAt = State(initialValue: runAt)
        _time = State(initialValue: Calendar.current.date(bySettingHour: clock.hour, minute: clock.minute, second: 0, of: Date()) ?? Date())
        if case .days = days { savedDays = days } else { savedDays = nil }
        self.savedRunAt = savedRunAt
    }

    private var openProjects: [T3ProjectShell] {
        (model.t3ShellSnapshot?.projects ?? []).filter { $0.archivedAt == nil }
            .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }

    /// The Project's chats a task can continue, newest first.
    private var chats: [T3ThreadShell] {
        (model.t3ShellSnapshot?.threads ?? [])
            .filter { $0.projectId == projectID && $0.archivedAt == nil && T3Projection.isListed($0) }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    /// The model and permission mode a new task's own chats start with: the
    /// computer's default model and its mode for new chats.
    private var newChatModel: T3ModelSelection? {
        T3ScheduledTasks.defaultModel(projects.t3Providers, preferred: model.t3ProviderSettings.defaultModel)
    }
    private var newChatMode: T3RuntimeMode { model.t3AgentSettings?.runtimeMode ?? .approvalRequired }

    private var newChatModelName: String? {
        guard let selection = newChatModel, case .string(let instance)? = selection.instanceId, case .string(let slug) = selection.model,
              let provider = projects.t3Providers?.provider(instanceId: instance) else { return nil }
        let title = provider.settingsModels.first { $0.id == slug }?.name ?? slug
        // "Claude Opus 5.5" already names its provider; "GPT-6" does not.
        return title.localizedCaseInsensitiveContains(provider.name) ? title : "\(provider.name) \(title)"
    }

    var body: some View {
        WonderForm {
            Section {
                if let task {
                    Text(automationDestination(task, on: model).text)
                        .accessibilityIdentifier("project-automation-target")
                } else if openProjects.isEmpty {
                    if computerIsOffline(model) { ComputerOfflineRow(model: model) }
                    else { Text("Add a Project, then schedule a task in it here.").foregroundStyle(.secondary) }
                } else {
                    Picker("Project", selection: $projectID) {
                        ForEach(openProjects, id: \.id) { project in Text(project.title).tag(project.id) }
                    }
                    .accessibilityIdentifier("project-automation-project")
                    Picker("Chat", selection: $threadID) {
                        Text("New chat each run").tag("")
                        ForEach(chats, id: \.id) { chat in Text(chat.title).tag(chat.id) }
                    }
                    .accessibilityIdentifier("project-automation-thread")
                }
            } header: {
                Text("Runs in")
            } footer: {
                if task == nil, !openProjects.isEmpty { Text(destinationNote).accessibilityIdentifier("project-automation-destination-note") }
            }
            Section("Task") {
                TextField("Name", text: $name)
                    .accessibilityIdentifier("project-automation-name")
                TextField("What should the agent do?", text: $prompt, axis: .vertical)
                    .lineLimit(3...6)
                    .accessibilityIdentifier("project-automation-prompt")
            }
            Section("Schedule") {
                Picker("Repeat", selection: $repeats) {
                    ForEach(AutomationRepeat.allCases) { option in Text(option.title).tag(option) }
                }
                .accessibilityIdentifier("project-automation-repeat")
                switch repeats {
                case .fixed:
                    Picker("Days", selection: $days) {
                        Text(AutomationDays.everyDay.title).tag(AutomationDays.everyDay)
                        Text(AutomationDays.weekdays.title).tag(AutomationDays.weekdays)
                        if let savedDays { Text(savedDays.title).tag(savedDays) }
                        ForEach([1, 2, 3, 4, 5, 6, 0], id: \.self) { day in
                            Text(AutomationDays.one(day).title).tag(AutomationDays.one(day))
                        }
                    }
                    .accessibilityIdentifier("project-automation-day")
                    DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                        .accessibilityIdentifier("project-automation-time")
                    Text(clockNote)
                        .font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("project-automation-zone")
                case .interval:
                    Picker("Every", selection: $everyMinutes) {
                        ForEach((Self.intervals + [everyMinutes]).sorted().uniqued(), id: \.self) { minutes in
                            Text(Self.intervalTitle(minutes)).tag(minutes)
                        }
                    }
                    .accessibilityIdentifier("project-automation-interval")
                case .once:
                    DatePicker("When", selection: $runAt)
                        .accessibilityIdentifier("project-automation-run-at")
                }
                Toggle("Active", isOn: $isActive).systemSwitch()
                    .accessibilityIdentifier("project-automation-active")
            }
        }
        .disabled(saving)
        .safeAreaInset(edge: .top) { failureBanner }
        .navigationTitle(task == nil ? "New automation" : "Edit automation")
        .navigationBarTitleDisplayMode(.inline)
        // Back leaves without saving; it waits while a save is in flight.
        .navigationBarBackButtonHidden(saving)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if saving {
                    ProgressView().accessibilityIdentifier("project-automation-saving")
                } else {
                    Button("Save") { Task { await save() } }
                        .disabled(!canSave)
                        .accessibilityIdentifier("project-automation-save")
                }
            }
        }
        .onAppear { if task == nil, projectID.isEmpty { projectID = (openProjects.first { $0.pinnedAt != nil } ?? openProjects.first)?.id ?? "" } }
        .onChange(of: openProjects.map(\.id)) { _, ids in
            if task == nil, !ids.contains(projectID) { projectID = ids.first ?? "" }
        }
        .onChange(of: projectID) { threadID = "" }
        #if WONDER_DIAGNOSTICS
        .background(DiagnosticDriverSurface(surface: driverSurface))
        #endif
    }

    #if WONDER_DIAGNOSTICS
    /// The form as the Diagnostics driver fills and saves it (Duo taps are gated, #387).
    private var driverSurface: DiagnosticTestDriver.Surface {
        .init(priority: 30, state: { ["route": "automation-editor"] }, controls: {
            typealias Control = DiagnosticTestDriver.Control
            var controls: [Control] = []
            if let task { controls.append(Control(id: "project-automation-target", label: automationDestination(task, on: model).text)) }
            else if !openProjects.isEmpty {
                controls.append(Control(id: "project-automation-project", label: openProjects.first { $0.id == projectID }?.title ?? ""))
                controls.append(Control(id: "project-automation-destination-note", label: destinationNote))
            }
            controls.append(Control(id: "project-automation-name", label: name, tap: { driverField = "name" }))
            controls.append(Control(id: "project-automation-prompt", label: prompt, tap: { driverField = "prompt" }))
            if repeats == .fixed { controls.append(Control(id: "project-automation-zone", label: clockNote)) }
            if let saveFailure { controls.append(Control(id: "project-automation-save-failure", label: saveFailure)) }
            controls.append(saving ? Control(id: "project-automation-saving", label: "Saving")
                : Control(id: "project-automation-save", label: "Save", enabled: canSave, tap: { Task { await save() } }))
            return controls
        }, actions: ["type": { args in
            let text = args["text"] ?? ""
            if driverField == "prompt" { prompt += text } else { name += text }
        }])
    }
    #endif

    private static func intervalTitle(_ minutes: Int) -> String {
        if minutes % 60 != 0 { return minutes == 1 ? "Minute" : "\(minutes) minutes" }
        return minutes == 60 ? "Hour" : "\(minutes / 60) hours"
    }

    private var clockNote: String {
        guard let timeZone, let zone = TimeZone(identifier: timeZone) else { return "Times use \(model.macName)’s clock." }
        return "Times use \(model.macName)’s clock (\(zone.localizedName(for: .generic, locale: .current) ?? zone.identifier))."
    }

    private var destinationNote: String {
        guard threadID.isEmpty else { return "Each run continues this chat, with its model and permissions." }
        guard let model = newChatModelName else { return "No agent on \(self.model.macName) can start a chat right now." }
        return "Each run starts a chat in the Project’s folder on \(model), with \(T3ThreadModes.title(newChatMode)) permissions."
    }

    @ViewBuilder private var failureBanner: some View {
        if let saveFailure {
            Text(saveFailure)
                .font(.subheadline)
                .foregroundStyle(.red)
                .accessibilityIdentifier("project-automation-save-failure")
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(.regularMaterial)
        }
    }

    private var canSave: Bool {
        !saving && model.macConnected == true && !model.accessEnded
            && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (task != nil || (!projectID.isEmpty && newChatModel != nil))
            && (repeats != .once || runAt > Date() || savedRunAt != nil)
    }

    private var schedule: T3ScheduledTasks.Schedule {
        switch repeats {
        case .fixed:
            return .fixedTime(timeOfDay: T3ScheduledTasks.timeOfDay(hour: Calendar.current.component(.hour, from: time),
                                                                   minute: Calendar.current.component(.minute, from: time)),
                              weekdays: days.weekdays)
        case .interval: return .interval(everyMs: everyMinutes * 60_000)
        case .once:
            // An untouched time goes back as T3 saved it.
            if let savedRunAt, let saved = T3ScheduledTasks.date(savedRunAt), abs(saved.timeIntervalSince(runAt)) < 1 { return .once(runAt: savedRunAt) }
            let whole = Calendar.current.date(bySetting: .second, value: 0, of: runAt) ?? runAt
            return .once(runAt: ISO8601DateFormatter().string(from: whole))
        }
    }

    @MainActor private func save() async {
        guard canSave else { return }
        let scope = model.assignmentScope
        let draft = T3ScheduledTasks.Draft(title: name, prompt: prompt, enabled: isActive, schedule: schedule,
                                           projectId: task?.projectId ?? projectID, threadId: task?.threadId ?? (threadID.isEmpty ? nil : threadID))
        let input: T3ScheduledTasks.Upsert
        if let task { input = T3ScheduledTasks.edit(task, draft) }
        else if let selection = newChatModel {
            input = T3ScheduledTasks.create(draft, model: selection, runtimeMode: newChatMode, requestID: requestID)
        } else { return }
        saving = true; saveFailure = nil
        defer { if scope == model.assignmentScope { saving = false } }
        do {
            let answer = try await model.t3Call(T3ScheduledTasks.upsertTag, payload: input, as: T3ScheduledTasks.Changed.self)
            guard scope == model.assignmentScope, !Task.isCancelled else { return }
            onSaved(answer.task)
        } catch {
            guard scope == model.assignmentScope, !Task.isCancelled else { return }
            saveFailure = AutomationFeeds.words(error, fallback: "Couldn’t save this automation. Try again.")
        }
    }
}

private extension Array where Element: Hashable {
    /// The elements in order, each once.
    func uniqued() -> [Element] {
        var seen = Set<Element>()
        return filter { seen.insert($0).inserted }
    }
}

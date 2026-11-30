import Foundation

/// Automations on a computer that serves T3: T3's scheduled tasks
/// (`packages/contracts/src/scheduledTask.ts`, T3 Code v0.1.11). The list is a
/// stream that sends every task again after each change
/// (`scheduledTasks.subscribe`); `upsert`, `setEnabled`, `delete` and `runNow`
/// change one task. T3 schedules and runs them; the phone only shows and
/// edits what T3 keeps.
public enum T3ScheduledTasks {
    public static let subscribeTag = "scheduledTasks.subscribe"
    public static let upsertTag = "scheduledTasks.upsert"
    public static let setEnabledTag = "scheduledTasks.setEnabled"
    public static let deleteTag = "scheduledTasks.delete"
    public static let runNowTag = "scheduledTasks.runNow"
    public static let tags: Set<String> = [subscribeTag, upsertTag, setEnabledTag, deleteTag, runNowTag]

    /// T3's shortest repeat.
    public static let minimumIntervalMs = 60_000

    // MARK: Records

    /// When a task runs. A webhook's settings (and a kind this build does not
    /// know) are kept whole: the phone names them and does not change them.
    public enum Schedule: Codable, Equatable, Sendable {
        case interval(everyMs: Int)
        /// `timeOfDay` is HH:MM on the computer's clock; no weekdays is every day (0 is Sunday).
        case fixedTime(timeOfDay: String, weekdays: [Int])
        /// An ISO date and time with an offset.
        case once(runAt: String)
        case webhook(T3JSON)
        case unknown(T3JSON)

        private enum Keys: String, CodingKey { case type, everyMs, timeOfDay, weekdays, runAt }

        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: Keys.self)
            switch try values.decode(String.self, forKey: .type) {
            case "interval": self = .interval(everyMs: try values.decode(Int.self, forKey: .everyMs))
            case "fixed_time":
                self = .fixedTime(timeOfDay: try values.decode(String.self, forKey: .timeOfDay),
                                  weekdays: try values.decodeIfPresent([Int].self, forKey: .weekdays) ?? [])
            case "once": self = .once(runAt: try values.decode(String.self, forKey: .runAt))
            case "webhook": self = .webhook(try T3JSON(from: decoder))
            default: self = .unknown(try T3JSON(from: decoder))
            }
        }

        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: Keys.self)
            switch self {
            case .interval(let everyMs):
                try values.encode("interval", forKey: .type)
                try values.encode(everyMs, forKey: .everyMs)
            case .fixedTime(let timeOfDay, let weekdays):
                try values.encode("fixed_time", forKey: .type)
                try values.encode(timeOfDay, forKey: .timeOfDay)
                if !weekdays.isEmpty { try values.encode(weekdays, forKey: .weekdays) }
            case .once(let runAt):
                try values.encode("once", forKey: .type)
                try values.encode(runAt, forKey: .runAt)
            case .webhook(let whole), .unknown(let whole):
                try whole.encode(to: encoder)
            }
        }

        public var isWebhook: Bool { if case .webhook = self { true } else { false } }
        /// Whether the phone's form can show and change it.
        public var isEditable: Bool {
            switch self {
            case .interval, .fixedTime, .once: true
            case .webhook, .unknown: false
            }
        }
    }

    /// T3's `ScheduledTask`. Fields the phone does not show are kept so an
    /// edit sends them back unchanged.
    public struct Task: Codable, Equatable, Sendable, Identifiable {
        public var id: String
        public var title: String
        public var prompt: String
        public var enabled: Bool
        public var schedule: Schedule
        public var projectId: String
        /// The chat its runs go to; nil until a new-chat task has run, or for one that starts a chat each run.
        public var threadId: String?
        /// `new_thread`, `continue` or `fresh_session`; absent from older servers.
        public var threadMode: String?
        public var workspaceStrategy: T3JSON
        public var modelSelection: T3ModelSelection
        public var runtimeMode: T3RuntimeMode
        public var interactionMode: T3ProviderInteractionMode
        public var createdBy: T3Actor?
        public var creationSource: T3CreationSource?
        public var createdAt: String?
        public var updatedAt: String?
        public var nextRunAt: String?
        public var lastRunAt: String?
        /// `never`, `running`, `succeeded` or `failed`.
        public var lastRunStatus: String
        public var lastRunError: String?
        public var runCount: Int
        public var webhook: T3JSON?
        /// Why the task cannot run whatever `enabled` says, in T3's words.
        public var blockedByPolicy: String?

        public init(id: String, title: String, prompt: String, enabled: Bool, schedule: Schedule, projectId: String,
                    threadId: String? = nil, threadMode: String? = nil, workspaceStrategy: T3JSON = .object(["type": .string("root")]),
                    modelSelection: T3ModelSelection, runtimeMode: T3RuntimeMode, interactionMode: T3ProviderInteractionMode = .default,
                    createdBy: T3Actor? = .user, creationSource: T3CreationSource? = nil, createdAt: String? = nil,
                    updatedAt: String? = nil, nextRunAt: String? = nil, lastRunAt: String? = nil, lastRunStatus: String = "never",
                    lastRunError: String? = nil, runCount: Int = 0, webhook: T3JSON? = nil, blockedByPolicy: String? = nil) {
            self.id = id; self.title = title; self.prompt = prompt; self.enabled = enabled; self.schedule = schedule
            self.projectId = projectId; self.threadId = threadId; self.threadMode = threadMode
            self.workspaceStrategy = workspaceStrategy; self.modelSelection = modelSelection; self.runtimeMode = runtimeMode
            self.interactionMode = interactionMode; self.createdBy = createdBy; self.creationSource = creationSource
            self.createdAt = createdAt; self.updatedAt = updatedAt; self.nextRunAt = nextRunAt; self.lastRunAt = lastRunAt
            self.lastRunStatus = lastRunStatus; self.lastRunError = lastRunError; self.runCount = runCount
            self.webhook = webhook; self.blockedByPolicy = blockedByPolicy
        }

        /// T3's `scheduledTaskThreadMode`: a server before thread modes continues a bound chat.
        public var resolvedThreadMode: String { threadMode ?? (threadId == nil ? "new_thread" : "continue") }
        public var isRunning: Bool { lastRunStatus == "running" }
    }

    /// One item of `scheduledTasks.subscribe`: every task, and the
    /// computer's time zone for fixed-time schedules (absent from older servers).
    public struct List: Decodable, Equatable, Sendable {
        public var tasks: [Task]
        public var timeZone: String?

        public init(tasks: [Task], timeZone: String? = nil) { self.tasks = tasks; self.timeZone = timeZone }

        private enum Keys: String, CodingKey { case tasks, timeZone }

        /// A task this build cannot read is left out, as T3's own clients
        /// leave it out (`ForwardCompatibleArray`), instead of failing the list.
        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: Keys.self)
            let raw = try values.decode([T3JSON].self, forKey: .tasks)
            let encoder = JSONEncoder(), reader = JSONDecoder()
            tasks = raw.compactMap { item in (try? encoder.encode(item)).flatMap { try? reader.decode(Task.self, from: $0) } }
            timeZone = try values.decodeIfPresent(String.self, forKey: .timeZone)
        }
    }

    // MARK: Requests

    /// `scheduledTasks.subscribe`'s payload (`ScheduledTaskListInput`): an empty object, not null.
    public struct ListInput: Codable, Equatable, Sendable {
        public init() {}
    }

    /// `scheduledTasks.upsert` (`ScheduledTaskUpsertInput`). A new task has no
    /// `id` and names its `commandId`, so a save retried after a lost answer
    /// is the same task; an edit names the task and must find it.
    public struct Upsert: Codable, Equatable, Sendable {
        public var id: String?
        public var requireExisting: Bool?
        public var commandId: String?
        public var title: String
        public var prompt: String
        public var enabled: Bool
        public var schedule: Schedule
        public var projectId: String
        public var threadId: String?
        public var threadMode: String?
        public var workspaceStrategy: T3JSON
        public var modelSelection: T3ModelSelection
        public var runtimeMode: T3RuntimeMode
        public var interactionMode: T3ProviderInteractionMode
        public var creationSource: T3CreationSource?

        private enum CodingKeys: String, CodingKey {
            case id, requireExisting, commandId, title, prompt, enabled, schedule, projectId, threadId, threadMode
            case workspaceStrategy, modelSelection, runtimeMode, interactionMode, creationSource
        }

        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            id = try values.decodeIfPresent(String.self, forKey: .id)
            requireExisting = try values.decodeIfPresent(Bool.self, forKey: .requireExisting)
            commandId = try values.decodeIfPresent(String.self, forKey: .commandId)
            title = try values.decode(String.self, forKey: .title)
            prompt = try values.decode(String.self, forKey: .prompt)
            enabled = try values.decode(Bool.self, forKey: .enabled)
            schedule = try values.decode(Schedule.self, forKey: .schedule)
            projectId = try values.decode(String.self, forKey: .projectId)
            threadId = try values.decodeIfPresent(String.self, forKey: .threadId)
            threadMode = try values.decodeIfPresent(String.self, forKey: .threadMode)
            workspaceStrategy = try values.decode(T3JSON.self, forKey: .workspaceStrategy)
            modelSelection = try values.decode(T3ModelSelection.self, forKey: .modelSelection)
            runtimeMode = try values.decode(T3RuntimeMode.self, forKey: .runtimeMode)
            interactionMode = try values.decode(T3ProviderInteractionMode.self, forKey: .interactionMode)
            creationSource = try values.decodeIfPresent(T3CreationSource.self, forKey: .creationSource)
        }

        /// `threadId` is always sent: null is "no chat yet", as T3's own form sends it.
        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: CodingKeys.self)
            try values.encodeIfPresent(id, forKey: .id)
            try values.encodeIfPresent(requireExisting, forKey: .requireExisting)
            try values.encodeIfPresent(commandId, forKey: .commandId)
            try values.encode(title, forKey: .title)
            try values.encode(prompt, forKey: .prompt)
            try values.encode(enabled, forKey: .enabled)
            try values.encode(schedule, forKey: .schedule)
            try values.encode(projectId, forKey: .projectId)
            try values.encode(threadId, forKey: .threadId)
            try values.encodeIfPresent(threadMode, forKey: .threadMode)
            try values.encode(workspaceStrategy, forKey: .workspaceStrategy)
            try values.encode(modelSelection, forKey: .modelSelection)
            try values.encode(runtimeMode, forKey: .runtimeMode)
            try values.encode(interactionMode, forKey: .interactionMode)
            try values.encodeIfPresent(creationSource, forKey: .creationSource)
        }

        init(id: String?, requireExisting: Bool?, commandId: String?, title: String, prompt: String, enabled: Bool,
             schedule: Schedule, projectId: String, threadId: String?, threadMode: String?, workspaceStrategy: T3JSON,
             modelSelection: T3ModelSelection, runtimeMode: T3RuntimeMode, interactionMode: T3ProviderInteractionMode,
             creationSource: T3CreationSource?) {
            self.id = id; self.requireExisting = requireExisting; self.commandId = commandId; self.title = title
            self.prompt = prompt; self.enabled = enabled; self.schedule = schedule; self.projectId = projectId
            self.threadId = threadId; self.threadMode = threadMode; self.workspaceStrategy = workspaceStrategy
            self.modelSelection = modelSelection; self.runtimeMode = runtimeMode; self.interactionMode = interactionMode
            self.creationSource = creationSource
        }
    }

    /// What the phone's form holds: the task's name and prompt, whether it is
    /// on, when it runs, and where (a Project, and one of its chats or a new
    /// chat each run).
    public struct Draft: Equatable, Sendable {
        public var title: String
        public var prompt: String
        public var enabled: Bool
        public var schedule: Schedule
        public var projectId: String
        /// Nil starts a new chat each run.
        public var threadId: String?

        public init(title: String, prompt: String, enabled: Bool, schedule: Schedule, projectId: String, threadId: String?) {
            self.title = title; self.prompt = prompt; self.enabled = enabled; self.schedule = schedule
            self.projectId = projectId; self.threadId = threadId
        }
    }

    /// A new task from the form. One that starts a chat each run works in the
    /// Project's folder with `runtimeMode` (the computer's permission mode
    /// for new chats); one bound to a chat continues it and runs in that
    /// chat's own mode, as T3 does.
    public static func create(_ draft: Draft, model: T3ModelSelection, runtimeMode: T3RuntimeMode, requestID: String) -> Upsert {
        Upsert(id: nil, requireExisting: nil, commandId: "cupola:scheduled-task:" + requestID.lowercased(),
               title: draft.title.trimmingCharacters(in: .whitespacesAndNewlines),
               prompt: draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines), enabled: draft.enabled,
               schedule: draft.schedule, projectId: draft.projectId, threadId: draft.threadId,
               threadMode: draft.threadId == nil ? "new_thread" : "continue",
               workspaceStrategy: .object(["type": .string("root")]), modelSelection: model, runtimeMode: runtimeMode,
               interactionMode: .default, creationSource: .mobile)
    }

    /// An edit of `task`: the form's fields, and everything else as T3 keeps
    /// it (its chat and mode, model, workspace and permission mode).
    public static func edit(_ task: Task, _ draft: Draft) -> Upsert {
        Upsert(id: task.id, requireExisting: true, commandId: nil,
               title: draft.title.trimmingCharacters(in: .whitespacesAndNewlines),
               prompt: draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines), enabled: draft.enabled,
               schedule: draft.schedule, projectId: task.projectId, threadId: task.threadId, threadMode: task.threadMode,
               workspaceStrategy: task.workspaceStrategy, modelSelection: task.modelSelection, runtimeMode: task.runtimeMode,
               interactionMode: task.interactionMode, creationSource: nil)
    }

    public struct SetEnabled: Codable, Equatable, Sendable {
        public let id: String
        public let enabled: Bool
        public init(id: String, enabled: Bool) { self.id = id; self.enabled = enabled }
    }

    /// The payload of `delete` and `runNow`, and `delete`'s answer.
    public struct Reference: Codable, Equatable, Sendable {
        public let id: String
        public init(id: String) { self.id = id }
    }

    /// The answer to `upsert`, `setEnabled` and `runNow`.
    public struct Changed: Codable, Equatable, Sendable {
        public let task: Task
        public init(task: Task) { self.task = task }
    }

    // MARK: New task defaults

    /// The model a new task runs on, as T3's own form picks it
    /// (`scheduledTaskDefaultModel`): the computer's default model when its
    /// provider can start a chat, else the first available provider's default.
    public static func defaultModel(_ catalog: T3ProviderCatalog?, preferred: T3DefaultModel?) -> T3ModelSelection? {
        guard let catalog else { return nil }
        let available = catalog.providers.filter(\.isAvailable)
        if let preferred, let provider = available.first(where: { $0.instanceId == preferred.instanceId }),
           provider.settingsModels.contains(where: { $0.id == preferred.model }) {
            return catalog.selection(instanceId: preferred.instanceId, model: preferred.model, effort: preferred.effort, speed: preferred.speed)
        }
        for provider in available {
            guard let model = provider.models.first(where: { $0.isDefault == true }) ?? provider.models.first else { continue }
            let prefix = model.family.rawValue + ":"
            let slug = model.id.hasPrefix(prefix) ? String(model.id.dropFirst(prefix.count)) : model.id
            return catalog.selection(instanceId: provider.instanceId, model: slug)
        }
        return nil
    }

    // MARK: Words

    /// Reads T3's timestamps, with or without fractional seconds. Nil for a missing or malformed value.
    public static func date(_ value: String?) -> Date? {
        guard let value else { return nil }
        return parsers.lock.withLock { parsers.fractional.date(from: value) ?? parsers.whole.date(from: value) }
    }

    private final class Parsers: @unchecked Sendable {
        let lock = NSLock()
        let fractional: ISO8601DateFormatter = {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return formatter
        }()
        let whole = ISO8601DateFormatter()
    }
    private static let parsers = Parsers()

    /// The hour and minute of T3's `timeOfDay` ("9:05", "09:05").
    public static func clock(_ timeOfDay: String) -> (hour: Int, minute: Int)? {
        let parts = timeOfDay.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2, (0...23).contains(parts[0]), (0...59).contains(parts[1]) else { return nil }
        return (parts[0], parts[1])
    }

    public static func timeOfDay(hour: Int, minute: Int) -> String { String(format: "%02d:%02d", hour, minute) }

    /// When a task runs, in words: "Every 15 minutes", "Every day at 9:00 AM",
    /// "Weekdays at 9:00 AM", "Mon, Thu at 9:00 AM", "Once, 30 Nov 2026 at
    /// 3:00 PM", "When its webhook is called". A fixed time is on the
    /// computer's clock; `timeZone` (T3's) is named when this device is in
    /// another zone.
    public static func scheduleText(_ schedule: Schedule, timeZone: String?, locale: Locale = .current,
                                    deviceZone: TimeZone = .current) -> String {
        switch schedule {
        case .interval(let everyMs):
            let minutes = everyMs / 60_000
            if everyMs % 60_000 != 0 || minutes == 0 { return "Every \(max(1, everyMs / 1000)) seconds" }
            if minutes % 60 == 0 { return minutes == 60 ? "Every hour" : "Every \(minutes / 60) hours" }
            return minutes == 1 ? "Every minute" : "Every \(minutes) minutes"
        case .fixedTime(let timeOfDay, let weekdays):
            let time = clock(timeOfDay).map { clockText(hour: $0.hour, minute: $0.minute, locale: locale) } ?? timeOfDay
            let days = Set(weekdays)
            let when: String
            if days.isEmpty || days.count == 7 { when = "Every day" }
            else if days == [1, 2, 3, 4, 5] { when = "Weekdays" }
            else { when = days.sorted().map { weekdayName($0, locale: locale, short: days.count > 1) }.joined(separator: ", ") }
            var zone = ""
            if let timeZone, let computer = TimeZone(identifier: timeZone), computer.identifier != deviceZone.identifier {
                zone = ", " + (computer.localizedName(for: .generic, locale: locale) ?? computer.identifier)
            }
            return "\(when) at \(time)\(zone)"
        case .once(let runAt):
            guard let date = date(runAt) else { return "Once" }
            var style = Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale)
            style.timeZone = deviceZone
            return "Once, " + date.formatted(style)
        case .webhook: return "When its webhook is called"
        case .unknown: return "On a schedule set on your computer"
        }
    }

    static func clockText(hour: Int, minute: Int, locale: Locale) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        // A January day: no daylight-saving change falls on it to skip an hour.
        let date = calendar.date(from: DateComponents(year: 2026, month: 1, day: 5, hour: hour, minute: minute)) ?? Date()
        return date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, calendar: calendar, timeZone: .gmt))
    }

    /// T3's weekday number as a name; 0 is Sunday.
    public static func weekdayName(_ day: Int, locale: Locale = .current, short: Bool = false) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = locale
        let names = short ? calendar.shortWeekdaySymbols : calendar.weekdaySymbols
        return names.indices.contains(day) ? names[day] : "Day \(day)"
    }
}

/// Keeps scheduled tasks the way T3's server does, for a computer that is not
/// one: the demo computer and the scripted servers of tests and Diagnostics
/// scenarios. It takes the same payloads the phone sends T3 and refuses in
/// T3's words. Nothing here schedules or runs anything.
public struct T3ScheduledTaskBook: Sendable {
    public struct Refusal: Error, Equatable, Sendable {
        public let message: String
        public let taskId: String?
    }

    public private(set) var tasks: [T3ScheduledTasks.Task]
    public var timeZone: String?

    public init(tasks: [T3ScheduledTasks.Task] = [], timeZone: String? = nil) { self.tasks = tasks; self.timeZone = timeZone }

    public var list: T3ScheduledTasks.List { .init(tasks: tasks, timeZone: timeZone) }

    /// `scheduledTasks.subscribe`'s item as JSON.
    public func listJSON() -> Data {
        struct Wire: Encodable { let tasks: [T3ScheduledTasks.Task]; let timeZone: String? }
        return (try? JSONEncoder().encode(Wire(tasks: tasks, timeZone: timeZone))) ?? Data(#"{"tasks":[]}"#.utf8)
    }

    public mutating func upsert(_ payload: Data, now: Date) throws -> T3ScheduledTasks.Task {
        guard let input = try? JSONDecoder().decode(T3ScheduledTasks.Upsert.self, from: payload),
              !input.title.trimmingCharacters(in: .whitespaces).isEmpty, !input.prompt.trimmingCharacters(in: .whitespaces).isEmpty,
              !input.projectId.isEmpty, Self.valid(input.schedule) else {
            throw Refusal(message: "Could not save schedule task.", taskId: nil)
        }
        let id = input.id ?? "scheduled-task:" + (input.commandId ?? UUID().uuidString.lowercased())
        let stamp = Self.stamp(now)
        if let index = tasks.firstIndex(where: { $0.id == id }) {
            var task = tasks[index]
            let rescheduled = task.schedule != input.schedule || task.enabled != input.enabled
            task.title = input.title; task.prompt = input.prompt; task.enabled = input.enabled; task.schedule = input.schedule
            task.projectId = input.projectId; task.threadMode = input.threadMode ?? task.threadMode
            task.threadId = task.resolvedThreadMode == "new_thread" ? nil : input.threadId ?? task.threadId
            task.workspaceStrategy = input.workspaceStrategy; task.modelSelection = input.modelSelection
            task.runtimeMode = input.runtimeMode; task.interactionMode = input.interactionMode; task.updatedAt = stamp
            if rescheduled { task.nextRunAt = Self.nextRun(task, after: now, timeZone: timeZone) }
            tasks[index] = task
            return task
        }
        guard input.requireExisting != true else { throw Refusal(message: "Schedule task not found.", taskId: id) }
        if case .once(let runAt) = input.schedule, let date = T3ScheduledTasks.date(runAt), date <= now {
            throw Refusal(message: "The run time has passed. Pick a time in the future.", taskId: id)
        }
        var task = T3ScheduledTasks.Task(
            id: id, title: input.title, prompt: input.prompt, enabled: input.enabled, schedule: input.schedule,
            projectId: input.projectId, threadId: input.threadMode == "new_thread" ? nil : input.threadId, threadMode: input.threadMode,
            workspaceStrategy: input.workspaceStrategy, modelSelection: input.modelSelection, runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode, createdBy: .user, creationSource: input.creationSource ?? .web,
            createdAt: stamp, updatedAt: stamp)
        task.nextRunAt = Self.nextRun(task, after: now, timeZone: timeZone)
        tasks.append(task)
        return task
    }

    public mutating func setEnabled(_ payload: Data, now: Date) throws -> T3ScheduledTasks.Task {
        guard let input = try? JSONDecoder().decode(T3ScheduledTasks.SetEnabled.self, from: payload),
              let index = tasks.firstIndex(where: { $0.id == input.id }) else {
            throw Refusal(message: "Schedule task not found.", taskId: nil)
        }
        tasks[index].enabled = input.enabled
        tasks[index].updatedAt = Self.stamp(now)
        tasks[index].nextRunAt = Self.nextRun(tasks[index], after: now, timeZone: timeZone)
        return tasks[index]
    }

    public mutating func delete(_ payload: Data) throws -> T3ScheduledTasks.Reference {
        guard let input = try? JSONDecoder().decode(T3ScheduledTasks.Reference.self, from: payload),
              let index = tasks.firstIndex(where: { $0.id == input.id }) else {
            throw Refusal(message: "Schedule task not found.", taskId: nil)
        }
        tasks.remove(at: index)
        return input
    }

    /// Marks the task running, as T3 does before it starts the run.
    public mutating func runNow(_ payload: Data, now: Date) throws -> T3ScheduledTasks.Task {
        guard let input = try? JSONDecoder().decode(T3ScheduledTasks.Reference.self, from: payload),
              let index = tasks.firstIndex(where: { $0.id == input.id }) else {
            throw Refusal(message: "Schedule task not found.", taskId: nil)
        }
        guard !tasks[index].schedule.isWebhook else {
            throw Refusal(message: "Webhook tasks run when their URL receives a request.", taskId: input.id)
        }
        guard !tasks[index].isRunning else { throw Refusal(message: "Schedule task is already running.", taskId: input.id) }
        tasks[index].lastRunStatus = "running"
        tasks[index].lastRunAt = Self.stamp(now)
        tasks[index].lastRunError = nil
        tasks[index].runCount += 1
        return tasks[index]
    }

    /// The run a `runNow` started ended; nil `error` is success.
    public mutating func finishRun(_ id: String, error: String? = nil) {
        guard let index = tasks.firstIndex(where: { $0.id == id }), tasks[index].isRunning else { return }
        tasks[index].lastRunStatus = error == nil ? "succeeded" : "failed"
        tasks[index].lastRunError = error
    }

    private static func valid(_ schedule: T3ScheduledTasks.Schedule) -> Bool {
        switch schedule {
        case .interval(let everyMs): everyMs >= T3ScheduledTasks.minimumIntervalMs
        case .fixedTime(let timeOfDay, let weekdays): T3ScheduledTasks.clock(timeOfDay) != nil && weekdays.allSatisfy { (0...6).contains($0) }
        case .once(let runAt): T3ScheduledTasks.date(runAt) != nil
        case .webhook: true
        case .unknown: false
        }
    }

    static func stamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    /// The next run T3 would name: none while off or for a webhook, the
    /// interval from now, the one time, or the next chosen day at the time on
    /// the computer's clock.
    static func nextRun(_ task: T3ScheduledTasks.Task, after now: Date, timeZone: String?) -> String? {
        guard task.enabled else { return nil }
        switch task.schedule {
        case .interval(let everyMs): return stamp(now.addingTimeInterval(Double(everyMs) / 1000))
        case .once(let runAt): return T3ScheduledTasks.date(runAt).flatMap { $0 > now ? stamp($0) : nil }
        case .fixedTime(let timeOfDay, let weekdays):
            guard let clock = T3ScheduledTasks.clock(timeOfDay) else { return nil }
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = timeZone.flatMap(TimeZone.init(identifier:)) ?? .gmt
            for offset in 0...7 {
                guard let day = calendar.date(byAdding: .day, value: offset, to: now),
                      let run = calendar.date(bySettingHour: clock.hour, minute: clock.minute, second: 0, of: day), run > now else { continue }
                // Calendar counts Sunday as 1; T3 as 0.
                if weekdays.isEmpty || weekdays.contains(calendar.component(.weekday, from: run) - 1) { return stamp(run) }
            }
            return nil
        case .webhook, .unknown: return nil
        }
    }
}

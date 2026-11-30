import Foundation

/// T3's older settled threads (contracts `orchestrationV2.ts`, client-runtime
/// `state/olderSettledThreads.ts` at v0.1.11): a chat list subscribed with
/// `omitOlderSettled` holds the 25 newest settled threads and counts the rest
/// per Project (`T3ShellSnapshot.olderSettled`); the Settled shelf reads them
/// 25 at a time with `orchestration.getOlderSettledThreads`.
///
/// Everything at or above the frontier is on the phone; rows below it (an old
/// thread a delta happened to touch, or rows cached from an earlier session)
/// stay off the shelf until a page reaches them, so the shelf never skips a
/// thread between pages.
public struct T3OlderSettledPaging: Sendable, Equatable {
    /// One page: one "Show more" step of T3's Settled shelf.
    public static let pageSize = 25
    /// The last row of the last page read; nil before the first page.
    public private(set) var last: T3OlderSettledCursor?
    /// A short page came back: every older settled thread is here.
    public private(set) var exhausted = false
    public var isLoading = false
    public var failed = false

    public init() {}

    /// Where the next page starts below `cut`: T3's strict cut, then after the last row read.
    /// Nil once every older thread is here.
    public func frontier(_ cut: T3OlderSettledThreads) -> T3OlderSettledCursor? {
        exhausted ? nil : last ?? T3OlderSettledCursor(settledAt: cut.before)
    }

    /// A page arrived, in the server's order (settle time desc, then id asc).
    public mutating func read(_ page: [T3ThreadShell]) {
        if let row = page.last, let settledAt = row.settledAt { last = T3OlderSettledCursor(settledAt: settledAt, threadId: row.id) }
        if page.count < Self.pageSize { exhausted = true }
    }
}

/// What the chat list's Settled shelves need about threads not on the phone.
public struct T3OlderSettledShelf: Sendable, Equatable {
    /// The paging key for a shelf over every Project (Chats).
    public static let allProjects = ""
    /// The cut: settled before this (milliseconds), a thread is older.
    public let beforeMs: Double
    /// Where each paging stopped, by `allProjects` or Project ID; nil once that
    /// scope's older threads are all here. A scope never paged stops at the cut.
    let frontiers: [String: T3OlderSettledCursor?]
    let cut: T3OlderSettledCursor
    /// Older settled threads per Project as the snapshot counted them.
    public let counts: [String: Int]
    /// Scopes reading a page now, and scopes whose last read failed.
    public let loading: Set<String>
    public let failed: Set<String>

    public init?(_ snapshot: T3ShellSnapshot, paging: [String: T3OlderSettledPaging]) {
        guard let older = snapshot.olderSettled, let beforeMs = T3Projection.milliseconds(older.before) else { return nil }
        self.beforeMs = beforeMs
        cut = T3OlderSettledCursor(settledAt: older.before)
        frontiers = paging.mapValues { $0.frontier(older) }
        counts = Dictionary(older.counts.map { ($0.projectId, $0.count) }, uniquingKeysWith: +)
        loading = Set(paging.filter(\.value.isLoading).keys)
        failed = Set(paging.filter(\.value.failed).keys)
    }

    /// T3's `isOlderSettledThreadShell`: a listed thread settled before the cut.
    public func isOlder(_ thread: T3ThreadShell) -> Bool {
        guard T3Projection.isListed(thread), thread.settledOverride == .settled,
              let at = thread.settledAt.flatMap(T3Projection.milliseconds) else { return false }
        return at < beforeMs
    }

    private func frontier(_ key: String) -> T3OlderSettledCursor? {
        if let paged = frontiers[key] { return paged }
        return cut
    }

    /// T3's `atOrAboveCursor` (server order: settle time desc, then id asc; a
    /// cursor without an ID is strict). A nil cursor admits everything.
    private static func admits(_ thread: T3ThreadShell, _ cursor: T3OlderSettledCursor?) -> Bool {
        guard let cursor, let at = thread.settledAt.flatMap(T3Projection.milliseconds),
              let edge = T3Projection.milliseconds(cursor.settledAt) else { return true }
        if at != edge { return at > edge }
        guard let id = cursor.threadId else { return true }
        return thread.id <= id
    }

    /// The shelves may list it: not older, or at or above a frontier that
    /// covers its Project. Rows below stay off until a page reaches them.
    public func isListed(_ thread: T3ThreadShell) -> Bool {
        guard isOlder(thread) else { return true }
        return Self.admits(thread, frontier(Self.allProjects)) || Self.admits(thread, frontier(thread.projectId))
    }

    /// Older settled threads of each Project that the phone does not list yet.
    public func unloaded(_ threads: [T3ThreadShell]) -> [String: Int] {
        var listed: [String: Int] = [:]
        for thread in threads where thread.archivedAt == nil && isOlder(thread) && isListed(thread) {
            listed[thread.projectId, default: 0] += 1
        }
        var result: [String: Int] = [:]
        for (project, count) in counts where frontier(Self.allProjects) != nil && frontier(project) != nil {
            let missing = max(0, count - (listed[project] ?? 0))
            if missing > 0 { result[project] = missing }
        }
        return result
    }
}

/// T3's snooze menu (client-runtime `threadSettled.ts` `resolveSnoozePresets`
/// with contracts `DEFAULT_SNOOZE_PRESETS`): in 1 hour, in 3 hours, this
/// evening at 6:00, tomorrow at 9:00, next Monday at 9:00. Soonest first, one
/// per wake minute; a time already past today is left out.
public struct SnoozePreset: Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    /// When it wakes: the time, with the weekday when the label does not name the day.
    public let whenLabel: String
    public let until: Date

    private enum Setting {
        case after(minutes: Int)
        case at(day: Day, hour: Int, minute: Int)
        enum Day { case today, tomorrow, monday }
    }
    private static let defaults: [Setting] = [
        .after(minutes: 60), .after(minutes: 180), .at(day: .today, hour: 18, minute: 0),
        .at(day: .tomorrow, hour: 9, minute: 0), .at(day: .monday, hour: 9, minute: 0),
    ]

    public static func menu(now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current) -> [SnoozePreset] {
        var seen = Set<Int>()
        return defaults.compactMap { resolve($0, now: now, calendar: calendar, locale: locale) }
            .enumerated().sorted { left, right in
                let a = minute(left.element.until), b = minute(right.element.until)
                return a == b ? left.offset < right.offset : a < b
            }
            .map(\.element)
            .filter { seen.insert(minute($0.until)).inserted }
    }

    private static func minute(_ date: Date) -> Int { Int((date.timeIntervalSince1970 / 60).rounded(.down)) }

    private static func resolve(_ setting: Setting, now: Date, calendar: Calendar, locale: Locale) -> SnoozePreset? {
        let time = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        let weekday = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone).weekday(.abbreviated)
        switch setting {
        case .after(let minutes):
            let wake = now.addingTimeInterval(TimeInterval(minutes * 60))
            let label = minutes % 60 == 0 ? (minutes == 60 ? "In 1 hour" : "In \(minutes / 60) hours") : "In \(minutes) minutes"
            let when = calendar.isDate(wake, inSameDayAs: now) ? wake.formatted(time) : wake.formatted(weekday) + " " + wake.formatted(time)
            return SnoozePreset(id: "after:\(minutes)", label: label, whenLabel: when, until: wake)
        case .at(let day, let hour, let minute):
            let ahead: Int
            switch day {
            case .today: ahead = 0
            case .tomorrow: ahead = 1
            case .monday:
                // Calendar weekdays: Sunday is 1, Monday 2. A Monday today means next week's.
                let today = calendar.component(.weekday, from: now)
                ahead = (2 - today + 7) % 7 == 0 ? 7 : (2 - today + 7) % 7
            }
            // Calendar days, not 24-hour steps, so a daylight-saving change keeps the clock time.
            guard let date = calendar.date(byAdding: .day, value: ahead, to: now),
                  let wake = calendar.date(bySettingHour: hour, minute: minute, second: 0, of: date), wake > now else { return nil }
            let label: String
            if ahead == 0 { label = hour < 12 ? "This morning" : hour < 17 ? "This afternoon" : "This evening" }
            else if ahead == 1 { label = "Tomorrow" }
            else { label = "Next week" }
            // "Next week" does not name the day, so its time shows the weekday.
            let when = ahead > 1 ? wake.formatted(weekday) + " " + wake.formatted(time) : wake.formatted(time)
            return SnoozePreset(id: "at:\(day):\(hour):\(minute)", label: label, whenLabel: when, until: wake)
        }
    }

    /// T3's `snoozeWakeLabel`: how long until a snoozed chat wakes ("45m", "3h", "2d").
    public static func wakeLabel(_ until: Int, now: Int) -> String {
        guard until > now else { return "now" }
        let minutes = max(1, until / 60_000 - now / 60_000)
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 24 * 60 { return "\(Int((Double(minutes) / 60).rounded(.up)))h" }
        return "\(Int((Double(minutes) / (24 * 60)).rounded(.up)))d"
    }
}

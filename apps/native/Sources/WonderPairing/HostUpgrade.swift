import Foundation

// MARK: - Moving chats after the host upgrade

/// How far the computer is in moving the previous host's chats, from its
/// `host_upgrade` activity event (clients/t3/cupola/modules/events/src/upgrade.ts):
///
///     { "type": "activity",
///       "data": { "category": "host_upgrade", "state": "moving", "detail": "{\"done\":3,\"total\":12}" } }
///
/// `moving` comes at most once a second (the first and the last always),
/// then `finished`; `failed` carries `message`, in words for the owner, and
/// the computer's next start continues. A reader that joins late sees the
/// next event.
public struct HostUpgradeProgress: Equatable, Sendable {
    public enum State: String, Sendable { case moving, finished, failed }
    public static let category = "host_upgrade"

    public let state: State
    /// Chats moved so far; helper chats move with their parent and are not counted.
    public let done: Int
    public let total: Int
    public let message: String?

    public init(state: State, done: Int, total: Int, message: String? = nil) {
        self.state = state; self.done = done; self.total = total; self.message = message
    }

    /// The progress `event` carries, or nil when it is not a well-formed
    /// upgrade event (the same checks as the server's `readUpgradeEvent`).
    public init?(_ event: EventBody) {
        guard event.type == "activity", event.category == Self.category,
              let state = event.state.flatMap(State.init(rawValue:)),
              let data = event.detail?.data(using: .utf8),
              let detail = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let done = Self.count(detail["done"]), let total = Self.count(detail["total"]), done <= total else { return nil }
        let message = detail["message"]
        if message != nil, !(message is String) { return nil }
        self.init(state: state, done: done, total: total, message: message as? String)
    }

    private static func count(_ value: Any?) -> Int? {
        // JSONSerialization reads `true` as an NSNumber too; a count is never a Boolean.
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let count = Int(exactly: number.doubleValue), count >= 0 else { return nil }
        return count
    }

    /// The newest upgrade progress among `events`, in stream order.
    public static func latest(in events: [ReplayEvent]) -> HostUpgradeProgress? {
        events.reversed().lazy.compactMap { HostUpgradeProgress($0.event) }.first
    }

    /// The Chats list's line while chats move or after a start stopped; nil
    /// once every chat has moved. `computer` names the computer when the
    /// list shows more than one.
    public func line(computer: String? = nil) -> String? {
        let on = computer.map { " on \($0)" } ?? ""
        switch state {
        case .finished: return nil
        case .moving: return total == 0 ? "Moving your chats\(on)…" : "Moving your chats\(on)… \(done) of \(total)"
        case .failed:
            let left = total - done
            let head = left > 0 ? "\(left) \(left == 1 ? "chat" : "chats")\(on) haven’t moved yet." : "Some chats\(on) haven’t moved yet."
            return [head, message, "Cupola tries again when it next starts."].compactMap { $0 }.joined(separator: " ")
        }
    }
}

// MARK: - Import chats from T3 Code

/// `GET`/`POST /api/v1/t3-code/import` (clients/t3/cupola/server/src/t3Import.ts):
/// whether this computer's T3 Code has chats Cupola lacks, and the running
/// or last import. A POST starts one (202) and answers the same shape.
public enum T3CodeImport: Equatable, Sendable, Decodable {
    public static let path = "/api/v1/t3-code/import"

    /// No T3 Code database on this computer.
    case unavailable(reason: String)
    /// `newChats` could come now; `runningChats` are still running in T3 Code and come next time.
    case ready(newChats: Int, runningChats: Int)
    case running(done: Int, total: Int)
    /// Nothing new to bring; the last run's counts when one ran.
    case done(imported: Int, skipped: Int, runningChats: Int)
    /// The last run stopped, or some chats did not come. `reason` is the computer's sentence.
    case failed(reason: String, imported: Int?, skipped: Int?)

    private enum Keys: String, CodingKey { case state, reason, newChats, runningChats, done, total, imported, skipped }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        func int(_ key: Keys) throws -> Int { try c.decodeIfPresent(Int.self, forKey: key) ?? 0 }
        switch try c.decode(String.self, forKey: .state) {
        case "unavailable": self = .unavailable(reason: try c.decodeIfPresent(String.self, forKey: .reason) ?? "")
        case "ready": self = .ready(newChats: try int(.newChats), runningChats: try int(.runningChats))
        case "running": self = .running(done: try int(.done), total: try int(.total))
        case "done": self = .done(imported: try int(.imported), skipped: try int(.skipped), runningChats: try int(.runningChats))
        case "failed":
            self = .failed(reason: try c.decodeIfPresent(String.self, forKey: .reason) ?? "The import stopped before it finished.",
                           imported: try c.decodeIfPresent(Int.self, forKey: .imported),
                           skipped: try c.decodeIfPresent(Int.self, forKey: .skipped))
        case let other:
            throw DecodingError.dataCorruptedError(forKey: .state, in: c, debugDescription: "Unknown import state \(other)")
        }
    }

    public var isRunning: Bool { if case .running = self { true } else { false } }

    /// Whether Settings shows the row: a computer without T3 Code's chats has nothing to offer.
    public var offered: Bool { if case .unavailable = self { false } else { true } }

    /// Whether the row's button starts an import now.
    public var canStart: Bool {
        switch self {
        case .ready(let newChats, _): newChats > 0
        case .failed: true
        case .unavailable, .running, .done: false
        }
    }

    /// The button's title.
    public var actionTitle: String {
        if case .failed = self { return "Try importing again" }
        return "Import chats from T3 Code"
    }

    /// The line under the row's title: what an import would bring, how far it
    /// is, or how the last one ended.
    public var detail: String {
        switch self {
        case .unavailable(let reason): return reason
        case .ready(let newChats, let runningChats):
            var line = newChats == 0 ? "No new chats to import." : "\(Self.chats(newChats)) to import."
            if runningChats > 0 { line += " " + Self.stillRunning(runningChats) }
            return line
        case .running(let done, let total):
            return total == 0 ? "Importing…" : "Importing… \(done) of \(total)"
        case .done(let imported, let skipped, let runningChats):
            var parts: [String] = []
            if imported > 0 { parts.append("Imported \(Self.chats(imported)).") }
            if skipped > 0 { parts.append("\(Self.chats(skipped)) \(skipped == 1 ? "was" : "were") already in Cupola.") }
            if parts.isEmpty { parts.append("Every T3 Code chat is in Cupola.") }
            if runningChats > 0 { parts.append(Self.stillRunning(runningChats)) }
            return parts.joined(separator: " ")
        case .failed(let reason, let imported, _):
            guard let imported, imported > 0 else { return reason }
            return "Imported \(Self.chats(imported)). " + reason
        }
    }

    private static func chats(_ count: Int) -> String { count == 1 ? "1 chat" : "\(count) chats" }
    private static func stillRunning(_ count: Int) -> String {
        "\(chats(count)) still running in T3 Code \(count == 1 ? "comes" : "come") next time."
    }
}

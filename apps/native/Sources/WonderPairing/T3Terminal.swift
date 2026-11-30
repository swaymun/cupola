import Foundation

/// A chat's terminals on T3's own RPCs (`terminal.open`, `terminal.attach`,
/// `terminal.write`, `terminal.resize`, `terminal.close` and
/// `subscribeTerminalMetadata`; `packages/contracts/src/terminal.ts`). A
/// terminal belongs to a thread and is named by the client, so the phone and
/// the computer's own window show the same shells.
public enum T3Terminal {
    public static let openTag = "terminal.open"
    public static let attachTag = "terminal.attach"
    public static let writeTag = "terminal.write"
    public static let resizeTag = "terminal.resize"
    public static let closeTag = "terminal.close"
    public static let metadataTag = "subscribeTerminalMetadata"

    /// The history a view asks for when it attaches; T3 keeps up to 512 KiB.
    public static let historyBytes = 256 * 1024
    /// T3's longest `terminal.write`, in UTF-16 units; binary input is one unit per byte.
    public static let writeLimit = 65_536

    // MARK: Identity

    /// One shell's id on the phone: its thread and T3's terminal id.
    public struct ID: Equatable, Sendable {
        public let threadId: String
        public let terminalId: String
        private static let separator: Character = "\u{1F}"

        public init(threadId: String, terminalId: String) { self.threadId = threadId; self.terminalId = terminalId }

        public init?(_ sessionID: String) {
            guard let cut = sessionID.firstIndex(of: Self.separator) else { return nil }
            threadId = String(sessionID[..<cut]); terminalId = String(sessionID[sessionID.index(after: cut)...])
            guard !threadId.isEmpty, !terminalId.isEmpty else { return nil }
        }

        public var sessionID: String { threadId + String(Self.separator) + terminalId }
    }

    /// The first of T3's `term-1`, `term-2`… this thread does not use yet.
    public static func nextTerminalId(taken: [String]) -> String {
        var number = 1
        while taken.contains("term-\(number)") { number += 1 }
        return "term-\(number)"
    }

    // MARK: Payloads

    public struct Empty: Encodable, Sendable { public init() {} }

    public struct OpenInput: Encodable, Sendable {
        public let threadId: String
        public let terminalId: String
        public let cwd: String
        public let cols: Int
        public let rows: Int
        public init(_ id: ID, cwd: String, cols: Int, rows: Int) {
            threadId = id.threadId; terminalId = id.terminalId; self.cwd = cwd
            self.cols = clamp(cols, TerminalGrid.columns); self.rows = clamp(rows, TerminalGrid.rows)
        }
    }

    /// No folder is sent: a terminal the computer no longer has is gone, not started again.
    public struct AttachInput: Encodable, Sendable {
        public let threadId: String
        public let terminalId: String
        public let cols: Int
        public let rows: Int
        public let maxHistoryBytes: Int
        public init(_ id: ID, cols: Int, rows: Int) {
            threadId = id.threadId; terminalId = id.terminalId
            self.cols = clamp(cols, TerminalGrid.columns); self.rows = clamp(rows, TerminalGrid.rows)
            maxHistoryBytes = T3Terminal.historyBytes
        }
    }

    /// Input as the bytes the keyboard made: `binary` sends each byte as one
    /// Latin-1 unit, so a key split across two writes still reaches the shell whole.
    public struct WriteInput: Encodable, Sendable, Equatable {
        public let threadId: String
        public let terminalId: String
        public let data: String
        public let binary = true
        public init(_ id: ID, bytes: [UInt8]) {
            threadId = id.threadId; terminalId = id.terminalId
            data = String(String.UnicodeScalarView(bytes.map { Unicode.Scalar($0) }))
        }
    }

    public struct ResizeInput: Encodable, Sendable {
        public let threadId: String
        public let terminalId: String
        public let cols: Int
        public let rows: Int
        public init(_ id: ID, cols: Int, rows: Int) {
            threadId = id.threadId; terminalId = id.terminalId
            self.cols = clamp(cols, TerminalGrid.columns); self.rows = clamp(rows, TerminalGrid.rows)
        }
    }

    public struct CloseInput: Encodable, Sendable {
        public let threadId: String
        public let terminalId: String
        public let deleteHistory = true
        public init(_ id: ID) { threadId = id.threadId; terminalId = id.terminalId }
    }

    // MARK: Answers

    /// T3's `TerminalSessionSnapshot` and `TerminalSummary`, the fields the sheet shows.
    public struct Snapshot: Decodable, Sendable, Equatable {
        public let threadId: String
        public let terminalId: String
        public let cwd: String
        public let status: String
        public let exitCode: Int?
        public let label: String?
        public let updatedAt: String?
        public let history: String?
        public let cols: Int?
        public let rows: Int?

        public var exited: Bool { status == "exited" || status == "error" }

        public func session(cols fallbackCols: Int = 80, rows fallbackRows: Int = 24) -> TerminalSession {
            let folder = cwd.split(separator: "/").last.map(String.init) ?? cwd
            let shell = (label ?? "").trimmingCharacters(in: .whitespaces)
            return TerminalSession(id: ID(threadId: threadId, terminalId: terminalId).sessionID, conversationId: threadId,
                                   title: folder, shell: shell.isEmpty ? "Shell" : shell,
                                   cols: cols ?? fallbackCols, rows: rows ?? fallbackRows,
                                   createdAt: updatedAt ?? "", exited: exited, exitCode: exitCode)
        }
    }

    /// The first item of `subscribeTerminalMetadata`: every terminal the computer has.
    public struct MetadataEvent: Decodable, Sendable {
        public let type: String
        public let terminals: [Snapshot]?

        /// One thread's shells, in T3's `term-N` order.
        public func sessions(threadId: String) -> [TerminalSession]? {
            guard type == "snapshot", let terminals else { return nil }
            return terminals.filter { $0.threadId == threadId }
                .sorted { $0.terminalId.compare($1.terminalId, options: .numeric) == .orderedAscending }
                .map { $0.session() }
        }
    }

    /// One item of `terminal.attach` (`TerminalAttachStreamEvent`).
    public struct AttachEvent: Decodable, Sendable {
        public let type: String
        public let snapshot: Snapshot?
        public let data: String?
        public let exitCode: Int?
        public let cols: Int?
        public let rows: Int?
        /// On `cleared` (T3 Code v0.1.13): the start of a control sequence the shell
        /// had not finished when the terminal was cleared. Later output carries its end.
        public let pendingControlSequence: String?
    }

    /// Turns T3's attach events into what the sheet draws. T3 replays its
    /// history with each snapshot and counts events, not bytes, so the offsets
    /// here are this view's own: a snapshot starts again at zero.
    public struct Reader: Sendable {
        public enum Step: Equatable, Sendable {
            case message(TerminalServerMessage)
            /// The computer's grid changed (another view resized the shell).
            case grid(cols: Int, rows: Int)
        }

        private var drawn: UInt64 = 0
        public init() {}

        public mutating func read(_ event: AttachEvent) -> [Step] {
            switch event.type {
            case "snapshot", "restarted":
                guard let snapshot = event.snapshot else { return [] }
                drawn = 0
                var steps: [Step] = [.message(.ready(sequence: 0, reset: true, cols: snapshot.cols ?? 80, rows: snapshot.rows ?? 24,
                                                     exited: snapshot.exited, exitCode: snapshot.exitCode))]
                if let history = snapshot.history, !history.isEmpty { steps.append(output(history)) }
                return steps
            case "output":
                guard let data = event.data, !data.isEmpty else { return [] }
                return [output(data)]
            case "cleared":
                // The view's clear starts its parser again, so the unfinished sequence's start is
                // drawn again: without it the sequence's end would show as text.
                var steps: [Step] = [.message(.reset(sequence: drawn))]
                if let pending = event.pendingControlSequence, !pending.isEmpty { steps.append(output(pending)) }
                return steps
            case "exited", "error":
                return [.message(.exit(code: event.exitCode))]
            case "closed":
                return [.message(.closed)]
            case "activity":
                guard let cols = event.cols, let rows = event.rows else { return [] }
                return [.grid(cols: cols, rows: rows)]
            default:
                return []
            }
        }

        private mutating func output(_ text: String) -> Step {
            let bytes = Array(text.utf8)
            defer { drawn += UInt64(bytes.count) }
            return .message(.output(sequence: drawn, bytes: bytes))
        }
    }

    // MARK: Failures

    public enum Failure: Equatable, Sendable {
        /// T3 has no such terminal: it was closed, or the computer restarted.
        case gone
        /// The computer's Cupola is older than terminals on T3.
        case needsUpdate
        case message(String)
        case unreachable
    }

    public static func failure(_ error: Error) -> Failure {
        guard let error = error as? T3RPCError else { return .unreachable }
        switch error {
        case .failure(let failure):
            switch failure.tag {
            case "TerminalSessionLookupError", "TerminalNotRunningError": return .gone
            case "TerminalCwdNotFoundError": return .message("This chat’s folder is no longer on your computer, so a terminal can’t open in it.")
            case "TerminalCwdNotDirectoryError", "TerminalCwdStatError": return .message("Your computer couldn’t open this chat’s folder for a terminal.")
            default: return .message("Your computer couldn’t start the terminal. Try again.")
            }
        case .refused: return .needsUpdate
        default: return .unreachable
        }
    }

    private static func clamp(_ value: Int, _ range: ClosedRange<Int>) -> Int { min(max(value, range.lowerBound), range.upperBound) }
}

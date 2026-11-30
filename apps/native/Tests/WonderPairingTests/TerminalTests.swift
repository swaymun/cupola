import XCTest
@testable import WonderPairing

final class TerminalTests: XCTestCase {
    private func event(_ json: String) throws -> T3Terminal.AttachEvent {
        try JSONDecoder().decode(T3Terminal.AttachEvent.self, from: Data(json.utf8))
    }

    /// T3's `terminal.attach` items (`TerminalAttachStreamEvent`) as the sheet
    /// draws them: a snapshot clears and replays its history from offset zero,
    /// output follows by this view's own byte count, and a later snapshot
    /// (a restart, or a resync after a slow reader) starts over.
    func testT3AttachEventsBecomeTheSheetsMessages() throws {
        let snapshot = #"{"type":"snapshot","snapshot":{"threadId":"t","terminalId":"term-1","cwd":"/work/app","worktreePath":null,"status":"running","pid":7,"history":"% ls\r\n","exitCode":null,"exitSignal":null,"label":"zsh","updatedAt":"2026-11-22T10:00:00Z","sequence":4,"cols":100,"rows":30}}"#
        var reader = T3Terminal.Reader()
        XCTAssertEqual(reader.read(try event(snapshot)), [
            .message(.ready(sequence: 0, reset: true, cols: 100, rows: 30, exited: false, exitCode: nil)),
            .message(.output(sequence: 0, bytes: Array("% ls\r\n".utf8))),
        ])
        XCTAssertEqual(reader.read(try event(#"{"type":"output","threadId":"t","terminalId":"term-1","sequence":5,"data":"é ok"}"#)),
                       [.message(.output(sequence: 6, bytes: Array("é ok".utf8)))])
        XCTAssertEqual(reader.read(try event(#"{"type":"activity","threadId":"t","terminalId":"term-1","hasRunningSubprocess":true,"label":"vim","cols":120,"rows":40}"#)),
                       [.grid(cols: 120, rows: 40)])
        XCTAssertEqual(reader.read(try event(#"{"type":"activity","threadId":"t","terminalId":"term-1","hasRunningSubprocess":false,"label":"zsh"}"#)), [])
        XCTAssertEqual(reader.read(try event(#"{"type":"cleared","threadId":"t","terminalId":"term-1"}"#)), [.message(.reset(sequence: 11))])
        // T3 Code v0.1.13: a clear that cut a control sequence names its start, drawn again after the clear
        // so the sequence's end in later output is not shown as text.
        XCTAssertEqual(reader.read(try event(#"{"type":"cleared","threadId":"t","terminalId":"term-1","sequence":9,"pendingControlSequence":"\u001b]0;ti"}"#)),
                       [.message(.reset(sequence: 11)), .message(.output(sequence: 11, bytes: Array("\u{1B}]0;ti".utf8)))])
        XCTAssertEqual(reader.read(try event(#"{"type":"output","threadId":"t","terminalId":"term-1","sequence":10,"data":"tle\u0007% "}"#)),
                       [.message(.output(sequence: 17, bytes: Array("tle\u{07}% ".utf8)))])
        XCTAssertEqual(reader.read(try event(#"{"type":"exited","threadId":"t","terminalId":"term-1","exitCode":3,"exitSignal":null}"#)), [.message(.exit(code: 3))])
        XCTAssertEqual(reader.read(try event(#"{"type":"closed","threadId":"t","terminalId":"term-1"}"#)), [.message(.closed)])
        XCTAssertEqual(reader.read(try event(#"{"type":"something-new","threadId":"t","terminalId":"term-1"}"#)), [])
        // A second snapshot replays from zero, and the cursor clears for it.
        var cursor = TerminalStreamCursor(held: 11)
        let again = reader.read(try event(snapshot))
        guard case .message(let ready)? = again.first else { return XCTFail("no ready") }
        XCTAssertEqual(cursor.accept(ready), .clear)
        XCTAssertEqual(again.last, .message(.output(sequence: 0, bytes: Array("% ls\r\n".utf8))))
    }

    /// Input goes as the keyboard's bytes (`binary`: one Latin-1 unit per
    /// byte), so a character split across two writes reaches the shell whole.
    func testT3WriteCarriesBytesAndSessionsKeepTheirThread() throws {
        let id = try XCTUnwrap(T3Terminal.ID(T3Terminal.ID(threadId: "thread:1", terminalId: "term-2").sessionID))
        XCTAssertEqual(id, T3Terminal.ID(threadId: "thread:1", terminalId: "term-2"))
        XCTAssertNil(T3Terminal.ID("term_0123"))
        let write = T3Terminal.WriteInput(id, bytes: [0x61, 0xC3, 0x03])
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(write)) as? [String: Any])
        XCTAssertEqual(json["data"] as? String, "a\u{C3}\u{03}")
        XCTAssertEqual(json["binary"] as? Bool, true)
        XCTAssertEqual(json["threadId"] as? String, "thread:1")
        XCTAssertEqual(json["terminalId"] as? String, "term-2")
        XCTAssertEqual(T3Terminal.nextTerminalId(taken: ["term-1", "term-3"]), "term-2")
        let list = try JSONDecoder().decode(T3Terminal.MetadataEvent.self, from: Data(#"{"type":"snapshot","terminals":[{"threadId":"other","terminalId":"term-1","cwd":"/x","worktreePath":null,"status":"running","pid":1,"exitCode":null,"exitSignal":null,"hasRunningSubprocess":false,"label":"zsh","updatedAt":"u"},{"threadId":"thread:1","terminalId":"term-10","cwd":"/work/app","worktreePath":null,"status":"exited","pid":null,"exitCode":2,"exitSignal":null,"hasRunningSubprocess":false,"label":"","updatedAt":"u"},{"threadId":"thread:1","terminalId":"term-2","cwd":"/work/app","worktreePath":null,"status":"running","pid":3,"exitCode":null,"exitSignal":null,"hasRunningSubprocess":true,"label":"vim","updatedAt":"u"}]}"#.utf8))
        let sessions = try XCTUnwrap(list.sessions(threadId: "thread:1"))
        XCTAssertEqual(sessions.map(\.id), [id.sessionID, T3Terminal.ID(threadId: "thread:1", terminalId: "term-10").sessionID])
        XCTAssertEqual(sessions.map(\.title), ["app", "app"])
        XCTAssertEqual(sessions.map(\.shell), ["vim", "Shell"])
        XCTAssertEqual(sessions.map(\.exited), [false, true])
    }

    /// A reconnect resumes from what was drawn: overlapping output is trimmed
    /// and already-drawn output is dropped, so nothing appears twice.
    func testReconnectReplayNeverDrawsABytesTwice() {
        var cursor = TerminalStreamCursor()
        XCTAssertEqual(cursor.accept(.ready(sequence: 0, reset: true, cols: 80, rows: 24, exited: false, exitCode: nil)), .clear)
        XCTAssertEqual(cursor.accept(.output(sequence: 0, bytes: Array("hello ".utf8))), .feed(Array("hello ".utf8)))
        XCTAssertEqual(cursor.held, 6)
        // The view reattaches holding 6; the host agrees and sends the rest.
        XCTAssertEqual(cursor.accept(.ready(sequence: 6, reset: false, cols: 80, rows: 24, exited: false, exitCode: nil)), .none)
        XCTAssertEqual(cursor.accept(.output(sequence: 3, bytes: Array("lo world".utf8))), .feed(Array("world".utf8)))
        XCTAssertEqual(cursor.accept(.output(sequence: 0, bytes: Array("hello world".utf8))), .none)
        XCTAssertEqual(cursor.held, 11)
    }

    /// An offset near UInt64.max from the socket must not trap the cursor.
    func testOutputOffsetPastTheEndOfTheStreamIsDropped() {
        var cursor = TerminalStreamCursor(held: 10)
        XCTAssertEqual(cursor.accept(.output(sequence: UInt64.max - 1, bytes: [0x41, 0x42, 0x43])), .none)
        XCTAssertEqual(cursor.held, 10)
        var fresh = TerminalStreamCursor()
        XCTAssertEqual(fresh.accept(.output(sequence: UInt64.max, bytes: [0x41])), .none)
        XCTAssertNil(fresh.held)
    }

    func testTruncatedScrollbackClearsBeforeReplay() {
        var cursor = TerminalStreamCursor(held: 10)
        XCTAssertEqual(cursor.accept(.ready(sequence: 5_000, reset: true, cols: 80, rows: 24, exited: false, exitCode: nil)), .clear)
        XCTAssertEqual(cursor.accept(.output(sequence: 5_000, bytes: [0x41])), .feed([0x41]))
        XCTAssertEqual(cursor.accept(.reset(sequence: 9_000)), .clear)
        XCTAssertEqual(cursor.held, 9_000)
    }

    func testPasteBracketsOnlyWhenTheProgramAsks() {
        XCTAssertEqual(TerminalPaste.bytes("ls\r\necho hi", bracketed: false), Array("ls\recho hi".utf8))
        XCTAssertEqual(TerminalPaste.bytes("a\nb", bracketed: true), Array("\u{1b}[200~a\nb\u{1b}[201~".utf8))
        // An embedded end marker cannot close the bracket and run the rest.
        XCTAssertEqual(TerminalPaste.bytes("x\u{1b}[201~rm -rf", bracketed: true), Array("\u{1b}[200~x[201~rm -rf\u{1b}[201~".utf8))
    }

    func testProjectsResponseReadsTerminalVersion() throws {
        let body = #"{"projects":[],"families":[],"modesVersion":1,"terminalVersion":1}"#
        XCTAssertEqual(try JSONDecoder().decode(ProjectsResponse.self, from: Data(body.utf8)).terminalVersion, 1)
        let older = #"{"projects":[],"families":[]}"#
        XCTAssertNil(try JSONDecoder().decode(ProjectsResponse.self, from: Data(older.utf8)).terminalVersion)
    }
}

import Foundation
import Testing
@testable import WonderPairing

/// The phone's reading of two server contracts: the upgrade's `host_upgrade`
/// event (clients/t3/cupola/modules/events/src/upgrade.ts) and the answers of
/// `/api/v1/t3-code/import` (clients/t3/cupola/server/src/t3Import.ts).
@Suite struct HostUpgradeTests {
    private func event(_ json: String) throws -> ReplayEvent {
        try JSONDecoder().decode(ReplayEvent.self, from: Data(json.utf8))
    }
    private func upgrade(_ state: String, _ detail: String, sequence: Int = 1) -> String {
        let escaped = detail.replacingOccurrences(of: "\"", with: "\\\"")
        return #"{"eventId":"e\#(sequence)","hostEpoch":"h","sequence":\#(sequence),"occurredAt":"2026-11-17T00:00:00Z","conversationId":null,"event":{"type":"activity","data":{"category":"host_upgrade","state":"\#(state)","detail":"\#(escaped)"}}}"#
    }

    @Test func readsTheServersUpgradeEvents() throws {
        let moving = try event(upgrade("moving", #"{"done":3,"total":12}"#))
        #expect(HostUpgradeProgress(moving.event) == .init(state: .moving, done: 3, total: 12))
        #expect(HostUpgradeProgress(moving.event)?.line() == "Moving your chats… 3 of 12")
        #expect(HostUpgradeProgress(moving.event)?.line(computer: "Studio") == "Moving your chats on Studio… 3 of 12")

        let failed = try event(upgrade("failed", #"{"done":3,"total":12,"message":"Codex could not be started."}"#, sequence: 2))
        #expect(HostUpgradeProgress(failed.event)?.message == "Codex could not be started.")
        #expect(HostUpgradeProgress(failed.event)?.line()
                == "9 chats haven’t moved yet. Codex could not be started. Cupola tries again when it next starts.")

        let finished = try event(upgrade("finished", #"{"done":12,"total":12}"#, sequence: 3))
        #expect(HostUpgradeProgress(finished.event)?.line() == nil)
        // A batch frame: the newest upgrade event wins.
        #expect(HostUpgradeProgress.latest(in: [moving, finished, try event(upgrade("moving", #"{"done":1,"total":2}"#, sequence: 4))])
                == .init(state: .moving, done: 1, total: 2))
    }

    @Test func ignoresWhatTheServerWouldNotSend() throws {
        for (state, detail) in [("moving", #"{"done":13,"total":12}"#), ("moving", #"{"done":-1,"total":2}"#),
                                ("moving", #"{"done":true,"total":2}"#), ("moving", #"{"done":1.5,"total":2}"#),
                                ("paused", #"{"done":1,"total":2}"#), ("failed", #"{"done":1,"total":2,"message":3}"#),
                                ("moving", "not json")] {
            #expect(HostUpgradeProgress(try event(upgrade(state, detail)).event) == nil, "\(state) \(detail)")
        }
        #expect(HostUpgradeProgress(EventBody(type: "activity", category: "native_status", state: "moving", detail: #"{"done":1,"total":2}"#)) == nil)
    }

    @Test func readsEveryImportAnswer() throws {
        func answer(_ json: String) throws -> T3CodeImport { try JSONDecoder().decode(T3CodeImport.self, from: Data(json.utf8)) }
        let unavailable = try answer(#"{"state":"unavailable","reason":"T3 Code has no chats on this computer."}"#)
        #expect(!unavailable.offered && !unavailable.canStart)

        let ready = try answer(#"{"state":"ready","newChats":12,"runningChats":1}"#)
        #expect(ready == .ready(newChats: 12, runningChats: 1) && ready.canStart)
        #expect(ready.detail == "12 chats to import. 1 chat still running in T3 Code comes next time.")

        let running = try answer(#"{"state":"running","done":3,"total":12}"#)
        #expect(running.isRunning && !running.canStart && running.detail == "Importing… 3 of 12")

        #expect(try answer(#"{"state":"done","imported":12,"skipped":2,"runningChats":0}"#).detail
                == "Imported 12 chats. 2 chats were already in Cupola.")
        #expect(try answer(#"{"state":"done","imported":0,"skipped":0,"runningChats":0}"#).detail == "Every T3 Code chat is in Cupola.")

        let failed = try answer(#"{"state":"failed","reason":"1 chat could not be imported. Try again.","imported":2,"skipped":0}"#)
        #expect(failed.canStart && failed.actionTitle == "Try importing again")
        #expect(failed.detail == "Imported 2 chats. 1 chat could not be imported. Try again.")
        // A stopped run answers without counts.
        #expect(try answer(#"{"state":"failed","reason":"The import stopped."}"#) == .failed(reason: "The import stopped.", imported: nil, skipped: nil))
        #expect(throws: DecodingError.self) { try answer(#"{"state":"paused"}"#) }
    }
}

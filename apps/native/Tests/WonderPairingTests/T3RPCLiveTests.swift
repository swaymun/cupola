import Foundation
import XCTest
@testable import WonderPairing

/// A live check against a T3 server on loopback (G6, partly): subscribe to the
/// shell and a thread, drop the pipe, change the thread from a second client
/// while the first is away, then resume both subscriptions from their
/// sequences and time it. Skipped unless T3RPC_LIVE_PORT and T3RPC_LIVE_TOKEN
/// name a running server and a bearer token for it. Uses no model: the only
/// write is a thread rename.
final class T3RPCLiveTests: XCTestCase {
    func testLiveShellAndThreadResumeAfterDroppedPipe() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let port = environment["T3RPC_LIVE_PORT"].flatMap(Int.init), let token = environment["T3RPC_LIVE_TOKEN"] else {
            throw XCTSkip("set T3RPC_LIVE_PORT and T3RPC_LIVE_TOKEN to run against a loopback T3 server")
        }
        let log = LiveLog(path: environment["T3RPC_LIVE_LOG"])
        try await withHangGuard(seconds: 60) {
            try await runLiveResume(port: port, token: token, log: log)
        }
    }
}

private func runLiveResume(port: Int, token: String, log: LiveLog) async throws {
    let pipe = DroppablePipe(T3WebSocketPipe.loopback(port: port, bearerToken: token))
    let rpc = T3RPC(pipe: pipe)
    var events = rpc.events.makeAsyncIterator()
    log.line("connecting to ws://127.0.0.1:\(port)/ws?orchestrationProtocol=2")
    try await rpc.connect()
    log.line("event \(String(describing: await events.next()))")
    let roundTrip = try await rpc.ping()
    log.line("ping round trip \(roundTrip)")

    // 1. Shell snapshot.
    let shell = try await rpc.stream("orchestration.subscribeShell", payload: ShellInput()).decoded(as: ShellItem.self)
    var shellItems = shell.makeAsyncIterator()
    let firstItem = try await shellItems.next()
    let first = try XCTUnwrap(firstItem)
    let snapshot = try XCTUnwrap(first.snapshot, "first shell item was \(first.kind)")
    log.line("subscribeShell first item kind=\(first.kind) schemaVersion=\(snapshot.schemaVersion) snapshotSequence=\(snapshot.snapshotSequence) projects=\(snapshot.projects.count) threads=\(snapshot.threads.count) archived=\(snapshot.archivedThreads.count)")
    for project in snapshot.projects { log.line("  project id=\(project.id) title=\(project.title ?? "-")") }
    for thread in snapshot.threads { log.line("  thread id=\(thread.id) title=\(thread.title) status=\(thread.status ?? "-")") }
    let thread = try XCTUnwrap(snapshot.threads.first, "the server has no thread to subscribe to")
    var shellSequence = snapshot.snapshotSequence

    // 2. Thread snapshot.
    let threadStream = try await rpc.stream("orchestration.subscribeThread", payload: ThreadInput(threadId: thread.id)).decoded(as: ThreadItem.self)
    var threadItems = threadStream.makeAsyncIterator()
    let threadFirstItem = try await threadItems.next()
    let threadFirst = try XCTUnwrap(threadFirstItem)
    let threadSequence = try XCTUnwrap(threadFirst.snapshotSequence, "first thread item was \(threadFirst.kind)")
    log.line("subscribeThread first item kind=\(threadFirst.kind) snapshotSequence=\(threadSequence)")
    let threadNextItem = try await threadItems.next()
    let threadNext = try XCTUnwrap(threadNextItem)
    log.line("subscribeThread next item kind=\(threadNext.kind)")

    // 3. Drop the pipe under both subscriptions.
    let dropped = ContinuousClock.now
    pipe.dropCurrent()
    do {
        while try await shellItems.next() != nil {}
        XCTFail("the shell stream ended without the drop")
    } catch {
        log.line("shell stream ended: \(error)")
        XCTAssertEqual((error as? T3RPCError)?.isConnectionLoss, true)
    }
    do {
        while try await threadItems.next() != nil {}
    } catch {
        log.line("thread stream ended: \(error)")
    }
    log.line("event \(String(describing: await events.next()))")

    // 4. While the first client is away, a second client renames the thread.
    let other = T3RPC(pipe: T3WebSocketPipe.loopback(port: port, bearerToken: token), options: .init(pingInterval: nil))
    let title = "Resume check \(Int(Date().timeIntervalSince1970))"
    let receipt = try await other.call(
        "orchestration.dispatchCommand",
        payload: RenameCommand(commandId: UUID().uuidString, threadId: thread.id, title: title),
        as: DispatchReceipt.self
    )
    await other.close()
    log.line("second client renamed the thread to \"\(title)\" at sequence \(receipt.sequence)")

    // 5. Resume both from their sequences and time it from the drop.
    let resumeStart = ContinuousClock.now
    try await rpc.connect()
    let reconnected = ContinuousClock.now
    log.line("event \(String(describing: await events.next()))")
    let resumedShell = try await rpc.stream("orchestration.subscribeShell", payload: ShellInput(afterSequence: shellSequence)).decoded(as: ShellItem.self)
    let resumedThread = try await rpc.stream("orchestration.subscribeThread", payload: ThreadInput(threadId: thread.id, afterSequence: threadSequence)).decoded(as: ThreadItem.self)
    var resumedShellItems = resumedShell.makeAsyncIterator()
    var resumedThreadItems = resumedThread.makeAsyncIterator()
    var sawRename = false
    while let item = try await resumedShellItems.next() {
        log.line("resumed shell item kind=\(item.kind) sequence=\(item.sequence.map(String.init) ?? "-") title=\(item.thread?.title ?? "-")")
        if let sequence = item.sequence { shellSequence = max(shellSequence, sequence) }
        if let snapshot = item.snapshot {
            // A replayable resume opens with a projects-only snapshot (T3's
            // ws.ts `loadProjectMetadataSnapshot`); one with threads is a full fallback.
            log.line("  resume snapshot projects=\(snapshot.projects.count) threads=\(snapshot.threads.count) resolvedRepositoryIdentityRoots=\(item.resolvedRepositoryIdentityRoots?.count ?? -1)")
            XCTAssertTrue(snapshot.threads.isEmpty && snapshot.archivedThreads.isEmpty, "resume fell back to a full snapshot")
        }
        if item.thread?.title == title { sawRename = true }
        if item.kind == "synchronized" { break }
    }
    let shellResumed = ContinuousClock.now
    while let item = try await resumedThreadItems.next() {
        log.line("resumed thread item kind=\(item.kind) event=\(item.event?.type ?? "-") sequence=\(item.sequence.map(String.init) ?? "-")")
        if item.kind == "snapshot" { XCTFail("thread resume fell back to a full snapshot") }
        if item.kind == "synchronized" { break }
    }
    let threadResumed = ContinuousClock.now
    XCTAssertTrue(sawRename, "the resumed shell did not replay the rename")
    log.line("resumed shell up to sequence \(shellSequence)")

    log.line("reconnect handshake \(reconnected - resumeStart)")
    log.line("reconnect to shell synchronized \(shellResumed - resumeStart); to thread synchronized \(threadResumed - resumeStart)")
    log.line("drop to both synchronized, including the second client's write \(max(shellResumed, threadResumed) - dropped)")
    let resume = max(shellResumed, threadResumed) - resumeStart
    log.line("G6 resume time \(resume) (threshold 2 s): \(resume < .seconds(2) ? "PASS" : "FAIL")")
    XCTAssertLessThan(resume, .seconds(2))
    await rpc.close()
}

// MARK: Shapes read by the live check (T3-IOS-SCHEMA ports the full contracts)

private struct ShellInput: Encodable, Sendable { var afterSequence: Int?; var requestCompletionMarker = true }
private struct ThreadInput: Encodable, Sendable { let threadId: String; var afterSequence: Int?; var requestCompletionMarker = true }
private struct RenameCommand: Encodable, Sendable {
    let type = "thread.metadata.update"
    let commandId: String
    let threadId: String
    let title: String
}
private struct DispatchReceipt: Decodable, Sendable { let sequence: Int }

private struct ShellItem: Decodable, Sendable {
    struct Snapshot: Decodable, Sendable {
        let schemaVersion: Int
        let snapshotSequence: Int
        let projects: [Project]
        let threads: [Thread]
        let archivedThreads: [Thread]
    }
    struct Project: Decodable, Sendable { let id: String; let title: String? }
    struct Thread: Decodable, Sendable { let id: String; let title: String; let status: String? }
    let kind: String
    let snapshot: Snapshot?
    let resolvedRepositoryIdentityRoots: [String]?
    let sequence: Int?
    let thread: Thread?
}

private struct ThreadItem: Decodable, Sendable {
    struct Event: Decodable, Sendable { let type: String? }
    let kind: String
    let snapshotSequence: Int?
    let event: Event?
    let sequence: Int?
}

/// Wraps a pipe so the check can cut the current connection as a network
/// drop would: the client sees its frames end.
private final class DroppablePipe: T3Pipe, @unchecked Sendable {
    private let inner: any T3Pipe
    private let lock = NSLock()
    private var current: (any T3PipeConnection)?

    init(_ inner: any T3Pipe) { self.inner = inner }

    func connect() async throws -> any T3PipeConnection {
        let connection = try await inner.connect()
        lock.withLock { current = connection }
        return connection
    }

    func dropCurrent() {
        lock.withLock { current }?.close()
    }
}

final class LiveLog: @unchecked Sendable {
    private let start = ContinuousClock.now
    private let handle: FileHandle?
    private let lock = NSLock()

    init(path: String?) {
        if let path {
            FileManager.default.createFile(atPath: path, contents: nil)
            handle = FileHandle(forWritingAtPath: path)
        } else {
            handle = nil
        }
    }

    func line(_ text: String) {
        let elapsed = ContinuousClock.now - start
        let ms = Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
        let entry = String(format: "[+%8.1f ms] ", ms) + text
        lock.withLock {
            print(entry)
            handle?.write(Data((entry + "\n").utf8))
        }
    }
}

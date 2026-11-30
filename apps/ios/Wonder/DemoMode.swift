import CryptoKit
import SwiftUI
import Foundation
import UIKit
import WonderPairing
import os

/// Demo mode: a local, made-up computer with two Projects and four threads, for
/// someone who has no computer paired yet (an App Store reviewer, or anyone trying the
/// app first). It ships in Release on purpose and holds only content: nothing here
/// records, uploads or depends on Diagnostics tooling.
///
/// The demo computer is a current Cupola computer served inside the app. Its
/// chats come over the same T3 protocol a real computer speaks, from
/// `DemoT3Server` through an in-process pipe (`DemoT3Pipe`); the few host
/// routes beside the chats (reachability) are answered by
/// `DemoURLProtocol`. It never opens a network connection, starts model work,
/// registers for notifications or Live Activities, or writes the pairing
/// Keychain. `ConnectionLibrary` keeps it out of its persisted computers and
/// removes it when the demo is left or a real computer is paired. Entry points
/// call `ConnectionLibrary.startDemo()`; see there.
enum DemoMode {
    static let hostID = "wonder-demo-computer"
    static let deviceID = "wonder-demo-device"
    static let origin = "https://demo.wonder.invalid"
    static let computerName = "Demo computer"

    static func isDemo(_ connection: SavedConnection) -> Bool { connection.credential.hostInstallationId == hostID }
    static func isDemo(host: String?) -> Bool { host == hostID }

    /// The demo computer as a saved connection: in memory only, never stored.
    static func connection() -> SavedConnection {
        // Built through Codable so the demo uses the same type as a pairing
        // without a public memberwise initializer for credentials.
        let credential = try! JSONDecoder().decode(Credential.self, from: Data("""
        {"sessionToken":"demo","deviceId":"\(deviceID)","csrfToken":"demo","hostInstallationId":"\(hostID)","expiresAtMs":null}
        """.utf8))
        return SavedConnection(origin: origin, credential: credential, hostName: computerName)
    }

    /// A model for the demo computer. Its chats come from a new `DemoT3Server`,
    /// its saved state lives in a temporary folder (removed by
    /// `ConnectionLibrary.leaveDemo()`), and its signing key exists only in memory.
    @MainActor static func makeModel(storeRoot: URL) -> ConnectionModel {
        reset()
        let configuration = sessionConfiguration()
        let key = P256.Signing.PrivateKey()
        let signing = SigningIdentity(read: { key.rawRepresentation }, save: { _ in },
            restore: { _ in EnrollmentSigningIdentity(publicKey: key.publicKey, representation: key.rawRepresentation,
                                                      sign: { try key.signature(for: $0) }) },
            create: { EnrollmentSigningIdentity(publicKey: key.publicKey, representation: key.rawRepresentation,
                                                sign: { try key.signature(for: $0) }) })
        return ConnectionModel(demoStoreRoot: storeRoot, saved: connection(),
                               api: PairingAPI(configuration: configuration), signingIdentity: signing)
    }

    /// The demo's only HTTP transport: `DemoURLProtocol` takes every request, so
    /// none reaches the network, and nothing is cached or stored in cookies.
    static func sessionConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DemoURLProtocol.self]
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        return configuration
    }

    static func newStoreRoot() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("wonder-demo-" + UUID().uuidString, isDirectory: true)
    }

    // MARK: The demo's T3 server

    private static let current = OSAllocatedUnfairLock(initialState: DemoT3Server())
    /// The running demo's T3 server. A new demo gets a new one (`reset`).
    static var server: DemoT3Server { current.withLock { $0 } }

    /// The pipe the demo computer's chats travel: connections to `server`,
    /// inside this process.
    static func pipe() -> any T3Pipe { DemoT3Pipe() }

    /// The bytes behind a URL the demo's T3 server minted (`assets.createUrl`),
    /// answered as a computer's sealed fetch answers.
    static func asset(_ path: String) async -> (status: Int, contentType: String?, sha256: String?, errorCode: String?, body: Data) {
        guard let prefix = T3Assets.sealedPath(DemoT3Server.assetPrefix), path.hasPrefix(prefix),
              let image = await server.image(String(path.dropFirst(prefix.count))) else {
            return (404, "application/json", nil, "asset_not_found", Data(#"{"error":"asset_not_found"}"#.utf8))
        }
        return (200, image.mimeType, ConversationFile.digest(image.data), nil, image.data)
    }

    /// One chunk of an attachment sent to a link the demo's T3 server minted
    /// (`attachments.createUploadUrl`); the bytes stay in this process.
    static func upload(_ path: String, chunk: Data, offset: Int, total: Int, contentType: String) async -> T3Upload.Answer {
        let prefix = "/api/v1/t3/attachments/upload/"
        guard path.hasPrefix(prefix), let asset = path.dropFirst(prefix.count).split(separator: "?").first else {
            return T3Upload.Answer(status: 404)
        }
        return await server.upload(String(asset), chunk: chunk, offset: offset, total: total, contentType: contentType)
    }

    /// Forgets everything the demo computer held in memory (sent messages,
    /// answers, attached photos, automations).
    static func reset() {
        DemoServer.shared.reset()
        let old = current.withLock { server -> DemoT3Server in
            let old = server
            server = DemoT3Server()
            return old
        }
        Task { await old.stop() }
    }

    /// Removes what an earlier demo could have left behind if Cupola was closed
    /// while it ran: its Project catalog, drafts and temporary chat folders, and
    /// what the demo computer holds in memory.
    @MainActor static func removeLeftovers() {
        reset()
        let host = ProjectLibrary.cacheKeySuffix(connection())
        UserDefaults.standard.removeObject(forKey: "wonder.projects." + host)
        UserDefaults.standard.removeObject(forKey: "wonder.projects.recent." + host)
        NewChatDraftStore.remove(host: hostID)
        ManagementDraftStore(host: hostID).removeAll()
        let temporary = FileManager.default.temporaryDirectory
        if let entries = try? FileManager.default.contentsOfDirectory(at: temporary, includingPropertiesForKeys: nil) {
            for entry in entries where entry.lastPathComponent.hasPrefix("wonder-demo-") {
                try? FileManager.default.removeItem(at: entry)
            }
        }
    }

    // MARK: Scripted replies

    /// A reply the demo streams: an optional tool step, then text in parts, and
    /// in Plan mode a plan.
    struct Script: Sendable {
        let command: String?
        let parts: [String]
        var plan: String? = nil
        var text: String { parts.joined() }
    }

    static func replyScript(provider: String, planMode: Bool = false) -> Script {
        let claude = provider == DemoContent.claude
        let agent = claude ? "Claude" : "Codex" // provider identity
        if planMode {
            return Script(command: nil, parts: [
                "Plan mode is on, so I wrote a plan instead of changing anything. ",
                "Turn Plan off and ask me to go ahead.\n\n", "This is a demo reply: on your computer, \(agent) would plan from your project.",
            ], plan: "1. Read how the app refreshes its session after waking up\n2. Share one refresh between requests that arrive together\n3. Add a test with ten requests at once\n4. Run the full test suite")
        }
        let command = claude ? "npm test" : "swift test --filter TokenRefresherTests" // provider identity
        return Script(command: command, parts: [
            "This is a demo, so nothing ran ", "and your message stayed on this device. ",
            "On your own computer, \(agent) would read the project, ", "run commands like the one above ",
            "and stream its reply here as it writes.\n\n",
            "It asks before anything risky, ", "and each reply can show the files it changed. ",
            "To try it for real, leave the demo and add your computer.",
        ])
    }

    /// The answer to a queued message sent into a reply with Send now.
    static func steeredScript(provider: String) -> Script {
        let agent = provider == DemoContent.claude ? "Claude" : "Codex" // provider identity
        return Script(command: nil, parts: [
            "Got your message while I was writing. ", "On your computer, \(agent) would take it into account ",
            "without starting over.\n\n", "This is a demo reply.",
        ])
    }
}

// MARK: The in-process T3 pipe

/// The demo's T3 pipe: each connection is a pair of in-memory queues to
/// `DemoMode.server`. No socket, no network.
struct DemoT3Pipe: T3Pipe {
    func connect() async throws -> any T3PipeConnection {
        let connection = DemoT3Connection()
        await DemoMode.server.accept(connection)
        return connection
    }
}

final class DemoT3Connection: T3PipeConnection, @unchecked Sendable {
    let frames: AsyncThrowingStream<String, Error>
    private let toClient: AsyncThrowingStream<String, Error>.Continuation
    /// What the client sent, in order, for the server's reader.
    let sent: AsyncStream<String>
    private let toServer: AsyncStream<String>.Continuation

    init() {
        (frames, toClient) = AsyncThrowingStream.makeStream(of: String.self)
        (sent, toServer) = AsyncStream.makeStream(of: String.self)
    }

    func send(_ frame: String) { toServer.yield(frame) }
    func close() { toServer.finish(); toClient.finish() }
    /// A server frame for the client.
    func deliver(_ frame: String) { toClient.yield(frame) }
}

// MARK: The demo's T3 server

/// A small T3 server for the demo computer, speaking the part of T3's RPC
/// protocol the phone uses (t3code v0.1.9): the chat list
/// (`orchestration.subscribeShell`), open chats (`orchestration.subscribeThread`),
/// commands (`orchestration.dispatchCommand`: a message and its streamed
/// scripted reply, a message queued behind the reply in progress and T3's
/// queue commands (edit, remove, reorder, Send now), Stop, an approval or a
/// question answered, permission modes, read marks, rename and pin), the agents and their models
/// (`subscribeServerConfig`), the Projects' files, each chat's diffs and
/// Automations (`scheduledTasks.*`).
/// Anything else is refused in T3's own failure shape with "Not available in
/// the demo.", which the app shows as a computer's refusal.
///
/// The content is `DemoContent`; everything lives in memory until the demo is
/// left. Not the Diagnostics scripted server: this one ships in Release and
/// has no test controls.
actor DemoT3Server {
    static let shellTag = "orchestration.subscribeShell"
    static let threadTag = "orchestration.subscribeThread"
    static let dispatchTag = "orchestration.dispatchCommand"
    static let assetPrefix = "/api/assets/demo/"

    private struct Client {
        let connection: DemoT3Connection
        /// Open stream request IDs and their tags.
        var streams: [String: String] = [:]
        /// Open thread streams: request ID to thread ID.
        var threads: [String: String] = [:]
    }
    private struct ThreadRecord {
        var projection: T3ThreadProjection
        let snapshotSequence: Int
        var events: [(sequence: Int, item: Data)] = []
    }

    private let started = Date()
    private var shell: T3ShellSnapshot
    private var sequence: Int
    private var threads: [String: ThreadRecord] = [:]
    private var clients: [ObjectIdentifier: Client] = [:]
    private var replies: [String: Task<Void, Never>] = [:]
    /// The slot each streaming run is writing (`stream`'s `ordinal`), and the
    /// queued messages Send now put into it that it has not answered yet.
    private var slots: [String: Int] = [:]
    private var steers: [String: [String]] = [:]
    /// `message.dispatch` commands already taken: a resend starts nothing.
    private var receipts: Set<String> = []
    private var sentCount = 0
    private var images: [String: (mimeType: String, data: Data)] = [:]
    private var stopped = false

    init() {
        let shell = DemoContent.shell(started: started)
        self.shell = shell
        sequence = shell.snapshotSequence
    }

    func accept(_ connection: DemoT3Connection) {
        guard !stopped else { return connection.close() }
        let key = ObjectIdentifier(connection)
        clients[key] = Client(connection: connection)
        Task {
            for await frame in connection.sent { self.receive(frame, on: connection) }
            self.clients[key] = nil
        }
    }

    /// The demo was left: replies stop and every connection ends.
    func stop() {
        stopped = true
        for reply in replies.values { reply.cancel() }
        replies = [:]
        for client in clients.values { client.connection.close() }
        clients = [:]
    }

    func image(_ id: String) -> (mimeType: String, data: Data)? {
        if id == DemoContent.screenshotID { return ("image/png", DemoContent.screenshot) }
        return images[id]
    }

    // MARK: Frames

    private func receive(_ frame: String, on connection: DemoT3Connection) {
        guard let parsed = try? JSONSerialization.jsonObject(with: Data(frame.utf8)) else { return }
        for case let message as [String: Any] in (parsed as? [Any]) ?? [parsed] {
            let key = ObjectIdentifier(connection)
            switch message["_tag"] as? String {
            case "Ping":
                connection.deliver(#"{"_tag":"Pong"}"#)
            case "Interrupt":
                guard let id = message["requestId"] as? String, clients[key]?.streams.removeValue(forKey: id) != nil else { continue }
                clients[key]?.threads[id] = nil
                connection.deliver(Self.exit(id, #"{"_tag":"Failure","cause":[{"_tag":"Interrupt","fiberId":1}]}"#))
            case "Request":
                guard let id = message["id"] as? String, let tag = message["tag"] as? String else { continue }
                answer(id: id, tag: tag, payload: message["payload"] as? [String: Any] ?? [:], on: connection)
            default:
                break // Ack: everything is sent at once, so there is no flow control.
            }
        }
    }

    private static func quoted(_ value: String) -> String {
        String(decoding: (try? JSONEncoder().encode(value)) ?? Data("\"\"".utf8), as: UTF8.self)
    }
    private static func chunk(_ id: String, _ values: [Data]) -> String {
        #"{"_tag":"Chunk","requestId":\#(quoted(id)),"values":[\#(values.map { String(decoding: $0, as: UTF8.self) }.joined(separator: ","))]}"#
    }
    private static func exit(_ id: String, _ exit: String) -> String {
        #"{"_tag":"Exit","requestId":\#(quoted(id)),"exit":\#(exit)}"#
    }
    private func succeed(_ id: String, _ value: Any, on connection: DemoT3Connection) {
        let json = (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]))
            .map { String(decoding: $0, as: UTF8.self) } ?? "null"
        connection.deliver(Self.exit(id, #"{"_tag":"Success","value":\#(json)}"#))
    }
    private func succeed(_ id: String, encoding value: some Encodable, on connection: DemoT3Connection) {
        let json = (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "null"
        connection.deliver(Self.exit(id, #"{"_tag":"Success","value":\#(json)}"#))
    }
    /// T3's typed failure. The app reads `message` as the computer's refusal.
    private func refuse(_ id: String, tag: String = "DemoUnavailable", _ message: String = "Not available in the demo.",
                        on connection: DemoT3Connection) {
        let error = (try? JSONSerialization.data(withJSONObject: ["_tag": tag, "message": message]))
            .map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        connection.deliver(Self.exit(id, #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(error)}]}"#))
    }

    // MARK: Requests

    private func answer(id: String, tag: String, payload: [String: Any], on connection: DemoT3Connection) {
        let key = ObjectIdentifier(connection)
        switch tag {
        case Self.shellTag:
            clients[key]?.streams[id] = tag
            var values: [Data] = []
            if let snapshot = try? JSONEncoder().encode(T3ShellStreamItem.snapshot(.init(kind: "snapshot", snapshot: shell))) {
                values.append(snapshot)
            }
            if payload["requestCompletionMarker"] as? Bool == true { values.append(Data(#"{"kind":"synchronized"}"#.utf8)) }
            connection.deliver(Self.chunk(id, values))
        case Self.threadTag:
            guard let threadId = payload["threadId"] as? String, let record = thread(threadId) else {
                return refuse(id, tag: "OrchestrationGetSnapshotError", "This chat is not on the demo computer.", on: connection)
            }
            clients[key]?.streams[id] = tag
            clients[key]?.threads[id] = threadId
            var values: [Data] = []
            if let after = payload["afterSequence"] as? Int, after >= record.snapshotSequence {
                values += record.events.filter { $0.sequence > after }.map(\.item)
            } else if let snapshot = try? JSONEncoder().encode(T3ThreadStreamItem.snapshot(.init(
                kind: "snapshot", projection: record.projection, snapshotSequence: sequence))) {
                values.append(snapshot)
            }
            if payload["requestCompletionMarker"] as? Bool == true { values.append(Data(#"{"kind":"synchronized"}"#.utf8)) }
            connection.deliver(Self.chunk(id, values))
        case Self.dispatchTag:
            dispatch(id: id, payload: payload, on: connection)
        case T3ProviderConfigEvent.tag:
            clients[key]?.streams[id] = tag
            connection.deliver(Self.chunk(id, [DemoContent.serverConfig(started: started)]))
        case T3Files.listTag:
            guard let files = DemoWorkspace.files(folder: payload["cwd"] as? String ?? "") else {
                return refuse(id, tag: "ProjectListEntriesError", "This folder is not on the demo computer.", on: connection)
            }
            succeed(id, ["entries": DemoWorkspace.children(files, of: payload["directoryPath"] as? String ?? ""), "truncated": false], on: connection)
        case T3Files.searchTag:
            guard let files = DemoWorkspace.files(folder: payload["cwd"] as? String ?? "") else {
                return refuse(id, tag: "ProjectSearchEntriesError", "This folder is not on the demo computer.", on: connection)
            }
            succeed(id, ["entries": DemoWorkspace.search(files, payload["query"] as? String ?? "", limit: payload["limit"] as? Int ?? 100),
                         "truncated": false], on: connection)
        case T3Files.readTag:
            let path = payload["relativePath"] as? String ?? ""
            guard let text = DemoWorkspace.files(folder: payload["cwd"] as? String ?? "")?.first(where: { $0.path == path })?.text else {
                return refuse(id, tag: "ProjectReadFileError", "The demo computer has no file at '\(path)'.", on: connection)
            }
            succeed(id, ["relativePath": path, "contents": text, "byteLength": text.utf8.count, "truncated": false], on: connection)
        case T3Diffs.turnDiffTag, T3Diffs.fullThreadDiffTag:
            guard let threadId = payload["threadId"] as? String, let record = thread(threadId),
                  let to = payload["toTurnCount"] as? Int else {
                return refuse(id, tag: "CheckpointDiffError", "The demo computer has no saved diff for this reply.", on: connection)
            }
            let from = payload["fromTurnCount"] as? Int ?? 0
            succeed(id, encoding: T3Diffs.DiffResult(threadId: threadId, fromTurnCount: from, toTurnCount: to,
                                                     diff: DemoContent.diff(record.projection, after: from, through: to)), on: connection)
        case T3PageAsset.mintTag:
            guard let asset = (payload["resource"] as? [String: Any])?["attachmentId"] as? String, image(asset) != nil else {
                return refuse(id, tag: "AssetAccessError", "The demo computer has no such file.", on: connection)
            }
            succeed(id, ["relativeUrl": Self.assetPrefix + asset, "expiresAt": 4_102_444_800_000], on: connection)
        case T3Upload.mintTag:
            mintUpload(id: id, payload: payload, on: connection)
        case T3ThreadActions.archiveTag:
            succeed(id, encoding: T3ShellSnapshot(archivedThreads: [], projects: shell.projects, schemaVersion: 2,
                                                  snapshotSequence: sequence, threads: []), on: connection)
        case T3ScheduledTasks.subscribeTag:
            clients[key]?.streams[id] = tag
            connection.deliver(Self.chunk(id, [taskBook.listJSON()]))
        case T3ScheduledTasks.upsertTag, T3ScheduledTasks.setEnabledTag, T3ScheduledTasks.runNowTag, T3ScheduledTasks.deleteTag:
            scheduledTask(id: id, tag: tag, payload: payload, on: connection)
        default:
            refuse(id, on: connection)
        }
    }

    // MARK: Automations

    /// The demo computer's scheduled tasks, kept as T3 keeps them. Nothing is
    /// scheduled and nothing runs: Run now shows a run that ends by itself.
    private var taskBook = T3ScheduledTaskBook(tasks: DemoContent.initialTasks(), timeZone: TimeZone.current.identifier)

    private func pushTasks() {
        let list = taskBook.listJSON()
        for client in clients.values {
            for (id, tag) in client.streams where tag == T3ScheduledTasks.subscribeTag { client.connection.deliver(Self.chunk(id, [list])) }
        }
    }

    private func scheduledTask(id: String, tag: String, payload: [String: Any], on connection: DemoT3Connection) {
        let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
        do {
            switch tag {
            case T3ScheduledTasks.upsertTag:
                succeed(id, encoding: T3ScheduledTasks.Changed(task: try taskBook.upsert(data, now: Date())), on: connection)
            case T3ScheduledTasks.setEnabledTag:
                succeed(id, encoding: T3ScheduledTasks.Changed(task: try taskBook.setEnabled(data, now: Date())), on: connection)
            case T3ScheduledTasks.runNowTag:
                let task = try taskBook.runNow(data, now: Date())
                succeed(id, encoding: T3ScheduledTasks.Changed(task: task), on: connection)
                Task {
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                    self.taskBook.finishRun(task.id)
                    self.pushTasks()
                }
            default:
                succeed(id, encoding: try taskBook.delete(data), on: connection)
            }
            pushTasks()
        } catch let refusal as T3ScheduledTaskBook.Refusal {
            refuse(id, tag: "ScheduledTaskError", refusal.message, on: connection)
        } catch {
            refuse(id, tag: "ScheduledTaskError", "Could not save schedule task.", on: connection)
        }
    }

    /// A photo or file attached in the demo stays in this server's memory;
    /// nothing leaves the phone. The link is minted as T3 mints one.
    private var uploads: [String: (mimeType: String, size: Int, staged: Data)] = [:]
    private func mintUpload(id: String, payload: [String: Any], on connection: DemoT3Connection) {
        guard let mime = payload["mimeType"] as? String, let size = payload["sizeBytes"] as? Int, size > 0,
              size <= T3Upload.maxFileBytes else {
            return refuse(id, tag: "AssetAccessError", "The demo computer can’t take this file.", on: connection)
        }
        let asset = "demo-upload-\(images.count + uploads.count + 1)"
        uploads[asset] = (mime, size, Data())
        succeed(id, ["attachmentId": asset, "relativeUrl": "/api/attachments/upload/" + asset + "?demo=1",
                     "expiresAt": 4_102_444_800_000], on: connection)
    }

    /// One chunk of a demo upload, answered as a computer answers `http.request` with `upload`.
    func upload(_ asset: String, chunk: Data, offset: Int, total: Int, contentType: String) -> T3Upload.Answer {
        guard var entry = uploads[asset], entry.size == total, entry.mimeType == contentType else { return T3Upload.Answer(status: 404) }
        guard offset == entry.staged.count, offset + chunk.count <= total else {
            return T3Upload.Answer(status: 409, staged: entry.staged.count, errorCode: "upload_offset")
        }
        entry.staged.append(chunk)
        if entry.staged.count < total {
            uploads[asset] = entry
            return T3Upload.Answer(status: 202, staged: entry.staged.count)
        }
        uploads[asset] = nil
        images[asset] = (entry.mimeType, entry.staged)
        return T3Upload.Answer(status: 204)
    }

    // MARK: Threads

    private func thread(_ id: String) -> ThreadRecord? {
        if let record = threads[id] { return record }
        guard let row = shell.threads.first(where: { $0.id == id }),
              let projection = DemoContent.projection(row, started: started) else { return nil }
        let record = ThreadRecord(projection: projection, snapshotSequence: sequence)
        threads[id] = record
        return record
    }

    private func now() -> String { DemoContent.iso(Date()) }

    /// Applies `event` to the thread and sends it to the thread's open streams.
    private func emit(_ threadId: String, _ event: T3DomainEvent) {
        guard var record = thread(threadId) else { return }
        sequence += 1
        shell.snapshotSequence = sequence
        var history = T3ThreadHistory()
        _ = T3ThreadReducer.apply(&record.projection, event, history: &history)
        guard let item = try? JSONEncoder().encode(T3ThreadStreamItem.event(.init(event: event, kind: "event", sequence: sequence))) else { return }
        record.events.append((sequence, item))
        threads[threadId] = record
        for client in clients.values {
            for (id, subscribed) in client.threads where subscribed == threadId {
                client.connection.deliver(Self.chunk(id, [item]))
            }
        }
    }

    /// Changes the chat's row and tells every open chat list.
    private func updateRow(_ threadId: String, _ change: (inout T3ThreadShell) -> Void) {
        guard let index = shell.threads.firstIndex(where: { $0.id == threadId }) else { return }
        change(&shell.threads[index])
        sequence += 1
        shell.snapshotSequence = sequence
        guard let item = try? JSONEncoder().encode(T3ShellStreamItem.threadUpdated(.init(
            kind: "thread.updated", location: .active, sequence: sequence, thread: shell.threads[index]))) else { return }
        for client in clients.values {
            for (id, tag) in client.streams where tag == Self.shellTag { client.connection.deliver(Self.chunk(id, [item])) }
        }
    }

    // MARK: Commands

    private func dispatch(id: String, payload: [String: Any], on connection: DemoT3Connection) {
        func done() { succeed(id, ["sequence": sequence], on: connection) }
        func unavailable() { refuse(id, tag: "OrchestratorDispatchError", on: connection) }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let command = try? JSONDecoder().decode(T3Command.self, from: data) else { return unavailable() }
        switch command {
        case .messageDispatch(let message):
            guard receipts.insert(message.commandId).inserted else { return done() }
            guard let active = thread(message.threadId).map({ T3Queue.activeRun($0.projection) }) else { return unavailable() }
            // Sent while the agent works: T3 queues it behind the reply in
            // progress and starts it when that reply ends.
            if active != nil, case .queueAfterActive = message.dispatchMode {
                enqueue(message)
                return done()
            }
            // Send now (T3's restart): the run in progress stops and this one
            // takes over; the queue behind it waits for this run instead.
            if let active {
                replies.removeValue(forKey: message.threadId)?.cancel()
                end(message.threadId, run: active.id, status: .interrupted, reply: nil, startNext: false)
            }
            guard let record = thread(message.threadId) else { return unavailable() }
            let run = begin(message, in: record.projection)
            done()
            startReply(thread: message.threadId, run: run)
        case .runInterrupt(let interrupt):
            replies.removeValue(forKey: interrupt.threadId)?.cancel()
            if interrupt.holdQueue == true { holdQueue(interrupt.threadId) }
            end(interrupt.threadId, run: interrupt.runId, status: .interrupted, reply: nil)
            done()
        case .runtimeRequestRespond(let response):
            respond(response) ? done() : refuse(id, tag: "OrchestrationV2DispatchCommandError", "Runtime request is not pending.", on: connection)
        case .threadRuntimeModeSet(let set):
            updateRow(set.threadId) { $0.runtimeMode = set.runtimeMode }
            done()
        case .threadInteractionModeSet(let set):
            updateRow(set.threadId) { $0.interactionMode = set.interactionMode }
            done()
        case .threadModelSelectionSet(let set):
            updateRow(set.threadId) { $0.modelSelection = set.modelSelection }
            done()
        case .providerSwitch(let move):
            guard case .string(let instance) = move.modelSelection.instanceId else { return unavailable() }
            updateRow(move.threadId) { $0.providerInstanceId = instance; $0.modelSelection = move.modelSelection }
            done()
        case .threadVisit(let visit):
            updateRow(visit.threadId) { $0.lastVisitedAt = self.now() }
            done()
        case .threadMarkUnread(let mark):
            updateRow(mark.threadId) { $0.lastVisitedAt = nil }
            done()
        case .threadPin(let pin):
            updateRow(pin.threadId) { $0.pinnedAt = self.now() }
            done()
        case .threadUnpin(let unpin):
            updateRow(unpin.threadId) { $0.pinnedAt = nil }
            done()
        case .threadMetadataUpdate(let update):
            guard let title = update.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else { return unavailable() }
            updateRow(update.threadId) { $0.title = title }
            done()
        case .subagentStop(let stop):
            guard let task = thread(stop.threadId)?.projection.subagents.first(where: { $0.id == stop.subagentId }) else { return unavailable() }
            done()
            guard T3Workspace.canStop(task) else { return }
            var stopped = task
            let at = now()
            stopped.status = .interrupted; stopped.completedAt = at; stopped.updatedAt = at
            emit(stop.threadId, .subagentUpdated(.init(id: "event:\(task.id):stopped", occurredAt: at, payload: stopped,
                                                       runId: stop.runId, threadId: stop.threadId, type: "subagent.updated")))
            if let child = task.childThreadId, let run = thread(child)?.projection.runs.last(where: { $0.completedAt == nil })?.id {
                end(child, run: run, status: .interrupted, reply: nil)
            }
        case .queuedRunEdit, .queuedRunCancel, .queuedRunReorder, .queuedMessagePromoteToSteer:
            if let refusal = changeQueue(command) { return refuse(id, tag: "OrchestratorDispatchError", refusal, on: connection) }
            done()
        default:
            // Archive, delete, fork, rewind, new chats: these need a real computer.
            unavailable()
        }
    }

    /// The owner's message and the run it starts. Returns the run's ID.
    private func begin(_ message: T3CommandMessageDispatch, in projection: T3ThreadProjection) -> String {
        sentCount += 1
        let threadId = message.threadId, at = now()
        let ordinal = (projection.runs.map(\.ordinal).max() ?? 0) + 1
        let run = "demo-sent-\(sentCount)"
        let thread = projection.thread
        emit(threadId, .messageUpdated(.init(id: "event:\(run):message", occurredAt: at, payload: T3ConversationMessage(
            attachments: message.attachments, createdAt: at, createdBy: .user, creationSource: message.creationSource,
            id: message.messageId, role: .user, runId: run, streaming: false, text: message.text, threadId: threadId,
            updatedAt: at), runId: run, threadId: threadId, type: "message.updated")))
        emit(threadId, .runCreated(.init(id: "event:\(run):created", occurredAt: at, payload: T3Run(
            id: run, modelSelection: thread.modelSelection, ordinal: ordinal, providerInstanceId: thread.providerInstanceId,
            requestedAt: at, startedAt: at, status: .running, threadId: threadId, userMessageId: message.messageId),
            runId: run, threadId: threadId, type: "run.created")))
        emit(threadId, .turnItemUpdated(.init(id: "event:\(run):user-item", occurredAt: at, payload: .userMessage(T3TurnItemUserMessage(
            attachments: message.attachments, completedAt: at, createdBy: .user, creationSource: message.creationSource,
            id: "item:" + message.messageId, inputIntent: .turnStart, messageId: message.messageId, ordinal: ordinal * 100,
            runId: run, startedAt: at, status: .completed, text: message.text, threadId: threadId, type: "user_message",
            updatedAt: at)), runId: run, threadId: threadId, type: "turn-item.updated")))
        working(threadId, run: run, at: at)
        return run
    }

    /// The chat's row once `run` works: running, with the owner's message counted.
    private func working(_ threadId: String, run: String, at: String) {
        updateRow(threadId) { row in
            row.status = .running
            row.activeRunId = run; row.latestRunId = run
            row.activityRunStatus = .running; row.activityRunStartedAt = at
            row.latestRunRequestedAt = at; row.latestRunStartedAt = at; row.latestRunCompletedAt = nil
            row.latestUserMessageAt = at; row.latestUserAuthoredMessageAt = at
            row.itemCount += 1; row.visibleItemCount += 1
            row.updatedAt = at
        }
    }

    /// Streams the scripted reply to the owner's message into `run`.
    private func startReply(thread threadId: String, run: String) {
        guard let provider = thread(threadId)?.projection.thread.providerInstanceId else { return }
        let plan = shell.threads.first { $0.id == threadId }?.interactionMode == .plan
        let script = DemoMode.replyScript(provider: provider, planMode: plan)
        replies[threadId]?.cancel()
        slots[run] = 1 // Send now can join it before its stream starts.
        replies[threadId] = Task { await self.stream(script, thread: threadId, run: run, ordinal: 1) }
    }

    // MARK: Queue

    /// `queue_after_active`: the owner's message and a queued run behind the
    /// one working, last in the queue.
    private func enqueue(_ message: T3CommandMessageDispatch) {
        let threadId = message.threadId
        guard let projection = thread(threadId)?.projection else { return }
        sentCount += 1
        let at = now(), run = "demo-sent-\(sentCount)"
        let ordinal = (projection.runs.map(\.ordinal).max() ?? 0) + 1
        let position = (T3Queue.queuedRuns(projection).compactMap(\.queuePosition).max() ?? 0) + 1
        emit(threadId, .messageUpdated(.init(id: "event:\(run):message", occurredAt: at, payload: T3ConversationMessage(
            attachments: message.attachments, createdAt: at, createdBy: .user, creationSource: message.creationSource,
            id: message.messageId, role: .user, runId: run, streaming: false, text: message.text, threadId: threadId,
            updatedAt: at), runId: run, threadId: threadId, type: "message.updated")))
        emit(threadId, .runCreated(.init(id: "event:\(run):created", occurredAt: at, payload: T3Run(
            id: run, modelSelection: projection.thread.modelSelection, ordinal: ordinal,
            providerInstanceId: projection.thread.providerInstanceId, queuePosition: position, requestedAt: at,
            status: .queued, threadId: threadId, userMessageId: message.messageId),
            runId: run, threadId: threadId, type: "run.created")))
    }

    /// A queue command as T3's orchestrator applies it
    /// (apps/server/src/orchestration-v2/Orchestrator.ts at t3code@24e77473):
    /// the refusal T3 would give, or nil once applied.
    private func changeQueue(_ command: T3Command) -> String? {
        let threadId: String, runId: String
        switch command {
        case .queuedRunEdit(let edit): (threadId, runId) = (edit.threadId, edit.runId)
        case .queuedRunCancel(let cancel): (threadId, runId) = (cancel.threadId, cancel.runId)
        case .queuedRunReorder(let reorder): (threadId, runId) = (reorder.threadId, reorder.runId)
        case .queuedMessagePromoteToSteer(let promote): (threadId, runId) = (promote.threadId, promote.queuedRunId)
        default: return "Unsupported command."
        }
        guard let projection = thread(threadId)?.projection,
              let run = projection.runs.first(where: { $0.id == runId && $0.status == .queued }) else {
            return "Run \(runId) is not queued."
        }
        let at = now()
        func update(_ changed: T3Run, _ suffix: String) {
            emit(threadId, .runUpdated(.init(id: "event:\(changed.id):\(suffix):\(sequence)", occurredAt: at,
                                             payload: changed, runId: changed.id, threadId: threadId, type: "run.updated")))
        }
        func cancelled(_ suffix: String) {
            var cancelled = run
            cancelled.status = .cancelled; cancelled.queuePosition = nil; cancelled.completedAt = at
            update(cancelled, suffix)
        }
        switch command {
        case .queuedRunEdit(let edit):
            guard !edit.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return "Queued run \(runId) cannot be edited to an empty message."
            }
            guard var message = projection.messages.first(where: { $0.id == run.userMessageId }) else {
                return "Queued run \(runId) has no user message."
            }
            message.text = edit.text; message.updatedAt = at
            emit(threadId, .messageUpdated(.init(id: "event:\(message.id):edited:\(sequence)", occurredAt: at,
                                                 payload: message, runId: runId, threadId: threadId, type: "message.updated")))
        case .queuedRunCancel:
            cancelled("cancelled")
        case .queuedRunReorder(let reorder):
            var order = T3Queue.queuedRuns(projection).filter { $0.id != runId }
            let index = reorder.beforeRunId.map { before in order.firstIndex { $0.id == before } ?? -1 } ?? order.count
            guard index >= 0 else { return "Queue target \(reorder.beforeRunId ?? "") is not queued." }
            order.insert(run, at: index)
            for (position, var queued) in order.enumerated() where queued.queuePosition != position + 1 {
                queued.queuePosition = position + 1
                update(queued, "position-\(position + 1)")
            }
        case .queuedMessagePromoteToSteer(let promote):
            guard let target = T3Queue.activeRun(projection), target.id == promote.targetRunId, target.status == .running,
                  let slot = slots[target.id] else {
                return "Run \(promote.targetRunId) is not running."
            }
            guard var message = projection.messages.first(where: { $0.id == run.userMessageId }) else {
                return "Queued run \(runId) is missing message or execution state."
            }
            cancelled("promoted")
            message.runId = target.id; message.updatedAt = at
            emit(threadId, .messageUpdated(.init(id: "event:\(message.id):steer", occurredAt: at, payload: message,
                                                 runId: target.id, threadId: threadId, type: "message.updated")))
            // After the reply being written; the agent answers it once that part ends.
            let waiting = steers[target.id, default: []]
            steers[target.id] = waiting + [message.text]
            emit(threadId, .turnItemUpdated(.init(id: "event:\(message.id):steer-item", occurredAt: at, payload: .userMessage(T3TurnItemUserMessage(
                attachments: message.attachments, completedAt: at, createdBy: .user, creationSource: message.creationSource,
                id: "item:" + message.id, inputIntent: .promotedQueuedToSteer, messageId: message.id,
                ordinal: target.ordinal * 100 + slot * 10 + 5 + min(waiting.count, 4), runId: target.id, startedAt: at,
                status: .completed, text: message.text, threadId: threadId, type: "user_message", updatedAt: at)),
                runId: target.id, threadId: threadId, type: "turn-item.updated")))
        default: break
        }
        return nil
    }

    /// Stop holds the queue (`holdQueue`): queued messages wait until the owner
    /// starts them on a computer.
    private func holdQueue(_ threadId: String) {
        guard let projection = thread(threadId)?.projection else { return }
        let at = now()
        for var run in T3Queue.queuedRuns(projection) where run.queueHeld != true {
            run.queueHeld = true
            emit(threadId, .runUpdated(.init(id: "event:\(run.id):held", occurredAt: at, payload: run, runId: run.id,
                                             threadId: threadId, type: "run.updated")))
        }
    }

    /// The first queued message starts once nothing else works, unless held.
    private func startNextQueued(_ threadId: String) {
        guard let projection = thread(threadId)?.projection, T3Queue.activeRun(projection) == nil,
              var next = T3Queue.queuedRuns(projection).first, next.queueHeld != true,
              let message = projection.messages.first(where: { $0.id == next.userMessageId }) else { return }
        let at = now()
        next.status = .running; next.startedAt = at; next.queuePosition = nil
        emit(threadId, .runUpdated(.init(id: "event:\(next.id):started", occurredAt: at, payload: next, runId: next.id,
                                         threadId: threadId, type: "run.updated")))
        emit(threadId, .turnItemUpdated(.init(id: "event:\(next.id):user-item", occurredAt: at, payload: .userMessage(T3TurnItemUserMessage(
            attachments: message.attachments, completedAt: at, createdBy: .user, creationSource: message.creationSource,
            id: "item:" + message.id, inputIntent: .queuedTurn, messageId: message.id, ordinal: next.ordinal * 100,
            runId: next.id, startedAt: at, status: .completed, text: message.text, threadId: threadId, type: "user_message",
            updatedAt: at)), runId: next.id, threadId: threadId, type: "turn-item.updated")))
        working(threadId, run: next.id, at: at)
        startReply(thread: threadId, run: next.id)
    }

    /// Streams `script` into `run` as a computer's provider does: a tool step
    /// that starts and finishes, a plan in Plan mode, then the reply a part at
    /// a time, then the finished run. `ordinal` places its items after the
    /// run's earlier ones.
    private func stream(_ script: DemoMode.Script, thread threadId: String, run: String, ordinal: Int) async {
        guard let base = thread(threadId)?.projection.runs.first(where: { $0.id == run })?.ordinal else { return }
        func item(_ offset: Int) -> Int { base * 100 + ordinal * 10 + offset }
        slots[run] = ordinal
        func pause(_ milliseconds: Int) async -> Bool {
            (try? await Task.sleep(for: .milliseconds(milliseconds))) != nil && !Task.isCancelled
        }
        let began = now()
        if let command = script.command {
            guard await pause(500) else { return }
            func step(_ status: T3TurnItemStatus) -> T3DomainEvent {
                let at = now()
                return .turnItemUpdated(.init(id: "event:\(run):command:\(status.rawValue)", occurredAt: at, payload: .commandExecution(
                    T3TurnItemCommandExecution(completedAt: status == .completed ? at : nil, exitCode: status == .completed ? 0 : nil,
                                               id: "\(run)-command-\(ordinal)", input: command, ordinal: item(0), runId: run, startedAt: began,
                                               status: status, threadId: threadId, type: "command_execution", updatedAt: at)),
                    runId: run, threadId: threadId, type: "turn-item.updated"))
            }
            emit(threadId, step(.running))
            guard await pause(900) else { return }
            emit(threadId, step(.completed))
        }
        if let plan = script.plan {
            guard await pause(400) else { return }
            let at = now()
            emit(threadId, .turnItemUpdated(.init(id: "event:\(run):plan", occurredAt: at, payload: .proposedPlan(T3TurnItemProposedPlan(
                completedAt: at, id: "\(run)-plan", markdown: plan, ordinal: item(1), planId: "\(run)-plan", runId: run, startedAt: at,
                status: .completed, streaming: false, threadId: threadId, type: "proposed_plan", updatedAt: at)),
                runId: run, threadId: threadId, type: "turn-item.updated")))
        }
        guard await pause(400) else { return }
        var written = ""
        for part in script.parts {
            written += part
            emit(threadId, reply(written, thread: threadId, run: run, ordinal: item(2), began: began, done: false))
            guard await pause(260) else { return }
        }
        emit(threadId, reply(script.text, thread: threadId, run: run, ordinal: item(2), began: began, done: true))
        // Messages sent into this reply with Send now get their answer before it ends.
        if let steered = steers.removeValue(forKey: run), !steered.isEmpty {
            let provider = thread(threadId)?.projection.thread.providerInstanceId ?? ""
            return await stream(DemoMode.steeredScript(provider: provider), thread: threadId, run: run, ordinal: min(ordinal + 1, 9))
        }
        replies[threadId] = nil
        end(threadId, run: run, status: .completed, reply: script.text)
    }

    private func reply(_ text: String, thread threadId: String, run: String, ordinal: Int, began: String, done: Bool) -> T3DomainEvent {
        let at = now()
        return .turnItemUpdated(.init(id: "event:\(run):reply:\(ordinal):\(text.count):\(done)", occurredAt: at, payload: .assistantMessage(
            T3TurnItemAssistantMessage(completedAt: done ? at : nil, id: "\(run)-reply-\(ordinal)", messageId: "message:\(run):reply-\(ordinal)",
                                       ordinal: ordinal, runId: run, startedAt: began, status: done ? .completed : .running,
                                       streaming: !done, text: text, threadId: threadId, type: "assistant_message", updatedAt: at)),
            runId: run, threadId: threadId, type: "turn-item.updated"))
    }

    /// Ends `run` and settles what was still going in it: a running step
    /// stops, and a request nobody answered is closed. The next queued
    /// message then starts unless `startNext` is false or the queue is held.
    private func end(_ threadId: String, run: String, status: T3RunStatus, reply: String?, startNext: Bool = true) {
        guard let record = thread(threadId), var ended = record.projection.runs.first(where: { $0.id == run }),
              ended.completedAt == nil else { return }
        let at = now()
        slots[run] = nil; steers[run] = nil
        if status == .interrupted {
            for item in record.projection.turnItems where item.runId == run {
                guard let stopped = DemoContent.interrupted(item, at: at) else { continue }
                emit(threadId, .turnItemUpdated(.init(id: "event:\(run):stopped:\(stopped.key?.id ?? "")", occurredAt: at, payload: stopped,
                                                      runId: run, threadId: threadId, type: "turn-item.updated")))
            }
            for var request in record.projection.runtimeRequests where request.status == .pending {
                request.status = .cancelled; request.resolvedAt = at
                emit(threadId, .runtimeRequestUpdated(.init(id: "event:\(request.id):cancelled", occurredAt: at, payload: request,
                                                            runId: nil, threadId: threadId, type: "runtime-request.updated")))
            }
            for var task in record.projection.subagents where task.runId == run && T3Workspace.canStop(task) {
                task.status = .interrupted; task.completedAt = at; task.updatedAt = at
                emit(threadId, .subagentUpdated(.init(id: "event:\(task.id):stopped", occurredAt: at, payload: task,
                                                      runId: run, threadId: threadId, type: "subagent.updated")))
            }
        }
        ended.status = status
        ended.completedAt = at
        emit(threadId, .runUpdated(.init(id: "event:\(run):\(status.rawValue)", occurredAt: at, payload: ended, runId: run,
                                         threadId: threadId, type: "run.updated")))
        updateRow(threadId) { row in
            row.status = status == .completed ? .completed : .interrupted
            row.activeRunId = nil; row.activityRunStatus = nil; row.activityRunStartedAt = nil
            row.pendingRuntimeRequest = nil
            row.latestRunCompletedAt = at; row.updatedAt = at
            if let reply {
                row.itemCount += 1; row.visibleItemCount += 1
                row.latestVisibleMessage = T3LatestVisibleMessageSummary(id: "message:\(run):reply", role: .assistant, text: reply, updatedAt: at)
            }
            // The owner is looking at this chat: its reply is read.
            row.lastVisitedAt = at
            if row.goal?.status == .active, status == .interrupted { row.goal?.status = .paused }
        }
        if startNext { startNextQueued(threadId) }
    }

    /// `runtime-request.respond`: the request resolves, its card's item
    /// completes and the run goes on with the scripted continuation. False
    /// when the request is not pending.
    private func respond(_ command: T3CommandRuntimeRequestRespond) -> Bool {
        let threadId = command.threadId
        guard let record = thread(threadId),
              var request = record.projection.runtimeRequests.first(where: { $0.id == command.requestId }),
              request.status == .pending else { return false }
        let at = now()
        request.status = .resolved; request.resolvedAt = at
        request.decision = command.decision; request.answers = command.answers
        emit(threadId, .runtimeRequestUpdated(.init(id: "event:\(request.id):resolved", occurredAt: at, payload: request,
                                                    runId: nil, threadId: threadId, type: "runtime-request.updated")))
        var run: String?
        for item in record.projection.turnItems {
            switch item {
            case .approvalRequest(var value) where value.requestId == command.requestId:
                value.status = .completed; value.completedAt = at; value.updatedAt = at
                run = value.runId
                emit(threadId, .turnItemUpdated(.init(id: "event:\(value.id):completed", occurredAt: at, payload: .approvalRequest(value),
                                                      runId: value.runId, threadId: threadId, type: "turn-item.updated")))
            case .userInputRequest(var value) where value.requestId == command.requestId:
                value.status = .completed; value.completedAt = at; value.updatedAt = at
                run = value.runId
                emit(threadId, .turnItemUpdated(.init(id: "event:\(value.id):completed", occurredAt: at, payload: .userInputRequest(value),
                                                      runId: value.runId, threadId: threadId, type: "turn-item.updated")))
            default: break
            }
        }
        guard let run else { return true }
        if command.decision == .cancel {
            end(threadId, run: run, status: .interrupted, reply: nil)
            return true
        }
        if var running = thread(threadId)?.projection.runs.first(where: { $0.id == run }) {
            running.status = .running
            emit(threadId, .runUpdated(.init(id: "event:\(run):resumed", occurredAt: at, payload: running, runId: run,
                                             threadId: threadId, type: "run.updated")))
        }
        updateRow(threadId) { row in
            row.pendingRuntimeRequest = nil
            row.status = .running; row.activityRunStatus = .running
        }
        let script = DemoContent.continuation(request: command.requestId, decision: command.decision, answers: command.answers)
        replies[threadId]?.cancel()
        replies[threadId] = Task { await self.stream(script, thread: threadId, run: run, ordinal: 5) }
        return true
    }
}

/// The few host routes the demo computer answers beside its chats, and what
/// they hold for this demo. Requests arrive on URL loading threads, so every
/// access takes the lock.
final class DemoServer: @unchecked Sendable {
    static let shared = DemoServer()
    private let lock = NSLock()
    /// Every request path served, for tests: proves which routes the demo used.
    private var served: [String] = []

    func reset() { lock.withLock { served = [] } }

    var servedPaths: [String] { lock.withLock { served } }
    fileprivate func record(_ path: String) { lock.withLock { served.append(path) } }
}

/// The demo's Projects, threads and requests, as T3's own records.
enum DemoContent {
    struct Thread {
        let id: String
        let project: String
        let title: String
        /// T3's provider instance: `codex` or `claudeAgent`.
        let provider: String
        let model: String
        let isPinned: Bool
        let minutesAgo: Int
        /// The last reply's words, for the chat list.
        let preview: String
        /// How full its context window is.
        let usedTokens: Int
    }

    static let codex = "codex", claude = "claudeAgent" // provider identity: T3's instance IDs
    static let codexModel = "gpt-6.1-sol", claudeModel = "claude-opus-5-5" // provider identity
    static let weather = (id: "demo-weather", name: "Weather", folder: "/Users/demo/Code/Weather")
    static let website = (id: "demo-website", name: "Website", folder: "/Users/demo/Code/Website")
    static let signOut = Thread(id: "demo-sign-out", project: weather.id, title: "Fix sign-out after wake", provider: codex,
                                model: codexModel, isPinned: true, minutesAgo: 4, preview: "Added testConcurrentRefreshesShareOneRequest. 42 tests passed.",
                                usedTokens: 61_800)
    static let release = Thread(id: "demo-release", project: weather.id, title: "Push the beta branch", provider: codex,
                                model: codexModel, isPinned: false, minutesAgo: 9, preview: "Committed the fix on fix/token-refresh.",
                                usedTokens: 23_900)
    static let darkMode = Thread(id: "demo-dark-mode", project: website.id, title: "Add a dark mode toggle", provider: claude,
                                 model: claudeModel, isPinned: false, minutesAgo: 2, preview: "The dark colors are in place and follow the system setting.",
                                 usedTokens: 92_400)
    /// A goal thread: Codex keeps working toward the goal, with two agent tasks.
    static let speed = Thread(id: "demo-speed", project: weather.id, title: "Open the forecast in under a second", provider: codex,
                              model: codexModel, isPinned: false, minutesAgo: 1, preview: "Cold start is 2.4 s today. I'll keep working toward the goal.",
                              usedTokens: 148_300)
    static let threads = [signOut, speed, release, darkMode]
    static func thread(_ id: String) -> Thread? { threads.first { $0.id == id } }

    static let pushApproval = "demo-push-approval", toggleQuestion = "demo-toggle-question"
    /// The goal thread's agent tasks, each with a thread of its own.
    static let scout = (id: "demo-speed-scout", name: "Scout", prompt: "Profile the forecast request and say where the time goes.")
    static let builder = (id: "demo-speed-builder", name: "Builder", prompt: "Cache the last forecast so the screen can show it at once.")
    static let goalObjective = "Open the forecast screen in under one second on a cold start."

    static func iso(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }

    // MARK: The chat list

    private static func selection(_ thread: Thread) -> T3ModelSelection {
        T3ModelSelection(instanceId: .string(thread.provider), model: .string(thread.model))
    }

    static func shell(started: Date) -> T3ShellSnapshot {
        func time(_ minutesAgo: Int) -> String { iso(started.addingTimeInterval(Double(-minutesAgo * 60))) }
        func project(_ value: (id: String, name: String, folder: String)) -> T3ProjectShell {
            T3ProjectShell(createdAt: time(24 * 60), id: value.id, scripts: [], title: value.name, updatedAt: time(60), workspaceRoot: value.folder)
        }
        func row(_ thread: Thread, id: String? = nil, title: String? = nil, parent: String? = nil) -> T3ThreadShell {
            let at = time(thread.minutesAgo)
            return T3ThreadShell(
                activeProviderThreadId: (id ?? thread.id) + "-provider", blockedOnThreadWait: false,
                branch: thread.project == website.id ? "dark-mode" : "fix/token-refresh", createdAt: time(thread.minutesAgo + 30),
                createdBy: .user, creationSource: .mobile, hasActionableProposedPlan: false, id: id ?? thread.id,
                interactionMode: .default, itemCount: 8, lastVisitedAt: at, latestRunBackgroundWake: false,
                latestRunCompletedAt: at, latestRunId: nil, latestRunRequestedAt: at, latestRunStartedAt: at,
                latestRunStopRequested: false, latestUserAuthoredMessageAt: at, latestUserMessageAt: at,
                latestVisibleMessage: T3LatestVisibleMessageSummary(id: (id ?? thread.id) + "-latest", role: .assistant,
                                                                    text: thread.preview, updatedAt: at),
                lineage: T3AppThreadLineage(parentThreadId: parent, relationshipToParent: parent == nil ? nil : .subagent,
                                            rootThreadId: parent ?? thread.id),
                modelSelection: selection(thread), pendingBackgroundTasks: [], pendingGuestMessageCount: 0,
                pinnedAt: thread.isPinned ? at : nil, projectId: thread.project, providerInstanceHistory: [thread.provider],
                providerInstanceId: thread.provider, pullRequests: [], runtimeMode: .approvalRequired, status: .completed,
                title: title ?? thread.title, updatedAt: at, visibleItemCount: 8)
        }
        func working(_ row: inout T3ThreadShell, run: String, status: T3ShellThreadStatus, activity: T3ThreadShellActivityRunStatus) {
            row.status = status
            row.activeRunId = run; row.latestRunId = run
            row.activityRunStatus = activity; row.activityRunStartedAt = row.latestRunStartedAt
            row.latestRunCompletedAt = nil
        }
        var speedRow = row(speed)
        working(&speedRow, run: "demo-speed-turn-2", status: .running, activity: .running)
        speedRow.goal = T3ProviderGoal(objective: goalObjective, status: .active, timeUsedSeconds: 22 * 60, tokenBudget: 400_000, tokensUsed: 126_400)
        var releaseRow = row(release)
        working(&releaseRow, run: "demo-release-turn-2", status: .waiting, activity: .waiting)
        releaseRow.pendingRuntimeRequest = T3PendingRuntimeRequestSummary(blocking: true, createdAt: time(release.minutesAgo), id: pushApproval, kind: .command)
        var darkRow = row(darkMode)
        working(&darkRow, run: "demo-dark-turn-2", status: .waiting, activity: .waiting)
        darkRow.pendingRuntimeRequest = T3PendingRuntimeRequestSummary(blocking: true, createdAt: time(darkMode.minutesAgo), id: toggleQuestion, kind: .userInput)
        // Unread when the demo opens.
        darkRow.lastVisitedAt = time(darkMode.minutesAgo + 6)
        var scoutRow = row(speed, id: scout.id, title: scout.name, parent: speed.id)
        working(&scoutRow, run: scout.id + "-turn", status: .running, activity: .running)
        let builderRow = row(speed, id: builder.id, title: builder.name, parent: speed.id)
        return T3ShellSnapshot(archivedThreads: [], projects: [project(weather), project(website)], schemaVersion: 2, snapshotSequence: 1,
                               threads: [row(signOut), speedRow, releaseRow, darkRow, scoutRow, builderRow])
    }

    // MARK: Agents

    /// The first `subscribeServerConfig` item: Codex and Claude, signed in,
    /// with two models each and their plan limits.
    static func serverConfig(started: Date) -> Data {
        func effort(_ id: String, _ levels: [String], current: String) -> T3ProviderOptionDescriptor {
            .select(T3SelectProviderOptionDescriptor(currentValue: current, id: id, label: "Reasoning", options: levels.map {
                T3ProviderOptionChoice(id: $0, label: $0 == "xhigh" ? "Extra high" : $0.prefix(1).uppercased() + $0.dropFirst())
            }, type: "select"))
        }
        func model(_ slug: String, _ name: String, isDefault: Bool = false, _ option: T3ProviderOptionDescriptor) -> T3ServerProviderModel {
            T3ServerProviderModel(capabilities: T3ModelCapabilities(optionDescriptors: [option]), isCustom: false,
                                  isDefault: isDefault ? true : nil, name: name, slug: slug)
        }
        func window(_ id: String, _ kind: T3ServerProviderUsageWindowKind, _ label: String, used: Double, minutes: Int, resets: TimeInterval) -> T3ServerProviderUsageWindow {
            T3ServerProviderUsageWindow(id: id, kind: kind, label: label, resetsAt: iso(started.addingTimeInterval(resets)),
                                        usedPercent: .double(used), windowDurationMins: minutes)
        }
        func provider(_ instance: String, account: String, version: String, models: [T3ServerProviderModel]) -> T3ServerProvider {
            T3ServerProvider(auth: T3ServerProviderAuth(email: account, status: .authenticated), checkedAt: iso(started), driver: instance,
                             enabled: true, installed: true, instanceId: instance, models: models, status: .ready,
                             usageLimits: T3ServerProviderUsageLimits(checkedAt: iso(started), windows: [
                                window("primary", .session, "5 hours", used: 18, minutes: 300, resets: 3 * 60 * 60),
                                window("secondary", .weekly, "Week", used: 41, minutes: 7 * 24 * 60, resets: 4 * 24 * 60 * 60)]),
                             version: version)
        }
        let providers = [
            provider(codex, account: "demo@example.com", version: "0.163.0", models: [
                model(codexModel, "GPT-6.1 Sol", isDefault: true, effort("reasoningEffort", ["low", "medium", "high", "xhigh"], current: "medium")),
                model("gpt-6.1-mini", "GPT-6.1 Mini", effort("reasoningEffort", ["low", "medium", "high"], current: "medium"))]),
            provider(claude, account: "demo@example.com", version: "2.4.1", models: [
                model(claudeModel, "Claude Opus 5.5", isDefault: true, effort("effort", ["low", "medium", "high"], current: "high")),
                model("claude-sonnet-5-5", "Claude Sonnet 5.5", effort("effort", ["low", "medium", "high"], current: "medium"))]),
        ]
        let list = (try? JSONEncoder().encode(providers)).flatMap { try? JSONSerialization.jsonObject(with: $0) } ?? [Any]()
        let event: [String: Any] = ["version": 1, "type": "snapshot", "config": ["providers": list]]
        return (try? JSONSerialization.data(withJSONObject: event)) ?? Data("{}".utf8)
    }

    // MARK: Requests

    /// How the agent continues once a request is answered on the phone.
    static func continuation(request: String, decision: T3ProviderApprovalDecision?, answers: [String: T3JSON]?) -> DemoMode.Script {
        if request == toggleQuestion {
            var place = "header"
            if case .string(let chosen)? = answers?["placement"], !chosen.isEmpty { place = chosen }
            if case .array(let chosen)? = answers?["placement"], case .string(let first)? = chosen.first { place = first }
            return DemoMode.Script(command: "npm run build", parts: [
                "Thanks. The toggle goes in the ", "\(place.lowercased()), ", "and it remembers the choice between visits. ",
                "The build passes.\n\n", "This is a demo reply: on your computer, Claude would make the change now.",
            ])
        }
        return decision == .decline
            ? DemoMode.Script(command: nil, parts: ["OK, I won't push. ", "The branch stays on your computer. ", "This is a demo reply."])
            : DemoMode.Script(command: "git push -u origin fix/token-refresh", parts: [
                "Pushed `fix/token-refresh`. ", "The beta build starts from this branch.\n\n",
                "This is a demo reply: nothing was pushed anywhere."])
    }

    /// `item` as Stop leaves it, or nil when it had already ended.
    static func interrupted(_ item: T3TurnItem, at: String) -> T3TurnItem? {
        switch item {
        case .reasoning(var value) where value.completedAt == nil:
            value.status = .interrupted; value.streaming = false; value.completedAt = at; value.updatedAt = at
            return .reasoning(value)
        case .commandExecution(var value) where value.completedAt == nil:
            value.status = .interrupted; value.completedAt = at; value.updatedAt = at
            return .commandExecution(value)
        case .assistantMessage(var value) where value.completedAt == nil:
            value.status = .interrupted; value.streaming = false; value.completedAt = at; value.updatedAt = at
            return .assistantMessage(value)
        case .approvalRequest(var value) where value.completedAt == nil:
            value.status = .cancelled; value.completedAt = at; value.updatedAt = at
            return .approvalRequest(value)
        case .userInputRequest(var value) where value.completedAt == nil:
            value.status = .cancelled; value.completedAt = at; value.updatedAt = at
            return .userInputRequest(value)
        default:
            return nil
        }
    }

    // MARK: Automations

    /// Two scheduled tasks: a daily test run in a chat (it ran this morning) and a paused weekly check.
    static func initialTasks() -> [T3ScheduledTasks.Task] {
        let morning = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date()) ?? Date()
        let lastRun = morning > Date() ? morning.addingTimeInterval(-24 * 60 * 60) : morning
        return [
            T3ScheduledTasks.Task(
                id: "demo-automation-tests", title: "Morning test run",
                prompt: "Run the full test suite and tell me about anything that fails.", enabled: true,
                schedule: .fixedTime(timeOfDay: "09:00", weekdays: []), projectId: signOut.project, threadId: signOut.id,
                threadMode: "continue", modelSelection: selection(signOut), runtimeMode: .approvalRequired, creationSource: .mobile,
                createdAt: iso(lastRun.addingTimeInterval(-7 * 24 * 60 * 60)), updatedAt: iso(lastRun),
                nextRunAt: iso(lastRun.addingTimeInterval(24 * 60 * 60)), lastRunAt: iso(lastRun), lastRunStatus: "succeeded", runCount: 7),
            T3ScheduledTasks.Task(
                id: "demo-automation-packages", title: "Weekly package check",
                prompt: "Check for outdated npm packages and list the updates that are safe to take.", enabled: false,
                schedule: .fixedTime(timeOfDay: "08:30", weekdays: [1]), projectId: darkMode.project, threadId: darkMode.id,
                threadMode: "continue", modelSelection: selection(darkMode), runtimeMode: .approvalRequired, creationSource: .mobile,
                createdAt: iso(lastRun.addingTimeInterval(-7 * 24 * 60 * 60)), updatedAt: iso(lastRun)),
        ]
    }

    // MARK: The sign-out screenshot

    static let screenshotID = "demo-sign-in-screenshot"
    /// An iPhone screen showing the sign-out bug, drawn once per launch.
    static let screenshot: Data = UIGraphicsImageRenderer(size: CGSize(width: 300, height: 520), format: {
        let format = UIGraphicsImageRendererFormat(); format.scale = 2; return format
    }()).pngData { context in
        let bounds = CGRect(x: 0, y: 0, width: 300, height: 520)
        UIColor(red: 0.09, green: 0.32, blue: 0.62, alpha: 1).setFill(); context.fill(bounds)
        UIColor.white.withAlphaComponent(0.15).setFill()
        UIBezierPath(roundedRect: CGRect(x: 24, y: 150, width: 252, height: 200), cornerRadius: 18).fill()
        let title: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 22, weight: .semibold), .foregroundColor: UIColor.white]
        let body: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 15), .foregroundColor: UIColor.white.withAlphaComponent(0.9)]
        ("Weather" as NSString).draw(at: CGPoint(x: 24, y: 60), withAttributes: title)
        ("Session expired" as NSString).draw(at: CGPoint(x: 44, y: 176), withAttributes: title)
        ("You were signed out.\nSign in again to see\nyour forecast." as NSString)
            .draw(in: CGRect(x: 44, y: 216, width: 220, height: 80), withAttributes: body)
        UIColor.white.setFill()
        UIBezierPath(roundedRect: CGRect(x: 44, y: 300, width: 212, height: 34), cornerRadius: 17).fill()
        ("Sign in" as NSString).draw(at: CGPoint(x: 122, y: 307), withAttributes: [.font: UIFont.systemFont(ofSize: 16, weight: .semibold),
                                                                                  .foregroundColor: UIColor(red: 0.09, green: 0.32, blue: 0.62, alpha: 1)])
    }

    // MARK: Conversations

    /// One thread's history under construction: runs, the owner's messages and
    /// the items between them, in order.
    private struct Draft {
        let id: String
        let provider: String
        let model: T3ModelSelection
        let started: Date
        var runs: [T3Run] = [], messages: [T3ConversationMessage] = [], items: [T3TurnItem] = []
        var checkpoints: [T3Checkpoint] = [], requests: [T3RuntimeRequest] = [], subagents: [T3Subagent] = []
        private var run = "", ordinal = 0, position = 0

        init(id: String, provider: String, model: T3ModelSelection, started: Date) {
            self.id = id; self.provider = provider; self.model = model; self.started = started
        }

        /// Seconds after the demo's start (negative: before it) as T3's time.
        func time(_ minutesAgo: Int, plus seconds: Int = 0) -> String {
            DemoContent.iso(started.addingTimeInterval(Double(seconds - minutesAgo * 60)))
        }
        private mutating func next() -> Int { position += 1; return ordinal * 100 + position }

        /// The owner's message and the run it started. `done` nil: still going.
        mutating func turn(_ run: String, message: String, _ text: String, at: String, done: String?, status: T3RunStatus = .completed,
                           attachments: [T3ChatAttachment] = []) {
            self.run = run; ordinal += 1; position = 0
            runs.append(T3Run(completedAt: done, id: run, modelSelection: model, ordinal: ordinal, providerInstanceId: provider,
                              providerThreadId: id + "-provider", requestedAt: at, startedAt: at, status: status, threadId: id,
                              userMessageId: message))
            messages.append(T3ConversationMessage(attachments: attachments, createdAt: at, createdBy: .user, creationSource: .mobile,
                                                  id: message, role: .user, runId: run, streaming: false, text: text, threadId: id,
                                                  updatedAt: at))
            items.append(.userMessage(T3TurnItemUserMessage(
                attachments: attachments, completedAt: at, createdBy: .user, creationSource: .mobile, id: "item:" + message,
                inputIntent: .turnStart, messageId: message, ordinal: ordinal * 100, runId: run, startedAt: at, status: .completed,
                text: text, threadId: id, type: "user_message", updatedAt: at)))
        }
        mutating func command(_ item: String, _ input: String, at: String, output: String? = nil) {
            items.append(.commandExecution(T3TurnItemCommandExecution(
                completedAt: at, exitCode: 0, id: item, input: input, ordinal: next(), output: output, runId: run, startedAt: at,
                status: .completed, threadId: id, type: "command_execution", updatedAt: at)))
        }
        mutating func reply(_ item: String, _ text: String, at: String) {
            items.append(.assistantMessage(T3TurnItemAssistantMessage(
                completedAt: at, id: item, messageId: "message:" + item, ordinal: next(), runId: run, startedAt: at,
                status: .completed, streaming: false, text: text, threadId: id, type: "assistant_message", updatedAt: at)))
        }
        /// A thinking summary. A finished one reads "Thought for Ns"; a running
        /// one (`done` nil) counts up live.
        mutating func thinking(_ item: String, _ text: String, at: String, done: String?) {
            items.append(.reasoning(T3TurnItemReasoning(
                completedAt: done, id: item, ordinal: next(), runId: run, startedAt: at, status: done == nil ? .running : .completed,
                streaming: done == nil, text: text, threadId: id, type: "reasoning", updatedAt: done ?? at)))
        }
        mutating func search(_ item: String, _ query: String, results: Int, at: String) {
            items.append(.webSearch(T3TurnItemWebSearch(
                completedAt: at, id: item, ordinal: next(), patterns: [query],
                results: (1...results).map { T3WebSearchResult(title: "Result \($0)") }, runId: run, startedAt: at, status: .completed,
                threadId: id, type: "web_search", updatedAt: at)))
        }
        /// One file's edit, with its hunk.
        mutating func edit(_ item: String, _ path: String, _ hunk: String, at: String) {
            let lines = hunk.split(separator: "\n")
            items.append(.fileChange(T3TurnItemFileChange(
                additions: lines.filter { $0.hasPrefix("+") }.count, completedAt: at, deletions: lines.filter { $0.hasPrefix("-") }.count,
                diffStr: hunk, fileName: path, id: item, ordinal: next(), runId: run, startedAt: at, status: .completed, threadId: id,
                type: "file_change", updatedAt: at)))
        }
        mutating func checklist(_ item: String, _ steps: [(String, T3PlanStepStatus)], at: String) {
            items.append(.todoList(T3TurnItemTodoList(
                completedAt: at, id: item, ordinal: next(), planId: item + "-plan", runId: run, startedAt: at, status: .completed,
                steps: steps.enumerated().map { T3PlanStep(id: "\(item)-\($0.offset)", status: $0.element.1, text: $0.element.0) },
                threadId: id, type: "todo_list", updatedAt: at)))
        }
        /// An agent task the run started, with its own thread.
        mutating func task(_ item: String, _ task: (id: String, name: String, prompt: String), at: String, done: String?,
                           progress: String? = nil, result: String? = nil) {
            let status: T3TurnItemStatus = done == nil ? .running : .completed
            items.append(.subagent(T3TurnItemSubagent(
                childThreadId: task.id, completedAt: done, driver: provider, id: item, ordinal: next(), origin: .appOwned,
                progress: progress, prompt: task.prompt, providerInstanceId: provider, result: result, runId: run, startedAt: at,
                status: status, subagentId: task.id + "-task", threadId: id, title: task.name, type: "subagent", updatedAt: done ?? at)))
            subagents.append(T3Subagent(
                childThreadId: task.id, completedAt: done, createdBy: .agent, driver: provider, id: task.id + "-task", origin: .appOwned,
                parentNodeId: "node:" + run, progress: progress, prompt: task.prompt, providerInstanceId: provider, result: result,
                runId: run, startedAt: at, status: status, threadId: id, title: task.name,
                updatedAt: done ?? at))
        }
        /// The run finished with these files changed: T3's restore point, which
        /// names the reply's edited files and lets a diff be asked for.
        mutating func checkpoint(at: String) {
            let files = items.compactMap { item -> T3CheckpointFileSummary? in
                guard case .fileChange(let change) = item, change.runId == run else { return nil }
                return T3CheckpointFileSummary(additions: change.additions ?? 0, deletions: change.deletions ?? 0,
                                               kind: change.diffStr?.hasPrefix("@@ -0,0") == true ? "added" : "modified", path: change.fileName)
            }
            let checkpoint = "checkpoint:\(id):\(ordinal)", scope = "scope:" + id
            checkpoints.append(T3Checkpoint(appRunOrdinal: ordinal, capturedAt: at, files: files, id: checkpoint, nodeId: "node:" + run,
                                            ordinalWithinScope: ordinal, ref: "refs/demo/\(id)/\(ordinal)", runId: run, scopeId: scope,
                                            status: .ready, threadId: id))
            guard !files.isEmpty else { return }
            items.append(.checkpoint(T3TurnItemCheckpoint(
                checkpointId: checkpoint, completedAt: at, files: files, id: "item:" + checkpoint, ordinal: next(), runId: run,
                scopeId: scope, startedAt: at, status: .completed, threadId: id, type: "checkpoint", updatedAt: at)))
        }
        /// The run waits on the owner: an approval, or a question.
        mutating func ask(_ request: String, at: String, _ item: (Int, String) -> T3TurnItem, kind: T3PendingRuntimeRequestSummaryKind) {
            items.append(item(next(), run))
            requests.append(T3RuntimeRequest(createdAt: at, id: request, kind: kind, nodeId: "node:" + request,
                                             responseCapability: .live(.init(providerSessionId: "session:demo", type: "live")),
                                             status: .pending))
        }

        func projection(_ row: T3ThreadShell, usedTokens: Int?) -> T3ThreadProjection {
            let app = T3AppThread(activeProviderThreadId: id + "-provider", branch: row.branch, createdAt: row.createdAt, createdBy: .user,
                                  creationSource: .mobile, id: id, interactionMode: row.interactionMode, lastVisitedAt: row.lastVisitedAt,
                                  lineage: row.lineage, modelSelection: row.modelSelection, pinnedAt: row.pinnedAt, projectId: row.projectId,
                                  providerInstanceId: provider, runtimeMode: row.runtimeMode, title: row.title, updatedAt: row.updatedAt)
            let visible = items.enumerated().map { position, item in
                T3ThreadProjectionVisibleTurnItemsItem(item: item, position: position, sourceItemId: item.key?.id ?? "",
                                                       sourceThreadId: id, visibility: .local)
            }
            // The context ring: what the provider last reported for this thread.
            let window = provider == DemoContent.claude ? 200_000 : 258_400
            let providerThread = T3ProviderThread(
                appThreadId: id, contextUsage: usedTokens.map { T3ThreadTokenUsageSnapshot(maxTokens: window, usedTokens: $0) },
                createdAt: row.createdAt, driver: provider, goal: row.goal, handoffIds: [], id: id + "-provider",
                providerInstanceId: provider, status: row.activeRunId == nil ? .idle : .active, updatedAt: row.updatedAt)
            let first = T3Checkpoint(capturedAt: row.createdAt, files: [], id: "checkpoint:\(id):0", nodeId: "node:\(id):0",
                                     ordinalWithinScope: 0, ref: "refs/demo/\(id)/0", scopeId: "scope:" + id, status: .ready, threadId: id)
            return T3ThreadProjection(attempts: [], checkpointScopes: [], checkpoints: [first] + checkpoints, contextHandoffs: [],
                                      contextTransfers: [], messages: messages, nodes: [], plans: [], providerSessions: [],
                                      providerThreads: [providerThread], providerTurns: [], runs: runs, runtimeRequests: requests,
                                      subagents: subagents, thread: app, turnItems: items, updatedAt: row.updatedAt, visibleTurnItems: visible)
        }
    }

    /// The thread as it stood when the demo opened; nil for a thread the demo does not have.
    static func projection(_ row: T3ThreadShell, started: Date) -> T3ThreadProjection? {
        var draft = Draft(id: row.id, provider: row.providerInstanceId, model: row.modelSelection, started: started)
        let t = draft.time
        switch row.id {
        case signOut.id:
            let ago = signOut.minutesAgo + 20
            draft.turn("demo-sign-out-turn-1", message: "demo-sign-out-1",
                       "Users get signed out at random after the app wakes up. This is what they see. Can you find out why?",
                       at: t(ago, 0), done: t(ago, 120), attachments: [.image(T3ChatImageAttachment(
                        id: screenshotID, mimeType: "image/png", name: "Signed out.png", sizeBytes: screenshot.count, type: "image"))])
            draft.thinking("demo-sign-out-t1", "**Tracing the sign-out**\n\nThe screenshot shows a session that expired right after the app woke. If two requests refresh the token at once, the second one uses a token the first already replaced. I'll check how `TokenRefresher` handles callers that arrive together.",
                           at: t(ago, 5), done: t(ago, 14))
            draft.search("demo-sign-out-s1", "OAuth refresh token rotation concurrent requests", results: 6, at: t(ago, 15))
            draft.command("demo-sign-out-c1", "rg -n \"refresh\" Sources/Networking", at: t(ago, 20),
                          output: "Sources/Networking/TokenRefresher.swift:21:    func validToken() async throws -> Token {\nSources/Networking/APIClient.swift:44:        let token = try await session.refreshIfNeeded()")
            draft.command("demo-sign-out-c2", "git log -5 --oneline -- Sources/Networking", at: t(ago, 40))
            draft.edit("demo-sign-out-edit-1a", "Sources/Networking/TokenRefresher.swift", "@@ -18,9 +18,17 @@ actor TokenRefresher {\n     private let session: AuthSession\n+    private var refreshTask: Task<Token, Error>?\n \n     func validToken() async throws -> Token {\n-        if session.token.isExpired {\n-            return try await session.refresh()\n-        }\n-        return session.token\n+        guard session.token.isExpired else { return session.token }\n+        if let running = refreshTask {\n+            return try await running.value\n+        }\n+        let task = Task { try await session.refresh() }\n+        refreshTask = task\n+        defer { refreshTask = nil }\n+        return try await task.value\n     }", at: t(ago, 90))
            draft.edit("demo-sign-out-edit-1b", "Sources/Networking/APIClient.swift", "@@ -41,7 +41,7 @@ final class APIClient {\n     func send<T: Decodable>(_ request: Request<T>) async throws -> T {\n-        let token = try await session.refreshIfNeeded()\n+        let token = try await refresher.validToken()\n         var urlRequest = request.urlRequest", at: t(ago, 92))
            draft.reply("demo-sign-out-r1", "Found it. When the app wakes up, two requests can both see an expired token and refresh it at the same time. The second refresh uses a token the first one already replaced, so the server signs the user out.\n\nThe fix lets one refresh run at a time; every other request waits for its result:\n\n```swift\nif let running = refreshTask {\n  return try await running.value\n}\nlet task = Task { try await session.refresh() }\nrefreshTask = task\ndefer { refreshTask = nil }\nreturn try await task.value\n```\n\n**Changed:** `TokenRefresher.swift` and `APIClient.swift`.", at: t(ago, 120))
            draft.checkpoint(at: t(ago, 120))
            draft.turn("demo-sign-out-turn-2", message: "demo-sign-out-2", "Nice. Add a test for it and make sure the suite passes.",
                       at: t(ago, 600), done: t(ago, 720))
            draft.thinking("demo-sign-out-t2", "**Planning the test**\n\nTen requests with an expired token, started together, should cause exactly one refresh.",
                           at: t(ago, 605), done: t(ago, 609))
            draft.edit("demo-sign-out-edit-2", "Tests/NetworkingTests/TokenRefresherTests.swift", "@@ -0,0 +1,14 @@\n+import XCTest\n+@testable import Networking\n+\n+final class TokenRefresherTests: XCTestCase {\n+    func testConcurrentRefreshesShareOneRequest() async throws {\n+        let server = MockAuthServer(token: .expired)\n+        let refresher = TokenRefresher(session: server.session)\n+        try await withThrowingTaskGroup(of: Token.self) { group in\n+            for _ in 0..<10 { group.addTask { try await refresher.validToken() } }\n+            for try await token in group { XCTAssertFalse(token.isExpired) }\n+        }\n+        XCTAssertEqual(server.refreshCount, 1)\n+    }\n+}", at: t(ago, 660))
            draft.command("demo-sign-out-c3", "swift test", at: t(ago, 700), output: "Executed 42 tests, with 0 failures (0 unexpected) in 3.8 seconds")
            draft.reply("demo-sign-out-r2", "Added `testConcurrentRefreshesShareOneRequest`, which starts ten requests with an expired token and checks the server sees a single refresh.\n\n- **42 tests passed** in 3.8 s\n- No other test changed\n\nReady for review on `fix/token-refresh`.\n\n[Swift book: actors](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/concurrency/) explains why a shared task is needed: an actor can take a second call while the first is waiting.", at: t(ago, 720))
            draft.checkpoint(at: t(ago, 720))
            return draft.projection(row, usedTokens: signOut.usedTokens)
        case release.id:
            let ago = release.minutesAgo
            draft.turn("demo-release-turn-1", message: "demo-release-1", "Get the token fix ready for the beta.", at: t(ago + 3, 0), done: t(ago + 3, 30))
            draft.command("demo-release-c1", "git switch -c fix/token-refresh", at: t(ago + 3, 10))
            draft.command("demo-release-c2", "git commit -am \"Share one token refresh between requests\"", at: t(ago + 3, 20),
                          output: "[fix/token-refresh 4f2a9c1] Share one token refresh between requests\n 3 files changed, 31 insertions(+), 5 deletions(-)")
            draft.reply("demo-release-r1", "Committed the fix on `fix/token-refresh`. Say the word and I'll push it so the beta build can start.", at: t(ago + 3, 30))
            draft.checkpoint(at: t(ago + 3, 30))
            draft.turn("demo-release-turn-2", message: "demo-release-2", "Looks good. Push it.", at: t(ago, 0), done: nil, status: .waiting)
            draft.command("demo-release-c3", "git status --short --branch", at: t(ago, 5), output: "## fix/token-refresh")
            let id = draft.id, at = t(ago, 8)
            draft.ask(pushApproval, at: at, { ordinal, run in
                .approvalRequest(T3TurnItemApprovalRequest(
                    id: "item:" + pushApproval, options: [T3ProviderApprovalOption(decision: .decline, label: "Decline"),
                                                         T3ProviderApprovalOption(decision: .accept, label: "Approve")],
                    ordinal: ordinal, prompt: "git push -u origin fix/token-refresh", reason: "Push the branch so the beta build can start.",
                    requestId: pushApproval, requestKind: .command, runId: run, startedAt: at, status: .waiting, threadId: id,
                    type: "approval_request", updatedAt: at))
            }, kind: .command)
            return draft.projection(row, usedTokens: release.usedTokens)
        case speed.id:
            let ago = speed.minutesAgo + 24
            draft.turn("demo-speed-turn-1", message: "demo-speed-1",
                       "Set a goal: open the forecast screen in under one second on a cold start. Use agent tasks for the research and the caching.",
                       at: t(ago, 0), done: t(ago, 960))
            draft.thinking("demo-speed-t1", "**Splitting the work**\n\nFirst measure where the time goes, then cache the last forecast so the screen can show it at once.",
                           at: t(ago, 4), done: t(ago, 10))
            draft.command("demo-speed-c1", "xcrun xctrace record --template 'App Launch' --launch Weather.app", at: t(ago, 30),
                          output: "Cold start: 2.4 s\nFirst forecast on screen: 1.7 s after launch")
            draft.task("demo-speed-a1", scout, at: t(ago, 60), done: nil, progress: "Profiling the forecast request")
            draft.task("demo-speed-a2", builder, at: t(ago, 62), done: t(ago, 880),
                       result: "ForecastStore keeps the last forecast on disk and shows it while a fresh one loads. 12 tests pass.")
            draft.edit("demo-speed-edit", "Sources/Forecast/ForecastStore.swift", "@@ -12,6 +12,12 @@ final class ForecastStore {\n     func load() async throws -> Forecast {\n+        if let cached = try? cache.read(), !cached.isStale {\n+            Task { try? await refresh() }\n+            return cached\n+        }\n         let forecast = try await api.forecast(for: location)\n+        try? cache.write(forecast)\n         return forecast\n     }", at: t(ago, 900))
            draft.reply("demo-speed-r1", "Cold start is **2.4 s** today; the forecast request alone takes 1.7 s.\n\n- **Builder** cached the last forecast, so the screen shows it at once and refreshes behind it.\n- **Scout** is still profiling the forecast request.\n\nI'll keep working toward the goal.", at: t(ago, 960))
            draft.checkpoint(at: t(ago, 960))
            draft.turn("demo-speed-turn-2", message: "demo-speed-2", "Good. Keep going until it's under a second.", at: t(ago, 1200), done: nil, status: .running)
            draft.command("demo-speed-c2", "xcrun xctrace record --template 'App Launch' --launch Weather.app", at: t(ago, 1210),
                          output: "Cold start: 1.3 s\nFirst forecast on screen: 0.4 s after launch")
            draft.thinking("demo-speed-t2", "**Finding the last 300 ms**\n\nThe cached forecast shows at 0.4 s now. What is left is the app's own startup: fonts and the map view load before the first screen.",
                           at: t(ago, 1220), done: nil)
            return draft.projection(row, usedTokens: speed.usedTokens)
        case scout.id:
            let ago = speed.minutesAgo + 23
            draft.turn(scout.id + "-turn", message: scout.id + "-brief", scout.prompt, at: t(ago, 0), done: nil, status: .running)
            draft.command("demo-scout-c1", "rg -n \"forecast(for:\" Sources", at: t(ago, 10),
                          output: "Sources/Forecast/ForecastAPI.swift:31:    func forecast(for location: Location) async throws -> Forecast")
            draft.reply("demo-scout-r1", "The forecast request waits for a fresh location fix first. Starting with the last known location saves about 600 ms.", at: t(ago, 400))
            return draft.projection(row, usedTokens: nil)
        case builder.id:
            let ago = speed.minutesAgo + 23
            draft.turn(builder.id + "-turn", message: builder.id + "-brief", builder.prompt, at: t(ago, 2), done: t(ago, 820))
            draft.command("demo-builder-c1", "swift test --filter ForecastStoreTests", at: t(ago, 700),
                          output: "Executed 12 tests, with 0 failures (0 unexpected) in 0.9 seconds")
            draft.reply("demo-builder-r1", "`ForecastStore` now keeps the last forecast on disk and shows it while a fresh one loads. 12 tests pass.", at: t(ago, 820))
            return draft.projection(row, usedTokens: nil)
        case darkMode.id:
            let ago = darkMode.minutesAgo
            draft.turn("demo-dark-turn-1", message: "demo-dark-1", "Add a dark mode toggle to the website.", at: t(ago + 6, 0), done: t(ago + 6, 60))
            draft.checklist("demo-dark-tasks", [("Add dark color tokens", .completed), ("Build the toggle", .running),
                                                ("Remember the choice", .pending), ("Run the tests", .pending)], at: t(ago + 6, 10))
            draft.command("demo-dark-c1", "rg -n \"--background\" src", at: t(ago + 6, 20), output: "src/styles/colors.css:2:  --background: #ffffff;")
            draft.edit("demo-dark-edit", "src/styles/colors.css", "@@ -1,6 +1,14 @@\n :root {\n   --background: #ffffff;\n   --text: #1d1d1f;\n }\n+\n+@media (prefers-color-scheme: dark) {\n+  :root {\n+    --background: #111114;\n+    --text: #f5f5f7;\n+  }\n+}", at: t(ago + 6, 40))
            draft.reply("demo-dark-r1", "The dark colors are in place and follow the system setting. Next is the toggle itself, so visitors can choose.", at: t(ago + 6, 60))
            draft.checkpoint(at: t(ago + 6, 60))
            draft.turn("demo-dark-turn-2", message: "demo-dark-2", "Go ahead with the toggle.", at: t(ago, 0), done: nil, status: .waiting)
            draft.command("demo-dark-c2", "ls src/components", at: t(ago, 5), output: "Footer.tsx\nHeader.tsx\nSettings.tsx")
            let id = draft.id, at = t(ago, 8)
            draft.ask(toggleQuestion, at: at, { ordinal, run in
                .userInputRequest(T3TurnItemUserInputRequest(
                    id: "item:" + toggleQuestion, ordinal: ordinal, questions: [
                        T3UserInputQuestion(header: "Placement", id: "placement", options: [
                            T3UserInputQuestionOptionsItem(description: "", label: "Header"),
                            T3UserInputQuestionOptionsItem(description: "", label: "Settings page"),
                        ], question: "Where should the dark mode toggle go?")],
                    requestId: toggleQuestion, runId: run, startedAt: at, status: .waiting, threadId: id,
                    type: "user_input_request", updatedAt: at))
            }, kind: .userInput)
            return draft.projection(row, usedTokens: darkMode.usedTokens)
        default:
            return nil
        }
    }

    /// The unified diff of what the chat's runs after `after` and through
    /// `through` changed, from their file edits.
    static func diff(_ projection: T3ThreadProjection, after: Int, through: Int) -> String {
        let runs = Set(projection.runs.filter { $0.ordinal > after && $0.ordinal <= through }.map(\.id))
        var order: [String] = [], hunks: [String: [String]] = [:]
        for case .fileChange(let change) in projection.turnItems where change.runId.map(runs.contains) == true {
            guard let hunk = change.diffStr else { continue }
            if hunks[change.fileName] == nil { order.append(change.fileName) }
            hunks[change.fileName, default: []].append(hunk)
        }
        return order.map { path in
            let added = hunks[path]?.first?.hasPrefix("@@ -0,0") == true
            return "diff --git a/\(path) b/\(path)\n" + (added ? "new file mode 100644\n--- /dev/null\n" : "--- a/\(path)\n")
                + "+++ b/\(path)\n" + (hunks[path] ?? []).joined(separator: "\n")
        }.joined(separator: "\n")
    }
}

/// The demo Projects' folders: a few files each, for Files. Read-only.
enum DemoWorkspace {
    struct File { let path: String; let text: String }

    /// The files of the demo Project whose folder is `folder`; nil for any other folder.
    static func files(folder: String) -> [File]? {
        switch folder {
        case DemoContent.weather.folder: weather
        case DemoContent.website.folder: website
        default: nil
        }
    }

    private static let weather: [File] = [
        File(path: "README.md", text: "# Weather\n\nA forecast app for iPhone and iPad.\n\nRun the tests with `swift test`.\n"),
        File(path: "Package.swift", text: "// swift-tools-version: 6.0\nimport PackageDescription\n\nlet package = Package(\n    name: \"Weather\",\n    targets: [\n        .target(name: \"Networking\"),\n        .target(name: \"Forecast\", dependencies: [\"Networking\"]),\n        .testTarget(name: \"NetworkingTests\", dependencies: [\"Networking\"]),\n    ]\n)\n"),
        File(path: "Sources/Networking/TokenRefresher.swift", text: "actor TokenRefresher {\n    private let session: AuthSession\n    private var refreshTask: Task<Token, Error>?\n\n    init(session: AuthSession) { self.session = session }\n\n    func validToken() async throws -> Token {\n        guard session.token.isExpired else { return session.token }\n        if let running = refreshTask {\n            return try await running.value\n        }\n        let task = Task { try await session.refresh() }\n        refreshTask = task\n        defer { refreshTask = nil }\n        return try await task.value\n    }\n}\n"),
        File(path: "Sources/Networking/APIClient.swift", text: "final class APIClient {\n    private let refresher: TokenRefresher\n\n    init(refresher: TokenRefresher) { self.refresher = refresher }\n\n    func send<T: Decodable>(_ request: Request<T>) async throws -> T {\n        let token = try await refresher.validToken()\n        var urlRequest = request.urlRequest\n        urlRequest.setValue(\"Bearer \\(token.value)\", forHTTPHeaderField: \"Authorization\")\n        let (data, _) = try await URLSession.shared.data(for: urlRequest)\n        return try JSONDecoder().decode(T.self, from: data)\n    }\n}\n"),
        File(path: "Sources/Forecast/ForecastStore.swift", text: "final class ForecastStore {\n    private let api: ForecastAPI\n    private let cache: ForecastCache\n    var location: Location\n\n    func load() async throws -> Forecast {\n        if let cached = try? cache.read(), !cached.isStale {\n            Task { try? await refresh() }\n            return cached\n        }\n        let forecast = try await api.forecast(for: location)\n        try? cache.write(forecast)\n        return forecast\n    }\n}\n"),
        File(path: "Tests/NetworkingTests/TokenRefresherTests.swift", text: "import XCTest\n@testable import Networking\n\nfinal class TokenRefresherTests: XCTestCase {\n    func testConcurrentRefreshesShareOneRequest() async throws {\n        let server = MockAuthServer(token: .expired)\n        let refresher = TokenRefresher(session: server.session)\n        try await withThrowingTaskGroup(of: Token.self) { group in\n            for _ in 0..<10 { group.addTask { try await refresher.validToken() } }\n            for try await token in group { XCTAssertFalse(token.isExpired) }\n        }\n        XCTAssertEqual(server.refreshCount, 1)\n    }\n}\n"),
    ]

    private static let website: [File] = [
        File(path: "README.md", text: "# Website\n\nThe marketing site. `npm run dev` starts it on port 3000.\n"),
        File(path: "package.json", text: "{\n  \"name\": \"website\",\n  \"private\": true,\n  \"scripts\": { \"dev\": \"next dev\", \"build\": \"next build\", \"test\": \"vitest run\" }\n}\n"),
        File(path: "src/styles/colors.css", text: ":root {\n  --background: #ffffff;\n  --text: #1d1d1f;\n}\n\n@media (prefers-color-scheme: dark) {\n  :root {\n    --background: #111114;\n    --text: #f5f5f7;\n  }\n}\n"),
        File(path: "src/components/Header.tsx", text: "export function Header() {\n  return (\n    <header className=\"header\">\n      <a href=\"/\">Home</a>\n    </header>\n  );\n}\n"),
        File(path: "src/components/Footer.tsx", text: "export function Footer() {\n  return <footer className=\"footer\">© 2026</footer>;\n}\n"),
        File(path: "src/components/Settings.tsx", text: "export function Settings() {\n  return <section className=\"settings\"><h1>Settings</h1></section>;\n}\n"),
    ]

    /// `directory`'s own files and folders, as T3's `ProjectEntry` rows.
    static func children(_ files: [File], of directory: String) -> [[String: Any]] {
        let prefix = directory.isEmpty ? "" : directory + "/"
        var names: [String: Bool] = [:]
        for file in files where file.path.hasPrefix(prefix) {
            let rest = file.path.dropFirst(prefix.count)
            if let slash = rest.firstIndex(of: "/") { names[String(rest[..<slash])] = true } else { names[String(rest)] = false }
        }
        return names.sorted { ($0.value ? 0 : 1, $0.key) < ($1.value ? 0 : 1, $1.key) }.map { name, isDirectory in
            entry(prefix + name, directory: isDirectory)
        }
    }

    /// Files and folders whose path contains `query`.
    static func search(_ files: [File], _ query: String, limit: Int) -> [[String: Any]] {
        let words = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !words.isEmpty else { return [] }
        var folders: Set<String> = []
        for file in files {
            var parts = file.path.split(separator: "/").dropLast()
            while !parts.isEmpty { folders.insert(parts.joined(separator: "/")); parts = parts.dropLast() }
        }
        let found = folders.sorted().filter { $0.lowercased().contains(words) }.map { entry($0, directory: true) }
            + files.filter { $0.path.lowercased().contains(words) }.map { entry($0.path, directory: false) }
        return Array(found.prefix(limit))
    }

    private static func entry(_ path: String, directory: Bool) -> [String: Any] {
        var entry: [String: Any] = ["path": path, "kind": directory ? "directory" : "file"]
        if let slash = path.lastIndex(of: "/") { entry["parentPath"] = String(path[..<slash]) }
        return entry
    }
}

/// Answers the demo computer's host routes inside the app: reachability.
/// Its chats and automations do not come this way (`DemoT3Server`). Any request
/// that is not for the demo computer fails as if offline, so a demo session
/// can never reach the network.
final class DemoURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url, url.scheme == "https", url.host == URL(string: DemoMode.origin)?.host else {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let method = request.httpMethod ?? "GET"
        let path = url.path
        DemoServer.shared.record(path)
        switch path {
        case "/api/v1/devices":
            return finish(json: [["id": DemoMode.deviceID, "revokedAt": NSNull()]])
        case "/api/v1/host/status":
            return finish(json: ["hostInstallationId": DemoMode.hostID, "hostName": DemoMode.computerName, "platform": "macos"])
        default: break
        }
        unavailable(method)
    }

    /// Anything else is a feature the demo does not have; the app treats it as
    /// one this computer does not offer.
    private func unavailable(_ method: String) {
        finish(status: method == "GET" ? 404 : 501, body: Data("Not available in the demo.".utf8), contentType: "text/plain")
    }

    private func finish(status: Int = 200, json value: Any) {
        let data = (try? JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes])) ?? Data("{}".utf8)
        finish(status: status, body: data)
    }

    private func finish(status: Int, body: Data = Data(), contentType: String = "application/json") {
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": contentType]) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
}

// MARK: Views

/// Marks the demo computer wherever its chats show, so it never passes for a real computer.
struct DemoBadge: View {
    var body: some View {
        Text("Demo")
            .font(.caption.weight(.semibold))
            .foregroundStyle(Color(uiColor: .systemOrange))
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Color(uiColor: .systemOrange).opacity(0.16), in: Capsule())
            .lineLimit(1).fixedSize()
            .accessibilityIdentifier("demo-badge")
    }
}

/// Above the demo's Chats: what the demo is, and the ways out of it.
struct DemoChatsNotice: View {
    let addComputer: () -> Void
    let leave: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("These chats are a demo. Replies are scripted, and nothing you send leaves this device.")
                .font(.footnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 16))
            layout {
                Button("Add your computer", action: addComputer)
                    .font(.footnote.weight(.semibold))
                    .accessibilityIdentifier("demo-add-computer")
                Button("Leave demo", action: leave)
                    .font(.footnote)
                    .accessibilityIdentifier("demo-leave")
            }
            .buttonStyle(.borderless)
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("demo-notice")
    }
}

/// New chat on the demo computer: it has no folders to start one in.
struct DemoNewChatNotice: View {
    let showChats: () -> Void
    let addComputer: () -> Void
    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                DemoBadge()
                Text("New chats need your own computer")
                    .font(.title3.weight(.semibold)).multilineTextAlignment(.center)
                    .accessibilityAddTraits(.isHeader)
                Text("In the demo, open a thread from Chats and send a message to see how a reply arrives.")
                    .multilineTextAlignment(.center).foregroundStyle(.secondary)
                Button(action: showChats) { Label("Show Chats", systemImage: "list.bullet").frame(maxWidth: 280) }
                    .buttonStyle(.wonderProminent).controlSize(.large)
                    .accessibilityIdentifier("demo-show-chats")
                Button("Add your computer", systemImage: "plus", action: addComputer)
                    .accessibilityIdentifier("demo-new-chat-add-computer")
            }
            .frame(maxWidth: 420)
            .padding(.horizontal, 24).padding(.vertical, 32)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center)
        .accessibilityIdentifier("demo-new-chat")
    }
}

/// Computer view on the demo computer: a still picture of a made-up screen,
/// drawn in the app. Nothing is captured or streamed.
struct DemoComputerView: View {
    private let dismiss = ToolDismiss()
    @Environment(\.wonderTheme) private var theme
    var body: some View {
        VStack(spacing: 12) {
            Image(uiImage: Self.frame)
                .resizable().aspectRatio(contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .accessibilityLabel("A picture of the demo computer's screen: the Weather project open in an editor, with a terminal running tests")
                .accessibilityIdentifier("demo-computer-frame")
            Text("This is a picture for the demo. On your own computer, this shows its live screen: watch an agent work, then tap, type and scroll to take over.")
                .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("demo-computer-note")
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.computerBackground.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("demo-computer")
        .navigationTitle(DemoMode.computerName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 6) { Text(DemoMode.computerName).font(.headline); DemoBadge() }
            }
            ToolbarItem(placement: .confirmationAction) {
                HStack {
                    CompanionExpandButton()
                    ToolCloseControl { Button("Done") { dismiss() }.accessibilityIdentifier("demo-computer-done") }
                }
            }
        }
    }

    /// The made-up screen, drawn once: an editor with the sign-out fix and a terminal.
    static let frame: UIImage = UIGraphicsImageRenderer(size: CGSize(width: 1280, height: 800), format: {
        let format = UIGraphicsImageRendererFormat(); format.scale = 1; return format
    }()).image { context in
        let bounds = CGRect(x: 0, y: 0, width: 1280, height: 800)
        UIColor(red: 0.16, green: 0.24, blue: 0.38, alpha: 1).setFill(); context.fill(bounds)
        UIColor(white: 1, alpha: 0.12).setFill(); context.fill(CGRect(x: 0, y: 0, width: 1280, height: 28))
        let mono = UIFont.monospacedSystemFont(ofSize: 17, weight: .regular)
        func window(_ frame: CGRect, title: String, fill: UIColor) {
            fill.setFill(); UIBezierPath(roundedRect: frame, cornerRadius: 12).fill()
            UIColor(white: 1, alpha: 0.08).setFill()
            UIBezierPath(roundedRect: CGRect(x: frame.minX, y: frame.minY, width: frame.width, height: 36), cornerRadius: 12).fill()
            for (index, color) in [UIColor.systemRed, .systemYellow, .systemGreen].enumerated() {
                color.setFill(); UIBezierPath(ovalIn: CGRect(x: frame.minX + 16 + CGFloat(index) * 22, y: frame.minY + 12, width: 12, height: 12)).fill()
            }
            (title as NSString).draw(at: CGPoint(x: frame.minX + 90, y: frame.minY + 8),
                                     withAttributes: [.font: UIFont.systemFont(ofSize: 15, weight: .semibold), .foregroundColor: UIColor(white: 0.85, alpha: 1)])
        }
        func lines(_ text: [(String, UIColor)], at origin: CGPoint) {
            for (index, line) in text.enumerated() {
                (line.0 as NSString).draw(at: CGPoint(x: origin.x, y: origin.y + CGFloat(index) * 26), withAttributes: [.font: mono, .foregroundColor: line.1])
            }
        }
        let plain = UIColor(white: 0.88, alpha: 1), keyword = UIColor.systemPink, added = UIColor.systemGreen, comment = UIColor.systemGray
        window(CGRect(x: 60, y: 70, width: 760, height: 620), title: "TokenRefresher.swift — Weather", fill: UIColor(white: 0.11, alpha: 1))
        lines([("actor TokenRefresher {", keyword), ("    private let session: AuthSession", plain),
               ("    private var refreshTask: Task<Token, Error>?", added), ("", plain),
               ("    func validToken() async throws -> Token {", plain),
               ("        guard session.token.isExpired else {", plain), ("            return session.token", plain), ("        }", plain),
               ("        if let running = refreshTask {", added), ("            return try await running.value", added), ("        }", added),
               ("        let task = Task { try await session.refresh() }", added), ("        refreshTask = task", added),
               ("        defer { refreshTask = nil }", added), ("        return try await task.value", added), ("    }", plain), ("}", plain),
               ("", plain), ("// One refresh at a time; the others wait for it.", comment)],
              at: CGPoint(x: 84, y: 124))
        window(CGRect(x: 760, y: 380, width: 460, height: 330), title: "Terminal", fill: UIColor(white: 0.05, alpha: 1))
        lines([("$ swift test", plain), ("Building for debugging...", comment), ("Test Suite 'All tests' started", comment),
               ("TokenRefresherTests passed", added), ("Executed 42 tests, 0 failures", added), ("$ ", plain)],
              at: CGPoint(x: 780, y: 432))
    }
}

/// Settings > Demo computer: what a computer's page holds, for the demo. The
/// agents' pages show their account, usage and models; the rest needs a real computer.
struct DemoComputerSettings: View {
    @ObservedObject var model: ConnectionModel
    let addComputer: () -> Void
    let leave: () -> Void
    var body: some View {
        WonderForm {
            Section {
                HStack(spacing: 8) { Text(DemoMode.computerName); DemoBadge() }
                Text("A made-up computer for trying Cupola. Its chats and replies are scripted, and nothing you do here leaves this device.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            Section {
                ForEach([AgentFamily.codex, .claude]) { family in // provider identity: the demo has both agents
                    NavigationLink { ProviderSettingsView(model: model, family: family) } label: {
                        HStack(spacing: 12) {
                            ProviderIcon(family: family, size: 22).frame(width: 28).accessibilityHidden(true)
                            Text(family.title)
                        }
                        .frame(minHeight: 36)
                    }
                    .accessibilityIdentifier("settings-provider:" + family.rawValue)
                }
            } header: {
                Text("Providers")
            } footer: {
                Text("Each agent's account, plan usage and models. With your own computer, this page holds its connection and Agents holds its providers.")
            }
            Section {
                Button("Add your computer", systemImage: "plus", action: addComputer)
                    .accessibilityIdentifier("demo-settings-add-computer")
                Button("Leave demo", role: .destructive, action: leave)
                    .accessibilityIdentifier("settings-leave-demo")
            }
        }
        .navigationTitle(DemoMode.computerName).navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("demo-computer-settings")
    }
}

/// A Project page (add, edit) opened on the demo computer: Projects come from a real computer's folders.
struct DemoPageNotice: View {
    @ObservedObject var library: ConnectionLibrary
    @State private var pairing = false
    var body: some View {
        VStack(spacing: 14) {
            DemoBadge()
            Text("Projects come from your computer")
                .font(.title3.weight(.semibold)).multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            Text("The demo's two Projects are made up. Add your computer to add Projects from its folders and change their settings.")
                .multilineTextAlignment(.center).foregroundStyle(.secondary)
            Button("Add your computer", systemImage: "plus") { pairing = true }
                .buttonStyle(.wonderProminent).controlSize(.large)
                .accessibilityIdentifier("demo-page-add-computer")
        }
        .frame(maxWidth: 420)
        .padding(.horizontal, 24).padding(.vertical, 32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("demo-page-notice")
        .sheet(isPresented: $pairing) { PairComputerView(model: library.pairingModel()) }
    }
}

extension ProviderCapabilities {
    /// The record the demo and Diagnostics computers publish for `family`: a
    /// Mac's record without the endpoints those fixtures do not serve (the
    /// composer lists, Cupola's skills and rewind) and, for OpenCode
    /// and Cursor, without thread tools. A fixture that serves one turns it on.
    static func fixtureMac(_ family: AgentFamily) -> Self {
        switch family {
        case .other: // an agent the app does not know offers nothing
            .unoffered
        case .codex: // provider identity: the fixture Mac's own record
            Self(interrupt: true, steer: true, agentSteer: true, queue: true, modelSwitch: true,
                 terminalStatus: .strong, nativeFork: true, rewind: false, nativeSessions: true,
                 archive: .provider, attachments: true, slashCommands: false, fileMentions: false,
                 skills: true, promptSuggestions: false, accessChoices: true, structuredQuestions: true,
                 denyWithInstruction: false, plan: .toggle, agentTasks: .nativeThreads, namedSubagents: true,
                 threadTools: true, goals: true, imageGeneration: true, usageLimits: true, connectedApps: true,
                 desktopProjectSync: true, approvalModes: ["ask"])
        case .claude: // provider identity: the fixture Mac's own record
            Self(interrupt: true, steer: true, agentSteer: false, queue: true, modelSwitch: true,
                 terminalStatus: .strong, nativeFork: true, rewind: false, nativeSessions: true,
                 archive: .wonder, attachments: true, slashCommands: false, fileMentions: false,
                 skills: false, promptSuggestions: true, accessChoices: true, structuredQuestions: true,
                 denyWithInstruction: true, plan: .permissionMode, agentTasks: .transcript, namedSubagents: false,
                 threadTools: true, goals: false, imageGeneration: false, usageLimits: true, connectedApps: true,
                 desktopProjectSync: false, approvalModes: ["ask", "accept_edits", "auto"])
        case .opencode, .cursor: // provider identity: the fixture Mac's own record
            Self(interrupt: true, steer: false, agentSteer: false, queue: true, modelSwitch: true,
                 terminalStatus: .weak, nativeFork: false, rewind: false, nativeSessions: false,
                 archive: .wonder, attachments: true, slashCommands: false, fileMentions: false,
                 skills: false, promptSuggestions: false, accessChoices: false, structuredQuestions: false,
                 denyWithInstruction: false, plan: .toggle, agentTasks: .none, namedSubagents: false,
                 threadTools: false, goals: false, imageGeneration: false, usageLimits: false, connectedApps: false,
                 desktopProjectSync: false, approvalModes: ["ask"])
        }
    }

    /// `fixtureMac` as the JSON a host sends in `families[i].capabilities`.
    static func fixtureMacJSON(_ family: AgentFamily) -> Any {
        (try? JSONEncoder().encode(fixtureMac(family))).flatMap { try? JSONSerialization.jsonObject(with: $0) } ?? [:]
    }
}

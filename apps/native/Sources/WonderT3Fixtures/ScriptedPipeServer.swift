// Diagnostics and tests only. The app compiles this file itself (it does not
// link WonderT3Fixtures) and only under WONDER_DIAGNOSTICS, so Release has no
// scripted pipe: scripts/check-ios-profiles.py rejects its names there.
#if SWIFT_PACKAGE || WONDER_DIAGNOSTICS
import CryptoKit
import Foundation
import WonderPairing

/// Answers a `T3ScriptedPipe` the way T3's server would, from a `T3FixtureRecipe`:
/// unary requests get the recipe's reply (or the recorded "Unknown request tag"
/// defect), `orchestration.subscribeShell` gets the recipe's shell snapshot, and
/// other streams get the recipe's items. Streams stay open like T3's
/// subscriptions; `push` adds live items to every open stream of a tag.
///
/// Unless the recipe scripts those tags itself, `orchestration.subscribeThread`
/// serves each shell thread's projection (`T3FixtureRecipe.projection`) and
/// resumes from `afterSequence`, and `orchestration.dispatchCommand` takes
/// `message.dispatch` (the message, a run and a reply streamed a few words at
/// a time, then the finished run; behind a running turn with
/// `queue_after_active`, a queued run), `run.interrupt` (which holds the
/// queue), `runtime-request.respond` (the request resolved and the run going
/// on) and T3's queue commands (`queued-run.edit`, `.cancel`, `.reorder`,
/// `queued-message.promote-to-steer`). A finished run starts the next queued
/// one unless the queue is held. `dropConnections()` ends every
/// connection as a network drop does. With `requireSignedAnswers`, an answer
/// is checked as the host checks it before forwarding (docs/protocol/RPC.md,
/// "T3 socket", "Approval signature") and its header removed.
///
/// Diagnostics builds select it per scenario and tests drive it directly; the
/// app's Release configuration never references it.
public actor T3ScriptedServer {
    /// A request the client sent, in arrival order.
    public struct Request: Sendable, Equatable {
        public let tag: String
        public let payload: Data
    }

    public static let shellTag = "orchestration.subscribeShell"
    public static let threadTag = "orchestration.subscribeThread"
    public static let dispatchTag = "orchestration.dispatchCommand"
    public static let olderSettledTag = "orchestration.getOlderSettledThreads"
    /// How long a page of older settled threads takes, so its spinner shows in captures.
    public var olderSettledDelay: Duration = .milliseconds(600)

    /// A served thread: its projection, and the events since the recipe's
    /// snapshot for a subscription that resumes.
    fileprivate struct ThreadRecord {
        var projection: T3ThreadProjection
        let snapshotSequence: Int
        var events: [(sequence: Int, item: Data)] = []
    }

    fileprivate struct Connection {
        let connection: T3ScriptedConnection
        /// Open stream request IDs and their tags.
        var streams: [String: String] = [:]
        /// Open thread streams: request ID to thread ID.
        var threads: [String: String] = [:]
    }

    /// The paired phone an answer must be signed by, as the host knows it.
    public struct SignedAnswers: Sendable {
        public let key: P256.Signing.PublicKey
        public let credential: Credential
        public init(key: P256.Signing.PublicKey, credential: Credential) {
            self.key = key
            self.credential = credential
        }
    }

    /// A `runtime-request.respond` that reached the server, in arrival order.
    public struct Answer: Sendable, Equatable {
        public let requestId: String
        public let decision: String?
        public let answers: [String: T3JSON]?
        /// The `x-cupola-approval` signature verified for the paired phone.
        public let signed: Bool
    }

    private var signedAnswers: SignedAnswers?
    private var usedNonces: Set<String> = []
    private(set) public var answers: [Answer] = []
    /// Reply items' ordinals by run, for runs that go on after a request.
    private var replyOrdinals: [String: Int] = [:]

    public func requireSignedAnswers(_ phone: SignedAnswers?) { signedAnswers = phone }

    fileprivate var recipe: T3FixtureRecipe
    fileprivate var shellSequence: Int
    private(set) public var requests: [Request] = []
    fileprivate var open: [ObjectIdentifier: Connection] = [:]
    private var serving: Task<Void, Never>?
    fileprivate var threads: [String: ThreadRecord] = [:]
    private var replies: [String: Task<Void, Never>] = [:]
    /// `message.dispatch` commands already taken, by `commandId`: a resend
    /// gets the first receipt and starts nothing.
    private var receipts: [String: Int] = [:]

    private var taskBook: T3ScheduledTaskBook
    private var scheduledListFailures: Int
    private var scheduledChanges = 0

    /// Thread commands taken (`threadAction`), in order.
    public private(set) var threadActions: [T3Command] = []
    /// `projects.mutate`, `filesystem.browse`, search and archive calls as "tag detail", in order.
    public private(set) var projectCalls: [String] = []

    fileprivate func threadRecord(_ id: String) -> ThreadRecord? { thread(id) }
    fileprivate func replaceThreadRecord(_ id: String, projection: T3ThreadProjection, sequence: Int) {
        threads[id] = ThreadRecord(projection: projection, snapshotSequence: sequence)
    }
    fileprivate func deliverToThread(_ threadId: String, _ item: Data) {
        for entry in open.values {
            for (id, subscribed) in entry.threads where subscribed == threadId {
                entry.connection.deliver(Self.chunk(id: id, values: [item]))
            }
        }
    }

    public init(recipe: T3FixtureRecipe) {
        self.recipe = recipe
        taskBook = T3ScheduledTaskBook(tasks: recipe.scheduledTasks, timeZone: recipe.scheduledTaskTimeZone)
        scheduledListFailures = recipe.scheduledTaskListFailures
        shellSequence = recipe.shell.snapshotSequence
        if recipe.acpRegistry != nil || recipe.ingredients.contains(.providers) || recipe.providerList != nil {
            let providers = recipe.providerList ?? T3FixtureRecipe.providers()
            providerList = providers
            // The snapshot carries settings and policy changed after the recipe was made.
            self.recipe.streams[T3ProviderConfigEvent.tag] = [Self.snapshot(recipe, providers)]
        }
    }

    /// The providers T3 lists now, for the `providers` and `acp-registry` ingredients.
    private var providerList: [T3ServerProvider] = []
    public var providers: [T3ServerProvider] { providerList }

    /// Serves every connection the client opens on `pipe` until `stop()`.
    public func serve(_ pipe: T3ScriptedPipe) {
        serving?.cancel()
        serving = Task {
            for await connection in pipe.connections {
                await self.accept(connection)
            }
        }
    }

    public func stop() {
        serving?.cancel()
        serving = nil
        for reply in replies.values { reply.cancel() }
        replies = [:]
        for entry in open.values { entry.connection.close() }
        open = [:]
    }

    /// Ends every open connection as a network drop does. The client's next
    /// `connect()` gets a fresh one; replies in progress keep going, so a
    /// resumed subscription replays what it missed.
    public func dropConnections() {
        let dropped = open.values.map(\.connection)
        open = [:]
        for connection in dropped { connection.drop() }
    }

    /// The served projection of `threadId`, as of now.
    public func projection(_ threadId: String) -> T3ThreadProjection? { thread(threadId)?.projection }

    /// The `message.dispatch` commands received, in order.
    public var dispatched: [T3CommandMessageDispatch] {
        requests.filter { $0.tag == Self.dispatchTag }.compactMap {
            guard case .messageDispatch(let command)? = try? JSONDecoder().decode(T3Command.self, from: $0.payload) else { return nil }
            return command
        }
    }

    /// Sends `item` as a chunk on every open stream of `tag`.
    public func push(_ tag: String, item: some Encodable) throws {
        let value = try JSONEncoder().encode(item)
        for entry in open.values {
            for (id, streamTag) in entry.streams where streamTag == tag {
                entry.connection.deliver(Self.chunk(id: id, values: [value]))
            }
        }
    }

    /// T3 rechecked its providers: open config streams get `providerStatuses`
    /// and a later subscription starts from the new list.
    public func updateProviders(_ providers: [T3ServerProvider]) {
        providerList = providers
        refreshSnapshot()
        let value = T3FixtureRecipe.providerStatuses(providers)
        for entry in open.values {
            for (id, streamTag) in entry.streams where streamTag == T3ProviderConfigEvent.tag {
                entry.connection.deliver(Self.chunk(id: id, values: [value]))
            }
        }
    }

    /// A later config subscription starts from the current providers and settings.
    private func refreshSnapshot() {
        recipe.streams[T3ProviderConfigEvent.tag] = [Self.snapshot(recipe, providerList)]
    }

    private static func snapshot(_ recipe: T3FixtureRecipe, _ providers: [T3ServerProvider]) -> Data {
        recipe.acpRegistry == nil
            ? T3FixtureRecipe.providerSnapshot(providers, settings: recipe.serverSettings, policy: recipe.managedPolicy)
            : T3FixtureRecipe.providerSnapshot(providers, instances: recipe.providerInstances, settings: recipe.serverSettings,
                                               policy: recipe.managedPolicy)
    }

    /// Replaces a shell thread and pushes `thread.updated` with the next
    /// sequence, as T3 does when a run changes state.
    public func updateThread(_ thread: T3ThreadShell) throws {
        shellSequence += 1
        if let index = recipe.shell.threads.firstIndex(where: { $0.id == thread.id }) {
            recipe.shell.threads[index] = thread
        } else {
            recipe.shell.threads.append(thread)
        }
        recipe.shell.snapshotSequence = shellSequence
        try push(Self.shellTag, item: T3ShellStreamItem.threadUpdated(.init(
            kind: "thread.updated", location: .active, sequence: shellSequence, thread: thread)))
    }

    public var shell: T3ShellSnapshot { recipe.shell }

    private func accept(_ connection: T3ScriptedConnection) {
        let key = ObjectIdentifier(connection)
        open[key] = Connection(connection: connection)
        Task {
            while let frame = await connection.nextSent() {
                self.receive(frame, on: connection)
            }
            self.closed(key)
        }
    }

    private func closed(_ key: ObjectIdentifier) {
        open[key] = nil
    }

    private func receive(_ frame: String, on connection: T3ScriptedConnection) {
        guard let parsed = try? JSONSerialization.jsonObject(with: Data(frame.utf8)) else { return }
        let messages = (parsed as? [Any]) ?? [parsed]
        for case let message as [String: Any] in messages {
            handle(message, on: connection)
        }
    }

    /// A page of older settled threads (T3's `getOlderSettledThreads`), after `olderSettledDelay`.
    private func olderSettled(id: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        let cursor = payload["before"] as? [String: Any]
        let before = T3OlderSettledCursor(settledAt: cursor?["settledAt"] as? String ?? "", threadId: cursor?["threadId"] as? String)
        let page = T3FixtureRecipe.olderSettledPage(recipe.shell, before: before, projectIds: payload["projectIds"] as? [String],
                                                    limit: min(50, max(0, payload["limit"] as? Int ?? 25)))
        let delay = olderSettledDelay
        Task {
            try? await Task.sleep(for: delay)
            let value = (try? JSONEncoder().encode(page)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(value)}"#))
        }
    }

    private func handle(_ message: [String: Any], on connection: T3ScriptedConnection) {
        let key = ObjectIdentifier(connection)
        switch message["_tag"] as? String {
        case "Ping":
            connection.deliver(#"{"_tag":"Pong"}"#)
        case "Interrupt":
            guard let id = message["requestId"] as? String, open[key]?.streams.removeValue(forKey: id) != nil else { return }
            open[key]?.threads[id] = nil
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Interrupt","fiberId":1}]}"#))
        case "Request":
            guard let id = message["id"] as? String, let tag = message["tag"] as? String else { return }
            let payload = (try? JSONSerialization.data(withJSONObject: message["payload"] ?? NSNull(), options: [.fragmentsAllowed])) ?? Data("null".utf8)
            requests.append(Request(tag: tag, payload: payload))
            if let object = message["payload"] as? [String: Any], object["type"] as? String == "runtime-request.respond" {
                let signed = verified(object, headers: message["headers"] as? [[String]] ?? [])
                if signedAnswers != nil, !signed {
                    // The host refuses it before T3 sees it; here T3's typed failure stands in.
                    connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"approval_signature_invalid","message":"The answer's signature doesn't match."}}]}"#))
                    return
                }
                respond(id: id, payload: object, signed: signed, on: connection)
                return
            }
            answer(id: id, tag: tag, payload: message["payload"] as? [String: Any], on: connection)
        default:
            // Ack: the scripted server sends everything at once and needs no flow control.
            break
        }
    }

    private func answer(id: String, tag: String, payload: [String: Any]?, on connection: T3ScriptedConnection) {
        let key = ObjectIdentifier(connection)
        if tag == Self.shellTag {
            open[key]?.streams[id] = tag
            var values: [Data] = []
            // T3 trims older settled threads for a client that asks (`omitOlderSettled`).
            let shell = payload?["omitOlderSettled"] as? Bool == true ? T3FixtureRecipe.omittingOlderSettled(recipe.shell) : recipe.shell
            if let snapshot = try? JSONEncoder().encode(T3ShellStreamItem.snapshot(.init(kind: "snapshot", snapshot: shell))) {
                values.append(snapshot)
            }
            if payload?["requestCompletionMarker"] as? Bool == true {
                values.append(Data(#"{"kind":"synchronized"}"#.utf8))
            }
            connection.deliver(Self.chunk(id: id, values: values))
        } else if tag == Self.olderSettledTag, recipe.replies[tag] == nil {
            olderSettled(id: id, payload: payload ?? [:], on: connection)
        } else if tag == Self.threadTag, recipe.streams[tag] == nil {
            subscribeThread(id: id, payload: payload ?? [:], on: connection)
        } else if tag == Self.dispatchTag, recipe.replies[tag] == nil {
            dispatch(id: id, payload: payload ?? [:], on: connection)
        } else if T3ProjectsRecipe.tags.contains(tag), recipe.replies[tag] == nil {
            projectsCall(id: id, tag: tag, payload: payload ?? [:], on: connection)
        } else if T3ScheduledTasks.tags.contains(tag), recipe.replies[tag] == nil, recipe.streams[tag] == nil {
            scheduledTasksCall(id: id, tag: tag, payload: payload ?? [:], on: connection)
        } else if recipe.ingredients.contains(.files), T3FilesRecipe.tags.contains(tag),
                  payload?["cwd"] as? String == T3FilesRecipe.folder || !recipe.ingredients.contains(.composer) {
            // Files' folder goes to Files even when the composer's search is served too.
            files(id: id, tag: tag, payload: payload ?? [:], on: connection)
        } else if recipe.ingredients.contains(.composer) ? T3ComposerRecipe.tags.contains(tag)
                    // Any chat can send photos and files (the share sheet's too): T3 always mints their upload links.
                    : tag == T3Upload.mintTag, recipe.replies[tag] == nil {
            composerCall(id: id, tag: tag, payload: payload ?? [:], on: connection)
        } else if tag == Self.secretAnswerTag, recipe.replies[tag] == nil {
            answerSecret(id: id, payload: payload ?? [:], on: connection)
        } else if !providerList.isEmpty, T3ProviderSetupCalls.tags.contains(tag) {
            providerSetup(id: id, tag: tag, payload: payload ?? [:], on: connection)
        } else if tag == T3ProviderSetupCalls.updateProvider, !providerList.isEmpty {
            updateProvider(id: id, payload: payload ?? [:], on: connection)
        } else if tag == T3ProviderSetupCalls.updateSettings, !providerList.isEmpty,
                  let hides = (payload?["patch"] as? [String: Any])?["setModelsHidden"] as? [[String: Any]] {
            hideModels(id: id, hides, on: connection)
        } else if tag == T3ProviderSetupCalls.updateSettings,
                  let mutation = payload?["providerInstanceMutation"] as? [String: Any], mutation["operation"] as? String == "upsert",
                  let instanceId = mutation["instanceId"] as? String,
                  providerList.contains(where: { $0.instanceId == instanceId && $0.driver != "acpRegistry" }) {
            upsertProvider(id: id, instanceId: instanceId, instance: mutation["instance"] as? [String: Any] ?? [:], on: connection)
        } else if tag == T3ProviderSetupCalls.updateSettings, !providerList.isEmpty, payload?["providerInstanceMutation"] == nil,
                  let patch = payload?["patch"] as? [String: Any], patch["setModelsHidden"] == nil {
            updateSettings(id: id, patch, on: connection)
        } else if recipe.acpRegistry != nil, T3AcpRegistryRecipe.tags.contains(tag) {
            acpRegistry(id: id, tag: tag, payload: payload ?? [:], on: connection)
        } else if recipe.ingredients.contains(.diffs), T3DiffsRecipe.tags.contains(tag), recipe.replies[tag] == nil {
            switch T3DiffsRecipe.answer(tag: tag, payload: payload ?? [:]) {
            case .success(let value):
                connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(String(decoding: value, as: UTF8.self))}"#))
            case .failure(let failure):
                let error = (try? JSONSerialization.data(withJSONObject: ["_tag": failure.tag, "message": failure.message])) ?? Data("{}".utf8)
                connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(String(decoding: error, as: UTF8.self))}]}"#))
            }
        } else if let items = recipe.streams[tag] {
            open[key]?.streams[id] = tag
            if !items.isEmpty { connection.deliver(Self.chunk(id: id, values: items)) }
        } else if let value = recipe.replies[tag] {
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(String(decoding: value, as: UTF8.self))}"#))
        } else {
            // Recorded from T3's server for a tag it does not know.
            let defect = String(decoding: (try? JSONEncoder().encode("Unknown request tag: \(tag)")) ?? Data(), as: UTF8.self)
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Die","defect":\#(defect)}]}"#))
        }
    }

    // MARK: Composer

    private func composerCall(id: String, tag: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        func success(_ value: [String: Any]) {
            let data = (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{}".utf8)
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(String(decoding: data, as: UTF8.self))}"#))
        }
        if tag == T3Composer.searchTag { return success(T3ComposerRecipe.search(payload)) }
        if tag == T3PageAsset.mintTag {
            if let minted = T3ComposerRecipe.mint(payload) { return success(minted) }
            let error = #"{"_tag":"AssetUrlError","message":"No such attachment."}"#
            return connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(error)}]}"#))
        }
        switch T3ComposerRecipe.mintUpload(payload) {
        case .success(let value): success(value)
        case .failure(let refusal):
            let error = (try? JSONSerialization.data(withJSONObject: ["_tag": "AttachmentUploadSigningKeyError", "message": refusal.message])) ?? Data()
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(String(decoding: error, as: UTF8.self))}]}"#))
        }
    }

    // MARK: Files

    /// `projects.listEntries`, `searchEntries` and `readFile` on the `files`
    /// ingredient's folder, with T3's failures for another folder, a missing
    /// path and a binary file.
    private func files(id: String, tag: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        func success(_ value: Any) {
            let json = (try? JSONSerialization.data(withJSONObject: value)).map { String(decoding: $0, as: UTF8.self) } ?? "null"
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(json)}"#))
        }
        func failure(_ tag: String, _ reason: String, _ message: String) {
            let error: [String: String] = ["_tag": tag, "failure": reason, "message": message]
            let json = (try? JSONEncoder().encode(error)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(json)}]}"#))
        }
        let cwd = payload["cwd"] as? String ?? ""
        switch tag {
        case T3Files.listTag:
            let directory = payload["directoryPath"] as? String ?? ""
            guard cwd == T3FilesRecipe.folder else {
                return failure("ProjectListEntriesError", "workspace_root_not_found", "Failed to list workspace entries in '\(cwd)'.")
            }
            guard T3FilesRecipe.directories.contains(directory) else {
                return failure("ProjectListEntriesError", "directory_list_failed", "Failed to list workspace entries in '\(cwd)'.")
            }
            success(["entries": T3FilesRecipe.children(of: directory), "truncated": false])
        case T3Files.searchTag:
            guard cwd == T3FilesRecipe.folder else {
                return failure("ProjectSearchEntriesError", "workspace_root_not_found", "Failed to search workspace entries in '\(cwd)'.")
            }
            let query = (payload["query"] as? String ?? "").trimmingCharacters(in: .whitespaces)
            let limit = payload["limit"] as? Int ?? 100
            success(["entries": T3FilesRecipe.search(query, limit: limit), "truncated": false])
        default: // projects.readFile
            let path = payload["relativePath"] as? String ?? ""
            if T3FilesRecipe.binary.contains(path) {
                return failure("ProjectReadFileError", "binary_file", "Failed to read '\(path)'.")
            }
            guard cwd == T3FilesRecipe.folder, let text = T3FilesRecipe.texts[path] else {
                return failure("ProjectReadFileError", "path_not_file", "Failed to read '\(path)'.")
            }
            success(["relativePath": path, "contents": text, "byteLength": text.utf8.count, "truncated": false])
        }
    }

    // MARK: Provider sign-in and install

    /// Sign-in flows by provider instance: the flow and its last state.
    private var signIns: [String: [String: Any]] = [:]
    private var flowCount = 0
    /// The models the owner hid, by provider instance (`providerModelPreferences`).
    public private(set) var hiddenModels: [String: [String]] = [:]

    /// T3's `provider.auth.*` and `provider.install.*` for the `providers`
    /// ingredient. Sign-in starts, then waits on a device code (Cursor) or a
    /// browser page (any other) until `finishSignIn()`; sign-out leaves the
    /// provider signed out; OpenCode installs in steps, then is ready.
    private func providerSetup(id: String, tag: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        let key = ObjectIdentifier(connection)
        let instance = payload["instanceId"] as? String ?? ""
        func reply(_ state: [String: Any]) {
            let data = (try? JSONSerialization.data(withJSONObject: state)) ?? Data("{}".utf8)
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(String(decoding: data, as: UTF8.self))}"#))
        }
        guard providerList.contains(where: { $0.instanceId == instance }) else {
            let error = #"{"_tag":"ProviderSetupError","instanceId":"\#(instance)","operation":"\#(tag)","detail":"No provider \#(instance) on this computer."}"#
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(error)}]}"#))
            return
        }
        switch tag {
        case T3ProviderSetupCalls.authSubscribe:
            open[key]?.streams[id] = tag + "#" + instance
            let state = signIns[instance] ?? Self.authState(instance, phase: "idle")
            if let data = try? JSONSerialization.data(withJSONObject: state) { connection.deliver(Self.chunk(id: id, values: [data])) }
        case T3ProviderSetupCalls.authStart:
            flowCount += 1
            let flow = "flow:\(instance):\(flowCount)"
            let starting = Self.authState(instance, phase: "starting", flow: flow)
            signIns[instance] = starting
            reply(starting)
            let interaction: [String: Any] = instance == "cursor"
                ? ["type": "deviceCode", "id": "device:\(flowCount)", "url": "https://cursor.example/device", "userCode": "QXRT-7KPM"]
                : ["type": "browser", "id": "browser:\(flowCount)", "url": "https://\(instance).example/sign-in", "requiresConsent": false]
            Task {
                try? await Task.sleep(for: .milliseconds(400))
                self.pushSignIn(instance, Self.authState(instance, phase: "waiting", flow: flow, interaction: interaction))
            }
        case T3ProviderSetupCalls.authCancel:
            let state = Self.authState(instance, phase: "cancelled", flow: payload["flowId"] as? String)
            reply(state)
            pushSignIn(instance, state)
        case T3ProviderSetupCalls.authRespond:
            reply(signIns[instance] ?? Self.authState(instance, phase: "idle"))
        case T3ProviderSetupCalls.authLogout:
            setProvider(instance) { provider in
                provider.auth = T3ServerProviderAuth(status: .unauthenticated)
                provider.status = .error
                provider.models = []
            }
            let state = Self.authState(instance, phase: "idle")
            reply(state)
            pushSignIn(instance, state)
        case T3ProviderSetupCalls.installSubscribe:
            open[key]?.streams[id] = tag + "#" + instance
            if let data = try? JSONSerialization.data(withJSONObject: Self.installState(instance, phase: "idle")) {
                connection.deliver(Self.chunk(id: id, values: [data]))
            }
        case T3ProviderSetupCalls.installStart:
            let operation = "install:\(instance)"
            reply(Self.installState(instance, phase: "downloading", operation: operation, downloaded: 0))
            Task {
                let steps: [(String, Int)] = [("downloading", 14_000_000), ("downloading", 28_000_000), ("downloading", 42_000_000),
                                              ("extracting", 42_000_000), ("verifying", 42_000_000)]
                for (index, (phase, bytes)) in steps.enumerated() {
                    try? await Task.sleep(for: .milliseconds(450))
                    self.pushInstall(instance, Self.installState(instance, phase: phase, operation: operation, downloaded: bytes))
                    // Held a third of the way while a scenario captures the progress.
                    if index == 0 { await self.waitForInstallRelease() }
                }
                try? await Task.sleep(for: .milliseconds(450))
                self.finishInstall(instance, operation: operation)
            }
        case T3ProviderSetupCalls.installCancel:
            reply(Self.installState(instance, phase: "cancelled", operation: payload["operationId"] as? String))
        default:
            reply(Self.authState(instance, phase: "idle"))
        }
    }

    /// With `holdInstalls()`, an install waits a third of the way until `releaseInstalls()`.
    private var installHeld = false
    private var installWaiters: [CheckedContinuation<Void, Never>] = []
    public func holdInstalls() { installHeld = true }
    public func releaseInstalls() {
        installHeld = false
        installWaiters.forEach { $0.resume() }
        installWaiters = []
    }
    private func waitForInstallRelease() async {
        guard installHeld else { return }
        await withCheckedContinuation { installWaiters.append($0) }
    }

    // MARK: Provider update

    /// How a held provider update ends.
    public enum UpdateOutcome: Sendable { case installed, failed }
    private var updatesHeld = false
    private var updateWaiters: [CheckedContinuation<UpdateOutcome, Never>] = []
    /// With `holdUpdates()`, an update stays running until `finishUpdate(_:)`.
    public func holdUpdates() { updatesHeld = true }
    public func finishUpdate(_ outcome: UpdateOutcome) {
        updateWaiters.forEach { $0.resume(returning: outcome) }
        updateWaiters = []
    }

    /// `server.updateProvider` as T3 runs it: a provider T3 has no updater for
    /// is refused (`ServerProviderUpdateError`); otherwise the provider's
    /// `updateState` runs through T3's steps on the list stream, and the
    /// answer is the provider list once it ends: the newest version
    /// installed, or the updater's failure in T3's sentence.
    private func updateProvider(id: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        let driver = payload["provider"] as? String ?? ""
        let instance = payload["instanceId"] as? String ?? driver
        guard let provider = providerList.first(where: { $0.instanceId == instance && $0.driver == driver }),
              provider.versionAdvisory?.canUpdate == true, let command = provider.versionAdvisory?.updateCommand else {
            let error = #"{"_tag":"ServerProviderUpdateError","provider":"\#(driver)","reason":"This provider does not support one-click updates."}"#
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(error)}]}"#))
            return
        }
        let started = T3FixtureRecipe.time(minute: 3), finished = T3FixtureRecipe.time(minute: 4)
        let latest = provider.versionAdvisory?.latestVersion
        func running(_ message: String) {
            setProvider(instance) { $0.updateState = T3ServerProviderUpdateState(message: message, startedAt: started, status: .running) }
        }
        running("Checking for the latest version")
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            running("Running \(command)")
            let outcome: UpdateOutcome
            if self.updatesHeld {
                outcome = await withCheckedContinuation { self.updateWaiters.append($0) }
            } else {
                try? await Task.sleep(for: .milliseconds(300))
                outcome = .installed
            }
            self.setProvider(instance) { provider in
                switch outcome {
                case .installed:
                    provider.version = latest ?? provider.version
                    provider.versionAdvisory?.currentVersion = latest
                    provider.versionAdvisory?.status = .current
                    provider.updateState = T3ServerProviderUpdateState(finishedAt: finished, startedAt: started, status: .succeeded)
                case .failed:
                    provider.updateState = T3ServerProviderUpdateState(
                        finishedAt: finished, message: "Update command exited with code 1: network request failed", startedAt: started, status: .failed)
                }
            }
            let answer = (try? JSONEncoder().encode(T3ServerProviderUpdatedPayload(providers: self.providerList)))
                .map { String(decoding: $0, as: UTF8.self) } ?? #"{"providers":[]}"#
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(answer)}"#))
        }
    }

    /// The owner finished signing in on the provider's page: each waiting
    /// flow verifies, then succeeds, and T3 lists the provider signed in.
    public func finishSignIn() {
        for (instance, state) in signIns where state["phase"] as? String == "waiting" {
            let flow = state["flowId"] as? String
            pushSignIn(instance, Self.authState(instance, phase: "verifying", flow: flow))
            pushSignIn(instance, Self.authState(instance, phase: "succeeded", flow: flow))
            let signedIn = T3FixtureRecipe.providers(cursorSignedIn: true).first { $0.instanceId == instance }
            setProvider(instance) { provider in
                if let signedIn, signedIn.auth.status == .authenticated, !signedIn.models.isEmpty {
                    // A provider T3 listed with its models keeps them.
                    provider.auth = signedIn.auth
                    if provider.models.isEmpty { provider.models = signedIn.models }
                } else {
                    provider.auth = T3ServerProviderAuth(canLogout: true, email: "owner@example.com", status: .authenticated)
                    if provider.models.isEmpty { provider.models = [T3ServerProviderModel(isCustom: false, isDefault: true, name: "Default", slug: "default")] }
                }
                provider.status = .ready
            }
        }
    }

    private func finishInstall(_ instance: String, operation: String) {
        pushInstall(instance, Self.installState(instance, phase: "succeeded", operation: operation, downloaded: 42_000_000, version: "1.4.0"))
        guard instance == T3FixtureRecipe.installedOpenCode.instanceId else { return }
        setProvider(instance) { $0 = T3FixtureRecipe.installedOpenCode }
    }

    private func setProvider(_ instance: String, _ change: (inout T3ServerProvider) -> Void) {
        guard let index = providerList.firstIndex(where: { $0.instanceId == instance }) else { return }
        change(&providerList[index])
        updateProviders(providerList)
    }

    private func pushSignIn(_ instance: String, _ state: [String: Any]) {
        signIns[instance] = state
        pushSetup(T3ProviderSetupCalls.authSubscribe + "#" + instance, state)
    }

    private func pushInstall(_ instance: String, _ state: [String: Any]) {
        pushSetup(T3ProviderSetupCalls.installSubscribe + "#" + instance, state)
    }

    private func pushSetup(_ stream: String, _ state: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: state) else { return }
        for entry in open.values {
            for (id, tag) in entry.streams where tag == stream { entry.connection.deliver(Self.chunk(id: id, values: [data])) }
        }
    }

    static func authState(_ instance: String, phase: String, flow: String? = nil, interaction: [String: Any]? = nil) -> [String: Any] {
        ["instanceId": instance, "phase": phase, "flowId": flow ?? NSNull(), "authorizationUrl": NSNull(), "expiresAt": NSNull(),
         "message": NSNull(), "interaction": interaction ?? NSNull()]
    }

    static func installState(_ instance: String, phase: String, operation: String? = nil, downloaded: Int = 0, version: String? = nil) -> [String: Any] {
        ["driver": instance, "operationId": operation ?? NSNull(), "phase": phase, "downloadedBytes": downloaded,
         "totalBytes": phase == "idle" ? NSNull() : 42_000_000, "version": version ?? NSNull(), "installedVersion": version ?? NSNull(),
         "canRemove": false, "message": NSNull()]
    }

    /// `server.updateSettings` with `setModelsHidden`: config streams get
    /// `settingsUpdated` with the provider's model preferences, as T3 sends it.
    private func hideModels(id: String, _ changes: [[String: Any]], on connection: T3ScriptedConnection) {
        for change in changes {
            guard let provider = change["provider"] as? String, let model = change["model"] as? String,
                  let hidden = change["hidden"] as? Bool else { continue }
            var list = hiddenModels[provider] ?? []
            list.removeAll { $0 == model }
            if hidden { list.append(model) }
            hiddenModels[provider] = list
        }
        let preferences = T3JSON.object(hiddenModels.mapValues { .object(["hiddenModels": .array($0.map(T3JSON.string)), "modelOrder": .array([])]) })
        let settings = T3JSON.object(currentSettings.merging(["providerModelPreferences": preferences]) { $1 })
        let encoded = (try? JSONEncoder().encode(settings)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(encoded)}"#))
        let event = Data(#"{"version":1,"type":"settingsUpdated","payload":{"settings":\#(encoded)}}"#.utf8)
        for entry in open.values {
            for (stream, tag) in entry.streams where tag == T3ProviderConfigEvent.tag {
                entry.connection.deliver(Self.chunk(id: stream, values: [event]))
            }
        }
    }

    /// `server.updateSettings` upserting a built-in provider's instance (the
    /// settings page turning it on or off): T3 keeps the instance, answers
    /// with the whole settings, tells config streams `settingsUpdated`, and
    /// its provider list follows with the provider enabled (checked and
    /// ready) or disabled.
    private func upsertProvider(id: String, instanceId: String, instance: [String: Any], on connection: T3ScriptedConnection) {
        let data = (try? JSONSerialization.data(withJSONObject: instance)) ?? Data("{}".utf8)
        recipe.providerInstances[instanceId] = (try? JSONDecoder().decode(T3JSON.self, from: data)) ?? .object([:])
        let enabled = instance["enabled"] as? Bool ?? true
        let encoded = (try? JSONEncoder().encode(T3JSON.object(currentSettings))).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(encoded)}"#))
        let event = T3FixtureRecipe.settingsUpdated(recipe.providerInstances, settings: recipe.serverSettings)
        for entry in open.values {
            for (stream, tag) in entry.streams where tag == T3ProviderConfigEvent.tag {
                entry.connection.deliver(Self.chunk(id: stream, values: [event]))
            }
        }
        updateProviders(providerList.map { provider in
            guard provider.instanceId == instanceId else { return provider }
            var next = provider
            next.enabled = enabled
            next.status = enabled ? .ready : .disabled
            if enabled, next.models.isEmpty {
                next.models = [T3ServerProviderModel(isCustom: false, isDefault: true, name: "Auto", slug: "auto"),
                               T3ServerProviderModel(isCustom: false, name: "Deep", slug: "deep")]
            }
            return next
        })
    }

    /// T3's whole settings as this server holds them.
    private var currentSettings: [String: T3JSON] {
        recipe.serverSettings.merging(["providerInstances": .object(recipe.providerInstances)]) { $1 }
    }

    /// Each `server.updateSettings` settings patch, in order (Settings › Agents' writes).
    public private(set) var settingsPatches: [[String: T3JSON]] = []
    /// A key whose next write T3 refuses (`ServerSettingsError`), once.
    private var refuseNextSettingsWrite: String?
    public func refuseNext(_ key: String) { refuseNextSettingsWrite = key }

    /// `server.updateSettings` with a settings patch: T3 keeps the keys,
    /// answers with the whole settings and tells config streams
    /// `settingsUpdated`. A value T3's schema refuses fails the write.
    private func updateSettings(id: String, _ patch: [String: Any], on connection: T3ScriptedConnection) {
        let data = (try? JSONSerialization.data(withJSONObject: patch)) ?? Data("{}".utf8)
        let decoded = (try? JSONDecoder().decode([String: T3JSON].self, from: data)) ?? [:]
        func refuse() {
            let error = #"{"_tag":"ServerSettingsError","settingsPath":"/fixture/.t3/settings.json","operation":"write-file"}"#
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(error)}]}"#))
        }
        if let key = refuseNextSettingsWrite, decoded[key] != nil {
            refuseNextSettingsWrite = nil
            return refuse()
        }
        if case .number(let days)? = decoded["sidebarAutoSettleAfterDays"], !(1...90).contains(days) {
            return refuse()
        }
        settingsPatches.append(decoded)
        for (key, value) in decoded { recipe.serverSettings[key] = value }
        let encoded = (try? JSONEncoder().encode(T3JSON.object(currentSettings))).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(encoded)}"#))
        refreshSnapshot()
        let event = T3FixtureRecipe.settingsUpdated(recipe.providerInstances, settings: recipe.serverSettings)
        for entry in open.values {
            for (stream, tag) in entry.streams where tag == T3ProviderConfigEvent.tag {
                entry.connection.deliver(Self.chunk(id: stream, values: [event]))
            }
        }
    }

    /// T3's agent settings as this server holds them.
    public var agentSettings: [String: T3JSON] { recipe.serverSettings }

    // MARK: ACP registry

    /// The provider instances T3's settings hold now.
    public var providerInstances: [String: T3JSON] { recipe.providerInstances }

    /// T3's registry calls (`acp-registry`): search filters the registry by
    /// name, ID or description; prepare takes `acpPrepareDelay` and fails for
    /// `T3AcpRegistryRecipe.unsupportedAgent`; a settings update creates or
    /// removes a provider instance, then config streams get
    /// `settingsUpdated` and `providerStatuses` as T3 sends them.
    private func acpRegistry(id: String, tag: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        let registry = recipe.acpRegistry ?? []
        func success(_ value: some Encodable) -> String {
            let json = (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "null"
            return Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(json)}"#)
        }
        func failure(_ reason: String, _ message: String) -> String {
            let error: [String: String] = ["_tag": "AcpRegistryOperationError", "reason": reason, "message": message]
            let json = (try? JSONEncoder().encode(error)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            return Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(json)}]}"#)
        }
        switch tag {
        case T3AcpRegistry.searchTag:
            let query = (payload["query"] as? String ?? "").trimmingCharacters(in: .whitespaces).lowercased()
            let hits = registry.filter {
                query.isEmpty || [$0.id, $0.name, $0.description].contains { $0.lowercased().contains(query) }
            }
            connection.deliver(success(T3AcpRegistry.SearchResult(agents: hits)))
        case T3AcpRegistry.prepareTag:
            let agentId = payload["agentId"] as? String ?? ""
            let frame: String
            if let agent = registry.first(where: { $0.id == agentId }) {
                frame = agent.id == T3AcpRegistryRecipe.unsupportedAgent
                    ? failure("unsupported_platform", "\(agent.name) has no build for darwin-aarch64.")
                    : success(T3AcpRegistry.PrepareResult(agentId: agent.id, version: agent.version, distribution: agent.distribution))
            } else {
                frame = failure("agent_not_found", "No agent \(agentId) in the registry.")
            }
            let delay = recipe.acpPrepareDelay
            Task {
                try? await Task.sleep(for: delay)
                connection.deliver(frame)
            }
        case T3AcpRegistry.uninstallTag:
            let agentId = payload["agentId"] as? String ?? ""
            let used = recipe.providerInstances.values.contains {
                if case .object(let instance) = $0, case .object(let config)? = instance["config"],
                   config["agentId"] == .string(agentId) { return true }
                return false
            }
            connection.deliver(success(T3AcpRegistry.UninstallResult(agentId: agentId, removed: !used)))
        default: // server.updateSettings
            guard let mutation = payload["providerInstanceMutation"] as? [String: Any],
                  let instanceId = mutation["instanceId"] as? String else {
                connection.deliver(success(T3JSON.object(["providerInstances": .object(recipe.providerInstances)])))
                return
            }
            switch mutation["operation"] as? String {
            case "create", "upsert":
                let data = (try? JSONSerialization.data(withJSONObject: mutation["instance"] ?? [:])) ?? Data("{}".utf8)
                let instance = (try? JSONDecoder().decode(T3JSON.self, from: data)) ?? .object([:])
                recipe.providerInstances[instanceId] = instance
                var name = instanceId
                if case .object(let fields) = instance, case .string(let shown)? = fields["displayName"] { name = shown }
                providerList.removeAll { $0.instanceId == instanceId }
                providerList.append(T3AcpRegistryRecipe.provider(instanceId: instanceId, name: name))
            case "remove":
                recipe.providerInstances[instanceId] = nil
                providerList.removeAll { $0.instanceId == instanceId }
            default: break
            }
            connection.deliver(success(T3JSON.object(["providerInstances": .object(recipe.providerInstances)])))
            let settings = T3FixtureRecipe.settingsUpdated(recipe.providerInstances, settings: recipe.serverSettings)
            updateProviders(providerList)
            for entry in open.values {
                for (stream, streamTag) in entry.streams where streamTag == T3ProviderConfigEvent.tag {
                    entry.connection.deliver(Self.chunk(id: stream, values: [settings]))
                }
            }
        }
    }

    // MARK: Answers

    /// The host's check of `x-cupola-approval`: the paired phone's signature
    /// over this payload's transcript, its nonce used once.
    private func verified(_ payload: [String: Any], headers: [[String]]) -> Bool {
        guard let phone = signedAnswers,
              let value = headers.first(where: { $0.first?.lowercased() == T3ApprovalSigner.header })?.last,
              let header = try? JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: Any],
              let nonce = header["actionNonce"] as? String, let issued = (header["issuedAtMs"] as? NSNumber)?.uint64Value,
              header["expectedState"] as? String == "pending", let signature = header["signature"] as? String,
              let thread = payload["threadId"] as? String, let request = payload["requestId"] as? String,
              let raw = Self.base64URLDecoded(signature), let parsed = try? P256.Signing.ECDSASignature(rawRepresentation: raw),
              !usedNonces.contains(nonce) else { return false }
        let transcript = T3ApprovalSigner.transcript(payload: payload, threadId: thread, requestId: request, nonce: nonce,
                                                     credential: phone.credential, issuedAtMs: issued)
        guard phone.key.isValidSignature(parsed, for: transcript) else { return false }
        usedNonces.insert(nonce)
        return true
    }

    private static func base64URLDecoded(_ text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }

    /// `runtime-request.respond`: the request resolves, its item completes,
    /// and the run goes on with a reply that says what was chosen (Cancel
    /// stops it). A request no longer pending gets T3's typed failure.
    private func respond(id: String, payload: [String: Any], signed: Bool, on connection: T3ScriptedConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              case .runtimeRequestRespond(let command)? = try? JSONDecoder().decode(T3Command.self, from: data),
              var record = thread(command.threadId),
              let index = record.projection.runtimeRequests.firstIndex(where: { $0.id == command.requestId }),
              record.projection.runtimeRequests[index].status == .pending else {
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestrationV2DispatchCommandError","message":"Runtime request is not pending."}}]}"#))
            return
        }
        answers.append(Answer(requestId: command.requestId, decision: command.decision?.rawValue, answers: command.answers, signed: signed))
        let threadId = command.threadId
        let now = T3FixtureRecipe.time(minute: 40 + answers.count)
        var request = record.projection.runtimeRequests[index]
        request.status = .resolved
        request.resolvedAt = now
        request.decision = command.decision
        request.answers = command.answers
        emit(threadId, .runtimeRequestUpdated(.init(id: "event:\(request.id):resolved", occurredAt: now, payload: request,
                                                    runId: nil, threadId: threadId, type: "runtime-request.updated")))
        record = thread(threadId) ?? record
        let item = record.projection.turnItems.first {
            switch $0 {
            case .approvalRequest(let value): value.requestId == command.requestId
            case .userInputRequest(let value): value.requestId == command.requestId
            default: false
            }
        }
        var run: String?, ordinal = 0
        switch item {
        case .approvalRequest(var value):
            value.status = .completed; value.completedAt = now; value.updatedAt = now
            run = value.runId; ordinal = value.ordinal
            emit(threadId, .turnItemUpdated(.init(id: "event:\(value.id):completed", occurredAt: now, payload: .approvalRequest(value),
                                                  runId: value.runId, threadId: threadId, type: "turn-item.updated")))
        case .userInputRequest(var value):
            value.status = .completed; value.completedAt = now; value.updatedAt = now
            run = value.runId; ordinal = value.ordinal
            emit(threadId, .turnItemUpdated(.init(id: "event:\(value.id):completed", occurredAt: now, payload: .userInputRequest(value),
                                                  runId: value.runId, threadId: threadId, type: "turn-item.updated")))
        default: break
        }
        connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":{"sequence":\#(shellSequence)}}"#))
        if var shell = recipe.shell.threads.first(where: { $0.id == threadId }) {
            shell.pendingRuntimeRequest = nil
            shell.status = .running
            shell.activityRunStatus = .running
            try? updateThread(shell)
        }
        guard let run else { return }
        replyOrdinals[run] = ordinal + 1
        let reply: String
        switch command.decision {
        case .cancel?:
            replies.removeValue(forKey: threadId)?.cancel()
            end(threadId, run: run, status: .interrupted, reply: nil)
            return
        case .decline?: reply = "Okay, I left the drafts where they are."
        case .accept?, .acceptForSession?, .acceptAlways?: reply = "Deleted the four drafts from 2029."
        default:
            let said = (command.answers ?? [:]).sorted { $0.key < $1.key }.map { key, value -> String in
                switch value {
                case .string(let text): return "\(key): \(text)"
                case .array(let list): return "\(key): " + list.compactMap { if case .string(let text) = $0 { text } else { nil } }.joined(separator: ", ")
                default: return key
                }
            }
            reply = "Thanks. Writing the notes with " + said.joined(separator: "; ") + "."
        }
        if let index = record.projection.runs.firstIndex(where: { $0.id == run }) {
            var running = record.projection.runs[index]
            running.status = .running
            emit(threadId, .runUpdated(.init(id: "event:\(run):resumed", occurredAt: now, payload: running, runId: run,
                                             threadId: threadId, type: "run.updated")))
        }
        replies[threadId]?.cancel()
        let interval = recipe.replyInterval
        replies[threadId] = Task { await self.streamReply(threadId, run: run, text: reply, interval: interval) }
    }

    // MARK: Secrets

    public static let secretAnswerTag = "secrets.answerRequest"

    /// A `secrets.answerRequest` that reached the server: the card and what
    /// the owner did. The value itself is not kept, only its length.
    public struct SecretAnswer: Sendable, Equatable {
        public let turnItemId: String
        public let type: String
        public let length: Int
        public init(turnItemId: String, type: String, length: Int) {
            self.turnItemId = turnItemId; self.type = type; self.length = length
        }
    }
    private(set) public var secretAnswers: [SecretAnswer] = []

    /// As T3's `SecretRequests.answer`: a pending card becomes saved or
    /// declined (`turn-item.updated`) and the run goes on; any other card is
    /// T3's `SecretRequestError` (`already_answered`, `not_found`).
    private func answerSecret(id: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        func fail(_ reason: String) {
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"SecretRequestError","reason":"\#(reason)"}}]}"#))
        }
        guard let threadId = payload["threadId"] as? String, let itemId = payload["turnItemId"] as? String,
              let answer = payload["answer"] as? [String: Any], let type = answer["type"] as? String,
              let record = thread(threadId) else { return fail("not_found") }
        guard case .secretRequest(var item)? = record.projection.turnItems.first(where: {
            if case .secretRequest(let value) = $0 { value.id == itemId } else { false }
        }) else { return fail("not_found") }
        guard item.secretStatus == .pending else { return fail("already_answered") }
        secretAnswers.append(SecretAnswer(turnItemId: itemId, type: type, length: (answer["secret"] as? String)?.count ?? 0))
        let now = T3FixtureRecipe.time(minute: 40 + secretAnswers.count)
        item.secretStatus = type == "save" ? .saved : .declined
        item.status = .completed; item.completedAt = now; item.updatedAt = now
        emit(threadId, .turnItemUpdated(.init(id: "event:\(item.id):\(type)", occurredAt: now, payload: .secretRequest(item),
                                              runId: item.runId, threadId: threadId, type: "turn-item.updated")))
        connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":null}"#))
    }

    // MARK: Threads

    private func thread(_ threadId: String) -> ThreadRecord? {
        if let record = threads[threadId] { return record }
        guard let shell = recipe.shell.threads.first(where: { $0.id == threadId }) else { return nil }
        let record = ThreadRecord(projection: T3FixtureRecipe.projection(shell), snapshotSequence: shellSequence)
        threads[threadId] = record
        return record
    }

    private func subscribeThread(id: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        let key = ObjectIdentifier(connection)
        guard let threadId = payload["threadId"] as? String, let record = thread(threadId) else {
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Thread not found"}]}"#))
            return
        }
        open[key]?.streams[id] = Self.threadTag
        open[key]?.threads[id] = threadId
        var values: [Data] = []
        if let after = payload["afterSequence"] as? Int, after >= record.snapshotSequence {
            values += record.events.filter { $0.sequence > after }.map(\.item)
        } else if let snapshot = try? JSONEncoder().encode(T3ThreadStreamItem.snapshot(.init(
            kind: "snapshot", projection: record.projection, snapshotSequence: shellSequence))) {
            values.append(snapshot)
        }
        if payload["requestCompletionMarker"] as? Bool == true {
            values.append(Data(#"{"kind":"synchronized"}"#.utf8))
        }
        connection.deliver(Self.chunk(id: id, values: values))
    }

    /// Applies `event` to the served thread and sends it to that thread's open streams.
    /// `sameSequence`: the event shares the sequence of the shell update just sent for it.
    private func emit(_ threadId: String, _ event: T3DomainEvent, sameSequence: Bool = false) {
        guard var record = thread(threadId) else { return }
        if !sameSequence { shellSequence += 1 }
        recipe.shell.snapshotSequence = shellSequence
        var history = T3ThreadHistory()
        _ = T3ThreadReducer.apply(&record.projection, event, history: &history)
        guard let item = try? JSONEncoder().encode(T3ThreadStreamItem.event(.init(event: event, kind: "event", sequence: shellSequence))) else { return }
        record.events.append((shellSequence, item))
        threads[threadId] = record
        for entry in open.values {
            for (id, subscribed) in entry.threads where subscribed == threadId {
                entry.connection.deliver(Self.chunk(id: id, values: [item]))
            }
        }
    }

    private func dispatch(id: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        func succeed(_ sequence: Int) {
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":{"sequence":\#(sequence)}}"#))
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let command = try? JSONDecoder().decode(T3Command.self, from: data) else { return succeed(shellSequence) }
        switch command {
        case .messageDispatch(let message):
            if let first = receipts[message.commandId] { return succeed(first) }
            guard let record = thread(message.threadId) else {
                connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Thread not found"}]}"#))
                return
            }
            if case .queueAfterActive = message.dispatchMode, T3Queue.activeRun(record.projection) != nil {
                enqueue(message)
                receipts[message.commandId] = shellSequence
                return succeed(shellSequence)
            }
            let run = begin(message)
            receipts[message.commandId] = shellSequence
            succeed(shellSequence)
            replies[message.threadId]?.cancel()
            let text = recipe.replyText, interval = recipe.replyInterval
            replies[message.threadId] = Task { await self.streamReply(message.threadId, run: run, text: text, interval: interval) }
        case .runInterrupt(let interrupt):
            replies.removeValue(forKey: interrupt.threadId)?.cancel()
            if interrupt.holdQueue == true { holdQueue(interrupt.threadId) }
            end(interrupt.threadId, run: interrupt.runId, status: .interrupted, reply: nil)
            succeed(shellSequence)
        case .threadRuntimeModeSet(let set):
            guard var shell = recipe.shell.threads.first(where: { $0.id == set.threadId }) else {
                return connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Thread not found"}]}"#))
            }
            shell.runtimeMode = set.runtimeMode
            try? updateThread(shell)
            succeed(shellSequence)
        case .threadInteractionModeSet(let set):
            guard var shell = recipe.shell.threads.first(where: { $0.id == set.threadId }) else {
                return connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Thread not found"}]}"#))
            }
            shell.interactionMode = set.interactionMode
            try? updateThread(shell)
            succeed(shellSequence)
        case .queuedRunEdit, .queuedRunCancel, .queuedRunReorder, .queuedMessagePromoteToSteer:
            if let refusal = changeQueue(command) {
                let error = String(decoding: (try? JSONEncoder().encode(refusal)) ?? Data("\"\"".utf8), as: UTF8.self)
                connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorDispatchError","message":\#(error)}}]}"#))
                return
            }
            succeed(shellSequence)
        case .threadVisit(let visit):
            if var shell = recipe.shell.threads.first(where: { $0.id == visit.threadId }) {
                // Read up to its newest message, whatever the fixture's clock says.
                shell.lastVisitedAt = shell.latestVisibleMessage?.updatedAt ?? visit.visitedAt
                try? updateThread(shell)
                // T3 Code v0.1.10: the thread stream gets the visit alone (`thread.visit-recorded`),
                // where v0.1.9 sent the whole thread as `thread.visited`.
                emit(visit.threadId, .threadVisitRecorded(.init(
                    id: "event:\(visit.commandId)", occurredAt: visit.visitedAt,
                    payload: T3ThreadVisit(lastVisitedAt: shell.lastVisitedAt), threadId: visit.threadId,
                    type: "thread.visit-recorded")), sameSequence: true)
            }
            succeed(shellSequence)
        case .subagentStop(let stop):
            subagentStops.append(stop.subagentId)
            guard let record = thread(stop.threadId),
                  var task = record.projection.subagents.first(where: { $0.id == stop.subagentId && $0.runId == stop.runId }) else {
                return connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorDispatchError","message":"Subagent not found."}}]}"#))
            }
            succeed(shellSequence)
            // T3 ignores a stop for a task that already ended.
            guard [.pending, .running, .waiting].contains(task.status) else { return }
            let now = T3FixtureRecipe.time(minute: 40 + subagentStops.count)
            task.status = .interrupted
            task.completedAt = now
            task.updatedAt = now
            emit(stop.threadId, .subagentUpdated(.init(id: "event:\(task.id):stopped", occurredAt: now, payload: task,
                                                       runId: stop.runId, threadId: stop.threadId, type: "subagent.updated")))
            // An app-owned task's own thread stops with it.
            if let child = task.childThreadId, var shell = recipe.shell.threads.first(where: { $0.id == child }) {
                shell = T3FixtureRecipe.finished(shell, reply: shell.latestVisibleMessage?.text ?? "", minute: 40 + subagentStops.count)
                shell.status = .interrupted
                try? updateThread(shell)
            }
        case .threadStop(let stop):
            threadStops.append(stop.threadId)
            guard let record = thread(stop.threadId) else {
                return connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorDispatchError","message":"Thread not found."}}]}"#))
            }
            succeed(shellSequence)
            stopBackgroundWork(stop.threadId, record.projection)
        case .threadMetadataUpdate, .threadPin, .threadUnpin, .threadMarkUnread, .threadArchive, .threadUnarchive,
             .threadSettle, .threadUnsettle, .threadSnooze, .threadUnsnooze, .threadDelete, .threadFork, .checkpointRollback, .threadCreate,
             .threadModelSelectionSet, .providerSwitch:
            if let refusal = threadAction(command) {
                let error = String(decoding: (try? JSONEncoder().encode(refusal)) ?? Data("\"\"".utf8), as: UTF8.self)
                connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorDispatchError","message":\#(error)}}]}"#))
                return
            }
            succeed(shellSequence)
        default:
            succeed(shellSequence)
        }
    }

    /// The `subagentId`s of `subagent.stop` commands received, in order.
    public private(set) var subagentStops: [String] = []
    /// `thread.stop` commands, by thread, in order.
    public private(set) var threadStops: [String] = []

    /// T3's Stop for a chat's background work: its provider threads' rosters
    /// empty, the commands and agent tasks it left running end interrupted
    /// (with their own threads), and the chat's row lists none.
    private func stopBackgroundWork(_ threadId: String, _ projection: T3ThreadProjection) {
        let now = T3FixtureRecipe.time(minute: 50 + threadStops.count)
        for var provider in projection.providerThreads where !(provider.pendingBackgroundTasks ?? []).isEmpty {
            provider.pendingBackgroundTasks = []
            provider.updatedAt = now
            emit(threadId, .providerThreadUpdated(.init(id: "event:\(provider.id):stopped", occurredAt: now, payload: provider,
                                                        threadId: threadId, type: "provider-thread.updated")))
        }
        for item in projection.turnItems {
            guard case .commandExecution(var run) = item, [.pending, .running, .waiting].contains(run.status) else { continue }
            run.status = .interrupted; run.completedAt = now; run.updatedAt = now
            emit(threadId, .turnItemUpdated(.init(id: "event:\(run.id):stopped", occurredAt: now, payload: .commandExecution(run),
                                                  runId: run.runId, threadId: threadId, type: "turn-item.updated")))
        }
        for var task in projection.subagents where [.pending, .running, .waiting].contains(task.status) {
            task.status = .interrupted; task.completedAt = now; task.updatedAt = now
            emit(threadId, .subagentUpdated(.init(id: "event:\(task.id):stopped", occurredAt: now, payload: task,
                                                  runId: task.runId, threadId: threadId, type: "subagent.updated")))
            if let child = task.childThreadId, var shell = recipe.shell.threads.first(where: { $0.id == child }) {
                shell = T3FixtureRecipe.finished(shell, reply: shell.latestVisibleMessage?.text ?? "", minute: 50 + threadStops.count)
                shell.status = .interrupted
                try? updateThread(shell)
            }
        }
        if var shell = recipe.shell.threads.first(where: { $0.id == threadId }), !(shell.pendingBackgroundTasks ?? []).isEmpty {
            shell.pendingBackgroundTasks = []
            try? updateThread(shell)
        }
    }

    /// The owner's message and the run it starts. Returns the run's ID.
    private func begin(_ message: T3CommandMessageDispatch) -> String {
        let threadId = message.threadId
        let projection = thread(threadId)?.projection
        let ordinal = (projection?.runs.map(\.ordinal).max() ?? 0) + 1
        let run = "run:\(threadId):\(ordinal)", now = T3FixtureRecipe.time(minute: 30 + ordinal)
        let provider = projection?.thread.providerInstanceId ?? "claudeAgent"
        let model = projection?.thread.modelSelection ?? T3ModelSelection(instanceId: .string(provider), model: .string("fixture-model"))
        emit(threadId, .messageUpdated(.init(id: "event:\(run):message", occurredAt: now, payload: T3ConversationMessage(
            attachments: message.attachments, createdAt: now, createdBy: .user, creationSource: message.creationSource,
            id: message.messageId, role: .user, runId: run, streaming: false, text: message.text, threadId: threadId,
            updatedAt: now), runId: run, threadId: threadId, type: "message.updated")))
        emit(threadId, .runCreated(.init(id: "event:\(run):created", occurredAt: now, payload: T3Run(
            id: run, modelSelection: model, ordinal: ordinal, providerInstanceId: provider, requestedAt: now, startedAt: now,
            status: .running, threadId: threadId, userMessageId: message.messageId), runId: run, threadId: threadId, type: "run.created")))
        emit(threadId, .turnItemUpdated(.init(id: "event:\(run):user-item", occurredAt: now, payload: .userMessage(T3TurnItemUserMessage(
            attachments: message.attachments, completedAt: now, createdBy: .user, creationSource: message.creationSource,
            id: "item:" + message.messageId, inputIntent: .turnStart, messageId: message.messageId, ordinal: ordinal * 10,
            runId: run, startedAt: now, status: .completed, text: message.text, threadId: threadId, type: "user_message",
            updatedAt: now)), runId: run, threadId: threadId, type: "turn-item.updated")))
        if var shell = recipe.shell.threads.first(where: { $0.id == threadId }) {
            shell.status = .running
            shell.activeRunId = run
            shell.latestRunId = run
            shell.activityRunStatus = .running
            shell.activityRunStartedAt = now
            shell.latestRunStartedAt = now
            shell.latestRunCompletedAt = nil
            shell.latestUserMessageAt = now
            shell.updatedAt = now
            shell.itemCount += 1
            shell.visibleItemCount += 1
            shell.latestVisibleMessage = T3LatestVisibleMessageSummary(id: message.messageId, role: .user, text: message.text, updatedAt: now)
            try? updateThread(shell)
        }
        return run
    }

    private func replyItem(_ threadId: String, run: String, text: String, done: Bool) -> T3DomainEvent {
        let ordinal = replyOrdinals[run] ?? (Int(run.split(separator: ":").last ?? "") ?? 1) * 10 + 2
        let now = T3FixtureRecipe.time(minute: 30 + ordinal / 10)
        return .turnItemUpdated(.init(id: "event:\(run):reply:\(text.count):\(done)", occurredAt: now, payload: .assistantMessage(T3TurnItemAssistantMessage(
            completedAt: done ? now : nil, id: "item:\(run):reply", messageId: "message:\(run):reply", ordinal: ordinal,
            runId: run, startedAt: now, status: done ? .completed : .running, streaming: !done, text: text,
            threadId: threadId, type: "assistant_message", updatedAt: now)), runId: run, threadId: threadId, type: "turn-item.updated"))
    }

    private func streamReply(_ threadId: String, run: String, text: String, interval: Duration) async {
        let words = text.split(separator: " ", omittingEmptySubsequences: false)
        var written = ""
        for (index, word) in words.enumerated() {
            written += (index == 0 ? "" : " ") + word
            // Two words a part, as a provider's deltas arrive in small groups.
            guard index % 2 == 1 || index == words.count - 1 else { continue }
            emit(threadId, replyItem(threadId, run: run, text: written, done: false))
            do { try await Task.sleep(for: interval) } catch { return }
        }
        guard !Task.isCancelled else { return }
        replies[threadId] = nil
        end(threadId, run: run, status: .completed, reply: text)
    }

    /// Ends `run`: the reply's final item when it finished, the run's last
    /// state, and the chat list's row.
    private func end(_ threadId: String, run: String, status: T3RunStatus, reply: String?) {
        guard let record = thread(threadId), var ended = record.projection.runs.first(where: { $0.id == run }),
              ended.completedAt == nil else { return }
        let now = T3FixtureRecipe.time(minute: 31 + ended.ordinal)
        if let reply { emit(threadId, replyItem(threadId, run: run, text: reply, done: true)) }
        ended.status = status
        ended.completedAt = now
        emit(threadId, .runUpdated(.init(id: "event:\(run):\(status.rawValue)", occurredAt: now, payload: ended, runId: run,
                                         threadId: threadId, type: "run.updated")))
        if var shell = recipe.shell.threads.first(where: { $0.id == threadId }) {
            let said = reply ?? shell.latestVisibleMessage?.text ?? ""
            shell = T3FixtureRecipe.finished(shell, reply: said, minute: 31 + ended.ordinal)
            if reply == nil { shell.status = .interrupted }
            else { shell.latestVisibleMessage?.id = "message:\(run):reply" }
            // The owner is looking at this chat: its reply is read.
            shell.lastVisitedAt = now
            try? updateThread(shell)
        }
        startNextQueued(threadId)
    }

    // MARK: Queue

    /// `queue_after_active`: the message and a queued run behind the running one.
    private func enqueue(_ message: T3CommandMessageDispatch) {
        let threadId = message.threadId
        guard let projection = thread(threadId)?.projection else { return }
        let ordinal = (projection.runs.map(\.ordinal).max() ?? 0) + 1
        let run = "run:\(threadId):\(ordinal)", now = T3FixtureRecipe.time(minute: 30 + ordinal)
        let position = (T3Queue.queuedRuns(projection).compactMap(\.queuePosition).max() ?? 0) + 1
        emit(threadId, .messageUpdated(.init(id: "event:\(run):message", occurredAt: now, payload: T3ConversationMessage(
            attachments: message.attachments, createdAt: now, createdBy: .user, creationSource: message.creationSource,
            id: message.messageId, role: .user, runId: run, streaming: false, text: message.text, threadId: threadId,
            updatedAt: now), runId: run, threadId: threadId, type: "message.updated")))
        emit(threadId, .runCreated(.init(id: "event:\(run):created", occurredAt: now, payload: T3Run(
            id: run, modelSelection: projection.thread.modelSelection, ordinal: ordinal,
            providerInstanceId: projection.thread.providerInstanceId, queuePosition: position, requestedAt: now,
            status: .queued, threadId: threadId, userMessageId: message.messageId),
            runId: run, threadId: threadId, type: "run.created")))
    }

    /// A queue command as T3's orchestrator applies it
    /// (apps/server/src/orchestration-v2/Orchestrator.ts at t3code@24e77473).
    /// Returns T3's refusal, or nil when applied.
    private func changeQueue(_ command: T3Command) -> String? {
        let threadId: String, runId: String
        switch command {
        case .queuedRunEdit(let edit): (threadId, runId) = (edit.threadId, edit.runId)
        case .queuedRunCancel(let cancel): (threadId, runId) = (cancel.threadId, cancel.runId)
        case .queuedRunReorder(let reorder): (threadId, runId) = (reorder.threadId, reorder.runId)
        case .queuedMessagePromoteToSteer(let promote): (threadId, runId) = (promote.threadId, promote.queuedRunId)
        default: return "Unsupported command."
        }
        queueCommands.append(command)
        guard let projection = thread(threadId)?.projection,
              let run = projection.runs.first(where: { $0.id == runId && $0.status == .queued }) else {
            return "Run \(runId) is not queued."
        }
        let now = T3FixtureRecipe.time(minute: 50 + queueCommands.count)
        func update(_ changed: T3Run, _ suffix: String) {
            emit(threadId, .runUpdated(.init(id: "event:\(changed.id):\(suffix):\(queueCommands.count)", occurredAt: now,
                                             payload: changed, runId: changed.id, threadId: threadId, type: "run.updated")))
        }
        switch command {
        case .queuedRunEdit(let edit):
            guard !edit.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return "Queued run \(runId) cannot be edited to an empty message."
            }
            guard var message = projection.messages.first(where: { $0.id == run.userMessageId }) else {
                return "Queued run \(runId) has no user message."
            }
            message.text = edit.text
            message.updatedAt = now
            emit(threadId, .messageUpdated(.init(id: "event:\(message.id):edited:\(queueCommands.count)", occurredAt: now,
                                                 payload: message, runId: runId, threadId: threadId, type: "message.updated")))
        case .queuedRunCancel:
            var cancelled = run
            cancelled.status = .cancelled; cancelled.queuePosition = nil; cancelled.completedAt = now
            update(cancelled, "cancelled")
        case .queuedRunReorder(let reorder):
            let queued = T3Queue.queuedRuns(projection)
            let without = queued.filter { $0.id != runId }
            let index = reorder.beforeRunId.map { before in without.firstIndex { $0.id == before } ?? -1 } ?? without.count
            guard index >= 0 else { return "Queue target \(reorder.beforeRunId ?? "") is not queued." }
            var order = without
            order.insert(run, at: index)
            for (position, var queuedRun) in order.enumerated() where queuedRun.queuePosition != position + 1 {
                queuedRun.queuePosition = position + 1
                update(queuedRun, "position-\(position + 1)")
            }
        case .queuedMessagePromoteToSteer(let promote):
            guard let target = T3Queue.activeRun(projection), target.id == promote.targetRunId, target.status == .running else {
                return "Run \(promote.targetRunId) is not running."
            }
            guard var message = projection.messages.first(where: { $0.id == run.userMessageId }) else {
                return "Queued run \(runId) is missing message or execution state."
            }
            var cancelled = run
            cancelled.status = .cancelled; cancelled.queuePosition = nil; cancelled.completedAt = now
            update(cancelled, "promoted")
            message.runId = target.id
            message.updatedAt = now
            emit(threadId, .messageUpdated(.init(id: "event:\(message.id):steer", occurredAt: now, payload: message,
                                                 runId: target.id, threadId: threadId, type: "message.updated")))
            // After the running turn's items so far.
            let ordinal = target.ordinal * 10 + 5
            emit(threadId, .turnItemUpdated(.init(id: "event:\(message.id):steer-item", occurredAt: now, payload: .userMessage(T3TurnItemUserMessage(
                attachments: message.attachments, completedAt: now, createdBy: .user, creationSource: message.creationSource,
                id: "item:" + message.id, inputIntent: .promotedQueuedToSteer, messageId: message.id, ordinal: ordinal,
                runId: target.id, startedAt: now, status: .completed, text: message.text, threadId: threadId,
                type: "user_message", updatedAt: now)), runId: target.id, threadId: threadId, type: "turn-item.updated")))
        default: break
        }
        return nil
    }

    /// The queue commands received, in order (applied or refused).
    private(set) public var queueCommands: [T3Command] = []

    /// Stop with `holdQueue`: queued runs wait until the owner starts them.
    private func holdQueue(_ threadId: String) {
        guard let projection = thread(threadId)?.projection else { return }
        let now = T3FixtureRecipe.time(minute: 49)
        for var run in T3Queue.queuedRuns(projection) where run.queueHeld != true {
            run.queueHeld = true
            emit(threadId, .runUpdated(.init(id: "event:\(run.id):held", occurredAt: now, payload: run, runId: run.id,
                                             threadId: threadId, type: "run.updated")))
        }
    }

    /// The next queued run starts when the one before it ends, unless held.
    private func startNextQueued(_ threadId: String) {
        guard let projection = thread(threadId)?.projection, T3Queue.activeRun(projection) == nil,
              var next = T3Queue.queuedRuns(projection).first, next.queueHeld != true,
              let message = projection.messages.first(where: { $0.id == next.userMessageId }) else { return }
        let now = T3FixtureRecipe.time(minute: 30 + next.ordinal)
        next.status = .running; next.startedAt = now; next.queuePosition = nil
        emit(threadId, .runUpdated(.init(id: "event:\(next.id):started", occurredAt: now, payload: next, runId: next.id,
                                         threadId: threadId, type: "run.updated")))
        emit(threadId, .turnItemUpdated(.init(id: "event:\(next.id):user-item", occurredAt: now, payload: .userMessage(T3TurnItemUserMessage(
            attachments: message.attachments, completedAt: now, createdBy: .user, creationSource: message.creationSource,
            id: "item:" + message.id, inputIntent: .queuedTurn, messageId: message.id, ordinal: next.ordinal * 10,
            runId: next.id, startedAt: now, status: .completed, text: message.text, threadId: threadId, type: "user_message",
            updatedAt: now)), runId: next.id, threadId: threadId, type: "turn-item.updated")))
        if var shell = recipe.shell.threads.first(where: { $0.id == threadId }) {
            shell.status = .running; shell.activeRunId = next.id; shell.latestRunId = next.id
            shell.activityRunStatus = .running; shell.activityRunStartedAt = now; shell.latestRunCompletedAt = nil
            try? updateThread(shell)
        }
        let text = recipe.replyText, interval = recipe.replyInterval, run = next.id
        replies[threadId]?.cancel()
        replies[threadId] = Task { await self.streamReply(threadId, run: run, text: text, interval: interval) }
    }

    // MARK: scheduledTasks.*

    /// The scheduled tasks T3 keeps now.
    public var scheduledTasks: [T3ScheduledTasks.Task] { taskBook.tasks }

    /// The server's clock for scheduled tasks: a fixed start, a minute on for each change.
    private func scheduledNow() -> Date {
        scheduledChanges += 1
        return Date(timeIntervalSince1970: 1_893_459_600 + Double(scheduledChanges) * 60) // 2030-01-01T01:00:00Z
    }

    /// Every open `scheduledTasks.subscribe` gets the whole list again, as T3 sends it after a change.
    private func pushScheduledTasks() {
        let list = taskBook.listJSON()
        for entry in open.values {
            for (id, streamTag) in entry.streams where streamTag == T3ScheduledTasks.subscribeTag {
                entry.connection.deliver(Self.chunk(id: id, values: [list]))
            }
        }
    }

    /// The runs `runNow` started end (failed with `error` when given), and the list says so.
    public func finishScheduledRuns(error: String? = nil) {
        for task in taskBook.tasks where task.isRunning { taskBook.finishRun(task.id, error: error) }
        pushScheduledTasks()
    }

    private func scheduledTasksCall(id: String, tag: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        func failure(_ message: String, taskId: String? = nil) {
            var error: [String: Any] = ["_tag": "ScheduledTaskError", "message": message]
            if let taskId { error["taskId"] = taskId }
            let json = (try? JSONSerialization.data(withJSONObject: error)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(json)}]}"#))
        }
        func success(_ value: some Encodable) {
            let json = (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "null"
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(json)}"#))
            pushScheduledTasks()
        }
        if tag == T3ScheduledTasks.subscribeTag {
            if scheduledListFailures > 0 {
                scheduledListFailures -= 1
                return failure("Could not list schedule tasks.")
            }
            open[ObjectIdentifier(connection)]?.streams[id] = tag
            connection.deliver(Self.chunk(id: id, values: [taskBook.listJSON()]))
            return
        }
        if let refusal = recipe.scheduledTaskRefusals[tag] { return failure(refusal, taskId: payload["id"] as? String) }
        let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
        do {
            switch tag {
            case T3ScheduledTasks.upsertTag: success(T3ScheduledTasks.Changed(task: try taskBook.upsert(data, now: scheduledNow())))
            case T3ScheduledTasks.setEnabledTag: success(T3ScheduledTasks.Changed(task: try taskBook.setEnabled(data, now: scheduledNow())))
            case T3ScheduledTasks.runNowTag: success(T3ScheduledTasks.Changed(task: try taskBook.runNow(data, now: scheduledNow())))
            default: success(try taskBook.delete(data))
            }
        } catch let refusal as T3ScheduledTaskBook.Refusal {
            failure(refusal.message, taskId: refusal.taskId)
        } catch {
            failure("Could not save schedule task.")
        }
    }

    static func chunk(id: String, values: [Data]) -> String {
        let list = values.map { String(decoding: $0, as: UTF8.self) }.joined(separator: ",")
        return #"{"_tag":"Chunk","requestId":\#(quoted(id)),"values":[\#(list)]}"#
    }

    static func exit(id: String, exit: String) -> String {
        #"{"_tag":"Exit","requestId":\#(quoted(id)),"exit":\#(exit)}"#
    }

    private static func quoted(_ value: String) -> String {
        String(decoding: (try? JSONEncoder().encode(value)) ?? Data("\"\"".utf8), as: UTF8.self)
    }
}

// MARK: Thread actions, Projects, folders and search

extension T3ScriptedServer {
    /// A shell thread, live or archived, and where it is.
    private func shellThread(_ id: String) -> (thread: T3ThreadShell, archived: Bool)? {
        if let thread = recipe.shell.threads.first(where: { $0.id == id }) { return (thread, false) }
        if let thread = recipe.shell.archivedThreads.first(where: { $0.id == id }) { return (thread, true) }
        return nil
    }

    /// Puts `thread` in the live list or the archive and pushes `thread.updated` there.
    private func place(_ thread: T3ThreadShell, archived: Bool) {
        shellSequence += 1
        recipe.shell.snapshotSequence = shellSequence
        recipe.shell.threads.removeAll { $0.id == thread.id }
        recipe.shell.archivedThreads.removeAll { $0.id == thread.id }
        if archived { recipe.shell.archivedThreads.append(thread) } else { recipe.shell.threads.append(thread) }
        try? push(Self.shellTag, item: T3ShellStreamItem.threadUpdated(.init(
            kind: "thread.updated", location: archived ? .archive : .active, sequence: shellSequence, thread: thread)))
    }

    /// T3's thread commands as its orchestrator applies them to the shell
    /// (and, for a rollback, to the thread's history). Returns T3's refusal, if any.
    func threadAction(_ command: T3Command) -> String? {
        let now = T3FixtureRecipe.time(minute: 50 + threadActions.count)
        threadActions.append(command)
        func change(_ id: String, _ edit: (inout T3ThreadShell) -> Void) -> String? {
            guard var (thread, archived) = shellThread(id) else { return "Thread \(id) was not found." }
            edit(&thread)
            place(thread, archived: archived)
            return nil
        }
        switch command {
        case .threadMetadataUpdate(let update):
            return change(update.threadId) { if let title = update.title { $0.title = title } }
        case .threadPin(let pin):
            return change(pin.threadId) { $0.pinnedAt = now }
        case .threadUnpin(let unpin):
            return change(unpin.threadId) { $0.pinnedAt = nil }
        case .threadMarkUnread(let mark):
            return change(mark.threadId) { $0.lastVisitedAt = nil }
        case .threadModelSelectionSet(let set):
            // The thread's next run uses the model; its provider stays.
            threads[set.threadId]?.projection.thread.modelSelection = set.modelSelection
            return change(set.threadId) { $0.modelSelection = set.modelSelection }
        case .providerSwitch(let move):
            // The thread moves to the other provider instance, on the model it named.
            guard case .string(let instance) = move.modelSelection.instanceId else { return "Unsupported command." }
            threads[move.threadId]?.projection.thread.providerInstanceId = instance
            threads[move.threadId]?.projection.thread.modelSelection = move.modelSelection
            return change(move.threadId) { $0.providerInstanceId = instance; $0.modelSelection = move.modelSelection }
        case .threadSettle(let settle):
            // T3 settles a thread whatever its pin; the shelf comes first in every client.
            return change(settle.threadId) { $0.settledOverride = .settled; $0.settledAt = now }
        case .threadUnsettle(let unsettle):
            return change(unsettle.threadId) { $0.settledOverride = .active; $0.settledAt = nil; $0.unsettledAt = now }
        case .threadSnooze(let snooze):
            return change(snooze.threadId) { $0.snoozedUntil = snooze.snoozedUntil; $0.snoozedAt = now }
        case .threadUnsnooze(let unsnooze):
            return change(unsnooze.threadId) { $0.snoozedUntil = nil; $0.snoozedAt = nil }
        case .threadArchive(let archive):
            guard var (thread, _) = shellThread(archive.threadId) else { return "Thread \(archive.threadId) was not found." }
            thread.archivedAt = now
            place(thread, archived: true)
        case .threadUnarchive(let unarchive):
            guard var (thread, _) = shellThread(unarchive.threadId) else { return "Thread \(unarchive.threadId) was not found." }
            thread.archivedAt = nil
            place(thread, archived: false)
        case .threadDelete(let delete):
            guard shellThread(delete.threadId) != nil else { return "Thread \(delete.threadId) was not found." }
            if let refusal = recipe.deleteRefusalOnce {
                recipe.deleteRefusalOnce = nil
                return refusal
            }
            removeThreads([delete.threadId])
        case .threadFork(let fork):
            guard var (thread, _) = shellThread(fork.sourceThreadId) else { return "Thread \(fork.sourceThreadId) was not found." }
            guard shellThread(fork.targetThreadId) == nil else { return nil }
            thread.id = fork.targetThreadId
            thread.title = fork.title ?? thread.title
            thread.createdAt = now; thread.updatedAt = now
            thread.pinnedAt = nil; thread.archivedAt = nil
            thread.lastVisitedAt = now
            place(thread, archived: false)
        case .checkpointRollback(let rollback):
            return rollBack(rollback)
        case .threadCreate(let create):
            // T3 takes a repeated create of the same thread as done.
            guard shellThread(create.threadId) == nil else { return nil }
            guard recipe.shell.projects.contains(where: { $0.id == create.projectId }) else { return "Project \(create.projectId) was not found." }
            var thread = T3FixtureRecipe.thread(create.threadId, create.projectId, create.title, minute: 50 + threadActions.count, reply: "")
            let provider: String
            if case .string(let instance) = create.modelSelection.instanceId { provider = instance } else { provider = thread.providerInstanceId }
            thread.modelSelection = create.modelSelection
            thread.providerInstanceId = provider
            thread.providerInstanceHistory = [provider]
            thread.runtimeMode = create.runtimeMode
            thread.interactionMode = create.interactionMode
            thread.branch = create.branch
            thread.worktreePath = create.worktreePath
            // A new chat: no runs, messages or items yet.
            thread.itemCount = 0; thread.visibleItemCount = 0
            thread.latestRunId = nil; thread.latestRunRequestedAt = nil; thread.latestRunStartedAt = nil; thread.latestRunCompletedAt = nil
            thread.latestUserAuthoredMessageAt = nil; thread.latestUserMessageAt = nil; thread.latestVisibleMessage = nil
            thread.createdAt = now; thread.updatedAt = now; thread.lastVisitedAt = now
            var projection = T3FixtureRecipe.turnsProjection(thread)
            projection.runs = []; projection.messages = []; projection.turnItems = []; projection.visibleTurnItems = []
            projection.checkpoints = T3FixtureRecipe.checkpoints(thread.id, runs: [], at: now)
            threads[thread.id] = ThreadRecord(projection: projection, snapshotSequence: shellSequence)
            place(thread, archived: false)
        default:
            break
        }
        return nil
    }

    /// `checkpoint.rollback`: the thread keeps the runs up to the checkpoint's
    /// and loses the rest; open thread streams get the shortened history.
    private func rollBack(_ rollback: T3CommandCheckpointRollback) -> String? {
        guard var record = threadRecord(rollback.threadId),
              let checkpoint = record.projection.checkpoints.first(where: { $0.id == rollback.checkpointId }) else {
            return "Checkpoint \(rollback.checkpointId) was not found."
        }
        guard checkpoint.scopeId == rollback.scopeId else { return "Checkpoint \(rollback.checkpointId) belongs to another scope." }
        let kept = checkpoint.appRunOrdinal ?? 0
        var projection = record.projection
        let dropped = Set(projection.runs.filter { $0.ordinal > kept }.map(\.id))
        projection.runs.removeAll { dropped.contains($0.id) }
        projection.messages.removeAll { $0.runId.map(dropped.contains) == true }
        projection.turnItems.removeAll { $0.runId.map(dropped.contains) == true }
        projection.visibleTurnItems.removeAll { $0.item.runId.map(dropped.contains) == true }
        projection.checkpoints.removeAll { ($0.appRunOrdinal ?? 0) > kept }
        record.projection = projection
        shellSequence += 1
        recipe.shell.snapshotSequence = shellSequence
        replaceThreadRecord(rollback.threadId, projection: projection, sequence: shellSequence)
        if let item = try? JSONEncoder().encode(T3ThreadStreamItem.snapshot(.init(kind: "snapshot", projection: projection,
                                                                                    snapshotSequence: shellSequence))) {
            deliverToThread(rollback.threadId, item)
        }
        if var (thread, archived) = shellThread(rollback.threadId) {
            let last = projection.turnItems.last { if case .assistantMessage = $0 { true } else { false } }
            if case .assistantMessage(let reply)? = last {
                thread.latestVisibleMessage?.text = reply.text
            } else {
                thread.latestVisibleMessage = nil
            }
            thread.itemCount = projection.turnItems.count
            place(thread, archived: archived)
        }
        return nil
    }

    /// Removes threads from the shell and tells every chat list.
    private func removeThreads(_ ids: [String]) {
        for id in ids {
            shellSequence += 1
            recipe.shell.snapshotSequence = shellSequence
            recipe.shell.threads.removeAll { $0.id == id }
            recipe.shell.archivedThreads.removeAll { $0.id == id }
            try? push(Self.shellTag, item: T3ShellStreamItem.threadRemoved(.init(
                kind: "thread.removed", location: .active, sequence: shellSequence, threadId: id)))
        }
    }

    // MARK: projects.mutate, filesystem.browse, search, archive

    func projectsCall(id: String, tag: String, payload: [String: Any], on connection: T3ScriptedConnection) {
        projectCalls.append(tag + " " + ((payload["type"] as? String) ?? (payload["partialPath"] as? String) ?? (payload["query"] as? String) ?? ""))
        func success(_ value: some Encodable) {
            let json = (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "null"
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Success","value":\#(json)}"#))
        }
        func failure(_ error: [String: Any]) {
            let json = (try? JSONSerialization.data(withJSONObject: error)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
            connection.deliver(Self.exit(id: id, exit: #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(json)}]}"#))
        }
        switch tag {
        case T3ProjectMutation.tag:
            let commandId = payload["commandId"] as? String ?? ""
            let projectId = payload["projectId"] as? String ?? ""
            let now = T3FixtureRecipe.time(minute: 50 + projectCalls.count)
            func refuse(_ message: String) { failure(["_tag": "ProjectMutationError", "commandId": commandId, "message": message]) }
            switch payload["type"] as? String {
            case "project.create":
                let root = payload["workspaceRoot"] as? String ?? ""
                guard !recipe.shell.projects.contains(where: { $0.id == projectId }) else { return refuse("Project \(projectId) already exists.") }
                guard !recipe.shell.projects.contains(where: { $0.workspaceRoot == root }) else { return refuse("This folder is already a Project.") }
                guard payload["createWorkspaceRootIfMissing"] as? Bool == true || T3ProjectsRecipe.folders[root] != nil else {
                    return refuse("The folder \(root) doesn't exist.")
                }
                let project = T3ProjectShell(createdAt: now, id: projectId, scripts: [], title: payload["title"] as? String ?? "",
                                             updatedAt: now, workspaceRoot: root)
                // As T3 does: the answer first, then the chat list refreshed for the new folder's
                // repository (a `snapshot` naming its root, which adds no row), then the Project's own delta.
                let sequence = recordProject(project)
                success(project)
                var refreshed = recipe.shell
                refreshed.projects = [project]; refreshed.threads = []; refreshed.archivedThreads = []
                try? push(Self.shellTag, item: T3ShellStreamItem.snapshot(.init(kind: "snapshot", resolvedRepositoryIdentityRoots: [root],
                                                                                snapshot: refreshed)))
                Task {
                    try? await Task.sleep(for: Self.createdProjectDeltaDelay)
                    self.pushProjectDelta(project, sequence: sequence)
                }
            case "project.update":
                guard var project = recipe.shell.projects.first(where: { $0.id == projectId }) else { return refuse("Project \(projectId) was not found.") }
                if let title = payload["title"] as? String { project.title = title }
                if let root = payload["workspaceRoot"] as? String { project.workspaceRoot = root }
                if let pinned = payload["pinned"] as? Bool { project.pinnedAt = pinned ? now : nil }
                if let archived = payload["archived"] as? Bool { project.archivedAt = archived ? now : nil }
                // Settings, as T3 keeps them: a null clears the field.
                func decoded<Value: Decodable>(_ key: String, as type: Value.Type) -> Value? {
                    guard let value = payload[key], !(value is NSNull),
                          let data = try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed) else { return nil }
                    return try? JSONDecoder().decode(Value.self, from: data)
                }
                if payload.keys.contains("projectIcon") { project.projectIcon = decoded("projectIcon", as: T3ReceivedProjectIcon.self) }
                if let scripts = decoded("scripts", as: [T3ProjectScript].self) { project.scripts = scripts }
                if payload.keys.contains("defaultThreadEnvMode") { project.defaultThreadEnvMode = decoded("defaultThreadEnvMode", as: T3ThreadEnvMode.self) }
                if let autoPull = payload["autoPull"] as? Bool { project.autoPull = autoPull }
                project.updatedAt = now
                pushProject(project)
                success(project)
            case "project.delete":
                guard let project = recipe.shell.projects.first(where: { $0.id == projectId }) else { return refuse("Project \(projectId) was not found.") }
                let owned = (recipe.shell.threads + recipe.shell.archivedThreads).filter { $0.projectId == projectId }.map(\.id)
                guard owned.isEmpty || payload["force"] as? Bool == true else { return refuse("Project \(project.title) still has threads.") }
                removeThreads(owned)
                shellSequence += 1
                recipe.shell.snapshotSequence = shellSequence
                recipe.shell.projects.removeAll { $0.id == projectId }
                try? push(Self.shellTag, item: T3ShellStreamItem.projectRemoved(.init(kind: "project.removed", projectId: projectId,
                                                                                      sequence: shellSequence)))
                success(project)
            default:
                refuse("Unknown project mutation.")
            }
        case T3VcsRefs.tag:
            success(T3ProjectsRecipe.refs(root: payload["cwd"] as? String ?? T3ProjectsRecipe.home))
        case T3FolderBrowse.tag:
            var partial = payload["partialPath"] as? String ?? ""
            if partial.hasPrefix("~") { partial = T3ProjectsRecipe.home + partial.dropFirst() }
            let folder = partial.count > 1 && partial.hasSuffix("/") ? String(partial.dropLast()) : partial
            guard let names = T3ProjectsRecipe.folders[folder] else {
                return failure(["_tag": "FilesystemBrowseError", "partialPath": payload["partialPath"] as? String ?? "",
                                "failure": "read_directory_failed", "pathMissing": true,
                                "message": "The folder \(folder) doesn't exist."])
            }
            success(T3JSON.object(["parentPath": .string(folder), "entries": .array(names.map {
                .object(["name": .string($0), "fullPath": .string(folder + "/" + $0)])
            })]))
        case T3ThreadSearch.tag:
            let query = (payload["query"] as? String ?? "").lowercased()
            var matches: [T3JSON] = []
            for thread in recipe.shell.threads + recipe.shell.archivedThreads where !query.isEmpty {
                guard let projection = threadRecord(thread.id)?.projection else { continue }
                for message in projection.messages where message.text.lowercased().contains(query) {
                    matches.append(Self.match(thread, source: "user", text: message.text, id: message.id, at: message.createdAt))
                }
                for case .assistantMessage(let reply) in projection.turnItems where reply.text.lowercased().contains(query) {
                    matches.append(Self.match(thread, source: "assistant", text: reply.text, id: reply.messageId, at: reply.updatedAt))
                }
            }
            // A query `bulk<N>` also matches N generated messages in the first thread, so a scenario
            // can seed more matches than T3's limit.
            if query.hasPrefix("bulk"), let count = Int(query.dropFirst(4)), let thread = recipe.shell.threads.first {
                for index in 0..<count {
                    matches.append(Self.match(thread, source: "user", text: "\(query) message number \(index + 1)",
                                              id: "bulk-\(index + 1)", at: thread.updatedAt))
                }
            }
            // T3 returns its best matches up to the asked limit.
            let limit = payload["limit"] as? Int ?? matches.count
            success(T3JSON.object(["matches": .array(Array(matches.prefix(limit)))]))
        default: // orchestration.getArchivedShellSnapshot
            success(T3ArchivedShellSnapshot(projects: recipe.shell.projects, schemaVersion: recipe.shell.schemaVersion,
                                            snapshotSequence: shellSequence, threads: recipe.shell.archivedThreads))
        }
    }

    private static func match(_ thread: T3ThreadShell, source: String, text: String, id: String, at: String) -> T3JSON {
        .object(["threadId": .string(thread.id), "projectId": .string(thread.projectId), "source": .string(source),
                 "snippet": .string(String(text.prefix(240))), "messageCreatedAt": .string(at), "messageId": .string(id)])
    }

    /// Adds or replaces a Project and pushes `project.updated`.
    func pushProject(_ project: T3ProjectShell) {
        pushProjectDelta(project, sequence: recordProject(project))
    }

    /// How long after `project.create`'s answer the new Project's delta reaches the chat list.
    static let createdProjectDeltaDelay: Duration = .milliseconds(500)

    /// Takes the Project into the server's list; returns the sequence its delta carries.
    private func recordProject(_ project: T3ProjectShell) -> Int {
        shellSequence += 1
        recipe.shell.snapshotSequence = shellSequence
        if let index = recipe.shell.projects.firstIndex(where: { $0.id == project.id }) { recipe.shell.projects[index] = project }
        else { recipe.shell.projects.append(project) }
        return shellSequence
    }

    private func pushProjectDelta(_ project: T3ProjectShell, sequence: Int) {
        try? push(Self.shellTag, item: T3ShellStreamItem.projectUpdated(.init(kind: "project.updated", project: project, sequence: sequence)))
    }
}

#endif

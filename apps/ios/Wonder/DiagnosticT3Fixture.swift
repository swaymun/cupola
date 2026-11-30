#if WONDER_DIAGNOSTICS
import CryptoKit
import UniformTypeIdentifiers
import SwiftUI
import WonderPairing

/// Diagnostics only: a scripted T3 server in place of the sealed `t3.socket`,
/// selected per scenario. `launch --fixture t3-scripted --arg INGREDIENTS`
/// serves `T3FixtureRecipe(names:)` (for example `projects,chats,running-turn`;
/// `all` or no value serves every ingredient). Pass the fixture last so its
/// value follows it. An unknown ingredient shows an error instead of less state.
///
/// Area units take `pipe` where the app builds its T3 client, so their screens
/// run on the same recipes; `wonderctl signal t3-finish-turn` finishes the
/// running-turn chat with a live `thread.updated`.
@MainActor enum DiagnosticT3Fixture {
    static let flag = "-diagnostics-t3-scripted"
    static var requested: Bool { ProcessInfo.processInfo.arguments.contains(flag) }
    /// Set once the Chats list has dropped the open Projects remembered from an earlier launch.
    static var expansionForgotten = false
    /// A route-era chat fixture (`subagent-fixture` and the fixtures built on
    /// it) without `t3-scripted`: its computer is a current Cupola, so its
    /// chats come from the scripted server, with one Project chat at the
    /// address those fixtures open (`fixture-parent`). Their other routes
    /// (computer, terminal, simulators, voice, usage) keep their transport.
    static var routeEraChats: Bool {
        !requested && ProcessInfo.processInfo.arguments.contains("-diagnostics-subagent-fixture")
            && !ProcessInfo.processInfo.arguments.contains("-diagnostics-older-host")
    }

    /// `-diagnostics-acp-agents-open` (with `t3-wire`): the app opens on
    /// Settings' ACP agents page for the `acp-registry` ingredient, so
    /// `wonderctl preview` captures it without navigation.
    static let acpAgentsOpenFlag = "-diagnostics-acp-agents-open"
    static var acpAgentsOpen: Bool { ProcessInfo.processInfo.arguments.contains(acpAgentsOpenFlag) }

    /// `-diagnostics-t3-providers-open` / `-diagnostics-t3-provider-page-open`
    /// (with `t3-wire`): the app opens on Settings' Providers list, or on
    /// Claude's provider page, for the `providers` ingredient (previews).
    static let providersOpenFlag = "-diagnostics-t3-providers-open"
    static let providerPageOpenFlag = "-diagnostics-t3-provider-page-open"
    static var providersOpen: Bool { ProcessInfo.processInfo.arguments.contains(providersOpenFlag) }
    static var providerPageOpen: Bool { ProcessInfo.processInfo.arguments.contains(providerPageOpenFlag) }
    /// `-diagnostics-t3-new-chats-open` / `-diagnostics-t3-keep-working-open`
    /// (with `t3-wire`): the app opens on Settings › Agents › New chats or
    /// Keep working, read from the scripted server's T3 settings (previews).
    static let newChatsOpenFlag = "-diagnostics-t3-new-chats-open"
    static let keepWorkingOpenFlag = "-diagnostics-t3-keep-working-open"
    static var newChatsOpen: Bool { ProcessInfo.processInfo.arguments.contains(newChatsOpenFlag) }
    static var keepWorkingOpen: Bool { ProcessInfo.processInfo.arguments.contains(keepWorkingOpenFlag) }
    /// `-diagnostics-t3-archive-open` (with `t3-wire`): the app opens on
    /// Settings › Archive for the `shelves` ingredient's archived chats (previews).
    static let archiveOpenFlag = "-diagnostics-t3-archive-open"
    static var archiveOpen: Bool { ProcessInfo.processInfo.arguments.contains(archiveOpenFlag) }
    /// `-diagnostics-t3-sidebar-shelves` (with `t3-wire`): the Chats list of
    /// working, waiting, finished and settled chats (previews, which pass no fixture value).
    static let sidebarShelvesFlag = "-diagnostics-t3-sidebar-shelves"
    /// `-diagnostics-t3-sidebar-snoozed` (with `t3-wire`): the same list with a
    /// snoozed chat and 120 older settled chats T3 sends a page at a time (previews).
    static let sidebarSnoozedFlag = "-diagnostics-t3-sidebar-snoozed"
    static var opensPage: Bool { acpAgentsOpen || providersOpen || providerPageOpen || newChatsOpen || keepWorkingOpen || archiveOpen }

    static let ingredientNames: String = {
        // `-diagnostics-t3-diffs`: the chat they open has two turns that changed files, and its branch to review.
        // `-diagnostics-project-actions`: the chat they open starts with a desktop paste and a code reply.
        // `project-subagents`: the chat's agent has two tasks running (`agent-tasks`).
        // `project-files-send`: T3 lists, searches and reads the chat's folder (`files`).
        if routeEraChats {
            let arguments = ProcessInfo.processInfo.arguments
            let base = arguments.contains("-diagnostics-t3-diffs") ? "projects,chats,fixture-parent,diffs"
                : DiagnosticSubagentFixture.projectActionsFixture ? "projects,chats,fixture-parent,pasted-code"
                : DiagnosticSubagentFixture.projectSubagentFixture ? "projects,chats,fixture-parent,agent-tasks" : "projects,chats,fixture-parent"
            return DiagnosticSubagentFixture.projectFilesSendFixture ? base + ",files" : base
        }
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains(acpAgentsOpenFlag) { return "projects,chats,acp-registry" }
        if [providersOpenFlag, providerPageOpenFlag, newChatsOpenFlag, keepWorkingOpenFlag].contains(where: arguments.contains) {
            return "projects,chats,providers"
        }
        if arguments.contains(sidebarSnoozedFlag) { return "projects,chats,running-turn,approval,shelves,many-settled" }
        if arguments.contains(archiveOpenFlag) || arguments.contains(sidebarShelvesFlag) {
            return "projects,chats,running-turn,approval,shelves"
        }
        guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count,
              !arguments[index + 1].hasPrefix("-") else { return "all" }
        return arguments[index + 1]
    }()

    /// `--fixture t3-providers` (with a route-era fixture): the computer's T3
    /// also lists Claude, Codex and OpenCode (`T3ProviderStates`) in the state
    /// the scenario's other fixtures describe, so Settings › Agents › Providers
    /// opens T3's provider pages: Claude signed out or missing its saved model
    /// (`recovery-case`), the default-models and OpenCode long lists, providers
    /// still starting, Codex behind its newest version (`provider-versions`),
    /// Claude behind its newest with an update T3 can run (`provider-updates`).
    static let routeProvidersFlag = "-diagnostics-t3-providers"
    static var routeProviderStates: T3ProviderStates? {
        let arguments = ProcessInfo.processInfo.arguments
        // `usage-fixture`: T3 reports each provider's limits on its provider, so the
        // computer lists them with the limits the route-era usage flags describe.
        let usage = arguments.contains("-diagnostics-usage-fixture")
        guard routeEraChats, arguments.contains(routeProvidersFlag) || usage else { return nil }
        var states = T3ProviderStates()
        if usage {
            let ahead = arguments.contains("-diagnostics-usage-ahead")
            let live = arguments.contains("-diagnostics-usage-live-reset")
            let exhausted = arguments.contains("-diagnostics-usage-exhausted")
            states.claudeUsage = T3ProviderStates.usage(codex: false, exhausted: exhausted, ahead: ahead, live: live,
                                                        scopedExhausted: arguments.contains("-diagnostics-usage-scoped-exhausted"))
            states.codexUsage = T3ProviderStates.usage(codex: true, exhausted: exhausted, empty: arguments.contains("-diagnostics-usage-empty"),
                                                       weeklyOnly: arguments.contains("-diagnostics-usage-weekly-only"), ahead: ahead, live: live)
        }
        let recovery = DiagnosticSubagentFixture.recoveryCase
        if recovery == nil, DiagnosticSubagentFixture.defaultModelsFixture { states.claudeModels = T3ProviderStates.claudeDefaultModels }
        if recovery == "signed-out" { states.claudeSignedIn = false }
        // The saved default (Sonnet) is gone from the computer until `signal recovery-resolved`.
        if recovery == "model" { states.claudeModels.removeAll { $0.slug == "sonnet" } }
        if DiagnosticSubagentFixture.opencodeListFixture { states.openCodeModels = T3ProviderStates.openCodeLongList }
        states.starting = arguments.contains("-diagnostics-providers-starting")
        states.codexBehind = DiagnosticSubagentFixture.providerVersionsFixture
        states.claudeBehind = DiagnosticSubagentFixture.providerUpdatesFixture
        return states
    }

    static let recipe: T3FixtureRecipe? = {
        var recipe = T3FixtureRecipe(names: ingredientNames)
        if let states = routeProviderStates { recipe?.providerList = states.providers }
        // `send-claude`: the pinned chat runs on Claude Sonnet (the recovery
        // fixtures' saved model), as the route-era fixture's chat did.
        if routeEraChats, DiagnosticSubagentFixture.sendClaudeFixture,
           let index = recipe?.shell.threads.firstIndex(where: { $0.id == T3FixtureRecipe.IDs.fixtureParent }) {
            recipe?.shell.threads[index].modelSelection = T3ModelSelection(instanceId: .string("claudeAgent"), model: .string("sonnet")) // provider identity: fixture
            recipe?.shell.threads[index].providerInstanceId = "claudeAgent" // provider identity: fixture
            recipe?.shell.threads[index].providerInstanceHistory = ["claudeAgent"] // provider identity: fixture
        }
        // `project-pull-requests`: T3 linked the route fixture's three pull requests to the pinned chat
        // (`-diagnostics-pull-requests-attention`: #128's checks fail and #121 is a draft).
        if routeEraChats, DiagnosticSubagentFixture.projectPullRequestsFixture,
           let index = recipe?.shell.threads.firstIndex(where: { $0.id == T3FixtureRecipe.IDs.fixtureParent }) {
            recipe?.shell.threads[index].pullRequests = routePullRequests(
                attention: ProcessInfo.processInfo.arguments.contains("-diagnostics-pull-requests-attention"))
        }
        // `-diagnostics-delete-fail-once`: the first confirmed Delete is refused, as the route fixture's DELETE was.
        if routeEraChats, ProcessInfo.processInfo.arguments.contains("-diagnostics-delete-fail-once") {
            recipe?.deleteRefusalOnce = "Nothing was removed. Try again."
        }
        if ProcessInfo.processInfo.arguments.contains(scheduledRefusedFlag) {
            recipe?.scheduledTaskRefusals = [T3ScheduledTasks.runNowTag: "Schedule task is already running.",
                                             T3ScheduledTasks.deleteTag: "Could not delete schedule task."]
        }
        if ProcessInfo.processInfo.arguments.contains(scheduledListFailsFlag) { recipe?.scheduledTaskListFailures = 1 }
        // Slow enough for a scenario to see a reply partly written.
        if wire { recipe?.replyInterval = .milliseconds(350) }
        return recipe
    }()

    /// The route fixture's pull requests as T3 links them: an open one from
    /// the chat's branch, one it linked earlier and a closed one in another repository.
    static func routePullRequests(attention: Bool) -> [T3ThreadPullRequestLink] {
        func link(_ number: Int, _ repository: String, _ title: String, _ state: T3PullRequestState, draft: Bool = false,
                  checks: T3PullRequestChecksState?, minute: Int) -> T3ThreadPullRequestLink {
            let url = "https://github.com/\(repository)/pull/\(number)", at = T3FixtureRecipe.time(minute: minute)
            return T3ThreadPullRequestLink(host: "github.com", linkedAt: at, number: number, repository: repository,
                                           snapshot: T3ThreadPullRequestSnapshot(
                                               author: T3IssueActor(login: "fixture-dev"), baseBranch: "main", checksState: checks,
                                               headBranch: "feature/\(number)", isDraft: draft,
                                               mergedAt: state == .merged ? at : nil, state: state, syncedAt: at, title: title, updatedAt: at),
                                           source: .manual, url: url)
        }
        return [
            link(128, "example/wonder", "Show a thread's pull requests", .open, checks: attention ? .failing : .pending, minute: 20),
            link(121, "example/wonder", "Keep the composer above the keyboard", attention ? .open : .merged, draft: attention,
                 checks: .failing, minute: 12),
            link(7, "example/wonder-docs", "Document GitHub sign-in", .closed, checks: nil, minute: 4),
        ]
    }

    /// `-diagnostics-t3-wire` (with `t3-scripted`): the app's own shell runs on
    /// the scripted server through the connection's T3 switch, as it does on a
    /// computer that advertises `t3Socket`. `wonderctl signal t3-drop` ends
    /// every connection the way a network drop does.
    static let wireFlag = "-diagnostics-t3-wire"
    static var wire: Bool { requested && ProcessInfo.processInfo.arguments.contains(wireFlag) }
    static var wirePipe: (any T3Pipe)? {
        guard wire, let pipe else { return nil }
        if !watchingDrop {
            watchingDrop = true
            DiagnosticSubagentFixture.afterSignal("t3-drop") {
                Task { @MainActor in
                    await server?.dropConnections()
                    drops += 1
                }
            }
            // With `-diagnostics-mac-offline`, `signal mac-gone` stops Cupola on the scripted
            // computer (its stream ends, no new one opens, its routes refuse) and
            // `signal mac-back` starts it again. Nothing tells the app: it notices and
            // recovers by its own checks, as on a real computer.
            if DiagnosticSubagentFixture.macOfflineFixture, let started {
                DiagnosticSubagentFixture.afterSignal("mac-gone") {
                    started.pipe.failConnects(.closed)
                    Task { await started.server.dropConnections() }
                    DiagnosticSubagentFixture.afterSignal("mac-back") { started.pipe.failConnects(nil) }
                }
            }
        }
        return pipe
    }
    /// The fixture phone's paired key. The wire model signs with it through
    /// its signing identity, and the scripted server checks every answer
    /// against it as the host does, so a scenario proves the answer was signed.
    static let deviceKey = P256.Signing.PrivateKey()

    /// The wire pipe as the app's T3 client uses it: answers signed with the
    /// connection's identity, as `T3SocketPipe` signs them on a real computer.
    static func signingWirePipe(sign: @escaping T3ApprovalSigner.Sign, credential: Credential) -> (any T3Pipe)? {
        guard let base = wirePipe ?? (routeEraChats ? pipe : nil) else { return nil }
        if let server { Task { await server.requireSignedAnswers(.init(key: deviceKey.publicKey, credential: credential)) } }
        return DiagnosticT3SigningPipe(base: base, signer: T3ApprovalSigner(sign: sign), credential: credential)
    }
    private static var watchingDrop = false
    private(set) static var drops = 0
    /// The scripted server's request log, refreshed by `refreshRequests()`.
    private(set) static var requests: [[String: Any]] = []
    /// The sealed `http.request` with `upload` on the scripted computer
    /// (`T3ComposerRecipe.uploadAnswer`): chunks staged, the whole file checked.
    static var uploadSend: T3Upload.Send {
        { path, chunk, offset, total, sha256, contentType in
            T3ComposerRecipe.uploadAnswer(path: path, chunk: chunk, offset: offset, total: total, sha256: sha256, contentType: contentType)
        }
    }

    /// Files a signal stages in the open chat's composer through the Files
    /// picker's own path (`ConnectionModel.stage`):
    /// - `t3-attach-pdf`: Trip plan.pdf, a one-page PDF;
    /// - `t3-attach-notes`: Packing list.txt;
    /// - `t3-attach-busy`: Busy-once notes.txt, which the computer answers
    ///   `upload_busy` the first time (`T3ComposerRecipe.busyOncePrefix`);
    /// - `t3-attach-large`: Holiday.mp4 of 51 MiB, over T3's 50 MiB file limit;
    /// - `t3-attach-mislabeled`: Chart.gif whose bytes are not a GIF.
    static let attachSignals = ["t3-attach-pdf", "t3-attach-notes", "t3-attach-busy", "t3-attach-large", "t3-attach-mislabeled"]
    /// Stages each signalled file once, the pasted photo (`t3-composer-photo`) included.
    static func stageSignalled(_ model: ConnectionModel, staged: inout Set<String>) async {
        if DiagnosticSubagentFixture.signalled("t3-composer-photo"), staged.insert("t3-composer-photo").inserted {
            await stageComposerPhoto(model)
        }
        for signal in attachSignals where DiagnosticSubagentFixture.signalled(signal) && staged.insert(signal).inserted {
            await stageSignalledFile(signal, model: model)
        }
    }
    /// `-live-attach-signals` (Diagnostics builds, a paired computer, no fixture): the same
    /// signals stage their files in whichever chat is open, for a live check of the upload
    /// route where no picker can be driven. Not a `-diagnostics-` argument: those stand for a
    /// fixture computer, which is never asked over a sealed connection.
    static func watchLiveAttachSignals(_ library: ConnectionLibrary) async {
        guard ProcessInfo.processInfo.arguments.contains("-live-attach-signals") else { return }
        var staged = Set<String>()
        while !Task.isCancelled {
            if let saved = library.paired.first(where: { library.model(for: $0).visibleChat != nil }) {
                await stageSignalled(library.model(for: saved), staged: &staged)
            }
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
        }
    }
    static func stageSignalledFile(_ signal: String, model: ConnectionModel) async {
        guard let chat = model.visibleChat else { return }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("t3-attach-" + UUID().uuidString)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let name: String, data: Data
        switch signal {
        case "t3-attach-pdf":
            name = "Trip plan.pdf"
            data = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 300, height: 420)).pdfData { context in
                context.beginPage()
                ("Trip plan\n\nSaturday: market, then the coast path.\nSunday: open." as NSString)
                    .draw(in: CGRect(x: 24, y: 24, width: 252, height: 360), withAttributes: [.font: UIFont.systemFont(ofSize: 16)])
            }
        case "t3-attach-notes":
            name = "Packing list.txt"; data = Data("Boots\nRain jacket\nCamera\n".utf8)
        case "t3-attach-busy":
            name = T3ComposerRecipe.busyOncePrefix + " notes.txt"; data = Data("Sent on the second try.\n".utf8)
        case "t3-attach-large":
            name = "Holiday.mp4"
            var movie = Data([0, 0, 0, 24]) + Data("ftypmp42".utf8)
            movie.append(Data(count: 51 * 1024 * 1024 - movie.count))
            data = movie
        case "t3-attach-mislabeled":
            name = "Chart.gif"; data = Data("not a picture\n".utf8)
        default: return
        }
        let url = folder.appendingPathComponent(name)
        guard (try? data.write(to: url)) != nil else { return }
        await model.stage([url], chat: chat)
        try? FileManager.default.removeItem(at: folder)
    }

    /// `signal t3-composer-photo`: pastes a 1200-pixel noise PNG (several MB,
    /// far over one T3 frame) into the open chat's composer, as a paste would.
    static func stageComposerPhoto(_ model: ConnectionModel) async {
        guard let chat = model.visibleChat else { return }
        let side = 1200
        var pixels = [UInt8](repeating: 255, count: side * side * 4)
        var seed: UInt64 = 7
        for index in pixels.indices where index % 4 != 3 {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            pixels[index] = UInt8(truncatingIfNeeded: seed >> 33)
        }
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                                  provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent),
              let png = UIImage(cgImage: image).pngData() else { return }
        let item = NSItemProvider(item: png as NSData, typeIdentifier: UTType.png.identifier)
        item.suggestedName = "Garden.png"
        await model.stagePastedImages([item], chat: chat, scope: model.assignmentScope)
    }
    static func refreshRequests() async {
        guard let server else { return }
        requests = await server.requests.map { request in
            var entry: [String: Any] = ["tag": request.tag]
            if let payload = try? JSONSerialization.jsonObject(with: request.payload) as? [String: Any] {
                for key in ["threadId", "afterSequence", "type", "text", "commandId", "runtimeMode", "interactionMode", "requestId", "decision",
                            "runId", "beforeRunId", "queuedRunId", "targetRunId", "subagentId", "cwd",
                            "projectId", "title", "workspaceRoot", "partialPath", "sourceThreadId", "checkpointId", "restoreFiles"] {
                    if let value = payload[key] { entry[key] = value }
                }
                if let mode = (payload["dispatchMode"] as? [String: Any])?["type"] { entry["dispatchMode"] = mode }
                if payload["type"] as? String == "provider.switch", let selection = payload["modelSelection"] { entry["modelSelection"] = selection }
                // A chat's model with its effort and speed: "model id=value id=value".
                if let selection = payload["modelSelection"] as? [String: Any], let slug = selection["model"] as? String {
                    let options = (selection["options"] as? [[String: Any]] ?? []).map { option -> String in
                        let value = option["value"]
                        let text = value as? String ?? ((value as? Bool).map { $0 ? "true" : "false" } ?? "")
                        return "\(option["id"] ?? "")=\(text)"
                    }
                    entry["selection"] = ([slug] + options).joined(separator: " ")
                }
                // Attachments by name and type only: a photo's data URL stays out of the driver state.
                if let attachments = payload["attachments"] as? [[String: Any]], !attachments.isEmpty {
                    entry["attachments"] = attachments.map { "\($0["name"] ?? "") \($0["mimeType"] ?? "")" }
                }
                for key in ["agentId", "query", "instanceId", "directoryPath", "relativePath"] { if let value = payload[key] { entry[key] = value } }
                for key in ["fromTurnCount", "toTurnCount", "sourceKind", "commitSha", "newPath"] { if let value = payload[key] { entry[key] = value } }
                if let file = (payload["file"] as? [String: Any])?["path"] { entry["file"] = file }
                if let hides = (payload["patch"] as? [String: Any])?["setModelsHidden"] as? [[String: Any]] {
                    entry["hidden"] = hides.map { "\($0["model"] ?? "")=\($0["hidden"] ?? "")" }
                } else if request.tag == T3AcpRegistry.updateSettingsTag, payload["providerInstanceMutation"] == nil,
                          let patch = payload["patch"] as? [String: Any] {
                    // Settings › Agents' writes as "key=value" (null for off).
                    entry["settings"] = patch.keys.sorted().map { key in "\(key)=\(patch[key] is NSNull ? "null" : "\(patch[key] ?? "")")" }
                }
                if let mutation = payload["providerInstanceMutation"] as? [String: Any] {
                    entry["instance"] = "\(mutation["operation"] ?? "") \(mutation["instanceId"] ?? "")"
                }
            }
            // Automations: each `scheduledTasks.*` call as "tag detail". A new task by its name, when and
            // where it runs; an edit by its task too; pause, Run now and delete by their task.
            if T3ScheduledTasks.tags.contains(request.tag) {
                let payload = (try? JSONSerialization.jsonObject(with: request.payload) as? [String: Any]) ?? [:]
                let task = payload["id"] as? String
                var words = [request.tag]
                if request.tag == T3ScheduledTasks.upsertTag {
                    words += [payload["title"] as? String ?? "", (payload["schedule"] as? [String: Any])?["type"] as? String ?? "",
                              payload["threadMode"] as? String ?? "", (payload["enabled"] as? Bool) == true ? "on" : "off"]
                    words.append(task.map { "edit " + $0 } ?? "new")
                } else if let task {
                    words.append(task)
                    if let enabled = payload["enabled"] as? Bool { words.append(enabled ? "on" : "off") }
                }
                entry["scheduledTaskCall"] = words.joined(separator: " ")
            }
            return entry
        }
        answers = await server.answers.map { answer in
            var entry: [String: Any] = ["requestId": answer.requestId, "signed": answer.signed]
            if let decision = answer.decision { entry["decision"] = decision }
            if let values = answer.answers, let data = try? JSONEncoder().encode(values),
               let object = try? JSONSerialization.jsonObject(with: data) { entry["answers"] = object }
            return entry
        }
        scheduledTasks = await server.scheduledTasks.map { "\($0.title)=\($0.enabled ? "on" : "off")/\($0.lastRunStatus)" }
        secretAnswers = await server.secretAnswers.map { ["turnItemId": $0.turnItemId, "type": $0.type, "length": $0.length] }
    }
    /// Route-era fixtures (`subagent-fixture`): the messages their chats sent
    /// on T3, as `fixtureSends` counts the route sends. One per
    /// `message.dispatch` command (a retry under the same command is the same
    /// message); a second command with the same text is a duplicate.
    static var routeEraSends: [String: Any] {
        var seen: Set<String> = [], createCommands: Set<String> = [], bodies: [String] = [], attachments = 0, creates = 0
        for request in requests {
            // A New chat retried under its own command (an outbox drain) is one chat, as T3 takes it.
            if request["type"] as? String == "thread.create", createCommands.insert(request["commandId"] as? String ?? "").inserted { creates += 1 }
            guard request["type"] as? String == "message.dispatch", let command = request["commandId"] as? String,
                  seen.insert(command).inserted else { continue }
            bodies.append(request["text"] as? String ?? "")
            attachments += (request["attachments"] as? [String])?.count ?? 0
        }
        // Every command and call after the chat list's own reads, in order, for a failure's capture.
        let calls = requests.compactMap { request -> String? in
            guard let tag = request["tag"] as? String, tag != T3ProviderConfigEvent.tag, tag != T3ScriptedServer.shellTag else { return nil }
            return (request["type"] as? String).map { tag + " " + $0 } ?? tag
        }
        return ["messages": bodies.count, "bodies": bodies, "attachments": attachments,
                "duplicates": bodies.count - Set(bodies).count, "chatsCreated": creates,
                // Each file the computer took for T3, by SHA-256 only, as `fixtureSends.uploadedHashes` names uploads.
                "uploadedHashes": T3ComposerRecipe.uploaded.map(\.sha256), "calls": Array(calls.suffix(20))]
    }

    /// The scheduled tasks the scripted server keeps now, as "title=on|off/last run status".
    private(set) static var scheduledTasks: [String] = []
    /// `-diagnostics-t3-scheduled-refused` (with the `scheduled-tasks` ingredient): T3 refuses Run now and
    /// Delete in its own words. `-diagnostics-t3-scheduled-list-fails`: the first list read fails; Try again lists.
    static let scheduledRefusedFlag = "-diagnostics-t3-scheduled-refused"
    static let scheduledListFailsFlag = "-diagnostics-t3-scheduled-list-fails"

    /// The answers the scripted server took, with whether each was signed.
    private(set) static var answers: [[String: Any]] = []
    /// The secret cards answered with `secrets.answerRequest` (the value's length only, never the value).
    private(set) static var secretAnswers: [[String: Any]] = []

    private static var started: (pipe: T3ScriptedPipe, server: T3ScriptedServer)?

    /// The pipe this launch's T3 client uses, or nil when the scenario did not
    /// ask for the scripted server (or named an unknown ingredient).
    static var pipe: (any T3Pipe)? {
        guard requested || routeEraChats, let recipe else { return nil }
        if let started { return started.pipe }
        let pipe = T3ScriptedPipe(), server = T3ScriptedServer(recipe: recipe)
        started = (pipe, server)
        // Route-era fixtures run the product shell, which has no request-log loop: keep the driver's copy current here.
        if routeEraChats {
            Task { @MainActor in
                while !Task.isCancelled {
                    await refreshRequests()
                    try? await Task.sleep(for: .milliseconds(200))
                }
            }
        }
        // Each launch is the computer's first: a recipe with no Projects offers Add Project again.
        UserDefaults.standard.removeObject(forKey: ProjectOnboardingObserver.offeredKey(DiagnosticSubagentFixture.hostID))
        Task { await server.serve(pipe) }
        // `signal t3-modes-full-plan`: T3 says the first finished chat now runs
        // with full access and plans first, as a change from another device
        // would arrive (Duo captures, where menu taps are not qualified).
        DiagnosticSubagentFixture.afterSignal("t3-modes-full-plan") {
            Task {
                guard var chat = await server.shell.threads.first(where: { $0.id == T3FixtureRecipe.IDs.finishedChats[0] }) else { return }
                chat.runtimeMode = .fullAccess
                chat.interactionMode = .plan
                try? await server.updateThread(chat)
            }
        }
        // `signal t3-cursor-signed-in`: T3 rechecks its providers after the
        // owner signed in to Cursor on the computer (`providers` ingredient).
        DiagnosticSubagentFixture.afterSignal("t3-cursor-signed-in") {
            Task { await server.updateProviders(T3FixtureRecipe.providers(cursorSignedIn: true)) }
        }
        // `signal t3-provider-signed-in`: the owner finished a provider's sign-in
        // page (`providers` ingredient); T3 verifies and lists it signed in.
        DiagnosticSubagentFixture.afterSignal("t3-provider-signed-in") {
            Task { await server.finishSignIn() }
        }
        // `signal recovery-resolved`: the computer has the saved model again
        // (recovery-case model), or Claude was signed in there (signed-out) and T3 lists it ready.
        if var states = routeProviderStates, ["model", "signed-out"].contains(DiagnosticSubagentFixture.recoveryCase) {
            states.claudeModels = T3ProviderStates.claudeFixtureModels
            states.claudeSignedIn = true
            let providers = states.providers
            DiagnosticSubagentFixture.afterSignal("recovery-resolved") { Task { await server.updateProviders(providers) } }
        }
        // A provider install holds a third of the way until `signal t3-provider-install-continue`.
        Task { await server.holdInstalls() }
        DiagnosticSubagentFixture.afterSignal("t3-provider-install-continue") {
            Task { await server.releaseInstalls() }
        }
        // A provider update stays running until `signal t3-provider-update-fail` (T3's
        // failure sentence, Update offered again) or `signal t3-provider-update-finish`
        // (the newest version is installed).
        Task { await server.holdUpdates() }
        DiagnosticSubagentFixture.afterSignal("t3-provider-update-fail") {
            Task { await server.finishUpdate(.failed) }
        }
        DiagnosticSubagentFixture.afterSignal("t3-provider-update-finish") {
            Task { await server.finishUpdate(.installed) }
        }
        // `signal t3-scheduled-run-finish`: the runs Run now started end, and T3 lists them finished.
        DiagnosticSubagentFixture.afterSignal("t3-scheduled-run-finish") {
            Task { await server.finishScheduledRuns() }
        }
        DiagnosticSubagentFixture.afterSignal("t3-finish-turn") {
            Task {
                guard let running = await server.shell.threads.first(where: { $0.id == T3FixtureRecipe.IDs.runningThread }) else { return }
                try? await server.updateThread(T3FixtureRecipe.finished(running, reply: "Dark mode is in Settings › Appearance.", minute: 25))
            }
        }
        return pipe
    }

    static var server: T3ScriptedServer? { started?.server }
    /// Cupola stopped on the synthetic computer (`-diagnostics-host-down`):
    /// its T3 stream ends and no new one opens, as with its routes.
    static func computerStopped() {
        guard let started else { return }
        started.pipe.failConnects(.closed)
        Task {
            await started.server.dropConnections()
            // Restart (rescue) brings it back with the routes.
            while DiagnosticSubagentFixture.hostIsDown { try? await Task.sleep(for: .milliseconds(500)) }
            started.pipe.failConnects(nil)
        }
    }

    // MARK: Published pages

    /// The sealed http.request for T3's asset bytes (the `pages` ingredient):
    /// the host's answer for the minted URL (`T3FixtureRecipe.pageAnswer`).
    /// `-html-render-page NAME` serves a real page from the host fixtures
    /// instead; `-diagnostics-t3-page-tampered` answers a hash that does not
    /// match the bytes until `signal t3-page-repaired`. Paths asked are kept.
    static var pageFetch: T3PageAsset.Fetch {
        { path in
            pagePaths.append(path)
            // A photo the composer persisted (`composer` ingredient).
            if let answer = T3ComposerRecipe.imageAnswer(path: path) { return answer }
            let html = DiagnosticPublishedPageFixture.fixturePage().flatMap { String(data: $0.data, encoding: .utf8) }
                ?? T3FixtureRecipe.pageHTML
            let tampered = ProcessInfo.processInfo.arguments.contains("-diagnostics-t3-page-tampered")
                && !DiagnosticSubagentFixture.signalled("t3-page-repaired")
            return T3FixtureRecipe.pageAnswer(path: path, html: html, tampered: tampered)
        }
    }
    private(set) static var pagePaths: [String] = []

    // MARK: The upgrade's progress

    /// `-diagnostics-t3-upgrade` (with `t3-wire`): the computer is moving the
    /// previous host's chats. Its host events say "4 of 12" as the phone
    /// subscribes; `wonderctl signal t3-upgrade-step` moves one more chat
    /// (it appears in T3's shell) to 5 of 12, `t3-upgrade-finish` sends
    /// 12 of 12 then `finished`, `t3-upgrade-fail` sends `failed`.
    static let upgradeFlag = "-diagnostics-t3-upgrade"
    static var upgradeRequested: Bool { wire && ProcessInfo.processInfo.arguments.contains(upgradeFlag) }
    static let upgradeMovedThread = "thread:fixture:moved"
    static let upgradeFailure = "Codex couldn’t be started on the computer."
    private static var upgradeState = HostUpgradeProgress(state: .moving, done: 4, total: 12)
    private static var upgradeSequence: UInt64 = 0
    private static var upgradeFeeds: [UUID: AsyncThrowingStream<Data, Error>.Continuation] = [:]
    private static var watchingUpgrade = false
    /// Subscriptions the app opened on the fixture's host events.
    private(set) static var upgradeSubscriptions = 0

    /// The fixture's host events, as `events.subscribe` delivers them: only
    /// the upgrade's here. Nil when the scenario did not ask for an upgrade.
    static var upgradeFeed: (@MainActor () async throws -> HostEventFeed)? {
        guard upgradeRequested else { return nil }
        if !watchingUpgrade {
            watchingUpgrade = true
            DiagnosticSubagentFixture.afterSignal("t3-upgrade-step") {
                Task { @MainActor in
                    let moved = T3FixtureRecipe.thread(upgradeMovedThread, T3FixtureRecipe.IDs.notesProject,
                                                       "Plan the spring release", minute: 2, reply: "The release plan is in docs/release.md.")
                    try? await server?.updateThread(moved)
                    publishUpgrade(.init(state: .moving, done: 5, total: 12))
                }
            }
            DiagnosticSubagentFixture.afterSignal("t3-upgrade-finish") {
                Task { @MainActor in
                    publishUpgrade(.init(state: .moving, done: 12, total: 12))
                    publishUpgrade(.init(state: .finished, done: 12, total: 12))
                }
            }
            DiagnosticSubagentFixture.afterSignal("t3-upgrade-fail") {
                Task { @MainActor in publishUpgrade(.init(state: .failed, done: upgradeState.done, total: 12, message: upgradeFailure)) }
            }
        }
        return {
            let id = UUID()
            let (frames, continuation) = AsyncThrowingStream.makeStream(of: Data.self, throwing: Error.self)
            upgradeFeeds[id] = continuation
            upgradeSubscriptions += 1
            // A reader that joins while chats move sees the next progress event.
            continuation.yield(upgradeEvent(upgradeState))
            return HostEventFeed(frames: frames, close: { await MainActor.run { upgradeFeeds[id]?.finish(); upgradeFeeds[id] = nil } })
        }
    }

    private static func publishUpgrade(_ progress: HostUpgradeProgress) {
        upgradeState = progress
        let frame = upgradeEvent(progress)
        for continuation in upgradeFeeds.values { continuation.yield(frame) }
    }

    /// The server's event, in the shape `upgradeEvent` in events/src/upgrade.ts writes.
    private static func upgradeEvent(_ progress: HostUpgradeProgress) -> Data {
        upgradeSequence += 1
        var detail: [String: Any] = ["done": progress.done, "total": progress.total]
        if let message = progress.message { detail["message"] = message }
        let detailText = String(decoding: (try? JSONSerialization.data(withJSONObject: detail, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
        let event: [String: Any] = [
            "eventId": "fixture-upgrade-\(upgradeSequence)", "hostEpoch": "fixture-t3", "sequence": upgradeSequence,
            "occurredAt": "2026-11-17T09:00:00Z", "conversationId": NSNull(),
            "event": ["type": "activity", "data": ["category": HostUpgradeProgress.category, "state": progress.state.rawValue, "detail": detailText]],
        ]
        return (try? JSONSerialization.data(withJSONObject: event)) ?? Data()
    }
}

/// What a T3 client received on `orchestration.subscribeShell`, applied the way
/// T3's shell stream defines it. Stands in for `T3ChatStore` (T3-IOS-STORE)
/// until it lands; then this fixture hands that store `DiagnosticT3Fixture.pipe`.
@MainActor @Observable final class DiagnosticT3ShellProbe {
    private(set) var connected = false
    private(set) var snapshots = 0
    private(set) var sequence: Int?
    private(set) var synchronized = false
    private(set) var projects: [T3ProjectShell] = []
    private(set) var threads: [T3ThreadShell] = []
    private(set) var requestTags: [String] = []
    private(set) var failure: String?
    private var rpc: T3RPC?

    func run() async {
        guard let pipe = DiagnosticT3Fixture.pipe else {
            failure = "Unknown T3 fixture ingredient in \(DiagnosticT3Fixture.ingredientNames)"
            return
        }
        let rpc = T3RPC(pipe: pipe, options: .init(pingInterval: nil))
        self.rpc = rpc
        defer { Task { await rpc.close() } }
        do {
            let stream = try await rpc.stream("orchestration.subscribeShell",
                                              payload: T3SubscribeShellInput(requestCompletionMarker: true))
            connected = true
            for try await item in stream.decoded(as: T3ShellStreamItem.self) {
                apply(item)
                requestTags = await DiagnosticT3Fixture.server?.requests.map(\.tag) ?? []
            }
        } catch is CancellationError {
        } catch {
            failure = String(describing: error)
        }
        connected = false
    }

    private func apply(_ item: T3ShellStreamItem) {
        switch item {
        case .snapshot(let value):
            snapshots += 1
            sequence = value.snapshot.snapshotSequence
            projects = value.snapshot.projects
            threads = value.snapshot.threads
        case .projectUpdated(let value):
            sequence = value.sequence
            projects.removeAll { $0.id == value.project.id }
            projects.append(value.project)
        case .projectRemoved(let value):
            sequence = value.sequence
            projects.removeAll { $0.id == value.projectId }
        case .threadUpdated(let value):
            sequence = value.sequence
            if let index = threads.firstIndex(where: { $0.id == value.thread.id }) { threads[index] = value.thread }
            else { threads.append(value.thread) }
        case .threadRemoved(let value):
            sequence = value.sequence
            threads.removeAll { $0.id == value.threadId }
        case .synchronized:
            synchronized = true
        case .snapshotRequired, .unknown:
            break
        }
    }

    var driverState: [String: Any] {
        var threadState: [String: Any] = [:]
        for thread in threads {
            threadState[thread.id] = [
                "title": thread.title, "projectId": thread.projectId, "status": thread.status.rawValue,
                "running": thread.activeRunId != nil, "itemCount": thread.itemCount,
                "pendingRequest": thread.pendingRuntimeRequest.map { ["id": $0.id, "kind": $0.kind.rawValue] } as Any? ?? NSNull(),
                "preview": thread.latestVisibleMessage?.text as Any? ?? NSNull(),
            ] as [String: Any]
        }
        return ["t3": [
            "ingredients": DiagnosticT3Fixture.recipe?.ingredients.map(\.rawValue) as Any? ?? NSNull(),
            "connected": connected, "snapshots": snapshots, "sequence": sequence as Any? ?? NSNull(),
            "synchronized": synchronized, "projects": projects.map(\.id), "projectCount": projects.count,
            "threadCount": threads.count, "threads": threadState, "requests": requestTags,
            "failure": failure as Any? ?? NSNull(),
        ] as [String: Any]]
    }
}

/// A plain readout of the probe; product screens come with the area units.
struct DiagnosticT3FixtureView: View {
    @State private var probe = DiagnosticT3ShellProbe()

    var body: some View {
        NavigationStack { // theme-exempt: Diagnostics-only readout of the T3 probe, replaced by area units
            List { // theme-exempt: Diagnostics-only readout
                if let failure = probe.failure {
                    Text(failure).foregroundStyle(.red).accessibilityIdentifier("t3-fixture-failure")
                }
                ForEach(probe.projects, id: \.id) { project in
                    Section(project.title) {
                        ForEach(probe.threads.filter { $0.projectId == project.id }, id: \.id) { thread in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(thread.title).font(.body)
                                Text(thread.latestVisibleMessage?.text ?? "").font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                                Text(thread.pendingRuntimeRequest != nil ? "Needs approval" : thread.status.rawValue)
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("t3-thread:" + thread.id)
                        }
                    }
                    .accessibilityIdentifier("t3-project:" + project.id)
                }
            }
            .navigationTitle("T3 fixture")
            .navigationBarTitleDisplayMode(.inline)
        }
        .accessibilityIdentifier("t3-fixture")
        .task { await probe.run() }
        .background {
            DiagnosticDriverSurface(surface: .init(priority: 5, state: { probe.driverState }))
                .frame(width: 0, height: 0).accessibilityHidden(true)
        }
    }
}

/// The app's own Shortcuts actions, run as the Shortcuts app runs them
/// (`perform()` with the app's library) on `signal shortcut-<name>`: the
/// simulator's Shortcuts app cannot list an app's actions (its action index
/// is empty for every app there). Each result is its dialog, or the error
/// the shortcut shows, under `t3wire.shortcuts.<name>`.
@MainActor enum DiagnosticShortcutRunner {
    private(set) static var results: [String: String] = [:]

    static func arm(_ library: ConnectionLibrary) {
        func project(_ id: String) throws -> WonderProjectEntity {
            guard let entity = try library.shortcutProjects().first(where: { ProjectShortcutAddress(id: $0.id)?.project == id }) else {
                throw ProjectShortcutFailure.project
            }
            return entity
        }
        func thread(_ id: String) throws -> WonderThreadEntity {
            guard let entity = try library.shortcutThreads().first(where: { ProjectShortcutAddress(id: $0.id)?.conversationID == id }) else {
                throw ProjectShortcutFailure.thread
            }
            return entity
        }
        let runs: [(String, @MainActor () async throws -> String)] = [
            ("ask", {
                var intent = AskProjectAgentIntent()
                intent.library = library
                intent.project = try project(T3FixtureRecipe.IDs.cupolaProject)
                intent.agent = .claude
                intent.message = "Sent from a shortcut"
                let result = try await intent.perform()
                return result.value ?? ""
            }),
            ("new", {
                var intent = NewProjectThreadIntent()
                intent.library = library
                intent.project = try project(T3FixtureRecipe.IDs.notesProject)
                _ = try await intent.perform()
                return library.shortcutNavigation.map { "\($0.target)" } ?? "none"
            }),
            ("open", {
                var intent = OpenProjectThreadIntent()
                intent.library = library
                intent.target = try thread(T3FixtureRecipe.IDs.approvalThread)
                _ = try await intent.perform()
                return library.shortcutNavigation.map { "\($0.target)" } ?? "none"
            }),
            ("check-question", {
                var intent = CheckProjectThreadIntent()
                intent.library = library
                intent.thread = try thread(T3FixtureRecipe.IDs.questionThread)
                return try await intent.perform().value ?? ""
            }),
            ("check-approval", {
                var intent = CheckProjectThreadIntent()
                intent.library = library
                intent.thread = try thread(T3FixtureRecipe.IDs.approvalThread)
                return try await intent.perform().value ?? ""
            }),
            ("check-project", {
                var intent = CheckProjectIntent()
                intent.library = library
                intent.project = try project(T3FixtureRecipe.IDs.cupolaProject)
                return try await intent.perform().value ?? ""
            }),
        ]
        for (name, run) in runs {
            DiagnosticSubagentFixture.afterSignal("shortcut-" + name) {
                Task { @MainActor in
                    do { results[name] = try await run() }
                    catch { results[name] = "error: " + ((error as? LocalizedError)?.errorDescription ?? "\(error)") }
                }
            }
        }
    }
}

/// `-diagnostics-t3-wire`: the product shell on a synthetic computer whose
/// chats the scripted T3 server holds. Scenarios drive the real Chats list,
/// conversation and composer; `t3wire` in the driver state is what the T3
/// path did (the switch, stream state, the open chat's last turn, the
/// server's request log, and any request made to today's chat routes).
struct DiagnosticT3WireFixtureView: View {
    @StateObject private var library: ConnectionLibrary
    @State private var prepared = false
    init() {
        _library = StateObject(wrappedValue: ConnectionLibrary(diagnosticModels: [DiagnosticSubagentFixture.t3WireModel()]))
    }
    private var model: ConnectionModel? { library.saved.connections.first.map { library.model(for: $0) } }
    var body: some View {
        Group {
            if prepared, DiagnosticT3Fixture.acpAgentsOpen, let model {
                NavigationStack { ACPAgentsView(model: model) } // theme-exempt: Diagnostics fixture host; ACPAgentsView is a WonderList
            } else if prepared, DiagnosticT3Fixture.providersOpen, let model {
                NavigationStack { AgentsProvidersList(model: model, library: library).navigationTitle("Providers").navigationBarTitleDisplayMode(.inline) } // theme-exempt: Diagnostics fixture host; a WonderList
            } else if prepared, DiagnosticT3Fixture.providerPageOpen, let model {
                NavigationStack { T3ProviderPage(model: model, instanceId: "claudeAgent", library: library) } // theme-exempt: Diagnostics fixture host; a WonderForm
            } else if prepared, DiagnosticT3Fixture.newChatsOpen, let model {
                NavigationStack { AgentsNewChatsPage(model: model).navigationTitle("New chats").navigationBarTitleDisplayMode(.inline) } // theme-exempt: Diagnostics fixture host; a WonderForm
            } else if prepared, DiagnosticT3Fixture.keepWorkingOpen, let model {
                NavigationStack { AgentsKeepWorkingList(model: model, projects: model.projects).navigationTitle("Keep working").navigationBarTitleDisplayMode(.inline) } // theme-exempt: Diagnostics fixture host; a WonderForm
            } else if prepared, DiagnosticT3Fixture.archiveOpen, let model {
                NavigationStack { ArchivedThreadsView(model: model, library: model.projects).navigationTitle("Archive").navigationBarTitleDisplayMode(.inline) } // theme-exempt: Diagnostics fixture host; a WonderList
            } else if prepared { ChatShell(library: library) } else { ProgressView() }
        }
        .task {
            guard !prepared, let model else { return }
            // Without ChatShell nothing foregrounds the connection, which starts T3's streams.
            if DiagnosticT3Fixture.opensPage { model.setForeground(true) }
            // `-diagnostics-t3-late-client`: the shell is up before the first chat list
            // read, as in the app, so a chat restored at launch opens before T3 does.
            if ProcessInfo.processInfo.arguments.contains("-diagnostics-t3-late-client") { prepared = true }
            await model.loadChats(force: true)
            prepared = true
            DiagnosticShortcutRunner.arm(library)
            // The request log is the server's; keep the driver's copy current.
            var staged = Set<String>()
            while !Task.isCancelled {
                await DiagnosticT3Fixture.refreshRequests()
                await DiagnosticT3Fixture.stageSignalled(model, staged: &staged)
                do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            }
        }
        .background {
            DiagnosticDriverSurface(surface: .init(priority: 5, ownsControls: false, state: {
                var state = model?.diagnosticT3State ?? ["active": false]
                state["requests"] = DiagnosticT3Fixture.requests
                state["requestTags"] = DiagnosticT3Fixture.requests.compactMap { $0["tag"] as? String }
                // The chat's own calls, in order: without New chat's provider stream and the
                // workspace helpers' reads, which run beside them at their own pace.
                state["chatRequestTags"] = DiagnosticT3Fixture.requests.compactMap { $0["tag"] as? String }
                    .filter { $0 != T3ProviderConfigEvent.tag && $0 != T3Workspace.statusTag && !T3FilesRecipe.tags.contains($0)
                        && !T3ScheduledTasks.tags.contains($0) }
                state["shellSubscriptions"] = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == T3ScriptedServer.shellTag }.count
                state["providerSubscriptions"] = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == T3ProviderConfigEvent.tag }.count
                state["threadResumes"] = DiagnosticT3Fixture.requests.filter {
                    $0["tag"] as? String == T3ScriptedServer.threadTag && $0["afterSequence"] != nil
                }.count
                state["dispatched"] = DiagnosticT3Fixture.requests.filter { $0["type"] as? String == "message.dispatch" }.compactMap { $0["text"] as? String }
                // The composer on T3: files the computer took for T3, its refusals by code, each
                // send's attachments, and `@` searches. Types only: a pasted photo's name
                // carries a random suffix.
                state["uploaded"] = T3ComposerRecipe.uploaded.map(\.mime)
                state["uploadedNames"] = T3ComposerRecipe.uploaded.map(\.name)
                state["uploadRefusals"] = T3ComposerRecipe.uploadRefusals
                if let chat = model?.visibleChat?.id {
                    state["uploadFailure"] = model?.uploadFailures[chat] ?? ""
                }
                state["dispatchedAttachments"] = DiagnosticT3Fixture.requests.filter { $0["type"] as? String == "message.dispatch" }
                    .map { ($0["attachments"] as? [String] ?? []).compactMap { $0.split(separator: " ").last.map(String.init) } }
                state["fileSearches"] = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == T3Composer.searchTag }
                    .compactMap { $0["query"] as? String }
                // Mode commands as "type=value", in the order the server took them.
                state["modesSent"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    switch request["type"] as? String {
                    case "thread.runtime-mode.set": "runtime=" + (request["runtimeMode"] as? String ?? "")
                    case "thread.interaction-mode.set": "interaction=" + (request["interactionMode"] as? String ?? "")
                    default: nil
                    }
                }
                // Each New chat as T3 took it: "runtimeMode interactionMode" of its `thread.create`.
                state["createdModes"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard request["type"] as? String == "thread.create" else { return nil }
                    return (request["runtimeMode"] as? String ?? "") + " " + (request["interactionMode"] as? String ?? "")
                }
                // The Project each New chat was made in, by name, as T3 took its `thread.create`.
                state["createdProjects"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard request["type"] as? String == "thread.create", let id = request["projectId"] as? String else { return nil }
                    return model?.projects.project(id)?.name ?? id
                }
                // Queue commands as sent: type and the run each names.
                state["queueCommands"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard let type = request["type"] as? String, type.hasPrefix("queued") else { return nil }
                    let run = (request["runId"] ?? request["queuedRunId"]) as? String ?? ""
                    return type + " " + run + ((request["beforeRunId"] as? String).map { " before " + $0 } ?? "")
                }
                // Agent task stops as sent, and the folders Git was read in.
                state["subagentStops"] = DiagnosticT3Fixture.requests.filter { $0["type"] as? String == "subagent.stop" }
                    .compactMap { $0["subagentId"] as? String }
                // Background work stops (`thread.stop`), by thread.
                state["threadStops"] = DiagnosticT3Fixture.requests.filter { $0["type"] as? String == "thread.stop" }
                    .compactMap { $0["threadId"] as? String }
                state["gitReads"] = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == T3Workspace.statusTag }
                    .compactMap { $0["cwd"] as? String }
                // Files' calls: folders listed and files read (each once, first first), and the last search.
                var listings: [String] = []
                for request in DiagnosticT3Fixture.requests where request["tag"] as? String == T3Files.listTag {
                    let path = request["directoryPath"] as? String ?? ""
                    if !listings.contains(path) { listings.append(path) }
                }
                state["fileListings"] = listings
                // An open file is read again for revisions; each file counts once.
                var reads: [String] = []
                for request in DiagnosticT3Fixture.requests where request["tag"] as? String == T3Files.readTag {
                    if let path = request["relativePath"] as? String, !reads.contains(path) { reads.append(path) }
                }
                state["fileReads"] = reads
                let searches = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == T3Files.searchTag }
                    .compactMap { $0["query"] as? String }
                state["fileSearchLast"] = searches.last ?? ""
                // Diff and review reads as "tag what": a turn range, a source (and the file it asks for alone), a commit, a file's sides.
                state["diffCalls"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard let tag = request["tag"] as? String, T3DiffsRecipe.tags.contains(tag) else { return nil }
                    let what: String
                    switch tag {
                    case T3Diffs.turnDiffTag: what = "\(request["fromTurnCount"] ?? "?")-\(request["toTurnCount"] ?? "?")"
                    case T3Diffs.fullThreadDiffTag: what = "0-\(request["toTurnCount"] ?? "?")"
                    case T3Diffs.fileContentsTag: what = request["newPath"] as? String ?? ""
                    case T3Diffs.diffPreviewTag:
                        what = [(request["commitSha"] as? String).map { "commit " + $0.prefix(7) } ?? request["sourceKind"] as? String,
                                request["file"] as? String].compactMap { $0 }.joined(separator: " ")
                    default: what = request["cwd"] as? String ?? ""
                    }
                    return tag + " " + what
                }
                // ACP registry calls as "tag agent-or-instance", in order (searches left out: they follow typing).
                state["acpCalls"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard let tag = request["tag"] as? String, tag != T3AcpRegistry.searchTag,
                          T3AcpRegistryRecipe.tags.contains(tag) else { return nil }
                    return tag + " " + ((request["agentId"] ?? request["instance"]) as? String ?? "")
                }
                // Provider sign-in, install and update calls as "tag instance" (subscriptions left out: they follow the page).
                state["setupCalls"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard let tag = request["tag"] as? String, T3ProviderSetupCalls.tags.contains(tag) || tag == T3ProviderSetupCalls.updateProvider,
                          !tag.hasSuffix(".subscribe") else { return nil }
                    return tag + " " + (request["instanceId"] as? String ?? "")
                }
                state["hiddenModelCalls"] = DiagnosticT3Fixture.requests.compactMap { $0["hidden"] as? [String] }.flatMap { $0 }
                // T3 settings written by Settings › Agents, and what the phone holds now.
                state["settingsWrites"] = DiagnosticT3Fixture.requests.compactMap { $0["settings"] as? [String] }.flatMap { $0 }
                state["agentSettings"] = model?.t3AgentSettings.map { settings -> [String: Any] in
                    ["runtimeMode": settings.runtimeMode.rawValue, "workspace": settings.workspace?.rawValue ?? "inherit",
                     "startFromRemote": settings.startFromRemote, "resume": settings.resumeAfterLimits, "snooze": settings.snoozeLimited,
                     "continueAfterRestart": settings.continueAfterRestart, "settleOnMerge": settings.settleOnMerge,
                     "settleAfterDays": settings.settleAfterDays as Any? ?? NSNull(), "keepPullRequests": settings.keepPullRequests]
                } as Any? ?? NSNull()
                state["projectSettingsRequests"] = DiagnosticSubagentFixture.projectSettingsRequests
                state["phonePrefs"] = ["startInPlan": NewChatPlanDefault.isOn, "returnSends": ReturnKeySends.isOn,
                                       "agentWork": UserDefaults.standard.string(forKey: PhoneChatDetail.storageKey) ?? PhoneChatDetail.defaultLevel.rawValue]
                state["providerStatus"] = model?.projects.t3Providers?.providers.map { $0.instanceId + "=" + $0.setup.status.word } ?? []
                state["newChatModels"] = model?.projects.t3Providers?.options.models.filter { !$0.hidden }.map { $0.family.rawValue + ":" + $0.id } ?? []
                state["defaultModels"] = DiagnosticSubagentFixture.defaultModelEntries
                // T3's own default for new chats as the phone holds it ("instance=model/effort/speed"), and
                // every provider T3 lists with its status word, the ones turned off included.
                state["defaultModel"] = model?.t3ProviderSettings.defaultModel.map {
                    "\($0.instanceId)=\($0.model)/\($0.effort ?? "-")/\($0.speed ?? "-")"
                } as Any? ?? NSNull()
                state["allProviderStatus"] = model?.projects.t3Providers?.all.map { $0.instanceId + "=" + $0.setup.status.word } ?? []
                // Each model a chat was created with or moved to, with its effort and speed options, in order.
                state["modelSelections"] = DiagnosticT3Fixture.requests.compactMap { $0["selection"] as? String }
                state["instanceCalls"] = DiagnosticT3Fixture.requests.compactMap { $0["instance"] as? String }
                // Pages of older settled chats the Settled shelf read (`orchestration.getOlderSettledThreads`).
                state["olderSettledPages"] = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == "orchestration.getOlderSettledThreads" }.count
                state["acpLastSearch"] = DiagnosticT3Fixture.requests.last { $0["tag"] as? String == T3AcpRegistry.searchTag }?["query"] ?? NSNull()
                // Thread actions as "type thread", Project and folder calls as "tag detail", search queries; in order.
                let threadTypes: Set<String> = ["thread.metadata.update", "thread.pin", "thread.unpin", "thread.mark-unread",
                                                "thread.archive", "thread.unarchive", "thread.settle", "thread.unsettle", "thread.snooze", "thread.unsnooze", "thread.delete", "thread.fork", "checkpoint.rollback",
                                                "provider.switch"]
                state["threadActions"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard let type = request["type"] as? String, threadTypes.contains(type) else { return nil }
                    let thread = (request["threadId"] ?? request["sourceThreadId"]) as? String ?? ""
                    // A provider switch names the instance and model the chat moves to.
                    let selection = type == "provider.switch" ? request["modelSelection"] as? [String: Any] : nil
                    let moved = selection.map { " \($0["instanceId"] as? String ?? "") \($0["model"] as? String ?? "")" } ?? ""
                    let detail = (request["checkpointId"] as? String).map { " " + $0 } ?? ""
                    return type + " " + thread + detail + moved
                }
                state["projectCalls"] = DiagnosticT3Fixture.requests.compactMap { request -> String? in
                    guard let tag = request["tag"] as? String, T3ProjectsRecipe.tags.contains(tag), tag != T3ThreadSearch.tag else { return nil }
                    let detail = [request["type"], request["title"], request["workspaceRoot"], request["partialPath"]]
                        .compactMap { $0 as? String }.joined(separator: " ")
                    return detail.isEmpty ? tag : tag + " " + detail
                }
                // Automations: every `scheduledTasks.*` call in order, and the tasks T3 keeps now.
                state["scheduledTaskCalls"] = DiagnosticT3Fixture.requests.compactMap { $0["scheduledTaskCall"] as? String }
                state["scheduledTasks"] = DiagnosticT3Fixture.scheduledTasks
                state["searches"] = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == T3ThreadSearch.tag }.compactMap { $0["query"] as? String }
                state["drops"] = DiagnosticT3Fixture.drops
                // Published pages: URLs minted with T3 and the sealed paths fetched.
                state["pageMints"] = DiagnosticT3Fixture.requests.filter { $0["tag"] as? String == T3PageAsset.mintTag }.count
                state["pagePaths"] = DiagnosticT3Fixture.pagePaths
                state["answers"] = DiagnosticT3Fixture.answers
                state["pendingRequests"] = model?.attention.map(\.id) ?? []
                state["chatRouteRequests"] = DiagnosticSubagentFixture.chatRouteRequests
                state["secretAnswers"] = DiagnosticT3Fixture.secretAnswers
                state["serviceRouteRequests"] = DiagnosticSubagentFixture.serviceRouteRequests
                // The upgrade's progress as the Chats list has it, and the host-event subscriptions it read.
                let progress = model?.hostUpgrade.progress
                state["upgrade"] = progress.map { ["state": $0.state.rawValue, "done": $0.done, "total": $0.total,
                                                   "line": $0.line() as Any? ?? NSNull()] } as Any? ?? NSNull()
                state["upgradeSubscriptions"] = DiagnosticT3Fixture.upgradeSubscriptions
                // Imports started, and whether the computer's offer was read at all.
                let importCalls = DiagnosticT3ImportFixture.calls
                state["importStarts"] = importCalls.filter { $0 == "POST" }.count
                state["importRead"] = importCalls.contains("GET")
                state["shortcuts"] = DiagnosticShortcutRunner.results
                return ["t3wire": state]
            }))
            .frame(width: 0, height: 0).accessibilityHidden(true)
        }
    }
}

/// `-diagnostics-t3-projected` (with the chat-layout fixture): the fixture's
/// Project, its pinned thread and that thread's history come from T3 records
/// (`T3LayoutRecipe`, the same content) through `T3Projection` instead of the
/// fixture's own JSON. `wonderctl preview --before <ref>` then shows whether
/// T3 data looks any different from today's; a revision without the flag
/// ignores it and draws its own fixture.
enum DiagnosticT3Projected {
    static let flag = "-diagnostics-t3-projected"
    static var requested: Bool { ProcessInfo.processInfo.arguments.contains(flag) }
    static let projectID = "read-project"

    /// T3 names Claude `claudeAgent`; the other providers keep their names.
    static var provider: String {
        let family = DiagnosticSubagentFixture.projectFamily
        return family == .claude ? "claudeAgent" : family.rawValue
    }

    static func shell(title: String, reply: String, unread: Bool = false) -> T3ThreadShell {
        T3LayoutRecipe.thread(id: DiagnosticSubagentFixture.parentID, projectId: projectID, title: title,
                              provider: provider, turns: 12, reply: reply, unread: unread)
    }

    static func projectJSON(name: String) -> [String: Any] {
        object(T3Projection.project(T3LayoutRecipe.project(id: projectID, title: name)))
    }

    /// `unread`: the fixture's own unread state, as T3 says it (an older last visit).
    static func threadJSON(title: String, reply: String, unread: Bool) -> [String: Any] {
        object(T3Projection.projectThread(shell(title: title, reply: reply, unread: unread)))
    }

    static func snapshotJSON(title: String, question: String, reply: String,
                             agents: [(thread: String, title: String)]) -> [String: Any] {
        let projection = T3LayoutRecipe.projection(thread: shell(title: title, reply: reply), provider: provider, turns: 12,
                                                   question: question, reply: reply, agents: agents)
        return object(T3Projection.conversation(projection, snapshotSequence: 1))
    }

    private static func object(_ value: some Encodable) -> [String: Any] {
        // Fixture data only: a failure here is a broken fixture, not a runtime state.
        try! JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as! [String: Any]
    }
}
/// Signs `runtime-request.respond` frames on their way to the scripted
/// server with the connection's identity, in send order, as `T3SocketPipe`
/// does on the sealed socket; every other frame passes unchanged.
final class DiagnosticT3SigningPipe: T3Pipe, @unchecked Sendable {
    let base: any T3Pipe
    let signer: T3ApprovalSigner
    let credential: Credential

    init(base: any T3Pipe, signer: T3ApprovalSigner, credential: Credential) {
        self.base = base
        self.signer = signer
        self.credential = credential
    }

    func connect() async throws -> any T3PipeConnection {
        Connection(base: try await base.connect(), signer: signer, credential: credential)
    }

    final class Connection: T3PipeConnection, @unchecked Sendable {
        let base: any T3PipeConnection
        private let outgoing: AsyncStream<String>.Continuation
        private let sender: Task<Void, Never>
        var frames: AsyncThrowingStream<String, Error> { base.frames }
        var refusals: AsyncStream<T3SocketRefusal>? { base.refusals }

        init(base: any T3PipeConnection, signer: T3ApprovalSigner, credential: Credential) {
            self.base = base
            let (stream, continuation) = AsyncStream.makeStream(of: String.self)
            outgoing = continuation
            sender = Task {
                for await frame in stream {
                    // A frame the key cannot sign goes unsigned; the server refuses it as the host would.
                    let sent = T3ApprovalSigner.needsSignature(frame) ? ((try? await signer.signed(frame, credential: credential)) ?? frame) : frame
                    base.send(sent)
                }
            }
        }

        func send(_ frame: String) { outgoing.yield(frame) }

        func close() {
            outgoing.finish()
            sender.cancel()
            base.close()
        }
    }
}
#endif

#if WONDER_DIAGNOSTICS
/// `-diagnostics-t3-import` (with `t3-wire`): the computer's T3 Code has 3
/// chats Cupola lacks and 1 still running there. Settings' import starts
/// at Import and holds at "1 of 3" until `wonderctl signal t3-import-continue`;
/// each later read moves one more, and the imported chat appears in T3's
/// shell. `-diagnostics-t3-import-fail` stops at 2 with one chat failed (a
/// second import then finishes); `-diagnostics-t3-import-none` is a computer
/// without T3 Code's chats.
enum DiagnosticT3ImportFixture {
    static var enabled: Bool { ProcessInfo.processInfo.arguments.contains("-diagnostics-t3-import") }
    private static var failOnce: Bool { ProcessInfo.processInfo.arguments.contains("-diagnostics-t3-import-fail") }
    private static var none: Bool { ProcessInfo.processInfo.arguments.contains("-diagnostics-t3-import-none") }
    static let importedThread = "thread:fixture:imported"
    static let failure = "1 chat could not be imported. The import stopped before it finished. Try again; chats already imported are skipped."

    private enum Phase { case ready, running(Int), failed, done(imported: Int) }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var phase = Phase.ready
    nonisolated(unsafe) private static var failed = false
    /// Reads and starts, in order, for the scenario's assertions.
    nonisolated(unsafe) private static var log: [String] = []
    static var calls: [String] { lock.withLock { log } }

    /// The answer to `method` on `/api/v1/t3-code/import`, and its status.
    static func answer(method: String) -> (status: Int, body: [String: Any]) {
        lock.withLock {
            log.append(method)
            if none { return (200, ["state": "unavailable", "reason": "T3 Code has no chats on this computer."]) }
            if method == "POST" {
                if case .running = phase {} else { phase = .running(failed ? 2 : 1) }
                return (202, body())
            }
            if case .running(let done) = phase, DiagnosticSubagentFixture.signalled("t3-import-continue") {
                if failOnce, !failed, done == 2 { failed = true; phase = .failed }
                else if done >= 3 { phase = .done(imported: failed ? 1 : 3); addImportedChat() }
                else { phase = .running(done + 1) }
            }
            return (200, body())
        }
    }

    private static func body() -> [String: Any] {
        switch phase {
        case .ready: ["state": "ready", "newChats": 3, "runningChats": 1]
        case .running(let done): ["state": "running", "done": done, "total": 3]
        case .failed: ["state": "failed", "reason": failure, "imported": 2, "skipped": 0]
        case .done(let imported): ["state": "done", "imported": imported, "skipped": failed ? 2 : 0, "runningChats": 1]
        }
    }

    private static func addImportedChat() {
        Task { @MainActor in
            // A fresh computer has no Project yet: the import makes the one its chats were in.
            if let server = DiagnosticT3Fixture.server, await !server.shell.projects.contains(where: { $0.id == T3FixtureRecipe.IDs.notesProject }) {
                await server.pushProject(T3FixtureRecipe.project(T3FixtureRecipe.IDs.notesProject, "Notes", "/Users/fixture/Code/notes", minute: 1))
            }
            let chat = T3FixtureRecipe.thread(importedThread, T3FixtureRecipe.IDs.notesProject, "Sketch the onboarding copy",
                                              minute: 3, reply: "Here is a first draft of the welcome screen.")
            try? await DiagnosticT3Fixture.server?.updateThread(chat)
        }
    }
}
#endif

#if WONDER_DIAGNOSTICS
import SwiftUI
import UIKit
import CryptoKit
import UniformTypeIdentifiers
import WonderPairing
import os

/// Hosts the share extension's sheet inside Diagnostics builds, so scenarios can
/// drive it without Photos or Safari. `-diagnostics-share-sheet` opens it with
/// any of `-diagnostics-share-text`, `-diagnostics-share-url` and
/// `-diagnostics-share-image` as the shared items, against a synthetic
/// computer whose T3 is the scripted server (`studio`, `laptop`).
/// `-diagnostics-share-upload-fails` finds T3 not answering the first upload so
/// the retry path can be checked; the retry holds until signalled.
/// `-diagnostics-share-recovery` starts with an earlier share left unconfirmed.
/// Once the sheet finishes, `share-fixture-result` lists what T3 received.
enum DiagnosticShareFixture {
    static var requested: Bool { ProcessInfo.processInfo.arguments.contains("-diagnostics-share-sheet") }
    static func has(_ flag: String) -> Bool { ProcessInfo.processInfo.arguments.contains(flag) }

    static let hostID = "share-fixture-host"
    static let savedConnections: Data = {
        let credential = #"{"sessionToken":"share-fixture","deviceId":"share-fixture-device","csrfToken":"share-fixture","hostInstallationId":"share-fixture-host","expiresAtMs":null}"#
        let other = #"{"sessionToken":"share-fixture","deviceId":"share-fixture-device","csrfToken":"share-fixture","hostInstallationId":"share-fixture-laptop","expiresAtMs":null}"#
        return Data(#"{"connections":[{"origin":"https://share-fixture.invalid","credential":\#(credential),"hostName":"Studio","requiresPairing":false,"storageDeviceId":"share-fixture-device"},{"origin":"https://share-laptop.invalid","credential":\#(other),"hostName":"MacBook Air","requiresPairing":false,"storageDeviceId":"share-fixture-device"}],"selectedHostIDs":[]}"#.utf8)
    }()

    static func providers() -> [NSItemProvider] {
        var providers: [NSItemProvider] = []
        if has("-diagnostics-share-text") {
            providers.append(NSItemProvider(object: "The upload limit should match the composer: four files, 8 MB each. Check what happens when a photo is larger." as NSString))
        }
        if has("-diagnostics-share-url") {
            providers.append(NSItemProvider(object: URL(string: "https://developer.apple.com/documentation/uikit/share-extensions")! as NSURL))
        }
        if has("-diagnostics-share-image") {
            let provider = NSItemProvider(item: image() as NSData, typeIdentifier: UTType.png.identifier)
            provider.suggestedName = "Mockup.png"
            providers.append(provider)
        }
        if has("-diagnostics-share-video"), let url = Bundle.main.url(forResource: "attachment-video", withExtension: "mp4") {
            let provider = NSItemProvider()
            provider.suggestedName = "Screen Recording.mp4"
            provider.registerFileRepresentation(forTypeIdentifier: UTType.mpeg4Movie.identifier, fileOptions: [], visibility: .all) { completion in
                do {
                    if has("-diagnostics-share-large-video") || has("-diagnostics-share-oversized-video") {
                        // A valid MP4 with an ISO BMFF free box, beyond the old 8 MiB limit.
                        let large = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
                        defer { try? FileManager.default.removeItem(at: large) }
                        try FileManager.default.copyItem(at: url, to: large)
                        let handle = try FileHandle(forWritingTo: large)
                        defer { try? handle.close() }
                        try handle.seekToEnd()
                        try handle.write(contentsOf: Data([0, 0, 0, 0, 102, 114, 101, 101]))
                        try handle.truncate(atOffset: has("-diagnostics-share-oversized-video")
                            ? UInt64(AttachmentLimits.maximumVideoBytes + 1) : 12 * 1024 * 1024)
                        completion(large, false, nil)
                    } else { completion(url, false, nil) }
                } catch { completion(nil, false, error) }
                return nil
            }
            if has("-diagnostics-share-video-with-image") {
                // A provider may advertise a still representation as well as the movie.
                provider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
                    completion(image(), nil)
                    return nil
                }
            }
            providers.append(provider)
        }
        return providers
    }

    private static func image() -> Data {
        let size = CGSize(width: 1200, height: 800)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            let colors = [UIColor.systemIndigo.cgColor, UIColor.systemTeal.cgColor] as CFArray
            let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1])!
            context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            UIColor.white.withAlphaComponent(0.85).setFill()
            UIBezierPath(roundedRect: CGRect(x: 140, y: 160, width: 920, height: 120), cornerRadius: 28).fill()
            UIBezierPath(roundedRect: CGRect(x: 140, y: 330, width: 620, height: 90), cornerRadius: 24).fill()
            UIBezierPath(roundedRect: CGRect(x: 140, y: 470, width: 780, height: 90), cornerRadius: 24).fill()
        }
    }

    /// A fresh journal each launch, so no scenario sees a share an earlier run
    /// left unconfirmed. `-diagnostics-share-recovery` seeds one: a message to
    /// "Polish the share sheet" whose answer was lost. The remembered destination
    /// (Project, agent and model) is cleared too, so the sheet starts from the
    /// computer's defaults whatever an earlier run chose.
    static func journal() -> ShareJournal {
        UserDefaults.standard.removeObject(forKey: ShareModel.lastDestinationKey)
        let journal = ShareJournal(directory: FileManager.default.temporaryDirectory
            .appendingPathComponent("share-fixture-" + UUID().uuidString, isDirectory: true))
        if has("-diagnostics-share-recovery") {
            let chat = T3FixtureRecipe.IDs.finishedChats[0]
            let item = PendingShare(host: hostID, deviceID: "share-fixture-device", target: "thread:claude:" + chat,
                destination: .existing(targetID: "thread:claude:" + chat, projectID: T3FixtureRecipe.IDs.cupolaProject,
                                       reference: "claude:" + chat, conversationID: chat, attach: false),
                body: "Earlier share: the upload limit notes.", files: [], title: "Tidy the settings screen")
            try? journal.begin(item, files: [])
        }
        return journal
    }

    /// The synthetic computers' T3: a scripted T3 server per computer (the
    /// studio has the fixture's Projects and chats, one of them replying now,
    /// and its agents; the laptop has the Projects only), reached as the
    /// extension reaches a real one through `ShareT3Link`, with the scripted
    /// computer's upload checks (size, SHA-256, the format the type promises).
    @MainActor static let studio = Computer(recipe: "projects,chats,running-turn,providers")
    @MainActor static let laptop = Computer(recipe: "projects,providers")

    @MainActor final class Computer {
        let server: T3ScriptedServer
        private let pipe = T3ScriptedPipe()
        init(recipe names: String) {
            server = T3ScriptedServer(recipe: T3FixtureRecipe(names: names)!)
            let server = server, pipe = pipe
            Task { await server.serve(pipe) }
        }
        var link: ShareT3Link { ShareT3Link(rpc: T3RPC(pipe: pipe), upload: DiagnosticShareFixture.upload) }
    }

    static let openT3: ShareT3Link.Open = { connection in
        await MainActor.run { connection.credential.hostInstallationId == hostID ? studio.link : laptop.link }
    }

    private static let attempts = OSAllocatedUnfairLock(initialState: 0)
    /// One chunk to the scripted computer. `-diagnostics-share-upload-fails`:
    /// the first upload finds T3 not answering, and the retry's first chunk
    /// holds until `wonderctl signal share-upload`, so its progress is asserted
    /// however slowly the tap lands. `-diagnostics-share-large-video`: uploads
    /// hold past 1 MB until `signal video-upload` (Cancel ends one there);
    /// `-diagnostics-share-video-with-image`: the movie's one chunk holds until it.
    static let upload: ShareT3Link.Upload = { path, chunk, offset, total, sha256, contentType in
        let attempt = offset == 0 ? attempts.withLock { $0 += 1; return $0 } : attempts.withLock { $0 }
        if has("-diagnostics-share-upload-fails"), offset == 0 {
            if attempt == 1 { return T3Upload.Answer(status: 503, errorCode: "t3_unavailable") }
            try await hold("share-upload")
        }
        if has("-diagnostics-share-large-video"), offset >= 1024 * 1024 { try await hold("video-upload") }
        if has("-diagnostics-share-video-with-image"), offset == 0 { try await hold("video-upload") }
        return T3ComposerRecipe.uploadAnswer(path: path, chunk: chunk, offset: offset, total: total, sha256: sha256, contentType: contentType)
    }

    private static func hold(_ signal: String) async throws {
        while !DiagnosticSubagentFixture.signalled(signal) { try await Task.sleep(for: .milliseconds(100)) }
    }

    /// What the studio's T3 received, for `share-fixture-result` once the
    /// sheet finished: each chat created (agent and model) and each message
    /// (its chat, queued or not, and its attachments as T3 holds them).
    @MainActor static func received() async -> String {
        let server = studio.server
        var lines: [String] = []
        for case .threadCreate(let create) in await server.threadActions {
            if case .string(let instance) = create.modelSelection.instanceId, case .string(let model) = create.modelSelection.model {
                lines.append("Created \(instance) \(model)")
            }
        }
        for message in await server.dispatched {
            let queued: Bool
            if case .queueAfterActive = message.dispatchMode { queued = true } else { queued = false }
            let files = message.attachments.map { attachment -> String in
                switch attachment {
                case .image(let image): "\(image.name) \(image.mimeType) \(image.sizeBytes)"
                case .file(let file): "\(file.name) \(file.mimeType) \(file.sizeBytes)"
                default: "attachment"
                }
            }
            lines.append((queued ? "Queued in " : "Sent to ") + message.threadId + (files.isEmpty ? "" : " with " + files.joined(separator: ", ")))
        }
        let uploads = T3ComposerRecipe.uploaded
        if !uploads.isEmpty { lines.append("Uploads verified: \(uploads.count) of \(attempts.withLock { $0 }) started") }
        return lines.isEmpty ? "Nothing received" : lines.joined(separator: "\n")
    }
}

struct DiagnosticShareFixtureView: View {
    @StateObject private var model: ShareModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var presented = true
    @State private var finished: String?

    init() {
        let done = FixtureFinish()
        _model = StateObject(wrappedValue: ShareModel(journal: DiagnosticShareFixture.journal(),
                                                      readConnections: { DiagnosticShareFixture.savedConnections },
                                                      openT3: DiagnosticShareFixture.openT3, finish: { done.sent($0) }))
        _done = State(initialValue: done)
    }
    @State private var done: FixtureFinish

    var body: some View {
        VStack(spacing: 12) {
            Text(finished ?? "Share fixture").font(.headline).multilineTextAlignment(.center)
                .accessibilityIdentifier("share-fixture-result")
            Button("Share again") { presented = true }.accessibilityIdentifier("share-fixture-reopen")
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .sheet(isPresented: $presented) {
            ShareView(model: model, themeID: ProcessInfo.processInfo.diagnosticThemeOverride ?? UserDefaults.standard.string(forKey: WonderTheme.storageKey))
                .dynamicTypeSize(DiagnosticShareFixture.has("-diagnostics-share-large-type") ? .accessibility5 : dynamicTypeSize)
                .background {
                    GeometryReader { geometry in DuoGeometryEvidence(geometry: geometry, priority: 100, ownsControls: true) }
                }
        }
        .task { model.start(providers: DiagnosticShareFixture.providers()) }
        .task {
            // The extension closes when the share finished; the fixture shows what T3 received.
            for await sent in done.events where sent {
                // The sheet stays a while on Sent or Queued, so a scenario on a slow
                // simulator sees it before the sheet closes on what T3 received.
                try? await Task.sleep(for: .seconds(12))
                presented = false
                finished = await DiagnosticShareFixture.received()
            }
        }
    }
}

/// The sheet's finish, as a stream the fixture view reads.
@MainActor private final class FixtureFinish {
    let events: AsyncStream<Bool>
    private let sink: AsyncStream<Bool>.Continuation
    init() { (events, sink) = AsyncStream.makeStream() }
    nonisolated func sent(_ value: Bool) { sink.yield(value) }
}

/// The real upload client talks to this isolated, signal-held HTTP peer. It
/// validates offsets and final bytes; no message endpoint or real host is used.
final class DiagnosticVideoUploadProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var cancelledIDs: Set<String> = []
    nonisolated(unsafe) private static var completedIDs: Set<String> = []
    static func verifiedShare(attachmentIDs: [String]) -> Bool {
        lock.withLock { !cancelledIDs.isEmpty && !completedIDs.isEmpty &&
            cancelledIDs.isDisjoint(with: completedIDs) && Set(attachmentIDs) == completedIDs }
    }
    static func completedShare(attachmentIDs: [String]) -> Bool {
        lock.withLock { !completedIDs.isEmpty && Set(attachmentIDs) == completedIDs &&
            attachmentIDs.allSatisfy { sessions[$0]?.metadata["mimeType"] as? String == "video/mp4" &&
                sessions[$0]?.metadata["name"] as? String == "Screen Recording.mp4" } }
    }
    private static var chunkBytes: Int { DiagnosticShareFixture.has("-diagnostics-share-large-video") ? 1024 * 1024 : 4096 }
    nonisolated(unsafe) private static var sessions: [String: (metadata: [String: Any], bytes: Data)] = [:]
    nonisolated(unsafe) private static var released = false
    private let stopLock = NSLock()
    private var stopped = false
    static let api: PairingAPI = {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DiagnosticVideoUploadProtocol.self]
        return PairingAPI(configuration: config)
    }()
    override class func canInit(with request: URLRequest) -> Bool {
        request.url?.host?.hasSuffix(".invalid") == true && request.url?.path.contains("/files/uploads") == true
    }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() { stopLock.withLock { stopped = true } }
    override func startLoading() {
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 8192)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                guard count > 0 else { break }
                body.append(contentsOf: buffer.prefix(count))
            }
        }
        let payload = body
        let offset = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["offset"] as? Int ?? 0
        if request.httpMethod == "PATCH", offset >= Self.chunkBytes, !Self.lock.withLock({ Self.released }) {
            DiagnosticSubagentFixture.afterSignal("video-upload") { [self] in
                Self.lock.withLock { Self.released = true }
                respond(payload)
            }
        } else { respond(payload) }
    }
    private func respond(_ body: Data) {
        guard !stopLock.withLock({ stopped }) else { return }
        let path = request.url!.path
        let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
        let result: (Int, [String: Any]) = Self.lock.withLock {
            let id = path.hasSuffix("/uploads") ? json["clientUploadId"] as? String ?? "" :
                (path.hasSuffix("/complete") ? request.url!.deletingLastPathComponent().lastPathComponent : request.url!.lastPathComponent)
            if request.httpMethod == "DELETE" { Self.sessions[id] = nil; Self.cancelledIDs.insert(id); return (200, [:]) }
            if path.hasSuffix("/uploads"), Self.sessions[id] == nil {
                guard !Self.cancelledIDs.contains(id) else { return (409, [:]) }
                Self.sessions[id] = (json, Data())
            }
            guard var session = Self.sessions[id] else { return (404, [:]) }
            if request.httpMethod == "PATCH" {
                guard json["offset"] as? Int == session.bytes.count,
                      let encoded = json["contentBase64"] as? String, let bytes = Data(base64Encoded: encoded), bytes.count <= Self.chunkBytes else { return (409, [:]) }
                session.bytes.append(bytes); Self.sessions[id] = session
            }
            let total = session.metadata["byteSize"] as? Int ?? 0
            var reply: [String: Any] = ["uploadId": id, "receivedBytes": session.bytes.count, "totalBytes": total,
                "maxChunkBytes": Self.chunkBytes, "state": "uploading"]
            if path.hasSuffix("/complete") {
                guard session.bytes.count == total, ConversationFile.digest(session.bytes) == session.metadata["sha256"] as? String else { return (422, [:]) }
                Self.completedIDs.insert(id)
                reply["state"] = "complete"
                reply["file"] = ["id": id, "name": session.metadata["name"]!, "mimeType": session.metadata["mimeType"]!,
                    "byteSize": total, "sha256": session.metadata["sha256"]!, "state": "available", "updatedAt": "2026-10-28"]
            }
            return (200, reply)
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: result.0, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: result.1))
        client?.urlProtocolDidFinishLoading(self)
    }
}
#endif

import CryptoKit
import Foundation
import XCTest
@testable import WonderPairing

/// The phone's T3 stack live through the sealed channel: pair with Cupola's
/// TypeScript host (HOST-T3-SOCKET, `CUPOLA_T3_SOCKET=1`), open the sealed
/// connection with `PairingAPI`, open a `t3.socket` with `T3SocketPipe`, and
/// drive `T3ChatStore` over `T3RPC`: the shell snapshot, then a thread's
/// snapshot. Also sends one signed `runtime-request.respond` for a request
/// that does not exist: the host must accept the signature and pass it to T3,
/// whose own answer is a typed failure, not the host's refusal.
///
/// Skipped unless T3SOCKET_LIVE_HOST names the details file written by
/// `node clients/t3/cupola/modules/t3-socket/test/phoneHost.ts <file>`.
/// T3SOCKET_LIVE_LOG writes the log to a file. Uses no model: the thread is
/// created, never sent to.
final class T3SocketLiveTests: XCTestCase {
    struct Host: Decodable, Sendable { let cupolaPort: Int; let origin: String; let capability: String; let pin: String; let projectId: String }

    func testLivePairOpenShellAndThreadSnapshot() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let path = environment["T3SOCKET_LIVE_HOST"] else {
            throw XCTSkip("set T3SOCKET_LIVE_HOST to the file phoneHost.ts wrote to run against Cupola's TypeScript host")
        }
        let host = try JSONDecoder().decode(Host.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        let log = LiveLog(path: environment["T3SOCKET_LIVE_LOG"])
        try await withHangGuard(seconds: 120) {
            try await runLive(host, log: log)
        }
    }
}

/// One HTTP call to the host on loopback: as the phone (its public `Origin`)
/// or as the computer's owner (the loopback capability).
private func http(_ host: T3SocketLiveTests.Host, _ method: String, _ path: String, owner: Bool = false,
                  body: some Encodable) async throws -> (Int, Data) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(host.cupolaPort)\(path)")!, timeoutInterval: 30)
    request.httpMethod = method
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if owner { request.setValue(host.capability, forHTTPHeaderField: "x-wonder-loopback-capability") }
    else { request.setValue(host.origin, forHTTPHeaderField: "Origin") }
    request.httpBody = try JSONEncoder().encode(body)
    let (data, response) = try await URLSession.shared.data(for: request)
    return ((response as! HTTPURLResponse).statusCode, data)
}

private struct Empty: Encodable {}

@MainActor
private func runLive(_ host: T3SocketLiveTests.Host, log: LiveLog) async throws {
    // 1. Pair: the owner makes an offer, the phone claims it with its key, the
    //    owner confirms the phone's code, the phone signs the challenge.
    let key = P256.Signing.PrivateKey()
    let sign: SealedRPC.Sign = { data in try key.signature(for: data).rawRepresentation.base64URL }
    let (offerStatus, offerData) = try await http(host, "POST", "/api/v1/pairing/offers", owner: true, body: Empty())
    XCTAssertEqual(offerStatus, 201, String(decoding: offerData, as: UTF8.self))
    let humanCode = try XCTUnwrap((try JSONSerialization.jsonObject(with: offerData) as? [String: Any])?["humanCode"] as? String)
    struct ClaimBody: Encodable { let humanCode: String; let publicKey: PublicKey; let label: String; let model: String; let sessionExpiration = "never" }
    let (claimStatus, claimData) = try await http(host, "POST", "/api/v1/pairing/code",
                                                  body: ClaimBody(humanCode: humanCode, publicKey: PublicKey(key.publicKey), label: "Cupola live check", model: "iPhone12,1"))
    XCTAssertEqual(claimStatus, 200, String(decoding: claimData, as: UTF8.self))
    let claim = try JSONDecoder().decode(Claim.self, from: claimData)
    try claim.challenge.validate(origin: host.origin, hostID: nil, deviceID: claim.deviceId)
    struct Confirm: Encodable { let code: String }
    let (confirmStatus, _) = try await http(host, "POST", "/api/v1/pairing/pending/\(claim.deviceId)/confirm", owner: true,
                                            body: Confirm(code: claim.challenge.verificationCode))
    XCTAssertEqual(confirmStatus, 204)
    struct Signed: Encodable { let challengeId: String; let signature: String }
    let (sessionStatus, sessionData) = try await http(host, "POST", "/api/v1/pairing/session",
                                                      body: Signed(challengeId: claim.challenge.challengeId, signature: try await sign(claim.challenge.transcript)))
    XCTAssertEqual(sessionStatus, 200, String(decoding: sessionData, as: UTF8.self))
    let credential = try JSONDecoder().decode(Credential.self, from: sessionData)
    log.line("paired: deviceId=\(credential.deviceId) hostInstallationId=\(credential.hostInstallationId) verificationCode=\(claim.challenge.verificationCode)")

    // 2. The app's PairingAPI opens the sealed connection; only the socket's
    //    address is loopback instead of the public origin's.
    let api = PairingAPI(configuration: .ephemeral, sealedSocket: { request in
        var loopback = request
        var components = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!
        components.scheme = "ws"; components.host = "127.0.0.1"; components.port = host.cupolaPort
        loopback.url = components.url
        return WebSocketSealedSocket.open(loopback, in: URLSession(configuration: .ephemeral))
    })
    let sealed = try await api.sealedConnection(origin: host.origin, credential: credential, pin: host.pin, sign: sign)
    let advertised = await sealed.t3Socket
    let capability = try XCTUnwrap(advertised, "the host did not advertise t3Socket")
    log.line("sealed connection signed in; t3Socket: protocol=\(capability.orchestrationProtocol) deviceKind=\(capability.deviceKind) maxInbound=\(capability.maxInboundFrameBytes) maxOutbound=\(capability.maxOutboundFrameBytes) maxSockets=\(capability.maxSockets)")
    XCTAssertEqual(capability.deviceKind, "phone")

    // 3. T3 over the sealed connection.
    let pipe = T3SocketPipe(api: api, origin: host.origin, credential: credential, pin: host.pin, sign: sign)
    let rpc = T3RPC(pipe: pipe)
    var events = rpc.events.makeAsyncIterator()
    try await rpc.connect()
    log.line("t3.open: \(String(describing: await events.next()))")
    log.line("Ping round trip through the sealed channel: \(try await rpc.ping())")
    let config = try await rpc.call("server.getConfig", payloadJSON: Data("{}".utf8))
    log.line("server.getConfig: \(config.count) bytes of T3's own configuration")
    // The whole configuration in the phone's generated types. T3 Code v0.1.11 added
    // the two settings and the capabilities below; a host that has them is v0.1.11 or later.
    let typed = try JSONDecoder().decode(T3ServerConfig.self, from: config)
    let capabilities = typed.environment.capabilities
    log.line("server.getConfig decoded: providers=\(typed.providers.count) enablePreviewTunnel=\(String(describing: typed.settings.enablePreviewTunnel)) usageHistoryRetentionDays=\(String(describing: typed.settings.usageHistoryRetentionDays)) issues=\(String(describing: capabilities.issues)) issueLinkedThreads=\(String(describing: capabilities.issueLinkedThreads)) previewTunnelSetting=\(String(describing: capabilities.previewTunnelSetting))")
    XCTAssertNotNil(typed.settings.usageHistoryRetentionDays, "this host is older than T3 Code v0.1.11")
    XCTAssertEqual(capabilities.issues, true)

    // A chat to open: thread.create is in the phone's table.
    let threadId = "thread:phone-live:\(UUID().uuidString)"
    let create: [String: Any] = [
        "type": "thread.create", "createdBy": "user", "creationSource": "mobile",
        "commandId": "command:phone-live:\(UUID().uuidString)", "threadId": threadId, "projectId": host.projectId,
        "title": "Phone live check", "modelSelection": ["instanceId": "devReplay", "model": "multi-turn"],
        "runtimeMode": "approval-required", "interactionMode": "default", "branch": NSNull(), "worktreePath": NSNull(),
    ]
    let receipt = try await rpc.call("orchestration.dispatchCommand", payloadJSON: JSONSerialization.data(withJSONObject: create))
    log.line("thread.create \(threadId): \(String(decoding: receipt, as: UTF8.self))")

    // 4. The phone's chat store: the shell, then the thread's snapshot.
    let store = T3ChatStore(rpc: rpc)
    var updates = store.updates().makeAsyncIterator()
    store.start()
    while store.shell.snapshot?.threads.contains(where: { $0.id == threadId }) != true {
        guard await updates.next() != nil else { return XCTFail("the store ended before the shell snapshot") }
    }
    let shell = try XCTUnwrap(store.shell.snapshot)
    log.line("subscribeShell snapshot: status=\(store.shell.status) schemaVersion=\(shell.schemaVersion) snapshotSequence=\(shell.snapshotSequence) projects=\(shell.projects.count) threads=\(shell.threads.count)")
    for thread in shell.threads { log.line("  thread id=\(thread.id) title=\(thread.title)") }
    store.open(threadId)
    while store.thread(threadId)?.projection == nil {
        guard await updates.next() != nil else { return XCTFail("the store ended before the thread snapshot") }
    }
    let thread = try XCTUnwrap(store.thread(threadId))
    let projection = try XCTUnwrap(thread.projection)
    log.line("subscribeThread snapshot: status=\(thread.status) sequence=\(thread.sequence) messages=\(projection.messages.count) runs=\(projection.runs.count) nodes=\(projection.nodes.count)")

    // Both streams go live (past T3's completion marker), and a change made
    // now arrives as a live shell event through the socket.
    while store.shell.status != .live || store.thread(threadId)?.status != .live {
        guard await updates.next() != nil else { return XCTFail("the store ended before going live") }
    }
    log.line("live: shell=\(store.shell.status) thread=\(store.thread(threadId)!.status)")
    let renamed = "Phone live check, renamed"
    let rename: [String: Any] = ["type": "thread.metadata.update", "commandId": "command:phone-live:\(UUID().uuidString)",
                                 "threadId": threadId, "title": renamed]
    let renameReceipt = try await rpc.call("orchestration.dispatchCommand", payloadJSON: JSONSerialization.data(withJSONObject: rename))
    log.line("thread.metadata.update: \(String(decoding: renameReceipt, as: UTF8.self))")
    while store.shell.snapshot?.threads.first(where: { $0.id == threadId })?.title != renamed {
        guard await updates.next() != nil else { return XCTFail("the store ended before the rename arrived") }
    }
    log.line("shell event applied: title=\(renamed) snapshotSequence=\(store.shell.snapshot!.snapshotSequence)")

    // 5. A signed answer: the host verifies the signature and forwards it; T3
    //    answers for itself (no such request). A refusal would be the host's.
    let respond: [String: Any] = ["type": "runtime-request.respond", "commandId": "command:phone-live:\(UUID().uuidString)",
                                  "threadId": threadId, "requestId": "rr-phone-live", "decision": "accept"]
    do {
        let answer = try await rpc.call("orchestration.dispatchCommand", payloadJSON: JSONSerialization.data(withJSONObject: respond))
        log.line("signed runtime-request.respond reached T3, which answered: \(String(decoding: answer, as: UTF8.self))")
    } catch let error as T3RPCError {
        if case .refused = error { XCTFail("the host refused the phone's signed answer: \(error)") }
        log.line("signed runtime-request.respond reached T3, which answered: \(error)")
    }
    await store.shutdown()
    await rpc.close()
    await api.closeSealed()
    log.line("closed")
}

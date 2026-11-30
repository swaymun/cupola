import CryptoKit
import XCTest
@testable import WonderPairing

/// The phone's side of `t3.socket` (docs/protocol/RPC.md, "T3 socket"),
/// driven by the spec's vectors in tests/fixtures/t3-socket/.
final class T3SocketPipeTests: XCTestCase {
    let credential = try! JSONDecoder().decode(Credential.self, from: Data(#"{"sessionToken":"session-token","deviceId":"phone","csrfToken":"csrf-token","hostInstallationId":"host"}"#.utf8))

    static let fixtures = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("tests/fixtures/t3-socket")

    static func vector(_ name: String) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: Data(contentsOf: fixtures.appendingPathComponent(name))) as! [String: Any]
    }

    /// `initialize`'s capabilities in stream.json.
    static func advertised() throws -> [String: Any] {
        let steps = try vector("stream.json")["steps"] as! [[String: Any]]
        let reply = steps.compactMap { $0["h"] as? [String: Any] }.first { $0["id"] as? Int == 1 }!
        return ((reply["result"] as! [String: Any])["capabilities"] as! [String: Any])["t3Socket"] as! [String: Any]
    }

    /// Every call the host received, in order, for awaiting a send.
    struct Call: @unchecked Sendable { let method: String; let params: [String: Any] }
    final class Calls: @unchecked Sendable {
        let stream: AsyncStream<Call>
        let continuation: AsyncStream<Call>.Continuation
        init() { (stream, continuation) = AsyncStream.makeStream() }
    }

    private func connected(_ host: FakeSealedHost) async throws -> SealedRPC {
        let client = SealedRPC(socket: host, origin: host.origin)
        try await client.connect(pin: host.pin, credential: credential) { _ in "device-signature" }
        return client
    }

    /// A host that opens `t3s_1` and answers every other call with `{}` or
    /// `answer`'s error, reporting each call on `calls`.
    private func socketHost(answering answer: @escaping @Sendable (String, [String: Any]) -> [String: Any]? = { _, _ in nil }) throws -> (FakeSealedHost, Calls) {
        let host = FakeSealedHost(origin: SealedRPCTests.relay)
        host.t3Socket = try Self.advertised()
        let calls = Calls()
        host.respond = { method, params in
            calls.continuation.yield(Call(method: method, params: params))
            if let error = answer(method, params) { return [["jsonrpc": "2.0", "error": error]] }
            return [["jsonrpc": "2.0", "result": method == "t3.open" ? ["id": "t3s_1"] : [:]]]
        }
        return (host, calls)
    }

    /// A socket's frames, read under the hang guard.
    final class Reader: @unchecked Sendable {
        private var iterator: AsyncThrowingStream<String, Error>.Iterator
        init(_ frames: AsyncThrowingStream<String, Error>) { iterator = frames.makeAsyncIterator() }
        func next() async throws -> String? { try await iterator.next() }
    }

    /// Hang guard for one awaited step: 30 s, far past any real wait.
    private func within<T: Sendable>(_ body: @escaping @Sendable () async throws -> T) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await body() }
            group.addTask {
                try await Task.sleep(for: .seconds(30))
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    // MARK: Capability

    /// A host without `t3Socket` signs in exactly as before, and the pipe
    /// refuses without sending anything `t3.*`.
    func testAHostWithoutTheCapabilityGetsNothingT3() async throws {
        let host = FakeSealedHost(origin: SealedRPCTests.relay)
        let rpc = try await connected(host)
        let socket = await rpc.t3Socket
        XCTAssertNil(socket)
        do {
            _ = try await T3SocketPipe(rpc).connect()
            XCTFail("opened a T3 socket on an old host")
        } catch T3PipeError.connectFailed {}
        do {
            try await rpc.t3Send("t3s_1", frame: "{}")
            XCTFail("sent on an old host")
        } catch { XCTAssertEqual(error as? T3SocketFailure, .unavailable) }
        XCTAssertEqual(host.received.compactMap { $0["method"] as? String }, ["auth.challenge", "initialize"])
        // The sign-in itself is unchanged: the phone advertises nothing new.
        let params = host.received.last?["params"] as? [String: Any]
        XCTAssertEqual(params?["capabilities"] as? [String: Bool], ["compactView": true])
        // A stray notification from such a host is ignored and the connection stays up.
        host.push(["jsonrpc": "2.0", "method": "t3.closed", "params": ["id": "t3s_1", "code": 1006, "reason": ""]])
        _ = try await rpc.call("ping", params: nil)
        let open = await rpc.isOpen
        XCTAssertTrue(open)
    }

    func testTheCapabilityIsReadFromTheSignInReply() async throws {
        let (host, _) = try socketHost()
        let rpc = try await connected(host)
        let socket = await rpc.t3Socket
        XCTAssertEqual(socket?.orchestrationProtocol, 2)
        XCTAssertEqual(socket?.deviceKind, "phone")
        XCTAssertEqual(socket?.maxInboundFrameBytes, 262_144)
        XCTAssertEqual(socket?.maxOutboundFrameBytes, 16_777_216)
        XCTAssertEqual(socket?.maxSockets, 4)
    }

    // MARK: Limits

    /// limits.json: a frame of exactly 256 KiB goes as two 128 KiB parts that
    /// join to it; one byte more is refused on the phone with the host's own
    /// words, nothing of it is sent, and the socket stays open.
    func testInboundFramesAreSentInPartsAndRefusedPastTheLimit() async throws {
        let vectors = try Self.vector("limits.json")["vectors"] as! [[String: Any]]
        func built(_ vector: [String: Any]) -> (frame: String, partBytes: Int) {
            let build = vector["build"] as! [String: Any]
            let template = build["template"] as! String, fill = build["fill"] as! String
            let size = build["frameBytes"] as! Int
            let frame = template.replacingOccurrences(of: "@FILL@", with: String(repeating: fill, count: size - template.utf8.count + "@FILL@".utf8.count))
            XCTAssertEqual(frame.utf8.count, size)
            return (frame, build["partBytes"] as! Int)
        }
        let fits = built(vectors.first { $0["name"] as? String == "phone: an inbound frame of exactly 256 KiB is forwarded" }!)
        let over = vectors.first { $0["name"] as? String == "phone: an inbound frame one byte over 256 KiB is refused" }!
        let refusal = ((over["expect"] as! [String: Any])["sendAnswers"] as! [[String: Any]]).last!

        let (host, calls) = try socketHost()
        let rpc = try await connected(host)
        let connection = try await within { try await T3SocketPipe(rpc).open() }
        var received = calls.stream.makeAsyncIterator()
        _ = await received.next() // t3.open

        connection.send(fits.frame)
        var parts: [[String: Any]] = []
        while parts.last?["more"] as? Bool != false {
            let call = await received.next()!, params = call.params
            XCTAssertEqual(call.method, "t3.send")
            parts.append(params.merging(["more": params["more"] ?? false]) { a, _ in a })
        }
        XCTAssertEqual(parts.map { ($0["frame"] as! String).utf8.count }, [fits.partBytes, fits.frame.utf8.count - fits.partBytes])
        XCTAssertEqual(parts.map { $0["more"] as! Bool }, [true, false])
        XCTAssertEqual(parts.map { $0["frame"] as! String }.joined(), fits.frame)
        // Every part fits the call budget even when escaping doubles it.
        for frame in [fits.frame, String(repeating: "\"", count: 200_000), String(repeating: "\u{1}", count: 100_000)] {
            for part in SealedRPC.t3Parts(frame) {
                let call = try JSONSerialization.data(withJSONObject: ["id": "t3s_1", "frame": String(part), "more": true])
                XCTAssertLessThanOrEqual(call.count + 64, SealedBudget.request)
            }
            XCTAssertEqual(SealedRPC.t3Parts(frame).joined(), frame)
        }

        var refusals = connection.refusals!.makeAsyncIterator()
        connection.send(built(over).frame)
        connection.send(#"{"_tag":"Ping"}"#)
        let refused = await refusals.next()
        XCTAssertEqual(refused, T3SocketRefusal(requestId: "60", code: refusal["code"] as! Int, message: refusal["message"] as! String))
        // Nothing of the refused frame went out; the next frame did.
        let call = await received.next()!
        XCTAssertEqual(call.method, "t3.send")
        XCTAssertEqual(call.params as NSDictionary, ["id": "t3s_1", "frame": #"{"_tag":"Ping"}"#])
    }

    /// A refused frame (requests.json: a tag not in the phone's table) fails
    /// only its request; the socket keeps carrying frames both ways.
    func testARefusedFrameLeavesTheSocketOpen() async throws {
        let vectors = try Self.vector("requests.json")["vectors"] as! [[String: Any]]
        let refused = vectors.first { $0["deviceKind"] as? String == "phone" && ($0["expect"] as? [String: Any])?["error"] != nil
            && ($0["frame"] as? String)?.contains(#""_tag":"Request""#) == true }!
        let frame = refused["frame"] as! String
        nonisolated(unsafe) let error = (refused["expect"] as! [String: Any])["error"] as! [String: Any]
        let (host, _) = try socketHost { method, params in method == "t3.send" && params["frame"] as? String == frame ? error : nil }
        let rpc = try await connected(host)
        let connection = try await within { try await T3SocketPipe(rpc).open() }
        var refusals = connection.refusals!.makeAsyncIterator()
        connection.send(frame)
        let refusal = await refusals.next()
        XCTAssertEqual(refusal?.code, error["code"] as? Int)
        XCTAssertEqual(refusal?.message, error["message"] as? String)
        XCTAssertEqual(refusal?.requestId, T3SocketConnection.requestId(frame))
        XCTAssertNotNil(refusal?.requestId)
        host.push(["jsonrpc": "2.0", "method": "t3.frame", "params": ["id": "t3s_1", "frame": #"{"_tag":"Pong"}"#, "more": false]])
        var frames = connection.frames.makeAsyncIterator()
        let pong = try await frames.next()
        XCTAssertEqual(pong, #"{"_tag":"Pong"}"#)
    }

    /// limits.json: T3's 1 MiB frame arrives in three parts and reads as one;
    /// past 16 MiB the socket ends (the host's `t3.closed` 1009, or the phone's
    /// own bound when the parts keep coming), and the phone closes it.
    func testOutboundFramesJoinAndEndTheSocketPastTheLimit() async throws {
        let vectors = try Self.vector("limits.json")["vectors"] as! [[String: Any]]
        let joined = vectors.first { $0["t3FrameBytes"] as? Int == 1_048_576 }!["expect"] as! [String: Any]
        let tooLarge = (vectors.first { $0["t3FrameBytes"] as? Int == 16_777_217 }!["expect"] as! [String: Any])["notifications"] as! [[String: Any]]
        let (host, calls) = try socketHost()
        let rpc = try await connected(host)
        let pipe = T3SocketPipe(rpc)

        let first = try await within { try await pipe.open() }
        let sizes = joined["partBytes"] as! [Int], more = joined["more"] as! [Bool]
        let parts = zip(sizes, "abc").map { String(repeating: $1, count: $0) }
        for (part, more) in zip(parts, more) {
            host.push(["jsonrpc": "2.0", "method": "t3.frame", "params": ["id": "t3s_1", "frame": part, "more": more]])
        }
        var frames = first.frames.makeAsyncIterator()
        let frame = try await frames.next()
        XCTAssertEqual(frame, parts.joined())
        XCTAssertEqual(frame?.utf8.count, 1_048_576)
        for notification in tooLarge { host.push(notification) }
        do {
            _ = try await frames.next()
            XCTFail("a 1009 close did not end the socket")
        } catch { XCTAssertEqual(error as? T3SocketFailure, .closed(code: 1009, reason: "frame_too_large")) }

        // The phone's own bound, for parts that pass 16 MiB without a close.
        let second = try await within { try await pipe.open() }
        var received = calls.stream.makeAsyncIterator()
        let part = String(repeating: "x", count: 393_216)
        for _ in 0..<(16_777_216 / 393_216 + 1) {
            host.push(["jsonrpc": "2.0", "method": "t3.frame", "params": ["id": "t3s_1", "frame": part, "more": true]])
        }
        var secondFrames = second.frames.makeAsyncIterator()
        do {
            _ = try await secondFrames.next()
            XCTFail("an oversized frame was assembled")
        } catch { XCTAssertEqual(error as? T3SocketFailure, .frameTooLarge) }
        var methods: [String] = []
        while methods.last != "t3.close" { methods.append(await received.next()!.method) }
        XCTAssertEqual(methods, ["t3.open", "t3.open", "t3.close"])
    }

    /// A dropped sealed connection ends its sockets with `.closed`.
    func testTheSocketsEndWithTheirConnection() async throws {
        let (host, _) = try socketHost()
        let rpc = try await connected(host)
        let connection = try await within { try await T3SocketPipe(rpc).open() }
        host.close()
        var frames = connection.frames.makeAsyncIterator()
        do {
            _ = try await frames.next()
            XCTFail("the socket outlived its connection")
        } catch { XCTAssertEqual(error as? SealedRPCFailure, .closed) }
    }

    // MARK: Round trip

    /// stream.json, as the phone sees it: open, a stream with Chunk/Ack/Exit
    /// (one frame arriving before its send's answer), close, a send after
    /// close that never leaves the phone, and a second socket that T3 drops.
    /// The host's answers and notifications are the vector's, in its order.
    func testTheStreamVectorRoundTrips() async throws {
        /// One phone call and what the host sends for it, answer included, in vector order.
        struct Exchange { var method: String; var params: [String: Any]; var vectorID: Int
                          var answer: [String: Any]?; var messages: [[String: Any]] = [] }
        var exchanges: [Exchange] = []
        var skipped: Set<Int> = []
        for step in try Self.vector("stream.json")["steps"] as! [[String: Any]] where step["abridged"] == nil {
            if let c = step["c"] as? [String: Any] {
                let method = c["method"] as! String, id = c["id"] as! Int
                // http.request is not this unit's; the vector's send after close
                // is a client the phone never is.
                if method == "http.request" || (method == "t3.send" && exchanges.last?.method == "t3.close") { skipped.insert(id); continue }
                exchanges.append(Exchange(method: method, params: c["params"] as! [String: Any], vectorID: id))
            } else if let h = step["h"] as? [String: Any] {
                if let id = h["id"] as? Int {
                    if skipped.contains(id) { continue }
                    let index = exchanges.lastIndex { $0.vectorID == id }!
                    exchanges[index].answer = h
                    exchanges[index].messages.append(h)
                } else {
                    exchanges[exchanges.count - 1].messages.append(h)
                }
            }
        }
        XCTAssertEqual(exchanges.map(\.method), ["t3.open", "t3.send", "t3.send", "t3.send", "t3.send", "t3.send", "t3.close", "t3.open"])

        let host = FakeSealedHost(origin: SealedRPCTests.relay)
        host.t3Socket = try Self.advertised()
        // One frame (the subscribeShell chunk) comes before its send's answer.
        XCTAssertTrue(exchanges.contains { $0.messages.first?["method"] as? String == "t3.frame" })
        let script = Script(exchanges.map { ($0.method, $0.params, $0.messages) })
        host.respond = { method, params in script.answer(method, params) }
        let rpc = try await connected(host)
        let pipe = T3SocketPipe(rpc)

        var connection: T3SocketConnection?
        var frames: Reader?
        for exchange in exchanges {
            switch exchange.method {
            case "t3.open":
                let opened: T3SocketConnection
                do { opened = try await within { try await pipe.open() } } catch {
                    XCTFail("\(error) \(script.mismatches)"); return
                }
                XCTAssertEqual(opened.id, (exchange.answer?["result"] as? [String: Any])?["id"] as? String)
                connection = opened
                frames = Reader(opened.frames)
            case "t3.send": connection!.send(exchange.params["frame"] as! String)
            default:
                connection!.close()
                // Closed by the phone: the frames end without an error...
                let reader = frames!
                let last = try await within { try await reader.next() }
                XCTAssertNil(last)
                // ...and a later send never reaches the host (the script fails on it).
                connection!.send(#"{"_tag":"Ack","requestId":"2"}"#)
            }
            for note in exchange.messages where note["method"] != nil {
                let params = note["params"] as! [String: Any]
                if note["method"] as? String == "t3.frame" {
                    let reader = frames!
                    let frame = try await within { try await reader.next() }
                    XCTAssertEqual(frame, params["frame"] as? String)
                } else {
                    do {
                        let reader = frames!
                        _ = try await within { try await reader.next() }
                        XCTFail("a dropped socket did not end its frames")
                    } catch {
                        XCTAssertEqual(error as? T3SocketFailure, .closed(code: 1006, reason: ""))
                    }
                }
            }
        }
        XCTAssertTrue(script.isDone)
        XCTAssertTrue(script.mismatches.isEmpty, "\(script.mismatches)")
    }

    // MARK: Approval signature

    static func hex(_ text: String) -> Data {
        var data = Data(), index = text.startIndex
        while index < text.endIndex {
            let next = text.index(index, offsetBy: 2)
            data.append(UInt8(text[index..<next], radix: 16)!)
            index = next
        }
        return data
    }

    static func base64URLDecoded(_ text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }

    static func verifies(_ signature: String, _ transcript: Data, key: P256.Signing.PublicKey) -> Bool {
        guard let raw = base64URLDecoded(signature), let parsed = try? P256.Signing.ECDSASignature(rawRepresentation: raw) else { return false }
        return key.isValidSignature(parsed, for: transcript)
    }

    static func parsed(_ frame: String) -> [String: Any] {
        try! JSONSerialization.jsonObject(with: Data(frame.utf8)) as! [String: Any]
    }

    static func approvalHeader(_ frame: [String: Any]) -> [String: Any]? {
        guard let headers = frame["headers"] as? [[String]], headers.count == 1, headers[0][0] == "x-cupola-approval" else { return nil }
        return parsed(headers[0][1])
    }

    /// approval.json: for each signed respond the phone computes the vector's
    /// canonical body, hash, target and transcript, and the vector's own
    /// signature (made by the host's tooling) verifies against the phone's
    /// transcript. A changed decision no longer verifies.
    func testApprovalVectorsMatchThePhonesTranscript() throws {
        let file = try Self.vector("approval.json")
        let context = file["context"] as! [String: Any]
        let key = try P256.Signing.PublicKey(x963Representation: Self.hex(context["publicKeyX963Hex"] as! String))
        let credential = try JSONDecoder().decode(Credential.self, from: JSONSerialization.data(withJSONObject: [
            "sessionToken": "s", "deviceId": context["deviceId"]!, "csrfToken": context["sessionBinding"]!,
            "hostInstallationId": context["hostInstallationId"]!]))
        func transcript(_ frame: [String: Any]) -> Data {
            let payload = frame["payload"] as! [String: Any], header = Self.approvalHeader(frame)!
            return T3ApprovalSigner.transcript(payload: payload, threadId: payload["threadId"] as! String,
                                               requestId: payload["requestId"] as! String, nonce: header["actionNonce"] as! String,
                                               credential: credential, issuedAtMs: (header["issuedAtMs"] as! NSNumber).uint64Value)
        }
        let vectors = file["vectors"] as! [[String: Any]]
        var checked = 0
        for vector in vectors where (vector["expect"] as? [String: Any])?["forward"] != nil {
            let frame = Self.parsed(vector["frame"] as! String), payload = frame["payload"] as! [String: Any]
            if let steps = vector["steps"] as? [String: Any] {
                XCTAssertEqual(T3ApprovalSigner.canonicalJSON(payload), steps["canonicalBody"] as? String, vector["name"] as! String)
                XCTAssertEqual(T3ApprovalSigner.target(threadId: payload["threadId"] as! String, requestId: payload["requestId"] as! String),
                               steps["target"] as? String)
                XCTAssertEqual(transcript(frame), Self.hex(steps["transcriptHex"] as! String), vector["name"] as! String)
            }
            if vector["deviceKind"] as? String == "phone" {
                XCTAssertTrue(Self.verifies(Self.approvalHeader(frame)!["signature"] as! String, transcript(frame), key: key), vector["name"] as! String)
                checked += 1
            }
        }
        XCTAssertEqual(checked, 2)
        let altered = Self.parsed(vectors.first { $0["name"] as? String == "phone: the decision changed after signing" }!["frame"] as! String)
        XCTAssertFalse(Self.verifies(Self.approvalHeader(altered)!["signature"] as! String, transcript(altered), key: key))
    }

    /// The respond the phone builds from a request card (T3Requests) is the
    /// spec's signed respond: its payload in RFC 8785 form is the vector's
    /// canonical body, so the vector's own signature verifies over the
    /// transcript the phone makes for it, for an approval and for answers
    /// (one single-choice and one multiple-choice question).
    func testTheRequestCardsRespondIsTheSpecsSignedBody() throws {
        let file = try Self.vector("approval.json")
        let context = file["context"] as! [String: Any]
        let key = try P256.Signing.PublicKey(x963Representation: Self.hex(context["publicKeyX963Hex"] as! String))
        let credential = try JSONDecoder().decode(Credential.self, from: JSONSerialization.data(withJSONObject: [
            "sessionToken": "s", "deviceId": context["deviceId"]!, "csrfToken": context["sessionBinding"]!,
            "hostInstallationId": context["hostInstallationId"]!]))
        let vectors = file["vectors"] as! [[String: Any]]
        func vector(_ name: String) -> [String: Any] { vectors.first { $0["name"] as? String == name }! }
        let now = "2030-01-01T00:00:00.000Z"

        let approval = try XCTUnwrap(T3Requests.approval(T3TurnItemApprovalRequest(
            id: "item-rr-1", ordinal: 1, requestId: "rr-1", requestKind: .command, status: .waiting, threadId: "thread-1",
            type: "approval_request", updatedAt: now), thread: "thread-1"))
        let choice = try XCTUnwrap(approval.phoneChoices.first { $0.decision == "accept" })
        let accept = try XCTUnwrap(T3Requests.respond(approval, decision: choice.decision, answers: nil, commandId: "cmd-respond-1"))

        let questions = try XCTUnwrap(T3Requests.question(T3TurnItemUserInputRequest(
            id: "item-rr-2", ordinal: 2, questions: [
                T3UserInputQuestion(header: "One", id: "q1", options: [.init(description: "", label: "First")], question: "Pick one"),
                T3UserInputQuestion(header: "Two", id: "q2", multiSelect: true,
                                    options: [.init(description: "", label: "Second"), .init(description: "", label: "Third")], question: "Pick any"),
            ], requestId: "rr-2", status: .waiting, threadId: "thread-1", type: "user_input_request", updatedAt: now), thread: "thread-1"))
        let answers = try XCTUnwrap(T3Requests.answers(questions, drafts: ["q1": "First", "q2": #"["Second"]"#]))
        let answer = try XCTUnwrap(T3Requests.respond(questions, decision: nil, answers: answers, commandId: "cmd-respond-2"))

        for (command, name) in [(accept, "phone: a signed respond is verified, then forwarded without the header"),
                                (answer, "phone: answers to questions are signed in canonical (RFC 8785) form")] {
            let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as! [String: Any]
            let steps = vector(name)["steps"] as! [String: Any]
            XCTAssertEqual(T3ApprovalSigner.canonicalJSON(payload), steps["canonicalBody"] as? String, name)
            let header = Self.approvalHeader(Self.parsed(vector(name)["frame"] as! String))!
            let transcript = T3ApprovalSigner.transcript(payload: payload, threadId: "thread-1", requestId: payload["requestId"] as! String,
                                                         nonce: header["actionNonce"] as! String, credential: credential,
                                                         issuedAtMs: (header["issuedAtMs"] as! NSNumber).uint64Value)
            XCTAssertEqual(transcript, Self.hex(steps["transcriptHex"] as! String), name)
            XCTAssertTrue(Self.verifies(header["signature"] as! String, transcript, key: key), name)
        }
        // A Decline is a different body: the Allow's signature does not cover it.
        let decline = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            T3Requests.respond(approval, decision: "decline", answers: nil, commandId: "cmd-respond-1")!)) as! [String: Any]
        let signed = Self.approvalHeader(Self.parsed(vector("phone: a signed respond is verified, then forwarded without the header")["frame"] as! String))!
        XCTAssertFalse(Self.verifies(signed["signature"] as! String, T3ApprovalSigner.transcript(
            payload: decline, threadId: "thread-1", requestId: "rr-1", nonce: signed["actionNonce"] as! String, credential: credential,
            issuedAtMs: (signed["issuedAtMs"] as! NSNumber).uint64Value), key: key))
    }

    /// RFC 8785 as ECMAScript writes it: UTF-16 key order (an astral key sorts
    /// before U+FFFF, unlike UTF-8), shortest numbers, JSON.stringify's escapes.
    func testCanonicalJSONIsECMAScripts() throws {
        let value = try JSONSerialization.jsonObject(with: Data(#"{"￿":1,"𐀀":2,"b":[1.0,0.1,1e21,1e-7,123456789012,-0.0,true,false,null,"a\u0001\"/\\é\n"],"a":{}}"#.utf8))
        XCTAssertEqual(T3ApprovalSigner.canonicalJSON(value),
                       "{\"a\":{},\"b\":[1,0.1,1e+21,1e-7,123456789012,0,true,false,null,\"a\\u0001\\\"/\\\\é\\n\"],\"\u{10000}\":2,\"\u{FFFF}\":1}")
        XCTAssertEqual(T3ApprovalSigner.segment("a b/ü~"), "a%20b%2F%C3%BC~")
        XCTAssertEqual(T3ApprovalSigner.base64URL(Data([0xfb, 0xff])), "-_8")
        XCTAssertGreaterThanOrEqual(Self.base64URLDecoded(T3ApprovalSigner.randomNonce())!.count, 16)
    }

    /// Through the pipe: a respond leaves the phone with exactly one
    /// `x-cupola-approval` (replacing one it carried) whose signature
    /// verifies for this connection's credential; other frames go unchanged.
    func testThePipeSignsARespondForItsConnection() async throws {
        let vectors = try Self.vector("approval.json")["vectors"] as! [[String: Any]]
        let signedVector = Self.parsed(vectors[0]["frame"] as! String)
        var unsigned = signedVector
        unsigned["headers"] = [["x-cupola-approval", "stale"]]
        let respond = String(decoding: try JSONSerialization.data(withJSONObject: unsigned), as: UTF8.self)
        let create = #"{"_tag":"Request","id":"7","tag":"orchestration.dispatchCommand","payload":{"type":"thread.create","commandId":"c","threadId":"t/1"},"headers":[]}"#

        let deviceKey = P256.Signing.PrivateKey()
        let signer = T3ApprovalSigner(sign: { Self.base64URLFromSignature(try deviceKey.signature(for: $0)) },
                                      now: { 1_762_992_000_000 }, nonce: { "nonce-from-test-0001" })
        let (host, calls) = try socketHost()
        let rpc = try await connected(host)
        let connection = try await within { try await T3SocketPipe(rpc, approvals: signer).open() }
        var received = calls.stream.makeAsyncIterator()
        _ = await received.next() // t3.open
        connection.send(respond)
        connection.send(create)
        let sent = Self.parsed((await received.next())!.params["frame"] as! String)
        let header = try XCTUnwrap(Self.approvalHeader(sent))
        XCTAssertEqual(Array((header as NSDictionary).allKeys as! [String]).sorted(), ["actionNonce", "expectedState", "issuedAtMs", "signature"])
        XCTAssertEqual(header["actionNonce"] as? String, "nonce-from-test-0001")
        XCTAssertEqual((header["issuedAtMs"] as? NSNumber)?.uint64Value, 1_762_992_000_000)
        XCTAssertEqual(header["expectedState"] as? String, "pending")
        XCTAssertEqual(sent["payload"] as? NSDictionary, signedVector["payload"] as? NSDictionary)
        XCTAssertEqual(sent["id"] as? String, "50")
        let payload = sent["payload"] as! [String: Any]
        let transcript = T3ApprovalSigner.transcript(payload: payload, threadId: "thread-1", requestId: "rr-1",
                                                     nonce: "nonce-from-test-0001", credential: credential, issuedAtMs: 1_762_992_000_000)
        XCTAssertTrue(String(decoding: transcript, as: UTF8.self).contains("\ncsrf-token\nphone\nhost\n"))
        XCTAssertTrue(Self.verifies(header["signature"] as! String, transcript, key: deviceKey.publicKey))
        let second = (await received.next())!.params["frame"] as? String
        XCTAssertEqual(second, create)
    }

    static func base64URLFromSignature(_ signature: P256.Signing.ECDSASignature) -> String {
        T3ApprovalSigner.base64URL(signature.rawRepresentation)
    }

    // MARK: T3RPC over the socket

    /// A scripted T3 behind the fake host: `t3.send` is answered, then a
    /// Request gets its `Exit` (or, for `subscribe…` tags, a `Chunk`) as a
    /// `t3.frame` on socket `t3s_1`; `Ping` gets `Pong`. `refuse` answers
    /// a frame with the host's error instead.
    static func fakeT3(refuse: @escaping @Sendable (String) -> [String: Any]? = { _ in nil }) -> @Sendable (String, [String: Any]) -> [[String: Any]]? {
        { method, params in
            switch method {
            case "t3.open": return [["jsonrpc": "2.0", "result": ["id": "t3s_1"]]]
            case "t3.send":
                let text = params["frame"] as! String
                if let error = refuse(text) { return [["jsonrpc": "2.0", "error": error]] }
                let frame = parsed(text)
                var out: [[String: Any]] = [["jsonrpc": "2.0", "result": [:]]]
                func t3(_ message: [String: Any]) {
                    let text = String(decoding: try! JSONSerialization.data(withJSONObject: message), as: UTF8.self)
                    out.append(["jsonrpc": "2.0", "method": "t3.frame", "params": ["id": "t3s_1", "frame": text, "more": false]])
                }
                switch frame["_tag"] as? String {
                case "Ping": t3(["_tag": "Pong"])
                case "Request":
                    let id = frame["id"] as! String, tag = frame["tag"] as! String
                    if tag.hasPrefix("orchestration.subscribe") {
                        t3(["_tag": "Chunk", "requestId": id, "values": [["kind": "snapshot", "tag": tag]]])
                    } else {
                        t3(["_tag": "Exit", "requestId": id, "exit": ["_tag": "Success", "value": ["tag": tag]]])
                    }
                default: break
                }
                return out
            default: return nil
            }
        }
    }

    /// approval.json's unsigned respond: the host refuses it, so T3 never
    /// answers; T3RPC fails that call with the host's words, and the next call
    /// on the same socket succeeds.
    func testARefusedRespondFailsItsCallWithTheHostsWords() async throws {
        let vector = (try Self.vector("approval.json")["vectors"] as! [[String: Any]]).first { $0["name"] as? String == "phone: unsigned respond" }!
        nonisolated(unsafe) let error = (vector["expect"] as! [String: Any])["error"] as! [String: Any]
        let host = FakeSealedHost(origin: SealedRPCTests.relay)
        host.t3Socket = try Self.advertised()
        host.respond = Self.fakeT3 { frame in frame.contains("runtime-request.respond") ? error : nil }
        let rpc = try await connected(host)
        let client = T3RPC(pipe: T3SocketPipe(rpc), options: .init(pingInterval: nil))
        let payload = try JSONSerialization.data(withJSONObject: Self.parsed(vector["frame"] as! String)["payload"] as! [String: Any])
        do {
            _ = try await within { try await client.call("orchestration.dispatchCommand", payloadJSON: payload) }
            XCTFail("a refused respond succeeded")
        } catch {
            XCTAssertEqual(error as? T3RPCError, .refused(code: -32001, message: "Answer this request on a paired device that can sign it."))
            XCTAssertEqual("\(error)", "Answer this request on a paired device that can sign it.")
        }
        let value = try await within { try await client.call("server.getConfig", payload: T3NoPayload()) }
        XCTAssertEqual(Self.parsed(String(decoding: value, as: UTF8.self))["tag"] as? String, "server.getConfig")
        let opens = host.received.filter { $0["method"] as? String == "t3.open" }.count
        XCTAssertEqual(opens, 1)
        await client.close()
    }

    /// Frames pipeline: each is sealed and sent without waiting for the
    /// previous answer, up to 16 `t3.send` calls in flight; the rest wait for
    /// room and still go out in order.
    func testSendsPipelineUpToTheInFlightLimit() async throws {
        let host = FakeSealedHost(origin: SealedRPCTests.relay)
        host.t3Socket = try Self.advertised()
        let calls = Calls()
        host.respond = { method, params in
            if method == "t3.open" { return [["jsonrpc": "2.0", "result": ["id": "t3s_1"]]] }
            guard method == "t3.send" else { return nil }
            calls.continuation.yield(Call(method: method, params: params))
            return [] // held: answered by the test
        }
        let rpc = try await connected(host)
        let connection = try await within { try await T3SocketPipe(rpc).open() }
        let frames = (0..<20).map { #"{"_tag":"Ack","requestId":"\#($0)"}"# }
        for frame in frames { connection.send(frame) }
        var received = calls.stream.makeAsyncIterator()
        var sent: [String] = []
        for _ in 0..<16 { sent.append((await received.next())!.params["frame"] as! String) }
        // A call made now is read after everything already queued; the 17th
        // frame is not among them.
        _ = try await within { try await rpc.call("ping", params: nil) }
        XCTAssertEqual(host.received.filter { $0["method"] as? String == "t3.send" }.count, 16)
        // Answer the first four: four more go out.
        let ids = host.received.filter { $0["method"] as? String == "t3.send" }.map { $0["id"] as! Int }
        for id in ids.prefix(4) { host.reply(id, [:]) }
        for _ in 0..<4 { sent.append((await received.next())!.params["frame"] as! String) }
        XCTAssertEqual(sent, frames)
    }

    /// Reconnects follow the sealed connection: when it drops, the socket's
    /// calls and streams end as a connection loss, and T3RPC's next call opens
    /// a socket on whatever connection the pipe's closure then returns.
    func testReconnectingOpensASocketOnTheNewSealedConnection() async throws {
        func host() throws -> FakeSealedHost {
            let host = FakeSealedHost(origin: SealedRPCTests.relay)
            host.t3Socket = try Self.advertised()
            host.respond = Self.fakeT3()
            return host
        }
        final class Current: @unchecked Sendable {
            let lock = NSLock()
            var rpc: SealedRPC?
            func get() throws -> SealedRPC { try lock.withLock { guard let rpc else { throw SealedRPCFailure.closed }; return rpc } }
            func set(_ rpc: SealedRPC) { lock.withLock { self.rpc = rpc } }
        }
        let first = try host(), second = try host()
        let current = Current()
        current.set(try await connected(first))
        let client = T3RPC(pipe: T3SocketPipe(rpc: { try current.get() }), options: .init(pingInterval: nil))
        let shell = try await within { try await client.stream("orchestration.subscribeShell", payload: T3NoPayload()) }
        let items = StreamReader(shell)
        let snapshot = try await within { try await items.next() }
        XCTAssertEqual(Self.parsed(String(decoding: snapshot!, as: UTF8.self))["kind"] as? String, "snapshot")

        first.close()
        do {
            _ = try await within { try await items.next() }
            XCTFail("the shell stream outlived its sealed connection")
        } catch {
            XCTAssertEqual((error as? T3RPCError)?.isConnectionLoss, true, "\(error)")
        }
        current.set(try await connected(second))
        let value = try await within { try await client.call("server.getConfig", payload: T3NoPayload()) }
        XCTAssertEqual(Self.parsed(String(decoding: value, as: UTF8.self))["tag"] as? String, "server.getConfig")
        XCTAssertEqual(second.received.filter { $0["method"] as? String == "t3.open" }.count, 1)
        let resumed = StreamReader(try await within { try await client.stream("orchestration.subscribeShell", payload: T3NoPayload()) })
        let next = try await within { try await resumed.next() }
        XCTAssertNotNil(next)
        await client.close()
    }

    final class StreamReader: @unchecked Sendable {
        private var iterator: T3Stream<Data>.Iterator
        init(_ stream: T3Stream<Data>) { iterator = stream.makeAsyncIterator() }
        func next() async throws -> Data? { try await iterator.next() }
    }

    /// The host's half of a scripted exchange list: each call must be the next
    /// one in order; it answers with the vector's messages in the vector's order.
    final class Script: @unchecked Sendable {
        typealias Step = (method: String, params: [String: Any], messages: [[String: Any]])
        private let lock = NSLock()
        private var steps: [Step]
        private var wrong: [String] = []
        init(_ steps: [Step]) { self.steps = steps }
        var isDone: Bool { lock.withLock { steps.isEmpty } }
        var mismatches: [String] { lock.withLock { wrong } }

        func answer(_ method: String, _ params: [String: Any]) -> [[String: Any]] {
            lock.withLock {
                guard let step = steps.first, step.method == method, NSDictionary(dictionary: step.params).isEqual(to: params) else {
                    wrong.append("\(method) \(params)")
                    return [["jsonrpc": "2.0", "error": ["code": -32600, "message": "unexpected"]]]
                }
                steps.removeFirst()
                return step.messages
            }
        }
    }
}

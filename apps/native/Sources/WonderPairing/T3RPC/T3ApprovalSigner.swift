import CryptoKit
import Foundation

/// Signs T3's `runtime-request.respond` (an approval or a question's answer)
/// for the sealed `t3.socket` (docs/protocol/RPC.md, "T3 socket": "Approval
/// signature"). The host forwards the command only with this device's
/// `wonder-action-v1` signature in the Request header `x-cupola-approval`,
/// bound to the connection's CSRF token, over the payload in RFC 8785 (JCS)
/// form, and removes the header before T3 sees it.
public struct T3ApprovalSigner: Sendable {
    public typealias Sign = SealedRPC.Sign
    public static let header = "x-cupola-approval"
    static let action = "runtime-request.respond"
    static let expectedState = "pending"

    let sign: Sign
    let now: @Sendable () -> UInt64
    let nonce: @Sendable () -> String

    /// `sign` is the paired device key's signature over a transcript (raw
    /// `r||s`, unpadded base64url), as for every signed action.
    public init(sign: @escaping Sign,
                now: @escaping @Sendable () -> UInt64 = { UInt64(Date().timeIntervalSince1970 * 1000) },
                nonce: @escaping @Sendable () -> String = T3ApprovalSigner.randomNonce) {
        self.sign = sign
        self.now = now
        self.nonce = nonce
    }

    /// 18 random bytes, unpadded base64url: the spec asks for at least 16.
    public static func randomNonce() -> String {
        var generator = SystemRandomNumberGenerator()
        return base64URL(Data((0..<18).map { _ in UInt8.random(in: .min ... .max, using: &generator) }))
    }

    /// The payload of a frame that needs a signature: a Request
    /// `orchestration.dispatchCommand` whose command is `runtime-request.respond`.
    static func respondPayload(_ frame: [String: Any]) -> [String: Any]? {
        guard frame["_tag"] as? String == "Request", frame["tag"] as? String == "orchestration.dispatchCommand",
              let payload = frame["payload"] as? [String: Any], payload["type"] as? String == action else { return nil }
        return payload
    }

    /// Whether `frame` is a respond this signer must sign, read without
    /// parsing frames that cannot be one.
    public static func needsSignature(_ frame: String) -> Bool {
        frame.contains(action) && (try? JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any]).flatMap(respondPayload) != nil
    }

    /// `frame` with this device's signature in its headers (replacing any
    /// `x-cupola-approval` it carried); every other frame unchanged.
    public func signed(_ frame: String, credential: Credential) async throws -> String {
        guard frame.contains(Self.action),
              var object = try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any],
              let payload = Self.respondPayload(object) else { return frame }
        guard let threadId = payload["threadId"] as? String, let requestId = payload["requestId"] as? String else {
            throw T3RPCError.malformed("runtime-request.respond without threadId and requestId")
        }
        let nonce = nonce(), issuedAtMs = now()
        let transcript = Self.transcript(payload: payload, threadId: threadId, requestId: requestId, nonce: nonce,
                                         credential: credential, issuedAtMs: issuedAtMs)
        let signature = try await sign(transcript)
        let approval = "{" + [
            "\"actionNonce\":" + Self.canonicalJSON(nonce),
            "\"issuedAtMs\":\(issuedAtMs)",
            "\"expectedState\":" + Self.canonicalJSON(Self.expectedState),
            "\"signature\":" + Self.canonicalJSON(signature),
        ].joined(separator: ",") + "}"
        let headers = ((object["headers"] as? [[String]]) ?? []).filter { $0.first?.lowercased() != Self.header }
        object["headers"] = headers + [[Self.header, approval]]
        return String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]), as: UTF8.self)
    }

    /// The `wonder-action-v1` lines the device key signs.
    public static func transcript(payload: [String: Any], threadId: String, requestId: String, nonce: String,
                           credential: Credential, issuedAtMs: UInt64) -> Data {
        let hash = SHA256.hash(data: Data(canonicalJSON(payload).utf8)).map { String(format: "%02x", $0) }.joined()
        return Data([
            "wonder-action-v1", action, target(threadId: threadId, requestId: requestId), hash, nonce,
            credential.csrfToken, credential.deviceId, credential.hostInstallationId, String(issuedAtMs), expectedState,
        ].joined(separator: "\n").utf8)
    }

    /// `/t3/threads/<threadId>/runtime-requests/<requestId>`, each id one
    /// percent-encoded segment (all but `A-Z a-z 0-9 - . _ ~`).
    static func target(threadId: String, requestId: String) -> String {
        "/t3/threads/\(segment(threadId))/runtime-requests/\(segment(requestId))"
    }

    static func segment(_ value: String) -> String {
        value.utf8.map { byte in
            switch byte {
            case UInt8(ascii: "A")...UInt8(ascii: "Z"), UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "0")...UInt8(ascii: "9"),
                 UInt8(ascii: "-"), UInt8(ascii: "."), UInt8(ascii: "_"), UInt8(ascii: "~"):
                String(UnicodeScalar(byte))
            default: String(format: "%%%02X", byte)
            }
        }.joined()
    }

    /// RFC 8785 (JCS) of a value `JSONSerialization` read: object keys in
    /// UTF-16 order, strings escaped as ECMAScript's `JSON.stringify` does,
    /// numbers in ECMAScript's shortest form. The host hashes the payload it
    /// parsed from the frame the same way.
    static func canonicalJSON(_ value: Any) -> String {
        switch value {
        case let object as [String: Any]:
            let keys = object.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
            return "{" + keys.map { canonicalJSON($0) + ":" + canonicalJSON(object[$0]!) }.joined(separator: ",") + "}"
        case let array as [Any]:
            return "[" + array.map(canonicalJSON).joined(separator: ",") + "]"
        case let string as String:
            var out = "\""
            for scalar in string.unicodeScalars {
                switch scalar {
                case "\"": out += "\\\""
                case "\\": out += "\\\\"
                case "\u{08}": out += "\\b"
                case "\u{09}": out += "\\t"
                case "\u{0A}": out += "\\n"
                case "\u{0C}": out += "\\f"
                case "\u{0D}": out += "\\r"
                case _ where scalar.value < 0x20: out += String(format: "\\u%04x", scalar.value)
                default: out.unicodeScalars.append(scalar)
                }
            }
            return out + "\""
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue ? "true" : "false" }
            return ecmaScriptNumber(number)
        default:
            return "null"
        }
    }

    /// ECMAScript's Number::toString for a finite double: integers below 1e21
    /// without a fraction, otherwise the shortest round-tripping digits with
    /// an exponent written `e+21`/`e-7`.
    static func ecmaScriptNumber(_ number: NSNumber) -> String {
        if let integer = number as? Int64, Double(integer) == number.doubleValue, abs(integer) < 1 << 53 { return String(integer) }
        let double = number.doubleValue
        guard double.isFinite else { return "null" }
        if double == 0 { return "0" }
        if double.rounded() == double, abs(double) < 1e21 { return String(format: "%.0f", double) }
        let shortest = "\(double)" // Swift prints the shortest round-tripping digits.
        guard let e = shortest.firstIndex(where: { $0 == "e" || $0 == "E" }) else { return shortest }
        var mantissa = String(shortest[..<e])
        if mantissa.hasSuffix(".0") { mantissa.removeLast(2) }
        let exponent = Int(shortest[shortest.index(after: e)...]) ?? 0
        // ECMAScript writes plain decimals for exponents from -6 to 20.
        if (-6...20).contains(exponent) {
            return Decimal(string: shortest).map { "\($0)" } ?? shortest
        }
        return mantissa + "e" + (exponent < 0 ? "-" : "+") + String(abs(exponent))
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

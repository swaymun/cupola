import Foundation

// Settings > a computer: what Cupola for Chrome's Settings → Connections shows
// about that computer, from the routes the host lets a paired phone use
// (docs/cupola-settings-map.md, "Phone too"). The host's guards decide what is
// a control here: the computer's own settings and checks (`/api/v1/host/settings`,
// `/api/v1/host/checks`), opening System Settings and turning the relay off are
// for the owner at the computer only, so the phone says where to do them.

/// `GET /api/v1/host/status`, the part Settings shows: whether the computer
/// can run agents, and each agent that can't, in the host's words.
public struct HostHealth: Decodable, Equatable, Sendable {
    public struct Execution: Decodable, Equatable, Sendable {
        public struct Provider: Decodable, Equatable, Sendable {
            public let id: String
            public let ready: Bool
            public let detail: String
            public init(id: String, ready: Bool, detail: String) { self.id = id; self.ready = ready; self.detail = detail }
        }
        public let ready: Bool
        public let detail: String
        public let providers: [Provider]
        public init(ready: Bool, detail: String, providers: [Provider]) {
            self.ready = ready; self.detail = detail; self.providers = providers
        }
    }
    public let execution: Execution?
    public init(execution: Execution?) { self.execution = execution }

    public static let path = "/api/v1/host/status"

    /// Each thing that stops agents running on the computer, one sentence each.
    /// Empty when the computer is ready.
    public var problems: [String] {
        guard let execution else { return [] }
        let agents = execution.providers.filter { !$0.ready }.map { provider in
            let name = Self.agentName(provider.id)
            let detail = provider.detail.trimmingCharacters(in: .whitespacesAndNewlines)
            // The host's words often already name the agent ("Codex could not start…").
            if detail.isEmpty { return "\(name) isn’t ready." }
            return detail.localizedCaseInsensitiveContains(name) ? detail : "\(name): \(detail)"
        }
        if execution.ready { return agents }
        let overall = execution.detail.trimmingCharacters(in: .whitespacesAndNewlines)
        // "Ready" or nothing adds nothing to the agents' own lines.
        guard !overall.isEmpty, overall != "Ready", !agents.contains(overall) else {
            return agents.isEmpty ? ["No agent can start on this computer yet."] : agents
        }
        return [overall] + agents
    }

    /// The host's provider ids, as people know them.
    static func agentName(_ id: String) -> String {
        switch id.lowercased() {
        case "codex": "Codex" // provider identity
        case "claude", "claudeagent", "claude-code": "Claude" // provider identity
        case "opencode": "OpenCode" // provider identity
        case "cursor": "Cursor"
        default: id.prefix(1).uppercased() + id.dropFirst()
        }
    }
}

/// `GET /api/v1/computer/permissions`: Screen Recording and Accessibility for
/// the app macOS holds responsible for Cupola on that computer.
public struct MacPermissions: Decodable, Equatable, Sendable {
    /// False on a computer that is not a Mac: neither permission exists there.
    public let applies: Bool
    /// The app to look for in System Settings ("Cupola"); nil when the Mac couldn't say.
    public let checkedFor: String?
    public let screenRecording: Bool?
    public let accessibility: Bool?
    public let reason: String?

    public init(applies: Bool, checkedFor: String?, screenRecording: Bool?, accessibility: Bool?, reason: String? = nil) {
        self.applies = applies; self.checkedFor = checkedFor
        self.screenRecording = screenRecording; self.accessibility = accessibility; self.reason = reason
    }

    public static let path = "/api/v1/computer/permissions"

    public enum Grant: Equatable, Sendable {
        case allowed, notAllowed, unknown
        public var title: String {
            switch self { case .allowed: "Allowed"; case .notAllowed: "Not allowed"; case .unknown: "Unknown" }
        }
        init(_ value: Bool?) { self = value.map { $0 ? .allowed : .notAllowed } ?? .unknown }
    }
    public var screenRecordingGrant: Grant { Grant(screenRecording) }
    public var accessibilityGrant: Grant { Grant(accessibility) }

    /// What to do on the Mac, or why the Mac couldn't say. Opening System
    /// Settings is refused to a phone (the host's `OPEN_ON_THE_COMPUTER`), so
    /// this names the place instead of offering a button that always fails.
    public func note(computer: String) -> String {
        guard applies else { return reason ?? "\(computer) doesn’t use Screen Recording or Accessibility." }
        let app = checkedFor.map { $0.isEmpty ? "Cupola" : $0 } ?? "Cupola"
        let grants = [screenRecordingGrant, accessibilityGrant]
        if grants.contains(.unknown), let reason, !reason.isEmpty { return reason }
        if grants.allSatisfy({ $0 == .allowed }) { return "\(computer) lets \(app) show and control its screen." }
        return "To change these, open System Settings on \(computer), then Privacy & Security, and allow \(app) under Screen Recording and Accessibility."
    }
}

/// A device paired with the computer, as `GET /api/v1/devices` lists it.
public struct PairedDevice: Decodable, Equatable, Identifiable, Sendable {
    public enum Kind: String, Decodable, Sendable { case phone, tablet, browser }
    public let id: String
    public let label: String
    public let kind: Kind
    public let lastSeenAt: String?
    public let revokedAt: String?

    public init(id: String, label: String, kind: Kind, lastSeenAt: String? = nil, revokedAt: String? = nil) {
        self.id = id; self.label = label; self.kind = kind; self.lastSeenAt = lastSeenAt; self.revokedAt = revokedAt
    }

    private enum CodingKeys: String, CodingKey { case id, label, kind, lastSeenAt, revokedAt }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        label = (try? values.decode(String.self, forKey: .label)) ?? ""
        // A kind this app doesn't know reads as a phone, as the host's own default does.
        kind = (try? values.decode(Kind.self, forKey: .kind)) ?? .phone
        lastSeenAt = try? values.decode(String.self, forKey: .lastSeenAt)
        revokedAt = try? values.decode(String.self, forKey: .revokedAt)
    }

    public static let path = "/api/v1/devices"

    /// When it last reached the computer. The host keeps milliseconds since
    /// the epoch as text; older rows hold RFC 3339 text.
    public var lastSeen: Date? { HostTime.date(lastSeenAt) }

    /// The devices Settings lists: removed ones are left out, this device first.
    public static func shown(_ devices: [PairedDevice], this deviceId: String) -> [PairedDevice] {
        devices.filter { $0.revokedAt == nil }
            .sorted { lhs, rhs in
                if (lhs.id == deviceId) != (rhs.id == deviceId) { return lhs.id == deviceId }
                return (lhs.lastSeen ?? .distantPast) > (rhs.lastSeen ?? .distantPast)
            }
    }
}

/// A phone that claimed a pairing offer and waits for the owner's approval
/// (`GET /api/v1/devices/pairing/pending`).
public struct WaitingDevice: Decodable, Equatable, Identifiable, Sendable {
    public let deviceId: String
    public let label: String
    public let kind: PairedDevice.Kind
    public let expiresAtMs: Double?
    public var id: String { deviceId }

    public init(deviceId: String, label: String, kind: PairedDevice.Kind = .phone, expiresAtMs: Double? = nil) {
        self.deviceId = deviceId; self.label = label; self.kind = kind; self.expiresAtMs = expiresAtMs
    }

    private enum CodingKeys: String, CodingKey { case deviceId, label, kind, expiresAtMs }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try values.decode(String.self, forKey: .deviceId)
        label = (try? values.decode(String.self, forKey: .label)) ?? ""
        kind = (try? values.decode(PairedDevice.Kind.self, forKey: .kind)) ?? .phone
        expiresAtMs = try? values.decode(Double.self, forKey: .expiresAtMs)
    }

    public static let path = "/api/v1/devices/pairing/pending"
}

/// The owner's steps on the paired devices from a paired device: the host's
/// routes for a paired device (clients/t3/cupola/modules/devices/README.md),
/// which run the same code as `cupola pair --approve|--deny` and the owner's
/// revoke. Approving and removing are signed with this device's key
/// (`wonder-action-v1`) over the body the host hashes.
public enum DeviceControl {
    /// `cupola pair --approve ID --code CODE`: signed `pairing.confirm` over `[code]`.
    public static func confirmPath(_ deviceId: String) -> String { "/api/v1/devices/pairing/pending/\(deviceId)/confirm" }
    /// `cupola pair --deny ID`.
    public static func rejectPath(_ deviceId: String) -> String { "/api/v1/devices/pairing/pending/\(deviceId)/reject" }
    /// The owner's revoke of any device: signed `device.remove` over `[]`.
    public static func removePath(_ deviceId: String) -> String { "/api/v1/devices/\(deviceId)/remove" }

    /// The six digits the waiting device shows, or nil when `typed` isn't six digits.
    public static func code(_ typed: String) -> String? {
        let code = typed.filter { !$0.isWhitespace }
        return code.count == 6 && code.allSatisfy(\.isASCII) && code.allSatisfy(\.isNumber) ? code : nil
    }

    /// The host's refusal of an approval (`{"error": …}`), in plain words.
    public static func approvalFailure(status: Int, error: String?) -> (message: String, ended: Bool) {
        switch error {
        case "verification_mismatch":
            return ("That code doesn’t match the one on the device. Check the six digits it shows and try again.", false)
        case "verification_withdrawn":
            return ("The code didn’t match three times, so this request was withdrawn. Pair the device again for a new code.", true)
        default: break
        }
        if status == 404 || status == 410 { return ("That device isn’t waiting anymore. Pair it again for a new code.", true) }
        return (refusal(status), false)
    }

    /// A refusal the device routes share, for a computer that answered.
    public static func refusal(_ status: Int) -> String {
        switch status {
        case 401, 403: "The computer didn’t accept this from this device. Pair it again, then try again."
        case 404, 405: "Cupola on the computer is too old to do this from here. Update it, then try again."
        default: "The computer couldn’t do this right now. Try again."
        }
    }
}

enum HostTime {
    static func date(_ text: String?) -> Date? {
        guard let text, !text.isEmpty else { return nil }
        if text.count <= 16, text.allSatisfy(\.isNumber), let ms = Double(text) { return Date(timeIntervalSince1970: ms / 1000) }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)
    }
}

/// The answer to a step on the paired devices: empty on success (204), the
/// host's reason (`{"error": …}`) on a refused approval.
public struct DeviceStepAnswer: Decodable, Sendable {
    public let error: String?
}

/// A refused step on the paired devices, in plain words; `ended` when the
/// waiting phone is gone and the row should go with it.
public struct DeviceStepFailure: Error, Equatable, Sendable {
    public let message: String
    public let ended: Bool
    public init(message: String, ended: Bool) { self.message = message; self.ended = ended }
}

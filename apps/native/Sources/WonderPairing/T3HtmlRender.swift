import Foundation

/// A page an agent published with T3's `html_render` tool: the attachment T3
/// stored and the frame size the agent measured. Read the way T3's web app
/// reads it (`htmlRenderFromToolItem`, packages/shared/src/toolOutput.ts and
/// htmlRender.ts): T3's tool by name, an output that is not an error, and a
/// valid `htmlRender` reference in it.
public struct T3HtmlRender: Equatable, Sendable {
    public let attachmentId: String
    public let title: String
    /// The agent's height for the frame, clamped like T3's (80 to 2000).
    public let height: Int

    public static let toolName = "html_render"
    /// IDs of the phone's file for a T3 page; never a host file ID.
    public static let filePrefix = "t3-page:"
    static let minHeight = 80, maxHeight = 2000

    /// The page in a `dynamic_tool` item, or nil for any other tool, a failed
    /// call or a malformed reference.
    public static func from(toolName: String?, output: ThreadValue?) -> Self? {
        guard let toolName, isHtmlRender(toolName), let output else { return nil }
        let result = read(output, depth: 0)
        guard !result.failed, case .object(let reference)? = result.data?["htmlRender"] else { return nil }
        guard let id = reference["attachmentId"]?.string, !id.isEmpty, id.utf8.count <= 256,
              let title = reference["title"]?.string, let height = reference["height"]?.number, height.isFinite
        else { return nil }
        let trimmed = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
        return Self(attachmentId: id, title: trimmed.isEmpty ? "HTML" : trimmed,
                    height: min(maxHeight, max(minHeight, Int(height.rounded()))))
    }

    /// The payload the phone's tool row keeps (`ReadRow.publishedPage`).
    public var payload: ThreadValue {
        .object(["attachmentId": .string(attachmentId), "title": .string(title), "height": .number(Double(height))])
    }

    init(attachmentId: String, title: String, height: Int) {
        self.attachmentId = attachmentId; self.title = title; self.height = height
    }

    /// The page as a conversation file: shown, expanded and saved like one.
    /// It carries no size or hash: those come with the bytes, checked by
    /// `T3Assets.verify`. `height` is the frame height before the page is measured.
    public var file: ConversationFile {
        var file = ConversationFile(id: Self.filePrefix + attachmentId, name: Self.fileName(title), mimeType: "text/html",
                                    byteSize: nil, sha256: nil, state: "available", updatedAt: "")
        file.height = height
        return file
    }

    /// The attachment ID of a file made by `file`, else nil.
    public static func attachmentId(of file: ConversationFile) -> String? {
        file.id.hasPrefix(filePrefix) ? String(file.id.dropFirst(filePrefix.count)) : nil
    }

    /// `htmlRenderFileName`: the title without path or control characters.
    static func fileName(_ title: String) -> String {
        let forbidden = CharacterSet(charactersIn: "\\/:*?\"<>|").union(.controlCharacters)
        let cleaned = title.unicodeScalars.map { forbidden.contains($0) ? " " : String($0) }.joined()
        let name = cleaned.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(120)
            .trimmingCharacters(in: .whitespaces)
        return (name.isEmpty ? "Page" : name) + ".html"
    }

    /// T3's own tool under any of the names a provider reports it by
    /// (`resolveT3McpToolId`): bare, `mcp__t3-code__…`, `t3-code.…`, or an
    /// OpenCode thread prefix ending in `_html_render`.
    static func isHtmlRender(_ raw: String) -> Bool {
        var label = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let done = label.range(of: #"\s+(complete|completed)\s*$"#, options: [.regularExpression, .caseInsensitive]) {
            label = String(label[..<done.lowerBound]).trimmingCharacters(in: .whitespaces)
        }
        if label == toolName { return true }
        let aliases = "(t3-code|t3_code|t3code|t3-code-direct|t3_code_direct)"
        let patterns = ["^mcp__\(aliases)__html_render$", #"^(t3[-_]code[-_]direct|t3-code|t3_code|t3code)([.:/]|\s*·\s*)html_render$"#,
                        #"^(mcp[-_]{1,2})?t3[-_ ]?code(__|[-_.:/ ])html_render$"#, #"^t3-code-.*_html_render$"#]
        return patterns.contains { label.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil }
    }

    /// T3's `readResult`: JSON text is parsed, content blocks give their first
    /// readable text, `structuredContent` (else `content`) wraps the data, and
    /// an error flag anywhere fails the call.
    private static func read(_ value: ThreadValue, depth: Int) -> (data: [String: ThreadValue]?, failed: Bool) {
        guard depth <= 4 else { return (nil, false) }
        switch value {
        case .string(let text):
            guard text.utf8.count <= 16_384, let data = text.data(using: .utf8),
                  let parsed = try? JSONDecoder().decode(ThreadValue.self, from: data) else { return (nil, false) }
            return read(parsed, depth: depth + 1)
        case .array(let blocks):
            guard blocks.count <= 32 else { return (nil, false) }
            var data: [String: ThreadValue]?, failed = false
            for block in blocks {
                guard case .object(let fields) = block, let text = fields["text"] else { continue }
                let inner: ThreadValue
                if case .object(let nested) = text { inner = nested["text"] ?? text } else { inner = text }
                let result = read(inner, depth: depth + 1)
                data = data ?? result.data
                failed = failed || result.failed
            }
            return (data, failed)
        case .object(let fields):
            let failed = fields["isError"]?.bool == true || fields["is_error"]?.bool == true
                || fields["_tag"]?.string == "OrchestratorMcpFailure" || (fields["error"].map { $0 != .null } ?? false)
            if let content = fields["structuredContent"] ?? fields["content"] {
                let nested = read(content, depth: depth + 1)
                return (nested.data, failed || nested.failed)
            }
            return (fields, failed)
        default:
            return (nil, false)
        }
    }
}

/// Bytes behind T3's `assets.createUrl`, fetched over the sealed
/// `http.request` (docs/protocol/RPC.md, "HTTP through http.request" → Assets).
public enum T3Assets {
    public enum Failure: Error, Equatable {
        /// T3 refused the signed URL (changed, expired or gone): mint again.
        case notFound
        /// The bytes are not what they claim to be, or their hash differs.
        case integrity
        case status(Int)
    }
    /// The header `SealedRPC.http` carries the answer's `sha256` in.
    public static let sha256Header = "x-cupola-sha256"
    /// The sealed path for T3's signed `relativeUrl` (`/api/assets/<token>/<file>`).
    public static func sealedPath(_ relativeUrl: String) -> String? {
        let prefix = "/api/assets/"
        guard relativeUrl.hasPrefix(prefix), relativeUrl.count > prefix.count, !relativeUrl.contains("..") else { return nil }
        return "/api/v1/t3/assets/" + relativeUrl.dropFirst(prefix.count)
    }
    /// An answer is shown only when it is a 200 of the type that was minted,
    /// within `limit`, and its bytes hash to the host's `sha256`.
    public static func verify(_ data: Data, status: Int, contentType: String?, sha256: String?, errorCode: String?,
                              minted mime: String, limit: Int = 8 * 1_048_576) throws {
        if status == 404 || errorCode == "asset_not_found" { throw Failure.notFound }
        if errorCode == "asset_type_mismatch" { throw Failure.integrity }
        guard status == 200 else { throw Failure.status(status) }
        let type = contentType?.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
        guard type == mime.lowercased(), data.count <= limit, let sha256,
              sha256.lowercased() == ConversationFile.digest(data) else { throw Failure.integrity }
        try ConversationFile.validateContent(data, mime: mime)
    }
}

/// A published page's bytes: T3 mints a signed URL for the attachment
/// (`assets.createUrl`, thread-scoped by T3), the host forwards it through
/// the sealed `http.request`, and the answer is checked before it is shown.
public enum T3PageAsset {
    public static let mintTag = "assets.createUrl"

    struct MintInput: Encodable, Sendable {
        struct Resource: Encodable, Sendable {
            let _tag = "attachment"
            let attachmentId: String
            let mimeType: String
            let disposition = "inline"
        }
        let resource: Resource
    }
    struct Minted: Decodable, Sendable { let relativeUrl: String }

    /// One sealed `http.request` GET of `path`: status, type, the host's
    /// `sha256`, its error code and the body.
    public typealias Fetch = (_ path: String) async throws
        -> (status: Int, contentType: String?, sha256: String?, errorCode: String?, body: Data)

    /// Mints, fetches and checks the page. A refused URL (expired between
    /// mint and fetch) is minted once more.
    public static func load(attachmentId: String, mimeType: String = "text/html",
                            mint: (_ tag: String, _ payload: Data) async throws -> Data,
                            fetch: Fetch, isolation: isolated (any Actor)? = #isolation) async throws -> Data {
        let payload = try JSONEncoder().encode(MintInput(resource: .init(attachmentId: attachmentId, mimeType: mimeType)))
        var attempt = 0
        while true {
            attempt += 1
            let minted = try JSONDecoder().decode(Minted.self, from: try await mint(mintTag, payload))
            guard let path = T3Assets.sealedPath(minted.relativeUrl) else { throw T3Assets.Failure.integrity }
            let answer = try await fetch(path)
            do {
                try T3Assets.verify(answer.body, status: answer.status, contentType: answer.contentType,
                                    sha256: answer.sha256, errorCode: answer.errorCode, minted: mimeType)
                return answer.body
            } catch T3Assets.Failure.notFound where attempt == 1 { continue }
        }
    }
}

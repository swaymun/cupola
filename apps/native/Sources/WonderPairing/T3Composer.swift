import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The composer's helpers on a computer that serves T3, read from T3's own
/// records as T3's web composer reads them (apps/web/src/components/chat/
/// useComposerMenuItems.ts and ChatComposer.tsx at t3code@24e77473):
///
/// - `/` lists the provider's commands and its user-invocable skills, from the
///   provider status in `subscribeServerConfig`;
/// - `@` searches the chat's folder with `projects.searchEntries` and inserts
///   T3's Markdown file link;
/// - photos and files go to T3's upload link (`T3Upload`) and ride on
///   `message.dispatch` as T3's image and file attachments.
public enum T3Composer {
    // MARK: `/` commands and skills

    /// The `/` list for a chat on `provider` in folder `cwd`. A provider that
    /// read the folder (`workspaceSnapshots`) lists that folder's commands and
    /// skills; otherwise its own. Skills appear as `/skill:<name>` and insert
    /// `$<name>`, as in T3; a provider command with a skill's name is left out.
    ///
    /// The provider's `/clear` is left out: T3 offers its own, which keeps the
    /// session it still treats as live, and the phone has no such action yet.
    /// `/compact` is left out for the same reason (T3 shows it only when it
    /// can compact the session itself).
    public static func catalog(provider: T3ServerProvider?, cwd: String?) -> ComposerCommandCatalog {
        guard let provider else { return ComposerCommandCatalog(availability: .unavailable, commands: []) }
        let snapshot = cwd.flatMap { cwd in
            provider.workspaceSnapshots?.first { normalized($0.cwd) == normalized(cwd) }
        }
        let skills = dedupe(snapshot?.skills ?? provider.skills ?? []).filter { $0.enabled && $0.userInvocable != false }
        let skillNames = Set(skills.map { $0.name.trimmingCharacters(in: .whitespaces).lowercased() })
        let hidden: Set<String> = ["clear", "compact"]
        let commands = (snapshot?.slashCommands ?? provider.slashCommands ?? []).filter {
            let name = $0.name.trimmingCharacters(in: .whitespaces).lowercased()
            return !name.isEmpty && !skillNames.contains(name) && !hidden.contains(name)
        }.map { command in
            ComposerCommandCatalog.Command(
                name: command.name, description: command.description ?? command.input?.hint ?? "Run provider command",
                argumentHint: command.input?.hint)
        }
        let skillRows = skills.map { skill in
            ComposerCommandCatalog.Command(
                name: "skill:" + skill.name,
                description: skill.shortDescription ?? skill.description ?? skill.scope.map { "\($0) skill" } ?? "Skill",
                aliases: [skill.name] + (skill.displayName.map { [$0] } ?? []), insertionText: "$" + skill.name)
        }
        let pending = snapshot?.slashCommandsPending == true
        return ComposerCommandCatalog(availability: pending && commands.isEmpty && skillRows.isEmpty ? .unknown : .ready,
                                      commands: commands + skillRows, revision: snapshot?.checkedAt ?? provider.checkedAt)
    }

    private static func dedupe(_ skills: [T3ServerProviderSkill]) -> [T3ServerProviderSkill] {
        var seen = Set<String>()
        return skills.filter { seen.insert($0.name.trimmingCharacters(in: .whitespaces).lowercased()).inserted }
    }

    private static func normalized(_ path: String) -> String {
        var path = path.replacingOccurrences(of: "\\", with: "/")
        while path.count > 1, path.hasSuffix("/") { path.removeLast() }
        return path
    }

    // MARK: `@` files

    public static let searchTag = "projects.searchEntries"

    /// `projects.searchEntries`'s payload (packages/contracts/src/project.ts).
    public struct SearchInput: Encodable, Sendable, Equatable {
        public let cwd: String
        public let query: String
        public let limit: Int
        public init(cwd: String, query: String, limit: Int = 20) {
            self.cwd = cwd
            // T3 trims the query and takes at most 256 characters.
            self.query = String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(256))
            self.limit = min(max(limit, 1), 200)
        }
    }

    /// `ProjectSearchEntriesResult`.
    public struct SearchResult: Decodable, Sendable, Equatable {
        public struct Entry: Decodable, Sendable, Equatable {
            public let path: String
            public let kind: String
            public let ignored: Bool?
        }
        public let entries: [Entry]
        public let truncated: Bool
    }

    /// T3's entries as the completion list's rows, each inserting T3's link.
    public static func files(_ result: SearchResult) -> WorkspaceSearchResults {
        WorkspaceSearchResults(entries: result.entries.map { entry in
            WorkspaceSearchResults.Entry(rootId: "workspace", rootLabel: "", path: entry.path, name: basename(entry.path),
                                         isDirectory: entry.kind == "directory", mention: fileLink(entry.path))
        }, truncated: result.truncated)
    }

    /// T3's `serializeComposerFileLink` (packages/shared/src/composerTrigger.ts):
    /// `[name](path)` with the name's `\`, `[` and `]` escaped and the path
    /// encoded as JavaScript's `encodeURI` does, plus `(`, `)`, `#`, `?` and `\`.
    public static func fileLink(_ path: String) -> String {
        let label = basename(path).replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "[", with: "\\[").replacingOccurrences(of: "]", with: "\\]")
        return "[\(label)](\(encodeURI(path)))"
    }

    private static func basename(_ path: String) -> String {
        guard let separator = path.lastIndex(where: { $0 == "/" || $0 == "\\" }) else { return path }
        return String(path[path.index(after: separator)...])
    }

    /// `encodeURI` keeps these unescaped; the link then escapes `(`, `)`, `#`
    /// and `?` too. A lone surrogate cannot occur in a Swift string.
    private static let linkSafe = CharacterSet(charactersIn:
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789" + ";,/:@&=+$-_.!~*'")

    private static func encodeURI(_ path: String) -> String {
        var out = ""
        for scalar in path.unicodeScalars {
            if linkSafe.contains(scalar) { out.unicodeScalars.append(scalar); continue }
            for byte in String(scalar).utf8 { out += String(format: "%%%02X", byte) }
        }
        return out
    }

    // MARK: Attachments

    /// The image types T3 sends to a provider
    /// (`PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES`).
    public static let imageTypes: Set<String> = ["image/gif", "image/jpeg", "image/png", "image/webp"]

    public enum Failure: Error, Equatable {
        /// Not a picture that can be re-encoded.
        case notImage
        /// The image could not be read, or not made small enough.
        case unreadable
    }

    /// The bytes to upload for a staged file. A picture T3 would not show a
    /// provider as it is (HEIC, TIFF, or over T3's 10 MiB image limit) goes
    /// as a JPEG that fits; everything else, and a picture that cannot be
    /// re-encoded, goes unchanged (T3 takes it as a file).
    public static func prepared(_ data: Data, mimeType: String, name: String) -> (data: Data, mimeType: String, name: String) {
        let mime = mimeType.lowercased()
        guard mime.hasPrefix("image/"), mime != "image/svg+xml",
              !imageTypes.contains(mime) || data.count > T3Upload.maxImageBytes,
              let fitted = try? fit(data, mimeType: mime, name: name, fits: { bytes, _, _ in bytes.count <= T3Upload.maxImageBytes })
        else { return (data, mime, name) }
        return fitted
    }

    /// `data` as an image T3 takes that `fits`: kept as is when it already
    /// does, otherwise re-encoded as JPEG at decreasing sizes. Returns the bytes, their type and the name to send (a re-encoded
    /// image is named `.jpg`).
    public static func fit(_ data: Data, mimeType: String, name: String,
                           fits: (Data, String, String) -> Bool) throws -> (data: Data, mimeType: String, name: String) {
        let mime = mimeType.lowercased()
        guard mime.hasPrefix("image/"), mime != "image/svg+xml" else { throw Failure.notImage }
        if imageTypes.contains(mime), fits(data, mime, name) { return (data, mime, name) }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0 else {
            throw Failure.unreadable
        }
        let jpegName = (name as NSString).deletingPathExtension.isEmpty ? "Photo.jpg" : (name as NSString).deletingPathExtension + ".jpg"
        for side in [4096, 3072, 2048, 1600, 1280, 1024, 768, 512] {
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                            kCGImageSourceCreateThumbnailWithTransform: true,
                                            kCGImageSourceThumbnailMaxPixelSize: side]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { throw Failure.unreadable }
            for quality in [0.8, 0.6] {
                let out = NSMutableData()
                guard let destination = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else {
                    throw Failure.unreadable
                }
                CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
                guard CGImageDestinationFinalize(destination) else { throw Failure.unreadable }
                let jpeg = out as Data
                if fits(jpeg, "image/jpeg", jpegName) { return (jpeg, "image/jpeg", jpegName) }
            }
        }
        throw Failure.unreadable
    }

    /// An uploaded attachment as the phone's file record, so the composer's
    /// chip and the sent bubble show it and Send can name it to T3.
    public static func file(_ attachment: T3ChatAttachment, sha256: String?, updatedAt: String) -> ConversationFile? {
        switch attachment {
        case .image(let image):
            ConversationFile(id: image.id, name: image.name, mimeType: image.mimeType, byteSize: image.sizeBytes,
                             sha256: sha256, state: "available", updatedAt: updatedAt)
        case .file(let file):
            ConversationFile(id: file.id, name: file.name, mimeType: file.mimeType, byteSize: file.sizeBytes,
                             sha256: sha256, state: "available", updatedAt: updatedAt)
        case .other, .unknown: nil
        }
    }

    /// The attachments `message.dispatch` carries: each of the request's
    /// files that T3 holds, in the request's order, as the kind it was minted
    /// (`T3Upload.mintInput`). Nil when one is not known (it never reached
    /// T3), so Send asks to attach it again.
    public static func attachments(ids: [String], files: [ConversationFile]) -> [T3ChatAttachment]? {
        var result: [T3ChatAttachment] = []
        for id in ids {
            guard let file = files.first(where: { $0.id == id }), let mime = file.mimeType, let size = file.byteSize,
                  let input = try? T3Upload.mintInput(name: file.name, mimeType: mime, sizeBytes: size) else { return nil }
            result.append(T3Upload.attachment(T3Upload.Minted(attachmentId: id, relativeUrl: ""), input: input))
        }
        return result
    }

    /// The pictures and files on a thread's messages as file records, so they
    /// show in their bubbles; their bytes come from T3 (`T3PageAsset.load`),
    /// checked against the host's hash.
    public static func files(_ projection: T3ThreadProjection) -> [ConversationFile] {
        var seen = Set<String>()
        return projection.messages.flatMap(\.attachments).compactMap { attachment -> ConversationFile? in
            guard let record = file(attachment, sha256: nil, updatedAt: ""), seen.insert(record.id).inserted else { return nil }
            return record
        }
    }
}

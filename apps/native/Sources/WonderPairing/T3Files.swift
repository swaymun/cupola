import Foundation
import UniformTypeIdentifiers

/// Files on a computer that serves T3: the chat's folder listed with
/// `projects.listEntries`, found with `projects.searchEntries` and read with
/// `projects.readFile` (packages/contracts/src/project.ts at t3code@24e77473),
/// mapped onto the Files screen's own types. Pure functions of T3's answers,
/// as `T3Workspace` is.
///
/// T3 reads text only: a file holding a NUL byte is refused as binary, and a
/// read stops after 1 MB (`truncated`). Listings are whole (no pages) and carry
/// no sizes or types; the type is named from the file's extension.
public enum T3Files {
    public static let listTag = "projects.listEntries"
    public static let searchTag = "projects.searchEntries"
    public static let readTag = "projects.readFile"
    /// T3's `PROJECT_SEARCH_ENTRIES_MAX_LIMIT` is 200; Files shows the first 100.
    public static let searchLimit = 100
    /// The id of the one root Files shows on T3: the chat's own folder.
    public static let rootID = "t3-workspace"

    // MARK: Wire

    public struct ListInput: Encodable, Sendable, Equatable {
        public let cwd: String
        public let directoryPath: String
        public init(cwd: String, directoryPath: String) { self.cwd = cwd; self.directoryPath = directoryPath }
    }

    public struct SearchInput: Encodable, Sendable, Equatable {
        public let cwd: String
        public let query: String
        public let limit: Int
        public init(cwd: String, query: String, limit: Int = T3Files.searchLimit) {
            self.cwd = cwd; self.query = query; self.limit = limit
        }
    }

    public struct ReadInput: Encodable, Sendable, Equatable {
        public let cwd: String
        public let relativePath: String
        public init(cwd: String, relativePath: String) { self.cwd = cwd; self.relativePath = relativePath }
    }

    /// T3's `ProjectEntry`: a workspace-relative path.
    public struct Entry: Decodable, Sendable, Equatable {
        public enum Kind: String, Decodable, Sendable { case file, directory }
        public let path: String
        public let kind: Kind
        public let ignored: Bool?
        public init(path: String, kind: Kind, ignored: Bool? = nil) { self.path = path; self.kind = kind; self.ignored = ignored }
    }

    /// `ProjectListEntriesResult` and `ProjectSearchEntriesResult`.
    public struct Entries: Decodable, Sendable, Equatable {
        public let entries: [Entry]
        public let truncated: Bool
        public init(entries: [Entry], truncated: Bool) { self.entries = entries; self.truncated = truncated }
    }

    /// `ProjectReadFileResult`.
    public struct File: Decodable, Sendable, Equatable {
        public let relativePath: String
        public let contents: String
        public let byteLength: Int
        public let truncated: Bool
        public init(relativePath: String, contents: String, byteLength: Int, truncated: Bool) {
            self.relativePath = relativePath; self.contents = contents; self.byteLength = byteLength; self.truncated = truncated
        }
    }

    // MARK: Mapping

    /// The chat's folder as Files' one root. Nil when T3 named no folder.
    public static func root(folder: String) -> WorkspaceRoot? {
        guard !folder.isEmpty else { return nil }
        return WorkspaceRoot(id: rootID, label: "Workspace", path: folder, isDirectory: true,
                             kind: "workingDirectory", readOnly: true)
    }

    /// A folder's listing: folders first, then files, each by name as Finder
    /// sorts them. Hidden files (a name starting with ".") show only when asked.
    public static func page(_ result: Entries, path: String, showHidden: Bool) -> WorkspaceDirectoryPage {
        let entries = result.entries.map(entry).filter { showHidden || !$0.name.hasPrefix(".") }
        return WorkspaceDirectoryPage(rootId: rootID, path: path, parentPath: path.isEmpty ? nil : parent(path),
                                      entries: sorted(entries), nextOffset: nil)
    }

    /// Search results in T3's order (best match first).
    public static func results(_ result: Entries) -> [WorkspaceEntry] {
        result.entries.map(entry)
    }

    public static func entry(_ entry: Entry) -> WorkspaceEntry {
        let name = entry.path.split(separator: "/").last.map(String.init) ?? entry.path
        return WorkspaceEntry(name: name, path: entry.path, isDirectory: entry.kind == .directory, byteSize: nil,
                              mimeType: entry.kind == .directory ? nil : mimeType(name))
    }

    /// What a read shows: the text, and the file's whole length when T3 sent
    /// only its first megabyte (so the preview says it is partial).
    public static func read(_ file: File) -> WorkspaceFileRead {
        let data = Data(file.contents.utf8)
        return WorkspaceFileRead(data: data, totalBytes: file.truncated ? max(file.byteLength, data.count + 1) : data.count,
                                 validator: nil)
    }

    /// The type a file's extension names. Files with no known extension
    /// (Makefile, LICENSE) read as plain text, which is all T3 serves.
    public static func mimeType(_ name: String) -> String {
        let ext = (name as NSString).pathExtension.lowercased()
        switch ext {
        case "md", "markdown": return "text/markdown"
        case "swift", "ts", "tsx", "js", "jsx", "rs", "py", "go", "rb", "kt", "java", "c", "h", "m", "cpp", "sh", "toml", "yaml", "yml", "lock":
            return "text/plain"
        case "": return "text/plain"
        default: break
        }
        return UTType(filenameExtension: ext)?.preferredMIMEType ?? "text/plain"
    }

    /// Whether Files can show a type from T3 at all: T3 reads text only.
    public static func readable(mimeType: String?) -> Bool {
        guard let mime = mimeType?.lowercased() else { return true }
        if mime.hasPrefix("text/") { return true }
        if let type = UTType(mimeType: mime), type.conforms(to: .text) || type.conforms(to: .sourceCode) { return true }
        return ["application/json", "application/xml", "application/javascript", "application/x-sh",
                "application/toml", "application/yaml", "application/x-yaml"].contains(mime)
    }

    /// What Files says for a T3 failure, as the routes' errors do: a lost
    /// connection is a network error (Try again), T3's own refusals name
    /// their reason.
    public static func failure(_ error: Error, computer: String) -> Error {
        guard let error = error as? T3RPCError else { return error }
        switch error {
        case .disconnected, .pingTimeout, .closed, .interrupted:
            return URLError(.networkConnectionLost)
        case .refused(_, let message):
            return PairingFailure.hostMessage(403, message)
        case .failure(let failure):
            let reason = (try? JSONSerialization.jsonObject(with: failure.raw) as? [String: Any])?["failure"] as? String
            switch reason {
            case "binary_file":
                return PairingFailure.hostMessage(415, "This file isn’t text, so it can’t be shown here. Open it on \(computer).")
            case "path_not_file":
                return PairingFailure.hostMessage(404, "This file is no longer there. It may have moved or been deleted.")
            case "workspace_path_outside_root", "resolved_path_outside_root":
                return PairingFailure.hostMessage(403, "This file is outside the chat’s folder, so Cupola can’t open it.")
            case "workspace_root_not_found", "workspace_root_not_directory":
                return PairingFailure.hostMessage(404, "This chat’s folder is no longer on \(computer).")
            case "directory_list_failed":
                return PairingFailure.hostMessage(404, "This folder couldn’t be read. It may have moved or been deleted.")
            case "search_index_scan_timed_out":
                return PairingFailure.hostMessage(503, "\(computer) is still indexing this folder. Try the search again in a moment.")
            default:
                return PairingFailure.hostMessage(500, "\(computer) couldn’t read this folder. Try again.")
            }
        case .defect, .malformed:
            return PairingFailure.hostMessage(500, "\(computer) couldn’t read this folder. Try again.")
        }
    }

    // MARK: Helpers

    static func parent(_ path: String) -> String {
        guard let slash = path.lastIndex(of: "/") else { return "" }
        return String(path[..<slash])
    }

    static func sorted(_ entries: [WorkspaceEntry]) -> [WorkspaceEntry] {
        entries.sorted {
            if $0.isDirectory != $1.isDirectory { return $0.isDirectory }
            return $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
    }
}

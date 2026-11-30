import Foundation
import CryptoKit
import WonderPairing

/// An agent's HTML page (a published page or a reply's ```html block) as the
/// sandboxed browser shows it (`HTMLArtifactView`): its exact source, never
/// rewritten. The page's own scripts run there with no network.
enum HTMLPage {
    /// A conversation file's own limit; embedded pictures make pages large.
    static let inputBytes = 8 * 1_048_576

    /// The first complete ```html fence of a reply. An unfinished (streaming)
    /// fence returns nil rather than a partial page.
    static func fence(in reply: String) -> String? {
        guard reply.contains("```html") else { return nil }
        var payload: [Substring]?
        for line in reply.split(separator: "\n", omittingEmptySubsequences: false) {
            let leading = line.prefix(while: { $0 == " " })
            let trim = line.trimmingCharacters(in: .whitespaces)
            if payload != nil {
                if leading.count <= 3, trim == "```" {
                    let html = payload!.joined(separator: "\n")
                    return html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : html
                }
                payload!.append(line)
            } else if leading.count <= 3, trim.lowercased() == "```html" {
                payload = []
            }
        }
        return nil
    }
}

/// Pages keyed by the SHA-256 of their exact UTF-8, so a row scrolled back
/// into view needs no download. Entries and retained bytes are bounded, and
/// the app empties the cache on memory pressure.
actor HTMLPageCache {
    struct Prepared: Equatable, Sendable {
        let html: String
        /// Hex SHA-256 of `html`'s UTF-8.
        let sha256: String
    }
    static let shared = HTMLPageCache()
    private var entries: [String: Prepared] = [:]
    private var order: [String] = []
    private var bytes = 0
    /// File IDs whose bytes were fetched and checked (a T3 page's file names
    /// no hash before its bytes arrive), to the page's hash.
    private var files: [String: String] = [:]
    static let maximumBytes = 24 * 1_048_576

    /// `fence` reads the first ```html block of a reply; otherwise `source` is the page.
    func prepare(_ source: String, fence: Bool) -> Prepared? {
        guard let html = fence ? HTMLPage.fence(in: source) : source else { return nil }
        let key = SHA256.hash(data: Data(html.utf8)).map { String(format: "%02x", $0) }.joined()
        if let hit = entries[key] { touch(key); return hit }
        let value = Prepared(html: html, sha256: key)
        let size = html.utf8.count
        guard size <= Self.maximumBytes / 2 else { return value }
        while !order.isEmpty && (order.count >= 8 || bytes + size > Self.maximumBytes) {
            let old = order.removeFirst()
            bytes -= entries.removeValue(forKey: old)?.html.utf8.count ?? 0
        }
        entries[key] = value; order.append(key); bytes += size
        return value
    }
    /// A verified page file's bytes; nil unless they are UTF-8.
    func prepare(page data: Data, file: ConversationFile) -> Prepared? {
        guard let html = String(data: data, encoding: .utf8), let value = prepare(html, fence: false) else { return nil }
        files[file.id] = value.sha256
        return value
    }

    /// A page already prepared for this file: by its hash, or by its ID once fetched.
    func cached(_ file: ConversationFile) -> Prepared? {
        guard let key = file.sha256?.lowercased() ?? files[file.id], let hit = entries[key] else { return nil }
        touch(key)
        return hit
    }

    private func touch(_ key: String) { order.removeAll { $0 == key }; order.append(key) }

    func removeAll() { entries.removeAll(); order.removeAll(); bytes = 0; files.removeAll() }
}

import Foundation

// MARK: - Dev servers

/// A web page a thread's process is serving on the Mac.
public struct DevServer: Codable, Hashable, Identifiable, Sendable {
    public let port: Int
    public let processName: String
    public let title: String?
    public var id: Int { port }

    public init(port: Int, processName: String, title: String? = nil) {
        self.port = port
        self.processName = processName
        self.title = title
    }

    /// The page title, else the port. The program's name stays out of the UI:
    /// a dev server is known by its page, not by `node` or `workerd`.
    public var name: String { title ?? "Port \(port)" }
}

/// What the composer's globe pill knows about a thread's web pages. The pill
/// stays briefly after the last one stops, so a quick restart (the agent
/// rebuilding) does not make it jump in and out of the row, then goes.
public struct DevServerPresence: Hashable, Sendable {
    public static let recentWindow: TimeInterval = 30
    public private(set) var servers: [DevServer] = []
    public private(set) var lastSeen: Date?

    public init() {}

    /// `lastSeen` matters only once the servers are gone, so it is set when
    /// they disappear: polling an unchanged list leaves the value equal (and
    /// the conversation is not re-rendered for it).
    public mutating func update(_ servers: [DevServer], at now: Date) {
        if servers.isEmpty, !self.servers.isEmpty { lastSeen = now }
        self.servers = servers
    }

    public func showsPill(at now: Date) -> Bool {
        if !servers.isEmpty { return true }
        guard let lastSeen else { return false }
        return now.timeIntervalSince(lastSeen) < Self.recentWindow
    }
}

/// Mobile renders as this phone does; desktop asks for the desktop site at a
/// laptop width and zooms it to fit the screen.
public enum PreviewViewport: String, CaseIterable, Sendable {
    case mobile, desktop

    public static let desktopWidth = 1280
    /// Safari on a Mac, which sites treat as a desktop browser.
    public static let desktopUserAgent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"

    public var userAgent: String? { self == .desktop ? Self.desktopUserAgent : nil }

    /// Runs at document start: keeps every viewport tag at the desktop width,
    /// including the page's own `width=device-width` as the parser reaches it,
    /// so a responsive page lays out as on a laptop and WebKit scales it to
    /// the screen's width.
    public var viewportScript: String? {
        guard self == .desktop else { return nil }
        return """
        (() => {
          const content = 'width=\(Self.desktopWidth)';
          const apply = () => {
            const root = document.head || document.documentElement;
            if (!root) return;
            let tags = root.ownerDocument.querySelectorAll('meta[name="viewport"]');
            if (tags.length === 0) {
              const meta = document.createElement('meta'); meta.name = 'viewport'; root.appendChild(meta);
              tags = [meta];
            }
            tags.forEach((meta) => { if (meta.getAttribute('content') !== content) meta.setAttribute('content', content); });
          };
          new MutationObserver(apply).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['content'] });
          apply();
        })();
        """
    }
}

/// Pages load through a custom URL scheme, `wonder-preview://port-5173/...`.
/// Root-relative URLs (`/assets/app.js`) resolve on that origin and each port
/// is its own origin.
public enum DevServerPreview {
    public static let scheme = "wonder-preview"
    static let hostPrefix = "port-"

    /// The page address for a dev server's path.
    public static func url(port: Int, path: String = "/") -> URL? {
        guard (1...65535).contains(port) else { return nil }
        let path = path.hasPrefix("/") ? path : "/" + path
        return URL(string: "\(scheme)://\(hostPrefix)\(port)\(path)")
    }

    /// The dev server port a page address belongs to.
    public static func port(of url: URL) -> Int? {
        guard url.scheme?.lowercased() == scheme, let host = url.host?.lowercased(),
              host.hasPrefix(hostPrefix), let port = Int(host.dropFirst(hostPrefix.count)),
              (1...65535).contains(port), url.port == nil, url.user == nil else { return nil }
        return port
    }

    /// A page address's path and query on its dev server, or nil for an
    /// address that is not a preview page or could leave the server's root.
    public static func pagePath(for url: URL) -> String? {
        guard port(of: url) != nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        let encoded = components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath
        let lower = encoded.lowercased()
        guard encoded.hasPrefix("/"), !encoded.contains("\\"), !lower.contains("%2f"), !lower.contains("%5c"),
              let decoded = encoded.removingPercentEncoding,
              !decoded.contains("\\"), !decoded.contains("\0"),
              !decoded.split(separator: "/", omittingEmptySubsequences: false).contains(where: { $0 == ".." || $0 == "." })
        else { return nil }
        var path = encoded
        if let query = components.percentEncodedQuery, !query.isEmpty { path += "?" + query }
        return path
    }

    /// A page on the public web, which Safari can open too. A dev server's
    /// preview, `localhost` and private addresses are only reachable here.
    public static func isPublicWebURL(_ url: URL?) -> Bool {
        guard let url, ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              let host = url.host?.lowercased(), !host.isEmpty else { return false }
        if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") || host.hasSuffix(".internal")
            || host.hasSuffix(".ts.net") || !host.contains(".") && !host.contains(":") { return false }
        let octets = host.split(separator: ".").compactMap { UInt8($0) }
        if octets.count == 4 {
            switch (octets[0], octets[1]) {
            case (10, _), (127, _), (0, _), (169, 254), (192, 168): return false
            case (172, 16...31), (100, 64...127): return false
            default: return true
            }
        }
        let bare = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if bare.contains(":") {
            return !(bare == "::1" || bare == "::" || bare.hasPrefix("fe80") || bare.hasPrefix("fc") || bare.hasPrefix("fd"))
        }
        return true
    }
}

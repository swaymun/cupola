import CryptoKit
import Foundation

/// The phone's offline copy of T3 chats for one connection: the chat list (the
/// shell snapshot) and the threads the person opened, each keyed by
/// `threadId` and stamped with the `snapshotSequence` it is current through.
/// It replaces the Cupola read cache keyed by `hostEpoch`/`lastSequence`
/// (`ReadStore`): T3's server holds every record, so a stale or unreadable
/// entry is dropped and fetched again, never repaired.
///
/// Writes are coalesced per key to the newest value and run on a serial
/// worker after `delay`, so a streaming reply costs one write per delay
/// instead of one per event. The value is encoded on that worker too, when it
/// is written: `saveShell` and `saveThread` are called on the main actor for
/// every change, and encoding a few hundred chats there took longer than a
/// frame. `flush()` writes what is pending now (the store calls it when the
/// app leaves the foreground).
public final class T3ChatStoreCache: @unchecked Sendable {
    /// Bumped when the stored shape changes; other versions are ignored and replaced.
    public static let formatVersion = 1
    /// Threads kept on disk; the least recently saved go first.
    public let maximumThreads: Int
    public let directory: URL

    /// Whether the chat list may resume from its cursor: T3 resumes only rows
    /// from a recent snapshot of the same server build (`canResumeFrom` in
    /// T3's `client-runtime/src/state/shell.ts`).
    public struct ShellOrigin: Codable, Sendable, Equatable {
        /// The server build the snapshot came from (`serverVersion` plus its
        /// database migration). Nil when unknown, which never resumes.
        public var serverIdentity: String?
        public var snapshotAt: Date

        public init(serverIdentity: String?, snapshotAt: Date) {
            self.serverIdentity = serverIdentity
            self.snapshotAt = snapshotAt
        }
    }

    public struct Shell: Codable, Sendable, Equatable {
        public var snapshot: T3ShellSnapshot
        /// Nil after `snapshot-required`: the rows show, but resume reloads.
        public var origin: ShellOrigin?
    }

    public struct Thread: Codable, Sendable, Equatable {
        public var threadId: String
        public var snapshotSequence: Int
        public var projection: T3ThreadProjection
        public var history: T3ThreadHistory
    }

    private struct Envelope<Body: Codable>: Codable {
        let version: Int
        let body: Body
    }

    private enum Key: Hashable {
        case shell
        case thread(String)
    }

    private enum Pending {
        /// Encodes the newest value; run on the worker by `drain`.
        case write(@Sendable () -> Data?)
        case remove
    }

    private let queue = DispatchQueue(label: "wonder.t3-chat-store.cache", qos: .utility)
    private let lock = NSLock()
    private let delay: DispatchTimeInterval
    private var pending: [Key: Pending] = [:]
    private var scheduled = false

    /// `root` holds every connection's cache; `host` and `device` choose this
    /// connection's partition as `ReadStore` does, in a separate folder.
    public init(root: URL, host: String, device: String, delay: DispatchTimeInterval = .milliseconds(750), maximumThreads: Int = 40) {
        let partition = SHA256.hash(data: Data((host + "\n" + device).utf8)).map { String(format: "%02x", $0) }.joined()
        directory = root.appendingPathComponent("t3-" + partition, isDirectory: true)
        self.delay = delay
        self.maximumThreads = max(1, maximumThreads)
    }

    // MARK: Reading (worker)

    public func loadShell() async -> Shell? {
        await onWorker { [self] in read(Shell.self, at: shellURL) }
    }

    /// The cached thread, or nil when it is missing, unreadable, from another
    /// format, or stored under another ID.
    public func loadThread(_ threadId: String) async -> Thread? {
        await onWorker { [self] in
            guard let thread = read(Thread.self, at: threadURL(threadId)), thread.threadId == threadId else { return nil }
            return thread
        }
    }

    // MARK: Writing (coalesced)

    public func saveShell(_ shell: Shell) {
        enqueue(.shell, .write { try? JSONEncoder().encode(Envelope(version: Self.formatVersion, body: shell)) })
    }

    public func saveThread(_ thread: Thread) {
        enqueue(.thread(thread.threadId), .write { try? JSONEncoder().encode(Envelope(version: Self.formatVersion, body: thread)) })
    }

    public func removeThread(_ threadId: String) {
        enqueue(.thread(threadId), .remove)
    }

    /// Writes everything pending now.
    public func flush() async {
        await onWorker { [self] in drain() }
    }

    // MARK: Retiring the Cupola read cache

    /// File names the Cupola read projection wrote (`ReadStore`, `HistoryManifest`).
    /// Intent files (`intent-*`: drafts, unsent messages, positions) and staged
    /// attachments (`staged-*`) are not on the server, so they stay.
    static func isLegacyReadProjection(_ name: String) -> Bool {
        guard name.hasSuffix(".json") else { return false }
        return name.hasPrefix("read-cache-") || name.hasPrefix("history-") || name.hasPrefix("segment-")
    }

    /// Removes the old read projection for this connection once, keyed by
    /// `hostEpoch`/`lastSequence`. Returns the number of files removed. Call it
    /// before any `ReadStore` for that partition opens; it runs once per cache
    /// (a marker file records that it ran).
    @discardableResult
    public func retireLegacyReadCache(_ legacy: ReadStore) async -> Int {
        await onWorker { [self] in
            let marker = directory.appendingPathComponent("legacy-read-cache-retired")
            let manager = FileManager.default
            if manager.fileExists(atPath: marker.path) { return 0 }
            var removed = 0
            let names = (try? manager.contentsOfDirectory(atPath: legacy.directory.path)) ?? []
            for name in names where Self.isLegacyReadProjection(name) {
                if (try? manager.removeItem(at: legacy.directory.appendingPathComponent(name))) != nil { removed += 1 }
            }
            try? manager.createDirectory(at: directory, withIntermediateDirectories: true)
            try? write(Data(), to: marker)
            return removed
        }
    }

    // MARK: Worker

    private var shellURL: URL { directory.appendingPathComponent("shell.json") }

    private func threadURL(_ threadId: String) -> URL {
        // T3 IDs carry ':' and '%'; the file name is their digest.
        let digest = SHA256.hash(data: Data(threadId.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent("thread-" + digest + ".json")
    }

    private func url(_ key: Key) -> URL {
        switch key {
        case .shell: return shellURL
        case .thread(let id): return threadURL(id)
        }
    }

    private func enqueue(_ key: Key, _ value: Pending) {
        lock.lock(); defer { lock.unlock() }
        pending[key] = value
        guard !scheduled else { return }
        scheduled = true
        queue.asyncAfter(deadline: .now() + delay) { [self] in drain() }
    }

    private func onWorker<T: Sendable>(_ body: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume(returning: body()) }
        }
    }

    /// Worker only.
    private func drain() {
        let batch: [Key: Pending] = lock.withLock {
            defer { pending = [:]; scheduled = false }
            return pending
        }
        guard !batch.isEmpty else { return }
        let manager = FileManager.default
        try? manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var failed: [Key: Pending] = [:]
        for (key, value) in batch {
            switch value {
            case .write(let encode):
                // A value that cannot be encoded is dropped (the server has it).
                guard let data = encode() else { continue }
                // A locked phone cannot write protected files; keep the newest
                // value for the next drain instead of losing it.
                do { try write(data, to: url(key)) } catch { failed[key] = .write { data } }
            case .remove:
                try? manager.removeItem(at: url(key))
            }
        }
        if !failed.isEmpty {
            lock.withLock { for (key, value) in failed where pending[key] == nil { pending[key] = value } }
        }
        trimThreads()
    }

    private func trimThreads() {
        let manager = FileManager.default
        let keys: Set<URLResourceKey> = [.contentModificationDateKey]
        let files = ((try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys))) ?? [])
            .filter { $0.lastPathComponent.hasPrefix("thread-") }
        guard files.count > maximumThreads else { return }
        let dated = files.map { ($0, (try? $0.resourceValues(forKeys: keys).contentModificationDate) ?? .distantPast) }
        for (file, _) in dated.sorted(by: { $0.1 < $1.1 }).prefix(files.count - maximumThreads) {
            try? manager.removeItem(at: file)
        }
    }

    private func read<Body: Codable>(_ type: Body.Type, at url: URL) -> Body? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        guard let envelope = try? JSONDecoder().decode(Envelope<Body>.self, from: data),
              envelope.version == Self.formatVersion else {
            // Another format or a torn file: the server has the data.
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return envelope.body
    }

    private func write(_ data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: url, options: .atomic)
        #endif
    }
}

import Foundation
import Observation

/// Where the store gets T3's HTTP snapshots when a stream cannot resume. The
/// app reads them through the sealed `http.request`; tests script them. T3's
/// clients do the same (`shellSnapshotHttp.ts`, `threadSnapshotHttp.ts`).
public protocol T3SnapshotSource: Sendable {
    /// The full chat list, or nil when HTTP is unavailable (the socket's
    /// snapshot is used instead).
    func shellSnapshot() async -> T3ShellSnapshot?
    func threadSnapshot(_ threadId: String) async -> T3ThreadSnapshotResult
}

public enum T3ThreadSnapshotResult: Sendable, Equatable {
    case present(T3ThreadBoundedSnapshot)
    /// The server has no such thread.
    case missing
    /// HTTP failed; subscribe for the socket's snapshot.
    case unavailable
}

/// How far a subscription is.
public enum T3SyncStatus: Sendable, Equatable {
    /// Not subscribed and nothing held.
    case idle
    /// Rows from the offline cache; the stream has not caught up yet.
    case cached
    /// Subscribed; waiting for the server's completion marker.
    case synchronizing
    /// Caught up and applying live events.
    case live
    /// The connection dropped or the app left the foreground; rows are kept.
    case offline
    /// The thread was deleted on the server.
    case deleted
    /// The server refused the subscription; it is retried with backoff.
    case failed(String)
}

/// One T3 connection's chats: owns `orchestration.subscribeShell` (the chat
/// list) and an `orchestration.subscribeThread` per open chat over `T3RPC`.
///
/// - Resume: every stream resubscribes with the last applied sequence as
///   `afterSequence`; items at or below it are skipped, so a replay that
///   overlaps what the phone holds never duplicates a row.
/// - Snapshot fallback: a chat list that cannot resume (`snapshot-required`,
///   a stale or foreign cache) reloads T3's HTTP snapshot, or the socket's
///   when HTTP fails; a thread with nothing held loads its bounded HTTP
///   snapshot first, as T3's clients do.
/// - Coalescing: events apply to working state in order as they arrive (so a
///   reply types out live); streaming updates (text, reasoning, tool
///   progress) publish at most once per `publishInterval`, everything else
///   (snapshots, run and approval changes, completion) publishes at once.
/// - Lifetime: `start()` and `stop()` follow the app's foreground; `stop()`
///   ends every stream (the server gets `Interrupt`) and flushes the cache.
///   Nothing reopens until `start()`. State from a stopped lifetime is never
///   applied after an await.
///
/// The store is off by default: nothing creates one until the T3 views
/// (T3-IOS-LIST, T3-IOS-CHAT) wire it in.
@MainActor
@Observable
public final class T3ChatStore {
    public struct Options: Sendable {
        /// The longest a streaming update waits before the screen sees it.
        public var publishInterval: Duration
        /// Waits before resubscribing after a failure, by consecutive attempt;
        /// the last repeats.
        public var retryDelays: [Duration]
        /// The server build (`serverVersion` and database migration). Rows
        /// from another build never resume.
        public var serverIdentity: String?
        /// Cached chat lists older than this reload instead of resuming (T3: 12 hours).
        public var resumeMaxAge: TimeInterval
        public var now: @Sendable () -> Date

        public init(publishInterval: Duration = .milliseconds(50),
                    retryDelays: [Duration] = [.zero, .milliseconds(250), .seconds(1), .seconds(2), .seconds(5)],
                    serverIdentity: String? = nil, resumeMaxAge: TimeInterval = 12 * 60 * 60,
                    now: @escaping @Sendable () -> Date = { Date() }) {
            self.publishInterval = publishInterval
            self.retryDelays = retryDelays.isEmpty ? [.seconds(1)] : retryDelays
            self.serverIdentity = serverIdentity
            self.resumeMaxAge = resumeMaxAge
            self.now = now
        }
    }

    public struct ShellState: Sendable, Equatable {
        public var snapshot: T3ShellSnapshot?
        public var status: T3SyncStatus = .idle
        /// The pages of older settled threads read below the snapshot's cut: every
        /// Project's under `T3OlderSettledShelf.allProjects`, one Project's under its ID.
        public var olderSettled: [String: T3OlderSettledPaging] = [:]
    }

    public struct ThreadState: Sendable, Equatable {
        public let threadId: String
        public var projection: T3ThreadProjection?
        /// The last applied sequence: the snapshot's, then each event's.
        public var sequence: Int = 0
        public var history = T3ThreadHistory()
        public var status: T3SyncStatus = .idle
    }

    /// A published change, for observers outside SwiftUI (and tests).
    public struct Update: Sendable {
        public let revision: Int
        /// The chat list, when it changed.
        public let shell: ShellState?
        /// The open chats that changed.
        public let threads: [String: ThreadState]
    }

    /// One open chat's published state. Each chat has its own model, so a
    /// streaming reply re-renders only that chat's views.
    @MainActor
    @Observable
    public final class ThreadModel {
        public let threadId: String
        public internal(set) var state: ThreadState
        init(_ state: ThreadState) {
            threadId = state.threadId
            self.state = state
        }
    }

    // MARK: Published

    public private(set) var shell = ShellState()
    /// Open chats by thread ID; changes only on `open` and `close`.
    public private(set) var threadModels: [String: ThreadModel] = [:]
    public private(set) var isForeground = false

    public func thread(_ threadId: String) -> ThreadState? { threadModels[threadId]?.state }

    // MARK: Working state

    @ObservationIgnored private let rpc: T3RPC
    @ObservationIgnored private let snapshots: (any T3SnapshotSource)?
    @ObservationIgnored private let cache: T3ChatStoreCache?
    @ObservationIgnored private let options: Options

    @ObservationIgnored private var workingShell = ShellState()
    @ObservationIgnored private var shellOrigin: T3ChatStoreCache.ShellOrigin?
    @ObservationIgnored private var shellAwaitingMarker = false
    @ObservationIgnored private var workingThreads: [String: ThreadState] = [:]
    @ObservationIgnored private var threadAwaitingMarker: Set<String> = []
    @ObservationIgnored private var openThreads: Set<String> = []

    /// Bumped by `start`, `stop` and `shutdown`: work from an older lifetime is dropped.
    @ObservationIgnored private var lifetime = 0
    @ObservationIgnored private var isShutDown = false
    @ObservationIgnored private var shellTask: Task<Void, Never>?
    @ObservationIgnored private var threadTasks: [String: ThreadTask] = [:]
    private struct ThreadTask {
        let lifetime: Int
        let task: Task<Void, Never>
    }

    @ObservationIgnored private var shellDirty = false
    /// Bumped with each new cut, so a page read below an old one is dropped.
    @ObservationIgnored private var olderSettledLifetime = 0
    @ObservationIgnored private var dirtyThreads: Set<String> = []
    @ObservationIgnored private var publishTask: Task<Void, Never>?
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var observers: [UUID: AsyncStream<Update>.Continuation] = [:]

    public init(rpc: T3RPC, snapshots: (any T3SnapshotSource)? = nil, cache: T3ChatStoreCache? = nil, options: Options = Options()) {
        self.rpc = rpc
        self.snapshots = snapshots
        self.cache = cache
        self.options = options
    }

    // MARK: Lifetime

    /// The app entered the foreground: subscribe the chat list and every open chat.
    public func start() {
        guard !isForeground, !isShutDown else { return }
        isForeground = true
        lifetime += 1
        let lifetime = self.lifetime
        shellTask = Task<Void, Never> { [weak self] in await self?.runShell(lifetime) }
        for threadId in openThreads { startThread(threadId) }
    }

    /// The app left the foreground: end every stream (the server is sent
    /// `Interrupt`), publish what arrived and write the cache. Rows stay in
    /// memory for the next `start()`.
    public func stop() async {
        guard isForeground else { return }
        endStreams()
        if workingShell.status != .idle, workingShell.status != .deleted { setShellStatus(.offline) }
        for threadId in workingThreads.keys where ![.idle, .deleted].contains(workingThreads[threadId]?.status) {
            setThreadStatus(threadId, .offline)
        }
        publishNow()
        persistAll()
        await cache?.flush()
    }

    /// The connection is going away for good (unpaired or replaced).
    public func shutdown() async {
        await stop()
        isShutDown = true
        lifetime += 1
        for observer in observers.values { observer.finish() }
        observers = [:]
    }

    private func endStreams() {
        isForeground = false
        lifetime += 1
        shellTask?.cancel()
        shellTask = nil
        for entry in threadTasks.values { entry.task.cancel() }
        threadTasks = [:]
        shellAwaitingMarker = false
        threadAwaitingMarker = []
    }

    // MARK: Open chats

    /// Subscribes `threadId` while the app is in the foreground.
    public func open(_ threadId: String) {
        guard !isShutDown, openThreads.insert(threadId).inserted else { return }
        if workingThreads[threadId] == nil { workingThreads[threadId] = ThreadState(threadId: threadId) }
        threadModels[threadId] = ThreadModel(workingThreads[threadId]!)
        if isForeground { startThread(threadId) }
    }

    /// Ends the chat's stream and lets go of it; the cache keeps its copy.
    public func close(_ threadId: String) {
        guard openThreads.remove(threadId) != nil else { return }
        threadTasks.removeValue(forKey: threadId)?.task.cancel()
        threadAwaitingMarker.remove(threadId)
        if let state = workingThreads.removeValue(forKey: threadId) { persist(state) }
        dirtyThreads.remove(threadId)
        threadModels[threadId] = nil
    }

    private func startThread(_ threadId: String) {
        threadTasks[threadId]?.task.cancel()
        let lifetime = self.lifetime
        let task = Task<Void, Never> { [weak self] in await self?.runThread(threadId, lifetime) }
        threadTasks[threadId] = ThreadTask(lifetime: lifetime, task: task)
    }

    private func isCurrent(_ lifetime: Int) -> Bool {
        lifetime == self.lifetime && isForeground && !Task.isCancelled
    }

    private func isCurrent(_ lifetime: Int, thread threadId: String) -> Bool {
        isCurrent(lifetime) && openThreads.contains(threadId) && threadTasks[threadId]?.lifetime == lifetime
    }

    // MARK: Commands

    /// Sends a command (`orchestration.dispatchCommand`). What it changes
    /// comes back on the streams; the result is the sequence it was taken at.
    /// A command resent with the same `commandId` gets its first receipt.
    public func dispatch(_ command: T3Command) async throws -> T3DispatchCommandResult {
        try await rpc.call(T3ChatStoreWire.dispatchCommand, payload: command, as: T3DispatchCommandResult.self)
    }

    /// A unary request beside the chat streams on the same connection (a
    /// chat's Git status, `T3Workspace`).
    public func call<Response: Decodable & Sendable>(_ tag: String, payload: some Encodable & Sendable,
                                                     as type: Response.Type) async throws -> Response {
        try await rpc.call(tag, payload: payload, as: type)
    }
    /// A unary call with an encoded payload; returns the encoded success value.
    public func call(_ tag: String, payloadJSON: Data) async throws -> Data {
        try await rpc.call(tag, payloadJSON: payloadJSON)
    }

    // MARK: Observing

    /// Every publish from now on, in order, until the store shuts down.
    public func updates() -> AsyncStream<Update> {
        let (stream, continuation) = AsyncStream.makeStream(of: Update.self)
        let id = UUID()
        observers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor in self?.observers[id] = nil }
        }
        return stream
    }

    // MARK: Chat list

    private func runShell(_ lifetime: Int) async {
        if workingShell.snapshot == nil, let cache, let cached = await cache.loadShell(), isCurrent(lifetime),
           workingShell.snapshot == nil {
            workingShell.snapshot = cached.snapshot
            shellOrigin = cached.origin
            setShellStatus(.cached)
            publishNow()
        }
        var attempt = 0
        while isCurrent(lifetime) {
            guard let input = await shellInput(lifetime) else { return }
            do {
                let stream = try await rpc.stream(T3ChatStoreWire.subscribeShell, payload: input)
                guard isCurrent(lifetime) else { return }
                shellAwaitingMarker = true
                if workingShell.snapshot != nil, workingShell.status != .cached { setShellStatus(.synchronizing) }
                // `self` is captured strongly: this method already holds the
                // store for as long as the pump runs. A weak capture here read
                // nil on an iOS 27.0 iPhone while the store was alive, so every
                // item was dropped and the list resubscribed ~60 times a second.
                try await T3ChatStoreWire.pump(stream.decoded(as: T3ShellStreamItem.self)) { item in
                    guard self.isCurrent(lifetime) else { return false }
                    if case .snapshotRequired = item {} else { attempt = 0 }
                    return self.applyShell(item)
                }
                guard isCurrent(lifetime) else { return }
                // The stream ended without an error: `snapshot-required`, or the
                // server finished it. Resubscribing goes through the backoff
                // too, which only an applied item resets, so a subscription
                // that keeps ending with nothing new is never restarted at once.
                guard await backoff(&attempt, lifetime) else { return }
            } catch {
                guard isCurrent(lifetime), !(error is CancellationError) else { return }
                shellAwaitingMarker = false
                setShellStatus(Self.status(after: error))
                publishNow()
                guard await backoff(&attempt, lifetime) else { return }
            }
        }
    }

    /// T3's resume rule (`shell.ts` `makeSubscribeInput`): rows from a recent
    /// snapshot of the same server resume from their cursor, offering the HTTP
    /// fallback; anything else loads the HTTP snapshot first and resumes from
    /// it without the fallback, so a refusal cannot loop.
    private func shellInput(_ lifetime: Int) async -> T3SubscribeShellInput? {
        var canResume = workingShell.snapshot != nil && originIsResumable(shellOrigin)
        let resumingHeldRows = canResume
        if !canResume, let snapshots {
            let loaded = await snapshots.shellSnapshot()
            guard isCurrent(lifetime) else { return nil }
            if let loaded {
                installAuthoritativeShell(loaded)
                canResume = true
                publishNow()
            }
        }
        // T3's clients ask for the newest settled threads only and page the rest
        // (`omitOlderSettled`, `getOlderSettledThreads`); a server without the
        // option ignores it and sends every thread, which the list shows as before.
        guard canResume, let held = workingShell.snapshot else {
            return T3SubscribeShellInput(omitOlderSettled: true, requestCompletionMarker: true)
        }
        return T3SubscribeShellInput(afterSequence: held.snapshotSequence,
                                     httpSnapshotFallback: resumingHeldRows ? true : nil,
                                     omitOlderSettled: true, requestCompletionMarker: true)
    }

    private func originIsResumable(_ origin: T3ChatStoreCache.ShellOrigin?) -> Bool {
        guard let origin, origin.serverIdentity == options.serverIdentity else { return false }
        let age = options.now().timeIntervalSince(origin.snapshotAt)
        return age >= 0 && age < options.resumeMaxAge
    }

    /// Returns false to end the stream and resubscribe.
    private func applyShell(_ item: T3ShellStreamItem) -> Bool {
        switch item {
        case .snapshot(let value):
            if value.resolvedRepositoryIdentityRoots == nil {
                installAuthoritativeShell(value.snapshot)
            } else if workingShell.snapshot != nil {
                workingShell.snapshot = T3ShellReducer.merge(workingShell.snapshot, value.snapshot,
                                                             resolvedRoots: value.resolvedRepositoryIdentityRoots)
                shellChanged()
            }
            schedulePublish(immediately: true)
        case .synchronized:
            shellAwaitingMarker = false
            if workingShell.snapshot != nil { setShellStatus(.live) }
            schedulePublish(immediately: true)
        case .snapshotRequired:
            // The rows stay on screen; the next subscription reloads first.
            shellOrigin = nil
            persistShell()
            return false
        case .projectUpdated, .projectRemoved, .threadUpdated, .threadRemoved:
            guard var snapshot = workingShell.snapshot, T3ShellReducer.apply(&snapshot, item) else { return true }
            workingShell.snapshot = snapshot
            shellChanged()
            schedulePublish(immediately: false)
        case .unknown:
            break
        }
        return true
    }

    private func installAuthoritativeShell(_ snapshot: T3ShellSnapshot) {
        workingShell.snapshot = T3ShellReducer.merge(workingShell.snapshot, snapshot, resolvedRoots: nil)
        // A new snapshot names its own cut; pages read below the old one start over.
        workingShell.olderSettled = [:]
        olderSettledLifetime += 1
        shellOrigin = .init(serverIdentity: options.serverIdentity, snapshotAt: options.now())
        shellChanged()
    }

    private func shellChanged() {
        workingShell.status = shellAwaitingMarker ? .synchronizing : .live
        shellDirty = true
        persistShell()
    }

    /// A Project the computer just answered `projects.mutate` with. T3 answers
    /// before the chat list's own delta for it, and whatever the list publishes
    /// in between (a repository refresh for the new folder) would otherwise be
    /// the computer's Projects without the one just made. The cursor stays, so
    /// the delta still applies, and an authoritative snapshot still replaces it.
    public func adopt(created project: T3ProjectShell) {
        guard var snapshot = workingShell.snapshot, !snapshot.projects.contains(where: { $0.id == project.id }) else { return }
        snapshot.projects.append(project)
        workingShell.snapshot = snapshot
        shellChanged()
        schedulePublish(immediately: true)
    }

    // MARK: Older settled threads

    /// Reads the next page of older settled threads below what the list holds
    /// (T3's `getOlderSettledThreads`, 25 at a time, newest settle first), of
    /// one Project or of all. The rows join the chat list; deltas keep them
    /// current from then on. A failure is kept for the shelf to offer again.
    public func loadOlderSettled(project: String? = nil) async {
        let key = project ?? T3OlderSettledShelf.allProjects
        var paging = workingShell.olderSettled[key] ?? T3OlderSettledPaging()
        guard let cut = workingShell.snapshot?.olderSettled, let before = paging.frontier(cut), !paging.isLoading else { return }
        let lifetime = self.lifetime, generation = olderSettledLifetime
        paging.isLoading = true
        paging.failed = false
        workingShell.olderSettled[key] = paging
        shellDirty = true
        publishNow()
        let input = T3GetOlderSettledThreadsInput(before: before, limit: T3OlderSettledPaging.pageSize,
                                                  projectIds: project.map { [$0] })
        let result: Result<T3OlderSettledThreadsPage, Error>
        do {
            result = .success(try await rpc.call(T3ChatStoreWire.getOlderSettledThreads, payload: input, as: T3OlderSettledThreadsPage.self))
        } catch {
            result = .failure(error)
        }
        guard isCurrent(lifetime), generation == olderSettledLifetime, var snapshot = workingShell.snapshot else { return }
        paging.isLoading = false
        switch result {
        case .failure:
            paging.failed = true
            workingShell.olderSettled[key] = paging
            shellDirty = true
        case .success(let page):
            // A row the list already holds came by a delta and is at least as new.
            let held = Set(snapshot.threads.map(\.id))
            snapshot.threads += page.threads.filter { !held.contains($0.id) }
            workingShell.snapshot = snapshot
            paging.read(page.threads)
            workingShell.olderSettled[key] = paging
            shellChanged()
        }
        publishNow()
    }

    private func setShellStatus(_ status: T3SyncStatus) {
        guard workingShell.status != status else { return }
        workingShell.status = status
        shellDirty = true
    }

    // MARK: Threads

    private func runThread(_ threadId: String, _ lifetime: Int) async {
        if workingThreads[threadId]?.projection == nil, let cache, let cached = await cache.loadThread(threadId),
           isCurrent(lifetime, thread: threadId), workingThreads[threadId]?.projection == nil {
            install(threadId, projection: cached.projection, sequence: cached.snapshotSequence, history: cached.history)
            setThreadStatus(threadId, .cached)
            publishNow()
        }
        var attempt = 0
        while isCurrent(lifetime, thread: threadId) {
            if workingThreads[threadId]?.projection == nil, let snapshots {
                let result = await snapshots.threadSnapshot(threadId)
                guard isCurrent(lifetime, thread: threadId) else { return }
                switch result {
                case .present(let snapshot):
                    install(threadId, projection: snapshot.projection, sequence: snapshot.snapshotSequence,
                            history: T3ThreadHistory(hasMoreHistory: snapshot.hasMoreHistory, historyCursor: snapshot.historyCursor,
                                                     latestLocalTurnOrdinal: snapshot.latestLocalTurnOrdinal))
                    publishNow()
                case .missing:
                    markDeleted(threadId)
                    return
                case .unavailable:
                    break
                }
            }
            let held = workingThreads[threadId]
            let input = T3SubscribeThreadInput(acceptBoundedSnapshot: true,
                                               afterSequence: held?.projection == nil ? nil : held?.sequence,
                                               requestCompletionMarker: true, threadId: threadId)
            do {
                let stream = try await rpc.stream(T3ChatStoreWire.subscribeThread, payload: input)
                guard isCurrent(lifetime, thread: threadId) else { return }
                threadAwaitingMarker.insert(threadId)
                if workingThreads[threadId]?.status != .cached, workingThreads[threadId]?.projection != nil {
                    setThreadStatus(threadId, .synchronizing)
                }
                var deleted = false
                // Strong `self`, as in `runShell`.
                try await T3ChatStoreWire.pump(stream.decoded(as: T3ThreadStreamItem.self)) { item in
                    guard self.isCurrent(lifetime, thread: threadId) else { return false }
                    attempt = 0
                    deleted = !self.applyThread(threadId, item)
                    return !deleted
                }
                if deleted { return }
                guard isCurrent(lifetime, thread: threadId) else { return }
                // T3 keeps thread streams open; one that ended is reopened.
                guard await backoff(&attempt, lifetime, thread: threadId) else { return }
            } catch {
                guard isCurrent(lifetime, thread: threadId), !(error is CancellationError) else { return }
                threadAwaitingMarker.remove(threadId)
                setThreadStatus(threadId, Self.status(after: error))
                publishNow()
                guard await backoff(&attempt, lifetime, thread: threadId) else { return }
            }
        }
    }

    /// Returns false when the thread was deleted.
    private func applyThread(_ threadId: String, _ item: T3ThreadStreamItem) -> Bool {
        switch item {
        case .snapshot(let value):
            let progressive = value.historyCursor != nil || value.hasMoreHistory != nil || value.latestLocalTurnOrdinal != nil
            install(threadId, projection: value.projection, sequence: value.snapshotSequence,
                    history: progressive ? T3ThreadHistory(hasMoreHistory: value.hasMoreHistory ?? false,
                                                           historyCursor: value.historyCursor,
                                                           latestLocalTurnOrdinal: value.latestLocalTurnOrdinal) : T3ThreadHistory())
            schedulePublish(immediately: true)
        case .synchronized:
            threadAwaitingMarker.remove(threadId)
            if workingThreads[threadId]?.projection != nil { setThreadStatus(threadId, .live) }
            schedulePublish(immediately: true)
        case .event(let value):
            guard var state = workingThreads[threadId], value.sequence > state.sequence else { return true }
            state.sequence = value.sequence
            guard var projection = state.projection else {
                workingThreads[threadId] = state
                if value.event.isThreadDeleted { markDeleted(threadId); return false }
                dirtyThreads.insert(threadId)
                schedulePublish(immediately: false)
                return true
            }
            switch T3ThreadReducer.apply(&projection, value.event, history: &state.history) {
            case .deleted:
                workingThreads[threadId] = state
                markDeleted(threadId)
                return false
            case .changed:
                state.projection = projection
                state.status = threadAwaitingMarker.contains(threadId) ? .synchronizing : .live
                workingThreads[threadId] = state
                dirtyThreads.insert(threadId)
                persist(state)
                schedulePublish(immediately: !value.event.streams)
            case .unchanged:
                // The cursor still moved: publish it with the next batch.
                workingThreads[threadId] = state
                dirtyThreads.insert(threadId)
                schedulePublish(immediately: false)
            }
        case .unknown(_, let json):
            // A newer server's item: keep its cursor so a resume does not replay it.
            if case .object(let fields) = json, case .number(let sequence)? = fields["sequence"],
               var state = workingThreads[threadId], Int(sequence) > state.sequence {
                state.sequence = Int(sequence)
                workingThreads[threadId] = state
                dirtyThreads.insert(threadId)
                schedulePublish(immediately: false)
            }
        }
        return true
    }

    private func install(_ threadId: String, projection: T3ThreadProjection, sequence: Int, history: T3ThreadHistory) {
        var state = workingThreads[threadId] ?? ThreadState(threadId: threadId)
        state.projection = projection
        state.sequence = sequence
        state.history = history
        state.status = threadAwaitingMarker.contains(threadId) ? .synchronizing : .live
        workingThreads[threadId] = state
        dirtyThreads.insert(threadId)
        persist(state)
    }

    private func markDeleted(_ threadId: String) {
        threadAwaitingMarker.remove(threadId)
        setThreadStatus(threadId, .deleted)
        cache?.removeThread(threadId)
        publishNow()
    }

    private func setThreadStatus(_ threadId: String, _ status: T3SyncStatus) {
        guard var state = workingThreads[threadId], state.status != status else { return }
        state.status = status
        workingThreads[threadId] = state
        dirtyThreads.insert(threadId)
    }

    // MARK: Retry

    private static func status(after error: Error) -> T3SyncStatus {
        if let error = error as? T3RPCError, !error.isConnectionLoss { return .failed(error.description) }
        return .offline
    }

    /// Waits before the next attempt; false when the lifetime ended meanwhile.
    private func backoff(_ attempt: inout Int, _ lifetime: Int, thread threadId: String? = nil) async -> Bool {
        let delay = options.retryDelays[min(attempt, options.retryDelays.count - 1)]
        attempt += 1
        if delay > .zero {
            do { try await Task.sleep(for: delay) } catch { return false }
        } else {
            await Task.yield()
        }
        if let threadId { return isCurrent(lifetime, thread: threadId) }
        return isCurrent(lifetime)
    }

    // MARK: Publishing

    private func schedulePublish(immediately: Bool) {
        if immediately || options.publishInterval <= .zero {
            publishNow()
            return
        }
        guard publishTask == nil else { return }
        let interval = options.publishInterval
        publishTask = Task { [weak self] in
            try? await Task.sleep(for: interval)
            self?.publishTask = nil
            self?.publishNow()
        }
    }

    private func publishNow() {
        publishTask?.cancel()
        publishTask = nil
        guard shellDirty || !dirtyThreads.isEmpty else { return }
        var changedShell: ShellState?
        if shellDirty {
            shell = workingShell
            changedShell = workingShell
            shellDirty = false
        }
        var changed: [String: ThreadState] = [:]
        for threadId in dirtyThreads {
            guard let state = workingThreads[threadId], let model = threadModels[threadId] else { continue }
            model.state = state
            changed[threadId] = state
        }
        dirtyThreads = []
        revision += 1
        let update = Update(revision: revision, shell: changedShell, threads: changed)
        for observer in observers.values { observer.yield(update) }
    }

    // MARK: Cache

    private func persistShell() {
        guard let cache, let snapshot = workingShell.snapshot else { return }
        cache.saveShell(.init(snapshot: snapshot, origin: shellOrigin))
    }

    /// T3 keeps running threads out of the cache (`shouldPersistThread`): a
    /// half-streamed reply is never what a cold start shows.
    private func persist(_ state: ThreadState) {
        guard let cache, let projection = state.projection, state.status != .deleted,
              !projection.runs.contains(where: { [.preparing, .starting, .running].contains($0.status) }) else { return }
        cache.saveThread(.init(threadId: state.threadId, snapshotSequence: state.sequence,
                               projection: projection, history: state.history))
    }

    private func persistAll() {
        persistShell()
        for state in workingThreads.values { persist(state) }
    }
}

/// The wire names and the off-main reading loop.
enum T3ChatStoreWire {
    static let subscribeShell = "orchestration.subscribeShell"
    static let getOlderSettledThreads = "orchestration.getOlderSettledThreads"
    static let subscribeThread = "orchestration.subscribeThread"
    static let dispatchCommand = "orchestration.dispatchCommand"

    /// Reads and decodes off the main actor, then applies each item on it.
    /// `apply` returns false to stop reading (the stream is then interrupted).
    nonisolated static func pump<Item: Sendable>(_ stream: T3Stream<Item>,
                                                 apply: @escaping @MainActor (Item) -> Bool) async throws {
        for try await item in stream {
            guard await apply(item) else { return }
        }
    }
}

extension T3DomainEvent {
    /// Streaming progress that may wait for the next coalesced publish: text,
    /// reasoning and tool output growing, provider bookkeeping. Runs, approvals,
    /// checkpoints and thread changes publish at once.
    var streams: Bool {
        switch self {
        case .turnItemUpdated, .messageUpdated, .providerTurnUpdated, .providerSessionAttached,
             .providerThreadUpdated, .nodeUpdated, .subagentUpdated:
            return true
        default:
            return false
        }
    }
}

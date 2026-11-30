/**
 * The worker's one live view of T3's shell and config on the paired computer, for the address bar,
 * the new tab, starting a chat (newChat.ts) and the toolbar's approval count (badge.ts). Every
 * keystroke after `c ` and every new tab used to open its own T3 socket and download the whole
 * shell; now one socket stays open while the computer is connected:
 *
 * - The shell follows `orchestration.subscribeShell`: its first `snapshot`, then each project and
 *   thread item applied to it as T3's own client does (client-runtime `applyShellStreamEvent`:
 *   items at or below the snapshot's sequence are old). T3 may follow the first snapshot with a
 *   filtered one (`resolvedRepositoryIdentityRoots`, no threads) and with `synchronized`; neither
 *   replaces it. `snapshot-required`, or a stream that ends, subscribes again.
 * - The config is `server.getConfig`, kept until `subscribeServerConfig`, open beside it, says
 *   anything after its first event.
 *
 * `follow` starts it (the computer connected), `reset` drops it (the connection went away), `close`
 * ends it with the pairing. Reads that arrive together share one download.
 */
import type { ConfigShape, Shell } from "./newChat.ts";
import { T3Client } from "./t3Client.ts";
import type { SealedHost } from "./t3Socket.ts";

/** How long a stream that failed waits before it subscribes again. */
const RETRY_MS = 2_000;

export interface HostSnapshot {
  readonly config: ConfigShape;
  readonly shell: Shell;
}

/** Counts for diagnostics and the browser spec: sockets opened and downloads made. */
export interface ShellCacheStats {
  readonly sockets: number;
  readonly shellSnapshots: number;
  readonly configReads: number;
  readonly shellChanges: number;
}

type Row = { readonly id: string };
type ShellItem =
  | { readonly kind: "snapshot"; readonly snapshot: Shell; readonly resolvedRepositoryIdentityRoots?: ReadonlyArray<string> }
  | { readonly kind: "project.updated"; readonly sequence: number; readonly project: Shell["projects"][number] }
  | { readonly kind: "project.removed"; readonly sequence: number; readonly projectId: string }
  | { readonly kind: "thread.updated"; readonly sequence: number; readonly location: "active" | "archive"; readonly thread: Shell["threads"][number] }
  | { readonly kind: "thread.removed"; readonly sequence: number; readonly threadId: string }
  | { readonly kind: "synchronized" | "snapshot-required" };

const upsert = <T extends Row>(rows: ReadonlyArray<T>, row: T): ReadonlyArray<T> => {
  const at = rows.findIndex((each) => each.id === row.id);
  return at < 0 ? [...rows, row] : rows.map((each, index) => (index === at ? row : each));
};

/** One shell item applied to a snapshot (T3's client-runtime `applyShellStreamEvent`). */
export function applyShellItem(shell: Shell, item: ShellItem): Shell {
  if (!("sequence" in item)) return shell;
  if (item.sequence <= (shell.snapshotSequence ?? -1)) return shell;
  const snapshotSequence = item.sequence;
  switch (item.kind) {
    case "project.updated":
      return { ...shell, projects: upsert(shell.projects, item.project), snapshotSequence };
    case "project.removed":
      return { ...shell, projects: shell.projects.filter((project) => project.id !== item.projectId), snapshotSequence };
    case "thread.updated":
      return {
        ...shell,
        threads: item.location === "active" ? upsert(shell.threads, item.thread) : shell.threads.filter((thread) => thread.id !== item.thread.id),
        snapshotSequence,
      };
    case "thread.removed":
      return { ...shell, threads: shell.threads.filter((thread) => thread.id !== item.threadId), snapshotSequence };
  }
}

export class ShellCache {
  readonly #host: SealedHost;
  readonly #onShell: (shell: Shell | undefined) => void;
  #client: Promise<T3Client> | undefined;
  #shell: Shell | undefined;
  #config: ConfigShape | undefined;
  /** Bumped whenever the socket is dropped: answers from an older socket are not kept. */
  #generation = 0;
  #following = false;
  #closed = false;
  #shellLoading: Promise<Shell> | undefined;
  #configLoading: Promise<ConfigShape> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #stats = { sockets: 0, shellSnapshots: 0, configReads: 0, shellChanges: 0 };

  /** `onShell` hears the shell each time it changes, and `undefined` when it is dropped. */
  constructor(host: SealedHost, onShell: (shell: Shell | undefined) => void = () => {}) {
    this.#host = host;
    this.#onShell = onShell;
  }

  stats(): ShellCacheStats {
    return { ...this.#stats };
  }

  /** The shell as T3 last said it, if it is being followed. */
  current(): Shell | undefined {
    return this.#shell;
  }

  /** Keeps the shell followed from now on (the computer connected). */
  follow(): void {
    if (this.#closed || this.#following) return;
    this.#following = true;
    void this.#loadShell().catch(() => this.#retryLater());
  }

  /** The config and shell as T3 last said them. */
  async read(): Promise<HostSnapshot> {
    if (this.#closed) throw new Error("The connection to the computer closed.");
    const [config, shell] = await Promise.all([
      this.#config ?? this.#loadConfig(),
      this.#shell ?? this.#loadShell(),
    ]);
    return { config, shell };
  }

  /** A unary T3 call on the same socket. */
  async request<T = unknown>(tag: string, payload: unknown): Promise<T> {
    const generation = this.#generation;
    const client = await this.#open();
    try {
      return await client.request<T>(tag, payload);
    } catch (error) {
      if (client.closed) this.#drop(generation);
      throw error;
    }
  }

  /** Drops what is kept and the socket (the connection went away); `follow` starts again. */
  reset(): void {
    this.#following = false;
    this.#drop(this.#generation);
  }

  /** Ends it for good (the computer was forgotten). */
  close(): void {
    this.#closed = true;
    this.reset();
  }

  #open(): Promise<T3Client> {
    if (this.#closed) return Promise.reject(new Error("The connection to the computer closed."));
    if (this.#client !== undefined) return this.#client;
    const generation = this.#generation;
    this.#stats.sockets += 1;
    const opening = T3Client.open(this.#host);
    this.#client = opening;
    opening.catch(() => this.#drop(generation));
    return opening;
  }

  #loadShell(): Promise<Shell> {
    this.#shellLoading ??= this.#watchShell().finally(() => {
      this.#shellLoading = undefined;
    });
    return this.#shellLoading;
  }

  #loadConfig(): Promise<ConfigShape> {
    this.#configLoading ??= this.#watchConfig().finally(() => {
      this.#configLoading = undefined;
    });
    return this.#configLoading;
  }

  /** Subscribes to the shell; resolves with its first snapshot and keeps applying what follows. */
  async #watchShell(): Promise<Shell> {
    const generation = this.#generation;
    const client = await this.#open();
    return new Promise<Shell>((resolve, reject) => {
      let started = false;
      const mine = () => this.#generation === generation;
      const ended = () => {
        if (!mine()) return;
        this.#setShell(undefined);
        if (client.closed) this.#drop(generation);
        this.#retryLater();
      };
      client
        .watch<ShellItem>("orchestration.subscribeShell", {}, (item) => {
          if (!mine()) return true;
          if (!started) {
            if (item.kind !== "snapshot") return false;
            started = true;
            this.#stats.shellSnapshots += 1;
            this.#setShell(item.snapshot);
            resolve(item.snapshot);
            return false;
          }
          if (item.kind === "snapshot-required") return true;
          if (item.kind === "snapshot") {
            // The filtered snapshot that may follow the first is not the whole shell.
            if (item.resolvedRepositoryIdentityRoots === undefined) this.#setShell(item.snapshot);
            return false;
          }
          const shell = this.#shell;
          if (shell === undefined) return false;
          const next = applyShellItem(shell, item);
          if (next !== shell) {
            this.#stats.shellChanges += 1;
            this.#setShell(next);
          }
          return false;
        })
        .then(
          () => {
            if (!started) reject(new Error("orchestration.subscribeShell ended before its snapshot."));
            ended();
          },
          (error: unknown) => {
            if (!started) reject(error instanceof Error ? error : new Error(String(error)));
            ended();
          },
        );
    });
  }

  /** `server.getConfig`, after a watch on `subscribeServerConfig` that drops it when it changes. */
  async #watchConfig(): Promise<ConfigShape> {
    const generation = this.#generation;
    const client = await this.#open();
    let first = true;
    let current = true;
    let heard: () => void = () => {};
    const answered = new Promise<void>((resolve) => (heard = resolve));
    const stale = () => {
      if (current && this.#generation === generation) this.#config = undefined;
      current = false;
    };
    client
      .watch<unknown>("subscribeServerConfig", {}, () => {
        if (first) {
          first = false;
          heard();
          return false;
        }
        stale();
        return true;
      })
      .catch(() => {
        heard();
        stale();
        if (client.closed) this.#drop(generation);
      });
    // The watch is open before the read, so a change between the two is not missed.
    await answered;
    const config = await client.request<ConfigShape>("server.getConfig", {});
    this.#stats.configReads += 1;
    if (current && this.#generation === generation) this.#config = config;
    return config;
  }

  #setShell(shell: Shell | undefined) {
    if (shell === this.#shell) return;
    this.#shell = shell;
    this.#onShell(shell);
  }

  #retryLater() {
    if (!this.#following || this.#closed || this.#retry !== undefined) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (this.#following && !this.#closed && this.#shell === undefined) {
        void this.#loadShell().catch(() => this.#retryLater());
      }
    }, RETRY_MS);
  }

  #drop(generation: number) {
    if (generation !== this.#generation) return;
    this.#generation += 1;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    const client = this.#client;
    this.#client = undefined;
    this.#config = undefined;
    this.#setShell(undefined);
    void client?.then((open) => open.close(), () => {});
  }
}

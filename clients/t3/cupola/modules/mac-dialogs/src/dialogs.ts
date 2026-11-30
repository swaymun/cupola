// @effect-diagnostics nodeBuiltinImport:off -- a fresh id for each computer alert.
/**
 * macOS dialogs that wait for the person at the Mac (a privacy permission prompt, a keychain or
 * administrator password, a download confirmation) while a thread's turn runs
 * (crates/wonderd/src/mac_dialogs.rs). An agent's `osascript` call, for example, can hang on an
 * Automation prompt with nothing in the conversation saying why.
 *
 * While a turn runs or an observed dialog still waits, the computer-use helper reports the dialogs
 * on screen (`./watcher.ts`). One host-level snapshot powers a named, counted computer notice.
 * Window ownership does not identify the conversation that raised a dialog, so observation never
 * marks a chat as blocked. Cupola never clicks these dialogs.
 */
import * as NodeCrypto from "node:crypto";

import { Decode, Serde } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export interface DialogWindow {
  readonly windowId: number;
  readonly owner: string;
  readonly title: string | undefined;
  readonly kind: string | undefined;
}

export interface DialogSnapshot {
  readonly open: boolean;
  readonly windows: ReadonlyArray<DialogWindow>;
}

/** crates/wonderd/src/mac_dialogs.rs DialogWindow: unknown fields (the window's frame) are allowed. */
const DialogWindowDe = Schema.Struct({
  windowId: Decode.U32,
  owner: Schema.String,
  title: Decode.option(Schema.String),
  kind: Decode.option(Schema.String),
});

const utf8 = new TextEncoder();
const byteLength = (text: string): number => utf8.encode(text).length;

/** Rust `str::trim`: Unicode White_Space at both ends. */
const trim = (text: string): string => text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");

/** The longest prefix of at most `limit` UTF-8 bytes that ends on a character boundary. */
function truncateBytes(text: string, limit: number): string {
  let out = "";
  let size = 0;
  for (const char of text) {
    size += byteLength(char);
    if (size > limit) break;
    out += char;
  }
  return out;
}

/** One `--watch-dialogs` line: the dialogs now on screen. */
export function dialogSnapshot(line: Uint8Array | string): DialogSnapshot | undefined {
  const parsed = typeof line === "string" ? Serde.parse(line) : Serde.parseSlice(line);
  if (parsed._tag === "Failure") return undefined;
  const value = parsed.success;
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Serde.Float) return undefined;
  const dialogs = (value as { readonly [key: string]: Serde.Value })["dialogs"];
  if (!Array.isArray(dialogs) || dialogs.length > 256) return undefined;
  const seen = new Set<number>();
  const windows: DialogWindow[] = [];
  for (const entry of dialogs as ReadonlyArray<Serde.Value>) {
    const read = Decode.fromValue(DialogWindowDe, entry);
    if (read._tag === "Failure") return undefined;
    const owner = trim(read.success.owner);
    const rawTitle = read.success.title === undefined ? undefined : trim(read.success.title);
    const title = rawTitle === undefined || rawTitle === "" ? undefined : truncateBytes(rawTitle, 240);
    const rawKind = read.success.kind === undefined ? undefined : trim(read.success.kind);
    const kind = rawKind === "" ? undefined : rawKind;
    if (kind !== undefined && byteLength(kind) > 80) return undefined;
    const windowId = read.success.windowId;
    if (windowId === 0 || owner === "" || byteLength(owner) > 150) return undefined;
    if (!seen.has(windowId)) {
      seen.add(windowId);
      windows.push({ windowId, owner, title, kind });
    }
  }
  return { open: windows.length > 0, windows };
}

/** Rust's derived order of `(&String, &Option<String>, &Option<String>)`: `None` first. */
function compareOptional(left: string | undefined, right: string | undefined): number {
  if (left === undefined || right === undefined) return Number(left !== undefined) - Number(right !== undefined);
  return Serde.compareStr(left, right);
}

/**
 * Group descriptions without losing the individual windows used for capture. Phones name the
 * reported title or dialog kind, never the system process owner.
 */
export function snapshotFor(windows: ReadonlyArray<DialogWindow>): Serde.Value {
  const groups: Array<{ owner: string; title: string | undefined; kind: string | undefined; count: number }> = [];
  for (const window of windows) {
    const found = groups.find((group) => group.owner === window.owner && group.title === window.title && group.kind === window.kind);
    if (found === undefined) groups.push({ owner: window.owner, title: window.title, kind: window.kind, count: 1 });
    else found.count += 1;
  }
  groups.sort(
    (a, b) => Serde.compareStr(a.owner, b.owner) || compareOptional(a.title, b.title) || compareOptional(a.kind, b.kind),
  );
  return {
    count: windows.length,
    dialogs: groups.map((group) => ({ owner: group.owner, title: group.title ?? null, kind: group.kind ?? null, count: group.count })),
  };
}

/** What the host's computer alert does with the push store (crates/wonder-store external pushes). */
export interface ComputerPushStore {
  readonly enqueue: (key: string, conversation: string) => Effect.Effect<boolean>;
  readonly withdraw: (key: string) => Effect.Effect<void>;
}

/**
 * The host-scoped state the Rust module keeps in statics: the dialogs on screen, whether a snapshot
 * is known, the followed threads running in another app, and the last computer alert.
 */
export class MacDialogs {
  windows: DialogWindow[] = [];
  snapshotKnown = false;
  /**
   * Why the dialogs cannot be checked now, for the person (the watcher's helper never gave a snapshot,
   * or computer viewing is off); cleared by the next valid snapshot.
   */
  unavailable: string | undefined = undefined;
  externalRunning: ReadonlySet<string> = new Set();
  /** The last alert: `COMPUTER_PUSH`. */
  push: {
    host: string;
    key: string | undefined;
    conversation: string | undefined;
    eventSnapshot: string | undefined;
    notice: string | undefined;
  } = { host: "", key: undefined, conversation: undefined, eventSnapshot: undefined, notice: undefined };
  /** The watcher and a tap that proves a window gone share one write boundary. */
  readonly pushBoundary = Semaphore.makeUnsafe(1);

  snapshot(): Serde.Value {
    return snapshotFor(this.windows);
  }

  /** Reading the last snapshot does not start native observation. */
  observe(): Serde.Value | undefined {
    return this.snapshotKnown ? this.snapshot() : undefined;
  }

  count(): number {
    return this.windows.length;
  }

  /**
   * crates/wonderd/src/mac_dialogs.rs sync_computer_push. One host alert per description/count
   * change, independent of running chats. New counts supersede unsent alerts; a zero withdraws
   * outstanding delivery. Count changes are journaled (`publish`, the `mac_dialogs` activity) for
   * replay and reconnect; phones never poll this watcher.
   */
  syncComputerPush(
    hostInstallationId: string,
    running: ReadonlySet<string>,
    publish: (detail: string) => Effect.Effect<boolean>,
    store: ComputerPushStore,
  ): Effect.Effect<void> {
    const self = this;
    // Held through storage so an older insertion cannot follow withdrawal.
    return Semaphore.withPermit(this.pushBoundary)(
      Effect.gen(function* () {
        const last = self.push;
        const notice = Serde.toStringSorted(self.snapshot());
        const count = self.count();
        const sameHost = last.host === hostInstallationId;
        if (!sameHost) last.eventSnapshot = undefined;
        // A failed journal write is retried at the same serialized boundary.
        if (self.snapshotKnown && last.eventSnapshot !== notice && (yield* publish(notice))) last.eventSnapshot = notice;
        if (sameHost && last.notice === notice && (count === 0 || last.key !== undefined || running.size === 0)) return;
        const previous = sameHost ? last.key : undefined;
        last.key = undefined;
        // Existing push authorization stays bound to a real Project thread. Its encrypted content
        // routes the phone to the computer, not that chat.
        const first = [...running].sort(Serde.compareStr)[0];
        const conversation = first ?? (sameHost ? last.conversation : undefined);
        const key = count > 0 && conversation !== undefined ? `mac-permission:computer:${NodeCrypto.randomUUID()}` : undefined;
        self.push = { host: hostInstallationId, key, conversation, eventSnapshot: last.eventSnapshot, notice };
        if (previous !== undefined) yield* store.withdraw(previous);
        if (key !== undefined && conversation !== undefined && !(yield* store.enqueue(key, conversation))) {
          // A registration may appear while a dialog still waits. Retry the current count rather
          // than treating a failed insert as delivered.
          self.push.key = undefined;
        }
      }),
    );
  }
}

/** The push store's external pushes, as the alert uses them; a failure is no alert. */
export const computerPushStore = <E>(store: {
  readonly enqueueExternalPush: (key: string, conversation: string, kind: string, body: Option.Option<string>) => Effect.Effect<boolean, E>;
  readonly withdrawExternalPush: (key: string) => Effect.Effect<void, E>;
}): ComputerPushStore => ({
  enqueue: (key, conversation) =>
    Effect.match(store.enqueueExternalPush(key, conversation, "attention", Option.none()), {
      onSuccess: (inserted) => inserted,
      onFailure: () => false,
    }),
  withdraw: (key) => Effect.ignore(store.withdrawExternalPush(key)),
});

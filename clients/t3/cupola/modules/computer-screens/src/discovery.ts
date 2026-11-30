// @effect-diagnostics nodeBuiltinImport:off -- the discovery worker is a child process with stdio pipes.
/**
 * Source discovery: what the phone's picker may show (windows of chosen apps, every window, or
 * the simulators), asked of one persistent helper worker (`--discover-sources`, one JSON line per
 * query). Ported from crates/wonderd/src/computer_sessions.rs, from `valid_source_app` to
 * `discover_sources`; each function names its Rust source.
 *
 * Cache and retries belong to the complete query (apps and Chrome tab binding): identical callers
 * share one poll, a failure backs off without dropping a snapshot younger than
 * `SOURCE_MAX_STALENESS`, and one idle worker retires after `SOURCE_DISCOVERY_IDLE`.
 */
import type * as NodeChildProcess from "node:child_process";

import { Helper, type State as ComputerState, Wire } from "@cupola/module-computer-sessions";
import { Http, Serde } from "@cupola/module-rpc-core";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

type AppState = ComputerState.AppState;
type Config = ComputerState.ComputerConfigShape;
type Logger = ComputerState.Logger;
type Value = Serde.Value;
type JsonObject = { readonly [key: string]: Value };

/** Internal discovery key only. On the JSON-lines wire this is `allWindows`. */
export const ALL_WINDOWS = "*";
export const MAX_WINDOW_ICON_BASE64 = 3072;

export const SOURCE_POLL_INTERVAL = Duration.seconds(5);
export const SOURCE_MAX_STALENESS = Duration.seconds(30);
export const SOURCE_RETRY_MAX = Duration.seconds(30);
export const SOURCE_DISCOVERY_TIMEOUT = Duration.seconds(8);
export const SOURCE_DISCOVERY_CACHE_LIMIT = 16;
/** A discovery worker no query used for this long exits; the next query starts another. */
export const SOURCE_DISCOVERY_IDLE = Duration.seconds(120);

const POLL_MS = Duration.toMillis(SOURCE_POLL_INTERVAL);
const STALE_MS = Duration.toMillis(SOURCE_MAX_STALENESS);
const RETRY_MAX_MS = Duration.toMillis(SOURCE_RETRY_MAX);
const IDLE_MS = Duration.toMillis(SOURCE_DISCOVERY_IDLE);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const isObject = (value: Value | undefined): value is JsonObject =>
  value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float);

/** `serde_json::Value::get(key)`: undefined unless `value` is an object with that key. */
const get = (value: Value | undefined, key: string): Value | undefined =>
  isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

const asArray = (value: Value | undefined): ReadonlyArray<Value> | undefined =>
  Array.isArray(value) ? (value as ReadonlyArray<Value>) : undefined;

/** `base64::engine::general_purpose::STANDARD.decode`: padded, canonical, nothing else. */
function decodeBase64(text: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : undefined;
}

/** `uuid::Uuid::parse_str`: simple, hyphenated, braced or URN, either case. */
function parsesAsUuid(text: string): boolean {
  const hyphenated = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
  return new RegExp(`^(?:[0-9a-fA-F]{32}|${hyphenated}|\\{${hyphenated}\\}|urn:uuid:${hyphenated})$`).test(text);
}

/** crates/wonderd/src/computer_sessions.rs valid_source_app */
export function validSourceApp(app: string): boolean {
  return /^[A-Za-z0-9._-]{1,150}$/.test(app);
}

/** crates/wonderd/src/computer_sessions.rs valid_discovered_source */
export function validDiscoveredSource(source: Value, apps: ReadonlyArray<string>): boolean {
  const id = Wire.asStr(get(source, "id")) ?? "";
  const name = Wire.asStr(get(source, "name"));
  if (!Wire.validSignalingText(id, 160) || name === undefined || !Wire.validSignalingText(name, 160)) return false;
  for (const key of ["appName", "windowTitle"]) {
    const field = get(source, key);
    if (field === undefined) continue;
    const text = Wire.asStr(field);
    if (text === undefined || !Wire.validSignalingText(text, 160)) return false;
  }
  const icon = get(source, "iconPNG");
  if (icon !== undefined) {
    const text = Wire.asStr(icon);
    if (text === undefined || text.length > MAX_WINDOW_ICON_BASE64) return false;
    const data = decodeBase64(text);
    if (data === undefined || !data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return false;
  }
  const kind = Wire.asStr(get(source, "kind"));
  if (apps.length === 0) {
    return kind === "simulator" && id.startsWith("simulator:") && parsesAsUuid(id.slice("simulator:".length));
  }
  const app = Wire.asStr(get(source, "appId"));
  if (app === undefined || !validSourceApp(app) || !apps.some((wanted) => wanted === app || wanted === ALL_WINDOWS)) {
    return false;
  }
  const prefix = `app:${app}#`;
  if (kind !== "window" || !id.startsWith(prefix)) return false;
  const number = id.slice(prefix.length);
  // `str::parse::<u32>` of ASCII digits: within range, and above zero.
  return /^[0-9]+$/.test(number) && BigInt(number) <= 0xffff_ffffn && BigInt(number) > 0n;
}

/** How the helper's Chrome tab lookup ended (`BrowserTabWindow` in the helper). */
const BROWSER_TAB_STATES = ["exact", "ambiguous", "notFound", "automationNeeded", "automationDenied", "unavailable"];

/** crates/wonderd/src/computer_sessions.rs valid_browser_tab: a known state, and for `exact` a listed source. */
export function validBrowserTab(value: Value): boolean {
  const state = Wire.asStr(get(value, "browserTab"));
  const source = get(value, "browserTabSource");
  if (state === undefined) return source === undefined;
  if (state === "exact") {
    const id = Wire.asStr(source);
    return (
      id !== undefined && (asArray(get(value, "sources"))?.some((listed) => get(listed, "id") === id) ?? false)
    );
  }
  return BROWSER_TAB_STATES.includes(state) && source === undefined;
}

const CAPTURE_REASONS = ["screen_recording_permission_required", "no_display", "wayland_unsupported", "secure_desktop", "unavailable"];

/** crates/wonderd/src/computer_sessions.rs validated_discovery_answer */
export function validatedDiscoveryAnswer(value: Value, apps: ReadonlyArray<string>): Value | undefined {
  const available = Wire.asBool(get(value, "available"));
  if (available === undefined) return undefined;
  const sources = asArray(get(value, "sources"));
  if (sources === undefined) return undefined;
  if (sources.some((source) => !validDiscoveredSource(source, apps)) || !validBrowserTab(value)) return undefined;
  // The native helper orders eligible windows by recent activation before applying this same
  // cap; no sources are selectable when the host says it cannot capture.
  const answer: { [key: string]: Value } = { available, sources: sources.slice(0, available ? 32 : 0) };
  const capture = get(value, "capture");
  if (capture !== undefined) {
    const captureAvailable = Wire.asBool(get(capture, "available"));
    if (captureAvailable === undefined || captureAvailable !== available) return undefined;
    const capability: { [key: string]: Value } = { available };
    const reason = get(capture, "reason");
    if (reason !== undefined) {
      const text = Wire.asStr(reason);
      if (text === undefined || available || !CAPTURE_REASONS.includes(text)) return undefined;
      capability["reason"] = reason;
    }
    const liveQuality = get(capture, "liveQualityChange");
    if (liveQuality !== undefined) {
      const flag = Wire.asBool(liveQuality);
      if (flag === undefined) return undefined;
      capability["liveQualityChange"] = flag;
    }
    answer["capture"] = capability;
  }
  const control = get(value, "control");
  if (isObject(control)) {
    // Worded like a session's control (`blockedControlCapability`), so a client without a
    // session (Cupola for Chrome) says the same sentence as the phone. Helpers that omit it
    // (Linux, Windows) leave the answer without one.
    const reported = { result: { protocolVersion: 1n, control } };
    answer["control"] = Wire.blockedControlCapability(
      Wire.verifiedHelperControlCapability(reported),
      Wire.helperControlBlock(reported),
    );
  }
  for (const key of ["browserTab", "browserTabSource"]) {
    const field = get(value, key);
    if (field !== undefined) answer[key] = field;
  }
  if (!validBrowserTab(answer)) {
    // An exact tab outside the bounded list cannot identify a visible pill.
    answer["browserTab"] = "notFound";
    delete answer["browserTabSource"];
  }
  return answer;
}

/** crates/wonderd/src/computer_sessions.rs SourceDiscoveryKey: apps sorted and deduplicated. */
export class SourceDiscoveryKey {
  readonly binary: string;
  readonly apps: ReadonlyArray<string>;
  readonly browserTab: bigint | undefined;

  private constructor(binary: string, apps: ReadonlyArray<string>, browserTab: bigint | undefined) {
    this.binary = binary;
    this.apps = apps;
    this.browserTab = browserTab;
  }

  /** `SourceDiscoveryKey::new` */
  static make(binary: string, apps: ReadonlyArray<string>, browserTab: bigint | undefined): SourceDiscoveryKey {
    const sorted = [...new Set(apps)].toSorted(Serde.compareStr);
    return new SourceDiscoveryKey(binary, sorted, browserTab);
  }

  /** One text per key, for the map. */
  get text(): string {
    return JSON.stringify([this.binary, this.apps, this.browserTab?.toString() ?? null]);
  }

  /** The derived `Ord`: binary, then apps, then the tab (`None` first). */
  compare(other: SourceDiscoveryKey): number {
    const binary = Serde.compareStr(this.binary, other.binary);
    if (binary !== 0) return binary;
    for (let at = 0; at < Math.min(this.apps.length, other.apps.length); at += 1) {
      const app = Serde.compareStr(this.apps[at]!, other.apps[at]!);
      if (app !== 0) return app;
    }
    if (this.apps.length !== other.apps.length) return this.apps.length - other.apps.length;
    if (this.browserTab === other.browserTab) return 0;
    if (this.browserTab === undefined) return -1;
    if (other.browserTab === undefined) return 1;
    return this.browserTab < other.browserTab ? -1 : 1;
  }
}

/** crates/wonderd/src/computer_sessions.rs SourceDiscoveryHealth */
export type SourceDiscoveryHealth = "Unknown" | "Fresh" | "Retaining" | "Unavailable";

/** crates/wonderd/src/computer_sessions.rs SourceDiscoveryEntry. Times are the clock's milliseconds. */
export class SourceDiscoveryEntry {
  /** The helper environment of the poll that filled it (`command_environment`), as one text. */
  environment: string | undefined;
  lastGood: { readonly at: number; readonly value: Value } | undefined;
  nextPollAt: number | undefined;
  failures = 0;
  health: SourceDiscoveryHealth = "Unknown";
  /** The lock identical queries share (`tokio::sync::Mutex<SourceDiscoveryEntry>`). */
  readonly lock = Semaphore.makeUnsafe(1);

  /** crates/wonderd/src/computer_sessions.rs SourceDiscoveryEntry::cached */
  cached(now: number): Value | undefined {
    const last = this.lastGood;
    return last !== undefined && Math.max(0, now - last.at) < STALE_MS ? last.value : undefined;
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscoveryEntry::finish_poll */
  finishPoll(result: Value | undefined, now: number): void {
    let delay: number;
    if (result !== undefined) {
      // Only validated helper results advance this timestamp; a cached answer never extends it.
      this.lastGood = { at: now, value: result };
      this.failures = 0;
      delay = POLL_MS;
    } else {
      this.failures = Math.min(this.failures + 1, 0xffff_ffff);
      delay = Math.min(POLL_MS * 2 ** Math.min(Math.max(this.failures - 1, 0), 3), RETRY_MAX_MS);
    }
    this.nextPollAt = now + delay;
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscoveryEntry::answer */
  answer(now: number, logger: Logger): Value | undefined {
    const health: SourceDiscoveryHealth =
      this.failures === 0 ? "Fresh" : this.cached(now) !== undefined ? "Retaining" : "Unavailable";
    if (health !== this.health) {
      // One bounded operational record per outage, expiry or recovery: never window titles,
      // app IDs, raw helper output or one record per retry.
      if (!(this.health === "Unknown" && health === "Fresh")) {
        const state = health === "Fresh" ? "recovered" : health === "Retaining" ? "retaining" : "unavailable";
        logger.record(health === "Fresh" ? "info" : "warn", "computer_source_discovery_state", {
          state,
          failures: this.failures,
          retryMs: this.nextPollAt === undefined ? null : Math.max(0, Math.trunc(this.nextPollAt - now)),
        });
      }
      this.health = health;
    }
    return this.cached(now);
  }
}

/** A held `Arc` of an entry: the slot is not evicted until every handle is released. */
export interface EntryHandle {
  readonly entry: SourceDiscoveryEntry;
  readonly release: () => void;
}

interface Slot {
  readonly key: SourceDiscoveryKey;
  used: number;
  readonly entry: SourceDiscoveryEntry;
  holders: number;
}

/**
 * crates/wonderd/src/computer_sessions.rs SourceDiscoveryHelper: one observation-only JSON-lines
 * process. Taken out of the shared slot during its I/O, so that cancelling a query kills it
 * (`kill_on_drop`): an abandoned reply can never satisfy a later query.
 */
export class DiscoveryHelper {
  readonly binary: string;
  readonly environment: string;
  /** Tells this launch apart from a later one in the same slot. */
  readonly launch: number;
  /** When a query last finished with this worker. */
  used: number;
  readonly child: NodeChildProcess.ChildProcess;
  readonly #lines = new Helper.LineBuffer(Helper.MAX_HELPER_LINE_BYTES);
  readonly #ready: Array<Uint8Array> = [];
  #ended = false;
  #failed = false;
  #waiting: (() => void) | undefined;
  readonly #exited: Promise<void>;

  constructor(binary: string, environment: string, launch: number, used: number, child: NodeChildProcess.ChildProcess) {
    this.binary = binary;
    this.environment = environment;
    this.launch = launch;
    this.used = used;
    this.child = child;
    this.#exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.#failed) return;
      try {
        this.#ready.push(...this.#lines.push(chunk));
      } catch {
        this.#failed = true;
      }
      this.#wake();
    });
    child.stdout?.on("error", () => {
      this.#ended = true;
      this.#wake();
    });
    child.stdout?.on("end", () => {
      this.#ended = true;
      this.#wake();
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  #wake(): void {
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.();
  }

  /** crates/wonderd/src/computer_sessions.rs read_bounded_line: the next line, or nothing at the end or an error. */
  #nextLine(): Effect.Effect<Uint8Array | undefined> {
    return Effect.callback<Uint8Array | undefined>((resume) => {
      const check = (): void => {
        const line = this.#ready.shift();
        if (line !== undefined) return resume(Effect.succeed(line));
        if (this.#failed || this.#ended) return resume(Effect.undefined);
        this.#waiting = check;
      };
      check();
      return Effect.sync(() => {
        this.#waiting = undefined;
      });
    });
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscoveryHelper::poll */
  poll(apps: ReadonlyArray<string>, browserTab: bigint | undefined): Effect.Effect<Value | undefined> {
    const helper = this;
    return Effect.gen(function* () {
      const allWindows = apps.some((app) => app === ALL_WINDOWS);
      const selected = apps.filter((app) => app !== ALL_WINDOWS);
      const request = `${Serde.toStringSorted({ apps: selected, allWindows, browserTab: browserTab ?? null })}\n`;
      const stdin = helper.child.stdin;
      if (stdin === null || stdin.destroyed || stdin.writableEnded) return undefined;
      const written = yield* Effect.callback<boolean>((resume) => {
        stdin.write(request, (error) => resume(Effect.succeed(error === null || error === undefined)));
      });
      if (!written) return undefined;
      const line = yield* helper.#nextLine();
      if (line === undefined) return undefined;
      const parsed = Serde.parseSlice(line);
      if (parsed._tag === "Failure") return undefined;
      return validatedDiscoveryAnswer(parsed.success, apps);
    });
  }

  /** `kill_on_drop`: the child is ended without waiting. */
  kill(): void {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscoveryHelper::shutdown: close its input, then kill after a second. */
  shutdown(): Effect.Effect<void> {
    const helper = this;
    return Effect.gen(function* () {
      helper.child.stdin?.end();
      const exited = Effect.promise(() => helper.#exited);
      const done = yield* Effect.timeoutOption(exited, Duration.seconds(1));
      if (Option.isNone(done)) {
        helper.kill();
        yield* exited;
      }
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => helper.kill())));
  }
}

/** `command_environment`: the variables a helper launch sets, as one comparable text. */
function commandEnvironment(config: Config): string {
  return JSON.stringify(Object.entries(Helper.helperEnv(config)).toSorted(([left], [right]) => Serde.compareStr(left, right)));
}

let launches = 0;

/** crates/wonderd/src/computer_sessions.rs SourceDiscoveryHelper::launch */
function launchDiscoveryHelper(binary: string, config: Config, used: number): Effect.Effect<DiscoveryHelper | undefined> {
  return Effect.callback<DiscoveryHelper | undefined>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = Helper.helperProcess(config, binary, ["--discover-sources"], { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return resume(Effect.undefined);
    }
    child.on("error", () => resume(Effect.undefined));
    child.once("spawn", () => {
      if (child.stdin === null || child.stdout === null) {
        child.kill("SIGKILL");
        return resume(Effect.undefined);
      }
      launches += 1;
      resume(Effect.succeed(new DiscoveryHelper(binary, commandEnvironment(config), launches, used, child)));
    });
  });
}

/**
 * crates/wonderd/src/computer_sessions.rs SourceDiscovery. Cache and retries belong to the
 * complete discovery query, including a Chrome tab binding: unrelated queries never borrow each
 * other's last snapshot.
 */
export class SourceDiscovery {
  readonly entries = new Map<string, Slot>();
  /** The worker's slot (`helper: Arc<Mutex<Option<SourceDiscoveryHelper>>>`). */
  #helper: DiscoveryHelper | undefined;
  readonly #slot = Semaphore.makeUnsafe(1);
  #stopped = false;
  readonly #retirers = new Set<Fiber.Fiber<void>>();

  /** The worker in the slot, if any (not one a query has taken out for its I/O). */
  get helper(): DiscoveryHelper | undefined {
    return this.#helper;
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscovery::entry */
  entry(key: SourceDiscoveryKey): Effect.Effect<EntryHandle | undefined> {
    return Effect.map(Clock.currentTimeMillis, (now) => {
      let slot = this.entries.get(key.text);
      if (slot === undefined) {
        if (this.entries.size >= SOURCE_DISCOVERY_CACHE_LIMIT) {
          // An in-flight query retains its slot, so eviction cannot create a second poll or
          // retry state for the same query.
          let oldest: Slot | undefined;
          for (const candidate of this.entries.values()) {
            if (candidate.holders > 0) continue;
            if (
              oldest === undefined ||
              candidate.used < oldest.used ||
              (candidate.used === oldest.used && candidate.key.compare(oldest.key) < 0)
            ) {
              oldest = candidate;
            }
          }
          if (oldest === undefined) return undefined;
          this.entries.delete(oldest.key.text);
        }
        slot = { key, used: now, entry: new SourceDiscoveryEntry(), holders: 0 };
        this.entries.set(key.text, slot);
      } else {
        slot.used = now;
      }
      const held = slot;
      held.holders += 1;
      let released = false;
      return {
        entry: held.entry,
        release: () => {
          if (released) return;
          released = true;
          held.holders -= 1;
        },
      };
    });
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscovery::discover */
  discover(
    config: Config,
    binary: string,
    apps: ReadonlyArray<string>,
    browserTab: bigint | undefined,
    logger: Logger,
  ): Effect.Effect<Value | undefined> {
    const discovery = this;
    const key = SourceDiscoveryKey.make(binary, apps, browserTab);
    return Effect.gen(function* () {
      const environment = commandEnvironment(yield* Helper.helperCommandConfig(config));
      return yield* Effect.acquireUseRelease(
        discovery.entry(key),
        (handle) => {
          if (handle === undefined) return Effect.undefined;
          const entry = handle.entry;
          // Identical callers share one poll; cached or backing-off queries do not wait behind
          // another query's helper process.
          return entry.lock.withPermits(1)(
            Effect.gen(function* () {
              if (entry.environment !== environment) {
                // No snapshot or retry backoff from the previous login may mask a newly usable
                // desktop (or continue advertising a logged-out one).
                entry.environment = environment;
                entry.lastGood = undefined;
                entry.nextPollAt = undefined;
                entry.failures = 0;
                entry.health = "Unknown";
              }
              const now = yield* Clock.currentTimeMillis;
              if (entry.nextPollAt === undefined || now >= entry.nextPollAt) {
                const result = yield* discovery.pollSources(config, binary, key.apps, browserTab);
                entry.finishPoll(result, yield* Clock.currentTimeMillis);
              }
              return entry.answer(yield* Clock.currentTimeMillis, logger);
            }),
          );
        },
        (handle) => Effect.sync(() => handle?.release()),
      );
    });
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscovery::poll_sources */
  pollSources(
    config: Config,
    binary: string,
    apps: ReadonlyArray<string>,
    browserTab: bigint | undefined,
  ): Effect.Effect<Value | undefined> {
    const discovery = this;
    const locked = Effect.gen(function* () {
      if (discovery.#stopped) return undefined;
      // Discovery is persistent too: retire a worker from the previous login before it can keep
      // reporting that capture is unavailable after a retry.
      const command = yield* Helper.helperCommandConfig(config);
      const environment = commandEnvironment(command);
      const previous = discovery.#helper;
      discovery.#helper = undefined;
      let helper: DiscoveryHelper;
      if (previous !== undefined && previous.binary === binary && previous.environment === environment) {
        helper = previous;
      } else {
        if (previous !== undefined) yield* previous.shutdown();
        const launched = yield* launchDiscoveryHelper(binary, command, yield* Clock.currentTimeMillis);
        if (launched === undefined) return undefined;
        helper = launched;
        yield* discovery.#retireWhenIdle(helper.launch);
      }
      const taken = helper;
      const result = yield* Effect.timeoutOption(taken.poll(apps, browserTab), SOURCE_DISCOVERY_TIMEOUT).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.onInterrupt(() => Effect.sync(() => taken.kill())),
      );
      if (result !== undefined) {
        taken.used = yield* Clock.currentTimeMillis;
        discovery.#helper = taken;
      } else {
        yield* taken.shutdown();
      }
      return result;
    });
    return Effect.gen(function* () {
      const permit = yield* Effect.timeoutOption(Semaphore.take(discovery.#slot, 1), SOURCE_DISCOVERY_TIMEOUT);
      if (Option.isNone(permit)) return undefined;
      return yield* locked.pipe(Effect.ensuring(Semaphore.release(discovery.#slot, 1)));
    });
  }

  /**
   * crates/wonderd/src/computer_sessions.rs retire_when_idle: stops one launch of the worker once
   * no query has used it for `SOURCE_DISCOVERY_IDLE`. A query holds the slot's lock for its whole
   * poll, and this holds it while the worker exits, so there is never a second one.
   */
  #retireWhenIdle(launch: number): Effect.Effect<void> {
    const discovery = this;
    const retire = Effect.gen(function* () {
      let due = (yield* Clock.currentTimeMillis) + IDLE_MS;
      for (;;) {
        yield* Effect.sleep(Duration.millis(Math.max(0, due - (yield* Clock.currentTimeMillis))));
        const finished = yield* discovery.#slot.withPermits(1)(
          Effect.gen(function* () {
            const helper = discovery.#helper;
            // Already stopped, or replaced by a launch with its own timer.
            if (helper === undefined || helper.launch !== launch) return true;
            due = helper.used + IDLE_MS;
            if ((yield* Clock.currentTimeMillis) < due) return false;
            discovery.#helper = undefined;
            yield* helper.shutdown();
            return true;
          }),
        );
        if (finished) return;
      }
    });
    // Detached like `tokio::spawn`; `shutdown` interrupts the timers still waiting.
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(retire);
      discovery.#retirers.add(fiber);
      fiber.addObserver(() => discovery.#retirers.delete(fiber));
    });
  }

  /** crates/wonderd/src/computer_sessions.rs SourceDiscovery::shutdown */
  shutdown(): Effect.Effect<void> {
    const discovery = this;
    return Effect.gen(function* () {
      discovery.#stopped = true;
      for (const fiber of discovery.#retirers) yield* Fiber.interrupt(fiber);
      discovery.#retirers.clear();
      yield* discovery.#slot.withPermits(1)(
        Effect.gen(function* () {
          const helper = discovery.#helper;
          discovery.#helper = undefined;
          if (helper !== undefined) yield* helper.shutdown();
        }),
      );
    });
  }
}

/** crates/wonderd/src/computer_sessions.rs discover_sources */
export function discoverSources(
  state: AppState,
  discovery: SourceDiscovery,
  apps: ReadonlyArray<string>,
  browserTab: bigint | undefined,
): Effect.Effect<Http.HostResponse> {
  // Every helper reports the same source contract and actual capture capability; Linux without
  // a display reports unavailable itself.
  const binary = state.config.computerUseBin;
  if (!state.config.computerUseEnabled || binary === undefined) {
    return Effect.succeed(Http.jsonValue(200, { available: false, sources: [] }));
  }
  return Effect.map(discovery.discover(state.config, binary, apps, browserTab, state.logger), (value) =>
    value === undefined ? Http.text(503, "Computer views could not be loaded") : Http.jsonValue(200, value),
  );
}

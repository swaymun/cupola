// @effect-diagnostics nodeBuiltinImport:off -- the data folder, its links and its lock files.
/**
 * Where Cupola keeps its data on macOS and Linux: `~/.cupola`. Ported from
 * crates/wonderd/src/data_home.rs.
 *
 * Older releases used `~/.wonder` (and before that the Mac app's
 * `~/Library/Application Support/Wonder`). The host moves an old directory once, when it starts
 * with no host running from it, and leaves the old name as a link so saved absolute paths and the
 * previous release keep working.
 *
 * Rust's `File::try_lock` is `flock(2)`. Node has no `flock`, so a lock is held by a small `perl`
 * child (`lockFile`), which macOS and Linux ship: the same `flock` on the same file, so it excludes
 * a Rust supervisor and is excluded by one.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

/** crates/wonderd/src/data_home.rs DATA_DIR: the data directory under the home directory. */
export const DATA_DIR = ".cupola";
/** crates/wonderd/src/data_home.rs LEGACY_DATA_DIR: the directory of releases before Cupola. */
export const LEGACY_DATA_DIR = ".wonder";
/** Left between moving the Mac app's directory and linking its old name; `prepare` finishes it. */
export const MOVE_MARKER = ".legacy-home-migration";
/** Left between moving `~/.wonder` and linking its old name. */
export const WONDER_MOVE_MARKER = ".wonder-home-move";

export class DataHomeError extends Schema.TaggedError<DataHomeError>()("DataHomeError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const lstat = (path: string): NodeFS.Stats | undefined => {
  try {
    return NodeFS.lstatSync(path);
  } catch {
    return undefined;
  }
};

/** crates/wonderd/src/canonical_path.rs canonicalize, as an option. */
const canonical = (path: string): string | undefined => {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return undefined;
  }
};

const isSymlink = (path: string): boolean => lstat(path)?.isSymbolicLink() === true;

/** crates/wonderd/src/data_home.rs default_dir: `~/.cupola`, or `~/.wonder` while that holds the data. */
export function defaultDir(home: string): string {
  return legacyHoldsData(home) ? NodePath.join(home, LEGACY_DATA_DIR) : NodePath.join(home, DATA_DIR);
}

/** crates/wonderd/src/data_home.rs legacy_holds_data: `~/.wonder` exists and is not the link to `~/.cupola`. */
function legacyHoldsData(home: string): boolean {
  const legacy = NodePath.join(home, LEGACY_DATA_DIR);
  const metadata = lstat(legacy);
  if (metadata === undefined) return false;
  return !(metadata.isSymbolicLink() && canonical(legacy) === canonical(NodePath.join(home, DATA_DIR)));
}

/** crates/wonderd/src/data_home.rs through_link: `dir`, or `~/.cupola` when `dir` is the link `~/.wonder`. */
export function throughLink(home: string, dir: string): string {
  const legacy = NodePath.join(home, LEGACY_DATA_DIR);
  return dir === legacy && isSymlink(legacy) && !legacyHoldsData(home) ? NodePath.join(home, DATA_DIR) : dir;
}

/**
 * crates/wonderd/src/data_home.rs keychain_account: the Keychain account naming a data
 * directory's items. The default directory keeps the name its items were saved under, `~/.wonder`.
 */
export function keychainAccount(dataDir: string, home: string | undefined = process.env["HOME"]): string {
  return accountIn(home, dataDir);
}

/** crates/wonderd/src/data_home.rs account_in */
export function accountIn(home: string | undefined, dataDir: string): string {
  return home !== undefined && dataDir === NodePath.join(home, DATA_DIR) ? NodePath.join(home, LEGACY_DATA_DIR) : dataDir;
}

/** A held `flock`; `release` unlocks it (Rust: the `File` dropped). */
export interface FileLock {
  readonly release: () => Promise<void>;
}

const LOCKER = String.raw`use Fcntl qw(:flock); open(my $f, ">>", $ARGV[0]) or exit 2; flock($f, LOCK_EX | LOCK_NB) or exit 1; $| = 1; print "locked\n"; while (<STDIN>) {}`;

/**
 * Rust `File::options().create(true).write(true).open(path)?.try_lock()`: the lock, or undefined
 * when another holder has it. Rejects when the file cannot be opened or `perl` cannot run.
 */
export function lockFile(path: string): Promise<FileLock | undefined> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("/usr/bin/perl", ["-e", LOCKER, path], { stdio: ["pipe", "pipe", "pipe"] });
    let settled = false;
    let output = "";
    const closed = new Promise<void>((done) => child.on("close", () => done()));
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (!settled && output.includes("locked\n")) {
        settled = true;
        resolve({
          release: async () => {
            child.stdin.end();
            await closed;
          },
        });
      }
    });
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(new DataHomeError({ reason: `cannot lock ${path}: ${String(error)}` }));
      }
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 1) resolve(undefined);
      else reject(new DataHomeError({ reason: `cannot open ${path}` }));
    });
  });
}

/** `lockFile` held for the scope: released on success, failure and interruption. */
const tryLock = (path: string): Effect.Effect<FileLock | undefined, DataHomeError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => lockFile(path),
      catch: (cause) => (Schema.is(DataHomeError)(cause) ? cause : new DataHomeError({ reason: String(cause) })),
    }),
    (lock) => Effect.promise(() => lock?.release() ?? Promise.resolve()),
  );

/** A step that fails with its I/O error, as Rust's `?` on an `io::Error`. */
const io = <A>(run: () => A): Effect.Effect<A, DataHomeError> =>
  Effect.try({ try: run, catch: (cause) => new DataHomeError({ reason: String(cause) }) });

const refuse = (reason: string) => Effect.fail(new DataHomeError({ reason }));

/**
 * crates/wonderd/src/data_home.rs in_use: whether a process outside a supervisor (a daemon
 * started by hand) has the database open. Only macOS ships `lsof` everywhere.
 */
function inUse(database: string, platform: NodeJS.Platform): Effect.Effect<boolean, DataHomeError> {
  return Effect.suspend(() => {
    if (platform !== "darwin" || !NodeFS.existsSync(database)) return Effect.succeed(false);
    const result = NodeChildProcess.spawnSync("/usr/sbin/lsof", ["-t", "--", database]);
    if (result.error !== undefined) return refuse(String(result.error));
    if (result.status === 0) return Effect.succeed(true);
    if (result.status !== 1) return refuse("Could not check whether Cupola data is in use.");
    return Effect.succeed(false);
  });
}

/**
 * crates/wonderd/src/data_home.rs move_legacy: moves `~/.wonder` to `~/.cupola` and links the old
 * name to it. Returns the directory to use: still `~/.wonder` while a host runs from it, so the
 * move happens at the first start with the host stopped.
 */
export function moveLegacy(home: string, platform: NodeJS.Platform = process.platform): Effect.Effect<string, DataHomeError> {
  const target = NodePath.join(home, DATA_DIR);
  const legacy = NodePath.join(home, LEGACY_DATA_DIR);
  return Effect.scoped(
    Effect.gen(function* () {
      // Recover a crash between the move and the link.
      if (lstat(legacy) === undefined && NodeFS.existsSync(NodePath.join(target, WONDER_MOVE_MARKER))) {
        yield* io(() => NodeFS.symlinkSync(target, legacy));
        yield* io(() => NodeFS.rmSync(NodePath.join(target, WONDER_MOVE_MARKER)));
      }
      if (!legacyHoldsData(home)) return target;
      if (lstat(target) !== undefined && !removedEmpty(target)) {
        return yield* refuse(
          "Both ~/.wonder and ~/.cupola hold Cupola data. Neither was changed; keep one of them, then start Cupola again.",
        );
      }
      // A supervisor holds this lock while it runs, through either name.
      yield* io(() => NodeFS.mkdirSync(NodePath.join(legacy, "headless"), { recursive: true }));
      const lock = yield* tryLock(NodePath.join(legacy, "headless/supervisor.lock"));
      if (lock === undefined) return legacy;
      if (yield* inUse(NodePath.join(legacy, "wonder.sqlite3"), platform)) {
        return yield* refuse(
          "A Cupola daemon is still using ~/.wonder. Stop it, then start Cupola again to move its data to ~/.cupola.",
        );
      }
      yield* io(() => NodeFS.writeFileSync(NodePath.join(legacy, WONDER_MOVE_MARKER), ""));
      yield* io(() => NodeFS.renameSync(legacy, target));
      const linked = yield* Effect.result(io(() => NodeFS.symlinkSync(target, legacy)));
      if (linked._tag === "Failure") {
        yield* io(() => NodeFS.renameSync(target, legacy));
        yield* Effect.ignore(io(() => NodeFS.rmSync(NodePath.join(legacy, WONDER_MOVE_MARKER))));
        return yield* linked.failure;
      }
      yield* io(() => NodeFS.rmSync(NodePath.join(target, WONDER_MOVE_MARKER)));
      return target;
    }),
  );
}

/** `fs::remove_dir(path).is_ok()`: only an empty directory goes. */
function removedEmpty(path: string): boolean {
  try {
    NodeFS.rmdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * crates/wonderd/src/data_home.rs prepare: the daemon's own default when no supervisor names a
 * directory: the default directory, after moving the Mac app's original one into it.
 */
export function prepare(home: string, platform: NodeJS.Platform = process.platform): Effect.Effect<string, DataHomeError> {
  const target = defaultDir(home);
  const legacy = NodePath.join(home, "Library/Application Support/Wonder");
  return Effect.scoped(
    Effect.gen(function* () {
      if (isSymlink(legacy)) {
        const linked = yield* io(() => NodeFS.realpathSync.native(legacy));
        const resolved = yield* io(() => NodeFS.realpathSync.native(target));
        if (linked === resolved) return target;
        return yield* refuse(
          "The legacy data directory points elsewhere; move it manually before starting Cupola.",
        );
      }
      if (!NodeFS.existsSync(legacy)) {
        // Recover a crash between moving the directory and installing its alias.
        if (NodeFS.existsSync(NodePath.join(target, MOVE_MARKER))) {
          yield* io(() => NodeFS.symlinkSync(target, legacy));
          yield* io(() => NodeFS.rmSync(NodePath.join(target, MOVE_MARKER)));
        }
        yield* io(() => NodeFS.mkdirSync(target, { recursive: true }));
        yield* io(() => NodeFS.chmodSync(target, 0o700));
        return target;
      }
      if (NodeFS.existsSync(target)) {
        return yield* refuse(
          `Both ${target} and the legacy data directory exist. Neither was changed; reconcile them before starting Cupola.`,
        );
      }
      yield* io(() => NodeFS.mkdirSync(NodePath.join(legacy, "Service"), { recursive: true }));
      const lock = yield* tryLock(NodePath.join(legacy, "Service/launcher.pid"));
      if (lock === undefined) return yield* refuse("Quit the running Cupola app before migrating its data.");
      // A manually launched daemon may not have a supervisor lock.
      if (yield* inUse(NodePath.join(legacy, "wonder.sqlite3"), platform)) {
        return yield* refuse("Stop the running Cupola daemon before migrating its data.");
      }
      yield* io(() => NodeFS.writeFileSync(NodePath.join(legacy, MOVE_MARKER), ""));
      yield* io(() => NodeFS.renameSync(legacy, target));
      const linked = yield* Effect.result(io(() => NodeFS.symlinkSync(target, legacy)));
      if (linked._tag === "Failure") {
        yield* io(() => NodeFS.renameSync(target, legacy));
        return yield* linked.failure;
      }
      yield* io(() => NodeFS.rmSync(NodePath.join(target, MOVE_MARKER)));
      return target;
    }),
  );
}

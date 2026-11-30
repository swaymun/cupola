// @effect-diagnostics nodeBuiltinImport:off -- the host key is a 0600 file in the data directory.
/**
 * The host key file: the host's long-lived P-256 secret, 32 bytes in `<data dir>/host-key`.
 * Ported from crates/wonderd/src/lan.rs (`HOST_KEY_FILE`, `load_or_create_host_key`, `host_key`).
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { HostKey } from "@cupola/api/protocol";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** crates/wonderd/src/lan.rs HOST_KEY_FILE */
export const HOST_KEY_FILE = "host-key";

/**
 * The `io::Error` of the Rust functions. `InvalidData` is a key file that is not a host key; `Io` is
 * every other failure, with the system's own message.
 */
export class HostKeyFileError extends Schema.TaggedError<HostKeyFileError>()("HostKeyFileError", {
  message: Schema.String,
  kind: Schema.Literals(["InvalidData", "Io"]),
}) {}

/** How often a taken temporary name is tried again, as `tempfile` does before it gives up. */
const TEMPORARY_NAME_TRIES = 16;

/** A failed file system call: the system's error code (`ENOENT`, `EEXIST`; empty when it has none) and words. */
class FileCallError extends Schema.TaggedError<FileCallError>()("FileCallError", {
  code: Schema.String,
  message: Schema.String,
}) {}

const fileCallError = (cause: unknown): FileCallError =>
  new FileCallError({
    code:
      typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
        ? cause.code
        : "",
    message: cause instanceof Error ? cause.message : String(cause),
  });

const ioError = (failure: FileCallError): HostKeyFileError =>
  new HostKeyFileError({ kind: "Io", message: failure.message });

/** One file system call. */
const call = <A>(run: () => Promise<A>): Effect.Effect<A, FileCallError> =>
  Effect.tryPromise({ try: run, catch: fileCallError });

/** Rust `Path::join` with a plain file name: no normalizing, so the path reads as the caller gave it. */
const joinPath = (directory: string, name: string): string =>
  directory === "" || directory.endsWith("/") || directory.endsWith(NodePath.sep)
    ? directory + name
    : directory + NodePath.sep + name;

/** The `read` closure of `load_or_create_host_key`: the stored secret as a key, or `InvalidData`. */
const readKey = (path: string, bytes: Uint8Array): Effect.Effect<HostKey, HostKeyFileError> => {
  const key = HostKey.fromSecretBytes(bytes);
  return Result.isSuccess(key)
    ? Effect.succeed(key.success)
    : Effect.fail(new HostKeyFileError({ kind: "InvalidData", message: `${path} is not a valid host key` }));
};

/** `std::fs::read`, with `NotFound` as `None`. */
const readIfPresent = (path: string): Effect.Effect<Option.Option<Uint8Array>, HostKeyFileError> =>
  call(() => NodeFs.readFile(path)).pipe(
    Effect.map((bytes) => Option.some(new Uint8Array(bytes))),
    Effect.catch((failure) =>
      failure.code === "ENOENT" ? Effect.succeed(Option.none<Uint8Array>()) : Effect.fail(ioError(failure)),
    ),
  );

interface TemporaryFile {
  readonly path: string;
  readonly handle: NodeFs.FileHandle;
}

/** `tempfile::NamedTempFile::new_in`: a new file only this user can read, under a name nobody has. */
const createTemporary = (directory: string, triesLeft: number): Effect.Effect<TemporaryFile, HostKeyFileError> => {
  const path = joinPath(directory, `.tmp${NodeCrypto.randomBytes(6).toString("hex")}`);
  return call(() => NodeFs.open(path, "wx", 0o600)).pipe(
    Effect.map((handle) => ({ path, handle })),
    Effect.catch((failure) =>
      failure.code === "EEXIST" && triesLeft > 1
        ? createTemporary(directory, triesLeft - 1)
        : Effect.fail(ioError(failure)),
    ),
  );
};

/** `Drop for NamedTempFile`: closed and removed, whatever became of the key. */
const removeTemporary = (temporary: TemporaryFile): Effect.Effect<void> =>
  call(() => temporary.handle.close()).pipe(
    Effect.ignore,
    Effect.andThen(Effect.ignore(call(() => NodeFs.unlink(temporary.path)))),
  );

/** `NamedTempFile::persist_noclobber`: a hard link names the file unless the name is taken (`false`). */
const publish = (temporary: TemporaryFile, path: string): Effect.Effect<boolean, HostKeyFileError> =>
  call(() => NodeFs.link(temporary.path, path)).pipe(
    Effect.as(true),
    Effect.catch((failure) =>
      failure.code === "EEXIST" ? Effect.succeed(false) : Effect.fail(ioError(failure)),
    ),
  );

/**
 * crates/wonderd/src/lan.rs load_or_create_host_key
 *
 * Reads the host key from the data directory, creating it (0600) on first use. A damaged key file
 * is an error rather than a silent new key: paired phones pinned the old one.
 */
export const loadOrCreateHostKey: (dataDir: string) => Effect.Effect<HostKey, HostKeyFileError> = Effect.fn(
  "loadOrCreateHostKey",
)(function* (dataDir: string) {
  const path = joinPath(dataDir, HOST_KEY_FILE);
  const stored = yield* readIfPresent(path);
  if (Option.isSome(stored)) return yield* readKey(path, stored.value);
  const key = HostKey.generate();
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const temporary = yield* Effect.acquireRelease(
        createTemporary(dataDir, TEMPORARY_NAME_TRIES),
        removeTemporary,
      );
      yield* Effect.mapError(
        call(() => temporary.handle.writeFile(key.toSecretBytes())),
        ioError,
      );
      yield* Effect.mapError(
        call(() => temporary.handle.sync()),
        ioError,
      );
      if (yield* publish(temporary, path)) return key;
      // Another process created it first: use theirs.
      const theirs = yield* Effect.mapError(
        call(() => NodeFs.readFile(path)),
        ioError,
      );
      return yield* readKey(path, new Uint8Array(theirs));
    }),
  );
});

/**
 * crates/wonderd/src/lan.rs host_key
 *
 * Rust moves the blocking read off the async runtime; here the file calls are asynchronous already.
 */
export const hostKey = loadOrCreateHostKey;

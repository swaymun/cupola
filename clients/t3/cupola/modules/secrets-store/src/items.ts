// @effect-diagnostics nodeBuiltinImport:off -- owner-only files and the operating system's secret store tools.
/**
 * Where the host keeps one credential: the owner's OpenAI key for voice
 * (crates/wonderd/src/voice.rs `VoiceKeyStore`, lines 55-194) and the T3 Code connection grant
 * (crates/wonderd/src/t3_code.rs `GrantStore`, lines 153-257). Each is one item:
 *
 * | Platform | Where | How |
 * | --- | --- | --- |
 * | macOS | the login Keychain, a generic password per data home (`keychainAccount`) | `/usr/bin/security`, a child process |
 * | Linux and other Unix | a file in `<data home>/secrets/`, 0600 in a 0700 folder | Node's `fs` |
 * | Windows | Credential Manager, a generic credential per data home (new; Rust kept none) | `powershell.exe` calling `CredReadW`/`CredWriteW`/`CredDeleteW` |
 * | tests | memory | |
 *
 * Why a child process and not an add-on: the host must build and run from a plain Node install on
 * every platform with no compiler, and both tools ship with the system. The value never appears on
 * a command line (where `ps` shows it): `security` reads it as hex through its interactive mode on
 * standard input, PowerShell as base64 on standard input.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { keychainAccount } from "./dataHome.ts";

/** The reason a secret store refused, as the phone shows it. */
export class SecretStoreError extends Schema.TaggedError<SecretStoreError>()("SecretStoreError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** One credential: `read` is undefined when none is saved. */
export interface SecretItem {
  readonly read: Effect.Effect<string | undefined, SecretStoreError>;
  readonly write: (value: string) => Effect.Effect<void, SecretStoreError>;
  readonly remove: Effect.Effect<void, SecretStoreError>;
}

export interface ProcessResult {
  /** The exit code; null when a signal ended the process or it could not start. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a program with `stdin` written and closed; never fails (a start failure is code null). */
export type ProcessRunner = (
  command: string,
  args: ReadonlyArray<string>,
  stdin?: string,
) => Effect.Effect<ProcessResult>;

/** The live runner: `child_process.spawn`, killed if the caller is interrupted. */
export const runProcess: ProcessRunner = (command, args, stdin) =>
  Effect.callback<ProcessResult>((resume) => {
    const child = NodeChildProcess.spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => resume(Effect.succeed({ code: null, stdout: "", stderr: String(error) })));
    child.on("close", (code) =>
      resume(
        Effect.succeed({
          code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        }),
      ),
    );
    child.stdin.on("error", () => child.kill());
    child.stdin.end(stdin ?? "");
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  });

const fail = (detail: string) => Effect.fail(new SecretStoreError({ detail }));

/** crates/wonderd/src/voice.rs MemoryKeyStore and crates/wonderd/src/t3_code.rs MemoryGrantStore */
export function memoryItem(): SecretItem {
  let value: string | undefined;
  return {
    read: Effect.sync(() => value),
    write: (next) =>
      Effect.sync(() => {
        value = next;
      }),
    remove: Effect.sync(() => {
      value = undefined;
    }),
  };
}

const errnoCode = (error: unknown): string | undefined =>
  error !== null && typeof error === "object" && "code" in error ? String(error.code) : undefined;

interface FileMessages {
  readonly read: string;
  readonly write: string;
  readonly folder: string;
  readonly remove: string;
}

/**
 * crates/wonderd/src/voice.rs `impl VoiceKeyStore for KeychainKeyStore` (Unix, not macOS). The key
 * file is created 0600 in a 0700 folder and replaced atomically, so a crash leaves the old key or
 * the new one, never a partial or readable one. A blank file is no key; the key is trimmed.
 */
export function voiceKeyFile(path: string): SecretItem {
  const messages: FileMessages = {
    read: "The saved OpenAI key could not be read.",
    write: "The OpenAI key could not be saved.",
    folder: "The key folder is missing.",
    remove: "The saved OpenAI key could not be removed.",
  };
  return {
    read: Effect.suspend(() => {
      try {
        const text = NodeFS.readFileSync(path, "utf8");
        return Effect.succeed(text.trim() === "" ? undefined : text.trim());
      } catch (error) {
        return errnoCode(error) === "ENOENT" ? Effect.undefined : fail(messages.read);
      }
    }),
    write: (key) =>
      Effect.suspend(() => {
        const dir = NodePath.dirname(path);
        if (dir === path) return fail(messages.folder);
        try {
          NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
          NodeFS.chmodSync(dir, 0o700);
          const tmp = withExtension(path, "tmp");
          NodeFS.rmSync(tmp, { force: true });
          const fd = NodeFS.openSync(tmp, NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL, 0o600);
          try {
            NodeFS.writeSync(fd, key);
            NodeFS.fsyncSync(fd);
          } finally {
            NodeFS.closeSync(fd);
          }
          NodeFS.renameSync(tmp, path);
          return Effect.void;
        } catch {
          return fail(messages.write);
        }
      }),
    remove: removeFile(path, messages.remove),
  };
}

/**
 * crates/wonderd/src/t3_code.rs `impl GrantStore for KeychainGrantStore` (not macOS). Written,
 * then made 0600, then moved into place; read as written.
 */
export function grantFile(path: string): SecretItem {
  const messages: FileMessages = {
    read: "The saved T3 Code connection could not be read.",
    write: "The T3 Code connection could not be saved.",
    folder: "The secrets folder is missing.",
    remove: "The T3 Code connection could not be removed.",
  };
  return {
    read: Effect.suspend(() => {
      try {
        return Effect.succeed(NodeFS.readFileSync(path, "utf8"));
      } catch (error) {
        return errnoCode(error) === "ENOENT" ? Effect.undefined : fail(messages.read);
      }
    }),
    write: (grant) =>
      Effect.suspend(() => {
        const dir = NodePath.dirname(path);
        if (dir === path) return fail(messages.folder);
        try {
          NodeFS.mkdirSync(dir, { recursive: true });
          const tmp = withExtension(path, "tmp");
          NodeFS.writeFileSync(tmp, grant);
          if (process.platform !== "win32") NodeFS.chmodSync(tmp, 0o600);
          NodeFS.renameSync(tmp, path);
          return Effect.void;
        } catch {
          return fail(messages.write);
        }
      }),
    remove: removeFile(path, messages.remove),
  };
}

/** Rust `Path::with_extension`: the extension of the file name replaced (or added). */
function withExtension(path: string, extension: string): string {
  const name = NodePath.basename(path);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return NodePath.join(NodePath.dirname(path), `${stem}.${extension}`);
}

const removeFile = (path: string, message: string): Effect.Effect<void, SecretStoreError> =>
  Effect.suspend(() => {
    try {
      NodeFS.rmSync(path);
      return Effect.void;
    } catch (error) {
      return errnoCode(error) === "ENOENT" ? Effect.void : fail(message);
    }
  });

/** `errSecItemNotFound` as `security` reports it: its exit status. */
const SECURITY_NOT_FOUND = 44;
export const SECURITY = "/usr/bin/security";

interface KeychainMessages {
  readonly read: string;
  /** A saved value that is not UTF-8 text; undefined reads it as no value (the grant). */
  readonly unreadable: string | undefined;
  readonly write: string;
  readonly remove: string;
}

/** A word of `security`'s interactive mode: double-quoted. */
function securityWord(text: string): string | undefined {
  return /["\\\n\r]/.test(text) ? undefined : `"${text}"`;
}

/**
 * `security find-generic-password -w` prints a password that is not printable text as hex. A
 * value this host saves is printable unless it holds other than ASCII, and the stores using this
 * never save a value that is only hex digits (an OpenAI key starts `sk-`, a vault record `{`).
 */
function decodeSecurityPassword(printed: string, hexWhenUnprintable: boolean): string | undefined {
  if (hexWhenUnprintable && printed.length % 2 === 0 && /^[0-9a-f]+$/.test(printed)) {
    const bytes = Buffer.from(printed, "hex");
    const text = bytes.toString("utf8");
    return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
  }
  return printed;
}

/**
 * A generic password in the login Keychain (macOS), through `/usr/bin/security`: crates/wonderd's
 * `security_framework::passwords` calls. Exit status 44 is `errSecItemNotFound`. `keychain` names a
 * keychain file; without it the user's default search list is used, as `passwords::*` does.
 */
export function keychainItem(options: {
  readonly service: string;
  readonly account: string;
  readonly messages: KeychainMessages;
  readonly runner: ProcessRunner;
  readonly keychain?: string;
  readonly hexWhenUnprintable: boolean;
}): SecretItem {
  const { service, account, messages, runner } = options;
  const where = options.keychain === undefined ? [] : [options.keychain];
  const read = Effect.gen(function* () {
    const found = yield* runner(SECURITY, ["find-generic-password", "-s", service, "-a", account, "-w", ...where]);
    if (found.code === SECURITY_NOT_FOUND) return undefined;
    if (found.code !== 0) return yield* fail(messages.read);
    const printed = found.stdout.endsWith("\n") ? found.stdout.slice(0, -1) : found.stdout;
    const value = decodeSecurityPassword(printed, options.hexWhenUnprintable);
    if (value === undefined) {
      return messages.unreadable === undefined ? undefined : yield* fail(messages.unreadable);
    }
    return value;
  });
  const write = Effect.fn("keychainItem.write")(function* (value: string) {
      const quotedService = securityWord(service);
      const quotedAccount = securityWord(account);
      const quotedKeychain = options.keychain === undefined ? "" : securityWord(options.keychain);
      if (quotedService === undefined || quotedAccount === undefined || quotedKeychain === undefined) {
        return yield* fail(messages.write);
      }
      const hex = Buffer.from(value, "utf8").toString("hex");
      const command = ["add-generic-password", "-U", "-s", quotedService, "-a", quotedAccount, "-X", hex, quotedKeychain]
        .filter((word) => word !== "")
        .join(" ");
      const saved = yield* runner(SECURITY, ["-i"], `${command}\n`);
      // Interactive mode does not report a failed command in its status: read the item back.
      if (saved.code !== 0) return yield* fail(messages.write);
      const back = yield* Effect.orElseSucceed(read, () => undefined);
      if (back !== value) return yield* fail(messages.write);
  });
  const remove = Effect.gen(function* () {
    const removed = yield* runner(SECURITY, ["delete-generic-password", "-s", service, "-a", account, ...where]);
    if (removed.code === 0 || removed.code === SECURITY_NOT_FOUND) return;
    return yield* fail(messages.remove);
  });
  return { read, write, remove };
}

/**
 * The PowerShell program behind `credentialManagerItem`. It reads one JSON request on standard
 * input (`op`, `target`, `user`, and for a write the value in base64), and answers on standard
 * output (a read: the value in base64). Exit 0 done, 3 no such credential, 1 any other failure.
 */
const CREDENTIAL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CupolaCredentials {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr buffer);
}
'@
$generic = 1
$notFound = 1168
switch ($request.op) {
  'read' {
    $pointer = [IntPtr]::Zero
    if (-not [CupolaCredentials]::CredReadW($request.target, $generic, 0, [ref]$pointer)) {
      if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq $notFound) { exit 3 }
      exit 1
    }
    try {
      $credential = [Runtime.InteropServices.Marshal]::PtrToStructure($pointer, [type][CupolaCredentials+CREDENTIAL])
      $bytes = New-Object byte[] $credential.CredentialBlobSize
      [Runtime.InteropServices.Marshal]::Copy($credential.CredentialBlob, $bytes, 0, $credential.CredentialBlobSize)
      [Console]::Out.Write([Convert]::ToBase64String($bytes))
    } finally { [CupolaCredentials]::CredFree($pointer) }
    exit 0
  }
  'write' {
    $bytes = [Convert]::FromBase64String($request.value)
    $blob = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length + 1)
    try {
      [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $blob, $bytes.Length)
      $credential = New-Object CupolaCredentials+CREDENTIAL
      $credential.Type = $generic
      $credential.TargetName = $request.target
      $credential.UserName = $request.user
      $credential.CredentialBlobSize = $bytes.Length
      $credential.CredentialBlob = $blob
      $credential.Persist = 2
      if (-not [CupolaCredentials]::CredWriteW([ref]$credential, 0)) { exit 1 }
    } finally {
      for ($i = 0; $i -lt $bytes.Length; $i++) { [Runtime.InteropServices.Marshal]::WriteByte($blob, $i, 0) }
      [Runtime.InteropServices.Marshal]::FreeHGlobal($blob)
    }
    exit 0
  }
  'remove' {
    if ([CupolaCredentials]::CredDeleteW($request.target, $generic, 0)) { exit 0 }
    if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq $notFound) { exit 0 }
    exit 1
  }
}
exit 1
`;

/**
 * A generic credential in Windows Credential Manager, through `powershell.exe` (new: the Rust host
 * stored no voice key on Windows and kept the grant in a file). The target is
 * `<service>/<account>`; the value travels on standard input as base64.
 */
export function credentialManagerItem(options: {
  readonly service: string;
  readonly account: string;
  readonly messages: KeychainMessages;
  readonly runner: ProcessRunner;
}): SecretItem {
  const { service, account, messages, runner } = options;
  const target = `${service}/${account}`;
  const invoke = (request: Record<string, string>) =>
    runner(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", CREDENTIAL_SCRIPT],
      JSON.stringify({ ...request, target, user: account }),
    );
  return {
    read: Effect.gen(function* () {
      const found = yield* invoke({ op: "read" });
      if (found.code === 3) return undefined;
      if (found.code !== 0) return yield* fail(messages.read);
      const bytes = Buffer.from(found.stdout.trim(), "base64");
      const text = bytes.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(bytes)) {
        return messages.unreadable === undefined ? undefined : yield* fail(messages.unreadable);
      }
      return text;
    }),
    write: Effect.fn("credentialManagerItem.write")(function* (value: string) {
      const saved = yield* invoke({ op: "write", value: Buffer.from(value, "utf8").toString("base64") });
      if (saved.code !== 0) return yield* fail(messages.write);
    }),
    remove: Effect.gen(function* () {
      const removed = yield* invoke({ op: "remove" });
      if (removed.code !== 0) return yield* fail(messages.remove);
    }),
  };
}

export interface StoreOptions {
  readonly platform: NodeJS.Platform;
  readonly runner?: ProcessRunner;
  /** `HOME`, for the Keychain account of the default data home (`keychainAccount`). */
  readonly home?: string | undefined;
}

/** crates/wonderd/src/voice.rs KEYCHAIN_SERVICE */
export const VOICE_KEYCHAIN_SERVICE = "com.swaymun.wonder.voice.openai";
/** crates/wonderd/src/t3_code.rs KEYCHAIN_SERVICE */
export const GRANT_KEYCHAIN_SERVICE = "com.swaymun.wonder.t3code";

/**
 * crates/wonderd/src/voice.rs KeychainKeyStore::for_data_home: the owner's OpenAI key, one item
 * per data home so a development host never reads or replaces the installed one's key.
 */
export function voiceKeyStore(dataHome: string, options: StoreOptions): SecretItem {
  const runner = options.runner ?? runProcess;
  const account = keychainAccount(dataHome, options.home);
  if (options.platform === "darwin") {
    return keychainItem({
      service: VOICE_KEYCHAIN_SERVICE,
      account,
      runner,
      hexWhenUnprintable: true,
      messages: {
        read: "The Mac Keychain could not be read.",
        unreadable: "The saved OpenAI key is unreadable. Add it again.",
        write: "The Mac Keychain could not save the key.",
        remove: "The saved OpenAI key could not be removed.",
      },
    });
  }
  if (options.platform === "win32") {
    return credentialManagerItem({
      service: VOICE_KEYCHAIN_SERVICE,
      account,
      runner,
      messages: {
        read: "Windows Credential Manager could not be read.",
        unreadable: "The saved OpenAI key is unreadable. Add it again.",
        write: "Windows Credential Manager could not save the key.",
        remove: "The saved OpenAI key could not be removed.",
      },
    });
  }
  return voiceKeyFile(NodePath.join(dataHome, "secrets", "voice-openai-key"));
}

/** crates/wonderd/src/t3_code.rs KeychainGrantStore::for_data_home: the T3 Code connection grant. */
export function grantStore(dataHome: string, options: StoreOptions): SecretItem {
  const runner = options.runner ?? runProcess;
  const account = keychainAccount(dataHome, options.home);
  if (options.platform === "darwin") {
    return keychainItem({
      service: GRANT_KEYCHAIN_SERVICE,
      account,
      runner,
      hexWhenUnprintable: false,
      messages: {
        read: "This computer's Keychain could not be read.",
        // `String::from_utf8(bytes).ok()`: an unreadable grant is no grant.
        unreadable: undefined,
        write: "This computer's Keychain could not save the connection.",
        remove: "This computer's Keychain could not remove the connection.",
      },
    });
  }
  if (options.platform === "win32") {
    return credentialManagerItem({
      service: GRANT_KEYCHAIN_SERVICE,
      account,
      runner,
      messages: {
        read: "Windows Credential Manager could not be read.",
        unreadable: undefined,
        write: "Windows Credential Manager could not save the connection.",
        remove: "Windows Credential Manager could not remove the connection.",
      },
    });
  }
  return grantFile(NodePath.join(dataHome, "secrets", "t3code-grant"));
}

// @effect-diagnostics nodeBuiltinImport:off -- runs the owner's approval program (Cupola.app's "Allow" alert).
/**
 * A browser on this computer asking to connect without a pairing link (`POST /api/v1/pairing/local`):
 * the owner answers in a dialog on this computer instead of typing the verification text. The dialog
 * is a program the host is given, `WONDER_LOCAL_APPROVAL_BIN`: Cupola.app's launcher behind its
 * `Contents/Helpers/cupola-ask-allow` link (an "Allow Chrome to connect to Cupola?" alert). It gets the
 * device's name as its one argument and exits 0 when the owner allowed it. Without the setting, or
 * when it names no program that can run, the browser is allowed with one command instead
 * (`cupola allow <code>`, localCode.ts).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";

import * as Effect from "effect/Effect";

/** How long the alert waits for the owner before the request is refused. */
export const LOCAL_APPROVAL_TIMEOUT_MS = 120_000;

export type LocalApproval = "allowed" | "denied";

/** `WONDER_LOCAL_APPROVAL_BIN`, when set to a path. */
export function localApprovalProgram(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const program = env["WONDER_LOCAL_APPROVAL_BIN"]?.trim();
  return program === undefined || program === "" ? undefined : program;
}

/** Whether `program` exists and may run: a missing alert helper falls back to the command. */
export function approvalProgramRuns(program: string): boolean {
  try {
    NodeFs.accessSync(program, process.platform === "win32" ? NodeFs.constants.F_OK : NodeFs.constants.X_OK);
    return NodeFs.statSync(program).isFile();
  } catch {
    return false;
  }
}

/**
 * The command the connect page shows. One word and the code: PowerShell, cmd and POSIX shells all
 * read it unchanged (no quotes, no characters any of them treat specially).
 */
export const allowCommand = (code: string): string => `cupola allow ${code}`;

/** Runs the approval program for `device`; anything but exit 0 within the timeout is a refusal. */
export const askOwner = (program: string, device: string, timeoutMs = LOCAL_APPROVAL_TIMEOUT_MS): Effect.Effect<LocalApproval> =>
  Effect.callback<LocalApproval>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(program, [device], { stdio: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" });
    } catch {
      resume(Effect.succeed("denied"));
      return;
    }
    child.once("error", () => resume(Effect.succeed("denied")));
    child.once("exit", (code) => resume(Effect.succeed(code === 0 ? "allowed" : "denied")));
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  });

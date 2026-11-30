// @effect-diagnostics nodeBuiltinImport:off -- a plain Node client on purpose: it is the wire, not T3's client.
// @effect-diagnostics globalFetch:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDate:off
import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as Http from "node:http";
import * as OS from "node:os";
import * as Path from "node:path";
import type * as Stream from "node:stream";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Effect from "effect/Effect";

import { READY_FILE, READY_LINE_PREFIX, type CupolaServerReady } from "../src/server.ts";

const MAIN = Path.resolve(import.meta.dirname, "../src/main.ts");
/**
 * Node, git and the system tools only. T3 looks for provider programs (claude, codex, gh, npm) on
 * PATH at startup and runs the ones it finds, which then write their own files into HOME and call
 * their own services; a test must not depend on what happens to be installed.
 */
export const HERMETIC_PATH = [Path.dirname(process.execPath), "/usr/bin", "/bin"].join(Path.delimiter);
export const READY_TIMEOUT_MS = 90_000;
export const EXIT_TIMEOUT_MS = 30_000;

export interface StartedServer {
  readonly child: ChildProcess.ChildProcess;
  /** The printed ready line, parsed. Never holds the secret. */
  readonly ready: CupolaServerReady;
  /** `cupola-server.json`, read once the ready line arrived. */
  readonly readyFile: CupolaServerReady;
  readonly readyFilePath: string;
  /** The throwaway directory holding `home` and `baseDir`. */
  readonly scratch: string;
  readonly home: string;
  readonly baseDir: string;
  readonly output: () => string;
  /** SIGTERM, then resolves with the exit code once the process is gone. Leaves the files. */
  readonly terminate: () => Promise<number | null>;
  /** `terminate`, then removes the throwaway home and data directory. */
  readonly stop: () => Promise<number | null>;
}

export interface StartOptions {
  /** Extra environment on top of a bare PATH and a throwaway HOME. */
  readonly env?: Record<string, string>;
  /** Written to the child's fd 3 as one line, the way T3's desktop app delivers its bootstrap. */
  readonly bootstrapEnvelope?: unknown;
  /** Start again in the directory of a server that was `terminate`d (its `scratch`), not a new one. */
  readonly scratch?: string;
  /** T3's data directory, when it must be somewhere other than `<scratch>/base` (a measurement's layout). */
  readonly baseDir?: string;
  /** Flags for Node itself, before the entry (a measurement's `--cpu-prof`). */
  readonly nodeArgs?: ReadonlyArray<string>;
}

/** Starts `src/main.ts` in a throwaway home and data directory and waits for its ready line. */
export async function startServer(options: StartOptions = {}): Promise<StartedServer> {
  const scratch = options.scratch ?? FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-t3-test-"));
  const home = Path.join(scratch, "home");
  const baseDir = options.baseDir ?? Path.join(scratch, "base");
  FS.mkdirSync(home, { recursive: true });
  const args = [...(options.nodeArgs ?? []), MAIN, "--base-dir", baseDir];
  if (options.bootstrapEnvelope !== undefined) args.push("--bootstrap-fd", "3");
  const child = ChildProcess.spawn(process.execPath, args, {
    cwd: scratch,
    env: { PATH: HERMETIC_PATH, HOME: home, ...options.env },
    stdio: ["ignore", "pipe", "pipe", options.bootstrapEnvelope === undefined ? "ignore" : "pipe"],
  });
  if (options.bootstrapEnvelope !== undefined) {
    (child.stdio[3] as Stream.Writable).end(`${JSON.stringify(options.bootstrapEnvelope)}\n`);
  }
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const terminate = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_TIMEOUT_MS);
    try {
      return await exited;
    } finally {
      clearTimeout(timer);
    }
  };
  const stop = async () => {
    try {
      return await terminate();
    } finally {
      FS.rmSync(scratch, { recursive: true, force: true });
    }
  };
  try {
    const ready = await new Promise<CupolaServerReady>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no ready line in ${READY_TIMEOUT_MS} ms; output:\n${output}`)),
        READY_TIMEOUT_MS,
      );
      const onData = (chunk: Buffer) => {
        output += chunk.toString("utf8");
        const line = output.split("\n").find((entry) => entry.startsWith(READY_LINE_PREFIX));
        if (line === undefined || !output.includes(`${line}\n`)) return;
        clearTimeout(timer);
        resolve(JSON.parse(line.slice(READY_LINE_PREFIX.length)));
      };
      child.stdout!.on("data", onData);
      child.stderr!.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the server exited with ${code} before it was ready; output:\n${output}`));
      });
    });
    const readyFilePath = Path.join(baseDir, "userdata", READY_FILE);
    const readyFile: CupolaServerReady = JSON.parse(FS.readFileSync(readyFilePath, "utf8"));
    return { child, ready, readyFile, readyFilePath, scratch, home, baseDir, output: () => output, terminate, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** T3's own derivation of the rotating desktop bootstrap token. */
export function desktopBootstrapToken(secret: string): Promise<string> {
  return Effect.runPromise(
    currentDesktopBootstrapToken(secret, Date.now()).pipe(Effect.provide(NodeCrypto.layer)),
  );
}

export interface Exchange {
  readonly request: string;
  readonly response: string;
}

const redact = (text: string) =>
  text.replace(/(subject_token=|wsTicket=|Bearer |"access_token":"|"ticket":")[^&"\s]+/g, "$1<redacted>");

/** Signs in the way T3's desktop app does and returns a WebSocket ticket for RPC. */
export async function desktopSignIn(
  origin: string,
  bootstrapToken: string,
  transcript: Array<Exchange> = [],
): Promise<{ readonly tokenStatus: number; readonly accessToken?: string; readonly ticket?: string; readonly scope?: string }> {
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: bootstrapToken,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
  });
  const tokenResponse = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const tokenText = await tokenResponse.text();
  transcript.push({
    request: redact(`POST ${origin}/oauth/token\ncontent-type: application/x-www-form-urlencoded\n\n${body.toString()}`),
    response: redact(`HTTP ${tokenResponse.status}\n${tokenText}`),
  });
  if (!tokenResponse.ok) return { tokenStatus: tokenResponse.status };
  const session = JSON.parse(tokenText) as { access_token: string; scope: string };
  const ticketResponse = await fetch(`${origin}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${session.access_token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const ticketText = await ticketResponse.text();
  transcript.push({
    request: redact(`POST ${origin}/api/auth/websocket-ticket/rpc\nauthorization: Bearer ${session.access_token}`),
    response: redact(`HTTP ${ticketResponse.status}\n${ticketText}`),
  });
  const ticket = ticketResponse.ok ? (JSON.parse(ticketText) as { ticket: string }).ticket : undefined;
  return {
    tokenStatus: tokenResponse.status,
    accessToken: session.access_token,
    scope: session.scope,
    ...(ticket === undefined ? {} : { ticket }),
  };
}

export function webSocketUrl(origin: string, query: Record<string, string>): string {
  const url = new URL("/ws", origin.replace(/^http/, "ws"));
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return url.href;
}

/** One RPC over /ws: sends a request frame and resolves with the frame that ends it. */
export function callRpc(
  url: string,
  method: string,
  payload: unknown,
  transcript: Array<Exchange> = [],
): Promise<{ readonly _tag: string; readonly requestId: string; readonly exit: { readonly _tag: string; readonly value?: any } }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const frame = JSON.stringify({ _tag: "Request", id: "1", tag: method, payload, headers: [] });
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`no answer to ${method} in 30000 ms`));
    }, 30_000);
    socket.addEventListener("open", () => socket.send(frame));
    socket.addEventListener("message", (event) => {
      const text = String(event.data);
      const message = JSON.parse(text);
      if (message._tag !== "Exit" || message.requestId !== "1") return;
      clearTimeout(timer);
      transcript.push({ request: redact(`WebSocket ${url}\n>> ${frame}`), response: `<< ${text}` });
      socket.close();
      resolve(message);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`WebSocket to ${redact(url)} failed`));
    });
  });
}

/** The HTTP status a WebSocket upgrade is answered with: 101 when accepted, else the refusal. */
export function upgradeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = Http.get(url.replace(/^ws/, "http"), {
      // A connection of its own: the server closes a refused upgrade's socket, and a pooled one fails the next probe.
      agent: false,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "Y3Vwb2xhLXQzLXRlc3Qta2V5IQ==",
      },
      timeout: 30_000,
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    request.on("timeout", () => request.destroy(new Error("upgrade probe timed out after 30000 ms")));
    request.on("error", reject);
  });
}

export function writeTranscript(name: string, transcript: ReadonlyArray<Exchange>): void {
  const directory = process.env.CUPOLA_T3_TRANSCRIPT_DIR;
  if (!directory) return;
  FS.mkdirSync(directory, { recursive: true });
  FS.writeFileSync(
    Path.join(directory, `${name}.txt`),
    transcript.map((entry) => `${entry.request}\n\n${entry.response}\n`).join("\n----\n\n"),
  );
}

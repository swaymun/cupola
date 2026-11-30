// @effect-diagnostics nodeBuiltinImport:off -- a plain Node driver on purpose: it runs the `cupola` command as its owner does.
// @effect-diagnostics globalFetch:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDate:off
// @effect-diagnostics globalConsole:off
/**
 * `cupola status` and `cupola status --check` after a send that worked (LIVE-CHECK-2 finding 4: status said
 * "degraded" and "Claude runtime is missing" while Claude took work).
 *
 * 1. A throwaway host (`cupola setup`, `cupola start --foreground`) in a scratch home and data
 *    folder, with no agent program on PATH. Its only working provider is T3's own test provider:
 *    upstream/scripts/mobile-behavior/fake-fx.ts, a scripted `fx` registered as the Fx instance
 *    `evalbot`, exactly as T3's behavior tests register it. No model runs.
 * 2. A Project and a thread whose first message that provider answers; the run completes.
 * 3. `cupola --json status`: the host is `ready`, `execution.ready` is true, `providers` lists
 *    every provider T3 has, `evalbot` ready, Claude and Codex as T3 found them (not installed), and
 *    nothing blames a Cupola runtime. `cupola status` and `cupola status --check` say the same in words.
 *
 *   node clients/t3/cupola/server/test/status-after-send.e2e.ts
 *
 * Needs the pinned Node (clients/t3/scripts/toolchain.sh). Prints each command's output and exit
 * code; exit 0 only when every check passed. Set CUPOLA_STATUS_E2E_KEEP=1 to keep the scratch
 * folder (its path is printed).
 */
import * as ChildProcess from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";

import { callRpc, webSocketUrl } from "./harness.ts";

const T3 = Path.resolve(import.meta.dirname, "../../..");
const CUPOLA = Path.join(T3, "cupola/cli/src/main.ts");
const T3_BIN = Path.join(T3, "upstream/apps/server/src/bin.ts");
const FAKE_FX = Path.join(T3, "upstream/scripts/mobile-behavior/fake-fx.ts");
const INSTANCE = "evalbot";
const MODEL = "eval/scripted";
const STEP_TIMEOUT_MS = 120_000;

const failures: Array<string> = [];
function check(name: string, passed: boolean, detail = ""): void {
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `  ${detail}`}`);
  if (!passed) failures.push(name);
}

async function until<A>(what: string, probe: () => Promise<A | undefined> | A | undefined): Promise<A> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out after ${STEP_TIMEOUT_MS} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = Net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address !== null && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });

const scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-status-e2e-"));
const home = Path.join(scratch, "home");
const data = Path.join(scratch, "data");
const workspace = Path.join(scratch, "workspace");
const userdata = Path.join(data, "t3", "userdata");
for (const dir of [home, userdata, workspace]) FS.mkdirSync(dir, { recursive: true });
FS.writeFileSync(Path.join(workspace, "README.md"), "# status after send\n");

// T3's test provider, registered as T3's behavior tests do (scripts/mobile-behavior/environment.ts).
const launcher = Path.join(scratch, "fx");
FS.writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_FX)} "$@"\n`, { mode: 0o755 });
FS.writeFileSync(
  Path.join(userdata, "settings.json"),
  JSON.stringify({
    providerInstances: {
      [INSTANCE]: {
        driver: "fx",
        displayName: "Eval Bot",
        environment: [{ name: "T3_EVAL_FX_CONTROL_DIR", value: Path.join(scratch, "control") }],
        config: { enabled: true, binaryPath: launcher },
      },
    },
  }),
);

// Node, git and the system tools only: no agent program of this computer, no account of its owner.
const env = {
  PATH: [Path.dirname(process.execPath), "/usr/bin", "/bin"].join(Path.delimiter),
  HOME: home,
  WONDER_DATA_DIR: data,
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_OTEL_SDK_DISABLED: "true",
};

function cupola(...args: ReadonlyArray<string>): { readonly status: number | null; readonly stdout: string } {
  const result = ChildProcess.spawnSync(process.execPath, [CUPOLA, ...args], { env, encoding: "utf8", timeout: STEP_TIMEOUT_MS });
  console.log(`$ cupola ${args.join(" ")}\n${result.stdout}${result.stderr}(exit ${result.status})\n`);
  return { status: result.status, stdout: result.stdout };
}

let host: ChildProcess.ChildProcess | undefined;
try {
  const listen = await freePort();
  const homePort = await freePort();
  const init = cupola(
    "setup", "--name", "StatusTruth", "--tunnel", "none", "--origin", "https://status-truth.invalid",
    "--listen", `127.0.0.1:${listen}`,
  );
  check("cupola setup", init.status === 0);
  // Same Wi-Fi connections off: a throwaway host does not serve this computer's network.
  const configPath = Path.join(data, "headless", "config.json");
  FS.writeFileSync(
    configPath,
    JSON.stringify({ ...JSON.parse(FS.readFileSync(configPath, "utf8")), homeNetwork: { enabled: false, port: homePort } }),
  );

  const log = FS.openSync(Path.join(scratch, "host.log"), "w");
  host = ChildProcess.spawn(process.execPath, [CUPOLA, "start", "--foreground"], { env, stdio: ["ignore", log, log] });
  const readyPath = Path.join(userdata, "cupola-server.json");
  const ready = await until("the host's ready file", () => {
    if (host?.exitCode !== null) throw new Error(`the host exited: ${FS.readFileSync(Path.join(scratch, "host.log"), "utf8").slice(-2000)}`);
    try {
      return JSON.parse(FS.readFileSync(readyPath, "utf8")) as { readonly origin: string; readonly baseDir: string };
    } catch {
      return undefined;
    }
  });

  // Before any send: T3 has checked its providers and the scripted one is ready.
  await until("T3's check of the scripted provider", () => {
    const answer = JSON.parse(ChildProcess.spawnSync(process.execPath, [CUPOLA, "--json", "status"], { env, encoding: "utf8" }).stdout || "{}");
    const rows: ReadonlyArray<{ id: string; ready: boolean }> = answer?.providers?.providers ?? [];
    return rows.some((row) => row.id === INSTANCE && row.ready) ? true : undefined;
  });

  // The send, as T3's own client makes it, in a session of its own (T3's `auth session issue`, as
  // T3's behavior tests sign in). The host's desktop sign-in is left to the host: its own clients
  // use it, and each of their sign-ins ends the one before.
  const issuedSession = ChildProcess.spawnSync(
    process.execPath,
    [T3_BIN, "auth", "session", "issue", "--base-dir", ready.baseDir, "--token-only"],
    { env, cwd: scratch, encoding: "utf8", timeout: STEP_TIMEOUT_MS },
  );
  const accessToken = issuedSession.stdout.split("\n").filter((line) => line.trim() !== "").at(-1)?.trim() ?? "";
  check("a session for the send", issuedSession.status === 0 && accessToken !== "", issuedSession.stderr.slice(-300));
  const projectId = Crypto.randomUUID();
  const created = await fetch(`${ready.origin}/api/projects/mutate`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "x-t3-orchestration-protocol": "2",
    },
    body: JSON.stringify({ type: "project.create", commandId: Crypto.randomUUID(), projectId, title: "status-truth", workspaceRoot: workspace }),
    signal: AbortSignal.timeout(30_000),
  });
  check("the Project is created", created.ok, `HTTP ${created.status}`);

  const rpc = async (method: string, payload: unknown) => {
    // A ticket opens one socket; the session asks for one a call.
    const issued = await fetch(`${ready.origin}/api/auth/websocket-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!issued.ok) throw new Error(`no WebSocket ticket: HTTP ${issued.status}`);
    const { ticket } = (await issued.json()) as { readonly ticket: string };
    return callRpc(webSocketUrl(ready.origin, { orchestrationProtocol: "2", wsTicket: ticket }), method, payload);
  };
  const threadId = Crypto.randomUUID();
  const launched = await rpc("orchestration.launchThread", {
    commandId: Crypto.randomUUID(),
    threadId,
    projectId,
    title: "status truth",
    modelSelection: { instanceId: INSTANCE, model: MODEL },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "Say hello.", attachments: [] },
  });
  check("the thread is launched with a first message", launched.exit._tag === "Success", JSON.stringify(launched.exit).slice(0, 300));

  const settled = await until("the run to end", async () => {
    const answer = await rpc("orchestration.getThreadProjection", { threadId });
    const runs: ReadonlyArray<{ status: string }> = answer.exit.value?.runs ?? [];
    return runs.length > 0 && runs.every((run) => ["completed", "failed", "interrupted", "cancelled"].includes(run.status))
      ? answer.exit.value
      : undefined;
  });
  const runs: ReadonlyArray<{ status: string }> = settled.runs;
  const replied = JSON.stringify(settled).includes("assistant");
  check("the send worked: the run completed with a reply", runs.every((run) => run.status === "completed") && replied, runs.map((run) => run.status).join(","));

  // What the owner reads afterwards.
  const json = cupola("--json", "status");
  const status = JSON.parse(json.stdout);
  type Row = { id: string; name: string; enabled: boolean; installed: boolean; ready: boolean; detail: string | null };
  const rows: ReadonlyArray<Row> = status.providers?.providers ?? [];
  const row = (id: string) => rows.find((entry) => entry.id === id);
  check("host.state is ready", status.host?.state === "ready", String(status.host?.state));
  check("execution is ready", status.host?.execution?.ready === true && status.host?.execution?.reason === "ready", JSON.stringify(status.host?.execution));
  check("T3 has checked its providers", status.providers?.checked === true);
  check("the provider that took the send is listed ready", row(INSTANCE)?.ready === true && row(INSTANCE)?.name === "Eval Bot", JSON.stringify(row(INSTANCE)));
  check("Claude is listed as T3 found it: not installed", row("claudeAgent")?.installed === false && row("claudeAgent")?.ready === false, JSON.stringify(row("claudeAgent")));
  check("Codex is listed as T3 found it: not installed", row("codex")?.installed === false && row("codex")?.ready === false, JSON.stringify(row("codex")));
  check("nothing blames a Cupola runtime or names T3 Code", !/runtime is missing|Reinstall Cupola|T3 Code/.test(json.stdout));

  const text = cupola("status");
  check("status in words: ready, the agent named", /State: +ready/.test(text.stdout) && /Eval Bot[^\n]*: ready/.test(text.stdout));
  const checked = cupola("status", "--check");
  check("status --check: an agent is ready", /ok +Agents ready: Eval Bot/.test(checked.stdout));
} catch (error) {
  check("the run finished", false, error instanceof Error ? error.message : String(error));
} finally {
  if (host !== undefined && host.exitCode === null) {
    cupola("stop");
    await until("the host to exit", () => (host?.exitCode !== null || host?.signalCode !== null ? true : undefined)).catch(() => host?.kill("SIGKILL"));
  }
  if (process.env.CUPOLA_STATUS_E2E_KEEP === "1") console.log(`kept ${scratch}`);
  else FS.rmSync(scratch, { recursive: true, force: true });
}
console.log(failures.length === 0 ? "status-after-send: every check passed" : `status-after-send: FAILED: ${failures.join("; ")}`);
process.exit(failures.length === 0 ? 0 : 1);

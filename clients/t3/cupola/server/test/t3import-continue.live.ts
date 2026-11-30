// @effect-diagnostics nodeBuiltinImport:off -- a plain Node driver on purpose: it runs T3 Code and Cupola as their owner does.
// @effect-diagnostics globalFetch:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDate:off
// @effect-diagnostics globalConsole:off
/**
 * LIVE, run by hand, never by check.sh (no test glob matches `*.live.ts`): a chat imported from
 * T3 Code continues in Cupola on the same Claude session, so the agent keeps what it was told.
 * It sends to Claude Haiku 4.5 (three short messages, four with a fork) with the login this
 * computer's `claude` already has. No other model, no sign-in.
 *
 * 1. "T3 Code": upstream T3's own server (`t3 serve`) on a throwaway home and a free loopback
 *    port. A Project on a scratch folder, a thread on Claude Haiku 4.5, turn 1: a code word.
 * 2. A throwaway Cupola host (src/main.ts) under the same throwaway HOME, so that home is the
 *    `~/.t3` it imports from (Cupola's server drops `T3CODE_HOME`, environment.ts). Import
 *    (`POST /api/v1/t3-code/import`, then `GET` until it ends); the thread is in Cupola.
 * 3. Turn 2 in T3 Code, same thread: a number.
 * 4. Import again; the Cupola copy has turn 2, and no message twice.
 * 5. T3 Code is stopped. Turn 3 in Cupola, same thread id: the agent names the code word and
 *    the number, and the Claude session id is the one T3 Code recorded.
 *
 *   CUPOLA_CONTINUE_LIVE_DIR=<a folder for the scratch> node clients/t3/cupola/server/test/t3import-continue.live.ts
 *
 * Needs the pinned Node (clients/t3/scripts/toolchain.sh) and `claude` on PATH (or `CLAUDE_BIN`).
 * Everything runs under a throwaway HOME, so Claude's session files, T3 Code's home and Cupola's
 * data are all in the scratch folder; never `~/.t3`, `~/.cupola` or port 3777. The one thing
 * reached outside it is Claude's login: on macOS it is in the login keychain, which the system
 * finds through `$HOME/Library/Keychains`, so the throwaway HOME links that one folder to the real
 * one. Nothing is copied. Elsewhere, Claude's own `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`
 * is passed on when the caller has one.
 *
 * Prints each check as PASS/FAIL; exit 0 only when every check passed. `CUPOLA_CONTINUE_LIVE_KEEP=1`
 * keeps the scratch folder (its path is printed).
 */
import * as ChildProcess from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";
import * as Path from "node:path";
import * as Sqlite from "node:sqlite";

const T3 = Path.resolve(import.meta.dirname, "../../..");
const CUPOLA_MAIN = Path.join(T3, "cupola/server/src/main.ts");
const T3_BIN = Path.join(T3, "upstream/apps/server/src/bin.ts");
const CLAUDE_INSTANCE = "claudeAgent";
/** The only model this driver sends to. */
const MODEL = "claude-haiku-4-5";
const IMPORT_PATH = "/api/v1/t3-code/import";
const OWNER_PORT = 3777;
const STEP_TIMEOUT_MS = 240_000;
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled"]);

const failures: Array<string> = [];
function check(name: string, passed: boolean, detail = ""): void {
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `  ${detail}`}`);
  if (!passed) failures.push(name);
}

async function until<A>(what: string, probe: () => Promise<A | undefined> | A | undefined, timeoutMs = STEP_TIMEOUT_MS): Promise<A> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = Net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => (address !== null && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
      });
    });
    if (port !== OWNER_PORT) return port;
  }
}

function findClaude(): string {
  const named = process.env.CLAUDE_BIN;
  if (named !== undefined && named !== "") return named;
  for (const dir of (process.env.PATH ?? "").split(Path.delimiter)) {
    const candidate = Path.join(dir, "claude");
    if (dir !== "" && FS.existsSync(candidate)) return candidate;
  }
  throw new Error("no `claude` on PATH; set CLAUDE_BIN");
}

const realHome = OS.userInfo().homedir;
const scratchRoot = process.env.CUPOLA_CONTINUE_LIVE_DIR ?? OS.tmpdir();
FS.mkdirSync(scratchRoot, { recursive: true });
const scratch = FS.mkdtempSync(Path.join(scratchRoot, "cupola-continue-live-"));
const home = Path.join(scratch, "home");
const bin = Path.join(scratch, "bin");
/** T3 Code's home where Cupola's import looks for it: `.t3` in the (throwaway) HOME. */
const t3Home = Path.join(home, ".t3");
const cupolaBase = Path.join(scratch, "cupola-base");
const cupolaData = Path.join(scratch, "cupola-data");
const workspace = Path.join(scratch, "workspace");
for (const dir of [home, bin, t3Home, cupolaBase, cupolaData, workspace]) FS.mkdirSync(dir, { recursive: true });
FS.writeFileSync(Path.join(workspace, "README.md"), "# continue an imported chat\n");
for (const dir of [t3Home, cupolaBase, cupolaData, home]) {
  if (dir.startsWith(Path.join(realHome, ".t3") + Path.sep) || dir.startsWith(Path.join(realHome, ".cupola") + Path.sep)) {
    throw new Error(`refusing to run in ${dir}: that is this computer's own T3 Code or Cupola data`);
  }
}
// Only `claude`, Node and the system tools: no other agent program of this computer.
FS.symlinkSync(FS.realpathSync(findClaude()), Path.join(bin, "claude"));
if (process.platform === "darwin") {
  // Claude's login is in the login keychain, found through $HOME; the folder is linked, not copied.
  FS.mkdirSync(Path.join(home, "Library"), { recursive: true });
  FS.symlinkSync(Path.join(realHome, "Library", "Keychains"), Path.join(home, "Library", "Keychains"));
}

const passedOn = (name: string) => (process.env[name] === undefined ? {} : { [name]: process.env[name] });
const baseEnv: Record<string, string> = {
  PATH: [bin, Path.dirname(process.execPath), "/usr/bin", "/bin"].join(Path.delimiter),
  HOME: home,
  USER: OS.userInfo().username,
  LOGNAME: OS.userInfo().username,
  SHELL: "/bin/sh",
  TMPDIR: OS.tmpdir(),
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_OTEL_SDK_DISABLED: "true",
  ...passedOn("ANTHROPIC_API_KEY"),
  ...passedOn("CLAUDE_CODE_OAUTH_TOKEN"),
};

const code = `quokka-${Crypto.randomInt(1000, 10_000)}`;
const number = String(Crypto.randomInt(1000, 10_000));

interface RunResult {
  readonly threadId: string;
  readonly runId: string;
  readonly status: string;
  readonly reply: string | null;
  readonly error: string | null;
}

/** T3's own command line (`t3 …`) against the server whose data directory is `baseDir`. */
function t3(baseDir: string, env: Record<string, string>, ...args: ReadonlyArray<string>) {
  const [group, verb, ...rest] = args;
  const result = ChildProcess.spawnSync(process.execPath, [T3_BIN, group ?? "", verb ?? "", "--base-dir", baseDir, ...rest], {
    cwd: workspace,
    env,
    encoding: "utf8",
    timeout: STEP_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function send(baseDir: string, env: Record<string, string>, ...args: ReadonlyArray<string>): RunResult {
  const result = t3(baseDir, env, ...args);
  const line = result.stdout.split("\n").findLast((entry) => entry.trim().startsWith("{"));
  try {
    return JSON.parse(line ?? result.stdout) as RunResult;
  } catch {
    throw new Error(`t3 ${args.slice(0, 2).join(" ")} exited ${result.status}: ${(result.stdout + result.stderr).slice(-1500)}`);
  }
}

interface Counts {
  readonly runs: number;
  readonly turnItems: number;
  readonly userMessages: number;
  /** User messages whose text another user message of the thread repeats. */
  readonly repeatedUserMessages: number;
  readonly turnItemIds: ReadonlySet<string>;
  /** The Claude session ids on the thread's provider threads. */
  readonly sessions: ReadonlyArray<string>;
}

function countsOf(databasePath: string, threadId: string): Counts {
  const database = new Sqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const one = (sql: string) => Number((database.prepare(sql).get(threadId) as { n: number } | undefined)?.n ?? 0);
    const items = database
      .prepare("SELECT turn_item_id AS id, type, json_extract(payload_json, '$.text') AS text FROM orchestration_v2_projection_turn_items WHERE thread_id = ?")
      .all(threadId) as Array<{ id: string; type: string; text: string | null }>;
    const texts = items.filter((item) => item.type === "user_message").map((item) => item.text ?? "");
    const sessions = database
      .prepare(
        "SELECT DISTINCT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id FROM orchestration_v2_projection_provider_threads WHERE thread_id = ? AND json_extract(payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL",
      )
      .all(threadId) as Array<{ id: string }>;
    return {
      runs: one("SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs WHERE thread_id = ?"),
      turnItems: items.length,
      userMessages: texts.length,
      repeatedUserMessages: texts.length - new Set(texts).size,
      turnItemIds: new Set(items.map((item) => item.id)),
      sessions: sessions.map((row) => row.id),
    };
  } finally {
    database.close();
  }
}

const show = (label: string, counts: Counts | undefined) =>
  console.log(
    counts === undefined
      ? `      ${label}: not there`
      : `      ${label}: runs ${counts.runs}, turn items ${counts.turnItems}, user messages ${counts.userMessages}, repeated user messages ${counts.repeatedUserMessages}`,
  );

function spawnLogged(name: string, args: ReadonlyArray<string>, env: Record<string, string>) {
  const logPath = Path.join(scratch, `${name}.log`);
  const log = FS.openSync(logPath, "w");
  const child = ChildProcess.spawn(process.execPath, [...args], { cwd: scratch, env, stdio: ["ignore", log, log] });
  const output = () => FS.readFileSync(logPath, "utf8");
  return { child, output };
}

async function stopChild(child: ChildProcess.ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await until("the process to exit", () => (child.exitCode !== null || child.signalCode !== null ? true : undefined), 30_000).catch(() => {
    child.kill("SIGKILL");
  });
}

let t3Code: ChildProcess.ChildProcess | undefined;
let cupola: ChildProcess.ChildProcess | undefined;
try {
  // 1. T3 Code, on its own throwaway home.
  const t3Port = await freePort();
  const t3Server = spawnLogged("t3code", [T3_BIN, "serve", "--base-dir", t3Home, "--host", "127.0.0.1", "--port", String(t3Port)], baseEnv);
  t3Code = t3Server.child;
  await until("T3 Code to start", () => {
    if (t3Code?.exitCode !== null) throw new Error(`T3 Code exited: ${t3Server.output().slice(-2000)}`);
    return t3Server.output().includes("T3 Code server is ready") ? true : undefined;
  });
  const t3Database = Path.join(t3Home, "userdata", "statev2.sqlite");
  check("T3 Code runs on the throwaway home", FS.existsSync(t3Database) && FS.realpathSync(t3Home).startsWith(FS.realpathSync(scratch) + Path.sep), t3Home);

  const added = t3(t3Home, baseEnv, "project", "add", "--title", "Continue proof", workspace);
  check("T3 Code: the Project is added", added.status === 0, (added.stdout + added.stderr).trim().slice(-300));

  const first = send(
    t3Home, baseEnv, "thread", "start", "--provider", CLAUDE_INSTANCE, "--model", MODEL, "--title", "Continue proof", "--wait", "--json",
    workspace, `Remember this code word: ${code}. Reply with only: OK`,
  );
  const threadId = first.threadId;
  check(`T3 Code: turn 1 (${MODEL}) completed`, first.status === "completed", `reply ${JSON.stringify(first.reply)} error ${JSON.stringify(first.error)}`);
  const sourceAfterFirst = countsOf(t3Database, threadId);
  const session = sourceAfterFirst.sessions[0];
  check("T3 Code recorded the Claude session", sourceAfterFirst.sessions.length === 1, `session ${session ?? "none"}`);

  // 2. Cupola, importing from that home.
  const listen = await freePort();
  const capability = Crypto.randomBytes(24).toString("hex");
  const cupolaEnv: Record<string, string> = {
    ...baseEnv,
    CUPOLA_T3_SOCKET: "1",
    WONDER_LOOPBACK_CAPABILITY: capability,
    WONDER_DATA_DIR: cupolaData,
    WONDER_LISTEN_ADDR: `127.0.0.1:${listen}`,
    WONDER_PUBLIC_ORIGIN: "https://continue-proof.invalid",
    WONDER_HOST_NAME: "Continue proof",
    // Nothing listens there: the host never asks the public release feed.
    CUPOLA_UPDATE_URL: `http://127.0.0.1:${await freePort()}/`,
  };
  const cupolaServer = spawnLogged("cupola", [CUPOLA_MAIN, "--base-dir", cupolaBase], cupolaEnv);
  cupola = cupolaServer.child;
  const ready = await until("Cupola to start", () => {
    if (cupola?.exitCode !== null) throw new Error(`Cupola exited: ${cupolaServer.output().slice(-2000)}`);
    const line = cupolaServer.output().split("\n").find((entry) => entry.startsWith("CUPOLA_SERVER_READY ") && cupolaServer.output().includes(`${entry}\n`));
    return line === undefined ? undefined : (JSON.parse(line.slice("CUPOLA_SERVER_READY ".length)) as { readonly origin: string; readonly baseDir: string });
  });
  const cupolaDatabase = Path.join(cupolaBase, "userdata", "statev2.sqlite");
  check(
    "Cupola runs on its own throwaway folders",
    FS.realpathSync(ready.baseDir) === FS.realpathSync(cupolaBase) && FS.existsSync(cupolaDatabase) && !FS.existsSync(Path.join(home, ".cupola")),
    `${ready.baseDir}, listening on 127.0.0.1:${listen}`,
  );
  const api = async (method: string, path: string) => {
    const response = await fetch(`http://127.0.0.1:${listen}${path}`, {
      method,
      headers: { "x-wonder-loopback-capability": capability },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as { readonly state: string; readonly [field: string]: unknown };
  };
  await until("Cupola's own listener", () => api("GET", "/api/v1/host/status").then(() => true, () => undefined), 60_000);

  const importChats = async () => {
    const offer = await api("GET", IMPORT_PATH);
    await api("POST", IMPORT_PATH);
    const ended = await until("the import to end", async () => {
      const answer = await api("GET", IMPORT_PATH);
      return answer.state === "running" ? undefined : answer;
    });
    return { offer, ended };
  };

  const firstImport = await importChats();
  console.log(`      offer ${JSON.stringify(firstImport.offer)}\n      result ${JSON.stringify(firstImport.ended)}`);
  check("Cupola: the first import ended", firstImport.ended.state === "done", JSON.stringify(firstImport.ended));
  const cupolaAfterFirst = countsOf(cupolaDatabase, threadId);
  show("T3 Code", sourceAfterFirst);
  show("Cupola", cupolaAfterFirst);
  check(
    "Cupola has the thread as T3 Code has it",
    cupolaAfterFirst.runs === sourceAfterFirst.runs && cupolaAfterFirst.turnItems === sourceAfterFirst.turnItems && cupolaAfterFirst.turnItems > 0,
    `thread ${threadId}`,
  );

  // 3. T3 Code goes on.
  const second = send(t3Home, baseEnv, "thread", "send", "--wait", "--json", threadId, `Also remember the number ${number}. Reply with only: OK`);
  check("T3 Code: turn 2 completed", second.status === "completed", `reply ${JSON.stringify(second.reply)} error ${JSON.stringify(second.error)}`);
  const sourceAfterSecond = countsOf(t3Database, threadId);
  check(
    "T3 Code: turn 2 is on the same Claude session",
    sourceAfterSecond.sessions.length === 1 && sourceAfterSecond.sessions[0] === session,
    sourceAfterSecond.sessions.join(", "),
  );

  // 4. Import again: the Cupola copy is current, and nothing is there twice.
  const before = countsOf(cupolaDatabase, threadId);
  const secondImport = await importChats();
  console.log(`      offer ${JSON.stringify(secondImport.offer)}\n      result ${JSON.stringify(secondImport.ended)}`);
  const after = countsOf(cupolaDatabase, threadId);
  show("T3 Code", sourceAfterSecond);
  show("Cupola before the second import", before);
  show("Cupola after the second import", after);
  const missing = [...sourceAfterSecond.turnItemIds].filter((id) => !after.turnItemIds.has(id)).length;
  const extra = [...after.turnItemIds].filter((id) => !sourceAfterSecond.turnItemIds.has(id)).length;
  const broughtSecondTurn = after.runs === sourceAfterSecond.runs && missing === 0;
  check("the second import brings turn 2", broughtSecondTurn, `runs ${before.runs} -> ${after.runs} of ${sourceAfterSecond.runs}; T3 Code turn items Cupola lacks: ${missing}`);
  check(
    "no turn is in Cupola twice",
    after.repeatedUserMessages === 0 && extra === 0 && after.userMessages <= sourceAfterSecond.userMessages,
    `user messages ${after.userMessages} of ${sourceAfterSecond.userMessages}, repeated ${after.repeatedUserMessages}, turn items T3 Code lacks: ${extra}`,
  );

  // 5. T3 Code is gone; the chat goes on in Cupola.
  await stopChild(t3Code);
  check("T3 Code is stopped", t3Code.exitCode !== null || t3Code.signalCode !== null);
  const third = send(cupolaBase, cupolaEnv, "thread", "send", "--wait", "--json", threadId, "What is the code word and the number? Reply with only those two.");
  check("Cupola: turn 3 completed", third.status === "completed", `error ${JSON.stringify(third.error)}`);
  console.log(`      the agent's reply in Cupola: ${JSON.stringify(third.reply)}`);
  const reply = third.reply ?? "";
  check("the agent recalls the code word from turn 1", reply.includes(code), `code word ${code}`);
  check(
    "the agent recalls the number from turn 2",
    reply.includes(number),
    broughtSecondTurn ? `number ${number}` : `number ${number} (turn 2 is in the Claude session even though the import did not bring it)`,
  );
  const cupolaAfterThird = countsOf(cupolaDatabase, threadId);
  show("Cupola after turn 3", cupolaAfterThird);
  console.log(`      Claude session in T3 Code: ${session ?? "none"}\n      Claude session in Cupola:  ${cupolaAfterThird.sessions.join(", ") || "none"}`);
  check(
    "Cupola resumed the Claude session T3 Code started",
    session !== undefined && cupolaAfterThird.sessions.length === 1 && cupolaAfterThird.sessions[0] === session,
    `equal: ${cupolaAfterThird.sessions.length === 1 && cupolaAfterThird.sessions[0] === session}`,
  );
  check("turn 3 is one more run in Cupola", cupolaAfterThird.runs === after.runs + 1, `runs ${after.runs} -> ${cupolaAfterThird.runs}`);
} catch (error) {
  check("the run finished", false, error instanceof Error ? error.message : String(error));
} finally {
  await stopChild(t3Code);
  await stopChild(cupola);
  // A `claude` a stopped server left behind: every process this run started names the scratch folder.
  ChildProcess.spawnSync("/usr/bin/pkill", ["-f", scratch], { timeout: 10_000 });
  if (process.env.CUPOLA_CONTINUE_LIVE_KEEP === "1") console.log(`kept ${scratch}`);
  else FS.rmSync(scratch, { recursive: true, force: true });
}
console.log(failures.length === 0 ? "t3import-continue: every check passed" : `t3import-continue: FAILED: ${failures.join("; ")}`);
process.exit(failures.length === 0 ? 0 : 1);

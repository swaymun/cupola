// @effect-diagnostics nodeBuiltinImport:off -- a stand-alone measurement: plain files, child processes and node:sqlite.
// @effect-diagnostics globalDate:off globalConsole:off globalTimers:off -- a command-line measurement prints and waits.
/**
 * The smallest program that shows what PERF-DISPATCH found: a SQLite commit made on Node's main
 * thread stops the whole event loop for as long as the write to the WAL file takes, and that write
 * takes seconds while other processes write a lot to the same drive. No T3 and no Cupola code runs
 * here: one database opened the way T3 opens its own (WAL, `synchronous = NORMAL`, as
 * upstream/apps/server/src/persistence/Sqlite.ts), one small commit every 20 ms, and a timer that
 * measures how late the event loop is. Not a test.
 *
 *   node commitStall.ts <out.json> [--seconds 20] [--io-load 6] [--io-kind fullfsync|fsync|none] [--worker]
 *
 * `--io-load N` runs N processes that rewrite a 32 MB file over and over (flushed to the drive with
 * F_FULLFSYNC, `fsync`ed, or just written). `--worker` makes the same commits on a worker thread
 * instead: the commits are as slow, the event loop is not.
 */
import * as ChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

const COMMIT_EVERY_MS = 20;
const TICK_MS = 5;

const round = (value: number): number => Math.round(value * 100) / 100;
const quantile = (sorted: ReadonlyArray<number>, q: number): number =>
  sorted.length === 0 ? Number.NaN : sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
const summary = (samples: ReadonlyArray<number>) => {
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    count: sorted.length,
    median: round(quantile(sorted, 0.5)),
    p90: round(quantile(sorted, 0.9)),
    p99: round(quantile(sorted, 0.99)),
    max: round(sorted.at(-1) ?? Number.NaN),
    over100ms: sorted.filter((value) => value > 100).length,
    over1000ms: sorted.filter((value) => value > 1000).length,
  };
};

/**
 * Opens the database as T3 does and returns a function that makes one small commit and times it.
 * T3 also sets how long a connection waits for another's lock (`busy_timeout`). This program has one
 * connection, so nothing ever holds a lock against it and that setting would change nothing: left out.
 */
function committer(file: string): () => number {
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  db.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO events (payload) VALUES (?)");
  // About the size of one stored T3 event.
  const payload = "x".repeat(2048);
  return () => {
    const started = performance.now();
    db.exec("BEGIN IMMEDIATE");
    insert.run(payload);
    db.exec("COMMIT");
    return performance.now() - started;
  };
}

if (!NodeWorkerThreads.isMainThread) {
  const commit = committer(String(NodeWorkerThreads.workerData));
  NodeWorkerThreads.parentPort!.on("message", () => NodeWorkerThreads.parentPort!.postMessage(commit()));
} else {
  const args = process.argv.slice(2);
  const out = args[0];
  if (out === undefined || out.startsWith("--")) {
    console.error("usage: node commitStall.ts <out.json> [--seconds 20] [--io-load 6] [--io-kind fullfsync|fsync|none] [--worker]");
    process.exit(2);
  }
  const option = (name: string, fallback: string): string => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? fallback : String(args[at + 1]);
  };
  const SECONDS = Number(option("seconds", "20"));
  const IO_LOAD = Number(option("io-load", "0"));
  const IO_KIND = option("io-kind", "fullfsync");
  const onWorker = args.includes("--worker");

  const driveFreeGb = round((NodeFs.statfsSync(NodeOs.tmpdir()).bavail * NodeFs.statfsSync(NodeOs.tmpdir()).bsize) / 2 ** 30);
  const scratch = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-commit-stall-"));
  const flush = IO_KIND === "fullfsync" ? " fcntl.fcntl(f,fcntl.F_FULLFSYNC)\n" : IO_KIND === "fsync" ? " os.fsync(f)\n" : "";
  const writers = Array.from({ length: IO_LOAD }, (_, count) =>
    ChildProcess.spawn(
      "/usr/bin/python3",
      ["-I", "-c", `import os,sys,fcntl\nb=os.urandom(1<<20)\nwhile True:\n f=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)\n for _ in range(32): os.write(f,b)\n${flush} os.close(f)\n`, NodePath.join(scratch, `load-${count}`)],
      { stdio: "ignore" },
    ),
  );
  const database = NodePath.join(scratch, "state.sqlite");
  const commits: Array<number> = [];
  const lateness: Array<number> = [];
  try {
    if (IO_LOAD > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
    const worker = onWorker ? new NodeWorkerThreads.Worker(new URL(import.meta.url), { workerData: database }) : undefined;
    worker?.on("message", (ms: number) => commits.push(ms));
    const commit = onWorker ? undefined : committer(database);

    // How late each 5 ms timer fires is how long the event loop was held: what every client of a server waits.
    let expected = performance.now() + TICK_MS;
    const ticker = setInterval(() => {
      const now = performance.now();
      lateness.push(Math.max(0, now - expected));
      expected = now + TICK_MS;
    }, TICK_MS);
    const writer = setInterval(() => {
      if (commit !== undefined) commits.push(commit());
      else worker!.postMessage("commit");
    }, COMMIT_EVERY_MS);
    await new Promise((resolve) => setTimeout(resolve, SECONDS * 1000));
    clearInterval(writer);
    clearInterval(ticker);
    await worker?.terminate();
    // A writer that ended (a full drive ends them) means the commits ran without the load asked for.
    const ended = writers.filter((child) => child.exitCode !== null || child.signalCode !== null).length;
    if (ended > 0) throw new Error(`${ended} of ${writers.length} load processes ended early: this run did not have the load it names`);
  } finally {
    for (const writer of writers) writer.kill("SIGKILL");
    NodeFs.rmSync(scratch, { recursive: true, force: true });
  }
  const results = {
    when: new Date().toISOString(),
    machine: `${NodeOs.cpus()[0]?.model ?? "unknown"}, ${NodeOs.cpus().length} cores, ${Math.round(NodeOs.totalmem() / 2 ** 30)} GB, ${NodeOs.platform()} ${NodeOs.release()}`,
    node: process.version,
    sqlite: (new NodeSqlite.DatabaseSync(":memory:").prepare("SELECT sqlite_version() AS version").get() as { readonly version: string }).version,
    seconds: SECONDS,
    ioLoad: IO_LOAD,
    ioKind: IO_LOAD === 0 ? "no load" : IO_KIND,
    driveFreeGb,
    commitsOn: onWorker ? "a worker thread" : "the main thread",
    commitMs: summary(commits),
    eventLoopLateMs: summary(lateness),
  };
  NodeFs.mkdirSync(NodePath.dirname(NodePath.resolve(out)), { recursive: true });
  NodeFs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  console.log(JSON.stringify(results));
  process.exit(0);
}

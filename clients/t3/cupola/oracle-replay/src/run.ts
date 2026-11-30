// Replays one driver scenario against a target host and returns the normalized records this
// client observed. The scenario is driven by the code that recorded it
// (tests/oracle/tools/scenario.ts, `driveScenario`): the same pairing, sealed sessions, signatures
// and barriers. What differs from a recording run is who writes the records: here, the client.
import * as FS from "node:fs";
import * as Path from "node:path";

import { Connection } from "../../../../../tests/oracle/tools/device.ts";
import { normalizeDir } from "../../../../../tests/oracle/tools/files.ts";
import { startHost, type Host, type HostOptions } from "../../../../../tests/oracle/tools/host.ts";
import { line } from "../../../../../tests/oracle/tools/normalize.ts";
import { driveScenario, type Scenario } from "../../../../../tests/oracle/tools/scenario.ts";
import { mutate } from "./mutate.ts";
import { Observations } from "./observations.ts";
import { installTaps } from "./taps.ts";

export interface Target {
  readonly name: "ts";
  /** The launcher the driver starts as the host (its `wonderd` option). */
  readonly binary: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface Replay {
  /** Canonical lines, as in a scenario file. */
  readonly lines: ReadonlyArray<string>;
  /** Why the scenario did not run to its end, if it did not. */
  readonly error: string | undefined;
  /** What ORACLE_REPLAY_MUTATE changed, if it was set and found an answer to change. */
  readonly mutated: string | undefined;
  readonly milliseconds: number;
}

const TEE = Path.resolve(import.meta.dirname, "../bin/helper-tee.py");
/** A scenario that has not finished by now is stuck: every wait inside it gives up within 60 s. */
const SCENARIO_SECONDS = 300;

/**
 * A scenario's computer helper, wrapped so its stdio is noted: the helper moves to
 * `<path>.real` and a tee takes its place. Returns the helper paths (relative to the host's root).
 */
function teeHelpers(options: Scenario["host"]): { options: Partial<HostOptions>; helpers: string[] } {
  const files = { ...options?.files };
  const helpers: string[] = [];
  for (const value of Object.values(options?.env ?? {})) {
    const relative = value.startsWith("{root}/") ? value.slice("{root}/".length) : undefined;
    if (relative === undefined || files[relative] === undefined) continue;
    files[`${relative}.real`] = files[relative];
    files[relative] = FS.readFileSync(TEE, "utf8");
    helpers.push(relative);
  }
  return { options: { ...options, files }, helpers };
}

/** Copies the host's daemon.log into `workDir` and returns its last lines as an error suffix. */
function hostLogTail(root: string, workDir: string): string {
  const log = Path.join(root, "daemon.log");
  if (!FS.existsSync(log)) return "; the host left no log";
  FS.copyFileSync(log, Path.join(workDir, "daemon.log"));
  const tail = FS.readFileSync(log, "utf8").trim().split("\n").slice(-8).join(" | ");
  return `; host log (${Path.join(workDir, "daemon.log")}) ends: ${tail.length > 1500 ? `…${tail.slice(-1500)}` : tail}`;
}

export async function replayScenario(
  entry: Scenario,
  target: Target,
  workDir: string,
  mutateGroup: string | undefined,
): Promise<Replay> {
  const began = Date.now();
  const observedDir = Path.join(workDir, "observed");
  FS.rmSync(workDir, { recursive: true, force: true });
  FS.mkdirSync(observedDir, { recursive: true });
  // The replay's barrier: one round trip on every open connection, so whatever the host had
  // written before it read the next call has arrived before that call is sent.
  const observations: Observations = new Observations(async () => {
    for (const connection of Connection.opened) {
      if (connection.closed) continue;
      await observations.silently(() => connection.call("host.name", undefined, { barrier: true }));
    }
  });
  const { options, helpers } = teeHelpers(entry.host);
  const taps = installTaps(observations);
  let host: Host | undefined;
  let error: string | undefined;
  let literals: Record<string, string> = {};
  try {
    host = await startHost({
      ...options,
      wonderd: target.binary,
      // The TypeScript host never serves the Rust host's Project and thread routes: T3 owns chats.
      chats: "t3",
      // A scratch folder the driver wants; this host writes nothing there and a replay never reads it.
      rawDir: Path.join(workDir, "host-recorder"),
      env: { ...options.env, ...target.env },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      driveScenario(entry, host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the scenario did not finish in ${SCENARIO_SECONDS} s`)), SCENARIO_SECONDS * 1000);
      }),
    ]).finally(() => clearTimeout(timer));
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    if (host !== undefined) {
      literals = host.literals;
      for (const connection of Connection.opened) {
        try {
          await connection.close();
        } catch (caught) {
          error ??= `a connection did not close: ${caught instanceof Error ? caught.message : String(caught)}`;
        }
      }
      for (const helper of helpers) {
        const log = Path.join(host.root, `${helper}.log`);
        if (!FS.existsSync(log)) continue;
        for (const text of FS.readFileSync(log, "utf8").split("\n")) {
          if (text === "") continue;
          const noted = JSON.parse(text) as { to: "helper" | "host"; line: string };
          observations.helper(noted.to, noted.line);
        }
      }
      // A scenario that stopped keeps its host's log (host.stop removes the host's root), and its last lines go
      // with the error: a land saw "Unable to connect" mid-scenario with nothing to say why the host went away.
      if (error !== undefined) error += hostLogTail(host.root, workDir);
      await host.stop();
    }
    taps.restore();
  }
  const mutated = mutateGroup === undefined ? undefined : mutate(observations.records, mutateGroup);
  FS.writeFileSync(Path.join(observedDir, "rec-client.jsonl"), observations.lines().join("\n") + "\n");
  FS.writeFileSync(Path.join(observedDir, "literals.json"), JSON.stringify(literals, null, 2));
  let lines: string[] = [];
  try {
    lines = normalizeDir(observedDir).map(line);
  } catch (caught) {
    error = `${error === undefined ? "" : `${error}; `}the observations could not be normalized: ${caught instanceof Error ? caught.message : String(caught)}`;
  }
  FS.writeFileSync(Path.join(workDir, "observed.jsonl"), lines.join("\n") + (lines.length > 0 ? "\n" : ""));
  return { lines, error, mutated, milliseconds: Date.now() - began };
}

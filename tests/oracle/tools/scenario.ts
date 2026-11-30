// What a driver scenario runs in: one fresh throwaway host, helpers to pair and connect, and a
// barrier that makes the order of pushed events deterministic.
import { Connection, pair, type Paired } from "./device.ts";
import { eventually, type Host, type HostOptions } from "./host.ts";

export interface Context {
  readonly host: Host;
  /** Pairs a device and opens its sealed connection, initialized. */
  device(about?: { label: string; model: string }): Promise<{ paired: Paired; sealed: Connection }>;
  /** Tracks a connection so `settle` waits for its subscriptions. */
  track(connection: Connection): Connection;
  /**
   * The barrier: returns once every subscribed connection has received every event the host has
   * journaled so far, so the next call is recorded after them.
   */
  settle(): Promise<void>;
}

/** A scenario only one operating system can replay, and why (FORMAT.md, "Platform scenarios"). */
export interface Platform {
  readonly os: NodeJS.Platform;
  readonly reason: string;
}

export interface Scenario {
  readonly group: string;
  readonly name: string;
  readonly host?: Partial<HostOptions>;
  /** Set when only this operating system can drive it; elsewhere it is not replayed. */
  readonly platform?: Platform;
  readonly run: (context: Context) => Promise<void>;
}

const scenarios: Scenario[] = [];
export const scenario = (
  group: string,
  name: string,
  run: Scenario["run"],
  host?: Scenario["host"],
  platform?: Platform,
): void => {
  scenarios.push({ group, name, run, ...(host === undefined ? {} : { host }), ...(platform === undefined ? {} : { platform }) });
};

/** Why this box cannot drive the scenario (another operating system), or nothing when it can. */
export const platformSkip = (entry: Scenario, os: NodeJS.Platform = process.platform): string | undefined =>
  entry.platform === undefined || entry.platform.os === os ? undefined : `${entry.platform.reason} (this box: ${os})`;
export const allScenarios = (): ReadonlyArray<Scenario> => scenarios;

/**
 * Drives one scenario against a started host: runs it, waits for the last pushed events and
 * closes every connection it opened. The caller stops the host. A replay
 * (clients/t3/cupola/oracle-replay) drives a scenario with this same code.
 */
export async function driveScenario(entry: Scenario, host: Host): Promise<void> {
  Connection.reset();
  const tracked: Array<{ connection: Connection; subscribed: () => boolean }> = [];
  const track = (connection: Connection) => {
    tracked.push({
      connection,
      subscribed: () => connection.subscriptions > 0,
    });
    return connection;
  };
  const context: Context = {
    host,
    device: async (about) => {
      const paired = await pair(host, about);
      const sealed = track(await Connection.sealed(host, paired));
      return { paired, sealed };
    },
    track,
    settle: async () => {
      const { sequence } = await host.checkpoint();
      for (const { connection, subscribed } of tracked) {
        if (connection.closed || !subscribed()) continue;
        await eventually(`events up to ${sequence}`, () => connection.closed || connection.deliveredSequence >= sequence);
      }
    },
  };
  await entry.run(context);
  await context.settle();
  for (const connection of Connection.opened) await connection.close();
}

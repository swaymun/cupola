import { describe, expect, test } from "bun:test";

import { lookElsewhere, loopbackAddress, type HostProofAnswer, type SavedPairing } from "./connection.ts";
import { readAnswer } from "./native.ts";

const PIN = "pinned-host-key";
const saved: SavedPairing = {
  address: "http://127.0.0.1:3790",
  pin: PIN,
  deviceId: "device",
  hostInstallationId: "installation",
  computer: "this computer",
  sessionToken: "session",
  csrfToken: "csrf",
};

/** A computer at the default port holding `key`: answers "proved" only for the pin of that key. */
const hostAtDefault = (key: string | undefined) => {
  const asked: Array<{ address: string; pin: string }> = [];
  const prove = async (address: string, pin: string): Promise<HostProofAnswer> => {
    asked.push({ address, pin });
    if (address !== loopbackAddress() || key === undefined) return "silent";
    return pin === key ? "proved" : "other";
  };
  return { asked, prove };
};

describe("a paired computer found at another port (security: the host key pin decides)", () => {
  test("the same key at the default port moves the pairing there, and only its address changes", async () => {
    const host = hostAtDefault(PIN);
    const found = await lookElsewhere(saved, host.prove);
    expect(found).toEqual({ found: "moved", saved: { ...saved, address: "http://127.0.0.1:3777" } });
    expect(host.asked).toEqual([{ address: "http://127.0.0.1:3777", pin: PIN }]);
  });

  test("a different key at the default port is never used: it is reported as a different computer", async () => {
    const host = hostAtDefault("another-host-key");
    const found = await lookElsewhere(saved, host.prove);
    expect(found).toEqual({ found: "differentComputer", address: "http://127.0.0.1:3777" });
    expect("saved" in found).toBe(false);
  });

  test("nothing answering, or a pairing already at the default port, changes nothing", async () => {
    expect(await lookElsewhere(saved, hostAtDefault(undefined).prove)).toEqual({ found: "nothing" });
    const atDefault = hostAtDefault(PIN);
    expect(await lookElsewhere({ ...saved, address: loopbackAddress() }, atDefault.prove)).toEqual({ found: "nothing" });
    expect(atDefault.asked).toEqual([]);
  });
});

describe("a paired computer whose --listen moved, found where Cupola on this computer says it listens (native.ts)", () => {
  /** A computer at `at` holding `key`. */
  const hostAt = (at: string, key: string) => {
    const asked: Array<string> = [];
    const prove = async (address: string, pin: string): Promise<HostProofAnswer> => {
      asked.push(address);
      if (address !== at) return "silent";
      return pin === key ? "proved" : "other";
    };
    return { asked, prove };
  };

  test("the address Cupola names is looked at before the default port, and the same key moves the pairing there", async () => {
    const pairedAtDefault = { ...saved, address: loopbackAddress() };
    const host = hostAt("http://127.0.0.1:3791", PIN);
    const found = await lookElsewhere(pairedAtDefault, host.prove, ["http://127.0.0.1:3791"]);
    expect(found).toEqual({ found: "moved", saved: { ...pairedAtDefault, address: "http://127.0.0.1:3791" } });
    expect(host.asked).toEqual(["http://127.0.0.1:3791"]);
  });

  test("a named address holding another key is never used, and the saved address is not dialed twice", async () => {
    const host = hostAt("http://127.0.0.1:3791", "another-host-key");
    const found = await lookElsewhere(saved, host.prove, [saved.address, "http://127.0.0.1:3791", "http://127.0.0.1:3791"]);
    expect(found).toEqual({ found: "differentComputer", address: "http://127.0.0.1:3791" });
    expect(host.asked).toEqual(["http://127.0.0.1:3791", loopbackAddress()]);
  });

  test("only loopback addresses of the answer's shape are dialed; anything else says nothing", () => {
    expect(
      readAnswer({
        t: "where",
        hosts: [
          { address: "http://127.0.0.1:3791", running: false },
          { address: "http://127.0.0.1:3790", running: true },
          { address: "http://192.168.1.20:3790", running: true },
          { address: "http://[::1]:3790", running: true },
          { address: "http://127.0.0.1:70000", running: true },
          { address: "http://127.0.0.1:3791/evil", running: true },
          { address: 3792, running: true },
        ],
      }),
    ).toEqual({ installation: "running", addresses: ["http://127.0.0.1:3791", "http://127.0.0.1:3790"] });
    expect(readAnswer({ t: "where", hosts: [] })).toEqual({ installation: "stopped", addresses: [] });
    expect(readAnswer({ error: "unknown request" })).toEqual({ installation: "unknown", addresses: [] });
    expect(readAnswer(null)).toEqual({ installation: "unknown", addresses: [] });
  });
});

import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { compare } from "../src/diff.ts";
import { decide, groupTable, type ScenarioResult } from "../src/gate.ts";
import type { ScenarioFile } from "../src/inventory.ts";
import { formatKnown, judge, loadKnown, parseKnown } from "../src/known.ts";
import { readRegistry } from "../src/registry.ts";

const GROUPS = ["pairing", "devices", "rescue"];
const record = (n: number, fields: Record<string, unknown>) =>
  JSON.stringify({ n, kind: "result", conn: "c1", group: "devices", method: "devices.list", ...fields });
const recorded = [record(1, { result: { label: "Phone" } }), record(2, { result: { count: 2 } })];
const scenario = (id: string, source: ScenarioFile["source"] = "driver"): ScenarioFile => {
  const [group = "", name = ""] = id.split("/");
  return { id, group, name, file: `${id}.jsonl`, source };
};
const replayed = (id: string, observed: string[], note?: string): ScenarioResult => ({
  scenario: scenario(id),
  comparison: compare(recorded, observed),
  note,
});
const gate = (results: ScenarioResult[], ported: string[], known = new Map<string, { reason: string; diff: string }>()) =>
  decide({ groups: GROUPS, results, ported: new Set(ported), known });

describe("the gate", () => {
  it("passes with nothing ported, whatever the unported groups answer", () => {
    const verdict = gate([replayed("devices/list", []), replayed("pairing/offer", recorded)], []);
    expect(verdict.failures).toEqual([]);
    expect(verdict.groups.map((row) => row.result)).toEqual(["unported", "unported", "unported"]);
    expect(groupTable(verdict.groups)).toContain("unported (0%)");
  });

  it("fails a ported group below 100% and names the scenario", () => {
    const changed = [recorded[0]!, record(2, { result: { count: 3 } })];
    const verdict = gate([replayed("devices/list", changed)], ["devices"]);
    expect(verdict.failures).toEqual(["devices/list: the replay differs from the recording"]);
    expect(verdict.scenarios[0]).toMatchObject({ status: "FAIL", percent: 50, matched: 1, expected: 2 });
    expect(verdict.scenarios[0]!.diff).toBe('@@ record 2 differs: result c1 devices.list [devices]\n-  result.count: 2\n+  result.count: 3');
  });

  it("fails a ported scenario that stopped early even when what it saw matches", () => {
    const verdict = gate([replayed("devices/list", recorded, "the scenario did not finish in 300 s")], ["devices"]);
    expect(verdict.failures).toEqual(["devices/list: the scenario did not finish in 300 s"]);
  });

  it("accepts a known difference only while the replay differs in exactly that way", () => {
    const changed = [recorded[0]!, record(2, { result: { count: 3 } })];
    const diff = compare(recorded, changed).text;
    const known = new Map([["devices/list", { reason: "counts the host itself", diff }]]);
    expect(gate([replayed("devices/list", changed)], ["devices"], known).failures).toEqual([]);
    const accepted = gate([replayed("devices/list", changed)], ["devices"], known);
    expect(accepted.scenarios[0]!.status).toBe("known");
    expect(accepted.groups[1]).toMatchObject({ result: "pass", percent: 50, known: 1 });
    // A replay that stopped early is not what the entry describes, even if the text matches.
    expect(gate([replayed("devices/list", changed, "the host exited")], ["devices"], known).failures).toEqual([
      "devices/list: the host exited; a known difference covers only a replay that ran to its end",
    ]);
    // The difference is gone: the entry is stale, in a ported group and in an unported one.
    for (const ported of [["devices"], []]) {
      expect(gate([replayed("devices/list", recorded)], ported, known).failures).toEqual([
        "devices/list: its known difference no longer occurs: delete the stale .diff file",
      ]);
    }
    // A different difference is not covered by the entry.
    const other = [recorded[0]!, record(2, { result: { count: 4 } })];
    expect(gate([replayed("devices/list", other)], ["devices"], known).failures).toEqual([
      "devices/list: the replay differs, and not in the way its known difference says",
    ]);
    expect(gate([], [], known).failures).toEqual(["known difference devices/list.diff names no recorded scenario: delete it"]);
  });

  it("fails a ported group that has no scenario a client can replay", () => {
    const fromRustTest: ScenarioResult = { scenario: scenario("rescue/cargo-rescue-x", "rust-test"), comparison: undefined, note: "rust" };
    const verdict = gate([fromRustTest], ["rescue"]);
    expect(verdict.failures).toHaveLength(1);
    expect(verdict.failures[0]).toContain("rescue is declared ported but none of its 1 scenario(s) can be replayed");
  });

  it("names a ported group whose scenarios only another operating system drives, without failing or passing it", () => {
    const elsewhere = (id: string): ScenarioResult => ({
      scenario: scenario(id),
      comparison: undefined,
      note: "macOS only: simctl (this box: linux)",
      otherPlatform: true,
    });
    const verdict = gate([elsewhere("devices/list"), elsewhere("devices/rename")], ["devices"]);
    expect(verdict.failures).toEqual([]);
    expect(verdict.groups[1]).toMatchObject({ group: "devices", result: "other platform", replayed: 0, notReplayed: 2 });
    expect(verdict.scenarios[0]).toMatchObject({ status: "not replayed", why: "macOS only: simctl (this box: linux)" });
    // One scenario this box can drive is judged as usual; the others do not excuse it.
    const mixed = gate([elsewhere("devices/list"), replayed("devices/rename", [])], ["devices"]);
    expect(mixed.groups[1]!.result).toBe("FAIL");
    expect(mixed.failures).toEqual(["devices/rename: the replay differs from the recording"]);
  });
});

describe("known difference files", () => {
  it("need a Reason line and a diff", () => {
    expect(parseKnown("Reason: the port sorts devices\n@@ record 2 differs\n-  a\n+  b\n", "x.diff")).toEqual({
      reason: "the port sorts devices",
      diff: "@@ record 2 differs\n-  a\n+  b",
    });
    expect(() => parseKnown("@@ record 2 differs\n", "x.diff")).toThrow('x.diff: the first line must be "Reason: <why this difference is accepted>"');
    expect(() => parseKnown("Reason: \n@@ record\n", "x.diff")).toThrow("the first line must be");
    expect(() => parseKnown("Reason: nothing left\n\n", "x.diff")).toThrow("there is no diff after the Reason line");
    expect(judge("", undefined)).toEqual({ status: "same" });
  });

  it("are read from <group>/<scenario>.diff and round-trip what the replay writes", () => {
    const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "oracle-known-"));
    try {
      FS.mkdirSync(Path.join(root, "devices"));
      FS.writeFileSync(Path.join(root, "devices", "list.diff"), formatKnown("sorted", "@@ record 1 differs\n-  a\n+  b"));
      expect(loadKnown(root)).toEqual(new Map([["devices/list", { reason: "sorted", diff: "@@ record 1 differs\n-  a\n+  b" }]]));
      FS.writeFileSync(Path.join(root, "devices", "notes.txt"), "x");
      expect(() => loadKnown(root)).toThrow("only <scenario>.diff files belong here");
    } finally {
      FS.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the ported registry", () => {
  it("is built from each module's own module.json and refuses a wrong one", () => {
    const root = FS.mkdtempSync(Path.join(OS.tmpdir(), "oracle-registry-"));
    const module = (name: string, content: string) => {
      FS.mkdirSync(Path.join(root, name), { recursive: true });
      FS.writeFileSync(Path.join(root, name, "module.json"), content);
    };
    try {
      FS.mkdirSync(Path.join(root, "server"));
      module("pairing", '{"group":"pairing","ported":true}');
      module("devices", '{"name":"devices"}');
      module("rescue", '{"ported":true}');
      module("shared", '{"name":"shared"}');
      // A module of its own that ports no Rust group names itself and claims nothing.
      module("t3-socket", '{"group":"t3-socket","ported":false}');
      const registry = readRegistry(root, GROUPS);
      expect([...registry.ported]).toEqual([
        ["pairing", "cupola/modules/pairing"],
        ["rescue", "cupola/modules/rescue"],
      ]);
      expect([...registry.declared.keys()]).toEqual(["devices"]);
      expect(registry.problems).toEqual([]);
      module("misc", '{"group":"pairing","ported":true}');
      module("rescue", '{"group":"rescue","ported":"yes"}');
      module("lan", '{"group":"local-network","ported":true}');
      module("extras", '{"ported":true}');
      module("t3-socket", '{"group":"t3-socket","ported":true}');
      module("typo", '{"group":"pairings","ported":false}');
      module("broken", "{");
      const problems = readRegistry(root, GROUPS).problems.join("\n");
      expect(problems).toContain("cupola/modules/misc/module.json: the module folder must be named after its group: cupola/modules/pairing/");
      expect(problems).toContain('cupola/modules/rescue/module.json: "ported" must be true or false');
      expect(problems).toContain('cupola/modules/lan/module.json: "group" must be one of the canonical group ids');
      expect(problems).toContain('cupola/modules/extras/module.json: "group" must be one of the canonical group ids');
      expect(problems).toContain('cupola/modules/t3-socket/module.json: "group" must be one of the canonical group ids');
      expect(problems).toContain('cupola/modules/typo/module.json: "group" must be one of the canonical group ids');
      expect(problems).toContain("cupola/modules/broken/module.json: not JSON");
    } finally {
      FS.rmSync(root, { recursive: true, force: true });
    }
  });
});

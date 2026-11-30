import { describe, expect, it } from "vite-plus/test";

import { compare, percent } from "../src/diff.ts";
import { flipFirstLeaf, mutate } from "../src/mutate.ts";
import type { RawRecord } from "../src/observations.ts";

const line = (n: number, fields: Record<string, unknown>) => JSON.stringify({ n, ...fields });
const call = (n: number, method: string) => line(n, { kind: "call", conn: "c1", group: "devices", method, params: null });
const result = (n: number, method: string, value: unknown) =>
  line(n, { kind: "result", conn: "c1", group: "devices", method, result: value });

describe("compare", () => {
  it("says nothing when the replay is the recording", () => {
    const lines = [call(1, "devices.list"), result(2, "devices.list", [])];
    expect(compare(lines, lines)).toMatchObject({ matched: 2, expected: 2, observed: 2, text: "" });
  });

  it("shows a missing and an extra record without blaming every later record", () => {
    const recorded = [call(1, "a"), result(2, "a", 1), call(3, "b"), result(4, "b", 2)];
    const replayed = [call(1, "a"), call(2, "b"), result(3, "b", 2), line(4, { kind: "notify", conn: "c1", group: "events", method: "event", params: {} })];
    const comparison = compare(recorded, replayed);
    expect(comparison.matched).toBe(3);
    expect(comparison.text.split("\n")).toEqual([
      "@@ record 2 is missing from the replay: result c1 a [devices]",
      '-  {"kind":"result","conn":"c1","group":"devices","method":"a","result":1}',
      "@@ the replay has a record the recording lacks, before record 5: notify c1 event [events]",
      '+  {"kind":"notify","conn":"c1","group":"events","method":"event","params":{}}',
    ]);
    expect(comparison.byGroup.get("devices")).toEqual({ matched: 3, expected: 4 });
  });

  it("names the fields of a changed record, added and removed ones included", () => {
    const recorded = [result(1, "devices.list", { devices: [{ label: "Phone", revoked: false }], total: 1 })];
    const replayed = [result(1, "devices.list", { devices: [{ label: "Phone", revoked: true, extra: null }] })];
    expect(compare(recorded, replayed).text.split("\n")).toEqual([
      "@@ record 1 differs: result c1 devices.list [devices]",
      "+  result.devices[0].extra: null",
      "-  result.devices[0].revoked: false",
      "+  result.devices[0].revoked: true",
      "-  result.total: 1",
    ]);
  });

  it("is 100% only when nothing differs", () => {
    expect(percent(79, 79, 79)).toBe(100);
    expect(percent(199, 200, 200)).toBe(99);
    expect(percent(200, 200, 201)).toBe(99);
    expect(percent(0, 30, 0)).toBe(0);
  });
});

describe("the planted bug", () => {
  it("changes a boolean before a string before a number, in place", () => {
    const value = { count: 1, name: "Host", nested: { on: true } };
    expect(flipFirstLeaf(value, "result")).toBe("result.nested.on");
    expect(value.nested.on).toBe(false);
    const text = { count: 1, name: "Host" };
    expect(flipFirstLeaf(text, "result")).toBe("result.name");
    expect(text).toEqual({ count: 1, name: "Host-mutated" });
  });

  it("changes the first answer of the named group and leaves barriers alone", () => {
    const records: RawRecord[] = [
      { seq: 1, kind: "rpc.result", connection: 1, id: "barrier-1", method: "host.name", result: { name: "Host" } },
      { seq: 2, kind: "rpc.result", connection: 1, id: 1, method: "devices.list", result: [{ label: "Phone" }] },
      { seq: 3, kind: "rpc.result", connection: 1, id: 2, method: "host.name", result: { name: "Host" } },
    ];
    expect(mutate(records, "host-status")).toBe("rpc.result seq 3 (host.name): result.name");
    expect(records[0]!.result).toEqual({ name: "Host" });
    expect(records[2]!.result).toEqual({ name: "Host-mutated" });
    expect(mutate(records, "voice")).toBeUndefined();
  });
});

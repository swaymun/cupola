// A provider runtime for tests: the wire a Cupola bridge or `codex app-server --stdio` speaks,
// serving histories from a JSON file. One JSON object per line; `initialize`, `initialized`, then
// `thread/turns/list` (newest first) and `thread/items/list` (ascending), paged with cursors.
//
//   node runtime.mjs --family codex|claude --data <threads.json> [--calls <log file>]
//
// threads.json: { "<thread id>": { "turns": [...], "items": [...], "fail"?: true } }.
// A thread marked `fail` answers `thread/items/list` with an error, like a missing session file;
// `oversized` ignores the page limit; `repeat` hands the same cursor back for ever.
import * as NodeFs from "node:fs";
import * as NodeReadline from "node:readline";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const family = option("--family");
const threads = JSON.parse(NodeFs.readFileSync(option("--data"), "utf8"));
const calls = option("--calls");

let ready = false;
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

function page(rows, params, prefix) {
  const limit = Math.max(1, Math.min(200, params.limit ?? 50));
  let offset = 0;
  if (typeof params.cursor === "string") {
    const [owner, value] = params.cursor.split(":");
    if (owner !== prefix) return { error: { code: -32600, message: "History changed" } };
    offset = Number(value);
  }
  const data = rows.slice(offset, offset + limit);
  const next = offset + limit < rows.length ? `${prefix}:${offset + limit}` : null;
  return { result: { data, nextCursor: next } };
}

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (calls !== undefined) {
    NodeFs.appendFileSync(calls, `${frame.method} ${frame.params?.threadId ?? ""}\n`);
  }
  if (frame.method === "initialized") {
    ready = true;
    return;
  }
  if (frame.id === undefined) return;
  if (frame.method === "initialize") {
    send({
      id: frame.id,
      result: {
        userAgent: "Cupola migration test runtime",
        capabilities: { experimentalApi: true },
        ...(family === "codex" ? {} : { wonderBridge: { protocolVersion: 1, family } }),
      },
    });
    return;
  }
  if (!ready) {
    send({ id: frame.id, error: { code: -32002, message: "Not initialized" } });
    return;
  }
  const thread = threads[frame.params?.threadId];
  if (thread === undefined) {
    send({ id: frame.id, error: { code: -32600, message: "Unknown thread" } });
    return;
  }
  const key = Buffer.from(frame.params.threadId).toString("hex").slice(0, 12);
  if (frame.method === "thread/turns/list") {
    const turns = thread.turns.map((turn) => ({ ...turn, items: [], itemsView: "notLoaded" }));
    send({ id: frame.id, ...page(turns, frame.params, `turns-${key}`) });
  } else if (frame.method === "thread/items/list") {
    if (thread.fail === true) {
      send({ id: frame.id, error: { code: -32603, message: "The session file is missing" } });
    } else if (frame.params.sortDirection !== "asc") {
      send({ id: frame.id, error: { code: -32600, message: "Only ascending pages" } });
    } else if (thread.oversized === true) {
      send({ id: frame.id, result: { data: thread.items, nextCursor: null } });
    } else if (thread.repeat === true) {
      send({ id: frame.id, result: { data: thread.items.slice(0, 1), nextCursor: "again" } });
    } else {
      send({ id: frame.id, ...page(thread.items, frame.params, `items-${key}`) });
    }
  } else {
    send({ id: frame.id, error: { code: -32601, message: "Unsupported operation" } });
  }
});

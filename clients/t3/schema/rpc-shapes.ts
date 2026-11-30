// Prints the JSON Schema of what the phone sends and reads for every request tag its allow-list has
// (tests/fixtures/t3-socket/allow-list.json, `kinds.phone`), in the document shape wire-diff.py compares:
//
//   node clients/t3/schema/rpc-shapes.ts > /tmp/new.rpc.json     (at the new upstream)
//   python3 -I clients/t3/schema/wire-diff.py /tmp/old.rpc.json /tmp/new.rpc.json
//
// t3-contracts.schema.json covers the chat protocol's roots (lib/roots.ts); this covers the rest of the
// phone's requests (files, diffs, git, pull requests, automations, settings, provider sign-in), whose Swift
// is written by hand. For the old side, run the same file in a checkout of the earlier commit
// (`git worktree add`, then `pnpm install --frozen-lockfile` in its clients/t3).
import * as FS from "node:fs";
import * as Path from "node:path";

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { Contracts, REPO_DIR, UPSTREAM } from "./lib/contracts.ts";
import { jsonSchemaDocument } from "./lib/jsonSchema.ts";

// Effect as the contracts package resolves it (schema/ is not a workspace member).
const fromContracts = createRequire(Path.join(UPSTREAM, "packages/contracts/package.json"));
const RpcSchema = await import(pathToFileURL(fromContracts.resolve("effect/rpc/RpcSchema")).href);
/** A stream request's success is a stream of items with its own error: report the item and that error. */
const streamOf = (schema: unknown): { readonly success: unknown; readonly error: unknown } | undefined => {
  const parts = RpcSchema.getStreamSchemas(schema);
  return parts._tag === "Some" ? parts.value : undefined;
};

const allowList = JSON.parse(
  FS.readFileSync(Path.join(REPO_DIR, "tests/fixtures/t3-socket/allow-list.json"), "utf8"),
) as { kinds: { phone: { groups: Record<string, ReadonlyArray<string>> } } };
const tags = Object.values(allowList.kinds.phone.groups).flat().toSorted();

const roots: Record<string, unknown> = {};
const missing: Array<string> = [];
const jsonSchema = (schema: unknown): unknown => {
  try {
    const document = jsonSchemaDocument(schema);
    return { ...(document.schema as object), $defs: document.definitions };
  } catch (cause) {
    return { unrepresentable: String(cause).slice(0, 120) };
  }
};
for (const tag of tags) {
  const rpc = (Contracts.WsRpcGroup.requests as ReadonlyMap<string, any>).get(tag);
  if (rpc === undefined) {
    missing.push(tag);
    continue;
  }
  roots[`${tag} payload`] = { direction: "send", schema: jsonSchema(rpc.payloadSchema) };
  const stream = streamOf(rpc.successSchema);
  if (stream === undefined) {
    roots[`${tag} success`] = { direction: "read", schema: jsonSchema(rpc.successSchema) };
  } else {
    roots[`${tag} stream item`] = { direction: "read", schema: jsonSchema(stream.success) };
    roots[`${tag} stream error`] = { direction: "read", schema: jsonSchema(stream.error) };
  }
  roots[`${tag} error`] = { direction: "read", schema: jsonSchema(rpc.errorSchema) };
}
if (missing.length > 0) {
  console.error(`T3's contracts have no request for: ${missing.join(", ")}`);
  process.exitCode = 1;
}
process.stdout.write(`${JSON.stringify({ roots, $defs: {} }, null, 1)}\n`);

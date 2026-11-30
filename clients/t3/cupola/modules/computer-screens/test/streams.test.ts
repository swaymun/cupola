/**
 * crates/wonderd/src/thread_tools/stream.rs `mod tests`: the one test of the phone's remote-screen
 * routes (`computer_sessions::remote_*`), under its Rust name. The other tests of that module test
 * the agent's `wonder_stream_screen` tool and its SSH transports, which are not this group's.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { contractErrors } from "../../computer-sessions/test/httpContract.ts";
import { device, reply } from "../../computer-sessions/test/support.ts";
import * as Screens from "../src/screens.ts";
import { makeScreens } from "../src/state.ts";
import * as Streams from "../src/streams.ts";

/** An 8×4 black JPEG at quality 70, the picture `encode_rgb(image::RgbImage::new(8, 4))` makes in the Rust test. */
const PICTURE = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/wAALCAAEAAgBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AGX//2Q==",
  "base64",
);

/**
 * `contract(definition, value)` of the Rust test: the value against its definition in
 * packages/protocol/schemas/wonder-http-v1.json. `contentEncoding` and `contentMediaType` are
 * annotations in JSON Schema 2020-12, which the Rust test's validator does not assert either; the
 * test below checks what they describe (the base64 is the published JPEG) itself.
 */
function contract(definition: string, value: unknown): void {
  const annotations = [
    `${definition}.imageBase64: the keyword contentEncoding is not read here`,
    `${definition}.imageBase64: the keyword contentMediaType is not read here`,
  ];
  assert.deepStrictEqual(
    contractErrors(definition, value).filter((error) => !annotations.includes(error)),
    [],
    definition,
  );
}

/** stream.rs tests `open(project, conversation, host)` */
const open = (projectId: string, conversationId: string, host: string): Streams.Open => ({
  projectId,
  conversationId,
  agent: "Codex · test",
  host,
  intent: "its screen",
  timeout: Duration.seconds(60),
});

describe("thread_tools::stream tests", () => {
  it("the_phones_routes_need_a_paired_device_and_serve_conditional_frames", { timeout: 30_000 }, async () => {
    const screens = makeScreens();
    const run = <A>(effect: Effect.Effect<A>): Promise<A> => Effect.runPromise(effect);
    try {
      const streams = screens.streams;
      const id = Result.getOrThrow(await run(streams.open(open("project", "conversation", "lab"))));
      const none = { after: undefined };
      // No paired device: nothing is listed, allowed, stopped or served.
      assert.strictEqual((await run(Screens.remoteStreams(screens, undefined))).status, 401);
      assert.strictEqual((await run(Screens.allowRemoteStream(screens, undefined, id))).status, 401);
      assert.strictEqual((await run(Screens.declineRemoteStream(screens, undefined, id))).status, 401);
      assert.strictEqual((await run(Screens.stopRemoteStream(screens, undefined, id))).status, 401);
      assert.strictEqual((await run(Screens.remoteStreamFrame(screens, undefined, id, none))).status, 401);
      assert.strictEqual(
        (await run(streams.view(id)))?.kind,
        "awaiting_approval",
        "an unauthenticated call changed nothing",
      );
      // A paired device can. With no picture yet the frame is 404.
      const paired = device("d");
      assert.strictEqual((await run(Screens.remoteStreamFrame(screens, paired, id, none))).status, 404);
      const allowed = reply(await run(Screens.allowRemoteStream(screens, paired, id)));
      assert.strictEqual(allowed.status, 200);
      await run(streams.publish(id, { jpeg: PICTURE, width: 8, height: 4 }));
      contract("computerRemoteScreenAnswer", allowed.json);
      const listed = reply(await run(Screens.remoteStreams(screens, paired))).json as { streams: unknown[] };
      for (const stream of listed.streams) contract("computerRemoteScreen", stream);
      assert.strictEqual(listed.streams.length, 1);
      const first = reply(await run(Screens.remoteStreamFrame(screens, paired, id, none))).json as Record<
        string,
        unknown
      >;
      contract("computerRemoteScreenFrame", first);
      assert.deepStrictEqual([first["mimeType"], first["width"], first["height"]], ["image/jpeg", 8, 4]);
      assert.strictEqual(first["sequence"], 1);
      assert.strictEqual((first["sha256"] as string).length, 64);
      assert.isTrue(Buffer.from(first["imageBase64"] as string, "base64").equals(PICTURE));
      // The viewer already has it: only the number comes back.
      const same = reply(await run(Screens.remoteStreamFrame(screens, paired, id, { after: 1n }))).json as Record<
        string,
        unknown
      >;
      assert.strictEqual(same["imageBase64"], null);
      contract("computerRemoteScreenFrame", same);
      assert.strictEqual((await run(Screens.stopRemoteStream(screens, paired, id))).status, 200);
      assert.strictEqual((await run(Screens.stopRemoteStream(screens, paired, "nope"))).status, 404);
      // Once stopped, the frame is still there for the phone's last look until the entry is forgotten.
      assert.strictEqual((await run(streams.view(id)))?.kind, "stopped");
    } finally {
      await Effect.runPromise(screens.shutdown);
    }
  });
});


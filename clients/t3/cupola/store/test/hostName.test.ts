/**
 * crates/wonder-store/src/host_name.rs `mod tests`. Each test carries its Rust name.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { HOST_NAME_MAX_CHARS, HostNameStore } from "../src/HostName.ts";
import { layerMemory } from "../src/testing.ts";

describe("host name (crates/wonder-store/src/host_name.rs)", () => {
  // Contract: no name until one is chosen; a chosen name replaces the last
  // and clearing it goes back to none. An empty name is refused by the table.
  it.effect("chosen_name_persists_and_clears", () =>
    Effect.gen(function* () {
      const store = yield* HostNameStore;
      assert.deepStrictEqual(yield* store.hostName, Option.none());
      yield* store.setHostName(Option.some("Studio"), "t1");
      yield* store.setHostName(Option.some("Work Mac"), "t2");
      assert.deepStrictEqual(yield* store.hostName, Option.some("Work Mac"));
      const refused = yield* Effect.exit(store.setHostName(Option.some("  "), "t3"));
      assert.strictEqual(refused._tag, "Failure");
      yield* store.setHostName(Option.none(), "t4");
      assert.deepStrictEqual(yield* store.hostName, Option.none());
    }).pipe(Effect.provide(layerMemory)),
  );

  // Not a Rust test: the table counts the limit in characters, after trimming, and a refused
  // name leaves the last one.
  it.effect("name_limit_counts_characters", () =>
    Effect.gen(function* () {
      const store = yield* HostNameStore;
      assert.strictEqual(HOST_NAME_MAX_CHARS, 60);
      const longest = "é".repeat(HOST_NAME_MAX_CHARS);
      yield* store.setHostName(Option.some(longest), "t1");
      const refused = yield* Effect.flip(store.setHostName(Option.some(`${longest}x`), "t2"));
      assert.strictEqual(refused._tag, "StoreSqlError");
      assert.deepStrictEqual(yield* store.hostName, Option.some(longest));
      // Two astral characters are two characters, not four UTF-16 units.
      yield* store.setHostName(Option.some(`${"é".repeat(58)}😀😀`), "t3");
      // Surrounding spaces do not count toward the limit, and are stored as given.
      yield* store.setHostName(Option.some(` ${longest} `), "t4");
      assert.deepStrictEqual(yield* store.hostName, Option.some(` ${longest} `));
    }).pipe(Effect.provide(layerMemory)),
  );
});

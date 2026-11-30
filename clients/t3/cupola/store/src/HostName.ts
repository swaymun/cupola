/**
 * The computer's name in Cupola (`cupola_host_name`). One owner: the host stores it and the
 * desktop app and the phone both read and change it here.
 *
 * Ported from crates/wonder-store/src/host_name.rs, one Rust function to one member.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { StoreError } from "./Errors.ts";
import * as Sql from "./Sql.ts";

/** The longest name, in characters (the table checks it too). */
export const HOST_NAME_MAX_CHARS = 60;

export class HostNameStore extends Context.Service<
  HostNameStore,
  {
    /** The name the owner chose, if any. */
    readonly hostName: Effect.Effect<Option.Option<string>, StoreError>;
    /** Saves a chosen name, or with `None` goes back to the computer's own. */
    readonly setHostName: (
      name: Option.Option<string>,
      now: string,
    ) => Effect.Effect<void, StoreError>;
  }
>()("@cupola/store/HostName/HostNameStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return HostNameStore.of({
    // crates/wonder-store/src/host_name.rs host_name
    hostName: Sql.scalarOptional(
      "hostName",
      Schema.String,
      sql`SELECT name AS value FROM cupola_host_name WHERE id=1`,
    ),

    // crates/wonder-store/src/host_name.rs set_host_name
    setHostName: Effect.fn("HostNameStore.setHostName")((name, now) =>
      Option.match(name, {
        onSome: (chosen) =>
          Sql.execute(
            "setHostName",
            sql`INSERT INTO cupola_host_name(id,name,updated_at) VALUES(1,${chosen},${now}) ON CONFLICT(id) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at`,
          ),
        onNone: () => Sql.execute("setHostName", sql`DELETE FROM cupola_host_name WHERE id=1`),
      })),
  });
});

export const layer = Layer.effect(HostNameStore, make);

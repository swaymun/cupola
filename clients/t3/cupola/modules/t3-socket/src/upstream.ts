/**
 * The host's side of one T3 connection: what `t3.open` dials and `t3.send` writes to. The live
 * Layer (`dialer.ts`) dials T3's own `/ws` in this process's T3 server with the device's T3
 * session; tests pass a scripted one.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { Table } from "./allowList.ts";

/** What arrives from T3, in T3's order. `Closed` is the last. */
export type Incoming =
  | { readonly _tag: "Frame"; readonly text: string }
  | { readonly _tag: "Closed"; readonly code: number; readonly reason: string };

export interface Upstream {
  /** Writes one frame to T3's socket. False when the socket has ended. */
  readonly send: (text: string) => Effect.Effect<boolean>;
  /**
   * The next frame from T3. Nothing more is read from T3's socket than is taken here, so a device
   * that reads slowly makes T3 wait.
   */
  readonly take: Effect.Effect<Incoming>;
}

/** T3 did not accept the connection: it is starting, restarting or not running. */
export class T3Unavailable extends Schema.TaggedError<T3Unavailable>()("T3Unavailable", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `T3's server did not accept the connection: ${this.reason}`;
  }
}

export interface DeviceIdentity {
  readonly deviceId: string;
  readonly label: string;
  readonly table: Table;
}

export class T3Upstream extends Context.Service<
  T3Upstream,
  {
    /**
     * Opens T3's socket for the device. It is closed (code 1000) with the scope. Fails when T3
     * refuses or is not there; the caller bounds the wait.
     */
    readonly dial: (device: DeviceIdentity) => Effect.Effect<Upstream, T3Unavailable, Scope.Scope>;
    /** Ends the device's T3 session: a revoked device keeps nothing in T3. */
    readonly revoke: (deviceId: string) => Effect.Effect<void>;
  }
>()("@cupola/module-t3-socket/upstream/T3Upstream") {}

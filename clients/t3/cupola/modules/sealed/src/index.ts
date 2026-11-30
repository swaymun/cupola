/**
 * Cupola's `sealed` module: the `wonder-sealed-v1` channel: X25519 hello/welcome, HKDF key
 * schedule, ChaCha20-Poly1305 frames, renewal.
 *
 * The channel is `channel.ts`. Its socket, `GET /api/v1/rpc/sealed`, runs the same connection
 * loop as `/api/v1/rpc`, so the `rpc-core` module adds the route (crates/wonderd/src/rpc/server.rs
 * `sealed_socket`, `open_sealed`, `renew_sealed`); this module has no service of its own.
 */
import * as Layer from "effect/Layer";

export * as Channel from "./channel.ts";

export const layer: Layer.Layer<never> = Layer.empty;

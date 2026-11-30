/**
 * Cupola's `secrets-store` module: where the host keeps credentials. The login Keychain on macOS
 * (one item per data home), an owner-only 0600 file on Linux, Windows Credential Manager on
 * Windows (`items.ts`), and the data home those items are named after (`dataHome.ts`).
 *
 * It serves no route of its own: `voice` keeps the OpenAI key here, and the unit that ports the
 * T3 Code connection keeps its grant (`grantStore`).
 */
import * as Layer from "effect/Layer";

export * from "./dataHome.ts";
export * from "./items.ts";

export const layer: Layer.Layer<never> = Layer.empty;

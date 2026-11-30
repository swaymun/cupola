/**
 * The body of `POST /api/v1/relay/enable`: the grant and label, with the fields of the signed
 * action beside them (crates/wonderd/src/lib.rs RelayEnableRequest).
 */
import { Decode } from "@cupola/module-rpc-core";
import * as Schema from "effect/Schema";

import { type SignedActionFields, signedActionFields } from "./signedAction.ts";

export interface RelayEnableRequest extends SignedActionFields {
  readonly grant: string;
  readonly label: string;
}

export const RelayEnableRequest: Decode.De<RelayEnableRequest> = Schema.Struct({
  grant: Schema.String,
  label: Schema.String,
  ...signedActionFields,
});

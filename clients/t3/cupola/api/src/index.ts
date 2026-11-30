/**
 * Cupola's wire API with no host state: the pairing protocol and its transcripts, ported from
 * crates/wonder-api. The bottom of the package graph: `@cupola/api` <- `sealed` <- `rpc-core` <- the
 * other modules. It depends on no other Cupola package.
 */
export * as PairingProtocol from "./protocol.ts";
export * as Transcript from "./transcript.ts";

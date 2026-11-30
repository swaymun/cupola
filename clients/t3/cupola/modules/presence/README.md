# presence

A device's signed presence report (`POST /api/v1/push/presence`), so a computer stops pushing to
a phone that is looking at the chat. Ported from `crates/wonderd/src/push.rs` (`Presence`,
`presence`); the table is `@cupola/store` `Push.pushPresence`.

The signature check is the relay module's (`@cupola/module-relay/signedAction`, the host's one
`verify_signed_action`); a body with the signed fields beside its own is read with rpc-core's
`Decode.flattened`.

## Known Rust quirks, kept

- The owner at the computer gets axum's 500 "Missing request extension … AuthenticatedDevice".
- The state and the conversation id are checked before the signature: an unknown state is 400 even
  when unsigned.
- `conversationId` is limited to 256 bytes (not characters) and may not hold a control character.

## Tests

`test/presence.test.ts`: `presence_requires_a_device_signature_and_rejects_replay_and_tampering`
under its Rust name, with a phone paired through the pairing routes where Rust restored a device
by hand; two more that are not Rust tests and say so.

    pnpm --filter ./cupola/modules/presence run test     # from clients/t3, with the pinned toolchain

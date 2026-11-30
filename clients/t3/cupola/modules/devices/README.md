# devices

Owns the paired-device list: list, rename, revoke (owner or the device itself, signed), forget.
See [PORTING.md](../../../PORTING.md). Verify with `bash clients/t3/check.sh` and
`clients/t3/cupola/oracle-replay/oracle-replay --target ts --only devices`.

| Route | RPC | Rust (`crates/wonderd/src/lib.rs`) |
| --- | --- | --- |
| `GET /api/v1/devices` | `devices.list` | `list_devices`, `DeviceSummary`, `device_kind` |
| `PATCH /api/v1/devices/{deviceId}` | `devices.rename` | `rename_device`, `RenameDeviceRequest`, `valid_device_label` |
| `POST /api/v1/devices/{deviceId}/revoke` | `devices.revoke` | `revoke_device` |
| `POST /api/v1/devices/{deviceId}/forget` | `devices.forget` | `forget_device` |

Cupola-only, for a paired device (Cupola for Chrome's Settings → Connections → Phones and browsers):

| Route | What the owner at the computer runs |
| --- | --- |
| `POST /api/v1/devices/pairing/offers` | `cupola pair` (the main route's link, or same Wi-Fi while it has none; `network` says which) |
| `POST /api/v1/devices/pairing/offers/{offerId}/cancel` | `cupola pair --cancel` |
| `GET /api/v1/devices/pairing/pending` | the waiting phones `cupola pair` lists |
| `POST /api/v1/devices/pairing/pending/{deviceId}/confirm` | `cupola pair --approve ID --code CODE` (signed `pairing.confirm` over `[code]`) |
| `POST /api/v1/devices/pairing/pending/{deviceId}/reject` | `cupola pair --deny ID` |
| `POST /api/v1/devices/pairing/allow` | `cupola allow CODE` (signed `pairing.allow` over `[code]`) |
| `POST /api/v1/devices/{deviceId}/remove` | the owner's revoke of any device (signed `device.remove` over `[]`) |

Each checks the paired device (and its signature where named), then sends the request to the pairing
or revoke route with the loopback capability, as the CLI does: one copy of the host code. The
revoke route itself still lets a paired device disconnect only itself. The contract (only a paired
device; signatures; one use) is tested in `../pairing/test/routes.test.ts`.

The RPC methods reach these routes through rpc-core's method table (`Protocol.METHODS`); this module
adds routes only. A paired device's rename and revoke are signed actions (relay's
`makeVerifySignedAction` and `actionBodySha256`, `@cupola/module-relay/signedAction`): the device's key over the `wonder-action-v1` transcript, fresh within 60 s, each
nonce used once (`claimActionNonce`). The owner at the computer needs no signature.

Revoking a device marks its row revoked (its stored sessions stop counting), ends its sessions and
challenges in the pairing state, and publishes its id on `State.HostState.revocations`, which ends
every open RPC and sealed connection of that device (rpc-core `server.ts`). The pairing lock is held
across the store write, as in Rust.

## Tests

`test/actions.test.ts` holds the devices steps of the Rust tests that the pairing and rpc-core ports
left out ("not ported yet" there), each under its Rust name:

| Rust test | Where the rest of it is |
| --- | --- |
| `enrollment_tests.rs` `enrollment_requires_local_confirmation_and_revoke_blocks_renewal` | `pairing/test/enrollment.test.ts` (the enrollment half) |
| `enrollment_tests.rs` `paired_device_revokes_only_itself_and_owner_revokes_any` | whole test here |
| `rpc/tests.rs` `the_local_owner_negotiates_then_calls_the_existing_routes` | `rpc-core/test/host.test.ts` |
| `rpc/tests.rs` `a_paired_device_proves_its_session_and_keeps_todays_limits` (`device_contract`'s `devices.revoke`) | `rpc-core/test/host.test.ts` |

The other tests there are not Rust tests and say so: rename, forget and the label rules route by
route, the revoke ending a live socket, the body hashes of `tests/oracle/crypto/actions.json`, and a
table of body refusals recorded from the Rust host (`target/debug/wonderd`).

## Oracle

`tests/oracle/devices/owner-negotiation` and `list-rename-revoke-forget` replay the same (107 of 107
records), so `module.json` says `ported: true`. `list-rename-revoke-forget` needed `events` (the
`projection_changed` activity after each rename, revoke and forget) and a replay client that reads a
device's own `devices.revoke` result before the host's close (`oracle-replay/src/socket.ts`).

## Known Rust quirks

- `RenameDeviceRequest` carries the `SignedActionFields` beside its `label`; an array body is
  refused. `revoke_device` takes `Json<Option<SignedActionFields>>`: `null` or `{}` from the owner
  is accepted, an empty body is a 400. (Rust also read the revoke body from an array of the three
  fields; an object is the only form here.)
- A paired device revoking another (or an unknown) device gets 403 only after its signature was
  checked and its nonce used.

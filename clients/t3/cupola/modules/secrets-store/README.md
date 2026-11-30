# secrets-store

Owns where the host keeps credentials, and the data home that names them. No routes. Ported from
`crates/wonderd/src/voice.rs` 55-194 (`VoiceKeyStore`), `crates/wonderd/src/t3_code.rs` 153-257
(`GrantStore`) and `crates/wonderd/src/data_home.rs`. See [PORTING.md](../../../PORTING.md).

| File | What |
| --- | --- |
| `src/items.ts` | `SecretItem` (`read`, `write`, `remove`), `voiceKeyStore(dataHome, …)`, `grantStore(dataHome, …)`, and the backends: `keychainItem`, `voiceKeyFile`, `grantFile`, `credentialManagerItem`, `memoryItem`; `ProcessRunner` / `runProcess`. |
| `src/dataHome.ts` | `DATA_DIR`, `defaultDir`, `throughLink`, `keychainAccount`, `accountIn`, `moveLegacy`, `prepare`, `lockFile`. |

## Mechanism per platform, and why

| Platform | Where | How |
| --- | --- | --- |
| macOS | login Keychain, a generic password per data home (service `com.swaymun.wonder.voice.openai` / `com.swaymun.wonder.t3code`, account `keychainAccount(dataHome)`: the same items the Rust host wrote) | `/usr/bin/security` as a child process |
| Linux, other Unix | `<data home>/secrets/voice-openai-key` (0600 in a 0700 folder, atomic replace) and `<data home>/secrets/t3code-grant` (0600), as today | Node `fs` |
| Windows (new) | Credential Manager, a generic credential `<service>/<account>` | `powershell.exe` calling `CredReadW` / `CredWriteW` / `CredDeleteW` through `Add-Type` |

A child process rather than a native add-on: the host must install and run from plain Node on all three
platforms with no compiler or prebuilt binary to sign and ship, and both tools ship with the operating
system. The value never appears on a command line (where `ps` shows it): `security` gets it as hex (`-X`)
through its interactive mode (`security -i`) on standard input, PowerShell as base64 on standard input.
`security -i` does not report a failed command in its exit status, so a write is read back and compared.

Limits to know:
- A Keychain item the Rust host created lists `wonderd` in its access list; the first read through
  `/usr/bin/security` may show the owner a Keychain access prompt once (Always Allow keeps it quiet). The
  migration unit should plan for that prompt, or re-save the items.
- `security find-generic-password -w` prints a value that is not printable ASCII as hex. Stores whose
  values never consist of hex digits only (the OpenAI key starts `sk-`, a vault record `{`) decode it
  (`hexWhenUnprintable`); the grant store does not.
- **Not run on macOS or Windows here** (this unit ran on a Linux box). Their tests drive the exact
  commands through a recording `ProcessRunner`; the first macOS and Windows runs are follow-ups.

Rust's `File::try_lock` is `flock(2)`; Node has none, so `lockFile` holds the lock in a small `/usr/bin/perl`
child (macOS and Linux ship it): the same `flock` on the same file, so it excludes, and is excluded by, a
Rust supervisor.

## Rust tests

`crates/wonderd/src/data_home.rs` `mod tests` (12), each under its Rust name in `test/dataHome.test.ts`:
`a_fresh_home_uses_cupola`, `the_move_keeps_every_file_and_links_the_old_name`,
`a_running_host_keeps_its_directory_until_it_stops`, `an_interrupted_move_finishes_its_link`,
`an_interrupted_mac_app_move_survives_the_wonder_move`, `two_data_directories_are_never_merged`,
`keychain_items_keep_the_name_they_were_saved_under`, `mac_app_data_moves_into_the_default_directory`,
`mac_app_data_already_linked_to_wonder_is_reached_after_the_move`, `interrupted_alias_installation_recovers`,
`conflicting_homes_are_never_overwritten`, `active_supervisor_blocks_migration`.

`crates/wonderd/src/voice.rs` `file_key_store_is_private_to_this_user` is in `test/items.test.ts`; the
rest of voice.rs's tests are in `voice`. `t3_code.rs` 153-257 has no test of its own (the T3 Code tests
around it were the retired connected-apps group's). `test/items.test.ts` also holds plain-named checks: the grant
file, a blank key file, and the macOS and Windows commands (no key on any command line).

## Differences from Rust

- Windows keeps the voice key and the grant in Credential Manager; Rust refused the key and kept the grant
  in a file.
- `in_use` runs `lsof` only on macOS, as Rust does; `moveLegacy` and `prepare` take the platform as an
  argument for that.

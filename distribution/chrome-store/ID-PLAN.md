# Cupola's extension ID on the Chrome Web Store

Today every Cupola build has the ID `opdmahlgoaegonlapbkioboiecjngegb`, fixed by the `key` in
`clients/chrome/extension/manifest.json`. Hosts trust that ID with no setting
(`CUPOLA_EXTENSION_ID` in `clients/t3/cupola/modules/rpc-core/src/state.ts`). The Store refuses an upload with a `key`, so
`store-build.sh` removes it, and the Store gives the item a **new** ID at the first upload. Until a
host trusts that ID, a Store install cannot pair. These are the steps, in order. Nothing here
needs the Store's private key: the Store keeps it and signs every published version.

## 1. Upload once and read the ID and key (owner, by hand)

1. `WONDER_BUILD_VERSION=<host release version> bash clients/chrome/scripts/store-build.sh` and upload
   `.local/release/chrome-store/cupola-<version>.zip` as a new item. Saving the draft is enough;
   do not submit for review yet.
2. The item's ID is in the dashboard's address and at the top of the item page (32 letters a–p).
3. Package tab → **View public key**. Copy the block between `-----BEGIN PUBLIC KEY-----` and
   `-----END PUBLIC KEY-----`.
4. Check that the key gives the ID (both computed the way Chrome does):

   ```sh
   cd clients/chrome && bun scripts/extension-id.ts '<the copied key>'   # prints the Store ID
   ```

Give the ID and key to the lead as a brief; the rest is one ordinary unit.

## 2. Make hosts trust the Store ID by default (unit)

1. Set `STORE_EXTENSION_ID` in `clients/t3/cupola/modules/rpc-core/src/state.ts` to the Store ID.
   `builtInExtensionIds()` then returns both IDs, and `isTrustedExtensionOrigin` (origins.ts)
   accepts the Store item's origin with no `extensionIds` setting. The development ID stays
   trusted: the oracle recordings in `tests/oracle/` and existing unpacked installs use it.
2. Update the test `store_extension_id_empty_changes_nothing` in
   `clients/t3/cupola/modules/rpc-core/test/auth.test.ts`: its first assertion pins the shipped
   value to `""` on purpose, so it fails until it names the new ID. The rest of the test (the
   empty and the set behavior) stays as is.
3. `bash clients/t3/check.sh` (rpc-core's tests) must pass.
4. Rust host (until it retires): it trusts only the development ID. A computer still on the Rust
   host can trust the Store item now, with no release, by adding the ID to `extensionIds` in
   `<data>/headless/config.json` (`"extensionIds": ["<store id>"]`) and restarting the host; the
   `cupola` command passes it as `WONDER_EXTENSION_IDS`. Do not change the Rust constant: Rust
   changes stay additive and the host is retired at the cutover release.

A host release with step 2 must ship before (or with) the Store item going public; until then keep
the item unlisted or in draft.

## 3. Give local builds the Store ID (same unit, optional)

So that a local build and the Store item share one ID (one pairing, one origin to trust):

1. Replace `key` in `clients/chrome/extension/manifest.json` with the copied key as one line
   (no PEM lines, no spaces). `bun scripts/extension-id.ts` with no argument must print the Store ID.
2. Update the tests' expected ID: `EXTENSION_ID` in `clients/chrome/tests/browser/extension.ts`, and the ID in
   `clients/chrome/extension/src/worker/control.test.ts`. Leave the host's `CUPOLA_EXTENSION_ID`
   and the oracle recordings alone (step 2 already trusts the Store ID).
3. `bash clients/chrome/check.sh --browser` must pass. `store-build.sh` still removes the key, so
   uploads are unaffected.

Consequence: a Chrome profile cannot have both a local unpacked build and the Store install at
the same time (same ID). Developers use a separate profile for local builds. If that is not
wanted, skip step 3: local builds keep the development ID, which hosts keep trusting.

## Checks that exist for this

- `clients/t3/cupola/modules/rpc-core/test/auth.test.ts` `store_extension_id_empty_changes_nothing`:
  an empty `STORE_EXTENSION_ID` trusts exactly what the Rust host trusts; a set one adds that ID
  and nothing else.
- `clients/chrome/tests/browser/store-zip.spec.ts`: the Store zip has no `key`, is otherwise the
  build byte for byte, and loads unpacked in Chromium under an ID that is not the development ID.

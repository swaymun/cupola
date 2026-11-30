# Third-party notices

Cupola-owned source is licensed under MIT. Third-party code retains its original
licenses; Cupola's MIT license does not replace them.

## T3 Code (MIT)

Cupola's host on the computer and Cupola for Chrome are built on T3 Code v0.1.13
(https://github.com/pingdotgg/t3code, tag `v0.1.13`, commit
`bc0f04da94f64b5e487c598761a43b4cf06b2ac9`), Copyright (c) 2026 T3 Tools Inc.,
licensed under the MIT License (full text below and in `clients/t3/upstream/LICENSE`).

- `clients/t3/upstream/` is T3 Code at that commit, byte for byte, minus the
  parts listed in `clients/t3/upstream.json` (T3's phone and desktop apps, its
  website, hosted services, CI and agent configuration, and Apple's device models,
  which have no redistribution license). `clients/t3/upstream.manifest` lists
  every imported file with T3's git blob id; `clients/t3/check.sh` (step
  `integrity`) fails if a file differs.
- The only changes to T3's files are the patches in `clients/t3/patches/`, each
  explained in `clients/t3/edits/`.
- Cupola's host (`clients/t3/cupola/`) starts T3's server and adds Cupola's
  modules beside it; it runs T3 with its hosted relay, cloud, sign-in and telemetry
  off.
- Cupola for Chrome (`clients/chrome/extension/`) bundles T3 Code's web app
  (`clients/t3/upstream/apps/web`) with Cupola's own pages and replacement modules
  (`clients/chrome/extension/src/app/standIns.ts`). The extension's Open source
  licenses page (in Settings) lists T3 Code and every npm package the build
  bundles, with their license texts.
- Files T3 Code itself vendors keep their own licenses beside them, for example the
  Ghostty terminal WebAssembly and the Symbols Nerd Font in
  `clients/t3/upstream/apps/web/src/terminal/ghostty/`.
- npm packages the host and the extension install are recorded in
  `clients/t3/pnpm-lock.yaml` and `clients/chrome/bun.lock`; each retains its own
  license.

> MIT License
>
> Copyright (c) 2026 T3 Tools Inc.
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## Other components

- `licenses/Rust-COPYRIGHT.html.gz` contains the complete notices supplied by the
  Rust toolchain, compressed without modification. Decompress with `gzip -dc`.
- `WebRTC-LICENSE.md` in the app Resources covers the bundled WebRTC framework.
- Native Windows/Linux computer sharing uses LiveKit's `libwebrtc` 0.3.52 and
  `webrtc-sys` 0.3.49 Rust bindings (Apache-2.0) with a source-built Google WebRTC
  library at revision `51c367e209f8f12b39bd8dd0ca70bf588f42cb48`. The build disables
  H.264/H.265 and has no FFmpeg/OpenH264 definitions; Cupola negotiates VP8 only.
  The complete generated native and Rust dependency notices are preserved in the
  source tree under `crates/wonderd/computer-helper/notices/`, in
  `ComputerSharing-Linux.md` and `ComputerSharing-Windows.md`.
  Both are available in the phone app's Settings -> Acknowledgements. Each host
  release archive also contains its actual build's full texts, GN arguments and
  hash-bound source/library/helper manifest in `licenses/computer-helper/`.
  Regenerate the app texts with the helper's `collect-app-notices.py` from the
  audited outputs of `release-manifest.py`; never substitute prebuilt notices.
- `SwiftTerm-LICENSE.md` in the iOS app covers SwiftTerm 1.18.0
  (https://github.com/migueldeicaza/SwiftTerm, MIT, revision
  7691f85b222a67a66b58499e1b2647443cf0dda7), the terminal emulator view. It is
  fetched unmodified with Swift Package Manager; only the `SwiftTerm` library is
  linked. The notice shows in Settings -> Acknowledgements.
- The iOS app bundles Inter, Atkinson Hyperlegible, JetBrains Mono and IBM Plex
  Mono, unmodified, under the SIL Open Font License 1.1 (IBM Plex has the Reserved
  Font Name "Plex"). Their license texts ship in `Fonts/` and show in Settings ->
  Acknowledgements.
- The iOS Herbalist themes adapt colours from the Apothecary
  Diary VS Code theme (https://github.com/montemurro19/apothecary-diary-theme,
  MIT, Copyright (c) 2025 Matheus Montemurro); its notice ships in the app
  (`ThemeCredits`) and shows in Settings -> Acknowledgements.
- The iOS app's Code changes pill shows the Git logo by Jason Long
  (https://git-scm.com/downloads/logos), licensed under the Creative Commons
  Attribution 3.0 Unported License (https://creativecommons.org/licenses/by/3.0/).
  It ships as a single-colour vector (`Assets.xcassets/GitLogo.imageset`) tinted
  to the theme; its shape is unaltered. The notice shows in Settings ->
  Acknowledgements.
- `apps/native/Sources/WonderPairing/Resources/Highlight/highlight.min.js` is a
  subset build of highlight.js (BSD-3-Clause) with Cupola's `wonder-spans.js`; its
  license text sits beside it (`LICENSE`) and shows in Settings -> Acknowledgements.
  `scripts/build-highlightjs` rebuilds it from `tools/highlightjs`.
- `research/codex-app-server/` holds the JSON schemas and TypeScript types that the
  OpenAI Codex CLI generates for its App Server protocol, unmodified, for the Codex
  versions Cupola checks (https://github.com/openai/codex, Apache-2.0). The session
  fixture tools read them. The full Apache License 2.0 text is reproduced in
  `crates/wonderd/computer-helper/notices/ComputerSharing-Linux.md`.
- The provider and connector icons in `apps/ios/Wonder/Assets.xcassets`
  (`Provider*`, `Connector*`) are the trademarks of their owners (OpenAI, Anthropic,
  GitHub, Google, Linear, Adobe and others). They identify those services inside
  Cupola and do not imply endorsement; the MIT license does not cover them.
- `Licenses/Node-LICENSE` in app Resources contains Node.js and its bundled third-party
  notices. The bundled npm distribution retains its license files.
- The pinned `cloudflared` download in
  `clients/t3/cupola/modules/relay/src/cloudflared.ts` (the release table with
  its download URLs and SHA-256 checksums, the checksum check, the managed
  folder layout, activation by rename, pruning and the swap to a new release
  without a gap in `relay.ts`) is ported from T3 Code v0.1.9 (its
  packages/shared/src/relayClient.ts and
  apps/server/src/cloud/ManagedEndpointRuntime.ts), under the MIT License quoted in
  the T3 Code section above.

Cloudflare's `cloudflared` (Apache-2.0, https://github.com/cloudflare/cloudflared)
is not bundled: with the owner's agreement the host downloads Cloudflare's own
release from GitHub into its data folder and checks its SHA-256 first.

The push Worker has no runtime npm dependencies. Its development dependencies
are recorded in `services/push/package-lock.json` and retain their own licenses.
Apple SDKs, ChatGPT, Codex and other user-installed runtimes are separately
licensed. Proprietary reference IPAs and extracted bundles are not distributed.

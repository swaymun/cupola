#!/usr/bin/env bash
# Checks a Cupola.app from scripts/package-t3-mac.sh without starting a host: the layout, no Rust host
# left inside, every native add-on loads in the bundled Node, the CLI answers, and (when signed) the
# signatures and helper identities.
#   distribution/macos/app/verify.sh Cupola.app
set -euo pipefail
APP=$(cd "$(dirname "${1:?Usage: verify.sh Cupola.app}")" && pwd)/$(basename "$1")
python3 -I - "$APP" <<'VERIFY'
from pathlib import Path
import plistlib, sys
app = Path(sys.argv[1])
info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
assert info['CFBundleIdentifier'] in ('com.saimun.wonder', 'com.saimun.wonder.cli-staging')
assert info['CFBundleExecutable'] == 'cupola'
assert info['LSUIElement'] is True
assert info.get('CFBundleIconFile') == 'Cupola'
assert all(not key.startswith('SU') for key in info), 'no Sparkle updater'
for path in ['MacOS/cupola', 'Resources/node/bin/node', 'Resources/host/cli.mjs', 'Resources/host/server.mjs',
        'Resources/host/upgrade.mjs', 'Resources/host/bin.mjs', 'Resources/host/claude-history-worker.mjs',
        'Resources/host/package.json',
        'Resources/host/rig/main.m', 'Resources/host/node_modules/node-pty/package.json',
        'Resources/host/node_modules/bufferutil/package.json',
        'Resources/host/node_modules/utf-8-validate/package.json',
        'Helpers/WonderComputerUse', 'Helpers/WonderComputerUseDiscovery', 'Frameworks/WebRTC.framework/WebRTC',
        'Resources/Cupola.icns', 'Resources/Licenses/T3-Code-LICENSE', 'Resources/Licenses/Node-LICENSE']:
    assert (app / 'Contents' / path).is_file(), path
# The Rust host is gone: no wonderd, no Rust CLI, no Claude adapter of the Rust host.
for path in ['MacOS/wonderd', 'Helpers/wonder-computer-use', 'Resources/claude-runtime', 'Resources/acp-runtime']:
    assert not (app / 'Contents' / path).exists(), path
assert (app / 'Contents/Helpers/cupola-ask-allow').is_symlink(), 'Helpers/cupola-ask-allow'
assert (app / 'Contents/Helpers/cupola-computer-helper').is_symlink(), 'Helpers/cupola-computer-helper'
assert not list(app.glob('Contents/**/*.app')), 'Only one app identity may ship'
print('Structure verified')
VERIFY
NODE="$APP/Contents/Resources/node/bin/node"
HOST="$APP/Contents/Resources/host"
# Each native add-on loads in the bundled Node (require resolves from the host folder).
(cd "$HOST" && "$NODE" --input-type=module -e '
import { createRequire } from "node:module";
const require = createRequire(process.cwd() + "/cli.mjs");
const loaded = [];
for (const name of ["node-pty", "bufferutil", "utf-8-validate"]) {
  const module = require(name);
  if (module === undefined || module === null) throw new Error(`${name} did not load`);
  loaded.push(name);
}
const pty = require("node-pty");
const child = pty.spawn("/bin/echo", ["pty-ok"], {});
let text = "";
child.onData((data) => { text += data; });
await new Promise((resolve) => child.onExit(resolve));
if (!text.includes("pty-ok")) throw new Error(`node-pty did not run a program: ${JSON.stringify(text)}`);
console.log(`Native add-ons load in Node ${process.version}: ${loaded.join(", ")}; node-pty ran /bin/echo`);
')
"$APP/Contents/MacOS/cupola" --help | head -1
"$APP/Contents/MacOS/cupola" --version
# One version: the host calls itself what the app's Info.plist says (the update check compares it with the feed).
PLIST_VERSION=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")
CLI_VERSION=$("$APP/Contents/MacOS/cupola" --version --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["version"])')
[[ $CLI_VERSION == "$PLIST_VERSION" ]] || { echo "The host says it is Cupola $CLI_VERSION, but the app is $PLIST_VERSION (bundle.mjs __CUPOLA_RELEASE_VERSION__)" >&2; exit 1; }
SIGNATURE=$(codesign -dvv "$APP" 2>&1 || true)
if [[ "$SIGNATURE" == *'Authority=Developer ID Application:'* ]]; then
  codesign --verify --deep --strict "$APP"
  BUNDLE_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist")
  for helper in WonderComputerUse WonderComputerUseDiscovery; do
    [[ "$(codesign -dvv "$APP/Contents/Helpers/$helper" 2>&1)" == *"Identifier=$BUNDLE_ID.computer-use"* ]] || { echo "Computer helper identity changed: $helper" >&2; exit 1; }
  done
  unsigned=0
  while IFS= read -r -d '' file; do
    if [[ "$(file -b "$file")" == *Mach-O* && "$(codesign -dv "$file" 2>&1 || true)" != *'TeamIdentifier=8KKNVD7758'* ]]; then
      echo "Not signed with the Developer ID: $file" >&2; unsigned=$((unsigned + 1))
    fi
  done < <(find "$APP/Contents" -type f \( -name '*.node' -o -name '*.dylib' -o -perm -u+x \) -print0)
  [[ $unsigned == 0 ]] || exit 1
  echo "Signatures verified: every Mach-O carries TeamIdentifier=8KKNVD7758"
else
  echo "Not signed with the Developer ID (unsigned build)"
fi

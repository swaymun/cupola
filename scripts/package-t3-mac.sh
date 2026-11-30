#!/usr/bin/env bash
# Build Cupola.app with the TypeScript host (T3 Code's server, Cupola's modules and CLI) inside, in
# staging. Never installs, notarizes, uploads or publishes anything.
#
#   WONDER_BUILD_VERSION=2.0.0 scripts/package-t3-mac.sh .local/release/t3-mac/Cupola.app
#   WONDER_CLI_STAGING=1 …   the acceptance identity (com.saimun.wonder.cli-staging, LaunchAgent
#                            com.saimun.wonder.cli-staging.cli), which never replaces an installed Cupola
#   WONDER_UNSIGNED=1 …      skip signing even when this Mac has the Developer ID
#
# Layout (distribution/macos/app/README.md):
#   Contents/MacOS/cupola                the launcher (Launcher.swift): runs the bundled Node on the CLI
#   Contents/Resources/node/             Node from scripts/node-pin.py's pin, checksum-verified
#   Contents/Resources/host/             cli.mjs, server.mjs, upgrade.mjs, T3's sidecars and node_modules
#                                        with the native add-ons (bundle.mjs, stage-externals.mjs)
#   Contents/Helpers/WonderComputerUse   the existing Swift computer helper, and its Discovery copy
#   Contents/Frameworks/WebRTC.framework
# Signed with the Developer ID when this Mac's keychain has exactly one; otherwise left unsigned and the
# script says so. The last step starts the app's host on a throwaway data folder and a free loopback
# port, waits until it is ready, stops it and deletes the folder (clients/t3/cupola/cli/pack/startCheck.ts):
# an app whose host does not start fails the build with the host's own error. Prints the app's size at the end.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
APP=${1:?Usage: package-t3-mac.sh STAGING/Cupola.app}
VERSION=${WONDER_BUILD_VERSION:?Set a numeric, monotonic WONDER_BUILD_VERSION}
[[ "$VERSION" =~ ^[0-9]+([.][0-9]+)*$ ]] || { echo 'Build version must be numeric' >&2; exit 2; }
export WONDER_RELEASE_VERSION=$VERSION
[[ $(uname -s) == Darwin ]] || { echo 'Build on macOS' >&2; exit 2; }
export WONDER_CLI_STAGING=${WONDER_CLI_STAGING:-0}
[[ $WONDER_CLI_STAGING == 0 || $WONDER_CLI_STAGING == 1 ]] || { echo 'WONDER_CLI_STAGING must be 0 or 1' >&2; exit 2; }
python3 -I - "$APP" <<'CHECK'
from pathlib import Path
import sys
app = Path(sys.argv[1]).resolve()
if app.name != 'Cupola.app' or app.exists() or any(p == app or p in app.parents for p in
        [Path('/Applications'), Path.home() / 'Applications']):
    raise SystemExit('Use a new staging/Cupola.app; installed apps are never build output.')
CHECK
mkdir -p "$(dirname "$APP")"
APP=$(cd "$(dirname "$APP")" && pwd)/Cupola.app
DIST=$ROOT/distribution/macos/app
started=$(date +%s)
step() { echo "== $* ($(( $(date +%s) - started )) s)"; }

step "Pinned toolchain and the frozen install of clients/t3"
# shellcheck source=clients/t3/scripts/toolchain.sh
source clients/t3/scripts/toolchain.sh
t3_use_toolchain clients/t3/toolchain.json
(cd clients/t3 && pnpm install --frozen-lockfile --reporter=silent)

HOST="$APP/Contents/Resources/host"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Helpers" "$APP/Contents/Resources" "$APP/Contents/Frameworks"
step "Bundle the CLI, server, upgrade step and T3's sidecars"
node "$DIST/bundle.mjs" "$HOST"
step "Stage the native add-ons and other external packages"
node "$DIST/stage-externals.mjs" "$HOST"
printf '{"type":"module"}\n' > "$HOST/package.json"

step "Node from the pin in scripts/node-pin.py"
python3 -I - "$ROOT" "$APP/Contents/Resources/node" <<'NODE'
import hashlib, importlib.util, platform, shutil, sys, tarfile, urllib.request
from pathlib import Path
root, target = Path(sys.argv[1]), Path(sys.argv[2])
spec = importlib.util.spec_from_file_location('runtime', root / 'scripts/node-pin.py')
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)
arch = {'arm64': 'arm64', 'x86_64': 'x64'}[platform.machine()]
cache = root / '.local/build/claude-package'
cache.mkdir(parents=True, exist_ok=True)
name = f'node-v{runtime.NODE_VERSION}-darwin-{arch}'
archive = cache / f'{name}.tar.gz'
if not archive.exists():
    partial = archive.with_suffix('.partial')
    with urllib.request.urlopen(f'https://nodejs.org/dist/v{runtime.NODE_VERSION}/{archive.name}', timeout=60) as source, partial.open('wb') as out:
        shutil.copyfileobj(source, out)
    partial.replace(archive)
if hashlib.sha256(archive.read_bytes()).hexdigest() != runtime.NODE_HASHES[arch]:
    raise SystemExit('Node archive integrity check failed; no runtime was installed.')
scratch = cache / f'{name}-extract'
shutil.rmtree(scratch, ignore_errors=True)
with tarfile.open(archive) as bundle:
    bundle.extractall(scratch, filter='data')
target.mkdir(parents=True)
# npm and npx stay: T3 installs ACP agents with them.
for directory in ['bin', 'lib']:
    shutil.copytree(scratch / name / directory, target / directory, symlinks=True)
shutil.rmtree(target / 'lib/node_modules/corepack', ignore_errors=True)
for link in ['corepack']:
    (target / 'bin' / link).unlink(missing_ok=True)
shutil.copy2(scratch / name / 'LICENSE', target / 'LICENSE')
shutil.rmtree(scratch)
print(f'Node {runtime.NODE_VERSION} ({arch}), SHA-256 verified')
NODE

step "Launcher"
swiftc -O -target "$(uname -m)-apple-macos14" "$DIST/Launcher.swift" -o "$APP/Contents/MacOS/cupola"

step "Computer helper and WebRTC.framework"
swift build -c release --package-path native/computer-use --jobs 4
HELPER_BUILD=$(swift build -c release --package-path native/computer-use --show-bin-path)
cp "$HELPER_BUILD/WonderComputerUse" "$APP/Contents/Helpers/"
# Source discovery runs from its own path: the screen capture service tells clients apart by path.
cp "$HELPER_BUILD/WonderComputerUse" "$APP/Contents/Helpers/WonderComputerUseDiscovery"
ditto native/computer-use/.build/artifacts/webrtc/WebRTC/WebRTC.xcframework/macos-x86_64_arm64/WebRTC.framework \
  "$APP/Contents/Frameworks/WebRTC.framework"
# The host's "Allow … to connect?" alert is the launcher under another name (WONDER_LOCAL_APPROVAL_BIN).
ln -s ../MacOS/cupola "$APP/Contents/Helpers/cupola-ask-allow"
# The computer helper accepts only the launcher as its parent, so the host runs it through this link
# (WONDER_COMPUTER_USE_BIN): the launcher relays to Helpers/WonderComputerUse as its child.
ln -s ../MacOS/cupola "$APP/Contents/Helpers/cupola-computer-helper"
install_name_tool -add_rpath '@loader_path/../Frameworks' "$APP/Contents/Helpers/WonderComputerUse"
install_name_tool -add_rpath '@loader_path/../Frameworks' "$APP/Contents/Helpers/WonderComputerUseDiscovery"

step "Info.plist, icon and licences"
python3 -I - "$APP" "$VERSION" <<'PLIST'
from pathlib import Path
import os, plistlib, sys
app = Path(sys.argv[1])
staging = os.environ['WONDER_CLI_STAGING'] == '1'
info = dict(CFBundleIdentifier='com.saimun.wonder.cli-staging' if staging else 'com.saimun.wonder', CFBundleExecutable='cupola',
    CFBundleName='Cupola CLI Staging' if staging else 'Cupola',
    CFBundleDisplayName='Cupola CLI Staging' if staging else 'Cupola', CFBundlePackageType='APPL',
    CFBundleInfoDictionaryVersion='6.0', CFBundleVersion=sys.argv[2],
    CFBundleShortVersionString=sys.argv[2], CFBundleIconFile='Cupola', LSUIElement=True, LSMinimumSystemVersion='14.0',
    NSLocalNetworkUsageDescription='Cupola connects directly to devices you pair with this Mac for secure live screen viewing.',
    NSScreenCaptureUsageDescription='Cupola shares this Mac’s screen with a device you paired, only while Computer View is open.',
    NSAppleEventsUsageDescription='Cupola follows the browser window you choose to share with a paired device.',
    # cupola://start: Cupola for Chrome's Start Cupola starts the host as at login (Launcher.swift).
    CFBundleURLTypes=[dict(CFBundleURLName='Cupola start' if not staging else 'Cupola CLI Staging start', CFBundleURLSchemes=['cupola'])])
with (app / 'Contents/Info.plist').open('wb') as stream:
    plistlib.dump(info, stream)
PLIST
ICONS=apps/ios/Wonder/Assets.xcassets/AppIcon.appiconset
[[ $WONDER_CLI_STAGING == 0 ]] || ICONS=assets/macos/CupolaStaging.appiconset
scripts/macos-app-icon.sh "$APP/Contents/Resources/Cupola.icns" "$ICONS"
mkdir -p "$APP/Contents/Resources/Licenses"
cp LICENSE THIRD_PARTY_NOTICES.md "$APP/Contents/Resources/"
cp clients/t3/upstream/LICENSE "$APP/Contents/Resources/Licenses/T3-Code-LICENSE"
cp native/computer-use/.build/checkouts/WebRTC/LICENSE.md "$APP/Contents/Resources/Licenses/WebRTC-LICENSE.md"
cp "$APP/Contents/Resources/node/LICENSE" "$APP/Contents/Resources/Licenses/Node-LICENSE"

if [[ ${WONDER_UNSIGNED:-0} == 1 ]]; then
  SIGNED="unsigned (WONDER_UNSIGNED=1)"
elif [[ -n "$(python3 -I "$DIST/sign.py" --identity)" ]]; then
  step "Sign with the Developer ID"
  python3 -I "$DIST/sign.py" "$APP"
  SIGNED="signed with the Developer ID (not notarized)"
else
  SIGNED="UNSIGNED: this Mac's keychain has no single Developer ID Application identity"
fi

step "Verify"
"$DIST/verify.sh" "$APP"
# verify.sh starts no host, and a bundle can pass it and still stop on its first line (2.0.4, 2026-11-20).
step "Start the packaged host on a throwaway folder"
node clients/t3/cupola/cli/pack/startCheck.ts --cupola "$APP/Contents/MacOS/cupola"
echo "Cupola.app: $APP"
echo "Version $VERSION, $SIGNED"
echo "Size: $(du -sk "$APP" | cut -f1) KiB on disk; $(ditto -c -k --keepParent "$APP" - | wc -c | tr -d ' ') bytes zipped"
echo "Built in $(( $(date +%s) - started )) s. Not notarized, installed or published."

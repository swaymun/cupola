#!/usr/bin/env python3
"""Sign the TypeScript host's Cupola.app (scripts/package-t3-mac.sh) inside out with Developer ID.

    sign.py APP            sign every Mach-O, then the app; verify
    sign.py --identity     print the Developer ID identity's SHA-1, or nothing when this Mac has none

The identity is chosen as scripts/sign-macos-app.py chooses it (WONDER_APP_SIGNING_IDENTITY, else the
one Developer ID Application certificate). Node and the native add-ons keep their vendor entitlements
(Node's JIT entitlements); Cupola's own executables get the identifiers the Rust app used, so Screen
Recording grants made to the Rust app's helper still apply.
"""
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys

MAGIC = {b'\xfe\xed\xfa\xce', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xcf\xfa\xed\xfe',
         b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca', b'\xca\xfe\xba\xbf', b'\xbf\xba\xfe\xca'}


def identity():
    listed = subprocess.run(['security', 'find-identity', '-v', '-p', 'codesigning'],
                            capture_output=True, text=True).stdout
    matches = re.findall(r'\b([A-F0-9]{40}) "([^"]+)"', listed)
    requested = os.environ.get('WONDER_APP_SIGNING_IDENTITY')
    candidates = [(sha, name) for sha, name in matches
                  if (requested in (sha, name) if requested else name.startswith('Developer ID Application:'))]
    candidates = [(sha, name) for sha, name in candidates if name.startswith('Developer ID Application:')]
    return candidates[0] if len(candidates) == 1 else None


SIGNING_KEYCHAIN = Path.home() / 'Library/Keychains/wonder-signing.keychain-db'
SIGNING_ENV = Path.home() / '.config/wonder/signing.env'


def unlock_signing_keychain():
    """The Mac mini keeps the Developer ID in its own keychain (scripts/setup-remote-developer-id.sh);
    unlock it as that script does, with the password from ~/.config/wonder/signing.env. Returns the
    keychain to sign from, or None to use the default search list."""
    if not SIGNING_KEYCHAIN.exists() or not SIGNING_ENV.exists():
        return None
    values = dict(line.split('=', 1) for line in SIGNING_ENV.read_text().splitlines() if '=' in line)
    password = values.get('MATCH_KEYCHAIN_PASSWORD')
    if not password:
        return None
    subprocess.run(['security', 'unlock-keychain', '-p', password, str(SIGNING_KEYCHAIN)], check=True)
    return SIGNING_KEYCHAIN


def is_macho(path):
    with path.open('rb') as binary:
        return binary.read(4) in MAGIC


def sign(app, sha, name):
    app = app.resolve()
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    bundle_id = info['CFBundleIdentifier']
    if info.get('CFBundleExecutable') != 'cupola' or bundle_id not in ('com.saimun.wonder', 'com.saimun.wonder.cli-staging'):
        raise SystemExit('Only the Cupola.app that scripts/package-t3-mac.sh builds is signed here.')

    keychain = unlock_signing_keychain()

    def codesign(path, identifier=None, preserve=False):
        args = ['codesign', '--force', '--sign', sha, '--options', 'runtime', '--timestamp']
        if keychain is not None:
            args += ['--keychain', str(keychain)]
        if identifier:
            args += ['--identifier', identifier]
        if preserve:
            args += ['--preserve-metadata=entitlements']
        result = subprocess.run(args + [str(path)], capture_output=True, text=True)
        if result.returncode != 0:
            raise SystemExit(f'codesign failed for {path}: {result.stderr.strip()}')

    signed = 0
    # WebRTC.framework: leaves before their bundles, vendor entitlements kept.
    framework = app / 'Contents/Frameworks'
    if framework.exists():
        for path in sorted((p for p in framework.rglob('*') if not p.is_symlink()), key=lambda p: len(p.parts), reverse=True):
            if (path.is_file() and is_macho(path)) or (path.is_dir() and path.suffix in ('.app', '.xpc', '.framework')):
                codesign(path, preserve=True)
                signed += 1
    # Node, every native add-on (.node, .dylib) and helper binaries in the staged packages.
    for path in sorted((app / 'Contents/Resources').rglob('*')):
        if path.is_file() and not path.is_symlink() and is_macho(path):
            codesign(path, preserve=True)
            signed += 1
    helpers = {
        'Helpers/WonderComputerUse': bundle_id + '.computer-use',
        # The same identity: one Screen Recording grant covers both paths.
        'Helpers/WonderComputerUseDiscovery': bundle_id + '.computer-use',
    }
    for relative, identifier in helpers.items():
        path = app / 'Contents' / relative
        if path.is_file():
            codesign(path, identifier)
            signed += 1
    codesign(app)
    subprocess.run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True)
    print(f'Signed {signed} executables and {app.name} with {name}; codesign --verify --deep --strict passed')


if __name__ == '__main__':
    chosen = identity()
    if sys.argv[1:] == ['--identity']:
        print(chosen[0] if chosen else '')
    elif len(sys.argv) == 2:
        if chosen is None:
            raise SystemExit('No single Developer ID Application identity in this keychain.')
        sign(Path(sys.argv[1]), *chosen)
    else:
        raise SystemExit('Usage: sign.py APP | --identity')

#!/usr/bin/env python3
"""Assemble a private local channel feed from release fragments; never publish."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil

def prepare(args):
    combined = dict(version=None, artifacts={})
    args.out.mkdir(parents=True, exist_ok=True)
    for fragment in args.fragments:
        release = json.loads(fragment.read_text())
        version = release['version']
        if not re.fullmatch(r'[0-9][A-Za-z0-9.+-]{0,63}', version):
            raise SystemExit('Invalid release version')
        if combined['version'] and combined['version'] != version:
            raise SystemExit('Fragments must describe the same version')
        combined['version'] = version
        for target, artifact in release['artifacts'].items():
            if target in combined['artifacts']: raise SystemExit(f'Duplicate target: {target}')
            source = fragment.parent / artifact['url']
            if source.name != artifact['url']: raise SystemExit('Fragment URLs must be local archive basenames')
            # Not hashlib.file_digest: the Python that macOS ships (3.9) lacks it.
            digest = hashlib.sha256()
            with source.open('rb') as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b''): digest.update(chunk)
            digest = digest.hexdigest()
            if digest != artifact['sha256']: raise SystemExit(f'SHA256 mismatch: {source}')
            destination = args.out / source.name
            if source.resolve() != destination.resolve(): shutil.copy2(source, destination)
            combined['artifacts'][target] = dict(artifact)
    if not combined['artifacts']: raise SystemExit('No artifacts')
    versions = args.out / 'versions'
    versions.mkdir(exist_ok=True)
    # Relative URLs in versions/X.json must resolve back to feed-root artifacts.
    pinned = dict(version=combined['version'], artifacts={key: dict(value, url='../'+value['url']) for key,value in combined['artifacts'].items()})
    for path, value in [(args.out / f'{args.channel}.json', combined), (versions / f"{combined['version']}.json", pinned)]:
        temporary = path.with_suffix('.json.tmp')
        temporary.write_text(json.dumps(value, indent=2)+'\n')
        temporary.replace(path)
    (args.out / 'SHA256SUMS').write_text(''.join(f"{value['sha256']}  {value['url']}\n" for value in combined['artifacts'].values()))
    print(f"Prepared {args.channel} {combined['version']}: {len(combined['artifacts'])} artifacts in {args.out}. Nothing published.")

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--channel', required=True, choices=['stable', 'nightly'])
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('fragments', nargs='+', type=Path)
    prepare(parser.parse_args())

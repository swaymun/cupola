"""Stage a verified native computer helper build, with its notices, into a package folder."""
import hashlib
import json
import re
import shutil

def file_sha256(path):
    # The Jammy baseline ships Python 3.10 (file_digest arrived in 3.11).
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()

def stage_computer_helper(stage, helper, build, target):
    """Fail closed: a development prebuilt is never a release dependency."""
    if helper is None and build is None:
        return False
    if helper is None or build is None:
        raise SystemExit('Supply both --computer-helper and --computer-helper-build, or neither when no SDK is available')
    helper, build = helper.resolve(), build.resolve()
    manifest = json.loads((build / 'wonder-webrtc-build.json').read_text())
    expected = {
        'target': target, 'rtcUseH264': True, 'rtcUseH265': False,
        'h264Software': 'bundled-openh264', 'ciscoBinaryLicense': False,
        'forbiddenSymbolsFound': False, 'sourceBuilt': True, 'verificationOnly': False,
    }
    if any(manifest.get(key) != value for key, value in expected.items()):
        raise SystemExit('Native screen sharing needs a verified H264/VP8 source build; see computer-helper/README.md')
    for filename, key in [('LICENSE.md', 'licenseSha256'), ('args.gn', 'gnArgsSha256'),
                          ('RUST_NOTICES.md', 'rustNoticesSha256')]:
        path = build / filename
        if not path.is_file() or file_sha256(path) != manifest.get(key):
            raise SystemExit(f'Native screen sharing build notice/input is missing or changed: {filename}')
    digest = file_sha256(helper)
    if digest != manifest.get('helperSha256') or not re.fullmatch('[0-9a-f]{40}', manifest.get('webrtcRevision', '')):
        raise SystemExit('Native screen sharing binary does not match its verified build manifest')
    library_hash=manifest.get('librarySha256','')
    if not re.fullmatch('[0-9a-f]{64}',library_hash) or (b'WONDER_LINKED_WEBRTC_SHA256='+library_hash.encode()) not in helper.read_bytes():
        raise SystemExit('Native helper was built with a different WebRTC library; seal the SDK and rebuild it')
    expected_name = 'wonder-computer-helper' + ('.exe' if target.startswith('windows-') else '')
    shutil.copy2(helper, stage / expected_name)
    notices = stage / 'licenses' / 'computer-helper'
    notices.mkdir(parents=True)
    for filename in ('LICENSE.md', 'RUST_NOTICES.md', 'args.gn', 'wonder-webrtc-build.json'):
        shutil.copy2(build / filename, notices / filename)
    return True

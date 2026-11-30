#!/usr/bin/env python3
"""A scripted `xcrun` for the simulators scenarios: no simulator is touched.

`/usr/bin/xcrun` hands every call to `$DEVELOPER_DIR/usr/bin/xcrun` with its arguments unchanged; a
host started with `DEVELOPER_DIR` pointing at the folder simulators.ts writes finds a small `xcrun`
there that runs this script, without `DEVELOPER_DIR`, for `simctl` and the posture helper's build. It answers like `simctl` for a fixed set
of simulators (the one crates/wonderd/src/simulators_tests.rs lists) and keeps what a call changed
(booted, appearance, text size, language) in `$HOME/.oracle-simctl.json`, the host's own home.

An argument vector it does not know exits 64: a host that calls simctl differently gets a
different answer, and the recording shows it.
"""
import json
import os
import shutil
import struct
import sys
import zlib

BOOTED = "A1B2C3D4-0000-4000-8000-000000000001"
SHUTDOWN = "A1B2C3D4-0000-4000-8000-000000000002"
TEST_DEVICE = "A1B2C3D4-0000-4000-8000-000000000003"
NIGHTLY = "A1B2C3D4-0000-4000-8000-000000000004"
GONE = "A1B2C3D4-0000-4000-8000-000000000005"
DEMO_DUO = "A1B2C3D4-0000-4000-8000-000000000006"
POOL_LANE = "A1B2C3D4-0000-4000-8000-000000000007"
BROKEN_SCREEN = "A1B2C3D4-0000-4000-8000-000000000008"
IPHONE = "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"
DUO = "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo"
IOS_26 = "com.apple.CoreSimulator.SimRuntime.iOS-26-5"
IOS_27 = "com.apple.CoreSimulator.SimRuntime.iOS-27-1"

HOME = os.environ["HOME"]
STATE = os.path.join(HOME, ".oracle-simctl.json")


def devices(state):
    def device(udid, name, kind, available=True):
        return {
            "udid": udid,
            "name": name,
            "state": state["states"].get(udid.upper(), "Shutdown"),
            "isAvailable": available,
            "deviceTypeIdentifier": kind,
        }

    return {
        # Only the first runtime and device type have names here; the others fall back to their identifiers.
        "devicetypes": [{"identifier": IPHONE, "name": "iPhone 17 Pro"}],
        "runtimes": [{"identifier": IOS_26, "name": "iOS 26.5"}],
        "devices": {
            IOS_26: [
                device(SHUTDOWN, "iPhone 17 Pro", IPHONE),
                device(BOOTED.lower(), "Demo iPhone", IPHONE),
                device(GONE, "Old", IPHONE, available=False),
                device(BROKEN_SCREEN, "Broken Screen iPhone", IPHONE),
            ],
            IOS_27: [
                device(TEST_DEVICE, "Wonder Control iPhone Duo", DUO),
                device(NIGHTLY, "Wonder Control iPhone Nightly", IPHONE),
                device(DEMO_DUO, "Demo iPhone Duo", DUO),
                device(POOL_LANE, "Wonder Control Pool Lane iphone 0123456789", IPHONE),
            ],
        },
    }


def load():
    if os.path.exists(STATE):
        with open(STATE) as file:
            return json.load(file)
    booted = [BOOTED, TEST_DEVICE, NIGHTLY, DEMO_DUO, BROKEN_SCREEN]
    return {"states": {udid: "Booted" for udid in booted}, "settings": {}}


def save(state):
    with open(STATE + ".partial", "w") as file:
        json.dump(state, file)
    os.replace(STATE + ".partial", STATE)


def png(width, height):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    rows = b"".join(b"\x00" + b"\x00\x00\x00\x00" * width for _ in range(height))
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


def done(out=""):
    sys.stdout.write(out)
    sys.exit(0)


def failed():
    sys.exit(1)


def main(args):
    state = load()
    settings = state["settings"]
    if args[:2] == ["--sdk", "iphonesimulator"] and "clang" in args and "-o" in args:
        # The posture helper's build: any real executable does, since it only runs inside a simulator here.
        shutil.copyfile("/usr/bin/true", args[args.index("-o") + 1])
        os.chmod(args[args.index("-o") + 1], 0o755)
        done()
    if args[:1] != ["simctl"]:
        sys.exit(64)
    rest = args[1:]
    if rest == ["list", "--json"]:
        done(json.dumps(devices(state), indent=2) + "\n")
    known = {udid.upper() for udid in state["states"]} | {SHUTDOWN, GONE, POOL_LANE}
    udid = rest[1] if len(rest) > 1 else ""
    if udid.upper() not in known:
        sys.stderr.write("Invalid device: %s\n" % udid)
        sys.exit(148)
    booted = state["states"].get(udid, "Shutdown") == "Booted"
    verb = rest[0]
    tail = rest[2:]
    if verb == "boot" and tail == []:
        if booted:
            sys.stderr.write("Unable to boot device in current state: Booted\n")
            failed()
        state["states"][udid] = "Booted"
        save(state)
        done()
    if verb == "shutdown" and tail == []:
        if not booted:
            failed()
        state["states"][udid] = "Shutdown"
        save(state)
        done()
    if verb == "bootstatus" and tail == ["-b"]:
        done("Device already booted, nothing to do.\n" if booted else "")
    if verb == "ui" and len(tail) == 1 and tail[0] in ("appearance", "content_size"):
        default = "light" if tail[0] == "appearance" else "large"
        done(settings.get(udid + tail[0], default) + "\n")
    if verb == "ui" and len(tail) == 2 and (tail[0] == "content_size" or tail[1] in ("light", "dark")):
        settings[udid + tail[0]] = tail[1]
        save(state)
        done()
    if verb == "spawn" and tail[:3] == ["defaults", "read", "-g"] and len(tail) == 4:
        if tail[3] == "AppleLanguages":
            done('(\n    "%s",\n    en\n)\n' % settings.get(udid + "AppleLanguages", "en-US"))
        if tail[3] == "AppleLocale":
            done(settings.get(udid + "AppleLocale", "en_US") + "\n")
    if (
        verb == "spawn"
        and len(tail) == 6
        and tail[:3] == ["defaults", "write", "-g"]
        and (tail[3], tail[4]) in (("AppleLanguages", "-array"), ("AppleLocale", "-string"))
    ):
        settings[udid + tail[3]] = tail[5]
        save(state)
        done()
    if verb == "listapps" and tail == []:
        done(
            "{\n"
            '    "com.apple.mobilesafari" =     {\n        ApplicationType = System;\n        CFBundleDisplayName = Safari;\n    };\n'
            '    "com.example.notes" =     {\n        ApplicationType = User;\n        CFBundleDisplayName = "Notes Pro";\n    };\n'
            '    "com.example.zeta" =     {\n        ApplicationType = User;\n        CFBundleName = Zeta;\n    };\n'
            "}\n"
        )
    if verb == "get_app_container" and len(tail) == 1:
        if tail[0] == "com.example.notes":
            done("/oracle/apps/Notes.app\n")
        failed()
    if verb == "privacy" and len(tail) == 3 and tail[:2] == ["reset", "all"]:
        done()
    if verb == "openurl" and len(tail) == 1:
        if "nohandler" in tail[0]:
            failed()
        done()
    if verb == "getenv" and tail == ["HOME"]:
        done("%s/Library/Developer/CoreSimulator/Devices/%s/data\n" % (HOME, udid))
    if (
        verb == "spawn"
        and len(tail) == 3
        and "/wonder-simrig-" in tail[0]
        and tail[1] in ("hinge", "orient")
        and os.access(tail[0], os.X_OK)
    ):
        done("wonder-simrig: dispatched\n")
    if verb == "io" and len(tail) == 3 and tail[:2] == ["screenshot", "--type=png"]:
        with open(tail[2], "wb") as file:
            file.write(b"GIF89a not a png" if udid == BROKEN_SCREEN else png(3, 2))
        done()
    sys.exit(64)


main(sys.argv[1:])

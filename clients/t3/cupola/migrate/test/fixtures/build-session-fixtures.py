#!/usr/bin/env python3
"""Builds sessions/{codex,claude}.json from the repository's synthetic session-replay fixtures.

No models, no provider account, no owner data: the content is the seeded synthetic todo project of
scripts/generate-session-fixtures.py (scripts/session-fixtures.md). Run it from the repository root,
with scratch directories outside the repository:

    python3.12 scripts/generate-session-fixtures.py --output /tmp/cupola-migrate/bundles
    for p in codex claude; do
      python3.12 scripts/replay-session-fixture.py --bundle /tmp/cupola-migrate/bundles/$p.json \
        --output /tmp/cupola-migrate/.local/$p
    done
    python3.12 clients/t3/cupola/migrate/test/fixtures/build-session-fixtures.py /tmp/cupola-migrate/.local

It starts each prepared replay runtime, reads the whole history the way the host does
(thread/turns/list, thread/items/list), keeps a covering slice of turns (every item type, a failed
and an interrupted turn, an image attachment, a helper thread) and writes it here. The slice is what
test/fixtures/runtime.mjs serves to the tests, so check.sh needs neither Python nor the bundles.
"""
import base64
import json
import pathlib
import subprocess
import sys

KEEP = [0, 1, 2, 3, 4, 6, 9, 10, 11, 234, 243]
WORKSPACE = "/fixture/workspace"


def page_all(launcher, provider):
    config = json.loads((launcher.parent / "config.json").read_text())
    args = [str(launcher), "app-server", "--stdio"] if provider == "codex" else [str(launcher), "--state-dir", str(launcher.parent / "state")]
    process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    counter = [0]

    def request(method, params):
        counter[0] += 1
        process.stdin.write(json.dumps({"method": method, "id": counter[0], "params": params}) + "\n")
        process.stdin.flush()
        while True:
            frame = json.loads(process.stdout.readline())
            if frame.get("id") == counter[0]:
                return frame["result"]

    request("initialize", {"clientInfo": {"name": "wonder", "title": "Cupola", "version": "fixture"}, "capabilities": {"experimentalApi": True}})
    process.stdin.write(json.dumps({"method": "initialized", "params": {}}) + "\n")
    process.stdin.flush()

    def everything(method, thread, extra):
        rows, cursor = [], None
        while True:
            result = request(method, {"threadId": thread, "limit": 100, "cursor": cursor, **extra})
            rows += result["data"]
            cursor = result.get("nextCursor")
            if not cursor:
                return rows

    threads = {}
    for key in ("threadId", "childThreadId"):
        thread = config[key]
        threads[key] = {
            "turns": everything("thread/turns/list", thread, {"itemsView": "notLoaded", "includeHistoryRevision": True}),
            "items": everything("thread/items/list", thread, {"sortDirection": "asc"}),
        }
    process.kill()
    return config, threads


def main():
    prepared = pathlib.Path(sys.argv[1])
    out = pathlib.Path(__file__).parent / "sessions"
    for provider in ("codex", "claude"):
        launcher = prepared / provider / "replay-runtime"
        config, threads = page_all(launcher, provider)
        workspace = str(launcher.parent / "workspace")
        keep = {f"{provider}-turn-{index:04d}" for index in KEEP}
        main_thread = threads["threadId"]
        fixture = {
            "about": "Synthetic. Built by build-session-fixtures.py from scripts/generate-session-fixtures.py (seed 47, 320 turns).",
            "provider": provider,
            "threadId": config["threadId"],
            "childThreadId": config["childThreadId"],
            "nativeSessionId": config["nativeSessionId"],
            "workspace": WORKSPACE,
            "assets": {
                name: base64.b64encode((launcher.parent / "workspace" / name).read_bytes()).decode()
                for name in ("preview.png", "notes.txt")
            },
            "turns": [turn for turn in main_thread["turns"] if turn["id"] in keep],
            "items": [entry for entry in main_thread["items"] if entry["turnId"] in keep],
            "child": threads["childThreadId"],
        }
        text = json.dumps(fixture, separators=(",", ":"), ensure_ascii=False, sort_keys=True).replace(workspace, WORKSPACE)
        (out / f"{provider}.json").write_text(text + "\n")
        print(provider, len(fixture["turns"]), "turns", len(fixture["items"]), "items", len(text), "bytes")


main()

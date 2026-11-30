#!/usr/bin/env python3
"""Stands where a scenario's computer helper stands and passes its stdio through unchanged, noting
every line in <this file>.log: what the host wrote to the helper and what the helper wrote back.
The Rust host's recorder writes these lines itself; a host with no recorder is observed here.
The real helper is beside this file as <this file>.real."""
import json
import os
import subprocess
import sys
import threading

here = os.path.abspath(__file__)
if "--dock" in sys.argv[1:]:
    # A one-shot dock listing: the host's recorder has no hook on it (it notes a session helper's
    # stdio and source discovery), so no recording holds its output. Run it untouched.
    os.execv(here + ".real", [here] + sys.argv[1:])
log = os.open(here + ".log", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
child = subprocess.Popen([here + ".real"] + sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE)


def note(to, line):
    text = line[:-1] if line.endswith(b"\n") else line
    entry = json.dumps({"to": to, "line": text.decode("utf-8", "replace")}) + "\n"
    os.write(log, entry.encode("utf-8"))


def to_helper():
    try:
        for line in iter(sys.stdin.buffer.readline, b""):
            note("helper", line)
            child.stdin.write(line)
            child.stdin.flush()
    except (BrokenPipeError, ValueError):
        pass
    try:
        child.stdin.close()
    except (BrokenPipeError, ValueError):
        pass


threading.Thread(target=to_helper, daemon=True).start()
try:
    for line in iter(child.stdout.readline, b""):
        note("host", line)
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
except BrokenPipeError:
    pass
sys.exit(child.wait())

#!/usr/bin/env python3
"""A scripted computer helper for the oracle driver: it answers the host's stdio protocol
(crates/wonderd/src/computer_sessions.rs) with fixed values and captures nothing."""
import json
import os
import sys
import time


def out(message):
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()


args = sys.argv[1:]
if args[:1] == ["--discover-sources"]:
    for line in sys.stdin:
        query = json.loads(line)
        sources = [
            {
                "kind": "window",
                "id": "app:%s#%d" % (app, index + 1),
                "appId": app,
                "name": app.split(".")[-1],
                "appName": app.split(".")[-1],
                "windowTitle": "Window %d" % (index + 1),
            }
            for index, app in enumerate(query.get("apps") or [])
        ]
        out({"available": True, "sources": sources, "capture": {"available": True, "liveQualityChange": True}})
    sys.exit(0)
if args[:1] == ["--dock"]:
    out(
        {
            "available": True,
            "pinned": [
                {"id": "org.oracle.Files", "name": "Files", "running": True},
                {"id": "org.oracle.Terminal", "name": "Terminal", "running": False},
            ],
            "recent": [{"id": "org.oracle.Editor", "name": "Editor", "running": True}],
        }
    )
    sys.exit(0)
if args[:1] == ["--launch-app"]:
    sys.exit(1 if args[1:2] == ["org.oracle.Broken"] else 0)

session = None
generation = 1
SOURCE = "display:1"
# Whether the host's answer to "start a view" already knows this helper's capabilities depends
# on which is faster. The driver decides: the helper answers nothing until the driver has that
# answer and makes this file (the helper's environment is filtered, so the path comes from $0).
GATE = os.path.join(os.path.dirname(os.path.abspath(sys.argv[0])), "oracle-helper-go")


def wait_for_driver():
    deadline = time.monotonic() + 15
    while not os.path.exists(GATE) and time.monotonic() < deadline:
        time.sleep(0.01)



def status(state, source=None, revision=0, **more):
    value = {
        "state": state,
        "sessionID": session,
        "generation": generation,
        "sourceID": source,
        "geometryRevision": revision,
    }
    value.update(more)
    return value


def signal(event, **more):
    value = {"event": event, "sessionID": session, "generation": generation, "peerRevision": "p1"}
    value.update(more)
    return value


RESULTS = {
    "control.consent": {"granted": True},
    "control.activate": {"activated": True},
    "control.input": {"accepted": True},
    "control.heartbeat": {"renewed": True},
    "capture.setQuality": {"accepted": True},
}

for line in sys.stdin:
    wait_for_driver()
    request = json.loads(line)
    method = request.get("method")
    params = request.get("params") or {}
    session = params.get("sessionID", session)
    generation = params.get("generation", generation)
    number = request.get("id")
    if method == "capabilities":
        out(
            {
                "id": number,
                "result": {
                    "protocolVersion": 1,
                    "control": {"available": True, "provider": "xtest-x11-v1", "requiresAccessibility": False},
                    "capture": {"available": True, "liveQualityChange": True},
                },
            }
        )
    elif method == "capture.prepare":
        out({"id": number, "result": {"status": status("awaitingSource")}})
    elif method == "capture.pick":
        out({"id": number, "result": {"status": status("awaitingSource")}})
        out(
            {
                "event": "capture.sourceSelected",
                "status": status("ready", SOURCE, 1),
                "source": {"id": SOURCE, "title": "Display", "kind": "display", "width": 1920, "height": 1080, "scale": 1},
            }
        )
    elif method == "capture.start":
        out({"id": number, "result": {}})
        out(signal("signal.peerReady"))
        out(signal("signal.offer", type="offer", sdp="v=0\r\na=oracle-offer\r\n"))
        out(
            signal(
                "signal.candidate",
                candidate="candidate:1 1 udp 2122260223 192.0.2.10 54321 typ host",
                sdpMid="0",
                sdpMLineIndex=0,
            )
        )
    elif method == "signal.answer":
        out({"id": number, "result": {}})
        frame = {"sessionID": session, "generation": generation, "sourceWidth": 1920, "sourceHeight": 1080, "scale": 1}
        out({"event": "capture.frameMetadata", "status": status("capturing", SOURCE, 1, lastFrame=frame)})
        out(signal("signal.peerState", state="connected"))
    elif method == "stop":
        out({"id": number, "result": {}})
        break
    else:
        out({"id": number, "result": RESULTS.get(method, {})})

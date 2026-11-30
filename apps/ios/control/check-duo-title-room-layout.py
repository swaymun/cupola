#!/usr/bin/env python3
"""Audit the chat's title pill on the Duo from `wonderctl tree --json` frames.

Usage: check-duo-title-room-layout.py TREE.json
On the Duo the system's vertical bar holds the Chats button and the context ring, so the
horizontal bar has nothing beside the title: a title of 22 letters or more gets a pill at
least 233 pt wide ("Tidy the settings screen" whole is 234 pt; it was 217 pt unfolded and
228 pt folded, ending in an ellipsis, while the bar still kept 72 pt clear on each side for
buttons that are not there), and the pill stays inside the
chat's column: it ends no further right than the composer's Send button does.
Accessibility frames only; the matching PNG shows the title's letters.
"""
import json
import sys
from pathlib import Path

tree = json.loads(Path(sys.argv[1]).read_text())
if isinstance(tree, dict) and "accessibility" in tree:
    tree = json.loads(tree["accessibility"]["output"])


def nodes(value):
    if isinstance(value, list):
        for child in value:
            yield from nodes(child)
    elif isinstance(value, dict):
        yield value
        yield from nodes(value.get("children", []))


found = {}
for node in nodes(tree):
    identifier = node.get("AXUniqueId")
    if identifier in ("conversation-title-menu", "send-message", "stop-response", "message-draft") and node.get("frame"):
        found.setdefault(identifier, node)

pill, draft = found.get("conversation-title-menu"), found.get("message-draft")
send = found.get("send-message") or found.get("stop-response")
if not pill or not draft or not send:
    sys.exit("duo title room: the title pill, the draft or Send is not on screen")
title = (pill.get("AXLabel") or "").split(",")[0]
frame, column_end = pill["frame"], send["frame"]["x"] + send["frame"]["width"]
problems = []
MINIMUM = 233
if len(title) >= 22 and frame["width"] < MINIMUM:
    problems.append(f"the pill for “{title}” is {frame['width']:.0f} pt wide (at least {MINIMUM}): "
                    "BarGeometry.buttonsInRail should free the bar's button clearance")
if frame["x"] + frame["width"] > column_end + 1:
    problems.append(f"the pill ends at {frame['x'] + frame['width']:.0f}, past the chat column's {column_end:.0f}")
if frame["x"] < draft["frame"]["x"] - 40:
    problems.append(f"the pill starts at {frame['x']:.0f}, left of the chat column ({draft['frame']['x']:.0f})")
if problems:
    sys.exit("duo title room: " + "; ".join(problems))
print(f"duo title room ok: “{title}” pill {frame['width']:.0f} pt, column ends at {column_end:.0f}")

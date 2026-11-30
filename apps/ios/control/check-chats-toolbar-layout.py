#!/usr/bin/env python3
"""Audit the Chats list's icon buttons from `wonderctl tree --json` frames.

Usage: check-chats-toolbar-layout.py TREE.json
The header's buttons (New chat, Add Project, the options menu, the bell) and the Usage and
Settings buttons under the list stop growing at the first accessibility text size: each stays
at most 64 pt wide, none overlaps the next, and the header row ends where Search ends, so it
never runs under the Duo's vertical bar. Uncapped at the largest size, New chat alone was
about 55 pt of glyph in a row of five and Usage drew over Settings.
Accessibility frames only: a glyph can still overflow a fixed frame, so the PNG stays the proof
for Usage and Settings.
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


HEADER = ["sidebar-new-chat", "sidebar-add-project", "sidebar-session-filter"]
FOOTER = ["sidebar-usage", "sidebar-settings"]
frames = {}
for node in nodes(tree):
    identifier = node.get("AXUniqueId")
    if identifier in HEADER + FOOTER + ["sidebar-search", "sidebar-needs-you"] and node.get("frame"):
        frames.setdefault(identifier, node["frame"])
missing = [i for i in HEADER + FOOTER + ["sidebar-search"] if i not in frames]
if missing:
    sys.exit(f"chats toolbar: missing {missing}")
problems = []
for row in (HEADER + (["sidebar-needs-you"] if "sidebar-needs-you" in frames else []), FOOTER):
    for identifier in row:
        if frames[identifier]["width"] > 64:
            problems.append(f"{identifier} is {frames[identifier]['width']:.0f} pt wide (at most 64)")
    for first, second in zip(row, row[1:]):
        end = frames[first]["x"] + frames[first]["width"]
        if end > frames[second]["x"] + 1:
            problems.append(f"{first} ends at {end:.0f}, over {second} at {frames[second]['x']:.0f}")
last = HEADER[-1] if "sidebar-needs-you" not in frames else "sidebar-needs-you"
search_end = frames["sidebar-search"]["x"] + frames["sidebar-search"]["width"]
if frames[last]["x"] + frames[last]["width"] > search_end + 24:
    problems.append(f"the header's last button ends at {frames[last]['x'] + frames[last]['width']:.0f}, past Search ({search_end:.0f})")
if problems:
    sys.exit("chats toolbar: " + "; ".join(problems))
print("chats toolbar ok: " + ", ".join(f"{i} {frames[i]['width']:.0f} pt" for i in HEADER + FOOTER))

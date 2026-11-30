#!/usr/bin/env python3
"""Audit the Chats list's Needs you inbox from `wonderctl tree --json` frames.

Usage: check-needs-you-layout.py TREE.json
The waiting requests drop in directly under the toolbar and Search follows directly under them:
the list is as tall as its rows, so no empty band sits above or below it (it once took all the
height offered, about a hundred points more than two rows need).
Accessibility frames only; the matching PNG shows the rows.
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


frames, rows = {}, []
for node in nodes(tree):
    frame, identifier = node.get("frame"), node.get("AXUniqueId")
    if not frame or not identifier:
        continue
    frames.setdefault(identifier, frame)
    if identifier.startswith("needs-you:"):
        rows.append(frame)

missing = [i for i in ["sidebar-needs-you", "sidebar-search"] if i not in frames]
if missing or not rows:
    sys.exit(f"needs-you layout: missing {missing or 'needs-you rows'}")

bell, search = frames["sidebar-needs-you"], frames["sidebar-search"]
top, bottom = min(r["y"] for r in rows), max(r["y"] + r["height"] for r in rows)
# The toolbar's and Search's own padding, with room for large text; a band is 50 pt or more.
LIMIT = 36
above, below = top - (bell["y"] + bell["height"]), search["y"] - bottom
problems = []
if above > LIMIT:
    problems.append(f"{above:.0f} pt between the toolbar and the first request (limit {LIMIT})")
if below > LIMIT:
    problems.append(f"{below:.0f} pt between the last request and Search (limit {LIMIT})")
if problems:
    sys.exit("needs-you layout: " + "; ".join(problems))
print(f"needs-you layout ok: {len(rows)} rows, {above:.0f} pt above, {below:.0f} pt below")

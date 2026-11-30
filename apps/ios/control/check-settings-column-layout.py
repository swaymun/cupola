#!/usr/bin/env python3
"""Audit Settings' columns, from `wonderctl tree --json` frames.

Usage: check-settings-column-layout.py TREE.json
One column (iPhone, folded Duo, an iPad with Chats hidden or a narrow window): the search field, which spans
the settings list's rows, reaches near the window's trailing edge (less the Duo's side rail and the list's
margins), so no page sits beside it.
Two columns (`settings-split-page` on screen: iPad beside Chats, unfolded Duo): the root list ends before the
page column starts, the page column is at least 360 pt wide and reaches the window's trailing edge, and the
search field stays inside the root's column. Accessibility frames only.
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


window, frames, labels = None, {}, []
for node in nodes(tree):
    frame = node.get("frame")
    if node.get("type") == "Application" and frame and window is None:
        window = frame
    if frame and node.get("AXUniqueId") and node["AXUniqueId"] not in frames:
        frames[node["AXUniqueId"]] = frame
    labels.append(node.get("AXLabel") or "")
# The list's own frame reads empty on the Duo cover; its first row is a reliable stand-in.
if window is None or "settings-search-field" not in frames:
    sys.exit("settings column: missing the Application frame or settings-search-field")
lst = frames["settings-search-field"]
errors = []
page = frames.get("settings-split-page")
if page and page.get("width", 0) > 0:
    root = frames.get("settings-split-root") or lst
    right = window["x"] + window["width"]
    if lst["x"] + lst["width"] > page["x"] + 1:
        errors.append(f"search field ends at {lst['x'] + lst['width']:.0f}, past the page column at {page['x']:.0f}")
    if root["x"] + root["width"] > page["x"] + 1:
        errors.append(f"root column ends at {root['x'] + root['width']:.0f}, over the page column at {page['x']:.0f}")
    if page["width"] < 360:
        errors.append(f"page column is {page['width']:.0f} pt wide")
    if page["x"] + page["width"] < right - 1:
        errors.append(f"page column ends at {page['x'] + page['width']:.0f}, window at {right:.0f}")
    if errors:
        sys.exit("settings columns: " + "; ".join(errors))
    print(f"settings columns ok: root {root['x']:.0f}..{root['x'] + root['width']:.0f}, page {page['x']:.0f}..{page['x'] + page['width']:.0f} of window {window['width']:.0f}")
    sys.exit(0)
# Duo's vertical bar takes about 90 pt on the right when unfolded; rows are inset about 20 pt.
if lst["x"] + lst["width"] < window["x"] + window["width"] - 150:
    errors.append(f"search field ends at {lst['x'] + lst['width']:.0f}, window at {window['x'] + window['width']:.0f}: room for a second column")
if any("Settings detail" in label for label in labels):
    errors.append("a Settings detail pane is on screen")
if errors:
    sys.exit("settings column: " + "; ".join(errors))
print(f"settings column ok: search field {lst['x']:.0f}..{lst['x'] + lst['width']:.0f} of window {window['width']:.0f}")

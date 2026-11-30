#!/usr/bin/env python3
"""Audit the half-open Duo's full-screen computer view from accessibility frames.

Usage: check-computer-half-open-layout.py TREE.json --expect keyboard-down|keyboard-up
TREE is `wonderctl tree --json` of the open cover in the laptop pose (hinge 90).
Checks: the probe says `laptop: true`; the actions are a column at the picture's
trailing edge; the key row sits below the picture. keyboard-down saves the
picture's frame; keyboard-up needs the system keyboard below the key row and the
picture's frame within 2 pt of the saved one (the cover must not shrink to the
space above the keyboard). Pixels (no unpainted strip) need the matching PNG.
"""
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("capture", type=Path)
parser.add_argument("--controlling", action="store_true", help="unused; accepted from wonderctl")
parser.add_argument("--expect", required=True, choices=["keyboard-down", "keyboard-up"])
args = parser.parse_args()
tree = json.loads(args.capture.read_text())
if isinstance(tree, dict) and "accessibility" in tree:
    tree = json.loads(tree["accessibility"]["output"])
SAVED = Path(__file__).resolve().parents[3] / ".local/control/half-open-picture.json"


def nodes(value):
    if isinstance(value, list):
        for child in value:
            yield from nodes(child)
    elif isinstance(value, dict):
        yield value
        yield from nodes(value.get("children", []))


frames, values, keys = {}, {}, []
for node in nodes(tree):
    identifier, frame = node.get("AXUniqueId"), node.get("frame")
    if identifier and frame and identifier not in frames:
        frames[identifier] = frame
        values[identifier] = node.get("AXValue") or ""
    if frame and node.get("AXLabel") in tuple("qwertyuiop") and node.get("type") in ("Button", "Key"):
        keys.append(frame)


def need(identifier):
    if identifier not in frames:
        raise SystemExit(f"{identifier}: not in {args.capture.name}; capture the open half-open cover")
    return frames[identifier]


problems = []
need("computer-session-exit-full-screen")
if "laptop: true;" not in values.get("computer-viewport-appearances", ""):
    problems.append(f"the cover left the laptop pose: {values.get('computer-viewport-appearances', 'no probe')!r}")
picture, actions, row = need("computer-session-preview"), need("computer-session-actions"), need("computer-session-shortcuts-row")
if actions["height"] <= actions["width"]:
    problems.append(f"the actions are a row ({actions['width']:.0f}x{actions['height']:.0f} pt), not a column")
if abs(actions["x"] - (picture["x"] + picture["width"])) > 2:
    problems.append(f"the actions column starts at x {actions['x']:.0f}, not at the picture's trailing edge "
                    f"{picture['x'] + picture['width']:.0f}")
if row["y"] < picture["y"] + picture["height"]:
    problems.append(f"the key row (y {row['y']:.0f}) is not below the picture (bottom {picture['y'] + picture['height']:.0f})")

shape = {k: round(picture[k], 1) for k in ("x", "y", "width", "height")}
if args.expect == "keyboard-down":
    if not problems:
        SAVED.parent.mkdir(parents=True, exist_ok=True)
        SAVED.write_text(json.dumps(shape))
else:
    if not keys:
        problems.append("no system keyboard in the tree")
    elif row["y"] + row["height"] > min(k["y"] for k in keys) + 1:
        problems.append(f"the key row (bottom {row['y'] + row['height']:.0f}) is under the keyboard (top {min(k['y'] for k in keys):.0f})")
    if not SAVED.is_file():
        problems.append(f"no keyboard-down picture saved at {SAVED}; run --expect keyboard-down first")
    else:
        before = json.loads(SAVED.read_text())
        moved = {k: shape[k] - before[k] for k in shape if abs(shape[k] - before[k]) > 2}
        if moved:
            problems.append(f"the picture changed with the keyboard up: {before} -> {shape}")
if problems:
    raise SystemExit("; ".join(problems))
print(f"half-open {args.expect}: laptop, picture {shape}, actions column, key row "
      f"y {row['y']:.0f}" + (f", keyboard top {min(k['y'] for k in keys):.0f}" if keys else ""))

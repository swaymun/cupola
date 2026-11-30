#!/usr/bin/env python3
"""What changed on the wire between two versions of t3-contracts.schema.json (the phone's view of T3).

    git show <old-commit>:clients/t3/schema/t3-contracts.schema.json > /tmp/old.schema.json
    python3 -I clients/t3/schema/wire-diff.py /tmp/old.schema.json [clients/t3/schema/t3-contracts.schema.json]

Run it after a T3 pull, once generate.ts has rewritten the schema. It compares every named shape
(`$defs`) and every root, and prints one line per change:

    BREAKS-READ   the phone would fail to decode what the server now sends: a field it requires is gone
                  or optional now, or a field's type changed
    BREAKS-SEND   the server would refuse what the phone sends: a new required field, a removed field,
                  a removed value or union member, a changed type
    swift-rename  the same shape under a new name: the generator names a shape after the shortest
                  export that equals it, so a new upstream export can rename a Swift type (`T3<Name>`)
                  with nothing changing on the wire
    additive      a new optional field, a new value of an open enum, a new union member, a new shape:
                  the Swift port decodes these (unknown keys are ignored, unknown values and tags
                  decode as `unknown`)

A shape is judged as read, sent, or both, by the roots that reach it (`roots[].direction`).
Exit 0 always; the last line counts each class.
"""
import json
import pathlib
import sys

TAG_KEYS = ("type", "kind", "_tag", "status", "source", "outcome", "method", "state")


def load(path):
    return json.loads(pathlib.Path(path).read_text())


def refs(node, out):
    if isinstance(node, dict):
        ref = node.get("$ref")
        if isinstance(ref, str):
            out.add(ref.rsplit("/", 1)[-1])
        for value in node.values():
            refs(value, out)
    elif isinstance(node, list):
        for value in node:
            refs(value, out)


def directions(document):
    """def name -> {"read", "send"}: the directions of the roots that reach it."""
    defs = document["$defs"]
    reach = {}
    for root in document["roots"].values() if isinstance(document["roots"], dict) else document["roots"]:
        direction = root.get("direction", "read")
        seen, queue = set(), set()
        refs(root, queue)
        while queue:
            name = queue.pop()
            if name in seen or name not in defs:
                continue
            seen.add(name)
            refs(defs[name], queue)
        for name in seen:
            reach.setdefault(name, set()).add(direction)
    return reach


def inline(node, defs, stack=()):
    """`node` with each `$ref` into `defs` replaced by its body (a shape inside itself stays a `$ref`)."""
    if isinstance(node, list):
        return [inline(value, defs, stack) for value in node]
    if not isinstance(node, dict):
        return node
    ref = node.get("$ref")
    if isinstance(ref, str):
        name = ref.rsplit("/", 1)[-1]
        if name in defs and name not in stack:
            return inline(defs[name], defs, stack + (name,))
        return node
    return {key: inline(value, defs, stack) for key, value in node.items() if key != "$defs"}


def root_schema(root):
    """A root's schema: a `$ref` into the document's `$defs`, or a schema carrying its own `$defs`."""
    schema = root.get("schema", root)
    own = schema.get("$defs") if isinstance(schema, dict) else None
    return inline(schema, own) if own else schema


def literal(schema):
    if not isinstance(schema, dict):
        return None
    if "const" in schema:
        return schema["const"]
    enum = schema.get("enum")
    if isinstance(enum, list) and len(enum) == 1:
        return enum[0]
    return None


def member_key(member, index):
    """A stable name for a union member: its $ref, its tag literal, or its type."""
    if not isinstance(member, dict):
        return f"#{index}"
    if "$ref" in member:
        return member["$ref"].rsplit("/", 1)[-1]
    for key in TAG_KEYS:
        value = literal(member.get("properties", {}).get(key))
        if value is not None:
            return f"{key}={value}"
    value = literal(member)
    if value is not None:
        return f"={value!r}"
    kind = member.get("type")
    return f"<{kind}>" if isinstance(kind, str) else f"#{index}"


def members(schema):
    for key in ("anyOf", "oneOf"):
        if isinstance(schema.get(key), list):
            keyed = {}
            for index, member in enumerate(schema[key]):
                name = member_key(member, index)
                while name in keyed:
                    name += "'"
                keyed[name] = member
            return keyed
    return None


def shape(schema):
    if not isinstance(schema, dict):
        return repr(schema)
    if "$ref" in schema:
        return schema["$ref"].rsplit("/", 1)[-1]
    if "enum" in schema:
        return "enum"
    if "const" in schema:
        return f"const {schema['const']!r}"
    if "anyOf" in schema or "oneOf" in schema:
        return "union"
    kind = schema.get("type")
    if kind == "array":
        return f"array<{shape(schema.get('items', {}))}>"
    return str(kind)


RENAMED = {}  # old def name -> new def name, where the two bodies are equal


def diff(old, new, path, out):
    """Appends (kind, path, text): kind is removed-required, removed-optional, added-required,
    added-optional, now-optional, now-required, type, constraint, value-added, value-removed,
    member-added, member-removed, renamed."""
    if old == new or not isinstance(old, dict) or not isinstance(new, dict):
        if old != new:
            out.append(("type", path, f"{shape(old)} -> {shape(new)}"))
        return
    old_members, new_members = members(old), members(new)
    if old_members is not None and new_members is not None:
        gone = old_members.keys() - new_members.keys()
        came = new_members.keys() - old_members.keys()
        for name in sorted(gone):
            if RENAMED.get(name) in came:
                out.append(("renamed", path, f"{name} -> {RENAMED[name]}"))
                came = came - {RENAMED[name]}
            else:
                out.append(("member-removed", path, name))
        for name in sorted(came):
            out.append(("member-added", path, name))
        for name in old_members.keys() & new_members.keys():
            diff(old_members[name], new_members[name], f"{path}[{name}]", out)
        return
    if isinstance(old.get("enum"), list) and isinstance(new.get("enum"), list):
        for value in old["enum"]:
            if value not in new["enum"]:
                out.append(("value-removed", path, repr(value)))
        for value in new["enum"]:
            if value not in old["enum"]:
                out.append(("value-added", path, repr(value)))
        return
    if shape(old) != shape(new):
        if RENAMED.get(shape(old)) == shape(new):
            out.append(("renamed", path, f"{shape(old)} -> {shape(new)}"))
        else:
            out.append(("type", path, f"{shape(old)} -> {shape(new)}"))
        return
    old_props, new_props = old.get("properties", {}), new.get("properties", {})
    old_required, new_required = set(old.get("required", [])), set(new.get("required", []))
    for name in old_props.keys() - new_props.keys():
        out.append(("removed-required" if name in old_required else "removed-optional", f"{path}.{name}", shape(old_props[name])))
    for name in new_props.keys() - old_props.keys():
        out.append(("added-required" if name in new_required else "added-optional", f"{path}.{name}", shape(new_props[name])))
    for name in old_props.keys() & new_props.keys():
        if name in old_required and name not in new_required:
            out.append(("now-optional", f"{path}.{name}", shape(new_props[name])))
        if name not in old_required and name in new_required:
            out.append(("now-required", f"{path}.{name}", shape(new_props[name])))
        diff(old_props[name], new_props[name], f"{path}.{name}", out)
    for key in ("items", "additionalProperties"):
        if isinstance(old.get(key), dict) or isinstance(new.get(key), dict):
            diff(old.get(key, {}), new.get(key, {}), f"{path}[]" if key == "items" else f"{path}{{}}", out)
    for key in ("minLength", "maxLength", "minimum", "maximum", "pattern", "format"):
        if old.get(key) != new.get(key):
            out.append(("constraint", path, f"{key} {old.get(key)!r} -> {new.get(key)!r}"))


READ_BREAKS = {"removed-required", "now-optional", "type"}
# A decoder does not check lengths or patterns; the server does, on what it is sent.
SEND_BREAKS = {"added-required", "now-required", "removed-required", "removed-optional", "type", "constraint", "value-removed", "member-removed"}


def classify(kind, reach):
    if kind == "renamed":
        return ["swift-rename"]
    classes = []
    if "read" in reach and kind in READ_BREAKS:
        classes.append("BREAKS-READ")
    if "send" in reach and kind in SEND_BREAKS:
        classes.append("BREAKS-SEND")
    return classes or ["additive"]


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    old = load(sys.argv[1])
    new = load(sys.argv[2] if len(sys.argv) > 2 else pathlib.Path(__file__).resolve().parent / "t3-contracts.schema.json")
    old_reach, new_reach = directions(old), directions(new)
    counts = {}
    lines = []

    def report(kind, path, text, reach):
        for label in classify(kind, reach):
            counts[label] = counts.get(label, 0) + 1
            lines.append(f"{label:<12} {'/'.join(sorted(reach)) or '-':<9} {kind:<17} {path}  {text}")

    removed = sorted(old["$defs"].keys() - new["$defs"].keys())
    added = sorted(new["$defs"].keys() - old["$defs"].keys())
    for name in removed:
        twin = next((other for other in added if new["$defs"][other] == old["$defs"][name]), None)
        if twin is not None:
            RENAMED[name] = twin
            report("renamed", name, f"-> {twin} (Swift: T3{name} -> T3{twin}); same shape", set())
        else:
            report("removed-optional", name, "shape no longer named (its users are listed where they changed)", set())
    for name in added:
        if name not in RENAMED.values():
            report("added-optional", name, "new shape", set())
    for name in sorted(old["$defs"].keys() & new["$defs"].keys()):
        changes = []
        diff(old["$defs"][name], new["$defs"][name], name, changes)
        reach = old_reach.get(name, set()) | new_reach.get(name, set())
        for kind, path, text in changes:
            report(kind, path, text, reach)
    old_roots = old["roots"] if isinstance(old["roots"], dict) else {r["name"]: r for r in old["roots"]}
    new_roots = new["roots"] if isinstance(new["roots"], dict) else {r["name"]: r for r in new["roots"]}
    for name in sorted(old_roots.keys() | new_roots.keys()):
        if name not in new_roots or name not in old_roots:
            report("type", f"root {name}", "removed" if name not in new_roots else "added", {"read", "send"})
            continue
        changes = []
        direction = {new_roots[name].get("direction", "read")}
        diff(root_schema(old_roots[name]), root_schema(new_roots[name]), f"root {name}", changes)
        for kind, path, text in changes:
            report(kind, path, text, direction)
    order = {"BREAKS-READ": 0, "BREAKS-SEND": 1, "swift-rename": 2, "additive": 3}
    for line in sorted(lines, key=lambda l: (order[l.split()[0]], l)):
        print(line)
    print("total: " + ", ".join(f"{counts.get(label, 0)} {label}" for label in order))


if __name__ == "__main__":
    main()

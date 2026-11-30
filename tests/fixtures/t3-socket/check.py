#!/usr/bin/env python3
"""Checks the t3.socket vectors against T3's contracts and against each other.

    python3 -I tests/fixtures/t3-socket/check.py

Fails (exit 1) when a file is not JSON, a tag or command type in allow-list.json
is not in T3's contracts at the imported commit (clients/t3/upstream), a table row has
no allowed vector, a device kind has no refused vector, or a signed vector does
not verify with tests/contracts/native/signing-v1.json's key. Prints the
contracts' file:line per group and the tag counts. Regenerate with generate.py.
"""
import base64
import hashlib
import json
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE))
import generate  # noqa: E402  (same directory; reads the contracts the same way)

failures = []


def fail(message):
    failures.append(message)


def load(name):
    try:
        return json.loads((HERE / name).read_text())
    except (OSError, json.JSONDecodeError) as error:
        fail(f"{name}: {error}")
        return {}


def ranges(locations):
    by_file = {}
    for location in locations:
        path, line = location.rsplit(":", 1)
        by_file.setdefault(path, []).append(int(line))
    return "; ".join(f"{path}:{min(lines)}-{max(lines)}" if len(lines) > 1 else f"{path}:{lines[0]}"
                     for path, lines in by_file.items())


def main():
    files = sorted(p.name for p in HERE.glob("*.json"))
    expected = ["allow-list.json", "approval.json", "http.json", "interrupt.json", "limits.json",
                "requests.json", "stream.json"]
    if files != expected:
        fail(f"files {files} != {expected}")
    data = {name: load(name) for name in files}
    allow, requests, approval = data["allow-list.json"], data["requests.json"], data["approval.json"]
    tags, commands = generate.contract_tables()

    allowed_frames = {}
    refused = {}
    for vector in requests.get("vectors", []) + approval.get("vectors", []):
        kind = vector["deviceKind"]
        frames = vector.get("sequence") or [vector["frame"]]
        expects = vector["expect"] if isinstance(vector["expect"], list) else [vector["expect"]]
        for frame, expect in zip(frames, expects):
            try:
                parsed = json.loads(frame)
            except json.JSONDecodeError:
                parsed = None
            if not isinstance(parsed, dict) or parsed.get("_tag") != "Request" or not isinstance(parsed.get("tag"), str):
                key = None
            elif parsed["tag"] == generate.DISPATCH and isinstance(parsed.get("payload"), dict):
                key = ("command", parsed["payload"].get("type"))
            else:
                key = ("tag", parsed["tag"])
            if "forward" in expect:
                allowed_frames.setdefault(kind, set()).add(key)
                forward = json.loads(expect["forward"])
                if isinstance(parsed, dict) and parsed.get("_tag") == "Request":
                    if forward.get("headers") != []:
                        fail(f"{vector['name']}: forwarded Request keeps headers")
                    if dict(parsed, headers=[]) != forward:
                        fail(f"{vector['name']}: forward differs from the frame beyond headers")
                elif expect["forward"] != frame:
                    fail(f"{vector['name']}: non-Request frame not forwarded verbatim")
            elif "error" in expect:
                refused.setdefault(kind, []).append((key, expect["error"]["data"]["body"]["error"]))

    print(f"Tags and command types per table, with where T3's contracts define them ({generate.COMMIT[:8]}):")
    for kind, table in allow.get("kinds", {}).items():
        print(f"\n{kind}:")
        tag_count = 0
        for group, names in table["groups"].items():
            missing = [n for n in names if n not in tags]
            if missing:
                fail(f"{kind}/{group}: not in T3's contracts: {missing}")
            tag_count += len(names)
            print(f"  {group} ({len(names)}): {ranges(tags[n] for n in names if n in tags)}")
            for n in names:
                if n != generate.DISPATCH and ("tag", n) not in allowed_frames.get(kind, set()):
                    fail(f"{kind}: no allowed vector for {n}")
        extra = generate.BROWSER_EXTRA_COMMANDS if kind == "browser" else []
        missing = [c for c in table["commands"] if c not in commands and c not in extra]
        present = [c for c in extra if c in commands]
        if present:
            fail(f"{kind}: now in T3's contracts, drop from BROWSER_EXTRA_COMMANDS: {present}")
        if missing:
            fail(f"{kind}: command types not in T3's contracts: {missing}")
        print(f"  dispatchCommand types ({len(table['commands'])}): "
              f"{ranges(commands[c] for c in table['commands'] if c in commands)}")
        for c in table["commands"]:
            if ("command", c) not in allowed_frames.get(kind, set()):
                fail(f"{kind}: no allowed vector for command {c}")
        kinds_refused = {error for _, error in refused.get(kind, [])}
        for needed in ["tag_not_allowed", "command_not_allowed", "malformed_frame",
                       "approval_signature_required"]:
            if needed not in kinds_refused:
                fail(f"{kind}: no refused vector for {needed}")
        print(f"  total: {tag_count} tags, {len(table['commands'])} command types; "
              f"refused vectors: {len(refused.get(kind, []))}")
        for key, error in refused.get(kind, []):
            if error not in ("tag_not_allowed", "command_not_allowed"):
                continue
            if key and key[0] == "tag" and any(key[1] in names for names in table["groups"].values()):
                fail(f"{kind}: {key[1]} is both allowed and refused")
            if key and key[0] == "command" and key[1] in table["commands"]:
                fail(f"{kind}: command {key[1]} is both allowed and refused")

    browser = allow["kinds"]["browser"]
    by_design = allow["browserRefusedByDesign"]
    for name in by_design["tags"]:
        if name not in tags:
            fail(f"refused-by-design tag {name} not in T3's contracts")
        if any(name in names for names in browser["groups"].values()):
            fail(f"browser allows refused-by-design tag {name}")
    for name in by_design["commands"]:
        if name not in commands or name in browser["commands"]:
            fail(f"refused-by-design command {name} unknown or allowed")
    print(f"\nbrowser: refused by design: {len(by_design['tags'])} tags, {len(by_design['commands'])} command types")
    every_tag = set(tags)
    covered = {n for names in browser["groups"].values() for n in names} | set(by_design["tags"])
    print(f"T3 tags in no browser row and not refused by design (the web app does not call them): "
          f"{sorted(every_tag - covered)}")

    check_signatures(approval)
    check_limits(data["limits.json"])
    check_http(data["http.json"])
    check_steps(data["stream.json"], "stream.json")
    check_steps(data["interrupt.json"], "interrupt.json")

    if failures:
        print("\nFAIL")
        for message in failures:
            print(f"  - {message}")
        sys.exit(1)
    print("\nOK")


def check_signatures(approval):
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

    context = approval["context"]
    key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), bytes.fromhex(context["publicKeyX963Hex"]))

    def verifies(transcript, signature):
        raw = base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4))
        der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
        try:
            key.verify(der, transcript, ec.ECDSA(hashes.SHA256()))
            return True
        except InvalidSignature:
            return False

    # The algorithm is the one approval.resolve uses: its own fixture must verify.
    native = json.loads((generate.ROOT / "tests/contracts/native/signing-v1.json").read_text())
    for fixture in native["fixtures"]:
        if not verifies(bytes.fromhex(fixture["transcriptHex"]), fixture["signature"]):
            fail("signing-v1.json's own fixture does not verify with this checker")

    def transcript_for(frame, now):
        request = json.loads(frame)
        payload = request["payload"]
        headers = [value for name, value in request["headers"] if name == generate.APPROVAL_HEADER]
        if not headers:
            return "approval_signature_required", None
        try:
            header = json.loads(headers[0])
            assert isinstance(header, dict) and header.get("expectedState") == "pending"
        except (json.JSONDecodeError, AssertionError):
            return "approval_signature_invalid", None
        body = generate.jcs(payload)
        target = f"/t3/threads/{payload['threadId']}/runtime-requests/{payload['requestId']}"
        transcript = "\n".join(["wonder-action-v1", "runtime-request.respond", target,
                                hashlib.sha256(body.encode()).hexdigest(), header["actionNonce"],
                                context["sessionBinding"], context["deviceId"], context["hostInstallationId"],
                                str(header["issuedAtMs"]), "pending"]).encode()
        if not verifies(transcript, header["signature"]):
            return "approval_signature_invalid", transcript
        if abs(now - header["issuedAtMs"]) > 60_000:
            return "approval_signature_stale", transcript
        return header["actionNonce"], transcript

    for vector in approval["vectors"]:
        used = set()
        frames = vector.get("sequence") or [vector["frame"]]
        expects = vector["expect"] if isinstance(vector["expect"], list) else [vector["expect"]]
        for frame, expect in zip(frames, expects):
            outcome, transcript = transcript_for(frame, context["nowMs"])
            if outcome in used:
                outcome = "approval_nonce_used"
            elif not outcome.startswith("approval_"):
                used.add(outcome)
                outcome = "forward"
            got = "forward" if "forward" in expect else expect["error"]["data"]["body"]["error"]
            if got != outcome:
                fail(f"approval.json {vector['name']}: expected {got}, the rules give {outcome}")
            steps = vector.get("steps")
            if steps and transcript is not None and steps["transcriptHex"] != transcript.hex():
                fail(f"approval.json {vector['name']}: transcriptHex differs")
            if steps and hashlib.sha256(steps["canonicalBody"].encode()).hexdigest() != steps["bodySha256"]:
                fail(f"approval.json {vector['name']}: bodySha256 differs")


def build(spec):
    template, fill, size = spec["template"], spec["fill"], spec["frameBytes"]
    frame = template.replace("@FILL@", fill * (size - (len(template.encode()) - len("@FILL@"))))
    if len(frame.encode()) != size:
        fail(f"limits.json: built frame is {len(frame.encode())} bytes, not {size}")
    return frame


def check_limits(limits):
    for vector in limits["vectors"]:
        if "build" in vector:
            frame = build(vector["build"])
            parts = -(-len(frame.encode()) // vector["build"]["partBytes"])
            over = len(frame.encode()) > limits["maxInboundFrameBytes"]
            answers = vector["expect"]["sendAnswers"]
            if len(answers) not in (parts, parts + 1):
                fail(f"limits.json {vector['name']}: {len(answers)} answers for {parts} parts")
            if over != ("error" in json.dumps(answers[-1])):
                fail(f"limits.json {vector['name']}: refusal does not match the limit")
            # Each part, with its envelope, fits the 256 KiB request.
            part = frame[: vector["build"]["partBytes"]]
            envelope = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "t3.send",
                                   "params": {"id": "t3s_1", "frame": part, "more": True}})
            if len(envelope.encode()) > 256 * 1024:
                fail(f"limits.json {vector['name']}: a part does not fit the request limit")
        elif "partBytes" in vector["expect"]:
            sizes = vector["expect"]["partBytes"]
            if sum(sizes) != vector["t3FrameBytes"] or max(sizes) > limits["outboundPartBytes"]:
                fail(f"limits.json {vector['name']}: parts do not add up")


def check_http(http):
    for entry in http["served"]:
        rest = entry["path"][len("/api/v1/t3/"):]
        if not entry["path"].startswith("/api/v1/t3/") or entry["t3"] != "/api/" + rest:
            fail(f"http.json: {entry['path']} does not map to {entry['t3']}")
    upload = http["upload"]
    data = b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * upload["bytes"]["pngSignatureThenRange256Times"]
    if len(data) != upload["bytes"]["length"] or hashlib.sha256(data).hexdigest() != upload["bytes"]["sha256"]:
        fail("http.json: upload bytes do not match length/sha256")
    # Every chunk a step sends fits the chunk limit ("<base64 of bytes A..B>").
    for step in upload["steps"]:
        body = step.get("c", {}).get("params", {}).get("body", "")
        match = re.fullmatch(r"<base64 of bytes (\d+)\.\.(\d+)>", body)
        if match and int(match[2]) - int(match[1]) > upload["maxChunkBytes"]:
            fail(f"http.json: a chunk of {int(match[2]) - int(match[1])} bytes is over maxChunkBytes")


def check_steps(doc, name):
    for step in doc["steps"]:
        for side in ("c", "h"):
            if side in step and step[side].get("jsonrpc") != "2.0":
                fail(f"{name}: step without jsonrpc 2.0: {step}")
        if "frame" in step:
            json.loads(step["frame"])
        for side in ("c", "h"):
            frame = step.get(side, {}).get("params", {}).get("frame") if isinstance(step.get(side), dict) else None
            if isinstance(frame, str):
                json.loads(frame)


if __name__ == "__main__":
    main()

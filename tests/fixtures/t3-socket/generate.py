#!/usr/bin/env python3
"""Writes the t3.socket test vectors (docs/protocol/RPC.md, "T3 socket").

    python3 -I tests/fixtures/t3-socket/generate.py

Reads T3's contracts from clients/t3/upstream at the commit clients/t3/upstream.json names (byte-identical to
upstream; see its UPSTREAM.md) and the test signing key in
tests/contracts/native/signing-v1.json. Needs Python's `cryptography` package for
the signed vectors. A signature approval.json already has for the same transcript is kept, so a
rerun on an unchanged tree changes nothing. Then regenerate the host's tables and check (it prints both commands).
"""
import base64
import hashlib
import json
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
UPSTREAM = ROOT / "clients/t3/upstream"
CONTRACTS = UPSTREAM / "packages/contracts/src"
# The imported commit: scripts/t3-pull writes it, so a pull needs no edit here.
COMMIT = json.loads((ROOT / "clients/t3/upstream.json").read_text())["commit"]

DISPATCH = "orchestration.dispatchCommand"
APPROVAL_HEADER = "x-cupola-approval"
MAX_IN = 256 * 1024
MAX_OUT = 16 * 1024 * 1024
PART_OUT = 384 * 1024

# The phone's table: plan T3-BACKEND.md 2.2 "Source after", with its wildcards
# narrowed to what the phone does today (GitActions.swift: commit, push, pull,
# open a pull request, merge, auto-merge; PullRequests.swift: a thread's pull
# requests with checks) and without worktrees or the PR workbench (2.1).
PHONE_TAGS = {
    "Chats list": ["orchestration.subscribeShell", "orchestration.getOlderSettledThreads",
                   "orchestration.getArchivedShellSnapshot"],
    "Open chat": ["orchestration.subscribeThread", "orchestration.getTurnItem"],
    "Writes": [DISPATCH],
    # W18-HOST-P0: the model picker's refresh re-probes the computer's providers.
    "New chat, models": ["subscribeServerConfig", "server.getConfig", "server.refreshProviders"],
    "Secrets": ["secrets.answerRequest"],
    "Fork, rewind, subagents": ["orchestration.getThreadFamily"],
    "Search": ["orchestration.searchThreads", "orchestration.searchThread"],
    "Attachments, tool output": ["attachments.createUploadUrl", "assets.createUrl",
                                 "assets.persistChatAttachments",
                                 "orchestration.subscribeCommandOutput"],
    "Git, pull requests": ["vcs.refreshStatus", "vcs.listRefs", "vcs.pull", "git.runStackedAction",
                           "pullRequests.list", "pullRequests.linkedThreads", "pullRequests.detail",
                           "pullRequests.checks", "pullRequests.runAction"],
    "Workspace files": ["projects.readFile", "projects.searchEntries", "projects.listEntries"],
    # PH-T3-DIFFS: a turn's and a chat's diff, and the branch review view (read-only).
    "Diffs and review": ["orchestration.getTurnDiff", "orchestration.getFullThreadDiff",
                         "review.getBranchCommits", "review.getDiffPreview", "review.getDiffFileContents"],
    # W18-PHONE-PROJECT-SETUP: clone a repository into a new Project, with its progress.
    "Projects": ["projects.mutate", "filesystem.browse", "projectClone.start", "projectClone.cancel",
                 "projectClone.retry", "subscribeProjectClones"],
    # W18-PHONE-PROJECT-SETUP: a New chat in a worktree starts with its first message, as T3's composer does.
    "New chat in a worktree": ["orchestration.launchThread"],
    "Automations": ["scheduledTasks.subscribe", "scheduledTasks.upsert", "scheduledTasks.setEnabled",
                    "scheduledTasks.delete", "scheduledTasks.runNow"],
    "Settings, usage": ["server.updateSettings", "server.getUsageSummary"],
    # Settings > Providers (PS-PROVIDERS, owner 2026-11-17): sign in to a
    # provider and install its CLI on the computer from the phone.
    "Provider sign-in": ["provider.auth.start", "provider.auth.subscribe", "provider.auth.respond",
                         "provider.auth.complete", "provider.auth.cancel", "provider.auth.logout",
                         "provider.auth.removeMethod"],
    "Provider install": ["provider.install.start", "provider.install.subscribe",
                         "provider.install.cancel", "provider.install.remove"],
    # PHONE-PROVIDER-UPDATE (owner 2026-11-19): a provider page's Update runs T3's own
    # updater. T3 guards it itself: it refuses a provider with no one-click update
    # (ServerProviderUpdateError) and a session without the providers scope.
    "Provider update": ["server.updateProvider"],
    # Any agent T3 offers, ACP registry agents included.
    "ACP agents": ["server.searchAcpRegistry", "server.prepareAcpRegistryAgent",
                   "server.uninstallAcpRegistryManagedBinary"],
    # W18-PHONE-T3-RPC: the phone's Terminal is T3's (the host's own terminal module is gone):
    # a chat's shells, open, the output stream, input, size and close. Not clear or observe.
    "Terminal": ["subscribeTerminalMetadata", "terminal.open", "terminal.attach", "terminal.write",
                 "terminal.resize", "terminal.close"],
}
PHONE_COMMANDS = [
    "message.dispatch", "queued-run.edit", "queued-run.reorder", "queued-run.cancel",
    "queued-run.start", "queue.resume",
    "queued-message.promote-to-steer", "run.interrupt", "thread.create", "runtime-request.respond",
    "thread.fork", "checkpoint.rollback", "subagent.stop", "thread.metadata.update", "thread.pin",
    "thread.unpin", "thread.archive", "thread.unarchive", "thread.delete", "thread.visit",
    "thread.mark-unread",
    # The composer's mode chips: runtimeMode and interactionMode.
    "thread.runtime-mode.set", "thread.interaction-mode.set",
    # W18-HOST-P0: the model picker: a model within the provider, or another provider.
    "thread.model-selection.set", "provider.switch",
    # W18-IOS-SIDEBAR-T3 (owner 2026-11-23): the phone's Settled shelf is T3's: settle and un-settle.
    "thread.settle", "thread.unsettle",
    # W18-PHONE-STOP-BACKGROUND: Stop background work ends a chat's background tasks (T3's thread.stop).
    "thread.stop",
    # W18-PHONE-SNOOZE-SHELF: the phone's Snoozed shelf is T3's: snooze until a time, and wake.
    "thread.snooze", "thread.unsnooze",
]

# What the browser does not get although T3's web app calls it: features the
# fork removes (plan 5.3 T3-STRIP) or that Cupola Host owns.
BROWSER_REFUSED = {
    "cloud.getRelayClientStatus": "T3 Connect relay (removed, T3-STRIP)",
    "cloud.installRelayClient": "T3 Connect relay (removed, T3-STRIP)",
    "guestShare.create": "guest links (removed, T3-STRIP)",
    "peerLinks.list": "peer links (removed, T3-STRIP)",
    "peerLinks.link": "peer links (removed, T3-STRIP)",
    "peerLinks.unlink": "peer links (removed, T3-STRIP)",
    "peerLinks.answerRequest": "peer links (removed, T3-STRIP)",
    # v0.1.12: a linked environment's names and threads, and pairing through one.
    "peerLinks.names": "peer links (removed, T3-STRIP)",
    "peerLinks.subscribeThread": "peer links (removed, T3-STRIP)",
    "peerLinks.threadHistoryPage": "peer links (removed, T3-STRIP)",
    "peerLinks.threadItem": "peer links (removed, T3-STRIP)",
    "peerLinks.pairClient": "peer links (removed, T3-STRIP)",
    "peerLinks.pairLink": "peer links (removed, T3-STRIP)",
    "server.updateServer": "self-update (removed; Cupola Host updates the fork)",
    "server.updateServerWithProgress": "self-update (removed; Cupola Host updates the fork)",
    "server.commitDesktopUpdate": "self-update (removed; Cupola Host updates the fork)",
    "server.checkOtlpEndpoint": "OTLP export (removed, T3-STRIP)",
}
# Tags the browser gets although the scan of T3's web app does not find them by
# name. T3 lists sourceControl.cloneRepository in its own client permission
# table (clientRpcPermissions.ts) and its clone flows may reach it; the browser
# on the same computer is the computer's owner, so a clone is theirs to start.
BROWSER_EXTRA = ["sourceControl.cloneRepository"]
# Command types the browser keeps although T3 at COMMIT lacks them: Cupola's own
# addition from the extension's former copy of the contracts. The host forwards
# it and T3 answers with its own decoding failure until the fork has it
# (clients/t3/cupola/modules/t3-socket/test/allowList.test.ts names it).
BROWSER_EXTRA_COMMANDS = ["thread.worktree.move"]
BROWSER_REFUSED_PREFIXES = {
    "preview.": "Playwright preview (removed, T3-STRIP)",
}
# subscribeDiscoveredLocalServers is not refused (W18-CHROME-DEV-SERVERS): it is a read-only list of
# the dev servers a chat's terminal or agent started (T3 authorizes it with orchestration:read), and
# the browser runs on the same computer, so it opens one as its own tab. Opening one in T3's
# Playwright preview and stopping one (preview.*) stay refused.
BROWSER_REFUSED_PREVIEW_STREAMS = ["subscribePreviewEvents"]
BROWSER_REFUSED_COMMANDS = {
    "thread.guest-share.close": "guest links (removed, T3-STRIP)",
    "thread.guest-message.dismiss": "guest links (removed, T3-STRIP)",
}


def compact(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def jcs(value):
    """RFC 8785 for the values these vectors use (ASCII keys, strings, integers)."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def contract_tables():
    def block(path, start):
        lines = path.read_text().splitlines()
        out, inside = {}, False
        for number, line in enumerate(lines, 1):
            if line.startswith(start):
                inside = True
                continue
            if inside and line.startswith("}"):
                break
            match = re.match(r'\s*(\w+): "([^"]+)"', line)
            if inside and match:
                out[match.group(2)] = f"{path.relative_to(ROOT)}:{number}"
        return out

    tags = block(CONTRACTS / "rpc.ts", "export const WS_METHODS")
    tags.update(block(CONTRACTS / "orchestrationV2.ts", "export const ORCHESTRATION_V2_WS_METHODS"))
    o2 = (CONTRACTS / "orchestrationV2.ts").read_text().splitlines()
    start = next(i for i, l in enumerate(o2) if l.startswith("export const OrchestrationV2Command ="))
    end = next(i for i in range(start, len(o2)) if o2[i].startswith("]);"))
    commands = {}
    for i in range(start, end + 1):
        match = re.match(r'    type: Schema\.Literal\("([^"]+)"\)', o2[i])
        if match:
            commands[match.group(1)] = f"{(CONTRACTS / 'orchestrationV2.ts').relative_to(ROOT)}:{i + 1}"
    return tags, commands


def web_calls(tags, commands):
    """Tags and command types T3's web app (apps/web, client-runtime) names, tests excluded."""
    used = set()
    keys = {}
    for path, start in [(CONTRACTS / "rpc.ts", "export const WS_METHODS"),
                        (CONTRACTS / "orchestrationV2.ts", "export const ORCHESTRATION_V2_WS_METHODS")]:
        inside = False
        for line in path.read_text().splitlines():
            if line.startswith(start):
                inside = True
                continue
            if inside and line.startswith("}"):
                break
            match = re.match(r'\s*(\w+): "([^"]+)"', line)
            if inside and match:
                keys[(start.split()[-1], match.group(1))] = match.group(2)
    for directory in ["apps/web/src", "packages/client-runtime/src"]:
        for path in sorted((UPSTREAM / directory).rglob("*.ts*")):
            if ".test." in path.name or path.suffix not in (".ts", ".tsx"):
                continue
            text = path.read_text(errors="ignore")
            for group, key in re.findall(r"\b(WS_METHODS|ORCHESTRATION_V2_WS_METHODS)\.(\w+)", text):
                if (group, key) in keys:
                    used.add(keys[(group, key)])
            for literal in re.findall(r'"([A-Za-z][\w.-]+)"', text):
                if literal in tags:
                    used.add(literal)
    text = (UPSTREAM / "packages/client-runtime/src/operations/commands.ts").read_text()
    names = set(re.findall(r'type: "([\w.-]+)"', text))
    names |= set(re.findall(r'\| "([\w.-]+)"', text))
    names |= set(re.findall(r'simpleThreadCommand\("([\w.-]+)"', text))
    return used, sorted(n for n in names if n in commands)


def request(rid, tag, payload, headers=None):
    return compact({"_tag": "Request", "id": str(rid), "tag": tag, "payload": payload,
                    "headers": headers or []})


def command_payload(kind, n):
    base = {"type": kind, "commandId": f"cmd-{n}", "threadId": "thread-1"}
    extra = {
        "message.dispatch": {"messageId": "msg-1", "text": "Hello", "attachments": [],
                             "dispatchMode": {"type": "queue_after_active"}},
        "queued-run.edit": {"runId": "run-2", "text": "Edited"},
        "queued-run.reorder": {"runId": "run-2", "beforeRunId": None},
        "queued-run.cancel": {"runId": "run-2"},
        "queued-run.start": {"runId": "run-2"},
        "queued-message.promote-to-steer": {"queuedRunId": "run-2", "targetRunId": "run-1"},
        "run.interrupt": {"runId": "run-1"},
        "subagent.stop": {"runId": "run-1", "subagentId": "node-1"},
        "checkpoint.rollback": {"scopeId": "scope-1", "checkpointId": "checkpoint-1"},
        "thread.metadata.update": {"title": "Renamed"},
        "thread.runtime-mode.set": {"runtimeMode": "approval-required"},
        "thread.interaction-mode.set": {"interactionMode": "plan"},
        "runtime-request.respond": {"requestId": "rr-1", "decision": "accept"},
        "thread.user-input.dismiss": {"requestId": "rr-1"},
        "prepared-run.retry": {"runId": "run-1"},
        "provider-session.detach": {"providerSessionId": "ps-1"},
    }.get(kind, {})
    return {**base, **extra}


def refusal(code, status, error, message, **extra):
    return {"error": {"code": code, "message": message,
                      "data": {"httpStatus": status, "body": {"error": error, **extra}}}}


NOT_FROM_HERE = "This isn't available from this device."


def main():
    tags, commands = contract_tables()
    used, browser_commands_all = web_calls(tags, commands)

    phone_tags = [t for group in PHONE_TAGS.values() for t in group]
    browser_tags = sorted(
        t for t in used | set(BROWSER_EXTRA)
        if t not in BROWSER_REFUSED
        and not any(t.startswith(p) for p in BROWSER_REFUSED_PREFIXES)
        and t not in BROWSER_REFUSED_PREVIEW_STREAMS
    )
    browser_refused = dict(BROWSER_REFUSED)
    for t in sorted(used):
        for prefix, reason in BROWSER_REFUSED_PREFIXES.items():
            if t.startswith(prefix):
                browser_refused[t] = reason
    for t in BROWSER_REFUSED_PREVIEW_STREAMS:
        browser_refused[t] = BROWSER_REFUSED_PREFIXES["preview."]
    browser_commands = sorted(c for c in set(browser_commands_all) | set(BROWSER_EXTRA_COMMANDS)
                              if c not in BROWSER_REFUSED_COMMANDS)

    def group_of(tag):
        if tag.startswith("orchestration."):
            return "orchestration"
        if tag.startswith("subscribe"):
            return "subscriptions"
        return tag.split(".")[0]

    browser_groups = {}
    for t in browser_tags:
        browser_groups.setdefault(group_of(t), []).append(t)

    allow_list = {
        "comment": "Which Effect RPC Request tags and orchestration.dispatchCommand command types "
                   "t3.socket forwards, per device kind (docs/protocol/RPC.md, \"T3 socket\"). "
                   "A tablet uses the phone's table. Every name exists in T3's contracts at the "
                   "commit below (check.py prints file:line). Generated by generate.py.",
        "contractsCommit": COMMIT,
        "approvalHeader": APPROVAL_HEADER,
        "kinds": {
            "phone": {"groups": PHONE_TAGS, "commands": PHONE_COMMANDS,
                      "signedCommands": ["runtime-request.respond"]},
            "browser": {"groups": browser_groups, "commands": browser_commands,
                        "signedCommands": ["runtime-request.respond"]},
        },
        "browserRefusedByDesign": {"tags": browser_refused, "commands": BROWSER_REFUSED_COMMANDS},
    }
    write("allow-list.json", allow_list)

    # Requests: one allowed vector per tag and per command type for each kind,
    # then the refusals.
    vectors = []
    rid = 1
    for kind, kind_tags, kind_commands in [("phone", phone_tags, PHONE_COMMANDS),
                                           ("browser", browser_tags, browser_commands)]:
        for tag in kind_tags:
            if tag == DISPATCH:
                continue
            frame = request(rid, tag, {})
            vectors.append({"name": f"{kind} may call {tag}", "deviceKind": kind, "frame": frame,
                            "expect": {"forward": frame}})
            rid += 1
        for n, command in enumerate(kind_commands, 1):
            if command == "runtime-request.respond":
                continue  # signed: approval.json
            frame = request(rid, DISPATCH, command_payload(command, n))
            vectors.append({"name": f"{kind} may dispatch {command}", "deviceKind": kind,
                            "frame": frame, "expect": {"forward": frame}})
            rid += 1

    def refused(kind, name, frame, expect):
        vectors.append({"name": name, "deviceKind": kind, "frame": frame, "expect": expect})

    for kind, tag in [("phone", "terminal.clear"), ("phone", "server.signalProcess"),
                      ("phone", "cloud.installRelayClient"), ("phone", "cloud.getRelayClientStatus"),
                      ("phone", "peerLinks.link"), ("phone", "guestShare.create"),
                      ("phone", "server.updateServer"), ("phone", "server.updateServerWithProgress"),
                      ("phone", "server.commitDesktopUpdate"),
                      ("browser", "cloud.installRelayClient"), ("browser", "guestShare.create"),
                      ("browser", "peerLinks.link"), ("browser", "server.updateServer"),
                      ("browser", "preview.open")]:
        refused(kind, f"{kind} may not call {tag}", request(900, tag, {}),
                refusal(-32003, 403, "tag_not_allowed", NOT_FROM_HERE, tag=tag))
    for kind in ["phone", "browser"]:
        refused(kind, f"{kind}: a tag T3 does not have", request(901, "orchestration.doesNotExist", {}),
                refusal(-32003, 403, "tag_not_allowed", NOT_FROM_HERE, tag="orchestration.doesNotExist"))
        for command in ["prepared-run.release", "delegated_task.request", "thread.guest-share.open",
                        "thread.guest-share.close", "thread.guest-message.dismiss"]:
            refused(kind, f"{kind} may not dispatch {command}",
                    request(902, DISPATCH, {"type": command, "commandId": "cmd-x", "threadId": "thread-1"}),
                    refusal(-32003, 403, "command_not_allowed", NOT_FROM_HERE, commandType=command))
        refused(kind, f"{kind}: dispatchCommand without a type", request(903, DISPATCH, {"commandId": "c"}),
                refusal(-32003, 403, "command_not_allowed", NOT_FROM_HERE, commandType=None))
        for label, frame in [("not JSON", "{\"_tag\":\"Request\""),
                             ("an array", "[]"),
                             ("no tag", compact({"_tag": "Request", "id": "904", "payload": {}, "headers": []})),
                             ("a numeric id", compact({"_tag": "Request", "id": 904, "tag": "server.getConfig",
                                                       "payload": {}, "headers": []})),
                             ("an unknown key", compact({"_tag": "Request", "id": "904", "tag": "server.getConfig",
                                                         "payload": {}, "headers": [], "extra": 1})),
                             ("headers that are not pairs", compact({"_tag": "Request", "id": "904",
                                                                     "tag": "server.getConfig", "payload": {},
                                                                     "headers": [["a"]]}))]:
            refused(kind, f"{kind}: a malformed frame ({label})", frame,
                    refusal(-32602, None, "malformed_frame", "This isn't a message Cupola can pass on."))
        refused(kind, f"{kind}: a frame kind clients do not send",
                compact({"_tag": "Chunk", "requestId": "1", "values": []}),
                refusal(-32003, 403, "frame_not_allowed", NOT_FROM_HERE, frameTag="Chunk"))
    for kind in ["phone", "browser"]:
        for frame in [compact({"_tag": "Ack", "requestId": "1"}),
                      compact({"_tag": "Interrupt", "requestId": "1"}),
                      compact({"_tag": "Ping"}), compact({"_tag": "Eof"})]:
            vectors.append({"name": f"{kind} may send {json.loads(frame)['_tag']}", "deviceKind": kind,
                            "frame": frame, "expect": {"forward": frame}})
        with_headers = request(905, "server.getConfig", {}, [["authorization", "Bearer someone-else"],
                                                            ["x-cupola-approval", "{}"]])
        vectors.append({"name": f"{kind}: client headers are dropped", "deviceKind": kind,
                        "frame": with_headers, "expect": {"forward": request(905, "server.getConfig", {})}})
    for v in vectors:
        if "error" in v["expect"] and v["expect"]["error"]["data"]["httpStatus"] is None:
            del v["expect"]["error"]["data"]["httpStatus"]
    write("requests.json", {
        "comment": "One t3.send frame each: the text a client passes as `frame`, and what the host does "
                   "with it: `forward` is the exact text written to T3's socket (compare parsed JSON when "
                   "a header was dropped), `error` is t3.send's JSON-RPC error; a refused frame is not "
                   "forwarded and the socket stays open. Payloads are not checked by the host (T3 checks "
                   "them), so most are {}. Generated by generate.py.",
        "vectors": vectors,
    })

    write("approval.json", approval_vectors())
    write("limits.json", limit_vectors())
    write("stream.json", stream_vectors())
    write("interrupt.json", interrupt_vectors())
    write("http.json", http_vectors())
    # The host's tables are generated from allow-list.json by the module's own (Node) script.
    print("wrote tests/fixtures/t3-socket/*.json; then: "
          "node clients/t3/cupola/modules/t3-socket/scripts/generate-allow-list.ts && "
          "python3 -I tests/fixtures/t3-socket/check.py")


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def approval_vectors():
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature

    keys = json.loads((ROOT / "tests/contracts/native/signing-v1.json").read_text())
    private = ec.derive_private_key(int(keys["testPrivateKeyHex"], 16), ec.SECP256R1())
    context = {"deviceId": "device-01", "sessionBinding": "csrf-01", "hostInstallationId": "install-1",
               "nowMs": 1762992030000, "publicKeyX963Hex": keys["publicKeyX963Hex"]}

    # ECDSA signatures are randomized (this cryptography has no RFC 6979 signing): a signature the
    # committed approval.json already has for the same transcript is kept, so a rerun changes nothing.
    public = private.public_key()
    try:
        previous = re.findall(r'signature[\\":]+([A-Za-z0-9_-]{86})', (HERE / "approval.json").read_text())
    except OSError:
        previous = []

    def reuse(transcript):
        for signature in previous:
            raw = base64.urlsafe_b64decode(signature + "==")
            der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
            try:
                public.verify(der, transcript.encode(), ec.ECDSA(hashes.SHA256()))
                return signature
            except InvalidSignature:
                continue
        return None

    def sign(payload, nonce, issued):
        body = jcs(payload)
        digest = hashlib.sha256(body.encode()).hexdigest()
        target = f"/t3/threads/{payload['threadId']}/runtime-requests/{payload['requestId']}"
        transcript = "\n".join(["wonder-action-v1", "runtime-request.respond", target, digest, nonce,
                                context["sessionBinding"], context["deviceId"],
                                context["hostInstallationId"], str(issued), "pending"])
        signature = reuse(transcript)
        if signature is None:
            der = private.sign(transcript.encode(), ec.ECDSA(hashes.SHA256()))
            r, s = decode_dss_signature(der)
            signature = b64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
        header = compact({"actionNonce": nonce, "issuedAtMs": issued, "expectedState": "pending",
                          "signature": signature})
        return body, digest, target, transcript, header

    payload = command_payload("runtime-request.respond", 1)
    payload["commandId"] = "cmd-respond-1"
    body, digest, target, transcript, header = sign(payload, "nonce-respond-1", 1762992000000)
    signed = request(50, DISPATCH, payload, [[APPROVAL_HEADER, header]])
    stripped = request(50, DISPATCH, payload)

    answers = {"type": "runtime-request.respond", "commandId": "cmd-respond-2", "threadId": "thread-1",
               "requestId": "rr-2", "answers": {"q2": ["Second"], "q1": "First"}}
    a_body, a_digest, a_target, a_transcript, a_header = sign(answers, "nonce-respond-2", 1762992000000)

    tampered = dict(payload, decision="acceptForSession")
    stale_body = sign(payload, "nonce-respond-3", 1762992030000 - 60001)
    vectors = [
        {"name": "phone: a signed respond is verified, then forwarded without the header",
         "deviceKind": "phone", "frame": signed,
         "steps": {"canonicalBody": body, "bodySha256": digest, "target": target,
                   "transcriptHex": transcript.encode().hex()},
         "expect": {"forward": stripped}},
        {"name": "browser: the same rules", "deviceKind": "browser",
         "frame": request(51, DISPATCH, payload, [[APPROVAL_HEADER, sign(payload, "nonce-respond-b", 1762992000000)[4]]]),
         "expect": {"forward": request(51, DISPATCH, payload)}},
        {"name": "phone: answers to questions are signed in canonical (RFC 8785) form",
         "deviceKind": "phone", "frame": request(52, DISPATCH, answers, [[APPROVAL_HEADER, a_header]]),
         "steps": {"canonicalBody": a_body, "bodySha256": a_digest, "target": a_target,
                   "transcriptHex": a_transcript.encode().hex()},
         "expect": {"forward": request(52, DISPATCH, answers)}},
        {"name": "phone: unsigned respond", "deviceKind": "phone", "frame": stripped,
         "expect": refusal(-32001, 401, "approval_signature_required",
                           "Answer this request on a paired device that can sign it.")},
        {"name": "browser: unsigned respond", "deviceKind": "browser", "frame": stripped,
         "expect": refusal(-32001, 401, "approval_signature_required",
                           "Answer this request on a paired device that can sign it.")},
        {"name": "phone: the decision changed after signing", "deviceKind": "phone",
         "frame": request(53, DISPATCH, tampered, [[APPROVAL_HEADER, header]]),
         "expect": refusal(-32001, 401, "approval_signature_invalid", "The answer's signature doesn't match.")},
        {"name": "phone: a header that is not the signature object", "deviceKind": "phone",
         "frame": request(54, DISPATCH, payload, [[APPROVAL_HEADER, "nonce-respond-1"]]),
         "expect": refusal(-32001, 401, "approval_signature_invalid", "The answer's signature doesn't match.")},
        {"name": "phone: signed more than a minute ago", "deviceKind": "phone",
         "frame": request(55, DISPATCH, payload, [[APPROVAL_HEADER, stale_body[4]]]),
         "expect": refusal(-32012, 412, "approval_signature_stale",
                           "This answer is out of date. Try again.")},
        {"name": "phone: the same signed respond twice", "deviceKind": "phone",
         "sequence": [signed, signed],
         "expect": [{"forward": stripped},
                    refusal(-32009, 409, "approval_nonce_used", "This answer was already sent.")]},
    ]
    return {
        "comment": "runtime-request.respond inside orchestration.dispatchCommand carries the device's "
                   "action signature in the Request header `x-cupola-approval` (docs/protocol/RPC.md, "
                   "\"T3 socket\"). `context` is the session the host checks against; the key is "
                   "tests/contracts/native/signing-v1.json's test key. `steps` shows the intermediate "
                   "values. `sequence` frames are sent in order on one socket. Generated by generate.py.",
        "context": context,
        "vectors": vectors,
    }


def limit_vectors():
    template = request(60, DISPATCH, {"type": "message.dispatch", "commandId": "cmd-big", "threadId": "thread-1",
                                      "messageId": "msg-big", "text": "@FILL@", "attachments": [],
                                      "dispatchMode": {"type": "queue_after_active"}})
    assert template.count("@FILL@") == 1
    return {
        "comment": "Frame size limits. A `build` frame is `template` with @FILL@ replaced by `fill` "
                   "repeated until the frame is exactly `frameBytes` UTF-8 bytes; it is sent as "
                   "t3.send parts of `partBytes` (the last one shorter; `more: true` on all but the "
                   "last). Generated by generate.py.",
        "maxInboundFrameBytes": MAX_IN,
        "maxOutboundFrameBytes": MAX_OUT,
        "outboundPartBytes": PART_OUT,
        "vectors": [
            {"name": "phone: an inbound frame of exactly 256 KiB is forwarded", "deviceKind": "phone",
             "build": {"template": template, "fill": "a", "frameBytes": MAX_IN, "partBytes": 128 * 1024},
             "expect": {"forward": "the assembled frame", "sendAnswers": [{}, {}]}},
            {"name": "phone: an inbound frame one byte over 256 KiB is refused", "deviceKind": "phone",
             "build": {"template": template, "fill": "a", "frameBytes": MAX_IN + 1, "partBytes": 128 * 1024},
             "expect": {"sendAnswers": [{}, {}, refusal(-32013, 413, "frame_too_large",
                                                        "This message is too large to send.",
                                                        maxBytes=MAX_IN)["error"]],
                        "forward": None, "socketStaysOpen": True}},
            {"name": "browser: the same limit", "deviceKind": "browser",
             "build": {"template": template, "fill": "a", "frameBytes": MAX_IN + 1, "partBytes": 128 * 1024},
             "expect": {"sendAnswers": [{}, {}, refusal(-32013, 413, "frame_too_large",
                                                        "This message is too large to send.",
                                                        maxBytes=MAX_IN)["error"]],
                        "forward": None, "socketStaysOpen": True}},
            {"name": "a 1 MiB frame from T3 arrives as three t3.frame parts",
             "t3FrameBytes": 1024 * 1024,
             "expect": {"partBytes": [PART_OUT, PART_OUT, 1024 * 1024 - 2 * PART_OUT],
                        "more": [True, True, False]}},
            {"name": "a frame from T3 over 16 MiB closes that socket",
             "t3FrameBytes": MAX_OUT + 1,
             "expect": {"notifications": [{"jsonrpc": "2.0", "method": "t3.closed",
                                           "params": {"id": "t3s_1", "code": 1009,
                                                      "reason": "frame_too_large"}}]}},
        ],
    }


def rpc(id_, method, params):
    return {"jsonrpc": "2.0", "id": id_, "method": method, "params": params}


def result(id_, value):
    return {"jsonrpc": "2.0", "id": id_, "result": value}


def note(method, params):
    return {"jsonrpc": "2.0", "method": method, "params": params}


def stream_vectors():
    search = request(1, "orchestration.searchThreadStream", {"threadId": "thread-1", "query": "relay"})
    shell = request(2, "orchestration.subscribeShell", {"afterSequence": 41, "httpSnapshotFallback": True})
    chunk1 = compact({"_tag": "Chunk", "requestId": "1", "values": [{"matches": [], "done": False}]})
    chunk2 = compact({"_tag": "Chunk", "requestId": "1", "values": [{"matches": [], "done": True}]})
    exit_ = compact({"_tag": "Exit", "requestId": "1", "exit": {"_tag": "Success", "value": None}})
    required = compact({"_tag": "Chunk", "requestId": "2", "values": [{"kind": "snapshot-required"}]})
    ack1 = compact({"_tag": "Ack", "requestId": "1"})
    ack2 = compact({"_tag": "Ack", "requestId": "2"})
    return {
        "comment": "One phone connection, in order. `c` is client to host, `h` host to client, `t3` the "
                   "frames on the host's socket to T3 (`out` toward T3, `in` from T3). T3-side values "
                   "are illustrative: the host forwards them without reading them; take T3's exact "
                   "shapes from T3's own tests. A t3.frame can arrive before the answer to the t3.send "
                   "that caused it. Generated by generate.py.",
        "deviceKind": "phone",
        "steps": [
            {"c": rpc(1, "initialize", {"protocolVersion": 1, "clientInfo": {"name": "Cupola"}, "auth": "…"}), "abridged": True},
            {"h": result(1, {"capabilities": {"eventBatches": True, "historyCompression": ["deflate-raw"],
                                              "t3Socket": {"orchestrationProtocol": 2, "deviceKind": "phone",
                                                           "maxInboundFrameBytes": MAX_IN,
                                                           "maxOutboundFrameBytes": MAX_OUT,
                                                           "maxSockets": 4}},
                             "methods": ["…", "t3.open", "t3.send", "t3.close"],
                             "notifications": ["…", "t3.frame", "t3.closed"]}), "abridged": True},
            {"c": rpc(2, "t3.open", {})},
            {"t3": "out", "upgrade": "GET /ws?orchestrationProtocol=2 with the device's T3 session"},
            {"h": result(2, {"id": "t3s_1"})},
            {"c": rpc(3, "t3.send", {"id": "t3s_1", "frame": search})},
            {"t3": "out", "frame": search},
            {"h": result(3, {})},
            {"t3": "in", "frame": chunk1},
            {"h": note("t3.frame", {"id": "t3s_1", "frame": chunk1, "more": False})},
            {"c": rpc(4, "t3.send", {"id": "t3s_1", "frame": ack1})},
            {"t3": "out", "frame": ack1},
            {"h": result(4, {})},
            {"t3": "in", "frame": chunk2},
            {"h": note("t3.frame", {"id": "t3s_1", "frame": chunk2, "more": False})},
            {"c": rpc(5, "t3.send", {"id": "t3s_1", "frame": ack1})},
            {"t3": "out", "frame": ack1},
            {"h": result(5, {})},
            {"t3": "in", "frame": exit_},
            {"h": note("t3.frame", {"id": "t3s_1", "frame": exit_, "more": False})},
            {"c": rpc(6, "t3.send", {"id": "t3s_1", "frame": shell})},
            {"t3": "out", "frame": shell},
            {"t3": "in", "frame": required},
            {"h": note("t3.frame", {"id": "t3s_1", "frame": required, "more": False})},
            {"h": result(6, {})},
            {"c": rpc(7, "t3.send", {"id": "t3s_1", "frame": ack2})},
            {"t3": "out", "frame": ack2},
            {"h": result(7, {})},
            {"c": rpc(8, "http.request", {"method": "GET", "path": "/api/v1/t3/orchestration/shell",
                                          "responseCompression": "deflate-raw"})},
            {"t3": "out", "http": "GET /api/orchestration/shell with x-t3-orchestration-protocol: 2"},
            {"h": result(8, {"status": 200, "contentType": "application/json", "errorCode": None,
                             "bodyEncoding": "deflate-raw", "uncompressedBytes": 18234, "body": "…"}),
             "abridged": True},
            {"c": rpc(9, "t3.close", {"id": "t3s_1"})},
            {"t3": "out", "close": 1000},
            {"h": result(9, {})},
            {"c": rpc(10, "t3.send", {"id": "t3s_1", "frame": ack2})},
            {"h": {"jsonrpc": "2.0", "id": 10, "error": {"code": -32004, "message": "This connection is closed.",
                                                          "data": {"httpStatus": 404,
                                                                   "body": {"error": "socket_not_open"}}}}},
            {"c": rpc(11, "t3.open", {})},
            {"h": result(11, {"id": "t3s_2"})},
            {"t3": "in", "drop": True},
            {"h": note("t3.closed", {"id": "t3s_2", "code": 1006, "reason": ""})},
        ],
    }


def interrupt_vectors():
    sub = request(6, "orchestration.subscribeThread", {"threadId": "thread-1", "afterSequence": 120,
                                                        "acceptBoundedSnapshot": True})
    interrupt = compact({"_tag": "Interrupt", "requestId": "6"})
    synced = compact({"_tag": "Chunk", "requestId": "6", "values": [{"kind": "synchronized"}]})
    exit_ = compact({"_tag": "Exit", "requestId": "6",
                     "exit": {"_tag": "Failure", "cause": [{"_tag": "Interrupt", "fiberId": None}]}})
    return {
        "comment": "A phone leaves a chat: its subscribeThread is interrupted. Same notation as "
                   "stream.json; T3-side values illustrative. Generated by generate.py.",
        "deviceKind": "phone",
        "steps": [
            {"c": rpc(20, "t3.send", {"id": "t3s_1", "frame": sub})},
            {"t3": "out", "frame": sub},
            {"h": result(20, {})},
            {"t3": "in", "frame": synced},
            {"h": note("t3.frame", {"id": "t3s_1", "frame": synced, "more": False})},
            {"c": rpc(21, "t3.send", {"id": "t3s_1", "frame": interrupt})},
            {"t3": "out", "frame": interrupt},
            {"h": result(21, {})},
            {"t3": "in", "frame": exit_},
            {"h": note("t3.frame", {"id": "t3s_1", "frame": exit_, "more": False})},
        ],
    }


def http_vectors():
    served = [
        ("GET", "/api/v1/t3/orchestration/shell", "/api/orchestration/shell"),
        ("GET", "/api/v1/t3/orchestration/shell?omitOlderSettled=true", "/api/orchestration/shell?omitOlderSettled=true"),
        ("GET", "/api/v1/t3/orchestration/threads/thread-1", "/api/orchestration/threads/thread-1"),
        ("GET", "/api/v1/t3/orchestration/threads/thread-1/bounded?compactTurnItems=true",
         "/api/orchestration/threads/thread-1/bounded?compactTurnItems=true"),
        ("GET", "/api/v1/t3/orchestration/threads/thread-1/history?cursor=c1",
         "/api/orchestration/threads/thread-1/history?cursor=c1"),
        ("GET", "/api/v1/t3/assets/a1/photo.png?sig=s&exp=1", "/api/assets/a1/photo.png?sig=s&exp=1"),
        ("POST", "/api/v1/t3/attachments/upload/att-1?sig=s&exp=1", "/api/attachments/upload/att-1?sig=s&exp=1"),
    ]
    refused = [
        ("GET", "/api/v1/t3/auth/session"),
        ("POST", "/api/v1/t3/auth/pairing-token"),
        ("POST", "/api/v1/t3/auth/clients/revoke"),
        ("GET", "/api/v1/t3/projects"),
        ("POST", "/api/v1/t3/connect/relay-config"),
        ("POST", "/api/v1/t3/t3-connect/mint-credential"),
        ("GET", "/api/v1/t3/guest/x"),
        ("POST", "/api/v1/t3/voice/transcribe"),
        ("POST", "/api/v1/t3/orchestration/shell"),
        ("GET", "/api/v1/t3/attachments/upload/att-1"),
        ("GET", "/api/v1/t3/orchestration/threads/thread-1/transcript"),
        ("GET", "/api/v1/t3/orchestration/threads/../shell"),
        ("GET", "/api/v1/t3/orchestration//shell"),
        ("GET", "/api/v1/t3/orchestration/threads/a/b/history"),
    ]
    # Two chunks: each at most 128 KiB (maxChunkBytes), as the contract says of every chunk.
    data = b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 1000
    first, second = data[:131072], data[131072:]
    digest = hashlib.sha256(data).hexdigest()
    path = "/api/v1/t3/attachments/upload/att-1?sig=s&exp=1"
    upload = {"totalBytes": len(data), "sha256": digest, "contentType": "image/png"}
    return {
        "comment": "T3 HTTP paths a sealed device may reach with http.request when the host advertises "
                   "t3Socket: `/api/v1/t3/<rest>` is T3's `/api/<rest>`, with the device's T3 session and "
                   "`x-t3-orchestration-protocol: 2` added by the host. Every other /api/v1/t3/ path is "
                   "-32004. The upload is staged in chunks (`upload`) and posted to T3 whole. The upload "
                   "bytes are 8 PNG signature bytes then bytes 0..255 repeated 1000 times. "
                   "Generated by generate.py.",
        "deviceKinds": ["phone", "browser"],
        "served": [{"method": m, "path": p, "t3": t} for m, p, t in served],
        "refused": [{"method": m, "path": p,
                     "expect": {"error": {"code": -32004, "message": "This isn't available through the relay.",
                                          "data": {"httpStatus": 404}}}} for m, p in refused],
        "upload": {
            "bytes": {"pngSignatureThenRange256Times": 1000, "length": len(data), "sha256": digest},
            "steps": [
                {"note": "Earlier, over t3.socket: attachments.createUploadUrl {name: photo.png, mimeType: "
                         f"image/png, sizeBytes: {len(data)}}} answered {{attachmentId: att-1, relativeUrl: "
                         "/api/attachments/upload/att-1?sig=s&exp=1}. The path below is that URL with /api/ "
                         "replaced by /api/v1/t3/."},
                {"c": rpc(31, "http.request", {"method": "POST", "path": path,
                                               "body": f"<base64 of bytes 0..{len(first)}>",
                                               "upload": dict(upload, offset=0)})},
                {"h": result(31, {"status": 202, "contentType": None, "errorCode": None, "body": "",
                                  "staged": len(first)})},
                {"c": rpc(32, "http.request", {"method": "POST", "path": path,
                                               "body": f"<base64 of bytes {len(first)}..{len(data)}>",
                                               "upload": dict(upload, offset=0)}),
                 "note": "wrong offset"},
                {"h": result(32, {"status": 409, "contentType": "application/json", "errorCode": "upload_offset",
                                  "body": b64(compact({"error": "upload_offset", "staged": len(first)})),
                                  "staged": len(first)})},
                {"c": rpc(33, "http.request", {"method": "POST", "path": path,
                                               "body": f"<base64 of bytes {len(first)}..{len(data)}>",
                                               "upload": dict(upload, offset=len(first))})},
                {"t3": "out", "http": f"POST /api/attachments/upload/att-1?sig=s&exp=1, Content-Type: image/png, "
                                      f"{len(data)} bytes"},
                {"h": result(33, {"status": 204, "contentType": None, "errorCode": None, "body": ""}),
                 "note": "T3's own answer to the whole upload"},
            ],
            "integrityFailure": {
                "c": rpc(34, "http.request", {"method": "POST", "path": path, "body": "<the same last chunk>",
                                              "upload": dict(upload, offset=len(first), sha256="0" * 64)}),
                "h": result(34, {"status": 422, "contentType": "application/json",
                                 "errorCode": "upload_integrity",
                                 "body": b64(compact({"error": "upload_integrity"}))}),
                "note": "nothing reaches T3; the staged bytes are discarded",
            },
            "maxChunkBytes": 131072,
            "maxTotalBytes": 50 * 1024 * 1024,
        },
    }


def b64(text):
    return base64.b64encode(text.encode()).decode()


def write(name, value):
    (HERE / name).write_text(json.dumps(value, indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()

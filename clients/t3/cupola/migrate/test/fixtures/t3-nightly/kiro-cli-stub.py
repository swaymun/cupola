#!/usr/bin/python3 -I
"""A stand-in for `kiro-cli` that answers T3 Code's Kiro driver from a script.

No network and no model: `acp` speaks the Agent Client Protocol over stdio and replies to every
prompt with fixed text, one thought, one tool call, and (when the prompt says "plan" or "edit")
a plan or a file diff. build.sh puts it on T3 Code Nightly's PATH as `kiro-cli`.
"""
import json
import os
import sys

args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("kiro-cli 2.32.0")
    sys.exit(0)
if args[:1] == ["whoami"]:
    print(json.dumps({"accountType": "BuilderId", "email": "fixture@example.invalid"}))
    sys.exit(0)
if args[:2] == ["chat", "--list-models"]:
    print(json.dumps({"models": [{"model_id": "auto", "model_name": "Auto"}], "default_model": "auto"}))
    sys.exit(0)
if args[:1] != ["acp"]:
    sys.exit(2)

CONFIG = [
    {"id": "mode", "name": "Agent", "type": "select", "category": "mode", "currentValue": "kiro_default",
     "options": [{"value": "kiro_default", "name": "Default"}]},
    {"id": "model", "name": "Model", "type": "select", "category": "model", "currentValue": "auto",
     "options": [{"value": "auto", "name": "Auto"}]},
    {"id": "autopilot", "name": "Autopilot", "type": "select", "currentValue": "on",
     "options": [{"value": "on", "name": "On"}, {"value": "off", "name": "Off"}]},
]


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


sessions = 0
turn = 0
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    message = json.loads(line)
    method, request_id, params = message.get("method"), message.get("id"), message.get("params") or {}
    if method is None or request_id is None:
        continue
    if method == "initialize":
        result = {
            "protocolVersion": params.get("protocolVersion", 1),
            "agentCapabilities": {"loadSession": True, "promptCapabilities": {"image": True, "embeddedContext": True}},
            "agentInfo": {"name": "kiro-cli", "version": "2.32.0"},
            "authMethods": [],
        }
    elif method in ("session/new", "session/load"):
        result = {"configOptions": CONFIG}
        if method == "session/new":
            sessions += 1
            # One id per session, as a real agent gives: T3 Code starts a process per chat.
            folder = (params.get("cwd") or "").rstrip("/").rsplit("/", 1)[-1] or "session"
            result["sessionId"] = "fixture-%s-%d-%d" % (folder, os.getpid(), sessions)
    elif method == "session/set_config_option":
        for option in CONFIG:
            if option["id"] == params.get("configId"):
                option["currentValue"] = params.get("value")
        result = {"configOptions": CONFIG}
    elif method == "session/prompt":
        turn += 1
        session_id = params.get("sessionId")
        texts = [block.get("text", "") for block in params.get("prompt", []) if block.get("type") == "text"]
        asked = (texts[-1] if texts else "").strip().splitlines()[-1:] or [""]
        asked = asked[0][:120]

        def update(body):
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": session_id, "update": body}})

        update({"sessionUpdate": "agent_thought_chunk",
                "content": {"type": "text", "text": "Reading the notes for this request."}})
        if "plan" in asked.lower():
            update({"sessionUpdate": "plan", "entries": [
                {"content": "Read last year's notes", "priority": "high", "status": "completed"},
                {"content": "Rotate the beds", "priority": "medium", "status": "in_progress"},
                {"content": "Order seeds", "priority": "low", "status": "pending"},
            ]})
        tool = "tool-read-%d" % turn
        update({"sessionUpdate": "tool_call", "toolCallId": tool, "title": "Read notes.md", "kind": "read",
                "status": "pending", "locations": [{"path": "notes.md"}], "rawInput": {"path": "notes.md"}})
        update({"sessionUpdate": "tool_call_update", "toolCallId": tool, "status": "completed",
                "content": [{"type": "content",
                             "content": {"type": "text", "text": "Beds A and C had tomatoes last year."}}]})
        if "edit" in asked.lower():
            tool = "tool-edit-%d" % turn
            update({"sessionUpdate": "tool_call", "toolCallId": tool, "title": "Edit notes.md", "kind": "edit",
                    "status": "pending", "locations": [{"path": "notes.md"}]})
            update({"sessionUpdate": "tool_call_update", "toolCallId": tool, "status": "completed",
                    "content": [{"type": "diff", "path": "notes.md",
                                 "oldText": "Beds A and C had tomatoes last year.\n",
                                 "newText": "Beds A and C had tomatoes last year.\nBeds B and D get them now.\n"}]})
        for part in ("Fixture reply %d. " % turn, "You asked: " + asked):
            update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": part}})
        result = {"stopReason": "end_turn"}
    else:
        result = {}
    send({"jsonrpc": "2.0", "id": request_id, "result": result})

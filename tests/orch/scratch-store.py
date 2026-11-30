#!/usr/bin/env python3
"""Drive the real `scripts/orch` CLI and run loop on a throwaway store: steering commands, a simulated provider
usage limit going to needs-human and its resolution, Boat-free, and a wave cutover rendering the status page.

    tests/orch/scratch-store.py [--evidence DIR]

Everything lives in a temporary directory (store, git repository, HOME). The only "model" is a stand-in `claude`
on PATH that answers the catalogue probe and otherwise exits with a usage-limit line: no model is called and no
network is used. Each step asserts its result; the script exits nonzero at the first one that fails.
With --evidence it keeps status-embed.html for the alert card and the wave page, and PNG captures when a
headless Chrome is installed.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ORCH = ROOT / "scripts" / "orch"
STEP_TIMEOUT = 120  # seconds one orch command may take
SETTLE_TIMEOUT = 60  # seconds the stand-in worker gets to start and exit

FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if "--input-format" in args:  # orch's model catalogue probe
    json.loads(sys.stdin.readline())
    models = [{"resolvedModel": m, "supportedEffortLevels": ["high", "medium"]} for m in ("claude-opus-5-5", "claude-sonnet-5-5")]
    print(json.dumps({"type": "control_response", "response": {"subtype": "success", "response": {"models": models}}}))
    sys.exit()
sys.stdin.read()
print("You've hit your limit · resets 3pm")
sys.exit(1)
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--evidence", help="folder that receives the rendered pages and captures")
    args = parser.parse_args()
    evidence = Path(args.evidence).resolve() if args.evidence else None
    if evidence:
        evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="orch-scratch-") as tmp:
        run(Path(tmp), evidence)
    print("\nSCRATCH STORE: all steps passed")


def run(tmp, evidence):
    home, fake, store, repo = tmp / "home", tmp / "bin", tmp / "store", tmp / "repo"
    home.mkdir(); fake.mkdir()
    (fake / "claude").write_text(FAKE_CLAUDE)
    (fake / "claude").chmod(0o755)
    env = dict(os.environ, HOME=str(home), PATH=f"{fake}{os.pathsep}{os.environ['PATH']}", LAND_LOG=str(tmp / "land.log"),
               GIT_AUTHOR_NAME="scratch", GIT_AUTHOR_EMAIL="scratch@example.invalid",
               GIT_COMMITTER_NAME="scratch", GIT_COMMITTER_EMAIL="scratch@example.invalid",
               ORCH_BOAT_HOUSEKEEPING="0", ORCH_COLLECT_HOUSEKEEPING="0", ORCH_ARCHIVE_ON_STOP="0")
    for name in [k for k in env if k.startswith(("ORCH_STORE", "CLAUDE_CODE", "CLAUDECODE"))]:
        env.pop(name)

    def sh(*cmd, cwd=None):
        subprocess.run(cmd, cwd=cwd, env=env, check=True, capture_output=True, timeout=STEP_TIMEOUT)

    def orch(*cmd, check=True, quiet=False):
        shown = " ".join(str(c).replace(str(store), "STORE") for c in cmd)
        result = subprocess.run([sys.executable, str(ORCH), *map(str, cmd)], cwd=repo, env=env, text=True,
                                capture_output=True, timeout=STEP_TIMEOUT)
        print(f"\n$ scripts/orch {shown}    # exit {result.returncode}")
        text = (result.stdout + result.stderr).replace(str(store), "STORE").rstrip()
        if text and not quiet:
            print(text)
        if check and result.returncode:
            sys.exit(f"FAILED: scripts/orch {shown}")
        return result.stdout + result.stderr

    def units():
        lines = (store / "units.tsv").read_text().splitlines()
        head = lines[0].split("\t")
        return {row[0]: dict(zip(head, row)) for row in (line.split("\t") for line in lines[1:])}

    def expect(condition, what):
        print(f"  {'ok' if condition else 'FAILED'}: {what}")
        if not condition:
            sys.exit(f"FAILED: {what}")

    def passes(until, what):
        """Run single loop passes until the store shows `until`; the stand-in worker needs a moment to exit."""
        deadline = time.monotonic() + SETTLE_TIMEOUT
        while True:
            out = orch("run", store, "--once")
            if until():
                return out
            if time.monotonic() >= deadline:
                sys.exit(f"FAILED: timed out waiting for {what}")
            time.sleep(1)

    def page(name):
        out = orch("status-page", store, "--embed")
        text = (store / "status-embed.html").read_text()
        if evidence:
            html = evidence / f"{name}.html"
            # The embed page takes its colors from the host's theme; these stand in for it in a plain browser.
            theme = ("<style>:root{--font-sans:system-ui,sans-serif;--font-mono:ui-monospace,monospace;--foreground:#111;"
                     "--muted-foreground:#505058;--card:#f2f2f5;--border:#d9d9e0;--radius:10px;--success:#157f3b;--chart-2:#79c28f;"
                     "--info:#0b61d6;--destructive:#c4202b;--warning:#8a5a00}body{max-width:760px;margin:0 auto;padding:12px}</style>")
            html.write_text(text.replace("</head>", theme + "</head>").replace(str(store), "STORE"))
            chrome = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
            if chrome:
                png = evidence / f"{name}.png"
                subprocess.run([chrome, "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
                                f"--user-data-dir={tmp / 'chrome-profile'}", "--window-size=800,1100",
                                f"--screenshot={png}", html.as_uri()], env=env, capture_output=True, timeout=STEP_TIMEOUT)
                print(f"  capture: {png}" if png.exists() else "  capture: Chrome wrote no screenshot")
            print(f"  page: {html}")
        return out, text

    # A repository with one commit on origin/main, as orch sees a checkout.
    sh("git", "init", "-q", "--bare", "-b", "main", str(tmp / "origin.git"))
    sh("git", "clone", "-q", str(tmp / "origin.git"), str(repo))
    (repo / "a.txt").write_text("one\n")
    (repo / ".gitignore").write_text("/.local/\n")
    sh("git", "add", "a.txt", ".gitignore", cwd=repo)
    sh("git", "commit", "-qm", "base", cwd=repo)
    sh("git", "push", "-q", "origin", "HEAD:main", cwd=repo)

    print("== 0. store and units")
    orch("init", store)
    (store / "evidence-expiry.stamp").touch()
    orch("config", store, "usage_guard=0", "evidence_preflight=0", "candidate_validation=0", "worker_route=local",
         "session_cap=1", "load_per_core=100000", "memory_reserve_mb=0", "worker_memory_mb=1", "cache_min_free_gib=0",
         "tool_path=", "cost_worker=0:1", "cost_review=0:1", "swap_ceiling_pct=100", "sim_ram_ceiling_pct=100", quiet=True)
    for uid, title in (("alpha", "Relay reconnect"), ("beta", "Composer drafts"), ("gamma", "Pairing copy")):
        (store / "briefs" / f"{uid}.md").write_text("".join(
            f"{field}: scratch\n" for field in ("GOAL", "SCOPE", "CONTEXT", "ACCEPTANCE", "VERIFY", "TIMEBOX", "FORBIDDEN", "REPORT")) + "Gate: none\n")
        orch("unit", "add", store, uid, "--role", "docs", "--title", title, "--files", f"{uid}.txt", "--host", "local")

    print("\n== 1. pause: the loop applies the command and starts nothing")
    orch("pause", store, "--reason", "scratch check")
    expect(len(list((store / "commands").glob("*.json"))) == 1, "the pause waits in STORE/commands/")
    orch("run", store, "--once")
    expect(not list((store / "commands").glob("*.json")) and len(list((store / "commands" / "applied").glob("*.json"))) == 1,
           "the loop applied it and moved it to commands/applied/")
    expect(all(u["state"] == "queued" for u in units().values()), "paused: every unit is still queued")
    expect("PAUSED since" in orch("run", store, "--dry-run", "--once"), "the dry run names the pause")

    print("\n== 2. drain, then resume")
    orch("resume", store); orch("drain", store)
    orch("run", store, "--once")
    expect((store / "DRAIN").exists() and all(u["state"] == "queued" for u in units().values()),
           "draining: DRAIN exists and no new unit started")
    orch("resume", store)

    print("\n== 3. a worker hits its usage limit: needs-human, no retry")
    passes(lambda: units()["alpha"]["state"] == "needs-human", "alpha to reach needs-human")
    expect(not (store / "DRAIN").exists(), "resume ended the drain")
    state = json.loads((store / "run-state.json").read_text())
    expect("alpha" not in state["retry"], "no retry timer for alpha")
    orch("run", store, "--once"); orch("run", store, "--once")
    now = units()
    expect([now[u]["state"] for u in ("alpha", "beta", "gamma")] == ["needs-human", "queued", "queued"],
           "two more passes: alpha stays parked; beta and gamma (same model) are held, not started")
    expect("needs-human E1 open quota: alpha" in orch("run", store, "--dry-run", "--once"), "the dry run lists the escalation")
    listed = orch("escalation", "list", store)
    expect(listed.startswith("E1\topen\tquota\talpha\t"), "one escalation, E1, names alpha")
    woke = orch("wait", store, "--heartbeat", "1200")
    lines = [l for l in woke.splitlines() if l.strip()]
    expect(len(lines) == 1 and lines[0].startswith("needs-human\tE1\talpha\t"), "`orch wait` wakes with one needs-human line")
    _, html = page("alert-card")
    expect('class="card alert"' in html and html.index('class="card alert"') < html.index("<h1>"), "the alert card is first on the page")
    expect(all(f"E1 {c}" in html for c in ("switch-model", "wait-reset", "pause-run")), "the card gives all three choices as commands")

    print("\n== 4. resolve: switch-model")
    orch("escalation", "resolve", store, "E1", "switch-model", "--model", "claude-opus-5-5")
    alpha = units()["alpha"]
    expect((alpha["state"], alpha["model"]) == ("queued", "claude-opus-5-5"), "alpha is queued again on the chosen model")
    expect('class="card alert"' not in page("after-resolve")[1], "the alert card is gone")

    print("\n== 5. retarget and retry through the command queue (run paused so nothing restarts)")
    orch("pause", store)
    orch("retarget", store, "beta", "--model", "claude-opus-5-5", "--effort", "medium")
    orch("retry", store, "gamma")
    orch("run", store, "--once")
    beta = units()["beta"]
    expect((beta["model"], beta["effort"]) == ("claude-opus-5-5", "medium"), "beta's next round uses the new model and effort")
    expect(len(list((store / "commands" / "applied").glob("*.json"))) == 7, "seven commands applied so far, none pending or rejected")

    print("\n== 6. wave cutover: the page shows the new wave; the finished unit is archived")
    orch("unit", "set", store, "alpha", "state=merged")
    sh("git", "worktree", "remove", "--force", str(repo / ".local" / "wt-alpha"), cwd=repo)   # what `orch clean` does after a land
    out = orch("wave", "cutover", store, "w19")
    expect("archived 1 finished units" in out, "cutover archived the merged unit")
    expect(sorted(units()) == ["beta", "gamma"] and "alpha" in (store / "units-archive.tsv").read_text(),
           "units.tsv keeps beta and gamma; alpha is in units-archive.tsv")
    orch("wave", "list", store)
    out, html = page("wave-page")
    expect("0 of 2 units" in out and "wave w19 · 0 of 2 units" in html, "the page counts the active wave only (0 of 2)")
    orch("resume", store)
    orch("run", store, "--dry-run", "--once")
    for name in ("waves.tsv", "units-archive.tsv", "escalations.json"):
        print(f"\n--- STORE/{name}\n" + (store / name).read_text().replace(str(store), "STORE").rstrip())
        if evidence:
            (evidence / name).write_text((store / name).read_text().replace(str(store), "STORE"))


if __name__ == "__main__":
    main()

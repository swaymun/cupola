/**
 * `pair.html#add`: pairs this browser with another computer (Settings → Connections → Other
 * computers → Add a computer), beside the computer it already has. The pairing page stays the one
 * place that pairs; this is its second view.
 *
 * Two ways, the paths the phone reaches a computer by:
 * - **A pairing link** from `cupola pair` on the other computer: this browser dials the https address
 *   the link names (the address that computer publishes, e.g. its Tailscale name), checks it holds the
 *   key the link names, and shows the code to type in that terminal. Chrome asks once for leave to
 *   reach that address (`optional_host_permissions`). Cupola's relay is not dialed yet.
 * - **Another port on this computer**: a second Cupola here (the test hosts do this), connected with
 *   `cupola allow <code>` like the first.
 *
 * The worker gives the new computer a key (`cupola.computers.add`), kept in the page's address
 * (`#add=<key>`) so a reload keeps waiting for the same pairing.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "~/components/ui/button";

import { ask, onComputersChange, type PairStatus } from "../control.ts";
import { validPort } from "./FirstRun.tsx";

const POLL_MS = 1_000;
const KEY = /^#add=(computer-[0-9a-f]{12})$/;
const CONNECTIONS_PAGE = "index.html#/settings/connections";

const inputClass =
  "h-9 min-w-0 flex-1 rounded-[var(--control-radius)] border border-input bg-popover px-3 font-mono text-sm shadow-xs/5 outline-none placeholder:font-sans placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 aria-invalid:border-destructive/60";

/** The origin a pairing link names, to ask Chrome for leave to reach it; `null` when it is not a link. */
function linkOrigin(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** Chrome's leave to reach the computer at `origin`, asked while the person's click still counts. */
async function mayReach(origin: string): Promise<boolean> {
  const origins = [`${origin}/*`];
  try {
    if (await chrome.permissions.contains({ origins })) return true;
    return await chrome.permissions.request({ origins });
  } catch {
    return false;
  }
}

export function isAddPage(hash: string = window.location.hash): boolean {
  return hash === "#add" || KEY.test(hash);
}

export function AddComputer() {
  const [key, setKey] = useState<string | null>(() => KEY.exec(window.location.hash)?.[1] ?? null);
  const [status, setStatus] = useState<PairStatus | null>(null);
  const [link, setLink] = useState("");
  const [port, setPort] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const polling = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // A key for the new computer, kept in the address.
  useEffect(() => {
    if (key !== null) return;
    void ask({ t: "cupola.computers.add" }).then((answer) => {
      window.history.replaceState(null, "", `#add=${answer.key}`);
      setKey(answer.key);
    });
  }, [key]);

  const refresh = useCallback(async () => {
    if (key === null) return;
    const next = await ask({ t: "cupola.pair.status", computer: key });
    setStatus(next);
    clearTimeout(polling.current);
    const settled = next.state === "connected" && next.connection === "connected";
    if (!settled && next.state !== "none" && next.state !== "failed") polling.current = setTimeout(() => void refresh(), POLL_MS);
  }, [key]);

  useEffect(() => {
    void refresh();
    const stop = onComputersChange(() => void refresh());
    return () => {
      stop();
      clearTimeout(polling.current);
    };
  }, [refresh]);

  const start = async (asked: () => Promise<{ readonly ok: boolean; readonly reason?: string }>) => {
    setBusy(true);
    setProblem(null);
    try {
      const answer = await asked();
      if (!answer.ok) setProblem(answer.reason ?? "Pairing could not start. Try again.");
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const submitLink = (event: FormEvent) => {
    event.preventDefault();
    if (key === null) return;
    const origin = linkOrigin(link);
    if (origin === null) {
      setProblem("Paste the whole link cupola pair shows on the other computer: it starts with https://.");
      return;
    }
    void start(async () => {
      if (!(await mayReach(origin))) {
        return { ok: false, reason: `Cupola needs leave to reach ${new URL(origin).host}. Choose Allow when Chrome asks, then try again.` };
      }
      return ask({ t: "cupola.pair.start", link: link.trim(), computer: key });
    });
  };

  const submitPort = (event: FormEvent) => {
    event.preventDefault();
    if (key === null) return;
    const chosen = validPort(port);
    if (chosen === null) {
      setProblem("A port is a number from 1 to 65535.");
      return;
    }
    void start(() => ask({ t: "cupola.pair.local", port: chosen, computer: key }));
  };

  const startOver = async () => {
    if (key === null) return;
    await ask({ t: "cupola.pair.forget", computer: key });
    // A forgotten key is gone for good: the next pairing gets a new one.
    window.history.replaceState(null, "", "#add");
    setStatus(null);
    setKey(null);
  };

  const connected = status?.state === "connected";
  const view =
    key === null || status === null
      ? "loading"
      : connected
        ? "connected"
        : status.state === "waiting" && status.command !== undefined
          ? "command"
          : status.state === "waiting"
            ? "waiting"
            : "form";

  return (
    <main className="flex min-h-full items-start justify-center bg-background px-6 pt-[18vh] text-foreground">
      <div className="flex w-full max-w-[440px] flex-col gap-5" data-testid="add-computer" data-view={view}>
        <header className="flex items-center gap-3">
          <img src="/icons/icon-48.png" alt="" className="size-9 rounded-lg" />
          <h1 className="font-semibold text-xl">{connected ? "Computer added" : "Add a computer"}</h1>
        </header>

        {view === "loading" && (
          <p className="text-muted-foreground text-sm" role="status">
            Getting ready…
          </p>
        )}

        {view === "form" && (
          <>
            <form className="flex flex-col gap-3" noValidate onSubmit={submitLink}>
              <label htmlFor="add-link" className="text-muted-foreground text-sm">
                On the other computer, run <code className="font-mono text-foreground">cupola pair</code> and paste the
                link it shows. This browser connects to the address in the link.
              </label>
              <div className="flex gap-2">
                <input
                  id="add-link"
                  className={inputClass}
                  data-testid="add-computer-link"
                  readOnly={busy}
                  onChange={(event) => setLink(event.target.value)}
                  placeholder="https://…/pair#secret=…"
                  spellCheck={false}
                  type="text"
                  value={link}
                />
                <Button type="submit" disabled={busy} data-testid="add-computer-link-connect">
                  Connect
                </Button>
              </div>
            </form>
            <form className="flex flex-col gap-2" noValidate onSubmit={submitPort}>
              <label htmlFor="add-port" className="text-muted-foreground text-sm">
                Or connect another Cupola running on this computer:
              </label>
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground text-sm">Port</span>
                <input
                  id="add-port"
                  className={`${inputClass} max-w-28 flex-none`}
                  data-testid="add-computer-port"
                  inputMode="numeric"
                  readOnly={busy}
                  onChange={(event) => setPort(event.target.value)}
                  value={port}
                />
                <Button type="submit" variant="outline" disabled={busy} data-testid="add-computer-port-connect">
                  Connect
                </Button>
              </div>
            </form>
            {(problem ?? (status?.state === "failed" ? status.reason : undefined)) && (
              <p role="alert" className="text-destructive-foreground text-sm" data-testid="add-computer-problem">
                {problem ?? status?.reason}
              </p>
            )}
          </>
        )}

        {view === "command" && status?.command !== undefined && (
          <section className="flex flex-col gap-4" aria-live="polite" data-testid="add-computer-command-step">
            <p className="text-sm">Run this in a terminal on that computer. This page connects by itself once it runs.</p>
            <div className="flex items-center gap-2">
              <code
                className="min-w-0 flex-1 select-all rounded-lg bg-secondary px-3 py-2.5 font-mono text-base"
                data-testid="add-computer-command"
              >
                {status.command}
              </code>
              <Button onClick={() => void navigator.clipboard.writeText(status.command!).then(() => setCopied(true))}>
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <p className="text-muted-foreground text-sm">
              This browser&apos;s key for that computer is{" "}
              <span className="font-mono text-foreground" data-testid="add-computer-fingerprint">
                {status.fingerprint}
              </span>
              ; the terminal shows the same key.
            </p>
            <div>
              <Button variant="ghost-muted" size="sm" onClick={() => void startOver()}>
                Start over
              </Button>
            </div>
          </section>
        )}

        {view === "waiting" && (
          <section className="flex flex-col gap-4" aria-live="polite">
            {status?.verification !== undefined ? (
              <>
                <p className="text-muted-foreground text-sm">
                  In the terminal where <code className="font-mono text-foreground">cupola pair</code> is waiting on
                  that computer, type this code and press Return:
                </p>
                <p
                  className="select-all rounded-xl bg-secondary px-4 py-5 text-center font-mono font-semibold text-3xl tracking-[0.12em]"
                  data-testid="add-computer-verification"
                >
                  {`${status.verification.slice(0, 3)} ${status.verification.slice(3)}`}
                </p>
              </>
            ) : (
              <p className="text-sm">On that computer, choose Allow when Cupola asks whether this browser may connect.</p>
            )}
            <div>
              <Button variant="ghost-muted" size="sm" onClick={() => void startOver()}>
                Start over
              </Button>
            </div>
          </section>
        )}

        {view === "connected" && status !== null && (
          <section className="flex flex-col gap-4">
            <p className="text-sm" data-testid="add-computer-connected" data-connection={status.connection}>
              {status.connection === "connected"
                ? `Connected to ${status.computer ?? "the computer"}. Its chats show in Cupola beside this computer's.`
                : `Connecting to ${status.computer ?? "the computer"}…`}
            </p>
            <div className="flex items-center gap-2">
              <Button onClick={() => window.location.assign("index.html")} data-testid="add-computer-open">
                Open Cupola
              </Button>
              <Button variant="ghost-muted" onClick={() => window.location.assign(CONNECTIONS_PAGE)}>
                Back to Connections
              </Button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "~/components/ui/button";

import { ReconnectAction, useReconnectNotice } from "../../app/reconnect.tsx";
import { ask, onLinkChange, type PairStatus } from "../control.ts";
import { checkHost, DEFAULT_PORT, NoHost, OldHost, PortChoice, savedPort, savePort } from "./FirstRun.tsx";

const POLL_MS = 1_000;

type View =
  | { readonly kind: "loading" }
  /** Nothing paired and no Cupola Host answers on this computer (FirstRun.tsx). */
  | { readonly kind: "no-host" }
  /** Nothing paired and the host that answers is too old to accept this extension. */
  | { readonly kind: "old-host" }
  /** Asking the computer for a code (or, with Cupola.app, its "Allow" alert). */
  | { readonly kind: "starting" }
  /** Nothing pending: after "Forget this computer", or when connecting failed to start. */
  | { readonly kind: "idle"; readonly problem: string | null }
  /** The computer needs a pasted link (an older Cupola without one-step connect). */
  | { readonly kind: "form"; readonly problem: string | null }
  /** Waiting for the owner to run `cupola allow <code>` on this computer. */
  | {
      readonly kind: "command";
      readonly command: string;
      readonly fingerprint: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly kind: "waiting";
      /** The owner answers Cupola's "Allow" alert on the computer; no text to type. */
      readonly local: boolean;
      readonly verification: string | null;
      readonly deviceId: string | null;
      readonly computer: string;
    }
  | {
      readonly kind: "connected";
      readonly computer: string;
      readonly connection: NonNullable<PairStatus["connection"]>;
      readonly reason: string | null;
      readonly action: PairStatus["action"];
      readonly address: string | null;
    }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * `pair.html#again` (reconnect.tsx's Pair again, Settings → About → This computer): forget the
 * pairing and pair again at once.
 */
const AGAIN_HASH = "#again";
/** `pair.html#forget` (Settings → About → This computer): forget the pairing, then offer to connect. */
const FORGET_HASH = "#forget";

/** The port in a paired computer's address (`http://127.0.0.1:3790` → "3790"). */
function portOf(address: string | undefined): string | null {
  if (address === undefined) return null;
  try {
    return new URL(address).port || null;
  } catch {
    return null;
  }
}

/** After the person stops typing a port on a first-run page, look for the host there. */
const PORT_SETTLE_MS = 500;

function viewFor(status: PairStatus): View {
  switch (status.state) {
    case "none":
      return { kind: "idle", problem: null };
    case "waiting":
      if (status.command !== undefined) {
        return {
          kind: "command",
          command: status.command,
          fingerprint: status.fingerprint ?? "",
          expiresAtMs: status.expiresAtMs ?? 0,
        };
      }
      return {
        kind: "waiting",
        local: status.local === true,
        verification: status.verification ?? null,
        deviceId: status.deviceId ?? null,
        computer: status.computer ?? "your computer",
      };
    case "connected":
      return {
        kind: "connected",
        computer: status.computer ?? "your computer",
        connection: status.connection ?? "connected",
        reason: status.reason ?? null,
        action: status.action,
        address: status.address ?? null,
      };
    case "failed":
      return {
        kind: "failed",
        reason: status.reason ?? "Pairing did not finish. Try again.",
      };
  }
}

/**
 * Connecting this browser to Cupola on this computer. With nothing paired, the page first checks
 * that Cupola Host answers here and accepts this extension, then asks it for a code at once: the
 * page shows one command, `cupola allow <code>`, and turns to Connected by itself once the owner runs
 * it there. Reloading the page asks for a new code. On a Mac with Cupola.app the computer asks its
 * owner with an "Allow" alert instead. A computer too old for either takes a pasted `cupola pair` link.
 */
export function PairPage() {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [link, setLink] = useState("");
  const [port, setPort] = useState(savedPort);
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [copied, setCopied] = useState(false);
  const [checking, setChecking] = useState(false);
  // The view as last rendered, for the host check's answer (which may arrive after a change).
  const viewRef = useRef(view);
  viewRef.current = view;
  // Only the newest host check may change the page (a port typed or "Check again" while one runs).
  const checkId = useRef(0);

  /**
   * Connect without a link: the computer answers with the command to run there (or, with
   * Cupola.app, asks its owner in an alert).
   */
  const connectHere = useCallback(async (forPort: string) => {
    setBusy(true);
    setView({ kind: "starting" });
    savePort(forPort);
    const result = await ask(
      forPort.trim() === DEFAULT_PORT ? { t: "cupola.pair.local" } : { t: "cupola.pair.local", port: Number(forPort.trim()) },
    );
    setBusy(false);
    if (!result.ok) {
      setView(result.linkOnly === true ? { kind: "form", problem: null } : { kind: "idle", problem: result.reason });
    } else if (result.command !== undefined) {
      setView({
        kind: "command",
        command: result.command,
        fingerprint: result.fingerprint ?? "",
        expiresAtMs: result.expiresAtMs ?? 0,
      });
    } else {
      setView({
        kind: "waiting",
        local: true,
        verification: result.verification ?? null,
        deviceId: result.deviceId ?? null,
        computer: result.computer,
      });
    }
  }, []);

  const lookForHost = useCallback(
    async (forPort: string) => {
      const mine = ++checkId.current;
      setChecking(true);
      const found = await checkHost(forPort);
      if (mine !== checkId.current) return;
      setChecking(false);
      if (found === "current") {
        // Only from a first-run page: never replace a code or a connection already showing.
        const current = viewRef.current.kind;
        if (current === "loading" || current === "no-host" || current === "old-host") await connectHere(forPort);
        return;
      }
      setView((current) =>
        current.kind === "loading" || current.kind === "no-host" || current.kind === "old-host"
          ? { kind: found === "old" ? "old-host" : "no-host" }
          : current,
      );
    },
    [connectHere],
  );

  /**
   * Pair again (after the computer stopped this browser, with the different Cupola that answers, or
   * from Settings): forget the pairing, then connect as on a first run. A different Cupola found
   * where the worker also looks (`differentComputer`) answers on the default port, so that is where
   * to ask; otherwise where the worker last dialed the paired computer (it follows a move), then the
   * port this page last used.
   */
  const pairAgain = useCallback(
    async (status: PairStatus) => {
      await ask({ t: "cupola.pair.forget" });
      setForgot(false);
      setView({ kind: "loading" });
      const where = status.connection === "differentComputer" ? DEFAULT_PORT : (portOf(status.address) ?? savedPort());
      setPort(where);
      savePort(where);
      await lookForHost(where);
    },
    [lookForHost],
  );

  const startOver = useCallback(async (wasPaired: boolean) => {
    await ask({ t: "cupola.pair.forget" });
    setLink("");
    setForgot(wasPaired);
    setView({ kind: "idle", problem: null });
  }, []);

  useEffect(() => {
    const again = window.location.hash === AGAIN_HASH;
    const forget = window.location.hash === FORGET_HASH;
    if (again || forget) history.replaceState(null, "", window.location.pathname);
    void ask({ t: "cupola.pair.status" }).then((status) => {
      if (again && status.state === "connected") {
        void pairAgain(status);
        return;
      }
      if (forget && status.state === "connected") {
        void startOver(true);
        return;
      }
      const next = viewFor(status);
      // Nothing paired, or a code from before this page loaded: a new code (a reload replaces it).
      if (next.kind === "idle" || next.kind === "command") void lookForHost(savedPort());
      else setView(next);
    });
  }, [lookForHost, pairAgain, startOver]);

  const firstRun = view.kind === "no-host" || view.kind === "old-host";
  // Coming back from the terminal where the host was installed or updated: look again.
  useEffect(() => {
    if (!firstRun) return;
    const onFocus = () => void lookForHost(port);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [firstRun, lookForHost, port]);

  // A port typed on a first-run page: look for the host there once the typing settles.
  const settle = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(settle.current), []);
  const choosePort = (next: string) => {
    setPort(next);
    savePort(next);
    if (!firstRun) return;
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => void lookForHost(next), PORT_SETTLE_MS);
  };

  // While the computer has not confirmed yet, ask again every second. Once paired, the worker says
  // when the connection comes, goes or is forgotten (`onLinkChange`), and only then is it asked.
  const waiting = view.kind === "waiting" || view.kind === "command";
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => {
      void ask({ t: "cupola.pair.status" }).then((status) => setView(viewFor(status)));
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [waiting]);
  const paired = view.kind === "connected";
  useEffect(() => {
    if (!paired) return;
    return onLinkChange(() => void ask({ t: "cupola.pair.status" }).then((status) => setView(viewFor(status))));
  }, [paired]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setForgot(false);
    const chosen = Number(port.trim());
    savePort(port);
    const result = await ask(
      port.trim() === DEFAULT_PORT
        ? { t: "cupola.pair.start", link }
        : { t: "cupola.pair.start", link, port: chosen },
    );
    setBusy(false);
    setView(
      result.ok
        ? {
            kind: "waiting",
            local: false,
            verification: result.verification ?? null,
            deviceId: result.deviceId ?? null,
            computer: result.computer,
          }
        : { kind: "form", problem: result.reason },
    );
  };

  /** A new code (or a new question in the alert) after one ended. */
  const tryAgain = useCallback(async () => {
    await ask({ t: "cupola.pair.forget" });
    setForgot(false);
    await connectHere(port);
  }, [connectHere, port]);

  const { notice, onStart } = useReconnectNotice(
    view.kind === "connected"
      ? {
          state: "connected",
          connection: view.connection,
          ...(view.reason === null ? {} : { reason: view.reason }),
          ...(view.action === undefined ? {} : { action: view.action }),
        }
      : null,
  );

  const approveCommand =
    view.kind === "waiting" && !view.local && view.verification !== null && view.deviceId !== null
      ? `cupola pair --approve ${view.deviceId} --code ${view.verification}`
      : null;

  return (
    <main className="flex min-h-full items-start justify-center bg-background px-6 pt-[18vh] text-foreground">
      <div className="flex w-full max-w-[440px] flex-col gap-5" data-testid="pair-page" data-view={view.kind}>
        <header className="flex items-center gap-3">
          <img src="/icons/icon-48.png" alt="" className="size-9 rounded-lg" />
          <h1 className="font-semibold text-xl">
            {view.kind === "connected" && view.connection === "connected"
              ? "Cupola is connected"
              : view.kind === "connected" && view.action === "pairAgain"
                ? "Cupola needs to be paired again"
                : view.kind === "connected"
                  ? "Cupola is paired"
                : "Connect Cupola to your computer"}
          </h1>
        </header>

        {view.kind === "loading" && (
          <p className="text-muted-foreground text-sm" role="status" data-testid="pair-looking">
            Looking for Cupola Host on this computer…
          </p>
        )}

        {view.kind === "no-host" && (
          <NoHost port={port} onPort={choosePort} checking={checking} onCheck={() => void lookForHost(port)} />
        )}

        {view.kind === "old-host" && (
          <OldHost port={port} checking={checking} onCheck={() => void lookForHost(port)} />
        )}

        {view.kind === "starting" && (
          <p className="text-muted-foreground text-sm" role="status" data-testid="pair-starting">
            Asking Cupola on this computer for a code…
          </p>
        )}

        {view.kind === "idle" && (
          <section className="flex flex-col items-start gap-3" data-testid="pair-local">
            {forgot && (
              <p className="text-muted-foreground text-sm" data-testid="pair-forgot">
                This browser forgot the computer. The computer still lists this browser until you
                disconnect it there in Settings → Connections → Phones and browsers.
              </p>
            )}
            {view.problem !== null && (
              <p role="alert" className="text-destructive-foreground text-sm" data-testid="pair-problem">
                {view.problem}
              </p>
            )}
            <Button onClick={() => void connectHere(port)} disabled={busy} data-testid="pair-local-connect">
              Connect this browser
            </Button>
          </section>
        )}

        {view.kind === "command" && (
          <section className="flex flex-col gap-4" aria-live="polite" data-testid="pair-command-step">
            <p className="text-sm">
              Run this in a terminal on this computer. This page connects by itself once it runs.
            </p>
            <div className="flex items-center gap-2">
              <code
                className="min-w-0 flex-1 select-all rounded-lg bg-secondary px-3 py-2.5 font-mono text-base"
                data-testid="pair-command"
              >
                {view.command}
              </code>
              <Button
                onClick={() => {
                  void navigator.clipboard.writeText(view.command).then(() => setCopied(true));
                }}
                data-testid="pair-command-copy"
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <p className="text-muted-foreground text-sm">
              This browser&apos;s key is{" "}
              <span className="font-mono text-foreground" data-testid="pair-fingerprint">
                {view.fingerprint}
              </span>
              ; the terminal shows the same key. The code works once, for 10 minutes.
            </p>
          </section>
        )}

        {view.kind === "form" && (
          <form className="flex flex-col gap-3" noValidate onSubmit={submit}>
            <label htmlFor="pair-link" className="text-muted-foreground text-sm">
              On your computer, run <code className="font-mono text-foreground">cupola pair</code> and paste
              the link it shows.
            </label>
            <div className="flex gap-2">
              <input
                id="pair-link"
                // biome-ignore lint/a11y/noAutofocus: pasting the link is the only thing to do here.
                autoFocus
                aria-describedby={view.kind === "form" && view.problem ? "pair-problem" : undefined}
                aria-invalid={view.kind === "form" && view.problem !== null}
                className="h-9 min-w-0 flex-1 rounded-[var(--control-radius)] border border-input bg-popover px-3 font-mono text-sm shadow-xs/5 outline-none placeholder:font-sans placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 aria-invalid:border-destructive/60"
                data-testid="pair-link"
                readOnly={busy}
                onChange={(event) => setLink(event.target.value)}
                placeholder="https://…/pair#secret=…"
                spellCheck={false}
                type="text"
                value={link}
              />
              <Button type="submit" disabled={busy}>
                Connect
              </Button>
            </div>
            <PortChoice port={port} onPort={choosePort} />
            {forgot && (view.kind !== "form" || view.problem === null) && (
              <p className="text-muted-foreground text-sm" data-testid="pair-forgot">
                This browser forgot the computer. The computer still lists this browser until you
                disconnect it there in Settings → Connections → Phones and browsers.
              </p>
            )}
            {view.kind === "form" && view.problem !== null && (
              <p id="pair-problem" role="alert" className="text-destructive-foreground text-sm" data-testid="pair-problem">
                {view.problem}
              </p>
            )}
          </form>
        )}

        {view.kind === "waiting" && (
          <section className="flex flex-col gap-4" aria-live="polite">
            {view.local ? (
              <p className="text-sm" data-testid="pair-local-waiting">
                On your computer, choose <span className="font-semibold">Allow</span> when Cupola asks whether
                this browser may connect. This page updates when you do.
              </p>
            ) : view.verification !== null ? (
              <>
                <p className="text-muted-foreground text-sm">
                  In the terminal where <code className="font-mono text-foreground">cupola pair</code>{" "}
                  is waiting, type this code and press Return:
                </p>
                <p
                  className="select-all rounded-xl bg-secondary px-4 py-5 text-center font-mono font-semibold text-3xl tracking-[0.12em]"
                  data-testid="pair-verification"
                  aria-label={`Verification code ${view.verification.split("").join(" ")}`}
                >
                  {`${view.verification.slice(0, 3)} ${view.verification.slice(3)}`}
                </p>
                {approveCommand !== null && (
                  <div className="flex flex-col gap-2">
                    <p className="text-muted-foreground text-sm">
                      If cupola pair is not asking for it, run this on your computer instead:
                    </p>
                    <div className="flex items-start gap-2">
                      <code
                        className="min-w-0 flex-1 select-all break-all rounded-lg bg-secondary px-3 py-2 font-mono text-xs"
                        data-testid="pair-approve-command"
                      >
                        {approveCommand}
                      </code>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void navigator.clipboard.writeText(approveCommand).then(() => setCopied(true));
                        }}
                      >
                        {copied ? "Copied" : "Copy"}
                      </Button>
                    </div>
                  </div>
                )}
                <p className="text-muted-foreground text-sm">This page updates when you confirm.</p>
              </>
            ) : (
              <p className="text-muted-foreground text-sm">
                Waiting for you to confirm on {view.computer}. Check the code there, or start over
                with a new link.
              </p>
            )}
            <div>
              <Button variant="ghost-muted" size="sm" onClick={() => void startOver(false)}>
                {view.local ? "Start over" : "Use a different link"}
              </Button>
            </div>
          </section>
        )}

        {view.kind === "connected" && (
          <section className="flex flex-col gap-4">
            <p className="text-sm" data-testid="pair-connected" data-connection={view.connection}>
              {view.connection === "connected"
                ? `Connected to ${view.computer}.`
                : view.connection === "connecting"
                  ? `Connecting to ${view.computer}…`
                  : view.connection === "reconnecting"
                    ? `Reconnecting to ${view.computer}.`
                    : `Not connected to ${view.computer}.`}
            </p>
            {notice !== null ? (
              <p
                role={notice.kind === "pairAgain" ? "alert" : "status"}
                className={notice.kind === "pairAgain" ? "text-destructive-foreground text-sm" : "text-muted-foreground text-sm"}
                data-testid="pair-connection-reason"
              >
                {notice.sentence}
              </p>
            ) : (
              view.reason !== null &&
              view.connection !== "connected" && (
                <p className="text-muted-foreground text-sm" data-testid="pair-connection-reason">
                  {view.reason}
                </p>
              )
            )}
            <div className="flex items-center gap-2">
              {notice !== null ? (
                <ReconnectAction notice={notice} onStart={onStart} size="sm" onPairAgain={() => void pairAgain({ state: "connected", connection: view.connection, ...(view.address === null ? {} : { address: view.address }) })} />
              ) : (
                view.connection !== "stopped" && (
                  <Button onClick={() => window.location.assign("index.html")} data-testid="pair-open">
                    Open Cupola
                  </Button>
                )
              )}
              {notice?.kind !== "pairAgain" && (
                <Button variant="ghost-muted" onClick={() => void startOver(true)} data-testid="pair-forget">
                  Forget this computer
                </Button>
              )}
            </div>
          </section>
        )}

        {view.kind === "failed" && (
          <section className="flex flex-col gap-4">
            <p role="alert" className="text-destructive-foreground text-sm">
              {view.reason}
            </p>
            <div>
              <Button onClick={() => void tryAgain()} data-testid="pair-try-again">
                Try again
              </Button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

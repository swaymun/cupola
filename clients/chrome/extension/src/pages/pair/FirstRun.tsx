/**
 * First run, before anything is paired: is Cupola Host answering on this computer, and will it
 * accept this extension? The pairing page asks before it shows the pairing steps.
 *
 * Both requests go only to the host on this computer (`127.0.0.1`, the manifest's one host
 * permission), carry no credentials and change nothing there:
 *   1. `GET /healthz`: anything answering with 2xx is a host.
 *   2. `POST /api/v1/pairing/claim` with an empty body: a host that accepts this extension's origin
 *      lets it through to the claim, which refuses the empty body (422); a host too old to know the
 *      extension refuses the origin first, with 403 "origin rejected" (crates/wonderd/src/lib.rs,
 *      `require_loopback_capability`).
 */
import { useEffect, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";

export type HostCheck = "none" | "old" | "current";

/** The computer this Chrome runs on, as the install steps need it. */
export type InstallPlatform = "mac" | "linux" | "windows" | "other";

/** `chrome.runtime.getPlatformInfo`'s `os`, as the install steps need it. */
export function installPlatform(os: string | undefined): InstallPlatform {
  switch (os) {
    case "mac":
      return "mac";
    case "linux":
      return "linux";
    case "win":
      return "windows";
    default:
      return "other";
  }
}

/** A first guess before Chrome answers, so the page does not change under the reader. */
function guessedPlatform(): InstallPlatform {
  const platform = navigator.platform;
  return /^Mac/i.test(platform) ? "mac" : /^Win/i.test(platform) ? "windows" : /Linux/i.test(platform) ? "linux" : "other";
}

/** This computer's platform, from Chrome. */
export function usePlatform(): InstallPlatform {
  const [platform, setPlatform] = useState<InstallPlatform>(guessedPlatform);
  useEffect(() => {
    let current = true;
    void chrome.runtime.getPlatformInfo().then(
      (info) => {
        if (current) setPlatform(installPlatform(info.os));
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, []);
  return platform;
}

const RELEASE_URL = "https://github.com/swaymun/cupola/releases/latest";

function Code({ children }: { readonly children: ReactNode }) {
  return <code className="font-mono text-foreground">{children}</code>;
}

function ReleaseLink() {
  return (
    <a className="text-foreground underline underline-offset-2" href={RELEASE_URL} rel="noreferrer noopener" target="_blank">
      the latest release
    </a>
  );
}

/** Where Cupola Host listens on this computer unless it was set up with another port. */
export const DEFAULT_PORT = "3777";

/** A port this page remembers once the person chooses one that is not the default. */
const PORT_KEY = "cupola.pair.port";
/** How long one request may take before this page treats the host as silent. */
const REQUEST_MS = 5_000;

export function validPort(text: string): number | null {
  const port = Number(text.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function savedPort(): string {
  return localStorage.getItem(PORT_KEY) ?? DEFAULT_PORT;
}

/** Remembers a valid port the person typed (the default is not stored). */
export function savePort(text: string): void {
  const port = validPort(text);
  if (port === null) return;
  if (String(port) === DEFAULT_PORT) localStorage.removeItem(PORT_KEY);
  else localStorage.setItem(PORT_KEY, String(port));
}

export async function checkHost(portText: string): Promise<HostCheck> {
  const port = validPort(portText);
  if (port === null) return "none";
  const address = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${address}/healthz`, {
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!health.ok) return "none";
  } catch {
    return "none";
  }
  try {
    const claim = await fetch(`${address}/api/v1/pairing/claim`, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (claim.status === 403 && (await claim.text()).includes("origin rejected")) return "old";
  } catch {
    // It answered a moment ago: the pairing steps say what is wrong if it still does not.
  }
  return "current";
}

function Command({ children, testId }: { readonly children: ReactNode; readonly testId?: string }) {
  return (
    <pre
      className="select-all overflow-x-auto whitespace-pre rounded-lg bg-secondary px-3 py-2 font-mono text-xs"
      data-testid={testId}
    >
      {children}
    </pre>
  );
}

/** "Cupola uses another port on this computer": shared by the first-run pages and the pairing form. */
export function PortChoice({ port, onPort }: { readonly port: string; readonly onPort: (port: string) => void }) {
  // Open from the start when a remembered port is in use; after that the person opens and closes it.
  const [startOpen] = useState(() => port !== DEFAULT_PORT || undefined);
  return (
    <details className="text-muted-foreground text-sm" open={startOpen}>
      <summary className="cursor-pointer select-none">Cupola uses another port on this computer</summary>
      <label className="mt-2 flex items-center gap-2" htmlFor="pair-port">
        Port
        <input
          id="pair-port"
          className="h-8 w-24 rounded-[var(--control-radius)] border border-input bg-popover px-2 font-mono text-foreground text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24"
          data-testid="pair-port"
          inputMode="numeric"
          onChange={(event) => onPort(event.target.value)}
          type="text"
          value={port}
        />
      </label>
    </details>
  );
}

function CheckAgain({ checking, onCheck }: { readonly checking: boolean; readonly onCheck: () => void }) {
  return (
    <div className="flex items-center gap-3">
      <Button onClick={onCheck} disabled={checking} data-testid="first-run-check">
        {checking ? "Checking…" : "Check again"}
      </Button>
      {checking && (
        <span className="text-muted-foreground text-sm" role="status">
          Looking for Cupola Host…
        </span>
      )}
    </div>
  );
}

/**
 * How to install Cupola Host on this computer (README.md, SETUP.md "Linux", install.ps1): Homebrew
 * on a Mac, the install script on Linux, the PowerShell installer on Windows. Linux and Windows
 * hosts are experimental, and the page says so. Elsewhere (ChromeOS) the host runs on another
 * computer.
 */
function InstallSteps({ platform }: { readonly platform: InstallPlatform }) {
  switch (platform) {
    case "mac":
      return (
        <>
          <p className="text-muted-foreground text-sm">Install it on a Mac with Apple silicon (macOS 14 or later) with Homebrew:</p>
          <Command testId="first-run-install">{"brew install --cask swaymun/tap/cupola\ncupola setup --autostart"}</Command>
          <p className="text-muted-foreground text-sm">
            No Homebrew? Run <Code>curl -fsSL https://getcupola.app/install.sh | sh</Code>, then the same <Code>cupola setup --autostart</Code>. Or download <ReleaseLink />. Already installed? Start it with <Code>cupola start</Code>.
          </p>
        </>
      );
    case "linux":
      return (
        <>
          <p className="text-muted-foreground text-sm">
            Install it for your user on x86_64 Linux (Ubuntu 22.04, Debian 12 or later; experimental), without sudo:
          </p>
          <Command testId="first-run-install">{"curl -fsSL https://getcupola.app/install.sh | sh\ncupola setup --autostart"}</Command>
          <p className="text-muted-foreground text-sm">
            Run the last line once <Code>~/.local/bin</Code> is on your <Code>PATH</Code> (the installer says how). It needs Python 3.10
            or later. Or download <ReleaseLink />. Already installed? Start it with <Code>cupola start</Code>.
          </p>
        </>
      );
    case "windows":
      return (
        <>
          <p className="text-muted-foreground text-sm">Install it for your user in PowerShell (experimental), without administrator rights:</p>
          <Command testId="first-run-install">{"irm https://getcupola.app/install.ps1 | iex\ncupola start"}</Command>
          <p className="text-muted-foreground text-sm">
            Run the last line in a new terminal. Or download <ReleaseLink />. Already installed? Run just{" "}
            <Code>cupola start</Code>.
          </p>
        </>
      );
    case "other":
      return (
        <p className="text-muted-foreground text-sm">
          Cupola Host runs on a Mac (Linux and Windows are experimental), not on this computer. Download <ReleaseLink /> for the computer
          your agents run on. Already installed? Start it with <Code>cupola start</Code>.
        </p>
      );
  }
}

/** How to update an old Cupola Host on this computer (INSTALL.md, updating). */
function UpdateSteps({ platform }: { readonly platform: InstallPlatform }) {
  switch (platform) {
    case "linux":
    case "windows":
      return (
        <>
          <p className="text-muted-foreground text-sm">Run this in a terminal; it installs the newest release and restarts Cupola Host:</p>
          <Command testId="first-run-update">cupola update</Command>
          <p className="text-muted-foreground text-sm">
            Or run the installer again:{" "}
            <Code>{platform === "windows" ? "irm https://getcupola.app/install.ps1 | iex" : "curl -fsSL https://getcupola.app/install.sh | sh"}</Code>.
          </p>
        </>
      );
    default:
      return (
        <>
          <p className="text-muted-foreground text-sm">Installed with Homebrew:</p>
          <Command testId="first-run-update">{"brew upgrade --cask cupola\ncupola update"}</Command>
          <p className="text-muted-foreground text-sm">
            Installed with install.sh: run <Code>cupola update</Code>. From the Mac zip: download <ReleaseLink />, replace Cupola.app, then
            run <Code>cupola stop</Code> and <Code>cupola start</Code>.
          </p>
        </>
      );
  }
}

/** Nothing answers on this computer: what Cupola Host is and how to get it (README.md, INSTALL.md). */
export function NoHost(props: {
  readonly port: string;
  readonly onPort: (port: string) => void;
  readonly checking: boolean;
  readonly onCheck: () => void;
}) {
  const platform = usePlatform();
  return (
    <section className="flex flex-col gap-4" data-testid="first-run-no-host" data-platform={platform}>
      <div className="flex flex-col gap-2">
        <h2 className="font-medium text-base">Cupola needs Cupola Host on this computer</h2>
        <p className="text-muted-foreground text-sm">
          Cupola Host runs your agents on your computer and keeps your chats there; this extension shows them in Chrome. Nothing
          answered at <Code>127.0.0.1:{props.port}</Code>.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <InstallSteps platform={platform} />
      </div>
      <PortChoice port={props.port} onPort={props.onPort} />
      <CheckAgain checking={props.checking} onCheck={props.onCheck} />
    </section>
  );
}

/** A host answers but refuses this extension: it predates Cupola for Chrome (INSTALL.md, updating). */
export function OldHost(props: { readonly port: string; readonly checking: boolean; readonly onCheck: () => void }) {
  const platform = usePlatform();
  return (
    <section className="flex flex-col gap-4" data-testid="first-run-old-host" data-platform={platform}>
      <div className="flex flex-col gap-2">
        <h2 className="font-medium text-base">Cupola Host on this computer needs an update</h2>
        <p className="text-muted-foreground text-sm">
          Cupola Host answered at <Code>127.0.0.1:{props.port}</Code>, but this version does not accept Cupola for Chrome. Update it,
          then check again.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <UpdateSteps platform={platform} />
      </div>
      <CheckAgain checking={props.checking} onCheck={props.onCheck} />
    </section>
  );
}

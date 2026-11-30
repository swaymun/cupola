/**
 * Whether T3's app may start in this tab now (prelude.ts awaits `startWhenStartable` before
 * upstream's bootstrap runs). T3's app starts from the computer: its descriptor and sign-in answer
 * (worker/host/sideChannels.ts) and its Projects. While the computer is away a tab starts from what
 * was kept instead: the worker's copy of the descriptor and sign-in answer, and T3's own saved
 * Projects in IndexedDB. With any of them missing a tab that started anyway ended on T3's
 * "Something went wrong." (no descriptor: the first tab after pairing, W18-CHROME-FIRST-TAB-OFFLINE),
 * or said "No projects yet" on a computer with Projects (T3 Code v0.1.12 saves them seconds after a
 * first load shows them).
 *
 * So a paired browser whose computer is not connected, with nothing true to start from, shows
 * Cupola's sentence and its one action (reconnect.tsx) in place of the app, and starts the app by
 * itself once the computer connects. Nothing paired, or the computer connected, or everything kept:
 * the app starts at once, as before.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { ComposerBanner } from "~/components/chat/ComposerBanner";

import { ask, onLinkChange, type PairStatus } from "../pages/control.ts";
import { AUTH_KEY, DESCRIPTOR_KEY } from "../seam/protocol.ts";
import { reconnectBanner, usePairStatus, useReconnectNotice } from "./reconnect.tsx";
import gateStyles from "./startGate.css?url";

/**
 * T3's saved Projects (upstream apps/web/src/connection/storage.ts: `DATABASE_NAME`, `SHELL_STORE_NAME`,
 * one row per environment id). If a T3 pull renames them, nothing reads as saved: a tab without the
 * computer waits for it here instead of starting from T3's copy, and tests/browser/computer-away.spec.ts
 * (a new app tab shows its Project while the computer is away) fails.
 */
const T3_DATABASE = "t3code:connection-runtime";
const T3_SHELL_STORE = "shell";

/** Nothing paired, or the computer connected: the app has what it needs from the computer. */
const needsNoGate = (status: PairStatus): boolean => status.state !== "connected" || status.connection === "connected";

/** Whether T3 saved the Projects of environment `id` (never creates T3's database). */
async function t3SavedShell(id: string): Promise<boolean> {
  try {
    if (!(await indexedDB.databases()).some((database) => database.name === T3_DATABASE)) return false;
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    const opening = indexedDB.open(T3_DATABASE);
    opening.addEventListener("error", () => resolve(false));
    opening.addEventListener("blocked", () => resolve(false));
    opening.addEventListener("success", () => {
      const database = opening.result;
      if (!database.objectStoreNames.contains(T3_SHELL_STORE)) {
        database.close();
        resolve(false);
        return;
      }
      const counting = database.transaction(T3_SHELL_STORE).objectStore(T3_SHELL_STORE).count(id);
      counting.addEventListener("success", () => resolve(counting.result > 0));
      counting.addEventListener("error", () => resolve(false));
      counting.transaction!.addEventListener("complete", () => database.close());
    });
  });
}

/** The worker kept the computer's descriptor and sign-in answer, and T3 saved that computer's Projects. */
async function keptEnough(): Promise<boolean> {
  const kept = await chrome.storage.local.get([DESCRIPTOR_KEY, AUTH_KEY]);
  const descriptor = kept[DESCRIPTOR_KEY] as { readonly environmentId?: unknown } | undefined;
  if (kept[AUTH_KEY] === undefined || typeof descriptor?.environmentId !== "string") return false;
  return t3SavedShell(descriptor.environmentId);
}

/**
 * The notice as the card the new tab and the composer show (reconnect.tsx `reconnectBanner`), from
 * the card's own parts: upstream's `ComposerBannerStack` reads GT's text, which the app sets up only
 * when it starts (pages/i18n.ts), after this.
 */
function NoticeCard(props: { readonly notice: NonNullable<ReturnType<typeof useReconnectNotice>["notice"]>; readonly onStart: () => void }) {
  const item = reconnectBanner(props.notice, props.onStart);
  return (
    <ComposerBanner.Root role="alert" variant={item.variant} detached density="comfortable">
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">{item.icon}</ComposerBanner.Icon>
        <ComposerBanner.Content className="items-baseline">
          <span className="min-w-0 font-medium leading-7 sm:leading-6">{item.title}</span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="min-w-14 sm:min-w-12">{item.actions}</ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

/** In the app's place: the Cupola mark and why the computer is not connected, with the one action. */
function Waiting() {
  const status = usePairStatus();
  const { notice, onStart } = useReconnectNotice(status);
  // While the worker is still connecting there is nothing to say yet: T3's splash stays.
  const [quietLong, setQuietLong] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuietLong(true), 1_000);
    return () => window.clearTimeout(timer);
  }, []);
  if (notice === null && !quietLong) return null;
  return (
    <div
      data-testid="start-gate"
      className="fixed inset-0 z-50 flex flex-col items-center overflow-y-auto bg-background px-6 pt-[18vh] pb-10 text-foreground"
    >
      <div className="flex items-center gap-2.5 px-1.5 py-1 text-muted-foreground">
        <img src="/icons/icon-128.png" alt="" width={40} height={40} className="size-10" />
        <span className="font-medium text-lg tracking-tight">Cupola</span>
      </div>
      <div className="mt-7 w-full max-w-[44rem]">
        {notice === null ? (
          <p role="status" className="text-center text-muted-foreground text-sm">
            Connecting to {status?.computer ?? "this computer"}…
          </p>
        ) : (
          <NoticeCard notice={notice} onStart={onStart} />
        )}
      </div>
    </div>
  );
}

/** Resolves once T3's app may start: at once in the usual cases, or when the computer connects. */
export async function startWhenStartable(): Promise<void> {
  let status: PairStatus;
  try {
    status = await ask({ t: "cupola.pair.status" });
  } catch {
    return; // No worker answer: T3's app starts and says what it can.
  }
  if (needsNoGate(status) || (await keptEnough())) return;

  // T3's styles load with its app, after this: the gate brings its own until the app starts.
  const styles = document.createElement("link");
  styles.rel = "stylesheet";
  styles.href = gateStyles;
  const styled = new Promise<void>((resolve) => {
    styles.addEventListener("load", () => resolve(), { once: true });
    styles.addEventListener("error", () => resolve(), { once: true });
  });
  document.head.append(styles);
  await styled;
  const host = document.createElement("div");
  host.id = "cupola-start-gate";
  document.body.append(host);
  const root = createRoot(host);
  root.render(<Waiting />);
  await new Promise<void>((resolve) => {
    let done = false;
    const check = () =>
      void ask({ t: "cupola.pair.status" }).then(
        (next) => {
          if (done || !needsNoGate(next)) return;
          done = true;
          stop();
          resolve();
        },
        () => {},
      );
    const stop = onLinkChange(check);
    // A change between the first answer and listening is not missed.
    check();
  });
  root.unmount();
  host.remove();
  styles.remove();
}

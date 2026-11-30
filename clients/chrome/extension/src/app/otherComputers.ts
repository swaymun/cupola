/**
 * Other paired computers as T3's own saved environments (installed by prelude.ts). T3's app already
 * shows several environments: each chat row names its computer, a Project on two computers shows
 * both, New thread picks the computer, and each environment has its own connection state. Cupola
 * adds no list of its own: each other computer the worker is paired with (worker/host/computers.ts)
 * is registered in T3's environment catalog as a bearer environment at its link address,
 * `http://<key>.cupola.invalid/`, which the worker routes to that computer's sealed connection.
 * The token is a placeholder: the tab never holds a credential for any computer (SEAM.md).
 *
 * Kept in step with the worker: registered once the computer's environment is known (its
 * descriptor, read after pairing), renamed with the computer, and removed when it is forgotten.
 * Nothing else in T3's catalog is touched.
 */
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { ask, onComputersChange, type ComputerSummary } from "../pages/control.ts";
import { COMPUTER_KEY, computerLinkUrls } from "../seam/protocol.ts";

/** What the tab sends as the bearer token: the worker's port ignores it (sideChannels.ts answers the ticket). */
const PLACEHOLDER_TOKEN = "cupola-link";

type Catalog = EnvironmentCatalogState;

/** T3's catalog entries Cupola registered: bearer targets whose connection id is a computer key. */
function cupolaEntries(catalog: Catalog): Map<string, { readonly environmentId: string; readonly label: string }> {
  const entries = new Map<string, { readonly environmentId: string; readonly label: string }>();
  for (const [environmentId, entry] of catalog.entries) {
    const target = entry.target;
    if (target._tag === "BearerConnectionTarget" && COMPUTER_KEY.test(target.connectionId)) {
      entries.set(target.connectionId, { environmentId, label: target.label });
    }
  }
  return entries;
}

function registration(computer: ComputerSummary & { readonly environmentId: string }): BearerConnectionRegistration {
  const environmentId = computer.environmentId as EnvironmentId;
  const label = computer.name ?? "Computer";
  const { httpBaseUrl, wsBaseUrl } = computerLinkUrls(computer.key);
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({ environmentId, label, connectionId: computer.key }),
    profile: new BearerConnectionProfile({ connectionId: computer.key, environmentId, label, httpBaseUrl, wsBaseUrl }),
    credential: new BearerConnectionCredential({ token: PLACEHOLDER_TOKEN }),
  });
}

let syncing: Promise<void> | undefined;
let again = false;

async function syncOnce(): Promise<void> {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return;
  const answer = await ask({ t: "cupola.computers.list" }).catch(() => undefined);
  if (answer === undefined || !Array.isArray(answer.computers)) return;
  const primary = answer.computers.find((computer) => computer.primary)?.environmentId;
  const wanted = new Map<string, ComputerSummary & { readonly environmentId: string }>();
  for (const computer of answer.computers) {
    if (computer.primary || computer.state !== "connected" || computer.environmentId === undefined) continue;
    // The same computer paired twice (this computer under another address) stays one environment.
    if (computer.environmentId === primary) continue;
    wanted.set(computer.key, { ...computer, environmentId: computer.environmentId });
  }
  const have = cupolaEntries(catalog);
  for (const [key, entry] of have) {
    const want = wanted.get(key);
    if (want !== undefined && want.environmentId === entry.environmentId) continue;
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, entry.environmentId as EnvironmentId);
    have.delete(key);
  }
  for (const [key, computer] of wanted) {
    const entry = have.get(key);
    if (entry !== undefined && entry.label === (computer.name ?? "Computer")) continue;
    const registered = await runAtomCommand(appAtomRegistry, environmentCatalog.register, registration(computer));
    if (registered._tag === "Failure") continue;
    await runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
      environmentId: computer.environmentId as EnvironmentId,
      enabled: true,
    });
  }
}

/** One sync at a time; a change heard during one runs one more after it. */
function sync(): void {
  if (syncing !== undefined) {
    again = true;
    return;
  }
  syncing = syncOnce()
    .catch((error: unknown) => console.warn("Cupola: the other computers could not be listed in the app.", error))
    .finally(() => {
      syncing = undefined;
      if (again) {
        again = false;
        sync();
      }
    });
}

export function installOtherComputers(): void {
  let ready = false;
  // T3's catalog is read from its own storage once the app's connection runtime starts.
  appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    (catalog) => {
      if (ready || !catalog.isReady) return;
      ready = true;
      sync();
    },
    { immediate: true },
  );
  onComputersChange(() => {
    if (ready) sync();
  });
}

/**
 * This computer's settings in Cupola's Settings sections (docs/cupola-settings-map.md): every
 * `cupola setup` setting, the relay and `cupola status --check`, through the computer's own routes
 * (worker/host/hostSettings.ts; clients/t3/cupola/modules/host-status `settings.ts`), which run the
 * same `setup` as the terminal. Shared by This computer, Phones and browsers, Reach from anywhere
 * and Screen sharing, so a change saved in one shows in all.
 *
 * A change can restart Cupola on the computer, so saving starts it and then reads the settings
 * again until the computer's record of that change says it is done or why it failed; while Cupola
 * restarts the reads fail and are retried. Every control shows its saving state and a failure in
 * the computer's words.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { SettingsRow } from "~/components/settings/settingsLayout";

import { onLinkChange } from "../pages/control.ts";
import type { HostSettingsAnswer, HostSettingsRoute } from "../worker/control.ts";
import { askHost } from "./hostCall.ts";

// ---------------------------------------------------------------------------------------------
// The computer's answers (cli/src/hostSettings.ts `HostSettings`, modules/host-status `SettingsCheck`)

export interface HostSettings {
  readonly name: string | null;
  readonly tunnel: "tailscale" | "none";
  readonly origin: string | null;
  readonly httpsPort: number;
  readonly computer: boolean;
  readonly lan: {
    readonly enabled: boolean;
    readonly port: number;
    readonly state: string;
    readonly origins: ReadonlyArray<string>;
    readonly detail: string | null;
  };
  readonly autostart: { readonly manager: string; readonly installed: boolean; readonly running: boolean };
  readonly lastChange: { readonly id: string; readonly state: "applying" | "done" | "failed"; readonly message: string | null } | null;
}

/** What a Settings change may set (the host's `SettingsChangeRequest`). */
export interface SettingsChange {
  readonly name?: string;
  readonly tunnel?: "tailscale" | "none";
  readonly origin?: string;
  readonly httpsPort?: number;
  readonly computer?: boolean;
  readonly lan?: "on" | "off";
  readonly lanPort?: number;
  readonly autostart?: boolean;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function settingsOf(value: unknown): HostSettings | undefined {
  const body = record(value);
  const lan = record(body?.lan);
  const autostart = record(body?.autostart);
  if (body === undefined || lan === undefined || autostart === undefined) return undefined;
  if (typeof body.httpsPort !== "number" || typeof lan.port !== "number" || typeof lan.enabled !== "boolean") return undefined;
  const last = record(body.lastChange);
  return {
    name: typeof body.name === "string" ? body.name : null,
    tunnel: body.tunnel === "none" ? "none" : "tailscale",
    origin: typeof body.origin === "string" ? body.origin : null,
    httpsPort: body.httpsPort,
    computer: body.computer === true,
    lan: {
      enabled: lan.enabled,
      port: lan.port,
      state: typeof lan.state === "string" ? lan.state : "off",
      origins: Array.isArray(lan.origins) ? lan.origins.filter((origin): origin is string => typeof origin === "string") : [],
      detail: typeof lan.detail === "string" ? lan.detail : null,
    },
    autostart: {
      manager: typeof autostart.manager === "string" ? autostart.manager : "",
      installed: autostart.installed === true,
      running: autostart.running === true,
    },
    lastChange:
      last !== undefined && typeof last.id === "string" && (last.state === "applying" || last.state === "done" || last.state === "failed")
        ? { id: last.id, state: last.state, message: typeof last.message === "string" ? last.message : null }
        : null,
  };
}

/** One call to the computer's Settings routes: the answer's JSON, or why there is none. */
export async function settingsCall(route: HostSettingsRoute, body?: Readonly<Record<string, unknown>>): Promise<HostSettingsAnswer> {
  const answered = await askHost({ t: "cupola.host.settings", route, ...(body === undefined ? {} : { body }) });
  if (answered.state === "failed") return answered.lasting === true ? { ok: false, reason: answered.reason, lasting: true } : { ok: false, reason: answered.reason };
  if (answered.state !== "ready") return { ok: false, reason: "Try again." };
  const answer = answered.value;
  return answer.ok ? { ok: true, value: answer.value } : { ok: false, reason: answer.reason };
}

// ---------------------------------------------------------------------------------------------
// The shared store

/** Which setting a change is about, so only its control shows "Saving". */
export type SettingKey = keyof SettingsChange;

export interface SettingsState {
  readonly settings: HostSettings | null;
  /** Reading the settings (first show, or after a change). */
  readonly loading: boolean;
  /** Why the settings could not be read. */
  readonly readFailure: string | null;
  /** Reading again will not help (an older Cupola, or one without its settings tool): no Try again. */
  readonly readLasting: boolean;
  /** The settings being saved now. */
  readonly saving: ReadonlySet<SettingKey>;
  /** Why the last change of each setting failed, in the computer's words. */
  readonly failures: Readonly<Partial<Record<SettingKey, string>>>;
}

/** How long a change may take, its restart included (`cupola setup` waits up to a minute for same Wi-Fi). */
const CHANGE_MS = 120_000;
const POLL_MS = 1_000;

let state: SettingsState = { settings: null, loading: false, readFailure: null, readLasting: false, saving: new Set(), failures: {} };
const listeners = new Set<() => void>();
const set = (next: Partial<SettingsState>): void => {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The last read's refusal said reading again will not help. */
let lastReadLasting = false;

async function read(): Promise<HostSettings | string> {
  const answer = await settingsCall("settings");
  lastReadLasting = !answer.ok && answer.lasting === true;
  if (!answer.ok) return answer.reason;
  return settingsOf(answer.value) ?? "Cupola on the computer gave an answer this page can't read. Update Cupola, then try again.";
}

export async function reloadSettings(): Promise<void> {
  set({ loading: true });
  const found = await read();
  set(typeof found === "string" ? { loading: false, readFailure: found, readLasting: lastReadLasting } : { loading: false, readFailure: null, readLasting: false, settings: found });
}

/**
 * Saves a change: the computer starts it and keeps a record of how it went. Reads until that
 * record is finished; a read that fails while Cupola restarts is tried again.
 */
export async function saveSettings(change: SettingsChange): Promise<boolean> {
  const keys = Object.keys(change) as Array<SettingKey>;
  const failures = { ...state.failures };
  for (const key of keys) delete failures[key];
  set({ saving: new Set([...state.saving, ...keys]), failures });
  const fail = (reason: string): false => {
    const failed = { ...state.failures };
    for (const key of keys) failed[key] = reason;
    set({ saving: new Set([...state.saving].filter((key) => !keys.includes(key))), failures: failed });
    return false;
  };
  const started = await settingsCall("settings.save", change as Record<string, unknown>);
  if (!started.ok) return fail(started.reason);
  const id = record(started.value)?.id;
  if (typeof id !== "string") return fail("Cupola on the computer gave an answer this page can't read. Try again.");
  const deadline = Date.now() + CHANGE_MS;
  for (;;) {
    await wait(POLL_MS);
    const found = await read();
    if (typeof found !== "string" && found.lastChange?.id === id && found.lastChange.state !== "applying") {
      set({ settings: found, readFailure: null });
      if (found.lastChange.state === "failed") return fail(found.lastChange.message ?? "The change did not finish. Try again.");
      set({ saving: new Set([...state.saving].filter((key) => !keys.includes(key))) });
      return true;
    }
    if (Date.now() > deadline) {
      return fail(typeof found === "string" ? found : "Cupola on the computer is taking too long to apply this. Check again in a moment.");
    }
  }
}

/** The shared settings, read on first show and again when the computer reconnects. */
export function useHostSettings(): SettingsState {
  const shown = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (state.settings === null && !state.loading) void reloadSettings();
    return onLinkChange((phase) => {
      if (phase === "connected" && state.saving.size === 0) void reloadSettings();
    });
  }, []);
  return shown;
}

// ---------------------------------------------------------------------------------------------
// Rows

/** The line under a row: saving, the failure, or the row's own words. */
export function RowNote({ id, saving, failure, children }: { readonly id: string; readonly saving: boolean; readonly failure: string | undefined; readonly children?: React.ReactNode }) {
  if (saving) {
    return (
      <span className="inline-flex items-center gap-1.5" data-testid={`${id}-saving`} role="status">
        <Spinner size="sm" aria-hidden="true" role="presentation" />
        Saving. Cupola on the computer may restart to apply this.
      </span>
    );
  }
  if (failure !== undefined) {
    return (
      <span className="text-destructive-foreground" data-testid={`${id}-failure`} role="alert">
        {failure}
      </span>
    );
  }
  return <>{children}</>;
}

/** Why a row has no control yet: the settings are loading, or could not be read. */
export function SettingsUnavailableRow({ shown, id, title }: { readonly shown: SettingsState; readonly id: string; readonly title: string }) {
  return (
    <SettingsRow
      data-testid={`${id}-unavailable`}
      title={title}
      description={
        shown.readFailure !== null ? (
          <span role="alert">{shown.readFailure}</span>
        ) : (
          <span className="inline-flex items-center gap-1.5" role="status">
            <Spinner size="sm" aria-hidden="true" role="presentation" />
            Reading this computer's settings…
          </span>
        )
      }
      control={
        shown.readFailure !== null && !shown.readLasting ? (
          <Button size="sm" variant="outline" onClick={() => void reloadSettings()} disabled={shown.loading}>
            Try again
          </Button>
        ) : undefined
      }
    />
  );
}

/** A setting that is on or off: a switch that saves through `setup` at once. */
export function SettingSwitchRow({
  id,
  title,
  description,
  checked,
  setting,
  shown,
  change,
}: {
  readonly id: string;
  readonly title: string;
  readonly description: React.ReactNode;
  readonly checked: boolean;
  readonly setting: SettingKey;
  readonly shown: SettingsState;
  readonly change: (checked: boolean) => SettingsChange;
}) {
  const saving = shown.saving.has(setting);
  return (
    <SettingsRow
      data-testid={id}
      data-checked={checked ? "true" : "false"}
      title={title}
      description={<RowNote id={id} saving={saving} failure={shown.failures[setting]}>{description}</RowNote>}
      control={
        <Switch
          data-testid={`${id}-switch`}
          aria-label={title}
          checked={checked}
          disabled={saving}
          onCheckedChange={(next) => void saveSettings(change(Boolean(next)))}
        />
      }
    />
  );
}

/** A setting typed in (a name, an address, a port): its value, and a field with Save once changed. */
export function SettingFieldRow({
  id,
  title,
  description,
  value,
  setting,
  shown,
  change,
  validate,
  inputMode,
  placeholder,
  onDone,
}: {
  readonly id: string;
  readonly title: string;
  readonly description: React.ReactNode;
  readonly value: string;
  readonly setting: SettingKey;
  readonly shown: SettingsState;
  /** The change for the typed text, or the plain sentence that refuses it. */
  readonly change: (text: string) => SettingsChange | string;
  readonly validate?: (text: string) => string | undefined;
  readonly inputMode?: "text" | "numeric" | "url" | undefined;
  readonly placeholder?: string | undefined;
  /** With a Cancel button: called on Cancel and once a save went through. */
  readonly onDone?: (() => void) | undefined;
}) {
  const [draft, setDraft] = useState(value);
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  useEffect(() => setDraft(value), [value]);
  const saving = shown.saving.has(setting);
  const changed = draft.trim() !== value;
  const save = useCallback(() => {
    const refused = validate?.(draft.trim());
    const made = refused === undefined ? change(draft.trim()) : refused;
    if (typeof made === "string") {
      setRefusal(made);
      return;
    }
    setRefusal(undefined);
    void saveSettings(made).then((saved) => {
      if (saved) onDone?.();
    });
  }, [change, draft, validate, onDone]);
  return (
    <SettingsRow
      data-testid={id}
      title={title}
      description={<RowNote id={id} saving={saving} failure={refusal ?? shown.failures[setting]}>{description}</RowNote>}
      control={
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <Input
            data-testid={`${id}-input`}
            aria-label={title}
            className={inputMode === "url" ? "w-64" : "w-48"}
            size="sm"
            value={draft}
            inputMode={inputMode}
            placeholder={placeholder}
            disabled={saving}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          {changed || saving ? (
            <Button size="sm" type="submit" data-testid={`${id}-save`} disabled={saving || !changed}>
              {saving ? <Spinner size="sm" aria-hidden="true" role="presentation" /> : null}
              Save
            </Button>
          ) : null}
          {onDone !== undefined ? (
            <Button size="sm" variant="ghost" type="button" disabled={saving} onClick={onDone}>
              Cancel
            </Button>
          ) : null}
        </form>
      }
    />
  );
}

/** A port typed in: a whole number from 1 to 65535. */
export function portOf(text: string): number | string {
  const port = Number(text);
  return /^\d+$/.test(text) && port >= 1 && port <= 65535 ? port : "A port is a whole number from 1 to 65535.";
}

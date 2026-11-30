/**
 * "Check this computer" in Settings → Connections → This computer: `cupola status --check`'s checks
 * as the computer makes them (`GET /api/v1/host/checks`, modules/host-status `settings.ts`). A check
 * whose fix is an action has it as a button (Start when I sign in saves through `setup`; Open System
 * Settings is `cupola permissions grant` on the computer); the others say what to do in words.
 */
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { SettingsRow } from "~/components/settings/settingsLayout";

import { useHostCall } from "./hostCall.ts";
import { saveSettings, settingsCall } from "./hostSettings.tsx";

interface Check {
  readonly id: string;
  readonly status: "ok" | "warning" | "failed" | "unavailable";
  readonly summary: string;
  readonly fix: string | null;
  readonly action: { readonly kind: "autostart" | "permissions"; readonly label: string } | null;
}

const STATUS_WORD: Readonly<Record<Check["status"], string>> = {
  ok: "OK",
  warning: "Needs attention",
  failed: "Failed",
  unavailable: "Not checked",
};

function checksOf(value: unknown): ReadonlyArray<Check> | undefined {
  const checks = (value as { readonly checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return undefined;
  return checks.filter(
    (check): check is Check => typeof check === "object" && check !== null && typeof check.id === "string" && typeof check.summary === "string",
  );
}

function FixButton({ check, onFixed }: { readonly check: Check; readonly onFixed: () => void }) {
  const [state, setState] = useState<{ readonly busy: boolean; readonly failure?: string }>({ busy: false });
  const action = check.action;
  if (action === null) return null;
  const run = async () => {
    setState({ busy: true });
    if (action.kind === "autostart") {
      const saved = await saveSettings({ autostart: true });
      setState(saved ? { busy: false } : { busy: false, failure: "Cupola could not turn this on. See This computer → Start Cupola when you sign in." });
    } else {
      const answer = await settingsCall("checks.fix", { action: action.kind });
      setState(answer.ok ? { busy: false } : { busy: false, failure: answer.reason });
    }
    onFixed();
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <Button size="sm" data-testid={`check-fix-${check.id}`} disabled={state.busy} onClick={() => void run()}>
        {state.busy ? <Spinner size="sm" aria-hidden="true" role="presentation" /> : null}
        {action.label}
      </Button>
      {state.failure !== undefined ? (
        <span className="max-w-64 text-right text-destructive-foreground text-xs" role="alert">
          {state.failure}
        </span>
      ) : null}
    </div>
  );
}

export function ComputerChecks() {
  const call = useHostCall({ t: "cupola.host.settings", route: "checks" }, { load: true });
  const status = call.status;
  const answer = status.state === "ready" ? status.value : undefined;
  const checks = answer?.ok === true ? checksOf(answer.value) : undefined;
  const loading = status.state === "loading";
  const failure = status.state === "failed" ? status.reason : answer !== undefined && checks === undefined ? "Cupola on the computer gave an answer this page can't read." : undefined;
  const failing = checks?.filter((check) => check.status !== "ok") ?? [];
  return (
    <>
      <SettingsRow
        data-testid="computer-checks"
        data-state={loading ? "loading" : failure !== undefined ? "failed" : failing.length > 0 ? "attention" : "ok"}
        title="Check this computer"
        description={
          loading ? (
            <span className="inline-flex items-center gap-1.5" role="status">
              <Spinner size="sm" aria-hidden="true" role="presentation" />
              Checking…
            </span>
          ) : failure !== undefined ? (
            <span role="alert">{failure}</span>
          ) : checks === undefined ? (
            "Looks for anything that keeps your phone or this browser from reaching Cupola."
          ) : failing.length === 0 ? (
            `All ${checks.length} checks passed.`
          ) : (
            `${failing.length} of ${checks.length} checks need attention.`
          )
        }
        control={
          status.state === "failed" && status.lasting === true ? undefined : (
            <Button size="sm" variant="outline" data-testid="computer-checks-run" disabled={loading} onClick={() => void call.run()}>
              Check again
            </Button>
          )
        }
      />
      {/* The passed ones are counted above; their lines (folders, programs) are developer details. */}
      {failing.map((check, index) => (
        <SettingsRow
          key={`${check.id}-${index}`}
          data-testid={`check-${check.id}`}
          data-status={check.status}
          title={
            <span className="inline-flex items-center gap-2">
              <span
                className={
                  check.status === "ok"
                    ? "text-success-foreground text-xs"
                    : check.status === "failed"
                      ? "text-destructive-foreground text-xs"
                      : "text-warning-foreground text-xs"
                }
              >
                {STATUS_WORD[check.status]}
              </span>
              <span>{check.summary}</span>
            </span>
          }
          description={check.fix ?? undefined}
          control={<FixButton check={check} onFixed={() => void call.run()} />}
        />
      ))}
    </>
  );
}

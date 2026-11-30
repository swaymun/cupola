/**
 * Settings → Connections → "Other computers" (registered in prelude.ts, after This computer): every
 * other computer this browser is paired with, its name, address and whether it is connected now, in
 * the words This computer uses; Forget for each, and Add a computer, which opens the pairing page's
 * second view (`pair.html#add`, pages/pair/AddComputer.tsx). Their chats are in T3's own chat list,
 * each row naming its computer, and New thread picks among them (otherComputers.ts).
 */
import { useCallback, useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";

import { ask, onComputersChange, PAIR_PAGE, type ComputerSummary } from "../pages/control.ts";
import { NO_WORKER } from "./hostCall.ts";

const ADD_URL = `${PAIR_PAGE}#add`;

/** The connection in This computer's words (thisComputerSection.tsx `connectionTitle`). */
function stateTitle(computer: ComputerSummary): string {
  if (computer.state !== "connected") return "Not paired";
  switch (computer.connection) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting…";
    case "reconnecting":
      return "Not reachable";
    default:
      return "Not connected";
  }
}

/** Why a paired computer is not reachable, said for that computer rather than "this computer". */
function stateDescription(computer: ComputerSummary): string {
  const where = computer.address === undefined ? "" : ` at ${computer.address.replace(/^https?:\/\//, "")}`;
  switch (computer.connection) {
    case "connected":
      return `This browser can reach it now${where}.`;
    case "connecting":
      return `Dialing it${where}.`;
    case "reconnecting":
      return `Cupola isn't answering${where}. Start Cupola on that computer, or check it is on the same network; this browser keeps trying.`;
    default:
      return computer.reason ?? "Forget it and add it again to connect.";
  }
}

export default function OtherComputersSection() {
  const [computers, setComputers] = useState<ReadonlyArray<ComputerSummary> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const answer = await ask({ t: "cupola.computers.list" });
      setComputers(answer.computers.filter((computer) => !computer.primary && computer.state === "connected"));
      setProblem(null);
    } catch {
      setProblem(NO_WORKER);
    }
  }, []);

  useEffect(() => {
    void load();
    return onComputersChange(() => void load());
  }, [load]);

  const forget = async (key: string) => {
    setForgetting(key);
    try {
      await ask({ t: "cupola.pair.forget", computer: key });
      await load();
    } catch {
      setProblem(NO_WORKER);
    } finally {
      setForgetting(null);
    }
  };

  return (
    <SettingsSection id="other-computers" title="Other computers">
      {computers === null && problem === null && (
        <SettingsRow title="Loading…" data-testid="other-computers-loading" />
      )}
      {problem !== null && (
        <SettingsRow title={<span role="alert" data-testid="other-computers-problem">{problem}</span>} />
      )}
      {computers?.map((computer) => (
        <SettingsRow
          key={computer.key}
          data-testid="other-computer"
          data-computer={computer.key}
          data-connection={computer.connection ?? "none"}
          title={
            <span className="flex items-baseline gap-2">
              <span data-testid="other-computer-name">{computer.name ?? "Computer"}</span>
              <span className="text-muted-foreground text-xs" data-testid="other-computer-state">
                {stateTitle(computer)}
              </span>
            </span>
          }
          description={<span data-testid="other-computer-reason">{stateDescription(computer)}</span>}
          control={
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={forgetting === computer.key}
              data-testid="other-computer-forget"
              onClick={() => void forget(computer.key)}
            >
              {forgetting === computer.key ? "Forgetting…" : "Forget"}
            </Button>
          }
        />
      ))}
      <SettingsRow
        title="Add a computer"
        description={
          computers !== null && computers.length === 0
            ? "Pair this browser with Cupola on another computer too. Its chats show beside this computer's, each named by its computer."
            : "Pair this browser with Cupola on one more computer."
        }
        control={
          <Button size="sm" variant="outline" data-testid="other-computers-add" render={<a href={chrome.runtime.getURL(ADD_URL)} />}>
            Add a computer
          </Button>
        }
      />
    </SettingsSection>
  );
}

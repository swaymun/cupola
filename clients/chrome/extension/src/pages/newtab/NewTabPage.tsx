import { PlusIcon, SettingsIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

import { ComposerBannerStack } from "~/components/chat/ComposerBannerStack";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

import { reconnectBanner, usePairStatus, useReconnectNotice } from "../../app/reconnect.tsx";
import { ImportAction, offerShown, useT3Import } from "../../app/t3Import.tsx";
import { MovingChatsBanner } from "../movingChats.tsx";
import { ask, chatKeyLabel, chatPagePath, isMac, onChatsChange, OPEN_ADD_PROJECT_KEY, PAIR_PAGE, type RecentChat } from "../control.ts";
import { addressFrom } from "./address.ts";
import { formatDate, formatTime, useMinuteClock } from "./clock.ts";
import { choiceOf, NewTabComposer, type ComposerData } from "./NewTabComposer.tsx";
import { composerData, initialPicks, saveLastChoice, withProject, type Picks } from "./picks.ts";
import { recentTime } from "./recentTime.ts";
import { TopLinks } from "./TopLinks.tsx";

const RECENT_LIMIT = 6;
/** Asking again for agents and Projects that could not be read while connected: 2 s more each time, at most 10 s apart. */
const OPTIONS_RETRY_MS = 2_000;
const OPTIONS_RETRY_MAX_MS = 10_000;
/** The app page, which lists every chat. */
const CHATS_PAGE = "index.html";
/** T3's Settings, in the app page (the sidebar's gear goes to `/settings`). */
const SETTINGS_PAGE = "index.html#/settings";
/** T3's wording when there is no Project to start in (NoProjectsHero). */
const NO_PROJECT_TEXT = "Add a project to start your first thread.";

type Connection = "loading" | "connected" | "not-connected";

/** Upstream's composer is as wide as the chat column it sits under in the app. */
const COMPOSER_WIDTH = { "--chat-content-max-width": "44rem" } as CSSProperties;
/** The moving-chats and import notices sit under the top links (movingChats.tsx reads this height). */
const UNDER_TOP_LINKS = { "--workspace-topbar-height": "2.75rem" } as CSSProperties;

/** Focus already in a field, or in a picker's popup: typing belongs there. */
function typingElsewhere(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable) {
    return true;
  }
  return element instanceof HTMLAnchorElement || element.closest("[role=dialog], [role=listbox], [role=menu]") !== null;
}

/**
 * The new tab, Cupola's new chat screen: the mark, the time and date, upstream's composer
 * (NewTabComposer.tsx) and the recent chats. Return goes to an address or searches
 * with the browser's default search engine; Command-Return (Control-Return elsewhere) or the send
 * button starts a chat with what was typed, in the Project, agent, model and access mode the
 * pickers show. Not paired, the pairing prompt takes the composer's place.
 */
export function NewTabPage() {
  const field = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [connection, setConnection] = useState<Connection>("loading");
  const [recent, setRecent] = useState<ReadonlyArray<RecentChat>>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<ComposerData | null>(null);
  const [picks, setPicks] = useState<Picks | null>(null);
  /** Why the computer's agents and Projects are not shown, once it was asked. */
  const [optionsProblem, setOptionsProblem] = useState<string | null>(null);
  /**
   * Failed reads of the agents and Projects because the computer could not be asked (`unreachable`)
   * since the last one that worked: no line for them (the reconnect banner speaks about an outage),
   * and the page asks again while the connection is "connected".
   */
  const [optionsMissed, setOptionsMissed] = useState(0);
  /** `problem` came from a start the computer could not take while it was away: it clears once the connection is "connected". */
  const [problemAway, setProblemAway] = useState(false);
  const imported = useT3Import();
  // Why the paired computer is not connected, and the one thing to do (reconnect.tsx).
  const pairStatus = usePairStatus();
  const { notice, onStart } = useReconnectNotice(pairStatus);

  const loadOptions = useCallback(async () => {
    const options = await ask({ t: "cupola.composer.options" });
    if (!options.ok) {
      setOptionsProblem(options.unreachable === true ? null : options.reason);
      setOptionsMissed((missed) => (options.unreachable === true ? missed + 1 : 0));
      return;
    }
    setOptionsMissed(0);
    const prepared = composerData(options);
    const first = initialPicks(prepared);
    setOptionsProblem(
      first === null ? "This computer has no agent with a model yet. Set one up in Cupola on your computer." : null,
    );
    setData(prepared);
    setPicks(first);
  }, []);

  useEffect(() => {
    void (async () => {
      const status = await ask({ t: "cupola.pair.status" });
      const connected = status.state === "connected";
      setConnection(connected ? "connected" : "not-connected");
      if (!connected) return;
      const [{ chats }] = await Promise.all([
        ask({ t: "cupola.chats.recent", query: "", limit: RECENT_LIMIT }),
        loadOptions(),
      ]);
      setRecent(chats);
    })();
  }, [loadOptions]);

  // The computer came back after this page opened: its agents, Projects and chats.
  const linkPhase = pairStatus?.state === "connected" ? pairStatus.connection : undefined;
  const sawAway = useRef(false);
  useEffect(() => {
    if (linkPhase !== undefined && linkPhase !== "connected" && linkPhase !== "connecting") sawAway.current = true;
    if (linkPhase !== "connected" || !sawAway.current) return;
    sawAway.current = false;
    setProblem(null);
    setOptionsProblem(null);
    void loadOptions();
    void ask({ t: "cupola.chats.recent", query: "", limit: RECENT_LIMIT }).then(({ chats }) => setRecent(chats));
  }, [linkPhase, loadOptions]);

  // A chat started, moved or gone anywhere (this browser, the phone, the computer) while this tab is open.
  useEffect(
    () =>
      onChatsChange(
        () => void ask({ t: "cupola.chats.recent", query: "", limit: RECENT_LIMIT }).then(({ chats }) => setRecent(chats), () => {}),
      ),
    [],
  );

  // A read or a start that failed because the computer could not be asked (a redial, a worker that
  // just woke, a computer that did not answer) leaves no line once the connection is "connected":
  // the start's line clears, and the agents and Projects are asked again, at once and then at
  // most every OPTIONS_RETRY_MAX_MS while they still cannot be read.
  useEffect(() => {
    if (linkPhase !== "connected") return;
    if (problemAway) {
      setProblemAway(false);
      setProblem(null);
    }
    if (optionsMissed === 0) return;
    const timer = window.setTimeout(
      () => void loadOptions(),
      Math.min(OPTIONS_RETRY_MS * (optionsMissed - 1), OPTIONS_RETRY_MAX_MS),
    );
    return () => window.clearTimeout(timer);
  }, [linkPhase, optionsMissed, problemAway, loadOptions]);

  // An import this page started brings the Projects of the imported chats: offer them.
  const importFinishedHere = imported.finishedHere && imported.status.state === "done";
  useEffect(() => {
    if (importFinishedHere) void loadOptions();
  }, [importFinishedHere, loadOptions]);

  const addProject = () => {
    sessionStorage.setItem(OPEN_ADD_PROJECT_KEY, "1");
    window.location.assign(chrome.runtime.getURL(CHATS_PAGE));
  };

  // Chrome gives a new tab's keyboard focus to the address bar. Once the page has focus (a click
  // anywhere, or Tab from the address bar), the first key press lands in the field.
  useEffect(() => {
    const focusField = (event: globalThis.KeyboardEvent) => {
      const input = field.current;
      if (input === null || document.activeElement === input) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return;
      if (typingElsewhere(document.activeElement)) return;
      input.focus();
    };
    const focusOnBackgroundClick = (event: MouseEvent) => {
      if (event.target === document.body || (event.target as HTMLElement).dataset.backdrop) {
        field.current?.focus();
      }
    };
    document.addEventListener("keydown", focusField);
    document.addEventListener("click", focusOnBackgroundClick);
    return () => {
      document.removeEventListener("keydown", focusField);
      document.removeEventListener("click", focusOnBackgroundClick);
    };
  }, []);

  const noProject = data !== null && data.projects.length === 0;
  const sendDisabledReason = noProject
    ? NO_PROJECT_TEXT
    : null;

  const startChat = async (prompt: string) => {
    if (sendDisabledReason !== null) {
      setProblem(sendDisabledReason);
      return;
    }
    setBusy(true);
    setProblem(null);
    const choice = data !== null && picks !== null ? choiceOf(data, picks) : undefined;
    const result = await ask({ t: "cupola.chat.start", prompt, ...(choice === undefined ? {} : { choice }) });
    if (result.ok) {
      if (picks !== null) saveLastChoice(picks);
      window.location.assign(chrome.runtime.getURL(chatPagePath(result.environmentId, result.chatId)));
      return;
    }
    setBusy(false);
    setProblemAway(result.unreachable === true && linkPhase !== "connected");
    setProblem(result.reason);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Shift-Return adds a line, as in upstream's composer.
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || busy) return;
    event.preventDefault();
    const typed = text.trim();
    if (typed === "") return;
    const chatKey = isMac ? event.metaKey : event.ctrlKey;
    if (chatKey) {
      void startChat(typed);
      return;
    }
    const address = addressFrom(typed);
    if (address !== undefined) {
      window.location.assign(address);
      return;
    }
    void chrome.search.query({ text: typed, disposition: "CURRENT_TAB" });
  };

  const now = useMinuteClock();

  return (
    <div
      data-backdrop="true"
      className="flex min-h-full flex-col items-center bg-background px-6 pt-[18vh] pb-10 text-foreground"
      style={UNDER_TOP_LINKS}
    >
      {connection === "connected" ? <MovingChatsBanner /> : null}
      <TopLinks />
      <div data-backdrop="true" className="flex w-full max-w-(--chat-content-max-width) flex-col" style={COMPOSER_WIDTH}>
        <header data-backdrop="true" className="flex flex-col items-center">
          {/* The mark opens the chats in this tab, as the app's own sidebar mark does. */}
          <a
            href={chrome.runtime.getURL(CHATS_PAGE)}
            aria-label="Cupola chats"
            data-testid="newtab-home"
            className="flex items-center gap-2.5 rounded-lg px-1.5 py-1 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <img src="/icons/icon-128.png" alt="" width={40} height={40} className="size-10" />
            <span className="font-medium text-lg tracking-tight">Cupola</span>
          </a>
          {/* The time is read when the person looks; it is not announced as it changes. */}
          <time
            data-testid="newtab-time"
            dateTime={now.toISOString()}
            className="mt-5 font-light text-[4.25rem] tabular-nums leading-none tracking-tight"
          >
            {formatTime(now)}
          </time>
          <p data-testid="newtab-date" className="mt-2 text-muted-foreground text-sm">
            {formatDate(now)}
          </p>
        </header>
        <div data-backdrop="true" className="mt-7 flex flex-col gap-3">
          {connection === "not-connected" ? (
            <p className="text-center text-muted-foreground text-sm">
              To start chats here,{" "}
              <a className="text-foreground underline underline-offset-4" href={PAIR_PAGE}>
                pair Cupola with your computer
              </a>
              .
            </p>
          ) : connection === "connected" ? (
            <>
              {notice !== null && (
                <div data-testid="newtab-reconnect">
                  <ComposerBannerStack items={[reconnectBanner(notice, onStart)]} detached />
                </div>
              )}
              <NewTabComposer
                field={field}
                text={text}
                busy={busy}
                data={data}
                picks={picks}
                sendDisabledReason={sendDisabledReason}
                emptyProjects={
                  <span data-testid="newtab-no-project" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-1.75">
                    <span className="min-w-0">{NO_PROJECT_TEXT}</span>
                    {offerShown(imported) ? <ImportAction view={imported} size="sm" /> : null}
                    <ComposerControl size="xs" type="button" data-testid="newtab-add-project" onClick={addProject}>
                      <PlusIcon aria-hidden="true" className="size-3" />
                      Add project
                    </ComposerControl>
                  </span>
                }
                onAddProject={addProject}
                onTextChange={(next) => {
                  setText(next);
                  setProblem(null);
                  setProblemAway(false);
                }}
                onKeyDown={onKeyDown}
                onPicksChange={setPicks}
                onProjectChange={(projectId) => {
                  if (data !== null && picks !== null) setPicks(withProject(data, picks, projectId));
                }}
                onStart={() => {
                  const typed = text.trim();
                  if (typed !== "" && !busy) void startChat(typed);
                }}
              />
              <p id="newtab-keys" className="px-3 text-muted-foreground text-xs">
                <Kbd>Return</Kbd> to go or search · <Kbd>{chatKeyLabel}</Kbd>
                <Kbd>Return</Kbd> to start a chat
              </p>
              {problem !== null && (
                <p role="alert" data-testid="newtab-problem" className="px-3 text-destructive-foreground text-sm">
                  {problem}
                </p>
              )}
              {optionsProblem !== null && problem === null && notice === null && (
                <p data-testid="newtab-options-problem" className="px-3 text-muted-foreground text-sm">
                  {optionsProblem}
                </p>
              )}
            </>
          ) : null}
        </div>
        {recent.length > 0 && (
          <nav aria-label="Recent chats" className="mt-7">
            <h2 className="mb-1 px-2 font-medium text-muted-foreground text-xs">Recent chats</h2>
            <ul className="flex flex-col">
              {recent.map((chat) => (
                <li key={`${chat.environmentId}/${chat.id}`}>
                  <a
                    className="flex h-9 items-center gap-3 rounded-lg px-2 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="newtab-recent"
                    href={chrome.runtime.getURL(chatPagePath(chat.environmentId, chat.id))}
                  >
                    <span className="min-w-0 flex-1 truncate text-sm">{chat.title}</span>
                    <span className="min-w-0 max-w-[45%] shrink truncate text-muted-foreground text-xs">
                      {[chat.project, chat.computer].filter((part) => part !== "").join(" · ")}
                    </span>
                    <span className="w-12 shrink-0 text-right text-muted-foreground text-xs tabular-nums">
                      {recentTime(chat.updatedAt, now)}
                    </span>
                  </a>
                </li>
              ))}
              <li>
                <a
                  className="flex h-9 items-center rounded-lg px-2 text-muted-foreground text-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="newtab-all-chats"
                  href={chrome.runtime.getURL(CHATS_PAGE)}
                >
                  All chats
                </a>
              </li>
            </ul>
          </nav>
        )}
      </div>
      {/* The app sidebar's gear: Settings, in this tab; bottom left, as in the app's sidebar, and last in tab order. */}
      <div className="fixed bottom-3 left-3">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Settings"
                data-testid="newtab-settings"
                className="text-muted-foreground hover:text-foreground"
                render={<a href={chrome.runtime.getURL(SETTINGS_PAGE)} />}
              />
            }
          >
            <SettingsIcon />
          </TooltipTrigger>
          <TooltipPopup side="top">Settings</TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}

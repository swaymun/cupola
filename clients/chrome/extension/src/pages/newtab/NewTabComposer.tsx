import type {
  EnvironmentId,
  ProviderInstanceId,
  ProviderOptionSelection,
  RuntimeMode,
  ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { FolderPlusIcon } from "lucide-react";
import { useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";

import { ComposerContextLabel } from "~/components/ComposerContextLabel";
import { ComposerContextPermissions } from "~/components/ComposerContextPermissions";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { ComposerEffortColumn, ComposerPickerFooter, describeComposerEffort } from "~/components/chat/ComposerModelEffort";
import { ComposerPrimaryActions } from "~/components/chat/ComposerPrimaryActions";
import { ComposerSurface } from "~/components/chat/ComposerSurface";
import { DraftProjectName } from "~/components/chat/DraftProjectName";
import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { resolveCompatibleRuntimeMode, resolveRuntimeModeOptions } from "~/components/chat/runtimeModeConfig";
import type { TraitsSelectionInput } from "~/components/chat/TraitsPicker";
import { ProjectFavicon, type ProjectFaviconProject } from "~/components/ProjectFavicon";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "~/components/ui/combobox";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { getAppModelOptionsForInstance } from "~/modelSelection";
import type { ProviderInstanceEntry } from "~/providerInstances";

import type { ChatChoice, ComposerProject } from "../control.ts";
import type { Picks } from "./picks.ts";

/** What the composer offers, prepared once when the worker answers (picks.ts: `composerData`). */
export interface ComposerData {
  readonly environmentId: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly projects: ReadonlyArray<ComposerProject>;
}

interface PickerItem {
  readonly value: string;
  readonly label: string;
}

/** The project menu's last row, as in T3's draft Project picker. */
const ADD_PROJECT_VALUE = "add-project";

/**
 * The new tab's composer, built from T3's own draft composer parts:
 *
 * - the card (`ComposerSurface`) with a plain text field and T3's footer: the model picker with
 *   its effort column and permissions footer (`ProviderModelPicker`, `ComposerEffortColumn`,
 *   `ComposerPickerFooter`, as `ComposerControlsBar` docks them) and the send button;
 * - T3's context strip under the card (`ComposerSurface.ContextStrip`, as `BranchToolbar` fills
 *   it on a new thread): the Project on the left (T3's draft Project menu: search, Project icons,
 *   Add project) and the permissions chip on the right (`ComposerContextPermissions`).
 *
 * Return in the field is the page's (address or search); Command-Return and the send button start
 * a chat with exactly what the pickers show. Without `data` (the computer did not answer) only the
 * field shows. `strip` replaces the Project control when the computer has no Project yet.
 */
export function NewTabComposer(props: {
  readonly field: RefObject<HTMLTextAreaElement | null>;
  readonly text: string;
  readonly busy: boolean;
  readonly data: ComposerData | null;
  readonly picks: Picks | null;
  readonly sendDisabledReason: string | null;
  readonly emptyProjects: ReactNode;
  readonly onTextChange: (text: string) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onPicksChange: (picks: Picks) => void;
  readonly onProjectChange: (projectId: string) => void;
  readonly onAddProject: () => void;
  readonly onStart: () => void;
}) {
  const { data, picks } = props;
  const ready = data !== null && picks !== null;

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    props.onStart();
  };

  return (
    <div data-backdrop="true" className="flex w-full flex-col">
      <form
        onSubmit={onSubmit}
        className="mx-auto w-full min-w-0 max-w-(--chat-content-max-width)"
        data-chat-composer-form="true"
      >
        <ComposerSurface.Shell contextRow={ready}>
          <ComposerSurface.Host>
            <ComposerSurface.Main>
              <div data-chat-composer-surface="true" className="rounded-2xl">
                <div data-chat-composer-body="true" className="relative px-4 pt-3.5 pb-2 sm:pt-4">
                  <textarea
                    ref={props.field}
                    // biome-ignore lint/a11y/noAutofocus: the field is the page.
                    autoFocus
                    aria-label="Go to an address, search, or start a chat"
                    aria-describedby="newtab-keys"
                    // T3's prompt type (ComposerPromptEditorTiptap: --font-composer, --font-size-prompt).
                    className="-m-1 block max-h-52 min-h-[calc(2lh+--spacing(2))] w-[calc(100%+--spacing(2))] resize-none overflow-y-auto bg-transparent p-1 font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) text-foreground leading-relaxed outline-none field-sizing-content placeholder:text-placeholder disabled:opacity-64"
                    data-testid="newtab-field"
                    disabled={props.busy}
                    onChange={(event) => props.onTextChange(event.target.value)}
                    onKeyDown={props.onKeyDown}
                    placeholder="Search, type an address, or ask an agent"
                    rows={1}
                    spellCheck={false}
                    value={props.text}
                  />
                </div>
                {ready ? (
                  <ComposerFooter
                    data={data}
                    picks={picks}
                    busy={props.busy}
                    hasText={props.text.trim() !== ""}
                    sendDisabledReason={props.sendDisabledReason}
                    onPicksChange={props.onPicksChange}
                  />
                ) : null}
              </div>
            </ComposerSurface.Main>
          </ComposerSurface.Host>
          {ready ? (
            <ComposerSurface.ContextStrip className="gap-1 text-xs font-normal text-foreground/70 dark:text-muted-foreground">
              {data.projects.length > 0 ? (
                <ProjectPicker
                  environmentId={data.environmentId}
                  projects={data.projects}
                  projectId={picks.projectId}
                  onProjectChange={props.onProjectChange}
                  onAddProject={props.onAddProject}
                />
              ) : (
                props.emptyProjects
              )}
              <ComposerContextPermissions
                environmentId={data.environmentId as EnvironmentId}
                runtimeMode={picks.runtimeMode}
                supportedRuntimeModes={entryOf(data, picks)?.snapshot.supportedRuntimeModes}
                instanceId={picks.instanceId as ProviderInstanceId}
                cwd={data.projects.find((project) => project.id === picks.projectId)?.workspaceRoot ?? null}
                onRuntimeModeChange={(runtimeMode: RuntimeMode) => props.onPicksChange({ ...picks, runtimeMode })}
              />
            </ComposerSurface.ContextStrip>
          ) : null}
        </ComposerSurface.Shell>
      </form>
    </div>
  );
}

const entryOf = (data: ComposerData, picks: Picks) =>
  data.entries.find((candidate) => candidate.instanceId === picks.instanceId);

/** A Project as T3's `ProjectFavicon` draws it (its own icon, else T3's monogram fallback). */
function faviconProject(environmentId: string, project: ComposerProject): ProjectFaviconProject {
  return {
    environmentId: environmentId as EnvironmentId,
    workspaceRoot: project.workspaceRoot,
    title: project.title,
    faviconPath: project.faviconPath,
    projectIcon: project.projectIcon as ProjectFaviconProject["projectIcon"],
  };
}

/**
 * The Project the chat starts in: T3's draft Project menu (DraftHeroHeadline's combobox: search,
 * each Project with its icon, then Add project), opened from a context strip control the way
 * T3's strip opens its run context menu.
 */
function ProjectPicker(props: {
  readonly environmentId: string;
  readonly projects: ReadonlyArray<ComposerProject>;
  readonly projectId: string;
  readonly onProjectChange: (projectId: string) => void;
  readonly onAddProject: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const filter = useComboboxFilter();
  const items: ReadonlyArray<PickerItem> = [
    ...props.projects.map((project) => ({ value: project.id, label: project.title })),
    { value: ADD_PROJECT_VALUE, label: "Add project" },
  ];
  const byId = new Map(props.projects.map((project) => [project.id, project] as const));
  const search = query.trim();
  const filtered =
    search === ""
      ? items
      : items.filter(
          (item) => item.value !== ADD_PROJECT_VALUE && filter.contains(item, search, (candidate) => candidate.label),
        );
  const selected = items.find((item) => item.value === props.projectId) ?? null;
  const selectedProject = byId.get(props.projectId);
  const title = selectedProject?.title ?? "Choose a project";
  return (
    <Combobox
      items={items}
      filteredItems={filtered}
      autoHighlight
      itemToStringLabel={(item: PickerItem) => item.label}
      isItemEqualToValue={(a: PickerItem, b: PickerItem) => a.value === b.value}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
      }}
      value={selected}
      onValueChange={(item: PickerItem | null) => {
        if (item === null) return;
        setOpen(false);
        if (item.value === ADD_PROJECT_VALUE) {
          props.onAddProject();
          return;
        }
        if (item.value !== props.projectId) props.onProjectChange(item.value);
      }}
    >
      <ComboboxTrigger
        render={<ComposerControl size="xs" aria-label={`Project: ${title}`} />}
        data-draft-project-trigger=""
        data-composer-context-control
        data-testid="newtab-project"
        className="min-w-0 max-w-[48%] flex-initial justify-start"
      >
        {selectedProject === undefined ? null : (
          <ProjectFavicon project={faviconProject(props.environmentId, selectedProject)} className="size-3 shrink-0" />
        )}
        <ComposerContextLabel>{title}</ComposerContextLabel>
      </ComboboxTrigger>
      <ComboboxPopup side="top" align="start" className="w-72 overflow-hidden">
        <ComboboxSearchInput
          aria-label="Search projects"
          placeholder="Search projects..."
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>No matching projects.</ComboboxEmpty>
        <ComboboxList>
          {(item: PickerItem) => {
            const project = byId.get(item.value);
            return (
              <ComboboxItem key={item.value} hideIndicator value={item}>
                {item.value === ADD_PROJECT_VALUE ? (
                  <FolderPlusIcon className="size-4 shrink-0" />
                ) : project ? (
                  <ProjectFavicon project={faviconProject(props.environmentId, project)} className="size-4 shrink-0" />
                ) : null}
                <Tooltip>
                  <TooltipTrigger render={<span className="min-w-0 flex-1 text-sm" />}>
                    <DraftProjectName value={item.label} />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{item.label}</TooltipPopup>
                </Tooltip>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

/** The model's options (effort, speed) as T3's effort column edits them; changes stay in `picks`. */
function traitsOf(
  entry: ProviderInstanceEntry | undefined,
  picks: Picks,
  onPicksChange: (picks: Picks) => void,
): TraitsSelectionInput | null {
  if (entry === undefined) return null;
  return {
    provider: entry.driverKind,
    instanceId: entry.instanceId,
    models: entry.models,
    model: picks.model,
    modelOptions: picks.options ?? null,
    promptUltrathink: "none",
    allowPromptInjectedEffort: false,
    onModelOptionsChange: (options: ReadonlyArray<ProviderOptionSelection> | undefined) =>
      onPicksChange({ ...picks, options: options ?? [] }),
  };
}

/** T3's composer footer on a new draft: the model picker (with effort and permissions), then send. */
function ComposerFooter(props: {
  readonly data: ComposerData;
  readonly picks: Picks;
  readonly busy: boolean;
  readonly hasText: boolean;
  readonly sendDisabledReason: string | null;
  readonly onPicksChange: (picks: Picks) => void;
}) {
  const { data, picks } = props;
  const entry = entryOf(data, picks);
  const modelOptionsByInstance = new Map(
    data.entries.map((candidate) => [
      candidate.instanceId,
      getAppModelOptionsForInstance(
        DEFAULT_UNIFIED_SETTINGS,
        candidate,
        candidate.instanceId === picks.instanceId ? picks.model : null,
      ),
    ]),
  );
  const { modes, mode } = resolveCompatibleRuntimeMode(picks.runtimeMode, entry?.snapshot.supportedRuntimeModes);
  const runtimeModeOptions = resolveRuntimeModeOptions(modes, undefined);
  const traits = traitsOf(entry, picks, props.onPicksChange);
  const effort = describeComposerEffort(traits, DEFAULT_UNIFIED_SETTINGS.effortDisplay, "sm");
  return (
    <div data-chat-composer-footer="true" className="flex min-w-0 flex-nowrap items-center gap-2 overflow-visible px-2 pb-2">
      <div className="flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2">
        <div
          data-chat-composer-footer-controls="true"
          className="relative flex min-w-0 flex-1 items-center justify-end gap-0.5"
        >
          <ProviderModelPicker
            environmentId={data.environmentId as EnvironmentId}
            activeInstanceId={picks.instanceId as ProviderInstanceId}
            model={picks.model}
            lockedProvider={null}
            instanceEntries={data.entries}
            modelOptionsByInstance={modelOptionsByInstance}
            isComposerOwned
            popupAlign="end"
            disabled={props.busy}
            // As ComposerControlsBar: the trigger stays filled while its popup is open.
            triggerClassName="group/model-trigger data-popup-open:bg-accent data-popup-open:text-foreground min-w-13"
            triggerSuffix={effort.suffix}
            triggerDetail={effort.detail}
            effortColumn={<ComposerEffortColumn traits={traits} />}
            footer={
              <ComposerPickerFooter
                traits={traits}
                runtimeMode={mode}
                runtimeModeOptions={runtimeModeOptions}
                onRuntimeModeChange={(runtimeMode: RuntimeMode) => props.onPicksChange({ ...picks, runtimeMode })}
              />
            }
            onInstanceModelChange={(instanceId, model) =>
              props.onPicksChange({ ...picks, instanceId, model, options: [], modelChosen: true })
            }
          />
        </div>
        <ComposerPrimaryActions
          compact={false}
          canOperateThread
          pendingAction={null}
          isRunning={false}
          canInterrupt={false}
          isSendBusy={props.busy}
          sendDisabledReason={props.sendDisabledReason}
          isEnvironmentUnavailable={false}
          isPreparingWorktree={false}
          hasSendableContent={props.hasText}
          onPreviousPendingQuestion={() => {}}
          onInterrupt={() => {}}
        />
      </div>
    </div>
  );
}

/** The chat the pickers describe, as `cupola.chat.start` carries it. */
export function choiceOf(data: ComposerData, picks: Picks): ChatChoice {
  const { mode } = resolveCompatibleRuntimeMode(picks.runtimeMode, entryOf(data, picks)?.snapshot.supportedRuntimeModes);
  return {
    projectId: picks.projectId,
    instanceId: picks.instanceId,
    model: picks.model,
    runtimeMode: mode,
    ...(picks.options === undefined || picks.options.length === 0 ? {} : { options: picks.options }),
  };
}

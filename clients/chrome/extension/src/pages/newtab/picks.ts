/**
 * What the new tab's pickers show: the Project, agent, model and access mode. The first pick on a
 * page is the one this browser last started a chat with, when the computer still offers it;
 * otherwise the last used Project, the agent it last used and that agent's last model there (the
 * computer's own defaults), and upstream's default access mode, as the app's draft starts.
 */
import type { ProviderOptionSelection, RuntimeMode, ServerProvider } from "@t3tools/contracts";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts";

import { runtimeModeOptions } from "~/components/chat/runtimeModeConfig";
import {
  deriveProviderInstanceEntries,
  getDefaultProviderInstanceModel,
  resolveSelectableProviderInstanceEntry,
} from "~/providerInstances";

import type { ComposerOptions, ComposerProject } from "../control.ts";
import type { ComposerData } from "./NewTabComposer.tsx";

export interface Picks {
  readonly projectId: string;
  readonly instanceId: string;
  readonly model: string;
  readonly runtimeMode: RuntimeMode;
  /** The person picked the model on this page; a new Project then keeps it. */
  readonly modelChosen: boolean;
  /** The model's options the effort column set (effort, speed); none means the model's defaults. */
  readonly options?: ReadonlyArray<ProviderOptionSelection>;
}

/** This browser's last started chat's choices. Only the new tab writes it. */
const LAST_KEY = "cupola.newtab.lastChoice";

type Saved = Pick<Picks, "projectId" | "instanceId" | "model" | "runtimeMode">;

export function composerData(options: Extract<ComposerOptions, { ok: true }>): ComposerData {
  const providers = options.providers as ReadonlyArray<ServerProvider>;
  return {
    environmentId: options.environmentId,
    providers,
    entries: deriveProviderInstanceEntries(providers),
    projects: options.projects,
  };
}

function readSaved(): Partial<Saved> {
  try {
    const value = JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}") as unknown;
    return typeof value === "object" && value !== null ? (value as Partial<Saved>) : {};
  } catch {
    return {};
  }
}

/** Remembers what a started chat used, for the next new tab. */
export function saveLastChoice(picks: Picks): void {
  const saved: Saved = {
    projectId: picks.projectId,
    instanceId: picks.instanceId,
    model: picks.model,
    runtimeMode: picks.runtimeMode,
  };
  localStorage.setItem(LAST_KEY, JSON.stringify(saved));
}

function offersModel(data: ComposerData, instanceId: string, model: string | undefined): model is string {
  const entry = data.entries.find((candidate) => candidate.instanceId === instanceId);
  return model !== undefined && entry !== undefined && entry.models.some((option) => option.slug === model);
}

/** The agent and model a Project starts with: the ones it last used, else the computer's first ready agent. */
function projectDefaults(data: ComposerData, project: ComposerProject | undefined) {
  const entry = resolveSelectableProviderInstanceEntry(
    data.entries,
    (project?.lastFamily ?? undefined) as Parameters<typeof resolveSelectableProviderInstanceEntry>[1],
  );
  if (entry === undefined) return undefined;
  const last = project?.lastModels[entry.instanceId];
  const model = offersModel(data, entry.instanceId, last)
    ? last
    : getDefaultProviderInstanceModel(data.providers, entry.instanceId);
  return model === undefined ? undefined : { instanceId: entry.instanceId as string, model };
}

/** The first picks on a page, or null when the computer offers no agent with a model. */
export function initialPicks(data: ComposerData): Picks | null {
  const saved = readSaved();
  const project =
    data.projects.find((candidate) => candidate.id === saved.projectId) ?? data.projects[0];
  const savedAgent =
    saved.instanceId !== undefined && offersModel(data, saved.instanceId, saved.model)
      ? { instanceId: saved.instanceId, model: saved.model }
      : undefined;
  const agent = savedAgent ?? projectDefaults(data, project);
  if (agent === undefined) return null;
  const runtimeMode =
    saved.runtimeMode !== undefined && runtimeModeOptions.includes(saved.runtimeMode)
      ? saved.runtimeMode
      : DEFAULT_RUNTIME_MODE;
  return { projectId: project?.id ?? "", ...agent, runtimeMode, modelChosen: false };
}

/** A new Project: its own last agent and model, unless the person already picked one here. */
export function withProject(data: ComposerData, picks: Picks, projectId: string): Picks {
  if (picks.modelChosen) return { ...picks, projectId };
  const agent = projectDefaults(
    data,
    data.projects.find((project) => project.id === projectId),
  );
  if (agent === undefined) return { ...picks, projectId };
  // Effort belongs to a model: another model starts from its own defaults.
  const sameModel = agent.instanceId === picks.instanceId && agent.model === picks.model;
  return { ...picks, projectId, ...agent, ...(sameModel ? {} : { options: [] }) };
}

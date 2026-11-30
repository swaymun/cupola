/**
 * Cupola's own pages over T3 on the paired computer: the new tab's agents and Projects, recent
 * chats for the new tab and the address bar, and starting a chat with its first message. Each is
 * T3's own call (`server.getConfig`, the first snapshot of `orchestration.subscribeShell`,
 * `orchestration.launchThread`), the ones T3's web app makes; the config and the shell come from
 * the worker's one kept view of them (shellCache.ts).
 */
import type { ChatChoice, ChatStartResult, ComposerOptions, ComposerProject, RecentChat } from "../control.ts";
import type { HostSnapshot } from "./shellCache.ts";
import { T3CallFailed } from "./t3Client.ts";

/** Where the config and the shell come from, and a socket for T3 calls (shellCache.ts `ShellCache`). */
export interface ShellSource {
  readonly read: () => Promise<HostSnapshot>;
  readonly request: <T = unknown>(tag: string, payload: unknown) => Promise<T>;
}

export const NO_PROJECT =
  "This computer has no Project yet. Add one in Cupola on your computer or phone, then try again.";
export const NO_AGENT = "This computer has no agent ready. Set one up in Cupola's settings, then try again.";

interface ModelSelectionShape {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

export interface ConfigShape {
  readonly environment: { readonly environmentId: string };
  readonly providers: ReadonlyArray<ProviderShape>;
  /** The folder of T3's "No project" Project, where chats without a Project live. */
  readonly scratchWorkspaceRoot?: string;
}

interface ProviderShape {
  readonly instanceId: string;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly isDefault?: boolean }>;
}

interface ProjectShape {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly faviconPath?: string | null;
  readonly projectIcon?: unknown;
  readonly defaultModelSelection: ModelSelectionShape | null;
  readonly archivedAt?: string | null;
}

interface ThreadShape {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null;
  readonly settledOverride?: "settled" | "active" | null;
  /** While in the future, T3's sidebar hides the thread (`snoozedUntil`). */
  readonly snoozedUntil?: string | null;
  /** T3's `OrchestrationV2AppThreadLineage`: where the thread sits in its tree. */
  readonly lineage?: {
    readonly parentThreadId: string | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
    readonly rootThreadId: string;
    readonly sideChat?: boolean;
  };
  /** Set when a linked environment delegated this thread as a task (T3's `delegatedFrom`). */
  readonly delegatedFrom?: { readonly threadId: string } | null;
  /** The approval or question the thread waits on (T3's `OrchestrationV2PendingRuntimeRequestSummary`). */
  readonly pendingRuntimeRequest?: { readonly id: string; readonly kind: string; readonly blocking?: boolean } | null;
}

export interface Shell {
  readonly projects: ReadonlyArray<ProjectShape>;
  readonly threads: ReadonlyArray<ThreadShape>;
  /** The last change the snapshot includes; items at or below it are old. */
  readonly snapshotSequence?: number;
}

const activeProjects = (shell: Shell) => shell.projects.filter((project) => (project.archivedAt ?? null) === null);

const isSnoozed = (thread: ThreadShape): boolean => {
  const wakeAt = thread.snoozedUntil == null ? Number.NaN : Date.parse(thread.snoozedUntil);
  return wakeAt > Date.now();
};

const folderKey = (path: string) => path.replace(/[\\/]+$/, "");

/**
 * The Projects a person picks from: not archived, and not T3's scratch Project (titled "No
 * project"), which T3's own pickers leave out too (DraftHeroHeadline: `isScratchProject`).
 */
const pickableProjects = (shell: Shell, config: ConfigShape) =>
  activeProjects(shell).filter(
    (project) =>
      config.scratchWorkspaceRoot === undefined || folderKey(project.workspaceRoot) !== folderKey(config.scratchWorkspaceRoot),
  );

function titleMatches(title: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = title.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/**
 * A thread another thread owns, which T3's sidebar shows only inside its parent: a subagent (a
 * provider's own or a `delegate_task` child), a side chat, or a task a linked environment delegated
 * (T3's `isListedThreadLineage` and `isDelegatedAppThread`). A fork is a chat of its own, as in T3.
 */
const isChildThread = (thread: ThreadShape): boolean =>
  thread.lineage?.relationshipToParent === "subagent" ||
  thread.lineage?.sideChat === true ||
  thread.delegatedFrom != null;

export interface TopLevelChat {
  readonly thread: ThreadShape;
  /** The latest change to the chat or to any child under it. */
  readonly updatedAt: string;
}

/**
 * The chats a person started, not archived, deleted, settled, or snoozed, the most recently active first,
 * whose title has every word of `query`. A child counts as activity of its nearest top-level
 * ancestor, as T3's sidebar shows an open child at that ancestor's row (`resolveSidebarRowThreadId`);
 * a child whose chain breaks (a missing, archived, deleted, or settled ancestor, a cycle, a parent
 * on another computer) is left out.
 */
export function topLevelChats(shell: Shell, query: string): ReadonlyArray<TopLevelChat> {
  const byId = new Map(shell.threads.map((thread) => [thread.id, thread]));
  const topLevelOf = (thread: ThreadShape): ThreadShape | undefined => {
    const visited = new Set<string>();
    let current: ThreadShape | undefined = thread;
    while (current !== undefined && isChildThread(current)) {
      const parentId = current.lineage?.parentThreadId ?? null;
      if (parentId === null || visited.has(current.id)) return undefined;
      visited.add(current.id);
      current = byId.get(parentId);
    }
    return current;
  };
  const latest = new Map<string, string>();
  for (const thread of shell.threads) {
    if (thread.archivedAt !== null || thread.deletedAt != null) continue;
    const top = topLevelOf(thread);
    if (top === undefined || top.archivedAt !== null || top.deletedAt != null || top.settledOverride === "settled" || isSnoozed(top)) {
      continue;
    }
    const seen = latest.get(top.id);
    if (seen === undefined || thread.updatedAt > seen) latest.set(top.id, thread.updatedAt);
  }
  return [...latest]
    .map(([id, updatedAt]) => ({ thread: byId.get(id)!, updatedAt }))
    .filter((chat) => titleMatches(chat.thread.title, query))
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/**
 * A short fingerprint of what `recentChats` lists from `shell` (ids, titles, Projects and activity,
 * in order): equal shells give equal keys, so a page asks again only when its list would change.
 */
export function recentChatsKey(shell: Shell): string {
  const projects = new Map(shell.projects.map((project) => [project.id, project.title]));
  let hash = 0x811c9dc5;
  for (const { thread, updatedAt } of topLevelChats(shell, "")) {
    const line = `${thread.id}\u0000${thread.title}\u0000${projects.get(thread.projectId) ?? ""}\u0000${updatedAt}\n`;
    for (let index = 0; index < line.length; index += 1) hash = Math.imul(hash ^ line.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** The new tab's and the address bar's recent chats (`topLevelChats`). A chat's address names T3's environment (`server.getConfig`), as the app's own routes do. */
export async function recentChats(
  source: ShellSource,
  computerName: string,
  query: string,
  limit: number,
): Promise<ReadonlyArray<RecentChat>> {
  const { config, shell } = await source.read();
  const projects = new Map(shell.projects.map((project) => [project.id, project.title]));
  return topLevelChats(shell, query)
    .slice(0, Math.max(0, Math.floor(limit)))
    .map(({ thread, updatedAt }) => ({
      id: thread.id,
      environmentId: config.environment.environmentId,
      title: thread.title,
      project: projects.get(thread.projectId) ?? "",
      computer: computerName,
      updatedAt,
    }));
}

/** The computer's agents with their models (as the app's model picker gets them) and its Projects. */
export async function composerOptions(source: ShellSource): Promise<ComposerOptions> {
  const { config, shell } = await source.read();
  return {
    ok: true,
    environmentId: config.environment.environmentId,
    providers: config.providers,
    projects: pickableProjects(shell, config).map(
      (project): ComposerProject => ({
        id: project.id,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        faviconPath: project.faviconPath ?? null,
        projectIcon: project.projectIcon ?? null,
        lastFamily: project.defaultModelSelection?.instanceId ?? null,
        lastModels:
          project.defaultModelSelection === null
            ? {}
            : { [project.defaultModelSelection.instanceId]: project.defaultModelSelection.model },
      }),
    ),
  };
}

/** A Project's own default agent and model, else the first ready agent's default model. */
function defaultSelection(
  providers: ReadonlyArray<ProviderShape>,
  project: ProjectShape | undefined,
): ModelSelectionShape | undefined {
  if (project?.defaultModelSelection) return project.defaultModelSelection;
  const ready = providers.find(
    (provider) => provider.enabled && provider.installed && provider.status === "ready" && provider.models.length > 0,
  );
  if (ready === undefined) return undefined;
  const model = ready.models.find((option) => option.isDefault) ?? ready.models[0]!;
  return { instanceId: ready.instanceId, model: model.slug };
}

const titleOf = (prompt: string) => {
  const line = prompt.trim().split("\n")[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/**
 * Starts a chat with its first message, as the app's own draft does (`orchestration.launchThread`).
 * With a choice the chat gets exactly that Project, agent, model and access mode; without one, the
 * most recently changed Project and its defaults.
 */
export async function startChat(
  source: ShellSource,
  prompt: string,
  choice: ChatChoice | undefined,
): Promise<ChatStartResult> {
  const { config, shell } = await source.read();
  const environmentId = config.environment.environmentId;
  let projectId = choice?.projectId;
  let selection: ModelSelectionShape | undefined =
    choice === undefined
      ? undefined
      : {
          instanceId: choice.instanceId,
          model: choice.model,
          ...(choice.options === undefined || choice.options.length === 0 ? {} : { options: choice.options }),
        };
  if (projectId === undefined || selection === undefined) {
    const lastUsed = (id: string) =>
      shell.threads.filter((thread) => thread.projectId === id).reduce((max, thread) => (thread.updatedAt > max ? thread.updatedAt : max), "");
    const project =
      activeProjects(shell).find((candidate) => candidate.id === projectId) ??
      activeProjects(shell).toSorted((left, right) => lastUsed(right.id).localeCompare(lastUsed(left.id)))[0];
    if (project === undefined) return { ok: false, reason: NO_PROJECT };
    projectId = project.id;
    selection ??= defaultSelection(config.providers, project);
    if (selection === undefined) return { ok: false, reason: NO_AGENT };
  }
  try {
    const launched = await source.request<{ readonly threadId: string }>("orchestration.launchThread", {
      commandId: crypto.randomUUID(),
      projectId,
      title: titleOf(prompt) || "New chat",
      generateTitle: true,
      modelSelection: selection,
      runtimeMode: choice?.runtimeMode ?? "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { messageId: crypto.randomUUID(), text: prompt, attachments: [] },
    });
    return { ok: true, chatId: launched.threadId, environmentId };
  } catch (error) {
    if (error instanceof T3CallFailed) return { ok: false, reason: error.message };
    throw error;
  }
}

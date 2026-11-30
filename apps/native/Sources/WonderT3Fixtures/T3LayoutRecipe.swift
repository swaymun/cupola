// Diagnostics and tests only, like ScriptedPipeRecipes.swift: the app compiles
// this file itself under WONDER_DIAGNOSTICS, so Release has none of it.
#if SWIFT_PACKAGE || WONDER_DIAGNOSTICS
import Foundation
import WonderPairing

/// The chat-layout fixture's content (one pinned Project thread, twelve
/// finished turns of a question, a `fixture check` command and a reply) as T3
/// records, for `-diagnostics-t3-projected`: the app shows it through
/// `T3Projection`, so a capture beside main's own fixture shows whether the
/// projection changes anything a person sees. The IDs are the fixture's, so
/// accessibility identifiers match too; timestamps are the same instants.
public enum T3LayoutRecipe {
    public static func project(id: String, title: String) -> T3ProjectShell {
        // No folder, as the fixture's Project has none.
        T3ProjectShell(createdAt: time(0), id: id, scripts: [], title: title, updatedAt: time(0), workspaceRoot: "")
    }

    /// The pinned thread as the shell lists it, read up to its last reply
    /// unless `unread` (last visited before it).
    public static func thread(id: String, projectId: String, title: String, provider: String,
                              turns: Int, reply: String, unread: Bool = false) -> T3ThreadShell {
        let last = time(turns * 1000 + 900)
        return T3ThreadShell(
            createdAt: time(1000), createdBy: .user, creationSource: .mobile, hasActionableProposedPlan: false, id: id,
            interactionMode: .default, itemCount: turns * 3, lastVisitedAt: unread ? time(1000) : last,
            latestRunCompletedAt: last, latestRunId: "layout-turn-\(turns)",
            latestVisibleMessage: T3LatestVisibleMessageSummary(id: "layout-reply-\(turns)", role: .assistant,
                                                                text: "Reply \(turns). " + reply, updatedAt: last),
            lineage: T3AppThreadLineage(rootThreadId: id), modelSelection: model(provider), pinnedAt: time(1000),
            projectId: projectId, providerInstanceId: provider, runtimeMode: .approvalRequired, status: .completed,
            title: title, updatedAt: last, visibleItemCount: turns * 3)
    }

    /// `agents` (child thread, title) finish during the last turn, as the
    /// fixture's project-subagents variant has two.
    public static func projection(thread shell: T3ThreadShell, provider: String, turns: Int,
                                  question: String, reply: String, agents: [(thread: String, title: String)] = []) -> T3ThreadProjection {
        let id = shell.id
        var runs: [T3Run] = [], messages: [T3ConversationMessage] = [], items: [T3TurnItem] = []
        for index in 1...turns {
            let run = "layout-turn-\(index)", message = "layout-question-\(index)"
            let start = time(index * 1000), done = time(index * 1000 + 900)
            // The fixture's turns carry no times of their own, so they read "Worked".
            runs.append(T3Run(id: run, modelSelection: model(provider), ordinal: index,
                              providerInstanceId: provider, requestedAt: start, startedAt: start, status: .completed,
                              threadId: id, userMessageId: message))
            let text = "Question \(index): " + question
            messages.append(T3ConversationMessage(attachments: [], createdAt: start, createdBy: .user, creationSource: .mobile,
                                                  id: message, role: .user, runId: run, streaming: false, text: text,
                                                  threadId: id, updatedAt: start))
            items.append(.userMessage(T3TurnItemUserMessage(
                attachments: [], completedAt: start, createdBy: .user, creationSource: .mobile, id: "item-" + message,
                inputIntent: .turnStart, messageId: message, ordinal: index * 10, runId: run, startedAt: start,
                status: .completed, text: text, threadId: id, type: "user_message", updatedAt: start)))
            // The fixture's command has no recorded duration, so no completion time either.
            items.append(.commandExecution(T3TurnItemCommandExecution(
                exitCode: 0, id: "layout-work-\(index)", input: "fixture check", ordinal: index * 10 + 1, runId: run,
                startedAt: time(index * 1000 + 100), status: .completed, threadId: id, type: "command_execution",
                updatedAt: time(index * 1000 + 100))))
            if index == turns {
                for (offset, agent) in agents.enumerated() {
                    items.append(.subagent(T3TurnItemSubagent(
                        childThreadId: agent.thread, completedAt: time(index * 1000 + 500), driver: provider,
                        id: "layout-agent-\(offset)", ordinal: index * 10 + 1, origin: .providerNative, prompt: agent.title,
                        providerInstanceId: provider, runId: run, startedAt: time(index * 1000 + 500), status: .completed,
                        subagentId: agent.thread, threadId: id, title: agent.title, type: "subagent",
                        updatedAt: time(index * 1000 + 500))))
                }
            }
            items.append(.assistantMessage(T3TurnItemAssistantMessage(
                completedAt: done, id: "layout-reply-\(index)", messageId: "layout-reply-\(index)", ordinal: index * 10 + 2,
                runId: run, startedAt: done, status: .completed, streaming: false, text: "Reply \(index). " + reply,
                threadId: id, type: "assistant_message", updatedAt: done)))
        }
        let app = T3AppThread(createdAt: shell.createdAt, createdBy: .user, creationSource: .mobile, id: id,
                              interactionMode: .default, lastVisitedAt: shell.lastVisitedAt, lineage: shell.lineage,
                              modelSelection: shell.modelSelection, pinnedAt: shell.pinnedAt, projectId: shell.projectId,
                              providerInstanceId: provider, runtimeMode: .approvalRequired, title: shell.title,
                              updatedAt: shell.updatedAt)
        return T3ThreadProjection(attempts: [], checkpointScopes: [], checkpoints: [], contextHandoffs: [], contextTransfers: [],
                                  messages: messages, nodes: [], plans: [], providerSessions: [], providerThreads: [],
                                  providerTurns: [], runs: runs, runtimeRequests: [], subagents: [], thread: app,
                                  turnItems: items, updatedAt: shell.updatedAt, visibleTurnItems: [])
    }

    /// The fixture's numeric timestamps as the ISO instants T3 sends. The
    /// fixture writes "12900"; its rows show that as 12,900 seconds after the
    /// epoch, so the recipe uses the instant a person sees.
    static func time(_ value: Int) -> String {
        Date(timeIntervalSince1970: Double(value))
            .formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }

    static func model(_ provider: String) -> T3ModelSelection {
        T3ModelSelection(instanceId: .string(provider), model: .string("fixture-model"))
    }
}
#endif

import CryptoKit
import Foundation

/// What the phone sends T3: the commands behind Send and Stop
/// (`orchestration.dispatchCommand`), built as T3's own clients build them
/// (`packages/client-runtime/src/operations/commands.ts` at t3code@24e77473).
///
/// A message's `commandId` and `messageId` come from the phone's client
/// message ID. The Outbox retries under that ID, so a resend after a dropped
/// connection is the same command and T3 answers with the first receipt
/// (docs/protocol/RPC.md, "T3 socket": recovery).
public enum T3Outgoing {
    public static func commandId(clientMessageId: String) -> String { "cupola:" + clientMessageId }
    public static func messageId(clientMessageId: String) -> String { "message:cupola:" + clientMessageId }

    /// `message.dispatch` for the composer's pending send. `queue` holds it
    /// behind the reply in progress; a steer (`expectedTurnId`) and Send now
    /// (`takeOver`) reach the active run as T3's `steer` and `restart`.
    /// `attachments` are the images T3 persisted for it (`T3Composer`).
    public static func message(threadId: String, request: SendRequest, queue: Bool,
                               attachments: [T3ChatAttachment] = []) -> T3Command {
        let intent: T3CommandMessageDispatchDeliveryIntent? =
            queue ? nil : request.takeOver == true ? .restart : request.expectedTurnId != nil ? .steer : .auto
        let mode: T3CommandMessageDispatchDispatchMode = queue
            ? .queueAfterActive(.init(type: "queue_after_active"))
            : .startImmediately(.init(type: "start_immediately"))
        return .messageDispatch(T3CommandMessageDispatch(
            attachments: attachments, commandId: commandId(clientMessageId: request.clientMessageId), createdBy: .user,
            creationSource: .mobile, deliveryIntent: intent, dispatchMode: mode,
            messageId: messageId(clientMessageId: request.clientMessageId), text: request.body, threadId: threadId,
            type: "message.dispatch"))
    }

    /// The T3 thread a New chat request creates. Named from the request, so a
    /// retry after a lost answer (an outbox drain) creates the same chat.
    public static func newThreadId(requestID: String) -> String { "thread:cupola:" + requestID.lowercased() }

    /// `thread.create` for New chat, built as T3's `createThread` builds it.
    /// The first message follows as the chat's own `message.dispatch`. T3
    /// takes the permission mode from whoever creates the chat, so the caller
    /// passes the draft's choice or the computer's default for new chats. The
    /// title is the message's first line until T3 names the chat. `options`
    /// are the model's chosen effort and speed (`T3ProviderSettingsModel.options`).
    public static func createThread(threadId: String, projectId: String, body: String, instanceId: String, model: String,
                                    options: [T3JSON] = [], runtimeMode: T3RuntimeMode, plan: Bool, requestID: String) -> T3Command {
        let line = body.split(whereSeparator: \.isNewline).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
        let title = line.isEmpty ? "New chat" : line.count > 60 ? String(line.prefix(59)) + "…" : line
        return .threadCreate(T3CommandThreadCreate(
            commandId: "cupola:create:" + requestID.lowercased(), createdBy: .user, creationSource: .mobile,
            interactionMode: plan ? .plan : .default,
            modelSelection: T3ModelSelection(instanceId: .string(instanceId), model: .string(model),
                                             options: options.isEmpty ? nil : .array(options)),
            projectId: projectId, runtimeMode: runtimeMode, threadId: threadId,
            title: title, type: "thread.create"))
    }

    /// The receipt the composer keeps for a dispatched message: T3's message
    /// has `messageId`, so the pending bubble clears when it arrives.
    public static func receipt(_ request: SendRequest, threadId: String, queued: Bool) -> SendReceipt {
        SendReceipt(clientMessageId: request.clientMessageId,
                    wonderMessageId: messageId(clientMessageId: request.clientMessageId),
                    bodySha256: SHA256.hash(data: Data(request.body.utf8)).map { String(format: "%02x", $0) }.joined(),
                    conversationId: threadId, deliveryState: queued ? "queued" : "accepted_by_wonder", queued: queued)
    }

    /// `run.interrupt` (Stop). T3's clients hold the queue so waiting messages
    /// do not start by themselves after a stop.
    public static func interrupt(threadId: String, runId: String, commandId: String) -> T3Command {
        .runInterrupt(T3CommandRunInterrupt(commandId: commandId, holdQueue: true, runId: runId, threadId: threadId,
                                            type: "run.interrupt"))
    }

    /// The run Stop interrupts: the newest one still going. A queued run
    /// waits behind it and is not stopped (Stop holds the queue instead).
    public static func activeRun(_ projection: T3ThreadProjection) -> String? {
        T3Queue.activeRun(projection)?.id
    }
}

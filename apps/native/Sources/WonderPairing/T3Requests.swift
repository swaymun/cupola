import Foundation

/// A T3 thread's pending approvals and questions as the phone's
/// `AttentionRequest`s, so the request card, the attention pill and
/// notifications show them as they show every other agent's; and the answer
/// T3 takes for one (`runtime-request.respond`, which the sealed `t3.socket`
/// signs: docs/protocol/RPC.md, "T3 socket", "Approval signature").
///
/// A request is pending while T3's `runtimeRequests` says so. Its details are
/// on the thread's `approval_request` or `user_input_request` turn item with
/// the same `requestId`. A request T3 can no longer answer
/// (`not_resumable`) is left out: nothing the phone sends would reach the agent.
public enum T3Requests {
    /// The thread's requests waiting for the owner, oldest first.
    public static func attention(_ projection: T3ThreadProjection) -> [AttentionRequest] {
        let pending = projection.runtimeRequests.filter {
            guard $0.status == .pending else { return false }
            if case .notResumable = $0.responseCapability { return false }
            return true
        }.sorted { $0.createdAt < $1.createdAt }
        var approvals: [String: T3TurnItemApprovalRequest] = [:], questions: [String: T3TurnItemUserInputRequest] = [:]
        var secrets: [T3TurnItemSecretRequest] = []
        for item in projection.turnItems {
            switch item {
            case .approvalRequest(let value): approvals[value.requestId] = value
            case .userInputRequest(let value): questions[value.requestId] = value
            case .secretRequest(let value) where value.secretStatus == .pending: secrets.append(value)
            default: break
            }
        }
        let thread = projection.thread.id
        return pending.compactMap { request in
            if let item = approvals[request.id] { return approval(item, thread: thread) }
            if let item = questions[request.id] { return question(item, thread: thread) }
            return nil
        } + secrets.sorted { $0.ordinal < $1.ordinal }.compactMap { secret($0, thread: thread) }
    }

    /// `secrets.answerRequest` for a secret card (`SecretRequestAnswerInput`):
    /// the typed value to save, or nil to decline. T3 keeps the value under a
    /// one-use reference for the agent that asked; the thread only learns the
    /// status. The value is in this payload and nowhere else.
    public struct SecretAnswer: Encodable, Sendable {
        public static let tag = "secrets.answerRequest"
        struct Answer: Encodable, Sendable { let type: String; let secret: String? }
        let threadId: String
        let turnItemId: String
        let answer: Answer
    }

    public static func secretAnswer(_ request: AttentionRequest, value: String?) -> SecretAnswer? {
        guard request.isSecretRequest, let t3 = request.t3 else { return nil }
        return SecretAnswer(threadId: t3.threadId, turnItemId: t3.requestId,
                            answer: value.map { .init(type: "save", secret: $0) } ?? .init(type: "decline", secret: nil))
    }

    /// `runtime-request.respond` for an approval (`decision`) or a question
    /// (`answers`). `commandId` comes from the saved reply, so a resend after a
    /// dropped connection is the same command.
    public static func respond(_ request: AttentionRequest, decision: String?, answers: [String: T3JSON]?,
                               commandId: String) -> T3Command? {
        guard let t3 = request.t3 else { return nil }
        return .runtimeRequestRespond(T3CommandRuntimeRequestRespond(
            answers: answers, commandId: commandId, decision: decision.map(T3ProviderApprovalDecision.init(rawValue:)),
            requestId: t3.requestId, threadId: t3.threadId, type: "runtime-request.respond"))
    }

    /// The answers T3 takes for a question's drafts, as T3's own client builds
    /// them (`packages/client-runtime/src/state/pendingUserInput.ts`): an
    /// offered label becomes its value, other text is the custom answer, and
    /// a multiple-choice question answers with a list. Nil when a question is
    /// left unanswered.
    public static func answers(_ request: AttentionRequest, drafts: [String: String]) -> [String: T3JSON]? {
        guard let questions = request.t3?.questions, let shown = request.params.questions else { return nil }
        var result: [String: T3JSON] = [:]
        for question in questions {
            let draft = drafts[question.id] ?? ""
            if question.multiSelect {
                let picked = shown.first { $0.id == question.id }?.answers(from: draft) ?? []
                guard !picked.isEmpty else { return nil }
                result[question.id] = .array(picked.map { .string(question.values[$0] ?? $0) })
            } else {
                let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { return nil }
                result[question.id] = .string(question.values[text] ?? text)
            }
        }
        return result
    }

    // MARK: Mapping

    static func approval(_ item: T3TurnItemApprovalRequest, thread: String) -> AttentionRequest? {
        let kind = item.requestKind
        let title: String = item.title.flatMap { $0.isEmpty ? nil : $0 } ?? {
            switch kind {
            case .command: "Run command"
            case .fileChange: "Change files"
            case .fileRead: "Read files"
            case .permission: "Grant access"
            case .mcpElicitation: item.appName.map { "Use " + $0 } ?? "Permission requested"
            case .unknown: "Permission requested"
            }
        }()
        var params: [String: Any] = ["threadId": thread]
        if let run = item.runId { params["turnId"] = run }
        if let reason = item.reason, !reason.isEmpty { params["reason"] = reason }
        if let prompt = item.prompt, !prompt.isEmpty {
            // The card shows `command` as the request's input for every kind
            // (`PreparedPermissionDetails` has no place for a message).
            params["command"] = prompt
            if kind == .command { params["kind"] = "command" }
        }
        // An approval that names no options gets T3's own four
        // (`ComposerPendingApprovalActions.tsx` DEFAULT_APPROVAL_OPTIONS), in
        // the phone's words. Allow comes first, as on every other agent's card.
        let options = (item.options ?? [
            T3ProviderApprovalOption(decision: .accept, label: "Allow once"),
            T3ProviderApprovalOption(decision: .acceptForSession, label: "Allow for this session"),
            T3ProviderApprovalOption(decision: .decline, label: "Decline"),
            T3ProviderApprovalOption(decision: .cancel, label: "Decline and stop reply"),
        ]).enumerated().sorted { (rank($0.element.decision), $0.offset) < (rank($1.element.decision), $1.offset) }.map(\.element)
        let reference = T3RequestReference(
            threadId: thread, requestId: item.requestId, title: title,
            options: options.map { .init(decision: $0.decision.rawValue, label: $0.label, warning: $0.warning) }, questions: nil)
        return make(id: item.requestId, method: kind == .fileChange ? "item/fileChange/requestApproval" : "item/commandExecution/requestApproval",
                    params: params, thread: thread, reference: reference)
    }

    static func question(_ item: T3TurnItemUserInputRequest, thread: String) -> AttentionRequest? {
        guard !item.questions.isEmpty else { return nil }
        var params: [String: Any] = ["threadId": thread]
        if let run = item.runId { params["turnId"] = run }
        params["questions"] = item.questions.map { question -> [String: Any] in
            [
                "id": question.id, "header": question.header, "question": question.question,
                "multiSelect": question.multiSelect == true, "isOther": question.allowCustomAnswer != false, "isSecret": false,
                "options": question.options.map { ["label": $0.label, "description": $0.description] },
            ]
        }
        let reference = T3RequestReference(
            threadId: thread, requestId: item.requestId, title: item.title, options: nil,
            questions: item.questions.map { question in
                .init(id: question.id, multiSelect: question.multiSelect == true,
                      values: Dictionary(question.options.map { ($0.label, $0.value ?? $0.label) }, uniquingKeysWith: { first, _ in first }))
            })
        return make(id: item.requestId, method: "item/tool/requestUserInput", params: params, thread: thread, reference: reference)
    }

    public enum SecretFailure: Equatable, Sendable {
        /// T3 no longer waits for this card: it closes, with why.
        case closed(String)
        /// The card still waits; the owner can type the value again.
        case retry(String)
    }

    /// T3's `SecretRequestError` (`packages/contracts/src/secretRequest.ts`) in the phone's words.
    public static func secretFailure(_ failure: T3Failure) -> SecretFailure {
        struct Reason: Decodable { let reason: String? }
        switch (try? failure.decode(Reason.self))?.reason {
        case "already_answered": return .closed("This secret request was already answered.")
        case "not_found": return .closed("This secret request no longer exists.")
        case "agent_stopped": return .closed("The agent that asked has stopped, so this secret can’t be used.")
        case "store_failed", "record_failed": return .retry("Your computer couldn’t store the secret. Enter it again to retry.")
        default: return .retry(failure.message.flatMap { $0.isEmpty ? nil : $0 } ?? "This could not be saved. Enter it again to retry.")
        }
    }

    /// An agent's `request_secret` card while T3 waits for it (`secretStatus`
    /// pending), as the phone's secret card. The turn item's ID is what T3's
    /// answer names, so it is the request's ID too. T3 sets no expiry on the
    /// card: it closes with the run, which the stream then says.
    static func secret(_ item: T3TurnItemSecretRequest, thread: String) -> AttentionRequest? {
        let label = item.label.trimmingCharacters(in: .whitespacesAndNewlines)
        var params: [String: Any] = ["threadId": thread, "secretRequest": [
            "label": label.isEmpty ? "Secret" : label, "purpose": item.reason, "destination": item.delivery ?? "",
        ] as [String: Any]]
        if let run = item.runId { params["turnId"] = run }
        let reference = T3RequestReference(threadId: thread, requestId: item.id, title: item.title, options: nil, questions: nil)
        return make(id: item.id, method: "wonder/requestSecret", params: params, thread: thread, reference: reference)
    }

    private static func rank(_ decision: T3ProviderApprovalDecision) -> Int {
        switch decision {
        case .accept: 0
        case .acceptForSession: 1
        case .acceptAlways: 2
        case .decline: 3
        case .cancel: 4
        case .unknown: 5
        }
    }

    /// T3's requests carry no host nonce: the request ID stands in, so a
    /// saved reply and a notification are bound to that one request.
    private static func make(id: String, method: String, params: [String: Any], thread: String,
                             reference: T3RequestReference) -> AttentionRequest? {
        let object: [String: Any] = ["approvalId": id, "method": method, "params": params, "actionNonce": id,
                                     "conversationId": thread]
        guard var json = try? JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: object)) as? [String: Any],
              let encoded = try? JSONSerialization.jsonObject(with: JSONEncoder().encode(reference)) else { return nil }
        json["t3"] = encoded
        guard let data = try? JSONSerialization.data(withJSONObject: json) else { return nil }
        return try? JSONDecoder().decode(AttentionRequest.self, from: data)
    }
}

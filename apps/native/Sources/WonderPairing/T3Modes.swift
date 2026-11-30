import Foundation

/// A T3 thread's permission mode (`runtimeMode`) and whether it plans first
/// (`interactionMode`), as the chat list says them, with the words the phone
/// shows. Each thread owns its modes; the phone changes them with T3's
/// `thread.runtime-mode.set` and `thread.interaction-mode.set`.
public struct T3ThreadModes: Codable, Hashable, Sendable {
    public var runtimeMode: T3RuntimeMode
    public var interactionMode: T3ProviderInteractionMode

    public init(runtimeMode: T3RuntimeMode, interactionMode: T3ProviderInteractionMode) {
        self.runtimeMode = runtimeMode
        self.interactionMode = interactionMode
    }

    /// The permission modes a chat offers, safest first.
    public static let runtimeChoices: [T3RuntimeMode] = [.approvalRequired, .autoAcceptEdits, .auto, .fullAccess]

    public var plan: Bool { interactionMode == .plan }
    /// Edits and commands run without asking.
    public var isElevated: Bool { runtimeMode == .fullAccess }

    public static func title(_ mode: T3RuntimeMode) -> String {
        switch mode {
        case .approvalRequired: "Ask first"
        case .autoAcceptEdits: "Accept edits"
        case .auto: "Auto"
        case .fullAccess: "Full access"
        case .unknown: "Mode unavailable"
        }
    }

    public static func detail(_ mode: T3RuntimeMode) -> String {
        switch mode {
        case .approvalRequired: "Asks before it edits files or runs commands."
        case .autoAcceptEdits: "Edits files without asking. Asks before running commands."
        case .auto: "Decides which actions are safe and asks you about the rest."
        case .fullAccess: "Edits files and runs commands without asking."
        case .unknown: "Cupola couldn’t read this chat’s permission mode. Choose one to set it."
        }
    }

    public static let planTitle = "Plan first"
    public static let planDetail = "Writes a plan for you to approve before it changes anything."

    public var title: String { Self.title(runtimeMode) }
    /// One line for the chat's details: the mode, and plan mode when it is on.
    public var detail: String { plan ? "Plans first. " + Self.detail(runtimeMode) : Self.detail(runtimeMode) }
}

extension T3Outgoing {
    /// `thread.runtime-mode.set`: the chat's permission mode from now on.
    public static func runtimeMode(threadId: String, mode: T3RuntimeMode, commandId: String) -> T3Command {
        .threadRuntimeModeSet(T3CommandThreadRuntimeModeSet(commandId: commandId, runtimeMode: mode, threadId: threadId,
                                                            type: "thread.runtime-mode.set"))
    }

    /// `thread.interaction-mode.set`: `plan` turns plan mode on, `default` off.
    public static func interactionMode(threadId: String, mode: T3ProviderInteractionMode, commandId: String) -> T3Command {
        .threadInteractionModeSet(T3CommandThreadInteractionModeSet(commandId: commandId, interactionMode: mode,
                                                                    threadId: threadId, type: "thread.interaction-mode.set"))
    }

    /// The commands that move a thread from `current` to `desired`, permission
    /// mode first. Empty when nothing changes.
    public static func modes(threadId: String, from current: T3ThreadModes?, to desired: T3ThreadModes,
                             commandId: () -> String) -> [T3Command] {
        var commands: [T3Command] = []
        if current?.runtimeMode != desired.runtimeMode {
            commands.append(runtimeMode(threadId: threadId, mode: desired.runtimeMode, commandId: commandId()))
        }
        if current?.interactionMode != desired.interactionMode {
            commands.append(interactionMode(threadId: threadId, mode: desired.interactionMode, commandId: commandId()))
        }
        return commands
    }
}

import XCTest
@testable import WonderPairing

final class ShareDestinationsTests: XCTestCase {
    private let folder = ProjectFolder(id: "f1", path: "/w", name: "w", isPrimary: true, isAvailable: true)
    private lazy var wonder = ProjectSummary(id: "p1", name: "Wonder", rootsRevision: 7, folders: [folder])
    private lazy var site = ProjectSummary(id: "p2", name: "Website", folders: [])
    private lazy var hidden = ProjectSummary(id: "p3", name: "Hidden", isIncluded: false, folders: [])

    private func thread(_ reference: String, _ title: String, _ family: AgentFamily, at: Int, conversation: String? = "c-\(UUID())") -> ProjectThreadSummary {
        ProjectThreadSummary(reference: reference, conversationId: conversation, title: title, family: family, updatedAt: at)
    }

    private var catalog: [ShareTarget] {
        ShareCatalog.threads(projects: [wonder, site, hidden],
            pinned: [PinnedProjectThread(projectId: "p1", thread: thread("claude:notes", "Release notes", .claude, at: 50))],
            pages: ["p1": [thread("codex:a", "Share sheet", .codex, at: 100), thread("claude:notes", "Release notes v2", .claude, at: 60),
                           thread("codex:b", "Pairing", .codex, at: 10)],
                    "p2": [thread("claude:c", "Landing copy", .claude, at: 90), thread("codex:d", "Café images", .codex, at: 5)],
                    "p3": [thread("codex:x", "Excluded", .codex, at: 999)]])
    }

    func testBodyPutsTheNoteAboveSharedItems() {
        XCTAssertEqual(ShareComposition.body(note: "  Look at this \n", shared: ["https://a.example", " ", "quote"]),
                       "Look at this\n\nhttps://a.example\n\nquote")
        XCTAssertEqual(ShareComposition.body(note: "", shared: []), "")
    }

    func testNewThreadRequestMatchesNewChat() throws {
        let json = #"[{"id":"m-fast","displayName":"Fast","hidden":false,"agentFamily":"claude","reasoningEfforts":[{"id":"low","label":"Low"}]},{"id":"m-best","displayName":"Best","hidden":false,"agentFamily":"claude","isDefault":true,"reasoningEfforts":[{"id":"medium","label":"Medium"},{"id":"high","label":"High"}],"defaultReasoningEffort":"medium"},{"id":"m-codex","displayName":"Codex","hidden":false,"agentFamily":"codex","reasoningEfforts":[]},{"id":"m-hidden","displayName":"Old","hidden":true,"agentFamily":"claude","reasoningEfforts":[]}]"#
        let models = try JSONDecoder().decode([AgentOptions.Model].self, from: Data(json.utf8))
        let claude = ShareComposition.models(models, family: .claude)
        XCTAssertEqual(claude.map(\.id), ["m-best", "m-fast"], "the host's default leads; hidden and other providers are left out")
        // On a T3 computer the share starts its chat with T3's `thread.create`, as New chat does.
        let provider = T3ProviderCatalog([T3ServerProvider(auth: .init(status: .authenticated), checkedAt: "", driver: "claudeAgent",
                                                           enabled: true, installed: true, instanceId: "claudeAgent",
                                                           models: [T3ServerProviderModel(isCustom: false, name: "Haiku", slug: "claude-haiku-5-5")],
                                                           status: .ready)], computer: "Studio").providers[0]
        let haiku = try XCTUnwrap(provider.models.first)
        let command = ShareComposition.createThread(project: wonder, provider: provider, model: haiku, runtimeMode: .approvalRequired,
                                                    requestID: "R-1", body: "Look at this\n\nhttps://a.example")
        guard case .threadCreate(let create) = command else { return XCTFail("expected thread.create, got \(command)") }
        XCTAssertEqual(create.threadId, "thread:cupola:r-1", "named from the share, so a retry creates the same chat")
        XCTAssertEqual(create.commandId, "cupola:create:r-1")
        XCTAssertEqual(create.projectId, "p1")
        XCTAssertEqual(create.modelSelection, T3ModelSelection(instanceId: .string("claudeAgent"), model: .string("claude-haiku-5-5")))
        XCTAssertEqual(create.runtimeMode, .approvalRequired, "the computer's permission mode for new chats")
        XCTAssertEqual(create.interactionMode, .default)
        XCTAssertEqual(create.creationSource, .mobile)
        XCTAssertEqual(create.title, "Look at this", "the message's first line until T3 names the chat")
        XCTAssertEqual(try JSONDecoder().decode(T3Command.self, from: JSONEncoder().encode(command)), command,
                       "the journal keeps the command and sends it again unchanged")
    }
}

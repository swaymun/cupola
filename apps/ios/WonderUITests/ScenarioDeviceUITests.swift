import XCTest

/// Runs one `.wctl` scenario on a physical device. `scripts/device-runner` translates the file
/// into JSON steps (only the verbs listed in `run`) and passes them in WONDER_SCENARIO_STEPS;
/// without it the test skips. Simulator lanes drive the same scenarios through AXe instead.
@MainActor final class ScenarioDeviceUITests: XCTestCase {
    private let bundleID = "com.swaymun.wonder"
    private var app: XCUIApplication!

    private struct Step: Decodable {
        var verb: String
        var line: Int
        var launch: [String]?
        var id: String?
        var label: String?
        var contains: String?
        var type: String?
        var nth: Int?
        var gone: Bool?
        var never: Double?
        var timeout: Double?
        /// `tap --unless ID`: the tap is skipped when that element is already on screen.
        var unless: String?
        var text: String?
        var name: String?
    }

    func testScenario() throws {
        continueAfterFailure = false
        guard let raw = ProcessInfo.processInfo.environment["WONDER_SCENARIO_STEPS"] else {
            throw XCTSkip("WONDER_SCENARIO_STEPS not set; run through scripts/device-runner")
        }
        let steps = try JSONDecoder().decode([Step].self, from: Data(raw.utf8))
        for step in steps { try run(step) }
    }

    private func run(_ step: Step) throws {
        let at = "line \(step.line) \(step.verb)"
        switch step.verb {
        case "launch":
            app = XCUIApplication(bundleIdentifier: bundleID)
            app.launchArguments = step.launch ?? []
            app.launch()
            settle(at)
        case "activate":
            app.activate()
        case "terminate":
            app.terminate()
        case "wait":
            let query = try element(step, in: app)
            if let never = step.never {
                // Stays put for `never` seconds; fails if the element shows up meanwhile.
                let deadline = Date().addingTimeInterval(never)
                while !query.exists && Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
                XCTAssertFalse(query.exists, "\(at): appeared")
            } else if step.gone == true {
                let deadline = Date().addingTimeInterval(step.timeout ?? 10)
                while query.exists && Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
                XCTAssertFalse(query.exists, "\(at): still present")
            } else {
                XCTAssertTrue(query.waitForExistence(timeout: step.timeout ?? 10), "\(at): not found within \(step.timeout ?? 10)s")
            }
        case "tap":
            // A step that sets up a state the last run may have left behind (a folder already open).
            if let unless = step.unless, onScreen(app.descendants(matching: .any).matching(identifier: unless).firstMatch) { break }
            let target = try element(step, in: app)
            XCTAssertTrue(target.waitForExistence(timeout: step.timeout ?? 10), "\(at): not found")
            target.tap()
        case "type":
            app.typeText(step.text ?? "")
        case "sidebar":
            try sidebar(open: step.text == "open", at: at)
        case "swipe":
            // A finger drag on the element (or the window): `down` moves the finger down the screen.
            let target = step.id == nil && step.label == nil && step.contains == nil ? app.windows.firstMatch : try element(step, in: app)
            XCTAssertTrue(target.waitForExistence(timeout: step.timeout ?? 10), "\(at): not found")
            if step.text == "down" { target.swipeDown(velocity: .fast) } else { target.swipeUp(velocity: .fast) }
        case "pause":
            Thread.sleep(forTimeInterval: min(60, max(0, Double(step.text ?? "") ?? 1)))
        case "shot":
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = step.name ?? "shot"
            shot.lifetime = .keepAlways
            add(shot)
        default:
            XCTFail("\(at): verb not supported on device")
        }
    }

    private func element(_ step: Step, in app: XCUIApplication) throws -> XCUIElement {
        var parts: [NSPredicate] = []
        if let id = step.id { parts.append(NSPredicate(format: "identifier == %@", id)) }
        if let label = step.label { parts.append(NSPredicate(format: "label == %@", label)) }
        if let text = step.contains {
            parts.append(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@ OR placeholderValue CONTAINS %@", text, text, text))
        }
        guard !parts.isEmpty else { throw XCTSkip("selector missing") }
        var query = app.descendants(matching: .any).matching(NSCompoundPredicate(andPredicateWithSubpredicates: parts))
        if let type = step.type, let kind = Self.types[type.lowercased()] {
            query = app.descendants(matching: kind).matching(NSCompoundPredicate(andPredicateWithSubpredicates: parts))
        }
        return query.element(boundBy: step.nth ?? 0)
    }

    private static let types: [String: XCUIElement.ElementType] = [
        "button": .button, "textarea": .textView, "textfield": .textField, "statictext": .staticText,
        "switch": .switch, "image": .image, "cell": .cell, "link": .link,
    ]

    /// Whether the element is drawn inside the app's window. The phone keeps a closed
    /// sidebar in the tree off the leading edge (x about -271), so `exists` alone is not "open".
    private func onScreen(_ element: XCUIElement) -> Bool {
        guard element.exists else { return false }
        let frame = element.frame
        let window = app.windows.firstMatch.frame
        return frame.width > 0 && frame.height > 0 && window.contains(CGPoint(x: frame.midX, y: frame.midY))
    }

    /// After `launch`: the app is in front and its first screen has stopped moving (the sidebar
    /// control keeps the same hittable frame for a second). A tap during the launch transition
    /// was sometimes dropped. A screen without that control (pairing) only waits for the app.
    private func settle(_ at: String) {
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30), "\(at): the app did not come to the front")
        let probe = app.buttons["open-sidebar"]
        guard probe.waitForExistence(timeout: 10) else { return }
        var last = CGRect.null
        var stableSince: Date?
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            let frame = probe.exists && probe.isHittable ? probe.frame : .null
            if !frame.isNull, frame == last {
                if let since = stableSince { if Date().timeIntervalSince(since) >= 1 { return } }
                else { stableSince = Date() }
            } else { stableSince = nil }
            last = frame
            Thread.sleep(forTimeInterval: 0.25)
        }
    }

    /// Opens or closes the sidebar through its header button (compact) or the scrim.
    /// "Open" means Search is on screen, not merely in the tree; a tap that did nothing is repeated.
    private func sidebar(open: Bool, at: String) throws {
        let search = app.descendants(matching: .any)["sidebar-search"]
        let shown = { self.onScreen(search) }
        if shown() == open { return }
        let toggle = app.buttons["open-sidebar"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10), "\(at): no sidebar control")
        for _ in 0..<3 where shown() != open {
            guard toggle.isHittable else { Thread.sleep(forTimeInterval: 0.5); continue }
            toggle.tap()
            let deadline = Date().addingTimeInterval(4)
            while shown() != open && Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
        }
        XCTAssertEqual(shown(), open, "\(at): sidebar did not become \(open ? "open" : "closed")")
    }
}

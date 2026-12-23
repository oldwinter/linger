import XCTest

@MainActor
final class BotHubUITests: XCTestCase {
    private let app = XCUIApplication()

    private func launch(_ options: [String] = [], language: String = "zh-Hans", theme: String = "dark") {
        continueAfterFailure = false
        app.launchArguments = ["--demo", "--theme", theme, "--locale", language, "--mode", "expert",
                               "--multi-host-demo"] + options
        app.launch()
        XCTAssertTrue(app.buttons["home.feed"].waitForExistence(timeout: 15))
    }

    private func capture(_ name: String) {
        // Wait for push, overlay and keyboard transitions before retaining visual evidence.
        Thread.sleep(forTimeInterval: 0.5)
        let proof = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        proof.name = name
        proof.lifetime = .keepAlways
        add(proof)
    }

    private func tap(_ id: String) {
        let target = app.buttons[id].firstMatch
        XCTAssertTrue(target.exists || target.waitForExistence(timeout: 8), "Missing button \(id)")
        target.tap()
    }

    private func back() {
        let button = app.buttons["hub.back"].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 5))
        button.tap()
    }

    func testFeedSourceDrawerAndProfile() {
        launch()
        let requestID = "request.dec_w4_weekly_draft"
        XCTAssertTrue(app.buttons[requestID].waitForExistence(timeout: 10))
        capture("feed")
        tap(requestID)
        XCTAssertTrue(app.buttons["chat.sessions"].waitForExistence(timeout: 8))
        capture("source")
        tap("chat.sessions")
        capture("drawer")
        tap("drawer.room.room_acme")
        capture("switched")
        tap("chat.sessions")
        tap("drawer.room.room_weekly_report")
        tap("chat.sessions")
        tap("drawer.tasks")
        XCTAssertTrue(app.buttons["bot.settings"].waitForExistence(timeout: 8))
        capture("detail")
        tap("bot.group.needs")
        capture("task-collapse")
        tap("bot.group.needs")
        tap("bot.settings")
        capture("settings")
        back()
        let segments = app.segmentedControls.firstMatch
        XCTAssertTrue(segments.waitForExistence(timeout: 5))
        segments.buttons.element(boundBy: 1).tap()
        capture("chats")
        segments.buttons.element(boundBy: 2).tap()
        capture("files")
        back()
        back()
        XCTAssertTrue(app.buttons[requestID].waitForExistence(timeout: 5))
        tap(requestID)
        // The weekly review is a Swift-only, offline demo state machine.
        tap("decision.skip.dec_w4_weekly_draft")
        capture("receipt")
        back()
        XCTAssertTrue(app.buttons[requestID].waitForNonExistence(timeout: 5))
        capture("resolved")
    }

    func testListsAndActivityReturn() {
        launch()
        tap("home.bots")
        capture("bots")
        tap("bots.group.goal")
        capture("collapsed")
        tap("bots.group.goal")
        tap("home.sessions")
        capture("sessions")
        app.segmentedControls.firstMatch.buttons.element(boundBy: 1).tap()
        capture("workspaces")
        app.segmentedControls.firstMatch.buttons.element(boundBy: 0).tap()
        tap("home.activity")
        capture("activity")
        tap("activity.filter")
        capture("unread")
        tap("event.room_weekly_report")
        back()
        XCTAssertTrue(app.buttons["activity.filter"].isSelected)
        tap("home.more")
        capture("more")
    }

    func testSearchAndDraftSurviveClosingATab() throws {
        // A nonempty seed overrides any persisted demo draft. An IME may initially
        // place the caret on either side, so verify the exact typed value on return.
        launch(["--draft", " "], language: "en")
        tap("home.bots")
        let query = app.textFields["hub.search"]
        XCTAssertTrue(query.waitForExistence(timeout: 6))
        query.tap()
        query.typeText("Q4")
        query.typeText(XCUIKeyboardKey.return.rawValue)
        capture("search")
        tap("bot.helper:hlp_w6_launch")
        app.segmentedControls.firstMatch.buttons.element(boundBy: 1).tap()
        tap("bot.chat")
        let draft = app.descendants(matching: .any)["chat.draft"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 6))
        XCTAssertEqual(draft.value as? String, " ")
        draft.tap()
        draft.typeText("Keep this draft")
        let typed = try XCTUnwrap(draft.value as? String)
        XCTAssertEqual(typed.trimmingCharacters(in: .whitespaces), "Keep this draft")
        capture("draft")
        tap("chat.sessions")
        tap("drawer.close.room_weekly_report")
        XCTAssertNotEqual(draft.value as? String, typed)
        back()
        tap("bot.chat")
        XCTAssertTrue(draft.waitForExistence(timeout: 6))
        XCTAssertEqual(draft.value as? String, typed)
        capture("restored")
    }

    func testBotSchedulesAndSimpleMode() {
        launch()
        tap("home.bots")
        tap("bot.helper:hlp_w6_briefing")
        XCTAssertTrue(app.buttons["bot.group.schedules"].waitForExistence(timeout: 5))
        capture("schedule")
        tap("bot.settings")
        capture("schedule-settings")
        app.terminate()
        app.launchArguments = ["--demo", "--theme", "dark", "--locale", "zh-Hans", "--mode", "simple"]
        app.launch()
        XCTAssertTrue(app.buttons["home.feed"].waitForExistence(timeout: 15))
        tap("home.more")
        capture("simple")
    }

    func testSessionControlsAndDevices() {
        launch()
        tap("home.sessions")
        tap("sessions.filter")
        tap("sessions.filter.unread")
        capture("filtered")
        tap("hub.create")
        capture("create")
        app.swipeDown()
        tap("hub.device")
        capture("devices")
        app.swipeDown()
        tap("home.bots")
        tap("bots.create")
        capture("newbot")
    }

    func testDrawerGestureBeforeNativeBack() {
        launch()
        tap("request.dec_w4_weekly_draft")
        tap("chat.sessions")
        XCTAssertTrue(app.buttons["drawer.close"].waitForExistence(timeout: 5))
        app.swipeRight()
        XCTAssertTrue(app.buttons["drawer.close"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["chat.sessions"].exists)
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.002, dy: 0.6))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6))
        edge.press(forDuration: 0.06, thenDragTo: end)
        XCTAssertTrue(app.buttons["home.feed"].waitForExistence(timeout: 5))
    }

    func testOfflineAndLight() {
        launch(["--offline"])
        capture("offline")
        launch(language: "en", theme: "light")
        capture("light")
    }
}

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

    private func assertCounts(requests: Int, bots: Int) {
        let count = app.staticTexts["feed.requestCount"]
        if requests == 0 {
            XCTAssertFalse(count.exists)
        } else {
            XCTAssertTrue(count.waitForExistence(timeout: 5))
            XCTAssertEqual(count.label, String(requests))
        }
        let tab = app.buttons["home.bots"]
        XCTAssertEqual(tab.value as? String ?? "", bots == 0 ? "" : String(bots))
    }

    func testFeedSourceDrawerAndProfile() {
        launch()
        let requestID = "request.dec_w4_weekly_draft"
        XCTAssertTrue(app.buttons[requestID].waitForExistence(timeout: 10))
        assertCounts(requests: 2, bots: 1)
        capture("feed")
        tap(requestID)
        XCTAssertTrue(app.buttons["chat.sessions"].waitForExistence(timeout: 8))
        capture("source")
        tap("chat.sessions")
        capture("drawer")
        XCTAssertTrue(app.buttons["drawer.new"].isHittable)
        tap("drawer.new")
        XCTAssertTrue(app.segmentedControls.firstMatch.waitForExistence(timeout: 6))
        capture("drawer-create")
        app.swipeDown()
        tap("chat.sessions")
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
        assertCounts(requests: 2, bots: 1)
        capture("returned")
        tap("home.bots")
        XCTAssertEqual(app.staticTexts["bots.waitingCount"].label, "1")
        let group = app.buttons["bots.requests.helper:hlp_w6_launch"]
        XCTAssertTrue(group.exists)
        XCTAssertFalse(group.label.contains("ios_hub_"))
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "ios_hub_")).firstMatch.exists)
        XCTAssertTrue(app.buttons["request.dec_tests"].exists)
        capture("grouped")
        tap(requestID)
        // The weekly review is a Swift-only, offline demo state machine.
        tap("decision.skip.dec_w4_weekly_draft")
        capture("receipt")
        back()
        XCTAssertTrue(app.buttons[requestID].waitForNonExistence(timeout: 5))
        capture("one-bot")
        tap("home.feed")
        assertCounts(requests: 1, bots: 1)
        capture("resolved")
        tap("home.bots")
        tap("request.dec_tests")
        // The second source belongs to the isolated Go demo. Declining cannot start its run.
        let deny = app.buttons["decision.deny.dec_tests"]
        XCTAssertTrue(deny.waitForExistence(timeout: 5))
        capture("other-source")
        deny.tap()
        XCTAssertTrue(deny.waitForNonExistence(timeout: 5))
        back()
        XCTAssertFalse(app.staticTexts["bots.waitingCount"].exists)
        XCTAssertFalse(app.buttons["request.dec_tests"].exists)
        capture("cleared-bots")
        tap("home.feed")
        assertCounts(requests: 0, bots: 0)
        capture("cleared")
    }

    func testListsAndActivityReturn() {
        launch()
        tap("home.bots")
        capture("bots")
        let expanded = app.buttons["bots.group.goal"].value as? String
        XCTAssertFalse(expanded?.isEmpty ?? true)
        tap("bots.group.goal")
        XCTAssertNotEqual(app.buttons["bots.group.goal"].value as? String, expanded)
        capture("collapsed")
        tap("bots.group.goal")
        tap("home.sessions")
        capture("sessions")
        app.segmentedControls.firstMatch.buttons.element(boundBy: 1).tap()
        capture("workspaces")
        let query = app.textFields["hub.search"]
        query.tap()
        query.typeText("NoSuchWorkspace")
        query.typeText(XCUIKeyboardKey.return.rawValue)
        XCTAssertTrue(app.staticTexts["workspace.empty"].waitForExistence(timeout: 5))
        capture("empty-search")
        app.segmentedControls.firstMatch.buttons.element(boundBy: 0).tap()
        tap("home.activity")
        capture("activity")
        let unreadLabel = app.buttons["activity.filter"].label
        XCTAssertFalse(app.buttons["activity.filter"].isSelected)
        tap("activity.filter")
        XCTAssertTrue(app.buttons["activity.filter"].isSelected)
        XCTAssertEqual(app.buttons["activity.filter"].label, unreadLabel)
        capture("unread")
        tap("event.room_weekly_report")
        back()
        XCTAssertTrue(app.buttons["activity.filter"].isSelected)
        XCTAssertEqual(app.buttons["activity.filter"].label, unreadLabel)
        tap("activity.filter")
        XCTAssertFalse(app.buttons["activity.filter"].isSelected)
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
        let group = app.buttons["bots.group.goal"]
        XCTAssertTrue(group.label.contains("1 Bot"))
        XCTAssertFalse(group.label.contains("1 Bots"))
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
        tap("chat.sessions")
        tap("drawer.tasks")
        XCTAssertTrue(app.buttons["bot.group.needs"].waitForExistence(timeout: 5))
        back()
        XCTAssertTrue(app.buttons["home.bots"].waitForExistence(timeout: 5))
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

    func testUnavailableBotCanReturnByButtonAndEdge() {
        for gesture in [false, true] {
            app.launchArguments = ["--demo", "--theme", "dark", "--locale", "en", "--route", "bot:helper:archived"]
            app.launch()
            XCTAssertTrue(app.staticTexts["bot.unavailable"].waitForExistence(timeout: 15))
            XCTAssertFalse(app.buttons["bot.settings"].exists)
            if gesture {
                let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.002, dy: 0.6))
                edge.press(forDuration: 0.06, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.88, dy: 0.6)))
            } else {
                capture("unavailable")
                back()
            }
            XCTAssertTrue(app.buttons["home.bots"].waitForExistence(timeout: 5))
            if gesture { capture("bot-return") }
            app.terminate()
        }
    }

    func testSwitchHostAfterLoadingHelpers() {
        launch()
        assertCounts(requests: 2, bots: 1)
        tap("feed.device")
        let other = "switch.host.host_office_relay"
        tap(other)
        XCTAssertTrue(app.buttons[other].waitForNonExistence(timeout: 5))
        assertCounts(requests: 0, bots: 0)
        capture("other-host")
        tap("home.bots")
        XCTAssertFalse(app.buttons["bot.helper:hlp_w6_launch"].exists)
        XCTAssertFalse(app.buttons["request.dec_tests"].exists)
        capture("no-bots")
        tap("home.sessions")
        app.segmentedControls.firstMatch.buttons.element(boundBy: 1).tap()
        XCTAssertTrue(app.staticTexts["workspace.empty"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'workspace.row.'")).firstMatch.exists)
        capture("other-workspaces")
        tap("home.feed")
        tap("feed.device")
        let original = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND identifier != %@",
                                                        "switch.host.", other)).firstMatch
        XCTAssertTrue(original.waitForExistence(timeout: 5))
        original.tap()
        XCTAssertTrue(app.buttons[other].waitForNonExistence(timeout: 5))
        assertCounts(requests: 2, bots: 1)
        capture("original-host")
    }

    func testOfflineDraftIsVisibleAndCannotBeSentInDemo() {
        app.launchArguments = ["--demo", "--theme", "dark", "--locale", "en", "--mode", "expert",
                               "--multi-host-demo", "--offline", "--route", "chat:room_acme", "--draft", "Keep this draft"]
        app.launch()
        let send = app.buttons["chat.send"].firstMatch
        XCTAssertTrue(send.waitForExistence(timeout: 15))
        XCTAssertFalse(send.isEnabled)
        XCTAssertEqual(app.descendants(matching: .any)["chat.draft"].firstMatch.value as? String, "Keep this draft")
        capture("offline-chat")
    }

    func testOfflineAndLight() {
        launch(["--offline"])
        capture("offline")
        launch(language: "en", theme: "light")
        assertCounts(requests: 2, bots: 1)
        capture("light")
        tap("home.sessions")
        capture("light-sessions")
        tap("home.activity")
        tap("activity.filter")
        XCTAssertTrue(app.buttons["activity.filter"].isSelected)
        capture("light-unread")
        tap("home.feed")
        tap("feed.bot.helper:hlp_w6_launch")
        app.segmentedControls.firstMatch.buttons.element(boundBy: 1).tap()
        XCTAssertTrue(app.buttons["bot.chat"].exists)
        capture("light-chats")
        back()
        assertCounts(requests: 2, bots: 1)
    }
}

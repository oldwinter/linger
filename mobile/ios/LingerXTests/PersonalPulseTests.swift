import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class PersonalPulseTests: XCTestCase {
    func testValidationHelpersAndFailClosedErrorSanitization() {
        XCTAssertEqual(PersonalPulseValidation.clampMorningHour(-2), 0)
        XCTAssertEqual(PersonalPulseValidation.clampMorningHour(29), 23)
        XCTAssertEqual(PersonalPulseValidation.formatMorningHour(7), "07:00")
        XCTAssertEqual(PersonalPulseValidation.formatMorningHour(21), "21:00")
        XCTAssertEqual(
            PersonalPulseValidation.normalizeMutedTopics([" Newsletters ", "newsletters", "", "CI noise"]),
            ["Newsletters", "CI noise"]
        )

        let leakyRaw = "Bearer lingertok_secret123 https://10.0.0.5:48210/v0/tenants/t1/personal-pulse/moments"
        let safeFallback = PersonalPulseValidation.safeErrorMessage(
            code: "ACTION_FAILED",
            rawMessage: leakyRaw,
            fallbackKey: "pulse_err_load",
            language: .en
        )
        XCTAssertEqual(safeFallback, TownL10n.string("pulse_err_load", language: .en))
        XCTAssertFalse(safeFallback.contains("lingertok_secret123"))
        XCTAssertFalse(safeFallback.contains("10.0.0.5"))

        let authMsg = PersonalPulseValidation.safeErrorMessage(
            code: "UNAUTHORIZED",
            rawMessage: leakyRaw,
            fallbackKey: "pulse_err_load",
            language: .en
        )
        XCTAssertEqual(authMsg, TownL10n.string("offline_workspace_banner_detail_auth_required", language: .en))
    }

    @MainActor
    func testPersonalPulseControllerLoadFeedbackUndoIdeaAndPreferences() async throws {
        let bridge = MockCoreBridge()
        var isOffline = false
        var toasts: [(String, Bool)] = []
        let ctrl = PersonalPulseController(
            bridge: bridge,
            isDemoMode: { false },
            isOffline: { isOffline },
            languageProvider: { .en },
            onToast: { msg, isErr in toasts.append((msg, isErr)) }
        )

        let scopeA = WorkIdentityScopeKey(
            hostId: "host_a",
            accountId: "acc_a",
            tenantId: "ten_a",
            actorId: "act_a",
            demoMode: false,
            nativeCoreActive: true
        )
        let scopeB = WorkIdentityScopeKey(
            hostId: "host_b",
            accountId: "acc_b",
            tenantId: "ten_b",
            actorId: "act_b",
            demoMode: false,
            nativeCoreActive: true
        )
        ctrl.syncScope(scopeA)

        // 1. Load Today's Brief.
        await ctrl.loadBrief(refresh: false)
        XCTAssertTrue(ctrl.loaded)
        XCTAssertEqual(ctrl.edition?.moments.count, 3)
        XCTAssertEqual(ctrl.curation?.mutedTopics.count, 2)

        // 2. Save to Pocket Notes & Less like this (30-day cooldown) + Undo restore.
        let first = try XCTUnwrap(ctrl.edition?.moments.first)
        await ctrl.submitFeedback(item: first, action: .saveToPocket)
        XCTAssertTrue(ctrl.savedPocketKeys.contains(first.key))

        await ctrl.submitFeedback(item: first, action: .lessLikeThis)
        XCTAssertEqual(ctrl.edition?.moments.count, 2)
        XCTAssertEqual(ctrl.undoBanner?.messageKey, "pulse_toast_muted_cooldown")

        await ctrl.undoLastFeedback()
        XCTAssertNil(ctrl.undoBanner)
        XCTAssertEqual(ctrl.edition?.moments.count, 3)
        XCTAssertTrue(toasts.contains(where: { $0.0 == TownL10n.string("pulse_toast_undone", language: .en) && !$0.1 }))

        // 3. Quick Idea Capture validation, offline guard, and happy path.
        isOffline = true
        let offlineIdeaOK = await ctrl.captureIdea(title: "Offline test", summary: "")
        XCTAssertFalse(offlineIdeaOK)
        XCTAssertEqual(ctrl.ideaErrorMessage, TownL10n.string("pulse_idea_offline_hint", language: .en))

        isOffline = false
        let emptyIdeaOK = await ctrl.captureIdea(title: "   ", summary: "")
        XCTAssertFalse(emptyIdeaOK)
        XCTAssertEqual(ctrl.ideaErrorMessage, TownL10n.string("pulse_idea_title_required", language: .en))

        let savedIdeaOK = await ctrl.captureIdea(title: "Add calm haptic tick", summary: "Confirm undo silently")
        XCTAssertTrue(savedIdeaOK)
        XCTAssertNil(ctrl.ideaErrorMessage)

        // 4. Brief Preferences update (focus prompt + unmute topic + morning hour).
        let prefsOK = await ctrl.savePreferences(
            focusPrompt: "Watch Wave 3 release milestones",
            mutedTopics: ["Newsletter roundups"],
            autoNightlyEnabled: true,
            localMorningHour: 7,
            timezone: "UTC"
        )
        XCTAssertTrue(prefsOK)
        XCTAssertEqual(ctrl.curation?.focusPrompt, "Watch Wave 3 release milestones")
        XCTAssertEqual(ctrl.curation?.mutedTopics, ["Newsletter roundups"])
        XCTAssertEqual(ctrl.curation?.localMorningHour, 7)

        // 5. Error sanitization when CoreBridge returns an untrusted backend error.
        await bridge.setActionError("pulse.brief.get", code: "ACTION_FAILED", message: "Bearer secret_xyz failed at https://192.168.1.9/internal")
        await ctrl.loadBrief(refresh: true)
        XCTAssertEqual(ctrl.errorMessage, TownL10n.string("pulse_err_load", language: .en))
        XCTAssertFalse((ctrl.errorMessage ?? "").contains("secret_xyz"))

        // 6. Scope switch resets state atomically.
        ctrl.syncScope(scopeB)
        XCTAssertFalse(ctrl.loaded)
        XCTAssertNil(ctrl.edition)
        XCTAssertNil(ctrl.curation)
        XCTAssertNil(ctrl.errorMessage)
    }
}

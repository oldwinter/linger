import LingerDesignSystem
import LingerDomain
import LingerFeatures
import SwiftUI
import UIKit
import XCTest

final class DesignSystemAndAssetsTests: XCTestCase {
    func testAll81MusicAvatarsExistAndLoadFromBundle() {
        XCTAssertEqual(CanonicalAvatarCatalog.entries.count, 81)

        let noteCount = CanonicalAvatarCatalog.entries.filter { $0.family == .note }.count
        let beatCount = CanonicalAvatarCatalog.entries.filter { $0.family == .beat }.count
        let bandCount = CanonicalAvatarCatalog.entries.filter { $0.family == .band }.count
        XCTAssertEqual(noteCount, 27)
        XCTAssertEqual(beatCount, 27)
        XCTAssertEqual(bandCount, 27)

        for entry in CanonicalAvatarCatalog.entries {
            let img = UIImage(named: entry.assetName, in: TownL10n.resourceBundle, compatibleWith: nil)
            XCTAssertNotNil(img, "Missing compiled avatar asset in bundle: \(entry.assetName)")
        }

        // Starter figures must never be returned by deterministic seed fallback.
        for seed in ["alice", "bob", "agent-1", "agent-2", "release-ops", "design-critic"] {
            let entry = CanonicalAvatarCatalog.entry(forSeed: seed)
            XCTAssertFalse(CanonicalAvatarCatalog.starterFigures.contains(entry.figure))
        }
    }

    func testAllVectorIconsAndBrandAssetsLoadFromBundle() {
        XCTAssertGreaterThanOrEqual(TownIconName.allCases.count, 63)
        for icon in TownIconName.allCases {
            let img = UIImage(named: icon.rawValue, in: TownL10n.resourceBundle, compatibleWith: nil)
            XCTAssertNotNil(img, "Missing compiled icon asset in bundle: \(icon.rawValue)")
        }

        XCTAssertNotNil(UIImage(named: "profile_background", in: TownL10n.resourceBundle, compatibleWith: nil))
        XCTAssertNotNil(UIImage(named: "linger_brand_mark", in: TownL10n.resourceBundle, compatibleWith: nil))
        XCTAssertTrue(TownFontRegistry.registerBundledFonts())
    }

    func testBotBubbleThemeMaintainsWCAGAAContrast() throws {
        let samples = ["#DC785B", "#698470", "#2B476F", "#FAEAD7", "#FFFFFF", "#000000", "#F8BA4F"]
        for hex in samples {
            let lightPalette = try XCTUnwrap(BotBubbleTheme.computePalette(hexColor: hex, isDark: false))
            let lightInkRGB = lightPalette.isLightSurface ? (26, 26, 22) : (255, 255, 255)
            let lightContrast = BotBubbleTheme.contrastRatio(bg: lightPalette.backgroundRGB, fg: lightInkRGB)
            XCTAssertGreaterThanOrEqual(lightContrast, 4.5, "Light bubble contrast < 4.5 for \(hex)")

            let darkPalette = try XCTUnwrap(BotBubbleTheme.computePalette(hexColor: hex, isDark: true))
            let darkContrast = BotBubbleTheme.contrastRatio(bg: darkPalette.backgroundRGB, fg: (245, 245, 247))
            XCTAssertGreaterThanOrEqual(darkContrast, 4.5, "Dark bubble contrast < 4.5 for \(hex)")
        }
    }

    func testGraphiteThemePreferenceResolution() {
        XCTAssertFalse(AppThemePreference.light.isDark(systemColorScheme: .dark))
        XCTAssertTrue(AppThemePreference.dark.isDark(systemColorScheme: .light))
        XCTAssertTrue(AppThemePreference.system.isDark(systemColorScheme: .dark))
        XCTAssertFalse(AppThemePreference.system.isDark(systemColorScheme: .light))
        XCTAssertEqual(TownColors.resolved(isDark: true), TownColors.dark)
        XCTAssertEqual(TownColors.resolved(isDark: false), TownColors.light)

        // Verify unified 5-level Matte Graphite dark surface ladder & own bubble parity.
        XCTAssertEqual(TownColors.dark.canvasFlush, Color(sRGBHex: 0x07080A))
        XCTAssertEqual(TownColors.dark.sidebar, Color(sRGBHex: 0x0D0E11))
        XCTAssertEqual(TownColors.dark.surface, Color(sRGBHex: 0x121316))
        XCTAssertEqual(TownColors.dark.surfaceElevated, Color(sRGBHex: 0x191B20))
        XCTAssertEqual(TownColors.dark.selectedRow, Color(sRGBHex: 0x1F2229))
        XCTAssertEqual(TownColors.dark.bubbleOwn, Color(sRGBHex: 0x272A32))
        XCTAssertEqual(TownColors.dark.bubbleOwnInk, Color(sRGBHex: 0xF5F5F7))
        XCTAssertEqual(TownColors.light.bubbleOwn, Color(sRGBHex: 0xEFEEE8))
        XCTAssertEqual(TownColors.light.bubbleOwnInk, Color(sRGBHex: 0x1A1A16))
    }

    func testSlice1OrcaTokensContrastAndRhythmParity() {
        func rgb(_ color: Color) -> (Int, Int, Int) {
            let resolved = color.resolve(in: EnvironmentValues())
            return (
                Int((resolved.red * 255).rounded()),
                Int((resolved.green * 255).rounded()),
                Int((resolved.blue * 255).rounded())
            )
        }

        // 1:1 Android <-> iOS Orca Slice 1 semantic token values
        XCTAssertEqual(TownColors.light.canvasChat, Color(sRGBHex: 0xFFFFFF))
        XCTAssertEqual(TownColors.dark.canvasChat, Color(sRGBHex: 0x07080A))
        XCTAssertEqual(TownColors.light.composerSurface, Color(sRGBHex: 0xFFFFFF))
        XCTAssertEqual(TownColors.dark.composerSurface, Color(sRGBHex: 0x191B20))
        XCTAssertEqual(TownColors.light.composerSendBg, Color(sRGBHex: 0x1A1A16))
        XCTAssertEqual(TownColors.light.composerSendInk, Color(sRGBHex: 0xFFFFFF))
        XCTAssertEqual(TownColors.dark.composerSendBg, Color(sRGBHex: 0xFF6363))
        XCTAssertEqual(TownColors.dark.composerSendInk, Color(sRGBHex: 0x07080A))

        // WCAG AA (>= 4.5:1) contrast invariants for composer send & needs-you pills in Light & Dark
        for palette in [TownColors.light, TownColors.dark] {
            let sendRatio = BotBubbleTheme.contrastRatio(
                bg: rgb(palette.composerSendBg),
                fg: rgb(palette.composerSendInk)
            )
            XCTAssertGreaterThanOrEqual(sendRatio, 4.5, "Composer send contrast < 4.5 (isDark=\(palette.isDark))")

            let needsRatioCanvas = BotBubbleTheme.contrastRatio(
                bg: rgb(palette.canvasFlush),
                fg: rgb(palette.needsYouInk)
            )
            XCTAssertGreaterThanOrEqual(needsRatioCanvas, 4.5, "needsYouInk on canvasFlush < 4.5 (isDark=\(palette.isDark))")

            let composerTextRatio = BotBubbleTheme.contrastRatio(
                bg: rgb(palette.composerSurface),
                fg: rgb(palette.ink)
            )
            XCTAssertGreaterThanOrEqual(composerTextRatio, 7.0, "Composer text contrast < 7.0 (isDark=\(palette.isDark))")
        }

        // Layout rhythm & touch-target invariants
        XCTAssertGreaterThanOrEqual(TownSpacing.touchTarget, 44)
        XCTAssertEqual(TownSpacing.rowIconWell, 40)
        XCTAssertEqual(TownSpacing.rowDividerWellInset, 68)
        XCTAssertEqual(TownRadius.bubbleOwn, 16)
        XCTAssertEqual(TownRadius.composerPill, 24)
        XCTAssertEqual(TownChatRhythm.topSpacing(isFirst: true, groupedWithPrevious: false), 0)
        XCTAssertEqual(TownChatRhythm.topSpacing(isFirst: false, groupedWithPrevious: true), 4)
        XCTAssertEqual(TownChatRhythm.topSpacing(isFirst: false, groupedWithPrevious: false), 16)
        XCTAssertGreaterThan(TownChatRhythm.turnGap, TownChatRhythm.groupedGap)
    }

    func testTimestampInkMeetsWcagAAAcrossLightAndDark() {
        func rgb(_ color: Color) -> (Int, Int, Int) {
            let resolved = color.resolve(in: EnvironmentValues())
            return (
                Int((resolved.red * 255).rounded()),
                Int((resolved.green * 255).rounded()),
                Int((resolved.blue * 255).rounded())
            )
        }

        let lightSurfaces: [(String, Color)] = [
            ("canvasFlush #FDFDFC", TownColors.light.canvasFlush),
            ("warm paper #F8F8F6", Color(sRGBHex: 0xF8F8F6)),
            ("canvasChat #FFFFFF", TownColors.light.canvasChat),
            ("rowPressed #F0F0EA", TownColors.light.rowPressed),
        ]
        for (name, bg) in lightSurfaces {
            let ratio = BotBubbleTheme.contrastRatio(bg: rgb(bg), fg: rgb(TownColors.light.inkMuted))
            XCTAssertGreaterThanOrEqual(ratio, 4.5, "Light timestamp inkMuted on \(name) contrast \(ratio) < 4.5")
        }

        let darkSurfaces: [(String, Color)] = [
            ("canvasFlush #07080A", TownColors.dark.canvasFlush),
            ("sidebar #0D0E11", TownColors.dark.sidebar),
            ("surface #121316", TownColors.dark.surface),
            ("rowPressed #191B20", TownColors.dark.rowPressed),
        ]
        for (name, bg) in darkSurfaces {
            let ratio = BotBubbleTheme.contrastRatio(bg: rgb(bg), fg: rgb(TownColors.dark.inkMuted))
            XCTAssertGreaterThanOrEqual(ratio, 4.5, "Dark timestamp inkMuted on \(name) contrast \(ratio) < 4.5")
        }

        XCTAssertNotEqual(TownColors.light.rowPressed, TownColors.light.canvasFlush)
        XCTAssertNotEqual(TownColors.dark.rowPressed, TownColors.dark.canvasFlush)
    }

    func testComposerPrimaryActionResolution() {
        let stopModes: Set<ComposerPrimaryAction> = [.stopIdle, .stopping, .stopRetry]
        let idleModes: Set<ComposerPrimaryAction> = [.voice, .send]

        XCTAssertEqual(
            ComposerPrimaryAction.resolve(canSend: false, isStreaming: false, stopPhase: .idle),
            .voice
        )
        XCTAssertEqual(
            ComposerPrimaryAction.resolve(canSend: true, isStreaming: false, stopPhase: .idle),
            .send
        )

        // When streaming, Stop states exclusively replace Send/Voice regardless of draft readiness.
        for canSend in [false, true] {
            let idle = ComposerPrimaryAction.resolve(canSend: canSend, isStreaming: true, stopPhase: .idle)
            XCTAssertEqual(idle, .stopIdle)
            XCTAssertTrue(stopModes.contains(idle))
            XCTAssertFalse(idleModes.contains(idle))

            let stopping = ComposerPrimaryAction.resolve(canSend: canSend, isStreaming: true, stopPhase: .stopping)
            XCTAssertEqual(stopping, .stopping)
            XCTAssertTrue(stopModes.contains(stopping))

            let retry = ComposerPrimaryAction.resolve(canSend: canSend, isStreaming: true, stopPhase: .retryRequired)
            XCTAssertEqual(retry, .stopRetry)
            XCTAssertTrue(stopModes.contains(retry))

            let notStreaming = ComposerPrimaryAction.resolve(canSend: canSend, isStreaming: false, stopPhase: .stopped)
            XCTAssertEqual(notStreaming, canSend ? .send : .voice)
            XCTAssertTrue(idleModes.contains(notStreaming))
            XCTAssertFalse(stopModes.contains(notStreaming))
        }
    }

    func testSlice2BottomTabPresentationAndContrastInvariants() {
        let botsActive = TownBottomTabPresentation.resolve(isBotsTab: true, isActivityTab: false, waitingBots: 2, unreadCount: 5)
        XCTAssertEqual(botsActive.tone, .attention)
        XCTAssertEqual(botsActive.displayCount, "2")

        let botsOverflow = TownBottomTabPresentation.resolve(isBotsTab: true, isActivityTab: false, waitingBots: 120, unreadCount: 0)
        XCTAssertEqual(botsOverflow.tone, .attention)
        XCTAssertEqual(botsOverflow.displayCount, "99+")
        XCTAssertEqual(TownBottomTabPresentation.formatCompactBadgeCount(99), "99")
        XCTAssertEqual(TownBottomTabPresentation.formatCompactBadgeCount(100), "99+")
        XCTAssertEqual(TownBottomTabPresentation.formatCompactBadgeCount(250), "99+")

        let activityActive = TownBottomTabPresentation.resolve(isBotsTab: false, isActivityTab: true, waitingBots: 2, unreadCount: 3)
        XCTAssertEqual(activityActive.tone, .neutral)
        XCTAssertEqual(activityActive.displayCount, "3")

        let zeroBots = TownBottomTabPresentation.resolve(isBotsTab: true, isActivityTab: false, waitingBots: 0, unreadCount: 3)
        XCTAssertEqual(zeroBots.tone, .none)
        XCTAssertEqual(zeroBots.displayCount, "")

        let neutralTab = TownBottomTabPresentation.resolve(isBotsTab: false, isActivityTab: false, waitingBots: 3, unreadCount: 6)
        XCTAssertEqual(neutralTab.tone, .none)

        func rgb(_ color: Color) -> (Int, Int, Int) {
            let resolved = color.resolve(in: EnvironmentValues())
            return (
                Int((resolved.red * 255).rounded()),
                Int((resolved.green * 255).rounded()),
                Int((resolved.blue * 255).rounded())
            )
        }

        for palette in [TownColors.light, TownColors.dark] {
            XCTAssertGreaterThanOrEqual(
                BotBubbleTheme.contrastRatio(bg: rgb(palette.canvasFlush), fg: rgb(palette.inkMuted)),
                4.5,
                "Inactive tab inkMuted contrast < 4.5 (isDark=\(palette.isDark))"
            )
            XCTAssertGreaterThanOrEqual(
                BotBubbleTheme.contrastRatio(bg: rgb(palette.muted), fg: rgb(palette.ink)),
                7.0,
                "Active tab ink contrast < 7.0 on muted pill (isDark=\(palette.isDark))"
            )
            XCTAssertGreaterThanOrEqual(
                BotBubbleTheme.contrastRatio(bg: rgb(palette.surface), fg: rgb(palette.needsYouInk)),
                4.5,
                "needsYouInk contrast < 4.5 on card surface (isDark=\(palette.isDark))"
            )
            let dest = solidDestructiveButtonColors(for: palette)
            XCTAssertGreaterThanOrEqual(
                BotBubbleTheme.contrastRatio(bg: rgb(dest.background), fg: rgb(dest.foreground)),
                4.5,
                "Solid destructive sheet CTA contrast < 4.5 (isDark=\(palette.isDark))"
            )
        }
        XCTAssertGreaterThanOrEqual(TownSpacing.touchTarget, 44)
    }

    func testSlice2DecisionApprovalSheetAndLiveQueueResolvers() {
        for submitting in [false, true] {
            for armed in [false, true] {
                XCTAssertEqual(
                    DecisionActionState.resolve(isPending: false, isRenderable: true, isSubmitting: submitting, isArmedTwoStep: armed),
                    .resolved
                )
                XCTAssertEqual(
                    DecisionActionState.resolve(isPending: true, isRenderable: false, isSubmitting: submitting, isArmedTwoStep: armed),
                    .resolved
                )
            }
            XCTAssertEqual(
                SingleStepDecisionActionState.resolve(isPending: false, isRenderable: true, isSubmitting: submitting),
                .resolved
            )
            XCTAssertEqual(
                SingleStepDecisionActionState.resolve(isPending: true, isRenderable: false, isSubmitting: submitting),
                .resolved
            )
        }

        // Full two-step success lifecycle: .ready -> arm -> .armedConfirmation -> submit (armed preserved)
        // -> .submittingArmedConfirmation -> settle resolved -> .resolved.
        let ready = DecisionActionState.resolve(isPending: true, isRenderable: true, isSubmitting: false, isArmedTwoStep: false)
        XCTAssertEqual(ready, .ready)

        let armed = DecisionActionState.resolve(isPending: true, isRenderable: true, isSubmitting: false, isArmedTwoStep: true)
        XCTAssertEqual(armed, .armedConfirmation)

        let submittingArmed = DecisionActionState.resolve(isPending: true, isRenderable: true, isSubmitting: true, isArmedTwoStep: true)
        XCTAssertEqual(submittingArmed, .submittingArmedConfirmation)
        XCTAssertNotEqual(submittingArmed, .ready)
        XCTAssertNotEqual(submittingArmed, .submitting)

        let settledSuccess = DecisionActionState.resolve(isPending: false, isRenderable: true, isSubmitting: false, isArmedTwoStep: false)
        XCTAssertEqual(settledSuccess, .resolved)

        // Full two-step error lifecycle: .submittingArmedConfirmation -> settle error -> .ready.
        let settledError = DecisionActionState.resolve(isPending: true, isRenderable: true, isSubmitting: false, isArmedTwoStep: false)
        XCTAssertEqual(settledError, .ready)

        // Unarmed single-step Deny lifecycle on CliActionConfirmation: .ready -> .submitting -> .resolved / .ready.
        let submittingUnarmed = DecisionActionState.resolve(isPending: true, isRenderable: true, isSubmitting: true, isArmedTwoStep: false)
        XCTAssertEqual(submittingUnarmed, .submitting)
        XCTAssertEqual(
            DecisionActionState.resolve(isPending: false, isRenderable: true, isSubmitting: false, isArmedTwoStep: false),
            .resolved
        )

        // Single-step ApproveDenyActionBar resolver: .ready / .submitting / .resolved.
        XCTAssertEqual(
            SingleStepDecisionActionState.resolve(isPending: true, isRenderable: true, isSubmitting: false),
            .ready
        )
        XCTAssertEqual(
            SingleStepDecisionActionState.resolve(isPending: true, isRenderable: true, isSubmitting: true),
            .submitting
        )
        XCTAssertEqual(
            SingleStepDecisionActionState.resolve(isPending: false, isRenderable: true, isSubmitting: false),
            .resolved
        )

        XCTAssertEqual(ApprovalSheetActionState.resolve(destructive: false, loading: false), .confirmPrimary)
        XCTAssertEqual(ApprovalSheetActionState.resolve(destructive: true, loading: false), .confirmDestructive)
        XCTAssertEqual(ApprovalSheetActionState.resolve(destructive: false, loading: true), .submitting)
        XCTAssertEqual(ApprovalSheetActionState.resolve(destructive: true, loading: true), .submitting)

        let activeRun = LiveQueuePresentation.resolveRun(status: "running", isActive: true, canManualResume: false)
        XCTAssertEqual(activeRun.state, .active)
        XCTAssertEqual(activeRun.primaryAction, .stop)

        let blockedResumable = LiveQueuePresentation.resolveRun(status: "failed", isActive: false, canManualResume: true)
        XCTAssertEqual(blockedResumable.state, .blocked)
        XCTAssertEqual(blockedResumable.primaryAction, .resume)

        let completedRun = LiveQueuePresentation.resolveRun(status: "completed", isActive: false, canManualResume: false)
        XCTAssertEqual(completedRun.state, .completed)
        XCTAssertEqual(completedRun.primaryAction, .watch)

        let waitingRun = LiveQueuePresentation.resolveRun(status: "waiting", isActive: false, canManualResume: false)
        XCTAssertEqual(waitingRun.state, .waiting)
        XCTAssertEqual(waitingRun.primaryAction, .watch)

        let waitingTask = LiveQueuePresentation.resolveTask(isWaitingForApproval: true, hasSourceAnchor: true, canStop: true)
        XCTAssertEqual(waitingTask.state, .waiting)
        XCTAssertEqual(waitingTask.primaryAction, .openSource)

        let runningTask = LiveQueuePresentation.resolveTask(isWaitingForApproval: false, hasSourceAnchor: true, canStop: true)
        XCTAssertEqual(runningTask.state, .active)
        XCTAssertEqual(runningTask.primaryAction, .stop)

        let readOnlyTask = LiveQueuePresentation.resolveTask(isWaitingForApproval: false, hasSourceAnchor: false, canStop: false)
        XCTAssertEqual(readOnlyTask.state, .active)
        XCTAssertEqual(readOnlyTask.primaryAction, .watch)
    }
}

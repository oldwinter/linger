package dev.oldwinter.lingerx.ui.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.FoldableShellKind
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.RunStopPhase
import dev.oldwinter.lingerx.core.SettingsDetailSection
import dev.oldwinter.lingerx.resolveFoldableShellKind
import dev.oldwinter.lingerx.resolveNavigationRailTab
import dev.oldwinter.lingerx.ui.components.ApprovalSheetActionState
import dev.oldwinter.lingerx.ui.components.BottomTabBadgeTone
import dev.oldwinter.lingerx.ui.components.ComposerPrimaryActionMode
import dev.oldwinter.lingerx.ui.components.DecisionActionState
import dev.oldwinter.lingerx.ui.components.LiveQueuePrimaryAction
import dev.oldwinter.lingerx.ui.components.LiveQueueVisualState
import dev.oldwinter.lingerx.ui.components.SingleStepDecisionActionState
import dev.oldwinter.lingerx.ui.components.bottomTabLabel
import dev.oldwinter.lingerx.ui.components.formatCompactBadgeCount
import dev.oldwinter.lingerx.ui.components.resolveApprovalSheetActionState
import dev.oldwinter.lingerx.ui.components.resolveBottomTabPresentation
import dev.oldwinter.lingerx.ui.components.resolveComposerPrimaryAction
import dev.oldwinter.lingerx.ui.components.resolveDecisionActionState
import dev.oldwinter.lingerx.ui.components.resolveLiveRunQueuePresentation
import dev.oldwinter.lingerx.ui.components.resolveLiveTaskQueuePresentation
import dev.oldwinter.lingerx.ui.components.resolveSingleStepDecisionActionState
import dev.oldwinter.lingerx.ui.components.solidDestructiveButtonColors
import dev.oldwinter.lingerx.ui.screens.resolveLiveRunActionLabelRes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TownAdaptiveTest {
    @Test fun terminalOpenedFromFeedKeepsFeedNavigationOnWideScreens() {
        val feed = AppRoute.TerminalDetail("address", returnTab = RootTab.FEED)
        assertEquals(RootTab.FEED, resolveNavigationRailTab(feed, RootTab.LIVE))
        assertEquals(FoldableShellKind.SINGLE_PANE, resolveFoldableShellKind(feed, true))
        assertEquals(FoldableShellKind.TERMINALS_TWO_PANE, resolveFoldableShellKind(feed.copy(returnTab = RootTab.LIVE), true))
    }


    @Test
    fun narrowCoverScreen_usesCompactChromeWithTighterMargins() {
        val layout = computeTownAdaptiveLayout(windowWidthDp = 340f, windowHeightDp = 830f)
        assertEquals(TownWidthClass.NARROW, layout.widthClass)
        assertTrue(layout.isNarrowCover)
        assertFalse(layout.useNavRail)
        assertEquals(0.dp, layout.navRailWidth)
        assertFalse(layout.supportsTwoPane)
        assertEquals(12.dp, layout.pageHorizontalPadding)
        assertEquals(1, layout.gridColumns)
        assertEquals(TownFoldPosture.FLAT, layout.posture)
    }

    @Test
    fun standardPhone_keepsBottomBarAndSinglePane() {
        val layout = computeTownAdaptiveLayout(windowWidthDp = 390f, windowHeightDp = 844f)
        assertEquals(TownWidthClass.COMPACT, layout.widthClass)
        assertFalse(layout.isNarrowCover)
        assertFalse(layout.useNavRail)
        assertFalse(layout.supportsTwoPane)
        assertEquals(16.dp, layout.pageHorizontalPadding)
        assertEquals(1, layout.gridColumns)
    }

    @Test
    fun mediumNarrowSplit_enablesNavRailWithoutCrampedTwoPane() {
        val layout = computeTownAdaptiveLayout(windowWidthDp = 620f, windowHeightDp = 800f)
        assertEquals(TownWidthClass.MEDIUM, layout.widthClass)
        assertTrue(layout.useNavRail)
        assertEquals(68.dp, layout.navRailWidth)
        assertFalse(layout.supportsTwoPane)
        assertEquals(20.dp, layout.pageHorizontalPadding)
        assertEquals(2, layout.gridColumns)
    }

    @Test
    fun unfoldedBookFoldableFlat_enablesNavRailAndProportionalTwoPane() {
        val zFold = computeTownAdaptiveLayout(windowWidthDp = 690f, windowHeightDp = 828f)
        assertEquals(TownWidthClass.MEDIUM, zFold.widthClass)
        assertTrue(zFold.useNavRail)
        assertTrue(zFold.supportsTwoPane)
        assertFalse(zFold.hingeAlignedSplit)
        assertTrue(zFold.masterPaneWidth in 264.dp..344.dp)

        val pixelFold = computeTownAdaptiveLayout(windowWidthDp = 800f, windowHeightDp = 820f)
        assertEquals(TownWidthClass.MEDIUM, pixelFold.widthClass)
        assertTrue(pixelFold.supportsTwoPane)
        assertTrue(pixelFold.masterPaneWidth in 264.dp..344.dp)
    }

    @Test
    fun bookPostureWithVerticalHinge_snapsSplitExactlyToHingeBounds() {
        val hinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.VERTICAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 404f,
            sizeDp = 12f,
        )
        val layout = computeTownAdaptiveLayout(windowWidthDp = 820f, windowHeightDp = 740f, hinge = hinge)
        assertEquals(TownFoldPosture.BOOK, layout.posture)
        assertTrue(layout.isBookPosture)
        assertTrue(layout.supportsTwoPane)
        assertTrue(layout.hingeAlignedSplit)
        assertEquals((404f - 68f).dp, layout.masterPaneWidth)
        assertEquals(12.dp, layout.paneDividerWidth)
        assertEquals(404.dp, layout.fullWindowSplitStart)
        assertEquals(12.dp, layout.fullWindowHingeGap)
        assertNull(layout.tabletopTopHeight)
    }

    @Test
    fun tabletopPostureWithHorizontalHalfOpenedHinge_computesTopHalfAndGap() {
        val hinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.HORIZONTAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 410f,
            sizeDp = 14f,
        )
        val layout = computeTownAdaptiveLayout(windowWidthDp = 760f, windowHeightDp = 834f, hinge = hinge)
        assertEquals(TownFoldPosture.TABLETOP, layout.posture)
        assertTrue(layout.isTabletop)
        assertEquals(410.dp, layout.tabletopTopHeight)
        assertEquals(14.dp, layout.tabletopHingeGap)
        assertNull(layout.fullWindowSplitStart)
    }

    @Test
    fun horizontalFlatFold_doesNotEnterTabletopMode() {
        val hinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.HORIZONTAL,
            state = TownHingeState.FLAT,
            isSeparating = false,
            startDp = 410f,
            sizeDp = 0f,
        )
        val layout = computeTownAdaptiveLayout(windowWidthDp = 390f, windowHeightDp = 844f, hinge = hinge)
        assertEquals(TownFoldPosture.FLAT, layout.posture)
        assertFalse(layout.isTabletop)
        assertNull(layout.tabletopTopHeight)
    }

    @Test
    fun expandedTriFoldAndTablet_usesWiderRailAndMargins() {
        val layout = computeTownAdaptiveLayout(windowWidthDp = 1024f, windowHeightDp = 768f)
        assertEquals(TownWidthClass.EXPANDED, layout.widthClass)
        assertTrue(layout.useNavRail)
        assertEquals(76.dp, layout.navRailWidth)
        assertTrue(layout.supportsTwoPane)
        assertEquals(24.dp, layout.pageHorizontalPadding)
        assertEquals(2, layout.gridColumns)
    }

    @Test
    fun chatBubbleMaxWidth_scalesProportionallyAndClampsSafely() {
        assertEquals(260f, TownAdaptiveLayout.chatBubbleMaxWidth(320.dp).value, 0.05f)
        assertEquals(280.8f, TownAdaptiveLayout.chatBubbleMaxWidth(390.dp).value, 0.05f)
        assertEquals(360f, TownAdaptiveLayout.chatBubbleMaxWidth(500.dp).value, 0.05f)
        assertEquals(520f, TownAdaptiveLayout.chatBubbleMaxWidth(840.dp).value, 0.05f)
    }

    @Test
    fun themeSidebarTokens_matchDesignMdSpec() {
        assertEquals(Color(0xFFF3F3EE), TownLightColors.sidebar)
        assertEquals(Color(0xFF0D0E11), TownDarkColors.sidebar)
    }

    @Test
    fun matteGraphiteDarkLadderAndOwnBubbles_matchCrossPlatformTownSpec() {
        assertEquals(Color(0xFF07080A), TownDarkColors.canvasFlush)
        assertEquals(Color(0xFF07080A), TownDarkColors.canvasChat)
        assertEquals(Color(0xFF07080A), TownDarkColors.canvas)
        assertEquals(Color(0xFF0D0E11), TownDarkColors.sidebar)
        assertEquals(Color(0xFF121316), TownDarkColors.surface)
        assertEquals(Color(0xFF191B20), TownDarkColors.surfaceElevated)
        assertEquals(Color(0xFF1F2229), TownDarkColors.selectedRow)
        assertEquals(Color(0xFF272A32), TownDarkColors.bubbleOwn)
        assertEquals(Color(0xFFF5F5F7), TownDarkColors.bubbleOwnInk)

        assertEquals(Color(0xFFEFEEE8), TownLightColors.bubbleOwn)
        assertEquals(Color(0xFF1A1A16), TownLightColors.bubbleOwnInk)
        assertTrue(
            BotBubbleTheme.contrastRatio(TownLightColors.bubbleOwnInk, TownLightColors.bubbleOwn) >= 7.0,
        )
        assertTrue(
            BotBubbleTheme.contrastRatio(TownDarkColors.bubbleOwnInk, TownDarkColors.bubbleOwn) >= 7.0,
        )
    }

    @Test
    fun bottomTabLabelsMeetNormalTextContrastOnBothCanvases() {
        val oled = OledThemePolicy.resolveTownColors(darkTheme = true, oledTrueBlackEnabled = true)
        for (colors in listOf(TownLightColors, TownDarkColors, oled)) {
            for (selected in listOf(false, true)) {
                val text = colors.bottomTabLabel(selected)
                val ratio = BotBubbleTheme.contrastRatio(text, colors.canvasFlush)
                assertTrue("$text on ${colors.canvasFlush} has contrast $ratio", ratio >= 4.5)
            }
        }
        assertEquals(TownLightColors.inkMuted, TownLightColors.bottomTabLabel(false))
        assertEquals(TownDarkColors.inkMuted, TownDarkColors.bottomTabLabel(false))
        assertEquals(oled.inkMuted, oled.bottomTabLabel(false))
    }

    @Test
    fun darkInkAndControlsMeetContrastOnTheirSurfaces() {
        with(TownDarkColors) {
            for (background in listOf(canvas, sidebar, surface, surfaceElevated, selectedRow)) {
                for (text in listOf(ink, inkSecondary, inkMuted, inkSubtle, focus)) {
                    assertTrue("$text on $background", BotBubbleTheme.contrastRatio(text, background) >= 4.5)
                }
            }
            for (fill in listOf(ink, unread, focus)) {
                assertTrue(BotBubbleTheme.contrastRatio(onPrimary, fill) >= 4.5)
            }
            assertTrue(BotBubbleTheme.contrastRatio(bubbleOwnInk, bubbleOwn) >= 4.5)
            assertTrue(BotBubbleTheme.contrastRatio(ink, bubblePeer) >= 4.5)
        }
    }

    @Test
    fun botEntryPointsPreserveTheirOwnRailTabAndBackAffordanceOnTablets() {
        for (tab in listOf(RootTab.FEED, RootTab.BOTS, RootTab.SESSIONS, RootTab.ACTIVITY)) {
            val chat = AppRoute.RoomChat("shared", sourceTab = tab, botId = "own")
            val routes = listOf(chat, AppRoute.RoomInspector("shared", chat),
                AppRoute.RunWatch("shared", "run", true, chat), AppRoute.HelperDetail("h", returnRoute = chat),
                AppRoute.HelperDetail("h", returnRoute = AppRoute.Main(tab)))
            for (route in routes) {
                assertEquals(tab, resolveNavigationRailTab(route, RootTab.ROOMS))
                assertEquals(FoldableShellKind.SINGLE_PANE, resolveFoldableShellKind(route, true))
            }
        }
        val settings = AppRoute.SettingsDetail(SettingsDetailSection.RULES, RootTab.PREFERENCES)
        assertEquals(RootTab.PREFERENCES, resolveNavigationRailTab(settings, RootTab.MORE))
        assertEquals(FoldableShellKind.SINGLE_PANE, resolveFoldableShellKind(settings, true))
        assertEquals(RootTab.FEED, resolveNavigationRailTab(AppRoute.LocalChat(AppRoute.Main()), RootTab.ROOMS))
    }

    @Test
    fun foldableShellKindAndRailTab_routeAllDestinationsConsistently() {
        listOf(RootTab.FEED, RootTab.BOTS, RootTab.SESSIONS, RootTab.ACTIVITY, RootTab.PREFERENCES).forEach {
            assertEquals(FoldableShellKind.SINGLE_PANE, resolveFoldableShellKind(AppRoute.Main(it), true))
            assertEquals(it, resolveNavigationRailTab(AppRoute.Main(it), RootTab.MORE))
        }
        assertEquals(RootTab.FEED,
            resolveNavigationRailTab(AppRoute.TerminalDetail("term", returnTab = RootTab.FEED), RootTab.MORE))
        assertEquals(FoldableShellKind.IMMERSIVE, resolveFoldableShellKind(AppRoute.Connect, true))
        assertEquals(FoldableShellKind.IMMERSIVE, resolveFoldableShellKind(AppRoute.Voice("r1", "Room", "a1"), true))
        assertEquals(FoldableShellKind.ROOMS_TWO_PANE, resolveFoldableShellKind(AppRoute.Main(RootTab.ROOMS), true))
        assertEquals(FoldableShellKind.ROOMS_TWO_PANE, resolveFoldableShellKind(AppRoute.RoomChat("r1"), true))
        assertEquals(FoldableShellKind.ROOMS_TWO_PANE, resolveFoldableShellKind(AppRoute.RoomInspector("r1"), true))
        assertEquals(FoldableShellKind.ROOMS_TWO_PANE, resolveFoldableShellKind(AppRoute.RunWatch("r1", "run1", fromChat = true), true))
        assertEquals(FoldableShellKind.LIVE_RUN_TWO_PANE, resolveFoldableShellKind(AppRoute.RunWatch("r1", "run1", fromChat = false), true))
        assertEquals(FoldableShellKind.MORE_TWO_PANE, resolveFoldableShellKind(AppRoute.Main(RootTab.MORE), true))
        assertEquals(FoldableShellKind.MORE_TWO_PANE, resolveFoldableShellKind(AppRoute.SettingsDetail(SettingsDetailSection.RULES), true))
        assertEquals(FoldableShellKind.TERMINALS_TWO_PANE, resolveFoldableShellKind(AppRoute.Terminals, true))
        assertEquals(FoldableShellKind.TERMINALS_TWO_PANE, resolveFoldableShellKind(AppRoute.TerminalDetail("term1"), true))
        assertEquals(
            FoldableShellKind.LIBRARY_DOC_TWO_PANE,
            resolveFoldableShellKind(AppRoute.DocumentReader("d1", "Doc", AppRoute.Main(RootTab.LIBRARY)), true),
        )
        assertEquals(
            FoldableShellKind.SINGLE_PANE,
            resolveFoldableShellKind(AppRoute.DocumentReader("d1", "Doc", AppRoute.RoomInspector("r1")), true),
        )
        assertEquals(FoldableShellKind.SINGLE_PANE, resolveFoldableShellKind(AppRoute.RoomChat("r1"), false))

        assertEquals(RootTab.ROOMS, resolveNavigationRailTab(AppRoute.RoomChat("r1"), RootTab.LIVE))
        assertEquals(RootTab.ROOMS, resolveNavigationRailTab(AppRoute.RunWatch("r1", "run1", fromChat = true), RootTab.LIVE))
        assertEquals(RootTab.LIVE, resolveNavigationRailTab(AppRoute.RunWatch("r1", "run1", fromChat = false), RootTab.ROOMS))
        assertEquals(RootTab.MORE, resolveNavigationRailTab(AppRoute.SettingsDetail(SettingsDetailSection.EDGE_AI), RootTab.ROOMS))
        assertEquals(RootTab.LIBRARY, resolveNavigationRailTab(AppRoute.Search(RootTab.LIBRARY, "foo"), RootTab.ROOMS))
        assertEquals(RootTab.ROOMS, resolveNavigationRailTab(AppRoute.DocumentReader("d1", "", AppRoute.RoomInspector("r1")), RootTab.LIBRARY))
    }

    @Test fun helpersKeepMoreSelectedOnTheRail() {
        for (route in listOf(AppRoute.Helpers, AppRoute.HelperDetail("helper"), AppRoute.ArchivedHelpers)) {
            assertEquals(RootTab.MORE, resolveNavigationRailTab(route, RootTab.ROOMS))
        }
    }

    @Test
    fun slice1OrcaTokens_meetContrastAndLightDarkOledParity() {
        assertEquals(Color(0xFFFFFFFF), TownLightColors.canvasChat)
        assertEquals(Color(0xFF07080A), TownDarkColors.canvasChat)
        assertEquals(Color(0xFFFFFFFF), TownLightColors.composerSurface)
        assertEquals(Color(0xFF191B20), TownDarkColors.composerSurface)
        assertEquals(Color(0xFF1A1A16), TownLightColors.composerSendBg)
        assertEquals(Color(0xFFFFFFFF), TownLightColors.composerSendInk)
        assertEquals(Color(0xFFFF6363), TownDarkColors.composerSendBg)
        assertEquals(Color(0xFF07080A), TownDarkColors.composerSendInk)

        val oled = OledThemePolicy.resolveTownColors(darkTheme = true, oledTrueBlackEnabled = true)
        assertEquals(Color(0xFF121216), oled.composerSurface)
        assertEquals(Color(0xFF262933), oled.composerBorder)

        for (palette in listOf(TownLightColors, TownDarkColors, oled)) {
            assertTrue(
                "Composer send contrast >= 4.5 (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(palette.composerSendInk, palette.composerSendBg) >= 4.5,
            )
            assertTrue(
                "needsYouInk contrast >= 4.5 on canvasFlush (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(palette.needsYouInk, palette.canvasFlush) >= 4.5,
            )
            assertTrue(
                "Composer input text contrast >= 7.0 (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(palette.ink, palette.composerSurface) >= 7.0,
            )
        }

        val spacing = TownSpacing()
        assertTrue(spacing.touchTarget >= 48.dp)
        assertEquals(40.dp, spacing.rowIconWell)
        assertEquals(68.dp, spacing.rowDividerWellInset)
    }

    @Test
    fun chatTimelineRhythm_separatesTurnsMoreWidelyThanGroupedMessages() {
        assertEquals(0.dp, ChatTimelineRhythm.topSpacing(isFirst = true, groupedWithPrevious = false))
        assertEquals(4.dp, ChatTimelineRhythm.topSpacing(isFirst = false, groupedWithPrevious = true))
        assertEquals(16.dp, ChatTimelineRhythm.topSpacing(isFirst = false, groupedWithPrevious = false))
        assertTrue(ChatTimelineRhythm.turnGap > ChatTimelineRhythm.groupedGap)
    }

    @Test
    fun timestampInk_meetsWcagAAAcrossLightDarkAndOled() {
        val oled = OledThemePolicy.resolveTownColors(darkTheme = true, oledTrueBlackEnabled = true)
        val cases = listOf(
            "Light" to (TownLightColors.inkMuted to listOf(
                TownLightColors.canvasFlush, // #FDFDFC
                Color(0xFFF8F8F6),
                TownLightColors.canvasChat, // #FFFFFF
                TownLightColors.rowPressed,
            )),
            "Dark" to (TownDarkColors.inkMuted to listOf(
                TownDarkColors.canvasFlush, // #07080A
                TownDarkColors.sidebar, // #0D0E11
                TownDarkColors.surface, // #121316
                TownDarkColors.rowPressed,
            )),
            "OLED" to (oled.inkMuted to listOf(
                oled.canvasFlush, // #000000
                oled.surface, // #0A0A0D
                oled.rowPressed,
            )),
        )
        for ((label, pair) in cases) {
            val (ink, surfaces) = pair
            for (surface in surfaces) {
                val ratio = BotBubbleTheme.contrastRatio(ink, surface)
                assertTrue("$label timestamp ink $ink on $surface has contrast $ratio (< 4.5)", ratio >= 4.5)
            }
        }
        assertTrue(TownLightColors.rowPressed != TownLightColors.canvasFlush)
        assertTrue(TownDarkColors.rowPressed != TownDarkColors.canvasFlush)
        assertTrue(oled.rowPressed != oled.canvasFlush)
    }

    @Test
    fun composerPrimaryAction_resolvesExclusiveVoiceSendAndStopStates() {
        val stopModes = setOf(
            ComposerPrimaryActionMode.STOP_IDLE,
            ComposerPrimaryActionMode.STOPPING,
            ComposerPrimaryActionMode.STOP_RETRY,
        )
        val sendOrVoiceModes = setOf(
            ComposerPrimaryActionMode.SEND,
            ComposerPrimaryActionMode.VOICE,
        )

        // Without stop control, trailing slot switches strictly between VOICE and SEND.
        assertEquals(
            ComposerPrimaryActionMode.VOICE,
            resolveComposerPrimaryAction(canSend = false, hasStopControl = false, stopPhase = null),
        )
        assertEquals(
            ComposerPrimaryActionMode.SEND,
            resolveComposerPrimaryAction(canSend = true, hasStopControl = false, stopPhase = null),
        )

        // With active stop control (bare onStop or active RunStopPhase), Stop exclusively replaces Send/Voice.
        for (canSend in listOf(false, true)) {
            val bareStop = resolveComposerPrimaryAction(canSend = canSend, hasStopControl = true, stopPhase = null)
            assertEquals(ComposerPrimaryActionMode.STOP_IDLE, bareStop)
            assertTrue(bareStop in stopModes)
            assertFalse(bareStop in sendOrVoiceModes)

            val idleStop = resolveComposerPrimaryAction(canSend = canSend, hasStopControl = true, stopPhase = RunStopPhase.IDLE)
            assertEquals(ComposerPrimaryActionMode.STOP_IDLE, idleStop)
            assertTrue(idleStop in stopModes)

            val stopping = resolveComposerPrimaryAction(canSend = canSend, hasStopControl = true, stopPhase = RunStopPhase.STOPPING)
            assertEquals(ComposerPrimaryActionMode.STOPPING, stopping)
            assertTrue(stopping in stopModes)

            val retry = resolveComposerPrimaryAction(canSend = canSend, hasStopControl = true, stopPhase = RunStopPhase.RETRY_REQUIRED)
            assertEquals(ComposerPrimaryActionMode.STOP_RETRY, retry)
            assertTrue(retry in stopModes)

            // Once STOPPED, trailing slot cleanly returns exclusively to SEND or VOICE.
            val afterStopped = resolveComposerPrimaryAction(canSend = canSend, hasStopControl = true, stopPhase = RunStopPhase.STOPPED)
            assertEquals(if (canSend) ComposerPrimaryActionMode.SEND else ComposerPrimaryActionMode.VOICE, afterStopped)
            assertTrue(afterStopped in sendOrVoiceModes)
            assertFalse(afterStopped in stopModes)
        }
    }

    @Test
    fun slice2BottomTabPresentation_resolvesRestrainedAttentionAndNeutralBadges() {
        val botsActive = resolveBottomTabPresentation(RootTab.BOTS, waitingBots = 2, unreadRooms = 5)
        assertEquals(BottomTabBadgeTone.ATTENTION, botsActive.tone)
        assertEquals("2", botsActive.displayCount)

        val botsOverflow = resolveBottomTabPresentation(RootTab.BOTS, waitingBots = 140, unreadRooms = 0)
        assertEquals(BottomTabBadgeTone.ATTENTION, botsOverflow.tone)
        assertEquals("99+", botsOverflow.displayCount)

        val activityActive = resolveBottomTabPresentation(RootTab.ACTIVITY, waitingBots = 2, unreadRooms = 3)
        assertEquals(BottomTabBadgeTone.NEUTRAL, activityActive.tone)
        assertEquals("3", activityActive.displayCount)

        val zeroBots = resolveBottomTabPresentation(RootTab.BOTS, waitingBots = 0, unreadRooms = 4)
        assertEquals(BottomTabBadgeTone.NONE, zeroBots.tone)
        assertEquals("", zeroBots.displayCount)

        val negativeGuard = resolveBottomTabPresentation(RootTab.ACTIVITY, waitingBots = -3, unreadRooms = -1)
        assertEquals(BottomTabBadgeTone.NONE, negativeGuard.tone)
        assertEquals("", formatCompactBadgeCount(0))
        assertEquals("99", formatCompactBadgeCount(99))
        assertEquals("99+", formatCompactBadgeCount(100))
        assertEquals("99+", formatCompactBadgeCount(250))

        for (tab in listOf(RootTab.FEED, RootTab.SESSIONS, RootTab.MORE)) {
            val pres = resolveBottomTabPresentation(tab, waitingBots = 4, unreadRooms = 7)
            assertEquals(BottomTabBadgeTone.NONE, pres.tone)
        }
    }

    @Test
    fun slice2BottomNavAndPills_meetWcagAAContrastAcrossLightDarkAndOled() {
        val oled = OledThemePolicy.resolveTownColors(darkTheme = true, oledTrueBlackEnabled = true)
        for (palette in listOf(TownLightColors, TownDarkColors, oled)) {
            assertTrue(
                "Inactive tab inkMuted contrast >= 4.5 on canvasFlush (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(palette.bottomTabLabel(false), palette.canvasFlush) >= 4.5,
            )
            assertTrue(
                "Active tab ink contrast >= 7.0 on muted pill (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(palette.bottomTabLabel(true), palette.muted) >= 7.0,
            )
            assertTrue(
                "needsYouInk contrast >= 4.5 on card surface (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(palette.needsYouInk, palette.surface) >= 4.5,
            )
            assertTrue(
                "Neutral badge onPrimary contrast >= 7.0 on ink (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(palette.onPrimary, palette.ink) >= 7.0,
            )
            val (destBg, destFg) = solidDestructiveButtonColors(palette)
            assertEquals(palette.danger, destBg)
            assertEquals(if (palette.isDark) palette.onPrimary else palette.onFill, destFg)
            assertTrue(
                "Solid destructive sheet CTA contrast >= 6.0 (isDark=${palette.isDark})",
                BotBubbleTheme.contrastRatio(destFg, destBg) >= 6.0,
            )
        }
        assertEquals(TownLightColors.danger to TownLightColors.onFill, solidDestructiveButtonColors(TownLightColors))
        assertEquals(TownDarkColors.danger to TownDarkColors.onPrimary, solidDestructiveButtonColors(TownDarkColors))
        assertEquals(oled.danger to oled.onPrimary, solidDestructiveButtonColors(oled))
        assertTrue(TownSpacing().touchTarget >= 48.dp)
    }

    @Test
    fun slice2DecisionAndApprovalSheetStates_areMutuallyExclusive() {
        // Non-pending or non-renderable cards always resolve to RESOLVED regardless of transient flags.
        for (submitting in listOf(false, true)) {
            for (armed in listOf(false, true)) {
                assertEquals(
                    DecisionActionState.RESOLVED,
                    resolveDecisionActionState(isPending = false, isRenderable = true, isSubmitting = submitting, isArmedTwoStep = armed),
                )
                assertEquals(
                    DecisionActionState.RESOLVED,
                    resolveDecisionActionState(isPending = true, isRenderable = false, isSubmitting = submitting, isArmedTwoStep = armed),
                )
            }
            assertEquals(
                SingleStepDecisionActionState.RESOLVED,
                resolveSingleStepDecisionActionState(isPending = false, isRenderable = true, isSubmitting = submitting),
            )
            assertEquals(
                SingleStepDecisionActionState.RESOLVED,
                resolveSingleStepDecisionActionState(isPending = true, isRenderable = false, isSubmitting = submitting),
            )
        }

        // Full two-step success lifecycle: READY -> arm -> ARMED_CONFIRMATION -> submit (armed preserved)
        // -> SUBMITTING_ARMED_CONFIRMATION -> settle resolved -> RESOLVED.
        val ready = resolveDecisionActionState(isPending = true, isRenderable = true, isSubmitting = false, isArmedTwoStep = false)
        assertEquals(DecisionActionState.READY, ready)

        val armed = resolveDecisionActionState(isPending = true, isRenderable = true, isSubmitting = false, isArmedTwoStep = true)
        assertEquals(DecisionActionState.ARMED_CONFIRMATION, armed)

        val submittingArmed = resolveDecisionActionState(isPending = true, isRenderable = true, isSubmitting = true, isArmedTwoStep = true)
        assertEquals(DecisionActionState.SUBMITTING_ARMED_CONFIRMATION, submittingArmed)
        assertTrue(submittingArmed != DecisionActionState.READY && submittingArmed != DecisionActionState.SUBMITTING)

        val settledSuccess = resolveDecisionActionState(isPending = false, isRenderable = true, isSubmitting = false, isArmedTwoStep = false)
        assertEquals(DecisionActionState.RESOLVED, settledSuccess)

        // Full two-step error lifecycle: SUBMITTING_ARMED_CONFIRMATION -> settle error -> READY.
        val settledError = resolveDecisionActionState(isPending = true, isRenderable = true, isSubmitting = false, isArmedTwoStep = false)
        assertEquals(DecisionActionState.READY, settledError)

        // Unarmed single-step Deny lifecycle on CliActionConfirmation: READY -> SUBMITTING -> RESOLVED / READY.
        val submittingUnarmed = resolveDecisionActionState(isPending = true, isRenderable = true, isSubmitting = true, isArmedTwoStep = false)
        assertEquals(DecisionActionState.SUBMITTING, submittingUnarmed)
        assertEquals(
            DecisionActionState.RESOLVED,
            resolveDecisionActionState(isPending = false, isRenderable = true, isSubmitting = false, isArmedTwoStep = false),
        )

        // Single-step ApproveDenyActionBar resolver: READY / SUBMITTING / RESOLVED.
        assertEquals(
            SingleStepDecisionActionState.READY,
            resolveSingleStepDecisionActionState(isPending = true, isRenderable = true, isSubmitting = false),
        )
        assertEquals(
            SingleStepDecisionActionState.SUBMITTING,
            resolveSingleStepDecisionActionState(isPending = true, isRenderable = true, isSubmitting = true),
        )
        assertEquals(
            SingleStepDecisionActionState.RESOLVED,
            resolveSingleStepDecisionActionState(isPending = false, isRenderable = true, isSubmitting = false),
        )

        // Approval confirmation sheet action states.
        assertEquals(ApprovalSheetActionState.CONFIRM_PRIMARY, resolveApprovalSheetActionState(destructive = false, loading = false))
        assertEquals(ApprovalSheetActionState.CONFIRM_DESTRUCTIVE, resolveApprovalSheetActionState(destructive = true, loading = false))
        assertEquals(ApprovalSheetActionState.SUBMITTING, resolveApprovalSheetActionState(destructive = false, loading = true))
        assertEquals(ApprovalSheetActionState.SUBMITTING, resolveApprovalSheetActionState(destructive = true, loading = true))
    }

    @Test
    fun slice2LiveQueuePresentation_resolvesMutuallyExclusiveStateAndAction() {
        val activeRun = resolveLiveRunQueuePresentation(status = "running", isActive = true, canManualResume = false)
        assertEquals(LiveQueueVisualState.ACTIVE, activeRun.state)
        assertEquals(LiveQueuePrimaryAction.STOP, activeRun.primaryAction)

        val interruptedResumable = resolveLiveRunQueuePresentation(status = "failed", isActive = false, canManualResume = true)
        assertEquals(LiveQueueVisualState.BLOCKED, interruptedResumable.state)
        assertEquals(LiveQueuePrimaryAction.RESUME, interruptedResumable.primaryAction)
        assertEquals(
            R.string.runwatch_recovery_resume,
            resolveLiveRunActionLabelRes(interruptedResumable.primaryAction, isCapExhausted = false, isResuming = false),
        )
        assertEquals(
            R.string.runwatch_recovery_resume_anyway,
            resolveLiveRunActionLabelRes(interruptedResumable.primaryAction, isCapExhausted = true, isResuming = false),
        )
        assertEquals(
            R.string.runwatch_recovery_resuming,
            resolveLiveRunActionLabelRes(interruptedResumable.primaryAction, isCapExhausted = false, isResuming = true),
        )
        assertEquals(
            R.string.runwatch_live_stop,
            resolveLiveRunActionLabelRes(LiveQueuePrimaryAction.STOP, isCapExhausted = false, isResuming = false),
        )
        assertEquals(
            R.string.runwatch_live_watch,
            resolveLiveRunActionLabelRes(LiveQueuePrimaryAction.WATCH, isCapExhausted = false, isResuming = false),
        )

        val completedRun = resolveLiveRunQueuePresentation(status = "completed", isActive = false, canManualResume = false)
        assertEquals(LiveQueueVisualState.COMPLETED, completedRun.state)
        assertEquals(LiveQueuePrimaryAction.WATCH, completedRun.primaryAction)

        val waitingRun = resolveLiveRunQueuePresentation(status = "waiting", isActive = false, canManualResume = false)
        assertEquals(LiveQueueVisualState.WAITING, waitingRun.state)
        assertEquals(LiveQueuePrimaryAction.WATCH, waitingRun.primaryAction)

        val waitingTaskWithSource = resolveLiveTaskQueuePresentation(isWaitingForApproval = true, hasSourceAnchor = true, canStop = true)
        assertEquals(LiveQueueVisualState.WAITING, waitingTaskWithSource.state)
        assertEquals(LiveQueuePrimaryAction.OPEN_SOURCE, waitingTaskWithSource.primaryAction)

        val runningTaskStoppable = resolveLiveTaskQueuePresentation(isWaitingForApproval = false, hasSourceAnchor = true, canStop = true)
        assertEquals(LiveQueueVisualState.ACTIVE, runningTaskStoppable.state)
        assertEquals(LiveQueuePrimaryAction.STOP, runningTaskStoppable.primaryAction)

        val runningTaskReadOnly = resolveLiveTaskQueuePresentation(isWaitingForApproval = false, hasSourceAnchor = false, canStop = false)
        assertEquals(LiveQueueVisualState.ACTIVE, runningTaskReadOnly.state)
        assertEquals(LiveQueuePrimaryAction.WATCH, runningTaskReadOnly.primaryAction)
    }
}

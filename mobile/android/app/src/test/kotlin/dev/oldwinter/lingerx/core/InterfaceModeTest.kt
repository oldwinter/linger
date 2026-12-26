package dev.oldwinter.lingerx.core

import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsModifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import dev.oldwinter.lingerx.ui.components.interfaceLayoutCardSemantics
import dev.oldwinter.lingerx.ui.components.interfaceLayoutPillSemantics
import dev.oldwinter.lingerx.ui.screens.resolveLiveApprovalsEmptyActions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate

class InterfaceModeTest {
    private val day = LocalDate.of(2026, 1, 2).toEpochDay()
    private val routine = AdvancedAction.ROUTINE
    private val terminal = AdvancedAction.TERMINAL
    private val jury = AdvancedAction.JURY
    private val studio = HostProfileDto(id = "studio", accountId = "alex", tenantId = "one")
    private val paired = CoreScopeDto(phase = "connected", activeHost = studio, tenantId = "one")

    @Test
    fun freshInstallAndUpgradeHonorManualChoiceAfterRestart() {
        assertEquals(InterfaceMode.SIMPLE, ModeHistory().mode)
        val upgraded = ModeHistory(upgraded = true)
        assertEquals(InterfaceMode.EXPERT, upgraded.mode)
        var disk = ""
        val session = ModeSession("device", upgraded) { disk = CoreBridgeJson.encodeToString(it) }
        session.choose(InterfaceMode.SIMPLE)
        val restored = CoreBridgeJson.decodeFromString<ModeHistory>(disk)
        assertEquals(InterfaceMode.SIMPLE, restored.mode)
        assertFalse(restored.eligible)
        session.choose(InterfaceMode.EXPERT)
        assertEquals(InterfaceMode.EXPERT, CoreBridgeJson.decodeFromString<ModeHistory>(disk).mode)
    }

    @Test
    fun zeroMigrationLegacySharedPreferencesJsonDeserialization() {
        // Legacy persisted JSON payloads stored under SharedPreferences("interface_modes_v1")
        // with raw enum names "SIMPLE" / "EXPERT" and historical graduation fields must decode cleanly.
        val legacySimpleJson =
            """{"choice":"SIMPLE","upgraded":false,"activeDays":[20450,20451,20452,20453,20454],"operations":{"20454":3},"lastAction":"TERMINAL","explored":false,"prompted":false}"""
        val decodedSimple = CoreBridgeJson.decodeFromString<ModeHistory>(legacySimpleJson)
        assertEquals(InterfaceMode.SIMPLE, decodedSimple.mode)
        val simpleSession = ModeSession("device", decodedSimple, { day }) {}
        assertEquals(InterfaceLayoutPolicy.EVERYDAY, simpleSession.policy)
        assertNull(simpleSession.invitation())
        assertFalse(simpleSession.canShowGraduationPrompt)
        assertFalse(simpleSession.canShowPreviewBanner)

        val legacyExpertJson =
            """{"choice":"EXPERT","upgraded":true,"activeDays":[],"operations":{},"explored":true,"prompted":true}"""
        val decodedExpert = CoreBridgeJson.decodeFromString<ModeHistory>(legacyExpertJson)
        assertEquals(InterfaceMode.EXPERT, decodedExpert.mode)
        val expertSession = ModeSession("device", decodedExpert, { day }) {}
        assertEquals(InterfaceLayoutPolicy.ENGINEERING, expertSession.policy)
    }

    @Test
    fun declarativeLayoutPolicyCapabilities() {
        val everyday = InterfaceLayoutPolicy.resolve(InterfaceMode.SIMPLE)
        assertEquals(InterfaceMode.SIMPLE, everyday.mode)
        assertEquals(InterfaceLayoutKind.EVERYDAY, everyday.layoutKind)
        assertTrue(everyday.isEveryday)
        assertFalse(everyday.isEngineering)
        assertFalse(everyday.showTerminals)
        assertFalse(everyday.showWorkspaceBrowser)
        assertFalse(everyday.showChatStatusTelemetry)
        assertFalse(everyday.showContextTelemetryMenu)
        assertFalse(everyday.showHardwareTelemetry)
        assertFalse(everyday.showRawCodeDiffs)
        assertFalse(everyday.showRawCliToolTraces)
        assertTrue(everyday.simplifyApprovalCards)
        assertTrue(everyday.showLibraryAndAutomations)
        assertTrue(everyday.showPendingApprovals)
        assertFalse(everyday.showGraduationPrompts)
        assertFalse(everyday.showPreviewBanner)

        val engineering = InterfaceLayoutPolicy.resolve(InterfaceMode.EXPERT)
        assertEquals(InterfaceMode.EXPERT, engineering.mode)
        assertEquals(InterfaceLayoutKind.ENGINEERING, engineering.layoutKind)
        assertTrue(engineering.isEngineering)
        assertFalse(engineering.isEveryday)
        assertTrue(engineering.showTerminals)
        assertTrue(engineering.showWorkspaceBrowser)
        assertTrue(engineering.showChatStatusTelemetry)
        assertTrue(engineering.showContextTelemetryMenu)
        assertTrue(engineering.showHardwareTelemetry)
        assertTrue(engineering.showRawCodeDiffs)
        assertTrue(engineering.showRawCliToolTraces)
        assertFalse(engineering.simplifyApprovalCards)
        assertTrue(engineering.showLibraryAndAutomations)
        assertTrue(engineering.showPendingApprovals)
        assertFalse(engineering.showGraduationPrompts)
        assertFalse(engineering.showPreviewBanner)
    }

    @Test
    fun symmetricHotSwitchPersistsDirectlyAndNeverActivatesPreviewOrGraduation() {
        var disk = ModeHistory()
        var saves = 0
        val session = ModeSession("phone", disk, { day }) {
            disk = it
            saves++
        }
        assertEquals(InterfaceMode.SIMPLE, session.effectiveMode)
        assertEquals(InterfaceLayoutPolicy.EVERYDAY, session.policy)
        assertFalse(session.preview)
        assertFalse(session.canShowPreviewBanner)
        assertFalse(session.canShowGraduationPrompt)

        // Toggle Everyday -> Engineering
        assertEquals(InterfaceMode.EXPERT, session.toggleMode())
        assertEquals(InterfaceMode.EXPERT, session.effectiveMode)
        assertEquals(InterfaceLayoutPolicy.ENGINEERING, session.policy)
        assertEquals(InterfaceMode.EXPERT, disk.mode)
        assertFalse(session.preview)
        assertEquals(1, saves)

        // Toggle Engineering -> Everyday
        assertEquals(InterfaceMode.SIMPLE, session.toggleMode())
        assertEquals(InterfaceMode.SIMPLE, session.effectiveMode)
        assertEquals(InterfaceLayoutPolicy.EVERYDAY, session.policy)
        assertEquals(InterfaceMode.SIMPLE, disk.mode)
        assertFalse(session.preview)
        assertEquals(2, saves)
    }

    @Test
    fun graduationExamPromptsRemainSuppressedEvenAfterHeavyUsage() {
        var history = ModeHistory()
        repeat(6) { idx ->
            history = history.active(day + idx).completed(day + idx, terminal)
        }
        val session = ModeSession("phone", history, { day + 5 }) {}
        assertNull(session.invitation())
        assertFalse(session.canShowGraduationPrompt)
        assertFalse(session.canShowPreviewBanner)
        assertFalse(session.preview)
    }

    @Test
    fun upgradeIncludesExistingAccountsOnlyAndSupportsOldHostProfiles() {
        val next = studio.copy(id = "office", accountId = "sam")
        val legacy = legacyOwners(listOf(studio, next, HostProfileDto(id = "old")))
        assertTrue(paired.modeAccount() in legacy)
        assertTrue(paired.copy(activeHost = next).modeAccount() in legacy)
        assertFalse(paired.copy(activeHost = next.copy(accountId = "new")).modeAccount() in legacy)
        assertTrue(localKey("host", "old") in legacy)
        assertEquals(setOf("first"), legacyOwners(emptyList()))
    }

    @Test
    fun reconnectWithNoLiveIdentityKeepsOwnerAndDraftButSeparateTargetsDoNotShareDrafts() {
        val identity = CurrentIdentityDto(account = AccountRefDto("alex"))
        val online = paired.copy(identity = identity)
        val offline = paired.copy(online = false, identity = null, phase = "reconnecting", tenantId = null)
        val otherHost = paired.copy(activeHost = studio.copy(id = "other"))
        val otherAccount = paired.copy(identity = CurrentIdentityDto(account = AccountRefDto("sam")))
        fun draft(core: CoreScopeDto) = draftKey(core.draftTarget(core.modeAccount()!!), "room")
        assertEquals(draft(online), draft(offline))
        assertEquals(online.modeAccount(), otherHost.modeAccount())
        assertNotEquals(draft(online), draft(otherHost))
        assertNotEquals(online.modeAccount(), otherAccount.modeAccount())
        assertNotEquals(draft(online), draft(otherAccount))
        assertNotEquals(draft(online), draft(online.copy(tenantId = "two")))
        assertNull(CoreScopeDto().modeAccount())
    }

    @Test
    fun repeatedEventsCountOnceAndNeverCreditAnAttachOrBlockedReply() {
        val session = ModeSession("phone", ModeHistory(), { day }) {}
        val receipt = ActionReceipt { session.completed(terminal) }
        repeat(10) { receipt.success() }
        assertEquals(1, session.history.operations[day])
        repeat(10) { session.completed(terminal) }
        assertNull(session.invitation())
        assertEquals(3, session.history.operations[day])
        assertTrue(terminalAction("terminals.sendPrompt", false))
        assertTrue(terminalAction("terminals.launch", false))
        assertFalse(terminalAction("terminals.sendPrompt", true))
        for (event in listOf("terminals.read", "terminals.attach", "terminals.output", "host.connect",
            "snapshot.changed", "rooms.sendMessage", "rooms.decide", "work.routine.list")) {
            assertFalse(terminalAction(event, false))
        }
    }

    @Test
    fun terminalCreditRequiresACreatedTerminalOrConfirmedDelivery() {
        fun result(json: String) = ActionResponseDto(ok = true, data = CoreBridgeJson.parseToJsonElement(json))
        val launch = "terminals.launch"
        val prompt = "terminals.sendPrompt"
        val launched = result("""{"terminal":{"address":"terminal-1"}}""")
        assertTrue(launched.confirmsTerminalAction(launch))
        assertFalse(launched.copy(ok = false).confirmsTerminalAction(launch))
        assertFalse(launched.copy(data = null).confirmsTerminalAction(launch))
        assertFalse(result("""{"terminal":{}}""").confirmsTerminalAction(launch))
        assertFalse(result("""{"sent":false}""").confirmsTerminalAction(prompt))
        assertFalse(result("""{"sent":true,"demo":true}""").confirmsTerminalAction(prompt))
        assertTrue(result("""{"sent":true}""").confirmsTerminalAction(prompt))
        assertFalse(result("""{"sent":true}""").confirmsTerminalAction("terminals.attach"))
    }

    @Test
    fun onlySuccessfulRoutineMutationsCountEvenWithDirtyScopeRefresh() = runBlocking {
        var ok = false
        var count = 0
        val gateway = object : WorkCoreGateway {
            override val isActive = true
            override fun dispatch(type: String, payload: JsonElement?) =
                ActionResponseDto(ok = ok, data = CoreBridgeJson.parseToJsonElement("""{"routine":{"id":"r","revision":2}}"""))
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            beginRoutine = { ActionReceipt { count++ } },
        )
        val item = RoutineRecordDto(id = "r")
        controller.toggleRoutineEnabled(item, false)
        assertEquals(0, count)
        ok = true
        controller.refreshRoutines()
        controller.onDirty(listOf("work"))
        assertEquals(0, count)
        controller.toggleRoutineEnabled(item, false)
        controller.runRoutineNow(item, "done")
        controller.deleteRoutine(item, "deleted")
        assertEquals(3, count)
    }

    @Test
    fun stableDestinationsAndLegacyLinksInBothModes() {
        assertEquals(listOf(RootTab.FEED, RootTab.BOTS, RootTab.SESSIONS, RootTab.ACTIVITY, RootTab.MORE), rootDestinations)
        assertEquals(listOf(RootTab.ROOMS, RootTab.LIVE, RootTab.WORK, RootTab.LIBRARY, RootTab.MORE),
            (0..4).map { RootTab.fromIndex(it) })
        RootTab.entries.forEach { active ->
            assertTrue(active.navigationTab in rootDestinations)
            assertTrue(active.index in 0..4)
        }
        assertEquals(AppRoute.Main(RootTab.FEED), LingerUiState().route)
    }

    @Test
    fun everydayModeExcludesBlockedTerminalsFromOverviewAndPendingCount() {
        val term = BlockedTerminalDto(
            id = "term_1",
            address = "herdr://term_1",
            computerId = "comp_1",
            computerName = "Studio Mac",
            name = "Gradle build",
            snoozed = false,
        )
        val liveOnlyTerminal = LiveScopeDto(
            blockedTerminals = listOf(term),
            needsYouAvailable = true,
            needsYouCounts = NeedsYouInboxCountsDto(needsYou = 1),
        )
        val everydayProjection = dev.oldwinter.lingerx.ui.screens.projectLiveOverview(
            scope = liveOnlyTerminal,
            includeTerminals = false,
        )
        assertTrue(everydayProjection.terminals.isEmpty())
        assertEquals(0, everydayProjection.needs)
        assertTrue(everydayProjection.isEmpty)

        val engineeringProjection = dev.oldwinter.lingerx.ui.screens.projectLiveOverview(
            scope = liveOnlyTerminal,
            includeTerminals = true,
        )
        assertEquals(1, engineeringProjection.terminals.size)
        assertEquals(1, engineeringProjection.needs)
        assertFalse(engineeringProjection.isEmpty)

        val stateWithTerminalAndDecision = LingerUiState(
            core = paired.copy(
                pendingDecisionCount = 1,
                blockedTerminalCount = 2,
                needsYouAvailable = true,
                needsYouCounts = NeedsYouInboxCountsDto(needsYou = 3),
            ),
            liveScope = liveOnlyTerminal.copy(
                pendingDecisions = listOf(PendingDecisionDto(roomId = "room_1")),
                needsYouCounts = NeedsYouInboxCountsDto(needsYou = 3),
            ),
        )
        assertEquals(1, stateWithTerminalAndDecision.pendingCount(includeTerminals = false))
        assertEquals(3, stateWithTerminalAndDecision.pendingCount(includeTerminals = true))
    }

    @Test
    fun everydayRuntimePermissionDetailsTrimWhitespaceAndRenderCwdIndependently() {
        // (a) Empty/whitespace input + non-empty cwd renders cwd independently.
        val cwdOnly = DecisionCardPayload.RuntimePermission(
            kind = "shell",
            tool = "  ",
            title = "Run check",
            rationale = "",
            input = "   \n  ",
            cwd = "  /workspace/mobile  ",
            patch = null,
        )
        val cwdDetails = cwdOnly.everydayDetails
        assertTrue(cwdDetails.hasTechnicalDetails)
        assertTrue(cwdDetails.hasCommandOrCwdBox)
        assertEquals("", cwdDetails.input)
        assertEquals("/workspace/mobile", cwdDetails.cwd)
        assertEquals("", cwdDetails.tool)
        assertFalse(cwdDetails.isFileChangeSummary)

        // (b) Whitespace-only tool/input/cwd/patch/rationale hides View details cleanly.
        val whitespaceOnly = DecisionCardPayload.RuntimePermission(
            kind = "shell",
            tool = " \t\n ",
            title = "Run check",
            rationale = "  \n ",
            input = "   \n\t  ",
            cwd = " \t ",
            patch = "   \n ",
        )
        val emptyDetails = whitespaceOnly.everydayDetails
        assertFalse(emptyDetails.hasTechnicalDetails)
        assertFalse(emptyDetails.hasCommandOrCwdBox)
        assertFalse(emptyDetails.isFileChangeSummary)
        assertFalse(whitespaceOnly.hasExpandableDetails)
    }

    @Test
    fun interfaceLayoutSemanticsPlacesClickableOutsideClearAndSetSemantics() {
        var cardClicks = 0
        val selectedCardModifier = Modifier.interfaceLayoutCardSemantics(
            title = "Everyday Mode",
            summary = "Calm workspace",
            isSelected = true,
            currentBadgeLabel = "Current",
            onClick = { cardClicks++ },
        )
        val cardElements = selectedCardModifier.foldIn(mutableListOf<Modifier.Element>()) { acc, el ->
            acc.apply { add(el) }
        }
        val cardClickableIdx = cardElements.indexOfFirst { it::class.simpleName?.contains("Clickable") == true }
        val cardClearIdx = cardElements.indexOfFirst { it is SemanticsModifier }
        assertTrue("Expected Clickable modifier element in card chain: $cardElements", cardClickableIdx >= 0)
        assertTrue("Expected ClearAndSetSemantics modifier element in card chain: $cardElements", cardClearIdx >= 0)
        assertTrue(
            "Clickable ($cardClickableIdx) must precede ClearAndSetSemantics ($cardClearIdx) so OnClick/RequestFocus stay exposed",
            cardClickableIdx < cardClearIdx,
        )
        val selectedCardConfig = (cardElements[cardClearIdx] as SemanticsModifier).semanticsConfiguration
        assertTrue(selectedCardConfig.isClearingSemantics)
        assertEquals(Role.RadioButton, selectedCardConfig.getOrNull(SemanticsProperties.Role))
        assertEquals(true, selectedCardConfig.getOrNull(SemanticsProperties.Selected))
        assertEquals("Current", selectedCardConfig.getOrNull(SemanticsProperties.StateDescription))
        assertEquals(listOf("Everyday Mode. Calm workspace"), selectedCardConfig.getOrNull(SemanticsProperties.ContentDescription))

        val unselectedCardModifier = Modifier.interfaceLayoutCardSemantics(
            title = "Engineering Mode",
            summary = "Full workspace",
            isSelected = false,
            currentBadgeLabel = "Current",
            onClick = {},
        )
        val unselectedCardConfig = unselectedCardModifier
            .foldIn(mutableListOf<Modifier.Element>()) { acc, el -> acc.apply { add(el) } }
            .filterIsInstance<SemanticsModifier>()
            .single()
            .semanticsConfiguration
        assertTrue(unselectedCardConfig.isClearingSemantics)
        assertEquals(false, unselectedCardConfig.getOrNull(SemanticsProperties.Selected))
        assertNull(unselectedCardConfig.getOrNull(SemanticsProperties.StateDescription))

        var pillClicks = 0
        val pillModifier = Modifier.interfaceLayoutPillSemantics(
            shortLabel = "Everyday",
            switchA11y = "Switch to Engineering Mode",
            onClick = { pillClicks++ },
        )
        val pillElements = pillModifier.foldIn(mutableListOf<Modifier.Element>()) { acc, el ->
            acc.apply { add(el) }
        }
        val pillClickableIdx = pillElements.indexOfFirst { it::class.simpleName?.contains("Clickable") == true }
        val pillClearIdx = pillElements.indexOfFirst { it is SemanticsModifier }
        assertTrue("Expected Clickable modifier element in pill chain: $pillElements", pillClickableIdx >= 0)
        assertTrue("Expected ClearAndSetSemantics modifier element in pill chain: $pillElements", pillClearIdx >= 0)
        assertTrue(
            "Clickable ($pillClickableIdx) must precede ClearAndSetSemantics ($pillClearIdx) so OnClick/RequestFocus stay exposed",
            pillClickableIdx < pillClearIdx,
        )
        val pillConfig = (pillElements[pillClearIdx] as SemanticsModifier).semanticsConfiguration
        assertTrue(pillConfig.isClearingSemantics)
        assertEquals(Role.Button, pillConfig.getOrNull(SemanticsProperties.Role))
        assertEquals("Everyday", pillConfig.getOrNull(SemanticsProperties.StateDescription))
        assertEquals(listOf("Switch to Engineering Mode"), pillConfig.getOrNull(SemanticsProperties.ContentDescription))
        assertEquals(0, cardClicks)
        assertEquals(0, pillClicks)
    }

    @Test
    fun liveApprovalsEmptyAndSnoozedClearHideOpenAllTerminalsInEverydayMode() {
        // Empty inbox state: Everyday Mode hides "Open all terminals", Engineering Mode shows it.
        val everydayEmpty = resolveLiveApprovalsEmptyActions(
            showTerminals = InterfaceLayoutPolicy.resolve(InterfaceMode.SIMPLE).showTerminals,
            isEmpty = true,
            visibleDecisionsCount = 0,
            visibleTerminalsCount = 0,
            snoozedCount = 0,
        )
        assertFalse(everydayEmpty.showEmptyOpenAllTerminalsAction)
        assertFalse(everydayEmpty.showSnoozedClearOpenAllTerminalsAction)

        val engineeringEmpty = resolveLiveApprovalsEmptyActions(
            showTerminals = InterfaceLayoutPolicy.resolve(InterfaceMode.EXPERT).showTerminals,
            isEmpty = true,
            visibleDecisionsCount = 0,
            visibleTerminalsCount = 0,
            snoozedCount = 0,
        )
        assertTrue(engineeringEmpty.showEmptyOpenAllTerminalsAction)
        assertFalse(engineeringEmpty.showSnoozedClearOpenAllTerminalsAction)

        // Snoozed-only state ("live_clear"): Everyday Mode hides CTA, Engineering Mode preserves it.
        val everydaySnoozed = resolveLiveApprovalsEmptyActions(
            showTerminals = InterfaceLayoutPolicy.resolve(InterfaceMode.SIMPLE).showTerminals,
            isEmpty = false,
            visibleDecisionsCount = 0,
            visibleTerminalsCount = 0,
            snoozedCount = 1,
        )
        assertFalse(everydaySnoozed.showEmptyOpenAllTerminalsAction)
        assertFalse(everydaySnoozed.showSnoozedClearOpenAllTerminalsAction)

        val engineeringSnoozed = resolveLiveApprovalsEmptyActions(
            showTerminals = InterfaceLayoutPolicy.resolve(InterfaceMode.EXPERT).showTerminals,
            isEmpty = false,
            visibleDecisionsCount = 0,
            visibleTerminalsCount = 0,
            snoozedCount = 1,
        )
        assertFalse(engineeringSnoozed.showEmptyOpenAllTerminalsAction)
        assertTrue(engineeringSnoozed.showSnoozedClearOpenAllTerminalsAction)
    }
}

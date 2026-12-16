package dev.oldwinter.lingerx.core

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
    fun fiveDistinctDaysOfferOnlyPassiveExplorationAndDoNotSpendInvitation() {
        var history = ModeHistory()
        repeat(4) { history = history.active(day + it).active(day + it) }
        assertFalse(history.canExplore)
        history = history.active(day + 40)
        assertTrue(history.canExplore)
        assertNull(history.invitation(day + 40))
        val session = ModeSession("phone", history, { day + 41 }) {}
        session.explored()
        session.completed(routine)
        assertFalse(session.history.canExplore)
        assertTrue(session.simple)
        assertFalse(session.history.prompted)
        val later = session.history.completed(day + 42, terminal).completed(day + 42, jury)
        assertEquals(jury, later.invitation(day + 42))
    }

    @Test
    fun sevenLocalCalendarDaysIncludeDaySixAndExcludeDaySevenAcrossYearEnd() {
        val first = ModeHistory().completed(day - 6, routine)
        assertNull(first.invitation(day))
        val twice = first.completed(day, routine)
        assertNull(twice.invitation(day))
        val enough = twice.completed(day, terminal)
        assertEquals(terminal, enough.invitation(day))
        assertNull(enough.invitation(day + 1))
        assertNull(enough.invitation(day - 1))
        assertEquals(setOf(day, day + 1), enough.completed(day + 1, jury).operations.keys)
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
    fun previewAndReturnDoNotSaveAndShowingOnceSurvivesRestart() {
        val ready = ModeHistory().completed(day - 1, routine).completed(day, jury).completed(day, terminal)
        var disk = ready
        var saves = 0
        val session = ModeSession("phone", ready, { day }) { disk = it; saves++ }
        session.previewExpert()
        assertTrue(session.preview)
        assertFalse(session.simple)
        assertTrue(ModeSession("phone", disk) {}.simple)
        session.returnToSimple()
        assertEquals(0, saves)
        session.shown()
        session.shown()
        assertEquals(1, saves)
        assertTrue(disk.operations.isEmpty())
        val restarted = ModeSession("phone", disk, { day }) {}
        repeat(10) { restarted.completed(jury) }
        assertNull(restarted.invitation())
        assertFalse(restarted.history.canExplore)
    }

    @Test
    fun decliningOrManuallySwitchingBackSilencesBothDiscoveryPaths() {
        for (initial in listOf(ModeHistory(), ModeHistory(choice = InterfaceMode.EXPERT))) {
            val session = ModeSession("phone", initial) {}
            session.choose(InterfaceMode.SIMPLE)
            var saved = session.history
            repeat(10) { saved = saved.active(day + it).completed(day + it, terminal) }
            assertFalse(saved.canExplore)
            assertNull(saved.invitation(day + 9))
            assertTrue(saved.operations.isEmpty())
        }
    }

    @Test
    fun inviteWaitsForForegroundHistoryWithoutActivityOrPendingDecisions() {
        val idle = LingerUiState(core = paired)
        assertTrue(idle.canInvite())
        assertFalse(idle.copy(route = AppRoute.RoomChat("r")).canInvite())
        assertFalse(idle.copy(route = AppRoute.Main(RootTab.MORE)).canInvite())
        assertFalse(idle.copy(core = paired.copy(suspended = true)).canInvite())
        assertFalse(idle.copy(core = paired.copy(online = false)).canInvite())
        assertFalse(idle.copy(core = paired.copy(biometricLocked = true)).canInvite())
        assertFalse(idle.copy(core = paired.copy(phase = "reconnecting")).canInvite())
        assertFalse(idle.copy(core = paired.copy(blockedTerminalCount = 1)).canInvite())
        assertFalse(idle.copy(liveScope = LiveScopeDto(activeRuns = listOf(RoomRunStatusDto()))).canInvite())
        val pending = listOf(PendingDecisionDto(roomId = "elsewhere"))
        val busy = idle.copy(
            core = paired.copy(pendingDecisionCount = 1),
            roomsScope = RoomsScopeDto(pendingDecisions = pending),
            liveScope = LiveScopeDto(pendingDecisions = pending, blockedTerminals = listOf(BlockedTerminalDto())),
        )
        assertFalse(busy.canInvite())
        assertEquals(2, busy.pendingCount())
    }

    @Test
    fun keepsCurrentToolReachableWithoutPinningWorkAfterLeaving() {
        assertEquals(listOf(RootTab.ROOMS, RootTab.MORE), visibleDestinations(true, RootTab.ROOMS))
        RootTab.entries.forEach { active ->
            val simple = visibleDestinations(true, active)
            assertTrue(active in simple && RootTab.ROOMS in simple && RootTab.MORE in simple)
            val expert = visibleDestinations(false, active)
            assertEquals(
                if (active == RootTab.WORK) RootTab.entries.toList()
                else listOf(RootTab.ROOMS, RootTab.LIVE, RootTab.LIBRARY, RootTab.MORE),
                expert,
            )
        }
    }
}

package dev.oldwinter.lingerx.core

import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TargetComputerGuardTest {

    private fun computer(
        id: String,
        name: String,
        status: String = "online",
        upgradeRequired: Boolean = false,
    ) = TargetComputerOptionDto(
        computerId = id,
        displayName = name,
        status = status,
        upgradeRequired = upgradeRequired,
        available = status == "online" && !upgradeRequired,
    )

    @Test
    fun disambiguatesDuplicateDisplayNamesCaseInsensitivelyWithUniqueShortSuffix() {
        val list = listOf(
            computer("comp_1111_shared01", "MacBook Pro", status = "online"),
            computer("comp_2222_shared01", "  macbook pro ", status = "offline"),
            computer("comp_3333_unique99", "Studio Mini", status = "online"),
        )

        assertTrue(TargetComputerGuard.hasDuplicateDisplayName(list[0], list))
        assertTrue(TargetComputerGuard.hasDuplicateDisplayName(list[1], list))
        assertFalse(TargetComputerGuard.hasDuplicateDisplayName(list[2], list))

        assertEquals("1_shared01", TargetComputerGuard.shortId(list[0].computerId, list))
        assertEquals("2_shared01", TargetComputerGuard.shortId(list[1].computerId, list))
        assertEquals("MacBook Pro \u00b7 1_shared01", TargetComputerGuard.disambiguatedLabel(list[0], list))
        assertEquals("macbook pro \u00b7 2_shared01", TargetComputerGuard.disambiguatedLabel(list[1], list))
        assertEquals("Studio Mini", TargetComputerGuard.disambiguatedLabel(list[2], list))
    }

    @Test
    fun detectsComputerBindingsFromFilesQuotesAndLocalPathsWithoutFilesystemAccess() {
        assertTrue(TargetComputerGuard.hasComputerBindings("plain text", hasFiles = true, hasReplyOrQuotes = false))
        assertTrue(TargetComputerGuard.hasComputerBindings("plain text", hasFiles = false, hasReplyOrQuotes = true))
        assertTrue(TargetComputerGuard.hasComputerBindings("check file:///tmp/report.txt", hasFiles = false, hasReplyOrQuotes = false))
        assertTrue(TargetComputerGuard.hasComputerBindings("open ~/Documents/notes.md", hasFiles = false, hasReplyOrQuotes = false))
        assertTrue(TargetComputerGuard.hasComputerBindings("read C:\\Users\\alex\\log.txt", hasFiles = false, hasReplyOrQuotes = false))
        assertTrue(TargetComputerGuard.hasComputerBindings("inspect \\\\fileserver\\share\\a.csv", hasFiles = false, hasReplyOrQuotes = false))
        assertTrue(TargetComputerGuard.hasComputerBindings("tail /var/log/app.log", hasFiles = false, hasReplyOrQuotes = false))

        assertFalse(TargetComputerGuard.hasComputerBindings("Please summarize Q4 metrics and draft email.", hasFiles = false, hasReplyOrQuotes = false))
        assertFalse(TargetComputerGuard.hasComputerBindings("Compare A/B test results", hasFiles = false, hasReplyOrQuotes = false))
    }

    @Test
    fun evaluatesOfflineUpgradeUnavailableCheckingAndMismatchProblems() {
        val list = listOf(
            computer("comp_online", "MacBook Pro", status = "online"),
            computer("comp_offline", "MacBook Pro", status = "offline"),
            computer("comp_upgrade", "Linux Box", status = "online", upgradeRequired = true),
        )

        assertNull(TargetComputerGuard.evaluateTargetProblem(null, list, computersLoaded = true))
        assertNull(TargetComputerGuard.evaluateTargetProblem("comp_online", list, computersLoaded = true))
        assertEquals(
            TargetComputerProblem.OFFLINE,
            TargetComputerGuard.evaluateTargetProblem("comp_offline", list, computersLoaded = true),
        )
        assertEquals(
            TargetComputerProblem.OFFLINE,
            TargetComputerGuard.evaluateTargetProblem("comp_upgrade", list, computersLoaded = true),
        )
        assertEquals(
            TargetComputerProblem.UNAVAILABLE,
            TargetComputerGuard.evaluateTargetProblem("comp_revoked", list, computersLoaded = true),
        )
        assertEquals(
            TargetComputerProblem.CHECKING,
            TargetComputerGuard.evaluateTargetProblem("comp_online", emptyList(), computersLoaded = false),
        )
        assertEquals(
            TargetComputerProblem.MISMATCH,
            TargetComputerGuard.evaluateTargetProblem(
                "comp_online",
                list,
                computersLoaded = true,
                serverErrorCode = TargetComputerGuard.CODE_MISMATCH,
            ),
        )
    }

    @Test
    fun requiresConfirmationWhenSwitchingAwayFromPinnedComputerWithBindings() {
        assertEquals(
            TargetComputerSwitchDecision.NO_OP,
            TargetComputerGuard.decideTargetSwitch("comp_a", "comp_a", "~/repo/a.txt", hasFiles = true, hasReplyOrQuotes = true),
        )
        assertEquals(
            TargetComputerSwitchDecision.CONFIRM_BINDINGS,
            TargetComputerGuard.decideTargetSwitch("comp_a", "comp_b", "inspect ~/repo/a.txt", hasFiles = false, hasReplyOrQuotes = false),
        )
        assertEquals(
            TargetComputerSwitchDecision.CONFIRM_BINDINGS,
            TargetComputerGuard.decideTargetSwitch("comp_a", null, "plain text", hasFiles = true, hasReplyOrQuotes = false),
        )
        assertEquals(
            TargetComputerSwitchDecision.APPLY_IMMEDIATELY,
            TargetComputerGuard.decideTargetSwitch("comp_a", "comp_b", "plain text", hasFiles = false, hasReplyOrQuotes = false),
        )
        assertEquals(
            TargetComputerSwitchDecision.APPLY_IMMEDIATELY,
            TargetComputerGuard.decideTargetSwitch(null, "comp_b", "inspect ~/repo/a.txt", hasFiles = true, hasReplyOrQuotes = true),
        )
    }

    @Test
    fun showsSelectorForAgentRoomsOrRetainedTargetComputerOnly() {
        val list = TargetComputerGuard.demoDefaultComputers()
        val humanRoom = RoomListItemDto(
            id = "room_h",
            kind = "direct",
            directPeer = ActorRefDto(id = "act_h", kind = "human", displayName = "Sam"),
        )
        val agentRoom = RoomListItemDto(
            id = "room_a",
            kind = "direct",
            directPeer = ActorRefDto(id = "act_a", kind = "agent", displayName = "Scout"),
        )

        assertFalse(TargetComputerGuard.shouldShowSelector(humanRoom, emptyList(), null, list))
        assertTrue(TargetComputerGuard.shouldShowSelector(humanRoom, emptyList(), "comp_macbook_a1b2c3d4", list))
        assertTrue(TargetComputerGuard.shouldShowSelector(agentRoom, emptyList(), null, list))
        assertFalse(TargetComputerGuard.shouldShowSelector(agentRoom, emptyList(), null, emptyList()))
    }

    @Test
    fun persistedDraftQuoteMetaRoundTripsTargetComputerIdAndStaysBackwardCompatible() {
        val legacyJson = """{"reply_to_id":"msg_1","inline_quotes":[]}"""
        val decodedLegacy = RetractedQuoteGuard.decodeQuoteMeta(legacyJson)
        assertEquals("msg_1", decodedLegacy?.replyToId)
        assertEquals("", decodedLegacy?.targetComputerId)

        val metaWithTarget = PersistedDraftQuoteMeta(targetComputerId = "comp_macbook_e5f60718")
        assertFalse(metaWithTarget.isEmpty())
        val encoded = RetractedQuoteGuard.encodeQuoteMeta(metaWithTarget)
        val decoded = RetractedQuoteGuard.decodeQuoteMeta(encoded)
        assertEquals("comp_macbook_e5f60718", decoded?.targetComputerId)
        assertTrue(CoreBridgeJson.encodeToString(metaWithTarget).contains("target_computer_id"))
    }

    @Test
    fun inlineQuotesWithoutReplyTargetStillRequireBindingConfirmation() {
        val replyTarget: ComposerReplyQuoteTarget? = null
        val hasActiveInlineQuotes = true
        val decision = TargetComputerGuard.decideTargetSwitch(
            currentTargetId = "comp_macbook_a1b2c3d4",
            nextTargetId = "comp_macbook_e5f60718",
            draftBody = "Follow up on the quoted snippet",
            hasFiles = false,
            hasReplyOrQuotes = (replyTarget != null) || hasActiveInlineQuotes,
        )
        assertEquals(TargetComputerSwitchDecision.CONFIRM_BINDINGS, decision)
    }

    @Test
    fun pendingSwitchConfirmationRejectsStaleWorkspaceOrRoomChanges() {
        val pending = PendingTargetComputerSwitch(
            roomId = "room_a",
            nextComputerId = "comp_macbook_e5f60718",
            workspaceScopeKey = "ws_host_a:gen_1",
        )
        assertTrue(pending.matches(currentRoomId = "room_a", currentWorkspaceScopeKey = "ws_host_a:gen_1"))
        assertFalse(pending.matches(currentRoomId = "room_a", currentWorkspaceScopeKey = "ws_host_b:gen_2"))
        assertFalse(pending.matches(currentRoomId = "room_b", currentWorkspaceScopeKey = "ws_host_a:gen_1"))
        assertFalse(pending.matches(currentRoomId = "room_a", currentWorkspaceScopeKey = ""))
    }

    @Test
    fun revalidateOutboxPayloadDistinguishesRetryFromExplicitReplacement() {
        val retryPayload = TargetComputerGuard.buildRevalidateOutboxPayload(
            roomId = "room_general",
            targetComputerId = "comp_macbook_a1b2c3d4",
            replacementComputerId = null,
        )
        assertEquals("room_general", retryPayload["room_id"]?.toString()?.trim('"'))
        assertEquals("comp_macbook_a1b2c3d4", retryPayload["target_computer_id"]?.toString()?.trim('"'))
        assertFalse("replacement_computer_id" in retryPayload)

        val switchPayload = TargetComputerGuard.buildRevalidateOutboxPayload(
            roomId = "room_general",
            targetComputerId = "comp_macbook_e5f60718",
            replacementComputerId = "comp_macbook_a1b2c3d4",
        )
        assertEquals("comp_macbook_e5f60718", switchPayload["target_computer_id"]?.toString()?.trim('"'))
        assertEquals("comp_macbook_a1b2c3d4", switchPayload["replacement_computer_id"]?.toString()?.trim('"'))

        val autoSwitchPayload = TargetComputerGuard.buildRevalidateOutboxPayload(
            roomId = "room_general",
            targetComputerId = "comp_macbook_e5f60718",
            replacementComputerId = "",
        )
        assertTrue("replacement_computer_id" in autoSwitchPayload)
        assertEquals("", autoSwitchPayload["replacement_computer_id"]?.toString()?.trim('"'))
    }
}

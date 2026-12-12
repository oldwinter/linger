package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.MessageDto
import dev.oldwinter.lingerx.core.decodeTyped
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TierCEntrySanitizationAndWhisperTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val digest64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

    private fun decodeCard(rawJson: String) =
        json.decodeFromString(DecisionCardDto.serializer(), rawJson).decodeTyped()

    @Test
    fun liveApprovalsHeader_sanitizesTierCRequesterAndRoomAndDropsLeadingDot() {
        val decoded = decodeCard(
            """
            {
              "decision_id": "dec_live_1",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "requester": {"id": "ag_1", "kind": "agent", "display_name": "Sec\u202eBot\u0007\nLine2"},
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "privacy.policy.downgrade",
                "domain": "privacy",
                "risk_level": "critical",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val labels = resolveApprovalHeaderLabels(decoded, "Ops\u2066Room\u0085Main")
        assertFalse(labels.requesterName.contains('\u202e'))
        assertFalse(labels.requesterName.contains('\u0007'))
        assertFalse(labels.requesterName.contains('\n'))
        assertFalse(labels.roomLabel.contains('\u2066'))
        assertFalse(labels.roomLabel.contains('\u0085'))
        assertEquals("${labels.requesterName} \u00B7 ${labels.roomLabel}", labels.combinedText)

        // Blank or pure-Bidi requester must not leave a leading middot.
        val blankRequester = decodeCard(
            """
            {
              "decision_id": "dec_live_2",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "requester": {"id": "ag_2", "kind": "agent", "display_name": "\u202e\u2066\u0007"},
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "models.download",
                "domain": "models",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val blankLabels = resolveApprovalHeaderLabels(blankRequester, "Security Room")
        assertEquals("", blankLabels.requesterName)
        assertEquals("Security Room", blankLabels.roomLabel)
        assertEquals("Security Room", blankLabels.combinedText)
        assertFalse(blankLabels.combinedText.startsWith(" \u00B7 "))
    }

    @Test
    fun inlineApprovalAuthor_sanitizesTierCControlAndBidiCharacters() {
        val cliCard = DecisionCardDto(decisionId = "d1", kind = "cli_action_confirmation")
        val cleaned = resolveInlineApprovalAuthorLabel(cliCard, "Ops\u202eAgent\u0007\nInjected")
        assertFalse(cleaned.contains('\u202e'))
        assertFalse(cleaned.contains('\u0007'))
        assertFalse(cleaned.contains('\n'))
        assertEquals("Ops Agent Injected", cleaned)

        val strippedEmpty = resolveInlineApprovalAuthorLabel(cliCard, "\u202e\u2066\u0000")
        assertEquals("", strippedEmpty)
    }

    @Test
    fun pinnedMessages_isolatesTierCFromUntrustedCardTitleAndSanitizesAuthor() {
        val cliCard = json.decodeFromString(
            DecisionCardDto.serializer(),
            """
            {
              "decision_id": "dec_pin_1",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "title": "SPOOFED CARD TITLE",
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "privacy.vault.clear",
                "domain": "privacy",
                "risk_level": "critical",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val pinWithCard = MessageDto(
            id = "m1",
            author = ActorRefDto(id = "ag_1", displayName = "Bot\u202ePin\u0007"),
            rawMessage = "",
            card = cliCard,
            cardTitle = "SPOOFED PIN CARD TITLE",
            cardKind = "cli_action_confirmation",
        )
        assertTrue(isCliActionPinnedMessage(pinWithCard))
        assertNull("Tier C pin must never fall back to untrusted cardTitle/rawMessage", resolvePinnedMessageBodyOrNull(pinWithCard))
        assertEquals("Bot Pin", resolvePinnedMessageAuthorLabel(pinWithCard))

        val pinKindOnly = MessageDto(
            id = "m2",
            author = ActorRefDto(id = "ag\u202e2", displayName = "\u202e\u0007"),
            rawMessage = "",
            card = null,
            cardTitle = "SPOOFED SUMMARY TITLE",
            cardKind = "cli_action_confirmation",
        )
        assertTrue(isCliActionPinnedMessage(pinKindOnly))
        assertNull(resolvePinnedMessageBodyOrNull(pinKindOnly))
        assertEquals("ag 2", resolvePinnedMessageAuthorLabel(pinKindOnly))

        val regularPin = MessageDto(
            id = "m3",
            author = ActorRefDto(id = "hu_1", displayName = "Alex"),
            rawMessage = "",
            card = null,
            cardTitle = "Run tests",
            cardKind = "runtime_permission",
        )
        assertFalse(isCliActionPinnedMessage(regularPin))
        assertEquals("Run tests", resolvePinnedMessageBodyOrNull(regularPin))
        assertEquals("Alex", resolvePinnedMessageAuthorLabel(regularPin))
    }

    @Test
    fun whisperBarPresentation_handlesBlankRequesterSummaryPriorityAndDangerFlags() {
        val criticalCard = decodeCard(
            """
            {
              "decision_id": "dec_w1",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "title": "SPOOFED TITLE",
              "requester": {"id": "ag_1", "display_name": "\u202e\u2066"},
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "privacy.policy.downgrade",
                "domain": "privacy",
                "risk_level": "critical",
                "risk_flags": ["security_downgrade"],
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val criticalPres = resolveWhisperBarPresentation(
            decoded = criticalCard,
            roomName = "\u202e",
            resolvedTitle = "Lower Privacy Airlock protection",
        )
        assertEquals("Lower Privacy Airlock protection", criticalPres.primarySummary)
        assertEquals("", criticalPres.requesterName)
        assertTrue(criticalPres.isDanger)

        // High-risk but irreversible flag also switches whisper bar to danger styling.
        val irreversibleCard = decodeCard(
            """
            {
              "decision_id": "dec_w2",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "requester": {"id": "ag_2", "display_name": "Very Long Specialist Agent Display Name"},
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "models.remove",
                "domain": "models",
                "risk_level": "high",
                "risk_flags": ["irreversible"],
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val irrevPres = resolveWhisperBarPresentation(
            decoded = irreversibleCard,
            roomName = "Models",
            resolvedTitle = "Delete local model",
        )
        assertEquals("Delete local model", irrevPres.primarySummary)
        assertEquals("Very Long Specialist Agent Display Name", irrevPres.requesterName)
        assertTrue(irrevPres.isDanger)

        // Standard high-risk Tier C without critical/securityDowngrade/irreversible stays warning.
        val nonCriticalCli = decodeCard(
            """
            {
              "decision_id": "dec_w3",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "requester": {"id": "ag_3", "display_name": "Model Ops"},
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "models.download",
                "domain": "models",
                "risk_level": "high",
                "risk_flags": [],
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val nonCritPres = resolveWhisperBarPresentation(
            decoded = nonCriticalCli,
            roomName = "Models",
            resolvedTitle = "Download local model",
        )
        assertEquals("Download local model", nonCritPres.primarySummary)
        assertEquals("Model Ops", nonCritPres.requesterName)
        assertFalse(nonCritPres.isDanger)
    }

    @Test
    fun inlineMentionHelpers_detectFilterAndInsertRoomMentions() {
        assertNull(findActiveMentionQuery(""))
        assertNull(findActiveMentionQuery("hello world"))
        assertNull(findActiveMentionQuery("contact user@example.com"))

        val qStart = findActiveMentionQuery("@sc")
        assertEquals(AtMentionQuery(startIndex = 0, query = "sc"), qStart)

        val qMid = findActiveMentionQuery("please check @mod")
        assertEquals(AtMentionQuery(startIndex = 13, query = "mod"), qMid)

        val members = listOf(
            ActorRefDto(id = "ag_1", kind = "agent", displayName = "Deal Modeler"),
            ActorRefDto(id = "ag_2", kind = "agent", displayName = "Scout"),
            ActorRefDto(id = "ag_3", kind = "agent", displayName = "Moderator"),
        )
        val filtered = filterMentionMembers(members, "mod")
        assertEquals(listOf("Moderator", "Deal Modeler"), filtered.map { it.displayName })

        val replaced = insertMentionIntoDraft("please check @mod", "Moderator", qMid!!)
        assertEquals("please check @Moderator ", replaced)
    }
}

package dev.oldwinter.lingerx.ui.components

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.unit.IntSize
import androidx.lifecycle.Lifecycle
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.DecisionVerb
import dev.oldwinter.lingerx.core.ExternalConnectionDto
import dev.oldwinter.lingerx.core.decodeTyped
import dev.oldwinter.lingerx.ui.theme.BotBubbleTheme
import dev.oldwinter.lingerx.ui.theme.TownDarkColors
import dev.oldwinter.lingerx.ui.theme.TownLightColors
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DecisionCardViewsLogicTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val digest64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

    private fun decodeCard(rawJson: String) =
        json.decodeFromString(DecisionCardDto.serializer(), rawJson).decodeTyped()

    @Test
    fun cliExpiredNoticeRes_distinguishesMalformedExpiresAtFromTimeout() {
        val malformed = decodeCard(
            """
            {
              "decision_id": "dec_bad_exp",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "expires_at": "not-a-timestamp",
              "decision_owner": {"id": "hu_owner"},
              "cli_action_confirmation": {
                "action_code": "privacy.policy.downgrade",
                "domain": "privacy",
                "risk_level": "critical",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        assertTrue(malformed.hasMalformedExpiresAt)
        assertEquals(
            R.string.decisions_cli_malformed_expires_notice,
            cliExpiredNoticeRes(malformed),
        )

        val timedOut = decodeCard(
            """
            {
              "decision_id": "dec_timeout",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "expires_at": "2020-01-01T00:00:00Z",
              "decision_owner": {"id": "hu_owner"},
              "cli_action_confirmation": {
                "action_code": "privacy.policy.downgrade",
                "domain": "privacy",
                "risk_level": "critical",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        assertFalse(timedOut.hasMalformedExpiresAt)
        assertEquals(
            R.string.decisions_cli_expired_notice,
            cliExpiredNoticeRes(timedOut),
        )
    }

    @Test
    fun resumeRefreshTracker_ignoresInitialReplayWhenAlreadyResumed() {
        val attachedResumed = ResumeRefreshTracker(initiallyResumed = true)
        assertFalse(attachedResumed.onEvent(Lifecycle.Event.ON_CREATE))
        assertFalse(attachedResumed.onEvent(Lifecycle.Event.ON_START))
        assertFalse("Initial synchronous ON_RESUME replay must be ignored", attachedResumed.onEvent(Lifecycle.Event.ON_RESUME))
        assertFalse(attachedResumed.onEvent(Lifecycle.Event.ON_PAUSE))
        assertTrue("Subsequent ON_RESUME after pause must trigger refresh", attachedResumed.onEvent(Lifecycle.Event.ON_RESUME))

        val attachedPaused = ResumeRefreshTracker(initiallyResumed = false)
        assertTrue("First ON_RESUME when attached before RESUMED must trigger refresh", attachedPaused.onEvent(Lifecycle.Event.ON_RESUME))
    }

    @Test
    fun shouldStackCliActionButtons_adaptsForNarrowWidthsAndLargeFontScale() {
        // 360dp inline card (~262dp inner width) at normal fontScale stays side-by-side (2-line compact buttons).
        assertFalse(shouldStackCliActionButtons(availableWidthDp = 262f, fontScale = 1.0f))
        assertFalse(shouldStackCliActionButtons(availableWidthDp = 262f, fontScale = 1.25f))

        // Accessibility large fontScale >= 1.3f stacks vertically.
        assertTrue(shouldStackCliActionButtons(availableWidthDp = 262f, fontScale = 1.3f))
        assertTrue(shouldStackCliActionButtons(availableWidthDp = 360f, fontScale = 1.5f))

        // Ultra-narrow containers < 220dp stack vertically even at 1.0f fontScale.
        assertTrue(shouldStackCliActionButtons(availableWidthDp = 210f, fontScale = 1.0f))
    }

    @Test
    fun tierCContrast_meetsWcagAAInLightAndDarkThemes() {
        for (colors in listOf(TownLightColors, TownDarkColors)) {
            val themeLabel = if (colors.isDark) "dark" else "light"

            // Final armed two-step solid destructive CTA >= 4.5:1
            val (btnBg, btnInk) = solidDestructiveButtonColors(colors)
            val btnRatio = BotBubbleTheme.contrastRatio(btnBg, btnInk)
            assertTrue(
                "Solid destructive CTA contrast too low in $themeLabel: $btnRatio",
                btnRatio >= 4.5,
            )

            // Three Tier C labels promoted from inkSubtle to inkMuted across muted/canvas/surface >= 4.5:1
            val labelSurfaces = listOf(
                "muted" to colors.muted,
                "canvas" to colors.canvas,
                "surface" to colors.surface,
            )
            for ((surfaceName, bg) in labelSurfaces) {
                val ratio = BotBubbleTheme.contrastRatio(bg, colors.inkMuted)
                assertTrue(
                    "inkMuted on $surfaceName contrast too low in $themeLabel: $ratio",
                    ratio >= 4.5,
                )
            }

            // Whisper bar danger badge (danger on dangerSoft over surface) >= 4.5:1
            val badgeBg = colors.dangerSoft.compositeOver(colors.surface)
            val badgeRatio = BotBubbleTheme.contrastRatio(badgeBg, colors.danger)
            assertTrue(
                "Danger badge contrast too low in $themeLabel: $badgeRatio",
                badgeRatio >= 4.5,
            )

            // Sanity: confirm solid danger container differs clearly from dangerSoft outer callout.
            assertTrue(
                "Solid destructive container must not match dangerSoft in $themeLabel",
                btnBg != Color.Transparent && btnBg != colors.dangerSoft,
            )
        }
    }

    @Test
    fun resolveOutcomeLabelRes_mapsKnownDecisionOutcomesAndReturnsNullForCustomValues() {
        assertEquals(R.string.decisions_status_approved, resolveOutcomeLabelRes("approved"))
        assertEquals(R.string.decisions_status_denied, resolveOutcomeLabelRes(" DENIED "))
        assertEquals(R.string.decisions_status_skipped, resolveOutcomeLabelRes("skipped"))
        assertEquals(R.string.decisions_status_expired, resolveOutcomeLabelRes("expired"))
        assertEquals(R.string.decisions_outcome_cancelled, resolveOutcomeLabelRes("cancelled"))
        assertEquals(R.string.decisions_outcome_cancelled, resolveOutcomeLabelRes("canceled"))
        assertEquals(R.string.decisions_outcome_completed, resolveOutcomeLabelRes("completed"))
        assertEquals(R.string.decisions_status_done, resolveOutcomeLabelRes("done"))
        assertNull(resolveOutcomeLabelRes("custom_server_note"))
    }

    @Test
    fun clampLightboxOffset_boundsZoomedPanAndResetsAtScaleOne() {
        val box = IntSize(width = 1000, height = 2000)
        assertEquals(Offset.Zero, clampLightboxOffset(Offset(120f, -80f), scale = 1f, containerSize = box))
        assertEquals(Offset.Zero, clampLightboxOffset(Offset(120f, -80f), scale = 2f, containerSize = IntSize.Zero))

        // At scale = 2.0, maxX = 500, maxY = 1000
        assertEquals(
            Offset(500f, -1000f),
            clampLightboxOffset(Offset(900f, -1500f), scale = 2f, containerSize = box),
        )
        assertEquals(
            Offset(-250f, 400f),
            clampLightboxOffset(Offset(-250f, 400f), scale = 2f, containerSize = box),
        )
    }

    @Test
    fun connectionAuth_requiresSelectedConnectedConnectionIdAndHumanizesIntent() {
        val connections = listOf(
            ExternalConnectionDto(id = "conn_1", provider = "google_calendar", status = "connected", identityLabel = "alex@example.com"),
            ExternalConnectionDto(id = "conn_2", provider = "google_calendar", status = "disconnected", identityLabel = "old@example.com"),
            ExternalConnectionDto(id = "conn_3", provider = "github", status = "connected", identityLabel = "alex"),
        )
        val matched = matchConnectedExternalConnections("google_calendar", connections)
        assertEquals(listOf("conn_1"), matched.map { it.id })

        // Never build a bare Approve submission with null/blank connectionId (#AUDIT-10).
        assertNull(buildConnectionAuthApproveSubmission(null, expectedVersion = 3L))
        assertNull(buildConnectionAuthApproveSubmission("   ", expectedVersion = 3L))
        val submission = buildConnectionAuthApproveSubmission("conn_1", expectedVersion = 3L)
        assertEquals(DecisionVerb.APPROVE, submission?.decision)
        assertEquals(3L, submission?.expectedVersion)
        assertEquals("conn_1", submission?.connectionId)

        // Humanize known decision intents rather than leaking snake_case slugs.
        assertEquals(R.string.decisions_intent_decision_requested, decisionIntentLabelRes("decision_requested"))
        assertEquals(R.string.decisions_intent_connection_auth, decisionIntentLabelRes("connection_auth"))
        assertNull(decisionIntentLabelRes("Custom freeform intent"))
    }
}

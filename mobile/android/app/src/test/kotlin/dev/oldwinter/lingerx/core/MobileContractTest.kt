package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Contract pins for the real-host paths the Compose slice talks to (#620).
 * These are the values TeamHub/Go accept, so a regression here breaks pairing
 * and approvals on a real device even though the demo seed still looks fine.
 */
class MobileContractTest {

    @Test
    fun `decision command sends backend verbs not outcomes`() {
        // TeamHub validates POST /v0/decisions/:id against "approve"/"deny";
        // "approved"/"denied" are the outcomes it returns.
        assertEquals("approve", DecisionCommand.APPROVE)
        assertEquals("deny", DecisionCommand.DENY)
    }

    @Test
    fun `approval details decode runtime permission payload`() {
        val card = CoreBridgeJson.decodeFromString<DecisionCardDto>(
            """
            {
              "card_type": "decision_requested",
              "decision_id": "dec_1",
              "kind": "runtime_permission",
              "status": "pending",
              "title": "Run build",
              "runtime_permission": {
                "kind": "code",
                "tool": "terminal",
                "title": "Run build",
                "rationale": "needs a clean rebuild",
                "input": "go test ./...",
                "patch": "@@ -1 +1 @@",
                "script": {"path": "tools/build.sh", "body": "#!/bin/sh\nmake"}
              }
            }
            """.trimIndent(),
        )

        val details = card.approvalDetails()
        assertEquals("terminal", details.tool)
        assertEquals("go test ./...", details.command)
        assertEquals("@@ -1 +1 @@", details.diff)
        assertEquals("tools/build.sh", details.scriptPath)
        assertEquals("#!/bin/sh\nmake", details.scriptBody)
        assertEquals("needs a clean rebuild", details.rationale)
        assertTrue(details.hasDetails)

        // Legacy accessors stay consistent with the decoded payload.
        assertEquals("go test ./...", card.extractedCommand())
        assertEquals("@@ -1 +1 @@", card.extractedDiff())
        assertNull(card.extractedCwd())
    }

    @Test
    fun `approval details keep demo fields and connector app name`() {
        val demo = CoreBridgeJson.decodeFromString<DecisionCardDto>(
            """
            {
              "decision_id": "dec_demo",
              "computer_permission": {"command": "ls -la", "cwd": "/tmp", "diff": "a\nb"}
            }
            """.trimIndent(),
        )
        assertEquals("ls -la", demo.extractedCommand())
        assertEquals("/tmp", demo.extractedCwd())
        assertEquals("a\nb", demo.extractedDiff())
        assertNull(demo.approvalDetails().tool)

        val connector = CoreBridgeJson.decodeFromString<DecisionCardDto>(
            """
            {
              "decision_id": "dec_conn",
              "connector_write": {"app": "gmail", "input": "send: hi", "rationale": "user asked"}
            }
            """.trimIndent(),
        )
        assertEquals("gmail", connector.approvalDetails().tool)
        assertEquals("send: hi", connector.approvalDetails().command)
    }

    @Test
    fun `approval without payload has no details`() {
        val card = CoreBridgeJson.decodeFromString<DecisionCardDto>("""{"decision_id":"dec_empty"}""")
        assertFalse(card.approvalDetails().hasDetails)
        assertNull(card.extractedCommand())
    }

    @Test
    fun `deep link routes resolve case insensitively`() {
        assertEquals(DeepLinkDestination.Pair, DeepLinkRoutes.resolve("linger://pair?code=123"))
        assertEquals(
            DeepLinkDestination.Pair,
            DeepLinkRoutes.resolve("LINGERX://PAIR?code=123"),
        )
        assertEquals(
            DeepLinkDestination.Room("room_abc"),
            DeepLinkRoutes.resolve("lingerx://room/room_abc?msg=1"),
        )
        assertEquals(
            DeepLinkDestination.Room("room_abc"),
            DeepLinkRoutes.resolve("  lingerx://room/room_abc/  "),
        )
        assertEquals(DeepLinkDestination.Approvals, DeepLinkRoutes.resolve("linger://approvals"))
        assertEquals(DeepLinkDestination.Approvals, DeepLinkRoutes.resolve("lingerX://approval/dec_1"))
        assertEquals(DeepLinkDestination.None, DeepLinkRoutes.resolve(""))
        assertEquals(DeepLinkDestination.None, DeepLinkRoutes.resolve("https://example.com/room/1"))
        assertEquals(DeepLinkDestination.None, DeepLinkRoutes.resolve("lingerx://"))
        assertEquals(DeepLinkDestination.None, DeepLinkRoutes.resolve("lingerx://room"))
        assertEquals(DeepLinkDestination.None, DeepLinkRoutes.resolve("lingerx://unknown/1"))
    }

    @Test
    fun `pair probe decodes the native snake case contract`() {
        val probe = CoreBridgeJson.decodeFromString<PairProbeDto>(
            """
            {
              "protocol_version": 3,
              "host_id": "host_1",
              "host_name": "Studio Mac",
              "desktop_version": "0.3.10",
              "pairing_open": true,
              "tls": true,
              "tls_fingerprint": "AA:BB",
              "observed_fingerprint": "AA:BB:CC",
              "short_code": "482 913",
              "rtt_ms": 12
            }
            """.trimIndent(),
        )
        assertEquals(3, probe.protocolVersion)
        assertEquals("host_1", probe.hostId)
        assertTrue(probe.tls)
        assertEquals("AA:BB:CC", probe.observedFingerprint)
        assertEquals("482 913", probe.displayCode)

        // Without a desktop-visible short code the observed fingerprint is shown.
        val fallback = CoreBridgeJson.decodeFromString<PairProbeDto>(
            """{"host_id":"host_2","observed_fingerprint":"DD:EE"}""",
        )
        assertEquals("DD:EE", fallback.displayCode)
        assertFalse(fallback.pairingOpen)
    }

    @Test
    fun `core scope decodes pending deep link and pair uri`() {
        val core = CoreBridgeJson.decodeFromString<CoreScopeDto>(
            """
            {
              "phase": "connected",
              "pending_deep_link": "lingerx://room/room_42",
              "pending_pair_uri": "lingerx://pair?code=123456"
            }
            """.trimIndent(),
        )
        assertEquals("lingerx://room/room_42", core.pendingDeepLink)
        assertEquals("lingerx://pair?code=123456", core.pendingPairUri)
    }

    @Test
    fun `approval details only advertise expandable drawer when expandable content exists`() {
        val shortCmdOnly = CoreBridgeJson.decodeFromString<DecisionCardDto>(
            """{"decision_id":"dec_short","runtime_permission":{"input":"ls -la"}}""",
        )
        assertTrue(shortCmdOnly.approvalDetails().hasDetails)
        assertFalse(shortCmdOnly.approvalDetails().hasExpandableDetails)

        val withRationale = CoreBridgeJson.decodeFromString<DecisionCardDto>(
            """{"decision_id":"dec_rat","runtime_permission":{"input":"ls -la","rationale":"inspect logs"}}""",
        )
        assertTrue(withRationale.approvalDetails().hasExpandableDetails)

        val longCmd = CoreBridgeJson.decodeFromString<DecisionCardDto>(
            """{"decision_id":"dec_long","runtime_permission":{"input":"go test -race -count=5 ./corebridge/... ./internal/cache/... ./internal/voice/..."}}""",
        )
        assertTrue(longCmd.approvalDetails().hasExpandableDetails)
    }

    @Test
    fun `demo voice captions use supplied localized turns and wrap steps cleanly`() {
        val localized = listOf(
            "turn1-user" to "turn1-agent",
            "turn2-user" to "turn2-agent",
            "turn3-user" to "turn3-agent",
        )
        assertEquals(VoiceLiveState.DEMO_CAPTION_COUNT, VoiceLiveState.DEFAULT_DEMO_CAPTION_TURNS.size)
        assertEquals("turn1-user" to "turn1-agent", VoiceLiveState.captionTurnForStep(localized, 0))
        assertEquals("turn2-user" to "turn2-agent", VoiceLiveState.captionTurnForStep(localized, 1))
        assertEquals("turn3-user" to "turn3-agent", VoiceLiveState.captionTurnForStep(localized, 2))
        assertEquals("turn1-user" to "turn1-agent", VoiceLiveState.captionTurnForStep(localized, 3))
        assertEquals(
            VoiceLiveState.DEFAULT_DEMO_CAPTION_TURNS.first(),
            VoiceLiveState.captionTurnForStep(emptyList(), 0),
        )
    }
}

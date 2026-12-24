package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.ui.buildCompanionConnectRouteStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CompanionRouteAndStatusTest {
    @Test fun promotedComputerIsNotTheCurrentConnection() {
        val candidate = HostProfileDto("cabin", "Cabin PC", accountId = "b", tenantId = "team")
        val idle = LingerUiState(nativeCoreActive = true, settingsScope = SettingsScopeDto(
            activeHost = candidate, hosts = listOf(candidate), routeDiagnostics = RouteDiagnosticsDto(activeTier = "relay")))
        val status = buildCompanionConnectRouteStatus(idle)
        assertEquals(null, status.activeHost)
        assertEquals(null, status.routeDiagnostics)
        assertEquals("disconnected", status.phase)
    }


    @Test
    fun `resolveTransparentRoute distinguishes LAN Direct, Tailscale and E2EE Relay transparently`() {
        val relayHost = HostProfileDto(
            id = "relay_abc",
            name = "Studio Mac",
            mode = "relay",
            relayUrl = "wss://relay.lingerx.cloud",
            preferredRoute = RoutePreference.AUTO,
            tls = true,
        )
        val relayDiag = RouteDiagnosticsDto(
            activeTier = "relay",
            activeEndpoint = "wss://relay.lingerx.cloud",
            preferredRoute = RoutePreference.AUTO,
            relayHost = "relay.lingerx.cloud",
            staticPublicKeyPinned = true,
            spkiPinned = true,
            spkiPinCount = 2,
            e2eEncrypted = true,
            rttMs = 38L,
        )
        val relayState = resolveTransparentRoute(
            activeHost = relayHost,
            routeDiagnostics = relayDiag,
            activeRouteTier = "relay",
            activeVia = "relay",
            activeEndpoint = "wss://relay.lingerx.cloud",
            rttMs = 38,
            relayEncrypted = true,
        )
        assertEquals(RouteTierKind.RELAY, relayState.tier)
        assertEquals(38, relayState.rttMs)
        assertTrue(relayState.isEndToEndEncrypted)
        assertEquals("relay.lingerx.cloud", relayState.relayHost)
        assertTrue(relayState.staticPublicKeyPinned)
        assertTrue(relayState.spkiPinned)
        assertEquals(2, relayState.spkiPinCount)
        assertTrue(relayState.canTryLanUpgrade)

        // Tailscale route under pinned tailscale preference must not advertise auto LAN upgrade.
        val tsState = resolveTransparentRoute(
            activeHost = relayHost.copy(preferredRoute = RoutePreference.TAILSCALE),
            routeDiagnostics = RouteDiagnosticsDto(
                activeTier = "tailscale",
                activeEndpoint = "https://100.64.1.8:48210",
                preferredRoute = RoutePreference.TAILSCALE,
                e2eEncrypted = true,
                rttMs = 19L,
            ),
            activeRouteTier = "tailscale",
            activeVia = "fallback",
            activeEndpoint = "https://100.64.1.8:48210",
            rttMs = 19,
            relayEncrypted = false,
        )
        assertEquals(RouteTierKind.TAILSCALE, tsState.tier)
        assertEquals("", tsState.relayHost)
        assertTrue(tsState.isEndToEndEncrypted)
        assertFalse(tsState.canTryLanUpgrade)

        // Plain HTTP LAN host must NEVER claim E2EE lock.
        val plainLanHost = HostProfileDto(
            id = "lan_http",
            name = "Dev Box",
            mode = "companion",
            primaryUrl = "http://192.168.1.50:48210",
            tls = false,
            allowPlainHttp = true,
        )
        val plainLanState = resolveTransparentRoute(
            activeHost = plainLanHost,
            routeDiagnostics = null,
            activeRouteTier = "lan",
            activeVia = "primary",
            activeEndpoint = "http://192.168.1.50:48210",
            rttMs = 4,
            relayEncrypted = false,
        )
        assertEquals(RouteTierKind.LAN, plainLanState.tier)
        assertEquals(4, plainLanState.rttMs)
        assertFalse(plainLanState.isEndToEndEncrypted)
        assertFalse(plainLanState.spkiPinned)
        assertFalse(plainLanState.canTryLanUpgrade)
    }

    @Test
    fun `CoreScopeDto and QrDecodeResultDto decode Companion Cloud Relay metadata`() {
        val core = CoreBridgeJson.decodeFromString(
            CoreScopeDto.serializer(),
            """
            {
              "phase": "connected",
              "online": true,
              "rtt_ms": 27,
              "active_route_tier": "relay",
              "active_endpoint": "wss://relay.lingerx.cloud",
              "relay_encrypted": true,
              "relay_host": "relay.lingerx.cloud",
              "static_public_key_pinned": true,
              "spki_pinned": true,
              "route_diagnostics": {
                "active_tier": "relay",
                "active_endpoint": "wss://relay.lingerx.cloud",
                "preferred_route": "auto",
                "relay_host": "relay.lingerx.cloud",
                "static_public_key_pinned": true,
                "spki_pinned": true,
                "spki_pin_count": 2,
                "e2e_encrypted": true,
                "rtt_ms": 27,
                "upgrade_count": 1,
                "downgrade_count": 2,
                "last_transition": {
                  "kind": "downgrade",
                  "from_tier": "lan",
                  "to_tier": "relay",
                  "relay_host": "relay.lingerx.cloud",
                  "rtt_ms": 27,
                  "static_public_key_pinned": true,
                  "spki_pinned": true,
                  "reason": "auto_failover"
                }
              }
            }
            """.trimIndent(),
        )
        assertEquals("relay", core.activeRouteTier)
        assertEquals("relay.lingerx.cloud", core.relayHost)
        assertTrue(core.staticPublicKeyPinned)
        assertTrue(core.spkiPinned)
        assertNotNull(core.routeDiagnostics)
        assertEquals(2, core.routeDiagnostics?.spkiPinCount)
        assertEquals("auto_failover", core.routeDiagnostics?.lastTransition?.reason)

        val qr = CoreBridgeJson.decodeFromString(
            QrDecodeResultDto.serializer(),
            """
            {
              "found": true,
              "text": "linger://pair?d=eyJ2IjoxfQ",
              "is_pairing_uri": true,
              "mode": "relay",
              "kind": "pair",
              "host_name": "Studio Mac",
              "relay_count": 1,
              "static_public_key_pinned": true,
              "spki_pinned": true
            }
            """.trimIndent(),
        )
        assertTrue(qr.isRelayPairing())
        assertEquals(1, qr.relayCount)
        assertTrue(qr.staticPublicKeyPinned)
        assertTrue(qr.spkiPinned)
    }

    @Test
    fun `SettingsDepthController loads Companion status and handles TryLANUpgrade`() {
        val statusRelayJson = """
            {
              "has_active_host": true,
              "host_id": "relay_1",
              "host_name": "Studio Mac",
              "host_mode": "relay",
              "phase": "connected",
              "online": true,
              "preferred_route": "auto",
              "route_diagnostics": {
                "active_tier": "relay",
                "active_endpoint": "wss://relay.lingerx.cloud",
                "preferred_route": "auto",
                "relay_host": "relay.lingerx.cloud",
                "static_public_key_pinned": true,
                "spki_pinned": true,
                "spki_pin_count": 2,
                "e2e_encrypted": true,
                "rtt_ms": 44
              },
              "companion": {
                "available": true,
                "mode": "official",
                "configured": true,
                "authenticated": true,
                "vault_unlocked": true,
                "sync_enabled": true,
                "relay_enabled": true,
                "plan": "companion_pro",
                "entitlement_state": "active",
                "local_features_free": true,
                "last_synced_at": "2026-12-13T18:15:00Z",
                "cloud_snapshot_count": 12,
                "total_snapshot_count": 15,
                "quotas": {"snapshot_retention_days": 90}
              }
            }
        """.trimIndent()
        val upgradeJson = """
            {
              "upgraded": true,
              "route_diagnostics": {
                "active_tier": "lan",
                "active_endpoint": "ws://192.168.1.42:7787",
                "preferred_route": "auto",
                "e2e_encrypted": true,
                "rtt_ms": 6,
                "upgrade_count": 1
              }
            }
        """.trimIndent()
        val statusLanJson = statusRelayJson.replace("\"active_tier\": \"relay\"", "\"active_tier\": \"lan\"")

        var upgraded = false
        val dispatched = mutableListOf<String>()
        val toasts = mutableListOf<String>()
        val gateway = object : SettingsDepthGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched += type
                return when (type) {
                    "settings.companion.status" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(if (upgraded) statusLanJson else statusRelayJson),
                    )
                    "host.tryLanUpgrade" -> {
                        upgraded = true
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(upgradeJson),
                        )
                    }
                    else -> ActionResponseDto(ok = false, message = "unexpected $type")
                }
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = SettingsDepthController(
                scope = scope,
                gateway = gateway,
                onShowToast = { msg, _ -> toasts += msg },
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )
            controller.loadCompanionStatus()
            val loaded = controller.state.value.companion
            assertTrue(loaded.loaded)
            assertFalse(loaded.loading)
            assertEquals("companion_pro", loaded.data.companion?.plan)
            assertEquals(12, loaded.data.companion?.cloudSnapshotCount)
            assertEquals("2026-12-13 18:15 UTC", formatCompactIsoTimestamp(loaded.data.companion?.lastSyncedAt))
            assertEquals("relay", loaded.data.routeDiagnostics.activeTier)
            assertTrue(loaded.data.routeDiagnostics.staticPublicKeyPinned)

            controller.tryLanUpgrade(
                upgradedToastFormatter = { ms -> "Upgraded ($ms ms)" },
                notAvailableToast = "Unavailable",
            )
            val after = controller.state.value.companion
            assertEquals("lan", after.data.routeDiagnostics.activeTier)
            assertEquals(listOf("Upgraded (6 ms)"), toasts)
            assertTrue(dispatched.contains("host.tryLanUpgrade"))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `buildCompanionConnectRouteStatus falls back to settingsScope host and diagnostics`() {
        val fallbackHost = HostProfileDto(
            id = "host_fallback",
            name = "Studio Mac",
            mode = "relay",
            relayUrl = "wss://relay.lingerx.cloud",
        )
        val fallbackDiag = RouteDiagnosticsDto(
            activeTier = "relay",
            activeEndpoint = "wss://relay.lingerx.cloud",
            relayHost = "relay.lingerx.cloud",
            staticPublicKeyPinned = true,
            spkiPinned = true,
            rttMs = 31L,
        )
        val state = LingerUiState(
            core = CoreScopeDto(
                phase = "connected",
                online = true,
                activeHost = null,
                routeDiagnostics = null,
                activeRouteTier = "relay",
                activeVia = "relay",
                activeEndpoint = "wss://relay.lingerx.cloud",
                rttMs = 31,
                relayEncrypted = true,
                relayHost = "relay.lingerx.cloud",
                staticPublicKeyPinned = true,
                spkiPinned = true,
            ),
            settingsScope = SettingsScopeDto(
                activeHost = fallbackHost,
                routeDiagnostics = fallbackDiag,
            ),
        )
        val status = buildCompanionConnectRouteStatus(state)
        assertEquals(fallbackHost, status.activeHost)
        assertEquals(fallbackDiag, status.routeDiagnostics)
        assertEquals("connected", status.phase)
        assertTrue(status.online)
        assertEquals("relay", status.activeRouteTier)
        assertEquals(31, status.rttMs)
        assertTrue(status.relayEncrypted)
        assertTrue(status.staticPublicKeyPinned)
        assertTrue(status.spkiPinned)
    }
}

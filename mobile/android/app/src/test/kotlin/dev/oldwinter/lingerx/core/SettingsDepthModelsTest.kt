package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsDepthModelsTest {

    @Test
    fun `DTOs decode full snake case and mixed camelCase payloads with resilient defaults`() {
        val rules = CoreBridgeJson.decodeFromString(
            SettingsRulesResponseDto.serializer(),
            """
            {
              "version": 5,
              "demo": true,
              "rules": [
                {"id": "r1", "text": "Shadow candidate", "status": "shadow", "source": "learned", "mandate": "create", "pinned": false},
                {"id": "r2", "text": "Pinned active", "status": "active", "source": "user", "mandate": "create_and_delegate", "pinned": true}
              ],
              "divergences": [
                {"id": "d1", "rule_id": "r1", "matter": "PR #12", "taken_action": "noop", "shadow_action": "checklist"}
              ]
            }
            """.trimIndent(),
        )
        assertEquals(5, rules.version)
        assertTrue(rules.demo)
        assertEquals(2, rules.rules.size)
        assertTrue(rules.rules[0].isShadow)
        assertFalse(rules.rules[1].isShadow)
        assertEquals("PR #12", rules.divergences.single().matter)

        val profile = CoreBridgeJson.decodeFromString(
            SettingsProfileResponseDto.serializer(),
            """
            {
              "account": {"name": "Alex", "email": "alex@linger.dev", "organization": "Studio", "bio": "Builder"},
              "personal": {
                "current": {"id": "rev_2", "markdown": "# Style\n- Concise"},
                "history": [{"id": "rev_1", "markdown": "# Old"}]
              },
              "insights": [{"id": "ins_1", "dimension": "schedule", "statement": "Protects mornings"}]
            }
            """.trimIndent(),
        )
        assertEquals("Alex", profile.account?.name)
        assertEquals("rev_2", profile.personal?.current?.id)
        assertEquals(1, profile.personal?.history?.size)
        assertEquals("schedule", profile.insights.single().dimension)

        val integrations = CoreBridgeJson.decodeFromString(
            SettingsIntegrationsResponseDto.serializer(),
            """
            {
              "external_apps": {"provider_configured": true, "apps": [{"key": "github", "display_name": "GitHub"}]},
              "connections": [{"id": "c1", "provider": "github", "status": "connected", "identity_label": "@alex", "auto_reminders": true, "revision": 4}],
              "web_search": {
                "can_save_keys": true,
                "default_search": "brave",
                "backends": [{"id": "brave", "name": "Brave", "status": "ready", "key_state": "saved", "keyless": false}]
              },
              "voice_policy": {
                "voice_media_supported": true,
                "live_enabled": true,
                "soniox_key": {"source": "saved", "can_save": true, "configured": true},
                "xai_key": {"source": "environment", "can_save": false, "configured": true}
              }
            }
            """.trimIndent(),
        )
        assertEquals("github · @alex", integrations.connections.single().displayTitle)
        assertTrue(integrations.webSearch.backends.single().hasSavedKey)
        assertTrue(integrations.webSearch.backends.single().canSelectAsDefault)
        assertTrue(integrations.voicePolicy?.xaiKey?.isEnvironmentManaged == true)
        assertTrue(integrations.voicePolicy?.sonioxKey?.isReady == true)

        val edge = CoreBridgeJson.decodeFromString(
            SettingsEdgeResponseDto.serializer(),
            """
            {
              "prefs": {"enabled": true, "backend": "llama_cpp", "bridge_url": "http://127.0.0.1:11435", "max_memory_mb": 2048, "min_battery_percent": 15, "thermal_guard": "strict", "secret_guard_mode": "warn"},
              "status": {
                "enabled": true,
                "active_backend": "builtin",
                "bridge_reachable": false,
                "telemetry": {"battery_percent": 82, "available_memory_mb": 3200, "thermal": "nominal"},
                "models": [{"id": "tiny-text-0.5b", "display_name": "Tiny Text 0.5B", "quant": "Q4_K_M", "memory_bytes": 503316480, "state": "loaded"}]
              },
              "active_backend_label": "Built-in",
              "cache_stats": {"embeddings": 42, "memory_entries": 18, "wiki_nodes": 24}
            }
            """.trimIndent(),
        )
        assertTrue(edge.prefs.enabled)
        assertEquals(2048, edge.prefs.maxMemoryMb)
        assertTrue(edge.status.models.single().isLoaded)
        assertEquals(42L, edge.cacheStats.embeddings)

        val privacy = CoreBridgeJson.decodeFromString(
            SettingsPrivacyOverviewResponseDto.serializer(),
            """
            {
              "computer_id": "comp_1",
              "computer_name": "Studio Mac",
              "glossary_count": 14,
              "computers": [{"computer_id": "comp_1", "display_name": "Studio Mac", "status": "online", "online": true}],
              "overview": {
                "computer_id": "comp_1",
                "policy": {"mode": "strict", "local_classifier_enabled": true},
                "session_audit": {"total_masked": 37, "total_rehydrated": 35, "blocked_count": 2},
                "pending_decisions": [{"decision_id": "dec_1", "endpoint": "anthropic/claude", "reason": "PII", "entity_counts": {"ORG": 2}}],
                "savings": {
                  "monthKey": "2026-12",
                  "referenceModelId": "claude-sonnet-4",
                  "month_saved_usd": 18.42,
                  "total_saved_tokens": 1420000,
                  "local_offload_ratio_pct": 74.0,
                  "month_cloud_spent_usd": 6.35,
                  "total_local_calls": 148,
                  "total_cloud_calls": 52,
                  "per_task": [{"taskKind": "meeting_notes", "localCalls": 46, "cloudCalls": 14, "savedUsd": 6.12}]
                }
              }
            }
            """.trimIndent(),
        )
        assertEquals(14, privacy.glossaryCount)
        assertEquals("2026-12", privacy.overview?.savings?.monthKey)
        assertEquals(18.42, privacy.overview?.savings?.monthSavedUsd ?: 0.0, 0.001)
        assertEquals("meeting_notes", privacy.overview?.savings?.perTask?.single()?.taskKind)
        assertEquals(6.12, privacy.overview?.savings?.perTask?.single()?.savedUsd ?: 0.0, 0.001)

        val push = CoreBridgeJson.decodeFromString(
            SettingsPushStateDto.serializer(),
            """
            {
              "host_id": "h1",
              "host_name": "Studio Mac",
              "has_active_host": true,
              "push_enabled": true,
              "push_replies": true,
              "push_decisions": false,
              "push_when_active": true,
              "push_service_url": "https://relay.heylinger.com",
              "status": {"enabled": true, "grant_active": true, "effective_transport": "direct_fcm", "token_preview": "fcm_...3456"}
            }
            """.trimIndent(),
        )
        assertTrue(push.pushEnabled)
        assertFalse(push.pushDecisions)
        assertEquals("direct_fcm", push.status.effectiveTransport)
        assertEquals("fcm_...3456", push.status.tokenPreview)

        // Resilient empty objects
        assertTrue(CoreBridgeJson.decodeFromString(SettingsRulesResponseDto.serializer(), "{}").rules.isEmpty())
        assertNull(CoreBridgeJson.decodeFromString(SettingsProfileResponseDto.serializer(), "{}").account)
        assertTrue(CoreBridgeJson.decodeFromString(SettingsIntegrationsResponseDto.serializer(), "{}").connections.isEmpty())
        assertFalse(CoreBridgeJson.decodeFromString(SettingsEdgeResponseDto.serializer(), "{}").prefs.enabled)
        assertNull(CoreBridgeJson.decodeFromString(SettingsPrivacyOverviewResponseDto.serializer(), "{}").overview)
        assertFalse(CoreBridgeJson.decodeFromString(SettingsPushStateDto.serializer(), "{}").pushEnabled)
    }

    @Test
    fun `partitionProactiveRules groups shadow vs active, prioritizes pinned, and filters queries`() {
        val rules = listOf(
            ProactiveRuleDto(id = "a1", text = "Summarize morning CI failures", status = "active", source = "user", mandate = "create", pinned = false),
            ProactiveRuleDto(id = "s1", text = "Draft release checklist", status = "shadow", source = "learned", mandate = "none", pinned = false),
            ProactiveRuleDto(id = "a2", text = "Flag calendar conflicts", status = "active", source = "learned", mandate = "create_and_delegate", pinned = true),
        )
        val divs = listOf(
            ProactiveShadowDivergenceDto(id = "d1", ruleId = "s1", matter = "PR #42", takenAction = "skip", shadowAction = "checklist"),
        )

        val all = partitionProactiveRules(rules, divs)
        assertEquals(listOf("s1"), all.shadow.map { it.id })
        assertEquals(listOf("a2", "a1"), all.active.map { it.id }) // pinned first
        assertEquals(1, all.divergencesByRuleId["s1"]?.size)

        val filtered = partitionProactiveRules(rules, divs, filterQuery = "checklist")
        assertEquals(listOf("s1"), filtered.shadow.map { it.id })
        assertTrue(filtered.active.isEmpty())
    }

    @Test
    fun `privacy savings formatting matches legacy cockpit rules`() {
        assertEquals(0.0, PrivacySavingsFormat.clampOffloadRatioPct(-12.5), 0.001)
        assertEquals(100.0, PrivacySavingsFormat.clampOffloadRatioPct(132.0), 0.001)
        assertEquals(74.5, PrivacySavingsFormat.clampOffloadRatioPct(74.5), 0.001)

        assertEquals("$0.00", PrivacySavingsFormat.formatUsd(-5.0))
        assertEquals("$18.42", PrivacySavingsFormat.formatUsd(18.42))
        assertEquals("-$6.12", PrivacySavingsFormat.formatTaskSavedUsd(6.12))
        assertEquals("-", PrivacySavingsFormat.formatTaskSavedUsd(0.0))

        assertEquals("0", PrivacySavingsFormat.formatCompactTokens(-10L))
        assertEquals("850", PrivacySavingsFormat.formatCompactTokens(850L))
        assertEquals("12.5k", PrivacySavingsFormat.formatCompactTokens(12_500L))
        assertEquals("1.42M", PrivacySavingsFormat.formatCompactTokens(1_420_000L))
    }

    @Test
    fun `edge guardrail validation clamps memory battery thermal backend and loopback URLs`() {
        assertEquals(1024, EdgeGuardrailRules.normalizeMaxMemoryMb(0))
        assertEquals(256, EdgeGuardrailRules.normalizeMaxMemoryMb(128))
        assertEquals(4096, EdgeGuardrailRules.normalizeMaxMemoryMb(8192))
        assertEquals(2048, EdgeGuardrailRules.normalizeMaxMemoryMb(2048))

        assertEquals(20, EdgeGuardrailRules.normalizeMinBatteryPercent(0))
        assertEquals(5, EdgeGuardrailRules.normalizeMinBatteryPercent(1))
        assertEquals(80, EdgeGuardrailRules.normalizeMinBatteryPercent(95))
        assertEquals(15, EdgeGuardrailRules.normalizeMinBatteryPercent(15))

        assertEquals("strict", EdgeGuardrailRules.normalizeThermalGuard("STRICT"))
        assertEquals("off", EdgeGuardrailRules.normalizeThermalGuard("off"))
        assertEquals("balanced", EdgeGuardrailRules.normalizeThermalGuard("unknown"))

        assertEquals("warn", EdgeGuardrailRules.normalizeSecretGuardMode("WARN"))
        assertEquals("block", EdgeGuardrailRules.normalizeSecretGuardMode("anything"))

        assertEquals("builtin", EdgeGuardrailRules.backendTier("builtin"))
        assertEquals("bridge", EdgeGuardrailRules.backendTier("llama_cpp"))
        assertEquals("bridge", EdgeGuardrailRules.backendTier("litert"))
        assertEquals("auto", EdgeGuardrailRules.backendTier("auto"))

        assertTrue(EdgeGuardrailRules.isLoopbackBridgeUrl(""))
        assertTrue(EdgeGuardrailRules.isLoopbackBridgeUrl("http://127.0.0.1:11435"))
        assertTrue(EdgeGuardrailRules.isLoopbackBridgeUrl("http://localhost:8080"))
        assertFalse(EdgeGuardrailRules.isLoopbackBridgeUrl("https://evil.example.com"))
    }

    @Test
    fun `push token helper classifies and masks tokens without exposing secrets`() {
        assertEquals("expo", PushTokenHelper.classify("ExpoPushToken[abcdefgh12345678]"))
        assertEquals("fcm", PushTokenHelper.classify("fcm:sample_device_token_12345678"))
        assertEquals("apns", PushTokenHelper.classify("a".repeat(64)))
        assertEquals("unknown", PushTokenHelper.classify("short"))

        assertEquals("", PushTokenHelper.mask(""))
        assertEquals("....", PushTokenHelper.mask("1234567890"))
        val masked = PushTokenHelper.mask("fcm_super_secret_token_9876")
        assertEquals("fcm_...9876", masked)
        assertFalse(masked.contains("secret"))
    }

    @Test
    fun `controller flows cover all 6 sections and handle preview mode safely`() {
        val dispatched = mutableListOf<Pair<String, JsonObject?>>()
        var refreshedCount = 0
        val toasts = mutableListOf<Pair<String, Boolean>>()

        val fakeGateway = object : SettingsDepthGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched += type to (payload as? JsonObject)
                return when (type) {
                    "settings.rules.list", "settings.rules.promote" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"version": 2, "rules": [{"id": "r1", "text": "Rule 1", "status": "active", "pinned": true}]}""",
                        ),
                    )
                    "settings.profile.get" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"account": {"name": "Alex", "email": "a@b.c"}, "personal": {"current": {"id": "rev1", "markdown": "# Hi"}}, "insights": [{"id": "i1", "dimension": "work", "statement": "Focus"}]}""",
                        ),
                    )
                    "settings.profile.deleteInsight" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"deleted": true, "insight_id": "i1"}"""),
                    )
                    "settings.integrations.get" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"connections": [{"id": "c1", "provider": "github", "status": "connected", "auto_reminders": false, "revision": 1}], "web_search": {"can_save_keys": true, "default_search": "brave", "backends": [{"id": "brave", "name": "Brave", "status": "ready", "key_state": "saved"}]}}""",
                        ),
                    )
                    "settings.integrations.toggleAutoReminders" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"connection": {"id": "c1", "provider": "github", "status": "connected", "auto_reminders": true, "revision": 2}}""",
                        ),
                    )
                    "settings.edge.get", "settings.edge.setEnabled" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"prefs": {"enabled": true, "max_memory_mb": 1024}, "status": {"enabled": true, "active_backend": "builtin", "models": [{"id": "tiny-text-0.5b", "state": "ready"}]}, "cache_stats": {"embeddings": 10}}""",
                        ),
                    )
                    "settings.privacy.overview" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"computer_id": "comp_1", "computer_name": "Mac", "glossary_count": 5, "overview": {"computer_id": "comp_1", "policy": {"mode": "standard", "local_classifier_enabled": true}, "pending_decisions": [{"decision_id": "dec_1", "reason": "Check"}], "savings": {"month_saved_usd": 5.0, "total_local_calls": 10}}}""",
                        ),
                    )
                    "settings.privacy.decide" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"computer_id": "comp_1", "decision_id": "dec_1", "choice": "fallback_local", "submitted": true}"""),
                    )
                    "settings.push.get", "push.configure" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"host_id": "h1", "has_active_host": true, "push_enabled": true, "push_replies": true, "push_decisions": true, "status": {"enabled": true, "grant_active": true, "token_preview": "fcm_...9999"}}""",
                        ),
                    )
                    else -> ActionResponseDto(ok = false, code = "UNKNOWN", message = "unexpected $type")
                }
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val ctrl = SettingsDepthController(
                scope = scope,
                gateway = fakeGateway,
                onRefreshSettingsScope = { refreshedCount++ },
                onShowToast = { msg, err -> toasts += msg to err },
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )

            ctrl.loadRules()
            assertEquals(1, ctrl.state.value.rules.rules.size)
            ctrl.promoteRule("r1", successToast = "Promoted")
            assertEquals("Promoted", toasts.last().first)

            ctrl.loadProfile()
            assertEquals("Alex", ctrl.state.value.profile.account?.name)
            ctrl.deleteInsight("i1", successToast = "Removed")
            assertTrue(ctrl.state.value.profile.insights.isEmpty())

            ctrl.loadIntegrations()
            val conn = ctrl.state.value.integrations.connections.single()
            assertFalse(conn.autoReminders)
            ctrl.toggleAutoReminders(conn, true)
            assertTrue(ctrl.state.value.integrations.connections.single().autoReminders)

            ctrl.loadEdge()
            ctrl.setEdgeEnabled(true)
            assertTrue(ctrl.state.value.edge.data.prefs.enabled)
            assertTrue(refreshedCount >= 1)

            ctrl.loadPrivacyOverview()
            assertEquals(1, ctrl.state.value.privacy.overview?.pendingDecisions?.size)
            ctrl.submitPrivacyDecision("dec_1", PrivacyDecisionChoice.FALLBACK_LOCAL, successToast = "Sent")
            assertTrue(ctrl.state.value.privacy.overview?.pendingDecisions?.isEmpty() == true)

            ctrl.loadPushState()
            ctrl.configurePush(
                enabled = true,
                replies = true,
                decisions = true,
                whenActive = false,
                serviceUrl = "https://relay.heylinger.com",
                manualToken = "fcm_demo_secret_token_9999",
                successToast = "Saved",
            )
            assertTrue(ctrl.state.value.push.data.pushEnabled)
            assertEquals("fcm_...9999", ctrl.state.value.push.data.status.tokenPreview)
            val pushCall = dispatched.last { it.first == "push.configure" }.second
            assertNotNull(pushCall)
            assertEquals(true, pushCall?.get("enabled")?.jsonPrimitive?.booleanOrNull)

            // Preview mode must never crash.
            val previewCtrl = SettingsDepthController(
                scope = scope,
                gateway = PreviewSettingsDepthGateway,
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )
            previewCtrl.loadRules()
            previewCtrl.loadProfile()
            previewCtrl.loadIntegrations()
            previewCtrl.loadEdge()
            previewCtrl.loadPrivacyOverview()
            previewCtrl.loadPushState()
            assertTrue(previewCtrl.state.value.rules.loaded)
            assertTrue(previewCtrl.state.value.profile.loaded)
            assertTrue(previewCtrl.state.value.integrations.loaded)
            assertTrue(previewCtrl.state.value.edge.loaded)
            assertTrue(previewCtrl.state.value.privacy.loaded)
            assertTrue(previewCtrl.state.value.push.loaded)
        } finally {
            scope.cancel()
        }
    }
}

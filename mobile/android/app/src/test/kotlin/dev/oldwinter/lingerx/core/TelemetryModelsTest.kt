package dev.oldwinter.lingerx.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TelemetryModelsTest {

    @Test
    fun `context gauge mapper enforces composer threshold and semantic tone bands`() {
        val quiet = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a1",
                availability = ContextAvailability.EXACT,
                contextWindow = 200_000L,
                compactionThresholdTokens = 160_000L,
                lastUsage = RoomContextLastUsageDto(
                    input = 8_000L,
                    cacheRead = 32_000L,
                    contextUsedTokens = 48_200L,
                    occupancyPct = 24.1,
                ),
            ),
        )
        assertFalse(quiet.isDashed)
        assertFalse(quiet.showNumericPercentInComposer)
        assertEquals(ContextOccupancyTone.MUTED, quiet.tone)
        assertEquals(80.0, quiet.cacheHitPct ?: 0.0, 0.1)

        val sixtyTwo = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a2",
                availability = ContextAvailability.EXACT,
                contextWindow = 100_000L,
                lastUsage = RoomContextLastUsageDto(contextUsedTokens = 62_000L, occupancyPct = 62.0),
            ),
        )
        assertTrue(sixtyTwo.showNumericPercentInComposer)
        assertEquals(ContextOccupancyTone.MUTED, sixtyTwo.tone)

        val warn = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a3",
                availability = ContextAvailability.EXACT,
                contextWindow = 100_000L,
                lastUsage = RoomContextLastUsageDto(contextUsedTokens = 72_000L, occupancyPct = 72.0),
            ),
        )
        assertTrue(warn.showNumericPercentInComposer)
        assertEquals(ContextOccupancyTone.WARN, warn.tone)

        val bad = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a4",
                availability = ContextAvailability.EXACT,
                contextWindow = 100_000L,
                lastUsage = RoomContextLastUsageDto(contextUsedTokens = 88_000L, occupancyPct = 88.0),
            ),
        )
        assertTrue(bad.showNumericPercentInComposer)
        assertEquals(ContextOccupancyTone.BAD, bad.tone)

        // Near compaction trigger (>=90% of compaction threshold) escalates to BAD even under 65% of full window.
        val nearCompaction = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a5",
                availability = ContextAvailability.EXACT,
                contextWindow = 200_000L,
                compactionThresholdTokens = 100_000L,
                lastUsage = RoomContextLastUsageDto(contextUsedTokens = 92_000L, occupancyPct = 46.0),
            ),
        )
        assertEquals(ContextOccupancyTone.BAD, nearCompaction.tone)

        // Stale post-compaction and unavailable render dashed ring with hidden percent.
        val stale = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a6",
                availability = ContextAvailability.STALE_POST_COMPACTION,
                contextWindow = 200_000L,
                lastUsage = RoomContextLastUsageDto(contextUsedTokens = 150_000L, occupancyPct = 75.0),
            ),
        )
        assertTrue(stale.isDashed)
        assertFalse(stale.showNumericPercentInComposer)
        assertEquals(ContextOccupancyTone.UNAVAILABLE, stale.tone)

        val unavailable = ContextGaugeMapper.fromAgent(null)
        assertTrue(unavailable.isDashed)
        assertEquals(0f, unavailable.progressFraction, 0.001f)
        assertEquals(ContextOccupancyTone.UNAVAILABLE, unavailable.tone)

        // Over-window legacy 13M / 1M payload must degrade cleanly to UNAVAILABLE instead of red 100%.
        val overWindowItem = RoomAgentContextTelemetryDto(
            agentActorId = "a_over",
            runtimeType = "antigravity",
            availability = ContextAvailability.EXACT,
            contextWindow = 1_000_000L,
            lastUsage = RoomContextLastUsageDto(
                input = 489_000L,
                cacheRead = 13_000_000L,
                output = 47_400L,
                reasoning = 7_400L,
                contextUsedTokens = 13_536_400L,
                occupancyPct = 100.0,
                cacheHitPct = 96.4,
            ),
        )
        val degraded = ContextGaugeMapper.fromAgent(overWindowItem)
        assertEquals(ContextAvailability.UNAVAILABLE, degraded.availability)
        assertTrue(degraded.isDashed)
        assertNull(degraded.occupancyPct)
        assertFalse(degraded.showNumericPercentInComposer)
        assertEquals(ContextOccupancyTone.UNAVAILABLE, degraded.tone)
        assertFalse(degraded.isByorUnavailable)
        assertTrue(ContextBarMapper.build(overWindowItem).bar.segments.isEmpty())

        // External BYOR without session totals uses BYOR-specific unavailable copy;
        // once session totals exist or on non-BYOR runtimes, generic unavailable copy is used.
        val byorEmpty = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a_byor_empty",
                runtimeType = "gemini",
                availability = ContextAvailability.UNAVAILABLE,
            ),
        )
        assertTrue(byorEmpty.isByorUnavailable)

        val byorWithSession = ContextGaugeMapper.fromAgent(
            RoomAgentContextTelemetryDto(
                agentActorId = "a_byor_session",
                runtimeType = "gemini",
                availability = ContextAvailability.UNAVAILABLE,
                sessionUsage = RoomContextSessionUsageDto(totalTokens = 50_000L, runCount = 1),
            ),
        )
        assertFalse(byorWithSession.isByorUnavailable)
        assertFalse(unavailable.isByorUnavailable)

        // ContextBarMapper must not double-count reasoning (already included in output).
        val validBar = ContextBarMapper.build(
            RoomAgentContextTelemetryDto(
                agentActorId = "a_ok",
                availability = ContextAvailability.EXACT,
                contextWindow = 1_000_000L,
                lastUsage = RoomContextLastUsageDto(
                    input = 10_000L,
                    cacheRead = 190_000L,
                    output = 4_000L,
                    reasoning = 1_500L,
                    contextUsedTokens = 204_000L,
                    occupancyPct = 20.4,
                ),
            ),
        )
        assertEquals(4_000L, validBar.outputAndReasoningTokens)
    }

    @Test
    fun `selectPrimaryAgent picks highest exact occupancy and falls back gracefully`() {
        val byor = RoomAgentContextTelemetryDto(agentActorId = "byor", availability = ContextAvailability.UNAVAILABLE)
        val low = RoomAgentContextTelemetryDto(
            agentActorId = "low",
            availability = ContextAvailability.EXACT,
            lastUsage = RoomContextLastUsageDto(occupancyPct = 22.0),
        )
        val high = RoomAgentContextTelemetryDto(
            agentActorId = "high",
            availability = ContextAvailability.EXACT,
            lastUsage = RoomContextLastUsageDto(occupancyPct = 68.0),
        )
        assertEquals("high", ContextGaugeMapper.selectPrimaryAgent(listOf(byor, low, high))?.agentActorId)
        assertEquals("byor", ContextGaugeMapper.selectPrimaryAgent(listOf(byor))?.agentActorId)
        assertNull(ContextGaugeMapper.selectPrimaryAgent(emptyList()))
    }

    @Test
    fun `segmented bar math handles proportions overflow markers and zero totals safely`() {
        val empty = SegmentedBarMath.normalize(emptyList(), total = 0.0)
        assertTrue(empty.segments.isEmpty())
        assertTrue(empty.markers.isEmpty())

        val normal = SegmentedBarMath.normalize(
            segments = listOf(
                SegmentedBarSegmentData("a", 25.0, TelemetryColorKey.OK),
                SegmentedBarSegmentData("b", 50.0, TelemetryColorKey.KV),
                SegmentedBarSegmentData("zero", 0.0, TelemetryColorKey.APPS),
                SegmentedBarSegmentData("neg", -10.0, TelemetryColorKey.BAD),
            ),
            total = 100.0,
            markers = listOf(SegmentedBarMarkerData("ceiling", 80.0)),
        )
        assertEquals(2, normal.segments.size)
        assertEquals(0.25f, normal.segments[0].fraction, 0.001f)
        assertEquals(0.50f, normal.segments[1].fraction, 0.001f)
        assertEquals(0.80f, normal.markers.single().fraction, 0.001f)

        // When segment sum exceeds declared total, denominator expands to sum so bars never overflow 100%.
        val overflow = SegmentedBarMath.normalize(
            segments = listOf(
                SegmentedBarSegmentData("a", 60.0, TelemetryColorKey.WEIGHTS),
                SegmentedBarSegmentData("b", 60.0, TelemetryColorKey.KV),
            ),
            total = 100.0,
        )
        assertEquals(120.0, overflow.total, 0.01)
        assertEquals(0.5f, overflow.segments[0].fraction, 0.001f)
        assertEquals(0.5f, overflow.segments[1].fraction, 0.001f)
    }

    @Test
    fun `memory ledger mapper reconciles full system telemetry and falls back to pools`() {
        val sys = TelemetryPreviewFixtures.systemTelemetry()
        val ledger = MemoryLedgerMapper.build(sys.telemetry?.hardware?.memory, emptyList(), isUnifiedHint = true)
        assertNotNull(ledger)
        assertTrue(ledger!!.isUnified)
        assertNotNull(ledger.safeCeilingBytes)
        assertEquals(1, ledger.bar.markers.size)
        assertTrue(ledger.items.any { it.id == "pinned" })
        assertTrue(ledger.items.any { it.id == "weights" })
        assertTrue(ledger.items.any { it.id == "kv" })
        assertTrue(ledger.items.any { it.id == "multimodal" })
        assertTrue(ledger.items.any { it.id == "voice" })
        assertTrue(ledger.bar.segments.sumOf { it.fraction.toDouble() } <= 1.001)

        // Fallback when SystemTelemetry is absent (older TeamHub server)
        val poolFallback = MemoryLedgerMapper.build(
            memory = null,
            pools = listOf(LocalModelPoolDto(id = "uma", kind = "unified", totalBytes = 24_000L, usedBytes = 12_000L)),
        )
        assertNotNull(poolFallback)
        assertEquals(12_000L, poolFallback!!.usedBytes)
        assertEquals(12_000L, poolFallback.freeBytes)
        assertNull(poolFallback.safeCeilingBytes)

        // Completely empty input does not crash.
        assertNull(MemoryLedgerMapper.build(memory = null, pools = emptyList()))
    }

    @Test
    fun `telemetry DTOs decode modern payloads and survive missing legacy fields`() {
        // Legacy minimal JSON payloads must decode with defaults without throwing.
        val legacyCtx = CoreBridgeJson.decodeFromString<RoomContextTelemetryResponseDto>("""{"room_id":"r1"}""")
        assertFalse(legacyCtx.supported)
        assertTrue(legacyCtx.items.isEmpty())

        val legacyRun = CoreBridgeJson.decodeFromString<RoomRunStatusDto>("""{"run_id":"run_1","status":"active"}""")
        assertNull(legacyRun.usage)
        assertNull(legacyRun.failure)

        val legacyLocalModel = CoreBridgeJson.decodeFromString<LocalModelDto>("""{"id":"m1","name":"Model"}""")
        assertFalse(legacyLocalModel.isMoE)
        assertFalse(legacyLocalModel.hasPostureStepDown)
        assertTrue(legacyLocalModel.effectiveCapabilities.isEmpty())

        // Modern enriched LocalModelDto with MoE, BPW, capabilities, speed, quality, posture step-down.
        val modernModel = CoreBridgeJson.decodeFromString<LocalModelDto>(
            """
            {
              "id": "qwen3-30b-a3b:Q4_K_M",
              "name": "Qwen3 30B-A3B",
              "quant": "Q4_K_M",
              "architecture": "moe",
              "parameters": "30B",
              "active_parameters": "3B",
              "bits_per_weight": 4.5,
              "capabilities": ["vision","tool_use","reasoning","coding","multilingual"],
              "prompt_tokens_per_second": 540.0,
              "tokens_per_second": 68.5,
              "quality_score": 91,
              "degraded": true,
              "requested_posture": {"context_tokens": 65536, "slots": 4},
              "effective_posture": {"context_tokens": 32768, "slots": 2}
            }
            """.trimIndent(),
        )
        assertTrue(modernModel.isMoE)
        assertTrue(modernModel.hasPostureStepDown)
        assertEquals(5, modernModel.effectiveCapabilities.size)
        assertEquals(91, modernModel.qualityScore)

        // Modern RunScope with Go PascalCase ParsedPresentationEvent.Usage
        val scope = CoreBridgeJson.decodeFromString<RunScopeDto>(
            """
            {
              "run_id": "run_9",
              "events": [
                {
                  "Ordinal": 1,
                  "Type": "usage.updated",
                  "Usage": {
                    "model": "localmodels/qwen3-4b:Q4_K_M",
                    "granularity": "delta",
                    "started_at_unix_ms": 1700000001000,
                    "first_item_at_unix_ms": 1700000001450,
                    "responded_at_unix_ms": 1700000003850,
                    "cumulative_usage": {"input": 1200, "cache_read": 4800, "cache_write": 300, "output": 700, "reasoning": 100},
                    "request_count": 2,
                    "tool_count": 3,
                    "tool_error_count": 1,
                    "tool_total_ms": 620,
                    "kv_hit_ratio": 0.41,
                    "kv_degraded_reason": "prefix_eviction"
                  }
                },
                {
                  "Ordinal": 2,
                  "Type": "activity.started",
                  "ActivityID": "act_cmp",
                  "Kind": "recovery",
                  "Title": "context_compaction"
                },
                {
                  "Ordinal": 3,
                  "Type": "activity.finished",
                  "ActivityID": "act_cmp",
                  "Outcome": "succeeded"
                }
              ]
            }
            """.trimIndent(),
        )
        val folded = RunPresentationFold.fold(
            events = scope.events,
            meta = RoomRunStatusDto(
                runId = "run_9",
                status = RunStatus.COMPLETED,
                createdAt = "2023-11-14T22:13:20.500Z",
            ),
        )
        val turn = folded.turnTelemetry
        assertNotNull(turn)
        assertEquals(7100L, turn!!.totalTokens)
        assertEquals(80.0, turn.cacheHitPct ?: 0.0, 0.1)
        assertEquals(3, turn.toolCount)
        assertEquals(1, turn.toolErrorCount)
        assertEquals(620L, turn.toolTotalMs)
        assertEquals("prefix_eviction", turn.kvDegradedReason)
        assertEquals(1L, turn.compactionCount)
        assertTrue(turn.phases.any { it.kind == TurnPhaseKind.FIRST_OUTPUT && it.granularity == "delta" && it.durationMs == 450L })
        assertTrue(turn.phases.any { it.kind == TurnPhaseKind.DECODE && it.durationMs == 2400L })
        assertTrue(turn.phases.any { it.kind == TurnPhaseKind.TOOLS && it.durationMs == 620L })
        assertTrue(folded.activities.single().isCompactionMilestone)
    }

    @Test
    fun `ops controller hydrates system telemetry usage summary and detected BYOK backend`() = runBlocking {
        val gateway = object : OpsCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "ops.compute.refresh" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """
                        {
                          "computers": [{"computer_id":"comp_1","display_name":"Studio Mac","status":"online"}],
                          "selected_computer_id": "comp_1",
                          "system_telemetry": {
                            "computer_id": "comp_1",
                            "display_name": "Studio Mac",
                            "online": true,
                            "supported": true,
                            "telemetry": {
                              "hardware": {"chip_name": "Apple M3 Pro", "architecture": "unified", "memory": {"total_bytes": 25769803776, "used_bytes": 15032385536}},
                              "inference": {"decode_tok_s": 74.5, "loaded_models": [{"id":"qwen3-4b","engine":"omlx","cache_efficiency":0.89}]}
                            }
                          },
                          "usage_summary": {
                            "tenant_id": "ten_1",
                            "range": "7d",
                            "kpi": {"total_tokens": 1200000, "local_tokens": 900000, "cloud_tokens": 300000, "cache_hit_pct": 75.0, "local_savings_usd": 4.25}
                          }
                        }
                        """.trimIndent(),
                    ),
                )
                "ops.modelSource.byokModels" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """
                        {
                          "computer_id": "comp_1",
                          "url": "http://127.0.0.1:11434/v1/models",
                          "detected_backend": "ollama",
                          "models": [{"id":"qwen3:14b","state":"loaded","quantization":"Q4_K_M","loaded_context_window":32768}]
                        }
                        """.trimIndent(),
                    ),
                )
                else -> ActionResponseDto(ok = true)
            }
        }
        val controller = OpsController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        controller.refreshCompute("comp_1")
        val st1 = controller.state.value
        assertNotNull(st1.systemTelemetry)
        assertTrue(st1.systemTelemetry!!.telemetry!!.inference.loadedModels.single().hasOmlxCacheTelemetry)
        assertNotNull(st1.usageSummary)
        assertEquals(4.25, st1.usageSummary!!.kpi.localSavingsUsd, 0.001)

        controller.fetchByokProviderModels(
            "comp_1",
            ByokFormDraft(baseUrl = "http://127.0.0.1:11434", path = "/v1", endpoint = "/chat/completions"),
        )
        val st2 = controller.state.value
        assertEquals("ollama", st2.byokDetectedBackend)
        assertTrue(st2.byokProviderModels.single().isLoaded)
        assertEquals(32768, st2.byokProviderModels.single().effectiveContextWindow)
    }

    @Test
    fun `telemetry formatting produces crisp tabular units`() {
        assertEquals("48.2K", TelemetryFormat.compactTokens(48_200L))
        assertEquals("200K", TelemetryFormat.compactTokens(200_000L))
        assertEquals("1.84M", TelemetryFormat.compactTokens(1_840_000L))
        assertEquals("850", TelemetryFormat.compactTokens(850L))
        assertEquals("$6.18", TelemetryFormat.usd(6.18))
        assertEquals("<$0.01", TelemetryFormat.usd(0.004))
        assertEquals("450ms", TelemetryFormat.durationMs(450L))
        assertEquals("2.4s", TelemetryFormat.durationMs(2_400L))
        assertEquals("1m 14s", TelemetryFormat.durationMs(74_000L))
        assertEquals("74.5 tok/s", TelemetryFormat.tokPerSec(74.5))
        assertEquals("612 tok/s", TelemetryFormat.tokPerSec(612.0))
    }
}

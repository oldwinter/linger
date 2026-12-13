package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.UUID
import kotlin.coroutines.CoroutineContext

class LocalHealthProjectionAndControllerTest {

    private inline fun <reified T> okResp(value: T) =
        ActionResponseDto(ok = true, data = CoreBridgeJson.encodeToJsonElement(value))

    private fun sampleFinding(
        id: String = "f1",
        ruleId: String = LocalHealthRuleCode.R04_KV_CACHE_THRASH,
        severity: String = "advisory",
        impactCategory: String = "memory",
        writable: Boolean = true,
        actionKind: String = "apply_tuning",
    ) = LocalHealthFindingDto(
        findingId = id,
        ruleId = ruleId,
        dedupFingerprint = "fp_$id",
        severity = severity,
        confidence = "high",
        impactCategory = impactCategory,
        modelId = "qwen3-14b",
        engine = "omlx_managed",
        bottleneckCode = "kv_cache_bound",
        actionKind = actionKind,
        writable = writable,
        requiresReload = true,
        estimatedReloadSec = 6,
        riskLevel = "low",
        applyPolicy = "auto_eligible",
        benefitCode = "free_unified_memory",
        benefitParams = mapOf("gb" to JsonPrimitive(2.4)),
        costCode = "minor_long_ctx_precision",
    )

    private fun sampleOverview(
        computerId: String = "comp_a",
        supported: Boolean = true,
        online: Boolean = true,
        owner: Boolean = true,
        writable: Boolean = true,
        engineKind: String = "omlx_managed",
        status: String = LocalHealthStatusCode.ADVISORY,
        ready: Boolean = true,
        validTurns: Int = 32,
        findings: List<LocalHealthFindingDto> = listOf(sampleFinding()),
        verification: LocalHealthVerificationDto? = null,
        snapshots: List<LocalHealthTuningSnapshotDto> = emptyList(),
    ) = LocalHealthOverviewDto(
        supported = supported,
        computerId = computerId,
        online = online,
        viewerIsOwner = owner,
        writable = writable,
        engineKind = engineKind,
        status = status,
        healthScore = 78,
        daemonConfigGen = 5L,
        samplingProgress = LocalHealthSamplingProgressDto(
            validTurns = validTurns,
            minSampleTurns = 20,
            activeHours = 72.0,
            minActiveHours = 24.0,
            ready = ready,
            windowDays = 7,
        ),
        currentMetrics = LocalHealthWindowMetricsDto(
            decodeTokSAvg = 42.6,
            ttftMsP50 = 480.0,
            validTurns = validTurns.toLong(),
        ),
        latestReport = LocalHealthReportDto(
            reportId = "rep_1",
            computerId = computerId,
            severity = status,
            healthScore = 78,
            sampleTurns = validTurns,
            status = "ready",
            primaryBottleneckCode = "kv_cache_bound",
            findings = findings,
        ),
        activeVerification = verification,
        snapshots = snapshots,
    )

    @Test
    fun `visibility hides unsupported, hidden_cloud_only, and pure cloud computers`() {
        val cloudSource = ModelSourceViewDto(
            computerId = "comp_a",
            status = ModelSourceStatusDto(mode = "subscription", runtime = "claude"),
        )
        val emptyLocalModels = LocalModelsViewDto(
            computer = LocalModelsComputerDto(computerId = "comp_a"),
            models = emptyList(),
        )
        assertFalse(LocalHealthProjection.shouldShowCard(null, cloudSource, emptyLocalModels))
        assertFalse(
            LocalHealthProjection.shouldShowCard(
                sampleOverview(supported = false),
                cloudSource,
                emptyLocalModels,
            ),
        )
        assertFalse(
            LocalHealthProjection.shouldShowCard(
                sampleOverview(status = LocalHealthStatusCode.HIDDEN_CLOUD_ONLY),
                cloudSource,
                emptyLocalModels,
            ),
        )
        assertFalse(
            LocalHealthProjection.shouldShowCard(
                sampleOverview(engineKind = "none", status = LocalHealthStatusCode.HEALTHY),
                cloudSource,
                emptyLocalModels,
            ),
        )
        assertTrue(
            LocalHealthProjection.shouldShowCard(
                sampleOverview(engineKind = "omlx_managed", status = LocalHealthStatusCode.HEALTHY),
                cloudSource,
                emptyLocalModels,
            ),
        )
    }

    @Test
    fun `card projection maps collecting, healthy, advisory, critical, and regressed states`() {
        val collecting = LocalHealthProjection.projectCard(
            overview = sampleOverview(
                status = LocalHealthStatusCode.COLLECTING,
                ready = false,
                validTurns = 6,
                findings = emptyList(),
            ),
            modelSource = null,
            localModels = null,
            computerOnline = true,
        )
        assertTrue(collecting.visible)
        assertEquals(LocalHealthCardKind.COLLECTING, collecting.kind)
        assertEquals(0.3f, collecting.sampleProgress, 0.01f)

        val healthy = LocalHealthProjection.projectCard(
            overview = sampleOverview(status = LocalHealthStatusCode.HEALTHY, findings = emptyList()),
            modelSource = null,
            localModels = null,
            computerOnline = true,
        )
        assertEquals(LocalHealthCardKind.HEALTHY, healthy.kind)
        assertEquals("42.6 tok/s", LocalHealthProjection.formatTokPerSec(healthy.decodeTokSAvg))
        assertEquals("0.48s", LocalHealthProjection.formatTtftSeconds(healthy.ttftMsP50))

        val critical = LocalHealthProjection.projectCard(
            overview = sampleOverview(
                status = LocalHealthStatusCode.CRITICAL,
                findings = listOf(sampleFinding(severity = "critical", ruleId = LocalHealthRuleCode.R01_OOM_STEPDOWN)),
            ),
            modelSource = null,
            localModels = null,
            computerOnline = true,
        )
        assertEquals(LocalHealthCardKind.CRITICAL, critical.kind)
        assertEquals(1, critical.actionableCount)

        val regressed = LocalHealthProjection.projectCard(
            overview = sampleOverview(
                status = LocalHealthStatusCode.REGRESSED,
                findings = emptyList(),
                verification = LocalHealthVerificationDto(
                    verificationId = "ver_1",
                    snapshotId = "snap_rb",
                    verdict = "regressed",
                    rollbackRecommended = true,
                ),
                snapshots = listOf(
                    LocalHealthTuningSnapshotDto(snapshotId = "snap_rb", status = "applied", canRollback = true),
                ),
            ),
            modelSource = null,
            localModels = null,
            computerOnline = true,
        )
        assertEquals(LocalHealthCardKind.REGRESSED, regressed.kind)
        assertEquals("snap_rb", regressed.rollbackSnapshotId)
    }

    @Test
    fun `offline, non-owner, and external read-only gates disable mutations`() {
        val offlineCaps = LocalHealthProjection.assessCapabilities(
            sampleOverview(online = true),
            computerOnline = false,
        )
        assertEquals(LocalHealthGateReason.OFFLINE, offlineCaps.gateReason)
        assertFalse(offlineCaps.canRunCheckup)
        assertFalse(offlineCaps.canApplyTuning)
        assertFalse(offlineCaps.canRollback)

        val nonOwnerCaps = LocalHealthProjection.assessCapabilities(
            sampleOverview(owner = false),
            computerOnline = true,
        )
        assertEquals(LocalHealthGateReason.NON_OWNER, nonOwnerCaps.gateReason)
        assertFalse(nonOwnerCaps.canApplyTuning)
        assertFalse(nonOwnerCaps.canRollback)
        assertFalse(nonOwnerCaps.canDismiss)

        val externalCaps = LocalHealthProjection.assessCapabilities(
            sampleOverview(writable = false, engineKind = "ollama"),
            computerOnline = true,
        )
        assertTrue(externalCaps.isExternalReadOnly)
        assertEquals(LocalHealthGateReason.EXTERNAL_READ_ONLY, externalCaps.gateReason)
        assertTrue(externalCaps.canRunCheckup)
        assertFalse(externalCaps.canApplyTuning)
        assertFalse(externalCaps.canRollback)
    }

    @Test
    fun `simple sheet projection caps to two ranked cards and picks human summary kind`() {
        val overview = sampleOverview(
            status = LocalHealthStatusCode.CRITICAL,
            findings = listOf(
                sampleFinding(id = "f_low", ruleId = LocalHealthRuleCode.R12_HEADROOM_UPGRADE_OPPORTUNITY, severity = "advisory"),
                sampleFinding(id = "f_crit", ruleId = LocalHealthRuleCode.R01_OOM_STEPDOWN, severity = "critical", impactCategory = "memory"),
                sampleFinding(id = "f_mid", ruleId = LocalHealthRuleCode.R03_QUEUE_CONTENTION, severity = "advisory", impactCategory = "latency"),
            ),
        )
        val simple = LocalHealthProjection.projectSimpleSheet(overview, computerOnline = true)
        assertEquals(LocalHealthSimpleSummaryKind.MEMORY_TIGHT, simple.summaryKind)
        assertEquals(2, simple.actionCards.size)
        assertEquals("f_crit", simple.actionCards.first().findingId)
    }

    @Test
    fun `all simple mode string resources in en and zh-Hans contain zero low-level jargon`() {
        val resRoot = listOf(
            File("src/main/res"),
            File("app/src/main/res"),
            File("mobile/android/app/src/main/res"),
        ).firstOrNull { it.isDirectory }
            ?: error("Unable to locate Android res directory from ${File(".").absolutePath}")

        val tagRegex = Regex("""<string\s+name="([^"]+)">([\s\S]*?)</string>""")
        val enStrings = tagRegex.findAll(File(resRoot, "values/strings.xml").readText())
            .associate { it.groupValues[1] to it.groupValues[2] }
        val zhStrings = tagRegex.findAll(File(resRoot, "values-zh-rCN/strings.xml").readText())
            .associate { it.groupValues[1] to it.groupValues[2] }

        // Verify all 12 rules have expert + simple title + simple cost in both locales.
        for (idx in 1..12) {
            val tag = String.format("r%02d", idx)
            for (suffix in listOf("expert", "simple_title", "simple_cost")) {
                val key = "local_health_rule_${tag}_$suffix"
                assertTrue("Missing en string $key", enStrings.containsKey(key))
                assertTrue("Missing zh-Hans string $key", zhStrings.containsKey(key))
            }
        }
        assertEquals(12, LocalHealthRuleCode.ALL.size)

        // Verify zero forbidden low-level jargon in every Simple-mode string (both locales).
        val simpleKeys = enStrings.keys.filter { key ->
            key.startsWith("local_health_simple_") ||
                key.endsWith("_simple") ||
                key.contains("_simple_")
        }
        assertTrue("Expected simple mode string keys to be checked", simpleKeys.size >= 30)
        val jargonHits = mutableListOf<String>()
        for (key in simpleKeys) {
            val enVal = enStrings[key].orEmpty()
            val zhVal = zhStrings[key].orEmpty()
            LocalHealthProjection.findForbiddenSimpleJargon(enVal).forEach { term ->
                jargonHits += "en:$key contains forbidden jargon '$term' ($enVal)"
            }
            LocalHealthProjection.findForbiddenSimpleJargon(zhVal).forEach { term ->
                jargonHits += "zh:$key contains forbidden jargon '$term' ($zhVal)"
            }
        }
        assertEquals("Simple mode strings must contain zero low-level jargon", emptyList<String>(), jargonHits)

        // Verify zh-Hans Mobile terminology rules on all local_health_* strings.
        val zhHealthStrings = zhStrings.filterKeys { it.startsWith("local_health_") }
        val zhRuleHits = mutableListOf<String>()
        for ((key, value) in zhHealthStrings) {
            if (value.contains('\u60A8')) zhRuleHits += "$key contains polite second-person pronoun"
            if (value.contains("...")) zhRuleHits += "$key contains ASCII ellipsis"
            if (Regex("""\bAgents?\b|\bRooms?\b""").containsMatchIn(value)) {
                zhRuleHits += "$key contains bare English Agent/Room"
            }
        }
        assertEquals(emptyList<String>(), zhRuleHits)
    }

    @Test
    fun `ops controller handles run, uuid idempotency apply, 409 conflicts, manual drift rollback, dismiss, and computer switching`() {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        val replies = mutableListOf<Runnable>()
        val toasts = mutableListOf<String>()
        var nextResponse: ActionResponseDto = ActionResponseDto(ok = true)

        val immediate = object : CoroutineDispatcher() {
            override fun isDispatchNeeded(context: CoroutineContext) = false
            override fun dispatch(context: CoroutineContext, block: Runnable) = block.run()
        }
        val mainQueue = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                replies += block
            }
        }
        fun drain() {
            while (replies.isNotEmpty()) replies.removeAt(0).run()
        }

        val controller = OpsController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            gateway = object : OpsCoreGateway {
                override val isActive: Boolean = true
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                    dispatched += type to payload
                    return nextResponse
                }
            },
            onToast = { toasts += it },
            ioDispatcher = immediate,
            mainDispatcher = mainQueue,
        )

        val overviewA = sampleOverview(computerId = "comp_a")
        nextResponse = okResp(
            OpsComputeSnapshotDto(
                computers = listOf(
                    LocalComputerDto(computerId = "comp_a", displayName = "Mac A", status = "online"),
                    LocalComputerDto(computerId = "comp_b", displayName = "Mac B", status = "online"),
                ),
                selectedComputerId = "comp_a",
                localModels = LocalModelsViewDto(computer = LocalModelsComputerDto(computerId = "comp_a")),
                modelSource = ModelSourceViewDto(computerId = "comp_a", status = ModelSourceStatusDto(mode = "local")),
                localHealth = overviewA,
            ),
        )
        controller.refreshCompute("comp_a")
        drain()
        assertEquals("comp_a", controller.state.value.modelTargetId)
        assertEquals(overviewA, controller.state.value.localHealthOverview)

        // 1. Apply auto-generates a valid UUID idempotency_key and surfaces 409 CONFIG_DRIFTED.
        nextResponse = okResp(
            OpsLocalHealthApplyDto(
                accepted = false,
                computerId = "comp_a",
                supported = true,
                overview = overviewA,
                conflict = LocalHealthConflictDto(
                    code = LocalHealthConflictCode.CONFIG_DRIFTED,
                    message = "drifted",
                    driftedKeys = listOf("kv_cache_quant"),
                ),
            ),
        )
        controller.applyLocalHealthTuning(
            computerId = "comp_a",
            reportId = "rep_1",
            findingIds = listOf("f1"),
            expectedDaemonConfigGen = 5L,
            appliedToast = "Applied",
        )
        drain()
        val applyCall = dispatched.last()
        assertEquals("ops.localHealth.apply", applyCall.first)
        val sentIdem = applyCall.second!!.jsonObject["idempotency_key"]!!.jsonPrimitive.content
        assertNotNull(UUID.fromString(sentIdem))
        assertEquals(listOf("f1"), applyCall.second!!.jsonObject["finding_ids"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(LocalHealthConflictCode.CONFIG_DRIFTED, controller.state.value.localHealthApplyConflict?.code)
        assertEquals(listOf("kv_cache_quant"), controller.state.value.localHealthApplyConflict?.driftedKeys)

        // 2. Rollback hitting 409 MANUAL_DRIFT_DETECTED opens manual drift two-step dialog.
        nextResponse = okResp(
            OpsLocalHealthRollbackDto(
                accepted = false,
                computerId = "comp_a",
                supported = true,
                overview = overviewA,
                conflict = LocalHealthConflictDto(
                    code = LocalHealthConflictCode.MANUAL_DRIFT_DETECTED,
                    message = "manual edits detected",
                    driftedKeys = listOf("kv_cache_quant", "n_parallel"),
                ),
            ),
        )
        controller.rollbackLocalHealthTuning(computerId = "comp_a", snapshotId = "snap_1")
        drain()
        val driftDlg = controller.state.value.localHealthRollbackDriftDialog
        assertNotNull(driftDlg)
        assertEquals("snap_1", driftDlg?.snapshotId)
        assertEquals(listOf("kv_cache_quant", "n_parallel"), driftDlg?.driftedKeys)

        // 3. Second-step confirmation with skipDriftedKeys=true succeeds and clears drift dialog.
        nextResponse = okResp(
            OpsLocalHealthRollbackDto(
                accepted = true,
                computerId = "comp_a",
                supported = true,
                result = OpsLocalHealthRollbackResultDto(
                    snapshot = LocalHealthTuningSnapshotDto(snapshotId = "snap_1", status = "rolled_back"),
                    restoredKeys = listOf("idle_ttl_sec"),
                    skippedKeys = listOf("kv_cache_quant", "n_parallel"),
                ),
                overview = overviewA.copy(status = LocalHealthStatusCode.HEALTHY),
            ),
        )
        controller.rollbackLocalHealthTuning(
            computerId = "comp_a",
            snapshotId = "snap_1",
            skipDriftedKeys = true,
            rolledBackToast = "Restored",
        )
        drain()
        assertNull(controller.state.value.localHealthRollbackDriftDialog)
        assertEquals(LocalHealthStatusCode.HEALTHY, controller.state.value.localHealthOverview?.status)
        assertTrue(toasts.contains("Restored"))

        // 4. Dismiss/snooze sends expected action and updates overview.
        nextResponse = okResp(
            OpsLocalHealthDismissDto(
                ok = true,
                computerId = "comp_a",
                supported = true,
                result = OpsLocalHealthDismissResultDto(ok = true, reportStatus = "snoozed"),
                overview = overviewA,
            ),
        )
        controller.dismissLocalHealthFinding(
            computerId = "comp_a",
            reportId = "rep_1",
            action = LocalHealthDismissVerb.SNOOZE,
            snoozeDays = 7,
            doneToast = "Snoozed",
        )
        drain()
        assertEquals("ops.localHealth.dismiss", dispatched.last().first)
        assertTrue(toasts.contains("Snoozed"))

        // 5. Legacy server supported=false overview degrades silently with zero error.
        nextResponse = okResp(
            OpsLocalHealthOverviewDto(
                computerId = "comp_a",
                supported = false,
                overview = LocalHealthOverviewDto(supported = false, computerId = "comp_a"),
            ),
        )
        controller.refreshLocalHealth("comp_a")
        drain()
        assertEquals(false, controller.state.value.localHealthOverview?.supported)
        assertNull(controller.state.value.localHealthError)

        // 6. Switching computer clears localHealthOverview and dialog states immediately.
        controller.selectComputer("comp_b")
        assertNull(controller.state.value.localHealthOverview)
        assertFalse(controller.state.value.localHealthSheetOpen)
        assertNull(controller.state.value.localHealthApplyConflict)
        assertNull(controller.state.value.localHealthRollbackDriftDialog)
    }

    @Test
    fun `apply with reloadRequired transitions RELOADING to DONE after refresh instead of spinning forever (P1-11)`() {
        val dispatched = mutableListOf<String>()
        val replies = mutableListOf<Runnable>()
        val overviewA = sampleOverview(computerId = "comp_a")
        val updatedOverview = overviewA.copy(status = LocalHealthStatusCode.HEALTHY, daemonConfigGen = 6L)

        val immediate = object : CoroutineDispatcher() {
            override fun isDispatchNeeded(context: CoroutineContext) = false
            override fun dispatch(context: CoroutineContext, block: Runnable) = block.run()
        }
        val mainQueue = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                replies += block
            }
        }
        fun drain() {
            while (replies.isNotEmpty()) replies.removeAt(0).run()
        }

        val controller = OpsController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            gateway = object : OpsCoreGateway {
                override val isActive: Boolean = true
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                    dispatched += type
                    return when (type) {
                        "ops.localHealth.apply" -> okResp(
                            OpsLocalHealthApplyDto(
                                accepted = true,
                                computerId = "comp_a",
                                supported = true,
                                result = OpsLocalHealthApplyResultDto(
                                    snapshot = LocalHealthTuningSnapshotDto(snapshotId = "snap_reload", status = "applied"),
                                    reloadRequired = true,
                                    estimatedReloadSec = 5,
                                ),
                                overview = overviewA,
                            ),
                        )
                        "ops.localHealth.overview" -> okResp(
                            OpsLocalHealthOverviewDto(
                                computerId = "comp_a",
                                supported = true,
                                overview = updatedOverview,
                            ),
                        )
                        else -> okResp(
                            OpsComputeSnapshotDto(
                                computers = listOf(LocalComputerDto(computerId = "comp_a", displayName = "Mac A", status = "online")),
                                selectedComputerId = "comp_a",
                                localModels = LocalModelsViewDto(computer = LocalModelsComputerDto(computerId = "comp_a")),
                                modelSource = ModelSourceViewDto(computerId = "comp_a", status = ModelSourceStatusDto(mode = "local")),
                                localHealth = overviewA,
                            ),
                        )
                    }
                }
            },
            ioDispatcher = immediate,
            mainDispatcher = mainQueue,
        ).apply {
            localHealthReloadSettleDelayMs = 0L
        }

        controller.refreshCompute("comp_a")
        drain()
        controller.applyLocalHealthTuning(
            computerId = "comp_a",
            reportId = "rep_1",
            findingIds = listOf("f1"),
            expectedDaemonConfigGen = 5L,
            appliedToast = "Applied",
        )
        drain()

        assertTrue("Expected overview refresh to settle RELOADING stage", dispatched.contains("ops.localHealth.overview"))
        assertEquals(LocalHealthApplyStage.DONE, controller.state.value.localHealthApplyStage)
        assertEquals(6L, controller.state.value.localHealthOverview?.daemonConfigGen)
    }

    @Test
    fun `param diff singular plural formatting, metric value formatting, and manual command ui_instruction detection (P2-1 P2-4 P1-11)`() {
        assertEquals("1 slot", LocalHealthProjection.formatDiffValueWithUnit("1", "slots"))
        assertEquals("2 slots", LocalHealthProjection.formatDiffValueWithUnit("2", "slots"))
        assertEquals("1 req", LocalHealthProjection.formatDiffValueWithUnit("1", "reqs"))
        assertEquals("1 turn", LocalHealthProjection.formatDiffValueWithUnit("1", "turns"))
        assertEquals("1 token", LocalHealthProjection.formatDiffValueWithUnit("1", "tokens"))
        assertEquals("1 hour", LocalHealthProjection.formatDiffValueWithUnit("1", "hours"))
        assertEquals("1 day", LocalHealthProjection.formatDiffValueWithUnit("1", "days"))
        assertEquals("85%", LocalHealthProjection.formatDiffValueWithUnit("85", "%"))

        assertEquals("2", LocalHealthProjection.formatMetricValue(2.0, "count"))
        assertEquals("93.2%", LocalHealthProjection.formatMetricValue(93.2, "%"))
        assertEquals("42.6 tok/s", LocalHealthProjection.formatMetricValue(42.6, "tok/s"))

        assertTrue(
            LocalHealthManualCommandDto(
                engine = "lmstudio",
                labelCode = "local_health.manual.lmstudio_reduce_context",
                command = "8192",
                kind = "ui_instruction",
            ).isUiInstruction,
        )
        assertFalse(
            LocalHealthManualCommandDto(
                engine = "ollama",
                labelCode = "local_health.manual.set_parallel_1",
                command = "OLLAMA_NUM_PARALLEL=1 ollama serve",
                kind = "shell_command",
            ).isUiInstruction,
        )
    }

    @Test
    fun `all android local_health string keys exist in both en and zh-rCN and zh-rCN uses quality not picture quality (P1-11 P2-8)`() {
        val resRoot = listOf(
            File("src/main/res"),
            File("app/src/main/res"),
            File("mobile/android/app/src/main/res"),
        ).firstOrNull { it.isDirectory }
            ?: error("Unable to locate Android res directory")

        val tagRegex = Regex("""<string\s+name="([^"]+)">([\s\S]*?)</string>""")
        val enHealth = tagRegex.findAll(File(resRoot, "values/strings.xml").readText())
            .associate { it.groupValues[1] to it.groupValues[2] }
            .filterKeys { it.startsWith("local_health_") }
        val zhHealth = tagRegex.findAll(File(resRoot, "values-zh-rCN/strings.xml").readText())
            .associate { it.groupValues[1] to it.groupValues[2] }
            .filterKeys { it.startsWith("local_health_") }

        assertEquals("en and zh-rCN local_health_* string key sets must match 100%", enHealth.keys, zhHealth.keys)
        assertFalse(
            "R12 expert string must say quality not picture quality",
            zhHealth["local_health_rule_r12_expert"].orEmpty().contains("\u753b\u8d28"),
        )
    }
}

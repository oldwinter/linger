import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

private final class StubOpsGateway: OpsCoreGateway, @unchecked Sendable {
    var isActive: Bool = true
    var handler: (String, JSONValue?) async -> ActionResponseDTO
    private(set) var calls: [(type: String, payload: JSONValue?)] = []

    init(handler: @escaping (String, JSONValue?) async -> ActionResponseDTO) {
        self.handler = handler
    }

    func dispatch(type: String, payload: JSONValue?) async -> ActionResponseDTO {
        calls.append((type, payload))
        return await handler(type, payload)
    }
}

final class Wave5AgentsComputeAndTelemetryTests: XCTestCase {
    func testOpsMemoryMathAgentTemplatesSkillsAndModelSourceHelpers() {
        let giB: Int64 = 1024 * 1024 * 1024
        XCTAssertEqual(OpsMemoryMath.formatBytes(0), "0 B")
        XCTAssertEqual(OpsMemoryMath.formatBytes(512 * 1024 * 1024), "512 MB")
        XCTAssertEqual(OpsMemoryMath.formatBytes(4 * giB), "4.0 GB")

        let pool = LocalModelPoolDTO(id: "p1", kind: "unified", totalBytes: 16 * giB, usedBytes: 12 * giB)
        let loadedSmall = LocalModelDTO(id: "m_small", name: "Small 4B", state: "loaded", pool: "p1", memoryBytes: 5 * giB)
        let idleMedium = LocalModelDTO(id: "m_med", name: "Medium 8B", state: "idle", pool: "p1", memoryBytes: 8 * giB)
        let idleHuge = LocalModelDTO(id: "m_huge", name: "Huge 32B", state: "idle", pool: "p1", memoryBytes: 24 * giB)

        // Direct fit fails (4 GB free < 8 GB), Make Room succeeds (4 + 5 = 9 GB >= 8 GB)
        let makeRoomFit = OpsMemoryMath.assessMemoryFit(model: idleMedium, pools: [pool], loaded: [loadedSmall])
        XCTAssertFalse(makeRoomFit.fitsDirectly)
        XCTAssertTrue(makeRoomFit.fitsAfterMakeRoom)
        XCTAssertEqual(makeRoomFit.shortfallBytes, 4 * giB)
        XCTAssertEqual(makeRoomFit.makeRoomUnloadIds, ["m_small"])

        // Huge model does not fit even after Make Room
        let hugeFit = OpsMemoryMath.assessMemoryFit(model: idleHuge, pools: [pool], loaded: [loadedSmall])
        XCTAssertFalse(hugeFit.fitsDirectly)
        XCTAssertFalse(hugeFit.fitsAfterMakeRoom)

        // Agent templates & skills diff
        XCTAssertEqual(AgentTemplateCatalog.templates.count, 5)
        let revTpl = AgentTemplateCatalog.byId(AgentTemplateCatalog.releaseReviewerId)!
        let draft = AgentTemplateCatalog.applyTemplate(revTpl)
        XCTAssertTrue(draft.canCreate)
        XCTAssertFalse(AgentDraft().canCreate)

        let manifests = [
            SkillManifestDTO(skillId: "s1", name: "Summary", manifestVersion: "1.2.0"),
            SkillManifestDTO(skillId: "s2", name: "Audit", manifestVersion: "2.0.0"),
        ]
        let diff = OpsAgentSkillsHelper.diffSkillBindings(
            currentEnabled: ["s1"],
            desiredEnabled: ["s2"],
            manifests: manifests,
            bindings: []
        )
        XCTAssertEqual(diff.count, 2)
        XCTAssertEqual(diff[0].skillId, "s2")
        XCTAssertTrue(diff[0].enabled)
        XCTAssertEqual(diff[1].skillId, "s1")
        XCTAssertFalse(diff[1].enabled)

        // BYOK helpers & local backend inference
        let byokDraft = OpsModelSourceHelper.draftFromStatus(
            ModelSourceStatusDTO(
                mode: "byok",
                runtime: "pi",
                byok: ByokSummaryDTO(configured: true, keySaved: true, baseUrl: "http://127.0.0.1:11434", protocolName: "openai-chat", modelId: "qwen3:8b")
            )
        )
        XCTAssertEqual(byokDraft.toByokInput().reuseSavedKey, true)
        XCTAssertNil(byokDraft.toByokInput().apiKey)
        XCTAssertEqual(inferLocalByokBackend(baseUrl: "http://127.0.0.1:11434"), "ollama")
        XCTAssertEqual(inferLocalByokBackend(baseUrl: "http://localhost:1234/v1"), "lmstudio")
        XCTAssertEqual(formatByokBackendLabel("omlx"), "oMLX")
    }

    func testTelemetryFormattingContextGaugeAndNineSegmentMemoryLedger() throws {
        XCTAssertEqual(TelemetryFormat.compactTokens(950), "950")
        XCTAssertEqual(TelemetryFormat.compactTokens(14_500), "14.5K")
        XCTAssertEqual(TelemetryFormat.compactTokens(1_840_000), "1.84M")
        XCTAssertEqual(TelemetryFormat.usd(0), "$0.00")
        XCTAssertEqual(TelemetryFormat.usd(0.004), "<$0.01")
        XCTAssertEqual(TelemetryFormat.durationMs(420), "420ms")
        XCTAssertEqual(TelemetryFormat.durationMs(65_000), "1m 5s")
        XCTAssertEqual(TelemetryFormat.tokPerSec(74.5), "74.5 tok/s")

        // Context gauge thresholds (<65 muted, 65-84 warn, >=85 bad, over-window guard -> unavailable)
        let warnAgent = RoomAgentContextTelemetryDTO(
            agentActorId: "a1",
            availability: ContextAvailabilityConstants.exact,
            contextWindow: 100_000,
            lastUsage: RoomContextLastUsageDTO(input: 20_000, cacheRead: 50_000, contextUsedTokens: 70_000, occupancyPct: 70.0)
        )
        let warnGauge = ContextGaugeMapper.fromAgent(warnAgent)
        XCTAssertEqual(warnGauge.tone, .warn)
        XCTAssertTrue(warnGauge.showNumericPercentInComposer)
        XCTAssertFalse(warnGauge.isDashed)

        let overWindowAgent = RoomAgentContextTelemetryDTO(
            agentActorId: "a2",
            availability: ContextAvailabilityConstants.exact,
            contextWindow: 32_768,
            lastUsage: RoomContextLastUsageDTO(input: 45_000, contextUsedTokens: 45_000)
        )
        let guarded = ContextGaugeMapper.fromAgent(overWindowAgent)
        XCTAssertEqual(guarded.availability, ContextAvailabilityConstants.unavailable)
        XCTAssertTrue(guarded.isDashed)

        // 9-segment unified memory ledger + Safe Ceiling marker
        let giB: Int64 = 1024 * 1024 * 1024
        let memory = SystemTelemetryMemoryDTO(
            totalBytes: 24 * giB,
            usedBytes: 14 * giB,
            recommendedWorkingSetBytes: 18 * giB,
            freeHeadroomBytes: 10 * giB,
            activeAppsBytes: 3 * giB,
            modelWeightsBytes: 4 * giB,
            kvCacheBytes: giB,
            computeBufferBytes: giB,
            pinnedRetrievalBytes: giB,
            multimodalBytes: giB,
            voiceBytes: giB,
            osWiredBytes: giB,
            compressedBytes: giB,
            memoryPressure: "nominal"
        )
        let ledger = try XCTUnwrap(MemoryLedgerMapper.build(memory: memory, isUnifiedHint: true))
        XCTAssertTrue(ledger.isUnified)
        XCTAssertEqual(ledger.items.count, 9)
        XCTAssertEqual(ledger.safeCeilingBytes, 18 * giB)
        XCTAssertEqual(ledger.bar.markers.count, 1)
        XCTAssertEqual(ledger.bar.markers[0].fraction, 0.75, accuracy: 0.01)
    }

    func testLocalHealthProjectionVisibilityGatingAndZeroSimpleJargon() {
        // Cloud-only hides card
        let cloudOnly = LocalHealthOverviewDTO(supported: true, computerId: "c1", online: true, viewerIsOwner: true, writable: false, engineKind: "none", status: LocalHealthStatusCode.hiddenCloudOnly)
        XCTAssertFalse(LocalHealthProjection.shouldShowCard(overview: cloudOnly, modelSource: nil, localModels: nil))

        // Offline, non-owner, and external read-only gates
        let finding = LocalHealthFindingDTO(findingId: "f1", ruleId: LocalHealthRuleCode.r01OomStepdown, severity: "critical", actionKind: "apply_tuning", writable: true)
        let report = LocalHealthReportDTO(reportId: "r1", findings: [finding])
        let baseOverview = LocalHealthOverviewDTO(
            supported: true,
            computerId: "c1",
            online: true,
            viewerIsOwner: true,
            writable: true,
            engineKind: "omlx",
            status: LocalHealthStatusCode.critical,
            healthScore: 52,
            samplingProgress: LocalHealthSamplingProgressDTO(validTurns: 25, minSampleTurns: 20, ready: true, windowDays: 7),
            latestReport: report
        )
        XCTAssertEqual(LocalHealthProjection.assessCapabilities(baseOverview, computerOnline: true).gateReason, .none)
        XCTAssertEqual(LocalHealthProjection.assessCapabilities(baseOverview, computerOnline: false).gateReason, .offline)

        let nonOwner = LocalHealthOverviewDTO(supported: true, computerId: "c1", online: true, viewerIsOwner: false, writable: true, engineKind: "omlx", status: LocalHealthStatusCode.advisory, latestReport: report)
        XCTAssertEqual(LocalHealthProjection.assessCapabilities(nonOwner, computerOnline: true).gateReason, .nonOwner)

        let externalRo = LocalHealthOverviewDTO(supported: true, computerId: "c1", online: true, viewerIsOwner: true, writable: false, engineKind: "ollama", status: LocalHealthStatusCode.advisory, latestReport: report)
        XCTAssertEqual(LocalHealthProjection.assessCapabilities(externalRo, computerOnline: true).gateReason, .externalReadOnly)

        // Verify Simple mode copy across BOTH EN & zh-Hans contains ZERO forbidden low-level jargon
        let simpleKeys = [
            "local_health_card_collecting_simple",
            "local_health_card_findings_simple",
            "local_health_card_healthy_simple",
            "local_health_card_regressed_simple",
            "local_health_sheet_subtitle_simple",
            "local_health_simple_apply_btn",
            "local_health_simple_summary_collecting",
            "local_health_simple_summary_healthy",
            "local_health_simple_summary_memory",
            "local_health_simple_summary_quality",
            "local_health_simple_summary_regressed",
            "local_health_simple_summary_speed",
            "local_health_simple_summary_stability",
            "local_health_rule_r01_simple_title",
            "local_health_rule_r04_simple_title",
            "local_health_rule_r12_simple_title",
        ]
        for lang in [AppLanguagePreference.en, AppLanguagePreference.zhHans] {
            for key in simpleKeys {
                let text = TownL10n.string(key, language: lang)
                let hits = LocalHealthProjection.findForbiddenSimpleJargon(in: text)
                XCTAssertTrue(hits.isEmpty, "Forbidden simple jargon \(hits) found in \(lang.rawValue) key \(key): \(text)")
            }
        }
    }

    @MainActor
    func testOpsControllerStaleTargetGuardAndLocalHealthRollbackDrift() async throws {
        let compA = LocalComputerDTO(computerId: "comp_a", displayName: "Mac A", status: "online")
        let compB = LocalComputerDTO(computerId: "comp_b", displayName: "Mac B", status: "online")

        func encodeJSON<T: Encodable>(_ value: T) throws -> JSONValue {
            let data = try CoreBridgeCodec.encoder.encode(value)
            return try CoreBridgeCodec.decoder.decode(JSONValue.self, from: data)
        }

        let snapA = OpsComputeSnapshotDTO(
            computers: [compA, compB],
            selectedComputerId: "comp_a",
            localModels: LocalModelsViewDTO(
                available: true,
                computer: LocalModelsComputerDTO(computerId: "comp_a", displayName: "Mac A", status: "online"),
                models: [LocalModelViewDTO(model: LocalModelDTO(id: "qwen3-4b", name: "Qwen3 4B", state: "idle"))]
            ),
            modelSource: ModelSourceViewDTO(computerId: "comp_a", online: true, status: ModelSourceStatusDTO(mode: "local", runtime: "pi")),
            localHealth: LocalHealthOverviewDTO(
                supported: true,
                computerId: "comp_a",
                online: true,
                viewerIsOwner: true,
                writable: true,
                engineKind: "omlx",
                status: LocalHealthStatusCode.advisory,
                healthScore: 76,
                snapshots: [LocalHealthTuningSnapshotDTO(snapshotId: "snap_1", status: "applied", canRollback: true)]
            )
        )

        let gateway = StubOpsGateway { type, payload in
            switch type {
            case "ops.compute.refresh":
                let cid = payload?.objectValue?["computer_id"]?.stringValue ?? "comp_a"
                if cid == "comp_b" {
                    // Simulate mismatched server response returning comp_a when comp_b was requested!
                    return ActionResponseDTO(ok: true, data: try? encodeJSON(snapA))
                }
                return ActionResponseDTO(ok: true, data: try? encodeJSON(snapA))
            case "ops.localHealth.rollback":
                let drift = OpsLocalHealthRollbackDTO(
                    accepted: false,
                    computerId: "comp_a",
                    supported: true,
                    conflict: LocalHealthConflictDTO(
                        code: LocalHealthConflictCode.manualDriftDetected,
                        message: "Manual edits detected",
                        driftedKeys: ["kv_cache_quant"]
                    )
                )
                return ActionResponseDTO(ok: true, data: try? encodeJSON(drift))
            default:
                return ActionResponseDTO(ok: true)
            }
        }

        let controller = OpsController(gateway: gateway)
        await controller.refreshCompute(computerId: "comp_a")
        XCTAssertEqual(controller.state.modelTargetId, "comp_a")

        // Cross-computer guard: commanding comp_b while modelTargetId == comp_a is rejected without dispatching
        let callsBefore = gateway.calls.count
        await controller.actOnLocalModel(computerId: "comp_b", modelId: "qwen3-4b", modelName: "Qwen3", action: "load")
        XCTAssertEqual(gateway.calls.count, callsBefore, "Cross-computer command must never dispatch")

        // Local Health rollback manual-drift surfaces confirmation dialog with driftedKeys
        await controller.rollbackLocalHealthTuning(computerId: "comp_a", snapshotId: "snap_1")
        XCTAssertEqual(controller.state.localHealthRollbackDriftDialog?.driftedKeys, ["kv_cache_quant"])

        // Mismatched computer response clears models & nullifies modelTargetId (OpsComputeTargetTest parity)
        await controller.selectComputer("comp_b")
        XCTAssertNil(controller.state.modelTargetId)
        XCTAssertNil(controller.state.localModels)
        XCTAssertNotNil(controller.state.computeError)
    }
}

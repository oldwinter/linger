package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// --- Telemetry DTOs ---

// RoomContextTelemetryDTO is returned by rooms.contextTelemetry.
// Supported is false when an older TeamHub server or gateway proxy does not expose the endpoint.
type RoomContextTelemetryDTO struct {
	RoomID     string                          `json:"room_id"`
	SideChatID string                          `json:"side_chat_id,omitempty"`
	Items      []api.RoomAgentContextTelemetry `json:"items"`
	Supported  bool                            `json:"supported"`
	Demo       bool                            `json:"demo,omitempty"`
}

// TenantUsageSummaryDTO is returned by ops.telemetry.usageSummary.
type TenantUsageSummaryDTO struct {
	Range     string                  `json:"range"`
	Supported bool                    `json:"supported"`
	Summary   *api.TenantUsageSummary `json:"summary,omitempty"`
	Demo      bool                    `json:"demo,omitempty"`
}

// SystemTelemetryDTO is returned by ops.telemetry.system.
type SystemTelemetryDTO struct {
	ComputerID string                   `json:"computer_id"`
	Supported  bool                     `json:"supported"`
	View       *api.SystemTelemetryView `json:"view,omitempty"`
	Demo       bool                     `json:"demo,omitempty"`
}

// --- Dispatch Router ---

func (r *Runtime) dispatchTelemetryAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "rooms.contextTelemetry":
		data, code, err := r.handleRoomsContextTelemetry(ctx, payload)
		return data, code, true, err
	case "ops.telemetry.usageSummary":
		data, code, err := r.handleOpsTelemetryUsageSummary(ctx, payload)
		return data, code, true, err
	case "ops.telemetry.system":
		data, code, err := r.handleOpsTelemetrySystem(ctx, payload)
		return data, code, true, err
	default:
		return r.dispatchLocalHealthAction(ctx, actionType, payload)
	}
}

func (r *Runtime) handleRoomsContextTelemetry(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID     string `json:"room_id"`
		SideChatID string `json:"side_chat_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	sideChatID := strings.TrimSpace(p.SideChatID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.contextTelemetry requires room_id")
	}
	if r.hasDemo() {
		return demoRoomContextTelemetry(roomID, sideChatID), "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	res, err := client.GetRoomContextTelemetry(ctx, roomID, sideChatID)
	if err != nil {
		if isIgnorableTelemetryError(err) {
			return RoomContextTelemetryDTO{
				RoomID:     roomID,
				SideChatID: sideChatID,
				Items:      []api.RoomAgentContextTelemetry{},
				Supported:  false,
			}, "", nil
		}
		return nil, "", err
	}
	return RoomContextTelemetryDTO{
		RoomID:     roomID,
		SideChatID: sideChatID,
		Items:      nonNilSlice(res.Items),
		Supported:  true,
	}, "", nil
}

func (r *Runtime) handleOpsTelemetryUsageSummary(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Range        string `json:"range,omitempty"`
		AgentActorID string `json:"agent_actor_id,omitempty"`
		RoomID       string `json:"room_id,omitempty"`
	}
	if len(payload) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	rng := strings.TrimSpace(p.Range)
	if rng == "" {
		rng = "7d"
	}
	if rng != "7d" && rng != "30d" {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported usage summary range %q", rng)
	}
	if r.hasDemo() {
		return TenantUsageSummaryDTO{
			Range:     rng,
			Supported: true,
			Summary:   demoUsageSummary(rng),
			Demo:      true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	summary, err := client.GetTenantUsageSummary(
		ctx,
		tenantID,
		rng,
		strings.TrimSpace(p.AgentActorID),
		strings.TrimSpace(p.RoomID),
	)
	if err != nil {
		if isIgnorableTelemetryError(err) {
			return TenantUsageSummaryDTO{
				Range:     rng,
				Supported: false,
			}, "", nil
		}
		return nil, "", err
	}
	resolvedRange := summary.Range
	if resolvedRange == "" {
		resolvedRange = rng
	}
	return TenantUsageSummaryDTO{
		Range:     resolvedRange,
		Supported: true,
		Summary:   &summary,
	}, "", nil
}

func (r *Runtime) handleOpsTelemetrySystem(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if r.hasDemo() {
		return SystemTelemetryDTO{
			ComputerID: computerID,
			Supported:  true,
			View:       demoSystemTelemetry(computerID),
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	view, err := client.GetLocalComputerSystemTelemetry(ctx, tenantID, computerID)
	if err != nil {
		if isIgnorableTelemetryError(err) {
			return SystemTelemetryDTO{
				ComputerID: computerID,
				Supported:  false,
			}, "", nil
		}
		return nil, "", err
	}
	return SystemTelemetryDTO{
		ComputerID: computerID,
		Supported:  view.Supported,
		View:       &view,
	}, "", nil
}

func isIgnorableTelemetryError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return true
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		switch apiErr.StatusCode {
		case http.StatusNotFound, http.StatusForbidden, http.StatusMethodNotAllowed, http.StatusNotImplemented:
			return true
		}
	}
	return false
}

// --- Deterministic Demo Fixtures ---

func demoRoomContextTelemetry(roomID, sideChatID string) RoomContextTelemetryDTO {
	now := time.Now().UTC()
	scoutName := "Scout"
	scoutRuntime := "pi"
	scoutModel := "localmodels/qwen3-4b:Q4_K_M"
	scoutWindow := int64(32768)
	scoutThreshold := int64(26214)
	scoutOcc := 42.4
	scoutCacheHit := 82.6
	scoutKvHit := 0.86
	scoutCumKv := 0.84
	lastCompacted := now.Add(-18 * time.Minute)
	succeededRuns := int32(6)

	adaName := "Ada"
	adaRuntime := "claude"
	adaModel := "claude-sonnet-4-6"
	adaWindow := int64(200000)
	adaThreshold := int64(160000)
	adaOcc := 24.1
	adaCacheHit := 78.4

	return RoomContextTelemetryDTO{
		RoomID:     roomID,
		SideChatID: sideChatID,
		Supported:  true,
		Demo:       true,
		Items: []api.RoomAgentContextTelemetry{
			{
				AgentActorID:              "act_scout",
				AgentDisplayName:          &scoutName,
				RuntimeType:               &scoutRuntime,
				Model:                     &scoutModel,
				Availability:              "exact",
				ContextWindow:             &scoutWindow,
				CompactionThresholdTokens: &scoutThreshold,
				LastUsage: &api.RoomContextLastUsage{
					Input:                1920,
					CacheRead:            9120,
					CacheWrite:           1260,
					Output:               1180,
					Reasoning:            420,
					ContextUsedTokens:    13900,
					OccupancyPct:         &scoutOcc,
					CacheHitPct:          &scoutCacheHit,
					KvHitRatio:           &scoutKvHit,
					CumulativeKvHitRatio: &scoutCumKv,
				},
				SessionUsage: &api.RoomContextSessionUsage{
					Input:       11400,
					CacheRead:   54800,
					CacheWrite:  6900,
					Output:      7200,
					Reasoning:   2300,
					TotalTokens: 82600,
					RunCount:    6,
				},
				CompactionCount: 1,
				CompactionState: &api.RoomContextCompactionState{
					LastCompactedAt: &lastCompacted,
					SucceededRuns:   &succeededRuns,
				},
				InstructionTier: "compact",
				IsLocal:         true,
				UpdatedAt:       &now,
			},
			{
				AgentActorID:              "act_ada",
				AgentDisplayName:          &adaName,
				RuntimeType:               &adaRuntime,
				Model:                     &adaModel,
				Availability:              "exact",
				ContextWindow:             &adaWindow,
				CompactionThresholdTokens: &adaThreshold,
				LastUsage: &api.RoomContextLastUsage{
					Input:             8600,
					CacheRead:         31200,
					CacheWrite:        5200,
					Output:            2400,
					Reasoning:         800,
					ContextUsedTokens: 48200,
					OccupancyPct:      &adaOcc,
					CacheHitPct:       &adaCacheHit,
				},
				SessionUsage: &api.RoomContextSessionUsage{
					Input:       32400,
					CacheRead:   148000,
					CacheWrite:  18400,
					Output:      12900,
					Reasoning:   4100,
					TotalTokens: 215800,
					RunCount:    9,
				},
				CompactionCount: 0,
				InstructionTier: "full",
				IsLocal:         false,
				UpdatedAt:       &now,
			},
		},
	}
}

func demoSystemTelemetry(computerID string) *api.SystemTelemetryView {
	const giB int64 = 1024 * 1024 * 1024
	now := time.Now().UTC()

	displayName := "Studio Mac"
	chipName := "Apple M3 Pro"
	osLabel := "macOS 15.4"
	arch := "arm64"
	gpuName := "Apple M3 Pro 18-Core GPU"
	gpuCores := 18
	aneCores := 16
	cpuLoad := float32(28.5)
	gpuUtil := float32(42.0)
	aneUtil := float32(19.0)
	socTemp := float32(54.2)
	pkgW := float32(24.8)
	pressure := "nominal"
	thermalState := "nominal"
	recWorkingSet := 18 * giB
	pinnedBytes := int64(820 * 1024 * 1024)
	multimodalBytes := int64(512 * 1024 * 1024)
	voiceBytes := int64(410 * 1024 * 1024)
	osWiredBytes := int64(2350 * 1024 * 1024)
	compressedBytes := int64(980 * 1024 * 1024)
	effectiveDecodeGbS := float32(128.4)
	theoreticalGbS := float32(150.0)
	bwUtil := float32(85.6)

	hotUsed := int64(1180 * 1024 * 1024)
	hotMax := 2 * giB
	ssdUsed := int64(3680 * 1024 * 1024)
	ssdMax := 16 * giB
	cacheEff := 0.88
	avgPrefill := 612.0
	avgGen := 74.5
	aneAvail := true
	nativeKernel := true
	customAvail := 6
	customTotal := 6
	waiting := 0
	prefilling := 0
	generating := 1
	guardMode := "conservative"
	guardGb := 18
	guardPressure := "nominal"
	kvBytes := int64(1450 * 1024 * 1024)
	kvRatio := 0.41
	warmDecode := float32(74.5)
	warmPrefill := float32(612.0)
	trainedCtx := int64(131072)
	prefixHit := float32(88.2)
	ttftP50 := float32(142.0)
	decodeCeiling := 88.0
	bwEff := 84.6

	if computerID == "comp_linux_box" {
		displayName = "Linux Build Box"
		chipName = "AMD EPYC 9354P"
		osLabel = "Ubuntu 24.04"
		arch = "amd64"
		gpuName = "NVIDIA RTX 4090"
		gpuCores = 128
	}

	return &api.SystemTelemetryView{
		ComputerID:    computerID,
		DisplayName:   displayName,
		Online:        true,
		Supported:     true,
		ViewerIsOwner: true,
		Telemetry: &api.SystemTelemetrySnapshot{
			ObservedAt: now,
			Hardware: api.SystemTelemetryHardware{
				Hostname:     computerID + ".local",
				Platform:     "darwin",
				Arch:         arch,
				Architecture: "unified",
				OsLabel:      osLabel,
				ChipName:     chipName,
				GpuName:      &gpuName,
				GpuCoreCount: &gpuCores,
				AneCores:     &aneCores,
				Cpu: api.SystemTelemetryCpu{
					TotalCores: 12,
					LoadPct:    &cpuLoad,
				},
				Gpu: api.SystemTelemetryGpu{
					UtilPct:    &gpuUtil,
					AneUtilPct: &aneUtil,
				},
				Memory: api.SystemTelemetryMemory{
					TotalBytes:                 24 * giB,
					UsedBytes:                  14 * giB,
					RecommendedWorkingSetBytes: &recWorkingSet,
					FreeHeadroomBytes:          10 * giB,
					ActiveAppsBytes:            3 * giB,
					ModelWeightsBytes:          4 * giB,
					KvCacheBytes:               kvBytes,
					ComputeBufferBytes:         int64(640 * 1024 * 1024),
					PinnedRetrievalBytes:       &pinnedBytes,
					MultimodalBytes:            &multimodalBytes,
					VoiceBytes:                 &voiceBytes,
					OsWiredBytes:               &osWiredBytes,
					CompressedBytes:            &compressedBytes,
					SystemRamTotalBytes:        24 * giB,
					SystemRamUsedBytes:         14 * giB,
					SystemRamAvailableBytes:    10 * giB,
					MemoryPressure:             &pressure,
				},
				Thermal: api.SystemTelemetryThermal{
					State:      &thermalState,
					Throttling: false,
					SocTempC:   &socTemp,
				},
				Power: api.SystemTelemetryPower{
					PackageW: &pkgW,
				},
				Bandwidth: api.SystemTelemetryBandwidth{
					EffectiveDecodeGbS: &effectiveDecodeGbS,
					EffectiveGbS:       &effectiveDecodeGbS,
					TheoreticalGbS:     &theoreticalGbS,
					UtilizationPct:     &bwUtil,
					Source:             "hardware_table",
				},
			},
			Inference: api.SystemTelemetryInference{
				ActiveRequestsCount:    1,
				QueuedRequestsCount:    0,
				ActiveSlots:            1,
				TotalSlots:             4,
				DecodeTokS:             74.5,
				PrefillTokS:            612.0,
				DecodeCeilingTokS:      &decodeCeiling,
				BandwidthEfficiencyPct: &bwEff,
				KvCacheTokensUsed:      13420,
				KvCacheTokensCapacity:  32768,
				KvCacheUsageRatio:      &kvRatio,
				PrefixCacheHitRatePct:  &prefixHit,
				TtftP50Ms:              &ttftP50,
				TotalTokensSession:     82600,
				Bottleneck: api.SystemTelemetryBottleneck{
					Kind:       "memory_bandwidth",
					Severity:   "nominal",
					ReasonCode: "nominal",
				},
				LoadedModels: []api.SystemTelemetryLoadedModel{
					{
						ID:                     "qwen3-4b:Q4_K_M",
						Name:                   "Qwen3 4B",
						Quant:                  "Q4_K_M",
						Engine:                 "omlx",
						Status:                 "running",
						Slots:                  4,
						ActiveSlots:            1,
						ContextWindow:          32768,
						VramBytes:              4 * giB,
						KvBytes:                &kvBytes,
						WarmDecodeTokS:         &warmDecode,
						WarmPrefillTokS:        &warmPrefill,
						TrainedContextTokens:   &trainedCtx,
						KvCacheUsageRatio:      &kvRatio,
						HotCacheUsedBytes:      &hotUsed,
						HotCacheMaxBytes:       &hotMax,
						PagedSsdCacheUsedBytes: &ssdUsed,
						PagedSsdCacheMaxBytes:  &ssdMax,
						CacheEfficiency:        &cacheEff,
						AvgPrefillTps:          &avgPrefill,
						AvgGenerationTps:       &avgGen,
						AnePrefillAvailable:    &aneAvail,
						NativeKernelActive:     &nativeKernel,
						CustomKernelsAvailable: &customAvail,
						CustomKernelsTotal:     &customTotal,
						WaitingRequests:        &waiting,
						PrefillingRequests:     &prefilling,
						GeneratingRequests:     &generating,
						MemoryGuardMode:        &guardMode,
						MemoryGuardGb:          &guardGb,
						MemoryPressureLevel:    &guardPressure,
					},
				},
			},
		},
	}
}

func demoUsageSummary(rng string) *api.TenantUsageSummary {
	if rng == "" {
		rng = "7d"
	}
	scale := int64(1)
	if rng == "30d" {
		scale = 4
	}
	now := time.Now().UTC()
	return &api.TenantUsageSummary{
		TenantID:    demoTenantID,
		Range:       rng,
		GeneratedAt: now,
		Kpi: api.TenantUsageKpiSummary{
			TotalTokens:           1_840_000 * scale,
			LocalTokens:           1_260_000 * scale,
			CloudTokens:           580_000 * scale,
			CacheReadTokens:       942_000 * scale,
			CacheHitPct:           74.6,
			CompactionCount:       4 * scale,
			TotalRuns:             62 * scale,
			SucceededRuns:         59 * scale,
			FailedRuns:            2 * scale,
			CanceledRuns:          1 * scale,
			EstimatedCloudCostUsd: 2.45 * float64(scale),
			LocalSavingsUsd:       6.18 * float64(scale),
		},
		Daily: []api.TenantUsageDailyBucket{
			{
				Date:                now.AddDate(0, 0, -2).Format("2006-01-02"),
				LocalTokens:         390_000,
				CloudCachedTokens:   110_000,
				CloudUncachedTokens: 45_000,
				OutputTokens:        38_000,
				Runs:                19,
				Compactions:         1,
			},
			{
				Date:                now.AddDate(0, 0, -1).Format("2006-01-02"),
				LocalTokens:         440_000,
				CloudCachedTokens:   145_000,
				CloudUncachedTokens: 52_000,
				OutputTokens:        44_000,
				Runs:                22,
				Compactions:         2,
			},
			{
				Date:                now.Format("2006-01-02"),
				LocalTokens:         430_000,
				CloudCachedTokens:   162_000,
				CloudUncachedTokens: 66_000,
				OutputTokens:        46_000,
				Runs:                21,
				Compactions:         1,
			},
		},
		ByAgent: []api.TenantUsageAgentBreakdown{
			{
				AgentActorID:          "act_scout",
				AgentDisplayName:      "Scout",
				TotalTokens:           1_260_000 * scale,
				LocalTokens:           1_260_000 * scale,
				CloudTokens:           0,
				CacheHitPct:           82.6,
				Compactions:           3 * scale,
				Runs:                  41 * scale,
				FailedRuns:            1 * scale,
				AvgDurationMs:         3420,
				LocalSharePct:         100.0,
				EstimatedCloudCostUsd: 0,
				LocalSavingsUsd:       6.18 * float64(scale),
			},
			{
				AgentActorID:          "act_ada",
				AgentDisplayName:      "Ada",
				TotalTokens:           580_000 * scale,
				LocalTokens:           0,
				CloudTokens:           580_000 * scale,
				CacheHitPct:           68.4,
				Compactions:           1 * scale,
				Runs:                  21 * scale,
				FailedRuns:            1 * scale,
				AvgDurationMs:         4810,
				LocalSharePct:         0,
				EstimatedCloudCostUsd: 2.45 * float64(scale),
				LocalSavingsUsd:       0,
			},
		},
		ByModel: []api.TenantUsageModelBreakdown{
			{
				Provider:              "localmodels",
				Model:                 "qwen3-4b:Q4_K_M",
				IsLocal:               true,
				TotalTokens:           1_260_000 * scale,
				CacheHitPct:           82.6,
				Runs:                  41 * scale,
				EstimatedCloudCostUsd: 0,
				LocalSavingsUsd:       6.18 * float64(scale),
			},
			{
				Provider:              "anthropic",
				Model:                 "claude-sonnet-4-6",
				IsLocal:               false,
				TotalTokens:           580_000 * scale,
				CacheHitPct:           68.4,
				Runs:                  21 * scale,
				EstimatedCloudCostUsd: 2.45 * float64(scale),
				LocalSavingsUsd:       0,
			},
		},
		ByFailureCode: []api.TenantUsageFailureCodeCount{},
	}
}

func (r *Runtime) attachEdgeUsageSummary(ctx context.Context, dto *SettingsEdgeDTO) {
	if dto == nil {
		return
	}
	if client, tenantID, err := r.requireOpsClient(ctx); err == nil {
		if summary, uErr := client.GetTenantUsageSummary(ctx, tenantID, "7d", "", ""); uErr == nil {
			cp := summary
			dto.UsageSummary = &cp
		}
	}
}

func fetchOptionalUsageSummary(ctx context.Context, client *api.Client, tenantID string) *api.TenantUsageSummary {
	if client == nil || tenantID == "" {
		return nil
	}
	u, err := client.GetTenantUsageSummary(ctx, tenantID, "7d", "", "")
	if err != nil {
		return nil
	}
	return &u
}

func fetchOptionalSystemTelemetry(ctx context.Context, client *api.Client, tenantID, computerID string) *api.SystemTelemetryView {
	if client == nil || tenantID == "" || computerID == "" {
		return nil
	}
	st, err := client.GetLocalComputerSystemTelemetry(ctx, tenantID, computerID)
	if err != nil {
		return nil
	}
	return &st
}

func enrichDemoMacLocalModels(view *api.LocalModelsView) {
	if view == nil {
		return
	}
	bpw45, bpw48 := 4.5, 4.8
	quality82, quality89, quality93 := 82, 89, 93
	prefill612, decode74 := float32(612.0), float32(74.5)
	prefill310, decode34 := float32(310.0), float32(34.2)
	estDecode21 := 21.8
	params4B, params14B, params30B, active3B := "4B", "14B", "30B", "3B"
	archDense, archMoE := "dense", "moe"
	quantK, fidelityHigh, fidelityRef := "k-quant", "high", "near_lossless"
	engineOmlx := "omlx"
	degradedTrue := true
	kvQ8, kvQ4 := "q8_0", "q4_0"
	degradeReason := "stepped_down_context_for_headroom"

	for i := range view.Models {
		m := &view.Models[i].Model
		switch m.ID {
		case "qwen3-4b:Q4_K_M":
			m.Engine = &engineOmlx
			m.Architecture = &archDense
			m.Parameters = &params4B
			m.BitsPerWeight = &bpw45
			m.QuantMethod = &quantK
			m.QuantFidelity = &fidelityHigh
			m.Capabilities = []string{"tool_use", "reasoning", "coding", "multilingual"}
			m.PromptTokensPerSecond = &prefill612
			m.TokensPerSecond = &decode74
			m.QualityScore = &quality82
		case "qwen3-14b:Q4_K_M":
			m.Engine = &engineOmlx
			m.Architecture = &archDense
			m.Parameters = &params14B
			m.BitsPerWeight = &bpw48
			m.QuantMethod = &quantK
			m.QuantFidelity = &fidelityRef
			m.Capabilities = []string{"vision", "tool_use", "reasoning", "coding", "multilingual"}
			m.PromptTokensPerSecond = &prefill310
			m.TokensPerSecond = &decode34
			m.QualityScore = &quality89
			m.Degraded = &degradedTrue
			m.RequestedPosture = &api.LocalModelPosture{ContextTokens: 65536, Slots: 4, KvCacheQuant: &kvQ8}
			m.EffectivePosture = &api.LocalModelPosture{ContextTokens: 32768, Slots: 2, KvCacheQuant: &kvQ4}
			m.DegradationReason = &degradeReason
		case "qwen3-32b:Q4_K_M":
			m.Architecture = &archMoE
			m.Parameters = &params30B
			m.ActiveParameters = &active3B
			m.BitsPerWeight = &bpw45
			m.Capabilities = []string{"tool_use", "reasoning", "coding", "multilingual"}
			m.EstimatedTokensPerSecond = &estDecode21
			m.QualityScore = &quality93
		}
	}
}

func (r *Runtime) handleSettingsEdgeGet(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).getEdge(), "", nil
	}
	dto := r.buildSettingsEdgeDTO()
	r.attachEdgeUsageSummary(ctx, &dto)
	return dto, "", nil
}

func cloneLocalModelsView(in api.LocalModelsView) api.LocalModelsView {
	out := in
	out.Pools = slices.Clone(in.Pools)
	out.Models = make([]api.LocalModelView, len(in.Models))
	for i, mv := range in.Models {
		cp := mv
		cp.UsedBy = slices.Clone(mv.UsedBy)
		cp.Model.Capabilities = slices.Clone(mv.Model.Capabilities)
		if mv.Model.Download != nil {
			dl := *mv.Model.Download
			cp.Model.Download = &dl
		}
		if mv.Model.Error != nil {
			e := *mv.Model.Error
			cp.Model.Error = &e
		}
		if mv.Model.Storage != nil {
			st := *mv.Model.Storage
			st.Files = slices.Clone(mv.Model.Storage.Files)
			cp.Model.Storage = &st
		}
		out.Models[i] = cp
	}
	return out
}

func cloneModelSourceView(in api.ModelSourceView) api.ModelSourceView {
	out := in
	if in.Status != nil {
		st := *in.Status
		out.Status = &st
	}
	return out
}

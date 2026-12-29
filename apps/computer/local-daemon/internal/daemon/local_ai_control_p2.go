package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	bench "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/benchmark"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clitools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/dshplugins"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	localmodelspkg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	multimodalpkg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	telemetrypkg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxHubSearchQueryLen     = 200
	hubSearchControlTimeout  = 8 * time.Second
	maxConcurrentHubSearches = 4
	airlockHotSkipCooldown   = 30 * time.Second
)

type localAiControlP2 struct {
	cliTools                  *clitools.Manager
	perfRollup                PerfRollupProvider
	benchmarkMgr              *bench.Manager
	hubSearchSem              chan struct{}
	hubSearchRegionFile       string
	hubSearchLegacyRegionFile string
	hubSearchEnv              map[string]string
	hubSearcher               func(context.Context, localmodelspkg.CustomHubSearchRequest) (localmodelspkg.CustomHubSearchResponse, error)
	onIncidentEvent           func(telemetrypkg.IncidentEventInput)
	lastAirlockSkipAt         time.Time
	meshLoop                  computeMeshLoopState
	localHealth               localHealthRunner
	localVaults               *localVaultService
	mcpToolsBaseline          *mcpproxy.ToolBaselineStore
}

func newLocalAiControlP2(nowFn func() time.Time) *localAiControlP2 {
	return &localAiControlP2{
		benchmarkMgr: bench.NewManager(bench.NewRunner(bench.RunnerOptions{Now: nowFn}), nowFn),
		hubSearchSem: make(chan struct{}, maxConcurrentHubSearches),
		meshLoop:     newComputeMeshLoopState(),
	}
}

func (c *LocalAiController) ensureP2Locked() *localAiControlP2 {
	if c.p2 == nil {
		c.p2 = newLocalAiControlP2(c.now)
	}
	return c.p2
}

func (c *LocalAiController) onSystemTelemetryChangedLocked(provider SystemTelemetryProvider) {
	p2 := c.ensureP2Locked()
	if p2.benchmarkMgr != nil && provider != nil {
		p2.benchmarkMgr.SetRunner(bench.NewRunner(bench.RunnerOptions{
			Telemetry: provider,
			Now:       c.now,
		}))
	}
}

func (c *LocalAiController) executeP2Action(ctx context.Context, action string, rawPayload json.RawMessage) (map[string]any, error) {
	switch action {
	case "local_perf_rollup":
		return c.executeLocalPerfRollup(rawPayload)
	case "local_benchmark_start":
		return c.executeLocalBenchmarkStart(ctx, rawPayload)
	case "local_benchmark_status":
		return c.executeLocalBenchmarkStatus()
	case "local_benchmark_cancel":
		return c.executeLocalBenchmarkCancel(rawPayload)
	case "local_models_hub_search":
		return c.executeLocalModelsHubSearch(ctx, rawPayload)
	case "local_health_summary",
		"local_health_overview",
		"local_health_run_checkup",
		"local_health_prepare_apply",
		"local_health_apply_daemon",
		"local_health_finalize_snapshot",
		"local_health_rollback_daemon",
		"local_health_dismiss",
		"local_health_policy_update":
		return c.executeLocalHealthAction(ctx, action, rawPayload)
	case "local_vault_list", "local_vault_status", "local_vault_reindex", "local_vault_search", "local_vault_update_access":
		return c.executeLocalVaultAction(ctx, action, rawPayload)
	case actionAutoReviewStatus,
		actionAutoReviewUpdateConfig,
		actionAutoReviewUpsertRule,
		actionAutoReviewDeleteRule,
		actionAutoReviewResetBreaker,
		actionAutoReviewRecordApproval,
		actionAutoReviewRevokeAutonomy,
		actionAutoReviewEvaluate:
		return c.executeAutoReviewAction(ctx, action, rawPayload)
	case actionMCPToolsBaselineList,
		actionMCPToolsBaselineApprove,
		actionMCPToolsBaselineReject:
		return c.executeMCPToolsBaselineAction(action, rawPayload)
	default:
		return nil, errors.New("unsupported local_ai_control action")
	}
}

func classifyLocalAiControlError(err error) (code, message string, retryable bool) {
	var blockedAppsErr *permission.CuaBlockedAppsError
	if errors.As(err, &blockedAppsErr) {
		return blockedAppsErr.Code, blockedAppsErr.Message, false
	}
	var gwErr *ExternalGatewayActionError
	if errors.As(err, &gwErr) {
		return gwErr.Code, gwErr.Message, gwErr.Retryable
	}
	var mmErr *multimodalpkg.ManagerActionError
	if errors.As(err, &mmErr) {
		return mmErr.Code, mmErr.Message, false
	}
	var benchErr *bench.ManagerError
	if errors.As(err, &benchErr) {
		return benchErr.Code, benchErr.Message, false
	}
	var hubErr *HubSearchControlError
	if errors.As(err, &hubErr) {
		return hubErr.Code, hubErr.Message, hubErr.Code == "HUB_SEARCH_RATE_LIMITED"
	}
	if code, msg, ok := classifyLocalHealthControlError(err); ok {
		return code, msg, false
	}
	if code, msg, ok := classifyLocalVaultError(err); ok {
		return code, msg, false
	}
	if code, msg, ok := classifyAutoReviewError(err); ok {
		return code, msg, false
	}
	if code, msg, ok := classifyMCPToolsBaselineError(err); ok {
		return code, msg, false
	}
	var cliErr *clitools.Error
	if errors.As(err, &cliErr) {
		return cliErr.Code, cliErr.Message, false
	}
	var dshErr *dshplugins.Error
	if errors.As(err, &dshErr) {
		return dshErr.Code, dshErr.Message, false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "LOCAL_AI_CONTROL_EXPIRED", "The local AI control request expired; try again.", true
	}
	return "LOCAL_AI_CONTROL_INVALID", err.Error(), false
}

// PerfRollupProvider exposes persistent 7d/30d per-model local performance rollups.
type PerfRollupProvider interface {
	PerfRollupSummary(windowDays int) (telemetrypkg.PerfRollupSummary, error)
}

// HubSearchControlError carries a structured error code for community hub search RPCs.
type HubSearchControlError struct {
	Code    string
	Message string
}

func (e *HubSearchControlError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message == "" {
		return e.Code
	}
	return e.Message
}

// SetPerfRollupProvider attaches the persistent local perf rollup reader (typically *telemetry.Collector).
func (c *LocalAiController) SetPerfRollupProvider(provider PerfRollupProvider) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().perfRollup = provider
	c.mu.Unlock()
}

// SetBenchmarkManager replaces the single-flight 4-axis benchmark manager (primarily for tests).
func (c *LocalAiController) SetBenchmarkManager(mgr *bench.Manager) {
	if c == nil || mgr == nil {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().benchmarkMgr = mgr
	c.mu.Unlock()
}

// SetHubSearchConfig provides region cache paths and environment values for hub search.
func (c *LocalAiController) SetHubSearchConfig(regionFile, legacyRegionFile string, env map[string]string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	p2 := c.ensureP2Locked()
	p2.hubSearchRegionFile = strings.TrimSpace(regionFile)
	p2.hubSearchLegacyRegionFile = strings.TrimSpace(legacyRegionFile)
	if len(env) > 0 {
		copied := make(map[string]string, len(env))
		for k, v := range env {
			copied[k] = v
		}
		p2.hubSearchEnv = copied
	} else {
		p2.hubSearchEnv = nil
	}
	c.mu.Unlock()
}

// SetHubSearcher overrides localmodels.SearchCustomHub in tests.
func (c *LocalAiController) SetHubSearcher(fn func(context.Context, localmodelspkg.CustomHubSearchRequest) (localmodelspkg.CustomHubSearchResponse, error)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().hubSearcher = fn
	c.mu.Unlock()
}

// SetOnIncidentEvent attaches a sink for structured lifecycle/incident events (such as airlock_hot_skip).
func (c *LocalAiController) SetOnIncidentEvent(fn func(telemetrypkg.IncidentEventInput)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().onIncidentEvent = fn
	c.mu.Unlock()
}

// CloseBenchmark cancels any active local benchmark run cleanly on shutdown.
func (c *LocalAiController) CloseBenchmark() {
	if c == nil {
		return
	}
	c.mu.RLock()
	var mgr *bench.Manager
	if c.p2 != nil {
		mgr = c.p2.benchmarkMgr
	}
	c.mu.RUnlock()
	if mgr != nil {
		mgr.Close()
	}
}

func (c *LocalAiController) emitAirlockHotSkip() {
	if c == nil {
		return
	}
	c.mu.Lock()
	p2 := c.ensureP2Locked()
	sink := p2.onIncidentEvent
	nowFn := c.now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()
	if sink == nil || (!p2.lastAirlockSkipAt.IsZero() && now.Sub(p2.lastAirlockSkipAt) < airlockHotSkipCooldown) {
		c.mu.Unlock()
		return
	}
	p2.lastAirlockSkipAt = now
	c.mu.Unlock()

	sink(telemetrypkg.IncidentEventInput{
		Timestamp: now,
		Kind:      telemetrypkg.EventKindAirlockHotSkip,
		Severity:  telemetrypkg.EventSeverityInfo,
		Subsystem: "airlock",
		Summary:   "Privacy Airlock skipped L2 semantic classifier because no local LLM is hot in memory",
		Detail:    map[string]any{"reason": "no_hot_llm_loaded"},
	})
}

func (c *LocalAiController) executeLocalPerfRollup(rawPayload json.RawMessage) (map[string]any, error) {
	windowDays := 7
	if len(rawPayload) > 0 {
		var req struct {
			Window     string `json:"window"`
			WindowDays int    `json:"window_days"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, errors.New("invalid local_perf_rollup payload")
		}
		switch strings.ToLower(strings.TrimSpace(req.Window)) {
		case "30d":
			windowDays = 30
		case "7d", "":
			if req.WindowDays == 30 {
				windowDays = 30
			}
		default:
			return nil, errors.New("window must be 7d or 30d")
		}
	}

	c.mu.RLock()
	var provider PerfRollupProvider
	if c.p2 != nil {
		provider = c.p2.perfRollup
	}
	nowFn := c.now
	c.mu.RUnlock()

	var summary telemetrypkg.PerfRollupSummary
	if provider != nil {
		var err error
		summary, err = provider.PerfRollupSummary(windowDays)
		if err != nil {
			return nil, fmt.Errorf("read local perf rollup: %w", err)
		}
	} else {
		if nowFn == nil {
			nowFn = time.Now
		}
		winLabel := "7d"
		if windowDays == 30 {
			winLabel = "30d"
		}
		summary = telemetrypkg.PerfRollupSummary{
			Window:      winLabel,
			WindowDays:  windowDays,
			GeneratedAt: nowFn().UTC().Format(time.RFC3339),
			Models:      []telemetrypkg.ModelPerfRollup{},
		}
	}
	return marshalToJSONMap(summary)
}

func (c *LocalAiController) executeLocalBenchmarkStart(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	var req struct {
		ModelID          string `json:"model_id"`
		EnduranceWindows int    `json:"endurance_windows"`
		OptInSubmission  bool   `json:"opt_in_submission"`
	}
	if len(rawPayload) == 0 {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeInvalid, Message: "model_id is required"}
	}
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeInvalid, Message: "invalid local_benchmark_start payload"}
	}
	targetID := strings.TrimSpace(req.ModelID)
	if targetID == "" {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeInvalid, Message: "model_id is required"}
	}
	if req.EnduranceWindows < 0 || req.EnduranceWindows > 5 {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeInvalid, Message: "endurance_windows must be between 1 and 5"}
	}

	c.mu.RLock()
	var mgr *bench.Manager
	if c.p2 != nil {
		mgr = c.p2.benchmarkMgr
	}
	snapFn := c.localModelsSnapshot
	authFn := c.localModelAuthLookup
	explicitDescPath := c.omlxDescriptorPath
	extGateway := c.externalGateway
	stateDir := c.stateDir
	telProvider := c.systemTelemetry
	c.mu.RUnlock()

	if mgr == nil {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeInvalid, Message: "benchmark runner is unavailable"}
	}
	if snapFn == nil {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeModelNotLoaded, Message: "local models library is unavailable"}
	}
	modelsSnap := snapFn()
	if modelsSnap == nil || !modelsSnap.Available {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeModelNotLoaded, Message: "no local models are currently available"}
	}

	var matched *wire.LocalModel
	for i := range modelsSnap.Models {
		row := &modelsSnap.Models[i]
		if row.ID == targetID || row.PiModel == targetID || row.Name == targetID {
			matched = row
			break
		}
	}
	if matched == nil || matched.State != "loaded" || matched.Endpoint == nil || !isLoopbackEndpointURL(strings.TrimSpace(matched.Endpoint.BaseURL)) {
		return nil, &bench.ManagerError{
			Code:    bench.ErrorCodeModelNotLoaded,
			Message: "load the model first before running the 4-axis benchmark",
		}
	}

	// Memory-safety guard: refuse launching a sustained benchmark while host memory pressure is critical.
	if telProvider != nil {
		probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		telSnap, err := telProvider.Sample(probeCtx)
		cancel()
		if err == nil && strings.EqualFold(telSnap.Hardware.Memory.MemoryPressure, "critical") {
			return nil, &bench.ManagerError{
				Code:    bench.ErrorCodeMemoryPressure,
				Message: "host memory pressure is critical; free memory before starting a benchmark",
			}
		}
	}

	baseURL := strings.TrimSpace(matched.Endpoint.BaseURL)
	defaultServed := servedModelNameForRow(matched)
	servedModel, apiKey := resolveHotClassifierAuth(matched, baseURL, defaultServed, authFn, explicitDescPath, extGateway, stateDir)
	if apiKey == "" {
		apiKey = readDeployLoopbackAPIKey(stateDir, matched.ID)
	}

	slots := uint64(1)
	if matched.Concurrency != nil && *matched.Concurrency > 0 {
		slots = *matched.Concurrency
	}
	kvQuant := ""
	if matched.EffectivePosture != nil {
		kvQuant = strings.TrimSpace(matched.EffectivePosture.KvCacheQuant)
	}
	enduranceWindows := req.EnduranceWindows
	if enduranceWindows <= 0 {
		enduranceWindows = 3
	}

	status, err := mgr.Start(bench.StartRequest{
		ModelName:       matched.Name,
		OptInSubmission: req.OptInSubmission,
		RunConfig: bench.RunConfig{
			EndpointURL:       baseURL,
			APIKey:            apiKey,
			ModelID:           matched.ID,
			RequestModel:      servedModel,
			Quant:             matched.Quant,
			Engine:            matched.Engine,
			ContextWindow:     matched.ContextTokens,
			Slots:             slots,
			KVQuant:           kvQuant,
			ModelWeightsBytes: matched.MemoryBytes,
			EnduranceWindows:  enduranceWindows,
		},
	})
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(status)
}

func (c *LocalAiController) executeLocalBenchmarkStatus() (map[string]any, error) {
	c.mu.RLock()
	var mgr *bench.Manager
	if c.p2 != nil {
		mgr = c.p2.benchmarkMgr
	}
	c.mu.RUnlock()
	if mgr == nil {
		return marshalToJSONMap(bench.RunStatus{State: bench.RunStateIdle, Phase: "idle"})
	}
	return marshalToJSONMap(mgr.Status())
}

func (c *LocalAiController) executeLocalBenchmarkCancel(rawPayload json.RawMessage) (map[string]any, error) {
	var req struct {
		RunID string `json:"run_id"`
	}
	if len(rawPayload) > 0 {
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &bench.ManagerError{Code: bench.ErrorCodeInvalid, Message: "invalid local_benchmark_cancel payload"}
		}
	}
	c.mu.RLock()
	var mgr *bench.Manager
	if c.p2 != nil {
		mgr = c.p2.benchmarkMgr
	}
	c.mu.RUnlock()
	if mgr == nil {
		return nil, &bench.ManagerError{Code: bench.ErrorCodeNotRunning, Message: "no benchmark run is active"}
	}
	status, err := mgr.Cancel(req.RunID)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(status)
}

func (c *LocalAiController) executeLocalModelsHubSearch(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	var req struct {
		Query    string `json:"query"`
		Hub      string `json:"hub"`
		Format   string `json:"format"`
		Modality string `json:"modality"`
		Limit    int    `json:"limit"`
	}
	if len(rawPayload) > 0 {
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &HubSearchControlError{Code: "HUB_SEARCH_INVALID", Message: "invalid local_models_hub_search payload"}
		}
	}
	query := strings.TrimSpace(req.Query)
	if len(query) > maxHubSearchQueryLen {
		return nil, &HubSearchControlError{Code: "HUB_SEARCH_INVALID", Message: "search query is too long"}
	}
	hub := strings.ToLower(strings.TrimSpace(req.Hub))
	if hub == "" {
		hub = "all"
	}
	format := strings.ToLower(strings.TrimSpace(req.Format))
	if format == "" {
		format = "auto"
	}
	modality := strings.ToLower(strings.TrimSpace(req.Modality))
	if modality == "" {
		modality = "all"
	}

	c.mu.RLock()
	var sem chan struct{}
	var regionFile, legacyRegionFile string
	var env map[string]string
	var searcher func(context.Context, localmodelspkg.CustomHubSearchRequest) (localmodelspkg.CustomHubSearchResponse, error)
	if c.p2 != nil {
		sem = c.p2.hubSearchSem
		regionFile = c.p2.hubSearchRegionFile
		legacyRegionFile = c.p2.hubSearchLegacyRegionFile
		env = c.p2.hubSearchEnv
		searcher = c.p2.hubSearcher
	}
	snapFn := c.localModelsSnapshot
	telProvider := c.systemTelemetry
	c.mu.RUnlock()

	if sem != nil {
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		default:
			return nil, &HubSearchControlError{Code: "HUB_SEARCH_RATE_LIMITED", Message: "too many concurrent hub searches; wait a moment and retry"}
		}
	}

	var totalMemBytes, metalWorkingSetBytes uint64
	platform, arch := runtime.GOOS, runtime.GOARCH
	omlxAvailable := false

	if snapFn != nil {
		if snap := snapFn(); snap != nil {
			if snap.Host != nil {
				if snap.Host.RamTotalBytes > 0 {
					totalMemBytes = snap.Host.RamTotalBytes
				}
				if p := strings.TrimSpace(snap.Host.Platform); p != "" {
					platform = p
				}
				if a := strings.TrimSpace(snap.Host.Arch); a != "" {
					arch = a
				}
			}
			for _, m := range snap.Models {
				if strings.EqualFold(strings.TrimSpace(m.Engine), localmodelspkg.EngineOMLX) {
					omlxAvailable = true
					break
				}
			}
		}
	}
	if telProvider != nil {
		probeCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		if telSnap, err := telProvider.Sample(probeCtx); err == nil {
			if totalMemBytes == 0 && telSnap.Hardware.Memory.SystemRamTotalBytes > 0 {
				totalMemBytes = telSnap.Hardware.Memory.SystemRamTotalBytes
			}
			if telSnap.Hardware.Memory.RecommendedWorkingSetBytes != nil && *telSnap.Hardware.Memory.RecommendedWorkingSetBytes > 0 {
				metalWorkingSetBytes = *telSnap.Hardware.Memory.RecommendedWorkingSetBytes
			}
		}
		cancel()
	}

	searchReq := localmodelspkg.CustomHubSearchRequest{
		Hub:                  hub,
		Query:                query,
		Format:               format,
		Modality:             modality,
		Limit:                req.Limit,
		RegionFile:           regionFile,
		LegacyRegionFile:     legacyRegionFile,
		Env:                  env,
		Platform:             platform,
		Arch:                 arch,
		TotalMemoryBytes:     totalMemBytes,
		MetalWorkingSetBytes: metalWorkingSetBytes,
		OMLXAvailable:        omlxAvailable,
	}

	if searcher == nil {
		searcher = localmodelspkg.SearchCustomHub
	}
	searchCtx, cancel := context.WithTimeout(ctx, hubSearchControlTimeout)
	defer cancel()
	resp, err := searcher(searchCtx, searchReq)
	if err != nil {
		var hubErr *localmodelspkg.HubSearchError
		if errors.As(err, &hubErr) {
			switch hubErr.Code {
			case "invalid_request":
				return nil, &HubSearchControlError{Code: "HUB_SEARCH_INVALID", Message: hubErr.Message}
			case "hub_airgap_blocked":
				return nil, &HubSearchControlError{Code: "AIRGAP_BLOCKED", Message: hubErr.Message}
			case "hub_private_address_blocked":
				return nil, &HubSearchControlError{Code: "HUB_SEARCH_NETWORK_BLOCKED", Message: hubErr.Message}
			case "hub_timeout":
				return nil, &HubSearchControlError{Code: "HUB_SEARCH_TIMEOUT", Message: hubErr.Message}
			}
		}
		return nil, &HubSearchControlError{Code: "HUB_SEARCH_UPSTREAM_FAILED", Message: err.Error()}
	}
	return marshalToJSONMap(resp)
}

func readDeployLoopbackAPIKey(stateDir, modelID string) string {
	if strings.TrimSpace(stateDir) == "" || strings.TrimSpace(modelID) == "" {
		return ""
	}
	safeName := strings.NewReplacer("/", "_", "\\", "_", "..", "_").Replace(strings.TrimSpace(modelID))
	if safeName == "" {
		return ""
	}
	deployPath := filepath.Join(stateDir, "local-models", "library", "models", safeName+".json")
	raw, err := os.ReadFile(deployPath)
	if err != nil || len(raw) > 1<<20 {
		return ""
	}
	var doc struct {
		APIKeyFile string `json:"api_key_file"`
	}
	if json.Unmarshal(raw, &doc) != nil || strings.TrimSpace(doc.APIKeyFile) == "" {
		return ""
	}
	keyBytes, err := os.ReadFile(strings.TrimSpace(doc.APIKeyFile))
	if err != nil || len(keyBytes) > 4096 {
		return ""
	}
	return strings.TrimSpace(string(keyBytes))
}

func marshalToJSONMap(v any) (map[string]any, error) {
	encoded, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, err
	}
	if out == nil {
		out = map[string]any{}
	}
	return out, nil
}

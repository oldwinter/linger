package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	healthlm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	pinative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	healthtel "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	healthWorkloadInteractive        = lh.WorkloadInteractive
	healthWorkloadBackground         = lh.WorkloadBackground
	maxForegroundQuietMs      uint64 = 600_000
)

func clampForegroundQuietMs(ms uint64) uint64 {
	if ms > maxForegroundQuietMs {
		return maxForegroundQuietMs
	}
	return ms
}

func isLocalHealthEligibleEngine(engine, modelID string) bool {
	trimmedModel := strings.TrimSpace(modelID)
	if healthlm.IsByokRuntimeModel(trimmedModel) {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "omlx", "mlx", lh.EngineKindOMLXManaged, lh.EngineKindOMLXAttached,
		lh.EngineKindLlamaCpp, "llama.cpp", "llama_cpp",
		lh.EngineKindOllama, lh.EngineKindLMStudio, "lm_studio",
		"local", "localmodels":
		return true
	case "":
		return strings.HasPrefix(trimmedModel, "localmodels-lib/") || strings.HasPrefix(trimmedModel, "localmodels-lib-")
	default:
		return false
	}
}

type cachedTelemetrySnapshotProvider interface {
	LatestCachedSnapshot() *wire.SystemTelemetrySnapshot
}

type localHealthRunner = *lh.Service

type daemonHealthResponseSample = lh.ResponseSample

func classifyLocalHealthControlError(err error) (code, message string, ok bool) {
	var confErr *lh.ConflictError
	if errors.As(err, &confErr) {
		return confErr.ConflictCode, confErr.Error(), true
	}
	var healthErr *lh.ControlError
	if errors.As(err, &healthErr) {
		return healthErr.Code, healthErr.Message, true
	}
	return "", "", false
}

type localModelTuningLibrary interface {
	IdleUnloadTTL() time.Duration
	SetIdleUnloadTTL(d time.Duration)
	SetMaxConcurrencyOverride(modelID string, limit int)
	MaxConcurrencyOverride(modelID string) (int, bool)
	SetForegroundQuietMs(ms *uint64)
	ForegroundQuietMs() *uint64
	SetStandbyPolicy(policy string) error
	StandbyPolicy() string
	OMLXBackend() *healthlm.OMLXBackend
}

type localModelIdleTTLOverrideProvider interface {
	HasIdleTTLOverride(modelID string) bool
}

type localModelJITOriginProvider interface{ IsJITModelOriginAuto(modelID string) bool }

type modelErrorRecorder interface {
	RecordModelError(modelID, engine string)
}

// crashAutoRestartFencer fences and drains local-model crash auto-restart
// around external oMLX process restarts (runtime tuning, auto-rollback,
// reset-to-defaults) so no automatic load races the restart.
type crashAutoRestartFencer interface {
	FenceCrashAutoRestartsForTuning(reason string) (func(), error)
}

func fenceCrashAutoRestartsForTuning(library any, reason string) (func(), error) {
	if fencer, ok := library.(crashAutoRestartFencer); ok {
		return fencer.FenceCrashAutoRestartsForTuning(reason)
	}
	return func() {}, nil
}

// LocalModelsIdleUnloadTTLProvider exposes the Library's live IdleUnloadTTL getter.
func (d *Daemon) LocalModelsIdleUnloadTTLProvider() func() time.Duration {
	if d == nil {
		return nil
	}
	if tunable, ok := d.localModels.(localModelTuningLibrary); ok {
		return tunable.IdleUnloadTTL
	}
	return nil
}

// InitLocalHealth opens <stateDir>/telemetry/local-health.sqlite, replays saved
// tuning overrides, wires Collector incident observation, and registers the
// localhealth Service on both Daemon and LocalAiController.
func (d *Daemon) InitLocalHealth(collector *healthtel.Collector) error {
	if d == nil || strings.TrimSpace(d.stateDirectory) == "" {
		return nil
	}
	dbPath := filepath.Join(strings.TrimSpace(d.stateDirectory), "telemetry", "local-health.sqlite")
	adapter := &daemonHealthAdapter{daemon: d}
	svc, err := lh.NewService(lh.ServiceOptions{
		DBPath:          dbPath,
		ComputerID:      d.computerID,
		ComputerName:    d.displayName,
		ContextProvider: adapter,
		KnobApplier:     adapter,
		Now:             d.now,
	})
	if err != nil {
		return err
	}
	svc.RestorePersistedOverrides(context.Background())
	d.SetLocalHealthService(svc)
	if collector != nil {
		d.healthCollector = collector
		collector.SetIncidentObserver(func(ev healthtel.IncidentEventInput) {
			rec := svc.Recorder()
			if rec == nil {
				return
			}
			rec.RecordIncident(lh.IncidentSample{
				Timestamp: ev.Timestamp,
				Kind:      ev.Kind,
				Severity:  ev.Severity,
				ModelID:   ev.ModelID,
				Engine:    ev.Subsystem,
				Detail:    ev.Detail,
			})
		})
		collector.SetSnapshotObserver(func(snap wire.SystemTelemetrySnapshot) {
			rec := svc.Recorder()
			if rec == nil {
				return
			}
			pressure := strings.ToLower(strings.TrimSpace(snap.Hardware.Memory.MemoryPressure))
			var swapMB float64
			if snap.Hardware.Memory.SwapUsedBytes != nil {
				swapMB = float64(*snap.Hardware.Memory.SwapUsedBytes) / float64(1<<20)
			}
			if pressure == "warn" || pressure == "warning" || pressure == "critical" || swapMB > 4096 {
				rt := adapter.SnapshotContext()
				if rt.ActiveModel.ModelID != "" && isLocalHealthEligibleEngine(rt.ActiveModel.Engine, rt.ActiveModel.ModelID) {
					rec.RecordMemoryPressureHour(rt.ActiveModel.ModelID, rt.ActiveModel.Engine, time.Time{})
				}
			}
		})
	}
	return nil
}

// SetLocalHealthService attaches a lh.Service to the Daemon and its controller.
func (d *Daemon) SetLocalHealthService(svc *lh.Service) {
	if d == nil {
		return
	}
	d.healthMu.Lock()
	d.healthService = svc
	d.healthMu.Unlock()
	if d.localAiControl != nil {
		d.localAiControl.SetLocalHealthService(svc)
	}
}

// LocalHealth returns the Daemon's localhealth Service, if initialized.
func (d *Daemon) LocalHealth() *lh.Service {
	if d == nil {
		return nil
	}
	d.healthMu.RLock()
	defer d.healthMu.RUnlock()
	return d.healthService
}

// CloseLocalHealth flushes and closes the localhealth Service on shutdown.
func (d *Daemon) CloseLocalHealth() {
	if svc := d.LocalHealth(); svc != nil {
		_ = svc.Close()
	}
}

func (d *Daemon) recordHealthResponse(sample lh.ResponseSample) {
	if !isLocalHealthEligibleEngine(sample.Engine, sample.ModelID) {
		return
	}
	if svc := d.LocalHealth(); svc != nil {
		if rec := svc.Recorder(); rec != nil {
			rec.RecordResponse(sample)
		}
	}
}

func (d *Daemon) recordHealthTerminal(modelID, engine, workloadGroup string, failed, userCanceled, yieldRequested bool) {
	if failed && strings.TrimSpace(modelID) != "" {
		if d.healthCollector != nil {
			d.healthCollector.RecordModelError(modelID, engine)
		} else if errRec, ok := d.systemTelemetry.(modelErrorRecorder); ok {
			errRec.RecordModelError(modelID, engine)
		}
	}
	if !isLocalHealthEligibleEngine(engine, modelID) {
		return
	}
	if svc := d.LocalHealth(); svc != nil {
		if rec := svc.Recorder(); rec != nil {
			rec.RecordTerminal(lh.TerminalSample{
				ModelID:        modelID,
				Engine:         engine,
				WorkloadGroup:  workloadGroup,
				Failed:         failed,
				UserCanceled:   userCanceled,
				YieldRequested: yieldRequested,
			})
		}
	}
}

func (d *Daemon) recordHealthColdLoad(modelID, engine string, duration time.Duration, failed bool) {
	if !isLocalHealthEligibleEngine(engine, modelID) {
		return
	}
	if svc := d.LocalHealth(); svc != nil {
		if rec := svc.Recorder(); rec != nil {
			rec.RecordColdLoad(modelID, engine, duration, failed, time.Time{})
		}
	}
}

func (d *Daemon) recordHealthStandbyReject(modelID, engine, workloadGroup string) {
	if !isLocalHealthEligibleEngine(engine, modelID) {
		return
	}
	if svc := d.LocalHealth(); svc != nil {
		if rec := svc.Recorder(); rec != nil {
			rec.RecordStandbyReject(modelID, engine, workloadGroup, time.Time{})
		}
	}
}

func (d *Daemon) recordHealthOMLXMetalOOM(modelID, engine string, cls healthlm.OMLXInferenceErrorClassification) {
	slog.Warn("local_models.omlx_metal_oom",
		"model", modelID,
		"engine", engine,
		"code", cls.Code,
		"http_status", cls.StatusCode,
		"suggested_actions", cls.SuggestedActions,
	)
	if !isLocalHealthEligibleEngine(engine, modelID) {
		return
	}
	if svc := d.LocalHealth(); svc != nil {
		if rec := svc.Recorder(); rec != nil {
			rec.RecordIncident(lh.IncidentSample{
				Kind:     lh.IncidentOOMStepdown,
				Severity: lh.FindingSeverityCritical,
				ModelID:  modelID,
				Engine:   engine,
				Detail: map[string]any{
					"code":              cls.Code,
					"http_status":       cls.StatusCode,
					"suggested_actions": cls.SuggestedActions,
				},
			})
		}
	}
}

func (d *Daemon) extractQueueWaitMs(payload json.RawMessage) *uint64 {
	if len(payload) == 0 {
		return nil
	}
	var body struct {
		QueueWaitMs *uint64 `json:"queue_wait_ms"`
	}
	if json.Unmarshal(payload, &body) != nil {
		return nil
	}
	return body.QueueWaitMs
}

func (d *Daemon) consumeActiveOperationQueueWait(operationID string) *uint64 {
	if operationID == "" {
		return nil
	}
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	active := d.activeOperations[operationID]
	if active == nil || active.queueWaitMs == nil {
		return nil
	}
	v := *active.queueWaitMs
	active.queueWaitMs = nil
	return &v
}

// SetLocalHealthService attaches the local health engine to LocalAiController.
func (c *LocalAiController) SetLocalHealthService(svc *lh.Service) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().localHealth = svc
	c.mu.Unlock()
}

func (c *LocalAiController) localHealthService() *lh.Service {
	if c == nil {
		return nil
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.p2 == nil {
		return nil
	}
	return c.p2.localHealth
}

func (c *LocalAiController) executeLocalHealthAction(ctx context.Context, action string, rawPayload json.RawMessage) (map[string]any, error) {
	svc := c.localHealthService()
	if svc == nil {
		return nil, &lh.ControlError{
			Code:    "LOCAL_HEALTH_UNSUPPORTED",
			Message: "local model health checkup service is not initialized on this computer",
		}
	}

	switch action {
	case "local_health_summary":
		var req struct {
			ComputerID string `json:"computer_id"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_summary payload"}
			}
		}
		res, err := svc.Summary(ctx, req.ComputerID)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_overview":
		var req struct {
			ComputerID     string             `json:"computer_id"`
			ViewerIsOwner  *bool              `json:"viewer_is_owner"`
			TeamHubContext *lh.TeamHubContext `json:"teamhub_context"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_overview payload"}
			}
		}
		owner := true
		if req.ViewerIsOwner != nil {
			owner = *req.ViewerIsOwner
		}
		res, err := svc.Overview(ctx, req.ComputerID, owner, req.TeamHubContext)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_run_checkup":
		var req struct {
			ComputerID     string             `json:"computer_id"`
			Force          bool               `json:"force"`
			TeamHubContext *lh.TeamHubContext `json:"teamhub_context"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_run_checkup payload"}
			}
		}
		res, err := svc.RunCheckup(ctx, req.ComputerID, req.Force, req.TeamHubContext)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_prepare_apply":
		var req lh.PrepareApplyRequest
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_prepare_apply payload"}
		}
		if req.ComputerID == "" {
			req.ComputerID = c.computerID
		}
		res, err := svc.Executor().PrepareApply(req)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_apply_daemon":
		var req lh.ApplyDaemonRequest
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_apply_daemon payload"}
		}
		if req.ComputerID == "" {
			req.ComputerID = c.computerID
		}
		res, err := svc.Executor().ApplyDaemon(ctx, req)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_finalize_snapshot":
		var req lh.FinalizeSnapshotRequest
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_finalize_snapshot payload"}
		}
		if req.ComputerID == "" {
			req.ComputerID = c.computerID
		}
		res, err := svc.Executor().FinalizeSnapshot(ctx, req)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_rollback_daemon":
		var req lh.RollbackDaemonRequest
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_rollback_daemon payload"}
		}
		if req.ComputerID == "" {
			req.ComputerID = c.computerID
		}
		res, err := svc.Executor().RollbackDaemon(ctx, req)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_dismiss":
		var req lh.DismissRequest
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_dismiss payload"}
		}
		res, err := svc.Dismiss(req)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	case "local_health_policy_update":
		var req lh.PolicyPatch
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, &lh.ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid local_health_policy_update payload"}
		}
		res, err := svc.UpdatePolicy(req)
		if err != nil {
			return nil, err
		}
		return marshalToJSONMap(res)

	default:
		return nil, errors.New("unsupported local_health action")
	}
}

type daemonHealthAdapter struct {
	daemon *Daemon
}

func (a *daemonHealthAdapter) SnapshotContext() lh.ServiceRuntimeContext {
	d := a.daemon
	rt := lh.ServiceRuntimeContext{
		ComputerID:   d.computerID,
		ComputerName: d.displayName,
		EngineKind:   lh.EngineKindNone,
		Host: lh.HostContext{
			HostPlatform: runtime.GOOS,
			HostArch:     runtime.GOARCH,
		},
	}
	var snap *wire.LocalModelsSnapshot
	if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
		snap = sp.Snapshot()
	}
	tunable, _ := d.localModels.(localModelTuningLibrary)
	if tunable != nil {
		rt.Host.IdleUnloadTTLSec = int(tunable.IdleUnloadTTL() / time.Second)
		if q := tunable.ForegroundQuietMs(); q != nil {
			rt.Host.ForegroundQuietMs = *q
		}
		rt.Host.StandbyPolicy = tunable.StandbyPolicy()
		if omlx := tunable.OMLXBackend(); omlx != nil {
			t := omlx.CurrentRestartTuning()
			rt.Host.OMLXMaxContextTokens = t.MaxContextTokens
			rt.Host.OMLXMaxConcurrentReqs = t.MaxConcurrentRequests
			rt.Host.OMLXMemoryGuardGB = t.MemoryGuardGB
			if omlx.IsRuntimeActiveForHealth(snap) {
				probeCtx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
				probe, probeErr := omlx.RefreshOMLXRuntimeProbeIfStale(probeCtx, 0)
				cancel()
				if probeErr == nil {
					rt.Host.OMLXRuntimeActive = true
					rt.Host.OMLXVersion = probe.Version
					rt.Host.OMLXLatestVersion = probe.LatestVersion
					rt.Host.OMLXUpdateAvailable = probe.UpdateAvailable
					rt.Host.OMLXReleaseURL = probe.ReleaseURL
					rt.Host.OMLXCustomKernelsReported = probe.CustomKernelsReported
					rt.Host.OMLXCustomKernelsAvailable = probe.CustomKernelsAvailable
				} else {
					omlx.InvalidateOMLXRuntimeProbe()
				}
			} else {
				omlx.InvalidateOMLXRuntimeProbe()
			}
		}
	}

	if snap != nil && snap.Available {
		if snap.Host != nil {
			if strings.TrimSpace(snap.Host.Platform) != "" {
				rt.Host.HostPlatform = strings.TrimSpace(snap.Host.Platform)
			}
			if strings.TrimSpace(snap.Host.Arch) != "" {
				rt.Host.HostArch = strings.TrimSpace(snap.Host.Arch)
			}
			rt.Host.TotalMemoryGB = float64(snap.Host.RamTotalBytes) / float64(1<<30)
			rt.HardwareFingerprint = fmt.Sprintf("%s-%s-%d", snap.Host.Platform, snap.Host.Arch, snap.Host.RamTotalBytes>>30)
		}
		for _, pool := range snap.Pools {
			if pool.TotalBytes > pool.UsedBytes {
				freeGB := float64(pool.TotalBytes-pool.UsedBytes) / float64(1<<30)
				if freeGB > rt.Host.FreeMemoryGB {
					rt.Host.FreeMemoryGB = freeGB
				}
			}
			for _, h := range pool.ExternalHolders {
				rt.Host.ExternalHolders = append(rt.Host.ExternalHolders, lh.ExternalHolder{
					Name:     h.Name,
					MemoryGB: float64(h.Bytes) / float64(1<<30),
				})
			}
		}
		for _, m := range snap.Models {
			mc := wireModelToHealthContext(m)
			rt.CatalogModels = append(rt.CatalogModels, mc)
			if m.State == "loaded" && rt.ActiveModel.ModelID == "" {
				rt.ActiveModel = mc
			}
		}
		if rt.ActiveModel.ModelID == "" && len(rt.CatalogModels) > 0 {
			for _, mc := range rt.CatalogModels {
				if mc.State == "idle" {
					rt.ActiveModel = mc
					break
				}
			}
		}
		rt.EngineKind = classifyHealthEngineKind(rt.ActiveModel.Engine, tunable)
	}
	if rt.ActiveModel.ModelID != "" {
		if ov, ok := pinative.GetPiCompactionTuningOverride(rt.ActiveModel.PiModel); ok {
			rt.Host.PiCompactionReserve = ov.ReserveTokens
			rt.Host.PiCompactionKeepRecent = ov.KeepRecentTokens
		}
		if tunable != nil && tunable.OMLXBackend() != nil {
			if enabled, ok := tunable.OMLXBackend().ModelA8PrefillEnabled(rt.ActiveModel.ModelID); ok {
				rt.Host.OMLXA8PrefillEnabled = enabled
			}
		}
		if store := a.modelPresetStore(); store != nil {
			if preset, found, err := store.Get(rt.ActiveModel.ModelID); err == nil && found {
				rt.Host.OMLXKVCacheCompression = preset.KVCacheCompression
			}
		}
		if rt.ActiveModel.State == "loaded" && rt.Host.IdleUnloadTTLSec > 0 {
			rt.ActiveModel.AvgIdleResidentMinutes = float64(rt.Host.IdleUnloadTTLSec) / 60.0
		}
	}
	// Populate real memory pressure & swap from cached host telemetry (zero subprocesses).
	var telSnap *wire.SystemTelemetrySnapshot
	if d.healthCollector != nil {
		telSnap = d.healthCollector.LatestCachedSnapshot()
	} else if cachedProv, ok := d.systemTelemetry.(cachedTelemetrySnapshotProvider); ok {
		telSnap = cachedProv.LatestCachedSnapshot()
	}
	if telSnap != nil {
		if p := strings.ToLower(strings.TrimSpace(telSnap.Hardware.Memory.MemoryPressure)); p != "" {
			rt.Host.MemoryPressure = p
		}
		if telSnap.Hardware.Memory.SwapUsedBytes != nil {
			rt.Host.SwapMB = float64(*telSnap.Hardware.Memory.SwapUsedBytes) / float64(1<<20)
		}
	}
	if rt.Host.MemoryPressure == "" && snap != nil {
		for _, m := range snap.Models {
			if m.MemoryPressureWarning != nil {
				switch strings.ToLower(strings.TrimSpace(m.MemoryPressureWarning.Level)) {
				case "high", "critical":
					rt.Host.MemoryPressure = "critical"
				case "soft", "warn", "warning":
					if rt.Host.MemoryPressure != "critical" {
						rt.Host.MemoryPressure = "warning"
					}
				}
			}
		}
	}
	return rt
}

func wireModelToHealthContext(m wire.LocalModel) lh.ModelContext {
	conc := 1
	if m.Concurrency != nil && *m.Concurrency > 0 {
		conc = int(*m.Concurrency)
	}
	var bpw, qual, estTokS float64
	if m.BitsPerWeight != nil {
		bpw = *m.BitsPerWeight
	}
	if m.QualityScore != nil {
		qual = float64(*m.QualityScore)
	}
	if m.EstimatedTokensPerSecond != nil {
		estTokS = *m.EstimatedTokensPerSecond
	}
	fitsNow := m.FitsNow != nil && *m.FitsNow
	bestForHost := m.BestForHost != nil && *m.BestForHost
	var supportedEfforts []string
	for _, capName := range m.Capabilities {
		lower := strings.ToLower(strings.TrimSpace(capName))
		if lower == "reasoning" || lower == "thinking" {
			supportedEfforts = []string{"none", "low", "medium", "high"}
			break
		}
	}
	return lh.ModelContext{
		ModelID:          m.ID,
		PiModel:          m.PiModel,
		Name:             m.Name,
		GroupID:          m.GroupID,
		Engine:           m.Engine,
		State:            m.State,
		Quant:            m.Quant,
		BitsPerWeight:    bpw,
		QualityScore:     qual,
		EstimatedTokS:    estTokS,
		ContextTokens:    m.ContextTokens,
		Concurrency:      conc,
		FitsNow:          fitsNow,
		BestForHost:      bestForHost,
		SupportedEfforts: supportedEfforts,
	}
}

func classifyHealthEngineKind(engine string, tunable localModelTuningLibrary) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case healthlm.EngineOMLX, healthlm.EngineMLX:
		if tunable != nil && tunable.OMLXBackend() != nil && tunable.OMLXBackend().IsManaged() {
			return lh.EngineKindOMLXManaged
		}
		return lh.EngineKindOMLXAttached
	case "ollama":
		return lh.EngineKindOllama
	case "lmstudio":
		return lh.EngineKindLMStudio
	case "":
		return lh.EngineKindNone
	default:
		return lh.EngineKindLlamaCpp
	}
}

func (a *daemonHealthAdapter) ReadKnob(knobKey string) (string, bool) {
	d := a.daemon
	tunable, _ := d.localModels.(localModelTuningLibrary)

	switch {
	case knobKey == lh.KnobIdleUnloadTTLSec:
		if tunable == nil {
			return "", false
		}
		return strconv.Itoa(int(tunable.IdleUnloadTTL() / time.Second)), true
	case strings.HasPrefix(knobKey, lh.KnobMaxConcurrencyPrefix):
		if tunable == nil {
			return "", false
		}
		modelID := strings.TrimPrefix(knobKey, lh.KnobMaxConcurrencyPrefix)
		if capVal, ok := tunable.MaxConcurrencyOverride(modelID); ok {
			return strconv.Itoa(capVal), true
		}
		if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
			if snap := sp.Snapshot(); snap != nil {
				for _, m := range snap.Models {
					if (m.ID == modelID || m.PiModel == modelID) && m.Concurrency != nil {
						return strconv.FormatUint(*m.Concurrency, 10), true
					}
				}
			}
		}
		return "", false
	case knobKey == lh.KnobForegroundQuietMs:
		if tunable == nil {
			return "", false
		}
		if q := tunable.ForegroundQuietMs(); q != nil {
			return strconv.FormatUint(clampForegroundQuietMs(*q), 10), true
		}
		return "0", true
	case knobKey == lh.KnobStandbyPolicy:
		if tunable == nil {
			return "", false
		}
		p := tunable.StandbyPolicy()
		if p == "" {
			p = lh.StandbyPolicySkipWhenStandby
		}
		return p, true
	case strings.HasPrefix(knobKey, lh.KnobPiCompactionPrefix):
		modelID := strings.TrimPrefix(knobKey, lh.KnobPiCompactionPrefix)
		if ov, ok := pinative.GetPiCompactionTuningOverride(modelID); ok {
			return fmt.Sprintf("reserve=%d,keep=%d", ov.ReserveTokens, ov.KeepRecentTokens), true
		}
		return "default", true
	case knobKey == lh.KnobOMLXMaxContextTokens:
		if tunable != nil && tunable.OMLXBackend() != nil {
			return strconv.FormatUint(tunable.OMLXBackend().MaxContextTokens(), 10), true
		}
		return "", false
	case strings.HasPrefix(knobKey, lh.KnobOMLXA8PrefillPrefix):
		if tunable != nil && tunable.OMLXBackend() != nil {
			modelID := strings.TrimPrefix(knobKey, lh.KnobOMLXA8PrefillPrefix)
			if enabled, ok := tunable.OMLXBackend().ModelA8PrefillEnabled(modelID); ok {
				return strconv.FormatBool(enabled), true
			}
		}
		return "", false
	case strings.HasPrefix(knobKey, lh.KnobOMLXKVCacheCompressionPrefix):
		if tunable == nil || tunable.OMLXBackend() == nil || !tunable.OMLXBackend().IsManaged() {
			return "", false
		}
		modelID := strings.TrimPrefix(knobKey, lh.KnobOMLXKVCacheCompressionPrefix)
		if !healthlm.ValidModelID(modelID) || !healthlm.ValidOMLXServedModelPathSegment(modelID) {
			return "", false
		}
		if store := a.modelPresetStore(); store != nil {
			if preset, found, err := store.Get(modelID); err == nil && found {
				return preset.KVCacheCompression, true
			}
		}
		return "", true
	case knobKey == lh.KnobOMLXMaxConcurrentReqs:
		if tunable != nil && tunable.OMLXBackend() != nil {
			return strconv.Itoa(tunable.OMLXBackend().CurrentRestartTuning().MaxConcurrentRequests), true
		}
		return "", false
	case knobKey == lh.KnobOMLXMemoryGuardGB:
		if tunable != nil && tunable.OMLXBackend() != nil {
			return strconv.Itoa(tunable.OMLXBackend().CurrentRestartTuning().MemoryGuardGB), true
		}
		return "", false
	case knobKey == lh.KnobLocalModelActive:
		if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
			if snap := sp.Snapshot(); snap != nil {
				for _, m := range snap.Models {
					if m.State == "loaded" && strings.TrimSpace(m.ID) != "" {
						return m.ID, true
					}
				}
			}
		}
		return "", false
	default:
		return "", false
	}
}

func (a *daemonHealthAdapter) ApplyKnob(ctx context.Context, step lh.MutationStep) error {
	return a.applyOrRestoreKnob(ctx, step.KnobKey, step.TargetID, step.AfterValue, step.Payload, false)
}

func (a *daemonHealthAdapter) RestoreKnob(ctx context.Context, knobKey, targetID, beforeValue string) error {
	return a.applyOrRestoreKnob(ctx, knobKey, targetID, beforeValue, nil, true)
}

func (a *daemonHealthAdapter) applyOrRestoreKnob(ctx context.Context, knobKey, targetID, value string, payload map[string]any, isRestore bool) error {
	d := a.daemon
	tunable, _ := d.localModels.(localModelTuningLibrary)

	switch {
	case knobKey == lh.KnobIdleUnloadTTLSec:
		if tunable == nil {
			return errors.New("local models library does not support TTL tuning")
		}
		sec, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil || sec < 0 {
			return fmt.Errorf("invalid idle_unload_ttl_sec %q", value)
		}
		dur := time.Duration(sec) * time.Second
		prevTTL := tunable.IdleUnloadTTL()
		return applyOMLXIdleTTLAllLoaded(ctx, d.localModels, tunable, dur, prevTTL, "configure oMLX idle TTL")

	case strings.HasPrefix(knobKey, lh.KnobMaxConcurrencyPrefix):
		if tunable == nil {
			return errors.New("local models library does not support concurrency override")
		}
		modelID := targetID
		if modelID == "" {
			modelID = strings.TrimPrefix(knobKey, lh.KnobMaxConcurrencyPrefix)
		}
		if isRestore && (strings.TrimSpace(value) == "" || strings.EqualFold(strings.TrimSpace(value), "default")) {
			tunable.SetMaxConcurrencyOverride(modelID, 0)
			return nil
		}
		limit, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil {
			return fmt.Errorf("invalid max_concurrency %q", value)
		}
		tunable.SetMaxConcurrencyOverride(modelID, limit)
		return nil

	case knobKey == lh.KnobForegroundQuietMs:
		if tunable == nil {
			return errors.New("local models library does not support foreground_quiet_ms")
		}
		if isRestore && (strings.TrimSpace(value) == "" || strings.TrimSpace(value) == "0") {
			tunable.SetForegroundQuietMs(nil)
			return nil
		}
		ms, err := strconv.ParseUint(strings.TrimSpace(value), 10, 64)
		if err != nil {
			return fmt.Errorf("invalid foreground_quiet_ms %q", value)
		}
		clamped := clampForegroundQuietMs(ms)
		tunable.SetForegroundQuietMs(&clamped)
		return nil

	case knobKey == lh.KnobStandbyPolicy:
		if tunable == nil {
			return errors.New("local models library does not support standby_policy")
		}
		return tunable.SetStandbyPolicy(strings.TrimSpace(value))

	case strings.HasPrefix(knobKey, lh.KnobPiCompactionPrefix):
		modelID := targetID
		if modelID == "" {
			modelID = strings.TrimPrefix(knobKey, lh.KnobPiCompactionPrefix)
		}
		piKey := a.resolvePiCompactionModelKey(modelID)
		agentDir := a.managedPiAgentDir()
		if isRestore && (strings.TrimSpace(value) == "" || strings.EqualFold(strings.TrimSpace(value), "default")) {
			if agentDir != "" && piKey != "" {
				ctxWin := d.localModelContextWindow("pi", piKey)
				_, err := pinative.RevertPiCompactionTuningOverrideAndRecycle(agentDir, piKey, ctxWin, "local_health_rollback", d.localModelsStateDir)
				return err
			}
			pinative.DeletePiCompactionTuningOverride(piKey)
			return nil
		}
		reserve, keep, ok := parseCompactionValues(value, payload)
		if !ok {
			return fmt.Errorf("invalid pi compaction override %q", value)
		}
		ov := pinative.PiCompactionTuningOverride{ReserveTokens: reserve, KeepRecentTokens: keep}
		if agentDir != "" && piKey != "" {
			_, err := pinative.ApplyPiCompactionTuningOverrideAndRecycle(agentDir, piKey, ov, "local_health_apply", d.localModelsStateDir)
			return err
		}
		pinative.SetPiCompactionTuningOverride(nonEmptyString(piKey, modelID), ov)
		return nil

	case knobKey == lh.KnobOMLXMaxContextTokens:
		if tunable == nil || tunable.OMLXBackend() == nil {
			return errors.New("oMLX backend unavailable")
		}
		tokens, err := strconv.ParseUint(strings.TrimSpace(value), 10, 64)
		if err != nil {
			return fmt.Errorf("invalid max_context_tokens %q", value)
		}
		tunable.OMLXBackend().SetMaxContextTokens(tokens)
		if agentDir := a.managedPiAgentDir(); agentDir != "" {
			d.InvalidateManagedPiResidents(agentDir, "local_health_omlx_context_tuning")
		}
		return nil

	case strings.HasPrefix(knobKey, lh.KnobOMLXA8PrefillPrefix):
		if tunable == nil || tunable.OMLXBackend() == nil {
			return errors.New("oMLX backend unavailable")
		}
		modelID := targetID
		if modelID == "" {
			modelID = strings.TrimPrefix(knobKey, lh.KnobOMLXA8PrefillPrefix)
		}
		enabled := strings.EqualFold(strings.TrimSpace(value), "true")
		return tunable.OMLXBackend().ConfigureModelA8Prefill(ctx, modelID, enabled)

	case strings.HasPrefix(knobKey, lh.KnobOMLXKVCacheCompressionPrefix):
		if tunable == nil || tunable.OMLXBackend() == nil || !tunable.OMLXBackend().IsManaged() {
			return errors.New("managed oMLX backend unavailable for kv_cache_compression")
		}
		omlx := tunable.OMLXBackend()
		knobSuffix := strings.TrimPrefix(knobKey, lh.KnobOMLXKVCacheCompressionPrefix)
		modelID := targetID
		if modelID == "" {
			modelID = knobSuffix
		} else if knobSuffix != "" && knobSuffix != modelID {
			return fmt.Errorf("kv_cache_compression target model ID %q does not match knob suffix %q", modelID, knobSuffix)
		}
		if !healthlm.ValidModelID(modelID) || !healthlm.ValidOMLXServedModelPathSegment(modelID) {
			return fmt.Errorf("invalid kv_cache_compression target model ID %q", modelID)
		}
		servedID := omlx.ResolveServedModelIDForSettings(modelID)
		if !healthlm.ValidOMLXServedModelPathSegment(servedID) {
			return fmt.Errorf("invalid oMLX served model path segment for %q", modelID)
		}

		var (
			persistedKV     string
			clearUpstreamKV bool
		)
		if isRestore {
			switch value {
			case "", "default":
				persistedKV = ""
				clearUpstreamKV = true
			case healthlm.ModelPresetKVCacheCompressionOff:
				persistedKV = healthlm.ModelPresetKVCacheCompressionOff
			case healthlm.ModelPresetKVCacheCompressionAffine8, healthlm.ModelPresetKVCacheCompressionAffine4:
				persistedKV = value
			default:
				return fmt.Errorf("invalid kv_cache_compression restore value %q", value)
			}
		} else {
			normKV, kvErr := healthlm.NormalizeKVCacheCompression(value)
			if kvErr != nil {
				return kvErr
			}
			if normKV == "" {
				return errors.New("kv_cache_compression apply value cannot be empty")
			}
			persistedKV = normKV
		}

		if omlx.IsExplicitlyStoppedOrClosed() {
			return errors.New("managed oMLX backend is stopped")
		}

		store := a.modelPresetStore()
		var (
			nextPreset   healthlm.ModelPreset
			rollbackDisk = func() (bool, error) { return false, nil }
			finishDisk   = func() {}
		)
		if store != nil {
			existing, found, readErr := store.Get(modelID)
			if readErr != nil {
				return readErr
			}
			if found {
				nextPreset = existing
			}
			nextPreset.KVCacheCompression = persistedKV
			isVLM := a.isModelVLM(modelID)
			caps := healthlm.ApplyModelVisionCapability(
				healthlm.ResolveModelPresetCapabilities(
					healthlm.EngineOMLX,
					true,
					omlx.Config().TotalMemoryBytes,
					omlx.NativeContextTokens(modelID),
					modelID,
				),
				isVLM,
			)
			_, _, rb, fin, setErr := store.SetWithTx(modelID, nextPreset, caps)
			if setErr != nil {
				return setErr
			}
			rollbackDisk = rb
			finishDisk = fin
		}
		defer finishDisk()

		report, applyErr := omlx.ApplyModelKVCacheCompressionWithDegradation(ctx, modelID, persistedKV, clearUpstreamKV)
		if applyErr != nil {
			if _, rbErr := rollbackDisk(); rbErr != nil {
				return fmt.Errorf("%w (preset disk rollback failed: %w)", applyErr, rbErr)
			}
			return applyErr
		}
		if report.Degraded && slices.Contains(report.UnsupportedFields, "kv_cache_compression") {
			if _, rbErr := rollbackDisk(); rbErr != nil {
				return fmt.Errorf("oMLX server rejected kv_cache_compression (requires oMLX >= v0.8.6; preset disk rollback failed: %w)", rbErr)
			}
			return errors.New("oMLX server rejected kv_cache_compression (requires oMLX >= v0.8.6)")
		}
		return nil

	case knobKey == lh.KnobOMLXMaxConcurrentReqs:
		if tunable == nil || tunable.OMLXBackend() == nil {
			return errors.New("oMLX backend unavailable")
		}
		n, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil || n < 1 {
			return fmt.Errorf("invalid omlx max_concurrent_requests %q", value)
		}
		releaseFence, fenceErr := fenceCrashAutoRestartsForTuning(d.localModels, "runtime_restart_tuning")
		if fenceErr != nil {
			return fenceErr
		}
		defer releaseFence()
		return tunable.OMLXBackend().ApplyRuntimeRestartTuning(ctx, d.downloadSourceEnv, healthlm.OMLXRestartTuningPatch{
			MaxConcurrentRequests: &n,
		}, healthlm.OMLXRestartTuningOptions{})

	case knobKey == lh.KnobOMLXMemoryGuardGB:
		if tunable == nil || tunable.OMLXBackend() == nil {
			return errors.New("oMLX backend unavailable")
		}
		gb, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil || gb < 1 {
			return fmt.Errorf("invalid omlx memory_guard_gb %q", value)
		}
		releaseFence, fenceErr := fenceCrashAutoRestartsForTuning(d.localModels, "runtime_restart_tuning")
		if fenceErr != nil {
			return fenceErr
		}
		defer releaseFence()
		return tunable.OMLXBackend().ApplyRuntimeRestartTuning(ctx, d.downloadSourceEnv, healthlm.OMLXRestartTuningPatch{
			MemoryGuardGB: &gb,
		}, healthlm.OMLXRestartTuningOptions{})

	case knobKey == lh.KnobLocalModelActive:
		if d.localModels == nil {
			return errors.New("local models library unavailable")
		}
		targetModel := strings.TrimSpace(value)
		if targetModel == "" {
			return errors.New("target local model is empty")
		}
		refusal, answered := d.localModels.Act(ctx, healthlm.Action{
			Name:  "load",
			Model: targetModel,
		}, time.Now().Add(15*time.Second))
		if !answered {
			return errors.New("timed out waiting for local model load acceptance")
		}
		if refusal != nil {
			return fmt.Errorf("local model load refused (%s): %s", refusal.Code, refusal.Detail)
		}
		slog.Info("local_health.active_model_switched", "model", targetModel)
		return nil

	default:
		return fmt.Errorf("unsupported daemon knob key %q", knobKey)
	}
}

func (a *daemonHealthAdapter) managedPiAgentDir() string {
	if strings.TrimSpace(a.daemon.localModelsStateDir) == "" {
		return ""
	}
	return filepath.Join(strings.TrimSpace(a.daemon.localModelsStateDir), "pi-home", ".pi", "agent")
}

func (a *daemonHealthAdapter) modelPresetStore() *healthlm.ModelPresetStore {
	if a == nil || a.daemon == nil {
		return nil
	}
	if psp, ok := a.daemon.localModels.(localModelPresetStoreProvider); ok {
		if store := psp.PresetStore(); store != nil {
			return store
		}
	}
	if stateDir := strings.TrimSpace(a.daemon.localModelsStateDir); stateDir != "" {
		return healthlm.NewModelPresetStore(stateDir, a.daemon.now)
	}
	return nil
}

func (a *daemonHealthAdapter) isModelVLM(modelID string) bool {
	if a == nil || a.daemon == nil {
		return false
	}
	if sp, ok := a.daemon.localModels.(localModelSnapshotProvider); ok {
		if snap := sp.Snapshot(); snap != nil {
			for _, m := range snap.Models {
				if m.ID != modelID {
					continue
				}
				if m.Vision {
					return true
				}
				for _, capName := range m.Capabilities {
					if strings.EqualFold(strings.TrimSpace(capName), "vision") {
						return true
					}
				}
				return false
			}
		}
	}
	return false
}

func (a *daemonHealthAdapter) resolvePiCompactionModelKey(modelID string) string {
	trimmed := strings.TrimSpace(modelID)
	if strings.Contains(trimmed, "/") {
		return trimmed
	}
	if sp, ok := a.daemon.localModels.(localModelSnapshotProvider); ok {
		if snap := sp.Snapshot(); snap != nil {
			for _, m := range snap.Models {
				if m.ID == trimmed && strings.Contains(m.PiModel, "/") {
					return m.PiModel
				}
			}
		}
	}
	return trimmed
}

func parseCompactionValues(value string, payload map[string]any) (reserve, keep int, ok bool) {
	if payload != nil {
		if r, okR := asPositiveInt(payload["reserve_tokens"]); okR {
			if k, okK := asPositiveInt(payload["keep_recent_tokens"]); okK {
				return r, k, true
			}
		}
	}
	var doc struct {
		ReserveTokens    int `json:"reserve_tokens"`
		KeepRecentTokens int `json:"keep_recent_tokens"`
	}
	if json.Unmarshal([]byte(value), &doc) == nil && doc.ReserveTokens > 0 && doc.KeepRecentTokens > 0 {
		return doc.ReserveTokens, doc.KeepRecentTokens, true
	}
	for _, part := range strings.Split(value, ",") {
		k, v, found := strings.Cut(strings.TrimSpace(part), "=")
		if !found {
			continue
		}
		n, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || n <= 0 {
			continue
		}
		switch strings.TrimSpace(k) {
		case "reserve":
			reserve = n
		case "keep":
			keep = n
		}
	}
	return reserve, keep, reserve > 0 && keep > 0
}

func asPositiveInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, n > 0
	case int64:
		return int(n), n > 0
	case float64:
		return int(n), n > 0
	default:
		return 0, false
	}
}

func nonEmptyString(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return strings.TrimSpace(b)
}

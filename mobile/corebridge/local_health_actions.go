package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// --- Local Health Corebridge DTOs ---

// OpsLocalHealthConflictDTO carries structured HTTP 409 conflict details to native shells.
type OpsLocalHealthConflictDTO struct {
	Code        string   `json:"code"`
	Message     string   `json:"message,omitempty"`
	RequestID   string   `json:"request_id,omitempty"`
	DriftedKeys []string `json:"drifted_keys"`
	Retryable   bool     `json:"retryable"`
}

// OpsLocalHealthOverviewDTO is returned by ops.localHealth.overview.
type OpsLocalHealthOverviewDTO struct {
	ComputerID string                           `json:"computer_id"`
	Supported  bool                             `json:"supported"`
	Overview   *api.LocalHealthOverviewResponse `json:"overview,omitempty"`
	Demo       bool                             `json:"demo,omitempty"`
}

// OpsLocalHealthRunDTO is returned by ops.localHealth.run.
type OpsLocalHealthRunDTO struct {
	ComputerID string                           `json:"computer_id"`
	Supported  bool                             `json:"supported"`
	Report     *api.LocalHealthReport           `json:"report,omitempty"`
	Overview   *api.LocalHealthOverviewResponse `json:"overview,omitempty"`
	Demo       bool                             `json:"demo,omitempty"`
}

// OpsLocalHealthApplyDTO is returned by ops.localHealth.apply.
type OpsLocalHealthApplyDTO struct {
	Accepted   bool                                `json:"accepted"`
	ComputerID string                              `json:"computer_id"`
	Supported  bool                                `json:"supported"`
	Result     *api.ApplyLocalHealthTuningResponse `json:"result,omitempty"`
	Overview   *api.LocalHealthOverviewResponse    `json:"overview,omitempty"`
	Conflict   *OpsLocalHealthConflictDTO          `json:"conflict,omitempty"`
	Demo       bool                                `json:"demo,omitempty"`
}

// OpsLocalHealthRollbackDTO is returned by ops.localHealth.rollback.
type OpsLocalHealthRollbackDTO struct {
	Accepted   bool                                   `json:"accepted"`
	ComputerID string                                 `json:"computer_id"`
	Supported  bool                                   `json:"supported"`
	Result     *api.RollbackLocalHealthTuningResponse `json:"result,omitempty"`
	Overview   *api.LocalHealthOverviewResponse       `json:"overview,omitempty"`
	Conflict   *OpsLocalHealthConflictDTO             `json:"conflict,omitempty"`
	Demo       bool                                   `json:"demo,omitempty"`
}

// OpsLocalHealthDismissDTO is returned by ops.localHealth.dismiss.
type OpsLocalHealthDismissDTO struct {
	OK         bool                                   `json:"ok"`
	ComputerID string                                 `json:"computer_id"`
	Supported  bool                                   `json:"supported"`
	Result     *api.DismissLocalHealthFindingResponse `json:"result,omitempty"`
	Overview   *api.LocalHealthOverviewResponse       `json:"overview,omitempty"`
	Demo       bool                                   `json:"demo,omitempty"`
}

type optionalComputeExtras struct {
	systemTelemetry *api.SystemTelemetryView
	localHealth     *api.LocalHealthOverviewResponse
}

func fetchOptionalComputeExtras(
	ctx context.Context,
	client *api.Client,
	tenantID, computerID string,
) optionalComputeExtras {
	if client == nil || tenantID == "" || computerID == "" {
		return optionalComputeExtras{}
	}
	var (
		wg  sync.WaitGroup
		out optionalComputeExtras
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		if st := fetchOptionalSystemTelemetry(ctx, client, tenantID, computerID); st != nil && st.ComputerID == computerID {
			out.systemTelemetry = st
		}
	}()
	go func() {
		defer wg.Done()
		if ov := fetchOptionalLocalHealth(ctx, client, tenantID, computerID); ov != nil && ov.ComputerID == computerID {
			out.localHealth = ov
		}
	}()
	wg.Wait()
	return out
}

func fetchOptionalLocalHealth(
	ctx context.Context,
	client *api.Client,
	tenantID, computerID string,
) *api.LocalHealthOverviewResponse {
	if client == nil || tenantID == "" || computerID == "" {
		return nil
	}
	ov, err := client.GetLocalHealthOverview(ctx, tenantID, computerID)
	if err != nil {
		return nil
	}
	ov.Normalize()
	return &ov
}

// --- Dispatch Router ---

func (r *Runtime) dispatchLocalHealthAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "ops.localHealth.overview":
		data, code, err := r.handleOpsLocalHealthOverview(ctx, payload)
		return data, code, true, err
	case "ops.localHealth.run":
		data, code, err := r.handleOpsLocalHealthRun(ctx, payload)
		return data, code, true, err
	case "ops.localHealth.apply":
		data, code, err := r.handleOpsLocalHealthApply(ctx, payload)
		return data, code, true, err
	case "ops.localHealth.rollback":
		data, code, err := r.handleOpsLocalHealthRollback(ctx, payload)
		return data, code, true, err
	case "ops.localHealth.dismiss":
		data, code, err := r.handleOpsLocalHealthDismiss(ctx, payload)
		return data, code, true, err
	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleOpsLocalHealthOverview(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		ov := demoLocalHealthFor(d).overview(computerID)
		return OpsLocalHealthOverviewDTO{
			ComputerID: computerID,
			Supported:  ov.Supported,
			Overview:   &ov,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	ov, err := client.GetLocalHealthOverview(ctx, tenantID, computerID)
	if err != nil {
		if api.IsLocalHealthUnsupportedError(err) {
			degraded := api.UnsupportedLocalHealthOverview(computerID)
			return OpsLocalHealthOverviewDTO{
				ComputerID: computerID,
				Supported:  false,
				Overview:   &degraded,
			}, "", nil
		}
		return nil, "", err
	}
	ov.Normalize()
	return OpsLocalHealthOverviewDTO{
		ComputerID: computerID,
		Supported:  ov.Supported,
		Overview:   &ov,
	}, "", nil
}

func (r *Runtime) handleOpsLocalHealthRun(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id"`
		Force      bool   `json:"force,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	if computerID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: local health run requires computer_id")
	}
	if d := r.demoRef(); d != nil {
		rep, ov := demoLocalHealthFor(d).run(computerID, p.Force)
		r.coalescer.MarkDirty("live")
		return OpsLocalHealthRunDTO{
			ComputerID: computerID,
			Supported:  ov.Supported,
			Report:     &rep,
			Overview:   &ov,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	var req api.RunLocalHealthCheckupRequest
	if p.Force {
		f := true
		req.Force = &f
	}
	res, err := client.RunLocalHealthCheckup(ctx, tenantID, computerID, req)
	if err != nil {
		if api.IsLocalHealthUnsupportedError(err) {
			degraded := api.UnsupportedLocalHealthOverview(computerID)
			return OpsLocalHealthRunDTO{
				ComputerID: computerID,
				Supported:  false,
				Overview:   &degraded,
			}, "", nil
		}
		return nil, "", err
	}
	res.Normalize()
	if !res.Overview.Supported {
		return OpsLocalHealthRunDTO{
			ComputerID: computerID,
			Supported:  false,
			Overview:   &res.Overview,
		}, "", nil
	}
	r.coalescer.MarkDirty("live")
	return OpsLocalHealthRunDTO{
		ComputerID: computerID,
		Supported:  true,
		Report:     &res.Report,
		Overview:   &res.Overview,
	}, "", nil
}

func (r *Runtime) handleOpsLocalHealthApply(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID              string   `json:"computer_id"`
		ReportID                string   `json:"report_id"`
		FindingIDs              []string `json:"finding_ids"`
		IdempotencyKey          string   `json:"idempotency_key"`
		ExpectedDaemonConfigGen *int64   `json:"expected_daemon_config_gen,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	reportID := strings.TrimSpace(p.ReportID)
	idemKey := strings.TrimSpace(p.IdempotencyKey)
	findingIDs := cleanNonEmptyStrings(p.FindingIDs)
	if computerID == "" || reportID == "" || idemKey == "" || len(findingIDs) == 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id, report_id, finding_ids, and idempotency_key are required")
	}
	if d := r.demoRef(); d != nil {
		res, ov, conflict := demoLocalHealthFor(d).apply(computerID, reportID, findingIDs, idemKey, p.ExpectedDaemonConfigGen)
		if conflict != nil {
			return OpsLocalHealthApplyDTO{
				Accepted:   false,
				ComputerID: computerID,
				Supported:  true,
				Overview:   &ov,
				Conflict:   conflict,
				Demo:       true,
			}, "", nil
		}
		r.coalescer.MarkDirty("live")
		return OpsLocalHealthApplyDTO{
			Accepted:   true,
			ComputerID: computerID,
			Supported:  true,
			Result:     &res,
			Overview:   &ov,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	res, err := client.ApplyLocalHealthTuning(ctx, tenantID, computerID, api.ApplyLocalHealthTuningRequest{
		ReportID:                reportID,
		FindingIDs:              findingIDs,
		IdempotencyKey:          idemKey,
		ExpectedDaemonConfigGen: p.ExpectedDaemonConfigGen,
	})
	if err != nil {
		if api.IsLocalHealthWriteUnsupportedError(err) {
			degraded := api.UnsupportedLocalHealthOverview(computerID)
			return OpsLocalHealthApplyDTO{
				Accepted:   false,
				ComputerID: computerID,
				Supported:  false,
				Overview:   &degraded,
			}, "", nil
		}
		if conflict, ok := api.AsLocalHealthConflict(err); ok {
			refreshed := fetchOptionalLocalHealth(ctx, client, tenantID, computerID)
			return OpsLocalHealthApplyDTO{
				Accepted:   false,
				ComputerID: computerID,
				Supported:  true,
				Overview:   refreshed,
				Conflict:   toOpsLocalHealthConflictDTO(conflict),
			}, "", nil
		}
		return nil, "", err
	}
	res.Normalize()
	refreshed := fetchOptionalLocalHealth(ctx, client, tenantID, computerID)
	r.coalescer.MarkDirty("live")
	return OpsLocalHealthApplyDTO{
		Accepted:   true,
		ComputerID: computerID,
		Supported:  true,
		Result:     &res,
		Overview:   refreshed,
	}, "", nil
}

func (r *Runtime) handleOpsLocalHealthRollback(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID      string  `json:"computer_id"`
		SnapshotID      string  `json:"snapshot_id"`
		IdempotencyKey  string  `json:"idempotency_key"`
		Force           *bool   `json:"force,omitempty"`
		SkipDriftedKeys *bool   `json:"skip_drifted_keys,omitempty"`
		Reason          *string `json:"reason,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	snapshotID := strings.TrimSpace(p.SnapshotID)
	idemKey := strings.TrimSpace(p.IdempotencyKey)
	if computerID == "" || snapshotID == "" || idemKey == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id, snapshot_id, and idempotency_key are required")
	}
	if d := r.demoRef(); d != nil {
		res, ov, conflict := demoLocalHealthFor(d).rollback(computerID, snapshotID, p.Force != nil && *p.Force, p.SkipDriftedKeys != nil && *p.SkipDriftedKeys)
		if conflict != nil {
			return OpsLocalHealthRollbackDTO{
				Accepted:   false,
				ComputerID: computerID,
				Supported:  true,
				Overview:   &ov,
				Conflict:   conflict,
				Demo:       true,
			}, "", nil
		}
		r.coalescer.MarkDirty("live")
		return OpsLocalHealthRollbackDTO{
			Accepted:   true,
			ComputerID: computerID,
			Supported:  true,
			Result:     &res,
			Overview:   &ov,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	res, err := client.RollbackLocalHealthTuning(ctx, tenantID, computerID, api.RollbackLocalHealthTuningRequest{
		SnapshotID:      snapshotID,
		IdempotencyKey:  idemKey,
		Force:           p.Force,
		SkipDriftedKeys: p.SkipDriftedKeys,
		Reason:          p.Reason,
	})
	if err != nil {
		if api.IsLocalHealthWriteUnsupportedError(err) {
			degraded := api.UnsupportedLocalHealthOverview(computerID)
			return OpsLocalHealthRollbackDTO{
				Accepted:   false,
				ComputerID: computerID,
				Supported:  false,
				Overview:   &degraded,
			}, "", nil
		}
		if conflict, ok := api.AsLocalHealthConflict(err); ok {
			refreshed := fetchOptionalLocalHealth(ctx, client, tenantID, computerID)
			return OpsLocalHealthRollbackDTO{
				Accepted:   false,
				ComputerID: computerID,
				Supported:  true,
				Overview:   refreshed,
				Conflict:   toOpsLocalHealthConflictDTO(conflict),
			}, "", nil
		}
		return nil, "", err
	}
	res.Normalize()
	refreshed := fetchOptionalLocalHealth(ctx, client, tenantID, computerID)
	r.coalescer.MarkDirty("live")
	return OpsLocalHealthRollbackDTO{
		Accepted:   true,
		ComputerID: computerID,
		Supported:  true,
		Result:     &res,
		Overview:   refreshed,
	}, "", nil
}

func (r *Runtime) handleOpsLocalHealthDismiss(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID       string  `json:"computer_id"`
		ReportID         string  `json:"report_id"`
		Action           string  `json:"action"`
		FindingID        *string `json:"finding_id,omitempty"`
		RuleID           *string `json:"rule_id,omitempty"`
		DedupFingerprint *string `json:"dedup_fingerprint,omitempty"`
		SnoozeDays       *int    `json:"snooze_days,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	reportID := strings.TrimSpace(p.ReportID)
	action := strings.TrimSpace(p.Action)
	if computerID == "" || reportID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id and report_id are required")
	}
	switch action {
	case api.LocalHealthDismissSnooze, api.LocalHealthDismissDismiss, api.LocalHealthDismissMarkViewed:
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported dismiss action %q", action)
	}
	if d := r.demoRef(); d != nil {
		res, ov := demoLocalHealthFor(d).dismiss(computerID, reportID, action, p.FindingID, p.SnoozeDays)
		r.coalescer.MarkDirty("live")
		return OpsLocalHealthDismissDTO{
			OK:         res.OK,
			ComputerID: computerID,
			Supported:  true,
			Result:     &res,
			Overview:   &ov,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient(ctx)
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	res, err := client.DismissLocalHealthFinding(ctx, tenantID, computerID, api.DismissLocalHealthFindingRequest{
		ReportID:         reportID,
		Action:           action,
		FindingID:        p.FindingID,
		RuleID:           p.RuleID,
		DedupFingerprint: p.DedupFingerprint,
		SnoozeDays:       p.SnoozeDays,
	})
	if err != nil {
		return nil, "", err
	}
	if !res.OK && res.ReportStatus == "" {
		degraded := api.UnsupportedLocalHealthOverview(computerID)
		return OpsLocalHealthDismissDTO{
			OK:         false,
			ComputerID: computerID,
			Supported:  false,
			Overview:   &degraded,
		}, "", nil
	}
	refreshed := fetchOptionalLocalHealth(ctx, client, tenantID, computerID)
	r.coalescer.MarkDirty("live")
	return OpsLocalHealthDismissDTO{
		OK:         res.OK,
		ComputerID: computerID,
		Supported:  true,
		Result:     &res,
		Overview:   refreshed,
	}, "", nil
}

func toOpsLocalHealthConflictDTO(err *api.LocalHealthConflictError) *OpsLocalHealthConflictDTO {
	if err == nil {
		return nil
	}
	keys := slices.Clone(err.DriftedKeys)
	if keys == nil {
		keys = []string{}
	}
	return &OpsLocalHealthConflictDTO{
		Code:        err.Code,
		Message:     err.Message,
		RequestID:   err.RequestID,
		DriftedKeys: keys,
		Retryable:   err.Retryable,
	}
}

func cleanNonEmptyStrings(items []string) []string {
	out := make([]string, 0, len(items))
	for _, s := range items {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// --- Deterministic Demo Local Health State ---

var (
	demoLocalHealthMu    sync.Mutex
	demoLocalHealthStore = map[*demoState]*localHealthDemoState{}
)

type localHealthDemoState struct {
	mu       sync.Mutex
	byCompID map[string]*api.LocalHealthOverviewResponse
	seq      int
}

func demoLocalHealthFor(d *demoState) *localHealthDemoState {
	demoLocalHealthMu.Lock()
	defer demoLocalHealthMu.Unlock()
	st, ok := demoLocalHealthStore[d]
	if !ok {
		st = &localHealthDemoState{byCompID: map[string]*api.LocalHealthOverviewResponse{}}
		demoLocalHealthStore[d] = st
	}
	return st
}

func withDemoLocalHealth(d *demoState, snap OpsComputeSnapshotDTO) OpsComputeSnapshotDTO {
	if snap.SelectedComputerID != "" {
		snap.LocalHealth = demoLocalHealthOverview(d, snap.SelectedComputerID)
	}
	return snap
}

func demoLocalHealthOverview(d *demoState, computerID string) *api.LocalHealthOverviewResponse {
	if d == nil || strings.TrimSpace(computerID) == "" {
		return nil
	}
	ov := demoLocalHealthFor(d).overview(computerID)
	return &ov
}

func (s *localHealthDemoState) ensureLocked(computerID string) *api.LocalHealthOverviewResponse {
	if ov, ok := s.byCompID[computerID]; ok {
		return ov
	}
	now := time.Now().UTC().UnixMilli()
	decodeAvg := 34.2
	ttftP50 := 680.0
	cacheHit := 64.0
	threshold := 85.0
	unitGB := "GiB"

	ov := &api.LocalHealthOverviewResponse{
		Supported:       true,
		ComputerID:      computerID,
		Online:          true,
		ViewerIsOwner:   true,
		Writable:        true,
		EngineKind:      api.LocalHealthEngineOmlxManaged,
		Status:          api.LocalHealthStatusAdvisory,
		HealthScore:     76,
		DaemonConfigGen: 3,
		SamplingProgress: api.LocalHealthSamplingProgress{
			ValidTurns:     48,
			MinSampleTurns: 20,
			ActiveHours:    96,
			MinActiveHours: 24,
			Ready:          true,
			WindowDays:     7,
		},
		CurrentMetrics: api.LocalHealthWindowMetrics{
			DecodeTokSAvg:    &decodeAvg,
			TtftMsP50:        &ttftP50,
			CacheHitRatePct:  &cacheHit,
			ErrorRatePct:     1.2,
			OomStepdownCount: 2,
			ValidTurns:       48,
		},
		LatestReport: &api.LocalHealthReport{
			ReportID:              "rep_demo_1",
			ComputerID:            computerID,
			HardwareFingerprint:   "apple_m4_max_64g",
			TriggerMode:           "periodic",
			Severity:              "advisory",
			HealthScore:           76,
			WindowStartMs:         now - 7*24*3600*1000,
			WindowEndMs:           now,
			SampleTurns:           48,
			Status:                "ready",
			PrimaryBottleneckCode: "kv_cache_bound",
			Findings: []api.LocalHealthFinding{
				{
					FindingID:          "find_demo_kv",
					RuleID:             api.LocalHealthRuleR04KvCacheThrash,
					DedupFingerprint:   "demo_kv_qwen3_14b",
					Severity:           "advisory",
					Confidence:         "high",
					ImpactCategory:     "memory",
					ModelID:            "qwen3-14b:Q4_K_M",
					Engine:             api.LocalHealthEngineOmlxManaged,
					EvidenceRuleIDs:    []string{api.LocalHealthRuleR04KvCacheThrash},
					BottleneckCode:     "kv_cache_bound",
					ActionKind:         "apply_tuning",
					Writable:           true,
					RequiresReload:     true,
					EstimatedReloadSec: 6,
					RiskLevel:          "low",
					ApplyPolicy:        "auto_eligible",
					AutoRollbackGuard: api.LocalHealthAutoRollbackGuard{
						WindowSec:            172800,
						MinTurns:             20,
						MaxErrorRateDeltaPct: 3.0,
						MaxDecodeTokSDropPct: 12.0,
						MaxTtftMsIncreasePct: 20.0,
						MaxNewOomStepdowns:   1,
					},
					EvidenceMetrics: []api.LocalHealthEvidenceMetric{
						{Key: "kv_cache_used_pct", Value: 92.4, Unit: "%", Threshold: &threshold},
						{Key: "oom_stepdown_count", Value: 2, Unit: "count"},
					},
					SparklinePoints:    []float64{68.0, 74.0, 81.5, 88.2, 92.4},
					SparklineThreshold: &threshold,
					ParamDiffs: []api.LocalHealthParamDiff{
						{
							KnobKey:     "kv_cache_quant",
							Layer:       "daemon",
							BeforeValue: "f16",
							AfterValue:  "q8_0",
							Unit:        &unitGB,
						},
					},
					BenefitCode:   "free_unified_memory",
					BenefitParams: map[string]api.LocalHealthParamValue{"gb": api.LocalHealthNumberParam(2.4)},
					CostCode:      "minor_long_ctx_precision",
					CostParams:    map[string]api.LocalHealthParamValue{},
				},
			},
			SecondaryFindings: []api.LocalHealthFinding{},
			Metrics: api.LocalHealthWindowMetrics{
				DecodeTokSAvg:    &decodeAvg,
				TtftMsP50:        &ttftP50,
				CacheHitRatePct:  &cacheHit,
				ErrorRatePct:     1.2,
				OomStepdownCount: 2,
				ValidTurns:       48,
			},
			CreatedAtMs: now - 3600*1000,
		},
		RecentReports: []api.LocalHealthReportSummary{
			{
				ReportID:              "rep_demo_1",
				TriggerMode:           "periodic",
				Severity:              "advisory",
				HealthScore:           76,
				SampleTurns:           48,
				Status:                "ready",
				PrimaryBottleneckCode: "kv_cache_bound",
				FindingCount:          1,
				CreatedAtMs:           now - 3600*1000,
			},
		},
		Snapshots: []api.LocalHealthTuningSnapshot{},
		Policy: api.LocalHealthPolicy{
			Mode:                  "recommend_only",
			PeriodicIntervalHours: 168,
			VerificationHours:     48,
			MinSampleTurns:        20,
			MaxAutoRiskLevel:      "low",
			AutoRollbackEnabled:   true,
			UpdatedAtMs:           now,
		},
	}
	ov.Normalize()
	s.byCompID[computerID] = ov
	return ov
}

func cloneLocalHealthOverview(in api.LocalHealthOverviewResponse) api.LocalHealthOverviewResponse {
	raw, err := json.Marshal(in)
	if err != nil {
		return in
	}
	var out api.LocalHealthOverviewResponse
	if json.Unmarshal(raw, &out) != nil {
		return in
	}
	out.Normalize()
	return out
}

func (s *localHealthDemoState) overview(computerID string) api.LocalHealthOverviewResponse {
	s.mu.Lock()
	defer s.mu.Unlock()
	return cloneLocalHealthOverview(*s.ensureLocked(computerID))
}

func (s *localHealthDemoState) run(computerID string, force bool) (api.LocalHealthReport, api.LocalHealthOverviewResponse) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ov := s.ensureLocked(computerID)
	s.seq++
	now := time.Now().UTC().UnixMilli()
	rep := *ov.LatestReport
	rep.ReportID = fmt.Sprintf("rep_demo_run_%d", s.seq)
	rep.TriggerMode = "manual"
	rep.LowSampleWarning = force && !ov.SamplingProgress.Ready
	rep.CreatedAtMs = now
	ov.LatestReport = &rep
	ov.Normalize()
	return rep, cloneLocalHealthOverview(*ov)
}

func (s *localHealthDemoState) apply(
	computerID, reportID string,
	findingIDs []string,
	idemKey string,
	expectedGen *int64,
) (api.ApplyLocalHealthTuningResponse, api.LocalHealthOverviewResponse, *OpsLocalHealthConflictDTO) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ov := s.ensureLocked(computerID)
	if expectedGen != nil && *expectedGen != ov.DaemonConfigGen {
		return api.ApplyLocalHealthTuningResponse{}, cloneLocalHealthOverview(*ov), &OpsLocalHealthConflictDTO{
			Code:        api.LocalHealthConflictConfigDrifted,
			Message:     "Configuration changed since checkup report was generated",
			DriftedKeys: []string{"kv_cache_quant"},
			Retryable:   false,
		}
	}
	s.seq++
	now := time.Now().UTC().UnixMilli()
	var diffs []api.LocalHealthParamDiff
	if ov.LatestReport != nil {
		for i := range ov.LatestReport.Findings {
			if slices.Contains(findingIDs, ov.LatestReport.Findings[i].FindingID) {
				ov.LatestReport.Findings[i].Applied = true
				diffs = append(diffs, ov.LatestReport.Findings[i].ParamDiffs...)
			}
		}
		ov.LatestReport.Status = "applied"
	}
	ov.DaemonConfigGen++
	ov.Status = api.LocalHealthStatusHealthy
	ov.HealthScore = 92
	snap := api.LocalHealthTuningSnapshot{
		SnapshotID:     fmt.Sprintf("snap_demo_%d", s.seq),
		IdempotencyKey: idemKey,
		ReportID:       reportID,
		FindingIDs:     slices.Clone(findingIDs),
		ComputerID:     computerID,
		ExecutionMode:  "user_confirmed",
		Status:         "applied",
		ParamDiffs:     diffs,
		AppliedAtMs:    &now,
		CanRollback:    true,
		CreatedAtMs:    now,
	}
	snap.Normalize()
	ver := &api.LocalHealthVerification{
		VerificationID:  fmt.Sprintf("ver_demo_%d", s.seq),
		SnapshotID:      snap.SnapshotID,
		ReportID:        reportID,
		ComputerID:      computerID,
		BaselineStartMs: now - 7*24*3600*1000,
		BaselineEndMs:   now,
		EvalStartMs:     now,
		EvalTargetEndMs: now + 48*3600*1000,
		MinPostTurns:    20,
		PostValidTurns:  0,
		BaselineMetrics: ov.CurrentMetrics,
		PostMetrics:     ov.CurrentMetrics,
		Deltas:          []api.LocalHealthMetricDelta{},
		Verdict:         "collecting",
		UpdatedAtMs:     now,
	}
	ov.Snapshots = append([]api.LocalHealthTuningSnapshot{snap}, ov.Snapshots...)
	ov.ActiveVerification = ver
	ov.Normalize()
	res := api.ApplyLocalHealthTuningResponse{
		Snapshot:             snap,
		Verification:         ver,
		PendingAgentSwitches: []string{},
		ReloadRequired:       true,
		EstimatedReloadSec:   6,
	}
	return res, cloneLocalHealthOverview(*ov), nil
}

func (s *localHealthDemoState) rollback(
	computerID, snapshotID string,
	force, skipDrifted bool,
) (api.RollbackLocalHealthTuningResponse, api.LocalHealthOverviewResponse, *OpsLocalHealthConflictDTO) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ov := s.ensureLocked(computerID)
	now := time.Now().UTC().UnixMilli()
	for i := range ov.Snapshots {
		if ov.Snapshots[i].SnapshotID != snapshotID {
			continue
		}
		ov.Snapshots[i].Status = "rolled_back"
		ov.Snapshots[i].CanRollback = false
		ov.Snapshots[i].RolledBackAtMs = &now
		ov.DaemonConfigGen++
		ov.Status = api.LocalHealthStatusAdvisory
		if ov.ActiveVerification != nil && ov.ActiveVerification.SnapshotID == snapshotID {
			ov.ActiveVerification.Verdict = "rolled_back"
			ov.ActiveVerification.RollbackRecommended = false
		}
		restored := make([]string, 0, len(ov.Snapshots[i].ParamDiffs))
		for _, d := range ov.Snapshots[i].ParamDiffs {
			restored = append(restored, d.KnobKey)
		}
		res := api.RollbackLocalHealthTuningResponse{
			Snapshot:     ov.Snapshots[i],
			RestoredKeys: restored,
			SkippedKeys:  []string{},
		}
		res.Normalize()
		ov.Normalize()
		return res, cloneLocalHealthOverview(*ov), nil
	}
	_ = force
	_ = skipDrifted
	return api.RollbackLocalHealthTuningResponse{RestoredKeys: []string{}, SkippedKeys: []string{}}, cloneLocalHealthOverview(*ov), nil
}

func (s *localHealthDemoState) dismiss(
	computerID, reportID, action string,
	findingID *string,
	snoozeDays *int,
) (api.DismissLocalHealthFindingResponse, api.LocalHealthOverviewResponse) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ov := s.ensureLocked(computerID)
	now := time.Now().UTC().UnixMilli()
	var mutedUntil *int64
	reportStatus := "viewed"
	if ov.LatestReport != nil && ov.LatestReport.ReportID == reportID {
		switch action {
		case api.LocalHealthDismissSnooze:
			days := 7
			if snoozeDays != nil && *snoozeDays > 0 {
				days = *snoozeDays
			}
			until := now + int64(days)*24*3600*1000
			mutedUntil = &until
			ov.LatestReport.SnoozedUntilMs = mutedUntil
			ov.LatestReport.Status = "snoozed"
			reportStatus = "snoozed"
		case api.LocalHealthDismissDismiss:
			if findingID != nil && strings.TrimSpace(*findingID) != "" {
				for i := range ov.LatestReport.Findings {
					if ov.LatestReport.Findings[i].FindingID == *findingID {
						ov.LatestReport.Findings[i].Dismissed = true
					}
				}
			}
			ov.LatestReport.DismissedAtMs = &now
			ov.LatestReport.Status = "dismissed"
			reportStatus = "dismissed"
		default:
			ov.LatestReport.Status = "viewed"
		}
	}
	ov.Normalize()
	return api.DismissLocalHealthFindingResponse{
		OK:           true,
		ReportStatus: reportStatus,
		MutedUntilMs: mutedUntil,
	}, cloneLocalHealthOverview(*ov)
}

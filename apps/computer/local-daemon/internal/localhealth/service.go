package localhealth

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
)

const slowEvaluatorInterval = 15 * time.Minute

// ContextProvider supplies current host, engine, and catalog state to Service
// from in-memory Daemon components (zero subprocess spawns, zero network calls).
type ContextProvider interface {
	SnapshotContext() ServiceRuntimeContext
}

// ServiceRuntimeContext carries in-memory model/host state for checkup evaluation.
type ServiceRuntimeContext struct {
	ComputerID          string
	ComputerName        string
	HardwareFingerprint string
	EngineKind          string
	ActiveModel         ModelContext
	CatalogModels       []ModelContext
	Host                HostContext
}

// ServiceOptions configures a localhealth Service.
type ServiceOptions struct {
	DBPath          string
	ComputerID      string
	ComputerName    string
	ContextProvider ContextProvider
	KnobApplier     KnobApplier
	Now             func() time.Time
	DisableTicker   bool
}

// Service is the unified facade for local model health persistence, recording,
// low-frequency periodic/edge evaluation, Saga execution, and 48h verification.
type Service struct {
	store    *Store
	recorder *Recorder
	executor *Executor
	provider ContextProvider
	applier  KnobApplier
	now      func() time.Time

	computerID   string
	computerName string

	evalMu       sync.Mutex
	mu           sync.Mutex
	closed       bool
	stopCh       chan struct{}
	doneCh       chan struct{}
	criticalCh   chan struct{}
	lastTeamHub  *TeamHubContext
	tickerActive bool
}

// NewService opens local-health.sqlite, recovers any unfinished crash snapshots,
// starts the non-blocking Recorder, and launches the 15-minute SQLite-only evaluator.
func NewService(opts ServiceOptions) (*Service, error) {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	store, err := OpenStore(opts.DBPath, nowFn)
	if err != nil {
		return nil, err
	}
	svc := &Service{
		store:        store,
		provider:     opts.ContextProvider,
		applier:      opts.KnobApplier,
		now:          nowFn,
		computerID:   strings.TrimSpace(opts.ComputerID),
		computerName: strings.TrimSpace(opts.ComputerName),
		stopCh:       make(chan struct{}),
		doneCh:       make(chan struct{}),
		criticalCh:   make(chan struct{}, 1),
	}
	svc.executor = NewExecutor(store, opts.KnobApplier, nowFn)
	svc.recorder = NewRecorder(store, nowFn, func(_ string) {
		select {
		case svc.criticalCh <- struct{}{}:
		default:
		}
	})

	if recovered, recErr := svc.executor.RecoverUnfinishedOnStartup(context.Background()); recErr != nil {
		slog.Warn("localhealth.startup_recovery_failed", "error", recErr)
	} else if recovered > 0 {
		slog.Info("localhealth.startup_recovery_completed", "recovered_snapshots", recovered)
	}

	if !opts.DisableTicker {
		svc.tickerActive = true
		go svc.runBackgroundLoop()
	} else {
		close(svc.doneCh)
	}
	return svc, nil
}

// Close stops background evaluation, flushes pending writes, and closes SQLite.
func (s *Service) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	close(s.stopCh)
	s.mu.Unlock()
	<-s.doneCh
	s.recorder.Close()
	return s.store.Close()
}

// Recorder exposes the non-blocking telemetry and incident recorder.
func (s *Service) Recorder() *Recorder {
	if s == nil {
		return nil
	}
	return s.recorder
}

// Store exposes the underlying SQLite store (for diagnostics and tests).
func (s *Service) Store() *Store {
	if s == nil {
		return nil
	}
	return s.store
}

// Executor exposes the Two-Phase Saga executor.
func (s *Service) Executor() *Executor {
	if s == nil {
		return nil
	}
	return s.executor
}

// RestorePersistedOverrides replays saved tuning_overrides onto KnobApplier at startup.
func (s *Service) RestorePersistedOverrides(ctx context.Context) {
	if s == nil || s.applier == nil || s.store == nil {
		return
	}
	overrides, err := s.store.ListOverrides()
	if err != nil {
		return
	}
	for key, rec := range overrides {
		var val string
		if json.Unmarshal([]byte(rec.ValueJSON), &val) != nil {
			val = rec.ValueJSON
		}
		_ = s.applier.RestoreKnob(ctx, key, extractTargetIDFromKnob(key), val)
	}
}

func (s *Service) runBackgroundLoop() {
	defer close(s.doneCh)
	ticker := time.NewTicker(slowEvaluatorInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			s.EvaluateBackgroundTick(context.Background(), TriggerPeriodic)
		case <-s.criticalCh:
			s.recorder.Flush()
			s.EvaluateBackgroundTick(context.Background(), TriggerCriticalEvent)
		}
	}
}

// EvaluateBackgroundTick advances active 48h verifications and runs a
// SQLite-only deterministic checkup pass (zero subprocesses, zero network).
func (s *Service) EvaluateBackgroundTick(ctx context.Context, triggerMode string) {
	if s == nil || s.store == nil {
		return
	}
	s.evalMu.Lock()
	defer s.evalMu.Unlock()

	policy, _, err := s.store.GetPolicyAndGen()
	if err != nil || policy.Mode == PolicyModeDisabled {
		return
	}
	s.advanceVerificationsLocked(ctx)

	s.mu.Lock()
	thCtx := s.lastTeamHub
	s.mu.Unlock()
	_, _ = s.evaluateAndPersistLocked(triggerMode, false, thCtx)
}

func (s *Service) advanceVerificationsLocked(ctx context.Context) {
	collecting, err := s.store.ListCollectingVerifications(s.computerID)
	if err != nil {
		return
	}
	now := s.now()
	_, currentGen, _ := s.store.GetPolicyAndGen()
	s.mu.Lock()
	thCtx := s.lastTeamHub
	s.mu.Unlock()
	for _, vRec := range collecting {
		externalDrifted := false
		if snapRec, found, sErr := s.store.GetSnapshot(vRec.Verification.SnapshotID); sErr == nil && found {
			if snapRec.DaemonConfigGenAfter != nil && currentGen > *snapRec.DaemonConfigGenAfter {
				externalDrifted = true
			} else if thCtx != nil && hasTeamHubConfigDrifted(snapRec, thCtx) {
				externalDrifted = true
			}
		}
		_, _ = EvaluateVerification(ctx, s.store, s.executor, s.applier, vRec, now, externalDrifted)
	}
}

func hasTeamHubConfigDrifted(snap SnapshotRecord, th *TeamHubContext) bool {
	if th == nil {
		return false
	}
	routesByKind := make(map[string]TeamHubSystemRoute, len(th.SystemRoutes))
	for _, r := range th.SystemRoutes {
		routesByKind[r.WorkloadKind] = r
	}
	agentsByID := make(map[string]TeamHubAgentConfig, len(th.Agents))
	for _, a := range th.Agents {
		agentsByID[a.AgentID] = a
	}
	for _, st := range snap.DiffSteps {
		if st.Layer != LayerTeamHub {
			continue
		}
		switch {
		case strings.HasPrefix(st.KnobKey, KnobTeamHubSystemRoutePrefix):
			kind := st.TargetID
			if kind == "" {
				kind = strings.TrimPrefix(st.KnobKey, KnobTeamHubSystemRoutePrefix)
			}
			if cur, ok := routesByKind[kind]; ok && st.AfterValue != "" && !equivalentKnobValue(formatRouteSummary(cur), st.AfterValue) {
				return true
			}
		case strings.HasPrefix(st.KnobKey, KnobTeamHubAgentEffortPrefix):
			aid := st.TargetID
			if aid == "" {
				aid = strings.TrimPrefix(st.KnobKey, KnobTeamHubAgentEffortPrefix)
			}
			if cur, ok := agentsByID[aid]; ok && st.AfterValue != "" && !equivalentKnobValue(cur.RuntimeReasoningEffort, st.AfterValue) {
				return true
			}
		case strings.HasPrefix(st.KnobKey, KnobTeamHubAgentModelPrefix):
			aid := st.TargetID
			if aid == "" {
				aid = strings.TrimPrefix(st.KnobKey, KnobTeamHubAgentModelPrefix)
			}
			if cur, ok := agentsByID[aid]; ok && st.AfterValue != "" && !equivalentKnobValue(cur.RuntimeModel, st.AfterValue) {
				return true
			}
		}
	}
	return false
}

// Summary handles local_health_summary control action.
func (s *Service) Summary(ctx context.Context, computerID string) (ComputerSummary, error) {
	s.recorder.Flush()
	s.evalMu.Lock()
	s.advanceVerificationsLocked(ctx)
	s.evalMu.Unlock()

	rt := s.runtimeContext(computerID)
	policy, _, err := s.store.GetPolicyAndGen()
	if err != nil {
		return ComputerSummary{}, err
	}
	now := s.now()
	agg7d, err := s.store.ComputeWindowAggregate(now.Add(-7*24*time.Hour).UnixMilli(), now.UnixMilli(), rt.ActiveModel.ModelID)
	if err != nil {
		return ComputerSummary{}, err
	}
	latestRep, hasRep, _ := s.store.LatestReport(rt.ComputerID)
	latestVer, hasVer, _ := s.store.LatestVerification(rt.ComputerID)
	hasAppliedSnap, _ := s.store.HasAppliedSnapshot(rt.ComputerID)

	status, score, activeCount := deriveStatusAndScore(rt.EngineKind, agg7d, policy, hasRep, latestRep.Report, hasVer, latestVer.Verification, hasAppliedSnap, now.UnixMilli())
	sum := ComputerSummary{
		ComputerID:             rt.ComputerID,
		ComputerName:           rt.ComputerName,
		Online:                 true,
		Supported:              true,
		ViewerIsOwner:          true,
		Writable:               !isExternalReadOnlyEngine(rt.EngineKind) && rt.EngineKind != EngineKindNone,
		EngineKind:             rt.EngineKind,
		Status:                 status,
		HealthScore:            score,
		SampleTurns:            int(agg7d.Metrics.ValidTurns),
		MinSampleTurns:         max(policy.MinSampleTurns, 1),
		ActionableFindingCount: activeCount,
		RollbackRecommended:    hasVer && latestVer.Verification.RollbackRecommended,
		UpdatedAtMs:            now.UnixMilli(),
	}
	if hasRep {
		sum.ActiveReportID = ptrString(latestRep.Report.ReportID)
		sum.SnoozedUntilMs = latestRep.Report.SnoozedUntilMs
		if len(latestRep.Report.Findings) > 0 {
			top := latestRep.Report.Findings[0]
			sum.ActiveReportFingerprint = ptrString(top.DedupFingerprint)
			sum.TopRuleID = ptrString(top.RuleID)
			sum.TopBottleneckCode = ptrString(top.BottleneckCode)
		}
	}
	if hasVer {
		sum.VerificationVerdict = ptrString(latestVer.Verification.Verdict)
	}
	return sum, nil
}

// Overview handles local_health_overview control action.
func (s *Service) Overview(ctx context.Context, computerID string, viewerIsOwner bool, thCtx *TeamHubContext) (OverviewResponse, error) {
	s.recorder.Flush()
	if thCtx != nil {
		s.mu.Lock()
		s.lastTeamHub = thCtx
		s.mu.Unlock()
	}

	s.evalMu.Lock()
	s.advanceVerificationsLocked(ctx)
	s.evalMu.Unlock()

	rt := s.runtimeContext(computerID)
	policy, gen, err := s.store.GetPolicyAndGen()
	if err != nil {
		return OverviewResponse{}, err
	}
	now := s.now()
	agg7d, err := s.store.ComputeWindowAggregate(now.Add(-7*24*time.Hour).UnixMilli(), now.UnixMilli(), rt.ActiveModel.ModelID)
	if err != nil {
		return OverviewResponse{}, err
	}
	latestStored, hasRep, _ := s.store.LatestReport(rt.ComputerID)
	recent, err := s.store.ListRecentReports(rt.ComputerID, 16)
	if err != nil {
		return OverviewResponse{}, err
	}
	latestVer, hasVer, _ := s.store.LatestVerification(rt.ComputerID)
	snapRecs, err := s.store.ListSnapshots(rt.ComputerID, 16)
	if err != nil {
		return OverviewResponse{}, err
	}
	snaps := make([]TuningSnapshot, 0, len(snapRecs))
	for _, sr := range snapRecs {
		snaps = append(snaps, sr.Snapshot)
	}

	var latestPtr *Report
	if hasRep {
		r := latestStored.Report
		latestPtr = &r
	}
	var verPtr *Verification
	if hasVer {
		v := latestVer.Verification
		verPtr = &v
	}

	minTurns := max(policy.MinSampleTurns, 1)
	valid7d := int(agg7d.Metrics.ValidTurns)
	progress := SamplingProgress{
		ValidTurns:     valid7d,
		MinSampleTurns: minTurns,
		ActiveHours:    round1(agg7d.ActiveHours),
		MinActiveHours: 24.0,
		Ready:          valid7d >= minTurns && (agg7d.ActiveHours >= 24.0 || valid7d >= 40),
		WindowDays:     7,
	}
	hasAppliedSnap, _ := s.store.HasAppliedSnapshot(rt.ComputerID)
	status, score, _ := deriveStatusAndScore(rt.EngineKind, agg7d, policy, hasRep, latestStored.Report, hasVer, latestVer.Verification, hasAppliedSnap, now.UnixMilli())
	writable := viewerIsOwner && !isExternalReadOnlyEngine(rt.EngineKind) && rt.EngineKind != EngineKindNone

	// Defense-in-depth: strip sensitive report/snapshot/verification details for non-owners at the Daemon boundary.
	if !viewerIsOwner {
		latestPtr = nil
		recent = []ReportSummary{}
		verPtr = nil
		snaps = []TuningSnapshot{}
	}

	return normalizeOverview(OverviewResponse{
		Supported:          true,
		ComputerID:         rt.ComputerID,
		Online:             true,
		ViewerIsOwner:      viewerIsOwner,
		Writable:           writable,
		EngineKind:         rt.EngineKind,
		Status:             status,
		HealthScore:        score,
		DaemonConfigGen:    gen,
		SamplingProgress:   progress,
		CurrentMetrics:     agg7d.Metrics,
		LatestReport:       latestPtr,
		RecentReports:      recent,
		ActiveVerification: verPtr,
		Snapshots:          snaps,
		Policy:             policy,
	}), nil
}

// RunCheckup handles local_health_run_checkup control action.
func (s *Service) RunCheckup(ctx context.Context, computerID string, force bool, thCtx *TeamHubContext) (RunCheckupResponse, error) {
	s.recorder.Flush()
	if thCtx != nil {
		s.mu.Lock()
		s.lastTeamHub = thCtx
		s.mu.Unlock()
	}
	s.evalMu.Lock()
	s.advanceVerificationsLocked(ctx)
	rep, err := s.evaluateAndPersistLocked(TriggerManual, force, thCtx)
	s.evalMu.Unlock()
	if err != nil {
		return RunCheckupResponse{}, err
	}
	overview, err := s.Overview(ctx, computerID, true, thCtx)
	if err != nil {
		return RunCheckupResponse{}, err
	}
	return RunCheckupResponse{
		Report:   normalizeReport(rep),
		Overview: overview,
	}, nil
}

// Dismiss handles local_health_dismiss control action (snooze, dismiss, mark_viewed).
func (s *Service) Dismiss(req DismissRequest) (DismissResponse, error) {
	if strings.TrimSpace(req.ReportID) == "" {
		return DismissResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "report_id is required"}
	}
	s.evalMu.Lock()
	defer s.evalMu.Unlock()

	stored, found, err := s.store.GetReport(req.ReportID)
	if err != nil {
		return DismissResponse{}, err
	}
	if !found {
		return DismissResponse{}, &ControlError{Code: "LOCAL_HEALTH_NOT_FOUND", Message: "checkup report not found"}
	}

	nowMs := s.now().UnixMilli()
	var mutedUntil *int64

	switch req.Action {
	case DismissActionMarkViewed:
		if stored.Report.Status == ReportStatusReady {
			stored.Report.Status = ReportStatusViewed
		}
	case DismissActionSnooze:
		days := req.SnoozeDays
		if days <= 0 {
			days = 7
		}
		if days > 90 {
			days = 90
		}
		until := nowMs + int64(days)*24*3600*1000
		mutedUntil = &until
		stored.Report.Status = ReportStatusSnoozed
		stored.Report.SnoozedUntilMs = &until
		for _, f := range matchingFindingsForDismiss(stored.Report, req) {
			st, _, _ := s.store.GetDedupState(f.DedupFingerprint)
			st.DedupFingerprint = f.DedupFingerprint
			st.RuleID = f.RuleID
			st.ModelID = f.ModelID
			st.LastSeverity = f.Severity
			st.SnoozedUntilMs = until
			_ = s.store.UpsertDedupState(st)
		}
	case DismissActionDismiss:
		until := nowMs + int64(dismissCooldownDays)*24*3600*1000
		mutedUntil = &until
		overrides, _ := s.store.ListOverrides()
		rt := s.runtimeContext(req.ComputerID)
		s.mu.Lock()
		thCtx := s.lastTeamHub
		s.mu.Unlock()
		cfgHash := ComputeConfigHash(rt.ActiveModel.ModelID, overrides, thCtx)

		matched := matchingFindingsForDismiss(stored.Report, req)
		matchedIDs := make(map[string]bool, len(matched))
		for _, f := range matched {
			matchedIDs[f.FindingID] = true
			st, _, _ := s.store.GetDedupState(f.DedupFingerprint)
			st.DedupFingerprint = f.DedupFingerprint
			st.RuleID = f.RuleID
			st.ModelID = f.ModelID
			st.LastSeverity = f.Severity
			st.DismissedAtMs = nowMs
			st.DismissedConfigHash = cfgHash
			if pm, ok := stored.PrimaryMetrics[f.DedupFingerprint]; ok {
				st.DismissedMetricVal = pm
			} else if len(f.EvidenceMetrics) > 0 {
				st.DismissedMetricVal = f.EvidenceMetrics[0].Value
			}
			_ = s.store.UpsertDedupState(st)
		}
		allDismissed := true
		for i := range stored.Report.Findings {
			if matchedIDs[stored.Report.Findings[i].FindingID] {
				stored.Report.Findings[i].Dismissed = true
			}
			if !stored.Report.Findings[i].Dismissed {
				allDismissed = false
			}
		}
		if allDismissed {
			stored.Report.Status = ReportStatusDismissed
			stored.Report.DismissedAtMs = &nowMs
		}
	default:
		return DismissResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "action must be snooze, dismiss, or mark_viewed"}
	}

	if err := s.store.SaveReport(stored); err != nil {
		return DismissResponse{}, err
	}
	return DismissResponse{
		OK:           true,
		ReportStatus: stored.Report.Status,
		MutedUntilMs: mutedUntil,
	}, nil
}

// UpdatePolicy handles local_health_policy_update control action.
func (s *Service) UpdatePolicy(patch PolicyPatch) (PolicyUpdateResponse, error) {
	p, err := s.store.UpdatePolicy(patch)
	if err != nil {
		return PolicyUpdateResponse{}, err
	}
	return PolicyUpdateResponse{Policy: p}, nil
}

func (s *Service) evaluateAndPersistLocked(triggerMode string, force bool, thCtx *TeamHubContext) (Report, error) {
	rt := s.runtimeContext("")
	policy, _, err := s.store.GetPolicyAndGen()
	if err != nil {
		return Report{}, err
	}
	now := s.now()
	nowMs := now.UnixMilli()
	modelID := rt.ActiveModel.ModelID

	w2h, _ := s.store.ComputeWindowAggregate(now.Add(-2*time.Hour).UnixMilli(), nowMs, modelID)
	w6h, _ := s.store.ComputeWindowAggregate(now.Add(-6*time.Hour).UnixMilli(), nowMs, modelID)
	w24h, _ := s.store.ComputeWindowAggregate(now.Add(-24*time.Hour).UnixMilli(), nowMs, modelID)
	w7d, _ := s.store.ComputeWindowAggregate(now.Add(-7*24*time.Hour).UnixMilli(), nowMs, modelID)
	w14d, _ := s.store.ComputeWindowAggregate(now.Add(-14*24*time.Hour).UnixMilli(), nowMs, modelID)

	collecting, _ := s.store.ListCollectingVerifications(rt.ComputerID)
	evalRes := EvaluateCheckup(EvalInput{
		ComputerID:                   rt.ComputerID,
		HardwareFingerprint:          rt.HardwareFingerprint,
		Now:                          now,
		TriggerMode:                  triggerMode,
		Force:                        force,
		Policy:                       policy,
		ActiveVerificationCollecting: len(collecting) > 0,
		EngineKind:                   rt.EngineKind,
		ActiveModel:                  rt.ActiveModel,
		CatalogModels:                rt.CatalogModels,
		Host:                         rt.Host,
		Window2h:                     w2h,
		Window6h:                     w6h,
		Window24h:                    w24h,
		Window7d:                     w7d,
		Window14d:                    w14d,
		TeamHub:                      thCtx,
	})

	dedupStates, _ := s.store.ListDedupStates()
	overrides, _ := s.store.ListOverrides()
	cfgHash := ComputeConfigHash(modelID, overrides, thCtx)
	latestStored, hasLatest, _ := s.store.LatestReport(rt.ComputerID)
	var latestPtr *Report
	if hasLatest {
		r := latestStored.Report
		latestPtr = &r
	}

	decision := EvaluateNotificationState(nowMs, policy, evalRes.Report, evalRes.PrimaryMetrics, dedupStates, latestPtr, cfgHash, force)
	evalRes.Report.Findings = decision.FilteredFindings
	if len(evalRes.Report.Findings) == 0 {
		evalRes.Report.Severity = ReportSeverityHealthy
		evalRes.Report.PrimaryBottleneck = "healthy"
	}

	if decision.RefreshExistingID != "" && hasLatest {
		latestStored.Report.Metrics = evalRes.Report.Metrics
		latestStored.Report.Findings = evalRes.Report.Findings
		latestStored.Report.SecondaryFindings = evalRes.Report.SecondaryFindings
		latestStored.Report.SampleTurns = evalRes.Report.SampleTurns
		latestStored.Report.HealthScore = evalRes.Report.HealthScore
		latestStored.Report.Severity = evalRes.Report.Severity
		latestStored.Report.PrimaryBottleneck = evalRes.Report.PrimaryBottleneck
		latestStored.FindingPlans = evalRes.FindingPlans
		latestStored.ReloadMeta = evalRes.ReloadMeta
		latestStored.PrimaryMetrics = evalRes.PrimaryMetrics
		if err := s.store.SaveReport(latestStored); err != nil {
			return Report{}, err
		}
		return latestStored.Report, nil
	}

	if decision.ShouldEmitNewReport {
		if decision.ShouldNotify {
			evalRes.Report.NotifiedAtMs = &nowMs
			_ = RecordNotifiedFindings(s.store, nowMs, policy, evalRes.Report.Findings)
		}
		if hasLatest && latestStored.Report.Status == ReportStatusReady {
			latestStored.Report.Status = ReportStatusSuperseded
			_ = s.store.SaveReport(latestStored)
		}
		if err := s.store.SaveReport(StoredReport{
			Report:         evalRes.Report,
			FindingPlans:   evalRes.FindingPlans,
			ReloadMeta:     evalRes.ReloadMeta,
			PrimaryMetrics: evalRes.PrimaryMetrics,
		}); err != nil {
			return Report{}, err
		}
		return evalRes.Report, nil
	}
	if hasLatest {
		return latestStored.Report, nil
	}
	if triggerMode == TriggerManual {
		if err := s.store.SaveReport(StoredReport{
			Report:         evalRes.Report,
			FindingPlans:   evalRes.FindingPlans,
			ReloadMeta:     evalRes.ReloadMeta,
			PrimaryMetrics: evalRes.PrimaryMetrics,
		}); err != nil {
			return Report{}, err
		}
	}
	return evalRes.Report, nil
}

func (s *Service) runtimeContext(overrideComputerID string) ServiceRuntimeContext {
	var rt ServiceRuntimeContext
	if s.provider != nil {
		rt = s.provider.SnapshotContext()
	}
	if rt.ComputerID == "" {
		rt.ComputerID = nonEmpty(overrideComputerID, s.computerID)
	}
	if rt.ComputerName == "" {
		rt.ComputerName = nonEmpty(s.computerName, rt.ComputerID)
	}
	if rt.EngineKind == "" {
		rt.EngineKind = EngineKindNone
	}
	if rt.HardwareFingerprint == "" {
		rt.HardwareFingerprint = "hw_" + rt.ComputerID
	}
	return rt
}

func deriveStatusAndScore(
	engineKind string,
	agg WindowAggregate,
	policy Policy,
	hasRep bool,
	rep Report,
	hasVer bool,
	ver Verification,
	hasAppliedSnap bool,
	nowMs int64,
) (status string, score int, actionable int) {
	if engineKind == EngineKindNone && !hasAppliedSnap {
		return StatusHiddenCloudOnly, 100, 0
	}
	if hasVer && ver.Verdict == VerdictRegressed {
		return StatusRegressed, max(40, rep.HealthScore), countActionableFindings(rep)
	}
	snoozedActive := rep.Status == ReportStatusSnoozed && (rep.SnoozedUntilMs == nil || *rep.SnoozedUntilMs > nowMs)
	if hasRep &&
		rep.Status != ReportStatusDismissed &&
		rep.Status != ReportStatusSuperseded &&
		rep.Status != ReportStatusApplied &&
		!snoozedActive {
		active := countActionableFindings(rep)
		switch rep.Severity {
		case ReportSeverityCritical:
			if active > 0 {
				return StatusCritical, rep.HealthScore, active
			}
		case ReportSeverityAdvisory:
			if active > 0 {
				return StatusAdvisory, rep.HealthScore, active
			}
		}
	}
	minTurns := max(policy.MinSampleTurns, 1)
	if agg.Metrics.ValidTurns < int64(minTurns) {
		return StatusCollecting, 100, 0
	}
	if hasRep {
		return StatusHealthy, rep.HealthScore, 0
	}
	return StatusHealthy, 100, 0
}

func countActionableFindings(rep Report) int {
	n := 0
	for _, f := range rep.Findings {
		if !f.Applied && !f.Dismissed {
			n++
		}
	}
	return n
}

func matchingFindingsForDismiss(rep Report, req DismissRequest) []Finding {
	all := append(append([]Finding(nil), rep.Findings...), rep.SecondaryFindings...)
	if req.FindingID == "" && req.RuleID == "" && req.DedupFingerprint == "" {
		return all
	}
	var matched []Finding
	for _, f := range all {
		if (req.FindingID != "" && f.FindingID == req.FindingID) ||
			(req.RuleID != "" && f.RuleID == req.RuleID) ||
			(req.DedupFingerprint != "" && f.DedupFingerprint == req.DedupFingerprint) {
			matched = append(matched, f)
		}
	}
	if len(matched) == 0 && req.FindingID == "" {
		return all
	}
	return slices.Clip(matched)
}

func extractTargetIDFromKnob(knobKey string) string {
	for _, pref := range []string{KnobMaxConcurrencyPrefix, KnobPiCompactionPrefix, KnobOMLXA8PrefillPrefix, KnobOMLXKVCacheCompressionPrefix} {
		if after, ok := strings.CutPrefix(knobKey, pref); ok {
			return after
		}
	}
	return ""
}

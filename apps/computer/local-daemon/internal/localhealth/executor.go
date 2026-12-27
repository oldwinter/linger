package localhealth

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const defaultSagaLeaseTTL = 90 * time.Second

// KnobApplier executes real Daemon-layer knob reads, hot-reloads, and rollbacks.
type KnobApplier interface {
	ReadKnob(knobKey string) (string, bool)
	ApplyKnob(ctx context.Context, step MutationStep) error
	RestoreKnob(ctx context.Context, knobKey, targetID, beforeValue string) error
}

type snapshotStateEnvelope struct {
	Daemon  map[string]string `json:"daemon"`
	TeamHub json.RawMessage   `json:"teamhub,omitempty"`
}

// Executor coordinates Daemon-side Two-Phase Saga apply, compensation,
// drift-guarded rollback, and startup crash recovery.
type Executor struct {
	mu      sync.Mutex
	applyMu sync.Mutex
	store   *Store
	applier KnobApplier
	now     func() time.Time
}

// NewExecutor builds a Saga Executor backed by store and applier.
func NewExecutor(store *Store, applier KnobApplier, now func() time.Time) *Executor {
	if now == nil {
		now = time.Now
	}
	return &Executor{
		store:   store,
		applier: applier,
		now:     now,
	}
}

// PrepareApply implements Saga Phase 1: idempotency check, concurrency fence,
// optimistic lock + live drift verification, and pending_apply snapshot creation.
func (e *Executor) PrepareApply(req PrepareApplyRequest) (PrepareApplyResponse, error) {
	if strings.TrimSpace(req.IdempotencyKey) == "" {
		return PrepareApplyResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "idempotency_key is required"}
	}
	if strings.TrimSpace(req.ReportID) == "" || len(req.FindingIDs) == 0 {
		return PrepareApplyResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "report_id and finding_ids are required"}
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	// 0. Reap any expired in-flight Saga leases on this Computer before checking locks.
	e.reapExpiredInFlightLocked(context.Background(), req.ComputerID)

	// 1. Idempotency check (double-click protection & terminal key collision guard).
	if existing, ok, err := e.store.GetSnapshotByIdempotencyKey(req.IdempotencyKey); err != nil {
		return PrepareApplyResponse{}, err
	} else if ok {
		switch existing.Snapshot.Status {
		case SnapshotStatusApplied:
			var verPtr *Verification
			if vRec, vOK, vErr := e.store.GetVerificationBySnapshot(existing.Snapshot.SnapshotID); vErr == nil && vOK {
				v := vRec.Verification
				verPtr = &v
			}
			return PrepareApplyResponse{
				AlreadyApplied: true,
				Snapshot:       existing.Snapshot,
				Verification:   verPtr,
				DaemonSteps:    []MutationStep{},
				TeamHubSteps:   []MutationStep{},
			}, nil
		case SnapshotStatusPendingApply, SnapshotStatusApplying, SnapshotStatusRollingBack:
			return PrepareApplyResponse{}, &ConflictError{
				ConflictCode: ConflictApplyInProgress,
				DriftedKeys:  []string{},
				Message:      "a tuning application for this idempotency key is already in progress",
			}
		default:
			return PrepareApplyResponse{}, &ConflictError{
				ConflictCode: ConflictConfigDrifted,
				DriftedKeys:  []string{},
				Message:      fmt.Sprintf("idempotency_key %q was already used by terminal snapshot %s (status=%s); generate a new idempotency_key to retry", req.IdempotencyKey, existing.Snapshot.SnapshotID, existing.Snapshot.Status),
			}
		}
	}

	// 2. Concurrent apply/rollback fence for this Computer.
	inFlight, err := e.store.HasInFlightSnapshot(req.ComputerID, SnapshotStatusPendingApply, SnapshotStatusApplying, SnapshotStatusRollingBack)
	if err != nil {
		return PrepareApplyResponse{}, err
	}
	if inFlight {
		return PrepareApplyResponse{}, &ConflictError{
			ConflictCode: ConflictApplyInProgress,
			DriftedKeys:  []string{},
			Message:      "another tuning operation is currently in progress on this computer",
		}
	}

	// 3. Load target report and planned steps.
	storedRep, ok, err := e.store.GetReport(req.ReportID)
	if err != nil {
		return PrepareApplyResponse{}, err
	}
	if !ok {
		return PrepareApplyResponse{}, &ControlError{Code: "LOCAL_HEALTH_NOT_FOUND", Message: "checkup report not found"}
	}

	findingByID := make(map[string]Finding, len(storedRep.Report.Findings)+len(storedRep.Report.SecondaryFindings))
	for _, f := range storedRep.Report.Findings {
		findingByID[f.FindingID] = f
	}
	for _, f := range storedRep.Report.SecondaryFindings {
		findingByID[f.FindingID] = f
	}

	var allSteps, daemonSteps, teamhubSteps []MutationStep
	var reloadRequired bool
	var estReloadSec int
	guard := defaultAutoRollbackGuard(172800, 15)
	guardSet := false
	seenKnob := make(map[string]bool)

	for _, fid := range req.FindingIDs {
		f, exists := findingByID[fid]
		if !exists {
			return PrepareApplyResponse{}, &ControlError{Code: "LOCAL_HEALTH_NOT_FOUND", Message: fmt.Sprintf("finding %q not found in report", fid)}
		}
		if f.ActionKind == ActionKindManualGuide || !f.Writable {
			return PrepareApplyResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: fmt.Sprintf("finding %q is manual_guide and cannot be auto-applied", fid)}
		}
		if f.RequiresReload {
			reloadRequired = true
			if f.EstimatedReloadSec > estReloadSec {
				estReloadSec = f.EstimatedReloadSec
			}
		}
		if !guardSet || f.AutoRollbackGuard.WindowSec < guard.WindowSec {
			guard = f.AutoRollbackGuard
			guardSet = true
		}
		for _, st := range storedRep.FindingPlans[fid] {
			if seenKnob[st.KnobKey] {
				continue
			}
			seenKnob[st.KnobKey] = true
			st.StepIndex = len(allSteps)
			st.Status = "pending"
			if st.Payload == nil {
				st.Payload = map[string]any{}
			}
			allSteps = append(allSteps, st)
			if st.Layer == LayerDaemon {
				daemonSteps = append(daemonSteps, st)
			} else if st.Layer == LayerTeamHub {
				teamhubSteps = append(teamhubSteps, st)
			}
		}
	}
	if len(allSteps) == 0 {
		return PrepareApplyResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "selected findings have no executable tuning steps"}
	}

	// 4. Optimistic lock check + live Daemon knob drift check.
	_, currentGen, err := e.store.GetPolicyAndGen()
	if err != nil {
		return PrepareApplyResponse{}, err
	}
	overrides, err := e.store.ListOverrides()
	if err != nil {
		return PrepareApplyResponse{}, err
	}
	var drifted []string
	if req.ExpectedDaemonConfigGen != nil && *req.ExpectedDaemonConfigGen != currentGen {
		for k, ov := range overrides {
			if ov.Generation > *req.ExpectedDaemonConfigGen {
				drifted = append(drifted, k)
			}
		}
		if len(drifted) == 0 {
			for _, st := range daemonSteps {
				drifted = append(drifted, st.KnobKey)
			}
		}
	}
	daemonBefore := make(map[string]string, len(daemonSteps))
	for _, st := range daemonSteps {
		liveVal, hasLive := e.readLiveOrOverride(st.KnobKey, overrides)
		if hasLive {
			daemonBefore[st.KnobKey] = liveVal
			checkDrift := st.BeforeValue != "" || strings.HasPrefix(st.KnobKey, KnobOMLXKVCacheCompressionPrefix)
			if checkDrift && !equivalentKnobValue(liveVal, st.BeforeValue) {
				if !slices.Contains(drifted, st.KnobKey) {
					drifted = append(drifted, st.KnobKey)
				}
			}
		} else {
			daemonBefore[st.KnobKey] = st.BeforeValue
		}
	}
	if len(drifted) > 0 {
		slices.Sort(drifted)
		return PrepareApplyResponse{}, &ConflictError{
			ConflictCode: ConflictConfigDrifted,
			DriftedKeys:  drifted,
			Message:      "configuration changed since this checkup report was generated",
		}
	}

	beforeEnv := snapshotStateEnvelope{
		Daemon:  daemonBefore,
		TeamHub: req.TeamHubBeforeState,
	}
	beforeJSON, _ := json.Marshal(beforeEnv)

	execMode := req.ExecutionMode
	if execMode != ExecutionModeAutoSafe {
		execMode = ExecutionModeUserConfirmed
	}
	nowMs := e.now().UnixMilli()
	snapID := "snap_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16]

	diffs := make([]ParamDiff, 0, len(allSteps))
	for _, st := range allSteps {
		diffs = append(diffs, ParamDiff{
			KnobKey:     st.KnobKey,
			Layer:       st.Layer,
			TargetID:    ptrString(st.TargetID),
			BeforeValue: st.BeforeValue,
			AfterValue:  st.AfterValue,
			Unit:        ptrString(st.Unit),
		})
	}
	rec := SnapshotRecord{
		Snapshot: TuningSnapshot{
			SnapshotID:     snapID,
			IdempotencyKey: req.IdempotencyKey,
			ReportID:       req.ReportID,
			FindingIDs:     append([]string(nil), req.FindingIDs...),
			ComputerID:     req.ComputerID,
			ExecutionMode:  execMode,
			Status:         SnapshotStatusPendingApply,
			ParamDiffs:     diffs,
			CanRollback:    false,
			CreatedAtMs:    nowMs,
		},
		DaemonConfigGenBefore: currentGen,
		BeforeStateJSON:       string(beforeJSON),
		DiffSteps:             allSteps,
		AutoRollbackGuard:     guard,
		UpdatedAtMs:           nowMs,
		LeaseExpiresAtMs:      nowMs + int64(defaultSagaLeaseTTL/time.Millisecond),
	}
	if err := e.store.CreateSnapshot(rec); err != nil {
		return PrepareApplyResponse{}, err
	}
	if daemonSteps == nil {
		daemonSteps = []MutationStep{}
	}
	if teamhubSteps == nil {
		teamhubSteps = []MutationStep{}
	}
	return PrepareApplyResponse{
		AlreadyApplied:     false,
		Snapshot:           normalizeSnapshot(rec.Snapshot),
		Verification:       nil,
		DaemonSteps:        daemonSteps,
		TeamHubSteps:       teamhubSteps,
		ReloadRequired:     reloadRequired,
		EstimatedReloadSec: estReloadSec,
	}, nil
}

// ApplyDaemon implements Saga Phase 2a: marks snapshot applying, executes all
// Daemon steps in order, and compensates in reverse order if any step fails.
func (e *Executor) ApplyDaemon(ctx context.Context, req ApplyDaemonRequest) (ApplyDaemonResponse, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	rec, ok, err := e.store.GetSnapshot(req.SnapshotID)
	if err != nil {
		return ApplyDaemonResponse{}, err
	}
	if !ok {
		return ApplyDaemonResponse{}, &ControlError{Code: "LOCAL_HEALTH_NOT_FOUND", Message: "tuning snapshot not found"}
	}
	if rec.Snapshot.Status != SnapshotStatusPendingApply {
		return ApplyDaemonResponse{}, &ConflictError{
			ConflictCode: ConflictApplyInProgress,
			DriftedKeys:  []string{},
			Message:      fmt.Sprintf("snapshot %s is in status %s, expected pending_apply", rec.Snapshot.SnapshotID, rec.Snapshot.Status),
		}
	}

	var beforeEnv snapshotStateEnvelope
	_ = json.Unmarshal([]byte(rec.BeforeStateJSON), &beforeEnv)
	if beforeEnv.Daemon == nil {
		beforeEnv.Daemon = map[string]string{}
	}

	nowMs := e.now().UnixMilli()
	rec.Snapshot.Status = SnapshotStatusApplying
	rec.UpdatedAtMs = nowMs
	rec.LeaseExpiresAtMs = nowMs + int64(defaultSagaLeaseTTL/time.Millisecond)
	if err := e.store.UpdateSnapshot(rec); err != nil {
		return ApplyDaemonResponse{}, err
	}

	daemonAfter := make(map[string]string)
	appliedKeys := []string{}
	var completedIdx []int
	var applyErr error

	for i := range rec.DiffSteps {
		st := &rec.DiffSteps[i]
		if st.Layer != LayerDaemon {
			continue
		}
		if e.applier != nil {
			if err := e.applier.ApplyKnob(ctx, *st); err != nil {
				st.Status = "failed"
				applyErr = err
				break
			}
		}
		valJSON, _ := json.Marshal(st.AfterValue)
		if _, err := e.store.SetOverride(st.KnobKey, string(valJSON), rec.Snapshot.SnapshotID, false); err != nil {
			st.Status = "failed"
			applyErr = err
			break
		}
		st.Status = "done"
		daemonAfter[st.KnobKey] = st.AfterValue
		appliedKeys = append(appliedKeys, st.KnobKey)
		completedIdx = append(completedIdx, i)
		stepNow := e.now().UnixMilli()
		rec.UpdatedAtMs = stepNow
		rec.LeaseExpiresAtMs = stepNow + int64(defaultSagaLeaseTTL/time.Millisecond)
		_ = e.store.UpdateSnapshot(rec)
	}

	if applyErr != nil {
		e.compensateDaemonStepsLocked(ctx, &rec, beforeEnv.Daemon, completedIdx, applyErr.Error())
		return ApplyDaemonResponse{}, &ControlError{
			Code:    "LOCAL_HEALTH_APPLY_FAILED",
			Message: fmt.Sprintf("daemon tuning step failed and was rolled back: %v", applyErr),
		}
	}

	genAfter := rec.DaemonConfigGenBefore
	if len(appliedKeys) > 0 {
		newGen, err := e.store.IncrementDaemonConfigGen()
		if err != nil {
			e.compensateDaemonStepsLocked(ctx, &rec, beforeEnv.Daemon, completedIdx, err.Error())
			return ApplyDaemonResponse{}, err
		}
		genAfter = newGen
	}
	rec.DaemonConfigGenAfter = &genAfter
	afterEnv := snapshotStateEnvelope{Daemon: daemonAfter}
	afterRaw, _ := json.Marshal(afterEnv)
	rec.AfterStateJSON = string(afterRaw)
	finNow := e.now().UnixMilli()
	rec.UpdatedAtMs = finNow
	rec.LeaseExpiresAtMs = finNow + int64(defaultSagaLeaseTTL/time.Millisecond)
	if err := e.store.UpdateSnapshot(rec); err != nil {
		return ApplyDaemonResponse{}, err
	}

	reloadReq, estReload := false, 0
	for _, st := range rec.DiffSteps {
		if st.Layer != LayerDaemon {
			continue
		}
		switch {
		case st.KnobKey == KnobOMLXMaxConcurrentReqs, st.KnobKey == KnobOMLXMemoryGuardGB:
			reloadReq = true
			if estReload < 10 {
				estReload = 10
			}
		case strings.HasPrefix(st.KnobKey, KnobOMLXKVCacheCompressionPrefix):
			reloadReq = true
			if estReload < 12 {
				estReload = 12
			}
		case st.KnobKey == KnobLocalModelActive:
			reloadReq = true
			if estReload < 15 {
				estReload = 15
			}
		}
	}

	return ApplyDaemonResponse{
		Snapshot:           normalizeSnapshot(rec.Snapshot),
		DaemonConfigGen:    genAfter,
		AppliedDaemonKeys:  nonNilStrings(appliedKeys),
		ReloadRequired:     reloadReq,
		EstimatedReloadSec: estReload,
	}, nil
}

// FinalizeSnapshot implements Saga Phase 2b: commits applied status + freezes
// baseline verification, OR reverse-compensates all daemon steps on TeamHub failure.
func (e *Executor) FinalizeSnapshot(ctx context.Context, req FinalizeSnapshotRequest) (FinalizeSnapshotResponse, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	rec, ok, err := e.store.GetSnapshot(req.SnapshotID)
	if err != nil {
		return FinalizeSnapshotResponse{}, err
	}
	if !ok {
		return FinalizeSnapshotResponse{}, &ControlError{Code: "LOCAL_HEALTH_NOT_FOUND", Message: "tuning snapshot not found"}
	}

	switch req.Outcome {
	case "inspect":
		var verPtr *Verification
		if vRec, vOK, vErr := e.store.GetVerificationBySnapshot(rec.Snapshot.SnapshotID); vErr == nil && vOK {
			v := vRec.Verification
			verPtr = &v
		}
		return FinalizeSnapshotResponse{
			Snapshot:              normalizeSnapshot(rec.Snapshot),
			Verification:          verPtr,
			CompensatedDaemonKeys: []string{},
		}, nil

	case "failed_compensate":
		if rec.Snapshot.Status == SnapshotStatusRolledBackOnError {
			return FinalizeSnapshotResponse{
				Snapshot:              normalizeSnapshot(rec.Snapshot),
				CompensatedDaemonKeys: []string{},
			}, nil
		}
		if rec.Snapshot.Status == SnapshotStatusApplied {
			return FinalizeSnapshotResponse{}, &ConflictError{
				ConflictCode: ConflictAlreadyApplied,
				DriftedKeys:  []string{},
				Message:      fmt.Sprintf("snapshot %s is already applied and cannot be compensated via failed_compensate", rec.Snapshot.SnapshotID),
			}
		}
		if rec.Snapshot.Status != SnapshotStatusPendingApply && rec.Snapshot.Status != SnapshotStatusApplying {
			return FinalizeSnapshotResponse{}, &ConflictError{
				ConflictCode: ConflictConfigDrifted,
				DriftedKeys:  []string{},
				Message:      fmt.Sprintf("cannot compensate snapshot %s from status %s", rec.Snapshot.SnapshotID, rec.Snapshot.Status),
			}
		}
		var beforeEnv snapshotStateEnvelope
		_ = json.Unmarshal([]byte(rec.BeforeStateJSON), &beforeEnv)
		var completedIdx []int
		for i, st := range rec.DiffSteps {
			if st.Layer == LayerDaemon && st.Status == "done" {
				completedIdx = append(completedIdx, i)
			}
		}
		compensated := e.compensateDaemonStepsLocked(ctx, &rec, beforeEnv.Daemon, completedIdx, req.ErrorDetail)
		return FinalizeSnapshotResponse{
			Snapshot:              normalizeSnapshot(rec.Snapshot),
			CompensatedDaemonKeys: nonNilStrings(compensated),
		}, nil

	case "succeeded":
		if rec.Snapshot.Status == SnapshotStatusApplied {
			var verPtr *Verification
			if vRec, vOK, vErr := e.store.GetVerificationBySnapshot(rec.Snapshot.SnapshotID); vErr == nil && vOK {
				v := vRec.Verification
				verPtr = &v
			}
			return FinalizeSnapshotResponse{
				Snapshot:              normalizeSnapshot(rec.Snapshot),
				Verification:          verPtr,
				CompensatedDaemonKeys: []string{},
			}, nil
		}
		if rec.Snapshot.Status != SnapshotStatusPendingApply && rec.Snapshot.Status != SnapshotStatusApplying {
			return FinalizeSnapshotResponse{}, &ConflictError{
				ConflictCode: ConflictConfigDrifted,
				DriftedKeys:  []string{},
				Message:      fmt.Sprintf("cannot finalize snapshot %s as succeeded from status %s", rec.Snapshot.SnapshotID, rec.Snapshot.Status),
			}
		}

	default:
		return FinalizeSnapshotResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "outcome must be succeeded, failed_compensate, or inspect"}
	}

	var afterEnv snapshotStateEnvelope
	if rec.AfterStateJSON != "" {
		_ = json.Unmarshal([]byte(rec.AfterStateJSON), &afterEnv)
	}
	if afterEnv.Daemon == nil {
		afterEnv.Daemon = map[string]string{}
	}
	afterEnv.TeamHub = req.TeamHubAfterState
	afterRaw, _ := json.Marshal(afterEnv)
	rec.AfterStateJSON = string(afterRaw)

	for i := range rec.DiffSteps {
		if rec.DiffSteps[i].Layer == LayerTeamHub {
			rec.DiffSteps[i].Status = "done"
		}
	}

	nowMs := e.now().UnixMilli()
	rec.Snapshot.Status = SnapshotStatusApplied
	rec.Snapshot.AppliedAtMs = &nowMs
	rec.Snapshot.CanRollback = true
	rec.UpdatedAtMs = nowMs
	rec.LeaseExpiresAtMs = 0
	if err := e.store.UpdateSnapshot(rec); err != nil {
		return FinalizeSnapshotResponse{}, err
	}

	// Update report status (applied vs partially_applied).
	if storedRep, found, repErr := e.store.GetReport(rec.Snapshot.ReportID); repErr == nil && found {
		appliedSet := make(map[string]bool, len(rec.Snapshot.FindingIDs))
		for _, fid := range rec.Snapshot.FindingIDs {
			appliedSet[fid] = true
		}
		writableTotal, appliedCount := 0, 0
		for i := range storedRep.Report.Findings {
			f := &storedRep.Report.Findings[i]
			if appliedSet[f.FindingID] {
				f.Applied = true
			}
			if f.Writable {
				writableTotal++
				if f.Applied {
					appliedCount++
				}
			}
		}
		if writableTotal > 0 && appliedCount >= writableTotal {
			storedRep.Report.Status = ReportStatusApplied
		} else if appliedCount > 0 {
			storedRep.Report.Status = ReportStatusPartiallyApplied
		}
		_ = e.store.SaveReport(storedRep)
	}

	// Freeze pre-tuning baseline window and create collecting verification.
	policy, _, _ := e.store.GetPolicyAndGen()
	verRec, err := CreateVerificationBaseline(e.store, rec, policy, e.now())
	if err != nil {
		return FinalizeSnapshotResponse{}, err
	}
	ver := verRec.Verification
	return FinalizeSnapshotResponse{
		Snapshot:              normalizeSnapshot(rec.Snapshot),
		Verification:          &ver,
		CompensatedDaemonKeys: []string{},
	}, nil
}

// RollbackDaemon handles both phases of manual/auto rollback with drift protection
// and 30-day anti-nag cooldown persistence.
func (e *Executor) RollbackDaemon(ctx context.Context, req RollbackDaemonRequest) (RollbackDaemonResponse, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	rec, ok, err := e.store.GetSnapshot(req.SnapshotID)
	if err != nil {
		return RollbackDaemonResponse{}, err
	}
	if !ok {
		return RollbackDaemonResponse{}, &ControlError{Code: "LOCAL_HEALTH_NOT_FOUND", Message: "tuning snapshot not found"}
	}

	var beforeEnv, afterEnv snapshotStateEnvelope
	_ = json.Unmarshal([]byte(rec.BeforeStateJSON), &beforeEnv)
	if rec.AfterStateJSON != "" {
		_ = json.Unmarshal([]byte(rec.AfterStateJSON), &afterEnv)
	}

	switch req.Phase {
	case "inspect":
		return RollbackDaemonResponse{
			AlreadyRolledBack:  rec.Snapshot.Status == SnapshotStatusRolledBack,
			Snapshot:           normalizeSnapshot(rec.Snapshot),
			TeamHubBeforeState: beforeEnv.TeamHub,
			RestoredDaemonKeys: []string{},
			SkippedDaemonKeys:  []string{},
			RestoredKeys:       []string{},
			SkippedKeys:        []string{},
		}, nil

	case "", "prepare_and_apply_daemon":
		if rec.Snapshot.Status == SnapshotStatusRolledBack {
			return RollbackDaemonResponse{
				AlreadyRolledBack:  true,
				Snapshot:           normalizeSnapshot(rec.Snapshot),
				TeamHubBeforeState: beforeEnv.TeamHub,
				RestoredDaemonKeys: []string{},
				SkippedDaemonKeys:  []string{},
				RestoredKeys:       []string{},
				SkippedKeys:        []string{},
			}, nil
		}
		nowMs := e.now().UnixMilli()
		if rec.Snapshot.Status == SnapshotStatusRollingBack {
			if nowMs < effectiveLeaseExpiryMs(rec) {
				return RollbackDaemonResponse{}, &ConflictError{
					ConflictCode: ConflictRollbackInProgress,
					DriftedKeys:  []string{},
					Message:      "rollback is already in progress for this snapshot",
				}
			}
		} else if rec.Snapshot.Status != SnapshotStatusApplied && rec.Snapshot.Status != SnapshotStatusFailedNeedsReconcile {
			return RollbackDaemonResponse{}, &ControlError{
				Code:    "LOCAL_HEALTH_INVALID",
				Message: fmt.Sprintf("snapshot %s cannot be rolled back from status %s", rec.Snapshot.SnapshotID, rec.Snapshot.Status),
			}
		}

		overrides, err := e.store.ListOverrides()
		if err != nil {
			return RollbackDaemonResponse{}, err
		}
		var drifted []string
		for _, st := range rec.DiffSteps {
			if st.Layer != LayerDaemon || st.Status == "rolled_back" || st.Status == "skipped_drifted" {
				continue
			}
			expectedAfter := afterEnv.Daemon[st.KnobKey]
			if expectedAfter == "" {
				expectedAfter = st.AfterValue
			}
			if liveVal, hasLive := e.readLiveOrOverride(st.KnobKey, overrides); hasLive && !equivalentKnobValue(liveVal, expectedAfter) {
				drifted = append(drifted, st.KnobKey)
			}
		}
		for _, k := range req.TeamHubDriftedKeys {
			if !slices.Contains(drifted, k) {
				drifted = append(drifted, k)
			}
		}
		if len(drifted) > 0 && !req.Force && !req.SkipDriftedKeys {
			slices.Sort(drifted)
			return RollbackDaemonResponse{}, &ConflictError{
				ConflictCode: ConflictManualDriftDetected,
				DriftedKeys:  drifted,
				Message:      "manual configuration edits were detected after this tuning snapshot was applied",
			}
		}

		rec.Snapshot.Status = SnapshotStatusRollingBack
		rec.UpdatedAtMs = nowMs
		rec.LeaseExpiresAtMs = nowMs + int64(defaultSagaLeaseTTL/time.Millisecond)
		if err := e.store.UpdateSnapshot(rec); err != nil {
			return RollbackDaemonResponse{}, err
		}

		restored := []string{}
		skipped := []string{}
		for i := len(rec.DiffSteps) - 1; i >= 0; i-- {
			st := &rec.DiffSteps[i]
			if st.Layer != LayerDaemon {
				continue
			}
			if st.Status == "rolled_back" {
				continue
			}
			if st.Status == "skipped_drifted" && !req.Force {
				skipped = append(skipped, st.KnobKey)
				continue
			}
			if !req.Force && req.SkipDriftedKeys && slices.Contains(drifted, st.KnobKey) {
				st.Status = "skipped_drifted"
				skipped = append(skipped, st.KnobKey)
				continue
			}
			beforeVal, hasBefore := beforeEnv.Daemon[st.KnobKey]
			if !hasBefore {
				beforeVal = st.BeforeValue
			}
			if e.applier != nil {
				if err := e.applier.RestoreKnob(ctx, st.KnobKey, st.TargetID, beforeVal); err != nil {
					failNow := e.now().UnixMilli()
					rec.Snapshot.Status = SnapshotStatusFailedNeedsReconcile
					rec.Snapshot.ErrorDetail = ptrString(fmt.Sprintf("restore knob %s: %v", st.KnobKey, err))
					rec.UpdatedAtMs = failNow
					rec.LeaseExpiresAtMs = 0
					_ = e.store.UpdateSnapshot(rec)
					if len(restored) > 0 {
						_, _ = e.store.IncrementDaemonConfigGen()
					}
					return RollbackDaemonResponse{}, fmt.Errorf("restore knob %s: %w", st.KnobKey, err)
				}
			}
			e.restoreOverrideLocked(st.KnobKey, beforeVal)
			st.Status = "rolled_back"
			restored = append(restored, st.KnobKey)
		}
		doneNow := e.now().UnixMilli()
		rec.UpdatedAtMs = doneNow
		rec.LeaseExpiresAtMs = doneNow + int64(defaultSagaLeaseTTL/time.Millisecond)
		if err := e.store.UpdateSnapshot(rec); err != nil {
			return RollbackDaemonResponse{}, err
		}
		if len(restored) > 0 {
			_, _ = e.store.IncrementDaemonConfigGen()
		}

		return RollbackDaemonResponse{
			Snapshot:           normalizeSnapshot(rec.Snapshot),
			TeamHubBeforeState: beforeEnv.TeamHub,
			RestoredDaemonKeys: nonNilStrings(restored),
			SkippedDaemonKeys:  nonNilStrings(skipped),
			RestoredKeys:       []string{},
			SkippedKeys:        []string{},
		}, nil

	case "finalize":
		if rec.Snapshot.Status == SnapshotStatusRolledBack {
			restoredKeys, skippedKeys := summarizeRollbackStepKeys(rec.DiffSteps, req)
			return RollbackDaemonResponse{
				AlreadyRolledBack:  true,
				Snapshot:           normalizeSnapshot(rec.Snapshot),
				RestoredDaemonKeys: []string{},
				SkippedDaemonKeys:  []string{},
				RestoredKeys:       nonNilStrings(restoredKeys),
				SkippedKeys:        nonNilStrings(skippedKeys),
			}, nil
		}
		if rec.Snapshot.Status != SnapshotStatusRollingBack {
			return RollbackDaemonResponse{}, &ConflictError{
				ConflictCode: ConflictRollbackInProgress,
				DriftedKeys:  []string{},
				Message:      fmt.Sprintf("cannot finalize rollback for snapshot %s from status %s (expected rolling_back)", rec.Snapshot.SnapshotID, rec.Snapshot.Status),
			}
		}
		nowMs := e.now().UnixMilli()
		reason := nonEmpty(req.Reason, "user_manual")
		rec.Snapshot.Status = SnapshotStatusRolledBack
		rec.Snapshot.RolledBackAtMs = &nowMs
		rec.Snapshot.RollbackReason = &reason
		rec.Snapshot.CanRollback = false
		rec.UpdatedAtMs = nowMs
		rec.LeaseExpiresAtMs = 0
		if err := e.store.UpdateSnapshot(rec); err != nil {
			return RollbackDaemonResponse{}, err
		}

		e.settleRolledBackVerificationAndCooldownLocked(rec, nowMs, reason)

		restoredKeys, skippedKeys := summarizeRollbackStepKeys(rec.DiffSteps, req)
		return RollbackDaemonResponse{
			Snapshot:           normalizeSnapshot(rec.Snapshot),
			RestoredDaemonKeys: []string{},
			SkippedDaemonKeys:  []string{},
			RestoredKeys:       nonNilStrings(restoredKeys),
			SkippedKeys:        nonNilStrings(skippedKeys),
		}, nil

	default:
		return RollbackDaemonResponse{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid rollback phase"}
	}
}

// ExecuteLocalApply runs a full single-computer Daemon-only Saga transaction
// serialized under applyMu so concurrent double-click callers with identical
// idempotency_key execute exactly once and receive the identical snapshot.
func (e *Executor) ExecuteLocalApply(ctx context.Context, req PrepareApplyRequest) (PrepareApplyResponse, error) {
	e.applyMu.Lock()
	defer e.applyMu.Unlock()

	prep, err := e.PrepareApply(req)
	if err != nil || prep.AlreadyApplied {
		return prep, err
	}
	if len(prep.TeamHubSteps) > 0 {
		return prep, nil
	}
	if _, err := e.ApplyDaemon(ctx, ApplyDaemonRequest{
		ComputerID: req.ComputerID,
		SnapshotID: prep.Snapshot.SnapshotID,
	}); err != nil {
		return PrepareApplyResponse{}, err
	}
	fin, err := e.FinalizeSnapshot(ctx, FinalizeSnapshotRequest{
		ComputerID: req.ComputerID,
		SnapshotID: prep.Snapshot.SnapshotID,
		Outcome:    "succeeded",
	})
	if err != nil {
		return PrepareApplyResponse{}, err
	}
	prep.Snapshot = fin.Snapshot
	prep.Verification = fin.Verification
	return prep, nil
}

// RecoverUnfinishedOnStartup scans for pending_apply, applying, or rolling_back
// snapshots left behind by a previous Daemon crash and safely converges them
// without overwriting skipped_drifted steps or decrementing daemon_config_gen.
func (e *Executor) RecoverUnfinishedOnStartup(ctx context.Context) (int, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	unfinished, err := e.store.ListUnfinishedSnapshots()
	if err != nil {
		return 0, err
	}
	recovered := 0
	for i := range unfinished {
		e.recoverUnfinishedSnapshotLocked(ctx, unfinished[i], "recovered unfinished snapshot after daemon restart")
		recovered++
	}
	return recovered, nil
}

func effectiveLeaseExpiryMs(rec SnapshotRecord) int64 {
	if rec.LeaseExpiresAtMs > 0 {
		return rec.LeaseExpiresAtMs
	}
	base := max(rec.UpdatedAtMs, rec.Snapshot.CreatedAtMs)
	return base + int64(defaultSagaLeaseTTL/time.Millisecond)
}

func (e *Executor) reapExpiredInFlightLocked(ctx context.Context, computerID string) {
	unfinished, err := e.store.ListUnfinishedSnapshots()
	if err != nil {
		return
	}
	nowMs := e.now().UnixMilli()
	for i := range unfinished {
		u := unfinished[i]
		if computerID != "" && u.Snapshot.ComputerID != computerID {
			continue
		}
		if nowMs >= effectiveLeaseExpiryMs(u) {
			e.recoverUnfinishedSnapshotLocked(ctx, u, "saga lease expired")
		}
	}
}

func (e *Executor) recoverUnfinishedSnapshotLocked(ctx context.Context, rec SnapshotRecord, detail string) {
	var beforeEnv snapshotStateEnvelope
	_ = json.Unmarshal([]byte(rec.BeforeStateJSON), &beforeEnv)
	nowMs := e.now().UnixMilli()

	if rec.Snapshot.Status == SnapshotStatusRollingBack {
		var daemonIdx []int
		hasTeamHubStep := false
		for idx, st := range rec.DiffSteps {
			if st.Layer == LayerTeamHub {
				hasTeamHubStep = true
				continue
			}
			if st.Layer == LayerDaemon && st.Status != "skipped_drifted" && st.Status != "rolled_back" {
				daemonIdx = append(daemonIdx, idx)
			}
		}
		restoredAny := false
		var restoreErr error
		for i := len(daemonIdx) - 1; i >= 0; i-- {
			st := &rec.DiffSteps[daemonIdx[i]]
			beforeVal, hasBefore := beforeEnv.Daemon[st.KnobKey]
			if !hasBefore {
				beforeVal = st.BeforeValue
			}
			if e.applier != nil {
				if err := e.applier.RestoreKnob(ctx, st.KnobKey, st.TargetID, beforeVal); err != nil {
					restoreErr = err
					break
				}
			}
			e.restoreOverrideLocked(st.KnobKey, beforeVal)
			st.Status = "rolled_back"
			restoredAny = true
		}
		if restoredAny {
			_, _ = e.store.IncrementDaemonConfigGen()
		}
		rec.UpdatedAtMs = nowMs
		rec.LeaseExpiresAtMs = 0
		if restoreErr != nil {
			rec.Snapshot.Status = SnapshotStatusFailedNeedsReconcile
			rec.Snapshot.ErrorDetail = ptrString(fmt.Sprintf("%s: %v", detail, restoreErr))
			rec.Snapshot.CanRollback = true
			_ = e.store.UpdateSnapshot(rec)
			return
		}
		if hasTeamHubStep {
			rec.Snapshot.Status = SnapshotStatusFailedNeedsReconcile
			rec.Snapshot.ErrorDetail = ptrString(detail + ": teamhub rollback requires reconciliation")
			rec.Snapshot.CanRollback = true
			_ = e.store.UpdateSnapshot(rec)
			return
		}
		reason := "rollback_recovered"
		rec.Snapshot.Status = SnapshotStatusRolledBack
		rec.Snapshot.RolledBackAtMs = &nowMs
		rec.Snapshot.RollbackReason = &reason
		rec.Snapshot.ErrorDetail = ptrString(detail)
		rec.Snapshot.CanRollback = false
		_ = e.store.UpdateSnapshot(rec)
		e.settleRolledBackVerificationAndCooldownLocked(rec, nowMs, reason)
		return
	}

	// pending_apply or applying: compensate only completed Daemon steps.
	var daemonIdx []int
	hasDoneTeamHub := false
	for idx, st := range rec.DiffSteps {
		if st.Layer == LayerDaemon && st.Status == "done" {
			daemonIdx = append(daemonIdx, idx)
		}
		if st.Layer == LayerTeamHub && st.Status == "done" {
			hasDoneTeamHub = true
		}
	}
	e.compensateDaemonStepsLocked(ctx, &rec, beforeEnv.Daemon, daemonIdx, detail)
	if hasDoneTeamHub {
		rec.Snapshot.Status = SnapshotStatusFailedNeedsReconcile
		rec.UpdatedAtMs = e.now().UnixMilli()
		rec.LeaseExpiresAtMs = 0
		_ = e.store.UpdateSnapshot(rec)
	}
}

func (e *Executor) settleRolledBackVerificationAndCooldownLocked(rec SnapshotRecord, nowMs int64, reason string) {
	if vRec, vOK, vErr := e.store.GetVerificationBySnapshot(rec.Snapshot.SnapshotID); vErr == nil && vOK {
		vRec.Verification.Verdict = VerdictRolledBack
		vRec.Verification.RollbackRecommended = false
		vRec.Verification.EvaluatedAtMs = &nowMs
		vRec.Verification.UpdatedAtMs = nowMs
		if reason == "auto_rollback_guard" {
			vRec.Verification.AutoRollbackTriggered = true
		}
		_ = e.store.UpsertVerification(vRec)
	}
	if storedRep, found, repErr := e.store.GetReport(rec.Snapshot.ReportID); repErr == nil && found {
		var matched []Finding
		for _, f := range append(append([]Finding(nil), storedRep.Report.Findings...), storedRep.Report.SecondaryFindings...) {
			if slices.Contains(rec.Snapshot.FindingIDs, f.FindingID) {
				matched = append(matched, f)
			}
		}
		_ = RecordRollbackCooldown(e.store, nowMs, matched)
	}
}

func summarizeRollbackStepKeys(steps []MutationStep, req RollbackDaemonRequest) (restoredKeys, skippedKeys []string) {
	restoredKeys = []string{}
	skippedKeys = []string{}
	for _, st := range steps {
		switch st.Layer {
		case LayerDaemon:
			if st.Status == "skipped_drifted" {
				skippedKeys = append(skippedKeys, st.KnobKey)
			} else {
				restoredKeys = append(restoredKeys, st.KnobKey)
			}
		default:
			if !req.Force && req.SkipDriftedKeys && slices.Contains(req.TeamHubDriftedKeys, st.KnobKey) {
				skippedKeys = append(skippedKeys, st.KnobKey)
			} else {
				restoredKeys = append(restoredKeys, st.KnobKey)
			}
		}
	}
	return restoredKeys, skippedKeys
}

func (e *Executor) compensateDaemonStepsLocked(ctx context.Context, rec *SnapshotRecord, daemonBefore map[string]string, completedIdx []int, detail string) []string {
	compensated := []string{}
	var restoreErr error
	for i := len(completedIdx) - 1; i >= 0; i-- {
		st := &rec.DiffSteps[completedIdx[i]]
		beforeVal, hasBefore := daemonBefore[st.KnobKey]
		if !hasBefore {
			beforeVal = st.BeforeValue
		}
		if e.applier != nil {
			if err := e.applier.RestoreKnob(ctx, st.KnobKey, st.TargetID, beforeVal); err != nil && restoreErr == nil {
				restoreErr = err
				continue
			}
		}
		e.restoreOverrideLocked(st.KnobKey, beforeVal)
		st.Status = "compensated"
		compensated = append(compensated, st.KnobKey)
	}
	// Never decrement daemon_config_gen; keep optimistic-lock generations strictly monotonic.
	if len(compensated) > 0 {
		_, _ = e.store.IncrementDaemonConfigGen()
	}
	nowMs := e.now().UnixMilli()
	reason := "apply_partial_failure"
	if restoreErr != nil {
		rec.Snapshot.Status = SnapshotStatusFailedNeedsReconcile
		rec.Snapshot.ErrorDetail = ptrString(fmt.Sprintf("%s (compensation failed: %v)", detail, restoreErr))
	} else {
		rec.Snapshot.Status = SnapshotStatusRolledBackOnError
		rec.Snapshot.ErrorDetail = ptrString(detail)
	}
	rec.Snapshot.RolledBackAtMs = &nowMs
	rec.Snapshot.RollbackReason = &reason
	rec.Snapshot.CanRollback = false
	rec.UpdatedAtMs = nowMs
	rec.LeaseExpiresAtMs = 0
	_ = e.store.UpdateSnapshot(*rec)
	return compensated
}

func (e *Executor) restoreOverrideLocked(knobKey, beforeVal string) {
	if strings.TrimSpace(beforeVal) == "" || strings.EqualFold(strings.TrimSpace(beforeVal), "default") {
		_, _ = e.store.DeleteOverride(knobKey, false)
		return
	}
	encoded, _ := json.Marshal(beforeVal)
	_, _ = e.store.SetOverride(knobKey, string(encoded), "", false)
}

func (e *Executor) readLiveOrOverride(knobKey string, overrides map[string]OverrideRecord) (string, bool) {
	if e.applier != nil {
		if val, ok := e.applier.ReadKnob(knobKey); ok {
			return val, true
		}
	}
	if ov, ok := overrides[knobKey]; ok {
		var s string
		if json.Unmarshal([]byte(ov.ValueJSON), &s) == nil {
			return s, true
		}
		return ov.ValueJSON, true
	}
	return "", false
}

func equivalentKnobValue(a, b string) bool {
	return strings.TrimSpace(a) == strings.TrimSpace(b)
}

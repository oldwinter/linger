package localhealth

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// ResetDefaultsOptions configures safe, serialized local-model default reset.
type ResetDefaultsOptions struct {
	// DefaultIdleUnloadTTLSec is the host's true startup default idle-unload
	// TTL in seconds (e.g. 600 on <=24 GiB Apple Silicon macOS, 0 when unset).
	DefaultIdleUnloadTTLSec int
	// RestoreDriftedLiveKnobs optionally restores live daemon runtime knobs
	// that drifted outside persisted overrides. It runs strictly INSIDE the
	// canonical lock (evalMu -> executor.mu) and AFTER the in-flight Saga
	// conflict check, failing closed on error before any overrides are cleared.
	RestoreDriftedLiveKnobs func(ctx context.Context) (restoredKeys []string, err error)
	// RestartOMLX is invoked after hot and live local-model knobs restore
	// cleanly and BEFORE any persisted override records are deleted, ensuring
	// unavailable backends or failed restarts never drop override tracking.
	// requireRestart is true when persisted restart-bound oMLX overrides exist.
	RestartOMLX func(ctx context.Context, requireRestart bool) (restarted bool, err error)
	// ConfirmReload is optionally invoked after hot/live restores and any
	// required oMLX restart succeed, and strictly BEFORE persisted override
	// records are deleted or collecting verifications are cancelled. Any error
	// (such as an unresponsive engine or LOAD_NO_ROOM refusal) aborts commit
	// and preserves all overrides and collecting verifications intact.
	ConfirmReload func(ctx context.Context) error
}

// ResetDefaultsResult summarizes persisted local-model tuning overrides
// restored to factory defaults by ResetToDefaults.
type ResetDefaultsResult struct {
	RestoredKeys       []string
	ClearedOverrides   int
	RestartedOMLX      bool
	CancelledSnapshots int
	Noop               bool
}

// isLocalModelDaemonKnob strictly scopes one-click default resets to
// local-model Daemon tuning knobs so unrelated Daemon or TeamHub settings are
// never mutated.
func isLocalModelDaemonKnob(knobKey string) bool {
	switch {
	case knobKey == KnobIdleUnloadTTLSec,
		knobKey == KnobForegroundQuietMs,
		knobKey == KnobStandbyPolicy,
		knobKey == KnobOMLXMaxContextTokens,
		knobKey == KnobOMLXMaxConcurrentReqs,
		knobKey == KnobOMLXMemoryGuardGB,
		strings.HasPrefix(knobKey, KnobMaxConcurrencyPrefix),
		strings.HasPrefix(knobKey, KnobPiCompactionPrefix),
		strings.HasPrefix(knobKey, KnobOMLXA8PrefillPrefix):
		return true
	default:
		return false
	}
}

func isOMLXRestartBoundKnob(knobKey string) bool {
	return knobKey == KnobOMLXMaxConcurrentReqs || knobKey == KnobOMLXMemoryGuardGB
}

func defaultRestoreValueForKnob(knobKey string, defaultIdleUnloadTTLSec int) string {
	switch {
	case knobKey == KnobIdleUnloadTTLSec:
		if defaultIdleUnloadTTLSec < 0 {
			defaultIdleUnloadTTLSec = 0
		}
		return strconv.Itoa(defaultIdleUnloadTTLSec)
	case knobKey == KnobForegroundQuietMs:
		return "0"
	case knobKey == KnobStandbyPolicy:
		return StandbyPolicySkipWhenStandby
	case strings.HasPrefix(knobKey, KnobMaxConcurrencyPrefix):
		return "default"
	case strings.HasPrefix(knobKey, KnobPiCompactionPrefix):
		return "default"
	case knobKey == KnobOMLXMaxContextTokens:
		return "0"
	case strings.HasPrefix(knobKey, KnobOMLXA8PrefillPrefix):
		return "false"
	default:
		return "default"
	}
}

// snapshotFullyRestoredForVerification returns true ONLY when:
//   - rec.Snapshot.SnapshotID is non-empty,
//   - every diff step in the snapshot is a local-model Daemon knob, and
//   - EVERY step's knob key was restored from a persisted override record whose
//     recorded SnapshotID is non-empty AND strictly equals rec.Snapshot.SnapshotID.
//
// Live-only knob restores, empty-SnapshotID overrides, partial overlaps, and
// mixed/different SnapshotID overrides NEVER cancel a snapshot's verification.
func snapshotFullyRestoredForVerification(
	rec SnapshotRecord,
	restoredByKeySnapshot map[string]string,
) bool {
	if rec.Snapshot.SnapshotID == "" || len(rec.DiffSteps) == 0 {
		return false
	}
	for _, st := range rec.DiffSteps {
		if st.Layer != LayerDaemon || !isLocalModelDaemonKnob(st.KnobKey) {
			return false
		}
		ownerSnapID, hasSnap := restoredByKeySnapshot[st.KnobKey]
		if !hasSnap || ownerSnapID == "" || ownerSnapID != rec.Snapshot.SnapshotID {
			return false
		}
	}
	return true
}

// ResetToDefaults serializes with background verification and the Saga Executor
// using the canonical lock order (evalMu -> executor.mu) to prevent AB/BA
// deadlocks, restores ONLY local-model Daemon tuning overrides to their true
// factory defaults, confirms all restores and required oMLX restarts succeed
// BEFORE deleting override records, and cancels ONLY collecting verifications
// whose entire snapshot diff was restored here.
func (s *Service) ResetToDefaults(ctx context.Context, computerID string, opts ResetDefaultsOptions) (ResetDefaultsResult, error) {
	result := ResetDefaultsResult{
		RestoredKeys: []string{},
	}
	if s == nil || s.store == nil {
		result.Noop = true
		return result, nil
	}

	// Canonical lock order matching EvaluateBackgroundTick -> RollbackDaemon:
	// ALWAYS acquire evalMu before executor.mu to prevent AB/BA deadlocks.
	s.evalMu.Lock()
	defer s.evalMu.Unlock()
	if s.executor != nil {
		s.executor.mu.Lock()
		defer s.executor.mu.Unlock()
	}

	targetComputer := strings.TrimSpace(computerID)
	if targetComputer == "" {
		targetComputer = s.computerID
	}

	if targetComputer != "" {
		inFlight, err := s.store.HasInFlightSnapshot(
			targetComputer,
			SnapshotStatusPendingApply,
			SnapshotStatusApplying,
			SnapshotStatusRollingBack,
		)
		if err != nil {
			return result, fmt.Errorf("check in-flight tuning operations: %w", err)
		}
		if inFlight {
			return result, &ConflictError{
				ConflictCode: ConflictApplyInProgress,
				DriftedKeys:  []string{},
				Message:      "another tuning operation is currently in progress on this computer",
			}
		}
	}

	overrides, err := s.store.ListOverrides()
	if err != nil {
		return result, err
	}
	localKeys := make([]string, 0, len(overrides))
	hasHotOverrides := false
	hasRestartBoundOverrides := false
	for key := range overrides {
		if !isLocalModelDaemonKnob(key) {
			continue
		}
		localKeys = append(localKeys, key)
		if isOMLXRestartBoundKnob(key) {
			hasRestartBoundOverrides = true
		} else {
			hasHotOverrides = true
		}
	}
	slices.Sort(localKeys)

	// Fail closed BEFORE mutating live knobs or deleting overrides if required
	// applier/restart dependencies are unavailable.
	if hasHotOverrides && s.applier == nil {
		return result, errors.New("local health knob applier is unavailable")
	}
	if hasRestartBoundOverrides && opts.RestartOMLX == nil {
		return result, errors.New("oMLX restart handler is unavailable for restart-bound overrides")
	}

	// Phase 1a: Restore hot persisted local-model overrides first, failing
	// closed on any error without deleting persisted override records.
	if hasHotOverrides {
		for _, key := range localKeys {
			if isOMLXRestartBoundKnob(key) {
				continue
			}
			defaultVal := defaultRestoreValueForKnob(key, opts.DefaultIdleUnloadTTLSec)
			if restoreErr := s.applier.RestoreKnob(ctx, key, extractTargetIDFromKnob(key), defaultVal); restoreErr != nil {
				return result, fmt.Errorf("restore local model knob %s: %w", key, restoreErr)
			}
		}
	}

	// Phase 1b: Restore any live drifted daemon knobs inside the lock and after
	// conflict checks so concurrent Saga operations can never interleave.
	var liveRestoredKeys []string
	if opts.RestoreDriftedLiveKnobs != nil {
		keys, liveErr := opts.RestoreDriftedLiveKnobs(ctx)
		if liveErr != nil {
			return result, liveErr
		}
		liveRestoredKeys = keys
	}

	// Phase 2: Execute batched oMLX restart BEFORE deleting any override
	// records so an unavailable backend or restart failure leaves persisted
	// overrides intact for retry.
	if opts.RestartOMLX != nil {
		restarted, restartErr := opts.RestartOMLX(ctx, hasRestartBoundOverrides)
		if restartErr != nil {
			return result, restartErr
		}
		result.RestartedOMLX = restarted
	}

	// Phase 2b: Confirm target model reload (when requested) strictly BEFORE
	// deleting persisted override records or cancelling collecting verifications.
	if opts.ConfirmReload != nil {
		if reloadErr := opts.ConfirmReload(ctx); reloadErr != nil {
			return result, reloadErr
		}
	}

	// Phase 3: Hot restores, live restores, any required oMLX restart, and
	// target model reload confirmation all succeeded; now delete ONLY the
	// local-model override records restored here.
	restoredByKeySnapshot := make(map[string]string, len(localKeys))
	allRestoredKeys := make(map[string]struct{}, len(localKeys)+len(liveRestoredKeys))
	for _, key := range localKeys {
		restoredByKeySnapshot[key] = overrides[key].SnapshotID
		if _, delErr := s.store.DeleteOverride(key, false); delErr != nil {
			return result, fmt.Errorf("clear override %s: %w", key, delErr)
		}
		result.ClearedOverrides++
		allRestoredKeys[key] = struct{}{}
	}
	for _, key := range liveRestoredKeys {
		if key != "" {
			allRestoredKeys[key] = struct{}{}
		}
	}
	if result.ClearedOverrides > 0 {
		if _, genErr := s.store.IncrementDaemonConfigGen(); genErr != nil {
			return result, fmt.Errorf("increment daemon config generation: %w", genErr)
		}
	}
	for key := range allRestoredKeys {
		result.RestoredKeys = append(result.RestoredKeys, key)
	}
	slices.Sort(result.RestoredKeys)

	// Phase 4: Cancel ONLY collecting verifications whose ENTIRE snapshot diff
	// consists of persisted local-model daemon overrides restored here with
	// non-empty, strictly matching SnapshotIDs. Never touch unrelated snapshots,
	// live-only restores, empty-SnapshotID overrides, mixed TeamHub snapshots,
	// partial snapshots, or failed_needs_reconcile.
	if targetComputer != "" && len(restoredByKeySnapshot) > 0 {
		if verifs, listErr := s.store.ListCollectingVerifications(targetComputer); listErr == nil {
			nowMs := s.now().UnixMilli()
			for _, v := range verifs {
				snapRec, found, snapErr := s.store.GetSnapshot(v.Verification.SnapshotID)
				if snapErr != nil || !found {
					continue
				}
				if snapRec.Snapshot.Status != SnapshotStatusApplied {
					continue
				}
				if !snapshotFullyRestoredForVerification(snapRec, restoredByKeySnapshot) {
					continue
				}
				v.Verification.Verdict = VerdictRolledBack
				v.Verification.RollbackRecommended = false
				v.Verification.EvaluatedAtMs = &nowMs
				v.Verification.UpdatedAtMs = nowMs
				if s.store.UpsertVerification(v) == nil {
					result.CancelledSnapshots++
				}
			}
		}
	}

	result.Noop = len(result.RestoredKeys) == 0 && !result.RestartedOMLX
	return result, nil
}

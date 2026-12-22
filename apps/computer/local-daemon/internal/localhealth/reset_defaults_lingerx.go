package localhealth

import (
	"context"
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
	// RestartOMLX is invoked after hot local-model knobs restore cleanly and
	// BEFORE any persisted override records are deleted, ensuring failed
	// restarts never drop override tracking.
	RestartOMLX func(ctx context.Context) (restarted bool, err error)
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

func snapshotOnlyTouchesRestoredLocalModelKnobs(rec SnapshotRecord, restoredSet map[string]struct{}) bool {
	if len(rec.DiffSteps) == 0 {
		return false
	}
	touchesRestored := false
	for _, st := range rec.DiffSteps {
		if st.Layer != LayerDaemon || !isLocalModelDaemonKnob(st.KnobKey) {
			return false
		}
		if _, ok := restoredSet[st.KnobKey]; ok {
			touchesRestored = true
		}
	}
	return touchesRestored
}

// ResetToDefaults serializes with the Saga Executor, restores ONLY local-model
// Daemon tuning overrides to their true factory defaults, waits for both hot
// restores and RestartOMLX to succeed before deleting override records, and
// never closes unrelated, TeamHub-coupled, or failed_needs_reconcile snapshots.
func (s *Service) ResetToDefaults(ctx context.Context, computerID string, opts ResetDefaultsOptions) (ResetDefaultsResult, error) {
	result := ResetDefaultsResult{
		RestoredKeys: []string{},
	}
	if s == nil || s.store == nil {
		result.Noop = true
		return result, nil
	}

	if s.executor != nil {
		s.executor.mu.Lock()
		defer s.executor.mu.Unlock()
	}
	s.evalMu.Lock()
	defer s.evalMu.Unlock()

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
	for key := range overrides {
		if isLocalModelDaemonKnob(key) {
			localKeys = append(localKeys, key)
		}
	}
	slices.Sort(localKeys)

	// Phase 1: Restore hot local-model knobs first and fail closed on any error
	// without deleting persisted override records.
	if s.applier != nil {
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

	// Phase 2: Execute batched oMLX restart BEFORE deleting any override
	// records so a restart failure leaves persisted overrides intact for retry.
	if opts.RestartOMLX != nil {
		restarted, restartErr := opts.RestartOMLX(ctx)
		if restartErr != nil {
			return result, restartErr
		}
		result.RestartedOMLX = restarted
	}

	// Phase 3: Both hot restore and restart succeeded; now delete ONLY the
	// local-model override records we actually restored.
	restoredSet := make(map[string]struct{}, len(localKeys))
	for _, key := range localKeys {
		if _, delErr := s.store.DeleteOverride(key, true); delErr != nil {
			return result, fmt.Errorf("clear override %s: %w", key, delErr)
		}
		result.ClearedOverrides++
		result.RestoredKeys = append(result.RestoredKeys, key)
		restoredSet[key] = struct{}{}
	}
	if result.ClearedOverrides > 0 {
		if _, genErr := s.store.IncrementDaemonConfigGen(); genErr != nil {
			return result, fmt.Errorf("increment daemon config generation: %w", genErr)
		}
	}

	// Phase 4: Cancel ONLY collecting verifications whose snapshot consists
	// exclusively of the local-model daemon knobs restored here. Never touch
	// unrelated snapshots, mixed TeamHub snapshots, or failed_needs_reconcile.
	if targetComputer != "" && len(restoredSet) > 0 {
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
				if !snapshotOnlyTouchesRestoredLocalModelKnobs(snapRec, restoredSet) {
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

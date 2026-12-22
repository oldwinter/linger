package localhealth

import (
	"context"
	"slices"
	"strings"
)

// ResetDefaultsResult summarizes persisted tuning overrides restored to factory
// defaults by ResetToDefaults.
type ResetDefaultsResult struct {
	RestoredKeys       []string
	ClearedOverrides   int
	CancelledSnapshots int
}

func defaultRestoreValueForKnob(knobKey string) string {
	switch {
	case knobKey == KnobIdleUnloadTTLSec:
		return "0"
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

// ResetToDefaults restores every persisted localhealth daemon tuning override
// back to its safe factory default, deletes persisted override records, and
// clears any active collecting verifications so a degraded tuning experiment
// can be self-healed in one click.
func (s *Service) ResetToDefaults(ctx context.Context, computerID string) (ResetDefaultsResult, error) {
	result := ResetDefaultsResult{
		RestoredKeys: []string{},
	}
	if s == nil || s.store == nil {
		return result, nil
	}
	s.evalMu.Lock()
	defer s.evalMu.Unlock()

	overrides, err := s.store.ListOverrides()
	if err != nil {
		return result, err
	}
	keys := make([]string, 0, len(overrides))
	for key := range overrides {
		keys = append(keys, key)
	}
	slices.Sort(keys)

	for _, key := range keys {
		// oMLX restart-bound limits (MemoryGuardGB / MaxConcurrentRequests) are
		// restored in a single batched restart by the Daemon caller so we don't
		// stop/start oMLX twice; hot knobs restore immediately here.
		if s.applier != nil && key != KnobOMLXMaxConcurrentReqs && key != KnobOMLXMemoryGuardGB {
			_ = s.applier.RestoreKnob(ctx, key, extractTargetIDFromKnob(key), defaultRestoreValueForKnob(key))
		}
		if _, delErr := s.store.DeleteOverride(key, true); delErr == nil {
			result.ClearedOverrides++
			result.RestoredKeys = append(result.RestoredKeys, key)
		}
	}

	targetComputer := strings.TrimSpace(computerID)
	if targetComputer == "" {
		targetComputer = s.computerID
	}
	if targetComputer != "" {
		if verifs, listErr := s.store.ListCollectingVerifications(targetComputer); listErr == nil {
			nowMs := s.now().UnixMilli()
			for _, v := range verifs {
				v.Verification.Verdict = VerdictRolledBack
				v.Verification.RollbackRecommended = false
				v.Verification.EvaluatedAtMs = &nowMs
				v.Verification.UpdatedAtMs = nowMs
				if s.store.UpsertVerification(v) == nil {
					result.CancelledSnapshots++
				}
			}
		}
		if snaps, snapErr := s.store.ListSnapshots(targetComputer, 20); snapErr == nil {
			nowMs := s.now().UnixMilli()
			for _, rec := range snaps {
				if rec.Snapshot.Status == SnapshotStatusApplied || rec.Snapshot.Status == SnapshotStatusFailedNeedsReconcile {
					rec.Snapshot.Status = SnapshotStatusRolledBack
					rec.Snapshot.CanRollback = false
					rec.Snapshot.RolledBackAtMs = &nowMs
					rec.UpdatedAtMs = nowMs
					_ = s.store.UpdateSnapshot(rec)
				}
			}
		}
	}

	return result, nil
}

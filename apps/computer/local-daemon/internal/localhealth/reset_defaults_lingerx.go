package localhealth

import (
	"context"
	"database/sql"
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
	// BeforeHotRestore is optionally invoked strictly INSIDE the canonical lock
	// (evalMu -> executor.mu) after conflict checks and BEFORE Phase 1a mutates
	// any hot persisted local-model knobs. Callers use it to snapshot exact
	// pre-restore runtime and managed Pi settings state for fail-closed
	// compensation.
	BeforeHotRestore func(ctx context.Context, localKeys []string) error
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
	// VerifyBeforeCommit is optionally invoked after hot/live restores, any
	// required oMLX restart, and reload confirmation succeed, and strictly
	// BEFORE persisted override records are deleted or collecting verifications
	// are cancelled. Callers use this to refresh snapshots and verify strict Pi
	// profile sync so a corrupt Pi tracker or models.json write failure never
	// permanently drops persisted override records.
	VerifyBeforeCommit func(ctx context.Context) error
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
		strings.HasPrefix(knobKey, KnobOMLXA8PrefillPrefix),
		strings.HasPrefix(knobKey, KnobOMLXKVCacheCompressionPrefix):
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
	case strings.HasPrefix(knobKey, KnobOMLXKVCacheCompressionPrefix):
		return "default"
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

// CommitLocalModelResetTx atomically re-verifies override ownership, deletes
// the specified local-model overrides, increments daemon_config_gen, and marks
// eligible collecting verifications as rolled_back within ONE SQLite
// transaction. Any error rolls back the entire transaction cleanly.
func (s *Store) CommitLocalModelResetTx(
	ctx context.Context,
	computerID string,
	expectedOverrides map[string]OverrideRecord,
	nowMs int64,
) (cleared int, cancelled int, err error) {
	if s == nil || len(expectedOverrides) == 0 {
		return 0, 0, nil
	}

	keys := make([]string, 0, len(expectedOverrides))
	for k := range expectedOverrides {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, fmt.Errorf("begin local-model reset transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	restoredByKeySnapshot := make(map[string]string, len(keys))
	for _, key := range keys {
		expected := expectedOverrides[key]
		var currentSnapID string
		var currentGen int64
		scanErr := tx.QueryRowContext(
			ctx,
			`SELECT snapshot_id, generation FROM tuning_overrides WHERE override_key = ?`,
			key,
		).Scan(&currentSnapID, &currentGen)
		if errors.Is(scanErr, sql.ErrNoRows) || (scanErr == nil && (currentSnapID != expected.SnapshotID || currentGen != expected.Generation)) {
			return 0, 0, &ConflictError{
				ConflictCode: ConflictConfigDrifted,
				DriftedKeys:  []string{key},
				Message:      fmt.Sprintf("override %s changed concurrently before commit", key),
			}
		}
		if scanErr != nil {
			return 0, 0, fmt.Errorf("verify override %s before delete: %w", key, scanErr)
		}
		if _, delErr := tx.ExecContext(ctx, `DELETE FROM tuning_overrides WHERE override_key = ?`, key); delErr != nil {
			return 0, 0, fmt.Errorf("clear override %s: %w", key, delErr)
		}
		restoredByKeySnapshot[key] = currentSnapID
		cleared++
	}

	if cleared > 0 {
		if _, genErr := tx.ExecContext(
			ctx,
			`UPDATE health_policy SET daemon_config_gen = daemon_config_gen + 1, updated_at_ms = ? WHERE id = 1`,
			nowMs,
		); genErr != nil {
			return 0, 0, fmt.Errorf("increment daemon config generation: %w", genErr)
		}
	}

	targetComputer := strings.TrimSpace(computerID)
	if targetComputer != "" && len(restoredByKeySnapshot) > 0 {
		rows, listErr := tx.QueryContext(
			ctx,
			`SELECT snapshot_id FROM tuning_verifications WHERE verdict = ? AND computer_id = ?`,
			VerdictCollecting,
			targetComputer,
		)
		if listErr != nil {
			return 0, 0, fmt.Errorf("list collecting verifications: %w", listErr)
		}
		var collectingSnapIDs []string
		for rows.Next() {
			var snapID string
			if scanErr := rows.Scan(&snapID); scanErr != nil {
				_ = rows.Close()
				return 0, 0, fmt.Errorf("scan collecting verification snapshot_id: %w", scanErr)
			}
			collectingSnapIDs = append(collectingSnapIDs, snapID)
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			_ = rows.Close()
			return 0, 0, fmt.Errorf("iterate collecting verifications: %w", rowsErr)
		}
		if closeErr := rows.Close(); closeErr != nil {
			return 0, 0, fmt.Errorf("close collecting verifications rows: %w", closeErr)
		}

		for _, snapID := range collectingSnapIDs {
			snapRec, snapErr := scanSnapshotRecord(tx.QueryRowContext(
				ctx,
				selectSnapshotSQL+` WHERE snapshot_id = ?`,
				snapID,
			))
			if errors.Is(snapErr, sql.ErrNoRows) {
				continue
			}
			if snapErr != nil {
				return 0, 0, fmt.Errorf("read snapshot %s for verification cancellation: %w", snapID, snapErr)
			}
			if snapRec.Snapshot.Status != SnapshotStatusApplied {
				continue
			}
			if !snapshotFullyRestoredForVerification(snapRec, restoredByKeySnapshot) {
				continue
			}
			res, updErr := tx.ExecContext(
				ctx,
				`UPDATE tuning_verifications
				 SET verdict = ?, rollback_recommended = 0, evaluated_at_ms = ?, updated_at_ms = ?
				 WHERE snapshot_id = ? AND verdict = ?`,
				VerdictRolledBack,
				nowMs,
				nowMs,
				snapID,
				VerdictCollecting,
			)
			if updErr != nil {
				return 0, 0, fmt.Errorf("cancel verification for snapshot %s: %w", snapID, updErr)
			}
			if affected, _ := res.RowsAffected(); affected > 0 {
				cancelled++
			}
		}
	}

	if commitErr := tx.Commit(); commitErr != nil {
		return 0, 0, fmt.Errorf("commit local-model reset transaction: %w", commitErr)
	}
	return cleared, cancelled, nil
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

	if opts.BeforeHotRestore != nil {
		if snapErr := opts.BeforeHotRestore(ctx, slices.Clone(localKeys)); snapErr != nil {
			return result, snapErr
		}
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

	// Phase 2c: Verify final runtime snapshot and strict Pi profile sync
	// strictly BEFORE deleting persisted override records or cancelling
	// collecting verifications.
	if opts.VerifyBeforeCommit != nil {
		if verifyErr := opts.VerifyBeforeCommit(ctx); verifyErr != nil {
			return result, verifyErr
		}
	}

	// Phase 3 & 4: Hot restores, live restores, any required oMLX restart, and
	// target model reload confirmation all succeeded. Atomically re-verify
	// override ownership, delete local-model override records, increment
	// daemon_config_gen, and cancel ONLY fully-restored same-SnapshotID
	// collecting verifications in a SINGLE SQLite transaction. Any failure rolls
	// back the entire transaction and propagates the error.
	allRestoredKeys := make(map[string]struct{}, len(localKeys)+len(liveRestoredKeys))
	if len(localKeys) > 0 {
		expectedOverrides := make(map[string]OverrideRecord, len(localKeys))
		for _, key := range localKeys {
			expectedOverrides[key] = overrides[key]
		}
		cleared, cancelled, commitErr := s.store.CommitLocalModelResetTx(
			ctx,
			targetComputer,
			expectedOverrides,
			s.now().UnixMilli(),
		)
		if commitErr != nil {
			return result, commitErr
		}
		result.ClearedOverrides = cleared
		result.CancelledSnapshots = cancelled
		for _, key := range localKeys {
			allRestoredKeys[key] = struct{}{}
		}
	}
	for _, key := range liveRestoredKeys {
		if key != "" {
			allRestoredKeys[key] = struct{}{}
		}
	}
	for key := range allRestoredKeys {
		result.RestoredKeys = append(result.RestoredKeys, key)
	}
	slices.Sort(result.RestoredKeys)

	result.Noop = len(result.RestoredKeys) == 0 && !result.RestartedOMLX
	return result, nil
}

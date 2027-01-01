package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// AudioRetentionPolicyDontSave deletes raw audio once recording and
	// transcription/recovery complete, preserving memo/summary/transcript.
	AudioRetentionPolicyDontSave = "dont_save"
	// AudioRetentionPolicy1D deletes raw audio 1 day after completion.
	AudioRetentionPolicy1D = "1d"
	// AudioRetentionPolicy3D deletes raw audio 3 days after completion.
	AudioRetentionPolicy3D = "3d"
	// AudioRetentionPolicy7D deletes raw audio 7 days after completion.
	AudioRetentionPolicy7D = "7d"
	// AudioRetentionPolicy30D deletes raw audio 30 days after completion.
	AudioRetentionPolicy30D = "30d"
	// AudioRetentionPolicyForever retains raw audio indefinitely (safe default).
	AudioRetentionPolicyForever = "forever"

	// DefaultAudioRetentionSweepBatch bounds candidates inspected per sweep pass.
	DefaultAudioRetentionSweepBatch = 200
	// maxAudioDeletionErrorRunes bounds persisted failure diagnostics.
	maxAudioDeletionErrorRunes = 400
	// audioRetentionDeleteObjectTimeout bounds one storage delete attempt.
	audioRetentionDeleteObjectTimeout = 15 * time.Second
	// audioRetentionDetachedPersistTimeout bounds detached failure persistence.
	audioRetentionDetachedPersistTimeout = 5 * time.Second
	// audioRetentionBaseRetryBackoff is the initial cooldown after a failed deletion.
	audioRetentionBaseRetryBackoff = 15 * time.Minute
	// audioRetentionMaxRetryBackoff caps exponential retry cooldowns.
	audioRetentionMaxRetryBackoff = 24 * time.Hour
)

// AudioRetentionSweepReport summarizes one independent audio retention pass.
type AudioRetentionSweepReport struct {
	Evaluated int
	Deleted   int
	Skipped   int
	Failed    int
}

// MeetingAudioRetentionStatus exposes a meeting's current raw audio retention
// state and honest deletion error metadata for UI display and retry controls.
type MeetingAudioRetentionStatus struct {
	MeetingID              string     `json:"meeting_id"`
	Policy                 string     `json:"policy"`
	AudioRetained          bool       `json:"audio_retained"`
	AudioDeletedAt         *time.Time `json:"audio_deleted_at,omitempty"`
	AudioDeletionLastError string     `json:"audio_deletion_last_error,omitempty"`
	AudioDeletionFailedAt  *time.Time `json:"audio_deletion_failed_at,omitempty"`
	AudioDeletionAttempts  int        `json:"audio_deletion_attempts"`
	SegmentCount           int        `json:"segment_count"`
	RetainedSegmentCount   int        `json:"retained_segment_count"`
}

// AudioRetentionWindow resolves a 6-tier audio_retention_policy into its age
// window and whether automatic raw-audio deletion is active.
func AudioRetentionWindow(policy string) (time.Duration, bool) {
	switch strings.TrimSpace(policy) {
	case AudioRetentionPolicyDontSave:
		return 0, true
	case AudioRetentionPolicy1D:
		return 24 * time.Hour, true
	case AudioRetentionPolicy3D:
		return 3 * 24 * time.Hour, true
	case AudioRetentionPolicy7D:
		return 7 * 24 * time.Hour, true
	case AudioRetentionPolicy30D:
		return 30 * 24 * time.Hour, true
	default:
		return 0, false
	}
}

// AudioRetentionRetryBackoff returns the bounded exponential retry cooldown
// for failed raw-audio deletion attempt n (1-indexed).
func AudioRetentionRetryBackoff(attempt int) time.Duration {
	if attempt <= 1 {
		return audioRetentionBaseRetryBackoff
	}
	delay := audioRetentionBaseRetryBackoff
	for i := 1; i < attempt && delay < audioRetentionMaxRetryBackoff; i++ {
		delay *= 2
		if delay > audioRetentionMaxRetryBackoff {
			return audioRetentionMaxRetryBackoff
		}
	}
	return delay
}

func audioRetentionPolicyLockKey(tenantID, accountID string) string {
	return "voice_audio_retention_policy:" + tenantID + ":" + accountID
}

// SweepAudioRetention runs one bounded, independent pass over finalized
// meetings whose owner enabled a non-'forever' audio_retention_policy,
// deleting ONLY raw audio objects while preserving memo_markdown, AI summary,
// and transcripts untouched. It never modifies internal/retention.
func (s *Service) SweepAudioRetention(ctx context.Context) (AudioRetentionSweepReport, error) {
	return s.SweepAudioRetentionAt(ctx, time.Now().UTC())
}

// SweepAudioRetentionAt runs the independent audio retention sweeper at an
// explicit timestamp (for deterministic tests and scheduled sweeps).
func (s *Service) SweepAudioRetentionAt(ctx context.Context, now time.Time) (AudioRetentionSweepReport, error) {
	if s == nil || s.pool == nil || s.queries == nil {
		return AudioRetentionSweepReport{}, nil
	}
	if s.deleteAudioObject == nil {
		return AudioRetentionSweepReport{}, nil
	}
	nowUTC := now.UTC()
	candidates, err := s.queries.ListAudioRetentionCandidates(ctx, store.ListAudioRetentionCandidatesParams{
		Now:       pgtype.Timestamptz{Time: nowUTC, Valid: true},
		LimitRows: DefaultAudioRetentionSweepBatch,
	})
	if err != nil {
		return AudioRetentionSweepReport{}, fmt.Errorf("list audio retention candidates: %w", err)
	}

	report := AudioRetentionSweepReport{}
	var failures []error
	for _, cand := range candidates {
		if ctx.Err() != nil {
			failures = append(failures, ctx.Err())
			break
		}
		report.Evaluated++
		outcome, sweepErr := s.sweepSingleAudioRetentionCandidate(ctx, cand, nowUTC)
		switch outcome {
		case sweepOutcomeDeleted:
			report.Deleted++
		case sweepOutcomeSkipped:
			report.Skipped++
		case sweepOutcomeFailed:
			report.Failed++
			if sweepErr != nil {
				failures = append(failures, sweepErr)
			}
		}
	}
	return report, errors.Join(failures...)
}

type sweepOutcome int

const (
	sweepOutcomeSkipped sweepOutcome = iota
	sweepOutcomeDeleted
	sweepOutcomeFailed
)

func (s *Service) sweepSingleAudioRetentionCandidate(
	ctx context.Context,
	cand store.ListAudioRetentionCandidatesRow,
	now time.Time,
) (sweepOutcome, error) {
	var (
		outcome              = sweepOutcomeSkipped
		deleteErr            error
		policyForLog         = cand.AudioRetentionPolicy
		priorAttempts        = int(cand.AudioDeletionAttempts)
		allDeletedKeys       []string
		newlyDeletedKeys     []string
		fullyDeletedSegIDs   []string
		needsDetachedPersist bool
	)

	txErr := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		newlyDeletedKeys = nil
		q := s.queries.WithTx(tx)

		// Lock order: (1) per-(tenant, account) voice policy advisory lock
		// (shared with voice.Service.UpdateVoiceSettings), (2) capture row,
		// (3) meeting_capture_segments rows.
		if cand.CreatorAccountID.Valid && strings.TrimSpace(cand.CreatorAccountID.String) != "" {
			if lockErr := q.AcquireAdvisoryTransactionLock(ctx, audioRetentionPolicyLockKey(cand.TenantID, cand.CreatorAccountID.String)); lockErr != nil {
				return lockErr
			}
		}
		target, err := q.GetAudioRetentionTargetForUpdate(ctx, cand.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			outcome = sweepOutcomeSkipped
			return nil
		}
		if err != nil {
			return fmt.Errorf("lock audio retention target %s: %w", cand.ID, err)
		}
		policyForLog = target.AudioRetentionPolicy
		priorAttempts = int(target.AudioDeletionAttempts)

		lockedSegments, err := q.ListMeetingCaptureSegmentsForUpdate(ctx, store.ListMeetingCaptureSegmentsForUpdateParams{
			TenantID:                target.TenantID,
			MeetingCaptureSessionID: target.ID,
		})
		if err != nil {
			return fmt.Errorf("lock capture segments for %s: %w", target.ID, err)
		}

		// Recheck eligibility strictly under lock after policy & capture locks.
		if target.AudioDeletedAt.Valid || !isLockedAudioRetentionTargetDue(target, lockedSegments, now) {
			outcome = sweepOutcomeSkipped
			return nil
		}

		verifiedTargets, err := q.ListVerifiedCaptureAudioDeletionTargets(ctx, target.ID)
		if err != nil {
			return fmt.Errorf("list verified audio deletion targets for %s: %w", target.ID, err)
		}

		previouslyDeleted := decodeDeletedObjectKeys(target.AudioDeletedObjectKeys)
		deletedSet := make(map[string]struct{}, len(previouslyDeleted)+len(verifiedTargets))
		for _, k := range previouslyDeleted {
			deletedSet[k] = struct{}{}
		}

		// Map each unique verified object key to the snapshot segment IDs it backs.
		keyOrder := make([]string, 0, len(verifiedTargets))
		keySeen := make(map[string]struct{}, len(verifiedTargets))
		segKeys := make(map[string][]string)
		for _, vt := range verifiedTargets {
			if vt.VtSegmentID != "" {
				if !slices.Contains(segKeys[vt.VtSegmentID], vt.VtObjectKey) {
					segKeys[vt.VtSegmentID] = append(segKeys[vt.VtSegmentID], vt.VtObjectKey)
				}
			}
			if _, ok := keySeen[vt.VtObjectKey]; !ok {
				keySeen[vt.VtObjectKey] = struct{}{}
				keyOrder = append(keyOrder, vt.VtObjectKey)
			}
		}

		if len(keyOrder) == 0 && len(previouslyDeleted) == 0 {
			outcome = sweepOutcomeSkipped
			return nil
		}

		// Pre-delete ownership and zero-shared-reference verification:
		// Refuse to delete ANY object referenced outside this meeting capture
		// or its bound continuation segments.
		pendingKeys := make([]string, 0, len(keyOrder))
		for _, key := range keyOrder {
			if _, alreadyGone := deletedSet[key]; alreadyGone {
				continue
			}
			if !validAudioObjectKey(key) {
				deleteErr = fmt.Errorf("refusing to delete invalid raw audio object key %q", key)
				break
			}
			extRefs, refErr := q.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
				CaptureSessionID: target.ID,
				ObjectKey:        key,
			})
			if refErr != nil {
				deleteErr = fmt.Errorf("verify zero shared references for %s: %w", key, refErr)
				break
			}
			if extRefs > 0 {
				deleteErr = fmt.Errorf("refusing to delete shared audio object %s (%d external reference(s))", key, extRefs)
				break
			}
			pendingKeys = append(pendingKeys, key)
		}

		// Delete pending objects one by one, recording exact per-object progress
		// so partial multi-object failure never loses track of already-deleted
		// objects or overstates retained counts.
		if deleteErr == nil {
			for _, key := range pendingKeys {
				delCtx, cancel := context.WithTimeout(ctx, audioRetentionDeleteObjectTimeout)
				err := s.deleteAudioObject(delCtx, key)
				cancel()
				if err != nil {
					deleteErr = fmt.Errorf("delete raw audio object %s: %w", key, err)
					break
				}
				deletedSet[key] = struct{}{}
				newlyDeletedKeys = append(newlyDeletedKeys, key)
			}
		}

		allDeletedKeys = make([]string, 0, len(deletedSet))
		for k := range deletedSet {
			allDeletedKeys = append(allDeletedKeys, k)
		}
		slices.Sort(allDeletedKeys)

		// Compute ONLY the exact locked snapshot segments whose audio objects
		// are 100% deleted (never marking a newly appended or still-retained segment).
		fullyDeletedSegIDs = make([]string, 0, len(lockedSegments))
		for _, seg := range lockedSegments {
			if seg.AudioDeletedAt.Valid {
				continue
			}
			keysForSeg := segKeys[seg.ID]
			if len(keysForSeg) == 0 {
				if deleteErr == nil {
					fullyDeletedSegIDs = append(fullyDeletedSegIDs, seg.ID)
				}
				continue
			}
			allGone := true
			for _, k := range keysForSeg {
				if _, ok := deletedSet[k]; !ok {
					allGone = false
					break
				}
			}
			if allGone {
				fullyDeletedSegIDs = append(fullyDeletedSegIDs, seg.ID)
			}
		}

		deletedKeysJSON, encErr := json.Marshal(allDeletedKeys)
		if encErr != nil {
			return encErr
		}
		ts := pgtype.Timestamptz{Time: now.UTC(), Valid: true}

		if deleteErr != nil {
			outcome = sweepOutcomeFailed
			if ctx.Err() != nil {
				// Parent context canceled: roll back this tx and persist
				// partial progress + failure metadata via a bounded detached tx.
				needsDetachedPersist = true
				return deleteErr
			}
			if len(fullyDeletedSegIDs) > 0 {
				if segErr := q.MarkMeetingCaptureSegmentsAudioDeletedByIDs(ctx, store.MarkMeetingCaptureSegmentsAudioDeletedByIDsParams{
					CaptureSessionID: target.ID,
					DeletedAt:        ts,
					SegmentIds:       fullyDeletedSegIDs,
				}); segErr != nil {
					return segErr
				}
			}
			nextRetry := now.UTC().Add(AudioRetentionRetryBackoff(priorAttempts + 1))
			if recErr := q.RecordCaptureAudioDeletionFailure(ctx, store.RecordCaptureAudioDeletionFailureParams{
				CaptureSessionID:  target.ID,
				LastError:         sanitizeAudioDeletionError(deleteErr),
				FailedAt:          ts,
				NextRetryAt:       pgtype.Timestamptz{Time: nextRetry, Valid: true},
				DeletedObjectKeys: deletedKeysJSON,
			}); recErr != nil {
				return recErr
			}
			return nil
		}

		// Every raw audio object in the locked snapshot is confirmed gone.
		if err := q.MarkCaptureAudioDeleted(ctx, store.MarkCaptureAudioDeletedParams{
			CaptureSessionID:  target.ID,
			DeletedAt:         ts,
			DeletedObjectKeys: deletedKeysJSON,
		}); err != nil {
			return err
		}
		if len(fullyDeletedSegIDs) > 0 {
			if err := q.MarkMeetingCaptureSegmentsAudioDeletedByIDs(ctx, store.MarkMeetingCaptureSegmentsAudioDeletedByIDsParams{
				CaptureSessionID: target.ID,
				DeletedAt:        ts,
				SegmentIds:       fullyDeletedSegIDs,
			}); err != nil {
				return err
			}
		}
		outcome = sweepOutcomeDeleted
		return nil
	})

	if txErr != nil && deleteErr == nil && len(newlyDeletedKeys) > 0 {
		// All pending external audio objects were confirmed deleted, then DB
		// commit failed or the caller context canceled. Reconcile durably in a
		// bounded detached transaction so externally deleted raw audio is never
		// left stranded as retained in PostgreSQL.
		reconciled, reconcileErr := s.reconcileAudioDeletionCommittedDetached(ctx, cand.ID, now, priorAttempts+1, txErr, allDeletedKeys)
		if reconciled == sweepOutcomeDeleted && reconcileErr == nil {
			return sweepOutcomeDeleted, nil
		}
		combinedErr := errors.Join(txErr, reconcileErr)
		if s.logger != nil {
			s.logger.Warn("meeting_audio_retention.reconcile_after_delete_failed",
				"capture_session_id", cand.ID,
				"policy", policyForLog,
				"attempts", priorAttempts+1,
				"error", sanitizeAudioDeletionError(combinedErr),
			)
		}
		return sweepOutcomeFailed, combinedErr
	}
	if needsDetachedPersist || (txErr != nil && deleteErr != nil) {
		outcome = sweepOutcomeFailed
		if persistErr := s.persistAudioDeletionFailureDetached(ctx, cand.ID, now, priorAttempts+1, deleteErr, allDeletedKeys, fullyDeletedSegIDs); persistErr != nil {
			deleteErr = errors.Join(deleteErr, fmt.Errorf("persist detached audio deletion failure for %s: %w", cand.ID, persistErr))
		}
		if s.logger != nil {
			s.logger.Warn("meeting_audio_retention.delete_failed",
				"capture_session_id", cand.ID,
				"policy", policyForLog,
				"attempts", priorAttempts+1,
				"error", sanitizeAudioDeletionError(deleteErr),
			)
		}
		return sweepOutcomeFailed, deleteErr
	}
	if txErr != nil {
		return sweepOutcomeFailed, txErr
	}
	if outcome == sweepOutcomeFailed && deleteErr != nil {
		if s.logger != nil {
			s.logger.Warn("meeting_audio_retention.delete_failed",
				"capture_session_id", cand.ID,
				"policy", policyForLog,
				"attempts", priorAttempts+1,
				"error", sanitizeAudioDeletionError(deleteErr),
			)
		}
		return sweepOutcomeFailed, deleteErr
	}
	return outcome, nil
}

func (s *Service) reconcileAudioDeletionCommittedDetached(
	parent context.Context,
	captureID string,
	now time.Time,
	nextAttempt int,
	commitErr error,
	deletedKeys []string,
) (sweepOutcome, error) {
	if parent == nil {
		parent = context.Background()
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(parent), audioRetentionDetachedPersistTimeout)
	defer cancel()

	var resultOutcome = sweepOutcomeFailed
	ts := pgtype.Timestamptz{Time: now.UTC(), Valid: true}
	nextRetry := now.UTC().Add(AudioRetentionRetryBackoff(nextAttempt))
	err := pgx.BeginFunc(persistCtx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		target, err := q.GetAudioRetentionTargetForUpdate(persistCtx, captureID)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && target.AudioDeletedAt.Valid) {
			resultOutcome = sweepOutcomeDeleted
			return nil
		}
		if err != nil {
			return err
		}
		lockedSegments, err := q.ListMeetingCaptureSegmentsForUpdate(persistCtx, store.ListMeetingCaptureSegmentsForUpdateParams{
			TenantID:                target.TenantID,
			MeetingCaptureSessionID: target.ID,
		})
		if err != nil {
			return err
		}
		verifiedTargets, err := q.ListVerifiedCaptureAudioDeletionTargets(persistCtx, target.ID)
		if err != nil {
			return err
		}

		mergedSet := deletedObjectKeySet(target.AudioDeletedObjectKeys)
		for _, k := range deletedKeys {
			if trimmed := strings.TrimSpace(k); trimmed != "" {
				mergedSet[trimmed] = struct{}{}
			}
		}
		mergedKeys := make([]string, 0, len(mergedSet))
		for k := range mergedSet {
			mergedKeys = append(mergedKeys, k)
		}
		slices.Sort(mergedKeys)
		mergedKeysJSON, err := json.Marshal(mergedKeys)
		if err != nil {
			return err
		}

		segKeys := make(map[string][]string)
		allTargetsGone := true
		for _, vt := range verifiedTargets {
			if vt.VtSegmentID != "" && !slices.Contains(segKeys[vt.VtSegmentID], vt.VtObjectKey) {
				segKeys[vt.VtSegmentID] = append(segKeys[vt.VtSegmentID], vt.VtObjectKey)
			}
			if _, ok := mergedSet[vt.VtObjectKey]; !ok {
				allTargetsGone = false
			}
		}

		fullyDeletedSegIDs := make([]string, 0, len(lockedSegments))
		for _, seg := range lockedSegments {
			if seg.AudioDeletedAt.Valid {
				continue
			}
			keysForSeg := segKeys[seg.ID]
			if len(keysForSeg) == 0 {
				if allTargetsGone {
					fullyDeletedSegIDs = append(fullyDeletedSegIDs, seg.ID)
				}
				continue
			}
			segAllGone := true
			for _, k := range keysForSeg {
				if _, ok := mergedSet[k]; !ok {
					segAllGone = false
					break
				}
			}
			if segAllGone {
				fullyDeletedSegIDs = append(fullyDeletedSegIDs, seg.ID)
			}
		}

		if len(fullyDeletedSegIDs) > 0 {
			if err := q.MarkMeetingCaptureSegmentsAudioDeletedByIDs(persistCtx, store.MarkMeetingCaptureSegmentsAudioDeletedByIDsParams{
				CaptureSessionID: target.ID,
				DeletedAt:        ts,
				SegmentIds:       fullyDeletedSegIDs,
			}); err != nil {
				return err
			}
		}
		if allTargetsGone {
			if err := q.MarkCaptureAudioDeleted(persistCtx, store.MarkCaptureAudioDeletedParams{
				CaptureSessionID:  target.ID,
				DeletedAt:         ts,
				DeletedObjectKeys: mergedKeysJSON,
			}); err != nil {
				return err
			}
			resultOutcome = sweepOutcomeDeleted
			return nil
		}
		resultOutcome = sweepOutcomeFailed
		return q.RecordCaptureAudioDeletionFailure(persistCtx, store.RecordCaptureAudioDeletionFailureParams{
			CaptureSessionID:  target.ID,
			LastError:         sanitizeAudioDeletionError(commitErr),
			FailedAt:          ts,
			NextRetryAt:       pgtype.Timestamptz{Time: nextRetry, Valid: true},
			DeletedObjectKeys: mergedKeysJSON,
		})
	})
	if err != nil {
		return sweepOutcomeFailed, fmt.Errorf("reconcile detached audio deletion for %s: %w", captureID, err)
	}
	return resultOutcome, nil
}

func (s *Service) persistAudioDeletionFailureDetached(
	parent context.Context,
	captureID string,
	now time.Time,
	nextAttempt int,
	deleteErr error,
	deletedKeys []string,
	deletedSegmentIDs []string,
) error {
	if parent == nil {
		parent = context.Background()
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(parent), audioRetentionDetachedPersistTimeout)
	defer cancel()
	ts := pgtype.Timestamptz{Time: now.UTC(), Valid: true}
	nextRetry := now.UTC().Add(AudioRetentionRetryBackoff(nextAttempt))
	return pgx.BeginFunc(persistCtx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		var existingRaw []byte
		if err := tx.QueryRow(persistCtx, "SELECT audio_deleted_object_keys FROM public.capture_sessions WHERE id=$1 FOR UPDATE", captureID).Scan(&existingRaw); err != nil {
			return err
		}
		mergedSet := deletedObjectKeySet(existingRaw)
		for _, k := range deletedKeys {
			if trimmed := strings.TrimSpace(k); trimmed != "" {
				mergedSet[trimmed] = struct{}{}
			}
		}
		mergedKeys := make([]string, 0, len(mergedSet))
		for k := range mergedSet {
			mergedKeys = append(mergedKeys, k)
		}
		slices.Sort(mergedKeys)
		deletedKeysJSON, err := json.Marshal(mergedKeys)
		if err != nil {
			return err
		}
		if len(deletedSegmentIDs) > 0 {
			if err := q.MarkMeetingCaptureSegmentsAudioDeletedByIDs(persistCtx, store.MarkMeetingCaptureSegmentsAudioDeletedByIDsParams{
				CaptureSessionID: captureID,
				DeletedAt:        ts,
				SegmentIds:       deletedSegmentIDs,
			}); err != nil {
				return err
			}
		}
		return q.RecordCaptureAudioDeletionFailure(persistCtx, store.RecordCaptureAudioDeletionFailureParams{
			CaptureSessionID:  captureID,
			LastError:         sanitizeAudioDeletionError(deleteErr),
			FailedAt:          ts,
			NextRetryAt:       pgtype.Timestamptz{Time: nextRetry, Valid: true},
			DeletedObjectKeys: deletedKeysJSON,
		})
	})
}

// GetAudioRetentionStatus returns the effective audio retention policy, raw
// audio availability, and any honest deletion failure diagnostics for a meeting.
func (s *Service) GetAudioRetentionStatus(
	ctx context.Context,
	tenantID, ownerActorID, meetingID string,
) (MeetingAudioRetentionStatus, error) {
	capture, err := s.authorizeCapture(ctx, tenantID, ownerActorID, meetingID)
	if err != nil {
		return MeetingAudioRetentionStatus{}, err
	}
	// Evaluate policy strictly against the capture creator/owner — the exact
	// cleanup subject used by SweepAudioRetention — and propagate DB errors.
	policySubjectID := nonEmptyScopeID(capture.CreatedByActorID, ownerActorID)
	policy, err := s.queries.GetActorAudioRetentionPolicy(ctx, store.GetActorAudioRetentionPolicyParams{
		TenantID:     tenantID,
		OwnerActorID: policySubjectID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			policy = AudioRetentionPolicyForever
		} else {
			return MeetingAudioRetentionStatus{}, fmt.Errorf("read audio retention policy: %w", err)
		}
	} else if strings.TrimSpace(policy) == "" {
		policy = AudioRetentionPolicyForever
	}

	segments, err := s.listCaptureSegmentsSummaryTx(ctx, s.queries, ownerActorID, capture)
	if err != nil {
		return MeetingAudioRetentionStatus{}, err
	}
	retainedCount := 0
	for i := range segments {
		if !segments[i].AudioRetained {
			continue
		}
		if s.audioObjectExists != nil {
			exists, checkErr := s.audioObjectExists(ctx, segments[i].AudioObjectKey)
			if checkErr != nil {
				return MeetingAudioRetentionStatus{}, fmt.Errorf("check retained audio object %s: %w", segments[i].AudioObjectKey, checkErr)
			}
			if !exists {
				segments[i].AudioRetained = false
				continue
			}
		}
		retainedCount++
	}

	status := MeetingAudioRetentionStatus{
		MeetingID:              capture.ID,
		Policy:                 policy,
		AudioRetained:          !capture.AudioDeletedAt.Valid && retainedCount > 0,
		AudioDeletionLastError: capture.AudioDeletionLastError.String,
		AudioDeletionAttempts:  int(capture.AudioDeletionAttempts),
		SegmentCount:           len(segments),
		RetainedSegmentCount:   retainedCount,
	}
	if capture.AudioDeletedAt.Valid {
		ts := capture.AudioDeletedAt.Time.UTC()
		status.AudioDeletedAt = &ts
	}
	if capture.AudioDeletionFailedAt.Valid {
		ts := capture.AudioDeletionFailedAt.Time.UTC()
		status.AudioDeletionFailedAt = &ts
	}
	return status, nil
}

// isAudioRetentionCandidateDue checks eligibility and due-window rules.
// Under dont_save, ONLY explicit successful transcript completion qualifies
// (transcript_document_id + transcript_document_version_id present, recovery
// either NULL or succeeded with transcript_recovered_at, never failed recovery,
// and NEVER using quick_notes_state as proof of transcript completion).
func isAudioRetentionCandidateDue(cand store.ListAudioRetentionCandidatesRow, now time.Time) bool {
	return evaluateAudioRetentionDue(
		cand.Status,
		cand.AudioRetentionPolicy,
		cand.TranscriptDocumentID.Valid && cand.TranscriptDocumentVersionID.Valid,
		cand.TranscriptRecoveryStatus,
		cand.TranscriptRecoveredAt.Valid,
		cand.AudioCompletedAt,
		false,
		false,
		now,
	)
}

func isLockedAudioRetentionTargetDue(
	target store.GetAudioRetentionTargetForUpdateRow,
	segments []store.MeetingCaptureSegment,
	now time.Time,
) bool {
	hasActiveSeg := false
	hasNonFinalizedSeg := false
	for _, seg := range segments {
		if seg.Status == "recording" || seg.Status == "finalizing" {
			hasActiveSeg = true
		}
		if seg.Status != "finalized" {
			hasNonFinalizedSeg = true
		}
	}
	return evaluateAudioRetentionDue(
		target.Status,
		target.AudioRetentionPolicy,
		target.TranscriptDocumentID.Valid && target.TranscriptDocumentVersionID.Valid,
		target.TranscriptRecoveryStatus,
		target.TranscriptRecoveredAt.Valid,
		target.AudioCompletedAt,
		hasActiveSeg,
		hasNonFinalizedSeg,
		now,
	)
}

func evaluateAudioRetentionDue(
	status string,
	policy string,
	hasCompletedTranscriptDoc bool,
	recoveryStatus pgtype.Text,
	hasRecoveredAt bool,
	audioCompletedAt pgtype.Timestamptz,
	hasActiveSegment bool,
	hasNonFinalizedSegment bool,
	now time.Time,
) bool {
	if status != "finalized" || hasActiveSegment {
		return false
	}
	window, enabled := AudioRetentionWindow(policy)
	if !enabled {
		return false
	}
	if policy == AudioRetentionPolicyDontSave {
		if !hasCompletedTranscriptDoc || hasNonFinalizedSegment {
			return false
		}
		if recoveryStatus.Valid {
			// Failed, pending, or running archive recovery MUST NEVER trigger
			// dont_save raw-audio deletion.
			return recoveryStatus.String == "succeeded" && hasRecoveredAt
		}
		return true
	}
	if recoveryStatus.Valid &&
		recoveryStatus.String != "succeeded" &&
		recoveryStatus.String != "failed" {
		return false
	}
	if !audioCompletedAt.Valid {
		return false
	}
	return !now.UTC().Before(audioCompletedAt.Time.UTC().Add(window))
}

func decodeDeletedObjectKeys(raw []byte) []string {
	if len(raw) == 0 {
		return nil
	}
	var keys []string
	if err := json.Unmarshal(raw, &keys); err != nil {
		return nil
	}
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		trimmed := strings.TrimSpace(k)
		if trimmed != "" && !slices.Contains(out, trimmed) {
			out = append(out, trimmed)
		}
	}
	return out
}

func deletedObjectKeySet(raw []byte) map[string]struct{} {
	keys := decodeDeletedObjectKeys(raw)
	set := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		set[k] = struct{}{}
	}
	return set
}

func sanitizeAudioDeletionError(err error) string {
	if err == nil {
		return ""
	}
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) {
			return ' '
		}
		return r
	}, err.Error())
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if cleaned == "" {
		return "audio deletion failed"
	}
	return clipMeetingRunes(cleaned, maxAudioDeletionErrorRunes)
}

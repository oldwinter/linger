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
	DefaultAudioRetentionSweepBatch      = 200
	maxAudioDeletionErrorRunes           = 400
	audioRetentionDeleteObjectTimeout    = 15 * time.Second
	audioRetentionDetachedPersistTimeout = 5 * time.Second
	audioRetentionBaseRetryBackoff       = 15 * time.Minute
	audioRetentionMaxRetryBackoff        = 24 * time.Hour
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

// SetAudioRetentionBeforeReconcileHookForTest installs a deterministic test hook
// invoked right after the original sweep transaction rolls back (releasing locks)
// and before detached reconciliation acquires locks.
func SetAudioRetentionBeforeReconcileHookForTest(s *Service, fn func(captureID string)) {
	s.audioRetentionBeforeReconcileHook = fn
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
// meetings whose creator enabled a non-'forever' audio_retention_policy,
// deleting ONLY creator-owned raw audio objects while preserving memo_markdown,
// AI summary, transcripts, and other creators' continuation sources untouched.
func (s *Service) SweepAudioRetention(ctx context.Context) (AudioRetentionSweepReport, error) {
	return s.SweepAudioRetentionAt(ctx, time.Now().UTC())
}

// SweepAudioRetentionAt runs the independent audio retention sweeper at an
// explicit timestamp (for deterministic tests and scheduled sweeps).
func (s *Service) SweepAudioRetentionAt(ctx context.Context, now time.Time) (AudioRetentionSweepReport, error) {
	if s == nil || s.pool == nil || s.queries == nil || s.deleteAudioObject == nil {
		return AudioRetentionSweepReport{}, nil
	}
	nowUTC := now.UTC()
	staleBefore := pgtype.Timestamptz{Time: nowUTC.Add(-DefaultActiveCaptureSegmentTTL), Valid: true}
	candidates, err := s.queries.ListAudioRetentionCandidates(ctx, store.ListAudioRetentionCandidatesParams{
		StaleBefore: staleBefore,
		Now:         pgtype.Timestamptz{Time: nowUTC, Valid: true},
		LimitRows:   DefaultAudioRetentionSweepBatch,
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
		origSegSnapshot      map[string]audioRetentionSegmentSnapshot
		needsDetachedPersist bool
	)

	txErr := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		newlyDeletedKeys = nil
		origSegSnapshot = nil
		q := s.queries.WithTx(tx)

		// Lock order: (1) per-(tenant, account) voice policy advisory lock
		// (shared with voice.Service.UpdateVoiceSettings & agentpackage),
		// (2) capture row, (3) meeting_capture_segments rows.
		if cand.CreatorAccountID.Valid && strings.TrimSpace(cand.CreatorAccountID.String) != "" {
			if lockErr := q.AcquireAdvisoryTransactionLock(ctx, audioRetentionPolicyLockKey(cand.TenantID, cand.CreatorAccountID.String)); lockErr != nil {
				return lockErr
			}
		}
		target, err := q.GetAudioRetentionTargetForUpdate(ctx, store.GetAudioRetentionTargetForUpdateParams{
			StaleBefore:      pgtype.Timestamptz{Time: now.UTC().Add(-DefaultActiveCaptureSegmentTTL), Valid: true},
			CaptureSessionID: cand.ID,
		})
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
		if hasReclaimableActiveSegment(lockedSegments, target.CreatedByActorID, now, false) {
			if err := reclaimBlockingActiveSegmentsTx(ctx, q, target.TenantID, target.ID, target.CreatedByActorID, now, false); err != nil {
				return fmt.Errorf("reclaim stale capture segments for %s: %w", target.ID, err)
			}
			lockedSegments, err = q.ListMeetingCaptureSegmentsForUpdate(ctx, store.ListMeetingCaptureSegmentsForUpdateParams{
				TenantID:                target.TenantID,
				MeetingCaptureSessionID: target.ID,
			})
			if err != nil {
				return fmt.Errorf("re-lock capture segments for %s: %w", target.ID, err)
			}
		}

		// Snapshot original locked segments BEFORE any external delete or lock release
		// so detached reconciliation can never falsely mark newly started segments deleted.
		origSegSnapshot = snapshotAudioRetentionSegments(lockedSegments)

		if target.AudioDeletedAt.Valid || !isLockedAudioRetentionTargetDue(target, lockedSegments, now) {
			outcome = sweepOutcomeSkipped
			return nil
		}

		// Strictly creator-owned deletion targets: independent continuation
		// source captures and other creators' room-shared documents retain their
		// own ownership and retention policy and are NEVER included here.
		verifiedTargets, err := q.ListVerifiedCaptureAudioDeletionTargets(ctx, target.ID)
		if err != nil {
			return fmt.Errorf("list verified audio deletion targets for %s: %w", target.ID, err)
		}

		previouslyDeleted := decodeDeletedObjectKeys(target.AudioDeletedObjectKeys)
		deletedSet := make(map[string]struct{}, len(previouslyDeleted)+len(verifiedTargets))
		for _, k := range previouslyDeleted {
			deletedSet[k] = struct{}{}
		}

		keyOrder, segKeys := indexVerifiedDeletionTargets(verifiedTargets)
		if len(keyOrder) == 0 && len(previouslyDeleted) == 0 {
			outcome = sweepOutcomeSkipped
			return nil
		}

		pendingKeys := make([]string, 0, len(keyOrder))
		for _, key := range keyOrder {
			if _, alreadyGone := deletedSet[key]; alreadyGone {
				continue
			}
			if !validAudioObjectKey(key) {
				deleteErr = fmt.Errorf("refusing to delete invalid raw audio object key %q", key)
				break
			}
			extRefs, refErr := q.CheckCaptureOwnedAudioExternalReferenceCount(ctx, store.CheckCaptureOwnedAudioExternalReferenceCountParams{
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

		allDeletedKeys = sortedKeySlice(deletedSet)
		// Mark ONLY locked snapshot segments that had creator-owned deletion
		// targets AND whose owned keys are 100% deleted (never touching segments
		// backed by an independent continuation capture or another creator's doc).
		fullyDeletedSegIDs = computeFullyDeletedOwnedSegmentIDs(lockedSegments, segKeys, deletedSet)

		deletedKeysJSON, encErr := json.Marshal(allDeletedKeys)
		if encErr != nil {
			return encErr
		}
		ts := pgtype.Timestamptz{Time: now.UTC(), Valid: true}

		if deleteErr != nil {
			outcome = sweepOutcomeFailed
			if ctx.Err() != nil {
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
			return q.RecordCaptureAudioDeletionFailure(ctx, store.RecordCaptureAudioDeletionFailureParams{
				CaptureSessionID:  target.ID,
				LastError:         sanitizeAudioDeletionError(deleteErr),
				FailedAt:          ts,
				NextRetryAt:       pgtype.Timestamptz{Time: nextRetry, Valid: true},
				DeletedObjectKeys: deletedKeysJSON,
			})
		}

		if err := markCaptureAndOwnedSegmentsDeletedTx(ctx, q, target.ID, ts, deletedKeysJSON, fullyDeletedSegIDs); err != nil {
			return err
		}
		outcome = sweepOutcomeDeleted
		return nil
	})

	if txErr != nil && deleteErr == nil && len(newlyDeletedKeys) > 0 {
		if s.audioRetentionBeforeReconcileHook != nil {
			s.audioRetentionBeforeReconcileHook(cand.ID)
		}
		reconciled, reconcileErr := s.reconcileAudioDeletionCommittedDetached(
			ctx, cand.TenantID, cand.CreatorAccountID.String, cand.ID, now, priorAttempts+1, txErr, allDeletedKeys, origSegSnapshot,
		)
		if reconciled == sweepOutcomeDeleted && reconcileErr == nil {
			if syncErr := s.syncLinkedContinuationSegmentsAudioDeletedDetached(ctx, cand.TenantID, cand.ID, now); syncErr != nil {
				s.logAudioRetentionFailure(cand.ID, policyForLog, priorAttempts+1, syncErr)
				return sweepOutcomeFailed, fmt.Errorf("sync linked continuation segments after reconcile for %s: %w", cand.ID, syncErr)
			}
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
		if persistErr := s.persistAudioDeletionFailureDetached(
			ctx, cand.TenantID, cand.CreatorAccountID.String, cand.ID, now, priorAttempts+1, deleteErr, allDeletedKeys, fullyDeletedSegIDs,
		); persistErr != nil {
			deleteErr = errors.Join(deleteErr, fmt.Errorf("persist detached audio deletion failure for %s: %w", cand.ID, persistErr))
		}
		s.logAudioRetentionFailure(cand.ID, policyForLog, priorAttempts+1, deleteErr)
		return sweepOutcomeFailed, deleteErr
	}
	if txErr != nil {
		return sweepOutcomeFailed, txErr
	}
	if outcome == sweepOutcomeDeleted {
		if syncErr := s.syncLinkedContinuationSegmentsAudioDeletedDetached(ctx, cand.TenantID, cand.ID, now); syncErr != nil {
			s.logAudioRetentionFailure(cand.ID, policyForLog, priorAttempts+1, syncErr)
			return sweepOutcomeFailed, fmt.Errorf("sync linked continuation segments for %s: %w", cand.ID, syncErr)
		}
	}
	if outcome == sweepOutcomeFailed && deleteErr != nil {
		s.logAudioRetentionFailure(cand.ID, policyForLog, priorAttempts+1, deleteErr)
		return sweepOutcomeFailed, deleteErr
	}
	return outcome, nil
}

func (s *Service) logAudioRetentionFailure(captureID, policy string, attempts int, err error) {
	if s.logger == nil {
		return
	}
	s.logger.Warn("meeting_audio_retention.delete_failed",
		"capture_session_id", captureID,
		"policy", policy,
		"attempts", attempts,
		"error", sanitizeAudioDeletionError(err),
	)
}

func markCaptureAndOwnedSegmentsDeletedTx(
	ctx context.Context,
	q *store.Queries,
	captureID string,
	ts pgtype.Timestamptz,
	deletedKeysJSON []byte,
	fullyDeletedSegIDs []string,
) error {
	if err := q.MarkCaptureAudioDeleted(ctx, store.MarkCaptureAudioDeletedParams{
		CaptureSessionID:  captureID,
		DeletedAt:         ts,
		DeletedObjectKeys: deletedKeysJSON,
	}); err != nil {
		return err
	}
	if len(fullyDeletedSegIDs) > 0 {
		return q.MarkMeetingCaptureSegmentsAudioDeletedByIDs(ctx, store.MarkMeetingCaptureSegmentsAudioDeletedByIDsParams{
			CaptureSessionID: captureID,
			DeletedAt:        ts,
			SegmentIds:       fullyDeletedSegIDs,
		})
	}
	return nil
}

func (s *Service) reconcileAudioDeletionCommittedDetached(
	parent context.Context,
	tenantID, creatorAccountID, captureID string,
	now time.Time,
	nextAttempt int,
	commitErr error,
	deletedKeys []string,
	origSegSnapshot map[string]audioRetentionSegmentSnapshot,
) (sweepOutcome, error) {
	if parent == nil {
		parent = context.Background()
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(parent), audioRetentionDetachedPersistTimeout)
	defer cancel()

	resultOutcome := sweepOutcomeFailed
	ts := pgtype.Timestamptz{Time: now.UTC(), Valid: true}
	nextRetry := now.UTC().Add(AudioRetentionRetryBackoff(nextAttempt))
	err := pgx.BeginFunc(persistCtx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if strings.TrimSpace(creatorAccountID) != "" {
			if lockErr := q.AcquireAdvisoryTransactionLock(persistCtx, audioRetentionPolicyLockKey(tenantID, creatorAccountID)); lockErr != nil {
				return lockErr
			}
		}
		target, err := q.GetAudioRetentionTargetForUpdate(persistCtx, store.GetAudioRetentionTargetForUpdateParams{
			StaleBefore:      pgtype.Timestamptz{Time: now.UTC().Add(-DefaultActiveCaptureSegmentTTL), Valid: true},
			CaptureSessionID: captureID,
		})
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && target.AudioDeletedAt.Valid) {
			resultOutcome = sweepOutcomeDeleted
			return nil
		}
		if err != nil {
			return err
		}
		currentSegments, err := q.ListMeetingCaptureSegmentsForUpdate(persistCtx, store.ListMeetingCaptureSegmentsForUpdateParams{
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

		mergedSet := mergeDeletedKeySets(target.AudioDeletedObjectKeys, deletedKeys)
		mergedKeysJSON, err := json.Marshal(sortedKeySlice(mergedSet))
		if err != nil {
			return err
		}

		_, segKeys := indexVerifiedDeletionTargets(verifiedTargets)
		allTargetsGone := true
		for _, vt := range verifiedTargets {
			if _, ok := mergedSet[vt.VtObjectKey]; !ok {
				allTargetsGone = false
				break
			}
		}

		// Compare current locked segments against the pre-rollback snapshot:
		// NEVER mark a newly added, active, or mutated segment deleted, and if
		// any new/active/mutated segment exists, record partial progress ONLY
		// without declaring the whole meeting audio deleted.
		hasNewOrActiveSegment := target.HasActiveReferencingSegment
		unmodifiedOriginalSegs := make([]store.MeetingCaptureSegment, 0, len(currentSegments))
		for _, seg := range currentSegments {
			if seg.Status == "recording" || seg.Status == "finalizing" {
				if seg.OwnerActorID == target.CreatedByActorID && !isActiveSegmentExpired(seg, now) {
					hasNewOrActiveSegment = true
				}
				continue
			}
			snap, existed := origSegSnapshot[seg.ID]
			if !existed || !segmentMatchesAudioRetentionSnapshot(seg, snap) {
				hasNewOrActiveSegment = true
				continue
			}
			unmodifiedOriginalSegs = append(unmodifiedOriginalSegs, seg)
		}

		reconcileDeletedSegIDs := computeFullyDeletedOwnedSegmentIDs(unmodifiedOriginalSegs, segKeys, mergedSet)
		if allTargetsGone && !hasNewOrActiveSegment {
			if err := markCaptureAndOwnedSegmentsDeletedTx(persistCtx, q, target.ID, ts, mergedKeysJSON, reconcileDeletedSegIDs); err != nil {
				return err
			}
			resultOutcome = sweepOutcomeDeleted
			return nil
		}

		if len(reconcileDeletedSegIDs) > 0 {
			if err := q.MarkMeetingCaptureSegmentsAudioDeletedByIDs(persistCtx, store.MarkMeetingCaptureSegmentsAudioDeletedByIDsParams{
				CaptureSessionID: target.ID,
				DeletedAt:        ts,
				SegmentIds:       reconcileDeletedSegIDs,
			}); err != nil {
				return err
			}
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
	tenantID, creatorAccountID, captureID string,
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
		if strings.TrimSpace(creatorAccountID) != "" {
			if lockErr := q.AcquireAdvisoryTransactionLock(persistCtx, audioRetentionPolicyLockKey(tenantID, creatorAccountID)); lockErr != nil {
				return lockErr
			}
		}
		var existingRaw []byte
		if err := tx.QueryRow(persistCtx, "SELECT audio_deleted_object_keys FROM public.capture_sessions WHERE id=$1 FOR UPDATE", captureID).Scan(&existingRaw); err != nil {
			return err
		}
		mergedKeysJSON, err := json.Marshal(sortedKeySlice(mergeDeletedKeySets(existingRaw, deletedKeys)))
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
			DeletedObjectKeys: mergedKeysJSON,
		})
	})
}

// GetAudioRetentionStatus returns the effective audio retention policy, raw
// audio availability, and honest deletion failure diagnostics for a meeting.
func (s *Service) GetAudioRetentionStatus(
	ctx context.Context,
	tenantID, ownerActorID, meetingID string,
) (MeetingAudioRetentionStatus, error) {
	capture, err := s.authorizeLifecycleCapture(ctx, tenantID, ownerActorID, meetingID)
	if err != nil {
		return MeetingAudioRetentionStatus{}, err
	}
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
		AudioRetained:          retainedCount > 0,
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

func indexVerifiedDeletionTargets(verifiedTargets []store.ListVerifiedCaptureAudioDeletionTargetsRow) ([]string, map[string][]string) {
	keyOrder := make([]string, 0, len(verifiedTargets))
	keySeen := make(map[string]struct{}, len(verifiedTargets))
	segKeys := make(map[string][]string)
	for _, vt := range verifiedTargets {
		if vt.VtSegmentID != "" && !slices.Contains(segKeys[vt.VtSegmentID], vt.VtObjectKey) {
			segKeys[vt.VtSegmentID] = append(segKeys[vt.VtSegmentID], vt.VtObjectKey)
		}
		if _, ok := keySeen[vt.VtObjectKey]; !ok {
			keySeen[vt.VtObjectKey] = struct{}{}
			keyOrder = append(keyOrder, vt.VtObjectKey)
		}
	}
	return keyOrder, segKeys
}

func computeFullyDeletedOwnedSegmentIDs(
	segments []store.MeetingCaptureSegment,
	segKeys map[string][]string,
	deletedSet map[string]struct{},
) []string {
	out := make([]string, 0, len(segments))
	for _, seg := range segments {
		if seg.AudioDeletedAt.Valid {
			continue
		}
		keysForSeg := segKeys[seg.ID]
		// Only mark segments whose creator-owned deletion targets were
		// explicitly verified and 100% deleted; never mark segments pointing
		// to independent continuation captures or other creators' documents.
		if len(keysForSeg) == 0 {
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
			out = append(out, seg.ID)
		}
	}
	return out
}

func mergeDeletedKeySets(existingRaw []byte, extraKeys []string) map[string]struct{} {
	merged := deletedObjectKeySet(existingRaw)
	for _, k := range extraKeys {
		if trimmed := strings.TrimSpace(k); trimmed != "" {
			merged[trimmed] = struct{}{}
		}
	}
	return merged
}

func sortedKeySlice(set map[string]struct{}) []string {
	keys := make([]string, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

func isLockedAudioRetentionTargetDue(
	target store.GetAudioRetentionTargetForUpdateRow,
	segments []store.MeetingCaptureSegment,
	now time.Time,
) bool {
	hasActiveSeg := target.HasActiveReferencingSegment
	hasNonFinalizedSeg := false
	for _, seg := range segments {
		if target.CreatedByActorID != "" && seg.OwnerActorID != "" && seg.OwnerActorID != target.CreatedByActorID {
			continue
		}
		if seg.Status == "recording" || seg.Status == "finalizing" {
			if !isActiveSegmentExpired(seg, now) {
				hasActiveSeg = true
				hasNonFinalizedSeg = true
			}
			continue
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

// Move capture segment summary builders (shared by GetAudioRetentionStatus,
// ExportMeetingAudioClip, and ResumeMeetingCapture) cleanly into audio_retention.go.
func (s *Service) listCaptureSegmentsSummaryTx(
	ctx context.Context,
	q *store.Queries,
	requesterActorID string,
	capture store.AuthorizeMeetingLifecycleCaptureRow,
) ([]CaptureSegmentSummary, error) {
	rows, err := q.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
		TenantID:                capture.TenantID,
		MeetingCaptureSessionID: capture.ID,
	})
	if err != nil {
		return nil, fmt.Errorf("list meeting capture segments: %w", err)
	}
	outputs, outErr := q.ListCaptureMediaOutputsForMeeting(ctx, capture.ID)
	if outErr != nil {
		return nil, fmt.Errorf("list base capture media outputs: %w", outErr)
	}
	deletedKeys := deletedObjectKeySet(capture.AudioDeletedObjectKeys)
	baseDuration := computeBaseSegmentDurationFromRows(capture, outputs, rows)
	baseDocID := capture.SourceAudioDocumentID.String
	baseVerID := capture.SourceAudioDocumentVersionID.String
	if baseDocID == "" {
		baseDocID = capture.DocumentID.String
		baseVerID = capture.DocumentVersionID.String
	}

	seg0Ref, seg0OK, seg0Err := s.resolveSingleCaptureAudioRefTx(
		ctx, q, capture.TenantID, capture.ID,
		pgTextAdapter{s: capture.SourceAudioDocumentVersionID.String, valid: capture.SourceAudioDocumentVersionID.Valid},
		pgTextAdapter{s: capture.DocumentVersionID.String, valid: capture.DocumentVersionID.Valid},
		pgTextAdapter{s: capture.TranscriptDocumentVersionID.String, valid: capture.TranscriptDocumentVersionID.Valid},
		deletedKeys,
	)
	if seg0Err != nil {
		return nil, seg0Err
	}

	baseObjectKey, baseFilename, baseMediaType := "", "", ""
	if seg0OK {
		baseObjectKey, baseFilename, baseMediaType = seg0Ref.ObjectKey, seg0Ref.Filename, seg0Ref.MediaType
		for _, out := range outputs {
			if out.ObjectKey == seg0Ref.ObjectKey && isVerifiedAudioOutput(out) {
				if out.DocumentID.Valid {
					baseDocID = out.DocumentID.String
				}
				if out.DocumentVersionID.Valid {
					baseVerID = out.DocumentVersionID.String
				}
				break
			}
		}
	}

	var baseDeletedAt *time.Time
	if capture.AudioDeletedAt.Valid {
		ts := capture.AudioDeletedAt.Time.UTC()
		baseDeletedAt = &ts
	}
	baseEnded := capture.UpdatedAt.Time.UTC()
	summary := []CaptureSegmentSummary{{
		SegmentID:        capture.ID + ":segment-0",
		SegmentIndex:     0,
		Status:           capture.Status,
		TimelineOffsetMS: 0,
		DurationMS:       baseDuration,
		AudioRetained:    baseDeletedAt == nil && seg0OK && validAudioObjectKey(baseObjectKey),
		AudioObjectKey:   baseObjectKey,
		AudioDocumentID:  baseDocID,
		AudioVersionID:   baseVerID,
		AudioFilename:    baseFilename,
		AudioMediaType:   baseMediaType,
		AudioDeletedAt:   baseDeletedAt,
		StartedAt:        capture.CreatedAt.Time.UTC(),
		EndedAt:          &baseEnded,
	}}
	for _, row := range rows {
		var segEntries []StoredSegment
		_ = json.Unmarshal(row.TranscriptSegments, &segEntries)
		segRef, resolution, segErr := s.resolveContinuationSegmentAudioRefTx(ctx, q, requesterActorID, capture, row, deletedKeys)
		if segErr != nil {
			return nil, segErr
		}
		summary = append(summary, captureSegmentSummaryFromRow(row, len(segEntries), segRef, resolution))
	}
	return summary, nil
}

// captureSegmentSummaryFromRow projects a continuation segment row strictly
// according to requester visibility: unauthorized sources have ALL source
// metadata (object key, document ID, version ID, filename, media type) redacted.
func captureSegmentSummaryFromRow(
	row store.MeetingCaptureSegment,
	transcriptEntries int,
	resolved RetainedAudioSegmentRef,
	resolution continuationAudioResolution,
) CaptureSegmentSummary {
	item := CaptureSegmentSummary{
		SegmentID:         row.ID,
		SegmentIndex:      int(row.SegmentIndex),
		Status:            row.Status,
		TimelineOffsetMS:  row.TimelineOffsetMs,
		DurationMS:        row.DurationMs,
		StartedAt:         row.StartedAt.Time.UTC(),
		TranscriptEntries: transcriptEntries,
	}
	if row.EndedAt.Valid {
		ts := row.EndedAt.Time.UTC()
		item.EndedAt = &ts
	}
	switch resolution {
	case continuationAudioRetained:
		if !row.AudioDeletedAt.Valid && validAudioObjectKey(resolved.ObjectKey) {
			item.AudioRetained = true
			item.AudioObjectKey = resolved.ObjectKey
			item.AudioDocumentID = firstNonEmptyString(resolved.DocumentID, row.AudioDocumentID.String)
			item.AudioVersionID = firstNonEmptyString(resolved.DocumentVersionID, row.AudioDocumentVersionID.String)
			item.AudioFilename = firstNonEmptyString(resolved.Filename, row.AudioFilename.String)
			item.AudioMediaType = resolved.MediaType
		}
	case continuationAudioDeleted:
		item.AudioDocumentID = firstNonEmptyString(resolved.DocumentID, row.AudioDocumentID.String)
		item.AudioVersionID = firstNonEmptyString(resolved.DocumentVersionID, row.AudioDocumentVersionID.String)
		item.AudioFilename = firstNonEmptyString(resolved.Filename, row.AudioFilename.String)
		if row.AudioDeletedAt.Valid {
			ts := row.AudioDeletedAt.Time.UTC()
			item.AudioDeletedAt = &ts
		}
	case continuationAudioUnauthorized, continuationAudioNone:
		// Redact ALL private source metadata for unauthorized or absent sources.
	}
	return item
}

func firstNonEmptyString(primary, fallback string) string {
	if strings.TrimSpace(primary) != "" {
		return strings.TrimSpace(primary)
	}
	return strings.TrimSpace(fallback)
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

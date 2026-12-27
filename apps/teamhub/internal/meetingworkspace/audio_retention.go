package meetingworkspace

import (
	"context"
	"errors"
	"fmt"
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
	candidates, err := s.queries.ListAudioRetentionCandidates(ctx, DefaultAudioRetentionSweepBatch)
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
		if !isAudioRetentionCandidateDue(cand, now) {
			report.Skipped++
			continue
		}

		objectKeys, keyErr := s.queries.ListCaptureRetainedAudioObjectKeys(ctx, cand.ID)
		if keyErr != nil {
			report.Failed++
			failures = append(failures, fmt.Errorf("list audio objects for %s: %w", cand.ID, keyErr))
			continue
		}
		if len(objectKeys) == 0 {
			report.Skipped++
			continue
		}

		// Delete every raw audio object FIRST. If ANY deletion fails, we MUST
		// NOT set audio_deleted_at and MUST persist an honest failure record
		// so UI can notify the user and the next sweep retries cleanly.
		var deleteErr error
		for _, objectKey := range objectKeys {
			if err := s.deleteAudioObject(ctx, objectKey); err != nil {
				deleteErr = fmt.Errorf("delete raw audio object %s: %w", objectKey, err)
				break
			}
		}
		if deleteErr != nil {
			report.Failed++
			safeErr := sanitizeAudioDeletionError(deleteErr)
			if recErr := s.queries.RecordCaptureAudioDeletionFailure(ctx, store.RecordCaptureAudioDeletionFailureParams{
				CaptureSessionID: cand.ID,
				LastError:        safeErr,
				FailedAt:         pgtype.Timestamptz{Time: now.UTC(), Valid: true},
			}); recErr != nil {
				failures = append(failures, fmt.Errorf("record audio deletion failure for %s: %w", cand.ID, recErr))
			}
			if s.logger != nil {
				s.logger.Warn("meeting_audio_retention.delete_failed",
					"capture_session_id", cand.ID,
					"policy", cand.AudioRetentionPolicy,
					"attempts", cand.AudioDeletionAttempts+1,
					"error", safeErr,
				)
			}
			failures = append(failures, deleteErr)
			continue
		}

		// Every raw audio object is confirmed gone. Persist audio_deleted_at
		// atomically without touching memo_markdown, quick_notes, or transcripts.
		markErr := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			q := s.queries.WithTx(tx)
			ts := pgtype.Timestamptz{Time: now.UTC(), Valid: true}
			if err := q.MarkCaptureAudioDeleted(ctx, store.MarkCaptureAudioDeletedParams{
				CaptureSessionID: cand.ID,
				DeletedAt:        ts,
			}); err != nil {
				return err
			}
			return q.MarkMeetingCaptureSegmentsAudioDeleted(ctx, store.MarkMeetingCaptureSegmentsAudioDeletedParams{
				CaptureSessionID: cand.ID,
				DeletedAt:        ts,
			})
		})
		if markErr != nil {
			report.Failed++
			failures = append(failures, fmt.Errorf("mark audio deleted for %s: %w", cand.ID, markErr))
			continue
		}
		report.Deleted++
	}
	return report, errors.Join(failures...)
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
	policy, err := s.queries.GetActorAudioRetentionPolicy(ctx, store.GetActorAudioRetentionPolicyParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || strings.TrimSpace(policy) == "" {
		policy = AudioRetentionPolicyForever
	} else if err != nil {
		return MeetingAudioRetentionStatus{}, fmt.Errorf("read audio retention policy: %w", err)
	}

	segments, err := s.listCaptureSegmentsSummaryTx(ctx, s.queries, capture)
	if err != nil {
		return MeetingAudioRetentionStatus{}, err
	}
	retainedCount := 0
	for _, seg := range segments {
		if seg.AudioRetained {
			retainedCount++
		}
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

func isAudioRetentionCandidateDue(cand store.ListAudioRetentionCandidatesRow, now time.Time) bool {
	if cand.Status != "finalized" {
		return false
	}
	if cand.TranscriptRecoveryStatus.Valid &&
		cand.TranscriptRecoveryStatus.String != "succeeded" &&
		cand.TranscriptRecoveryStatus.String != "failed" {
		return false
	}
	window, enabled := AudioRetentionWindow(cand.AudioRetentionPolicy)
	if !enabled {
		return false
	}
	if cand.AudioRetentionPolicy == AudioRetentionPolicyDontSave {
		// Never delete raw audio under dont_save until transcription and
		// completion have cleanly settled.
		transcriptionSettled := cand.TranscriptDocumentID.Valid ||
			cand.TranscriptRecoveredAt.Valid ||
			(cand.QuickNotesState.Valid && (cand.QuickNotesState.String == "ready" || cand.QuickNotesState.String == "failed"))
		return transcriptionSettled
	}
	if !cand.AudioCompletedAt.Valid {
		return false
	}
	return !now.UTC().Before(cand.AudioCompletedAt.Time.UTC().Add(window))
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

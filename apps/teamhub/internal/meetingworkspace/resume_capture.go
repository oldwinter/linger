package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxContinuationTranscriptSegments bounds utterances merged in one resumed capture segment.
	MaxContinuationTranscriptSegments = 5_000
)

var (
	canonicalASRSpeakerPattern = regexp.MustCompile(`^spk_[1-9][0-9]*$`)
	audioObjectKeyPattern      = regexp.MustCompile(`^object_[a-f0-9]{32}$`)
	sha256HexPattern           = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func validAudioObjectKey(key string) bool {
	return audioObjectKeyPattern.MatchString(strings.TrimSpace(key))
}

func isAudioMediaType(mt string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(mt)), "audio/")
}

// ContinuationTranscriptUtterance describes one ASR utterance captured during a
// resumed capture segment (segment-local millisecond offsets).
type ContinuationTranscriptUtterance struct {
	StartOffsetMS int64  `json:"start_offset_ms"`
	EndOffsetMS   int64  `json:"end_offset_ms"`
	SpeakerID     string `json:"speaker_id,omitempty"`
	Text          string `json:"text"`
}

// ContinuationAudioMetadata holds immutable audio file metadata for one
// resumed capture segment. Audio object keys are ALWAYS derived server-side
// from an authorized continuation_capture_session_id or audio_document_version_id;
// raw unverified caller-supplied object keys are rejected fail-closed.
type ContinuationAudioMetadata struct {
	ObjectKey         string `json:"audio_object_key,omitempty"`
	DocumentID        string `json:"audio_document_id,omitempty"`
	DocumentVersionID string `json:"audio_document_version_id,omitempty"`
	Filename          string `json:"audio_filename,omitempty"`
	MediaType         string `json:"audio_media_type,omitempty"`
	SizeBytes         int64  `json:"audio_size_bytes,omitempty"`
	SHA256            string `json:"audio_sha256,omitempty"`
	DurationMS        int64  `json:"duration_ms,omitempty"`
}

// CaptureSegmentSummary describes one immutable audio/capture segment belonging
// to a meeting (segment_index=0 for the original recording, 1..N for resumed segments).
type CaptureSegmentSummary struct {
	SegmentID         string     `json:"segment_id"`
	SegmentIndex      int        `json:"segment_index"`
	Status            string     `json:"status"`
	TimelineOffsetMS  int64      `json:"timeline_offset_ms"`
	DurationMS        int64      `json:"duration_ms"`
	AudioRetained     bool       `json:"audio_retained"`
	AudioObjectKey    string     `json:"audio_object_key,omitempty"`
	AudioDocumentID   string     `json:"audio_document_id,omitempty"`
	AudioVersionID    string     `json:"audio_document_version_id,omitempty"`
	AudioFilename     string     `json:"audio_filename,omitempty"`
	AudioDeletedAt    *time.Time `json:"audio_deleted_at,omitempty"`
	StartedAt         time.Time  `json:"started_at"`
	EndedAt           *time.Time `json:"ended_at,omitempty"`
	TranscriptEntries int        `json:"transcript_entries"`
}

// ResumeCaptureInput starts (or immediately completes) a continuation capture
// segment on an existing finalized, non-archived meeting.
type ResumeCaptureInput struct {
	AccountID                    string
	TenantID                     string
	OwnerActorID                 string
	MeetingID                    string
	IdempotencyKey               string
	ContinuationCaptureSessionID string
	Complete                     bool
	Audio                        ContinuationAudioMetadata
	TranscriptSegments           []ContinuationTranscriptUtterance
}

// CompleteResumedSegmentInput finalizes an active resumed capture segment and
// merges its audio metadata and transcript chronologically into the meeting.
type CompleteResumedSegmentInput struct {
	AccountID                    string
	TenantID                     string
	OwnerActorID                 string
	MeetingID                    string
	SegmentID                    string
	IdempotencyKey               string
	ContinuationCaptureSessionID string
	Audio                        ContinuationAudioMetadata
	TranscriptSegments           []ContinuationTranscriptUtterance
}

// ResumeCaptureResult reports the created or finalized continuation segment and
// updated meeting multi-segment timeline state.
type ResumeCaptureResult struct {
	MeetingID                 string                  `json:"meeting_id"`
	Segment                   CaptureSegmentSummary   `json:"segment"`
	TotalSegmentCount         int                     `json:"total_segment_count"`
	MergedTranscriptSegments  int                     `json:"merged_transcript_segments"`
	MeetingTimelineDurationMS int64                   `json:"meeting_timeline_duration_ms"`
	SummaryRefreshTriggered   bool                    `json:"summary_refresh_triggered"`
	CaptureSegments           []CaptureSegmentSummary `json:"capture_segments"`
}

// AudioSegmentTrimSlice maps a requested meeting-timeline trim window
// [trimStartMS, trimEndMS] onto one immutable underlying audio segment so #1937
// transcript-trimmed WAV+VTT audio export remains lossless across resumed captures.
type AudioSegmentTrimSlice struct {
	SegmentID       string
	SegmentIndex    int
	AudioObjectKey  string
	AudioDocumentID string
	AudioFilename   string
	AudioMediaType  string
	LocalStartMS    int64
	LocalEndMS      int64
	MeetingStartMS  int64
	MeetingEndMS    int64
}

// ResolveMultiSegmentAudioTrimRanges maps a meeting-level transcript trim range
// [trimStartMS, trimEndMS] onto strictly disjoint, immutable per-segment audio
// slices without mutating or re-encoding prior audio segments (#1937 compatibility).
func ResolveMultiSegmentAudioTrimRanges(
	segments []CaptureSegmentSummary,
	trimStartMS, trimEndMS int64,
) ([]AudioSegmentTrimSlice, error) {
	if trimStartMS < 0 || trimEndMS <= trimStartMS {
		return nil, fmt.Errorf("%w: trim window must satisfy 0 <= start < end", ErrInvalidInput)
	}
	ordered := slices.Clone(segments)
	slices.SortFunc(ordered, func(a, b CaptureSegmentSummary) int {
		if a.SegmentIndex != b.SegmentIndex {
			return a.SegmentIndex - b.SegmentIndex
		}
		if a.TimelineOffsetMS < b.TimelineOffsetMS {
			return -1
		}
		if a.TimelineOffsetMS > b.TimelineOffsetMS {
			return 1
		}
		return 0
	})

	slicesOut := make([]AudioSegmentTrimSlice, 0, len(ordered))
	var prevEnd int64
	for _, seg := range ordered {
		if seg.DurationMS <= 0 {
			continue
		}
		segStart := seg.TimelineOffsetMS
		segEnd := seg.TimelineOffsetMS + seg.DurationMS
		if segStart < prevEnd {
			return nil, fmt.Errorf("%w: overlapping capture segment timeline (%d < %d)", ErrInvalidInput, segStart, prevEnd)
		}
		prevEnd = segEnd

		overlapStart := max(trimStartMS, segStart)
		overlapEnd := min(trimEndMS, segEnd)
		if overlapEnd <= overlapStart {
			continue
		}
		if !seg.AudioRetained || (seg.AudioObjectKey == "" && seg.AudioDocumentID == "") {
			return nil, ErrAudioNotRetained
		}
		slicesOut = append(slicesOut, AudioSegmentTrimSlice{
			SegmentID:       seg.SegmentID,
			SegmentIndex:    seg.SegmentIndex,
			AudioObjectKey:  seg.AudioObjectKey,
			AudioDocumentID: seg.AudioDocumentID,
			AudioFilename:   seg.AudioFilename,
			LocalStartMS:    overlapStart - segStart,
			LocalEndMS:      overlapEnd - segStart,
			MeetingStartMS:  overlapStart,
			MeetingEndMS:    overlapEnd,
		})
	}
	if len(slicesOut) == 0 {
		return nil, fmt.Errorf("%w: trim range does not overlap any retained audio segment", ErrInvalidInput)
	}
	return slicesOut, nil
}

// ResumeMeetingCapture appends a new monotonic continuation capture segment to
// a finalized, non-archived meeting whose original transcript document has
// completed and whose raw audio has not been deleted.
func (s *Service) ResumeMeetingCapture(ctx context.Context, input ResumeCaptureInput) (ResumeCaptureResult, error) {
	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return ResumeCaptureResult{}, fmt.Errorf("%w: a valid idempotency key is required", ErrInvalidInput)
	}
	if err := validateContinuationPayload(input.ContinuationCaptureSessionID, input.Audio, input.TranscriptSegments); err != nil {
		return ResumeCaptureResult{}, err
	}

	capture, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
	if err != nil {
		return ResumeCaptureResult{}, err
	}

	idemKey := idempotency.AccountKey(
		nonEmptyScopeID(input.AccountID, input.OwnerActorID),
		"resumeMeetingCapture:"+capture.ID,
		idemKeyStr,
	)
	reqHash := idempotency.HashRequest(struct {
		TenantID                     string                            `json:"tenant_id"`
		MeetingID                    string                            `json:"meeting_id"`
		ContinuationCaptureSessionID string                            `json:"continuation_capture_session_id"`
		Complete                     bool                              `json:"complete"`
		Audio                        ContinuationAudioMetadata         `json:"audio"`
		TranscriptSegments           []ContinuationTranscriptUtterance `json:"transcript_segments"`
	}{
		TenantID:                     input.TenantID,
		MeetingID:                    capture.ID,
		ContinuationCaptureSessionID: strings.TrimSpace(input.ContinuationCaptureSessionID),
		Complete:                     input.Complete,
		Audio:                        input.Audio,
		TranscriptSegments:           input.TranscriptSegments,
	})

	acq, acqErr := s.acquireOrWaitIdempotency(ctx, idemKey, reqHash)
	if acqErr != nil {
		return ResumeCaptureResult{}, acqErr
	}
	if acq.Replayed {
		var cached ResumeCaptureResult
		if unmarshalErr := json.Unmarshal(acq.Body, &cached); unmarshalErr != nil {
			return ResumeCaptureResult{}, fmt.Errorf("decode cached resume-capture response: %w", unmarshalErr)
		}
		if cached.CaptureSegments == nil {
			cached.CaptureSegments = []CaptureSegmentSummary{}
		}
		return cached, nil
	}

	committedDB := false
	defer func() {
		if acq.Reserved && !committedDB {
			s.releaseIdempotencyReservationDetached(ctx, idemKey)
		}
	}()

	var result ResumeCaptureResult
	var willTriggerSummary bool

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
			return lockErr
		}
		q := s.queries.WithTx(tx)
		// Re-check capture state inside the transaction under row lock.
		if _, lockCapErr := tx.Exec(ctx, "SELECT id FROM public.capture_sessions WHERE id=$1 FOR UPDATE", capture.ID); lockCapErr != nil {
			return lockCapErr
		}
		lockedCapture, authErr := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: capture.ID,
		})
		if errors.Is(authErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if authErr != nil {
			return authErr
		}
		if err := ensureCaptureResumable(ctx, q, lockedCapture); err != nil {
			return err
		}

		resolvedAudio, hasAudio, resErr := resolveAuthoritativeContinuationAudioTx(
			ctx, q, lockedCapture, input.OwnerActorID, input.ContinuationCaptureSessionID, input.Audio,
		)
		if resErr != nil {
			return resErr
		}

		priorSegments, listPriorErr := q.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
			TenantID:                lockedCapture.TenantID,
			MeetingCaptureSessionID: lockedCapture.ID,
		})
		if listPriorErr != nil {
			return fmt.Errorf("list prior continuation segments: %w", listPriorErr)
		}
		baseOutputs, outErr := q.ListCaptureMediaOutputsForMeeting(ctx, lockedCapture.ID)
		if outErr != nil {
			return fmt.Errorf("list base capture media outputs: %w", outErr)
		}
		// Freeze immutable segment 0 duration BEFORE advancing transcript_end_offset_ms.
		baseDurationMS := computeBaseSegmentDurationFromRows(lockedCapture, baseOutputs, priorSegments)
		if freezeErr := q.FreezeCaptureBaseTimelineDuration(ctx, store.FreezeCaptureBaseTimelineDurationParams{
			CaptureSessionID: lockedCapture.ID,
			TenantID:         lockedCapture.TenantID,
			BaseDurationMs:   baseDurationMS,
		}); freezeErr != nil {
			return fmt.Errorf("freeze base timeline duration: %w", freezeErr)
		}
		if !lockedCapture.BaseTimelineDurationMs.Valid {
			lockedCapture.BaseTimelineDurationMs = pgtype.Int8{Int64: baseDurationMS, Valid: true}
		}

		maxIndex, maxErr := q.GetMeetingCaptureSegmentMaxIndex(ctx, lockedCapture.ID)
		if maxErr != nil {
			return fmt.Errorf("compute next capture segment index: %w", maxErr)
		}
		nextIndex := int(maxIndex) + 1
		timelineOffsetMS := computeMeetingTimelineEndFromRows(baseDurationMS, priorSegments)

		segID := idgen.New("mcseg")
		status := "recording"
		var endedAt pgtype.Timestamptz
		durationMS := max(int64(0), resolvedAudio.DurationMS)
		var storedUtterances []StoredSegment
		if input.Complete {
			status = "finalized"
			endedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
			durationMS, storedUtterances = normalizeContinuationUtterances(segID, nextIndex, timelineOffsetMS, durationMS, input.TranscriptSegments)
		}
		transcriptJSON, err := json.Marshal(nonNilStoredSegments(storedUtterances))
		if err != nil {
			return err
		}

		var sizeParam pgtype.Int8
		if resolvedAudio.SizeBytes > 0 {
			sizeParam = pgtype.Int8{Int64: resolvedAudio.SizeBytes, Valid: true}
		}

		row, insErr := q.InsertMeetingCaptureSegment(ctx, store.InsertMeetingCaptureSegmentParams{
			ID:                           segID,
			TenantID:                     input.TenantID,
			OwnerActorID:                 input.OwnerActorID,
			MeetingCaptureSessionID:      lockedCapture.ID,
			ContinuationCaptureSessionID: optionalText(input.ContinuationCaptureSessionID),
			SegmentIndex:                 int32(nextIndex),
			Status:                       status,
			TimelineOffsetMs:             timelineOffsetMS,
			DurationMs:                   durationMS,
			AudioObjectKey:               optionalText(resolvedAudio.ObjectKey),
			AudioDocumentID:              optionalText(resolvedAudio.DocumentID),
			AudioDocumentVersionID:       optionalText(resolvedAudio.DocumentVersionID),
			AudioFilename:                optionalText(resolvedAudio.Filename),
			AudioMediaType:               optionalText(resolvedAudio.MediaType),
			AudioSizeBytes:               sizeParam,
			AudioSha256:                  optionalText(strings.ToLower(strings.TrimSpace(resolvedAudio.SHA256))),
			TranscriptSegments:           transcriptJSON,
			EndedAt:                      endedAt,
		})
		if insErr != nil {
			var pgErr *pgconn.PgError
			if errors.As(insErr, &pgErr) && pgErr.Code == "23505" {
				if strings.Contains(pgErr.ConstraintName, "continuation") || strings.Contains(pgErr.ConstraintName, "audio_doc_ver") {
					return fmt.Errorf("%w: audio media source is already attached to a capture segment", ErrInvalidInput)
				}
				return ErrMeetingCaptureInProgress
			}
			return fmt.Errorf("insert meeting capture segment: %w", insErr)
		}

		// Verify zero external shared references once bound inside this transaction.
		if hasAudio {
			extRefs, refErr := q.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
				CaptureSessionID: lockedCapture.ID,
				ObjectKey:        resolvedAudio.ObjectKey,
			})
			if refErr != nil {
				return fmt.Errorf("verify continuation audio exclusive ownership: %w", refErr)
			}
			if extRefs > 0 {
				return fmt.Errorf("%w: audio object is referenced by another document or capture", ErrInvalidInput)
			}
		}

		mergedCount := 0
		if input.Complete {
			mergedCount, err = s.mergeContinuationTranscriptTx(ctx, q, lockedCapture, row, storedUtterances)
			if err != nil {
				return err
			}
		}

		allSegments, listErr := s.listCaptureSegmentsSummaryTx(ctx, q, lockedCapture)
		if listErr != nil {
			return listErr
		}
		timelineEnd := timelineOffsetMS + durationMS
		for _, seg := range allSegments {
			if end := seg.TimelineOffsetMS + seg.DurationMS; end > timelineEnd {
				timelineEnd = end
			}
		}

		result = ResumeCaptureResult{
			MeetingID:                 lockedCapture.ID,
			Segment:                   captureSegmentSummaryFromRow(row, len(storedUtterances), deletedObjectKeySet(lockedCapture.AudioDeletedObjectKeys)),
			TotalSegmentCount:         len(allSegments),
			MergedTranscriptSegments:  mergedCount,
			MeetingTimelineDurationMS: timelineEnd,
			CaptureSegments:           allSegments,
		}

		if input.Complete && s.triggerSummaryRefresh != nil {
			prefs, prefErr := s.readPreferencesTx(ctx, q, input.TenantID, input.OwnerActorID)
			if prefErr != nil {
				return prefErr
			}
			willTriggerSummary = prefs.AutoSummarizeMeetings
		}
		// ALWAYS complete the idempotency row atomically inside the SAME commit
		// transaction so a post-commit failure can NEVER leave command_replays
		// permanently stuck in state='reserved'.
		encoded, encErr := json.Marshal(result)
		if encErr != nil {
			return encErr
		}
		return idempotency.Complete(ctx, tx, idemKey, idempotency.Record{
			ResourceID: row.ID,
			Status:     http.StatusOK,
			Body:       encoded,
		})
	})
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	committedDB = true

	if willTriggerSummary {
		result.SummaryRefreshTriggered = s.maybeTriggerAutoSummaryRefresh(ctx, input.TenantID, input.OwnerActorID, capture.ID)
		if result.SummaryRefreshTriggered {
			if encoded, encErr := json.Marshal(result); encErr == nil {
				if updErr := s.updateCompletedIdempotencyBodyDetached(ctx, idemKey, encoded); updErr != nil && s.logger != nil {
					s.logger.Warn("meeting_resume_capture.update_replay_summary_flag_failed", "capture_session_id", capture.ID, "error", updErr)
				}
			}
		}
	}
	return result, nil
}

// CompleteResumedCaptureSegment seals an active resumed capture segment and
// merges its immutable audio metadata and chronological transcript utterances
// into the same meeting without splitting meetings or altering prior segments.
func (s *Service) CompleteResumedCaptureSegment(ctx context.Context, input CompleteResumedSegmentInput) (ResumeCaptureResult, error) {
	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return ResumeCaptureResult{}, fmt.Errorf("%w: a valid idempotency key is required", ErrInvalidInput)
	}
	if !openAPIIDPattern.MatchString(strings.TrimSpace(input.SegmentID)) {
		return ResumeCaptureResult{}, fmt.Errorf("%w: invalid segment_id", ErrInvalidInput)
	}
	if err := validateContinuationPayload(input.ContinuationCaptureSessionID, input.Audio, input.TranscriptSegments); err != nil {
		return ResumeCaptureResult{}, err
	}

	capture, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	if capture.IsHidden || capture.HiddenAt.Valid {
		return ResumeCaptureResult{}, ErrMeetingArchived
	}

	idemKey := idempotency.AccountKey(
		nonEmptyScopeID(input.AccountID, input.OwnerActorID),
		"completeResumedCaptureSegment:"+capture.ID+":"+input.SegmentID,
		idemKeyStr,
	)
	reqHash := idempotency.HashRequest(struct {
		TenantID                     string                            `json:"tenant_id"`
		MeetingID                    string                            `json:"meeting_id"`
		SegmentID                    string                            `json:"segment_id"`
		ContinuationCaptureSessionID string                            `json:"continuation_capture_session_id"`
		Audio                        ContinuationAudioMetadata         `json:"audio"`
		TranscriptSegments           []ContinuationTranscriptUtterance `json:"transcript_segments"`
	}{
		TenantID:                     input.TenantID,
		MeetingID:                    capture.ID,
		SegmentID:                    input.SegmentID,
		ContinuationCaptureSessionID: strings.TrimSpace(input.ContinuationCaptureSessionID),
		Audio:                        input.Audio,
		TranscriptSegments:           input.TranscriptSegments,
	})

	acq, acqErr := s.acquireOrWaitIdempotency(ctx, idemKey, reqHash)
	if acqErr != nil {
		return ResumeCaptureResult{}, acqErr
	}
	if acq.Replayed {
		var cached ResumeCaptureResult
		if unmarshalErr := json.Unmarshal(acq.Body, &cached); unmarshalErr != nil {
			return ResumeCaptureResult{}, fmt.Errorf("decode cached complete-segment response: %w", unmarshalErr)
		}
		if cached.CaptureSegments == nil {
			cached.CaptureSegments = []CaptureSegmentSummary{}
		}
		return cached, nil
	}

	committedDB := false
	defer func() {
		if acq.Reserved && !committedDB {
			s.releaseIdempotencyReservationDetached(ctx, idemKey)
		}
	}()

	var result ResumeCaptureResult
	var willTriggerSummary bool

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
			return lockErr
		}
		q := s.queries.WithTx(tx)
		if _, lockCapErr := tx.Exec(ctx, "SELECT id FROM public.capture_sessions WHERE id=$1 FOR UPDATE", capture.ID); lockCapErr != nil {
			return lockCapErr
		}
		lockedCapture, authErr := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: capture.ID,
		})
		if errors.Is(authErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if authErr != nil {
			return authErr
		}
		if lockedCapture.IsHidden || lockedCapture.HiddenAt.Valid {
			return ErrMeetingArchived
		}
		if lockedCapture.AudioDeletedAt.Valid {
			return ErrAudioNotRetained
		}
		if !lockedCapture.TranscriptDocumentID.Valid || !lockedCapture.TranscriptDocumentVersionID.Valid {
			return ErrMeetingCaptureInProgress
		}

		existing, getErr := q.GetMeetingCaptureSegment(ctx, store.GetMeetingCaptureSegmentParams{
			ID:                      input.SegmentID,
			TenantID:                input.TenantID,
			MeetingCaptureSessionID: lockedCapture.ID,
		})
		if errors.Is(getErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if getErr != nil {
			return getErr
		}
		if existing.Status != "recording" && existing.Status != "finalizing" {
			return ErrMeetingNotEligible
		}

		effectiveContID := strings.TrimSpace(input.ContinuationCaptureSessionID)
		if effectiveContID == "" && existing.ContinuationCaptureSessionID.Valid {
			effectiveContID = strings.TrimSpace(existing.ContinuationCaptureSessionID.String)
		}
		resolvedAudio, hasAudio, resErr := resolveAuthoritativeContinuationAudioTx(
			ctx, q, lockedCapture, input.OwnerActorID, effectiveContID, input.Audio,
		)
		if resErr != nil {
			return resErr
		}

		// Ensure segment 0 base duration is frozen immutably before advancing end offset.
		priorSegments, listPriorErr := q.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
			TenantID:                lockedCapture.TenantID,
			MeetingCaptureSessionID: lockedCapture.ID,
		})
		if listPriorErr != nil {
			return fmt.Errorf("list continuation segments before complete: %w", listPriorErr)
		}
		baseOutputs, outErr := q.ListCaptureMediaOutputsForMeeting(ctx, lockedCapture.ID)
		if outErr != nil {
			return fmt.Errorf("list base outputs before complete: %w", outErr)
		}
		baseDurationMS := computeBaseSegmentDurationFromRows(lockedCapture, baseOutputs, priorSegments)
		if freezeErr := q.FreezeCaptureBaseTimelineDuration(ctx, store.FreezeCaptureBaseTimelineDurationParams{
			CaptureSessionID: lockedCapture.ID,
			TenantID:         lockedCapture.TenantID,
			BaseDurationMs:   baseDurationMS,
		}); freezeErr != nil {
			return fmt.Errorf("freeze base timeline duration: %w", freezeErr)
		}
		if !lockedCapture.BaseTimelineDurationMs.Valid {
			lockedCapture.BaseTimelineDurationMs = pgtype.Int8{Int64: baseDurationMS, Valid: true}
		}

		durationMS, storedUtterances := normalizeContinuationUtterances(
			existing.ID,
			int(existing.SegmentIndex),
			existing.TimelineOffsetMs,
			max(int64(0), resolvedAudio.DurationMS),
			input.TranscriptSegments,
		)
		transcriptJSON, err := json.Marshal(nonNilStoredSegments(storedUtterances))
		if err != nil {
			return err
		}
		var sizeParam pgtype.Int8
		if resolvedAudio.SizeBytes > 0 {
			sizeParam = pgtype.Int8{Int64: resolvedAudio.SizeBytes, Valid: true}
		}

		completed, compErr := q.CompleteMeetingCaptureSegment(ctx, store.CompleteMeetingCaptureSegmentParams{
			ID:                           existing.ID,
			TenantID:                     input.TenantID,
			MeetingCaptureSessionID:      lockedCapture.ID,
			ContinuationCaptureSessionID: optionalText(effectiveContID),
			DurationMs:                   durationMS,
			AudioObjectKey:               optionalText(resolvedAudio.ObjectKey),
			AudioDocumentID:              optionalText(resolvedAudio.DocumentID),
			AudioDocumentVersionID:       optionalText(resolvedAudio.DocumentVersionID),
			AudioFilename:                optionalText(resolvedAudio.Filename),
			AudioMediaType:               optionalText(resolvedAudio.MediaType),
			AudioSizeBytes:               sizeParam,
			AudioSha256:                  optionalText(strings.ToLower(strings.TrimSpace(resolvedAudio.SHA256))),
			TranscriptSegments:           transcriptJSON,
		})
		if errors.Is(compErr, pgx.ErrNoRows) {
			return ErrMeetingNotEligible
		}
		if compErr != nil {
			var pgErr *pgconn.PgError
			if errors.As(compErr, &pgErr) && pgErr.Code == "23505" {
				return fmt.Errorf("%w: audio media source is already attached to a capture segment", ErrInvalidInput)
			}
			return fmt.Errorf("complete meeting capture segment: %w", compErr)
		}

		if hasAudio {
			extRefs, refErr := q.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
				CaptureSessionID: lockedCapture.ID,
				ObjectKey:        resolvedAudio.ObjectKey,
			})
			if refErr != nil {
				return fmt.Errorf("verify continuation audio exclusive ownership: %w", refErr)
			}
			if extRefs > 0 {
				return fmt.Errorf("%w: audio object is referenced by another document or capture", ErrInvalidInput)
			}
		}

		mergedCount, mergeErr := s.mergeContinuationTranscriptTx(ctx, q, lockedCapture, completed, storedUtterances)
		if mergeErr != nil {
			return mergeErr
		}
		allSegments, listErr := s.listCaptureSegmentsSummaryTx(ctx, q, lockedCapture)
		if listErr != nil {
			return listErr
		}
		timelineEnd := completed.TimelineOffsetMs + completed.DurationMs
		for _, seg := range allSegments {
			if end := seg.TimelineOffsetMS + seg.DurationMS; end > timelineEnd {
				timelineEnd = end
			}
		}

		result = ResumeCaptureResult{
			MeetingID:                 lockedCapture.ID,
			Segment:                   captureSegmentSummaryFromRow(completed, len(storedUtterances), deletedObjectKeySet(lockedCapture.AudioDeletedObjectKeys)),
			TotalSegmentCount:         len(allSegments),
			MergedTranscriptSegments:  mergedCount,
			MeetingTimelineDurationMS: timelineEnd,
			CaptureSegments:           allSegments,
		}

		if s.triggerSummaryRefresh != nil {
			prefs, prefErr := s.readPreferencesTx(ctx, q, input.TenantID, input.OwnerActorID)
			if prefErr != nil {
				return prefErr
			}
			willTriggerSummary = prefs.AutoSummarizeMeetings
		}
		// ALWAYS complete the idempotency row atomically inside the SAME commit
		// transaction so a post-commit failure can NEVER leave command_replays
		// permanently stuck in state='reserved'.
		encoded, encErr := json.Marshal(result)
		if encErr != nil {
			return encErr
		}
		return idempotency.Complete(ctx, tx, idemKey, idempotency.Record{
			ResourceID: completed.ID,
			Status:     http.StatusOK,
			Body:       encoded,
		})
	})
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	committedDB = true

	if willTriggerSummary {
		result.SummaryRefreshTriggered = s.maybeTriggerAutoSummaryRefresh(ctx, input.TenantID, input.OwnerActorID, capture.ID)
		if result.SummaryRefreshTriggered {
			if encoded, encErr := json.Marshal(result); encErr == nil {
				if updErr := s.updateCompletedIdempotencyBodyDetached(ctx, idemKey, encoded); updErr != nil && s.logger != nil {
					s.logger.Warn("meeting_complete_resumed_capture.update_replay_summary_flag_failed", "capture_session_id", capture.ID, "error", updErr)
				}
			}
		}
	}
	return result, nil
}

// resolveAuthoritativeContinuationAudioTx derives continuation audio metadata
// strictly from server-owned, authorized capture_sessions or audio/*
// document_versions rows. Bare caller-supplied audio_object_key values without
// a verified server media record are rejected fail-closed.
func resolveAuthoritativeContinuationAudioTx(
	ctx context.Context,
	q *store.Queries,
	meeting store.AuthorizeMeetingWorkspaceCaptureRow,
	ownerActorID string,
	continuationCaptureID string,
	claimed ContinuationAudioMetadata,
) (ContinuationAudioMetadata, bool, error) {
	contID := strings.TrimSpace(continuationCaptureID)
	claimedObjKey := strings.TrimSpace(claimed.ObjectKey)
	claimedDocID := strings.TrimSpace(claimed.DocumentID)
	claimedVerID := strings.TrimSpace(claimed.DocumentVersionID)
	claimedSHA := strings.ToLower(strings.TrimSpace(claimed.SHA256))
	claimedMediaType := strings.ToLower(strings.TrimSpace(claimed.MediaType))

	// No audio reference provided (e.g., starting a recording or transcript-only).
	if contID == "" && claimedObjKey == "" && claimedDocID == "" && claimedVerID == "" {
		return ContinuationAudioMetadata{DurationMS: max(int64(0), claimed.DurationMS)}, false, nil
	}

	if claimedMediaType != "" && !isAudioMediaType(claimedMediaType) {
		return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: continuation audio_media_type must be audio/*", ErrInvalidInput)
	}

	if contID != "" {
		resolved, err := q.ResolveAuthorizedContinuationCaptureAudio(ctx, store.ResolveAuthorizedContinuationCaptureAudioParams{
			ContinuationCaptureSessionID: contID,
			TenantID:                     meeting.TenantID,
			RoomID:                       meeting.RoomID,
			MeetingCaptureSessionID:      meeting.ID,
			OwnerActorID:                 ownerActorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: continuation_capture_session_id has no authorized retained audio", ErrInvalidInput)
		}
		if err != nil {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("resolve continuation capture audio: %w", err)
		}
		if !validAudioObjectKey(resolved.AudioObjectKey) || !isAudioMediaType(resolved.AudioMediaType) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: continuation capture does not hold valid raw audio", ErrInvalidInput)
		}
		if claimedObjKey != "" && claimedObjKey != resolved.AudioObjectKey {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_object_key does not match continuation capture", ErrInvalidInput)
		}
		if claimedDocID != "" && resolved.AudioDocumentID != "" && claimedDocID != resolved.AudioDocumentID {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_document_id does not match continuation capture", ErrInvalidInput)
		}
		if claimedVerID != "" && resolved.AudioDocumentVersionID != "" && claimedVerID != resolved.AudioDocumentVersionID {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_document_version_id does not match continuation capture", ErrInvalidInput)
		}
		if claimedSHA != "" && resolved.AudioSha256 != "" && claimedSHA != strings.ToLower(resolved.AudioSha256) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_sha256 does not match continuation capture", ErrInvalidInput)
		}
		durMS := resolved.DurationMs
		if durMS <= 0 {
			durMS = max(int64(0), claimed.DurationMS)
		}
		return ContinuationAudioMetadata{
			ObjectKey:         resolved.AudioObjectKey,
			DocumentID:        resolved.AudioDocumentID,
			DocumentVersionID: resolved.AudioDocumentVersionID,
			Filename:          resolved.AudioFilename,
			MediaType:         resolved.AudioMediaType,
			SizeBytes:         resolved.AudioSizeBytes,
			SHA256:            strings.ToLower(resolved.AudioSha256),
			DurationMS:        durMS,
		}, true, nil
	}

	if claimedVerID != "" {
		resolved, err := q.ResolveAuthorizedAudioDocumentVersion(ctx, store.ResolveAuthorizedAudioDocumentVersionParams{
			DocumentVersionID:       claimedVerID,
			TenantID:                meeting.TenantID,
			OwnerActorID:            ownerActorID,
			RoomID:                  meeting.RoomID,
			MeetingCaptureSessionID: meeting.ID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_document_version_id is not an authorized capture-bound audio version", ErrInvalidInput)
		}
		if err != nil {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("resolve continuation audio document version: %w", err)
		}
		if !validAudioObjectKey(resolved.AudioObjectKey) || !isAudioMediaType(resolved.AudioMediaType) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_document_version_id does not hold valid raw audio", ErrInvalidInput)
		}
		if claimedObjKey != "" && claimedObjKey != resolved.AudioObjectKey {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_object_key does not match audio_document_version_id", ErrInvalidInput)
		}
		if claimedDocID != "" && claimedDocID != resolved.AudioDocumentID {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_document_id does not match audio_document_version_id", ErrInvalidInput)
		}
		if claimedSHA != "" && claimedSHA != strings.ToLower(resolved.AudioSha256) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_sha256 does not match audio_document_version_id", ErrInvalidInput)
		}
		return ContinuationAudioMetadata{
			ObjectKey:         resolved.AudioObjectKey,
			DocumentID:        resolved.AudioDocumentID,
			DocumentVersionID: resolved.AudioDocumentVersionID,
			Filename:          resolved.AudioFilename,
			MediaType:         resolved.AudioMediaType,
			SizeBytes:         resolved.AudioSizeBytes,
			SHA256:            strings.ToLower(resolved.AudioSha256),
			DurationMS:        max(int64(0), claimed.DurationMS),
		}, true, nil
	}

	// Reject bare caller-supplied audio_object_key or audio_document_id without
	// an authorized server media record.
	return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: continuation audio requires an authorized continuation_capture_session_id or audio_document_version_id", ErrInvalidInput)
}

func ensureCaptureResumable(ctx context.Context, q *store.Queries, capture store.AuthorizeMeetingWorkspaceCaptureRow) error {
	if capture.IsHidden || capture.HiddenAt.Valid {
		return ErrMeetingArchived
	}
	if capture.AudioDeletedAt.Valid {
		return ErrAudioNotRetained
	}
	switch capture.Status {
	case "starting", "recording", "finalizing", "recovering":
		return ErrMeetingCaptureInProgress
	case "finalized":
		// Allowed only once original transcript document delivery completed
		// and no archive recovery or continuation segment is active.
	default:
		return ErrMeetingNotEligible
	}
	if !capture.TranscriptDocumentID.Valid || !capture.TranscriptDocumentVersionID.Valid {
		return ErrMeetingCaptureInProgress
	}
	if capture.TranscriptRecoveryStatus.Valid &&
		(capture.TranscriptRecoveryStatus.String == "pending" || capture.TranscriptRecoveryStatus.String == "running") {
		return ErrMeetingCaptureInProgress
	}
	active, err := q.HasActiveMeetingCaptureSegment(ctx, capture.ID)
	if err != nil {
		return fmt.Errorf("check active continuation segment: %w", err)
	}
	if active {
		return ErrMeetingCaptureInProgress
	}
	return nil
}

// computeBaseSegmentDurationFromRows resolves segment 0's immutable duration
// without letting continuation-extended transcript_end_offset_ms cause drift.
func computeBaseSegmentDurationFromRows(
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
	outputs []store.CaptureMediaOutput,
	continuations []store.MeetingCaptureSegment,
) int64 {
	if capture.BaseTimelineDurationMs.Valid && capture.BaseTimelineDurationMs.Int64 > 0 {
		return capture.BaseTimelineDurationMs.Int64
	}
	var outputDur int64
	for _, out := range outputs {
		if out.DurationMs > outputDur {
			outputDur = out.DurationMs
		}
	}
	if outputDur > 0 {
		return outputDur
	}
	if len(continuations) > 0 {
		minOffset := continuations[0].TimelineOffsetMs
		for _, seg := range continuations[1:] {
			if seg.TimelineOffsetMs < minOffset {
				minOffset = seg.TimelineOffsetMs
			}
		}
		if minOffset > 0 {
			return minOffset
		}
	}
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	if capture.TranscriptEndOffsetMs.Valid && capture.TranscriptEndOffsetMs.Int64 > baseOffset {
		return capture.TranscriptEndOffsetMs.Int64 - baseOffset
	}
	return 0
}

func computeMeetingTimelineEndFromRows(baseDurationMS int64, segments []store.MeetingCaptureSegment) int64 {
	endMS := max(int64(0), baseDurationMS)
	for _, seg := range segments {
		if seg.Status == "failed" {
			continue
		}
		if segEnd := seg.TimelineOffsetMs + seg.DurationMs; segEnd > endMS {
			endMS = segEnd
		}
	}
	return endMS
}

func (s *Service) listCaptureSegmentsSummaryTx(
	ctx context.Context,
	q *store.Queries,
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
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

	baseDuration := computeBaseSegmentDurationFromRows(capture, outputs, rows)
	baseObjectKey := ""
	baseDocID := capture.DocumentID.String
	baseVerID := capture.DocumentVersionID.String
	baseFilename := ""
	if baseDocID == "" {
		baseDocID = capture.SourceAudioDocumentID.String
		baseVerID = capture.SourceAudioDocumentVersionID.String
	}
	for _, out := range outputs {
		if isVerifiedAudioOutput(out) {
			if baseObjectKey == "" || out.Purpose == "source" {
				baseObjectKey = out.ObjectKey
				baseFilename = out.Filename
				if out.DocumentID.Valid {
					baseDocID = out.DocumentID.String
				}
				if out.DocumentVersionID.Valid {
					baseVerID = out.DocumentVersionID.String
				}
			}
		}
	}
	if baseObjectKey == "" && baseVerID != "" && baseVerID != capture.TranscriptDocumentVersionID.String {
		if dv, dvErr := q.GetVerifiedAudioDocumentVersion(ctx, store.GetVerifiedAudioDocumentVersionParams{
			DocumentVersionID: baseVerID,
			TenantID:          capture.TenantID,
		}); dvErr == nil {
			baseObjectKey = dv.ContentObjectID
			baseFilename = dv.Filename
		}
	}

	deletedKeys := deletedObjectKeySet(capture.AudioDeletedObjectKeys)
	var baseDeletedAt *time.Time
	if capture.AudioDeletedAt.Valid {
		ts := capture.AudioDeletedAt.Time.UTC()
		baseDeletedAt = &ts
	}
	baseEnded := capture.UpdatedAt.Time.UTC()
	_, baseKeyAlreadyDeleted := deletedKeys[baseObjectKey]
	baseRetained := baseDeletedAt == nil && !baseKeyAlreadyDeleted && (baseObjectKey != "" || baseDocID != "")

	summary := []CaptureSegmentSummary{
		{
			SegmentID:        capture.ID + ":segment-0",
			SegmentIndex:     0,
			Status:           capture.Status,
			TimelineOffsetMS: 0,
			DurationMS:       baseDuration,
			AudioRetained:    baseRetained,
			AudioObjectKey:   baseObjectKey,
			AudioDocumentID:  baseDocID,
			AudioVersionID:   baseVerID,
			AudioFilename:    baseFilename,
			AudioDeletedAt:   baseDeletedAt,
			StartedAt:        capture.CreatedAt.Time.UTC(),
			EndedAt:          &baseEnded,
		},
	}

	for _, row := range rows {
		var segEntries []StoredSegment
		_ = json.Unmarshal(row.TranscriptSegments, &segEntries)
		summary = append(summary, captureSegmentSummaryFromRow(row, len(segEntries), deletedKeys))
	}
	return summary, nil
}

func captureSegmentSummaryFromRow(
	row store.MeetingCaptureSegment,
	transcriptEntries int,
	deletedKeys map[string]struct{},
) CaptureSegmentSummary {
	objKey := strings.TrimSpace(row.AudioObjectKey.String)
	_, keyDeleted := deletedKeys[objKey]
	item := CaptureSegmentSummary{
		SegmentID:         row.ID,
		SegmentIndex:      int(row.SegmentIndex),
		Status:            row.Status,
		TimelineOffsetMS:  row.TimelineOffsetMs,
		DurationMS:        row.DurationMs,
		AudioRetained:     !row.AudioDeletedAt.Valid && !keyDeleted && (objKey != "" || row.AudioDocumentID.Valid),
		AudioObjectKey:    objKey,
		AudioDocumentID:   row.AudioDocumentID.String,
		AudioVersionID:    row.AudioDocumentVersionID.String,
		AudioFilename:     row.AudioFilename.String,
		StartedAt:         row.StartedAt.Time.UTC(),
		TranscriptEntries: transcriptEntries,
	}
	if row.AudioDeletedAt.Valid {
		ts := row.AudioDeletedAt.Time.UTC()
		item.AudioDeletedAt = &ts
	}
	if row.EndedAt.Valid {
		ts := row.EndedAt.Time.UTC()
		item.EndedAt = &ts
	}
	return item
}

func (s *Service) mergeContinuationTranscriptTx(
	ctx context.Context,
	q *store.Queries,
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
	segment store.MeetingCaptureSegment,
	utterances []StoredSegment,
) (int, error) {
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	maxAbsoluteEnd := baseOffset + segment.TimelineOffsetMs + segment.DurationMs

	var baseEpoch int32
	if capture.VoiceSessionID.Valid {
		maxEp, epErr := q.GetVoiceSessionMaxMediaEpoch(ctx, capture.VoiceSessionID.String)
		if epErr != nil {
			return 0, fmt.Errorf("read voice session max media_epoch: %w", epErr)
		}
		baseEpoch = maxEp + 1
	}
	windowEpochOffset := make(map[[2]int64]int32, len(utterances))

	insertedCount := 0
	for i, utt := range utterances {
		absStart := baseOffset + utt.StartOffsetMS
		absEnd := baseOffset + utt.EndOffsetMS
		if absEnd <= absStart {
			absEnd = absStart + 1
		}
		if absEnd > maxAbsoluteEnd {
			maxAbsoluteEnd = absEnd
		}
		var speakerParam pgtype.Text
		if canonicalASRSpeakerPattern.MatchString(utt.SpeakerID) {
			speakerParam = pgtype.Text{String: utt.SpeakerID, Valid: true}
		}
		if capture.VoiceSessionID.Valid {
			winKey := [2]int64{absStart, absEnd}
			epoch := baseEpoch + windowEpochOffset[winKey]
			windowEpochOffset[winKey]++

			_, insErr := q.InsertMergedVoiceTranscriptSegment(ctx, store.InsertMergedVoiceTranscriptSegmentParams{
				ID:               utt.ID,
				EventID:          fmt.Sprintf("ev_%s_%d", segment.ID, i),
				VoiceSessionID:   capture.VoiceSessionID.String,
				CaptureSessionID: capture.ID,
				CaptureSegmentID: segment.ID,
				MediaEpoch:       epoch,
				StartOffsetMs:    absStart,
				EndOffsetMs:      absEnd,
				Text:             utt.Text,
				NormalizedText:   strings.ToLower(strings.TrimSpace(utt.Text)),
				SpeakerID:        speakerParam,
			})
			if insErr != nil {
				return 0, fmt.Errorf("insert merged voice transcript segment: %w", insErr)
			}
			insertedCount++
		}
	}

	if err := q.AdvanceCaptureTranscriptEndOffset(ctx, store.AdvanceCaptureTranscriptEndOffsetParams{
		CaptureSessionID: capture.ID,
		TenantID:         capture.TenantID,
		MinEndOffsetMs:   maxAbsoluteEnd,
	}); err != nil {
		return 0, fmt.Errorf("advance capture transcript end offset: %w", err)
	}
	return insertedCount, nil
}

func validateContinuationPayload(
	continuationCaptureID string,
	audio ContinuationAudioMetadata,
	utterances []ContinuationTranscriptUtterance,
) error {
	if cid := strings.TrimSpace(continuationCaptureID); cid != "" && !openAPIIDPattern.MatchString(cid) {
		return fmt.Errorf("%w: invalid continuation_capture_session_id", ErrInvalidInput)
	}
	if audio.DurationMS < 0 || audio.SizeBytes < 0 {
		return fmt.Errorf("%w: audio duration_ms and size_bytes must be >= 0", ErrInvalidInput)
	}
	if objKey := strings.TrimSpace(audio.ObjectKey); objKey != "" && !validAudioObjectKey(objKey) {
		return fmt.Errorf("%w: invalid audio_object_key", ErrInvalidInput)
	}
	if sha := strings.TrimSpace(strings.ToLower(audio.SHA256)); sha != "" && !sha256HexPattern.MatchString(sha) {
		return fmt.Errorf("%w: invalid audio_sha256", ErrInvalidInput)
	}
	if docID := strings.TrimSpace(audio.DocumentID); docID != "" && !openAPIIDPattern.MatchString(docID) {
		return fmt.Errorf("%w: invalid audio_document_id", ErrInvalidInput)
	}
	if verID := strings.TrimSpace(audio.DocumentVersionID); verID != "" && !openAPIIDPattern.MatchString(verID) {
		return fmt.Errorf("%w: invalid audio_document_version_id", ErrInvalidInput)
	}
	if len(utterances) > MaxContinuationTranscriptSegments {
		return fmt.Errorf("%w: transcript_segments exceeds limit of %d", ErrInvalidInput, MaxContinuationTranscriptSegments)
	}
	for _, u := range utterances {
		if u.StartOffsetMS < 0 || u.EndOffsetMS <= u.StartOffsetMS {
			return fmt.Errorf("%w: transcript utterance requires 0 <= start_offset_ms < end_offset_ms", ErrInvalidInput)
		}
		text := strings.TrimSpace(u.Text)
		if text == "" || utf8.RuneCountInString(text) > MaxSegmentTextRunes {
			return fmt.Errorf("%w: transcript utterance text must be 1..%d runes", ErrInvalidInput, MaxSegmentTextRunes)
		}
		if spk := strings.TrimSpace(u.SpeakerID); spk != "" && !speakerIDPattern.MatchString(spk) {
			return fmt.Errorf("%w: invalid utterance speaker_id %q", ErrInvalidInput, spk)
		}
	}
	return nil
}

// normalizeContinuationUtterances places segment-local utterances onto the
// meeting timeline without mutating playback timestamps. Identical windows keep
// their exact timestamps and receive distinct media_epoch rows on insert.
func normalizeContinuationUtterances(
	segID string,
	segmentIndex int,
	timelineOffsetMS int64,
	declaredDurationMS int64,
	utterances []ContinuationTranscriptUtterance,
) (int64, []StoredSegment) {
	sorted := slices.Clone(utterances)
	slices.SortStableFunc(sorted, func(a, b ContinuationTranscriptUtterance) int {
		if a.StartOffsetMS != b.StartOffsetMS {
			if a.StartOffsetMS < b.StartOffsetMS {
				return -1
			}
			return 1
		}
		if a.EndOffsetMS < b.EndOffsetMS {
			return -1
		}
		if a.EndOffsetMS > b.EndOffsetMS {
			return 1
		}
		return 0
	})

	durationMS := declaredDurationMS
	out := make([]StoredSegment, 0, len(sorted))
	for i, u := range sorted {
		localStart := u.StartOffsetMS
		localEnd := u.EndOffsetMS
		if localEnd > durationMS {
			durationMS = localEnd
		}
		startMS := timelineOffsetMS + localStart
		endMS := timelineOffsetMS + localEnd
		id := fmt.Sprintf("vseg_%s_%d", segID, i)
		out = append(out, StoredSegment{
			ID:                  id,
			SourceSegmentIDs:    []string{id},
			StartOffsetMS:       startMS,
			EndOffsetMS:         endMS,
			SpeakerID:           strings.TrimSpace(u.SpeakerID),
			Text:                strings.TrimSpace(u.Text),
			Edited:              false,
			CaptureSegmentID:    segID,
			CaptureSegmentIndex: segmentIndex,
		})
	}
	return durationMS, out
}

func (s *Service) maybeTriggerAutoSummaryRefresh(ctx context.Context, tenantID, ownerActorID, captureID string) bool {
	if s.triggerSummaryRefresh == nil {
		return false
	}
	autoSummarize, err := s.ShouldAutoSummarize(ctx, tenantID, ownerActorID)
	if err != nil || !autoSummarize {
		return false
	}
	if _, trigErr := s.triggerSummaryRefresh(ctx, tenantID, ownerActorID, captureID); trigErr != nil {
		if s.logger != nil {
			s.logger.Warn("meeting_workspace.auto_summary_refresh_failed", "capture_session_id", captureID, "error", trigErr)
		}
		return false
	}
	return true
}

func nonNilStoredSegments(in []StoredSegment) []StoredSegment {
	if in == nil {
		return []StoredSegment{}
	}
	return in
}

func nonEmptyScopeID(primary, fallback string) string {
	if strings.TrimSpace(primary) != "" {
		return strings.TrimSpace(primary)
	}
	return strings.TrimSpace(fallback)
}

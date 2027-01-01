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

		allSegments, listErr := s.listCaptureSegmentsSummaryTx(ctx, q, input.OwnerActorID, lockedCapture)
		if listErr != nil {
			return listErr
		}
		timelineEnd := timelineOffsetMS + durationMS
		for _, seg := range allSegments {
			if end := seg.TimelineOffsetMS + seg.DurationMS; end > timelineEnd {
				timelineEnd = end
			}
		}

		segSummary := captureSegmentSummaryFromRow(row, len(storedUtterances), RetainedAudioSegmentRef{
			ObjectKey: resolvedAudio.ObjectKey,
			Filename:  resolvedAudio.Filename,
			MediaType: resolvedAudio.MediaType,
		}, hasAudio)
		for _, seg := range allSegments {
			if seg.SegmentID == row.ID {
				segSummary = seg
				break
			}
		}
		result = ResumeCaptureResult{
			MeetingID:                 lockedCapture.ID,
			Segment:                   segSummary,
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
		allSegments, listErr := s.listCaptureSegmentsSummaryTx(ctx, q, input.OwnerActorID, lockedCapture)
		if listErr != nil {
			return listErr
		}
		timelineEnd := completed.TimelineOffsetMs + completed.DurationMs
		for _, seg := range allSegments {
			if end := seg.TimelineOffsetMS + seg.DurationMS; end > timelineEnd {
				timelineEnd = end
			}
		}

		segSummary := captureSegmentSummaryFromRow(completed, len(storedUtterances), RetainedAudioSegmentRef{
			ObjectKey: resolvedAudio.ObjectKey,
			Filename:  resolvedAudio.Filename,
			MediaType: resolvedAudio.MediaType,
		}, hasAudio)
		for _, seg := range allSegments {
			if seg.SegmentID == completed.ID {
				segSummary = seg
				break
			}
		}
		result = ResumeCaptureResult{
			MeetingID:                 lockedCapture.ID,
			Segment:                   segSummary,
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

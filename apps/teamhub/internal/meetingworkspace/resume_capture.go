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

var canonicalASRSpeakerPattern = regexp.MustCompile(`^spk_[1-9][0-9]*$`)

// ContinuationTranscriptUtterance describes one ASR utterance captured during a
// resumed capture segment (segment-local millisecond offsets).
type ContinuationTranscriptUtterance struct {
	StartOffsetMS int64  `json:"start_offset_ms"`
	EndOffsetMS   int64  `json:"end_offset_ms"`
	SpeakerID     string `json:"speaker_id,omitempty"`
	Text          string `json:"text"`
}

// ContinuationAudioMetadata holds immutable audio file metadata for one
// resumed capture segment.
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
	LocalStartMS    int64
	LocalEndMS      int64
	MeetingStartMS  int64
	MeetingEndMS    int64
}

// ResolveMultiSegmentAudioTrimRanges maps a meeting-level transcript trim range
// [trimStartMS, trimEndMS] onto exact immutable per-segment audio slices without
// mutating or re-encoding prior audio segments (#1937 compatibility invariant).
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
	for _, seg := range ordered {
		if seg.DurationMS <= 0 {
			continue
		}
		segStart := seg.TimelineOffsetMS
		segEnd := seg.TimelineOffsetMS + seg.DurationMS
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
// a finalized, non-archived meeting with full idempotency-key enforcement.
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

	var result ResumeCaptureResult
	var replayed bool
	var finalizedNow bool

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
			return lockErr
		}
		if rec, found, lookErr := idempotency.Lookup(ctx, tx, idemKey, reqHash); lookErr != nil {
			if errors.Is(lookErr, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			}
			return lookErr
		} else if found && !rec.Reserved && len(rec.Body) > 0 {
			if unmarshalErr := json.Unmarshal(rec.Body, &result); unmarshalErr != nil {
				return fmt.Errorf("decode cached resume-capture response: %w", unmarshalErr)
			}
			replayed = true
			return nil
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

		maxIndex, maxErr := q.GetMeetingCaptureSegmentMaxIndex(ctx, lockedCapture.ID)
		if maxErr != nil {
			return fmt.Errorf("compute next capture segment index: %w", maxErr)
		}
		nextIndex := int(maxIndex) + 1
		timelineOffsetMS, offErr := s.computeMeetingTimelineEndTx(ctx, q, lockedCapture)
		if offErr != nil {
			return offErr
		}

		segID := idgen.New("mcseg")
		status := "recording"
		var endedAt pgtype.Timestamptz
		durationMS := max(int64(0), input.Audio.DurationMS)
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
		if input.Audio.SizeBytes > 0 {
			sizeParam = pgtype.Int8{Int64: input.Audio.SizeBytes, Valid: true}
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
			AudioObjectKey:               optionalText(input.Audio.ObjectKey),
			AudioDocumentID:              optionalText(input.Audio.DocumentID),
			AudioDocumentVersionID:       optionalText(input.Audio.DocumentVersionID),
			AudioFilename:                optionalText(input.Audio.Filename),
			AudioMediaType:               optionalText(input.Audio.MediaType),
			AudioSizeBytes:               sizeParam,
			AudioSha256:                  optionalText(strings.ToLower(strings.TrimSpace(input.Audio.SHA256))),
			TranscriptSegments:           transcriptJSON,
			EndedAt:                      endedAt,
		})
		if insErr != nil {
			var pgErr *pgconn.PgError
			if errors.As(insErr, &pgErr) && pgErr.Code == "23505" {
				return ErrMeetingCaptureInProgress
			}
			return fmt.Errorf("insert meeting capture segment: %w", insErr)
		}

		mergedCount := 0
		if input.Complete {
			finalizedNow = true
			mergedCount, err = s.mergeContinuationTranscriptTx(ctx, q, lockedCapture, input.OwnerActorID, row, storedUtterances)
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
			Segment:                   captureSegmentSummaryFromRow(row, len(storedUtterances)),
			TotalSegmentCount:         len(allSegments),
			MergedTranscriptSegments:  mergedCount,
			MeetingTimelineDurationMS: timelineEnd,
			CaptureSegments:           allSegments,
		}

		encoded, encErr := json.Marshal(result)
		if encErr != nil {
			return encErr
		}
		return idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
			ResourceID: row.ID,
			Status:     http.StatusOK,
			Body:       encoded,
		})
	})
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	if !replayed && finalizedNow {
		result.SummaryRefreshTriggered = s.maybeTriggerAutoSummaryRefresh(ctx, input.TenantID, input.OwnerActorID, capture.ID)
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

	var result ResumeCaptureResult
	var replayed bool

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
			return lockErr
		}
		if rec, found, lookErr := idempotency.Lookup(ctx, tx, idemKey, reqHash); lookErr != nil {
			if errors.Is(lookErr, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			}
			return lookErr
		} else if found && !rec.Reserved && len(rec.Body) > 0 {
			if unmarshalErr := json.Unmarshal(rec.Body, &result); unmarshalErr != nil {
				return fmt.Errorf("decode cached complete-segment response: %w", unmarshalErr)
			}
			replayed = true
			return nil
		}

		q := s.queries.WithTx(tx)
		if _, lockCapErr := tx.Exec(ctx, "SELECT id FROM public.capture_sessions WHERE id=$1 FOR UPDATE", capture.ID); lockCapErr != nil {
			return lockCapErr
		}
		existing, getErr := q.GetMeetingCaptureSegment(ctx, store.GetMeetingCaptureSegmentParams{
			ID:                      input.SegmentID,
			TenantID:                input.TenantID,
			MeetingCaptureSessionID: capture.ID,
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

		durationMS, storedUtterances := normalizeContinuationUtterances(
			existing.ID,
			int(existing.SegmentIndex),
			existing.TimelineOffsetMs,
			max(int64(0), input.Audio.DurationMS),
			input.TranscriptSegments,
		)
		transcriptJSON, err := json.Marshal(nonNilStoredSegments(storedUtterances))
		if err != nil {
			return err
		}
		var sizeParam pgtype.Int8
		if input.Audio.SizeBytes > 0 {
			sizeParam = pgtype.Int8{Int64: input.Audio.SizeBytes, Valid: true}
		}

		completed, compErr := q.CompleteMeetingCaptureSegment(ctx, store.CompleteMeetingCaptureSegmentParams{
			ID:                           existing.ID,
			TenantID:                     input.TenantID,
			MeetingCaptureSessionID:      capture.ID,
			ContinuationCaptureSessionID: optionalText(input.ContinuationCaptureSessionID),
			DurationMs:                   durationMS,
			AudioObjectKey:               optionalText(input.Audio.ObjectKey),
			AudioDocumentID:              optionalText(input.Audio.DocumentID),
			AudioDocumentVersionID:       optionalText(input.Audio.DocumentVersionID),
			AudioFilename:                optionalText(input.Audio.Filename),
			AudioMediaType:               optionalText(input.Audio.MediaType),
			AudioSizeBytes:               sizeParam,
			AudioSha256:                  optionalText(strings.ToLower(strings.TrimSpace(input.Audio.SHA256))),
			TranscriptSegments:           transcriptJSON,
		})
		if errors.Is(compErr, pgx.ErrNoRows) {
			return ErrMeetingNotEligible
		}
		if compErr != nil {
			return fmt.Errorf("complete meeting capture segment: %w", compErr)
		}

		mergedCount, mergeErr := s.mergeContinuationTranscriptTx(ctx, q, capture, input.OwnerActorID, completed, storedUtterances)
		if mergeErr != nil {
			return mergeErr
		}
		allSegments, listErr := s.listCaptureSegmentsSummaryTx(ctx, q, capture)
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
			MeetingID:                 capture.ID,
			Segment:                   captureSegmentSummaryFromRow(completed, len(storedUtterances)),
			TotalSegmentCount:         len(allSegments),
			MergedTranscriptSegments:  mergedCount,
			MeetingTimelineDurationMS: timelineEnd,
			CaptureSegments:           allSegments,
		}
		encoded, encErr := json.Marshal(result)
		if encErr != nil {
			return encErr
		}
		return idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
			ResourceID: completed.ID,
			Status:     http.StatusOK,
			Body:       encoded,
		})
	})
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	if !replayed {
		result.SummaryRefreshTriggered = s.maybeTriggerAutoSummaryRefresh(ctx, input.TenantID, input.OwnerActorID, capture.ID)
	}
	return result, nil
}

func ensureCaptureResumable(ctx context.Context, q *store.Queries, capture store.AuthorizeMeetingWorkspaceCaptureRow) error {
	if capture.IsHidden || capture.HiddenAt.Valid {
		return ErrMeetingArchived
	}
	switch capture.Status {
	case "starting", "recording", "finalizing", "recovering":
		return ErrMeetingCaptureInProgress
	case "finalized":
		// Allowed unless a continuation segment is already active.
	default:
		return ErrMeetingNotEligible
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

func (s *Service) computeMeetingTimelineEndTx(
	ctx context.Context,
	q *store.Queries,
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
) (int64, error) {
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	endMS := int64(0)
	if capture.TranscriptEndOffsetMs.Valid && capture.TranscriptEndOffsetMs.Int64 > baseOffset {
		endMS = capture.TranscriptEndOffsetMs.Int64 - baseOffset
	}
	outputs, err := q.ListCaptureMediaOutputsForMeeting(ctx, capture.ID)
	if err != nil {
		return 0, fmt.Errorf("list base audio outputs: %w", err)
	}
	for _, out := range outputs {
		if out.DurationMs > endMS {
			endMS = out.DurationMs
		}
	}
	segments, err := q.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
		TenantID:                capture.TenantID,
		MeetingCaptureSessionID: capture.ID,
	})
	if err != nil {
		return 0, fmt.Errorf("list continuation segments: %w", err)
	}
	for _, seg := range segments {
		if segEnd := seg.TimelineOffsetMs + seg.DurationMs; segEnd > endMS {
			endMS = segEnd
		}
	}
	return endMS, nil
}

func (s *Service) listCaptureSegmentsSummaryTx(
	ctx context.Context,
	q *store.Queries,
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
) ([]CaptureSegmentSummary, error) {
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	baseDuration := int64(0)
	if capture.TranscriptEndOffsetMs.Valid && capture.TranscriptEndOffsetMs.Int64 > baseOffset {
		baseDuration = capture.TranscriptEndOffsetMs.Int64 - baseOffset
	}
	baseObjectKey := ""
	baseDocID := capture.DocumentID.String
	baseVerID := capture.DocumentVersionID.String
	baseFilename := ""
	if baseDocID == "" {
		baseDocID = capture.SourceAudioDocumentID.String
		baseVerID = capture.SourceAudioDocumentVersionID.String
	}
	if outputs, err := q.ListCaptureMediaOutputsForMeeting(ctx, capture.ID); err == nil && len(outputs) > 0 {
		for _, out := range outputs {
			if out.DurationMs > baseDuration {
				baseDuration = out.DurationMs
			}
			if baseObjectKey == "" && strings.TrimSpace(out.ObjectKey) != "" {
				baseObjectKey = out.ObjectKey
				baseFilename = out.Filename
				if baseDocID == "" && out.DocumentID.Valid {
					baseDocID = out.DocumentID.String
				}
				if baseVerID == "" && out.DocumentVersionID.Valid {
					baseVerID = out.DocumentVersionID.String
				}
			}
		}
	}

	var baseDeletedAt *time.Time
	if capture.AudioDeletedAt.Valid {
		ts := capture.AudioDeletedAt.Time.UTC()
		baseDeletedAt = &ts
	}
	baseEnded := capture.UpdatedAt.Time.UTC()
	baseRetained := baseDeletedAt == nil && (baseObjectKey != "" || baseDocID != "")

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

	rows, err := q.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
		TenantID:                capture.TenantID,
		MeetingCaptureSessionID: capture.ID,
	})
	if err != nil {
		return nil, fmt.Errorf("list meeting capture segments: %w", err)
	}
	for _, row := range rows {
		var segEntries []StoredSegment
		_ = json.Unmarshal(row.TranscriptSegments, &segEntries)
		summary = append(summary, captureSegmentSummaryFromRow(row, len(segEntries)))
	}
	return summary, nil
}

func captureSegmentSummaryFromRow(row store.MeetingCaptureSegment, transcriptEntries int) CaptureSegmentSummary {
	item := CaptureSegmentSummary{
		SegmentID:         row.ID,
		SegmentIndex:      int(row.SegmentIndex),
		Status:            row.Status,
		TimelineOffsetMS:  row.TimelineOffsetMs,
		DurationMS:        row.DurationMs,
		AudioRetained:     !row.AudioDeletedAt.Valid && (row.AudioObjectKey.Valid || row.AudioDocumentID.Valid),
		AudioObjectKey:    row.AudioObjectKey.String,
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
	ownerActorID string,
	segment store.MeetingCaptureSegment,
	utterances []StoredSegment,
) (int, error) {
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	maxAbsoluteEnd := baseOffset + segment.TimelineOffsetMs + segment.DurationMs

	insertedCount := 0
	appendedForRevision := make([]StoredSegment, 0, len(utterances))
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
			row, insErr := q.InsertMergedVoiceTranscriptSegment(ctx, store.InsertMergedVoiceTranscriptSegmentParams{
				ID:               utt.ID,
				EventID:          fmt.Sprintf("ev_%s_%d", segment.ID, i),
				VoiceSessionID:   capture.VoiceSessionID.String,
				CaptureSessionID: capture.ID,
				MediaEpoch:       segment.SegmentIndex,
				StartOffsetMs:    absStart,
				EndOffsetMs:      absEnd,
				Text:             utt.Text,
				NormalizedText:   strings.ToLower(strings.TrimSpace(utt.Text)),
				SpeakerID:        speakerParam,
			})
			if insErr != nil && !errors.Is(insErr, pgx.ErrNoRows) {
				return 0, fmt.Errorf("insert merged voice transcript segment: %w", insErr)
			}
			if insErr == nil {
				insertedCount++
				utt.ID = row.ID
				utt.SourceSegmentIDs = []string{row.ID}
			}
		}
		utt.StartOffsetMS = absStart
		utt.EndOffsetMS = absEnd
		appendedForRevision = append(appendedForRevision, utt)
	}

	if err := q.AdvanceCaptureTranscriptEndOffset(ctx, store.AdvanceCaptureTranscriptEndOffsetParams{
		CaptureSessionID: capture.ID,
		TenantID:         capture.TenantID,
		MinEndOffsetMs:   maxAbsoluteEnd,
	}); err != nil {
		return 0, fmt.Errorf("advance capture transcript end offset: %w", err)
	}

	// If the owner already had non-destructive transcript edits, append the new
	// continuation utterances chronologically while preserving every prior edit.
	if len(appendedForRevision) > 0 {
		revRow, revErr := q.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
			TenantID:         capture.TenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: capture.ID,
		})
		if revErr == nil {
			var existing []StoredSegment
			if decErr := json.Unmarshal(revRow.Segments, &existing); decErr != nil {
				return 0, fmt.Errorf("decode transcript revision for merge: %w", decErr)
			}
			existing = append(existing, appendedForRevision...)
			encoded, encErr := json.Marshal(existing)
			if encErr != nil {
				return 0, encErr
			}
			if _, upErr := q.UpdateMeetingTranscriptRevisionCAS(ctx, store.UpdateMeetingTranscriptRevisionCASParams{
				TenantID:         capture.TenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: capture.ID,
				Segments:         encoded,
				HasEdits:         revRow.HasEdits,
				ExpectedVersion:  revRow.Version,
			}); upErr != nil {
				return 0, fmt.Errorf("append merged utterances to transcript revision: %w", upErr)
			}
		} else if !errors.Is(revErr, pgx.ErrNoRows) {
			return 0, fmt.Errorf("read transcript revision for merge: %w", revErr)
		}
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

var sha256HexPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

func normalizeContinuationUtterances(
	segID string,
	segmentIndex int,
	timelineOffsetMS int64,
	declaredDurationMS int64,
	utterances []ContinuationTranscriptUtterance,
) (int64, []StoredSegment) {
	sorted := slices.Clone(utterances)
	slices.SortFunc(sorted, func(a, b ContinuationTranscriptUtterance) int {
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
	var lastStart, lastEnd int64 = -1, -1
	for i, u := range sorted {
		localStart := u.StartOffsetMS
		localEnd := u.EndOffsetMS
		if localEnd > durationMS {
			durationMS = localEnd
		}
		startMS := timelineOffsetMS + localStart
		endMS := timelineOffsetMS + localEnd
		// Prevent duplicate (start_offset_ms, end_offset_ms) collisions on the
		// unique speech window index within the same media_epoch.
		if startMS == lastStart && endMS == lastEnd {
			endMS++
		}
		lastStart, lastEnd = startMS, endMS
		id := fmt.Sprintf("vseg_%s_%d", segID, i)
		out = append(out, StoredSegment{
			ID:                  id,
			SourceSegmentIDs:    []string{id},
			StartOffsetMS:       startMS,
			EndOffsetMS:         endMS,
			SpeakerID:           strings.TrimSpace(u.SpeakerID),
			Text:                strings.TrimSpace(u.Text),
			Edited:              false,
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

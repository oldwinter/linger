package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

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

func ensureOriginalTranscriptReady(capture store.AuthorizeMeetingWorkspaceCaptureRow) error {
	if !capture.TranscriptDocumentID.Valid || !capture.TranscriptDocumentVersionID.Valid {
		return ErrMeetingCaptureInProgress
	}
	if capture.TranscriptRecoveryStatus.Valid &&
		(capture.TranscriptRecoveryStatus.String == "pending" || capture.TranscriptRecoveryStatus.String == "running") {
		return ErrMeetingCaptureInProgress
	}
	return nil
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
	if err := ensureOriginalTranscriptReady(capture); err != nil {
		return err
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
	requesterActorID string,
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

	baseObjectKey := ""
	baseFilename := ""
	if seg0OK {
		baseObjectKey = seg0Ref.ObjectKey
		baseFilename = seg0Ref.Filename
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
	baseRetained := baseDeletedAt == nil && seg0OK && validAudioObjectKey(baseObjectKey)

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
		segRef, segOK, segErr := s.resolveContinuationSegmentAudioRefTx(ctx, q, requesterActorID, capture, row, deletedKeys)
		if segErr != nil {
			return nil, segErr
		}
		summary = append(summary, captureSegmentSummaryFromRow(row, len(segEntries), segRef, segOK))
	}
	return summary, nil
}

func captureSegmentSummaryFromRow(
	row store.MeetingCaptureSegment,
	transcriptEntries int,
	resolved RetainedAudioSegmentRef,
	hasVerifiedAudio bool,
) CaptureSegmentSummary {
	objKey := ""
	filename := row.AudioFilename.String
	retained := false
	if hasVerifiedAudio && !row.AudioDeletedAt.Valid && validAudioObjectKey(resolved.ObjectKey) {
		objKey = resolved.ObjectKey
		if strings.TrimSpace(resolved.Filename) != "" {
			filename = resolved.Filename
		}
		retained = true
	}
	item := CaptureSegmentSummary{
		SegmentID:         row.ID,
		SegmentIndex:      int(row.SegmentIndex),
		Status:            row.Status,
		TimelineOffsetMS:  row.TimelineOffsetMs,
		DurationMS:        row.DurationMs,
		AudioRetained:     retained,
		AudioObjectKey:    objKey,
		AudioDocumentID:   row.AudioDocumentID.String,
		AudioVersionID:    row.AudioDocumentVersionID.String,
		AudioFilename:     filename,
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

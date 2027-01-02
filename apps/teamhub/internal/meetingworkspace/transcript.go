package meetingworkspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/bits"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

const (
	// MaxSegmentTextRunes bounds a single transcript segment's text length.
	MaxSegmentTextRunes = 20_000
	// MaxTranscriptSegments bounds the total number of segments a transcript
	// revision may grow to via split_segment operations.
	MaxTranscriptSegments = 2_000
	// MaxTranscriptTotalRunes bounds total text runes across all segments in a
	// transcript revision to prevent edit/split amplification DoS.
	MaxTranscriptTotalRunes = 1_000_000
	// MaxTranscriptTotalSourceRefs bounds total source_segment_ids entries across
	// all segments to prevent merge-then-split metadata amplification DoS.
	MaxTranscriptTotalSourceRefs = 20_000
	// MaxMergeSegments bounds how many segments one merge_segments request may combine.
	MaxMergeSegments = 200
	// MaxTranscriptRevisionBytes bounds the serialized JSON size of a stored
	// transcript revision as defense-in-depth before persistence.
	MaxTranscriptRevisionBytes = 4 << 20
)

// ErrInvalidTranscriptEdit reports a structurally invalid transcript edit,
// split, merge, or speaker assignment request.
var ErrInvalidTranscriptEdit = errors.New("transcript edit request is invalid")

// StoredSegment is the persisted non-destructive revision representation of one
// transcript utterance. Original ASR rows in voice_transcript_segments remain
// immutable and are linked via SourceSegmentIDs. CaptureSegmentID carries the
// immutable resumed continuation segment ID (empty for segment 0 original audio).
type StoredSegment struct {
	ID                  string   `json:"id"`
	SourceSegmentIDs    []string `json:"source_segment_ids"`
	StartOffsetMS       int64    `json:"start_offset_ms"`
	EndOffsetMS         int64    `json:"end_offset_ms"`
	SpeakerID           string   `json:"speaker_id,omitempty"`
	Text                string   `json:"text"`
	Edited              bool     `json:"edited"`
	SplitFromID         string   `json:"split_from_id,omitempty"`
	MergedFromIDs       []string `json:"merged_from_ids,omitempty"`
	CaptureSegmentID    string   `json:"capture_segment_id,omitempty"`
	CaptureSegmentIndex int      `json:"capture_segment_index,omitempty"`
}

// ResolvedSegment enriches a StoredSegment with resolved speaker display name,
// self-speaker attribution, and optional Personal Wiki contact links.
type ResolvedSegment struct {
	StoredSegment
	SpeakerName       string
	SpeakerIsSelf     bool
	WikiContactID     string
	ContactDocumentID string
}

// TranscriptEditInput describes one atomic transcript edit operation.
type TranscriptEditInput struct {
	Operation       string
	ExpectedVersion int
	SegmentID       string
	SegmentIDs      []string
	Text            string
	SplitOffsetMS   *int64
	FirstText       string
	SecondText      string
	SpeakerID       string
	FirstSpeakerID  string
	SecondSpeakerID string
}

// SegmentsFromOriginal converts immutable voice_transcript_segments rows into
// initial StoredSegments preserving exact ASR timestamps and IDs. Runtime
// recorder restart media_epochs belong to original capture segment 0 and are
// NEVER conflated with resumed continuation segments.
func SegmentsFromOriginal(rows []store.VoiceTranscriptSegment, clipEndMS *int64) []StoredSegment {
	out := make([]StoredSegment, 0, len(rows))
	for _, row := range rows {
		endMS := row.EndOffsetMs
		if clipEndMS != nil && *clipEndMS > row.StartOffsetMs && endMS > *clipEndMS {
			endMS = *clipEndMS
		}
		if endMS <= row.StartOffsetMs {
			continue
		}
		text := strings.TrimSpace(row.Text)
		if text == "" {
			continue
		}
		speakerID := ""
		if row.SpeakerID.Valid {
			speakerID = strings.TrimSpace(row.SpeakerID.String)
		}
		out = append(out, StoredSegment{
			ID:                  row.ID,
			SourceSegmentIDs:    []string{row.ID},
			StartOffsetMS:       row.StartOffsetMs,
			EndOffsetMS:         endMS,
			SpeakerID:           speakerID,
			Text:                text,
			Edited:              false,
			CaptureSegmentID:    strings.TrimSpace(row.CaptureSegmentID.String),
			CaptureSegmentIndex: 0,
		})
	}
	return out
}

// SegmentsFromJoinedOriginal converts joined original + resumed
// voice_transcript_segments rows carrying explicit capture_segment_id and
// capture_segment_index (0 for original runtime restart media_epochs;
// 1..N strictly for finalized Resume Listening continuation segments).
func SegmentsFromJoinedOriginal(rows []store.ListMeetingJoinedOriginalTranscriptSegmentsRow, clipEndMS *int64) []StoredSegment {
	out := make([]StoredSegment, 0, len(rows))
	for _, row := range rows {
		endMS := row.EndOffsetMs
		if clipEndMS != nil && *clipEndMS > row.StartOffsetMs && endMS > *clipEndMS {
			endMS = *clipEndMS
		}
		if endMS <= row.StartOffsetMs {
			continue
		}
		text := strings.TrimSpace(row.Text)
		if text == "" {
			continue
		}
		speakerID := ""
		if row.SpeakerID.Valid {
			speakerID = strings.TrimSpace(row.SpeakerID.String)
		}
		capSegID := strings.TrimSpace(row.CaptureSegmentID.String)
		capSegIdx := 0
		if capSegID != "" && row.CaptureSegmentIndex > 0 {
			capSegIdx = int(row.CaptureSegmentIndex)
		}
		out = append(out, StoredSegment{
			ID:                  row.ID,
			SourceSegmentIDs:    []string{row.ID},
			StartOffsetMS:       row.StartOffsetMs,
			EndOffsetMS:         endMS,
			SpeakerID:           speakerID,
			Text:                text,
			Edited:              false,
			CaptureSegmentID:    capSegID,
			CaptureSegmentIndex: capSegIdx,
		})
	}
	return out
}

// OverlayMissingContinuationSegments merges any newly appended continuation
// utterances from original into an owner's existing transcript revision keyed
// by immutable source segment ID / capture_segment_id so prior editors see
// continuation speech without losing their own edits.
func OverlayMissingContinuationSegments(revision []StoredSegment, original []StoredSegment) []StoredSegment {
	coveredSourceIDs := make(map[string]struct{}, len(revision)*2)
	coveredCaptureSegIDs := make(map[string]struct{}, 4)
	isRetranscribed := false
	for _, seg := range revision {
		if strings.HasPrefix(seg.ID, "rseg_") {
			isRetranscribed = true
		}
		if seg.ID != "" {
			coveredSourceIDs[seg.ID] = struct{}{}
		}
		for _, src := range seg.SourceSegmentIDs {
			if src != "" {
				coveredSourceIDs[src] = struct{}{}
			}
		}
		if seg.CaptureSegmentID != "" {
			coveredCaptureSegIDs[seg.CaptureSegmentID] = struct{}{}
		}
	}

	var missing []StoredSegment
	for _, orig := range original {
		if orig.CaptureSegmentID == "" && orig.CaptureSegmentIndex == 0 {
			continue
		}
		if _, hasSrc := coveredSourceIDs[orig.ID]; hasSrc {
			continue
		}
		if isRetranscribed && orig.CaptureSegmentID != "" {
			if _, hasCapSeg := coveredCaptureSegIDs[orig.CaptureSegmentID]; hasCapSeg {
				continue
			}
		}
		copied := orig
		copied.SourceSegmentIDs = append([]string(nil), orig.SourceSegmentIDs...)
		missing = append(missing, copied)
	}
	if len(missing) == 0 {
		return revision
	}
	merged := make([]StoredSegment, 0, len(revision)+len(missing))
	merged = append(merged, revision...)
	merged = append(merged, missing...)
	slices.SortStableFunc(merged, func(a, b StoredSegment) int {
		if a.CaptureSegmentIndex != b.CaptureSegmentIndex {
			return a.CaptureSegmentIndex - b.CaptureSegmentIndex
		}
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
	return merged
}

// ApplyTranscriptEdit applies one atomic edit, split, merge, speaker assignment,
// or reset operation to a copy of current segments without mutating original ASR.
func ApplyTranscriptEdit(
	current []StoredSegment,
	original []StoredSegment,
	input TranscriptEditInput,
) ([]StoredSegment, bool, error) {
	if input.Operation == "split_segment" && len(current) >= MaxTranscriptSegments {
		return nil, false, fmt.Errorf("%w: transcript segment limit (%d) reached", ErrInvalidTranscriptEdit, MaxTranscriptSegments)
	}
	if input.Operation == "merge_segments" && (len(input.SegmentIDs) < 2 || len(input.SegmentIDs) > MaxMergeSegments || len(input.SegmentIDs) > len(current)) {
		return nil, false, fmt.Errorf("%w: merge requires between 2 and %d adjacent segment_ids", ErrInvalidTranscriptEdit, MaxMergeSegments)
	}
	if input.Operation == "reset_to_original" {
		if err := validateTranscriptAggregateCaps(original); err != nil {
			return nil, false, err
		}
		return cloneStoredSegments(original), false, nil
	}

	working := cloneStoredSegments(current)

	switch input.Operation {
	case "edit_text":
		idx := findSegmentIndex(working, input.SegmentID)
		if idx < 0 {
			return nil, false, fmt.Errorf("%w: segment %q not found", ErrInvalidTranscriptEdit, input.SegmentID)
		}
		text := strings.TrimSpace(input.Text)
		newRunes := utf8.RuneCountInString(text)
		if text == "" || newRunes > MaxSegmentTextRunes {
			return nil, false, fmt.Errorf("%w: text must be 1..%d characters", ErrInvalidTranscriptEdit, MaxSegmentTextRunes)
		}
		totalRunes, _ := transcriptTotals(working)
		oldRunes := utf8.RuneCountInString(working[idx].Text)
		if totalRunes-oldRunes+newRunes > MaxTranscriptTotalRunes {
			return nil, false, fmt.Errorf("%w: transcript total text limit (%d characters) exceeded", ErrInvalidTranscriptEdit, MaxTranscriptTotalRunes)
		}
		working[idx].Text = text
		working[idx].Edited = true
		return working, true, nil

	case "split_segment":
		idx := findSegmentIndex(working, input.SegmentID)
		if idx < 0 {
			return nil, false, fmt.Errorf("%w: segment %q not found", ErrInvalidTranscriptEdit, input.SegmentID)
		}
		firstText := strings.TrimSpace(input.FirstText)
		secondText := strings.TrimSpace(input.SecondText)
		firstRunes := utf8.RuneCountInString(firstText)
		secondRunes := utf8.RuneCountInString(secondText)
		if firstText == "" || secondText == "" ||
			firstRunes > MaxSegmentTextRunes ||
			secondRunes > MaxSegmentTextRunes {
			return nil, false, fmt.Errorf("%w: split requires non-empty first_text and second_text", ErrInvalidTranscriptEdit)
		}
		target := working[idx]
		totalRunes, totalSourceRefs := transcriptTotals(working)
		targetRunes := utf8.RuneCountInString(target.Text)
		if totalRunes-targetRunes+firstRunes+secondRunes > MaxTranscriptTotalRunes {
			return nil, false, fmt.Errorf("%w: transcript total text limit (%d characters) exceeded", ErrInvalidTranscriptEdit, MaxTranscriptTotalRunes)
		}
		if totalSourceRefs+len(target.SourceSegmentIDs) > MaxTranscriptTotalSourceRefs {
			return nil, false, fmt.Errorf("%w: transcript source reference limit (%d) exceeded", ErrInvalidTranscriptEdit, MaxTranscriptTotalSourceRefs)
		}
		if target.StartOffsetMS < 0 || target.EndOffsetMS < 0 || target.EndOffsetMS <= target.StartOffsetMS {
			return nil, false, fmt.Errorf("%w: segment timestamps are invalid", ErrInvalidTranscriptEdit)
		}
		duration := uint64(target.EndOffsetMS) - uint64(target.StartOffsetMS)
		if duration < 2 {
			return nil, false, fmt.Errorf("%w: segment duration is too short to split", ErrInvalidTranscriptEdit)
		}
		var splitMS int64
		if input.SplitOffsetMS != nil {
			splitMS = *input.SplitOffsetMS
		} else {
			firstLen := uint64(firstRunes)
			totalLen := firstLen + uint64(secondRunes)
			offset := proportionalSplitOffset(duration, firstLen, totalLen)
			// Safe because 1 <= offset < duration and StartOffsetMS + duration == EndOffsetMS <= math.MaxInt64.
			splitMS = int64(uint64(target.StartOffsetMS) + offset)
		}
		if splitMS <= target.StartOffsetMS || splitMS >= target.EndOffsetMS {
			return nil, false, fmt.Errorf("%w: split_offset_ms must be strictly between %d and %d", ErrInvalidTranscriptEdit, target.StartOffsetMS, target.EndOffsetMS)
		}
		firstSpeaker := target.SpeakerID
		if spk := strings.TrimSpace(input.FirstSpeakerID); spk != "" {
			if !speakerIDPattern.MatchString(spk) {
				return nil, false, fmt.Errorf("%w: invalid first_speaker_id", ErrInvalidTranscriptEdit)
			}
			firstSpeaker = spk
		}
		secondSpeaker := target.SpeakerID
		if spk := strings.TrimSpace(input.SecondSpeakerID); spk != "" {
			if !speakerIDPattern.MatchString(spk) {
				return nil, false, fmt.Errorf("%w: invalid second_speaker_id", ErrInvalidTranscriptEdit)
			}
			secondSpeaker = spk
		}
		first := StoredSegment{
			ID:                  idgen.New("tseg"),
			SourceSegmentIDs:    append([]string(nil), target.SourceSegmentIDs...),
			StartOffsetMS:       target.StartOffsetMS,
			EndOffsetMS:         splitMS,
			SpeakerID:           firstSpeaker,
			Text:                firstText,
			Edited:              true,
			SplitFromID:         target.ID,
			CaptureSegmentID:    target.CaptureSegmentID,
			CaptureSegmentIndex: target.CaptureSegmentIndex,
		}
		second := StoredSegment{
			ID:                  idgen.New("tseg"),
			SourceSegmentIDs:    append([]string(nil), target.SourceSegmentIDs...),
			StartOffsetMS:       splitMS,
			EndOffsetMS:         target.EndOffsetMS,
			SpeakerID:           secondSpeaker,
			Text:                secondText,
			Edited:              true,
			SplitFromID:         target.ID,
			CaptureSegmentID:    target.CaptureSegmentID,
			CaptureSegmentIndex: target.CaptureSegmentIndex,
		}
		next := make([]StoredSegment, 0, len(working)+1)
		next = append(next, working[:idx]...)
		next = append(next, first, second)
		next = append(next, working[idx+1:]...)
		return next, true, nil

	case "merge_segments":
		indexByID := make(map[string]int, len(working))
		for i, seg := range working {
			if _, exists := indexByID[seg.ID]; !exists {
				indexByID[seg.ID] = i
			}
		}
		indices := make([]int, len(input.SegmentIDs))
		for i, id := range input.SegmentIDs {
			idx, ok := indexByID[id]
			if !ok {
				return nil, false, fmt.Errorf("%w: segment %q not found", ErrInvalidTranscriptEdit, id)
			}
			indices[i] = idx
		}
		slices.Sort(indices)
		for i := 1; i < len(indices); i++ {
			if indices[i] != indices[i-1]+1 {
				return nil, false, fmt.Errorf("%w: merged segments must be strictly adjacent", ErrInvalidTranscriptEdit)
			}
		}
		firstIdx := indices[0]
		lastIdx := indices[len(indices)-1]
		speakerID := working[firstIdx].SpeakerID
		captureSegID := working[firstIdx].CaptureSegmentID
		captureSegIdx := working[firstIdx].CaptureSegmentIndex
		mergedStart := working[firstIdx].StartOffsetMS
		mergedEnd := working[firstIdx].EndOffsetMS
		var textParts []string
		var sourceIDs []string
		var mergedIDs []string
		for idx := firstIdx; idx <= lastIdx; idx++ {
			seg := working[idx]
			if seg.StartOffsetMS < 0 || seg.EndOffsetMS < 0 || seg.EndOffsetMS < seg.StartOffsetMS {
				return nil, false, fmt.Errorf("%w: segment %q has invalid timestamps", ErrInvalidTranscriptEdit, seg.ID)
			}
			if idx > firstIdx && seg.StartOffsetMS < working[idx-1].StartOffsetMS {
				return nil, false, fmt.Errorf("%w: merged segment timestamps must be monotonic", ErrInvalidTranscriptEdit)
			}
			if seg.EndOffsetMS > mergedEnd {
				mergedEnd = seg.EndOffsetMS
			}
			if seg.SpeakerID != speakerID {
				return nil, false, fmt.Errorf("%w: cannot merge segments with different speakers (%q vs %q)", ErrInvalidTranscriptEdit, speakerID, seg.SpeakerID)
			}
			if seg.CaptureSegmentIndex != captureSegIdx || seg.CaptureSegmentID != captureSegID {
				return nil, false, fmt.Errorf("%w: cannot merge utterances across different capture segments", ErrInvalidTranscriptEdit)
			}
			textParts = append(textParts, strings.TrimSpace(seg.Text))
			mergedIDs = append(mergedIDs, seg.ID)
			for _, src := range seg.SourceSegmentIDs {
				if !slices.Contains(sourceIDs, src) {
					sourceIDs = append(sourceIDs, src)
				}
			}
		}
		if mergedStart < 0 || mergedEnd < mergedStart {
			return nil, false, fmt.Errorf("%w: merged segment timestamps are invalid", ErrInvalidTranscriptEdit)
		}
		mergedText := strings.TrimSpace(strings.Join(textParts, " "))
		if utf8.RuneCountInString(mergedText) > MaxSegmentTextRunes {
			return nil, false, fmt.Errorf("%w: merged segment exceeds max text length", ErrInvalidTranscriptEdit)
		}
		merged := StoredSegment{
			ID:                  idgen.New("tseg"),
			SourceSegmentIDs:    sourceIDs,
			StartOffsetMS:       mergedStart,
			EndOffsetMS:         mergedEnd,
			SpeakerID:           speakerID,
			Text:                mergedText,
			Edited:              true,
			MergedFromIDs:       mergedIDs,
			CaptureSegmentID:    captureSegID,
			CaptureSegmentIndex: captureSegIdx,
		}
		next := make([]StoredSegment, 0, len(working)-(lastIdx-firstIdx))
		next = append(next, working[:firstIdx]...)
		next = append(next, merged)
		next = append(next, working[lastIdx+1:]...)
		return next, true, nil

	case "assign_segment_speaker":
		idx := findSegmentIndex(working, input.SegmentID)
		if idx < 0 {
			return nil, false, fmt.Errorf("%w: segment %q not found", ErrInvalidTranscriptEdit, input.SegmentID)
		}
		speakerID := strings.TrimSpace(input.SpeakerID)
		if speakerID != "" && !speakerIDPattern.MatchString(speakerID) {
			return nil, false, fmt.Errorf("%w: invalid speaker_id %q", ErrInvalidTranscriptEdit, speakerID)
		}
		working[idx].SpeakerID = speakerID
		working[idx].Edited = true
		return working, true, nil

	default:
		return nil, false, fmt.Errorf("%w: unsupported operation %q", ErrInvalidTranscriptEdit, input.Operation)
	}
}

func cloneStoredSegments(segments []StoredSegment) []StoredSegment {
	out := make([]StoredSegment, len(segments))
	for i, seg := range segments {
		copied := seg
		copied.SourceSegmentIDs = append([]string(nil), seg.SourceSegmentIDs...)
		if len(seg.MergedFromIDs) > 0 {
			copied.MergedFromIDs = append([]string(nil), seg.MergedFromIDs...)
		}
		out[i] = copied
	}
	return out
}

func validateTranscriptAggregateCaps(segments []StoredSegment) error {
	if len(segments) > MaxTranscriptSegments {
		return fmt.Errorf("%w: transcript segment limit (%d) exceeded", ErrInvalidTranscriptEdit, MaxTranscriptSegments)
	}
	totalRunes, totalSourceRefs := transcriptTotals(segments)
	if totalRunes > MaxTranscriptTotalRunes {
		return fmt.Errorf("%w: transcript total text limit (%d characters) exceeded", ErrInvalidTranscriptEdit, MaxTranscriptTotalRunes)
	}
	if totalSourceRefs > MaxTranscriptTotalSourceRefs {
		return fmt.Errorf("%w: transcript source reference limit (%d) exceeded", ErrInvalidTranscriptEdit, MaxTranscriptTotalSourceRefs)
	}
	return nil
}

// proportionalSplitOffset computes floor((duration * firstLen) / totalLen)
// using 128-bit unsigned arithmetic and clamps the result into [1, duration-1].
// Callers must pass duration >= 2 and 1 <= firstLen < totalLen.
func proportionalSplitOffset(duration, firstLen, totalLen uint64) uint64 {
	hi, lo := bits.Mul64(duration, firstLen)
	quo, _ := bits.Div64(hi, lo, totalLen)
	if quo == 0 {
		return 1
	}
	if quo >= duration {
		return duration - 1
	}
	return quo
}

func transcriptTotals(segments []StoredSegment) (totalRunes int, totalSourceRefs int) {
	for _, seg := range segments {
		totalRunes += utf8.RuneCountInString(seg.Text)
		totalSourceRefs += len(seg.SourceSegmentIDs)
	}
	return totalRunes, totalSourceRefs
}

func saturatingSubNonNegative(value, base int64) int64 {
	if value <= base {
		return 0
	}
	diff := uint64(value) - uint64(base)
	if diff > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(diff)
}

func findSegmentIndex(segments []StoredSegment, id string) int {
	for i, seg := range segments {
		if seg.ID == id {
			return i
		}
	}
	return -1
}

// RenderResolvedTranscriptMarkdown renders the revised transcript with
// [HH:MM:SS - HH:MM:SS] time cues compatible with #1937 WAV + VTT clip export,
// emitting a clean divider whenever CaptureSegmentIndex advances after Resume Listening.
func RenderResolvedTranscriptMarkdown(segments []ResolvedSegment, baseOffsetMS int64, generatedAt time.Time) string {
	var out strings.Builder
	out.WriteString(transcriptHeading(generatedAt))
	headerLen := out.Len()
	prevCaptureSeg := -1
	for _, seg := range segments {
		text := strings.TrimSpace(seg.Text)
		if text == "" {
			continue
		}
		if prevCaptureSeg >= 0 && seg.CaptureSegmentIndex > prevCaptureSeg {
			fmt.Fprintf(&out, "--- Resumed Capture Segment %d ---\n\n", seg.CaptureSegmentIndex)
		}
		prevCaptureSeg = seg.CaptureSegmentIndex
		startMS := saturatingSubNonNegative(seg.StartOffsetMS, baseOffsetMS)
		endMS := max(startMS, saturatingSubNonNegative(seg.EndOffsetMS, baseOffsetMS))
		out.WriteString(formatTranscriptRange(startMS, endMS))
		out.WriteString(" ")
		if label := strings.TrimSpace(seg.SpeakerName); label != "" {
			out.WriteString(label)
			out.WriteString(": ")
		}
		out.WriteString(text)
		out.WriteString("\n\n")
	}
	if out.Len() == headerLen {
		out.WriteString("No speech was recognized.\n")
	}
	return strings.TrimRight(out.String(), "\n") + "\n"
}

// RenderOriginalTranscriptMarkdown renders the immutable raw ASR archive in the
// canonical capture completion format, preserving capture segment dividers.
func RenderOriginalTranscriptMarkdown(segments []StoredSegment, baseOffsetMS int64, generatedAt time.Time) string {
	var out strings.Builder
	out.WriteString(transcriptHeading(generatedAt))
	headerLen := out.Len()
	prevCaptureSeg := -1
	for _, seg := range segments {
		text := strings.TrimSpace(seg.Text)
		if text == "" {
			continue
		}
		if prevCaptureSeg >= 0 && seg.CaptureSegmentIndex > prevCaptureSeg {
			fmt.Fprintf(&out, "--- Resumed Capture Segment %d ---\n\n", seg.CaptureSegmentIndex)
		}
		prevCaptureSeg = seg.CaptureSegmentIndex
		startMS := saturatingSubNonNegative(seg.StartOffsetMS, baseOffsetMS)
		endMS := max(startMS, saturatingSubNonNegative(seg.EndOffsetMS, baseOffsetMS))
		out.WriteString(formatTranscriptRange(startMS, endMS))
		out.WriteString(" ")
		if label := voicetranscription.SpeakerLabel(seg.SpeakerID); label != "" {
			out.WriteString(label)
			out.WriteString(" ")
		}
		out.WriteString(text)
		out.WriteString("\n\n")
	}
	if out.Len() == headerLen {
		out.WriteString("No speech was recognized.\n")
	}
	return strings.TrimRight(out.String(), "\n") + "\n"
}

// EncodeTranscriptRevisionSegments encodes transcript revision segments to
// JSON and enforces the 4 MiB payload cap (accounting for JSON escaping such
// as HTML-escaped `<`, `>`, and `&`).
func EncodeTranscriptRevisionSegments(segments []StoredSegment) ([]byte, error) {
	encoded, err := json.Marshal(segments)
	if err != nil {
		return nil, fmt.Errorf("encode transcript revision: %w", err)
	}
	if len(encoded) > MaxTranscriptRevisionBytes {
		return nil, fmt.Errorf("%w: transcript revision exceeds max payload size", ErrInvalidTranscriptEdit)
	}
	return encoded, nil
}

// IsResetToOriginalNoOp reports whether reset_to_original is a true no-op.
// When revisionVersion == 0, no persisted revision row exists so reads already
// serve live original segments directly. When a persisted clean revision row
// exists (revisionVersion > 0 && !hasEdits), reset_to_original is a no-op ONLY
// when the persisted segments still deeply equal the live original segments
// (otherwise appended speech or ASR recovery requires refreshing the snapshot).
func IsResetToOriginalNoOp(revisionVersion int, hasEdits bool, current, original []StoredSegment) bool {
	if revisionVersion == 0 {
		return true
	}
	if hasEdits {
		return false
	}
	return storedSegmentsEqual(current, original)
}

func storedSegmentsEqual(a, b []StoredSegment) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].ID != b[i].ID ||
			a[i].StartOffsetMS != b[i].StartOffsetMS ||
			a[i].EndOffsetMS != b[i].EndOffsetMS ||
			a[i].SpeakerID != b[i].SpeakerID ||
			a[i].Text != b[i].Text ||
			a[i].Edited != b[i].Edited ||
			a[i].SplitFromID != b[i].SplitFromID ||
			a[i].CaptureSegmentID != b[i].CaptureSegmentID ||
			a[i].CaptureSegmentIndex != b[i].CaptureSegmentIndex ||
			!slices.Equal(a[i].SourceSegmentIDs, b[i].SourceSegmentIDs) ||
			!slices.Equal(a[i].MergedFromIDs, b[i].MergedFromIDs) {
			return false
		}
	}
	return true
}

const (
	// ExportAudioSampleRate is the normalized PCM WAV sample rate for multi-segment #1937 clip export.
	ExportAudioSampleRate = 16_000
	// ExportAudioChannels is mono channel count for multi-segment #1937 clip export.
	ExportAudioChannels = 1
	// MaxExportAudioRanges caps trim selections per single export request.
	MaxExportAudioRanges = 500
	// MaxExportAudioTotalMS caps total exported WAV duration per request (30 minutes).
	MaxExportAudioTotalMS = 30 * 60 * 1000
)

// AudioTrimRange requests one meeting-timeline range [StartOffsetMS, EndOffsetMS)
// for multi-segment WAV + WebVTT export.
type AudioTrimRange struct {
	StartOffsetMS int64
	EndOffsetMS   int64
	Text          string
}

// AudioSegmentTrimSlice maps a meeting-timeline trim window onto one immutable
// underlying audio segment so #1937 WAV+VTT export stays lossless across resumes.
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

// AudioSegmentSliceDecoder decodes exact 16 kHz mono signed 16-bit PCM bytes
// for one immutable AudioSegmentTrimSlice [LocalStartMS, LocalEndMS).
type AudioSegmentSliceDecoder func(ctx context.Context, slice AudioSegmentTrimSlice) ([]byte, error)

// ExportAudioClipInput requests a #1937-compatible trimmed WAV + WebVTT export
// spanning one or more immutable capture segments.
type ExportAudioClipInput struct {
	TenantID     string
	OwnerActorID string
	MeetingID    string
	Ranges       []AudioTrimRange
}

// ExportAudioClipResult carries derived PCM WAV audio, aligned WebVTT cues,
// and the exact immutable per-segment slices consumed.
type ExportAudioClipResult struct {
	MeetingID  string
	DurationMS int64
	SampleRate int
	Channels   int
	WAVBytes   []byte
	WAVBase64  string
	WAVSHA256  string
	WebVTT     string
	Slices     []AudioSegmentTrimSlice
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
		if segStart < 0 {
			return nil, fmt.Errorf("%w: invalid negative capture segment timeline offset", ErrInvalidInput)
		}
		segEnd, ok := checkedAddInt64(segStart, seg.DurationMS)
		if !ok {
			return nil, fmt.Errorf("%w: capture segment timeline overflows int64 bounds", ErrInvalidInput)
		}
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
			AudioMediaType:  seg.AudioMediaType,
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

// ExportMeetingAudioClip wires ResolveMultiSegmentAudioTrimRanges directly into
// the real #1937 WAV + WebVTT clip export path, slicing immutable segment audio
// objects without mutating any stored recording.
func (s *Service) ExportMeetingAudioClip(ctx context.Context, input ExportAudioClipInput) (ExportAudioClipResult, error) {
	if len(input.Ranges) == 0 || len(input.Ranges) > MaxExportAudioRanges {
		return ExportAudioClipResult{}, fmt.Errorf("%w: ranges must contain 1..%d entries", ErrInvalidInput, MaxExportAudioRanges)
	}
	var totalRequestedMS int64
	for _, r := range input.Ranges {
		if r.StartOffsetMS < 0 || r.EndOffsetMS <= r.StartOffsetMS {
			return ExportAudioClipResult{}, fmt.Errorf("%w: each trim range must satisfy 0 <= start_offset_ms < end_offset_ms", ErrInvalidInput)
		}
		segDur := r.EndOffsetMS - r.StartOffsetMS
		if segDur > MaxExportAudioTotalMS || segDur > MaxExportAudioTotalMS-totalRequestedMS {
			return ExportAudioClipResult{}, fmt.Errorf("%w: total exported duration exceeds limit", ErrInvalidInput)
		}
		totalRequestedMS += segDur
	}
	capture, err := s.authorizeLifecycleCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
	if err != nil {
		return ExportAudioClipResult{}, err
	}
	if s.decodeAudioSegmentSlice == nil {
		return ExportAudioClipResult{}, ErrSTTUnavailable
	}
	segments, err := s.listCaptureSegmentsSummaryTx(ctx, s.queries, input.OwnerActorID, capture)
	if err != nil {
		return ExportAudioClipResult{}, err
	}
	finalizedSegByID := make(map[string]bool, len(segments))
	for _, seg := range segments {
		if seg.SegmentIndex == 0 || seg.Status == "finalized" {
			finalizedSegByID[seg.SegmentID] = true
		}
	}
	var transcriptCues []ResolvedSegment
	if ws, wsErr := s.GetTranscript(ctx, input.TenantID, input.OwnerActorID, capture.ID); wsErr == nil {
		transcriptCues = ws.Segments
	}
	baseOffsetMS := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffsetMS = capture.TranscriptStartOffsetMs.Int64
	}

	var combinedPCM bytes.Buffer
	allSlices := make([]AudioSegmentTrimSlice, 0, len(input.Ranges))
	vttCues := make([]string, 0, len(input.Ranges))
	var vttCursorMS int64
	const (
		pcmBytesPerMS     = int64(ExportAudioSampleRate * ExportAudioChannels * 2 / 1000)
		maxExportPCMBytes = int64(MaxExportAudioTotalMS) * pcmBytesPerMS
	)

	for idx, r := range input.Ranges {
		trimSlices, trimErr := ResolveMultiSegmentAudioTrimRanges(segments, r.StartOffsetMS, r.EndOffsetMS)
		if trimErr != nil {
			return ExportAudioClipResult{}, trimErr
		}
		var rangePCMBytes int64
		for _, sl := range trimSlices {
			if !finalizedSegByID[sl.SegmentID] || !validAudioObjectKey(sl.AudioObjectKey) || !isAudioMediaType(sl.AudioMediaType) {
				return ExportAudioClipResult{}, ErrAudioNotRetained
			}
			extRefs, refErr := s.queries.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
				CaptureSessionID: capture.ID,
				ObjectKey:        sl.AudioObjectKey,
			})
			if refErr != nil {
				return ExportAudioClipResult{}, fmt.Errorf("verify exclusive audio ownership for export: %w", refErr)
			}
			if extRefs > 0 {
				return ExportAudioClipResult{}, ErrAudioNotRetained
			}
			pcm, decErr := s.decodeAudioSegmentSlice(ctx, sl)
			if decErr != nil {
				return ExportAudioClipResult{}, decErr
			}
			if len(pcm)%2 != 0 {
				return ExportAudioClipResult{}, fmt.Errorf("decoded audio slice has odd PCM byte count (%d)", len(pcm))
			}
			if len(pcm) == 0 && sl.LocalEndMS > sl.LocalStartMS {
				return ExportAudioClipResult{}, ErrAudioNotRetained
			}
			if int64(len(pcm)) > maxExportPCMBytes || int64(combinedPCM.Len()) > maxExportPCMBytes-int64(len(pcm)) {
				return ExportAudioClipResult{}, fmt.Errorf("%w: total exported audio bytes exceed limit", ErrInvalidInput)
			}
			_, _ = combinedPCM.Write(pcm)
			rangePCMBytes += int64(len(pcm))
			allSlices = append(allSlices, sl)
		}
		rangeDurMS := rangePCMBytes / pcmBytesPerMS
		if rangeDurMS <= 0 {
			rangeDurMS = r.EndOffsetMS - r.StartOffsetMS
		}
		cueText := strings.TrimSpace(r.Text)
		if cueText == "" {
			cueText = overlappingCueText(transcriptCues, baseOffsetMS, r.StartOffsetMS, r.EndOffsetMS)
		}
		if cueText == "" {
			cueText = fmt.Sprintf("Clip %d", idx+1)
		}
		cueStart := vttCursorMS
		vttCursorMS += rangeDurMS
		vttCues = append(vttCues, fmt.Sprintf("%d\n%s --> %s\n%s", idx+1, formatWebVTTTime(cueStart), formatWebVTTTime(vttCursorMS), cueText))
	}

	pcmBytes := combinedPCM.Bytes()
	if len(pcmBytes) == 0 {
		return ExportAudioClipResult{}, ErrAudioNotRetained
	}
	if uint64(len(pcmBytes)) > uint64(math.MaxUint32-44) {
		return ExportAudioClipResult{}, fmt.Errorf("%w: exported WAV exceeds 4 GiB RIFF limit", ErrInvalidInput)
	}
	wavBytes := EncodePCM16WAV(pcmBytes, ExportAudioSampleRate, ExportAudioChannels)
	digest := sha256.Sum256(wavBytes)
	return ExportAudioClipResult{
		MeetingID:  capture.ID,
		DurationMS: int64(len(pcmBytes)) / pcmBytesPerMS,
		SampleRate: ExportAudioSampleRate,
		Channels:   ExportAudioChannels,
		WAVBytes:   wavBytes,
		WAVBase64:  base64.StdEncoding.EncodeToString(wavBytes),
		WAVSHA256:  hex.EncodeToString(digest[:]),
		WebVTT:     "WEBVTT\n\n" + strings.Join(vttCues, "\n\n") + "\n",
		Slices:     allSlices,
	}, nil
}

// EncodePCM16WAV wraps signed 16-bit little-endian PCM bytes in a standard
// 44-byte RIFF/WAVE header.
func EncodePCM16WAV(pcm []byte, sampleRate, channels int) []byte {
	if sampleRate <= 0 {
		sampleRate = ExportAudioSampleRate
	}
	if channels <= 0 {
		channels = ExportAudioChannels
	}
	blockAlign := channels * 2
	byteRate := sampleRate * blockAlign
	dataSize := uint32(len(pcm))
	out := make([]byte, 44+len(pcm))
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], 36+dataSize)
	copy(out[8:12], "WAVE")
	copy(out[12:16], "fmt ")
	binary.LittleEndian.PutUint32(out[16:20], 16)
	binary.LittleEndian.PutUint16(out[20:22], 1)
	binary.LittleEndian.PutUint16(out[22:24], uint16(channels))
	binary.LittleEndian.PutUint32(out[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(out[28:32], uint32(byteRate))
	binary.LittleEndian.PutUint16(out[32:34], uint16(blockAlign))
	binary.LittleEndian.PutUint16(out[34:36], 16)
	copy(out[36:40], "data")
	binary.LittleEndian.PutUint32(out[40:44], dataSize)
	copy(out[44:], pcm)
	return out
}

func overlappingCueText(segments []ResolvedSegment, baseOffsetMS, startMS, endMS int64) string {
	parts := make([]string, 0, 4)
	for _, seg := range segments {
		relStart := saturatingSubNonNegative(seg.StartOffsetMS, baseOffsetMS)
		relEnd := max(relStart, saturatingSubNonNegative(seg.EndOffsetMS, baseOffsetMS))
		if relEnd <= startMS || relStart >= endMS {
			continue
		}
		text := strings.TrimSpace(seg.Text)
		if text == "" {
			continue
		}
		if label := strings.TrimSpace(seg.SpeakerName); label != "" {
			parts = append(parts, label+": "+text)
		} else {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, " ")
}

func formatWebVTTTime(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	wholeSeconds := ms / 1000
	millis := ms % 1000
	hours := wholeSeconds / 3600
	minutes := (wholeSeconds % 3600) / 60
	seconds := wholeSeconds % 60
	if hours > 0 {
		return fmt.Sprintf("%02d:%02d:%02d.%03d", hours, minutes, seconds, millis)
	}
	return fmt.Sprintf("%02d:%02d.%03d", minutes, seconds, millis)
}

func transcriptHeading(generatedAt time.Time) string {
	if generatedAt.IsZero() {
		return "# Recording Transcript\n\n"
	}
	return "# Recording Transcript \u2014 " + generatedAt.UTC().Format("January 2, 2006 at 15:04") + " UTC\n\n"
}

func formatTranscriptRange(startMS, endMS int64) string {
	return "[" + formatTranscriptClock(startMS) + " - " + formatTranscriptClock(endMS) + "]"
}

func formatTranscriptClock(offsetMS int64) string {
	if offsetMS < 0 {
		offsetMS = 0
	}
	totalSeconds := offsetMS / 1000
	hours := totalSeconds / 3600
	minutes := (totalSeconds % 3600) / 60
	seconds := totalSeconds % 60
	return fmt.Sprintf("%02d:%02d:%02d", hours, minutes, seconds)
}

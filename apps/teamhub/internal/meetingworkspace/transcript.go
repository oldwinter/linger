package meetingworkspace

import (
	"errors"
	"fmt"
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
// capture_segment_index (0 for all original runtime restart media_epochs;
// 1..N strictly for finalized Resume Listening continuation segments).
func SegmentsFromJoinedOriginal(rows []store.ListMeetingOriginalTranscriptSegmentsRow, clipEndMS *int64) []StoredSegment {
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
// by immutable source segment ID / capture_segment_id so every prior editor
// sees continuation speech without losing their own edits.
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
	working := make([]StoredSegment, len(current))
	for i, seg := range current {
		copied := seg
		copied.SourceSegmentIDs = append([]string(nil), seg.SourceSegmentIDs...)
		if len(seg.MergedFromIDs) > 0 {
			copied.MergedFromIDs = append([]string(nil), seg.MergedFromIDs...)
		}
		working[i] = copied
	}

	switch input.Operation {
	case "edit_text":
		idx := findSegmentIndex(working, input.SegmentID)
		if idx < 0 {
			return nil, false, fmt.Errorf("%w: segment %q not found", ErrInvalidTranscriptEdit, input.SegmentID)
		}
		text := strings.TrimSpace(input.Text)
		if text == "" || utf8.RuneCountInString(text) > MaxSegmentTextRunes {
			return nil, false, fmt.Errorf("%w: text must be 1..%d characters", ErrInvalidTranscriptEdit, MaxSegmentTextRunes)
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
		if firstText == "" || secondText == "" ||
			utf8.RuneCountInString(firstText) > MaxSegmentTextRunes ||
			utf8.RuneCountInString(secondText) > MaxSegmentTextRunes {
			return nil, false, fmt.Errorf("%w: split requires non-empty first_text and second_text", ErrInvalidTranscriptEdit)
		}
		target := working[idx]
		if target.EndOffsetMS-target.StartOffsetMS < 2 {
			return nil, false, fmt.Errorf("%w: segment duration is too short to split", ErrInvalidTranscriptEdit)
		}
		var splitMS int64
		if input.SplitOffsetMS != nil {
			splitMS = *input.SplitOffsetMS
		} else {
			firstLen := int64(utf8.RuneCountInString(firstText))
			totalLen := firstLen + int64(utf8.RuneCountInString(secondText))
			duration := target.EndOffsetMS - target.StartOffsetMS
			offset := (duration * firstLen) / totalLen
			if offset <= 0 {
				offset = 1
			}
			if offset >= duration {
				offset = duration - 1
			}
			splitMS = target.StartOffsetMS + offset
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
		if len(input.SegmentIDs) < 2 {
			return nil, false, fmt.Errorf("%w: merge requires at least two adjacent segment_ids", ErrInvalidTranscriptEdit)
		}
		indices := make([]int, len(input.SegmentIDs))
		for i, id := range input.SegmentIDs {
			idx := findSegmentIndex(working, id)
			if idx < 0 {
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
		var textParts []string
		var sourceIDs []string
		var mergedIDs []string
		for idx := firstIdx; idx <= lastIdx; idx++ {
			seg := working[idx]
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
		mergedText := strings.TrimSpace(strings.Join(textParts, " "))
		if utf8.RuneCountInString(mergedText) > MaxSegmentTextRunes {
			return nil, false, fmt.Errorf("%w: merged segment exceeds max text length", ErrInvalidTranscriptEdit)
		}
		merged := StoredSegment{
			ID:                  idgen.New("tseg"),
			SourceSegmentIDs:    sourceIDs,
			StartOffsetMS:       working[firstIdx].StartOffsetMS,
			EndOffsetMS:         working[lastIdx].EndOffsetMS,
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

	case "reset_to_original":
		reset := make([]StoredSegment, len(original))
		for i, seg := range original {
			copied := seg
			copied.SourceSegmentIDs = append([]string(nil), seg.SourceSegmentIDs...)
			reset[i] = copied
		}
		return reset, false, nil

	default:
		return nil, false, fmt.Errorf("%w: unsupported operation %q", ErrInvalidTranscriptEdit, input.Operation)
	}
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
		startMS := max(int64(0), seg.StartOffsetMS-baseOffsetMS)
		endMS := max(startMS, seg.EndOffsetMS-baseOffsetMS)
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
		startMS := max(int64(0), seg.StartOffsetMS-baseOffsetMS)
		endMS := max(startMS, seg.EndOffsetMS-baseOffsetMS)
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

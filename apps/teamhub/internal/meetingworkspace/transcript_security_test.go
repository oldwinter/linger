package meetingworkspace_test

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
)

func TestSplitSegmentProportionalInterpolationAvoidsInt64Overflow(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name        string
		startMS     int64
		endMS       int64
		firstText   string
		secondText  string
		wantSplitMS int64
	}{
		{
			name:        "maxInt64/4 equal 10/20 runes exact midpoint",
			startMS:     0,
			endMS:       math.MaxInt64 / 4,
			firstText:   "0123456789",
			secondText:  "abcdefghij",
			wantSplitMS: 1152921504606846975,
		},
		{
			name:        "full maxInt64 equal 10/20 runes",
			startMS:     0,
			endMS:       math.MaxInt64,
			firstText:   "0123456789",
			secondText:  "abcdefghij",
			wantSplitMS: 4611686018427387903,
		},
		{
			name:        "full maxInt64 max rune lengths (20000/40000)",
			startMS:     0,
			endMS:       math.MaxInt64,
			firstText:   strings.Repeat("a", meetingworkspace.MaxSegmentTextRunes),
			secondText:  strings.Repeat("b", meetingworkspace.MaxSegmentTextRunes),
			wantSplitMS: 4611686018427387903,
		},
		{
			name:        "large non-zero start offset near maxInt64",
			startMS:     math.MaxInt64 - 1_000_000,
			endMS:       math.MaxInt64,
			firstText:   "abcd",
			secondText:  "efgh",
			wantSplitMS: math.MaxInt64 - 500_000,
		},
		{
			name:        "half maxInt64 to maxInt64",
			startMS:     math.MaxInt64 / 2,
			endMS:       math.MaxInt64,
			firstText:   "1234567890",
			secondText:  "1234567890",
			wantSplitMS: (math.MaxInt64 / 2) + ((math.MaxInt64 - math.MaxInt64/2) / 2),
		},
		{
			name:        "minimum splittable duration 2ms clamps to midpoint",
			startMS:     math.MaxInt64 - 2,
			endMS:       math.MaxInt64,
			firstText:   "a",
			secondText:  strings.Repeat("b", 100),
			wantSplitMS: math.MaxInt64 - 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			seg := meetingworkspace.StoredSegment{
				ID:               "asr_1",
				SourceSegmentIDs: []string{"asr_1"},
				StartOffsetMS:    tc.startMS,
				EndOffsetMS:      tc.endMS,
				SpeakerID:        "spk_1",
				Text:             "combined",
			}
			next, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(
				[]meetingworkspace.StoredSegment{seg},
				[]meetingworkspace.StoredSegment{seg},
				meetingworkspace.TranscriptEditInput{
					Operation:  "split_segment",
					SegmentID:  "asr_1",
					FirstText:  tc.firstText,
					SecondText: tc.secondText,
				},
			)
			if err != nil {
				t.Fatalf("split_segment failed: %v", err)
			}
			if !hasEdits || len(next) != 2 {
				t.Fatalf("unexpected split result: hasEdits=%t len=%d", hasEdits, len(next))
			}
			first, second := next[0], next[1]
			if first.StartOffsetMS != tc.startMS || first.EndOffsetMS != tc.wantSplitMS {
				t.Fatalf("first=[%d, %d] want [%d, %d]", first.StartOffsetMS, first.EndOffsetMS, tc.startMS, tc.wantSplitMS)
			}
			if second.StartOffsetMS != tc.wantSplitMS || second.EndOffsetMS != tc.endMS {
				t.Fatalf("second=[%d, %d] want [%d, %d]", second.StartOffsetMS, second.EndOffsetMS, tc.wantSplitMS, tc.endMS)
			}
			if !(first.StartOffsetMS < first.EndOffsetMS && first.EndOffsetMS == second.StartOffsetMS && second.StartOffsetMS < second.EndOffsetMS) {
				t.Fatalf("timestamps not strictly monotonic: first=[%d,%d] second=[%d,%d]", first.StartOffsetMS, first.EndOffsetMS, second.StartOffsetMS, second.EndOffsetMS)
			}
		})
	}
}

func TestApplyTranscriptEditRejectsInvalidTimestampsAndRenderOverflow(t *testing.T) {
	t.Parallel()

	invalidSegs := []meetingworkspace.StoredSegment{
		{ID: "neg_start", SourceSegmentIDs: []string{"neg_start"}, StartOffsetMS: math.MinInt64, EndOffsetMS: 100, Text: "x"},
		{ID: "neg_both", SourceSegmentIDs: []string{"neg_both"}, StartOffsetMS: -500, EndOffsetMS: -100, Text: "x"},
		{ID: "inverted", SourceSegmentIDs: []string{"inverted"}, StartOffsetMS: 5000, EndOffsetMS: 1000, Text: "x"},
		{ID: "too_short", SourceSegmentIDs: []string{"too_short"}, StartOffsetMS: 100, EndOffsetMS: 101, Text: "x"},
	}
	for _, seg := range invalidSegs {
		_, _, err := meetingworkspace.ApplyTranscriptEdit(
			[]meetingworkspace.StoredSegment{seg},
			[]meetingworkspace.StoredSegment{seg},
			meetingworkspace.TranscriptEditInput{
				Operation:  "split_segment",
				SegmentID:  seg.ID,
				FirstText:  "a",
				SecondText: "b",
			},
		)
		if !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) {
			t.Fatalf("segment %s: err=%v want ErrInvalidTranscriptEdit", seg.ID, err)
		}
	}

	// Rendering with extreme baseOffsetMS must not overflow int64 to negative clocks.
	rendered := meetingworkspace.RenderResolvedTranscriptMarkdown(
		[]meetingworkspace.ResolvedSegment{
			{
				StoredSegment: meetingworkspace.StoredSegment{
					ID:            "big",
					StartOffsetMS: math.MaxInt64,
					EndOffsetMS:   math.MaxInt64,
					Text:          "Extreme offset",
				},
				SpeakerName: "Alice",
			},
		},
		-1000,
		time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC),
	)
	if !strings.Contains(rendered, "Extreme offset") || strings.Contains(rendered, "[-") {
		t.Fatalf("unexpected rendered markdown on extreme offset:\n%s", rendered)
	}
}

func TestApplyTranscriptEditCapsSplitSegmentAmplificationDoS(t *testing.T) {
	t.Parallel()

	// Start with 1 segment and split repeatedly up to MaxTranscriptSegments.
	orig := []meetingworkspace.StoredSegment{
		{
			ID:               "asr_root",
			SourceSegmentIDs: []string{"asr_root"},
			StartOffsetMS:    0,
			EndOffsetMS:      10_000_000,
			SpeakerID:        "spk_1",
			Text:             "Root utterance",
		},
	}
	segments := orig
	for len(segments) < meetingworkspace.MaxTranscriptSegments {
		last := segments[len(segments)-1]
		splitAt := last.StartOffsetMS + 1
		next, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(segments, orig, meetingworkspace.TranscriptEditInput{
			Operation:     "split_segment",
			SegmentID:     last.ID,
			SplitOffsetMS: &splitAt,
			FirstText:     "part a",
			SecondText:    "part b",
		})
		if err != nil || !hasEdits {
			t.Fatalf("split at len=%d unexpectedly failed: err=%v hasEdits=%t", len(segments), err, hasEdits)
		}
		segments = next
	}
	if len(segments) != meetingworkspace.MaxTranscriptSegments {
		t.Fatalf("len(segments)=%d want %d", len(segments), meetingworkspace.MaxTranscriptSegments)
	}

	// Next split (would produce MaxTranscriptSegments+1) MUST fail closed without mutating segments.
	snapshotLen := len(segments)
	snapshotLastID := segments[len(segments)-1].ID
	rejected, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(segments, orig, meetingworkspace.TranscriptEditInput{
		Operation:  "split_segment",
		SegmentID:  snapshotLastID,
		FirstText:  "overflow a",
		SecondText: "overflow b",
	})
	if !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) {
		t.Fatalf("split past cap: err=%v want ErrInvalidTranscriptEdit", err)
	}
	if rejected != nil || hasEdits {
		t.Fatalf("expected nil segments and hasEdits=false on rejection, got len=%d hasEdits=%t", len(rejected), hasEdits)
	}
	if len(segments) != snapshotLen || segments[len(segments)-1].ID != snapshotLastID {
		t.Fatalf("caller segments mutated after rejected split")
	}

	// Merging segments while at the cap MUST still work to reduce segment count.
	merged, _, err := meetingworkspace.ApplyTranscriptEdit(segments, orig, meetingworkspace.TranscriptEditInput{
		Operation:  "merge_segments",
		SegmentIDs: []string{segments[0].ID, segments[1].ID},
	})
	if err != nil || len(merged) != meetingworkspace.MaxTranscriptSegments-1 {
		t.Fatalf("merge at cap failed: len=%d err=%v", len(merged), err)
	}
}

func TestApplyTranscriptEditCapsTotalRunesSourceRefsAndMergeCount(t *testing.T) {
	t.Parallel()

	// 1. Total text rune amplification cap on split_segment and edit_text.
	bigChunk := strings.Repeat("x", meetingworkspace.MaxSegmentTextRunes)
	countForCap := meetingworkspace.MaxTranscriptTotalRunes / meetingworkspace.MaxSegmentTextRunes
	fullTextSegs := make([]meetingworkspace.StoredSegment, countForCap)
	for i := range countForCap {
		fullTextSegs[i] = meetingworkspace.StoredSegment{
			ID:               fmt.Sprintf("seg_%d", i),
			SourceSegmentIDs: []string{fmt.Sprintf("seg_%d", i)},
			StartOffsetMS:    int64(i * 1000),
			EndOffsetMS:      int64(i*1000 + 900),
			SpeakerID:        "spk_1",
			Text:             bigChunk,
		}
	}
	if _, _, err := meetingworkspace.ApplyTranscriptEdit(fullTextSegs, fullTextSegs, meetingworkspace.TranscriptEditInput{
		Operation:  "split_segment",
		SegmentID:  "seg_0",
		FirstText:  bigChunk,
		SecondText: "extra rune over total cap",
	}); !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) {
		t.Fatalf("split exceeding MaxTranscriptTotalRunes: err=%v want ErrInvalidTranscriptEdit", err)
	}

	// 2. Merge-then-split source_segment_ids amplification cap.
	heavySourceIDs := make([]string, 500)
	for i := range heavySourceIDs {
		heavySourceIDs[i] = fmt.Sprintf("src_%d", i)
	}
	heavyCount := meetingworkspace.MaxTranscriptTotalSourceRefs / len(heavySourceIDs)
	heavySegs := make([]meetingworkspace.StoredSegment, heavyCount)
	for i := range heavyCount {
		heavySegs[i] = meetingworkspace.StoredSegment{
			ID:               fmt.Sprintf("h_%d", i),
			SourceSegmentIDs: append([]string(nil), heavySourceIDs...),
			StartOffsetMS:    int64(i * 1000),
			EndOffsetMS:      int64(i*1000 + 900),
			SpeakerID:        "spk_1",
			Text:             "hello",
		}
	}
	if _, _, err := meetingworkspace.ApplyTranscriptEdit(heavySegs, heavySegs, meetingworkspace.TranscriptEditInput{
		Operation:  "split_segment",
		SegmentID:  "h_0",
		FirstText:  "he",
		SecondText: "llo",
	}); !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) {
		t.Fatalf("split exceeding MaxTranscriptTotalSourceRefs: err=%v want ErrInvalidTranscriptEdit", err)
	}

	// 3. Oversized merge_segments count cap.
	manyCount := meetingworkspace.MaxMergeSegments + 1
	manySegs := make([]meetingworkspace.StoredSegment, manyCount)
	manyIDs := make([]string, manyCount)
	for i := range manyCount {
		id := fmt.Sprintf("m_%d", i)
		manyIDs[i] = id
		manySegs[i] = meetingworkspace.StoredSegment{
			ID:               id,
			SourceSegmentIDs: []string{id},
			StartOffsetMS:    int64(i * 100),
			EndOffsetMS:      int64(i*100 + 50),
			SpeakerID:        "spk_1",
			Text:             "hi",
		}
	}
	if _, _, err := meetingworkspace.ApplyTranscriptEdit(manySegs, manySegs, meetingworkspace.TranscriptEditInput{
		Operation:  "merge_segments",
		SegmentIDs: manyIDs,
	}); !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) {
		t.Fatalf("merge exceeding MaxMergeSegments: err=%v want ErrInvalidTranscriptEdit", err)
	}
}

func TestMergeSegmentsRejectsInvalidIntermediateTimestamps(t *testing.T) {
	t.Parallel()

	// Valid 3-segment merge succeeds with monotonic envelope.
	valid := []meetingworkspace.StoredSegment{
		{ID: "s1", SourceSegmentIDs: []string{"s1"}, StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "one"},
		{ID: "s2", SourceSegmentIDs: []string{"s2"}, StartOffsetMS: 2100, EndOffsetMS: 3500, SpeakerID: "spk_1", Text: "two"},
		{ID: "s3", SourceSegmentIDs: []string{"s3"}, StartOffsetMS: 3600, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "three"},
	}
	merged, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(valid, valid, meetingworkspace.TranscriptEditInput{
		Operation:  "merge_segments",
		SegmentIDs: []string{"s1", "s2", "s3"},
	})
	if err != nil || !hasEdits || len(merged) != 1 || merged[0].StartOffsetMS != 1000 || merged[0].EndOffsetMS != 5000 {
		t.Fatalf("valid 3-segment merge failed: merged=%+v hasEdits=%t err=%v", merged, hasEdits, err)
	}

	cases := []struct {
		name   string
		middle meetingworkspace.StoredSegment
	}{
		{
			name:   "intermediate negative start",
			middle: meetingworkspace.StoredSegment{ID: "s2", SourceSegmentIDs: []string{"s2"}, StartOffsetMS: -50, EndOffsetMS: 3000, SpeakerID: "spk_1", Text: "two"},
		},
		{
			name:   "intermediate negative start and end",
			middle: meetingworkspace.StoredSegment{ID: "s2", SourceSegmentIDs: []string{"s2"}, StartOffsetMS: -500, EndOffsetMS: -100, SpeakerID: "spk_1", Text: "two"},
		},
		{
			name:   "intermediate inverted range",
			middle: meetingworkspace.StoredSegment{ID: "s2", SourceSegmentIDs: []string{"s2"}, StartOffsetMS: 3500, EndOffsetMS: 2500, SpeakerID: "spk_1", Text: "two"},
		},
		{
			name:   "intermediate regressive start before previous segment",
			middle: meetingworkspace.StoredSegment{ID: "s2", SourceSegmentIDs: []string{"s2"}, StartOffsetMS: 500, EndOffsetMS: 3000, SpeakerID: "spk_1", Text: "two"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			segs := []meetingworkspace.StoredSegment{
				{ID: "s1", SourceSegmentIDs: []string{"s1"}, StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "one"},
				tc.middle,
				{ID: "s3", SourceSegmentIDs: []string{"s3"}, StartOffsetMS: 3600, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "three"},
			}
			beforeText := segs[0].Text
			got, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(segs, segs, meetingworkspace.TranscriptEditInput{
				Operation:  "merge_segments",
				SegmentIDs: []string{"s1", "s2", "s3"},
			})
			if !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) {
				t.Fatalf("%s: err=%v want ErrInvalidTranscriptEdit", tc.name, err)
			}
			if got != nil || hasEdits || len(segs) != 3 || segs[0].Text != beforeText {
				t.Fatalf("%s: state mutated on error: got=%v hasEdits=%t segs=%+v", tc.name, got, hasEdits, segs)
			}
		})
	}
}

func TestResetToOriginalEnforcesAggregateTranscriptCaps(t *testing.T) {
	t.Parallel()

	current := []meetingworkspace.StoredSegment{
		{ID: "cur_1", SourceSegmentIDs: []string{"cur_1"}, StartOffsetMS: 0, EndOffsetMS: 1000, SpeakerID: "spk_1", Text: "edited", Edited: true},
	}

	// Normal reset_to_original succeeds cleanly.
	normalOrig := []meetingworkspace.StoredSegment{
		{ID: "orig_1", SourceSegmentIDs: []string{"orig_1"}, StartOffsetMS: 0, EndOffsetMS: 1000, SpeakerID: "spk_1", Text: "original"},
	}
	reset, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(current, normalOrig, meetingworkspace.TranscriptEditInput{
		Operation: "reset_to_original",
	})
	if err != nil || hasEdits || len(reset) != 1 || reset[0].ID != "orig_1" {
		t.Fatalf("normal reset_to_original failed: reset=%+v hasEdits=%t err=%v", reset, hasEdits, err)
	}

	// 1. Segment count cap exceeded.
	tooManySegs := make([]meetingworkspace.StoredSegment, meetingworkspace.MaxTranscriptSegments+1)
	for i := range tooManySegs {
		id := fmt.Sprintf("o_%d", i)
		tooManySegs[i] = meetingworkspace.StoredSegment{
			ID:               id,
			SourceSegmentIDs: []string{id},
			StartOffsetMS:    int64(i * 10),
			EndOffsetMS:      int64(i*10 + 5),
			Text:             "a",
		}
	}
	if got, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(current, tooManySegs, meetingworkspace.TranscriptEditInput{
		Operation: "reset_to_original",
	}); !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) || got != nil || hasEdits {
		t.Fatalf("reset exceeding MaxTranscriptSegments: got=%v hasEdits=%t err=%v", got, hasEdits, err)
	}

	// 2. Total rune cap exceeded.
	bigChunk := strings.Repeat("r", meetingworkspace.MaxSegmentTextRunes)
	overRuneCount := (meetingworkspace.MaxTranscriptTotalRunes / meetingworkspace.MaxSegmentTextRunes) + 1
	tooManyRunes := make([]meetingworkspace.StoredSegment, overRuneCount)
	for i := range tooManyRunes {
		id := fmt.Sprintf("r_%d", i)
		tooManyRunes[i] = meetingworkspace.StoredSegment{
			ID:               id,
			SourceSegmentIDs: []string{id},
			StartOffsetMS:    int64(i * 100),
			EndOffsetMS:      int64(i*100 + 50),
			Text:             bigChunk,
		}
	}
	if got, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(current, tooManyRunes, meetingworkspace.TranscriptEditInput{
		Operation: "reset_to_original",
	}); !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) || got != nil || hasEdits {
		t.Fatalf("reset exceeding MaxTranscriptTotalRunes: got=%v hasEdits=%t err=%v", got, hasEdits, err)
	}

	// 3. Total source_segment_ids cap exceeded.
	heavyRefs := make([]string, 500)
	for i := range heavyRefs {
		heavyRefs[i] = fmt.Sprintf("ref_%d", i)
	}
	overRefCount := (meetingworkspace.MaxTranscriptTotalSourceRefs / len(heavyRefs)) + 1
	tooManyRefs := make([]meetingworkspace.StoredSegment, overRefCount)
	for i := range tooManyRefs {
		id := fmt.Sprintf("refseg_%d", i)
		tooManyRefs[i] = meetingworkspace.StoredSegment{
			ID:               id,
			SourceSegmentIDs: append([]string(nil), heavyRefs...),
			StartOffsetMS:    int64(i * 100),
			EndOffsetMS:      int64(i*100 + 50),
			Text:             "hi",
		}
	}
	if got, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(current, tooManyRefs, meetingworkspace.TranscriptEditInput{
		Operation: "reset_to_original",
	}); !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) || got != nil || hasEdits {
		t.Fatalf("reset exceeding MaxTranscriptTotalSourceRefs: got=%v hasEdits=%t err=%v", got, hasEdits, err)
	}
	// Verify caller current slice was never mutated.
	if len(current) != 1 || current[0].ID != "cur_1" || current[0].Text != "edited" {
		t.Fatalf("caller current slice mutated: %+v", current)
	}
}

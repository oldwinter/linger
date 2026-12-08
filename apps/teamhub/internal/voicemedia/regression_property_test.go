package voicemedia

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
	"pgregory.net/rapid"
)

// Regression commits: 346f83196
func TestPropertyLimitedOutputBufferBound(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		// Part A: Sequential writes preserve exact prefix up to limit and always return (len(p), nil).
		limit := rapid.IntRange(-4, 512).Draw(rt, "limit")
		buf := &limitedOutputBuffer{limit: limit}
		nWrites := rapid.IntRange(0, 30).Draw(rt, "n_writes")
		var all []byte

		for i := range nWrites {
			chunk := rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(rt, fmt.Sprintf("chunk_%d", i))
			n, err := buf.Write(chunk)
			if err != nil || n != len(chunk) {
				rt.Fatalf("Write(len=%d) = (%d, %v), want (%d, nil)", len(chunk), n, err, len(chunk))
			}
			all = append(all, chunk...)
		}

		wantLen := min(max(limit, 0), len(all))
		got := buf.Bytes()
		if len(got) != wantLen {
			rt.Fatalf("Bytes len=%d want %d (limit=%d total=%d)", len(got), wantLen, limit, len(all))
		}
		if !bytes.Equal(got, all[:wantLen]) {
			rt.Fatalf("Bytes prefix mismatch")
		}
		if len(got) > 0 {
			orig0 := got[0]
			got[0] ^= 0xff
			if buf.Bytes()[0] != orig0 {
				rt.Fatal("Bytes() did not return a defensive copy")
			}
		}

		// Part B: Concurrent writes remain race-free, always return (len(p), nil), and stay bounded by limit.
		concLimit := rapid.IntRange(0, 256).Draw(rt, "conc_limit")
		concBuf := &limitedOutputBuffer{limit: concLimit}
		workers := rapid.IntRange(2, 6).Draw(rt, "workers")
		totalExpected := 0
		chunks := make([][]byte, workers)
		for w := range workers {
			c := rapid.SliceOfN(rapid.Byte(), 0, 80).Draw(rt, fmt.Sprintf("w_chunk_%d", w))
			chunks[w] = c
			totalExpected += len(c)
		}

		var wg sync.WaitGroup
		errCh := make(chan error, workers)
		for w := range workers {
			wg.Add(1)
			go func(p []byte) {
				defer wg.Done()
				n, err := concBuf.Write(p)
				if err != nil || n != len(p) {
					errCh <- fmt.Errorf("concurrent Write(len=%d) = (%d, %w)", len(p), n, err)
				}
			}(chunks[w])
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			rt.Fatal(err)
		}
		gotConc := concBuf.Bytes()
		wantConcLen := min(concLimit, totalExpected)
		if len(gotConc) != wantConcLen {
			rt.Fatalf("concurrent Bytes len=%d want %d", len(gotConc), wantConcLen)
		}
	})
}

// Regression commits: 346f83196
func TestPropertyDueWaitOverflowAndFloorClamp(t *testing.T) {
	t.Parallel()
	drawSeconds := func(rt *rapid.T, label string) float64 {
		kind := rapid.IntRange(0, 7).Draw(rt, label+"_kind")
		switch kind {
		case 0:
			return math.NaN()
		case 1:
			return math.Inf(1)
		case 2:
			return math.Inf(-1)
		case 3:
			return rapid.Float64Range(-1e9, 0).Draw(rt, label+"_neg")
		case 4:
			return 0
		case 5:
			return rapid.Float64Range(0, float64(maxDueWait/time.Second)).Draw(rt, label+"_mid")
		case 6:
			return rapid.Float64Range(1e12, 1e300).Draw(rt, label+"_huge")
		default:
			return math.Float64frombits(rapid.Uint64().Draw(rt, label+"_bits"))
		}
	}

	rapid.Check(t, func(rt *rapid.T) {
		a := drawSeconds(rt, "a")
		b := drawSeconds(rt, "b")

		checkBounds := func(s float64) time.Duration {
			got := dueWait(s)
			if math.IsInf(s, 1) || math.IsNaN(s) {
				if got != JobDone {
					rt.Fatalf("dueWait(%v) = %v, want JobDone", s, got)
				}
				return got
			}
			if got < jobRecheckWait || got > maxDueWait {
				rt.Fatalf("dueWait(%v) = %v outside [%v, %v]", s, got, jobRecheckWait, maxDueWait)
			}
			if s <= 0 && got != jobRecheckWait {
				rt.Fatalf("dueWait(%v) = %v, want jobRecheckWait", s, got)
			}
			if s >= float64(maxDueWait/time.Second) && got != maxDueWait {
				rt.Fatalf("dueWait(%v) = %v, want maxDueWait", s, got)
			}
			return got
		}

		da := checkBounds(a)
		db := checkBounds(b)

		// Monotonicity for non-NaN, non-+Inf inputs.
		if !math.IsNaN(a) && !math.IsInf(a, 1) && !math.IsNaN(b) && !math.IsInf(b, 1) {
			if a <= b && da > db {
				rt.Fatalf("dueWait not monotonic: a=%v -> %v, b=%v -> %v", a, da, b, db)
			}
		}
	})
}

// Regression commits: 346f83196
func TestPropertyTranscriptRecoveryTimeoutAndMonotonicCursor(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		// Part A: transcriptRecoveryTimeout monotonicity and bounds across full int64 domain.
		drawDurationMS := func(label string) int64 {
			kind := rapid.IntRange(0, 5).Draw(rt, label+"_kind")
			switch kind {
			case 0:
				return math.MinInt64
			case 1:
				return rapid.Int64Range(-1_000_000, 0).Draw(rt, label+"_nonpos")
			case 2:
				return rapid.Int64Range(1, (maxTranscriptRecoveryTimeout-transcriptRecoveryBaseTimeout).Milliseconds()).Draw(rt, label+"_normal")
			case 3:
				return (maxTranscriptRecoveryTimeout - transcriptRecoveryBaseTimeout).Milliseconds()
			case 4:
				return math.MaxInt64
			default:
				return rapid.Int64().Draw(rt, label+"_any")
			}
		}

		d1 := drawDurationMS("d1")
		d2 := drawDurationMS("d2")
		t1 := transcriptRecoveryTimeout(d1)
		t2 := transcriptRecoveryTimeout(d2)

		for _, pair := range []struct {
			ms  int64
			dur time.Duration
		}{{d1, t1}, {d2, t2}} {
			if pair.dur < transcriptRecoveryBaseTimeout || pair.dur > maxTranscriptRecoveryTimeout {
				rt.Fatalf("transcriptRecoveryTimeout(%d) = %v outside [%v, %v]",
					pair.ms, pair.dur, transcriptRecoveryBaseTimeout, maxTranscriptRecoveryTimeout)
			}
			if pair.ms <= 0 && pair.dur != transcriptRecoveryBaseTimeout {
				rt.Fatalf("transcriptRecoveryTimeout(%d) = %v want base %v", pair.ms, pair.dur, transcriptRecoveryBaseTimeout)
			}
			if pair.ms >= (maxTranscriptRecoveryTimeout-transcriptRecoveryBaseTimeout).Milliseconds() && pair.dur != maxTranscriptRecoveryTimeout {
				rt.Fatalf("transcriptRecoveryTimeout(%d) = %v want cap %v", pair.ms, pair.dur, maxTranscriptRecoveryTimeout)
			}
		}
		if d1 <= d2 && t1 > t2 {
			rt.Fatalf("transcriptRecoveryTimeout not monotonic: %d->%v > %d->%v", d1, t1, d2, t2)
		}

		// Part B: runRecoveryBlockPipelineWithOptions rejects non-advancing/discontinuous cursors
		// and partitions valid advancing (including randomly shortened) blocks contiguously.
		total := rapid.Int64Range(100, 600).Draw(rt, "total_ms")
		maxBlock := rapid.Int64Range(50, 250).Draw(rt, "max_block_ms")
		concurrency := rapid.IntRange(1, 4).Draw(rt, "concurrency")
		opts := recoveryBlockOptions{
			maxBlockMS:   maxBlock,
			overlapMS:    rapid.Int64Range(0, 20).Draw(rt, "overlap_ms"),
			quietAfterMS: 0,
			quietSamples: 0,
		}
		reader := bytes.NewReader(make([]byte, total*32))

		// B1: Discontinuous / non-advancing block must fail with errRecoveryBlockDiscontinuous.
		badMode := rapid.IntRange(0, 3).Draw(rt, "bad_mode")
		err := runRecoveryBlockPipelineWithOptions(
			context.Background(), reader, 0, total, concurrency, opts,
			func(_ context.Context, cursor, plannedEnd int64) (recoveryBlock, error) {
				switch badMode {
				case 0: // End == cursor (zero progress)
					return recoveryBlock{Start: cursor, End: cursor}, nil
				case 1: // End < cursor (backward cursor)
					return recoveryBlock{Start: cursor, End: cursor - 1}, nil
				case 2: // Start != cursor (gap)
					return recoveryBlock{Start: cursor + 1, End: plannedEnd}, nil
				default: // End > plannedEnd (overshoot)
					return recoveryBlock{Start: cursor, End: plannedEnd + 1}, nil
				}
			},
			func(context.Context, recoveryBlock) error { return nil },
		)
		if !errors.Is(err, errRecoveryBlockDiscontinuous) {
			rt.Fatalf("discontinuous mode %d (conc=%d) err=%v want errRecoveryBlockDiscontinuous", badMode, concurrency, err)
		}

		// B2: Valid advancing blocks (occasionally shortened) must cover [0, total] strictly contiguously.
		shortenFirst := rapid.Bool().Draw(rt, "shorten_first")
		var shortenedOnce bool
		var mu sync.Mutex
		var committed []recoveryBlock
		err = runRecoveryBlockPipelineWithOptions(
			context.Background(), reader, 0, total, concurrency, opts,
			func(_ context.Context, cursor, plannedEnd int64) (recoveryBlock, error) {
				end := plannedEnd
				if shortenFirst && cursor == 0 && plannedEnd-cursor > 10 {
					mu.Lock()
					if !shortenedOnce {
						shortenedOnce = true
						end = cursor + (plannedEnd-cursor)/2
					}
					mu.Unlock()
				}
				return recoveryBlock{
					Start:    cursor,
					End:      end,
					Read:     max(int64(0), cursor-opts.overlapMS),
					Segments: []voicetranscription.StreamingResult{{Text: "ok", StartMS: cursor, EndMS: end, Final: true}},
				}, nil
			},
			func(_ context.Context, b recoveryBlock) error {
				committed = append(committed, b)
				return nil
			},
		)
		if err != nil {
			rt.Fatalf("valid pipeline failed: %v", err)
		}
		if len(committed) == 0 || committed[0].Start != 0 || committed[len(committed)-1].End != total {
			rt.Fatalf("committed blocks did not span [0, %d]: %+v", total, committed)
		}
		for i := range committed {
			if committed[i].End <= committed[i].Start {
				rt.Fatalf("non-advancing committed block %+v", committed[i])
			}
			if i > 0 && committed[i].Start != committed[i-1].End {
				rt.Fatalf("discontinuous committed blocks %+v -> %+v", committed[i-1], committed[i])
			}
		}
	})
}

// Regression commits: 346f83196
func TestPropertyLocalStagingPrefixValidationAndBoundedRead(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	staging := NewLocalStagingStore(nil, root)

	// Populate a couple of known epochs to verify filtering and cursor ordering on valid prefixes.
	for _, key := range []string{
		"voice-staging/cap_alpha/epoch-1.m3u8",
		"voice-staging/cap_alpha/epoch-1_00000.ts",
		"voice-staging/cap_alpha/epoch-1_00001.ts",
		"voice-staging/cap_alpha/epoch-10_00000.ts",
	} {
		target := filepath.Join(root, filepath.FromSlash(key))
		if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte(key), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	readDir := t.TempDir()
	var fileSeq int

	rapid.Check(t, func(rt *rapid.T) {
		// Part A: LocalStagingStore.List rejects any prefix not matching stagingEpochPrefixPattern.
		mode := rapid.IntRange(0, 2).Draw(rt, "prefix_mode")
		var prefix string
		switch mode {
		case 0:
			prefix = rapid.String().Draw(rt, "arb_prefix")
		case 1:
			prefix = rapid.SampledFrom([]string{
				"",
				"voice-staging/",
				"voice-staging/cap_alpha/",
				"voice-staging/cap_alpha/../cap_beta/epoch-1",
				"voice-staging/cap_alpha/epoch-1/",
				"voice-staging/cap_alpha/epoch-1_00000.ts",
				"voice-staging/cap_alpha/epoch-1.m3u8",
				"voice-staging/cap_alpha/epoch-abc",
				"../../etc/passwd",
				"other-prefix/cap_alpha/epoch-1",
			}).Draw(rt, "adversarial_prefix")
		default:
			capID := rapid.SampledFrom([]string{"cap_alpha", "cap_missing", rapid.StringMatching(`[A-Za-z0-9_-]{1,12}`).Draw(rt, "cap_id")}).Draw(rt, "cap_pick")
			epoch := rapid.IntRange(0, 15).Draw(rt, "epoch_num")
			prefix = fmt.Sprintf("voice-staging/%s/epoch-%d", capID, epoch)
		}

		after := rapid.SampledFrom([]string{
			"",
			"voice-staging/cap_alpha/epoch-1.m3u8",
			"voice-staging/cap_alpha/epoch-1_00000.ts",
		}).Draw(rt, "after")

		keys, err := staging.List(context.Background(), prefix, after)
		if !stagingEpochPrefixPattern.MatchString(prefix) {
			if !errors.Is(err, ErrRecordingInvalid) {
				rt.Fatalf("List(%q) err=%v want ErrRecordingInvalid", prefix, err)
			}
		} else {
			if err != nil {
				rt.Fatalf("List(%q) valid prefix failed: %v", prefix, err)
			}
			if !slices.IsSorted(keys) {
				rt.Fatalf("List(%q) returned unsorted keys: %v", prefix, keys)
			}
			for _, k := range keys {
				match := stagingObjectKeyPattern.FindStringSubmatch(k)
				if match == nil || match[1] != prefix || k <= after {
					rt.Fatalf("List(%q, after=%q) returned invalid key %q", prefix, after, k)
				}
			}
		}

		// Part B: readBoundedStagingFile reads at most maxBytes+1 bytes and preserves exact prefix.
		fileSize := rapid.IntRange(0, 2048).Draw(rt, "file_size")
		maxBytes := rapid.Int64Range(0, 1024).Draw(rt, "max_bytes")
		content := make([]byte, fileSize)
		for i := range content {
			content[i] = byte((i*31 + fileSize) & 0xff)
		}
		fileSeq++
		fPath := filepath.Join(readDir, fmt.Sprintf("seg_%d.ts", fileSeq))
		if err := os.WriteFile(fPath, content, 0o600); err != nil {
			rt.Fatalf("WriteFile: %v", err)
		}
		defer os.Remove(fPath)

		got, err := readBoundedStagingFile(fPath, maxBytes)
		if err != nil {
			rt.Fatalf("readBoundedStagingFile: %v", err)
		}
		wantLen := min(fileSize, int(maxBytes+1))
		if len(got) != wantLen {
			rt.Fatalf("readBoundedStagingFile(size=%d, max=%d) len=%d want %d", fileSize, maxBytes, len(got), wantLen)
		}
		if !bytes.Equal(got, content[:wantLen]) {
			rt.Fatal("readBoundedStagingFile content prefix mismatch")
		}
	})
}

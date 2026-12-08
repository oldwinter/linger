package voice

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"pgregory.net/rapid"
)

// Covers commits: 90caac2ec, 13b3669e9, 5179c6399, f493b5945
// Bug classes:
// - mobile-wav-sample-count-cap (90caac2ec)
// - mobile-briefing-bounded-audio-cache (90caac2ec)
// - briefing-player-reentrancy-and-generation-guards (13b3669e9)
// - voice-controller-bounds-utf8-and-lifecycle-safety (5179c6399)
// - voice-livekit-endpoint-and-track-reader-gen (5179c6399)
// - voice-security-error-precedence-over-net-error (f493b5945)

// --- 90caac2ec: WAV sample count cap & panic-free decoding ---

func TestProperty_WAVDecodeSampleCountCapAndSafety_90caac2ec(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		mode := rapid.IntRange(0, 3).Draw(t, "mode")
		var raw []byte
		switch mode {
		case 0:
			// Arbitrary raw fuzz bytes.
			raw = rapid.SliceOfN(rapid.Byte(), 0, 512).Draw(t, "raw")
		case 1:
			// Valid RIFF/WAVE header with crafted fmt & data chunks.
			audioFmt := rapid.SampledFrom([]uint16{wavFormatPCM, wavFormatIEEEFloat, wavFormatExtensible, 0, 7}).Draw(t, "fmt")
			ch := rapid.SampledFrom([]uint16{0, 1, 2, 8, 9, 64}).Draw(t, "ch")
			rate := rapid.SampledFrom([]uint32{0, 8000, 16000, 48000, 192000, 192001, 0xffffffff}).Draw(t, "rate")
			bits := rapid.SampledFrom([]uint16{0, 8, 16, 24, 32, 64}).Draw(t, "bits")
			declaredData := rapid.SampledFrom([]uint32{0, 1, 16, 128, 0x7fffffff, 0xffffffff}).Draw(t, "declared_data")
			actualData := rapid.SliceOfN(rapid.Byte(), 0, 256).Draw(t, "actual_data")

			fmtLen := 16
			if audioFmt == wavFormatExtensible {
				fmtLen = 40
			}
			raw = make([]byte, 12+8+fmtLen+8+len(actualData))
			copy(raw[0:4], "RIFF")
			binary.LittleEndian.PutUint32(raw[4:8], uint32(len(raw)-8))
			copy(raw[8:12], "WAVE")
			copy(raw[12:16], "fmt ")
			binary.LittleEndian.PutUint32(raw[16:20], uint32(fmtLen))
			binary.LittleEndian.PutUint16(raw[20:22], audioFmt)
			binary.LittleEndian.PutUint16(raw[22:24], ch)
			binary.LittleEndian.PutUint32(raw[24:28], rate)
			binary.LittleEndian.PutUint16(raw[34:36], bits)
			if audioFmt == wavFormatExtensible {
				binary.LittleEndian.PutUint16(raw[20+24:20+26], wavFormatPCM)
			}
			dataOff := 20 + fmtLen
			copy(raw[dataOff:dataOff+4], "data")
			binary.LittleEndian.PutUint32(raw[dataOff+4:dataOff+8], declaredData)
			copy(raw[dataOff+8:], actualData)
		case 2:
			// Round-trip EncodeMonoWAV16 -> DecodeWAV.
			n := rapid.IntRange(1, 256).Draw(t, "n_samples")
			samples := make([]float32, n)
			for i := range samples {
				samples[i] = rapid.Float32Range(-1.5, 1.5).Draw(t, fmt.Sprintf("s_%d", i))
			}
			sr := rapid.SampledFrom([]int{8000, 16000, 44100, 48000}).Draw(t, "sr")
			encoded, err := EncodeMonoWAV16(samples, sr)
			if err != nil {
				t.Fatalf("EncodeMonoWAV16 failed: %v", err)
			}
			raw = encoded
		case 3:
			// Extra metadata chunks (JUNK/LIST) before fmt/data with odd sizes.
			junkLen := rapid.IntRange(1, 17).Draw(t, "junk_len")
			paddedJunk := junkLen + (junkLen % 2)
			raw = make([]byte, 12+8+paddedJunk+24+8+32)
			copy(raw[0:4], "RIFF")
			copy(raw[8:12], "WAVE")
			copy(raw[12:16], "JUNK")
			binary.LittleEndian.PutUint32(raw[16:20], uint32(junkLen))
			off := 20 + paddedJunk
			copy(raw[off:off+4], "fmt ")
			binary.LittleEndian.PutUint32(raw[off+4:off+8], 16)
			binary.LittleEndian.PutUint16(raw[off+8:off+10], wavFormatPCM)
			binary.LittleEndian.PutUint16(raw[off+10:off+12], 1)
			binary.LittleEndian.PutUint32(raw[off+12:off+16], 16000)
			binary.LittleEndian.PutUint16(raw[off+22:off+24], 16)
			dOff := off + 24
			copy(raw[dOff:dOff+4], "data")
			binary.LittleEndian.PutUint32(raw[dOff+4:dOff+8], 32)
		}

		wav, err := DecodeWAV(raw)
		if err == nil {
			if len(wav.Samples) > maxWAVSamples {
				t.Fatalf("decoded %d samples, exceeds maxWAVSamples=%d", len(wav.Samples), maxWAVSamples)
			}
			if wav.Channels < 1 || wav.Channels > maxWAVChannels {
				t.Fatalf("decoded invalid channel count %d", wav.Channels)
			}
			if wav.SampleRate < 1 || wav.SampleRate > maxWAVSampleRate {
				t.Fatalf("decoded invalid sample rate %d", wav.SampleRate)
			}
		}
	})

	// Explicitly verify that the 6M-sample cap rejects 6M+1 8-bit PCM samples (~6 MiB)
	// without allocating huge memory.
	t.Run("rejects_above_maxWAVSamples", func(t *testing.T) {
		const over = maxWAVSamples + 1
		raw := make([]byte, 44+over)
		copy(raw[0:4], "RIFF")
		binary.LittleEndian.PutUint32(raw[4:8], uint32(len(raw)-8))
		copy(raw[8:12], "WAVE")
		copy(raw[12:16], "fmt ")
		binary.LittleEndian.PutUint32(raw[16:20], 16)
		binary.LittleEndian.PutUint16(raw[20:22], wavFormatPCM)
		binary.LittleEndian.PutUint16(raw[22:24], 1)
		binary.LittleEndian.PutUint32(raw[24:28], 16000)
		binary.LittleEndian.PutUint16(raw[34:36], 8)
		copy(raw[36:40], "data")
		binary.LittleEndian.PutUint32(raw[40:44], uint32(over))
		if _, err := DecodeWAV(raw); err == nil {
			t.Fatalf("expected DecodeWAV to reject %d samples (> %d)", over, maxWAVSamples)
		}
	})
}

// --- 90caac2ec: BriefingPlayer bounded LRU audio cache ---

func TestProperty_BriefingBoundedAudioCache_90caac2ec(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		budgetSamples := rapid.IntRange(4, 256).Draw(t, "budget_samples")
		budgetBytes := budgetSamples * 4
		p := NewBriefingPlayer(BriefingPlayerDeps{
			MaxAudioCacheBytes: budgetBytes,
		})
		defer p.Close()

		steps := rapid.IntRange(5, 80).Draw(t, "steps")
		for i := 0; i < steps; i++ {
			op := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("op_%d", i))
			switch op {
			case 0, 1:
				// Insert or overwrite a decoded chapter WAV and invoke evictAudioCacheLocked.
				chIdx := rapid.IntRange(0, 7).Draw(t, fmt.Sprintf("ch_%d", i))
				nSamples := rapid.IntRange(1, budgetSamples+32).Draw(t, fmt.Sprintf("samples_%d", i))
				w := &WAVAudio{Samples: make([]float32, nSamples), SampleRate: 16000, Channels: 1}
				p.mu.Lock()
				if prev, ok := p.audioCache[chIdx]; ok {
					p.audioCacheBytes -= wavMemoryBytes(prev)
				}
				p.audioCache[chIdx] = w
				p.audioCacheBytes += wavMemoryBytes(w)
				p.audioCacheTick++
				p.audioCacheLRU[chIdx] = p.audioCacheTick
				p.evictAudioCacheLocked(chIdx)
				p.mu.Unlock()
			case 2:
				// Touch an existing chapter in LRU order.
				chIdx := rapid.IntRange(0, 7).Draw(t, fmt.Sprintf("touch_%d", i))
				p.mu.Lock()
				if _, ok := p.audioCache[chIdx]; ok {
					p.audioCacheTick++
					p.audioCacheLRU[chIdx] = p.audioCacheTick
				}
				p.mu.Unlock()
			case 3:
				// Change active chapter index.
				activeIdx := rapid.IntRange(0, 7).Draw(t, fmt.Sprintf("active_%d", i))
				p.mu.Lock()
				p.snap.ChapterIndex = activeIdx
				p.mu.Unlock()
			case 4:
				// Reset cache for a new briefing ID.
				p.mu.Lock()
				p.resetAudioCacheLocked(fmt.Sprintf("brief_%d", i))
				p.mu.Unlock()
				entries, bytes := p.AudioCacheStats()
				if entries != 0 || bytes != 0 {
					t.Fatalf("resetAudioCacheLocked left entries=%d bytes=%d", entries, bytes)
				}
			}

			// Verify exact accounting and budget/entry bounds after every step.
			p.mu.Lock()
			var expectedBytes int
			for _, w := range p.audioCache {
				expectedBytes += wavMemoryBytes(w)
			}
			actualEntries := len(p.audioCache)
			actualBytes := p.audioCacheBytes
			p.mu.Unlock()

			if actualBytes != expectedBytes {
				t.Fatalf("audioCacheBytes=%d != exact sum=%d", actualBytes, expectedBytes)
			}
			if actualEntries > defaultMaxAudioCacheEntries {
				t.Fatalf("cache entries %d exceeds max %d", actualEntries, defaultMaxAudioCacheEntries)
			}
			if actualBytes < 0 || actualBytes > budgetBytes {
				t.Fatalf("cache bytes %d out of [0, %d]", actualBytes, budgetBytes)
			}
		}

		// Verify LRU eviction order prefers non-keep, non-active oldest entry first.
		p.mu.Lock()
		p.resetAudioCacheLocked("lru_check")
		p.deps.MaxAudioCacheBytes = 1000
		p.snap.ChapterIndex = 1
		p.audioCache[0] = &WAVAudio{Samples: make([]float32, 10)} // tick 1 (oldest, evictable)
		p.audioCacheLRU[0] = 1
		p.audioCache[1] = &WAVAudio{Samples: make([]float32, 10)} // tick 2 (active)
		p.audioCacheLRU[1] = 2
		p.audioCache[2] = &WAVAudio{Samples: make([]float32, 10)} // tick 3 (keepIdx)
		p.audioCacheLRU[2] = 3
		p.audioCacheBytes = 3 * 40
		p.evictAudioCacheLocked(2)
		_, has0 := p.audioCache[0]
		_, has1 := p.audioCache[1]
		_, has2 := p.audioCache[2]
		p.mu.Unlock()
		if has0 || !has1 || !has2 {
			t.Fatalf("expected chapter 0 evicted while keeping active(1) and keepIdx(2), got has0=%v has1=%v has2=%v", has0, has1, has2)
		}
	})
}

// --- 13b3669e9: BriefingPlayer reentrancy & generation guards ---

type propAudioCapture struct {
	ch     chan AudioFrame
	done   chan struct{}
	once   sync.Once
	closed atomic.Bool
}

func newPropAudioCapture() *propAudioCapture {
	c := &propAudioCapture{
		ch:   make(chan AudioFrame, 8),
		done: make(chan struct{}),
	}
	// Pre-populate a small valid audio frame so CommitVoiceBargeIn has samples.
	c.ch <- AudioFrame{Samples: []float32{0.1, -0.1, 0.2, -0.2}, SampleRate: SampleRate, Channels: 1}
	return c
}

func (c *propAudioCapture) ReadFrame(ctx context.Context) (AudioFrame, error) {
	select {
	case <-ctx.Done():
		return AudioFrame{}, ctx.Err()
	case <-c.done:
		return AudioFrame{}, context.Canceled
	case f := <-c.ch:
		return f, nil
	}
}

func (c *propAudioCapture) Close() error {
	c.closed.Store(true)
	c.once.Do(func() { close(c.done) })
	return nil
}

type propAudioPlayback struct {
	closed atomic.Bool
}

func (p *propAudioPlayback) WriteSamples([]float32, int, int) error {
	if p.closed.Load() {
		return errors.New("closed")
	}
	return nil
}
func (p *propAudioPlayback) SetMuted(bool) {}
func (p *propAudioPlayback) Close() error {
	p.closed.Store(true)
	return nil
}

type propAudioDevice struct {
	mu           sync.Mutex
	captures     []*propAudioCapture
	playbacks    []*propAudioPlayback
	openCapDelay time.Duration
}

func (d *propAudioDevice) OpenCapture(ctx context.Context, _, _, _ int) (AudioCapture, error) {
	if d.openCapDelay > 0 {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(d.openCapDelay):
		}
	}
	c := newPropAudioCapture()
	d.mu.Lock()
	d.captures = append(d.captures, c)
	d.mu.Unlock()
	return c, nil
}

func (d *propAudioDevice) OpenPlayback(_ context.Context, _, _ int) (AudioPlayback, error) {
	pb := &propAudioPlayback{}
	d.mu.Lock()
	d.playbacks = append(d.playbacks, pb)
	d.mu.Unlock()
	return pb, nil
}

func (d *propAudioDevice) allClosed() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, c := range d.captures {
		if !c.closed.Load() {
			return false
		}
	}
	for _, pb := range d.playbacks {
		if !pb.closed.Load() {
			return false
		}
	}
	return true
}

type propMicPerm struct {
	status PermissionStatus
}

func (p propMicPerm) Check(context.Context) (PermissionStatus, error)   { return p.status, nil }
func (p propMicPerm) Request(context.Context) (PermissionStatus, error) { return p.status, nil }
func (p propMicPerm) OpenSettings() error                               { return nil }

func newPropBriefingServer(t testing.TB) (*httptest.Server, *api.Client) {
	t.Helper()
	wavBytes, err := EncodeMonoWAV16([]float32{0.1, -0.1, 0.2, -0.2}, SampleRate)
	if err != nil {
		t.Fatalf("encode wav: %v", err)
	}
	wavB64 := base64.StdEncoding.EncodeToString(wavBytes)

	manifest := api.BriefingPodcastManifest{
		ID:              "brief_prop_1",
		Title:           "Commute Briefing",
		AudioFormat:     api.BriefingAudioFormatScriptOnly,
		TotalDurationMs: 12000,
		Chapters: []api.BriefingChapterManifest{
			{Index: 0, Title: "Ch 0", StartMs: 0, EndMs: 6000, DurationMs: 6000},
			{Index: 1, Title: "Ch 1", StartMs: 6000, EndMs: 12000, DurationMs: 6000},
		},
	}

	session := api.BriefingSessionView{
		Manifest: manifest,
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.Contains(r.URL.Path, "briefing-context"):
			_ = json.NewEncoder(w).Encode(api.BriefingContextResponse{})
		case strings.HasSuffix(r.URL.Path, "/latest"):
			_ = json.NewEncoder(w).Encode(map[string]any{"briefing": session})
		case strings.HasSuffix(r.URL.Path, "/generate"):
			time.Sleep(2 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(session)
		case strings.Contains(r.URL.Path, "/transcribe"):
			time.Sleep(2 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(api.CompanionAudioTranscribeResponse{
				Transcript: "follow up on release",
			})
		case strings.Contains(r.URL.Path, "/barge-in"):
			time.Sleep(2 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(api.BriefingBargeInResponse{
				RoomID:                  "room_1",
				MessageID:               "msg_1",
				RunID:                   "run_1",
				AcknowledgementText:     "Got it",
				AcknowledgementAudioB64: wavB64,
			})
		case strings.Contains(r.URL.Path, "/playback"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"not found"}}`))
		}
	}))
	t.Cleanup(srv.Close)

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	return srv, cl
}

func TestProperty_BriefingPlayerReentrancyAndGenerationGuards_13b3669e9(t *testing.T) {
	_, cl := newPropBriefingServer(t)

	rapid.Check(t, func(t *rapid.T) {
		dev := &propAudioDevice{openCapDelay: time.Millisecond}
		player := NewBriefingPlayer(BriefingPlayerDeps{
			Client:        func() *api.Client { return cl },
			TenantID:      func() string { return "ten_1" },
			Audio:         dev,
			Permissions:   propMicPerm{status: PermissionGranted},
			ChunkInterval: 5 * time.Millisecond,
		})

		// Seed manifest so Play/SelectChapter/SeekMs can operate immediately.
		ctx := context.Background()
		_ = player.Refresh(ctx)

		// Verify concurrent duplicate Generate returns ErrBriefingBusy.
		var genErrs [2]error
		var genWG sync.WaitGroup
		for i := 0; i < 2; i++ {
			idx := i
			genWG.Add(1)
			go func() {
				defer genWG.Done()
				_, genErrs[idx] = player.Generate(ctx, "concise")
			}()
		}
		genWG.Wait()
		if genErrs[0] != nil && !errors.Is(genErrs[0], ErrBriefingBusy) && !errors.Is(genErrs[0], context.Canceled) {
			t.Fatalf("unexpected generate error[0]: %v", genErrs[0])
		}
		if genErrs[1] != nil && !errors.Is(genErrs[1], ErrBriefingBusy) && !errors.Is(genErrs[1], context.Canceled) {
			t.Fatalf("unexpected generate error[1]: %v", genErrs[1])
		}

		// Execute random concurrent interleaving of player operations.
		ops := rapid.SliceOfN(rapid.IntRange(0, 9), 4, 20).Draw(t, "ops")
		chIdxs := rapid.SliceOfN(rapid.IntRange(-1, 3), len(ops), len(ops)).Draw(t, "ch_idxs")
		seekTargets := rapid.SliceOfN(rapid.Int64Range(-1000, 20000), len(ops), len(ops)).Draw(t, "seeks")

		var wg sync.WaitGroup
		for i, op := range ops {
			chIdx := chIdxs[i]
			seekMs := seekTargets[i]
			wg.Add(1)
			go func() {
				defer wg.Done()
				switch op {
				case 0:
					_ = player.Refresh(ctx)
				case 1:
					_, _ = player.Generate(ctx, "concise")
				case 2:
					_ = player.Play(ctx)
				case 3:
					player.Pause(ctx)
				case 4:
					_ = player.SelectChapter(ctx, chIdx)
				case 5:
					_ = player.SeekMs(ctx, seekMs)
				case 6:
					_ = player.StartVoiceBargeIn(ctx)
				case 7:
					player.CancelVoiceBargeIn()
				case 8:
					_, _ = player.CommitVoiceBargeIn(ctx, "en")
				case 9:
					_, _ = player.SubmitBargeIn(ctx, "check status")
				}
			}()
		}
		wg.Wait()

		// Verify SelectChapter and SeekMs reject while recording barge-in.
		player.CancelVoiceBargeIn()
		if err := player.StartVoiceBargeIn(ctx); err == nil {
			if err2 := player.StartVoiceBargeIn(ctx); !errors.Is(err2, ErrBriefingBusy) {
				t.Fatalf("second StartVoiceBargeIn while recording returned %v, want ErrBriefingBusy", err2)
			}
			if err2 := player.SelectChapter(ctx, 1); !errors.Is(err2, ErrBriefingBusy) {
				t.Fatalf("SelectChapter while recording returned %v, want ErrBriefingBusy", err2)
			}
			if err2 := player.SeekMs(ctx, 500); !errors.Is(err2, ErrBriefingBusy) {
				t.Fatalf("SeekMs while recording returned %v, want ErrBriefingBusy", err2)
			}
		}

		// Close must release all handles and reject subsequent mutations.
		player.Close()
		if !dev.allClosed() {
			t.Fatalf("expected all capture/playback handles closed after Close()")
		}
		if err := player.StartVoiceBargeIn(ctx); !errors.Is(err, context.Canceled) {
			t.Fatalf("StartVoiceBargeIn after Close returned %v, want context.Canceled", err)
		}
		if _, err := player.CommitVoiceBargeIn(ctx, "en"); !errors.Is(err, context.Canceled) {
			t.Fatalf("CommitVoiceBargeIn after Close returned %v, want context.Canceled", err)
		}
		if _, err := player.SubmitBargeIn(ctx, "hello"); !errors.Is(err, context.Canceled) {
			t.Fatalf("SubmitBargeIn after Close returned %v, want context.Canceled", err)
		}
	})
}

// --- 5179c6399: Voice Controller bounds, UTF-8 truncation, and teardown safety ---

func TestProperty_VoiceControllerBoundsUTF8AndLifecycle_5179c6399(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		// 1. truncateUTF8Bytes preserves valid UTF-8 and respects maxBytes.
		chunks := rapid.SliceOfN(rapid.SampledFrom([]string{
			"a", "hello", "\u4e2d\u6587", "\U0001f680", "\u00e9", "\u65e5\u672c\u8a9e", " ",
		}), 0, 40).Draw(t, "utf8_chunks")
		s := strings.Join(chunks, "")
		maxBytes := rapid.IntRange(-4, len(s)+10).Draw(t, "max_bytes")
		out := truncateUTF8Bytes(s, maxBytes)
		if !utf8.ValidString(out) {
			t.Fatalf("truncateUTF8Bytes(%q, %d) produced invalid UTF-8: %x", s, maxBytes, []byte(out))
		}
		limit := maxBytes
		if limit < 0 {
			limit = 0
		}
		if len(out) > limit {
			t.Fatalf("truncateUTF8Bytes length %d > limit %d", len(out), limit)
		}
		if !strings.HasPrefix(s, out) {
			t.Fatalf("truncateUTF8Bytes output %q is not a prefix of %q", out, s)
		}

		// 2. seenTurnIDs stays bounded <= maxSeenTurnIDs and deduplicates active IDs.
		ctrl := NewController(Dependencies{
			Permissions: propMicPerm{status: PermissionGranted},
			Audio:       &propAudioDevice{},
		})
		defer ctrl.Close()

		numTurns := rapid.IntRange(1, maxSeenTurnIDs+200).Draw(t, "num_turns")
		ctrl.mu.Lock()
		for i := 0; i < numTurns; i++ {
			id := fmt.Sprintf("turn_%d", i)
			if !ctrl.markTurnSeenLocked(id) {
				t.Fatalf("first markTurnSeenLocked(%q) returned false", id)
			}
			if ctrl.markTurnSeenLocked(id) {
				t.Fatalf("immediate duplicate markTurnSeenLocked(%q) returned true", id)
			}
			if len(ctrl.seenTurnIDs) > maxSeenTurnIDs {
				ctrl.mu.Unlock()
				t.Fatalf("seenTurnIDs grew to %d > %d", len(ctrl.seenTurnIDs), maxSeenTurnIDs)
			}
		}
		ctrl.mu.Unlock()

		// 3. ReplySubtitle stays valid UTF-8 and <= maxReplySubtitleBytes across arbitrary reply_delta floods.
		callCtx, callCancel := context.WithCancel(context.Background())
		call := &activeCall{gen: 1, sessionID: "s1", roomID: "r1", ctx: callCtx, cancel: callCancel}
		ctrl.mu.Lock()
		ctrl.active = call
		ctrl.snap.Phase = PhaseConnected
		ctrl.mu.Unlock()

		deltaToken := rapid.SampledFrom([]string{
			strings.Repeat("x", 1024),
			strings.Repeat("\u4e2d", 500),
			strings.Repeat("\U0001f680", 400),
		}).Draw(t, "delta_token")
		deltaCount := rapid.IntRange(1, 40).Draw(t, "delta_count")
		payload, _ := json.Marshal(api.VoiceLiveRuntimeEvent{Type: "reply_delta", Text: deltaToken})
		for i := 0; i < deltaCount; i++ {
			ctrl.handleDataPacket(call, api.VoiceLiveDataTopic, "agent-1", payload)
		}
		snap := ctrl.Snapshot()
		if len(snap.ReplySubtitle) > maxReplySubtitleBytes {
			t.Fatalf("ReplySubtitle len %d > %d", len(snap.ReplySubtitle), maxReplySubtitleBytes)
		}
		if !utf8.ValidString(snap.ReplySubtitle) {
			t.Fatalf("ReplySubtitle is not valid UTF-8")
		}

		// 4. Stale teardown(expectedCall) must NOT tear down a newer active call.
		call2Ctx, call2Cancel := context.WithCancel(context.Background())
		call2 := &activeCall{gen: 2, sessionID: "s2", roomID: "r1", ctx: call2Ctx, cancel: call2Cancel}
		ctrl.mu.Lock()
		ctrl.active = call2
		ctrl.snap.Phase = PhaseConnected
		ctrl.snap.SessionID = "s2"
		ctrl.mu.Unlock()

		ctrl.teardown(context.Background(), call, PhaseError, "STALE", "stale", false)
		snap2 := ctrl.Snapshot()
		if snap2.Phase != PhaseConnected || snap2.SessionID != "s2" {
			t.Fatalf("stale call teardown clobbered active call2: phase=%q session=%q", snap2.Phase, snap2.SessionID)
		}

		// 5. Concurrent Disconnect / SetSuspended / Close must never data-race.
		var wg sync.WaitGroup
		ops := rapid.SliceOfN(rapid.IntRange(0, 2), 3, 12).Draw(t, "teardown_ops")
		for _, op := range ops {
			wg.Add(1)
			go func() {
				defer wg.Done()
				switch op {
				case 0:
					ctrl.Disconnect(context.Background())
				case 1:
					ctrl.SetSuspended(true)
					ctrl.SetSuspended(false)
				case 2:
					ctrl.Close()
				}
			}()
		}
		wg.Wait()
		callCancel()
		call2Cancel()
	})
}

// --- 5179c6399: LiveKit endpoint validation & track reader generation guard ---

func TestProperty_LiveKitEndpointAndTrackReaderGen_5179c6399(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		scheme := rapid.SampledFrom([]string{"ws", "wss", "WS", "WSS", "http", "https", "ftp", "javascript", ""}).Draw(t, "scheme")
		host := rapid.SampledFrom([]string{"livekit.example.com", "127.0.0.1", "localhost", "::1", "10.0.0.5", ""}).Draw(t, "host")
		port := rapid.SampledFrom([]string{"", ":7880", ":443"}).Draw(t, "port")
		userInfo := rapid.SampledFrom([]string{"", "user:pass@", "tok@"}).Draw(t, "userinfo")
		ctrlByte := rapid.SampledFrom([]string{"", " ", "\t", "\r", "\n", "\x00", "\x1f", "\x7f"}).Draw(t, "ctrl")
		apiBase := rapid.SampledFrom([]string{"", "https://teamhub.example.com", "http://127.0.0.1:8080", "http://localhost:8080"}).Draw(t, "api_base")

		hostPart := host
		if host == "::1" && port != "" {
			hostPart = "[::1]"
		} else if host == "::1" {
			hostPart = "[::1]"
		}
		endpoint := scheme + "://" + userInfo + hostPart + port + "/r" + ctrlByte + "tc"
		if scheme == "" {
			endpoint = hostPart + port + "/r" + ctrlByte + "tc"
		}

		err := ValidateLiveKitEndpoint(endpoint, apiBase)

		wantValidScheme := strings.EqualFold(scheme, "ws") || strings.EqualFold(scheme, "wss")
		hasCtrl := ctrlByte != ""
		hasCred := userInfo != ""
		hasHost := host != ""
		loopbackMismatch := isLoopbackHost(host) && strings.HasPrefix(apiBase, "https://teamhub.example.com")

		if !wantValidScheme || hasCtrl || hasCred || !hasHost || loopbackMismatch {
			if err == nil {
				t.Fatalf("expected error for endpoint=%q apiBase=%q", endpoint, apiBase)
			}
			if wantValidScheme && !hasCtrl && !hasCred && hasHost && loopbackMismatch && !errors.Is(err, ErrLoopbackLiveKitEndpoint) {
				t.Fatalf("expected ErrLoopbackLiveKitEndpoint for endpoint=%q apiBase=%q, got %v", endpoint, apiBase, err)
			}
		} else if err != nil {
			t.Fatalf("expected valid endpoint=%q apiBase=%q, got %v", endpoint, apiBase, err)
		}

		// Verify stopTrackReaderGen(trackID, oldGen) never deletes or cancels a newer generation.
		sessCtx, sessCancel := context.WithCancel(context.Background())
		defer sessCancel()
		sess := &liveKitRoomSession{
			ctx:          sessCtx,
			cancel:       sessCancel,
			trackCancels: map[string]trackCancelEntry{},
		}

		trackID := rapid.SampledFrom([]string{"TR_a", "TR_b", "TR_c"}).Draw(t, "track_id")
		gen1 := rapid.Uint64Range(1, 100).Draw(t, "gen1")
		gen2 := gen1 + rapid.Uint64Range(1, 100).Draw(t, "gen_delta")

		var c1Called, c2Called atomic.Bool
		sess.trackCancels[trackID] = trackCancelEntry{gen: gen1, cancel: func() { c1Called.Store(true) }}
		// Replace with newer generation gen2.
		sess.trackCancels[trackID] = trackCancelEntry{gen: gen2, cancel: func() { c2Called.Store(true) }}

		// Stale reader exits and calls stopTrackReaderGen(trackID, gen1).
		sess.stopTrackReaderGen(trackID, gen1)
		if c2Called.Load() {
			t.Fatalf("stale stopTrackReaderGen(gen=%d) canceled newer gen=%d", gen1, gen2)
		}
		if entry, ok := sess.trackCancels[trackID]; !ok || entry.gen != gen2 {
			t.Fatalf("stale stopTrackReaderGen removed newer generation entry")
		}

		// Matching generation cancels and removes cleanly.
		sess.stopTrackReaderGen(trackID, gen2)
		if !c2Called.Load() {
			t.Fatalf("matching stopTrackReaderGen(gen=%d) did not cancel entry", gen2)
		}
		if _, ok := sess.trackCancels[trackID]; ok {
			t.Fatalf("matching stopTrackReaderGen did not delete entry")
		}
	})
}

// --- f493b5945: Security error precedence over net.Error (*url.Error) ---

type propNetError struct {
	msg     string
	timeout bool
}

func (e propNetError) Error() string   { return e.msg }
func (e propNetError) Timeout() bool   { return e.timeout }
func (e propNetError) Temporary() bool { return true }

func TestProperty_VoiceSecurityErrorPrecedenceOverNetError_f493b5945(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		kind := rapid.IntRange(0, 5).Draw(t, "kind")
		wrapInURLError := rapid.Bool().Draw(t, "wrap_url_err")
		wrapDepth := rapid.IntRange(0, 3).Draw(t, "wrap_depth")

		var base error
		var wantCode string
		var wantTransport bool

		switch kind {
		case 0:
			base = api.ErrTLSFingerprintMismatch
			wantCode = "TLS_MISMATCH"
			wantTransport = false
		case 1:
			base = api.ErrPlainHTTPDisallowed
			wantCode = "PLAIN_HTTP"
			wantTransport = false
		case 2:
			base = context.DeadlineExceeded
			wantCode = "TIMEOUT"
			wantTransport = true
		case 3:
			base = propNetError{msg: "dial timeout", timeout: true}
			wantCode = "TIMEOUT"
			wantTransport = true
		case 4:
			base = propNetError{msg: "connection refused", timeout: false}
			wantCode = "NETWORK"
			wantTransport = true
		case 5:
			code := rapid.SampledFrom([]string{"VOICE_BLOCKED", "RATE_LIMITED", "QUOTA_EXCEEDED"}).Draw(t, "api_code")
			status := rapid.SampledFrom([]int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusConflict, http.StatusServiceUnavailable}).Draw(t, "status")
			msg := rapid.SampledFrom([]string{"custom message", "   ", "server detail"}).Draw(t, "api_msg")
			base = &api.APIError{StatusCode: status, Code: code, Message: msg}
			wantCode = code
			wantTransport = wrapInURLError // *url.Error implements net.Error when wrapping non-security APIError
		}

		err := base
		if wrapInURLError {
			err = &url.Error{Op: "Post", URL: "https://host.example/voice", Err: err}
		}
		for i := 0; i < wrapDepth; i++ {
			err = fmt.Errorf("layer %d: %w", i, err)
		}

		gotCode := apiErrorCode(err)
		gotTransport := isTransportFailure(err)
		gotDetail := voiceFailureDetail(err)

		if gotCode != wantCode {
			t.Fatalf("apiErrorCode(%v) = %q, want %q (kind=%d urlWrap=%v)", err, gotCode, wantCode, kind, wrapInURLError)
		}
		if gotTransport != wantTransport {
			t.Fatalf("isTransportFailure(%v) = %v, want %v (kind=%d urlWrap=%v)", err, gotTransport, wantTransport, kind, wrapInURLError)
		}
		if kind == 0 || kind == 1 {
			if gotDetail == "" {
				t.Fatalf("expected non-empty voiceFailureDetail for security error %v", err)
			}
		}
		if kind == 5 {
			var apiErr *api.APIError
			if errors.As(base, &apiErr) && (apiErr.IsUnauthenticated() || apiErr.IsConflict()) {
				if gotDetail != "" {
					t.Fatalf("expected empty voiceFailureDetail for unauthenticated/conflict APIError, got %q", gotDetail)
				}
			}
		}
	})
}

package voice_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"math"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/voice"
)

type briefingFakeCapture struct {
	ch   chan voice.AudioFrame
	done chan struct{}
	once sync.Once
}

func newBriefingFakeCapture() *briefingFakeCapture {
	return &briefingFakeCapture{
		ch:   make(chan voice.AudioFrame, 64),
		done: make(chan struct{}),
	}
}

func (c *briefingFakeCapture) ReadFrame(ctx context.Context) (voice.AudioFrame, error) {
	select {
	case <-ctx.Done():
		return voice.AudioFrame{}, ctx.Err()
	case <-c.done:
		return voice.AudioFrame{}, context.Canceled
	case f := <-c.ch:
		return f, nil
	}
}

func (c *briefingFakeCapture) Close() error {
	c.once.Do(func() { close(c.done) })
	return nil
}

type briefingFakePlayback struct {
	mu           sync.Mutex
	totalSamples int
	closed       bool
}

func (p *briefingFakePlayback) WriteSamples(samples []float32, _, _ int) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return errors.New("closed")
	}
	p.totalSamples += len(samples)
	return nil
}

func (p *briefingFakePlayback) SetMuted(_ bool) {}

func (p *briefingFakePlayback) Close() error {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	return nil
}

func (p *briefingFakePlayback) Samples() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.totalSamples
}

type briefingFakeAudio struct {
	mu           sync.Mutex
	lastCapture  *briefingFakeCapture
	playbacks    []*briefingFakePlayback
	openCapErr   error
	totalWritten int
}

func (a *briefingFakeAudio) OpenCapture(_ context.Context, _, _, _ int) (voice.AudioCapture, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.openCapErr != nil {
		return nil, a.openCapErr
	}
	c := newBriefingFakeCapture()
	a.lastCapture = c
	return c, nil
}

func (a *briefingFakeAudio) OpenPlayback(_ context.Context, _, _ int) (voice.AudioPlayback, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	pb := &briefingFakePlayback{}
	a.playbacks = append(a.playbacks, pb)
	return pb, nil
}

func (a *briefingFakeAudio) TotalPlayedSamples() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	sum := 0
	for _, pb := range a.playbacks {
		sum += pb.Samples()
	}
	return sum
}

func (a *briefingFakeAudio) PlaybackCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.playbacks)
}

func (a *briefingFakeAudio) Capture() *briefingFakeCapture {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.lastCapture
}

type briefingFakePerm struct {
	mu     sync.Mutex
	status voice.PermissionStatus
}

func (p *briefingFakePerm) Check(_ context.Context) (voice.PermissionStatus, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.status, nil
}

func (p *briefingFakePerm) Request(_ context.Context) (voice.PermissionStatus, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.status, nil
}

func (p *briefingFakePerm) OpenSettings() error { return nil }

func waitPlayerCond(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timed out waiting for BriefingPlayer condition")
}

func buildCustomWAV(audioFormat uint16, channels uint16, sampleRate uint32, bitsPerSample uint16, extraChunks [][]byte, data []byte) []byte {
	var body bytes.Buffer
	// Optional leading JUNK/LIST chunks before fmt/data.
	for _, ch := range extraChunks {
		body.Write(ch)
	}
	// fmt chunk
	body.WriteString("fmt ")
	_ = binary.Write(&body, binary.LittleEndian, uint32(16))
	_ = binary.Write(&body, binary.LittleEndian, audioFormat)
	_ = binary.Write(&body, binary.LittleEndian, channels)
	_ = binary.Write(&body, binary.LittleEndian, sampleRate)
	byteRate := sampleRate * uint32(channels) * uint32(bitsPerSample) / 8
	blockAlign := channels * bitsPerSample / 8
	_ = binary.Write(&body, binary.LittleEndian, byteRate)
	_ = binary.Write(&body, binary.LittleEndian, blockAlign)
	_ = binary.Write(&body, binary.LittleEndian, bitsPerSample)
	// data chunk
	body.WriteString("data")
	_ = binary.Write(&body, binary.LittleEndian, uint32(len(data)))
	body.Write(data)

	var out bytes.Buffer
	out.WriteString("RIFF")
	_ = binary.Write(&out, binary.LittleEndian, uint32(4+body.Len()))
	out.WriteString("WAVE")
	out.Write(body.Bytes())
	return out.Bytes()
}

func TestWAVCodecDecodeAndEncodeRoundTrip(t *testing.T) {
	t.Parallel()
	// 1. EncodeMonoWAV16 + DecodeWAV PCM16 round-trip with clamping and NaN safety.
	in := []float32{-1.5, -0.5, 0, 0.5, 1.8, float32(math.NaN())}
	encoded, err := voice.EncodeMonoWAV16(in, 16000)
	if err != nil {
		t.Fatalf("EncodeMonoWAV16: %v", err)
	}
	dec, err := voice.DecodeWAV(encoded)
	if err != nil {
		t.Fatalf("DecodeWAV(PCM16): %v", err)
	}
	if dec.SampleRate != 16000 || dec.Channels != 1 || dec.BitsPerSample != 16 || len(dec.Samples) != len(in) {
		t.Fatalf("unexpected decoded metadata: %+v", dec)
	}
	if dec.Samples[0] < -1.0 || dec.Samples[0] > -0.99 {
		t.Fatalf("expected clamped -1.0 sample, got %f", dec.Samples[0])
	}
	if dec.Samples[4] < 0.99 || dec.Samples[4] > 1.0 {
		t.Fatalf("expected clamped +1.0 sample, got %f", dec.Samples[4])
	}
	if dec.Samples[5] != 0 {
		t.Fatalf("expected NaN clamped to 0, got %f", dec.Samples[5])
	}

	// 2. Skip odd-sized JUNK and LIST chunks cleanly.
	var junk bytes.Buffer
	junk.WriteString("JUNK")
	_ = binary.Write(&junk, binary.LittleEndian, uint32(3))
	junk.Write([]byte{'a', 'b', 'c', 0}) // odd size + 1 pad byte

	var listChunk bytes.Buffer
	listChunk.WriteString("LIST")
	_ = binary.Write(&listChunk, binary.LittleEndian, uint32(4))
	listChunk.WriteString("INFO")

	// PCM 8-bit unsigned stereo
	pcm8 := []byte{0, 128, 255, 128}
	raw8 := buildCustomWAV(1, 2, 8000, 8, [][]byte{junk.Bytes(), listChunk.Bytes()}, pcm8)
	dec8, err := voice.DecodeWAV(raw8)
	if err != nil {
		t.Fatalf("DecodeWAV(PCM8): %v", err)
	}
	if dec8.Channels != 2 || dec8.SampleRate != 8000 || len(dec8.Samples) != 4 {
		t.Fatalf("unexpected PCM8 decode: %+v", dec8)
	}
	mono := voice.DownmixToMono(dec8.Samples, 2)
	if len(mono) != 2 {
		t.Fatalf("DownmixToMono len = %d, want 2", len(mono))
	}

	// 3. IEEE float32 WAV
	var f32Buf bytes.Buffer
	for _, s := range []float32{0.25, -0.75} {
		_ = binary.Write(&f32Buf, binary.LittleEndian, math.Float32bits(s))
	}
	raw32 := buildCustomWAV(3, 1, 24000, 32, nil, f32Buf.Bytes())
	dec32, err := voice.DecodeWAV(raw32)
	if err != nil {
		t.Fatalf("DecodeWAV(Float32): %v", err)
	}
	if len(dec32.Samples) != 2 || math.Abs(float64(dec32.Samples[0]-0.25)) > 1e-5 || math.Abs(float64(dec32.Samples[1]+0.75)) > 1e-5 {
		t.Fatalf("unexpected float32 samples: %+v", dec32.Samples)
	}

	// 4. Reject invalid WAV inputs cleanly.
	if _, err := voice.DecodeWAV([]byte("NOT_WAV_DATA")); err == nil {
		t.Fatal("expected error for non-RIFF bytes")
	}
	if _, err := voice.EncodeMonoWAV16(nil, 16000); err == nil {
		t.Fatal("expected error for empty samples")
	}
}

func TestBriefingPlayerBinaryStreamFallbackControlsAndVoiceBargeIn(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cl.Close()

	audio := &briefingFakeAudio{}
	perms := &briefingFakePerm{status: voice.PermissionGranted}
	player := voice.NewBriefingPlayer(voice.BriefingPlayerDeps{
		Client:        func() *api.Client { return cl },
		TenantID:      func() string { return srv.TenantID },
		Audio:         audio,
		Permissions:   perms,
		ChunkInterval: 5 * time.Millisecond,
	})
	defer player.Close()

	ctx := context.Background()

	// 1. Refresh context & generate duo briefing.
	if err := player.Refresh(ctx); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if snap := player.Snapshot(); snap.Context == nil || snap.Context.Counts.AwayRecap != 1 {
		t.Fatalf("expected loaded briefing context, got %+v", snap.Context)
	}

	session, err := player.Generate(ctx, api.BriefingStyleDuo)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if len(session.Manifest.Chapters) != 2 {
		t.Fatalf("expected 2 chapters, got %d", len(session.Manifest.Chapters))
	}

	// 2. Binary chapter WAV streaming playback + rate change + pause + seek + next/prev.
	if err := player.Play(ctx); err != nil {
		t.Fatalf("Play: %v", err)
	}
	waitPlayerCond(t, 2*time.Second, func() bool {
		return audio.TotalPlayedSamples() > 0 && player.Snapshot().Status == voice.BriefingStatusPlaying
	})

	player.SetRate(ctx, 1.5)
	if got := player.Snapshot().PlaybackRate; got != 1.5 {
		t.Fatalf("PlaybackRate = %v, want 1.5", got)
	}
	if next := player.CycleRate(ctx); next != 2.0 {
		t.Fatalf("CycleRate(1.5) = %v, want 2.0", next)
	}
	player.SetRate(ctx, 1.0)

	player.Pause(ctx)
	if st := player.Snapshot().Status; st != voice.BriefingStatusPaused {
		t.Fatalf("status after Pause = %q, want paused", st)
	}

	if err := player.NextChapter(ctx); err != nil {
		t.Fatalf("NextChapter: %v", err)
	}
	if got := player.Snapshot().ChapterIndex; got != 1 {
		t.Fatalf("ChapterIndex after NextChapter = %d, want 1", got)
	}

	if err := player.SeekMs(ctx, 15000); err != nil {
		t.Fatalf("SeekMs(15000): %v", err)
	}
	if snap := player.Snapshot(); snap.ChapterIndex != 1 || snap.ChapterPositionMs != 5000 || snap.PositionMs != 15000 {
		t.Fatalf("unexpected seek snapshot: ch=%d chPos=%d pos=%d", snap.ChapterIndex, snap.ChapterPositionMs, snap.PositionMs)
	}

	// 3. Full Voice Barge-In flow: StartVoiceBargeIn -> capture PCM -> CommitVoiceBargeIn -> transcribe -> barge-in -> ack WAV -> ResumeAfterBargeIn(-2s).
	if err := player.StartVoiceBargeIn(ctx); err != nil {
		t.Fatalf("StartVoiceBargeIn: %v", err)
	}
	if st := player.Snapshot().Status; st != voice.BriefingStatusRecordingBargeIn {
		t.Fatalf("status after StartVoiceBargeIn = %q, want recording_barge_in", st)
	}

	capRef := audio.Capture()
	if capRef == nil {
		t.Fatal("expected opened AudioCapture during StartVoiceBargeIn")
	}
	tone := make([]float32, voice.FrameSamples)
	for i := range tone {
		tone[i] = 0.35 * float32(math.Sin(2*math.Pi*440*float64(i)/float64(voice.SampleRate)))
	}
	capRef.ch <- voice.AudioFrame{Samples: tone, SampleRate: voice.SampleRate, Channels: 1}
	capRef.ch <- voice.AudioFrame{Samples: tone, SampleRate: voice.SampleRate, Channels: 1}
	waitPlayerCond(t, 2*time.Second, func() bool {
		return player.Snapshot().RecordingLevel > 0.1 && player.Snapshot().RecordingDurationMs > 0
	})

	receipt, err := player.CommitVoiceBargeIn(ctx, "en")
	if err != nil {
		t.Fatalf("CommitVoiceBargeIn: %v", err)
	}
	if receipt.RoomID != "room_general" || receipt.AcknowledgementText == "" {
		t.Fatalf("unexpected receipt: %+v", receipt)
	}
	waitPlayerCond(t, 2*time.Second, func() bool {
		return player.Snapshot().AckAudioPlayed >= 1
	})
	if snap := player.Snapshot(); snap.Status != voice.BriefingStatusHandedOff || !snap.HandoffActive {
		t.Fatalf("expected handed_off state after barge-in, got status=%q active=%v", snap.Status, snap.HandoffActive)
	}

	// ResumeAfterBargeIn must rewind local chapter position by 2000ms (5000ms -> 3000ms) and resume playback.
	if err := player.ResumeAfterBargeIn(ctx); err != nil {
		t.Fatalf("ResumeAfterBargeIn: %v", err)
	}
	snap := player.Snapshot()
	if snap.HandoffActive {
		t.Fatal("expected HandoffActive cleared after ResumeAfterBargeIn")
	}
	if snap.ChapterPositionMs < 3000 || snap.ChapterPositionMs > 4500 {
		t.Fatalf("expected rewound ChapterPositionMs near 3000ms, got %d", snap.ChapterPositionMs)
	}
	waitPlayerCond(t, 2*time.Second, func() bool {
		for _, cmd := range srv.SnapshotBriefingPlaybackCommands() {
			if cmd.Action == "complete_handoff" && cmd.RewindMs != nil && *cmd.RewindMs == voice.BargeInRewindMs {
				return true
			}
		}
		return false
	})

	// 4. Test suspend pauses playback cleanly.
	player.SetSuspended(true)
	if snap := player.Snapshot(); snap.Status != voice.BriefingStatusPaused || !snap.SuspendedPaused {
		t.Fatalf("expected paused + SuspendedPaused after SetSuspended(true), got %+v", snap)
	}
	player.SetSuspended(false)

	// 5. Verify rewind clamping to 0 when chapter offset < 2000ms.
	if err := player.SeekMs(ctx, 10500); err != nil {
		t.Fatalf("SeekMs(10500): %v", err)
	}
	if _, err := player.SubmitBargeIn(ctx, "Send a quick follow-up to Maya"); err != nil {
		t.Fatalf("SubmitBargeIn(text): %v", err)
	}
	if err := player.ResumeAfterBargeIn(ctx); err != nil {
		t.Fatalf("ResumeAfterBargeIn(clamp): %v", err)
	}
	if pos := player.Snapshot().PositionMs; pos < 10000 || pos > 11000 {
		t.Fatalf("expected PositionMs clamped to chapter start 10000ms, got %d", pos)
	}
	player.Pause(ctx)
}

func TestBriefingPlayerBase64FallbackScriptOnlyAndOfflineFallback(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	// Disable binary chapter WAV endpoint (404) so player transparently falls back to chapter.AudioBase64.
	srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
		st.FailChapterAudioCode = http.StatusNotFound
	})

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cl.Close()

	audio := &briefingFakeAudio{}
	player := voice.NewBriefingPlayer(voice.BriefingPlayerDeps{
		Client:        func() *api.Client { return cl },
		TenantID:      func() string { return srv.TenantID },
		Audio:         audio,
		Permissions:   &briefingFakePerm{status: voice.PermissionGranted},
		ChunkInterval: 5 * time.Millisecond,
	})
	defer player.Close()

	ctx := context.Background()
	if _, err := player.Generate(ctx, api.BriefingStyleSolo); err != nil {
		t.Fatalf("Generate(solo): %v", err)
	}
	if err := player.Play(ctx); err != nil {
		t.Fatalf("Play(base64 fallback): %v", err)
	}
	waitPlayerCond(t, 2*time.Second, func() bool {
		return audio.TotalPlayedSamples() > 0 && player.Snapshot().AudioAvailable
	})
	player.Pause(ctx)

	// Script-only briefing advances timeline cleanly without failing.
	scriptSess := srv.SeedBriefingSession(api.BriefingStyleSolo, true)
	scriptSess.Manifest.Chapters[0].DurationMs = 40
	scriptSess.Manifest.Chapters[1].DurationMs = 40
	scriptSess.Manifest.TotalDurationMs = 80
	player.SetSession(&scriptSess)
	if err := player.Play(ctx); err != nil {
		t.Fatalf("Play(script_only): %v", err)
	}
	waitPlayerCond(t, 2*time.Second, func() bool {
		return player.Snapshot().Status == voice.BriefingStatusCompleted
	})

	// Offline / 503 Mac-asleep error sets HostOffline cleanly instead of raw error strings.
	srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
		st.FailBargeInStatus = http.StatusServiceUnavailable
	})
	if _, err := player.SubmitBargeIn(ctx, "Ping release team"); err == nil {
		t.Fatal("expected error when barge-in returns 503")
	}
	if snap := player.Snapshot(); !snap.HostOffline || snap.ErrorMessage != "" {
		t.Fatalf("expected HostOffline=true without raw HTTP message, got %+v", snap)
	}

	// CancelVoiceBargeIn discards recording cleanly.
	if err := player.StartVoiceBargeIn(ctx); err != nil {
		t.Fatalf("StartVoiceBargeIn(cancel test): %v", err)
	}
	player.CancelVoiceBargeIn()
	if st := player.Snapshot().Status; st != voice.BriefingStatusPaused {
		t.Fatalf("status after CancelVoiceBargeIn = %q, want paused", st)
	}
}

func TestBriefingPlayerConcurrentRaceSafety(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cl.Close()

	player := voice.NewBriefingPlayer(voice.BriefingPlayerDeps{
		Client:        func() *api.Client { return cl },
		TenantID:      func() string { return srv.TenantID },
		Audio:         &briefingFakeAudio{},
		Permissions:   &briefingFakePerm{status: voice.PermissionGranted},
		ChunkInterval: 5 * time.Millisecond,
	})
	defer player.Close()

	ctx := context.Background()
	if _, err := player.Generate(ctx, api.BriefingStyleDuo); err != nil {
		t.Fatalf("Generate: %v", err)
	}

	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for step := range 12 {
				switch (id + step) % 5 {
				case 0:
					_ = player.Play(ctx)
				case 1:
					player.Pause(ctx)
				case 2:
					player.CycleRate(ctx)
				case 3:
					_ = player.SelectChapter(ctx, step%2)
				default:
					_ = player.Snapshot()
				}
			}
		}(i)
	}
	wg.Wait()
}

func TestBriefingPlayerAudioCacheLRUBudgetAndOversizedBase64Guard(t *testing.T) {
	t.Parallel()
	// Build a valid 1-second 8kHz mono PCM16 WAV (~32 KiB float32 decoded = 8000 * 4 bytes).
	// Set MaxAudioCacheBytes to 48 KiB so at most 1 chapter fits in cache at a time.
	const sampleRate = 8000
	samples := make([]float32, sampleRate)
	for i := range samples {
		samples[i] = float32(0.1 * math.Sin(2*math.Pi*440*float64(i)/float64(sampleRate)))
	}
	wavRaw, err := voice.EncodeMonoWAV16(samples, sampleRate)
	if err != nil {
		t.Fatalf("EncodeMonoWAV16: %v", err)
	}
	wavB64 := base64.StdEncoding.EncodeToString(wavRaw)

	const budgetBytes = 48 * 1024 // fits 1 chapter (~32 KiB), evicts LRU when loading 2nd/3rd chapter
	player := voice.NewBriefingPlayer(voice.BriefingPlayerDeps{
		Audio:              &briefingFakeAudio{},
		Permissions:        &briefingFakePerm{status: voice.PermissionGranted},
		ChunkInterval:      5 * time.Millisecond,
		MaxAudioCacheBytes: budgetBytes,
	})
	defer player.Close()

	chapters := make([]api.BriefingChapterManifest, 4)
	for i := range chapters {
		chapters[i] = api.BriefingChapterManifest{
			Index:       i,
			Title:       "Chapter",
			StartMs:     int64(i * 1000),
			EndMs:       int64((i + 1) * 1000),
			DurationMs:  1000,
			AudioBase64: wavB64,
		}
	}
	player.SetSession(&api.BriefingSessionView{
		Manifest: api.BriefingPodcastManifest{
			ID:              "brief_lru_1",
			Title:           "LRU Test Briefing",
			AudioFormat:     api.BriefingAudioFormatWAV,
			TotalDurationMs: 4000,
			Chapters:        chapters,
		},
		Playback: api.BriefingPlaybackState{PlaybackRate: 1.0},
	})

	ctx := context.Background()
	for i := range chapters {
		if err := player.SelectChapter(ctx, i); err != nil {
			t.Fatalf("SelectChapter(%d): %v", i, err)
		}
		if err := player.Play(ctx); err != nil {
			t.Fatalf("Play(%d): %v", i, err)
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			snap := player.Snapshot()
			if snap.Status == voice.BriefingStatusPlaying && snap.Manifest != nil && snap.Manifest.Chapters[i].AudioBase64 == "" {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		player.Pause(ctx)

		entries, cachedBytes := player.AudioCacheStats()
		if entries > 2 || cachedBytes > budgetBytes {
			t.Fatalf("chapter %d: audio cache exceeded LRU budget: entries=%d bytes=%d (max=%d)", i, entries, cachedBytes, budgetBytes)
		}
		snap := player.Snapshot()
		if snap.Manifest.Chapters[i].AudioBase64 != "" {
			t.Fatalf("chapter %d: expected redundant inline AudioBase64 cleared after decode", i)
		}
	}

	// Oversized inline base64 (>24 MiB decoded length) must be rejected before decoding.
	oversizedB64 := strings.Repeat("AAAA", (25<<20)/3)
	player.SetSession(&api.BriefingSessionView{
		Manifest: api.BriefingPodcastManifest{
			ID:              "brief_oversized_1",
			Title:           "Oversized Guard",
			AudioFormat:     api.BriefingAudioFormatWAV,
			TotalDurationMs: 1000,
			Chapters: []api.BriefingChapterManifest{
				{
					Index:       0,
					Title:       "Too Large",
					DurationMs:  1000,
					AudioBase64: oversizedB64,
				},
			},
		},
		Playback: api.BriefingPlaybackState{PlaybackRate: 1.0},
	})
	if err := player.Play(ctx); err != nil {
		t.Fatalf("Play(oversized): %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		snap := player.Snapshot()
		if snap.ErrorMessage != "" && snap.Status == voice.BriefingStatusPaused {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	snap := player.Snapshot()
	if !strings.Contains(snap.ErrorMessage, "exceeds safety limit") {
		t.Fatalf("expected oversized inline AudioBase64 rejected pre-decode, got snap=%+v", snap)
	}
}

func TestBriefingPlayerAntiDoubleTriggerAndHostResetCancellation(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cl.Close()

	audio := &briefingFakeAudio{}
	player := voice.NewBriefingPlayer(voice.BriefingPlayerDeps{
		Client:        func() *api.Client { return cl },
		TenantID:      func() string { return srv.TenantID },
		Audio:         audio,
		Permissions:   &briefingFakePerm{status: voice.PermissionGranted},
		ChunkInterval: 5 * time.Millisecond,
	})
	defer player.Close()

	ctx := context.Background()
	sess := srv.SeedBriefingSession(api.BriefingStyleDuo, true)
	player.SetSession(&sess)

	// 1. Rapid double-tap on Generate while first generation is in flight -> second returns ErrBriefingBusy.
	genStarted := make(chan struct{}, 1)
	genRelease := make(chan struct{})
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/voice-companion/briefings/generate" {
			select {
			case genStarted <- struct{}{}:
			default:
			}
			<-genRelease
		}
		return false
	})
	var genWG sync.WaitGroup
	genWG.Add(1)
	go func() {
		defer genWG.Done()
		_, _ = player.Generate(ctx, api.BriefingStyleDuo)
	}()
	<-genStarted
	if _, err := player.Generate(ctx, api.BriefingStyleSolo); !errors.Is(err, voice.ErrBriefingBusy) {
		close(genRelease)
		genWG.Wait()
		t.Fatalf("expected ErrBriefingBusy on concurrent Generate, got %v", err)
	}
	close(genRelease)
	genWG.Wait()
	srv.SetBeforeServe(nil)

	// 2. Rapid double-tap on StartVoiceBargeIn & CommitVoiceBargeIn + chapter seek guard while recording.
	if err := player.StartVoiceBargeIn(ctx); err != nil {
		t.Fatalf("StartVoiceBargeIn: %v", err)
	}
	if err := player.StartVoiceBargeIn(ctx); !errors.Is(err, voice.ErrBriefingBusy) {
		t.Fatalf("expected ErrBriefingBusy on duplicate StartVoiceBargeIn, got %v", err)
	}
	if err := player.NextChapter(ctx); !errors.Is(err, voice.ErrBriefingBusy) {
		t.Fatalf("expected ErrBriefingBusy on NextChapter during voice barge-in recording, got %v", err)
	}
	tone := make([]float32, voice.FrameSamples)
	for i := range tone {
		tone[i] = 0.3
	}
	audio.Capture().ch <- voice.AudioFrame{Samples: tone, SampleRate: voice.SampleRate, Channels: 1}
	waitPlayerCond(t, 2*time.Second, func() bool {
		return player.Snapshot().RecordingDurationMs > 0
	})

	transStarted := make(chan struct{}, 1)
	transRelease := make(chan struct{})
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/voice-companion/audio/transcribe" {
			select {
			case transStarted <- struct{}{}:
			default:
			}
			select {
			case <-transRelease:
			case <-r.Context().Done():
			}
		}
		return false
	})
	var commitErr error
	var commitWG sync.WaitGroup
	commitWG.Add(1)
	go func() {
		defer commitWG.Done()
		_, commitErr = player.CommitVoiceBargeIn(ctx, "en")
	}()
	<-transStarted

	// Second rapid CommitVoiceBargeIn must return ErrBriefingBusy and NEVER clobber with EMPTY_RECORDING.
	if _, err := player.CommitVoiceBargeIn(ctx, "en"); !errors.Is(err, voice.ErrBriefingBusy) {
		close(transRelease)
		commitWG.Wait()
		t.Fatalf("expected ErrBriefingBusy on duplicate CommitVoiceBargeIn, got %v", err)
	}
	if st := player.Snapshot(); st.Status != voice.BriefingStatusSubmittingBargeIn || st.ErrorCode != "" {
		close(transRelease)
		commitWG.Wait()
		t.Fatalf("duplicate CommitVoiceBargeIn corrupted in-flight barge-in state: %+v", st)
	}
	close(transRelease)
	commitWG.Wait()
	srv.SetBeforeServe(nil)
	if commitErr != nil {
		t.Fatalf("first CommitVoiceBargeIn failed unexpectedly: %v", commitErr)
	}

	// 3. ResetForHostChange mid-SubmitBargeIn must cancel in-flight request and never leak stale receipt.
	bargeStarted := make(chan struct{}, 1)
	bargeRelease := make(chan struct{})
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/barge-in") {
			select {
			case bargeStarted <- struct{}{}:
			default:
			}
			select {
			case <-bargeRelease:
			case <-r.Context().Done():
			}
		}
		return false
	})
	var resetWG sync.WaitGroup
	resetWG.Add(1)
	go func() {
		defer resetWG.Done()
		_, _ = player.SubmitBargeIn(ctx, "Stale host utterance")
	}()
	<-bargeStarted
	player.ResetForHostChange()
	close(bargeRelease)
	resetWG.Wait()
	srv.SetBeforeServe(nil)

	if st := player.Snapshot(); st.Receipt != nil || st.Status != voice.BriefingStatusIdle {
		t.Fatalf("ResetForHostChange leaked stale barge-in receipt or status: %+v", st)
	}
}

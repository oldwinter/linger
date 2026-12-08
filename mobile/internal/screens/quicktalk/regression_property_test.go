package quicktalk

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	voicecore "github.com/oldwinter/linger/mobile/internal/voice"
	"pgregory.net/rapid"
)

// Covers commits: 90caac2ec, 13b3669e9, 5ccb4a28c
// Bug classes:
// - mobile-quicktalk-deeplink-no-autosubmit (90caac2ec)
// - quicktalk-session-reentrancy-and-generation-guards (13b3669e9)
// - quicktalk-voice-call-audio-focus-exclusion (5ccb4a28c)

type qtPropCapture struct {
	ch     chan voicecore.AudioFrame
	done   chan struct{}
	once   sync.Once
	closed atomic.Bool
}

func newQTPropCapture() *qtPropCapture {
	c := &qtPropCapture{
		ch:   make(chan voicecore.AudioFrame, 8),
		done: make(chan struct{}),
	}
	c.ch <- voicecore.AudioFrame{
		Samples:    []float32{0.1, -0.1, 0.2, -0.2},
		SampleRate: voicecore.SampleRate,
		Channels:   1,
	}
	return c
}

func (c *qtPropCapture) ReadFrame(ctx context.Context) (voicecore.AudioFrame, error) {
	select {
	case <-ctx.Done():
		return voicecore.AudioFrame{}, ctx.Err()
	case <-c.done:
		return voicecore.AudioFrame{}, context.Canceled
	case f := <-c.ch:
		return f, nil
	}
}

func (c *qtPropCapture) Close() error {
	c.closed.Store(true)
	c.once.Do(func() { close(c.done) })
	return nil
}

type qtPropPlayback struct {
	closed atomic.Bool
}

func (p *qtPropPlayback) WriteSamples([]float32, int, int) error { return nil }
func (p *qtPropPlayback) SetMuted(bool)                          {}
func (p *qtPropPlayback) Close() error {
	p.closed.Store(true)
	return nil
}

type qtPropAudioDevice struct {
	mu            sync.Mutex
	captures      []*qtPropCapture
	playbacks     []*qtPropPlayback
	captureOpens  atomic.Int32
	playbackOpens atomic.Int32
	openCapDelay  time.Duration
}

func (d *qtPropAudioDevice) OpenCapture(ctx context.Context, _, _, _ int) (voicecore.AudioCapture, error) {
	if d.openCapDelay > 0 {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(d.openCapDelay):
		}
	}
	d.captureOpens.Add(1)
	c := newQTPropCapture()
	d.mu.Lock()
	d.captures = append(d.captures, c)
	d.mu.Unlock()
	return c, nil
}

func (d *qtPropAudioDevice) OpenPlayback(ctx context.Context, _, _ int) (voicecore.AudioPlayback, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	d.playbackOpens.Add(1)
	pb := &qtPropPlayback{}
	d.mu.Lock()
	d.playbacks = append(d.playbacks, pb)
	d.mu.Unlock()
	return pb, nil
}

func (d *qtPropAudioDevice) allClosed() bool {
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

type qtPropPerm struct{}

func (qtPropPerm) Check(context.Context) (voicecore.PermissionStatus, error) {
	return voicecore.PermissionGranted, nil
}
func (qtPropPerm) Request(context.Context) (voicecore.PermissionStatus, error) {
	return voicecore.PermissionGranted, nil
}
func (qtPropPerm) OpenSettings() error { return nil }

func newQTConnectedStore(t testing.TB, srvURL string) *state.AppStore {
	t.Helper()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfg.UpsertHost(config.HostProfile{
		ID:             "qt_host",
		Name:           "QT Host",
		PrimaryURL:     srvURL,
		Mode:           config.HostModeDirect,
		AllowPlainHTTP: true,
	})
	_ = cfg.SaveSecret("qt_host", "tok_test")
	st := state.NewAppStore(state.Options{ConfigStore: cfg})
	if err := st.ConnectHost(context.Background(), "qt_host"); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	t.Cleanup(st.Disconnect)
	return st
}

// --- 90caac2ec: Deep-link Open never auto-submits untrusted utterances ---

func TestProperty_QuickTalkDeeplinkNoAutoSubmit_90caac2ec(t *testing.T) {
	var submitCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/v0/me"):
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{
				Account: api.Account{ID: "acct_1"},
				Actors:  []api.Actor{{ID: "act_1", TenantID: "ten_1"}},
			})
		case strings.Contains(r.URL.Path, "/quick-ask"):
			submitCalls.Add(1)
			_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{Status: "completed", ReplyText: "ok"})
		default:
			_, _ = w.Write([]byte(`{"items":[]}`))
		}
	}))
	defer srv.Close()

	store := newQTConnectedStore(t, srv.URL)

	rapid.Check(t, func(t *rapid.T) {
		submitCalls.Store(0)
		dev := &qtPropAudioDevice{}
		scr := New(Deps{
			Store:       store,
			Audio:       dev,
			Permissions: qtPropPerm{},
		})
		defer scr.Close()

		utterance := rapid.SampledFrom([]string{
			"", "   ", "\t\n", "rm -rf /", "send email to boss", "\u4e2d\u6587\u6307\u4ee4",
			rapid.StringOfN(rapid.Rune(), 0, 64, 64).Draw(t, "rand_utt"),
		}).Draw(t, "utterance")
		source := rapid.SampledFrom([]string{"", "action_button", "widget", "siri", "deep_link", "custom"}).Draw(t, "source")

		scr.Open(utterance, source)
		snap := scr.Snapshot()

		if !snap.Open {
			t.Fatalf("expected Open=true after Screen.Open")
		}
		if snap.Beat != BeatListening {
			t.Fatalf("Screen.Open transitioned to Beat=%q, want %q (must never auto-submit)", snap.Beat, BeatListening)
		}
		wantPrefill := strings.TrimSpace(utterance) != ""
		if snap.PrefilledFromLink != wantPrefill {
			t.Fatalf("PrefilledFromLink=%v, want %v for utterance=%q", snap.PrefilledFromLink, wantPrefill, utterance)
		}
		if submitCalls.Load() != 0 {
			t.Fatalf("Screen.Open triggered %d SubmitQuickAsk calls, want 0", submitCalls.Load())
		}

		// ResetForSpeakingAgain or Dismiss must clear PrefilledFromLink and pending prefill state.
		if rapid.Bool().Draw(t, "use_dismiss") {
			scr.Dismiss()
			snap2 := scr.Snapshot()
			if snap2.PrefilledFromLink || snap2.Open || snap2.Beat != BeatIdle {
				t.Fatalf("Dismiss did not clear prefill/open state: %+v", snap2)
			}
		} else {
			scr.ResetForSpeakingAgain()
			snap2 := scr.Snapshot()
			if snap2.PrefilledFromLink || snap2.Beat != BeatListening {
				t.Fatalf("ResetForSpeakingAgain did not clear prefill state: %+v", snap2)
			}
		}
		scr.mu.Lock()
		pend := scr.prefillDraftPending
		draft := scr.prefillDraft
		scr.mu.Unlock()
		if pend || draft != "" {
			t.Fatalf("pending prefill draft not cleared: pending=%v draft=%q", pend, draft)
		}
	})
}

// --- 13b3669e9: Session reentrancy & generation guards under -race ---

func TestProperty_QuickTalkSessionReentrancyAndGenerationGuards_13b3669e9(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/v0/me"):
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{
				Account: api.Account{ID: "acct_1"},
				Actors:  []api.Actor{{ID: "act_1", TenantID: "ten_1"}},
			})
		case strings.Contains(r.URL.Path, "/transcribe"):
			time.Sleep(2 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(api.CompanionAudioTranscribeResponse{Transcript: "ping"})
		case strings.Contains(r.URL.Path, "/quick-ask"):
			time.Sleep(2 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{Status: "completed", ReplyText: "pong"})
		default:
			_, _ = w.Write([]byte(`{"items":[]}`))
		}
	}))
	defer srv.Close()

	store := newQTConnectedStore(t, srv.URL)

	rapid.Check(t, func(t *rapid.T) {
		dev := &qtPropAudioDevice{openCapDelay: time.Millisecond}
		scr := New(Deps{
			Store:         store,
			Audio:         dev,
			Permissions:   qtPropPerm{},
			ChunkInterval: 5 * time.Millisecond,
		})
		scr.Open("", "manual")

		// Verify duplicate StartListening while recording returns ErrBusy.
		if err := scr.StartListening(context.Background()); err != nil {
			t.Fatalf("initial StartListening: %v", err)
		}
		if err := scr.StartListening(context.Background()); !errors.Is(err, ErrBusy) {
			t.Fatalf("duplicate StartListening while recording returned %v, want ErrBusy", err)
		}
		scr.CancelListening()

		// Concurrent interleaving of all session operations.
		ops := rapid.SliceOfN(rapid.IntRange(0, 4), 4, 18).Draw(t, "ops")
		var wg sync.WaitGroup
		for _, op := range ops {
			wg.Add(1)
			go func() {
				defer wg.Done()
				switch op {
				case 0:
					_ = scr.StartListening(context.Background())
				case 1:
					_, _ = scr.CommitVoice(context.Background(), "en")
				case 2:
					scr.CancelListening()
				case 3:
					_, _ = scr.SubmitText(context.Background(), "hello world")
				case 4:
					scr.ResetForSpeakingAgain()
				}
			}()
		}
		wg.Wait()

		// Verify stale failToListeningForGen cannot mutate newer state.
		scr.mu.Lock()
		staleGen := scr.reqGen - 1
		scr.snap.Beat = BeatSpeaking
		scr.snap.ErrorCode = ""
		scr.mu.Unlock()
		scr.failToListeningForGen(staleGen, "STALE_ERR", "should not apply")
		if snap := scr.Snapshot(); snap.Beat != BeatSpeaking || snap.ErrorCode != "" {
			t.Fatalf("stale reqGen mutated state: %+v", snap)
		}

		// Close must stop all captures/playbacks/goroutines and reject subsequent calls.
		scr.Close()
		if !dev.allClosed() {
			t.Fatalf("audio handles remained open after Close()")
		}
		if err := scr.StartListening(context.Background()); !errors.Is(err, context.Canceled) {
			t.Fatalf("StartListening after Close returned %v, want context.Canceled", err)
		}
		if _, err := scr.CommitVoice(context.Background(), "en"); !errors.Is(err, context.Canceled) {
			t.Fatalf("CommitVoice after Close returned %v, want context.Canceled", err)
		}
		if _, err := scr.SubmitText(context.Background(), "after close"); !errors.Is(err, context.Canceled) {
			t.Fatalf("SubmitText after Close returned %v, want context.Canceled", err)
		}
	})
}

// --- 5ccb4a28c: Voice-call audio-focus exclusion ---

func TestProperty_QuickTalkVoiceCallAudioFocusExclusion_5ccb4a28c(t *testing.T) {
	wavBytes, err := voicecore.EncodeMonoWAV16([]float32{0.1, -0.1, 0.2, -0.2}, voicecore.SampleRate)
	if err != nil {
		t.Fatalf("EncodeMonoWAV16: %v", err)
	}
	wavB64 := base64.StdEncoding.EncodeToString(wavBytes)
	decodedWAV, err := voicecore.DecodeWAV(wavBytes)
	if err != nil {
		t.Fatalf("DecodeWAV: %v", err)
	}

	var lastIncludeAudio atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/v0/me"):
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{
				Account: api.Account{ID: "acct_1"},
				Actors:  []api.Actor{{ID: "act_1", TenantID: "ten_1"}},
			})
		case strings.Contains(r.URL.Path, "/quick-ask"):
			var req api.TenantQuickAskRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			lastIncludeAudio.Store(req.IncludeAudio)
			_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{
				Status:           "completed",
				ReplyText:        "ack",
				ReplyAudioBase64: wavB64,
			})
		default:
			_, _ = w.Write([]byte(`{"items":[]}`))
		}
	}))
	defer srv.Close()

	store := newQTConnectedStore(t, srv.URL)

	rapid.Check(t, func(t *rapid.T) {
		var callActive atomic.Bool
		dev := &qtPropAudioDevice{}
		scr := New(Deps{
			Store:             store,
			Audio:             dev,
			Permissions:       qtPropPerm{},
			IsVoiceCallActive: callActive.Load,
			ChunkInterval:     2 * time.Millisecond,
		})
		defer scr.Close()
		scr.Open("", "manual")

		steps := rapid.IntRange(4, 20).Draw(t, "steps")
		for i := 0; i < steps; i++ {
			active := rapid.Bool().Draw(t, "active")
			callActive.Store(active)
			op := rapid.IntRange(0, 2).Draw(t, "op")

			capBefore := dev.captureOpens.Load()
			playBefore := dev.playbackOpens.Load()

			switch op {
			case 0:
				err := scr.StartListening(context.Background())
				if active {
					if !errors.Is(err, ErrVoiceCallActive) {
						t.Fatalf("StartListening with voice call active returned %v, want ErrVoiceCallActive", err)
					}
					if dev.captureOpens.Load() != capBefore {
						t.Fatalf("StartListening opened audio capture while voice call active")
					}
				} else {
					scr.CancelListening()
				}
			case 1:
				_, err := scr.SubmitText(context.Background(), "status check")
				if err != nil {
					t.Fatalf("SubmitText failed: %v", err)
				}
				if active {
					if lastIncludeAudio.Load() {
						t.Fatalf("SubmitText sent IncludeAudio=true while voice call active")
					}
					if dev.playbackOpens.Load() != playBefore {
						t.Fatalf("SubmitText opened playback while voice call active")
					}
				} else {
					if !lastIncludeAudio.Load() {
						t.Fatalf("SubmitText sent IncludeAudio=false while voice call inactive")
					}
					scr.StopAudio()
					scr.playWG.Wait()
				}
			case 2:
				scr.playReplyWAV(decodedWAV)
				if active && dev.playbackOpens.Load() != playBefore {
					t.Fatalf("playReplyWAV opened playback while voice call active")
				}
				scr.StopAudio()
				scr.playWG.Wait()
			}
		}
	})
}

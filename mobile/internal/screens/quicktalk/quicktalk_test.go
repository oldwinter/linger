package quicktalk_test

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/quicktalk"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	voicecore "github.com/oldwinter/linger/mobile/internal/voice"
)

type qtFakeCapture struct {
	ch   chan voicecore.AudioFrame
	done chan struct{}
	once sync.Once
}

func newQTFakeCapture() *qtFakeCapture {
	return &qtFakeCapture{ch: make(chan voicecore.AudioFrame, 16), done: make(chan struct{})}
}

func (c *qtFakeCapture) ReadFrame(ctx context.Context) (voicecore.AudioFrame, error) {
	select {
	case <-ctx.Done():
		return voicecore.AudioFrame{}, ctx.Err()
	case <-c.done:
		return voicecore.AudioFrame{}, context.Canceled
	case f := <-c.ch:
		return f, nil
	}
}

func (c *qtFakeCapture) Close() error {
	c.once.Do(func() { close(c.done) })
	return nil
}

type qtFakePlayback struct {
	mu      sync.Mutex
	samples int
	closed  bool
}

func (p *qtFakePlayback) WriteSamples(s []float32, _, _ int) error {
	p.mu.Lock()
	p.samples += len(s)
	p.mu.Unlock()
	return nil
}
func (p *qtFakePlayback) SetMuted(_ bool) {}
func (p *qtFakePlayback) Close() error {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	return nil
}

type qtFakeAudio struct {
	mu       sync.Mutex
	cap      *qtFakeCapture
	playback *qtFakePlayback
}

func (a *qtFakeAudio) OpenCapture(_ context.Context, _, _, _ int) (voicecore.AudioCapture, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.cap = newQTFakeCapture()
	return a.cap, nil
}

func (a *qtFakeAudio) OpenPlayback(_ context.Context, _, _ int) (voicecore.AudioPlayback, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.playback = &qtFakePlayback{}
	return a.playback, nil
}

func (a *qtFakeAudio) Capture() *qtFakeCapture {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cap
}

func (a *qtFakeAudio) Playback() *qtFakePlayback {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.playback
}

type qtFakePerm struct{ status voicecore.PermissionStatus }

func (p qtFakePerm) Check(_ context.Context) (voicecore.PermissionStatus, error) {
	return p.status, nil
}
func (p qtFakePerm) Request(_ context.Context) (voicecore.PermissionStatus, error) {
	return p.status, nil
}
func (p qtFakePerm) OpenSettings() error { return nil }

func setupQuickTalkHarness(t *testing.T, idleTimeout time.Duration) (*testutil.FakeServer, *state.AppStore, *quicktalk.Screen, *qtFakeAudio, *string) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	audioDev := &qtFakeAudio{}
	var openedRoom string
	scr := quicktalk.New(quicktalk.Deps{
		Store:              store,
		Audio:              audioDev,
		Permissions:        qtFakePerm{status: voicecore.PermissionGranted},
		OnOpenRoom:         func(roomID string) { openedRoom = roomID },
		IdleDismissTimeout: idleTimeout,
		ChunkInterval:      5 * time.Millisecond,
	})
	t.Cleanup(scr.Close)
	return srv, store, scr, audioDev, &openedRoom
}

func waitForCondition(t *testing.T, timeout time.Duration, pred func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pred() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestQuickTalkVoiceAndTextFourBeatFlow(t *testing.T) {
	srv, store, scr, audioDev, openedRoom := setupQuickTalkHarness(t, 5*time.Second)

	// Cold-launch idle guard: ViewSheet mounts zero nodes when closed.
	ttIdle := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewSheet(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])
	ttIdle.Frame()
	if len(ttIdle.Texts()) != 0 {
		t.Fatalf("expected zero nodes on cold-launch idle QuickTalk sheet, got %v", ttIdle.Texts())
	}

	// Open Quick-Talk before recording -> badge shows "Ready" (NOT "Listening") and primary CTAs visible on 390x844.
	scr.Open("", api.QuickAskSourceActionButton)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewSheet(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])
	tt.Frame()
	tt.Advance(400 * time.Millisecond)
	if !tt.HasText("Talk to Mac") || !tt.HasText("Ready") || !tt.HasText("Tap to Speak") || !tt.HasText("Send") {
		t.Fatalf("expected Quick-Talk Ready UI on 390x844, texts=%v", tt.Texts())
	}
	if tt.HasText("Listening") {
		t.Fatalf("badge must not show Listening while Recording == false, texts=%v", tt.Texts())
	}
	if speakBtn, ok := tt.AccessByRole(ui.RoleButton, "Tap to Speak"); !ok || speakBtn.Bounds.H < 48 {
		t.Fatalf("expected Tap to Speak button >= 48pt, ok=%v bounds=%+v", ok, speakBtn.Bounds)
	}

	// Start voice capture, push a real sine wave frame, verify badge switches to "Listening", and commit voice.
	if err := scr.StartListening(context.Background()); err != nil {
		t.Fatalf("StartListening: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Listening") {
		t.Fatalf("expected Listening badge once Recording == true, texts=%v", tt.Texts())
	}
	samples := make([]float32, voicecore.FrameSamples)
	for i := range samples {
		samples[i] = float32(0.4 * math.Sin(2*math.Pi*440*float64(i)/float64(voicecore.SampleRate)))
	}
	audioDev.Capture().ch <- voicecore.AudioFrame{
		Samples:    samples,
		SampleRate: voicecore.SampleRate,
		Channels:   1,
	}
	waitForCondition(t, 2*time.Second, func() bool {
		return scr.Snapshot().RecordingDurationMs > 0
	}, "recorded duration > 0")

	resp, err := scr.CommitVoice(context.Background(), "en")
	if err != nil {
		t.Fatalf("CommitVoice: %v", err)
	}
	if resp.Status != api.QuickAskStatusAnswered || resp.ReplyText == "" {
		t.Fatalf("unexpected voice quick-ask response: %+v", resp)
	}

	waitForCondition(t, 2*time.Second, func() bool {
		s := scr.Snapshot()
		return s.Beat == quicktalk.BeatSpeaking && (s.AudioPlayedCount > 0 || s.AudioPlaying)
	}, "reply audio playback")

	// Verify Stop Audio / Open chat controls are visible and clickable on 390x844.
	tt.Frame()
	tt.Advance(300 * time.Millisecond)
	if !tt.HasText(resp.ReplyText) || !tt.HasText("Open chat") {
		t.Fatalf("expected reply text and Open chat CTA visible, texts=%v", tt.Texts())
	}
	if err := tt.Click("Open chat"); err != nil {
		t.Fatalf("expected Open chat button clickable on 390x844: %v", err)
	}
	tt.Frame()
	tt.Advance(300 * time.Millisecond)
	if *openedRoom != "room_general" || scr.IsOpen() {
		t.Fatalf("expected Open chat to route to room_general and dismiss sheet, room=%q open=%v", *openedRoom, scr.IsOpen())
	}

	// Verify async queued beat displays warm friendly status.
	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) {
		st.QuickAskMode = api.QuickAskStatusQueued
		st.QuickAskFriendlyQueued = ""
	})
	scr.Open("", api.QuickAskSourceMobile)
	qResp, err := scr.SubmitText(context.Background(), "Rebuild release artifacts")
	if err != nil {
		t.Fatalf("SubmitText(queued): %v", err)
	}
	if qResp.Status != api.QuickAskStatusQueued || scr.Snapshot().Beat != quicktalk.BeatQueued {
		t.Fatalf("expected BeatQueued, resp=%+v snap=%+v", qResp, scr.Snapshot())
	}
	tt.Frame()
	if !tt.HasText("Still working on your Mac. I will push the reply when ready.") {
		t.Fatalf("expected warm async queued copy, texts=%v", tt.Texts())
	}
}

func TestQuickTalkOfflinePersistedQueueAndAutoFlush(t *testing.T) {
	srv, store, scr, audioDev, _ := setupQuickTalkHarness(t, 5*time.Second)

	// Simulate Mac asleep / host unreachable.
	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) {
		st.FailQuickAskStatus = 503
	})
	scr.Open("", api.QuickAskSourceActionButton)

	// 1. Offline voice commit cannot transcribe when Mac is unreachable, so it must stay
	// honest (BeatListening + mac_asleep_voice) and NOT claim an untranscribed clip was queued.
	if err := scr.StartListening(context.Background()); err != nil {
		t.Fatalf("StartListening(offline): %v", err)
	}
	samples := make([]float32, voicecore.FrameSamples)
	for i := range samples {
		samples[i] = 0.25
	}
	audioDev.Capture().ch <- voicecore.AudioFrame{
		Samples:    samples,
		SampleRate: voicecore.SampleRate,
		Channels:   1,
	}
	waitForCondition(t, 2*time.Second, func() bool {
		return scr.Snapshot().RecordingDurationMs > 0
	}, "offline voice duration > 0")
	srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
		st.FailTranscribeStatus = 503
	})
	if _, err := scr.CommitVoice(context.Background(), "en"); err == nil {
		t.Fatal("expected CommitVoice error when Mac is unreachable")
	}
	if snap := scr.Snapshot(); snap.Beat != quicktalk.BeatListening || snap.ErrorCode != "MAC_ASLEEP_VOICE" {
		t.Fatalf("expected honest MAC_ASLEEP_VOICE fallback on BeatListening, got %+v", snap)
	}
	if pending := store.PendingQuickAskItems(context.Background()); len(pending) != 0 {
		t.Fatalf("expected 0 queued items for untranscribed offline voice, got %+v", pending)
	}
	srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
		st.FailTranscribeStatus = 0
	})

	// 2. Offline text submission genuinely persists to SQLite outbox and shows MacAsleep BeatQueued.
	resp, err := scr.SubmitText(context.Background(), "Check overnight build logs")
	if err != nil {
		t.Fatalf("SubmitText(offline): %v", err)
	}
	if resp.Status != api.QuickAskStatusQueued || !scr.Snapshot().MacAsleep {
		t.Fatalf("expected MacAsleep BeatQueued, resp=%+v snap=%+v", resp, scr.Snapshot())
	}

	pending := store.PendingQuickAskItems(context.Background())
	if len(pending) != 1 || pending[0].Utterance != "Check overnight build logs" {
		t.Fatalf("expected 1 persisted offline quick-ask item, got %+v", pending)
	}

	// Wake Mac back up and flush queued utterances cleanly — verify exactly ONE toast callback (no duplicate).
	toastCount := 0
	store.SetOnQuickAskFlushed(func(count int) {
		if count > 0 {
			toastCount++
		}
	})
	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) {
		st.FailQuickAskStatus = 0
	})
	flushed, err := scr.FlushQueue(context.Background())
	if err != nil {
		t.Fatalf("FlushQueue: %v", err)
	}
	if flushed != 1 || len(store.PendingQuickAskItems(context.Background())) != 0 {
		t.Fatalf("expected 1 flushed item and 0 remaining, flushed=%d remaining=%d", flushed, len(store.PendingQuickAskItems(context.Background())))
	}
	if toastCount != 1 {
		t.Fatalf("expected exactly 1 flushed toast notification, got %d", toastCount)
	}
	reqs := srv.SnapshotQuickAskRequests()
	if len(reqs) != 1 || reqs[0].Utterance != "Check overnight build logs" {
		t.Fatalf("expected flushed request delivered to FakeServer, got %+v", reqs)
	}
}

func TestQuickTalkIdleAutoDismissAndLocaleThemes(t *testing.T) {
	_, store, scr, _, _ := setupQuickTalkHarness(t, 5*time.Second)

	// Verify zh-Hans + Dark theme + foldable viewport render cleanly with no exclamation marks.
	i18n.SetPreference(config.LanguageZhHans)
	scr.Open("", api.QuickAskSourceMobile)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.ViewSheet(c, store.Snapshot())
	}, testutil.FoldableViewports[2])
	tt.Frame()
	for _, txt := range tt.Texts() {
		if strings.ContainsAny(txt, "!\uFF01") {
			t.Fatalf("Quick-Talk copy must not contain exclamation marks, got %q", txt)
		}
	}
	if !tt.HasText(i18n.T("quicktalk.title")) || !tt.HasText(i18n.T("quicktalk.btn.start_listen")) {
		t.Fatalf("expected localized zh-Hans Quick-Talk controls, texts=%v", tt.Texts())
	}

	// Verify short idle timeout auto-dismisses deterministically without racing first frame rasterization.
	shortScr := quicktalk.New(quicktalk.Deps{
		Store:              store,
		Audio:              &qtFakeAudio{},
		Permissions:        qtFakePerm{status: voicecore.PermissionGranted},
		IdleDismissTimeout: 120 * time.Millisecond,
	})
	defer shortScr.Close()
	shortScr.Open("", api.QuickAskSourceMobile)
	waitForCondition(t, 3*time.Second, func() bool {
		return !shortScr.IsOpen()
	}, "Quick-Talk idle auto-dismiss")
}

func TestQuickTalkLiveVoiceAudioFocusExclusivity(t *testing.T) {
	srv, store, _, _, _ := setupQuickTalkHarness(t, 5*time.Second)
	audioDev := &qtFakeAudio{}
	voiceActive := true
	scr := quicktalk.New(quicktalk.Deps{
		Store:              store,
		Audio:              audioDev,
		Permissions:        qtFakePerm{status: voicecore.PermissionGranted},
		IsVoiceCallActive:  func() bool { return voiceActive },
		IdleDismissTimeout: 5 * time.Second,
		ChunkInterval:      5 * time.Millisecond,
	})
	defer scr.Close()

	scr.Open("", api.QuickAskSourceActionButton)

	// 1. Live Voice active -> StartListening MUST refuse concurrent mic capture.
	if err := scr.StartListening(context.Background()); err != quicktalk.ErrVoiceCallActive {
		t.Fatalf("expected ErrVoiceCallActive while Live Voice call is active, got %v", err)
	}
	if audioDev.Capture() != nil {
		t.Fatal("Quick-Talk MUST NOT open microphone capture while Live Voice call is active")
	}

	// 2. SubmitText while Live Voice active -> sends IncludeAudio: false and never opens playback.
	resp, err := scr.SubmitText(context.Background(), "Silent status check")
	if err != nil {
		t.Fatalf("SubmitText during active Live Voice: %v", err)
	}
	if resp.ReplyText == "" {
		t.Fatal("expected silent text reply during active Live Voice")
	}
	reqs := srv.SnapshotQuickAskRequests()
	if len(reqs) != 1 || reqs[0].IncludeAudio {
		t.Fatalf("expected IncludeAudio=false during active Live Voice, got %+v", reqs)
	}
	if audioDev.Playback() != nil || scr.Snapshot().AudioPlaying {
		t.Fatal("Quick-Talk MUST NOT open audio playback while Live Voice call is active")
	}

	// 3. UI shows calm Live Voice notice banner and disables Tap to Speak while text remains usable.
	scr.ResetForSpeakingAgain()
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewSheet(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])
	tt.Frame()
	tt.Advance(400 * time.Millisecond)
	if !tt.HasText(i18n.T("quicktalk.err.voice_call_active")) {
		t.Fatalf("expected Live Voice audio-focus notice banner, texts=%v", tt.Texts())
	}
}

func assertQuickTalkViewportClean(t *testing.T, tag string, vp testutil.MobileViewport, tt *ui.Tester, requiredButtons ...string) {
	t.Helper()
	var buttons []ui.AccessInfo
	for _, a := range tt.AccessAll() {
		if a.Offscreen || a.Bounds.W <= 0 || a.Bounds.H <= 0 {
			continue
		}
		if a.Bounds.X < -0.5 || a.Bounds.X+a.Bounds.W > float32(vp.Width)+0.5 {
			t.Fatalf("%s: element role=%v name=%q overflows %dpx viewport: %+v", tag, a.Role, a.Name, vp.Width, a.Bounds)
		}
		if a.Role == ui.RoleButton {
			buttons = append(buttons, a)
		}
	}
	for _, wantBtn := range requiredButtons {
		info, ok := tt.AccessByRole(ui.RoleButton, wantBtn)
		if !ok || info.Bounds.W <= 0 || info.Bounds.H <= 0 {
			t.Fatalf("%s: missing visible button %q, texts=%v", tag, wantBtn, tt.Texts())
		}
		if info.Bounds.H < theme.TouchTarget-0.5 || info.Bounds.W < theme.TouchTarget-0.5 {
			t.Fatalf("%s: button %q touch target %.1fx%.1f < %.1fpt", tag, wantBtn, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
		}
	}
	for i := 0; i < len(buttons); i++ {
		for j := i + 1; j < len(buttons); j++ {
			a, b := buttons[i].Bounds, buttons[j].Bounds
			if a.X < b.X+b.W-1 && a.X+a.W-1 > b.X && a.Y < b.Y+b.H-1 && a.Y+a.H-1 > b.Y {
				t.Fatalf("%s: overlapping buttons %q (%+v) and %q (%+v)", tag, buttons[i].Name, a, buttons[j].Name, b)
			}
		}
	}
	for _, txt := range tt.Texts() {
		if strings.ContainsAny(txt, "!\uFF01") {
			t.Fatalf("%s: Quick-Talk copy must not contain exclamation marks: %q", tag, txt)
		}
		if r, ok := tt.Find(txt); ok && r.W > 0 {
			if r.X < -0.5 || r.X+r.W > float32(vp.Width)+0.5 {
				t.Fatalf("%s: text %q horizontally overflows %dpx viewport: %+v", tag, txt, vp.Width, r)
			}
		}
	}
}

func TestQuickTalkMultiViewportThemeLocaleAndStatesMatrix(t *testing.T) {
	viewports := []testutil.MobileViewport{
		{Name: "320x640", Width: 320, Height: 640, Top: 44, Bottom: 24},
		{Name: "360x640", Width: 360, Height: 640, Top: 44, Bottom: 24},
		{Name: "390x844", Width: 390, Height: 844, Top: 59, Bottom: 34},
		{Name: "768x1024", Width: 768, Height: 1024, Top: 24, Bottom: 20},
	}
	locales := []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}

	_, store, scr, _, _ := setupQuickTalkHarness(t, 10*time.Second)
	var curDark bool
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		if curDark {
			c.SetTheme(theme.TownDark())
		} else {
			c.SetTheme(theme.TownLight())
		}
		snap := store.Snapshot()
		snap.PendingQuickAsks = 2
		scr.ViewSheet(c, snap)
	}, viewports[0])

	for _, loc := range locales {
		for _, dark := range []bool{false, true} {
			for _, vp := range viewports {
				mode := "light"
				if dark {
					mode = "dark"
				}
				name := fmt.Sprintf("%s_%s_%s", loc, mode, vp.Name)
				t.Run(name, func(t *testing.T) {
					i18n.SetPreference(loc)
					curDark = dark
					testutil.ResizeViewport(tt, vp)

					scr.Open("Check deployment status for mobile v0.3.3", api.QuickAskSourceActionButton)
					testutil.SettleAnimations(tt)

					// 1. Ready + prefill + pending queue flush strip.
					if !tt.HasText(i18n.T("quicktalk.prefill_confirm_hint")) {
						t.Fatalf("%s: expected prefill confirmation banner in Ready state, texts=%v", name, tt.Texts())
					}
					assertQuickTalkViewportClean(t, name+"/ready", vp, tt,
						i18n.T("common.close"),
						i18n.T("quicktalk.btn.flush_queue"),
						i18n.T("quicktalk.btn.start_listen"),
						i18n.T("quicktalk.btn.send_text"),
					)

					// 2. Recording state: prefill banner must hide while text composer is hidden.
					if err := scr.StartListening(context.Background()); err != nil {
						t.Fatalf("%s: StartListening: %v", name, err)
					}
					tt.Frame()
					if tt.HasText(i18n.T("quicktalk.prefill_confirm_hint")) {
						t.Fatalf("%s: prefill confirm banner must stay hidden during voice recording", name)
					}
					assertQuickTalkViewportClean(t, name+"/recording", vp, tt,
						i18n.T("quicktalk.btn.stop_send"),
						i18n.T("common.cancel"),
					)
					scr.CancelListening()

					// 3. Speaking state with reply + Open chat.
					if _, err := scr.SubmitText(context.Background(), "Summarize build health"); err != nil {
						t.Fatalf("%s: SubmitText: %v", name, err)
					}
					tt.Frame()
					assertQuickTalkViewportClean(t, name+"/speaking", vp, tt,
						i18n.T("quicktalk.btn.open_chat"),
					)
				})
			}
		}
	}
}

func TestQuickTalkAntiDoubleTriggerAndCancelMidTranscribe(t *testing.T) {
	srv, store, scr, audioDev, _ := setupQuickTalkHarness(t, 10*time.Second)
	scr.Open("", api.QuickAskSourceActionButton)

	// 1. Duplicate StartListening while already recording returns ErrBusy without tearing down capture.
	if err := scr.StartListening(context.Background()); err != nil {
		t.Fatalf("StartListening: %v", err)
	}
	firstCap := audioDev.Capture()
	if err := scr.StartListening(context.Background()); !errors.Is(err, quicktalk.ErrBusy) {
		t.Fatalf("expected ErrBusy on duplicate StartListening, got %v", err)
	}
	if audioDev.Capture() != firstCap {
		t.Fatal("duplicate StartListening must not replace active capture handle")
	}

	samples := make([]float32, voicecore.FrameSamples)
	for i := range samples {
		samples[i] = 0.35
	}
	firstCap.ch <- voicecore.AudioFrame{Samples: samples, SampleRate: voicecore.SampleRate, Channels: 1}
	waitForCondition(t, 2*time.Second, func() bool {
		return scr.Snapshot().RecordingDurationMs > 0
	}, "recorded duration > 0")

	// 2. Duplicate CommitVoice during in-flight transcription returns ErrBusy and never clobbers BeatConnectingMac,
	// AND canceling mid-transcribe prevents any phantom POST /quick-ask submission!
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

	var commitWG sync.WaitGroup
	commitWG.Add(1)
	go func() {
		defer commitWG.Done()
		_, _ = scr.CommitVoice(context.Background(), "en")
	}()
	<-transStarted

	if _, err := scr.CommitVoice(context.Background(), "en"); !errors.Is(err, quicktalk.ErrBusy) {
		close(transRelease)
		commitWG.Wait()
		t.Fatalf("expected ErrBusy on duplicate CommitVoice, got %v", err)
	}
	if snap := scr.Snapshot(); snap.Beat != quicktalk.BeatConnectingMac || snap.ErrorCode != "" {
		close(transRelease)
		commitWG.Wait()
		t.Fatalf("duplicate CommitVoice corrupted BeatConnectingMac: %+v", snap)
	}

	// Cancel mid-transcription -> cancels HTTP transcribe and submits ZERO quick-ask requests.
	scr.ResetForSpeakingAgain()
	close(transRelease)
	commitWG.Wait()
	srv.SetBeforeServe(nil)

	if reqs := srv.SnapshotQuickAskRequests(); len(reqs) != 0 {
		t.Fatalf("canceled CommitVoice must submit 0 quick-ask requests, got %+v", reqs)
	}
	if snap := scr.Snapshot(); snap.Beat != quicktalk.BeatListening || snap.ErrorCode != "" {
		t.Fatalf("expected clean BeatListening after cancel mid-transcribe, got %+v", snap)
	}

	// 3. Duplicate SubmitText while request is in flight returns ErrBusy and sends only 1 request.
	askStarted := make(chan struct{}, 1)
	askRelease := make(chan struct{})
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/quick-ask") {
			select {
			case askStarted <- struct{}{}:
			default:
			}
			select {
			case <-askRelease:
			case <-r.Context().Done():
			}
		}
		return false
	})
	var subWG sync.WaitGroup
	subWG.Add(1)
	go func() {
		defer subWG.Done()
		_, _ = scr.SubmitText(context.Background(), "Single delivery check")
	}()
	<-askStarted
	if _, err := scr.SubmitText(context.Background(), "Single delivery check"); !errors.Is(err, quicktalk.ErrBusy) {
		close(askRelease)
		subWG.Wait()
		t.Fatalf("expected ErrBusy on duplicate SubmitText, got %v", err)
	}
	close(askRelease)
	subWG.Wait()
	srv.SetBeforeServe(nil)

	if reqs := srv.SnapshotQuickAskRequests(); len(reqs) != 1 {
		t.Fatalf("expected exactly 1 quick-ask request, got %d (%+v)", len(reqs), reqs)
	}
	_ = store
}

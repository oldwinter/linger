package briefing_test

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
	"github.com/oldwinter/linger/mobile/internal/screens/briefing"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	voicecore "github.com/oldwinter/linger/mobile/internal/voice"
)

type screenFakeCapture struct {
	ch   chan voicecore.AudioFrame
	done chan struct{}
	once sync.Once
}

func newScreenFakeCapture() *screenFakeCapture {
	return &screenFakeCapture{ch: make(chan voicecore.AudioFrame, 32), done: make(chan struct{})}
}

func (c *screenFakeCapture) ReadFrame(ctx context.Context) (voicecore.AudioFrame, error) {
	select {
	case <-ctx.Done():
		return voicecore.AudioFrame{}, ctx.Err()
	case <-c.done:
		return voicecore.AudioFrame{}, context.Canceled
	case f := <-c.ch:
		return f, nil
	}
}

func (c *screenFakeCapture) Close() error {
	c.once.Do(func() { close(c.done) })
	return nil
}

type screenFakePlayback struct{}

func (screenFakePlayback) WriteSamples(_ []float32, _, _ int) error { return nil }
func (screenFakePlayback) SetMuted(_ bool)                          {}
func (screenFakePlayback) Close() error                             { return nil }

type screenFakeAudio struct {
	mu          sync.Mutex
	cap         *screenFakeCapture
	playbackErr error
}

func (a *screenFakeAudio) OpenCapture(_ context.Context, _, _, _ int) (voicecore.AudioCapture, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.cap = newScreenFakeCapture()
	return a.cap, nil
}

func (a *screenFakeAudio) OpenPlayback(_ context.Context, _, _ int) (voicecore.AudioPlayback, error) {
	a.mu.Lock()
	err := a.playbackErr
	a.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return screenFakePlayback{}, nil
}

func (a *screenFakeAudio) SetPlaybackErr(err error) {
	a.mu.Lock()
	a.playbackErr = err
	a.mu.Unlock()
}

func (a *screenFakeAudio) Capture() *screenFakeCapture {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cap
}

type screenFakePerm struct{}

func (screenFakePerm) Check(_ context.Context) (voicecore.PermissionStatus, error) {
	return voicecore.PermissionGranted, nil
}

func (screenFakePerm) Request(_ context.Context) (voicecore.PermissionStatus, error) {
	return voicecore.PermissionGranted, nil
}

func (screenFakePerm) OpenSettings() error { return nil }

func setupBriefingHarness(t *testing.T) (*testutil.FakeServer, *state.AppStore, *briefing.Screen, *screenFakeAudio, *string) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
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

	audio := &screenFakeAudio{}
	player := voicecore.NewBriefingPlayer(voicecore.BriefingPlayerDeps{
		Client:        func() *api.Client { return store.Client() },
		TenantID:      func() string { return store.Snapshot().TenantID },
		Audio:         audio,
		Permissions:   screenFakePerm{},
		OnChange:      store.Notify,
		ChunkInterval: 8 * time.Millisecond,
	})
	openedRoom := ""
	scr := briefing.New(briefing.Deps{
		Store:  store,
		Player: player,
		OnOpenRoom: func(roomID string) {
			openedRoom = roomID
		},
	})
	t.Cleanup(scr.Close)
	return srv, store, scr, audio, &openedRoom
}

func waitBriefing(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for briefing screen state")
}

func TestBriefingScreenEndToEndFlowAndThumbTargets(t *testing.T) {
	_, _, scr, audio, openedRoom := setupBriefingHarness(t)

	scr.Open()
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().Context != nil
	})

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.ViewBody(c)
		})
	}, testutil.StandardMobileViewports[1]) // 390x844
	tt.Frame()

	// 1. Empty state displays real aggregated context counts + Generate buttons.
	for _, want := range []string{
		"Today's Briefing Inputs",
		"Away Recap · 1",
		"Calendar · 1",
		"Follow-Ups · 1",
		"Notes · 1",
		"Highlights · 1",
		"Generate Duo Briefing",
		"Generate Solo Briefing",
	} {
		if !tt.HasText(want) {
			t.Fatalf("expected empty context text %q, texts=%v", want, tt.Texts())
		}
	}

	// Assert primary bottom thumb-zone Voice Barge-In button height >= 48pt.
	voiceBtn, ok := tt.AccessByRole(ui.RoleButton, "Voice Barge-In")
	if !ok {
		t.Fatalf("missing Voice Barge-In button, texts=%v", tt.Texts())
	}
	if voiceBtn.Bounds.H < 48 {
		t.Fatalf("Voice Barge-In button height = %.1fpt, want >= 48pt", voiceBtn.Bounds.H)
	}

	// 2. Tap Generate Duo Briefing -> active player renders cleanly WITHOUT redundant audio_enable_hint banner.
	if err := tt.Click("Generate Duo Briefing"); err != nil {
		t.Fatalf("click Generate Duo Briefing: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().Manifest != nil
	})
	tt.Frame()

	for _, want := range []string{
		"Opening & While You Were Away",
		"Today's Schedule & Follow-Ups",
		"Duo",
		"1.0x",
		"-15s",
		"+15s",
	} {
		if !tt.HasText(want) {
			t.Fatalf("expected active player text %q, texts=%v", want, tt.Texts())
		}
	}
	if tt.HasText("Tap to enable companion audio") {
		t.Fatalf("audio_enable_hint must stay hidden when audio output is healthy, texts=%v", tt.Texts())
	}

	// Verify transport and seek buttons meet >= 44pt touch targets and stay within 390px width.
	for _, lbl := range []string{"Previous chapter", "Play", "Next chapter", "-15s", "+15s"} {
		info, found := tt.AccessByRole(ui.RoleButton, lbl)
		if !found {
			t.Fatalf("missing transport button %q", lbl)
		}
		if info.Bounds.W < theme.TouchTarget || info.Bounds.H < theme.TouchTarget {
			t.Fatalf("transport button %q bounds %.1fx%.1f below %.1fpt", lbl, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
		}
		if info.Bounds.X < 0 || info.Bounds.X+info.Bounds.W > 390.5 {
			t.Fatalf("transport button %q clipped outside 390px: %+v", lbl, info.Bounds)
		}
	}

	// Tap +15s seek -> advances timeline cleanly via SeekMs.
	if err := tt.Click("+15s"); err != nil {
		t.Fatalf("click +15s: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().PositionMs == 15000
	})
	tt.Frame()

	// Tap speed button -> cycles 1.0x -> 1.25x.
	if err := tt.Click("1.0x"); err != nil {
		t.Fatalf("click speed pill: %v", err)
	}
	tt.Frame()
	if !tt.HasText("1.25x") {
		t.Fatalf("expected speed cycled to 1.25x, texts=%v", tt.Texts())
	}

	// Tap chapter 2 row -> selects chapter 1.
	if err := tt.Click("Today's Schedule & Follow-Ups"); err != nil {
		t.Fatalf("click chapter 2: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().ChapterIndex == 1
	})
	tt.Frame()

	// 3. Voice Barge-In UI flow: start -> capture audio -> Tap to Send -> inline receipt at top -> Open chat.
	if err := tt.Click("Voice Barge-In"); err != nil {
		t.Fatalf("click Voice Barge-In: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().Status == voicecore.BriefingStatusRecordingBargeIn
	})
	capRef := audio.Capture()
	tone := make([]float32, voicecore.FrameSamples)
	for i := range tone {
		tone[i] = 0.3 * float32(math.Sin(2*math.Pi*440*float64(i)/float64(voicecore.SampleRate)))
	}
	capRef.ch <- voicecore.AudioFrame{Samples: tone, SampleRate: voicecore.SampleRate, Channels: 1}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().RecordingDurationMs > 0
	})
	tt.Frame()
	if !tt.HasText("Tap to Send") || !tt.HasText("Cancel") {
		t.Fatalf("expected recording controls Tap to Send & Cancel, texts=%v", tt.Texts())
	}

	if err := tt.Click("Tap to Send"); err != nil {
		t.Fatalf("click Tap to Send: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().Receipt != nil
	})
	tt.Frame()

	for _, want := range []string{
		"Noted. Handed off to Another Me in Product Launch.",
		"Resume (-2s)",
		"Sent to Another Me · Open chat",
	} {
		if !tt.HasText(want) {
			t.Fatalf("expected barge-in receipt text %q, texts=%v", want, tt.Texts())
		}
	}

	// Verify receipt Open chat button has visible on-screen area without scrolling.
	openBtn, found := tt.AccessByRole(ui.RoleButton, "Sent to Another Me · Open chat")
	if !found || openBtn.Bounds.W <= 0 || openBtn.Bounds.H < theme.TouchTarget || openBtn.Bounds.Y+openBtn.Bounds.H > 740 {
		t.Fatalf("expected Open chat receipt button cleanly visible near top of viewport, bounds=%+v found=%v", openBtn.Bounds, found)
	}

	// Tap "Sent to Another Me · Open chat" -> jumps to receipt.RoomID.
	if err := tt.Click("Sent to Another Me · Open chat"); err != nil {
		t.Fatalf("click Open chat receipt button: %v", err)
	}
	tt.Frame()
	if *openedRoom != "room_general" {
		t.Fatalf("openedRoom = %q, want room_general", *openedRoom)
	}
}

func TestBriefingScreenEmptyStateBargeInShowsReceiptWithoutResume(t *testing.T) {
	_, _, scr, _, openedRoom := setupBriefingHarness(t)

	// Submit Barge-In directly from empty state (Manifest == nil).
	if _, err := scr.Player().SubmitBargeIn(context.Background(), "Draft a quick release note"); err != nil {
		t.Fatalf("SubmitBargeIn(empty state): %v", err)
	}

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.ViewBody(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if !tt.HasText("Noted. Handed off to Another Me in Product Launch.") {
		t.Fatalf("expected receipt acknowledgement in empty state, texts=%v", tt.Texts())
	}
	if !tt.HasText("Sent to Another Me · Open chat") {
		t.Fatalf("expected Open chat receipt button in empty state, texts=%v", tt.Texts())
	}
	if tt.HasText("Resume (-2s)") {
		t.Fatalf("empty-state barge-in receipt must not show Resume (-2s), texts=%v", tt.Texts())
	}

	if err := tt.Click("Sent to Another Me · Open chat"); err != nil {
		t.Fatalf("click Open chat in empty state: %v", err)
	}
	tt.Frame()
	if *openedRoom != "room_general" {
		t.Fatalf("openedRoom = %q, want room_general", *openedRoom)
	}
}

func TestBriefingScreenRegenerateProgressLongScriptOnlyAndAudioUnlockHint(t *testing.T) {
	srv, _, scr, audio, _ := setupBriefingHarness(t)

	// 1. Long script_only chapter text must NOT be truncated at 6 lines.
	sess := srv.SeedBriefingSession(api.BriefingStyleSolo, true)
	longTail := "FINAL_UNTRUNCATED_PARAGRAPH_SENTENCE_CHECK"
	sess.Manifest.Chapters[0].Text = strings.Repeat("Line of detailed morning commute briefing notes covering architecture, releases, and follow-ups. ", 10) + longTail
	scr.Player().SetSession(&sess)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.ViewBody(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	foundLong := false
	for _, txt := range tt.Texts() {
		if strings.Contains(txt, longTail) {
			foundLong = true
			break
		}
	}
	if !foundLong {
		t.Fatalf("expected full script_only chapter text including %q without truncation, texts=%v", longTail, tt.Texts())
	}

	// 2. Regenerating while an existing manifest is displayed shows explicit generating progress feedback.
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
	defer srv.SetBeforeServe(nil)

	var genWG sync.WaitGroup
	genWG.Add(1)
	go func() {
		defer genWG.Done()
		_, _ = scr.Player().Generate(context.Background(), api.BriefingStyleDuo)
	}()
	<-genStarted
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().Generating
	})
	tt.Frame()
	if !tt.HasText(i18n.T("briefing.btn.generating")) {
		close(genRelease)
		genWG.Wait()
		t.Fatalf("expected generating progress copy while regenerating existing briefing, texts=%v", tt.Texts())
	}
	close(genRelease)
	genWG.Wait()

	// 3. audio_enable_hint only appears when audio playback actually fails to open/unlock.
	audioSess := srv.SeedBriefingSession(api.BriefingStyleDuo, false)
	scr.Player().SetSession(&audioSess)
	tt.Frame()
	if tt.HasText(i18n.T("briefing.audio_enable_hint")) {
		t.Fatal("audio_enable_hint must not render before an audio unlock error")
	}
	audio.SetPlaybackErr(errors.New("audio session locked"))
	if err := scr.Player().Play(context.Background()); err != nil {
		t.Fatalf("Play: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().AudioUnlockNeeded
	})
	tt.Frame()
	if !tt.HasText(i18n.T("briefing.audio_enable_hint")) {
		t.Fatalf("expected audio_enable_hint banner when OpenPlayback fails, texts=%v", tt.Texts())
	}
}

func TestBriefingScreenTextBargeInAutoPauseAndPreservesDraftOnFailure(t *testing.T) {
	srv, _, scr, _, _ := setupBriefingHarness(t)

	sess := srv.SeedBriefingSession(api.BriefingStyleDuo, true)
	sess.Manifest.Chapters[0].DurationMs = 60000
	scr.Player().SetSession(&sess)
	if err := scr.Player().Play(context.Background()); err != nil {
		t.Fatalf("Play: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().Status == voicecore.BriefingStatusPlaying
	})

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.ViewBody(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Tapping Type auto-pauses active playback.
	if err := tt.Click(i18n.T("briefing.barge_in.type_toggle")); err != nil {
		t.Fatalf("click Type toggle: %v", err)
	}
	tt.Frame()
	if st := scr.Player().Snapshot().Status; st != voicecore.BriefingStatusPaused {
		t.Fatalf("expected playback auto-paused on opening Type, got %q", st)
	}

	// 2. Enter text and fail barge-in with 503 -> text draft MUST remain intact!
	srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
		st.FailBargeInStatus = http.StatusServiceUnavailable
	})
	draftText := "Remind Maya about release notes"
	if err := tt.Click(i18n.T("briefing.barge_in.type_a11y")); err != nil {
		t.Fatalf("focus text barge-in input: %v", err)
	}
	tt.Type(draftText)
	tt.Frame()

	if err := tt.Click(i18n.T("briefing.barge_in.send_text")); err != nil {
		t.Fatalf("click Send (expecting 503): %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().HostOffline
	})
	tt.Frame()

	if !tt.HasText("Your Mac is asleep right now. Try again once it wakes.") {
		t.Fatalf("expected honest Mac-asleep fallback copy, texts=%v", tt.Texts())
	}
	field, ok := tt.AccessByRole(ui.RoleTextField, i18n.T("briefing.barge_in.type_a11y"))
	if !ok || field.Value != draftText {
		t.Fatalf("expected failed text barge-in to preserve draft %q in TextInput, ok=%v value=%q", draftText, ok, field.Value)
	}

	// 3. Recover host and retry Send -> succeeds with preserved draft, shows receipt, and clears draft!
	srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
		st.FailBargeInStatus = 0
	})
	if err := tt.Click(i18n.T("briefing.barge_in.send_text")); err != nil {
		t.Fatalf("retry click Send: %v", err)
	}
	waitBriefing(t, func() bool {
		return scr.Player().Snapshot().Receipt != nil
	})
	tt.Frame()
	if !tt.HasText("Noted. Handed off to Another Me in Product Launch.") {
		t.Fatalf("expected barge-in receipt after retry, texts=%v", tt.Texts())
	}
	if reqs := srv.SnapshotBriefingBargeInRequests(); len(reqs) < 2 || reqs[len(reqs)-1].Utterance != draftText {
		t.Fatalf("expected retry barge-in request to carry preserved draft %q, got %+v", draftText, reqs)
	}
	if tt.HasText(i18n.T("briefing.barge_in.send_text")) {
		t.Fatalf("expected text input dock collapsed after successful barge-in, texts=%v", tt.Texts())
	}
}

func TestBriefingScreenLightDarkLocalesFoldableAndOfflineFallback(t *testing.T) {
	viewports := []testutil.MobileViewport{
		testutil.StandardMobileViewports[1], // 390x844
		testutil.FoldableViewports[1],       // 720x840
		testutil.FoldableViewports[4],       // 669x951
	}
	locales := []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}
	darkModes := []bool{false, true}

	for _, loc := range locales {
		for _, dark := range darkModes {
			for _, vp := range viewports {
				name := string(loc) + "_" + vp.Name
				if dark {
					name += "_dark"
				} else {
					name += "_light"
				}
				t.Run(name, func(t *testing.T) {
					srv, _, scr, _, _ := setupBriefingHarness(t)
					i18n.SetPreference(loc)

					sess := srv.SeedBriefingSession(api.BriefingStyleDuo, false)
					scr.Player().SetSession(&sess)
					if _, err := scr.Player().SubmitBargeIn(context.Background(), "Follow up on release checklist"); err != nil {
						t.Fatalf("SubmitBargeIn: %v", err)
					}

					tt := testutil.NewPhoneTester(func(c *ui.Context) {
						if dark {
							c.SetTheme(theme.TownDark())
						} else {
							c.SetTheme(theme.TownLight())
						}
						ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
							scr.ViewBody(c)
						})
					}, vp)
					tt.Frame()

					if !tt.HasText(i18n.T("briefing.receipt.resume_rewind")) {
						t.Fatalf("%s: missing resume rewind label %q, texts=%v", name, i18n.T("briefing.receipt.resume_rewind"), tt.Texts())
					}
					if !tt.HasText(i18n.T("briefing.receipt.open_chat")) {
						t.Fatalf("%s: missing open chat receipt label %q, texts=%v", name, i18n.T("briefing.receipt.open_chat"), tt.Texts())
					}
					voiceBtn, ok := tt.AccessByRole(ui.RoleButton, i18n.T("briefing.barge_in.voice_btn"))
					if !ok {
						t.Fatalf("%s: missing Voice Barge-In button", name)
					}
					if voiceBtn.Bounds.H < 48 {
						t.Fatalf("%s: Voice Barge-In height = %.1fpt, want >= 48pt", name, voiceBtn.Bounds.H)
					}
					if voiceBtn.Bounds.X < -0.5 || voiceBtn.Bounds.X+voiceBtn.Bounds.W > float32(vp.Width)+0.5 {
						t.Fatalf("%s: Voice Barge-In overflows %dpx viewport: %+v", name, vp.Width, voiceBtn.Bounds)
					}
				})
			}
		}
	}

	// Verify warm honest Mac-asleep copy renders cleanly in both EN and zh-Hans on 503.
	for _, loc := range locales {
		srv, _, scr, _, _ := setupBriefingHarness(t)
		i18n.SetPreference(loc)
		srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
			st.FailBargeInStatus = http.StatusServiceUnavailable
		})
		_, _ = scr.Player().SubmitBargeIn(context.Background(), "Check builds")
		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				scr.ViewBody(c)
			})
		}, testutil.StandardMobileViewports[1])
		tt.Frame()
		want := i18n.T("briefing.err.mac_asleep")
		if !tt.HasText(want) {
			t.Fatalf("locale %s: expected Mac-asleep fallback %q, texts=%v", loc, want, tt.Texts())
		}
		if strings.Contains(want, "Queued") || strings.Contains(want, "!") {
			t.Fatalf("locale %s: offline copy must be honest and exclamation-free, got %q", loc, want)
		}
	}
}

func assertBriefingViewportClean(t *testing.T, tag string, vp testutil.MobileViewport, tt *ui.Tester, requiredButtons ...string) {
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
		if r, ok := tt.Find(txt); ok && r.W > 0 {
			if r.X < -0.5 || r.X+r.W > float32(vp.Width)+0.5 {
				t.Fatalf("%s: text %q horizontally overflows %dpx viewport: %+v", tag, txt, vp.Width, r)
			}
		}
	}
}

func TestBriefingScreenCompactAndTabletMultiViewportMatrixAndAudioUnlockDedup(t *testing.T) {
	viewports := []testutil.MobileViewport{
		{Name: "320x640", Width: 320, Height: 640, Top: 44, Bottom: 24},
		{Name: "360x640", Width: 360, Height: 640, Top: 44, Bottom: 24},
		{Name: "390x844", Width: 390, Height: 844, Top: 59, Bottom: 34},
		{Name: "768x1024", Width: 768, Height: 1024, Top: 24, Bottom: 20},
	}
	locales := []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}

	for _, loc := range locales {
		for _, dark := range []bool{false, true} {
			for _, vp := range viewports {
				mode := "light"
				if dark {
					mode = "dark"
				}
				name := fmt.Sprintf("%s_%s_%s", loc, mode, vp.Name)
				t.Run(name, func(t *testing.T) {
					srv, _, scr, audio, _ := setupBriefingHarness(t)
					i18n.SetPreference(loc)

					sess := srv.SeedBriefingSession(api.BriefingStyleDuo, false)
					sess.Manifest.Title = "Morning Engineering & Production Release Commute Briefing — Q4 Sprint 18"
					sess.Manifest.Chapters[0].Title = "Opening & Critical Production Incident Postmortem Follow-Ups Across Regions"
					sess.Manifest.Chapters[1].Title = "Secondary Chapter Covering Architecture Migrations & Release Sign-Offs"
					scr.Player().SetSession(&sess)
					scr.Player().CycleRate(context.Background())

					tt := testutil.NewPhoneTester(func(c *ui.Context) {
						if dark {
							c.SetTheme(theme.TownDark())
						} else {
							c.SetTheme(theme.TownLight())
						}
						ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
							scr.ViewBody(c)
						})
					}, vp)
					testutil.SettleAnimations(tt)

					// 1. Active player with long titles + transport + thumb dock fits cleanly.
					assertBriefingViewportClean(t, name+"/player", vp, tt,
						i18n.T("briefing.btn.refresh"),
						i18n.T("briefing.btn.minimize"),
						i18n.T("briefing.btn.play"),
						i18n.T("briefing.barge_in.voice_btn"),
						i18n.T("briefing.barge_in.type_toggle"),
					)

					// 2. Recording barge-in state: waveform + Tap to Send + Cancel fit cleanly,
					// and TogglePlayPause must not clobber active recording.
					if err := scr.Player().StartVoiceBargeIn(context.Background()); err != nil {
						t.Fatalf("%s: StartVoiceBargeIn: %v", name, err)
					}
					scr.TogglePlayPause()
					if st := scr.Player().Snapshot().Status; st != voicecore.BriefingStatusRecordingBargeIn {
						t.Fatalf("%s: TogglePlayPause must not interrupt recording, got %q", name, st)
					}
					tt.Frame()
					assertBriefingViewportClean(t, name+"/recording", vp, tt,
						i18n.T("briefing.barge_in.recording_send"),
						i18n.T("briefing.barge_in.cancel"),
					)
					scr.Player().CancelVoiceBargeIn()

					// 3. Audio unlock failure surfaces calm audio_enable_hint WITHOUT duplicate raw red ErrorInline banner.
					audio.SetPlaybackErr(errors.New("audio session locked"))
					_ = scr.Player().Play(context.Background())
					waitBriefing(t, func() bool {
						return scr.Player().Snapshot().AudioUnlockNeeded
					})
					tt.Frame()
					if !tt.HasText(i18n.T("briefing.audio_enable_hint")) {
						t.Fatalf("%s: expected audio_enable_hint banner", name)
					}
					if tt.HasText(i18n.T("briefing.err.audio_playback")) {
						t.Fatalf("%s: expected no duplicate red audio_playback error alongside audio_enable_hint", name)
					}
				})
			}
		}
	}
}

package briefing_test

import (
	"context"
	"math"
	"net/http"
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
	mu  sync.Mutex
	cap *screenFakeCapture
}

func (a *screenFakeAudio) OpenCapture(_ context.Context, _, _, _ int) (voicecore.AudioCapture, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.cap = newScreenFakeCapture()
	return a.cap, nil
}

func (a *screenFakeAudio) OpenPlayback(_ context.Context, _, _ int) (voicecore.AudioPlayback, error) {
	return screenFakePlayback{}, nil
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

	// 2. Tap Generate Duo Briefing -> active player renders with audio hint, chapters, and transport.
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
		"Tap to enable companion audio",
		"Duo",
		"1.0x",
	} {
		if !tt.HasText(want) {
			t.Fatalf("expected active player text %q, texts=%v", want, tt.Texts())
		}
	}

	// Verify transport buttons meet >= 44pt touch targets and stay within 390px width.
	for _, lbl := range []string{"Previous chapter", "Play", "Next chapter"} {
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

	// 3. Voice Barge-In UI flow: start -> capture audio -> Tap to Send -> inline receipt -> Open chat.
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

	// Tap "Sent to Another Me · Open chat" -> jumps to receipt.RoomID.
	if err := tt.Click("Sent to Another Me · Open chat"); err != nil {
		t.Fatalf("click Open chat receipt button: %v", err)
	}
	tt.Frame()
	if *openedRoom != "room_general" {
		t.Fatalf("openedRoom = %q, want room_general", *openedRoom)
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

	// Verify warm Mac-asleep copy renders cleanly in both EN and zh-Hans on 503.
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
	}
}

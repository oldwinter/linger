package rooms

import (
	"context"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func waitRoomsCond(t *testing.T, timeout time.Duration, desc string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func saveRoomsPreviewPNG(t *testing.T, dir, name string, tt *ui.Tester) {
	t.Helper()
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	img := tt.Image()
	if img == nil {
		t.Fatalf("nil image for %s", name)
	}
	f, err := os.Create(filepath.Join(dir, name))
	if err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	defer func() { _ = f.Close() }()
	if err := png.Encode(f, img); err != nil {
		t.Fatalf("encode %s: %v", name, err)
	}
}

func TestParseJurySlashTopic(t *testing.T) {
	if topic, ok := parseJurySlashTopic("/jury"); !ok || topic != "" {
		t.Fatalf("bare /jury: got (%q, %v)", topic, ok)
	}
	if topic, ok := parseJurySlashTopic("  /JURY   Migrate search index?  "); !ok || topic != "Migrate search index?" {
		t.Fatalf("inline /jury: got (%q, %v)", topic, ok)
	}
	if _, ok := parseJurySlashTopic("/jury-other"); ok {
		t.Fatalf("expected non-matching command rejected")
	}
	if _, ok := parseJurySlashTopic("hello /jury"); ok {
		t.Fatalf("expected mid-sentence /jury rejected")
	}
}

func TestDraftGuardDualViewAndJuryWorkflowAndPreviews(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)
	previewDir := os.Getenv("WAVE1_07_PREVIEW_DIR")

	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer fs.Close()
	fs.SeedPrivacyJuryFixtures()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)
	if err := store.ConfigurePreviewHost(context.Background(), fs.URL, fs.ValidToken, fs.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	ctl := NewController(store, NavigationHooks{})
	t.Cleanup(ctl.Close)

	phoneVP := testutil.StandardMobileViewports[1]
	foldVP := phoneVP
	foldVP.Name = "foldable_720x840"
	foldVP.Width = 720
	foldVP.Height = 840

	// 1. DraftGuard dual-view shield detects secret and shows Original vs Masked preview.
	rawDraft := "Please rotate key sk-proj-abcdef1234567890123456 before tonight."
	store.SetDraft("room_general", rawDraft)
	ctl.OpenDraftGuardSheet("room_general")
	ctl.mu.Lock()
	res := ctl.jury.shieldResult
	ctl.mu.Unlock()
	if res == nil || len(res.Findings) == 0 || strings.Contains(res.Redacted, "sk-proj-abcdef1234567890123456") {
		t.Fatalf("expected DraftGuard to detect and mask secret, got %+v", res)
	}

	ttShield := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.ViewDraftGuardDualContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttShield)
	if !ttShield.HasText("Draft Privacy Shield") || !ttShield.HasText("Safe masked draft") {
		t.Fatalf("expected Draft Privacy Shield dual view text")
	}
	saveRoomsPreviewPNG(t, previewDir, "03_draft_shield_dual_light_390x844.png", ttShield)

	ttShieldFold := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.ViewDraftGuardDualContent(c, true)
	}, foldVP)
	testutil.SettleAnimations(ttShieldFold)
	saveRoomsPreviewPNG(t, previewDir, "04_draft_shield_foldable_720x840.png", ttShieldFold)

	// 2. /jury runner loads 24 GB guard, runs hybrid debate, previews verdict card, and commits ONCE.
	ctl.OpenJuryRunner("room_general", "Should we migrate offline search to hybrid vectors?")
	waitRoomsCond(t, 2*time.Second, "24 GB guard loaded", func() bool {
		ctl.mu.Lock()
		defer ctl.mu.Unlock()
		return ctl.jury.guard != nil && ctl.jury.guard.Constrained24GB
	})
	ctl.mu.Lock()
	ctl.jury.hybridMode = true
	ctl.mu.Unlock()

	ctl.runJuryDebateAsync()
	waitRoomsCond(t, 3*time.Second, "jury preview verdict", func() bool {
		ctl.mu.Lock()
		defer ctl.mu.Unlock()
		return !ctl.jury.running && ctl.jury.previewCard != nil
	})
	lastDeb := fs.PrivacyJuryState().LastDebateRequest
	if lastDeb == nil || len(lastDeb.Personas) < api.MinJuryJurors {
		t.Fatalf("expected recorded debate request with >=2 personas, got %+v", lastDeb)
	}
	localModelSeen := ""
	for _, p := range lastDeb.Personas {
		if strings.TrimSpace(p.ModelID) == "" {
			t.Fatalf("persona %q sent empty ModelID", p.PresetID)
		}
		if p.Provider == api.JuryProviderCloud {
			if p.ModelID != api.DefaultJuryCloudModelID {
				t.Fatalf("expected cloud juror ModelID %q, got %q", api.DefaultJuryCloudModelID, p.ModelID)
			}
		} else {
			if localModelSeen == "" {
				localModelSeen = p.ModelID
			} else if p.ModelID != localModelSeen {
				t.Fatalf("expected shared local model ID across local jurors, got %q vs %q", localModelSeen, p.ModelID)
			}
		}
	}

	ttRunner := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.ViewJuryRunnerContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttRunner)
	if !ttRunner.HasText("Local /jury Panel") || !ttRunner.HasText("24 GB Memory Guard") {
		t.Fatalf("expected /jury runner 24 GB guard text")
	}
	saveRoomsPreviewPNG(t, previewDir, "05_jury_runner_24gb_light_390x844.png", ttRunner)

	// Commit single collapsed verdict card to room_general.
	ctl.postJuryVerdictToRoomAsync()
	waitRoomsCond(t, 3*time.Second, "jury verdict posted", func() bool {
		ctl.mu.Lock()
		defer ctl.mu.Unlock()
		return !ctl.jury.posting && ctl.jury.postedDebateID != ""
	})
	msgs := fs.SnapshotRoomMessages("room_general")
	var foundCard bool
	for _, m := range msgs {
		for _, seg := range m.Segments {
			if seg.Type == "html_fragment" {
				if parsed, ok := api.ExtractJuryVerdictCardFromHTML(seg.HTML); ok && parsed.DebateID != "" {
					foundCard = true
				}
			}
		}
	}
	if !foundCard {
		t.Fatalf("expected committed single /jury verdict message in room_general")
	}

	// 3. Render standalone native JuryVerdictCard (expanded Light, collapsed Dark, zh-Hans).
	sampleCard := testutil.SampleJuryVerdictCard("", api.JuryModeHybridCloud)
	ttCardLight := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(16, 14, 24, 14).Children(func() {
				ViewJuryVerdictCardStandalone(c, sampleCard, true, nil)
			})
		})
	}, phoneVP)
	testutil.SettleAnimations(ttCardLight)
	saveRoomsPreviewPNG(t, previewDir, "06_jury_verdict_expanded_light_390x844.png", ttCardLight)

	ttCardDark := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(16, 14, 24, 14).Children(func() {
				ViewJuryVerdictCardStandalone(c, sampleCard, true, nil)
			})
		})
	}, phoneVP)
	testutil.SettleAnimations(ttCardDark)
	saveRoomsPreviewPNG(t, previewDir, "07_jury_verdict_expanded_dark_390x844.png", ttCardDark)

	i18n.SetPreference(config.LanguageZhHans)
	ttCardZh := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(16, 14, 24, 14).Children(func() {
				ViewJuryVerdictCardStandalone(c, sampleCard, true, nil)
			})
		})
	}, phoneVP)
	testutil.SettleAnimations(ttCardZh)
	if !ttCardZh.HasText("\u8fbe\u6210\u5171\u8bc6") {
		t.Fatalf("expected zh-Hans verdict label")
	}
	saveRoomsPreviewPNG(t, previewDir, "08_jury_verdict_zh_light_390x844.png", ttCardZh)
	i18n.SetPreference(config.LanguageEN)
}

package settings

import (
	"bytes"
	"context"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func waitSettingsCond(t *testing.T, timeout time.Duration, desc string, fn func() bool) {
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

func saveSettingsPreviewPNG(t *testing.T, dir, name string, tt *ui.Tester) {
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

func TestPrivacyRouterRAMOnlyNoGlossarySQLiteAndUI(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)
	previewDir := os.Getenv("WAVE1_07_PREVIEW_DIR")

	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer fs.Close()
	fs.SeedPrivacyJuryFixtures()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        fs.URL,
		Mode:           api.AuthModeCompanion,
		Token:          fs.ValidToken,
		TLSFingerprint: fs.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	dataDir := t.TempDir()
	cs, err := cache.Open(context.Background(), filepath.Join(dataDir, "cache.sqlite"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	t.Cleanup(func() { _ = cs.Close() })

	scr := New(Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: fs.TenantID,
	})

	// 1. Refresh loads RAM-only Privacy Airlock & Savings overview.
	scr.Refresh(context.Background())
	scr.mu.Lock()
	ov := scr.privacyRouter.overview
	scr.mu.Unlock()
	if ov == nil || ov.GlossaryCount != 3 || ov.Savings.MonthSavedUSD < 40 {
		t.Fatalf("expected RAM-only privacy overview after Refresh, got %+v", ov)
	}

	// 2. Render Preferences section + full cockpit sheet (Light & Dark previews).
	phoneVP := testutil.StandardMobileViewports[1]
	ttLight := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewPrivacyRouterContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttLight)
	if !ttLight.HasText("Privacy Airlock & Savings") || !ttLight.HasText("$42.80") {
		t.Fatalf("expected savings cockpit text in light view")
	}
	saveSettingsPreviewPNG(t, previewDir, "01_privacy_cockpit_light_390x844.png", ttLight)

	ttDark := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.ViewPrivacyRouterContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttDark)
	saveSettingsPreviewPNG(t, previewDir, "02_privacy_cockpit_dark_390x844.png", ttDark)

	// 3. Patch policy mode -> strict & resolve pending Airlock decision.
	strict := api.PrivacyPolicyModeStrict
	scr.updatePrivacyPolicyAsync(api.PrivacyPolicyPatch{Mode: &strict})
	waitSettingsCond(t, 2*time.Second, "strict mode applied", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.privacyRouter.policyBusy && scr.privacyRouter.overview.Policy.Mode == api.PrivacyPolicyModeStrict
	})

	scr.submitPrivacyDecisionAsync("pad_01", api.PrivacyDecisionPseudonymize)
	waitSettingsCond(t, 2*time.Second, "pending decision cleared", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return scr.privacyRouter.decisionBusyID == "" && len(scr.privacyRouter.overview.PendingDecisions) == 0
	})

	// 4. Verify ZERO glossary sentinels or privacy router state ever touched SQLite/disk.
	err = filepath.Walk(dataDir, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil || info == nil || info.IsDir() {
			return walkErr
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, sentinel := range []string{
			"GLOSSARY_SENTINEL_PROJECT_ORION",
			"GLOSSARY_SENTINEL_ACME_BANK",
			"GLOSSARY_SENTINEL_VIP_CLIENT",
			"sess_airlock_01",
			"pad_01",
		} {
			if bytes.Contains(raw, []byte(sentinel)) {
				t.Fatalf("forbidden #07 sentinel %q persisted to %s", sentinel, path)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", dataDir, err)
	}

	// 5. ResetPrivacyRouterForHostChange wipes RAM state cleanly.
	scr.ResetPrivacyRouterForHostChange()
	scr.mu.Lock()
	if scr.privacyRouter.overview != nil || scr.privacyRouter.computerID != "" {
		scr.mu.Unlock()
		t.Fatalf("expected ResetPrivacyRouterForHostChange to clear RAM overview")
	}
	scr.mu.Unlock()
}

func TestPrivacyRouterCloseFencesInFlightAndOverlappingRefreshDoesNotStrandBusy(t *testing.T) {
	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer fs.Close()
	fs.SeedPrivacyJuryFixtures()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        fs.URL,
		Mode:           api.AuthModeCompanion,
		Token:          fs.ValidToken,
		TLSFingerprint: fs.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	scr := New(Deps{
		Client:   cl,
		TenantID: fs.TenantID,
	})
	scr.Refresh(context.Background())

	policyEntered := make(chan struct{})
	releasePolicy := make(chan struct{})
	var policyOnce sync.Once
	fs.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPatch && strings.HasSuffix(r.URL.Path, "/privacy-router/policy") {
			policyOnce.Do(func() { close(policyEntered) })
			select {
			case <-releasePolicy:
			case <-r.Context().Done():
			}
		}
		return false
	})

	strict := api.PrivacyPolicyModeStrict
	scr.updatePrivacyPolicyAsync(api.PrivacyPolicyPatch{Mode: &strict})
	select {
	case <-policyEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for policy PATCH request")
	}

	// Trigger overlapping overview refresh while policy PATCH is in flight.
	scr.refreshPrivacyRouterAsync()
	close(releasePolicy)

	waitSettingsCond(t, 2*time.Second, "policyBusy cleared despite overlapping refresh", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.privacyRouter.policyBusy && !scr.privacyRouter.loading
	})

	// Close() must wipe RAM-only state and fence late async responses.
	refreshEntered := make(chan struct{})
	releaseRefresh := make(chan struct{})
	var refreshOnce sync.Once
	fs.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/privacy-router") {
			refreshOnce.Do(func() { close(refreshEntered) })
			select {
			case <-releaseRefresh:
			case <-r.Context().Done():
			}
		}
		return false
	})

	scr.refreshPrivacyRouterAsync()
	select {
	case <-refreshEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for privacy-router GET request")
	}
	scr.Close()
	close(releaseRefresh)
	time.Sleep(60 * time.Millisecond)

	scr.mu.Lock()
	defer scr.mu.Unlock()
	if !scr.closed || scr.privacyRouter.overview != nil || scr.privacyRouter.loading || scr.privacyRouter.computerID != "" {
		t.Fatalf("expected Close() to wipe and fence privacyRouter state, closed=%v ov=%v loading=%v cid=%q",
			scr.closed, scr.privacyRouter.overview != nil, scr.privacyRouter.loading, scr.privacyRouter.computerID)
	}
}

func TestPrivacyRouterChineseTaskKindLocalizationAndDecisionTouchTargets(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageZhHans)

	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer fs.Close()
	fs.SeedPrivacyJuryFixtures()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        fs.URL,
		Mode:           api.AuthModeCompanion,
		Token:          fs.ValidToken,
		TLSFingerprint: fs.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	scr := New(Deps{
		Client:   cl,
		TenantID: fs.TenantID,
	})
	defer scr.Close()
	scr.Refresh(context.Background())

	// 1. Verify formatTaskKindLabel localizes all known kinds in zh-Hans and is UTF-8 safe for unknown values.
	for _, kind := range []string{
		"background_memory", "wiki_refresh", "proactive_shadow",
		"meeting_notes", "title_generation", "tool_review",
		"interactive_chat", "deep_coding", "task_delegation",
	} {
		got := formatTaskKindLabel(kind)
		want := i18n.T("privacy.task_kind." + kind)
		if got != want || got == "" {
			t.Errorf("formatTaskKindLabel(%q) = %q, want %q", kind, got, want)
		}
	}
	unknownCJK := formatTaskKindLabel("\u81ea\u5b9a\u4e49_\u5206\u6790")
	if !utf8.ValidString(unknownCJK) || unknownCJK != "\u81ea\u5b9a\u4e49 \u5206\u6790" {
		t.Fatalf("formatTaskKindLabel non-ASCII fallback corrupted UTF-8: %q (valid=%v)", unknownCJK, utf8.ValidString(unknownCJK))
	}

	// 2. Render full cockpit in zh-Hans across 390px and 320px viewports:
	// zero untranslated English task-kind rows, and all 3 Airlock decision buttons >= 44pt.
	for _, vp := range []testutil.MobileViewport{
		testutil.StandardMobileViewports[0], // 320x640
		testutil.StandardMobileViewports[1], // 390x844
	} {
		t.Run(vp.Name, func(t *testing.T) {
			tt := testutil.NewPhoneTester(func(c *ui.Context) {
				c.SetTheme(theme.TownDark())
				scr.ViewPrivacyRouterContent(c, true)
			}, vp)
			testutil.SettleAnimations(tt)

			for _, wantKey := range []string{
				"privacy.task_kind.background_memory",
				"privacy.task_kind.meeting_notes",
				"privacy.task_kind.interactive_chat",
				"privacy.task_kind.deep_coding",
			} {
				want := i18n.T(wantKey)
				if !tt.HasText(want) {
					t.Errorf("%s: missing localized task kind %q, texts=%v", vp.Name, want, tt.Texts())
				}
			}
			for _, forbidden := range []string{
				"Background Memory",
				"Meeting Notes",
				"Interactive Chat",
				"Deep Coding",
			} {
				if tt.HasText(forbidden) {
					t.Errorf("%s: unexpected untranslated English task kind %q in zh-Hans view", vp.Name, forbidden)
				}
			}

			// Scroll down so pending Airlock decision buttons are laid out in viewport.
			for range 4 {
				tt.Scroll(float32(vp.Width)/2, float32(vp.Height)/2, 0, 220)
				tt.Frame()
			}
			for _, btnKey := range []string{
				"privacy.choice_pseudonymize",
				"privacy.choice_local",
				"privacy.choice_abort",
			} {
				label := i18n.T(btnKey)
				r, ok := tt.Find(label)
				if !ok {
					t.Fatalf("%s: decision button %q not found, texts=%v", vp.Name, label, tt.Texts())
				}
				if r.H < theme.TouchTarget-0.5 || r.W < theme.TouchTarget-0.5 {
					t.Errorf("%s: decision button %q touch target %.1fx%.1f < %.0fpt",
						vp.Name, label, r.W, r.H, theme.TouchTarget)
				}
			}
		})
	}
}

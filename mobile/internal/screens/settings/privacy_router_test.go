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

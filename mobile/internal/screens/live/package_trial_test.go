package live

import (
	"archive/zip"
	"bytes"
	"context"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func makeTrialTestZip(t *testing.T, manifestJSON string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("manifest.json")
	if err != nil {
		t.Fatalf("zip create: %v", err)
	}
	_, _ = w.Write([]byte(manifestJSON))
	pw, _ := zw.Create("prompt.md")
	_, _ = pw.Write([]byte("You are a concise release reviewer."))
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func saveTrialPreviewPNG(t *testing.T, dir, name string, tt *ui.Tester) {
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

func waitTrialIdle(t *testing.T, ctl *Controller) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		ctl.mu.Lock()
		busy := ctl.pkgTrial.busy
		ctl.mu.Unlock()
		if !busy {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for sandbox trial turn to complete")
}

func TestPackageTrialThreeTurnLifecycleBlockedAndWipe(t *testing.T) {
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

	ctl := NewController(store, NavigationHooks{
		OnOpenRoom: func(string) {},
		OnWatchRun: func(string, string) {},
	})
	t.Cleanup(ctl.Close)

	previewDir := os.Getenv("WAVE1_06_PREVIEW_DIR")
	snap := store.Snapshot()

	// 1. Picker empty state preview (Light 390x844).
	ctl.OpenPackageTrial()
	ttPick := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.ViewPackageTrialContent(c, snap, true)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttPick)
	saveTrialPreviewPNG(t, previewDir, "06_trial_picker_light_390x844.png", ttPick)

	// 2. Load v1.1 package via injectable file picker hook.
	zipRaw := makeTrialTestZip(t, `{
		"schema_version": "1.1",
		"package_kind": "linger-agent",
		"agent": {
			"name": "Morning Triage Fox",
			"tagline": "Distills overnight PR storms into three sharp decisions.",
			"description": "Concise release reviewer with zero-noise triage summaries.",
			"avatar_key": "figure:fox:356B70",
			"demo_prompts": [
				"Summarize overnight CI failures",
				"Draft a one-line changelog note",
				"Spot risky database changes"
			]
		},
		"includes": {
			"memory": true,
			"memory_files": ["MEMORY.md"],
			"skills": ["ci-triage", "changelog"],
			"schedules_count": 2,
			"mcp_servers_count": 1
		}
	}`)
	zipFile := filepath.Join(t.TempDir(), "triage-fox.linger-agent.zip")
	if err := os.WriteFile(zipFile, zipRaw, 0o600); err != nil {
		t.Fatalf("write zip: %v", err)
	}
	ctl.SetPackageTrialOpenFileHook(func(mygo.OpenDialogOptions) ([]string, error) {
		return []string{zipFile}, nil
	})
	ctl.pickPackageTrialFileAsync()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if ctl.PackageTrialHasArchive() {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !ctl.PackageTrialHasArchive() {
		t.Fatal("expected archive loaded in RAM via picker hook")
	}

	// Render blind-box reveal (Dark 390x844).
	ttRevealDark := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ctl.ViewPackageTrialContent(c, snap, true)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttRevealDark)
	saveTrialPreviewPNG(t, previewDir, "07_trial_reveal_dark_390x844.png", ttRevealDark)

	// 3. Execute 3 real turns against FakeServer.
	srv.Phase206State().CustomPreviewFunc = func(m api.AgentPackageManifestSummary, msgs []api.AgentPackagePreviewMessage) string {
		return "Sandboxed reply from " + m.Name + ": checked " + msgs[len(msgs)-1].Content + " with zero tools and zero personal data."
	}
	for i, prompt := range []string{
		"Summarize overnight CI failures",
		"Draft a one-line changelog note",
		"Spot risky database changes",
	} {
		ctl.sendPackageTrialTurn(srv.TenantID, prompt)
		waitTrialIdle(t, ctl)
		ctl.mu.Lock()
		gotTurn := ctl.pkgTrial.turnIndex
		gotRem := ctl.pkgTrial.remainingTurns
		gotErr := ctl.pkgTrial.errMsg
		ctl.mu.Unlock()
		if gotErr != "" {
			t.Fatalf("turn %d unexpected err: %s", i+1, gotErr)
		}
		if gotTurn != i+1 || gotRem != 3-(i+1) {
			t.Fatalf("turn %d: got turn=%d rem=%d", i+1, gotTurn, gotRem)
		}
		if i == 0 {
			ttActive := testutil.NewPhoneTester(func(c *ui.Context) {
				c.SetTheme(theme.TownLight())
				ctl.ViewPackageTrialContent(c, snap, true)
			}, testutil.StandardMobileViewports[1])
			testutil.SettleAnimations(ttActive)
			saveTrialPreviewPNG(t, previewDir, "08_trial_turn1_light_390x844.png", ttActive)
		}
	}

	// Render completed 3/3 locked sheet (Light 390x844).
	ttDone := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.ViewPackageTrialContent(c, snap, true)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttDone)
	saveTrialPreviewPNG(t, previewDir, "09_trial_complete_light_390x844.png", ttDone)

	// 4th turn must be blocked locally without calling server.
	callsBefore := srv.Phase206State().PreviewCalls
	ctl.sendPackageTrialTurn(srv.TenantID, "One more turn?")
	if srv.Phase206State().PreviewCalls != callsBefore {
		t.Fatal("4th turn should not issue an HTTP request")
	}

	// Reset keeps manifest in RAM but resets turns to 0/3.
	ctl.resetPackageTrialTranscript()
	ctl.mu.Lock()
	if ctl.pkgTrial.turnIndex != 0 || ctl.pkgTrial.remainingTurns != 3 || len(ctl.pkgTrial.messages) != 0 || ctl.pkgTrial.manifest == nil {
		t.Fatalf("unexpected state after reset: turn=%d rem=%d msgs=%d manifest=%v",
			ctl.pkgTrial.turnIndex, ctl.pkgTrial.remainingTurns, len(ctl.pkgTrial.messages), ctl.pkgTrial.manifest != nil)
	}
	ctl.mu.Unlock()

	// 4. HTTP 429 rate limit surfaces Retry-After seconds.
	srv.Phase206State().PreviewRateLimit = 30
	ctl.sendPackageTrialTurn(srv.TenantID, "Hello")
	waitTrialIdle(t, ctl)
	ctl.mu.Lock()
	rlMsg := ctl.pkgTrial.errMsg
	ctl.mu.Unlock()
	if !strings.Contains(rlMsg, "30") {
		t.Fatalf("expected Retry-After seconds in errMsg, got %q", rlMsg)
	}
	srv.Phase206State().PreviewRateLimit = 0

	// 5. HTTP 422 Secret Scanner Blocked renders masked findings card (Dark 390x844).
	srv.Phase206State().PreviewBlocked = &api.AgentPackageBlockedResponse{
		Blocked: true,
		Code:    "SECRET_SCAN_BLOCKED",
		Message: "Secret scanner blocked 2 findings",
		Findings: []api.AgentPackageSecretFinding{
			{File: "prompt.md", Line: 18, Column: 11, Rule: "openai_api_key", Severity: "critical", MaskedLocation: "sk-****8c4d"},
			{File: "memory/seed.md", Line: 42, Column: 3, Rule: "github_pat", Severity: "high", MaskedLocation: "ghp_****21af"},
		},
	}
	ctl.sendPackageTrialTurn(srv.TenantID, "Hello")
	waitTrialIdle(t, ctl)
	ctl.mu.Lock()
	hasBlocked := ctl.pkgTrial.blocked != nil && len(ctl.pkgTrial.blocked.Findings) == 2
	ctl.mu.Unlock()
	if !hasBlocked {
		t.Fatal("expected 2 secret scanner findings in pkgTrial.blocked")
	}
	ttBlocked := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ctl.ViewPackageTrialContent(c, snap, true)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttBlocked)
	saveTrialPreviewPNG(t, previewDir, "10_trial_blocked_422_dark_390x844.png", ttBlocked)
	srv.Phase206State().PreviewBlocked = nil

	// 6. ClosePackageTrial wipes archive bytes and transcript from RAM.
	ctl.ClosePackageTrial()
	if ctl.PackageTrialHasArchive() {
		t.Fatal("expected PackageTrialHasArchive() == false after ClosePackageTrial")
	}

	// 7. ResetForHostChange also wipes loaded archive bytes.
	if err := ctl.LoadPackageTrialBytes("fox.linger-agent.zip", zipRaw); err != nil {
		t.Fatalf("LoadPackageTrialBytes: %v", err)
	}
	if !ctl.PackageTrialHasArchive() {
		t.Fatal("expected archive loaded before host change")
	}
	ctl.ResetForHostChange()
	if ctl.PackageTrialHasArchive() {
		t.Fatal("expected archive wiped on ResetForHostChange")
	}
}

func TestPackageTrialBottomSafeAreaPadding(t *testing.T) {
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

	ctl := NewController(store, NavigationHooks{})
	t.Cleanup(ctl.Close)

	zipRaw := makeTrialTestZip(t, `{
		"schema_version": "1.1",
		"package_kind": "linger-agent",
		"agent": { "name": "Safe Inset Fox", "tagline": "Verifies bottom safe area." },
		"includes": { "memory": false, "skills": [] }
	}`)
	if err := ctl.LoadPackageTrialBytes("fox.linger-agent.zip", zipRaw); err != nil {
		t.Fatalf("LoadPackageTrialBytes: %v", err)
	}

	vp := testutil.StandardMobileViewports[1] // 390x844
	const safeBottom = float32(34)
	snap := store.Snapshot()

	// Active composer bar must stay clear of the home indicator inset.
	ttInput := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.ViewPackageTrialContent(c, snap, true)
	}, vp)
	ttInput.SetInsets(59, 0, safeBottom, 0)
	ttInput.Frame()

	inpInfo, ok := ttInput.AccessByRole(ui.RoleTextField, i18n.T("trial.input_placeholder"))
	if !ok {
		t.Fatalf("missing package trial input field %q", i18n.T("trial.input_placeholder"))
	}
	maxSafeY := float32(vp.Height) - safeBottom
	if inpInfo.Bounds.Y+inpInfo.Bounds.H > maxSafeY {
		t.Fatalf("package trial input overlaps bottom safe area: bottom=%.1f > maxSafeY=%.1f", inpInfo.Bounds.Y+inpInfo.Bounds.H, maxSafeY)
	}

	// Completion footer must also clear the home indicator inset.
	ctl.mu.Lock()
	ctl.pkgTrial.remainingTurns = 0
	ctl.pkgTrial.turnIndex = 3
	ctl.mu.Unlock()
	ttDone := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.ViewPackageTrialContent(c, snap, true)
	}, vp)
	ttDone.SetInsets(59, 0, safeBottom, 0)
	ttDone.Frame()

	resetRect, ok := ttDone.Find(i18n.T("trial.reset_btn"))
	if !ok {
		t.Fatalf("missing completion footer button %q", i18n.T("trial.reset_btn"))
	}
	if resetRect.Y+resetRect.H > maxSafeY {
		t.Fatalf("package trial completion footer overlaps bottom safe area: bottom=%.1f > maxSafeY=%.1f", resetRect.Y+resetRect.H, maxSafeY)
	}
}

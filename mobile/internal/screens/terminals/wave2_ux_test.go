package terminals_test

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestWave2BlockedHighRiskEnterRequiresConfirmationAndLaunchSafeArea(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	fb := newFakeHerdrBackend(t)
	scr, _ := newTestTerminalsScreen(t, fb)

	vp := testutil.StandardMobileViewports[1]
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, vp)
	tt.Frame()

	// 1. Tapping Enter on high-risk database migration prompt MUST open confirmation ActionSheet
	// without sending "enter" immediately.
	if err := tt.Click("Enter"); err != nil {
		t.Fatalf("click Enter quick key: %v", err)
	}
	for range 4 {
		tt.Frame()
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}
	fb.mu.Lock()
	sentBeforeConfirm := len(fb.keysReqs)
	fb.mu.Unlock()
	if sentBeforeConfirm != 0 {
		t.Fatalf("high-risk Enter must not send before confirmation, got %d requests", sentBeforeConfirm)
	}
	if !tt.HasText(i18n.T("terminals.blocked.confirm_title")) || !tt.HasText(i18n.T("terminals.blocked.confirm_enter")) {
		t.Fatalf("expected high-risk Enter confirmation ActionSheet, texts=%v", tt.Texts())
	}

	// Confirming sends "enter" to the blocked terminal.
	if err := tt.Click(i18n.T("terminals.blocked.confirm_enter")); err != nil {
		t.Fatalf("click confirm Enter: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.keysReqs) == 1 && len(fb.keysReqs[0].Keys) == 1 && fb.keysReqs[0].Keys[0] == "enter"
	})
	for range 25 {
		tt.Advance(32 * time.Millisecond)
		tt.Frame()
	}

	// 2. Quick Launch sheet renders explicit >=44pt close button and Launch CTA clear of Home Indicator.
	if err := tt.Click(i18n.T("terminals.launch_short")); err != nil {
		t.Fatalf("click + Launch: %v", err)
	}
	for range 25 {
		tt.Advance(32 * time.Millisecond)
		tt.Frame()
	}

	closeRect, ok := tt.Find(i18n.T("common.close"))
	if !ok {
		t.Fatalf("expected explicit Close button in Quick Launch header, texts=%v", tt.Texts())
	}
	if closeRect.W < theme.TouchTarget || closeRect.H < theme.TouchTarget {
		t.Fatalf("Quick Launch Close button %.1fx%.1f < %.0fpt", closeRect.W, closeRect.H, theme.TouchTarget)
	}

	launchRect, ok := tt.Find(i18n.T("terminals.launch_btn"))
	if !ok {
		t.Fatalf("expected Launch Terminal button visible in Quick Launch footer, texts=%v", tt.Texts())
	}
	bottomClearance := float32(vp.Height) - (launchRect.Y + launchRect.H)
	if bottomClearance < 24 {
		t.Fatalf("expected >=24pt bottom safe-area clearance under Launch Terminal, got %.1fpt (rect=%+v)", bottomClearance, launchRect)
	}

	// Tapping Close dismisses the Quick Launch sheet cleanly.
	if err := tt.Click(i18n.T("common.close")); err != nil {
		t.Fatalf("click Quick Launch Close: %v", err)
	}
	for range 6 {
		tt.Frame()
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}
	if tt.HasText(i18n.T("terminals.launch.sheet_title")) {
		t.Fatal("expected Quick Launch sheet closed after tapping Close")
	}
}

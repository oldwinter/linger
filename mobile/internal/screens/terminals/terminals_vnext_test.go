package terminals_test

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/herdr"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/terminals"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestTerminalsVNextSearchScrollbackMoreKeysAndWorkspaceJump(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	fb := newFakeHerdrBackend(t)
	defer fb.srv.Close()

	hc, err := herdr.NewClient(herdr.ClientConfig{
		BaseURL:        fb.srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok_test",
		AllowPlainHTTP: true,
		ComputerID:     "comp_mac_1",
	})
	if err != nil {
		t.Fatalf("herdr.NewClient: %v", err)
	}

	var jumpedCwd string
	scr := terminals.New(terminals.Deps{
		Client:          hc,
		Computers:       []api.LocalComputer{{ComputerID: "comp_mac_1", DisplayName: "Studio Mac", Status: "online"}},
		OnOpenWorkspace: func(cwd string) { jumpedCwd = cwd },
	})
	defer scr.Close()

	scr.Refresh(context.Background())

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Toggle overview search bar via Search icon button.
	if err := tt.Click(i18n.T("terminals.search_a11y")); err != nil {
		t.Fatalf("click overview search toggle: %v", err)
	}
	tt.Frame()

	// 2. Open local terminal t1 detail view.
	scr.OpenTerminal("t1")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if tt.HasText("go test -race") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// 3. Jump to Workspace Inspector from local terminal t1 (/Users/dev/linger).
	if err := tt.Click(i18n.T("ws.open_from_term")); err != nil {
		t.Fatalf("click Inspect Workspace button: %v", err)
	}
	if jumpedCwd != "/Users/dev/linger" {
		t.Fatalf("expected OnOpenWorkspace(/Users/dev/linger), got %q", jumpedCwd)
	}

	// 4. Cycle scrollback depth 120L -> 500L.
	if err := tt.Click("120L"); err != nil {
		t.Fatalf("click 120L depth cycler: %v", err)
	}
	tt.Frame()
	if !tt.HasText("500L") {
		t.Fatalf("expected 500L depth pill after cycling, texts=%v", tt.Texts())
	}

	// 5. Toggle Output Find strip inside terminal plate.
	if err := tt.Click(i18n.T("terminals.detail.search_btn")); err != nil {
		t.Fatalf("click Find toggle: %v", err)
	}
	tt.Frame()

	// 6. Verify More Keys button toggles extended key drawer (scroll horizontal quick key strip until visible).
	for range 6 {
		r, ok := tt.Find(i18n.T("terminals.detail.more_keys_btn"))
		if ok && r.X >= 0 && r.X+r.W <= 385 {
			break
		}
		y := float32(651)
		if ok {
			y = r.Y + r.H/2
		}
		tt.Scroll(200, y, 160, 0)
		tt.Frame()
	}
	if err := tt.Click(i18n.T("terminals.detail.more_keys_btn")); err != nil {
		t.Fatalf("click More Keys toggle: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Ctrl+D") || !tt.HasText("Ctrl+L") {
		t.Fatalf("expected extended power keys Ctrl+D and Ctrl+L after expanding More Keys, texts=%v", tt.Texts())
	}
}

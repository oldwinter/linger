package rooms_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestScenarioDRoomComposerSecretGuardAndOfflinePolish(t *testing.T) {
	_, store, ctl := setupRoomsHarness(t)
	_ = store.SetEdgeAIEnabled(true)

	if err := store.LoadRoomMessages(context.Background(), "room_general", false); err != nil {
		t.Fatalf("LoadRoomMessages: %v", err)
	}
	store.Routers[state.TabRooms].Replace("/rooms/room_general")

	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
				ctl.Route(c, r, store.Snapshot())
			})
		})
	}
	tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
	tt.Frame()

	initMsgs, _ := store.RoomMessages("room_general")
	initialMsgCount := len(initMsgs)

	// 1) Draft containing an accidental OpenAI API key must be blocked locally on Send.
	secretDraft := "Please test with key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"
	store.SetDraft("room_general", secretDraft)
	tt.Frame()

	if err := tt.Click(i18n.T("chat.send")); err != nil {
		t.Fatalf("click Send: %v", err)
	}
	tt.Frame()

	// Secret guard banner + Redact button must appear, and message must NOT have been sent.
	redactLbl := i18n.T("chat.edge_redact_btn")
	if _, ok := tt.Find(redactLbl); !ok {
		t.Fatalf("expected Secret Guard button %q when sending API key", redactLbl)
	}
	time.Sleep(100 * time.Millisecond)
	afterMsgs, _ := store.RoomMessages("room_general")
	if got := len(afterMsgs); got != initialMsgCount {
		t.Fatalf("expected Secret Guard to block send, but message count increased from %d to %d", initialMsgCount, got)
	}

	// 2) Tap Redact Secrets -> replaces key locally with redacted marker so user can send safely.
	if err := tt.Click(redactLbl); err != nil {
		t.Fatalf("click %q: %v", redactLbl, err)
	}
	tt.Frame()
	redacted := store.GetDraft("room_general")
	if strings.Contains(redacted, "sk-proj-") || !strings.Contains(redacted, "[REDACTED:") {
		t.Fatalf("expected redacted draft, got %q", redacted)
	}

	// 3) One-tap offline typo & tone polish preserves @mentions and /skills, offers Apply + Undo.
	rawTypo := "hi @Scout please run /deploy teh build   becuase its ready"
	store.SetDraft("room_general", rawTypo)
	tt.Frame()

	if err := tt.Click(i18n.T("chat.edge_polish_btn")); err != nil {
		t.Fatalf("click Polish: %v", err)
	}
	tt.Frame()

	applyLbl := i18n.T("chat.edge_polish_apply_btn")
	if _, ok := tt.Find(applyLbl); !ok {
		t.Fatalf("expected polish preview apply button %q", applyLbl)
	}
	if err := tt.Click(applyLbl); err != nil {
		t.Fatalf("click %q: %v", applyLbl, err)
	}
	tt.Frame()

	polished := store.GetDraft("room_general")
	if !strings.Contains(polished, "@Scout") || !strings.Contains(polished, "/deploy") {
		t.Fatalf("polish broke mention/skill preservation: %q", polished)
	}
	if strings.Contains(polished, "teh") || strings.Contains(polished, "becuase") {
		t.Fatalf("expected typos fixed by polish, got %q", polished)
	}

	// Tap Undo Polish -> restores exact original draft.
	undoLbl := i18n.T("chat.edge_polish_undo")
	if err := tt.Click(undoLbl); err != nil {
		t.Fatalf("click %q: %v", undoLbl, err)
	}
	tt.Frame()
	if got := store.GetDraft("room_general"); got != rawTypo {
		t.Fatalf("expected Undo Polish to restore %q, got %q", rawTypo, got)
	}
}

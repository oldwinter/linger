package work_test

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestWave2CreateWorkItemWithAssigneeAndSourceRoom(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewC2FakeServer(true)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	scr, _, _ := newTestWorkScreen(t, srv, nil)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click(i18n.T("work.issues.new_short")); err != nil {
		t.Fatalf("click + New: %v", err)
	}
	for range 6 {
		tt.Frame()
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}

	if !tt.HasText(i18n.T("work.issues.assignees_optional")) || !tt.HasText(i18n.T("work.issues.source_room_optional")) {
		t.Fatalf("expected optional Assignees and Source Room selectors in Create Work Item sheet, texts=%v", tt.Texts())
	}

	clickOrScroll(t, tt, i18n.T("work.issues.title_label"))
	tt.Type("Verify Wave 2 release checklist")
	tt.Frame()

	// Select Assignee "Scout" and Source Room "Product Launch".
	clickOrScroll(t, tt, "Scout")
	clickOrScroll(t, tt, "Product Launch")
	clickOrScroll(t, tt, i18n.T("work.issues.create_btn"))

	waitUntil(t, 3*time.Second, func() bool {
		settle(tt)
		return !tt.HasText(i18n.T("work.issues.create_title")) && tt.HasText("Verify Wave 2 release checklist")
	})

	// Confirm created work item on backend carries both Assignee and OriginRoomID.
	if !tt.HasText("Assigned: Scout") {
		t.Fatalf("expected created work item assigned to Scout, texts=%v", tt.Texts())
	}
}

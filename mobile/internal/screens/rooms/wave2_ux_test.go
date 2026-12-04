package rooms_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestWave2RoomsSearchAndRunWatchConditionalRedeliver(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, store, ctl := setupRoomsHarness(t)

	// 1. Rooms list search filters conversations by title/preview.
	store.Routers[state.TabRooms].Replace("/rooms")
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
				ctl.Route(c, r, store.Snapshot())
			})
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if !tt.HasText("Product Launch") || !tt.HasText("Release Ops") {
		t.Fatalf("expected seeded rooms before search, texts=%v", tt.Texts())
	}
	if err := tt.Click(i18n.T("rooms.search_a11y")); err != nil {
		t.Fatalf("focus room search input: %v", err)
	}
	tt.Type("Release Ops")
	tt.Frame()
	if !tt.HasText("Release Ops") || tt.HasText("Product Launch") {
		t.Fatalf("expected Rooms search to isolate Release Ops, texts=%v", tt.Texts())
	}

	// 2. Run Watch hides "Resend undelivered messages" when unconfirmedCount == 0 (even on stopped runs)
	// and renders it ONLY when unconfirmed inputs exist.
	if err := store.SyncRunPresentation(context.Background(), "room_general", "run_1"); err != nil {
		t.Fatalf("SyncRunPresentation: %v", err)
	}
	ttRun := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.ViewRunWatch(c, store.Snapshot(), "room_general", "run_1")
		})
	}, testutil.StandardMobileViewports[1])
	ttRun.Frame()

	if ttRun.HasText(i18n.T("run.redeliver_inputs")) {
		t.Fatal("expected Resend undelivered messages hidden when unconfirmedCount == 0")
	}

	// Inject a stopped_status_changed event with 0 unconfirmed inputs -> CTA stays hidden!
	srv.PresentationByRun["run_1"] = append(srv.PresentationByRun["run_1"],
		json.RawMessage(`{"event_ordinal":10,"segment_id":"seg_1","event":{"type":"stopped_status_changed","outcome":"completed","unconfirmed_input_ids":[]}}`),
	)
	if err := store.SyncRunPresentation(context.Background(), "room_general", "run_1"); err != nil {
		t.Fatalf("SyncRunPresentation stopped empty: %v", err)
	}
	ttRun.Frame()
	if ttRun.HasText(i18n.T("run.redeliver_inputs")) {
		t.Fatal("expected Resend undelivered messages hidden on stopped run when unconfirmedCount == 0")
	}

	// Inject a stopped_status_changed event with unconfirmed inputs -> CTA appears with natural copy.
	srv.PresentationByRun["run_1"] = append(srv.PresentationByRun["run_1"],
		json.RawMessage(`{"event_ordinal":11,"segment_id":"seg_1","event":{"type":"stopped_status_changed","outcome":"aborted","unconfirmed_input_ids":["msg_pending_1"]}}`),
	)
	if err := store.SyncRunPresentation(context.Background(), "room_general", "run_1"); err != nil {
		t.Fatalf("SyncRunPresentation unconfirmed: %v", err)
	}
	ttRun.Frame()
	if !ttRun.HasText(i18n.T("run.redeliver_inputs")) {
		t.Fatalf("expected %q rendered when unconfirmed inputs exist, texts=%v", i18n.T("run.redeliver_inputs"), ttRun.Texts())
	}
}

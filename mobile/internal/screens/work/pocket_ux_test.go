package work

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func setupPocketInternalScreen(t *testing.T) (*testutil.C2FakeServer, *Screen) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewC2FakeServer(true)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	client, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	t.Cleanup(func() { _ = cs.Close() })

	scr := New(Deps{
		Client:         client,
		Cache:          cs,
		TenantID:       srv.TenantID,
		CurrentActorID: "act_human_1",
	})
	t.Cleanup(scr.Close)
	scr.Refresh(context.Background())
	return srv, scr
}

func waitPocketCond(t *testing.T, timeout time.Duration, desc string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestPocketNoteDebounceCoalescesAndFlushes(t *testing.T) {
	srv, scr := setupPocketInternalScreen(t)
	initial := srv.PocketNoteText(0)

	// Rapid edits coalesce into a pending debounce timer without firing immediate PUTs.
	scr.queuePocketSaveDebounced("draft v1")
	scr.queuePocketSaveDebounced("draft v2")
	scr.queuePocketSaveDebounced("draft v3")

	time.Sleep(100 * time.Millisecond)
	scr.mu.Lock()
	pending := scr.pocketDebouncePending
	scr.mu.Unlock()
	if !pending {
		t.Fatal("expected pocketDebouncePending to stay true during 600ms debounce window")
	}
	if got := srv.PocketNoteText(0); got != initial {
		t.Fatalf("debounced save fired too early: got %q, want %q", got, initial)
	}

	// Explicit flush (e.g. segment switch or manual send) dispatches immediately.
	scr.flushPocketDebounce()
	waitPocketCond(t, 3*time.Second, "flushed debounced draft saved", func() bool {
		st, outbox := scr.CurrentPocketState()
		return st == PocketStateSaved && outbox == 0 && srv.PocketNoteText(0) == "draft v3"
	})

	// Timer expiration automatically flushes after ~600ms.
	scr.queuePocketSaveDebounced("auto flushed after debounce")
	time.Sleep(100 * time.Millisecond)
	if got := srv.PocketNoteText(0); got != "draft v3" {
		t.Fatalf("second debounced save fired too early: got %q", got)
	}
	waitPocketCond(t, 3*time.Second, "timer-driven debounced draft saved", func() bool {
		st, outbox := scr.CurrentPocketState()
		return st == PocketStateSaved && outbox == 0 && srv.PocketNoteText(0) == "auto flushed after debounce"
	})
}

func TestPocketNoteConflictPreviewAndConfirmSheet(t *testing.T) {
	srv, scr := setupPocketInternalScreen(t)
	scr.SelectSegment(SegmentPocket)

	const localDraft = "My local edited pocket note"
	const serverRev = "Server desktop updated pocket note"

	scr.mu.Lock()
	scr.pocketState = PocketStateConflict
	scr.pocketServerTxt = serverRev
	scr.pocketDirtyFlag = true
	scr.mu.Unlock()
	scr.pocketDraft = localDraft
	scr.pocketDirty = true

	tallVP := testutil.StandardMobileViewports[1]
	tallVP.Height = 1100
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, tallVP)
	tt.Frame()

	// Server version preview starts collapsed and expands on tap.
	if !tt.HasText(i18n.T("work.pocket.conflict_preview_show")) {
		t.Fatalf("expected conflict preview toggle %q, texts=%v", i18n.T("work.pocket.conflict_preview_show"), tt.Texts())
	}
	if tt.HasText(serverRev) {
		t.Fatal("expected server conflict preview to be collapsed by default")
	}
	if err := tt.Click(i18n.T("work.pocket.conflict_preview_show")); err != nil {
		t.Fatalf("click preview toggle: %v", err)
	}
	tt.Frame()
	if !tt.HasText(serverRev) || !tt.HasText(i18n.T("work.pocket.conflict_preview_hide")) {
		t.Fatalf("expected expanded server conflict preview %q, texts=%v", serverRev, tt.Texts())
	}

	// Keep My Version requires ActionSheet confirmation before overwriting server.
	if err := tt.Click(i18n.T("work.pocket.keep_mine")); err != nil {
		t.Fatalf("click Keep My Version: %v", err)
	}
	testutil.SettleAnimations(tt)
	if !tt.HasText(i18n.T("work.pocket.confirm_keep_title")) || !tt.HasText(i18n.T("work.pocket.confirm_keep_btn")) {
		t.Fatalf("expected conflict overwrite confirmation ActionSheet, texts=%v", tt.Texts())
	}
	if got := srv.PocketNoteText(0); got == localDraft {
		t.Fatal("server note overwritten before user confirmed ActionSheet")
	}

	// Cancel keeps conflict active.
	if err := tt.Click(i18n.T("common.cancel")); err != nil {
		t.Fatalf("click Cancel: %v", err)
	}
	testutil.SettleAnimations(tt)
	if st, _ := scr.CurrentPocketState(); st != PocketStateConflict {
		t.Fatalf("expected conflict state preserved after Cancel, got %v", st)
	}

	// Confirming overwrite saves localDraft cleanly to server.
	if err := tt.Click(i18n.T("work.pocket.keep_mine")); err != nil {
		t.Fatalf("re-click Keep My Version: %v", err)
	}
	testutil.SettleAnimations(tt)
	if err := tt.Click(i18n.T("work.pocket.confirm_keep_btn")); err != nil {
		t.Fatalf("click %q: %v", i18n.T("work.pocket.confirm_keep_btn"), err)
	}
	waitPocketCond(t, 3*time.Second, "confirmed conflict overwrite saved", func() bool {
		tt.Frame()
		st, outbox := scr.CurrentPocketState()
		return st == PocketStateSaved && outbox == 0 && srv.PocketNoteText(0) == localDraft
	})
}

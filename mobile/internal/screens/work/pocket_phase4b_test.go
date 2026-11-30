package work_test

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/screens/work"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestSyncPocketOutboxPreservesMessagesAndSerializesConcurrentSaves(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = cs.Close() }()

	// Seed an offline chat message in the shared outbox table (P1-1).
	if err := cs.EnqueueOutbox(context.Background(), "chat_msg_preserve", "message.create", "room_1", map[string]any{
		"raw_message": "Never delete me",
		"segments":    []map[string]string{{"type": "text", "content": "Never delete me"}},
	}); err != nil {
		t.Fatalf("EnqueueOutbox message.create: %v", err)
	}

	var online atomic.Bool
	online.Store(false)

	scr := work.New(work.Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   func() bool { return online.Load() },
	})
	defer scr.Close()

	// Rapid concurrent offline edits while disconnected (P1-3).
	for i := 1; i <= 20; i++ {
		scr.SavePocketNoteDraft(fmt.Sprintf("Draft revision %d", i))
	}
	time.Sleep(150 * time.Millisecond)

	// Come back online and race SyncPocketOutbox against final online edits.
	online.Store(true)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_ = scr.SyncPocketOutbox(context.Background())
	}()
	go func() {
		defer wg.Done()
		scr.SavePocketNoteDraft("Final winning pocket note")
	}()
	wg.Wait()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, pending := scr.CurrentPocketState()
		if st == work.PocketStateSaved && pending == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	_ = scr.SyncPocketOutbox(context.Background())

	// P1-1: Verify the queued "message.create" item is STILL intact in outbox_queue!
	remaining, err := cs.ListOutbox(context.Background())
	if err != nil {
		t.Fatalf("ListOutbox: %v", err)
	}
	foundChat := false
	for _, it := range remaining {
		if it.IdempotencyKey == "chat_msg_preserve" && it.Kind == "message.create" {
			foundChat = true
		}
	}
	if !foundChat {
		t.Fatalf("SyncPocketOutbox destroyed queued message.create outbox entry! remaining=%+v", remaining)
	}
}

func TestPocketNoteOptimisticConflictResolution(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = cs.Close() }()

	scr := work.New(work.Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   func() bool { return true },
	})
	defer scr.Close()
	scr.Refresh(context.Background())

	// Simulate Desktop updating today's Pocket Note while mobile holds an older updated_at.
	srv.ForceBumpTodayPocketNote("Desktop updated version")

	// Mobile saves -> server returns 409 POCKET_NOTE_CONFLICT -> PocketStateConflict!
	scr.SavePocketNoteDraft("Mobile edited version")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, _ := scr.CurrentPocketState()
		if st == work.PocketStateConflict {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, _ := scr.CurrentPocketState(); st != work.PocketStateConflict {
		t.Fatalf("expected PocketStateConflict on stale expected_updated_at, got %v", st)
	}

	// Render Pocket tab and verify conflict resolution controls ("Reload Latest" / "Keep My Version").
	scr.SelectSegment(work.SegmentPocket)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()
	if !tt.HasText("Reload Latest") || !tt.HasText("Keep My Version") {
		t.Fatalf("expected conflict banner controls, texts=%v", tt.Texts())
	}

	// Clicking "Keep My Version" overwrites cleanly without expected_updated_at and transitions to Saved.
	if err := tt.Click("Keep My Version"); err != nil {
		t.Fatalf("click Keep My Version: %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		st, pending := scr.CurrentPocketState()
		if st == work.PocketStateSaved && pending == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, pending := scr.CurrentPocketState(); st != work.PocketStateSaved || pending != 0 {
		t.Fatalf("expected PocketStateSaved with 0 pending after Keep My Version, got state=%v pending=%d", st, pending)
	}
}

func TestPocketNoteConflictSurvivesRefreshAndReloadLatest(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = cs.Close() }()

	scr := work.New(work.Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   func() bool { return true },
	})
	defer scr.Close()
	scr.Refresh(context.Background())

	srv.ForceBumpTodayPocketNote("Desktop version T2")
	scr.SavePocketNoteDraft("My unsaved mobile edit")

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st, _ := scr.CurrentPocketState(); st == work.PocketStateConflict {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, _ := scr.CurrentPocketState(); st != work.PocketStateConflict {
		t.Fatalf("expected PocketStateConflict, got %v", st)
	}

	scr.SelectSegment(work.SegmentPocket)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Retry Sync must not be shown while in Conflict state.
	if tt.HasText("Retry Sync") {
		t.Fatalf("Retry Sync must be hidden during PocketStateConflict, texts=%v", tt.Texts())
	}
	if !tt.HasText("Reload Latest") || !tt.HasText("Keep My Version") {
		t.Fatalf("expected conflict actions, texts=%v", tt.Texts())
	}

	// Path A: Refresh() and SyncPocketOutbox() must NOT clear conflict, editor draft, or SQLite cache.
	if syncErr := scr.SyncPocketOutbox(context.Background()); syncErr == nil {
		t.Fatal("expected SyncPocketOutbox to refuse clearing an active conflict")
	}
	scr.Refresh(context.Background())
	tt.Frame()

	if st, pending := scr.CurrentPocketState(); st != work.PocketStateConflict || pending != 1 {
		t.Fatalf("Refresh clobbered conflict state: state=%v pending=%d", st, pending)
	}
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "My unsaved mobile edit" {
		t.Fatalf("Refresh destroyed unsaved mobile edit: ok=%v value=%q", ok, info.Value)
	}
	cachedNotes, err := cs.ListPocketNotes(context.Background(), srv.TenantID)
	if err != nil || len(cachedNotes) == 0 || cachedNotes[0].Body != "My unsaved mobile edit" {
		t.Fatalf("Refresh overwrote SQLite draft cache: %+v (%v)", cachedNotes, err)
	}
	if srv.PocketNotes[0].Text != "Desktop version T2" {
		t.Fatalf("server text changed unexpectedly: %q", srv.PocketNotes[0].Text)
	}

	// Clicking "Reload Latest" explicitly resolves conflict with Desktop's text and updates SQLite cache.
	if err := tt.Click("Reload Latest"); err != nil {
		t.Fatalf("click Reload Latest: %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		st, pending := scr.CurrentPocketState()
		if st == work.PocketStateSaved && pending == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	tt.Frame()
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "Desktop version T2" {
		t.Fatalf("Reload Latest did not load server text: ok=%v value=%q", ok, info.Value)
	}
	cachedNotes, _ = cs.ListPocketNotes(context.Background(), srv.TenantID)
	if len(cachedNotes) == 0 || cachedNotes[0].Body != "Desktop version T2" {
		t.Fatalf("Reload Latest did not update SQLite cache: %+v", cachedNotes)
	}
}

func TestPocketNoteRestartedOfflineConflictPreservesDraftForKeepMine(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = cs.Close() }()

	var online atomic.Bool
	online.Store(true)

	// Session 1: sync initial T1, go offline, save critical offline draft, then close (app restart).
	scr1 := work.New(work.Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   online.Load,
	})
	scr1.Refresh(context.Background())

	online.Store(false)
	scr1.SavePocketNoteDraft("CRITICAL OFFLINE DRAFT")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, pending := scr1.CurrentPocketState()
		if st == work.PocketStateSavedOffline && pending == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	scr1.Close()

	// Desktop edits while mobile is closed.
	srv.ForceBumpTodayPocketNote("Desktop version T2")

	// Session 2 (Path B): app restarts, comes online, and Refresh() runs before first UI frame.
	online.Store(true)
	scr2 := work.New(work.Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   online.Load,
	})
	defer scr2.Close()

	scr2.Refresh(context.Background())

	scr2.SelectSegment(work.SegmentPocket)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr2.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if st, pending := scr2.CurrentPocketState(); st != work.PocketStateConflict || pending != 1 {
		t.Fatalf("expected conflict with 1 pending outbox item after restart reconnect, got state=%v pending=%d", st, pending)
	}
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "CRITICAL OFFLINE DRAFT" {
		t.Fatalf("Path B regression: Refresh overwrote restarted offline draft: ok=%v value=%q", ok, info.Value)
	}

	// Clicking "Keep My Version" must persist the offline draft, NOT Desktop's text.
	if err := tt.Click("Keep My Version"); err != nil {
		t.Fatalf("click Keep My Version: %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		st, pending := scr2.CurrentPocketState()
		if st == work.PocketStateSaved && pending == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if srv.PocketNotes[0].Text != "CRITICAL OFFLINE DRAFT" {
		t.Fatalf("Keep My Version saved wrong text: got %q, want %q", srv.PocketNotes[0].Text, "CRITICAL OFFLINE DRAFT")
	}
}

func TestPocketNoteConflictRefreshDoesNotClobberDesktopOnNextKeystroke(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = cs.Close() }()

	var online atomic.Bool
	online.Store(true)

	scr := work.New(work.Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   online.Load,
	})
	defer scr.Close()
	scr.Refresh(context.Background())

	// Go offline, draft edit, Desktop updates T2, come online and Refresh -> 409 conflict.
	online.Store(false)
	scr.SavePocketNoteDraft("Offline edit")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, pending := scr.CurrentPocketState()
		if st == work.PocketStateSavedOffline && pending == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	srv.ForceBumpTodayPocketNote("Desktop critical edit T2")

	online.Store(true)
	scr.Refresh(context.Background())
	if st, _ := scr.CurrentPocketState(); st != work.PocketStateConflict {
		t.Fatalf("expected PocketStateConflict after reconnect Refresh, got %v", st)
	}

	// Path C: typing another keystroke must STILL send stale T1 precondition and MUST NOT clobber Desktop T2.
	scr.SavePocketNoteDraft("Offline edit!")
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st, _ := scr.CurrentPocketState(); st == work.PocketStateConflict {
			// Ensure the worker actually ran the PUT for the new edit.
			if outbox, err := cs.ListOutbox(context.Background()); err == nil && len(outbox) == 1 &&
				outbox[0].Kind == "pocket_note.put" && len(outbox[0].PayloadJSON) > 0 &&
				containsSubstr(outbox[0].PayloadJSON, "Offline edit!") {
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, _ := scr.CurrentPocketState(); st != work.PocketStateConflict {
		t.Fatalf("Path C regression: typing in conflicted editor cleared conflict (state=%v)", st)
	}
	if srv.PocketNotes[0].Text != "Desktop critical edit T2" {
		t.Fatalf("Path C regression: typing in conflicted editor clobbered Desktop: server=%q", srv.PocketNotes[0].Text)
	}
}

func TestPocketNoteEmptyDayPreconditionDetectsConcurrentCreate(t *testing.T) {
	srv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	// Remove today's note so the day starts empty on the server.
	srv.PocketNotes = srv.PocketNotes[1:]

	cl, err := srv.NewClient()
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	cs, err := cache.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer func() { _ = cs.Close() }()

	scr := work.New(work.Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: srv.TenantID,
		Online:   func() bool { return true },
	})
	defer scr.Close()

	// Mobile observes an empty day on Refresh().
	scr.Refresh(context.Background())

	// Desktop concurrently creates today's first note.
	srv.ForceBumpTodayPocketNote("Desktop created today first")

	// Mobile saves its first note with expected_updated_at: "" -> MUST trigger 409 conflict instead of blind overwrite.
	scr.SavePocketNoteDraft("Mobile created today concurrently")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st, _ := scr.CurrentPocketState(); st == work.PocketStateConflict {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, _ := scr.CurrentPocketState(); st != work.PocketStateConflict {
		t.Fatalf("expected PocketStateConflict on empty-day race, got %v", st)
	}
	if srv.PocketNotes[0].Text != "Desktop created today first" {
		t.Fatalf("empty-day save blindly overwrote Desktop's first note: server=%q", srv.PocketNotes[0].Text)
	}
}

func containsSubstr(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

package work_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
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
	_ = scr.ActiveSegment() // drain UI queue so pocketDraft & pocketServerUpdatedAt reflect T1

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

	// Clicking "Keep My Version" opens the confirmation ActionSheet, then overwrites cleanly and transitions to Saved.
	if err := tt.Click("Keep My Version"); err != nil {
		t.Fatalf("click Keep My Version: %v", err)
	}
	testutil.SettleAnimations(tt)
	if err := tt.Click("Overwrite with My Version"); err != nil {
		t.Fatalf("confirm Overwrite with My Version: %v (texts=%v)", err, tt.Texts())
	}
	testutil.SettleAnimations(tt)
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
	_ = scr.ActiveSegment()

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
	if srv.PocketNoteText(0) != "Desktop version T2" {
		t.Fatalf("server text changed unexpectedly: %q", srv.PocketNoteText(0))
	}

	// Clicking "Reload Latest" and confirming explicitly resolves conflict with Desktop's text and updates SQLite cache.
	if err := tt.Click("Reload Latest"); err != nil {
		t.Fatalf("click Reload Latest: %v", err)
	}
	testutil.SettleAnimations(tt)
	if err := tt.Click("Discard Local & Reload"); err != nil {
		t.Fatalf("confirm Discard Local & Reload: %v (texts=%v)", err, tt.Texts())
	}
	testutil.SettleAnimations(tt)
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
	_ = scr1.ActiveSegment()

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

	// Clicking "Keep My Version" and confirming must persist the offline draft, NOT Desktop's text.
	if err := tt.Click("Keep My Version"); err != nil {
		t.Fatalf("click Keep My Version: %v", err)
	}
	testutil.SettleAnimations(tt)
	if err := tt.Click("Overwrite with My Version"); err != nil {
		t.Fatalf("confirm Overwrite with My Version: %v (texts=%v)", err, tt.Texts())
	}
	testutil.SettleAnimations(tt)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		st, pending := scr2.CurrentPocketState()
		if st == work.PocketStateSaved && pending == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if srv.PocketNoteText(0) != "CRITICAL OFFLINE DRAFT" {
		t.Fatalf("Keep My Version saved wrong text: got %q, want %q", srv.PocketNoteText(0), "CRITICAL OFFLINE DRAFT")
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
	_ = scr.ActiveSegment()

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
	if srv.PocketNoteText(0) != "Desktop critical edit T2" {
		t.Fatalf("Path C regression: typing in conflicted editor clobbered Desktop: server=%q", srv.PocketNoteText(0))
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
	_ = scr.ActiveSegment()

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
	if srv.PocketNoteText(0) != "Desktop created today first" {
		t.Fatalf("empty-day save blindly overwrote Desktop's first note: server=%q", srv.PocketNoteText(0))
	}
}

type pocketTestServer struct {
	srv *httptest.Server

	mu         sync.Mutex
	tenantID   string
	today      string
	notes      []api.PocketNoteRecord
	lastPutExp *string
	hasLastPut bool
}

func newPocketTestServer(t *testing.T, today string, initial []api.PocketNoteRecord) (*pocketTestServer, *api.Client) {
	t.Helper()
	ps := &pocketTestServer{
		tenantID: "ten_pocket_test",
		today:    today,
		notes:    append([]api.PocketNoteRecord(nil), initial...),
	}
	ps.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case p == "/v0/tenants/"+ps.tenantID+"/rooms" || p == "/v0/tenants/"+ps.tenantID+"/actors" || p == "/v0/tenants/"+ps.tenantID+"/work-items":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[],"page":{"has_more":false}}`))
		case p == "/v0/tenants/"+ps.tenantID+"/me/pocket-notes" && r.Method == http.MethodGet:
			ps.mu.Lock()
			items := append([]api.PocketNoteRecord(nil), ps.notes...)
			td := ps.today
			ps.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.PocketNoteRecordPage{Today: td, Items: items})
		case p == "/v0/tenants/"+ps.tenantID+"/me/pocket-notes/today" && r.Method == http.MethodPut:
			var req struct {
				Text              string  `json:"text"`
				ExpectedUpdatedAt *string `json:"expected_updated_at"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			ps.mu.Lock()
			defer ps.mu.Unlock()
			ps.hasLastPut = true
			if req.ExpectedUpdatedAt != nil {
				v := *req.ExpectedUpdatedAt
				ps.lastPutExp = &v
			} else {
				ps.lastPutExp = nil
			}
			todayIdx := -1
			for i := range ps.notes {
				if ps.notes[i].Date == ps.today {
					todayIdx = i
					break
				}
			}
			if req.ExpectedUpdatedAt != nil {
				trimmed := strings.TrimSpace(*req.ExpectedUpdatedAt)
				if trimmed == "" {
					if todayIdx >= 0 && ps.notes[todayIdx].Text != "" {
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusConflict)
						_, _ = w.Write([]byte(`{"error":{"code":"POCKET_NOTE_CONFLICT","message":"pocket note already exists for today"}}`))
						return
					}
				} else {
					expTS, err := time.Parse(time.RFC3339Nano, trimmed)
					if err != nil || todayIdx < 0 || !ps.notes[todayIdx].UpdatedAt.Equal(expTS) {
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusConflict)
						_, _ = w.Write([]byte(`{"error":{"code":"POCKET_NOTE_CONFLICT","message":"pocket note updated on another device"}}`))
						return
					}
				}
			}
			now := time.Now().UTC().Truncate(time.Millisecond)
			if req.Text == "" {
				if todayIdx >= 0 {
					ps.notes = append(ps.notes[:todayIdx], ps.notes[todayIdx+1:]...)
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.PocketNoteRecord{Date: ps.today, Text: "", UpdatedAt: now})
				return
			}
			rec := api.PocketNoteRecord{Date: ps.today, Text: req.Text, UpdatedAt: now}
			if todayIdx >= 0 {
				ps.notes[todayIdx] = rec
			} else {
				ps.notes = append([]api.PocketNoteRecord{rec}, ps.notes...)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(rec)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(ps.srv.Close)

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        ps.srv.URL,
		AllowPlainHTTP: true,
		Token:          "tok_pocket_test",
	})
	if err != nil {
		t.Fatalf("api.NewClient: %v", err)
	}
	return ps, cl
}

func (ps *pocketTestServer) setTodayNote(text string, updatedAt time.Time) {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	for i := range ps.notes {
		if ps.notes[i].Date == ps.today {
			if text == "" {
				ps.notes = append(ps.notes[:i], ps.notes[i+1:]...)
				return
			}
			ps.notes[i].Text = text
			ps.notes[i].UpdatedAt = updatedAt
			return
		}
	}
	if text != "" {
		ps.notes = append([]api.PocketNoteRecord{{Date: ps.today, Text: text, UpdatedAt: updatedAt}}, ps.notes...)
	}
}

func (ps *pocketTestServer) todayText() string {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	for _, n := range ps.notes {
		if n.Date == ps.today {
			return n.Text
		}
	}
	return ""
}

func TestPocketNoteEmptyDayRefreshPersistsSQLiteMarkerAcrossOfflineRestart(t *testing.T) {
	today := time.Now().Format("2006-01-02")
	yesterday := time.Now().AddDate(0, 0, -1).Format("2006-01-02")
	ps, cl := newPocketTestServer(t, today, []api.PocketNoteRecord{
		{Date: yesterday, Text: "Yesterday note text", UpdatedAt: time.Now().UTC().Add(-24 * time.Hour).Truncate(time.Millisecond)},
	})

	dbPath := filepath.Join(t.TempDir(), "pocket_empty_restart.db")
	var online atomic.Bool
	online.Store(true)

	// Session 1: observe an empty today via Refresh(), then close (app exits).
	cs1, err := cache.Open(context.Background(), dbPath)
	if err != nil {
		t.Fatalf("cache.Open session 1: %v", err)
	}
	scr1 := work.New(work.Deps{
		Client:   cl,
		Cache:    cs1,
		TenantID: ps.tenantID,
		Online:   online.Load,
	})
	scr1.Refresh(context.Background())
	_ = scr1.ActiveSegment()

	cached1, err := cs1.ListPocketNotes(context.Background(), ps.tenantID)
	if err != nil {
		t.Fatalf("ListPocketNotes session 1: %v", err)
	}
	foundEmptyToday := false
	for _, n := range cached1 {
		if n.NoteDate == today && n.Body == "" {
			foundEmptyToday = true
		}
	}
	if !foundEmptyToday {
		t.Fatalf("empty-day Refresh did not persist empty today row to SQLite: %+v", cached1)
	}
	scr1.Close()
	_ = cs1.Close()

	// Session 2: app restarts while offline.
	online.Store(false)
	cs2, err := cache.Open(context.Background(), dbPath)
	if err != nil {
		t.Fatalf("cache.Open session 2: %v", err)
	}
	defer func() { _ = cs2.Close() }()

	scr2 := work.New(work.Deps{
		Client:   cl,
		Cache:    cs2,
		TenantID: ps.tenantID,
		Online:   online.Load,
	})
	defer scr2.Close()

	scr2.SelectSegment(work.SegmentPocket)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr2.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Today's editor must start empty (never prefilled with yesterday's note).
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "" {
		t.Fatalf("offline restart loaded wrong draft for empty today: ok=%v value=%q", ok, info.Value)
	}

	// User drafts today's note offline; outbox must carry expected_updated_at:"".
	scr2.SavePocketNoteDraft("Mobile offline first note")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st, pending := scr2.CurrentPocketState(); st == work.PocketStateSavedOffline && pending == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, pending := scr2.CurrentPocketState(); st != work.PocketStateSavedOffline || pending != 1 {
		t.Fatalf("expected saved_offline with pending=1, got state=%v pending=%d", st, pending)
	}

	// Desktop concurrently creates today's note while Mobile is offline.
	ps.setTodayNote("Desktop created today first", time.Now().UTC().Add(5*time.Second).Truncate(time.Millisecond))

	// Mobile reconnects and runs Refresh() -> must detect 409 conflict instead of blindly clobbering Desktop.
	online.Store(true)
	scr2.Refresh(context.Background())
	tt.Frame()

	if st, pending := scr2.CurrentPocketState(); st != work.PocketStateConflict || pending != 1 {
		t.Fatalf("empty-day offline restart failed to detect Desktop create conflict: state=%v pending=%d", st, pending)
	}
	if got := ps.todayText(); got != "Desktop created today first" {
		t.Fatalf("empty-day offline restart clobbered Desktop's note: server=%q", got)
	}
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "Mobile offline first note" {
		t.Fatalf("conflict lost mobile offline draft: ok=%v value=%q", ok, info.Value)
	}
}

func TestPocketNoteDesktopClearTodayDoesNotResurrectAfterOfflineRestart(t *testing.T) {
	today := time.Now().Format("2006-01-02")
	yesterday := time.Now().AddDate(0, 0, -1).Format("2006-01-02")
	t1 := time.Now().UTC().Truncate(time.Millisecond)
	ps, cl := newPocketTestServer(t, today, []api.PocketNoteRecord{
		{Date: today, Text: "Old note before Desktop clear", UpdatedAt: t1},
		{Date: yesterday, Text: "Yesterday note text", UpdatedAt: t1.Add(-24 * time.Hour)},
	})

	dbPath := filepath.Join(t.TempDir(), "pocket_clear_restart.db")
	var online atomic.Bool
	online.Store(true)

	// Session 1: cache today's note, then Desktop clears today and Mobile refreshes.
	cs1, err := cache.Open(context.Background(), dbPath)
	if err != nil {
		t.Fatalf("cache.Open session 1: %v", err)
	}
	scr1 := work.New(work.Deps{
		Client:   cl,
		Cache:    cs1,
		TenantID: ps.tenantID,
		Online:   online.Load,
	})
	scr1.Refresh(context.Background())
	_ = scr1.ActiveSegment()

	ps.setTodayNote("", time.Time{})
	scr1.Refresh(context.Background())
	_ = scr1.ActiveSegment()
	scr1.Close()
	_ = cs1.Close()

	// Session 2: restart offline -> cleared today note must NOT resurrect.
	online.Store(false)
	cs2, err := cache.Open(context.Background(), dbPath)
	if err != nil {
		t.Fatalf("cache.Open session 2: %v", err)
	}
	defer func() { _ = cs2.Close() }()

	scr2 := work.New(work.Deps{
		Client:   cl,
		Cache:    cs2,
		TenantID: ps.tenantID,
		Online:   online.Load,
	})
	defer scr2.Close()

	scr2.SelectSegment(work.SegmentPocket)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr2.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "" {
		t.Fatalf("offline restart resurrected deleted today note or loaded past day: ok=%v value=%q", ok, info.Value)
	}
}

func TestPocketNoteRefreshDoesNotAdvanceServerUpdatedAtBeforeUIDrain(t *testing.T) {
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

	scr.SelectSegment(work.SegmentPocket)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])

	// Step 1: Initial Refresh + UI drain loads T1 into pocketDraft and pocketServerUpdatedAt.
	scr.Refresh(context.Background())
	tt.Frame()
	initialDraft := "Verify offline Pocket Note outbox drain on reconnect."
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != initialDraft {
		t.Fatalf("expected initial T1 draft in editor, ok=%v value=%q", ok, info.Value)
	}

	// Step 2: Desktop updates today's note to T2; Refresh runs in background,
	// but the UI thread has NOT drained Refresh's enqueueUI closure yet.
	srv.ForceBumpTodayPocketNote("Desktop T2 update")
	scr.Refresh(context.Background())

	// Step 3: Before View() drains Refresh's queued draft switch, user saves an edit based on T1.
	// pocketServerUpdatedAt must STILL be T1 so TeamHub returns 409 instead of clobbering Desktop T2.
	scr.SavePocketNoteDraft("Initial T1 + mobile racing edit")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st, pending := scr.CurrentPocketState(); st == work.PocketStateConflict && pending == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, pending := scr.CurrentPocketState(); st != work.PocketStateConflict || pending != 1 {
		t.Fatalf("pre-UI-drain Refresh race failed to trigger conflict: state=%v pending=%d", st, pending)
	}
	if srv.PocketNoteText(0) != "Desktop T2 update" {
		t.Fatalf("pre-UI-drain Refresh race clobbered Desktop T2: server=%q", srv.PocketNoteText(0))
	}

	// Step 4: Draining UI now must keep the user's dirty draft and conflict banner intact.
	tt.Frame()
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "Initial T1 + mobile racing edit" {
		t.Fatalf("UI drain clobbered dirty draft after pre-drain Refresh race: ok=%v value=%q", ok, info.Value)
	}
	if !tt.HasText("Reload Latest") || !tt.HasText("Keep My Version") {
		t.Fatalf("expected conflict banner actions after UI drain, texts=%v", tt.Texts())
	}

	// Step 5: Once the user reloads (confirming the conflict ActionSheet) and a subsequent Refresh IS drained into UI, saving succeeds cleanly.
	if err := tt.Click("Reload Latest"); err != nil {
		t.Fatalf("click Reload Latest: %v", err)
	}
	testutil.SettleAnimations(tt)
	if err := tt.Click("Discard Local & Reload"); err != nil {
		t.Fatalf("confirm Discard Local & Reload: %v (texts=%v)", err, tt.Texts())
	}
	testutil.SettleAnimations(tt)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if st, pending := scr.CurrentPocketState(); st == work.PocketStateSaved && pending == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Step 6: Stale Refresh queued before a succeeding local save must not regress pocketServerUpdatedAt
	// when the UI later drains the stale Refresh closure.
	scr.Refresh(context.Background()) // fetches T2, not yet drained
	scr.SavePocketNoteDraft("Mobile edit on T2 -> T3")
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st, pending := scr.CurrentPocketState(); st == work.PocketStateSaved && pending == 0 && srv.PocketNoteText(0) == "Mobile edit on T2 -> T3" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	// Drain both stale Refresh(T2) and Save(T3) closures on UI thread.
	tt.Frame()
	if info, ok := tt.Access("Today Pocket Note"); !ok || info.Value != "Mobile edit on T2 -> T3" {
		t.Fatalf("stale Refresh closure overwrote completed local save draft: ok=%v value=%q", ok, info.Value)
	}
	// Next edit must use T3 (not regressed T2) and save cleanly without false 409.
	scr.SavePocketNoteDraft("Mobile follow-up on T3 -> T4")
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if st, pending := scr.CurrentPocketState(); st == work.PocketStateSaved && pending == 0 && srv.PocketNoteText(0) == "Mobile follow-up on T3 -> T4" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st, pending := scr.CurrentPocketState(); st != work.PocketStateSaved || pending != 0 {
		t.Fatalf("stale Refresh closure regressed pocketServerUpdatedAt: state=%v pending=%d server=%q", st, pending, srv.PocketNoteText(0))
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

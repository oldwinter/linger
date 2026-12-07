package rooms

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func newArchiveFakeServer(t *testing.T) *testutil.FakeServer {
	t.Helper()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	t.Cleanup(srv.Close)
	return srv
}

func newArchiveTestStore(t *testing.T, srv *testutil.FakeServer) *state.AppStore {
	t.Helper()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(func() { store.Disconnect() })
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	return store
}

func TestIsArchivableRoomRules(t *testing.T) {
	tr, fa := true, false
	if !api.IsArchivableRoom("room", nil) {
		t.Fatal("expected group room ('room') to be archivable")
	}
	if !api.IsArchivableRoom("group", nil) {
		t.Fatal("expected legacy group alias ('group') to be archivable")
	}
	if !api.IsArchivableRoom("direct", &fa) {
		t.Fatal("expected inactive direct room to be archivable")
	}
	if api.IsArchivableRoom("direct", &tr) {
		t.Fatal("expected active direct room NOT to be archivable")
	}
	if api.IsArchivableRoom("direct", nil) {
		t.Fatal("expected direct room without direct_peer_active=false NOT to be archivable")
	}
	if api.IsArchivableRoom("thread", nil) {
		t.Fatal("expected thread NOT to be archivable")
	}
}

func TestPartitionArchivedRoomsAndUnreadExclusion(t *testing.T) {
	oldAt := time.Date(2026, 10, 1, 8, 0, 0, 0, time.UTC)
	newAt := time.Date(2026, 10, 5, 8, 0, 0, 0, time.UTC)
	parentID := "r_arch_new"
	items := []api.RoomListItem{
		{ID: "r_active", Kind: "room", Name: "Active", UnreadMessageCount: 3},
		{ID: "r_arch_old", Kind: "room", Name: "Old Archived", ArchivedAt: &oldAt, UnreadMessageCount: 9},
		{ID: "r_arch_new", Kind: "room", Name: "New Archived", ArchivedAt: &newAt, UnreadMessageCount: 4},
		{ID: "r_thread", Kind: "thread", Name: "Thread", ParentRoomID: &parentID, UnreadMessageCount: 2},
	}

	active, archived := state.PartitionArchivedRooms(items)
	if len(active) != 1 || active[0].ID != "r_active" {
		t.Fatalf("unexpected active rooms: %+v", active)
	}
	if len(archived) != 2 || archived[0].ID != "r_arch_new" || archived[1].ID != "r_arch_old" {
		t.Fatalf("expected newest archived first, got: %+v", archived)
	}
	if got := countUnreadRooms(items); got != 1 {
		t.Fatalf("countUnreadRooms = %d, want 1 (archived excluded)", got)
	}
	sections := state.BuildRoomSections(state.RoomSectionBuildParams{Rooms: items})
	for _, sec := range sections {
		for _, rm := range sec.Rooms {
			if rm.ArchivedAt != nil {
				t.Fatalf("archived room %s leaked into active section %s", rm.ID, sec.ID)
			}
		}
	}
}

func TestStoreSetRoomArchiveSyncsThreadsAndSkipsMarkAllRead(t *testing.T) {
	srv := newArchiveFakeServer(t)
	var readStateMu sync.Mutex
	var readStateCalls []string
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/read-state") {
			readStateMu.Lock()
			readStateCalls = append(readStateCalls, r.URL.Path)
			readStateMu.Unlock()
		}
		return false
	})

	parentID := srv.Rooms[0].ID
	srv.Rooms[0].UnreadMessageCount = 7
	srv.Rooms[0].UnreadMentionCount = 2
	srv.Rooms = append(srv.Rooms, api.RoomListItem{
		ID:                 "thread_child_1",
		TenantID:           srv.TenantID,
		Kind:               "thread",
		Name:               "Child Thread",
		ParentRoomID:       &parentID,
		UnreadMessageCount: 3,
		UnreadMentionCount: 1,
		LatestRoomSeq:      5,
	})

	store := newArchiveTestStore(t, srv)

	updated, err := store.SetRoomArchive(context.Background(), parentID, true)
	if err != nil {
		t.Fatalf("SetRoomArchive(true): %v", err)
	}
	if updated.ArchivedAt == nil {
		t.Fatal("expected ArchivedAt to be populated after archive")
	}

	snap := store.Snapshot()
	for _, rm := range snap.Rooms {
		if rm.ID == parentID || rm.ID == "thread_child_1" {
			if rm.ArchivedAt == nil {
				t.Fatalf("expected %s to have ArchivedAt set", rm.ID)
			}
			if rm.UnreadMessageCount != 0 || rm.UnreadMentionCount != 0 {
				t.Fatalf("expected %s unread counts zeroed, got msg=%d mention=%d", rm.ID, rm.UnreadMessageCount, rm.UnreadMentionCount)
			}
		}
	}

	// MarkAllRoomsRead must not touch archived rooms.
	readStateMu.Lock()
	readStateCalls = nil
	readStateMu.Unlock()
	if err := store.MarkAllRoomsRead(context.Background()); err != nil {
		t.Fatalf("MarkAllRoomsRead: %v", err)
	}
	readStateMu.Lock()
	callsSnap := append([]string(nil), readStateCalls...)
	readStateMu.Unlock()
	for _, p := range callsSnap {
		if p == "/v0/rooms/"+parentID+"/read-state" || p == "/v0/rooms/thread_child_1/read-state" {
			t.Fatalf("MarkAllRoomsRead unexpectedly called for archived room: %s", p)
		}
	}

	// Restore clears ArchivedAt on both parent Room and child Thread.
	restored, err := store.SetRoomArchive(context.Background(), parentID, false)
	if err != nil {
		t.Fatalf("SetRoomArchive(false): %v", err)
	}
	if restored.ArchivedAt != nil {
		t.Fatalf("expected restored ArchivedAt=nil, got %v", restored.ArchivedAt)
	}
	for _, rm := range store.Snapshot().Rooms {
		if (rm.ID == parentID || rm.ID == "thread_child_1") && rm.ArchivedAt != nil {
			t.Fatalf("expected %s ArchivedAt cleared after restore", rm.ID)
		}
	}
}

func TestRoomListArchivedSectionCollapsedByDefaultAndRestores(t *testing.T) {
	srv := newArchiveFakeServer(t)
	oldAt := time.Now().Add(-2 * time.Hour).UTC()
	owner := srv.Rooms[0].CreatedBy
	srv.Rooms = append(srv.Rooms, api.RoomListItem{
		ID:                 "room_archived_1",
		TenantID:           srv.TenantID,
		Kind:               "room",
		Name:               "Retro 2025",
		CreatedBy:          owner,
		ArchivedAt:         &oldAt,
		UnreadMessageCount: 5,
		CreatedAt:          oldAt,
		UpdatedAt:          oldAt,
	})

	store := newArchiveTestStore(t, srv)
	ctl := NewController(store, NavigationHooks{})
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		store.DrainUI()
		c.SetTheme(theme.TownLight())
		ctl.viewRoomList(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	toggleLabel := i18n.Tf("rooms.archived_section_toggle", map[string]any{"count": 1})
	if !tt.HasText(toggleLabel) {
		t.Fatalf("expected archived section toggle %q, texts=%v", toggleLabel, tt.Texts())
	}
	if tt.HasText("Retro 2025") {
		t.Fatal("archived room should be hidden while section is default-collapsed")
	}

	if err := tt.Click(toggleLabel); err != nil {
		t.Fatalf("expand archived section: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Retro 2025") {
		t.Fatalf("expected Retro 2025 visible after expanding, texts=%v", tt.Texts())
	}

	if err := tt.Click(i18n.T("rooms.action.restore")); err != nil {
		t.Fatalf("click Restore: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		rm := findRoomByID(store.Snapshot(), "room_archived_1")
		if rm != nil && rm.ArchivedAt == nil {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if rm := findRoomByID(store.Snapshot(), "room_archived_1"); rm == nil || rm.ArchivedAt != nil {
		t.Fatalf("expected room_archived_1 restored, got %+v", rm)
	}
}

func TestChatArchivedBannerOwnerVsMember(t *testing.T) {
	srv := newArchiveFakeServer(t)
	now := time.Now().UTC()
	owner := srv.Rooms[0].CreatedBy
	srv.Rooms = append(srv.Rooms,
		api.RoomListItem{
			ID:         "room_arch_owned",
			TenantID:   srv.TenantID,
			Kind:       "room",
			Name:       "Owned Archive",
			CreatedBy:  owner,
			ArchivedAt: &now,
			CreatedAt:  now,
			UpdatedAt:  now,
		},
		api.RoomListItem{
			ID:         "room_arch_other",
			TenantID:   srv.TenantID,
			Kind:       "room",
			Name:       "Member Archive",
			CreatedBy:  api.ActorRef{ID: "actor_someone_else", Kind: "human", DisplayName: "Someone Else"},
			ArchivedAt: &now,
			CreatedAt:  now,
			UpdatedAt:  now,
		},
	)
	store := newArchiveTestStore(t, srv)
	ctl := NewController(store, NavigationHooks{})

	activeID := "room_arch_owned"
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		store.DrainUI()
		c.SetTheme(theme.TownLight())
		ctl.viewChatPane(c, store.Snapshot(), activeID, "", false, true)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if !tt.HasText(i18n.T("chat.archived_banner_owner")) {
		t.Fatalf("expected owner archived banner, texts=%v", tt.Texts())
	}
	if !tt.HasText(i18n.T("chat.restore_room_btn")) {
		t.Fatalf("expected Restore Room button for owner, texts=%v", tt.Texts())
	}

	activeID = "room_arch_other"
	tt.Frame()
	if !tt.HasText(i18n.T("chat.archived_banner_member")) {
		t.Fatalf("expected member read-only archived banner, texts=%v", tt.Texts())
	}
	if tt.HasText(i18n.T("chat.restore_room_btn")) {
		t.Fatal("non-owner must NOT see Restore Room button")
	}
}

func TestInspectorArchiveInsteadAvoidsDelete(t *testing.T) {
	srv := newArchiveFakeServer(t)
	var deleteCalls atomic.Int32
	var archiveCalls atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodDelete && r.URL.Path == "/v0/rooms/room_general" {
			deleteCalls.Add(1)
			return false
		}
		if r.Method == http.MethodPut && r.URL.Path == "/v0/rooms/room_general/archive" {
			var body struct {
				Archived bool `json:"archived"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Archived {
				archiveCalls.Add(1)
			}
			now := time.Now().UTC()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Room{
				ID:         "room_general",
				TenantID:   srv.TenantID,
				Kind:       "room",
				Name:       srv.Rooms[0].Name,
				CreatedBy:  srv.Rooms[0].CreatedBy,
				ArchivedAt: &now,
				UpdatedAt:  now,
			})
			return true
		}
		return false
	})

	store := newArchiveTestStore(t, srv)
	ctl := NewController(store, NavigationHooks{})
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		store.DrainUI()
		c.SetTheme(theme.TownLight())
		ctl.viewInspectorSheet(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])

	ctl.openInspector("room_general", store.Snapshot())
	settleInspector(tt)

	if err := tt.Click(i18n.T("inspector.delete_btn")); err != nil {
		t.Fatalf("click Delete Room: %v (texts=%v)", err, tt.Texts())
	}
	settleInspector(tt)
	if !tt.HasText(i18n.T("inspector.archive_instead_btn")) {
		t.Fatalf("expected Archive instead option inside delete confirmation, texts=%v", tt.Texts())
	}
	if err := tt.Click(i18n.T("inspector.archive_instead_btn")); err != nil {
		t.Fatalf("click Archive instead: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if archiveCalls.Load() > 0 && !ctl.inspectorOpen {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if archiveCalls.Load() != 1 {
		t.Fatalf("expected 1 archive call, got %d", archiveCalls.Load())
	}
	if deleteCalls.Load() != 0 {
		t.Fatalf("expected 0 delete calls when choosing Archive instead, got %d", deleteCalls.Load())
	}
}

package state

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestHelpersOfflineOutboxQuarantinedWhenArchivedRemotelyAndNeverReplayedOnRestore(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	var roomArchived atomic.Bool
	var deliveredCount atomic.Int32
	var mu sync.Mutex
	var deliveredBodies []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages") {
			if roomArchived.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":{"code":"ROOM_ARCHIVED","message":"Room is archived"}}`))
				return
			}
			deliveredCount.Add(1)
			mu.Lock()
			deliveredBodies = append(deliveredBodies, r.URL.Path)
			mu.Unlock()
		}
		r.Header.Set("Authorization", "Bearer "+f.ValidToken)
		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	store := NewAppStore(Options{
		ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(ctx, srv.URL, f.ValidToken, "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	snap := store.Snapshot()
	if len(snap.Rooms) == 0 {
		t.Fatal("expected seeded rooms")
	}
	targetRoom := snap.Rooms[0].ID

	// Phone goes offline and queues a message before desktop archives the room/helper.
	store.SetOnline(false)
	if _, err := store.SendMessage(ctx, targetRoom, "Do not send after archive", nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}
	queued, err := store.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(queued) != 1 {
		t.Fatalf("expected 1 queued offline message, got %d err=%v", len(queued), err)
	}

	// Desktop archives the target remotely while phone is still offline.
	roomArchived.Store(true)

	// Phone reconnects -> drain encounters ROOM_ARCHIVED, quarantines draft, removes from outbox.
	store.SetOnline(true)
	if _, err := store.DrainMessageOutbox(ctx); err == nil {
		// DrainMessageOutbox returns the permanent error from the quarantined item.
		// Verify state directly below regardless of error propagation.
	}

	remaining, err := store.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(remaining) != 0 {
		t.Fatalf("archived outbox item must be permanently removed, remaining=%d err=%v", len(remaining), err)
	}
	if deliveredCount.Load() != 0 {
		t.Fatalf("expected 0 delivered messages while archived, got %d", deliveredCount.Load())
	}

	drafts := store.HelperRecoveredDrafts()
	if len(drafts) != 1 || drafts[0].Text != "Do not send after archive" || drafts[0].ReasonCode != "room_archived" {
		t.Fatalf("expected quarantined recovered draft, got %+v", drafts)
	}

	// Now desktop restores the target! Re-draining outbox MUST NOT replay the pre-archive message.
	roomArchived.Store(false)
	sent, err := store.DrainMessageOutbox(ctx)
	if err != nil || sent != 0 || deliveredCount.Load() != 0 {
		t.Fatalf("restore must never replay pre-archive queued message: sent=%d delivered=%d err=%v", sent, deliveredCount.Load(), err)
	}

	// User can dismiss the recovered draft once reviewed.
	if err := store.DismissHelperRecoveredDraft(ctx, drafts[0].ID); err != nil {
		t.Fatalf("DismissHelperRecoveredDraft: %v", err)
	}
	if got := store.HelperRecoveredDrafts(); len(got) != 0 {
		t.Fatalf("expected recovered draft dismissed, got %+v", got)
	}
}

func TestHelpersSendRejectedImmediatelyWhenLocallyArchived(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "cache.sqlite"))
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer cs.Close()

	store, _ := newTestStore(nil)
	now := time.Now().UTC()
	store.cacheStore = cs
	store.tenantID = "ten_1"
	store.online = false
	store.rooms = []api.RoomListItem{
		{ID: "room_arch", TenantID: "ten_1", Name: "Old Goal", Kind: "direct", ArchivedAt: &now},
	}

	if _, err := store.SendMessage(ctx, "room_arch", "Should not queue", nil, nil); err == nil {
		t.Fatal("expected archived room send to fail closed even offline")
	}
	rows, err := cs.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 0 {
		t.Fatalf("archived target must never enqueue into outbox, got %d err=%v", len(rows), err)
	}
}

func TestHelpersOutboxSkipsOtherTenantMessages(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	store := NewAppStore(Options{
		ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(ctx, f.URL, f.ValidToken, "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	cs := store.Cache()
	foreign := messageOutboxPayload{
		CreateMessageRequest: api.CreateMessageRequest{
			RawMessage: "Foreign tenant message",
			Segments:   []api.MessageSegment{{Type: "text", Content: "Foreign tenant message"}},
		},
		TenantID: "ten_foreign",
		HelperID: "h_foreign",
	}
	if err := cs.EnqueueOutbox(ctx, "ikey_foreign", "message.create", "room_foreign", foreign); err != nil {
		t.Fatalf("EnqueueOutbox: %v", err)
	}

	sent, err := store.DrainMessageOutbox(ctx)
	if err != nil || sent != 0 {
		t.Fatalf("expected foreign tenant item skipped, sent=%d err=%v", sent, err)
	}
	rows, err := cs.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 || rows[0].Attempts != 0 {
		t.Fatalf("foreign tenant outbox item was touched: %+v err=%v", rows, err)
	}
}

func TestHelpersHostSwitchIsolatesStateAndCache(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f1, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f1.Close()
	f1.SeedAllFixtures()

	f2, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f2.Close()
	f2.SeedAllFixtures()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	if err := cfg.UpsertHost(config.HostProfile{
		ID:             "host_a",
		Name:           "Mac A",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     f1.URL,
		AllowPlainHTTP: true,
		TenantID:       f1.TenantID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SaveSecret("host_a", f1.ValidToken); err != nil {
		t.Fatal(err)
	}
	if err := cfg.UpsertHost(config.HostProfile{
		ID:             "host_b",
		Name:           "Mac B",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     f2.URL,
		AllowPlainHTTP: true,
		TenantID:       f2.TenantID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SaveSecret("host_b", f2.ValidToken); err != nil {
		t.Fatal(err)
	}

	store := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
	defer store.Close()

	if err := store.ConnectHost(ctx, "host_a"); err != nil {
		t.Fatalf("ConnectHost host_a: %v", err)
	}
	store.QuarantineArchivedOutboxDraft(ctx, f1.TenantID, "h_a", "room_a", "ikey_a", "Host A draft", "helper_archived")
	if len(store.HelperRecoveredDrafts()) != 1 {
		t.Fatalf("expected 1 draft on host_a")
	}

	// Switch to host_b: host_a drafts must NOT leak into host_b!
	if err := store.ConnectHost(ctx, "host_b"); err != nil {
		t.Fatalf("ConnectHost host_b: %v", err)
	}
	if got := store.HelperRecoveredDrafts(); len(got) != 0 {
		t.Fatalf("host_a drafts leaked into host_b: %+v", got)
	}

	// Switch back to host_a: host_a draft is hydrated cleanly from host_a SQLite cache.
	if err := store.ConnectHost(ctx, "host_a"); err != nil {
		t.Fatalf("ConnectHost back to host_a: %v", err)
	}
	gotA := store.HelperRecoveredDrafts()
	if len(gotA) != 1 || gotA[0].Text != "Host A draft" {
		t.Fatalf("host_a draft failed to rehydrate after switch: %+v", gotA)
	}
}

func TestBeginHelperRestoreSingleFlightPreventsDuplicateExecution(t *testing.T) {
	t.Parallel()
	store, _ := newTestStore(nil)
	if !store.BeginHelperRestore("h_1") {
		t.Fatal("first BeginHelperRestore should succeed")
	}
	if store.BeginHelperRestore("h_1") {
		t.Fatal("concurrent BeginHelperRestore for same helper must fail")
	}
	if !store.BeginHelperRestore("h_2") {
		t.Fatal("different helper should not be blocked")
	}
	store.EndHelperRestore("h_1")
	if !store.BeginHelperRestore("h_1") {
		t.Fatal("BeginHelperRestore should succeed after EndHelperRestore")
	}
	store.EndHelperRestore("h_1")
	store.EndHelperRestore("h_2")
}

func TestProjectHelpersFromRawMapsRealDataWithoutFakeItems(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	roomID := "room_dm_1"
	agentID := "agt_1"
	agents := []api.TenantAgent{
		{
			Actor:       api.Actor{ID: agentID, TenantID: "ten_1", Kind: "agent", DisplayName: "Home Organizer"},
			AgentType:   "specialist",
			Description: "Help coordinate home checklist",
			UpdatedAt:   now,
		},
	}
	rooms := []api.RoomListItem{
		{
			ID:         roomID,
			TenantID:   "ten_1",
			Kind:       "direct",
			Name:       "Home Organizer",
			DirectPeer: &api.ActorRef{ID: agentID, Kind: "agent", DisplayName: "Home Organizer"},
			UpdatedAt:  now,
		},
		{
			ID:       "room_grp_1",
			TenantID: "ten_1",
			Kind:     "group",
			Name:     "Family Space",
			MemberPreview: []api.ActorRef{
				{ID: agentID, Kind: "agent", DisplayName: "Home Organizer"},
			},
			UpdatedAt: now,
		},
	}
	wis := []api.WorkItem{
		{
			ID:           "wi_1",
			TenantID:     "ten_1",
			Title:        "Kitchen packing",
			State:        "in_progress",
			OriginRoomID: &roomID,
			UpdatedAt:    now,
		},
		{
			ID:           "wi_2",
			TenantID:     "ten_1",
			Title:        "Utility transfer",
			State:        "open",
			OriginRoomID: &roomID,
			UpdatedAt:    now,
		},
	}
	projected := ProjectHelpersFromRaw("ten_1", agents, rooms, wis, nil, nil, nil, nil, nil, nil)
	if len(projected) != 1 {
		t.Fatalf("expected 1 projected helper, got %d", len(projected))
	}
	h := projected[0]
	if h.Kind != helpers.KindGoal || len(h.Goals) != 2 || h.RunningCount != 1 || h.ActiveGoalCount != 2 {
		t.Fatalf("unexpected helper projection: %+v", h)
	}
	if len(h.CollaborationRooms) != 2 {
		t.Fatalf("expected primary DM + 1 collab room, got %+v", h.CollaborationRooms)
	}
}

func TestRefreshActiveHostDropsStaleConcurrentRefreshAndPreservesDataOnPartialSubfetchFailure(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	now := time.Now().UTC()
	purpose := "one_time_goal"
	dmRoomID := "room_dm_new_1"
	newAgent := api.TenantAgent{
		Actor:         api.Actor{ID: "agt_new_1", TenantID: f.TenantID, Kind: "agent", DisplayName: "Mobile R3 CrossHelper"},
		AgentType:     "general",
		Status:        "active",
		HelperPurpose: &purpose,
		Description:   "Created helper",
		UpdatedAt:     now,
	}
	newRoom := api.RoomListItem{
		ID:         dmRoomID,
		TenantID:   f.TenantID,
		Kind:       "direct",
		Name:       "Mobile R3 CrossHelper",
		DirectPeer: &api.ActorRef{ID: "agt_new_1", Kind: "agent", DisplayName: "Mobile R3 CrossHelper"},
		UpdatedAt:  now,
	}
	newWI := api.WorkItem{
		ID:           "wi_new_1",
		TenantID:     f.TenantID,
		Kind:         "issue",
		Title:        "Confirm Web opens Mobile R3 goal",
		State:        "open",
		OriginRoomID: &dmRoomID,
		Assignees:    []api.WorkItemAssignment{{Actor: api.ActorRef{ID: "agt_new_1", Kind: "agent", DisplayName: "Mobile R3 CrossHelper"}}},
		UpdatedAt:    now,
	}

	var mu sync.Mutex
	staleRefreshStarted := make(chan struct{})
	releaseStaleRefresh := make(chan struct{})
	var staleTrapArmed atomic.Bool
	var staleTrapHit atomic.Bool
	var failWorkItems500 atomic.Bool
	var serveComplete atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents":
			mu.Lock()
			items := append([]api.TenantAgent(nil), f.Agents...)
			items = append(items, newAgent)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.TenantAgentPage{Items: items})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/rooms":
			mu.Lock()
			items := append([]api.RoomListItem(nil), f.Rooms...)
			if serveComplete.Load() {
				items = append(items, newRoom)
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: items})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/work-items":
			if failWorkItems500.Load() {
				http.Error(w, `{"code":"INTERNAL","message":"transient work-items failure"}`, http.StatusInternalServerError)
				return
			}
			if staleTrapArmed.Load() && staleTrapHit.CompareAndSwap(false, true) {
				// Simulate an older concurrent refresh that read work-items before the initial goal existed,
				// then paused until AFTER a newer refresh already applied complete state.
				mu.Lock()
				startedCh := staleRefreshStarted
				releaseCh := releaseStaleRefresh
				mu.Unlock()
				close(startedCh)
				<-releaseCh
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.WorkItemPage{Items: []api.WorkItem{}})
				return
			}
			mu.Lock()
			items := []api.WorkItem{}
			if serveComplete.Load() {
				items = append(items, newWI)
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.WorkItemPage{Items: items})
			return
		}
		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	store, _ := newTestStore(nil)
	defer store.Close()
	if err := store.ConfigurePreviewHost(ctx, srv.URL, f.ValidToken, "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// Start Refresh 1 (older, incomplete: sees newAgent without DM room or goal) and block it mid-flight.
	staleTrapArmed.Store(true)
	refresh1Err := make(chan error, 1)
	go func() {
		refresh1Err <- store.RefreshActiveHost(ctx)
	}()
	select {
	case <-staleRefreshStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for stale refresh to start")
	}

	// Server now has the complete room + initial goal; Refresh 2 starts and finishes cleanly.
	serveComplete.Store(true)
	if err := store.RefreshActiveHost(ctx); err != nil {
		t.Fatalf("Refresh 2 failed: %v", err)
	}

	// Release older Refresh 1; it MUST NOT overwrite Refresh 2's newer snapshot!
	close(releaseStaleRefresh)
	if err := <-refresh1Err; err != nil {
		t.Fatalf("superseded Refresh 1 should not surface disconnect error: %v", err)
	}

	findNew := func() (helpers.Helper, bool) {
		for _, h := range store.Helpers() {
			if h.ID == "agt_new_1" {
				return h, true
			}
		}
		return helpers.Helper{}, false
	}
	got, ok := findNew()
	if !ok {
		t.Fatal("expected agt_new_1 in store after concurrent refreshes")
	}
	if got.RoomID != dmRoomID || len(got.Goals) != 1 || got.ActiveGoalCount != 1 {
		t.Fatalf("stale concurrent refresh overwrote newer state: room_id=%q goals=%d active_goals=%d", got.RoomID, len(got.Goals), got.ActiveGoalCount)
	}

	// Transient HTTP 500 on work-items sub-fetch during a later refresh MUST NOT wipe existing goals!
	failWorkItems500.Store(true)
	if err := store.RefreshActiveHost(ctx); err != nil {
		t.Fatalf("Refresh with transient work-items 500: %v", err)
	}
	gotAfter500, ok := findNew()
	if !ok || gotAfter500.RoomID != dmRoomID || len(gotAfter500.Goals) != 1 || gotAfter500.ActiveGoalCount != 1 {
		t.Fatalf("transient work-items 500 wiped helper goals: %+v", gotAfter500)
	}

	// ReconcileHelperReceipt must reject mismatched client or tenant (no cross-host/tenant leakage),
	// and when accepted must advance refreshSeq so an older in-flight refresh cannot overwrite it.
	failWorkItems500.Store(false)
	otherClient, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, Token: f.ValidToken, AllowPlainHTTP: true})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer otherClient.Close()
	receipt := helpers.Helper{
		ID:              "agt_receipt_1",
		TenantID:        f.TenantID,
		AgentID:         "agt_receipt_1",
		RoomID:          "room_receipt_1",
		Name:            "Receipt Guard Helper",
		Kind:            helpers.KindGoal,
		ActiveGoalCount: 1,
		Goals: []helpers.Goal{{
			ID:         "wi_receipt_1",
			WorkItemID: "wi_receipt_1",
			Title:      "Preserve receipt across stale refresh",
			Status:     "active",
			UpdatedAt:  now,
		}},
		UpdatedAt: now,
	}
	if store.ReconcileHelperReceipt(otherClient, f.TenantID, receipt) {
		t.Fatal("ReconcileHelperReceipt must reject mismatched client")
	}
	if store.ReconcileHelperReceipt(store.Client(), "ten_other", receipt) {
		t.Fatal("ReconcileHelperReceipt must reject mismatched tenant")
	}

	staleRefreshStarted2 := make(chan struct{})
	releaseStaleRefresh2 := make(chan struct{})
	mu.Lock()
	staleRefreshStarted = staleRefreshStarted2
	releaseStaleRefresh = releaseStaleRefresh2
	mu.Unlock()
	staleTrapHit.Store(false)
	staleTrapArmed.Store(true)
	refresh3Err := make(chan error, 1)
	go func() {
		refresh3Err <- store.RefreshActiveHost(ctx)
	}()
	select {
	case <-staleRefreshStarted2:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for second stale refresh")
	}
	if !store.ReconcileHelperReceipt(store.Client(), f.TenantID, receipt) {
		t.Fatal("ReconcileHelperReceipt failed for matching client and tenant")
	}
	close(releaseStaleRefresh2)
	if err := <-refresh3Err; err != nil {
		t.Fatalf("superseded Refresh 3 returned unexpected error: %v", err)
	}
	var foundReceipt bool
	for _, h := range store.Helpers() {
		if h.ID == "agt_receipt_1" && h.RoomID == "room_receipt_1" && len(h.Goals) == 1 && h.ActiveGoalCount == 1 {
			foundReceipt = true
		}
	}
	if !foundReceipt {
		t.Fatalf("older in-flight refresh overwrote reconciled receipt: %+v", store.Helpers())
	}
}

package rooms

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func setupRoomsInternalHarness(t *testing.T) (*testutil.FakeServer, *state.AppStore, *Controller) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	ctl := NewController(store, NavigationHooks{})
	t.Cleanup(ctl.Close)
	return srv, store, ctl
}

func TestRoomsUXLeaveConfirmCatchUpDMNameAndNewRoomError(t *testing.T) {
	_, store, ctl := setupRoomsInternalHarness(t)

	// 1. DM display name helper resolves DirectPeer.DisplayName cleanly.
	dm := api.RoomListItem{
		ID:         "room_dm_peer_test",
		Kind:       "direct",
		Name:       "dm-raw-slug",
		DirectPeer: &api.ActorRef{ID: "act_agent_1", DisplayName: "Scout"},
	}
	if got := roomDisplayName(dm); got != "Scout" {
		t.Fatalf("roomDisplayName(dm) = %q, want %q", got, "Scout")
	}
	if got := roomTitle(state.Snapshot{Rooms: []api.RoomListItem{dm}}, "room_dm_peer_test"); got != "Scout" {
		t.Fatalf("roomTitle(dm) = %q, want %q", got, "Scout")
	}

	// 2. Catch-Up strip shows concise Review CTA instead of duplicating Catch-Up Walk.
	router := ui.NewRouter("/rooms")
	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			router.View(c, func(r *ui.Route) {
				ctl.Route(c, r, store.Snapshot())
			})
		})
	}
	tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
	tt.Frame()
	if !tt.HasText(i18n.T("rooms.catch_up_cta")) {
		t.Fatalf("expected Catch-Up strip CTA %q, texts=%v", i18n.T("rooms.catch_up_cta"), tt.Texts())
	}
	for _, txt := range tt.Texts() {
		if txt == i18n.T("rooms.catch_up") {
			t.Fatalf("unexpected duplicate Catch-Up label %q on strip CTA", txt)
		}
	}

	// 3. Swipe-left Leave action requires ActionSheet confirmation before calling SetRoomParticipation("left").
	ctl.mu.Lock()
	ctl.leaveConfirmRoomID = "room_general"
	ctl.leaveConfirmRoomName = "Product Launch"
	ctl.leaveConfirmOpen = true
	ctl.mu.Unlock()
	testutil.SettleAnimations(tt)
	if !tt.HasText(i18n.T("rooms.leave_confirm_btn")) {
		t.Fatalf("expected leave confirmation ActionSheet button %q, texts=%v", i18n.T("rooms.leave_confirm_btn"), tt.Texts())
	}

	// Cancelling must leave participation unchanged.
	if err := tt.Click(i18n.T("common.cancel")); err != nil {
		t.Fatalf("click Cancel on leave confirm: %v", err)
	}
	testutil.SettleAnimations(tt)
	for _, rm := range store.Snapshot().Rooms {
		if rm.ID == "room_general" && rm.Participation != nil && *rm.Participation == "left" {
			t.Fatal("room participation changed to left despite cancelling confirmation")
		}
	}

	// Re-open and confirm leave -> backend updates room participation to "left".
	ctl.mu.Lock()
	ctl.leaveConfirmRoomID = "room_general"
	ctl.leaveConfirmRoomName = "Product Launch"
	ctl.leaveConfirmOpen = true
	ctl.mu.Unlock()
	testutil.SettleAnimations(tt)
	if err := tt.Click(i18n.T("rooms.leave_confirm_btn")); err != nil {
		t.Fatalf("click %q: %v", i18n.T("rooms.leave_confirm_btn"), err)
	}
	waitRoomsCond(t, 3*time.Second, "room participation set to left", func() bool {
		tt.Frame()
		for _, rm := range store.Snapshot().Rooms {
			if rm.ID == "room_general" && rm.Participation != nil && *rm.Participation == "left" {
				return true
			}
		}
		return false
	})

	// 4. New Room sheet surfaces inline error when CreateRoom fails.
	t.Run("new_room_inline_error", func(t *testing.T) {
		srv2, store2, ctl2 := setupRoomsInternalHarness(t)
		router2 := ui.NewRouter("/rooms")
		view2 := func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				router2.View(c, func(r *ui.Route) {
					ctl2.Route(c, r, store2.Snapshot())
				})
			})
		}
		tallVP := testutil.StandardMobileViewports[1]
		tallVP.Height = 1100
		tt2 := testutil.NewPhoneTester(view2, tallVP)
		ctl2.newRoomOpen = true
		ctl2.newRoomMode = 0
		ctl2.newRoomName = "Incident Triage"
		testutil.SettleAnimations(tt2)

		// Force transport failure on CreateRoom.
		srv2.Close()
		if err := tt2.Click(i18n.T("rooms.create_room_btn")); err != nil {
			t.Fatalf("click Create Room: %v", err)
		}
		waitRoomsCond(t, 3*time.Second, "newRoomErr displayed inline", func() bool {
			tt2.Frame()
			ctl2.mu.Lock()
			errTxt := ctl2.newRoomErr
			ctl2.mu.Unlock()
			return errTxt != "" && tt2.HasText(errTxt)
		})
		if !ctl2.newRoomOpen {
			t.Fatal("expected New Room sheet to stay open when CreateRoom fails")
		}
	})
}

func TestChatJuryChipDecoupledAndStrictDraftGuardOverrideConfirm(t *testing.T) {
	srv, store, ctl := setupRoomsInternalHarness(t)
	if err := store.LoadRoomMessages(context.Background(), "room_general", false); err != nil {
		t.Fatalf("LoadRoomMessages: %v", err)
	}

	wideVP := testutil.StandardMobileViewports[1]
	wideVP.Name = "tablet_720x840"
	wideVP.Width = 720
	wideVP.Height = 840

	// 1. /jury chip stays accessible even when DraftGuard is disabled.
	router := ui.NewRouter("/rooms/room_general")
	disableGuard := true
	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		snap := store.Snapshot()
		if disableGuard {
			snap.Prefs.EdgeAI = config.EdgeAIPreferences{Enabled: false}
		} else {
			snap.Prefs.EdgeAI = config.EdgeAIPreferences{Enabled: true, SecretGuardMode: "block"}
		}
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			router.View(c, func(r *ui.Route) {
				ctl.Route(c, r, snap)
			})
		})
	}
	tt := testutil.NewPhoneTester(view, wideVP)
	tt.Frame()
	if !tt.HasText(i18n.T("jury.chip_btn")) {
		t.Fatalf("expected %q chip visible even when DraftGuard is off, texts=%v", i18n.T("jury.chip_btn"), tt.Texts())
	}
	if tt.HasText(i18n.T("chat.edge_polish_btn")) {
		t.Fatalf("expected DraftGuard polish chip hidden when DraftGuard is off")
	}

	// 2. Strict DraftGuard block mode requires ActionSheet confirmation before "Send Anyway".
	disableGuard = false
	secretDraft := "Rotate sk-proj-abcdefghijklmnopqrstuvwxyz123456 before deploy"
	store.SetDraft("room_general", secretDraft)
	ctl.mu.Lock()
	ctl.draftGuard["room_general"] = &edgemodel.DraftGuardResult{
		Original: secretDraft,
		Redacted: "Rotate [REDACTED:api_key] before deploy",
		Blocked:  true,
		WarnOnly: false,
		Findings: []edgemodel.SecretFinding{
			{Kind: "openai_key", Label: "API Key", Masked: "sk-****3456", Severity: "high"},
		},
	}
	ctl.mu.Unlock()
	tt.Frame()

	beforeCount := len(srv.SnapshotRoomMessages("room_general"))
	if err := tt.Click(i18n.T("chat.edge_send_anyway_btn")); err != nil {
		t.Fatalf("click Send Anyway: %v (texts=%v)", err, tt.Texts())
	}
	testutil.SettleAnimations(tt)
	if !tt.HasText(i18n.T("chat.edge_send_anyway_confirm_title")) || !tt.HasText(i18n.T("chat.edge_send_anyway_confirm_btn")) {
		t.Fatalf("expected strict DraftGuard override confirmation ActionSheet, texts=%v", tt.Texts())
	}
	if got := len(srv.SnapshotRoomMessages("room_general")); got != beforeCount {
		t.Fatalf("message dispatched before strict override confirmation: got %d want %d", got, beforeCount)
	}

	// Cancel keeps message unsent.
	if err := tt.Click(i18n.T("common.cancel")); err != nil {
		t.Fatalf("click Cancel on override confirm: %v", err)
	}
	testutil.SettleAnimations(tt)
	if got := len(srv.SnapshotRoomMessages("room_general")); got != beforeCount {
		t.Fatalf("message dispatched after cancelling override confirmation: got %d want %d", got, beforeCount)
	}

	// Confirming Send Unredacted dispatches the message cleanly.
	if err := tt.Click(i18n.T("chat.edge_send_anyway_btn")); err != nil {
		t.Fatalf("re-click Send Anyway: %v", err)
	}
	testutil.SettleAnimations(tt)
	if err := tt.Click(i18n.T("chat.edge_send_anyway_confirm_btn")); err != nil {
		t.Fatalf("click %q: %v", i18n.T("chat.edge_send_anyway_confirm_btn"), err)
	}
	waitRoomsCond(t, 3*time.Second, "confirmed unredacted message sent", func() bool {
		tt.Frame()
		return len(srv.SnapshotRoomMessages("room_general")) == beforeCount+1
	})
}

func TestRoomChatDisplaysBackgroundTaskBannerAndOpensWorkItem(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:       "bg_task_wait_1",
			Title:        "Migrate audit table",
			OriginRoomID: "room_general",
			StartedAt:    time.Now().Add(-30 * time.Second),
			WorkItemID:   "wi_audit_42",
			Status:       api.TenantRunningTaskStatusWaitingForApproval,
		},
	})
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	waitRoomsCond(t, 3*time.Second, "running tasks loaded", func() bool {
		return len(store.RunningTasksForRoom("room_general")) == 1
	})

	var openedWorkItemID string
	ctl := NewController(store, NavigationHooks{
		OnOpenWorkItem: func(workItemID string) {
			openedWorkItemID = workItemID
		},
	})
	t.Cleanup(ctl.Close)
	ctl.OpenRoom("room_general")

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.viewChat(c, store.Snapshot(), "room_general", "", false)
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(tt)

	if !tt.HasText("Migrate audit table") {
		t.Fatalf("expected background task banner title in chat view, texts=%v", tt.Texts())
	}
	if err := tt.Click(i18n.T("chat.bg_task_review")); err != nil {
		t.Fatalf("click %q: %v", i18n.T("chat.bg_task_review"), err)
	}
	if openedWorkItemID != "wi_audit_42" {
		t.Fatalf("expected OnOpenWorkItem(wi_audit_42), got %q", openedWorkItemID)
	}
}

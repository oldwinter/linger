package rooms_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/rooms"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestRoomsBackgroundTaskBadgesAndRunningFilterBilingual(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, store, ctl := setupRoomsHarness(t)
	now := time.Now().UTC()

	// Cancel the seeded Meta run on room_general so only background tasks remain active.
	if err := store.CancelRun(context.Background(), "room_general", "run_1"); err != nil {
		t.Fatalf("CancelRun: %v", err)
	}
	store.SetStatusMessage("")

	// Seed 2 background tasks:
	// - task_1 originated in Release Ops (room_ops) and executed by Scout (room_dm_scout) -> appears on BOTH rows!
	// - task_2 originated in Release Ops (room_ops) -> Release Ops shows 2 running, Scout DM shows 1 running!
	// - room_general remains completely idle (no Meta run, no background tasks).
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:          "task_1",
			Title:           "Verify Android APK",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_1",
			AssigneeName:    "Scout",
			AssigneeRoomID:  "room_dm_scout",
			StartedAt:       now.Add(-3 * time.Minute),
			LatestSummary:   "Running emulator suite",
			WorkItemID:      "wi_1",
			Status:          api.TenantRunningTaskStatusRunning,
		},
		{
			TaskID:          "task_2",
			Title:           "Check iOS simulator",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_2",
			AssigneeName:    "Builder",
			StartedAt:       now.Add(-90 * time.Second),
			WorkItemID:      "wi_2",
			Status:          api.TenantRunningTaskStatusRunning,
		},
	})
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}

	for _, langCase := range []struct {
		name      string
		pref      config.LanguagePreference
		wantTwo   string
		wantOne   string
		wantRowA1 string
	}{
		{
			name:      "en",
			pref:      config.LanguageEN,
			wantTwo:   "2 running",
			wantOne:   "1 running",
			wantRowA1: "2 running",
		},
		{
			name:      "zh-Hans",
			pref:      config.LanguageZhHans,
			wantTwo:   "2 \u4efb\u52a1\u8fd0\u884c\u4e2d",
			wantOne:   "1 \u4efb\u52a1\u8fd0\u884c\u4e2d",
			wantRowA1: "2 \u4e2a\u4efb\u52a1\u8fd0\u884c\u4e2d",
		},
	} {
		t.Run(langCase.name, func(t *testing.T) {
			i18n.SetPreference(langCase.pref)
			store.Routers[state.TabRooms].Replace("/rooms")
			ctl.SetFilter(0)

			view := func(c *ui.Context) {
				c.SetTheme(theme.TownLight())
				ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
					store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
						ctl.Route(c, r, store.Snapshot())
					})
				})
			}

			tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1]) // 390x844
			tt.Frame()

			texts := strings.Join(tt.Texts(), " | ")
			if !strings.Contains(texts, langCase.wantTwo) {
				t.Fatalf("expected group room badge %q in %s, texts=%v", langCase.wantTwo, langCase.name, tt.Texts())
			}
			if !strings.Contains(texts, langCase.wantOne) {
				t.Fatalf("expected specialist DM badge %q in %s, texts=%v", langCase.wantOne, langCase.name, tt.Texts())
			}

			// Verify 390px touch targets >= 44pt and accessible running-task announcement on rows.
			foundRunningRow := false
			rowActionsLabel := i18n.Tf("rooms.org.row_actions_a11y", map[string]any{"name": "Release Ops"})
			for _, info := range tt.AccessAll() {
				if info.Role == ui.RoleButton && strings.Contains(info.Name, "Release Ops") && info.Name != rowActionsLabel {
					foundRunningRow = true
					if !strings.Contains(info.Name, langCase.wantRowA1) {
						t.Fatalf("expected Release Ops row a11y label to announce %q, got %q", langCase.wantRowA1, info.Name)
					}
					if info.Bounds.H < theme.TouchTarget || info.Bounds.W < theme.TouchTarget {
						t.Fatalf("Release Ops row target %.0fx%.0f < %.0fpt", info.Bounds.W, info.Bounds.H, theme.TouchTarget)
					}
					if info.Bounds.X+info.Bounds.W > 390.5 {
						t.Fatalf("Release Ops row overflows 390px viewport: right=%.1f", info.Bounds.X+info.Bounds.W)
					}
				}
			}
			if !foundRunningRow {
				t.Fatalf("Release Ops accessible row not found")
			}

			// Switch to Working / Running filter (index 2):
			// Release Ops (origin) & Scout (assignee DM) MUST be shown even though Meta is idle;
			// Product Launch (idle) MUST be filtered out.
			ctl.SetFilter(2)
			tt.Frame()
			if !tt.HasText("Release Ops") || !tt.HasText("Scout") {
				t.Fatalf("expected Working filter to include background-task rooms, texts=%v", tt.Texts())
			}
			if tt.HasText("Product Launch") {
				t.Fatalf("expected idle room Product Launch excluded from Working filter, texts=%v", tt.Texts())
			}
		})
	}

	// Waiting-for-approval tasks render warning badge wording in both EN and zh-Hans.
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:          "task_wait",
			Title:           "Approve deploy",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_1",
			AssigneeName:    "Scout",
			StartedAt:       now.Add(-45 * time.Second),
			WorkItemID:      "wi_3",
			Status:          api.TenantRunningTaskStatusWaitingForApproval,
		},
	})
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost waiting: %v", err)
	}
	ctl.SetFilter(0)
	for _, tc := range []struct {
		pref config.LanguagePreference
		want string
	}{
		{config.LanguageEN, "1 needs approval"},
		{config.LanguageZhHans, "1 \u4efb\u52a1\u5f85\u6279\u51c6"},
	} {
		i18n.SetPreference(tc.pref)
		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownDark())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
					ctl.Route(c, r, store.Snapshot())
				})
			})
		}, testutil.StandardMobileViewports[1])
		tt.Frame()
		if !strings.Contains(strings.Join(tt.Texts(), " | "), tc.want) {
			t.Fatalf("expected waiting badge %q, texts=%v", tc.want, tt.Texts())
		}
	}
}

func TestIssue667ChatBackgroundTaskBannerDoesNotMislinkWaitingToRunning(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, store, _ := setupRoomsHarness(t)
	now := time.Now().UTC()

	var openedWorkItemID string
	ctl := rooms.NewController(store, rooms.NavigationHooks{
		OnOpenWorkItem: func(workItemID string) {
			openedWorkItemID = workItemID
		},
	})

	// Case 1: waiting_for_approval task WITHOUT WorkItemID alongside a running task WITH WorkItemID.
	// The chat warning banner must show the waiting task's title and MUST NOT render a Review CTA
	// pointing to the unrelated running task's WorkItemID.
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:          "task_wait_no_wi",
			Title:           "Approve production release",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_1",
			AssigneeName:    "Scout",
			StartedAt:       now.Add(-2 * time.Minute),
			WorkItemID:      "",
			Status:          api.TenantRunningTaskStatusWaitingForApproval,
		},
		{
			TaskID:          "task_run_with_wi",
			Title:           "Background index build",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_2",
			AssigneeName:    "Builder",
			StartedAt:       now.Add(-1 * time.Minute),
			WorkItemID:      "wi_running_only",
			Status:          api.TenantRunningTaskStatusRunning,
		},
	})
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}
	store.Routers[state.TabRooms].Replace("/rooms/room_ops")

	renderChat := func() *ui.Tester {
		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
					ctl.Route(c, r, store.Snapshot())
				})
			})
		}, testutil.StandardMobileViewports[1])
		tt.Frame()
		return tt
	}

	tt := renderChat()
	joined := strings.Join(tt.Texts(), " | ")
	if !strings.Contains(joined, "Approve production release") {
		t.Fatalf("expected chat banner to display waiting task title, texts=%v", tt.Texts())
	}
	if strings.Contains(joined, "Background index build") {
		t.Fatalf("chat waiting banner must not display unrelated running task title, texts=%v", tt.Texts())
	}
	if tt.HasText(i18n.T("chat.bg_task_review")) {
		t.Fatalf("chat waiting banner must not render Review CTA when waiting task has no WorkItemID, texts=%v", tt.Texts())
	}
	if openedWorkItemID != "" {
		t.Fatalf("unexpected OnOpenWorkItem call: %q", openedWorkItemID)
	}

	// Case 2: waiting_for_approval task WITH WorkItemID alongside a running task.
	// Banner displays the waiting task title and clicking Review opens that waiting task's WorkItemID.
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:          "task_run_first",
			Title:           "Background index build",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_2",
			AssigneeName:    "Builder",
			StartedAt:       now.Add(-3 * time.Minute),
			WorkItemID:      "wi_running_first",
			Status:          api.TenantRunningTaskStatusRunning,
		},
		{
			TaskID:          "task_wait_linked",
			Title:           "Approve schema migration",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_1",
			AssigneeName:    "Scout",
			StartedAt:       now.Add(-1 * time.Minute),
			WorkItemID:      "wi_waiting_target",
			Status:          api.TenantRunningTaskStatusWaitingForApproval,
		},
	})
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost case 2: %v", err)
	}

	tt2 := renderChat()
	joined2 := strings.Join(tt2.Texts(), " | ")
	if !strings.Contains(joined2, "Approve schema migration") {
		t.Fatalf("expected linked waiting task title in banner, texts=%v", tt2.Texts())
	}
	reviewLbl := i18n.T("chat.bg_task_review")
	if !tt2.HasText(reviewLbl) {
		t.Fatalf("expected Review CTA %q for linked waiting task, texts=%v", reviewLbl, tt2.Texts())
	}
	if err := tt2.Click(reviewLbl); err != nil {
		t.Fatalf("Click(%q): %v", reviewLbl, err)
	}
	tt2.Frame()
	if openedWorkItemID != "wi_waiting_target" {
		t.Fatalf("Review CTA opened %q, want wi_waiting_target", openedWorkItemID)
	}
}

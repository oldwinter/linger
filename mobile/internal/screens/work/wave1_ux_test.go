package work_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/work"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestWorkWaitingStateBadgeCountDetailAndAssigneeRemoveConfirm(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewC2FakeServer(true)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	now := time.Now().UTC()
	waitReason := "Blocked on external review"
	wakeSource := "manual"
	srv.WorkItems = append(srv.WorkItems, api.WorkItem{
		ID:          "wi_waiting_1",
		TenantID:    srv.TenantID,
		Number:      55,
		Kind:        "task",
		Title:       "Finalize release notes",
		Description: "Waiting on product sign-off",
		State:       "waiting",
		Priority:    "high",
		Version:     2,
		WaitReason:  &waitReason,
		WakeSource:  &wakeSource,
		Assignees: []api.WorkItemAssignment{
			{
				Actor:      api.ActorRef{ID: "act_agent_1", TenantID: srv.TenantID, Kind: "agent", DisplayName: "Scout"},
				AssignedAt: now,
			},
		},
		CreatedBy: api.ActorRef{ID: "act_human_1", TenantID: srv.TenantID, Kind: "human", DisplayName: "Alex"},
		UpdatedBy: api.ActorRef{ID: "act_human_1", TenantID: srv.TenantID, Kind: "human", DisplayName: "Alex"},
		CreatedAt: now,
		UpdatedAt: now,
	})

	scr, _, _ := newTestWorkScreen(t, srv, nil)

	// BadgeCount must include waiting items alongside open/in_progress items.
	badge := scr.BadgeCount()
	var wantCount int
	for _, wi := range srv.WorkItems {
		if wi.ArchivedAt == nil && (wi.State == "open" || wi.State == "in_progress" || wi.State == "waiting") {
			wantCount++
		}
	}
	if badge != wantCount {
		t.Fatalf("BadgeCount() = %d, want %d (including waiting)", badge, wantCount)
	}

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Filter by Waiting -> shows wi_waiting_1 with wait_reason.
	if err := tt.Click("Waiting"); err != nil {
		t.Fatalf("click Waiting filter: %v (texts=%v)", err, tt.Texts())
	}
	tt.Frame()
	if !tt.HasText("Finalize release notes") || !tt.HasText("Blocked on external review") {
		t.Fatalf("expected waiting item and wait_reason under Waiting filter, texts=%v", tt.Texts())
	}

	// Open detail sheet -> displays wait_reason, wake_source, and Resume CTA.
	if err := tt.Click("Finalize release notes"); err != nil {
		t.Fatalf("open waiting item detail: %v", err)
	}
	settle(tt)
	if !tt.HasText("Resume") {
		t.Fatalf("expected quick Resume CTA on waiting work item detail, texts=%v", tt.Texts())
	}

	// Tapping assigned agent chip must open a destructive ActionSheet confirmation before removing!
	clickOrScroll(t, tt, "Remove assignee Scout")
	if !tt.HasText("Remove Assignee?") && !tt.HasText("Remove") {
		t.Fatalf("expected destructive Remove Assignee confirmation sheet, texts=%v", tt.Texts())
	}

	// Cancel preserves assignee.
	if err := tt.Click("Cancel"); err != nil {
		t.Fatalf("click Cancel on remove assignee confirm: %v", err)
	}
	settle(tt)
	for _, wi := range srv.WorkItems {
		if wi.ID == "wi_waiting_1" && len(wi.Assignees) != 1 {
			t.Fatal("Cancel must preserve work item assignee")
		}
	}

	// Confirm Remove Assignee actually calls DeleteWorkItemAssignment and removes Scout.
	clickOrScroll(t, tt, "Remove assignee Scout")
	if err := tt.Click("Remove Assignee"); err != nil {
		t.Fatalf("click Remove Assignee confirm: %v (texts=%v)", err, tt.Texts())
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		for _, wi := range srv.WorkItems {
			if wi.ID == "wi_waiting_1" {
				return len(wi.Assignees) == 0
			}
		}
		return false
	})

	// Wait for ActionSheet dismissal animation to finish before clicking Resume.
	settle(tt)
	clickOrScroll(t, tt, "Resume")
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		for _, wi := range srv.WorkItems {
			if wi.ID == "wi_waiting_1" {
				return wi.State == "in_progress"
			}
		}
		return false
	})
}

func TestWorkRoutinePreservesNonPresetTimezoneAndUsesFutureDefaultStart(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewC2FakeServer(true)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	now := time.Now().UTC()
	nextRun := now.Add(2 * time.Hour)
	tokyoCadence, _ := json.Marshal(map[string]any{
		"kind":            "daily",
		"interval":        1,
		"timezone":        "Asia/Tokyo",
		"start_at":        nextRun.Format(time.RFC3339),
		"end_mode":        "never",
		"weekdays":        []string{},
		"month_day":       1,
		"max_occurrences": 1,
	})
	roomID := srv.Rooms[0].ID
	srv.RoutinesByRoom[roomID] = append(srv.RoutinesByRoom[roomID], api.Routine{
		ID:          "rt_tokyo",
		RoomID:      roomID,
		Name:        "Tokyo Morning Standup",
		Instruction: "Summarize overnight deployments",
		Enabled:     true,
		Revision:    1,
		Cadence:     tokyoCadence,
		NextRunAt:   &nextRun,
		CreatedAt:   now,
		UpdatedAt:   now,
	})

	scr, _, _ := newTestWorkScreen(t, srv, nil)
	scr.SelectSegment(work.SegmentRoutines)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Open new routine editor and verify default start_at is NOT hardcoded past date 2026-11-24.
	if err := tt.Click("+ Routine"); err != nil {
		t.Fatalf("click + Routine: %v (texts=%v)", err, tt.Texts())
	}
	settle(tt)
	for _, txt := range tt.Texts() {
		if strings.Contains(txt, "2026-11-24") {
			t.Fatalf("new routine form still contains hardcoded past date 2026-11-24: %q", txt)
		}
	}

	// 2. Open existing Tokyo routine directly -> Asia/Tokyo must appear and be preserved on Save!
	scr.OpenRoutineByID("rt_tokyo", roomID)
	settle(tt)
	if !tt.HasText("Asia/Tokyo") {
		t.Fatalf("expected non-preset timezone Asia/Tokyo preserved in routine form, texts=%v", tt.Texts())
	}

	clickOrScroll(t, tt, "Save Routine")
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		for _, rt := range srv.RoutinesByRoom[roomID] {
			if rt.ID == "rt_tokyo" && rt.Revision > 1 {
				return true
			}
		}
		return false
	})
	for _, rt := range srv.RoutinesByRoom[roomID] {
		if rt.ID == "rt_tokyo" {
			var cad struct {
				Timezone string `json:"timezone"`
			}
			_ = json.Unmarshal(rt.Cadence, &cad)
			if cad.Timezone != "Asia/Tokyo" {
				t.Fatalf("saved routine timezone = %q, want Asia/Tokyo (must never silently overwrite to UTC)", cad.Timezone)
			}
		}
	}
}

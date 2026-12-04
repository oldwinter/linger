package live_test

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveDelegatedSpecialistBadgeOnActiveRunsAndApprovals(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})

	_, store, ctl := setupLiveHarness(t)
	snap := store.Snapshot()
	now := time.Now().UTC()
	workRoom := "room_work_delegated_99"
	coord := api.ActorRef{ID: "act_coord_1", TenantID: snap.TenantID, Kind: "agent", DisplayName: "Command Center"}
	spec := api.ActorRef{ID: "act_spec_1", TenantID: snap.TenantID, Kind: "agent", DisplayName: "LingerX Security Auditor"}

	snap.WorkItems = append(snap.WorkItems, api.WorkItem{
		ID:         "wi_delegated_99",
		TenantID:   snap.TenantID,
		Number:     99,
		Kind:       "task",
		Title:      "Audit deployment keys",
		State:      "in_progress",
		Priority:   "high",
		Version:    1,
		WorkRoomID: &workRoom,
		CreatedBy:  coord,
		UpdatedBy:  coord,
		Assignees:  []api.WorkItemAssignment{{Actor: spec, AssignedBy: &coord, AssignedAt: now}},
		CreatedAt:  now.Add(-2 * time.Minute),
		UpdatedAt:  now,
	})
	snap.ActiveRuns = append([]api.RoomRunStatus{
		{
			RunID:        "run_delegated_99",
			RoomID:       workRoom,
			Agent:        api.RoomRunStatusAgentRef{ID: spec.ID, DisplayName: spec.DisplayName},
			Status:       "active",
			EventOrdinal: 4,
			CreatedAt:    now.Add(-30 * time.Second),
			UpdatedAt:    now,
		},
	}, snap.ActiveRuns...)

	i18n.SetPreference(config.LanguageEN)
	ctl.SelectSegment(live.SegmentRuns)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, snap)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	wantByEN := "Executing Agent: LingerX Security Auditor · From Command Center"
	wantTaskEN := "Task #99 · Audit deployment keys"
	if !tt.HasText(wantByEN) || !tt.HasText(wantTaskEN) {
		t.Fatalf("expected delegated specialist badge on Live Active Run, texts=%v", tt.Texts())
	}

	i18n.SetPreference(config.LanguageZhHans)
	tt.Frame()
	wantByZh := "\u6267\u884c\u667a\u80fd\u4f53\uff1aLingerX Security Auditor \u00b7 \u59d4\u6d3e\u81ea Command Center"
	wantTaskZh := "\u4efb\u52a1 #99 \u00b7 Audit deployment keys"
	if !tt.HasText(wantByZh) || !tt.HasText(wantTaskZh) {
		t.Fatalf("expected zh-Hans delegated specialist badge on Live Active Run, texts=%v", tt.Texts())
	}

	// Verify Approvals inbox also surfaces the delegated specialist badge when
	// a pending decision belongs to a delegated Task's Work Room.
	if len(snap.PendingDecisions) > 0 {
		snap.PendingDecisions[0].RoomID = workRoom
		i18n.SetPreference(config.LanguageEN)
		ctl.SelectSegment(live.SegmentApprovals)
		tt.Frame()
		if !tt.HasText(wantByEN) || !tt.HasText(wantTaskEN) {
			t.Fatalf("expected delegated specialist badge on Live Approval card, texts=%v", tt.Texts())
		}
	}
}

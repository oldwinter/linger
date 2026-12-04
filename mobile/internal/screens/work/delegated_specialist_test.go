package work_test

import (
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

func TestWorkDelegatedSpecialistBadgeENAndZhHans(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})

	srv, err := testutil.NewC2FakeServer(true)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer srv.Close()

	now := time.Now().UTC()
	coord := api.ActorRef{ID: "act_coord_1", TenantID: srv.TenantID, Kind: "agent", DisplayName: "Command Center"}
	spec := api.ActorRef{ID: "act_spec_1", TenantID: srv.TenantID, Kind: "agent", DisplayName: "LingerX Security Auditor"}
	workRoom := "room_work_delegated"

	srv.WorkItems = append([]api.WorkItem{
		{
			ID:            "wi_delegated_88",
			TenantID:      srv.TenantID,
			Number:        88,
			Kind:          "task",
			Title:         "Inspect cross-agent routine boundaries",
			Description:   "Verify sponsor checks across all routine lifecycle endpoints.",
			State:         "in_progress",
			Priority:      "high",
			Version:       1,
			WorkRoomID:    &workRoom,
			CreatedBy:     coord,
			UpdatedBy:     coord,
			Assignees:     []api.WorkItemAssignment{{Actor: spec, AssignedBy: &coord, AssignedAt: now}},
			TaskExecution: &api.WorkItemTaskExecutionSummary{TaskID: "wi_delegated_88", Status: "running"},
			CreatedAt:     now.Add(-5 * time.Minute),
			UpdatedAt:     now,
		},
	}, srv.WorkItems...)

	scr, _, _ := newTestWorkScreen(t, srv, nil)
	scr.SelectSegment(work.SegmentIssues)

	// Select "In Progress" filter so delegated task #88 is shown regardless of CurrentActorID.
	i18n.SetPreference(config.LanguageEN)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()
	clickOrScroll(t, tt, "In Progress")

	wantEN := "Executing Agent: LingerX Security Auditor"
	if !tt.HasText(wantEN) {
		t.Fatalf("expected EN specialist badge %q on Work row, texts=%v", wantEN, tt.Texts())
	}

	// Open detail sheet and confirm both Executing Agent and Delegated by coordinator appear.
	clickOrScroll(t, tt, "Work item #88 Inspect cross-agent routine boundaries")
	if !tt.HasText("Delegated by Command Center") {
		t.Fatalf("expected coordinator attribution in Work detail sheet, texts=%v", tt.Texts())
	}

	// Switch to zh-Hans and verify localized badge copy renders cleanly.
	i18n.SetPreference(config.LanguageZhHans)
	tt.Frame()
	wantZh := "\u6267\u884c\u667a\u80fd\u4f53\uff1aLingerX Security Auditor"
	wantZhBy := "\u7531 Command Center \u59d4\u6d3e"
	if !tt.HasText(wantZh) || !tt.HasText(wantZhBy) {
		t.Fatalf("expected zh-Hans specialist badge %q and %q, texts=%v", wantZh, wantZhBy, tt.Texts())
	}
}

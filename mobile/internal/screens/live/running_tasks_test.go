package live_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveRunsAndInboxRunningBucketBackgroundTasksFlow(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedWaveC1Fixtures()

	now := time.Now().UTC()
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:          "task_bg_1",
			Title:           "Audit mobile gesture targets",
			OriginRoomID:    "room_ops",
			AssigneeAgentID: "act_agent_2",
			AssigneeName:    "Builder",
			AssigneeRoomID:  "room_dm_builder",
			StartedAt:       now.Add(-2 * time.Minute),
			LatestSummary:   "Checking 390px touch targets across Live cards",
			WorkItemID:      "wi_bg_1",
			Status:          api.TenantRunningTaskStatusRunning,
		},
		{
			TaskID:          "task_bg_2",
			Title:           "Confirm prod release tag",
			OriginRoomID:    "room_general",
			AssigneeAgentID: "act_agent_1",
			AssigneeName:    "Scout",
			StartedAt:       now.Add(-30 * time.Second),
			LatestSummary:   "Waiting for release approval",
			WorkItemID:      "wi_bg_2",
			Status:          api.TenantRunningTaskStatusWaitingForApproval,
		},
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	var openedRoomID string
	ctl := live.NewController(store, live.NavigationHooks{
		OnOpenRoom: func(roomID string) { openedRoomID = roomID },
	})
	defer ctl.Close()

	render := func(dark bool) func(c *ui.Context) {
		return func(c *ui.Context) {
			if dark {
				c.SetTheme(theme.TownDark())
			} else {
				c.SetTheme(theme.TownLight())
			}
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				ctl.View(c, store.Snapshot())
			})
		}
	}

	// 1. SegmentRuns renders Runs (3) = 1 active Meta run + 2 running background tasks,
	// with full card metadata, latest_summary, and >=44pt touch targets at 390px.
	ctl.SelectSegment(live.SegmentRuns)
	tt := testutil.NewPhoneTester(render(false), testutil.StandardMobileViewports[1]) // 390x844
	tt.Frame()

	joined := strings.Join(tt.Texts(), " | ")
	for _, want := range []string{
		"Runs (3)",
		"Background Tasks (2)",
		"Audit mobile gesture targets",
		"Builder",
		"From Release Ops",
		"Checking 390px touch targets across Live cards",
		"Confirm prod release tag",
		"Needs approval",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("SegmentRuns missing %q, texts=%v", want, tt.Texts())
		}
	}

	// Verify 390px touch targets >= 44pt on Open Room and Stop buttons.
	for _, label := range []string{
		"Open room Release Ops",
		"Stop task Audit mobile gesture targets",
	} {
		info, ok := tt.AccessByRole(ui.RoleButton, label)
		if !ok {
			t.Fatalf("missing button %q", label)
		}
		if info.Bounds.W < theme.TouchTarget || info.Bounds.H < theme.TouchTarget {
			t.Fatalf("button %q size %.0fx%.0f < %.0fpt", label, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
		}
		if info.Bounds.X+info.Bounds.W > 390.5 {
			t.Fatalf("button %q overflows 390px viewport: right=%.1f", label, info.Bounds.X+info.Bounds.W)
		}
	}

	// 2. Tapping Open Room navigates to origin_room_id.
	if err := tt.Click("Open room Release Ops"); err != nil {
		t.Fatalf("click Open room Release Ops: %v", err)
	}
	if openedRoomID != "room_ops" {
		t.Fatalf("openedRoomID = %q, want room_ops", openedRoomID)
	}

	// 3. Tapping Stop opens confirmation ActionSheet without cancelling prematurely.
	if err := tt.Click("Stop task Audit mobile gesture targets"); err != nil {
		t.Fatalf("click Stop task: %v", err)
	}
	for range 4 {
		tt.Frame()
		tt.Advance(300 * time.Millisecond)
		tt.Frame()
	}
	if !tt.HasText("Cancel Background Task?") || !tt.HasText("Cancel Task") {
		t.Fatalf("expected Cancel Background Task confirmation sheet, texts=%v", tt.Texts())
	}
	if got := srv.CancelledBackgroundTaskIDs(); len(got) != 0 {
		t.Fatalf("task cancelled before confirmation: %v", got)
	}

	// Keep Running aborts cancellation.
	if err := tt.Click("Keep Running"); err != nil {
		t.Fatalf("click Keep Running: %v", err)
	}
	for range 5 {
		tt.Frame()
		tt.Advance(300 * time.Millisecond)
		tt.Frame()
		if !tt.HasText("Cancel Task") {
			break
		}
	}
	if got := srv.CancelledBackgroundTaskIDs(); len(got) != 0 {
		t.Fatalf("task cancelled after Keep Running: %v", got)
	}

	// Confirm Cancel Task cancels on server and removes task_bg_1 from Live state.
	if err := tt.Click("Stop task Audit mobile gesture targets"); err != nil {
		t.Fatalf("re-click Stop task: %v", err)
	}
	for range 4 {
		tt.Frame()
		tt.Advance(300 * time.Millisecond)
		tt.Frame()
	}
	if err := tt.Click("Cancel Task"); err != nil {
		t.Fatalf("confirm Cancel Task: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if len(srv.CancelledBackgroundTaskIDs()) == 1 && len(store.Snapshot().RunningTasks) == 1 && !tt.HasText("Audit mobile gesture targets") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := srv.CancelledBackgroundTaskIDs(); len(got) != 1 || got[0] != "task_bg_1" {
		t.Fatalf("CancelledBackgroundTaskIDs = %v, want [task_bg_1]", got)
	}
	if tt.HasText("Audit mobile gesture targets") {
		t.Fatalf("expected cancelled background task removed from Live Runs view, texts=%v", tt.Texts())
	}

	// Verify status filter "Stopped" hides active background tasks and Reset brings them back.
	if err := tt.Click(i18n.T("live.runs.filter_aborted")); err != nil {
		t.Fatalf("click Stopped filter: %v", err)
	}
	tt.Frame()
	if tt.HasText("Confirm prod release tag") || !tt.HasText(i18n.T("live.runs.filter_empty_title")) {
		t.Fatalf("expected Stopped filter to hide running background tasks, texts=%v", tt.Texts())
	}
	if err := tt.Click(i18n.T("live.runs.filter_reset")); err != nil {
		t.Fatalf("click Reset Filter: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Confirm prod release tag") {
		t.Fatalf("expected running background task restored after filter reset, texts=%v", tt.Texts())
	}

	// 4. Approvals/Inbox -> Running bucket also includes remaining background task in zh-Hans + Dark mode.
	i18n.SetPreference(config.LanguageZhHans)
	ctl.SelectSegment(live.SegmentInbox)
	ctl.SelectInboxFilter(live.InboxFilterRunning)
	ttZH := testutil.NewPhoneTester(render(true), testutil.StandardMobileViewports[1])
	ttZH.Frame()
	joinedZH := strings.Join(ttZH.Texts(), " | ")
	for _, want := range []string{
		"\u8fd0\u884c\u4e2d (2)", // 1 active Meta run + 1 remaining background task
		"\u540e\u53f0\u4efb\u52a1 (1)",
		"Confirm prod release tag",
		"\u6765\u81ea Product Launch",
		"\u5f85\u6279\u51c6",
		"\u8fdb\u5165\u623f\u95f4",
	} {
		if !strings.Contains(joinedZH, want) {
			t.Fatalf("Inbox Running bucket (zh-Hans) missing %q, texts=%v", want, ttZH.Texts())
		}
	}
}

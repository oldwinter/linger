package shell

import (
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

func TestNavTabBadgeUrgencySemanticsAndNonAndroidMoreGate(t *testing.T) {
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	sh := New(store, func() bool { return false })
	t.Cleanup(sh.Close)

	captureSpecs := func(snap state.Snapshot) []navTabSpec {
		var specs []navTabSpec
		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			specs = sh.navTabSpecs(c, snap)
		}, testutil.StandardMobileViewports[1])
		tt.Frame()
		return specs
	}

	light := theme.TownLight()
	ex := theme.Extra(light)

	// Case 1: Unread chat messages + blocking Needs You approvals + non-Android pending release.
	specs := captureSpecs(state.Snapshot{
		Rooms: []api.RoomListItem{
			{ID: "r1", UnreadMessageCount: 4},
		},
		PendingDecisions: []state.PendingDecisionItem{
			{RoomID: "r1", Card: api.DecisionRequestedMessageCard{DecisionID: "d1"}},
		},
		BlockedTerminals: []api.NeedsYouInboxHerdrTerminalItem{
			{ID: "term_1"},
		},
		Update: updater.Snapshot{
			CanSelfInstall: false, // iOS / non-Android must NEVER badge More tab!
			Status:         updater.StatusAvailable,
			Release:        &updater.ReleaseInfo{Version: "9.9.9"},
		},
	})

	roomsSpec := specs[state.TabRooms]
	if roomsSpec.Badge != "4" {
		t.Fatalf("TabRooms badge = %q, want 4", roomsSpec.Badge)
	}
	if roomsSpec.BadgeColor != ex.Brand || roomsSpec.BadgeText != ex.OnBrand {
		t.Fatalf("TabRooms unread badge must use calm brand color (not danger red): got bg=%v fg=%v, want bg=%v fg=%v",
			roomsSpec.BadgeColor, roomsSpec.BadgeText, ex.Brand, ex.OnBrand)
	}

	liveSpec := specs[state.TabLive]
	if liveSpec.Badge != "2" || liveSpec.BadgeDot {
		t.Fatalf("TabLive blocking Needs You badge = %q dot=%v, want '2' dot=false", liveSpec.Badge, liveSpec.BadgeDot)
	}
	if liveSpec.BadgeColor != light.Danger || liveSpec.BadgeText != ex.OnDanger {
		t.Fatalf("TabLive blocking Needs You must use Danger color: got bg=%v fg=%v, want bg=%v fg=%v",
			liveSpec.BadgeColor, liveSpec.BadgeText, light.Danger, ex.OnDanger)
	}

	moreSpec := specs[state.TabMore]
	if moreSpec.Badge != "" {
		t.Fatalf("TabMore must NOT show update badge when CanSelfInstall==false (iOS/non-Android), got %q", moreSpec.Badge)
	}

	// Case 2: Zero blocking Needs You items + passive ActiveRuns > 0 -> subtle dot only (no noisy count!).
	specsPassive := captureSpecs(state.Snapshot{
		ActiveRuns: []api.RoomRunStatus{
			{RunID: "run_1", Status: "active"},
			{RunID: "run_2", Status: "active"},
		},
		Update: updater.Snapshot{
			CanSelfInstall: true, // Android CAN show "1" update badge.
			Status:         updater.StatusAvailable,
			Release:        &updater.ReleaseInfo{Version: "9.9.9"},
		},
	})
	livePassive := specsPassive[state.TabLive]
	if livePassive.Badge != "" || !livePassive.BadgeDot {
		t.Fatalf("TabLive passive active runs should render subtle dot only (Badge='', BadgeDot=true), got Badge=%q BadgeDot=%v",
			livePassive.Badge, livePassive.BadgeDot)
	}
	if livePassive.BadgeColor != ex.Brand {
		t.Fatalf("TabLive passive dot color = %v, want Brand %v", livePassive.BadgeColor, ex.Brand)
	}
	if specsPassive[state.TabMore].Badge != "1" {
		t.Fatalf("TabMore Android update badge = %q, want '1'", specsPassive[state.TabMore].Badge)
	}

	// Case 3: Zero blocking Needs You items + zero active Meta runs + RunningTasks > 0 -> subtle dot only.
	specsBgTasks := captureSpecs(state.Snapshot{
		RunningTasks: []api.TenantRunningTask{
			{TaskID: "bg_1", OriginRoomID: "r1", Status: api.TenantRunningTaskStatusRunning},
		},
	})
	liveBgTasks := specsBgTasks[state.TabLive]
	if liveBgTasks.Badge != "" || !liveBgTasks.BadgeDot {
		t.Fatalf("TabLive running background tasks should render subtle dot only (Badge='', BadgeDot=true), got Badge=%q BadgeDot=%v",
			liveBgTasks.Badge, liveBgTasks.BadgeDot)
	}
	if liveBgTasks.BadgeColor != ex.Brand {
		t.Fatalf("TabLive background tasks dot color = %v, want Brand %v", liveBgTasks.BadgeColor, ex.Brand)
	}
}

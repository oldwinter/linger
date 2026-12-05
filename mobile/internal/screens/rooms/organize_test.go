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
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func advanceSheet(tt *ui.Tester) {
	for range 4 {
		tt.Frame()
		tt.Advance(300 * time.Millisecond)
		tt.Frame()
	}
}

func TestRoomsOrganizeSortModesManualReorderAndCustomSectionsBilingual(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	for _, tc := range []struct {
		name        string
		pref        config.LanguagePreference
		dark        bool
		sectionName string
		renamedName string
	}{
		{
			name:        "en_light",
			pref:        config.LanguageEN,
			dark:        false,
			sectionName: "Sprint Core",
			renamedName: "Release Priority",
		},
		{
			name:        "zh_dark",
			pref:        config.LanguageZhHans,
			dark:        true,
			sectionName: "\u6838\u5fc3\u51b2\u523a",
			renamedName: "\u53d1\u5e03\u4f18\u5148",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i18n.SetPreference(tc.pref)
			srv, store, ctl := setupRoomsHarness(t)
			now := time.Now().UTC()

			// Cancel Meta run on room_general and seed a waiting-for-approval background task on Release Ops
			// so Running First visibly promotes Release Ops to the top.
			if err := store.CancelRun(context.Background(), "room_general", "run_1"); err != nil {
				t.Fatalf("CancelRun: %v", err)
			}
			store.SetStatusMessage("")
			srv.SetRunningTasks([]api.TenantRunningTask{
				{
					TaskID:          "task_org_1",
					Title:           "Verify release build",
					OriginRoomID:    "room_ops",
					AssigneeAgentID: "act_agent_2",
					AssigneeName:    "Builder",
					StartedAt:       now.Add(-2 * time.Minute),
					WorkItemID:      "wi_1",
					Status:          api.TenantRunningTaskStatusWaitingForApproval,
				},
			})
			if err := store.RefreshActiveHost(context.Background()); err != nil {
				t.Fatalf("RefreshActiveHost: %v", err)
			}

			view := func(c *ui.Context) {
				if tc.dark {
					c.SetTheme(theme.TownDark())
				} else {
					c.SetTheme(theme.TownLight())
				}
				ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
					store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
						ctl.Route(c, r, store.Snapshot())
					})
				})
			}

			store.Routers[state.TabRooms].Replace("/rooms")
			ctl.SetFilter(0)
			tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1]) // 390x844
			tt.Frame()

			// 1. Tap Organize button -> opens Sort & Organize ActionSheet -> switch to Running First.
			orgBtnA11y := i18n.Tf("rooms.org.button_a11y", map[string]any{"mode": i18n.T("rooms.org.sort_default")})
			if err := tt.Click(orgBtnA11y); err != nil {
				t.Fatalf("click Organize button %q: %v", orgBtnA11y, err)
			}
			advanceSheet(tt)
			if err := tt.Click(i18n.T("rooms.org.sort_running_first")); err != nil {
				t.Fatalf("click Running First: %v (texts=%v)", err, tt.Texts())
			}
			advanceSheet(tt)

			if got := store.RoomOrganization().SortMode; got != config.RoomSortModeRunningFirst {
				t.Fatalf("SortMode = %q, want running-first", got)
			}
			if !tt.HasText(i18n.T("rooms.org.restore_default")) {
				t.Fatalf("expected active sort bar with Reset button, texts=%v", tt.Texts())
			}
			// Release Ops (with running background task) must render above Product Launch (idle).
			opsRect, okOps := tt.Find("Release Ops")
			launchRect, okLaunch := tt.Find("Product Launch")
			if !okOps || !okLaunch || opsRect.Y >= launchRect.Y {
				t.Fatalf("expected Release Ops above Product Launch in Running First mode: ops=%+v(%v) launch=%+v(%v)", opsRect, okOps, launchRect, okLaunch)
			}

			// 2. Tap Reset -> restores Smart Default.
			if err := tt.Click(i18n.T("rooms.org.restore_default")); err != nil {
				t.Fatalf("click Reset sort: %v", err)
			}
			tt.Frame()
			if got := store.RoomOrganization().SortMode; got != config.RoomSortModeDefault {
				t.Fatalf("expected default sort mode after Reset, got %q", got)
			}

			// 3. Create custom section via store & verify section header, assignment, and collapsed badges.
			created, err := store.CreateRoomCustomSection(tc.sectionName, "")
			if err != nil {
				t.Fatalf("CreateRoomCustomSection: %v", err)
			}
			tt.Frame()
			if !tt.HasText(tc.sectionName) || !tt.HasText(i18n.T("rooms.org.section_empty_hint")) {
				t.Fatalf("expected new empty custom section %q and hint, texts=%v", tc.sectionName, tt.Texts())
			}

			// 4. Open Room Actions for Release Ops -> Move to Section… -> select custom section.
			rowActLabel := i18n.Tf("rooms.org.row_actions_a11y", map[string]any{"name": "Release Ops"})
			if err := tt.Click(rowActLabel); err != nil {
				t.Fatalf("click row actions %q: %v", rowActLabel, err)
			}
			advanceSheet(tt)
			if err := tt.Click(i18n.T("rooms.org.move_to_section")); err != nil {
				t.Fatalf("click Move to Section: %v (texts=%v)", err, tt.Texts())
			}
			advanceSheet(tt)
			// Tap the custom section button inside the Move ActionSheet (pick lowest Y / bottom sheet button).
			var sheetSecBtn *ui.AccessInfo
			for _, info := range tt.AccessAll() {
				if info.Role == ui.RoleButton && info.Name == tc.sectionName {
					if sheetSecBtn == nil || info.Bounds.Y > sheetSecBtn.Bounds.Y {
						cp := info
						sheetSecBtn = &cp
					}
				}
			}
			if sheetSecBtn == nil {
				t.Fatalf("expected %q button in Move to Section sheet, access=%+v", tc.sectionName, tt.AccessAll())
			}
			tt.ClickAt(sheetSecBtn.Bounds.X+sheetSecBtn.Bounds.W/2, sheetSecBtn.Bounds.Y+sheetSecBtn.Bounds.H/2)
			advanceSheet(tt)

			if gotSec := state.FindRoomCustomSectionID(store.RoomOrganization(), "room_ops"); gotSec != created.ID {
				t.Fatalf("expected room_ops assigned to %q, got %q", created.ID, gotSec)
			}

			// 5. Collapse custom section -> room hidden, collapsed unread + running badges announced!
			toggleLabel := i18n.Tf("rooms.org.section_toggle_a11y", map[string]any{"name": tc.sectionName})
			if err := tt.Click(toggleLabel); err != nil {
				t.Fatalf("click section toggle %q: %v", toggleLabel, err)
			}
			tt.Frame()
			if tt.HasText("Release Ops") {
				t.Fatal("expected Release Ops hidden while its custom section is collapsed")
			}
			wantUnreadA11y := i18n.Tf("rooms.org.section_unread_a11y", map[string]any{"count": int64(1), "name": tc.sectionName})
			wantRunA11y := i18n.Tf("rooms.org.section_running_a11y", map[string]any{"count": 1, "name": tc.sectionName})
			foundUnreadBadge, foundRunBadge := false, false
			for _, info := range tt.AccessAll() {
				if strings.Contains(info.Name, wantUnreadA11y) {
					foundUnreadBadge = true
				}
				if strings.Contains(info.Name, wantRunA11y) {
					foundRunBadge = true
				}
			}
			if !foundUnreadBadge || !foundRunBadge {
				t.Fatalf("expected collapsed summary badges (%q=%v, %q=%v)", wantUnreadA11y, foundUnreadBadge, wantRunA11y, foundRunBadge)
			}

			// 6. Active Working filter auto-expands collapsed matching section.
			ctl.SetFilter(2)
			tt.Frame()
			if !tt.HasText("Release Ops") {
				t.Fatal("expected Working filter to auto-expand collapsed section containing Release Ops")
			}
			ctl.SetFilter(0)
			tt.Frame()

			// 7. Manual Order: switch to Manual Order, move second ungrouped room up via row menu -> order updates!
			if err := store.SetRoomSortMode(config.RoomSortModeManual, []string{"room_dm_scout", "room_general"}); err != nil {
				t.Fatalf("SetRoomSortMode manual: %v", err)
			}
			tt.Frame()
			scoutBefore, okScout := tt.Find("Scout")
			launchBefore, okLaunch2 := tt.Find("Product Launch")
			if !okScout || !okLaunch2 || scoutBefore.Y >= launchBefore.Y {
				t.Fatalf("expected Scout above Product Launch initially in manual mode: scout=%+v launch=%+v", scoutBefore, launchBefore)
			}

			launchActLabel := i18n.Tf("rooms.org.row_actions_a11y", map[string]any{"name": "Product Launch"})
			if err := tt.Click(launchActLabel); err != nil {
				t.Fatalf("click Product Launch actions: %v", err)
			}
			advanceSheet(tt)
			if err := tt.Click(i18n.T("rooms.org.move_up")); err != nil {
				t.Fatalf("click Move Up: %v (texts=%v)", err, tt.Texts())
			}
			advanceSheet(tt)

			scoutAfter, _ := tt.Find("Scout")
			launchAfter, _ := tt.Find("Product Launch")
			if launchAfter.Y >= scoutAfter.Y {
				t.Fatalf("expected Product Launch above Scout after Move Up: launch=%+v scout=%+v", launchAfter, scoutAfter)
			}

			// 8. Delete custom section via header ••• -> confirmation required -> rooms released back cleanly.
			secActLabel := i18n.Tf("rooms.org.section_actions_a11y", map[string]any{"name": tc.sectionName})
			if err := tt.Click(secActLabel); err != nil {
				t.Fatalf("click section actions %q: %v", secActLabel, err)
			}
			advanceSheet(tt)
			if err := tt.Click(i18n.T("rooms.org.delete_btn")); err != nil {
				t.Fatalf("click Delete Section: %v", err)
			}
			advanceSheet(tt)
			// Before confirming, section must still exist.
			if len(store.RoomOrganization().CustomSections) != 1 {
				t.Fatal("section deleted before confirmation")
			}
			if err := tt.Click(i18n.T("rooms.org.delete_btn")); err != nil {
				t.Fatalf("confirm Delete Section: %v", err)
			}
			advanceSheet(tt)
			if len(store.RoomOrganization().CustomSections) != 0 {
				t.Fatalf("expected custom section deleted after confirm, got %+v", store.RoomOrganization().CustomSections)
			}
			if !tt.HasText("Release Ops") {
				t.Fatal("expected Release Ops returned to default list after section deletion")
			}
		})
	}
}

func TestRoomsAndChatV033NarrowViewportVisualPolish(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, store, ctl := setupRoomsHarness(t)
	now := time.Now().UTC()
	pinAt := now.Add(-time.Minute)

	// Inject long room title, long custom section name, pinned state, unread count, and running task.
	longRoomName := "Cross-Device Mobile Release Verification & Telemetry Coordination Room"
	srv.Rooms[0].Name = longRoomName
	srv.Rooms[0].PinnedAt = &pinAt
	srv.Rooms[0].UnreadMessageCount = 12
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:       "task_long_1",
			Title:        "Long running mobile verification suite",
			OriginRoomID: srv.Rooms[0].ID,
			StartedAt:    now.Add(-4 * time.Minute),
			Status:       api.TenantRunningTaskStatusRunning,
		},
	})
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}
	longSecName := "Mobile v0.3.3 Cross-Device QA & Visual Polish"
	sec, err := store.CreateRoomCustomSection(longSecName, "room_ops")
	if err != nil {
		t.Fatalf("CreateRoomCustomSection: %v", err)
	}
	if err := store.ToggleRoomSectionCollapsed(config.CustomSectionKey(sec.ID)); err != nil {
		t.Fatalf("ToggleRoomSectionCollapsed: %v", err)
	}
	if err := store.SetRoomSortMode(config.RoomSortModeManual, []string{"room_dm_scout"}); err != nil {
		t.Fatalf("SetRoomSortMode: %v", err)
	}

	for _, vp := range []testutil.MobileViewport{
		testutil.StandardMobileViewports[0], // 320x640 narrow
		testutil.StandardMobileViewports[1], // 390x844 standard iPhone
	} {
		for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
			t.Run(vp.Name+"_"+string(lang), func(t *testing.T) {
				i18n.SetPreference(lang)
				store.Routers[state.TabRooms].Replace("/rooms")
				ctl.SetFilter(0)

				tt := testutil.NewPhoneTester(func(c *ui.Context) {
					c.SetTheme(theme.TownDark())
					ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
						store.Routers[state.TabRooms].View(c, func(r *ui.Route) {
							ctl.Route(c, r, store.Snapshot())
						})
					})
				}, vp)
				tt.Frame()

				for _, info := range tt.AccessAll() {
					if info.Offscreen || info.Bounds.W <= 0 || info.Bounds.H <= 0 {
						continue
					}
					if info.Role == ui.RoleButton {
						if info.Bounds.X+info.Bounds.W > float32(vp.Width)+1.5 {
							t.Fatalf("%s/%s: button %q overflows viewport width %.0f: %+v",
								vp.Name, lang, info.Name, float32(vp.Width), info.Bounds)
						}
						if info.Bounds.Y > vp.Top+10 && info.Bounds.Y+info.Bounds.H < float32(vp.Height)-vp.Bottom-10 {
							if info.Bounds.W < theme.TouchTarget-0.5 || info.Bounds.H < theme.TouchTarget-0.5 {
								t.Fatalf("%s/%s: button %q touch target %.1fx%.1f < %.0fpt",
									vp.Name, lang, info.Name, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
							}
						}
					}
				}

				// Chat view with long pending attachment filename must keep Remove button inside viewport.
				if err := store.LoadRoomMessages(context.Background(), "room_general", false); err != nil {
					t.Fatalf("LoadRoomMessages: %v", err)
				}
				longFile := "2026-12-05-v033-mobile-visual-polish-verification-final-report.pdf"
				ctl.SetPendingUploadsForTest("room_general", []api.MessageAttachmentUpload{
					{ID: "up_long", Filename: longFile},
				})
				store.Routers[state.TabRooms].Replace("/rooms/room_general")
				advanceSheet(tt)
				rmA11y := i18n.Tf("chat.remove_att_a11y", map[string]any{"name": longFile})
				foundRm := false
				for _, info := range tt.AccessAll() {
					if info.Offscreen || info.Bounds.W <= 0 || info.Bounds.H <= 0 {
						continue
					}
					if info.Role == ui.RoleButton && info.Bounds.X+info.Bounds.W > float32(vp.Width)+1.5 {
						t.Fatalf("%s/%s: chat button %q overflows viewport width %.0f: %+v",
							vp.Name, lang, info.Name, float32(vp.Width), info.Bounds)
					}
					if info.Name == rmA11y {
						foundRm = true
						if info.Bounds.W < theme.TouchTarget-0.5 || info.Bounds.H < theme.TouchTarget-0.5 {
							t.Fatalf("%s/%s: remove attachment button %.1fx%.1f < 44pt", vp.Name, lang, info.Bounds.W, info.Bounds.H)
						}
					}
				}
				if !foundRm {
					t.Fatalf("%s/%s: remove attachment button %q not visible", vp.Name, lang, rmA11y)
				}
				ctl.SetPendingUploadsForTest("room_general", nil)
			})
		}
	}
}

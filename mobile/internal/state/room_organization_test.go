package state_test

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestBuildRoomSectionsDefaultRunningFirstManualAndCollapsedSummaries(t *testing.T) {
	t.Parallel()
	base := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	pinOlder := base.Add(-2 * time.Hour)
	pinNewer := base.Add(-1 * time.Hour)

	rooms := []api.RoomListItem{
		{ID: "r_idle_old", Kind: "group", Name: "Archive", UpdatedAt: base.Add(-30 * time.Minute), UnreadMessageCount: 2},
		{ID: "r_idle_new", Kind: "direct", Name: "Scout", UpdatedAt: base.Add(-5 * time.Minute), UnreadMessageCount: 1},
		{ID: "r_run_meta", Kind: "group", Name: "Product Launch", UpdatedAt: base.Add(-15 * time.Minute), UnreadMessageCount: 3},
		{ID: "r_run_wait", Kind: "group", Name: "Release Ops", UpdatedAt: base.Add(-20 * time.Minute), UnreadMentionCount: 4},
		{ID: "r_pin_a", Kind: "group", Name: "Pinned A", PinnedAt: &pinOlder, UpdatedAt: base.Add(-40 * time.Minute)},
		{ID: "r_pin_b", Kind: "group", Name: "Pinned B", PinnedAt: &pinNewer, UpdatedAt: base.Add(-50 * time.Minute)},
		{ID: "r_thread", Kind: "thread", Name: "Thread ignored", UpdatedAt: base},
	}

	working := map[string]bool{"r_run_meta": true}
	tasksByRoom := map[string][]api.TenantRunningTask{
		"r_run_wait": {
			{TaskID: "t_wait", OriginRoomID: "r_run_wait", Status: api.TenantRunningTaskStatusWaitingForApproval},
		},
		"r_idle_new": {
			{TaskID: "t_shared", OriginRoomID: "r_idle_old", AssigneeRoomID: "r_idle_new", Status: api.TenantRunningTaskStatusRunning},
		},
		"r_idle_old": {
			{TaskID: "t_shared", OriginRoomID: "r_idle_old", AssigneeRoomID: "r_idle_new", Status: api.TenantRunningTaskStatusRunning},
		},
	}

	// 1. Default mode with zero pinned/custom -> flat list, ShowHeader=false, threads excluded.
	flat := state.BuildRoomSections(state.RoomSectionBuildParams{
		Rooms:        rooms[:2],
		Organization: config.DefaultRoomSidebarOrganization(),
	})
	if len(flat) != 1 || flat[0].ShowHeader || flat[0].ID != state.SectionIDAll {
		t.Fatalf("expected single headerless section in clean default mode, got %+v", flat)
	}
	if len(flat[0].Rooms) != 2 || flat[0].Rooms[0].ID != "r_idle_new" || flat[0].Rooms[1].ID != "r_idle_old" {
		t.Fatalf("default ordering mismatch: %+v", flat[0].Rooms)
	}

	// 2. Running-first mode promotes waiting-for-approval tasks ahead of normal running tasks & Meta runs.
	rfSections := state.BuildRoomSections(state.RoomSectionBuildParams{
		Rooms: rooms,
		Organization: config.RoomSidebarOrganization{
			SortMode: config.RoomSortModeRunningFirst,
		},
		WorkingRoomIDs:     working,
		RunningTasksByRoom: tasksByRoom,
	})
	if len(rfSections) < 2 || rfSections[0].Kind != state.SectionKindRunning {
		t.Fatalf("expected leading running section, got %+v", rfSections)
	}
	gotRunIDs := make([]string, 0, len(rfSections[0].Rooms))
	for _, rm := range rfSections[0].Rooms {
		gotRunIDs = append(gotRunIDs, rm.ID)
	}
	// r_run_wait (waiting_for_approval) must lead; r_idle_new & r_idle_old (1 task each, newer first) next; r_run_meta (Meta working, 0 bg tasks) after.
	wantRunIDs := []string{"r_run_wait", "r_idle_new", "r_idle_old", "r_run_meta"}
	if fmt.Sprint(gotRunIDs) != fmt.Sprint(wantRunIDs) {
		t.Fatalf("running-first order = %v, want %v", gotRunIDs, wantRunIDs)
	}
	// Check summary deduplicates t_shared across r_idle_old & r_idle_new:
	// unique tasks = {t_wait, t_shared} (2) + r_run_meta (1 active chat without tasks) = 3 ActiveWorkCount!
	sum := rfSections[0].Summary
	if sum.RunningTaskCount != 2 || sum.ActiveWorkCount != 3 || !sum.HasWaitingApproval || sum.UnreadCount != 10 {
		t.Fatalf("unexpected running section summary: %+v", sum)
	}

	// 3. Running-first with FilterRunningOnly=true suppresses redundant "Running" header.
	rfFiltered := state.BuildRoomSections(state.RoomSectionBuildParams{
		Rooms:              []api.RoomListItem{rooms[2], rooms[3]},
		Organization:       config.RoomSidebarOrganization{SortMode: config.RoomSortModeRunningFirst},
		WorkingRoomIDs:     working,
		RunningTasksByRoom: tasksByRoom,
		IsFiltered:         true,
		FilterRunningOnly:  true,
	})
	if len(rfFiltered) != 1 || rfFiltered[0].Kind == state.SectionKindRunning {
		t.Fatalf("expected no redundant Running section when FilterRunningOnly=true, got %+v", rfFiltered)
	}

	// 4. Manual mode respects pinned_order, custom_sections, collapsed state, and appends unranked rooms.
	manualOrg := config.RoomSidebarOrganization{
		SortMode:    config.RoomSortModeManual,
		PinnedOrder: []string{"r_pin_a", "r_pin_b"},
		ManualOrder: []string{"r_idle_old", "r_run_wait"},
		CustomSections: []config.RoomCustomSection{
			{ID: "sec_ops", Name: "Ops", RoomIDs: []string{"r_run_meta"}},
			{ID: "sec_empty", Name: "Empty", RoomIDs: []string{}},
		},
		CollapsedSections: map[string]bool{
			"custom:sec_ops": true,
		},
	}
	manSections := state.BuildRoomSections(state.RoomSectionBuildParams{
		Rooms:              rooms,
		Organization:       manualOrg,
		WorkingRoomIDs:     working,
		RunningTasksByRoom: tasksByRoom,
	})
	if len(manSections) != 4 {
		t.Fatalf("expected [pinned, custom:sec_ops, custom:sec_empty, all], got %d sections", len(manSections))
	}
	if manSections[0].Rooms[0].ID != "r_pin_a" || manSections[0].Rooms[1].ID != "r_pin_b" {
		t.Fatalf("pinned_order not applied: %+v", manSections[0].Rooms)
	}
	if !manSections[1].Collapsed || manSections[1].Summary.UnreadCount != 3 || manSections[1].Summary.ActiveWorkCount != 1 {
		t.Fatalf("expected collapsed custom:sec_ops with unread=3 active=1, got %+v", manSections[1])
	}
	if manSections[2].CustomSectionID != "sec_empty" || len(manSections[2].Rooms) != 0 {
		t.Fatalf("expected empty custom section visible when unfiltered, got %+v", manSections[2])
	}
	// Default bucket in manual mode: r_idle_old, r_run_wait (locked order), then r_idle_new (unranked appended).
	gotManualIDs := make([]string, 0, len(manSections[3].Rooms))
	for _, rm := range manSections[3].Rooms {
		gotManualIDs = append(gotManualIDs, rm.ID)
	}
	if fmt.Sprint(gotManualIDs) != "[r_idle_old r_run_wait r_idle_new]" {
		t.Fatalf("manual_order bucket = %v, want [r_idle_old r_run_wait r_idle_new]", gotManualIDs)
	}

	// 5. Filtered search auto-expands collapsed matching sections and hides empty custom sections.
	filteredSections := state.BuildRoomSections(state.RoomSectionBuildParams{
		Rooms:              []api.RoomListItem{rooms[2]}, // r_run_meta inside collapsed sec_ops
		Organization:       manualOrg,
		WorkingRoomIDs:     working,
		RunningTasksByRoom: tasksByRoom,
		IsFiltered:         true,
	})
	if len(filteredSections) != 1 || filteredSections[0].CustomSectionID != "sec_ops" || filteredSections[0].Collapsed {
		t.Fatalf("expected filtered view to auto-expand matching custom section and hide empty ones, got %+v", filteredSections)
	}
}

func TestRoomOrganizationMutationsAndStorePersistence(t *testing.T) {
	t.Parallel()
	org := config.DefaultRoomSidebarOrganization()

	// Empty name rejected.
	if _, _, err := state.CreateRoomCustomSection(org, "   ", "", ""); !errors.Is(err, state.ErrSectionNameEmpty) {
		t.Fatalf("expected ErrSectionNameEmpty, got %v", err)
	}

	// Create section with initial room, then reject case-insensitive duplicate.
	var sec1 config.RoomCustomSection
	var err error
	org, sec1, err = state.CreateRoomCustomSection(org, "Release Ops", "sec_1", "room_ops")
	if err != nil || sec1.ID != "sec_1" || len(sec1.RoomIDs) != 1 || sec1.RoomIDs[0] != "room_ops" {
		t.Fatalf("CreateRoomCustomSection: sec=%+v err=%v", sec1, err)
	}
	if _, _, err := state.CreateRoomCustomSection(org, "  release ops ", "", ""); !errors.Is(err, state.ErrSectionNameDuplicate) {
		t.Fatalf("expected ErrSectionNameDuplicate, got %v", err)
	}

	// Create second section with same room -> room moves cleanly (at most 1 section).
	var sec2 config.RoomCustomSection
	org, sec2, err = state.CreateRoomCustomSection(org, "Priority", "sec_2", "room_ops")
	if err != nil {
		t.Fatalf("CreateRoomCustomSection sec_2: %v", err)
	}
	if got := state.FindRoomCustomSectionID(org, "room_ops"); got != sec2.ID {
		t.Fatalf("FindRoomCustomSectionID = %q, want %q", got, sec2.ID)
	}
	if len(org.CustomSections[0].RoomIDs) != 0 {
		t.Fatalf("expected room_ops removed from sec_1, got %v", org.CustomSections[0].RoomIDs)
	}

	// Collapse sec_2, then assign another room to sec_2 -> auto-expands sec_2.
	org = state.ToggleRoomSectionCollapsed(org, config.CustomSectionKey(sec2.ID))
	if !org.CollapsedSections[config.CustomSectionKey(sec2.ID)] {
		t.Fatal("expected sec_2 collapsed")
	}
	org = state.AssignRoomToCustomSection(org, "room_general", sec2.ID)
	if org.CollapsedSections[config.CustomSectionKey(sec2.ID)] {
		t.Fatal("expected AssignRoomToCustomSection to auto-expand target section")
	}

	// Move room_general up inside sec_2 -> now [room_general, room_ops].
	org, _ = state.MoveRoomInSection(org, state.MoveRoomParams{
		RoomID:          "room_general",
		SectionKind:     state.SectionKindCustom,
		CustomSectionID: sec2.ID,
		SectionRoomIDs:  []string{"room_ops", "room_general"},
		Direction:       "up",
	})
	if fmt.Sprint(org.CustomSections[1].RoomIDs) != "[room_general room_ops]" {
		t.Fatalf("custom section order after move up = %v", org.CustomSections[1].RoomIDs)
	}

	// Rename & delete custom section.
	org, err = state.RenameRoomCustomSection(org, sec2.ID, "Top Priority")
	if err != nil || org.CustomSections[1].Name != "Top Priority" {
		t.Fatalf("RenameRoomCustomSection: org=%+v err=%v", org, err)
	}
	org = state.DeleteRoomCustomSection(org, sec2.ID)
	if state.FindRoomCustomSectionID(org, "room_ops") != "" || len(org.CustomSections) != 1 {
		t.Fatalf("DeleteRoomCustomSection failed: %+v", org)
	}

	// Moving in default section switches to manual mode and persists order.
	org, switched := state.MoveRoomInSection(org, state.MoveRoomParams{
		RoomID:                "r2",
		SectionKind:           state.SectionKindAll,
		SectionRoomIDs:        []string{"r1", "r2", "r3"},
		AllVisibleUnpinnedIDs: []string{"r1", "r2", "r3"},
		Direction:             "up",
	})
	if !switched || org.SortMode != config.RoomSortModeManual || fmt.Sprint(org.ManualOrder) != "[r2 r1 r3]" {
		t.Fatalf("MoveRoomInSection default: switched=%v org=%+v", switched, org)
	}

	// Full AppStore reactive persistence test with FakeServer.
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	var notifyCount atomic.Int32
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnNotify:    func() { notifyCount.Add(1) },
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	before := notifyCount.Load()

	if err := store.SetRoomSortMode(config.RoomSortModeRunningFirst, nil); err != nil {
		t.Fatalf("SetRoomSortMode: %v", err)
	}
	created, err := store.CreateRoomCustomSection("Daily", "room_ops")
	if err != nil {
		t.Fatalf("CreateRoomCustomSection: %v", err)
	}
	if err := store.ToggleRoomSectionCollapsed(config.CustomSectionKey(created.ID)); err != nil {
		t.Fatalf("ToggleRoomSectionCollapsed: %v", err)
	}
	if err := store.ToggleRoomPin(context.Background(), "room_general", true); err != nil {
		t.Fatalf("ToggleRoomPin: %v", err)
	}
	if notifyCount.Load() <= before {
		t.Fatal("expected room organization mutations to trigger OnNotify")
	}

	snap := store.Snapshot()
	if snap.RoomOrganization.SortMode != config.RoomSortModeRunningFirst {
		t.Fatalf("Snapshot.RoomOrganization.SortMode = %q, want running-first", snap.RoomOrganization.SortMode)
	}
	if len(snap.RoomOrganization.CustomSections) != 1 || snap.RoomOrganization.CustomSections[0].Name != "Daily" {
		t.Fatalf("Snapshot.RoomOrganization.CustomSections = %+v", snap.RoomOrganization.CustomSections)
	}
	if !snap.RoomOrganization.CollapsedSections[config.CustomSectionKey(created.ID)] {
		t.Fatal("expected collapsed state persisted in snapshot")
	}

	// Verify cold-start does not expose host organization before a verified workspace lease,
	// and restores persisted organization once the host reconnects.
	cfgReload := config.NewStore(prefs, secrets)
	storeReload := state.NewAppStore(state.Options{
		ConfigStore: cfgReload,
		DataDir:     t.TempDir(),
	})
	defer storeReload.Close()

	if coldOrg := storeReload.RoomOrganization(); !config.IsDefaultRoomSidebarOrganization(coldOrg) {
		t.Fatalf("cold-start before ConnectHost exposed host room organization: %+v", coldOrg)
	}
	if err := storeReload.ConnectHost(context.Background(), "preview_host"); err != nil {
		t.Fatalf("ConnectHost on reloaded store: %v", err)
	}
	reloadedOrg := storeReload.RoomOrganization()
	if reloadedOrg.SortMode != config.RoomSortModeRunningFirst || len(reloadedOrg.CustomSections) != 1 || reloadedOrg.CustomSections[0].Name != "Daily" {
		t.Fatalf("expected persisted room organization after reload+connect, got %+v", reloadedOrg)
	}
}

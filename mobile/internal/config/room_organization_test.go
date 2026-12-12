package config

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeRoomSidebarOrganizationSanitizesAndClamps(t *testing.T) {
	longCJK := strings.Repeat("\u9879\u76ee", 30) // 60 CJK runes -> clamped to 48 runes
	sections := []RoomCustomSection{
		{ID: "  sec_1 ", Name: "  " + longCJK + "  ", RoomIDs: []string{" r1 ", "r2", "r1", ""}},
		{ID: "sec_1", Name: "Duplicate ID", RoomIDs: []string{"r3"}},
		{ID: "", Name: "Missing ID", RoomIDs: []string{"r4"}},
		{ID: "sec_empty_name", Name: "   ", RoomIDs: []string{"r5"}},
		{ID: "sec_2", Name: "Ops", RoomIDs: []string{"r2", "r3", "r3"}}, // r2 already in sec_1
	}
	for i := 3; i <= 60; i++ {
		sections = append(sections, RoomCustomSection{
			ID:      fmt.Sprintf("sec_%d", i),
			Name:    fmt.Sprintf("Group %d", i),
			RoomIDs: []string{fmt.Sprintf("room_extra_%d", i)},
		})
	}

	got := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
		SortMode:       RoomSidebarSortMode("invalid-mode"),
		PinnedOrder:    []string{" p1 ", "", "p2", "p1"},
		ManualOrder:    []string{"m1", "  ", "m2", "m1"},
		CustomSections: sections,
		CollapsedSections: map[string]bool{
			" pinned ":     true,
			"custom:sec_1": true,
			"custom:sec_2": false,
			"   ":          true,
		},
	})

	if got.SortMode != RoomSortModeDefault {
		t.Fatalf("SortMode = %q, want %q", got.SortMode, RoomSortModeDefault)
	}
	if len(got.PinnedOrder) != 2 || got.PinnedOrder[0] != "p1" || got.PinnedOrder[1] != "p2" {
		t.Fatalf("PinnedOrder = %v, want [p1 p2]", got.PinnedOrder)
	}
	if len(got.ManualOrder) != 2 || got.ManualOrder[0] != "m1" || got.ManualOrder[1] != "m2" {
		t.Fatalf("ManualOrder = %v, want [m1 m2]", got.ManualOrder)
	}
	if len(got.CustomSections) != MaxRoomCustomSections {
		t.Fatalf("len(CustomSections) = %d, want %d", len(got.CustomSections), MaxRoomCustomSections)
	}
	if got.CustomSections[0].ID != "sec_1" {
		t.Fatalf("section[0].ID = %q, want sec_1", got.CustomSections[0].ID)
	}
	if runeCount := len([]rune(got.CustomSections[0].Name)); runeCount != MaxRoomCustomSectionNameRunes {
		t.Fatalf("section[0].Name runes = %d, want %d", runeCount, MaxRoomCustomSectionNameRunes)
	}
	if len(got.CustomSections[0].RoomIDs) != 2 || got.CustomSections[0].RoomIDs[0] != "r1" || got.CustomSections[0].RoomIDs[1] != "r2" {
		t.Fatalf("section[0].RoomIDs = %v, want [r1 r2]", got.CustomSections[0].RoomIDs)
	}
	if got.CustomSections[1].ID != "sec_2" || len(got.CustomSections[1].RoomIDs) != 1 || got.CustomSections[1].RoomIDs[0] != "r3" {
		t.Fatalf("section[1] = %+v, want sec_2 with [r3] (r2 deduplicated across sections)", got.CustomSections[1])
	}
	if len(got.CollapsedSections) != 2 || !got.CollapsedSections["pinned"] || !got.CollapsedSections["custom:sec_1"] {
		t.Fatalf("CollapsedSections = %v, want pinned + custom:sec_1 only", got.CollapsedSections)
	}
}

func TestRoomSidebarOrganizationSnakeCaseJSONContract(t *testing.T) {
	in := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
		SortMode:    RoomSortModeManual,
		PinnedOrder: []string{"room_a"},
		ManualOrder: []string{"room_b", "room_c"},
		CustomSections: []RoomCustomSection{
			{ID: "sec_work", Name: "Work", RoomIDs: []string{"room_b"}},
		},
		CollapsedSections: map[string]bool{
			"custom:sec_work": true,
		},
	})
	raw, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	var keys map[string]any
	if err := json.Unmarshal(raw, &keys); err != nil {
		t.Fatalf("json.Unmarshal keys: %v", err)
	}
	for _, wantKey := range []string{"sort_mode", "pinned_order", "manual_order", "custom_sections", "collapsed_sections"} {
		if _, ok := keys[wantKey]; !ok {
			t.Fatalf("expected snake_case JSON key %q in %s", wantKey, string(raw))
		}
	}
	roundTrip := ParseRoomSidebarOrganizationJSON(raw)
	if roundTrip.SortMode != RoomSortModeManual || len(roundTrip.CustomSections) != 1 || roundTrip.CustomSections[0].ID != "sec_work" {
		t.Fatalf("round-trip mismatch: %+v", roundTrip)
	}
}

func TestParseRoomSidebarOrganizationJSONDegradesSafely(t *testing.T) {
	for _, bad := range []string{
		"",
		"not json",
		"[]",
		"null",
		`"string"`,
		`{"sort_mode":123,"pinned_order":"bad","custom_sections":"bad","collapsed_sections":[1,2]}`,
	} {
		got := ParseRoomSidebarOrganizationJSON([]byte(bad))
		if !IsDefaultRoomSidebarOrganization(got) {
			t.Fatalf("expected default org for malformed payload %q, got %+v", bad, got)
		}
	}

	partial := `{"sort_mode":"running-first","pinned_order":["r1",42,"r2"],"manual_order":null,"custom_sections":[{"id":"s1","name":"Focus","room_ids":["r3",null]},{"id":99,"name":"bad"}],"collapsed_sections":{"pinned":true,"other":"yes"}}`
	got := ParseRoomSidebarOrganizationJSON([]byte(partial))
	if got.SortMode != RoomSortModeRunningFirst {
		t.Fatalf("SortMode = %q, want running-first", got.SortMode)
	}
	if len(got.PinnedOrder) != 2 || got.PinnedOrder[0] != "r1" || got.PinnedOrder[1] != "r2" {
		t.Fatalf("PinnedOrder = %v", got.PinnedOrder)
	}
	if len(got.CustomSections) != 1 || got.CustomSections[0].ID != "s1" || len(got.CustomSections[0].RoomIDs) != 1 || got.CustomSections[0].RoomIDs[0] != "r3" {
		t.Fatalf("CustomSections = %+v", got.CustomSections)
	}
	if len(got.CollapsedSections) != 1 || !got.CollapsedSections["pinned"] {
		t.Fatalf("CollapsedSections = %v", got.CollapsedSections)
	}
}

func TestStorePersistsRoomOrganizationPerHostAndCleansUpOnRemoveHost(t *testing.T) {
	dir := t.TempDir()
	prefsPath := filepath.Join(dir, "prefs.json")
	secretsPath := filepath.Join(dir, "secrets.json")

	s1 := NewStore(NewFilePreferencesBackend(prefsPath), NewFileSecretsBackend(secretsPath))
	if err := s1.UpsertHost(HostProfile{ID: "h1", Name: "Mac 1", Mode: HostModeCompanion, PrimaryURL: "https://h1.local"}); err != nil {
		t.Fatalf("UpsertHost h1: %v", err)
	}
	if err := s1.UpsertHost(HostProfile{ID: "h2", Name: "Mac 2", Mode: HostModeCompanion, PrimaryURL: "https://h2.local"}); err != nil {
		t.Fatalf("UpsertHost h2: %v", err)
	}
	if err := s1.SetActiveHost("h1"); err != nil {
		t.Fatal(err)
	}
	if current, err := s1.UpdateActiveHostIdentity("h1", "acc_1", "ten_1"); err != nil || !current {
		t.Fatalf("UpdateActiveHostIdentity: current=%v err=%v", current, err)
	}
	if err := s1.RecordHostConnection("h1", 42); err != nil {
		t.Fatal(err)
	}

	k1 := RoomOrganizationScopeKey("h1", "acc_1")
	k2 := RoomOrganizationScopeKey("h2", "acc_2")

	if err := s1.SetRoomSidebarOrganization(k1, RoomSidebarOrganization{
		SortMode: RoomSortModeRunningFirst,
		CustomSections: []RoomCustomSection{
			{ID: "sec_1", Name: "Release", RoomIDs: []string{"room_ops"}},
		},
		CollapsedSections: map[string]bool{"custom:sec_1": true},
	}); err != nil {
		t.Fatalf("SetRoomSidebarOrganization k1: %v", err)
	}
	if err := s1.SetRoomSidebarOrganization(k2, RoomSidebarOrganization{
		SortMode:    RoomSortModeManual,
		ManualOrder: []string{"room_x", "room_y"},
	}); err != nil {
		t.Fatalf("SetRoomSidebarOrganization k2: %v", err)
	}

	// Reload from disk into a fresh Store instance.
	s2 := NewStore(NewFilePreferencesBackend(prefsPath), NewFileSecretsBackend(secretsPath))
	h1, ok := s2.Host("h1")
	if !ok || h1.AccountID != "acc_1" || h1.TenantID != "ten_1" || h1.LastRTTMs != 42 || h1.LastConnectedAt.IsZero() {
		t.Fatalf("reloaded host h1 = %+v (ok=%v)", h1, ok)
	}
	org1, ok := s2.RoomSidebarOrganization(k1)
	if !ok || org1.SortMode != RoomSortModeRunningFirst || len(org1.CustomSections) != 1 || !org1.CollapsedSections["custom:sec_1"] {
		t.Fatalf("reloaded org1 = %+v (ok=%v)", org1, ok)
	}
	org2, ok := s2.RoomSidebarOrganization(k2)
	if !ok || org2.SortMode != RoomSortModeManual || len(org2.ManualOrder) != 2 {
		t.Fatalf("reloaded org2 = %+v (ok=%v)", org2, ok)
	}

	// Remove host h1 -> cleans up k1 while leaving k2 intact.
	if err := s2.RemoveHost("h1"); err != nil {
		t.Fatalf("RemoveHost h1: %v", err)
	}
	if _, ok := s2.RoomSidebarOrganization(k1); ok {
		t.Fatal("expected removed host h1 room organization to be deleted")
	}
	if _, ok := s2.RoomSidebarOrganization(k2); !ok {
		t.Fatal("expected other host h2 room organization to remain persisted")
	}

	// Saving default org removes the entry cleanly.
	if err := s2.SetRoomSidebarOrganization(k2, DefaultRoomSidebarOrganization()); err != nil {
		t.Fatalf("SetRoomSidebarOrganization default: %v", err)
	}
	if _, ok := s2.RoomSidebarOrganization(k2); ok {
		t.Fatal("expected default organization write to delete persisted scope entry")
	}
}

func TestRoomSidebarOrganizationsEqual(t *testing.T) {
	a := RoomSidebarOrganization{
		SortMode:    RoomSortModeManual,
		PinnedOrder: []string{"r_pin"},
		ManualOrder: []string{"r1", "r2"},
		CustomSections: []RoomCustomSection{
			{ID: "sec_1", Name: "Work", RoomIDs: []string{"r3"}},
		},
		CollapsedSections: map[string]bool{"custom:sec_1": true, "ignored": false},
	}
	b := RoomSidebarOrganization{
		SortMode:    RoomSortModeManual,
		PinnedOrder: []string{" r_pin ", "r_pin"},
		ManualOrder: []string{"r1", "r2"},
		CustomSections: []RoomCustomSection{
			{ID: "sec_1", Name: "  Work  ", RoomIDs: []string{"r3", "r3"}},
		},
		CollapsedSections: map[string]bool{"custom:sec_1": true},
	}
	if !RoomSidebarOrganizationsEqual(a, b) {
		t.Fatal("expected equivalent normalized organizations to compare equal")
	}
	if !RoomSidebarOrganizationsEqual(RoomSidebarOrganization{}, DefaultRoomSidebarOrganization()) {
		t.Fatal("expected zero-value organization to equal DefaultRoomSidebarOrganization")
	}
	c := CloneRoomSidebarOrganization(a)
	c.ManualOrder = []string{"r2", "r1"}
	if RoomSidebarOrganizationsEqual(a, c) {
		t.Fatal("expected different manual order to compare unequal")
	}
	d := CloneRoomSidebarOrganization(a)
	delete(d.CollapsedSections, "custom:sec_1")
	if RoomSidebarOrganizationsEqual(a, d) {
		t.Fatal("expected different collapsed state to compare unequal")
	}
}

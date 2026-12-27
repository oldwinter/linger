package collaboration

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestNormalizeSidebarOrganizationValidAndDeduplicated(t *testing.T) {
	t.Parallel()
	longValidName := strings.Repeat("\u00e9", MaxSidebarCustomSectionNameRunes) // 48 multi-byte runes, 96 bytes
	normalized, err := NormalizeSidebarOrganization(httpapi.RoomSidebarOrganization{
		SortMode:    httpapi.RoomSidebarSortModeRunningFirst,
		PinnedOrder: []string{" pin_1 ", "", "pin_1", "pin_2"},
		ManualOrder: []string{"room_b", "room_a", "room_b", "   "},
		CustomSections: []httpapi.RoomSidebarCustomSection{
			{
				Id:      " sec_1 ",
				Name:    "  " + longValidName + "  ",
				RoomIds: []string{"room_1", "room_1", "", "room_2"},
			},
			{
				Id:      "sec_2",
				Name:    "Daily Ops",
				RoomIds: []string{"room_2", "room_3", "room_3"},
			},
		},
		CollapsedSections: map[string]bool{
			" custom:sec_1 ": true,
			"agents":         false,
			"   ":            true,
			"groups":         true,
		},
	})
	if err != nil {
		t.Fatalf("expected valid organization, got error: %v", err)
	}

	if normalized.SortMode != httpapi.RoomSidebarSortModeRunningFirst {
		t.Fatalf("sort_mode = %q, want %q", normalized.SortMode, httpapi.RoomSidebarSortModeRunningFirst)
	}
	if !slices.Equal(normalized.PinnedOrder, []string{"pin_1", "pin_2"}) {
		t.Fatalf("pinned_order = %v, want [pin_1 pin_2]", normalized.PinnedOrder)
	}
	if !slices.Equal(normalized.ManualOrder, []string{"room_b", "room_a"}) {
		t.Fatalf("manual_order = %v, want [room_b room_a]", normalized.ManualOrder)
	}
	if len(normalized.CustomSections) != 2 {
		t.Fatalf("custom_sections len = %d, want 2", len(normalized.CustomSections))
	}
	if normalized.CustomSections[0].Id != "sec_1" || normalized.CustomSections[0].Name != longValidName {
		t.Fatalf("unexpected section 0: %+v", normalized.CustomSections[0])
	}
	if !slices.Equal(normalized.CustomSections[0].RoomIds, []string{"room_1", "room_2"}) {
		t.Fatalf("section 0 room_ids = %v, want [room_1 room_2]", normalized.CustomSections[0].RoomIds)
	}
	// room_2 already belongs to sec_1, so sec_2 only keeps room_3.
	if !slices.Equal(normalized.CustomSections[1].RoomIds, []string{"room_3"}) {
		t.Fatalf("section 1 room_ids = %v, want [room_3]", normalized.CustomSections[1].RoomIds)
	}
	if len(normalized.CollapsedSections) != 2 || !normalized.CollapsedSections["custom:sec_1"] || !normalized.CollapsedSections["groups"] {
		t.Fatalf("collapsed_sections = %v, want {custom:sec_1:true, groups:true}", normalized.CollapsedSections)
	}
}

func TestNormalizeSidebarOrganizationCapsListsAndCollapsedKeys(t *testing.T) {
	t.Parallel()
	manyRooms := make([]string, 0, MaxSidebarOrderItems+25)
	for i := range MaxSidebarOrderItems + 25 {
		manyRooms = append(manyRooms, fmt.Sprintf("room_%04d", i))
	}
	manyCollapsed := make(map[string]bool, MaxSidebarCollapsedSections+15)
	for i := range MaxSidebarCollapsedSections + 15 {
		manyCollapsed[fmt.Sprintf("custom:sec_%03d", i)] = true
	}

	normalized, err := NormalizeSidebarOrganization(httpapi.RoomSidebarOrganization{
		SortMode:    httpapi.RoomSidebarSortModeManual,
		PinnedOrder: manyRooms,
		ManualOrder: manyRooms,
		CustomSections: []httpapi.RoomSidebarCustomSection{
			{Id: "sec_big", Name: "Big Group", RoomIds: manyRooms},
		},
		CollapsedSections: manyCollapsed,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(normalized.PinnedOrder) != MaxSidebarOrderItems {
		t.Fatalf("pinned_order len = %d, want %d", len(normalized.PinnedOrder), MaxSidebarOrderItems)
	}
	if len(normalized.ManualOrder) != MaxSidebarOrderItems {
		t.Fatalf("manual_order len = %d, want %d", len(normalized.ManualOrder), MaxSidebarOrderItems)
	}
	if len(normalized.CustomSections[0].RoomIds) != MaxSidebarSectionRoomIDs {
		t.Fatalf("section room_ids len = %d, want %d", len(normalized.CustomSections[0].RoomIds), MaxSidebarSectionRoomIDs)
	}
	if len(normalized.CollapsedSections) != MaxSidebarCollapsedSections {
		t.Fatalf("collapsed_sections len = %d, want %d", len(normalized.CollapsedSections), MaxSidebarCollapsedSections)
	}
	if !normalized.CollapsedSections["custom:sec_000"] || normalized.CollapsedSections["custom:sec_114"] {
		t.Fatalf("collapsed_sections cap should be deterministic in sorted key order")
	}
}

func TestNormalizeSidebarOrganizationEncodesNonNullEmptyCollections(t *testing.T) {
	t.Parallel()
	normalized, err := NormalizeSidebarOrganization(httpapi.RoomSidebarOrganization{
		SortMode: httpapi.RoomSidebarSortModeDefault,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	data, err := json.Marshal(normalized)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	got := string(data)
	for _, wantSub := range []string{
		`"sort_mode":"default"`,
		`"pinned_order":[]`,
		`"manual_order":[]`,
		`"custom_sections":[]`,
		`"collapsed_sections":{}`,
	} {
		if !strings.Contains(got, wantSub) {
			t.Fatalf("encoded JSON %s missing %s", got, wantSub)
		}
	}
}

func TestNormalizeSidebarOrganizationRejectsInvalidPayloads(t *testing.T) {
	t.Parallel()
	tooManySections := make([]httpapi.RoomSidebarCustomSection, 0, MaxSidebarCustomSections+1)
	for i := range MaxSidebarCustomSections + 1 {
		tooManySections = append(tooManySections, httpapi.RoomSidebarCustomSection{
			Id:   fmt.Sprintf("sec_%d", i),
			Name: fmt.Sprintf("Section %d", i),
		})
	}

	cases := map[string]httpapi.RoomSidebarOrganization{
		"empty sort mode": {
			SortMode: "",
		},
		"unknown sort mode": {
			SortMode: "alphabetical",
		},
		"too many custom sections": {
			SortMode:       httpapi.RoomSidebarSortModeDefault,
			CustomSections: tooManySections,
		},
		"blank section id": {
			SortMode: httpapi.RoomSidebarSortModeDefault,
			CustomSections: []httpapi.RoomSidebarCustomSection{
				{Id: "   ", Name: "Core"},
			},
		},
		"duplicate section id": {
			SortMode: httpapi.RoomSidebarSortModeDefault,
			CustomSections: []httpapi.RoomSidebarCustomSection{
				{Id: "sec_1", Name: "First"},
				{Id: " sec_1 ", Name: "Second"},
			},
		},
		"blank section name": {
			SortMode: httpapi.RoomSidebarSortModeDefault,
			CustomSections: []httpapi.RoomSidebarCustomSection{
				{Id: "sec_1", Name: "   "},
			},
		},
		"section name exceeds 48 runes": {
			SortMode: httpapi.RoomSidebarSortModeDefault,
			CustomSections: []httpapi.RoomSidebarCustomSection{
				{Id: "sec_1", Name: strings.Repeat("\u00e9", MaxSidebarCustomSectionNameRunes+1)},
			},
		},
		"section name contains control character": {
			SortMode: httpapi.RoomSidebarSortModeDefault,
			CustomSections: []httpapi.RoomSidebarCustomSection{
				{Id: "sec_1", Name: "Core\nLine"},
			},
		},
		"section id exceeds max length": {
			SortMode: httpapi.RoomSidebarSortModeDefault,
			CustomSections: []httpapi.RoomSidebarCustomSection{
				{Id: strings.Repeat("a", MaxSidebarSectionIDRunes+1), Name: "Core"},
			},
		},
		"room id exceeds max length": {
			SortMode:    httpapi.RoomSidebarSortModeDefault,
			PinnedOrder: []string{strings.Repeat("r", MaxSidebarRoomIDRunes+1)},
		},
		"collapsed key contains control char": {
			SortMode:          httpapi.RoomSidebarSortModeDefault,
			CollapsedSections: map[string]bool{"bad\x00key": true},
		},
	}

	for name, input := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := NormalizeSidebarOrganization(input); !errors.Is(err, ErrInvalidSidebarOrganization) {
				t.Fatalf("case %q: err = %v, want ErrInvalidSidebarOrganization", name, err)
			}
		})
	}
}

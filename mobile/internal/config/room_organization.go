package config

import (
	"encoding/json"
	"strings"
)

// RoomSidebarSortMode controls how Rooms are ordered in the mobile Rooms list.
// Values align 1:1 with Web & TeamHub cloud sync contracts.
type RoomSidebarSortMode string

const (
	// RoomSortModeDefault keeps pinned rooms first, followed by recent activity.
	RoomSortModeDefault RoomSidebarSortMode = "default"
	// RoomSortModeRunningFirst promotes rooms with active runs or running background tasks.
	RoomSortModeRunningFirst RoomSidebarSortMode = "running-first"
	// RoomSortModeManual orders rooms according to pinned_order and manual_order.
	RoomSortModeManual RoomSidebarSortMode = "manual"
)

const (
	// MaxRoomCustomSectionNameRunes limits custom section titles to 48 Unicode code points.
	MaxRoomCustomSectionNameRunes = 48
	// MaxRoomCustomSections caps the number of user-defined room sections per host/account.
	MaxRoomCustomSections = 50
)

// RoomCustomSection defines one user-created collapsible Room group.
type RoomCustomSection struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	RoomIDs []string `json:"room_ids"`
}

// RoomSidebarOrganization persists per-host/account Room ordering, custom groups,
// and collapsed section state. JSON field names are snake_case for 1:1 parity
// with the cross-device cloud sync contract.
type RoomSidebarOrganization struct {
	SortMode          RoomSidebarSortMode `json:"sort_mode"`
	PinnedOrder       []string            `json:"pinned_order"`
	ManualOrder       []string            `json:"manual_order"`
	CustomSections    []RoomCustomSection `json:"custom_sections"`
	CollapsedSections map[string]bool     `json:"collapsed_sections"`
}

// DefaultRoomSidebarOrganization returns a fresh, normalized default organization.
func DefaultRoomSidebarOrganization() RoomSidebarOrganization {
	return RoomSidebarOrganization{
		SortMode:          RoomSortModeDefault,
		PinnedOrder:       []string{},
		ManualOrder:       []string{},
		CustomSections:    []RoomCustomSection{},
		CollapsedSections: map[string]bool{},
	}
}

// IsValidRoomSidebarSortMode reports whether mode is one of the 3 canonical sort modes.
func IsValidRoomSidebarSortMode(mode RoomSidebarSortMode) bool {
	switch mode {
	case RoomSortModeDefault, RoomSortModeRunningFirst, RoomSortModeManual:
		return true
	default:
		return false
	}
}

// CustomSectionKey returns the canonical collapsed_sections map key for a custom section ID.
func CustomSectionKey(sectionID string) string {
	id := strings.TrimSpace(sectionID)
	if id == "" {
		return ""
	}
	return "custom:" + id
}

// TruncateRoomSectionName trims whitespace and truncates rawName to at most
// MaxRoomCustomSectionNameRunes Unicode runes.
func TruncateRoomSectionName(rawName string) string {
	trimmed := strings.TrimSpace(rawName)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) > MaxRoomCustomSectionNameRunes {
		trimmed = strings.TrimSpace(string(runes[:MaxRoomCustomSectionNameRunes]))
	}
	return trimmed
}

// NormalizeRoomSidebarOrganization validates and sanitizes a RoomSidebarOrganization
// so corrupt, partial, duplicate, or out-of-range values degrade safely.
func NormalizeRoomSidebarOrganization(raw RoomSidebarOrganization) RoomSidebarOrganization {
	out := DefaultRoomSidebarOrganization()

	mode := RoomSidebarSortMode(strings.ToLower(strings.TrimSpace(string(raw.SortMode))))
	if IsValidRoomSidebarSortMode(mode) {
		out.SortMode = mode
	}

	out.PinnedOrder = uniqueNonEmptyTrimmedStrings(raw.PinnedOrder)
	out.ManualOrder = uniqueNonEmptyTrimmedStrings(raw.ManualOrder)

	seenSectionIDs := make(map[string]struct{}, len(raw.CustomSections))
	assignedRooms := make(map[string]struct{})
	for _, sec := range raw.CustomSections {
		if len(out.CustomSections) >= MaxRoomCustomSections {
			break
		}
		id := strings.TrimSpace(sec.ID)
		name := TruncateRoomSectionName(sec.Name)
		if id == "" || name == "" {
			continue
		}
		if _, dup := seenSectionIDs[id]; dup {
			continue
		}
		seenSectionIDs[id] = struct{}{}

		roomIDs := make([]string, 0, len(sec.RoomIDs))
		for _, rid := range uniqueNonEmptyTrimmedStrings(sec.RoomIDs) {
			if _, taken := assignedRooms[rid]; taken {
				continue
			}
			assignedRooms[rid] = struct{}{}
			roomIDs = append(roomIDs, rid)
		}
		out.CustomSections = append(out.CustomSections, RoomCustomSection{
			ID:      id,
			Name:    name,
			RoomIDs: roomIDs,
		})
	}

	for key, collapsed := range raw.CollapsedSections {
		trimmedKey := strings.TrimSpace(key)
		if trimmedKey != "" && collapsed {
			out.CollapsedSections[trimmedKey] = true
		}
	}

	return out
}

// ParseRoomSidebarOrganizationJSON decodes untrusted or partially malformed JSON
// into a strictly normalized RoomSidebarOrganization. Non-object payloads or
// individual fields with wrong JSON types degrade safely instead of failing.
func ParseRoomSidebarOrganizationJSON(data []byte) RoomSidebarOrganization {
	if len(data) == 0 {
		return DefaultRoomSidebarOrganization()
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(data, &top); err != nil || top == nil {
		return DefaultRoomSidebarOrganization()
	}

	var parsed RoomSidebarOrganization
	if rawMode, ok := top["sort_mode"]; ok {
		var s string
		if json.Unmarshal(rawMode, &s) == nil {
			parsed.SortMode = RoomSidebarSortMode(s)
		}
	}
	if rawPinned, ok := top["pinned_order"]; ok {
		parsed.PinnedOrder = decodeLenientStringSlice(rawPinned)
	}
	if rawManual, ok := top["manual_order"]; ok {
		parsed.ManualOrder = decodeLenientStringSlice(rawManual)
	}
	if rawSections, ok := top["custom_sections"]; ok {
		var items []json.RawMessage
		if json.Unmarshal(rawSections, &items) == nil {
			for _, item := range items {
				var obj map[string]json.RawMessage
				if json.Unmarshal(item, &obj) != nil || obj == nil {
					continue
				}
				var id, name string
				if json.Unmarshal(obj["id"], &id) != nil {
					continue
				}
				if json.Unmarshal(obj["name"], &name) != nil {
					continue
				}
				var roomIDs []string
				if rawRooms, ok := obj["room_ids"]; ok {
					roomIDs = decodeLenientStringSlice(rawRooms)
				}
				parsed.CustomSections = append(parsed.CustomSections, RoomCustomSection{
					ID:      id,
					Name:    name,
					RoomIDs: roomIDs,
				})
			}
		}
	}
	if rawCollapsed, ok := top["collapsed_sections"]; ok {
		var rawMap map[string]json.RawMessage
		if json.Unmarshal(rawCollapsed, &rawMap) == nil && rawMap != nil {
			parsed.CollapsedSections = make(map[string]bool, len(rawMap))
			for k, v := range rawMap {
				var b bool
				if json.Unmarshal(v, &b) == nil && b {
					parsed.CollapsedSections[k] = true
				}
			}
		}
	}

	return NormalizeRoomSidebarOrganization(parsed)
}

func decodeLenientStringSlice(raw json.RawMessage) []string {
	var elems []json.RawMessage
	if json.Unmarshal(raw, &elems) != nil {
		return nil
	}
	out := make([]string, 0, len(elems))
	for _, elem := range elems {
		var s string
		if json.Unmarshal(elem, &s) == nil {
			out = append(out, s)
		}
	}
	return out
}

func uniqueNonEmptyTrimmedStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, item := range in {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

// CloneRoomSidebarOrganization returns an independent deep copy of org.
func CloneRoomSidebarOrganization(org RoomSidebarOrganization) RoomSidebarOrganization {
	norm := NormalizeRoomSidebarOrganization(org)
	out := RoomSidebarOrganization{
		SortMode:          norm.SortMode,
		PinnedOrder:       append([]string{}, norm.PinnedOrder...),
		ManualOrder:       append([]string{}, norm.ManualOrder...),
		CustomSections:    make([]RoomCustomSection, len(norm.CustomSections)),
		CollapsedSections: make(map[string]bool, len(norm.CollapsedSections)),
	}
	for i, sec := range norm.CustomSections {
		out.CustomSections[i] = RoomCustomSection{
			ID:      sec.ID,
			Name:    sec.Name,
			RoomIDs: append([]string{}, sec.RoomIDs...),
		}
	}
	for k, v := range norm.CollapsedSections {
		if v {
			out.CollapsedSections[k] = true
		}
	}
	return out
}

// IsDefaultRoomSidebarOrganization reports whether org has no custom sort,
// manual ordering, custom sections, or collapsed states.
func IsDefaultRoomSidebarOrganization(org RoomSidebarOrganization) bool {
	norm := NormalizeRoomSidebarOrganization(org)
	return norm.SortMode == RoomSortModeDefault &&
		len(norm.PinnedOrder) == 0 &&
		len(norm.ManualOrder) == 0 &&
		len(norm.CustomSections) == 0 &&
		len(norm.CollapsedSections) == 0
}

// RoomSidebarOrganizationsEqual reports whether a and b represent the exact
// same normalized Room sidebar organization.
func RoomSidebarOrganizationsEqual(a, b RoomSidebarOrganization) bool {
	na := NormalizeRoomSidebarOrganization(a)
	nb := NormalizeRoomSidebarOrganization(b)
	if na.SortMode != nb.SortMode {
		return false
	}
	if !equalStringSlices(na.PinnedOrder, nb.PinnedOrder) || !equalStringSlices(na.ManualOrder, nb.ManualOrder) {
		return false
	}
	if len(na.CustomSections) != len(nb.CustomSections) {
		return false
	}
	for i := range na.CustomSections {
		sa, sb := na.CustomSections[i], nb.CustomSections[i]
		if sa.ID != sb.ID || sa.Name != sb.Name || !equalStringSlices(sa.RoomIDs, sb.RoomIDs) {
			return false
		}
	}
	if len(na.CollapsedSections) != len(nb.CollapsedSections) {
		return false
	}
	for k, va := range na.CollapsedSections {
		if vb, ok := nb.CollapsedSections[k]; !ok || va != vb {
			return false
		}
	}
	return true
}

func equalStringSlices(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// RoomOrganizationScopeKey builds a stable local persistence scope key bound to
// the active host and account.
func RoomOrganizationScopeKey(hostID, accountID string) string {
	h := strings.TrimSpace(hostID)
	a := strings.TrimSpace(accountID)
	switch {
	case h != "" && a != "":
		return "host:" + h + ":account:" + a
	case a != "":
		return "account:" + a
	case h != "":
		return "host:" + h
	default:
		return "default"
	}
}

// RoomOrganizationHostFallbackKey builds the host-only fallback key used before
// an account identity has been hydrated for hostID.
func RoomOrganizationHostFallbackKey(hostID string) string {
	h := strings.TrimSpace(hostID)
	if h == "" {
		return ""
	}
	return "host:" + h
}

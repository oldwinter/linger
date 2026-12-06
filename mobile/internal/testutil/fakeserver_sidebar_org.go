package testutil

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
)

const (
	fakeSidebarOrgMaxBodyBytes       = 64 << 10
	fakeSidebarOrgMaxCustomSections  = 50
	fakeSidebarOrgMaxSectionName     = 48
	fakeSidebarOrgMaxSectionID       = 64
	fakeSidebarOrgMaxRoomID          = 128
	fakeSidebarOrgMaxCollapsedKey    = 128
	fakeSidebarOrgMaxOrderItems      = 500
	fakeSidebarOrgMaxSectionRoomIDs  = 500
	fakeSidebarOrgMaxCollapsedStates = 100
)

func defaultFakeSidebarOrganization() api.RoomSidebarOrganization {
	return api.RoomSidebarOrganization{
		SortMode:          "default",
		PinnedOrder:       []string{},
		ManualOrder:       []string{},
		CustomSections:    []api.RoomSidebarCustomSection{},
		CollapsedSections: map[string]bool{},
	}
}

func cloneFakeSidebarOrganization(in api.RoomSidebarOrganization) api.RoomSidebarOrganization {
	out := defaultFakeSidebarOrganization()
	if strings.TrimSpace(in.SortMode) != "" {
		out.SortMode = strings.TrimSpace(in.SortMode)
	}
	out.PinnedOrder = append([]string{}, in.PinnedOrder...)
	out.ManualOrder = append([]string{}, in.ManualOrder...)
	out.CustomSections = make([]api.RoomSidebarCustomSection, len(in.CustomSections))
	for i, sec := range in.CustomSections {
		out.CustomSections[i] = api.RoomSidebarCustomSection{
			ID:      sec.ID,
			Name:    sec.Name,
			RoomIDs: append([]string{}, sec.RoomIDs...),
		}
	}
	for k, v := range in.CollapsedSections {
		if v {
			out.CollapsedSections[k] = true
		}
	}
	return out
}

// SeedSidebarOrganization sets a saved cloud sidebar organization state for tenantID.
// When updatedAt is empty, the current UTC timestamp (RFC 3339) is assigned.
func (f *FakeServer) SeedSidebarOrganization(tenantID string, org api.RoomSidebarOrganization, updatedAt string) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		tid = f.TenantID
	}
	ts := strings.TrimSpace(updatedAt)
	if ts == "" {
		ts = time.Now().UTC().Format(time.RFC3339)
	}
	norm, err := normalizeFakeSidebarOrganization(org)
	if err != nil {
		norm = cloneFakeSidebarOrganization(org)
	}
	f.mu.Lock()
	if f.SidebarOrgByTenant == nil {
		f.SidebarOrgByTenant = map[string]api.RoomSidebarOrganizationState{}
	}
	f.SidebarOrgByTenant[tid] = api.RoomSidebarOrganizationState{
		Organization: norm,
		UpdatedAt:    ts,
	}
	f.mu.Unlock()
}

// ClearSidebarOrganization removes any saved sidebar organization for tenantID,
// returning GET /v0/tenants/:tenantId/sidebar-organization to its uninitialized state.
func (f *FakeServer) ClearSidebarOrganization(tenantID string) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		tid = f.TenantID
	}
	f.mu.Lock()
	delete(f.SidebarOrgByTenant, tid)
	f.mu.Unlock()
}

// SidebarOrganization returns a deep copy of the stored sidebar organization state for tenantID.
func (f *FakeServer) SidebarOrganization(tenantID string) api.RoomSidebarOrganizationState {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		tid = f.TenantID
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if st, ok := f.SidebarOrgByTenant[tid]; ok {
		return api.RoomSidebarOrganizationState{
			Organization: cloneFakeSidebarOrganization(st.Organization),
			UpdatedAt:    st.UpdatedAt,
		}
	}
	return api.RoomSidebarOrganizationState{
		Organization: defaultFakeSidebarOrganization(),
	}
}

func (f *FakeServer) serveSidebarOrgRoute(w http.ResponseWriter, r *http.Request) bool {
	path := r.URL.Path
	if !strings.HasPrefix(path, "/v0/tenants/") || !strings.HasSuffix(path, "/sidebar-organization") {
		return false
	}
	tenantID := extractMiddleSegment(path, "/v0/tenants/", "/sidebar-organization")
	if tenantID == "" || strings.Contains(tenantID, "/") {
		return false
	}

	f.mu.Lock()
	expectedTenant := f.TenantID
	f.mu.Unlock()
	if expectedTenant != "" && tenantID != expectedTenant {
		writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "tenant not found")
		return true
	}

	switch r.Method {
	case http.MethodGet:
		state := f.SidebarOrganization(tenantID)
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, state)
		return true

	case http.MethodPut:
		var req struct {
			Organization *api.RoomSidebarOrganization `json:"organization"`
		}
		limited := http.MaxBytesReader(w, r.Body, fakeSidebarOrgMaxBodyBytes)
		dec := json.NewDecoder(limited)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				writeJSONError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Sidebar organization request exceeds maximum allowed size")
				return true
			}
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Sidebar organization request must be a valid JSON object")
			return true
		}
		if err := dec.Decode(&struct{}{}); err != io.EOF {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain one JSON object")
			return true
		}
		if req.Organization == nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Sidebar organization payload is required")
			return true
		}
		normalized, err := normalizeFakeSidebarOrganization(*req.Organization)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Sidebar organization settings are invalid")
			return true
		}
		state := api.RoomSidebarOrganizationState{
			Organization: normalized,
			UpdatedAt:    time.Now().UTC().Format(time.RFC3339Nano),
		}
		f.mu.Lock()
		if f.SidebarOrgByTenant == nil {
			f.SidebarOrgByTenant = map[string]api.RoomSidebarOrganizationState{}
		}
		f.SidebarOrgByTenant[tenantID] = api.RoomSidebarOrganizationState{
			Organization: cloneFakeSidebarOrganization(state.Organization),
			UpdatedAt:    state.UpdatedAt,
		}
		f.mu.Unlock()
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, state)
		return true

	default:
		return false
	}
}

var errFakeInvalidSidebarOrg = errors.New("invalid sidebar organization")

func normalizeFakeSidebarOrganization(raw api.RoomSidebarOrganization) (api.RoomSidebarOrganization, error) {
	switch raw.SortMode {
	case "default", "running-first", "manual":
	default:
		return api.RoomSidebarOrganization{}, errFakeInvalidSidebarOrg
	}
	if len(raw.CustomSections) > fakeSidebarOrgMaxCustomSections {
		return api.RoomSidebarOrganization{}, errFakeInvalidSidebarOrg
	}
	pinned, err := normalizeFakeRoomIDList(raw.PinnedOrder, fakeSidebarOrgMaxOrderItems)
	if err != nil {
		return api.RoomSidebarOrganization{}, err
	}
	manual, err := normalizeFakeRoomIDList(raw.ManualOrder, fakeSidebarOrgMaxOrderItems)
	if err != nil {
		return api.RoomSidebarOrganization{}, err
	}

	sections := make([]api.RoomSidebarCustomSection, 0, len(raw.CustomSections))
	seenSecIDs := make(map[string]struct{}, len(raw.CustomSections))
	assignedRooms := make(map[string]struct{})
	for _, sec := range raw.CustomSections {
		id := strings.TrimSpace(sec.ID)
		if id == "" || utf8.RuneCountInString(id) > fakeSidebarOrgMaxSectionID || fakeHasControlRune(id) {
			return api.RoomSidebarOrganization{}, errFakeInvalidSidebarOrg
		}
		if _, dup := seenSecIDs[id]; dup {
			return api.RoomSidebarOrganization{}, errFakeInvalidSidebarOrg
		}
		seenSecIDs[id] = struct{}{}

		name := strings.TrimSpace(sec.Name)
		if name == "" || utf8.RuneCountInString(name) > fakeSidebarOrgMaxSectionName || fakeHasControlRune(name) {
			return api.RoomSidebarOrganization{}, errFakeInvalidSidebarOrg
		}

		roomIDs := make([]string, 0, min(len(sec.RoomIDs), fakeSidebarOrgMaxSectionRoomIDs))
		for _, rawRID := range sec.RoomIDs {
			rid := strings.TrimSpace(rawRID)
			if rid == "" {
				continue
			}
			if utf8.RuneCountInString(rid) > fakeSidebarOrgMaxRoomID || fakeHasControlRune(rid) {
				return api.RoomSidebarOrganization{}, errFakeInvalidSidebarOrg
			}
			if _, taken := assignedRooms[rid]; taken {
				continue
			}
			if len(roomIDs) >= fakeSidebarOrgMaxSectionRoomIDs {
				break
			}
			assignedRooms[rid] = struct{}{}
			roomIDs = append(roomIDs, rid)
		}
		sections = append(sections, api.RoomSidebarCustomSection{
			ID:      id,
			Name:    name,
			RoomIDs: roomIDs,
		})
	}

	collapsedKeys := make([]string, 0, len(raw.CollapsedSections))
	seenCollapsed := make(map[string]struct{}, len(raw.CollapsedSections))
	for rawKey, collapsed := range raw.CollapsedSections {
		if !collapsed {
			continue
		}
		key := strings.TrimSpace(rawKey)
		if key == "" {
			continue
		}
		if utf8.RuneCountInString(key) > fakeSidebarOrgMaxCollapsedKey || fakeHasControlRune(key) {
			return api.RoomSidebarOrganization{}, errFakeInvalidSidebarOrg
		}
		if _, dup := seenCollapsed[key]; dup {
			continue
		}
		seenCollapsed[key] = struct{}{}
		collapsedKeys = append(collapsedKeys, key)
	}
	if len(collapsedKeys) > fakeSidebarOrgMaxCollapsedStates {
		sort.Strings(collapsedKeys)
		collapsedKeys = collapsedKeys[:fakeSidebarOrgMaxCollapsedStates]
	}
	collapsed := make(map[string]bool, len(collapsedKeys))
	for _, key := range collapsedKeys {
		collapsed[key] = true
	}

	return api.RoomSidebarOrganization{
		SortMode:          raw.SortMode,
		PinnedOrder:       pinned,
		ManualOrder:       manual,
		CustomSections:    sections,
		CollapsedSections: collapsed,
	}, nil
}

func normalizeFakeRoomIDList(raw []string, maxItems int) ([]string, error) {
	out := make([]string, 0, min(len(raw), maxItems))
	seen := make(map[string]struct{}, min(len(raw), maxItems))
	for _, item := range raw {
		rid := strings.TrimSpace(item)
		if rid == "" {
			continue
		}
		if utf8.RuneCountInString(rid) > fakeSidebarOrgMaxRoomID || fakeHasControlRune(rid) {
			return nil, errFakeInvalidSidebarOrg
		}
		if _, dup := seen[rid]; dup {
			continue
		}
		if len(out) >= maxItems {
			break
		}
		seen[rid] = struct{}{}
		out = append(out, rid)
	}
	return out, nil
}

func fakeHasControlRune(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

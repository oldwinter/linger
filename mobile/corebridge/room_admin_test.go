package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type fakeRoomInspectClient struct {
	baseURL    string
	room       api.Room
	roomErr    error
	members    api.RoomMemberPage
	membersErr error
	pins       []api.Message
	pinsErr    error
	docs       api.DocumentPage
	docsErr    error
	teamMd     api.TeamMdDocument
	teamMdErr  error
	shares     []api.RoomHistoryShare
	sharesErr  error
	ctxTel     api.RoomContextTelemetryList
	ctxTelErr  error
}

func (f *fakeRoomInspectClient) BaseURL() string { return f.baseURL }

func (f *fakeRoomInspectClient) GetRoom(_ context.Context, _ string) (api.Room, error) {
	return f.room, f.roomErr
}

func (f *fakeRoomInspectClient) ListRoomMembers(_ context.Context, _ string) (api.RoomMemberPage, error) {
	return f.members, f.membersErr
}

func (f *fakeRoomInspectClient) ListMessagePins(_ context.Context, _ string) ([]api.Message, error) {
	return f.pins, f.pinsErr
}

func (f *fakeRoomInspectClient) ListRoomDocuments(_ context.Context, _ string, _ int, _ string) (api.DocumentPage, error) {
	return f.docs, f.docsErr
}

func (f *fakeRoomInspectClient) GetRoomTeamMd(_ context.Context, _ string) (api.TeamMdDocument, error) {
	return f.teamMd, f.teamMdErr
}

func (f *fakeRoomInspectClient) ListRoomHistoryShares(_ context.Context, _ string) ([]api.RoomHistoryShare, error) {
	return f.shares, f.sharesErr
}

func (f *fakeRoomInspectClient) GetRoomContextTelemetry(_ context.Context, roomID, _ string) (api.RoomContextTelemetryList, error) {
	if f.ctxTelErr != nil {
		return api.RoomContextTelemetryList{}, f.ctxTelErr
	}
	if f.ctxTel.RoomID == "" && len(f.ctxTel.Items) == 0 {
		return api.RoomContextTelemetryList{RoomID: roomID, Items: []api.RoomAgentContextTelemetry{}}, nil
	}
	return f.ctxTel, nil
}

func TestInspectRoomConcurrentlyReportsPartialFailuresAndIgnores404TeamMd(t *testing.T) {
	t.Parallel()
	tok := "tok_abc"
	client := &fakeRoomInspectClient{
		baseURL: "https://teamhub.example.com:8443",
		room: api.Room{
			ID:          "room_1",
			TenantID:    "ten_1",
			Kind:        "group",
			Name:        "Updated Name",
			Description: strPtr("Fresh topic"),
		},
		members: api.RoomMemberPage{
			Items: []api.RoomMember{
				{RoomID: "room_1", Actor: api.ActorRef{ID: "act_1", Kind: "human", DisplayName: "Alex"}, Role: "owner"},
			},
		},
		pinsErr: errors.New("pins timeout"),
		docs: api.DocumentPage{
			Items: []api.Document{{ID: "doc_1", Title: "Launch Plan", Format: "markdown"}},
		},
		teamMdErr: &api.APIError{StatusCode: http.StatusNotFound, Code: "NOT_FOUND", Message: "no team.md"},
		shares: []api.RoomHistoryShare{
			{ID: "sh_1", RoomName: "Updated Name", MessageCount: 7, Token: &tok},
		},
	}

	snap := state.Snapshot{
		Rooms: []api.RoomListItem{
			{ID: "room_1", TenantID: "ten_1", Kind: "group", Name: "Old Name", UnreadMessageCount: 3},
		},
	}

	got := inspectRoomConcurrently(t.Context(), client, snap, "room_1")
	if got.Room == nil || got.Room.Name != "Updated Name" || got.Room.UnreadMessageCount != 3 {
		t.Fatalf("expected merged room with fresh name and preserved unread count, got %+v", got.Room)
	}
	if len(got.Members) != 1 || got.Members[0].Actor.ID != "act_1" {
		t.Fatalf("expected 1 member, got %+v", got.Members)
	}
	if len(got.Pins) != 0 || got.Errors.Pins == "" {
		t.Fatalf("expected pins partial error with empty slice, got pins=%+v err=%q", got.Pins, got.Errors.Pins)
	}
	if len(got.Documents) != 1 || got.Documents[0].ID != "doc_1" {
		t.Fatalf("expected 1 document, got %+v", got.Documents)
	}
	if got.TeamMd != nil || got.Errors.TeamMd != "" {
		t.Fatalf("expected 404 team.md to be empty without error, got teamMd=%+v err=%q", got.TeamMd, got.Errors.TeamMd)
	}
	if len(got.Shares) != 1 || got.Shares[0].ShareURL != "https://teamhub.example.com:8443/shared-room-history#tok_abc" {
		t.Fatalf("expected share with resolved URL, got %+v", got.Shares)
	}
	if got.Errors.Room != "" || got.Errors.Members != "" || got.Errors.Documents != "" || got.Errors.Shares != "" {
		t.Fatalf("unexpected non-pins section errors: %+v", got.Errors)
	}
}

func TestInspectRoomConcurrentlyReportsNon404TeamMdError(t *testing.T) {
	t.Parallel()
	client := &fakeRoomInspectClient{
		roomErr:   errors.New("room unavailable"),
		teamMdErr: &api.APIError{StatusCode: http.StatusInternalServerError, Code: "INTERNAL", Message: "boom"},
	}
	got := inspectRoomConcurrently(t.Context(), client, state.Snapshot{}, "room_missing")
	if got.Errors.Room == "" || got.Errors.TeamMd == "" {
		t.Fatalf("expected room and team_md errors, got %+v", got.Errors)
	}
	if got.Members == nil || got.Pins == nil || got.Documents == nil || got.Shares == nil {
		t.Fatalf("expected all slices non-nil, got %+v", got)
	}
}

func TestBuildRoomHistoryShareURL(t *testing.T) {
	t.Parallel()
	tok := "abc123"
	if got := buildRoomHistoryShareURL("https://hub.linger.dev/api", api.RoomHistoryShare{Token: &tok}); got != "https://hub.linger.dev/shared-room-history#abc123" {
		t.Fatalf("unexpected full url %q", got)
	}
	if got := buildRoomHistoryShareURL("", api.RoomHistoryShare{Token: &tok}); got != "/shared-room-history#abc123" {
		t.Fatalf("unexpected relative url %q", got)
	}
	if got := buildRoomHistoryShareURL("https://hub.linger.dev", api.RoomHistoryShare{}); got != "" {
		t.Fatalf("expected empty url without token, got %q", got)
	}
}

func startConnectedFakeServerRuntime(t *testing.T) (*Runtime, *testutil.FakeServer, *[]string, *sync.Mutex) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	// Wrap FakeServer in a test-local proxy that adds GET/PATCH /v0/rooms/:roomId
	// without modifying shared internal/testutil files or mutating srv.Rooms
	// concurrently with FakeServer.serveHTTP.
	var proxyMu sync.Mutex
	var proxyEndpoints []string
	roomMeta := make(map[string]api.Room, len(srv.Rooms))
	for _, rm := range srv.Rooms {
		roomMeta[rm.ID] = api.Room{
			ID:          rm.ID,
			TenantID:    rm.TenantID,
			Kind:        rm.Kind,
			Name:        rm.Name,
			Description: rm.Description,
			CreatedBy:   rm.CreatedBy,
			ArchivedAt:  rm.ArchivedAt,
			CreatedAt:   rm.CreatedAt,
			UpdatedAt:   rm.UpdatedAt,
		}
	}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasPrefix(p, "/v0/rooms/") && !strings.Contains(strings.TrimPrefix(p, "/v0/rooms/"), "/") {
			roomID := strings.TrimPrefix(p, "/v0/rooms/")
			proxyMu.Lock()
			proxyEndpoints = append(proxyEndpoints, r.Method+" "+p)
			switch r.Method {
			case http.MethodGet:
				if rm, ok := roomMeta[roomID]; ok {
					proxyMu.Unlock()
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(rm)
					return
				}
				proxyMu.Unlock()
			case http.MethodPatch:
				proxyMu.Unlock()
				var body struct {
					Name        *string `json:"name"`
					Description *string `json:"description"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				proxyMu.Lock()
				if rm, ok := roomMeta[roomID]; ok {
					if body.Name != nil {
						rm.Name = *body.Name
					}
					if body.Description != nil {
						rm.Description = body.Description
					}
					rm.UpdatedAt = time.Now().UTC()
					roomMeta[roomID] = rm
					proxyMu.Unlock()
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(rm)
					return
				}
				proxyMu.Unlock()
			default:
				proxyMu.Unlock()
			}
		}
		srv.Server.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              proxy.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt, srv, &proxyEndpoints, &proxyMu
}

func TestRoomAdminActionsAgainstFakeServer(t *testing.T) {
	t.Parallel()
	rt, srv, proxyEndpoints, proxyMu := startConnectedFakeServerRuntime(t)
	roomID := srv.Rooms[0].ID

	// 1. rooms.inspect
	raw, err := rt.Dispatch([]byte(`{"type":"rooms.inspect","payload":{"room_id":"` + roomID + `"}}`))
	if err != nil {
		t.Fatalf("rooms.inspect: %v (%s)", err, string(raw))
	}
	var inspectResp struct {
		OK   bool           `json:"ok"`
		Data RoomInspectDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &inspectResp); err != nil || !inspectResp.OK {
		t.Fatalf("decode inspect: %v (%s)", err, string(raw))
	}
	if inspectResp.Data.Room == nil || inspectResp.Data.Room.ID != roomID {
		t.Fatalf("expected room %s, got %+v", roomID, inspectResp.Data.Room)
	}
	if len(inspectResp.Data.Members) < 2 || len(inspectResp.Data.Pins) == 0 || len(inspectResp.Data.Documents) == 0 || inspectResp.Data.TeamMd == nil || len(inspectResp.Data.Shares) == 0 {
		t.Fatalf("expected all inspect sections populated, got %+v", inspectResp.Data)
	}
	if inspectResp.Data.Errors != (RoomInspectErrorsDTO{}) {
		t.Fatalf("expected zero partial errors, got %+v", inspectResp.Data.Errors)
	}

	// 2. rooms.update
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.update","payload":{"room_id":"` + roomID + `","name":"Renamed Room","description":"Updated topic"}}`)); err != nil {
		t.Fatalf("rooms.update: %v (%s)", err, string(raw))
	}
	proxyMu.Lock()
	seenProxy := slices.Clone(*proxyEndpoints)
	proxyMu.Unlock()
	if !slices.Contains(seenProxy, "PATCH /v0/rooms/"+roomID) {
		t.Fatalf("expected PATCH /v0/rooms/%s in %v", roomID, seenProxy)
	}

	// 3. rooms.addMember & rooms.removeMember
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.addMember","payload":{"room_id":"` + roomID + `","actor_id":"act_agent_2"}}`)); err != nil {
		t.Fatalf("rooms.addMember: %v (%s)", err, string(raw))
	}
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.removeMember","payload":{"room_id":"` + roomID + `","actor_id":"act_agent_2"}}`)); err != nil {
		t.Fatalf("rooms.removeMember: %v (%s)", err, string(raw))
	}
	endpoints := srv.SnapshotRequestedEndpoints()
	if !slices.Contains(endpoints, "PUT /v0/rooms/"+roomID+"/members/act_agent_2") ||
		!slices.Contains(endpoints, "DELETE /v0/rooms/"+roomID+"/members/act_agent_2") {
		t.Fatalf("expected member put & delete endpoints, got %v", endpoints)
	}

	// 4. rooms.createShare & rooms.revokeShare
	shareRaw, err := rt.Dispatch([]byte(`{"type":"rooms.createShare","payload":{"room_id":"` + roomID + `"}}`))
	if err != nil {
		t.Fatalf("rooms.createShare: %v (%s)", err, string(shareRaw))
	}
	var shareResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Share    RoomHistoryShareDTO `json:"share"`
			ShareURL string              `json:"share_url"`
		} `json:"data"`
	}
	if err := json.Unmarshal(shareRaw, &shareResp); err != nil || !shareResp.OK {
		t.Fatalf("decode createShare: %v (%s)", err, string(shareRaw))
	}
	if !strings.Contains(shareResp.Data.ShareURL, "/shared-room-history#share_tok_1") {
		t.Fatalf("expected resolved share_url, got %+v", shareResp.Data)
	}
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.revokeShare","payload":{"room_id":"` + roomID + `","share_id":"` + shareResp.Data.Share.ID + `"}}`)); err != nil {
		t.Fatalf("rooms.revokeShare: %v (%s)", err, string(raw))
	}

	// 5. rooms.archive (archive then restore)
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.archive","payload":{"room_id":"` + roomID + `","archived":true}}`)); err != nil {
		t.Fatalf("rooms.archive true: %v (%s)", err, string(raw))
	}
	snapRaw, _ := rt.Snapshot([]byte(`{"scopes":["rooms"]}`))
	var roomsSnap struct {
		Data struct {
			Rooms RoomsScopeDTO `json:"rooms"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snapRaw, &roomsSnap); err != nil {
		t.Fatalf("unmarshal rooms snapshot: %v", err)
	}
	var archivedFound bool
	for _, rm := range roomsSnap.Data.Rooms.Rooms {
		if rm.ID == roomID && rm.ArchivedAt != nil {
			archivedFound = true
		}
	}
	if !archivedFound {
		t.Fatalf("expected room %s archived in snapshot, got %+v", roomID, roomsSnap.Data.Rooms.Rooms)
	}
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.archive","payload":{"room_id":"` + roomID + `","archived":false}}`)); err != nil {
		t.Fatalf("rooms.archive false: %v (%s)", err, string(raw))
	}
}

func TestRoomSectionOrganizeActionsAndValidation(t *testing.T) {
	t.Parallel()
	rt := startDemoRuntime(t)

	// Create two custom sections, first with an initial room.
	raw1, err := rt.Dispatch([]byte(`{"type":"rooms.section.create","payload":{"name":"Projects","initial_room_id":"room_release"}}`))
	if err != nil {
		t.Fatalf("create section 1: %v (%s)", err, string(raw1))
	}
	var createResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Section      config.RoomCustomSection       `json:"section"`
			Organization config.RoomSidebarOrganization `json:"organization"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw1, &createResp); err != nil || !createResp.OK {
		t.Fatalf("decode create section 1: %v (%s)", err, string(raw1))
	}
	sec1ID := createResp.Data.Section.ID
	if sec1ID == "" || !slices.Equal(createResp.Data.Section.RoomIDs, []string{"room_release"}) {
		t.Fatalf("unexpected created section: %+v", createResp.Data.Section)
	}

	// Duplicate name returns structured SECTION_NAME_DUPLICATE code.
	dupRaw, dupErr := rt.Dispatch([]byte(`{"type":"rooms.section.create","payload":{"name":"projects"}}`))
	if dupErr == nil || !strings.Contains(string(dupRaw), `"SECTION_NAME_DUPLICATE"`) {
		t.Fatalf("expected SECTION_NAME_DUPLICATE, got %s (%v)", string(dupRaw), dupErr)
	}

	raw2, err := rt.Dispatch([]byte(`{"type":"rooms.section.create","payload":{"name":"Personal"}}`))
	if err != nil {
		t.Fatalf("create section 2: %v (%s)", err, string(raw2))
	}
	var createResp2 struct {
		Data struct {
			Section config.RoomCustomSection `json:"section"`
		} `json:"data"`
	}
	_ = json.Unmarshal(raw2, &createResp2)
	sec2ID := createResp2.Data.Section.ID

	// Rename section 2.
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.section.rename","payload":{"section_id":"` + sec2ID + `","name":"Focus"}}`)); err != nil {
		t.Fatalf("rename section: %v (%s)", err, string(raw))
	}

	// Assign another room into section 1, then move room up inside section 1.
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.section.assign","payload":{"room_id":"room_design","section_id":"` + sec1ID + `"}}`)); err != nil {
		t.Fatalf("assign room: %v (%s)", err, string(raw))
	}
	moveRoomPayload, _ := json.Marshal(map[string]any{
		"room_id":           "room_design",
		"section_kind":      "custom",
		"custom_section_id": sec1ID,
		"section_room_ids":  []string{"room_release", "room_design"},
		"direction":         "up",
	})
	moveRoomReq, _ := json.Marshal(ActionRequest{Type: "rooms.section.move", Payload: moveRoomPayload})
	if raw, err := rt.Dispatch(moveRoomReq); err != nil {
		t.Fatalf("move room in section: %v (%s)", err, string(raw))
	}

	// Reorder custom section 2 up above section 1.
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.section.move","payload":{"section_id":"` + sec2ID + `","direction":"up"}}`)); err != nil {
		t.Fatalf("move section order: %v (%s)", err, string(raw))
	}

	// Toggle collapse on section 1.
	collapseKey := config.CustomSectionKey(sec1ID)
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.section.toggleCollapse","payload":{"section_id":"` + collapseKey + `"}}`)); err != nil {
		t.Fatalf("toggle collapse: %v (%s)", err, string(raw))
	}

	// Set sort mode to running-first, then manual.
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.setSortMode","payload":{"sort_mode":"running-first"}}`)); err != nil {
		t.Fatalf("setSortMode running-first: %v (%s)", err, string(raw))
	}
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.setSortMode","payload":{"sort_mode":"manual","current_unpinned_order":["room_notes","room_design"]}}`)); err != nil {
		t.Fatalf("setSortMode manual: %v (%s)", err, string(raw))
	}

	// Verify rooms snapshot mirrors the persisted organization.
	snapRaw, err := rt.Snapshot([]byte(`{"scopes":["rooms"]}`))
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var snapResp struct {
		Data struct {
			Rooms RoomsScopeDTO `json:"rooms"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snapRaw, &snapResp); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	org := snapResp.Data.Rooms.Organization
	if org.SortMode != config.RoomSortModeManual {
		t.Fatalf("expected manual sort_mode, got %q", org.SortMode)
	}
	if len(org.CustomSections) != 2 || org.CustomSections[0].ID != sec2ID || org.CustomSections[0].Name != "Focus" {
		t.Fatalf("expected Focus reordered first, got %+v", org.CustomSections)
	}
	if !slices.Equal(org.CustomSections[1].RoomIDs, []string{"room_design", "room_release"}) {
		t.Fatalf("expected room_design moved before room_release, got %+v", org.CustomSections[1].RoomIDs)
	}
	if !org.CollapsedSections[collapseKey] {
		t.Fatalf("expected %s collapsed, got %+v", collapseKey, org.CollapsedSections)
	}

	// Delete section 2.
	if raw, err := rt.Dispatch([]byte(`{"type":"rooms.section.delete","payload":{"section_id":"` + sec2ID + `"}}`)); err != nil {
		t.Fatalf("delete section: %v (%s)", err, string(raw))
	}
	if len(rt.Store().RoomOrganization().CustomSections) != 1 {
		t.Fatalf("expected 1 section remaining after delete, got %+v", rt.Store().RoomOrganization().CustomSections)
	}

	// Invalid payloads rejected cleanly.
	for _, bad := range []string{
		`{"type":"rooms.setSortMode","payload":{"sort_mode":"alphabetical"}}`,
		`{"type":"rooms.section.move","payload":{"section_id":"` + sec1ID + `","direction":"sideways"}}`,
		`{"type":"rooms.section.rename","payload":{"section_id":"missing","name":"Valid"}}`,
		`{"type":"rooms.update","payload":{"room_id":"room_acme","name":"   "}}`,
	} {
		if _, err := rt.Dispatch([]byte(bad)); err == nil {
			t.Fatalf("expected error for %s", bad)
		}
	}
}

func TestRoomAdminDemoModeRoundTrip(t *testing.T) {
	t.Parallel()
	rt := startDemoRuntime(t)

	// Inspect demo room
	raw, err := rt.Dispatch([]byte(`{"type":"rooms.inspect","payload":{"room_id":"room_acme"}}`))
	if err != nil {
		t.Fatalf("demo inspect: %v (%s)", err, string(raw))
	}
	var inspectResp struct {
		OK   bool           `json:"ok"`
		Data RoomInspectDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &inspectResp); err != nil || !inspectResp.OK {
		t.Fatalf("decode demo inspect: %v (%s)", err, string(raw))
	}
	if inspectResp.Data.Room == nil || inspectResp.Data.TeamMd == nil || len(inspectResp.Data.Members) < 2 {
		t.Fatalf("unexpected demo inspect data: %+v", inspectResp.Data)
	}

	// Update, add/remove member, create/revoke share, archive/restore in demo mode
	if _, err := rt.Dispatch([]byte(`{"type":"rooms.update","payload":{"room_id":"room_acme","name":"Acme v2","description":"Updated"}}`)); err != nil {
		t.Fatalf("demo update: %v", err)
	}
	if _, err := rt.Dispatch([]byte(`{"type":"rooms.addMember","payload":{"room_id":"room_acme","actor_id":"act_crane"}}`)); err != nil {
		t.Fatalf("demo addMember: %v", err)
	}
	if _, err := rt.Dispatch([]byte(`{"type":"rooms.removeMember","payload":{"room_id":"room_acme","actor_id":"act_crane"}}`)); err != nil {
		t.Fatalf("demo removeMember: %v", err)
	}
	shareRaw, err := rt.Dispatch([]byte(`{"type":"rooms.createShare","payload":{"room_id":"room_acme"}}`))
	if err != nil {
		t.Fatalf("demo createShare: %v", err)
	}
	var shareResp struct {
		Data struct {
			Share RoomHistoryShareDTO `json:"share"`
		} `json:"data"`
	}
	_ = json.Unmarshal(shareRaw, &shareResp)
	if shareResp.Data.Share.ID == "" || !strings.Contains(shareResp.Data.Share.ShareURL, "/shared-room-history#") {
		t.Fatalf("unexpected demo share: %+v", shareResp.Data.Share)
	}
	if _, err := rt.Dispatch([]byte(`{"type":"rooms.revokeShare","payload":{"room_id":"room_acme","share_id":"` + shareResp.Data.Share.ID + `"}}`)); err != nil {
		t.Fatalf("demo revokeShare: %v", err)
	}
	if _, err := rt.Dispatch([]byte(`{"type":"rooms.archive","payload":{"room_id":"room_acme","archived":true}}`)); err != nil {
		t.Fatalf("demo archive: %v", err)
	}
}

func TestRoomAdminDisconnectedAndInvalidPayloads(t *testing.T) {
	t.Parallel()
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	for _, body := range []string{
		`{"type":"rooms.inspect","payload":{}}`,
		`{"type":"rooms.update","payload":{"room_id":"r1"}}`,
		`{"type":"rooms.addMember","payload":{"room_id":"r1"}}`,
		`{"type":"rooms.removeMember","payload":{"room_id":"r1"}}`,
		`{"type":"rooms.createShare","payload":{}}`,
		`{"type":"rooms.revokeShare","payload":{"room_id":"r1"}}`,
		`{"type":"rooms.archive","payload":{}}`,
		`{"type":"rooms.section.rename","payload":{}}`,
		`{"type":"rooms.section.delete","payload":{}}`,
		`{"type":"rooms.section.assign","payload":{}}`,
		`{"type":"rooms.section.move","payload":{"direction":"up"}}`,
		`{"type":"rooms.section.toggleCollapse","payload":{}}`,
	} {
		raw, dErr := rt.Dispatch([]byte(body))
		if dErr == nil || !strings.Contains(string(raw), `"INVALID_PAYLOAD"`) {
			t.Fatalf("%s: expected INVALID_PAYLOAD, got %s (%v)", body, string(raw), dErr)
		}
	}

	raw, dErr := rt.Dispatch([]byte(`{"type":"rooms.inspect","payload":{"room_id":"r1"}}`))
	if dErr == nil || !strings.Contains(string(raw), `"NOT_CONNECTED"`) {
		t.Fatalf("expected NOT_CONNECTED when offline, got %s (%v)", string(raw), dErr)
	}
}

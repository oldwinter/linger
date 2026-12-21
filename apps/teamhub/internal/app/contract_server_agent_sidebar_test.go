package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var sidebarReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/sidebar",
}

type fakeAgentSidebarService struct {
	detail       collaboration.SidebarOrganizationDetail
	err          error
	lastActor    collaboration.SidebarAgentActor
	lastCreate   collaboration.SidebarGroupCreateInput
	lastRename   collaboration.SidebarGroupRenameInput
	lastDelete   collaboration.SidebarGroupDeleteInput
	lastAdd      collaboration.SidebarGroupRoomsInput
	lastRemove   collaboration.SidebarGroupRoomsInput
	lastSort     collaboration.SidebarSortInput
	lastCollapse collaboration.SidebarCollapseInput
	lastPin      collaboration.SidebarPinInput
}

func (f *fakeAgentSidebarService) GetRoomSidebarOrganizationDetail(_ context.Context, accountID, tenantID string) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = collaboration.SidebarAgentActor{SponsorAccount: accountID, TenantID: tenantID}
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) CreateSidebarCustomSection(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupCreateInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastCreate = input
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) RenameSidebarCustomSection(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupRenameInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastRename = input
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) DeleteSidebarCustomSection(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupDeleteInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastDelete = input
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) AddRoomsToSidebarCustomSection(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupRoomsInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastAdd = input
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) RemoveRoomsFromSidebarCustomSection(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupRoomsInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastRemove = input
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) SetSidebarSortMode(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarSortInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastSort = input
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) SetSidebarSectionCollapsed(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarCollapseInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastCollapse = input
	return f.detail, f.err
}

func (f *fakeAgentSidebarService) SetSidebarRoomPins(_ context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarPinInput) (collaboration.SidebarOrganizationDetail, error) {
	f.lastActor = actor
	f.lastPin = input
	return f.detail, f.err
}

func sampleSidebarDetail() collaboration.SidebarOrganizationDetail {
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	return collaboration.SidebarOrganizationDetail{
		State: httpapi.RoomSidebarOrganizationState{
			Organization: httpapi.RoomSidebarOrganization{
				SortMode:    httpapi.RoomSidebarSortModeRunningFirst,
				PinnedOrder: []string{"room_pin_1"},
				ManualOrder: []string{"room_group_1"},
				CustomSections: []httpapi.RoomSidebarCustomSection{
					{
						Id:      "sec_life",
						Name:    "Daily Life",
						RoomIds: []string{"room_direct_1", "room_group_1"},
					},
				},
				CollapsedSections: map[string]bool{"custom:sec_life": true},
			},
			UpdatedAt: &now,
		},
		Rooms: []collaboration.SidebarRoomSummary{
			{RoomID: "room_pin_1", Name: "Control Center", Kind: "direct", DirectAgentActorID: "actor_anotherme", Pinned: true},
			{RoomID: "room_direct_1", Name: "Health Bot", Kind: "direct", DirectAgentActorID: "actor_bot_1", Pinned: false},
			{RoomID: "room_group_1", Name: "Life Squad", Kind: "group", Pinned: false},
			{RoomID: "room_ungrouped_1", Name: "Work Ops", Kind: "group", Pinned: false},
		},
		AffectedSectionID: "sec_life",
		ResolvedRoomIDs:   []string{"room_direct_1", "room_group_1"},
	}
}

func newSidebarTestApp(auth agentauth.Authorization, authErr error, svc agentSidebarService) *App {
	return &App{
		agentAuth:    stubCliFacadeAuthorizer{auth: auth, err: authErr},
		agentSidebar: svc,
	}
}

func sidebarAnotherMeAuth() agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_anotherme_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		},
		SponsorAccountID: "acct_sponsor_1",
		RoomID:           "room_meta_1",
		PolicyMode:       agentcredential.PolicyModeDefault,
	}
}

func TestAgentSidebarHandlersHappyPathAndProjection(t *testing.T) {
	t.Parallel()

	svc := &fakeAgentSidebarService{detail: sampleSidebarDetail()}
	app := newSidebarTestApp(sidebarAnotherMeAuth(), nil, svc)

	// GET /api/agent/v1/sidebar projects pinned, grouped, and ungrouped rooms cleanly.
	rec := invokeAgentJSON(app.getAgentSidebarOrganization, http.MethodGet, "/api/agent/v1/sidebar", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status=%d body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", got)
	}
	var resp teamhubagentapi.AgentSidebarOrganizationResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.SortMode != teamhubagentapi.AgentSidebarSortModeRunningFirst {
		t.Fatalf("sort_mode=%q want running-first", resp.SortMode)
	}
	if len(resp.CustomSections) != 1 || !resp.CustomSections[0].Collapsed || len(resp.CustomSections[0].Rooms) != 2 {
		t.Fatalf("unexpected custom_sections: %+v", resp.CustomSections)
	}
	if len(resp.PinnedRooms) != 1 || resp.PinnedRooms[0].RoomId != "room_pin_1" {
		t.Fatalf("unexpected pinned_rooms: %+v", resp.PinnedRooms)
	}
	if len(resp.UngroupedRooms) != 1 || resp.UngroupedRooms[0].RoomId != "room_ungrouped_1" {
		t.Fatalf("unexpected ungrouped_rooms: %+v", resp.UngroupedRooms)
	}

	// POST /api/agent/v1/sidebar/groups forwards inputs + operation ID.
	rec = invokeAgentJSON(app.createAgentSidebarGroup, http.MethodPost, "/api/agent/v1/sidebar/groups", map[string]any{
		"name":         "Daily Life",
		"id":           "sec_life",
		"room_ids":     []string{"room_group_1"},
		"agent_ids":    []string{"actor_bot_1"},
		"collapsed":    true,
		"operation_id": "op-create-1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("create status=%d body=%s", rec.Code, rec.Body.String())
	}
	if svc.lastCreate.Name != "Daily Life" || svc.lastCreate.ID != "sec_life" || !svc.lastCreate.Collapsed ||
		!slices.Equal(svc.lastCreate.RoomIDs, []string{"room_group_1"}) ||
		!slices.Equal(svc.lastCreate.AgentIDs, []string{"actor_bot_1"}) ||
		svc.lastActor.OperationID != "op-create-1" {
		t.Fatalf("unexpected create args: actor=%+v input=%+v", svc.lastActor, svc.lastCreate)
	}

	// Rename, delete, add, remove, sort, collapse, pin all route cleanly.
	cases := []struct {
		name    string
		handler gin.HandlerFunc
		path    string
		body    map[string]any
	}{
		{"rename", app.renameAgentSidebarGroup, "/api/agent/v1/sidebar/groups/rename", map[string]any{"group": "sec_life", "name": "Home"}},
		{"delete", app.deleteAgentSidebarGroup, "/api/agent/v1/sidebar/groups/delete", map[string]any{"group": "sec_life"}},
		{"add", app.addAgentSidebarGroupRooms, "/api/agent/v1/sidebar/groups/rooms/add", map[string]any{"group": "sec_life", "room_ids": []string{"room_group_1"}}},
		{"remove", app.removeAgentSidebarGroupRooms, "/api/agent/v1/sidebar/groups/rooms/remove", map[string]any{"group": "sec_life", "agent_ids": []string{"actor_bot_1"}}},
		{"sort", app.setAgentSidebarSort, "/api/agent/v1/sidebar/sort", map[string]any{"sort_mode": "manual", "manual_order": []string{"room_group_1"}}},
		{"collapse", app.setAgentSidebarCollapse, "/api/agent/v1/sidebar/collapse", map[string]any{"section": "sec_life", "collapsed": false}},
		{"pin", app.setAgentSidebarPin, "/api/agent/v1/sidebar/pin", map[string]any{"room_ids": []string{"room_group_1"}, "pinned": true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := invokeAgentJSON(tc.handler, http.MethodPost, tc.path, tc.body)
			if r.Code != http.StatusOK {
				t.Fatalf("%s status=%d body=%s", tc.name, r.Code, r.Body.String())
			}
		})
	}
}

func TestAgentSidebarHandlersFailClosedSecurityAndErrorMapping(t *testing.T) {
	t.Parallel()

	// Missing sponsor account fails closed with 403.
	noSponsor := sidebarAnotherMeAuth()
	noSponsor.SponsorAccountID = ""
	appNoSponsor := newSidebarTestApp(noSponsor, nil, &fakeAgentSidebarService{})
	if rec := invokeAgentJSON(appNoSponsor.getAgentSidebarOrganization, http.MethodGet, "/api/agent/v1/sidebar", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("missing sponsor status=%d want 403 body=%s", rec.Code, rec.Body.String())
	}

	// ExternalNonOwner, read_only_sweep, and TaskContext denials map to 403.
	for name, authErr := range map[string]error{
		"external_non_owner": agentauth.ErrExternalNonOwnerForbidden,
		"read_only_sweep":    agentauth.ErrReadOnlySweepForbidden,
		"task_context":       agentauth.ErrTaskContextForbidden,
		"forbidden":          agentauth.ErrForbidden,
	} {
		deniedApp := newSidebarTestApp(agentauth.Authorization{}, authErr, &fakeAgentSidebarService{})
		rec := invokeAgentJSON(deniedApp.createAgentSidebarGroup, http.MethodPost, "/api/agent/v1/sidebar/groups", map[string]any{"name": "Blocked"})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s status=%d want 403 body=%s", name, rec.Code, rec.Body.String())
		}
	}

	// Execution claim fields in JSON body are rejected with 400.
	validApp := newSidebarTestApp(sidebarAnotherMeAuth(), nil, &fakeAgentSidebarService{detail: sampleSidebarDetail()})
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("request_id", "req_sidebar_claim_test")
	claimPayload, _ := json.Marshal(map[string]any{
		"name":              "Daily Life",
		"execution_run_ref": "forged",
	})
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/sidebar/groups", bytes.NewReader(claimPayload))
	req.Header.Set("Authorization", "Bearer th_run_test")
	req.Header.Set("Content-Type", "application/json")
	c.Request = req
	validApp.createAgentSidebarGroup(c)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "execution_run_ref") {
		t.Fatalf("execution claim status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Domain error mapping.
	errCases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   teamhubagentapi.AgentApiErrorCode
	}{
		{"invalid", collaboration.ErrInvalidSidebarOrganization, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest},
		{"room_not_accessible", collaboration.ErrSidebarRoomNotAccessible, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound},
		{"agent_not_accessible", collaboration.ErrSidebarAgentNotAccessible, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound},
		{"group_not_found", collaboration.ErrSidebarGroupNotFound, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound},
		{"group_exists", collaboration.ErrSidebarGroupAlreadyExists, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict},
		{"group_ambiguous", collaboration.ErrSidebarGroupNameAmbiguous, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict},
		{"idempotency_conflict", collaboration.ErrSidebarIdempotencyConflict, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict},
	}
	for _, tc := range errCases {
		t.Run(tc.name, func(t *testing.T) {
			errApp := newSidebarTestApp(sidebarAnotherMeAuth(), nil, &fakeAgentSidebarService{err: tc.err})
			r := invokeAgentJSON(errApp.createAgentSidebarGroup, http.MethodPost, "/api/agent/v1/sidebar/groups", map[string]any{"name": "Test"})
			if r.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", r.Code, tc.wantStatus, r.Body.String())
			}
			var env teamhubagentapi.AgentApiErrorEnvelope
			if err := json.Unmarshal(r.Body.Bytes(), &env); err != nil {
				t.Fatalf("unmarshal error envelope: %v", err)
			}
			if env.Error.Code != tc.wantCode {
				t.Fatalf("error.code=%q want %q", env.Error.Code, tc.wantCode)
			}
		})
	}
}

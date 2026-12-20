package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeAgentSideChatService struct {
	rooms        map[string]httpapi.Room
	memberRooms  map[string]bool
	list         httpapi.SideChatList
	created      httpapi.SideChatSummary
	updated      httpapi.SideChatSummary
	comparison   httpapi.ChatBranchComparison
	listCalls    int
	createCalls  int
	updateCalls  int
	recapCalls   int
	compareCalls int
	deleteCalls  int
}

func (f *fakeAgentSideChatService) IsAgentActiveRoomMember(_ context.Context, _, _, roomID string) (bool, error) {
	if f.memberRooms != nil {
		return f.memberRooms[roomID], nil
	}
	_, ok := f.rooms[roomID]
	return ok, nil
}

func (f *fakeAgentSideChatService) GetRoom(_ context.Context, _, roomID string) (httpapi.Room, error) {
	room, ok := f.rooms[roomID]
	if !ok {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	return room, nil
}

func (f *fakeAgentSideChatService) ListSideChats(context.Context, string, string, bool, string, string) (httpapi.SideChatList, error) {
	f.listCalls++
	return f.list, nil
}
func (f *fakeAgentSideChatService) CreateSideChat(context.Context, string, string, httpapi.SideChatCreateRequest) (httpapi.SideChatSummary, error) {
	f.createCalls++
	return f.created, nil
}
func (f *fakeAgentSideChatService) UpdateSideChat(context.Context, string, string, string, httpapi.SideChatUpdateRequest) (httpapi.SideChatSummary, error) {
	f.updateCalls++
	return f.updated, nil
}
func (f *fakeAgentSideChatService) DeleteSideChat(context.Context, string, string, string) error {
	f.deleteCalls++
	return nil
}
func (f *fakeAgentSideChatService) RecapSideChat(context.Context, string, string, string, httpapi.SideChatRecapRequest) (httpapi.SideChatRecapResult, error) {
	f.recapCalls++
	return httpapi.SideChatRecapResult{}, nil
}
func (f *fakeAgentSideChatService) CompareSideChat(context.Context, string, string, string) (httpapi.ChatBranchComparison, error) {
	f.compareCalls++
	return f.comparison, nil
}

func sideChatTestSummary() httpapi.SideChatSummary {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	kind := httpapi.SideChatKind("standard")
	return httpapi.SideChatSummary{
		Id: "side_one", TenantId: "tenant_1", SideChatOfRoomId: "room_ctx", SideChatKind: &kind,
		Title: "Release branch", RunState: httpapi.SideChatRunState("idle"),
		UnreadMessageCount: 2, CreatedAt: now, UpdatedAt: now,
	}
}

func newSideChatTestApp(auth agentauth.Authorization, svc *fakeAgentSideChatService) (*App, *[]typedcard.DecisionCommand) {
	cards := make([]typedcard.DecisionCommand, 0)
	expires := time.Date(2026, 12, 20, 11, 0, 0, 0, time.UTC)
	app := &App{
		logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth:      newParityAuthStub(auth),
		agentSideChats: svc,
		cliActions:     NewCliActionRegistry(),
		cliConfirmationRoom: func(context.Context, agentauth.Authorization) (string, error) {
			return "room_confirm", nil
		},
		cliOwnershipVerifier: func(_ context.Context, tenantID, agentActorID, sponsorActorID, computerID string) error {
			if tenantID != "tenant_1" || agentActorID != "actor_agent_1" || sponsorActorID != "actor_sponsor_1" || computerID != "" {
				return typedcard.ErrForbidden
			}
			return nil
		},
		cliCreateDecision: func(_ context.Context, _, _, _ string, _ []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			cards = append(cards, command)
			return typedcard.CreateResult{Status: http.StatusCreated, MessageID: "msg_confirm", DecisionID: "dec_confirm", ExpiresAt: &expires}, nil
		},
	}
	app.registerSideChatCliActionHandlers()
	return app, &cards
}

func invokeSideChatJSONWithOperationID(handler gin.HandlerFunc, method, target string, body any, operationID string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(method, target, bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer th_run_test")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-TeamHub-Operation-Id", operationID)
	c.Request = req
	handler(c)
	return rec
}

func TestAgentSideChatFacadeSecurityAndProjection(t *testing.T) {
	t.Parallel()
	room := sampleRoom("room_ctx", "tenant_1", "Ops")
	other := sampleRoom("room_other", "tenant_2", "Other")
	summary := sideChatTestSummary()
	now := summary.CreatedAt
	btw := httpapi.Btw
	sideRoom := httpapi.Room{Id: "side_one", TenantId: "tenant_1", Name: "Side Cabin", SideChatOfRoomId: &room.Id, SideChatKind: &btw}
	svc := &fakeAgentSideChatService{
		rooms:       map[string]httpapi.Room{"room_ctx": room, "room_other": other, "side_one": sideRoom},
		memberRooms: map[string]bool{"room_ctx": true, "room_other": true},
		list:        httpapi.SideChatList{Items: []httpapi.SideChatSummary{summary}},
		created:     summary,
		updated:     summary,
		comparison: httpapi.ChatBranchComparison{
			TenantId: "tenant_1", Title: "Release",
			Context: []httpapi.ChatBranchMessage{{Id: "m1", AuthorKind: httpapi.ActorKindHuman, Text: "private fact", CreatedAt: now}},
		},
	}

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	app, cards := newSideChatTestApp(auth, svc)
	list := invokeAgentJSON(app.listAgentSideChats, http.MethodPost, "/api/agent/v1/side-chats/list", map[string]any{})
	if list.Code != http.StatusOK || svc.listCalls != 1 {
		t.Fatalf("Side Chat list status=%d calls=%d body=%s", list.Code, svc.listCalls, list.Body.String())
	}
	if strings.Contains(list.Body.String(), "account_id") || strings.Contains(list.Body.String(), "latest_message") {
		t.Fatal("Side Chat projection leaked account_id or latest_message")
	}

	compare := invokeAgentJSON(app.compareAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/compare", map[string]any{"side_chat_id": "side_one"})
	if compare.Code != http.StatusOK || strings.Contains(compare.Body.String(), "private fact") || !strings.Contains(compare.Body.String(), "[redacted]") {
		t.Fatalf("default comparison was not redacted: %d %s", compare.Code, compare.Body.String())
	}
	plain := invokeAgentJSON(app.compareAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/compare", map[string]any{"side_chat_id": "side_one", "unredacted": true})
	if plain.Code != http.StatusOK || !strings.Contains(plain.Body.String(), "private fact") {
		t.Fatalf("eligible AnotherMe comparison did not honor unredacted: %d %s", plain.Code, plain.Body.String())
	}

	create := invokeAgentJSON(app.createAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/create", map[string]any{"kind": "standard"})
	if create.Code != http.StatusCreated || svc.createCalls != 1 {
		t.Fatalf("Side Chat create status=%d calls=%d body=%s", create.Code, svc.createCalls, create.Body.String())
	}
	delete := invokeSideChatJSONWithOperationID(app.deleteAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/delete", map[string]any{"side_chat_id": "side_one", "room_id": "room_ctx"}, "delete-op-1")
	if delete.Code != http.StatusOK || !strings.Contains(delete.Body.String(), "pending_confirmation") || len(*cards) != 1 {
		t.Fatalf("Tier C delete did not create confirmation: %d cards=%d body=%s", delete.Code, len(*cards), delete.Body.String())
	}
	if svc.deleteCalls != 0 {
		t.Fatal("Tier C delete mutated before Sponsor confirmation")
	}

	cross := invokeAgentJSON(app.listAgentSideChats, http.MethodPost, "/api/agent/v1/side-chats/list", map[string]any{"room_id": "room_other"})
	if cross.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant list status=%d body=%s", cross.Code, cross.Body.String())
	}

	generalApp, _ := newSideChatTestApp(newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false), svc)
	generalList := invokeAgentJSON(generalApp.listAgentSideChats, http.MethodPost, "/api/agent/v1/side-chats/list", map[string]any{})
	if generalList.Code != http.StatusOK {
		t.Fatalf("General Agent Tier A list should be permitted: %d %s", generalList.Code, generalList.Body.String())
	}
	generalCompare := invokeAgentJSON(generalApp.compareAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/compare", map[string]any{"side_chat_id": "side_one", "unredacted": true})
	if generalCompare.Code != http.StatusOK || strings.Contains(generalCompare.Body.String(), "private fact") {
		t.Fatalf("General Agent comparison bypassed redaction: %d %s", generalCompare.Code, generalCompare.Body.String())
	}

	taskApp, _ := newSideChatTestApp(newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false), svc)
	taskList := invokeAgentJSON(taskApp.listAgentSideChats, http.MethodPost, "/api/agent/v1/side-chats/list", map[string]any{})
	if taskList.Code != http.StatusOK {
		t.Fatalf("Task-context Tier A list should be permitted in bound Room: %d %s", taskList.Code, taskList.Body.String())
	}
	readonlyApp, _ := newSideChatTestApp(newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false), svc)
	blocked := invokeAgentJSON(readonlyApp.createAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/create", map[string]any{})
	if blocked.Code != http.StatusForbidden {
		t.Fatalf("read_only_sweep allowed Side Chat create: %d %s", blocked.Code, blocked.Body.String())
	}
	externalApp, _ := newSideChatTestApp(newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", true), svc)
	externalList := invokeAgentJSON(externalApp.listAgentSideChats, http.MethodPost, "/api/agent/v1/side-chats/list", map[string]any{})
	if externalList.Code != http.StatusForbidden {
		t.Fatalf("ExternalTaint allowed Side Chat list: %d %s", externalList.Code, externalList.Body.String())
	}
}

package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeAgentSideChatService struct {
	rooms            map[string]httpapi.Room
	memberRooms      map[string]bool
	list             httpapi.SideChatList
	created          httpapi.SideChatSummary
	createErr        error
	createdByAgentID string
	updated          httpapi.SideChatSummary
	comparison       httpapi.ChatBranchComparison
	listCalls        int
	createCalls      int
	updateCalls      int
	recapCalls       int
	compareCalls     int
	deleteCalls      int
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
	return f.created, f.createErr
}
func (f *fakeAgentSideChatService) CreateSideChatByAgentWithOperationID(_ context.Context, _, creatorAgentActorID, _ string, _ httpapi.SideChatCreateRequest, _ string) (httpapi.SideChatSummary, error) {
	f.createCalls++
	f.createdByAgentID = creatorAgentActorID
	return f.created, f.createErr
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
	if svc.createdByAgentID != auth.AgentActorID {
		t.Fatalf("Side Chat agent creator=%q, want %q", svc.createdByAgentID, auth.AgentActorID)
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

func TestAgentSideChatCreateDomainErrors(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name       string
		err        error
		body       map[string]any
		wantStatus int
		wantCode   string
	}{
		{
			"missing target", collaboration.ErrSideChatTargetAgentNotFound,
			map[string]any{"kind": "btw", "target_agent_actor_id": "agent_missing"},
			http.StatusNotFound, "not_found",
		},
		{
			"missing source", collaboration.ErrSideChatForkMessageNotFound,
			map[string]any{"forked_from_message_id": "msg_missing"},
			http.StatusNotFound, "not_found",
		},
		{
			"missing work item", collaboration.ErrSideChatWorkItemNotFound,
			map[string]any{"work_item_id": "work_missing"},
			http.StatusNotFound, "not_found",
		},
		{
			"no active target", collaboration.ErrSideChatTargetAgentUnavailable,
			map[string]any{"kind": "btw"},
			http.StatusConflict, "version_conflict",
		},
		{
			"work item already bound", collaboration.ErrSideChatWorkItemAlreadyBound,
			map[string]any{"work_item_id": "work_bound"},
			http.StatusConflict, "version_conflict",
		},
		{
			"branch key reused", idempotency.ErrConflict,
			map[string]any{"branch_request_id": "branch_1", "forked_from_message_id": "msg_1", "title": "New title"},
			http.StatusConflict, "idempotency_conflict",
		},
		{
			"unexpected failure", io.ErrUnexpectedEOF,
			map[string]any{},
			http.StatusInternalServerError, "internal_error",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := &fakeAgentSideChatService{
				rooms:     map[string]httpapi.Room{"room_ctx": sampleRoom("room_ctx", "tenant_1", "Group")},
				createErr: fmt.Errorf("private context: %w", tc.err),
			}
			auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
			app, _ := newSideChatTestApp(auth, svc)
			response := invokeAgentJSON(app.createAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/create", tc.body)
			code, requestID := decodeAgentAPIError(t, response)
			if svc.createCalls != 1 || response.Code != tc.wantStatus || code != tc.wantCode || requestID == "" {
				t.Fatalf("calls=%d status=%d body=%s", svc.createCalls, response.Code, response.Body.String())
			}
			if strings.Contains(response.Body.String(), "private context") || strings.Contains(response.Body.String(), tc.err.Error()) {
				t.Fatal("Side Chat error exposed service details")
			}
		})
	}
}

type fakeIdempotentAgentSideChatService struct {
	*fakeAgentSideChatService
	createOpCalls int
	lastCreateOp  string
	replays       map[string]struct {
		payload string
		summary httpapi.SideChatSummary
	}
}

func (f *fakeIdempotentAgentSideChatService) CreateSideChatWithOperationID(_ context.Context, _, roomID string, req httpapi.SideChatCreateRequest, operationID string) (httpapi.SideChatSummary, error) {
	f.createOpCalls++
	f.lastCreateOp = operationID
	if f.createErr != nil {
		return httpapi.SideChatSummary{}, f.createErr
	}
	if operationID != "" {
		if f.replays == nil {
			f.replays = make(map[string]struct {
				payload string
				summary httpapi.SideChatSummary
			})
		}
		raw, _ := json.Marshal(struct {
			RoomID  string
			Request httpapi.SideChatCreateRequest
		}{roomID, req})
		if prev, ok := f.replays[operationID]; ok {
			if prev.payload != string(raw) {
				return httpapi.SideChatSummary{}, idempotency.ErrConflict
			}
			return prev.summary, nil
		}
		created := f.created
		created.Id = fmt.Sprintf("side_%d", len(f.replays)+1)
		f.replays[operationID] = struct {
			payload string
			summary httpapi.SideChatSummary
		}{payload: string(raw), summary: created}
		return created, nil
	}
	f.createCalls++
	return f.created, nil
}

func (f *fakeIdempotentAgentSideChatService) CreateSideChatByAgentWithOperationID(ctx context.Context, accountID, creatorAgentActorID, roomID string, req httpapi.SideChatCreateRequest, operationID string) (httpapi.SideChatSummary, error) {
	f.createdByAgentID = creatorAgentActorID
	return f.CreateSideChatWithOperationID(ctx, accountID, roomID, req, operationID)
}

func (f *fakeIdempotentAgentSideChatService) UpdateSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, req httpapi.SideChatUpdateRequest, _ string) (httpapi.SideChatSummary, error) {
	return f.UpdateSideChat(ctx, accountID, roomID, sideChatID, req)
}

func (f *fakeIdempotentAgentSideChatService) DeleteSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID, _ string) error {
	return f.DeleteSideChat(ctx, accountID, roomID, sideChatID)
}

func (f *fakeIdempotentAgentSideChatService) RecapSideChatWithOperationID(ctx context.Context, accountID, roomID, sideChatID string, req httpapi.SideChatRecapRequest, _ string) (httpapi.SideChatRecapResult, error) {
	return f.RecapSideChat(ctx, accountID, roomID, sideChatID, req)
}

func TestAgentSideChatCreateForwardsOperationIDAndValidatesInput(t *testing.T) {
	t.Parallel()
	baseSvc := &fakeAgentSideChatService{
		rooms:   map[string]httpapi.Room{"room_ctx": sampleRoom("room_ctx", "tenant_1", "Direct")},
		created: sideChatTestSummary(),
	}
	svc := &fakeIdempotentAgentSideChatService{fakeAgentSideChatService: baseSvc}
	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	app, _ := newSideChatTestApp(auth, baseSvc)
	app.agentSideChats = svc

	// Header + matching body operation_id replays identically on retry.
	first := invokeSideChatJSONWithOperationID(app.createAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/create", map[string]any{
		"title":        "Review branch",
		"operation_id": "op_create_1",
	}, "op_create_1")
	if first.Code != http.StatusCreated || svc.lastCreateOp != "op_create_1" {
		t.Fatalf("first create status=%d op=%q body=%s", first.Code, svc.lastCreateOp, first.Body.String())
	}
	second := invokeSideChatJSONWithOperationID(app.createAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/create", map[string]any{
		"title":        "Review branch",
		"operation_id": "op_create_1",
	}, "op_create_1")
	if second.Code != http.StatusCreated || second.Body.String() != first.Body.String() {
		t.Fatalf("replay mismatch: first=%s second=%d %s", first.Body.String(), second.Code, second.Body.String())
	}

	// Body-only operation_id is forwarded and rejects changed payload with 409 idempotency_conflict.
	conflict := invokeAgentJSON(app.createAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/create", map[string]any{
		"title":        "Different branch",
		"operation_id": "op_create_1",
	})
	code, requestID := decodeAgentAPIError(t, conflict)
	if conflict.Code != http.StatusConflict || code != "idempotency_conflict" || requestID == "" {
		t.Fatalf("conflict status=%d code=%q body=%s", conflict.Code, code, conflict.Body.String())
	}

	// Header-only operation_id works without body operation_id.
	headerOnly := invokeSideChatJSONWithOperationID(app.createAgentSideChat, http.MethodPost, "/api/agent/v1/side-chats/create", map[string]any{
		"title": "Header scoped",
	}, "op_create_header_only")
	if headerOnly.Code != http.StatusCreated || svc.lastCreateOp != "op_create_header_only" {
		t.Fatalf("header-only status=%d op=%q body=%s", headerOnly.Code, svc.lastCreateOp, headerOnly.Body.String())
	}

	// Preserve each header value, including explicit empty and repeated fields.
	for _, tc := range []struct {
		name   string
		header []string
		idem   []string
		bodyOp *string
		wantOp *string // nil means the request must fail before the service call.
	}{
		{name: "Idempotency-Key only", idem: []string{"op_key"}, wantOp: new("op_key")},
		{name: "all sources agree", header: []string{"op_1"}, idem: []string{"op_1"}, bodyOp: new("op_1"), wantOp: new("op_1")},
		{name: "operation ID omitted", wantOp: new("")},
		{name: "maximum length", bodyOp: new(strings.Repeat("a", 128)), wantOp: new(strings.Repeat("a", 128))},
		{name: "mismatched header and body", header: []string{"op_a"}, bodyOp: new("op_b")},
		{name: "mismatched headers", header: []string{"op_a"}, idem: []string{"op_b"}},
		{name: "mismatched Idempotency-Key and body", idem: []string{"op_a"}, bodyOp: new("op_b")},
		{name: "repeated operation header", header: []string{"op_a", "op_b"}},
		{name: "repeated Idempotency-Key", idem: []string{"op_a", "op_a"}},
		{name: "empty first operation header", header: []string{"", "op_b"}},
		{name: "empty operation header", header: []string{""}},
		{name: "empty Idempotency-Key", idem: []string{""}},
		{name: "blank operation header", header: []string{"   "}},
		{name: "invalid Idempotency-Key", idem: []string{"op/bad"}},
		{name: "padded operation header", header: []string{" op_1"}},
		{name: "tab in Idempotency-Key", idem: []string{"op_1\t"}},
		{name: "empty body operation_id", bodyOp: new("")},
		{name: "blank body operation_id", bodyOp: new("   ")},
		{name: "overlong operation_id", bodyOp: new(strings.Repeat("a", 129))},
		{name: "control chars in operation_id", bodyOp: new("op\nbad")},
		{name: "trailing newline", bodyOp: new("op_1\n")},
		{name: "surrounding controls", bodyOp: new("\r\nop_1\t")},
		{name: "surrounding spaces", bodyOp: new(" op_1 ")},
		{name: "overlong padded operation_id", bodyOp: new(" op_1" + strings.Repeat(" ", 124))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			body := map[string]string{"title": "X"}
			if tc.bodyOp != nil {
				body["operation_id"] = *tc.bodyOp
			}
			raw, _ := json.Marshal(body)
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/side-chats/create", bytes.NewReader(raw))
			req.Header.Set("Authorization", "Bearer th_run_test")
			req.Header.Set("Content-Type", "application/json")
			for _, value := range tc.header {
				req.Header.Add("X-TeamHub-Operation-Id", value)
			}
			for _, value := range tc.idem {
				req.Header.Add("Idempotency-Key", value)
			}
			c.Request = req
			before, plainBefore := svc.createOpCalls, svc.createCalls
			app.createAgentSideChat(c)
			if tc.wantOp != nil {
				if rec.Code != http.StatusCreated || svc.createOpCalls != before+1 || svc.lastCreateOp != *tc.wantOp {
					t.Fatalf("status=%d calls=%d operation=%q want %q", rec.Code, svc.createOpCalls-before, svc.lastCreateOp, *tc.wantOp)
				}
				if *tc.wantOp == "" && svc.createCalls != plainBefore+1 {
					t.Fatal("omitted operation_id must use the non-idempotent path")
				}
				return
			}
			if svc.createOpCalls != before || svc.createCalls != plainBefore {
				t.Fatal("invalid operation_id reached the service")
			}
			errCode, reqID := decodeAgentAPIError(t, rec)
			if rec.Code != http.StatusBadRequest || errCode != "invalid_request" || reqID == "" {
				t.Fatalf("%s status=%d code=%q body=%s", tc.name, rec.Code, errCode, rec.Body.String())
			}
		})
	}
}

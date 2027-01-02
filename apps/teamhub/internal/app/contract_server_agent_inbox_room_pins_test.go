package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var roomInboxPinsReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/inbox/needs-you",
	http.MethodPost + " /api/agent/v1/rooms/get",
	http.MethodPost + " /api/agent/v1/messages/pins/list",
	http.MethodPost + " /api/agent/v1/side-chats/list",
	http.MethodPost + " /api/agent/v1/side-chats/compare",
}

type fakeAgentInboxService struct {
	getFn      func(ctx context.Context, accountID, tenantID string, includeSnoozed bool, limit int32) (needsyouinbox.Inbox, error)
	snoozeFn   func(ctx context.Context, accountID, tenantID, itemKind, itemID string, snoozedUntil time.Time) (needsyouinbox.SnoozeResult, error)
	unsnoozeFn func(ctx context.Context, accountID, tenantID, itemKind, itemID string) (needsyouinbox.SnoozeResult, error)
}

func (f *fakeAgentInboxService) GetInbox(ctx context.Context, accountID, tenantID string, includeSnoozed bool, limit int32) (needsyouinbox.Inbox, error) {
	if f.getFn != nil {
		return f.getFn(ctx, accountID, tenantID, includeSnoozed, limit)
	}
	return needsyouinbox.Inbox{GeneratedAt: time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)}, nil
}

func (f *fakeAgentInboxService) Snooze(ctx context.Context, accountID, tenantID, itemKind, itemID string, snoozedUntil time.Time) (needsyouinbox.SnoozeResult, error) {
	if f.snoozeFn != nil {
		return f.snoozeFn(ctx, accountID, tenantID, itemKind, itemID, snoozedUntil)
	}
	until := snoozedUntil.UTC()
	return needsyouinbox.SnoozeResult{ItemKind: itemKind, ItemID: itemID, SnoozedUntil: &until}, nil
}

func (f *fakeAgentInboxService) Unsnooze(ctx context.Context, accountID, tenantID, itemKind, itemID string) (needsyouinbox.SnoozeResult, error) {
	if f.unsnoozeFn != nil {
		return f.unsnoozeFn(ctx, accountID, tenantID, itemKind, itemID)
	}
	return needsyouinbox.SnoozeResult{ItemKind: itemKind, ItemID: itemID}, nil
}

type fakeAgentRoomLifecycleService struct {
	mu                          sync.Mutex
	rooms                       map[string]httpapi.Room
	memberRooms                 map[string]bool
	nonOwnerRooms               map[string]bool
	workRooms                   map[string]bool
	updateErr                   error
	archiveErr                  error
	preflightUpdateFn           func(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error)
	preflightArchiveFn          func(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error)
	preflightFn                 func(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error)
	beforeUpdateVersionCheckFn  func(room *httpapi.Room)
	beforeArchiveVersionCheckFn func(room *httpapi.Room)
	deleteErr                   error
	getCalls                    int
	updateCalls                 int
	archiveCall                 int
	deleteCalls                 int
}

func (f *fakeAgentRoomLifecycleService) IsAgentActiveRoomMember(_ context.Context, _, _, roomID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.memberRooms != nil {
		return f.memberRooms[roomID], nil
	}
	_, ok := f.rooms[roomID]
	return ok, nil
}

func (f *fakeAgentRoomLifecycleService) GetRoom(_ context.Context, _, roomID string) (httpapi.Room, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.getCalls++
	room, ok := f.rooms[roomID]
	if !ok {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	return room, nil
}

func (f *fakeAgentRoomLifecycleService) checkUpdatePreconditionsLocked(tenantID, roomID string) (httpapi.Room, error) {
	room, ok := f.rooms[roomID]
	if !ok || (tenantID != "" && room.TenantId != tenantID) {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	if room.Kind == httpapi.RoomKindDirect || room.SideChatOfRoomId != nil || room.Channel != nil {
		return httpapi.Room{}, collaboration.ErrDirectRoomImmutable
	}
	if room.Kind == httpapi.RoomKindThread {
		return httpapi.Room{}, collaboration.ErrThreadImmutable
	}
	if f.nonOwnerRooms[roomID] {
		return httpapi.Room{}, collaboration.ErrRoomOwnerRequired
	}
	return room, nil
}

func (f *fakeAgentRoomLifecycleService) checkArchivePreconditionsLocked(tenantID, roomID string) (httpapi.Room, error) {
	room, ok := f.rooms[roomID]
	if !ok || (tenantID != "" && room.TenantId != tenantID) {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	if room.Kind == httpapi.RoomKindThread {
		return httpapi.Room{}, collaboration.ErrThreadImmutable
	}
	if f.nonOwnerRooms[roomID] {
		return httpapi.Room{}, collaboration.ErrRoomOwnerRequired
	}
	if room.Kind == httpapi.RoomKindDirect {
		peerRevoked := room.DirectPeerActive != nil && !*room.DirectPeerActive &&
			(room.DirectPeerArchived == nil || !*room.DirectPeerArchived)
		if !peerRevoked {
			return httpapi.Room{}, collaboration.ErrDirectRoomImmutable
		}
	} else if room.SideChatOfRoomId != nil {
		return httpapi.Room{}, collaboration.ErrDirectRoomImmutable
	} else if room.Channel != nil {
		peerRevoked := room.DirectPeerActive != nil && !*room.DirectPeerActive &&
			(room.DirectPeerArchived == nil || !*room.DirectPeerArchived)
		if !peerRevoked {
			return httpapi.Room{}, collaboration.ErrDirectRoomImmutable
		}
	}
	if f.workRooms[roomID] {
		return httpapi.Room{}, collaboration.ErrRoomIsWorkRoom
	}
	return room, nil
}

func (f *fakeAgentRoomLifecycleService) PreflightUpdateRoom(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error) {
	if f.preflightUpdateFn != nil {
		return f.preflightUpdateFn(ctx, accountID, tenantID, roomID)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.updateErr != nil {
		return httpapi.Room{}, f.updateErr
	}
	return f.checkUpdatePreconditionsLocked(tenantID, roomID)
}

func (f *fakeAgentRoomLifecycleService) UpdateRoom(ctx context.Context, accountID, roomID string, req httpapi.RoomUpdateRequest) (httpapi.Room, error) {
	return f.UpdateRoomWithExpectedVersion(ctx, accountID, "", roomID, req, "")
}

func (f *fakeAgentRoomLifecycleService) UpdateRoomWithExpectedVersion(_ context.Context, _, tenantID, roomID string, req httpapi.RoomUpdateRequest, expectedStateVersion string) (httpapi.Room, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.updateErr != nil {
		return httpapi.Room{}, f.updateErr
	}
	room, err := f.checkUpdatePreconditionsLocked(tenantID, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	if f.beforeUpdateVersionCheckFn != nil {
		f.beforeUpdateVersionCheckFn(&room)
		f.rooms[roomID] = room
	}
	if expectedStateVersion != "" && collaboration.RoomUpdateStateVersion(room) != expectedStateVersion {
		return httpapi.Room{}, collaboration.ErrRoomVersionConflict
	}
	f.updateCalls++
	if req.Name != nil {
		room.Name = strings.TrimSpace(*req.Name)
	}
	if req.Description != nil {
		desc := *req.Description
		room.Description = &desc
	}
	room.UpdatedAt = room.UpdatedAt.Add(time.Minute)
	f.rooms[roomID] = room
	return room, nil
}

func (f *fakeAgentRoomLifecycleService) PreflightSetRoomArchive(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error) {
	if f.preflightArchiveFn != nil {
		return f.preflightArchiveFn(ctx, accountID, tenantID, roomID)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.archiveErr != nil {
		return httpapi.Room{}, f.archiveErr
	}
	return f.checkArchivePreconditionsLocked(tenantID, roomID)
}

func (f *fakeAgentRoomLifecycleService) SetRoomArchive(ctx context.Context, accountID, roomID string, archived, keepChildSideChats bool) (httpapi.Room, error) {
	return f.SetRoomArchiveWithExpectedVersion(ctx, accountID, "", roomID, archived, keepChildSideChats, "")
}

func (f *fakeAgentRoomLifecycleService) SetRoomArchiveWithExpectedVersion(ctx context.Context, accountID, tenantID, roomID string, archived, keepChildSideChats bool, expectedStateVersion string) (httpapi.Room, error) {
	return f.SetRoomArchiveWithOptions(ctx, accountID, tenantID, roomID, collaboration.SetRoomArchiveOptions{
		Archived:             archived,
		KeepChildSideChats:   keepChildSideChats,
		ExpectedStateVersion: expectedStateVersion,
	})
}

func (f *fakeAgentRoomLifecycleService) SetRoomArchiveWithOptions(_ context.Context, _, tenantID, roomID string, opts collaboration.SetRoomArchiveOptions) (httpapi.Room, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.archiveErr != nil {
		return httpapi.Room{}, f.archiveErr
	}
	room, err := f.checkArchivePreconditionsLocked(tenantID, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	if f.beforeArchiveVersionCheckFn != nil {
		f.beforeArchiveVersionCheckFn(&room)
		f.rooms[roomID] = room
	}
	if opts.ExpectedStateVersion != "" && collaboration.RoomArchiveStateVersion(room) != opts.ExpectedStateVersion {
		return httpapi.Room{}, collaboration.ErrRoomVersionConflict
	}
	f.archiveCall++
	if opts.Archived {
		now := time.Date(2026, 12, 14, 11, 0, 0, 0, time.UTC)
		room.ArchivedAt = &now
	} else {
		room.ArchivedAt = nil
	}
	f.rooms[roomID] = room
	return room, nil
}

func (f *fakeAgentRoomLifecycleService) PreflightDeleteRoom(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error) {
	if f.preflightFn != nil {
		return f.preflightFn(ctx, accountID, tenantID, roomID)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	room, ok := f.rooms[roomID]
	if !ok || room.TenantId != tenantID {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	return room, nil
}

func (f *fakeAgentRoomLifecycleService) DeleteRoom(_ context.Context, _, roomID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleteCalls++
	if f.deleteErr != nil {
		return f.deleteErr
	}
	if _, ok := f.rooms[roomID]; !ok {
		return pgx.ErrNoRows
	}
	delete(f.rooms, roomID)
	return nil
}

type fakeAgentMessagePinsService struct {
	rooms       map[string]httpapi.Room
	memberRooms map[string]bool
	pinsByRoom  map[string][]httpapi.MessagePin
	listCalls   int
	pinCalls    int
	unpinCalls  int
	pinErr      error
	unpinErr    error
}

func (f *fakeAgentMessagePinsService) IsAgentActiveRoomMember(_ context.Context, _, _, roomID string) (bool, error) {
	if f.memberRooms != nil {
		return f.memberRooms[roomID], nil
	}
	_, ok := f.rooms[roomID]
	return ok, nil
}

func (f *fakeAgentMessagePinsService) GetRoom(_ context.Context, _, roomID string) (httpapi.Room, error) {
	room, ok := f.rooms[roomID]
	if !ok {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	return room, nil
}

func (f *fakeAgentMessagePinsService) ListMessagePins(_ context.Context, _, roomID string) (httpapi.MessagePinList, error) {
	f.listCalls++
	if _, ok := f.rooms[roomID]; !ok {
		return httpapi.MessagePinList{}, pgx.ErrNoRows
	}
	return httpapi.MessagePinList{Items: f.pinsByRoom[roomID]}, nil
}

func (f *fakeAgentMessagePinsService) PutMessagePin(_ context.Context, _, roomID, _ string) error {
	f.pinCalls++
	if f.pinErr != nil {
		return f.pinErr
	}
	if _, ok := f.rooms[roomID]; !ok {
		return pgx.ErrNoRows
	}
	return nil
}

func (f *fakeAgentMessagePinsService) DeleteMessagePin(_ context.Context, _, roomID, _ string) error {
	f.unpinCalls++
	if f.unpinErr != nil {
		return f.unpinErr
	}
	if _, ok := f.rooms[roomID]; !ok {
		return pgx.ErrNoRows
	}
	return nil
}

func newParityPolicyAuth(agentType, policyMode, taskID string, externalNonOwner bool) agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                agentType,
			UserArtifactOwnerActorID: "actor_sponsor_1",
			SponsorActorID:           "actor_sponsor_1",
		},
		SponsorAccountID:           "account_sponsor_1",
		UserArtifactOwnerAccountID: "account_sponsor_1",
		RoomID:                     "room_ctx",
		PolicyMode:                 policyMode,
		ParticipantTaskID:          taskID,
		ExternalAttribution:        agentauth.ExternalAttribution{ExternalNonOwner: externalNonOwner},
	}
}

func newParityAuthStub(auth agentauth.Authorization) *fakeMcpContextService {
	return &fakeMcpContextService{
		authorize: func(ctx context.Context, _ string, action string) (agentauth.Authorization, error) {
			policy, ok := agentauth.LookupActionPolicy(action)
			if !ok {
				return agentauth.Authorization{}, agentauth.ErrForbidden
			}
			if auth.PolicyMode == agentcredential.PolicyModeReadOnlySweep &&
				(policy.Tier == agentauth.ActionTierB || policy.Tier == agentauth.ActionTierC || !policy.ReadOnlySweepAllowed) {
				return agentauth.Authorization{}, agentauth.ErrReadOnlySweepForbidden
			}
			if auth.ParticipantTaskID != "" &&
				(policy.Tier == agentauth.ActionTierB || policy.Tier == agentauth.ActionTierC || !policy.TaskContextAllowed) {
				return agentauth.Authorization{}, agentauth.ErrTaskContextForbidden
			}
			if auth.ExternalAttribution.ExternalNonOwner &&
				(policy.Tier == agentauth.ActionTierB || policy.Tier == agentauth.ActionTierC || !policy.ExternalNonOwnerAllowed) {
				return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
			}
			if (policy.Tier == agentauth.ActionTierB || !policy.GeneralAgentAllowed) && auth.AgentType != "anotherme" {
				return agentauth.Authorization{}, agentauth.ErrForbidden
			}
			return auth, nil
		},
	}
}

func sampleRoom(id, tenantID, name string) httpapi.Room {
	now := time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)
	desc := "Core team collaboration"
	seq := int64(42)
	part := httpapi.RoomParticipationStatus("joined")
	return httpapi.Room{
		Id:              id,
		TenantId:        tenantID,
		Name:            name,
		Description:     &desc,
		Kind:            httpapi.RoomKindRoom,
		CreatedBy:       httpapi.ActorRef{Id: "actor_sponsor_1", TenantId: tenantID, Kind: httpapi.ActorKindHuman, DisplayName: "Alice"},
		Participation:   &part,
		SnapshotRoomSeq: &seq,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
}

func newInboxRoomPinsTestApp(
	auth agentauth.Authorization,
	inboxSvc agentInboxService,
	roomSvc agentRoomLifecycleService,
	pinsSvc agentMessagePinsService,
) (*App, *[]typedcard.DecisionCommand) {
	createdCards := make([]typedcard.DecisionCommand, 0)
	exp := time.Date(2026, 12, 14, 10, 10, 0, 0, time.UTC)
	app := &App{
		logger:             slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth:          newParityAuthStub(auth),
		agentInbox:         inboxSvc,
		agentRoomLifecycle: roomSvc,
		agentMessagePins:   pinsSvc,
		cliActions:         NewCliActionRegistry(),
		cliConfirmationRoom: func(context.Context, agentauth.Authorization) (string, error) {
			return "room_confirm", nil
		},
		cliOwnershipVerifier: func(_ context.Context, tenantID, agentActorID, sponsorActorID, computerID string) error {
			if tenantID != "tenant_1" || agentActorID != "actor_agent_1" || sponsorActorID != "actor_sponsor_1" || computerID != "" {
				return typedcard.ErrForbidden
			}
			return nil
		},
		cliCreateDecision: func(_ context.Context, _, _, _ string, _ []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			createdCards = append(createdCards, cmd)
			return typedcard.CreateResult{
				Status:     http.StatusCreated,
				MessageID:  "msg_confirm_1",
				DecisionID: "dec_confirm_1",
				ExpiresAt:  &exp,
			}, nil
		},
	}
	app.registerRoomCliActionHandlers()
	return app, &createdCards
}

func TestAgentNeedsYouInboxListSnoozeUnsnoozeAndSanitization(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	until := now.Add(2 * time.Hour)
	var gotAccount, gotTenant string
	var gotIncludeSnoozed bool
	var gotLimit int32
	originRoomID := "room_ctx"
	originRoomName := "Ops"
	waitReason := "Waiting on /Users/alice/secret-repo/deploy.sh review"

	inboxSvc := &fakeAgentInboxService{
		getFn: func(_ context.Context, accountID, tenantID string, includeSnoozed bool, limit int32) (needsyouinbox.Inbox, error) {
			gotAccount, gotTenant, gotIncludeSnoozed, gotLimit = accountID, tenantID, includeSnoozed, limit
			return needsyouinbox.Inbox{
				GeneratedAt: now,
				Counts:      needsyouinbox.Counts{NeedsYou: 3, Waiting: 1, Snoozed: 1},
				Decisions: []needsyouinbox.DecisionItem{
					{
						DecisionID: "dec_1",
						MessageID:  "msg_1",
						RoomID:     "room_ctx",
						RoomName:   "Ops",
						RoomKind:   "room",
						CreatedAt:  now,
						CardJSON:   json.RawMessage(`{"kind":"cli_action_confirmation","title":"Confirm /Users/alice/.ssh/config edit","status":"pending","requester":{"display_name":"AnotherMe"},"decision_owner":{"display_name":"Alice"}}`),
					},
				},
				WaitingWorkItems: []needsyouinbox.WorkItemEntry{
					{
						WorkItem: workitem.Item{
							ID:           "workitem_1",
							Number:       7,
							Kind:         "task",
							Title:        "Ship release",
							State:        "waiting",
							Priority:     "high",
							OriginRoomID: &originRoomID,
							WaitReason:   &waitReason,
							CreatedAt:    now,
							UpdatedAt:    now,
						},
						OriginRoomName:     &originRoomName,
						NeedsApproval:      true,
						PendingDecisionIDs: []string{"dec_1"},
					},
				},
				HerdrTerminals: []needsyouinbox.HerdrTerminalItem{
					{
						ID:             "comp_1/term_1",
						ComputerID:     "comp_1",
						ComputerName:   "Mac Studio",
						ComputerOnline: true,
						Address:        "term_1",
						Cwd:            "/Users/alice/projects/linger",
						Title:          "Claude in /Users/alice/projects/linger",
						BlockKind:      "question",
						BlockReason:    "Approve file:///Users/alice/.env write",
						Tail:           "error at /Users/alice/Library/Application Support/LingerX/secret.json",
						UpdatedAt:      now,
					},
				},
				DueTrackingItems: []needsyouinbox.TrackingItemEntry{
					{
						ID:        "track_1",
						Kind:      "todo",
						Content:   "Follow up on PR",
						DueAt:     now.Add(-time.Hour),
						SourceRef: "room:room_ctx",
						Overdue:   true,
						CreatedAt: now,
						UpdatedAt: now,
					},
				},
			}, nil
		},
	}

	app, _ := newInboxRoomPinsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		inboxSvc, nil, nil,
	)

	rec := invokeAgentJSON(app.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you?include_snoozed=true&limit=25", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("inbox list status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotAccount != "account_sponsor_1" || gotTenant != "tenant_1" || !gotIncludeSnoozed || gotLimit != 25 {
		t.Fatalf("unexpected GetInbox args: account=%q tenant=%q includeSnoozed=%v limit=%d", gotAccount, gotTenant, gotIncludeSnoozed, gotLimit)
	}
	raw := rec.Body.String()
	if strings.Contains(raw, "/Users/alice") || strings.Contains(raw, "file://") {
		t.Fatalf("inbox response leaked raw host path: %s", raw)
	}
	var resp teamhubagentapi.AgentNeedsYouInboxResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode inbox response: %v", err)
	}
	if resp.Counts.NeedsYou != 3 || len(resp.Decisions) != 1 || len(resp.WaitingWorkItems) != 1 || len(resp.HerdrTerminals) != 1 || len(resp.DueTrackingItems) != 1 {
		t.Fatalf("unexpected inbox counts/items: %+v", resp)
	}
	if !strings.Contains(resp.DecisionsReadOnlyNote, "read-only") {
		t.Fatalf("expected decisions_read_only_note, got %q", resp.DecisionsReadOnlyNote)
	}

	// Query validation errors.
	if bad := invokeAgentJSON(app.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you?limit=999", nil); bad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for limit=999, got %d", bad.Code)
	}
	if bad := invokeAgentJSON(app.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you?include_snoozed=maybe", nil); bad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid include_snoozed, got %d", bad.Code)
	}

	// Snooze & unsnooze happy paths.
	snoozeRec := invokeAgentJSON(app.snoozeAgentNeedsYouInboxItem, http.MethodPost, "/api/agent/v1/inbox/needs-you/snooze", map[string]any{
		"item_kind":     "decision",
		"item_id":       "dec_1",
		"snoozed_until": until.Format(time.RFC3339),
		"operation_id":  "op_snooze_1",
	})
	if snoozeRec.Code != http.StatusOK {
		t.Fatalf("snooze status=%d body=%s", snoozeRec.Code, snoozeRec.Body.String())
	}
	var snoozeResp teamhubagentapi.AgentNeedsYouInboxSnoozeResponse
	if err := json.Unmarshal(snoozeRec.Body.Bytes(), &snoozeResp); err != nil || !snoozeResp.Snoozed || snoozeResp.SnoozedUntil == nil {
		t.Fatalf("unexpected snooze response: %+v err=%v", snoozeResp, err)
	}

	unsnoozeRec := invokeAgentJSON(app.unsnoozeAgentNeedsYouInboxItem, http.MethodPost, "/api/agent/v1/inbox/needs-you/unsnooze", map[string]any{
		"item_kind": "decision",
		"item_id":   "dec_1",
	})
	if unsnoozeRec.Code != http.StatusOK {
		t.Fatalf("unsnooze status=%d body=%s", unsnoozeRec.Code, unsnoozeRec.Body.String())
	}
	var unsnoozeResp teamhubagentapi.AgentNeedsYouInboxSnoozeResponse
	if err := json.Unmarshal(unsnoozeRec.Body.Bytes(), &unsnoozeResp); err != nil || unsnoozeResp.Snoozed {
		t.Fatalf("unexpected unsnooze response: %+v err=%v", unsnoozeResp, err)
	}
}

func TestAgentRoomLifecycleCrossTenantAndMutations(t *testing.T) {
	t.Parallel()

	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_ctx":       sampleRoom("room_ctx", "tenant_1", "Platform Ops"),
			"room_other_ten": sampleRoom("room_other_ten", "tenant_2", "Secret Tenant 2 Room"),
			"room_second":    sampleRoom("room_second", "tenant_1", "Release Prep"),
		},
	}
	app, _ := newInboxRoomPinsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		nil, roomSvc, nil,
	)

	// Default room_id falls back to auth.RoomID ("room_ctx").
	getRec := invokeAgentJSON(app.getAgentRoom, http.MethodPost, "/api/agent/v1/rooms/get", map[string]any{})
	if getRec.Code != http.StatusOK {
		t.Fatalf("room get status=%d body=%s", getRec.Code, getRec.Body.String())
	}
	var detail teamhubagentapi.AgentRoomDetail
	if err := json.Unmarshal(getRec.Body.Bytes(), &detail); err != nil || detail.Id != "room_ctx" || detail.Name != "Platform Ops" || detail.Archived {
		t.Fatalf("unexpected room detail: %+v err=%v", detail, err)
	}

	// Cross-tenant isolation: room in tenant_2 must fail closed with 404 across get/update/archive.
	for name, fn := range map[string]func() *httptest.ResponseRecorder{
		"get": func() *httptest.ResponseRecorder {
			return invokeAgentJSON(app.getAgentRoom, http.MethodPost, "/api/agent/v1/rooms/get", map[string]any{"room_id": "room_other_ten"})
		},
		"update": func() *httptest.ResponseRecorder {
			return invokeAgentJSON(app.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{"room_id": "room_other_ten", "name": "Hijacked"})
		},
		"archive": func() *httptest.ResponseRecorder {
			return invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_other_ten", "archived": true})
		},
	} {
		rec := fn()
		if rec.Code != http.StatusNotFound {
			t.Fatalf("cross-tenant %s status=%d want 404 body=%s", name, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "Secret Tenant 2") {
			t.Fatalf("cross-tenant %s leaked target name: %s", name, rec.Body.String())
		}
	}
	if roomSvc.updateCalls != 0 || roomSvc.archiveCall != 0 {
		t.Fatalf("cross-tenant calls mutated service: update=%d archive=%d", roomSvc.updateCalls, roomSvc.archiveCall)
	}

	// Update validation: empty update rejected with 400.
	if bad := invokeAgentJSON(app.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{}); bad.Code != http.StatusBadRequest {
		t.Fatalf("empty room update status=%d want 400", bad.Code)
	}

	// Update happy path.
	updRec := invokeAgentJSON(app.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id":     "room_second",
		"name":        "Release v2",
		"description": "Updated checklist",
	})
	if updRec.Code != http.StatusOK {
		t.Fatalf("room update status=%d body=%s", updRec.Code, updRec.Body.String())
	}
	if err := json.Unmarshal(updRec.Body.Bytes(), &detail); err != nil || detail.Name != "Release v2" {
		t.Fatalf("unexpected updated detail: %+v err=%v", detail, err)
	}

	// Archive requires explicit boolean field.
	if bad := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_second"}); bad.Code != http.StatusBadRequest {
		t.Fatalf("archive without archived field status=%d want 400", bad.Code)
	}

	// Archive & unarchive happy path.
	archRec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_second", "archived": true})
	if archRec.Code != http.StatusOK {
		t.Fatalf("archive status=%d body=%s", archRec.Code, archRec.Body.String())
	}
	if err := json.Unmarshal(archRec.Body.Bytes(), &detail); err != nil || !detail.Archived || detail.ArchivedAt == nil {
		t.Fatalf("expected archived=true, got %+v", detail)
	}
	unarchRec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_second", "archived": false})
	if unarchRec.Code != http.StatusOK {
		t.Fatalf("unarchive status=%d body=%s", unarchRec.Code, unarchRec.Body.String())
	}
	var unarchDetail teamhubagentapi.AgentRoomDetail
	if err := json.Unmarshal(unarchRec.Body.Bytes(), &unarchDetail); err != nil || unarchDetail.Archived || unarchDetail.ArchivedAt != nil {
		t.Fatalf("expected archived=false, got %+v", unarchDetail)
	}

	// Error mappings on owner/immutable conflicts.
	roomSvc.archiveErr = collaboration.ErrRoomOwnerRequired
	if rec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_second", "archived": true}); rec.Code != http.StatusForbidden {
		t.Fatalf("ErrRoomOwnerRequired status=%d want 403", rec.Code)
	}
	roomSvc.archiveErr = collaboration.ErrRoomIsWorkRoom
	if rec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_second", "archived": true}); rec.Code != http.StatusConflict {
		t.Fatalf("ErrRoomIsWorkRoom status=%d want 409", rec.Code)
	}
}

func TestAgentRoomDeleteTierCPreflightConfirmationTOCTOUAndExecute(t *testing.T) {
	t.Parallel()

	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_target":    sampleRoom("room_target", "tenant_1", "Disposable Room"),
			"room_other_ten": sampleRoom("room_other_ten", "tenant_2", "Other Tenant Room"),
		},
	}
	app, cards := newInboxRoomPinsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		nil, roomSvc, nil,
	)

	// Explicit room_id is strictly required (never defaults to auth.RoomID).
	if rec := invokeAgentJSON(app.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{}); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty room_id status=%d want 400 body=%s", rec.Code, rec.Body.String())
	}
	if len(*cards) != 0 {
		t.Fatalf("expected 0 cards on invalid request, got %d", len(*cards))
	}

	// Pre-flight rejections must NEVER open a confirmation card.
	preflightCases := []struct {
		name       string
		roomID     string
		err        error
		wantStatus int
	}{
		{"cross_tenant", "room_other_ten", pgx.ErrNoRows, http.StatusNotFound},
		{"non_owner", "room_target", collaboration.ErrRoomOwnerRequired, http.StatusForbidden},
		{"direct_immutable", "room_target", collaboration.ErrDirectRoomImmutable, http.StatusConflict},
		{"thread_immutable", "room_target", collaboration.ErrThreadImmutable, http.StatusConflict},
		{"work_room", "room_target", collaboration.ErrRoomIsWorkRoom, http.StatusConflict},
		{"pending_card", "room_target", collaboration.ErrPendingCardDecision, http.StatusConflict},
	}
	for _, tc := range preflightCases {
		roomSvc.preflightFn = func(context.Context, string, string, string) (httpapi.Room, error) {
			return httpapi.Room{}, tc.err
		}
		rec := invokeAgentJSON(app.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{"room_id": tc.roomID})
		if rec.Code != tc.wantStatus {
			t.Fatalf("preflight %s status=%d want %d body=%s", tc.name, rec.Code, tc.wantStatus, rec.Body.String())
		}
		if len(*cards) != 0 {
			t.Fatalf("preflight %s opened confirmation card unexpectedly", tc.name)
		}
	}
	roomSvc.preflightFn = nil

	// Happy pre-flight opens a Sponsor-locked Tier C confirmation card.
	delRec := invokeAgentJSON(app.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
		"room_id":   "room_target",
		"rationale": "Project finished and archived",
	})
	if delRec.Code != http.StatusOK {
		t.Fatalf("room delete status=%d body=%s", delRec.Code, delRec.Body.String())
	}
	var receipt CliPendingConfirmationResponse
	if err := json.Unmarshal(delRec.Body.Bytes(), &receipt); err != nil {
		t.Fatalf("decode receipt: %v", err)
	}
	if receipt.Status != "pending_confirmation" || receipt.ActionCode != cliActionCodeRoomDelete {
		t.Fatalf("unexpected receipt: %+v", receipt)
	}
	if len(*cards) != 1 {
		t.Fatalf("expected 1 confirmation card, got %d", len(*cards))
	}
	card := (*cards)[0].CliActionConfirmation
	if card == nil || card.View.RiskLevel != "high" || card.View.Domain != "room" ||
		len(card.View.RiskFlags) != 1 || card.View.RiskFlags[0] != typedcard.CliActionRiskFlagIrreversible {
		t.Fatalf("unexpected confirmation card view: %+v", card)
	}
	if card.Request.ExpectedStateVersion == "" {
		t.Fatal("expected non-empty ExpectedStateVersion for TOCTOU protection")
	}

	// TOCTOU drift rejection: rename room before approval -> state_conflict, DeleteRoom NOT called.
	drifted := roomSvc.rooms["room_target"]
	drifted.Name = "Renamed Before Approval"
	drifted.UpdatedAt = drifted.UpdatedAt.Add(5 * time.Minute)
	roomSvc.rooms["room_target"] = drifted

	reqBytes, _ := json.Marshal(card.Request)
	driftRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_room_del_drift",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || driftRes.Status != "failed" || !strings.Contains(driftRes.Outcome, "state_conflict") {
		t.Fatalf("expected TOCTOU state_conflict, got status=%q outcome=%q err=%v", driftRes.Status, driftRes.Outcome, err)
	}
	if roomSvc.deleteCalls != 0 {
		t.Fatalf("DeleteRoom must not run after TOCTOU drift, calls=%d", roomSvc.deleteCalls)
	}

	// Restore exact state and approve -> executes DeleteRoom cleanly.
	roomSvc.rooms["room_target"] = sampleRoom("room_target", "tenant_1", "Disposable Room")
	okRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_room_del_ok",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || okRes.Status != "succeeded" {
		t.Fatalf("expected succeeded room delete, got status=%q outcome=%q err=%v", okRes.Status, okRes.Outcome, err)
	}
	if roomSvc.deleteCalls != 1 {
		t.Fatalf("expected 1 DeleteRoom call, got %d", roomSvc.deleteCalls)
	}

	// Re-executing after deletion triggers TOCTOU state_conflict (room no longer exists).
	againRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_room_del_again",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || againRes.Status != "failed" || !strings.Contains(againRes.Outcome, "state_conflict") {
		t.Fatalf("expected state_conflict after deletion, got status=%q outcome=%q err=%v", againRes.Status, againRes.Outcome, err)
	}
}

func TestAgentMessagePinsCRUDAndCrossTenantIsolation(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 10, 30, 0, 0, time.UTC)
	seq := int64(12)
	pinsSvc := &fakeAgentMessagePinsService{
		rooms: map[string]httpapi.Room{
			"room_ctx":       sampleRoom("room_ctx", "tenant_1", "Team"),
			"room_other_ten": sampleRoom("room_other_ten", "tenant_2", "Other"),
		},
		pinsByRoom: map[string][]httpapi.MessagePin{
			"room_ctx": {
				{
					Message: httpapi.Message{
						Id:          "msg_pinned_1",
						RoomId:      "room_ctx",
						RoomSeq:     &seq,
						RawMessage:  "Release checklist pinned",
						MessageKind: httpapi.MessageKind("conversation"),
						Author:      httpapi.ActorRef{Id: "actor_sponsor_1", TenantId: "tenant_1", Kind: httpapi.ActorKindHuman, DisplayName: "Alice"},
						CreatedAt:   now,
					},
					PinnedByActorId: "actor_sponsor_1",
					PinnedAt:        now,
				},
			},
		},
	}
	app, _ := newInboxRoomPinsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		nil, nil, pinsSvc,
	)

	// List pins defaults to auth.RoomID.
	listRec := invokeAgentJSON(app.listAgentMessagePins, http.MethodPost, "/api/agent/v1/messages/pins/list", map[string]any{})
	if listRec.Code != http.StatusOK {
		t.Fatalf("pins list status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listResp teamhubagentapi.AgentMessagePinsListResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil || listResp.RoomId != "room_ctx" || len(listResp.Items) != 1 || listResp.Items[0].MessageId != "msg_pinned_1" {
		t.Fatalf("unexpected pins list: %+v err=%v", listResp, err)
	}

	// Pin and unpin happy path.
	pinRec := invokeAgentJSON(app.pinAgentMessage, http.MethodPost, "/api/agent/v1/messages/pin", map[string]any{"message_id": "msg_2"})
	if pinRec.Code != http.StatusOK {
		t.Fatalf("pin status=%d body=%s", pinRec.Code, pinRec.Body.String())
	}
	var pinResp teamhubagentapi.AgentMessagePinMutationResponse
	if err := json.Unmarshal(pinRec.Body.Bytes(), &pinResp); err != nil || !pinResp.Pinned || pinResp.MessageId != "msg_2" || pinResp.RoomId != "room_ctx" {
		t.Fatalf("unexpected pin resp: %+v err=%v", pinResp, err)
	}

	unpinRec := invokeAgentJSON(app.unpinAgentMessage, http.MethodPost, "/api/agent/v1/messages/unpin", map[string]any{"message_id": "msg_2"})
	if unpinRec.Code != http.StatusOK {
		t.Fatalf("unpin status=%d body=%s", unpinRec.Code, unpinRec.Body.String())
	}
	if err := json.Unmarshal(unpinRec.Body.Bytes(), &pinResp); err != nil || pinResp.Pinned {
		t.Fatalf("unexpected unpin resp: %+v err=%v", pinResp, err)
	}

	// Missing message_id rejected with 400.
	if bad := invokeAgentJSON(app.pinAgentMessage, http.MethodPost, "/api/agent/v1/messages/pin", map[string]any{}); bad.Code != http.StatusBadRequest {
		t.Fatalf("missing message_id status=%d want 400", bad.Code)
	}

	// Cross-tenant isolation: tenant_2 room blocked with 404 before any pin service call.
	beforeList, beforePin, beforeUnpin := pinsSvc.listCalls, pinsSvc.pinCalls, pinsSvc.unpinCalls
	if rec := invokeAgentJSON(app.listAgentMessagePins, http.MethodPost, "/api/agent/v1/messages/pins/list", map[string]any{"room_id": "room_other_ten"}); rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant list pins status=%d want 404", rec.Code)
	}
	if rec := invokeAgentJSON(app.pinAgentMessage, http.MethodPost, "/api/agent/v1/messages/pin", map[string]any{"room_id": "room_other_ten", "message_id": "msg_x"}); rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant pin status=%d want 404", rec.Code)
	}
	if rec := invokeAgentJSON(app.unpinAgentMessage, http.MethodPost, "/api/agent/v1/messages/unpin", map[string]any{"room_id": "room_other_ten", "message_id": "msg_x"}); rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant unpin status=%d want 404", rec.Code)
	}
	if pinsSvc.listCalls != beforeList || pinsSvc.pinCalls != beforePin || pinsSvc.unpinCalls != beforeUnpin {
		t.Fatal("cross-tenant message pin calls reached underlying service")
	}
}

func TestAgentInboxRoomPinsActionPolicyMatrix(t *testing.T) {
	t.Parallel()

	future := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC).Format(time.RFC3339)

	type routeCase struct {
		name   string
		tier   string
		invoke func(app *App) *httptest.ResponseRecorder
	}
	cases := []routeCase{
		{"inbox_list", "A", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you", nil)
		}},
		{"inbox_snooze", "B", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.snoozeAgentNeedsYouInboxItem, http.MethodPost, "/api/agent/v1/inbox/needs-you/snooze", map[string]any{"item_kind": "decision", "item_id": "dec_1", "snoozed_until": future})
		}},
		{"inbox_unsnooze", "B", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.unsnoozeAgentNeedsYouInboxItem, http.MethodPost, "/api/agent/v1/inbox/needs-you/unsnooze", map[string]any{"item_kind": "decision", "item_id": "dec_1"})
		}},
		{"room_get", "A", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.getAgentRoom, http.MethodPost, "/api/agent/v1/rooms/get", map[string]any{})
		}},
		{"room_update", "B", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{"name": "Renamed"})
		}},
		{"room_archive", "B", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"archived": true})
		}},
		{"room_delete", "C", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{"room_id": "room_ctx"})
		}},
		{"message_pins_list", "A", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.listAgentMessagePins, http.MethodPost, "/api/agent/v1/messages/pins/list", map[string]any{})
		}},
		{"message_pin", "B", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.pinAgentMessage, http.MethodPost, "/api/agent/v1/messages/pin", map[string]any{"message_id": "msg_1"})
		}},
		{"message_unpin", "B", func(a *App) *httptest.ResponseRecorder {
			return invokeAgentJSON(a.unpinAgentMessage, http.MethodPost, "/api/agent/v1/messages/unpin", map[string]any{"message_id": "msg_1"})
		}},
	}

	profiles := []struct {
		name        string
		auth        agentauth.Authorization
		allowA      bool
		allowInboxA bool
		allowBC     bool
	}{
		{"anotherme_meta", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false), true, true, true},
		{"general_agent", newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false), true, false, false},
		{"read_only_sweep", newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false), true, true, false},
		{"task_context", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false), true, false, false},
		{"external_non_owner", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", true), false, false, false},
	}

	for _, profile := range profiles {
		for _, tc := range cases {
			roomSvc := &fakeAgentRoomLifecycleService{
				rooms: map[string]httpapi.Room{"room_ctx": sampleRoom("room_ctx", "tenant_1", "Ops")},
			}
			pinsSvc := &fakeAgentMessagePinsService{
				rooms: map[string]httpapi.Room{"room_ctx": sampleRoom("room_ctx", "tenant_1", "Ops")},
			}
			app, _ := newInboxRoomPinsTestApp(profile.auth, &fakeAgentInboxService{}, roomSvc, pinsSvc)
			rec := tc.invoke(app)
			wantOK := profile.allowBC
			if tc.name == "inbox_list" {
				wantOK = profile.allowInboxA
			} else if tc.tier == "A" {
				wantOK = profile.allowA
			}
			if wantOK && rec.Code != http.StatusOK {
				t.Errorf("profile=%s route=%s (tier %s): got %d want 200; body=%s", profile.name, tc.name, tc.tier, rec.Code, rec.Body.String())
			}
			if !wantOK && rec.Code != http.StatusForbidden {
				t.Errorf("profile=%s route=%s (tier %s): got %d want 403; body=%s", profile.name, tc.name, tc.tier, rec.Code, rec.Body.String())
			}
		}
	}

	// Missing Sponsor / owner must be rejected with 403 on every route.
	noSponsor := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	noSponsor.SponsorAccountID = ""
	noSponsor.UserArtifactOwnerAccountID = ""
	for _, tc := range cases {
		roomSvc := &fakeAgentRoomLifecycleService{
			rooms: map[string]httpapi.Room{"room_ctx": sampleRoom("room_ctx", "tenant_1", "Ops")},
		}
		pinsSvc := &fakeAgentMessagePinsService{
			rooms: map[string]httpapi.Room{"room_ctx": sampleRoom("room_ctx", "tenant_1", "Ops")},
		}
		app, _ := newInboxRoomPinsTestApp(noSponsor, &fakeAgentInboxService{}, roomSvc, pinsSvc)
		rec := tc.invoke(app)
		if rec.Code != http.StatusForbidden {
			t.Errorf("missing sponsor route=%s: got %d want 403", tc.name, rec.Code)
		}
	}

	// Verify readOnlySweepAllowedRoute matches Tier A only (all B/C blocked).
	for _, allowed := range roomInboxPinsReadOnlyAllowlistRoutes {
		method, path, _ := strings.Cut(allowed, " ")
		if !readOnlySweepAllowedRoute(method, path, path) {
			t.Errorf("expected readOnlySweepAllowedRoute(%q, %q) = true", method, path)
		}
	}
	for _, blocked := range []string{
		"/api/agent/v1/inbox/needs-you/snooze",
		"/api/agent/v1/inbox/needs-you/unsnooze",
		"/api/agent/v1/rooms/update",
		"/api/agent/v1/rooms/archive",
		"/api/agent/v1/rooms/delete",
		"/api/agent/v1/messages/pin",
		"/api/agent/v1/messages/unpin",
		"/api/agent/v1/side-chats/create",
		"/api/agent/v1/side-chats/update",
		"/api/agent/v1/side-chats/recap",
		"/api/agent/v1/side-chats/delete",
	} {
		if readOnlySweepAllowedRoute(http.MethodPost, blocked, blocked) {
			t.Errorf("expected readOnlySweepAllowedRoute(POST, %q) = false", blocked)
		}
	}

	// Verify error helper handles non-pgx internal errors cleanly without leaking err details.
	errApp, _ := newInboxRoomPinsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		&fakeAgentInboxService{getFn: func(context.Context, string, string, bool, int32) (needsyouinbox.Inbox, error) {
			return needsyouinbox.Inbox{}, errors.New("db password=secret")
		}},
		nil, nil,
	)
	errRec := invokeAgentJSON(errApp.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you", nil)
	if errRec.Code != http.StatusInternalServerError || strings.Contains(errRec.Body.String(), "secret") {
		t.Fatalf("unexpected internal error response: status=%d body=%s", errRec.Code, errRec.Body.String())
	}
}

func TestAgentRoomPinsCrossRoomIDORAndInboxSecretRedaction(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 10, 30, 0, 0, time.UTC)
	seq := int64(5)
	secretDesc := "Acquisition price $50M"
	secretRoom := sampleRoom("room_secret", "tenant_1", "Executive M&A Confidential")
	secretRoom.Description = &secretDesc
	publicRoom := sampleRoom("room_public", "tenant_1", "Public Standup")
	otherJoinedRoom := sampleRoom("room_other_joined", "tenant_1", "Other Joined Room")

	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_public":       publicRoom,
			"room_secret":       secretRoom,
			"room_other_joined": otherJoinedRoom,
		},
		memberRooms: map[string]bool{
			"room_public":       true,
			"room_other_joined": true,
		},
	}
	pinsSvc := &fakeAgentMessagePinsService{
		rooms: map[string]httpapi.Room{
			"room_public":       publicRoom,
			"room_secret":       secretRoom,
			"room_other_joined": otherJoinedRoom,
		},
		memberRooms: map[string]bool{
			"room_public":       true,
			"room_other_joined": true,
		},
		pinsByRoom: map[string][]httpapi.MessagePin{
			"room_public": {{
				Message: httpapi.Message{
					Id: "msg_pub_pin", RoomId: "room_public", RoomSeq: &seq,
					RawMessage: "Standup at 10am",
					Author:     httpapi.ActorRef{Id: "actor_sponsor_1", TenantId: "tenant_1", Kind: httpapi.ActorKindHuman, DisplayName: "Alice"},
					CreatedAt:  now,
				},
				PinnedByActorId: "actor_sponsor_1", PinnedAt: now,
			}},
			"room_secret": {{
				Message: httpapi.Message{
					Id: "msg_sec_pin", RoomId: "room_secret", RoomSeq: &seq,
					RawMessage: "CONFIDENTIAL: Board approved Project Titan acquisition terms",
					Author:     httpapi.ActorRef{Id: "actor_sponsor_1", TenantId: "tenant_1", Kind: httpapi.ActorKindHuman, DisplayName: "Alice"},
					CreatedAt:  now,
				},
				PinnedByActorId: "actor_sponsor_1", PinnedAt: now,
			}},
		},
	}
	inboxSvc := &fakeAgentInboxService{
		getFn: func(_ context.Context, _, _ string, _ bool, _ int32) (needsyouinbox.Inbox, error) {
			return needsyouinbox.Inbox{
				GeneratedAt: now,
				HerdrTerminals: []needsyouinbox.HerdrTerminalItem{{
					ID:           "comp_1/term_secret_1",
					ComputerID:   "comp_1",
					ComputerName: "Mac Studio",
					Address:      "term_secret_1",
					Cwd:          "/users/alice/code",
					Tail:         "Authorization: Bearer sk-live-SUPERSECRET99999 running in /users/alice/code",
					UpdatedAt:    now,
				}},
			}, nil
		},
	}

	// 1. General Agent member of room_public ONLY (#1235).
	genAuth := newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false)
	genAuth.RoomID = "room_public"
	genApp, _ := newInboxRoomPinsTestApp(genAuth, inboxSvc, roomSvc, pinsSvc)

	if rec := invokeAgentJSON(genApp.getAgentRoom, http.MethodPost, "/api/agent/v1/rooms/get", map[string]any{"room_id": "room_public"}); rec.Code != http.StatusOK {
		t.Fatalf("general agent reading own room_public: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(genApp.listAgentMessagePins, http.MethodPost, "/api/agent/v1/messages/pins/list", map[string]any{"room_id": "room_public"}); rec.Code != http.StatusOK {
		t.Fatalf("general agent listing pins in own room_public: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Non-member room_secret must fail closed with 404 and leak zero metadata or pin body.
	secRoomRec := invokeAgentJSON(genApp.getAgentRoom, http.MethodPost, "/api/agent/v1/rooms/get", map[string]any{"room_id": "room_secret"})
	if secRoomRec.Code != http.StatusNotFound || strings.Contains(secRoomRec.Body.String(), "Executive M&A") || strings.Contains(secRoomRec.Body.String(), "$50M") {
		t.Fatalf("general agent cross-room /rooms/get leaked secret room: status=%d body=%s", secRoomRec.Code, secRoomRec.Body.String())
	}
	callsBefore := pinsSvc.listCalls
	secPinsRec := invokeAgentJSON(genApp.listAgentMessagePins, http.MethodPost, "/api/agent/v1/messages/pins/list", map[string]any{"room_id": "room_secret"})
	if secPinsRec.Code != http.StatusNotFound || pinsSvc.listCalls != callsBefore || strings.Contains(secPinsRec.Body.String(), "Project Titan") {
		t.Fatalf("general agent cross-room /messages/pins/list leaked secret pins: status=%d calls=%d/%d body=%s", secPinsRec.Code, pinsSvc.listCalls, callsBefore, secPinsRec.Body.String())
	}
	// General Agent must be denied Sponsor Needs You inbox (#1235).
	if inboxRec := invokeAgentJSON(genApp.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you", nil); inboxRec.Code != http.StatusForbidden {
		t.Fatalf("general agent /inbox/needs-you: status=%d want 403 body=%s", inboxRec.Code, inboxRec.Body.String())
	}

	// 2. alter_ego Task scoped to room_public cannot inspect room_other_joined or inbox (#1235).
	taskAuth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false)
	taskAuth.RoomID = "room_public"
	taskApp, _ := newInboxRoomPinsTestApp(taskAuth, inboxSvc, roomSvc, pinsSvc)
	if rec := invokeAgentJSON(taskApp.getAgentRoom, http.MethodPost, "/api/agent/v1/rooms/get", map[string]any{"room_id": "room_public"}); rec.Code != http.StatusOK {
		t.Fatalf("task reading its own room_public: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(taskApp.getAgentRoom, http.MethodPost, "/api/agent/v1/rooms/get", map[string]any{"room_id": "room_other_joined"}); rec.Code != http.StatusNotFound {
		t.Fatalf("task reading another room: status=%d want 404 body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(taskApp.listAgentMessagePins, http.MethodPost, "/api/agent/v1/messages/pins/list", map[string]any{"room_id": "room_other_joined"}); rec.Code != http.StatusNotFound {
		t.Fatalf("task listing pins in another room: status=%d want 404 body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(taskApp.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("task /inbox/needs-you: status=%d want 403 body=%s", rec.Code, rec.Body.String())
	}

	// 3. AnotherMe Meta can read inbox, and secrets + lowercase host paths are redacted (#1235).
	metaAuth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	metaApp, _ := newInboxRoomPinsTestApp(metaAuth, inboxSvc, roomSvc, pinsSvc)
	metaInboxRec := invokeAgentJSON(metaApp.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you", nil)
	if metaInboxRec.Code != http.StatusOK {
		t.Fatalf("anotherme /inbox/needs-you: status=%d body=%s", metaInboxRec.Code, metaInboxRec.Body.String())
	}
	body := metaInboxRec.Body.String()
	for _, forbidden := range []string{"sk-live-SUPERSECRET99999", "/users/alice/code"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("anotherme /inbox/needs-you leaked %q: %s", forbidden, body)
		}
	}
}

func TestAgentNeedsYouInboxAllFieldsAndHostPathBypasses1236(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 11, 0, 0, 0, time.UTC)
	originRoomName := "Deploy /Users/alice/My Projects/origin-room"
	termRoomName := `Ops C:\users\alice\.ssh\id_rsa`
	dueText := "Before ~/projects/prod/keys.env rotation"
	inboxSvc := &fakeAgentInboxService{
		getFn: func(_ context.Context, _, _ string, _ bool, _ int32) (needsyouinbox.Inbox, error) {
			return needsyouinbox.Inbox{
				GeneratedAt: now,
				Decisions: []needsyouinbox.DecisionItem{{
					DecisionID: "dec_1236",
					MessageID:  "msg_1236",
					RoomID:     "room_1",
					RoomName:   `Room \\fileserver\finance\payroll.xlsx`,
					RoomKind:   "group",
					CardJSON:   json.RawMessage(`{"kind":"decision","title":"Approve ghp_1234567890abcdef1234","status":"pending"}`),
					CreatedAt:  now,
				}},
				WaitingWorkItems: []needsyouinbox.WorkItemEntry{{
					WorkItem:       workitem.Item{ID: "wi_1236", Number: 1, Kind: "task", Title: "Check /users/alice/code", State: "waiting", Priority: "high", CreatedAt: now, UpdatedAt: now},
					OriginRoomName: &originRoomName,
				}},
				HerdrTerminals: []needsyouinbox.HerdrTerminalItem{{
					ID:           "comp_1/term_1236",
					ComputerID:   "comp_1",
					ComputerName: "Mac /Users/alice/private-host",
					Address:      "unix:///Users/alice/.herdr/sock?token=sk-proj-addrsecret12345",
					Name:         "/Users/alice/private-name",
					Cwd:          "/users/alice/code",
					Title:        "Opening /Users/alice/My Projects/secret-app",
					RoomName:     &termRoomName,
					BlockKind:    "prompt /Users/alice/blockkind sk-proj-blksecret12345",
					BlockReason:  `Allow C:\users\alice\.ssh\id_rsa`,
					Tail:         "Authorization: Bearer sk-live-SUPERSECRET9999 and ~/projects/prod/keys.env and \\\\fileserver\\finance\\payroll.xlsx and th_agent_abcdef1234567890\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw_HEAD_CUT_PEM_BODY_777\n-----END RSA PRIVATE KEY-----",
					UpdatedAt:    now,
				}},
				DueTrackingItems: []needsyouinbox.TrackingItemEntry{{
					ID:        "ti_1236",
					Kind:      "commitment",
					Content:   "Rotate AKIAIOSFODNN7EXAMPLE",
					DueText:   &dueText,
					SourceRef: "/Users/alice/My Projects/secret-notes.md",
					CreatedAt: now,
					UpdatedAt: now,
				}},
			}, nil
		},
	}

	metaAuth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	app, _ := newInboxRoomPinsTestApp(metaAuth, inboxSvc, nil, nil)
	rec := invokeAgentJSON(app.getAgentNeedsYouInbox, http.MethodGet, "/api/agent/v1/inbox/needs-you", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("/inbox/needs-you status=%d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, forbidden := range []string{
		"sk-live-SUPERSECRET9999",
		"ghp_1234567890abcdef1234",
		"th_agent_abcdef1234567890",
		"AKIAIOSFODNN7EXAMPLE",
		"/users/alice/code",
		"/Users/alice/private-name",
		"/Users/alice/private-host",
		"My Projects",
		"secret-app",
		"origin-room",
		"secret-notes.md",
		`C:\\users\\alice`,
		"id_rsa",
		"~/projects/prod/keys.env",
		"keys.env",
		"fileserver",
		"payroll.xlsx",
		"sk-proj-addrsecret12345",
		"sk-proj-blksecret12345",
		"blockkind",
		"HEAD_CUT_PEM_BODY_777",
		"END RSA PRIVATE KEY",
	} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("/inbox/needs-you leaked %q in body=%s", forbidden, body)
		}
	}
	if !strings.Contains(body, "[REDACTED]") || !strings.Contains(body, "[redacted-path]") {
		t.Fatalf("expected redaction placeholders in inbox response: %s", body)
	}
}

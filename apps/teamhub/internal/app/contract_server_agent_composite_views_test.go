package app

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type stubCompositeViewReader struct {
	mu sync.Mutex

	authorizedRooms map[string]collaboration.AgentCatchupRoomInfo // key: tenant|actor|room
	workItems       collaboration.AgentBriefWorkItemsPage
	failedRuns      collaboration.AgentBriefFailedRunsPage
	catchupMsgs     collaboration.AgentCatchupHighlightsPage
	catchupItems    []collaboration.AgentBriefWorkItemRecord
	catchupRuns     []collaboration.AgentCatchupRunRecord

	lastBriefScope    collaboration.AgentBriefScope
	lastBriefLimit    int
	lastBriefSince    time.Time
	lastBriefUntil    time.Time
	lastCatchupUntil  time.Time
	lastCatchupRoomID string
	messagesReadCount int
	workItemsCount    int
	runsReadCount     int
}

func newStubCompositeViewReader() *stubCompositeViewReader {
	return &stubCompositeViewReader{
		authorizedRooms: make(map[string]collaboration.AgentCatchupRoomInfo),
	}
}

func (s *stubCompositeViewReader) allowRoom(tenantID, actorID string, info collaboration.AgentCatchupRoomInfo) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.authorizedRooms[tenantID+"|"+actorID+"|"+info.ID] = info
}

func (s *stubCompositeViewReader) ListAgentBriefActiveWorkItems(
	_ context.Context,
	scope collaboration.AgentBriefScope,
	limit int,
) (collaboration.AgentBriefWorkItemsPage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastBriefScope = scope
	s.lastBriefLimit = limit
	if len(s.workItems.Items) > limit {
		return collaboration.AgentBriefWorkItemsPage{
			Items:      append([]collaboration.AgentBriefWorkItemRecord(nil), s.workItems.Items[:limit]...),
			TotalCount: max(s.workItems.TotalCount, len(s.workItems.Items)),
			Truncated:  true,
		}, nil
	}
	return s.workItems, nil
}

func (s *stubCompositeViewReader) ListAgentBriefFailedRuns(
	_ context.Context,
	scope collaboration.AgentBriefScope,
	since, until time.Time,
	limit int,
) (collaboration.AgentBriefFailedRunsPage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastBriefScope = scope
	s.lastBriefSince = since
	s.lastBriefUntil = until
	s.lastBriefLimit = limit
	var inWindow []collaboration.AgentBriefFailedRunRecord
	for _, r := range s.failedRuns.Items {
		if r.UpdatedAt.Before(since) || r.UpdatedAt.After(until) {
			continue
		}
		inWindow = append(inWindow, r)
	}
	total := len(inWindow)
	truncated := false
	if len(inWindow) > limit {
		inWindow = inWindow[:limit]
		truncated = true
	}
	if inWindow == nil {
		inWindow = []collaboration.AgentBriefFailedRunRecord{}
	}
	return collaboration.AgentBriefFailedRunsPage{
		Items:      inWindow,
		TotalCount: total,
		Truncated:  truncated,
	}, nil
}

func (s *stubCompositeViewReader) GetAgentCatchupRoom(
	_ context.Context,
	tenantID, agentActorID, roomID string,
) (collaboration.AgentCatchupRoomInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastCatchupRoomID = roomID
	info, ok := s.authorizedRooms[tenantID+"|"+agentActorID+"|"+roomID]
	if !ok {
		return collaboration.AgentCatchupRoomInfo{}, pgx.ErrNoRows
	}
	return info, nil
}

func (s *stubCompositeViewReader) ListAgentRoomCatchupMessages(
	_ context.Context,
	_, _, _ string,
	_, _ time.Time,
	limit int,
) (collaboration.AgentCatchupHighlightsPage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.messagesReadCount++
	if len(s.catchupMsgs.Items) > limit {
		return collaboration.AgentCatchupHighlightsPage{
			Items:      append([]collaboration.AgentCatchupHighlightRecord(nil), s.catchupMsgs.Items[:limit]...),
			TotalCount: max(s.catchupMsgs.TotalCount, len(s.catchupMsgs.Items)),
			Truncated:  true,
		}, nil
	}
	return s.catchupMsgs, nil
}

func (s *stubCompositeViewReader) ListAgentRoomCatchupWorkItems(
	_ context.Context,
	_, _, _ string,
	_ int,
) ([]collaboration.AgentBriefWorkItemRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.workItemsCount++
	return append([]collaboration.AgentBriefWorkItemRecord(nil), s.catchupItems...), nil
}

func (s *stubCompositeViewReader) ListAgentRoomCatchupRuns(
	_ context.Context,
	_, _, _ string,
	since, until time.Time,
	_ int,
) ([]collaboration.AgentCatchupRunRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.runsReadCount++
	s.lastCatchupUntil = until
	out := make([]collaboration.AgentCatchupRunRecord, 0, len(s.catchupRuns))
	for _, r := range s.catchupRuns {
		if r.UpdatedAt.Before(since) || r.UpdatedAt.After(until) {
			continue
		}
		out = append(out, r)
	}
	return out, nil
}

type scopedConfirmationRecord struct {
	owner   typedcard.AgentPendingConfirmationsFilter
	summary typedcard.AgentPendingConfirmationSummary
}

type stubPendingConfirmationsReader struct {
	mu      sync.Mutex
	records []scopedConfirmationRecord
	calls   int
	last    typedcard.AgentPendingConfirmationsFilter
}

func (s *stubPendingConfirmationsReader) ListAgentPendingConfirmations(
	_ context.Context,
	filter typedcard.AgentPendingConfirmationsFilter,
) (typedcard.AgentPendingConfirmationsPage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	s.last = filter
	var matched []typedcard.AgentPendingConfirmationSummary
	for _, rec := range s.records {
		if rec.owner.TenantID != filter.TenantID ||
			rec.owner.AgentActorID != filter.AgentActorID ||
			rec.owner.SponsorActorID != filter.SponsorActorID ||
			rec.owner.AlterEgoTaskID != filter.AlterEgoTaskID {
			continue
		}
		if filter.RoomID != "" && rec.summary.RoomID != filter.RoomID {
			continue
		}
		matched = append(matched, rec.summary)
	}
	total := len(matched)
	truncated := false
	if filter.Limit > 0 && len(matched) > filter.Limit {
		matched = matched[:filter.Limit]
		truncated = true
	}
	if matched == nil {
		matched = []typedcard.AgentPendingConfirmationSummary{}
	}
	return typedcard.AgentPendingConfirmationsPage{
		Items:      matched,
		TotalCount: total,
		Truncated:  truncated,
	}, nil
}

type stubBriefPersonalPulse struct {
	personalPulseService
	mu    sync.Mutex
	goals []personalpulse.Goal
	err   error
	calls int
}

func (s *stubBriefPersonalPulse) ListGoals(
	_ context.Context,
	_, _ string,
	_ personalpulse.ListGoalsInput,
) (personalpulse.GoalListResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	if s.err != nil {
		return personalpulse.GoalListResult{}, s.err
	}
	return personalpulse.GoalListResult{
		Items: append([]personalpulse.Goal(nil), s.goals...),
	}, nil
}

func TestGetAgentTodayBriefAggregatesScrubsAndEnforcesPolicy(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC().Truncate(time.Second)
	expires := now.Add(10 * time.Minute)
	viewReader := newStubCompositeViewReader()
	viewReader.workItems = collaboration.AgentBriefWorkItemsPage{
		Items: []collaboration.AgentBriefWorkItemRecord{
			{
				ID:        "wi_1",
				RoomID:    "room_eng",
				Title:     "Investigate leak at /Users/alice/.ssh/id_rsa Bearer th_agent_secret_leak_999999",
				Status:    "in_progress",
				UpdatedAt: now.Add(-15 * time.Minute),
			},
			{
				ID:        "wi_2",
				RoomID:    "room_ops",
				Title:     "Ship Wave 6 composite governance",
				Status:    "open",
				UpdatedAt: now.Add(-30 * time.Minute),
			},
		},
		TotalCount: 2,
	}
	viewReader.failedRuns = collaboration.AgentBriefFailedRunsPage{
		Items: []collaboration.AgentBriefFailedRunRecord{
			{
				RunID:        "run_fail_1",
				RoomID:       "room_eng",
				Status:       "failed",
				ErrorSummary: "Timeout calling /Users/alice/private/key with Bearer sk-secret-token-1234567890",
				UpdatedAt:    now.Add(-5 * time.Minute),
			},
			{
				RunID:        "run_fail_future",
				RoomID:       "room_eng",
				Status:       "failed",
				ErrorSummary: "After generated_at must be excluded",
				UpdatedAt:    now.Add(5 * time.Minute),
			},
		},
		TotalCount: 1,
	}
	confReader := &stubPendingConfirmationsReader{
		records: []scopedConfirmationRecord{
			{
				owner: typedcard.AgentPendingConfirmationsFilter{
					TenantID:       "tenant_1",
					AgentActorID:   "actor_anotherme_1",
					SponsorActorID: "actor_human_1",
				},
				summary: typedcard.AgentPendingConfirmationSummary{
					RequestID: "dec_own_1",
					Action:    "room.delete",
					RoomID:    "room_eng",
					Status:    "pending",
					Summary:   "Delete /Users/alice/workspace room",
					ExpiresAt: &expires,
				},
			},
			{
				owner: typedcard.AgentPendingConfirmationsFilter{
					TenantID:       "tenant_1",
					AgentActorID:   "actor_other_agent",
					SponsorActorID: "actor_human_1",
				},
				summary: typedcard.AgentPendingConfirmationSummary{
					RequestID: "dec_other_agent",
					Action:    "room.delete",
					RoomID:    "room_eng",
					Status:    "pending",
					Summary:   "Must never leak to anotherme",
				},
			},
		},
	}
	pulseStub := &stubBriefPersonalPulse{
		goals: []personalpulse.Goal{
			{
				ID:              "goal_1",
				Title:           "Deliver AI-Native CLI Wave 6 at /Users/alice/repo",
				Status:          "active",
				Health:          "on_track",
				ProgressPercent: 85,
				TargetDate:      "2026-12-31",
			},
			{
				ID:              "goal_2",
				Title:           "Second goal truncated when limit=1",
				Status:          "active",
				Health:          "on_track",
				ProgressPercent: 40,
			},
		},
	}

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	sweepRunToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_sweep_brief_1",
		RunID:              "run_sweep_1",
		TenantID:           "tenant_1",
		AgentID:            "agent_anotherme_1",
		AgentActorID:       "actor_anotherme_1",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "run_sweep_1",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: 1,
		IAT:                now.Add(-time.Minute).Unix(),
		EXP:                now.Add(15 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatalf("SignRunToken failed: %v", err)
	}

	a := &App{
		signingKey:                      signingKey,
		agentCompositeViewReader:        viewReader,
		agentPendingConfirmationsReader: confReader,
		personalPulse:                   pulseStub,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			if action != "brief_today" {
				t.Fatalf("unexpected action %q", action)
			}
			switch token {
			case "th_agent_anotherme_token_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:                 "tenant_1",
						AgentID:                  "agent_anotherme_1",
						AgentActorID:             "actor_anotherme_1",
						AgentType:                "anotherme",
						SponsorActorID:           "actor_human_1",
						UserArtifactOwnerActorID: "actor_human_1",
					},
					PolicyMode: agentcredential.PolicyModeDefault,
				}, nil
			case "th_agent_general_token_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_general_1",
						AgentActorID:   "actor_general_1",
						AgentType:      "general",
						SponsorActorID: "actor_human_1",
					},
					PolicyMode: agentcredential.PolicyModeDefault,
				}, nil
			case "th_agent_task_ctx_token_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:                 "tenant_1",
						AgentID:                  "agent_anotherme_1",
						AgentActorID:             "actor_anotherme_1",
						AgentType:                "anotherme",
						SponsorActorID:           "actor_human_1",
						UserArtifactOwnerActorID: "actor_human_1",
					},
					RoomID:            "room_task_9",
					ParticipantTaskID: "task_9",
					PolicyMode:        agentcredential.PolicyModeDefault,
				}, nil
			case "th_agent_ext_tainted_123456":
				return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
			case sweepRunToken:
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:                 "tenant_1",
						AgentID:                  "agent_anotherme_1",
						AgentActorID:             "actor_anotherme_1",
						AgentType:                "anotherme",
						SponsorActorID:           "actor_human_1",
						UserArtifactOwnerActorID: "actor_human_1",
					},
					PolicyMode: agentcredential.PolicyModeReadOnlySweep,
				}, nil
			default:
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
		}),
	}
	handler := newAgentAPIContractEngineWithTarget(a)

	// 1. AnotherMe happy path with limit=1 (exercises truncation, scrubbing, and exact summary_counts).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today?window_hours=48&limit=1", nil)
	req.Header.Set("Authorization", "Bearer th_agent_anotherme_token_123456")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("anotherme brief status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotCC := rec.Header().Get("Cache-Control"); gotCC != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", gotCC)
	}
	rawBody := rec.Body.String()
	for _, forbidden := range []string{"/Users/alice", "th_agent_secret_leak", "sk-secret-token", "dec_other_agent"} {
		if strings.Contains(rawBody, forbidden) {
			t.Fatalf("brief response leaked %q: %s", forbidden, rawBody)
		}
	}
	var brief teamhubagentapi.AgentTodayBriefResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &brief); err != nil {
		t.Fatalf("unmarshal brief: %v", err)
	}
	if brief.WindowHours != 48 {
		t.Fatalf("window_hours = %d, want 48", brief.WindowHours)
	}
	if len(brief.PendingConfirmations) != 1 || brief.PendingConfirmations[0].RequestId != "dec_own_1" {
		t.Fatalf("unexpected pending_confirmations: %+v", brief.PendingConfirmations)
	}
	if len(brief.ActiveWorkItems) != 1 || brief.SummaryCounts.ActiveWorkItems != 2 {
		t.Fatalf("unexpected work items: items=%d count=%d", len(brief.ActiveWorkItems), brief.SummaryCounts.ActiveWorkItems)
	}
	if len(brief.RecentFailedRuns) != 1 || brief.SummaryCounts.RecentFailedRuns != 1 {
		t.Fatalf("unexpected failed runs: %+v", brief.RecentFailedRuns)
	}
	if len(brief.ActiveGoals) != 1 || brief.SummaryCounts.ActiveGoals != 2 {
		t.Fatalf("unexpected active_goals: items=%d count=%d", len(brief.ActiveGoals), brief.SummaryCounts.ActiveGoals)
	}
	if !brief.SummaryCounts.Truncated {
		t.Fatalf("expected summary_counts.truncated=true when limit=1 caps sections")
	}

	// 2. General Agent fails closed on Personal Pulse goals (zero calls to ListGoals, empty array).
	pulseCallsBefore := pulseStub.calls
	recGen := httptest.NewRecorder()
	reqGen := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today", nil)
	reqGen.Header.Set("Authorization", "Bearer th_agent_general_token_123456")
	handler.ServeHTTP(recGen, reqGen)
	if recGen.Code != http.StatusOK {
		t.Fatalf("general brief status=%d body=%s", recGen.Code, recGen.Body.String())
	}
	var genBrief teamhubagentapi.AgentTodayBriefResponse
	if err := json.Unmarshal(recGen.Body.Bytes(), &genBrief); err != nil {
		t.Fatalf("unmarshal general brief: %v", err)
	}
	if len(genBrief.ActiveGoals) != 0 || genBrief.SummaryCounts.ActiveGoals != 0 {
		t.Fatalf("general agent must not see active_goals: %+v", genBrief.ActiveGoals)
	}
	if pulseStub.calls != pulseCallsBefore {
		t.Fatalf("personalPulse.ListGoals must not be called for general agent")
	}

	// 3. Task Context confines to its bound Room and fails closed on active_goals.
	recTask := httptest.NewRecorder()
	reqTask := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today", nil)
	reqTask.Header.Set("Authorization", "Bearer th_agent_task_ctx_token_123456")
	handler.ServeHTTP(recTask, reqTask)
	if recTask.Code != http.StatusOK {
		t.Fatalf("task brief status=%d body=%s", recTask.Code, recTask.Body.String())
	}
	if viewReader.lastBriefScope.RoomID != "room_task_9" || viewReader.lastBriefScope.AlterEgoTaskID != "task_9" {
		t.Fatalf("task context scope was not confined: %+v", viewReader.lastBriefScope)
	}
	if pulseStub.calls != pulseCallsBefore {
		t.Fatalf("personalPulse.ListGoals must not be called in task context")
	}

	// 4. External Non-Owner rejected fail-closed with 403.
	recExt := httptest.NewRecorder()
	reqExt := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today", nil)
	reqExt.Header.Set("Authorization", "Bearer th_agent_ext_tainted_123456")
	handler.ServeHTTP(recExt, reqExt)
	if recExt.Code != http.StatusForbidden {
		t.Fatalf("external non-owner status=%d, want 403 body=%s", recExt.Code, recExt.Body.String())
	}

	// 5. read_only_sweep Run Token is permitted (HTTP 200).
	recSweep := httptest.NewRecorder()
	reqSweep := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today", nil)
	reqSweep.Header.Set("Authorization", "Bearer "+sweepRunToken)
	handler.ServeHTTP(recSweep, reqSweep)
	if recSweep.Code != http.StatusOK {
		t.Fatalf("read_only_sweep brief status=%d, want 200 body=%s", recSweep.Code, recSweep.Body.String())
	}

	// 6. Invalid query bounds rejected with 400.
	for _, badQuery := range []string{
		"window_hours=0",
		"window_hours=169",
		"window_hours=abc",
		"limit=0",
		"limit=26",
		"limit=xyz",
	} {
		recBad := httptest.NewRecorder()
		reqBad := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today?"+badQuery, nil)
		reqBad.Header.Set("Authorization", "Bearer th_agent_anotherme_token_123456")
		handler.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusBadRequest {
			t.Fatalf("query %q status=%d, want 400 body=%s", badQuery, recBad.Code, recBad.Body.String())
		}
	}
}

func TestGetAgentRoomCatchupAuthIsolationSanitizationAndValidation(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC().Truncate(time.Second)
	expires := now.Add(5 * time.Minute)
	viewReader := newStubCompositeViewReader()
	viewReader.allowRoom("tenant_1", "actor_agent_1", collaboration.AgentCatchupRoomInfo{
		ID:   "room_alpha",
		Name: "Release Ops /Users/alice/secret",
		Kind: "room",
	})
	viewReader.catchupMsgs = collaboration.AgentCatchupHighlightsPage{
		Items: []collaboration.AgentCatchupHighlightRecord{
			{
				MessageID:         "msg_1",
				AuthorActorID:     "actor_human_1",
				AuthorDisplayName: "Alice /Users/alice/home",
				AuthorKind:        "human",
				MessageKind:       "conversation",
				Excerpt:           "Check token Bearer th_agent_super_secret_123456 in /Users/alice/project",
				CreatedAt:         now.Add(-20 * time.Minute),
			},
			{
				MessageID:         "msg_empty_after_trim",
				AuthorActorID:     "actor_human_1",
				AuthorDisplayName: "Alice",
				AuthorKind:        "human",
				MessageKind:       "conversation",
				Excerpt:           "   \n\t  ",
				CreatedAt:         now.Add(-10 * time.Minute),
			},
		},
		TotalCount: 2,
	}
	viewReader.catchupItems = []collaboration.AgentBriefWorkItemRecord{
		{
			ID:        "wi_room_1",
			RoomID:    "room_alpha",
			Title:     "Fix CI flake in /Users/alice/repo",
			Status:    "open",
			UpdatedAt: now.Add(-15 * time.Minute),
		},
	}
	viewReader.catchupRuns = []collaboration.AgentCatchupRunRecord{
		{
			RunID:        "run_room_1",
			AgentActorID: "actor_agent_1",
			Status:       "failed",
			Summary:      "Auth error with Bearer sk-secret-999999999",
			UpdatedAt:    now.Add(-5 * time.Minute),
		},
		{
			RunID:        "run_room_after_until",
			AgentActorID: "actor_agent_1",
			Status:       "completed",
			Summary:      "After window.until must be excluded",
			UpdatedAt:    now.Add(5 * time.Minute),
		},
	}

	confReader := &stubPendingConfirmationsReader{
		records: []scopedConfirmationRecord{
			{
				owner: typedcard.AgentPendingConfirmationsFilter{
					TenantID:       "tenant_1",
					AgentActorID:   "actor_agent_1",
					SponsorActorID: "actor_human_1",
				},
				summary: typedcard.AgentPendingConfirmationSummary{
					RequestID: "dec_room_own",
					Action:    "room.archive",
					RoomID:    "room_alpha",
					Status:    "pending",
					Summary:   "Archive room_alpha",
					ExpiresAt: &expires,
				},
			},
			{
				owner: typedcard.AgentPendingConfirmationsFilter{
					TenantID:       "tenant_1",
					AgentActorID:   "actor_agent_other",
					SponsorActorID: "actor_human_1",
				},
				summary: typedcard.AgentPendingConfirmationSummary{
					RequestID: "dec_room_other_agent",
					Action:    "room.delete",
					RoomID:    "room_alpha",
					Status:    "pending",
					Summary:   "Other agent card in same room must NEVER leak",
				},
			},
			{
				owner: typedcard.AgentPendingConfirmationsFilter{
					TenantID:       "tenant_1",
					AgentActorID:   "actor_agent_1",
					SponsorActorID: "actor_human_1",
				},
				summary: typedcard.AgentPendingConfirmationSummary{
					RequestID: "dec_other_room",
					Action:    "room.delete",
					RoomID:    "room_beta",
					Status:    "pending",
					Summary:   "Other room card must NOT appear in room_alpha catchup",
				},
			},
		},
	}

	signingKey := []byte("fedcba9876543210fedcba9876543210")
	sweepRunToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_sweep_catchup_1",
		RunID:              "run_sweep_catchup",
		TenantID:           "tenant_1",
		AgentID:            "agent_1",
		AgentActorID:       "actor_agent_1",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "run_sweep_catchup",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: 1,
		IAT:                now.Add(-time.Minute).Unix(),
		EXP:                now.Add(15 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatalf("SignRunToken failed: %v", err)
	}

	a := &App{
		signingKey:                      signingKey,
		agentCompositeViewReader:        viewReader,
		agentPendingConfirmationsReader: confReader,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
			if action != "room_catchup" {
				t.Fatalf("unexpected action %q", action)
			}
			switch token {
			case "th_agent_member_token_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_1",
						AgentActorID:   "actor_agent_1",
						AgentType:      "anotherme",
						SponsorActorID: "actor_human_1",
					},
					PolicyMode: agentcredential.PolicyModeDefault,
				}, nil
			case "th_agent_cross_tenant_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_2",
						AgentID:        "agent_2",
						AgentActorID:   "actor_agent_1",
						AgentType:      "anotherme",
						SponsorActorID: "actor_human_2",
					},
					PolicyMode: agentcredential.PolicyModeDefault,
				}, nil
			case "th_agent_task_bound_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_1",
						AgentActorID:   "actor_agent_1",
						AgentType:      "anotherme",
						SponsorActorID: "actor_human_1",
					},
					RoomID:            "room_other",
					ParticipantTaskID: "task_bound_1",
					PolicyMode:        agentcredential.PolicyModeDefault,
				}, nil
			case "th_agent_ext_blocked_123456":
				return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
			case sweepRunToken:
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_1",
						AgentActorID:   "actor_agent_1",
						AgentType:      "anotherme",
						SponsorActorID: "actor_human_1",
					},
					PolicyMode: agentcredential.PolicyModeReadOnlySweep,
				}, nil
			default:
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
		}),
	}
	handler := newAgentAPIContractEngineWithTarget(a)

	// 1. Authorized member gets sanitized catchup with ONLY caller-owned room confirmations.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/rooms/room_alpha/catchup?since_hours=6&limit=20", nil)
	req.Header.Set("Authorization", "Bearer th_agent_member_token_123456")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("authorized catchup status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotCC := rec.Header().Get("Cache-Control"); gotCC != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", gotCC)
	}
	bodyText := rec.Body.String()
	for _, forbidden := range []string{
		"/Users/alice",
		"th_agent_super_secret",
		"sk-secret-999999999",
		"dec_room_other_agent",
		"dec_other_room",
	} {
		if strings.Contains(bodyText, forbidden) {
			t.Fatalf("room catchup leaked %q: %s", forbidden, bodyText)
		}
	}
	var catchup teamhubagentapi.AgentRoomCatchupResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &catchup); err != nil {
		t.Fatalf("unmarshal catchup: %v", err)
	}
	if catchup.Room.Id != "room_alpha" || catchup.Room.Kind != teamhubagentapi.AgentCatchupRoomKindRoom {
		t.Fatalf("unexpected room: %+v", catchup.Room)
	}
	if len(catchup.Highlights) != 1 || catchup.Highlights[0].MessageId != "msg_1" {
		t.Fatalf("expected 1 non-empty highlight, got: %+v", catchup.Highlights)
	}
	if len(catchup.PendingConfirmations) != 1 || catchup.PendingConfirmations[0].RequestId != "dec_room_own" {
		t.Fatalf("expected ONLY caller's confirmation in room_alpha, got: %+v", catchup.PendingConfirmations)
	}
	if len(catchup.OpenWorkItems) != 1 || len(catchup.RecentRuns) != 1 {
		t.Fatalf("unexpected work items/runs: %+v %+v", catchup.OpenWorkItems, catchup.RecentRuns)
	}

	// 2. Valid RFC3339 `since` timestamp works cleanly.
	sinceRFC := now.Add(-30 * time.Minute).Format(time.RFC3339)
	recSince := httptest.NewRecorder()
	reqSince := httptest.NewRequest(http.MethodGet, "/api/agent/v1/rooms/room_alpha/catchup?since="+sinceRFC, nil)
	reqSince.Header.Set("Authorization", "Bearer th_agent_member_token_123456")
	handler.ServeHTTP(recSince, reqSince)
	if recSince.Code != http.StatusOK {
		t.Fatalf("catchup with since=%q status=%d body=%s", sinceRFC, recSince.Code, recSince.Body.String())
	}

	// 3. read_only_sweep Run Token is permitted (HTTP 200).
	recSweep := httptest.NewRecorder()
	reqSweep := httptest.NewRequest(http.MethodGet, "/api/agent/v1/rooms/room_alpha/catchup", nil)
	reqSweep.Header.Set("Authorization", "Bearer "+sweepRunToken)
	handler.ServeHTTP(recSweep, reqSweep)
	if recSweep.Code != http.StatusOK {
		t.Fatalf("read_only_sweep catchup status=%d, want 200 body=%s", recSweep.Code, recSweep.Body.String())
	}

	// 4. Non-member and cross-tenant rooms fail closed with 404 BEFORE reading messages, work items, runs, or confirmations!
	msgsBefore := viewReader.messagesReadCount
	wiBefore := viewReader.workItemsCount
	runsBefore := viewReader.runsReadCount
	confBefore := confReader.calls

	for _, tc := range []struct {
		name  string
		path  string
		token string
	}{
		{"non-member room", "/api/agent/v1/rooms/room_unjoined/catchup", "th_agent_member_token_123456"},
		{"cross-tenant room", "/api/agent/v1/rooms/room_alpha/catchup", "th_agent_cross_tenant_123456"},
	} {
		recDeny := httptest.NewRecorder()
		reqDeny := httptest.NewRequest(http.MethodGet, tc.path, nil)
		reqDeny.Header.Set("Authorization", "Bearer "+tc.token)
		handler.ServeHTTP(recDeny, reqDeny)
		if recDeny.Code != http.StatusNotFound {
			t.Fatalf("%s status=%d, want 404 body=%s", tc.name, recDeny.Code, recDeny.Body.String())
		}
	}
	if viewReader.messagesReadCount != msgsBefore ||
		viewReader.workItemsCount != wiBefore ||
		viewReader.runsReadCount != runsBefore ||
		confReader.calls != confBefore {
		t.Fatalf("unauthorized room catchup read downstream data before failing closed")
	}

	// 5. Task Context targeting a different room fails closed with 403.
	recTask := httptest.NewRecorder()
	reqTask := httptest.NewRequest(http.MethodGet, "/api/agent/v1/rooms/room_alpha/catchup", nil)
	reqTask.Header.Set("Authorization", "Bearer th_agent_task_bound_123456")
	handler.ServeHTTP(recTask, reqTask)
	if recTask.Code != http.StatusForbidden {
		t.Fatalf("task context wrong room status=%d, want 403 body=%s", recTask.Code, recTask.Body.String())
	}

	// 6. External Non-Owner fails closed with 403.
	recExt := httptest.NewRecorder()
	reqExt := httptest.NewRequest(http.MethodGet, "/api/agent/v1/rooms/room_alpha/catchup", nil)
	reqExt.Header.Set("Authorization", "Bearer th_agent_ext_blocked_123456")
	handler.ServeHTTP(recExt, reqExt)
	if recExt.Code != http.StatusForbidden {
		t.Fatalf("external non-owner status=%d, want 403 body=%s", recExt.Code, recExt.Body.String())
	}

	// 7. Validation errors return 400.
	futureRFC := now.Add(2 * time.Hour).Format(time.RFC3339)
	tooOldRFC := now.Add(-200 * time.Hour).Format(time.RFC3339)
	for _, badURL := range []string{
		"/api/agent/v1/rooms/room_alpha/catchup?since_hours=0",
		"/api/agent/v1/rooms/room_alpha/catchup?since_hours=169",
		"/api/agent/v1/rooms/room_alpha/catchup?since_hours=6&since=" + sinceRFC,
		"/api/agent/v1/rooms/room_alpha/catchup?since=not-a-timestamp",
		"/api/agent/v1/rooms/room_alpha/catchup?since=" + futureRFC,
		"/api/agent/v1/rooms/room_alpha/catchup?since=" + tooOldRFC,
		"/api/agent/v1/rooms/room_alpha/catchup?limit=0",
		"/api/agent/v1/rooms/room_alpha/catchup?limit=101",
	} {
		recBad := httptest.NewRecorder()
		reqBad := httptest.NewRequest(http.MethodGet, badURL, nil)
		reqBad.Header.Set("Authorization", "Bearer th_agent_member_token_123456")
		handler.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusBadRequest {
			t.Fatalf("url %q status=%d, want 400 body=%s", badURL, recBad.Code, recBad.Body.String())
		}
	}
}

func TestGetAgentTodayBriefFailsClosed503OnPersonalPulseErrorWhileGeneralAgentReturns200(t *testing.T) {
	t.Parallel()

	viewReader := newStubCompositeViewReader()
	confReader := &stubPendingConfirmationsReader{}
	pulseStub := &stubBriefPersonalPulse{
		err: errors.New("postgres connection refused at /var/run/postgresql"),
	}

	a := &App{
		agentCompositeViewReader:        viewReader,
		agentPendingConfirmationsReader: confReader,
		personalPulse:                   pulseStub,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, token, _ string) (agentauth.Authorization, error) {
			switch token {
			case "th_agent_anotherme_err_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:                 "tenant_1",
						AgentID:                  "agent_anotherme_1",
						AgentActorID:             "actor_anotherme_1",
						AgentType:                "anotherme",
						SponsorActorID:           "actor_human_1",
						UserArtifactOwnerActorID: "actor_human_1",
					},
					PolicyMode: agentcredential.PolicyModeDefault,
				}, nil
			case "th_agent_general_ok_123456":
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_general_1",
						AgentActorID:   "actor_general_1",
						AgentType:      "general",
						SponsorActorID: "actor_human_1",
					},
					PolicyMode: agentcredential.PolicyModeDefault,
				}, nil
			default:
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			}
		}),
	}
	handler := newAgentAPIContractEngineWithTarget(a)

	// 1. Authorized AnotherMe hitting a genuine Personal Pulse backend error MUST fail closed with 503 (never 200 + []).
	recErr := httptest.NewRecorder()
	reqErr := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today", nil)
	reqErr.Header.Set("Authorization", "Bearer th_agent_anotherme_err_123456")
	handler.ServeHTTP(recErr, reqErr)
	if recErr.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when personalPulse fails for authorized caller, got %d body=%s", recErr.Code, recErr.Body.String())
	}
	if strings.Contains(recErr.Body.String(), "postgres") || strings.Contains(recErr.Body.String(), "/var/run") {
		t.Fatalf("503 response leaked raw backend error internals: %s", recErr.Body.String())
	}
	if pulseStub.calls != 1 {
		t.Fatalf("expected 1 ListGoals call for authorized caller, got %d", pulseStub.calls)
	}

	// 2. Unauthorized General Agent MUST still succeed with 200 + active_goals: [] without calling ListGoals.
	recGen := httptest.NewRecorder()
	reqGen := httptest.NewRequest(http.MethodGet, "/api/agent/v1/brief/today", nil)
	reqGen.Header.Set("Authorization", "Bearer th_agent_general_ok_123456")
	handler.ServeHTTP(recGen, reqGen)
	if recGen.Code != http.StatusOK {
		t.Fatalf("expected 200 for unauthorized general agent, got %d body=%s", recGen.Code, recGen.Body.String())
	}
	var genBrief teamhubagentapi.AgentTodayBriefResponse
	if err := json.Unmarshal(recGen.Body.Bytes(), &genBrief); err != nil {
		t.Fatalf("unmarshal general brief: %v", err)
	}
	if len(genBrief.ActiveGoals) != 0 || genBrief.SummaryCounts.ActiveGoals != 0 {
		t.Fatalf("expected empty active_goals for general agent, got %+v", genBrief.ActiveGoals)
	}
	if pulseStub.calls != 1 {
		t.Fatalf("general agent must not call ListGoals, got %d calls", pulseStub.calls)
	}
}

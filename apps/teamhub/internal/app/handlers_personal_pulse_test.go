package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubPersonalPulseService struct {
	getMomentsFn        func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.MomentsEditionInput) (personalpulse.MomentsEditionResult, error)
	markMomentsSeenFn   func(ctx context.Context, tenantID, ownerActorID string) (time.Time, error)
	recordFeedbackFn    func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.RecordMomentFeedbackInput) (personalpulse.RecordMomentFeedbackResult, error)
	listIdeasFn         func(ctx context.Context, tenantID, ownerActorID, statusFilter string) (personalpulse.IdeaListResult, error)
	createIdeaFn        func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateIdeaInput) (personalpulse.Idea, error)
	distillIdeasFn      func(ctx context.Context, tenantID, ownerActorID string) (personalpulse.DistillIdeasResult, error)
	updateIdeaFn        func(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.UpdateIdeaInput) (personalpulse.Idea, error)
	deleteIdeaFn        func(ctx context.Context, tenantID, ownerActorID, ideaID string) error
	promoteIdeaFn       func(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.PromoteIdeaInput) (personalpulse.PromoteIdeaResult, error)
	listGoalsFn         func(ctx context.Context, tenantID, ownerActorID, statusFilter string) (personalpulse.GoalListResult, error)
	createGoalFn        func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateGoalInput) (personalpulse.Goal, error)
	updateGoalFn        func(ctx context.Context, tenantID, ownerActorID, goalID string, input personalpulse.UpdateGoalInput) (personalpulse.Goal, error)
	deleteGoalFn        func(ctx context.Context, tenantID, ownerActorID, goalID string) error
	spawnGoalWorkItemFn func(ctx context.Context, accountID, tenantID, ownerActorID, goalID string, input personalpulse.SpawnGoalWorkItemInput) (personalpulse.SpawnGoalWorkItemResult, error)
	reconcileHealthsFn  func(ctx context.Context) (int, error)
}

func (s *stubPersonalPulseService) GetMomentsEdition(ctx context.Context, tenantID, ownerActorID string, input personalpulse.MomentsEditionInput) (personalpulse.MomentsEditionResult, error) {
	return s.getMomentsFn(ctx, tenantID, ownerActorID, input)
}
func (s *stubPersonalPulseService) MarkMomentsSeen(ctx context.Context, tenantID, ownerActorID string) (time.Time, error) {
	if s.markMomentsSeenFn != nil {
		return s.markMomentsSeenFn(ctx, tenantID, ownerActorID)
	}
	return time.Now().UTC(), nil
}
func (s *stubPersonalPulseService) RecordMomentFeedback(ctx context.Context, tenantID, ownerActorID string, input personalpulse.RecordMomentFeedbackInput) (personalpulse.RecordMomentFeedbackResult, error) {
	return s.recordFeedbackFn(ctx, tenantID, ownerActorID, input)
}
func (s *stubPersonalPulseService) ListIdeas(ctx context.Context, tenantID, ownerActorID, statusFilter string) (personalpulse.IdeaListResult, error) {
	return s.listIdeasFn(ctx, tenantID, ownerActorID, statusFilter)
}
func (s *stubPersonalPulseService) CreateIdea(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateIdeaInput) (personalpulse.Idea, error) {
	return s.createIdeaFn(ctx, tenantID, ownerActorID, input)
}
func (s *stubPersonalPulseService) DistillIdeas(ctx context.Context, tenantID, ownerActorID string) (personalpulse.DistillIdeasResult, error) {
	return s.distillIdeasFn(ctx, tenantID, ownerActorID)
}
func (s *stubPersonalPulseService) UpdateIdea(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.UpdateIdeaInput) (personalpulse.Idea, error) {
	return s.updateIdeaFn(ctx, tenantID, ownerActorID, ideaID, input)
}
func (s *stubPersonalPulseService) DeleteIdea(ctx context.Context, tenantID, ownerActorID, ideaID string) error {
	return s.deleteIdeaFn(ctx, tenantID, ownerActorID, ideaID)
}
func (s *stubPersonalPulseService) PromoteIdeaToGoal(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.PromoteIdeaInput) (personalpulse.PromoteIdeaResult, error) {
	return s.promoteIdeaFn(ctx, tenantID, ownerActorID, ideaID, input)
}
func (s *stubPersonalPulseService) ListGoals(ctx context.Context, tenantID, ownerActorID, statusFilter string) (personalpulse.GoalListResult, error) {
	return s.listGoalsFn(ctx, tenantID, ownerActorID, statusFilter)
}
func (s *stubPersonalPulseService) CreateGoal(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateGoalInput) (personalpulse.Goal, error) {
	return s.createGoalFn(ctx, tenantID, ownerActorID, input)
}
func (s *stubPersonalPulseService) UpdateGoal(ctx context.Context, tenantID, ownerActorID, goalID string, input personalpulse.UpdateGoalInput) (personalpulse.Goal, error) {
	return s.updateGoalFn(ctx, tenantID, ownerActorID, goalID, input)
}
func (s *stubPersonalPulseService) DeleteGoal(ctx context.Context, tenantID, ownerActorID, goalID string) error {
	return s.deleteGoalFn(ctx, tenantID, ownerActorID, goalID)
}
func (s *stubPersonalPulseService) SpawnGoalWorkItem(ctx context.Context, accountID, tenantID, ownerActorID, goalID string, input personalpulse.SpawnGoalWorkItemInput) (personalpulse.SpawnGoalWorkItemResult, error) {
	if s.spawnGoalWorkItemFn != nil {
		return s.spawnGoalWorkItemFn(ctx, accountID, tenantID, ownerActorID, goalID, input)
	}
	return personalpulse.SpawnGoalWorkItemResult{}, nil
}
func (s *stubPersonalPulseService) ReconcileActiveGoalHealths(ctx context.Context) (int, error) {
	if s.reconcileHealthsFn != nil {
		return s.reconcileHealthsFn(ctx)
	}
	return 0, nil
}

func newPersonalPulseTestContext(method, path, body, tenantParam, idKey, idVal, sessionTenant, sessionActor string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	c.Request = req
	params := gin.Params{{Key: "tenantId", Value: tenantParam}}
	if idKey != "" {
		params = append(params, gin.Param{Key: idKey, Value: idVal})
	}
	c.Params = params
	c.Set("request_id", "req_pulse_test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_1",
			HumanTenantID: sessionTenant,
			HumanActorID:  sessionActor,
		},
	})
	return c, rec
}

func TestPersonalPulseHandlersMomentsIdeasGoalsAndContractErrors(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 9, 0, 0, 0, time.UTC)
	sampleIdea := personalpulse.Idea{
		ID:           "idea_1",
		TenantID:     "ten_1",
		OwnerActorID: "actor_1",
		OriginKind:   "wiki_collision",
		Status:       "fresh",
		Title:        "Weekly Local Wiki Digest",
		Summary:      "Run zero-token synthesis every Sunday",
		Confidence:   91,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	sampleGoal := personalpulse.Goal{
		ID:               "goal_1",
		TenantID:         "ten_1",
		OwnerActorID:     "actor_1",
		SourceIdeaID:     "idea_1",
		Title:            "Weekly Local Wiki Digest",
		Outcome:          "Publish verified weekly brief",
		Status:           "active",
		Health:           "on_track",
		Cadence:          "weekly",
		ContractLocked:   true,
		ContractRevision: 2,
		ProgressPercent:  50,
		Checkpoints: []personalpulse.GoalCheckpoint{
			{ID: "cp_1", Title: "Verify brief", Kind: "local_evidence", Verified: true, EvidenceDigest: "sha256:abcdef123456"},
		},
		CreatedAt: now,
		UpdatedAt: now,
	}

	app := &App{
		personalPulse: &stubPersonalPulseService{
			getMomentsFn: func(_ context.Context, tenantID, ownerActorID string, input personalpulse.MomentsEditionInput) (personalpulse.MomentsEditionResult, error) {
				if tenantID != "ten_1" || ownerActorID != "actor_1" {
					t.Fatalf("unexpected owner %s/%s", tenantID, ownerActorID)
				}
				return personalpulse.MomentsEditionResult{
					EditionSlot:      "morning",
					ReferenceDay:     "2026-12-09",
					GeneratedAt:      now,
					Headline:         "1 active goal moving forward.",
					SummaryNarration: "Good morning.",
					Metrics:          personalpulse.MomentsMetrics{ActiveGoals: 1, LockedContracts: 1},
					FocusPriorities:  []personalpulse.FocusPriority{{Rank: 1, Kind: "goal", Title: sampleGoal.Title, StatusLabel: "on_track"}},
					Moments:          []personalpulse.MomentItem{{Key: "goal_cp:goal_1:cp_1", Category: "goal_proof", Kind: "goal_checkpoint", Title: "Verified brief", Summary: "Sealed", Timestamp: now, SourceLabel: "Goal Contract"}},
					DreamingRules:    []personalpulse.DreamingRuleView{{ID: "rule_1", Text: "Client replies -> Tell now", Status: "active", Source: "user"}},
				}, nil
			},
			recordFeedbackFn: func(_ context.Context, _, _ string, input personalpulse.RecordMomentFeedbackInput) (personalpulse.RecordMomentFeedbackResult, error) {
				return personalpulse.RecordMomentFeedbackResult{
					MomentKey:       input.MomentKey,
					Action:          input.Action,
					AppliedRuleID:   "rule_2",
					AppliedRuleText: "Verified brief -> Tell now",
					UpdatedAt:       now,
				}, nil
			},
			promoteIdeaFn: func(_ context.Context, _, _, _ string, _ personalpulse.PromoteIdeaInput) (personalpulse.PromoteIdeaResult, error) {
				promoted := sampleIdea
				promoted.Status = "promoted"
				promoted.PromotedGoalID = sampleGoal.ID
				return personalpulse.PromoteIdeaResult{Idea: promoted, Goal: sampleGoal}, nil
			},
			updateGoalFn: func(_ context.Context, _, _, _ string, input personalpulse.UpdateGoalInput) (personalpulse.Goal, error) {
				if input.Checkpoints != nil {
					return personalpulse.Goal{}, personalpulse.ErrContractLocked
				}
				return sampleGoal, nil
			},
		},
	}

	// 1. GET Moments edition
	c, rec := newPersonalPulseTestContext(http.MethodGet, "/v0/tenants/ten_1/personal-pulse/moments", "", "ten_1", "", "", "ten_1", "actor_1")
	c.Set(contractParamsKey, httpapi.GetPersonalMomentsEditionParams{})
	app.getPersonalMomentsEdition(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("moments status=%d want 200 body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers: %v", rec.Header())
	}
	var edition httpapi.PersonalMomentsEditionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &edition); err != nil {
		t.Fatalf("unmarshal edition: %v", err)
	}
	if edition.EditionSlot != httpapi.PersonalMomentsEditionMorning || len(edition.Moments) != 1 {
		t.Fatalf("unexpected edition=%+v", edition)
	}

	// 2. POST Moment feedback
	c, rec = newPersonalPulseTestContext(http.MethodPost, "/v0/tenants/ten_1/personal-pulse/moments/feedback",
		`{"moment_key":"goal_cp:goal_1:cp_1","action":"tell_sooner","subject_title":"Verified brief"}`,
		"ten_1", "", "", "ten_1", "actor_1")
	app.recordPersonalMomentFeedback(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("feedback status=%d want 200 body=%s", rec.Code, rec.Body.String())
	}

	// 3. POST Promote Idea -> Goal (empty body allowed)
	c, rec = newPersonalPulseTestContext(http.MethodPost, "/v0/tenants/ten_1/personal-pulse/ideas/idea_1/promote",
		"", "ten_1", "ideaId", "idea_1", "ten_1", "actor_1")
	app.promotePersonalIdeaToGoal(c)
	if rec.Code != http.StatusCreated {
		t.Fatalf("promote status=%d want 201 body=%s", rec.Code, rec.Body.String())
	}

	// 4. PATCH locked Goal checkpoints returns 409 GOAL_CONTRACT_LOCKED
	c, rec = newPersonalPulseTestContext(http.MethodPatch, "/v0/tenants/ten_1/personal-pulse/goals/goal_1",
		`{"checkpoints":[{"title":"Weaken bar"}]}`, "ten_1", "goalId", "goal_1", "ten_1", "actor_1")
	app.updatePersonalGoal(c)
	if rec.Code != http.StatusConflict {
		t.Fatalf("locked goal status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "GOAL_CONTRACT_LOCKED") {
		t.Fatalf("expected GOAL_CONTRACT_LOCKED code, got %s", rec.Body.String())
	}

	// 5. Cross-tenant isolation hides resource with 404
	c, rec = newPersonalPulseTestContext(http.MethodGet, "/v0/tenants/ten_other/personal-pulse/moments", "", "ten_other", "", "", "ten_1", "actor_1")
	c.Set(contractParamsKey, httpapi.GetPersonalMomentsEditionParams{})
	app.getPersonalMomentsEdition(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404", rec.Code)
	}
}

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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubPersonalPulseService struct {
	getMomentsFn          func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.MomentsEditionInput) (personalpulse.MomentsEditionResult, error)
	markMomentsSeenFn     func(ctx context.Context, tenantID, ownerActorID string) (time.Time, error)
	recordFeedbackFn      func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.RecordMomentFeedbackInput) (personalpulse.RecordMomentFeedbackResult, error)
	listIdeasFn           func(ctx context.Context, tenantID, ownerActorID, statusFilter string) (personalpulse.IdeaListResult, error)
	createIdeaFn          func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateIdeaInput) (personalpulse.Idea, error)
	distillIdeasFn        func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.DistillIdeasInput) (personalpulse.DistillIdeasResult, error)
	updateIdeaFn          func(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.UpdateIdeaInput) (personalpulse.Idea, error)
	deleteIdeaFn          func(ctx context.Context, tenantID, ownerActorID, ideaID string) error
	promoteIdeaFn         func(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.PromoteIdeaInput) (personalpulse.PromoteIdeaResult, error)
	listGoalsFn           func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.ListGoalsInput) (personalpulse.GoalListResult, error)
	createGoalFn          func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateGoalInput) (personalpulse.Goal, error)
	updateGoalFn          func(ctx context.Context, tenantID, ownerActorID, goalID string, input personalpulse.UpdateGoalInput) (personalpulse.Goal, error)
	deleteGoalFn          func(ctx context.Context, tenantID, ownerActorID, goalID string) error
	spawnGoalWorkItemFn   func(ctx context.Context, accountID, tenantID, ownerActorID, goalID string, input personalpulse.SpawnGoalWorkItemInput) (personalpulse.SpawnGoalWorkItemResult, error)
	reconcileHealthsFn    func(ctx context.Context) (int, error)
	getCurationFn         func(ctx context.Context, tenantID, ownerActorID string) (personalpulse.Curation, error)
	updateCurationFn      func(ctx context.Context, tenantID, ownerActorID string, input personalpulse.UpdateCurationInput) (personalpulse.Curation, error)
	getDreamCurationFn    func(ctx context.Context, tenantID, ownerActorID string) (personalpulse.DreamCurationStatus, error)
	synthesizeEditionFn   func(ctx context.Context, req personalpulse.SynthesisJobRequest) (personalpulse.SynthesisRunSummary, error)
	enqueueDueSynthesisFn func(ctx context.Context) (int, error)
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
func (s *stubPersonalPulseService) DistillIdeas(ctx context.Context, tenantID, ownerActorID string, input personalpulse.DistillIdeasInput) (personalpulse.DistillIdeasResult, error) {
	return s.distillIdeasFn(ctx, tenantID, ownerActorID, input)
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
func (s *stubPersonalPulseService) ListGoals(ctx context.Context, tenantID, ownerActorID string, input personalpulse.ListGoalsInput) (personalpulse.GoalListResult, error) {
	return s.listGoalsFn(ctx, tenantID, ownerActorID, input)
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
func (s *stubPersonalPulseService) GetCuration(ctx context.Context, tenantID, ownerActorID string) (personalpulse.Curation, error) {
	if s.getCurationFn != nil {
		return s.getCurationFn(ctx, tenantID, ownerActorID)
	}
	return personalpulse.Curation{AutoNightlyEnabled: true, LocalMorningHour: 7, Timezone: "UTC", MutedTopics: []string{}}, nil
}
func (s *stubPersonalPulseService) UpdateCuration(ctx context.Context, tenantID, ownerActorID string, input personalpulse.UpdateCurationInput) (personalpulse.Curation, error) {
	if s.updateCurationFn != nil {
		return s.updateCurationFn(ctx, tenantID, ownerActorID, input)
	}
	return personalpulse.Curation{AutoNightlyEnabled: true, LocalMorningHour: 7, Timezone: "UTC", MutedTopics: []string{}}, nil
}
func (s *stubPersonalPulseService) GetDreamCurationStatus(ctx context.Context, tenantID, ownerActorID string) (personalpulse.DreamCurationStatus, error) {
	if s.getDreamCurationFn != nil {
		return s.getDreamCurationFn(ctx, tenantID, ownerActorID)
	}
	return personalpulse.DreamCurationStatus{AutoNightlyEnabled: true, LocalMorningHour: 7, Timezone: "UTC"}, nil
}
func (s *stubPersonalPulseService) SynthesizeAndPersistEdition(ctx context.Context, req personalpulse.SynthesisJobRequest) (personalpulse.SynthesisRunSummary, error) {
	if s.synthesizeEditionFn != nil {
		return s.synthesizeEditionFn(ctx, req)
	}
	return personalpulse.SynthesisRunSummary{}, nil
}
func (s *stubPersonalPulseService) EnqueueDueSynthesisJobs(ctx context.Context) (int, error) {
	if s.enqueueDueSynthesisFn != nil {
		return s.enqueueDueSynthesisFn(ctx)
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

func TestPersonalPulseHandlersPropagateLocaleRefreshAndRecommendations(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	var gotMomentsInput personalpulse.MomentsEditionInput
	var gotDistillInput personalpulse.DistillIdeasInput
	var gotGoalsInput personalpulse.ListGoalsInput

	app := &App{
		personalPulse: &stubPersonalPulseService{
			getMomentsFn: func(_ context.Context, _, _ string, input personalpulse.MomentsEditionInput) (personalpulse.MomentsEditionResult, error) {
				gotMomentsInput = input
				return personalpulse.MomentsEditionResult{
					EditionSlot:      "evening",
					ReferenceDay:     "2026-12-20",
					GeneratedAt:      now,
					Headline:         "\u6709 1 \u9879\u5f85\u4f60\u62cd\u677f",
					SummaryNarration: "\u4f60\u597d\uff0c\u8fd9\u662f\u4f60\u7684\u665a\u95f4\u7248\u3002",
					Locale:           "zh-CN",
					SynthesisMode:    personalpulse.SynthesisModeLLM,
					Highlights:       []string{"\u5f85\u6838\u9a8c\u6210\u679c"},
				}, nil
			},
			distillIdeasFn: func(_ context.Context, _, _ string, input personalpulse.DistillIdeasInput) (personalpulse.DistillIdeasResult, error) {
				gotDistillInput = input
				return personalpulse.DistillIdeasResult{
					CreatedCount:   1,
					UpdatedCount:   2,
					ScannedSources: []string{"work_items", "conversations", "personal_wiki"},
					Locale:         "zh-CN",
					SynthesisMode:  personalpulse.SynthesisModeDeterministic,
					Items: []personalpulse.Idea{{
						ID:           "idea_zh_1",
						TenantID:     "ten_1",
						OwnerActorID: "actor_1",
						OriginKind:   "wiki_collision",
						Status:       "fresh",
						Title:        "\u4f18\u5316\u4e2d\u6587\u63a8\u8350",
						Locale:       "zh-CN",
						Confidence:   88,
						CreatedAt:    now,
						UpdatedAt:    now,
					}},
				}, nil
			},
			listGoalsFn: func(_ context.Context, _, _ string, input personalpulse.ListGoalsInput) (personalpulse.GoalListResult, error) {
				gotGoalsInput = input
				return personalpulse.GoalListResult{
					Locale:        "zh-CN",
					SynthesisMode: personalpulse.SynthesisModeDeterministic,
					Items: []personalpulse.Goal{{
						ID:                    "goal_zh_1",
						TenantID:              "ten_1",
						OwnerActorID:          "actor_1",
						Title:                 "\u4e2d\u6587\u76ee\u6807",
						Status:                "active",
						Health:                "waiting_on_you",
						Cadence:               "weekly",
						ContractRevision:      1,
						RecommendedNextAction: "verify_checkpoint",
						RecommendedNextStep:   "\u8bf7\u6838\u9a8c\u68c0\u67e5\u70b9",
						CreatedAt:             now,
						UpdatedAt:             now,
					}},
					Recommendations: []personalpulse.GoalRecommendation{{
						SourceKey:   "idea:idea_zh_1",
						Title:       "\u63a8\u8350\u76ee\u6807",
						Outcome:     "\u5b8c\u6210\u9a8c\u6536",
						Rationale:   "\u6765\u81ea\u9ad8\u5951\u5408\u70b9\u5b50",
						Cadence:     "weekly",
						Checkpoints: []string{"\u7b2c\u4e00\u6b65"},
						Confidence:  86,
						Evidence:    []personalpulse.EvidenceItem{{Label: "\u968f\u624b\u8bb0", Kind: "pocket_note"}},
					}},
				}, nil
			},
		},
	}

	// Moments with locale + refresh + tz_offset_minutes + Accept-Language
	zh := "zh-CN"
	refreshTrue := true
	tz := 480
	c, rec := newPersonalPulseTestContext(http.MethodGet, "/v0/tenants/ten_1/personal-pulse/moments?locale=zh-CN&refresh=true&tz_offset_minutes=480", "", "ten_1", "", "", "ten_1", "actor_1")
	c.Request.Header.Set("Accept-Language", "zh-CN,zh;q=0.9")
	c.Set(contractParamsKey, httpapi.GetPersonalMomentsEditionParams{
		Locale:          &zh,
		Refresh:         &refreshTrue,
		TzOffsetMinutes: &tz,
	})
	app.getPersonalMomentsEdition(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("moments status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotMomentsInput.Locale != "zh-CN" || !gotMomentsInput.Refresh || gotMomentsInput.TZOffsetMinutes == nil || *gotMomentsInput.TZOffsetMinutes != 480 || gotMomentsInput.AcceptLanguage != "zh-CN,zh;q=0.9" {
		t.Fatalf("unexpected moments input: %+v", gotMomentsInput)
	}
	var momResp httpapi.PersonalMomentsEditionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &momResp); err != nil {
		t.Fatalf("unmarshal moments: %v", err)
	}
	if momResp.Locale == nil || *momResp.Locale != "zh-CN" || momResp.Highlights == nil || len(*momResp.Highlights) != 1 {
		t.Fatalf("missing locale/highlights in moments response: %+v", momResp)
	}

	// Distill with explicit JSON locale + force_refresh
	c, rec = newPersonalPulseTestContext(http.MethodPost, "/v0/tenants/ten_1/personal-pulse/ideas/distill", `{"locale":"zh-CN","force_refresh":true}`, "ten_1", "", "", "ten_1", "actor_1")
	c.Request.Header.Set("Accept-Language", "zh-CN")
	app.distillPersonalIdeas(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("distill status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotDistillInput.Locale != "zh-CN" || !gotDistillInput.ForceRefresh {
		t.Fatalf("unexpected distill input: %+v", gotDistillInput)
	}
	var distillResp httpapi.DistillPersonalIdeasResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &distillResp); err != nil {
		t.Fatalf("unmarshal distill: %v", err)
	}
	if distillResp.UpdatedCount == nil || *distillResp.UpdatedCount != 2 || distillResp.Locale == nil || *distillResp.Locale != "zh-CN" {
		t.Fatalf("unexpected distill response: %+v", distillResp)
	}

	// Distill with empty body still succeeds (backward compatibility)
	c, rec = newPersonalPulseTestContext(http.MethodPost, "/v0/tenants/ten_1/personal-pulse/ideas/distill", "", "ten_1", "", "", "ten_1", "actor_1")
	c.Request.Header.Set("Accept-Language", "zh-CN")
	app.distillPersonalIdeas(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("empty-body distill status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotDistillInput.AcceptLanguage != "zh-CN" {
		t.Fatalf("expected Accept-Language forwarded on empty body, got %+v", gotDistillInput)
	}

	// Goals list with locale + refresh returns recommendations and next_step
	c, rec = newPersonalPulseTestContext(http.MethodGet, "/v0/tenants/ten_1/personal-pulse/goals?locale=zh-CN&refresh=true", "", "ten_1", "", "", "ten_1", "actor_1")
	c.Set(contractParamsKey, httpapi.ListPersonalGoalsParams{Locale: &zh, Refresh: &refreshTrue})
	app.listPersonalGoals(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("goals status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotGoalsInput.Locale != "zh-CN" || !gotGoalsInput.Refresh {
		t.Fatalf("unexpected goals input: %+v", gotGoalsInput)
	}
	var goalsResp httpapi.PersonalGoalListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &goalsResp); err != nil {
		t.Fatalf("unmarshal goals: %v", err)
	}
	if goalsResp.Recommendations == nil || len(*goalsResp.Recommendations) != 1 || goalsResp.Items[0].RecommendedNextStep == nil {
		t.Fatalf("expected recommendations and recommended_next_step in goals response: %+v", goalsResp)
	}
}

func TestPersonalPulseV2CurationAndDreamCurationStatusHandlers(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 7, 0, 0, 0, time.UTC)
	var gotUpdate personalpulse.UpdateCurationInput
	app := &App{
		personalPulse: &stubPersonalPulseService{
			getCurationFn: func(_ context.Context, tenantID, ownerActorID string) (personalpulse.Curation, error) {
				if tenantID != "ten_1" || ownerActorID != "actor_1" {
					t.Fatalf("unexpected owner %s/%s", tenantID, ownerActorID)
				}
				return personalpulse.Curation{
					FocusPrompt:        "Focus on Q1 launch blockers",
					MutedTopics:        []string{"billing reminders"},
					AutoNightlyEnabled: true,
					LocalMorningHour:   8,
					Timezone:           "Asia/Shanghai",
					UpdatedAt:          &now,
				}, nil
			},
			updateCurationFn: func(_ context.Context, _, _ string, input personalpulse.UpdateCurationInput) (personalpulse.Curation, error) {
				gotUpdate = input
				return personalpulse.Curation{
					FocusPrompt:        *input.FocusPrompt,
					MutedTopics:        *input.MutedTopics,
					AutoNightlyEnabled: *input.AutoNightlyEnabled,
					LocalMorningHour:   *input.LocalMorningHour,
					Timezone:           *input.Timezone,
					UpdatedAt:          &now,
				}, nil
			},
			getDreamCurationFn: func(_ context.Context, _, _ string) (personalpulse.DreamCurationStatus, error) {
				return personalpulse.DreamCurationStatus{
					ActiveProactiveRules: 3,
					ShadowProactiveRules: 1,
					CluesCount:           4,
					DreamingRules: []personalpulse.DreamingRuleView{
						{ID: "rule_1", Text: "Urgent alerts -> Tell now", Status: "active", Source: "user"},
					},
					AutoNightlyEnabled: true,
					LocalMorningHour:   7,
					Timezone:           "UTC",
					LastSynthesizedAt:  &now,
					Generating:         false,
				}, nil
			},
		},
	}

	// 1. GET /personal-pulse/curation
	c, rec := newPersonalPulseTestContext(http.MethodGet, "/v0/tenants/ten_1/personal-pulse/curation", "", "ten_1", "", "", "ten_1", "actor_1")
	app.getPersonalPulseCuration(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("get curation status=%d body=%s", rec.Code, rec.Body.String())
	}
	var cur httpapi.PersonalPulseCuration
	if err := json.Unmarshal(rec.Body.Bytes(), &cur); err != nil {
		t.Fatalf("unmarshal curation: %v", err)
	}
	if cur.FocusPrompt != "Focus on Q1 launch blockers" || cur.LocalMorningHour != 8 || cur.Timezone != "Asia/Shanghai" {
		t.Fatalf("unexpected curation: %+v", cur)
	}

	// 2. PUT /personal-pulse/curation
	c, rec = newPersonalPulseTestContext(http.MethodPut, "/v0/tenants/ten_1/personal-pulse/curation",
		`{"focus_prompt":"Prioritize release notes","muted_topics":["old tickets"],"auto_nightly_enabled":true,"local_morning_hour":7,"timezone":"UTC"}`,
		"ten_1", "", "", "ten_1", "actor_1")
	app.updatePersonalPulseCuration(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("put curation status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotUpdate.FocusPrompt == nil || *gotUpdate.FocusPrompt != "Prioritize release notes" || gotUpdate.LocalMorningHour == nil || *gotUpdate.LocalMorningHour != 7 {
		t.Fatalf("unexpected update input: %+v", gotUpdate)
	}

	// 3. GET /personal-pulse/dream-curation-status (lightweight Wiki home endpoint)
	c, rec = newPersonalPulseTestContext(http.MethodGet, "/v0/tenants/ten_1/personal-pulse/dream-curation-status", "", "ten_1", "", "", "ten_1", "actor_1")
	app.getPersonalPulseDreamCurationStatus(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("dream-curation-status=%d body=%s", rec.Code, rec.Body.String())
	}
	var status httpapi.PersonalPulseDreamCurationStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatalf("unmarshal dream curation status: %v", err)
	}
	if status.ActiveProactiveRules != 3 || status.ShadowProactiveRules != 1 || status.CluesCount != 4 || len(status.DreamingRules) != 1 {
		t.Fatalf("unexpected dream curation status: %+v", status)
	}
}

func TestQueryAgentPersonalGoalsBackwardsCompat(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	app := &App{
		agentAuth: stubCliFacadeAuthorizer{
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:                 "ten_1",
					AgentID:                  "agent_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					SponsorActorID:           "actor_owner_1",
					UserArtifactOwnerActorID: "actor_owner_1",
				},
			},
		},
		personalPulse: &stubPersonalPulseService{
			listGoalsFn: func(_ context.Context, tenantID, ownerActorID string, input personalpulse.ListGoalsInput) (personalpulse.GoalListResult, error) {
				if tenantID != "ten_1" || ownerActorID != "actor_owner_1" || input.StatusFilter != "active" {
					t.Fatalf("unexpected agent goals query args: tenant=%s owner=%s status=%s", tenantID, ownerActorID, input.StatusFilter)
				}
				return personalpulse.GoalListResult{
					Items: []personalpulse.Goal{{
						ID:               "goal_locked_1",
						TenantID:         "ten_1",
						OwnerActorID:     "actor_owner_1",
						Title:            "Ship Personal Pulse v2",
						Outcome:          "Zero contract drift",
						Status:           "active",
						Health:           "on_track",
						Cadence:          "weekly",
						ContractLocked:   true,
						ContractRevision: 2,
						ProgressPercent:  50,
						Checkpoints: []personalpulse.GoalCheckpoint{
							{ID: "cp_1", Title: "Migration applied", Kind: "manual", Verified: true},
							{ID: "cp_2", Title: "Integration tests green", Kind: "work_item", Verified: false, ReadyToVerify: true, WorkItemID: "wi_1"},
						},
						Boundaries:        personalpulse.GoalBoundaries{WritePolicy: "no_web_edits"},
						LinkedWorkItemIDs: []string{"wi_1"},
						NextStepNudge:     "Run the PostgreSQL 17 integration suite next.",
						CreatedAt:         now,
						UpdatedAt:         now,
					}},
				}, nil
			},
		},
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/personal-pulse/goals/query", strings.NewReader(`{"status":"active"}`))
	req.Header.Set("Authorization", "Bearer agtok_test")
	req.Header.Set("Content-Type", "application/json")
	c.Request = req

	app.queryAgentPersonalGoals(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("agent-personal-pulse status=%d want 200 body=%s", rec.Code, rec.Body.String())
	}
	var resp teamhubagentapi.AgentPersonalGoalsQueryResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal agent goals response: %v", err)
	}
	if len(resp.Goals) != 1 || !resp.Goals[0].ContractLocked || resp.Goals[0].ContractRevision != 2 || len(resp.Goals[0].Checkpoints) != 2 {
		t.Fatalf("agent-personal-pulse response contract regressed: %+v", resp.Goals)
	}
	if resp.Goals[0].Boundaries.WritePolicy == nil || *resp.Goals[0].Boundaries.WritePolicy != "no_web_edits" {
		t.Fatalf("expected boundaries preserved in agent-personal-pulse: %+v", resp.Goals[0].Boundaries)
	}
}

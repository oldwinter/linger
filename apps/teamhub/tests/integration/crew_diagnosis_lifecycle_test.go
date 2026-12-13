package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type scriptedCrewDiagnoser struct {
	mu      sync.Mutex
	calls   int
	inputs  []crew.DiagnosisInput
	handler func(call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error)
}

func (d *scriptedCrewDiagnoser) Diagnose(_ context.Context, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
	d.mu.Lock()
	d.calls++
	call := d.calls
	d.inputs = append(d.inputs, input)
	fn := d.handler
	d.mu.Unlock()
	if fn == nil {
		return crew.DiagnosisDraft{}, crew.ErrModelUnconfigured
	}
	return fn(call, input)
}

func (d *scriptedCrewDiagnoser) callCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls
}

func (d *scriptedCrewDiagnoser) lastInput() crew.DiagnosisInput {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.inputs[len(d.inputs)-1]
}

func createTestHelper(t *testing.T, env *testEnv, alice *http.Client, name, description, instructions, key string) tenantAgentUpdateView {
	t.Helper()
	seedReadyFixtureComputers(t, env.pool)
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         name,
		"description":  description,
		"instructions": instructions,
		"runtime":      fixtureRuntime("gpt-5"),
	}, key)
	if status != http.StatusCreated {
		t.Fatalf("create helper %s status=%d body=%s", name, status, body)
	}
	var view tenantAgentUpdateView
	decode(t, body, &view)
	return view
}

func seedWorkItemWithReassignment(
	t *testing.T,
	pool *pgxpool.Pool,
	id, title, assigneeActorID string,
	reassignedToActorID string,
) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_items (id, tenant_id, number, kind, title, description, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at)
		VALUES ($1, $2, (SELECT GREATEST(COALESCE(MAX(number), 0), 1000) + 1 FROM work_items WHERE tenant_id = $2), 'task', $3, 'structured work', 'open', 'actor_acme_alice', 'actor_acme_alice', NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 day')
	`, id, acmeTenant, title); err != nil {
		t.Fatalf("seed work_item %s: %v", id, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at)
		VALUES ($1, $2, $3, 'actor_acme_alice', NOW() - INTERVAL '2 days')
	`, id, acmeTenant, assigneeActorID); err != nil {
		t.Fatalf("seed assignment %s: %v", id, err)
	}
	if reassignedToActorID != "" {
		if _, err := pool.Exec(ctx, `
			INSERT INTO work_item_activities (id, work_item_id, tenant_id, kind, actor_id, target_actor_id, occurred_at)
			VALUES ($1, $2, $3, 'assignment_removed', 'actor_acme_alice', $4, NOW() - INTERVAL '1 day' - INTERVAL '1 minute')
		`, "wia_rm_"+id, id, acmeTenant, assigneeActorID); err != nil {
			t.Fatalf("seed remove activity %s: %v", id, err)
		}
		if _, err := pool.Exec(ctx, `
			DELETE FROM work_item_assignments
			WHERE work_item_id = $1 AND tenant_id = $2 AND actor_id = $3
		`, id, acmeTenant, assigneeActorID); err != nil {
			t.Fatalf("remove initial assignment %s: %v", id, err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO work_item_activities (id, work_item_id, tenant_id, kind, actor_id, target_actor_id, occurred_at)
			VALUES ($1, $2, $3, 'assignment_added', 'actor_acme_alice', $4, NOW() - INTERVAL '1 day')
		`, "wia_"+id, id, acmeTenant, reassignedToActorID); err != nil {
			t.Fatalf("seed activity %s: %v", id, err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at)
			VALUES ($1, $2, $3, 'actor_acme_alice', NOW() - INTERVAL '1 day')
			ON CONFLICT DO NOTHING
		`, id, acmeTenant, reassignedToActorID); err != nil {
			t.Fatalf("seed second assignment %s: %v", id, err)
		}
	}
}

func lookupAnotherMeMgmtAndRoom(t *testing.T, pool *pgxpool.Pool) (string, string) {
	t.Helper()
	var mgmtID, roomID string
	if err := pool.QueryRow(t.Context(), `
		SELECT ar.agent_management_id, r.id
		FROM agent_registrations ar
		JOIN rooms r
		  ON r.direct_agent_actor_id = ar.actor_id
		 AND r.direct_human_actor_id = ar.represented_human_actor_id
		WHERE ar.tenant_id = $1
		  AND ar.represented_human_actor_id = 'actor_acme_alice'
		  AND ar.agent_type = 'anotherme'
		  AND ar.status = 'active'
	`, acmeTenant).Scan(&mgmtID, &roomID); err != nil {
		t.Fatalf("lookup anotherme management & room: %v", err)
	}
	return mgmtID, roomID
}

func ptrStr(s string) *string { return &s }

func TestCrewDiagnosis_EvidenceTemplatesColdStartPrivacyAndAvailability(t *testing.T) {
	allowParallelIntegrationTest(t)

	// 1. Unconfigured diagnoser must honestly report unconfigured and never fall back to fake proposals.
	t.Run("unconfigured and offline report honest status without silent fallback", func(t *testing.T) {
		env, _ := newConnectedAnotherMeEnv(t, nil)
		alice := env.login("alice", alicePassword)

		status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/crew/overview", nil, "")
		if status != http.StatusOK {
			t.Fatalf("overview status=%d body=%s", status, body)
		}
		var overview httpapi.CrewOverview
		decode(t, body, &overview)
		if overview.Availability.Status != httpapi.CrewAvailabilityUnconfigured {
			t.Fatalf("expected unconfigured availability, got %+v", overview.Availability)
		}
		if len(overview.Templates) != 4 {
			t.Fatalf("expected 4 builtin templates, got %d", len(overview.Templates))
		}
		if overview.Templates[3].Id != httpapi.CrewTemplateLifeWheel || overview.Templates[3].DefaultFocusAreas == nil || len(*overview.Templates[3].DefaultFocusAreas) != 8 {
			t.Fatalf("expected 4th builtin template life_wheel with 8 default_focus_areas, got %+v", overview.Templates[3])
		}

		status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{}, "")
		if status != http.StatusServiceUnavailable || !strings.Contains(string(body), "CREW_MODEL_UNCONFIGURED") {
			t.Fatalf("expected 503 CREW_MODEL_UNCONFIGURED, got status=%d body=%s", status, body)
		}

		// Offline diagnoser returns 503 CREW_COMPUTER_OFFLINE.
		offlineDiag := &scriptedCrewDiagnoser{
			handler: func(_ int, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				return crew.DiagnosisDraft{}, crew.ErrComputerOffline
			},
		}
		envOffline, _ := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
			d.CrewDiagnoser = offlineDiag
		}))
		aliceOffline := envOffline.login("alice", alicePassword)
		status, _, body = envOffline.request(aliceOffline, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{}, "")
		if status != http.StatusServiceUnavailable || !strings.Contains(string(body), "CREW_COMPUTER_OFFLINE") {
			t.Fatalf("expected 503 CREW_COMPUTER_OFFLINE, got status=%d body=%s", status, body)
		}
	})

	// 2. Cold start, same-template different evidence, 3-template switch on same evidence, no-change, and chat-prose privacy.
	t.Run("cold start, evidence sensitivity, template switching, no change, and zero chat prose scan", func(t *testing.T) {
		var writerID, checkerID, researcherID, summarizerID string
		diag := &scriptedCrewDiagnoser{
			handler: func(_ int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				// Cold start: no usage records and no focus prompt -> ask one clarifying question.
				if len(input.Evidence.Items) == 0 && input.FocusPrompt == "" {
					return crew.DiagnosisDraft{
						Verdict:               httpapi.CrewVerdictNeedsInput,
						RecommendedTemplate:   httpapi.CrewEffectiveTemplateByPurpose,
						MatterKey:             "cold_start_intro",
						Headline:              "Let us start from your main daily scenario",
						Summary:               "There are not enough recent records yet to guess how you want helpers divided.",
						ClarifyingQuestion:    "Which recurring task do you want your helpers to handle together first?",
						SuggestedFocusPrompts: []string{"Weekly release notes", "Daily study & notes"},
						ModelUsed:             "controlled-test-model",
					}, nil
				}
				if input.FocusPrompt == "everything works smoothly" {
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictNoChangeNeeded,
						RecommendedTemplate: httpapi.CrewEffectiveTemplateByPurpose,
						MatterKey:           "smooth_crew",
						Headline:            "Your helpers already work smoothly together",
						Summary:             "No handoff friction shows up in recent structured records, so keeping your current setup is best.",
						WarmNote:            "You already have a steady rhythm.",
						ModelUsed:           "controlled-test-model",
					}, nil
				}

				evIDs := make([]string, 0, len(input.Evidence.Items))
				hasResearch := false
				for _, item := range input.Evidence.Items {
					evIDs = append(evIDs, item.EvidenceId)
					for _, hid := range item.HelperActorIds {
						if hid == researcherID {
							hasResearch = true
						}
					}
				}
				if len(evIDs) == 0 {
					// Cold-start starter preview driven by focus_prompt.
					slot := httpapi.CrewGroupSlotOneTimeGoal
					tpl := httpapi.CrewEffectiveTemplateByPurpose
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           "starter_focus",
						Headline:            "Starter group for " + input.FocusPrompt,
						Summary:             "Light starter group based on your stated goal.",
						Facts: []httpapi.CrewFact{{
							Statement:   "User stated goal: " + input.FocusPrompt,
							Basis:       httpapi.CrewFactUserStatedGoal,
							EvidenceIds: []string{},
						}},
						Operations: []httpapi.CrewProposedOperation{{
							OperationId:   "op_starter_group",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tpl,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Starter Group",
							BeforeSummary: "No group yet",
							AfterSummary:  "Group Writer for starter workflow",
							ImpactScope:   "Grouping only",
							EvidenceIds:   []string{},
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:       ptrStr("starter_group"),
								GroupName:      ptrStr("Starter Group"),
								PurposeSlot:    &slot,
								TemplateKind:   &tpl,
								MemberActorIds: &[]string{writerID},
							},
						}},
						ModelUsed: "controlled-test-model",
					}, nil
				}

				effTpl := httpapi.CrewEffectiveTemplateExpertPanel
				switch input.TemplateLens {
				case httpapi.CrewTemplateLensByPurpose:
					effTpl = httpapi.CrewEffectiveTemplateByPurpose
				case httpapi.CrewTemplateLensLifeAssistant:
					effTpl = httpapi.CrewEffectiveTemplateLifeAssistant
				case httpapi.CrewTemplateLensLifeWheel:
					effTpl = httpapi.CrewEffectiveTemplateLifeWheel
				}
				entryID := writerID
				scKey := "release_review"
				scName := "Release Review"
				if hasResearch {
					entryID = researcherID
					scKey = "research_brief"
					scName = "Research Brief"
				}
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: effTpl,
					MatterKey:           scKey + "_" + string(effTpl),
					Headline:            fmt.Sprintf("Organize %s (%s)", scName, effTpl),
					Summary:             fmt.Sprintf("Grounded in %d structured evidence item(s).", len(evIDs)),
					Facts: []httpapi.CrewFact{{
						Statement:   fmt.Sprintf("Observed %d structured usage records.", len(evIDs)),
						Basis:       httpapi.CrewFactObserved,
						EvidenceIds: evIDs[:1],
					}},
					Bottlenecks: []httpapi.CrewBottleneck{{
						Kind:           "reassignment",
						Summary:        "Repeated manual reassignments in " + scName,
						HelperActorIds: []string{entryID},
						EvidenceIds:    evIDs[:1],
					}},
					Operations: []httpapi.CrewProposedOperation{{
						OperationId:   "op_sc_" + scKey,
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  effTpl,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   scName,
						BeforeSummary: "No dedicated scenario division",
						AfterSummary:  "Route " + scName + " via entry helper",
						ImpactScope:   "Applies to new tasks only",
						EvidenceIds:   evIDs[:1],
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr(scKey),
							ScenarioName:      ptrStr(scName),
							TemplateKind:      &effTpl,
							EntryAgentActorId: ptrStr(entryID),
						},
					}},
					ModelUsed: "controlled-test-model",
				}, nil
			},
		}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
			d.CrewDiagnoser = diag
		}))
		alice := env.login("alice", alicePassword)

		writer := createTestHelper(t, env, alice, "Writer", "Drafts release notes", "You draft clear release notes.", "crew-h-writer")
		checker := createTestHelper(t, env, alice, "Checker", "Reviews drafts", "You review drafts for gaps.", "crew-h-checker")
		researcher := createTestHelper(t, env, alice, "Researcher", "Collects sources", "You research facts.", "crew-h-researcher")
		summarizer := createTestHelper(t, env, alice, "Summarizer", "Writes brief digests", "You summarize findings.", "crew-h-summarizer")
		writerID, checkerID, researcherID, summarizerID = writer.Actor.ID, checker.Actor.ID, researcher.Actor.ID, summarizer.Actor.ID
		_ = checkerID
		_ = summarizerID

		// Seed secret chat prose in a Direct Room to prove crew evidence NEVER scans message bodies.
		_, amRoomID := lookupAnotherMeMgmtAndRoom(t, pool)
		const secretChatProse = "TOP_SECRET_CHAT_PROSE_DO_NOT_SCAN_9911"
		msgStatus, _, msgBody := env.request(alice, http.MethodPost, "/v0/rooms/"+amRoomID+"/messages", map[string]any{
			"raw_message": secretChatProse,
			"segments":    []map[string]any{{"type": "text", "content": secretChatProse}},
		}, "secret-chat-msg")
		if msgStatus != http.StatusCreated {
			t.Fatalf("post secret message status=%d body=%s", msgStatus, msgBody)
		}

		// A. Cold start (0 work items / handoffs) -> needs_input with single clarifying question.
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{}, "")
		if status != http.StatusOK {
			t.Fatalf("cold start diagnose status=%d body=%s", status, body)
		}
		var coldResp httpapi.CrewDiagnoseResponse
		decode(t, body, &coldResp)
		if coldResp.Suggestion.Verdict != httpapi.CrewVerdictNeedsInput || coldResp.Suggestion.ClarifyingQuestion == nil {
			t.Fatalf("expected needs_input with clarifying_question, got %+v", coldResp.Suggestion)
		}

		// Cold start with user focus_prompt -> starter preview.
		status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
			"focus_prompt": "Weekly release notes",
		}, "")
		if status != http.StatusOK {
			t.Fatalf("cold focus diagnose status=%d body=%s", status, body)
		}
		var starterResp httpapi.CrewDiagnoseResponse
		decode(t, body, &starterResp)
		if starterResp.Suggestion.Verdict != httpapi.CrewVerdictPropose || len(starterResp.Suggestion.Operations) != 1 {
			t.Fatalf("expected starter proposal, got %+v", starterResp.Suggestion)
		}

		// B. Seed History A (Writer -> Checker reassignments) and diagnose under expert_panel.
		seedWorkItemWithReassignment(t, pool, "wi_rel_1", "Release notes v1", writerID, checkerID)
		seedWorkItemWithReassignment(t, pool, "wi_rel_2", "Release notes v2", writerID, checkerID)

		status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
			"template_lens": "expert_panel",
		}, "")
		if status != http.StatusOK {
			t.Fatalf("history A diagnose status=%d body=%s", status, body)
		}
		var histAResp httpapi.CrewDiagnoseResponse
		decode(t, body, &histAResp)
		if strings.Contains(string(body), secretChatProse) {
			t.Fatal("chat prose leaked into crew diagnosis response")
		}
		rawInputJSON, _ := json.Marshal(diag.lastInput())
		if strings.Contains(string(rawInputJSON), secretChatProse) {
			t.Fatal("chat prose leaked into DiagnosisInput")
		}
		if len(histAResp.Suggestion.EvidenceItems) == 0 || histAResp.Suggestion.Operations[0].TargetLabel != "Release Review" {
			t.Fatalf("expected Release Review grounded in evidence, got %+v", histAResp.Suggestion)
		}

		// C. Switch across all 4 templates on the SAME real usage evidence -> same factual evidence IDs, different template lenses.
		baseEvID := histAResp.Suggestion.EvidenceItems[0].EvidenceId
		for _, lens := range []string{"by_purpose", "expert_panel", "life_assistant", "life_wheel"} {
			status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
				"template_lens": lens,
			}, "")
			if status != http.StatusOK {
				t.Fatalf("lens %s status=%d body=%s", lens, status, body)
			}
			var lensResp httpapi.CrewDiagnoseResponse
			decode(t, body, &lensResp)
			if string(lensResp.Suggestion.RecommendedTemplate) != lens {
				t.Fatalf("lens %s recommended_template=%s", lens, lensResp.Suggestion.RecommendedTemplate)
			}
			if len(lensResp.Suggestion.EvidenceItems) == 0 || lensResp.Suggestion.EvidenceItems[0].EvidenceId != baseEvID {
				t.Fatalf("lens %s altered underlying factual evidence IDs", lens)
			}
		}

		// D. Smooth crew -> no_change_needed with 0 operations.
		status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
			"focus_prompt": "everything works smoothly",
		}, "")
		if status != http.StatusOK {
			t.Fatalf("no_change diagnose status=%d body=%s", status, body)
		}
		var noChangeResp httpapi.CrewDiagnoseResponse
		decode(t, body, &noChangeResp)
		if noChangeResp.Suggestion.Verdict != httpapi.CrewVerdictNoChangeNeeded || len(noChangeResp.Suggestion.Operations) != 0 {
			t.Fatalf("expected no_change_needed with 0 ops, got %+v", noChangeResp.Suggestion)
		}

		// E. Different real usage history (History B: Researcher -> Summarizer) under the SAME template (expert_panel)
		// produces genuinely different cited evidence and proposal!
		seedWorkItemWithReassignment(t, pool, "wi_res_1", "Market research Q1", researcherID, summarizerID)
		seedWorkItemWithReassignment(t, pool, "wi_res_2", "Market research Q2", researcherID, summarizerID)
		status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
			"template_lens": "expert_panel",
		}, "")
		if status != http.StatusOK {
			t.Fatalf("history B diagnose status=%d body=%s", status, body)
		}
		var histBResp httpapi.CrewDiagnoseResponse
		decode(t, body, &histBResp)
		if histBResp.Suggestion.Operations[0].TargetLabel != "Research Brief" || histBResp.Suggestion.MatterKey == histAResp.Suggestion.MatterKey {
			t.Fatalf("same template with different evidence must yield distinct proposal: A=%q B=%q", histAResp.Suggestion.MatterKey, histBResp.Suggestion.MatterKey)
		}
	})
}

func TestCrewDiagnosis_PartialSelectDryRunApplyMultiGroupUndoAndConflicts(t *testing.T) {
	allowParallelIntegrationTest(t)

	clockMu := sync.Mutex{}
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	var writerID, checkerID string
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, input crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evIDs := []string{}
			if len(input.Evidence.Items) > 0 {
				evIDs = []string{input.Evidence.Items[0].EvidenceId}
			}
			slotWork := httpapi.CrewGroupSlotOneTimeGoal
			slotOngoing := httpapi.CrewGroupSlotOngoingHelp
			tplPanel := httpapi.CrewEffectiveTemplateExpertPanel
			tplLife := httpapi.CrewEffectiveTemplateLifeAssistant
			roleCoord := httpapi.CrewRoleCoordinator
			roleRev := httpapi.CrewRoleReviewer
			modeDirect := httpapi.CrewHandoffDirectReport
			modeAsk := httpapi.CrewHandoffAskUserFirst

			if call == 2 {
				// Second proposal reuses Writer in a second group AND updates group_one (creating a conflict with rev 1 if rev 1 is undone first).
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: httpapi.CrewEffectiveTemplateMixed,
					MatterKey:           "second_multi_group",
					Headline:            "Reuse Writer in Life Reminders and refine Release Crew",
					Summary:             "Add Writer to a second group without duplicating identity.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId:   "op_group_life",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tplLife,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Daily Life",
							BeforeSummary: "No life group",
							AfterSummary:  "Add Writer to Daily Life",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs,
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:       ptrStr("daily_life"),
								GroupName:      ptrStr("Daily Life"),
								PurposeSlot:    &slotOngoing,
								TemplateKind:   &tplLife,
								MemberActorIds: &[]string{writerID},
							},
						},
						{
							OperationId:   "op_group_one_rename",
							Kind:          httpapi.CrewOpUpsertGroup,
							TemplateLens:  tplPanel,
							TargetKind:    httpapi.CrewOpTargetGroup,
							TargetLabel:   "Release Crew v2",
							BeforeSummary: "Release Crew",
							AfterSummary:  "Rename Release Crew to Release Crew v2",
							ImpactScope:   "Grouping only",
							EvidenceIds:   evIDs,
							Selectable:    true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey:       ptrStr("release_crew"),
								GroupName:      ptrStr("Release Crew v2"),
								PurposeSlot:    &slotWork,
								TemplateKind:   &tplPanel,
								MemberActorIds: &[]string{writerID, checkerID},
							},
						},
					},
					ModelUsed: "controlled-test-model",
				}, nil
			}

			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tplPanel,
				MatterKey:           "release_panel_setup",
				Headline:            "Organize Release Review panel",
				Summary:             "Group Writer and Checker and clarify scenario handoff.",
				Operations: []httpapi.CrewProposedOperation{
					{
						OperationId:   "op_group_one",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tplPanel,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   "Release Crew",
						BeforeSummary: "No group",
						AfterSummary:  "Create Release Crew with Writer",
						ImpactScope:   "Grouping only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey:       ptrStr("release_crew"),
							GroupName:      ptrStr("Release Crew"),
							PurposeSlot:    &slotWork,
							TemplateKind:   &tplPanel,
							MemberActorIds: &[]string{writerID},
						},
					},
					{
						OperationId:   "op_group_unselected",
						Kind:          httpapi.CrewOpUpsertGroup,
						TemplateLens:  tplLife,
						TargetKind:    httpapi.CrewOpTargetGroup,
						TargetLabel:   "Optional Unselected Group",
						BeforeSummary: "No group",
						AfterSummary:  "Create optional group",
						ImpactScope:   "Grouping only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey:       ptrStr("unselected_group"),
							GroupName:      ptrStr("Optional Unselected Group"),
							PurposeSlot:    &slotOngoing,
							TemplateKind:   &tplLife,
							MemberActorIds: &[]string{checkerID},
						},
					},
					{
						OperationId:   "op_scenario",
						Kind:          httpapi.CrewOpUpsertScenario,
						TemplateLens:  tplPanel,
						TargetKind:    httpapi.CrewOpTargetScenario,
						TargetLabel:   "Release Review",
						BeforeSummary: "No scenario",
						AfterSummary:  "Create Release Review scenario",
						ImpactScope:   "New tasks only",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:       ptrStr("release_review"),
							ScenarioName:      ptrStr("Release Review"),
							TemplateKind:      &tplPanel,
							EntryAgentActorId: ptrStr(writerID),
						},
					},
					{
						OperationId:   "op_role_writer",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tplPanel,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(writerID),
						TargetLabel:   "Writer",
						BeforeSummary: "No role",
						AfterSummary:  "Writer drafts release notes",
						ImpactScope:   "Applies to new Release Review tasks",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:      ptrStr("release_review"),
							RoleKind:         &roleCoord,
							Responsibility:   ptrStr("Draft weekly release summary"),
							HandoffToActorId: ptrStr(checkerID),
							HandoffMode:      &modeDirect,
						},
					},
					{
						OperationId:   "op_role_checker",
						Kind:          httpapi.CrewOpSetScenarioRole,
						TemplateLens:  tplPanel,
						TargetKind:    httpapi.CrewOpTargetHelper,
						TargetActorId: ptrStr(checkerID),
						TargetLabel:   "Checker",
						BeforeSummary: "No role",
						AfterSummary:  "Checker verifies risks",
						ImpactScope:   "Applies to new Release Review tasks",
						EvidenceIds:   evIDs,
						Selectable:    true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey:    ptrStr("release_review"),
							RoleKind:       &roleRev,
							Responsibility: ptrStr("Verify risks and missing items"),
							HandoffMode:    &modeAsk,
						},
					},
				},
				ModelUsed: "controlled-test-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = diag
		d.CrewClock = getNow
	}))
	alice := env.login("alice", alicePassword)

	const originalWriterPrompt = "You draft clear release notes without changing global identity."
	writer := createTestHelper(t, env, alice, "Writer", "Drafts release notes", originalWriterPrompt, "crew-p-writer")
	checker := createTestHelper(t, env, alice, "Checker", "Reviews drafts", "You review drafts for risks.", "crew-p-checker")
	writerID, checkerID = writer.Actor.ID, checker.Actor.ID
	seedWorkItemWithReassignment(t, pool, "wi_p_1", "Release v1", writerID, checkerID)

	// 1. Diagnose -> verify direct_report operation explicitly names recipient Checker and scope.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "expert_panel",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose status=%d body=%s", status, body)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, body, &diagResp)
	sug := diagResp.Suggestion
	foundDirectOp := false
	for _, op := range sug.Operations {
		if op.OperationId == "op_role_writer" {
			foundDirectOp = true
			if !strings.Contains(op.AfterSummary, "Checker") || !strings.Contains(strings.ToLower(op.ImpactScope), "checker") {
				t.Fatalf("direct_report op must disclose recipient & scope: after=%q scope=%q", op.AfterSummary, op.ImpactScope)
			}
		}
	}
	if !foundDirectOp {
		t.Fatal("missing op_role_writer")
	}

	// 2. Partial selection + override: select op_group_one, op_scenario, op_role_writer (OMIT op_group_unselected and op_role_checker),
	//    and override entry_agent_actor_id from Writer to Checker.
	selectedOps := []string{"op_group_one", "op_scenario", "op_role_writer"}
	overrides := []map[string]any{
		{"operation_id": "op_scenario", "entry_agent_actor_id": checkerID},
	}

	workItemsBefore := countRows(t, env, `SELECT count(*) FROM work_items WHERE tenant_id=$1`, acmeTenant)
	messagesBefore := countRows(t, env, `SELECT count(*) FROM messages WHERE tenant_id=$1`, acmeTenant)

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"sample_request":         "Prepare weekly release review",
		"suggestion_id":          sug.Id,
		"selected_operation_ids": selectedOps,
		"operation_overrides":    overrides,
		"scenario_key":           "release_review",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("dry-run status=%d body=%s", status, body)
	}
	var dryResp httpapi.CrewDryRunResponse
	decode(t, body, &dryResp)
	if dryResp.Dispatched {
		t.Fatal("dry-run must always return dispatched=false")
	}
	if countRows(t, env, `SELECT count(*) FROM work_items WHERE tenant_id=$1`, acmeTenant) != workItemsBefore ||
		countRows(t, env, `SELECT count(*) FROM messages WHERE tenant_id=$1`, acmeTenant) != messagesBefore {
		t.Fatal("dry-run must not create any work items or messages")
	}
	if dryResp.AfterRoute.Mode != httpapi.CrewRouteModeCrewScenario || len(dryResp.AfterRoute.Steps) == 0 {
		t.Fatalf("unexpected dry-run after_route: %+v", dryResp.AfterRoute)
	}
	// Verify dry-run does not mention unselected role Checker's separate reviewer step while naming direct_report recipient Checker.
	if dryResp.AfterRoute.Steps[0].ActorId == nil || *dryResp.AfterRoute.Steps[0].ActorId != checkerID {
		t.Fatalf("dry-run must reflect overridden entry actor Checker (%s), got steps=%+v", checkerID, dryResp.AfterRoute.Steps)
	}

	// 3. Apply with wrong expected_crew_version -> 409 CREW_VERSION_CONFLICT.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+sug.Id+"/apply", map[string]any{
		"expected_crew_version":  99,
		"selected_operation_ids": selectedOps,
		"operation_overrides":    overrides,
	}, "apply-wrong-ver")
	if status != http.StatusConflict || !strings.Contains(string(body), "CREW_VERSION_CONFLICT") {
		t.Fatalf("expected 409 CREW_VERSION_CONFLICT, got status=%d body=%s", status, body)
	}

	// 4. Apply exact same subset & override -> must match dry-run identically and never smuggle unselected ops.
	applyPayload := map[string]any{
		"expected_crew_version":  sug.BaseCrewVersion,
		"selected_operation_ids": selectedOps,
		"operation_overrides":    overrides,
	}
	status, headers, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+sug.Id+"/apply", applyPayload, "apply-rev-1")
	if status != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", status, body)
	}
	if headers.Get("Idempotent-Replay") != "" {
		t.Fatalf("first apply must not set Idempotent-Replay, got %q", headers.Get("Idempotent-Replay"))
	}
	var apply1 httpapi.CrewApplyResponse
	decode(t, body, &apply1)
	if len(apply1.Groups) != 1 || apply1.Groups[0].GroupKey != "release_crew" {
		t.Fatalf("expected only release_crew (unselected_group omitted), got %+v", apply1.Groups)
	}
	if len(apply1.Scenarios) != 1 || apply1.Scenarios[0].EntryAgentActorId != checkerID || len(apply1.Scenarios[0].Roles) != 1 {
		t.Fatalf("apply must match dry-run override and partial selection, got %+v", apply1.Scenarios)
	}

	// Verify helper's global instructions remained completely unchanged.
	var livePrompt string
	if err := pool.QueryRow(t.Context(), `SELECT instructions FROM agent_registrations WHERE actor_id=$1`, writerID).Scan(&livePrompt); err != nil {
		t.Fatal(err)
	}
	if livePrompt != originalWriterPrompt {
		t.Fatalf("helper global instructions mutated: got %q want %q", livePrompt, originalWriterPrompt)
	}

	// 5. Idempotent replay -> 200 + Idempotent-Replay: true; mismatched payload -> 409 IDEMPOTENCY_KEY_REUSED.
	status, replayHeaders, replayBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+sug.Id+"/apply", applyPayload, "apply-rev-1")
	if status != http.StatusOK || replayHeaders.Get("Idempotent-Replay") != "true" {
		t.Fatalf("idempotent replay failed: status=%d header=%q body=%s", status, replayHeaders.Get("Idempotent-Replay"), replayBody)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+sug.Id+"/apply", map[string]any{
		"expected_crew_version":  sug.BaseCrewVersion,
		"selected_operation_ids": []string{"op_group_one"},
	}, "apply-rev-1")
	if status != http.StatusConflict || !strings.Contains(string(body), "IDEMPOTENCY_KEY_REUSED") {
		t.Fatalf("expected 409 IDEMPOTENCY_KEY_REUSED, got status=%d body=%s", status, body)
	}

	// 6. Second suggestion adds Writer to a SECOND group (multi-group reuse) AND modifies release_crew.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose 2 status=%d body=%s", status, body)
	}
	var diag2 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag2)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag2.CrewStateVersion,
		"selected_operation_ids": []string{"op_group_life", "op_group_one_rename"},
	}, "apply-rev-2")
	if status != http.StatusOK {
		t.Fatalf("apply rev 2 status=%d body=%s", status, body)
	}
	var apply2 httpapi.CrewApplyResponse
	decode(t, body, &apply2)
	if len(apply2.Groups) != 2 {
		t.Fatalf("expected 2 groups with Writer reused in both, got %+v", apply2.Groups)
	}
	writerMembershipCount := countRows(t, env, `SELECT count(*) FROM crew_group_members WHERE tenant_id=$1 AND agent_actor_id=$2`, acmeTenant, writerID)
	if writerMembershipCount != 2 {
		t.Fatalf("expected Writer in 2 groups, got %d", writerMembershipCount)
	}
	helperRows := countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE tenant_id=$1 AND actor_id=$2`, acmeTenant, writerID)
	if helperRows != 1 {
		t.Fatalf("multi-group reuse must keep single agent_registrations identity, got %d", helperRows)
	}

	// 7. Conflict-safe Undo: undoing Rev 1 while Rev 2 modified release_crew MUST fail closed (409 CREW_UNDO_CONFLICT).
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+apply1.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": apply2.CrewStateVersion,
	}, "undo-rev-1-conflict")
	if status != http.StatusConflict || !strings.Contains(string(body), "CREW_UNDO_CONFLICT") {
		t.Fatalf("expected 409 CREW_UNDO_CONFLICT when undoing superseded revision, got status=%d body=%s", status, body)
	}

	// Undoing Rev 2 succeeds (and idempotent replay returns Idempotent-Replay: true).
	undo2Payload := map[string]any{"expected_crew_version": apply2.CrewStateVersion}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+apply2.Revision.Id+"/undo", undo2Payload, "undo-rev-2")
	if status != http.StatusOK {
		t.Fatalf("undo rev 2 status=%d body=%s", status, body)
	}
	var undo2 httpapi.CrewUndoResponse
	decode(t, body, &undo2)
	if len(undo2.Groups) != 1 || undo2.Groups[0].Name != "Release Crew" {
		t.Fatalf("undo rev 2 must restore Release Crew name and remove Daily Life, got %+v", undo2.Groups)
	}
	status, undoReplayHdr, _ := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+apply2.Revision.Id+"/undo", undo2Payload, "undo-rev-2")
	if status != http.StatusOK || undoReplayHdr.Get("Idempotent-Replay") != "true" {
		t.Fatalf("undo idempotent replay failed: status=%d header=%q", status, undoReplayHdr.Get("Idempotent-Replay"))
	}

	// Now Rev 1 cleanly undoes back to 0 groups & 0 scenarios!
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+apply1.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": undo2.CrewStateVersion,
	}, "undo-rev-1-ok")
	if status != http.StatusOK {
		t.Fatalf("undo rev 1 status=%d body=%s", status, body)
	}
	var undo1 httpapi.CrewUndoResponse
	decode(t, body, &undo1)
	if len(undo1.Groups) != 0 || len(undo1.Scenarios) != 0 {
		t.Fatalf("undo rev 1 must restore 0 groups & 0 scenarios, got groups=%d scenarios=%d", len(undo1.Groups), len(undo1.Scenarios))
	}

	// 8. Expiry check: create a new suggestion, advance clock past 168h (7d) TTL, apply must fail with 409 CREW_SUGGESTION_EXPIRED.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose 3 status=%d body=%s", status, body)
	}
	var diag3 httpapi.CrewDiagnoseResponse
	decode(t, body, &diag3)
	advanceClock(169 * time.Hour)
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diag3.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diag3.CrewStateVersion,
		"selected_operation_ids": []string{"op_group_one"},
	}, "apply-expired")
	if status != http.StatusConflict || !strings.Contains(string(body), "CREW_SUGGESTION_EXPIRED") {
		t.Fatalf("expected 409 CREW_SUGGESTION_EXPIRED after TTL, got status=%d body=%s", status, body)
	}
}

func doInternalPost(t *testing.T, url, token string, payload any) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if payload != nil {
		encoded, _ := json.Marshal(payload)
		reader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func doInternalGet(t *testing.T, url, token string) (int, []byte) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

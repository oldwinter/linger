package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func firstEvidenceIDs(in crew.DiagnosisInput) []string {
	if len(in.Evidence.Items) > 0 {
		return []string{in.Evidence.Items[0].EvidenceId}
	}
	return []string{}
}

// TestCrewReviewR4_ArchiveDuringSaveTxLockOrdering verifies P1-B across both lock timings:
//  1. Archive wins before save acquires FOR SHARE helper locks (manual + proactive):
//     save fails closed (409 / unavailable CREW_HELPER_ARCHIVED), prior valid suggestion
//     remains proposed & executable, proactive does not poison evaluated fingerprint,
//     and legitimate archived-role cleanup remains allowed.
//  2. Save acquires FOR SHARE helper locks before archive starts (held via crew_suggestions
//     table lock): archive waits until save commits (no invalid-at-insert race), then
//     commits after save and immediately marks the committed suggestion stale/409.
func TestCrewReviewR4_ArchiveDuringSaveTxLockOrdering(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	t.Run("archive_before_save_lock_manual_and_proactive_preserve_valid_and_cleanup", func(t *testing.T) {
		var alphaID, betaID string
		var mu sync.Mutex
		mode := "good_group"
		enteredPostModel := make(chan struct{}, 2)
		releaseModel := make(chan struct{}, 2)

		diag := ctxScriptedCrewDiagnoser{
			fn: func(ctx context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				mu.Lock()
				cur := mode
				mu.Unlock()
				evIDs := firstEvidenceIDs(in)
				switch cur {
				case "good_group":
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           "r4_good_group",
						Headline:            "Valid untouched group",
						Summary:             "Organize Beta group.",
						Operations: []httpapi.CrewProposedOperation{{
							OperationId: "op_grp_beta", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "Beta Group",
							BeforeSummary: "No group", AfterSummary: "Group with Beta.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey: ptrStr("r4_beta_grp"), GroupName: ptrStr("Beta Group"),
								TemplateKind: &tpl, PurposeSlot: &slot,
								MemberActorIds: &[]string{betaID},
							},
						}},
						ModelUsed: "controlled-r4-model",
					}, nil
				case "alpha_scenario":
					enteredPostModel <- struct{}{}
					select {
					case <-releaseModel:
					case <-ctx.Done():
						return crew.DiagnosisDraft{}, ctx.Err()
					}
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           "r4_alpha_sc",
						Headline:            "Alpha scenario",
						Summary:             "Route through Alpha.",
						Operations: []httpapi.CrewProposedOperation{{
							OperationId: "op_sc_alpha", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Alpha Flow",
							BeforeSummary: "None", AfterSummary: "Alpha enters.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("r4_alpha_sc"), ScenarioName: ptrStr("Alpha Flow"),
								TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
							},
						}},
						ModelUsed: "controlled-r4-model",
					}, nil
				default:
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           "r4_cleanup_alpha",
						Headline:            "Cleanup archived Alpha",
						Summary:             "Remove archived Alpha from group.",
						Operations: []httpapi.CrewProposedOperation{{
							OperationId: "op_rm_alpha", Kind: httpapi.CrewOpRemoveGroupMember, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(alphaID), TargetLabel: "Alpha",
							BeforeSummary: "Alpha in group", AfterSummary: "Remove Alpha.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{GroupKey: ptrStr("r4_beta_grp")},
						}},
						ModelUsed: "controlled-r4-model",
					}, nil
				}
			},
		}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		alpha := createTestHelper(t, env, alice, "Alpha", "Entry", "Only test.", "r4-a1")
		beta := createTestHelper(t, env, alice, "Beta", "Backup", "Only test.", "r4-b1")
		alphaID, betaID = alpha.Actor.ID, beta.Actor.ID
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		// 1. Seed initial valid suggestion for Beta.
		stGood, _, goodBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Organize Beta"}, "")
		if stGood != http.StatusOK {
			t.Fatalf("good diagnose status=%d body=%s", stGood, goodBody)
		}
		var goodDiag httpapi.CrewDiagnoseResponse
		decode(t, goodBody, &goodDiag)

		// 2. Pause manual diagnosis inside model, then lock crew_owner_states in a barrier TX so
		//    diagnosis exits the model and pauses right before lockOwnerState + lockAndVerifyHelpersInTx.
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		mu.Lock()
		mode = "alpha_scenario"
		mu.Unlock()
		type resp struct {
			status int
			body   []byte
		}
		diagDone := make(chan resp, 1)
		go func() {
			st, _, b := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Use Alpha"}, "")
			diagDone <- resp{st, b}
		}()
		select {
		case <-enteredPostModel:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for model call")
		}
		gate, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin owner barrier: %v", err)
		}
		defer func() { _ = gate.Rollback(t.Context()) }()
		if _, err := gate.Exec(ctx, `SELECT 1 FROM crew_owner_states WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice' FOR UPDATE`, acmeTenant); err != nil {
			t.Fatalf("lock owner state: %v", err)
		}
		releaseModel <- struct{}{}
		time.Sleep(50 * time.Millisecond)

		// Archive Alpha while diagnosis is blocked before helper lock -> commits immediately.
		stArch, _, archBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+alpha.Actor.ID+"/archive", map[string]any{
			"expected_configuration_revision": alpha.ConfigurationRevision,
		}, "r4-arch-before-lock")
		if stArch != http.StatusOK {
			t.Fatalf("archive Alpha status=%d body=%s", stArch, archBody)
		}
		if err := gate.Rollback(ctx); err != nil {
			t.Fatalf("release barrier: %v", err)
		}

		var res resp
		select {
		case res = <-diagDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for diagnosis response")
		}
		if res.status != http.StatusConflict || !strings.Contains(string(res.body), "CREW_HELPER_ARCHIVED") {
			t.Fatalf("diagnosis after archive must fail 409 CREW_HELPER_ARCHIVED, got %d body=%s", res.status, res.body)
		}

		// Prior valid suggestion MUST remain proposed, dry-runnable, and applicable.
		var goodStatus string
		if err := pool.QueryRow(ctx, `SELECT status FROM crew_suggestions WHERE id=$1`, goodDiag.Suggestion.Id).Scan(&goodStatus); err != nil {
			t.Fatalf("query good status: %v", err)
		}
		if goodStatus != "proposed" {
			t.Fatalf("valid suggestion must stay proposed, got %s", goodStatus)
		}
		stDry, _, dryBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": goodDiag.Suggestion.Id, "selected_operation_ids": []string{"op_grp_beta"}, "sample_request": "Test Beta",
		}, "")
		if stDry != http.StatusOK {
			t.Fatalf("valid suggestion dry-run status=%d body=%s", stDry, dryBody)
		}
		stApply, _, applyBody := env.request(alice, http.MethodPost, base+"suggestions/"+goodDiag.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": goodDiag.CrewStateVersion, "selected_operation_ids": []string{"op_grp_beta"},
		}, "r4-apply-good-after-race")
		if stApply != http.StatusOK {
			t.Fatalf("valid suggestion apply status=%d body=%s", stApply, applyBody)
		}

		// 3. Proactive timing: archive a third helper Gamma after proactive model returns but before TX lock;
		//    proactive must return unavailable CREW_HELPER_ARCHIVED and NOT record last_evaluated_evidence_fingerprint.
		gamma := createTestHelper(t, env, alice, "Gamma", "Helper", "Only test.", "r4-g1")
		seedWorkItemWithReassignment(t, pool, "wi_r4_pro_race", "Race task", gamma.Actor.ID, beta.Actor.ID)
		alphaID = gamma.Actor.ID
		mu.Lock()
		mode = "alpha_scenario"
		mu.Unlock()

		amID, amRoom := lookupAnotherMeMgmtAndRoom(t, pool)
		proURL := env.server.URL + "/v0/rooms/" + amRoom + "/agents/" + amID + "/proactive/crew-check"
		proDone := make(chan resp, 1)
		go func() {
			st, b := doInternalPost(t, proURL, teamHubInternalToken, map[string]any{})
			proDone <- resp{st, b}
		}()
		select {
		case <-enteredPostModel:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for proactive model call")
		}
		proGate, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin pro barrier: %v", err)
		}
		defer func() { _ = proGate.Rollback(t.Context()) }()
		if _, err := proGate.Exec(ctx, `SELECT 1 FROM crew_owner_states WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice' FOR UPDATE`, acmeTenant); err != nil {
			t.Fatalf("lock owner state for proactive: %v", err)
		}
		releaseModel <- struct{}{}
		time.Sleep(50 * time.Millisecond)

		stArchG, _, archGBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+gamma.Actor.ID+"/archive", map[string]any{
			"expected_configuration_revision": gamma.ConfigurationRevision,
		}, "r4-arch-gamma-pro")
		if stArchG != http.StatusOK {
			t.Fatalf("archive Gamma status=%d body=%s", stArchG, archGBody)
		}
		if err := proGate.Rollback(ctx); err != nil {
			t.Fatalf("release pro barrier: %v", err)
		}

		var proRes resp
		select {
		case proRes = <-proDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for proactive check")
		}
		if proRes.status != http.StatusOK {
			t.Fatalf("proactive check status=%d body=%s", proRes.status, proRes.body)
		}
		var chk internalapi.ProactiveCrewCheckResponse
		decode(t, proRes.body, &chk)
		if chk.Action != internalapi.ProactiveCrewCheckUnavailable || chk.ReasonCode == nil || *chk.ReasonCode != "CREW_HELPER_ARCHIVED" {
			t.Fatalf("proactive check after mid-flight archive must fail unavailable CREW_HELPER_ARCHIVED, got %+v", chk)
		}
		var evalFP string
		if err := pool.QueryRow(ctx, `SELECT last_evaluated_evidence_fingerprint FROM crew_owner_states WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice'`, acmeTenant).Scan(&evalFP); err != nil {
			t.Fatalf("query fingerprint: %v", err)
		}
		if evalFP != "" {
			t.Fatalf("aborted proactive check must NOT poison last_evaluated_evidence_fingerprint, got %q", evalFP)
		}

		// 4. Legitimate cleanup targeting archived helper remains allowed (200).
		if _, err := pool.Exec(ctx, `
			INSERT INTO crew_group_members (group_id, tenant_id, owner_actor_id, agent_actor_id)
			SELECT id, $1, 'actor_acme_alice', $2 FROM crew_groups WHERE tenant_id=$1 AND group_key='r4_beta_grp'
		`, acmeTenant, alpha.Actor.ID); err != nil {
			t.Fatalf("seed archived member for cleanup check: %v", err)
		}
		alphaID = alpha.Actor.ID
		mu.Lock()
		mode = "cleanup_alpha"
		mu.Unlock()
		stClean, _, cleanBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Clean archived Alpha"}, "")
		if stClean != http.StatusOK {
			t.Fatalf("archived member cleanup diagnose must succeed 200, got %d body=%s", stClean, cleanBody)
		}
	})

	t.Run("save_acquires_helper_lock_first_blocks_archive_until_commit", func(t *testing.T) {
		var alphaID, betaID string
		var mu sync.Mutex
		mode := "good_group"
		diag := &scriptedCrewDiagnoser{
			handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				mu.Lock()
				cur := mode
				mu.Unlock()
				evIDs := firstEvidenceIDs(in)
				if cur == "good_group" {
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           fmt.Sprintf("r4_b_good_%d", call),
						Headline:            "Valid untouched group",
						Summary:             "Group with Beta.",
						Operations: []httpapi.CrewProposedOperation{{
							OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "Beta Group",
							BeforeSummary: "None", AfterSummary: "Group with Beta.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey: ptrStr("r4_b_grp"), GroupName: ptrStr("Beta Group"),
								TemplateKind: &tpl, PurposeSlot: &slot,
								MemberActorIds: &[]string{betaID},
							},
						}},
						ModelUsed: "controlled-r4-model",
					}, nil
				}
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("r4_b_alpha_%d", call),
					Headline:            "Alpha scenario",
					Summary:             "Alpha leads scenario.",
					Operations: []httpapi.CrewProposedOperation{{
						OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Alpha Flow",
						BeforeSummary: "None", AfterSummary: "Alpha enters.",
						ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							ScenarioKey: ptrStr("r4_b_sc"), ScenarioName: ptrStr("Alpha Flow"),
							TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
						},
					}},
					ModelUsed: "controlled-r4-model",
				}, nil
			},
		}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		alpha := createTestHelper(t, env, alice, "Alpha", "Entry", "Only test.", "r4-b-a")
		beta := createTestHelper(t, env, alice, "Beta", "Backup", "Only test.", "r4-b-b")
		alphaID, betaID = alpha.Actor.ID, beta.Actor.ID
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		st0, _, b0 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Init group"}, "")
		if st0 != http.StatusOK {
			t.Fatalf("init diagnose status=%d body=%s", st0, b0)
		}

		// Hold SHARE lock on crew_suggestions so save TX acquires FOR SHARE on Alpha and then pauses on INSERT.
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		gate, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin table barrier: %v", err)
		}
		defer func() { _ = gate.Rollback(t.Context()) }()
		if _, err := gate.Exec(ctx, `LOCK TABLE crew_suggestions IN SHARE MODE`); err != nil {
			t.Fatalf("lock crew_suggestions: %v", err)
		}

		mu.Lock()
		mode = "alpha_sc"
		mu.Unlock()
		type resp struct {
			status int
			body   []byte
		}
		saveDone := make(chan resp, 1)
		go func() {
			st, _, b := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Create Alpha flow"}, "")
			saveDone <- resp{st, b}
		}()
		waitingInsert := false
		for i := 0; i < 150; i++ {
			if err := pool.QueryRow(ctx, `
				SELECT exists(
					SELECT 1 FROM pg_locks
					WHERE relation = 'crew_suggestions'::regclass
					  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
					  AND mode = 'RowExclusiveLock'
					  AND NOT granted
				)
			`).Scan(&waitingInsert); err != nil {
				t.Fatalf("poll insert wait: %v", err)
			}
			if waitingInsert {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if !waitingInsert {
			t.Fatal("save transaction never reached crew_suggestions insert barrier")
		}

		// Launch Archive(Alpha): because save TX holds FOR SHARE on Alpha's agent_registrations row,
		// archive MUST wait until save commits rather than racing ahead to invalidate the in-flight insert!
		archDone := make(chan resp, 1)
		go func() {
			st, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+alpha.Actor.ID+"/archive", map[string]any{
				"expected_configuration_revision": alpha.ConfigurationRevision,
			}, "r4-b-arch-waits")
			archDone <- resp{st, b}
		}()
		select {
		case ar := <-archDone:
			t.Fatalf("archive must block on helper FOR SHARE lock until save commits, but returned early with status=%d body=%s", ar.status, ar.body)
		case <-time.After(300 * time.Millisecond):
		}

		// Release barrier -> save commits valid (200), then archive unblocks and commits (200).
		if err := gate.Commit(ctx); err != nil {
			t.Fatalf("release table barrier: %v", err)
		}
		var saveRes, archRes resp
		select {
		case saveRes = <-saveDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for save commit")
		}
		select {
		case archRes = <-archDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for archive commit")
		}
		if saveRes.status != http.StatusOK || archRes.status != http.StatusOK {
			t.Fatalf("expected save=200 and archive=200 in serialized order, got save=%d (%s) archive=%d (%s)", saveRes.status, saveRes.body, archRes.status, archRes.body)
		}
		var savedDiag httpapi.CrewDiagnoseResponse
		decode(t, saveRes.body, &savedDiag)

		// Subsequent overview marks the suggestion stale=helper_archived and dry-run fails 409 CREW_HELPER_ARCHIVED.
		stOv, _, ovBody := env.request(alice, http.MethodGet, base+"overview", nil, "")
		if stOv != http.StatusOK {
			t.Fatalf("overview status=%d body=%s", stOv, ovBody)
		}
		var ov httpapi.CrewOverview
		decode(t, ovBody, &ov)
		if ov.ActiveSuggestion == nil || !ov.ActiveSuggestion.Stale || ov.ActiveSuggestion.StaleReason == nil || *ov.ActiveSuggestion.StaleReason != "helper_archived" {
			t.Fatalf("suggestion must be flagged stale=helper_archived after subsequent archive, got %+v", ov.ActiveSuggestion)
		}
		stDry, _, dryBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": savedDiag.Suggestion.Id, "selected_operation_ids": []string{"op_sc"}, "sample_request": "Test",
		}, "")
		if stDry != http.StatusConflict || !strings.Contains(string(dryBody), "CREW_HELPER_ARCHIVED") {
			t.Fatalf("post-archive dry-run must fail 409 CREW_HELPER_ARCHIVED, got %d body=%s", stDry, dryBody)
		}
	})
}

// TestCrewReviewR4_SameVersionConcurrentManualSequentialAndProactiveCrossVersion verifies P2-C
// plus explicit cross-version proactive staleness:
//  1. Concurrent manual diagnoses at the same version: slower earlier request cannot supersede
//     the newer already-committed proposal.
//  2. Sequential re-diagnosis at the same version continues to supersede the earlier proposal.
//  3. Proactive diagnosis started at v1 and completing after manual apply (v2) returns unchanged
//     CREW_SUGGESTION_STALE without inserting, superseding v2, or poisoning fingerprint.
func TestCrewReviewR4_SameVersionConcurrentManualSequentialAndProactiveCrossVersion(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	t.Run("same_version_concurrent_and_sequential_manual_diagnose", func(t *testing.T) {
		var alphaID string
		enteredSlow := make(chan struct{}, 1)
		releaseSlow := make(chan struct{})

		diag := ctxScriptedCrewDiagnoser{
			fn: func(ctx context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				evIDs := firstEvidenceIDs(in)
				name := "Newer Goal"
				mk := "r4c_newer"
				if in.FocusPrompt == "Delayed Old Goal" {
					name = "Old Goal"
					mk = "r4c_old"
					enteredSlow <- struct{}{}
					select {
					case <-releaseSlow:
					case <-ctx.Done():
						return crew.DiagnosisDraft{}, ctx.Err()
					}
				} else if in.FocusPrompt == "Sequential Fresh Goal" {
					name = "Sequential Fresh Goal"
					mk = "r4c_seq"
				}
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           mk,
					Headline:            "Organize " + name,
					Summary:             "Group " + name,
					Operations: []httpapi.CrewProposedOperation{{
						OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: name,
						BeforeSummary: "No group", AfterSummary: "Group " + name,
						ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("r4c_grp"), GroupName: ptrStr(name),
							TemplateKind: &tpl, PurposeSlot: &slot,
							MemberActorIds: &[]string{alphaID},
						},
					}},
					ModelUsed: "controlled-r4-model",
				}, nil
			},
		}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		alphaID = createTestHelper(t, env, alice, "Alpha", "Helper", "Only test.", "r4c-a").Actor.ID
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		// 1. Start slow manual request at v1.
		type resp struct {
			status int
			body   []byte
		}
		slowDone := make(chan resp, 1)
		go func() {
			st, _, b := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Delayed Old Goal"}, "")
			slowDone <- resp{st, b}
		}()
		select {
		case <-enteredSlow:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for slow diagnose")
		}

		// 2. Start and complete newer manual request at SAME v1.
		stNew, _, newBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Newer Goal"}, "")
		if stNew != http.StatusOK {
			t.Fatalf("newer manual diagnose status=%d body=%s", stNew, newBody)
		}
		var newerDiag httpapi.CrewDiagnoseResponse
		decode(t, newBody, &newerDiag)

		// 3. Release older slow request -> MUST be rejected 409 CREW_SUGGESTION_STALE and MUST NOT supersede newerDiag!
		close(releaseSlow)
		var slowRes resp
		select {
		case slowRes = <-slowDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for slow diagnose result")
		}
		if slowRes.status != http.StatusConflict || !strings.Contains(string(slowRes.body), "CREW_SUGGESTION_STALE") {
			t.Fatalf("older concurrent manual request must fail 409 CREW_SUGGESTION_STALE, got %d body=%s", slowRes.status, slowRes.body)
		}

		var newerStatus string
		if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, newerDiag.Suggestion.Id).Scan(&newerStatus); err != nil {
			t.Fatalf("query newer suggestion status: %v", err)
		}
		if newerStatus != "proposed" {
			t.Fatalf("newer same-version proposal must remain proposed, got %s", newerStatus)
		}
		stDryNew, _, dryNewBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": newerDiag.Suggestion.Id, "selected_operation_ids": []string{"op_grp"}, "sample_request": "Test newer",
		}, "")
		if stDryNew != http.StatusOK {
			t.Fatalf("newer proposal dry-run status=%d body=%s", stDryNew, dryNewBody)
		}

		// 4. Normal sequential re-diagnosis at the SAME version AFTER newerDiag completed MUST succeed and supersede newerDiag.
		stSeq, _, seqBody := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Sequential Fresh Goal"}, "")
		if stSeq != http.StatusOK {
			t.Fatalf("sequential re-diagnosis must succeed 200, got %d body=%s", stSeq, seqBody)
		}
		var seqDiag httpapi.CrewDiagnoseResponse
		decode(t, seqBody, &seqDiag)
		if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, newerDiag.Suggestion.Id).Scan(&newerStatus); err != nil {
			t.Fatalf("query superseded status: %v", err)
		}
		if newerStatus != "superseded" {
			t.Fatalf("sequential re-diagnosis should supersede previous proposal, got %s", newerStatus)
		}
		stApplySeq, _, applySeqBody := env.request(alice, http.MethodPost, base+"suggestions/"+seqDiag.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": seqDiag.CrewStateVersion, "selected_operation_ids": []string{"op_grp"},
		}, "r4c-apply-seq")
		if stApplySeq != http.StatusOK {
			t.Fatalf("apply sequential proposal status=%d body=%s", stApplySeq, applySeqBody)
		}
	})

	t.Run("proactive_v1_late_after_manual_v2_bump_no_supersede_or_fingerprint", func(t *testing.T) {
		var alphaID, betaID string
		enteredPro := make(chan struct{}, 1)
		releasePro := make(chan struct{})

		diag := ctxScriptedCrewDiagnoser{
			fn: func(ctx context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				evIDs := firstEvidenceIDs(in)
				if in.FocusPrompt == "" {
					enteredPro <- struct{}{}
					select {
					case <-releasePro:
					case <-ctx.Done():
						return crew.DiagnosisDraft{}, ctx.Err()
					}
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           "r4c_pro_v1",
						Headline:            "Late proactive v1",
						Summary:             "Late proactive group.",
						Operations: []httpapi.CrewProposedOperation{{
							OperationId: "op_pro_v1", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "Late Pro",
							BeforeSummary: "None", AfterSummary: "Late pro group.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								GroupKey: ptrStr("r4c_pro_grp"), GroupName: ptrStr("Late Pro"),
								TemplateKind: &tpl, PurposeSlot: &slot,
								MemberActorIds: &[]string{alphaID},
							},
						}},
						ModelUsed: "controlled-r4-model",
					}, nil
				}
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("r4c_man_v%d", in.StateVersion),
					Headline:            fmt.Sprintf("Manual v%d", in.StateVersion),
					Summary:             "Manual group.",
					Operations: []httpapi.CrewProposedOperation{{
						OperationId: "op_man", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: fmt.Sprintf("Manual V%d", in.StateVersion),
						BeforeSummary: "None", AfterSummary: "Manual group.",
						ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("r4c_man_grp"), GroupName: ptrStr(fmt.Sprintf("Manual V%d", in.StateVersion)),
							TemplateKind: &tpl, PurposeSlot: &slot,
							MemberActorIds: &[]string{alphaID},
						},
					}},
					ModelUsed: "controlled-r4-model",
				}, nil
			},
		}

		env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
		alice := env.login("alice", alicePassword)
		alphaID = createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r4p-a").Actor.ID
		betaID = createTestHelper(t, env, alice, "Beta", "B", "Only test.", "r4p-b").Actor.ID
		seedWorkItemWithReassignment(t, pool, "wi_r4_pro_xver", "Cross-version task", alphaID, betaID)
		base := "/v0/tenants/" + acmeTenant + "/crew/"

		amID, amRoom := lookupAnotherMeMgmtAndRoom(t, pool)
		proURL := env.server.URL + "/v0/rooms/" + amRoom + "/agents/" + amID + "/proactive/crew-check"

		type resp struct {
			status int
			body   []byte
		}
		proDone := make(chan resp, 1)
		go func() {
			st, b := doInternalPost(t, proURL, teamHubInternalToken, map[string]any{})
			proDone <- resp{st, b}
		}()
		select {
		case <-enteredPro:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for proactive v1")
		}

		// Manual v1 diagnose + apply -> bumps crew_owner_states.state_version from 1 to 2!
		stM1, _, m1Body := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Manual v1"}, "")
		if stM1 != http.StatusOK {
			t.Fatalf("manual v1 diagnose status=%d body=%s", stM1, m1Body)
		}
		var m1 httpapi.CrewDiagnoseResponse
		decode(t, m1Body, &m1)
		stA1, _, a1Body := env.request(alice, http.MethodPost, base+"suggestions/"+m1.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": m1.CrewStateVersion, "selected_operation_ids": []string{"op_man"},
		}, "r4p-apply-v1")
		if stA1 != http.StatusOK {
			t.Fatalf("manual v1 apply status=%d body=%s", stA1, a1Body)
		}
		// Generate fresh v2 proposal.
		stM2, _, m2Body := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Manual v2"}, "")
		if stM2 != http.StatusOK {
			t.Fatalf("manual v2 diagnose status=%d body=%s", stM2, m2Body)
		}
		var m2 httpapi.CrewDiagnoseResponse
		decode(t, m2Body, &m2)
		if m2.CrewStateVersion != 2 {
			t.Fatalf("expected state version 2, got %d", m2.CrewStateVersion)
		}

		// Release late proactive v1 -> must return unchanged + CREW_SUGGESTION_STALE, 0 writes, v2 intact, fingerprint empty!
		close(releasePro)
		var proRes resp
		select {
		case proRes = <-proDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for proactive v1 result")
		}
		if proRes.status != http.StatusOK {
			t.Fatalf("proactive v1 status=%d body=%s", proRes.status, proRes.body)
		}
		var chk internalapi.ProactiveCrewCheckResponse
		decode(t, proRes.body, &chk)
		if chk.Action != internalapi.ProactiveCrewCheckUnchanged || chk.ReasonCode == nil || *chk.ReasonCode != "CREW_SUGGESTION_STALE" {
			t.Fatalf("late proactive v1 after v2 bump must return unchanged CREW_SUGGESTION_STALE, got %+v", chk)
		}
		var m2Status string
		if err := pool.QueryRow(t.Context(), `SELECT status FROM crew_suggestions WHERE id=$1`, m2.Suggestion.Id).Scan(&m2Status); err != nil {
			t.Fatalf("query v2 suggestion status: %v", err)
		}
		if m2Status != "proposed" {
			t.Fatalf("v2 proposal must remain proposed, got %s", m2Status)
		}
		var evalFP string
		if err := pool.QueryRow(t.Context(), `SELECT last_evaluated_evidence_fingerprint FROM crew_owner_states WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice'`, acmeTenant).Scan(&evalFP); err != nil {
			t.Fatalf("query fingerprint: %v", err)
		}
		if evalFP != "" {
			t.Fatalf("stale proactive v1 must NOT record fingerprint, got %q", evalFP)
		}
	})
}

// TestCrewReviewR4_UnsupportedRemoveRoleEntryOverrideRejected verifies P2-D:
// supplying entry_agent_actor_id on remove_scenario_role fails closed 400 INVALID_REQUEST
// in both dry-run and apply with zero writes, while pure removal and removal + separate
// upsert_scenario entry override both succeed cleanly.
func TestCrewReviewR4_UnsupportedRemoveRoleEntryOverrideRejected(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID, gammaID string
	phase := "setup"
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	roleRev := httpapi.CrewRoleReviewer
	modeAsk := httpapi.CrewHandoffAskUserFirst

	diag := &scriptedCrewDiagnoser{
		handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evIDs := firstEvidenceIDs(in)
			switch phase {
			case "setup":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("r4d_setup_%d", call),
					Headline:            "Setup scenario with role",
					Summary:             "Alpha enters, Beta reviews.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Plan",
							BeforeSummary: "None", AfterSummary: "Alpha enters Plan.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("r4d_sc"), ScenarioName: ptrStr("Plan"),
								TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
							},
						},
						{
							OperationId: "op_role", Kind: httpapi.CrewOpSetScenarioRole, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(betaID), TargetLabel: "Beta",
							BeforeSummary: "No role", AfterSummary: "Beta reviews.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("r4d_sc"), RoleKind: &roleRev,
								Responsibility: ptrStr("Review draft"), HandoffMode: &modeAsk,
							},
						},
					},
					ModelUsed: "controlled-r4-model",
				}, nil
			case "remove_only":
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("r4d_rm_%d", call),
					Headline:            "Remove Beta role",
					Summary:             "Remove Beta from Plan.",
					Operations: []httpapi.CrewProposedOperation{{
						OperationId: "op_remove_beta", Kind: httpapi.CrewOpRemoveScenarioRole, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(betaID), TargetLabel: "Beta",
						BeforeSummary: "Beta reviews", AfterSummary: "Remove Beta.",
						ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
						Payload: httpapi.CrewOperationPayload{ScenarioKey: ptrStr("r4d_sc")},
					}},
					ModelUsed: "controlled-r4-model",
				}, nil
			default:
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           fmt.Sprintf("r4d_rm_and_entry_%d", call),
					Headline:            "Remove Beta and update scenario",
					Summary:             "Remove Beta and set scenario entry.",
					Operations: []httpapi.CrewProposedOperation{
						{
							OperationId: "op_sc_entry", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Plan",
							BeforeSummary: "Alpha enters", AfterSummary: "Update Plan entry.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{
								ScenarioKey: ptrStr("r4d_sc"), ScenarioName: ptrStr("Plan"),
								TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
							},
						},
						{
							OperationId: "op_remove_beta", Kind: httpapi.CrewOpRemoveScenarioRole, TemplateLens: tpl,
							TargetKind: httpapi.CrewOpTargetHelper, TargetActorId: ptrStr(betaID), TargetLabel: "Beta",
							BeforeSummary: "Beta reviews", AfterSummary: "Remove Beta.",
							ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
							Payload: httpapi.CrewOperationPayload{ScenarioKey: ptrStr("r4d_sc")},
						},
					},
					ModelUsed: "controlled-r4-model",
				}, nil
			}
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
	alice := env.login("alice", alicePassword)
	alphaID = createTestHelper(t, env, alice, "Alpha", "Entry", "Only test.", "r4d-a").Actor.ID
	betaID = createTestHelper(t, env, alice, "Beta", "Reviewer", "Only test.", "r4d-b").Actor.ID
	gammaID = createTestHelper(t, env, alice, "Gamma", "Alt Entry", "Only test.", "r4d-g").Actor.ID
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	// 1. Setup Plan(entry=Alpha, role=Beta).
	st0, _, b0 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Setup"}, "")
	if st0 != http.StatusOK {
		t.Fatalf("setup diagnose status=%d body=%s", st0, b0)
	}
	var d0 httpapi.CrewDiagnoseResponse
	decode(t, b0, &d0)
	stA0, _, a0 := env.request(alice, http.MethodPost, base+"suggestions/"+d0.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": d0.CrewStateVersion, "selected_operation_ids": []string{"op_sc", "op_role"},
	}, "r4d-setup")
	if stA0 != http.StatusOK {
		t.Fatalf("setup apply status=%d body=%s", stA0, a0)
	}

	// 2. Diagnose remove_scenario_role(Beta). Supplying entry_agent_actor_id=Gamma on remove_scenario_role
	//    MUST fail 400 INVALID_REQUEST in BOTH dry-run and apply with 0 DB writes!
	phase = "remove_only"
	st1, _, b1 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Remove Beta"}, "")
	if st1 != http.StatusOK {
		t.Fatalf("remove diagnose status=%d body=%s", st1, b1)
	}
	var d1 httpapi.CrewDiagnoseResponse
	decode(t, b1, &d1)

	badOv := []map[string]any{{"operation_id": "op_remove_beta", "entry_agent_actor_id": gammaID}}
	stDryBad, _, dryBadBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": d1.Suggestion.Id, "selected_operation_ids": []string{"op_remove_beta"},
		"operation_overrides": badOv, "sample_request": "Run plan",
	}, "")
	if stDryBad != http.StatusBadRequest || !strings.Contains(string(dryBadBody), "op_remove_beta") {
		t.Fatalf("dry-run with entry override on remove_scenario_role must fail 400 naming op_remove_beta, got %d body=%s", stDryBad, dryBadBody)
	}
	stApplyBad, _, applyBadBody := env.request(alice, http.MethodPost, base+"suggestions/"+d1.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": d1.CrewStateVersion, "selected_operation_ids": []string{"op_remove_beta"},
		"operation_overrides": badOv,
	}, "r4d-bad-apply")
	if stApplyBad != http.StatusBadRequest || !strings.Contains(string(applyBadBody), "op_remove_beta") {
		t.Fatalf("apply with entry override on remove_scenario_role must fail 400 naming op_remove_beta, got %d body=%s", stApplyBad, applyBadBody)
	}
	var revCount, roleCount int
	if err := pool.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM crew_revisions), (SELECT count(*) FROM crew_scenario_roles)`).Scan(&revCount, &roleCount); err != nil {
		t.Fatalf("check zero writes: %v", err)
	}
	if revCount != 1 || roleCount != 1 {
		t.Fatalf("rejected override must write 0 rows (want revisions=1 roles=1), got revisions=%d roles=%d", revCount, roleCount)
	}

	// 3. Pure removal (no override) succeeds 200 in dry-run and apply, keeping entry=Alpha.
	stDryPure, _, dryPureBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": d1.Suggestion.Id, "selected_operation_ids": []string{"op_remove_beta"}, "sample_request": "Run plan",
	}, "")
	if stDryPure != http.StatusOK {
		t.Fatalf("pure remove dry-run status=%d body=%s", stDryPure, dryPureBody)
	}
	stApplyPure, _, applyPureBody := env.request(alice, http.MethodPost, base+"suggestions/"+d1.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": d1.CrewStateVersion, "selected_operation_ids": []string{"op_remove_beta"},
	}, "r4d-pure-remove")
	if stApplyPure != http.StatusOK {
		t.Fatalf("pure remove apply status=%d body=%s", stApplyPure, applyPureBody)
	}
	var pureApplied httpapi.CrewApplyResponse
	decode(t, applyPureBody, &pureApplied)
	if len(pureApplied.Scenarios) != 1 || pureApplied.Scenarios[0].EntryAgentActorId != alphaID || len(pureApplied.Scenarios[0].Roles) != 0 {
		t.Fatalf("pure remove must drop Beta and keep Alpha, got %+v", pureApplied.Scenarios)
	}

	// Undo pure remove so Beta is back, then test removing Beta alongside a separate upsert_scenario entry override -> Gamma!
	stUndo, _, undoBody := env.request(alice, http.MethodPost, base+"revisions/"+pureApplied.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": pureApplied.CrewStateVersion,
	}, "r4d-undo-pure")
	if stUndo != http.StatusOK {
		t.Fatalf("undo pure remove status=%d body=%s", stUndo, undoBody)
	}
	phase = "remove_and_entry"
	st2, _, b2 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Remove Beta and change entry"}, "")
	if st2 != http.StatusOK {
		t.Fatalf("remove+entry diagnose status=%d body=%s", st2, b2)
	}
	var d2 httpapi.CrewDiagnoseResponse
	decode(t, b2, &d2)
	goodOv := []map[string]any{{"operation_id": "op_sc_entry", "entry_agent_actor_id": gammaID}}
	stDryBoth, _, dryBothBody := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": d2.Suggestion.Id, "selected_operation_ids": []string{"op_sc_entry", "op_remove_beta"},
		"operation_overrides": goodOv, "sample_request": "Run plan",
	}, "")
	if stDryBoth != http.StatusOK {
		t.Fatalf("remove + explicit upsert_scenario override dry-run status=%d body=%s", stDryBoth, dryBothBody)
	}
	stApplyBoth, _, applyBothBody := env.request(alice, http.MethodPost, base+"suggestions/"+d2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": d2.CrewStateVersion, "selected_operation_ids": []string{"op_sc_entry", "op_remove_beta"},
		"operation_overrides": goodOv,
	}, "r4d-both-apply")
	if stApplyBoth != http.StatusOK {
		t.Fatalf("remove + explicit upsert_scenario override apply status=%d body=%s", stApplyBoth, applyBothBody)
	}
	var bothApplied httpapi.CrewApplyResponse
	decode(t, applyBothBody, &bothApplied)
	if len(bothApplied.Scenarios) != 1 || bothApplied.Scenarios[0].EntryAgentActorId != gammaID || len(bothApplied.Scenarios[0].Roles) != 0 {
		t.Fatalf("expected entry=Gamma and 0 roles, got %+v", bothApplied.Scenarios)
	}
	if !strings.Contains(bothApplied.Revision.Summary, "Gamma") || !strings.Contains(bothApplied.Revision.Summary, "Beta") {
		t.Fatalf("receipt must reflect both Gamma entry and Beta removal, got %q", bothApplied.Revision.Summary)
	}
}

// TestCrewReviewR5_CrossInstanceManualOrderingAndOwnerIsolation verifies that PostgreSQL-ordered
// diagnosis request tokens retain the latest valid goal across multiple crew.Service instances
// sharing the same DB, without blocking on invalid newer requests, breaking sequential re-diagnosis,
// leaking across owners, or breaking legacy suggestions lacking diagnosis_request_token.
func TestCrewReviewR5_CrossInstanceManualOrderingAndOwnerIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Helper", "Only test.", "r5-ord-a")

	makeGroupOp := func(name string, in crew.DiagnosisInput) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: name,
			BeforeSummary: "None", AfterSummary: "Group " + name,
			ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				GroupKey: ptrStr("r5_grp"), GroupName: ptrStr(name),
				TemplateKind: &tpl, PurposeSlot: &slot,
				MemberActorIds: &[]string{alpha.Actor.ID},
			},
		}
	}

	modes := []string{
		"split_old_first",
		"split_new_first",
		"split_new_invalid",
		"single_old_first",
		"single_new_first",
		"single_new_invalid",
	}
	for _, mode := range modes {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()

			entered := []chan struct{}{make(chan struct{}), make(chan struct{})}
			release := []chan struct{}{make(chan struct{}), make(chan struct{})}
			diag := ctxScriptedCrewDiagnoser{
				fn: func(c context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
					idx := 0
					if in.FocusPrompt == "new" {
						idx = 1
					}
					close(entered[idx])
					select {
					case <-release[idx]:
					case <-c.Done():
						return crew.DiagnosisDraft{}, c.Err()
					}
					op := makeGroupOp(in.FocusPrompt, in)
					if strings.HasSuffix(mode, "new_invalid") && idx == 1 {
						op.OperationId = ""
					}
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           "r5_" + mode + "_" + in.FocusPrompt,
						Headline:            "Organize " + in.FocusPrompt,
						Summary:             "Group " + in.FocusPrompt,
						Operations:          []httpapi.CrewProposedOperation{op},
						ModelUsed:           "controlled-r5-model",
					}, nil
				},
			}

			svcA := crew.New(pool, nil, diag, nil)
			svcs := []*crew.Service{svcA, svcA}
			if strings.HasPrefix(mode, "split") {
				svcs[1] = crew.New(pool, nil, diag, nil)
			}

			results := []chan error{make(chan error, 1), make(chan error, 1)}
			for i, label := range []string{"old", "new"} {
				lbl := label
				idx := i
				go func() {
					_, err := svcs[idx].DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
						FocusPrompt: &lbl,
					})
					results[idx] <- err
				}()
				select {
				case <-entered[idx]:
				case <-ctx.Done():
					t.Fatalf("timed out waiting for request %s", lbl)
				}
			}

			order := []int{0, 1}
			if strings.Contains(mode, "new_") {
				order = []int{1, 0}
			}
			var errs [2]error
			for _, idx := range order {
				close(release[idx])
				select {
				case errs[idx] = <-results[idx]:
				case <-ctx.Done():
					t.Fatalf("timed out waiting for completion idx=%d", idx)
				}
			}

			var headline string
			if err := pool.QueryRow(ctx, `
				SELECT payload_json->>'headline'
				FROM crew_suggestions
				WHERE tenant_id = $1 AND owner_actor_id = 'actor_acme_alice' AND status = 'proposed'
			`, acmeTenant).Scan(&headline); err != nil {
				t.Fatalf("query active proposed headline: %v", err)
			}

			if strings.HasSuffix(mode, "new_invalid") {
				if !errors.Is(errs[1], crew.ErrInvalidModelOutput) || errs[0] != nil || !strings.Contains(headline, "old") {
					t.Fatalf("invalid newer request must not block valid older request: old=%v new=%v active=%q", errs[0], errs[1], headline)
				}
				return
			}
			if errs[1] != nil || !strings.Contains(headline, "new") {
				t.Fatalf("newer request must win and be retained: old=%v new=%v active=%q", errs[0], errs[1], headline)
			}
			if order[0] == 1 && !errors.Is(errs[0], crew.ErrSuggestionStale) {
				t.Fatalf("late older request must fail ErrSuggestionStale, got %v", errs[0])
			}
			if order[0] == 0 && errs[0] != nil {
				t.Fatalf("earlier request finishing before newer request should succeed, got %v", errs[0])
			}
		})
	}

	t.Run("sequential_cross_instance_cross_owner_and_legacy_rows", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()

		// 1. Insert a legacy suggestion row WITHOUT diagnosis_request_token in payload_json.
		legacyPayload, _ := json.Marshal(map[string]any{
			"headline":   "Legacy proposal",
			"summary":    "Pre-token proposal",
			"operations": []any{},
		})
		if _, err := pool.Exec(ctx, `
			INSERT INTO crew_suggestions (
				id, tenant_id, owner_actor_id, origin, status, verdict,
				template_lens, recommended_template, focus_areas, matter_key,
				evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at
			) VALUES (
				'csug_r5_legacy', $1, 'actor_acme_alice', 'manual', 'proposed', 'propose',
				'auto', 'expert_panel', ARRAY[]::text[], 'legacy_matter',
				'legacy_fp', 1, 'legacy-model', $2::jsonb, NOW() + INTERVAL '24 hours'
			)
		`, acmeTenant, string(legacyPayload)); err != nil {
			t.Fatalf("insert legacy suggestion: %v", err)
		}

		// 2. Two independent instances run sequential diagnoses on Alice -> both succeed and supersede legacy.
		seqDiag := ctxScriptedCrewDiagnoser{
			fn: func(_ context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           "r5_seq_" + in.FocusPrompt,
					Headline:            "Seq " + in.FocusPrompt,
					Summary:             "Seq " + in.FocusPrompt,
					Operations:          []httpapi.CrewProposedOperation{makeGroupOp(in.FocusPrompt, in)},
					ModelUsed:           "controlled-r5-model",
				}, nil
			},
		}
		svc1 := crew.New(pool, nil, seqDiag, nil)
		svc2 := crew.New(pool, nil, seqDiag, nil)
		p1, p2 := "seq_one", "seq_two"
		r1, err := svc1.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{FocusPrompt: &p1})
		if err != nil {
			t.Fatalf("sequential diagnose 1 after legacy row failed: %v", err)
		}
		r2, err := svc2.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{FocusPrompt: &p2})
		if err != nil {
			t.Fatalf("sequential diagnose 2 on second instance failed: %v", err)
		}
		var stLegacy, stR1, stR2 string
		if err := pool.QueryRow(ctx, `SELECT status FROM crew_suggestions WHERE id='csug_r5_legacy'`).Scan(&stLegacy); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT status FROM crew_suggestions WHERE id=$1`, r1.Suggestion.Id).Scan(&stR1); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT status FROM crew_suggestions WHERE id=$1`, r2.Suggestion.Id).Scan(&stR2); err != nil {
			t.Fatal(err)
		}
		if stLegacy != "superseded" || stR1 != "superseded" || stR2 != "proposed" {
			t.Fatalf("expected legacy=superseded r1=superseded r2=proposed, got %s %s %s", stLegacy, stR1, stR2)
		}

		// 3. Different owner (Bob) completing concurrently on svc2 MUST NOT block Alice's earlier in-flight diagnosis on svc1.
		seedPeerHumanActor(t, pool)
		aliceEntered := make(chan struct{})
		aliceRelease := make(chan struct{})
		isoDiag := ctxScriptedCrewDiagnoser{
			fn: func(c context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				if in.OwnerActorID == "actor_acme_alice" {
					close(aliceEntered)
					select {
					case <-aliceRelease:
					case <-c.Done():
						return crew.DiagnosisDraft{}, c.Err()
					}
					return crew.DiagnosisDraft{
						Verdict:             httpapi.CrewVerdictPropose,
						RecommendedTemplate: tpl,
						MatterKey:           "r5_iso_alice",
						Headline:            "Alice isolated",
						Summary:             "Alice isolated",
						Operations:          []httpapi.CrewProposedOperation{makeGroupOp("AliceIso", in)},
						ModelUsed:           "controlled-r5-model",
					}, nil
				}
				opBob := httpapi.CrewProposedOperation{
					OperationId: "op_grp_bob", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
					TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "BobIso",
					BeforeSummary: "None", AfterSummary: "Group BobIso",
					ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
					Payload: httpapi.CrewOperationPayload{
						GroupKey: ptrStr("r5_bob_grp"), GroupName: ptrStr("BobIso"),
						TemplateKind: &tpl, PurposeSlot: &slot,
					},
				}
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           "r5_iso_bob",
					Headline:            "Bob isolated",
					Summary:             "Bob isolated",
					Operations:          []httpapi.CrewProposedOperation{opBob},
					ModelUsed:           "controlled-r5-model",
				}, nil
			},
		}
		isoSvc1 := crew.New(pool, nil, isoDiag, nil)
		isoSvc2 := crew.New(pool, nil, isoDiag, nil)
		alicePrompt, bobPrompt := "alice_iso", "bob_iso"
		aliceDone := make(chan error, 1)
		go func() {
			_, err := isoSvc1.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{FocusPrompt: &alicePrompt})
			aliceDone <- err
		}()
		<-aliceEntered
		if _, err := isoSvc2.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_bob", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{FocusPrompt: &bobPrompt}); err != nil {
			t.Fatalf("bob diagnose failed: %v", err)
		}
		close(aliceRelease)
		if err := <-aliceDone; err != nil {
			t.Fatalf("bob committing concurrently on another instance must NOT fail alice's diagnosis, got %v", err)
		}
	})
}

// TestCrewReviewR5_UpsertScenarioTargetActorIdOverrideSemantics verifies that inapplicable
// target_actor_id overrides on upsert_scenario and upsert_group fail closed 400 with zero writes,
// while dedicated entry_agent_actor_id and explicitly linked target==entry overrides stay valid.
func TestCrewReviewR5_UpsertScenarioTargetActorIdOverrideSemantics(t *testing.T) {
	allowParallelIntegrationTest(t)

	var alphaID, betaID, gammaID string
	var linkedTarget bool
	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	diag := &scriptedCrewDiagnoser{
		handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			evIDs := firstEvidenceIDs(in)
			scOp := httpapi.CrewProposedOperation{
				OperationId: "op_sc", Kind: httpapi.CrewOpUpsertScenario, TemplateLens: tpl,
				TargetKind: httpapi.CrewOpTargetScenario, TargetLabel: "Plan",
				BeforeSummary: "None", AfterSummary: "Alpha enters Plan.",
				ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
				Payload: httpapi.CrewOperationPayload{
					ScenarioKey: ptrStr("r5_sc"), ScenarioName: ptrStr("Plan"),
					TemplateKind: &tpl, EntryAgentActorId: ptrStr(alphaID),
				},
			}
			if linkedTarget {
				scOp.TargetActorId = ptrStr(alphaID)
			}
			grpOp := httpapi.CrewProposedOperation{
				OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
				TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "Plan Group",
				BeforeSummary: "None", AfterSummary: "Group with Alpha.",
				ImpactScope: "New tasks only.", EvidenceIds: evIDs, Selectable: true,
				Payload: httpapi.CrewOperationPayload{
					GroupKey: ptrStr("r5_grp"), GroupName: ptrStr("Plan Group"),
					TemplateKind: &tpl, PurposeSlot: &slot,
					MemberActorIds: &[]string{alphaID},
				},
			}
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("r5_ov_%d", call),
				Headline:            "Plan setup",
				Summary:             "Create plan scenario and group.",
				Operations:          []httpapi.CrewProposedOperation{grpOp, scOp},
				ModelUsed:           "controlled-r5-model",
			}, nil
		},
	}

	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
	alice := env.login("alice", alicePassword)
	alphaID = createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r5ov-a").Actor.ID
	betaID = createTestHelper(t, env, alice, "Beta", "B", "Only test.", "r5ov-b").Actor.ID
	gammaID = createTestHelper(t, env, alice, "Gamma", "C", "Only test.", "r5ov-c").Actor.ID
	base := "/v0/tenants/" + acmeTenant + "/crew/"

	// 1. Standard unlinked upsert_scenario & upsert_group: target_actor_id override MUST fail 400 with 0 writes.
	stD, _, bodyD := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Plan"}, "")
	if stD != http.StatusOK {
		t.Fatalf("diagnose status=%d body=%s", stD, bodyD)
	}
	var dResp httpapi.CrewDiagnoseResponse
	decode(t, bodyD, &dResp)

	for _, badCase := range []struct {
		name string
		opID string
		ov   []map[string]any
	}{
		{name: "scenario_target_only", opID: "op_sc", ov: []map[string]any{{"operation_id": "op_sc", "target_actor_id": betaID}}},
		{name: "group_target_only", opID: "op_grp", ov: []map[string]any{{"operation_id": "op_grp", "target_actor_id": betaID}}},
	} {
		stDry, _, dryB := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
			"suggestion_id": dResp.Suggestion.Id, "selected_operation_ids": []string{badCase.opID},
			"operation_overrides": badCase.ov, "sample_request": "Plan",
		}, "")
		stAp, _, apB := env.request(alice, http.MethodPost, base+"suggestions/"+dResp.Suggestion.Id+"/apply", map[string]any{
			"expected_crew_version": dResp.CrewStateVersion, "selected_operation_ids": []string{badCase.opID},
			"operation_overrides": badCase.ov,
		}, "r5ov-bad-"+badCase.name)
		if stDry != http.StatusBadRequest || !strings.Contains(string(dryB), badCase.opID) {
			t.Fatalf("%s dry-run want 400 naming %s, got %d body=%s", badCase.name, badCase.opID, stDry, dryB)
		}
		if stAp != http.StatusBadRequest || !strings.Contains(string(apB), badCase.opID) {
			t.Fatalf("%s apply want 400 naming %s, got %d body=%s", badCase.name, badCase.opID, stAp, apB)
		}
	}
	var writes int
	if err := pool.QueryRow(t.Context(), `
		SELECT (SELECT count(*) FROM crew_scenarios)
		     + (SELECT count(*) FROM crew_groups)
		     + (SELECT count(*) FROM crew_revisions)
		     + (SELECT count(*) FROM crew_owner_states WHERE state_version <> 1)
	`).Scan(&writes); err != nil || writes != 0 {
		t.Fatalf("rejected overrides must write 0 rows, err=%v writes=%d", err, writes)
	}

	// Dedicated entry_agent_actor_id override on unlinked upsert_scenario succeeds 200 in dry-run & apply!
	entryOv := []map[string]any{{"operation_id": "op_sc", "entry_agent_actor_id": betaID}}
	stDryOk, _, dryOkB := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": dResp.Suggestion.Id, "selected_operation_ids": []string{"op_sc"},
		"operation_overrides": entryOv, "sample_request": "Plan",
	}, "")
	if stDryOk != http.StatusOK || !strings.Contains(string(dryOkB), "Beta") {
		t.Fatalf("dedicated entry_agent_actor_id dry-run failed: %d body=%s", stDryOk, dryOkB)
	}
	stApOk, _, apOkB := env.request(alice, http.MethodPost, base+"suggestions/"+dResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": dResp.CrewStateVersion, "selected_operation_ids": []string{"op_sc"},
		"operation_overrides": entryOv,
	}, "r5ov-entry-ok")
	if stApOk != http.StatusOK {
		t.Fatalf("dedicated entry_agent_actor_id apply failed: %d body=%s", stApOk, apOkB)
	}
	var apOk httpapi.CrewApplyResponse
	decode(t, apOkB, &apOk)
	if len(apOk.Scenarios) != 1 || apOk.Scenarios[0].EntryAgentActorId != betaID {
		t.Fatalf("expected entry Beta, got %+v", apOk.Scenarios)
	}

	// 2. Explicitly linked upsert_scenario (target_actor_id == entry_agent_actor_id == Alpha):
	//    conflicting target+entry -> 400 (0 writes); agreeing target+entry -> 200; linked target-only -> 200!
	linkedTarget = true
	stD2, _, bodyD2 := env.request(alice, http.MethodPost, base+"diagnose", map[string]any{"focus_prompt": "Linked plan"}, "")
	if stD2 != http.StatusOK {
		t.Fatalf("linked diagnose status=%d body=%s", stD2, bodyD2)
	}
	var d2 httpapi.CrewDiagnoseResponse
	decode(t, bodyD2, &d2)

	conflictOv := []map[string]any{{"operation_id": "op_sc", "target_actor_id": betaID, "entry_agent_actor_id": gammaID}}
	stDryConf, _, dryConfB := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": d2.Suggestion.Id, "selected_operation_ids": []string{"op_sc"},
		"operation_overrides": conflictOv, "sample_request": "Plan",
	}, "")
	stApConf, _, apConfB := env.request(alice, http.MethodPost, base+"suggestions/"+d2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": d2.CrewStateVersion, "selected_operation_ids": []string{"op_sc"},
		"operation_overrides": conflictOv,
	}, "r5ov-linked-conflict")
	if stDryConf != http.StatusBadRequest || stApConf != http.StatusBadRequest {
		t.Fatalf("conflicting target+entry on linked scenario must fail 400, got dry=%d (%s) apply=%d (%s)", stDryConf, dryConfB, stApConf, apConfB)
	}

	linkedOnlyOv := []map[string]any{{"operation_id": "op_sc", "target_actor_id": gammaID}}
	stDryLinked, _, dryLinkedB := env.request(alice, http.MethodPost, base+"dry-run", map[string]any{
		"suggestion_id": d2.Suggestion.Id, "selected_operation_ids": []string{"op_sc"},
		"operation_overrides": linkedOnlyOv, "sample_request": "Plan",
	}, "")
	if stDryLinked != http.StatusOK || !strings.Contains(string(dryLinkedB), "Gamma") {
		t.Fatalf("linked target_actor_id dry-run failed: %d body=%s", stDryLinked, dryLinkedB)
	}
	stApLinked, _, apLinkedB := env.request(alice, http.MethodPost, base+"suggestions/"+d2.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version": d2.CrewStateVersion, "selected_operation_ids": []string{"op_sc"},
		"operation_overrides": linkedOnlyOv,
	}, "r5ov-linked-apply")
	if stApLinked != http.StatusOK {
		t.Fatalf("linked target_actor_id apply failed: %d body=%s", stApLinked, apLinkedB)
	}
	var apLinked httpapi.CrewApplyResponse
	decode(t, apLinkedB, &apLinked)
	if len(apLinked.Scenarios) != 1 || apLinked.Scenarios[0].EntryAgentActorId != gammaID {
		t.Fatalf("linked target_actor_id apply must set entry Gamma, got %+v", apLinked.Scenarios)
	}
}

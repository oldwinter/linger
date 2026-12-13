package integration_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// TestCrewReviewR8_ProactiveWindowBoundaryAndClockAlignment verifies that proactive evidence
// extraction uses the post-allocation database wall-clock snapshot time (not a pre-wait
// timestamp captured before AllocateCrewDiagnosisToken and not a monotonic sequence clock
// that may lead wall clock after logical restore):
//   - when request A waits across a 28-day task expiration boundary while B completes
//     no_change_needed or propose (single and split pools), A must neither write back
//     the expired evidence fingerprint nor emit a stale proposal;
//   - when B fails across that boundary, A must evaluate only the post-boundary non-expired
//     evidence rather than the expired pre-wait snapshot;
//   - when crew_owner_states.updated_at leads wall clock after logical restore, real recent
//     evidence is still retained (db_now, not updated_at) while sequence ordering remains monotonic;
//   - deterministic SetClock rolling same-count new batches continue to re-evaluate cleanly
//     while unchanged batches remain deduplicated.
func TestCrewReviewR8_ProactiveWindowBoundaryAndClockAlignment(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateMixed
	slot := httpapi.CrewGroupSlotOngoingHelp

	type boundaryCase struct {
		name  string
		split bool
		mode  string // "new_no_change", "new_propose", "new_fails"
	}
	cases := []boundaryCase{
		{name: "single_new_no_change", split: false, mode: "new_no_change"},
		{name: "single_new_propose", split: false, mode: "new_propose"},
		{name: "single_new_fails", split: false, mode: "new_fails"},
		{name: "split_new_no_change", split: true, mode: "new_no_change"},
		{name: "split_new_propose", split: true, mode: "new_propose"},
		{name: "split_new_fails", split: true, mode: "new_fails"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
			defer cancel()

			env, pool := newConnectedAnotherMeEnv(t, nil)
			alice := env.login("alice", alicePassword)
			a := createTestHelper(t, env, alice, "Alpha", "Synthetic A", "Only test.", "r8-bnd-a")
			b := createTestHelper(t, env, alice, "Beta", "Synthetic B", "Only test.", "r8-bnd-b")

			seedWorkItemWithReassignment(t, pool, "wi_r8_old", "Expiring evidence", a.Actor.ID, b.Actor.ID)
			seedWorkItemWithReassignment(t, pool, "wi_r8_keep", "Current evidence", b.Actor.ID, a.Actor.ID)

			// Place wi_r8_old ~550ms from rolling out of the 28-day evidence window on real DB wall clock.
			var dbNow time.Time
			if err := pool.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&dbNow); err != nil {
				t.Fatalf("read db clock: %v", err)
			}
			expireAt := dbNow.UTC().Add(550 * time.Millisecond)
			oldCreated := expireAt.Add(-28 * 24 * time.Hour)
			oldUpdated := oldCreated.Add(2 * time.Hour)
			if _, err := pool.Exec(ctx, `UPDATE work_items SET created_at=$1, updated_at=$2 WHERE id='wi_r8_old'`, oldCreated, oldUpdated); err != nil {
				t.Fatalf("age wi_r8_old: %v", err)
			}
			if _, err := pool.Exec(ctx, `UPDATE work_item_assignments SET assigned_at=$1 WHERE work_item_id='wi_r8_old'`, oldUpdated); err != nil {
				t.Fatalf("age wi_r8_old assignment: %v", err)
			}
			if _, err := pool.Exec(ctx, `
				UPDATE work_item_activities
				SET occurred_at = $1::timestamptz - CASE WHEN kind = 'assignment_removed' THEN interval '1 minute' ELSE interval '0' END
				WHERE work_item_id = 'wi_r8_old'
			`, oldUpdated); err != nil {
				t.Fatalf("age wi_r8_old activities: %v", err)
			}

			beforeBundle, err := crew.ExtractEvidence(ctx, store.New(pool), acmeTenant, "actor_acme_alice", crew.DefaultWindowDays, dbNow.UTC())
			if err != nil || beforeBundle.BaselineMetrics.ComparableTaskCount != 2 {
				t.Fatalf("expected 2 tasks before boundary, got err=%v metrics=%+v", err, beforeBundle.BaselineMetrics)
			}

			amID, amRoom := lookupAnotherMeMgmtAndRoom(t, pool)
			gate := &r7QueryPauseTracer{
				matchSubstr: []string{"name: AllocateCrewDiagnosisToken"},
				entered:     make(chan struct{}),
				release:     make(chan struct{}),
			}
			cfg := pool.Config().Copy()
			cfg.ConnConfig.Tracer = gate
			tracedPool, err := pgxpool.NewWithConfig(ctx, cfg)
			if err != nil {
				t.Fatalf("open traced pool: %v", err)
			}
			defer tracedPool.Close()

			var fpOldDiag, fpNewDiag string
			diag := ctxScriptedCrewDiagnoser{
				fn: func(c context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
					isOld := c.Value(r7TraceGateKey(1)) != nil
					matter := "fresh_r8"
					if isOld {
						fpOldDiag = in.Evidence.EvidenceFingerprint
						matter = "delayed_r8"
					} else {
						fpNewDiag = in.Evidence.EvidenceFingerprint
						if tc.mode == "new_fails" {
							return crew.DiagnosisDraft{}, errors.New("simulated transient model error")
						}
					}
					op := httpapi.CrewProposedOperation{
						OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: matter,
						BeforeSummary: "None", AfterSummary: "Group helpers",
						ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("r8_bnd_grp"), GroupName: ptrStr(matter),
							TemplateKind: &tpl, PurposeSlot: &slot,
							MemberActorIds: &[]string{a.Actor.ID},
						},
					}
					draft := crew.DiagnosisDraft{
						Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
						MatterKey: matter, Headline: "Controlled check", Summary: "Controlled evidence",
						Operations: []httpapi.CrewProposedOperation{op}, ModelUsed: "controlled-r8-model",
					}
					if !isOld && tc.mode == "new_no_change" {
						draft.Verdict = httpapi.CrewVerdictNoChangeNeeded
						draft.Operations = nil
					}
					return draft, nil
				},
			}

			svcOld := crew.New(tracedPool, nil, diag, nil)
			svcNew := svcOld
			if tc.split {
				svcNew = crew.New(pool, nil, diag, nil)
			}

			type proOut struct {
				resp internalapi.ProactiveCrewCheckResponse
				err  error
			}
			oldCh := make(chan proOut, 1)
			go func() {
				r, e := svcOld.CheckProactiveCrew(context.WithValue(ctx, r7TraceGateKey(1), true), amID, amRoom)
				oldCh <- proOut{r, e}
			}()

			select {
			case <-gate.entered:
			case <-ctx.Done():
				t.Fatal("request A did not pause before AllocateCrewDiagnosisToken")
			}

			// Wait until DB wall clock crosses expireAt so wi_r8_old leaves the 28-day window.
			for {
				var curDB time.Time
				if err := pool.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&curDB); err != nil {
					t.Fatalf("poll db clock: %v", err)
				}
				if curDB.After(expireAt.Add(25 * time.Millisecond)) {
					break
				}
				time.Sleep(25 * time.Millisecond)
			}

			var afterNow time.Time
			if err := pool.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&afterNow); err != nil {
				t.Fatalf("read post-boundary db clock: %v", err)
			}
			afterBundle, err := crew.ExtractEvidence(ctx, store.New(pool), acmeTenant, "actor_acme_alice", crew.DefaultWindowDays, afterNow.UTC())
			if err != nil || afterBundle.BaselineMetrics.ComparableTaskCount != 1 {
				t.Fatalf("expected 1 task after boundary, got err=%v metrics=%+v", err, afterBundle.BaselineMetrics)
			}

			newResp, err := svcNew.CheckProactiveCrew(ctx, amID, amRoom)
			if err != nil {
				t.Fatalf("request B error: %v", err)
			}
			close(gate.release)
			oldOut := <-oldCh
			if oldOut.err != nil {
				t.Fatalf("request A error: %v", oldOut.err)
			}

			var finalFP, activeMatter string
			if err := pool.QueryRow(ctx, `
				SELECT last_evaluated_evidence_fingerprint,
				       coalesce((SELECT matter_key FROM crew_suggestions WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice' AND status='proposed' LIMIT 1), 'none')
				FROM crew_owner_states
				WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice'
			`, acmeTenant).Scan(&finalFP, &activeMatter); err != nil {
				t.Fatalf("query final proactive state: %v", err)
			}

			if fpNewDiag != afterBundle.EvidenceFingerprint {
				t.Fatalf("request B did not evaluate post-boundary evidence: got=%q want=%q", fpNewDiag, afterBundle.EvidenceFingerprint)
			}
			switch tc.mode {
			case "new_no_change":
				if newResp.Action != internalapi.ProactiveCrewCheckNoChangeNeeded {
					t.Fatalf("expected B=no_change_needed, got %+v", newResp)
				}
				if oldOut.resp.Action != internalapi.ProactiveCrewCheckUnchanged || fpOldDiag != "" ||
					finalFP != afterBundle.EvidenceFingerprint || activeMatter != "none" {
					t.Fatalf("request A wrote back expired pre-boundary snapshot after B no_change_needed: A=%+v fpOld=%q finalFP=%q wantFP=%q active=%q",
						oldOut.resp, fpOldDiag, finalFP, afterBundle.EvidenceFingerprint, activeMatter)
				}
			case "new_propose":
				if newResp.Action != internalapi.ProactiveCrewCheckProposed {
					t.Fatalf("expected B=proposed, got %+v", newResp)
				}
				if oldOut.resp.Action != internalapi.ProactiveCrewCheckUnchanged || fpOldDiag != "" ||
					finalFP != afterBundle.EvidenceFingerprint || activeMatter != "fresh_r8" {
					t.Fatalf("request A displaced B proposal across boundary: A=%+v fpOld=%q finalFP=%q active=%q",
						oldOut.resp, fpOldDiag, finalFP, activeMatter)
				}
			case "new_fails":
				if newResp.Action != internalapi.ProactiveCrewCheckUnavailable {
					t.Fatalf("expected B=unavailable on failure, got %+v", newResp)
				}
				if oldOut.resp.Action != internalapi.ProactiveCrewCheckProposed ||
					fpOldDiag != afterBundle.EvidenceFingerprint || finalFP != afterBundle.EvidenceFingerprint ||
					activeMatter != "delayed_r8" {
					t.Fatalf("when B fails across boundary, A must evaluate and persist current non-expired evidence only: A=%+v fpOld=%q want=%q finalFP=%q active=%q",
						oldOut.resp, fpOldDiag, afterBundle.EvidenceFingerprint, finalFP, activeMatter)
				}
			}
		})
	}

	// Verify restored monotonic sequence clock leading wall clock by 30 days never expires valid recent evidence.
	t.Run("sequence_clock_ahead_of_wall_clock_preserves_recent_evidence", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()

		env, pool := newConnectedAnotherMeEnv(t, nil)
		alice := env.login("alice", alicePassword)
		a := createTestHelper(t, env, alice, "Alpha", "Synthetic A", "Only test.", "r8-lead-a")
		b := createTestHelper(t, env, alice, "Beta", "Synthetic B", "Only test.", "r8-lead-b")
		seedWorkItemWithReassignment(t, pool, "wi_r8_recent", "Recent family schedule", a.Actor.ID, b.Actor.ID)
		amID, amRoom := lookupAnotherMeMgmtAndRoom(t, pool)

		if _, err := pool.Exec(ctx, `
			INSERT INTO crew_owner_states (tenant_id, owner_actor_id, updated_at)
			VALUES ($1, 'actor_acme_alice', clock_timestamp() + interval '30 days')
			ON CONFLICT (tenant_id, owner_actor_id)
			DO UPDATE SET updated_at = clock_timestamp() + interval '30 days'
		`, acmeTenant); err != nil {
			t.Fatalf("seed future updated_at: %v", err)
		}

		var seenTasks int
		diag := ctxScriptedCrewDiagnoser{
			fn: func(_ context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				seenTasks = in.Evidence.BaselineMetrics.ComparableTaskCount
				op := httpapi.CrewProposedOperation{
					OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
					TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: "LeadGroup",
					BeforeSummary: "None", AfterSummary: "Group helpers",
					ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
					Payload: httpapi.CrewOperationPayload{
						GroupKey: ptrStr("r8_lead_grp"), GroupName: ptrStr("LeadGroup"),
						TemplateKind: &tpl, PurposeSlot: &slot,
						MemberActorIds: &[]string{a.Actor.ID, b.Actor.ID},
					},
				}
				return crew.DiagnosisDraft{
					Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
					MatterKey: "lead_ok", Headline: "Lead OK", Summary: "Lead OK",
					Operations: []httpapi.CrewProposedOperation{op}, ModelUsed: "controlled-r8-model",
				}, nil
			},
		}
		svc := crew.New(pool, nil, diag, nil)
		proResp, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
		if err != nil || proResp.Action != internalapi.ProactiveCrewCheckProposed || seenTasks != 1 {
			t.Fatalf("proactive check must use DB wall clock rather than future updated_at: resp=%+v err=%v seenTasks=%d", proResp, err, seenTasks)
		}
		seenTasks = 0
		if _, err := svc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{}); err != nil || seenTasks != 1 {
			t.Fatalf("manual diagnosis must use DB wall clock rather than future updated_at: err=%v seenTasks=%d", err, seenTasks)
		}
	})

	// Verify SetClock rolling same-count new batch still re-evaluates while unchanged batch stays deduplicated.
	t.Run("setclock_rolling_same_count_new_batch", func(t *testing.T) {
		ctx := t.Context()
		env, pool := newConnectedAnotherMeEnv(t, nil)
		alice := env.login("alice", alicePassword)
		a := createTestHelper(t, env, alice, "Alpha", "Synthetic A", "Only test.", "r8-roll-a")
		b := createTestHelper(t, env, alice, "Beta", "Synthetic B", "Only test.", "r8-roll-b")
		amID, amRoom := lookupAnotherMeMgmtAndRoom(t, pool)

		calls := 0
		diag := ctxScriptedCrewDiagnoser{
			fn: func(_ context.Context, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
				calls++
				return crew.DiagnosisDraft{
					Verdict: httpapi.CrewVerdictNoChangeNeeded, RecommendedTemplate: tpl,
					MatterKey: fmt.Sprintf("r8_roll_%d", calls), Headline: "Good setup", Summary: "Good setup",
					ModelUsed: "controlled-r8-model",
				}, nil
			},
		}
		svc := crew.New(pool, nil, diag, nil)
		mockNow := time.Now().UTC()
		svc.SetClock(func() time.Time { return mockNow })

		seedWorkItemWithReassignment(t, pool, "wi_r8_set1", "Batch one", a.Actor.ID, b.Actor.ID)
		r1, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
		if err != nil || r1.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || calls != 1 {
			t.Fatalf("first batch failed: resp=%+v err=%v calls=%d", r1, err, calls)
		}
		r2, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
		if err != nil || r2.Action != internalapi.ProactiveCrewCheckUnchanged || calls != 1 {
			t.Fatalf("unchanged batch must deduplicate: resp=%+v err=%v calls=%d", r2, err, calls)
		}
		seedWorkItemWithReassignment(t, pool, "wi_r8_set2", "Batch two", a.Actor.ID, b.Actor.ID)
		for _, q := range []string{
			"UPDATE work_items SET created_at = created_at + interval '27 days', updated_at = updated_at + interval '27 days' WHERE id='wi_r8_set2'",
			"UPDATE work_item_activities SET occurred_at = occurred_at + interval '27 days' WHERE work_item_id='wi_r8_set2'",
			"UPDATE work_item_assignments SET assigned_at = assigned_at + interval '27 days' WHERE work_item_id='wi_r8_set2'",
		} {
			if _, err := pool.Exec(ctx, q); err != nil {
				t.Fatalf("shift wi_r8_set2: %v", err)
			}
		}
		mockNow = mockNow.Add(27 * 24 * time.Hour)
		r3, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
		if err != nil || r3.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || calls != 2 {
			t.Fatalf("rolled same-count new batch must re-evaluate: resp=%+v err=%v calls=%d", r3, err, calls)
		}
		r4, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
		if err != nil || r4.Action != internalapi.ProactiveCrewCheckUnchanged || calls != 2 {
			t.Fatalf("repeat unchanged rolled batch must deduplicate: resp=%+v err=%v calls=%d", r4, err, calls)
		}
	})
}

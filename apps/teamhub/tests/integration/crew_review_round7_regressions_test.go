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

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type r7TraceGateKey int

type r7QueryPauseTracer struct {
	matchSubstr []string
	entered     chan struct{}
	release     chan struct{}
	once        sync.Once
}

func (g *r7QueryPauseTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if ctx.Value(r7TraceGateKey(1)) == nil {
		return ctx
	}
	for _, needle := range g.matchSubstr {
		if strings.Contains(data.SQL, needle) {
			g.once.Do(func() { close(g.entered) })
			select {
			case <-g.release:
			case <-ctx.Done():
			}
			break
		}
	}
	return ctx
}

func (g *r7QueryPauseTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// TestCrewReviewR7_ProactiveSnapshotLinearizability verifies that proactive ordering covers
// the evidence snapshot boundary (not only post-evidence model execution) across both single
// and split pools, so a delayed check paused before token allocation cannot overwrite a newer
// committed no_change_needed or propose evaluation with a stale snapshot or stale suggestion,
// while still allowing a valid earlier check to commit if a newer check fails.
func TestCrewReviewR7_ProactiveSnapshotLinearizability(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateMixed
	slot := httpapi.CrewGroupSlotOngoingHelp

	type testCase struct {
		name  string
		split bool
		mode  string // "new_no_change", "new_propose", "new_fails"
	}
	cases := []testCase{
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
			a := createTestHelper(t, env, alice, "Alpha", "Synthetic A", "Only test.", "r7-snap-a")
			b := createTestHelper(t, env, alice, "Beta", "Synthetic B", "Only test.", "r7-snap-b")
			seedWorkItemWithReassignment(t, pool, "wi_r7_snap_old", "Starting evidence", a.Actor.ID, b.Actor.ID)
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
					matter := "fresh_r7"
					if isOld {
						fpOldDiag = in.Evidence.EvidenceFingerprint
						matter = "stale_r7"
					} else {
						fpNewDiag = in.Evidence.EvidenceFingerprint
						if tc.mode == "new_fails" {
							return crew.DiagnosisDraft{}, errors.New("simulated transient model failure")
						}
					}
					op := httpapi.CrewProposedOperation{
						OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: matter,
						BeforeSummary: "None", AfterSummary: "Group helpers",
						ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("r7_snap_grp"), GroupName: ptrStr(matter),
							TemplateKind: &tpl, PurposeSlot: &slot,
							MemberActorIds: &[]string{a.Actor.ID},
						},
					}
					draft := crew.DiagnosisDraft{
						Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
						MatterKey: matter, Headline: "Controlled check", Summary: "Controlled evidence",
						Operations: []httpapi.CrewProposedOperation{op}, ModelUsed: "controlled-r7-model",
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
				resp, e := svcOld.CheckProactiveCrew(context.WithValue(ctx, r7TraceGateKey(1), true), amID, amRoom)
				oldCh <- proOut{resp, e}
			}()

			select {
			case <-gate.entered:
			case <-ctx.Done():
				t.Fatal("delayed proactive check did not pause before AllocateCrewDiagnosisToken")
			}

			seedWorkItemWithReassignment(t, pool, "wi_r7_snap_new", "Changed evidence", b.Actor.ID, a.Actor.ID)
			newResp, err := svcNew.CheckProactiveCrew(ctx, amID, amRoom)
			if err != nil {
				t.Fatalf("newer proactive check error: %v", err)
			}
			close(gate.release)
			oldOut := <-oldCh
			if oldOut.err != nil {
				t.Fatalf("delayed proactive check error: %v", oldOut.err)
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

			switch tc.mode {
			case "new_no_change":
				if newResp.Action != internalapi.ProactiveCrewCheckNoChangeNeeded {
					t.Fatalf("expected newer action no_change_needed, got %+v", newResp)
				}
				if finalFP != fpNewDiag || activeMatter == "stale_r7" || oldOut.resp.Action != internalapi.ProactiveCrewCheckUnchanged {
					t.Fatalf("delayed check overwrote newer no_change_needed evaluation: old=%+v fpOld=%q fpNew=%q finalFP=%q active=%q",
						oldOut.resp, fpOldDiag, fpNewDiag, finalFP, activeMatter)
				}
			case "new_propose":
				if newResp.Action != internalapi.ProactiveCrewCheckProposed {
					t.Fatalf("expected newer action proposed, got %+v", newResp)
				}
				if finalFP != fpNewDiag || activeMatter != "fresh_r7" || oldOut.resp.Action != internalapi.ProactiveCrewCheckUnchanged {
					t.Fatalf("delayed check overwrote newer proposal: old=%+v fpNew=%q finalFP=%q active=%q",
						oldOut.resp, fpNewDiag, finalFP, activeMatter)
				}
			case "new_fails":
				if newResp.Action != internalapi.ProactiveCrewCheckUnavailable {
					t.Fatalf("expected failing newer check unavailable, got %+v", newResp)
				}
				if oldOut.resp.Action != internalapi.ProactiveCrewCheckProposed || activeMatter != "stale_r7" || finalFP != fpNewDiag {
					t.Fatalf("when newer check fails, delayed check must succeed on current evidence: old=%+v finalFP=%q want=%q active=%q",
						oldOut.resp, finalFP, fpNewDiag, activeMatter)
				}
			}
		})
	}
}

// TestCrewReviewR7_RollingWindowNewTaskBatchChangesFingerprintWithoutPromptBloat verifies that
// when a 28-day rolling window swaps out prior task IDs for distinct new task IDs with identical
// helper pair, direction, and counts (both 1-task and 6-task batches), the aggregated evidence
// fingerprint changes so proactive evaluation does not skip the new batch, while unchanged batches
// stay deduplicated and compact wire evidence stays free of raw task IDs.
func TestCrewReviewR7_RollingWindowNewTaskBatchChangesFingerprintWithoutPromptBloat(t *testing.T) {
	allowParallelIntegrationTest(t)

	ctx := t.Context()
	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	a := createTestHelper(t, env, alice, "Alpha", "Synthetic A", "Only test.", "r7-roll-a")
	b := createTestHelper(t, env, alice, "Beta", "Synthetic B", "Only test.", "r7-roll-b")
	amID, amRoom := lookupAnotherMeMgmtAndRoom(t, pool)

	calls := 0
	diag := ctxScriptedCrewDiagnoser{
		fn: func(_ context.Context, _ crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			calls++
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictNoChangeNeeded,
				RecommendedTemplate: httpapi.CrewEffectiveTemplateMixed,
				MatterKey:           fmt.Sprintf("roll_confirm_%d", calls),
				Headline:            "Good setup",
				Summary:             "No change needed for current batch.",
				ModelUsed:           "controlled-r7-model",
			}, nil
		},
	}
	svc := crew.New(pool, nil, diag, nil)
	now := time.Now().UTC()
	svc.SetClock(func() time.Time { return now })

	fetch := func() crew.EvidenceBundle {
		t.Helper()
		bundle, err := crew.ExtractEvidence(ctx, store.New(pool), acmeTenant, "actor_acme_alice", crew.DefaultWindowDays, now)
		if err != nil {
			t.Fatalf("ExtractEvidence: %v", err)
		}
		return bundle
	}
	shiftWorkItem := func(id string, days int) {
		t.Helper()
		interval := fmt.Sprintf("%d days", days)
		for _, q := range []string{
			"UPDATE work_items SET created_at = created_at + $2::interval, updated_at = updated_at + $2::interval WHERE id = $1",
			"UPDATE work_item_activities SET occurred_at = occurred_at + $2::interval WHERE work_item_id = $1",
			"UPDATE work_item_assignments SET assigned_at = assigned_at + $2::interval WHERE work_item_id = $1",
		} {
			if _, err := pool.Exec(ctx, q, id, interval); err != nil {
				t.Fatalf("shift work item %s: %v", id, err)
			}
		}
	}

	// 1. Single-task rolling replacement with identical helper pair, direction, and 1/1 count.
	seedWorkItemWithReassignment(t, pool, "wi_r7_prior", "Family schedule", a.Actor.ID, b.Actor.ID)
	b1 := fetch()
	r1, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
	if err != nil || r1.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || calls != 1 {
		t.Fatalf("initial evaluation failed: resp=%+v err=%v calls=%d", r1, err, calls)
	}
	r2, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
	if err != nil || r2.Action != internalapi.ProactiveCrewCheckUnchanged || calls != 1 {
		t.Fatalf("unchanged batch must stay deduplicated: resp=%+v err=%v calls=%d", r2, err, calls)
	}

	seedWorkItemWithReassignment(t, pool, "wi_r7_later", "Work trip budget", a.Actor.ID, b.Actor.ID)
	shiftWorkItem("wi_r7_later", 27)
	now = now.Add(27 * 24 * time.Hour)
	b2 := fetch()
	if b1.EvidenceFingerprint == b2.EvidenceFingerprint {
		t.Fatalf("rolling new task batch must produce a distinct fingerprint: old=%q new=%q", b1.EvidenceFingerprint, b2.EvidenceFingerprint)
	}
	r3, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
	if err != nil || r3.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || calls != 2 {
		t.Fatalf("rolling new task batch must trigger re-evaluation: resp=%+v err=%v calls=%d", r3, err, calls)
	}
	// Repeat unchanged check on the new batch must still deduplicate.
	r4, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
	if err != nil || r4.Action != internalapi.ProactiveCrewCheckUnchanged || calls != 2 {
		t.Fatalf("repeat check on unchanged rolled batch must deduplicate: resp=%+v err=%v calls=%d", r4, err, calls)
	}

	// 2. Six-task rolling batch with IDENTICAL title ("Family schedule"), same helpers, same 5/6 counts.
	for i := 1; i <= 6; i++ {
		to := b.Actor.ID
		if i == 6 {
			to = ""
		}
		id := fmt.Sprintf("wi_r7_b1_%d", i)
		seedWorkItemWithReassignment(t, pool, id, "Family schedule", a.Actor.ID, to)
		shiftWorkItem(id, 55)
	}
	now = now.Add(28 * 24 * time.Hour) // +55d total: wi_r7_later expired, only b1_* in window
	six1 := fetch()
	if len(six1.Items) != 4 {
		t.Fatalf("expected 4 compact items for 6-task batch 1, got %d: %+v", len(six1.Items), six1.Items)
	}
	rawItems1, _ := json.Marshal(six1.Items)
	if strings.Contains(string(rawItems1), "wi_r7_b1_") {
		t.Fatalf("compact evidence items must NOT leak raw task IDs: %s", rawItems1)
	}
	r5, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
	if err != nil || r5.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || calls != 3 {
		t.Fatalf("6-task batch 1 evaluation failed: resp=%+v err=%v calls=%d", r5, err, calls)
	}

	for i := 1; i <= 6; i++ {
		to := b.Actor.ID
		if i == 6 {
			to = ""
		}
		id := fmt.Sprintf("wi_r7_b2_%d", i)
		seedWorkItemWithReassignment(t, pool, id, "Family schedule", a.Actor.ID, to)
		shiftWorkItem(id, 83)
	}
	now = now.Add(28 * 24 * time.Hour) // +83d total: b1_* expired, only b2_* in window
	six2 := fetch()
	if len(six2.Items) != 4 {
		t.Fatalf("expected 4 compact items for 6-task batch 2, got %d: %+v", len(six2.Items), six2.Items)
	}
	if six1.EvidenceFingerprint == six2.EvidenceFingerprint {
		t.Fatalf("same-title 6-task rolling batch with new task IDs must change fingerprint: %q", six2.EvidenceFingerprint)
	}
	r6, err := svc.CheckProactiveCrew(ctx, amID, amRoom)
	if err != nil || r6.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || calls != 4 {
		t.Fatalf("same-title 6-task batch 2 must trigger re-evaluation: resp=%+v err=%v calls=%d", r6, err, calls)
	}
}

// TestCrewReviewR7_AtomicTokenLegacyBoundaryAndVersionedSeqIsolation verifies:
// (1) DiagnoseForOwner allocates its monotonic token and reads the legacy-row baseline inside
//
//	one transaction holding the crew_owner_states row lock (sealing the gap tested by TestR7LegacyGap);
//
// (2) new-version writes use versioned diagnosis_owner_seq without polluting legacy
//
//	diagnosis_request_token (so sequential fallback to an older txid_current() binary is never blocked);
//
// (3) concurrent in-flight commits from BOTH untokenized legacy writers AND older txid_current()
//
//	writers cause an older new-version request to fail closed 409 CREW_SUGGESTION_STALE (0 writes)
//	while retaining the newer proposal, static legacy rows are superseded cleanly, and cross-owner
//	legacy commits remain isolated.
func TestCrewReviewR7_AtomicTokenLegacyBoundaryAndVersionedSeqIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()

	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	a := createTestHelper(t, env, alice, "Alpha", "Synthetic A", "Only test.", "r7-leg-a")
	tpl := httpapi.CrewEffectiveTemplateMixed
	slot := httpapi.CrewGroupSlotOngoingHelp

	makeOp := func(name string, in crew.DiagnosisInput) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: name,
			BeforeSummary: "None", AfterSummary: "Group",
			ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				GroupKey: ptrStr("r7_leg_grp"), GroupName: ptrStr(name),
				TemplateKind: &tpl, PurposeSlot: &slot,
				MemberActorIds: &[]string{a.Actor.ID},
			},
		}
	}
	insertExternalRow := func(tb testing.TB, id, ownerActorID, matterKey, groupName string, legacyTxID int64) {
		tb.Helper()
		payloadMap := map[string]any{
			"headline": "External " + groupName,
			"summary":  "External summary",
			"facts":    []any{}, "bottlenecks": []any{}, "evidence_items": []any{}, "out_of_scope_followups": []any{},
			"operations": []map[string]any{{
				"operation_id": "op_grp", "kind": "upsert_group", "template_lens": "mixed",
				"target_kind": "group", "target_label": groupName,
				"before_summary": "None", "after_summary": "Group", "impact_scope": "New tasks only.",
				"evidence_ids": []any{}, "selectable": true,
				"payload": map[string]any{
					"group_key": "r7_leg_grp", "group_name": groupName,
					"template_kind": "mixed", "purpose_slot": "ongoing_help",
					"member_actor_ids": []string{a.Actor.ID},
				},
			}},
		}
		if legacyTxID > 0 {
			payloadMap["diagnosis_request_token"] = legacyTxID
		}
		raw, _ := json.Marshal(payloadMap)
		if _, err := pool.Exec(ctx, `INSERT INTO crew_owner_states (tenant_id, owner_actor_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, acmeTenant, ownerActorID); err != nil {
			tb.Fatalf("ensure owner state %s: %v", ownerActorID, err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO crew_suggestions (
				id, tenant_id, owner_actor_id, origin, status, verdict, template_lens,
				recommended_template, focus_areas, matter_key, evidence_fingerprint,
				base_crew_version, model_used, payload_json, expires_at
			) VALUES (
				$1, $2, $3, 'manual', 'proposed', 'propose', 'auto',
				'mixed', '{}', $4, '',
				1, 'legacy-binary', $5::jsonb, NOW() + INTERVAL '24 hours'
			)
		`, id, acmeTenant, ownerActorID, matterKey, string(raw)); err != nil {
			tb.Fatalf("insert external legacy row %s: %v", id, err)
		}
	}

	// 1. Prove token allocation + legacy baseline snapshot execute atomically under the same
	//    crew_owner_states FOR UPDATE lock (so no concurrent writer can commit in between).
	gapGate := &r7QueryPauseTracer{
		matchSubstr: []string{"name: ListLegacyManualSuggestionIDs", "name: ListUntokenizedManualSuggestionIDs"},
		entered:     make(chan struct{}),
		release:     make(chan struct{}),
	}
	cfg := pool.Config().Copy()
	cfg.ConnConfig.Tracer = gapGate
	tracedPool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("open traced pool: %v", err)
	}
	defer tracedPool.Close()

	simpleDiag := ctxScriptedCrewDiagnoser{
		fn: func(_ context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
				MatterKey: "r7_atom", Headline: "Atomic check", Summary: "Atomic check",
				Operations: []httpapi.CrewProposedOperation{makeOp("AtomicGroup", in)},
				ModelUsed:  "controlled-r7-model",
			}, nil
		},
	}
	atomCh := make(chan error, 1)
	go func() {
		_, e := crew.New(tracedPool, nil, simpleDiag, nil).DiagnoseForOwner(
			context.WithValue(ctx, r7TraceGateKey(1), true),
			acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual,
			httpapi.CrewDiagnoseRequest{FocusPrompt: ptrStr("atomic check")},
		)
		atomCh <- e
	}()
	select {
	case <-gapGate.entered:
	case <-ctx.Done():
		t.Fatal("DiagnoseForOwner did not reach legacy baseline query")
	}
	probeTx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin lock probe tx: %v", err)
	}
	var lockedVer int64
	lockErr := probeTx.QueryRow(ctx, `
		SELECT state_version FROM crew_owner_states
		WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice'
		FOR UPDATE NOWAIT
	`, acmeTenant).Scan(&lockedVer)
	_ = probeTx.Rollback(ctx)
	close(gapGate.release)
	if err := <-atomCh; err != nil {
		t.Fatalf("atomic DiagnoseForOwner failed: %v", err)
	}
	var pgErr *pgconn.PgError
	if !errors.As(lockErr, &pgErr) || pgErr.Code != "55P03" {
		t.Fatalf("expected crew_owner_states to remain locked (55P03) across token allocation and legacy baseline read, got err=%v", lockErr)
	}

	// 2. Verify new-version writes diagnosis_owner_seq and NEVER pollutes legacy diagnosis_request_token
	//    (so sequential fallback to an older txid_current() binary reading max(diagnosis_request_token) sees 0).
	var hasV2Seq, hasLegacyTok bool
	var maxLegacyTok int64
	if err := pool.QueryRow(ctx, `
		SELECT payload_json ? 'diagnosis_owner_seq',
		       payload_json ? 'diagnosis_request_token',
		       coalesce(max(CASE WHEN (payload_json ->> 'diagnosis_request_token') ~ '^[0-9]+$' THEN (payload_json ->> 'diagnosis_request_token')::bigint ELSE 0 END), 0)
		FROM crew_suggestions
		WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice' AND status='proposed'
		GROUP BY payload_json
	`, acmeTenant).Scan(&hasV2Seq, &hasLegacyTok, &maxLegacyTok); err != nil {
		t.Fatalf("inspect new-version token fields: %v", err)
	}
	if !hasV2Seq || hasLegacyTok || maxLegacyTok != 0 {
		t.Fatalf("new-version suggestion must use diagnosis_owner_seq without writing diagnosis_request_token: v2=%v legacy=%v maxLegacy=%d",
			hasV2Seq, hasLegacyTok, maxLegacyTok)
	}

	// 3. Concurrent in-flight commit from BOTH untokenized (legacyTxID=0) AND older txid_current()
	//    (legacyTxID=20593) writers must cause an older in-flight new-version request to fail closed
	//    with 409 CREW_SUGGESTION_STALE (0 writes) and retain the newer proposal, while subsequent
	//    sequential new-version diagnosis supersedes static legacy rows cleanly.
	for _, tc := range []struct {
		name       string
		id         string
		matterKey  string
		legacyTxID int64
	}{
		{name: "inflight_untokenized_legacy", id: "csug_r7_ext_untok", matterKey: "ext_untok", legacyTxID: 0},
		{name: "inflight_txid_parent", id: "csug_r7_ext_txid", matterKey: "ext_txid", legacyTxID: 20593},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entered := make(chan struct{})
			release := make(chan struct{})
			slowDiag := ctxScriptedCrewDiagnoser{
				fn: func(c context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
					close(entered)
					select {
					case <-release:
					case <-c.Done():
						return crew.DiagnosisDraft{}, c.Err()
					}
					return crew.DiagnosisDraft{
						Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
						MatterKey: "older_head_" + tc.name, Headline: "Older head", Summary: "Older head",
						Operations: []httpapi.CrewProposedOperation{makeOp("OlderHead", in)},
						ModelUsed:  "controlled-r7-model",
					}, nil
				},
			}
			errCh := make(chan error, 1)
			go func() {
				_, e := crew.New(pool, nil, slowDiag, nil).DiagnoseForOwner(
					ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual,
					httpapi.CrewDiagnoseRequest{FocusPrompt: ptrStr("older " + tc.name)},
				)
				errCh <- e
			}()
			<-entered

			// Simulate older binary committing a newer suggestion while new-version is in model call.
			if _, err := pool.Exec(ctx, `UPDATE crew_suggestions SET status='superseded' WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice' AND status='proposed'`, acmeTenant); err != nil {
				t.Fatalf("supersede prior row: %v", err)
			}
			insertExternalRow(t, tc.id, "actor_acme_alice", tc.matterKey, "ExternalNewer", tc.legacyTxID)
			close(release)

			err := <-errCh
			if !errors.Is(err, crew.ErrSuggestionStale) {
				t.Fatalf("expected ErrSuggestionStale when %s committed in flight, got %v", tc.name, err)
			}
			var activeID string
			if err := pool.QueryRow(ctx, `SELECT id FROM crew_suggestions WHERE tenant_id=$1 AND owner_actor_id='actor_acme_alice' AND status='proposed'`, acmeTenant).Scan(&activeID); err != nil {
				t.Fatalf("query retained active suggestion: %v", err)
			}
			if activeID != tc.id {
				t.Fatalf("expected newer %s row %q retained, got %q", tc.name, tc.id, activeID)
			}
			status, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
				"suggestion_id":          tc.id,
				"selected_operation_ids": []string{"op_grp"},
				"sample_request":         "verify retained proposal",
			}, "")
			if status != http.StatusOK {
				t.Fatalf("retained %s proposal dry-run must stay 200, got %d body=%s", tc.name, status, dryBody)
			}

			// Sequential follow-up new-version diagnosis MUST supersede the now-static legacy row cleanly.
			nextResp, err := crew.New(pool, nil, simpleDiag, nil).DiagnoseForOwner(
				ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual,
				httpapi.CrewDiagnoseRequest{FocusPrompt: ptrStr("sequential after " + tc.name)},
			)
			if err != nil || nextResp.Suggestion.Id == tc.id {
				t.Fatalf("sequential follow-up after static %s row must succeed, got resp=%+v err=%v", tc.name, nextResp.Suggestion.Id, err)
			}
		})
	}

	// 4. Cross-owner isolation: Bob committing a legacy row while Alice is in model call must not block Alice.
	seedPeerHuman(t, env)
	enteredBob := make(chan struct{})
	releaseBob := make(chan struct{})
	aliceSlow := ctxScriptedCrewDiagnoser{
		fn: func(c context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			close(enteredBob)
			select {
			case <-releaseBob:
			case <-c.Done():
				return crew.DiagnosisDraft{}, c.Err()
			}
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
				MatterKey: "alice_iso_r7", Headline: "Alice OK", Summary: "Alice OK",
				Operations: []httpapi.CrewProposedOperation{makeOp("AliceOK", in)},
				ModelUsed:  "controlled-r7-model",
			}, nil
		},
	}
	aliceErrCh := make(chan error, 1)
	go func() {
		_, e := crew.New(pool, nil, aliceSlow, nil).DiagnoseForOwner(
			ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual,
			httpapi.CrewDiagnoseRequest{FocusPrompt: ptrStr("alice cross owner")},
		)
		aliceErrCh <- e
	}()
	<-enteredBob
	insertExternalRow(t, "csug_r7_bob_txid", "actor_acme_bob", "bob_txid", "BobTxid", 20599)
	close(releaseBob)
	if err := <-aliceErrCh; err != nil {
		t.Fatalf("bob legacy commit must not block alice, got %v", err)
	}
}

package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func findPostgresTool(t *testing.T, name string) string {
	t.Helper()
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	for _, dir := range []string{"/opt/homebrew/opt/postgresql@17/bin", "/opt/homebrew/bin", "/usr/lib/postgresql/17/bin", "/usr/local/bin"} {
		candidate := filepath.Join(dir, name)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	t.Fatalf("required postgres tool %q not found on PATH or standard paths", name)
	return ""
}

func startTempPG17Cluster(t *testing.T) (host string, port int, user string) {
	t.Helper()
	initdbBin := findPostgresTool(t, "initdb")
	pgCtlBin := findPostgresTool(t, "pg_ctl")
	createdbBin := findPostgresTool(t, "createdb")

	baseDir, err := os.MkdirTemp("/tmp", "lx122-r6-restore-pg.")
	if err != nil {
		t.Fatalf("mkdtemp: %v", err)
	}
	pgData := filepath.Join(baseDir, "data")
	pgSock := filepath.Join(baseDir, "sock")
	if err := os.MkdirAll(pgSock, 0o700); err != nil {
		_ = os.RemoveAll(baseDir)
		t.Fatalf("mkdir sock: %v", err)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = os.RemoveAll(baseDir)
		t.Fatalf("reserve port: %v", err)
	}
	port = ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	user = "postgres"

	if out, err := exec.Command(initdbBin, "-D", pgData, "-U", user, "--auth=trust", "--encoding=UTF8", "--locale=C").CombinedOutput(); err != nil {
		_ = os.RemoveAll(baseDir)
		t.Fatalf("initdb: %v\n%s", err, out)
	}
	pgOpts := fmt.Sprintf("-p %d -k %s -c max_connections=60 -c fsync=off -c synchronous_commit=off -c full_page_writes=off", port, pgSock)
	if out, err := exec.Command(pgCtlBin, "-D", pgData, "-o", pgOpts, "-l", filepath.Join(baseDir, "pg.log"), "start").CombinedOutput(); err != nil {
		_ = os.RemoveAll(baseDir)
		t.Fatalf("pg_ctl start: %v\n%s", err, out)
	}
	t.Cleanup(func() {
		_ = exec.Command(pgCtlBin, "-D", pgData, "-m", "immediate", "stop").Run()
		_ = os.RemoveAll(baseDir)
	})
	if out, err := exec.Command(createdbBin, "-h", pgSock, "-p", fmt.Sprintf("%d", port), "-U", user, "r6_restore").CombinedOutput(); err != nil {
		t.Fatalf("createdb r6_restore: %v\n%s", err, out)
	}
	return pgSock, port, user
}

// TestCrewReviewR6_LogicalRestoreToFreshClusterAllowsRediagnosisAndPreservesOrdering verifies P1:
// logical pg_dump/pg_restore from a high-txid cluster to a freshly initialized low-txid cluster
// must allow immediate sequential re-diagnosis across open, dismissed, and expired proposals,
// while still rejecting genuinely out-of-order concurrent requests and allowing earlier requests
// when a newer request fails validation.
func TestCrewReviewR6_LogicalRestoreToFreshClusterAllowsRediagnosisAndPreservesOrdering(t *testing.T) {
	allowParallelIntegrationTest(t)

	pgDumpBin := findPostgresTool(t, "pg_dump")
	pgRestoreBin := findPostgresTool(t, "pg_restore")

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	var alphaID string
	var ops []httpapi.CrewProposedOperation
	diag := &scriptedCrewDiagnoser{
		handler: func(call int, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			items := make([]httpapi.CrewProposedOperation, len(ops))
			copy(items, ops)
			for i := range items {
				items[i].EvidenceIds = firstEvidenceIDs(in)
			}
			return crew.DiagnosisDraft{
				Verdict:             httpapi.CrewVerdictPropose,
				RecommendedTemplate: tpl,
				MatterKey:           fmt.Sprintf("r6_restore_%d", call),
				Headline:            "Organize restored group",
				Summary:             "Restore safety check.",
				Operations:          items,
				ModelUsed:           "controlled-r6-model",
			}, nil
		},
	}

	env, srcPool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) { d.CrewDiagnoser = diag }))
	alice := env.login("alice", alicePassword)
	alphaID = createTestHelper(t, env, alice, "Alpha", "Helper", "Only test.", "r6-res-a").Actor.ID

	makeGrp := func(name string) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: name,
			BeforeSummary: "None", AfterSummary: "Group " + name,
			ImpactScope: "New tasks only.", Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				GroupKey: ptrStr("r6_grp"), GroupName: ptrStr(name),
				TemplateKind: &tpl, PurposeSlot: &slot,
				MemberActorIds: &[]string{alphaID},
			},
		}
	}

	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()

	// Advance source cluster transaction IDs well above a freshly initialized PG17 cluster.
	for i := 0; i < 1500; i++ {
		if _, err := srcPool.Exec(ctx, `SELECT txid_current()`); err != nil {
			t.Fatalf("advance source xid %d: %v", i, err)
		}
	}
	var srcXidBefore int64
	if err := srcPool.QueryRow(ctx, `SELECT txid_current()`).Scan(&srcXidBefore); err != nil {
		t.Fatalf("read source xid: %v", err)
	}

	// Create one real manual proposal at v1 on the high-xid source DB.
	srcSvc := crew.New(srcPool, nil, diag, nil)
	ops = []httpapi.CrewProposedOperation{makeGrp("Before dump")}
	priorResp, err := srcSvc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
		FocusPrompt: ptrStr("Initial before dump"),
	})
	if err != nil {
		t.Fatalf("source diagnose failed: %v", err)
	}

	// Logical pg_dump from source DB and pg_restore to a freshly initialized low-xid PG17 cluster.
	srcCfg := srcPool.Config().ConnConfig
	dumpPath := filepath.Join(t.TempDir(), "r6_source.dump")
	dumpArgs := []string{
		"-h", srcCfg.Host, "-p", fmt.Sprintf("%d", srcCfg.Port),
		"-U", srcCfg.User, "-d", srcCfg.Database,
		"-Fc", "--no-owner", "--no-acl", "-f", dumpPath,
	}
	dumpCmd := exec.CommandContext(ctx, pgDumpBin, dumpArgs...)
	if srcCfg.Password != "" {
		dumpCmd.Env = append(os.Environ(), "PGPASSWORD="+srcCfg.Password)
	}
	if out, err := dumpCmd.CombinedOutput(); err != nil {
		t.Fatalf("pg_dump failed: %v\n%s", err, out)
	}

	destSock, destPort, destUser := startTempPG17Cluster(t)
	restoreDB := func(dbName string) *pgxpool.Pool {
		t.Helper()
		if dbName != "r6_restore" {
			createdbBin := findPostgresTool(t, "createdb")
			if out, err := exec.CommandContext(ctx, createdbBin, "-h", destSock, "-p", fmt.Sprintf("%d", destPort), "-U", destUser, dbName).CombinedOutput(); err != nil {
				t.Fatalf("createdb %s: %v\n%s", dbName, err, out)
			}
		}
		restoreCmd := exec.CommandContext(ctx, pgRestoreBin,
			"-h", destSock, "-p", fmt.Sprintf("%d", destPort),
			"-U", destUser, "-d", dbName,
			"--clean", "--if-exists", "--no-owner", "--no-acl", "--exit-on-error", dumpPath,
		)
		if out, err := restoreCmd.CombinedOutput(); err != nil {
			t.Fatalf("pg_restore %s failed: %v\n%s", dbName, err, out)
		}
		dsn := fmt.Sprintf("postgres://%s@/%s?host=%s&port=%d&sslmode=disable", destUser, dbName, destSock, destPort)
		p, err := pgxpool.New(ctx, dsn)
		if err != nil {
			t.Fatalf("connect restored %s: %v", dbName, err)
		}
		t.Cleanup(p.Close)
		return p
	}

	// Case A: Restored cluster with open proposal -> fresh cluster xid is strictly lower, yet sequential diagnoses MUST succeed!
	restoredOpen := restoreDB("r6_restore")
	var destXid int64
	if err := restoredOpen.QueryRow(ctx, `SELECT txid_current()`).Scan(&destXid); err != nil {
		t.Fatalf("read dest xid: %v", err)
	}
	if destXid >= srcXidBefore {
		t.Fatalf("fixture did not produce lower dest xid: src=%d dest=%d", srcXidBefore, destXid)
	}
	restoredSvc := crew.New(restoredOpen, nil, diag, nil)
	for i := 0; i < 3; i++ {
		ops = []httpapi.CrewProposedOperation{makeGrp(fmt.Sprintf("After restore %d", i))}
		if _, err := restoredSvc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
			FocusPrompt: ptrStr(fmt.Sprintf("Post-restore goal %d", i)),
		}); err != nil {
			t.Fatalf("sequential diagnosis %d after logical restore failed (srcXid=%d destXid=%d): %v", i, srcXidBefore, destXid, err)
		}
	}

	// Case B: Restored cluster where prior proposal is explicitly dismissed (0 open proposals) -> next diagnosis MUST succeed!
	restoredDismiss := restoreDB("r6_restore_dismiss")
	dismissSvc := crew.New(restoredDismiss, nil, diag, nil)
	if _, err := dismissSvc.ActOnSuggestion(ctx, acmeTenant, "actor_acme_alice", priorResp.Suggestion.Id, httpapi.CrewSuggestionActionRequest{
		Action: httpapi.CrewSuggestionActionDismiss,
	}); err != nil {
		t.Fatalf("dismiss restored suggestion: %v", err)
	}
	ops = []httpapi.CrewProposedOperation{makeGrp("After dismiss")}
	if _, err := dismissSvc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
		FocusPrompt: ptrStr("Fresh goal after dismiss"),
	}); err != nil {
		t.Fatalf("diagnosis after dismissing restored proposal failed: %v", err)
	}

	// Case C: Restored cluster where prior proposal expired -> next diagnosis MUST succeed!
	restoredExpired := restoreDB("r6_restore_expired")
	if _, err := restoredExpired.Exec(ctx, `UPDATE crew_suggestions SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, priorResp.Suggestion.Id); err != nil {
		t.Fatalf("expire restored suggestion: %v", err)
	}
	expiredSvc := crew.New(restoredExpired, nil, diag, nil)
	ops = []httpapi.CrewProposedOperation{makeGrp("After expiry")}
	if _, err := expiredSvc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
		FocusPrompt: ptrStr("Fresh goal after expiry"),
	}); err != nil {
		t.Fatalf("diagnosis after restored proposal expired failed: %v", err)
	}

	// Case D & E: After restore, out-of-order concurrent requests STILL reject late older request,
	// and failed newer request STILL lets valid older request commit!
	for _, invalidNew := range []bool{false, true} {
		entered := []chan struct{}{make(chan struct{}), make(chan struct{})}
		release := []chan struct{}{make(chan struct{}), make(chan struct{})}
		orderDiag := ctxScriptedCrewDiagnoser{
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
				op := makeGrp("PostRestore_" + in.FocusPrompt)
				op.EvidenceIds = firstEvidenceIDs(in)
				if invalidNew && idx == 1 {
					op.OperationId = ""
				}
				return crew.DiagnosisDraft{
					Verdict:             httpapi.CrewVerdictPropose,
					RecommendedTemplate: tpl,
					MatterKey:           "r6_post_ord_" + in.FocusPrompt,
					Headline:            "PostRestore " + in.FocusPrompt,
					Summary:             "PostRestore " + in.FocusPrompt,
					Operations:          []httpapi.CrewProposedOperation{op},
					ModelUsed:           "controlled-r6-model",
				}, nil
			},
		}
		s1 := crew.New(restoredOpen, nil, orderDiag, nil)
		s2 := crew.New(restoredOpen, nil, orderDiag, nil)
		svcs := []*crew.Service{s1, s2}
		errs := make([]chan error, 2)
		for i, lbl := range []string{"old", "new"} {
			errs[i] = make(chan error, 1)
			idx, prompt := i, lbl
			go func() {
				_, e := svcs[idx].DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
					FocusPrompt: &prompt,
				})
				errs[idx] <- e
			}()
			<-entered[idx]
		}
		close(release[1])
		newErr := <-errs[1]
		close(release[0])
		oldErr := <-errs[0]
		if invalidNew {
			if !errors.Is(newErr, crew.ErrInvalidModelOutput) || oldErr != nil {
				t.Fatalf("post-restore invalid new must not block valid old: newErr=%v oldErr=%v", newErr, oldErr)
			}
		} else {
			if newErr != nil || !errors.Is(oldErr, crew.ErrSuggestionStale) {
				t.Fatalf("post-restore out-of-order old must fail ErrSuggestionStale: newErr=%v oldErr=%v", newErr, oldErr)
			}
		}
	}
}

// TestCrewReviewR6_MixedVersionUntokenizedInFlightVsLegacyRows verifies P2 (mixed rollout):
// pre-existing untokenized manual suggestions allow normal re-diagnosis, while an untokenized
// manual suggestion committed by an old-version writer while a new-version request is in flight
// causes the older in-flight request to fail closed with ErrSuggestionStale without superseding it.
func TestCrewReviewR6_MixedVersionUntokenizedInFlightVsLegacyRows(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	alpha := createTestHelper(t, env, alice, "Alpha", "Helper", "Only test.", "r6-mix-a")

	makeOp := func(name string, in crew.DiagnosisInput) httpapi.CrewProposedOperation {
		return httpapi.CrewProposedOperation{
			OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: name,
			BeforeSummary: "None", AfterSummary: "Group " + name,
			ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				GroupKey: ptrStr("r6_mix_grp"), GroupName: ptrStr(name),
				TemplateKind: &tpl, PurposeSlot: &slot,
				MemberActorIds: &[]string{alpha.Actor.ID},
			},
		}
	}
	insertUntokenizedManual := func(ctx context.Context, id, ownerID, matterKey, groupName string) {
		t.Helper()
		op := httpapi.CrewProposedOperation{
			OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
			TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: groupName,
			BeforeSummary: "None", AfterSummary: "Group " + groupName,
			ImpactScope: "New tasks only.", EvidenceIds: []string{}, Selectable: true,
			Payload: httpapi.CrewOperationPayload{
				GroupKey: ptrStr("r6_mix_grp"), GroupName: ptrStr(groupName),
				TemplateKind: &tpl, PurposeSlot: &slot,
				MemberActorIds: &[]string{alpha.Actor.ID},
			},
		}
		raw, err := json.Marshal(map[string]any{
			"headline":       "Legacy " + groupName,
			"summary":        "Untokenized proposal",
			"facts":          []any{},
			"bottlenecks":    []any{},
			"operations":     []any{op},
			"evidence_items": []any{},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO crew_suggestions (
				id, tenant_id, owner_actor_id, origin, status, verdict,
				template_lens, recommended_template, focus_areas, matter_key,
				evidence_fingerprint, base_crew_version, model_used, payload_json, expires_at
			) VALUES (
				$1, $2, $3, 'manual', 'proposed', 'propose',
				'auto', 'expert_panel', ARRAY[]::text[], $4,
				'fp_legacy', 1, 'parent-model', $5::jsonb, NOW() + INTERVAL '24 hours'
			)
		`, id, acmeTenant, ownerID, matterKey, string(raw)); err != nil {
			t.Fatalf("insert untokenized suggestion %s: %v", id, err)
		}
	}

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	// 1. Pre-existing untokenized row MUST allow ordinary sequential re-diagnosis.
	insertUntokenizedManual(ctx, "csug_r6_static_legacy", "actor_acme_alice", "static_legacy", "StaticLegacy")
	simpleDiag := ctxScriptedCrewDiagnoser{
		fn: func(_ context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
				MatterKey: "after_" + in.FocusPrompt, Headline: "After " + in.FocusPrompt, Summary: "After",
				Operations: []httpapi.CrewProposedOperation{makeOp(in.FocusPrompt, in)},
				ModelUsed:  "controlled-r6-model",
			}, nil
		},
	}
	svc := crew.New(pool, nil, simpleDiag, nil)
	if _, err := svc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
		FocusPrompt: ptrStr("over_static_legacy"),
	}); err != nil {
		t.Fatalf("re-diagnosis over pre-existing untokenized row must succeed, got %v", err)
	}

	// 2. New-version request A pauses in model while old-version writer commits untokenized B -> A MUST fail ErrSuggestionStale
	//    and leave B proposed & dry-runnable!
	entered, release := make(chan struct{}), make(chan struct{})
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
				MatterKey: "older_head", Headline: "Older head", Summary: "Older head",
				Operations: []httpapi.CrewProposedOperation{makeOp("OlderHead", in)},
				ModelUsed:  "controlled-r6-model",
			}, nil
		},
	}
	slowSvc := crew.New(pool, nil, slowDiag, nil)
	errCh := make(chan error, 1)
	go func() {
		_, err := slowSvc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
			FocusPrompt: ptrStr("older"),
		})
		errCh <- err
	}()
	<-entered

	// Old-version writer inserts untokenized B and supersedes older open rows.
	insertUntokenizedManual(ctx, "csug_r6_parent_later", "actor_acme_alice", "later_parent", "LaterParent")
	if _, err := pool.Exec(ctx, `
		UPDATE crew_suggestions SET status = 'superseded'
		WHERE tenant_id = $1 AND owner_actor_id = 'actor_acme_alice' AND status = 'proposed' AND id <> 'csug_r6_parent_later'
	`, acmeTenant); err != nil {
		t.Fatalf("supersede before release: %v", err)
	}

	close(release)
	olderErr := <-errCh
	if !errors.Is(olderErr, crew.ErrSuggestionStale) {
		t.Fatalf("older request must fail ErrSuggestionStale when old-version writer committed in flight, got %v", olderErr)
	}
	var parentStatus string
	if err := pool.QueryRow(ctx, `SELECT status FROM crew_suggestions WHERE id = 'csug_r6_parent_later'`).Scan(&parentStatus); err != nil {
		t.Fatalf("query parent row status: %v", err)
	}
	if parentStatus != "proposed" {
		t.Fatalf("in-flight old-version proposal must stay proposed, got %s", parentStatus)
	}
	if _, err := svc.DryRunForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewDryRunRequest{
		SampleRequest:        "Verify parent proposal",
		SuggestionId:         ptrStr("csug_r6_parent_later"),
		SelectedOperationIds: &[]string{"op_grp"},
	}); err != nil {
		t.Fatalf("dry-run on retained parent proposal failed: %v", err)
	}

	// 3. Sequential new-version request AFTER parent B committed succeeds and supersedes B.
	if _, err := svc.DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
		FocusPrompt: ptrStr("seq_after_parent"),
	}); err != nil {
		t.Fatalf("sequential re-diagnosis after parent commit must succeed, got %v", err)
	}

	// 4. Another owner (Bob) committing an untokenized row while Alice is paused MUST NOT block Alice.
	seedPeerHumanActor(t, pool)
	entered2, release2 := make(chan struct{}), make(chan struct{})
	slowDiag2 := ctxScriptedCrewDiagnoser{
		fn: func(c context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
			close(entered2)
			select {
			case <-release2:
			case <-c.Done():
				return crew.DiagnosisDraft{}, c.Err()
			}
			return crew.DiagnosisDraft{
				Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
				MatterKey: "alice_after_bob_legacy", Headline: "Alice OK", Summary: "Alice OK",
				Operations: []httpapi.CrewProposedOperation{makeOp("AliceOK", in)},
				ModelUsed:  "controlled-r6-model",
			}, nil
		},
	}
	aliceErrCh := make(chan error, 1)
	go func() {
		_, err := crew.New(pool, nil, slowDiag2, nil).DiagnoseForOwner(ctx, acmeTenant, "actor_acme_alice", httpapi.CrewSuggestionOriginManual, httpapi.CrewDiagnoseRequest{
			FocusPrompt: ptrStr("alice_iso"),
		})
		aliceErrCh <- err
	}()
	<-entered2
	insertUntokenizedManual(ctx, "csug_r6_bob_legacy", "actor_acme_bob", "bob_legacy", "BobLegacy")
	close(release2)
	if err := <-aliceErrCh; err != nil {
		t.Fatalf("bob untokenized commit must NOT block alice, got %v", err)
	}
}

// TestCrewReviewR6_DualConcurrentProactiveChecksPreserveNewerEvidence verifies P2 (dual proactive):
// across both single and split connection pools, a slower earlier proactive check must not
// overwrite a newer committed proactive check's evidence fingerprint or insert an obsolete proposal
// whether the newer check returned propose or no_change_needed, while failing newer checks still
// let valid earlier checks succeed and an earlier no_change_needed still lets newer evidence commit.
func TestCrewReviewR6_DualConcurrentProactiveChecksPreserveNewerEvidence(t *testing.T) {
	allowParallelIntegrationTest(t)

	tpl := httpapi.CrewEffectiveTemplateExpertPanel
	slot := httpapi.CrewGroupSlotOngoingHelp

	type scenario struct {
		name  string
		split bool
		mode  string // "new_propose", "new_no_change", "new_fails", "old_no_change_first"
	}
	cases := []scenario{
		{name: "single_new_propose", split: false, mode: "new_propose"},
		{name: "single_new_no_change", split: false, mode: "new_no_change"},
		{name: "single_new_fails", split: false, mode: "new_fails"},
		{name: "single_old_no_change_then_new", split: false, mode: "old_no_change_first"},
		{name: "split_new_propose", split: true, mode: "new_propose"},
		{name: "split_new_no_change", split: true, mode: "new_no_change"},
		{name: "split_new_fails", split: true, mode: "new_fails"},
		{name: "split_old_no_change_then_new", split: true, mode: "old_no_change_first"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
			defer cancel()

			env, pool := newConnectedAnotherMeEnv(t, nil)
			alice := env.login("alice", alicePassword)
			a := createTestHelper(t, env, alice, "Alpha", "A", "Only test.", "r6p-a")
			b := createTestHelper(t, env, alice, "Beta", "B", "Only test.", "r6p-b")
			seedWorkItemWithReassignment(t, pool, "wi_r6p_1", "Initial task", a.Actor.ID, b.Actor.ID)
			amID, amRoom := lookupAnotherMeMgmtAndRoom(t, pool)

			entered := []chan struct{}{make(chan struct{}), make(chan struct{})}
			release := []chan struct{}{make(chan struct{}), make(chan struct{})}
			var callIdx atomic.Int32
			var fps [2]string

			diag := ctxScriptedCrewDiagnoser{
				fn: func(c context.Context, in crew.DiagnosisInput) (crew.DiagnosisDraft, error) {
					i := int(callIdx.Add(1) - 1)
					fps[i] = in.Evidence.EvidenceFingerprint
					close(entered[i])
					select {
					case <-release[i]:
					case <-c.Done():
						return crew.DiagnosisDraft{}, c.Err()
					}
					if i == 1 && tc.mode == "new_fails" {
						return crew.DiagnosisDraft{}, errors.New("simulated transient model error")
					}
					op := httpapi.CrewProposedOperation{
						OperationId: "op_grp", Kind: httpapi.CrewOpUpsertGroup, TemplateLens: tpl,
						TargetKind: httpapi.CrewOpTargetGroup, TargetLabel: fmt.Sprintf("Pro %d", i),
						BeforeSummary: "None", AfterSummary: "Group",
						ImpactScope: "New tasks only.", EvidenceIds: firstEvidenceIDs(in), Selectable: true,
						Payload: httpapi.CrewOperationPayload{
							GroupKey: ptrStr("r6p_grp"), GroupName: ptrStr(fmt.Sprintf("Pro %d", i)),
							TemplateKind: &tpl, PurposeSlot: &slot,
							MemberActorIds: &[]string{a.Actor.ID},
						},
					}
					draft := crew.DiagnosisDraft{
						Verdict: httpapi.CrewVerdictPropose, RecommendedTemplate: tpl,
						MatterKey: fmt.Sprintf("pro_auto_%d", i), Headline: "Proactive check", Summary: "Proactive check",
						Operations: []httpapi.CrewProposedOperation{op}, ModelUsed: "controlled-r6-model",
					}
					if (i == 1 && tc.mode == "new_no_change") || (i == 0 && tc.mode == "old_no_change_first") {
						draft.Verdict = httpapi.CrewVerdictNoChangeNeeded
						draft.Operations = nil
					}
					return draft, nil
				},
			}

			svc1 := crew.New(pool, nil, diag, nil)
			svc2 := svc1
			if tc.split {
				pool2, err := pgxpool.NewWithConfig(ctx, pool.Config().Copy())
				if err != nil {
					t.Fatalf("second pool: %v", err)
				}
				defer pool2.Close()
				svc2 = crew.New(pool2, nil, diag, nil)
			}

			type proOut struct {
				resp internalapi.ProactiveCrewCheckResponse
				err  error
			}
			ch0 := make(chan proOut, 1)
			go func() {
				r, e := svc1.CheckProactiveCrew(ctx, amID, amRoom)
				ch0 <- proOut{r, e}
			}()
			<-entered[0]

			// Add new work item so Check #2 sees distinct newer evidence.
			seedWorkItemWithReassignment(t, pool, "wi_r6p_2", "Newer task", b.Actor.ID, a.Actor.ID)
			ch1 := make(chan proOut, 1)
			go func() {
				r, e := svc2.CheckProactiveCrew(ctx, amID, amRoom)
				ch1 <- proOut{r, e}
			}()
			<-entered[1]

			if fps[0] == "" || fps[1] == "" || fps[0] == fps[1] {
				t.Fatalf("fixture did not produce distinct fingerprints: %q vs %q", fps[0], fps[1])
			}

			var out0, out1 proOut
			if tc.mode == "old_no_change_first" {
				close(release[0])
				out0 = <-ch0
				close(release[1])
				out1 = <-ch1
			} else {
				close(release[1])
				out1 = <-ch1
				close(release[0])
				out0 = <-ch0
			}
			if out0.err != nil || out1.err != nil {
				t.Fatalf("unexpected service error: out0=%v out1=%v", out0.err, out1.err)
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
			case "new_propose":
				if out1.resp.Action != internalapi.ProactiveCrewCheckProposed || out0.resp.Action == internalapi.ProactiveCrewCheckProposed {
					t.Fatalf("expected new=proposed old!=proposed, got new=%+v old=%+v", out1.resp, out0.resp)
				}
				if finalFP != fps[1] || activeMatter != "pro_auto_1" {
					t.Fatalf("expected fp=%q matter=pro_auto_1, got fp=%q matter=%q", fps[1], finalFP, activeMatter)
				}
			case "new_no_change":
				if out1.resp.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || out0.resp.Action != internalapi.ProactiveCrewCheckUnchanged {
					t.Fatalf("expected new=no_change_needed old=unchanged, got new=%+v old=%+v", out1.resp, out0.resp)
				}
				if finalFP != fps[1] || activeMatter != "none" {
					t.Fatalf("late older proactive check overwrote newer no_change evaluation: fp=%q (want %q) active=%q", finalFP, fps[1], activeMatter)
				}
			case "new_fails":
				if out1.resp.Action != internalapi.ProactiveCrewCheckUnavailable || out0.resp.Action != internalapi.ProactiveCrewCheckProposed {
					t.Fatalf("failing newer check must not block valid earlier check: new=%+v old=%+v", out1.resp, out0.resp)
				}
				if finalFP != fps[0] || activeMatter != "pro_auto_0" {
					t.Fatalf("expected earlier check to persist fp=%q matter=pro_auto_0, got fp=%q matter=%q", fps[0], finalFP, activeMatter)
				}
			case "old_no_change_first":
				if out0.resp.Action != internalapi.ProactiveCrewCheckNoChangeNeeded || out1.resp.Action != internalapi.ProactiveCrewCheckProposed {
					t.Fatalf("earlier no_change_needed must allow newer proactive check to commit: old=%+v new=%+v", out0.resp, out1.resp)
				}
				if finalFP != fps[1] || activeMatter != "pro_auto_1" {
					t.Fatalf("expected newer evidence to commit fp=%q matter=pro_auto_1, got fp=%q matter=%q", fps[1], finalFP, activeMatter)
				}
			}
		})
	}
}

// TestCrewReviewR6_ReassignmentAggregationAndCompactPromptOnSixTaskFixture verifies on real PG17
// that the 6-task, 2-helper family handoff fixture collapses repeated per-task reassignment items
// into one aggregated evidence record while preserving exact 5/6 counts, source task titles,
// compact ModelDiagnoser input/schema payloads, and end-to-end multi-op dry-run/apply/undo.
func TestCrewReviewR6_ReassignmentAggregationAndCompactPromptOnSixTaskFixture(t *testing.T) {
	allowParallelIntegrationTest(t)

	var capturedInput string
	var capturedSchema []byte
	var calID, planID string

	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Instructions string `json:"instructions"`
			Input        string `json:"input"`
			Output       struct {
				Name   string          `json:"name"`
				Schema json.RawMessage `json:"schema"`
			} `json:"output"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		capturedInput = req.Input
		capturedSchema = req.Output.Schema

		// Parse exact extracted evidence IDs from the wire input so the response cites real IDs.
		start := strings.Index(req.Input, "{")
		end := strings.LastIndex(req.Input, "}")
		var evDoc struct {
			EvidenceItems []struct {
				EvidenceID string `json:"evidence_id"`
				Kind       string `json:"kind"`
			} `json:"evidence_items"`
		}
		_ = json.Unmarshal([]byte(req.Input[start:end+1]), &evDoc)
		hoID := ""
		for _, it := range evDoc.EvidenceItems {
			if it.Kind == "manual_handoff_pattern" {
				hoID = it.EvidenceID
				break
			}
		}

		draft := map[string]any{
			"verdict":              "propose",
			"recommended_template": "life_wheel",
			"matter_key":           "family_schedule_handoff",
			"headline":             "Organize family scheduling handoffs between Weekend planner and Family calendar.",
			"summary":              "5 of 6 recent tasks moved manually from Weekend planner to Family calendar.",
			"facts": []map[string]any{{
				"basis":        "observed_fact",
				"statement":    "5 of 6 recent tasks transferred from Weekend planner to Family calendar.",
				"evidence_ids": []string{hoID},
			}},
			"bottlenecks": []map[string]any{{
				"kind":             "manual_handoff_pattern",
				"summary":          "Repeated manual transfer between Weekend planner and Family calendar.",
				"helper_actor_ids": []string{planID, calID},
				"evidence_ids":     []string{hoID},
			}},
			"operations": []map[string]any{
				{
					"operation_id":   "op_1",
					"kind":           "upsert_group",
					"template_lens":  "life_wheel",
					"target_kind":    "group",
					"target_label":   "Family scheduling",
					"before_summary": "No shared family scheduling group.",
					"after_summary":  "Group Weekend planner and Family calendar for family scheduling.",
					"impact_scope":   "Organizes family scheduling membership only.",
					"evidence_ids":   []string{hoID},
					"selectable":     true,
					"payload": map[string]any{
						"focus_area":       "family",
						"group_key":        "family_scheduling",
						"group_name":       "Family scheduling",
						"template_kind":    "life_wheel",
						"purpose_slot":     "ongoing_help",
						"member_actor_ids": []string{planID, calID},
					},
				},
				{
					"operation_id":   "op_2",
					"kind":           "upsert_scenario",
					"template_lens":  "life_wheel",
					"target_kind":    "scenario",
					"target_label":   "Family weekend plan",
					"before_summary": "No dedicated entry helper for family weekend planning.",
					"after_summary":  "Start family weekend planning with Weekend planner.",
					"impact_scope":   "Applies to new family weekend planning tasks only.",
					"evidence_ids":   []string{hoID},
					"selectable":     true,
					"payload": map[string]any{
						"focus_area":           "family",
						"scenario_key":         "family_weekend_plan",
						"scenario_name":        "Family weekend plan",
						"template_kind":        "life_wheel",
						"group_key":            "family_scheduling",
						"entry_agent_actor_id": planID,
					},
				},
				{
					"operation_id":    "op_3",
					"kind":            "set_scenario_role",
					"template_lens":   "life_wheel",
					"target_kind":     "helper",
					"target_actor_id": planID,
					"target_label":    "Weekend planner",
					"before_summary":  "No explicit handoff step.",
					"after_summary":   "Ask before passing weekend options to Family calendar.",
					"impact_scope":    "Applies to new family weekend plan tasks only.",
					"evidence_ids":    []string{hoID},
					"selectable":      true,
					"payload": map[string]any{
						"focus_area":          "family",
						"scenario_key":        "family_weekend_plan",
						"role_kind":           "coordinator",
						"responsibility":      "Compare weekend outings and propose options.",
						"handoff_mode":        "ask_user_first",
						"handoff_to_actor_id": calID,
					},
				},
				{
					"operation_id":    "op_4",
					"kind":            "set_scenario_role",
					"template_lens":   "life_wheel",
					"target_kind":     "helper",
					"target_actor_id": calID,
					"target_label":    "Family calendar",
					"before_summary":  "No explicit review role.",
					"after_summary":   "Confirm family calendar slots when requested.",
					"impact_scope":    "Applies to new family weekend plan tasks only.",
					"evidence_ids":    []string{hoID},
					"selectable":      true,
					"payload": map[string]any{
						"focus_area":     "family",
						"scenario_key":   "family_weekend_plan",
						"role_kind":      "specialist",
						"responsibility": "Check dates and confirm schedule slots.",
						"handoff_mode":   "ask_user_first",
					},
				},
			},
		}
		rawDraft, _ := json.Marshal(draft)
		w.Header().Set("Content-Type", "application/json")
		resp, _ := json.Marshal(map[string]any{"model": "stub-compact", "output": json.RawMessage(rawDraft)})
		_, _ = w.Write(resp)
	}))
	t.Cleanup(stub.Close)

	client, err := roomagent.NewModelCallClient(stub.URL, "isolated-test-token")
	if err != nil {
		t.Fatalf("NewModelCallClient: %v", err)
	}
	env, pool := newConnectedAnotherMeEnv(t, nil, withDeps(func(d *app.Deps) {
		d.CrewDiagnoser = crew.NewModelDiagnoser(client, 15*time.Second)
	}))
	alice := env.login("alice", alicePassword)
	calID = createTestHelper(t, env, alice, "Family calendar", "Summarize family schedules and event options", "Maintain family events.", "r6-cal").Actor.ID
	planID = createTestHelper(t, env, alice, "Weekend planner", "Compare weekend outings for the family", "Plan weekends.", "r6-plan").Actor.ID
	for i := 1; i <= 6; i++ {
		to := calID
		if i == 6 {
			to = ""
		}
		seedWorkItemWithReassignment(t, pool, fmt.Sprintf("wi_r6_six_%d", i), "Family schedule", planID, to)
	}

	bundle, err := crew.ExtractEvidence(t.Context(), store.New(pool), acmeTenant, "actor_acme_alice", 28, time.Now().UTC())
	if err != nil {
		t.Fatalf("ExtractEvidence: %v", err)
	}
	if len(bundle.Items) != 4 || bundle.BaselineMetrics.ReassignmentCount != 5 || bundle.BaselineMetrics.ManualHandoffCount != 5 {
		t.Fatalf("expected 4 aggregated evidence items with 5 reassignments / 5 handoffs, got len=%d metrics=%+v items=%+v",
			len(bundle.Items), bundle.BaselineMetrics, bundle.Items)
	}

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/diagnose", map[string]any{
		"template_lens": "life_wheel",
		"focus_areas":   []string{"family"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("diagnose failed: status=%d body=%s", status, body)
	}
	var diagResp httpapi.CrewDiagnoseResponse
	decode(t, body, &diagResp)

	t.Logf("six-task fixture wire sizes: input=%d bytes, schema=%d bytes", len(capturedInput), len(capturedSchema))
	if len(capturedInput) > 2900 {
		t.Fatalf("expected compact wire input <= 2900 bytes (down from ~4678), got %d bytes", len(capturedInput))
	}
	if len(capturedSchema) > 10500 {
		t.Fatalf("expected compact wire schema <= 10500 bytes (down from ~13836), got %d bytes", len(capturedSchema))
	}
	if !strings.Contains(capturedInput, "manual_handoff_pattern") || !strings.Contains(capturedInput, "Family schedule") {
		t.Fatalf("wire input must retain real manual_handoff_pattern and Family schedule title: %s", capturedInput)
	}
	if strings.Contains(string(capturedSchema), "dry_run_example") {
		t.Fatal("wire schema must omit unused dry_run_example")
	}

	// Verify full 4-op suggestion works end-to-end through dry-run -> apply -> replay -> undo.
	ops := []string{"op_1", "op_2", "op_3", "op_4"}
	status, _, dryBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/dry-run", map[string]any{
		"suggestion_id":          diagResp.Suggestion.Id,
		"focus_areas":            []string{"family"},
		"selected_operation_ids": ops,
		"sample_request":         "Plan Sunday",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("dry-run failed: status=%d body=%s", status, dryBody)
	}
	status, _, applyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": ops,
	}, "r6-six-apply")
	if status != http.StatusOK {
		t.Fatalf("apply failed: status=%d body=%s", status, applyBody)
	}
	var applyResp httpapi.CrewApplyResponse
	decode(t, applyBody, &applyResp)
	if len(applyResp.Groups) != 1 || len(applyResp.Scenarios) != 1 || len(applyResp.Scenarios[0].Roles) != 2 {
		t.Fatalf("expected 1 group, 1 scenario, 2 roles after apply, got groups=%d scenarios=%+v", len(applyResp.Groups), applyResp.Scenarios)
	}
	status, hdr, _ := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/suggestions/"+diagResp.Suggestion.Id+"/apply", map[string]any{
		"expected_crew_version":  diagResp.CrewStateVersion,
		"selected_operation_ids": ops,
	}, "r6-six-apply")
	if status != http.StatusOK || hdr.Get("Idempotent-Replay") != "true" {
		t.Fatalf("expected idempotent replay 200, got status=%d header=%q", status, hdr.Get("Idempotent-Replay"))
	}
	status, _, undoBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/crew/revisions/"+applyResp.Revision.Id+"/undo", map[string]any{
		"expected_crew_version": applyResp.CrewStateVersion,
	}, "r6-six-undo")
	if status != http.StatusOK {
		t.Fatalf("undo failed: status=%d body=%s", status, undoBody)
	}
}

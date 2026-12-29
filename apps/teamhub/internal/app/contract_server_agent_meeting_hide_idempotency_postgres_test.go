package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type hidePGActorFixture struct {
	tenantID     string
	accountID    string
	humanActorID string
	agentActorID string
	agentMgmtID  string
	credentialID string
	roomID       string
	auth         agentauth.Authorization
}

type hidePGFixture struct {
	pool       *pgxpool.Pool
	mw         *meetingworkspace.Service
	typedCards *typedcard.Service
	app        *App
	handler    http.Handler
	actor1     hidePGActorFixture
	actor2     hidePGActorFixture
}

func seedHidePGActor(t *testing.T, pool *pgxpool.Pool, suffix string) hidePGActorFixture {
	t.Helper()
	ctx := t.Context()
	f := hidePGActorFixture{
		tenantID:     "ten_hd_" + suffix,
		accountID:    "acc_hd_" + suffix,
		humanActorID: "act_hum_hd_" + suffix,
		agentActorID: "act_agt_hd_" + suffix,
		agentMgmtID:  "agm_hd_" + suffix,
		credentialID: "cred_hd_" + suffix,
		roomID:       "room_hd_" + suffix,
	}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'hash')`,
		f.accountID, "hd-"+suffix+"@example.test")
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Owner', $3, NULL),
		($4, $2, 'agent', 'AnotherMe', NULL, $5)`,
		f.humanActorID, f.tenantID, f.accountID, f.agentActorID, "am_hd_"+suffix)
	mustExec(`INSERT INTO agent_registrations (
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
		computer_id, local_runtime_type, workspace_grant_id
	) VALUES ($1, $2, $3, 'active', 'Assist', 'test-model', $4, 'anotherme', $4, $4, $5, 'codex', $6)`,
		f.agentActorID, f.tenantID, f.agentMgmtID, f.humanActorID, "comp_"+suffix, "grant_"+suffix)
	tokHash := sha256.Sum256([]byte("tok_hd_" + suffix))
	mustExec(`INSERT INTO agent_access_credentials (
		id, token_hash, tenant_id, agent_actor_id, agent_management_id, label, expires_at
	) VALUES ($1, $2, $3, $4, $5, 'test-hide-cred', clock_timestamp() + interval '1 hour')`,
		f.credentialID, tokHash[:], f.tenantID, f.agentActorID, f.agentMgmtID)
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, $3, $4)`,
		f.roomID, f.tenantID, "Direct Chat "+suffix, f.humanActorID)
	for _, actorID := range []string{f.humanActorID, f.agentActorID} {
		mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			f.roomID, f.tenantID, actorID, f.humanActorID, "ep_"+actorID)
	}
	f.auth = agentauth.Authorization{
		Principal: &agentcredential.Principal{
			CredentialID:             f.credentialID,
			TenantID:                 f.tenantID,
			AgentID:                  f.agentMgmtID,
			AgentActorID:             f.agentActorID,
			AgentType:                "anotherme",
			SponsorActorID:           f.humanActorID,
			UserArtifactOwnerActorID: f.humanActorID,
		},
		RoomID:                     f.roomID,
		SponsorAccountID:           f.accountID,
		UserArtifactOwnerAccountID: f.accountID,
	}
	return f
}

func (f *hidePGFixture) seedCapture(t *testing.T, actor hidePGActorFixture, captureID string) {
	t.Helper()
	ctx := t.Context()
	vsID := "vs_" + captureID
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, now())
	`, vsID, actor.tenantID, actor.roomID, actor.humanActorID, "vroom-"+captureID, "vp-"+captureID); err != nil {
		t.Fatalf("insert voice_session %s: %v", vsID, err)
	}
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO capture_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms
		) VALUES ($1, $2, $3, $4, 'finalized', $5, 0, 0, 60000)
	`, captureID, actor.tenantID, actor.roomID, actor.humanActorID, vsID); err != nil {
		t.Fatalf("insert capture_session %s: %v", captureID, err)
	}
}

func (f *hidePGFixture) decisionCount(t *testing.T, tenantID string) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(t.Context(), `SELECT count(*) FROM decisions WHERE tenant_id = $1`, tenantID).Scan(&n); err != nil {
		t.Fatalf("count decisions: %v", err)
	}
	return n
}

func newHidePGFixture(t *testing.T, suffix string) *hidePGFixture {
	t.Helper()
	pool := appPostgresSuite.Pool(t)
	actor1 := seedHidePGActor(t, pool, suffix+"_a1")
	actor2 := seedHidePGActor(t, pool, suffix+"_a2")

	mw := meetingworkspace.New(meetingworkspace.Config{Pool: pool})
	tc := typedcard.New(pool)

	app := &App{
		cfg: config.Config{
			CORSAllowedOrigins: []string{"https://app.example.com"},
			CookieName:         "teamhub_session",
		},
		logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		cliActions:       NewCliActionRegistry(),
		typedCards:       tc,
		meetingWorkspace: mw,
		agentAuth: fakeMeetingWorkspaceAuthorizer{
			fn: func(_ context.Context, token, _ string) (agentauth.Authorization, error) {
				switch token {
				case "th_agent_pg_a1":
					return actor1.auth, nil
				case "th_agent_pg_a2":
					return actor2.auth, nil
				default:
					return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
				}
			},
		},
	}
	app.registerMeetingWorkspaceCliActionHandlers()
	tc.RegisterDecisionExecutor(typedcard.DecisionKindCliActionConfirmation, typedcard.DecisionExecutor{
		Rerun: false,
		Run:   app.runCliActionConfirmationDecision,
	})

	return &hidePGFixture{
		pool:       pool,
		mw:         mw,
		typedCards: tc,
		app:        app,
		handler:    app.routes(),
		actor1:     actor1,
		actor2:     actor2,
	}
}

func TestAgentMeetingHideIdempotencyPostgresReplayAndApprovalLifecycle(t *testing.T) {
	t.Parallel()

	f := newHidePGFixture(t, "life")
	ctx := t.Context()

	f.seedCapture(t, f.actor1, "cap_pg_bump_ver")
	f.seedCapture(t, f.actor1, "cap_pg_oob")
	f.seedCapture(t, f.actor1, "cap_pg_approve_ver")
	f.seedCapture(t, f.actor1, "cap_pg_approve_nover")
	f.seedCapture(t, f.actor1, "cap_pg_deny")
	f.seedCapture(t, f.actor1, "cap_pg_expire")
	f.seedCapture(t, f.actor1, "cap_pg_cross")
	f.seedCapture(t, f.actor2, "cap_pg_actor2")

	// 1. Pending replay after real PutMemoAgent advances HideStateVersion (with explicit expected_state_version).
	stBump0, err := f.mw.InspectCaptureState(ctx, f.actor1.tenantID, f.actor1.humanActorID, "cap_pg_bump_ver")
	if err != nil {
		t.Fatal(err)
	}
	bumpBody := `{"capture_id":"cap_pg_bump_ver","expected_state_version":"` + stBump0.HideStateVersion + `","rationale":"Cleanup https://dl.test/x?token=s1","operation_id":"op_pg_bump_1"}`
	wBump1 := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", bumpBody, nil)
	if wBump1.Code != http.StatusOK {
		t.Fatalf("initial hide = %d %s", wBump1.Code, wBump1.Body.String())
	}
	rBump1 := decodePendingConfirmation(t, wBump1.Body.Bytes())
	if f.decisionCount(t, f.actor1.tenantID) != 1 {
		t.Fatalf("decisions=%d want 1", f.decisionCount(t, f.actor1.tenantID))
	}

	memoBump := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_bump_ver","memo_markdown":"Edited concurrently"}`, nil)
	if memoBump.Code != http.StatusOK {
		t.Fatalf("memo bump = %d %s", memoBump.Code, memoBump.Body.String())
	}
	wBumpReplay := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", bumpBody, nil)
	if wBumpReplay.Code != http.StatusOK {
		t.Fatalf("replay after memo bump = %d %s", wBumpReplay.Code, wBumpReplay.Body.String())
	}
	rBumpReplay := decodePendingConfirmation(t, wBumpReplay.Body.Bytes())
	if rBumpReplay.ApprovalRequestID != rBump1.ApprovalRequestID || rBumpReplay.MessageID != rBump1.MessageID || f.decisionCount(t, f.actor1.tenantID) != 1 {
		t.Fatalf("bump replay got=%+v want=%+v decisions=%d", rBumpReplay, rBump1, f.decisionCount(t, f.actor1.tenantID))
	}

	// Mismatched payloads with op_pg_bump_1 after version bump return 409 idempotency_conflict (not version_conflict).
	for _, tc := range []struct {
		name string
		body string
	}{
		{"diff_capture", `{"capture_id":"cap_pg_oob","rationale":"Cleanup https://dl.test/x?token=s1","operation_id":"op_pg_bump_1"}`},
		{"omitted_version", `{"capture_id":"cap_pg_bump_ver","rationale":"Cleanup https://dl.test/x?token=s1","operation_id":"op_pg_bump_1"}`},
		{"diff_secret", `{"capture_id":"cap_pg_bump_ver","expected_state_version":"` + stBump0.HideStateVersion + `","rationale":"Cleanup https://dl.test/x?token=s2","operation_id":"op_pg_bump_1"}`},
	} {
		resp := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", tc.body, nil)
		assertHideAgentError(t, resp.Code, resp.Header(), resp.Body.String(), http.StatusConflict, "idempotency_conflict", tc.name)
	}

	// 2. Out-of-band hide sets is_hidden=true while card stays pending -> identical retry still replays 200 pending_confirmation.
	oobBody := `{"capture_id":"cap_pg_oob","operation_id":"op_pg_oob_1"}`
	wOOB1 := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", oobBody, nil)
	if wOOB1.Code != http.StatusOK {
		t.Fatalf("oob initial hide = %d %s", wOOB1.Code, wOOB1.Body.String())
	}
	rOOB1 := decodePendingConfirmation(t, wOOB1.Body.Bytes())
	if _, err := f.pool.Exec(ctx, `INSERT INTO hidden_meetings (tenant_id, owner_actor_id, capture_session_id) VALUES ($1, $2, $3)`,
		f.actor1.tenantID, f.actor1.humanActorID, "cap_pg_oob"); err != nil {
		t.Fatalf("insert hidden_meetings oob: %v", err)
	}
	wOOBReplay := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", oobBody, nil)
	if wOOBReplay.Code != http.StatusOK {
		t.Fatalf("oob replay = %d %s", wOOBReplay.Code, wOOBReplay.Body.String())
	}
	rOOBReplay := decodePendingConfirmation(t, wOOBReplay.Body.Bytes())
	if rOOBReplay.ApprovalRequestID != rOOB1.ApprovalRequestID {
		t.Fatalf("oob replay got=%+v want=%+v", rOOBReplay, rOOB1)
	}

	// 3. Real Sponsor approval (DecideDecision + RunDecision -> executeMeetingHide sets is_hidden=true and decisions.status='succeeded').
	//    Both with and without expected_state_version: identical retry returns 409 conflict (NOT version_conflict);
	//    mismatched payload returns 409 idempotency_conflict; fresh op_id returns 409 version_conflict.
	for _, tc := range []struct {
		captureID   string
		opID        string
		withVersion bool
	}{
		{"cap_pg_approve_ver", "op_pg_app_ver", true},
		{"cap_pg_approve_nover", "op_pg_app_nover", false},
	} {
		st0, err := f.mw.InspectCaptureState(ctx, f.actor1.tenantID, f.actor1.humanActorID, tc.captureID)
		if err != nil {
			t.Fatal(err)
		}
		reqMap := map[string]any{
			"capture_id":   tc.captureID,
			"rationale":    "Sponsor approved hide",
			"operation_id": tc.opID,
		}
		if tc.withVersion {
			reqMap["expected_state_version"] = st0.HideStateVersion
		}
		reqJSON, _ := json.Marshal(reqMap)

		beforeDecisions := f.decisionCount(t, f.actor1.tenantID)
		wCreate := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", string(reqJSON), nil)
		if wCreate.Code != http.StatusOK {
			t.Fatalf("%s create = %d %s", tc.captureID, wCreate.Code, wCreate.Body.String())
		}
		rCreate := decodePendingConfirmation(t, wCreate.Body.Bytes())

		if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, rCreate.ApprovalRequestID, typedcard.DecisionAnswerCommand{
			ExpectedVersion: 1,
			Decision:        "approve",
		}); err != nil {
			t.Fatalf("%s DecideDecision(approve): %v", tc.captureID, err)
		}
		if _, err := f.typedCards.RunDecision(ctx, rCreate.ApprovalRequestID); err != nil {
			t.Fatalf("%s RunDecision: %v", tc.captureID, err)
		}
		stAfter, err := f.mw.InspectCaptureState(ctx, f.actor1.tenantID, f.actor1.humanActorID, tc.captureID)
		if err != nil || !stAfter.IsHidden {
			t.Fatalf("%s expected is_hidden=true after Sponsor approval: state=%+v err=%v", tc.captureID, stAfter, err)
		}

		retryAfterApprove := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", string(reqJSON), nil)
		assertHideAgentError(t, retryAfterApprove.Code, retryAfterApprove.Header(), retryAfterApprove.Body.String(), http.StatusConflict, "conflict", tc.captureID+" identical retry after approval")
		if strings.Contains(retryAfterApprove.Body.String(), `"version_conflict"`) {
			t.Fatalf("%s must return conflict, not version_conflict: %s", tc.captureID, retryAfterApprove.Body.String())
		}

		mismatchAfterApprove := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1",
			`{"capture_id":"`+tc.captureID+`","rationale":"Altered rationale","operation_id":"`+tc.opID+`"}`, nil)
		assertHideAgentError(t, mismatchAfterApprove.Code, mismatchAfterApprove.Header(), mismatchAfterApprove.Body.String(), http.StatusConflict, "idempotency_conflict", tc.captureID+" mismatched retry after approval")

		freshAfterApprove := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1",
			`{"capture_id":"`+tc.captureID+`","operation_id":"`+tc.opID+`_fresh"}`, nil)
		assertHideAgentError(t, freshAfterApprove.Code, freshAfterApprove.Header(), freshAfterApprove.Body.String(), http.StatusConflict, "version_conflict", tc.captureID+" fresh op after approval")

		if got := f.decisionCount(t, f.actor1.tenantID); got != beforeDecisions+1 {
			t.Fatalf("%s decisions=%d want %d", tc.captureID, got, beforeDecisions+1)
		}
	}

	// 4. Denied and expired decisions after version bump return 409 conflict (not version_conflict).
	stDeny0, err := f.mw.InspectCaptureState(ctx, f.actor1.tenantID, f.actor1.humanActorID, "cap_pg_deny")
	if err != nil {
		t.Fatal(err)
	}
	denyBody := `{"capture_id":"cap_pg_deny","expected_state_version":"` + stDeny0.HideStateVersion + `","operation_id":"op_pg_deny_1"}`
	wDeny := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", denyBody, nil)
	if wDeny.Code != http.StatusOK {
		t.Fatalf("deny create = %d %s", wDeny.Code, wDeny.Body.String())
	}
	rDeny := decodePendingConfirmation(t, wDeny.Body.Bytes())
	if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, rDeny.ApprovalRequestID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "deny",
		Comment:         "Keep visible",
	}); err != nil {
		t.Fatalf("DecideDecision(deny): %v", err)
	}
	_ = doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_deny","memo_markdown":"Bump after deny"}`, nil)
	denyRetry := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", denyBody, nil)
	assertHideAgentError(t, denyRetry.Code, denyRetry.Header(), denyRetry.Body.String(), http.StatusConflict, "conflict", "denied replay after version bump")

	stExp0, err := f.mw.InspectCaptureState(ctx, f.actor1.tenantID, f.actor1.humanActorID, "cap_pg_expire")
	if err != nil {
		t.Fatal(err)
	}
	expBody := `{"capture_id":"cap_pg_expire","expected_state_version":"` + stExp0.HideStateVersion + `","operation_id":"op_pg_exp_1"}`
	wExp := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", expBody, nil)
	if wExp.Code != http.StatusOK {
		t.Fatalf("expire create = %d %s", wExp.Code, wExp.Body.String())
	}
	rExp := decodePendingConfirmation(t, wExp.Body.Bytes())
	if _, err := f.pool.Exec(ctx, `UPDATE decisions SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, rExp.ApprovalRequestID); err != nil {
		t.Fatalf("expire decision: %v", err)
	}
	_ = doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_expire","memo_markdown":"Bump after expire"}`, nil)
	expRetry := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", expBody, nil)
	assertHideAgentError(t, expRetry.Code, expRetry.Header(), expRetry.Body.String(), http.StatusConflict, "conflict", "expired replay after version bump")

	// 5. Cross-tier Tier B -> Tier C conflict on already-hidden capture returns 409 idempotency_conflict (not version_conflict).
	memoCross := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_cross","memo_markdown":"Tier B op","operation_id":"op_pg_tierb_1"}`, nil)
	if memoCross.Code != http.StatusOK {
		t.Fatalf("tier B memo = %d %s", memoCross.Code, memoCross.Body.String())
	}
	if _, err := f.pool.Exec(ctx, `INSERT INTO hidden_meetings (tenant_id, owner_actor_id, capture_session_id) VALUES ($1, $2, $3)`,
		f.actor1.tenantID, f.actor1.humanActorID, "cap_pg_cross"); err != nil {
		t.Fatalf("hide cap_pg_cross: %v", err)
	}
	hideCross := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_cross","operation_id":"op_pg_tierb_1"}`, nil)
	assertHideAgentError(t, hideCross.Code, hideCross.Header(), hideCross.Body.String(), http.StatusConflict, "idempotency_conflict", "cross-tier on hidden capture")

	// 6. dry_run does not mutate command_replays or create decisions, and fresh stale op_id is not poisoned.
	staleTok := meetingworkspace.HideStateVersion("cap_pg_bump_ver", false, 99, 0)
	dryStale := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_bump_ver","expected_state_version":"`+staleTok+`","operation_id":"op_pg_bump_1","dry_run":true}`, nil)
	assertHideAgentError(t, dryStale.Code, dryStale.Header(), dryStale.Body.String(), http.StatusConflict, "version_conflict", "dry_run stale version")

	freshStale := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_bump_ver","expected_state_version":"`+staleTok+`","operation_id":"op_pg_unpoisoned_1"}`, nil)
	assertHideAgentError(t, freshStale.Code, freshStale.Header(), freshStale.Body.String(), http.StatusConflict, "version_conflict", "fresh stale version")
	var poisonedCount int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM command_replays WHERE key = 'op_pg_unpoisoned_1'`).Scan(&poisonedCount); err != nil || poisonedCount != 0 {
		t.Fatalf("stale fresh op must not write command_replays: count=%d err=%v", poisonedCount, err)
	}

	// 7. Cross-actor isolation in real PG17.
	crossActorForeign := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a2",
		`{"capture_id":"cap_pg_bump_ver","operation_id":"op_pg_bump_1"}`, nil)
	assertHideAgentError(t, crossActorForeign.Code, crossActorForeign.Header(), crossActorForeign.Body.String(), http.StatusNotFound, "not_found", "actor2 foreign capture")

	crossActorOwn := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a2",
		`{"capture_id":"cap_pg_actor2","operation_id":"op_pg_bump_1"}`, nil)
	if crossActorOwn.Code != http.StatusOK {
		t.Fatalf("actor2 own hide = %d %s", crossActorOwn.Code, crossActorOwn.Body.String())
	}
	rActor2 := decodePendingConfirmation(t, crossActorOwn.Body.Bytes())
	if rActor2.ApprovalRequestID == rBump1.ApprovalRequestID {
		t.Fatalf("actor2 unexpectedly replayed actor1 decision %q", rBump1.ApprovalRequestID)
	}
}

func TestAgentMeetingHideIdempotencyPostgresConcurrentRetriesRace(t *testing.T) {
	t.Parallel()

	f := newHidePGFixture(t, "conc")
	ctx := t.Context()
	f.seedCapture(t, f.actor1, "cap_pg_conc")

	st0, err := f.mw.InspectCaptureState(ctx, f.actor1.tenantID, f.actor1.humanActorID, "cap_pg_conc")
	if err != nil {
		t.Fatal(err)
	}
	body := `{"capture_id":"cap_pg_conc","expected_state_version":"` + st0.HideStateVersion + `","rationale":"Concurrent PG hide","operation_id":"op_pg_conc_1"}`

	runBurst := func(workers int) []CliPendingConfirmationResponse {
		t.Helper()
		start := make(chan struct{})
		results := make([]CliPendingConfirmationResponse, workers)
		errs := make([]string, workers)
		var wg sync.WaitGroup
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				w := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_pg_a1", body, nil)
				if w.Code != http.StatusOK {
					errs[idx] = fmt.Sprintf("worker %d status=%d body=%s", idx, w.Code, w.Body.String())
					return
				}
				var r CliPendingConfirmationResponse
				if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
					errs[idx] = fmt.Sprintf("worker %d decode err=%v body=%s", idx, err, w.Body.String())
					return
				}
				results[idx] = r
			}(i)
		}
		close(start)
		wg.Wait()
		for _, e := range errs {
			if e != "" {
				t.Fatal(e)
			}
		}
		return results
	}

	wave1 := runBurst(8)
	wantID := wave1[0].ApprovalRequestID
	wantMsg := wave1[0].MessageID
	if wantID == "" || f.decisionCount(t, f.actor1.tenantID) != 1 {
		t.Fatalf("wave1 want 1 decision and non-empty id, got id=%q decisions=%d", wantID, f.decisionCount(t, f.actor1.tenantID))
	}
	for i, r := range wave1 {
		if r.Status != "pending_confirmation" || r.ApprovalRequestID != wantID || r.MessageID != wantMsg {
			t.Fatalf("wave1[%d]=%+v want id=%q msg=%q", i, r, wantID, wantMsg)
		}
	}

	// Real PutMemoAgent bumps HideStateVersion, then 8 concurrent identical retries all replay the same decision.
	memoW := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_pg_a1",
		`{"capture_id":"cap_pg_conc","memo_markdown":"Bump between concurrent waves"}`, nil)
	if memoW.Code != http.StatusOK {
		t.Fatalf("memo bump = %d %s", memoW.Code, memoW.Body.String())
	}
	wave2 := runBurst(8)
	if f.decisionCount(t, f.actor1.tenantID) != 1 {
		t.Fatalf("wave2 decisions=%d want 1", f.decisionCount(t, f.actor1.tenantID))
	}
	for i, r := range wave2 {
		if r.Status != "pending_confirmation" || r.ApprovalRequestID != wantID || r.MessageID != wantMsg {
			t.Fatalf("wave2[%d]=%+v want id=%q msg=%q", i, r, wantID, wantMsg)
		}
	}
}

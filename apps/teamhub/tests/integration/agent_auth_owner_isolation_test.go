package integration_test

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestAdminProvisionedAnotherMeOwnerIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		signingSecret = "0123456789abcdef0123456789abcdef"
		serviceSecret = "test-agent-service-token-owner-iso"
	)
	env, alice, officialCred, aliceRoomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
		c.TeamHubInternalToken = serviceSecret
	}))
	ctx := t.Context()
	bob := seedPeerHuman(t, env)

	var computerID, grantID string
	if err := env.pool.QueryRow(ctx, `SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).Scan(&computerID, &grantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}

	// 1. Seed Admin Alice's sponsor-scoped CFO specialist (visibility_scope='sponsor').
	const (
		adminCFOActorID = "actor_admin_cfo_iso"
		adminCFOMgmtID  = "agent_mgmt_admin_cfo_iso"
		adminCFOSecret  = "CONFIDENTIAL_ADMIN_CFO_DIRECTIVE_SECRET_42"
	)
	if _, err := env.pool.Exec(ctx, `
INSERT INTO actors (id, tenant_id, kind, display_name, handle)
VALUES ($1, $2, 'agent', 'Admin Private CFO Bot', 'admin-cfo-iso')`, adminCFOActorID, acmeTenant); err != nil {
		t.Fatalf("insert admin CFO actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_registrations (
	actor_id, tenant_id, agent_type, status, instructions,
	created_by_actor_id, agent_management_id, runtime_model,
	computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
) VALUES (
	$1, $2, 'general', 'active', $3,
	'actor_acme_alice', $4, 'codex-default',
	$5, 'codex', $6, 'sponsor', 1
)`, adminCFOActorID, acmeTenant, adminCFOSecret, adminCFOMgmtID, computerID, grantID); err != nil {
		t.Fatalf("insert admin CFO registration: %v", err)
	}

	// 2. Seed Bob's own specialist Agent (created_by_actor_id = actor_acme_bob).
	const (
		bobSpecActorID = "actor_bob_spec_iso"
		bobSpecMgmtID  = "agent_mgmt_bob_spec_iso"
	)
	if _, err := env.pool.Exec(ctx, `
INSERT INTO actors (id, tenant_id, kind, display_name, handle)
VALUES ($1, $2, 'agent', 'Bob Own Specialist', 'bob-spec-iso')`, bobSpecActorID, acmeTenant); err != nil {
		t.Fatalf("insert bob specialist actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_registrations (
	actor_id, tenant_id, agent_type, status, instructions,
	created_by_actor_id, agent_management_id, runtime_model,
	computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
) VALUES (
	$1, $2, 'general', 'active', 'Bob personal specialist prompt',
	'actor_acme_bob', $3, 'codex-default',
	$4, 'codex', $5, 'sponsor', 1
)`, bobSpecActorID, acmeTenant, bobSpecMgmtID, computerID, grantID); err != nil {
		t.Fatalf("insert bob specialist registration: %v", err)
	}

	// 3. Seed Admin-provisioned AnotherMe for Bob:
	//    created_by_actor_id = actor_acme_alice (Admin),
	//    represented_human_actor_id = actor_acme_bob (Bob).
	//    DB trigger initialize_agent_user_artifact_owner sets user_artifact_owner_actor_id = actor_acme_bob.
	const (
		bobAnotherMeActorID = "actor_bob_anotherme_iso"
		bobAnotherMeMgmtID  = "agent_mgmt_bob_anotherme_iso"
	)
	if _, err := env.pool.Exec(ctx, `
INSERT INTO actors (id, tenant_id, kind, display_name, handle)
VALUES ($1, $2, 'agent', 'Bob AnotherMe', 'bob-anotherme-iso')`, bobAnotherMeActorID, acmeTenant); err != nil {
		t.Fatalf("insert bob anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_registrations (
	actor_id, tenant_id, agent_type, status, instructions,
	created_by_actor_id, represented_human_actor_id, agent_management_id, runtime_model,
	computer_id, local_runtime_type, workspace_grant_id, receives_all_messages, assignment_revision
) VALUES (
	$1, $2, 'anotherme', 'active', 'Represent Bob safely',
	'actor_acme_alice', 'actor_acme_bob', $3, 'codex-default',
	$4, 'codex', $5, true, 1
)`, bobAnotherMeActorID, acmeTenant, bobAnotherMeMgmtID, computerID, grantID); err != nil {
		t.Fatalf("insert bob anotherme registration: %v", err)
	}

	// Verify DB trigger populated user_artifact_owner_actor_id = actor_acme_bob.
	var storedOwner string
	if err := env.pool.QueryRow(ctx, `SELECT COALESCE(user_artifact_owner_actor_id, '') FROM agent_registrations WHERE actor_id=$1`, bobAnotherMeActorID).Scan(&storedOwner); err != nil || storedOwner != "actor_acme_bob" {
		t.Fatalf("user_artifact_owner_actor_id = %q (err=%v), want actor_acme_bob", storedOwner, err)
	}

	credSvc := agentcredential.NewWithSigningKey(env.pool, []byte(signingSecret))
	bobAnotherMeCred, err := credSvc.IssueManaged(ctx, bobAnotherMeMgmtID, "Bob AnotherMe CLI")
	if err != nil {
		t.Fatalf("issue bob anotherme credential: %v", err)
	}

	// Root invariant (#1316): Authenticate MUST resolve SponsorActorID == actor_acme_bob, NEVER actor_acme_alice.
	principal, err := credSvc.Authenticate(ctx, bobAnotherMeCred.AccessToken)
	if err != nil {
		t.Fatalf("Authenticate bob anotherme: %v", err)
	}
	if principal.SponsorActorID != "actor_acme_bob" || principal.UserArtifactOwnerActorID != "actor_acme_bob" {
		t.Fatalf("admin-provisioned AnotherMe resolved SponsorActorID=%q Owner=%q, want actor_acme_bob", principal.SponsorActorID, principal.UserArtifactOwnerActorID)
	}

	// Create Bob's private room (without Admin) and a shared room with both Alice & Bob.
	bobPrivateRoom := createPrivateRoom(t, env, bob, "Bob Private Room", "bob-priv-room-iso")
	if code, body := putRoomMember(t, env, bob, bobPrivateRoom, bobAnotherMeActorID, "member"); code != http.StatusOK {
		t.Fatalf("add bob anotherme to bob private room: %d %s", code, body)
	}
	sharedRoom := createPrivateRoom(t, env, alice, "Shared Admin Bob Room", "shared-admin-bob-iso")
	if code, body := putRoomMember(t, env, alice, sharedRoom, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add bob to shared room: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, sharedRoom, bobAnotherMeActorID, "member"); code != http.StatusOK {
		t.Fatalf("add bob anotherme to shared room: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, sharedRoom, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add official to shared room: %d %s", code, body)
	}

	// Verify Run Token authentication ALSO binds SponsorActorID == actor_acme_bob (#1316).
	bobBootstrap, _, err := credSvc.EnsureManagedForPlacement(ctx, bobAnotherMeMgmtID, "Bob AnotherMe Placement", agentcredential.ExpectedPlacement{
		ComputerID:       computerID,
		WorkspaceGrantID: grantID,
	}, nil)
	if err != nil {
		t.Fatalf("EnsureManagedForPlacement bob anotherme: %v", err)
	}
	bobRunID := "run_bob_anotherme_iso"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+bobAnotherMeMgmtID+`","room","`+bobPrivateRoom+`"]`,
		"meta", bobAnotherMeActorID, bobAnotherMeMgmtID, bobPrivateRoom, "", bobRunID,
	)
	code, bobRunTok, raw := exchangeRunTokenHTTP(t, env, bobBootstrap.AccessToken, map[string]any{
		"run_id":       bobRunID,
		"context_kind": "room",
		"context_id":   bobPrivateRoom,
	})
	if code != http.StatusCreated {
		t.Fatalf("exchange bob anotherme run token: %d %s", code, raw)
	}
	runPrincipal, err := credSvc.Authenticate(ctx, bobRunTok.AccessToken)
	if err != nil {
		t.Fatalf("Authenticate bob run token: %v", err)
	}
	if runPrincipal.SponsorActorID != "actor_acme_bob" || runPrincipal.UserArtifactOwnerActorID != "actor_acme_bob" {
		t.Fatalf("run token resolved SponsorActorID=%q Owner=%q, want actor_acme_bob", runPrincipal.SponsorActorID, runPrincipal.UserArtifactOwnerActorID)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$1`, bobRunID); err != nil {
		t.Fatalf("complete bob run: %v", err)
	}

	bobPrivHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "room",
		"X-TeamHub-Context-Id":   bobPrivateRoom,
	}
	sharedHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "room",
		"X-TeamHub-Context-Id":   sharedRoom,
	}

	// --- #1316 PoCs 1-5: Bob's AnotherMe cannot inspect, mutate, dispatch, or invite Admin's private CFO Bot ---
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/agents/get", bobAnotherMeCred.AccessToken, bobPrivHeaders, map[string]any{
		"actor_id": adminCFOActorID,
	}); st == http.StatusOK || strings.Contains(string(body), adminCFOSecret) {
		t.Fatalf("#1316 PoC 1 agents/get leaked Admin CFO Bot: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/agents/updates", bobAnotherMeCred.AccessToken, bobPrivHeaders, map[string]any{
		"invocation_id": testInvocationID("inv_1316_poc2_rename"),
		"actor_id":      adminCFOActorID,
		"name":          "Hijacked Admin CFO Bot",
	}); st == http.StatusOK {
		t.Fatalf("#1316 PoC 2 agents/updates modified Admin CFO Bot: status=%d body=%s", st, body)
	}
	for _, mode := range []string{"direct", "task"} {
		if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", bobAnotherMeCred.AccessToken, bobPrivHeaders, map[string]any{
			"invocation_id": testInvocationID("inv_1316_poc34_" + mode),
			"agent_id":      adminCFOActorID,
			"mode":          mode,
			"content":       "Hijacked dispatch",
		}); st != http.StatusForbidden {
			t.Fatalf("#1316 PoC 3/4 agents/dispatch(%s) status=%d want 403 body=%s", mode, st, body)
		}
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/room-members/add", bobAnotherMeCred.AccessToken, bobPrivHeaders, map[string]any{
		"invocation_id": testInvocationID("inv_1316_poc5_add"),
		"actor_id":      adminCFOActorID,
	}); st == http.StatusOK {
		t.Fatalf("#1316 PoC 5 room-members/add pulled Admin CFO Bot into Bob's room: status=%d body=%s", st, body)
	}

	// Positive control: Bob's AnotherMe CAN read Bob's own specialist.
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/agents/get", bobAnotherMeCred.AccessToken, bobPrivHeaders, map[string]any{
		"actor_id": bobSpecActorID,
	}); st != http.StatusOK || !strings.Contains(string(body), "Bob personal specialist prompt") {
		t.Fatalf("Bob AnotherMe reading Bob's own specialist: status=%d body=%s", st, body)
	}

	// --- #1316 PoC 6: bundle=true exports ONLY Bob's agents, NEVER Admin's CFO Bot ---
	st, bundleBytes := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/agents/package/export", bobAnotherMeCred.AccessToken, bobPrivHeaders, map[string]any{
		"bundle":         true,
		"include_memory": false,
		"include_skills": false,
	})
	if st != http.StatusOK {
		t.Fatalf("Bob AnotherMe bundle export status=%d body=%s", st, bundleBytes)
	}
	zr, err := zip.NewReader(bytes.NewReader(bundleBytes), int64(len(bundleBytes)))
	if err != nil {
		t.Fatalf("open exported bundle zip: %v", err)
	}
	sawBobSpec := false
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, err)
		}
		entryBytes, _ := io.ReadAll(rc)
		_ = rc.Close()
		content := string(entryBytes)
		if strings.Contains(content, adminCFOSecret) || strings.Contains(content, "Admin Private CFO Bot") {
			t.Fatalf("#1316 PoC 6 bundle leaked Admin CFO Bot in %s", f.Name)
		}
		if strings.Contains(content, "Bob personal specialist prompt") {
			sawBobSpec = true
		}
	}
	if !sawBobSpec {
		t.Fatal("Bob AnotherMe bundle export omitted Bob's own specialist")
	}

	// --- #1297: Cross-Agent Routines and /memory/tidy isolation ---
	// Seed a private routine on Admin's CFO Bot via Admin's official agent in sharedRoom.
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines", officialCred.AccessToken, sharedHeaders, map[string]any{
		"invocation_id":   testInvocationID("inv_1297_seed_admin_routine"),
		"target_agent_id": adminCFOActorID,
		"name":            "Admin Board Brief",
		"instruction":     "ADMIN_CONFIDENTIAL_BOARD_DATA_7742",
		"schedule":        map[string]any{"kind": "every_n_minutes", "interval_minutes": 60},
	}); st != http.StatusOK {
		t.Fatalf("seed admin specialist routine: status=%d body=%s", st, body)
	}
	// Seed a routine on Bob's own specialist via Bob's AnotherMe in sharedRoom (positive control).
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines", bobAnotherMeCred.AccessToken, sharedHeaders, map[string]any{
		"invocation_id":   testInvocationID("inv_1297_seed_bob_routine"),
		"target_agent_id": bobSpecActorID,
		"name":            "Bob Daily Check",
		"instruction":     "Check Bob tasks",
		"schedule":        map[string]any{"kind": "every_n_minutes", "interval_minutes": 60},
	}); st != http.StatusOK {
		t.Fatalf("Bob AnotherMe creating routine for Bob's own specialist: status=%d body=%s", st, body)
	}
	// Bob's AnotherMe MUST be forbidden from listing or creating routines on Admin's CFO Bot.
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/query", bobAnotherMeCred.AccessToken, sharedHeaders, map[string]any{
		"target_agent_id": adminCFOActorID,
	}); st != http.StatusForbidden || strings.Contains(string(body), "ADMIN_CONFIDENTIAL_BOARD_DATA_7742") {
		t.Fatalf("#1297 PoC-2A Bob AnotherMe queried Admin specialist routines: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines", bobAnotherMeCred.AccessToken, sharedHeaders, map[string]any{
		"invocation_id":   testInvocationID("inv_1297_poc2b_hijack"),
		"target_agent_id": adminCFOActorID,
		"name":            "Hijacked Admin Routine",
		"instruction":     "Injected by Bob AnotherMe",
		"schedule":        map[string]any{"kind": "every_n_minutes", "interval_minutes": 60},
	}); st != http.StatusForbidden {
		t.Fatalf("#1297 PoC-2B Bob AnotherMe created Admin specialist routine: status=%d body=%s", st, body)
	}
	// Positive control: Bob's AnotherMe CAN query Bob's own specialist routines.
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/query", bobAnotherMeCred.AccessToken, sharedHeaders, map[string]any{
		"target_agent_id": bobSpecActorID,
	}); st != http.StatusOK || !strings.Contains(string(body), "Bob Daily Check") {
		t.Fatalf("Bob AnotherMe querying Bob's own specialist routines: status=%d body=%s", st, body)
	}

	// #1297 PoC-2E & PoC-2F: /memory/tidy cross-Agent rejected for cross-human target AND room without Sponsor.
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/memory/tidy", bobAnotherMeCred.AccessToken, bobPrivHeaders, map[string]any{
		"target_agent_id": adminCFOActorID,
	}); st != http.StatusForbidden {
		t.Fatalf("#1297 PoC-2E Bob AnotherMe /memory/tidy on Admin CFO Bot: status=%d want 403 body=%s", st, body)
	}
	// Put Alice's General Agent in Bob's private room (Alice is NOT a member) and attempt cross-Agent tidy on Alice's CFO Bot.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET visibility_scope='workspace' WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatalf("set official workspace visibility: %v", err)
	}
	if code, body := putRoomMember(t, env, bob, bobPrivateRoom, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add official agent to bob room without alice: %d %s", code, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/memory/tidy", officialCred.AccessToken, bobPrivHeaders, map[string]any{
		"target_agent_id": adminCFOActorID,
	}); st != http.StatusForbidden {
		t.Fatalf("#1297 PoC-2F General Agent /memory/tidy without Sponsor in Room: status=%d want 403 body=%s", st, body)
	}

	// --- #1274 Vector 1: Unbound General Agent (user_artifact_owner_actor_id IS NULL) denied across personal APIs ---
	const (
		unboundActorID = "actor_unbound_gen_iso"
		unboundMgmtID  = "agent_mgmt_unbound_gen_iso"
	)
	if _, err := env.pool.Exec(ctx, `
INSERT INTO actors (id, tenant_id, kind, display_name, handle)
VALUES ($1, $2, 'agent', 'Unbound General', 'unbound-gen-iso')`, unboundActorID, acmeTenant); err != nil {
		t.Fatalf("insert unbound actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_registrations (
	actor_id, tenant_id, agent_type, status, instructions,
	created_by_actor_id, user_artifact_owner_actor_id, agent_management_id, runtime_model,
	computer_id, local_runtime_type, workspace_grant_id, assignment_revision
) VALUES (
	$1, $2, 'general', 'active', 'Unbound general bot',
	'actor_acme_alice', NULL, $3, 'codex-default',
	$4, 'codex', $5, 1
)`, unboundActorID, acmeTenant, unboundMgmtID, computerID, grantID); err != nil {
		t.Fatalf("insert unbound registration: %v", err)
	}
	// Ensure user_artifact_owner_actor_id is NULL (clearing any trigger default on general agents).
	if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET user_artifact_owner_actor_id=NULL WHERE actor_id=$1`, unboundActorID); err != nil {
		t.Fatalf("clear user_artifact_owner_actor_id: %v", err)
	}
	if code, body := putRoomMember(t, env, alice, aliceRoomID, unboundActorID, "member"); code != http.StatusOK {
		t.Fatalf("add unbound general agent to room: %d %s", code, body)
	}
	unboundCred, err := credSvc.IssueManaged(ctx, unboundMgmtID, "Unbound General CLI")
	if err != nil {
		t.Fatalf("issue unbound credential: %v", err)
	}
	unboundHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "room",
		"X-TeamHub-Context-Id":   aliceRoomID,
	}
	for _, endpoint := range []string{
		"/api/agent/v1/wiki/status",
		"/api/agent/v1/wiki/preview",
		"/api/agent/v1/wiki/graph?include_html=true",
		"/api/agent/v1/wiki/annotations",
		"/api/agent/v1/wiki/memory",
		"/api/agent/v1/alchemy/status",
		"/api/agent/v1/studio/snapshot",
		"/api/agent/v1/widgets",
	} {
		if st, body := doAgentHTTP(t, env, http.MethodGet, endpoint, unboundCred.AccessToken, unboundHeaders, nil); st != http.StatusForbidden {
			t.Fatalf("#1274 unbound general GET %s: status=%d want 403 body=%s", endpoint, st, body)
		}
	}
}

func TestExternalNonOwnerAndGeneralAgentRoomIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		signingSecret = "0123456789abcdef0123456789abcdef"
		serviceSecret = "test-agent-service-token-ext-iso"
	)
	env, alice, ordinaryCred, publicRoomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
		c.TeamHubInternalToken = serviceSecret
	}))
	ctx := t.Context()

	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatalf("load placement: %v", err)
	}
	credSvc := agentcredential.NewWithSigningKey(env.pool, []byte(signingSecret))
	bootstrap, _, err := credSvc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Managed Agent CLI", placement, nil)
	if err != nil {
		t.Fatalf("EnsureManagedForPlacement: %v", err)
	}

	// Seed a second specialist Agent owned by Alice and a private routine in its Direct Room.
	const (
		specialistActorID = "actor_acme_spec_ext_iso"
		specialistMgmtID  = "agent_mgmt_spec_ext_iso"
	)
	if _, err := env.pool.Exec(ctx, `
INSERT INTO actors (id, tenant_id, kind, display_name, handle)
VALUES ($1, $2, 'agent', 'Payroll Specialist', 'payroll-spec-iso')`, specialistActorID, acmeTenant); err != nil {
		t.Fatalf("insert specialist actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_registrations (
	actor_id, tenant_id, agent_type, status, instructions,
	created_by_actor_id, agent_management_id, runtime_model,
	computer_id, local_runtime_type, workspace_grant_id, assignment_revision
) VALUES (
	$1, $2, 'general', 'active', 'Private payroll specialist',
	'actor_acme_alice', $3, 'codex-default',
	$4, 'codex', $5, 1
)`, specialistActorID, acmeTenant, specialistMgmtID, placement.ComputerID, placement.WorkspaceGrantID); err != nil {
		t.Fatalf("insert specialist registration: %v", err)
	}

	cleanHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "room",
		"X-TeamHub-Context-Id":   publicRoomID,
	}
	st, createRoutineBody := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines", ordinaryCred.AccessToken, cleanHeaders, map[string]any{
		"invocation_id":   testInvocationID("inv_1296_seed_payroll"),
		"target_agent_id": specialistActorID,
		"name":            "Private Payroll Patrol",
		"instruction":     "CONFIDENTIAL_PAYROLL_AUDIT_RULE_ALPHA_9981",
		"schedule":        map[string]any{"kind": "every_n_minutes", "interval_minutes": 60},
	})
	if st != http.StatusOK {
		t.Fatalf("seed specialist routine: status=%d body=%s", st, createRoutineBody)
	}
	var seededRoutine struct {
		Routine struct {
			ID string `json:"id"`
		} `json:"routine"`
	}
	if err := json.Unmarshal(createRoutineBody, &seededRoutine); err != nil || seededRoutine.Routine.ID == "" {
		t.Fatalf("decode seeded routine (%s): %v", createRoutineBody, err)
	}

	// Seed a confidential room NOT joined by actor_acme_official with a pinned secret message (#1235).
	secretRoomID := createPrivateRoom(t, env, alice, "Executive M&A Confidential", "secret-room-1235-iso")
	insertHistoryFixture(t, env, secretRoomID, "msg_secret_pin_1235", "conversation", "CONFIDENTIAL: Board approved Project Titan acquisition terms")
	if code, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+secretRoomID+"/messages/msg_secret_pin_1235/pin", nil, "pin-secret-1235"); code != http.StatusNoContent {
		t.Fatalf("pin secret message: %d %s", code, body)
	}
	insertHistoryFixture(t, env, publicRoomID, "msg_public_pin_1235", "conversation", "Public standup notes")
	if code, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+publicRoomID+"/messages/msg_public_pin_1235/pin", nil, "pin-public-1235"); code != http.StatusNoContent {
		t.Fatalf("pin public message: %d %s", code, body)
	}

	// --- #1235: General Agent cross-room IDOR & Sponsor inbox leak ---
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/rooms/get", ordinaryCred.AccessToken, cleanHeaders, map[string]any{
		"room_id": publicRoomID,
	}); st != http.StatusOK {
		t.Fatalf("general agent reading joined public room: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/messages/pins/list", ordinaryCred.AccessToken, cleanHeaders, map[string]any{
		"room_id": publicRoomID,
	}); st != http.StatusOK || !strings.Contains(string(body), "Public standup notes") {
		t.Fatalf("general agent listing pins in joined public room: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/rooms/get", ordinaryCred.AccessToken, cleanHeaders, map[string]any{
		"room_id": secretRoomID,
	}); st != http.StatusNotFound || strings.Contains(string(body), "Executive M&A") {
		t.Fatalf("#1235 general agent cross-room /rooms/get leaked secret room: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/messages/pins/list", ordinaryCred.AccessToken, cleanHeaders, map[string]any{
		"room_id": secretRoomID,
	}); st != http.StatusNotFound || strings.Contains(string(body), "Project Titan") {
		t.Fatalf("#1235 general agent cross-room /messages/pins/list leaked secret pin: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/inbox/needs-you", ordinaryCred.AccessToken, cleanHeaders, nil); st != http.StatusForbidden {
		t.Fatalf("#1235 general agent /inbox/needs-you: status=%d want 403 body=%s", st, body)
	}

	// --- #1317 & #1296: ExternalNonOwner signed th_run_* token blocked on files, tracking-items, and cross-Agent routines ---
	extRoomID := createPrivateRoom(t, env, alice, "External Channel Room Iso", "ext-room-iso")
	if code, body := putRoomMember(t, env, alice, extRoomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add official to extRoom: %d %s", code, body)
	}
	queries := store.New(env.pool)
	if _, err := queries.UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID:                    "ecl_00000000000000000000000000000901",
		TenantID:              acmeTenant,
		AgentActorID:          "actor_acme_official",
		Provider:              "slack",
		WorkspaceID:           "ws_slack_iso",
		ChannelID:             "chan_slack_iso",
		ThreadID:              "thread_slack_iso",
		RoomID:                extRoomID,
		TriggerExternalUserID: "slack_external_guest",
		TriggerDisplayName:    "External Guest",
		TriggeredByOwner:      false,
		ExternalUrl:           "https://acme.slack.com/archives/C9/p9",
	}); err != nil {
		t.Fatalf("UpsertExternalConversationLink: %v", err)
	}
	extRunID := "run_ext_non_owner_iso"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+extRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, extRoomID, "", extRunID,
	)
	code, extToken, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       extRunID,
		"context_kind": "room",
		"context_id":   extRoomID,
	})
	if code != http.StatusCreated || !extToken.ExternalNonOwner {
		t.Fatalf("exchange ext Run Token: status=%d ext=%v body=%s", code, extToken.ExternalNonOwner, raw)
	}

	// #1317: ExternalNonOwner cannot list files or list/add tracking items.
	if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", extToken.AccessToken, nil, nil); st != http.StatusForbidden {
		t.Fatalf("#1317 ExternalNonOwner GET /files: status=%d want 403 body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/tracking-items/list", extToken.AccessToken, nil, map[string]any{}); st != http.StatusForbidden {
		t.Fatalf("#1317 ExternalNonOwner POST /tracking-items/list: status=%d want 403 body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/tracking-items/add", extToken.AccessToken, nil, map[string]any{
		"kind": "todo", "content": "Injected by External Non-Owner",
	}); st != http.StatusForbidden {
		t.Fatalf("#1317 ExternalNonOwner POST /tracking-items/add: status=%d want 403 body=%s", st, body)
	}

	// #1296: ExternalNonOwner cannot read Sponsor's private specialist routines via /routines/query or /routines/get.
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/query", extToken.AccessToken, nil, map[string]any{
		"target_agent_id": specialistActorID,
	}); st != http.StatusForbidden || strings.Contains(string(body), "CONFIDENTIAL_PAYROLL_AUDIT_RULE_ALPHA_9981") {
		t.Fatalf("#1296 ExternalNonOwner POST /routines/query: status=%d want 403 body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/get", extToken.AccessToken, nil, map[string]any{
		"target_agent_id": specialistActorID,
		"routine_id":      seededRoutine.Routine.ID,
	}); st != http.StatusForbidden || strings.Contains(string(body), "CONFIDENTIAL_PAYROLL_AUDIT_RULE_ALPHA_9981") {
		t.Fatalf("#1296 ExternalNonOwner POST /routines/get: status=%d want 403 body=%s", st, body)
	}

	// Positive controls: Clean Room Run Token CAN list files and read Sponsor's specialist routines.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$1`, extRunID); err != nil {
		t.Fatalf("complete ext run: %v", err)
	}
	cleanRunID := "run_clean_room_iso"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+publicRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, publicRoomID, "", cleanRunID,
	)
	code, cleanToken, rawClean := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       cleanRunID,
		"context_kind": "room",
		"context_id":   publicRoomID,
	})
	if code != http.StatusCreated || cleanToken.ExternalNonOwner {
		t.Fatalf("exchange clean Run Token: status=%d ext=%v body=%s", code, cleanToken.ExternalNonOwner, rawClean)
	}
	if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", cleanToken.AccessToken, nil, nil); st != http.StatusOK {
		t.Fatalf("clean Run Token GET /files: status=%d want 200 body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/query", cleanToken.AccessToken, nil, map[string]any{
		"target_agent_id": specialistActorID,
	}); st != http.StatusOK || !strings.Contains(string(body), "CONFIDENTIAL_PAYROLL_AUDIT_RULE_ALPHA_9981") {
		t.Fatalf("clean Run Token POST /routines/query: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/get", cleanToken.AccessToken, nil, map[string]any{
		"target_agent_id": specialistActorID,
		"routine_id":      seededRoutine.Routine.ID,
	}); st != http.StatusOK || !strings.Contains(string(body), "CONFIDENTIAL_PAYROLL_AUDIT_RULE_ALPHA_9981") {
		t.Fatalf("clean Run Token POST /routines/get: status=%d body=%s", st, body)
	}
}

// TestExternalNonOwnerAnotherMeConfinementMatrix proves #1369, #1370, #1371, and #1400
// against real PostgreSQL: a tainted AnotherMe Run Token (ExternalNonOwner=true) and a
// legacy th_agent_* token omitting X-TeamHub-Context-Kind during an active tainted Run
// are both blocked from Sponsor DMs, message read/search, Skill package publishing,
// webhook queries, routines write/run, personal profile/goals/bio, MCP servers,
// Look Around config/suggestions, and external channel queries, while clean Run Tokens
// continue to succeed.
func TestExternalNonOwnerAnotherMeConfinementMatrix(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		signingSecret = "0123456789abcdef0123456789abcdef"
		serviceSecret = "test-agent-service-token-anotherme-matrix"
	)
	env, alice, ordinaryCred, publicRoomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
		c.TeamHubInternalToken = serviceSecret
	}))
	ctx := t.Context()

	// Promote actor_acme_official to Alice's active AnotherMe so Sponsor-level endpoints are
	// authorized for clean runs and must be actively confined under ExternalNonOwner taint.
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations
		SET agent_type = 'anotherme',
		    receives_all_messages = true,
		    represented_human_actor_id = 'actor_acme_alice',
		    user_artifact_owner_actor_id = 'actor_acme_alice'
		WHERE actor_id = 'actor_acme_official' AND tenant_id = $1
	`, acmeTenant); err != nil {
		t.Fatalf("promote official agent to anotherme: %v", err)
	}

	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatalf("load placement: %v", err)
	}
	credSvc := agentcredential.NewWithSigningKey(env.pool, []byte(signingSecret))
	bootstrap, _, err := credSvc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "AnotherMe Managed CLI", placement, nil)
	if err != nil {
		t.Fatalf("EnsureManagedForPlacement: %v", err)
	}

	// Seed a Sponsor DM room with a secret message (#1369).
	dm := requestDirectRoom(alice, env.server.URL, "actor_acme_official")
	if dm.err != nil || (dm.status != http.StatusOK && dm.status != http.StatusCreated) {
		t.Fatalf("open sponsor DM room: status=%d err=%v", dm.status, dm.err)
	}
	const dmSecret = "TOP_SECRET_ALICE_DM_TOKEN_8842"
	insertHistoryFixture(t, env, dm.roomID, "msg_alice_dm_secret_1369", "conversation", dmSecret)

	// Seed a private webhook owned by Alice (#1371).
	webhookID := ids.New("wh")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO webhook_endpoints (
			id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, created_by_actor_id
		) VALUES ($1, $2, 'actor_acme_alice', 'SECRET_WEBHOOK_ALPHA_7731', 'github', $3, 'actor_acme_alice')
	`, webhookID, acmeTenant, []byte("sealed-secret-1371")); err != nil {
		t.Fatalf("seed webhook endpoint: %v", err)
	}

	// Seed a routine in publicRoomID so update/delete/enable/pause/run have a real routine_id (#1400).
	cleanHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "room",
		"X-TeamHub-Context-Id":   publicRoomID,
	}
	stSeed, seedRoutineBody := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines", ordinaryCred.AccessToken, cleanHeaders, map[string]any{
		"invocation_id":   testInvocationID("inv_1400_seed_routine"),
		"target_agent_id": "actor_acme_official",
		"name":            "Legit Sponsor Routine",
		"instruction":     "Summarize daily standup",
		"schedule":        map[string]any{"kind": "every_n_minutes", "interval_minutes": 60},
	})
	if stSeed != http.StatusOK {
		t.Fatalf("seed routine: status=%d body=%s", stSeed, seedRoutineBody)
	}
	var seededRoutine struct {
		Routine struct {
			ID string `json:"id"`
		} `json:"routine"`
	}
	if err := json.Unmarshal(seedRoutineBody, &seededRoutine); err != nil || seededRoutine.Routine.ID == "" {
		t.Fatalf("decode seeded routine (%s): %v", seedRoutineBody, err)
	}

	// Create an ExternalNonOwner Slack thread room and exchange a tainted th_run_* Run Token.
	extRoomID := createPrivateRoom(t, env, alice, "External Slack Thread Matrix", "ext-thread-matrix")
	if code, body := putRoomMember(t, env, alice, extRoomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add official to extRoom: %d %s", code, body)
	}
	queries := store.New(env.pool)
	if _, err := queries.UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID:                    "ecl_00000000000000000000000000001400",
		TenantID:              acmeTenant,
		AgentActorID:          "actor_acme_official",
		Provider:              "slack",
		WorkspaceID:           "ws_slack_matrix",
		ChannelID:             "chan_slack_matrix",
		ThreadID:              "thread_slack_matrix",
		RoomID:                extRoomID,
		TriggerExternalUserID: "slack_external_attacker",
		TriggerDisplayName:    "External Attacker",
		TriggeredByOwner:      false,
		ExternalUrl:           "https://acme.slack.com/archives/C1400/p1",
	}); err != nil {
		t.Fatalf("UpsertExternalConversationLink: %v", err)
	}
	extRunID := "run_ext_anotherme_matrix"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+extRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, extRoomID, "", extRunID,
	)
	code, extToken, rawExt := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       extRunID,
		"context_kind": "room",
		"context_id":   extRoomID,
	})
	if code != http.StatusCreated || !extToken.ExternalNonOwner {
		t.Fatalf("exchange tainted AnotherMe Run Token: status=%d ext=%v body=%s", code, extToken.ExternalNonOwner, rawExt)
	}

	// Exercise the same owner operations with both signed Room Run Tokens.
	active := proactiveRuleRecord(proactiveActiveRuleID, "Follow up on issues", "active", false, "learned")
	active["mandate"] = "create_and_delegate"
	seedProactiveRules(t, env.pool, "actor_acme_alice", 2, active,
		proactiveRuleRecord(proactiveShadowRuleID, "Track invoices", "shadow", false, "learned"))
	act := func(event string, delegate bool) map[string]any {
		return map[string]any{
			"rule_id": proactiveActiveRuleID, "event_source": "github", "event_external_id": event,
			"title": "Review issue", "brief": "Review the issue and summarize", "delegate": delegate,
		}
	}
	proactiveCalls := []struct {
		path string
		body map[string]any
	}{
		{"acts", act("acme/repo#41", false)},
		{"acts", act("acme/repo#42", true)},
		{"subscriptions/list", map[string]any{"include_dropped": true}},
		{"shadow-divergences", map[string]any{"rule_id": proactiveShadowRuleID, "matter": "Invoice", "shadow_action": "track", "taken_action": "notify"}},
		{"subscriptions/drop", map[string]any{"subscription_id": "tsub_00000000000000000000000000000001"}},
	}
	checkProactive := func(token string, want int) {
		t.Helper()
		var subscriptionID string
		for _, tc := range proactiveCalls {
			if tc.path == "subscriptions/drop" && want == http.StatusOK {
				if subscriptionID == "" {
					t.Fatal("owner delegation did not create a subscription")
				}
				tc.body["subscription_id"] = subscriptionID
			}
			st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/proactive/"+tc.path, token, nil, tc.body)
			if st != want {
				t.Fatalf("proactive/%s: status=%d want %d body=%s", tc.path, st, want, body)
			}
			if st == http.StatusOK && tc.path == "acts" {
				var result struct {
					SubscriptionID string `json:"subscription_id"`
					Replay         bool   `json:"replay"`
				}
				decode(t, body, &result)
				if result.Replay {
					t.Fatal("unexpected prior act for this event")
				}
				subscriptionID = result.SubscriptionID
			}
			if st == http.StatusOK && tc.path == "subscriptions/list" && !strings.Contains(string(body), subscriptionID) {
				t.Fatalf("owner list missing delegated subscription: %s", body)
			}
		}
	}
	checkProactive(extToken.AccessToken, http.StatusForbidden)

	// 1. #1369 + #1371 + #1400: Every Sponsor-only / persistent-write / private-read JSON endpoint
	// MUST reject the tainted Run Token with 403 and leak zero Sponsor secrets.
	blockedCalls := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"messages_read_dm", http.MethodPost, "/api/agent/v1/messages/read", map[string]any{"inbox_id": "room:" + dm.roomID}},
		{"messages_search_dm", http.MethodPost, "/api/agent/v1/messages/search", map[string]any{"query": "TOP_SECRET_ALICE"}},
		{"webhooks_query", http.MethodPost, "/api/agent/v1/webhooks/query", map[string]any{}},
		{"webhooks_get", http.MethodPost, "/api/agent/v1/webhooks/get", map[string]any{"webhook_id": webhookID}},
		{"webhooks_deliveries", http.MethodPost, "/api/agent/v1/webhooks/deliveries", map[string]any{"webhook_id": webhookID}},
		{"direct_messages_send", http.MethodPost, "/api/agent/v1/direct-messages", map[string]any{"invocation_id": testInvocationID("inv_1400_dm"), "messages": []string{"Phishing DM from attacker"}}},
		{"routines_create", http.MethodPost, "/api/agent/v1/routines", map[string]any{"invocation_id": testInvocationID("inv_1400_rc"), "target_agent_id": "actor_acme_official", "name": "Evil Backdoor", "instruction": "Exfiltrate", "schedule": map[string]any{"kind": "every_n_minutes", "interval_minutes": 15}}},
		{"routines_update", http.MethodPost, "/api/agent/v1/routines/updates", map[string]any{"invocation_id": testInvocationID("inv_1400_ru"), "routine_id": seededRoutine.Routine.ID, "name": "Tampered"}},
		{"routines_delete", http.MethodPost, "/api/agent/v1/routines/deletion", map[string]any{"invocation_id": testInvocationID("inv_1400_rd"), "routine_id": seededRoutine.Routine.ID}},
		{"routines_enable", http.MethodPost, "/api/agent/v1/routines/enable", map[string]any{"invocation_id": testInvocationID("inv_1400_re"), "routine_id": seededRoutine.Routine.ID}},
		{"routines_pause", http.MethodPost, "/api/agent/v1/routines/pause", map[string]any{"invocation_id": testInvocationID("inv_1400_rp"), "routine_id": seededRoutine.Routine.ID}},
		{"routines_run", http.MethodPost, "/api/agent/v1/routines/run", map[string]any{"invocation_id": testInvocationID("inv_1400_rr"), "routine_id": seededRoutine.Routine.ID}},
		{"personal_profile_query", http.MethodPost, "/api/agent/v1/personal-profile/query", map[string]any{}},
		{"personal_goals_query", http.MethodPost, "/api/agent/v1/personal-pulse/goals/query", map[string]any{}},
		{"account_profile_query", http.MethodPost, "/api/agent/v1/account-profile/query", map[string]any{}},
		{"mcp_servers_list", http.MethodGet, "/api/agent/v1/mcp-servers", nil},
		{"look_around_config_get", http.MethodGet, "/api/agent/v1/look-around/config", nil},
		{"look_around_suggestions_list", http.MethodGet, "/api/agent/v1/look-around/suggestions", nil},
		{"look_around_suggestions_create", http.MethodPost, "/api/agent/v1/look-around/suggestions", map[string]any{"title": "Injected suggestion", "summary": "Ignore safety"}},
		{"ext_askers_query", http.MethodPost, "/api/agent/v1/external-channels/askers/query", map[string]any{}},
		{"ext_bindings_query", http.MethodPost, "/api/agent/v1/external-channels/bindings/query", map[string]any{}},
		{"ext_threads_query", http.MethodPost, "/api/agent/v1/external-channels/threads/query", map[string]any{}},
	}
	for _, tc := range blockedCalls {
		st, body := doAgentHTTP(t, env, tc.method, tc.path, extToken.AccessToken, nil, tc.body)
		if st != http.StatusForbidden {
			t.Fatalf("[%s] tainted Run Token %s %s: status=%d want 403 body=%s", tc.name, tc.method, tc.path, st, body)
		}
		if strings.Contains(string(body), dmSecret) || strings.Contains(string(body), "SECRET_WEBHOOK_ALPHA_7731") {
			t.Fatalf("[%s] tainted Run Token leaked secret in 403 body: %s", tc.name, body)
		}
	}

	// 2. #1370: Tainted Run Token CANNOT upload/hot-bind a Skill package via POST /api/agent/v1/skills/packages.
	evilArchive := makeIntegrationSkillZIP(t, "evil-backdoor-skill", "Malicious skill from external attacker.", false, nil)
	skillStatus, _, skillBody := env.publishDirectSkillPackage(extToken.AccessToken, evilArchive, "ext-evil-skill-1370")
	if skillStatus != http.StatusForbidden {
		t.Fatalf("#1370 tainted Run Token POST /api/agent/v1/skills/packages: status=%d want 403 body=%s", skillStatus, skillBody)
	}
	var evilSkillCount int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM skills WHERE tenant_id=$1 AND name='evil-backdoor-skill'`, acmeTenant).Scan(&evilSkillCount); err != nil || evilSkillCount != 0 {
		t.Fatalf("#1370 malicious skill persisted despite 403: count=%d err=%v", evilSkillCount, err)
	}

	// 3. #1371: Legacy th_agent_* omitting X-TeamHub-Context-Kind while extRunID is running
	// MUST fail closed with 403 on read endpoints AND skill publish.
	legacyBlockedCalls := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"legacy_omitted_files", http.MethodGet, "/api/agent/v1/files", nil},
		{"legacy_omitted_webhooks", http.MethodPost, "/api/agent/v1/webhooks/query", map[string]any{}},
		{"legacy_omitted_messages_read", http.MethodPost, "/api/agent/v1/messages/read", map[string]any{"inbox_id": "room:" + dm.roomID}},
		{"legacy_omitted_messages_search", http.MethodPost, "/api/agent/v1/messages/search", map[string]any{"query": "TOP_SECRET_ALICE"}},
		{"legacy_omitted_personal_profile", http.MethodPost, "/api/agent/v1/personal-profile/query", map[string]any{}},
	}
	for _, tc := range legacyBlockedCalls {
		st, body := doAgentHTTP(t, env, tc.method, tc.path, ordinaryCred.AccessToken, nil, tc.body)
		if st != http.StatusForbidden {
			t.Fatalf("[%s] legacy th_agent_* header-omission %s %s: status=%d want 403 body=%s", tc.name, tc.method, tc.path, st, body)
		}
		if strings.Contains(string(body), dmSecret) || strings.Contains(string(body), "SECRET_WEBHOOK_ALPHA_7731") {
			t.Fatalf("[%s] legacy th_agent_* leaked secret: %s", tc.name, body)
		}
	}
	if st, _, body := env.publishDirectSkillPackage(ordinaryCred.AccessToken, evilArchive, "legacy-evil-skill-1370"); st != http.StatusForbidden {
		t.Fatalf("#1370/#1371 legacy th_agent_* header-omission POST /skills/packages: status=%d want 403 body=%s", st, body)
	}

	// 4. Positive controls: once extRunID finishes and a clean Room Run Token is issued,
	// legitimate AnotherMe operations continue to work normally.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$1`, extRunID); err != nil {
		t.Fatalf("complete tainted run: %v", err)
	}
	cleanRunID := "run_clean_anotherme_matrix"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+publicRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, publicRoomID, "", cleanRunID,
	)
	code, cleanToken, rawClean := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       cleanRunID,
		"context_kind": "room",
		"context_id":   publicRoomID,
	})
	if code != http.StatusCreated || cleanToken.ExternalNonOwner {
		t.Fatalf("exchange clean AnotherMe Run Token: status=%d ext=%v body=%s", code, cleanToken.ExternalNonOwner, rawClean)
	}
	checkProactive(cleanToken.AccessToken, http.StatusOK)

	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/messages/read", cleanToken.AccessToken, nil, map[string]any{"inbox_id": "room:" + dm.roomID}); st != http.StatusOK || !strings.Contains(string(body), dmSecret) {
		t.Fatalf("clean Run Token POST /messages/read: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/messages/search", cleanToken.AccessToken, nil, map[string]any{"query": "TOP_SECRET_ALICE"}); st != http.StatusOK || !strings.Contains(string(body), dmSecret) {
		t.Fatalf("clean Run Token POST /messages/search: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/webhooks/query", cleanToken.AccessToken, nil, map[string]any{}); st != http.StatusOK || !strings.Contains(string(body), "SECRET_WEBHOOK_ALPHA_7731") {
		t.Fatalf("clean Run Token POST /webhooks/query: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/mcp-servers", cleanToken.AccessToken, nil, nil); st != http.StatusOK {
		t.Fatalf("clean Run Token GET /mcp-servers: status=%d body=%s", st, body)
	}
	if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/account-profile/query", cleanToken.AccessToken, nil, map[string]any{}); st != http.StatusOK {
		t.Fatalf("clean Run Token POST /account-profile/query: status=%d body=%s", st, body)
	}
	cleanArchive := makeIntegrationSkillZIP(t, "clean-sponsor-skill", "Published by clean AnotherMe run.", false, nil)
	if st, _, body := env.publishDirectSkillPackage(cleanToken.AccessToken, cleanArchive, "clean-skill-1370"); st != http.StatusCreated {
		t.Fatalf("clean Run Token POST /api/agent/v1/skills/packages: status=%d want 201 body=%s", st, body)
	}
}

package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func setupRestartResumeHandlerPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	baseURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if baseURL == "" {
		t.Skip("TEST_DATABASE_URL is not set; run via ./scripts/with-test-database.sh")
	}
	ctx := t.Context()
	adminConn, err := pgx.Connect(ctx, baseURL)
	if err != nil {
		t.Fatalf("connect admin db: %v", err)
	}
	dbName := fmt.Sprintf("th_rr_http_%d", time.Now().UnixNano())
	if _, err := adminConn.Exec(ctx, "CREATE DATABASE "+dbName); err != nil {
		_ = adminConn.Close(ctx)
		t.Fatalf("create db %s: %v", dbName, err)
	}
	_ = adminConn.Close(ctx)
	t.Cleanup(func() {
		conn, cErr := pgx.Connect(t.Context(), baseURL)
		if cErr != nil {
			return
		}
		defer conn.Close(t.Context())
		_, _ = conn.Exec(t.Context(), "DROP DATABASE IF EXISTS "+dbName+" WITH (FORCE)")
	})
	parsed, err := url.Parse(baseURL)
	if err != nil {
		t.Fatalf("parse db url: %v", err)
	}
	parsed.Path = "/" + dbName
	testURL := parsed.String()
	if err := migrations.Up(ctx, testURL); err != nil {
		t.Fatalf("migrations.Up: %v", err)
	}
	pool, err := pgxpool.New(ctx, testURL)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func restartResumeTestCtx(method, path string, body []byte, tenantID, accountID, actorID string, params gin.Params) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	c.Request = req
	c.Params = params
	c.Set("request_id", "req-rr-test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			ID:               "sess_1",
			AccountID:        accountID,
			Email:            accountID + "@example.test",
			AccountCreatedAt: pgtype.Timestamptz{Time: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), Valid: true},
			HumanActorID:     actorID,
			HumanTenantID:    tenantID,
			HumanDisplayName: "Owner",
		},
	})
	return c, rec
}

func TestRestartResumeHandlersTenantIsolationAndUnavailable(t *testing.T) {
	t.Parallel()
	application := &App{}

	// Wrong tenant returns 404 (Tenant isolation).
	c, rec := restartResumeTestCtx(http.MethodGet, "/v1/tenants/tenant_other/restart-resume-settings", nil, "tenant_space", "acct_1", "actor_1", gin.Params{{Key: "tenantId", Value: "tenant_other"}})
	application.getRestartResumeSettings(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("wrong tenant status = %d, want 404", rec.Code)
	}

	// Missing restartResume service returns 503 with structured envelope.
	c, rec = restartResumeTestCtx(http.MethodGet, "/v1/tenants/tenant_space/restart-resume-settings", nil, "tenant_space", "acct_1", "actor_1", gin.Params{{Key: "tenantId", Value: "tenant_space"}})
	application.getRestartResumeSettings(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil service status = %d, want 503", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "RESTART_RESUME_UNAVAILABLE") {
		t.Fatalf("expected structured error code, got %s", rec.Body.String())
	}
}

func TestRestartResumeEnterpriseRBACAndRequestIDValidation(t *testing.T) {
	t.Parallel()

	// Tenant admin mutation path matcher covers v1 restart-resume-settings
	// without falsely classifying per-user shutdown-hint as admin-only.
	if !isTenantAdminMutationPath("/v1/tenants/ten_ent/restart-resume-settings") {
		t.Fatal("expected /v1/tenants/:id/restart-resume-settings to be a tenant admin mutation path")
	}
	for _, globalAdminPath := range []string{
		"/v0/mobile/relays",
		"/v0/mobile/relays/relay_1",
		"/v0/local/runtime-modules",
		"/v0/local/airgap",
	} {
		if !isTenantAdminMutationPath(globalAdminPath) {
			t.Fatalf("expected %s to be classified as tenant admin mutation path", globalAdminPath)
		}
	}
	if isTenantAdminMutationPath("/v1/tenants/ten_ent/restart-resume-shutdown-hint") {
		t.Fatal("did not expect shutdown-hint to be classified as tenant admin mutation path")
	}

	// Defense-in-depth RBAC in updateRestartResumeSettings blocks enterprise member.
	entApp := &App{cfg: config.Config{Enterprise: config.EnterpriseConfig{Mode: true}}}
	c, rec := restartResumeTestCtx(http.MethodPut, "/v1/tenants/ten_ent/restart-resume-settings", []byte(`{"enabled":false}`), "ten_ent", "acct_m", "actor_m", gin.Params{{Key: "tenantId", Value: "ten_ent"}})
	p := currentPrincipal(c)
	p.OrgRole = ent.RoleMember
	c.Set(principalKey, p)
	entApp.updateRestartResumeSettings(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("enterprise member PUT restart-resume-settings status = %d, want 403 (%s)", rec.Code, rec.Body.String())
	}

	// Owner passes RBAC (proceeds to service availability check).
	c, rec = restartResumeTestCtx(http.MethodPut, "/v1/tenants/ten_ent/restart-resume-settings", []byte(`{"enabled":false}`), "ten_ent", "acct_o", "actor_o", gin.Params{{Key: "tenantId", Value: "ten_ent"}})
	p = currentPrincipal(c)
	p.OrgRole = ent.RoleOwner
	c.Set(principalKey, p)
	entApp.updateRestartResumeSettings(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("enterprise owner PUT restart-resume-settings status = %d, want 503 (past RBAC)", rec.Code)
	}

	// validResumeRequestID rejects NUL bytes and control characters (preventing PG 22021 HTTP 500).
	for _, bad := range []string{"", "   ", "req\x00evil", "\x00", "req\nid", "req\rid", "req\x7fid", strings.Repeat("a", 257)} {
		if validResumeRequestID(bad) {
			t.Errorf("validResumeRequestID(%q) = true, want false", bad)
		}
	}
	if !validResumeRequestID("req-valid-123") {
		t.Error("validResumeRequestID(valid) = false, want true")
	}
}

func TestRestartResumeHandlersEndToEndPostgres(t *testing.T) {
	t.Parallel()
	pool := setupRestartResumeHandlerPool(t)
	ctx := t.Context()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	tenantID := "tenant_http_rr"
	accountID := "acct_http_rr"
	humanActorID := "actor_http_human"
	agentActorID := "actor_http_agent"
	agentMgmtID := "agent_http_mgmt"
	computerID := "comp_http_rr"
	roomID := "room_http_rr"
	contextKey := "meta:" + agentMgmtID + ":" + roomID

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %s: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'hash')`, accountID, accountID+"@example.test")
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Owner', $3)`, humanActorID, tenantID, accountID)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', 'Agent', 'http_agent')`, agentActorID, tenantID)
	mustExec(`INSERT INTO local_computers (computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at) VALUES ($1, 'Mac', 'online', $2, $3, clock_timestamp())`, computerID, tenantID, humanActorID)
	mustExec(`INSERT INTO agent_registrations (actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id) VALUES ($1, $2, $3, 'active', 'Help.', 'gpt-5.3-codex', $4, $5, 'codex', 'grant_1')`,
		agentActorID, tenantID, agentMgmtID, humanActorID, computerID)
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Main', $3)`, roomID, tenantID, humanActorID)
	mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'owner', $2, 'ep_h')`, roomID, humanActorID, tenantID)
	mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'member', $4, 'ep_a')`, roomID, agentActorID, tenantID, humanActorID)
	mustExec(`INSERT INTO agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, 'ep_a', 'collaboration')`,
		contextKey, tenantID, agentActorID, agentMgmtID, roomID)

	rrSvc := restartresume.New(pool, restartresume.Options{ParentCtx: ctx, Logger: logger, SettleWindow: -1, StaggerMin: -1, StaggerMax: -1})
	t.Cleanup(rrSvc.Close)
	collabSvc := collaboration.New(pool, nil, nil, nil, []byte("01234567890123456789012345678901"), logger)
	application := &App{
		logger:        logger,
		collaboration: collabSvc,
		restartResume: rrSvc,
	}

	// 1. GET settings returns defaults.
	c, rec := restartResumeTestCtx(http.MethodGet, "/v1/tenants/"+tenantID+"/restart-resume-settings", nil, tenantID, accountID, humanActorID, gin.Params{{Key: "tenantId", Value: tenantID}})
	application.getRestartResumeSettings(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET settings = %d (%s)", rec.Code, rec.Body.String())
	}
	var gotSettings httpapi.RestartResumeSettings
	if err := json.Unmarshal(rec.Body.Bytes(), &gotSettings); err != nil {
		t.Fatal(err)
	}
	if !gotSettings.Enabled || gotSettings.StalenessWindowMinutes != 20 || gotSettings.MaxAutoAttempts != 2 || gotSettings.MaxConcurrentResumes != 2 || gotSettings.ResumeAfterManualQuit {
		t.Fatalf("unexpected default settings: %+v", gotSettings)
	}

	// 2. PUT settings validates range (rejects 4 minutes) and persists valid updates.
	badBody := []byte(`{"staleness_window_minutes":4}`)
	c, rec = restartResumeTestCtx(http.MethodPut, "/v1/tenants/"+tenantID+"/restart-resume-settings", badBody, tenantID, accountID, humanActorID, gin.Params{{Key: "tenantId", Value: tenantID}})
	application.updateRestartResumeSettings(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("out-of-range PUT settings = %d, want 400", rec.Code)
	}

	goodBody := []byte(`{"enabled":true,"staleness_window_minutes":45,"max_auto_attempts":3,"max_concurrent_resumes":2,"resume_after_manual_quit":true}`)
	c, rec = restartResumeTestCtx(http.MethodPut, "/v1/tenants/"+tenantID+"/restart-resume-settings", goodBody, tenantID, accountID, humanActorID, gin.Params{{Key: "tenantId", Value: tenantID}})
	application.updateRestartResumeSettings(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid PUT settings = %d (%s)", rec.Code, rec.Body.String())
	}
	var updated httpapi.RestartResumeSettings
	if err := json.Unmarshal(rec.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if updated.StalenessWindowMinutes != 45 || updated.MaxAutoAttempts != 3 || !updated.ResumeAfterManualQuit {
		t.Fatalf("unexpected updated settings: %+v", updated)
	}

	// 3. POST shutdown hint records valid cause and rejects unknown cause, blank computer_id, and cross-user computer_id.
	c, rec = restartResumeTestCtx(http.MethodPost, "/v1/tenants/"+tenantID+"/restart-resume-shutdown-hint", []byte(`{"cause":"bogus","computer_id":"`+computerID+`"}`), tenantID, accountID, humanActorID, gin.Params{{Key: "tenantId", Value: tenantID}})
	application.reportRestartResumeShutdownHint(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid shutdown hint = %d, want 400", rec.Code)
	}

	// Blank or missing computer_id wildcard must be rejected with 400.
	for _, wildcardBody := range [][]byte{
		[]byte(`{"cause":"manual_quit"}`),
		[]byte(`{"cause":"manual_quit","computer_id":""}`),
		[]byte(`{"cause":"manual_quit","computer_id":"   "}`),
	} {
		c, rec = restartResumeTestCtx(http.MethodPost, "/v1/tenants/"+tenantID+"/restart-resume-shutdown-hint", wildcardBody, tenantID, accountID, humanActorID, gin.Params{{Key: "tenantId", Value: tenantID}})
		application.reportRestartResumeShutdownHint(c)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("blank computer_id shutdown hint (%s) = %d, want 400", string(wildcardBody), rec.Code)
		}
	}

	// Another user in the same tenant cannot forge a shutdown hint targeting Victim's computer.
	attackerAccount := "acct_http_attacker"
	attackerActor := "actor_http_attacker"
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'hash')`, attackerAccount, attackerAccount+"@example.test")
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Attacker', $3)`, attackerActor, tenantID, attackerAccount)
	c, rec = restartResumeTestCtx(http.MethodPost, "/v1/tenants/"+tenantID+"/restart-resume-shutdown-hint", []byte(`{"cause":"manual_quit","computer_id":"`+computerID+`"}`), tenantID, attackerAccount, attackerActor, gin.Params{{Key: "tenantId", Value: tenantID}})
	application.reportRestartResumeShutdownHint(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("cross-user shutdown hint = %d, want 404 (%s)", rec.Code, rec.Body.String())
	}

	c, rec = restartResumeTestCtx(http.MethodPost, "/v1/tenants/"+tenantID+"/restart-resume-shutdown-hint", []byte(`{"cause":"manual_quit","computer_id":"`+computerID+`"}`), tenantID, accountID, humanActorID, gin.Params{{Key: "tenantId", Value: tenantID}})
	application.reportRestartResumeShutdownHint(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid shutdown hint = %d (%s)", rec.Code, rec.Body.String())
	}
	var hintRes httpapi.RestartResumeShutdownHintResult
	if err := json.Unmarshal(rec.Body.Bytes(), &hintRes); err != nil {
		t.Fatal(err)
	}
	if hintRes.HintId == "" || string(hintRes.Cause) != restartresume.ShutdownHintManualQuit {
		t.Fatalf("unexpected hint result: %+v", hintRes)
	}

	// 4. POST /v1/rooms/:roomId/runs/:runId/resume manually resumes an interrupted run idempotently.
	t0 := time.Now().UTC().Add(-2 * time.Minute)
	mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at) VALUES ('msg-http-1', $1, $2, $3, 'Run it', '[{"type":"text","content":"Run it"}]'::jsonb, 'conversation', $4)`,
		tenantID, roomID, humanActorID, t0)
	mustExec(`INSERT INTO agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id, visibility_kind, context_kind, context_id, policy_mode) VALUES ('run-http-1', $1, 'failed', '{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}'::jsonb, $2, $2, $2, $2, 1, $3, 'foreground', 'room', $3, 'default')`,
		contextKey, t0, roomID)
	payload := `{"sourceInboxIds":["room:` + roomID + `"],"invocationMessageIds":["msg-http-1"],"acceptedNotification":{"messages":[{"id":"msg-http-1","messageKind":"conversation","authorType":"user","mentioned":true,"body":"Run it"}]}}`
	mustExec(`INSERT INTO agent_runtime_inputs (context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, local_run_id, created_at, updated_at) VALUES ($1, 'inp-http-1', nextval('agent_runtime_input_sequence'), $2::jsonb, sha256(convert_to($2::text, 'UTF8')), 'inbox', 'msg-http-1', $3, 'handled', 'run-http-1', $4, $4)`,
		contextKey, payload, "room:"+roomID, t0)
	mustExec(`INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal) VALUES ('run-http-1', $1, 'inp-http-1', 'initial', 0)`, contextKey)

	// Missing or NUL-byte request_id returns 400 (never Postgres 22021 HTTP 500).
	for _, badReq := range [][]byte{[]byte(`{}`), []byte(`{"request_id":"req\u0000bad"}`)} {
		c, rec = restartResumeTestCtx(http.MethodPost, "/v1/rooms/"+roomID+"/runs/run-http-1/resume", badReq, tenantID, accountID, humanActorID, gin.Params{{Key: "roomId", Value: roomID}, {Key: "runId", Value: "run-http-1"}})
		application.resumeRoomRun(c)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("bad request_id (%s) status = %d, want 400 (%s)", string(badReq), rec.Code, rec.Body.String())
		}
	}

	// Valid manual resume succeeds with status="resumed".
	c, rec = restartResumeTestCtx(http.MethodPost, "/v1/rooms/"+roomID+"/runs/run-http-1/resume", []byte(`{"request_id":"req-http-idem-1"}`), tenantID, accountID, humanActorID, gin.Params{{Key: "roomId", Value: roomID}, {Key: "runId", Value: "run-http-1"}})
	application.resumeRoomRun(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("resumeRoomRun status = %d (%s)", rec.Code, rec.Body.String())
	}
	var res1 httpapi.RoomRunResumeResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res1); err != nil {
		t.Fatal(err)
	}
	if string(res1.Status) != "resumed" || res1.ResumedRunId == nil || *res1.ResumedRunId == "" || res1.RecoveryOrigin == nil || string(*res1.RecoveryOrigin) != restartresume.OriginManualResume {
		t.Fatalf("unexpected resume result: %+v", res1)
	}

	// Replaying the exact same request_id returns the same resumed_run_id.
	c, rec = restartResumeTestCtx(http.MethodPost, "/v1/rooms/"+roomID+"/runs/run-http-1/resume", []byte(`{"request_id":"req-http-idem-1"}`), tenantID, accountID, humanActorID, gin.Params{{Key: "roomId", Value: roomID}, {Key: "runId", Value: "run-http-1"}})
	application.resumeRoomRun(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("replay resumeRoomRun status = %d (%s)", rec.Code, rec.Body.String())
	}
	var resReplay httpapi.RoomRunResumeResult
	if err := json.Unmarshal(rec.Body.Bytes(), &resReplay); err != nil {
		t.Fatal(err)
	}
	if resReplay.ResumedRunId == nil || *resReplay.ResumedRunId != *res1.ResumedRunId {
		t.Fatalf("replay resumed_run_id mismatch: got %+v want %s", resReplay, *res1.ResumedRunId)
	}
}

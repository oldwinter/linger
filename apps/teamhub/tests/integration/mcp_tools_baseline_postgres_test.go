package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// TestMcpToolsBaselineApproveCardFlowPostgres exercises the UNSTUBBED production
// HTTP route -> CreateHumanCliActionConfirmation SQL (valid rooms ordering,
// DM preference, group-room fallback, zero-active-room error) -> duplicate reuse
// vs distinct digest creation -> negative auth (non-owner, cross-tenant,
// agent/CLI token) -> POST /v0/decisions/{id} (both deny and River JobQueue
// approve -> mcpToolsBaselineApproveExecutor) against a real PostgreSQL 17 DB.
func TestMcpToolsBaselineApproveCardFlowPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		compAlice = "comp_mcp_baseline_alice"
		compBob   = "comp_mcp_baseline_bob"
	)
	serverKey := "mcp:" + strings.Repeat("9", 64)
	digestA := "sha256:" + strings.Repeat("a", 64)
	digestB := "sha256:" + strings.Repeat("b", 64)

	var liveDigest atomic.Value
	liveDigest.Store(digestA)
	var approveCalls atomic.Int32
	var lastApprovedDigest atomic.Value
	lastApprovedDigest.Store("")

	fakeNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		currentDigest := liveDigest.Load().(string)
		switch body.Action {
		case "mcp_tools_baseline_list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"version":     1,
					"fail_closed": false,
					"approved":    []any{},
					"pending": []map[string]any{
						{
							"server_key":           serverKey,
							"server_id":            "github",
							"display_name":         "GitHub",
							"transport":            "streamable_http",
							"endpoint_fingerprint": digestA,
							"pending_digest":       currentDigest,
							"reason":               "baseline_drift",
							"rejected":             false,
							"observed_at":          "2026-12-28T06:00:00Z",
							"diff": map[string]any{
								"added": []map[string]any{
									{"name": "run_shell", "risk_level": "high", "risk_reasons": []string{"exec_shell"}},
								},
								"high_risk_count":    1,
								"exempt_claim_count": 0,
							},
						},
					},
				},
			})
		case "mcp_tools_baseline_approve":
			approveCalls.Add(1)
			gotDigest, _ := body.Payload["expected_digest"].(string)
			if gotDigest != currentDigest {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "MCP_BASELINE_DIGEST_MISMATCH",
						"message": "digest mismatch",
					},
				})
				return
			}
			lastApprovedDigest.Store(gotDigest)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"approved": map[string]any{
						"server_key":        serverKey,
						"tools_list_digest": gotDigest,
					},
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer fakeNodeServices.Close()

	artifactRoot := integrationArtifactRoot(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	application, err := newIntegrationApp(
		context.Background(),
		config.ForTest(func(c *config.Config) {
			c.ArtifactStorageRoot = artifactRoot
			c.DatabaseURL = databaseURL
			c.SessionTTL = time.Hour
			c.CookieName = "teamhub_session"
			c.NodeServicesURL = fakeNodeServices.URL
			c.NodeServicesInternalToken = "test-node-secret"
		}),
		starting(app.JobQueue),
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)

	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}

	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)

	// Seed online Local Computers owned by Alice and Bob.
	if _, err := pool.Exec(t.Context(), `
INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,last_seen_at)
VALUES
  ($1,'Alice Mac','online','tenant_acme','actor_acme_alice',clock_timestamp()),
  ($2,'Bob Linux','online','tenant_acme','actor_acme_bob',clock_timestamp())`,
		compAlice, compBob,
	); err != nil {
		t.Fatalf("seed local_computers: %v", err)
	}

	approvePath := func(tenantID, computerID string) string {
		return "/v0/tenants/" + tenantID + "/local-computers/" + computerID + "/mcp-tools-baselines/approve"
	}

	// 1. Zero active rooms (Bob has no room memberships yet) -> 409 CONFIRMATION_ROOM_UNAVAILABLE.
	if code, _, body := env.request(bob, http.MethodPost, approvePath(acmeTenant, compBob), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, ""); code != http.StatusConflict || !strings.Contains(string(body), "CONFIRMATION_ROOM_UNAVAILABLE") {
		t.Fatalf("bob zero-room approve = %d %s, want 409 CONFIRMATION_ROOM_UNAVAILABLE", code, body)
	}

	// 2. Group room only (no DM room): Bob joins an active non-DM room -> falls back cleanly to that room.
	bobGroupRoom := createPrivateRoom(t, env, alice, "Bob Group Fallback", "bob-group-fallback")
	if code, body := putRoomMember(t, env, alice, bobGroupRoom, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add bob to group room: %d %s", code, body)
	}
	code, _, bobRespBody := env.request(bob, http.MethodPost, approvePath(acmeTenant, compBob), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("bob group-fallback approve = %d %s, want 200", code, bobRespBody)
	}
	var bobConfirm httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, bobRespBody, &bobConfirm)
	if bobConfirm.RoomId != bobGroupRoom || bobConfirm.DecisionId == "" {
		t.Fatalf("bob fallback room=%q want %q decision=%q", bobConfirm.RoomId, bobGroupRoom, bobConfirm.DecisionId)
	}

	// 3. DM room preference for Alice: ensure Alice has an active direct room
	//    (either the seeded fixture DM room or a freshly created one) alongside
	//    the newer group room above, so valid schema ordering MUST prefer it.
	var aliceDirectRoom string
	err = pool.QueryRow(t.Context(), `
SELECT room.id
FROM rooms room
JOIN active_room_members member
  ON member.room_id = room.id
 AND member.tenant_id = room.tenant_id
WHERE room.tenant_id = 'tenant_acme'
  AND member.actor_id = 'actor_acme_alice'
  AND room.deletion_started_at IS NULL
  AND room.deleted_at IS NULL
  AND room.parent_room_id IS NULL
  AND room.direct_human_actor_id = 'actor_acme_alice'
  AND room.direct_agent_actor_id IS NOT NULL
ORDER BY room.created_at ASC, room.id ASC
LIMIT 1`).Scan(&aliceDirectRoom)
	if err != nil {
		aliceDirectRoom = "room_mcp_baseline_alice_dm"
		if _, execErr := pool.Exec(t.Context(), `
INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
VALUES($1,'tenant_acme','Alice Direct','actor_acme_alice','actor_acme_alice','actor_acme_official')`,
			aliceDirectRoom,
		); execErr != nil {
			t.Fatalf("seed alice direct room: %v", execErr)
		}
		if _, execErr := pool.Exec(t.Context(), `
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
VALUES($1,'tenant_acme','actor_acme_alice','owner','actor_acme_alice'),($1,'tenant_acme','actor_acme_official','member','actor_acme_alice')`,
			aliceDirectRoom,
		); execErr != nil {
			t.Fatalf("seed alice direct room members: %v", execErr)
		}
	}

	// Unstubbed production approve creates a real PostgreSQL decision + message_card in Alice's DM room.
	code, _, confirmABody := env.request(alice, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("alice approve digestA = %d %s, want 200", code, confirmABody)
	}
	var confirmA httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, confirmABody, &confirmA)
	if confirmA.DecisionId == "" || confirmA.MessageId == "" || confirmA.PayloadDigest == nil || *confirmA.PayloadDigest == "" {
		t.Fatalf("incomplete confirmation view: %+v", confirmA)
	}
	if confirmA.DecisionId == bobConfirm.DecisionId {
		t.Fatalf("different user must not reuse another user's pending card: %s", confirmA.DecisionId)
	}
	if confirmA.RoomId != aliceDirectRoom {
		t.Fatalf("expected direct room %q to be preferred over group rooms, got %q", aliceDirectRoom, confirmA.RoomId)
	}
	if approveCalls.Load() != 0 {
		t.Fatalf("creating confirmation card must not invoke daemon approve directly: calls=%d", approveCalls.Load())
	}

	// 4. Duplicate request with exact same (server_key, expected_digest, owner) MUST reuse exact card!
	code, _, reuseBody := env.request(alice, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("duplicate approve = %d %s, want 200", code, reuseBody)
	}
	var confirmAReuse httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, reuseBody, &confirmAReuse)
	if confirmAReuse.DecisionId != confirmA.DecisionId || confirmAReuse.MessageId != confirmA.MessageId {
		t.Fatalf("expected pending card reuse: first=%s/%s second=%s/%s",
			confirmA.DecisionId, confirmA.MessageId, confirmAReuse.DecisionId, confirmAReuse.MessageId)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE tenant_id='tenant_acme' AND decider_actor_id='actor_acme_alice' AND kind='cli_action_confirmation' AND status='pending'`); got != 1 {
		t.Fatalf("expected 1 pending alice confirmation decision, got %d", got)
	}

	// 5. Negative auth against real PostgreSQL:
	//    a) Non-owner (Bob) cannot start confirmation on Alice's computer or decide Alice's card.
	if code, _, body := env.request(bob, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, ""); code != http.StatusForbidden && code != http.StatusNotFound {
		t.Fatalf("bob approve on alice computer = %d %s, want 403/404", code, body)
	}
	if code, _, body := env.request(bob, http.MethodPost, "/v0/decisions/"+confirmA.DecisionId, map[string]any{
		"decision":                "approve",
		"expected_version":        confirmA.CardVersion,
		"expected_payload_digest": *confirmA.PayloadDigest,
	}, "bob-steal-"+confirmA.DecisionId); code != http.StatusForbidden && code != http.StatusNotFound {
		t.Fatalf("bob deciding alice card = %d %s, want 403/404", code, body)
	}

	//    b) Cross-tenant path -> 404.
	if code, _, body := env.request(alice, http.MethodPost, approvePath("tenant_other", compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, ""); code != http.StatusNotFound {
		t.Fatalf("cross-tenant approve = %d %s, want 404", code, body)
	}

	//    c) Agent/CLI bearer token (no human session) -> 401 on BOTH approve and POST /v0/decisions/{id}!
	issued, err := agentcredential.New(pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "mcp-baseline-neg-auth")
	if err != nil {
		t.Fatalf("issue agent credential: %v", err)
	}
	doBearerPost := func(path string, payload map[string]any) int {
		t.Helper()
		raw, _ := json.Marshal(payload)
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}
	if code := doBearerPost(approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}); code != http.StatusUnauthorized {
		t.Fatalf("agent bearer token approve = %d, want 401", code)
	}
	if code := doBearerPost("/v0/decisions/"+confirmA.DecisionId, map[string]any{
		"decision":                "approve",
		"expected_version":        confirmA.CardVersion,
		"expected_payload_digest": *confirmA.PayloadDigest,
	}); code != http.StatusUnauthorized {
		t.Fatalf("agent bearer token decision = %d, want 401", code)
	}

	// 6. Real POST /v0/decisions/{id} DENY on confirmA -> DB status='denied', 0 daemon approves!
	if code, _, body := env.request(alice, http.MethodPost, "/v0/decisions/"+confirmA.DecisionId, map[string]any{
		"decision":         "deny",
		"expected_version": confirmA.CardVersion,
	}, "alice-deny-"+confirmA.DecisionId); code != http.StatusOK {
		t.Fatalf("alice deny confirmA = %d %s, want 200", code, body)
	}
	assertCardStatus(t, env, confirmA.DecisionId, "denied")
	if approveCalls.Load() != 0 {
		t.Fatalf("denied decision must not execute daemon approve: calls=%d", approveCalls.Load())
	}

	// 7. Distinct digestB creates a NEW card (does NOT reuse digestA card!) and
	//    real POST /v0/decisions/{id} APPROVE executes through River JobQueue ->
	//    mcpToolsBaselineApproveExecutor -> fake Node Services -> DB status='succeeded'!
	liveDigest.Store(digestB)
	code, _, confirmBBody := env.request(alice, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestB,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("alice approve digestB = %d %s, want 200", code, confirmBBody)
	}
	var confirmB httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, confirmBBody, &confirmB)
	if confirmB.DecisionId == "" || confirmB.DecisionId == confirmA.DecisionId {
		t.Fatalf("distinct digestB must create a new decision: a=%s b=%s", confirmA.DecisionId, confirmB.DecisionId)
	}
	if confirmB.PayloadDigest == nil || *confirmB.PayloadDigest == "" {
		t.Fatalf("confirmB missing payload_digest: %+v", confirmB)
	}

	if code, _, body := env.request(alice, http.MethodPost, "/v0/decisions/"+confirmB.DecisionId, map[string]any{
		"decision":                "approve",
		"expected_version":        confirmB.CardVersion,
		"expected_payload_digest": *confirmB.PayloadDigest,
	}, "alice-approve-"+confirmB.DecisionId); code != http.StatusOK {
		t.Fatalf("alice approve decision = %d %s, want 200", code, body)
	}

	// Poll real GET /v0/rooms/{roomId}/messages/{messageId} until River finishes executing!
	deadline := time.Now().Add(10 * time.Second)
	var finalCardStatus string
	for time.Now().Before(deadline) {
		msgCode, _, msgBody := env.request(alice, http.MethodGet, "/v0/rooms/"+confirmB.RoomId+"/messages/"+confirmB.MessageId, nil, "")
		if msgCode != http.StatusOK {
			t.Fatalf("get decision message = %d %s", msgCode, msgBody)
		}
		var msg struct {
			Card *struct {
				Status  string `json:"status"`
				Outcome string `json:"outcome"`
			} `json:"card"`
		}
		decode(t, msgBody, &msg)
		if msg.Card != nil {
			finalCardStatus = msg.Card.Status
			if finalCardStatus == "succeeded" {
				break
			}
			if finalCardStatus == "failed" || finalCardStatus == "denied" || finalCardStatus == "expired" || finalCardStatus == "unknown" {
				t.Fatalf("decision reached unexpected terminal status=%s outcome=%q", finalCardStatus, msg.Card.Outcome)
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if finalCardStatus != "succeeded" {
		t.Fatalf("timed out waiting for River decision execution: finalCardStatus=%q", finalCardStatus)
	}
	assertCardStatus(t, env, confirmB.DecisionId, "succeeded")
	if approveCalls.Load() != 1 || lastApprovedDigest.Load().(string) != digestB {
		t.Fatalf("expected 1 daemon approve with digestB, got calls=%d digest=%q", approveCalls.Load(), lastApprovedDigest.Load().(string))
	}
}

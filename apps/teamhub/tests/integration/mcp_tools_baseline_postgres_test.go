package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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
// exclusion of archived & left rooms, DM preference, group-room fallback,
// zero-active-room 409) -> concurrent pending distinct digests with independent
// reuse -> negative auth (non-owner, cross-tenant, agent/CLI token) ->
// POST /v0/decisions/{id} (both deny and River JobQueue approve ->
// mcpToolsBaselineApproveExecutor) with full Node Services method/path/payload
// assertions against a real PostgreSQL 17 DB.
func TestMcpToolsBaselineApproveCardFlowPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		compAlice = "comp_mcp_baseline_alice"
		compBob   = "comp_mcp_baseline_bob"
	)
	aliceControlPath := "/v1/tenants/tenant_acme/owners/actor_acme_alice/local-computers/" + compAlice + "/local-ai-control"
	bobControlPath := "/v1/tenants/tenant_acme/owners/actor_acme_bob/local-computers/" + compBob + "/local-ai-control"
	serverKey := "mcp:" + strings.Repeat("9", 64)
	digestA := "sha256:" + strings.Repeat("a", 64)
	digestB := "sha256:" + strings.Repeat("b", 64)

	var liveDigest atomic.Value
	liveDigest.Store(digestA)

	type capturedApproveCall struct {
		Method         string
		Path           string
		ServerKey      string
		ExpectedDigest string
	}
	var (
		nodeMu       sync.Mutex
		nodeErrors   []string
		approveCalls []capturedApproveCall
	)

	fakeNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nodeMu.Lock()
		if r.Method != http.MethodPost {
			nodeErrors = append(nodeErrors, fmt.Sprintf("unexpected method %s for %s", r.Method, r.URL.Path))
		}
		if r.URL.Path != aliceControlPath && r.URL.Path != bobControlPath {
			nodeErrors = append(nodeErrors, fmt.Sprintf("unexpected control path %q", r.URL.Path))
		}
		nodeMu.Unlock()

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
			gotServerKey, _ := body.Payload["server_key"].(string)
			gotDigest, _ := body.Payload["expected_digest"].(string)
			nodeMu.Lock()
			approveCalls = append(approveCalls, capturedApproveCall{
				Method:         r.Method,
				Path:           r.URL.Path,
				ServerKey:      gotServerKey,
				ExpectedDigest: gotDigest,
			})
			nodeMu.Unlock()
			if gotServerKey != serverKey {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "INVALID_REQUEST",
						"message": "unexpected server_key",
					},
				})
				return
			}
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
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"approved": map[string]any{
						"server_key":        gotServerKey,
						"tools_list_digest": gotDigest,
					},
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer fakeNodeServices.Close()

	approveCallSnapshot := func() []capturedApproveCall {
		nodeMu.Lock()
		defer nodeMu.Unlock()
		return append([]capturedApproveCall(nil), approveCalls...)
	}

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

	// 2a. Archived room only -> MUST exclude archived rooms and return 409 CONFIRMATION_ROOM_UNAVAILABLE.
	bobArchivedRoom := createPrivateRoom(t, env, alice, "Bob Archived Room", "bob-archived-room")
	if code, body := putRoomMember(t, env, alice, bobArchivedRoom, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add bob to archived room: %d %s", code, body)
	}
	if _, err := pool.Exec(t.Context(), `
UPDATE rooms SET archived_at = clock_timestamp(), archived_by_actor_id = 'actor_acme_alice' WHERE id = $1`,
		bobArchivedRoom,
	); err != nil {
		t.Fatalf("archive bob room: %v", err)
	}
	if code, _, body := env.request(bob, http.MethodPost, approvePath(acmeTenant, compBob), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, ""); code != http.StatusConflict || !strings.Contains(string(body), "CONFIRMATION_ROOM_UNAVAILABLE") {
		t.Fatalf("bob archived-only approve = %d %s, want 409 CONFIRMATION_ROOM_UNAVAILABLE", code, body)
	}

	// 2b. Left room only (membership row remains in active_room_members, but
	//     room_member_states.left_at marks Bob non-participating) -> MUST exclude
	//     left rooms and return 409 CONFIRMATION_ROOM_UNAVAILABLE.
	bobLeftRoom := createPrivateRoom(t, env, alice, "Bob Left Room", "bob-left-room")
	if code, body := putRoomMember(t, env, alice, bobLeftRoom, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add bob to left room: %d %s", code, body)
	}
	if _, err := pool.Exec(t.Context(), `
INSERT INTO room_member_states(room_id, actor_id, participation_epoch_id, left_at, left_room_seq)
SELECT room_id, actor_id, membership_epoch_id, clock_timestamp(), 0
FROM active_room_members
WHERE room_id = $1 AND actor_id = 'actor_acme_bob'
ON CONFLICT (room_id, actor_id)
DO UPDATE SET participation_epoch_id = excluded.participation_epoch_id,
              left_at = excluded.left_at,
              left_room_seq = excluded.left_room_seq`,
		bobLeftRoom,
	); err != nil {
		t.Fatalf("mark bob left room: %v", err)
	}
	var bobParticipating bool
	if err := pool.QueryRow(t.Context(), `SELECT room_actor_participating($1, 'actor_acme_bob')`, bobLeftRoom).Scan(&bobParticipating); err != nil || bobParticipating {
		t.Fatalf("expected bob left room room_actor_participating=false, got %v err=%v", bobParticipating, err)
	}
	if code, _, body := env.request(bob, http.MethodPost, approvePath(acmeTenant, compBob), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, ""); code != http.StatusConflict || !strings.Contains(string(body), "CONFIRMATION_ROOM_UNAVAILABLE") {
		t.Fatalf("bob left-only approve = %d %s, want 409 CONFIRMATION_ROOM_UNAVAILABLE", code, body)
	}

	// 2c. Older archived + older left rooms + newer active group room -> skips
	//     both ineligible rooms and lands cleanly in the active group room!
	bobGroupRoom := createPrivateRoom(t, env, alice, "Bob Active Group", "bob-active-group")
	if code, body := putRoomMember(t, env, alice, bobGroupRoom, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add bob to active group room: %d %s", code, body)
	}
	code, _, bobRespBody := env.request(bob, http.MethodPost, approvePath(acmeTenant, compBob), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("bob active-group fallback approve = %d %s, want 200", code, bobRespBody)
	}
	var bobConfirm httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, bobRespBody, &bobConfirm)
	if bobConfirm.RoomId != bobGroupRoom || bobConfirm.DecisionId == "" {
		t.Fatalf("bob fallback room=%q want %q decision=%q", bobConfirm.RoomId, bobGroupRoom, bobConfirm.DecisionId)
	}
	// Confirm Bob can actually read/poll the created confirmation message.
	if msgCode, _, msgBody := env.request(bob, http.MethodGet, "/v0/rooms/"+bobConfirm.RoomId+"/messages/"+bobConfirm.MessageId, nil, ""); msgCode != http.StatusOK {
		t.Fatalf("bob reading confirmation message = %d %s, want 200", msgCode, msgBody)
	}

	// 3. DM room preference for Alice: ensure Alice has an active direct room
	//    alongside the group rooms above, so valid schema ordering MUST prefer it.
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
  AND room.archived_at IS NULL
  AND room.parent_room_id IS NULL
  AND room.side_chat_of_room_id IS NULL
  AND room_actor_participating(room.id, 'actor_acme_alice') IS TRUE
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
	if got := len(approveCallSnapshot()); got != 0 {
		t.Fatalf("creating confirmation card must not invoke daemon approve directly: calls=%d", got)
	}

	// 4. Duplicate request with exact same (server_key, expected_digest, owner) MUST reuse exact card!
	code, _, reuseBody := env.request(alice, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("duplicate approve digestA = %d %s, want 200", code, reuseBody)
	}
	var confirmAReuse httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, reuseBody, &confirmAReuse)
	if confirmAReuse.DecisionId != confirmA.DecisionId || confirmAReuse.MessageId != confirmA.MessageId {
		t.Fatalf("expected pending card reuse for digestA: first=%s/%s second=%s/%s",
			confirmA.DecisionId, confirmA.MessageId, confirmAReuse.DecisionId, confirmAReuse.MessageId)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE tenant_id='tenant_acme' AND decider_actor_id='actor_acme_alice' AND kind='cli_action_confirmation' AND status='pending'`); got != 1 {
		t.Fatalf("expected 1 pending alice confirmation decision, got %d", got)
	}

	// 5. Concurrent pending distinct digests (while confirmA is STILL pending!):
	//    Mutating live digest to digestB MUST create a SECOND concurrent pending
	//    card confirmB, and repeat requests for digestB and digestA MUST reuse
	//    their respective pending cards independently!
	liveDigest.Store(digestB)
	code, _, confirmBBody := env.request(alice, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestB,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("alice approve digestB while confirmA pending = %d %s, want 200", code, confirmBBody)
	}
	var confirmB httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, confirmBBody, &confirmB)
	if confirmB.DecisionId == "" || confirmB.DecisionId == confirmA.DecisionId || confirmB.MessageId == confirmA.MessageId {
		t.Fatalf("concurrent distinct digestB must create separate pending card: a=%s/%s b=%s/%s",
			confirmA.DecisionId, confirmA.MessageId, confirmB.DecisionId, confirmB.MessageId)
	}
	if confirmB.PayloadDigest == nil || *confirmB.PayloadDigest == "" {
		t.Fatalf("confirmB missing payload_digest: %+v", confirmB)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE tenant_id='tenant_acme' AND decider_actor_id='actor_acme_alice' AND kind='cli_action_confirmation' AND status='pending'`); got != 2 {
		t.Fatalf("expected 2 concurrent pending alice confirmation decisions (digestA + digestB), got %d", got)
	}
	// Repeat request for digestB reuses confirmB.
	code, _, reuseBBody := env.request(alice, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestB,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("duplicate approve digestB = %d %s, want 200", code, reuseBBody)
	}
	var confirmBReuse httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, reuseBBody, &confirmBReuse)
	if confirmBReuse.DecisionId != confirmB.DecisionId || confirmBReuse.MessageId != confirmB.MessageId {
		t.Fatalf("expected pending card reuse for digestB: first=%s/%s second=%s/%s",
			confirmB.DecisionId, confirmB.MessageId, confirmBReuse.DecisionId, confirmBReuse.MessageId)
	}
	// Flip liveDigest back to digestA briefly: repeat request for digestA still reuses confirmA!
	liveDigest.Store(digestA)
	code, _, reuseAAgainBody := env.request(alice, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	}, "")
	if code != http.StatusOK {
		t.Fatalf("repeat approve digestA while confirmB pending = %d %s, want 200", code, reuseAAgainBody)
	}
	var confirmAReuse2 httpapi.McpToolsBaselineApprovalConfirmationView
	decode(t, reuseAAgainBody, &confirmAReuse2)
	if confirmAReuse2.DecisionId != confirmA.DecisionId {
		t.Fatalf("repeat digestA did not reuse confirmA: want=%s got=%s", confirmA.DecisionId, confirmAReuse2.DecisionId)
	}
	liveDigest.Store(digestB)

	// 6. Negative auth against real PostgreSQL:
	//    a) Non-owner (Bob) cannot start confirmation on Alice's computer or decide Alice's card.
	if code, _, body := env.request(bob, http.MethodPost, approvePath(acmeTenant, compAlice), map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestB,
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
		"expected_digest": digestB,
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
		"expected_digest": digestB,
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

	// 7. Real POST /v0/decisions/{id} DENY on confirmA -> DB status='denied', 0 daemon approves!
	if code, _, body := env.request(alice, http.MethodPost, "/v0/decisions/"+confirmA.DecisionId, map[string]any{
		"decision":         "deny",
		"expected_version": confirmA.CardVersion,
	}, "alice-deny-"+confirmA.DecisionId); code != http.StatusOK {
		t.Fatalf("alice deny confirmA = %d %s, want 200", code, body)
	}
	assertCardStatus(t, env, confirmA.DecisionId, "denied")
	if got := len(approveCallSnapshot()); got != 0 {
		t.Fatalf("denied decision must not execute daemon approve: calls=%d", got)
	}

	// 8. Real POST /v0/decisions/{id} APPROVE on confirmB -> executes through
	//    real River JobQueue -> mcpToolsBaselineApproveExecutor -> fake Node Services
	//    with exact POST method, full tenant/owner/computer path, server_key, and
	//    expected_digest -> DB status='succeeded'!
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

	nodeMu.Lock()
	recordedErrors := append([]string(nil), nodeErrors...)
	nodeMu.Unlock()
	if len(recordedErrors) > 0 {
		t.Fatalf("fake Node Services recorded invalid HTTP requests: %v", recordedErrors)
	}
	calls := approveCallSnapshot()
	if len(calls) != 1 ||
		calls[0].Method != http.MethodPost ||
		calls[0].Path != aliceControlPath ||
		calls[0].ServerKey != serverKey ||
		calls[0].ExpectedDigest != digestB {
		t.Fatalf("unexpected daemon approve calls: got=%+v want 1 POST %s server_key=%s expected_digest=%s",
			calls, aliceControlPath, serverKey, digestB)
	}
}

// TestMcpToolsBaselineRoomSelectionRetryReleasesLocksPostgres proves on real
// PostgreSQL 17 that when CreateHumanCliActionConfirmation selects candidate
// room_z (created earlier) and discovers under lock that room_z was concurrently
// archived, rolling back the candidate savepoint releases BOTH room_z's
// pg_advisory_xact_lock AND FOR NO KEY UPDATE row lock BEFORE acquiring room_a
// (where room_a < room_z), preventing a 40P01 deadlock against a concurrent
// multi-room transaction locking [room_a, room_z] in ascending ID order.
func TestMcpToolsBaselineRoomSelectionRetryReleasesLocksPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		compBob = "comp_mcp_lock_bob"
		roomA   = "room_mcp_lock_a"
		roomZ   = "room_mcp_lock_z"
	)
	serverKey := "mcp:" + strings.Repeat("8", 64)
	digestA := "sha256:" + strings.Repeat("c", 64)

	fakeNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": "mcp_tools_baseline_list",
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
						"pending_digest":       digestA,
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
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)

	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}

	bob := seedPeerHuman(t, env)
	if _, err := pool.Exec(t.Context(), `
INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,last_seen_at)
VALUES($1,'Bob Lock Test','online','tenant_acme','actor_acme_bob',clock_timestamp())`,
		compBob,
	); err != nil {
		t.Fatalf("seed bob computer: %v", err)
	}

	// Seed room_z with an EARLIER created_at than room_a so candidate priority
	// order is [room_z, room_a] while ascending lock order is [room_a, room_z].
	if _, err := pool.Exec(t.Context(), `
INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,created_at) VALUES
  ($1,'tenant_acme','Room Z Older','actor_acme_alice',clock_timestamp() - interval '2 minutes'),
  ($2,'tenant_acme','Room A Newer','actor_acme_alice',clock_timestamp() - interval '1 minute')`,
		roomZ, roomA,
	); err != nil {
		t.Fatalf("seed rooms: %v", err)
	}
	if _, err := pool.Exec(t.Context(), `
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
  ($1,'tenant_acme','actor_acme_bob','member','actor_acme_alice'),
  ($2,'tenant_acme','actor_acme_bob','member','actor_acme_alice')`,
		roomZ, roomA,
	); err != nil {
		t.Fatalf("seed room_members: %v", err)
	}

	waitForAdvisoryWaiter := func(lockKey string) {
		t.Helper()
		deadline := time.Now().Add(8 * time.Second)
		for time.Now().Before(deadline) {
			var waiters int
			if err := pool.QueryRow(t.Context(), `
SELECT count(*)
FROM pg_locks l
JOIN pg_stat_activity a ON a.pid = l.pid
WHERE l.locktype = 'advisory'
  AND NOT l.granted
  AND a.datname = current_database()
  AND ((l.classid::bigint << 32) | (l.objid::bigint & x'ffffffff'::bigint)) = hashtextextended($1, 0)`,
				lockKey,
			).Scan(&waiters); err != nil {
				t.Fatalf("could not query advisory lock waiters for %s (%v)", lockKey, err)
			}
			if waiters > 0 {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for an advisory lock waiter on %s", lockKey)
	}

	// Conn 2: locks room_z and archives it inside an uncommitted transaction so
	// Conn 1's initial SELECT still picks room_z and blocks on room_z's lock.
	txArchive, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatalf("begin txArchive: %v", err)
	}
	defer txArchive.Rollback(t.Context())
	if _, err := txArchive.Exec(t.Context(), `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "room-membership|"+roomZ); err != nil {
		t.Fatalf("txArchive lock room_z: %v", err)
	}
	if _, err := txArchive.Exec(t.Context(), `
UPDATE rooms SET archived_at = clock_timestamp(), archived_by_actor_id = 'actor_acme_alice' WHERE id = $1`,
		roomZ,
	); err != nil {
		t.Fatalf("txArchive archive room_z: %v", err)
	}

	// Conn 3: simulates a concurrent multi-room transaction (e.g. agent_deletion)
	// holding ascending lock on room_a FIRST before later acquiring room_z.
	txMultiRoom, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatalf("begin txMultiRoom: %v", err)
	}
	defer txMultiRoom.Rollback(t.Context())
	if _, err := txMultiRoom.Exec(t.Context(), `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "room-membership|"+roomA); err != nil {
		t.Fatalf("txMultiRoom lock room_a: %v", err)
	}
	var lockedA string
	if err := txMultiRoom.QueryRow(t.Context(), `SELECT id FROM rooms WHERE id = $1 FOR NO KEY UPDATE`, roomA).Scan(&lockedA); err != nil {
		t.Fatalf("txMultiRoom row lock room_a: %v", err)
	}

	// Conn 1: run CreateHumanCliActionConfirmation via real HTTP handler in background.
	type approveResp struct {
		code int
		body []byte
	}
	doneCh := make(chan approveResp, 1)
	go func() {
		code, _, body := env.request(
			bob,
			http.MethodPost,
			"/v0/tenants/"+acmeTenant+"/local-computers/"+compBob+"/mcp-tools-baselines/approve",
			map[string]any{
				"server_key":      serverKey,
				"expected_digest": digestA,
			},
			"",
		)
		doneCh <- approveResp{code: code, body: body}
	}()

	// 1. Wait until Conn 1 has selected room_z and is blocked on room-membership|room_z.
	waitForAdvisoryWaiter("room-membership|" + roomZ)

	// 2. Commit txArchive -> room_z is now archived; Conn 1 wakes up, re-checks
	//    eligibility under lock, rolls back its savepoint (releasing room_z's
	//    advisory + row locks!), and moves on to block on room-membership|room_a.
	if err := txArchive.Commit(t.Context()); err != nil {
		t.Fatalf("commit txArchive: %v", err)
	}
	waitForAdvisoryWaiter("room-membership|" + roomA)

	// 3. DEADLOCK & LOCK-RELEASE PROOF: While Conn 1 is actively waiting on
	//    room_a (held by txMultiRoom), txMultiRoom MUST immediately acquire BOTH
	//    room_z's advisory lock (pg_try_advisory_xact_lock == true) AND room_z's
	//    row lock (FOR UPDATE NOWAIT) with zero wait and zero 40P01 deadlock!
	var gotRoomZAdvisory bool
	if err := txMultiRoom.QueryRow(t.Context(), `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))`, "room-membership|"+roomZ).Scan(&gotRoomZAdvisory); err != nil {
		t.Fatalf("txMultiRoom try advisory lock room_z: %v", err)
	}
	if !gotRoomZAdvisory {
		t.Fatal("Conn 1 retained pg_advisory_xact_lock on stale room_z across retry (deadlock hazard!)")
	}
	var lockedZ string
	if err := txMultiRoom.QueryRow(t.Context(), `SELECT id FROM rooms WHERE id = $1 FOR UPDATE NOWAIT`, roomZ).Scan(&lockedZ); err != nil {
		t.Fatalf("Conn 1 retained row lock on stale room_z across retry (FOR UPDATE NOWAIT failed): %v", err)
	}

	// 4. Release txMultiRoom -> Conn 1 acquires room_a and creates confirmation card cleanly!
	if err := txMultiRoom.Commit(t.Context()); err != nil {
		t.Fatalf("commit txMultiRoom: %v", err)
	}

	select {
	case res := <-doneCh:
		if res.code != http.StatusOK {
			t.Fatalf("concurrent retry approve = %d %s, want 200", res.code, res.body)
		}
		var confirm httpapi.McpToolsBaselineApprovalConfirmationView
		decode(t, res.body, &confirm)
		if confirm.RoomId != roomA || confirm.DecisionId == "" {
			t.Fatalf("expected confirmation card in room_a=%q, got room=%q decision=%q", roomA, confirm.RoomId, confirm.DecisionId)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for Conn 1 approve request to complete")
	}
}

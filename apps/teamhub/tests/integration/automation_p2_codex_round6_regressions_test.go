package integration_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
)

// TestAutomationP2Round6MalformedWebhookListBlocksRevoke verifies R6-P1-1
// end-to-end against real PostgreSQL 17 and River cleanup workers:
//   - GitHub short-page Link missing a semicolon before rel="next"
//     (`type="application/json" rel="next"`), JSON `null` list pages, and
//     entries with missing/invalid IDs MUST fail closed with
//     ErrWebhookListTruncated and block adapter.Revoke for both known-hook
//     cleanup after DELETE 403 / retry exhaustion and uncertain-provision
//     reconciliation.
//   - Linear webhook list nodes with missing or blank IDs MUST fail closed
//     and block adapter.Revoke for both known-hook cleanup after DELETE 403
//     and uncertain-provision reconciliation.
//   - Only once the remote list returns a valid complete empty response does
//     cleanup settle and allow adapter.Revoke to proceed.
func TestAutomationP2Round6MalformedWebhookListBlocksRevoke(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, _ := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	gh403Conn, gh403Up := "extconn_r6_gh403_"+suffix, "ca_r6_gh403_"+suffix
	ghExConn, ghExUp := "extconn_r6_ghex_"+suffix, "ca_r6_ghex_"+suffix
	ghUncConn, ghUncUp := "extconn_r6_ghunc_"+suffix, "ca_r6_ghunc_"+suffix
	lin403Conn, lin403Up := "extconn_r6_lin403_"+suffix, "ca_r6_lin403_"+suffix
	linUncConn, linUncUp := "extconn_r6_linunc_"+suffix, "ca_r6_linunc_"+suffix

	var opSeq atomic.Int32
	var mu sync.Mutex
	gh403ListMode := "missing_semicolon_link"
	ghExhaustListMode := "null_page"
	ghUncListMode := "missing_semicolon_link"
	lin403ListMode := "blank_id"
	linUncListMode := "missing_id"
	listHits := map[string]int{}
	revokeSeq := map[string]int32{}

	_, whSvc, extSvc := r4NewComposioWebhookHarness(t, env, aliceAccountID, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var req struct {
				ConnectedAccountID string          `json:"connected_account_id"`
				Endpoint           string          `json:"endpoint"`
				Method             string          `json:"method"`
				Body               json.RawMessage `json:"body"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)

			if strings.HasPrefix(req.Endpoint, "/repos/") {
				if strings.EqualFold(req.Method, http.MethodPost) && strings.HasSuffix(req.Endpoint, "/hooks") {
					id := int64(960101)
					if strings.Contains(req.Endpoint, "r6-exhaust") {
						id = 960301
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status": http.StatusCreated,
						"data":   map[string]any{"id": id, "active": true, "events": []string{"pull_request"}},
					})
					return
				}
				if strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/") {
					if strings.Contains(req.Endpoint, "r6-exhaust") {
						_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusServiceUnavailable, "data": map[string]any{"message": "Unavailable"}})
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusForbidden, "data": map[string]any{"message": "Forbidden"}})
					return
				}
				if strings.EqualFold(req.Method, http.MethodGet) && strings.Contains(req.Endpoint, "/hooks?") {
					mu.Lock()
					listHits[req.ConnectedAccountID]++
					mode := gh403ListMode
					repoName := "r6-del403"
					switch {
					case strings.Contains(req.Endpoint, "r6-exhaust"):
						mode = ghExhaustListMode
						repoName = "r6-exhaust"
					case strings.Contains(req.Endpoint, "r6-unc-gh"):
						mode = ghUncListMode
						repoName = "r6-unc-gh"
					}
					mu.Unlock()
					switch mode {
					case "missing_semicolon_link":
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status": http.StatusOK,
							"headers": map[string]string{
								"Link": `<https://api.github.com/repos/acme/` + repoName + `/hooks?per_page=100&page=2>; type="application/json" rel="next"`,
							},
							"data": []map[string]any{{"id": 969001, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
						})
						return
					case "null_page":
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status": http.StatusOK,
							"data":   nil,
						})
						return
					case "invalid_id":
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status": http.StatusOK,
							"data":   []map[string]any{{"id": 0, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
						})
						return
					case "complete_empty":
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status": http.StatusOK,
							"data":   []any{},
						})
						return
					}
				}
			}

			var gql struct {
				Query string `json:"query"`
			}
			_ = json.Unmarshal(req.Body, &gql)
			if strings.Contains(gql.Query, "webhookCreate") {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhookCreate": map[string]any{
								"success": true,
								"webhook": map[string]any{"id": "lin_960201", "label": "Managed Linear", "url": "https://r4-teamhub.example.test/hooks/v1/wh_lin_r6", "enabled": true},
							},
						},
					},
				})
				return
			}
			if strings.Contains(gql.Query, "webhookDelete") {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"errors": []any{map[string]any{"extensions": map[string]any{"code": "FORBIDDEN", "statusCode": 403}}},
					},
				})
				return
			}
			if strings.Contains(gql.Query, "ListWebhooks") {
				mu.Lock()
				listHits[req.ConnectedAccountID]++
				mode := lin403ListMode
				if req.ConnectedAccountID == linUncUp {
					mode = linUncListMode
				}
				mu.Unlock()
				var nodes []any
				switch mode {
				case "blank_id":
					nodes = []any{map[string]any{"id": "   ", "label": "Other", "url": "https://other.example/hooks/lin", "enabled": true}}
				case "missing_id":
					nodes = []any{map[string]any{"label": "Other", "url": "https://other.example/hooks/lin", "enabled": true}}
				case "complete_empty":
					nodes = []any{}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhooks": map[string]any{
								"nodes":    nodes,
								"pageInfo": map[string]any{"hasNextPage": false, "endCursor": nil},
							},
						},
					},
				})
				return
			}
		}
		if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/connected_accounts/") {
			parts := strings.Split(r.URL.Path, "/connected_accounts/")
			upID := parts[len(parts)-1]
			mu.Lock()
			revokeSeq[upID] = opSeq.Add(1)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"status":"deleted"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	})

	// 1. GitHub known hook (DELETE 403 -> list returns missing-semicolon Link, null page, invalid ID).
	r4SeedActiveConnection(t, env, aliceAccountID, gh403Conn, gh403Up, "github", "gh_r6_403", "alice-r6-403")
	if prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "github", TargetScope: "acme/r6-del403",
	}); prov.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision gh403: %+v", prov)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, gh403Conn, 1); err != nil {
		t.Fatalf("Disconnect gh403: %v", err)
	}

	// 2. GitHub known hook (DELETE 503 retry exhaustion -> list returns null page).
	r4SeedActiveConnection(t, env, aliceAccountID, ghExConn, ghExUp, "github", "gh_r6_ex", "alice-r6-ex")
	if prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "github", TargetScope: "acme/r6-exhaust",
	}); prov.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision ghEx: %+v", prov)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, ghExConn, 1); err != nil {
		t.Fatalf("Disconnect ghEx: %v", err)
	}

	// 3. Linear known hook (DELETE 403 -> list returns blank/missing ID node).
	r4SeedActiveConnection(t, env, aliceAccountID, lin403Conn, lin403Up, "linear", "lin_r6_403", "alice-r6-lin403")
	if prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "linear", TargetScope: "*",
	}); prov.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision lin403: %+v", prov)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, lin403Conn, 1); err != nil {
		t.Fatalf("Disconnect lin403: %v", err)
	}

	// 4. Uncertain GitHub provision -> list returns missing-semicolon Link, null page, invalid ID.
	ghUncEpID := "wh_00000000000000000000000000000601"
	r4SeedActiveConnection(t, env, aliceAccountID, ghUncConn, ghUncUp, "github", "gh_r6_unc", "alice-r6-ghunc")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'R6 Uncertain GH', 'github', '\x01'::bytea, false, true, 'actor_acme_alice')
	`, ghUncEpID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO managed_oauth_webhook_provisions (
			id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
			upstream_connection_id, webhook_endpoint_id, provider, target_scope, callback_url, status, expires_at
		) VALUES ($1, $2, 'actor_acme_alice', $3, 1, $4, $5, 'github', 'acme/r6-unc-gh', $6, 'uncertain', now() + interval '5 minutes')
	`, "mwhp_r6_ghunc_"+suffix, acmeTenant, ghUncConn, ghUncUp, ghUncEpID, "https://r4-teamhub.example.test/hooks/v1/"+ghUncEpID); err != nil {
		t.Fatal(err)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, ghUncConn, 1); err != nil {
		t.Fatalf("Disconnect ghUncConn: %v", err)
	}

	// 5. Uncertain Linear provision -> list returns missing ID node.
	linUncEpID := "wh_00000000000000000000000000000602"
	r4SeedActiveConnection(t, env, aliceAccountID, linUncConn, linUncUp, "linear", "lin_r6_unc", "alice-r6-linunc")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'R6 Uncertain Linear', 'linear', '\x01'::bytea, false, true, 'actor_acme_alice')
	`, linUncEpID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO managed_oauth_webhook_provisions (
			id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
			upstream_connection_id, webhook_endpoint_id, provider, target_scope, callback_url, status, expires_at
		) VALUES ($1, $2, 'actor_acme_alice', $3, 1, $4, $5, 'linear', '*', $6, 'uncertain', now() + interval '5 minutes')
	`, "mwhp_r6_linunc_"+suffix, acmeTenant, linUncConn, linUncUp, linUncEpID, "https://r4-teamhub.example.test/hooks/v1/"+linUncEpID); err != nil {
		t.Fatal(err)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, linUncConn, 1); err != nil {
		t.Fatalf("Disconnect linUncConn: %v", err)
	}

	workers := river.NewWorkers()
	externalsource.AddJobWorkers(workers, extSvc, nil)
	riverClient, err := jobs.NewClient(env.pool, jobs.Options{Workers: workers, PollInterval: riverTestPollInterval, TestOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := riverClient.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = riverClient.Stop(context.Background()) }()

	waitCleanupAttempts := func(upID string, wantMin int) (status, errCode string, attempts int) {
		t.Helper()
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			if err := env.pool.QueryRow(ctx, `
				SELECT status, last_error_code, attempts
				FROM managed_oauth_webhook_cleanups
				WHERE upstream_connection_id = $1
			`, upID).Scan(&status, &errCode, &attempts); err == nil && attempts >= wantMin {
				return status, errCode, attempts
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("cleanup for %s did not reach %d attempts (last status=%q code=%q attempts=%d)", upID, wantMin, status, errCode, attempts)
		return "", "", 0
	}

	waitListHits := func(upID string, wantMin int) {
		t.Helper()
		deadline := time.Now().Add(6 * time.Second)
		for time.Now().Before(deadline) {
			mu.Lock()
			hits := listHits[upID]
			mu.Unlock()
			if hits >= wantMin {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("list calls for %s did not reach %d", upID, wantMin)
	}

	assertBlocked := func(label, upID, connID string) {
		t.Helper()
		time.Sleep(150 * time.Millisecond)
		mu.Lock()
		rev := revokeSeq[upID]
		mu.Unlock()
		if rev != 0 {
			t.Fatalf("R6-P1-1 VIOLATION (%s): adapter.Revoke ran despite malformed list response (seq=%d)", label, rev)
		}
		var connStatus string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM external_connections WHERE id = $1`, connID).Scan(&connStatus); err != nil {
			t.Fatal(err)
		}
		if connStatus != "disconnecting" {
			t.Fatalf("R6-P1-1 VIOLATION (%s): connection status = %q, want disconnecting", label, connStatus)
		}
	}

	// GitHub DELETE 403: attempt 1 (missing semicolon before rel="next"), attempt 2 (null page), attempt 3 (invalid ID).
	waitCleanupAttempts(gh403Up, 1)
	assertBlocked("github DELETE 403 missing-semicolon Link", gh403Up, gh403Conn)

	mu.Lock()
	gh403ListMode = "null_page"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, gh403Up)
	waitCleanupAttempts(gh403Up, 2)
	assertBlocked("github DELETE 403 null page", gh403Up, gh403Conn)

	mu.Lock()
	gh403ListMode = "invalid_id"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, gh403Up)
	waitCleanupAttempts(gh403Up, 3)
	assertBlocked("github DELETE 403 invalid zero ID", gh403Up, gh403Conn)

	// GitHub DELETE 503 exhaustion: drive to attempt 5 (triggers confirmRemoteWebhookAbsentByID -> null_page) and verify blocked.
	for attempt := 1; attempt <= 5; attempt++ {
		if attempt > 1 {
			r4WakeSnoozedCleanupJob(t, env, ghExUp)
		}
		waitCleanupAttempts(ghExUp, attempt)
		assertBlocked("github DELETE 503 attempt "+strconv.Itoa(attempt)+" null page", ghExUp, ghExConn)
	}
	waitListHits(ghExUp, 1)

	// Linear DELETE 403: attempt 1 (blank ID node), attempt 2 (missing ID node).
	waitCleanupAttempts(lin403Up, 1)
	assertBlocked("linear DELETE 403 blank ID node", lin403Up, lin403Conn)

	mu.Lock()
	lin403ListMode = "missing_id"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, lin403Up)
	waitCleanupAttempts(lin403Up, 2)
	assertBlocked("linear DELETE 403 missing ID node", lin403Up, lin403Conn)

	// Uncertain GitHub provision: missing-semicolon Link, null page, invalid ID MUST keep provision uncertain and block revoke.
	waitListHits(ghUncUp, 1)
	assertBlocked("uncertain github missing-semicolon Link", ghUncUp, ghUncConn)
	if cnt := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE webhook_endpoint_id = $1 AND status = 'uncertain'`, ghUncEpID); cnt != 1 {
		t.Fatalf("R6-P1-1 VIOLATION: uncertain github provision settled prematurely (cnt=%d)", cnt)
	}
	mu.Lock()
	ghUncListMode = "null_page"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, ghUncUp)
	waitListHits(ghUncUp, 2)
	assertBlocked("uncertain github null page", ghUncUp, ghUncConn)

	mu.Lock()
	ghUncListMode = "invalid_id"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, ghUncUp)
	waitListHits(ghUncUp, 3)
	assertBlocked("uncertain github invalid ID", ghUncUp, ghUncConn)

	// Uncertain Linear provision: missing ID node MUST keep provision uncertain and block revoke.
	waitListHits(linUncUp, 1)
	assertBlocked("uncertain linear missing ID node", linUncUp, linUncConn)
	if cnt := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE webhook_endpoint_id = $1 AND status = 'uncertain'`, linUncEpID); cnt != 1 {
		t.Fatalf("R6-P1-1 VIOLATION: uncertain linear provision settled prematurely (cnt=%d)", cnt)
	}

	// Recovery: switch all 5 lists to valid complete empty arrays and confirm every cleanup settles and revokes.
	mu.Lock()
	gh403ListMode = "complete_empty"
	ghExhaustListMode = "complete_empty"
	ghUncListMode = "complete_empty"
	lin403ListMode = "complete_empty"
	linUncListMode = "complete_empty"
	mu.Unlock()
	for _, upID := range []string{gh403Up, ghExUp, ghUncUp, lin403Up, linUncUp} {
		r4WakeSnoozedCleanupJob(t, env, upID)
	}

	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		allRevoked := revokeSeq[gh403Up] > 0 && revokeSeq[ghExUp] > 0 && revokeSeq[ghUncUp] > 0 && revokeSeq[lin403Up] > 0 && revokeSeq[linUncUp] > 0
		mu.Unlock()
		if allRevoked {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	mu.Lock()
	for _, upID := range []string{gh403Up, ghExUp, ghUncUp, lin403Up, linUncUp} {
		if revokeSeq[upID] == 0 {
			mu.Unlock()
			t.Fatalf("upstream %s did not revoke after complete empty list recovery", upID)
		}
	}
	mu.Unlock()
}

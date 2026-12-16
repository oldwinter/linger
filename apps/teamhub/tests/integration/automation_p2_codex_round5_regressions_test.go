package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
)

// TestAutomationP2Round5KnownHookDeleteFailureAndShortPageMalformedPaginationBlockRevoke verifies R5-P1-1:
//   - Known managed GitHub/Linear hook DELETE 403 or retry exhaustion (>=5 attempts)
//     MUST block adapter.Revoke across repeated snooze wakeups until deletion or
//     complete-list absence is confirmed.
//   - Short-page malformed GitHub Link rel=next (missing angle brackets) and Linear
//     responses missing pageInfo MUST fail closed and block adapter.Revoke for both
//     known-hook reconciliation and uncertain-provision reconciliation.
func TestAutomationP2Round5KnownHookDeleteFailureAndShortPageMalformedPaginationBlockRevoke(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, _ := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var opSeq atomic.Int32
	var mu sync.Mutex
	gh403DelMode := "403"
	gh403ListMode := "403"
	ghExhaustDelMode := "503"
	ghExhaustListMode := "503"
	lin403DelMode := "forbidden"
	lin403ListMode := "missing_page_info"
	deleteSeq := map[string]int32{}
	revokeSeq := map[string]int32{}

	_, whSvc, extSvc := r4NewComposioWebhookHarness(t, env, aliceAccountID, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var req struct {
				Endpoint string          `json:"endpoint"`
				Method   string          `json:"method"`
				Body     json.RawMessage `json:"body"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)

			// GitHub proxy calls.
			if strings.HasPrefix(req.Endpoint, "/repos/") {
				if strings.EqualFold(req.Method, http.MethodPost) && strings.HasSuffix(req.Endpoint, "/hooks") {
					id := int64(950101)
					if strings.Contains(req.Endpoint, "r5-exhaust") {
						id = 950301
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status": http.StatusCreated,
						"data":   map[string]any{"id": id, "active": true, "events": []string{"pull_request"}},
					})
					return
				}
				if strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/") {
					parts := strings.Split(req.Endpoint, "/hooks/")
					hookID := parts[len(parts)-1]
					mu.Lock()
					mode := gh403DelMode
					if strings.Contains(req.Endpoint, "r5-exhaust") {
						mode = ghExhaustDelMode
					}
					mu.Unlock()
					switch mode {
					case "403":
						_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusForbidden, "data": map[string]any{"message": "Forbidden"}})
						return
					case "503":
						_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusServiceUnavailable, "data": map[string]any{"message": "Unavailable"}})
						return
					case "404":
						mu.Lock()
						deleteSeq["gh:"+hookID] = opSeq.Add(1)
						mu.Unlock()
						_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusNotFound, "data": map[string]any{"message": "Not Found"}})
						return
					case "ok":
						mu.Lock()
						deleteSeq["gh:"+hookID] = opSeq.Add(1)
						mu.Unlock()
						_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
						return
					}
				}
				if strings.EqualFold(req.Method, http.MethodGet) && strings.Contains(req.Endpoint, "/hooks?") {
					if strings.Contains(req.Endpoint, "r5-unc-gh") {
						// Short page with malformed rel=next missing angle brackets.
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status":  http.StatusOK,
							"headers": map[string]string{"Link": `https://api.github.com/repos/acme/r5-unc-gh/hooks?per_page=100&page=2; rel=next`},
							"data":    []map[string]any{{"id": 950901, "active": true, "config": map[string]any{"url": "https://other.example/hooks/1"}}},
						})
						return
					}
					mu.Lock()
					mode := gh403ListMode
					if strings.Contains(req.Endpoint, "r5-exhaust") {
						mode = ghExhaustListMode
					}
					mu.Unlock()
					switch mode {
					case "403":
						_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusForbidden, "data": map[string]any{"message": "Forbidden"}})
						return
					case "503":
						_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusServiceUnavailable, "data": map[string]any{"message": "Unavailable"}})
						return
					case "still_present":
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status": http.StatusOK,
							"data": []map[string]any{{
								"id": 950101, "active": true,
								"config": map[string]any{"url": "https://r4-teamhub.example.test/hooks/v1/wh_known"},
							}},
						})
						return
					case "short_malformed_next":
						_ = json.NewEncoder(w).Encode(map[string]any{
							"status":  http.StatusOK,
							"headers": map[string]string{"Link": `https://api.github.com/repos/acme/r5-del403/hooks?per_page=100&page=2; rel=next`},
							"data":    []map[string]any{{"id": 959999, "active": true, "config": map[string]any{"url": "https://other.example/hooks/other"}}},
						})
						return
					}
				}
			}

			// Linear GraphQL proxy calls.
			var gql struct {
				Query     string         `json:"query"`
				Variables map[string]any `json:"variables"`
			}
			_ = json.Unmarshal(req.Body, &gql)
			if strings.Contains(gql.Query, "webhookCreate") {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhookCreate": map[string]any{
								"success": true,
								"webhook": map[string]any{"id": "lin_950201", "label": "Managed Linear", "url": "https://r4-teamhub.example.test/hooks/v1/wh_lin", "enabled": true},
							},
						},
					},
				})
				return
			}
			if strings.Contains(gql.Query, "webhookDelete") {
				mu.Lock()
				mode := lin403DelMode
				mu.Unlock()
				if mode == "forbidden" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status": http.StatusOK,
						"data": map[string]any{
							"errors": []any{map[string]any{"extensions": map[string]any{"code": "FORBIDDEN", "statusCode": 403}}},
						},
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data":   map[string]any{"data": map[string]any{"webhookDelete": map[string]any{"success": true}}},
				})
				return
			}
			if strings.Contains(gql.Query, "ListWebhooks") {
				mu.Lock()
				mode := lin403ListMode
				mu.Unlock()
				if mode == "missing_page_info" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status": http.StatusOK,
						"data": map[string]any{
							"data": map[string]any{
								"webhooks": map[string]any{
									"nodes": []any{},
								},
							},
						},
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhooks": map[string]any{
								"nodes":    []any{},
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

	// 1. Seed & provision GitHub known hook (DELETE 403 case).
	gh403Conn, gh403Up := "extconn_r5_gh403_"+suffix, "ca_r5_gh403_"+suffix
	r4SeedActiveConnection(t, env, aliceAccountID, gh403Conn, gh403Up, "github", "gh_r5_403", "alice-r5-403")
	if prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "github", TargetScope: "acme/r5-del403",
	}); prov.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision gh403: %+v", prov)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, gh403Conn, 1); err != nil {
		t.Fatalf("Disconnect gh403: %v", err)
	}

	// 2. Seed & provision Linear known hook (DELETE 403 + missing pageInfo case).
	lin403Conn, lin403Up := "extconn_r5_lin403_"+suffix, "ca_r5_lin403_"+suffix
	r4SeedActiveConnection(t, env, aliceAccountID, lin403Conn, lin403Up, "linear", "lin_r5_403", "alice-lin-403")
	if prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "linear", TargetScope: "*",
	}); prov.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision lin403: %+v", prov)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, lin403Conn, 1); err != nil {
		t.Fatalf("Disconnect lin403: %v", err)
	}

	// 3. Seed & provision GitHub known hook (DELETE 503 retry exhaustion case).
	ghExConn, ghExUp := "extconn_r5_ghex_"+suffix, "ca_r5_ghex_"+suffix
	r4SeedActiveConnection(t, env, aliceAccountID, ghExConn, ghExUp, "github", "gh_r5_ex", "alice-r5-ex")
	if prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "github", TargetScope: "acme/r5-exhaust",
	}); prov.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision ghEx: %+v", prov)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, ghExConn, 1); err != nil {
		t.Fatalf("Disconnect ghEx: %v", err)
	}

	// 4. Seed uncertain GitHub provision for short-page malformed rel=next check.
	uncConn, uncUp := "extconn_r5_unc_"+suffix, "ca_r5_unc_"+suffix
	uncEpID := "wh_00000000000000000000000000000501"
	r4SeedActiveConnection(t, env, aliceAccountID, uncConn, uncUp, "github", "gh_r5_unc", "alice-r5-unc")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'R5 Uncertain GH', 'github', '\x01'::bytea, false, true, 'actor_acme_alice')
	`, uncEpID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO managed_oauth_webhook_provisions (
			id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
			upstream_connection_id, webhook_endpoint_id, provider, target_scope, callback_url, status, expires_at
		) VALUES ($1, $2, 'actor_acme_alice', $3, 1, $4, $5, 'github', 'acme/r5-unc-gh', $6, 'uncertain', now() + interval '5 minutes')
	`, "mwhp_r5_unc_"+suffix, acmeTenant, uncConn, uncUp, uncEpID, "https://r4-teamhub.example.test/hooks/v1/"+uncEpID); err != nil {
		t.Fatal(err)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, uncConn, 1); err != nil {
		t.Fatalf("Disconnect uncConn: %v", err)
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

	assertBlocked := func(label, upID, connID string) {
		t.Helper()
		time.Sleep(150 * time.Millisecond)
		mu.Lock()
		rev := revokeSeq[upID]
		mu.Unlock()
		if rev != 0 {
			t.Fatalf("R5-P1-1 VIOLATION (%s): adapter.Revoke ran despite unconfirmed cleanup (seq=%d)", label, rev)
		}
		var connStatus string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM external_connections WHERE id = $1`, connID).Scan(&connStatus); err != nil {
			t.Fatal(err)
		}
		if connStatus != "disconnecting" {
			t.Fatalf("R5-P1-1 VIOLATION (%s): connection status = %q, want disconnecting", label, connStatus)
		}
	}

	// Verify Attempt 1 blocks adapter.Revoke for GitHub 403, Linear 403+missing-pageInfo, GitHub 503, and uncertain short-page malformed rel=next.
	st, code, _ := waitCleanupAttempts(gh403Up, 1)
	if st != "failed" || code != "provider_permission_denied" {
		t.Fatalf("gh403 attempt 1 got status=%q code=%q, want failed/provider_permission_denied", st, code)
	}
	assertBlocked("github DELETE 403 attempt 1", gh403Up, gh403Conn)

	st, code, _ = waitCleanupAttempts(lin403Up, 1)
	if st != "failed" || code != "provider_permission_denied" {
		t.Fatalf("lin403 attempt 1 got status=%q code=%q, want failed/provider_permission_denied", st, code)
	}
	assertBlocked("linear DELETE 403 + missing pageInfo attempt 1", lin403Up, lin403Conn)
	assertBlocked("uncertain github short-page malformed rel=next", uncUp, uncConn)
	if cnt := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE webhook_endpoint_id = $1 AND status = 'uncertain'`, uncEpID); cnt != 1 {
		t.Fatalf("R5-P1-1 VIOLATION: uncertain provision prematurely settled despite malformed short-page Link header (cnt=%d)", cnt)
	}

	// GitHub 403 Attempt 2 (hook still present on GET) & Attempt 3 (short-page malformed rel=next): MUST stay blocked!
	mu.Lock()
	gh403ListMode = "still_present"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, gh403Up)
	waitCleanupAttempts(gh403Up, 2)
	assertBlocked("github DELETE 403 attempt 2 (still present)", gh403Up, gh403Conn)

	mu.Lock()
	gh403ListMode = "short_malformed_next"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, gh403Up)
	waitCleanupAttempts(gh403Up, 3)
	assertBlocked("github DELETE 403 attempt 3 (short-page malformed rel=next)", gh403Up, gh403Conn)

	// Linear 403 Attempt 2 (still missing pageInfo): MUST stay blocked!
	r4WakeSnoozedCleanupJob(t, env, lin403Up)
	waitCleanupAttempts(lin403Up, 2)
	assertBlocked("linear DELETE 403 + missing pageInfo attempt 2", lin403Up, lin403Conn)

	// GitHub 503 retry exhaustion: drive through 6 consecutive failed attempts (> maxDisconnectRemoteWebhookCleanupAttempts=5).
	for attempt := 1; attempt <= 6; attempt++ {
		if attempt > 1 {
			r4WakeSnoozedCleanupJob(t, env, ghExUp)
		}
		st, code, _ = waitCleanupAttempts(ghExUp, attempt)
		assertBlocked("github DELETE 503 attempt "+strconv.Itoa(attempt), ghExUp, ghExConn)
	}
	if st != "failed" || code != "remote_delete_exhausted" {
		t.Fatalf("ghEx after 6 attempts got status=%q code=%q, want failed/remote_delete_exhausted", st, code)
	}

	// Recovery checks:
	// - gh403 DELETE recovers to 204 -> deleteSeq < revokeSeq and status='completed'.
	// - lin403 complete list confirms absence -> status='completed' and adapter.Revoke runs.
	// - ghEx DELETE returns provider 404 (confirmed absent) -> status='completed' and adapter.Revoke runs.
	mu.Lock()
	gh403DelMode = "ok"
	lin403ListMode = "complete_empty"
	ghExhaustDelMode = "404"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, gh403Up)
	r4WakeSnoozedCleanupJob(t, env, lin403Up)
	r4WakeSnoozedCleanupJob(t, env, ghExUp)

	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		done := revokeSeq[gh403Up] > 0 && revokeSeq[lin403Up] > 0 && revokeSeq[ghExUp] > 0
		mu.Unlock()
		if done {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	mu.Lock()
	gh403Del, gh403Rev := deleteSeq["gh:950101"], revokeSeq[gh403Up]
	lin403Rev := revokeSeq[lin403Up]
	ghExDel, ghExRev := deleteSeq["gh:950301"], revokeSeq[ghExUp]
	mu.Unlock()
	if gh403Del == 0 || gh403Rev == 0 || gh403Del >= gh403Rev {
		t.Fatalf("gh403 recovery ordering: del=%d rev=%d, want 0 < del < rev", gh403Del, gh403Rev)
	}
	if lin403Rev == 0 {
		t.Fatal("lin403 recovery did not revoke after complete-list absence confirmation")
	}
	if ghExDel == 0 || ghExRev == 0 || ghExDel >= ghExRev {
		t.Fatalf("ghEx recovery ordering: del=%d rev=%d, want 0 < del < rev", ghExDel, ghExRev)
	}
	if completed := countRows(t, env, `
		SELECT count(*) FROM managed_oauth_webhook_cleanups
		WHERE upstream_connection_id IN ($1, $2, $3) AND status = 'completed'
	`, gh403Up, lin403Up, ghExUp); completed != 3 {
		t.Fatalf("expected all 3 recovered cleanups completed, got %d", completed)
	}
}

// TestAutomationP2Round5StagedEndpointDeleteGuardProtectsUncertainProvisions verifies R5-P1-2:
//   - Owner attempting to delete a staged managed webhook endpoint by ID (whether linked
//     to an uncertain/in_flight managed_oauth_webhook_provisions row or before provision
//     registration) MUST be rejected with ErrManagedWebhookForbidden (HTTP 403) at both
//     the service layer and the underlying DeleteWebhookEndpoint SQL guard so ON DELETE
//     CASCADE never drops unreconciled provision ledger rows.
//   - Deleting an active completed managed webhook endpoint (backed by managed_oauth_webhooks)
//     continues to succeed and trigger remote cleanup.
func TestAutomationP2Round5StagedEndpointDeleteGuardProtectsUncertainProvisions(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var deleteHits atomic.Int32
	_, whSvc, _ := r4NewComposioWebhookHarness(t, env, aliceAccountID, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var req struct {
				Endpoint string `json:"endpoint"`
				Method   string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if strings.EqualFold(req.Method, http.MethodPost) && strings.Contains(req.Endpoint, "r5-uncertain") {
				// Simulate lost response after remote creation -> creates uncertain provision.
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`{"error":"upstream_response_lost"}`))
				return
			}
			if strings.EqualFold(req.Method, http.MethodPost) && strings.Contains(req.Endpoint, "r5-active") {
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":952001,"active":true,"events":["pull_request"]}}`))
				return
			}
			if strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/") {
				deleteHits.Add(1)
				_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
				return
			}
		}
		w.WriteHeader(http.StatusNotFound)
	})

	connID := "extconn_r5_p12_" + suffix
	upID := "ca_r5_p12_" + suffix
	r4SeedActiveConnection(t, env, aliceAccountID, connID, upID, "github", "gh_r5_p12", "alice-r5-p12")

	ownerAuth := webhook.Authority{
		TenantID:         acmeTenant,
		OwnerActorID:     "actor_acme_alice",
		CreatedByActorID: "actor_acme_alice",
	}

	// 1. Trigger lost-response provisioning -> disabled staged endpoint + uncertain provision row.
	uncProv := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "github", TargetScope: "acme/r5-uncertain",
	})
	if uncProv.Status != webhook.ProvisionStatusManualRequired {
		t.Fatalf("expected manual_required on lost create response, got %+v", uncProv)
	}
	var uncProvID, uncEpID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id, webhook_endpoint_id
		FROM managed_oauth_webhook_provisions
		WHERE external_connection_id = $1 AND status = 'uncertain'
	`, connID).Scan(&uncProvID, &uncEpID); err != nil {
		t.Fatalf("load uncertain provision: %v", err)
	}

	// Service-layer Delete by ID MUST be rejected with ErrManagedWebhookForbidden.
	if err := whSvc.Delete(ctx, ownerAuth, uncEpID); !errors.Is(err, webhook.ErrManagedWebhookForbidden) {
		t.Fatalf("R5-P1-2 VIOLATION: Service.Delete on uncertain staged endpoint = %v, want ErrManagedWebhookForbidden", err)
	}
	// Public HTTP DELETE endpoint MUST also return 403 FORBIDDEN.
	if code, _, body := env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/webhooks/"+uncEpID, nil, ""); code != http.StatusForbidden {
		t.Fatalf("R5-P1-2 VIOLATION: HTTP DELETE on uncertain staged endpoint = %d (%s), want 403", code, body)
	}
	// Underlying SQL DeleteWebhookEndpoint and batch DeleteWebhookEndpointsByIDs guards MUST also refuse to delete.
	if _, err := store.New(env.pool).DeleteWebhookEndpoint(ctx, store.DeleteWebhookEndpointParams{
		ID: uncEpID, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("R5-P1-2 VIOLATION: SQL DeleteWebhookEndpoint on uncertain staged endpoint = %v, want pgx.ErrNoRows", err)
	}
	if deleted, err := store.New(env.pool).DeleteWebhookEndpointsByIDs(ctx, []string{uncEpID}); err != nil || deleted != 0 {
		t.Fatalf("R6-P2-1 VIOLATION: SQL DeleteWebhookEndpointsByIDs on uncertain staged endpoint = (%d, %v), want (0, nil)", deleted, err)
	}
	// Both webhook_endpoints and managed_oauth_webhook_provisions rows MUST remain intact.
	if cnt := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE id = $1`, uncEpID); cnt != 1 {
		t.Fatalf("R5-P1-2 VIOLATION: uncertain staged endpoint deleted (cnt=%d)", cnt)
	}
	if cnt := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE id = $1 AND status = 'uncertain'`, uncProvID); cnt != 1 {
		t.Fatalf("R5-P1-2 VIOLATION: uncertain provision cascade-deleted (cnt=%d)", cnt)
	}

	// 2. Seed an in_flight provision row and verify identical service + SQL rejection.
	inflightEpID := "wh_00000000000000000000000000000512"
	inflightProvID := "mwhp_r5_inflight_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'R5 Inflight Staged', 'github', '\x01'::bytea, false, true, 'actor_acme_alice')
	`, inflightEpID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO managed_oauth_webhook_provisions (
			id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
			upstream_connection_id, webhook_endpoint_id, provider, target_scope, callback_url, status, expires_at
		) VALUES ($1, $2, 'actor_acme_alice', $3, 1, $4, $5, 'github', 'acme/r5-inflight', $6, 'in_flight', now() + interval '5 minutes')
	`, inflightProvID, acmeTenant, connID, upID, inflightEpID, "https://r4-teamhub.example.test/hooks/v1/"+inflightEpID); err != nil {
		t.Fatal(err)
	}
	if err := whSvc.Delete(ctx, ownerAuth, inflightEpID); !errors.Is(err, webhook.ErrManagedWebhookForbidden) {
		t.Fatalf("R5-P1-2 VIOLATION: Service.Delete on in_flight staged endpoint = %v, want ErrManagedWebhookForbidden", err)
	}
	if _, err := store.New(env.pool).DeleteWebhookEndpoint(ctx, store.DeleteWebhookEndpointParams{
		ID: inflightEpID, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("R5-P1-2 VIOLATION: SQL DeleteWebhookEndpoint on in_flight staged endpoint = %v, want pgx.ErrNoRows", err)
	}
	if deleted, err := store.New(env.pool).DeleteWebhookEndpointsByIDs(ctx, []string{inflightEpID}); err != nil || deleted != 0 {
		t.Fatalf("R6-P2-1 VIOLATION: SQL DeleteWebhookEndpointsByIDs on in_flight staged endpoint = (%d, %v), want (0, nil)", deleted, err)
	}
	if cnt := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE id = $1 AND status = 'in_flight'`, inflightProvID); cnt != 1 {
		t.Fatalf("R5-P1-2 VIOLATION: in_flight provision lost (cnt=%d)", cnt)
	}

	// 3. Staged managed endpoint prior to provision row registration (no managed_oauth_webhooks row) MUST also be rejected.
	preProvEpID := "wh_00000000000000000000000000000513"
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'R5 Pre-Provision Staged', 'github', '\x01'::bytea, false, true, 'actor_acme_alice')
	`, preProvEpID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if err := whSvc.Delete(ctx, ownerAuth, preProvEpID); !errors.Is(err, webhook.ErrManagedWebhookForbidden) {
		t.Fatalf("R5-P1-2 VIOLATION: Service.Delete on unmapped staged managed endpoint = %v, want ErrManagedWebhookForbidden", err)
	}
	if _, err := store.New(env.pool).DeleteWebhookEndpoint(ctx, store.DeleteWebhookEndpointParams{
		ID: preProvEpID, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("R5-P1-2 VIOLATION: SQL DeleteWebhookEndpoint on unmapped staged managed endpoint = %v, want pgx.ErrNoRows", err)
	}
	if deleted, err := store.New(env.pool).DeleteWebhookEndpointsByIDs(ctx, []string{preProvEpID}); err != nil || deleted != 0 {
		t.Fatalf("R6-P2-1 VIOLATION: SQL DeleteWebhookEndpointsByIDs on unmapped staged managed endpoint = (%d, %v), want (0, nil)", deleted, err)
	}
	if cnt := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE id = $1`, preProvEpID); cnt != 1 {
		t.Fatalf("R5-P1-2/R6-P2-1 VIOLATION: unmapped staged managed endpoint lost (cnt=%d)", cnt)
	}

	// 4. Deleting a completed active managed webhook (with managed_oauth_webhooks row) still succeeds cleanly.
	activeProv := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", OwnerAccountID: aliceAccountID,
		Provider: "github", TargetScope: "acme/r5-active",
	})
	if activeProv.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision active managed webhook: %+v", activeProv)
	}
	var activeEpID string
	if err := env.pool.QueryRow(ctx, `
		SELECT webhook_endpoint_id FROM managed_oauth_webhooks
		WHERE external_connection_id = $1 AND target_scope = 'acme/r5-active'
	`, connID).Scan(&activeEpID); err != nil {
		t.Fatal(err)
	}
	if err := whSvc.Delete(ctx, ownerAuth, activeEpID); err != nil {
		t.Fatalf("Delete on completed active managed webhook failed: %v", err)
	}
	if deleteHits.Load() != 1 {
		t.Fatalf("expected 1 remote delete hit on active managed webhook delete, got %d", deleteHits.Load())
	}
	if cnt := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE id = $1`, activeEpID); cnt != 0 {
		t.Fatalf("expected active managed webhook deleted, remaining=%d", cnt)
	}
}

// TestAutomationP2Round5ProactiveEnqueueForShareAbortsOnTargetChange verifies R5-P2-1
// under -race against real PostgreSQL 17:
//   - If an endpoint is admitted without TargetRoomID (proactive route) and concurrently
//     updated to target a specific Room before proactive enqueue acquires FOR SHARE,
//     proactive enqueue MUST abort with ErrDisabled and insert 0 proactive.event River jobs.
//   - Conversely, if an endpoint is admitted with TargetRoomID (direct Room route) and
//     concurrently cleared to nil (proactive route), deliverToTargetRoom MUST abort with
//     ErrDisabled and write 0 Room messages.
//   - Concurrent Receive vs Update under -race never enqueues stale proactive jobs after
//     an aborted delivery.
func TestAutomationP2Round5ProactiveEnqueueForShareAbortsOnTargetChange(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	anotherMeRoom := anotherMeRoomID(t, pool, "actor_acme_alice")

	var anotherMeMgmtID string
	if err := pool.QueryRow(ctx, `
		SELECT agent_management_id FROM agent_registrations
		WHERE represented_human_actor_id = 'actor_acme_alice' AND agent_type = 'anotherme'
	`).Scan(&anotherMeMgmtID); err != nil {
		t.Fatalf("select anotherme registration: %v", err)
	}
	issued, err := agentcredential.New(pool).IssueManaged(ctx, anotherMeMgmtID, "R5 proactive target race")
	if err != nil {
		t.Fatalf("issue credential: %v", err)
	}
	seedProactiveRules(t, pool, "actor_acme_alice", 2,
		proactiveRuleRecord(proactiveActiveRuleID, "delegate github pr events", "active", false, "learned"))
	if status, _, body := env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/proactive-rules/"+proactiveActiveRuleID+"/mandate",
		map[string]string{"mandate": "create_and_delegate"}, ""); status != http.StatusOK {
		t.Fatalf("grant mandate status=%d body=%s", status, body)
	}

	delegateSub := func(prKey, title string) string {
		t.Helper()
		code, _, raw := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/proactive/acts", issued.AccessToken, map[string]any{
			"rule_id":           proactiveActiveRuleID,
			"delegate":          true,
			"event_source":      "github",
			"event_external_id": prKey,
			"title":             title,
			"brief":             "Track " + prKey,
		}, taskDelegationRoomContext(anotherMeRoom))
		if code != http.StatusOK {
			t.Fatalf("delegate subscription %s: %d %s", prKey, code, raw)
		}
		var out struct {
			SubscriptionID string `json:"subscription_id"`
		}
		decode(t, raw, &out)
		return out.SubscriptionID
	}

	subProactivePause := delegateSub("acme/r5-pro-retarget#1", "R5 Proactive Retarget")
	subRoomPause := delegateSub("acme/r5-room-retarget#2", "R5 Room Retarget")

	proactiveSvc := proactive.New(pool, nil, nil)
	whSvc := webhook.New(pool, mustSecretBox(t), proactiveSvc)

	targetRoomID := env.createRoom(alice, acmeTenant, "R5 Target Room "+suffix, "r5-target-"+suffix)
	baselineRoomMsgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id = $1`, targetRoomID)

	ownerAuth := webhook.Authority{
		TenantID:         acmeTenant,
		OwnerActorID:     "actor_acme_alice",
		CreatedByActorID: "actor_acme_alice",
	}

	// --- Part A: Deterministic nil -> targetRoomID change aborts proactive enqueue ---
	proEp, err := whSvc.Create(ctx, ownerAuth, webhook.CreateInput{
		Name:    "R5 Proactive Hook " + suffix,
		Adapter: webhook.AdapterGitHub,
	})
	if err != nil {
		t.Fatalf("create proactive webhook: %v", err)
	}

	pauseTx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var pauseCheck string
	if err := pauseTx.QueryRow(ctx, `SELECT id FROM task_subscriptions WHERE id = $1 FOR UPDATE`, subProactivePause).Scan(&pauseCheck); err != nil {
		_ = pauseTx.Rollback(ctx)
		t.Fatal(err)
	}

	proPayload := []byte(`{
		"action": "created",
		"repository": {"full_name": "acme/r5-pro-retarget"},
		"issue": {"number": 1, "title": "Proactive Target Retarget"},
		"comment": {"id": 9501, "body": "Must abort stale proactive enqueue when retargeted to room"},
		"sender": {"id": 9, "login": "oldwinter", "type": "User"}
	}`)
	recvDone := make(chan struct {
		res webhook.ReceiveResult
		err error
	}, 1)
	go func() {
		res, rerr := whSvc.Receive(ctx, webhook.ReceiveInput{
			HookID: proEp.Endpoint.ID,
			Headers: http.Header{
				"X-GitHub-Event":      {"issue_comment"},
				"X-GitHub-Delivery":   {"r5-pro-retarget-" + suffix},
				"X-Hub-Signature-256": {"sha256=" + hmacHexSHA256(proEp.Secret, proPayload)},
			},
			RawBody: proPayload,
		})
		recvDone <- struct {
			res webhook.ReceiveResult
			err error
		}{res: res, err: rerr}
	}()

	waitSubBlocked := func() {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var waiting int
			if err := pool.QueryRow(ctx, `
				SELECT count(*)
				FROM pg_stat_activity
				WHERE datname = current_database()
				  AND wait_event_type = 'Lock'
				  AND query LIKE '%LockTaskSubscriptionForUpdate%'
			`).Scan(&waiting); err == nil && waiting > 0 {
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatal("deliverSubscribedEvent did not block on LockTaskSubscriptionForUpdate in time")
	}
	waitSubBlocked()

	updateCtx, cancelUpdate := context.WithCancel(ctx)
	defer cancelUpdate()
	updateTx, err := pool.Begin(updateCtx)
	if err != nil {
		_ = pauseTx.Rollback(ctx)
		t.Fatal(err)
	}
	updateLockAcquired := make(chan error, 1)
	go func() {
		var id string
		updateLockAcquired <- updateTx.QueryRow(updateCtx, `SELECT id FROM webhook_endpoints WHERE id = $1 FOR UPDATE`, proEp.Endpoint.ID).Scan(&id)
	}()
	time.Sleep(60 * time.Millisecond)
	select {
	case lerr := <-updateLockAcquired:
		_ = pauseTx.Rollback(ctx)
		_ = updateTx.Rollback(ctx)
		t.Fatalf("FOR UPDATE acquired while deliverSubscribedEvent held FOR SHARE (err=%v)", lerr)
	default:
	}

	// Drop subscription and commit pauseTx -> deliverSubscribedEvent finishes with 0
	// deliveries -> updateTx takes FOR UPDATE -> proactive enqueue blocks behind updateTx!
	if _, err := store.New(pauseTx).DropTaskSubscription(ctx, store.DropTaskSubscriptionParams{
		ID:               subProactivePause,
		DroppedByKind:    proactive.SubscriptionDroppedByOwner,
		DroppedByActorID: "actor_acme_alice",
		DropReason:       "r5 proactive target test drop",
	}); err != nil {
		_ = pauseTx.Rollback(ctx)
		cancelUpdate()
		<-updateLockAcquired
		_ = updateTx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := pauseTx.Commit(ctx); err != nil {
		cancelUpdate()
		<-updateLockAcquired
		_ = updateTx.Rollback(ctx)
		t.Fatal(err)
	}
	if lerr := <-updateLockAcquired; lerr != nil {
		_ = updateTx.Rollback(ctx)
		t.Fatalf("updateTx failed to acquire FOR UPDATE: %v", lerr)
	}

	// While updateTx holds FOR UPDATE, proactive enqueue MUST block on FOR SHARE.
	time.Sleep(80 * time.Millisecond)
	select {
	case res := <-recvDone:
		_ = updateTx.Rollback(ctx)
		t.Fatalf("R5-P2-1 VIOLATION: proactive enqueue completed while FOR UPDATE was held (res=%+v err=%v)", res.res, res.err)
	default:
	}

	// Retarget endpoint from nil (proactive) -> targetRoomID (direct room) and commit.
	if _, err := updateTx.Exec(ctx, `UPDATE webhook_endpoints SET target_room_id = $2, updated_at = now() WHERE id = $1`, proEp.Endpoint.ID, targetRoomID); err != nil {
		_ = updateTx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := updateTx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	recRes := <-recvDone
	if !errors.Is(recRes.err, webhook.ErrDisabled) || recRes.res.Status != "disabled" {
		t.Fatalf("R5-P2-1 VIOLATION: proactive Receive after nil->room retarget = (%+v, %v), want disabled/ErrDisabled", recRes.res, recRes.err)
	}
	if jobsCnt := countRows(t, env, `
		SELECT count(*) FROM river_job
		WHERE kind = 'proactive.event'
		  AND args->'event'->>'webhook_endpoint_id' = $1
	`, proEp.Endpoint.ID); jobsCnt != 0 {
		t.Fatalf("R5-P2-1 VIOLATION: stale proactive.event job enqueued after nil->room retarget (count=%d)", jobsCnt)
	}
	if msgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id = $1`, targetRoomID); msgs != baselineRoomMsgs {
		t.Fatalf("expected no room messages written on aborted proactive delivery (got=%d baseline=%d)", msgs, baselineRoomMsgs)
	}
	var delivStatus string
	if err := pool.QueryRow(ctx, `SELECT status FROM webhook_deliveries WHERE id = $1`, recRes.res.DeliveryID).Scan(&delivStatus); err != nil {
		t.Fatal(err)
	}
	if delivStatus != "disabled" {
		t.Fatalf("R5-P2-1 VIOLATION: delivery status = %q, want disabled", delivStatus)
	}

	// --- Part B: Deterministic targetRoomID -> nil change aborts direct-room delivery ---
	roomEp, err := whSvc.Create(ctx, ownerAuth, webhook.CreateInput{
		Name:         "R5 Direct Room Hook " + suffix,
		Adapter:      webhook.AdapterGitHub,
		TargetRoomID: &targetRoomID,
	})
	if err != nil {
		t.Fatalf("create direct room webhook: %v", err)
	}
	pauseTx2, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := pauseTx2.QueryRow(ctx, `SELECT id FROM task_subscriptions WHERE id = $1 FOR UPDATE`, subRoomPause).Scan(&pauseCheck); err != nil {
		_ = pauseTx2.Rollback(ctx)
		t.Fatal(err)
	}
	roomPayload := []byte(`{
		"action": "created",
		"repository": {"full_name": "acme/r5-room-retarget"},
		"issue": {"number": 2, "title": "Room Target Retarget"},
		"comment": {"id": 9502, "body": "Must abort stale direct-room delivery when cleared to proactive"},
		"sender": {"id": 9, "login": "oldwinter", "type": "User"}
	}`)
	recvDone2 := make(chan struct {
		res webhook.ReceiveResult
		err error
	}, 1)
	go func() {
		res, rerr := whSvc.Receive(ctx, webhook.ReceiveInput{
			HookID: roomEp.Endpoint.ID,
			Headers: http.Header{
				"X-GitHub-Event":      {"issue_comment"},
				"X-GitHub-Delivery":   {"r5-room-retarget-" + suffix},
				"X-Hub-Signature-256": {"sha256=" + hmacHexSHA256(roomEp.Secret, roomPayload)},
			},
			RawBody: roomPayload,
		})
		recvDone2 <- struct {
			res webhook.ReceiveResult
			err error
		}{res: res, err: rerr}
	}()
	waitSubBlocked()

	updateCtx2, cancelUpdate2 := context.WithCancel(ctx)
	defer cancelUpdate2()
	updateTx2, err := pool.Begin(updateCtx2)
	if err != nil {
		_ = pauseTx2.Rollback(ctx)
		t.Fatal(err)
	}
	updateLock2 := make(chan error, 1)
	go func() {
		var id string
		updateLock2 <- updateTx2.QueryRow(updateCtx2, `SELECT id FROM webhook_endpoints WHERE id = $1 FOR UPDATE`, roomEp.Endpoint.ID).Scan(&id)
	}()
	time.Sleep(60 * time.Millisecond)
	select {
	case lerr := <-updateLock2:
		_ = pauseTx2.Rollback(ctx)
		_ = updateTx2.Rollback(ctx)
		t.Fatalf("FOR UPDATE acquired while deliverSubscribedEvent held FOR SHARE (err=%v)", lerr)
	default:
	}
	if _, err := store.New(pauseTx2).DropTaskSubscription(ctx, store.DropTaskSubscriptionParams{
		ID:               subRoomPause,
		DroppedByKind:    proactive.SubscriptionDroppedByOwner,
		DroppedByActorID: "actor_acme_alice",
		DropReason:       "r5 room target test drop",
	}); err != nil {
		_ = pauseTx2.Rollback(ctx)
		cancelUpdate2()
		<-updateLock2
		_ = updateTx2.Rollback(ctx)
		t.Fatal(err)
	}
	if err := pauseTx2.Commit(ctx); err != nil {
		cancelUpdate2()
		<-updateLock2
		_ = updateTx2.Rollback(ctx)
		t.Fatal(err)
	}
	if lerr := <-updateLock2; lerr != nil {
		_ = updateTx2.Rollback(ctx)
		t.Fatal(lerr)
	}
	time.Sleep(80 * time.Millisecond)
	select {
	case res := <-recvDone2:
		_ = updateTx2.Rollback(ctx)
		t.Fatalf("R5-P2-1 VIOLATION: deliverToTargetRoom completed while FOR UPDATE was held (res=%+v err=%v)", res.res, res.err)
	default:
	}
	if _, err := updateTx2.Exec(ctx, `UPDATE webhook_endpoints SET target_room_id = NULL, updated_at = now() WHERE id = $1`, roomEp.Endpoint.ID); err != nil {
		_ = updateTx2.Rollback(ctx)
		t.Fatal(err)
	}
	if err := updateTx2.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	recRes2 := <-recvDone2
	if !errors.Is(recRes2.err, webhook.ErrDisabled) || recRes2.res.Status != "disabled" {
		t.Fatalf("R5-P2-1 VIOLATION: direct-room Receive after room->nil retarget = (%+v, %v), want disabled/ErrDisabled", recRes2.res, recRes2.err)
	}
	if msgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id = $1`, targetRoomID); msgs != baselineRoomMsgs {
		t.Fatalf("R5-P2-1 VIOLATION: room message written after room->nil retarget (got=%d baseline=%d)", msgs, baselineRoomMsgs)
	}

	// --- Part C: Concurrent -race loop racing proactive Receive vs Update(nil -> targetRoomID) ---
	for iter := 0; iter < 6; iter++ {
		iterRoom := env.createRoom(alice, acmeTenant, "R5 Race Room "+suffix+" "+strconv.Itoa(iter), "r5-race-"+suffix+"-"+strconv.Itoa(iter))
		ep, cerr := whSvc.Create(ctx, ownerAuth, webhook.CreateInput{
			Name:    "R5 Proactive Race Hook " + strconv.Itoa(iter),
			Adapter: webhook.AdapterStandard,
		})
		if cerr != nil {
			t.Fatal(cerr)
		}
		payload := []byte(`{"event":"deploy","id":"r5-race-` + strconv.Itoa(iter) + `"}`)
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		sig := hmacHexSHA256(ep.Secret, []byte(ts+"."+string(payload)))

		startCh := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		var updErr, recvErr error
		var recvRes webhook.ReceiveResult
		go func() {
			defer wg.Done()
			<-startCh
			recvRes, recvErr = whSvc.Receive(ctx, webhook.ReceiveInput{
				HookID: ep.Endpoint.ID,
				Headers: http.Header{
					"X-Webhook-Timestamp": {ts},
					"X-Webhook-Signature": {"sha256=" + sig},
				},
				RawBody: payload,
			})
		}()
		go func() {
			defer wg.Done()
			<-startCh
			roomPtr := &iterRoom
			_, updErr = whSvc.Update(ctx, ownerAuth, ep.Endpoint.ID, webhook.UpdateInput{
				TargetRoomID: &roomPtr,
			})
		}()
		close(startCh)
		wg.Wait()
		if updErr != nil {
			t.Fatalf("iter %d webhook.Update error: %v", iter, updErr)
		}
		proJobs := countRows(t, env, `
			SELECT count(*) FROM river_job
			WHERE kind = 'proactive.event'
			  AND args->'event'->>'webhook_endpoint_id' = $1
		`, ep.Endpoint.ID)
		roomMsgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id = $1`, iterRoom)
		switch {
		case errors.Is(recvErr, webhook.ErrDisabled):
			if proJobs != 0 || roomMsgs != 0 {
				t.Fatalf("R5-P2-1 VIOLATION iter %d: aborted delivery still produced proJobs=%d roomMsgs=%d", iter, proJobs, roomMsgs)
			}
		case recvErr != nil:
			t.Fatalf("iter %d unexpected Receive error: %v", iter, recvErr)
		case recvRes.Status == "routed_proactive":
			if proJobs != 1 || roomMsgs != 0 {
				t.Fatalf("iter %d routed_proactive expected proJobs=1 roomMsgs=0, got %d/%d", iter, proJobs, roomMsgs)
			}
		case recvRes.Status == "routed_room":
			if proJobs != 0 || roomMsgs != 1 {
				t.Fatalf("iter %d routed_room expected proJobs=0 roomMsgs=1, got %d/%d", iter, proJobs, roomMsgs)
			}
		default:
			t.Fatalf("iter %d unexpected Receive status: %+v", iter, recvRes)
		}
	}
}

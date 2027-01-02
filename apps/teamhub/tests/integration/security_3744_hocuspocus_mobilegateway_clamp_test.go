package integration_test

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func newSec3744MockDocRuntime(t *testing.T) string {
	t.Helper()
	stateBytes := []byte{1, 2, 3, 4}
	stateDigest := sha256.Sum256(stateBytes)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+nodeServicesInternalToken {
			http.Error(w, `{"code":"unauthenticated"}`, http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/internal/v1/documents/import":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"state_bytes":        base64.StdEncoding.EncodeToString(stateBytes),
				"bytes_sha256":       hex.EncodeToString(stateDigest[:]),
				"state_vector":       "AA==",
				"state_hash":         hex.EncodeToString(stateDigest[:]),
				"state_hash_version": 1,
				"complete_references": map[string]any{
					"document_asset_ids":  []string{},
					"document_thread_ids": []string{},
				},
				"warnings": []string{},
			})
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	registerIntegrationServerCleanup(t, srv)
	return srv.URL
}

type decodedCollabTokenClaims struct {
	SessionID       string `json:"session_id"`
	DocumentID      string `json:"document_id"`
	ActorID         string `json:"actor_id"`
	Mode            string `json:"mode"`
	ExpiresAtMillis int64  `json:"expires_at"`
	PermissionCount int64  `json:"permission_count"`
}

func decodeCollabCredentialClaims(t *testing.T, token string) decodedCollabTokenClaims {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		t.Fatalf("unexpected collaboration credential format: %q", token)
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode collaboration credential payload: %v", err)
	}
	var claims decodedCollabTokenClaims
	if err := json.Unmarshal(raw, &claims); err != nil {
		t.Fatalf("unmarshal collaboration credential claims: %v", err)
	}
	return claims
}

func assertPhoneConnectedState(t *testing.T, env *testEnv, client *http.Client, phoneID string, wantConnected bool) {
	t.Helper()
	status, _, body := env.request(client, http.MethodGet, "/v0/me/phones", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET /v0/me/phones status=%d body=%s", status, body)
	}
	var list struct {
		Items []struct {
			ID        string `json:"id"`
			Connected bool   `json:"connected"`
		} `json:"items"`
	}
	decode(t, body, &list)
	for _, item := range list.Items {
		if item.ID == phoneID {
			if item.Connected != wantConnected {
				t.Fatalf("GET /v0/me/phones phone %s connected=%v, want %v", phoneID, item.Connected, wantConnected)
			}
			return
		}
	}
	if wantConnected {
		t.Fatalf("GET /v0/me/phones missing phone %s: %s", phoneID, body)
	}
}

func readPGDatabaseDeadlocks(t *testing.T, env *testEnv) int64 {
	t.Helper()
	var deadlocks int64
	if err := env.pool.QueryRow(t.Context(), `SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`).Scan(&deadlocks); err != nil {
		t.Fatalf("read pg_stat_database.deadlocks: %v", err)
	}
	return deadlocks
}

func TestSecurity3744HocuspocusCredentialInvalidationOnPolicyClamp(t *testing.T) {
	allowParallelIntegrationTest(t)
	docRuntimeURL := newSec3744MockDocRuntime(t)
	env, owner := newSecurity3625EnterpriseMobileEnv(t, func(c *config.Config) {
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.RoomDocument.RuntimeURL = docRuntimeURL
	})

	putSecurity3538MaxSessionTTL(t, env, owner, 720)
	roomID := env.createRoom(owner, acmeTenant, "Hocuspocus Clamp Room", "sec-3744-doc-room")

	status, _, docBody := env.request(owner, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "sec-3744-room-doc")
	if status != http.StatusCreated {
		t.Fatalf("create room document status=%d body=%s", status, docBody)
	}
	var doc roomDocumentResponse
	decode(t, docBody, &doc)

	// Create two sessions for Alice: one aged (2h old -> expired at 1h) and one
	// fresh (15m old -> still valid at 1h, but clamped from 720h to created+1h).
	agedClient, agedSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
	freshClient, freshSess, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)

	now := time.Now().UTC().Truncate(time.Microsecond)
	agedCreated := now.Add(-2 * time.Hour)
	freshCreated := now.Add(-15 * time.Minute)
	for _, s := range []struct {
		id      string
		created time.Time
	}{
		{agedSess.ID, agedCreated},
		{freshSess.ID, freshCreated},
	} {
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			s.id, s.created, s.created.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("seed session %s: %v", s.id, err)
		}
	}

	type credResponse struct {
		DocumentID              string    `json:"document_id"`
		CollaborationCredential string    `json:"collaboration_credential"`
		ExpiresAt               time.Time `json:"expires_at"`
	}

	// Obtain write, read, and open credentials under 720h policy.
	status, _, writeBody := env.request(agedClient, http.MethodPost, "/v0/documents/"+doc.ID+"/collaboration-credentials", nil, "")
	if status != http.StatusCreated {
		t.Fatalf("aged write credential status=%d body=%s", status, writeBody)
	}
	var preWriteCred credResponse
	decode(t, writeBody, &preWriteCred)
	preWriteClaims := decodeCollabCredentialClaims(t, preWriteCred.CollaborationCredential)

	status, _, readBody := env.request(agedClient, http.MethodPost, "/v0/documents/"+doc.ID+"/read-session-credentials", nil, "")
	if status != http.StatusCreated {
		t.Fatalf("aged read credential status=%d body=%s", status, readBody)
	}
	var preReadCred credResponse
	decode(t, readBody, &preReadCred)
	preReadClaims := decodeCollabCredentialClaims(t, preReadCred.CollaborationCredential)

	status, _, openBody := env.request(freshClient, http.MethodPost, "/v0/documents/"+doc.ID+"/open", nil, "")
	if status != http.StatusOK {
		t.Fatalf("fresh open document status=%d body=%s", status, openBody)
	}
	var preOpenResp struct {
		CollaborationCredential *credResponse `json:"collaboration_credential"`
	}
	decode(t, openBody, &preOpenResp)
	if preOpenResp.CollaborationCredential == nil {
		t.Fatalf("expected collaboration_credential from /open, got %s", openBody)
	}
	preOpenClaims := decodeCollabCredentialClaims(t, preOpenResp.CollaborationCredential.CollaborationCredential)

	permBefore := documentPermissionCount(t, env, doc.ID)
	if preWriteClaims.PermissionCount != permBefore || preReadClaims.PermissionCount != permBefore || preOpenClaims.PermissionCount != permBefore {
		t.Fatalf("pre-tighten token permission counts = (%d, %d, %d), want %d",
			preWriteClaims.PermissionCount, preReadClaims.PermissionCount, preOpenClaims.PermissionCount, permBefore)
	}
	discBefore := documentDisconnects(t, env, doc.ID, "actor_acme_alice")
	var invEventsBefore int
	if err := env.pool.QueryRow(t.Context(), `
		SELECT COUNT(*) FROM document_events
		WHERE document_id = $1 AND event_type = 'document.access_invalidated'`, doc.ID,
	).Scan(&invEventsBefore); err != nil {
		t.Fatalf("count document.access_invalidated before tighten: %v", err)
	}

	// Tighten max_session_ttl_hours 720h -> 1h.
	putSecurity3538MaxSessionTTL(t, env, owner, 1)

	// 1. Permission count MUST increment, document.access_invalidated MUST be
	// appended, and document.runtime_disconnect MUST be enqueued for Alice.
	permAfter := documentPermissionCount(t, env, doc.ID)
	if permAfter <= permBefore {
		t.Fatalf("permission_count did not increment on policy tighten: before=%d after=%d", permBefore, permAfter)
	}
	if permAfter == preWriteClaims.PermissionCount || permAfter == preReadClaims.PermissionCount || permAfter == preOpenClaims.PermissionCount {
		t.Fatalf("pre-tightening credentials still match permission_count=%d", permAfter)
	}
	discAfter := documentDisconnects(t, env, doc.ID, "actor_acme_alice")
	if discAfter <= discBefore {
		t.Fatalf("document.runtime_disconnect not enqueued for Alice: before=%d after=%d", discBefore, discAfter)
	}
	var invEventsAfter int
	if err := env.pool.QueryRow(t.Context(), `
		SELECT COUNT(*) FROM document_events
		WHERE document_id = $1 AND event_type = 'document.access_invalidated'`, doc.ID,
	).Scan(&invEventsAfter); err != nil {
		t.Fatalf("count document.access_invalidated after tighten: %v", err)
	}
	if invEventsAfter <= invEventsBefore {
		t.Fatalf("document.access_invalidated not appended: before=%d after=%d", invEventsBefore, invEventsAfter)
	}

	// 2. Expired aged session MUST be rejected on all 3 credential endpoints.
	for _, ep := range []string{
		"/v0/documents/" + doc.ID + "/open",
		"/v0/documents/" + doc.ID + "/collaboration-credentials",
		"/v0/documents/" + doc.ID + "/read-session-credentials",
	} {
		st, _, body := env.request(agedClient, http.MethodPost, ep, nil, "")
		if st != http.StatusUnauthorized || !strings.Contains(string(body), "UNAUTHENTICATED") {
			t.Fatalf("expired session POST %s status=%d body=%s, want 401 UNAUTHENTICATED", ep, st, body)
		}
	}

	// 3. Fresh still-valid session MUST receive clamped ExpiresAtMillis <= created+1h
	// and the bumped permissionCount across all 3 endpoints.
	wantClampedExpiry := freshCreated.Add(time.Hour)
	for _, ep := range []struct {
		path       string
		wantStatus int
		isOpen     bool
	}{
		{"/v0/documents/" + doc.ID + "/collaboration-credentials", http.StatusCreated, false},
		{"/v0/documents/" + doc.ID + "/read-session-credentials", http.StatusCreated, false},
		{"/v0/documents/" + doc.ID + "/open", http.StatusOK, true},
	} {
		st, _, body := env.request(freshClient, http.MethodPost, ep.path, nil, "")
		if st != ep.wantStatus {
			t.Fatalf("fresh POST %s status=%d body=%s, want %d", ep.path, st, body, ep.wantStatus)
		}
		var cred credResponse
		if ep.isOpen {
			var openResp struct {
				CollaborationCredential *credResponse `json:"collaboration_credential"`
			}
			decode(t, body, &openResp)
			if openResp.CollaborationCredential == nil {
				t.Fatalf("fresh /open missing credential: %s", body)
			}
			cred = *openResp.CollaborationCredential
		} else {
			decode(t, body, &cred)
		}
		claims := decodeCollabCredentialClaims(t, cred.CollaborationCredential)
		if claims.PermissionCount != permAfter {
			t.Fatalf("fresh POST %s permission_count=%d, want %d", ep.path, claims.PermissionCount, permAfter)
		}
		if claims.ExpiresAtMillis > wantClampedExpiry.UnixMilli() {
			t.Fatalf("fresh POST %s ExpiresAtMillis=%d exceeds clamped ceiling %d",
				ep.path, claims.ExpiresAtMillis, wantClampedExpiry.UnixMilli())
		}
		if cred.ExpiresAt.UTC().After(wantClampedExpiry) {
			t.Fatalf("fresh POST %s expires_at=%s exceeds clamped ceiling %s",
				ep.path, cred.ExpiresAt.UTC(), wantClampedExpiry)
		}
	}

	// 4. Concurrent UpdateSecurityPolicy tighten vs PATCH /v0/documents/:id
	// (UpdateMetadata), PATCH /v0/documents/:id/draft-title (UpdateDraftTitle),
	// and DELETE/restore (Trash/Restore): 0 PG deadlocks, 0 HTTP 500.
	t.Run("concurrent_policy_tighten_vs_document_metadata_and_trash_zero_deadlocks", func(t *testing.T) {
		putSecurity3538MaxSessionTTL(t, env, owner, 720)
		concRoom := env.createRoom(owner, acmeTenant, "Concurrent Lock Order Room", "sec-3744-conc-room")
		nativeDoc := uploadPreviewDocument(t, env, owner, "sec-3744-conc-native", "", "spec.txt", "text/plain", []byte("native-doc-body"))
		docIDs := make([]string, 2)
		for i := range docIDs {
			st, _, raw := env.request(owner, http.MethodPost, "/v0/rooms/"+concRoom+"/documents", map[string]any{}, fmt.Sprintf("sec-3744-conc-doc-%d", i))
			if st != http.StatusCreated {
				t.Fatalf("create concurrent doc %d: status=%d body=%s", i, st, raw)
			}
			var created roomDocumentResponse
			decode(t, raw, &created)
			docIDs[i] = created.ID
		}

		// Keep two fresh sessions that get clamped repeatedly so concurrent
		// policy-tighten workers always invoke document collaboration revocation.
		_, clampSess1, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
		_, clampSess2, _ := loginAndDecodeSession(t, env, "alice@example.com", alicePassword)
		deadlocksBefore := readPGDatabaseDeadlocks(t, env)
		var http500 atomic.Int32
		var conflict409 atomic.Int32

		isAllowedMutationStatus := func(st int) bool {
			return st == http.StatusOK || st == http.StatusNoContent || st == http.StatusNotFound || st == http.StatusConflict
		}
		isAllowedPolicyStatus := func(st int) bool {
			return st == http.StatusOK || st == http.StatusConflict
		}

		runPolicyTightenLoop := func(sessionID string, iterations int, errCh chan<- error) {
			for iter := range iterations {
				_, _ = env.pool.Exec(t.Context(),
					`UPDATE auth_sessions SET created_at = now() - interval '5 minutes', expires_at = now() + interval '700 hours' WHERE id = $1`,
					sessionID,
				)
				ttl := 2
				if iter%2 == 0 {
					ttl = 1
				}
				st, _, body := env.request(owner, http.MethodPut, "/v0/tenants/"+acmeTenant+"/enterprise/security-policy", map[string]any{
					"airgap_zero_egress":           false,
					"block_public_cloud_models":    false,
					"allowed_model_providers":      []string{},
					"allowed_egress_cidrs":         []string{},
					"allow_external_mcp":           true,
					"allowed_mcp_servers":          []string{},
					"allow_web_search":             true,
					"allow_mobile_relay":           true,
					"allow_skill_external_install": true,
					"require_sso_login":            false,
					"max_session_ttl_hours":        ttl,
					"audit_retention_days":         365,
					"dlp_redact_secrets":           true,
					"locked_fields":                []string{},
					"custom_rules":                 map[string]any{},
				}, "")
				if st == http.StatusConflict {
					conflict409.Add(1)
				}
				if st >= 500 {
					http500.Add(1)
					errCh <- fmt.Errorf("policy worker iter %d got HTTP %d: %s", iter, st, body)
					return
				}
				if !isAllowedPolicyStatus(st) {
					errCh <- fmt.Errorf("policy worker iter %d got unexpected HTTP %d: %s", iter, st, body)
					return
				}
			}
		}

		// Phase A: Concurrent UpdateSecurityPolicy tighten vs UpdateMetadata
		// (PATCH /v0/documents/:id -> FOR UPDATE -> lock_document_event_scopes).
		{
			var wg sync.WaitGroup
			errCh := make(chan error, 16)
			wg.Add(2)
			go func() { defer wg.Done(); runPolicyTightenLoop(clampSess1.ID, 8, errCh) }()
			go func() {
				defer wg.Done()
				for iter := range 10 {
					st, _, body := env.request(owner, http.MethodPatch, "/v0/documents/"+nativeDoc.ID, map[string]any{
						"title": fmt.Sprintf("Updated Native Title %d", iter),
					}, "")
					if st == http.StatusConflict {
						conflict409.Add(1)
					}
					if st >= 500 {
						http500.Add(1)
						errCh <- fmt.Errorf("PATCH metadata doc %s iter %d got HTTP %d: %s", nativeDoc.ID, iter, st, body)
						return
					}
					if !isAllowedMutationStatus(st) {
						errCh <- fmt.Errorf("PATCH metadata doc %s iter %d got unexpected HTTP %d: %s", nativeDoc.ID, iter, st, body)
						return
					}
				}
			}()
			wg.Wait()
			close(errCh)
			for err := range errCh {
				t.Fatal(err)
			}
		}

		// Phase B: Concurrent UpdateSecurityPolicy tighten vs UpdateDraftTitle
		// (PATCH /v0/documents/:id/draft-title -> FOR NO KEY UPDATE -> lock_document_event_scopes).
		{
			var wg sync.WaitGroup
			errCh := make(chan error, 16)
			wg.Add(2)
			go func() { defer wg.Done(); runPolicyTightenLoop(clampSess1.ID, 8, errCh) }()
			go func() {
				defer wg.Done()
				for iter := range 10 {
					st, _, body := env.request(owner, http.MethodPatch, "/v0/documents/"+docIDs[0]+"/draft-title", map[string]any{
						"title": fmt.Sprintf("Updated Draft Title %d", iter),
					}, "")
					if st == http.StatusConflict {
						conflict409.Add(1)
					}
					if st >= 500 {
						http500.Add(1)
						errCh <- fmt.Errorf("PATCH draft-title doc %s iter %d got HTTP %d: %s", docIDs[0], iter, st, body)
						return
					}
					if !isAllowedMutationStatus(st) {
						errCh <- fmt.Errorf("PATCH draft-title doc %s iter %d got unexpected HTTP %d: %s", docIDs[0], iter, st, body)
						return
					}
				}
			}()
			wg.Wait()
			close(errCh)
			for err := range errCh {
				t.Fatal(err)
			}
		}

		// Phase C: Repeated simultaneous rounds hammering UpdateSecurityPolicy
		// against DELETE /v0/documents/:id (Trash), POST /restore, and
		// PATCH /v0/documents/:id (UpdateMetadata) concurrently.
		for round := range 3 {
			var wg sync.WaitGroup
			errCh := make(chan error, 32)
			wg.Add(4)
			go func() { defer wg.Done(); runPolicyTightenLoop(clampSess1.ID, 10, errCh) }()
			go func() { defer wg.Done(); runPolicyTightenLoop(clampSess2.ID, 10, errCh) }()
			go func() {
				defer wg.Done()
				for iter := range 8 {
					st, _, body := env.request(owner, http.MethodDelete, "/v0/documents/"+docIDs[1], nil, "")
					if st == http.StatusConflict {
						conflict409.Add(1)
					}
					if st >= 500 {
						http500.Add(1)
						errCh <- fmt.Errorf("round %d DELETE doc %s iter %d got HTTP %d: %s", round, docIDs[1], iter, st, body)
						return
					}
					if !isAllowedMutationStatus(st) {
						errCh <- fmt.Errorf("round %d DELETE doc %s iter %d got unexpected HTTP %d: %s", round, docIDs[1], iter, st, body)
						return
					}
					st, _, body = env.request(owner, http.MethodPost, "/v0/documents/"+docIDs[1]+"/restore", nil, "")
					if st == http.StatusConflict {
						conflict409.Add(1)
					}
					if st >= 500 {
						http500.Add(1)
						errCh <- fmt.Errorf("round %d RESTORE doc %s iter %d got HTTP %d: %s", round, docIDs[1], iter, st, body)
						return
					}
					if !isAllowedMutationStatus(st) {
						errCh <- fmt.Errorf("round %d RESTORE doc %s iter %d got unexpected HTTP %d: %s", round, docIDs[1], iter, st, body)
						return
					}
				}
			}()
			go func() {
				defer wg.Done()
				for iter := range 8 {
					st, _, body := env.request(owner, http.MethodPatch, "/v0/documents/"+nativeDoc.ID, map[string]any{
						"title": fmt.Sprintf("Round %d Native Title %d", round, iter),
					}, "")
					if st == http.StatusConflict {
						conflict409.Add(1)
					}
					if st >= 500 {
						http500.Add(1)
						errCh <- fmt.Errorf("round %d PATCH metadata doc %s iter %d got HTTP %d: %s", round, nativeDoc.ID, iter, st, body)
						return
					}
					if !isAllowedMutationStatus(st) {
						errCh <- fmt.Errorf("round %d PATCH metadata doc %s iter %d got unexpected HTTP %d: %s", round, nativeDoc.ID, iter, st, body)
						return
					}
				}
			}()
			wg.Wait()
			close(errCh)
			for err := range errCh {
				t.Fatal(err)
			}
		}
		if http500.Load() != 0 {
			t.Fatalf("observed %d HTTP 500 responses under concurrent policy tighten vs document writes", http500.Load())
		}
		deadlocksAfter := readPGDatabaseDeadlocks(t, env)
		if delta := deadlocksAfter - deadlocksBefore; delta != 0 {
			t.Fatalf("pg_stat_database.deadlocks delta = %d (before=%d after=%d), want 0", delta, deadlocksBefore, deadlocksAfter)
		}
		t.Logf("concurrent policy tighten vs document mutations: http500=0 deadlocks=0 conflicts409=%d", conflict409.Load())
	})

	// 5. Archived work-item-only Document access path MUST still be invalidated
	// when the account's session is clamped by max_session_ttl_hours tightening.
	t.Run("archived_work_item_only_document_invalidated_on_policy_clamp", func(t *testing.T) {
		putSecurity3538MaxSessionTTL(t, env, owner, 720)
		// Ensure Bob exists as an active enterprise member in acmeTenant.
		_ = seedPeerHuman(t, env)
		bobClient, bobSess, _ := loginAndDecodeSession(t, env, "bob@example.com", bobPassword)
		bobCreated := time.Now().UTC().Truncate(time.Microsecond).Add(-2 * time.Hour)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			bobSess.ID, bobCreated, bobCreated.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("seed aged bob session: %v", err)
		}

		// Owner creates a private BlockNote document (Bob has no room/owner/direct access).
		st, _, privDocBody := env.request(owner, http.MethodPost, "/v0/tenants/"+acmeTenant+"/documents", map[string]any{}, "sec-3744-archived-wi-doc")
		if st != http.StatusCreated {
			t.Fatalf("create owner private doc: status=%d body=%s", st, privDocBody)
		}
		var privDoc roomDocumentResponse
		decode(t, privDocBody, &privDoc)

		// Verify Bob cannot access the document before the task binding exists.
		if st, _, body := env.request(bobClient, http.MethodPost, "/v0/documents/"+privDoc.ID+"/collaboration-credentials", nil, ""); st != http.StatusNotFound {
			t.Fatalf("expected 404 before task binding, got status=%d body=%s", st, body)
		}

		// Owner creates a work item assigned to Bob, binds the document to it,
		// and archives the work item so Bob's ONLY access path is the archived task.
		st, _, wiBody := env.request(owner, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
			"kind":               "issue",
			"title":              "Archived Task Doc Access 3744",
			"assignee_actor_ids": []string{"actor_acme_bob"},
		}, "sec-3744-archived-wi")
		if st != http.StatusCreated {
			t.Fatalf("create work item: status=%d body=%s", st, wiBody)
		}
		var wi workItemResponse
		decode(t, wiBody, &wi)

		if st, _, body := env.request(owner, http.MethodPut, "/v0/work-items/"+wi.ID+"/documents/"+privDoc.ID, nil, "sec-3744-bind-wi-doc"); st != http.StatusOK && st != http.StatusCreated && st != http.StatusNoContent {
			t.Fatalf("bind doc to work item: status=%d body=%s", st, body)
		}
		if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET archived_at = now() WHERE id = $1`, wi.ID); err != nil {
			t.Fatalf("archive work item: %v", err)
		}

		// Confirm Bob obtains a real Hocuspocus collaboration credential solely via the archived task.
		st, _, bobCredBody := env.request(bobClient, http.MethodPost, "/v0/documents/"+privDoc.ID+"/collaboration-credentials", nil, "")
		if st != http.StatusCreated {
			t.Fatalf("bob archived-task credential before clamp: status=%d body=%s", st, bobCredBody)
		}
		var preArchivedCred credResponse
		decode(t, bobCredBody, &preArchivedCred)
		preArchivedClaims := decodeCollabCredentialClaims(t, preArchivedCred.CollaborationCredential)

		permBeforeArchived := documentPermissionCount(t, env, privDoc.ID)
		if preArchivedClaims.PermissionCount != permBeforeArchived {
			t.Fatalf("pre-clamp archived-task token permission_count=%d, want %d", preArchivedClaims.PermissionCount, permBeforeArchived)
		}
		discBeforeArchived := documentDisconnects(t, env, privDoc.ID, "actor_acme_bob")
		var invBeforeArchived int
		if err := env.pool.QueryRow(t.Context(), `
			SELECT COUNT(*) FROM document_events
			WHERE document_id = $1 AND event_type = 'document.access_invalidated'`, privDoc.ID,
		).Scan(&invBeforeArchived); err != nil {
			t.Fatalf("count archived-task invalidation events before clamp: %v", err)
		}

		// Tighten max_session_ttl_hours 720h -> 1h (clamping Bob's aged 2h session).
		putSecurity3538MaxSessionTTL(t, env, owner, 1)

		permAfterArchived := documentPermissionCount(t, env, privDoc.ID)
		if permAfterArchived <= permBeforeArchived {
			t.Fatalf("archived-task document permission_count did not increment on clamp: before=%d after=%d", permBeforeArchived, permAfterArchived)
		}
		if permAfterArchived == preArchivedClaims.PermissionCount {
			t.Fatalf("pre-clamp archived-task Hocuspocus token still matches permission_count=%d", permAfterArchived)
		}
		discAfterArchived := documentDisconnects(t, env, privDoc.ID, "actor_acme_bob")
		if discAfterArchived <= discBeforeArchived {
			t.Fatalf("archived-task document.runtime_disconnect not enqueued for Bob: before=%d after=%d", discBeforeArchived, discAfterArchived)
		}
		var invAfterArchived int
		if err := env.pool.QueryRow(t.Context(), `
			SELECT COUNT(*) FROM document_events
			WHERE document_id = $1 AND event_type = 'document.access_invalidated'`, privDoc.ID,
		).Scan(&invAfterArchived); err != nil {
			t.Fatalf("count archived-task invalidation events after clamp: %v", err)
		}
		if invAfterArchived <= invBeforeArchived {
			t.Fatalf("archived-task document.access_invalidated not appended: before=%d after=%d", invBeforeArchived, invAfterArchived)
		}
		// Bob's expired session is rejected on re-issuance.
		st, _, body := env.request(bobClient, http.MethodPost, "/v0/documents/"+privDoc.ID+"/collaboration-credentials", nil, "")
		if st != http.StatusUnauthorized || !strings.Contains(string(body), "UNAUTHENTICATED") {
			t.Fatalf("expired bob session on archived-task doc: status=%d body=%s, want 401 UNAUTHENTICATED", st, body)
		}
	})
}

func TestSecurity3744MobileGatewayClampVoiceBridgeAndOffboard(t *testing.T) {
	allowParallelIntegrationTest(t)

	const voiceToken = "sec-3744-node-internal-secret"

	newVoiceBridgeMock := func(t *testing.T) (srv *httptest.Server, dials *atomic.Int32, entered chan struct{}, closed chan struct{}, resetChans func()) {
		t.Helper()
		var (
			dialCount atomic.Int32
			mu        sync.Mutex
		)
		entered = make(chan struct{}, 16)
		closed = make(chan struct{}, 16)
		up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/voice-bridge" {
				http.NotFound(w, r)
				return
			}
			dialCount.Add(1)
			if r.Header.Get("Authorization") != "Bearer "+voiceToken {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			conn, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			mu.Lock()
			entCh := entered
			clsCh := closed
			mu.Unlock()
			select {
			case entCh <- struct{}{}:
			default:
			}
			defer func() {
				_ = conn.Close()
				select {
				case clsCh <- struct{}{}:
				default:
				}
			}()
			for {
				kind, msg, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if err := conn.WriteMessage(kind, append([]byte("vb:"), msg...)); err != nil {
					return
				}
			}
		}))
		t.Cleanup(srv.Close)
		resetChans = func() {
			mu.Lock()
			defer mu.Unlock()
			for len(entered) > 0 {
				<-entered
			}
			for len(closed) > 0 {
				<-closed
			}
		}
		return srv, &dialCount, entered, closed, resetChans
	}

	openVoiceBridgeFrame := func(t *testing.T, phone *mobilePhone) (streamID uint32, gotResp bool, resetCode string, resetStatus int) {
		t.Helper()
		streamID = phone.stream
		phone.stream += 2
		head, _ := json.Marshal(map[string]any{"path": "/v1/voice-bridge"})
		phone.frame(6, streamID, head) // frameSocket = 6
		_ = phone.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			f, err := phone.next()
			if err != nil {
				t.Fatalf("read voice-bridge response frame: %v", err)
			}
			if f.stream != streamID {
				continue
			}
			switch f.kind {
			case 4: // frameResponse
				return streamID, true, "", 0
			case 5: // frameReset
				var payload struct {
					Code   string `json:"code"`
					Status int    `json:"status"`
				}
				_ = json.Unmarshal(f.payload, &payload)
				return streamID, false, payload.Code, payload.Status
			}
		}
	}

	awaitNoiseDisconnect := func(t *testing.T, phone *mobilePhone, label string) {
		t.Helper()
		done := make(chan error, 1)
		go func() {
			_ = phone.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
			for {
				if _, err := phone.next(); err != nil {
					done <- err
					return
				}
			}
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: live Noise WebSocket did not disconnect", label)
		}
	}

	t.Run("policy_tighten_expires_live_noise_voice_bridge_and_rejects_stale_voice_dial", func(t *testing.T) {
		bridgeSrv, dials, entered, closed, resetChans := newVoiceBridgeMock(t)
		env, owner := newSecurity3625EnterpriseMobileEnv(t, func(c *config.Config) {
			c.NodeServicesURL = bridgeSrv.URL
			c.NodeServicesInternalToken = voiceToken
		})
		putSecurity3538MaxSessionTTL(t, env, owner, 720)

		// 1. Pair & approve phone under 720h, verify connected=true and live /v1/voice-bridge works.
		phone, _, _, _, phoneID := pairAndApprovePhone(t, env, owner, "Corp iPhone Clamp", "ios")
		assertPhoneConnectedState(t, env, owner, phoneID, true)
		_, ok, code, _ := openVoiceBridgeFrame(t, phone)
		if !ok {
			t.Fatalf("expected active /v1/voice-bridge to open under 720h, got reset=%q", code)
		}
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("voice bridge upstream did not observe connection")
		}

		// Backdate phone's auth_sessions.created_at to now-2h, then tighten policy to 1h.
		sessID, _, _ := readPhoneSession(t, env, phoneID)
		agedCreated := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Microsecond)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			sessID, agedCreated, agedCreated.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("backdate phone session: %v", err)
		}
		putSecurity3538MaxSessionTTL(t, env, owner, 1)

		// Live Noise WS disconnects, active /v1/voice-bridge closes, connected=false.
		awaitNoiseDisconnect(t, phone, "policy_tighten_expiry")
		select {
		case <-closed:
		case <-time.After(3 * time.Second):
			t.Fatal("active /v1/voice-bridge upstream WS did not close on policy tighten")
		}
		assertPhoneConnectedState(t, env, owner, phoneID, false)

		// 2. Defense-in-depth: open a fresh phone under 1h, then backdate created_at
		// directly in DB (without calling UpdateSecurityPolicy yet) and attempt
		// /v1/voice-bridge -> MUST reject with 401 SESSION_EXPIRED and ZERO upstream dials!
		resetChans()
		phone2, _, _, _, phoneID2 := pairAndApprovePhone(t, env, owner, "Stale Voice Phone", "ios")
		sessID2, _, _ := readPhoneSession(t, env, phoneID2)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = now() - interval '2 hours', expires_at = now() + interval '700 hours' WHERE id = $1`,
			sessID2,
		); err != nil {
			t.Fatalf("backdate phone2 session: %v", err)
		}
		dialsBefore := dials.Load()
		_, ok2, code2, status2 := openVoiceBridgeFrame(t, phone2)
		if ok2 || code2 != "SESSION_EXPIRED" || status2 != http.StatusUnauthorized {
			t.Fatalf("stale voice-bridge attempt got ok=%v code=%q status=%d, want rejected SESSION_EXPIRED/401", ok2, code2, status2)
		}
		if dials.Load() != dialsBefore {
			t.Fatalf("upstream /v1/voice-bridge dialed on expired session (%d -> %d)", dialsBefore, dials.Load())
		}
	})

	t.Run("policy_tighten_still_valid_pulls_live_noise_expiry_timer_in", func(t *testing.T) {
		bridgeSrv, _, entered, closed, _ := newVoiceBridgeMock(t)
		env, owner := newSecurity3625EnterpriseMobileEnv(t, func(c *config.Config) {
			c.NodeServicesURL = bridgeSrv.URL
			c.NodeServicesInternalToken = voiceToken
		})
		putSecurity3538MaxSessionTTL(t, env, owner, 720)

		phone, _, _, _, phoneID := pairAndApprovePhone(t, env, owner, "Pull-In Phone", "android")
		sessID, _, _ := readPhoneSession(t, env, phoneID)
		// Backdate so under 720h it has ~30d left, while under 1h it has ~700ms left.
		nearBoundary := time.Now().UTC().Add(-time.Hour + 700*time.Millisecond).Truncate(time.Microsecond)
		if _, err := env.pool.Exec(t.Context(),
			`UPDATE auth_sessions SET created_at = $2, expires_at = $3 WHERE id = $1`,
			sessID, nearBoundary, nearBoundary.Add(720*time.Hour),
		); err != nil {
			t.Fatalf("seed near-boundary phone session: %v", err)
		}

		// Tighten 720h -> 1h: phone stays connected briefly while valid, opens
		// /v1/voice-bridge, then disconnects promptly at the pulled-in deadline!
		putSecurity3538MaxSessionTTL(t, env, owner, 1)
		assertPhoneConnectedState(t, env, owner, phoneID, true)
		_, ok, code, _ := openVoiceBridgeFrame(t, phone)
		if !ok {
			t.Fatalf("still-valid phone voice-bridge rejected prematurely: %q", code)
		}
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("voice bridge never entered for still-valid phone")
		}

		awaitNoiseDisconnect(t, phone, "pulled_in_clamped_deadline")
		select {
		case <-closed:
		case <-time.After(3 * time.Second):
			t.Fatal("active /v1/voice-bridge did not close when pulled-in deadline arrived")
		}
		assertPhoneConnectedState(t, env, owner, phoneID, false)
	})

	t.Run("member_suspend_and_offboard_sever_live_noise_and_voice_bridge", func(t *testing.T) {
		bridgeSrv, dials, entered, closed, resetChans := newVoiceBridgeMock(t)
		env, owner := newSecurity3625EnterpriseMobileEnv(t, func(c *config.Config) {
			c.NodeServicesURL = bridgeSrv.URL
			c.NodeServicesInternalToken = voiceToken
		})
		putSecurity3538MaxSessionTTL(t, env, owner, 720)

		// Ensure Bob has an active enterprise membership in acmeTenant.
		bob := seedPeerHuman(t, env)
		if st, _, body := env.request(bob, http.MethodGet, "/v0/me", nil, ""); st != http.StatusOK {
			t.Fatalf("bob GET /v0/me status=%d body=%s", st, body)
		}
		var bobMemberID string
		if err := env.pool.QueryRow(t.Context(), `
			SELECT m.id
			FROM enterprise_memberships m
			JOIN accounts a ON a.id = m.account_id
			WHERE m.tenant_id = $1 AND a.email = 'bob@example.com'`, acmeTenant,
		).Scan(&bobMemberID); err != nil {
			t.Fatalf("lookup bob membership id: %v", err)
		}

		// 1. Suspend Bob while his paired phone holds a live Noise WS + /v1/voice-bridge.
		bobPhone, bobKey, hostKey, lanURL, _ := pairAndApprovePhone(t, env, bob, "Bob Work iPhone", "ios")
		_, ok, code, _ := openVoiceBridgeFrame(t, bobPhone)
		if !ok {
			t.Fatalf("bob voice-bridge open failed before suspend: %q", code)
		}
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("bob voice-bridge upstream did not connect")
		}
		if st, _, body := env.request(owner, http.MethodPatch,
			"/v0/tenants/"+acmeTenant+"/enterprise/members/"+bobMemberID,
			map[string]any{"status": "suspended"}, "",
		); st != http.StatusOK {
			t.Fatalf("suspend bob status=%d body=%s", st, body)
		}
		awaitNoiseDisconnect(t, bobPhone, "member_suspend")
		select {
		case <-closed:
		case <-time.After(3 * time.Second):
			t.Fatal("bob voice-bridge upstream did not close on suspend")
		}
		dialsBefore := dials.Load()
		suspendedResume := dialMobilePhone(t, lanURL, hostKey, bobKey, map[string]any{"type": "resume"})
		if suspendedResume.hello["type"] != "error" || suspendedResume.hello["code"] != "SESSION_EXPIRED" {
			t.Fatalf("suspended bob resume = %v, want error SESSION_EXPIRED", suspendedResume.hello)
		}
		if dials.Load() != dialsBefore {
			t.Fatalf("voice bridge dialed for suspended bob")
		}

		// 2. Reactivate Bob, pair a fresh phone, connect live Noise + /v1/voice-bridge,
		// then Offboard Bob -> immediate disconnect + PHONE_REMOVED on resume.
		resetChans()
		if st, _, body := env.request(owner, http.MethodPatch,
			"/v0/tenants/"+acmeTenant+"/enterprise/members/"+bobMemberID,
			map[string]any{"status": "active"}, "",
		); st != http.StatusOK {
			t.Fatalf("reactivate bob status=%d body=%s", st, body)
		}
		bob = env.login("bob", bobPassword)
		bobPhone2, bobKey2, hostKey2, lanURL2, _ := pairAndApprovePhone(t, env, bob, "Bob Work Pixel", "android")
		_, ok, code, _ = openVoiceBridgeFrame(t, bobPhone2)
		if !ok {
			t.Fatalf("bob2 voice-bridge open failed before offboard: %q", code)
		}
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("bob2 voice-bridge upstream did not connect")
		}
		if st, _, body := env.request(owner, http.MethodPost,
			"/v0/tenants/"+acmeTenant+"/enterprise/members/"+bobMemberID+"/offboard",
			map[string]any{"reason": "security-test-offboard"}, "",
		); st != http.StatusOK {
			t.Fatalf("offboard bob status=%d body=%s", st, body)
		}
		awaitNoiseDisconnect(t, bobPhone2, "member_offboard")
		select {
		case <-closed:
		case <-time.After(3 * time.Second):
			t.Fatal("bob2 voice-bridge upstream did not close on offboard")
		}
		offboardedResume := dialMobilePhone(t, lanURL2, hostKey2, bobKey2, map[string]any{"type": "resume"})
		if offboardedResume.hello["type"] != "error" || offboardedResume.hello["code"] != "PHONE_REMOVED" {
			t.Fatalf("offboarded bob resume = %v, want error PHONE_REMOVED", offboardedResume.hello)
		}
	})

	t.Run("pending_noise_session_revoked_on_suspend_and_offboard", func(t *testing.T) {
		env, owner := newSecurity3625EnterpriseMobileEnv(t, nil)
		putSecurity3538MaxSessionTTL(t, env, owner, 720)

		bob := seedPeerHuman(t, env)
		if st, _, body := env.request(bob, http.MethodGet, "/v0/me", nil, ""); st != http.StatusOK {
			t.Fatalf("bob GET /v0/me status=%d body=%s", st, body)
		}
		var bobMemberID string
		if err := env.pool.QueryRow(t.Context(), `
			SELECT m.id
			FROM enterprise_memberships m
			JOIN accounts a ON a.id = m.account_id
			WHERE m.tenant_id = $1 AND a.email = 'bob@example.com'`, acmeTenant,
		).Scan(&bobMemberID); err != nil {
			t.Fatalf("lookup bob membership id: %v", err)
		}

		dialPendingPhone := func(client *http.Client, name, platform string) (*mobilePhone, noise.DHKey, []byte, string) {
			t.Helper()
			code := requestPhonePairingCode(t, env, client)
			hostKey, err := base64.RawURLEncoding.DecodeString(code.HostKey)
			if err != nil {
				t.Fatalf("decode host key: %v", err)
			}
			staticKey, err := noise.DH25519.GenerateKeypair(rand.Reader)
			if err != nil {
				t.Fatalf("generate phone noise keypair: %v", err)
			}
			phone := dialMobilePhone(t, code.LAN[0], hostKey, staticKey, map[string]any{
				"type":     "pair",
				"invite":   code.Invite,
				"name":     name,
				"platform": platform,
			})
			if phone.hello["type"] != "pending" {
				t.Fatalf("pair welcome = %v, want pending", phone.hello)
			}
			return phone, staticKey, hostKey, code.LAN[0]
		}

		// 1. Suspend Bob while his newly paired phone is still PENDING (unapproved).
		pendingPhone1, pendingKey1, hostKey1, lanURL1 := dialPendingPhone(bob, "Bob Pending iPhone", "ios")
		if st, _, body := env.request(owner, http.MethodPatch,
			"/v0/tenants/"+acmeTenant+"/enterprise/members/"+bobMemberID,
			map[string]any{"status": "suspended"}, "",
		); st != http.StatusOK {
			t.Fatalf("suspend bob status=%d body=%s", st, body)
		}
		awaitNoiseDisconnect(t, pendingPhone1, "pending_member_suspend")
		suspendedPendingResume := dialMobilePhone(t, lanURL1, hostKey1, pendingKey1, map[string]any{"type": "resume"})
		if suspendedPendingResume.hello["type"] != "error" || suspendedPendingResume.hello["code"] != "SESSION_EXPIRED" {
			t.Fatalf("suspended bob pending resume = %v, want error SESSION_EXPIRED", suspendedPendingResume.hello)
		}

		// 2. Reactivate Bob, open a second PENDING Noise connection, then Offboard Bob.
		if st, _, body := env.request(owner, http.MethodPatch,
			"/v0/tenants/"+acmeTenant+"/enterprise/members/"+bobMemberID,
			map[string]any{"status": "active"}, "",
		); st != http.StatusOK {
			t.Fatalf("reactivate bob status=%d body=%s", st, body)
		}
		bob = env.login("bob", bobPassword)
		pendingPhone2, pendingKey2, hostKey2, lanURL2 := dialPendingPhone(bob, "Bob Pending Pixel", "android")
		if st, _, body := env.request(owner, http.MethodPost,
			"/v0/tenants/"+acmeTenant+"/enterprise/members/"+bobMemberID+"/offboard",
			map[string]any{"reason": "security-test-pending-offboard"}, "",
		); st != http.StatusOK {
			t.Fatalf("offboard bob status=%d body=%s", st, body)
		}
		awaitNoiseDisconnect(t, pendingPhone2, "pending_member_offboard")
		offboardedPendingResume := dialMobilePhone(t, lanURL2, hostKey2, pendingKey2, map[string]any{"type": "resume"})
		if offboardedPendingResume.hello["type"] != "error" || offboardedPendingResume.hello["code"] != "PHONE_REMOVED" {
			t.Fatalf("offboarded bob pending resume = %v, want error PHONE_REMOVED", offboardedPendingResume.hello)
		}
	})
}

func TestSecurity3744ExplainThreePlanModesZeroTempSpills(t *testing.T) {
	allowParallelIntegrationTest(t)
	docRuntimeURL := newSec3744MockDocRuntime(t)
	env, owner := newSecurity3625EnterpriseMobileEnv(t, func(c *config.Config) {
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.RoomDocument.RuntimeURL = docRuntimeURL
	})
	putSecurity3538MaxSessionTTL(t, env, owner, 24)

	roomID := env.createRoom(owner, acmeTenant, "Explain 3744 Room", "sec-3744-explain-room")
	st, _, rawDoc := env.request(owner, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "sec-3744-explain-doc")
	if st != http.StatusCreated {
		t.Fatalf("create doc for explain: status=%d body=%s", st, rawDoc)
	}
	var doc roomDocumentResponse
	decode(t, rawDoc, &doc)

	_, _, _, _, phoneID := pairAndApprovePhone(t, env, owner, "Explain Phone", "ios")
	phoneSessID, _, _ := readPhoneSession(t, env, phoneID)

	var aliceAccountID string
	if err := env.pool.QueryRow(t.Context(), `SELECT id FROM accounts WHERE email = 'alice@example.com'`).Scan(&aliceAccountID); err != nil {
		t.Fatalf("lookup alice account: %v", err)
	}

	type explainNode struct {
		NodeType          string        `json:"Node Type"`
		TempReadBlocks    int64         `json:"Temp Read Blocks"`
		TempWrittenBlocks int64         `json:"Temp Written Blocks"`
		Plans             []explainNode `json:"Plans"`
	}
	type explainEnvelope struct {
		Plan          explainNode `json:"Plan"`
		ExecutionTime float64     `json:"Execution Time"`
	}
	var walkExplain func(n explainNode, fn func(explainNode))
	walkExplain = func(n explainNode, fn func(explainNode)) {
		fn(n)
		for _, child := range n.Plans {
			walkExplain(child, fn)
		}
	}

	conn, err := env.pool.Acquire(t.Context())
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	cases := []struct {
		name string
		sql  string
		args string
	}{
		{
			name: "resolveHumanActorsByAccountIDsTx",
			sql: `SELECT id, tenant_id
				FROM actors
				WHERE account_id = ANY($1::text[])
				  AND kind = 'human'
				ORDER BY tenant_id ASC, id ASC`,
			args: fmt.Sprintf("ARRAY['%s']::text[]", aliceAccountID),
		},
		{
			name: "resolveHumanActorByAccountIDTx",
			sql: `SELECT id, tenant_id
				FROM actors
				WHERE account_id = $1::text
				  AND kind = 'human'`,
			args: fmt.Sprintf("'%s'::text", aliceAccountID),
		},
		{
			name: "lockActiveDocumentsForKeyShareTx",
			sql: `SELECT id, tenant_id
				FROM documents
				WHERE id = ANY($1::text[])
				  AND status = 'active'
				  AND format = 'blocknote'
				ORDER BY id ASC
				FOR KEY SHARE`,
			args: fmt.Sprintf("ARRAY['%s']::text[]", doc.ID),
		},
		{
			name: "listHumanAccessibleDocumentActorPairsTx",
			sql: `WITH RECURSIVE target_actors AS MATERIALIZED (
				SELECT actor_id
				FROM unnest($2::text[]) AS t(actor_id)
			),
			member_rooms AS (
				SELECT rm.room_id AS id, rm.tenant_id, rm.actor_id, 0 AS depth, ARRAY[rm.room_id] AS visited
				FROM target_actors ta
				JOIN active_room_members rm
				  ON rm.actor_id = ta.actor_id
				 AND rm.tenant_id = $1::text
				JOIN rooms root_room
				  ON root_room.id = rm.room_id
				 AND root_room.tenant_id = $1::text
				 AND root_room.deleted_at IS NULL
				UNION ALL
				SELECT child.id, child.tenant_id, mr.actor_id, mr.depth + 1, mr.visited || child.id
				FROM member_rooms mr
				JOIN rooms child
				  ON child.parent_room_id = mr.id
				 AND child.tenant_id = mr.tenant_id
				 AND child.deleted_at IS NULL
				WHERE mr.depth < 16
				  AND NOT (child.id = ANY(mr.visited))
			),
			accessible_pairs AS (
				SELECT d.id AS document_id, ta.actor_id
				FROM target_actors ta
				JOIN documents d
				  ON d.owner_actor_id = ta.actor_id
				 AND d.tenant_id = $1::text
				 AND d.status = 'active'
				 AND d.format = 'blocknote'
				UNION
				SELECT d.id AS document_id, ta.actor_id
				FROM target_actors ta
				JOIN agent_registrations reg
				  ON reg.tenant_id = $1::text
				 AND (
				     reg.user_artifact_owner_actor_id = ta.actor_id
				     OR reg.represented_human_actor_id = ta.actor_id
				     OR reg.created_by_actor_id = ta.actor_id
				 )
				JOIN documents d
				  ON d.owner_actor_id = reg.actor_id
				 AND d.owner_actor_kind = 'agent'
				 AND d.tenant_id = $1::text
				 AND d.status = 'active'
				 AND d.format = 'blocknote'
				UNION
				SELECT c.document_id, c.target_actor_id AS actor_id
				FROM target_actors ta
				JOIN document_direct_collaborators c
				  ON c.target_actor_id = ta.actor_id
				 AND c.tenant_id = $1::text
				 AND c.status = 'active'
				JOIN documents d
				  ON d.id = c.document_id
				 AND d.tenant_id = $1::text
				 AND d.status = 'active'
				 AND d.format = 'blocknote'
				UNION
				SELECT b.document_id, mr.actor_id
				FROM member_rooms mr
				JOIN document_context_bindings b
				  ON b.room_id = mr.id
				 AND b.tenant_id = $1::text
				 AND b.binding_kind = 'room'
				 AND b.status = 'active'
				JOIN documents d
				  ON d.id = b.document_id
				 AND d.tenant_id = $1::text
				 AND d.status = 'active'
				 AND d.format = 'blocknote'
				UNION
				SELECT b.document_id, w.owner_actor_id AS actor_id
				FROM target_actors ta
				JOIN personal_wikis w
				  ON w.owner_actor_id = ta.actor_id
				 AND w.tenant_id = $1::text
				 AND w.deleted_at IS NULL
				JOIN document_context_bindings b
				  ON b.wiki_id = w.id
				 AND b.tenant_id = $1::text
				 AND b.binding_kind IN ('wiki_source', 'wiki_page')
				 AND b.status = 'active'
				JOIN documents d
				  ON d.id = b.document_id
				 AND d.tenant_id = $1::text
				 AND d.status = 'active'
				 AND d.format = 'blocknote'
				UNION
				SELECT b.document_id, task_actor.actor_id
				FROM (
					SELECT wi.id AS work_item_id, ta.actor_id
					FROM target_actors ta
					JOIN work_items wi
					  ON wi.created_by_actor_id = ta.actor_id
					 AND wi.tenant_id = $1::text
					UNION
					SELECT a.work_item_id, ta.actor_id
					FROM target_actors ta
					JOIN work_item_assignments a
					  ON a.actor_id = ta.actor_id
					 AND a.tenant_id = $1::text
					JOIN work_items wi
					  ON wi.id = a.work_item_id
					 AND wi.tenant_id = $1::text
					UNION
					SELECT r.work_item_id, ta.actor_id
					FROM target_actors ta
					JOIN work_item_description_references r
					  ON r.actor_id = ta.actor_id
					 AND r.tenant_id = $1::text
					JOIN work_items wi
					  ON wi.id = r.work_item_id
					 AND wi.tenant_id = $1::text
					UNION
					SELECT r.work_item_id, ta.actor_id
					FROM target_actors ta
					JOIN work_item_comment_references r
					  ON r.actor_id = ta.actor_id
					 AND r.tenant_id = $1::text
					JOIN work_items wi
					  ON wi.id = r.work_item_id
					 AND wi.tenant_id = $1::text
					UNION
					SELECT g.work_item_id, ta.actor_id
					FROM target_actors ta
					JOIN work_item_access_grants g
					  ON g.actor_id = ta.actor_id
					 AND g.tenant_id = $1::text
					JOIN work_items wi
					  ON wi.id = g.work_item_id
					 AND wi.tenant_id = $1::text
				) task_actor
				JOIN document_context_bindings b
				  ON b.work_item_id = task_actor.work_item_id
				 AND b.tenant_id = $1::text
				 AND b.binding_kind = 'task'
				 AND b.status = 'active'
				JOIN documents d
				  ON d.id = b.document_id
				 AND d.tenant_id = $1::text
				 AND d.status = 'active'
				 AND d.format = 'blocknote'
			)
			SELECT document_id, actor_id
			FROM accessible_pairs
			ORDER BY document_id ASC, actor_id ASC`,
			args: fmt.Sprintf("'%s'::text, ARRAY['actor_acme_alice']::text[]", acmeTenant),
		},
		{
			name: "GetAuthSessionBoundsByID",
			sql: `SELECT created_at, expires_at, revoked_at
				FROM auth_sessions
				WHERE id = $1::text AND account_id = $2::text`,
			args: fmt.Sprintf("'%s'::text, '%s'::text", phoneSessID, aliceAccountID),
		},
		{
			name: "GetPairedPhoneBySession",
			sql: `SELECT id, account_id
				FROM paired_phones
				WHERE session_id = $1::text AND removed_at IS NULL`,
			args: fmt.Sprintf("'%s'::text", phoneSessID),
		},
		{
			name: "checkMobilePhoneAccountAccess_tenant",
			sql: `SELECT tenant_id
				FROM actors
				WHERE account_id = $1::text AND kind = 'human'`,
			args: fmt.Sprintf("'%s'::text", aliceAccountID),
		},
	}

	modes := []struct {
		name    string
		mode    string
		warmups int
	}{
		{"force_custom", "force_custom_plan", 0},
		{"force_generic", "force_generic_plan", 0},
		{"auto_warm", "auto", 7},
	}

	for i, tc := range cases {
		for j, pm := range modes {
			stmt := fmt.Sprintf("s3744_ex_%d_%d", i, j)
			if _, err := conn.Exec(t.Context(), "SET plan_cache_mode = "+pm.mode, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("SET plan_cache_mode=%s: %v", pm.mode, err)
			}
			if _, err := conn.Exec(t.Context(), "PREPARE "+stmt+" AS "+tc.sql, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("PREPARE %s (%s): %v", tc.name, pm.mode, err)
			}
			execSQL := "EXECUTE " + stmt + "(" + tc.args + ")"
			for w := 0; w < pm.warmups; w++ {
				tx, err := conn.Begin(t.Context())
				if err != nil {
					t.Fatalf("warmup begin %s (%s): %v", tc.name, pm.mode, err)
				}
				rows, err := tx.Query(t.Context(), execSQL, pgx.QueryExecModeSimpleProtocol)
				if err != nil {
					_ = tx.Rollback(t.Context())
					t.Fatalf("warmup %s (%s): %v", tc.name, pm.mode, err)
				}
				for rows.Next() {
				}
				rows.Close()
				_ = tx.Rollback(t.Context())
			}
			tx, err := conn.Begin(t.Context())
			if err != nil {
				t.Fatalf("explain begin %s (%s): %v", tc.name, pm.mode, err)
			}
			var raw []byte
			explainErr := tx.QueryRow(t.Context(), "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw)
			_ = tx.Rollback(t.Context())
			_, _ = conn.Exec(t.Context(), "DEALLOCATE "+stmt, pgx.QueryExecModeSimpleProtocol)
			if explainErr != nil {
				t.Fatalf("EXPLAIN %s (%s): %v", tc.name, pm.mode, explainErr)
			}
			var envs []explainEnvelope
			if err := json.Unmarshal(raw, &envs); err != nil || len(envs) != 1 {
				t.Fatalf("unmarshal EXPLAIN %s (%s): %v raw=%s", tc.name, pm.mode, err, string(raw))
			}
			var tempRead, tempWritten int64
			walkExplain(envs[0].Plan, func(n explainNode) {
				tempRead += n.TempReadBlocks
				tempWritten += n.TempWrittenBlocks
			})
			if tempRead != 0 || tempWritten != 0 {
				t.Fatalf("EXPLAIN %s [%s] spilled temp storage: temp_read=%d temp_written=%d\n%s",
					tc.name, pm.name, tempRead, tempWritten, string(raw))
			}
			t.Logf("EXPLAIN %-42s [%-13s]: root=%s exec=%.3fms temp_read=0 temp_written=0",
				tc.name, pm.name, envs[0].Plan.NodeType, envs[0].ExecutionTime)
		}
	}
	_, _ = conn.Exec(t.Context(), "SET plan_cache_mode = auto", pgx.QueryExecModeSimpleProtocol)
}

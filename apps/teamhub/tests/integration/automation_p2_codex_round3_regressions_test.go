package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// TestAutomationP2Round3OnceWaitOwnershipAndCadenceSwitchGuards verifies:
//   - R3-P1-2: Pre-upgrade / rolling-upgrade once_wait & watch-pr rows with
//     event_owner_actor_id IS NULL cannot be replaced, stopped, or mutated by
//     another Room member, and rows with unresolvable ownership fail closed.
//   - R3-P1-3: Another Room member cannot hijack a regular once_wait routine
//     via two-step cadence switching (once_wait -> daily -> once_wait) or
//     convert another member's daily routine into once_wait.
func TestAutomationP2Round3OnceWaitOwnershipAndCadenceSwitchGuards(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R3 Ownership "+suffix, "r3-own-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add Bob to Room: %d %s", status, body)
	}
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	bobAccountID := lookupActorAccountID(t, env, "actor_acme_bob")
	aliceCaller := reminder.HumanCaller(aliceAccountID)
	bobCaller := reminder.HumanCaller(bobAccountID)
	remSvc := reminder.New(env.pool)

	// --- R3-P1-2a: Rolling-upgrade watch-pr with NULL event_owner_actor_id created by Alice ---
	aliceWatch, err := remSvc.UpsertWatchPR(ctx, aliceCaller, roomID, "", nil, reminder.WatchPRUpsertInput{
		PR: "acme/r3-watch#11",
	})
	if err != nil {
		t.Fatalf("Alice UpsertWatchPR: %v", err)
	}
	// Simulate pre-01016 / rolling-upgrade row leaving event_owner_actor_id NULL.
	if _, err := env.pool.Exec(ctx, `UPDATE room_reminders SET event_owner_actor_id = NULL WHERE id = $1`, aliceWatch.Value.ID); err != nil {
		t.Fatal(err)
	}
	// Bob MUST NOT stop or replace Alice's NULL-owner watch-pr.
	stopRes, err := remSvc.StopWatchPR(ctx, bobCaller, roomID, "", nil, reminder.WatchPRStopInput{PR: "acme/r3-watch#11"})
	if err != nil {
		t.Fatalf("Bob StopWatchPR unexpected err: %v", err)
	}
	if stopRes.Stopped {
		t.Fatalf("R3-P1-2 VIOLATION: Bob stopped Alice's rolling-upgrade watch-pr: %+v", stopRes)
	}
	var aliceWatchEnabled bool
	if err := env.pool.QueryRow(ctx, `SELECT enabled FROM room_reminders WHERE id = $1`, aliceWatch.Value.ID).Scan(&aliceWatchEnabled); err != nil || !aliceWatchEnabled {
		t.Fatalf("R3-P1-2 VIOLATION: Alice's watch-pr was disabled by Bob (enabled=%v err=%v)", aliceWatchEnabled, err)
	}
	hijackName := "Bob Hijack Watch"
	if _, err := remSvc.Update(ctx, bobCaller, aliceWatch.Value.ID, "", nil, reminder.UpdateInput{
		Name: &hijackName,
	}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R3-P1-2 VIOLATION: Bob Update on Alice NULL-owner watch-pr = %v, want ErrForbidden", err)
	}

	// --- R3-P1-2b: Unresolvable NULL-owner watch-pr (revoked agent creator) MUST fail closed ---
	revokedAgentID := "act_r3_revoked_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Revoked R3 Agent', $3)
	`, revokedAgentID, acmeTenant, "r3-revoked-"+suffix); err != nil {
		t.Fatalf("seed revoked agent actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, agent_type
		) VALUES ($1, $2, $3, 'revoked', 'Retired', 'gpt-5', 'actor_acme_alice', 'general')
	`, revokedAgentID, acmeTenant, "am_r3_rev_"+suffix); err != nil {
		t.Fatalf("seed revoked agent registration: %v", err)
	}
	unownedWatchInstruction, err := reminder.EncodeWatchPRInstruction("Watch PR 12", reminder.WatchPRState{
		Version:     reminder.WatchPRStateVersion,
		PRSubject:   "acme/r3-watch#12",
		MaxAttempts: 3,
	})
	if err != nil {
		t.Fatal(err)
	}
	unownedWatchID := "rem_r3_unowned_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_reminders (
			id, tenant_id, room_id, name, instruction, cadence_kind, timezone,
			run_at, wait_event_source, wait_event_key, event_owner_actor_id,
			enabled, next_run_at, created_by_actor_id
		) VALUES (
			$1, $2, $3, 'Legacy Unowned Watch', $4, 'once_wait', 'UTC',
			now() + interval '2 hours', 'github', 'acme/r3-watch#12', NULL,
			true, now() + interval '2 hours', $5
		)
	`, unownedWatchID, acmeTenant, roomID, unownedWatchInstruction, revokedAgentID); err != nil {
		t.Fatalf("seed unowned watch-pr: %v", err)
	}
	if _, err := remSvc.StopWatchPR(ctx, bobCaller, roomID, "", nil, reminder.WatchPRStopInput{PR: "acme/r3-watch#12"}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R3-P1-2 VIOLATION: StopWatchPR on unresolvable NULL-owner watch = %v, want ErrForbidden", err)
	}
	if _, err := remSvc.UpsertWatchPR(ctx, bobCaller, roomID, "", nil, reminder.WatchPRUpsertInput{PR: "acme/r3-watch#12"}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R3-P1-2 VIOLATION: UpsertWatchPR replacing unresolvable NULL-owner watch = %v, want ErrForbidden", err)
	}
	if _, err := remSvc.Delete(ctx, bobCaller, unownedWatchID, "", nil, 0); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R3-P1-2 VIOLATION: Delete on unresolvable NULL-owner watch = %v, want ErrForbidden", err)
	}

	// --- R3-P1-3: Prevent once_wait -> daily -> once_wait cross-member ownership takeover ---
	deadline := time.Now().UTC().Add(3 * time.Hour).Truncate(time.Second)
	aliceWait, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "Alice Regular OnceWait " + suffix,
		Instruction: "Report PR 77 merge",
		Cadence: reminder.Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: "github",
			WaitEventKey:    "acme/r3-takeover#77",
			WaitEventKinds:  []string{"pr_merged"},
		},
	})
	if err != nil {
		t.Fatalf("Alice create once_wait: %v", err)
	}
	hour9, min0 := 9, 0
	dailyCadence := reminder.Cadence{Kind: "daily", Timezone: "UTC", Hour: &hour9, Minute: &min0}
	if _, err := remSvc.Update(ctx, bobCaller, aliceWait.Value.ID, "", nil, reminder.UpdateInput{
		Cadence: &dailyCadence,
	}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R3-P1-3 VIOLATION: Bob switched Alice's once_wait to daily: err=%v, want ErrForbidden", err)
	}
	var gotKind, gotOwner string
	if err := env.pool.QueryRow(ctx, `SELECT coalesce(cadence_kind,''), coalesce(event_owner_actor_id,'') FROM room_reminders WHERE id = $1`, aliceWait.Value.ID).Scan(&gotKind, &gotOwner); err != nil {
		t.Fatal(err)
	}
	if gotKind != "once_wait" || gotOwner != "actor_acme_alice" {
		t.Fatalf("R3-P1-3 VIOLATION: Alice's once_wait mutated to kind=%q owner=%q", gotKind, gotOwner)
	}

	// Bob also cannot convert Alice's daily routine into a Bob-owned once_wait.
	aliceDaily, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "Alice Daily " + suffix,
		Instruction: "Daily summary",
		Cadence:     dailyCadence,
	})
	if err != nil {
		t.Fatalf("Alice create daily: %v", err)
	}
	hijackWaitCadence := reminder.Cadence{
		Kind:            "once_wait",
		Timezone:        "UTC",
		RunAt:           &deadline,
		WaitEventSource: "github",
		WaitEventKey:    "acme/r3-takeover#78",
	}
	if _, err := remSvc.Update(ctx, bobCaller, aliceDaily.Value.ID, "", nil, reminder.UpdateInput{
		Cadence: &hijackWaitCadence,
	}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R3-P1-3 VIOLATION: Bob converted Alice's daily routine to once_wait: err=%v, want ErrForbidden", err)
	}

	// Concurrent -race attack: Bob hammers once_wait -> daily while Alice reads/checks.
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, uerr := remSvc.Update(ctx, bobCaller, aliceWait.Value.ID, "", nil, reminder.UpdateInput{Cadence: &dailyCadence})
			if !errors.Is(uerr, reminder.ErrForbidden) {
				t.Errorf("concurrent Bob once_wait->daily err=%v, want ErrForbidden", uerr)
			}
		}()
	}
	wg.Wait()
}

// TestAutomationP2Round3WebhookRoutingVsDisconnectCollabRunRace verifies R3-P1-4
// under -race against real PostgreSQL 17: concurrent webhook event routing into
// a collaboration Room and OAuth Disconnect serialize cleanly on webhook_endpoints
// so Disconnect never misses an uncommitted collaboration Room Run and never
// leaves an orphan running Run with NULL webhook_endpoint_id.
func TestAutomationP2Round3WebhookRoutingVsDisconnectCollabRunRace(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R3 Race Collab "+suffix, "r3-race-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent to Room: %d %s", status, body)
	}
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	aliceCaller := reminder.HumanCaller(aliceAccountID)
	remSvc := reminder.New(env.pool)

	fakeComposio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var body struct {
				Method string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.EqualFold(body.Method, http.MethodPost) {
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":910001,"active":true,"events":["pull_request"]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
			return
		}
		if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/connected_accounts/") {
			_, _ = w.Write([]byte(`{"status":"deleted"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer fakeComposio.Close()

	composioClient, err := composio.New(composio.Config{
		BaseURL:        fakeComposio.URL,
		APIKey:         "test-composio-key",
		EnvironmentKey: "test",
		HTTPClient:     fakeComposio.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	composioClient.SetConnectionAuthority(func(_ context.Context, _ string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{UserID: "test:" + aliceAccountID, ToolkitSlug: "github", AuthConfigID: "ac_gh"}, nil
	})
	box, err := secretbox.New(webhookTestKey())
	if err != nil {
		t.Fatal(err)
	}
	whSvc := webhook.New(env.pool, box, nil)
	whSvc.SetOAuthProvisioning(composioClient, "https://teamhub.example.test", &networkactivity.Ledger{})
	extSvc := externalsource.New(env.pool, composioClient)
	if err := extSvc.ConfigureManagedApps(ctx, composioClient, box); err != nil {
		t.Fatal(err)
	}
	extSvc.SetRemoteWebhookCleaner(composioClient)

	mentionOfficial := "actor_acme_official"
	listenerRes, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:           "R3 Collab Race Listener " + suffix,
		Instruction:    "Handle PR in collab room",
		MentionActorID: &mentionOfficial,
		Cadence: reminder.Cadence{
			Kind:     "event_listener",
			Timezone: "UTC",
			EventRules: []reminder.EventRule{{
				Source: "github",
				Event:  "pr_opened",
				In:     []string{"acme/r3-race-repo"},
			}},
		},
	})
	if err != nil {
		t.Fatalf("create event_listener: %v", err)
	}

	// Run 6 concurrent iterations racing TriggerEventListeners vs Disconnect.
	for iter := 0; iter < 6; iter++ {
		iterTag := suffix + "_" + strconv.Itoa(iter)
		connID := "extconn_r3_race_" + iterTag
		upID := "ca_r3_race_" + iterTag
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
			VALUES ($1, $2, $3, 'github', 'ac_gh')
		`, upID, aliceAccountID, "test:"+aliceAccountID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status, revision)
			VALUES ($1, $2, 'github', $3, 'gh_r3_race', 'alice-r3-race', 'active', 1)
		`, connID, aliceAccountID, upID); err != nil {
			t.Fatal(err)
		}
		prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
			TenantID:       acmeTenant,
			OwnerActorID:   "actor_acme_alice",
			OwnerAccountID: aliceAccountID,
			Provider:       "github",
			TargetScope:    "acme/r3-race-repo",
		})
		if prov.Status != webhook.ProvisionStatusActive {
			t.Fatalf("iter %d provision: %+v", iter, prov)
		}
		var whID string
		if err := env.pool.QueryRow(ctx, `SELECT webhook_endpoint_id FROM managed_oauth_webhooks WHERE external_connection_id = $1`, connID).Scan(&whID); err != nil {
			t.Fatal(err)
		}

		// Deterministic overlap on iter 0: hold FOR SHARE on webhook_endpoints while
		// Disconnect starts, insert a collaboration Room routine_run, then commit
		// so Disconnect MUST block on LockWebhookEndpointsForUpdate, unblock after
		// commit, and cancel the newly committed Run before deleting the endpoint!
		if iter == 0 {
			holdTx, err := env.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var okAuth bool
			if err := holdTx.QueryRow(ctx, `SELECT enabled FROM webhook_endpoints WHERE id = $1 FOR SHARE`, whID).Scan(&okAuth); err != nil || !okAuth {
				_ = holdTx.Rollback(ctx)
				t.Fatalf("FOR SHARE lock failed: ok=%v err=%v", okAuth, err)
			}
			discDone := make(chan error, 1)
			go func() {
				_, derr := extSvc.Disconnect(ctx, aliceAccountID, connID, 1)
				discDone <- derr
			}()
			time.Sleep(80 * time.Millisecond)
			select {
			case derr := <-discDone:
				_ = holdTx.Rollback(ctx)
				t.Fatalf("R3-P1-4 VIOLATION: Disconnect completed while FOR SHARE was held on webhook_endpoints (err=%v)", derr)
			default:
			}
			detRunID := "rrun_r3_det_" + iterTag
			if _, err := holdTx.Exec(ctx, `
				INSERT INTO routine_runs (
					id, tenant_id, room_id, routine_id, trigger_kind, status,
					results_to_mode, webhook_endpoint_id
				) VALUES ($1, $2, $3, $4, 'event_listener', 'running', 'room', $5)
			`, detRunID, acmeTenant, roomID, listenerRes.Value.ID, whID); err != nil {
				_ = holdTx.Rollback(ctx)
				t.Fatal(err)
			}
			if err := holdTx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			if derr := <-discDone; derr != nil {
				t.Fatalf("Disconnect after FOR SHARE release: %v", derr)
			}
			var detStatus string
			if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id = $1`, detRunID).Scan(&detStatus); err != nil {
				t.Fatal(err)
			}
			if detStatus != "canceled" {
				t.Fatalf("R3-P1-4 VIOLATION: deterministic overlapping collab Run status = %q, want canceled", detStatus)
			}
			continue
		}

		startCh := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		var discErr error
		go func() {
			defer wg.Done()
			<-startCh
			_, _ = remSvc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
				TenantID:          acmeTenant,
				OwnerActorID:      "actor_acme_alice",
				WebhookEndpointID: whID,
				EventID:           "evt_r3_race_" + iterTag,
				Source:            "github",
				Event:             "pr_opened",
				Scope:             "acme/r3-race-repo",
				Subject:           "acme/r3-race-repo#" + strconv.Itoa(100+iter),
				Summary:           "PR opened during disconnect race",
				ActorKind:         "human",
				ActorID:           "gh_peer_1",
			})
		}()
		go func() {
			defer wg.Done()
			<-startCh
			_, discErr = extSvc.Disconnect(ctx, aliceAccountID, connID, 1)
		}()
		close(startCh)
		wg.Wait()
		if discErr != nil {
			t.Fatalf("iter %d Disconnect: %v", iter, discErr)
		}

		// INVARIANT: ZERO uncanceled running routine_runs may survive Disconnect!
		if running := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id = $1 AND status = 'running'`, listenerRes.Value.ID); running != 0 {
			t.Fatalf("R3-P1-4 VIOLATION: iter %d left %d orphan running collaboration Room routine_runs after Disconnect", iter, running)
		}
	}
}

// TestAutomationP2Round3OAuthLostResponseReconcileDuplicateRecoveryAndComposio404 verifies:
//   - R3-P1-5: Lost response on remote webhook create keeps an uncertain ledger
//     entry + disabled local endpoint, and expired in_flight rows are never
//     skipped; cleanup reconciles remote orphan hooks by callback URL BEFORE
//     calling adapter.Revoke.
//   - R3-P1-6: Duplicate-principal recovery retires the canonical connection's
//     previous managed webhooks and queues their cleanup under the outgoing upstream.
//   - R3-P1-7: Missing Composio connected account (Composio API HTTP 404) is NOT
//     misclassified as remote hook NotFound and falls back to the active upstream.
func TestAutomationP2Round3OAuthLostResponseReconcileDuplicateRecoveryAndComposio404(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, _ := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var opSeq atomic.Int32
	var listFailOnce atomic.Bool
	listFailOnce.Store(true)

	var stateMu sync.Mutex
	remoteHooks := map[string]string{} // remoteID -> callbackURL
	deletedHooks := map[string]string{}
	deleteSeqByID := map[string]int32{}
	revokeSeqByUp := map[string]int32{}
	composio404Upstreams := map[string]bool{}
	lostResponseRepos := map[string]bool{"/repos/acme/r3-lost-resp/hooks": true}
	hookCounter := int64(777000)

	fakeComposio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/connected_accounts/") {
			parts := strings.Split(r.URL.Path, "/connected_accounts/")
			reqUpID := parts[len(parts)-1]
			_, _ = w.Write([]byte(`{"id":"` + reqUpID + `","status":"ACTIVE","user_id":"test:` + aliceAccountID + `","toolkit":{"slug":"github"},"auth_config":{"id":"ac_gh"}}`))
			return
		}
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var req struct {
				ConnectedAccountID string          `json:"connected_account_id"`
				Endpoint           string          `json:"endpoint"`
				Method             string          `json:"method"`
				Body               json.RawMessage `json:"body"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)

			stateMu.Lock()
			isMissingAccount := composio404Upstreams[req.ConnectedAccountID]
			stateMu.Unlock()
			if isMissingAccount {
				// Composio API itself returns 404 (missing connected account, ErrorSourceComposio).
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"connected_account_not_found"}`))
				return
			}

			if strings.EqualFold(req.Method, http.MethodGet) && req.Endpoint == "/user" {
				_, _ = w.Write([]byte(`{"status":200,"data":{"id":9393,"login":"alice-r3","name":"Alice R3"}}`))
				return
			}
			if strings.EqualFold(req.Method, http.MethodPost) && strings.HasSuffix(req.Endpoint, "/hooks") {
				var createBody struct {
					Config struct {
						URL string `json:"url"`
					} `json:"config"`
				}
				_ = json.Unmarshal(req.Body, &createBody)
				stateMu.Lock()
				hookCounter++
				idStr := strconv.FormatInt(hookCounter, 10)
				remoteHooks[idStr] = createBody.Config.URL
				shouldLose := lostResponseRepos[req.Endpoint]
				stateMu.Unlock()
				if shouldLose {
					// Remote provider ALREADY created the hook, but proxy response fails with 502!
					w.WriteHeader(http.StatusBadGateway)
					_, _ = w.Write([]byte(`{"error":"upstream_response_lost"}`))
					return
				}
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":` + idStr + `,"active":true,"events":["pull_request"]}}`))
				return
			}
			if strings.EqualFold(req.Method, http.MethodGet) && strings.Contains(req.Endpoint, "/hooks?") {
				if listFailOnce.CompareAndSwap(true, false) {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":"temporary_unavailable"}`))
					return
				}
				stateMu.Lock()
				list := make([]map[string]any, 0, len(remoteHooks))
				for idStr, cb := range remoteHooks {
					idNum, _ := strconv.ParseInt(idStr, 10, 64)
					list = append(list, map[string]any{
						"id":     idNum,
						"active": true,
						"events": []string{"pull_request"},
						"config": map[string]any{"url": cb},
					})
				}
				stateMu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "data": list})
				return
			}
			if strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/") {
				parts := strings.Split(req.Endpoint, "/hooks/")
				hookID := parts[len(parts)-1]
				stateMu.Lock()
				delete(remoteHooks, hookID)
				deletedHooks[hookID] = req.ConnectedAccountID
				deleteSeqByID[hookID] = opSeq.Add(1)
				stateMu.Unlock()
				_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
				return
			}
		}
		if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/connected_accounts/") {
			parts := strings.Split(r.URL.Path, "/connected_accounts/")
			upID := parts[len(parts)-1]
			stateMu.Lock()
			revokeSeqByUp[upID] = opSeq.Add(1)
			stateMu.Unlock()
			_, _ = w.Write([]byte(`{"status":"deleted"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer fakeComposio.Close()

	composioClient, err := composio.New(composio.Config{
		BaseURL:        fakeComposio.URL,
		APIKey:         "test-composio-key",
		EnvironmentKey: "test",
		HTTPClient:     fakeComposio.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	composioClient.SetConnectionAuthority(func(_ context.Context, _ string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{UserID: "test:" + aliceAccountID, ToolkitSlug: "github", AuthConfigID: "ac_gh"}, nil
	})
	box, err := secretbox.New(webhookTestKey())
	if err != nil {
		t.Fatal(err)
	}
	whSvc := webhook.New(env.pool, box, nil)
	whSvc.SetOAuthProvisioning(composioClient, "https://teamhub.example.test", &networkactivity.Ledger{})
	extSvc := externalsource.New(env.pool, composioClient)
	if err := extSvc.ConfigureManagedApps(ctx, composioClient, box); err != nil {
		t.Fatal(err)
	}
	extSvc.SetRemoteWebhookCleaner(composioClient)

	// --- Part A (R3-P1-5): Lost response keeps uncertain provision + expired in_flight reconciled before Revoke ---
	connLost := "extconn_r3_lost_" + suffix
	upLost := "ca_r3_lost_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, 'github', 'ac_gh')
	`, upLost, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, 'github', $3, '9393', 'alice-r3-lost', 'active', 1)
	`, connLost, aliceAccountID, upLost); err != nil {
		t.Fatal(err)
	}

	provLost := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/r3-lost-resp",
	})
	if provLost.Status != webhook.ProvisionStatusManualRequired {
		t.Fatalf("expected manual_required on lost create response, got %+v", provLost)
	}
	var uncertainID, uncertainEpID, uncertainCB string
	if err := env.pool.QueryRow(ctx, `
		SELECT id, webhook_endpoint_id, callback_url
		FROM managed_oauth_webhook_provisions
		WHERE external_connection_id = $1 AND status = 'uncertain'
	`, connLost).Scan(&uncertainID, &uncertainEpID, &uncertainCB); err != nil {
		t.Fatalf("R3-P1-5 VIOLATION: uncertain provision row was not preserved on lost response: %v", err)
	}
	if !strings.HasSuffix(uncertainCB, "/hooks/v1/"+uncertainEpID) {
		t.Fatalf("unexpected uncertain callback_url %q for endpoint %q", uncertainCB, uncertainEpID)
	}
	if epCount := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE id = $1 AND enabled = false AND managed = true`, uncertainEpID); epCount != 1 {
		t.Fatalf("R3-P1-5 VIOLATION: disabled staged endpoint %s was deleted prematurely (count=%d)", uncertainEpID, epCount)
	}

	// Also seed an EXPIRED in_flight provision row with a remote orphan hook on mock GitHub.
	expiredEpID := "wh_00000000000000000000000000000399"
	expiredCB := "https://teamhub.example.test/hooks/v1/" + expiredEpID
	stateMu.Lock()
	remoteHooks["777999"] = expiredCB
	stateMu.Unlock()
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'Expired Inflight GH', 'github', '\x01'::bytea, false, true, 'actor_acme_alice')
	`, expiredEpID, acmeTenant); err != nil {
		t.Fatalf("seed expired endpoint: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO managed_oauth_webhook_provisions (
			id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
			upstream_connection_id, webhook_endpoint_id, provider, target_scope, callback_url, status, expires_at
		) VALUES (
			$1, $2, 'actor_acme_alice', $3, 1, $4, $5, 'github', 'acme/r3-lost-resp', $6, 'in_flight', now() - interval '10 minutes'
		)
	`, "mwhp_exp_"+suffix, acmeTenant, connLost, upLost, expiredEpID, expiredCB); err != nil {
		t.Fatalf("seed expired in_flight provision: %v", err)
	}

	if _, err := extSvc.Disconnect(ctx, aliceAccountID, connLost, 1); err != nil {
		t.Fatalf("Disconnect connLost: %v", err)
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

	// First cleanup attempt gets 503 on GET /hooks -> snoozes without revoking.
	time.Sleep(250 * time.Millisecond)
	stateMu.Lock()
	prematureRevoke := revokeSeqByUp[upLost]
	stateMu.Unlock()
	if prematureRevoke != 0 {
		t.Fatalf("R3-P1-5 VIOLATION: adapter.Revoke ran before callback-URL reconciliation succeeded (seq=%d)", prematureRevoke)
	}

	// Make the snoozed cleanup job immediately runnable for attempt 2.
	if _, err := env.pool.Exec(ctx, `
		UPDATE river_job
		SET state = 'available', scheduled_at = now() - interval '1 second'
		WHERE kind = 'external.connection_cleanup' AND args->>'upstream_id' = $1 AND finalized_at IS NULL
	`, upLost); err != nil {
		t.Fatal(err)
	}

	waitDeadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(waitDeadline) {
		stateMu.Lock()
		revSeq := revokeSeqByUp[upLost]
		stateMu.Unlock()
		if revSeq > 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	stateMu.Lock()
	revSeqLost := revokeSeqByUp[upLost]
	delSeq777001 := deleteSeqByID["777001"]
	delSeq777999 := deleteSeqByID["777999"]
	stateMu.Unlock()
	if revSeqLost == 0 || delSeq777001 == 0 || delSeq777999 == 0 {
		t.Fatalf("R3-P1-5: reconciliation incomplete del777001=%d del777999=%d revoke=%d", delSeq777001, delSeq777999, revSeqLost)
	}
	if delSeq777001 >= revSeqLost || delSeq777999 >= revSeqLost {
		t.Fatalf("R3-P1-5 VIOLATION: orphan remote hooks must be deleted BEFORE adapter.Revoke (del777001=%d del777999=%d revoke=%d)", delSeq777001, delSeq777999, revSeqLost)
	}
	if remaining := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE external_connection_id = $1`, connLost); remaining != 0 {
		t.Fatalf("expected reconciled provisions & staged endpoints cleaned up, remaining=%d", remaining)
	}

	// --- Part B (R3-P1-6 + R3-P1-7): Duplicate-principal recovery retires old hook + Composio 404 falls back to active upstream ---
	connCanonical := "extconn_r3_dup_old_" + suffix
	upOld := "ca_r3_dup_old_" + suffix
	connCandidate := "extconn_r3_dup_new_" + suffix
	upNew := "ca_r3_dup_new_" + suffix
	principalKey := "github:9393"

	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES
		  ($1, $3, $4, 'github', 'ac_gh'),
		  ($2, $3, $4, 'github', 'ac_gh')
	`, upOld, upNew, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_principal_key, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, 'github', $3, $4, '9393', 'alice-r3', 'active', 1)
	`, connCanonical, aliceAccountID, upOld, principalKey); err != nil {
		t.Fatal(err)
	}
	provDup := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/r3-dup-repo",
	})
	if provDup.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision canonical managed webhook: %+v", provDup)
	}
	var oldRemoteID string
	if err := env.pool.QueryRow(ctx, `SELECT remote_webhook_id FROM managed_oauth_webhooks WHERE external_connection_id = $1`, connCanonical).Scan(&oldRemoteID); err != nil {
		t.Fatal(err)
	}

	// Mark canonical connection expired, then create a pending duplicate candidate with upNew.
	if _, err := env.pool.Exec(ctx, `
		UPDATE external_connections SET status = 'expired', revision = 2 WHERE id = $1
	`, connCanonical); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, status, revision, next_status_check_at)
		VALUES ($1, $2, 'github', $3, 'pending', 1, now() - interval '1 minute')
	`, connCandidate, aliceAccountID, upNew); err != nil {
		t.Fatal(err)
	}

	// Configure upOld to return Composio API 404 (missing Composio connected account!)
	// so R3-P1-7 proves cleanup falls back to active upNew instead of skipping deletion!
	stateMu.Lock()
	composio404Upstreams[upOld] = true
	stateMu.Unlock()

	if _, err := riverClient.Insert(ctx, externalsource.ConnectionReconcileArgs{ConnectionID: connCandidate}, nil); err != nil {
		t.Fatalf("enqueue ConnectionReconcileArgs: %v", err)
	}

	// Wait for duplicate-principal recovery + cleanup of oldRemoteID via upNew + revoke of upOld.
	dupDeadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(dupDeadline) {
		stateMu.Lock()
		revOld := revokeSeqByUp[upOld]
		delBy := deletedHooks[oldRemoteID]
		stateMu.Unlock()
		if revOld > 0 && delBy != "" {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	var canonicalStatus, canonicalUpstream string
	if err := env.pool.QueryRow(ctx, `SELECT status, upstream_connection_id FROM external_connections WHERE id = $1`, connCanonical).Scan(&canonicalStatus, &canonicalUpstream); err != nil {
		t.Fatal(err)
	}
	if canonicalStatus != "active" || canonicalUpstream != upNew {
		t.Fatalf("expected canonical connection recovered to active/%s, got %s/%s", upNew, canonicalStatus, canonicalUpstream)
	}
	if oldManaged := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhooks WHERE external_connection_id = $1`, connCanonical); oldManaged != 0 {
		t.Fatalf("R3-P1-6 VIOLATION: duplicate-principal recovery did not retire old managed_oauth_webhooks (remaining=%d)", oldManaged)
	}
	stateMu.Lock()
	deletedWithUpstream := deletedHooks[oldRemoteID]
	delSeqOld := deleteSeqByID[oldRemoteID]
	revSeqOld := revokeSeqByUp[upOld]
	stateMu.Unlock()
	if deletedWithUpstream != upNew {
		t.Fatalf("R3-P1-7 VIOLATION: remote hook %s deleted with upstream %q, want active fallback %q (Composio 404 on %s must not be mistaken for hook NotFound)", oldRemoteID, deletedWithUpstream, upNew, upOld)
	}
	if delSeqOld == 0 || revSeqOld == 0 || delSeqOld >= revSeqOld {
		t.Fatalf("expected remote hook delete (%d) before upOld revoke (%d)", delSeqOld, revSeqOld)
	}
	if completed := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_cleanups WHERE remote_webhook_id = $1 AND status = 'completed'`, oldRemoteID); completed != 1 {
		t.Fatalf("expected completed cleanup row for %s, got %d", oldRemoteID, completed)
	}

	// Also verify webhook.Service.ProcessManagedWebhookCleanup falls back to upNew on Composio 404.
	directCleanupID := "mwhc_r3_direct_" + suffix
	directRemoteID := "777888"
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO managed_oauth_webhook_cleanups (
			id, tenant_id, owner_actor_id, external_connection_id, upstream_connection_id,
			provider, target_scope, remote_webhook_id, status
		) VALUES ($1, $2, 'actor_acme_alice', $3, $4, 'github', 'acme/r3-dup-repo', $5, 'pending')
	`, directCleanupID, acmeTenant, connCanonical, upOld, directRemoteID); err != nil {
		t.Fatal(err)
	}
	if err := whSvc.ProcessManagedWebhookCleanup(ctx, directCleanupID); err != nil {
		t.Fatalf("ProcessManagedWebhookCleanup: %v", err)
	}
	stateMu.Lock()
	directDelBy := deletedHooks[directRemoteID]
	stateMu.Unlock()
	if directDelBy != upNew {
		t.Fatalf("R3-P1-7 VIOLATION: ProcessManagedWebhookCleanup deleted %s via %q, want active fallback %q", directRemoteID, directDelBy, upNew)
	}
}

// TestAutomationP2Round3ExternalDeliveryFinalAttemptLockTimeoutAndPendingSweep verifies R3-P2-2:
//   - When the final River attempt hits a row lock timeout on routine_external_deliveries,
//     DeliverExternalResultWithAttempt conditionally settles pending -> failed using an
//     independent bounded context (updating both routine_external_deliveries and routine_runs).
//   - SweepStrandedExternalDeliveries settles abandoned pending deliveries past staleAfter
//     that have no active River job while leaving rows with active River jobs untouched.
func TestAutomationP2Round3ExternalDeliveryFinalAttemptLockTimeoutAndPendingSweep(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R3 Pending Lock "+suffix, "r3-plock-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent to Room: %d %s", status, body)
	}
	botBindingID := ids.New("echb")
	botRouteID := ids.New("ecrt")
	botLinkID := ids.New("ecl")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_channel_bindings (
			id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
			external_bot_id, external_bot_handle, owner_external_user_id, relay_route_id,
			credentials_ciphertext, credential_metadata_json, enabled, created_by_actor_id
		) VALUES (
			$1, $2, 'actor_acme_official', 'slack', 'T_R3_LOCK', 'R3 Lock WS',
			'B_R3_BOT', 'r3-bot', 'U_ALICE_R3', $3,
			'\x01020304'::bytea, '{"has_bot_token":true}'::jsonb, true, 'actor_acme_alice'
		)
	`, botBindingID, acmeTenant, botRouteID); err != nil {
		t.Fatalf("seed slack bot binding: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_conversation_links (
			id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
			channel_id, thread_id, room_id, trigger_external_user_id, trigger_display_name, triggered_by_owner
		) VALUES (
			$1, $2, $3, 'actor_acme_official', 'slack', 'T_R3_LOCK',
			'C_R3_OPS', '1700000001.000100', $4, 'U_ALICE_R3', 'Alice', true
		)
	`, botLinkID, acmeTenant, botBindingID, roomID); err != nil {
		t.Fatalf("seed slack bot link: %v", err)
	}
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "R3 Lock Timeout Routine " + suffix,
		"instruction":       "Deliver report",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:C_R3_OPS",
		"cadence":           map[string]any{"kind": "daily", "hour": 9, "minute": 0, "timezone": "UTC"},
	}, "r3-plock-create-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create external routine: %d %s", status, body)
	}
	var routine struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(body, &routine)

	var bindingSnap []byte
	if err := env.pool.QueryRow(ctx, `SELECT results_to_binding_snapshot FROM room_reminders WHERE id = $1`, routine.ID).Scan(&bindingSnap); err != nil {
		t.Fatal(err)
	}
	seedPendingRun := func(runID string, staleMinutes int) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO routine_runs (
				id, tenant_id, room_id, routine_id, trigger_kind, status,
				results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot,
				external_delivery_status
			) VALUES (
				$1, $2, $3, $4, 'scheduled', 'succeeded',
				'external_channel', 'channel:C_R3_OPS', 'actor_acme_alice', $5, 'pending'
			)
		`, runID, acmeTenant, roomID, routine.ID, bindingSnap); err != nil {
			t.Fatalf("seed pending run %s: %v", runID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO routine_external_deliveries (
				id, tenant_id, routine_id, routine_run_id, owner_actor_id,
				delivery_mode, target_ref, provider, external_channel_id,
				binding_snapshot, idempotency_key, status, updated_at
			) VALUES (
				$1, $2, $3, $4, 'actor_acme_alice',
				'external_channel', 'channel:C_R3_OPS', 'slack', 'C_R3_OPS',
				$5, $6, 'pending', now() - ($7::int * interval '1 minute')
			)
		`, "red_"+runID, acmeTenant, routine.ID, runID, bindingSnap, "rdel:"+runID, staleMinutes); err != nil {
			t.Fatalf("seed pending delivery %s: %v", runID, err)
		}
	}

	remSvc := reminder.New(env.pool)

	// --- Subtest A: Final-attempt row lock timeout conditionally settles pending -> failed ---
	runLockTO := "rrun_r3_lockto_" + suffix
	seedPendingRun(runLockTO, 0)

	blockerTx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var lockedID string
	if err := blockerTx.QueryRow(ctx, `SELECT id FROM routine_external_deliveries WHERE routine_run_id = $1 FOR UPDATE`, runLockTO).Scan(&lockedID); err != nil {
		_ = blockerTx.Rollback(ctx)
		t.Fatal(err)
	}
	// Release the row lock AFTER the attempt context expires (120ms) so Phase A's
	// LockRoutineExternalDeliveryByRunID fails with DeadlineExceeded, then the
	// independent bounded cleanup tx acquires the lock and settles pending -> failed.
	releaseDone := make(chan struct{})
	go func() {
		defer close(releaseDone)
		time.Sleep(220 * time.Millisecond)
		_ = blockerTx.Rollback(context.Background())
	}()

	shortCtx, cancel := context.WithTimeout(ctx, 120*time.Millisecond)
	defer cancel()
	attemptErr := remSvc.DeliverExternalResultWithAttempt(shortCtx, acmeTenant, routine.ID, runLockTO, 5, 5)
	<-releaseDone
	if attemptErr == nil {
		t.Fatal("expected lock timeout error on final attempt")
	}
	var delivStatus, runStatus string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runLockTO).Scan(&delivStatus); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runLockTO).Scan(&runStatus); err != nil {
		t.Fatal(err)
	}
	if delivStatus != reminder.ExternalDeliveryFailed || runStatus != reminder.ExternalDeliveryFailed {
		t.Fatalf("R3-P2-2 VIOLATION: final-attempt lock timeout left delivery=%q run=%q, want failed/failed", delivStatus, runStatus)
	}

	// --- Subtest B: SweepStrandedExternalDeliveries settles abandoned pending rows without active River job ---
	runAbandoned := "rrun_r3_abandoned_" + suffix
	runActiveJob := "rrun_r3_activejob_" + suffix
	seedPendingRun(runAbandoned, 15)
	seedPendingRun(runActiveJob, 15)

	// Seed a discarded River job for runAbandoned and an active (available) River job for runActiveJob.
	abandonedArgs, _ := json.Marshal(reminder.ExternalDeliveryArgs{TenantID: acmeTenant, RoutineID: routine.ID, RoutineRunID: runAbandoned})
	activeArgs, _ := json.Marshal(reminder.ExternalDeliveryArgs{TenantID: acmeTenant, RoutineID: routine.ID, RoutineRunID: runActiveJob})
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO river_job (state, kind, queue, args, max_attempts, finalized_at)
		VALUES
		  ('discarded', 'reminder.external_delivery', 'external', $1::jsonb, 5, now() - interval '10 minutes'),
		  ('available', 'reminder.external_delivery', 'external', $2::jsonb, 5, NULL)
	`, abandonedArgs, activeArgs); err != nil {
		t.Fatalf("seed river_job rows: %v", err)
	}

	settled, err := remSvc.SweepStrandedExternalDeliveries(ctx, 5*time.Minute)
	if err != nil {
		t.Fatalf("SweepStrandedExternalDeliveries: %v", err)
	}
	if settled < 1 {
		t.Fatalf("expected at least 1 stranded pending row settled, got %d", settled)
	}

	var abDeliv, abRun, actDeliv, actRun string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runAbandoned).Scan(&abDeliv)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runAbandoned).Scan(&abRun)
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runActiveJob).Scan(&actDeliv)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runActiveJob).Scan(&actRun)
	if abDeliv != reminder.ExternalDeliveryFailed || abRun != reminder.ExternalDeliveryFailed {
		t.Fatalf("R3-P2-2 VIOLATION: abandoned pending row got delivery=%q run=%q, want failed/failed", abDeliv, abRun)
	}
	if actDeliv != reminder.ExternalDeliveryPending || actRun != reminder.ExternalDeliveryPending {
		t.Fatalf("R3-P2-2 VIOLATION: active-job pending row was prematurely settled: delivery=%q run=%q", actDeliv, actRun)
	}
}

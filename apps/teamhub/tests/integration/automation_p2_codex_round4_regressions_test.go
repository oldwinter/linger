package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func r4NewComposioWebhookHarness(
	t *testing.T,
	env *testEnv,
	aliceAccountID string,
	handler http.HandlerFunc,
) (*composio.Client, *webhook.Service, *externalsource.Service) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	cli, err := composio.New(composio.Config{
		BaseURL:        srv.URL,
		APIKey:         "r4-synthetic-key",
		EnvironmentKey: "test",
		HTTPClient:     srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	cli.SetConnectionAuthority(func(_ context.Context, upID string) (composio.ConnectionBinding, error) {
		tk := "github"
		if strings.Contains(upID, "lin") {
			tk = "linear"
		}
		return composio.ConnectionBinding{
			UserID:       "test:" + aliceAccountID,
			ToolkitSlug:  tk,
			AuthConfigID: "ac_" + tk,
		}, nil
	})
	box, err := secretbox.New(webhookTestKey())
	if err != nil {
		t.Fatal(err)
	}
	whSvc := webhook.New(env.pool, box, nil)
	whSvc.SetOAuthProvisioning(cli, "https://r4-teamhub.example.test", &networkactivity.Ledger{})
	extSvc := externalsource.New(env.pool, cli)
	if err := extSvc.ConfigureManagedApps(t.Context(), cli, box); err != nil {
		t.Fatal(err)
	}
	extSvc.SetRemoteWebhookCleaner(cli)
	return cli, whSvc, extSvc
}

func r4SeedActiveConnection(t *testing.T, env *testEnv, accountID, connID, upID, provider, remoteUser, label string) {
	t.Helper()
	ctx := t.Context()
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, $4, $5)
	`, upID, accountID, "test:"+accountID, provider, "ac_"+provider); err != nil {
		t.Fatalf("seed upstream %s: %v", upID, err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, $3, $4, $5, $6, 'active', 1)
	`, connID, accountID, provider, upID, remoteUser, label); err != nil {
		t.Fatalf("seed connection %s: %v", connID, err)
	}
}

func r4WakeSnoozedCleanupJob(t *testing.T, env *testEnv, upstreamID string) {
	t.Helper()
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE river_job
		SET state = 'available', scheduled_at = now() - interval '1 second'
		WHERE kind = 'external.connection_cleanup'
		  AND args->>'upstream_id' = $1
		  AND finalized_at IS NULL
	`, upstreamID); err != nil {
		t.Fatalf("wake snoozed cleanup job %s: %v", upstreamID, err)
	}
}

// TestAutomationP2Round4WebhookSubscriptionAndDirectRoomForShareLockRace verifies R4-P1-1:
//   - proactive/subscription.go acquires FOR SHARE on webhook_endpoints inside the
//     routing transaction before task/room locks and fails closed if concurrently
//     deleted or disconnected.
//   - webhook/service.go deliverToTargetRoom acquires FOR SHARE on webhook_endpoints
//     before Room/Message/Agent locks and fails closed without writing orphan Room
//     messages when concurrently deleted, disabled, or disconnected.
func TestAutomationP2Round4WebhookSubscriptionAndDirectRoomForShareLockRace(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	anotherMeRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var anotherMeMgmtID string
	if err := pool.QueryRow(ctx, `
		SELECT agent_management_id FROM agent_registrations
		WHERE represented_human_actor_id = 'actor_acme_alice' AND agent_type = 'anotherme'
	`).Scan(&anotherMeMgmtID); err != nil {
		t.Fatalf("select anotherme registration: %v", err)
	}
	issued, err := agentcredential.New(pool).IssueManaged(ctx, anotherMeMgmtID, "R4 subscription lock race")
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

	subDetID := delegateSub("acme/r4-sub-det#1", "R4 Det Sub")
	subRaceID := delegateSub("acme/r4-sub-race#2", "R4 Race Sub")
	subPauseID := delegateSub("acme/r4-room-pause#3", "R4 Room Pause Sub")

	_, whSvc, extSvc := r4NewComposioWebhookHarness(t, env, aliceAccountID, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var body struct {
				Method string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.EqualFold(body.Method, http.MethodPost) {
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":941001,"active":true,"events":["pull_request"]}}`))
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
	})
	proactiveSvc := proactive.New(pool, nil, nil)
	whSvcWithProactive := webhook.New(pool, mustSecretBox(t), proactiveSvc)

	// --- Part A1: Deterministic FOR SHARE vs FOR UPDATE proof on proactive/subscription.go ---
	connDet := "extconn_r4_subdet_" + suffix
	upDet := "ca_r4_subdet_" + suffix
	r4SeedActiveConnection(t, env, aliceAccountID, connDet, upDet, "github", "gh_r4_1", "alice-r4-det")
	provDet := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/r4-sub-det",
	})
	if provDet.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision det managed webhook: %+v", provDet)
	}
	var detHookID string
	if err := pool.QueryRow(ctx, `SELECT webhook_endpoint_id FROM managed_oauth_webhooks WHERE external_connection_id = $1`, connDet).Scan(&detHookID); err != nil {
		t.Fatal(err)
	}

	holdTx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var lockedID string
	if err := holdTx.QueryRow(ctx, `SELECT id FROM webhook_endpoints WHERE id = $1 FOR UPDATE`, detHookID).Scan(&lockedID); err != nil {
		_ = holdTx.Rollback(ctx)
		t.Fatalf("lock webhook_endpoints FOR UPDATE: %v", err)
	}
	routeDone := make(chan struct {
		out proactive.FastRouteOutcome
		err error
	}, 1)
	go func() {
		out, rerr := proactiveSvc.RouteEventFast(ctx, proactive.Event{
			WebhookEndpointID: detHookID,
			TenantID:          acmeTenant,
			OwnerActorID:      "actor_acme_alice",
			Source:            "github",
			ExternalID:        "acme/r4-sub-det#1",
			State:             "comment:1",
			Kind:              "issue_comment",
			Summary:           "Human review comment while disconnect holds FOR UPDATE",
			GitHub:            &proactive.GitHubRef{Owner: "acme", Repo: "r4-sub-det", Number: 1},
			Actor:             &proactive.EventActor{Kind: proactive.EventActorHuman, Handle: "reviewer"},
		})
		routeDone <- struct {
			out proactive.FastRouteOutcome
			err error
		}{out: out, err: rerr}
	}()
	time.Sleep(80 * time.Millisecond)
	select {
	case res := <-routeDone:
		_ = holdTx.Rollback(ctx)
		t.Fatalf("R4-P1-1 VIOLATION: subscription delivery did not block on FOR SHARE while FOR UPDATE was held (out=%+v err=%v)", res.out, res.err)
	default:
	}
	if _, err := holdTx.Exec(ctx, `DELETE FROM webhook_endpoints WHERE id = $1`, detHookID); err != nil {
		_ = holdTx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := holdTx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	subRes := <-routeDone
	if subRes.err != nil || !subRes.out.Revoked || subRes.out.DeliveredTasks != 0 {
		t.Fatalf("R4-P1-1 VIOLATION: expected Revoked=true DeliveredTasks=0 after FOR UPDATE delete, got out=%+v err=%v", subRes.out, subRes.err)
	}
	if deliveries := countRows(t, env, `SELECT count(*) FROM task_subscription_deliveries WHERE subscription_id = $1`, subDetID); deliveries != 0 {
		t.Fatalf("R4-P1-1 VIOLATION: orphan task_subscription_deliveries=%d written after endpoint delete", deliveries)
	}

	// Retire the A1 account before seeding A2. Deleting the endpoint
	// alone leaves two active accounts and requires manual provisioning.
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, connDet, 1); err != nil {
		t.Fatal(err)
	}

	// --- Part A2: Concurrent -race loop racing subscription routing vs OAuth Disconnect ---
	for iter := 0; iter < 5; iter++ {
		tag := suffix + "_" + strconv.Itoa(iter)
		connID := "extconn_r4_subrace_" + tag
		upID := "ca_r4_subrace_" + tag
		r4SeedActiveConnection(t, env, aliceAccountID, connID, upID, "github", "gh_r4_race", "alice-r4-race")
		prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
			TenantID:       acmeTenant,
			OwnerActorID:   "actor_acme_alice",
			OwnerAccountID: aliceAccountID,
			Provider:       "github",
			TargetScope:    "acme/r4-sub-race",
		})
		if prov.Status != webhook.ProvisionStatusActive {
			t.Fatalf("iter %d provision: %+v", iter, prov)
		}
		var hookID string
		if err := pool.QueryRow(ctx, `SELECT webhook_endpoint_id FROM managed_oauth_webhooks WHERE external_connection_id = $1`, connID).Scan(&hookID); err != nil {
			t.Fatal(err)
		}
		startCh := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		var discErr, routeErr error
		var routeOut proactive.FastRouteOutcome
		go func() {
			defer wg.Done()
			<-startCh
			routeOut, routeErr = proactiveSvc.RouteEventFast(ctx, proactive.Event{
				WebhookEndpointID: hookID,
				TenantID:          acmeTenant,
				OwnerActorID:      "actor_acme_alice",
				Source:            "github",
				ExternalID:        "acme/r4-sub-race#2",
				State:             "comment:" + tag,
				Kind:              "issue_comment",
				Summary:           "Concurrent comment " + tag,
				GitHub:            &proactive.GitHubRef{Owner: "acme", Repo: "r4-sub-race", Number: 2},
				Actor:             &proactive.EventActor{Kind: proactive.EventActorHuman, Handle: "reviewer"},
			})
		}()
		go func() {
			defer wg.Done()
			<-startCh
			_, discErr = extSvc.Disconnect(ctx, aliceAccountID, connID, 1)
		}()
		close(startCh)
		wg.Wait()
		if discErr != nil || routeErr != nil {
			t.Fatalf("iter %d race errors: discErr=%v routeErr=%v", iter, discErr, routeErr)
		}
		if routeOut.Revoked && routeOut.DeliveredTasks != 0 {
			t.Fatalf("iter %d revoked route still reported delivered tasks: %+v", iter, routeOut)
		}
		if routeOut.Revoked {
			if c := countRows(t, env, `SELECT count(*) FROM task_subscription_deliveries WHERE subscription_id = $1 AND event_state = $2`, subRaceID, "comment:"+tag); c != 0 {
				t.Fatalf("R4-P1-1 VIOLATION: iter %d wrote subscription delivery despite Revoked=true", iter)
			}
		}
	}

	// --- Part B1: Deterministic FOR SHARE vs FOR UPDATE proof on webhook/service.go deliverToTargetRoom ---
	targetRoomID := env.createRoom(alice, acmeTenant, "R4 Direct Room "+suffix, "r4-direct-"+suffix)
	if status, body := putRoomMember(t, env, alice, targetRoomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official agent to direct room: %d %s", status, body)
	}
	baselineDirectMsgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id = $1`, targetRoomID)
	targetAgentID := "actor_acme_official"
	directEp, err := whSvcWithProactive.Create(ctx, webhook.Authority{
		TenantID:         acmeTenant,
		OwnerActorID:     "actor_acme_alice",
		CreatedByActorID: "actor_acme_alice",
	}, webhook.CreateInput{
		Name:          "R4 Direct Room Hook " + suffix,
		Adapter:       webhook.AdapterGitHub,
		TargetRoomID:  &targetRoomID,
		TargetAgentID: &targetAgentID,
	})
	if err != nil {
		t.Fatalf("create direct-room webhook: %v", err)
	}

	// Hold FOR UPDATE on subPauseID so Receive commits admitTx, acquires FOR SHARE
	// inside deliverSubscribedEvent, and pauses before deliverToTargetRoom. Then
	// queue deleteTx (FOR UPDATE on webhook_endpoints), drop subPauseID so
	// RouteEventFast returns 0 matches, and prove deliverToTargetRoom blocks behind
	// deleteTx's FOR UPDATE and fails closed with ErrDisabled + 0 Room messages!
	pauseTx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var pauseSubCheck string
	if err := pauseTx.QueryRow(ctx, `SELECT id FROM task_subscriptions WHERE id = $1 FOR UPDATE`, subPauseID).Scan(&pauseSubCheck); err != nil {
		_ = pauseTx.Rollback(ctx)
		t.Fatal(err)
	}

	directPayload := []byte(`{
		"action": "created",
		"repository": {"full_name": "acme/r4-room-pause"},
		"issue": {"number": 3, "title": "Direct Room Race"},
		"comment": {"id": 9403, "body": "Must never land in room after delete"},
		"sender": {"id": 9, "login": "oldwinter", "type": "User"}
	}`)
	receiveDone := make(chan struct {
		res webhook.ReceiveResult
		err error
	}, 1)
	go func() {
		res, rerr := whSvcWithProactive.Receive(ctx, webhook.ReceiveInput{
			HookID: directEp.Endpoint.ID,
			Headers: http.Header{
				"X-GitHub-Event":      {"issue_comment"},
				"X-GitHub-Delivery":   {"r4-direct-det-" + suffix},
				"X-Hub-Signature-256": {"sha256=" + hmacHexSHA256(directEp.Secret, directPayload)},
			},
			RawBody: directPayload,
		})
		receiveDone <- struct {
			res webhook.ReceiveResult
			err error
		}{res: res, err: rerr}
	}()

	// Wait until deliverSubscribedEvent has acquired FOR SHARE on webhook_endpoints
	// and is actively blocked on pauseTx's LockTaskSubscriptionForUpdate lock.
	waitDeadline := time.Now().Add(5 * time.Second)
	subWaiting := false
	for time.Now().Before(waitDeadline) {
		var waiting int
		if err := pool.QueryRow(ctx, `
			SELECT count(*)
			FROM pg_stat_activity
			WHERE datname = current_database()
			  AND wait_event_type = 'Lock'
			  AND query LIKE '%LockTaskSubscriptionForUpdate%'
		`).Scan(&waiting); err == nil && waiting > 0 {
			subWaiting = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !subWaiting {
		_ = pauseTx.Rollback(ctx)
		t.Fatal("deliverSubscribedEvent did not block on LockTaskSubscriptionForUpdate in time")
	}

	deleteCtx, cancelDelete := context.WithCancel(ctx)
	defer cancelDelete()
	deleteTx, err := pool.Begin(deleteCtx)
	if err != nil {
		_ = pauseTx.Rollback(ctx)
		t.Fatal(err)
	}
	deleteLockAcquired := make(chan error, 1)
	go func() {
		var id string
		deleteLockAcquired <- deleteTx.QueryRow(deleteCtx, `SELECT id FROM webhook_endpoints WHERE id = $1 FOR UPDATE`, directEp.Endpoint.ID).Scan(&id)
	}()
	// Confirm deleteTx is queued behind deliverSubscribedEvent's FOR SHARE lock.
	time.Sleep(60 * time.Millisecond)
	select {
	case lerr := <-deleteLockAcquired:
		_ = pauseTx.Rollback(ctx)
		_ = deleteTx.Rollback(ctx)
		t.Fatalf("R4-P1-1 VIOLATION: FOR UPDATE acquired while deliverSubscribedEvent held FOR SHARE (err=%v)", lerr)
	default:
	}

	// Mark subscription dropped and commit pauseTx -> deliverSubscribedEvent finishes
	// with skipped_dropped (0 deliveries), releasing FOR SHARE -> deleteTx immediately
	// takes FOR UPDATE -> deliverToTargetRoom MUST block behind deleteTx!
	if _, err := store.New(pauseTx).DropTaskSubscription(ctx, store.DropTaskSubscriptionParams{
		ID:               subPauseID,
		DroppedByKind:    proactive.SubscriptionDroppedByOwner,
		DroppedByActorID: "actor_acme_alice",
		DropReason:       "r4 test drop",
	}); err != nil {
		_ = pauseTx.Rollback(ctx)
		cancelDelete()
		<-deleteLockAcquired
		_ = deleteTx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := pauseTx.Commit(ctx); err != nil {
		cancelDelete()
		<-deleteLockAcquired
		_ = deleteTx.Rollback(ctx)
		t.Fatal(err)
	}
	if lerr := <-deleteLockAcquired; lerr != nil {
		_ = deleteTx.Rollback(ctx)
		t.Fatalf("deleteTx failed to acquire FOR UPDATE: %v", lerr)
	}

	// While deleteTx holds FOR UPDATE, deliverToTargetRoom MUST block on FOR SHARE.
	time.Sleep(80 * time.Millisecond)
	select {
	case res := <-receiveDone:
		_ = deleteTx.Rollback(ctx)
		t.Fatalf("R4-P1-1 VIOLATION: deliverToTargetRoom completed while FOR UPDATE was held (res=%+v err=%v)", res.res, res.err)
	default:
	}
	if _, err := deleteTx.Exec(ctx, `DELETE FROM webhook_endpoints WHERE id = $1`, directEp.Endpoint.ID); err != nil {
		_ = deleteTx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := deleteTx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	recRes := <-receiveDone
	if !errors.Is(recRes.err, webhook.ErrDisabled) {
		t.Fatalf("R4-P1-1 VIOLATION: deliverToTargetRoom after FOR UPDATE delete = (%+v, %v), want ErrDisabled", recRes.res, recRes.err)
	}
	if msgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id = $1`, targetRoomID); msgs != baselineDirectMsgs {
		t.Fatalf("R4-P1-1 VIOLATION: orphan direct-room messages=%d (baseline=%d) written after endpoint delete", msgs, baselineDirectMsgs)
	}

	// --- Part B2: Concurrent -race loop racing direct-room Receive vs webhook.Delete ---
	for iter := 0; iter < 5; iter++ {
		iterRoom := env.createRoom(alice, acmeTenant, "R4 Direct Race "+suffix+" "+strconv.Itoa(iter), "r4-dr-"+suffix+"-"+strconv.Itoa(iter))
		ep, cerr := whSvcWithProactive.Create(ctx, webhook.Authority{
			TenantID:         acmeTenant,
			OwnerActorID:     "actor_acme_alice",
			CreatedByActorID: "actor_acme_alice",
		}, webhook.CreateInput{
			Name:         "R4 Direct Race Hook " + strconv.Itoa(iter),
			Adapter:      webhook.AdapterStandard,
			TargetRoomID: &iterRoom,
		})
		if cerr != nil {
			t.Fatal(cerr)
		}
		payload := []byte(`{"event":"deploy","id":"` + strconv.Itoa(iter) + `"}`)
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		sig := hmacHexSHA256(ep.Secret, []byte(ts+"."+string(payload)))

		startCh := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		var delErr, recvErr error
		var recvRes webhook.ReceiveResult
		go func() {
			defer wg.Done()
			<-startCh
			recvRes, recvErr = whSvcWithProactive.Receive(ctx, webhook.ReceiveInput{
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
			delErr = whSvcWithProactive.Delete(ctx, webhook.Authority{
				TenantID:     acmeTenant,
				OwnerActorID: "actor_acme_alice",
			}, ep.Endpoint.ID)
		}()
		close(startCh)
		wg.Wait()
		if delErr != nil {
			t.Fatalf("iter %d webhook.Delete error: %v", iter, delErr)
		}
		if recvErr != nil {
			if !errors.Is(recvErr, webhook.ErrNotFound) && !errors.Is(recvErr, webhook.ErrDisabled) {
				t.Fatalf("iter %d unexpected Receive error: %v", iter, recvErr)
			}
			if msgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id = $1`, iterRoom); msgs != 0 {
				t.Fatalf("R4-P1-1 VIOLATION: iter %d wrote %d room messages despite Receive error %v", iter, msgs, recvErr)
			}
		} else if recvRes.Status != "routed_room" {
			t.Fatalf("iter %d unexpected Receive status: %+v", iter, recvRes)
		}
	}
}

func mustSecretBox(t *testing.T) *secretbox.Box {
	t.Helper()
	box, err := secretbox.New(webhookTestKey())
	if err != nil {
		t.Fatal(err)
	}
	return box
}

// TestAutomationP2Round4OAuthReconcilePaginationAndListDenialFailClosed verifies R4-P1-2:
//   - Listing 403 permission denial, collection-level 404, and truncated pagination
//     MUST fail closed and block adapter.Revoke for both GitHub and Linear.
//   - Multi-page (>5 pages) webhook listings traverse completely, find page-7 orphan
//     hooks by callback_url, delete them BEFORE adapter.Revoke, and converge cleanly.
func TestAutomationP2Round4OAuthReconcilePaginationAndListDenialFailClosed(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, _ := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var opSeq atomic.Int32
	var mu sync.Mutex
	ghMode := "403"
	linMode := "forbidden"
	ghTargetCB := ""
	linTargetCB := ""
	deleteSeq := map[string]int32{}
	revokeSeq := map[string]int32{}

	_, _, extSvc := r4NewComposioWebhookHarness(t, env, aliceAccountID, func(w http.ResponseWriter, r *http.Request) {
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
				if strings.EqualFold(req.Method, http.MethodDelete) {
					parts := strings.Split(req.Endpoint, "/hooks/")
					hookID := parts[len(parts)-1]
					mu.Lock()
					deleteSeq["gh:"+hookID] = opSeq.Add(1)
					mu.Unlock()
					_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
					return
				}
				mu.Lock()
				mode := ghMode
				targetCB := ghTargetCB
				mu.Unlock()
				switch mode {
				case "403":
					_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusForbidden, "data": map[string]any{"message": "Forbidden"}})
					return
				case "404":
					_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusNotFound, "data": map[string]any{"message": "Not Found"}})
					return
				case "truncated":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status":  http.StatusOK,
						"headers": map[string]string{"Link": `<https://evil.example/bad?page=2>; rel="next"`},
						"data":    []map[string]any{{"id": 1, "active": true, "config": map[string]any{"url": "https://other.example/1"}}},
					})
					return
				case "7pages":
					parsed, _ := url.Parse(req.Endpoint)
					page, _ := strconv.Atoi(parsed.Query().Get("page"))
					headers := map[string]string{}
					var items []map[string]any
					if page < 7 {
						headers["Link"] = fmt.Sprintf(`<https://api.github.com/repos/acme/r4-p1-2/hooks?per_page=100&page=%d>; rel="next"`, page+1)
						items = []map[string]any{{
							"id": int64(8000 + page), "active": true,
							"config": map[string]any{"url": fmt.Sprintf("https://other.example/hooks/%d", page)},
						}}
					} else {
						headers["Link"] = `<https://api.github.com/repos/acme/r4-p1-2/hooks?per_page=100&page=6>; rel="prev"`
						items = []map[string]any{{
							"id": int64(940007), "active": true,
							"config": map[string]any{"url": targetCB},
						}}
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "headers": headers, "data": items})
					return
				}
			}

			// Linear GraphQL proxy calls.
			var gql struct {
				Query     string         `json:"query"`
				Variables map[string]any `json:"variables"`
			}
			_ = json.Unmarshal(req.Body, &gql)
			if strings.Contains(gql.Query, "webhookDelete") {
				id, _ := gql.Variables["id"].(string)
				mu.Lock()
				deleteSeq["lin:"+id] = opSeq.Add(1)
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data":   map[string]any{"data": map[string]any{"webhookDelete": map[string]any{"success": true}}},
				})
				return
			}
			mu.Lock()
			mode := linMode
			targetCB := linTargetCB
			mu.Unlock()
			switch mode {
			case "forbidden":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"errors": []any{map[string]any{"extensions": map[string]any{"code": "FORBIDDEN", "statusCode": 403}}},
					},
				})
				return
			case "truncated":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhooks": map[string]any{
								"nodes":    []any{map[string]any{"id": "lin_other_1", "url": "https://other.example/lin/1", "enabled": true}},
								"pageInfo": map[string]any{"hasNextPage": true, "endCursor": ""},
							},
						},
					},
				})
				return
			case "7pages":
				page := 1
				if after, ok := gql.Variables["after"].(string); ok && strings.HasPrefix(after, "cur_") {
					n, _ := strconv.Atoi(strings.TrimPrefix(after, "cur_"))
					page = n + 1
				}
				hasNext := page < 7
				endCursor := ""
				node := map[string]any{"id": fmt.Sprintf("lin_other_%d", page), "url": fmt.Sprintf("https://other.example/lin/%d", page), "enabled": true}
				if hasNext {
					endCursor = fmt.Sprintf("cur_%d", page)
				} else {
					node = map[string]any{"id": "lin_orphan_p7", "url": targetCB, "enabled": true}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": http.StatusOK,
					"data": map[string]any{
						"data": map[string]any{
							"webhooks": map[string]any{
								"nodes":    []any{node},
								"pageInfo": map[string]any{"hasNextPage": hasNext, "endCursor": endCursor},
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

	seedUncertain := func(connID, upID, provider, scope, epID, cbURL string) {
		t.Helper()
		r4SeedActiveConnection(t, env, aliceAccountID, connID, upID, provider, "u_"+provider, "alice-"+provider)
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, adapter, secret_ciphertext, enabled, managed, created_by_actor_id)
			VALUES ($1, $2, 'actor_acme_alice', 'Uncertain Staged', $3, '\x01'::bytea, false, true, 'actor_acme_alice')
		`, epID, acmeTenant, provider); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO managed_oauth_webhook_provisions (
				id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
				upstream_connection_id, webhook_endpoint_id, provider, target_scope, callback_url, status, expires_at
			) VALUES (
				$1, $2, 'actor_acme_alice', $3, 1, $4, $5, $6, $7, $8, 'uncertain', now() + interval '5 minutes'
			)
		`, "mwhp_"+provider+"_"+suffix, acmeTenant, connID, upID, epID, provider, scope, cbURL); err != nil {
			t.Fatal(err)
		}
		if _, err := extSvc.Disconnect(ctx, aliceAccountID, connID, 1); err != nil {
			t.Fatalf("Disconnect %s: %v", connID, err)
		}
	}

	ghConn, ghUp := "extconn_r4_gh_"+suffix, "ca_r4_gh_"+suffix
	ghEpID := "wh_00000000000000000000000000000401"
	ghTargetCB = "https://r4-teamhub.example.test/hooks/v1/" + ghEpID
	seedUncertain(ghConn, ghUp, "github", "acme/r4-p1-2", ghEpID, ghTargetCB)

	linConn, linUp := "extconn_r4_lin_"+suffix, "ca_r4_lin_"+suffix
	linEpID := "wh_00000000000000000000000000000402"
	linTargetCB = "https://r4-teamhub.example.test/hooks/v1/" + linEpID
	seedUncertain(linConn, linUp, "linear", "*", linEpID, linTargetCB)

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

	assertNotRevoked := func(label, upID, epID string) {
		t.Helper()
		time.Sleep(220 * time.Millisecond)
		mu.Lock()
		rev := revokeSeq[upID]
		mu.Unlock()
		if rev != 0 {
			t.Fatalf("R4-P1-2 VIOLATION (%s): adapter.Revoke ran despite list failure (seq=%d)", label, rev)
		}
		if cnt := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE webhook_endpoint_id = $1 AND status = 'uncertain'`, epID); cnt != 1 {
			t.Fatalf("R4-P1-2 VIOLATION (%s): uncertain provision prematurely settled (cnt=%d)", label, cnt)
		}
	}

	// Attempt 1: GitHub 403 + Linear FORBIDDEN must BOTH fail closed and NOT revoke!
	assertNotRevoked("github 403", ghUp, ghEpID)
	assertNotRevoked("linear forbidden", linUp, linEpID)

	// Attempt 2: GitHub collection 404 + Linear truncated pagination must BOTH fail closed!
	mu.Lock()
	ghMode = "404"
	linMode = "truncated"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, ghUp)
	r4WakeSnoozedCleanupJob(t, env, linUp)
	assertNotRevoked("github collection 404", ghUp, ghEpID)
	assertNotRevoked("linear truncated", linUp, linEpID)

	// Attempt 3: GitHub truncated Link header must fail closed!
	mu.Lock()
	ghMode = "truncated"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, ghUp)
	assertNotRevoked("github truncated", ghUp, ghEpID)

	// Attempt 4: Both return complete 7-page listings with orphan hooks on page 7 ->
	// BOTH must find & delete page-7 orphan hooks BEFORE calling adapter.Revoke!
	mu.Lock()
	ghMode = "7pages"
	linMode = "7pages"
	mu.Unlock()
	r4WakeSnoozedCleanupJob(t, env, ghUp)
	r4WakeSnoozedCleanupJob(t, env, linUp)

	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		done := revokeSeq[ghUp] > 0 && revokeSeq[linUp] > 0
		mu.Unlock()
		if done {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	mu.Lock()
	ghDel, ghRev := deleteSeq["gh:940007"], revokeSeq[ghUp]
	linDel, linRev := deleteSeq["lin:lin_orphan_p7"], revokeSeq[linUp]
	mu.Unlock()
	if ghDel == 0 || ghRev == 0 || ghDel >= ghRev {
		t.Fatalf("R4-P1-2 VIOLATION (GitHub 7-page): ghDel=%d ghRev=%d, want 0 < ghDel < ghRev", ghDel, ghRev)
	}
	if linDel == 0 || linRev == 0 || linDel >= linRev {
		t.Fatalf("R4-P1-2 VIOLATION (Linear 7-page): linDel=%d linRev=%d, want 0 < linDel < linRev", linDel, linRev)
	}
	if rem := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE id IN ($1, $2)`, ghEpID, linEpID); rem != 0 {
		t.Fatalf("expected reconciled staged endpoints removed, remaining=%d", rem)
	}
}

// TestAutomationP2Round4CleanupHandoffFailurePreservesProvisionAndConverges verifies R4-P1-3:
// When both activateManagedWebhook and cleanup handoff persistence fail after remote
// webhook creation, EnsureManagedOAuthWebhook MUST NOT delete the staged disabled
// webhook_endpoints row (which would cascade-delete the managed_oauth_webhook_provisions
// ledger row via 01016:460 ON DELETE CASCADE). Once DB recovers, Disconnect cleanup
// reconciles the remote orphan hook by callback_url BEFORE adapter.Revoke and cleans up.
func TestAutomationP2Round4CleanupHandoffFailurePreservesProvisionAndConverges(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, _ := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var opSeq atomic.Int32
	var mu sync.Mutex
	createdHooks := map[string]string{}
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
			switch {
			case strings.EqualFold(req.Method, http.MethodPost) && strings.HasSuffix(req.Endpoint, "/hooks"):
				var createBody struct {
					Config struct {
						URL string `json:"url"`
					} `json:"config"`
				}
				_ = json.Unmarshal(req.Body, &createBody)
				mu.Lock()
				createdHooks["943001"] = createBody.Config.URL
				mu.Unlock()
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":943001,"active":true,"events":["pull_request"]}}`))
				return
			case strings.EqualFold(req.Method, http.MethodGet) && strings.Contains(req.Endpoint, "/hooks?"):
				mu.Lock()
				list := make([]map[string]any, 0, len(createdHooks))
				for idStr, cb := range createdHooks {
					idNum, _ := strconv.ParseInt(idStr, 10, 64)
					list = append(list, map[string]any{
						"id": idNum, "active": true, "events": []string{"pull_request"},
						"config": map[string]any{"url": cb},
					})
				}
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{"status": http.StatusOK, "data": list})
				return
			case strings.EqualFold(req.Method, http.MethodDelete) && strings.Contains(req.Endpoint, "/hooks/"):
				parts := strings.Split(req.Endpoint, "/hooks/")
				hookID := parts[len(parts)-1]
				mu.Lock()
				delete(createdHooks, hookID)
				deleteSeq[hookID] = opSeq.Add(1)
				mu.Unlock()
				_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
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

	connID := "extconn_r4_handoff_" + suffix
	upID := "ca_r4_handoff_" + suffix
	r4SeedActiveConnection(t, env, aliceAccountID, connID, upID, "github", "gh_r4_handoff", "alice-r4-handoff")

	// Inject deterministic DB persistence failures on BOTH managed_oauth_webhooks
	// (causing activateManagedWebhook saveErr) AND managed_oauth_webhook_cleanups
	// (causing enqueueAndAttemptRemoteCleanup handoff failure) inside this isolated DB.
	if _, err := env.pool.Exec(ctx, `
		CREATE OR REPLACE FUNCTION r4_inject_handoff_failure() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'simulated persistence failure';
		END;
		$$;
		CREATE TRIGGER trg_r4_fail_mwh BEFORE INSERT ON public.managed_oauth_webhooks
			FOR EACH ROW EXECUTE FUNCTION r4_inject_handoff_failure();
		CREATE TRIGGER trg_r4_fail_mwhc BEFORE INSERT ON public.managed_oauth_webhook_cleanups
			FOR EACH ROW EXECUTE FUNCTION r4_inject_handoff_failure();
	`); err != nil {
		t.Fatalf("install fault-injection triggers: %v", err)
	}

	prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/r4-p1-3-fail",
	})
	if prov.Status != webhook.ProvisionStatusManualRequired {
		t.Fatalf("expected manual_required on activation+handoff failure, got %+v", prov)
	}

	// INVARIANT: Staged disabled endpoint MUST still exist and provision ledger MUST
	// survive (NOT cascade-deleted by 01016:460 ON DELETE CASCADE)!
	var provID, stagedEpID, provStatus, provCB string
	if err := env.pool.QueryRow(ctx, `
		SELECT id, webhook_endpoint_id, status, callback_url
		FROM managed_oauth_webhook_provisions
		WHERE external_connection_id = $1
	`, connID).Scan(&provID, &stagedEpID, &provStatus, &provCB); err != nil {
		t.Fatalf("R4-P1-3 VIOLATION: provision ledger row was lost/cascade-deleted after handoff failure: %v", err)
	}
	if provStatus != "uncertain" {
		t.Fatalf("R4-P1-3: expected uncertain provision status after handoff failure, got %q", provStatus)
	}
	if epCnt := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE id = $1 AND enabled = false AND managed = true`, stagedEpID); epCnt != 1 {
		t.Fatalf("R4-P1-3 VIOLATION: disabled staged endpoint %s missing (count=%d)", stagedEpID, epCnt)
	}
	if cleanCnt := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_cleanups WHERE upstream_connection_id = $1`, upID); cleanCnt != 0 {
		t.Fatalf("expected 0 committed cleanups while trigger active, got %d", cleanCnt)
	}
	// SQL guard check: DeleteStagedDisabledManagedWebhookEndpoint MUST refuse to delete
	// while an in_flight/uncertain provision row references the endpoint.
	deletedRows, err := store.New(env.pool).DeleteStagedDisabledManagedWebhookEndpoint(ctx, stagedEpID)
	if err != nil {
		t.Fatal(err)
	}
	if deletedRows != 0 {
		t.Fatalf("R4-P1-3 VIOLATION: DeleteStagedDisabledManagedWebhookEndpoint deleted %d rows while provision %s was uncertain", deletedRows, provID)
	}

	// Remove fault-injection triggers (transient DB outage recovered) and run Disconnect.
	if _, err := env.pool.Exec(ctx, `
		DROP TRIGGER trg_r4_fail_mwh ON public.managed_oauth_webhooks;
		DROP TRIGGER trg_r4_fail_mwhc ON public.managed_oauth_webhook_cleanups;
		DROP FUNCTION r4_inject_handoff_failure();
	`); err != nil {
		t.Fatalf("drop fault-injection triggers: %v", err)
	}
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, connID, 1); err != nil {
		t.Fatalf("Disconnect after recovery: %v", err)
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

	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		rev := revokeSeq[upID]
		mu.Unlock()
		if rev > 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	mu.Lock()
	delSeq, revSeq := deleteSeq["943001"], revokeSeq[upID]
	mu.Unlock()
	if delSeq == 0 || revSeq == 0 || delSeq >= revSeq {
		t.Fatalf("R4-P1-3 VIOLATION: expected remote orphan hook 943001 deleted BEFORE adapter.Revoke (del=%d rev=%d)", delSeq, revSeq)
	}
	if rem := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE id = $1`, stagedEpID); rem != 0 {
		t.Fatalf("expected staged endpoint %s cleaned up after convergence, remaining=%d", stagedEpID, rem)
	}
	if rem := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE external_connection_id = $1`, connID); rem != 0 {
		t.Fatalf("expected provision row cleaned up after convergence, remaining=%d", rem)
	}
}

// TestAutomationP2Round4DisabledBoundedRRuleRevalidatedOnEnableAndUpdate verifies R4-P2-2:
// Creating FREQ=HOURLY;BYMINUTE=0,5;COUNT=2 disabled at 00:02 succeeds (00:05 & 01:00 = 55m),
// but enabling or updating it at 00:06 (when remaining 2 fires would become 01:00 & 01:05 = 5m)
// is rejected with ErrRRuleInvalid, while enabling at 01:02 (01:05 & 02:00 = 55m) or updating
// an already-once-fired routine (remaining COUNT = 1 at 01:00) succeeds cleanly.
func TestAutomationP2Round4DisabledBoundedRRuleRevalidatedOnEnableAndUpdate(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R4 RRULE Anchor "+suffix, "r4-rrule-"+suffix)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	aliceCaller := reminder.HumanCaller(aliceAccountID)

	remSvc := reminder.New(env.pool)
	var clockMu sync.Mutex
	curTime := time.Date(2026, time.May, 1, 0, 2, 0, 0, time.UTC)
	remSvc.SetClock(func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	})
	setClock := func(ts time.Time) {
		clockMu.Lock()
		curTime = ts
		clockMu.Unlock()
	}

	disabled := false
	enabled := true
	rruleExpr := "FREQ=HOURLY;BYMINUTE=0,5;COUNT=2"

	// 1. At 00:02: create disabled bounded RRULE -> valid (00:05 & 01:00 = 55m).
	created, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "R4 Disabled Bounded " + suffix,
		Instruction: "Check bounded cadence",
		Enabled:     &disabled,
		Cadence: reminder.Cadence{
			Kind:     "rrule",
			Timezone: "UTC",
			RRule:    rruleExpr,
		},
	})
	if err != nil {
		t.Fatalf("create disabled bounded RRULE at 00:02: %v", err)
	}
	if created.Value.Enabled || created.Value.NextRunAt != nil || created.Value.Cadence.RRuleDTStart == nil {
		t.Fatalf("unexpected disabled created routine: %+v", created.Value)
	}
	anchor0002 := *created.Value.Cadence.RRuleDTStart

	// 2. Advance clock to 00:06: remaining 2 fires would be 01:00 & 01:05 (5m < 10m).
	// Every enable/update path preserving or re-anchoring this illegal <10m spacing MUST fail!
	setClock(time.Date(2026, time.May, 1, 0, 6, 0, 0, time.UTC))

	if _, err := remSvc.Update(ctx, aliceCaller, created.Value.ID, "", nil, reminder.UpdateInput{
		Enabled: &enabled,
	}); !errors.Is(err, reminder.ErrRRuleInvalid) {
		t.Fatalf("R4-P2-2 VIOLATION: enable at 00:06 err=%v, want ErrRRuleInvalid", err)
	}
	if _, err := remSvc.Update(ctx, aliceCaller, created.Value.ID, "", nil, reminder.UpdateInput{
		Enabled: &enabled,
		Cadence: &reminder.Cadence{Kind: "rrule", Timezone: "UTC", RRule: rruleExpr},
	}); !errors.Is(err, reminder.ErrRRuleInvalid) {
		t.Fatalf("R4-P2-2 VIOLATION: update(same rrule, no dtstart, enable) at 00:06 err=%v, want ErrRRuleInvalid", err)
	}
	if _, err := remSvc.Update(ctx, aliceCaller, created.Value.ID, "", nil, reminder.UpdateInput{
		Enabled: &enabled,
		Cadence: &reminder.Cadence{Kind: "rrule", Timezone: "UTC", RRule: rruleExpr, RRuleDTStart: &anchor0002},
	}); !errors.Is(err, reminder.ErrRRuleInvalid) {
		t.Fatalf("R4-P2-2 VIOLATION: update(same rrule, explicit 00:02 dtstart, enable) at 00:06 err=%v, want ErrRRuleInvalid", err)
	}
	if _, err := remSvc.Update(ctx, aliceCaller, created.Value.ID, "", nil, reminder.UpdateInput{
		Cadence: &reminder.Cadence{Kind: "rrule", Timezone: "UTC", RRule: rruleExpr},
	}); !errors.Is(err, reminder.ErrRRuleInvalid) {
		t.Fatalf("R4-P2-2 VIOLATION: update(same rrule while disabled) at 00:06 err=%v, want ErrRRuleInvalid", err)
	}

	// Verify DB row remained disabled with NULL next_run_at after rejected updates.
	var dbEnabled bool
	var dbNext *time.Time
	if err := env.pool.QueryRow(ctx, `SELECT enabled, next_run_at FROM room_reminders WHERE id = $1`, created.Value.ID).Scan(&dbEnabled, &dbNext); err != nil {
		t.Fatal(err)
	}
	if dbEnabled || dbNext != nil {
		t.Fatalf("R4-P2-2 VIOLATION: rejected routine mutated DB state enabled=%v next_run_at=%v", dbEnabled, dbNext)
	}

	// Updating to a legal >=10m RRULE at 00:06 succeeds cleanly (next run 00:15Z, then 01:00Z = 45m).
	fixed, err := remSvc.Update(ctx, aliceCaller, created.Value.ID, "", nil, reminder.UpdateInput{
		Enabled: &enabled,
		Cadence: &reminder.Cadence{Kind: "rrule", Timezone: "UTC", RRule: "FREQ=HOURLY;BYMINUTE=0,15;COUNT=2"},
	})
	if err != nil {
		t.Fatalf("update to valid BYMINUTE=0,15 at 00:06: %v", err)
	}
	if !fixed.Value.Enabled || fixed.Value.NextRunAt == nil || fixed.Value.NextRunAt.UTC().Format(time.RFC3339) != "2026-05-01T00:15:00Z" {
		t.Fatalf("unexpected fixed routine: %+v", fixed.Value)
	}

	// 3. Create a second disabled routine at 00:02 and enable at 01:02 (remaining 2 fires
	//    are 01:05 & 02:00 = 55m >= 10m) -> MUST succeed!
	setClock(time.Date(2026, time.May, 1, 0, 2, 0, 0, time.UTC))
	second, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "R4 Disabled Enable At 0102 " + suffix,
		Instruction: "Enable at valid window",
		Enabled:     &disabled,
		Cadence:     reminder.Cadence{Kind: "rrule", Timezone: "UTC", RRule: rruleExpr},
	})
	if err != nil {
		t.Fatalf("create second disabled routine at 00:02: %v", err)
	}
	setClock(time.Date(2026, time.May, 1, 1, 2, 0, 0, time.UTC))
	enabledAt0102, err := remSvc.Update(ctx, aliceCaller, second.Value.ID, "", nil, reminder.UpdateInput{
		Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("enable at 01:02 failed unexpectedly: %v", err)
	}
	if enabledAt0102.Value.NextRunAt == nil || enabledAt0102.Value.NextRunAt.UTC().Format(time.RFC3339) != "2026-05-01T01:05:00Z" {
		t.Fatalf("enable at 01:02 next_run_at = %v, want 2026-05-01T01:05:00Z", enabledAt0102.Value.NextRunAt)
	}

	// 4. Create an enabled routine at 00:02, simulate 1st fire at 00:05 (rrule_fire_count=1),
	//    pause at 00:05:30, then at 00:06 re-enable AND update with same cadence (no dtstart):
	//    only 1 fire remains (01:00) so BOTH MUST succeed without false rejection!
	setClock(time.Date(2026, time.May, 1, 0, 2, 0, 0, time.UTC))
	third, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "R4 Once Fired " + suffix,
		Instruction: "One remaining fire",
		Enabled:     &enabled,
		Cadence:     reminder.Cadence{Kind: "rrule", Timezone: "UTC", RRule: rruleExpr},
	})
	if err != nil {
		t.Fatalf("create third enabled routine at 00:02: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE room_reminders SET rrule_fire_count = 1, enabled = false, next_run_at = NULL WHERE id = $1`, third.Value.ID); err != nil {
		t.Fatal(err)
	}
	setClock(time.Date(2026, time.May, 1, 0, 6, 0, 0, time.UTC))
	newName := "R4 Once Fired Resumed " + suffix
	resumed, err := remSvc.Update(ctx, aliceCaller, third.Value.ID, "", nil, reminder.UpdateInput{
		Name:    &newName,
		Enabled: &enabled,
		Cadence: &reminder.Cadence{Kind: "rrule", Timezone: "UTC", RRule: rruleExpr},
	})
	if err != nil {
		t.Fatalf("R4-P2-2 VIOLATION: resume/update with 1 remaining fire at 00:06 failed: %v", err)
	}
	if resumed.Value.Cadence.RRuleFireCount != 1 || resumed.Value.NextRunAt == nil || resumed.Value.NextRunAt.UTC().Format(time.RFC3339) != "2026-05-01T01:00:00Z" {
		t.Fatalf("unexpected resumed once-fired routine: %+v", resumed.Value)
	}
}

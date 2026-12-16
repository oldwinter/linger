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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// TestAutomationP2Round2OnceWaitWatchPROwnerIsolationAndCollabDisconnectCancel verifies:
//   - R2-P1-6: once_wait and watch-pr reject unverified / ExternalNonOwner callers
//     (never creating empty-owner rows or provisioning webhooks) and enforce exact
//     event_owner_actor_id matching so another Room member's webhook events cannot
//     trigger Alice's once_wait or watch-pr routines.
//   - R2-P1-7: Event-triggered routine_runs fired directly into a collaboration
//     (group) Room persist webhook_endpoint_id and are canceled on OAuth Disconnect
//     even though no proactive_pending_wakes row exists.
func TestAutomationP2Round2OnceWaitWatchPROwnerIsolationAndCollabDisconnectCancel(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R2 Owner & Collab "+suffix, "r2-own-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add Bob to Room: %d %s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent to Room: %d %s", status, body)
	}
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	remSvc := reminder.New(env.pool)

	// R2-P1-6a: Reject ExternalNonOwner creating once_wait or watch-pr.
	deadline := time.Now().UTC().Add(2 * time.Hour).Truncate(time.Second)
	nonOwnerCaller := reminder.AgentCaller(reminder.Authority{
		TenantID:         acmeTenant,
		RoomID:           roomID,
		ActorID:          "actor_acme_official",
		ExternalNonOwner: true,
	})
	if _, err := remSvc.Create(ctx, nonOwnerCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "Blocked NonOwner Wait " + suffix,
		Instruction: "Must fail",
		Cadence: reminder.Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: "github",
			WaitEventKey:    "acme/r2-iso#42",
			WaitEventKinds:  []string{"pr_merged"},
		},
	}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R2-P1-6 VIOLATION: ExternalNonOwner once_wait Create = %v, want ErrForbidden", err)
	}
	if _, err := remSvc.UpsertWatchPR(ctx, nonOwnerCaller, roomID, "", nil, reminder.WatchPRUpsertInput{
		PR: "acme/r2-iso#99",
	}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("R2-P1-6 VIOLATION: ExternalNonOwner watch-pr UpsertWatchPR = %v, want ErrForbidden", err)
	}

	// R2-P1-6b: Alice creates once_wait + watch-pr in shared Room with Bob.
	aliceCaller := reminder.HumanCaller(aliceAccountID)
	waitRes, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "Alice Wait PR42 " + suffix,
		Instruction: "Celebrate PR 42 merge",
		Cadence: reminder.Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: "github",
			WaitEventKey:    "acme/r2-iso#42",
			WaitEventKinds:  []string{"pr_merged"},
		},
	})
	if err != nil {
		t.Fatalf("Alice create once_wait: %v", err)
	}
	if waitRes.Value.EventOwnerActorID != "actor_acme_alice" {
		t.Fatalf("R2-P1-6 VIOLATION: once_wait event_owner_actor_id = %q, want actor_acme_alice", waitRes.Value.EventOwnerActorID)
	}

	watchRes, err := remSvc.UpsertWatchPR(ctx, aliceCaller, roomID, "", nil, reminder.WatchPRUpsertInput{
		PR: "acme/r2-iso#99",
	})
	if err != nil {
		t.Fatalf("Alice create watch-pr: %v", err)
	}
	if watchRes.Value.EventOwnerActorID != "actor_acme_alice" {
		t.Fatalf("R2-P1-6 VIOLATION: watch-pr event_owner_actor_id = %q, want actor_acme_alice", watchRes.Value.EventOwnerActorID)
	}

	// Bob's webhook event MUST NOT trigger Alice's once_wait or watch-pr.
	bobWaitRes, err := remSvc.TriggerOnceWaitDetailed(ctx, reminder.OnceWaitEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_bob",
		Source:       "github",
		Key:          "acme/r2-iso#42",
		EventKind:    "pr_merged",
		Summary:      "Bob spoofed PR 42",
	})
	if err != nil {
		t.Fatalf("Bob TriggerOnceWaitDetailed (once_wait): %v", err)
	}
	if len(bobWaitRes.Triggered) != 0 {
		t.Fatalf("R2-P1-6 VIOLATION: Bob triggered Alice's once_wait: %+v", bobWaitRes)
	}

	bobWatchRes, err := remSvc.TriggerOnceWaitDetailed(ctx, reminder.OnceWaitEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_bob",
		Source:       "github",
		Key:          "acme/r2-iso#99",
		EventKind:    "pr_merged",
		Summary:      "Bob spoofed PR 99",
	})
	if err != nil {
		t.Fatalf("Bob TriggerOnceWaitDetailed (watch-pr): %v", err)
	}
	if len(bobWatchRes.Triggered) != 0 {
		t.Fatalf("R2-P1-6 VIOLATION: Bob triggered Alice's watch-pr: %+v", bobWatchRes)
	}

	// Alice's own webhook events MUST trigger both cleanly.
	aliceWaitRes, err := remSvc.TriggerOnceWaitDetailed(ctx, reminder.OnceWaitEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		Source:       "github",
		Key:          "acme/r2-iso#42",
		EventKind:    "pr_merged",
		Summary:      "Alice PR 42 merged",
	})
	if err != nil {
		t.Fatalf("Alice TriggerOnceWaitDetailed (once_wait): %v", err)
	}
	if len(aliceWaitRes.Triggered) != 1 || aliceWaitRes.Triggered[0].RoutineID != waitRes.Value.ID {
		t.Fatalf("expected Alice's once_wait to fire once, got %+v", aliceWaitRes.Triggered)
	}

	aliceWatchRes, err := remSvc.TriggerOnceWaitDetailed(ctx, reminder.OnceWaitEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		Source:       "github",
		Key:          "acme/r2-iso#99",
		EventKind:    "pr_merged",
		Summary:      "Alice PR 99 merged",
	})
	if err != nil {
		t.Fatalf("Alice TriggerOnceWaitDetailed (watch-pr): %v", err)
	}
	if len(aliceWatchRes.Triggered) != 1 || aliceWatchRes.Triggered[0].RoutineID != watchRes.Value.ID {
		t.Fatalf("expected Alice's watch-pr to fire once, got %+v", aliceWatchRes.Triggered)
	}

	// --- R2-P1-7: Direct-to-collaboration-Room event_listener Run canceled on Disconnect ---
	fakeComposio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var body struct {
				Endpoint string `json:"endpoint"`
				Method   string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.EqualFold(body.Method, http.MethodPost) && strings.HasSuffix(body.Endpoint, "/hooks") {
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":901777,"active":true,"events":["pull_request"]}}`))
				return
			}
			if strings.EqualFold(body.Method, http.MethodDelete) {
				_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
				return
			}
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

	ghConnID := "extconn_r2_p17_" + suffix
	ghUpstreamID := "ca_r2_p17_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, 'github', 'ac_gh')
	`, ghUpstreamID, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, 'github', $3, 'gh_alice_p17', 'alice-gh-p17', 'active', 1)
	`, ghConnID, aliceAccountID, ghUpstreamID); err != nil {
		t.Fatal(err)
	}

	prov := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/r2-collab-repo",
	})
	if prov.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision managed webhook: %+v", prov)
	}
	var managedWhID string
	if err := env.pool.QueryRow(ctx, `SELECT webhook_endpoint_id FROM managed_oauth_webhooks WHERE external_connection_id = $1`, ghConnID).Scan(&managedWhID); err != nil {
		t.Fatal(err)
	}

	// Create an event_listener in the collaboration Room (direct message firing, NO proactive_pending_wakes).
	mentionOfficial := "actor_acme_official"
	listenerRes, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:           "Collab Direct Listener " + suffix,
		Instruction:    "Review PR in collab room",
		MentionActorID: &mentionOfficial,
		Cadence: reminder.Cadence{
			Kind:     "event_listener",
			Timezone: "UTC",
			EventRules: []reminder.EventRule{{
				Source: "github",
				Event:  "pr_opened",
				In:     []string{"acme/r2-collab-repo"},
			}},
		},
	})
	if err != nil {
		t.Fatalf("create collab event_listener: %v", err)
	}

	triggered, err := remSvc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:          acmeTenant,
		OwnerActorID:      "actor_acme_alice",
		WebhookEndpointID: managedWhID,
		EventID:           "evt_r2_p17_" + suffix,
		Source:            "github",
		Event:             "pr_opened",
		Scope:             "acme/r2-collab-repo",
		Subject:           "acme/r2-collab-repo#17",
		Summary:           "PR #17 opened",
		ActorKind:         "human",
		ActorID:           "gh_teammate_99",
	})
	if err != nil {
		t.Fatalf("TriggerEventListeners: %v", err)
	}
	if len(triggered) != 1 || triggered[0].RoutineID != listenerRes.Value.ID {
		t.Fatalf("expected 1 triggered collab listener, got %+v", triggered)
	}

	var collabRunID, collabRunStatus, collabRunMsgID string
	var persistedWhID *string
	if err := env.pool.QueryRow(ctx, `
		SELECT id, status, coalesce(message_id, ''), webhook_endpoint_id
		FROM routine_runs
		WHERE routine_id = $1
		ORDER BY created_at DESC LIMIT 1
	`, listenerRes.Value.ID).Scan(&collabRunID, &collabRunStatus, &collabRunMsgID, &persistedWhID); err != nil {
		t.Fatalf("load collab routine_run: %v", err)
	}
	if collabRunStatus != "running" {
		t.Fatalf("collab run status = %q, want running", collabRunStatus)
	}
	if persistedWhID == nil || *persistedWhID != managedWhID {
		t.Fatalf("R2-P1-7 VIOLATION: routine_runs.webhook_endpoint_id = %v, want %q", persistedWhID, managedWhID)
	}
	if wakeCount := countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE routine_run_id = '`+collabRunID+`'`); wakeCount != 0 {
		t.Fatalf("expected 0 proactive_pending_wakes for direct collaboration Room run, got %d", wakeCount)
	}

	// Disconnect must cancel the direct collaboration Room routine_run and record message cancellation.
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, ghConnID, 1); err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id = $1`, collabRunID).Scan(&collabRunStatus); err != nil {
		t.Fatal(err)
	}
	if collabRunStatus != "canceled" {
		t.Fatalf("R2-P1-7 VIOLATION: direct collaboration Room routine_run status after Disconnect = %q, want canceled", collabRunStatus)
	}
	if collabRunMsgID != "" {
		if cancelCount := countRows(t, env, `SELECT count(*) FROM room_agent_message_cancellations WHERE message_id = '`+collabRunMsgID+`'`); cancelCount == 0 {
			t.Fatalf("R2-P1-7 VIOLATION: expected room_agent_message_cancellations row for message %s", collabRunMsgID)
		}
	}
}

// TestAutomationP2Round2InflightProvisionRevokeBarrierAndReauthCleanup verifies:
//   - R2-P1-8: An in-flight OAuth webhook provision row blocks the Disconnect
//     cleanup worker from calling adapter.Revoke until the late remote create
//     settles and its remote webhook ID is deleted before token revocation.
//   - R2-P1-9: Re-authorizing an expired connection retires old-revision managed
//     webhooks and durably queues remote hook deletion; when the expired outgoing
//     upstream fails auth (401), cleanup falls back to the active reauthorized
//     upstream so 0 orphaned remote hooks remain.
func TestAutomationP2Round2InflightProvisionRevokeBarrierAndReauthCleanup(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, _ := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var opSeq atomic.Int32
	var remoteDeleteSeq atomic.Int32
	var revokeSeq atomic.Int32
	var hookSeq atomic.Int32

	var gateMu sync.Mutex
	var createEntered chan struct{}
	var createRelease chan struct{}
	var rejectDeleteUpstream string
	var fallbackDeleteHits atomic.Int32
	var lastDeleteUpstream atomic.Value

	fakeComposio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/connected_accounts/") {
			_, _ = w.Write([]byte(`{"id":"ca_ok","status":"ACTIVE","user_id":"test:` + aliceAccountID + `","toolkit":{"slug":"github"},"auth_config":{"id":"ac_gh"}}`))
			return
		}
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var body struct {
				ConnectedAccountID string `json:"connected_account_id"`
				Endpoint           string `json:"endpoint"`
				Method             string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.EqualFold(body.Method, http.MethodGet) && body.Endpoint == "/user" {
				_, _ = w.Write([]byte(`{"status":200,"data":{"id":4242,"login":"alice-r2","name":"Alice R2"}}`))
				return
			}
			if strings.EqualFold(body.Method, http.MethodPost) && strings.HasSuffix(body.Endpoint, "/hooks") {
				gateMu.Lock()
				entered, release := createEntered, createRelease
				gateMu.Unlock()
				if entered != nil && release != nil {
					close(entered)
					<-release
				}
				id := 880000 + hookSeq.Add(1)
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":` + strconv.FormatInt(int64(id), 10) + `,"active":true,"events":["pull_request"]}}`))
				return
			}
			if strings.EqualFold(body.Method, http.MethodDelete) && strings.Contains(body.Endpoint, "/hooks/") {
				gateMu.Lock()
				reject := rejectDeleteUpstream
				gateMu.Unlock()
				if reject != "" && body.ConnectedAccountID == reject {
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"error":{"message":"expired token"}}`))
					return
				}
				if reject != "" && body.ConnectedAccountID != reject {
					fallbackDeleteHits.Add(1)
				}
				lastDeleteUpstream.Store(body.ConnectedAccountID)
				remoteDeleteSeq.Store(opSeq.Add(1))
				_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
				return
			}
		}
		if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/connected_accounts/") {
			revokeSeq.Store(opSeq.Add(1))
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

	// --- Part A (R2-P1-8): Cleanup worker MUST wait on in_flight provision before adapter.Revoke ---
	connP18 := "extconn_r2_p18_" + suffix
	upP18 := "ca_r2_p18_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, 'github', 'ac_gh')
	`, upP18, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, 'github', $3, '4242', 'alice-r2', 'active', 1)
	`, connP18, aliceAccountID, upP18); err != nil {
		t.Fatal(err)
	}

	entered := make(chan struct{})
	release := make(chan struct{})
	gateMu.Lock()
	createEntered = entered
	createRelease = release
	gateMu.Unlock()

	var wg sync.WaitGroup
	var provSummary webhook.ProvisioningSummary
	wg.Add(1)
	go func() {
		defer wg.Done()
		provSummary = whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
			TenantID:       acmeTenant,
			OwnerActorID:   "actor_acme_alice",
			OwnerAccountID: aliceAccountID,
			Provider:       "github",
			TargetScope:    "acme/r2-inflight-repo",
		})
	}()

	// Wait until remote create HTTP is mid-flight, verify durable in_flight row exists.
	<-entered
	if inflight := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE external_connection_id = '`+connP18+`' AND status = 'in_flight'`); inflight != 1 {
		close(release)
		wg.Wait()
		t.Fatalf("R2-P1-8 VIOLATION: expected 1 in_flight provision ledger row during HTTP create, got %d", inflight)
	}

	// Disconnect AND start River cleanup worker while HTTP create is STILL blocked!
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, connP18, 1); err != nil {
		close(release)
		wg.Wait()
		t.Fatalf("Disconnect during in-flight provision: %v", err)
	}
	workers := river.NewWorkers()
	externalsource.AddJobWorkers(workers, extSvc, nil)
	riverClient, err := jobs.NewClient(env.pool, jobs.Options{Workers: workers, PollInterval: riverTestPollInterval, TestOnly: true})
	if err != nil {
		close(release)
		wg.Wait()
		t.Fatal(err)
	}
	if err := riverClient.Start(ctx); err != nil {
		close(release)
		wg.Wait()
		t.Fatal(err)
	}

	// Give the worker ample time to pick up CleanupArgs and verify it DOES NOT revoke prematurely.
	time.Sleep(350 * time.Millisecond)
	if revokeSeq.Load() != 0 {
		close(release)
		wg.Wait()
		_ = riverClient.Stop(context.Background())
		t.Fatalf("R2-P1-8 VIOLATION: cleanup worker revoked upstream token while provision was still in_flight (revokeSeq=%d)", revokeSeq.Load())
	}

	// Now unblock remote create HTTP -> activation aborts provision + queues cleanup atomically,
	// then cleanup worker deletes remote hook BEFORE revoking the token!
	close(release)
	wg.Wait()
	gateMu.Lock()
	createEntered = nil
	createRelease = nil
	gateMu.Unlock()

	deadlineP18 := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadlineP18) {
		if revokeSeq.Load() > 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	_ = riverClient.Stop(context.Background())

	if provSummary.Status == webhook.ProvisionStatusActive {
		t.Fatalf("R2-P1-8 VIOLATION: provision racing with disconnect returned active: %+v", provSummary)
	}
	if remoteDeleteSeq.Load() == 0 || revokeSeq.Load() == 0 {
		t.Fatalf("R2-P1-8: cleanup worker did not complete remoteDeleteSeq=%d revokeSeq=%d", remoteDeleteSeq.Load(), revokeSeq.Load())
	}
	if remoteDeleteSeq.Load() >= revokeSeq.Load() {
		t.Fatalf("R2-P1-8 VIOLATION: remote hook delete (%d) must happen BEFORE upstream revoke (%d)", remoteDeleteSeq.Load(), revokeSeq.Load())
	}
	if remaining := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_provisions WHERE external_connection_id = '`+connP18+`' AND status = 'in_flight'`); remaining != 0 {
		t.Fatalf("expected 0 remaining in_flight provisions, got %d", remaining)
	}

	// --- Part B (R2-P1-9): Re-authorization retires old managed webhook + falls back to active upstream ---
	connP19 := "extconn_r2_p19_" + suffix
	upV1 := "ca_r2_p19_v1_" + suffix
	upV2 := "ca_r2_p19_v2_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES
		  ($1, $3, $4, 'github', 'ac_gh'),
		  ($2, $3, $4, 'github', 'ac_gh')
	`, upV1, upV2, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_principal_key, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, 'github', $3, 'github:4242', '4242', 'alice-r2', 'active', 1)
	`, connP19, aliceAccountID, upV1); err != nil {
		t.Fatal(err)
	}

	provV1 := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/r2-reauth-repo",
	})
	if provV1.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision rev 1 hook = %+v, want active", provV1)
	}
	var oldHookID string
	if err := env.pool.QueryRow(ctx, `SELECT remote_webhook_id FROM managed_oauth_webhooks WHERE external_connection_id = $1`, connP19).Scan(&oldHookID); err != nil {
		t.Fatal(err)
	}

	// Mark rev 1 expired with pending reauthorization candidate upV2, and make upV1 fail DELETE with 401.
	remoteDeleteSeq.Store(0)
	revokeSeq.Store(0)
	fallbackDeleteHits.Store(0)
	gateMu.Lock()
	rejectDeleteUpstream = upV1
	gateMu.Unlock()

	if _, err := env.pool.Exec(ctx, `
		UPDATE external_connections
		SET status = 'expired',
		    reauthorization_upstream_id = $2,
		    reauthorization_connect_url = 'https://connect.example.test/reauth',
		    reauthorization_connect_expires_at = now() + interval '10 minutes'
		WHERE id = $1
	`, connP19, upV2); err != nil {
		t.Fatal(err)
	}

	workers2 := river.NewWorkers()
	externalsource.AddJobWorkers(workers2, extSvc, nil)
	riverClient2, err := jobs.NewClient(env.pool, jobs.Options{Workers: workers2, PollInterval: riverTestPollInterval, TestOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := riverClient2.Insert(ctx, externalsource.ReauthorizationArgs{ConnectionID: connP19}, nil); err != nil {
		t.Fatal(err)
	}
	if err := riverClient2.Start(ctx); err != nil {
		t.Fatal(err)
	}
	deadlineP19 := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadlineP19) {
		if revokeSeq.Load() > 0 && fallbackDeleteHits.Load() > 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	_ = riverClient2.Stop(context.Background())

	var revAfterReauth int64
	var curUpstream string
	if err := env.pool.QueryRow(ctx, `SELECT revision, upstream_connection_id FROM external_connections WHERE id = $1`, connP19).Scan(&revAfterReauth, &curUpstream); err != nil {
		t.Fatal(err)
	}
	if revAfterReauth != 2 || curUpstream != upV2 {
		t.Fatalf("expected reauth to advance to rev=2 upstream=%s, got rev=%d upstream=%s", upV2, revAfterReauth, curUpstream)
	}
	if oldHooksLeft := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhooks WHERE external_connection_id = '`+connP19+`' AND connection_revision = 1`); oldHooksLeft != 0 {
		t.Fatalf("R2-P1-9 VIOLATION: %d old rev-1 managed_oauth_webhooks remained after reauthorization", oldHooksLeft)
	}
	if fallbackDeleteHits.Load() == 0 {
		t.Fatal("R2-P1-9 VIOLATION: old remote hook was not deleted via active reauthorized upstream fallback when expired upV1 returned 401")
	}
	if gotUp, _ := lastDeleteUpstream.Load().(string); gotUp != upV2 {
		t.Fatalf("expected fallback delete upstream %q, got %q", upV2, gotUp)
	}
	if completedCleanups := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_cleanups WHERE external_connection_id = '`+connP19+`' AND remote_webhook_id = '`+oldHookID+`' AND status = 'completed'`); completedCleanups != 1 {
		t.Fatalf("R2-P1-9 VIOLATION: expected 1 completed cleanup for oldHookID %s, got %d", oldHookID, completedCleanups)
	}

	// Provisioning on rev 2 now creates a fresh managed webhook with connection_revision = 2.
	provV2 := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/r2-reauth-repo",
	})
	if provV2.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision rev 2 hook = %+v, want active", provV2)
	}
	var newHookID string
	var newHookRev int64
	if err := env.pool.QueryRow(ctx, `SELECT remote_webhook_id, connection_revision FROM managed_oauth_webhooks WHERE external_connection_id = $1`, connP19).Scan(&newHookID, &newHookRev); err != nil {
		t.Fatal(err)
	}
	if newHookRev != 2 || newHookID == oldHookID {
		t.Fatalf("expected fresh rev=2 hook distinct from %s, got rev=%d id=%s", oldHookID, newHookRev, newHookID)
	}
}

// TestAutomationP2Round2RRuleUpdateAnchorCoRoomMineIsolationAndReceiptTuple verifies:
//   - R2-P2-3: Updating a routine to FREQ=HOURLY;INTERVAL=2;BYHOUR=1 during an
//     even UTC hour preserves the validated odd-hour DTSTART instead of overwriting
//     with s.currentTime() (02:00Z).
//   - R2-P2-6: ListOwnerExternalIdentitiesForSource flags co-room bots owned by
//     another Human as anti_self_only=true so on=mine never treats a teammate's
//     bot as the listener owner's own identity.
//   - R2-P2-7: HasRoutineExternalDeliveryReceipt enforces exact 6-tuple equality
//     without treating empty workspace_id or external_channel_id as wildcards.
func TestAutomationP2Round2RRuleUpdateAnchorCoRoomMineIsolationAndReceiptTuple(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R2 P2 Regressions "+suffix, "r2-p2-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add Bob: %d %s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}

	// --- R2-P2-3: Update to odd-hour HOURLY INTERVAL=2 at an even UTC clock hour ---
	evenClock := time.Date(2026, time.June, 1, 2, 0, 0, 0, time.UTC)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	remSvc := reminder.New(env.pool)
	remSvc.SetClock(func() time.Time { return evenClock })
	aliceCaller := reminder.HumanCaller(aliceAccountID)
	hour9, min0 := 9, 0
	created, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "Even Hour Update " + suffix,
		Instruction: "Initial daily schedule",
		Cadence: reminder.Cadence{
			Kind:     "daily",
			Timezone: "UTC",
			Hour:     &hour9,
			Minute:   &min0,
		},
	})
	if err != nil {
		t.Fatalf("Create daily routine: %v", err)
	}
	rruleCadence := reminder.Cadence{
		Kind:     "rrule",
		Timezone: "UTC",
		RRule:    "FREQ=HOURLY;INTERVAL=2;BYHOUR=1;BYMINUTE=0",
	}
	updated, err := remSvc.Update(ctx, aliceCaller, created.Value.ID, "", nil, reminder.UpdateInput{
		ExpectedRevision: created.Value.Revision,
		Cadence:          &rruleCadence,
	})
	if err != nil {
		t.Fatalf("R2-P2-3 VIOLATION: Update to FREQ=HOURLY;INTERVAL=2;BYHOUR=1 at 02:00Z failed: %v", err)
	}
	if updated.Value.NextRunAt == nil || updated.Value.NextRunAt.UTC().Hour() != 1 {
		t.Fatalf("R2-P2-3 VIOLATION: updated next_run_at = %v, want hour 01 UTC", updated.Value.NextRunAt)
	}
	if updated.Value.Cadence.RRuleDTStart == nil || updated.Value.Cadence.RRuleDTStart.UTC().Hour()%2 != 1 {
		t.Fatalf("R2-P2-3 VIOLATION: updated rrule_dtstart = %v, want odd-hour anchor", updated.Value.Cadence.RRuleDTStart)
	}

	// --- R2-P2-6: Co-room third-party bot is marked anti_self_only=true ---
	// Seed a second active Agent owned by Bob, add it to Alice's Room, give both
	// Agents Slack bot bindings, and create an active event_listener for Alice in
	// that Room so Bob's co-room bot enters the anti-self lookup.
	bobBotActorID := "actor_acme_bob_bot_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob Bot', 'bob-bot-' || $1)
	`, bobBotActorID, acmeTenant); err != nil {
		t.Fatalf("seed Bob co-room bot actor: %v", err)
	}
	var computerID, localRuntimeType, workspaceGrantID string
	if err := env.pool.QueryRow(ctx, `
		SELECT computer_id, local_runtime_type, workspace_grant_id
		FROM agent_registrations WHERE actor_id = 'actor_acme_official'
	`).Scan(&computerID, &localRuntimeType, &workspaceGrantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, assignment_revision
		) VALUES (
			$1, $2, 'general', 'active', 'Bob Slack bot',
			'actor_acme_bob', $3, 'codex-default',
			$4, $5, $6, 1
		)
	`, bobBotActorID, acmeTenant, "agent_mgmt_bob_bot_"+suffix, computerID, localRuntimeType, workspaceGrantID); err != nil {
		t.Fatalf("seed Bob co-room bot registration: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', 'actor_acme_alice', $4)
	`, roomID, acmeTenant, bobBotActorID, ids.New("mep")); err != nil {
		t.Fatalf("seed Bob co-room bot member: %v", err)
	}
	if _, err := remSvc.Create(ctx, aliceCaller, roomID, "", nil, reminder.CreateInput{
		Name:        "Alice Mine Listener " + suffix,
		Instruction: "Watch reactions on mine",
		Cadence: reminder.Cadence{
			Kind:     "event_listener",
			Timezone: "UTC",
			EventRules: []reminder.EventRule{{
				Source: "slack",
				Event:  "reaction",
				On:     "mine",
			}},
		},
	}); err != nil {
		t.Fatalf("create Alice on=mine event_listener: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_channel_bindings (
			id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
			external_bot_id, external_bot_handle, owner_external_user_id, relay_route_id, enabled, created_by_actor_id
		) VALUES
		  ($1, $2, 'actor_acme_official', 'slack', 'T_MINE_R2', 'Mine WS', 'B_ALICE_OWN', 'alice-bot', 'U_ALICE', $3, true, 'actor_acme_alice'),
		  ($4, $2, $5,                    'slack', 'T_MINE_R2', 'Mine WS', 'B_BOB_OTHER', 'bob-bot',   'U_BOB',   $6, true, 'actor_acme_bob')
	`, ids.New("echb"), acmeTenant, ids.New("ecrt"),
		ids.New("echb"), bobBotActorID, ids.New("ecrt")); err != nil {
		t.Fatalf("seed Alice + Bob co-room bot bindings: %v", err)
	}

	queries := store.New(env.pool)
	identities, err := queries.ListOwnerExternalIdentitiesForSource(ctx, store.ListOwnerExternalIdentitiesForSourceParams{
		OwnerActorID: "actor_acme_alice",
		TenantID:     acmeTenant,
		Providers:    []string{"slack"},
	})
	if err != nil {
		t.Fatalf("ListOwnerExternalIdentitiesForSource: %v", err)
	}
	var sawAliceBot, sawBobBot bool
	for _, id := range identities {
		if id.BotID == "B_ALICE_OWN" {
			sawAliceBot = true
			if id.AntiSelfOnly {
				t.Fatalf("expected Alice's own bot B_ALICE_OWN to have anti_self_only=false, got true")
			}
		}
		if id.BotID == "B_BOB_OTHER" {
			sawBobBot = true
			if !id.AntiSelfOnly {
				t.Fatalf("R2-P2-6 VIOLATION: co-room teammate bot B_BOB_OTHER had anti_self_only=false (would match Alice's on=mine)")
			}
		}
	}
	if !sawAliceBot || !sawBobBot {
		t.Fatalf("expected both Alice bot (%v) and Bob co-room bot (%v) in identities: %+v", sawAliceBot, sawBobBot, identities)
	}

	// --- R2-P2-7: HasRoutineExternalDeliveryReceipt exact 6-tuple (no empty wildcard) ---
	receiptRunID := ids.New("rrun")
	receiptDelivID := ids.New("red")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status, results_to_mode)
		VALUES ($1, $2, $3, $4, 'scheduled', 'succeeded', 'room')
	`, receiptRunID, acmeTenant, roomID, created.Value.ID); err != nil {
		t.Fatalf("seed linear receipt run: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO routine_external_deliveries (
			id, tenant_id, routine_id, routine_run_id, owner_actor_id, delivery_mode,
			target_ref, provider, workspace_id, external_channel_id, external_message_id,
			idempotency_key, status
		) VALUES (
			$1, $2, $3, $4, 'actor_acme_alice', 'linear_issue',
			'ENG-42', 'linear', 'org_acme_r2', 'ENG-42', 'cmt_exact_1',
			$5, 'delivered'
		)
	`, receiptDelivID, acmeTenant, created.Value.ID, receiptRunID, "rdel:"+receiptRunID); err != nil {
		t.Fatalf("seed linear delivery receipt: %v", err)
	}

	exactOK, err := queries.HasRoutineExternalDeliveryReceipt(ctx, store.HasRoutineExternalDeliveryReceiptParams{
		TenantID:          acmeTenant,
		OwnerActorID:      "actor_acme_alice",
		Provider:          "linear",
		WorkspaceID:       "org_acme_r2",
		ExternalChannelID: "ENG-42",
		ExternalMessageID: "cmt_exact_1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !exactOK {
		t.Fatal("expected exact 6-tuple Linear receipt match to return true")
	}

	emptyWorkspaceOK, err := queries.HasRoutineExternalDeliveryReceipt(ctx, store.HasRoutineExternalDeliveryReceiptParams{
		TenantID:          acmeTenant,
		OwnerActorID:      "actor_acme_alice",
		Provider:          "linear",
		WorkspaceID:       "",
		ExternalChannelID: "ENG-42",
		ExternalMessageID: "cmt_exact_1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if emptyWorkspaceOK {
		t.Fatal("R2-P2-7 VIOLATION: empty workspace_id acted as wildcard in HasRoutineExternalDeliveryReceipt")
	}

	emptyChannelOK, err := queries.HasRoutineExternalDeliveryReceipt(ctx, store.HasRoutineExternalDeliveryReceiptParams{
		TenantID:          acmeTenant,
		OwnerActorID:      "actor_acme_alice",
		Provider:          "linear",
		WorkspaceID:       "org_acme_r2",
		ExternalChannelID: "",
		ExternalMessageID: "cmt_exact_1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if emptyChannelOK {
		t.Fatal("R2-P2-7 VIOLATION: empty external_channel_id acted as wildcard in HasRoutineExternalDeliveryReceipt")
	}
}

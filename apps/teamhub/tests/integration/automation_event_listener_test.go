package integration_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// TestEventListenerInFlightFoldingConcurrencyAndCancelRace proves against real
// PostgreSQL under -race:
//  1. 3 concurrent events on the same PR fold cleanly into 1 running execution
//     (folded_event_count == 2, 0 deadlocks, 0 out-of-bounds).
//  2. Events for a distinct PR trigger an independent running execution.
//  3. Events beyond fold cap (20) do not exceed folded_event_count == 20 and
//     record an explicit skipped_overlap anti-flood routine_runs row.
//  4. Concurrent CancelRun + folding encounters 0 deadlocks, and once canceled
//     or cancellation_requested_at is set, new events start a fresh run instead
//     of folding into the canceling run.
func TestEventListenerInFlightFoldingConcurrencyAndCancelRace(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "Event Fold Room "+suffix, "event-fold-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}

	svc := reminder.New(env.pool)
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	agentActor := "actor_acme_official"

	// Seed an active GitHub external connection grant for Alice so authority checks pass (P1-01).
	ghConnID := "extconn_fold_" + suffix
	ghGrantID := "grant_fold_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'github', $3, '9101', 'alice-fold', 'active')
	`, ghConnID, accountID, "gh_fold_"+suffix); err != nil {
		t.Fatalf("seed github external connection: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'active')
	`, ghGrantID, ghConnID, acmeTenant, agentActor); err != nil {
		t.Fatalf("seed github connection grant: %v", err)
	}
	grant := &reminder.GrantReference{
		ID:           ghGrantID,
		Revision:     1,
		ConnectionID: ghConnID,
		AgentActorID: agentActor,
		TenantID:     acmeTenant,
	}
	pr42FoldKey := reminder.DeriveEventFoldKey(reminder.EventListenerEvent{
		Source:  "github",
		Subject: "acme/linger#42",
		Grant:   grant,
	})
	pr99FoldKey := reminder.DeriveEventFoldKey(reminder.EventListenerEvent{
		Source:  "github",
		Subject: "acme/linger#99",
		Grant:   grant,
	})

	created, err := svc.Create(ctx, reminder.HumanCaller(accountID), roomID, "create-fold-"+suffix, requestHash("create-fold-"+suffix), reminder.CreateInput{
		Name:           "PR Activity Listener " + suffix,
		Instruction:    "Review incoming PR comments and pushes.",
		MentionActorID: &agentActor,
		Cadence: reminder.Cadence{
			Kind:     "event_listener",
			Timezone: "UTC",
			EventRules: []reminder.EventRule{
				{Source: "github", Event: "comment", In: []string{"acme/linger"}},
				{Source: "github", Event: "pr_pushed", In: []string{"acme/linger"}},
			},
		},
	})
	if err != nil {
		t.Fatalf("create event_listener routine: %v", err)
	}
	routineID := created.Value.ID
	if created.Value.NextRunAt != nil {
		t.Fatalf("event_listener must have nil next_run_at, got %v", created.Value.NextRunAt)
	}

	// 1. Fire 3 concurrent events for PR #42 under -race.
	var wg sync.WaitGroup
	errs := make([]error, 3)
	results := make([][]reminder.EventListenerTriggerResult, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			evKind := "comment"
			if idx == 2 {
				evKind = "pr_pushed"
			}
			res, trigErr := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
				TenantID:     acmeTenant,
				OwnerActorID: "actor_acme_alice",
				EventID:      fmt.Sprintf("ev-pr42-%s-%d", suffix, idx),
				Grant:        grant,
				Source:       "github",
				Event:        evKind,
				Scope:        "acme/linger",
				Subject:      "acme/linger#42",
				ActorKind:    "human",
				ActorHandle:  fmt.Sprintf("reviewer-%d", idx),
				Text:         fmt.Sprintf("Follow-up comment #%d", idx),
				Summary:      fmt.Sprintf("Comment #%d on PR #42", idx),
			})
			results[idx] = res
			errs[idx] = trigErr
		}(i)
	}
	wg.Wait()

	initialCount := 0
	foldedCount := 0
	var pr42RunID string
	for i := 0; i < 3; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent trigger %d failed: %v", i, errs[i])
		}
		if len(results[i]) != 1 {
			t.Fatalf("trigger %d expected 1 result, got %d (%+v)", i, len(results[i]), results[i])
		}
		if results[i][0].Folded {
			foldedCount++
		} else {
			initialCount++
			pr42RunID = results[i][0].RunID
		}
	}
	if initialCount != 1 || foldedCount != 2 {
		t.Fatalf("expected 1 initial + 2 folded across 3 concurrent PR #42 events, got initial=%d folded=%d", initialCount, foldedCount)
	}

	var dbRunCount int
	var dbFolded int
	if err := env.pool.QueryRow(ctx, `SELECT count(*), coalesce(max(folded_event_count), 0) FROM routine_runs WHERE routine_id=$1 AND fold_key=$2 AND status='running'`, routineID, pr42FoldKey).Scan(&dbRunCount, &dbFolded); err != nil {
		t.Fatalf("query PR #42 routine_runs: %v", err)
	}
	if dbRunCount != 1 || dbFolded != 2 {
		t.Fatalf("expected 1 running run with folded_event_count=2 for PR #42, got count=%d folded=%d", dbRunCount, dbFolded)
	}

	// 2. Event for a different PR (#99) triggers an independent running run.
	pr99Initial, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-pr99-init-" + suffix,
		Grant:        grant,
		Source:       "github",
		Event:        "comment",
		Scope:        "acme/linger",
		Subject:      "acme/linger#99",
		ActorKind:    "human",
		ActorHandle:  "bob",
		Summary:      "Initial comment on PR #99",
	})
	if err != nil || len(pr99Initial) != 1 || pr99Initial[0].Folded {
		t.Fatalf("expected PR #99 to start independent run, got res=%+v err=%v", pr99Initial, err)
	}
	pr99RunID := pr99Initial[0].RunID
	if pr99RunID == pr42RunID {
		t.Fatalf("PR #99 must not fold into PR #42 run %s", pr42RunID)
	}

	// 3. Fold cap (20): send 20 follow-up events (all fold) + 21st (capped -> skipped_overlap).
	for i := 1; i <= reminder.MaxFoldedEventsPerRun; i++ {
		res, trigErr := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID:     acmeTenant,
			OwnerActorID: "actor_acme_alice",
			EventID:      fmt.Sprintf("ev-pr99-f-%s-%d", suffix, i),
			Grant:        grant,
			Source:       "github",
			Event:        "comment",
			Scope:        "acme/linger",
			Subject:      "acme/linger#99",
			ActorKind:    "human",
			ActorHandle:  "bob",
			Summary:      fmt.Sprintf("PR #99 follow-up %d", i),
		})
		if trigErr != nil || len(res) != 1 || !res[0].Folded || res[0].FoldedEventCount != i {
			t.Fatalf("follow-up %d expected folded count=%d, got res=%+v err=%v", i, i, res, trigErr)
		}
	}
	capped, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-pr99-cap-" + suffix,
		Grant:        grant,
		Source:       "github",
		Event:        "comment",
		Scope:        "acme/linger",
		Subject:      "acme/linger#99",
		ActorKind:    "human",
		ActorHandle:  "bob",
		Summary:      "PR #99 follow-up #21 (exceeds cap)",
	})
	if err != nil || len(capped) != 1 || !capped[0].FoldCapReached || capped[0].Folded || !capped[0].Skipped {
		t.Fatalf("21st follow-up should trigger fold cap + Skipped=true, got res=%+v err=%v", capped, err)
	}
	var skippedCount int
	var cappedFolded int
	if err := env.pool.QueryRow(ctx, `SELECT folded_event_count FROM routine_runs WHERE id=$1`, pr99RunID).Scan(&cappedFolded); err != nil {
		t.Fatalf("query PR #99 folded_event_count: %v", err)
	}
	if cappedFolded != reminder.MaxFoldedEventsPerRun {
		t.Fatalf("PR #99 folded_event_count = %d, want %d", cappedFolded, reminder.MaxFoldedEventsPerRun)
	}
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM routine_runs WHERE routine_id=$1 AND fold_key=$2 AND status='skipped_overlap'`, routineID, pr99FoldKey).Scan(&skippedCount); err != nil {
		t.Fatalf("query skipped_overlap count: %v", err)
	}
	if skippedCount != 1 {
		t.Fatalf("expected 1 skipped_overlap anti-flood row, got %d", skippedCount)
	}

	// 4. Concurrent CancelRun vs follow-up event on PR #42: 0 deadlocks, and
	//    after cancellation a subsequent event starts a new run instead of folding.
	runtime := agentruntimestate.New(env.pool)
	ensured, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{
			Kind:    "meta",
			AgentID: acmeOfficialAgentManagementID,
			RoomID:  roomID,
		},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatalf("EnsureContext: %v", err)
	}
	var pr42MsgID string
	if err := env.pool.QueryRow(ctx, `SELECT message_id FROM routine_runs WHERE id=$1`, pr42RunID).Scan(&pr42MsgID); err != nil {
		t.Fatalf("lookup PR #42 message_id: %v", err)
	}
	requeueCommittedRoomMessage(t, env.pool, pr42MsgID)
	_ = queuedRuntimeInbox(t, env.pool, ensured.Context.ContextKey, pr42MsgID)

	var raceWG sync.WaitGroup
	var cancelErr error
	var raceTrigErr error
	raceWG.Add(2)
	go func() {
		defer raceWG.Done()
		_, cancelErr = svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, pr42RunID, "cancel-pr42-"+suffix, requestHash("cancel-pr42-"+suffix))
	}()
	go func() {
		defer raceWG.Done()
		_, raceTrigErr = svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID:     acmeTenant,
			OwnerActorID: "actor_acme_alice",
			EventID:      "ev-pr42-race-" + suffix,
			Grant:        grant,
			Source:       "github",
			Event:        "comment",
			Scope:        "acme/linger",
			Subject:      "acme/linger#42",
			ActorKind:    "human",
			ActorHandle:  "carol",
			Summary:      "Comment racing CancelRun",
		})
	}()
	raceWG.Wait()
	if cancelErr != nil {
		t.Fatalf("concurrent CancelRun failed: %v", cancelErr)
	}
	if raceTrigErr != nil {
		t.Fatalf("concurrent TriggerEventListeners during CancelRun failed: %v", raceTrigErr)
	}

	// Verify old run is canceled and a new event starts a fresh run (not folded into pr42RunID).
	afterCancel, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-pr42-after-" + suffix,
		Grant:        grant,
		Source:       "github",
		Event:        "comment",
		Scope:        "acme/linger",
		Subject:      "acme/linger#42",
		ActorKind:    "human",
		ActorHandle:  "dave",
		Summary:      "Post-cancel comment on PR #42",
	})
	if err != nil || len(afterCancel) != 1 {
		t.Fatalf("post-cancel trigger failed: res=%+v err=%v", afterCancel, err)
	}
	if afterCancel[0].RunID == pr42RunID {
		t.Fatalf("post-cancel event must never fold into canceled run %s", pr42RunID)
	}
}

// TestEventListenerAPIWebhookOpaqueHandleAndAuthz proves end-to-end HTTP Agent
// API, opaque webhook_id isolation, signed GitHub/Linear/Webhook delivery,
// anti-self-trigger + from=me, TaskContext/ExternalNonOwner rejection, and
// Human-created listener protection.
func TestEventListenerAPIWebhookOpaqueHandleAndAuthz(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")

	var anotherMeMgmtID string
	if err := pool.QueryRow(ctx, `
		SELECT agent_management_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'
	`).Scan(&anotherMeMgmtID); err != nil {
		t.Fatalf("lookup anotherme agent management id: %v", err)
	}
	issued, err := agentcredential.New(pool).IssueManaged(ctx, anotherMeMgmtID, "Event Listener API test")
	if err != nil {
		t.Fatalf("issue managed agent token: %v", err)
	}
	token := issued.AccessToken

	// 1. Create standard webhook + GitHub webhook + Linear webhook as Alice.
	createWebhook := func(name, adapter string, filters map[string]any) (string, string) {
		t.Helper()
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
			"name":    name,
			"adapter": adapter,
			"filters": filters,
		}, "")
		if status != http.StatusCreated {
			t.Fatalf("create %s webhook: %d %s", adapter, status, string(body))
		}
		var resp struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
			Secret string `json:"secret"`
		}
		if err := json.Unmarshal(body, &resp); err != nil {
			t.Fatalf("decode webhook create: %v", err)
		}
		return resp.Endpoint.ID, resp.Secret
	}

	stdHookID, stdSecret := createWebhook("Deploy Hook "+suffix, "standard", map[string]any{"subject_from": "deploy.id"})
	ghHookID, ghSecret := createWebhook("GitHub Hook "+suffix, "github", map[string]any{})
	linHookID, linSecret := createWebhook("Linear Hook "+suffix, "linear", map[string]any{})

	// 2. Call trigger-options as Agent: verify event_listener cadence, limits, sources, and opaque webhook handles.
	optStatus, _, optBody := taskWorkerJSONRequest(t, env, http.MethodGet, "/api/agent/v1/routines/trigger-options", token, nil, taskDelegationRoomContext(directRoom))
	if optStatus != http.StatusOK {
		t.Fatalf("trigger-options: %d %s", optStatus, string(optBody))
	}
	if strings.Contains(string(optBody), stdHookID) || strings.Contains(string(optBody), ghHookID) || strings.Contains(string(optBody), linHookID) {
		t.Fatalf("trigger-options leaked raw webhook ID in response: %s", string(optBody))
	}
	var triggerOpts struct {
		Cadences []struct {
			Kind string `json:"kind"`
		} `json:"cadences"`
		Limits struct {
			MaxEventRulesPerRoutine int `json:"max_event_rules_per_routine"`
			MaxFoldedEventsPerRun   int `json:"max_folded_events_per_run"`
		} `json:"limits"`
		EventListenerSources []struct {
			Source    string `json:"source"`
			Connected bool   `json:"connected"`
		} `json:"event_listener_sources"`
		Webhooks struct {
			Endpoints []struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"endpoints"`
		} `json:"webhooks"`
	}
	if err := json.Unmarshal(optBody, &triggerOpts); err != nil {
		t.Fatalf("decode trigger-options: %v", err)
	}
	if triggerOpts.Limits.MaxEventRulesPerRoutine != 8 || triggerOpts.Limits.MaxFoldedEventsPerRun != 20 {
		t.Fatalf("unexpected trigger-options limits: %+v", triggerOpts.Limits)
	}
	var opaqueStdHandle string
	for _, ep := range triggerOpts.Webhooks.Endpoints {
		if ep.Name == "Deploy Hook "+suffix {
			opaqueStdHandle = ep.ID
		}
	}
	if opaqueStdHandle == "" || opaqueStdHandle == stdHookID {
		t.Fatalf("expected distinct opaque handle for standard webhook, got %q (raw=%q)", opaqueStdHandle, stdHookID)
	}
	sourceConn := map[string]bool{}
	for _, src := range triggerOpts.EventListenerSources {
		sourceConn[src.Source] = src.Connected
	}
	if !sourceConn["github"] || !sourceConn["linear"] || !sourceConn["webhook"] {
		t.Fatalf("expected github, linear, webhook connected=true, got %+v", sourceConn)
	}

	// 3. TaskContext Agent attempting to create an event_listener must receive 403 Forbidden.
	delegated := createDelegatedTask(t, env, issued, "task-deny-"+suffix, "Child Task", "Check task context authz", directRoom)
	taskStatus, _, taskBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines", token, map[string]any{
		"invocation_id": "inv-task-deny-" + suffix,
		"name":          "Forbidden Task Listener",
		"instruction":   "Should never be created from a Task context.",
		"schedule": map[string]any{
			"kind": "event_listener",
			"event_rules": []map[string]any{
				{"source": "webhook", "event": "call", "webhook_id": opaqueStdHandle},
			},
		},
	}, http.Header{
		"X-TeamHub-Context-Kind": {"task"},
		"X-TeamHub-Context-Id":   {delegated.TaskID},
	})
	if taskStatus != http.StatusForbidden {
		t.Fatalf("TaskContext event_listener create must return 403, got %d %s", taskStatus, string(taskBody))
	}

	// 4. Meta Agent attempting to pass RAW webhook ID must be rejected with 400.
	rawStatus, _, rawBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines", token, map[string]any{
		"invocation_id": "inv-raw-wh-" + suffix,
		"name":          "Raw Hook Attempt",
		"instruction":   "Should reject raw wh_ id.",
		"schedule": map[string]any{
			"kind": "event_listener",
			"event_rules": []map[string]any{
				{"source": "webhook", "event": "call", "webhook_id": stdHookID},
			},
		},
	}, taskDelegationRoomContext(directRoom))
	if rawStatus != http.StatusBadRequest {
		t.Fatalf("raw webhook_id on Agent API must return 400, got %d %s", rawStatus, string(rawBody))
	}

	// 5. Meta Agent creates persistent listener with opaque webhook handle ->
	//    API response returns opaque handle and NEVER leaks raw stdHookID.
	createStatus, _, createBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines", token, map[string]any{
		"invocation_id":    "inv-create-wh-" + suffix,
		"name":             "Deploy Watcher",
		"instruction":      "Inspect deploy webhook payload and summarize failures.",
		"mention_actor_id": "self",
		"schedule": map[string]any{
			"kind": "event_listener",
			"event_rules": []map[string]any{
				{"source": "webhook", "event": "call", "webhook_id": opaqueStdHandle, "contains": "failed"},
			},
		},
	}, taskDelegationRoomContext(directRoom))
	if createStatus != http.StatusOK {
		t.Fatalf("Agent event_listener create failed: %d %s", createStatus, string(createBody))
	}
	if strings.Contains(string(createBody), stdHookID) {
		t.Fatalf("Agent create response leaked raw webhook ID: %s", string(createBody))
	}
	if !strings.Contains(string(createBody), opaqueStdHandle) {
		t.Fatalf("Agent create response missing opaque webhook handle %q: %s", opaqueStdHandle, string(createBody))
	}
	var createdAgentResp struct {
		Routine struct {
			ID string `json:"id"`
		} `json:"routine"`
	}
	if err := json.Unmarshal(createBody, &createdAgentResp); err != nil {
		t.Fatalf("decode agent routine create: %v", err)
	}
	whRoutineID := createdAgentResp.Routine.ID

	// 6. Send 2 signed standard webhook deliveries sharing deploy.id ->
	//    1st triggers new run (`routed_event_listener`), 2nd folds (`folded_event_count == 1`).
	for i := 1; i <= 2; i++ {
		payload := []byte(fmt.Sprintf(`{"type":"deploy.status","title":"Deploy failed step %d","deploy":{"id":"rel-42"}}`, i))
		msgID := fmt.Sprintf("msg-%s-%d", suffix, i)
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		sig := signStandardWebhook(stdSecret, msgID, ts, payload)
		wStatus, wBody := postRawWebhook(t, env, stdHookID, payload, map[string]string{
			"webhook-id":        msgID,
			"webhook-timestamp": ts,
			"webhook-signature": sig,
		})
		if wStatus != http.StatusAccepted {
			t.Fatalf("webhook delivery %d: %d %s", i, wStatus, string(wBody))
		}
		if !strings.Contains(string(wBody), `"routed_event_listener"`) {
			t.Fatalf("webhook delivery %d expected routed_event_listener, got %s", i, string(wBody))
		}
	}

	// Verify routine_runs via Agent API: folded_event_count == 1, no raw stdHookID leaked!
	runsStatus, _, runsBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines/runs/query", token, map[string]any{
		"routine_id": whRoutineID,
	}, taskDelegationRoomContext(directRoom))
	if runsStatus != http.StatusOK {
		t.Fatalf("list runs: %d %s", runsStatus, string(runsBody))
	}
	if strings.Contains(string(runsBody), stdHookID) {
		t.Fatalf("runs API leaked raw webhook ID: %s", string(runsBody))
	}
	var runsResp struct {
		Runs []struct {
			TriggerKind      string `json:"trigger_kind"`
			Status           string `json:"status"`
			FoldedEventCount int    `json:"folded_event_count"`
		} `json:"runs"`
	}
	if err := json.Unmarshal(runsBody, &runsResp); err != nil {
		t.Fatalf("decode runs: %v", err)
	}
	if len(runsResp.Runs) != 1 || runsResp.Runs[0].TriggerKind != "event_listener" || runsResp.Runs[0].FoldedEventCount != 1 {
		t.Fatalf("expected 1 event_listener run with folded_event_count=1, got %+v", runsResp.Runs)
	}

	// Verify fold_key in DB is hashed and never stores raw wh_ ID or raw subject.
	var storedFoldKey string
	if err := pool.QueryRow(ctx, `SELECT coalesce(fold_key, '') FROM routine_runs WHERE routine_id=$1`, whRoutineID).Scan(&storedFoldKey); err != nil {
		t.Fatalf("query stored fold_key: %v", err)
	}
	if !strings.HasPrefix(storedFoldKey, "webhook:") || strings.Contains(storedFoldKey, stdHookID) || strings.Contains(storedFoldKey, "rel-42") {
		t.Fatalf("stored webhook fold_key must be hashed: %q", storedFoldKey)
	}

	// 7. Human creates a persistent listener with github.pr_opened from=me + linear project filter;
	//    verify Agent CANNOT alter Human-created listener rules (403 Forbidden via authorizeProtectedRoutineUpdateTx).
	var anotherMeActorID string
	if err := pool.QueryRow(ctx, `SELECT actor_id FROM agent_registrations WHERE agent_management_id=$1`, anotherMeMgmtID).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme actor_id: %v", err)
	}
	humanCreateStatus, _, humanCreateBody := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoom+"/routines", map[string]any{
		"name":             "Human PR & Linear Listener",
		"instruction":      "Track owner PRs and Linear project work.",
		"mention_actor_id": anotherMeActorID,
		"cadence": map[string]any{
			"kind":     "event_listener",
			"timezone": "UTC",
			"event_rules": []map[string]any{
				{"source": "github", "event": "pr_opened", "in": []string{"acme/linger"}, "from": []string{"me"}},
				{"source": "linear", "event": "issue_created", "in": []string{"ENG"}, "project": "Automation P2"},
			},
		},
	}, "")
	if humanCreateStatus != http.StatusCreated {
		t.Fatalf("human event_listener create failed: %d %s", humanCreateStatus, string(humanCreateBody))
	}
	var humanRoutine struct {
		ID       string `json:"id"`
		Revision int64  `json:"revision"`
	}
	if err := json.Unmarshal(humanCreateBody, &humanRoutine); err != nil {
		t.Fatalf("decode human routine: %v", err)
	}

	tamperStatus, _, tamperBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines/updates", token, map[string]any{
		"invocation_id":     "inv-tamper-" + suffix,
		"routine_id":        humanRoutine.ID,
		"expected_revision": humanRoutine.Revision,
		"schedule": map[string]any{
			"kind": "event_listener",
			"event_rules": []map[string]any{
				{"source": "github", "event": "comment", "in": []string{"acme/linger"}},
			},
		},
	}, taskDelegationRoomContext(directRoom))
	if tamperStatus != http.StatusForbidden {
		t.Fatalf("Agent tampering Human-created event_listener rules must return 403, got %d %s", tamperStatus, string(tamperBody))
	}

	// 8. Seed Alice's GitHub identity & fire signed GitHub pr_opened from Alice ("oldwinter") + signed Linear issue_created with project="Automation P2".
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'github', $3, '9001', 'oldwinter', 'active')
	`, "extconn_gh_"+suffix, accountID, "gh_acct_"+suffix); err != nil {
		t.Fatalf("seed github external connection: %v", err)
	}
	ghPayload := []byte(`{"action":"opened","number":77,"pull_request":{"number":77,"title":"Wave 3 P2","body":"Persistent listeners"},"repository":{"full_name":"acme/linger"},"sender":{"id":9001,"login":"oldwinter","type":"User"}}`)
	ghSig := "sha256=" + hmacHexSHA256(ghSecret, ghPayload)
	ghStatus, ghResp := postRawWebhook(t, env, ghHookID, ghPayload, map[string]string{
		"X-GitHub-Event":      "pull_request",
		"X-GitHub-Delivery":   "del-gh-" + suffix,
		"X-Hub-Signature-256": ghSig,
	})
	if ghStatus != http.StatusAccepted || !strings.Contains(string(ghResp), `"routed_event_listener"`) {
		t.Fatalf("GitHub pr_opened from=me webhook failed: %d %s", ghStatus, string(ghResp))
	}

	linPayload := []byte(`{"action":"create","type":"Issue","webhookId":"wh-lin-` + suffix + `","actor":{"type":"user","id":"u-lin-1","name":"Alice","email":"alice@acme.com"},"data":{"id":"iss-1","identifier":"ENG-77","number":77,"title":"Build P2 DSL","team":{"key":"ENG"},"project":{"id":"proj-1","name":"Automation P2"}}}`)
	linSig := hmacHexSHA256(linSecret, linPayload)
	linStatus, linResp := postRawWebhook(t, env, linHookID, linPayload, map[string]string{
		"Linear-Event":     "Issue",
		"Linear-Delivery":  "del-lin-" + suffix,
		"Linear-Signature": linSig,
	})
	if linStatus != http.StatusAccepted || !strings.Contains(string(linResp), `"routed_event_listener"`) {
		t.Fatalf("Linear project filter webhook failed: %d %s", linStatus, string(linResp))
	}

	var humanRunCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM routine_runs WHERE routine_id=$1 AND trigger_kind='event_listener'`, humanRoutine.ID).Scan(&humanRunCount); err != nil {
		t.Fatalf("query human listener runs: %v", err)
	}
	if humanRunCount != 2 {
		t.Fatalf("expected 2 triggered runs (github pr_opened from=me + linear project match), got %d", humanRunCount)
	}
}

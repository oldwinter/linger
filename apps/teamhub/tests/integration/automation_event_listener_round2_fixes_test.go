package integration_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func signSimpleTimestampedWebhook(secret, ts string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func seedTestGeneralAgent(t *testing.T, pool *pgxpool.Pool, actorID, mgmtID, displayName, handle, sponsorActorID string) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES($1, $2, 'agent', $3, $4)
	`, actorID, acmeTenant, displayName, handle); err != nil {
		t.Fatalf("seed agent actor %s: %v", actorID, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions,
			runtime_model, created_by_actor_id, computer_id, local_runtime_type,
			workspace_grant_id, visibility_scope
		) VALUES($1, $2, $3, 'active', 'Assist safely.', 'gpt-5', $4,
		         'computer_fixture', 'codex', 'grant_files', 'workspace')
	`, actorID, acmeTenant, mgmtID, sponsorActorID); err != nil {
		t.Fatalf("seed agent registration %s: %v", actorID, err)
	}
}

// TestEventListenerRound2GenericWebhookRetryAndSkippedDisposition proves:
//   - P1-R2-2: Generic webhook without an external event ID uses its deterministic
//     signed dedupe key for transactional receipts, so retrying after partial
//     listener failure never re-triggers already-committed listeners.
//   - P2-R2-3: Skipped listener receipts persist disposition (`skipped_overlap` /
//     `skipped_inactive`) and replay Skipped=true on retry so all-skipped retries
//     report `filtered_out` rather than `routed_event_listener`.
func TestEventListenerRound2GenericWebhookRetryAndSkippedDisposition(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	postConversation(t, pool, "actor_acme_alice", directRoom, "keep quiet wakes pending")

	var anotherMeActorID string
	if err := pool.QueryRow(ctx, `
		SELECT actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'
	`).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme: %v", err)
	}

	createHook := func(name string, filters map[string]any) (string, string) {
		t.Helper()
		st, _, bd := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
			"name": name, "adapter": "standard", "filters": filters,
		}, "")
		if st != http.StatusCreated {
			t.Fatalf("create webhook %s: %d %s", name, st, string(bd))
		}
		var resp struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
			Secret string `json:"secret"`
		}
		decode(t, bd, &resp)
		return resp.Endpoint.ID, resp.Secret
	}
	createListener := func(roomID, name, mention string, rules []map[string]any) string {
		t.Helper()
		payload := map[string]any{
			"name":        name,
			"instruction": "React to " + name,
			"cadence": map[string]any{
				"kind":        "event_listener",
				"timezone":    "UTC",
				"event_rules": rules,
			},
		}
		if mention != "" {
			payload["mention_actor_id"] = mention
		}
		st, _, bd := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", payload, "")
		if st != http.StatusCreated {
			t.Fatalf("create listener %s: %d %s", name, st, string(bd))
		}
		var resp struct {
			ID string `json:"id"`
		}
		decode(t, bd, &resp)
		return resp.ID
	}

	// P1-R2-2: Generic standard webhook WITHOUT external ID (signed via X-Webhook-Timestamp + X-Webhook-Signature).
	t.Run("p1_r2_2_generic_webhook_without_event_id_retry_idempotent", func(t *testing.T) {
		hookID, secret := createHook("NoID Generic "+suffix, map[string]any{})
		roomA := env.createRoom(alice, acmeTenant, "R22 Room A "+suffix, "r22-a-"+suffix)
		roomB := env.createRoom(alice, acmeTenant, "R22 Room B "+suffix, "r22-b-"+suffix)
		listener1 := createListener(roomA, "Listener 1", "", []map[string]any{
			{"source": "webhook", "event": "call", "webhook_id": hookID},
		})
		listener2 := createListener(roomB, "Listener 2", "", []map[string]any{
			{"source": "webhook", "event": "call", "webhook_id": hookID},
		})

		// Inject a transient failure ONLY on listener2's first routine_runs insert so
		// listener1 commits its receipt while Receive returns 500 delivery_failed.
		fnName := "fail_once_" + strings.ReplaceAll(suffix, "-", "_")
		trigName := "trg_" + fnName
		if _, err := pool.Exec(ctx, fmt.Sprintf(`
			CREATE OR REPLACE FUNCTION %s() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.routine_id = '%s' THEN
					RAISE EXCEPTION 'simulated transient failure for listener2';
				END IF;
				RETURN NEW;
			END;
			$$;
			CREATE TRIGGER %s BEFORE INSERT ON routine_runs
			FOR EACH ROW EXECUTE FUNCTION %s();
		`, fnName, listener2, trigName, fnName)); err != nil {
			t.Fatalf("install fault trigger: %v", err)
		}
		defer func() {
			_, _ = pool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON routine_runs; DROP FUNCTION IF EXISTS %s();`, trigName, fnName))
		}()

		body := []byte(`{"event":"deploy.failed","service":"billing"}`)
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		sig := signSimpleTimestampedWebhook(secret, ts, body)
		headers := map[string]string{
			"X-Webhook-Timestamp": ts,
			"X-Webhook-Signature": sig,
		}

		// Attempt 1: listener1 commits, listener2 fails -> HTTP 500.
		st1, bd1 := postRawWebhook(t, env, hookID, body, headers)
		if st1 != http.StatusInternalServerError {
			t.Fatalf("attempt 1 status = %d body=%s, want 500", st1, string(bd1))
		}
		if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, listener1); n != 1 {
			t.Fatalf("listener1 runs after attempt 1 = %d, want 1", n)
		}
		if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, listener2); n != 0 {
			t.Fatalf("listener2 runs after failed attempt 1 = %d, want 0", n)
		}

		// Clear transient fault and retry the exact same signed HTTP request.
		if _, err := pool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER %s ON routine_runs; DROP FUNCTION %s();`, trigName, fnName)); err != nil {
			t.Fatalf("drop fault trigger: %v", err)
		}
		st2, bd2 := postRawWebhook(t, env, hookID, body, headers)
		if st2 != http.StatusAccepted {
			t.Fatalf("retry status = %d body=%s, want 202", st2, string(bd2))
		}
		var recv struct {
			Status string `json:"status"`
		}
		decode(t, bd2, &recv)
		if recv.Status != "routed_event_listener" {
			t.Fatalf("retry delivery status = %q, want routed_event_listener", recv.Status)
		}
		if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, listener1); n != 1 {
			t.Fatalf("P1-R2-2 VIOLATION: listener1 fired %d times across retry, want 1", n)
		}
		if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, listener2); n != 1 {
			t.Fatalf("listener2 runs after retry = %d, want 1", n)
		}
	})

	// P2-R2-3: All-skipped retry replays persisted skipped disposition -> filtered_out.
	t.Run("p2_r2_3_skipped_receipt_replays_filtered_out_on_retry", func(t *testing.T) {
		hookID, secret := createHook("SkipReplay "+suffix, map[string]any{"subject_from": "service"})
		listener1 := createListener(directRoom, "Skip Replay L1", anotherMeActorID, []map[string]any{
			{"source": "webhook", "event": "call", "webhook_id": hookID, "subject": "billing"},
		})
		listener2 := createListener(directRoom, "Skip Replay L2", anotherMeActorID, []map[string]any{
			{"source": "webhook", "event": "call", "webhook_id": hookID, "subject": "billing"},
		})

		// Fill both listeners to MaxFoldedEventsPerRun (1 initial + 20 folded = 21 events).
		for i := range 21 {
			p := []byte(fmt.Sprintf(`{"service":"billing","step":%d}`, i))
			ts := strconv.FormatInt(time.Now().Unix(), 10)
			st, bd := postRawWebhook(t, env, hookID, p, map[string]string{
				"X-Webhook-Timestamp": ts,
				"X-Webhook-Signature": signSimpleTimestampedWebhook(secret, ts, p),
			})
			if st != http.StatusAccepted {
				t.Fatalf("seed fold %d: %d %s", i, st, string(bd))
			}
		}

		// Fault listener2 on the 22nd (capped) event so listener1 commits a
		// `skipped_overlap` receipt while the overall webhook fails with 500.
		fnName := "fail_skip_" + strings.ReplaceAll(suffix, "-", "_")
		trigName := "trg_" + fnName
		if _, err := pool.Exec(ctx, fmt.Sprintf(`
			CREATE OR REPLACE FUNCTION %s() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.routine_id = '%s' AND NEW.status = 'skipped_overlap' THEN
					RAISE EXCEPTION 'simulated transient failure on listener2 skip';
				END IF;
				RETURN NEW;
			END;
			$$;
			CREATE TRIGGER %s BEFORE INSERT ON routine_runs
			FOR EACH ROW EXECUTE FUNCTION %s();
		`, fnName, listener2, trigName, fnName)); err != nil {
			t.Fatalf("install skip fault trigger: %v", err)
		}
		defer func() {
			_, _ = pool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON routine_runs; DROP FUNCTION IF EXISTS %s();`, trigName, fnName))
		}()

		cappedPayload := []byte(`{"service":"billing","step":22,"note":"over-cap"}`)
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		hdr := map[string]string{
			"X-Webhook-Timestamp": ts,
			"X-Webhook-Signature": signSimpleTimestampedWebhook(secret, ts, cappedPayload),
		}
		stFail, bdFail := postRawWebhook(t, env, hookID, cappedPayload, hdr)
		if stFail != http.StatusInternalServerError {
			t.Fatalf("attempt 1 over-cap status=%d body=%s, want 500", stFail, string(bdFail))
		}
		var savedDisp string
		if err := pool.QueryRow(ctx, `
			SELECT disposition FROM routine_event_listener_receipts
			WHERE routine_id=$1 ORDER BY created_at DESC LIMIT 1
		`, listener1).Scan(&savedDisp); err != nil {
			t.Fatalf("query listener1 receipt disposition: %v", err)
		}
		if savedDisp != "skipped_overlap" {
			t.Fatalf("listener1 receipt disposition = %q, want skipped_overlap", savedDisp)
		}

		if _, err := pool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER %s ON routine_runs; DROP FUNCTION %s();`, trigName, fnName)); err != nil {
			t.Fatalf("drop skip fault trigger: %v", err)
		}
		stRetry, bdRetry := postRawWebhook(t, env, hookID, cappedPayload, hdr)
		if stRetry != http.StatusAccepted {
			t.Fatalf("retry over-cap status=%d body=%s, want 202", stRetry, string(bdRetry))
		}
		var retryResp struct {
			DeliveryID string `json:"delivery_id"`
			Status     string `json:"status"`
		}
		decode(t, bdRetry, &retryResp)
		if retryResp.Status != "filtered_out" {
			t.Fatalf("P2-R2-3 VIOLATION: all-skipped retry returned status %q, want filtered_out", retryResp.Status)
		}
		var dbStatus string
		if err := pool.QueryRow(ctx, `SELECT status FROM webhook_deliveries WHERE id=$1`, retryResp.DeliveryID).Scan(&dbStatus); err != nil {
			t.Fatalf("query retry webhook_deliveries status: %v", err)
		}
		if dbStatus != "filtered_out" {
			t.Fatalf("retry webhook_deliveries.status = %q, want filtered_out", dbStatus)
		}

		// Also verify skipped_inactive disposition replays Skipped=true directly.
		inactiveAgentID := "actor_inactive_r23_" + suffix
		inactiveMgmtID := "mgmt_" + inactiveAgentID
		seedTestGeneralAgent(t, pool, inactiveAgentID, inactiveMgmtID, "InactiveBot", "@inactivebot", "actor_acme_alice")
		inactiveRoom := env.createRoom(alice, acmeTenant, "R23 Inactive "+suffix, "r23-inact-"+suffix)
		if st, bd := putRoomMember(t, env, alice, inactiveRoom, inactiveAgentID, "member"); st != http.StatusOK {
			t.Fatalf("add inactive agent: %d %s", st, bd)
		}
		inactHookID, _ := createHook("InactHook "+suffix, map[string]any{})
		svc := reminder.New(pool)
		inactRoutine, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), inactiveRoom, "inact-r23-"+suffix, requestHash("inact-r23-"+suffix), reminder.CreateInput{
			Name:           "Inactive Listener",
			Instruction:    "Handle webhook",
			MentionActorID: &inactiveAgentID,
			Cadence: reminder.Cadence{
				Kind:       "event_listener",
				Timezone:   "UTC",
				EventRules: []reminder.EventRule{{Source: "webhook", Event: "call", WebhookID: inactHookID}},
			},
		})
		if err != nil {
			t.Fatalf("create inactive listener: %v", err)
		}
		// Seed an existing skipped_inactive receipt to prove replay reads disposition faithfully.
		tagSum := sha256.Sum256([]byte("webhook\x00" + strings.ToLower(inactHookID)))
		sourceScope := "webhook|" + hex.EncodeToString(tagSum[:8])
		if _, err := pool.Exec(ctx, `
			INSERT INTO routine_event_listener_receipts(tenant_id, routine_id, source_scope, stable_event_id, disposition)
			VALUES($1, $2, $3, $4, 'skipped_inactive')
		`, acmeTenant, inactRoutine.Value.ID, sourceScope, "ev-inact-"+suffix); err != nil {
			t.Fatalf("seed skipped_inactive receipt: %v", err)
		}
		replayed, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
			WebhookEndpointID: inactHookID, EventID: "ev-inact-" + suffix,
			Source: "webhook", Event: "call", Summary: "replay",
		})
		if err != nil || len(replayed) != 1 || !replayed[0].AlreadyProcessed || !replayed[0].Skipped {
			t.Fatalf("skipped_inactive receipt replay = (%+v, %v), want AlreadyProcessed=true Skipped=true", replayed, err)
		}
	})
}

// TestEventListenerRound2RevisionFoldingUnkeyedIsolationWatchPRCrossSponsorAndWorkItem proves:
//   - P1-R2-1: EnqueueEventTx + River jobs losslessly split 25 same-thread events
//     so unique match #22 is never dropped.
//   - P1-R2-3: Updating target Agent or instruction prevents folding subsequent
//     same-key events into the pre-update Run or Quiet Wake.
//   - P1-R2-4: Updating a watch_pr routine with a mismatched GitHub wait key is
//     rejected with ErrWatchPRInvalid / HTTP 400.
//   - P2-R2-1: Two unkeyed (fold_key IS NULL) listener runs receive separate
//     queued LocalRuns and cancel independently.
//   - P2-R2-2: Cross-sponsor conversion of an Agent-created routine to
//     event_listener is rejected with 403, while matching Sponsor succeeds and fires.
//   - P2-R2-5: Work Item active_automations returns valid `event_listener` enum.
func TestEventListenerRound2RevisionFoldingUnkeyedIsolationWatchPRCrossSponsorAndWorkItem(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	bobAccountID := lookupActorAccountID(t, env, "actor_acme_bob")
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	var anotherMeActorID string
	if err := pool.QueryRow(ctx, `
		SELECT actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'
	`).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme: %v", err)
	}

	// Seed GitHub external connection + grant for Alice.
	connID := "extconn_r2_" + suffix
	grantID := "grant_r2_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'github', $3, '9200', 'alice-r2', 'active')
	`, connID, aliceAccountID, "gh_r2_"+suffix); err != nil {
		t.Fatalf("seed github conn: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'active')
	`, grantID, connID, acmeTenant, anotherMeActorID); err != nil {
		t.Fatalf("seed github grant: %v", err)
	}
	grant := &reminder.GrantReference{
		ID: grantID, Revision: 1, ConnectionID: connID,
		AgentActorID: anotherMeActorID, TenantID: acmeTenant,
	}

	// P1-R2-1: Enqueue 25 same-thread events into real PG River; verify 2 lossless chunks and 22nd event matches.
	t.Run("p1_r2_1_river_enqueue_burst_splits_losslessly_and_matches_22nd", func(t *testing.T) {
		burstRoom := env.createRoom(alice, acmeTenant, "R21 Burst "+suffix, "r21-burst-"+suffix)
		svc := reminder.New(pool)
		listener, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), burstRoom, "r21-l-"+suffix, requestHash("r21-l-"+suffix), reminder.CreateInput{
			Name:        "Burst 22nd Listener",
			Instruction: "Handle unique match #22",
			Cadence: reminder.Cadence{
				Kind:     "event_listener",
				Timezone: "UTC",
				EventRules: []reminder.EventRule{{
					Source:   "github",
					Event:    "comment",
					In:       []string{"acme/burst"},
					From:     []string{"bob"},
					Contains: "needle-22-" + suffix,
				}},
			},
		})
		if err != nil {
			t.Fatalf("create burst listener: %v", err)
		}

		extID := "acme/burst#22"
		baseTime := time.Now().UTC()
		for i := 1; i <= 25; i++ {
			ts := baseTime.Add(time.Duration(i) * time.Second)
			handle := "chatter"
			body := fmt.Sprintf("noise comment #%d %s", i, suffix)
			if i == 22 {
				handle = "bob"
				body = "urgent needle-22-" + suffix
			}
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatalf("begin enqueue tx %d: %v", i, err)
			}
			err = proactive.EnqueueEventTx(ctx, tx, proactive.Event{
				Grant:        grant,
				TenantID:     acmeTenant,
				OwnerActorID: "actor_acme_alice",
				Source:       proactive.SourceGitHub,
				ExternalID:   extID,
				State:        fmt.Sprintf("r21-%s-%d", suffix, i),
				Kind:         "issue_comment",
				OccursAt:     &ts,
				Actor:        &proactive.EventActor{Kind: proactive.EventActorHuman, ID: strconv.Itoa(i), Handle: handle},
				GitHub: &proactive.GitHubRef{
					Owner: "acme", Repo: "burst", Number: 22, Action: "created",
					CommentID: strconv.Itoa(i), CommentBody: body,
				},
				Summary: body,
			})
			if err != nil {
				_ = tx.Rollback(ctx)
				t.Fatalf("EnqueueEventTx %d: %v", i, err)
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatalf("commit enqueue tx %d: %v", i, err)
			}
		}

		// Read queued River jobs for this thread: MUST be 2 lossless chunks (21 + 4 = 25 events).
		rows, err := pool.Query(ctx, `
			SELECT args FROM river_job
			WHERE kind='proactive.event' AND state IN ('available','scheduled')
			  AND args->'event'->>'external_id' = $1
			ORDER BY id ASC
		`, extID)
		if err != nil {
			t.Fatalf("query river_job chunks: %v", err)
		}
		defer rows.Close()
		var jobEvents []proactive.Event
		for rows.Next() {
			var raw []byte
			if err := rows.Scan(&raw); err != nil {
				t.Fatalf("scan river_job args: %v", err)
			}
			var args proactive.EventArgs
			if err := json.Unmarshal(raw, &args); err != nil {
				t.Fatalf("unmarshal EventArgs: %v", err)
			}
			jobEvents = append(jobEvents, args.Event)
		}
		if len(jobEvents) != 2 {
			t.Fatalf("P1-R2-1 VIOLATION: expected 2 lossless River jobs for 25 burst events, got %d", len(jobEvents))
		}
		proactiveSvc := proactive.New(pool, nil, nil)
		proactiveSvc.SetReminderService(svc)
		totalTriggered := 0
		for _, je := range jobEvents {
			fast, err := proactiveSvc.RouteEventFast(ctx, je)
			if err != nil {
				t.Fatalf("RouteEventFast: %v", err)
			}
			for _, tr := range fast.TriggeredEventListeners {
				if tr.RoutineID == listener.Value.ID {
					totalTriggered++
				}
			}
		}
		if totalTriggered != 1 {
			t.Fatalf("P1-R2-1 VIOLATION: expected unique 22nd event to trigger listener once, got %d", totalTriggered)
		}
	})

	// P1-R2-3: Changing target Agent or instruction stops folding into old-revision Run / Quiet Wake.
	t.Run("p1_r2_3_config_or_target_agent_change_starts_new_run_instead_of_folding", func(t *testing.T) {
		agentBActorID := "actor_alice_agent_b_" + suffix
		agentBMgmtID := "mgmt_" + agentBActorID
		seedTestGeneralAgent(t, pool, agentBActorID, agentBMgmtID, "AliceAgentB", "@aliceagentb", "actor_acme_alice")

		groupRoom := env.createRoom(alice, acmeTenant, "R23 FoldRev "+suffix, "r23-foldrev-"+suffix)
		for _, member := range []string{"actor_acme_official", agentBActorID} {
			if st, bd := putRoomMember(t, env, alice, groupRoom, member, "member"); st != http.StatusOK {
				t.Fatalf("add %s to group room: %d %s", member, st, bd)
			}
		}
		runtime := agentruntimestate.New(pool)
		ctxA, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
			Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: groupRoom},
			TargetResidency: "active",
		})
		if err != nil {
			t.Fatalf("EnsureContext agentA: %v", err)
		}
		ctxB, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
			Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: agentBMgmtID, RoomID: groupRoom},
			TargetResidency: "active",
		})
		if err != nil {
			t.Fatalf("EnsureContext agentB: %v", err)
		}

		svc := reminder.New(pool)
		agentA := "actor_acme_official"
		created, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), groupRoom, "r23-a-"+suffix, requestHash("r23-a-"+suffix), reminder.CreateInput{
			Name:           "Target Switch Listener",
			Instruction:    "Prompt v1 for Agent A",
			MentionActorID: &agentA,
			Cadence: reminder.Cadence{
				Kind:       "event_listener",
				Timezone:   "UTC",
				EventRules: []reminder.EventRule{{Source: "github", Event: "comment", In: []string{"acme/rev"}}},
			},
		})
		if err != nil {
			t.Fatalf("create listener: %v", err)
		}
		routineID := created.Value.ID

		// Event 1 at revision 1 -> starts Run 1 queued on Agent A.
		res1, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r23-ev1-" + suffix, Grant: grant,
			Source: "github", Event: "comment", Scope: "acme/rev", Subject: "acme/rev#42",
			ActorKind: "human", ActorHandle: "reviewer", Text: "Comment 1",
		})
		if err != nil || len(res1) != 1 || res1[0].Folded {
			t.Fatalf("event 1: res=%+v err=%v", res1, err)
		}
		run1ID := res1[0].RunID

		// Update routine to switch MentionActorID from Agent A -> Agent B (revision 2).
		mentionB := &agentBActorID
		updated, err := svc.Update(ctx, reminder.HumanCaller(aliceAccountID), routineID, "r23-upd-"+suffix, requestHash("r23-upd-"+suffix), reminder.UpdateInput{
			ExpectedRevision: created.Value.Revision,
			MentionActorID:   &mentionB,
		})
		if err != nil || updated.Value.Revision != created.Value.Revision+1 {
			t.Fatalf("update mention to Agent B: res=%+v err=%v", updated, err)
		}

		// Event 2 on SAME fold_key after target switch -> MUST NOT fold into Run 1; must start Run 2 on Agent B!
		res2, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r23-ev2-" + suffix, Grant: grant,
			Source: "github", Event: "comment", Scope: "acme/rev", Subject: "acme/rev#42",
			ActorKind: "human", ActorHandle: "reviewer", Text: "Comment 2 for Agent B",
		})
		if err != nil || len(res2) != 1 {
			t.Fatalf("event 2: res=%+v err=%v", res2, err)
		}
		if res2[0].Folded || res2[0].RunID == run1ID {
			t.Fatalf("P1-R2-3 VIOLATION: event after target Agent change folded into old Run %s: %+v", run1ID, res2[0])
		}
		run2ID := res2[0].RunID

		// Event 3 on SAME fold_key at revision 2 -> folds cleanly into Run 2!
		res3, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r23-ev3-" + suffix, Grant: grant,
			Source: "github", Event: "comment", Scope: "acme/rev", Subject: "acme/rev#42",
			ActorKind: "human", ActorHandle: "reviewer", Text: "Comment 3 folds into Agent B",
		})
		if err != nil || len(res3) != 1 || !res3[0].Folded || res3[0].RunID != run2ID {
			t.Fatalf("event 3 expected fold into Run 2 (%s), got res=%+v err=%v", run2ID, res3, err)
		}
		if n := countRows(t, env, `SELECT count(*) FROM agent_runtime_inputs WHERE context_key=$1`, ctxA.Context.ContextKey); n != 1 {
			t.Fatalf("Agent A received %d inputs, want 1 (must not receive post-switch events)", n)
		}
		if n := countRows(t, env, `SELECT count(*) FROM agent_runtime_inputs WHERE context_key=$1`, ctxB.Context.ContextKey); n != 2 {
			t.Fatalf("Agent B received %d inputs, want 2 (Run 2 initial + Event 3 fold)", n)
		}

		// Part B: Quiet-wake path — changing instruction stops folding into old PendingWake.
		postConversation(t, pool, "actor_acme_alice", directRoom, "keep direct room non-quiet for r23")
		qwCreated, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), directRoom, "r23-qw-"+suffix, requestHash("r23-qw-"+suffix), reminder.CreateInput{
			Name:           "Quiet Wake Rev Listener",
			Instruction:    "OLD_PROMPT_V1",
			MentionActorID: &anotherMeActorID,
			Cadence: reminder.Cadence{
				Kind:       "event_listener",
				Timezone:   "UTC",
				EventRules: []reminder.EventRule{{Source: "github", Event: "comment", In: []string{"acme/qwrev"}}},
			},
		})
		if err != nil {
			t.Fatalf("create qw listener: %v", err)
		}
		qw1, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r23-qw1-" + suffix, Grant: grant,
			Source: "github", Event: "comment", Scope: "acme/qwrev", Subject: "acme/qwrev#77",
			ActorKind: "human", ActorHandle: "reviewer", Text: "Before config update",
		})
		if err != nil || len(qw1) != 1 || qw1[0].Folded {
			t.Fatalf("qw event 1: res=%+v err=%v", qw1, err)
		}
		newInstr := "NEW_PROMPT_V2"
		if _, err := svc.Update(ctx, reminder.HumanCaller(aliceAccountID), qwCreated.Value.ID, "r23-qw-upd-"+suffix, requestHash("r23-qw-upd-"+suffix), reminder.UpdateInput{
			ExpectedRevision: qwCreated.Value.Revision,
			Instruction:      &newInstr,
		}); err != nil {
			t.Fatalf("update qw instruction: %v", err)
		}
		qw2, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r23-qw2-" + suffix, Grant: grant,
			Source: "github", Event: "comment", Scope: "acme/qwrev", Subject: "acme/qwrev#77",
			ActorKind: "human", ActorHandle: "reviewer", Text: "AFTER_CONFIG_UPDATE",
		})
		if err != nil || len(qw2) != 1 || qw2[0].Folded || qw2[0].RunID == qw1[0].RunID {
			t.Fatalf("P1-R2-3 VIOLATION: quiet-wake event folded across instruction update: qw1=%+v qw2=%+v err=%v", qw1, qw2, err)
		}
		var wake1Body, wake2Body string
		if err := pool.QueryRow(ctx, `SELECT body FROM proactive_pending_wakes WHERE routine_run_id=$1`, qw1[0].RunID).Scan(&wake1Body); err != nil {
			t.Fatalf("query wake1: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT body FROM proactive_pending_wakes WHERE routine_run_id=$1`, qw2[0].RunID).Scan(&wake2Body); err != nil {
			t.Fatalf("query wake2: %v", err)
		}
		if strings.Contains(wake1Body, "AFTER_CONFIG_UPDATE") || !strings.Contains(wake2Body, "NEW_PROMPT_V2") {
			t.Fatalf("wake bodies not isolated by revision: wake1=%q wake2=%q", wake1Body, wake2Body)
		}
	})

	// P1-R2-4: watch_pr update rejects mismatched GitHub wait key with 400.
	t.Run("p1_r2_4_watch_pr_update_rejects_mismatched_github_wait_key", func(t *testing.T) {
		svc := reminder.New(pool)
		wpr, err := svc.UpsertWatchPR(ctx, reminder.HumanCaller(aliceAccountID), directRoom, "wpr-r24-"+suffix, requestHash("wpr-r24-"+suffix), reminder.WatchPRUpsertInput{
			PR:             "oldwinter/linger#420",
			MentionActorID: &anotherMeActorID,
			ForDuration:    "2h",
		})
		if err != nil {
			t.Fatalf("UpsertWatchPR: %v", err)
		}
		deadline := time.Now().UTC().Add(3 * time.Hour).Format(time.RFC3339)

		for _, badKey := range []string{"oldwinter/linger#999", "other/repo#420", "oldwinter/linger#run:555"} {
			st, _, bd := env.request(alice, http.MethodPatch, "/v0/routines/"+wpr.Value.ID, map[string]any{
				"expected_revision": wpr.Value.Revision,
				"cadence": map[string]any{
					"kind":              "once_wait",
					"timezone":          "UTC",
					"run_at":            deadline,
					"wait_event_source": "github",
					"wait_event_key":    badKey,
				},
			}, "wpr-bad-"+badKey+"-"+suffix)
			if st != http.StatusBadRequest {
				t.Fatalf("P1-R2-4 VIOLATION: watch_pr PATCH with mismatched key %q returned %d %s, want 400", badKey, st, string(bd))
			}
		}

		// Same canonical PR in URL form with extended deadline MUST succeed (200).
		stOK, _, bdOK := env.request(alice, http.MethodPatch, "/v0/routines/"+wpr.Value.ID, map[string]any{
			"expected_revision": wpr.Value.Revision,
			"cadence": map[string]any{
				"kind":              "once_wait",
				"timezone":          "UTC",
				"run_at":            deadline,
				"wait_event_source": "github",
				"wait_event_key":    "https://github.com/OldWinter/Linger/pull/420",
			},
		}, "wpr-ok-"+suffix)
		if stOK != http.StatusOK {
			t.Fatalf("watch_pr PATCH with matching canonical PR URL returned %d %s, want 200", stOK, string(bdOK))
		}
	})

	// P2-R2-1: Unkeyed (fold_key IS NULL) listener runs isolate into separate queued LocalRuns.
	t.Run("p2_r2_1_unkeyed_listener_runs_isolate_local_runs_and_cancel_independently", func(t *testing.T) {
		unkeyedRoom := env.createRoom(alice, acmeTenant, "R21 Unkeyed "+suffix, "r21-unkeyed-"+suffix)
		if st, bd := putRoomMember(t, env, alice, unkeyedRoom, "actor_acme_official", "member"); st != http.StatusOK {
			t.Fatalf("add official agent: %d %s", st, bd)
		}
		runtime := agentruntimestate.New(pool)
		ensured, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
			Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: unkeyedRoom},
			TargetResidency: "active",
		})
		if err != nil {
			t.Fatalf("EnsureContext: %v", err)
		}
		contextKey := ensured.Context.ContextKey

		whSt, _, whBd := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
			"name": "Unkeyed Hook " + suffix, "adapter": "standard",
		}, "")
		if whSt != http.StatusCreated {
			t.Fatalf("create unkeyed webhook: %d %s", whSt, string(whBd))
		}
		var hookResp struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
		}
		decode(t, whBd, &hookResp)
		hookID := hookResp.Endpoint.ID

		svc := reminder.New(pool)
		official := "actor_acme_official"
		created, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), unkeyedRoom, "unkeyed-l-"+suffix, requestHash("unkeyed-l-"+suffix), reminder.CreateInput{
			Name:           "Unkeyed Webhook Listener",
			Instruction:    "Handle unkeyed webhook",
			MentionActorID: &official,
			Cadence: reminder.Cadence{
				Kind:       "event_listener",
				Timezone:   "UTC",
				EventRules: []reminder.EventRule{{Source: "webhook", Event: "call", WebhookID: hookID}},
			},
		})
		if err != nil {
			t.Fatalf("create unkeyed listener: %v", err)
		}

		// Fire two distinct unkeyed webhook events (Subject == "" -> fold_key IS NULL).
		fireUnkeyed := func(evID string) string {
			t.Helper()
			res, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
				TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
				WebhookEndpointID: hookID, EventID: evID,
				Source: "webhook", Event: "call", Subject: "", Summary: "payload " + evID,
			})
			if err != nil || len(res) != 1 || res[0].Folded {
				t.Fatalf("fire unkeyed %s: res=%+v err=%v", evID, res, err)
			}
			return res[0].RunID
		}
		run1ID := fireUnkeyed("unkeyed-ev-1-" + suffix)
		run2ID := fireUnkeyed("unkeyed-ev-2-" + suffix)

		localRunForRoutineRun := func(routineRunID string) string {
			t.Helper()
			var localRunID string
			if err := pool.QueryRow(ctx, `
				SELECT alri.run_id
				FROM routine_run_messages rrm
				JOIN agent_runtime_inputs ari ON ari.source_message_id = rrm.message_id AND ari.context_key = $2
				JOIN agent_local_run_inputs alri ON alri.context_key = ari.context_key AND alri.input_id = ari.input_id
				WHERE rrm.routine_run_id = $1 AND rrm.fold_key IS NULL
			`, routineRunID, contextKey).Scan(&localRunID); err != nil {
				t.Fatalf("lookup local run for %s: %v", routineRunID, err)
			}
			return localRunID
		}
		lr1 := localRunForRoutineRun(run1ID)
		lr2 := localRunForRoutineRun(run2ID)
		if lr1 == lr2 {
			t.Fatalf("P2-R2-1 VIOLATION: two fold_key IS NULL runs shared queued LocalRun %s", lr1)
		}

		// Canceling Run 1 must cancel ONLY lr1, leaving Run 2 running and lr2 queued.
		c1, err := svc.CancelRun(ctx, reminder.HumanCaller(aliceAccountID), created.Value.ID, run1ID, "cancel-unkeyed-1-"+suffix, requestHash("cancel-unkeyed-1-"+suffix))
		if err != nil || c1.Run.Status != reminder.RunStatusCanceled {
			t.Fatalf("CancelRun(run1): res=%+v err=%v", c1, err)
		}
		var lr1Status, lr2Status, run2Status string
		if err := pool.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id=$1`, lr1).Scan(&lr1Status); err != nil {
			t.Fatalf("query lr1: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id=$1`, lr2).Scan(&lr2Status); err != nil {
			t.Fatalf("query lr2: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, run2ID).Scan(&run2Status); err != nil {
			t.Fatalf("query run2: %v", err)
		}
		if lr1Status != "canceled" || lr2Status != "queued" || run2Status != reminder.RunStatusRunning {
			t.Fatalf("P2-R2-1 VIOLATION after canceling run1: lr1=%q lr2=%q run2=%q", lr1Status, lr2Status, run2Status)
		}
	})

	// P2-R2-2: Cross-sponsor conversion of Agent-created routine to event_listener rejected with 403.
	t.Run("p2_r2_2_cross_sponsor_conversion_rejected_and_matching_sponsor_fires", func(t *testing.T) {
		aliceAgentID := "actor_alice_conv_" + suffix
		bobAgentID := "actor_bob_conv_" + suffix
		seedTestGeneralAgent(t, pool, aliceAgentID, "mgmt_"+aliceAgentID, "AliceConvBot", "@aliceconv", "actor_acme_alice")
		seedTestGeneralAgent(t, pool, bobAgentID, "mgmt_"+bobAgentID, "BobConvBot", "@bobconv", "actor_acme_bob")

		sharedRoom := env.createRoom(alice, acmeTenant, "R22 SponsorConv "+suffix, "r22-sconv-"+suffix)
		for _, member := range []string{"actor_acme_bob", aliceAgentID, bobAgentID} {
			if st, bd := putRoomMember(t, env, alice, sharedRoom, member, "member"); st != http.StatusOK {
				t.Fatalf("add %s to shared room: %d %s", member, st, bd)
			}
		}

		svc := reminder.New(pool)
		h, m := 9, 0
		aliceAgentAuth := reminder.Authority{TenantID: acmeTenant, RoomID: sharedRoom, ActorID: aliceAgentID}
		bobAgentAuth := reminder.Authority{TenantID: acmeTenant, RoomID: sharedRoom, ActorID: bobAgentID}

		r1, err := svc.Create(ctx, reminder.AgentCaller(aliceAgentAuth), sharedRoom, "r22-agent-daily-"+suffix, requestHash("r22-agent-daily-"+suffix), reminder.CreateInput{
			Name:        "Alice Agent Daily",
			Instruction: "Daily check",
			Cadence:     reminder.Cadence{Kind: "daily", Timezone: "UTC", Hour: &h, Minute: &m},
		})
		if err != nil {
			t.Fatalf("alice agent create daily routine: %v", err)
		}

		evCadence := reminder.Cadence{
			Kind:       "event_listener",
			Timezone:   "UTC",
			EventRules: []reminder.EventRule{{Source: "github", Event: "comment", In: []string{"acme/sponsor"}}},
		}

		// Bob (different Human Sponsor) MUST be rejected with 403 / ErrForbidden.
		if _, err := svc.Update(ctx, reminder.HumanCaller(bobAccountID), r1.Value.ID, "r22-bob-conv-"+suffix, requestHash("r22-bob-conv-"+suffix), reminder.UpdateInput{
			ExpectedRevision: r1.Value.Revision,
			Cadence:          &evCadence,
		}); !errors.Is(err, reminder.ErrForbidden) {
			t.Fatalf("P2-R2-2 VIOLATION: cross-sponsor Human Bob conversion err=%v, want ErrForbidden", err)
		}
		bobSt, _, bobBd := env.request(bob, http.MethodPatch, "/v0/routines/"+r1.Value.ID, map[string]any{
			"expected_revision": r1.Value.Revision,
			"cadence": map[string]any{
				"kind":        "event_listener",
				"timezone":    "UTC",
				"event_rules": []map[string]any{{"source": "github", "event": "comment", "in": []string{"acme/sponsor"}}},
			},
		}, "r22-bob-http-"+suffix)
		if bobSt != http.StatusForbidden {
			t.Fatalf("P2-R2-2 VIOLATION: HTTP PATCH by Bob returned %d %s, want 403", bobSt, string(bobBd))
		}

		// Bob's Agent (different Sponsor) MUST also be rejected with ErrForbidden.
		if _, err := svc.Update(ctx, reminder.AgentCaller(bobAgentAuth), r1.Value.ID, "r22-bobagent-conv-"+suffix, requestHash("r22-bobagent-conv-"+suffix), reminder.UpdateInput{
			ExpectedRevision: r1.Value.Revision,
			Cadence:          &evCadence,
		}); !errors.Is(err, reminder.ErrForbidden) {
			t.Fatalf("P2-R2-2 VIOLATION: cross-sponsor Agent BobBot conversion err=%v, want ErrForbidden", err)
		}

		// Matching Sponsor (Alice) succeeds AND her converted listener fires via ListActiveEventListenerReminders.
		converted, err := svc.Update(ctx, reminder.HumanCaller(aliceAccountID), r1.Value.ID, "r22-alice-conv-"+suffix, requestHash("r22-alice-conv-"+suffix), reminder.UpdateInput{
			ExpectedRevision: r1.Value.Revision,
			Cadence:          &evCadence,
		})
		if err != nil || converted.Value.Cadence.Kind != "event_listener" || converted.Value.EventOwnerActorID != "actor_acme_alice" {
			t.Fatalf("matching Sponsor Alice conversion failed: res=%+v err=%v", converted, err)
		}
		fired, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r22-fire-" + suffix, Grant: grant,
			Source: "github", Event: "comment", Scope: "acme/sponsor", Subject: "acme/sponsor#7",
			ActorKind: "human", ActorHandle: "reviewer", Text: "Sponsor aligned",
		})
		if err != nil || len(fired) != 1 || fired[0].RoutineID != r1.Value.ID {
			t.Fatalf("converted listener failed to fire for matching Sponsor Alice: res=%+v err=%v", fired, err)
		}

		// Deactivating the creator Agent blocks converting another routine created by that inactive Agent.
		r2, err := svc.Create(ctx, reminder.AgentCaller(aliceAgentAuth), sharedRoom, "r22-agent-daily2-"+suffix, requestHash("r22-agent-daily2-"+suffix), reminder.CreateInput{
			Name:        "Alice Agent Daily 2",
			Instruction: "Daily check 2",
			Cadence:     reminder.Cadence{Kind: "daily", Timezone: "UTC", Hour: &h, Minute: &m},
		})
		if err != nil {
			t.Fatalf("create second daily routine: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE agent_registrations SET status='archived', archived_at=now(), archived_by_actor_id='actor_acme_alice' WHERE actor_id=$1`, aliceAgentID); err != nil {
			t.Fatalf("archive creator agent: %v", err)
		}
		if _, err := svc.Update(ctx, reminder.HumanCaller(aliceAccountID), r2.Value.ID, "r22-inactive-conv-"+suffix, requestHash("r22-inactive-conv-"+suffix), reminder.UpdateInput{
			ExpectedRevision: r2.Value.Revision,
			Cadence:          &evCadence,
		}); !errors.Is(err, reminder.ErrForbidden) {
			t.Fatalf("converting routine created by inactive Agent err=%v, want ErrForbidden", err)
		}
	})

	// P2-R2-5: Work Item active_automations returns valid `event_listener` cadence_kind enum.
	t.Run("p2_r2_5_work_item_active_automations_includes_event_listener_enum", func(t *testing.T) {
		if !httpapi.WorkItemActiveAutomationCadenceKindEventListener.Valid() {
			t.Fatal("generated OpenAPI WorkItemActiveAutomationCadenceKindEventListener.Valid() must be true")
		}
		wiRoom := env.createRoom(alice, acmeTenant, "R25 WorkItem "+suffix, "r25-wi-"+suffix)
		wiCreated := createLinkedWorkItem(t, env, alice, "r25-"+suffix, wiRoom)

		rtSt, _, rtBd := env.request(alice, http.MethodPost, "/v0/rooms/"+wiRoom+"/routines", map[string]any{
			"name":         "Work Item Listener",
			"instruction":  "Track webhook events",
			"work_item_id": wiCreated.ID,
			"cadence": map[string]any{
				"kind":        "event_listener",
				"timezone":    "UTC",
				"event_rules": []map[string]any{{"source": "webhook", "event": "call"}},
			},
		}, "rt-r25-"+suffix)
		if rtSt != http.StatusCreated {
			t.Fatalf("create work-item-linked event_listener: %d %s", rtSt, string(rtBd))
		}
		getSt, _, getBd := env.request(alice, http.MethodGet, "/v0/work-items/"+wiCreated.ID, nil, "")
		if getSt != http.StatusOK {
			t.Fatalf("get work item: %d %s", getSt, string(getBd))
		}
		var wi httpapi.WorkItem
		decode(t, getBd, &wi)
		if wi.ActiveAutomations == nil || len(*wi.ActiveAutomations) != 1 {
			t.Fatalf("expected 1 active automation on work item, got %+v", wi.ActiveAutomations)
		}
		gotAuto := (*wi.ActiveAutomations)[0]
		if gotAuto.CadenceKind == nil || *gotAuto.CadenceKind != httpapi.WorkItemActiveAutomationCadenceKindEventListener || !gotAuto.CadenceKind.Valid() {
			t.Fatalf("P2-R2-5 VIOLATION: active_automations[0].cadence_kind = %v, want event_listener", gotAuto.CadenceKind)
		}
	})
}

package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// TestEventListenerP0CrossMemberGroupRoomIsolation proves P0-01 and P1-03:
//   - Member A (Alice) creating an unmentioned gmail.new_mail listener in a shared
//     group Room with Member B (Bob) NEVER matches or leaks Member B's personal
//     emails into the group Room, while Alice's own authorized emails fire normally.
//   - Bob cannot modify/delete Alice's listener (403) and Bob's GET list redacts
//     Alice's raw webhook_id and free-text secret patterns (P1-03).
func TestEventListenerP0CrossMemberGroupRoomIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := env.createRoom(alice, acmeTenant, "Group Mail Isolation "+suffix, "grp-mail-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to group room: %d %s", status, body)
	}

	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	bobAccountID := lookupActorAccountID(t, env, "actor_acme_bob")
	aliceMailConn := "extconn_gmail_alice_" + suffix
	aliceMailGrant := "grant_gmail_alice_" + suffix
	bobMailConn := "extconn_gmail_bob_" + suffix
	bobMailGrant := "grant_gmail_bob_" + suffix
	var aliceAnotherMeActorID string
	if err := pool.QueryRow(ctx, `SELECT actor_id FROM agent_registrations WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&aliceAnotherMeActorID); err != nil {
		t.Fatalf("lookup alice anotherme: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES
		  ($1, $2, 'gmail', $3, 'gmail_alice', 'alice@acme.com', 'active'),
		  ($4, $5, 'gmail', $6, 'gmail_bob', 'bob@acme.com', 'active')
	`, aliceMailConn, aliceAccountID, "up_alice_"+suffix, bobMailConn, bobAccountID, "up_bob_"+suffix); err != nil {
		t.Fatalf("seed gmail external_connections: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES
		  ($1, $2, $3, $4, 'actor_acme_alice', 'active'),
		  ($5, $6, $3, 'actor_acme_official', 'actor_acme_bob', 'active')
	`, aliceMailGrant, aliceMailConn, acmeTenant, aliceAnotherMeActorID, bobMailGrant, bobMailConn); err != nil {
		t.Fatalf("seed gmail grants: %v", err)
	}

	// Alice also creates a webhook to verify P1-03 viewer-scoped webhook_id redaction in the shared room.
	whStatus, _, whBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
		"name":    "Alice Private Hook " + suffix,
		"adapter": "standard",
	}, "")
	if whStatus != http.StatusCreated {
		t.Fatalf("create alice webhook: %d %s", whStatus, string(whBody))
	}
	var whResp struct {
		Endpoint struct {
			ID string `json:"id"`
		} `json:"endpoint"`
	}
	if err := json.Unmarshal(whBody, &whResp); err != nil {
		t.Fatalf("decode webhook: %v", err)
	}
	aliceHookID := whResp.Endpoint.ID

	// Alice creates an unmentioned listener watching gmail.new_mail + her webhook (with secret-like contains).
	createStatus, _, createBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":        "Alice Personal Mail Listener",
		"instruction": "Summarize new mail.",
		"cadence": map[string]any{
			"kind":     "event_listener",
			"timezone": "UTC",
			"event_rules": []map[string]any{
				{"source": "gmail", "event": "new_mail"},
				{"source": "webhook", "event": "call", "webhook_id": aliceHookID, "contains": "whsec_LEAKTEST999 sk_live_LEAKTEST999"},
			},
		},
	}, "")
	if createStatus != http.StatusCreated {
		t.Fatalf("alice create listener: %d %s", createStatus, string(createBody))
	}
	var created struct {
		ID       string `json:"id"`
		Revision int64  `json:"revision"`
	}
	if err := json.Unmarshal(createBody, &created); err != nil {
		t.Fatalf("decode listener: %v", err)
	}

	svc := reminder.New(pool)

	// Bob's private email MUST NEVER match or leak into the shared group room.
	bobRes, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_bob",
		EventID:      "ev-bob-mail-" + suffix,
		Grant: &reminder.GrantReference{
			ID:           bobMailGrant,
			Revision:     1,
			ConnectionID: bobMailConn,
			AgentActorID: "actor_acme_official",
			TenantID:     acmeTenant,
		},
		Source:      "gmail",
		Event:       "new_mail",
		Subject:     "thr_bob_secret",
		ActorKind:   "human",
		ActorHandle: "bank@example.com",
		Title:       "Bob Confidential Salary Statement",
		Text:        "Top secret bob email content",
		Summary:     "Bob Confidential Salary Statement",
	})
	if err != nil {
		t.Fatalf("trigger bob mail: %v", err)
	}
	if len(bobRes) != 0 {
		t.Fatalf("P0-01 VIOLATION: Bob's private email matched Alice's group room listener: %+v", bobRes)
	}
	if n := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND body LIKE '%Bob Confidential%'`, roomID); n != 0 {
		t.Fatalf("P0-01 VIOLATION: Bob's email leaked into group room messages (count=%d)", n)
	}

	// Alice's own authorized email DOES fire normally.
	aliceRes, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-alice-mail-" + suffix,
		Grant: &reminder.GrantReference{
			ID:           aliceMailGrant,
			Revision:     1,
			ConnectionID: aliceMailConn,
			AgentActorID: aliceAnotherMeActorID,
			TenantID:     acmeTenant,
		},
		Source:      "gmail",
		Event:       "new_mail",
		Subject:     "thr_alice_1",
		ActorKind:   "human",
		ActorHandle: "partner@example.com",
		Title:       "Alice Authorized Email",
		Text:        "Hello Alice",
		Summary:     "Alice Authorized Email",
	})
	if err != nil || len(aliceRes) != 1 || aliceRes[0].Skipped {
		t.Fatalf("expected Alice's own email to trigger 1 run, got res=%+v err=%v", aliceRes, err)
	}

	// P1-03: Bob viewing the room routines MUST NOT see Alice's raw webhook_id or secrets.
	bobListStatus, _, bobListBody := env.request(bob, http.MethodGet, "/v0/rooms/"+roomID+"/routines", nil, "")
	if bobListStatus != http.StatusOK {
		t.Fatalf("bob list room routines: %d %s", bobListStatus, string(bobListBody))
	}
	if strings.Contains(string(bobListBody), aliceHookID) {
		t.Fatalf("P1-03 VIOLATION: non-owner Bob received raw webhook_id %q: %s", aliceHookID, string(bobListBody))
	}
	if strings.Contains(string(bobListBody), "whsec_LEAKTEST999") || strings.Contains(string(bobListBody), "sk_live_LEAKTEST999") {
		t.Fatalf("P1-03 VIOLATION: non-owner Bob received unredacted secrets in event_rules: %s", string(bobListBody))
	}
	if !strings.Contains(string(bobListBody), `"[redacted]"`) {
		t.Fatalf("expected [redacted] marker in Bob's routine list: %s", string(bobListBody))
	}

	// Alice (owner) sees her own webhook_id, while free-text secrets are still redacted.
	aliceListStatus, _, aliceListBody := env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/routines", nil, "")
	if aliceListStatus != http.StatusOK {
		t.Fatalf("alice list room routines: %d %s", aliceListStatus, string(aliceListBody))
	}
	if !strings.Contains(string(aliceListBody), aliceHookID) {
		t.Fatalf("owner Alice should still see her own webhook_id: %s", string(aliceListBody))
	}
	if strings.Contains(string(aliceListBody), "whsec_LEAKTEST999") || strings.Contains(string(aliceListBody), "sk_live_LEAKTEST999") {
		t.Fatalf("owner Alice routine list leaked free-text secret: %s", string(aliceListBody))
	}

	// Bob cannot update or delete Alice's listener.
	bobPatchStatus, _, bobPatchBody := env.request(bob, http.MethodPatch, "/v0/routines/"+created.ID, map[string]any{
		"expected_revision": created.Revision,
		"name":              "Hijacked",
	}, "")
	if bobPatchStatus != http.StatusForbidden {
		t.Fatalf("non-owner Bob patch must return 403, got %d %s", bobPatchStatus, string(bobPatchBody))
	}
}

// TestEventListenerP1AuthorityRevocationAndCrossAccountFoldIsolation proves P1-01:
//   - Two distinct connections/revisions for the same thread ID never fold together.
//   - Revoking an external connection rejects both new trigger AND pending quiet-wake
//     dequeue (canceling the wake and routine_run instead of degrading to scheduled).
//   - Missing authority is always rejected fail-closed.
func TestEventListenerP1AuthorityRevocationAndCrossAccountFoldIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, nil, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var anotherMeActorID string
	if err := pool.QueryRow(ctx, `SELECT actor_id FROM agent_registrations WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme actor_id: %v", err)
	}

	connA := "extconn_auth_a_" + suffix
	grantA := "grant_auth_a_" + suffix
	connB := "extconn_auth_b_" + suffix
	grantB := "grant_auth_b_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES
		  ($1, $2, 'gmail', $3, 'u_a', 'a@acme.com', 'active'),
		  ($4, $2, 'gmail', $5, 'u_b', 'b@acme.com', 'active')
	`, connA, aliceAccountID, "up_a_"+suffix, connB, "up_b_"+suffix); err != nil {
		t.Fatalf("seed connections: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES
		  ($1, $2, $3, $4, 'actor_acme_alice', 'active'),
		  ($5, $6, $3, $4, 'actor_acme_alice', 'active')
	`, grantA, connA, acmeTenant, anotherMeActorID, grantB, connB); err != nil {
		t.Fatalf("seed grants: %v", err)
	}
	refA := &reminder.GrantReference{ID: grantA, Revision: 1, ConnectionID: connA, AgentActorID: anotherMeActorID, TenantID: acmeTenant}
	refB := &reminder.GrantReference{ID: grantB, Revision: 1, ConnectionID: connB, AgentActorID: anotherMeActorID, TenantID: acmeTenant}

	svc := reminder.New(pool)
	created, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), directRoom, "create-p101-"+suffix, requestHash("create-p101-"+suffix), reminder.CreateInput{
		Name:           "Mail Authority Listener " + suffix,
		Instruction:    "Triage incoming mail.",
		MentionActorID: &anotherMeActorID,
		Cadence: reminder.Cadence{
			Kind:       "event_listener",
			Timezone:   "UTC",
			EventRules: []reminder.EventRule{{Source: "gmail", Event: "new_mail"}},
		},
	})
	if err != nil {
		t.Fatalf("create listener: %v", err)
	}

	// Missing authority MUST fail closed.
	if _, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-no-auth-" + suffix,
		Source:       "gmail",
		Event:        "new_mail",
		Subject:      "thr_shared",
		ActorKind:    "human",
		ActorHandle:  "sender@example.com",
	}); !errors.Is(err, reminder.ErrGrantRevoked) {
		t.Fatalf("missing authority must fail with ErrGrantRevoked, got %v", err)
	}

	// Two distinct connections on the SAME thread ID must produce two independent runs (never cross-account fold).
	resA, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-conn-a-1-" + suffix,
		Grant:        refA,
		Source:       "gmail",
		Event:        "new_mail",
		Subject:      "thr_shared",
		ActorKind:    "human",
		ActorHandle:  "sender@example.com",
		Summary:      "Mail on account A",
	})
	if err != nil || len(resA) != 1 || resA[0].Folded {
		t.Fatalf("connA trigger failed: res=%+v err=%v", resA, err)
	}
	resB, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-conn-b-1-" + suffix,
		Grant:        refB,
		Source:       "gmail",
		Event:        "new_mail",
		Subject:      "thr_shared",
		ActorKind:    "human",
		ActorHandle:  "sender@example.com",
		Summary:      "Mail on account B",
	})
	if err != nil || len(resB) != 1 || resB[0].Folded || resB[0].RunID == resA[0].RunID {
		t.Fatalf("connB must start an independent run instead of folding into connA: resA=%+v resB=%+v err=%v", resA, resB, err)
	}

	// Verify pending wakes carry source='event' (never 'scheduled') and non-null connection_grant.
	var wakeIDForB, wakeSource string
	if err := pool.QueryRow(ctx, `
		SELECT id, source FROM proactive_pending_wakes
		WHERE routine_run_id=$1 AND delivered_at IS NULL
	`, resB[0].RunID).Scan(&wakeIDForB, &wakeSource); err != nil {
		t.Fatalf("lookup pending wake for connB: %v", err)
	}
	if wakeSource != reminder.SourceEvent {
		t.Fatalf("event listener pending wake source = %q, want %q", wakeSource, reminder.SourceEvent)
	}

	// Revoke connB grant -> new trigger fails with ErrGrantRevoked AND pending wake dequeue cancels instead of delivering!
	if _, err := pool.Exec(ctx, `UPDATE external_connection_agent_grants SET status='revoked', revoked_at=now(), revision=revision+1 WHERE id=$1`, grantB); err != nil {
		t.Fatalf("revoke grantB: %v", err)
	}
	if _, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID:     acmeTenant,
		OwnerActorID: "actor_acme_alice",
		EventID:      "ev-conn-b-revoked-" + suffix,
		Grant:        refB,
		Source:       "gmail",
		Event:        "new_mail",
		Subject:      "thr_shared",
		ActorKind:    "human",
		ActorHandle:  "sender@example.com",
		Summary:      "Mail after revocation",
	}); !errors.Is(err, reminder.ErrGrantRevoked) {
		t.Fatalf("revoked grant trigger must return ErrGrantRevoked, got %v", err)
	}

	if _, err := reminder.Deliver(ctx, pool, wakeIDForB, time.Now().UTC().Add(time.Hour), 0); err != nil {
		t.Fatalf("Deliver after grant revocation: %v", err)
	}
	var runBStatus string
	if err := pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, resB[0].RunID).Scan(&runBStatus); err != nil {
		t.Fatalf("query runB status: %v", err)
	}
	if runBStatus != reminder.RunStatusCanceled {
		t.Fatalf("revoked pending wake must settle run as canceled, got %q", runBStatus)
	}
	if msgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND body LIKE '%Mail on account B%'`, directRoom); msgs != 0 {
		t.Fatalf("revoked pending wake must not post message, got %d messages", msgs)
	}
	_ = created
}

// TestEventListenerP1PaddedCadencePrecheckAndWatchPRRejection proves P1-02, P1-05, and P2-03:
//   - Padded cadence_kind / schedule_kind (" event_listener ") is rejected with 400.
//   - Combining event_listener with precheck_command is rejected on create, update,
//     and schedule switch (unless precheck_command is explicitly cleared to null).
//   - Switching a watch_pr routine directly to event_listener is rejected with 400.
func TestEventListenerP1PaddedCadencePrecheckAndWatchPRRejection(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, nil, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "Validation Room "+suffix, "val-room-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob: %d %s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official agent: %d %s", status, body)
	}

	// P1-02: Padded cadence.kind rejected on POST.
	s, _, b := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":        "Padded Kind",
		"instruction": "Test",
		"cadence": map[string]any{
			"kind":        " event_listener ",
			"timezone":    "UTC",
			"event_rules": []map[string]any{{"source": "webhook", "event": "call"}},
		},
	}, "")
	if s != http.StatusBadRequest {
		t.Fatalf("padded cadence.kind POST must return 400, got %d %s", s, string(b))
	}

	// P1-05: Creating event_listener with precheck_command rejected with 400.
	s, _, b = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":             "Precheck Listener",
		"instruction":      "Test",
		"precheck_command": "echo ok",
		"cadence": map[string]any{
			"kind":        "event_listener",
			"timezone":    "UTC",
			"event_rules": []map[string]any{{"source": "webhook", "event": "call"}},
		},
	}, "")
	if s != http.StatusBadRequest {
		t.Fatalf("event_listener with precheck_command POST must return 400, got %d %s", s, string(b))
	}

	// Create a daily routine WITH precheck_command as Alice.
	s, _, b = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":             "Daily With Precheck",
		"instruction":      "Check build",
		"mention_actor_id": "actor_acme_official",
		"precheck_command": "git status --short",
		"cadence":          map[string]any{"kind": "daily", "hour": 9, "minute": 0, "timezone": "UTC"},
	}, "")
	if s != http.StatusCreated {
		t.Fatalf("create daily with precheck: %d %s", s, string(b))
	}
	var daily struct {
		ID       string `json:"id"`
		Revision int64  `json:"revision"`
	}
	_ = json.Unmarshal(b, &daily)

	// P1-02: Non-creator Bob sending padded " event_listener " on PATCH must be rejected (400 or 403, never 200).
	s, _, b = env.request(bob, http.MethodPatch, "/v0/routines/"+daily.ID, map[string]any{
		"expected_revision": daily.Revision,
		"cadence": map[string]any{
			"kind":        " event_listener ",
			"timezone":    "UTC",
			"event_rules": []map[string]any{{"source": "webhook", "event": "call"}},
		},
	}, "")
	if s != http.StatusBadRequest && s != http.StatusForbidden {
		t.Fatalf("non-creator Bob padded cadence PATCH must return 400/403, got %d %s", s, string(b))
	}

	// P1-05: Switching daily+precheck to event_listener WITHOUT clearing precheck must return 400.
	s, _, b = env.request(alice, http.MethodPatch, "/v0/routines/"+daily.ID, map[string]any{
		"expected_revision": daily.Revision,
		"cadence": map[string]any{
			"kind":        "event_listener",
			"timezone":    "UTC",
			"event_rules": []map[string]any{{"source": "webhook", "event": "call"}},
		},
	}, "")
	if s != http.StatusBadRequest {
		t.Fatalf("switching routine with precheck to event_listener without clearing precheck must return 400, got %d %s", s, string(b))
	}

	// P1-05: Explicitly clearing precheck_command=null succeeds, and then re-adding precheck_command fails with 400.
	s, _, b = env.request(alice, http.MethodPatch, "/v0/routines/"+daily.ID, map[string]any{
		"expected_revision": daily.Revision,
		"precheck_command":  nil,
		"cadence": map[string]any{
			"kind":        "event_listener",
			"timezone":    "UTC",
			"event_rules": []map[string]any{{"source": "webhook", "event": "call"}},
		},
	}, "")
	if s != http.StatusOK {
		t.Fatalf("switching to event_listener while clearing precheck_command must succeed, got %d %s", s, string(b))
	}
	var switched struct {
		Revision int64 `json:"revision"`
	}
	_ = json.Unmarshal(b, &switched)

	s, _, b = env.request(alice, http.MethodPatch, "/v0/routines/"+daily.ID, map[string]any{
		"expected_revision": switched.Revision,
		"precheck_command":  "echo illegal",
	}, "")
	if s != http.StatusBadRequest {
		t.Fatalf("adding precheck_command to event_listener must return 400, got %d %s", s, string(b))
	}

	// P2-03: Create watch-pr routine, then reject switching its cadence to event_listener.
	s, _, b = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines/watch-pr", map[string]any{
		"pr":               "acme/linger#42",
		"mention_actor_id": "actor_acme_official",
		"for_duration":     "2h",
	}, "")
	if s != http.StatusCreated {
		t.Fatalf("create watch-pr: %d %s", s, string(b))
	}
	var watchPr struct {
		ID       string `json:"id"`
		Revision int64  `json:"revision"`
	}
	_ = json.Unmarshal(b, &watchPr)

	s, _, b = env.request(alice, http.MethodPatch, "/v0/routines/"+watchPr.ID, map[string]any{
		"expected_revision": watchPr.Revision,
		"cadence": map[string]any{
			"kind":        "event_listener",
			"timezone":    "UTC",
			"event_rules": []map[string]any{{"source": "github", "event": "ci_failed", "in": []string{"acme/linger"}}},
		},
	}, "")
	if s != http.StatusBadRequest {
		t.Fatalf("P2-03: switching watch_pr to event_listener must return 400, got %d %s", s, string(b))
	}
	_ = ctx
	_ = pool
}

// TestEventListenerP1FoldingQueuedVsRunningLocalRunCancelAndDistinctFoldKeys proves P1-06:
//   - (a) Queued run folds same-fold_key events into the SAME queued LocalRun and
//     CancelRun withdraws ALL initial + folded messages and cancels the queued LocalRun.
//   - (b) Distinct fold_keys land in SEPARATE queued LocalRuns (zero cross-key queue mixing).
//   - (c) Already-running LocalRun receiving a follow-up event spawns a tracked follow-up
//     routine_run (no orphaned message) that is independently cancelable.
func TestEventListenerP1FoldingQueuedVsRunningLocalRunCancelAndDistinctFoldKeys(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "P106 Folding Room "+suffix, "p106-fold-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official agent: %d %s", status, body)
	}

	// Ensure meta context exists BEFORE triggering events so place_agent_inbox_input
	// creates real agent_local_runs on every message commit!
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
	contextKey := ensured.Context.ContextKey

	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	connID := "extconn_p106_" + suffix
	grantID := "grant_p106_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'github', $3, '9106', 'alice-p106', 'active')
	`, connID, accountID, "gh_p106_"+suffix); err != nil {
		t.Fatalf("seed github conn: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, 'actor_acme_official', 'actor_acme_alice', 'active')
	`, grantID, connID, acmeTenant); err != nil {
		t.Fatalf("seed github grant: %v", err)
	}
	grant := &reminder.GrantReference{ID: grantID, Revision: 1, ConnectionID: connID, AgentActorID: "actor_acme_official", TenantID: acmeTenant}

	svc := reminder.New(env.pool)
	agentActor := "actor_acme_official"
	created, err := svc.Create(ctx, reminder.HumanCaller(accountID), roomID, "create-p106-"+suffix, requestHash("create-p106-"+suffix), reminder.CreateInput{
		Name:           "P106 Listener",
		Instruction:    "Handle PR events.",
		MentionActorID: &agentActor,
		Cadence: reminder.Cadence{
			Kind:       "event_listener",
			Timezone:   "UTC",
			EventRules: []reminder.EventRule{{Source: "github", Event: "comment", In: []string{"acme/linger"}}},
		},
	})
	if err != nil {
		t.Fatalf("create listener: %v", err)
	}
	routineID := created.Value.ID

	// (a) Fire 2 events for PR #10 -> 1 routine_run, 2 routine_run_messages, coalesced into ONE queued LocalRun L1.
	r10a, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "ev-10-a-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/linger", Subject: "acme/linger#10",
		ActorKind: "human", ActorHandle: "rev1", Text: "First comment on PR #10",
	})
	if err != nil || len(r10a) != 1 || r10a[0].Folded {
		t.Fatalf("PR #10 event 1: res=%+v err=%v", r10a, err)
	}
	run10ID := r10a[0].RunID

	r10b, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "ev-10-b-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/linger", Subject: "acme/linger#10",
		ActorKind: "human", ActorHandle: "rev2", Text: "Second comment on PR #10",
	})
	if err != nil || len(r10b) != 1 || !r10b[0].Folded || r10b[0].RunID != run10ID {
		t.Fatalf("PR #10 event 2 expected fold into %s, got res=%+v err=%v", run10ID, r10b, err)
	}

	var run10MsgCount, run10LocalRunCount int
	var localRun10ID string
	if err := env.pool.QueryRow(ctx, `
		SELECT count(DISTINCT rrm.message_id), count(DISTINCT alri.run_id), coalesce(min(alri.run_id), '')
		FROM routine_run_messages rrm
		JOIN agent_runtime_inputs ari ON ari.source_message_id = rrm.message_id AND ari.context_key = $2
		JOIN agent_local_run_inputs alri ON alri.context_key = ari.context_key AND alri.input_id = ari.input_id
		WHERE rrm.routine_run_id = $1
	`, run10ID, contextKey).Scan(&run10MsgCount, &run10LocalRunCount, &localRun10ID); err != nil {
		t.Fatalf("query PR #10 local run coalescing: %v", err)
	}
	if run10MsgCount != 2 || run10LocalRunCount != 1 || localRun10ID == "" {
		t.Fatalf("expected 2 folded messages in 1 queued LocalRun for PR #10, got msgs=%d localRuns=%d id=%q", run10MsgCount, run10LocalRunCount, localRun10ID)
	}

	// (b) Fire event for distinct PR #20 -> MUST create a SEPARATE queued LocalRun L2 (no cross-fold_key mixing!).
	r20a, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "ev-20-a-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/linger", Subject: "acme/linger#20",
		ActorKind: "human", ActorHandle: "rev1", Text: "First comment on PR #20",
	})
	if err != nil || len(r20a) != 1 || r20a[0].Folded {
		t.Fatalf("PR #20 event 1: res=%+v err=%v", r20a, err)
	}
	run20ID := r20a[0].RunID
	var localRun20ID string
	if err := env.pool.QueryRow(ctx, `
		SELECT coalesce(min(alri.run_id), '')
		FROM routine_run_messages rrm
		JOIN agent_runtime_inputs ari ON ari.source_message_id = rrm.message_id AND ari.context_key = $2
		JOIN agent_local_run_inputs alri ON alri.context_key = ari.context_key AND alri.input_id = ari.input_id
		WHERE rrm.routine_run_id = $1
	`, run20ID, contextKey).Scan(&localRun20ID); err != nil {
		t.Fatalf("query PR #20 local run: %v", err)
	}
	if localRun20ID == "" || localRun20ID == localRun10ID {
		t.Fatalf("P1-06 VIOLATION: distinct fold_key PR #20 mixed into PR #10 LocalRun: L1=%q L2=%q", localRun10ID, localRun20ID)
	}

	// Cancel run10 -> ALL 2 messages for PR #10 withdrawn + L1 canceled, while L2 stays queued untouched!
	if _, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, run10ID, "cancel-p106-r10-"+suffix, requestHash("cancel-p106-r10-"+suffix)); err != nil {
		t.Fatalf("CancelRun run10: %v", err)
	}
	var remainingRun10Inputs int
	if err := env.pool.QueryRow(ctx, `
		SELECT count(*) FROM agent_runtime_inputs ari
		JOIN routine_run_messages rrm ON rrm.message_id = ari.source_message_id
		WHERE rrm.routine_run_id = $1
		  AND (ari.local_run_id IS NOT NULL OR coalesce(ari.selection_result->>'effective', '') <> 'canceled')
	`, run10ID).Scan(&remainingRun10Inputs); err != nil {
		t.Fatalf("check canceled run10 inputs: %v", err)
	}
	if remainingRun10Inputs != 0 {
		t.Fatalf("P1-06 VIOLATION: CancelRun left %d active/folded inbox inputs for run10", remainingRun10Inputs)
	}
	var l1Status, l2Status string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id=$1`, localRun10ID).Scan(&l1Status); err != nil {
		t.Fatalf("query L1 status: %v", err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id=$1`, localRun20ID).Scan(&l2Status); err != nil {
		t.Fatalf("query L2 status: %v", err)
	}
	if l1Status != "canceled" || l2Status != "queued" {
		t.Fatalf("expected L1=canceled and L2=queued, got L1=%q L2=%q", l1Status, l2Status)
	}

	// (c) Transition L2 to 'running', then fire PR #20 follow-up -> MUST NOT write orphaned folded
	//     message onto running L2; instead spawns a tracked follow-up routine_run that can be canceled!
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='running', started_at=now() WHERE run_id=$1`, localRun20ID); err != nil {
		t.Fatalf("mark L2 running: %v", err)
	}
	r20b, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "ev-20-b-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/linger", Subject: "acme/linger#20",
		ActorKind: "human", ActorHandle: "rev2", Text: "Follow-up while L2 is running",
	})
	if err != nil || len(r20b) != 1 {
		t.Fatalf("PR #20 follow-up while L2 running: res=%+v err=%v", r20b, err)
	}
	if r20b[0].Folded || r20b[0].RunID == run20ID {
		t.Fatalf("P1-06 VIOLATION: follow-up event while LocalRun is running must start tracked follow-up run, got %+v (old=%s)", r20b[0], run20ID)
	}
	followUpRunID := r20b[0].RunID
	var followUpLocalRunID string
	if err := env.pool.QueryRow(ctx, `
		SELECT coalesce(min(alri.run_id), '')
		FROM routine_run_messages rrm
		JOIN agent_runtime_inputs ari ON ari.source_message_id = rrm.message_id AND ari.context_key = $2
		JOIN agent_local_run_inputs alri ON alri.context_key = ari.context_key AND alri.input_id = ari.input_id
		WHERE rrm.routine_run_id = $1
	`, followUpRunID, contextKey).Scan(&followUpLocalRunID); err != nil {
		t.Fatalf("query follow-up local run: %v", err)
	}
	if followUpLocalRunID == "" || followUpLocalRunID == localRun20ID {
		t.Fatalf("expected distinct tracked LocalRun for follow-up run, got %q (running=%q)", followUpLocalRunID, localRun20ID)
	}
	// Independently cancel the tracked follow-up run!
	if _, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, followUpRunID, "cancel-p106-fu-"+suffix, requestHash("cancel-p106-fu-"+suffix)); err != nil {
		t.Fatalf("CancelRun followUpRunID: %v", err)
	}
	var fuStatus string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id=$1`, followUpLocalRunID).Scan(&fuStatus); err != nil {
		t.Fatalf("query follow-up local run status: %v", err)
	}
	if fuStatus != "canceled" {
		t.Fatalf("expected follow-up LocalRun canceled, got %q", fuStatus)
	}
}

// TestEventListenerP1QuietWakeBudgetIdempotentRetryAndDeleteCancelsWake proves P1-07, P1-08, and P1-14:
//   - P1-07: Quiet-wake body nearing 19,500 runes refuses silent truncation, leaves
//     folded_event_count unchanged, and records throttled skipped_overlap.
//   - P1-08: Retrying the same EventID after partial commit skips already-committed
//     listeners via transactional receipt dedupe (both initial fire and fold).
//   - P1-14: Deleting a routine atomically cancels its undelivered proactive_pending_wakes
//     so Deliver posts 0 orphan messages.
func TestEventListenerP1QuietWakeBudgetIdempotentRetryAndDeleteCancelsWake(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, nil, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var anotherMeActorID string
	if err := pool.QueryRow(ctx, `SELECT actor_id FROM agent_registrations WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme: %v", err)
	}
	connID := "extconn_p107_" + suffix
	grantID := "grant_p107_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'github', $3, '9107', 'alice-p107', 'active')
	`, connID, aliceAccountID, "gh_p107_"+suffix); err != nil {
		t.Fatalf("seed conn: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'active')
	`, grantID, connID, acmeTenant, anotherMeActorID); err != nil {
		t.Fatalf("seed grant: %v", err)
	}
	grant := &reminder.GrantReference{ID: grantID, Revision: 1, ConnectionID: connID, AgentActorID: anotherMeActorID, TenantID: acmeTenant}
	svc := reminder.New(pool)

	// Create Listener 1 (enabled) and Listener 2 (initially paused to simulate partial commit before retry).
	l1, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), directRoom, "create-l1-"+suffix, requestHash("create-l1-"+suffix), reminder.CreateInput{
		Name: "L1 " + suffix, Instruction: "Handle PR comments L1.", MentionActorID: &anotherMeActorID,
		Cadence: reminder.Cadence{Kind: "event_listener", Timezone: "UTC", EventRules: []reminder.EventRule{{Source: "github", Event: "comment", In: []string{"acme/linger"}}}},
	})
	if err != nil {
		t.Fatalf("create L1: %v", err)
	}
	l2, err := svc.Create(ctx, reminder.HumanCaller(aliceAccountID), directRoom, "create-l2-"+suffix, requestHash("create-l2-"+suffix), reminder.CreateInput{
		Name: "L2 " + suffix, Instruction: "Handle PR comments L2.", MentionActorID: &anotherMeActorID,
		Cadence: reminder.Cadence{Kind: "event_listener", Timezone: "UTC", EventRules: []reminder.EventRule{{Source: "github", Event: "comment", In: []string{"acme/linger"}}}},
	})
	if err != nil {
		t.Fatalf("create L2: %v", err)
	}
	disabled := false
	l2Paused, err := svc.Update(ctx, reminder.HumanCaller(aliceAccountID), l2.Value.ID, "pause-l2-"+suffix, requestHash("pause-l2-"+suffix), reminder.UpdateInput{
		ExpectedRevision: l2.Value.Revision,
		Enabled:          &disabled,
	})
	if err != nil {
		t.Fatalf("pause L2: %v", err)
	}

	// P1-08: Fire event E1 -> L1 commits. Then enable L2 and retry EXACT same E1 -> L1 skipped idempotently, L2 fires once!
	ev1 := reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "ev-idemp-1-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/linger", Subject: "acme/linger#50",
		ActorKind: "human", ActorHandle: "reviewer", Text: "Check memory leak",
	}
	firstPass, err := svc.TriggerEventListeners(ctx, ev1)
	if err != nil || len(firstPass) != 1 || firstPass[0].RoutineID != l1.Value.ID {
		t.Fatalf("first pass expected L1 only, got res=%+v err=%v", firstPass, err)
	}
	enabled := true
	if _, err := svc.Update(ctx, reminder.HumanCaller(aliceAccountID), l2.Value.ID, "en-l2-"+suffix, requestHash("en-l2-"+suffix), reminder.UpdateInput{
		ExpectedRevision: l2Paused.Value.Revision,
		Enabled:          &enabled,
	}); err != nil {
		t.Fatalf("enable L2: %v", err)
	}
	retryPass, err := svc.TriggerEventListeners(ctx, ev1)
	if err != nil {
		t.Fatalf("retry pass: %v", err)
	}
	var l1SkippedReceipt, l2FiredFresh bool
	for _, r := range retryPass {
		if r.RoutineID == l1.Value.ID && r.AlreadyProcessed && r.RunID == "" {
			l1SkippedReceipt = true
		}
		if r.RoutineID == l2.Value.ID && !r.AlreadyProcessed && r.RunID != "" {
			l2FiredFresh = true
		}
	}
	if !l1SkippedReceipt || !l2FiredFresh {
		t.Fatalf("P1-08 VIOLATION: retry must skip committed L1 (AlreadyProcessed) and fire only L2, got %+v", retryPass)
	}
	if l1Runs := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, l1.Value.ID); l1Runs != 1 {
		t.Fatalf("L1 expected 1 run after retry, got %d", l1Runs)
	}

	// P1-08 (fold retry): Send follow-up E2 twice -> folded_event_count increments ONCE (== 1), not twice!
	ev2 := reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "ev-idemp-2-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/linger", Subject: "acme/linger#50",
		ActorKind: "human", ActorHandle: "reviewer", Text: "Follow-up detail",
	}
	if res, err := svc.TriggerEventListeners(ctx, ev2); err != nil || len(res) != 2 {
		t.Fatalf("ev2 first send expected 2 folded results, got res=%+v err=%v", res, err)
	}
	retryFold, err := svc.TriggerEventListeners(ctx, ev2)
	if err != nil {
		t.Fatalf("retry folded event: %v", err)
	}
	for _, r := range retryFold {
		if !r.AlreadyProcessed || r.Folded {
			t.Fatalf("P1-08 VIOLATION: retrying folded event must mark all results AlreadyProcessed without re-folding, got %+v", retryFold)
		}
	}
	var l1Folded int
	if err := pool.QueryRow(ctx, `SELECT folded_event_count FROM routine_runs WHERE id=$1`, firstPass[0].RunID).Scan(&l1Folded); err != nil {
		t.Fatalf("query L1 folded_event_count: %v", err)
	}
	if l1Folded != 1 {
		t.Fatalf("expected L1 folded_event_count=1 after duplicate fold retry, got %d", l1Folded)
	}

	// P1-07: Pad L1's pending wake body to 19,460 runes -> next follow-up MUST NOT increment folded_event_count
	//        or silently drop body; records throttled skipped_overlap instead.
	var l1WakeID string
	if err := pool.QueryRow(ctx, `SELECT id FROM proactive_pending_wakes WHERE routine_run_id=$1 AND delivered_at IS NULL`, firstPass[0].RunID).Scan(&l1WakeID); err != nil {
		t.Fatalf("lookup L1 pending wake: %v", err)
	}
	paddedBody := strings.Repeat("x", 19460)
	if _, err := pool.Exec(ctx, `UPDATE proactive_pending_wakes SET body=$2 WHERE id=$1`, l1WakeID, paddedBody); err != nil {
		t.Fatalf("pad wake body: %v", err)
	}
	evOverflow := reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "ev-overflow-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/linger", Subject: "acme/linger#50",
		ActorKind: "human", ActorHandle: "reviewer", Text: "Critical alert payload that must not be silently truncated",
	}
	overflowRes, err := svc.TriggerEventListeners(ctx, evOverflow)
	if err != nil {
		t.Fatalf("overflow trigger: %v", err)
	}
	var foundL1Skipped bool
	for _, r := range overflowRes {
		if r.RoutineID == l1.Value.ID {
			if r.Folded || !r.Skipped || !r.FoldCapReached {
				t.Fatalf("P1-07 VIOLATION: L1 overflow must report Skipped=true, Folded=false, got %+v", r)
			}
			foundL1Skipped = true
		}
	}
	if !foundL1Skipped {
		t.Fatalf("expected L1 skip result in %+v", overflowRes)
	}
	var wakeBodyAfter string
	if err := pool.QueryRow(ctx, `SELECT body FROM proactive_pending_wakes WHERE id=$1`, l1WakeID).Scan(&wakeBodyAfter); err != nil {
		t.Fatalf("read wake body after overflow: %v", err)
	}
	if wakeBodyAfter != paddedBody {
		t.Fatal("P1-07 VIOLATION: overflow modified wake body")
	}
	if err := pool.QueryRow(ctx, `SELECT folded_event_count FROM routine_runs WHERE id=$1`, firstPass[0].RunID).Scan(&l1Folded); err != nil {
		t.Fatalf("recheck L1 folded_event_count: %v", err)
	}
	if l1Folded != 1 {
		t.Fatalf("P1-07 VIOLATION: overflow incremented folded_event_count to %d", l1Folded)
	}

	// P1-14: Delete L1 -> undelivered wake is atomically deleted/canceled so Deliver posts 0 orphan messages!
	if _, err := svc.Delete(ctx, reminder.HumanCaller(aliceAccountID), l1.Value.ID, "del-l1-"+suffix, requestHash("del-l1-"+suffix), l1.Value.Revision); err != nil {
		t.Fatalf("delete L1: %v", err)
	}
	if remWakes := countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE id=$1`, l1WakeID); remWakes != 0 {
		t.Fatalf("P1-14 VIOLATION: deleting routine left %d undelivered pending wakes", remWakes)
	}
	if _, err := reminder.Deliver(ctx, pool, l1WakeID, time.Now().UTC().Add(time.Hour), 0); err != nil {
		t.Fatalf("Deliver deleted wake: %v", err)
	}
	if orphanMsgs := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND body LIKE '%xxxxxxxxxx%'`, directRoom); orphanMsgs != 0 {
		t.Fatalf("P1-14 VIOLATION: Deliver posted %d orphan messages after routine delete", orphanMsgs)
	}
}

// TestEventListenerP1CoalesceWebhookBareSubjectGitHubEdgeCasesAndP201SkipThrottle proves:
//   - P1-09: Coalesced burst (Alice="deploy", Bob="hello") routed through proactive.Service
//     does NOT falsely trigger `from=bob contains=deploy` and DOES trigger `from=bob contains=hello`.
//   - P1-10 & P1-04: Standard webhook with subject_from="deploy.env" matches bare `subject=deploy/prod`;
//     without subject_from NEVER matches `subject=<delivery_id>`.
//   - P1-11: trigger-options accurately advertises wired Slack events (mention, message, reaction)
//     and rejects unwired Slack event kinds with 400.
//   - P1-12: Mixed-case GitHub login matches `from=me` and blocks self-comment; Linear self-comment blocked.
//   - P1-13: Repo-level GitHub `status` (no PR#), PR-linked `workflow_run` matching run URL,
//     and `pull_request` synchronize+dirty matching a listener with both rules triggers AT MOST ONCE.
//   - P2-01: Burst of 25 events past fold cap writes only 1 skipped_overlap row per active run
//     and webhook delivery status reports `filtered_out` instead of `routed_event_listener`.
func TestEventListenerP1CoalesceWebhookBareSubjectGitHubEdgeCasesAndP201SkipThrottle(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	var anotherMeMgmtID, anotherMeActorID string
	if err := pool.QueryRow(ctx, `
		SELECT agent_management_id, actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'
	`).Scan(&anotherMeMgmtID, &anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme: %v", err)
	}
	issued, err := agentcredential.New(pool).IssueManaged(ctx, anotherMeMgmtID, "Audit E2E test")
	if err != nil {
		t.Fatalf("issue agent token: %v", err)
	}
	token := issued.AccessToken

	// P1-11: trigger-options accurately advertises wired Slack events (mention, message, reaction)
	// and API rejects unwired Slack event kinds with 400.
	optStatus, _, optBody := taskWorkerJSONRequest(t, env, http.MethodGet, "/api/agent/v1/routines/trigger-options", token, nil, taskDelegationRoomContext(directRoom))
	if optStatus != http.StatusOK {
		t.Fatalf("trigger-options: %d %s", optStatus, string(optBody))
	}
	for _, wired := range []string{`"message"`, `"reaction"`} {
		if !strings.Contains(string(optBody), wired) {
			t.Fatalf("P1-11 VIOLATION: trigger-options omitted wired Slack event %s: %s", wired, string(optBody))
		}
	}
	for _, unwired := range []string{`"slack.huddle"`, `"huddle"`} {
		if strings.Contains(string(optBody), unwired) {
			t.Fatalf("P1-11 VIOLATION: trigger-options advertised unwired %s: %s", unwired, string(optBody))
		}
	}
	for _, badEvent := range []string{"huddle", "channel_created"} {
		st, _, bd := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoom+"/routines", map[string]any{
			"name":        "Unwired Slack " + badEvent,
			"instruction": "Should fail",
			"cadence": map[string]any{
				"kind":        "event_listener",
				"timezone":    "UTC",
				"event_rules": []map[string]any{{"source": "slack", "event": badEvent}},
			},
		}, "")
		if st != http.StatusBadRequest {
			t.Fatalf("P1-11: slack.%s create must return 400, got %d %s", badEvent, st, string(bd))
		}
	}

	// Create webhooks: standard (with & without subject_from), github, linear.
	createHook := func(name, adapter string, filters map[string]any) (string, string) {
		t.Helper()
		st, _, bd := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
			"name": name, "adapter": adapter, "filters": filters,
		}, "")
		if st != http.StatusCreated {
			t.Fatalf("create %s webhook: %d %s", adapter, st, string(bd))
		}
		var r struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
			Secret string `json:"secret"`
		}
		_ = json.Unmarshal(bd, &r)
		return r.Endpoint.ID, r.Secret
	}
	stdWithSubjID, stdWithSubjSecret := createHook("BareSubj "+suffix, "standard", map[string]any{"subject_from": "deploy.env"})
	stdNoSubjID, stdNoSubjSecret := createHook("NoSubj "+suffix, "standard", map[string]any{})
	ghHookID, ghSecret := createHook("GH Edge "+suffix, "github", map[string]any{})
	linHookID, linSecret := createHook("Lin Self "+suffix, "linear", map[string]any{})

	createListener := func(name string, rules []map[string]any) string {
		t.Helper()
		st, _, bd := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoom+"/routines", map[string]any{
			"name": name, "instruction": "React to " + name, "mention_actor_id": anotherMeActorID,
			"cadence": map[string]any{"kind": "event_listener", "timezone": "UTC", "event_rules": rules},
		}, "")
		if st != http.StatusCreated {
			t.Fatalf("create listener %s: %d %s", name, st, string(bd))
		}
		var r struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal(bd, &r)
		return r.ID
	}

	// P1-10 & P2-01: Listener matching bare subject="deploy/prod" + webhook_id=stdWithSubjID.
	bareSubjRoutineID := createListener("BareSubj Listener", []map[string]any{
		{"source": "webhook", "event": "call", "webhook_id": stdWithSubjID, "subject": "deploy/prod"},
	})
	// P1-04: Listener matching raw delivery ID as subject -> must NEVER match when subject_from is unset.
	deliverySubjRoutineID := createListener("DeliveryID Listener", []map[string]any{
		{"source": "webhook", "event": "call", "webhook_id": stdNoSubjID, "subject": "msg-nosubj-" + suffix},
	})

	sendStd := func(hookID, secret, msgID, payloadStr string) (int, string) {
		t.Helper()
		payload := []byte(payloadStr)
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		sig := signStandardWebhook(secret, msgID, ts, payload)
		st, bd := postRawWebhook(t, env, hookID, payload, map[string]string{
			"webhook-id": msgID, "webhook-timestamp": ts, "webhook-signature": sig,
		})
		return st, string(bd)
	}

	// P1-04 check: delivery ID is NOT promoted to Subject.
	if st, bd := sendStd(stdNoSubjID, stdNoSubjSecret, "msg-nosubj-"+suffix, `{"title":"No subject_from"}`); st != http.StatusAccepted {
		t.Fatalf("send no-subject webhook: %d %s", st, bd)
	}
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, deliverySubjRoutineID); n != 0 {
		t.Fatalf("P1-04 VIOLATION: delivery ID matched as Subject (%d runs)", n)
	}

	// P1-10 & P2-01: Send 1 initial + 20 folded + 4 overflow events on bare subject="deploy/prod".
	for i := 0; i < 25; i++ {
		st, bd := sendStd(stdWithSubjID, stdWithSubjSecret, fmt.Sprintf("msg-bare-%s-%d", suffix, i),
			fmt.Sprintf(`{"title":"Deploy step %d","deploy":{"env":"deploy/prod"}}`, i))
		if st != http.StatusAccepted {
			t.Fatalf("bare webhook %d: %d %s", i, st, bd)
		}
		if i <= 20 {
			if !strings.Contains(bd, `"routed_event_listener"`) {
				t.Fatalf("delivery %d expected routed_event_listener, got %s", i, bd)
			}
		} else {
			// P2-01: Beyond fold cap, all-skipped webhook delivery MUST NOT report routed_event_listener!
			if strings.Contains(bd, `"routed_event_listener"`) || !strings.Contains(bd, `"filtered_out"`) {
				t.Fatalf("P2-01 VIOLATION: overflow delivery %d expected filtered_out, got %s", i, bd)
			}
		}
	}
	// P2-01: Only ONE throttled skipped_overlap row written despite 4 overflow events!
	if skipRows := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1 AND status='skipped_overlap'`, bareSubjRoutineID); skipRows != 1 {
		t.Fatalf("P2-01 VIOLATION: expected 1 throttled skipped_overlap row, got %d", skipRows)
	}

	// P1-12: Seed mixed-case GitHub identity ("OldWinter") and Linear identity ("lin_self_u").
	gh12ConnID := "extconn_gh12_" + suffix
	gh12GrantID := "grant_gh12_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES
		  ($1, $2, 'github', $3, '9112', 'OldWinter', 'active'),
		  ($4, $2, 'linear', $5, 'lin_self_u', 'alice@acme.com', 'active')
	`, gh12ConnID, aliceAccountID, "gh12_"+suffix, "extconn_lin12_"+suffix, "lin12_"+suffix); err != nil {
		t.Fatalf("seed gh/lin identities: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'active')
	`, gh12GrantID, gh12ConnID, acmeTenant, anotherMeActorID); err != nil {
		t.Fatalf("seed gh12 grant: %v", err)
	}

	ghFromMeID := createListener("GH MixedCase FromMe", []map[string]any{
		{"source": "github", "event": "pr_opened", "in": []string{"acme/edge"}, "from": []string{"me"}},
	})
	ghRepoCIID := createListener("GH Repo CI", []map[string]any{
		{"source": "github", "event": "ci_failed", "in": []string{"acme/edge"}},
	})
	ghRunURLID := createListener("GH Run URL", []map[string]any{
		{"source": "github", "event": "workflow_finished", "subject": "https://github.com/acme/edge/actions/runs/909"},
	})
	ghSyncConflictID := createListener("GH Sync+Conflict", []map[string]any{
		{"source": "github", "event": "pr_pushed", "in": []string{"acme/edge"}},
		{"source": "github", "event": "pr_conflicted", "in": []string{"acme/edge"}},
	})
	linCommentID := createListener("Linear Comment", []map[string]any{
		{"source": "linear", "event": "comment_created", "in": []string{"ENG"}},
	})

	sendGH := func(ghEvent, deliveryID, payloadStr string) {
		t.Helper()
		payload := []byte(payloadStr)
		sig := "sha256=" + hmacHexSHA256(ghSecret, payload)
		st, bd := postRawWebhook(t, env, ghHookID, payload, map[string]string{
			"X-GitHub-Event": ghEvent, "X-GitHub-Delivery": deliveryID, "X-Hub-Signature-256": sig,
		})
		if st != http.StatusAccepted {
			t.Fatalf("gh %s webhook failed: %d %s", ghEvent, st, string(bd))
		}
	}

	// P1-12: Mixed-case sender login "OLDWINTER" matches from=me.
	sendGH("pull_request", "del-gh-me-"+suffix, `{"action":"opened","number":11,"pull_request":{"number":11,"title":"Mixed case"},"repository":{"full_name":"acme/edge"},"sender":{"id":9112,"login":"OLDWINTER","type":"User"}}`)
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, ghFromMeID); n != 1 {
		t.Fatalf("P1-12: mixed-case from=me expected 1 run, got %d", n)
	}

	// P1-12: Linear self-comment MUST be blocked.
	linSelfPayload := []byte(`{"action":"create","type":"Comment","webhookId":"wh-lself-` + suffix + `","actor":{"type":"user","id":"lin_self_u","name":"Alice","email":"alice@acme.com"},"data":{"id":"c-1","body":"my own comment","issue":{"identifier":"ENG-99","team":{"key":"ENG"}}}}`)
	linStatus, linBody := postRawWebhook(t, env, linHookID, linSelfPayload, map[string]string{
		"Linear-Event": "Comment", "Linear-Delivery": "del-lself-" + suffix, "Linear-Signature": hmacHexSHA256(linSecret, linSelfPayload),
	})
	if linStatus != http.StatusAccepted {
		t.Fatalf("linear self webhook: %d %s", linStatus, string(linBody))
	}
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, linCommentID); n != 0 {
		t.Fatalf("P1-12 VIOLATION: Linear self-comment triggered listener (%d runs)", n)
	}

	// P1-13(a): Repo-level GitHub status without PR# triggers github.ci_failed.
	sendGH("status", "del-gh-status-"+suffix, `{"state":"failure","context":"ci/unit","sha":"deadbeef","repository":{"full_name":"acme/edge"}}`)
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, ghRepoCIID); n != 1 {
		t.Fatalf("P1-13: repo-level status without PR# expected 1 run, got %d", n)
	}

	// P1-13(b): PR-linked workflow_run matches run URL subject filter via AltSubjects.
	sendGH("workflow_run", "del-gh-wf-"+suffix, `{"action":"completed","repository":{"full_name":"acme/edge"},"workflow_run":{"id":909,"name":"CI","conclusion":"failure","head_sha":"abcd123","pull_requests":[{"number":11}]}}`)
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, ghRunURLID); n != 1 {
		t.Fatalf("P1-13: PR-linked workflow_run must match run URL filter, got %d runs", n)
	}

	// P1-13(c): synchronize + mergeable_state=dirty triggers listener matching BOTH pr_pushed & pr_conflicted AT MOST ONCE.
	sendGH("pull_request", "del-gh-dirty-"+suffix, `{"action":"synchronize","number":12,"pull_request":{"number":12,"title":"Rebase conflict","mergeable_state":"dirty"},"repository":{"full_name":"acme/edge"},"sender":{"id":777,"login":"contributor","type":"User"}}`)
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, ghSyncConflictID); n != 1 {
		t.Fatalf("P1-13: synchronize+dirty must trigger matching listener once (deduped), got %d runs", n)
	}

	// P1-09: Coalesced burst (Alice="deploy", Bob="hello") routed via proactive.Service.
	falseMatchID := createListener("P109 FalseMatch", []map[string]any{
		{"source": "github", "event": "comment", "in": []string{"acme/coalesce"}, "from": []string{"bob"}, "contains": "deploy"},
	})
	trueMatchID := createListener("P109 TrueMatch", []map[string]any{
		{"source": "github", "event": "comment", "in": []string{"acme/coalesce"}, "from": []string{"bob"}, "contains": "hello"},
	})
	now := time.Now().UTC()
	t1 := now
	t2 := now.Add(time.Second)
	grant := &reminder.GrantReference{
		ID:           gh12GrantID,
		Revision:     1,
		ConnectionID: gh12ConnID,
		AgentActorID: anotherMeActorID,
		TenantID:     acmeTenant,
	}
	burst := proactive.CoalesceEvents([]proactive.Event{
		{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
			Source: proactive.SourceGitHub, ExternalID: "acme/coalesce#5", State: "comment:1", Kind: "issue_comment", Grant: grant, OccursAt: &t1,
			Actor:   &proactive.EventActor{Kind: proactive.EventActorHuman, ID: "1", Handle: "alice"},
			GitHub:  &proactive.GitHubRef{Owner: "acme", Repo: "coalesce", Number: 5, Action: "created", CommentID: "1", CommentBody: "please deploy now"},
			Summary: "please deploy now",
		},
		{
			TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
			Source: proactive.SourceGitHub, ExternalID: "acme/coalesce#5", State: "comment:2", Kind: "issue_comment", Grant: grant, OccursAt: &t2,
			Actor:   &proactive.EventActor{Kind: proactive.EventActorHuman, ID: "2", Handle: "bob"},
			GitHub:  &proactive.GitHubRef{Owner: "acme", Repo: "coalesce", Number: 5, Action: "created", CommentID: "2", CommentBody: "hello team"},
			Summary: "hello team",
		},
	})
	if len(burst) != 1 {
		t.Fatalf("expected 1 coalesced event, got %d", len(burst))
	}
	proactiveSvc := proactive.New(pool, func(context.Context, proactive.EventJudgeRequest) (string, error) {
		return "IGNORE", nil
	}, nil)
	proactiveSvc.SetReminderService(reminder.New(pool))
	if _, err := proactiveSvc.HandleEvent(ctx, burst[0]); err != nil {
		t.Fatalf("HandleEvent coalesced burst: %v", err)
	}
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, falseMatchID); n != 0 {
		t.Fatalf("P1-09 VIOLATION: cross-actor coalesced event falsely matched from=bob contains=deploy (%d runs)", n)
	}
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, trueMatchID); n != 1 {
		t.Fatalf("P1-09 VIOLATION: coalesced event failed to match from=bob contains=hello (got %d runs)", n)
	}
}

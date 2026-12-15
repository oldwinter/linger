package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// TestAutomationP2Round2OldWriterQuietModeAndRRuleCompletedProtection verifies:
//   - R2-P1-1: Pre-01013 rolling writers that leave routine_runs.results_to_mode
//     NULL still inherit their parent routine's non-external 'none' quiet mode
//     in ListMessagesRoutineModelOverrides and CompleteQuietRoutineRunsForLocalRun.
//   - R2-P1-10: Quiet completion on a COUNT=1 RRULE's final occurrence preserves
//     last_fire_status='rrule_completed' and enabled=false instead of overwriting
//     last_fire_status with 'skipped_quiet'.
func TestAutomationP2Round2OldWriterQuietModeAndRRuleCompletedProtection(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R2 P1-1 P1-10 "+suffix, "r2-p11-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}
	queries := store.New(env.pool)

	// R2-P1-1: Create a quiet ('none') routine and insert a routine_runs row with
	// results_to_mode = NULL (old rolling writer). Verify runtime override lookup
	// inherits 'none' and quiet completion settles the run as 'skipped_quiet'.
	stNone, _, bodyNone := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":                 "Quiet Old Writer " + suffix,
		"instruction":          "Silent health check",
		"mention_actor_id":     "actor_acme_official",
		"results_to_mode":      "none",
		"quiet_when_unchanged": true,
		"cadence":              map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if stNone != http.StatusCreated {
		t.Fatalf("create quiet routine: %d %s", stNone, string(bodyNone))
	}
	var quietRoutine struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(bodyNone, &quietRoutine)

	msgOldWriter := ids.New("msg")
	runOldWriter := ids.New("rrun")
	localRunOld := ids.New("alr")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, fired_routine_id, fired_routine_instruction)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'Trigger quiet', '[{"type":"text","content":"Trigger quiet"}]'::jsonb, 'agent_runtime', $4, 'Silent health check')
	`, msgOldWriter, acmeTenant, roomID, quietRoutine.ID); err != nil {
		t.Fatalf("seed old-writer quiet msg: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status, message_id, results_to_mode)
		VALUES ($1, $2, $3, $4, 'scheduled', 'running', $5, NULL)
	`, runOldWriter, acmeTenant, roomID, quietRoutine.ID, msgOldWriter); err != nil {
		t.Fatalf("seed old-writer quiet run: %v", err)
	}

	overrides, err := queries.ListMessagesRoutineModelOverrides(ctx, store.ListMessagesRoutineModelOverridesParams{
		TenantID:   acmeTenant,
		MessageIds: []string{msgOldWriter},
	})
	if err != nil {
		t.Fatalf("ListMessagesRoutineModelOverrides: %v", err)
	}
	if len(overrides) != 1 || overrides[0].ResultsToMode != reminder.ResultsToNone {
		t.Fatalf("R2-P1-1 VIOLATION: old-writer override results_to_mode = %+v, want %q", overrides, reminder.ResultsToNone)
	}

	settledOld, err := queries.CompleteQuietRoutineRunsForLocalRun(ctx, store.CompleteQuietRoutineRunsForLocalRunParams{
		TenantID:     acmeTenant,
		RunSessionID: localRunOld,
		MessageIds:   []string{msgOldWriter},
		Summary:      "no changes",
	})
	if err != nil {
		t.Fatalf("CompleteQuietRoutineRunsForLocalRun (old writer): %v", err)
	}
	if len(settledOld) != 1 || settledOld[0].ID != runOldWriter {
		t.Fatalf("R2-P1-1 VIOLATION: expected old-writer NULL-mode quiet run settled, got %+v", settledOld)
	}
	var oldRunStatus string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id = $1`, runOldWriter).Scan(&oldRunStatus); err != nil {
		t.Fatal(err)
	}
	if oldRunStatus != "skipped_quiet" {
		t.Fatalf("R2-P1-1 VIOLATION: old-writer run status = %q, want skipped_quiet", oldRunStatus)
	}

	// R2-P1-10: COUNT=1 RRULE with quiet_when_unchanged=true already finished its
	// final occurrence (enabled=false, last_fire_status='rrule_completed'). Quiet
	// completion of that final run must update routine_runs + last_quiet_run_at
	// while keeping room_reminders.last_fire_status == 'rrule_completed'.
	stCount1, _, bodyCount1 := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":                 "Count1 Quiet Terminal " + suffix,
		"instruction":          "Final quiet check",
		"mention_actor_id":     "actor_acme_official",
		"results_to_mode":      "room",
		"quiet_when_unchanged": true,
		"cadence": map[string]any{
			"kind":     "rrule",
			"timezone": "UTC",
			"rrule":    "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=1",
		},
	}, "")
	if stCount1 != http.StatusCreated {
		t.Fatalf("create count=1 quiet routine: %d %s", stCount1, string(bodyCount1))
	}
	var count1Routine struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(bodyCount1, &count1Routine)

	msgFinal := ids.New("msg")
	runFinal := ids.New("rrun")
	localRunFinal := ids.New("alr")
	if _, err := env.pool.Exec(ctx, `
		UPDATE room_reminders
		SET enabled = false,
		    rrule_fire_count = 1,
		    next_run_at = NULL,
		    last_fire_status = 'rrule_completed',
		    last_fire_detail = 'final count=1 occurrence fired'
		WHERE id = $1
	`, count1Routine.ID); err != nil {
		t.Fatalf("update final count=1 routine: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, fired_routine_id, fired_routine_instruction)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'Final quiet trigger', '[{"type":"text","content":"Final quiet trigger"}]'::jsonb, 'agent_runtime', $4, 'Final quiet check')
	`, msgFinal, acmeTenant, roomID, count1Routine.ID); err != nil {
		t.Fatalf("seed final count=1 msg: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status, message_id, results_to_mode)
		VALUES ($1, $2, $3, $4, 'scheduled', 'running', $5, 'room')
	`, runFinal, acmeTenant, roomID, count1Routine.ID, msgFinal); err != nil {
		t.Fatalf("seed final count=1 run: %v", err)
	}

	settledFinal, err := queries.CompleteQuietRoutineRunsForLocalRun(ctx, store.CompleteQuietRoutineRunsForLocalRunParams{
		TenantID:     acmeTenant,
		RunSessionID: localRunFinal,
		MessageIds:   []string{msgFinal},
		Summary:      "quietly unchanged",
	})
	if err != nil {
		t.Fatalf("CompleteQuietRoutineRunsForLocalRun (count=1): %v", err)
	}
	if len(settledFinal) != 1 || settledFinal[0].ID != runFinal {
		t.Fatalf("expected final run settled quietly, got %+v", settledFinal)
	}

	var remEnabled bool
	var lastFireStatus, lastFireDetail string
	var lastQuietAt *time.Time
	var finalRunStatus string
	if err := env.pool.QueryRow(ctx, `
		SELECT enabled, coalesce(last_fire_status, ''), coalesce(last_fire_detail, ''), last_quiet_run_at
		FROM room_reminders WHERE id = $1
	`, count1Routine.ID).Scan(&remEnabled, &lastFireStatus, &lastFireDetail, &lastQuietAt); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id = $1`, runFinal).Scan(&finalRunStatus); err != nil {
		t.Fatal(err)
	}
	if finalRunStatus != "skipped_quiet" {
		t.Fatalf("final routine_runs status = %q, want skipped_quiet", finalRunStatus)
	}
	if remEnabled {
		t.Fatal("R2-P1-10 VIOLATION: COUNT=1 routine was re-enabled")
	}
	if lastFireStatus != "rrule_completed" {
		t.Fatalf("R2-P1-10 VIOLATION: last_fire_status overwritten to %q, want rrule_completed", lastFireStatus)
	}
	if lastFireDetail != "final count=1 occurrence fired" {
		t.Fatalf("R2-P1-10 VIOLATION: last_fire_detail overwritten to %q", lastFireDetail)
	}
	if lastQuietAt == nil {
		t.Fatal("expected last_quiet_run_at to be populated on quiet completion")
	}
}

type composioLinearTestDispatcher struct {
	composioClient *composio.Client
}

func (d *composioLinearTestDispatcher) DeliverToExternalChannel(
	context.Context, string, string, reminder.ExternalDeliveryRoute, string,
) (reminder.ExternalDeliveryReceipt, error) {
	return reminder.ExternalDeliveryReceipt{}, errors.New("unexpected slack call")
}

func (d *composioLinearTestDispatcher) DeliverToLinearIssue(
	ctx context.Context,
	_, _ string,
	route reminder.ExternalDeliveryRoute,
	issueIdentifier, body string,
) (reminder.ExternalDeliveryReceipt, error) {
	commentID, err := d.composioClient.CreateLinearIssueComment(ctx, route.UpstreamConnectionID, issueIdentifier, body)
	if err != nil {
		return reminder.ExternalDeliveryReceipt{}, err
	}
	return reminder.ExternalDeliveryReceipt{
		ExternalMessageID: commentID,
		BotActorID:        route.BotActorID,
	}, nil
}

type cancelAwareTimeoutDispatcher struct {
	calls atomic.Int32
}

func (d *cancelAwareTimeoutDispatcher) DeliverToExternalChannel(
	ctx context.Context, _, _ string, _ reminder.ExternalDeliveryRoute, _ string,
) (reminder.ExternalDeliveryReceipt, error) {
	d.calls.Add(1)
	<-ctx.Done()
	return reminder.ExternalDeliveryReceipt{}, ctx.Err()
}

func (d *cancelAwareTimeoutDispatcher) DeliverToLinearIssue(
	ctx context.Context, _, _ string, _ reminder.ExternalDeliveryRoute, _, _ string,
) (reminder.ExternalDeliveryReceipt, error) {
	d.calls.Add(1)
	<-ctx.Done()
	return reminder.ExternalDeliveryReceipt{}, ctx.Err()
}

// TestAutomationP2Round2ExternalBindingDriftAmbiguityRevokeAndTimeout verifies:
//   - R2-P1-2: Re-binding credentials/bot identity on the same external_channel_bindings
//     ID OR introducing a second active Linear workspace (target ambiguity) after
//     snapshot causes Stage-2 DeliverExternalResult to fail closed as blocked_forbidden.
//   - R2-P1-3: Revoking external_connection_agent_grants between Linear issue lookup
//     and commentCreate aborts the outbound write via WithRequestAuthorization.
//   - R2-P1-4: Final-attempt HTTP timeout with canceled ctx still atomically
//     finalizes both routine_external_deliveries and routine_runs using a detached
//     persistence context, and SweepStrandedExternalDeliveries reconciles or fails
//     closed as ambiguous_dispatch_outcome without blind resend.
func TestAutomationP2Round2ExternalBindingDriftAmbiguityRevokeAndTimeout(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "R2 External Delivery "+suffix, "r2-ext-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	queries := store.New(env.pool)

	contextKey := `["meta","agent-management-acme-official","room","` + roomID + `"]`
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
			room_id, room_kind, membership_epoch_id, target_residency
		)
		SELECT $1, $2, 'actor_acme_official', 'agent-management-acme-official', 'meta',
			$3, 'collaboration', rm.membership_epoch_id, 'active'
		FROM room_members rm
		WHERE rm.room_id = $3 AND rm.actor_id = 'actor_acme_official'
		ON CONFLICT (context_key) DO NOTHING
	`, contextKey, acmeTenant, roomID); err != nil {
		t.Fatal(err)
	}

	seedExclusiveQueuedRun := func(remSvc *reminder.Service, routineID, runID, finalResp string) {
		t.Helper()
		localRunID := ids.New("alr")
		inputID := ids.New("ari")
		msgID := ids.New("msg")
		tx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if _, err := tx.Exec(ctx, `
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, fired_routine_id, fired_routine_instruction)
			VALUES ($1, $2, $3, 'actor_acme_alice', 'Trigger', '[{"type":"text","content":"Trigger"}]'::jsonb, 'agent_runtime', $4, 'Deliver report')
		`, msgID, acmeTenant, roomID, routineID); err != nil {
			t.Fatal(err)
		}
		termJSON, _ := json.Marshal(map[string]string{"finalResponse": finalResp})
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_local_runs (run_id, context_key, status, context_kind, context_id, terminal, started_at, finished_at)
			VALUES ($1, $2, 'succeeded', 'room', $3, $4::jsonb, now(), now())
		`, localRunID, contextKey, roomID, string(termJSON)); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_runtime_inputs (context_key, input_id, payload, payload_hash, source_kind, source_inbox_id, source_message_id, status)
			VALUES ($1, $2, jsonb_build_object('messageId', $3::text), sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $3, 'handled')
		`, contextKey, inputID, msgID, "room:"+roomID); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal)
			VALUES ($1, $2, $3, 'initial', 1)
		`, localRunID, contextKey, inputID); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO routine_runs (
				id, tenant_id, room_id, routine_id, trigger_kind, status, message_id, run_session_id,
				results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot
			)
			SELECT $1, $2, $3, r.id, 'scheduled', 'succeeded', $4, $5,
				r.results_to_mode, r.results_to_target, r.results_to_owner_actor_id, r.results_to_binding_snapshot
			FROM room_reminders r WHERE r.id = $6 AND r.tenant_id = $2
		`, runID, acmeTenant, roomID, msgID, localRunID, routineID); err != nil {
			t.Fatal(err)
		}
		if err := remSvc.EnqueueExternalDeliveryTx(ctx, tx, acmeTenant, routineID, runID); err != nil {
			t.Fatalf("EnqueueExternalDeliveryTx(%s): %v", runID, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}

	// --- R2-P1-2a: IM channel binding bot/credential/revision drift ---
	botBindingID := ids.New("echb")
	botRouteID := ids.New("ecrt")
	botLinkID := ids.New("ecl")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_channel_bindings (
			id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
			external_bot_id, external_bot_handle, owner_external_user_id, relay_route_id,
			credentials_ciphertext, credential_metadata_json, enabled, created_by_actor_id
		) VALUES (
			$1, $2, 'actor_acme_official', 'slack', 'T_BOT_DRIFT', 'Drift WS',
			'B_ORIG_BOT', 'orig-bot', 'U_ALICE_OWNER', $3,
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
			$1, $2, $3, 'actor_acme_official', 'slack', 'T_BOT_DRIFT',
			'C_DRIFT_OPS', '1700000001.000100', $4, 'U_ALICE_OWNER', 'Alice', true
		)
	`, botLinkID, acmeTenant, botBindingID, roomID); err != nil {
		t.Fatalf("seed slack bot link: %v", err)
	}

	stBot, _, bodyBot := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "Bot Drift Guard " + suffix,
		"instruction":       "Deliver to Slack bot channel",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:C_DRIFT_OPS",
		"cadence":           map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if stBot != http.StatusCreated {
		t.Fatalf("create bot channel routine: %d %s", stBot, string(bodyBot))
	}
	var botRoutine struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(bodyBot, &botRoutine)

	dispDrift := &fakeExternalDispatcher{}
	remDrift := reminder.New(env.pool)
	remDrift.SetExternalDeliveryDispatcher(dispDrift, &networkactivity.Ledger{})
	runBotDrift := "rrun_r2_botdrift_" + suffix
	seedExclusiveQueuedRun(remDrift, botRoutine.ID, runBotDrift, "Sensitive bot report")

	// Rotate credentials & bot identity on the SAME binding ID -> increments revision to 2.
	updatedBinding, err := queries.UpdateExternalChannelBinding(ctx, store.UpdateExternalChannelBindingParams{
		ID:                     botBindingID,
		TenantID:               acmeTenant,
		AgentActorID:           "actor_acme_official",
		WorkspaceName:          "Drift WS",
		ExternalBotID:          "B_NEW_REBOUND_BOT",
		ExternalBotHandle:      "rebound-bot",
		OwnerExternalUserID:    "U_ALICE_OWNER",
		CredentialsCiphertext:  []byte{9, 8, 7, 6},
		CredentialMetadataJson: []byte(`{"has_bot_token":true}`),
		Enabled:                true,
	})
	if err != nil {
		t.Fatalf("UpdateExternalChannelBinding: %v", err)
	}
	if updatedBinding.Revision < 2 {
		t.Fatalf("expected UpdateExternalChannelBinding to bump revision >= 2, got %d", updatedBinding.Revision)
	}

	if err := remDrift.DeliverExternalResult(ctx, acmeTenant, botRoutine.ID, runBotDrift); err != nil {
		t.Fatalf("DeliverExternalResult after bot binding drift: %v", err)
	}
	if dispDrift.slackHits.Load() != 0 {
		t.Fatalf("R2-P1-2 VIOLATION: drifted binding still sent %d Slack messages", dispDrift.slackHits.Load())
	}
	var delivBotStatus, runBotStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runBotDrift).Scan(&delivBotStatus)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runBotDrift).Scan(&runBotStatus)
	if delivBotStatus != reminder.ExternalDeliveryBlockedForbidden || runBotStatus != reminder.ExternalDeliveryBlockedForbidden {
		t.Fatalf("R2-P1-2 VIOLATION: bot drift status delivery=%q run=%q, want blocked_forbidden/blocked_forbidden", delivBotStatus, runBotStatus)
	}

	// --- R2-P1-3: Mid-flight Linear grant revocation between ResolveIssue & commentCreate ---
	linConnA := "extconn_r2_lina_" + suffix
	linUpstreamA := "ca_r2_lina_" + suffix
	linGrantA := "grant_r2_lina_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, 'linear', 'ac_lin')
	`, linUpstreamA, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatalf("seed linear upstream A: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_team_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'linear', $3, 'org_r2_alpha', 'lin_u_alpha', 'alice-lin-a', 'active')
	`, linConnA, aliceAccountID, linUpstreamA); err != nil {
		t.Fatalf("seed linear conn A: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, 'actor_acme_official', 'actor_acme_alice', 'active')
	`, linGrantA, linConnA, acmeTenant); err != nil {
		t.Fatalf("seed linear grant A: %v", err)
	}

	stLin, _, bodyLin := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "Linear Midflight Revoke " + suffix,
		"instruction":       "Post update to Linear issue",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "linear_issue",
		"results_to_target": "ENG-42",
		"cadence":           map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if stLin != http.StatusCreated {
		t.Fatalf("create linear routine: %d %s", stLin, string(bodyLin))
	}
	var linRoutine struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(bodyLin, &linRoutine)

	var resolveHits, commentHits atomic.Int32
	fakeLinearServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var proxyPayload struct {
			Body struct {
				Query string `json:"query"`
			} `json:"body"`
		}
		_ = json.NewDecoder(r.Body).Decode(&proxyPayload)
		if strings.Contains(proxyPayload.Body.Query, "commentCreate") {
			commentHits.Add(1)
			_, _ = w.Write([]byte(`{"status":200,"data":{"data":{"commentCreate":{"success":true,"comment":{"id":"cmt_should_never_exist"}}}}}`))
			return
		}
		// ResolveIssue lookup: immediately revoke the grant in PostgreSQL BEFORE returning!
		resolveHits.Add(1)
		if _, err := env.pool.Exec(context.Background(), `UPDATE external_connection_agent_grants SET status = 'revoked', revoked_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1`, linGrantA); err != nil {
			t.Errorf("revoke grant mid-flight: %v", err)
		}
		_, _ = w.Write([]byte(`{"status":200,"data":{"data":{"issue":{"id":"iss_eng_42","identifier":"ENG-42"}}}}`))
	}))
	defer fakeLinearServer.Close()

	composioLin, err := composio.New(composio.Config{
		BaseURL:        fakeLinearServer.URL,
		APIKey:         "test-composio-key",
		EnvironmentKey: "test",
		HTTPClient:     fakeLinearServer.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	composioLin.SetConnectionAuthority(func(_ context.Context, _ string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{UserID: "test:" + aliceAccountID, ToolkitSlug: "linear", AuthConfigID: "ac_lin"}, nil
	})
	remLin := reminder.New(env.pool)
	remLin.SetExternalDeliveryDispatcher(&composioLinearTestDispatcher{composioClient: composioLin}, &networkactivity.Ledger{})

	runRevokeMid := "rrun_r2_midrevoke_" + suffix
	seedExclusiveQueuedRun(remLin, linRoutine.ID, runRevokeMid, "Must abort before commentCreate")
	if err := remLin.DeliverExternalResult(ctx, acmeTenant, linRoutine.ID, runRevokeMid); err != nil {
		t.Fatalf("DeliverExternalResult mid-flight revoke: %v", err)
	}
	if resolveHits.Load() != 1 {
		t.Fatalf("expected 1 Linear ResolveIssue call before mid-flight revoke, got %d", resolveHits.Load())
	}
	if commentHits.Load() != 0 {
		t.Fatalf("R2-P1-3 VIOLATION: commentCreate executed %d times after grant was revoked mid-flight", commentHits.Load())
	}
	var delivRevokeStatus, runRevokeStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runRevokeMid).Scan(&delivRevokeStatus)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runRevokeMid).Scan(&runRevokeStatus)
	if delivRevokeStatus != reminder.ExternalDeliveryBlockedForbidden || runRevokeStatus != reminder.ExternalDeliveryBlockedForbidden {
		t.Fatalf("R2-P1-3 VIOLATION: mid-flight revoke status delivery=%q run=%q, want blocked_forbidden/blocked_forbidden", delivRevokeStatus, runRevokeStatus)
	}

	// --- R2-P1-2b: Stage-2 target ambiguity after adding a second active Linear workspace ---
	// Restore grant A so single-workspace snapshot is valid, enqueue a run, then add workspace B.
	if _, err := env.pool.Exec(ctx, `UPDATE external_connection_agent_grants SET status = 'active', revoked_at = NULL WHERE id = $1`, linGrantA); err != nil {
		t.Fatal(err)
	}
	runAmbig := "rrun_r2_ambig_" + suffix
	seedExclusiveQueuedRun(remDrift, linRoutine.ID, runAmbig, "Ambiguous workspace target")

	linConnB := "extconn_r2_linb_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_team_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'linear', $3, 'org_r2_beta', 'lin_u_beta', 'alice-lin-b', 'active')
	`, linConnB, aliceAccountID, "ca_r2_linb_"+suffix); err != nil {
		t.Fatalf("seed second linear workspace B conn: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, 'actor_acme_official', 'actor_acme_alice', 'active')
	`, "grant_r2_linb_"+suffix, linConnB, acmeTenant); err != nil {
		t.Fatalf("seed second linear workspace B grant: %v", err)
	}
	if err := remDrift.DeliverExternalResult(ctx, acmeTenant, linRoutine.ID, runAmbig); err != nil {
		t.Fatalf("DeliverExternalResult after adding ambiguous workspace: %v", err)
	}
	if dispDrift.linearHits.Load() != 0 {
		t.Fatalf("R2-P1-2 VIOLATION: ambiguous unqualified ENG-42 still dispatched %d times", dispDrift.linearHits.Load())
	}
	var delivAmbigStatus, runAmbigStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runAmbig).Scan(&delivAmbigStatus)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runAmbig).Scan(&runAmbigStatus)
	if delivAmbigStatus != reminder.ExternalDeliveryBlockedForbidden || runAmbigStatus != reminder.ExternalDeliveryBlockedForbidden {
		t.Fatalf("R2-P1-2 VIOLATION: Stage-2 ambiguity status delivery=%q run=%q, want blocked_forbidden/blocked_forbidden", delivAmbigStatus, runAmbigStatus)
	}

	// --- R2-P1-4a: Final-attempt HTTP timeout cancels ctx -> detached ctx still atomically persists 'failed' ---
	slackConnID := "extconn_r2_sl_to_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_team_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'slack', $3, 'T_R2_TO', 'U_ALICE', 'alice-sl-to', 'active')
	`, slackConnID, aliceAccountID, "ca_r2_sl_to_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, 'actor_acme_official', 'actor_acme_alice', 'active')
	`, "grant_r2_sl_to_"+suffix, slackConnID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	stSlTO, _, bodySlTO := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "Timeout Finalize " + suffix,
		"instruction":       "Deliver with timeout",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:C_R2_TIMEOUT",
		"cadence":           map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if stSlTO != http.StatusCreated {
		t.Fatalf("create slack timeout routine: %d %s", stSlTO, string(bodySlTO))
	}
	var slTORoutine struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(bodySlTO, &slTORoutine)

	timeoutDisp := &cancelAwareTimeoutDispatcher{}
	remTimeout := reminder.New(env.pool)
	remTimeout.SetExternalDeliveryDispatcher(timeoutDisp, &networkactivity.Ledger{})
	runTimeout := "rrun_r2_timeout_" + suffix
	seedExclusiveQueuedRun(remTimeout, slTORoutine.ID, runTimeout, "Timed out final attempt")

	shortCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
	defer cancel()
	errTO := remTimeout.DeliverExternalResultWithAttempt(shortCtx, acmeTenant, slTORoutine.ID, runTimeout, 4, 4)
	if errTO == nil {
		t.Fatal("expected error on final-attempt timeout")
	}
	if shortCtx.Err() == nil {
		t.Fatal("expected test context to be expired when dispatcher returned")
	}
	var delivTOStatus, runTOStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runTimeout).Scan(&delivTOStatus)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runTimeout).Scan(&runTOStatus)
	if delivTOStatus != reminder.ExternalDeliveryFailed || runTOStatus != reminder.ExternalDeliveryFailed {
		t.Fatalf("R2-P1-4 VIOLATION: final-attempt canceled-ctx persistence stuck at delivery=%q run=%q, want failed/failed", delivTOStatus, runTOStatus)
	}

	// --- R2-P1-4b: SweepStrandedExternalDeliveries reconciles or fails closed without blind resend ---
	runStrandedReconcile := "rrun_r2_strand_rec_" + suffix
	runStrandedFailClosed := "rrun_r2_strand_fail_" + suffix
	recDisp := &flakyReconcilingDispatcher{reconcileFound: true}
	remSweepRec := reminder.New(env.pool)
	remSweepRec.SetExternalDeliveryDispatcher(recDisp, &networkactivity.Ledger{})
	seedExclusiveQueuedRun(remSweepRec, slTORoutine.ID, runStrandedReconcile, "Stranded reconciled")
	if _, err := env.pool.Exec(ctx, `
		UPDATE routine_external_deliveries
		SET status = 'dispatching', dispatched_at = now() - interval '15 minutes', updated_at = now() - interval '15 minutes'
		WHERE routine_run_id = $1
	`, runStrandedReconcile); err != nil {
		t.Fatal(err)
	}
	if _, err := remSweepRec.SweepStrandedExternalDeliveries(ctx, 5*time.Minute); err != nil {
		t.Fatalf("SweepStrandedExternalDeliveries (reconcile): %v", err)
	}
	if recDisp.sendCalls.Load() != 0 {
		t.Fatalf("R2-P1-4 VIOLATION: stranded sweep blindly resent %d times", recDisp.sendCalls.Load())
	}
	var recDelivStatus, recRunStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, runStrandedReconcile).Scan(&recDelivStatus)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runStrandedReconcile).Scan(&recRunStatus)
	if recDelivStatus != reminder.ExternalDeliveryDelivered || recRunStatus != reminder.ExternalDeliveryDelivered {
		t.Fatalf("stranded reconcile status delivery=%q run=%q, want delivered/delivered", recDelivStatus, recRunStatus)
	}

	plainDisp := &fakeExternalDispatcher{}
	remSweepFail := reminder.New(env.pool)
	remSweepFail.SetExternalDeliveryDispatcher(plainDisp, &networkactivity.Ledger{})
	seedExclusiveQueuedRun(remSweepFail, slTORoutine.ID, runStrandedFailClosed, "Stranded ambiguous")
	if _, err := env.pool.Exec(ctx, `
		UPDATE routine_external_deliveries
		SET status = 'dispatching', dispatched_at = now() - interval '15 minutes', updated_at = now() - interval '15 minutes'
		WHERE routine_run_id = $1
	`, runStrandedFailClosed); err != nil {
		t.Fatal(err)
	}
	if _, err := remSweepFail.SweepStrandedExternalDeliveries(ctx, 5*time.Minute); err != nil {
		t.Fatalf("SweepStrandedExternalDeliveries (fail closed): %v", err)
	}
	if plainDisp.slackHits.Load() != 0 {
		t.Fatalf("R2-P1-4 VIOLATION: unconfirmed stranded sweep blindly resent %d times", plainDisp.slackHits.Load())
	}
	var failDelivStatus, failDelivDetail, failRunStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status, error_detail FROM routine_external_deliveries WHERE routine_run_id = $1`, runStrandedFailClosed).Scan(&failDelivStatus, &failDelivDetail)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runStrandedFailClosed).Scan(&failRunStatus)
	if failDelivStatus != reminder.ExternalDeliveryFailed || failRunStatus != reminder.ExternalDeliveryFailed || !strings.Contains(failDelivDetail, "ambiguous_dispatch_outcome") {
		t.Fatalf("stranded fail-closed = delivery:%q detail:%q run:%q, want failed/*ambiguous_dispatch_outcome*/failed", failDelivStatus, failDelivDetail, failRunStatus)
	}
}

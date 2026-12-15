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

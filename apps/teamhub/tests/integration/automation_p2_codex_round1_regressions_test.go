package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// TestAutomationP2MidRunEditProvenanceIsolationAndBindingFencing verifies:
//   - P1-1: Mid-run results_to edits (room -> external or target A -> target B)
//     never redirect or leak outputs of an already-started Routine Run.
//   - P1-2: External-delivery Routine Runs are isolated from ordinary Room
//     conversation runs in place_agent_inbox_input, and shared Local Runs fail
//     closed (blocked_forbidden) with zero outbound dispatch.
//   - P1-3: Unlinked arbitrary Slack channels on bot bindings and ambiguous
//     multi-workspace Linear targets are rejected; revoking the pinned grant
//     fails closed instead of silently switching to another active workspace.
func TestAutomationP2MidRunEditProvenanceIsolationAndBindingFencing(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "P1-123 Isolation "+suffix, "p123-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	// Seed active Slack OAuth connection + grant and TWO active Linear workspaces + grants.
	slackConnID := "extconn_p123_sl_" + suffix
	linConnA := "extconn_p123_lina_" + suffix
	linConnB := "extconn_p123_linb_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_team_id, remote_user_id, identity_label, status)
		VALUES
		  ($1, $2, 'slack', $3, 'T_ALPHA', 'U_ALICE', 'alice-slack', 'active'),
		  ($4, $2, 'linear', $5, 'org_alpha', 'lin_u_a', 'alice-lin-a', 'active'),
		  ($6, $2, 'linear', $7, 'org_beta', 'lin_u_b', 'alice-lin-b', 'active')
	`, slackConnID, aliceAccountID, "ca_sl_"+suffix, linConnA, "ca_lina_"+suffix, linConnB, "ca_linb_"+suffix); err != nil {
		t.Fatalf("seed connections: %v", err)
	}
	linGrantA := "grant_p123_lina_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES
		  ($1, $2, $3, 'actor_acme_official', 'actor_acme_alice', 'active'),
		  ($4, $5, $3, 'actor_acme_official', 'actor_acme_alice', 'active'),
		  ($6, $7, $3, 'actor_acme_official', 'actor_acme_alice', 'active')
	`, "grant_p123_sl_"+suffix, slackConnID, acmeTenant, linGrantA, linConnA, "grant_p123_linb_"+suffix, linConnB); err != nil {
		t.Fatalf("seed grants: %v", err)
	}

	// Ensure per-room execution context exists.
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
		t.Fatalf("seed context: %v", err)
	}

	remSvc := reminder.New(env.pool)
	dispatcher := &fakeExternalDispatcher{}
	remSvc.SetExternalDeliveryDispatcher(dispatcher, &networkactivity.Ledger{})

	seedExclusiveRun := func(routineID, runID, finalResp string) (string, string) {
		t.Helper()
		localRunID := ids.New("alr")
		inputID := ids.New("ari")
		msgID := ids.New("msg")
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, fired_routine_id, fired_routine_instruction)
			VALUES ($1, $2, $3, 'actor_acme_alice', 'Trigger', '[{"type":"text","content":"Trigger"}]'::jsonb, 'agent_runtime', $4, 'Trigger instruction')
		`, msgID, acmeTenant, roomID, routineID); err != nil {
			t.Fatalf("seed msg: %v", err)
		}
		termJSON, _ := json.Marshal(map[string]string{"finalResponse": finalResp})
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_local_runs (run_id, context_key, status, context_kind, context_id, terminal, started_at, finished_at)
			VALUES ($1, $2, 'succeeded', 'room', $3, $4::jsonb, now(), now())
		`, localRunID, contextKey, roomID, string(termJSON)); err != nil {
			t.Fatalf("seed local run: %v", err)
		}
		payloadJSON, _ := json.Marshal(map[string]any{
			"messageId": msgID,
			"acceptedNotification": map[string]any{
				"inboxId":  "room:" + roomID,
				"messages": []map[string]any{{"id": msgID}},
			},
		})
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_runtime_inputs (context_key, input_id, payload, payload_hash, source_kind, source_inbox_id, source_message_id, status)
			VALUES ($1, $2, $3::jsonb, sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $5, 'handled')
		`, contextKey, inputID, string(payloadJSON), "room:"+roomID, msgID); err != nil {
			t.Fatalf("seed runtime input: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal)
			VALUES ($1, $2, $3, 'initial', 1)
		`, localRunID, contextKey, inputID); err != nil {
			t.Fatalf("seed local run input: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO routine_runs (
				id, tenant_id, room_id, routine_id, trigger_kind, status, message_id, run_session_id,
				results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot
			)
			SELECT $1, $2, $3, r.id, 'scheduled', 'succeeded', $4, $5,
				r.results_to_mode, r.results_to_target, r.results_to_owner_actor_id, r.results_to_binding_snapshot
			FROM room_reminders r WHERE r.id = $6 AND r.tenant_id = $2
		`, runID, acmeTenant, roomID, msgID, localRunID, routineID); err != nil {
			t.Fatalf("seed routine run: %v", err)
		}
		return localRunID, msgID
	}

	// P1-1a: Routine starts as local 'room'; mid-run PATCH switches to external_channel.
	// EnqueueExternalDeliveryTx reads Run snapshot ('room') and MUST NOT enqueue external delivery!
	st, _, rawRoom := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":             "Room To External " + suffix,
		"instruction":      "Local summary",
		"mention_actor_id": "actor_acme_official",
		"results_to_mode":  "room",
		"cadence":          map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if st != http.StatusCreated {
		t.Fatalf("create room routine: %d %s", st, string(rawRoom))
	}
	var roomRoutine struct {
		ID       string `json:"id"`
		Revision int64  `json:"revision"`
	}
	_ = json.Unmarshal(rawRoom, &roomRoutine)
	runLocalSnap := "rrun_p11a_" + suffix
	seedExclusiveRun(roomRoutine.ID, runLocalSnap, "Private room draft")

	// Mid-run edit routine to external_channel.
	stPatch, _, bodyPatch := env.request(alice, http.MethodPatch, "/v0/routines/"+roomRoutine.ID, map[string]any{
		"expected_revision": roomRoutine.Revision,
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:C_OPS_A",
	}, "")
	if stPatch != http.StatusOK {
		t.Fatalf("patch room -> external_channel: %d %s", stPatch, string(bodyPatch))
	}
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := remSvc.EnqueueExternalDeliveryTx(ctx, tx, acmeTenant, roomRoutine.ID, runLocalSnap); err != nil {
		t.Fatalf("EnqueueExternalDeliveryTx on room snapshot: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := countRows(t, env, `SELECT count(*) FROM routine_external_deliveries WHERE routine_run_id = '`+runLocalSnap+`'`); got != 0 {
		t.Fatalf("P1-1 VIOLATION: mid-run room->external edit enqueued %d external deliveries for prior room run", got)
	}

	// P1-1b: Routine starts targeting C_OPS_A; mid-run PATCH redirects to C_OPS_B.
	// DeliverExternalResult MUST block dispatch (blocked_forbidden) with 0 outbound sends.
	var revAfterPatch int64
	_ = env.pool.QueryRow(ctx, `SELECT revision FROM room_reminders WHERE id = $1`, roomRoutine.ID).Scan(&revAfterPatch)
	runTargetA := "rrun_p11b_" + suffix
	seedExclusiveRun(roomRoutine.ID, runTargetA, "Target A run")
	tx2, _ := env.pool.Begin(ctx)
	if err := remSvc.EnqueueExternalDeliveryTx(ctx, tx2, acmeTenant, roomRoutine.ID, runTargetA); err != nil {
		t.Fatalf("enqueue target A run: %v", err)
	}
	_ = tx2.Commit(ctx)

	stPatchB, _, bodyPatchB := env.request(alice, http.MethodPatch, "/v0/routines/"+roomRoutine.ID, map[string]any{
		"expected_revision": revAfterPatch,
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:C_OPS_B",
	}, "")
	if stPatchB != http.StatusOK {
		t.Fatalf("patch C_OPS_A -> C_OPS_B: %d %s", stPatchB, string(bodyPatchB))
	}
	if err := remSvc.DeliverExternalResult(ctx, acmeTenant, roomRoutine.ID, runTargetA); err != nil {
		t.Fatalf("DeliverExternalResult after mid-run target edit: %v", err)
	}
	if dispatcher.slackHits.Load() != 0 {
		t.Fatalf("P1-1 VIOLATION: mid-run target redirect still sent %d Slack messages", dispatcher.slackHits.Load())
	}
	var driftStatus string
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runTargetA).Scan(&driftStatus)
	if driftStatus != reminder.ExternalDeliveryBlockedForbidden {
		t.Fatalf("mid-run target drift status = %q, want %q", driftStatus, reminder.ExternalDeliveryBlockedForbidden)
	}

	// P1-2: Shared Local Run (ordinary conversation input attached to the same Local Run)
	// MUST fail closed with blocked_forbidden and 0 outbound sends.
	runShared := "rrun_p12_" + suffix
	sharedLocalRunID, _ := seedExclusiveRun(roomRoutine.ID, runShared, "Mixed private room answer + routine")
	ordinaryMsgID := ids.New("msg")
	ordinaryInputID := ids.New("ari")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'Private human DM question', '[{"type":"text","content":"Private human DM question"}]'::jsonb)
	`, ordinaryMsgID, acmeTenant, roomID); err != nil {
		t.Fatalf("attach ordinary conversation message: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_runtime_inputs (context_key, input_id, payload, payload_hash, source_kind, source_inbox_id, source_message_id, status)
		VALUES ($1, $2, jsonb_build_object('messageId', $3::text), sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $3, 'handled')
	`, contextKey, ordinaryInputID, ordinaryMsgID, "room:"+roomID); err != nil {
		t.Fatalf("attach ordinary conversation input: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal)
		VALUES ($1, $2, $3, 'steer', 2)
	`, sharedLocalRunID, contextKey, ordinaryInputID); err != nil {
		t.Fatalf("attach ordinary conversation input to shared run: %v", err)
	}
	tx3, _ := env.pool.Begin(ctx)
	if err := remSvc.EnqueueExternalDeliveryTx(ctx, tx3, acmeTenant, roomRoutine.ID, runShared); err != nil {
		t.Fatalf("enqueue shared run: %v", err)
	}
	_ = tx3.Commit(ctx)
	if err := remSvc.DeliverExternalResult(ctx, acmeTenant, roomRoutine.ID, runShared); err != nil {
		t.Fatalf("DeliverExternalResult on shared run: %v", err)
	}
	if dispatcher.slackHits.Load() != 0 {
		t.Fatalf("P1-2 VIOLATION: shared Local Run leaked %d outbound messages", dispatcher.slackHits.Load())
	}
	var sharedStatus string
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runShared).Scan(&sharedStatus)
	if sharedStatus != reminder.ExternalDeliveryBlockedForbidden {
		t.Fatalf("shared Local Run status = %q, want %q", sharedStatus, reminder.ExternalDeliveryBlockedForbidden)
	}

	// P1-2 SQL isolation: place_agent_inbox_input MUST NOT steer an external-delivery
	// routine message into an active ordinary conversation run (creates distinct queued run).
	ordActiveRunID := ids.New("alr")
	ordActiveMsgID := ids.New("msg")
	ordActiveInpID := ids.New("ari")
	extRoutineMsgID := ids.New("msg")
	extRoutineInpID := ids.New("ari")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'Ordinary chat', '[{"type":"text","content":"Ordinary chat"}]'::jsonb)
	`, ordActiveMsgID, acmeTenant, roomID); err != nil {
		t.Fatalf("seed active ordinary msg: %v", err)
	}
	extRunID := ids.New("rrun")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, fired_routine_id, fired_routine_instruction)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'External routine prompt', '[{"type":"text","content":"External routine prompt"}]'::jsonb, 'agent_runtime', $4, 'External prompt')
	`, extRoutineMsgID, acmeTenant, roomID, roomRoutine.ID); err != nil {
		t.Fatalf("seed external routine msg: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO routine_runs (
			id, tenant_id, room_id, routine_id, trigger_kind, status, message_id,
			results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot
		)
		SELECT $1, $2, $3, r.id, 'scheduled', 'running', $4,
			r.results_to_mode, r.results_to_target, r.results_to_owner_actor_id, r.results_to_binding_snapshot
		FROM room_reminders r WHERE r.id = $5 AND r.tenant_id = $2
	`, extRunID, acmeTenant, roomID, extRoutineMsgID, roomRoutine.ID); err != nil {
		t.Fatalf("seed external routine_run for place_agent_inbox_input test: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_local_runs (run_id, context_key, status, context_kind, context_id, started_at)
		VALUES ($1, $2, 'running', 'room', $3, now())
	`, ordActiveRunID, contextKey, roomID); err != nil {
		t.Fatalf("seed active ordinary run: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_runtime_inputs (context_key, input_id, payload, payload_hash, source_kind, source_inbox_id, source_message_id, status)
		VALUES ($1, $2, jsonb_build_object('messageId', $3::text), sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $3, 'handled')
	`, contextKey, ordActiveInpID, ordActiveMsgID, "room:"+roomID); err != nil {
		t.Fatalf("seed active ordinary input: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal)
		VALUES ($1, $2, $3, 'initial', 1)
	`, ordActiveRunID, contextKey, ordActiveInpID); err != nil {
		t.Fatalf("seed active ordinary run link: %v", err)
	}
	extPayload, _ := json.Marshal(map[string]any{
		"messageId":      extRoutineMsgID,
		"sourceInboxIds": []string{"room:" + roomID},
		"acceptedNotification": map[string]any{
			"inboxId": "room:" + roomID,
			"messages": []map[string]any{{
				"id":            extRoutineMsgID,
				"messageKind":   "conversation",
				"deliveryMode":  "steer",
				"authorActorId": "actor_acme_alice",
			}},
		},
	})
	if _, err := env.pool.Exec(ctx, `
		SELECT place_agent_inbox_input($1, $2, $3, $4, $5::jsonb, true)
	`, contextKey, "room:"+roomID, extRoutineMsgID, extRoutineInpID, string(extPayload)); err != nil {
		t.Fatalf("place_agent_inbox_input: %v", err)
	}
	var attachedRunID string
	if err := env.pool.QueryRow(ctx, `
		SELECT run_id FROM agent_local_run_inputs WHERE context_key = $1 AND input_id = $2
	`, contextKey, extRoutineInpID).Scan(&attachedRunID); err != nil {
		t.Fatalf("query placed run_id: %v", err)
	}
	if attachedRunID == ordActiveRunID {
		t.Fatalf("P1-2 VIOLATION: place_agent_inbox_input merged external-delivery routine message into active ordinary conversation run %s", ordActiveRunID)
	}

	// P1-3a: Two active Linear workspaces reject unqualified linear:ENG-42,
	// accept scoped linear:org_alpha:ENG-42, and revoking org_alpha's grant
	// fails closed instead of silently switching to org_beta.
	stAmb, _, bodyAmb := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "Ambiguous Linear " + suffix,
		"instruction":       "Should reject ambiguous multi-workspace linear target.",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "linear_issue",
		"results_to_target": "linear:ENG-42",
		"cadence":           map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if stAmb != http.StatusForbidden && stAmb != http.StatusBadRequest {
		t.Fatalf("P1-3 VIOLATION: unqualified multi-workspace Linear target returned %d %s, want 403/400", stAmb, string(bodyAmb))
	}

	stScoped, _, bodyScoped := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "Scoped Linear Alpha " + suffix,
		"instruction":       "Deliver strictly to org_alpha.",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "linear_issue",
		"results_to_target": "linear:org_alpha:ENG-42",
		"cadence":           map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if stScoped != http.StatusCreated {
		t.Fatalf("scoped linear:org_alpha:ENG-42 failed: %d %s", stScoped, string(bodyScoped))
	}
	var scopedLinear struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(bodyScoped, &scopedLinear)

	// Revoke ONLY org_alpha's grant (org_beta remains active!). Stage-2 MUST fail closed.
	runAlpha := "rrun_p13_lin_" + suffix
	seedExclusiveRun(scopedLinear.ID, runAlpha, "Org Alpha secret update")
	tx4, _ := env.pool.Begin(ctx)
	if err := remSvc.EnqueueExternalDeliveryTx(ctx, tx4, acmeTenant, scopedLinear.ID, runAlpha); err != nil {
		t.Fatalf("enqueue org_alpha run: %v", err)
	}
	_ = tx4.Commit(ctx)
	if _, err := env.pool.Exec(ctx, `UPDATE external_connection_agent_grants SET status = 'revoked', revoked_at = now(), revision = revision + 1 WHERE id = $1`, linGrantA); err != nil {
		t.Fatalf("revoke org_alpha grant: %v", err)
	}
	if err := remSvc.DeliverExternalResult(ctx, acmeTenant, scopedLinear.ID, runAlpha); err != nil {
		t.Fatalf("DeliverExternalResult after org_alpha grant revoke: %v", err)
	}
	if dispatcher.linearHits.Load() != 0 {
		t.Fatalf("P1-3 VIOLATION: revoked org_alpha grant silently fell back to org_beta (%d hits)", dispatcher.linearHits.Load())
	}
	var linStatus string
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, runAlpha).Scan(&linStatus)
	if linStatus != reminder.ExternalDeliveryBlockedForbidden {
		t.Fatalf("revoked org_alpha grant status = %q, want %q", linStatus, reminder.ExternalDeliveryBlockedForbidden)
	}

	// P1-3b: Slack bot binding (external_channel_bindings) without active
	// external_conversation_links for arbitrary channel MUST be rejected!
	if _, err := env.pool.Exec(ctx, `UPDATE external_connections SET status = 'revoked' WHERE id = $1`, slackConnID); err != nil {
		t.Fatal(err)
	}
	botBindingID := ids.New("echb")
	botRouteID := ids.New("ecrt")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_channel_bindings (
			id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
			owner_external_user_id, relay_route_id, enabled, created_by_actor_id
		) VALUES ($1, $2, 'actor_acme_official', 'slack', 'T_BOT_ONLY', 'Bot WS', 'U_OWNER', $3, true, 'actor_acme_alice')
	`, botBindingID, acmeTenant, botRouteID); err != nil {
		t.Fatalf("seed slack bot binding: %v", err)
	}
	stUnlinked, _, bodyUnlinked := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "Unlinked Bot Channel " + suffix,
		"instruction":       "Must reject unlinked channel on bot binding.",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:C_ARBITRARY_UNLINKED",
		"cadence":           map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if stUnlinked != http.StatusForbidden {
		t.Fatalf("P1-3 VIOLATION: arbitrary unlinked Slack channel fell into bot binding[0]: %d %s", stUnlinked, string(bodyUnlinked))
	}
}

type flakyReconcilingDispatcher struct {
	sendCalls      atomic.Int32
	reconcileCalls atomic.Int32
	sendErr        error
	reconcileFound bool
}

func (d *flakyReconcilingDispatcher) DeliverToExternalChannel(_ context.Context, _, _ string, _ reminder.ExternalDeliveryRoute, _ string) (reminder.ExternalDeliveryReceipt, error) {
	d.sendCalls.Add(1)
	if d.sendErr != nil {
		return reminder.ExternalDeliveryReceipt{}, d.sendErr
	}
	return reminder.ExternalDeliveryReceipt{ExternalMessageID: "1700999999.000111", BotActorID: "U_BOT"}, nil
}

func (d *flakyReconcilingDispatcher) DeliverToLinearIssue(_ context.Context, _, _ string, _ reminder.ExternalDeliveryRoute, _, _ string) (reminder.ExternalDeliveryReceipt, error) {
	d.sendCalls.Add(1)
	if d.sendErr != nil {
		return reminder.ExternalDeliveryReceipt{}, d.sendErr
	}
	return reminder.ExternalDeliveryReceipt{ExternalMessageID: "lin_cmt_999", BotActorID: "lin_bot"}, nil
}

var _ reminder.ExternalDeliveryReconciler = (*flakyReconcilingDispatcher)(nil)

func (d *flakyReconcilingDispatcher) ReconcileExternalDelivery(
	_ context.Context,
	_, _ string,
	_ reminder.ExternalDeliveryRoute,
	_ string,
) (reminder.ExternalDeliveryReceipt, bool, bool, error) {
	d.reconcileCalls.Add(1)
	if d.reconcileFound {
		return reminder.ExternalDeliveryReceipt{ExternalMessageID: "1700888888.000222", BotActorID: "U_BOT"}, true, false, nil
	}
	return reminder.ExternalDeliveryReceipt{}, false, false, nil
}

// TestAutomationP2ExternalDeliveryCrashIdempotencyAndFinalAttemptExposure verifies P1-4 & P2-7:
//   - A run left in 'dispatching' after a post-send crash NEVER resends blindly:
//     without reconciliation it fails closed with 'ambiguous_dispatch_outcome' in
//     both routine_external_deliveries and routine_runs; with a reconciler that
//     confirms the prior send it converges to 'delivered' with 0 resends.
//   - Final retry exhaustion atomically marks BOTH routine_external_deliveries
//     and routine_runs as 'failed', returns a non-nil error (never swallowed),
//     and strips raw provider error prose from persisted error_detail.
func TestAutomationP2ExternalDeliveryCrashIdempotencyAndFinalAttemptExposure(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "P1-4 Crash Safe "+suffix, "p14-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	slackConnID := "extconn_p14_sl_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_team_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'slack', $3, 'T_P14', 'U_ALICE', 'alice-sl', 'active')
	`, slackConnID, aliceAccountID, "ca_p14_"+suffix); err != nil {
		t.Fatalf("seed slack connection: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, 'actor_acme_official', 'actor_acme_alice', 'active')
	`, "grant_p14_"+suffix, slackConnID, acmeTenant); err != nil {
		t.Fatalf("seed slack grant: %v", err)
	}
	st, _, rawRoutine := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":              "Crash Safe Delivery " + suffix,
		"instruction":       "Deliver report",
		"mention_actor_id":  "actor_acme_official",
		"results_to_mode":   "external_channel",
		"results_to_target": "channel:C_P14",
		"cadence":           map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "")
	if st != http.StatusCreated {
		t.Fatalf("create routine: %d %s", st, string(rawRoutine))
	}
	var routineOut struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rawRoutine, &routineOut)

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

	seedQueuedRun := func(remSvc *reminder.Service, runID string) {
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
		`, msgID, acmeTenant, roomID, routineOut.ID); err != nil {
			t.Fatalf("seed run msg %s: %v", runID, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_local_runs (run_id, context_key, status, context_kind, context_id, terminal, started_at, finished_at)
			VALUES ($1, $2, 'succeeded', 'room', $3, '{"finalResponse":"Healthy report"}'::jsonb, now(), now())
		`, localRunID, contextKey, roomID); err != nil {
			t.Fatalf("seed local run %s: %v", runID, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_runtime_inputs (context_key, input_id, payload, payload_hash, source_kind, source_inbox_id, source_message_id, status)
			VALUES ($1, $2, jsonb_build_object('messageId', $3::text), sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $3, 'handled')
		`, contextKey, inputID, msgID, "room:"+roomID); err != nil {
			t.Fatalf("seed runtime input %s: %v", runID, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal)
			VALUES ($1, $2, $3, 'initial', 1)
		`, localRunID, contextKey, inputID); err != nil {
			t.Fatalf("seed local run input %s: %v", runID, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO routine_runs (
				id, tenant_id, room_id, routine_id, trigger_kind, status, message_id, run_session_id,
				results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot
			)
			SELECT $1, $2, $3, r.id, 'scheduled', 'succeeded', $4, $5,
				r.results_to_mode, r.results_to_target, r.results_to_owner_actor_id, r.results_to_binding_snapshot
			FROM room_reminders r WHERE r.id = $6 AND r.tenant_id = $2
		`, runID, acmeTenant, roomID, msgID, localRunID, routineOut.ID); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
		if err := remSvc.EnqueueExternalDeliveryTx(ctx, tx, acmeTenant, routineOut.ID, runID); err != nil {
			t.Fatalf("EnqueueExternalDeliveryTx %s: %v", runID, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}

	// Case 1: Post-send crash ('dispatching') without reconciler -> fail closed with 0 resends.
	plainDisp := &fakeExternalDispatcher{}
	remPlain := reminder.New(env.pool)
	remPlain.SetExternalDeliveryDispatcher(plainDisp, &networkactivity.Ledger{})
	crashRun1 := "rrun_p14_crash1_" + suffix
	seedQueuedRun(remPlain, crashRun1)
	if _, err := env.pool.Exec(ctx, `UPDATE routine_external_deliveries SET status = 'dispatching' WHERE routine_run_id = $1`, crashRun1); err != nil {
		t.Fatal(err)
	}
	errCrash1 := remPlain.DeliverExternalResultWithAttempt(ctx, acmeTenant, routineOut.ID, crashRun1, 2, 4)
	if errCrash1 == nil {
		t.Fatal("expected non-nil error on ambiguous post-send crash recovery without reconciler")
	}
	if plainDisp.slackHits.Load() != 0 {
		t.Fatalf("P1-4 VIOLATION: crashed dispatching row resent %d times", plainDisp.slackHits.Load())
	}
	var delivStatus1, runStatus1 string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, crashRun1).Scan(&delivStatus1)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, crashRun1).Scan(&runStatus1)
	if delivStatus1 != "failed" || runStatus1 != "failed" {
		t.Fatalf("atomic crash state mismatch: delivery=%q run=%q, want failed/failed", delivStatus1, runStatus1)
	}

	// Case 2: Post-send crash ('dispatching') WITH reconciler confirming prior send -> delivered, 0 resends.
	reconcileDisp := &flakyReconcilingDispatcher{reconcileFound: true}
	remRec := reminder.New(env.pool)
	remRec.SetExternalDeliveryDispatcher(reconcileDisp, &networkactivity.Ledger{})
	crashRun2 := "rrun_p14_crash2_" + suffix
	seedQueuedRun(remRec, crashRun2)
	if _, err := env.pool.Exec(ctx, `UPDATE routine_external_deliveries SET status = 'dispatching' WHERE routine_run_id = $1`, crashRun2); err != nil {
		t.Fatal(err)
	}
	if err := remRec.DeliverExternalResultWithAttempt(ctx, acmeTenant, routineOut.ID, crashRun2, 2, 4); err != nil {
		t.Fatalf("reconciled crash recovery returned unexpected error: %v", err)
	}
	if reconcileDisp.sendCalls.Load() != 0 || reconcileDisp.reconcileCalls.Load() != 1 {
		t.Fatalf("expected 0 resends and 1 reconcile call, got sends=%d reconciles=%d", reconcileDisp.sendCalls.Load(), reconcileDisp.reconcileCalls.Load())
	}
	var delivStatus2, runStatus2 string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM routine_external_deliveries WHERE routine_run_id = $1`, crashRun2).Scan(&delivStatus2)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, crashRun2).Scan(&runStatus2)
	if delivStatus2 != reminder.ExternalDeliveryDelivered || runStatus2 != reminder.ExternalDeliveryDelivered {
		t.Fatalf("reconciled status mismatch: delivery=%q run=%q, want delivered/delivered", delivStatus2, runStatus2)
	}

	// Case 3: Final attempt exhaustion marks BOTH tables failed, returns error (never swallows),
	// and strips raw provider prose from error_detail (P1-4 + P2-7).
	failingDisp := &flakyReconcilingDispatcher{
		sendErr: errors.New("upstream 502 raw_secret_stack_trace token=xoxb-leak-123456"),
	}
	remFail := reminder.New(env.pool)
	remFail.SetExternalDeliveryDispatcher(failingDisp, &networkactivity.Ledger{})
	failRun := "rrun_p14_final_" + suffix
	seedQueuedRun(remFail, failRun)
	errFinal := remFail.DeliverExternalResultWithAttempt(ctx, acmeTenant, routineOut.ID, failRun, 4, 4)
	if errFinal == nil {
		t.Fatal("P1-4 VIOLATION: final attempt failure was swallowed (returned nil)")
	}
	var delivStatus3, runStatus3, errDetail3 string
	_ = env.pool.QueryRow(ctx, `SELECT status, error_detail FROM routine_external_deliveries WHERE routine_run_id = $1`, failRun).Scan(&delivStatus3, &errDetail3)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(external_delivery_status, '') FROM routine_runs WHERE id = $1`, failRun).Scan(&runStatus3)
	if delivStatus3 != "failed" || runStatus3 != "failed" {
		t.Fatalf("final-attempt atomic state mismatch: delivery=%q run=%q, want failed/failed", delivStatus3, runStatus3)
	}
	if strings.Contains(errDetail3, "raw_secret_stack_trace") || strings.Contains(errDetail3, "xoxb-leak") {
		t.Fatalf("P2-7 VIOLATION: raw provider error prose leaked into error_detail: %q", errDetail3)
	}
}

// TestAutomationP2AgentProvisioningManagedIsolationAndExhaustedRRule verifies:
//   - P1-6: Agent-created once_wait and watch-pr populate verified Human Sponsor
//     event_owner_actor_id and return non-empty redacted webhook_provisioning.
//   - P1-9: Auto-provisioned managed OAuth endpoints are excluded from manual
//     GET /v0/webhooks and rejected with 403 on Get/Update/RotateSecret/Deliveries.
//   - P2-6: Already-exhausted RRULE returns exhausted error (not generic invalid).
func TestAutomationP2AgentProvisioningManagedIsolationAndExhaustedRRule(t *testing.T) {
	allowParallelIntegrationTest(t)

	var ghCreateHits atomic.Int32
	fakeComposio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var body struct {
				Endpoint string `json:"endpoint"`
				Method   string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.EqualFold(body.Method, http.MethodPost) && strings.HasSuffix(body.Endpoint, "/hooks") {
				id := 880000 + int(ghCreateHits.Add(1))
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":` + strconv.Itoa(id) + `,"active":true,"events":["pull_request"]}}`))
				return
			}
			if strings.EqualFold(body.Method, http.MethodDelete) && strings.Contains(body.Endpoint, "/hooks/") {
				_, _ = w.Write([]byte(`{"status":204,"data":{}}`))
				return
			}
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer fakeComposio.Close()

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.PublicWebURL = "https://teamhub.example.test"
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
		cfg.ExternalApps.ComposioBaseURL = fakeComposio.URL
		cfg.ExternalApps.ComposioAPIKey = "synthetic-composio-key"
		cfg.ExternalApps.ComposioEnvironmentKey = "test"
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")

	// Seed Alice's active GitHub OAuth connection + upstream record for Composio authority.
	ghConnID := "extconn_p16_gh_" + suffix
	ghUpstreamID := "ca_p16_gh_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, 'github', 'ac_github')
	`, ghUpstreamID, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatalf("seed github oauth upstream: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'github', $3, 'gh_alice', 'alice-gh', 'active')
	`, ghConnID, aliceAccountID, ghUpstreamID); err != nil {
		t.Fatalf("seed github oauth connection: %v", err)
	}

	var anotherMeMgmtID string
	if err := pool.QueryRow(ctx, `
		SELECT agent_management_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'
	`).Scan(&anotherMeMgmtID); err != nil {
		t.Fatalf("lookup anotherme management id: %v", err)
	}
	issued, err := agentcredential.New(pool).IssueManaged(ctx, anotherMeMgmtID, "P1-6 Agent Provisioning Test")
	if err != nil {
		t.Fatalf("issue agent token: %v", err)
	}
	token := issued.AccessToken

	// P1-6a: Agent creates once_wait on github acme/linger#42 -> event_owner_actor_id populated + webhook_provisioning returned.
	stWait, _, bodyWait := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines", token, map[string]any{
		"invocation_id": "inv-p16-wait-" + suffix,
		"name":          "Wait PR 42",
		"instruction":   "Notify when PR 42 merges.",
		"schedule": map[string]any{
			"kind":              "once_wait",
			"wait_event_source": "github",
			"wait_event_key":    "acme/linger#42",
			"wait_event_kinds":  []string{"pr_merged"},
		},
	}, taskDelegationRoomContext(directRoom))
	if stWait != http.StatusOK {
		t.Fatalf("Agent once_wait create failed: %d %s", stWait, string(bodyWait))
	}
	var waitResp struct {
		Routine struct {
			ID                  string `json:"id"`
			WebhookProvisioning []struct {
				Provider string `json:"provider"`
				Target   string `json:"target"`
				Status   string `json:"status"`
				Hint     string `json:"hint"`
			} `json:"webhook_provisioning"`
		} `json:"routine"`
	}
	if err := json.Unmarshal(bodyWait, &waitResp); err != nil {
		t.Fatalf("decode once_wait response: %v", err)
	}
	if len(waitResp.Routine.WebhookProvisioning) != 1 || waitResp.Routine.WebhookProvisioning[0].Status != "active" {
		t.Fatalf("P1-6 VIOLATION: Agent once_wait webhook_provisioning = %+v, want [active]", waitResp.Routine.WebhookProvisioning)
	}
	var waitOwner string
	if err := pool.QueryRow(ctx, `SELECT coalesce(event_owner_actor_id, '') FROM room_reminders WHERE id = $1`, waitResp.Routine.ID).Scan(&waitOwner); err != nil {
		t.Fatal(err)
	}
	if waitOwner != "actor_acme_alice" {
		t.Fatalf("P1-6 VIOLATION: once_wait event_owner_actor_id = %q, want actor_acme_alice", waitOwner)
	}

	// P1-6b: Agent creates watch-pr on acme/linger#43 -> event_owner_actor_id populated + webhook_provisioning reused.
	stWatch, _, bodyWatch := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines/watch-pr", token, map[string]any{
		"invocation_id": "inv-p16-wpr-" + suffix,
		"pr":            "acme/linger#43",
		"for_duration":  "2h",
	}, taskDelegationRoomContext(directRoom))
	if stWatch != http.StatusOK {
		t.Fatalf("Agent watch-pr create failed: %d %s", stWatch, string(bodyWatch))
	}
	var watchResp struct {
		Routine struct {
			ID                  string `json:"id"`
			WebhookProvisioning []struct {
				Provider string `json:"provider"`
				Target   string `json:"target"`
				Status   string `json:"status"`
			} `json:"webhook_provisioning"`
		} `json:"routine"`
	}
	if err := json.Unmarshal(bodyWatch, &watchResp); err != nil {
		t.Fatalf("decode watch-pr response: %v", err)
	}
	if len(watchResp.Routine.WebhookProvisioning) != 1 || watchResp.Routine.WebhookProvisioning[0].Status != "reused" {
		t.Fatalf("P1-6 VIOLATION: Agent watch-pr webhook_provisioning = %+v, want [reused]", watchResp.Routine.WebhookProvisioning)
	}
	var watchOwner string
	if err := pool.QueryRow(ctx, `SELECT coalesce(event_owner_actor_id, '') FROM room_reminders WHERE id = $1`, watchResp.Routine.ID).Scan(&watchOwner); err != nil {
		t.Fatal(err)
	}
	if watchOwner != "actor_acme_alice" {
		t.Fatalf("P1-6 VIOLATION: watch-pr event_owner_actor_id = %q, want actor_acme_alice", watchOwner)
	}

	// P1-9: Managed OAuth endpoint MUST be hidden from GET /v0/webhooks and
	// forbidden (403) on Get, Update, RotateSecret, and ListDeliveries!
	var managedEndpointID string
	if err := pool.QueryRow(ctx, `
		SELECT webhook_endpoint_id FROM managed_oauth_webhooks
		WHERE tenant_id = $1 AND owner_actor_id = 'actor_acme_alice' AND target_scope = 'acme/linger'
	`, acmeTenant).Scan(&managedEndpointID); err != nil {
		t.Fatalf("lookup managed endpoint id: %v", err)
	}
	stList, _, bodyList := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/webhooks", nil, "")
	if stList != http.StatusOK {
		t.Fatalf("list manual webhooks: %d %s", stList, string(bodyList))
	}
	if strings.Contains(string(bodyList), managedEndpointID) {
		t.Fatalf("P1-9 VIOLATION: managed OAuth webhook %s leaked into manual List: %s", managedEndpointID, string(bodyList))
	}
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"get", http.MethodGet, "/v0/tenants/" + acmeTenant + "/webhooks/" + managedEndpointID, nil},
		{"patch", http.MethodPatch, "/v0/tenants/" + acmeTenant + "/webhooks/" + managedEndpointID, map[string]any{"name": "Tampered"}},
		{"rotate", http.MethodPost, "/v0/tenants/" + acmeTenant + "/webhooks/" + managedEndpointID + "/rotate-secret", nil},
		{"deliveries", http.MethodGet, "/v0/tenants/" + acmeTenant + "/webhooks/" + managedEndpointID + "/deliveries", nil},
	} {
		stOp, _, bodyOp := env.request(alice, tc.method, tc.path, tc.body, "")
		if stOp != http.StatusForbidden {
			t.Fatalf("P1-9 VIOLATION: manual webhook %s on managed endpoint returned %d %s, want 403", tc.name, stOp, string(bodyOp))
		}
	}

	// P2-6: Exhausted RRULE returns exhausted message (not generic invalid_rrule).
	stExh, _, bodyExh := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoom+"/routines", map[string]any{
		"name":        "Past UNTIL RRULE",
		"instruction": "Already exhausted.",
		"cadence": map[string]any{
			"kind":     "rrule",
			"timezone": "UTC",
			"rrule":    "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20200101T000000Z",
		},
	}, "")
	if stExh != http.StatusBadRequest || !strings.Contains(strings.ToLower(string(bodyExh)), "no remaining future") {
		t.Fatalf("P2-6 VIOLATION: exhausted RRULE response = %d %s, want 400 with exhausted explanation", stExh, string(bodyExh))
	}
}

// TestAutomationP2DisconnectSettlementDurableCleanupAndProvisionRace verifies:
//   - P1-7: externalsource.Service.Disconnect settles undelivered pending wakes
//     and active routine runs linked to managed webhooks, persists durable
//     managed_oauth_webhook_cleanups, and drains remote hook deletion BEFORE
//     calling upstream OAuth Revoke.
//   - P1-8: Concurrent EnsureManagedOAuthWebhook vs Disconnect race never leaves
//     an active managed webhook on an inactive/disconnected connection and cleans
//     up remote hooks created during the race.
func TestAutomationP2DisconnectSettlementDurableCleanupAndProvisionRace(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	roomID := env.createRoom(alice, acmeTenant, "Disconnect Cleanup "+suffix, "disc-"+suffix)

	var opSeq atomic.Int32
	var remoteDeleteSeq atomic.Int32
	var revokeSeq atomic.Int32
	var raceHookCreateEntered chan struct{}
	var raceHookCreateRelease chan struct{}
	var raceGateMu sync.Mutex

	fakeComposio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tools/execute/proxy") {
			var body struct {
				Endpoint string `json:"endpoint"`
				Method   string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.EqualFold(body.Method, http.MethodPost) && strings.HasSuffix(body.Endpoint, "/hooks") {
				raceGateMu.Lock()
				entered, release := raceHookCreateEntered, raceHookCreateRelease
				raceGateMu.Unlock()
				if entered != nil && release != nil {
					close(entered)
					<-release
				}
				_, _ = w.Write([]byte(`{"status":201,"data":{"id":777123,"active":true,"events":["pull_request"]}}`))
				return
			}
			if strings.EqualFold(body.Method, http.MethodDelete) && strings.Contains(body.Endpoint, "/hooks/") {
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
		t.Fatalf("ConfigureManagedApps: %v", err)
	}
	extSvc.SetRemoteWebhookCleaner(composioClient)

	// Part A (P1-7): Provision managed hook, seed pending wake + running routine_run,
	// Disconnect, and run River cleanup worker -> verify wake/run settled AND
	// remoteDeleteSeq < revokeSeq!
	ghConnID := "extconn_p17_gh_" + suffix
	ghUpstreamID := "ca_p17_gh_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, 'github', 'ac_gh')
	`, ghUpstreamID, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, 'github', $3, 'gh_alice', 'alice-gh', 'active', 1)
	`, ghConnID, aliceAccountID, ghUpstreamID); err != nil {
		t.Fatal(err)
	}
	provRes := whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
		TenantID:       acmeTenant,
		OwnerActorID:   "actor_acme_alice",
		OwnerAccountID: aliceAccountID,
		Provider:       "github",
		TargetScope:    "acme/p17-repo",
	})
	if provRes.Status != webhook.ProvisionStatusActive {
		t.Fatalf("provision p17 hook = %+v, want active", provRes)
	}
	var whID string
	if err := env.pool.QueryRow(ctx, `
		SELECT webhook_endpoint_id FROM managed_oauth_webhooks WHERE external_connection_id = $1
	`, ghConnID).Scan(&whID); err != nil {
		t.Fatal(err)
	}

	// Seed a routine + running routine_run + undelivered pending wake tied to whID.
	routineID := ids.New("rem")
	runID := ids.New("rrun")
	wakeID := ids.New("wake")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_reminders (
			id, tenant_id, room_id, name, instruction, cadence_kind, timezone,
			hour, minute, enabled, next_run_at, created_by_actor_id
		) VALUES ($1, $2, $3, 'P17 Routine', 'Check PR', 'daily', 'UTC', 9, 0, true, now() + interval '1 hour', 'actor_acme_alice')
	`, routineID, acmeTenant, roomID); err != nil {
		t.Fatalf("seed p17 routine: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status)
		VALUES ($1, $2, $3, $4, 'event_listener', 'running')
	`, runID, acmeTenant, roomID, routineID); err != nil {
		t.Fatalf("seed p17 run: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO proactive_pending_wakes (
			id, tenant_id, room_id, agent_actor_id, author_actor_id, source,
			connection_grant, webhook_endpoint_id, body, fired_routine_id, fired_routine_instruction, routine_run_id
		) VALUES (
			$1, $2, $3, 'actor_acme_official', 'actor_acme_alice', 'event',
			'null'::jsonb, $4, 'PR event', $5, 'Check PR', $6
		)
	`, wakeID, acmeTenant, roomID, whID, routineID, runID); err != nil {
		t.Fatalf("seed pending wake: %v", err)
	}

	if _, err := extSvc.Disconnect(ctx, aliceAccountID, ghConnID, 1); err != nil {
		t.Fatalf("externalsource.Disconnect: %v", err)
	}
	// Verify pending wake settled, running routine_run canceled, and durable cleanup queued.
	var runStatus string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id = $1`, runID).Scan(&runStatus); err != nil {
		t.Fatal(err)
	}
	if runStatus != "canceled" {
		t.Fatalf("P1-7 VIOLATION: linked running routine_run status = %q after Disconnect, want canceled", runStatus)
	}
	if pendingWakes := countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE id = '`+wakeID+`' AND delivered_at IS NULL`); pendingWakes != 0 {
		t.Fatalf("P1-7 VIOLATION: %d undelivered pending wakes remained after Disconnect", pendingWakes)
	}
	if queuedCleanups := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhook_cleanups WHERE external_connection_id = '`+ghConnID+`' AND status = 'pending'`); queuedCleanups != 1 {
		t.Fatalf("P1-7 VIOLATION: expected 1 durable pending cleanup after Disconnect, got %d", queuedCleanups)
	}

	// Run River external.connection_cleanup worker and verify remote webhook delete executes BEFORE upstream revoke!
	workers := river.NewWorkers()
	externalsource.AddJobWorkers(workers, extSvc, nil)
	riverClient, err := jobs.NewClient(env.pool, jobs.Options{Workers: workers, PollInterval: riverTestPollInterval, TestOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := riverClient.Start(ctx); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if revokeSeq.Load() > 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	_ = riverClient.Stop(context.Background())

	if remoteDeleteSeq.Load() == 0 || revokeSeq.Load() == 0 {
		t.Fatalf("P1-7 cleanup worker did not finish: remoteDeleteSeq=%d revokeSeq=%d", remoteDeleteSeq.Load(), revokeSeq.Load())
	}
	if remoteDeleteSeq.Load() >= revokeSeq.Load() {
		t.Fatalf("P1-7 VIOLATION: remote webhook delete (%d) must happen BEFORE upstream OAuth revoke (%d)", remoteDeleteSeq.Load(), revokeSeq.Load())
	}

	// Part B (P1-8): Provision vs Disconnect race — while EnsureManagedOAuthWebhook
	// is mid-flight creating the remote GitHub hook, Disconnect fires. The activation
	// transaction MUST detect the stale connection revision, leave 0 active endpoints,
	// and delete the newly created remote hook!
	raceConnID := "extconn_p18_race_" + suffix
	raceUpstreamID := "ca_p18_race_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_upstreams (upstream_id, account_id, user_id, toolkit_slug, auth_config_id)
		VALUES ($1, $2, $3, 'github', 'ac_gh')
	`, raceUpstreamID, aliceAccountID, "test:"+aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status, revision)
		VALUES ($1, $2, 'github', $3, 'gh_alice', 'alice-gh-race', 'active', 1)
	`, raceConnID, aliceAccountID, raceUpstreamID); err != nil {
		t.Fatal(err)
	}

	entered := make(chan struct{})
	release := make(chan struct{})
	raceGateMu.Lock()
	raceHookCreateEntered = entered
	raceHookCreateRelease = release
	raceGateMu.Unlock()
	remoteDeleteSeq.Store(0)

	var wg sync.WaitGroup
	var raceRes webhook.ProvisioningSummary
	wg.Add(1)
	go func() {
		defer wg.Done()
		raceRes = whSvc.EnsureManagedOAuthWebhook(ctx, webhook.ProvisionRequest{
			TenantID:       acmeTenant,
			OwnerActorID:   "actor_acme_alice",
			OwnerAccountID: aliceAccountID,
			Provider:       "github",
			TargetScope:    "acme/p18-race-repo",
		})
	}()

	// Wait until remote GitHub webhook POST is in flight, then disconnect the connection.
	<-entered
	if _, err := extSvc.Disconnect(ctx, aliceAccountID, raceConnID, 1); err != nil {
		close(release)
		t.Fatalf("concurrent Disconnect during provision failed: %v", err)
	}
	close(release)
	wg.Wait()

	raceGateMu.Lock()
	raceHookCreateEntered = nil
	raceHookCreateRelease = nil
	raceGateMu.Unlock()

	if raceRes.Status == webhook.ProvisionStatusActive {
		t.Fatalf("P1-8 VIOLATION: provision racing with Disconnect returned active: %+v", raceRes)
	}
	if remaining := countRows(t, env, `SELECT count(*) FROM managed_oauth_webhooks WHERE external_connection_id = '`+raceConnID+`'`); remaining != 0 {
		t.Fatalf("P1-8 VIOLATION: %d managed_oauth_webhooks remained on disconnected connection", remaining)
	}
	if enabledLocal := countRows(t, env, `SELECT count(*) FROM webhook_endpoints WHERE tenant_id = '`+acmeTenant+`' AND managed = true AND enabled = true AND name LIKE '%acme/p18-race-repo%'`); enabledLocal != 0 {
		t.Fatalf("P1-8 VIOLATION: %d enabled managed webhook_endpoints remained after race", enabledLocal)
	}
	if remoteDeleteSeq.Load() == 0 {
		t.Fatalf("P1-8 VIOLATION: remote GitHub hook created during disconnect race was not cleaned up")
	}
}

// TestAutomationP2RRuleSkippedMultiWindowCountConvergence verifies P1-12:
// skipping multiple missed RRULE windows (both in scheduler overdue recovery and
// in Room restore AdvancePastDueForRestoredRoomTx) counts every elapsed window
// against COUNT and disables cleanly with rrule_completed instead of firing extra runs.
func TestAutomationP2RRuleSkippedMultiWindowCountConvergence(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := env.createRoom(alice, acmeTenant, "P1-12 Count Skip "+suffix, "p112-"+suffix)

	createCount2 := func(name string) string {
		st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
			"name":        name,
			"instruction": "Run at most twice.",
			"cadence": map[string]any{
				"kind":     "rrule",
				"timezone": "UTC",
				"rrule":    "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=2",
			},
		}, "")
		if st != http.StatusCreated {
			t.Fatalf("create count=2 routine %s: %d %s", name, st, string(body))
		}
		var out struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal(body, &out)
		return out.ID
	}

	// Sub-test 1: Room restore across 5 elapsed days skips BOTH COUNT=2 windows and disables cleanly.
	restoreRoutineID := createCount2("Restore Skip Count2 " + suffix)
	dtstart := time.Date(2026, time.June, 1, 8, 0, 0, 0, time.UTC)
	firstDue := time.Date(2026, time.June, 1, 9, 0, 0, 0, time.UTC)
	if _, err := env.pool.Exec(ctx, `
		UPDATE room_reminders
		SET rrule_dtstart = $2, next_run_at = $3, rrule_fire_count = 0, enabled = true
		WHERE id = $1
	`, restoreRoutineID, dtstart, firstDue); err != nil {
		t.Fatal(err)
	}
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := reminder.AdvancePastDueForRestoredRoomTx(ctx, tx, acmeTenant, roomID, time.Date(2026, time.June, 5, 12, 0, 0, 0, time.UTC)); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("AdvancePastDueForRestoredRoomTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var enabled bool
	var fireCount int32
	var nextAt *time.Time
	var lastStatus *string
	if err := env.pool.QueryRow(ctx, `
		SELECT enabled, rrule_fire_count, next_run_at, last_fire_status
		FROM room_reminders WHERE id = $1
	`, restoreRoutineID).Scan(&enabled, &fireCount, &nextAt, &lastStatus); err != nil {
		t.Fatal(err)
	}
	if enabled || fireCount != 2 || nextAt != nil || lastStatus == nil || *lastStatus != "rrule_completed" {
		t.Fatalf("P1-12 VIOLATION (restore): enabled=%v count=%d next=%v status=%v, want false/2/nil/rrule_completed", enabled, fireCount, nextAt, lastStatus)
	}

	// Sub-test 2: Scheduler firing when 2 windows already elapsed (beyond grace) converges count=2 & disables cleanly.
	schedRoutineID := createCount2("Sched Skip Count2 " + suffix)
	// Anchor both windows in the past relative to real wall clock (5 days ago & 4 days ago).
	pastDue := time.Now().UTC().Add(-5 * 24 * time.Hour).Truncate(time.Minute)
	pastRule := "FREQ=DAILY;BYHOUR=" + strconv.Itoa(pastDue.Hour()) + ";BYMINUTE=" + strconv.Itoa(pastDue.Minute()) + ";COUNT=2"
	if _, err := env.pool.Exec(ctx, `
		UPDATE room_reminders
		SET rrule = $2, rrule_dtstart = $3, next_run_at = $3, rrule_fire_count = 0, missed_run_grace_minutes = 30, enabled = true
		WHERE id = $1
	`, schedRoutineID, pastRule, pastDue); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		DELETE FROM river_job WHERE kind='reminder.fire' AND args->>'reminder_id' = $1
	`, schedRoutineID); err != nil {
		t.Fatal(err)
	}
	svc := reminder.New(env.pool)
	if err := svc.EnqueueOverdueOccurrences(ctx); err != nil {
		t.Fatalf("EnqueueOverdueOccurrences: %v", err)
	}
	workers := river.NewWorkers()
	reminder.AddJobWorkers(workers, svc, func(reminder.ScheduleResult) {}, slog.Default())
	rc, err := jobs.NewClient(env.pool, jobs.Options{Workers: workers, PollInterval: riverTestPollInterval, TestOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := rc.Start(ctx); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if countRows(t, env, `SELECT count(*) FROM river_job WHERE kind='reminder.fire' AND state IN ('available','running','retryable')`) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	_ = rc.Stop(context.Background())

	if err := env.pool.QueryRow(ctx, `
		SELECT enabled, rrule_fire_count, next_run_at, last_fire_status
		FROM room_reminders WHERE id = $1
	`, schedRoutineID).Scan(&enabled, &fireCount, &nextAt, &lastStatus); err != nil {
		t.Fatal(err)
	}
	if enabled || fireCount != 2 || nextAt != nil || lastStatus == nil || *lastStatus != "rrule_completed" {
		t.Fatalf("P1-12 VIOLATION (scheduler): enabled=%v count=%d next=%v status=%v, want false/2/nil/rrule_completed", enabled, fireCount, nextAt, lastStatus)
	}
}

package integration_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
)

func TestRoutineOversizedRRuleHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, room := newAgentCLIIdentity(t)
	client := *alice
	client.Timeout = 100 * time.Millisecond
	for _, zone := range []string{"UTC", "America/New_York", "Australia/Lord_Howe"} {
		for _, expr := range []string{"FREQ=HOURLY;INTERVAL=1000;COUNT=100000", "FREQ=HOURLY;INTERVAL=100;COUNT=30000",
			"FREQ=DAILY;INTERVAL=1000;COUNT=100000", "FREQ=WEEKLY;INTERVAL=1000;COUNT=100000",
			"FREQ=MONTHLY;INTERVAL=1000;COUNT=100000", "FREQ=YEARLY;INTERVAL=1000;COUNT=100000"} {
			code, _, body := env.request(&client, http.MethodPost, "/v0/rooms/"+room+"/routines", map[string]any{
				"name": "Monitor", "instruction": "Check status", "cadence": map[string]any{"kind": "rrule", "timezone": zone, "rrule": expr},
			}, "")
			if code != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_REQUEST") {
				t.Fatalf("%s %s: %d %s", zone, expr, code, body)
			}
		}
	}
}

func TestRoutineAmbiguousOAuthAccounts(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _ := newWorkItemAgentEnv(t)
	acct := lookupActorAccountID(t, env, "actor_acme_alice")
	var calls atomic.Int32
	_, svc, _ := r4NewComposioWebhookHarness(t, env, acct, func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	})
	for provider, target := range map[string]string{"github": "acme/linger", "linear": "ENG"} {
		for _, account := range []string{"personal", "work"} {
			id := provider + "_" + account
			r4SeedActiveConnection(t, env, acct, "extconn_"+id, "ca_"+id, provider, id, account)
		}
		req := webhook.ProvisionRequest{TenantID: acmeTenant, OwnerAccountID: acct, OwnerActorID: "actor_acme_alice", Provider: provider, TargetScope: target}
		got := svc.EnsureManagedOAuthWebhook(t.Context(), req)
		status, hint := svc.DescribeOwnerWebhookProvisioningCapability(t.Context(), acmeTenant, req.OwnerActorID, provider)
		if got.Status != webhook.ProvisionStatusManualRequired || status != got.Status || hint != got.Hint || !strings.Contains(hint, "Multiple active") {
			t.Fatalf("%s ambiguous accounts: %+v, capability %s %s", provider, got, status, hint)
		}
	}
	if calls.Load() != 0 {
		t.Fatalf("unexpected OAuth requests: %d", calls.Load())
	}
	if n := countRows(t, env, "SELECT count(*) FROM webhook_endpoints WHERE managed"); n != 0 {
		t.Fatalf("staged %d managed endpoints", n)
	}
}

func seedRoutineSlackGrant(t *testing.T, env *testEnv) *reminder.GrantReference {
	t.Helper()
	acct := lookupActorAccountID(t, env, "actor_acme_alice")
	grant := &reminder.GrantReference{ID: ids.New("grant"), Revision: 1, ConnectionID: ids.New("extconn"), AgentActorID: "actor_acme_official", TenantID: acmeTenant}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO external_connections
 (id,account_id,provider,upstream_connection_id,remote_team_id,remote_user_id,identity_label,status)
 VALUES($1,$2,'slack','ca_routines','T_ACME','U_ALICE','Alice','active')`, grant.ConnectionID, acct); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO external_connection_agent_grants
 (id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status)
 VALUES($1,$2,$3,$4,'actor_acme_alice','active')`, grant.ID, grant.ConnectionID, grant.TenantID, grant.AgentActorID); err != nil {
		t.Fatal(err)
	}
	return grant
}

func TestRoutineRunTokenBoundaries(t *testing.T) {
	allowParallelIntegrationTest(t)
	const signingKey = "0123456789abcdef0123456789abcdef"
	env, alice, _, room := newAgentCLIIdentity(t, withConfig(func(c *config.Config) { c.SigningKey = signingKey }))
	ctx := t.Context()
	const bot = "actor_bob_helper"
	const bobMgmt = "agent_mgmt_bob_helper"
	seedPeerHumanActor(t, env.pool)
	seedTestGeneralAgent(t, env.pool, bot, bobMgmt, "BobBot", "bob-helper", "actor_acme_bob")
	for _, actor := range []string{"actor_acme_bob", bot} {
		if code, body := putRoomMember(t, env, alice, room, actor, "member"); code != http.StatusOK {
			t.Fatalf("member %s: %d %s", actor, code, body)
		}
	}
	seedRoutineSlackGrant(t, env)
	create := func(suffix string, payload map[string]any) string {
		t.Helper()
		code, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+room+"/routines"+suffix, payload, "")
		var row struct{ ID string }
		if code != http.StatusCreated || json.Unmarshal(body, &row) != nil || row.ID == "" {
			t.Fatalf("create: %d %s", code, body)
		}
		return row.ID
	}
	const target = "actor_acme_official"
	regular := create("", map[string]any{
		"name": "Monitor", "instruction": "Check status", "mention_actor_id": target, "precheck_command": "git status",
		"fail_loud_on_missing_source": true, "runs_in_mode": "fresh_session", "results_to_mode": "external_channel", "results_to_target": "channel:C01PRIVATE",
		"cadence": map[string]any{"kind": "daily", "hour": 9, "minute": 0, "timezone": "UTC"},
	})
	watch := create("/watch-pr", map[string]any{"pr": "private/merger#999", "mention_actor_id": target, "for_duration": "2h"})
	runToken := func(actor, mgmt, run string, external bool) string {
		t.Helper()
		var placement agentcredential.ExpectedPlacement
		if err := env.pool.QueryRow(ctx, "SELECT computer_id,workspace_grant_id FROM agent_registrations WHERE actor_id=$1", actor).Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
			t.Fatal(err)
		}
		bootstrap, _, err := agentcredential.NewWithSigningKey(env.pool, []byte(signingKey)).EnsureManagedForPlacement(ctx, mgmt, "Routine CLI", placement, nil)
		if err != nil {
			t.Fatal(err)
		}
		insertActiveExecutionContextAndRun(t, env, fmt.Sprintf(`["meta","%s","room","%s"]`, mgmt, room), "meta", actor, mgmt, room, "", run)
		code, token, _ := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{"run_id": run, "context_kind": "room", "context_id": room})
		if code != http.StatusCreated || token.ExternalNonOwner != external {
			t.Fatalf("exchange for %s: status %d, external %v", actor, code, token.ExternalNonOwner)
		}
		return token.AccessToken
	}
	checkRead := func(token string, visible bool) {
		t.Helper()
		for _, tt := range []struct {
			route, id string
			fields    []string
		}{
			{"query", "", []string{"results_to_target", "precheck_command", "wait_event_key", "watch_pr"}},
			{"get", regular, []string{"results_to_target", "channel:C01PRIVATE", "precheck_command", "git status"}},
			{"get", watch, []string{"wait_event_key", "watch_pr", "private/merger#999"}},
		} {
			payload := map[string]any{}
			if tt.id != "" {
				payload["routine_id"] = tt.id
			}
			code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/"+tt.route, token, nil, payload)
			raw := string(body)
			if code != http.StatusOK || !strings.Contains(raw, tt.id) || (tt.id == "" && (!strings.Contains(raw, regular) || !strings.Contains(raw, watch))) {
				t.Fatalf("%s: %d %s", tt.route, code, body)
			}
			for _, field := range tt.fields {
				if strings.Contains(raw, field) != visible {
					t.Fatalf("%s visibility of %q want %v: %s", tt.route, field, visible, raw)
				}
			}
		}
	}
	ownerToken := runToken(target, acmeOfficialAgentManagementID, "run_routine_owner", false)
	bobToken := runToken(bot, bobMgmt, "run_routine_bob", false)
	checkRead(ownerToken, true)
	checkRead(bobToken, false)
	runID := ids.New("rrun")
	if _, err := env.pool.Exec(ctx, `INSERT INTO routine_runs (id,tenant_id,room_id,routine_id,trigger_kind,status)
 VALUES ($1,$2,$3,$4,'scheduled','running')`, runID, acmeTenant, room, regular); err != nil {
		t.Fatal(err)
	}
	report := func(token string, want int) {
		t.Helper()
		code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/routines/runs/source-failure", token, nil, map[string]any{
			"routine_id": regular, "source": "github", "reason": "missing", "invocation_id": testInvocationID("report-source"),
		})
		if code != want || (want == 403 && !strings.Contains(string(body), "operation_forbidden")) || (want == 200 && !strings.Contains(string(body), runID)) {
			t.Fatalf("report: %d %s", code, body)
		}
	}
	report(bobToken, http.StatusForbidden)
	if n := countRows(t, env, `SELECT count(*) FROM room_reminders r JOIN routine_runs rr ON rr.routine_id=r.id
 WHERE r.id=$1 AND rr.id=$2 AND rr.status='running' AND r.last_fire_status IS NULL AND coalesce(r.last_fire_detail,'')=''`, regular, runID); n != 1 {
		t.Fatal("foreign report mutated routine or active run")
	}
	report(ownerToken, http.StatusOK)
	if n := countRows(t, env, `SELECT count(*) FROM room_reminders r JOIN routine_runs rr ON rr.routine_id=r.id
 WHERE r.id=$1 AND rr.id=$2 AND rr.status='failed_missing_source' AND r.last_fire_status=rr.status`, regular, runID); n != 1 {
		t.Fatal("executor report did not settle the active run")
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded',terminal='{}',finished_at=now() WHERE run_id='run_routine_owner'`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.New(env.pool).UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID: ids.New("ecl"), TenantID: acmeTenant, AgentActorID: target, Provider: "slack", WorkspaceID: "workspace", ChannelID: "channel", ThreadID: "thread",
		RoomID: room, TriggerExternalUserID: "guest", TriggerDisplayName: "Guest", TriggeredByOwner: false,
	}); err != nil {
		t.Fatal(err)
	}
	checkRead(runToken(target, acmeOfficialAgentManagementID, "run_routine_guest", true), false)
}

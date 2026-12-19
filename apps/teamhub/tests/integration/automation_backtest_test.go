package integration_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestAutomationBacktestReadOnly(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	bob := seedPeerHuman(t, env)
	room := env.createRoom(alice, acmeTenant, "Historical replay", "backtest-room")
	ctx := t.Context()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	for _, member := range []string{"actor_acme_bob", "actor_acme_official"} {
		if status, body := putRoomMember(t, env, alice, room, member, "member"); status != http.StatusOK {
			t.Fatalf("member %d %s", status, body)
		}
	}
	account := lookupActorAccountID(t, env, "actor_acme_alice")
	svc := reminder.New(env.pool)
	listener := func(text string) reminder.Cadence {
		return reminder.Cadence{Kind: "event_listener", Timezone: "UTC", EventRules: []reminder.EventRule{{Source: "webhook", Event: "call", Contains: text}, {Source: "github", Event: "pr_closed"}}}
	}
	created, err := svc.Create(ctx, reminder.HumanCaller(account), room, "", nil, reminder.CreateInput{Name: "Compare alerts", Instruction: "Never execute", Cadence: listener("old")})
	if err != nil {
		t.Fatal(err)
	}
	id := created.Value.ID
	start := time.Now().UTC().Truncate(time.Second).Add(-2 * time.Hour)
	end := start.Add(time.Hour)
	body := map[string]any{"expected_revision": created.Value.Revision, "start": start, "end": end, "draft": listener("new")}
	compare := func(client *http.Client, status int) httpapi.RoutineBacktest {
		t.Helper()
		code, headers, raw := env.request(client, http.MethodPost, "/v0/routines/"+id+"/backtest", body, "")
		if code != status {
			t.Fatalf("backtest HTTP %d, want %d: %s", code, status, raw)
		}
		if strings.Contains(string(raw), "private-body") || strings.Contains(string(raw), "wh_0123") || strings.Contains(string(raw), "Never execute") {
			t.Fatal("response contained private event or rule data")
		}
		var result httpapi.RoutineBacktest
		if status == http.StatusOK {
			if headers.Get("Cache-Control") != "no-store" {
				t.Fatalf("cache=%q", headers.Get("Cache-Control"))
			}
			if err := json.Unmarshal(raw, &result); err != nil {
				t.Fatal(err)
			}
		}
		return result
	}
	if empty := compare(alice, 200); empty.Items == nil || len(empty.Items) != 0 || len(empty.MissingSources) != 2 {
		t.Fatalf("empty: %+v", empty)
	}
	compare(bob, 403)
	body["expected_revision"] = created.Value.Revision + 1
	compare(alice, 409)
	body["expected_revision"] = created.Value.Revision
	body["end"] = start
	compare(alice, 400)
	body["end"] = end
	body["precheck_command"] = "should never execute"
	compare(alice, 400)
	delete(body, "precheck_command")
	const hook = "wh_0123456789abcdef"
	exec(`INSERT INTO webhook_endpoints(id,tenant_id,owner_actor_id,name,adapter,secret_ciphertext,created_by_actor_id)
 VALUES($1,$2,'actor_acme_alice','Alert','standard','fixture','actor_acme_alice')`, hook, acmeTenant)
	add := func(event proactive.Event, at time.Time) {
		t.Helper()
		args, err := json.Marshal(proactive.EventArgs{Event: event})
		if err != nil {
			t.Fatal(err)
		}
		exec(`INSERT INTO river_job(kind,state,max_attempts,args,created_at,finalized_at) VALUES('proactive.event','completed',1,$1,$2,$2)`, args, at)
	}
	for i, value := range []string{"old", "new", "new", "unmatched", "end"} {
		event, err := proactive.WebhookEvent(proactive.WebhookEventInput{TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", WebhookEndpointID: hook, DeliveryID: value, EventType: "call", Summary: "private-body " + value})
		if err != nil {
			t.Fatal(err)
		}
		at := start.Add(time.Duration(i) * time.Minute)
		if value == "end" {
			at = end
		}
		add(event, at)
		event.OwnerActorID = "actor_acme_bob"
		add(event, at)
	}
	exec(`INSERT INTO webhook_deliveries(id,webhook_id,tenant_id,owner_actor_id,adapter,status,http_status,received_at)
 VALUES('whd_00000000000000000000000000000001',$1,$2,'actor_acme_alice','standard','routed_event_listener',202,$3)`, hook, acmeTenant, start.Add(5*time.Minute))
	exec(`INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,remote_user_id,identity_label,status)
 VALUES('backtest_conn',$1,'github','fixture','9001','owner','active')`, account)
	exec(`INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status)
 VALUES('backtest_grant','backtest_conn',$1,'actor_acme_official','actor_acme_alice','active')`, acmeTenant)
	grant := &reminder.GrantReference{ID: "backtest_grant", Revision: 1, TenantID: acmeTenant, ConnectionID: "backtest_conn", AgentActorID: "actor_acme_official"}
	add(proactive.Event{Grant: grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", Source: "github", Kind: "pr_closed", ExternalID: "org/repo#1", State: "closed", Summary: "private-body"}, start.Add(6*time.Minute))
	snapshot := func() string {
		t.Helper()
		var state string
		if err := env.pool.QueryRow(ctx, `SELECT jsonb_build_array(to_jsonb(r),
   (SELECT count(*) FROM routine_runs WHERE routine_id=r.id),
   (SELECT count(*) FROM routine_event_listener_receipts WHERE routine_id=r.id),
   (SELECT count(*) FROM messages WHERE room_id=r.room_id),
   (SELECT count(*) FROM proactive_pending_wakes WHERE room_id=r.room_id),
   (SELECT count(*) FROM routine_external_deliveries WHERE routine_id=r.id),
   (SELECT count(*) FROM room_events WHERE room_id=r.room_id),
   (SELECT count(*) FROM river_job WHERE args->>'reminder_id'=r.id OR kind='proactive.event')
  )::text FROM room_reminders r WHERE id=$1`, id).Scan(&state); err != nil {
			t.Fatal(err)
		}
		return state
	}
	before := snapshot()
	r := compare(alice, 200)
	if len(r.Items) != 6 || r.Items[0].Saved.Reason != "match" || r.Items[0].Draft.Reason != "contains" || r.Items[1].Draft.Reason != "match" || r.Items[1].Saved.Reason != "contains" || r.Items[2].DuplicateOf != 2 || r.Items[3].Draft.Reason != "contains" || r.Items[4].Saved.Reason != "incomplete" || r.Items[5].Draft.Reason != "match" {
		t.Fatalf("unexpected sample: %+v", r)
	}
	exec("UPDATE external_connection_agent_grants SET revision=revision+1 WHERE id='backtest_grant'")
	if r := compare(alice, 200); len(r.Items) != 5 || len(r.MissingSources) != 1 || r.MissingSources[0] != "github" {
		t.Fatalf("old grant visible: %+v", r)
	}
	exec("UPDATE webhook_endpoints SET enabled=false WHERE id=$1", hook)
	if r := compare(alice, 200); len(r.Items) != 0 {
		t.Fatalf("disabled hook visible: %+v", r)
	}
	if snapshot() != before {
		t.Fatal("backtest changed automation, execution history, messages, jobs or deliveries")
	}
}

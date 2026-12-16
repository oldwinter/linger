package integration_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

func TestRoutineUpgradeDispatch(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, room := newAgentCLIIdentity(t)
	ctx := t.Context()
	const owner = "actor_acme_alice"
	account := lookupActorAccountID(t, env, owner)
	if _, err := env.pool.Exec(ctx, `INSERT INTO im_channel_bindings
 (id, tenant_id, account_id, human_actor_id, provider, sealed_credentials, runtime_status)
 VALUES($1,$2,$3,$4,'wechat','fixture','connected')`, ids.New("im"), acmeTenant, account, owner); err != nil {
		t.Fatal(err)
	}
	create := func(instruction string, expectSuggestion bool) (string, int64) {
		t.Helper()
		code, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+room+"/routines", map[string]any{
			"name": instruction, "instruction": instruction,
			"cadence": map[string]any{"kind": "every_n_minutes", "interval_minutes": 10, "timezone": "UTC"},
		}, "")
		var row struct {
			ID         string
			Revision   int64
			Suggestion *struct{} `json:"event_upgrade_suggestion"`
		}
		if code != http.StatusCreated || json.Unmarshal(body, &row) != nil || row.ID == "" || (row.Suggestion != nil) != expectSuggestion {
			t.Fatalf("create %s: %d %s", instruction, code, body)
		}
		return row.ID, row.Revision
	}
	create("Poll new WeChat messages", false)
	slack, ok := proactive.EventFromListener(reminder.ListenerEvent{
		Grant: seedRoutineSlackGrant(t, env), Source: reminder.ListenerSlack, EventID: "slack-mention",
		ChannelID: "C123", MessageID: "1700000003.000100", Sender: "U_TEAMMATE", Text: "Status?", EventKind: "mention", IsMention: true,
	})
	if !ok {
		t.Fatal("Slack mention was not routed")
	}
	router := proactive.New(env.pool, nil, nil)
	router.SetReminderService(reminder.New(env.pool))
	for _, tc := range []struct {
		instruction, adapter string
		event                proactive.Event
	}{
		{"Poll Slack mentions", "", slack},
		{"Check Deploy Inbox", "standard", proactive.Event{Source: "webhook", Kind: "call"}},
		{"gh pr list --repo acme/linger", "github", proactive.Event{Source: "github", Kind: "pull_request", GitHub: &proactive.GitHubRef{Owner: "acme", Repo: "linger", Number: 42, EventType: "pull_request", Action: "opened"}}},
		{"Check Linear ENG-42", "linear", proactive.Event{Source: "linear", Kind: "issue.update", Linear: &proactive.LinearRef{TeamKey: "ENG", Number: 42, EventType: "issue.update"}}},
	} {
		event := tc.event
		event.TenantID, event.OwnerActorID = acmeTenant, owner
		if tc.adapter != "" {
			event.ExternalID, event.Summary = ids.New("ev"), "New activity"
			event.Actor = &proactive.EventActor{Kind: proactive.EventActorHuman, ID: "teammate", Handle: "teammate"}
			name := "Deploy Inbox"
			if tc.adapter != "standard" {
				name = tc.adapter + " hook"
			}
			event.WebhookEndpointID = ids.New("wh")
			if _, err := env.pool.Exec(ctx, `INSERT INTO webhook_endpoints
   (id,tenant_id,owner_actor_id,name,adapter,secret_ciphertext,created_by_actor_id)
   VALUES ($1,$2,$3,$4,$5,'fixture',$3)`, event.WebhookEndpointID, acmeTenant, owner, name, tc.adapter); err != nil {
				t.Fatal(err)
			}
		}
		id, revision := create(tc.instruction, true)
		code, _, body := env.request(alice, http.MethodPost, "/v0/routines/"+id+"/event-upgrade/apply", map[string]any{"expected_revision": revision}, "")
		if code != http.StatusOK {
			t.Fatalf("apply %s: %d %s", event.Source, code, body)
		}
		result, err := router.RouteEventFast(ctx, event)
		fired := result.TriggeredEventListeners
		if err != nil || len(fired) != 1 || fired[0].RoutineID != id || fired[0].MessageID == "" {
			t.Fatalf("route %s: %+v, %v after %s", event.Source, result, err, body)
		}
		if n := countRows(t, env, `SELECT count(*) FROM room_reminders WHERE id=$1 AND enabled AND cadence_kind='event_listener'`, id); n != 1 {
			t.Fatalf("%s listener not persistent", event.Source)
		}
	}
}

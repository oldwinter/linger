package integration_test

import (
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestExplicitRoomComputerSurvivesInboxAndRejectsSubstitution(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	ctx := t.Context()
	exec := func(statement string) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	runtime := agentruntimestate.New(env.pool)
	const epoch = "message-computer-epoch"
	startRuntimeEpoch(t, runtime, epoch)
	seedPeerHumanActor(t, env.pool)
	exec("INSERT INTO accounts(id,email,password_hash) VALUES ('account_foreign','foreign@example.test','x')")
	exec("INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES ('actor_foreign','tenant_beta','human','Foreign','account_foreign')")
	for _, id := range []string{"comp_a", "comp_b"} {
		seedOwnedFixtureComputer(t, env.pool, id, acmeTenant, "actor_acme_alice")
	}
	seedOwnedFixtureComputer(t, env.pool, "comp_peer", acmeTenant, "actor_acme_bob")
	seedOwnedFixtureComputer(t, env.pool, "comp_foreign", "tenant_beta", "actor_foreign")
	exec("UPDATE local_computers SET display_name='MacBook Pro' WHERE computer_id IN ('comp_a','comp_b')")
	exec("UPDATE agent_registrations SET computer_id='comp_b',local_runtime_type='codex',workspace_grant_id='grant_files' WHERE actor_id='actor_acme_official'")
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{"peer_actor_id": "actor_acme_official"}, "target-open")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("open %d %s", status, body)
	}
	var room struct{ ID string }
	decode(t, body, &room)
	context, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: room.ID}, TargetResidency: "active"})
	if err != nil {
		t.Fatal(err)
	}
	path := "/v0/rooms/" + room.ID
	type message struct {
		ID       string `json:"id"`
		Computer string `json:"target_computer_id"`
	}
	post := func(id, key string, want int) message {
		t.Helper()
		payload := map[string]any{"raw_message": "Review the draft", "segments": []map[string]any{{"type": "text", "content": "Review the draft"}}}
		if id == "null" {
			payload["target_computer_id"] = nil
		} else if id != "default" {
			payload["target_computer_id"] = id
		}
		code, _, response := env.request(alice, http.MethodPost, path+"/messages", payload, key)
		if code != want {
			t.Fatalf("post %s = %d want %d: %s", id, code, want, response)
		}
		var m message
		if code == http.StatusCreated {
			decode(t, response, &m)
		}
		return m
	}
	sent := post("comp_b", "target-ok", 201)
	if sent.ID == "" || sent.Computer != "comp_b" {
		t.Fatalf("receipt %+v", sent)
	}
	if post("comp_b", "target-ok", 201) != sent {
		t.Fatal("replay changed the target")
	}
	post("comp_a", "target-ok", 409)
	for _, suffix := range []string{"/messages", "/queued-messages"} {
		code, _, response := env.request(alice, http.MethodGet, path+suffix, nil, "")
		var page struct{ Items []message }
		decode(t, response, &page)
		if code != 200 || len(page.Items) == 0 || page.Items[len(page.Items)-1].Computer != "comp_b" {
			t.Fatalf("%s: %d %+v", suffix, code, page)
		}
	}
	claim, err := runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{ContextKey: context.Context.ContextKey, Epoch: epoch, ClaimID: "claim-target"})
	if err != nil || claim.Run == nil || len(claim.Run.Inputs) != 1 {
		t.Fatalf("claim %v %v", claim, err)
	}
	var notification struct {
		Accepted struct {
			Messages []struct {
				Directives struct {
					Computer string `json:"target_computer_id"`
				} `json:"runtimeDirectives"`
			} `json:"messages"`
		} `json:"acceptedNotification"`
	}
	decode(t, claim.Run.Inputs[0].Payload, &notification)
	if len(notification.Accepted.Messages) != 1 || notification.Accepted.Messages[0].Directives.Computer != "comp_b" {
		t.Fatal("target missing on durable claim")
	}
	post("comp_peer", "target-peer", 403)
	post("comp_foreign", "target-foreign", 403)
	post("comp_a", "target-mismatch", 409)
	post("", "target-empty", 403)
	post("null", "target-null", 400)
	exec("UPDATE local_computers SET status='offline' WHERE computer_id='comp_b'")
	post("comp_b", "target-offline", 409)
	exec("UPDATE local_computers SET status='online' WHERE computer_id='comp_b'")
	exec("UPDATE agent_registrations SET computer_id='comp_a' WHERE actor_id='actor_acme_official'")
	post("comp_b", "target-moved", 409)
	exec("UPDATE local_computers SET status='removed',removed_at=now() WHERE computer_id='comp_b'")
	post("comp_b", "target-revoked", 403)
	var messages, inputs int
	if err := env.pool.QueryRow(ctx, `SELECT count(DISTINCT m.id),count(i.input_id) FROM messages m LEFT JOIN agent_runtime_inputs i ON i.source_message_id=m.id WHERE m.room_id=$1 AND m.body='Review the draft'`, room.ID).Scan(&messages, &inputs); err != nil || messages != 1 || inputs != 1 {
		t.Fatalf("unexpected writes: messages=%d inputs=%d err=%v", messages, inputs, err)
	}
	if legacy := post("default", "legacy-send", 201); legacy.ID == "" || legacy.Computer != "" {
		t.Fatalf("legacy receipt %+v", legacy)
	}
}

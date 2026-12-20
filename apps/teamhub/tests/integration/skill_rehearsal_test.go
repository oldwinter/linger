package integration_test

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSkillRehearsalSponsorHistoryPublishAndRestore(t *testing.T) {
	allowParallelIntegrationTest(t)
	var trials atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			_, _ = w.Write([]byte(`{"data":[{"id":"resident"}]}`))
			return
		}
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		trials.Add(1)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"output\":\"ready\",\"actions\":[]}"}}]}`))
	}))
	t.Cleanup(model.Close)
	gateway := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(gateway.Close)
	env, alice := newAgentRunEnvWithConfig(t, gateway.URL, func(c *config.Config) { c.LocalInferenceURL = model.URL })
	const agentID = "actor_acme_official"
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET agent_type='anotherme',receives_all_messages=true,represented_human_actor_id=created_by_actor_id WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	prefix := "/v0/tenants/" + acmeTenant + "/agents/" + agentID
	upload := prefix + "/skill-packages"
	md := "---\nname: draft-note\ndescription: Write one note.\n---\nDraft a note."
	status, _, body := env.uploadAgentSkillPackage(alice, upload, []byte(md), "SKILL.md", "original")
	if status != 201 {
		t.Fatalf("initial upload %d %s", status, body)
	}
	var first api.AgentSkillBinding
	decode(t, body, &first)
	binding := prefix + "/skill-bindings/" + first.Skill.SkillId
	path := binding + "/rehearsals"
	room := createPrivateRoom(t, env, alice, "Notes", "note-room")
	if status, body := putRoomMember(t, env, alice, room, agentID, "member"); status != 200 {
		t.Fatalf("member %d %s", status, body)
	}
	runtime := agentruntimestate.New(env.pool)
	ensured, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: room}, TargetResidency: "active"})
	if err != nil {
		t.Fatal(err)
	}
	startRuntimeEpoch(t, runtime, "rehearse")
	message := createHumanMessage(t, env, alice, room, "private input for correction", "test-correction")
	run := acceptPresentationInboxMessage(t, runtimeStateTestEnv{pool: env.pool, service: runtime, contextKey: ensured.Context.ContextKey, epoch: "rehearse"}, room, message)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='canceled',terminal='{"type":"canceled"}',finished_at=clock_timestamp() WHERE run_id=$1`, run.RunID); err != nil {
		t.Fatal(err)
	}
	status, headers, body := env.request(alice, http.MethodGet, path, nil, "")
	if status != 200 || headers.Get("Cache-Control") != "no-store" || bytes.Contains(body, []byte("private input")) {
		t.Fatalf("sources %d %s", status, body)
	}
	var sources api.SkillRehearsalSources
	decode(t, body, &sources)
	if len(sources.Items) != 1 || sources.Items[0].RunId != run.RunID || sources.Items[0].MessageId != message {
		t.Fatalf("wrong provenance %s", body)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET archived_at=clock_timestamp(), archived_by_actor_id='actor_acme_alice' WHERE id=$1`, room); err != nil {
		t.Fatal(err)
	}
	status, _, body = env.request(alice, http.MethodGet, path, nil, "")
	if status != 200 || bytes.Contains(body, []byte(message)) {
		t.Fatalf("archived source %d %s", status, body)
	}
	req := api.SkillRehearsalRequest{ManifestVersion: first.Skill.ManifestVersion, Input: "redacted", Candidate: md + "\nNever send."}
	status, _, body = env.request(alice, http.MethodPost, path, req, "")
	if status != 200 || trials.Load() != 2 || !bytes.Contains(body, []byte(`"output":"ready"`)) {
		t.Fatalf("trials %d %s", status, body)
	}
	if got := readEditorBindings(t, env, alice, agentID); got.BindingVersion != first.BindingVersion {
		t.Fatal("preview changed binding")
	}
	guarded := fmt.Sprintf("%s?expected_binding_version=%d&expected_skill_id=%s", upload, first.BindingVersion, first.Skill.SkillId)
	if status, _, body = env.uploadAgentSkillPackage(alice, guarded+"-another", []byte(req.Candidate), "SKILL.md", "wrong-identity"); status != 409 {
		t.Fatalf("wrong identity %d %s", status, body)
	}
	status, _, body = env.uploadAgentSkillPackage(alice, guarded, []byte(req.Candidate), "SKILL.md", "adopt-candidate")
	if status != 201 {
		t.Fatalf("adopt %d %s", status, body)
	}
	var next api.AgentSkillBinding
	decode(t, body, &next)
	if next.Skill.ManifestVersion == first.Skill.ManifestVersion || next.Skill.SkillId != first.Skill.SkillId {
		t.Fatalf("lost immutable identity %+v", next)
	}
	if status, _, body = env.uploadAgentSkillPackage(alice, guarded, []byte(req.Candidate), "SKILL.md", "stale-revision"); status != 409 {
		t.Fatalf("stale %d %s", status, body)
	}
	if status, _, body = env.request(alice, http.MethodPost, path, req, ""); status != 409 || trials.Load() != 2 {
		t.Fatalf("stale comparison %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPut, binding, api.AgentSkillBindingPutRequest{ExpectedBindingVersion: next.BindingVersion, ManifestVersion: first.Skill.ManifestVersion, Enabled: next.Enabled, Config: next.Config}, "")
	if status != 200 || readEditorBindings(t, env, alice, agentID).Items[0].Skill.ManifestVersion != first.Skill.ManifestVersion {
		t.Fatalf("restore %d %s", status, body)
	}
}

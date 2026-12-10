package integration_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcreationapproval"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentmessages"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// From its direct chat, in a turn its Human's own message started, a Human's
// AnotherMe hands that request to its Context in another Room where both are
// members: TeamHub posts one hidden handoff that wakes it there. Any other
// caller, turn or Room is refused and posts nothing.
func TestAgentRoomHandoffWakesAnotherMeInItsHumansRoom(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{"peer_actor_id": "actor_acme_official"}, "")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("create direct chat=%d %s", status, body)
	}
	var direct struct {
		ID string `json:"id"`
	}
	decode(t, body, &direct)
	withoutAliceID := createPrivateRoom(t, env, alice, "Room without Alice", "handoff-without-alice")
	if code, body := putRoomMember(t, env, alice, withoutAliceID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent to %s: %d %s", withoutAliceID, code, body)
	}
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice'`, withoutAliceID); err != nil {
		t.Fatal(err)
	}
	otherRoomID := createPrivateRoom(t, env, alice, "Other Room with Alice", "handoff-other-room")
	if code, body := putRoomMember(t, env, alice, otherRoomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent to %s: %d %s", otherRoomID, code, body)
	}

	// A Context runs one Run at a time: a quiet wake's, a reminder about a
	// card still pending, the result of a card Alice answered, then her typed
	// request. Everything but the request is hidden and authored by Alice;
	// only the answered card is something she did.
	const requested, woken, reminded, answered = "run_handoff_requested", "run_handoff_woken", "run_handoff_reminded", "run_handoff_answered"
	handOff := func(contextID, runID, targetRoomID, invocation string) (int, map[string]any) {
		t.Helper()
		return postRoomHandoff(t, env, issued.AccessToken, contextID, runID, map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("room-handoff-"+invocation)),
			"room_id":       targetRoomID,
			"instruction":   "Plan the December offsite with the travel Agents and tell Alice the result.",
		})
	}
	// A refusal names its reason in an issue the CLI shows the Agent.
	refused := func(name string, code int, want, reason, contextID, runID, targetRoomID, invocation string) {
		t.Helper()
		got, body := handOff(contextID, runID, targetRoomID, invocation)
		envelope, _ := body["error"].(map[string]any)
		issues, _ := envelope["issues"].([]any)
		issue := map[string]any{}
		if len(issues) == 1 {
			issue, _ = issues[0].(map[string]any)
		}
		if got != code || agentProfileErrorCode(body) != want || issue["code"] != reason {
			t.Fatalf("%s=%d %v, want %d %s %s", name, got, body, code, want, reason)
		}
	}
	endRun := func(runID string) {
		t.Helper()
		for _, statement := range []string{
			`DELETE FROM agent_local_run_inputs WHERE run_id=$1`,
			`DELETE FROM agent_runtime_inputs WHERE local_run_id=$1`,
			`DELETE FROM agent_local_runs WHERE run_id=$1`,
		} {
			if _, err := env.pool.Exec(t.Context(), statement, runID); err != nil {
				t.Fatal(err)
			}
		}
	}
	handoffs := func(roomID string) int {
		return countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND message_kind='agent_runtime'
			AND body LIKE '%"kind":"room_handoff"%'`, roomID)
	}

	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET agent_type='anotherme',represented_human_actor_id='actor_acme_alice' WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	refused("from a collaboration Room", http.StatusForbidden, "operation_forbidden", "not_direct_chat", otherRoomID, requested, roomID, "collaboration")
	refused("without a Run", http.StatusForbidden, "operation_forbidden", "not_requested_by_human", direct.ID, "", roomID, "no-run")
	seedDirectChatRun(t, env, direct.ID, woken, "message_handoff_wake", "agent_runtime", noCard)
	refused("in a wake's Run", http.StatusForbidden, "operation_forbidden", "not_requested_by_human", direct.ID, woken, roomID, "wake")
	endRun(woken)
	seedDirectChatRun(t, env, direct.ID, reminded, "message_handoff_reminder", "agent_runtime", cardPending)
	refused("in a pending card reminder's Run", http.StatusForbidden, "operation_forbidden", "not_requested_by_human", direct.ID, reminded, roomID, "reminder")
	endRun(reminded)
	if n := handoffs(roomID) + handoffs(withoutAliceID) + handoffs(direct.ID); n != 0 {
		t.Fatalf("refused handoffs persisted: %d", n)
	}

	seedDirectChatRun(t, env, direct.ID, answered, "message_handoff_answer", "agent_runtime", cardDecided)
	if code, body := handOff(direct.ID, answered, roomID, "answered"); code != http.StatusOK || body["accepted"] != true {
		t.Fatalf("handoff after Alice answered a card=%d %v", code, body)
	}
	endRun(answered)
	seedDirectChatRun(t, env, direct.ID, requested, "message_handoff_request", "conversation", noCard)
	refused("in a Run of another Room", http.StatusForbidden, "operation_forbidden", "not_direct_chat", otherRoomID, requested, roomID, "other-run")
	refused("to a Room without the Human", http.StatusForbidden, "forbidden", "room_unavailable", direct.ID, requested, withoutAliceID, "without-alice")
	refused("to the direct chat", http.StatusForbidden, "forbidden", "room_unavailable", direct.ID, requested, direct.ID, "direct")
	chStatus, _, chBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/another-me/channels/wechat", nil, "")
	if chStatus != http.StatusOK && chStatus != http.StatusCreated {
		t.Fatalf("open Channel Room=%d %s", chStatus, chBody)
	}
	var channelRoom struct {
		ID string `json:"id"`
	}
	decode(t, chBody, &channelRoom)
	refused("to a Channel Room", http.StatusForbidden, "forbidden", "room_unavailable", direct.ID, requested, channelRoom.ID, "channel")
	if n := handoffs(withoutAliceID) + handoffs(direct.ID) + handoffs(channelRoom.ID); n != 0 {
		t.Fatalf("refused handoffs persisted: %d", n)
	}

	code, first := handOff(direct.ID, requested, roomID, "accepted")
	if code != http.StatusOK || first["accepted"] != true || first["duplicate_request"] != false || first["inbox_id"] != "room:"+roomID {
		t.Fatalf("handoff=%d %v", code, first)
	}
	code, replay := handOff(direct.ID, requested, roomID, "accepted")
	if code != http.StatusOK || replay["duplicate_request"] != true || replay["handoff_id"] != first["handoff_id"] {
		t.Fatalf("handoff replay=%d %v first=%v", code, replay, first)
	}
	var author string
	var mentioned []string
	var text string
	if err := env.pool.QueryRow(t.Context(), `SELECT author_actor_id,mentioned_actor_ids,body FROM messages WHERE id=$1 AND room_id=$2 AND message_kind='agent_runtime' AND human_waiting`,
		first["handoff_id"], roomID).Scan(&author, &mentioned, &text); err != nil {
		t.Fatalf("read handoff: %v", err)
	}
	if author != "actor_acme_alice" || len(mentioned) != 1 || mentioned[0] != "actor_acme_official" ||
		!strings.Contains(text, "Plan the December offsite") || !strings.Contains(text, `"origin_room_id":"`+direct.ID+`"`) {
		t.Fatalf("handoff author=%s mentioned=%v body=%s", author, mentioned, text)
	}
	if n := handoffs(roomID); n != 2 {
		t.Fatalf("handoffs in the Human's Room=%d, want 2", n)
	}
	// The hidden handoff wakes the AnotherMe's Context in that Room.
	disposition := func(agentActorID string) string {
		var value string
		if err := env.pool.QueryRow(t.Context(), `SELECT disposition FROM agent_inbox_message_disposition($1,$2,'',$3,$4)`,
			acmeTenant, agentActorID, "room:"+roomID, first["handoff_id"]).Scan(&value); err != nil {
			t.Fatalf("disposition for %s: %v", agentActorID, err)
		}
		return value
	}
	if got := disposition("actor_acme_official"); got != "notify" {
		t.Fatalf("AnotherMe disposition=%s, want notify", got)
	}
	if n := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND author_actor_id='actor_acme_official'`, roomID); n != 0 {
		t.Fatalf("the direct chat wrote %d messages in the other Room", n)
	}
}

// A General Agent acting as a hub can create collaboration Rooms with its
// Sponsor's Agents, hand off work from its Sponsor's direct chat into shared
// collaboration Rooms, continue the same handoff, and report results back via
// private direct messages. Cross-Tenant, non-Sponsor, Sponsor-absent, and
// Room-to-Room attempts are strictly rejected.
func TestGeneralAgentHubRoomCreationHandoffAndDirectReportLoop(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, existingRoomID := newAgentCLIIdentity(t)

	// Clear user_artifact_owner_actor_id on the General Agent to prove Room
	// handoff resolves SponsorActorID rather than requiring the AnotherMe column.
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET visibility_scope='workspace', user_artifact_owner_actor_id=NULL
		WHERE actor_id='actor_acme_official' AND tenant_id=$1`, acmeTenant); err != nil {
		t.Fatal(err)
	}

	// Open the Sponsor's direct chat with the General Agent.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{"peer_actor_id": "actor_acme_official"}, "")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("open Sponsor direct chat=%d %s", status, body)
	}
	var sponsorDirect struct {
		ID string `json:"id"`
	}
	decode(t, body, &sponsorDirect)

	// Seed a second General Agent sponsored by Alice (specialist teammate) and
	// a workspace-visible General Agent sponsored by Bob (cross-Sponsor).
	bob := seedPeerHuman(t, env)
	specialistID := "actor_acme_hub_specialist"
	bobAgentID := "actor_acme_bob_specialist"
	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO accounts(id,email,password_hash) VALUES ('account_carol','carol@beta.test','x')`, nil},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES ('actor_beta_carol','tenant_beta','human','Carol','account_carol')`, nil},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES
			($1,$3,'agent','Research Specialist','@hub-specialist'),
			($2,$3,'agent','Bob Specialist','@bob-specialist')`,
			[]any{specialistID, bobAgentID, acmeTenant}},
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,description,instructions,runtime_model,
			created_by_actor_id,visibility_scope,agent_type,computer_id,local_runtime_type,workspace_grant_id
		) VALUES
			($1,$3,'agent_hub_specialist','active','Researches topics.','Research deeply.','gpt-5','actor_acme_alice','sponsor','general','computer_fixture','codex','grant_files'),
			($2,$3,'agent_bob_specialist','active','Bob agent.','Work for Bob.','gpt-5','actor_acme_bob','workspace','general','computer_fixture','codex','grant_files')`,
			[]any{specialistID, bobAgentID, acmeTenant}},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES ('actor_beta_agent','tenant_beta','agent','Beta Agent','@beta-agent')`, nil},
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,description,instructions,runtime_model,
			created_by_actor_id,visibility_scope,agent_type,computer_id,local_runtime_type,workspace_grant_id
		) VALUES ('actor_beta_agent','tenant_beta','agent_beta_ext','active','Other tenant.','Work.','gpt-5','actor_beta_carol','workspace','general','computer_fixture','codex','grant_files')`, nil},
	} {
		if _, err := env.pool.Exec(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatalf("seed hub fixture: %v", err)
		}
	}

	// Open Bob's direct chat with Alice's workspace-visible General Agent.
	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{"peer_actor_id": "actor_acme_official"}, "")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("open Bob direct chat=%d %s", status, body)
	}
	var bobDirect struct {
		ID string `json:"id"`
	}
	decode(t, body, &bobDirect)

	contexts := agentauth.New(env.pool)
	creationService := agentcreationapproval.New(env.pool, contexts, typedcard.New(env.pool))
	submitRoom := func(originID, label, name string, memberIDs []string) (agentcreationapproval.Result, error) {
		sortedMembers := slices.Clone(memberIDs)
		slices.Sort(sortedMembers)
		segments := []messagecreation.Segment{{Type: "text", Content: "Kick off " + name}}
		return creationService.Submit(agentauth.WithTarget(t.Context(), "room", originID), issued.AccessToken, agentcreationapproval.Input{
			RequestKind:  "room_creation",
			InvocationID: "agent-invocation-sha256:" + semanticDigest([]byte("general-hub-room-"+label)),
			RoomCaller: &agentcreationapproval.RoomCallerInput{
				Name: name, MemberIDs: memberIDs, InitialMessageSegments: segments,
			},
			RoomEffective: &agentcreationapproval.RoomEffectivePayload{
				Name: name, MemberIDs: sortedMembers, InitialMessageSegments: segments,
			},
			SourceInboxIDs: []string{"room:" + originID},
		})
	}

	// 1. General Agent creates a collaboration Room from its Sponsor's direct chat.
	createdResult, err := submitRoom(sponsorDirect.ID, "valid", "Hub Research Room", []string{"actor_acme_official", specialistID})
	if err != nil {
		t.Fatalf("General Agent room create failed: %v", err)
	}
	created := decodeRoomCreated(t, createdResult)
	createdRoomID := created.RoomID
	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND (
		(actor_id='actor_acme_alice' AND role='owner') OR
		(actor_id='actor_acme_official' AND role='member') OR
		(actor_id=$2 AND role='member')
	)`, createdRoomID, specialistID); got != 3 {
		t.Fatalf("created Room expected 3 members (owner + hub + specialist), got %d", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM decisions WHERE room_id=$1`, sponsorDirect.ID); got != 0 {
		t.Fatalf("immediate Room creation posted %d approval cards", got)
	}
	// The newly created Room appears in --list-inboxes with its display name.
	inboxes, err := agentmessages.New(env.pool).Read(t.Context(), agentmessages.Reader{TenantID: acmeTenant, ActorID: "actor_acme_official"}, agentmessages.ReadInput{ListInboxes: true})
	if err != nil || inboxes.Inboxes == nil {
		t.Fatalf("list inboxes=%+v err=%v", inboxes, err)
	}
	foundCreatedInbox := false
	for _, inbox := range *inboxes.Inboxes {
		if inbox.InboxID == "room:"+createdRoomID && inbox.Kind == "room" && inbox.Name == "Hub Research Room" {
			foundCreatedInbox = true
		}
	}
	if !foundCreatedInbox {
		t.Fatalf("created Room missing from --list-inboxes: %+v", *inboxes.Inboxes)
	}

	// 2. Room creation boundary violations are strictly rejected.
	roomsBeforeInvalid := countRows(t, env, `SELECT count(*) FROM rooms WHERE tenant_id=$1`, acmeTenant)
	if _, err := submitRoom(sponsorDirect.ID, "cross-sponsor", "Bob Agent Room", []string{bobAgentID}); !errors.Is(err, agentcreationapproval.ErrForbidden) {
		t.Fatalf("cross-Sponsor Agent room create err=%v, want ErrForbidden", err)
	}
	if _, err := submitRoom(sponsorDirect.ID, "cross-tenant", "Beta Agent Room", []string{"actor_beta_agent"}); !errors.Is(err, agentcreationapproval.ErrConflict) {
		t.Fatalf("cross-Tenant actor room create err=%v, want ErrConflict", err)
	}
	if _, err := submitRoom(sponsorDirect.ID, "missing-member", "Unknown Member Room", []string{"actor_does_not_exist"}); !errors.Is(err, agentcreationapproval.ErrConflict) {
		t.Fatalf("nonexistent member room create err=%v, want ErrConflict", err)
	}
	if _, err := submitRoom(bobDirect.ID, "sponsor-absent", "Bob Direct Room Creation", []string{specialistID}); !errors.Is(err, agentcreationapproval.ErrForbidden) {
		t.Fatalf("Sponsor-absent origin Room create err=%v, want ErrForbidden", err)
	}
	if got := countRows(t, env, `SELECT count(*) FROM rooms WHERE tenant_id=$1`, acmeTenant); got != roomsBeforeInvalid {
		t.Fatalf("rejected room creates mutated Room count: got %d want %d", got, roomsBeforeInvalid)
	}

	// 3. General Agent hands off from its Sponsor's direct chat into the created Room.
	handOff := func(contextID, runID, targetRoomID, handoffID, invocation, instruction string) (int, map[string]any) {
		t.Helper()
		payload := map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("general-handoff-"+invocation)),
			"room_id":       targetRoomID,
			"instruction":   instruction,
		}
		if handoffID != "" {
			payload["handoff_id"] = handoffID
		}
		return postRoomHandoff(t, env, issued.AccessToken, contextID, runID, payload)
	}
	refused := func(name string, code int, want, reason, contextID, runID, targetRoomID, invocation string) {
		t.Helper()
		got, resp := handOff(contextID, runID, targetRoomID, "", invocation, "Coordinate the specialists.")
		envelope, _ := resp["error"].(map[string]any)
		issues, _ := envelope["issues"].([]any)
		issue := map[string]any{}
		if len(issues) == 1 {
			issue, _ = issues[0].(map[string]any)
		}
		if got != code || agentProfileErrorCode(resp) != want || issue["code"] != reason {
			t.Fatalf("%s=%d %v, want %d %s %s", name, got, resp, code, want, reason)
		}
	}

	// Non-Sponsor direct chat (Bob's direct Room) is refused even with a Bob-started Run.
	const bobRunID = "run_general_bob_direct"
	seedDirectChatRunForAuthor(t, env, bobDirect.ID, bobRunID, "message_bob_direct_req", "actor_acme_bob", "conversation", noCard)
	refused("non-Sponsor direct chat", http.StatusForbidden, "operation_forbidden", "not_direct_chat", bobDirect.ID, bobRunID, createdRoomID, "bob-direct")

	// Sponsor direct chat without a Run or from a non-human wake is refused.
	const sponsorWakeRun = "run_general_sponsor_wake"
	seedDirectChatRun(t, env, sponsorDirect.ID, sponsorWakeRun, "message_general_wake", "agent_runtime", noCard)
	refused("without Run header", http.StatusForbidden, "operation_forbidden", "not_requested_by_human", sponsorDirect.ID, "", createdRoomID, "no-run")
	refused("in wake Run", http.StatusForbidden, "operation_forbidden", "not_requested_by_human", sponsorDirect.ID, sponsorWakeRun, createdRoomID, "wake")
	for _, stmt := range []string{
		`DELETE FROM agent_local_run_inputs WHERE run_id=$1`,
		`DELETE FROM agent_runtime_inputs WHERE local_run_id=$1`,
		`DELETE FROM agent_local_runs WHERE run_id=$1`,
	} {
		if _, err := env.pool.Exec(t.Context(), stmt, sponsorWakeRun); err != nil {
			t.Fatal(err)
		}
	}

	// Sponsor direct chat with a Sponsor-started Run succeeds and wakes only the calling General Agent.
	const sponsorRunID = "run_general_sponsor_req"
	seedDirectChatRun(t, env, sponsorDirect.ID, sponsorRunID, "message_general_req", "conversation", noCard)

	// Collaboration Room cannot hand off (prevents Room-to-Room loops).
	refused("from collaboration Room", http.StatusForbidden, "operation_forbidden", "not_direct_chat", existingRoomID, sponsorRunID, createdRoomID, "collab-to-collab")
	// Direct chat itself and a Room without the Sponsor are refused.
	withoutAliceID := createPrivateRoom(t, env, alice, "General Room Without Alice", "general-no-alice")
	if code, respBody := putRoomMember(t, env, alice, withoutAliceID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add General Agent to %s: %d %s", withoutAliceID, code, respBody)
	}
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice'`, withoutAliceID); err != nil {
		t.Fatal(err)
	}
	refused("to direct chat itself", http.StatusForbidden, "forbidden", "room_unavailable", sponsorDirect.ID, sponsorRunID, sponsorDirect.ID, "self-direct")
	refused("to Room without Sponsor", http.StatusForbidden, "forbidden", "room_unavailable", sponsorDirect.ID, sponsorRunID, withoutAliceID, "no-sponsor")

	code, accepted := handOff(sponsorDirect.ID, sponsorRunID, createdRoomID, "", "accepted", "Coordinate with Research Specialist on vendor comparison and report back.")
	if code != http.StatusOK || accepted["accepted"] != true || accepted["duplicate_request"] != false || accepted["inbox_id"] != "room:"+createdRoomID {
		t.Fatalf("General Agent handoff=%d %v", code, accepted)
	}
	handoffID, _ := accepted["handoff_id"].(string)
	if handoffID == "" {
		t.Fatalf("missing handoff_id in %v", accepted)
	}
	// Replay is idempotent.
	code, replay := handOff(sponsorDirect.ID, sponsorRunID, createdRoomID, "", "accepted", "Coordinate with Research Specialist on vendor comparison and report back.")
	if code != http.StatusOK || replay["duplicate_request"] != true || replay["handoff_id"] != handoffID {
		t.Fatalf("General Agent handoff replay=%d %v", code, replay)
	}

	// Hidden handoff wakes the General Agent's target Room Context and ignores other Room Agents.
	disposition := func(agentActorID string) string {
		var value string
		if err := env.pool.QueryRow(t.Context(), `SELECT disposition FROM agent_inbox_message_disposition($1,$2,'',$3,$4)`,
			acmeTenant, agentActorID, "room:"+createdRoomID, handoffID).Scan(&value); err != nil {
			t.Fatalf("disposition for %s: %v", agentActorID, err)
		}
		return value
	}
	if got := disposition("actor_acme_official"); got != "notify" {
		t.Fatalf("General Agent handoff disposition=%s, want notify", got)
	}
	if got := disposition(specialistID); got != "ignore" {
		t.Fatalf("unmentioned specialist disposition=%s, want ignore", got)
	}

	// 4. Target Room reports back to the Sponsor's direct chat with --handoff and --handoff-state.
	sendDirectReport := func(roomID, state, text, invocation string, wantStatus int) map[string]any {
		t.Helper()
		payload := map[string]any{
			"invocation_id": "agent-invocation-sha256:" + semanticDigest([]byte("general-report-"+invocation)),
			"handoff_id":    handoffID,
			"handoff_state": state,
			"messages":      []string{text},
		}
		encoded, _ := json.Marshal(payload)
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, env.server.URL+"/api/agent/v1/direct-messages", bytes.NewReader(encoded))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-TeamHub-Context-Kind", "room")
		req.Header.Set("X-TeamHub-Context-Id", roomID)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var parsed map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&parsed)
		if resp.StatusCode != wantStatus {
			t.Fatalf("direct report (%s)=%d %v, want %d", invocation, resp.StatusCode, parsed, wantStatus)
		}
		return parsed
	}

	// Reporting from the wrong Room is forbidden.
	sendDirectReport(existingRoomID, "waiting_for_user", "Wrong room report", "wrong-room", http.StatusForbidden)

	waitingReport := sendDirectReport(createdRoomID, "waiting_for_user", "Hub Research Room needs your budget ceiling before finalizing.", "waiting", http.StatusOK)
	if waitingReport["inbox_id"] != "room:"+sponsorDirect.ID {
		t.Fatalf("report inbox=%v, want room:%s", waitingReport["inbox_id"], sponsorDirect.ID)
	}
	reportMsgID := waitingReport["message_ids"].([]any)[0].(string)

	// Private history exposes room_handoff routing metadata to the General Agent.
	history, err := agentmessages.New(env.pool).Read(t.Context(), agentmessages.Reader{TenantID: acmeTenant, ActorID: "actor_acme_official"}, agentmessages.ReadInput{MessageIDs: []string{reportMsgID}})
	if err != nil || history.Messages == nil || len(*history.Messages) != 1 {
		t.Fatalf("read direct report history=%+v err=%v", history, err)
	}
	routing := (*history.Messages)[0].RoomHandoff
	if routing == nil || routing.HandoffID != handoffID || routing.RoomID != createdRoomID || routing.RoomName != "Hub Research Room" || routing.State != "waiting_for_user" {
		t.Fatalf("General Agent report routing=%+v", routing)
	}

	// Continuing the same handoff from the Sponsor's direct chat works and resets state to working.
	code, continued := handOff(sponsorDirect.ID, sponsorRunID, createdRoomID, handoffID, "followup", "Budget ceiling is 5000. Finish the comparison.")
	if code != http.StatusOK || continued["handoff_id"] != handoffID {
		t.Fatalf("General Agent handoff continuation=%d %v", code, continued)
	}
	var state string
	if err := env.pool.QueryRow(t.Context(), `SELECT state FROM room_handoffs WHERE id=$1`, handoffID).Scan(&state); err != nil || state != "working" {
		t.Fatalf("handoff state after continuation=%q err=%v, want working", state, err)
	}

	// Final completion report closes the loop.
	sendDirectReport(createdRoomID, "completed", "Hub Research Room finished the vendor comparison within the 5000 ceiling.", "completed", http.StatusOK)
	if err := env.pool.QueryRow(t.Context(), `SELECT state FROM room_handoffs WHERE id=$1`, handoffID).Scan(&state); err != nil || state != "completed" {
		t.Fatalf("handoff state after completion=%q err=%v, want completed", state, err)
	}
}

// Decision states of the card a seeded message carries the context of.
const (
	noCard      = ""
	cardDecided = "answered"
	cardPending = "pending"
)

// seedDirectChatRun records a running Run of the fixture Agent's Context in
// the direct chat whose initial input carries one new message of the given
// kind from Alice. With a card state, the message carries the context of a
// question card the Agent posted: one Alice answered, or one still pending,
// which TeamHub's own reminders carry in her name.
func seedDirectChatRun(t *testing.T, env *testEnv, directID, runID, messageID, kind, card string) {
	t.Helper()
	seedDirectChatRunForAuthor(t, env, directID, runID, messageID, "actor_acme_alice", kind, card)
}

func seedDirectChatRunForAuthor(t *testing.T, env *testEnv, directID, runID, messageID, authorActorID, kind, card string) {
	t.Helper()
	ensured, err := agentruntimestate.New(env.pool).EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{TargetResidency: "active",
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: directID},
	})
	if err != nil {
		t.Fatalf("ensure Context: %v", err)
	}
	key := ensured.Context.ContextKey
	cardID := ""
	if card != noCard {
		cardID = messageID + "_card"
		decided := card == cardDecided
		for _, statement := range []struct {
			query string
			args  []any
		}{
			{`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind)
				VALUES($1,$2,$3,'actor_acme_official','Where should we go?','[{"type":"text","content":"Where should we go?"}]'::jsonb,'conversation')`,
				[]any{cardID, acmeTenant, directID}},
			{`INSERT INTO message_cards(message_id,tenant_id,room_id,decision_owner_actor_id,card_type,intent)
				VALUES($1,$2,$3,$4,'personal_notice','decision_requested')`,
				[]any{cardID, acmeTenant, directID, authorActorID}},
			{`INSERT INTO decisions(id,tenant_id,room_id,message_id,kind,requested_by_actor_id,decider_actor_id,
					status,request,view,answer,decided_at,decided_by_actor_id,finished_at)
				VALUES($1,$2,$3,$4,'question','actor_acme_official',$5,
					CASE WHEN $6 THEN 'answered' ELSE 'pending' END,'{}'::jsonb,
					'{"prompt":"Where?","questions":[{"id":"q1","prompt":"Where?","input":"radio","options":[{"id":"o1","label":"Lake"}]}]}'::jsonb,
					CASE WHEN $6 THEN '{"decision":"submit","answers":{"q1":"Lake"}}'::jsonb END,
					CASE WHEN $6 THEN clock_timestamp() END,
					CASE WHEN $6 THEN $5 END,
					CASE WHEN $6 THEN clock_timestamp() END)`,
				[]any{"decision_" + cardID, acmeTenant, directID, cardID, authorActorID, decided}},
		} {
			if _, err := env.pool.Exec(t.Context(), statement.query, statement.args...); err != nil {
				t.Fatalf("seed card %s: %v", cardID, err)
			}
		}
	}
	for _, statement := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,card_context_message_id)
			VALUES($1,$2,$3,$4,'Please plan it','[{"type":"text","content":"Please plan it"}]'::jsonb,$5,NULLIF($6,''))`,
			[]any{messageID, acmeTenant, directID, authorActorID, kind, cardID}},
		{`INSERT INTO agent_local_runs(run_id,context_key,status,started_at,status_room_id) VALUES($1,$2,'running',clock_timestamp(),$3)`,
			[]any{runID, key, directID}},
		{`INSERT INTO agent_runtime_inputs(context_key,input_id,input_sequence,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,local_run_id)
			VALUES($1,$2,1,jsonb_build_object('invocationMessageIds',jsonb_build_array($3::text)),decode(repeat('00',32),'hex'),'inbox',$3,'room:'||$4,'handled',$5)`,
			[]any{key, "input_" + runID, messageID, directID, runID}},
		{`INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal) VALUES($1,$2,$3,'initial',0)`,
			[]any{runID, key, "input_" + runID}},
	} {
		if _, err := env.pool.Exec(t.Context(), statement.query, statement.args...); err != nil {
			t.Fatalf("seed direct chat Run %s: %v", runID, err)
		}
	}
}

// postRoomHandoff calls the handoff route as the CLI of runID in the given
// Room Context; an empty runID sends no Run header.
func postRoomHandoff(t *testing.T, env *testEnv, token, contextID, runID string, input map[string]any) (int, map[string]any) {
	t.Helper()
	encoded, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, env.server.URL+"/api/agent/v1/room-handoffs", bytes.NewReader(encoded))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-TeamHub-Context-Kind", "room")
	request.Header.Set("X-TeamHub-Context-Id", contextID)
	if runID != "" {
		request.Header.Set("X-TeamHub-Run-Id", runID)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var body map[string]any
	_ = json.NewDecoder(response.Body).Decode(&body)
	return response.StatusCode, body
}

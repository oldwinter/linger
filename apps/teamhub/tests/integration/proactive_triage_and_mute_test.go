package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func seedAliceGmailGrantForTriageTest(t *testing.T, env *testEnv) (roomID, agentActorID, managementID string, grant reminder.GrantReference) {
	t.Helper()
	roomID = anotherMeRoomID(t, env.pool, "actor_acme_alice")
	if err := env.pool.QueryRow(t.Context(), `
		SELECT actor_id, agent_management_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'
	`).Scan(&agentActorID, &managementID); err != nil {
		t.Fatalf("lookup anotherme: %v", err)
	}
	for _, stmt := range []string{
		`INSERT INTO external_connection_upstreams(upstream_id,account_id,user_id,toolkit_slug,auth_config_id)
			VALUES('ca_alice_triage_gmail','account_alice','linger:test:account:account_alice','gmail','ac_gmail')
			ON CONFLICT DO NOTHING`,
		`INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,revision,remote_principal_key,identity_label,toolkit_slug,auth_config_id,auto_reminders)
			VALUES('conn_alice_triage_gmail','account_alice','gmail','ca_alice_triage_gmail','active',1,'gmail:alice@example.com','alice@example.com','gmail','ac_gmail',false)
			ON CONFLICT DO NOTHING`,
		`INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status)
			VALUES('grant_alice_triage_gmail','conn_alice_triage_gmail','` + acmeTenant + `','` + agentActorID + `','actor_acme_alice','active')
			ON CONFLICT DO NOTHING`,
	} {
		if _, err := env.pool.Exec(t.Context(), stmt); err != nil {
			t.Fatalf("seed gmail grant: %v", err)
		}
	}
	grant = reminder.GrantReference{
		ID:           "grant_alice_triage_gmail",
		Revision:     1,
		ConnectionID: "conn_alice_triage_gmail",
		AgentActorID: agentActorID,
		TenantID:     acmeTenant,
	}
	return roomID, agentActorID, managementID, grant
}

// TestProactiveEventStage1TriageDecisions proves Stage-1 structured JSON triage
// short-circuits NO_REPLY and track at 0 main-session wakes, passes fenced
// triage summaries on wake, falls back safe-open on error, and never bypasses
// zero-LLM once_wait routing.
func TestProactiveEventStage1TriageDecisions(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	roomID, _, _, grant := seedAliceGmailGrantForTriageTest(t, env)
	ctx := t.Context()

	var triageCalls atomic.Int32
	var nextDecision proactive.TriageDecision
	var nextErr error
	triageFn := func(_ context.Context, _ proactive.EventTriageRequest) (proactive.TriageDecision, error) {
		triageCalls.Add(1)
		if nextErr != nil {
			return proactive.TriageDecision{}, nextErr
		}
		return nextDecision, nil
	}
	dayClock := func() time.Time { return time.Date(2026, 11, 20, 2, 0, 0, 0, time.UTC) } // 10:00 Beijing
	svc := proactive.New(pool, nil, nil).WithClock(dayClock)
	svc.SetReminderService(reminder.New(pool))
	svc.SetEventTriage(triageFn)

	pendingWakes := func() int {
		return countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1`, roomID)
	}

	// 1. NO_REPLY short-circuits with 0 main-session wakes and deduplicates repeats.
	nextDecision = proactive.TriageDecision{Action: proactive.TriageActionNoReply, Reason: "automated newsletter"}
	newsletter := proactive.Event{
		Grant: &grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
		Source: "gmail", ExternalID: "thread_news", State: "msg_1", Kind: "new_mail",
		Summary: "Weekly newsletter digest",
	}
	out, err := svc.HandleEvent(ctx, newsletter)
	if err != nil || out.Skipped != "triaged_no_reply" || out.TriageAction != proactive.TriageActionNoReply {
		t.Fatalf("NO_REPLY outcome=%+v err=%v", out, err)
	}
	if pendingWakes() != 0 || triageCalls.Load() != 1 {
		t.Fatalf("NO_REPLY woke main session or bad call count: wakes=%d calls=%d", pendingWakes(), triageCalls.Load())
	}
	repeat, err := svc.HandleEvent(ctx, newsletter)
	if err != nil || repeat.Skipped != "already_judged" || triageCalls.Load() != 1 {
		t.Fatalf("NO_REPLY repeat=%+v err=%v calls=%d", repeat, err, triageCalls.Load())
	}

	// 2. track writes a lightweight tracking item without waking AnotherMe.
	nextDecision = proactive.TriageDecision{
		Action:        proactive.TriageActionTrack,
		Reason:        "invoice due next Friday",
		TrackingTitle: "Pay Acme cloud invoice before Friday",
	}
	invoice := proactive.Event{
		Grant: &grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
		Source: "gmail", ExternalID: "thread_inv", State: "msg_2", Kind: "new_mail",
		Summary: "Invoice #404 due next Friday",
	}
	out, err = svc.HandleEvent(ctx, invoice)
	if err != nil || out.Skipped != "triaged_track" || out.TriageAction != proactive.TriageActionTrack || out.TrackedItemID == "" {
		t.Fatalf("track outcome=%+v err=%v", out, err)
	}
	if pendingWakes() != 0 {
		t.Fatalf("track must not wake AnotherMe, got wakes=%d", pendingWakes())
	}
	if countRows(t, env, `SELECT count(*) FROM memory_index.tracking_items WHERE id=$1 AND owner_actor_id='actor_acme_alice' AND content='Pay Acme cloud invoice before Friday'`, out.TrackedItemID) != 1 {
		t.Fatalf("tracking item %q not persisted", out.TrackedItemID)
	}

	// 3. wake passes a fenced <triage_summary> into the main-session pending wake.
	nextDecision = proactive.TriageDecision{
		Action:  proactive.TriageActionWake,
		Reason:  "client escalated contract deadline",
		Summary: "Client asked for signed SOW before 17:00 today.",
	}
	urgentMail := proactive.Event{
		Grant: &grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
		Source: "gmail", ExternalID: "thread_sow", State: "msg_3", Kind: "new_mail",
		Summary: "Need signed SOW by 5pm today",
	}
	out, err = svc.HandleEvent(ctx, urgentMail)
	if err != nil || out.Skipped != "" || out.TriageAction != proactive.TriageActionWake {
		t.Fatalf("wake outcome=%+v err=%v", out, err)
	}
	if countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1 AND body LIKE '%<triage_summary>%Client asked for signed SOW before 17:00 today.%</triage_summary>%'`, roomID) != 1 {
		t.Fatal("wake body did not contain fenced triage_summary")
	}

	// 4. Triage error falls back safe-open to waking AnotherMe.
	nextErr = errors.New("triage model timeout")
	fallbackMail := proactive.Event{
		Grant: &grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
		Source: "gmail", ExternalID: "thread_err", State: "msg_4", Kind: "new_mail",
		Summary: "Important message while triage offline",
	}
	out, err = svc.HandleEvent(ctx, fallbackMail)
	if err != nil || out.Skipped != "" || !out.TriageFallback {
		t.Fatalf("fallback outcome=%+v err=%v", out, err)
	}
	if pendingWakes() != 2 {
		t.Fatalf("expected 2 wakes after fallback, got %d", pendingWakes())
	}
	nextErr = nil

	// 5. Existing zero-LLM once_wait fast path still short-circuits ahead of triage.
	callsBefore := triageCalls.Load()
	alice := env.login("alice", alicePassword)
	deadline := time.Now().UTC().Add(2 * time.Hour).Truncate(time.Second)
	status, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/routines", map[string]any{
		"name":             "Wait for PR #42 review",
		"instruction":      "Report review result",
		"mention_actor_id": grant.AgentActorID,
		"cadence": map[string]any{
			"kind":              "once_wait",
			"timezone":          "UTC",
			"run_at":            deadline.Format(time.RFC3339),
			"wait_event_source": "github",
			"wait_event_key":    "acme/core#42",
		},
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create once_wait status=%d body=%s", status, raw)
	}
	fastGitHub := proactive.Event{
		Grant: &grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
		Source: proactive.SourceGitHub, ExternalID: "acme/core#42", State: "review_1", Kind: "pull_request_review",
		Summary: "PR #42 approved by reviewer",
		GitHub:  &proactive.GitHubRef{Owner: "acme", Repo: "core", Number: 42},
	}
	out, err = svc.HandleEvent(ctx, fastGitHub)
	if err != nil || out.Skipped != "routed_to_once_wait" || len(out.TriggeredOnceWaits) != 1 {
		t.Fatalf("once_wait fast path=%+v err=%v", out, err)
	}
	if triageCalls.Load() != callsBefore {
		t.Fatalf("once_wait fast path invoked Stage-1 triage: before=%d after=%d", callsBefore, triageCalls.Load())
	}
}

// TestProactiveWindowTrackEndpoint verifies the internal proactive/track route
// records a Tracking Item idempotently without waking AnotherMe.
func TestProactiveWindowTrackEndpoint(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _ := newConnectedAnotherMeEnv(t, nil)
	roomID, _, managementID, _ := seedAliceGmailGrantForTriageTest(t, env)

	postTrack := func(agentID string, payload map[string]any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(payload)
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
			env.server.URL+"/v0/rooms/"+roomID+"/agents/"+agentID+"/proactive/track",
			bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+teamHubInternalToken)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	status, first := postTrack(managementID, map[string]any{
		"title":      "Follow up with finance on Q4 travel receipts",
		"kind":       "todo",
		"source_key": "proactive:window:" + roomID + ":20",
	})
	if status != http.StatusOK || first["tracking_item_id"] == "" {
		t.Fatalf("first track status=%d body=%v", status, first)
	}
	status2, second := postTrack(managementID, map[string]any{
		"title":      "Follow up with finance on Q4 travel receipts",
		"kind":       "todo",
		"source_key": "proactive:window:" + roomID + ":20",
	})
	if status2 != http.StatusOK || second["tracking_item_id"] != first["tracking_item_id"] {
		t.Fatalf("idempotent track status=%d first=%v second=%v", status2, first, second)
	}
	if countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1`, roomID) != 0 {
		t.Fatal("proactive/track must not queue any pending wake")
	}
	notFound, _ := postTrack("agent_not_anotherme", map[string]any{"title": "unauthorized", "source_key": "unauth:1"})
	if notFound != http.StatusNotFound {
		t.Fatalf("foreign agent track status=%d, want 404", notFound)
	}
}

// TestProactiveBurstCoalescingBatchAndRiverSiblings proves N rapid events in
// the same thread fold into 1 triage call and 1 wake carrying <follow_up_event>
// items both in HandleEventBatch and across sibling River jobs.
func TestProactiveBurstCoalescingBatchAndRiverSiblings(t *testing.T) {
	allowParallelIntegrationTest(t)
	var mu sync.Mutex
	var triaged []proactive.Event
	triageFn := func(_ context.Context, req proactive.EventTriageRequest) (proactive.TriageDecision, error) {
		mu.Lock()
		triaged = append(triaged, req.Event)
		mu.Unlock()
		return proactive.TriageDecision{
			Action:  proactive.TriageActionWake,
			Reason:  "coalesced burst worth reviewing",
			Summary: fmt.Sprintf("Burst of %d messages on %s", 1+len(req.Event.FollowUps), req.Event.ExternalID),
		}, nil
	}
	env, pool := newConnectedAnotherMeEnv(t, nil, withProactiveEventTriage(triageFn))
	roomID, _, _, grant := seedAliceGmailGrantForTriageTest(t, env)
	ctx := t.Context()

	// 1. HandleEventBatch folds 4 same-thread events into 1 triage call & 1 wake.
	dayClock := func() time.Time { return time.Date(2026, 11, 20, 2, 0, 0, 0, time.UTC) }
	svc := proactive.New(pool, nil, nil).WithClock(dayClock)
	svc.SetReminderService(reminder.New(pool))
	svc.SetEventTriage(triageFn)
	batch := make([]proactive.Event, 4)
	for i := range batch {
		batch[i] = proactive.Event{
			Grant: &grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
			Source: "gmail", ExternalID: "thread_burst_direct", State: fmt.Sprintf("m%d", i+1),
			Kind: "new_mail", Summary: fmt.Sprintf("Reply part %d", i+1),
		}
	}
	outcomes, err := svc.HandleEventBatch(ctx, batch)
	if err != nil || len(outcomes) != 1 || outcomes[0].CoalescedCount != 4 {
		t.Fatalf("HandleEventBatch outcomes=%+v err=%v", outcomes, err)
	}
	if countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1 AND body LIKE '%<follow_up_event index="3">%Reply part 4%</follow_up_event>%'`, roomID) != 1 {
		t.Fatal("coalesced wake missing follow_up_event payload")
	}

	// 2. Rapid EnqueueEventTx calls for the same thread are debounced and claimed
	//    together by the River eventWorker into 1 triage invocation & 1 wake.
	mu.Lock()
	triaged = nil
	mu.Unlock()
	for i := range 3 {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		ev := proactive.Event{
			Grant: &grant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
			Source: "gmail", ExternalID: "thread_burst_river", State: fmt.Sprintf("r%d", i+1),
			Kind: "new_mail", Summary: fmt.Sprintf("Rapid river reply %d", i+1),
		}
		if err := proactive.EnqueueEventTx(ctx, tx, ev); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatal(err)
		}
		if err := tx.Commit(ctx); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(15 * time.Second)
	for {
		if countRows(t, env, `SELECT count(*) FROM river_job WHERE kind='proactive.event' AND finalized_at IS NULL`) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("river proactive.event burst jobs did not finish")
		}
		time.Sleep(50 * time.Millisecond)
	}
	mu.Lock()
	riverCalls := len(triaged)
	var firstFollowUps int
	if riverCalls > 0 {
		firstFollowUps = len(triaged[0].FollowUps)
	}
	mu.Unlock()
	if riverCalls != 1 || firstFollowUps != 2 {
		t.Fatalf("expected 1 coalesced River triage call with 2 follow-ups, got calls=%d followUps=%d", riverCalls, firstFollowUps)
	}
	if countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1 AND body LIKE '%Rapid river reply 3%'`, roomID) != 1 {
		t.Fatal("coalesced River wake did not include third follow-up message")
	}
}

// TestExternalThreadMuteSwallowAndMentionAutoUnmute verifies deterministic
// 0-token swallowing for muted threads (both externalchannel webhooks and
// proactive events) and atomic auto-unmute on explicit authorized human @mention.
func TestExternalThreadMuteSwallowAndMentionAutoUnmute(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnvWithConfig(t, "http://agent-service.invalid", nil)
	ctx := t.Context()

	roomID := createPrivateRoom(t, env, alice, "External Mute Room", "ext-mute-room")
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official agent %d %s", status, body)
	}
	queries := store.New(env.pool)
	const relayRouteID = "ecrt_00000000000000000000000000000808"
	if _, err := queries.InsertExternalChannelBinding(ctx, store.InsertExternalChannelBindingParams{
		ID:                     "echb_00000000000000000000000000000808",
		TenantID:               acmeTenant,
		AgentActorID:           "actor_acme_official",
		Provider:               "slack",
		WorkspaceID:            "T_MUTE",
		WorkspaceName:          "Acme Slack",
		ExternalBotID:          "UBOTMUTE",
		ExternalBotHandle:      "official",
		OwnerExternalUserID:    "U_OWNER_ALICE",
		DefaultRoomID:          pgtype.Text{String: roomID, Valid: true},
		RelayRouteID:           relayRouteID,
		CredentialMetadataJson: []byte(`{}`),
		MirrorOwnerReplies:     true,
		Enabled:                true,
		CreatedByActorID:       "actor_acme_alice",
	}); err != nil {
		t.Fatalf("InsertExternalChannelBinding: %v", err)
	}
	if _, err := queries.UpsertExternalAsker(ctx, store.UpsertExternalAskerParams{
		ID:               "eask_00000000000000000000000000000808",
		TenantID:         acmeTenant,
		AgentActorID:     "actor_acme_official",
		Provider:         "slack",
		WorkspaceID:      "T_MUTE",
		ExternalUserID:   "U_EXT_EVE",
		DisplayName:      "External Eve",
		GrantedByActorID: "actor_acme_alice",
	}); err != nil {
		t.Fatalf("UpsertExternalAsker: %v", err)
	}

	extSvc := externalchannel.New(env.pool, nil, nil, "https://app.example.test")
	const channelID = "C_MUTE"
	const threadTS = "1750000808.000100"

	// 1. Seed the thread link with an initial Owner @mention, then mute it.
	initialBody := []byte(fmt.Sprintf(`{"type":"event_callback","team_id":"T_MUTE","event":{"type":"app_mention","user":"U_OWNER_ALICE","channel":"%s","ts":"%s","text":"<@UBOTMUTE> start thread"}}`, channelID, threadTS))
	initial, err := extSvc.ReceiveRelayEnvelope(ctx, externalchannel.ProviderSlack, relayRouteID, http.Header{}, initialBody)
	if err != nil || initial.Status != "routed" || initial.LinkID == "" {
		t.Fatalf("initial mention = %+v err=%v", initial, err)
	}
	if _, err := extSvc.LeaveThread(ctx, "account_alice", acmeTenant, "actor_acme_official", initial.LinkID); err != nil {
		t.Fatalf("LeaveThread: %v", err)
	}
	msgCountAfterMute := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, roomID)

	// 2. Non-@mention follow-ups from Owner and allowlisted Eve are swallowed at 0 wakes.
	for i, user := range []string{"U_OWNER_ALICE", "U_EXT_EVE"} {
		body := []byte(fmt.Sprintf(`{"type":"event_callback","team_id":"T_MUTE","event":{"type":"message","user":"%s","channel":"%s","thread_ts":"%s","ts":"1750000809.000%d00","text":"side chatter without mention"}}`, user, channelID, threadTS, i+1))
		out, err := extSvc.ReceiveRelayEnvelope(ctx, externalchannel.ProviderSlack, relayRouteID, http.Header{}, body)
		if err != nil || out.Status != "muted" || out.MessageID != "" || out.Unmuted {
			t.Fatalf("muted non-mention user=%s got %+v err=%v", user, out, err)
		}
	}
	// 3. Explicit @mention from an unauthorized stranger does NOT unmute the thread.
	strangerMention := []byte(fmt.Sprintf(`{"type":"event_callback","team_id":"T_MUTE","event":{"type":"app_mention","user":"U_STRANGER","channel":"%s","thread_ts":"%s","ts":"1750000810.000100","text":"<@UBOTMUTE> unmute me"}}`, channelID, threadTS))
	outStranger, err := extSvc.ReceiveRelayEnvelope(ctx, externalchannel.ProviderSlack, relayRouteID, http.Header{}, strangerMention)
	if err != nil || outStranger.Status != "muted" || outStranger.Unmuted {
		t.Fatalf("unauthorized mention on muted thread = %+v err=%v", outStranger, err)
	}
	if countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, roomID) != msgCountAfterMute {
		t.Fatal("muted thread emitted unexpected room messages")
	}
	if countRows(t, env, `SELECT count(*) FROM external_conversation_links WHERE id=$1 AND muted_at IS NOT NULL`, initial.LinkID) != 1 {
		t.Fatal("thread must remain muted after non-mentions and unauthorized mention")
	}

	// 4. Proactive non-mention events for the muted Slack thread are also swallowed at 0 triage calls.
	var triageCalled atomic.Int32
	proactiveSvc := proactive.New(env.pool, nil, nil)
	proactiveSvc.SetEventTriage(func(context.Context, proactive.EventTriageRequest) (proactive.TriageDecision, error) {
		triageCalled.Add(1)
		return proactive.TriageDecision{Action: proactive.TriageActionWake, Reason: "should not run"}, nil
	})
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{
			sql: `INSERT INTO external_connection_upstreams(upstream_id,account_id,user_id,toolkit_slug,auth_config_id)
				VALUES('ca_alice_mute_slack','account_alice','linger:test:account:account_alice','slack','ac_slack') ON CONFLICT DO NOTHING`,
		},
		{
			sql: `INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,revision,remote_principal_key,identity_label,toolkit_slug,auth_config_id,auto_reminders)
				VALUES('conn_alice_mute_slack','account_alice','slack','ca_alice_mute_slack','active',1,'slack:alice','alice','slack','ac_slack',false) ON CONFLICT DO NOTHING`,
		},
		{
			sql:  `INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status) VALUES('grant_alice_mute_slack','conn_alice_mute_slack',$1,'actor_acme_official','actor_acme_alice','active') ON CONFLICT DO NOTHING`,
			args: []any{acmeTenant},
		},
	} {
		if _, err := env.pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed slack grant: %v", err)
		}
	}
	slackGrant := reminder.GrantReference{
		ID: "grant_alice_mute_slack", Revision: 1, ConnectionID: "conn_alice_mute_slack",
		AgentActorID: "actor_acme_official", TenantID: acmeTenant,
	}
	proactiveOut, err := proactiveSvc.HandleEvent(ctx, proactive.Event{
		Grant: &slackGrant, TenantID: acmeTenant, OwnerActorID: "actor_acme_alice",
		Source: "slack", ExternalID: channelID + ":" + threadTS, State: "ts_muted_1",
		Kind: "thread_reply", Summary: "Unmentioned chatter in muted thread",
	})
	if err != nil || proactiveOut.Skipped != "thread_muted" || triageCalled.Load() != 0 {
		t.Fatalf("proactive muted thread outcome=%+v err=%v triageCalls=%d", proactiveOut, err, triageCalled.Load())
	}

	// 5. Explicit @mention from allowlisted external human Eve auto-unmutes and delivers.
	eveMention := []byte(fmt.Sprintf(`{"type":"event_callback","team_id":"T_MUTE","event":{"type":"app_mention","user":"U_EXT_EVE","channel":"%s","thread_ts":"%s","ts":"1750000811.000100","text":"<@UBOTMUTE> please rejoin and check"}}`, channelID, threadTS))
	outEve, err := extSvc.ReceiveRelayEnvelope(ctx, externalchannel.ProviderSlack, relayRouteID, http.Header{}, eveMention)
	if err != nil || outEve.Status != "routed" || !outEve.Unmuted || outEve.MessageID == "" || outEve.TriggeredByOwner {
		t.Fatalf("allowlisted @mention auto-unmute = %+v err=%v", outEve, err)
	}
	if countRows(t, env, `SELECT count(*) FROM external_conversation_links WHERE id=$1 AND muted_at IS NULL`, initial.LinkID) != 1 {
		t.Fatal("allowlisted @mention did not clear muted_at")
	}
	// Non-mention follow-up now delivers again because the thread is unmuted.
	afterUnmute := []byte(fmt.Sprintf(`{"type":"event_callback","team_id":"T_MUTE","event":{"type":"message","user":"U_OWNER_ALICE","channel":"%s","thread_ts":"%s","ts":"1750000812.000100","text":"thanks for rejoining"}}`, channelID, threadTS))
	outAfter, err := extSvc.ReceiveRelayEnvelope(ctx, externalchannel.ProviderSlack, relayRouteID, http.Header{}, afterUnmute)
	if err != nil || outAfter.Status != "routed" || outAfter.Unmuted || outAfter.MessageID == "" {
		t.Fatalf("follow-up after unmute = %+v err=%v", outAfter, err)
	}
}

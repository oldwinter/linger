package integration_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

type agentEventStreamLine struct {
	Seq        int64  `json:"seq"`
	Type       string `json:"type"`
	RoomID     string `json:"room_id,omitempty"`
	ResourceID string `json:"resource_id,omitempty"`
	Status     string `json:"status,omitempty"`
}

func readAgentStreamLine(t *testing.T, scanner *bufio.Scanner, timeout time.Duration) agentEventStreamLine {
	t.Helper()
	type scanRes struct {
		ok   bool
		line string
		err  error
	}
	ch := make(chan scanRes, 1)
	go func() {
		ok := scanner.Scan()
		ch <- scanRes{ok: ok, line: scanner.Text(), err: scanner.Err()}
	}()
	select {
	case res := <-ch:
		if !res.ok {
			t.Fatalf("agent event stream closed early (err=%v)", res.err)
		}
		var item agentEventStreamLine
		if err := json.Unmarshal([]byte(res.line), &item); err != nil {
			t.Fatalf("invalid NDJSON line %q: %v", res.line, err)
		}
		return item
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for agent event stream line after %s", timeout)
		return agentEventStreamLine{}
	}
}

func createMessageWithID(t *testing.T, env *testEnv, client *http.Client, roomID, bodyText, key string) string {
	t.Helper()
	status, _, body := env.request(client, http.MethodPost, "/v0/rooms/"+roomID+"/messages", humanTextMessage(bodyText), key)
	if status != http.StatusCreated {
		t.Fatalf("create message status=%d body=%s", status, body)
	}
	var created struct {
		ID string `json:"id"`
	}
	decode(t, body, &created)
	if created.ID == "" {
		t.Fatalf("create message returned empty id: body=%s", body)
	}
	return created.ID
}

func fetchListenerReconnects(t *testing.T, serverURL string) uint64 {
	t.Helper()
	client := &http.Client{Timeout: 500 * time.Millisecond}
	resp, err := client.Get(serverURL + "/healthz")
	if err != nil {
		t.Fatalf("healthz request failed: %v", err)
	}
	defer resp.Body.Close()
	var body struct {
		RealtimeListener struct {
			Reconnects uint64 `json:"reconnects"`
		} `json:"realtime_listener"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	return body.RealtimeListener.Reconnects
}

func waitForListenerReconnectAtLeast(t *testing.T, serverURL string, minReconnects uint64, timeout time.Duration) {
	t.Helper()
	client := &http.Client{Timeout: 250 * time.Millisecond}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		resp, err := client.Get(serverURL + "/healthz")
		if err == nil {
			var body struct {
				RealtimeListener struct {
					Connected  bool   `json:"connected"`
					Reconnects uint64 `json:"reconnects"`
				} `json:"realtime_listener"`
			}
			decodeErr := json.NewDecoder(resp.Body).Decode(&body)
			_ = resp.Body.Close()
			if decodeErr == nil && resp.StatusCode == http.StatusOK &&
				body.RealtimeListener.Connected && body.RealtimeListener.Reconnects >= minReconnects {
				return
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("realtime Listener did not reach connected with reconnects >= %d", minReconnects)
}

func TestAgentEventStreamWatermarksPinJoinAndListenerReconnect(t *testing.T) {
	allowParallelIntegrationTest(t)
	artifactRoot := integrationArtifactRoot(t)
	databaseURL := newIntegrationDatabase(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	appConfig := config.ForTest(func(c *config.Config) {
		c.ArtifactStorageRoot = artifactRoot
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.SSEHeartbeatInterval = time.Hour
		c.SSEQueueCapacity = 64
		c.SSEReplayBatchSize = 20
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
	})
	writerApp, err := newIntegrationApp(ctx, appConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(writerApp.Close)
	readerApp, err := newIntegrationApp(ctx, appConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(readerApp.Close)
	writerServer := httptest.NewServer(writerApp.Handler())
	registerIntegrationServerCleanup(t, writerServer)
	readerServer := httptest.NewServer(readerApp.Handler())
	registerIntegrationServerCleanup(t, readerServer)

	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: writerServer}
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Room A: authorized before stream open, with pre-open messages that must NOT replay.
	roomA := createPrivateRoom(t, env, alice, "Agent Stream A "+suffix, "agent-stream-a-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomA, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add agent to roomA status=%d body=%s", status, body)
	}
	preOpenMsgA := createMessageWithID(t, env, alice, roomA, "pre-open history A", "agent-stream-pre-a-"+suffix)

	// Room B: private room where the agent is NOT a member; events must never leak.
	roomB := createPrivateRoom(t, env, alice, "Agent Stream Private "+suffix, "agent-stream-b-"+suffix)
	_ = createMessageWithID(t, env, alice, roomB, "private pre-open B", "agent-stream-pre-b-"+suffix)

	// Room C: exists with pre-join history; agent joins AFTER stream opens.
	roomC := createPrivateRoom(t, env, alice, "Agent Stream Join "+suffix, "agent-stream-c-"+suffix)
	preJoinMsgC := createMessageWithID(t, env, alice, roomC, "pre-join history C", "agent-stream-pre-c-"+suffix)

	issued, err := agentcredential.New(pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "events-stream-integration")
	if err != nil {
		t.Fatal(err)
	}

	// Wait until the reader's Postgres LISTEN connection is ready before opening the stream.
	waitForListenerState(t, readerServer.URL, true, 2*time.Second)
	reconnectsBefore := fetchListenerReconnects(t, readerServer.URL)

	streamCtx, cancelStream := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancelStream()
	req, err := http.NewRequestWithContext(
		streamCtx,
		http.MethodGet,
		readerServer.URL+"/api/agent/v1/events/stream?types=message.created&max_events=4&timeout_seconds=10&heartbeat_seconds=30",
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
	resp, err := (&http.Client{}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("events stream status=%d, want 200", resp.StatusCode)
	}

	scanner := bufio.NewScanner(resp.Body)
	initHB := readAgentStreamLine(t, scanner, 2*time.Second)
	if initHB.Type != "heartbeat" || initHB.Seq != 0 {
		t.Fatalf("expected initial heartbeat, got %+v", initHB)
	}

	// 1. Pinning roomA emits invalidate.room carrying the existing RoomSeq without
	// writing a new room_event; it must NEVER replay preOpenMsgA.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomA+"/pin", map[string]any{"pinned": true}, "pin-a-"+suffix); status != http.StatusOK {
		t.Fatalf("pin roomA status=%d body=%s", status, body)
	}
	// Posting in unauthorized roomB must also never leak to the stream.
	_ = createMessageWithID(t, env, alice, roomB, "private live B", "agent-stream-live-b-"+suffix)

	// 2. Post a live message in roomA and verify it is the very first emitted event.
	liveMsgA := createMessageWithID(t, env, alice, roomA, "live message A", "agent-stream-live-a-"+suffix)
	ev1 := readAgentStreamLine(t, scanner, 3*time.Second)
	if ev1.RoomID != roomA || ev1.ResourceID != liveMsgA || ev1.Seq != 1 {
		t.Fatalf("ev1=%+v, want roomA liveMsgA=%s (preOpenMsgA=%s must not replay)", ev1, liveMsgA, preOpenMsgA)
	}

	// 3. Add the agent to roomC mid-stream, then post a live message in roomC.
	// Adding a member writes a post-join room_notice message, followed by liveMsgC;
	// pre-join message preJoinMsgC must NEVER be replayed.
	if status, body := putRoomMember(t, env, alice, roomC, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add agent to roomC status=%d body=%s", status, body)
	}
	liveMsgC := createMessageWithID(t, env, alice, roomC, "live message C", "agent-stream-live-c-"+suffix)
	ev2 := readAgentStreamLine(t, scanner, 3*time.Second)
	if ev2.RoomID != roomC || ev2.ResourceID == preJoinMsgC || ev2.Status != "room_notice" || ev2.Seq != 2 {
		t.Fatalf("ev2=%+v, want roomC join room_notice seq=2 (preJoinMsgC=%s must not replay)", ev2, preJoinMsgC)
	}
	ev3 := readAgentStreamLine(t, scanner, 3*time.Second)
	if ev3.RoomID != roomC || ev3.ResourceID != liveMsgC || ev3.Seq != 3 {
		t.Fatalf("ev3=%+v, want roomC liveMsgC=%s seq=3", ev3, liveMsgC)
	}

	// 4. Disconnect all realtime Postgres LISTEN backends so the next message in
	// roomA is written while disconnected and recovered via PublishAll reconcile.
	terminateRealtimeListeners(t, pool)
	waitForListenerState(t, readerServer.URL, false, 2*time.Second)
	reconciledMsgA := createMessageWithID(t, env, alice, roomA, fmt.Sprintf("reconciled message A %s", suffix), "agent-stream-rec-a-"+suffix)
	waitForListenerReconnectAtLeast(t, readerServer.URL, reconnectsBefore+1, 5*time.Second)
	ev4 := readAgentStreamLine(t, scanner, 5*time.Second)
	if ev4.RoomID != roomA || ev4.ResourceID != reconciledMsgA || ev4.Seq != 4 {
		t.Fatalf("ev4=%+v, want roomA reconciledMsgA=%s seq=4", ev4, reconciledMsgA)
	}

	// max_events=4 must close the NDJSON stream cleanly with zero trailing lines.
	if scanner.Scan() {
		t.Fatalf("unexpected extra NDJSON line after max_events=4: %q", scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scanner error: %v", err)
	}
}

func TestAgentEventStreamMissedAbsenceLeaveRejoinAndChildThreads(t *testing.T) {
	allowParallelIntegrationTest(t)
	artifactRoot := integrationArtifactRoot(t)
	databaseURL := newIntegrationDatabase(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	appConfig := config.ForTest(func(c *config.Config) {
		c.ArtifactStorageRoot = artifactRoot
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.SSEHeartbeatInterval = time.Hour
		c.SSEQueueCapacity = 64
		c.SSEReplayBatchSize = 20
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
	})
	writerApp, err := newIntegrationApp(ctx, appConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(writerApp.Close)
	readerApp, err := newIntegrationApp(ctx, appConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(readerApp.Close)
	writerServer := httptest.NewServer(writerApp.Handler())
	registerIntegrationServerCleanup(t, writerServer)
	readerServer := httptest.NewServer(readerApp.Handler())
	registerIntegrationServerCleanup(t, readerServer)

	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: writerServer}
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Room 1 (P1-1 missed-absence leave/rejoin): agent starts as member.
	roomRejoin := createPrivateRoom(t, env, alice, "Rejoin "+suffix, "agent-rejoin-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomRejoin, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add agent to roomRejoin status=%d body=%s", status, body)
	}

	// Room 2 (P1-2 Case A): agent is NOT yet a member at stream open.
	roomPostJoinParent := createPrivateRoom(t, env, alice, "PostJoinParent "+suffix, "agent-postjoin-parent-"+suffix)
	postJoinRootMsg := createMessageWithID(t, env, alice, roomPostJoinParent, "root for Case A", "agent-case-a-root-"+suffix)

	// Room 3 (P1-2 Case B): agent IS an initial member at stream open, then leaves
	// before a child thread is created during absence, and later rejoins.
	roomAbsentThreadParent := createPrivateRoom(t, env, alice, "AbsentThreadParent "+suffix, "agent-absent-thread-parent-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomAbsentThreadParent, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add agent to roomAbsentThreadParent status=%d body=%s", status, body)
	}
	absentThreadRootMsg := createMessageWithID(t, env, alice, roomAbsentThreadParent, "root for Case B", "agent-case-b-root-"+suffix)

	issued, err := agentcredential.New(pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "events-stream-membership-bounds")
	if err != nil {
		t.Fatal(err)
	}
	waitForListenerState(t, readerServer.URL, true, 2*time.Second)

	// Open BOTH an unscoped stream (covering P1-1 + P1-2 Case A + P1-2 Case B)
	// and a room-scoped stream on roomRejoin (covering P1-1 scoped).
	streamCtx, cancelStream := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancelStream()

	openStream := func(query string) (*http.Response, *bufio.Scanner) {
		t.Helper()
		req, reqErr := http.NewRequestWithContext(streamCtx, http.MethodGet, readerServer.URL+"/api/agent/v1/events/stream?"+query, nil)
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		resp, doErr := (&http.Client{}).Do(req)
		if doErr != nil {
			t.Fatal(doErr)
		}
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("stream %s status=%d, want 200", query, resp.StatusCode)
		}
		sc := bufio.NewScanner(resp.Body)
		hb := readAgentStreamLine(t, sc, 2*time.Second)
		if hb.Type != "heartbeat" || hb.Seq != 0 {
			t.Fatalf("stream %s expected initial heartbeat, got %+v", query, hb)
		}
		return resp, sc
	}

	unscopedResp, unscopedScanner := openStream("types=message.created&max_events=20&timeout_seconds=15&heartbeat_seconds=30")
	defer unscopedResp.Body.Close()
	scopedResp, scopedScanner := openStream("room_id=" + roomRejoin + "&types=message.created&max_events=3&timeout_seconds=15&heartbeat_seconds=30")
	defer scopedResp.Body.Close()

	// 1. Emit initial live message in roomRejoin on both streams.
	msg1 := createMessageWithID(t, env, alice, roomRejoin, "before leave", "rejoin-msg-1-"+suffix)
	if ev := readAgentStreamLine(t, unscopedScanner, 3*time.Second); ev.ResourceID != msg1 {
		t.Fatalf("unscoped ev1=%+v, want msg1=%s", ev, msg1)
	}
	if ev := readAgentStreamLine(t, scopedScanner, 3*time.Second); ev.ResourceID != msg1 {
		t.Fatalf("scoped ev1=%+v, want msg1=%s", ev, msg1)
	}

	// 2. Disconnect LISTEN so the leave/absent-msg/rejoin cycle happens while
	// neither stream observes revocation locally (exact P1-1 missed-absence case).
	reconnectsBefore := fetchListenerReconnects(t, readerServer.URL)
	terminateRealtimeListeners(t, pool)
	waitForListenerState(t, readerServer.URL, false, 2*time.Second)

	assertMemberRemovalSucceeds(t, env, alice, roomRejoin, "actor_acme_official")
	absentMsg := createMessageWithID(t, env, alice, roomRejoin, "secret during absence", "rejoin-absent-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomRejoin, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("rejoin agent to roomRejoin status=%d body=%s", status, body)
	}
	afterRejoinMsg := createMessageWithID(t, env, alice, roomRejoin, "live after rejoin", "rejoin-live-"+suffix)

	waitForListenerReconnectAtLeast(t, readerServer.URL, reconnectsBefore+1, 5*time.Second)

	// Scoped stream must emit post-rejoin room_notice + afterRejoinMsg, NEVER absentMsg.
	scEv2 := readAgentStreamLine(t, scopedScanner, 5*time.Second)
	if scEv2.ResourceID == absentMsg || scEv2.Status != "room_notice" {
		t.Fatalf("scoped stream leaked or misaligned ev2=%+v (absentMsg=%s)", scEv2, absentMsg)
	}
	scEv3 := readAgentStreamLine(t, scopedScanner, 5*time.Second)
	if scEv3.ResourceID != afterRejoinMsg {
		t.Fatalf("scoped ev3=%+v, want afterRejoinMsg=%s", scEv3, afterRejoinMsg)
	}
	if scopedScanner.Scan() {
		t.Fatalf("unexpected extra line on scoped stream: %q", scopedScanner.Text())
	}
	if err := scopedScanner.Err(); err != nil {
		t.Fatalf("scoped scanner error: %v", err)
	}

	// Unscoped stream must also emit post-rejoin room_notice + afterRejoinMsg, NEVER absentMsg.
	unEv2 := readAgentStreamLine(t, unscopedScanner, 5*time.Second)
	if unEv2.RoomID != roomRejoin || unEv2.ResourceID == absentMsg || unEv2.Status != "room_notice" {
		t.Fatalf("unscoped stream leaked or misaligned ev2=%+v (absentMsg=%s)", unEv2, absentMsg)
	}
	unEv3 := readAgentStreamLine(t, unscopedScanner, 5*time.Second)
	if unEv3.RoomID != roomRejoin || unEv3.ResourceID != afterRejoinMsg {
		t.Fatalf("unscoped ev3=%+v, want afterRejoinMsg=%s", unEv3, afterRejoinMsg)
	}

	// 3. P1-2 Case A: join roomPostJoinParent AFTER stream open, then disconnect
	// LISTEN, create a brand-new child thread and post a message while disconnected.
	// Reconnect reconcile MUST deliver the thread message!
	if status, body := putRoomMember(t, env, alice, roomPostJoinParent, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("join roomPostJoinParent status=%d body=%s", status, body)
	}
	// Drain the parent join room_notice first so the stream is synced cleanly.
	joinNoticeA := readAgentStreamLine(t, unscopedScanner, 3*time.Second)
	if joinNoticeA.RoomID != roomPostJoinParent || joinNoticeA.Status != "room_notice" {
		t.Fatalf("expected roomPostJoinParent join room_notice, got %+v", joinNoticeA)
	}

	reconnectsBefore = fetchListenerReconnects(t, readerServer.URL)
	terminateRealtimeListeners(t, pool)
	waitForListenerState(t, readerServer.URL, false, 2*time.Second)

	threadA := requestMessageThread(t, env, alice, roomPostJoinParent, postJoinRootMsg, "case-a-thread-"+suffix)
	if threadA.room.ID == "" {
		t.Fatalf("create Case A thread: status=%d body=%s", threadA.status, threadA.body)
	}
	caseAThreadMsg := createMessageWithID(t, env, alice, threadA.room.ID, "Case A thread reply", "case-a-reply-"+suffix)

	waitForListenerReconnectAtLeast(t, readerServer.URL, reconnectsBefore+1, 5*time.Second)
	caseAEv := readAgentStreamLine(t, unscopedScanner, 5*time.Second)
	if caseAEv.RoomID != threadA.room.ID || caseAEv.ResourceID != caseAThreadMsg {
		t.Fatalf("Case A expected threadA=%s msg=%s, got %+v", threadA.room.ID, caseAThreadMsg, caseAEv)
	}

	// 4. P1-2 Case B: agent was an initial member of roomAbsentThreadParent,
	// leaves, a child thread is created during absence with a private message,
	// then agent rejoins and a live message is posted in that thread.
	// Absent-period thread message MUST NEVER leak; live message MUST arrive.
	assertMemberRemovalSucceeds(t, env, alice, roomAbsentThreadParent, "actor_acme_official")
	threadB := requestMessageThread(t, env, alice, roomAbsentThreadParent, absentThreadRootMsg, "case-b-thread-"+suffix)
	if threadB.room.ID == "" {
		t.Fatalf("create Case B thread: status=%d body=%s", threadB.status, threadB.body)
	}
	caseBAbsentMsg := createMessageWithID(t, env, alice, threadB.room.ID, "Case B secret absent thread reply", "case-b-absent-"+suffix)

	if status, body := putRoomMember(t, env, alice, roomAbsentThreadParent, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("rejoin roomAbsentThreadParent status=%d body=%s", status, body)
	}
	caseBLiveMsg := createMessageWithID(t, env, alice, threadB.room.ID, "Case B post-rejoin live reply", "case-b-live-"+suffix)

	// Read until we observe caseBLiveMsg (skipping the parent rejoin room_notice);
	// fail immediately if caseBAbsentMsg ever appears.
	sawCaseBLive := false
	for i := 0; i < 4 && !sawCaseBLive; i++ {
		ev := readAgentStreamLine(t, unscopedScanner, 5*time.Second)
		if ev.ResourceID == caseBAbsentMsg {
			t.Fatalf("Case B leaked absent-period thread message: %+v", ev)
		}
		if ev.RoomID == threadB.room.ID && ev.ResourceID == caseBLiveMsg {
			sawCaseBLive = true
		}
	}
	if !sawCaseBLive {
		t.Fatalf("Case B did not deliver post-rejoin live thread message %s", caseBLiveMsg)
	}
}

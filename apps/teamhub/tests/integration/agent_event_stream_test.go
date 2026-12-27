package integration_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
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

func waitForListenerReconnectAtLeast(t *testing.T, readerApp *app.App, minReconnects uint64, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		status := readerApp.RealtimeListenerStatus()
		if status.Connected && status.Reconnects >= minReconnects {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("realtime Listener did not reach connected with reconnects >= %d (last=%+v)", minReconnects, readerApp.RealtimeListenerStatus())
}

// runWhileListenerDisconnected deterministically pauses readerApp's realtime
// Listener BEFORE it can reconnect, runs mutations while the Listener is
// guaranteed disconnected (so zero NOTIFY wakes can arrive), asserts the
// Listener remained disconnected with zero new notifications, and then releases
// reconnect so recovery happens strictly via PublishAll reconcile.
func runWhileListenerDisconnected(t *testing.T, pool *pgxpool.Pool, readerApp *app.App, mutations func()) {
	t.Helper()
	before := readerApp.RealtimeListenerStatus()
	if !before.Connected {
		t.Fatalf("expected realtime Listener connected before disconnect: %+v", before)
	}

	gateHit := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseFn := func() {
		releaseOnce.Do(func() {
			readerApp.SetRealtimeReconnectGate(nil)
			close(release)
		})
	}
	t.Cleanup(releaseFn)

	readerApp.SetRealtimeReconnectGate(func(ctx context.Context) {
		select {
		case gateHit <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-ctx.Done():
		}
	})

	terminateRealtimeListeners(t, pool)
	select {
	case <-gateHit:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for realtime Listener reconnect gate")
	}

	paused := readerApp.RealtimeListenerStatus()
	if paused.Connected || paused.Reconnects != before.Reconnects {
		t.Fatalf("Listener state unexpected at reconnect gate: before=%+v paused=%+v", before, paused)
	}

	mutations()

	during := readerApp.RealtimeListenerStatus()
	if during.Connected || during.Reconnects != paused.Reconnects || during.Notifications != paused.Notifications {
		t.Fatalf("Listener reconnected or received NOTIFY during mutations: paused=%+v during=%+v", paused, during)
	}

	releaseFn()
	waitForListenerReconnectAtLeast(t, readerApp, before.Reconnects+1, 5*time.Second)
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

	waitForListenerState(t, readerServer.URL, true, 2*time.Second)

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

	// 4. Deterministically hold Listener reconnect until reconciledMsgA commits
	// so delivery is guaranteed to come strictly via reconnect + PublishAll reconcile.
	var reconciledMsgA string
	runWhileListenerDisconnected(t, pool, readerApp, func() {
		reconciledMsgA = createMessageWithID(t, env, alice, roomA, fmt.Sprintf("reconciled message A %s", suffix), "agent-stream-rec-a-"+suffix)
	})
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

	// 2. Deterministically hold LISTEN disconnected across leave -> absent msg ->
	// rejoin -> post-rejoin msg so neither stream observes revocation locally.
	var absentMsg, afterRejoinMsg string
	runWhileListenerDisconnected(t, pool, readerApp, func() {
		assertMemberRemovalSucceeds(t, env, alice, roomRejoin, "actor_acme_official")
		absentMsg = createMessageWithID(t, env, alice, roomRejoin, "secret during absence", "rejoin-absent-"+suffix)
		if status, body := putRoomMember(t, env, alice, roomRejoin, "actor_acme_official", "member"); status != http.StatusOK {
			t.Fatalf("rejoin agent to roomRejoin status=%d body=%s", status, body)
		}
		afterRejoinMsg = createMessageWithID(t, env, alice, roomRejoin, "live after rejoin", "rejoin-live-"+suffix)
	})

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

	// 3. P1-2 Case A: join roomPostJoinParent AFTER stream open, then hold LISTEN
	// disconnected while creating a brand-new child thread + posting a message.
	// Reconnect reconcile MUST deliver the thread message!
	if status, body := putRoomMember(t, env, alice, roomPostJoinParent, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("join roomPostJoinParent status=%d body=%s", status, body)
	}
	joinNoticeA := readAgentStreamLine(t, unscopedScanner, 3*time.Second)
	if joinNoticeA.RoomID != roomPostJoinParent || joinNoticeA.Status != "room_notice" {
		t.Fatalf("expected roomPostJoinParent join room_notice, got %+v", joinNoticeA)
	}

	var threadAID, caseAThreadMsg string
	runWhileListenerDisconnected(t, pool, readerApp, func() {
		threadA := requestMessageThread(t, env, alice, roomPostJoinParent, postJoinRootMsg, "case-a-thread-"+suffix)
		if threadA.room.ID == "" {
			t.Fatalf("create Case A thread: status=%d body=%s", threadA.status, threadA.body)
		}
		threadAID = threadA.room.ID
		caseAThreadMsg = createMessageWithID(t, env, alice, threadAID, "Case A thread reply", "case-a-reply-"+suffix)
	})

	caseAEv := readAgentStreamLine(t, unscopedScanner, 5*time.Second)
	if caseAEv.RoomID != threadAID || caseAEv.ResourceID != caseAThreadMsg {
		t.Fatalf("Case A expected threadA=%s msg=%s, got %+v", threadAID, caseAThreadMsg, caseAEv)
	}

	// 4. P1-2 Case B: agent was an initial member of roomAbsentThreadParent,
	// leaves, a child thread is created during absence with a private message,
	// then agent rejoins and a live message is posted in that thread.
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

// TestAgentEventStreamConcurrentChildThreadTransactions exercises both exact
// PostgreSQL MVCC transaction_timestamp() clock inversions:
//   - Interleaving A (privacy leak test): Rejoin TX begins at t0 BEFORE the
//     absent-period child-thread message TX begins at t1 > t0, absent message
//     commits FIRST (occurred_at = t1 > joined_at = t0), Rejoin commits SECOND
//     -> absent message MUST NOT leak.
//   - Interleaving B (dropped message test): Post-rejoin child-thread message
//     TX begins at t0 BEFORE Rejoin TX begins at t1 > t0, Rejoin commits FIRST
//     (joined_at = t1 > occurred_at = t0), message commits SECOND -> valid
//     post-rejoin message MUST be delivered.
func TestAgentEventStreamConcurrentChildThreadTransactions(t *testing.T) {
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

	// Setup Room A + Thread A for Interleaving A (rejoin TX starts BEFORE absent msg TX, commits AFTER).
	roomA := createPrivateRoom(t, env, alice, "Interleaving A "+suffix, "interleaving-a-"+suffix)
	rootA := createMessageWithID(t, env, alice, roomA, "root A", "il-a-root-"+suffix)
	threadA := requestMessageThread(t, env, alice, roomA, rootA, "il-a-thread-"+suffix)
	if threadA.room.ID == "" {
		t.Fatalf("create threadA: %d %s", threadA.status, threadA.body)
	}

	// Setup Room B + Thread B for Interleaving B (post-rejoin msg TX starts BEFORE rejoin TX, commits AFTER).
	roomB := createPrivateRoom(t, env, alice, "Interleaving B "+suffix, "interleaving-b-"+suffix)
	rootB := createMessageWithID(t, env, alice, roomB, "root B", "il-b-root-"+suffix)
	threadB := requestMessageThread(t, env, alice, roomB, rootB, "il-b-thread-"+suffix)
	if threadB.room.ID == "" {
		t.Fatalf("create threadB: %d %s", threadB.status, threadB.body)
	}

	issued, err := agentcredential.New(pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "events-stream-concurrent-tx")
	if err != nil {
		t.Fatal(err)
	}
	waitForListenerState(t, readerServer.URL, true, 2*time.Second)

	streamCtx, cancelStream := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancelStream()
	req, err := http.NewRequestWithContext(
		streamCtx,
		http.MethodGet,
		readerServer.URL+"/api/agent/v1/events/stream?types=message.created&max_events=2&timeout_seconds=15&heartbeat_seconds=30",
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
		t.Fatalf("stream status=%d, want 200", resp.StatusCode)
	}
	scanner := bufio.NewScanner(resp.Body)
	if hb := readAgentStreamLine(t, scanner, 2*time.Second); hb.Type != "heartbeat" {
		t.Fatalf("expected initial heartbeat, got %+v", hb)
	}

	// --- Interleaving A: Rejoin TX starts at t0, absent msg commits at t1 > t0, Rejoin commits SECOND ---
	txRejoinA, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer txRejoinA.Rollback(t.Context())
	var rejoinTxStart time.Time
	if err := txRejoinA.QueryRow(t.Context(), `SELECT now()`).Scan(&rejoinTxStart); err != nil {
		t.Fatal(err)
	}
	// Ensure PostgreSQL transaction_timestamp() strictly advances before absentMsgA starts.
	time.Sleep(5 * time.Millisecond)

	absentMsgA := createMessageWithID(t, env, alice, threadA.room.ID, "absent thread msg A", "il-a-absent-"+suffix)

	// Now txRejoinA inserts room_members (joined_at = now() = rejoinTxStart < absentMsgA.occurred_at!).
	if _, err := txRejoinA.Exec(t.Context(), `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, 'tenant_acme', 'actor_acme_official', 'member', 'actor_acme_alice')`,
		roomA,
	); err != nil {
		t.Fatal(err)
	}
	if err := txRejoinA.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Prove the exact Interleaving A clock inversion happened in PostgreSQL!
	var joinedAtA, absentOccurredAtA time.Time
	if err := pool.QueryRow(t.Context(), `SELECT joined_at FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_official'`, roomA).Scan(&joinedAtA); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(t.Context(), `SELECT occurred_at FROM room_events WHERE room_id=$1 AND resource_id=$2`, threadA.room.ID, absentMsgA).Scan(&absentOccurredAtA); err != nil {
		t.Fatal(err)
	}
	if !joinedAtA.Before(absentOccurredAtA) {
		t.Fatalf("expected Interleaving A clock inversion joined_at (%s) < occurred_at (%s)", joinedAtA, absentOccurredAtA)
	}

	// Post live post-rejoin message in threadA: stream MUST deliver liveMsgA and NEVER absentMsgA.
	liveMsgA := createMessageWithID(t, env, alice, threadA.room.ID, "live thread msg A", "il-a-live-"+suffix)
	ev1 := readAgentStreamLine(t, scanner, 5*time.Second)
	if ev1.RoomID != threadA.room.ID || ev1.ResourceID != liveMsgA || ev1.Seq != 1 {
		t.Fatalf("Interleaving A got ev1=%+v, want threadA liveMsgA=%s (absentMsgA=%s must NEVER leak)", ev1, liveMsgA, absentMsgA)
	}

	// --- Interleaving B: Post-rejoin msg TX starts at t0, Rejoin commits at t1 > t0, msg commits SECOND ---
	txMsgB, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer txMsgB.Rollback(t.Context())
	var msgBTxStart time.Time
	if err := txMsgB.QueryRow(t.Context(), `SELECT now()`).Scan(&msgBTxStart); err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)

	// Rejoin commits FIRST with joined_at = t1 > t0 (snapshotting threadB floor = 1).
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, 'tenant_acme', 'actor_acme_official', 'member', 'actor_acme_alice')`,
		roomB,
	); err != nil {
		t.Fatal(err)
	}

	// Now txMsgB allocates room_seq and commits message.created in threadB with occurred_at = t0 < joined_at (t1)!
	var seqB int64
	if err := txMsgB.QueryRow(t.Context(), `UPDATE rooms SET next_room_seq = next_room_seq + 1 WHERE id = $1 RETURNING next_room_seq`, threadB.room.ID).Scan(&seqB); err != nil {
		t.Fatal(err)
	}
	postRejoinMsgB := "msg_ilb_" + suffix
	eventIDB := "ev_ilb_" + suffix
	payloadB, _ := json.Marshal(map[string]any{
		"kind": "message.created",
		"message": map[string]any{
			"id":           postRejoinMsgB,
			"room_id":      threadB.room.ID,
			"raw_message":  "post-rejoin msg B with older tx start",
			"message_kind": "conversation",
		},
	})
	if _, err := txMsgB.Exec(t.Context(), `
		INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload)
		VALUES ($1, 'tenant_acme', $2, $3, 'message.created', 'actor_acme_alice', $4, $5::jsonb)`,
		eventIDB, threadB.room.ID, seqB, postRejoinMsgB, string(payloadB),
	); err != nil {
		t.Fatal(err)
	}
	if err := txMsgB.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Prove the exact Interleaving B clock inversion happened in PostgreSQL!
	var joinedAtB, msgBOccurredAt time.Time
	if err := pool.QueryRow(t.Context(), `SELECT joined_at FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_official'`, roomB).Scan(&joinedAtB); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(t.Context(), `SELECT occurred_at FROM room_events WHERE room_id=$1 AND resource_id=$2`, threadB.room.ID, postRejoinMsgB).Scan(&msgBOccurredAt); err != nil {
		t.Fatal(err)
	}
	if !msgBOccurredAt.Before(joinedAtB) {
		t.Fatalf("expected Interleaving B clock inversion occurred_at (%s) < joined_at (%s)", msgBOccurredAt, joinedAtB)
	}

	// Stream MUST deliver postRejoinMsgB (seq=2) despite occurred_at < joined_at!
	ev2 := readAgentStreamLine(t, scanner, 5*time.Second)
	if ev2.RoomID != threadB.room.ID || ev2.ResourceID != postRejoinMsgB || ev2.Seq != 2 {
		t.Fatalf("Interleaving B got ev2=%+v, want threadB postRejoinMsgB=%s seq=2 (valid post-rejoin msg must NOT be dropped)", ev2, postRejoinMsgB)
	}
	if scanner.Scan() {
		t.Fatalf("unexpected extra NDJSON line after max_events=2: %q", scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scanner error: %v", err)
	}
}

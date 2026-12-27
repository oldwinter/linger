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
	// roomA is missed by NOTIFY and must be recovered via PublishAll reconcile.
	terminateRealtimeListeners(t, pool)
	waitForListenerState(t, readerServer.URL, false, 2*time.Second)
	reconciledMsgA := createMessageWithID(t, env, alice, roomA, fmt.Sprintf("reconciled message A %s", suffix), "agent-stream-rec-a-"+suffix)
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
	waitForListenerState(t, readerServer.URL, true, 2*time.Second)
}

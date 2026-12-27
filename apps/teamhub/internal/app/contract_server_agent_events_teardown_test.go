package app

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

type deadlineRecordingWriter struct {
	*httptest.ResponseRecorder
	lastDeadline time.Time
	deadlineSets int
}

func (w *deadlineRecordingWriter) SetWriteDeadline(deadline time.Time) error {
	w.lastDeadline = deadline
	w.deadlineSets++
	return nil
}

func TestSSEWriterPrepareWriteUntilBoundsAndPreservesSocketHealth(t *testing.T) {
	t.Parallel()

	t.Run("expired hard deadline returns false without latching failed", func(t *testing.T) {
		t.Parallel()

		rec := &deadlineRecordingWriter{ResponseRecorder: httptest.NewRecorder()}
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream", nil)

		a := &App{}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter returned false")
		}
		defer w.Close()

		if w.writeLineUntil([]byte("{\"seq\":0,\"type\":\"heartbeat\"}\n"), time.Now().Add(-time.Millisecond)) {
			t.Fatal("expected writeLineUntil to return false for expired hardDeadline")
		}
		if w.failed {
			t.Fatal("expired hardDeadline must not set sseWriter.failed=true")
		}
		if rec.deadlineSets != 0 || rec.Body.Len() != 0 {
			t.Fatalf("expired hardDeadline must not touch socket or write bytes (sets=%d body=%d)", rec.deadlineSets, rec.Body.Len())
		}
	})

	t.Run("imminent hard deadline keeps shutdownFlushTimeout floor while respecting writeTimeout", func(t *testing.T) {
		t.Parallel()

		rec := &deadlineRecordingWriter{ResponseRecorder: httptest.NewRecorder()}
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream", nil)

		a := &App{}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter returned false")
		}
		defer w.Close()

		before := time.Now()
		if !w.prepareWriteUntil(before.Add(time.Millisecond)) {
			t.Fatal("expected prepareWriteUntil to succeed before hardDeadline")
		}
		minExpected := before.Add(sseShutdownFlushTimeout - 50*time.Millisecond)
		if rec.lastDeadline.Before(minExpected) {
			t.Fatalf("socket write deadline=%s fell below shutdownFlushTimeout floor (%s)", rec.lastDeadline, minExpected)
		}

		// A longer hardDeadline shorter than defaultSSEWriteTimeout (10s) still
		// bounds stalled writes tightly to hardDeadline.
		bounded := time.Now().Add(2 * time.Second)
		if !w.prepareWriteUntil(bounded) {
			t.Fatal("expected prepareWriteUntil to succeed for 2s hardDeadline")
		}
		if !rec.lastDeadline.Equal(bounded) {
			t.Fatalf("socket write deadline=%s, want exact bounded hardDeadline=%s", rec.lastDeadline, bounded)
		}

		// When writeTimeout is smaller than sseShutdownFlushTimeout, writeTimeout
		// remains the upper bound.
		aShort := &App{sseWriteTimeoutOverride: 120 * time.Millisecond}
		wShort, ok := aShort.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter(short) returned false")
		}
		defer wShort.Close()

		beforeShort := time.Now()
		if !wShort.prepareWriteUntil(beforeShort.Add(time.Millisecond)) {
			t.Fatal("expected prepareWriteUntil(short) to succeed")
		}
		maxExpected := time.Now().Add(120*time.Millisecond + 25*time.Millisecond)
		if rec.lastDeadline.After(maxExpected) {
			t.Fatalf("short writeTimeout exceeded: got=%s max=%s", rec.lastDeadline, maxExpected)
		}
	})
}

func TestSSEWriterExpiredAndImminentHardDeadlinePreserveCleanChunkedEOF(t *testing.T) {
	t.Parallel()

	t.Run("expired hard deadline preserves clean chunked EOF on real HTTP transport", func(t *testing.T) {
		t.Parallel()

		a := &App{}
		var writerFailed atomic.Bool
		handlerDone := make(chan struct{})
		router := gin.New()
		router.GET("/stream", func(c *gin.Context) {
			defer close(handlerDone)
			w, ok := a.newSSEWriter(c)
			if !ok {
				c.Status(http.StatusInternalServerError)
				return
			}
			defer func() {
				writerFailed.Store(w.failed)
				w.Close()
			}()

			c.Header("Content-Type", "application/x-ndjson")
			c.Status(http.StatusOK)

			if !w.writeLineUntil([]byte("{\"seq\":0,\"type\":\"heartbeat\"}\n"), time.Now().Add(time.Second)) {
				return
			}
			if w.writeLineUntil([]byte("{\"seq\":1,\"type\":\"late\"}\n"), time.Now().Add(-time.Millisecond)) {
				t.Errorf("expected writeLineUntil to reject already-expired hardDeadline")
			}
		})

		srv := httptest.NewServer(router)
		defer srv.Close()

		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/stream", nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		var lines []string
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			lines = append(lines, scanner.Text())
		}
		if err := scanner.Err(); err != nil {
			t.Fatalf("expected clean chunked EOF after expired hardDeadline, got scanner error: %v", err)
		}
		<-handlerDone
		if len(lines) != 1 || lines[0] != `{"seq":0,"type":"heartbeat"}` {
			t.Fatalf("unexpected lines=%v", lines)
		}
		if writerFailed.Load() {
			t.Fatalf("expired hardDeadline must not set sseWriter.failed=true")
		}
	})

	t.Run("imminent hard deadline preserves clean chunked EOF under repeated requests", func(t *testing.T) {
		t.Parallel()

		a := &App{}
		router := gin.New()
		router.GET("/stream", func(c *gin.Context) {
			w, ok := a.newSSEWriter(c)
			if !ok {
				c.Status(http.StatusInternalServerError)
				return
			}
			defer w.Close()

			c.Header("Content-Type", "application/x-ndjson")
			c.Status(http.StatusOK)

			_ = w.writeLineUntil([]byte("{\"seq\":0,\"type\":\"heartbeat\"}\n"), time.Now().Add(time.Nanosecond))
		})

		srv := httptest.NewServer(router)
		defer srv.Close()

		for i := range 20 {
			req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/stream", nil)
			if err != nil {
				t.Fatal(err)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("iter %d: request failed: %v", i, err)
			}
			scanner := bufio.NewScanner(resp.Body)
			for scanner.Scan() {
			}
			scanErr := scanner.Err()
			_ = resp.Body.Close()
			if scanErr != nil {
				t.Fatalf("iter %d: imminent hardDeadline truncated chunked response: %v", i, scanErr)
			}
		}
	})
}

func TestStreamAgentEventsHeartbeatCoincidingWithTimeoutExitsCleanly(t *testing.T) {
	t.Parallel()

	broker := realtime.NewBroker(16)
	reader := newStubAgentEventStreamReader()
	reader.allow("tenant_1", "actor_agent_1", "room_1")

	a := &App{
		broker:                            broker,
		agentEventStreamReader:            reader,
		agentEventStreamHeartbeatOverride: 10 * time.Millisecond,
		agentEventStreamTimeoutOverride:   20 * time.Millisecond,
		agentAuth: funcAgentAuthorizer(func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
			return agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
				PolicyMode: agentcredential.PolicyModeDefault,
			}, nil
		}),
	}
	srv := httptest.NewServer(newAgentAPIContractEngineWithTarget(a))
	defer srv.Close()

	for i := range 10 {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
			srv.URL+"/api/agent/v1/events/stream?room_id=room_1&timeout_seconds=1&heartbeat_seconds=1", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer th_agent_events_owner_123456")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("iter %d: do: %v", i, err)
		}
		items := readNDJSONItems(t, resp)
		_ = resp.Body.Close()
		if len(items) == 0 || items[0].Type != agentEventTypeHeartbeat {
			t.Fatalf("iter %d: expected initial heartbeat, got %+v", i, items)
		}
	}
}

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

func TestSSEWriterCloseAfterCommittedWritePreservesCleanChunkedEOF(t *testing.T) {
	t.Parallel()

	t.Run("healthy committed stream whose Close runs past lastHardDeadline flushes clean chunked EOF", func(t *testing.T) {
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
				writerFailed.Store(w.isFailed())
				w.Close()
			}()

			c.Header("Content-Type", "application/x-ndjson")
			c.Status(http.StatusOK)

			if !w.writeLineUntil([]byte("{\"seq\":0,\"type\":\"heartbeat\"}\n"), time.Now().Add(time.Second)) {
				t.Errorf("expected initial writeLineUntil before hardDeadline to succeed")
				return
			}
			// Simulate scheduler/GC preemption pushing handler teardown past
			// hardDeadline after the initial chunk was already flushed cleanly.
			if w.writeLineUntil([]byte("{\"seq\":1,\"type\":\"late\"}\n"), time.Now().Add(-time.Millisecond)) {
				t.Errorf("expected writeLineUntil past hardDeadline to decline cleanly")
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
			t.Fatalf("expected clean chunked EOF even when Close runs past lastHardDeadline, got scanner error: %v", err)
		}
		<-handlerDone
		if len(lines) != 1 || lines[0] != `{"seq":0,"type":"heartbeat"}` {
			t.Fatalf("unexpected lines=%v", lines)
		}
		if writerFailed.Load() {
			t.Fatalf("expected sseWriter.isFailed() == false on normal timeout teardown")
		}
	})

	t.Run("healthy committed stream whose real TCP write deadline expired flushes clean chunked EOF", func(t *testing.T) {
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
				writerFailed.Store(w.isFailed())
				w.Close()
			}()

			c.Header("Content-Type", "application/x-ndjson")
			c.Status(http.StatusOK)

			deadline := time.Now().Add(150 * time.Millisecond)
			if !w.writeLineUntil([]byte("{\"seq\":0,\"type\":\"heartbeat\"}\n"), deadline) {
				t.Errorf("expected initial writeLineUntil before 150ms deadline to succeed")
				return
			}
			// Let the real TCP socket's write deadline timer fire in netpoll
			// before exiting through Close().
			if rem := time.Until(deadline) + 25*time.Millisecond; rem > 0 {
				time.Sleep(rem)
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
			t.Fatalf("expected clean chunked EOF after real TCP write deadline expired, got scanner error: %v", err)
		}
		<-handlerDone
		if len(lines) != 1 || lines[0] != `{"seq":0,"type":"heartbeat"}` {
			t.Fatalf("unexpected lines=%v", lines)
		}
		if writerFailed.Load() {
			t.Fatalf("expected sseWriter.isFailed() == false on normal timeout teardown")
		}
	})

	t.Run("canceled client request does not extend Close past lastHardDeadline", func(t *testing.T) {
		t.Parallel()

		rw := newPropSSEResponseWriter()
		c, _ := gin.CreateTestContext(rw)
		reqCtx, cancel := context.WithCancel(t.Context())
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/events/stream", nil).WithContext(reqCtx)

		a := &App{sseWriteTimeoutOverride: 10 * time.Second}
		w, ok := a.newSSEWriter(c)
		if !ok {
			t.Fatal("newSSEWriter failed")
		}

		if !w.writeLineUntil([]byte("{\"seq\":0,\"type\":\"heartbeat\"}\n"), time.Now().Add(time.Second)) {
			t.Fatal("initial writeLineUntil failed")
		}
		expiredHardDeadline := time.Now().Add(-time.Millisecond)
		if w.writeLineUntil([]byte("{\"seq\":1,\"type\":\"late\"}\n"), expiredHardDeadline) {
			t.Fatal("expired writeLineUntil unexpectedly succeeded")
		}
		cancel()
		w.Close()

		rw.mu.Lock()
		closeDeadline := rw.deadlines[len(rw.deadlines)-1]
		rw.mu.Unlock()
		if closeDeadline.After(expiredHardDeadline) {
			t.Fatalf("Close extended past expiredHardDeadline on canceled request: close=%s hard=%s", closeDeadline, expiredHardDeadline)
		}
	})
}

func TestStreamAgentEventsHeartbeatCoincidingWithTimeoutExitsCleanly(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		heartbeat time.Duration
		timeout   time.Duration
	}{
		{
			name:      "production 4x ratio (15ms heartbeat / 60ms timeout)",
			heartbeat: 15 * time.Millisecond,
			timeout:   60 * time.Millisecond,
		},
		{
			name:      "periodic heartbeat coincides with streamWorkDeadline (25ms / 60ms)",
			heartbeat: 25 * time.Millisecond,
			timeout:   60 * time.Millisecond,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			broker := realtime.NewBroker(16)
			reader := newStubAgentEventStreamReader()
			reader.allow("tenant_1", "actor_agent_1", "room_1")

			a := &App{
				broker:                            broker,
				agentEventStreamReader:            reader,
				agentEventStreamHeartbeatOverride: tc.heartbeat,
				agentEventStreamTimeoutOverride:   tc.timeout,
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

			for i := range 5 {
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
		})
	}
}

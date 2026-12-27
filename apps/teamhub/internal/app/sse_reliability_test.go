package app

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// blockingDetectConn wraps an accepted net.Conn so tests can deterministically
// observe when the kernel TCP send buffer is full and an HTTP handler Write is
// actively blocked inside the OS socket write.
type blockingDetectConn struct {
	net.Conn
	mu         sync.Mutex
	inWrite    bool
	writeStart time.Time
}

func (c *blockingDetectConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	c.inWrite = true
	c.writeStart = time.Now()
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.inWrite = false
		c.mu.Unlock()
	}()
	return c.Conn.Write(p)
}

func (c *blockingDetectConn) waitUntilBlocked(t *testing.T, blockedFor, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		blocked := c.inWrite && time.Since(c.writeStart) >= blockedFor
		c.mu.Unlock()
		if blocked {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("server Write did not block for %s within %s", blockedFor, timeout)
}

// stalledWriteConn wraps a real accepted TCP connection. Before armStall is
// called, writes pass through to the underlying socket so HTTP response headers
// and the initial SSE handshake flush normally. Once armed, Write simulates a
// full kernel send buffer by blocking until SetWriteDeadline expires (or Close
// is called) and returning os.ErrDeadlineExceeded, proving that sseWriter sets
// and surfaces the real net/http ResponseController deadline without racing
// OS-dependent loopback TCP buffer sizes or broker overflow.
type stalledWriteConn struct {
	net.Conn
	mu             sync.Mutex
	stalled        bool
	writeDeadline  time.Time
	deadlineUpdate chan struct{}
	closed         chan struct{}
	closeOnce      sync.Once
	timeoutCount   atomic.Int32
}

func newStalledWriteConn(conn net.Conn) *stalledWriteConn {
	return &stalledWriteConn{
		Conn:           conn,
		deadlineUpdate: make(chan struct{}, 1),
		closed:         make(chan struct{}),
	}
}

func (c *stalledWriteConn) armStall() {
	c.mu.Lock()
	c.stalled = true
	c.mu.Unlock()
}

func (c *stalledWriteConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.writeDeadline = t
	c.mu.Unlock()
	select {
	case c.deadlineUpdate <- struct{}{}:
	default:
	}
	return c.Conn.SetWriteDeadline(t)
}

func (c *stalledWriteConn) SetDeadline(t time.Time) error {
	c.mu.Lock()
	c.writeDeadline = t
	c.mu.Unlock()
	select {
	case c.deadlineUpdate <- struct{}{}:
	default:
	}
	return c.Conn.SetDeadline(t)
}

func (c *stalledWriteConn) Close() error {
	c.closeOnce.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

func (c *stalledWriteConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	stalled := c.stalled
	c.mu.Unlock()
	if !stalled {
		return c.Conn.Write(p)
	}
	for {
		c.mu.Lock()
		deadline := c.writeDeadline
		c.mu.Unlock()

		if !deadline.IsZero() {
			wait := time.Until(deadline)
			if wait <= 0 {
				c.timeoutCount.Add(1)
				return 0, &net.OpError{Op: "write", Net: "tcp", Err: os.ErrDeadlineExceeded}
			}
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
				c.timeoutCount.Add(1)
				return 0, &net.OpError{Op: "write", Net: "tcp", Err: os.ErrDeadlineExceeded}
			case <-c.deadlineUpdate:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
			case <-c.closed:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				return 0, net.ErrClosed
			}
		} else {
			select {
			case <-c.deadlineUpdate:
			case <-c.closed:
				return 0, net.ErrClosed
			}
		}
	}
}

// stalledWriteListener wraps accepted connections in stalledWriteConn and
// reports each accepted server connection to onAccept.
type stalledWriteListener struct {
	net.Listener
	onAccept func(*stalledWriteConn)
}

func (l *stalledWriteListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	wrapped := newStalledWriteConn(conn)
	if l.onAccept != nil {
		l.onAccept(wrapped)
	}
	return wrapped, nil
}

// smallBufferListener shrinks TCP send buffers on accepted sockets so
// stalled-client tests fill the kernel send buffer quickly and deterministically
// across macOS and Linux.
type smallBufferListener struct {
	net.Listener
	sendBufBytes int
	onAccept     func(*blockingDetectConn)
}

func (l *smallBufferListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetWriteBuffer(l.sendBufBytes)
	}
	if l.onAccept != nil {
		wrapped := &blockingDetectConn{Conn: conn}
		l.onAccept(wrapped)
		return wrapped, nil
	}
	return conn, nil
}

func readRawHTTPHeaders(t *testing.T, conn net.Conn) string {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	var header strings.Builder
	buf := make([]byte, 1)
	for {
		n, err := conn.Read(buf)
		if err != nil {
			t.Fatalf("read HTTP headers: %v (partial=%q)", err, header.String())
		}
		if n > 0 {
			header.WriteByte(buf[0])
			if strings.HasSuffix(header.String(), "\r\n\r\n") {
				return header.String()
			}
		}
	}
}

func testPrincipal(accountID, tenantID, actorID, tokenSeed string, expiresAt time.Time) principal {
	digest := sha256.Sum256([]byte(tokenSeed))
	return principal{
		Session: store.GetActiveSessionRow{
			ID:               "sess_" + tokenSeed,
			AccountID:        accountID,
			ExpiresAt:        pgtype.Timestamptz{Time: expiresAt, Valid: true},
			HumanActorID:     actorID,
			HumanTenantID:    tenantID,
			HumanDisplayName: accountID,
		},
		Token: digest[:],
	}
}

func TestSSEWriteDeadlineExitsAndShutdownSucceedsOnStalledClient(t *testing.T) {
	t.Parallel()
	const writeTimeout = 150 * time.Millisecond

	cases := []struct {
		name  string
		setup func(t *testing.T, application *App, engine *gin.Engine, handlerDone chan struct{}) (path string, pump func(stop <-chan struct{}))
	}{
		{
			name: "human_events",
			setup: func(t *testing.T, application *App, engine *gin.Engine, handlerDone chan struct{}) (string, func(<-chan struct{})) {
				p := testPrincipal("acct_a", "tenant_a", "actor_a", "tok_stalled_human", time.Now().Add(time.Hour))
				application.streamSessionChecker = func(context.Context, []byte) (store.GetActiveSessionRow, error) {
					return p.Session, nil
				}
				engine.GET("/v0/events", func(c *gin.Context) {
					defer close(handlerDone)
					c.Set(principalKey, p)
					c.Set(contractParamsKey, httpapi.StreamEventsParams{})
					application.streamEvents(c)
				})
				return "/v0/events", func(stop <-chan struct{}) {
					ticker := time.NewTicker(10 * time.Millisecond)
					defer ticker.Stop()
					for i := 0; ; i++ {
						application.broker.Publish(realtime.Event{
							Topic:      "tenant:tenant_a",
							Kind:       "invalidate.document",
							ResourceID: fmt.Sprintf("doc_%d", i),
						})
						select {
						case <-stop:
							return
						case <-ticker.C:
						}
					}
				}
			},
		},
		{
			name: "agent_wakes",
			setup: func(t *testing.T, application *App, engine *gin.Engine, handlerDone chan struct{}) (string, func(<-chan struct{})) {
				engine.GET("/v0/agent-runtime/wakes", func(c *gin.Context) {
					defer close(handlerDone)
					application.streamAgentWakes(c)
				})
				return "/v0/agent-runtime/wakes", func(stop <-chan struct{}) {
					ticker := time.NewTicker(10 * time.Millisecond)
					defer ticker.Stop()
					for i := 0; ; i++ {
						application.broker.Publish(realtime.Event{
							Topic:      realtime.AgentInboxWakeTopic,
							Kind:       realtime.RunQueuedKind,
							ContextKey: fmt.Sprintf("ctx_%d", i),
						})
						select {
						case <-stop:
							return
						case <-ticker.C:
						}
					}
				}
			},
		},
		{
			name: "voice_live_task_events",
			setup: func(t *testing.T, application *App, engine *gin.Engine, handlerDone chan struct{}) (string, func(<-chan struct{})) {
				application.liveReplyRoomGetter = func(context.Context, string) (string, error) {
					return "room_voice_stalled", nil
				}
				engine.GET("/voice/:voiceSessionId/live-events", func(c *gin.Context) {
					defer close(handlerDone)
					application.streamVoiceLiveTaskEvents(c)
				})
				return "/voice/vs_1/live-events", func(stop <-chan struct{}) {
					// Pace publishes well below broker queue capacity (64) so
					// the stalled TCP write deadline—never broker overflow—
					// terminates the stream.
					ticker := time.NewTicker(10 * time.Millisecond)
					defer ticker.Stop()
					for {
						application.broker.Publish(realtime.Event{
							Topic:      "voicetasks:room_voice_stalled",
							Kind:       "voice.tasks.changed",
							ResourceID: "task_1",
						})
						select {
						case <-stop:
							return
						case <-ticker.C:
						}
					}
				}
			},
		},
		{
			name: "system_telemetry",
			setup: func(t *testing.T, application *App, engine *gin.Engine, handlerDone chan struct{}) (string, func(<-chan struct{})) {
				now := time.Now().UTC()
				p := testPrincipal("acct_tel", "tenant_tel", "actor_tel", "tok_stalled_tel", time.Now().Add(time.Hour))
				application.streamSessionChecker = func(context.Context, []byte) (store.GetActiveSessionRow, error) {
					return p.Session, nil
				}
				application.localComputerGetter = func(context.Context, string) (agentruntimestate.LocalComputer, error) {
					return agentruntimestate.LocalComputer{
						ComputerID:  "comp_1",
						DisplayName: "Mac Studio",
						Status:      "online",
						LastSeenAt:  &now,
						Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_tel", OwnerActorID: "actor_tel"},
					}, nil
				}
				models := []nodeservicesinternal.SystemTelemetryLoadedModel{
					{Id: "model-00", Name: "model-00"},
				}
				application.localComputers = &fakeSystemTelemetryManagement{
					snapshot: nodeservicesinternal.SystemTelemetrySnapshot{
						ObservedAt: now,
						Hardware: nodeservicesinternal.SystemTelemetryHardware{
							Architecture: nodeservicesinternal.SystemTelemetryArchitectureUma,
							Platform:     nodeservicesinternal.SystemTelemetryPlatformDarwin,
							Arch:         nodeservicesinternal.SystemTelemetryArchArm64,
							Hostname:     "mac-studio",
							ChipName:     "Apple M4",
							OsLabel:      "macOS",
							Cpu:          nodeservicesinternal.SystemTelemetryCpu{TotalCores: 16, Clusters: []nodeservicesinternal.SystemTelemetryCpuCluster{}},
							Bandwidth:    nodeservicesinternal.SystemTelemetryBandwidth{Source: nodeservicesinternal.SystemTelemetryBandwidthSourceUnavailable},
						},
						Inference: nodeservicesinternal.SystemTelemetryInference{
							LoadedModels: models,
							Slots:        []nodeservicesinternal.SystemTelemetrySlot{},
							Requests:     []nodeservicesinternal.SystemTelemetryRequest{},
							Bottleneck: nodeservicesinternal.SystemTelemetryBottleneck{
								Kind:       nodeservicesinternal.SystemTelemetryBottleneckIdle,
								Severity:   nodeservicesinternal.SystemTelemetryBottleneckSeverityInfo,
								ReasonCode: "idle",
							},
						},
					},
				}
				application.systemTelemetryIntervalOverride = 5 * time.Millisecond
				engine.GET("/v0/tenants/:tenantId/computers/:computerId/system-telemetry/stream", func(c *gin.Context) {
					defer close(handlerDone)
					c.Set(principalKey, p)
					application.streamLocalComputerSystemTelemetry(c)
				})
				return "/v0/tenants/tenant_tel/computers/comp_1/system-telemetry/stream", func(stop <-chan struct{}) {
					<-stop
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			streamsDone, stopStreams := context.WithCancel(context.Background())
			defer stopStreams()
			broker := realtime.NewBroker(64)
			application := &App{
				logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
				broker:                  broker,
				streamsDone:             streamsDone,
				stopStreams:             stopStreams,
				sseWriteTimeoutOverride: writeTimeout,
				cfg: config.ForTest(func(c *config.Config) {
					c.SSEHeartbeatInterval = time.Hour
				}),
			}
			broker.SetRoomTenantLookup(application.roomTenants.Lookup)

			engine := gin.New()
			handlerDone := make(chan struct{})
			path, pump := tc.setup(t, application, engine, handlerDone)

			rawListener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatalf("listen: %v", err)
			}
			acceptedCh := make(chan *stalledWriteConn, 1)
			listener := &stalledWriteListener{
				Listener: rawListener,
				onAccept: func(conn *stalledWriteConn) {
					select {
					case acceptedCh <- conn:
					default:
					}
				},
			}
			server := &http.Server{Handler: compressResponses(engine)}
			serveErr := make(chan error, 1)
			go func() { serveErr <- server.Serve(listener) }()
			defer func() {
				_ = server.Close()
				<-serveErr
			}()

			// Connect raw TCP client, read HTTP response headers only, then
			// stall all subsequent server socket writes until their deadline
			// expires while keeping the client TCP socket open.
			conn, err := net.DialTimeout("tcp", listener.Addr().String(), 2*time.Second)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer func() { _ = conn.Close() }()
			reqText := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nAccept-Encoding: gzip\r\nConnection: keep-alive\r\n\r\n", path, listener.Addr().String())
			if _, err := io.WriteString(conn, reqText); err != nil {
				t.Fatalf("write request: %v", err)
			}
			headers := readRawHTTPHeaders(t, conn)
			if !strings.HasPrefix(headers, "HTTP/1.1 200 OK") {
				t.Fatalf("unexpected HTTP headers: %q", headers)
			}
			serverConn := <-acceptedCh
			serverConn.armStall()

			stopPump := make(chan struct{})
			pumpDone := make(chan struct{})
			go func() {
				defer close(pumpDone)
				pump(stopPump)
			}()

			start := time.Now()
			select {
			case <-handlerDone:
			case <-time.After(5 * time.Second):
				close(stopPump)
				<-pumpDone
				t.Fatalf("SSE handler %s hung on stalled TCP client instead of honoring %s write deadline", tc.name, writeTimeout)
			}
			elapsed := time.Since(start)
			close(stopPump)
			<-pumpDone

			if timeouts := serverConn.timeoutCount.Load(); timeouts < 1 {
				t.Fatalf("SSE handler %s exited without hitting net.Conn write deadline (timeouts=%d, elapsed=%s)", tc.name, timeouts, elapsed)
			}
			if elapsed < writeTimeout/2 {
				t.Fatalf("SSE handler %s exited too early (%s < %s), expected write deadline to fire", tc.name, elapsed, writeTimeout/2)
			}

			// Graceful server.Shutdown must complete quickly even while the
			// stalled TCP client keeps its socket open.
			application.StopStreams()
			shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancelShutdown()
			if err := server.Shutdown(shutdownCtx); err != nil {
				t.Fatalf("server.Shutdown failed after stalled SSE client exited: %v", err)
			}
		})
	}
}

func TestSSEStopStreamsAbortsBlockedWritePromptly(t *testing.T) {
	t.Parallel()
	// Long per-write timeout (5s): StopStreams must tighten the deadline and
	// unblock the stalled write well before 5s.
	const writeTimeout = 5 * time.Second
	streamsDone, stopStreams := context.WithCancel(context.Background())
	defer stopStreams()

	broker := realtime.NewBroker(64)
	application := &App{
		logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker:                  broker,
		streamsDone:             streamsDone,
		stopStreams:             stopStreams,
		sseWriteTimeoutOverride: writeTimeout,
		cfg: config.ForTest(func(c *config.Config) {
			c.SSEHeartbeatInterval = time.Hour
		}),
	}

	engine := gin.New()
	handlerDone := make(chan struct{})
	engine.GET("/v0/agent-runtime/wakes", func(c *gin.Context) {
		defer close(handlerDone)
		application.streamAgentWakes(c)
	})

	rawListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	acceptedCh := make(chan *blockingDetectConn, 1)
	listener := &smallBufferListener{
		Listener:     rawListener,
		sendBufBytes: 4096,
		onAccept: func(conn *blockingDetectConn) {
			select {
			case acceptedCh <- conn:
			default:
			}
		},
	}
	server := &http.Server{Handler: compressResponses(engine)}
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(listener) }()
	defer func() {
		_ = server.Close()
		<-serveErr
	}()

	conn, err := net.DialTimeout("tcp", listener.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.Close() }()
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetReadBuffer(4096)
	}
	reqText := fmt.Sprintf("GET /v0/agent-runtime/wakes HTTP/1.1\r\nHost: %s\r\n\r\n", listener.Addr().String())
	if _, err := io.WriteString(conn, reqText); err != nil {
		t.Fatalf("write request: %v", err)
	}
	if headers := readRawHTTPHeaders(t, conn); !strings.HasPrefix(headers, "HTTP/1.1 200 OK") {
		t.Fatalf("unexpected headers: %q", headers)
	}
	serverConn := <-acceptedCh

	// Fill kernel send buffer while client stops reading.
	stopPump := make(chan struct{})
	pumpDone := make(chan struct{})
	pad := strings.Repeat("p", 16*1024)
	go func() {
		defer close(pumpDone)
		for i := 0; ; i++ {
			select {
			case <-stopPump:
				return
			default:
				broker.Publish(realtime.Event{
					Topic:      realtime.AgentInboxWakeTopic,
					Kind:       realtime.RunQueuedKind,
					ContextKey: fmt.Sprintf("ctx_%d_%s", i, pad),
				})
				if i%8 == 0 {
					time.Sleep(time.Millisecond)
				}
			}
		}
	}()

	// Wait until the server is genuinely blocked inside net.Conn.Write (kernel send buffer full).
	serverConn.waitUntilBlocked(t, 60*time.Millisecond, 3*time.Second)

	stopAt := time.Now()
	application.StopStreams()

	select {
	case <-handlerDone:
	case <-time.After(2 * time.Second):
		close(stopPump)
		<-pumpDone
		t.Fatal("StopStreams did not unblock stalled SSE write within 2s (5s write timeout)")
	}
	close(stopPump)
	<-pumpDone

	if elapsed := time.Since(stopAt); elapsed > 1500*time.Millisecond {
		t.Fatalf("StopStreams took %s to unblock stalled SSE write, want <= 1.5s", elapsed)
	}

	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelShutdown()
	if err := server.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("server.Shutdown failed: %v", err)
	}
}

type sseFrame struct {
	Event string
	Data  string
}

func readSSEFrame(reader *bufio.Reader) (sseFrame, error) {
	var frame sseFrame
	var dataLines []string
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return sseFrame{}, err
		}
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			if frame.Event != "" || len(dataLines) > 0 {
				frame.Data = strings.Join(dataLines, "\n")
				return frame, nil
			}
			continue
		}
		if strings.HasPrefix(trimmed, ":") {
			continue
		}
		if value, ok := strings.CutPrefix(trimmed, "event:"); ok {
			frame.Event = strings.TrimSpace(value)
		} else if value, ok := strings.CutPrefix(trimmed, "data:"); ok {
			dataLines = append(dataLines, strings.TrimSpace(value))
		}
	}
}

func TestHumanEventsStreamAvoidsCrossTenantAndBurstDBAmplification(t *testing.T) {
	t.Parallel()
	streamsDone, stopStreams := context.WithCancel(context.Background())
	defer stopStreams()

	broker := realtime.NewBroker(64)
	pA1 := testPrincipal("acct_a1", "tenant_a", "actor_a1", "tok_a1", time.Now().Add(time.Hour))
	pA2 := testPrincipal("acct_a2", "tenant_a", "actor_a2", "tok_a2", time.Now().Add(time.Hour))
	pB1 := testPrincipal("acct_b1", "tenant_b", "actor_b1", "tok_b1", time.Now().Add(time.Hour))
	pB2 := testPrincipal("acct_b2", "tenant_b", "actor_b2", "tok_b2", time.Now().Add(time.Hour))

	principalsByKey := map[string]principal{
		"a1": pA1,
		"a2": pA2,
		"b1": pB1,
		"b2": pB2,
	}

	var mu sync.Mutex
	revoked := map[string]bool{}
	sessionChecks := map[string]int{}
	var roomLookupCalls atomic.Int32

	application := &App{
		logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker:      broker,
		streamsDone: streamsDone,
		stopStreams: stopStreams,
		cfg: config.ForTest(func(c *config.Config) {
			c.SSEHeartbeatInterval = time.Hour
		}),
		streamSessionChecker: func(_ context.Context, digest []byte) (store.GetActiveSessionRow, error) {
			mu.Lock()
			defer mu.Unlock()
			for key, p := range principalsByKey {
				if string(p.Token) == string(digest) {
					sessionChecks[key]++
					if revoked[key] {
						return store.GetActiveSessionRow{}, pgx.ErrNoRows
					}
					return p.Session, nil
				}
			}
			return store.GetActiveSessionRow{}, pgx.ErrNoRows
		},
		roomTenantsLookup: func(_ context.Context, roomIDs []string) (map[string]string, error) {
			roomLookupCalls.Add(1)
			// Brief delay lets concurrent tabs hit the singleflight path together.
			time.Sleep(30 * time.Millisecond)
			out := make(map[string]string, len(roomIDs))
			for _, id := range roomIDs {
				if strings.HasPrefix(id, "room_a_") {
					out[id] = "tenant_a"
				} else if strings.HasPrefix(id, "room_b_") {
					out[id] = "tenant_b"
				}
			}
			return out, nil
		},
	}
	broker.SetRoomTenantLookup(application.roomTenants.Lookup)

	engine := gin.New()
	engine.GET("/v0/events", func(c *gin.Context) {
		key := c.Query("client")
		c.Set(principalKey, principalsByKey[key])
		c.Set(contractParamsKey, httpapi.StreamEventsParams{})
		application.streamEvents(c)
	})
	server := httptest.NewServer(compressResponses(engine))
	defer func() {
		application.StopStreams()
		server.Close()
	}()

	type tabStream struct {
		key    string
		resp   *http.Response
		frames chan sseFrame
		closed chan struct{}
	}
	openTab := func(key string) *tabStream {
		t.Helper()
		resp, err := http.Get(server.URL + "/v0/events?client=" + key)
		if err != nil {
			t.Fatalf("open %s: %v", key, err)
		}
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("open %s status=%d", key, resp.StatusCode)
		}
		tab := &tabStream{
			key:    key,
			resp:   resp,
			frames: make(chan sseFrame, 128),
			closed: make(chan struct{}),
		}
		go func() {
			defer close(tab.closed)
			reader := bufio.NewReader(resp.Body)
			for {
				frame, err := readSSEFrame(reader)
				if err != nil {
					return
				}
				tab.frames <- frame
			}
		}()
		select {
		case frame := <-tab.frames:
			if frame.Event != "stream.resync" {
				t.Fatalf("%s first frame=%+v want stream.resync", key, frame)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("%s did not receive initial stream.resync", key)
		}
		return tab
	}

	tabA1 := openTab("a1")
	defer func() { _ = tabA1.resp.Body.Close() }()
	tabA2 := openTab("a2")
	defer func() { _ = tabA2.resp.Body.Close() }()
	tabB1 := openTab("b1")
	defer func() { _ = tabB1.resp.Body.Close() }()
	tabB2 := openTab("b2")
	defer func() { _ = tabB2.resp.Body.Close() }()

	// Reset counters after initial handshake (each tab validated once on open).
	mu.Lock()
	for k := range sessionChecks {
		sessionChecks[k] = 0
	}
	mu.Unlock()

	// Phase 1: 25 tenant_a invalidations must NOT wake tenant_b or query sessions
	// on every wake within the 5s throttle window.
	for i := 1; i <= 25; i++ {
		broker.Publish(realtime.Event{
			Topic:      "tenant:tenant_a",
			Kind:       "invalidate.document",
			ResourceID: fmt.Sprintf("doc_%d", i),
		})
	}
	awaitHintID := func(tab *tabStream, wantID string) {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case frame := <-tab.frames:
				if frame.Event == "resource.invalidated" && strings.Contains(frame.Data, `"`+wantID+`"`) {
					return
				}
			case <-deadline:
				t.Fatalf("%s did not receive hint for %s", tab.key, wantID)
			}
		}
	}
	awaitHintID(tabA1, "doc_25")
	awaitHintID(tabA2, "doc_25")

	// Phase 2: 25 room.event wakes for a brand-new uncached room in tenant_a.
	// Only ONE coalesced RoomTenants lookup may occur across all 4 tabs × 25 events,
	// and tenant_b tabs must do ZERO session checks and receive ZERO frames.
	for seq := int64(1); seq <= 25; seq++ {
		broker.Publish(realtime.Event{
			Topic:      "room:room_a_new",
			Kind:       "room.event",
			ResourceID: fmt.Sprintf("evt_%d", seq),
			Sequence:   seq,
		})
	}
	awaitRoomSeq := func(tab *tabStream, roomID string, wantSeq int64) {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case frame := <-tab.frames:
				if frame.Event != "resource.invalidated" {
					continue
				}
				var ev resourceInvalidatedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err == nil && ev.ID == roomID && ev.RoomSeq >= wantSeq {
					return
				}
			case <-deadline:
				t.Fatalf("%s did not receive %s room_seq>=%d", tab.key, roomID, wantSeq)
			}
		}
	}
	awaitRoomSeq(tabA1, "room_a_new", 25)
	awaitRoomSeq(tabA2, "room_a_new", 25)

	// Allow any concurrent tenant_b filter step from the single cache-miss event to finish.
	time.Sleep(60 * time.Millisecond)

	if calls := roomLookupCalls.Load(); calls != 1 {
		t.Fatalf("roomTenantsLookup called %d times across 4 tabs x 25 events, want exactly 1", calls)
	}
	mu.Lock()
	gotChecks := map[string]int{
		"a1": sessionChecks["a1"],
		"a2": sessionChecks["a2"],
		"b1": sessionChecks["b1"],
		"b2": sessionChecks["b2"],
	}
	mu.Unlock()
	for key, count := range gotChecks {
		if count != 0 {
			t.Fatalf("tab %s performed %d GetActiveSession checks during burst, want 0", key, count)
		}
	}
	for _, tab := range []*tabStream{tabB1, tabB2} {
		select {
		case frame := <-tab.frames:
			t.Fatalf("tenant_b tab %s received cross-tenant frame: %+v", tab.key, frame)
		default:
		}
	}

	// Phase 3: explicit session revocation closes only the revoked tab immediately,
	// even inside the 5s session-check throttle window and with a 1h heartbeat.
	mu.Lock()
	revoked["a1"] = true
	mu.Unlock()
	application.notifySessionTokenRevoked(pA1.Token)

	select {
	case frame := <-tabA1.frames:
		if frame.Event != "session.expired" {
			t.Fatalf("revoked tabA1 got frame=%+v want session.expired", frame)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("revoked tabA1 did not receive session.expired")
	}
	select {
	case <-tabA1.closed:
	case <-time.After(2 * time.Second):
		t.Fatal("revoked tabA1 stream did not close")
	}

	// Unrevoked tabA2 stays open and continues receiving hints.
	broker.Publish(realtime.Event{Topic: "tenant:tenant_a", Kind: "invalidate.document", ResourceID: "doc_after_revoke"})
	awaitHintID(tabA2, "doc_after_revoke")
}

func TestSystemTelemetryStreamSurvivesRenewedSessionAndClosesOnRevocation(t *testing.T) {
	t.Parallel()
	streamsDone, stopStreams := context.WithCancel(context.Background())
	defer stopStreams()

	now := time.Now().UTC()
	initialExpiry := time.Now().Add(120 * time.Millisecond)
	p := testPrincipal("acct_tel", "tenant_tel", "actor_tel", "tok_tel_renew", initialExpiry)

	var mu sync.Mutex
	currentExpiry := initialExpiry
	sessionRevoked := false

	broker := realtime.NewBroker(16)
	application := &App{
		logger:                          slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker:                          broker,
		streamsDone:                     streamsDone,
		stopStreams:                     stopStreams,
		systemTelemetryIntervalOverride: 30 * time.Millisecond,
		localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
			return agentruntimestate.LocalComputer{
				ComputerID:  "comp_tel",
				DisplayName: "Mac mini",
				Status:      "online",
				LastSeenAt:  &now,
				Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_tel", OwnerActorID: "actor_tel"},
			}, nil
		},
		localComputers: &fakeSystemTelemetryManagement{
			snapshot: nodeservicesinternal.SystemTelemetrySnapshot{
				ObservedAt: now,
				Hardware: nodeservicesinternal.SystemTelemetryHardware{
					Architecture: nodeservicesinternal.SystemTelemetryArchitectureUma,
					Platform:     nodeservicesinternal.SystemTelemetryPlatformDarwin,
					Arch:         nodeservicesinternal.SystemTelemetryArchArm64,
					Hostname:     "mac-mini",
					ChipName:     "Apple M4",
					OsLabel:      "macOS",
					Cpu:          nodeservicesinternal.SystemTelemetryCpu{TotalCores: 10, Clusters: []nodeservicesinternal.SystemTelemetryCpuCluster{}},
					Bandwidth:    nodeservicesinternal.SystemTelemetryBandwidth{Source: nodeservicesinternal.SystemTelemetryBandwidthSourceUnavailable},
				},
				Inference: nodeservicesinternal.SystemTelemetryInference{
					LoadedModels: []nodeservicesinternal.SystemTelemetryLoadedModel{},
					Slots:        []nodeservicesinternal.SystemTelemetrySlot{},
					Requests:     []nodeservicesinternal.SystemTelemetryRequest{},
					Bottleneck: nodeservicesinternal.SystemTelemetryBottleneck{
						Kind:       nodeservicesinternal.SystemTelemetryBottleneckIdle,
						Severity:   nodeservicesinternal.SystemTelemetryBottleneckSeverityInfo,
						ReasonCode: "idle",
					},
				},
			},
		},
		streamSessionChecker: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
			mu.Lock()
			defer mu.Unlock()
			if sessionRevoked {
				return store.GetActiveSessionRow{}, pgx.ErrNoRows
			}
			row := p.Session
			row.ExpiresAt = pgtype.Timestamptz{Time: currentExpiry, Valid: true}
			return row, nil
		},
	}

	engine := gin.New()
	engine.GET("/v0/tenants/:tenantId/computers/:computerId/system-telemetry/stream", func(c *gin.Context) {
		c.Set(principalKey, p)
		application.streamLocalComputerSystemTelemetry(c)
	})
	server := httptest.NewServer(compressResponses(engine))
	defer func() {
		application.StopStreams()
		server.Close()
	}()

	resp, err := http.Get(server.URL + "/v0/tenants/tenant_tel/computers/comp_tel/system-telemetry/stream")
	if err != nil {
		t.Fatalf("open telemetry stream: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d", resp.StatusCode)
	}

	reader := bufio.NewReader(resp.Body)
	first, err := readSSEFrame(reader)
	if err != nil || first.Event != "telemetry" {
		t.Fatalf("first frame=%+v err=%v", first, err)
	}

	// Renew session before the original 120ms expiry fires.
	mu.Lock()
	currentExpiry = time.Now().Add(time.Hour)
	mu.Unlock()

	// Stream must survive well past initialExpiry and continue emitting telemetry.
	framesAfterOldExpiry := 0
	for framesAfterOldExpiry < 3 {
		frame, err := readSSEFrame(reader)
		if err != nil {
			t.Fatalf("telemetry stream ended prematurely after renewal: %v", err)
		}
		if frame.Event == "session.expired" {
			t.Fatalf("renewed telemetry stream disconnected with session.expired: %+v", frame)
		}
		if frame.Event == "telemetry" && time.Now().After(initialExpiry.Add(50*time.Millisecond)) {
			framesAfterOldExpiry++
		}
	}

	// Revoking the session must now emit session.expired and close cleanly.
	mu.Lock()
	sessionRevoked = true
	mu.Unlock()
	application.notifySessionTokenRevoked(p.Token)

	sawExpired := false
	for {
		frame, err := readSSEFrame(reader)
		if err != nil {
			break
		}
		if frame.Event == "session.expired" {
			sawExpired = true
		}
	}
	if !sawExpired {
		t.Fatal("telemetry stream did not emit session.expired upon revocation")
	}
}

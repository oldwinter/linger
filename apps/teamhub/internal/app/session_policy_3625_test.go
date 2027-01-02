package app

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	nodeservicesinternal "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type failingSessionTTLRepo struct {
	*ent.MemoryRepository
	failErr error
}

func (r *failingSessionTTLRepo) ListMembershipsByAccount(context.Context, string) ([]ent.Member, error) {
	return nil, r.failErr
}

func TestSecurity3625SessionChecksFailClosedOnEnterprisePolicyError(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	dbErr := errors.New("simulated policy repository outage")
	repo := &failingSessionTTLRepo{
		MemoryRepository: ent.NewMemoryRepository(),
		failErr:          dbErr,
	}
	cfg := config.Default()
	cfg.Enterprise.Mode = true
	cfg.CookieName = "teamhub_session"

	svc := ent.New(repo, ent.Config{
		Enterprise:         cfg.Enterprise,
		PublicWebURL:       "http://teamhub.local:8080",
		SessionTTL:         24 * time.Hour,
		SessionMaxLifetime: 7 * 24 * time.Hour,
	}, ent.Options{
		Logger: slog.New(slog.DiscardHandler),
		Clock:  func() time.Time { return now },
	})
	t.Cleanup(svc.Close)

	rawToken := make([]byte, 32)
	for i := range rawToken {
		rawToken[i] = byte(i + 11)
	}
	digest := sha256.Sum256(rawToken)
	activeRow := store.GetActiveSessionRow{
		ID:               "sess_3625_failclosed",
		AccountID:        "acct_3625",
		HumanActorID:     "actor_3625",
		HumanTenantID:    "tenant_3625",
		Email:            "alice@example.com",
		HumanDisplayName: "Alice",
		CreatedAt:        pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true},
		ExpiresAt:        pgtype.Timestamptz{Time: now.Add(24 * time.Hour), Valid: true},
	}

	signingKey := make([]byte, 32)
	for i := range signingKey {
		signingKey[i] = byte(i + 23)
	}
	application := &App{
		cfg:        cfg,
		logger:     slog.New(slog.DiscardHandler),
		enterprise: svc,
		signingKey: signingKey,
		sessionLoaderOverride: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
			return activeRow, nil
		},
		streamSessionChecker: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
			return activeRow, nil
		},
	}

	engine := gin.New()
	engine.GET("/v0/session", application.requireSession(), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	engine.GET("/v0/document-previews/:token/*previewPath", application.serveDocumentPreview)
	engine.HEAD("/v0/document-previews/:token/*previewPath", application.headDocumentPreview)
	req := httptest.NewRequest(http.MethodGet, "/v0/session", nil)
	req.AddCookie(&http.Cookie{Name: cfg.CookieName, Value: hex.EncodeToString(rawToken)})
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("requireSession under enterprise policy DB outage status=%d body=%s, want 500 fail-closed", rec.Code, rec.Body.String())
	}

	code, err := application.streamSessionInvalidationCode(context.Background(), digest[:])
	if !errors.Is(err, dbErr) || code != "" {
		t.Fatalf("streamSessionInvalidationCode under outage = (%q, %v), want (\"\", %v)", code, err, dbErr)
	}

	previewToken, err := secretbox.Sign(signingKey, documentPreviewTokenDomain, documentPreviewTokenClaims{
		AccountID: activeRow.AccountID,
		SessionID: activeRow.ID,
		VersionID: "docver_3625",
		ExpiresAt: now.Add(time.Hour).Unix(),
	})
	if err != nil {
		t.Fatalf("sign preview token: %v", err)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		pReq := httptest.NewRequest(method, "/v0/document-previews/"+previewToken+"/note.txt", nil)
		pRec := httptest.NewRecorder()
		engine.ServeHTTP(pRec, pReq)
		if pRec.Code != http.StatusInternalServerError {
			t.Fatalf("%s document preview under enterprise policy DB outage status=%d body=%s, want 500 fail-closed", method, pRec.Code, pRec.Body.String())
		}
	}
}

func TestSecurity3625StreamsPullExpiryTimerOnSessionRevoked(t *testing.T) {
	t.Parallel()

	t.Run("human_events_sse_pulls_expiry_in_and_survives_until_clamped_deadline", func(t *testing.T) {
		t.Parallel()

		streamsDone, stopStreams := context.WithCancel(context.Background())
		defer stopStreams()

		initialExpiry := time.Now().Add(30 * 24 * time.Hour)
		p := testPrincipal("acct_3625_sse", "tenant_3625_sse", "actor_3625_sse", "tok_3625_sse", initialExpiry)

		var mu sync.Mutex
		currentExpiry := initialExpiry

		broker := realtime.NewBroker(16)
		application := &App{
			logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
			broker:      broker,
			streamsDone: streamsDone,
			stopStreams: stopStreams,
			cfg: config.ForTest(func(c *config.Config) {
				c.SSEHeartbeatInterval = time.Hour
			}),
			streamSessionChecker: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
				mu.Lock()
				exp := currentExpiry
				mu.Unlock()
				if !exp.After(time.Now()) {
					return store.GetActiveSessionRow{}, pgx.ErrNoRows
				}
				row := p.Session
				row.ExpiresAt = pgtype.Timestamptz{Time: exp, Valid: true}
				return row, nil
			},
		}

		engine := gin.New()
		engine.GET("/v0/events", func(c *gin.Context) {
			c.Set(principalKey, p)
			c.Set(contractParamsKey, httpapi.StreamEventsParams{})
			application.streamEvents(c)
		})
		srv := httptest.NewServer(compressResponses(engine))
		defer func() {
			application.StopStreams()
			srv.Close()
		}()

		resp, err := http.Get(srv.URL + "/v0/events")
		if err != nil {
			t.Fatalf("open human events stream: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status=%d", resp.StatusCode)
		}

		frames := make(chan sseFrame, 32)
		closed := make(chan struct{})
		go func() {
			defer close(closed)
			reader := bufio.NewReader(resp.Body)
			for {
				frame, readErr := readSSEFrame(reader)
				if readErr != nil {
					return
				}
				frames <- frame
			}
		}()

		select {
		case frame := <-frames:
			if frame.Event != "stream.resync" {
				t.Fatalf("first frame = %+v, want stream.resync", frame)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("did not receive initial stream.resync")
		}

		// Tighten session expiry from 30d to 180ms from now (still valid!) and
		// emit session.revoked. The stream must stay alive for live events while
		// within 180ms, then emit session.expired well before the 1h heartbeat.
		mu.Lock()
		currentExpiry = time.Now().Add(180 * time.Millisecond)
		mu.Unlock()
		application.notifySessionTokenRevoked(p.Token)

		broker.Publish(realtime.Event{
			Topic:      "tenant:" + p.Session.HumanTenantID,
			Kind:       "invalidate.document",
			ResourceID: "doc_alive_during_clamp",
		})

		sawLiveHint := false
		sawExpired := false
		deadline := time.After(2 * time.Second)
		for !sawExpired {
			select {
			case frame := <-frames:
				if frame.Event == "resource.invalidated" && strings.Contains(frame.Data, "doc_alive_during_clamp") {
					sawLiveHint = true
				}
				if frame.Event == "session.expired" && strings.Contains(frame.Data, "SESSION_EXPIRED") {
					sawExpired = true
				}
			case <-closed:
				if !sawExpired {
					t.Fatal("human events stream closed without emitting session.expired")
				}
			case <-deadline:
				t.Fatal("human events stream did not pull expiry timer in after session.revoked")
			}
		}
		if !sawLiveHint {
			t.Fatal("human events stream did not survive to deliver live event within tightened TTL")
		}
		select {
		case <-closed:
		case <-time.After(time.Second):
			t.Fatal("human events stream did not close after session.expired")
		}
	})

	t.Run("system_telemetry_sse_pulls_expiry_in_on_account_revoked", func(t *testing.T) {
		t.Parallel()

		streamsDone, stopStreams := context.WithCancel(context.Background())
		defer stopStreams()

		now := time.Now().UTC()
		initialExpiry := time.Now().Add(30 * 24 * time.Hour)
		p := testPrincipal("acct_3625_tel", "tenant_3625_tel", "actor_3625_tel", "tok_3625_tel", initialExpiry)

		var mu sync.Mutex
		currentExpiry := initialExpiry

		broker := realtime.NewBroker(16)
		application := &App{
			logger:                          slog.New(slog.NewTextHandler(io.Discard, nil)),
			broker:                          broker,
			streamsDone:                     streamsDone,
			stopStreams:                     stopStreams,
			systemTelemetryIntervalOverride: time.Hour,
			localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
				return agentruntimestate.LocalComputer{
					ComputerID:  "comp_3625",
					DisplayName: "Mac mini",
					Status:      "online",
					LastSeenAt:  &now,
					Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_3625_tel", OwnerActorID: "actor_3625_tel"},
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
				exp := currentExpiry
				mu.Unlock()
				if !exp.After(time.Now()) {
					return store.GetActiveSessionRow{}, pgx.ErrNoRows
				}
				row := p.Session
				row.ExpiresAt = pgtype.Timestamptz{Time: exp, Valid: true}
				return row, nil
			},
		}

		engine := gin.New()
		engine.GET("/v0/tenants/:tenantId/computers/:computerId/system-telemetry/stream", func(c *gin.Context) {
			c.Set(principalKey, p)
			application.streamLocalComputerSystemTelemetry(c)
		})
		srv := httptest.NewServer(compressResponses(engine))
		defer func() {
			application.StopStreams()
			srv.Close()
		}()

		resp, err := http.Get(srv.URL + "/v0/tenants/tenant_3625_tel/computers/comp_3625/system-telemetry/stream")
		if err != nil {
			t.Fatalf("open telemetry stream: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()

		reader := bufio.NewReader(resp.Body)
		first, err := readSSEFrame(reader)
		if err != nil || first.Event != "telemetry" {
			t.Fatalf("first frame = %+v err=%v, want telemetry", first, err)
		}

		clampedAt := time.Now().Add(140 * time.Millisecond)
		mu.Lock()
		currentExpiry = clampedAt
		mu.Unlock()
		application.notifyAccountSessionsRevoked(p.Session.AccountID)

		done := make(chan sseFrame, 1)
		errCh := make(chan error, 1)
		go func() {
			for {
				frame, readErr := readSSEFrame(reader)
				if readErr != nil {
					errCh <- readErr
					return
				}
				if frame.Event == "session.expired" {
					done <- frame
					return
				}
			}
		}()

		select {
		case frame := <-done:
			if time.Now().Before(clampedAt.Add(-20 * time.Millisecond)) {
				t.Fatalf("telemetry stream disconnected prematurely before clamped deadline: %+v", frame)
			}
			if !strings.Contains(frame.Data, "SESSION_EXPIRED") {
				t.Fatalf("session.expired payload = %s, want SESSION_EXPIRED", frame.Data)
			}
		case readErr := <-errCh:
			t.Fatalf("telemetry stream closed before session.expired: %v", readErr)
		case <-time.After(2 * time.Second):
			t.Fatal("telemetry stream did not pull expiry timer in after session.revoked")
		}
	})

	t.Run("herdr_core_ws_pulls_expiry_in_and_handles_closed_watch_without_spin", func(t *testing.T) {
		t.Parallel()

		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer func() { _ = conn.Close() }()
			for {
				mt, data, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if err := conn.WriteMessage(mt, data); err != nil {
					return
				}
			}
		}))
		defer upstream.Close()

		for _, tc := range []struct {
			name             string
			initialExpiresAt time.Time
			notifyAccount    bool
		}{
			{name: "30d_clamped_on_token_revoked", initialExpiresAt: time.Now().Add(30 * 24 * time.Hour)},
			{name: "30d_clamped_on_account_revoked", initialExpiresAt: time.Now().Add(30 * 24 * time.Hour), notifyAccount: true},
			{name: "zero_initial_expiry_armed_on_revoked", initialExpiresAt: time.Time{}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				broker := realtime.NewBroker(8)
				application := &App{broker: broker}
				p := testPrincipal("acct_3625_ws_"+tc.name, "tenant_3625_ws", "actor_3625_ws", "tok_3625_ws_"+tc.name, time.Now().Add(30*24*time.Hour))

				var mu sync.Mutex
				currentExpiry := time.Now().Add(30 * 24 * time.Hour)
				var checkCalls atomic.Int32
				watchReady := make(chan struct{})
				proxyDone := make(chan struct{})

				proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					defer close(proxyDone)
					upConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(upstream.URL, "http"), nil)
					if err != nil {
						return
					}
					defer func() { _ = upConn.Close() }()
					clientConn, err := upgrader.Upgrade(w, r, nil)
					if err != nil {
						return
					}
					defer func() { _ = clientConn.Close() }()
					wch := application.watchSessionRevocation(p.Token, p.Session.AccountID)
					defer wch.Close()
					close(watchReady)
					proxyWebSocketsWithOptions(r.Context(), clientConn, upConn, wsProxyOptions{
						pingInterval:         time.Hour,
						readTimeout:          5 * time.Second,
						sessionCheckInterval: time.Hour,
						sessionExpiresAt:     tc.initialExpiresAt,
						sessionRevoked:       wch,
						checkSession: func(context.Context) (time.Time, bool, error) {
							checkCalls.Add(1)
							mu.Lock()
							exp := currentExpiry
							mu.Unlock()
							if !exp.After(time.Now()) {
								return time.Time{}, false, nil
							}
							return exp, true, nil
						},
					})
				}))
				defer proxy.Close()

				client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
				if err != nil {
					t.Fatalf("dial proxy: %v", err)
				}
				defer func() { _ = client.Close() }()
				<-watchReady

				clampedAt := time.Now().Add(180 * time.Millisecond)
				mu.Lock()
				currentExpiry = clampedAt
				mu.Unlock()

				if tc.notifyAccount {
					application.notifyAccountSessionsRevoked(p.Session.AccountID)
				} else {
					application.notifySessionTokenRevoked(p.Token)
				}

				// Must remain usable while within the 180ms tightened window.
				if err := client.WriteMessage(websocket.BinaryMessage, []byte("within-clamp")); err != nil {
					t.Fatalf("write within tightened TTL failed: %v", err)
				}
				if _, data, err := client.ReadMessage(); err != nil || string(data) != "within-clamp" {
					t.Fatalf("echo within tightened TTL data=%q err=%v", data, err)
				}

				// Must close with 1008 right after the clamped deadline (without 1h tick).
				_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
				_, _, readErr := client.ReadMessage()
				var closeErr *websocket.CloseError
				if !errors.As(readErr, &closeErr) || closeErr.Code != websocket.ClosePolicyViolation {
					t.Fatalf("readErr=%v, want ClosePolicyViolation (1008)", readErr)
				}
				select {
				case <-proxyDone:
				case <-time.After(time.Second):
					t.Fatal("ws proxy did not exit after clamped expiry")
				}
				if checkCalls.Load() < 2 {
					t.Fatalf("checkCalls=%d, want >= 2 (revoked pull-in + clamped expiry)", checkCalls.Load())
				}
			})
		}
	})

	t.Run("herdr_core_events_and_conversation_sse_pull_expiry_in", func(t *testing.T) {
		t.Parallel()

		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		for _, mode := range []string{"events", "conversation"} {
			t.Run(mode, func(t *testing.T) {
				allowLiveFrame := make(chan struct{})
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					conn, err := upgrader.Upgrade(w, r, nil)
					if err != nil {
						return
					}
					defer func() { _ = conn.Close() }()
					if mode == "events" {
						_ = conn.WriteJSON(map[string]any{"type": "snapshot", "data": map[string]any{"ok": true}})
						<-allowLiveFrame
						_ = conn.WriteJSON(map[string]any{"type": "event", "data": map[string]any{"seq": 1}})
					} else {
						_ = conn.WriteJSON(map[string]any{"type": "items", "data": map[string]any{"items": []any{}}})
						<-allowLiveFrame
						_ = conn.WriteJSON(map[string]any{"type": "tick", "data": map[string]any{"seq": 1}})
					}
					for {
						if _, _, err := conn.ReadMessage(); err != nil {
							return
						}
					}
				}))
				defer upstream.Close()

				streamsDone, stopStreams := context.WithCancel(context.Background())
				defer stopStreams()
				now := time.Now().UTC()
				initialExpiry := time.Now().Add(30 * 24 * time.Hour)
				p := testPrincipal("acct_3625_hc_"+mode, "tenant_3625_hc", "actor_3625_hc", "tok_3625_hc_"+mode, initialExpiry)

				var mu sync.Mutex
				currentExpiry := initialExpiry

				broker := realtime.NewBroker(16)
				application := &App{
					logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
					broker:      broker,
					streamsDone: streamsDone,
					stopStreams: stopStreams,
					cfg: config.ForTest(func(c *config.Config) {
						c.NodeServicesURL = upstream.URL
						c.NodeServicesInternalToken = "test-herdr-secret"
					}),
					localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
						return agentruntimestate.LocalComputer{
							ComputerID:  "comp-3625",
							DisplayName: "Dev Mac",
							Status:      "online",
							LastSeenAt:  &now,
							Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_3625_hc", OwnerActorID: "actor_3625_hc"},
						}, nil
					},
					herdrCoreWSOptionsOverride: &wsProxyOptions{
						sessionCheckInterval: time.Hour,
					},
					streamSessionChecker: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
						mu.Lock()
						exp := currentExpiry
						mu.Unlock()
						if !exp.After(time.Now()) {
							return store.GetActiveSessionRow{}, pgx.ErrNoRows
						}
						row := p.Session
						row.ExpiresAt = pgtype.Timestamptz{Time: exp, Valid: true}
						return row, nil
					},
				}

				engine := gin.New()
				engine.GET("/herdr-core/events", func(c *gin.Context) {
					c.Set("request_id", "hc-3625-events")
					c.Set(principalKey, p)
					c.Params = gin.Params{{Key: "computerId", Value: "comp-3625"}}
					application.streamHerdrCoreEvents(c)
				})
				engine.GET("/herdr-core/conversation", func(c *gin.Context) {
					c.Set("request_id", "hc-3625-conv")
					c.Set(principalKey, p)
					c.Params = gin.Params{{Key: "computerId", Value: "comp-3625"}}
					application.streamHerdrCoreTerminalConversation(c)
				})
				srv := httptest.NewServer(engine)
				defer func() {
					application.StopStreams()
					srv.Close()
				}()

				target := srv.URL + "/herdr-core/events"
				wantInitial, wantLive := "snapshot", "event"
				if mode == "conversation" {
					target = srv.URL + "/herdr-core/conversation?address=t1"
					wantInitial, wantLive = "items", "tick"
				}
				resp, err := http.Get(target)
				if err != nil {
					t.Fatalf("open %s stream: %v", mode, err)
				}
				defer func() { _ = resp.Body.Close() }()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("%s status=%d", mode, resp.StatusCode)
				}

				reader := bufio.NewReader(resp.Body)
				first, err := readSSEFrame(reader)
				if err != nil || first.Event != wantInitial {
					t.Fatalf("%s initial frame=%+v err=%v, want %s", mode, first, err, wantInitial)
				}

				// Tighten expiry from 30d to 180ms and emit session.revoked.
				mu.Lock()
				currentExpiry = time.Now().Add(180 * time.Millisecond)
				mu.Unlock()
				if mode == "events" {
					application.notifySessionTokenRevoked(p.Token)
				} else {
					application.notifyAccountSessionsRevoked(p.Session.AccountID)
				}
				close(allowLiveFrame)

				live, err := readSSEFrame(reader)
				if err != nil || live.Event != wantLive {
					t.Fatalf("%s live frame within tightened TTL=%+v err=%v, want %s", mode, live, err, wantLive)
				}

				eof := make(chan error, 1)
				go func() {
					_, readErr := readSSEFrame(reader)
					eof <- readErr
				}()
				select {
				case readErr := <-eof:
					if readErr == nil {
						t.Fatalf("%s stream received unexpected extra frame instead of closing at clamped deadline", mode)
					}
				case <-time.After(2 * time.Second):
					t.Fatalf("%s stream did not close at clamped deadline after session.revoked", mode)
				}
			})
		}
	})

	t.Run("stream_expiry_timer_drain_and_pull_in_safety", func(t *testing.T) {
		t.Parallel()

		// Zero initial expiry produces nil channel until lazily armed.
		lazy := newStreamExpiryTimer(time.Time{})
		defer lazy.Stop()
		if lazy.C() != nil {
			t.Fatal("expected nil channel for zero initial expiry")
		}
		lazy.Reset(time.Now().Add(40 * time.Millisecond))
		select {
		case <-lazy.C():
		case <-time.After(time.Second):
			t.Fatal("lazily armed streamExpiryTimer did not fire")
		}

		// Already-fired timer safely drains stale tick on Reset without spurious immediate fire.
		stale := newStreamExpiryTimer(time.Now().Add(5 * time.Millisecond))
		defer stale.Stop()
		time.Sleep(25 * time.Millisecond) // let stale tick fire unconsumed
		stale.Reset(time.Now().Add(150 * time.Millisecond))
		select {
		case <-stale.C():
			t.Fatal("reset streamExpiryTimer delivered stale unconsumed firing immediately")
		case <-time.After(40 * time.Millisecond):
		}
		select {
		case <-stale.C():
		case <-time.After(time.Second):
			t.Fatal("reset streamExpiryTimer did not fire at new deadline")
		}
	})
}

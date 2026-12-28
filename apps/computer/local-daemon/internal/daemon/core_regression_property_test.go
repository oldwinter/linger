package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/googleoauth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"pgregory.net/rapid"
)

type propCoreDeadlineStream struct {
	mu          sync.Mutex
	block       bool
	hasDeadline bool
	deadline    time.Time
	sendErr     error
	sendCount   int
}

func (s *propCoreDeadlineStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, io.EOF
}

func (s *propCoreDeadlineStream) Send(ctx context.Context, _ protocol.Event) error {
	deadline, hasDeadline := ctx.Deadline()
	s.mu.Lock()
	s.hasDeadline = hasDeadline
	s.deadline = deadline
	s.sendCount++
	block := s.block
	s.mu.Unlock()
	if block {
		<-ctx.Done()
		s.mu.Lock()
		s.sendErr = ctx.Err()
		s.mu.Unlock()
		return ctx.Err()
	}
	return nil
}

func (s *propCoreDeadlineStream) Close() error { return nil }

// TestPropertyLocalModelsPublishTimeoutResolution_c6e754f81 covers bug class
// "daemon-localmodels-publish-timeout-resolution" (commit c6e754f81).
func TestPropertyLocalModelsPublishTimeoutResolution_c6e754f81(t *testing.T) {
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	t.Run("TimeoutResolutionAndSendDeadlineBounds", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			configured := rapid.OneOf(
				rapid.Int64Range(-int64(time.Minute), 0),
				rapid.Int64Range(int64(time.Millisecond), int64(30*time.Second)),
			).Draw(rt, "configured_ns")
			dur := time.Duration(configured)

			stream := &propCoreDeadlineStream{}
			d := &Daemon{
				computerID:                "comp-prop-lm",
				protocolVersion:           protocol.Version,
				localModelsStream:         stream,
				localModelsPublishTimeout: dur,
			}

			gotTimeout := d.localModelsSendTimeout()
			wantTimeout := defaultLocalModelsPublishTimeout
			if dur > 0 {
				wantTimeout = dur
			}
			if gotTimeout <= 0 {
				rt.Fatalf("localModelsSendTimeout() = %v, must be strictly positive", gotTimeout)
			}
			if gotTimeout != wantTimeout {
				rt.Fatalf("localModelsSendTimeout() for configured=%v = %v, want %v", dur, gotTimeout, wantTimeout)
			}

			before := time.Now()
			d.PublishLocalModels(wire.LocalModelsSnapshot{Available: true})
			after := time.Now()

			stream.mu.Lock()
			hasDeadline := stream.hasDeadline
			deadline := stream.deadline
			count := stream.sendCount
			stream.mu.Unlock()

			if count != 1 {
				rt.Fatalf("stream.Send called %d times, want 1", count)
			}
			if !hasDeadline {
				rt.Fatalf("PublishLocalModels called stream.Send without a context deadline")
			}
			if deadline.Before(before.Add(wantTimeout - 20*time.Millisecond)) {
				rt.Fatalf("deadline %v earlier than before+%v (%v)", deadline, wantTimeout, before.Add(wantTimeout))
			}
			if deadline.After(after.Add(wantTimeout + 250*time.Millisecond)) {
				rt.Fatalf("deadline %v exceeded after+%v (%v)", deadline, wantTimeout, after.Add(wantTimeout))
			}
		})
	})

	t.Run("StalledStreamUnblocksWithinConfiguredTimeout", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			ms := rapid.IntRange(1, 5).Draw(rt, "timeout_ms")
			timeout := time.Duration(ms) * time.Millisecond
			stalled := &propCoreDeadlineStream{block: true}
			d := &Daemon{
				computerID:                "comp-prop-stalled",
				protocolVersion:           protocol.Version,
				localModelsStream:         stalled,
				localModelsPublishTimeout: timeout,
			}
			start := time.Now()
			d.PublishLocalModels(wire.LocalModelsSnapshot{Available: true})
			elapsed := time.Since(start)
			if elapsed > 500*time.Millisecond {
				rt.Fatalf("PublishLocalModels blocked %v on stalled stream with timeout %v", elapsed, timeout)
			}
			stalled.mu.Lock()
			sendErr := stalled.sendErr
			stalled.mu.Unlock()
			if !errors.Is(sendErr, context.DeadlineExceeded) {
				rt.Fatalf("stalled stream err = %v, want context.DeadlineExceeded", sendErr)
			}
		})
	})
}

type propCoreBlockingBrowserTools struct {
	mu      sync.Mutex
	entered chan string
	errs    map[string]error
}

func (b *propCoreBlockingBrowserTools) Bind(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error {
	return nil
}

func (b *propCoreBlockingBrowserTools) BindUI(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error {
	return nil
}

func (b *propCoreBlockingBrowserTools) CallLiveBrowser(ctx context.Context, _, _, _, _, _ string, args json.RawMessage) (json.RawMessage, error) {
	var parsed struct {
		Tag string `json:"tag"`
	}
	_ = json.Unmarshal(args, &parsed)
	b.entered <- parsed.Tag
	<-ctx.Done()
	b.mu.Lock()
	b.errs[parsed.Tag] = ctx.Err()
	b.mu.Unlock()
	return nil, ctx.Err()
}

type propCoreBlockingResolver struct {
	mu      sync.Mutex
	entered chan string
	errs    map[string]error
}

func (r *propCoreBlockingResolver) Resolve(ctx context.Context, command protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	tag := command.CommandID
	r.entered <- tag
	<-ctx.Done()
	r.mu.Lock()
	r.errs[tag] = ctx.Err()
	r.mu.Unlock()
	return provider.OperationSpec{}, ctx.Err()
}

type propCoreBlockingParkedSession struct {
	tag     string
	entered chan string
	mu      *sync.Mutex
	errs    map[string]error
}

func (s *propCoreBlockingParkedSession) CompactWithPrepare(ctx context.Context, _ string, _ func(context.Context, string) error) native.CompactResult {
	s.entered <- s.tag
	<-ctx.Done()
	s.mu.Lock()
	s.errs[s.tag] = ctx.Err()
	s.mu.Unlock()
	return native.CompactResult{Outcome: "canceled"}
}

type propCoreReconnectStream struct {
	commands chan protocol.Command
	closed   chan struct{}
	once     sync.Once
}

func newPropCoreReconnectStream() *propCoreReconnectStream {
	return &propCoreReconnectStream{
		commands: make(chan protocol.Command, 32),
		closed:   make(chan struct{}),
	}
}

func (s *propCoreReconnectStream) Receive(ctx context.Context) (protocol.Command, error) {
	select {
	case cmd, ok := <-s.commands:
		if !ok {
			return protocol.Command{}, io.EOF
		}
		return cmd, nil
	case <-s.closed:
		return protocol.Command{}, io.EOF
	case <-ctx.Done():
		return protocol.Command{}, ctx.Err()
	}
}

func (s *propCoreReconnectStream) Send(context.Context, protocol.Event) error { return nil }

func (s *propCoreReconnectStream) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

type propCoreStaticPlane struct {
	stream transport.Stream
}

func (p propCoreStaticPlane) Connect(context.Context, transport.Hello) (transport.Stream, error) {
	return p.stream, nil
}

// TestPropertyReconnectDeferCancellation_c6e754f81 covers bug class
// "daemon-reconnect-defer-cancellation" (commit c6e754f81).
func TestPropertyReconnectDeferCancellation_c6e754f81(t *testing.T) {
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatalf("GenerateIdentity: %v", err)
	}

	commandKinds := []string{
		protocol.CommandOperationPrepare,
		protocol.CommandProviderPrepare,
		protocol.CommandSessionCompact,
		protocol.CommandComputerToolCall,
	}

	rapid.Check(t, func(rt *rapid.T) {
		selectedCount := rapid.IntRange(1, 6).Draw(rt, "cmd_count")
		kinds := make([]string, selectedCount)
		for i := range kinds {
			kinds[i] = rapid.SampledFrom(commandKinds).Draw(rt, fmt.Sprintf("kind_%d", i))
		}

		stream := newPropCoreReconnectStream()
		entered := make(chan string, selectedCount*2)
		var errsMu sync.Mutex
		compactErrs := make(map[string]error, selectedCount)

		browserTools := &propCoreBlockingBrowserTools{entered: entered, errs: make(map[string]error, selectedCount)}
		resolver := &propCoreBlockingResolver{entered: entered, errs: make(map[string]error, selectedCount)}
		parkedByKey := make(map[string]parkedSession)

		// Pre-populate assignments for all agents before starting runConnection so
		// connectionHello never races with test setup.
		records := []assignment.Record{{
			RunnerID: "comp-prop-reconn",
			TenantID: "ten-1",
			AgentID:  "agent-1",
			State:    "ready",
		}}
		for i, kind := range kinds {
			if kind == protocol.CommandComputerToolCall {
				records = append(records, assignment.Record{
					RunnerID: "comp-prop-reconn",
					TenantID: "ten-1",
					AgentID:  fmt.Sprintf("agent-tool-%d", i),
					State:    "ready",
				})
			}
		}

		d, newErr := newTestDaemon(t, Options{
			ComputerID:        "comp-prop-reconn",
			ControlPlane:      propCoreStaticPlane{stream: stream},
			IdentityStore:     fakeStore{value: device},
			OperationResolver: resolver,
			LocalTools:        browserTools,
			EnabledRuntimes:   []string{"codex"},
			Owners:            []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
			Assignments:       readyAssignmentStore{records: records},
		})
		if newErr != nil {
			rt.Fatalf("newTestDaemon: %v", newErr)
		}
		var parkedMu sync.Mutex
		d.takeParkedSession = func(_ string, contextKey string) parkedSession {
			parkedMu.Lock()
			defer parkedMu.Unlock()
			return parkedByKey[contextKey]
		}

		connDone := make(chan error, 1)
		go func() { connDone <- d.runConnection(context.Background(), device) }()

		stream.commands <- protocol.Command{
			Type:            protocol.CommandRunnerWelcome,
			ConnectionEpoch: 1,
		}

		expectedTags := make([]string, 0, selectedCount)
		for i, kind := range kinds {
			tag := fmt.Sprintf("cmd-%d", i)
			expectedTags = append(expectedTags, tag)
			ctxKey := fmt.Sprintf("ctx-%d", i)
			switch kind {
			case protocol.CommandComputerToolCall:
				// Use distinct agent IDs per tool call so each blocks on its own worker concurrently.
				agentID := fmt.Sprintf("agent-tool-%d", i)
				stream.commands <- protocol.Command{
					Type:            protocol.CommandComputerToolCall,
					ProtocolVersion: protocol.Version,
					CommandID:       tag,
					RunnerID:        "comp-prop-reconn",
					ConnectionEpoch: 1,
					TenantID:        "ten-1",
					OwnerActorID:    "owner-1",
					AgentID:         agentID,
					Payload: mustJSON(map[string]any{
						"tool_session_id": "ts-" + tag,
						"server":          "browser",
						"tool_name":       "open",
						"arguments":       map[string]any{"tag": tag},
						"deadline_ms":     60000,
					}),
				}
			case protocol.CommandOperationPrepare:
				stream.commands <- protocol.Command{
					Type:                protocol.CommandOperationPrepare,
					ProtocolVersion:     protocol.Version,
					CommandID:           tag,
					RunnerID:            "comp-prop-reconn",
					TenantID:            "ten-1",
					AgentID:             "agent-1",
					RegistrationID:      "reg-1",
					OperationID:         "op-" + tag,
					ConnectionEpoch:     1,
					ExecutionLeaseID:    "lease-" + tag,
					WorkspaceGrantID:    "grant-1",
					RuntimeType:         "codex",
					OperationKind:       "run.start",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "inst-" + tag,
					ContextViewRef:      json.RawMessage(`{"view_digest":"sha256:prop"}`),
				}
			case protocol.CommandProviderPrepare:
				stream.commands <- protocol.Command{
					Type:                protocol.CommandProviderPrepare,
					ProtocolVersion:     protocol.Version,
					CommandID:           tag,
					RunnerID:            "comp-prop-reconn",
					TenantID:            "ten-1",
					AgentID:             "agent-1",
					ConnectionEpoch:     1,
					RuntimeType:         "codex",
					ExecutionContextKey: ctxKey,
					Payload: mustJSON(map[string]any{
						"prepare_id": "pp-" + tag,
						"runtime":    map[string]any{"type": "codex"},
					}),
				}
			case protocol.CommandSessionCompact:
				parkedMu.Lock()
				parkedByKey[ctxKey] = &propCoreBlockingParkedSession{
					tag:     tag,
					entered: entered,
					mu:      &errsMu,
					errs:    compactErrs,
				}
				parkedMu.Unlock()
				stream.commands <- protocol.Command{
					Type:                protocol.CommandSessionCompact,
					ProtocolVersion:     protocol.Version,
					CommandID:           tag,
					RunnerID:            "comp-prop-reconn",
					TenantID:            "ten-1",
					AgentID:             "agent-1",
					ConnectionEpoch:     1,
					RuntimeType:         "codex",
					ExecutionContextKey: ctxKey,
					Payload: mustJSON(map[string]any{
						"compact_id":   "cmp-" + tag,
						"instructions": "compact",
					}),
				}
			}
		}

		// Wait until every dispatched command has entered its blocking handler.
		seen := make(map[string]bool, len(expectedTags))
		deadline := time.After(2 * time.Second)
		for len(seen) < len(expectedTags) {
			select {
			case tag := <-entered:
				seen[tag] = true
			case <-deadline:
				rt.Fatalf("timed out waiting for handlers to enter: seen=%v want=%v", seen, expectedTags)
			}
		}

		// Terminate stream: runConnection must cancel connectionCtx & dispatch.ctx and return promptly.
		close(stream.commands)

		select {
		case err := <-connDone:
			_ = err
		case <-time.After(2 * time.Second):
			rt.Fatalf("runConnection deadlocked waiting on dispatched workers after stream EOF (kinds=%v)", kinds)
		}

		waitDone := make(chan struct{})
		go func() {
			defer close(waitDone)
			d.WaitForOperations()
		}()
		select {
		case <-waitDone:
		case <-time.After(2 * time.Second):
			rt.Fatalf("WaitForOperations deadlocked after runConnection exit (kinds=%v)", kinds)
		}

		browserTools.mu.Lock()
		for tag, gotErr := range browserTools.errs {
			if !errors.Is(gotErr, context.Canceled) {
				browserTools.mu.Unlock()
				rt.Fatalf("browser handler %s observed err=%v, want context.Canceled", tag, gotErr)
			}
		}
		browserTools.mu.Unlock()

		resolver.mu.Lock()
		for tag, gotErr := range resolver.errs {
			if !errors.Is(gotErr, context.Canceled) {
				resolver.mu.Unlock()
				rt.Fatalf("resolver handler %s observed err=%v, want context.Canceled", tag, gotErr)
			}
		}
		resolver.mu.Unlock()

		errsMu.Lock()
		for tag, gotErr := range compactErrs {
			if !errors.Is(gotErr, context.Canceled) {
				errsMu.Unlock()
				rt.Fatalf("compact handler %s observed err=%v, want context.Canceled", tag, gotErr)
			}
		}
		errsMu.Unlock()
	})
}

// TestPropertyGoogleDirectGmailDraftWhitespaceBodyFallback_3b4e23b4a covers bug class
// "google-direct-gmail-draft-whitespace-body-fallback" (commit 3b4e23b4a).
func TestPropertyGoogleDirectGmailDraftWhitespaceBodyFallback_3b4e23b4a(t *testing.T) {
	t.Parallel()
	whitespaceRunes := []string{" ", "\t", "\r", "\n", "\v", "\f", "\u00a0", "\u2003", "\u3000"}

	genUnicodeWhitespace := func(rt *rapid.T, label string) string {
		n := rapid.IntRange(0, 8).Draw(rt, label+"_len")
		var b strings.Builder
		for range n {
			b.WriteString(rapid.SampledFrom(whitespaceRunes).Draw(rt, label+"_ws"))
		}
		return b.String()
	}

	genBodyText := func(rt *rapid.T, label string) string {
		kind := rapid.IntRange(0, 3).Draw(rt, label+"_kind")
		switch kind {
		case 0:
			return ""
		case 1:
			return genUnicodeWhitespace(rt, label+"_ws")
		case 2:
			pre := genUnicodeWhitespace(rt, label+"_pre")
			suf := genUnicodeWhitespace(rt, label+"_suf")
			core := rapid.OneOf(
				rapid.StringMatching(`[A-Za-z0-9.,!?-]{1,16}`),
				rapid.Just("\u4e2d\u6587\u6d4b\u8bd5"),
			).Draw(rt, label+"_core")
			return pre + core + suf
		default:
			return rapid.String().Draw(rt, label+"_arb")
		}
	}

	rapid.Check(t, func(rt *rapid.T) {
		bodyText := genBodyText(rt, "body_text")
		body := genBodyText(rt, "body")
		subject := rapid.String().Draw(rt, "subject")
		threadID := rapid.StringMatching(`[a-z0-9_-]{0,12}`).Draw(rt, "thread_id")

		raw, err := json.Marshal(map[string]any{
			"to":        []string{"alice@example.test"},
			"subject":   subject,
			"body_text": bodyText,
			"body":      body,
			"thread_id": threadID,
		})
		if err != nil {
			rt.Fatalf("marshal draft args: %v", err)
		}

		got, err := decodeGmailDraftArgs(raw)
		if err != nil {
			rt.Fatalf("decodeGmailDraftArgs failed: %v", err)
		}

		if strings.TrimSpace(bodyText) == "" {
			if got.BodyText != body {
				rt.Fatalf("whitespace-only body_text=%q did not fall back to body=%q, got %q", bodyText, body, got.BodyText)
			}
		} else if got.BodyText != bodyText {
			rt.Fatalf("non-whitespace body_text=%q was not preserved, got %q", bodyText, got.BodyText)
		}
		if got.Subject != subject || got.ThreadID != threadID {
			rt.Fatalf("metadata mismatch: got subject=%q thread=%q", got.Subject, got.ThreadID)
		}
	})
}

type propCoreRoundTripFunc func(*http.Request) (*http.Response, error)

func (f propCoreRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

// TestPropertyGoogleDirectInjectedClockTimeout_34809fe5d covers bug class
// "daemon-google-direct-injected-clock-timeout" (commit 34809fe5d).
func TestPropertyGoogleDirectInjectedClockTimeout_34809fe5d(t *testing.T) {
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	var httpHits atomic.Int64
	var waitForDeadline atomic.Bool
	var lastDeadlineMu sync.Mutex
	var lastDeadline time.Time
	var lastHasDeadline bool
	var lastCtxErrAtEntry error

	httpClient := &http.Client{
		Transport: propCoreRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			httpHits.Add(1)
			dl, ok := r.Context().Deadline()
			entryErr := r.Context().Err()
			lastDeadlineMu.Lock()
			lastDeadline = dl
			lastHasDeadline = ok
			lastCtxErrAtEntry = entryErr
			lastDeadlineMu.Unlock()

			if entryErr != nil {
				return nil, entryErr
			}
			if waitForDeadline.Load() {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Status:     "200 OK",
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"messages":[{"id":"m1","threadId":"t1"}],"resultSizeEstimate":1}`)),
				Request:    r,
			}, nil
		}),
	}

	ep, err := googleoauth.TestEndpoints(googleoauth.Endpoints{
		TokenURL:  "http://127.0.0.1:1/token",
		RevokeURL: "http://127.0.0.1:1/revoke",
		GmailBase: "http://127.0.0.1:1",
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}

	var clockMu sync.Mutex
	injectedNow := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return injectedNow
	}

	store := googleoauth.NewFileStore(t.TempDir(), googleoauth.WithPrivateFSOnly())
	if err := store.Save(context.Background(), googleoauth.Record{
		Credentials: googleoauth.Credentials{
			ClientID:     "555666777888-prop.apps.googleusercontent.com",
			ClientSecret: "prop-secret-1",
			Scopes:       []string{googleoauth.ScopeGmailReadonly},
			AccountEmail: "owner@example.test",
		},
		Token: googleoauth.TokenSet{
			AccessToken:  "prop-access-token",
			RefreshToken: "prop-refresh-token",
			TokenType:    "Bearer",
			Scopes:       []string{googleoauth.ScopeGmailReadonly},
			// Zero ExpiresAt avoids triggering refresh regardless of injectedNow year.
		},
	}); err != nil {
		t.Fatalf("seed store: %v", err)
	}

	mgr, err := googleoauth.NewManager(
		store,
		googleoauth.WithEndpoints(ep),
		googleoauth.WithClock(nowFn),
		googleoauth.WithHTTPClient(httpClient),
	)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	d := &Daemon{
		computerID:      "comp-prop-gd",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		googleOAuth:     mgr,
		now:             nowFn,
	}

	t.Run("ExpiryDecisionAndExecutionFollowInjectedClock", func(t *testing.T) {
		waitForDeadline.Store(false)
		rapid.Check(t, func(rt *rapid.T) {
			// Pick injected now across past (2020), present (~2026), and future (2035).
			year := rapid.SampledFrom([]int{2020, 2022, 2026, 2030, 2035}).Draw(rt, "year")
			offsetSec := rapid.IntRange(0, 86400).Draw(rt, "offset_s")
			now := time.Date(year, 6, 15, 0, 0, 0, 0, time.UTC).Add(time.Duration(offsetSec) * time.Second)
			clockMu.Lock()
			injectedNow = now
			clockMu.Unlock()

			expired := rapid.Bool().Draw(rt, "expired")
			var expiresAt time.Time
			if expired {
				negMs := rapid.Int64Range(0, 3_600_000).Draw(rt, "neg_ms")
				expiresAt = now.Add(-time.Duration(negMs) * time.Millisecond)
			} else {
				// Positive budget derived from expiresAt.Sub(now), even if wall-clock expiresAt is in 2020!
				posSec := rapid.IntRange(5, 3600).Draw(rt, "pos_s")
				expiresAt = now.Add(time.Duration(posSec) * time.Second)
			}

			frame := wire.CapabilityGoogleDirect{
				ProtocolVersion: wire.ProtocolVersion,
				CommandID:       "cmd-clock",
				RunnerID:        "comp-prop-gd",
				TenantID:        "tenant-1",
				OwnerActorID:    "actor-1",
				ConnectionEpoch: 1,
				ExpiresAt:       expiresAt.UTC().Format(time.RFC3339Nano),
				Type:            wire.TypeExecute,
				Kind:            wire.KindGoogleDirect,
				Action:          "gmail_list",
			}
			payload, _ := json.Marshal(frame)
			stream := &lockedTestStream{}
			hitsBefore := httpHits.Load()

			if err := d.handleGoogleDirectCommand(context.Background(), stream, protocol.Command{
				Type:            protocol.CommandCapabilityGoogleDirect,
				ProtocolVersion: protocol.Version,
				CommandID:       frame.CommandID,
				RunnerID:        frame.RunnerID,
				ConnectionEpoch: frame.ConnectionEpoch,
				Payload:         payload,
			}); err != nil {
				rt.Fatalf("handleGoogleDirectCommand: %v", err)
			}
			events := stream.snapshot()
			if len(events) != 1 {
				rt.Fatalf("expected 1 event, got %d", len(events))
			}

			if expired {
				if httpHits.Load() != hitsBefore {
					rt.Fatalf("expired command executed upstream HTTP request")
				}
				if events[0].Type != protocol.EventCapabilityGoogleDirectFailed {
					rt.Fatalf("expired command event = %s, want failed", events[0].Type)
				}
				var failed wire.CapabilityGoogleDirectFailed
				if err := json.Unmarshal(events[0].Payload, &failed); err != nil {
					rt.Fatalf("unmarshal failed: %v", err)
				}
				if failed.Error.Code != "GOOGLE_DIRECT_EXPIRED" {
					rt.Fatalf("expired error code = %q, want GOOGLE_DIRECT_EXPIRED", failed.Error.Code)
				}
			} else {
				if httpHits.Load() != hitsBefore+1 {
					rt.Fatalf("valid command under injected clock (year=%d) did not execute HTTP request", year)
				}
				if events[0].Type != protocol.EventCapabilityGoogleDirectSucceeded {
					rt.Fatalf("valid command under injected clock (year=%d) failed: %s", year, string(events[0].Payload))
				}
			}
		})
	})

	t.Run("TimeoutDurationDerivedFromExpiresAtSubNow", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			// Use a past/future year so wall-clock WithDeadline would expire immediately (2019/2020)
			// or stretch years into the future (2032), whereas WithTimeout(expiresAt.Sub(now))
			// derives the exact positive delta from the injected clock.
			year := rapid.SampledFrom([]int{2019, 2020, 2032}).Draw(rt, "year")
			now := time.Date(year, 3, 1, 10, 0, 0, 0, time.UTC)
			clockMu.Lock()
			injectedNow = now
			clockMu.Unlock()

			testRealExpiry := rapid.IntRange(0, 4).Draw(rt, "expiry_bucket") == 0
			var budget time.Duration
			if testRealExpiry {
				// 15..25ms in-process RoundTripper enters synchronously in microseconds,
				// avoiding TCP scheduling flakes while still completing quickly.
				budget = time.Duration(rapid.IntRange(15, 25).Draw(rt, "short_budget_ms")) * time.Millisecond
				waitForDeadline.Store(true)
			} else {
				// Stay below GmailClient's 30s per-request HTTP timeout so the callCtx deadline
				// from expiresAt.Sub(now) is observable directly on r.Context().Deadline().
				budget = time.Duration(rapid.IntRange(1_000, 25_000).Draw(rt, "long_budget_ms")) * time.Millisecond
				waitForDeadline.Store(false)
			}
			expiresAt := now.Add(budget)

			frame := wire.CapabilityGoogleDirect{
				ProtocolVersion: wire.ProtocolVersion,
				CommandID:       "cmd-timeout-delta",
				RunnerID:        "comp-prop-gd",
				TenantID:        "tenant-1",
				OwnerActorID:    "actor-1",
				ConnectionEpoch: 1,
				ExpiresAt:       expiresAt.UTC().Format(time.RFC3339Nano),
				Type:            wire.TypeExecute,
				Kind:            wire.KindGoogleDirect,
				Action:          "gmail_list",
			}
			payload, _ := json.Marshal(frame)
			stream := &lockedTestStream{}
			hitsBefore := httpHits.Load()

			beforeWall := time.Now()
			if err := d.handleGoogleDirectCommand(context.Background(), stream, protocol.Command{
				Type:            protocol.CommandCapabilityGoogleDirect,
				ProtocolVersion: protocol.Version,
				CommandID:       frame.CommandID,
				RunnerID:        frame.RunnerID,
				ConnectionEpoch: frame.ConnectionEpoch,
				Payload:         payload,
			}); err != nil {
				rt.Fatalf("handleGoogleDirectCommand: %v", err)
			}
			afterWall := time.Now()

			if httpHits.Load() <= hitsBefore {
				rt.Fatalf("request never reached transport under injected clock (year=%d, budget=%v)", year, budget)
			}

			lastDeadlineMu.Lock()
			gotDL := lastDeadline
			gotHasDL := lastHasDeadline
			gotEntryErr := lastCtxErrAtEntry
			lastDeadlineMu.Unlock()

			if !gotHasDL {
				rt.Fatalf("expected call context to carry a deadline derived from expiresAt.Sub(now)")
			}
			if gotEntryErr != nil {
				rt.Fatalf("context already expired on transport entry (year=%d, budget=%v): %v", year, budget, gotEntryErr)
			}
			// Deadline must match wall-clock [beforeWall + budget, afterWall + budget] within small scheduling slack,
			// never wall-clock expiresAt (which is years in the past/future).
			minExpectedDL := beforeWall.Add(budget).Add(-5 * time.Millisecond)
			maxExpectedDL := afterWall.Add(budget).Add(50 * time.Millisecond)
			if gotDL.Before(minExpectedDL) || gotDL.After(maxExpectedDL) {
				rt.Fatalf("context deadline %v outside expected [%v, %v] for year=%d budget=%v",
					gotDL, minExpectedDL, maxExpectedDL, year, budget)
			}

			events := stream.snapshot()
			if testRealExpiry {
				if len(events) != 1 || events[0].Type != protocol.EventCapabilityGoogleDirectFailed {
					rt.Fatalf("expected failed timeout event, got %+v", events)
				}
				var failed wire.CapabilityGoogleDirectFailed
				_ = json.Unmarshal(events[0].Payload, &failed)
				if failed.Error.Code != "GOOGLE_DIRECT_EXPIRED" {
					rt.Fatalf("timeout code = %q, want GOOGLE_DIRECT_EXPIRED", failed.Error.Code)
				}
			} else {
				if len(events) != 1 || events[0].Type != protocol.EventCapabilityGoogleDirectSucceeded {
					rt.Fatalf("expected success event for long budget %v (year=%d), got %+v", budget, year, events)
				}
			}
		})
	})
}

type propCoreFakeGoogleStore struct {
	mu      sync.Mutex
	record  googleoauth.Record
	found   bool
	loadErr error
}

func (s *propCoreFakeGoogleStore) Load(context.Context) (googleoauth.Record, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.loadErr != nil {
		return googleoauth.Record{}, false, s.loadErr
	}
	return s.record, s.found, nil
}

func (s *propCoreFakeGoogleStore) Save(context.Context, googleoauth.Record) error { return nil }
func (s *propCoreFakeGoogleStore) Delete(context.Context) error                   { return nil }
func (s *propCoreFakeGoogleStore) Backend() string                                { return "privatefs" }

// TestPropertyGoogleDirectHealthCancelGuard_dfd232a14 covers bug class
// "daemon-google-direct-health-cancel-guard" (commit dfd232a14).
func TestPropertyGoogleDirectHealthCancelGuard_dfd232a14(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 5, 18, 0, 0, 0, time.UTC)

	rapid.Check(t, func(rt *rapid.T) {
		statusMode := rapid.IntRange(0, 3).Draw(rt, "status_mode")
		store := &propCoreFakeGoogleStore{
			found: true,
			record: googleoauth.Record{
				Credentials: googleoauth.Credentials{
					ClientID:     "123456789012-health.apps.googleusercontent.com",
					AccountEmail: "owner@example.test",
					Scopes:       []string{googleoauth.ScopeGmailReadonly},
				},
				Token: googleoauth.TokenSet{
					AccessToken:  "valid-access",
					RefreshToken: "valid-refresh",
					Scopes:       []string{googleoauth.ScopeGmailReadonly},
					ExpiresAt:    fixedNow.Add(time.Hour),
				},
			},
		}
		statusCanceled := false
		switch statusMode {
		case 0:
			// Status succeeds.
		case 1:
			statusCanceled = true
			store.loadErr = fmt.Errorf("store read: %w", context.Canceled)
		case 2:
			statusCanceled = true
			store.loadErr = fmt.Errorf("store read: %w", context.DeadlineExceeded)
		default:
			// Non-cancellation store error still returns ok=true with LastError populated.
			store.loadErr = errors.New("corrupt disk header")
		}

		execKind := rapid.IntRange(0, 8).Draw(rt, "exec_kind")
		var execErr error
		isAuthErr := false
		switch execKind {
		case 0:
			execErr = nil
		case 1:
			execErr = errors.New("upstream network reset")
		case 2:
			execErr = context.DeadlineExceeded
		case 3:
			execErr = googleoauth.ErrResponseTooLarge
		case 4:
			execErr = &googleoauth.APIError{Service: "gmail", StatusCode: http.StatusInternalServerError, Code: "INTERNAL", Message: "boom", Retryable: true}
		case 5:
			isAuthErr = true
			execErr = fmt.Errorf("refresh: %w", googleoauth.ErrTokenRevoked)
		case 6:
			isAuthErr = true
			execErr = fmt.Errorf("call: %w", &googleoauth.APIError{Service: "gmail", StatusCode: http.StatusUnauthorized, Code: "UNAUTHENTICATED", Message: "invalid"})
		case 7:
			isAuthErr = true
			execErr = fmt.Errorf("auth: %w", googleoauth.ErrNotConnected)
		default:
			isAuthErr = true
			execErr = fmt.Errorf("auth: %w", googleoauth.ErrNotConfigured)
		}

		mgr, err := googleoauth.NewManager(store, googleoauth.WithClock(func() time.Time { return fixedNow }))
		if err != nil {
			rt.Fatalf("NewManager: %v", err)
		}
		d := &Daemon{
			googleOAuth: mgr,
			now:         func() time.Time { return fixedNow },
		}

		health, ok := d.collectGoogleDirectTokenHealth(context.Background(), execErr)
		if statusCanceled && !isAuthErr {
			if ok {
				rt.Fatalf("expected ok=false when Status canceled and execErr=%v, got health=%+v", execErr, health)
			}
			if !reflect.DeepEqual(health, wire.GoogleDirectTokenHealth{}) {
				rt.Fatalf("expected zero health when ok=false, got %+v", health)
			}
			return
		}
		if !ok {
			rt.Fatalf("expected ok=true for statusMode=%d execKind=%d, got ok=false", statusMode, execKind)
		}
		if isAuthErr && health.TokenHealthy {
			rt.Fatalf("expected TokenHealthy=false for auth error %v, got true", execErr)
		}
		if statusMode == 0 && !isAuthErr && (!health.Configured || !health.Connected || !health.TokenHealthy) {
			rt.Fatalf("expected healthy status when Status succeeded and no auth error, got %+v", health)
		}
	})
}

// TestPropertyLocalAiControlSnapshotIsolationAndFIFOLog_6b73e87b5 covers bug class
// "daemon-local-ai-control-snapshot-isolation-and-fifo-log" (commit 6b73e87b5).
func TestPropertyLocalAiControlSnapshotIsolationAndFIFOLog_6b73e87b5(t *testing.T) {
	t.Parallel()
	t.Run("SnapshotIsolationAndSortedPendingDecisions", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			ctrl := NewLocalAiController("comp-prop-ai")
			steps := rapid.IntRange(3, 12).Draw(rt, "steps")

			for step := range steps {
				mode := rapid.SampledFrom([]string{"off", "standard", "strict", "permissive"}).Draw(rt, "mode")
				catCount := rapid.IntRange(1, 4).Draw(rt, "cat_count")
				cats := make([]string, catCount)
				for i := range cats {
					cats[i] = fmt.Sprintf("CAT_%d_%d", step, i)
				}
				maxHigh := rapid.IntRange(0, 10).Draw(rt, "max_high")
				localCls := false

				polResp, err := ctrl.updatePolicy(&mode, cats, &maxHigh, &localCls, nil)
				if err != nil {
					rt.Fatalf("updatePolicy: %v", err)
				}
				// Mutate caller input and returned policy slice.
				cats[0] = "MUTATED_INPUT_CAT"
				if retCats, ok := polResp["block_categories"].([]string); ok && len(retCats) > 0 {
					retCats[0] = "MUTATED_RETURN_CAT"
				}

				entryCount := rapid.IntRange(1, 4).Draw(rt, "entry_count")
				entries := make([]LocalAiGlossaryEntry, entryCount)
				for i := range entries {
					entries[i] = LocalAiGlossaryEntry{
						Term:     fmt.Sprintf("Term-%d-%d", step, i),
						Category: "PROPRIETARY",
					}
				}
				glossResp, err := ctrl.updateGlossary(entries)
				if err != nil {
					rt.Fatalf("updateGlossary: %v", err)
				}
				entries[0].Term = "MUTATED_INPUT_TERM"
				if retEntries, ok := glossResp["entries"].([]LocalAiGlossaryEntry); ok && len(retEntries) > 0 {
					retEntries[0].Term = "MUTATED_RETURN_TERM"
				}

				// Insert pending decisions with unsorted random IDs.
				pendingCount := rapid.IntRange(1, 6).Draw(rt, "pending_count")
				ctrl.mu.Lock()
				ctrl.audit.EntityCounts["API_KEY"] = step + 1
				ctrl.pending = map[string]LocalAiPendingDecision{}
				ctrl.pendingOrder = nil
				for i := range pendingCount {
					id := fmt.Sprintf("dec-%s-%d", rapid.StringMatching(`[a-z0-9]{4}`).Draw(rt, "pid"), i)
					ctrl.pending[id] = LocalAiPendingDecision{
						DecisionID:   id,
						SessionID:    "sess-1",
						Reason:       "blocked",
						EntityCounts: map[string]int{"API_KEY": i + 1},
						Choices:      []string{"pseudonymize_and_send", "abort"},
					}
					ctrl.pendingOrder = append(ctrl.pendingOrder, id)
				}
				ctrl.mu.Unlock()

				st1 := ctrl.airlockStatus(context.Background())
				pol1 := st1["policy"].(LocalAiPolicyState)
				gloss1 := st1["glossary"].([]LocalAiGlossaryEntry)
				audit1 := st1["session_audit"].(LocalAiSessionAudit)
				pend1 := st1["pending_decisions"].([]LocalAiPendingDecision)

				// Verify pending_decisions is strictly sorted ascending by DecisionID.
				if !sort.SliceIsSorted(pend1, func(i, j int) bool { return pend1[i].DecisionID < pend1[j].DecisionID }) {
					rt.Fatalf("pending_decisions not sorted ascending by DecisionID: %+v", pend1)
				}
				// Verify earlier input/return mutations did not leak in.
				if pol1.BlockCategories[0] == "MUTATED_INPUT_CAT" || pol1.BlockCategories[0] == "MUTATED_RETURN_CAT" {
					rt.Fatalf("updatePolicy aliased block_categories: %v", pol1.BlockCategories)
				}
				if gloss1[0].Term == "MUTATED_INPUT_TERM" || gloss1[0].Term == "MUTATED_RETURN_TERM" {
					rt.Fatalf("updateGlossary aliased entries: %v", gloss1)
				}

				beforeJSON, _ := json.Marshal(st1)

				// Mutate every returned slice and map in st1.
				pol1.BlockCategories[0] = "MUTATED_STATUS_CAT"
				gloss1[0].Term = "MUTATED_STATUS_TERM"
				audit1.EntityCounts["POISON"] = 999
				audit1.EntityCounts["API_KEY"] = -1
				for i := range pend1 {
					pend1[i].EntityCounts["POISON"] = 777
					pend1[i].Choices[0] = "POISON"
				}

				st2 := ctrl.airlockStatus(context.Background())
				afterJSON, _ := json.Marshal(st2)
				if string(beforeJSON) != string(afterJSON) {
					rt.Fatalf("mutating airlockStatus() return value corrupted internal controller state")
				}
			}
		})
	})

	t.Run("DecisionsLogBoundedStrictFIFOEviction", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			ctrl := NewLocalAiController("comp-prop-fifo")
			// Seed close to cap so every rapid iteration exercises eviction across the 1024 boundary quickly.
			prefill := maxLocalAiDecisionsLog - 10
			modelOrder := make([]string, 0, prefill+64)
			modelLog := make(map[string]string, maxLocalAiDecisionsLog)

			ctrl.mu.Lock()
			for i := range prefill {
				id := fmt.Sprintf("seed-%04d", i)
				ctrl.decisionsLog[id] = "abort"
				ctrl.decisionsOrder = append(ctrl.decisionsOrder, id)
				modelOrder = append(modelOrder, id)
				modelLog[id] = "abort"
			}
			ctrl.mu.Unlock()

			extra := rapid.IntRange(15, 50).Draw(rt, "extra_submits")
			choices := []string{"pseudonymize_and_send", "fallback_local", "abort"}
			for i := range extra {
				id := fmt.Sprintf("live-%04d", i)
				choice := rapid.SampledFrom(choices).Draw(rt, "choice")
				ctrl.mu.Lock()
				ctrl.pending[id] = LocalAiPendingDecision{
					DecisionID:   id,
					SessionID:    "sess-fifo",
					Reason:       "blocked",
					EntityCounts: map[string]int{"PRIVATE_KEY": 1},
					Choices:      choices,
				}
				ctrl.pendingOrder = append(ctrl.pendingOrder, id)
				ctrl.mu.Unlock()

				if _, err := ctrl.submitDecision(id, choice); err != nil {
					rt.Fatalf("submitDecision(%s): %v", id, err)
				}

				// Advance FIFO reference model.
				evicted := ""
				if len(modelLog) >= maxLocalAiDecisionsLog {
					evicted = modelOrder[0]
					modelOrder = modelOrder[1:]
					delete(modelLog, evicted)
				}
				modelOrder = append(modelOrder, id)
				modelLog[id] = choice

				ctrl.mu.RLock()
				gotLen := len(ctrl.decisionsLog)
				gotOrderLen := len(ctrl.decisionsOrder)
				_, stillHasEvicted := ctrl.decisionsLog[evicted]
				gotChoice := ctrl.decisionsLog[id]
				ctrl.mu.RUnlock()

				if gotLen > maxLocalAiDecisionsLog || gotLen != len(modelLog) || gotOrderLen != gotLen {
					rt.Fatalf("decisionsLog size mismatch: len=%d orderLen=%d want=%d cap=%d", gotLen, gotOrderLen, len(modelLog), maxLocalAiDecisionsLog)
				}
				if evicted != "" && stillHasEvicted {
					rt.Fatalf("oldest decision %q was not evicted FIFO at step %d", evicted, i)
				}
				if gotChoice != choice {
					rt.Fatalf("decision %q choice = %q, want %q", id, gotChoice, choice)
				}
			}
			ctrl.mu.RLock()
			if !slices.Equal(ctrl.decisionsOrder, modelOrder) || !maps.Equal(ctrl.decisionsLog, modelLog) {
				ctrl.mu.RUnlock()
				rt.Fatalf("final decisionsLog diverged from strict FIFO model")
			}
			ctrl.mu.RUnlock()
		})
	})
}

// TestPropertyMemoryLedgerAckRetentionAndSlotClearing_6b73e87b5 covers bug class
// "daemon-memory-ledger-ack-retention-and-slot-clearing" (commit 6b73e87b5).
func TestPropertyMemoryLedgerAckRetentionAndSlotClearing_6b73e87b5(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		ledger := NewMemoryLedger()
		id := OperationIdentity{
			OperationID:    "op-prop-ledger",
			RegistrationID: "reg-1",
			AgentID:        "agent-1",
		}
		if _, err := ledger.Begin(context.Background(), id); err != nil {
			rt.Fatalf("Begin: %v", err)
		}

		var lastEmitted uint64
		var lastAcked uint64
		emittedPayloads := make(map[uint64]string)

		steps := rapid.IntRange(4, 12).Draw(rt, "steps")
		for step := range steps {
			opKind := rapid.IntRange(0, 3).Draw(rt, "op_kind")
			switch opKind {
			case 0, 1:
				// Append a batch of events (occasionally > 64 to exercise oversized backing-array release).
				batch := rapid.OneOf(
					rapid.IntRange(1, 6),
					rapid.IntRange(65, 70),
				).Draw(rt, "append_batch")
				for j := range batch {
					payload := fmt.Sprintf(`{"step":%d,"j":%d}`, step, j)
					ev, err := ledger.Append(context.Background(), id, protocol.Event{
						Type:    protocol.EventOperationEvent,
						Payload: json.RawMessage(payload),
					})
					if err != nil {
						rt.Fatalf("Append: %v", err)
					}
					lastEmitted++
					if ev.Sequence != lastEmitted {
						rt.Fatalf("Appended sequence = %d, want %d", ev.Sequence, lastEmitted)
					}
					emittedPayloads[ev.Sequence] = payload
				}
			case 2:
				// Late Ack (< lastAcked) is an idempotent no-op; future Ack (> lastEmitted) errors.
				if lastAcked > 0 && rapid.Bool().Draw(rt, "below_acked") {
					lowThrough := rapid.Uint64Range(0, lastAcked-1).Draw(rt, "low_seq")
					if err := ledger.Acknowledge(context.Background(), id, lowThrough); err != nil {
						rt.Fatalf("Acknowledge(%d) with acked=%d emitted=%d err=%v, want nil", lowThrough, lastAcked, lastEmitted, err)
					}
				} else if badThrough := lastEmitted + rapid.Uint64Range(1, 50).Draw(rt, "high_delta"); !errors.Is(ledger.Acknowledge(context.Background(), id, badThrough), ErrLedgerIdentityConflict) {
					rt.Fatalf("Acknowledge(%d) with acked=%d emitted=%d want ErrLedgerIdentityConflict", badThrough, lastAcked, lastEmitted)
				}
			default:
				// Valid monotonic Acknowledge in [lastAcked, lastEmitted].
				through := rapid.Uint64Range(lastAcked, lastEmitted).Draw(rt, "ack_through")

				ledger.mu.Lock()
				preCap := cap(ledger.operations[id.OperationID].events)
				ledger.mu.Unlock()

				if err := ledger.Acknowledge(context.Background(), id, through); err != nil {
					rt.Fatalf("Acknowledge(%d) failed: %v", through, err)
				}
				lastAcked = through

				// Verify oversized empty backing array release (cap > 64 -> nil).
				ledger.mu.Lock()
				op := ledger.operations[id.OperationID]
				if lastAcked == lastEmitted && preCap > 64 {
					if op.events != nil || cap(op.events) != 0 {
						ledger.mu.Unlock()
						rt.Fatalf("fully acked slice with prior cap=%d was not reset to nil (len=%d cap=%d)", preCap, len(op.events), cap(op.events))
					}
				}
				ledger.mu.Unlock()
			}

			// Verify invariants after every step.
			replayed, err := ledger.Replay(context.Background(), []string{id.OperationID})
			if err != nil {
				rt.Fatalf("Replay: %v", err)
			}
			wantCount := int(lastEmitted - lastAcked)
			if len(replayed) != wantCount {
				rt.Fatalf("Replay count = %d, want %d (acked=%d emitted=%d)", len(replayed), wantCount, lastAcked, lastEmitted)
			}
			for i, ev := range replayed {
				wantSeq := lastAcked + uint64(i) + 1
				if ev.Sequence != wantSeq {
					rt.Fatalf("Replay[%d].Sequence = %d, want %d", i, ev.Sequence, wantSeq)
				}
				if string(ev.Payload) != emittedPayloads[wantSeq] {
					rt.Fatalf("Replay[%d].Payload = %s, want %s", i, ev.Payload, emittedPayloads[wantSeq])
				}
			}

			ledger.mu.Lock()
			op := ledger.operations[id.OperationID]
			sumBytes := 0
			for _, le := range op.events {
				sumBytes += le.size
			}
			if op.eventBytes != sumBytes {
				ledger.mu.Unlock()
				rt.Fatalf("op.eventBytes = %d, want exact sum %d", op.eventBytes, sumBytes)
			}
			// Check vacated backing slots are zeroed.
			if op.events != nil {
				full := op.events[:cap(op.events)]
				for idx := len(op.events); idx < len(full); idx++ {
					if full[idx].size != 0 || full[idx].event.Sequence != 0 || full[idx].event.Payload != nil || full[idx].event.Type != "" {
						ledger.mu.Unlock()
						rt.Fatalf("vacated backing slot %d was not zeroed: %+v", idx, full[idx])
					}
				}
			}
			ledger.mu.Unlock()
		}
	})
}

// TestPropertyTTSStreamEntryIdentityUnregister_6b73e87b5 covers bug class
// "daemon-tts-stream-entry-identity-unregister" (commit 6b73e87b5).
func TestPropertyTTSStreamEntryIdentityUnregister_6b73e87b5(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		d := &Daemon{ttsStreams: make(map[string]*ttsStreamEntry)}
		idPool := []string{"cmd-1", "cmd-2", "cmd-3", "cmd-4"}

		type trackedEntry struct {
			id       string
			entry    *ttsStreamEntry
			canceled *atomic.Bool
		}
		var allEntries []trackedEntry
		model := make(map[string]trackedEntry)

		steps := rapid.IntRange(10, 40).Draw(rt, "steps")
		for range steps {
			op := rapid.IntRange(0, 3).Draw(rt, "op")
			switch op {
			case 0, 1:
				// Register (potentially replacing an existing entry under the same commandID).
				id := rapid.SampledFrom(idPool).Draw(rt, "reg_id")
				canceled := &atomic.Bool{}
				entry := &ttsStreamEntry{cancel: func() { canceled.Store(true) }}

				d.ttsStreamsMu.Lock()
				if prev, exists := d.ttsStreams[id]; exists && prev != nil && prev.cancel != nil {
					prev.cancel()
				}
				d.ttsStreams[id] = entry
				d.ttsStreamsMu.Unlock()

				te := trackedEntry{id: id, entry: entry, canceled: canceled}
				allEntries = append(allEntries, te)
				model[id] = te

			case 2:
				// Unregister an arbitrary historical (often stale/replaced) entry or nil/empty.
				if len(allEntries) == 0 || rapid.IntRange(0, 7).Draw(rt, "edge") == 0 {
					d.unregisterTtsStream("", nil)
					d.unregisterTtsStream("cmd-1", nil)
				} else {
					pick := rapid.SampledFrom(allEntries).Draw(rt, "unreg_pick")
					d.unregisterTtsStream(pick.id, pick.entry)
					if cur, ok := model[pick.id]; ok && cur.entry == pick.entry {
						delete(model, pick.id)
					}
				}

			default:
				// cancelAllTtsStreams must empty ttsStreams and cancel every active entry.
				activeBefore := maps.Clone(model)
				d.cancelAllTtsStreams()
				model = make(map[string]trackedEntry)

				for id, te := range activeBefore {
					if !te.canceled.Load() {
						rt.Fatalf("cancelAllTtsStreams did not invoke cancel callback for active entry %s", id)
					}
				}
				d.ttsStreamsMu.Lock()
				remaining := len(d.ttsStreams)
				d.ttsStreamsMu.Unlock()
				if remaining != 0 {
					rt.Fatalf("ttsStreams not empty after cancelAllTtsStreams: len=%d", remaining)
				}
			}

			// Verify map matches pointer-identity reference model after every operation.
			d.ttsStreamsMu.Lock()
			if len(d.ttsStreams) != len(model) {
				d.ttsStreamsMu.Unlock()
				rt.Fatalf("len(ttsStreams)=%d, want %d", len(d.ttsStreams), len(model))
			}
			for id, want := range model {
				if got := d.ttsStreams[id]; got != want.entry {
					d.ttsStreamsMu.Unlock()
					rt.Fatalf("ttsStreams[%q] pointer mismatch: older unregister clobbered newer entry", id)
				}
			}
			d.ttsStreamsMu.Unlock()
		}
	})
}

// TestPropertyConnectionWelcomeEpochStateMachine_6b73e87b5 covers bug class
// "daemon-connection-welcome-epoch-state-machine" (commit 6b73e87b5).
func TestPropertyConnectionWelcomeEpochStateMachine_6b73e87b5(t *testing.T) {
	t.Parallel()
	t.Run("SequentialTransitions", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			d := &Daemon{}
			wantSeen := false
			var wantEpoch uint64
			var wantTime time.Time

			verify := func() {
				seen, ep, ts := d.connectionWelcomeState()
				if seen != wantSeen || ep != wantEpoch || !ts.Equal(wantTime) {
					rt.Fatalf("connectionWelcomeState() = (%v, %d, %v), want (%v, %d, %v)", seen, ep, ts, wantSeen, wantEpoch, wantTime)
				}
				queries := []uint64{0, 1, wantEpoch, wantEpoch + 1, rapid.Uint64().Draw(rt, "query_epoch")}
				for _, q := range queries {
					wantValid := wantSeen && q == wantEpoch
					if got := d.validConnectionEpoch(q); got != wantValid {
						rt.Fatalf("validConnectionEpoch(%d) = %v, want %v (seen=%v epoch=%d)", q, got, wantValid, wantSeen, wantEpoch)
					}
				}
			}

			verify()
			steps := rapid.IntRange(5, 30).Draw(rt, "steps")
			baseTime := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
			for i := range steps {
				if rapid.Bool().Draw(rt, "do_set") {
					ep := rapid.Uint64Range(0, 1_000_000).Draw(rt, "epoch")
					ts := baseTime.Add(time.Duration(i+1) * time.Second)
					d.setConnectionWelcome(ep, ts)
					wantSeen, wantEpoch, wantTime = true, ep, ts
				} else {
					d.resetConnectionWelcome()
					wantSeen, wantEpoch, wantTime = false, 0, time.Time{}
				}
				verify()
			}
		})
	})

	t.Run("ConcurrentReadersAndWritersRaceFree", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			d := &Daemon{}
			epochs := rapid.SliceOfN(rapid.Uint64Range(1, 500), 4, 16).Draw(rt, "epochs")
			baseTime := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

			var wg sync.WaitGroup
			done := make(chan struct{})

			// Concurrent readers checking internal consistency under -race.
			errCh := make(chan string, 4)
			for range 2 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for {
						select {
						case <-done:
							return
						default:
							seen, ep, ts := d.connectionWelcomeState()
							if !seen && (ep != 0 || !ts.IsZero()) {
								select {
								case errCh <- fmt.Sprintf("torn reset state: seen=false ep=%d ts=%v", ep, ts):
								default:
								}
								return
							}
							if seen && ts.IsZero() {
								select {
								case errCh <- fmt.Sprintf("torn set state: seen=true ep=%d ts=zero", ep):
								default:
								}
								return
							}
							_ = d.validConnectionEpoch(ep)
							_ = d.validConnectionEpoch(ep + 1)
						}
					}
				}()
			}

			for i, ep := range epochs {
				if i%3 == 2 {
					d.resetConnectionWelcome()
				} else {
					d.setConnectionWelcome(ep, baseTime.Add(time.Duration(i+1)*time.Millisecond))
				}
			}
			close(done)
			wg.Wait()

			select {
			case msg := <-errCh:
				rt.Fatal(msg)
			default:
			}
		})
	})
}

// TestPropertyDrainReasonPreservationAndAckWait_4fc2b2e5b covers bug class
// "daemon-drain-reason-preservation-and-ack-wait" (commit 4fc2b2e5b).
func TestPropertyDrainReasonPreservationAndAckWait_4fc2b2e5b(t *testing.T) {
	t.Parallel()
	t.Run("DrainWithReasonPreservesExistingAndDefaultsEmpty", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			d := &Daemon{
				activeOperations:   make(map[string]*activeOperation),
				preparedOperations: make(map[string]*preparedOperation),
				providerPrepares:   make(map[string]*providerPrepare),
				sessionCompacts:    make(map[string]*sessionCompact),
				ttsStreams:         make(map[string]*ttsStreamEntry),
				herdrCoreStreams:   make(map[string]*herdrCoreAttachBridge),
			}

			opCount := rapid.IntRange(0, 10).Draw(rt, "op_count")
			type opSpec struct {
				id       string
				pre      string
				canceled *atomic.Bool
			}
			specs := make([]opSpec, opCount)
			for i := range specs {
				id := fmt.Sprintf("op-%d", i)
				pre := rapid.SampledFrom([]string{"", "user_cancel", "timeout_cancel", "prior_reason"}).Draw(rt, "pre_reason")
				canceled := &atomic.Bool{}
				d.activeOperations[id] = &activeOperation{
					identity: OperationIdentity{OperationID: id},
					reason:   pre,
					cancel:   func(error) { canceled.Store(true) },
				}
				specs[i] = opSpec{id: id, pre: pre, canceled: canceled}
			}

			drainReason := rapid.OneOf(
				rapid.Just(""),
				rapid.Just(DesktopQuitStopTasksReason),
				rapid.StringMatching(`[a-z0-9_ -]{1,24}`),
			).Draw(rt, "drain_reason")

			d.DrainWithReason(drainReason)

			d.admissionMu.Lock()
			closing := d.closing
			draining := d.draining
			d.admissionMu.Unlock()
			if !closing || !draining {
				rt.Fatalf("DrainWithReason did not set closing=%v draining=%v", closing, draining)
			}

			wantFallback := drainReason
			if wantFallback == "" {
				wantFallback = defaultShutdownReason
			}
			for _, sp := range specs {
				if !sp.canceled.Load() {
					rt.Fatalf("active operation %s was not canceled by DrainWithReason", sp.id)
				}
				gotReason := d.activeOperations[sp.id].reason
				want := sp.pre
				if want == "" {
					want = wantFallback
				}
				if gotReason != want {
					rt.Fatalf("op %s reason = %q, want %q (pre=%q drain=%q)", sp.id, gotReason, want, sp.pre, drainReason)
				}
			}
		})
	})

	t.Run("DrainAndWaitWaitsForOperationsAndAckWhenConnected", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			connected := rapid.Bool().Draw(rt, "connected")
			unackedCount := rapid.IntRange(0, 3).Draw(rt, "unacked_count")
			ackArrives := rapid.Bool().Draw(rt, "ack_arrives")

			ledger := NewMemoryLedger()
			d := &Daemon{
				ledger:             ledger,
				activeOperations:   make(map[string]*activeOperation),
				preparedOperations: make(map[string]*preparedOperation),
				providerPrepares:   make(map[string]*providerPrepare),
				sessionCompacts:    make(map[string]*sessionCompact),
				ttsStreams:         make(map[string]*ttsStreamEntry),
				herdrCoreStreams:   make(map[string]*herdrCoreAttachBridge),
			}
			if connected {
				d.setGatewayState("connected")
			} else {
				d.setGatewayState(rapid.SampledFrom([]string{"disconnected", "reconnecting", ""}).Draw(rt, "gw_state"))
			}

			ids := make([]OperationIdentity, unackedCount)
			for i := range unackedCount {
				id := OperationIdentity{
					OperationID:    fmt.Sprintf("op-ack-%d", i),
					RegistrationID: "reg-1",
					AgentID:        "agent-1",
				}
				ids[i] = id
				if _, err := ledger.Begin(context.Background(), id); err != nil {
					rt.Fatalf("Begin: %v", err)
				}
				if _, err := ledger.Append(context.Background(), id, protocol.Event{
					Type:    protocol.EventOperationCancelled,
					Payload: json.RawMessage(`{"reason":"desktop_quit_stop_tasks"}`),
				}); err != nil {
					rt.Fatalf("Append: %v", err)
				}
			}

			// Simulate one active operation goroutine tracked by operationWG.
			opCtx, opCancel := context.WithCancelCause(context.Background())
			opFinished := atomic.Bool{}
			workerDone := make(chan struct{})
			d.activeOperations["op-worker"] = &activeOperation{
				identity: OperationIdentity{OperationID: "op-worker"},
				cancel:   opCancel,
			}
			d.operationWG.Add(1)
			go func() {
				defer close(workerDone)
				defer d.operationWG.Done()
				<-opCtx.Done()
				opFinished.Store(true)
			}()

			drainCtx, cancelDrain := context.WithTimeout(context.Background(), 5*time.Second)
			var helperWG sync.WaitGroup
			defer func() {
				cancelDrain()
				opCancel(nil)
				d.operationWG.Wait()
				helperWG.Wait()
			}()

			if connected && unackedCount > 0 {
				helperWG.Add(1)
				if ackArrives {
					go func() {
						defer helperWG.Done()
						select {
						case <-workerDone:
						case <-drainCtx.Done():
							return
						}
						timer := time.NewTimer(5 * time.Millisecond)
						defer timer.Stop()
						select {
						case <-timer.C:
						case <-drainCtx.Done():
							return
						}
						for _, id := range ids {
							_ = ledger.Acknowledge(context.Background(), id, 1)
						}
					}()
				} else {
					go func() {
						defer helperWG.Done()
						select {
						case <-workerDone:
						case <-drainCtx.Done():
							return
						}
						timer := time.NewTimer(15 * time.Millisecond)
						defer timer.Stop()
						select {
						case <-timer.C:
							cancelDrain()
						case <-drainCtx.Done():
						}
					}()
				}
			}

			d.DrainAndWait(drainCtx, DesktopQuitStopTasksReason)
			drainErr := drainCtx.Err()

			if !opFinished.Load() {
				rt.Fatalf("DrainAndWait returned before WaitForOperations finished active worker")
			}
			d.activeMu.Lock()
			gotReason := d.activeOperations["op-worker"].reason
			d.activeMu.Unlock()
			if gotReason != DesktopQuitStopTasksReason {
				rt.Fatalf("op-worker reason = %q, want %q", gotReason, DesktopQuitStopTasksReason)
			}
			if connected && unackedCount > 0 {
				if ackArrives {
					if rem := ledger.Unacknowledged(); rem != 0 {
						rt.Fatalf("DrainAndWait returned early with %d unacknowledged events", rem)
					}
					if drainErr != nil {
						rt.Fatalf("DrainAndWait did not finish before ctx ended while waiting for acks: %v", drainErr)
					}
				} else {
					if !errors.Is(drainErr, context.Canceled) {
						rt.Fatalf("DrainAndWait returned without explicit ctx cancellation (err=%v)", drainErr)
					}
					if rem := ledger.Unacknowledged(); rem != unackedCount {
						rt.Fatalf("unacknowledged events = %d, want %d when ack never arrives", rem, unackedCount)
					}
				}
			} else if drainErr != nil {
				rt.Fatalf("DrainAndWait unexpectedly waited until ctx ended (connected=%v unacked=%d): %v", connected, unackedCount, drainErr)
			}
		})
	})

	t.Run("DrainAndWaitReturnsWhenCtxExpiresBeforeWorkerCompletes", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			ledger := NewMemoryLedger()
			d := &Daemon{
				ledger:             ledger,
				activeOperations:   make(map[string]*activeOperation),
				preparedOperations: make(map[string]*preparedOperation),
				providerPrepares:   make(map[string]*providerPrepare),
				sessionCompacts:    make(map[string]*sessionCompact),
				ttsStreams:         make(map[string]*ttsStreamEntry),
				herdrCoreStreams:   make(map[string]*herdrCoreAttachBridge),
			}
			d.setGatewayState("connected")

			opCanceled := make(chan struct{})
			releaseWorker := make(chan struct{})
			workerExited := atomic.Bool{}
			var cancelOnce sync.Once
			d.activeOperations["op-stuck"] = &activeOperation{
				identity: OperationIdentity{OperationID: "op-stuck"},
				cancel: func(error) {
					cancelOnce.Do(func() { close(opCanceled) })
				},
			}
			d.operationWG.Add(1)
			go func() {
				defer d.operationWG.Done()
				<-releaseWorker
				workerExited.Store(true)
			}()

			drainCtx, cancelDrain := context.WithCancel(context.Background())
			drainDone := make(chan struct{})
			var releaseOnce sync.Once
			release := func() {
				releaseOnce.Do(func() { close(releaseWorker) })
			}
			go func() {
				defer close(drainDone)
				d.DrainAndWait(drainCtx, DesktopQuitStopTasksReason)
			}()
			defer func() {
				cancelDrain()
				release()
				d.operationWG.Wait()
				cleanupTimer := time.NewTimer(2 * time.Second)
				defer cleanupTimer.Stop()
				select {
				case <-drainDone:
				case <-cleanupTimer.C:
					t.Error("cleanup timed out waiting for DrainAndWait to exit")
				}
				synctest.Wait()
			}()

			// Phase 1: DrainAndWait cancels op-stuck and stays blocked while the
			// worker is stuck and drainCtx is live, even across 10s of virtual time.
			synctest.Wait()
			select {
			case <-opCanceled:
			default:
				t.Fatal("DrainAndWait did not cancel active operation before waiting")
			}
			select {
			case <-drainDone:
				t.Fatal("DrainAndWait returned before drainCtx was canceled while active worker was still blocked")
			default:
			}

			time.Sleep(10 * time.Second)
			synctest.Wait()
			select {
			case <-drainDone:
				t.Fatal("DrainAndWait returned after virtual sleep before drainCtx was canceled while active worker was still blocked")
			default:
			}
			if workerExited.Load() {
				t.Fatal("blocked worker exited before releaseWorker closed")
			}

			// Phase 2: Canceling drainCtx unblocks DrainAndWait promptly even
			// though the active worker has not exited yet.
			cancelDrain()
			synctest.Wait()
			select {
			case <-drainDone:
			default:
				t.Fatal("DrainAndWait did not return promptly after drainCtx was canceled while worker remained blocked")
			}
			if !errors.Is(drainCtx.Err(), context.Canceled) {
				t.Fatalf("drainCtx.Err() = %v, want context.Canceled", drainCtx.Err())
			}
			if workerExited.Load() {
				t.Fatal("blocked worker exited before releaseWorker closed")
			}
			d.activeMu.Lock()
			gotReason := d.activeOperations["op-stuck"].reason
			d.activeMu.Unlock()
			if gotReason != DesktopQuitStopTasksReason {
				t.Fatalf("op-stuck reason = %q, want %q", gotReason, DesktopQuitStopTasksReason)
			}
		})
	})
}

// TestPropertyStaleEpochGuardBeforeContextView_57696b25e covers bug class
// "daemon-stale-epoch-guard-before-context-view" (commit 57696b25e).
func TestPropertyStaleEpochGuardBeforeContextView_57696b25e(t *testing.T) {
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	var viewHits atomic.Int64
	viewSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		viewHits.Add(1)
		http.NotFound(w, nil)
	}))
	t.Cleanup(viewSrv.Close)
	views := openTestViews(t)

	var iterSeq atomic.Int64

	rapid.Check(t, func(rt *rapid.T) {
		iter := iterSeq.Add(1)
		currentEpoch := rapid.Uint64Range(1, 500).Draw(rt, "current_epoch")
		// Generate a command epoch strictly different from currentEpoch.
		staleDelta := rapid.OneOf(
			rapid.Int64Range(-int64(currentEpoch), -1),
			rapid.Int64Range(1, 500),
		).Draw(rt, "stale_delta")
		cmdEpoch := uint64(int64(currentEpoch) + staleDelta)
		sameProcessWelcomed := rapid.Bool().Draw(rt, "same_process_welcomed")
		retainedInLedger := rapid.Bool().Draw(rt, "retained_in_ledger")
		retainedTerminal := rapid.Bool().Draw(rt, "retained_terminal")

		var resolveCalls atomic.Int64
		var providerStarts atomic.Int64

		d, err := newTestDaemon(t, Options{
			ComputerID:      "comp-prop-stale",
			ControlPlane:    fakeControlPlane{stream: &fakeStream{}},
			IdentityStore:   fakeStore{},
			ContextViews:    views,
			EnabledRuntimes: []string{"codex"},
			OperationResolver: funcOperationResolver(func(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
				resolveCalls.Add(1)
				return provider.OperationSpec{Provider: "codex", OperationKind: "run.start"}, nil
			}),
			Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
				providerStarts.Add(1)
				return fakeNativeRuntime{}, nil
			}},
		})
		if err != nil {
			rt.Fatalf("newTestDaemon: %v", err)
		}
		contentURL := viewSrv.URL + "/content"
		d.contentURL.Store(&contentURL)
		if sameProcessWelcomed {
			d.recordWelcomedEpoch(cmdEpoch)
		}
		d.setConnectionWelcome(currentEpoch, time.Now())

		// Optionally seed an unrelated active operation to verify occupancy stays unchanged.
		preActive := rapid.IntRange(0, 2).Draw(rt, "pre_active")
		for i := range preActive {
			id := fmt.Sprintf("other-op-%d-%d", iter, i)
			d.activeMu.Lock()
			d.activeOperations[id] = &activeOperation{
				identity: OperationIdentity{OperationID: id, TenantID: "ten-other", ExecutionContextKey: "ctx-other"},
				cancel:   func(error) {},
			}
			d.activeMu.Unlock()
		}

		digestBytes := sha256.Sum256([]byte(fmt.Sprintf("stale-view-%d", iter)))
		viewDigest := hex.EncodeToString(digestBytes[:])
		cmd := protocol.Command{
			Type:                protocol.CommandOperationStart,
			ProtocolVersion:     protocol.Version,
			CommandID:           fmt.Sprintf("cmd-stale-%d", iter),
			RunnerID:            "comp-prop-stale",
			TenantID:            "tenant-1",
			AgentID:             "agent-1",
			RegistrationID:      "reg-1",
			OperationID:         fmt.Sprintf("op-stale-%d", iter),
			ConnectionEpoch:     cmdEpoch,
			ExecutionLeaseID:    fmt.Sprintf("lease-%d", iter),
			WorkspaceGrantID:    "grant-1",
			RuntimeType:         "codex",
			OperationKind:       "run.start",
			ExecutionContextKey: fmt.Sprintf("ctx-stale-%d", iter),
			RuntimeInstanceID:   fmt.Sprintf("inst-%d", iter),
			ContextViewRef:      mustJSON(lingercontext.ViewRef{ViewDigest: viewDigest}),
		}

		var wantRetainedCount int
		if retainedInLedger {
			identity := operationIdentity(cmd)
			if _, err := d.ledger.Begin(context.Background(), identity); err != nil {
				rt.Fatalf("ledger.Begin: %v", err)
			}
			nEvents := rapid.IntRange(1, 3).Draw(rt, "retained_events")
			for j := range nEvents {
				if _, err := d.ledger.Append(context.Background(), identity, protocol.Event{
					Type:        protocol.EventOperationEvent,
					OperationID: cmd.OperationID,
					Payload:     json.RawMessage(fmt.Sprintf(`{"n":%d}`, j)),
				}); err != nil {
					rt.Fatalf("ledger.Append: %v", err)
				}
			}
			wantRetainedCount = nEvents
			if retainedTerminal {
				if _, err := d.ledger.Complete(context.Background(), identity, protocol.Event{
					Type:        protocol.EventOperationCompleted,
					OperationID: cmd.OperationID,
					Payload:     json.RawMessage(`{"ok":true}`),
				}); err != nil {
					rt.Fatalf("ledger.Complete: %v", err)
				}
				wantRetainedCount++
			}
		}

		stream := &fakeStream{}
		hitsBefore := viewHits.Load()

		if err := d.handleOperationStart(context.Background(), stream, cmd); err != nil {
			rt.Fatalf("handleOperationStart: %v", err)
		}
		d.WaitForOperations()

		if viewHits.Load() != hitsBefore {
			rt.Fatalf("ensureContextView was called on stale epoch (cmdEpoch=%d currentEpoch=%d)", cmdEpoch, currentEpoch)
		}
		if resolveCalls.Load() != 0 || providerStarts.Load() != 0 {
			rt.Fatalf("stale-epoch start launched execution: resolve=%d provider=%d", resolveCalls.Load(), providerStarts.Load())
		}
		if gotActive := d.ActiveOperationCount(); gotActive != preActive {
			rt.Fatalf("active operation occupancy changed from %d to %d", preActive, gotActive)
		}

		events := stream.snapshotEvents()
		if retainedInLedger {
			if len(events) != wantRetainedCount {
				rt.Fatalf("replayed %d retained events, want %d", len(events), wantRetainedCount)
			}
			for i, ev := range events {
				if ev.Sequence != uint64(i+1) {
					rt.Fatalf("replayed event %d sequence = %d, want %d", i, ev.Sequence, i+1)
				}
			}
			return
		}

		if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
			rt.Fatalf("expected 1 EventOperationFailed for stale unknown start, got %+v", events)
		}
		var payload struct {
			Code      string `json:"code"`
			Retryable bool   `json:"retryable"`
		}
		if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
			rt.Fatalf("unmarshal stale failure payload: %v", err)
		}
		if sameProcessWelcomed {
			if payload.Code != "EXECUTION_NOT_ADMITTED" || !payload.Retryable {
				rt.Fatalf("welcomed stale epoch payload = %+v, want EXECUTION_NOT_ADMITTED retryable=true", payload)
			}
		} else if payload.Code != "DAEMON_RESTARTED" || payload.Retryable {
			rt.Fatalf("unwelcomed stale epoch payload = %+v, want DAEMON_RESTARTED retryable=false", payload)
		}
	})
}

type funcOperationResolver func(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error)

func (f funcOperationResolver) Resolve(ctx context.Context, cmd protocol.Command, payload json.RawMessage) (provider.OperationSpec, error) {
	return f(ctx, cmd, payload)
}

type fakeNativeRuntime struct{}

func (fakeNativeRuntime) Start(context.Context, string, native.RunSpec) (*native.Run, error) {
	return nil, errors.New("unexpected native runtime start")
}

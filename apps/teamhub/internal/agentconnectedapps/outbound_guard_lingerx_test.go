package agentconnectedapps

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

type guardTestProvider struct {
	mu           sync.Mutex
	tools        map[string]composio.Tool
	statusCalls  atomic.Int32
	getToolCalls atomic.Int32
	executeCalls atomic.Int32
	statusFn     func(ctx context.Context, upstreamID, toolkit string) (composio.ConnectionStatus, error)
	executeFn    func(ctx context.Context, slug string, args map[string]any) (composio.ToolExecution, error)
}

func (p *guardTestProvider) SearchTools(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error) {
	return nil, nil
}

func (p *guardTestProvider) GetTool(_ context.Context, slug, version string) (composio.Tool, error) {
	p.getToolCalls.Add(1)
	p.mu.Lock()
	defer p.mu.Unlock()
	if t, ok := p.tools[slug]; ok {
		return t, nil
	}
	t := tool(slug, "github")
	t.Version = version
	return t, nil
}

func (p *guardTestProvider) ExecuteTool(ctx context.Context, _, _, slug, _ string, args map[string]any) (composio.ToolExecution, error) {
	p.executeCalls.Add(1)
	if p.executeFn != nil {
		return p.executeFn(ctx, slug, args)
	}
	return composio.ToolExecution{Successful: true, Data: map[string]any{"ok": true}}, nil
}

func (p *guardTestProvider) GetConnectionStatusForToolkit(ctx context.Context, upstreamID, toolkit string) (composio.ConnectionStatus, error) {
	p.statusCalls.Add(1)
	if p.statusFn != nil {
		return p.statusFn(ctx, upstreamID, toolkit)
	}
	return composio.ConnectionActive, nil
}

func (*guardTestProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", errors.New("unexpected Discord channel lookup")
}

func TestConnectorGuardTargetClassification(t *testing.T) {
	cases := []struct {
		appKey string
		slug   string
		args   map[string]any
		want   string
	}{
		{"github", "GITHUB_GET_A_PULL_REQUEST", nil, "connector:github:read"},
		{"github", "GITHUB_LIST_ISSUE_COMMENTS", nil, "connector:github:read"},
		{"github", "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", nil, "connector:github:search"},
		{"github", "GITHUB_SEARCH_CODE", nil, "connector:github:search"},
		{"github", "GITHUB_CREATE_A_PULL_REQUEST", nil, "connector:github:write"},
		{"github", "GITHUB_CREATE_AN_ISSUE_COMMENT", nil, "connector:github:write"},
		{"github", "GITHUB_RUN_GRAPH_QL_QUERY", map[string]any{"query": "query { viewer { login } }"}, "connector:github:read"},
		{"github", "GITHUB_RUN_GRAPH_QL_QUERY", map[string]any{"query": "mutation { addComment(input: {}) { clientMutationId } }"}, "connector:github:write"},
		{"gmail", "GMAIL_SEARCH", nil, "connector:gmail:search"},
		{"gmail", "GMAIL_LIST_MESSAGES", nil, "connector:gmail:read"},
		{"linear", "LINEAR_SEARCH_ISSUES", nil, "connector:linear:search"},
		{"linear", "LINEAR_FIND_OR_CREATE_ISSUE", nil, "connector:linear:write"},
		{"slack", "SLACK_FIND_CHANNELS", nil, "connector:slack:search"},
	}
	for _, tc := range cases {
		if got := connectorGuardTarget(tc.appKey, tc.slug, tc.args); got != tc.want {
			t.Errorf("connectorGuardTarget(%q, %q) = %q, want %q", tc.appKey, tc.slug, got, tc.want)
		}
	}
}

func TestExecuteFastFailsBeforeCheckConnectionActiveAndIsolatesBuckets(t *testing.T) {
	now := time.Date(2026, 12, 26, 4, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.SetLogger(slog.New(slog.DiscardHandler))

	// Trip only connector:github:search; read and write buckets remain closed.
	alert := guard.Record("tenant_gh", "connector:github:search", outboundguard.Outcome{
		StatusCode:  http.StatusTooManyRequests,
		RetryAfter:  45 * time.Second,
		RateLimited: true,
	})
	if alert == nil {
		t.Fatal("expected search bucket to open on 429 with Retry-After")
	}

	provider := &guardTestProvider{}
	svc := &Service{
		provider:      provider,
		logger:        slog.New(slog.DiscardHandler),
		outboundGuard: guard,
	}
	conn := externalsource.AgentToolConnection{
		ID:                   "conn_gh_1",
		AppKey:               "github",
		ToolkitSlug:          "github",
		UpstreamConnectionID: "ca_gh_1",
		UserID:               "owner",
		WritePolicy:          externalsource.WritePolicyAlwaysAllow,
	}
	ctx := withRouteTenantID(t.Context(), "tenant_gh")
	auth := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }

	// 1. Search call fast-fails BEFORE checkConnectionActive and GetTool (0 upstream calls).
	_, err := svc.execute(ctx, ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS",
		ToolVersion:  "20260817_01",
		Arguments:    map[string]any{"q": "is:open"},
	}, auth)
	var domainErr *Error
	if !errors.As(err, &domainErr) {
		t.Fatalf("expected *Error, got %v", err)
	}
	if domainErr.Code != "outbound_circuit_open" || !domainErr.Retryable || domainErr.RetryAfter != 45*time.Second {
		t.Fatalf("unexpected outbound_circuit_open error: %+v", domainErr)
	}
	if len(domainErr.Issues) != 1 || domainErr.Issues[0].Path != "outbound_guard" || domainErr.Issues[0].Code != "outbound_circuit_open" {
		t.Fatalf("expected model-safe outbound_guard issue, got %+v", domainErr.Issues)
	}
	if provider.statusCalls.Load() != 0 || provider.getToolCalls.Load() != 0 || provider.executeCalls.Load() != 0 {
		t.Fatalf("expected 0 upstream calls on open circuit fast-fail, got status=%d getTool=%d execute=%d",
			provider.statusCalls.Load(), provider.getToolCalls.Load(), provider.executeCalls.Load())
	}

	// 2. Read and write buckets remain completely unaffected while search is open.
	if _, err := svc.execute(ctx, ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GITHUB_GET_A_PULL_REQUEST",
		ToolVersion:  "20260817_01",
		Arguments:    map[string]any{"owner": "acme", "repo": "app", "pull_number": 1},
	}, auth); err != nil {
		t.Fatalf("read call should succeed while search bucket is open: %v", err)
	}
	if _, err := svc.execute(ctx, ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GITHUB_CREATE_AN_ISSUE_COMMENT",
		ToolVersion:  "20260817_01",
		Arguments:    map[string]any{"owner": "acme", "repo": "app", "issue_number": 1, "body": "LGTM"},
	}, auth); err != nil {
		t.Fatalf("write call should succeed while search bucket is open: %v", err)
	}
	if provider.executeCalls.Load() != 2 {
		t.Fatalf("expected 2 upstream executions (read + write), got %d", provider.executeCalls.Load())
	}
}

func TestExecuteOutboundGuard4xxDoesNotTripAndHalfOpenSingleFlightRace(t *testing.T) {
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 26, 5, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	guard := outboundguard.New(getNow)
	guard.SetLogger(slog.New(slog.DiscardHandler))

	conn := externalsource.AgentToolConnection{
		ID:                   "conn_gh_race",
		AppKey:               "github",
		ToolkitSlug:          "github",
		UpstreamConnectionID: "ca_gh_race",
		UserID:               "owner",
		WritePolicy:          externalsource.WritePolicyAlwaysAllow,
	}
	ctx := withRouteTenantID(t.Context(), "tenant_race")
	auth := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }

	// 1. Plain 403/404/422 errors never trip the connector circuit breaker.
	for _, status := range []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity} {
		provider := &guardTestProvider{
			executeFn: func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
				return composio.ToolExecution{}, composio.RemoteStatusError("execute tool", status)
			},
		}
		svc := &Service{provider: provider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
		for range 4 {
			_, _ = svc.execute(ctx, ExecuteInput{
				ConnectionID: conn.ID,
				ToolSlug:     "GITHUB_GET_AN_ISSUE",
				ToolVersion:  "20260817_01",
				Arguments:    map[string]any{"owner": "acme", "repo": "app", "issue_number": 999},
			}, auth)
		}
	}
	if alerts := guard.ActiveAlerts("tenant_race"); len(alerts) != 0 {
		t.Fatalf("business 4xx errors must never open connector circuit, got alerts: %+v", alerts)
	}

	// 2. Structured provider execution JSON with GitHub X-RateLimit-Remaining=0 trips cleanly.
	rateLimitJSONProvider := &guardTestProvider{
		executeFn: func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
			return composio.ToolExecution{
				Successful: false,
				Error:      json.RawMessage(`{"status":403,"headers":{"X-RateLimit-Remaining":"0","Retry-After":"30"}}`),
			}, nil
		},
	}
	svc := &Service{provider: rateLimitJSONProvider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
	_, _ = svc.execute(ctx, ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GITHUB_GET_AN_ISSUE",
		ToolVersion:  "20260817_01",
		Arguments:    map[string]any{"owner": "acme", "repo": "app", "issue_number": 1},
	}, auth)
	if alerts := guard.ActiveAlerts("tenant_race"); len(alerts) != 1 || alerts[0].Target != "connector:github:read" {
		t.Fatalf("expected structured GitHub rate-limit 403 JSON to open read bucket, got %+v", alerts)
	}

	// 3. After cooldown elapses, concurrent callers hit single-flight half_open gate.
	advance(30 * time.Second)
	probeStarted := make(chan struct{})
	releaseProbe := make(chan struct{})
	var probeExecutions atomic.Int32
	probeProvider := &guardTestProvider{
		executeFn: func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
			if probeExecutions.Add(1) == 1 {
				close(probeStarted)
				<-releaseProbe
			}
			return composio.ToolExecution{Successful: true, Data: map[string]any{"ok": true}}, nil
		},
	}
	probeSvc := &Service{provider: probeProvider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}

	const workers = 10
	var wg sync.WaitGroup
	var succeeded atomic.Int32
	var circuitBlocked atomic.Int32
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if idx > 0 {
				<-probeStarted
			}
			_, callErr := probeSvc.execute(ctx, ExecuteInput{
				ConnectionID: conn.ID,
				ToolSlug:     "GITHUB_GET_AN_ISSUE",
				ToolVersion:  "20260817_01",
				Arguments:    map[string]any{"owner": "acme", "repo": "app", "issue_number": idx},
			}, auth)
			if callErr == nil {
				succeeded.Add(1)
				return
			}
			var domainErr *Error
			if errors.As(callErr, &domainErr) && domainErr.Code == "outbound_circuit_open" {
				circuitBlocked.Add(1)
			}
		}(i)
	}
	<-probeStarted
	time.Sleep(20 * time.Millisecond)
	close(releaseProbe)
	wg.Wait()

	if probeExecutions.Load() != 1 || succeeded.Load() != 1 || circuitBlocked.Load() != workers-1 {
		t.Fatalf("half_open single-flight mismatch: exec=%d ok=%d blocked=%d (want 1, 1, %d)",
			probeExecutions.Load(), succeeded.Load(), circuitBlocked.Load(), workers-1)
	}
}

func TestMapToolErrorPreservesRateLimitRetryAfter(t *testing.T) {
	mapped := mapToolError(&composio.RateLimitError{
		Operation:  "execute tool",
		RetryAfter: 27 * time.Second,
		Source:     composio.ErrorSourceProvider,
	}, "execute")
	if mapped.Code != "provider_rate_limited" || !mapped.Retryable || mapped.RetryAfter != 27*time.Second {
		t.Fatalf("expected RetryAfter=27s on provider_rate_limited, got %+v", mapped)
	}
}

func TestComposioRealFailureEnvelopeAndHTTP403RateLimit(t *testing.T) {
	var mode string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v3.1/connected_accounts/"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user_id":     "owner",
				"status":      "ACTIVE",
				"is_disabled": false,
				"auth_config": map[string]any{"id": "ac_gh"},
				"toolkit":     map[string]any{"slug": "github"},
			})
		case strings.HasPrefix(r.URL.Path, "/api/v3/tools/"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"slug":             "GITHUB_GET_AN_ISSUE",
				"name":             "Get Issue",
				"version":          "20260817_01",
				"input_parameters": map[string]any{"type": "object"},
				"toolkit":          map[string]any{"slug": "github"},
			})
		case strings.HasPrefix(r.URL.Path, "/api/v3.1/tools/execute/"):
			switch mode {
			case "envelope_429":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"successful": false,
					"error":      "API rate limit exceeded",
					"data": map[string]any{
						"status_code": 429,
						"headers":     map[string]any{"Retry-After": []string{"45"}},
					},
				})
			case "envelope_403_ratelimit":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"successful": false,
					"error":      "secondary rate limit",
					"data": map[string]any{
						"status_code": 403,
						"headers":     map[string]any{"x-ratelimit-remaining": []string{"0"}, "retry-after": "30"},
					},
				})
			case "envelope_503":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"successful": false,
					"error":      "Service Unavailable",
					"data":       map[string]any{"status_code": 503},
				})
			case "envelope_opaque_error":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"successful": false,
					"error":      "opaque provider refusal string",
					"data":       map[string]any{"message": "refused without http status"},
				})
			case "http_403_remaining_zero_retry_after":
				w.Header().Set("X-RateLimit-Remaining", "0")
				w.Header().Set("Retry-After", "35")
				w.WriteHeader(http.StatusForbidden)
			case "http_403_remaining_zero_only":
				w.Header().Set("X-RateLimit-Remaining", "0")
				w.WriteHeader(http.StatusForbidden)
			case "http_403_plain":
				w.Header().Set("X-RateLimit-Remaining", "4999")
				w.WriteHeader(http.StatusForbidden)
			}
		}
	}))
	defer srv.Close()

	client, err := composio.New(composio.Config{
		BaseURL:        srv.URL,
		APIKey:         "test-key",
		EnvironmentKey: "test",
		HTTPClient:     srv.Client(),
		RetryLimit:     -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	client.SetConnectionAuthority(func(context.Context, string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{UserID: "owner", ToolkitSlug: "github", AuthConfigID: "ac_gh"}, nil
	})

	conn := externalsource.AgentToolConnection{
		ID:                   "conn_real_gh",
		AppKey:               "github",
		ToolkitSlug:          "github",
		UpstreamConnectionID: "ca_real_gh",
		UserID:               "owner",
		WritePolicy:          externalsource.WritePolicyAlwaysAllow,
	}
	auth := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }
	execInput := ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GITHUB_GET_AN_ISSUE",
		ToolVersion:  "20260817_01",
		Arguments:    map[string]any{"owner": "acme", "repo": "app", "issue_number": 1},
	}

	t.Run("real composio failure envelope 429 opens circuit", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 17, 0, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		svc := &Service{provider: client, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
		mode = "envelope_429"

		_, _ = svc.execute(withRouteTenantID(t.Context(), "t_env429"), execInput, auth)
		peek := guard.Peek("t_env429", "connector:github:read")
		if peek.Allowed || peek.RetryAfter != 45*time.Second {
			t.Fatalf("expected 45s open circuit from real 429 envelope, got %+v", peek)
		}
	})

	t.Run("real composio failure envelope 403 rate-limit headers opens circuit", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 17, 5, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		svc := &Service{provider: client, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
		mode = "envelope_403_ratelimit"

		_, _ = svc.execute(withRouteTenantID(t.Context(), "t_env403"), execInput, auth)
		peek := guard.Peek("t_env403", "connector:github:read")
		if peek.Allowed || peek.RetryAfter != 30*time.Second {
			t.Fatalf("expected 30s open circuit from real 403 rate-limit envelope, got %+v", peek)
		}
	})

	t.Run("real composio failure envelope 503 records upstream error never 200 healthy", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 17, 10, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		svc := &Service{provider: client, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
		mode = "envelope_503"

		_, _ = svc.execute(withRouteTenantID(t.Context(), "t_env503"), execInput, auth)
		states := guard.TargetStates("t_env503")
		if len(states) != 1 || states[0].LastStatusCode != http.StatusServiceUnavailable || states[0].ConsecutiveErrors != 1 {
			t.Fatalf("expected LastStatusCode=503 ConsecutiveErrors=1, got %+v", states)
		}
	})

	t.Run("real composio opaque unsuccessful envelope never records 200 healthy and releases probe", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 17, 15, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		svc := &Service{provider: client, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}

		// Open, advance cooldown to half_open, run opaque failure envelope.
		_ = guard.Record("t_opaque", "connector:github:read", outboundguard.Outcome{
			StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true,
		})
		now = now.Add(30 * time.Second)
		mode = "envelope_opaque_error"
		_, _ = svc.execute(withRouteTenantID(t.Context(), "t_opaque"), execInput, auth)

		states := guard.TargetStates("t_opaque")
		if len(states) != 1 || states[0].LastStatusCode == http.StatusOK || states[0].State != "half_open" {
			t.Fatalf("opaque unsuccessful envelope must never record 200 healthy or close half_open, got %+v", states)
		}
		// Probe must have been released so next check is immediately allowed.
		if peek := guard.Peek("t_opaque", "connector:github:read"); !peek.Allowed {
			t.Fatalf("expected half_open probe released after opaque refusal, got %+v", peek)
		}
	})

	t.Run("real HTTP 403 with X-RateLimit-Remaining 0 opens circuit while plain 403 does not", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 17, 20, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		svc := &Service{provider: client, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}

		// 1. Plain 403 (X-RateLimit-Remaining: 4999) never trips.
		mode = "http_403_plain"
		for range 4 {
			_, _ = svc.execute(withRouteTenantID(t.Context(), "t_http403_plain"), execInput, auth)
		}
		if alerts := guard.ActiveAlerts("t_http403_plain"); len(alerts) != 0 {
			t.Fatalf("plain HTTP 403 must not trip circuit, got %+v", alerts)
		}

		// 2. HTTP 403 with X-RateLimit-Remaining: 0 and Retry-After: 35 opens immediately.
		mode = "http_403_remaining_zero_retry_after"
		_, _ = svc.execute(withRouteTenantID(t.Context(), "t_http403_ra"), execInput, auth)
		if peek := guard.Peek("t_http403_ra", "connector:github:read"); peek.Allowed || peek.RetryAfter != 35*time.Second {
			t.Fatalf("expected HTTP 403 with X-RateLimit-Remaining=0 and Retry-After=35s to open circuit, got %+v", peek)
		}

		// 3. HTTP 403 with X-RateLimit-Remaining: 0 (no Retry-After) counts as rate limit and trips on 3rd.
		mode = "http_403_remaining_zero_only"
		for range 3 {
			_, _ = svc.execute(withRouteTenantID(t.Context(), "t_http403_rem0"), execInput, auth)
		}
		if alerts := guard.ActiveAlerts("t_http403_rem0"); len(alerts) != 1 || alerts[0].Reason != outboundguard.TripReasonConsecutiveHTTP {
			t.Fatalf("expected 3 consecutive HTTP 403 X-RateLimit-Remaining=0 responses to trip circuit, got %+v", alerts)
		}
	})
}

type stubNativeSelection struct {
	toolkit       string
	authMode      string
	tier          toolTier
	statusCalls   atomic.Int32
	executeCalls  atomic.Int32
	confirmedCall atomic.Int32
	executeFn     func(ctx context.Context, slug string, args map[string]any) (composio.ToolExecution, error)
	confirmedFn   func(ctx context.Context, slug string, args map[string]any) (composio.ToolExecution, error)
}

func (s *stubNativeSelection) Toolkit() string { return s.toolkit }
func (s *stubNativeSelection) Owns(string) bool {
	return true
}
func (s *stubNativeSelection) AuthMode() string { return s.authMode }
func (s *stubNativeSelection) IsVirtualConnection(string) bool {
	return false
}
func (s *stubNativeSelection) SearchTools(context.Context, string, int) ([]composio.Tool, error) {
	return nil, nil
}
func (s *stubNativeSelection) ClassifyTool(string, map[string]any) toolTier { return s.tier }
func (s *stubNativeSelection) GetTool(_ context.Context, slug, version string) (composio.Tool, error) {
	t := tool(slug, s.toolkit)
	t.Version = version
	return t, nil
}
func (s *stubNativeSelection) ConnectionStatus(context.Context, string) (composio.ConnectionStatus, error) {
	s.statusCalls.Add(1)
	return composio.ConnectionActive, nil
}
func (s *stubNativeSelection) ExecuteTool(ctx context.Context, _, slug, _ string, args map[string]any) (composio.ToolExecution, error) {
	s.executeCalls.Add(1)
	if s.executeFn != nil {
		return s.executeFn(ctx, slug, args)
	}
	return composio.ToolExecution{Successful: true, Data: map[string]any{"ok": true}}, nil
}
func (s *stubNativeSelection) PrepareConfirmation(context.Context, externalsource.AgentToolConnection, string, map[string]any, *directgoogle.DraftSnapshot) (json.RawMessage, error) {
	return json.RawMessage(`{"ok":true}`), nil
}
func (s *stubNativeSelection) ExecuteConfirmedTool(ctx context.Context, _ externalsource.AgentToolConnection, slug string, args map[string]any, _ json.RawMessage, _ *directgoogle.DraftSnapshot) (composio.ToolExecution, error) {
	s.confirmedCall.Add(1)
	if s.confirmedFn != nil {
		return s.confirmedFn(ctx, slug, args)
	}
	return composio.ToolExecution{Successful: true, Data: map[string]any{"ok": true}}, nil
}

type stubNativeSelector struct {
	selection NativeToolkitSelection
}

func (s stubNativeSelector) Select(context.Context, string, string, string, string) (NativeToolkitSelection, bool, error) {
	return s.selection, s.selection != nil, nil
}
func (s stubNativeSelector) ListConnections(context.Context, string, string, string, string, string) ([]externalsource.AgentToolConnection, error) {
	return nil, nil
}
func (s stubNativeSelector) ResolveConnection(context.Context, string, string, string, string) (externalsource.AgentToolConnection, bool, error) {
	return externalsource.AgentToolConnection{}, false, nil
}

func TestDirectGoogleRPCErrorAndRefusalOutboundGuard(t *testing.T) {
	// Explicit assertion verifying real *directgoogle.RPCError and composio HTTP
	// error satisfy our structured classification interfaces.
	rpcCheckErr := error(&directgoogle.RPCError{
		Code:        "GOOGLE_DIRECT_RATE_LIMITED",
		StatusCode:  http.StatusTooManyRequests,
		RetryAfter:  40 * time.Second,
		RateLimited: true,
	})
	var sc structuredHTTPStatus
	var rc structuredRetryAfter
	var lc structuredRateLimitSignal
	if !errors.As(rpcCheckErr, &sc) || sc.HTTPStatusCode() != http.StatusTooManyRequests ||
		!errors.As(rpcCheckErr, &rc) || rc.RetryAfterDuration() != 40*time.Second ||
		!errors.As(rpcCheckErr, &lc) || !lc.IsRateLimited() {
		t.Fatalf("*directgoogle.RPCError must satisfy structured interfaces: %v", rpcCheckErr)
	}

	conn := externalsource.AgentToolConnection{
		ID:                   "conn_dg_1",
		AccountID:            "acct_1",
		AppKey:               "gmail",
		ToolkitSlug:          "gmail",
		UpstreamConnectionID: "local_direct_google:t1:acct_1",
		UserID:               "owner",
		WritePolicy:          externalsource.WritePolicyAlwaysAllow,
	}
	auth := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }
	readInput := ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GMAIL_LIST_MESSAGES",
		ToolVersion:  "20260817_01",
		Arguments:    map[string]any{},
	}

	t.Run("RPCError 429 opens circuit immediately with RetryAfter", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 18, 0, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		sel := &stubNativeSelection{
			toolkit:  "gmail",
			authMode: "direct_oauth",
			tier:     tierReadOnly,
			executeFn: func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
				return mapDirectGoogleExecutionError(&directgoogle.RPCError{
					Code:        "GOOGLE_DIRECT_RATE_LIMITED",
					StatusCode:  http.StatusTooManyRequests,
					RetryAfter:  40 * time.Second,
					RateLimited: true,
				})
			},
		}
		svc := &Service{
			logger:          slog.New(slog.DiscardHandler),
			outboundGuard:   guard,
			nativeSelectors: []NativeToolkitSelector{stubNativeSelector{selection: sel}},
		}
		_, _ = svc.execute(withRouteTenantID(t.Context(), "t_dg_429"), readInput, auth)
		if peek := guard.Peek("t_dg_429", "connector:gmail:read"); peek.Allowed || peek.RetryAfter != 40*time.Second {
			t.Fatalf("expected RPCError 429 to open circuit for 40s, got %+v", peek)
		}
	})

	t.Run("RPCError 500 counts toward consecutive upstream failures", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 18, 5, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		sel := &stubNativeSelection{
			toolkit:  "gmail",
			authMode: "direct_oauth",
			tier:     tierReadOnly,
			executeFn: func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
				return mapDirectGoogleExecutionError(&directgoogle.RPCError{
					Code:       "GOOGLE_DIRECT_INTERNAL",
					StatusCode: http.StatusInternalServerError,
				})
			},
		}
		svc := &Service{
			logger:          slog.New(slog.DiscardHandler),
			outboundGuard:   guard,
			nativeSelectors: []NativeToolkitSelector{stubNativeSelector{selection: sel}},
		}
		for range 3 {
			_, _ = svc.execute(withRouteTenantID(t.Context(), "t_dg_500"), readInput, auth)
		}
		alerts := guard.ActiveAlerts("t_dg_500")
		if len(alerts) != 1 || alerts[0].Reason != outboundguard.TripReasonConsecutiveUpstreamError || alerts[0].LastStatusCode != http.StatusInternalServerError {
			t.Fatalf("expected 3 RPCError 500s to trip with consecutive_upstream_error, got %+v", alerts)
		}
	})

	t.Run("directGoogleRefusal ErrHostOffline records 503 never 200 healthy", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 18, 10, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		sel := &stubNativeSelection{
			toolkit:  "gmail",
			authMode: "direct_oauth",
			tier:     tierReadOnly,
			executeFn: func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
				return mapDirectGoogleExecutionError(&directgoogle.RPCError{
					Code:       "LOCAL_COMPUTER_OFFLINE",
					StatusCode: http.StatusServiceUnavailable,
					Sentinel:   directgoogle.ErrHostOffline,
				})
			},
		}
		svc := &Service{
			logger:          slog.New(slog.DiscardHandler),
			outboundGuard:   guard,
			nativeSelectors: []NativeToolkitSelector{stubNativeSelector{selection: sel}},
		}
		for range 3 {
			_, _ = svc.execute(withRouteTenantID(t.Context(), "t_dg_503"), readInput, auth)
		}
		alerts := guard.ActiveAlerts("t_dg_503")
		if len(alerts) != 1 || alerts[0].LastStatusCode != http.StatusServiceUnavailable || alerts[0].Reason != outboundguard.TripReasonConsecutiveUpstreamError {
			t.Fatalf("expected ErrHostOffline refusal to record 503 and trip on 3rd, got %+v", alerts)
		}
	})

	t.Run("directGoogleRefusal ErrDaemonUnsupported never records 200 healthy and releases half_open probe", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 18, 15, 0, 0, time.UTC)
		guard := outboundguard.New(func() time.Time { return now })
		guard.SetLogger(slog.New(slog.DiscardHandler))
		_ = guard.Record("t_dg_unsup", "connector:gmail:read", outboundguard.Outcome{
			StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true,
		})
		now = now.Add(30 * time.Second)
		sel := &stubNativeSelection{
			toolkit:  "gmail",
			authMode: "direct_oauth",
			tier:     tierReadOnly,
			executeFn: func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
				return mapDirectGoogleExecutionError(directgoogle.ErrDaemonUnsupported)
			},
		}
		svc := &Service{
			logger:          slog.New(slog.DiscardHandler),
			outboundGuard:   guard,
			nativeSelectors: []NativeToolkitSelector{stubNativeSelector{selection: sel}},
		}
		_, _ = svc.execute(withRouteTenantID(t.Context(), "t_dg_unsup"), readInput, auth)
		states := guard.TargetStates("t_dg_unsup")
		if len(states) != 1 || states[0].LastStatusCode == http.StatusOK || states[0].State != "half_open" {
			t.Fatalf("ErrDaemonUnsupported refusal must never record 200 healthy, got %+v", states)
		}
		if peek := guard.Peek("t_dg_unsup", "connector:gmail:read"); !peek.Allowed {
			t.Fatalf("expected half_open probe released after ErrDaemonUnsupported refusal, got %+v", peek)
		}
	})
}

func TestExecuteConfirmedRespectsAndRecordsOutboundGuard(t *testing.T) {
	now := time.Date(2026, 12, 26, 19, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.SetLogger(slog.New(slog.DiscardHandler))

	conn := externalsource.AgentToolConnection{
		ID:                   "conn_conf_1",
		AppKey:               "github",
		ToolkitSlug:          "github",
		UpstreamConnectionID: "ca_conf_1",
		UserID:               "owner",
		WritePolicy:          externalsource.WritePolicyAuto,
	}
	stored, err := json.Marshal(confirmationAction{
		ToolSlug:    "GITHUB_CREATE_A_PULL_REQUEST",
		ToolVersion: "20260817_01",
		Arguments:   map[string]any{"owner": "acme", "repo": "app", "title": "Fix", "head": "feat", "base": "main"},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. When connector:github:write is open, confirmed write fast-fails BEFORE
	// checkConnectionActive, GetTool, and ExecuteTool (0 upstream calls).
	_ = guard.Record("tenant_conf", "connector:github:write", outboundguard.Outcome{
		StatusCode: http.StatusTooManyRequests, RetryAfter: 50 * time.Second, RateLimited: true,
	})
	provider := &guardTestProvider{}
	svc := &Service{provider: provider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}

	status, outcome, data := svc.executeConfirmedWithConnection(t.Context(), "dec_open", "tenant_conf", conn, stored)
	if status != "failed" || !strings.Contains(outcome, "outbound_circuit_open") || data != nil {
		t.Fatalf("expected outbound_circuit_open failure, got status=%q outcome=%q data=%v", status, outcome, data)
	}
	if provider.statusCalls.Load() != 0 || provider.getToolCalls.Load() != 0 || provider.executeCalls.Load() != 0 {
		t.Fatalf("expected 0 upstream calls while write bucket open, got status=%d getTool=%d execute=%d",
			provider.statusCalls.Load(), provider.getToolCalls.Load(), provider.executeCalls.Load())
	}

	// 2. After reset, confirmed write succeeds and records 200 OK.
	guard.Reset("tenant_conf", "connector:github:write")
	status, outcome, _ = svc.executeConfirmedWithConnection(t.Context(), "dec_ok", "tenant_conf", conn, stored)
	if status != "succeeded" || outcome != "" || provider.executeCalls.Load() != 1 {
		t.Fatalf("expected confirmed write to succeed, got status=%q outcome=%q exec=%d", status, outcome, provider.executeCalls.Load())
	}
	if states := guard.TargetStates("tenant_conf"); len(states) != 1 || states[0].LastStatusCode != http.StatusOK {
		t.Fatalf("expected LastStatusCode=200 recorded for confirmed write, got %+v", states)
	}

	// 3. Confirmed write returning rate-limited 429 envelope opens connector:github:write.
	provider.executeFn = func(context.Context, string, map[string]any) (composio.ToolExecution, error) {
		return composio.ToolExecution{
			Successful: false,
			Error:      json.RawMessage(`"API rate limit exceeded"`),
			Data: map[string]any{
				"status_code": 429,
				"headers":     map[string]any{"Retry-After": "40"},
			},
		}, nil
	}
	status, _, _ = svc.executeConfirmedWithConnection(t.Context(), "dec_429", "tenant_conf", conn, stored)
	if status != "failed" {
		t.Fatalf("expected failed status on unsuccessful execution, got %q", status)
	}
	if peek := guard.Peek("tenant_conf", "connector:github:write"); peek.Allowed || peek.RetryAfter != 40*time.Second {
		t.Fatalf("expected confirmed write 429 to open write bucket for 40s, got %+v", peek)
	}

	// 4. Half-open confirmed write aborted before dispatch releases probe via defer.
	now = now.Add(40 * time.Second)
	provider.executeFn = nil
	revokedCtx := context.WithValue(t.Context(), confirmationReloadKey{}, func(context.Context) (externalsource.AgentToolConnection, error) {
		return externalsource.AgentToolConnection{}, externalsource.ErrNotFound
	})
	status, _, _ = svc.executeConfirmedWithConnection(revokedCtx, "dec_revoked", "tenant_conf", conn, stored)
	if status != "failed" {
		t.Fatalf("expected failed on revoked reload, got %q", status)
	}
	if peek := guard.Peek("tenant_conf", "connector:github:write"); !peek.Allowed {
		t.Fatalf("expected half_open probe released when confirmed write aborts before dispatch, got %+v", peek)
	}
}

func TestCooldownExpirySingleFlightBeforeCheckConnectionActiveAndStatusFailure(t *testing.T) {
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 26, 20, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	guard := outboundguard.New(getNow)
	guard.SetLogger(slog.New(slog.DiscardHandler))

	conn := externalsource.AgentToolConnection{
		ID:                   "conn_sf_1",
		AppKey:               "github",
		ToolkitSlug:          "github",
		UpstreamConnectionID: "ca_sf_1",
		UserID:               "owner",
		WritePolicy:          externalsource.WritePolicyAlwaysAllow,
	}
	auth := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }
	execInput := ExecuteInput{
		ConnectionID: conn.ID,
		ToolSlug:     "GITHUB_GET_AN_ISSUE",
		ToolVersion:  "20260817_01",
		Arguments:    map[string]any{"owner": "acme", "repo": "app", "issue_number": 7},
	}

	// 1. Open connector:github:read, advance right to cooldown expiry, and race
	// 8 concurrent callers simultaneously: statusCalls MUST be 1 and executeCalls MUST be 1.
	_ = guard.Record("tenant_sf", "connector:github:read", outboundguard.Outcome{
		StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true,
	})
	advance(30 * time.Second)

	statusEntered := make(chan struct{}, 8)
	releaseStatus := make(chan struct{})
	provider := &guardTestProvider{
		statusFn: func(context.Context, string, string) (composio.ConnectionStatus, error) {
			statusEntered <- struct{}{}
			<-releaseStatus
			return composio.ConnectionActive, nil
		},
	}
	svc := &Service{provider: provider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}

	const workers = 8
	start := make(chan struct{})
	var wg sync.WaitGroup
	var okCount, blockedCount atomic.Int32
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, callErr := svc.execute(withRouteTenantID(t.Context(), "tenant_sf"), execInput, auth)
			if callErr == nil {
				okCount.Add(1)
				return
			}
			var domainErr *Error
			if errors.As(callErr, &domainErr) && domainErr.Code == "outbound_circuit_open" {
				blockedCount.Add(1)
			}
		}()
	}
	close(start)
	<-statusEntered
	time.Sleep(25 * time.Millisecond)
	close(releaseStatus)
	wg.Wait()

	if provider.statusCalls.Load() != 1 || provider.executeCalls.Load() != 1 || okCount.Load() != 1 || blockedCount.Load() != workers-1 {
		t.Fatalf("cooldown-expiry single-flight mismatch: statusCalls=%d executeCalls=%d ok=%d blocked=%d (want 1, 1, 1, %d)",
			provider.statusCalls.Load(), provider.executeCalls.Load(), okCount.Load(), blockedCount.Load(), workers-1)
	}

	// 2. Upstream 429 during checkConnectionActive records into outboundguard and opens the bucket.
	rateLimitStatusProvider := &guardTestProvider{
		statusFn: func(context.Context, string, string) (composio.ConnectionStatus, error) {
			return "", &composio.RateLimitError{Operation: "get connection status", RetryAfter: 40 * time.Second, Source: composio.ErrorSourceComposio}
		},
	}
	svcStatus429 := &Service{provider: rateLimitStatusProvider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard, statusCheckRetryDelay: time.Millisecond}
	_, _ = svcStatus429.execute(withRouteTenantID(t.Context(), "tenant_sf_status"), execInput, auth)
	if peek := guard.Peek("tenant_sf_status", "connector:github:read"); peek.Allowed || peek.RetryAfter != 40*time.Second {
		t.Fatalf("expected checkConnectionActive 429 to open bucket for 40s, got %+v", peek)
	}

	// 3. Context cancellation during half_open checkConnectionActive releases the probe immediately.
	advance(40 * time.Second)
	cancelCtx, cancel := context.WithCancel(withRouteTenantID(t.Context(), "tenant_sf_status"))
	cancelStatusProvider := &guardTestProvider{
		statusFn: func(context.Context, string, string) (composio.ConnectionStatus, error) {
			cancel()
			return "", context.Canceled
		},
	}
	svcCancel := &Service{provider: cancelStatusProvider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard, statusCheckRetryDelay: time.Millisecond}
	_, _ = svcCancel.execute(cancelCtx, execInput, auth)
	if peek := guard.Peek("tenant_sf_status", "connector:github:read"); !peek.Allowed {
		t.Fatalf("expected canceled half_open checkConnectionActive to release probe, got %+v", peek)
	}
}

func TestConnectorGuardTargetPreCheckAlignedWithAccess(t *testing.T) {
	cases := []struct {
		appKey      string
		toolkitSlug string
		slug        string
		want        string
	}{
		{"github", "github", "GITHUB_GET_A_COMMIT", "connector:github:read"},
		{"github", "github", "GITHUB_LIST_WORKFLOW_RUNS", "connector:github:read"},
		{"github", "github", "GITHUB_GET_WORKFLOW_RUN", "connector:github:read"},
		{"fal_ai", "fal_ai", "FAL_AI_LIST_MODELS", "connector:fal_ai:read"},
		{"feishu_mail", "feishu_mail", "FEISHU_MAIL_SEARCH_MESSAGES", "connector:feishu_mail:search"},
		{"feishu_mail", "feishu_mail", "FEISHU_MAIL_GET_FOLDER", "connector:feishu_mail:read"},
		{"linear", "linear", "LINEAR_FIND_OR_CREATE_ISSUE", "connector:linear:write"},
		{"github", "github", "GITHUB_GET_OR_UPDATE_BRANCH", "connector:github:write"},
		{"github", "github", "GITHUB_DELETE_A_BRANCH", "connector:github:write"},
	}
	for _, tc := range cases {
		got := connectorGuardTargetWithToolkit(tc.appKey, tc.toolkitSlug, tc.slug, nil)
		if got != tc.want {
			t.Errorf("connectorGuardTargetWithToolkit(%q, %q, %q) = %q, want %q", tc.appKey, tc.toolkitSlug, tc.slug, got, tc.want)
		}
	}

	// Cached pinnedTool carrying ReadOnlyHint=true is consulted by pre-check.
	svc := &Service{}
	readOnly := true
	cachedTool := composio.Tool{
		Slug:        "GITHUB_CUSTOM_INSPECTOR",
		Version:     "20260817_01",
		Annotations: &composio.ToolAnnotations{ReadOnlyHint: &readOnly},
	}
	cachedTool.Toolkit.Slug = "github"
	svc.pinnedTools.Store(cachedTool.Slug+"@"+cachedTool.Version, fetchedTool{tool: cachedTool, fetched: time.Now()})

	conn := externalsource.AgentToolConnection{AppKey: "github", ToolkitSlug: "github"}
	if got := svc.connectorGuardTargetPreCheck(conn, nil, cachedTool.Slug, cachedTool.Version, nil); got != "connector:github:read" {
		t.Fatalf("cached ReadOnlyHint pre-check = %q, want connector:github:read", got)
	}
}

type stubNativeDraftSaver struct {
	calls atomic.Int32
	fn    func(ctx context.Context, upstreamID, draftID string, raw []byte) (string, error)
}

func (s *stubNativeDraftSaver) SaveDraftRaw(ctx context.Context, upstreamID, draftID string, raw []byte) (string, error) {
	s.calls.Add(1)
	if s.fn != nil {
		return s.fn(ctx, upstreamID, draftID, raw)
	}
	return "draft_feishu_1", nil
}

func TestDraftSavePathsAndOutlookBindingOutboundGuard(t *testing.T) {
	now := time.Date(2026, 12, 26, 21, 0, 0, 0, time.UTC)
	guard := outboundguard.New(func() time.Time { return now })
	guard.SetLogger(slog.New(slog.DiscardHandler))

	t.Run("gmail saveProviderCanvasDraft consumes, records 429, and releases half_open probe on abort", func(t *testing.T) {
		provider := &guardTestProvider{}
		svc := &Service{provider: provider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
		conn := externalsource.AgentToolConnection{
			ID: "conn_gmail_d", AppKey: MailCanvasGmail, ToolkitSlug: MailCanvasGmail,
			UpstreamConnectionID: "ca_gmail_d", WritePolicy: externalsource.WritePolicyAuto,
		}
		auth := func(context.Context) (externalsource.AgentToolConnection, ExternalAttribution, string, error) {
			return conn, ExternalAttribution{}, "t_draft", nil
		}

		// 1. Save hitting 429 records outcome and opens connector:gmail:write.
		_, err := svc.saveProviderCanvasDraftWithAuth(t.Context(), MailCanvasGmail, "", auth, func(context.Context, string, string) (composio.GmailDraft, error) {
			return composio.GmailDraft{}, &composio.RateLimitError{Operation: "save gmail draft", RetryAfter: 30 * time.Second}
		})
		if err == nil {
			t.Fatal("expected save error on 429")
		}
		if peek := guard.Peek("t_draft", "connector:gmail:write"); peek.Allowed || peek.RetryAfter != 30*time.Second {
			t.Fatalf("expected connector:gmail:write open for 30s, got %+v", peek)
		}

		// 2. While open, fast-fails with 0 status/save calls.
		prevStatus := provider.statusCalls.Load()
		var saveCalls atomic.Int32
		_, err = svc.saveProviderCanvasDraftWithAuth(t.Context(), MailCanvasGmail, "", auth, func(context.Context, string, string) (composio.GmailDraft, error) {
			saveCalls.Add(1)
			return composio.GmailDraft{DraftID: "d1"}, nil
		})
		var domainErr *Error
		if !errors.As(err, &domainErr) || domainErr.Code != "outbound_circuit_open" ||
			provider.statusCalls.Load() != prevStatus || saveCalls.Load() != 0 {
			t.Fatalf("expected open fast-fail with 0 calls, err=%v statusDelta=%d saveCalls=%d",
				err, provider.statusCalls.Load()-prevStatus, saveCalls.Load())
		}

		// 3. Half-open probe aborted on second auth check releases probe cleanly.
		now = now.Add(30 * time.Second)
		var authCalls atomic.Int32
		flakyAuth := func(context.Context) (externalsource.AgentToolConnection, ExternalAttribution, string, error) {
			if authCalls.Add(1) == 2 {
				return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", externalsource.ErrNotActive
			}
			return conn, ExternalAttribution{}, "t_draft", nil
		}
		_, _ = svc.saveProviderCanvasDraftWithAuth(t.Context(), MailCanvasGmail, "", flakyAuth, func(context.Context, string, string) (composio.GmailDraft, error) {
			return composio.GmailDraft{DraftID: "d2"}, nil
		})
		if peek := guard.Peek("t_draft", "connector:gmail:write"); !peek.Allowed {
			t.Fatalf("expected half_open probe released after early auth abort, got %+v", peek)
		}
	})

	t.Run("feishu draft save fast-fails when open and records outcomes", func(t *testing.T) {
		provider := &guardTestProvider{}
		svc := &Service{provider: provider, logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
		conn := externalsource.AgentToolConnection{
			ID: "conn_feishu_d", AppKey: MailCanvasFeishu, ToolkitSlug: MailCanvasFeishu,
			UpstreamConnectionID: "ca_feishu_d", WritePolicy: externalsource.WritePolicyAuto,
		}
		auth := func(context.Context) (externalsource.AgentToolConnection, ExternalAttribution, string, error) {
			return conn, ExternalAttribution{}, "t_feishu", nil
		}
		_ = guard.Record("t_feishu", "connector:feishu_mail:write", outboundguard.Outcome{
			StatusCode: http.StatusTooManyRequests, RetryAfter: 45 * time.Second, RateLimited: true,
		})
		saver := &stubNativeDraftSaver{}
		_, err := svc.saveFeishuDraftWithAuth(t.Context(), "", []byte("Subject: hi\r\n\r\nbody"), auth, saver)
		var domainErr *Error
		if !errors.As(err, &domainErr) || domainErr.Code != "outbound_circuit_open" ||
			provider.statusCalls.Load() != 0 || saver.calls.Load() != 0 {
			t.Fatalf("expected Feishu draft open fast-fail with 0 calls, err=%v status=%d saver=%d",
				err, provider.statusCalls.Load(), saver.calls.Load())
		}
	})

	t.Run("outlook replacement checks open circuit BEFORE invalidating old canvas binding", func(t *testing.T) {
		svc := &Service{logger: slog.New(slog.DiscardHandler), outboundGuard: guard}
		_ = guard.Record("t_outlook", "connector:outlook:write", outboundguard.Outcome{
			StatusCode: http.StatusTooManyRequests, RetryAfter: 60 * time.Second, RateLimited: true,
		})
		var invalidated, saved atomic.Int32
		_, err := svc.replaceOutlookCanvasDraft(
			t.Context(),
			"t_outlook",
			"draft_old_1",
			func() error {
				invalidated.Add(1)
				return nil
			},
			func(context.Context) (composio.GmailDraft, error) {
				saved.Add(1)
				return composio.GmailDraft{DraftID: "draft_new_1"}, nil
			},
		)
		var domainErr *Error
		if !errors.As(err, &domainErr) || domainErr.Code != "outbound_circuit_open" {
			t.Fatalf("expected outbound_circuit_open error, got %v", err)
		}
		if invalidated.Load() != 0 || saved.Load() != 0 {
			t.Fatalf("old Outlook binding must NOT be invalidated while circuit is open: invalidated=%d saved=%d",
				invalidated.Load(), saved.Load())
		}
	})
}

func TestRateLimit403MapsToProviderRateLimited(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.Header().Set("Retry-After", "42")
		w.WriteHeader(http.StatusForbidden)
	}))
	defer srv.Close()
	client, err := composio.New(composio.Config{
		BaseURL: srv.URL, APIKey: "key", EnvironmentKey: "test", HTTPClient: srv.Client(), RetryLimit: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.GetTool(context.Background(), "GITHUB_GET_AN_ISSUE", "20260817_01")
	mapped := mapToolError(err, "execute")
	if mapped.Code != "provider_rate_limited" || !mapped.Retryable || mapped.RetryAfter != 42*time.Second {
		t.Fatalf("expected rate-limited HTTP 403 to map to provider_rate_limited with 42s RetryAfter, got %+v", mapped)
	}
}

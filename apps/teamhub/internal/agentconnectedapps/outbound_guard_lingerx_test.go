package agentconnectedapps

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

type guardTestProvider struct {
	mu           sync.Mutex
	tools        map[string]composio.Tool
	statusCalls  atomic.Int32
	getToolCalls atomic.Int32
	executeCalls atomic.Int32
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

func (p *guardTestProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	p.statusCalls.Add(1)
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

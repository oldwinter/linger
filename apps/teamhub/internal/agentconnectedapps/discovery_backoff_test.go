package agentconnectedapps

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

type discoveryTestProvider struct {
	*executeStageTestProvider
	searches atomic.Int32
	checks   atomic.Int32
	status   composio.ConnectionStatus
	search   func(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error)
}

func (p *discoveryTestProvider) SearchTools(ctx context.Context, req composio.ToolSearchRequest) ([]composio.Tool, error) {
	p.searches.Add(1)
	if p.search != nil {
		return p.search(ctx, req)
	}
	return nil, context.DeadlineExceeded
}

func (p *discoveryTestProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	p.checks.Add(1)
	return p.status, nil
}

func discoveryFixture() (*Service, *discoveryTestProvider, externalsource.AgentToolConnection) {
	provider := &discoveryTestProvider{
		executeStageTestProvider: &executeStageTestProvider{
			tools: map[string]composio.Tool{"GMAIL_FETCH_EMAILS": tool("GMAIL_FETCH_EMAILS", "gmail")},
		},
		status: composio.ConnectionActive,
	}
	return &Service{provider: provider, logger: slog.New(slog.DiscardHandler)}, provider, externalsource.AgentToolConnection{
		ID: "conn_1", AgentActorID: "agent_1", AccountID: "owner", UserID: "user",
		AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_1",
	}
}

func TestDiscoveryTimeoutLatency(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		svc, provider, conn := discoveryFixture()
		ctx := withRouteTenantID(t.Context(), "tenant_a")
		const latency = 250 * time.Millisecond
		provider.search = func(ctx context.Context, _ composio.ToolSearchRequest) ([]composio.Tool, error) {
			attempt, cancel := context.WithTimeout(ctx, latency)
			defer cancel()
			<-attempt.Done()
			return nil, attempt.Err()
		}
		for turn := 1; turn <= 5; turn++ {
			start := time.Now()
			found, err := svc.searchTools(ctx, []externalsource.AgentToolConnection{conn}, "messages", 5)
			elapsed := time.Since(start)
			t.Logf("turn=%d simulated_wait=%v provider_calls=%d", turn, elapsed, provider.searches.Load())
			if turn <= 3 {
				if !errors.Is(err, context.DeadlineExceeded) || elapsed != latency {
					t.Fatalf("expected a timed out search, got %v in %v", err, elapsed)
				}
			} else if err != nil || len(found) != 0 || elapsed != 0 || provider.searches.Load() != 3 {
				t.Fatalf("cooldown did not suppress optional discovery: %v, %v, %v", found, err, elapsed)
			}
		}
	})
}

func tripDiscovery(t *testing.T, ctx context.Context, svc *Service, conn externalsource.AgentToolConnection) {
	t.Helper()
	for range 3 {
		if _, err := svc.searchTools(ctx, []externalsource.AgentToolConnection{conn}, "first", 5); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected discovery timeout, got %v", err)
		}
	}
}

func TestDiscoverySingleProbe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		svc, provider, conn := discoveryFixture()
		ctx := withRouteTenantID(t.Context(), "tenant_a")
		now := time.Unix(100, 0)
		svc.discovery.clock = func() time.Time { return now }
		tripDiscovery(t, ctx, svc, conn)
		conns := []externalsource.AgentToolConnection{conn}
		const workers = 32
		type result struct {
			tools []AppTool
			err   error
		}
		for _, timeout := range []bool{true, false} {
			now = now.Add(discoveryCooldown)
			release := make(chan struct{})
			provider.search = func(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error) {
				<-release
				if timeout {
					return nil, context.DeadlineExceeded
				}
				return []composio.Tool{tool("GMAIL_FETCH_EMAILS", "gmail")}, nil
			}
			before := provider.searches.Load()
			results := make(chan result, workers)
			for range workers {
				go func() {
					tools, err := svc.searchTools(ctx, conns, "messages", 5)
					results <- result{tools, err}
				}()
			}
			synctest.Wait()
			probes := provider.searches.Load() - before
			fast := len(results)
			t.Logf("probe_timeout=%t callers=%d probes=%d immediate=%d", timeout, workers, probes, fast)
			close(release)
			if fast != workers-1 || probes != 1 {
				t.Fatalf("got %d immediate responses, %d probes", fast, probes)
			}
			for range fast {
				if r := <-results; r.err != nil || len(r.tools) != 0 {
					t.Fatalf("concurrent search did not degrade cleanly: %+v", r)
				}
			}
			probe := <-results
			if timeout {
				if !errors.Is(probe.err, context.DeadlineExceeded) {
					t.Fatalf("probe error %v", probe.err)
				}
				if tools, err := svc.searchTools(ctx, conns, "other", 5); err != nil || len(tools) != 0 || provider.searches.Load() != before+1 {
					t.Fatalf("timed out probe did not reopen cooldown: %v, %v", tools, err)
				}
			} else {
				if probe.err != nil || len(probe.tools) != 1 {
					t.Fatalf("expected a successful probe: %+v", probe)
				}
				if tools, err := svc.searchTools(ctx, conns, "next", 5); err != nil || len(tools) != 1 || provider.searches.Load() != before+2 {
					t.Fatalf("normal discovery did not resume: %v, %v", tools, err)
				}
			}
		}
	})
}

func TestDiscoveryScopeIsolationAndSuccessReset(t *testing.T) {
	svc, provider, conn := discoveryFixture()
	ctx := withRouteTenantID(t.Context(), "tenant_a")
	conns := []externalsource.AgentToolConnection{conn}
	for range 2 {
		if _, err := svc.searchTools(ctx, conns, "messages", 5); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected timeout, got %v", err)
		}
	}
	success := func(_ context.Context, req composio.ToolSearchRequest) ([]composio.Tool, error) {
		return []composio.Tool{tool("FETCH_MESSAGES", req.ToolkitSlug)}, nil
	}
	provider.search = success
	if tools, err := svc.searchTools(ctx, conns, "messages", 5); err != nil || len(tools) != 1 {
		t.Fatalf("expected a clean search result: %v, %v", tools, err)
	}
	provider.search = nil
	tripDiscovery(t, ctx, svc, conn)
	provider.search = success
	before := provider.searches.Load()
	otherAgent, otherSource := conn, conn
	otherAgent.AgentActorID = "agent_2"
	otherSource.ID = "conn_2"
	for _, tc := range []struct {
		ctx  context.Context
		conn externalsource.AgentToolConnection
	}{
		{withRouteTenantID(t.Context(), "tenant_b"), conn},
		{ctx, otherAgent},
		{ctx, otherSource},
	} {
		if tools, err := svc.searchTools(tc.ctx, []externalsource.AgentToolConnection{tc.conn}, "messages", 5); err != nil || len(tools) != 1 {
			t.Fatalf("discovery suppressed an independent scope: %v, %v", tools, err)
		}
	}
	slack := conn
	slack.AppKey, slack.ToolkitSlug = "slack", "slack"
	tools, err := svc.searchTools(ctx, []externalsource.AgentToolConnection{conn, slack}, "messages", 5)
	if err != nil || len(tools) != 1 || tools[0].AppKey != "slack" || provider.searches.Load() != before+4 {
		t.Fatalf("expected only the healthy app: %v, %v", tools, err)
	}
}

func TestDiscoveryCooldownPreservesExecutionAndRevocation(t *testing.T) {
	svc, provider, conn := discoveryFixture()
	ctx := withRouteTenantID(t.Context(), "tenant_a")
	tripDiscovery(t, ctx, svc, conn)
	conns := []externalsource.AgentToolConnection{conn}
	start := time.Now()
	tools, err := svc.searchTools(ctx, conns, "next", 5)
	t.Logf("turn=4 wall=%v provider_calls=%d", time.Since(start), provider.searches.Load())
	if err != nil || len(tools) != 0 || provider.searches.Load() != 3 {
		t.Fatalf("expected discovery cooldown: %v, %v", tools, err)
	}
	input := ExecuteInput{ConnectionID: conn.ID, ToolSlug: "GMAIL_FETCH_EMAILS", ToolVersion: "20260817_01", Arguments: map[string]any{}}
	authorize := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }
	if _, err := svc.execute(ctx, input, authorize); err != nil || len(provider.recordedCalls()) != 1 {
		t.Fatalf("authorized call did not execute: %v", err)
	}
	for _, denyAt := range []int{1, 2} {
		calls := 0
		_, err := svc.execute(ctx, input, func(context.Context) (externalsource.AgentToolConnection, error) {
			calls++
			if calls == denyAt {
				return externalsource.AgentToolConnection{}, externalsource.ErrNotFound
			}
			return conn, nil
		})
		if !errors.Is(err, externalsource.ErrNotFound) || calls != denyAt || len(provider.recordedCalls()) != 1 {
			t.Fatalf("denied grant at check %d: checks=%d, error=%v, executions=%v", denyAt, calls, err, provider.recordedCalls())
		}
	}
	provider.status = composio.ConnectionExpired
	if _, err := svc.filterActiveConnections(ctx, conns); err == nil {
		t.Fatal("an expired connection passed explicit liveness filtering")
	}
	if _, err := svc.execute(ctx, input, authorize); !errors.Is(err, externalsource.ErrNotActive) {
		t.Fatalf("execution did not reject the expired connection: %v", err)
	}
	if provider.checks.Load() != 4 || len(provider.recordedCalls()) != 1 || provider.searches.Load() != 3 {
		t.Fatalf("status checks=%d, executions=%v, discoveries=%d", provider.checks.Load(), provider.recordedCalls(), provider.searches.Load())
	}
	t.Logf("live_checks=%d allowed_dispatches=1 denied_dispatches=0", provider.checks.Load())
}

func TestDiscoveryLateResultAndCancellation(t *testing.T) {
	var d discoveryBackoff
	key := discoveryScope{tenant: "tenant_a", agent: "agent_1", connection: "conn_1"}
	stale := d.begin(key)
	for _, err := range []error{
		context.DeadlineExceeded, context.DeadlineExceeded,
		composioHTTPError(t, http.StatusServiceUnavailable), // breaks the streak
		directgoogle.ErrRPCTimeout, context.Canceled,        // a canceled sibling does not settle a search
		composioHTTPError(t, http.StatusRequestTimeout),
		composioHTTPError(t, http.StatusGatewayTimeout),
	} {
		attempt := d.begin(key)
		if attempt == nil {
			t.Fatal("cooldown began before three consecutive timeouts")
		}
		d.finish(key, attempt, err)
	}
	d.finish(key, stale, nil)
	if d.begin(key) != nil {
		t.Fatal("stale successful search cleared the cooldown")
	}
}

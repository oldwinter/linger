package agentconnectedapps

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

type failingVirtualSelector struct {
	listErr    error
	resolveErr error
	selectErr  error
}

func (f failingVirtualSelector) Select(context.Context, string, string, string, string) (NativeToolkitSelection, bool, error) {
	return nil, false, f.selectErr
}

func (f failingVirtualSelector) ListConnections(context.Context, string, string, string, string, string) ([]externalsource.AgentToolConnection, error) {
	return nil, f.listErr
}

func (f failingVirtualSelector) ResolveConnection(context.Context, string, string, string, string) (externalsource.AgentToolConnection, bool, error) {
	return externalsource.AgentToolConnection{}, false, f.resolveErr
}

func TestMergeVirtualNativeConnectionsPreservesStageAndPreMergeCounts(t *testing.T) {
	granted := []externalsource.AgentToolConnection{
		{ID: "conn_slack_1", AppKey: "slack", ToolkitSlug: "slack"},
		{ID: "conn_slack_2", AppKey: "slack", ToolkitSlug: "slack"},
		{ID: "conn_github_1", AppKey: "github", ToolkitSlug: "github"},
	}

	for _, tc := range []struct {
		name     string
		err      error
		wantCode string
	}{
		{
			name:     "deadline exceeded",
			err:      context.DeadlineExceeded,
			wantCode: "provider_unavailable",
		},
		{
			name:     "direct google host offline",
			err:      directgoogle.ErrHostOffline,
			wantCode: "provider_unavailable",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := &Service{
				nativeSelectors: []NativeToolkitSelector{failingVirtualSelector{listErr: tc.err}},
			}
			merged, err := svc.mergeVirtualNativeConnectionsWithPolicy(
				t.Context(), "tenant_1", "acct_1", "actor_agent", "anotherme", "", "", nil, granted,
			)
			if merged != nil {
				t.Fatalf("expected nil merged connections on error, got %+v", merged)
			}
			var domain *Error
			if !errors.As(err, &domain) {
				t.Fatalf("expected *Error, got %T (%v)", err, err)
			}
			if !errors.Is(err, tc.err) {
				t.Fatalf("expected wrapped cause %v, got %v", tc.err, err)
			}
			if domain.Code != tc.wantCode || domain.Stage != "virtual_connections" ||
				domain.ConnectionCount != 3 || domain.AppCount != 2 {
				t.Fatalf("diagnostics = (code=%q stage=%q conns=%d apps=%d), want (%q, virtual_connections, 3, 2)",
					domain.Code, domain.Stage, domain.ConnectionCount, domain.AppCount, tc.wantCode)
			}
		})
	}
}

func TestConnectedAppsUnavailableAndExecuteErrorsAlwaysCarryStage(t *testing.T) {
	t.Run("nil service List, Search, Execute carry service_unavailable stage", func(t *testing.T) {
		var svc *Service
		if _, err := svc.List(t.Context(), "tok"); !hasDiagnosticStage(err, "service_unavailable", 0, 0) {
			t.Fatalf("List nil service diagnostics = %+v", err)
		}
		if _, err := svc.Search(t.Context(), "tok", SearchInput{Query: "list messages"}); !hasDiagnosticStage(err, "service_unavailable", 0, 0) {
			t.Fatalf("Search nil service diagnostics = %+v", err)
		}
		if _, err := svc.Execute(t.Context(), "tok", ExecuteInput{
			ConnectionID: "conn_1", ToolSlug: "GMAIL_LIST", ToolVersion: "20260911_00", Arguments: map[string]any{},
		}); !hasDiagnosticStage(err, "service_unavailable", 0, 0) {
			t.Fatalf("Execute nil service diagnostics = %+v", err)
		}
	})

	t.Run("checkConnectionActive and pinnedTool preserve stage and counts on 503", func(t *testing.T) {
		conn := externalsource.AgentToolConnection{
			ID: "conn_1", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_1",
		}
		svc := &Service{
			logger:                slog.New(slog.DiscardHandler),
			provider:              &statusToolProvider{err: composioHTTPError(t, http.StatusServiceUnavailable)},
			statusCheckRetryDelay: time.Millisecond,
		}
		if err := svc.checkConnectionActive(t.Context(), conn); !hasDiagnosticStage(err, "connection_status", 1, 1) {
			t.Fatalf("checkConnectionActive 503 diagnostics = %+v", err)
		}

		toolSvc := &Service{
			logger:   slog.New(slog.DiscardHandler),
			provider: &pinnedToolProvider{err: composioHTTPError(t, http.StatusServiceUnavailable)},
		}
		if _, err := toolSvc.pinnedTool(t.Context(), conn, "GMAIL_LIST", "20260911_00", "execute"); !hasDiagnosticStage(err, "get_tool", 1, 1) {
			t.Fatalf("pinnedTool 503 diagnostics = %+v", err)
		}
	})

	t.Run("wrapPreFilterDeadline tags only deadline errors and leaves auth errors intact", func(t *testing.T) {
		if got := wrapPreFilterDeadline(agentauth.ErrForbidden, "authorize"); !errors.Is(got, agentauth.ErrForbidden) {
			t.Fatalf("expected ErrForbidden unchanged, got %v", got)
		}
		wrapped := wrapPreFilterDeadline(context.DeadlineExceeded, "load_connections")
		if !errors.Is(wrapped, context.DeadlineExceeded) || !hasDiagnosticStage(wrapped, "load_connections", 0, 0) {
			t.Fatalf("expected load_connections deadline diagnostics, got %+v", wrapped)
		}
	})
}

func hasDiagnosticStage(err error, stage string, conns, apps int) bool {
	var domain *Error
	return errors.As(err, &domain) &&
		domain.Stage == stage &&
		domain.ConnectionCount == conns &&
		domain.AppCount == apps
}

type executeStageTestProvider struct {
	mu           sync.Mutex
	tools        map[string]composio.Tool
	executeCalls []string
	executeFn    func(ctx context.Context, slug string, arguments map[string]any) (composio.ToolExecution, error)
}

func (p *executeStageTestProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	return composio.ConnectionActive, nil
}

func (p *executeStageTestProvider) SearchTools(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error) {
	return nil, nil
}

func (p *executeStageTestProvider) GetTool(_ context.Context, slug, _ string) (composio.Tool, error) {
	if item, ok := p.tools[slug]; ok {
		return item, nil
	}
	return composio.Tool{}, errToolNotFound
}

func (p *executeStageTestProvider) ExecuteTool(ctx context.Context, _, _, slug, _ string, arguments map[string]any) (composio.ToolExecution, error) {
	p.mu.Lock()
	p.executeCalls = append(p.executeCalls, slug)
	p.mu.Unlock()
	if p.executeFn != nil {
		return p.executeFn(ctx, slug, arguments)
	}
	return composio.ToolExecution{Successful: true, Data: map[string]any{}}, nil
}

func (p *executeStageTestProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", nil
}

func (p *executeStageTestProvider) recordedCalls() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]string, len(p.executeCalls))
	copy(out, p.executeCalls)
	return out
}

func TestExecuteDraftReadDispatchAndAuthTimeoutsCarryExplicitStages(t *testing.T) {
	conn := externalsource.AgentToolConnection{
		ID:                   "conn_gmail_1",
		AgentActorID:         "actor_agent",
		AppKey:               "gmail",
		ToolkitSlug:          "gmail",
		UpstreamConnectionID: "ca_gmail_1",
		UserID:               "owner_1",
		WritePolicy:          externalsource.WritePolicyAuto,
	}

	t.Run("GMAIL_SEND_DRAFT draft-read timeout carries read_draft stage, 503 code, and no send execution", func(t *testing.T) {
		var logBuf bytes.Buffer
		provider := &executeStageTestProvider{
			tools: map[string]composio.Tool{
				"GMAIL_SEND_DRAFT": tool("GMAIL_SEND_DRAFT", "gmail"),
			},
			executeFn: func(_ context.Context, slug string, _ map[string]any) (composio.ToolExecution, error) {
				if slug == "GMAIL_GET_DRAFT" {
					return composio.ToolExecution{}, fmt.Errorf("draft read secret-draft-body-912: %w", context.DeadlineExceeded)
				}
				return composio.ToolExecution{}, fmt.Errorf("unexpected tool call %s", slug)
			},
		}
		svc := &Service{
			logger:                slog.New(slog.NewJSONHandler(&logBuf, nil)),
			provider:              provider,
			statusCheckRetryDelay: time.Millisecond,
		}

		res, err := svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_SEND_DRAFT",
			ToolVersion:  provider.tools["GMAIL_SEND_DRAFT"].Version,
			Arguments:    map[string]any{"draft_id": "draft_secret_555"},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return conn, nil
		})
		if res.Confirmation != nil || res.Data != nil {
			t.Fatalf("expected empty result on draft-read timeout, got %+v", res)
		}
		var domain *Error
		if !errors.As(err, &domain) || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected *Error wrapping DeadlineExceeded, got %T (%v)", err, err)
		}
		if domain.Code != "provider_unavailable" || domain.Stage != "read_draft" ||
			domain.ConnectionCount != 1 || domain.AppCount != 1 {
			t.Fatalf("diagnostics = (code=%q stage=%q conns=%d apps=%d), want (provider_unavailable, read_draft, 1, 1)",
				domain.Code, domain.Stage, domain.ConnectionCount, domain.AppCount)
		}
		if calls := provider.recordedCalls(); len(calls) != 1 || calls[0] != "GMAIL_GET_DRAFT" {
			t.Fatalf("expected only GMAIL_GET_DRAFT call (no send), got %v", calls)
		}
		if strings.Contains(logBuf.String(), "secret-draft-body-912") || strings.Contains(logBuf.String(), "draft_secret_555") {
			t.Fatalf("service logs leaked draft secret: %s", logBuf.String())
		}
	})

	t.Run("GMAIL_FETCH_EMAILS execute-dispatch timeout carries execute_tool stage, 409 code, and single attempt", func(t *testing.T) {
		var logBuf bytes.Buffer
		provider := &executeStageTestProvider{
			tools: map[string]composio.Tool{
				"GMAIL_FETCH_EMAILS": tool("GMAIL_FETCH_EMAILS", "gmail"),
			},
			executeFn: func(_ context.Context, slug string, _ map[string]any) (composio.ToolExecution, error) {
				if slug == "GMAIL_FETCH_EMAILS" {
					return composio.ToolExecution{}, fmt.Errorf("gmail query secret-inbox-441: %w", context.DeadlineExceeded)
				}
				return composio.ToolExecution{}, fmt.Errorf("unexpected tool call %s", slug)
			},
		}
		svc := &Service{
			logger:                slog.New(slog.NewJSONHandler(&logBuf, nil)),
			provider:              provider,
			statusCheckRetryDelay: time.Millisecond,
		}

		res, err := svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_FETCH_EMAILS",
			ToolVersion:  provider.tools["GMAIL_FETCH_EMAILS"].Version,
			Arguments:    map[string]any{"query": "secret-inbox-query-773"},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return conn, nil
		})
		if res.Confirmation != nil || res.Data != nil {
			t.Fatalf("expected empty result on execute timeout, got %+v", res)
		}
		var domain *Error
		if !errors.As(err, &domain) || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected *Error wrapping DeadlineExceeded, got %T (%v)", err, err)
		}
		if domain.Code != "tool_execution_failed" || domain.Stage != "execute_tool" ||
			domain.ConnectionCount != 1 || domain.AppCount != 1 {
			t.Fatalf("diagnostics = (code=%q stage=%q conns=%d apps=%d), want (tool_execution_failed, execute_tool, 1, 1)",
				domain.Code, domain.Stage, domain.ConnectionCount, domain.AppCount)
		}
		if calls := provider.recordedCalls(); len(calls) != 1 || calls[0] != "GMAIL_FETCH_EMAILS" {
			t.Fatalf("expected exactly one GMAIL_FETCH_EMAILS call (no replay), got %v", calls)
		}
		if strings.Contains(logBuf.String(), "secret-inbox-441") || strings.Contains(logBuf.String(), "secret-inbox-query-773") {
			t.Fatalf("service logs leaked execute query secret: %s", logBuf.String())
		}
	})

	t.Run("execute authorization timeouts carry authorize stage without dispatching tool", func(t *testing.T) {
		provider := &executeStageTestProvider{
			tools: map[string]composio.Tool{
				"GMAIL_FETCH_EMAILS": tool("GMAIL_FETCH_EMAILS", "gmail"),
			},
		}
		svc := &Service{
			logger:                slog.New(slog.DiscardHandler),
			provider:              provider,
			statusCheckRetryDelay: time.Millisecond,
		}

		// Initial authorization timeout.
		_, err := svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_FETCH_EMAILS",
			ToolVersion:  provider.tools["GMAIL_FETCH_EMAILS"].Version,
			Arguments:    map[string]any{},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			return externalsource.AgentToolConnection{}, context.DeadlineExceeded
		})
		if !errors.Is(err, context.DeadlineExceeded) || !hasDiagnosticStage(err, "authorize", 0, 0) {
			t.Fatalf("initial authorize timeout diagnostics = %+v", err)
		}

		// Pre-dispatch revalidation authorization timeout.
		var authCalls atomic.Int32
		_, err = svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_FETCH_EMAILS",
			ToolVersion:  provider.tools["GMAIL_FETCH_EMAILS"].Version,
			Arguments:    map[string]any{},
		}, func(context.Context) (externalsource.AgentToolConnection, error) {
			if authCalls.Add(1) == 1 {
				return conn, nil
			}
			return externalsource.AgentToolConnection{}, context.DeadlineExceeded
		})
		if !errors.Is(err, context.DeadlineExceeded) || !hasDiagnosticStage(err, "authorize", 1, 1) {
			t.Fatalf("revalidation authorize timeout diagnostics = %+v", err)
		}
		if calls := provider.recordedCalls(); len(calls) != 0 {
			t.Fatalf("expected 0 ExecuteTool calls after revalidation timeout, got %v", calls)
		}
	})
}

type orderedErrorSearchProvider struct {
	searchFn func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error)
	statusFn func(ctx context.Context, upstreamID, toolkit string) (composio.ConnectionStatus, error)
}

func (p *orderedErrorSearchProvider) GetConnectionStatusForToolkit(ctx context.Context, upstreamID, toolkit string) (composio.ConnectionStatus, error) {
	if p.statusFn != nil {
		return p.statusFn(ctx, upstreamID, toolkit)
	}
	return composio.ConnectionActive, nil
}

func (p *orderedErrorSearchProvider) SearchTools(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
	return p.searchFn(ctx, input)
}

func (p *orderedErrorSearchProvider) GetTool(context.Context, string, string) (composio.Tool, error) {
	return composio.Tool{}, errToolNotFound
}

func (p *orderedErrorSearchProvider) ExecuteTool(context.Context, string, string, string, string, map[string]any) (composio.ToolExecution, error) {
	return composio.ToolExecution{}, nil
}

func (p *orderedErrorSearchProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", nil
}

func TestSearchToolsDeterministicMultiAppErrorPrecedence(t *testing.T) {
	connections := []externalsource.AgentToolConnection{
		{ID: "conn_slack", AppKey: "slack", ToolkitSlug: "slack", UpstreamConnectionID: "ca_slack"},
		{ID: "conn_gmail", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail"},
	}
	gmailRateLimit := &composio.RateLimitError{
		Operation:  "search tools",
		RetryAfter: 7 * time.Second,
		Source:     composio.ErrorSourceComposio,
	}

	t.Run("slack timeout finishing before gmail 429 still returns gmail 429 deterministically", func(t *testing.T) {
		gmailEntered := make(chan struct{})
		slackDone := make(chan struct{})
		svc := &Service{
			provider: &orderedErrorSearchProvider{
				searchFn: func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
					switch input.ToolkitSlug {
					case "slack":
						<-gmailEntered
						defer close(slackDone)
						return nil, context.DeadlineExceeded
					case "gmail":
						close(gmailEntered)
						select {
						case <-slackDone:
						case <-time.After(5 * time.Second):
							return nil, errors.New("timed out waiting for slack")
						}
						return nil, gmailRateLimit
					default:
						return nil, nil
					}
				},
			},
		}

		tools, err := svc.searchTools(t.Context(), connections, "messages", 10)
		if tools != nil {
			t.Fatalf("expected nil tools, got %+v", tools)
		}
		var domain *Error
		if !errors.As(err, &domain) || domain.Code != "provider_rate_limited" || domain.RetryAfter != 7*time.Second {
			t.Fatalf("err=%v want gmail provider_rate_limited (7s)", err)
		}
		if domain.Stage != "tool_search" || domain.ConnectionCount != 2 || domain.AppCount != 2 {
			t.Fatalf("diagnostics = (stage=%q conns=%d apps=%d), want (tool_search, 2, 2)", domain.Stage, domain.ConnectionCount, domain.AppCount)
		}
	})

	t.Run("higher-index 429 fast-fails slow earlier-index peer without 30s stall", func(t *testing.T) {
		gmailEntered := make(chan struct{})
		gmailCanceled := atomic.Bool{}
		slackRateLimit := &composio.RateLimitError{
			Operation:  "search tools",
			RetryAfter: 9 * time.Second,
			Source:     composio.ErrorSourceComposio,
		}
		svc := &Service{
			provider: &orderedErrorSearchProvider{
				searchFn: func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
					switch input.ToolkitSlug {
					case "gmail":
						close(gmailEntered)
						timer := time.NewTimer(5 * time.Second)
						defer timer.Stop()
						select {
						case <-ctx.Done():
							gmailCanceled.Store(true)
							return nil, ctx.Err()
						case <-timer.C:
							return []composio.Tool{tool("GMAIL_LIST", "gmail")}, nil
						}
					case "slack":
						<-gmailEntered
						return nil, slackRateLimit
					default:
						return nil, nil
					}
				},
			},
		}

		started := time.Now()
		tools, err := svc.searchTools(t.Context(), connections, "messages", 10)
		elapsed := time.Since(started)
		if tools != nil {
			t.Fatalf("expected nil tools, got %+v", tools)
		}
		if !gmailCanceled.Load() {
			t.Fatal("expected slow earlier-index gmail peer to be canceled immediately on slack 429")
		}
		if elapsed >= 200*time.Millisecond {
			t.Fatalf("searchTools stalled behind slow earlier peer: elapsed=%v want <200ms", elapsed)
		}
		var domain *Error
		if !errors.As(err, &domain) || domain.Code != "provider_rate_limited" || domain.RetryAfter != 9*time.Second {
			t.Fatalf("err=%v want slack provider_rate_limited (9s)", err)
		}
		if domain.Stage != "tool_search" || domain.ConnectionCount != 2 || domain.AppCount != 2 {
			t.Fatalf("diagnostics = (stage=%q conns=%d apps=%d), want (tool_search, 2, 2)", domain.Stage, domain.ConnectionCount, domain.AppCount)
		}
	})

	t.Run("gmail 429 finishing first cancels higher-index slack immediately to bound latency", func(t *testing.T) {
		slackEntered := make(chan struct{})
		slackCanceled := atomic.Bool{}
		svc := &Service{
			provider: &orderedErrorSearchProvider{
				searchFn: func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
					switch input.ToolkitSlug {
					case "gmail":
						<-slackEntered
						return nil, gmailRateLimit
					case "slack":
						close(slackEntered)
						<-ctx.Done()
						slackCanceled.Store(true)
						return nil, ctx.Err()
					default:
						return nil, nil
					}
				},
			},
		}

		tools, err := svc.searchTools(t.Context(), connections, "messages", 10)
		if tools != nil {
			t.Fatalf("expected nil tools, got %+v", tools)
		}
		if !slackCanceled.Load() {
			t.Fatal("expected higher-index slack goroutine to be canceled when gmail failed")
		}
		var domain *Error
		if !errors.As(err, &domain) || domain.Code != "provider_rate_limited" || domain.RetryAfter != 7*time.Second {
			t.Fatalf("err=%v want gmail provider_rate_limited (7s)", err)
		}
	})

	t.Run("lower-index success after middle-index failure returns middle-index error and cancels higher-index", func(t *testing.T) {
		threeConns := []externalsource.AgentToolConnection{
			{ID: "conn_gmail", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail"},
			{ID: "conn_notion", AppKey: "notion", ToolkitSlug: "notion", UpstreamConnectionID: "ca_notion"},
			{ID: "conn_slack", AppKey: "slack", ToolkitSlug: "slack", UpstreamConnectionID: "ca_slack"},
		}
		slackEntered := make(chan struct{})
		notionFailed := make(chan struct{})
		slackCanceled := atomic.Bool{}
		svc := &Service{
			provider: &orderedErrorSearchProvider{
				searchFn: func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
					switch input.ToolkitSlug {
					case "notion":
						<-slackEntered
						defer close(notionFailed)
						return nil, context.DeadlineExceeded
					case "gmail":
						select {
						case <-notionFailed:
						case <-ctx.Done():
							return nil, ctx.Err()
						}
						return []composio.Tool{tool("GMAIL_LIST", "gmail")}, nil
					case "slack":
						close(slackEntered)
						<-ctx.Done()
						slackCanceled.Store(true)
						return nil, ctx.Err()
					default:
						return nil, nil
					}
				},
			},
		}

		_, err := svc.searchTools(t.Context(), threeConns, "find", 10)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err=%v want DeadlineExceeded from notion", err)
		}
		if !slackCanceled.Load() {
			t.Fatal("expected higher-index slack to be canceled when middle-index notion failed")
		}
	})

	t.Run("filterActiveConnections preserves lowest-index error when higher index fails first", func(t *testing.T) {
		orderedConns := []externalsource.AgentToolConnection{
			{ID: "conn_first", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_first"},
			{ID: "conn_second", AppKey: "slack", ToolkitSlug: "slack", UpstreamConnectionID: "ca_second"},
		}
		firstEntered := make(chan struct{})
		secondDone := make(chan struct{})
		var closeFirst sync.Once
		var closeSecond sync.Once
		svc := &Service{
			logger:                slog.New(slog.DiscardHandler),
			statusCheckRetryDelay: time.Millisecond,
			provider: &orderedErrorSearchProvider{
				statusFn: func(ctx context.Context, upstreamID, _ string) (composio.ConnectionStatus, error) {
					if upstreamID == "ca_second" {
						<-firstEntered
						defer closeSecond.Do(func() { close(secondDone) })
						return "", context.DeadlineExceeded
					}
					closeFirst.Do(func() { close(firstEntered) })
					select {
					case <-secondDone:
					case <-time.After(5 * time.Second):
						return "", errors.New("timed out waiting for ca_second")
					}
					return "", composioHTTPError(t, http.StatusUnauthorized)
				},
			},
		}

		_, err := svc.filterActiveConnections(t.Context(), orderedConns)
		var domain *Error
		if !errors.As(err, &domain) || domain.Code != "provider_auth_failed" {
			t.Fatalf("err=%v want lowest-index provider_auth_failed", err)
		}
		if domain.Stage != "connection_status" || domain.ConnectionCount != 2 || domain.AppCount != 2 {
			t.Fatalf("diagnostics = (stage=%q conns=%d apps=%d), want (connection_status, 2, 2)", domain.Stage, domain.ConnectionCount, domain.AppCount)
		}
	})
}

type reconcileFailingAuthority struct {
	err error
}

func (a reconcileFailingAuthority) ListGrantedAgentToolConnectionsInTx(context.Context, pgx.Tx, string, string, string, string) ([]externalsource.AgentToolConnection, error) {
	return nil, nil
}

func (a reconcileFailingAuthority) LockGrantedAgentToolConnectionInTx(context.Context, pgx.Tx, string, string, string) (externalsource.AgentToolConnection, error) {
	return externalsource.AgentToolConnection{}, nil
}

func (a reconcileFailingAuthority) SetAutoRemindersTx(context.Context, pgx.Tx, string, string, bool) error {
	return nil
}

func (a reconcileFailingAuthority) ScheduleConnectionReconcile(context.Context, string, int64) error {
	return a.err
}

func TestExecuteRealHTTPClientAndDirectGoogleRPCTimeouts(t *testing.T) {
	conn := externalsource.AgentToolConnection{
		ID:                   "conn_gmail_r4",
		AgentActorID:         "actor_agent",
		AppKey:               "gmail",
		ToolkitSlug:          "gmail",
		UpstreamConnectionID: "ca_gmail_r4",
		UserID:               "owner_1",
		WritePolicy:          externalsource.WritePolicyAuto,
	}

	t.Run("real httptest client timeout preserves typed timeout and stages without replay", func(t *testing.T) {
		var executeCalls atomic.Int32
		var sendCalls atomic.Int32
		release := make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasPrefix(r.URL.Path, "/api/v3.1/connected_accounts/"):
				_, _ = w.Write([]byte(`{"user_id":"owner_1","status":"ACTIVE","toolkit":{"slug":"gmail"}}`))
			case r.URL.Path == "/api/v3/tools/GMAIL_FETCH_EMAILS":
				_, _ = w.Write([]byte(`{"slug":"GMAIL_FETCH_EMAILS","name":"Fetch","version":"20260911_00","toolkit":{"slug":"gmail"},"annotations":{"readOnlyHint":true},"input_parameters":{"type":"object"}}`))
			case r.URL.Path == "/api/v3/tools/GMAIL_SEND_DRAFT":
				_, _ = w.Write([]byte(`{"slug":"GMAIL_SEND_DRAFT","name":"Send draft","version":"20260911_00","toolkit":{"slug":"gmail"},"input_parameters":{"type":"object"}}`))
			case r.URL.Path == "/api/v3.1/tools/execute/GMAIL_FETCH_EMAILS":
				executeCalls.Add(1)
				select {
				case <-r.Context().Done():
				case <-release:
				}
			case r.URL.Path == "/api/v3.1/tools/execute/GMAIL_GET_DRAFT":
				executeCalls.Add(1)
				select {
				case <-r.Context().Done():
				case <-release:
				}
			case r.URL.Path == "/api/v3.1/tools/execute/GMAIL_SEND_DRAFT":
				sendCalls.Add(1)
				w.WriteHeader(http.StatusOK)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(func() {
			close(release)
			server.Close()
		})

		httpClient := server.Client()
		httpClient.Timeout = 45 * time.Millisecond
		client, err := composio.New(composio.Config{
			BaseURL:        server.URL,
			APIKey:         "test-key",
			EnvironmentKey: "test",
			HTTPClient:     httpClient,
			RetryLimit:     -1,
			MaxRetryAfter:  time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}
		client.SetConnectionAuthority(func(context.Context, string) (composio.ConnectionBinding, error) {
			return composio.ConnectionBinding{}, nil
		})
		svc := &Service{
			logger:                slog.New(slog.DiscardHandler),
			provider:              client,
			statusCheckRetryDelay: time.Millisecond,
		}
		authFn := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }

		_, fetchErr := svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_FETCH_EMAILS",
			ToolVersion:  "20260911_00",
			Arguments:    map[string]any{"query": "secret-fetch-timeout"},
		}, authFn)
		var fetchDomain *Error
		var fetchNetErr net.Error
		if !errors.As(fetchErr, &fetchDomain) || fetchDomain.Code != "tool_execution_failed" || fetchDomain.Stage != "execute_tool" {
			t.Fatalf("fetch timeout err=%+v want tool_execution_failed/execute_tool", fetchErr)
		}
		if !errors.Is(fetchErr, context.DeadlineExceeded) && (!errors.As(fetchErr, &fetchNetErr) || !fetchNetErr.Timeout()) {
			t.Fatalf("fetch timeout lost typed timeout unwrap: %v", fetchErr)
		}
		if executeCalls.Load() != 1 {
			t.Fatalf("GMAIL_FETCH_EMAILS calls=%d want 1 (no replay)", executeCalls.Load())
		}

		_, draftErr := svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_SEND_DRAFT",
			ToolVersion:  "20260911_00",
			Arguments:    map[string]any{"draft_id": "draft_timeout_1"},
		}, authFn)
		var draftDomain *Error
		var draftNetErr net.Error
		if !errors.As(draftErr, &draftDomain) || draftDomain.Code != "provider_unavailable" || draftDomain.Stage != "read_draft" {
			t.Fatalf("draft timeout err=%+v want provider_unavailable/read_draft", draftErr)
		}
		if !errors.Is(draftErr, context.DeadlineExceeded) && (!errors.As(draftErr, &draftNetErr) || !draftNetErr.Timeout()) {
			t.Fatalf("draft timeout lost typed timeout unwrap: %v", draftErr)
		}
		if executeCalls.Load() != 2 || sendCalls.Load() != 0 {
			t.Fatalf("draft timeout calls=%d sendCalls=%d want 2 and 0", executeCalls.Load(), sendCalls.Load())
		}
	})

	t.Run("directgoogle.ErrRPCTimeout preserves wrapped cause and stages", func(t *testing.T) {
		provider := &executeStageTestProvider{
			tools: map[string]composio.Tool{
				"GMAIL_FETCH_EMAILS": tool("GMAIL_FETCH_EMAILS", "gmail"),
				"GMAIL_SEND_DRAFT":   tool("GMAIL_SEND_DRAFT", "gmail"),
			},
			executeFn: func(_ context.Context, _ string, _ map[string]any) (composio.ToolExecution, error) {
				return composio.ToolExecution{}, directgoogle.ErrRPCTimeout
			},
		}
		svc := &Service{
			logger:                slog.New(slog.DiscardHandler),
			provider:              provider,
			statusCheckRetryDelay: time.Millisecond,
		}
		authFn := func(context.Context) (externalsource.AgentToolConnection, error) { return conn, nil }

		_, fetchErr := svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_FETCH_EMAILS",
			ToolVersion:  provider.tools["GMAIL_FETCH_EMAILS"].Version,
			Arguments:    map[string]any{},
		}, authFn)
		var fetchDomain *Error
		if !errors.As(fetchErr, &fetchDomain) || fetchDomain.Code != "tool_execution_failed" || fetchDomain.Stage != "execute_tool" || !errors.Is(fetchErr, directgoogle.ErrRPCTimeout) {
			t.Fatalf("fetch RPC timeout err=%+v want tool_execution_failed/execute_tool wrapping ErrRPCTimeout", fetchErr)
		}

		_, draftErr := svc.execute(t.Context(), ExecuteInput{
			ConnectionID: conn.ID,
			ToolSlug:     "GMAIL_SEND_DRAFT",
			ToolVersion:  provider.tools["GMAIL_SEND_DRAFT"].Version,
			Arguments:    map[string]any{"draft_id": "draft_rpc_1"},
		}, authFn)
		var draftDomain *Error
		if !errors.As(draftErr, &draftDomain) || draftDomain.Code != "provider_unavailable" || draftDomain.Stage != "read_draft" || !errors.Is(draftErr, directgoogle.ErrRPCTimeout) {
			t.Fatalf("draft RPC timeout err=%+v want provider_unavailable/read_draft wrapping ErrRPCTimeout", draftErr)
		}
		if calls := provider.recordedCalls(); len(calls) != 2 || calls[0] != "GMAIL_FETCH_EMAILS" || calls[1] != "GMAIL_GET_DRAFT" {
			t.Fatalf("unexpected RPC calls=%v want [GMAIL_FETCH_EMAILS GMAIL_GET_DRAFT]", calls)
		}
	})
}

func TestAdjacentLogPathsRedactRawProviderAndPGErrors(t *testing.T) {
	conn := externalsource.AgentToolConnection{
		ID:                   "conn_gmail_redact",
		AgentActorID:         "actor_agent",
		AppKey:               "gmail",
		ToolkitSlug:          "gmail",
		UpstreamConnectionID: "ca_gmail_redact",
		Revision:             4,
		WritePolicy:          externalsource.WritePolicyAuto,
	}

	t.Run("scheduleConnectionReconcile redacts raw PG error message", func(t *testing.T) {
		var logBuf bytes.Buffer
		const secretPG = "pg-reconcile-secret-dsn-778899"
		svc := &Service{
			logger:      slog.New(slog.NewJSONHandler(&logBuf, nil)),
			connections: reconcileFailingAuthority{err: fmt.Errorf("reconcile failed: %w", &pgconn.PgError{Code: "08006", Message: secretPG})},
		}
		svc.scheduleConnectionReconcile(t.Context(), conn)

		rawLogs := logBuf.String()
		if strings.Contains(rawLogs, secretPG) {
			t.Fatalf("reconcile WARN leaked raw PG error text: %s", rawLogs)
		}
		var entry map[string]any
		if err := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &entry); err != nil {
			t.Fatalf("decode reconcile log: %v raw=%q", err, rawLogs)
		}
		if entry["level"] != "WARN" || entry["error_class"] != "pg_08006" {
			t.Fatalf("unexpected reconcile log entry: %+v", entry)
		}
		if _, hasRawErr := entry["error"]; hasRawErr {
			t.Fatalf("reconcile log must not include raw error attribute: %+v", entry)
		}
	})

	t.Run("saveProviderCanvasDraftWithAuth redacts raw provider and PG error strings", func(t *testing.T) {
		for _, tc := range []struct {
			name      string
			err       error
			secret    string
			wantClass string
		}{
			{
				name:      "raw provider secret error",
				err:       errors.New("gmail raw provider-secret-token-445566"),
				secret:    "provider-secret-token-445566",
				wantClass: "*errors.errorString",
			},
			{
				name:      "pg error",
				err:       fmt.Errorf("db write: %w", &pgconn.PgError{Code: "42P01", Message: "pg-draft-secret-table-990011"}),
				secret:    "pg-draft-secret-table-990011",
				wantClass: "pg_42P01",
			},
			{
				name:      "composio HTTP 502 error",
				err:       composioHTTPError(t, http.StatusBadGateway),
				secret:    "never-present",
				wantClass: "http_502",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var logBuf bytes.Buffer
				svc := &Service{
					logger:                slog.New(slog.NewJSONHandler(&logBuf, nil)),
					provider:              &orderedErrorSearchProvider{},
					statusCheckRetryDelay: time.Millisecond,
				}
				_, err := svc.saveProviderCanvasDraftWithAuth(
					t.Context(),
					MailCanvasGmail,
					"",
					func(context.Context) (externalsource.AgentToolConnection, ExternalAttribution, string, error) {
						return conn, ExternalAttribution{}, "tenant_1", nil
					},
					func(context.Context, string, string) (composio.GmailDraft, error) {
						return composio.GmailDraft{}, tc.err
					},
				)
				if err == nil {
					t.Fatal("expected save error")
				}
				rawLogs := logBuf.String()
				if strings.Contains(rawLogs, tc.secret) {
					t.Fatalf("canvas-draft log leaked raw error text %q: %s", tc.secret, rawLogs)
				}
				var entry map[string]any
				if decodeErr := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &entry); decodeErr != nil {
					t.Fatalf("decode canvas-draft log: %v raw=%q", decodeErr, rawLogs)
				}
				if entry["call"] != "mail/canvas-draft" || entry["provider_error"] != tc.wantClass {
					t.Fatalf("unexpected canvas-draft log entry: %+v want provider_error=%q", entry, tc.wantClass)
				}
			})
		}
	})
}

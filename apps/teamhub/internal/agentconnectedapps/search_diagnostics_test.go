package agentconnectedapps

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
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

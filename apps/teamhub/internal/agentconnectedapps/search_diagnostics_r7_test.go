package agentconnectedapps

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

type orderedStatusAndSearchProvider struct {
	statusFn func(ctx context.Context, connectedAccountID, toolkitSlug string) (composio.ConnectionStatus, error)
	searchFn func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error)
}

func (p *orderedStatusAndSearchProvider) GetConnectionStatusForToolkit(ctx context.Context, connectedAccountID, toolkitSlug string) (composio.ConnectionStatus, error) {
	if p.statusFn != nil {
		return p.statusFn(ctx, connectedAccountID, toolkitSlug)
	}
	return composio.ConnectionActive, nil
}

func (p *orderedStatusAndSearchProvider) SearchTools(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
	if p.searchFn != nil {
		return p.searchFn(ctx, input)
	}
	return nil, nil
}

func (p *orderedStatusAndSearchProvider) GetTool(context.Context, string, string) (composio.Tool, error) {
	return composio.Tool{}, errToolNotFound
}

func (p *orderedStatusAndSearchProvider) ExecuteTool(context.Context, string, string, string, string, map[string]any) (composio.ToolExecution, error) {
	return composio.ToolExecution{}, nil
}

func (p *orderedStatusAndSearchProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", nil
}

func TestSearchAndStatusLowerIndexJoinedHTTPStatusPreservesNonRetryableDomainError(t *testing.T) {
	gmailNotFound := composioHTTPError(t, http.StatusNotFound)
	gmailForbidden := composioHTTPError(t, http.StatusForbidden)
	slackUnavailable := composioHTTPError(t, http.StatusServiceUnavailable)

	t.Run("searchTools lower-index gmail joined 404+Canceled vs slack 503 preserves non-retryable tool_not_found", func(t *testing.T) {
		connections := []externalsource.AgentToolConnection{
			{ID: "conn_slack", AppKey: "slack", ToolkitSlug: "slack", UpstreamConnectionID: "ca_slack"},
			{ID: "conn_gmail", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail"},
		}
		const iterations = 50
		for iter := range iterations {
			slackStarted := make(chan struct{})
			var closeSlack sync.Once
			waitForSiblingCancel := iter%2 == 0

			svc := &Service{
				provider: &orderedStatusAndSearchProvider{
					searchFn: func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
						switch input.ToolkitSlug {
						case "slack":
							closeSlack.Do(func() { close(slackStarted) })
							return nil, slackUnavailable
						case "gmail":
							if waitForSiblingCancel {
								<-ctx.Done()
								return nil, errors.Join(gmailNotFound, ctx.Err())
							}
							<-slackStarted
							return nil, errors.Join(gmailNotFound, context.Canceled)
						default:
							return nil, nil
						}
					},
				},
			}

			tools, err := svc.searchTools(t.Context(), connections, "messages", 10)
			if tools != nil {
				t.Fatalf("iter %d: expected nil tools, got %+v", iter, tools)
			}
			var domain *Error
			if !errors.As(err, &domain) {
				t.Fatalf("iter %d: expected *Error, got %T (%v)", iter, err, err)
			}
			if domain.Code != "tool_not_found" || domain.Retryable {
				t.Fatalf("iter %d (waitForSiblingCancel=%v): got code=%q retryable=%t, want non-retryable tool_not_found (err=%v)",
					iter, waitForSiblingCancel, domain.Code, domain.Retryable, err)
			}
			if domain.Stage != "tool_search" || domain.ConnectionCount != 2 || domain.AppCount != 2 {
				t.Fatalf("iter %d: diagnostics=(stage=%q conns=%d apps=%d), want (tool_search, 2, 2)",
					iter, domain.Stage, domain.ConnectionCount, domain.AppCount)
			}
			if status, ok := composio.ErrorStatus(err); !ok || status != http.StatusNotFound {
				t.Fatalf("iter %d: ErrorStatus=(%d, %t), want (404, true)", iter, status, ok)
			}
		}
	})

	t.Run("filterActiveConnections lower-index gmail joined 403+Canceled vs slack 503 preserves non-retryable provider_auth_failed", func(t *testing.T) {
		connections := []externalsource.AgentToolConnection{
			{ID: "conn_gmail", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail"},
			{ID: "conn_slack", AppKey: "slack", ToolkitSlug: "slack", UpstreamConnectionID: "ca_slack"},
		}
		const iterations = 50
		for iter := range iterations {
			slackStarted := make(chan struct{})
			var closeSlack sync.Once
			waitForSiblingCancel := iter%2 == 0

			svc := &Service{
				logger:                slog.New(slog.DiscardHandler),
				statusCheckRetryDelay: time.Millisecond,
				provider: &orderedStatusAndSearchProvider{
					statusFn: func(ctx context.Context, _, toolkitSlug string) (composio.ConnectionStatus, error) {
						switch toolkitSlug {
						case "slack":
							closeSlack.Do(func() { close(slackStarted) })
							return "", slackUnavailable
						case "gmail":
							if waitForSiblingCancel {
								<-ctx.Done()
								return "", errors.Join(gmailForbidden, ctx.Err())
							}
							<-slackStarted
							return "", errors.Join(gmailForbidden, context.Canceled)
						default:
							return composio.ConnectionActive, nil
						}
					},
				},
			}

			active, err := svc.filterActiveConnections(t.Context(), connections)
			if active != nil {
				t.Fatalf("iter %d: expected nil active connections, got %+v", iter, active)
			}
			var domain *Error
			if !errors.As(err, &domain) {
				t.Fatalf("iter %d: expected *Error, got %T (%v)", iter, err, err)
			}
			if domain.Code != "provider_auth_failed" || domain.Retryable {
				t.Fatalf("iter %d (waitForSiblingCancel=%v): got code=%q retryable=%t, want non-retryable provider_auth_failed (err=%v)",
					iter, waitForSiblingCancel, domain.Code, domain.Retryable, err)
			}
			if domain.Stage != "connection_status" || domain.ConnectionCount != 2 || domain.AppCount != 2 {
				t.Fatalf("iter %d: diagnostics=(stage=%q conns=%d apps=%d), want (connection_status, 2, 2)",
					iter, domain.Stage, domain.ConnectionCount, domain.AppCount)
			}
			if status, ok := composio.ErrorStatus(err); !ok || status != http.StatusForbidden {
				t.Fatalf("iter %d: ErrorStatus=(%d, %t), want (403, true)", iter, status, ok)
			}
		}
	})

	t.Run("mapToolError prioritizes structured HTTP status over joined context.Canceled while keeping pure cancellation retryable", func(t *testing.T) {
		http401 := composioHTTPError(t, http.StatusUnauthorized)
		cases := []struct {
			name          string
			phase         string
			operation     string
			err           error
			wantCode      string
			wantRetryable bool
		}{
			{
				name:          "search joined 404 and context.Canceled",
				phase:         "tool_search",
				operation:     "search",
				err:           errors.Join(gmailNotFound, context.Canceled),
				wantCode:      "tool_not_found",
				wantRetryable: false,
			},
			{
				name:          "connection_status joined 403 and context.Canceled",
				phase:         "connection_status",
				operation:     "search",
				err:           errors.Join(gmailForbidden, context.Canceled),
				wantCode:      "provider_auth_failed",
				wantRetryable: false,
			},
			{
				name:          "connection_status joined 404 and context.Canceled",
				phase:         "connection_status",
				operation:     "search",
				err:           errors.Join(gmailNotFound, context.Canceled),
				wantCode:      "provider_auth_failed",
				wantRetryable: false,
			},
			{
				name:          "connection_status joined 401 and context.Canceled",
				phase:         "connection_status",
				operation:     "search",
				err:           errors.Join(http401, context.Canceled),
				wantCode:      "provider_auth_failed",
				wantRetryable: false,
			},
			{
				name:          "pure context.Canceled remains retryable provider_unavailable",
				phase:         "tool_search",
				operation:     "search",
				err:           context.Canceled,
				wantCode:      "provider_unavailable",
				wantRetryable: true,
			},
			{
				name:          "wrapped pure context.Canceled remains retryable provider_unavailable",
				phase:         "tool_search",
				operation:     "search",
				err:           fmt.Errorf("aborted: %w", context.Canceled),
				wantCode:      "provider_unavailable",
				wantRetryable: true,
			},
			{
				name:          "pure context.DeadlineExceeded remains retryable provider_unavailable",
				phase:         "tool_search",
				operation:     "search",
				err:           context.DeadlineExceeded,
				wantCode:      "provider_unavailable",
				wantRetryable: true,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				mapped := mapToolError(&providerOperationError{phase: tc.phase, err: tc.err}, tc.operation)
				if mapped.Code != tc.wantCode || mapped.Retryable != tc.wantRetryable {
					t.Fatalf("mapped=(code=%q retryable=%t), want (%q, %t)",
						mapped.Code, mapped.Retryable, tc.wantCode, tc.wantRetryable)
				}
			})
		}
	})
}

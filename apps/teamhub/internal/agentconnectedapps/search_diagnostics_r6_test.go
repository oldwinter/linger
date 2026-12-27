package agentconnectedapps

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestIsPureContextCanceledClassification(t *testing.T) {
	rateLimitErr := &composio.RateLimitError{
		Operation:  "search tools",
		RetryAfter: 5 * time.Second,
		Source:     composio.ErrorSourceComposio,
	}
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{name: "nil", err: nil, want: false},
		{name: "direct context.Canceled", err: context.Canceled, want: true},
		{name: "wrapped context.Canceled", err: fmt.Errorf("fetch failed: %w", context.Canceled), want: true},
		{name: "joined pure context.Canceled", err: errors.Join(context.Canceled, fmt.Errorf("peer: %w", context.Canceled)), want: true},
		{name: "joined rate limit and context.Canceled", err: errors.Join(rateLimitErr, context.Canceled), want: false},
		{name: "joined context.Canceled and rate limit", err: errors.Join(context.Canceled, rateLimitErr), want: false},
		{name: "wrapped joined business error and context.Canceled", err: fmt.Errorf("gmail: %w", errors.Join(rateLimitErr, context.Canceled)), want: false},
		{name: "joined DeadlineExceeded and context.Canceled", err: errors.Join(context.DeadlineExceeded, context.Canceled), want: false},
		{name: "joined custom error and context.Canceled", err: errors.Join(errors.New("upstream error"), context.Canceled), want: false},
		{name: "domain Error wrapping context.Canceled", err: &Error{Code: "provider_unavailable", Message: "unavailable", cause: context.Canceled}, want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isPureContextCanceled(tc.err); got != tc.want {
				t.Fatalf("isPureContextCanceled(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

func TestSearchToolsLowerIndexJoinedBusinessErrorNeverDisplacedBySiblingCancel(t *testing.T) {
	connections := []externalsource.AgentToolConnection{
		{ID: "conn_slack", AppKey: "slack", ToolkitSlug: "slack", UpstreamConnectionID: "ca_slack"},
		{ID: "conn_gmail", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail"},
	}
	gmailRateLimit := &composio.RateLimitError{
		Operation:  "search tools",
		RetryAfter: 9 * time.Second,
		Source:     composio.ErrorSourceComposio,
	}
	slackUnavailable := composioHTTPError(t, http.StatusServiceUnavailable)

	t.Run("150 iterations with lower-index gmail joined 429+Canceled vs slack 503 always return gmail 429", func(t *testing.T) {
		const iterations = 150
		for iter := range iterations {
			slackStarted := make(chan struct{})
			var closeSlack sync.Once
			waitForSiblingCancel := iter%2 == 0

			svc := &Service{
				provider: &orderedErrorSearchProvider{
					searchFn: func(ctx context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
						switch input.ToolkitSlug {
						case "slack":
							closeSlack.Do(func() { close(slackStarted) })
							return nil, slackUnavailable
						case "gmail":
							if waitForSiblingCancel {
								<-ctx.Done()
								return nil, errors.Join(gmailRateLimit, ctx.Err())
							}
							<-slackStarted
							return nil, errors.Join(gmailRateLimit, context.Canceled)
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
			if !errors.As(err, &domain) || domain.Code != "provider_rate_limited" || domain.RetryAfter != 9*time.Second {
				t.Fatalf("iter %d (waitForSiblingCancel=%v): slack 503 displaced lower-index joined gmail 429: got err=%v",
					iter, waitForSiblingCancel, err)
			}
		}
	})

	t.Run("pure context.Canceled from canceled slow peer is still suppressed cleanly", func(t *testing.T) {
		gmailEntered := make(chan struct{})
		var gmailCanceled atomic.Bool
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
							return nil, fmt.Errorf("gmail aborted: %w", ctx.Err())
						case <-timer.C:
							return []composio.Tool{tool("GMAIL_LIST", "gmail")}, nil
						}
					case "slack":
						<-gmailEntered
						return nil, slackUnavailable
					default:
						return nil, nil
					}
				},
			},
		}

		started := time.Now()
		_, err := svc.searchTools(t.Context(), connections, "messages", 10)
		elapsed := time.Since(started)
		if !gmailCanceled.Load() {
			t.Fatal("expected slow gmail peer to be canceled promptly")
		}
		if elapsed >= 200*time.Millisecond {
			t.Fatalf("slow peer cancellation exceeded 200ms: elapsed=%v", elapsed)
		}
		var domain *Error
		if !errors.As(err, &domain) || domain.Code != "provider_unavailable" {
			t.Fatalf("got err=%v want slack provider_unavailable", err)
		}
		if status, ok := composio.ErrorStatus(err); !ok || status != http.StatusServiceUnavailable {
			t.Fatalf("expected slack HTTP 503 to win over pure sibling cancellation, got status=%d ok=%v err=%v", status, ok, err)
		}
	})
}

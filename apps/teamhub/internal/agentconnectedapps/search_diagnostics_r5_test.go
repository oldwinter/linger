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

func TestConcurrentSharedDomainErrorDecorationHasNoRace(t *testing.T) {
	sharedErr := &Error{
		Code:      "provider_unavailable",
		Message:   "shared provider unavailable error",
		Retryable: true,
		Issues: []Issue{
			{Path: "provider", Code: "upstream_down", Message: "upstream down"},
		},
	}

	const workers = 32

	t.Run("32 concurrent searchTools callers sharing one provider *Error have zero races and exact counts", func(t *testing.T) {
		svc := &Service{
			provider: &orderedErrorSearchProvider{
				searchFn: func(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error) {
					return nil, sharedErr
				},
			},
		}

		appKeys := []string{"gmail", "notion", "slack", "github"}
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, workers)
		wantConns := make([]int, workers)
		wantApps := make([]int, workers)

		for i := range workers {
			numApps := (i % len(appKeys)) + 1
			connsPerApp := ((i / len(appKeys)) % 3) + 1
			conns := make([]externalsource.AgentToolConnection, 0, numApps*connsPerApp)
			for a := range numApps {
				key := appKeys[a]
				for c := range connsPerApp {
					conns = append(conns, externalsource.AgentToolConnection{
						ID:                   fmt.Sprintf("conn_%d_%s_%d", i, key, c),
						AppKey:               key,
						ToolkitSlug:          key,
						UpstreamConnectionID: fmt.Sprintf("ca_%d_%s_%d", i, key, c),
					})
				}
			}
			wantConns[i] = len(conns)
			wantApps[i] = numApps

			wg.Add(1)
			go func(idx int, workerConns []externalsource.AgentToolConnection) {
				defer wg.Done()
				<-start
				_, callErr := svc.searchTools(t.Context(), workerConns, "messages", 10)
				errs[idx] = callErr
			}(i, conns)
		}

		close(start)
		wg.Wait()

		for i := range workers {
			var domain *Error
			if !errors.As(errs[i], &domain) {
				t.Fatalf("worker %d: expected *Error, got %T (%v)", i, errs[i], errs[i])
			}
			if domain == sharedErr {
				t.Fatalf("worker %d: returned shared *Error pointer without cloning", i)
			}
			if domain.Stage != "tool_search" || domain.ConnectionCount != wantConns[i] || domain.AppCount != wantApps[i] {
				t.Fatalf("worker %d: diagnostics=(stage=%q conns=%d apps=%d), want (tool_search, %d, %d)",
					i, domain.Stage, domain.ConnectionCount, domain.AppCount, wantConns[i], wantApps[i])
			}
			if len(domain.Issues) != 1 || domain.Issues[0].Code != "upstream_down" {
				t.Fatalf("worker %d: unexpected issues %+v", i, domain.Issues)
			}
			// Mutating the returned copy's Issues must not leak into sharedErr.
			domain.Issues[0].Code = fmt.Sprintf("mutated_%d", i)
		}

		if sharedErr.Stage != "" || sharedErr.ConnectionCount != 0 || sharedErr.AppCount != 0 {
			t.Fatalf("sharedErr was mutated in place: stage=%q conns=%d apps=%d",
				sharedErr.Stage, sharedErr.ConnectionCount, sharedErr.AppCount)
		}
		if len(sharedErr.Issues) != 1 || sharedErr.Issues[0].Code != "upstream_down" {
			t.Fatalf("sharedErr.Issues was mutated: %+v", sharedErr.Issues)
		}
	})

	t.Run("wrapped shared *Error preserves outer cause while cloning without mutation", func(t *testing.T) {
		wrapped := errors.Join(sharedErr, context.DeadlineExceeded)
		decorated := attachSearchDiagnostics(wrapped, "virtual_connections", 5, 3)

		var domain *Error
		if !errors.As(decorated, &domain) {
			t.Fatalf("expected *Error, got %T (%v)", decorated, decorated)
		}
		if !errors.Is(decorated, context.DeadlineExceeded) {
			t.Fatalf("decorated error lost wrapped DeadlineExceeded: %v", decorated)
		}
		if domain.Stage != "virtual_connections" || domain.ConnectionCount != 5 || domain.AppCount != 3 {
			t.Fatalf("diagnostics=(stage=%q conns=%d apps=%d), want (virtual_connections, 5, 3)",
				domain.Stage, domain.ConnectionCount, domain.AppCount)
		}
		if sharedErr.Stage != "" || sharedErr.ConnectionCount != 0 || sharedErr.AppCount != 0 {
			t.Fatalf("sharedErr was mutated via wrapped decoration: %+v", sharedErr)
		}
	})
}

func TestSearchToolsLowerIndexImmediateErrorNeverDisplacedBySiblingCancel(t *testing.T) {
	connections := []externalsource.AgentToolConnection{
		{ID: "conn_slack", AppKey: "slack", ToolkitSlug: "slack", UpstreamConnectionID: "ca_slack"},
		{ID: "conn_gmail", AppKey: "gmail", ToolkitSlug: "gmail", UpstreamConnectionID: "ca_gmail"},
	}
	gmailRateLimit := &composio.RateLimitError{
		Operation:  "search tools",
		RetryAfter: 7 * time.Second,
		Source:     composio.ErrorSourceComposio,
	}
	slackUnavailable := composioHTTPError(t, http.StatusServiceUnavailable)

	t.Run("250 concurrent iterations with gmail 429 vs slack 503 always return gmail 429", func(t *testing.T) {
		const iterations = 250
		for iter := range iterations {
			// Alternate natural scheduling with forced slack-first starts to exercise
			// both goroutine orders deterministically.
			slackStarted := make(chan struct{})
			forceSlackFirst := iter%2 == 1
			var closeSlack sync.Once

			svc := &Service{
				provider: &orderedErrorSearchProvider{
					searchFn: func(_ context.Context, input composio.ToolSearchRequest) ([]composio.Tool, error) {
						switch input.ToolkitSlug {
						case "slack":
							closeSlack.Do(func() { close(slackStarted) })
							return nil, slackUnavailable
						case "gmail":
							if forceSlackFirst {
								<-slackStarted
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
				t.Fatalf("iter %d: expected nil tools, got %+v", iter, tools)
			}
			var domain *Error
			if !errors.As(err, &domain) || domain.Code != "provider_rate_limited" || domain.RetryAfter != 7*time.Second {
				t.Fatalf("iter %d (forceSlackFirst=%v): slack 503 displaced gmail 429: got err=%v", iter, forceSlackFirst, err)
			}
			if domain.Stage != "tool_search" || domain.ConnectionCount != 2 || domain.AppCount != 2 {
				t.Fatalf("iter %d: unexpected diagnostics stage=%q conns=%d apps=%d",
					iter, domain.Stage, domain.ConnectionCount, domain.AppCount)
			}
		}
	})

	t.Run("slow app 0 respecting ctx.Done still fast-fails on app 1 immediate 429 under 200ms", func(t *testing.T) {
		gmailEntered := make(chan struct{})
		var gmailCanceled atomic.Bool
		slackRateLimit := &composio.RateLimitError{
			Operation:  "search tools",
			RetryAfter: 11 * time.Second,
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
		_, err := svc.searchTools(t.Context(), connections, "messages", 10)
		elapsed := time.Since(started)
		if !gmailCanceled.Load() {
			t.Fatal("expected slow app[0] peer to be canceled promptly")
		}
		if elapsed >= 200*time.Millisecond {
			t.Fatalf("slow peer fast-fail exceeded 200ms: elapsed=%v", elapsed)
		}
		var domain *Error
		if !errors.As(err, &domain) || domain.Code != "provider_rate_limited" || domain.RetryAfter != 11*time.Second {
			t.Fatalf("got err=%v want slack provider_rate_limited (11s)", err)
		}
	})
}

package localmodels

import (
	"context"
	"errors"
	"net/http/httptrace"
	"sync/atomic"
	"testing"
	"time"
)

// P1: caller cancellation before LoadModel entry or during its /health
// readiness probe must propagate as caller cancellation WITHOUT being
// mistaken for persistent server failure: no health-counter changes, no
// recovery stop of the healthy shared child (Model A stays loaded on
// the same generation), and a fresh live retry succeeds cleanly.
func TestR16CallerCancelReadinessPreservesSharedChild(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"control", "beforeEntry", "duringHealth"} {
		t.Run(mode, func(t *testing.T) {
			b := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_TWO_MODELS": "1", "GORACE": "atexit_sleep_ms=0"})
			ctx, stop := context.WithTimeout(context.Background(), 8*time.Second)
			defer stop()
			defer b.Close(ctx)
			s, _, err := b.Snapshot(ctx, time.Now())
			if err != nil || len(s.Models) != 2 {
				t.Fatalf("snapshot: %v, len=%d", err, len(s.Models))
			}
			a, c := s.Models[0].ID, s.Models[1].ID
			if err := b.UnloadModel(ctx, c); err != nil {
				t.Fatal(err)
			}
			s, _, err = b.Snapshot(ctx, time.Now())
			if err != nil || s.Models[0].State != "loaded" || s.Models[1].State == "loaded" || !b.Healthy(ctx) {
				t.Fatalf("precondition: err=%v rows=%+v", err, s.Models)
			}
			gen, exited := b.ProcessGenerationAndExited()
			req, cancel := context.WithCancel(ctx)
			defer cancel()
			var writes atomic.Int32
			if mode == "beforeEntry" {
				cancel()
			}
			if mode == "duringHealth" {
				req = httptrace.WithClientTrace(req, &httptrace.ClientTrace{WroteRequest: func(httptrace.WroteRequestInfo) {
					writes.Add(1)
					cancel()
				}})
			}
			first := b.LoadModel(req, c)
			running := b.Running()
			next, _ := b.ProcessGenerationAndExited()
			b.mu.Lock()
			unhealthy := b.consecutiveUnhealthy
			unexpected := b.unexpectedExit
			b.mu.Unlock()
			retry := b.LoadModel(ctx, c)
			s, _, err = b.Snapshot(ctx, time.Now())
			t.Logf("%s loaded, %s idle: first=%v tracedWrites=%d gen=%d->%d exited=%v running=%v unhealthy=%d unexpected=%v live retry=%v finalA=%v finalB=%v", a, c, first, writes.Load(), gen, next, exitedClosed(exited), running, unhealthy, unexpected, retry, s.Models[0].State, s.Models[1].State)
			if mode == "control" && first != nil {
				t.Fatal(first)
			}
			if mode != "control" && !errors.Is(first, context.Canceled) {
				t.Fatalf("expected caller cancellation: %v", first)
			}
			if !running || gen != next || exitedClosed(exited) || retry != nil {
				t.Fatal("healthy shared child lost and fresh load blocked")
			}
			if mode != "control" && (unhealthy != 0 || unexpected) {
				t.Errorf("caller cancellation mutated failure counters: unhealthy=%d unexpected=%v", unhealthy, unexpected)
			}
			if err != nil || s.Models[0].State != "loaded" || s.Models[1].State != "loaded" {
				t.Fatalf("final snapshot: err=%v rows=%+v", err, s.Models)
			}
		})
	}
}

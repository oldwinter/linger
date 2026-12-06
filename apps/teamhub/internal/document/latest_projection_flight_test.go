package document

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestEnsureLatestProjectionConcurrentWithClose(t *testing.T) {
	for iter := range 10 {
		var closed atomic.Bool
		var afterClose atomic.Int32
		var started atomic.Int32
		firstStarted := make(chan struct{}, 1)

		svc := New(nil)
		svc.materializeProjection = func(ctx context.Context, _ string, _ latestProjectionCandidate) (bool, error) {
			if closed.Load() {
				afterClose.Add(1)
			}
			if started.Add(1) == 1 {
				firstStarted <- struct{}{}
			}
			<-ctx.Done()
			if closed.Load() {
				afterClose.Add(1)
			}
			return false, ctx.Err()
		}

		const callers = 8
		var wg sync.WaitGroup
		wg.Add(callers)
		for i := range callers {
			go func(idx int) {
				defer wg.Done()
				candidate := latestProjectionCandidate{
					documentID:           fmt.Sprintf("doc-%d", idx%3),
					revisionID:           "rev-1",
					representationFormat: "markdown",
				}
				_, _ = svc.ensureLatestProjection(context.Background(), "tenant-1", candidate)
			}(i)
		}

		select {
		case <-firstStarted:
		case <-time.After(2 * time.Second):
			t.Fatalf("iter %d: timed out waiting for projection flight to start", iter)
		}

		svc.Close()
		closed.Store(true)
		wg.Wait()

		// Calls after Close must fail fast with context.Canceled without running materializeProjection.
		settled, err := svc.ensureLatestProjection(context.Background(), "tenant-1", latestProjectionCandidate{
			documentID:           "doc-after-close",
			revisionID:           "rev-1",
			representationFormat: "markdown",
		})
		if settled || !errors.Is(err, context.Canceled) {
			t.Fatalf("iter %d: post-close ensureLatestProjection = (%v, %v), want (false, context.Canceled)", iter, settled, err)
		}

		if got := afterClose.Load(); got != 0 {
			t.Fatalf("iter %d: %d projection callbacks ran after Close returned", iter, got)
		}
	}
}

func TestEnsureLatestProjectionRecoversPanic(t *testing.T) {
	var calls atomic.Int32
	svc := New(nil)
	t.Cleanup(svc.Close)

	svc.materializeProjection = func(_ context.Context, _ string, _ latestProjectionCandidate) (bool, error) {
		if calls.Add(1) == 1 {
			panic("projection boom")
		}
		return true, nil
	}

	candidate := latestProjectionCandidate{
		documentID:           "doc-panic",
		revisionID:           "rev-1",
		representationFormat: "markdown",
	}
	settled, err := svc.ensureLatestProjection(context.Background(), "tenant-1", candidate)
	if settled || err == nil || !strings.Contains(err.Error(), "panic") {
		t.Fatalf("first call = (%v, %v), want recovered panic error", settled, err)
	}

	// Flight map entry was cleaned up so a retry succeeds cleanly.
	settled, err = svc.ensureLatestProjection(context.Background(), "tenant-1", candidate)
	if !settled || err != nil {
		t.Fatalf("retry call = (%v, %v), want (true, nil)", settled, err)
	}
}

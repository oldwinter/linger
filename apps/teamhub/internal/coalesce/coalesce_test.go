package coalesce

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestGroupCancelsBackendImmediatelyWhenAllWaitersCancel(t *testing.T) {
	t.Parallel()

	var g Group[string]
	entered := make(chan struct{})
	secondJoined := make(chan struct{})
	backendCanceled := make(chan struct{})
	var joinedOnce sync.Once
	var calls atomic.Int32

	g.SetOnJoinHook(func(key string, waiters int) {
		if key == "k1" && waiters == 2 {
			joinedOnce.Do(func() { close(secondJoined) })
		}
	})

	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()

	err1 := make(chan error, 1)
	err2 := make(chan error, 1)

	runFn := func(ctx context.Context) (string, error) {
		if calls.Add(1) == 1 {
			close(entered)
			<-ctx.Done()
			close(backendCanceled)
			return "", ctx.Err()
		}
		return "fresh", nil
	}

	go func() {
		_, err := g.Do(ctx1, "k1", 5*time.Second, runFn)
		err1 <- err
	}()
	<-entered

	go func() {
		_, err := g.Do(ctx2, "k1", 5*time.Second, runFn)
		err2 <- err
	}()
	<-secondJoined

	// Canceling the first waiter MUST NOT cancel the backend while waiter 2 stays.
	cancel1()
	if err := <-err1; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiter 1 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		t.Fatal("backend canceled prematurely while waiter 2 was still waiting")
	default:
	}

	// Canceling the final waiter MUST cancel the backend immediately.
	cancelStart := time.Now()
	cancel2()
	if err := <-err2; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiter 2 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		if elapsed := time.Since(cancelStart); elapsed > 200*time.Millisecond {
			t.Fatalf("backend took %v to observe cancellation after last waiter left", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for backend cancellation after last waiter canceled")
	}

	// A new caller arriving after all waiters canceled starts a fresh uncanceled flight.
	got, err := g.Do(t.Context(), "k1", 5*time.Second, runFn)
	if err != nil {
		t.Fatalf("fresh flight after canceled cohort failed: %v", err)
	}
	if got != "fresh" {
		t.Fatalf("fresh flight value = %q, want fresh", got)
	}
}

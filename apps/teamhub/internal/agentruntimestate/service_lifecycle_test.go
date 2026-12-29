package agentruntimestate

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func isRegisteredForWorkSettled(target *Service) bool {
	return slices.Contains(snapshotWorkSettledServices(), target)
}

func TestServiceCloseContextUnregistersAndCancelsInFlightWorkSettled(t *testing.T) {
	svc := New(nil)
	t.Cleanup(func() { svc.Close() })

	started := make(chan struct{})
	canceled := make(chan struct{}, 1)
	var afterClose atomic.Int32
	var closed atomic.Bool

	svc.OnAgentLocalWorkSettled(func(ctx context.Context, _, _ string) error {
		if closed.Load() {
			afterClose.Add(1)
		}
		close(started)
		<-ctx.Done()
		select {
		case canceled <- struct{}{}:
		default:
		}
		return ctx.Err()
	})
	if !isRegisteredForWorkSettled(svc) {
		t.Fatal("expected service to be registered in workSettledRegistryServices")
	}

	dispatchAsyncWorkSettled([]*Service{svc}, "ctx_1", "tenant_1", "actor_1")
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async work-settled hook to start")
	}

	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := svc.CloseContext(closeCtx); err != nil {
		t.Fatalf("CloseContext: %v", err)
	}
	closed.Store(true)

	select {
	case <-canceled:
	default:
		t.Fatal("expected in-flight async work-settled hook context to be canceled")
	}
	if isRegisteredForWorkSettled(svc) {
		t.Fatal("service remained in workSettledRegistryServices after CloseContext")
	}

	// Registering another hook or dispatching after CloseContext must be a no-op
	// and must not re-add svc to the package registry.
	svc.OnAgentLocalWorkSettled(func(context.Context, string, string) error {
		afterClose.Add(1)
		return nil
	})
	if isRegisteredForWorkSettled(svc) {
		t.Fatal("closed service was re-registered in workSettledRegistryServices")
	}
	dispatchAsyncWorkSettled([]*Service{svc}, "ctx_2", "tenant_1", "actor_1")
	WaitForAsyncWorkSettledNotifications()
	if got := afterClose.Load(); got != 0 {
		t.Fatalf("post-close work-settled hook calls = %d, want 0", got)
	}
}

func TestServiceCloseContextRespectsCallerDeadlineAndIsIdempotent(t *testing.T) {
	svc := New(nil)
	t.Cleanup(func() { svc.Close() })

	started := make(chan struct{})
	release := make(chan struct{})
	svc.OnAgentLocalWorkSettled(func(ctx context.Context, _, _ string) error {
		close(started)
		<-ctx.Done()
		<-release
		return ctx.Err()
	})

	dispatchAsyncWorkSettled([]*Service{svc}, "ctx_deadline", "tenant_1", "actor_1")
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for hook start")
	}

	shortCtx, shortCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer shortCancel()
	if err := svc.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
	}
	if isRegisteredForWorkSettled(svc) {
		t.Fatal("service must be unregistered immediately on BeginClose even before in-flight hook exits")
	}

	close(release)
	drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer drainCancel()
	if err := svc.CloseContext(drainCtx); err != nil {
		t.Fatalf("CloseContext(drainCtx) = %v, want nil", err)
	}
	// Repeated close calls must be idempotent.
	svc.BeginClose()
	svc.Close()
}

func TestServiceCloseConcurrentWithRegistrationAndDispatchNoRace(t *testing.T) {
	for iter := range 10 {
		svc := New(nil)
		var closed atomic.Bool
		var postCloseCalls atomic.Int32

		svc.OnAgentLocalWorkSettled(func(ctx context.Context, _, _ string) error {
			if closed.Load() {
				postCloseCalls.Add(1)
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(2 * time.Millisecond):
				return nil
			}
		})

		start := make(chan struct{})
		const workers = 6
		var wg sync.WaitGroup
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				<-start
				for range 10 {
					svc.OnAgentLocalWorkSettled(func(ctx context.Context, _, _ string) error {
						if closed.Load() {
							postCloseCalls.Add(1)
						}
						return ctx.Err()
					})
					dispatchAsyncWorkSettled([]*Service{svc}, "ctx_race", "tenant_1", "actor_1")
				}
			}()
		}

		close(start)
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := svc.CloseContext(closeCtx); err != nil {
			cancel()
			t.Fatalf("iter %d CloseContext: %v", iter, err)
		}
		cancel()
		closed.Store(true)
		wg.Wait()
		WaitForAsyncWorkSettledNotifications()

		if isRegisteredForWorkSettled(svc) {
			t.Fatalf("iter %d: closed service leaked in workSettledRegistryServices", iter)
		}
		if got := postCloseCalls.Load(); got != 0 {
			t.Fatalf("iter %d: %d hook executions ran after CloseContext returned", iter, got)
		}
	}
}

func TestServiceZeroValueCloseIsSafe(t *testing.T) {
	var nilSvc *Service
	nilSvc.BeginClose()
	if err := nilSvc.CloseContext(context.Background()); err != nil {
		t.Fatalf("nil CloseContext = %v", err)
	}
	nilSvc.Close()

	zeroSvc := &Service{}
	zeroSvc.BeginClose()
	if err := zeroSvc.CloseContext(context.Background()); err != nil {
		t.Fatalf("zero CloseContext = %v", err)
	}
	zeroSvc.Close()
}

package imchannel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type lifecycleBlockingNodeClient struct {
	reconcileStarted  chan struct{}
	reconcileCanceled chan struct{}
	reconcileRelease  chan struct{}
	reconcileOnce     sync.Once
	reconcileCalls    atomic.Int32
	reconcileAfter    atomic.Int32

	revokeStarted  chan struct{}
	revokeCanceled chan struct{}
	revokeRelease  chan struct{}
	revokeOnce     sync.Once
	revokeCalls    atomic.Int32
	revokeAfter    atomic.Int32
	revokeErr      error

	closed atomic.Bool
}

func (c *lifecycleBlockingNodeClient) Reconcile(ctx context.Context) (int, error) {
	c.reconcileCalls.Add(1)
	if c.closed.Load() {
		c.reconcileAfter.Add(1)
	}
	c.reconcileOnce.Do(func() {
		if c.reconcileStarted != nil {
			close(c.reconcileStarted)
		}
	})
	if c.reconcileRelease != nil {
		<-ctx.Done()
		if c.reconcileCanceled != nil {
			select {
			case c.reconcileCanceled <- struct{}{}:
			default:
			}
		}
		<-c.reconcileRelease
		return 0, ctx.Err()
	}
	<-ctx.Done()
	return 0, ctx.Err()
}

func (c *lifecycleBlockingNodeClient) RevokeBinding(ctx context.Context, _, _ string) error {
	c.revokeCalls.Add(1)
	if c.closed.Load() {
		c.revokeAfter.Add(1)
	}
	c.revokeOnce.Do(func() {
		if c.revokeStarted != nil {
			close(c.revokeStarted)
		}
	})
	if c.revokeRelease != nil {
		<-ctx.Done()
		if c.revokeCanceled != nil {
			select {
			case c.revokeCanceled <- struct{}{}:
			default:
			}
		}
		<-c.revokeRelease
		return ctx.Err()
	}
	if c.revokeErr != nil {
		return c.revokeErr
	}
	return nil
}

func (*lifecycleBlockingNodeClient) Plugins(context.Context) ([]Plugin, error) { return nil, nil }
func (*lifecycleBlockingNodeClient) WakeRoom(context.Context, string) error    { return nil }
func (*lifecycleBlockingNodeClient) StartPairing(context.Context, string, *ChannelTarget) (NodePairingResult, error) {
	return NodePairingResult{}, nil
}
func (*lifecycleBlockingNodeClient) PollPairing(context.Context, string) (NodePairingResult, error) {
	return NodePairingResult{}, nil
}
func (*lifecycleBlockingNodeClient) SubmitPairingVerifyCode(context.Context, string, string) (NodePairingResult, error) {
	return NodePairingResult{}, nil
}
func (*lifecycleBlockingNodeClient) TestChannel(context.Context, string, map[string]any, map[string]any) (NodeTestResult, error) {
	return NodeTestResult{}, nil
}

type postCloseTrackingStore struct {
	*fakeStore
	closed           atomic.Bool
	deleteAfterClose atomic.Int32
}

func (s *postCloseTrackingStore) DeleteIMChannelPendingRevoke(ctx context.Context, bindingID string) error {
	if s.closed.Load() {
		s.deleteAfterClose.Add(1)
	}
	return s.fakeStore.DeleteIMChannelPendingRevoke(ctx, bindingID)
}

func TestServiceCloseContextCancelsAndDrainsRevokeRetryBackoff(t *testing.T) {
	t.Parallel()
	fs := &postCloseTrackingStore{fakeStore: newFakeStore()}
	node := &lifecycleBlockingNodeClient{}
	svc := New(fs, nil, nil, nil, node, slog.New(slog.NewTextHandler(io.Discard, nil)))
	// Long backoff delay proves CloseContext cancels the timer immediately instead of sleeping.
	svc.revokeRetryDelays = []time.Duration{30 * time.Second}
	svc.markRevokePending("imc_backoff")

	svc.retryRevokeBindingAsync("imc_backoff", "disconnected")

	start := time.Now()
	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := svc.CloseContext(closeCtx); err != nil {
		t.Fatalf("CloseContext: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("CloseContext waited %v instead of canceling backoff timer promptly", elapsed)
	}
	node.closed.Store(true)
	fs.closed.Store(true)

	if got := node.revokeCalls.Load(); got != 0 {
		t.Fatalf("RevokeBinding calls = %d, want 0 (timer should cancel before RPC)", got)
	}
	svc.revokedMu.RLock()
	remaining := len(svc.revokeRetryInFlight)
	svc.revokedMu.RUnlock()
	if remaining != 0 {
		t.Fatalf("revokeRetryInFlight leaked %d entries after CloseContext", remaining)
	}

	// Post-close spawns must be no-ops.
	svc.retryRevokeBindingAsync("imc_after", "disconnected")
	svc.reconcileBestEffort()
	time.Sleep(10 * time.Millisecond)
	if node.revokeAfter.Load() != 0 || node.reconcileAfter.Load() != 0 || fs.deleteAfterClose.Load() != 0 {
		t.Fatalf("post-close calls detected: revoke=%d reconcile=%d delete=%d",
			node.revokeAfter.Load(), node.reconcileAfter.Load(), fs.deleteAfterClose.Load())
	}
}

func TestServiceCloseContextCancelsAndDrainsInFlightRevokeAndReconcile(t *testing.T) {
	t.Parallel()
	fs := &postCloseTrackingStore{fakeStore: newFakeStore()}
	node := &lifecycleBlockingNodeClient{
		reconcileStarted:  make(chan struct{}),
		reconcileCanceled: make(chan struct{}, 1),
		reconcileRelease:  make(chan struct{}),
		revokeStarted:     make(chan struct{}),
		revokeCanceled:    make(chan struct{}, 1),
		revokeRelease:     make(chan struct{}),
	}
	svc := New(fs, nil, nil, nil, node, slog.New(slog.NewTextHandler(io.Discard, nil)))
	svc.revokeRetryDelays = []time.Duration{time.Millisecond}
	svc.markRevokePending("imc_inflight")

	svc.reconcileBestEffort()
	svc.retryRevokeBindingAsync("imc_inflight", "disabled")

	select {
	case <-node.reconcileStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Reconcile to start")
	}
	select {
	case <-node.revokeStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for retry RevokeBinding to start")
	}

	// CloseContext must respect caller deadline while in-flight RPCs have not returned yet,
	// while still canceling their contexts immediately.
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer shortCancel()
	if err := svc.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
	}
	select {
	case <-node.reconcileCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected Reconcile context to be canceled by CloseContext")
	}
	select {
	case <-node.revokeCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected retry RevokeBinding context to be canceled by CloseContext")
	}

	close(node.reconcileRelease)
	close(node.revokeRelease)

	drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer drainCancel()
	if err := svc.CloseContext(drainCtx); err != nil {
		t.Fatalf("CloseContext(drainCtx) = %v, want nil", err)
	}
	node.closed.Store(true)
	fs.closed.Store(true)

	// Idempotent close calls must return immediately.
	svc.BeginClose()
	svc.Close()
	if fs.deleteAfterClose.Load() != 0 {
		t.Fatalf("DeleteIMChannelPendingRevoke called %d times after CloseContext", fs.deleteAfterClose.Load())
	}
}

func TestServiceCloseConcurrentWithBackgroundSpawnsNoRace(t *testing.T) {
	t.Parallel()
	for iter := range 10 {
		fs := &postCloseTrackingStore{fakeStore: newFakeStore()}
		node := &lifecycleBlockingNodeClient{revokeErr: errors.New("unavailable")}
		svc := New(fs, nil, nil, nil, node, slog.New(slog.NewTextHandler(io.Discard, nil)))
		svc.revokeRetryDelays = []time.Duration{time.Millisecond, 2 * time.Millisecond}

		start := make(chan struct{})
		const workers = 6
		var wg sync.WaitGroup
		wg.Add(workers)
		for i := range workers {
			go func(idx int) {
				defer wg.Done()
				<-start
				for j := range 10 {
					id := fmt.Sprintf("imc_%d_%d", idx, j)
					svc.markRevokePending(id)
					svc.retryRevokeBindingAsync(id, "disconnected")
					svc.reconcileBestEffort()
				}
			}(i)
		}

		close(start)
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := svc.CloseContext(closeCtx); err != nil {
			cancel()
			t.Fatalf("iter %d CloseContext: %v", iter, err)
		}
		cancel()
		node.closed.Store(true)
		fs.closed.Store(true)
		wg.Wait()

		// Subsequent spawns after CloseContext must not panic or hit node/store.
		svc.retryRevokeBindingAsync("imc_post", "disconnected")
		svc.reconcileBestEffort()
		time.Sleep(5 * time.Millisecond)

		if node.revokeAfter.Load() != 0 || node.reconcileAfter.Load() != 0 || fs.deleteAfterClose.Load() != 0 {
			t.Fatalf("iter %d post-close activity: revoke=%d reconcile=%d delete=%d",
				iter, node.revokeAfter.Load(), node.reconcileAfter.Load(), fs.deleteAfterClose.Load())
		}
	}
}

func TestServiceZeroValueCloseIsSafe(t *testing.T) {
	t.Parallel()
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

package vaultmirror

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

func TestCoordinator_ShutdownCancelsInFlightFlushWaitsAndIsIdempotent(t *testing.T) {
	t.Parallel()

	flushStarted := make(chan struct{})
	flushCtxCanceled := make(chan struct{})
	releaseFlush := make(chan struct{})
	var flushCalls atomic.Int32
	var activeFlushes atomic.Int32
	var postCloseFlushes atomic.Int32
	var closedFlag atomic.Bool

	coord := newSyncCoordinator(time.Now, func(ctx context.Context, _, _ string) {
		if closedFlag.Load() {
			postCloseFlushes.Add(1)
		}
		flushCalls.Add(1)
		activeFlushes.Add(1)
		defer activeFlushes.Add(-1)

		close(flushStarted)
		<-ctx.Done()
		close(flushCtxCanceled)
		<-releaseFlush
	})

	// Schedule a flush that starts quickly and blocks inside flush().
	coord.Schedule("ten_1", "owner_1", 5*time.Millisecond)
	select {
	case <-flushStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for in-flight flush to start")
	}

	// Queue a requeue while syncing AND another owner's pending timer; neither may run after Close.
	coord.Schedule("ten_1", "owner_1", 5*time.Millisecond)
	coord.Schedule("ten_1", "owner_2", 5*time.Millisecond)

	// A short CloseContext deadline MUST cancel the flush context immediately,
	// return DeadlineExceeded while the flush is still blocked, and NOT drop the waiter.
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer shortCancel()
	if err := coord.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
	}
	select {
	case <-flushCtxCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("CloseContext did not cancel in-flight flush context")
	}

	// Concurrent second Close() MUST still wait until the flush actually exits!
	close2Done := make(chan struct{})
	go func() {
		coord.Close()
		close(close2Done)
	}()
	select {
	case <-close2Done:
		t.Fatal("second Close() returned while in-flight flush was still active")
	case <-time.After(25 * time.Millisecond):
	}

	// Release the flush; both Close() and CloseContext() must now finish cleanly.
	close(releaseFlush)
	select {
	case <-close2Done:
	case <-time.After(2 * time.Second):
		t.Fatal("Close() did not return after in-flight flush exited")
	}

	if got := activeFlushes.Load(); got != 0 {
		t.Fatalf("activeFlushes after Close = %d, want 0", got)
	}
	closedFlag.Store(true)

	// Repeated Close / CloseContext calls must be idempotent and non-blocking.
	for range 5 {
		coord.Close()
		if err := coord.CloseContext(context.Background()); err != nil {
			t.Fatalf("repeated CloseContext error = %v", err)
		}
	}

	// Schedules after shutdown must never start a flush or allocate owner state.
	coord.Schedule("ten_1", "owner_1", time.Millisecond)
	coord.Schedule("ten_1", "owner_3", time.Millisecond)
	time.Sleep(25 * time.Millisecond)

	if got := flushCalls.Load(); got != 1 {
		t.Fatalf("flushCalls = %d, want 1", got)
	}
	if got := postCloseFlushes.Load(); got != 0 {
		t.Fatalf("postCloseFlushes = %d, want 0", got)
	}

	coord.mu.Lock()
	remainingOwners := len(coord.owners)
	remainingInFlight := coord.inFlight
	coord.mu.Unlock()
	if remainingOwners != 0 || remainingInFlight != 0 {
		t.Fatalf("residual coordinator state after Close: owners=%d inFlight=%d", remainingOwners, remainingInFlight)
	}
}

func TestCoordinator_ScheduleConcurrentWithCloseNeverStartsPostCloseFlush(t *testing.T) {
	t.Parallel()

	for iter := range 20 {
		var afterClose atomic.Bool
		var postCloseCalls atomic.Int32
		coord := newSyncCoordinator(time.Now, func(ctx context.Context, _, _ string) {
			if afterClose.Load() {
				postCloseCalls.Add(1)
			}
			select {
			case <-ctx.Done():
			case <-time.After(2 * time.Millisecond):
			}
		})

		start := make(chan struct{})
		var wg sync.WaitGroup
		for g := range 8 {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				<-start
				for j := range 25 {
					coord.Schedule("ten_race", fmt.Sprintf("owner_%d_%d", id, j%4), time.Millisecond)
				}
			}(g)
		}

		close(start)
		time.Sleep(time.Millisecond)
		coord.Close()
		afterClose.Store(true)
		wg.Wait()

		// Any schedule after Close must be ignored.
		coord.Schedule("ten_race", "owner_after", time.Millisecond)
		time.Sleep(5 * time.Millisecond)
		if got := postCloseCalls.Load(); got != 0 {
			t.Fatalf("iter %d: %d flushes ran after Close returned", iter, got)
		}
	}
}

func TestCoordinator_RefCountedOwnerLocksMutualExclusionAndShrinkToZero(t *testing.T) {
	t.Parallel()

	coord := newSyncCoordinator(time.Now, nil)
	defer coord.Close()

	// 1. Heavy contention on shared keys: verify mutual exclusion is never broken
	// (an in-use or awaited lock entry is NEVER evicted early).
	const sharedKeys = 3
	inCritical := make([]atomic.Int32, sharedKeys)
	var overlap atomic.Int32

	var wg sync.WaitGroup
	for g := range 24 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			keyIdx := id % sharedKeys
			ownerID := fmt.Sprintf("shared_owner_%d", keyIdx)
			for range 50 {
				unlock := coord.lockOwner("ten_lock", ownerID)
				if cur := inCritical[keyIdx].Add(1); cur != 1 {
					overlap.Add(1)
				}
				time.Sleep(20 * time.Microsecond)
				inCritical[keyIdx].Add(-1)
				// Double-calling unlock must be idempotent and never underflow refs.
				unlock()
				unlock()
			}
		}(g)
	}

	// 2. High-cardinality distinct keys concurrently: verify zero leaks once idle.
	for g := range 16 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := range 50 {
				unlock := coord.lockOwner("ten_many", fmt.Sprintf("owner_%d_%d", id, j))
				unlock()
			}
		}(g)
	}
	wg.Wait()

	if got := overlap.Load(); got != 0 {
		t.Fatalf("detected %d overlapping critical sections on ref-counted owner lock", got)
	}
	coord.mu.Lock()
	remaining := len(coord.ownerLocks)
	coord.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("ownerLocks map leaked %d idle entries, want 0", remaining)
	}
}

func TestCoordinator_RuntimeStampBoundedAndTTLEvictedUnderRace(t *testing.T) {
	t.Parallel()

	coord := newSyncCoordinator(time.Now, nil)
	coord.maxRuntimeStamp = 32
	defer coord.Close()

	base := time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC)

	// Insert 100 distinct agents within RuntimeCommitMinGap -> map must stay <= 32.
	for i := range 100 {
		agentID := fmt.Sprintf("agent_%03d", i)
		if !coord.ShouldCaptureRuntimeCommit(agentID, base.Add(time.Duration(i)*time.Second)) {
			t.Fatalf("expected first capture for %s to succeed", agentID)
		}
		coord.mu.Lock()
		mapLen := len(coord.runtimeStamp)
		listLen := coord.runtimeOrder.Len()
		coord.mu.Unlock()
		if mapLen > 32 || listLen != mapLen {
			t.Fatalf("after %d inserts: mapLen=%d listLen=%d want <= 32 and equal", i+1, mapLen, listLen)
		}
	}

	// Most recent 32 entries (agent_068..agent_099) must still be throttled within the gap.
	if coord.ShouldCaptureRuntimeCommit("agent_099", base.Add(120*time.Second)) {
		t.Fatal("expected recent agent_099 to be throttled within RuntimeCommitMinGap")
	}

	// Advance past RuntimeCommitMinGap: expired entries must be pruned deterministically.
	afterTTL := base.Add(RuntimeCommitMinGap + 200*time.Second)
	if !coord.ShouldCaptureRuntimeCommit("agent_fresh", afterTTL) {
		t.Fatal("expected capture for agent_fresh after TTL")
	}
	coord.mu.Lock()
	afterPruneLen := len(coord.runtimeStamp)
	coord.mu.Unlock()
	if afterPruneLen != 1 {
		t.Fatalf("runtimeStamp after TTL prune = %d, want 1", afterPruneLen)
	}

	// Concurrent stress test under -race.
	var wg sync.WaitGroup
	for g := range 12 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := range 100 {
				ts := afterTTL.Add(time.Duration(j) * time.Second)
				_ = coord.ShouldCaptureRuntimeCommit(fmt.Sprintf("race_%d_%d", id, j%40), ts)
			}
		}(g)
	}
	wg.Wait()

	coord.mu.Lock()
	finalLen := len(coord.runtimeStamp)
	finalListLen := coord.runtimeOrder.Len()
	coord.mu.Unlock()
	if finalLen > 32 || finalListLen != finalLen {
		t.Fatalf("after concurrent stress: mapLen=%d listLen=%d want <= 32 and equal", finalLen, finalListLen)
	}
}

func TestService_CloseContextCancelsSlowBackendFlush(t *testing.T) {
	t.Parallel()

	started := make(chan struct{})
	canceled := make(chan struct{})
	baseBackend := newFakeWorkspace()
	slowBackend := &blockingResolveBackend{
		fakeAuthorityBackend: baseBackend,
		onResolveByActor: func(ctx context.Context) {
			close(started)
			<-ctx.Done()
			close(canceled)
		},
	}
	svc := newWithBackend(slowBackend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), time.Now)
	svc.coordinator.Schedule("ten_demo", "act_owner", 5*time.Millisecond)

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for scheduled service flush to start")
	}

	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := svc.CloseContext(closeCtx); err != nil {
		t.Fatalf("Service.CloseContext: %v", err)
	}
	select {
	case <-canceled:
	default:
		t.Fatal("expected flush context to be canceled before Service.CloseContext returned")
	}
}

type blockingResolveBackend struct {
	*fakeAuthorityBackend
	onResolveByActor func(ctx context.Context)
}

func (b *blockingResolveBackend) ResolveOwnerByActorID(ctx context.Context, tenantID, ownerActorID string) (OwnerIdentity, error) {
	if b.onResolveByActor != nil {
		b.onResolveByActor(ctx)
	}
	if err := ctx.Err(); err != nil {
		return OwnerIdentity{}, err
	}
	return b.fakeAuthorityBackend.ResolveOwnerByActorID(ctx, tenantID, ownerActorID)
}

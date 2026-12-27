package vaultmirror

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestCoordinator_ShutdownCancelsInFlightFlushWaitsAndIsIdempotent(t *testing.T) {
	t.Parallel()

	synctest.Test(t, func(t *testing.T) {
		flushStarted := make(chan struct{})
		flushCtxCanceled := make(chan struct{})
		releaseFlush := make(chan struct{})
		var startOnce sync.Once
		var cancelOnce sync.Once
		var flushCalls atomic.Int32
		var owner1Calls atomic.Int32
		var owner2Calls atomic.Int32
		var activeFlushes atomic.Int32
		var postCloseFlushes atomic.Int32
		var closedFlag atomic.Bool

		coord := newSyncCoordinator(time.Now, func(ctx context.Context, _, ownerActorID string) {
			if closedFlag.Load() {
				postCloseFlushes.Add(1)
			}
			flushCalls.Add(1)
			switch ownerActorID {
			case "owner_1":
				owner1Calls.Add(1)
			case "owner_2":
				owner2Calls.Add(1)
			}
			activeFlushes.Add(1)
			defer activeFlushes.Add(-1)

			startOnce.Do(func() { close(flushStarted) })
			<-ctx.Done()
			cancelOnce.Do(func() { close(flushCtxCanceled) })
			<-releaseFlush
		})

		// Schedule a flush that starts quickly and blocks inside flush().
		coord.Schedule("ten_1", "owner_1", 5*time.Millisecond)
		<-flushStarted
		synctest.Wait()

		// Queue a requeue while syncing AND another owner's pending timer;
		// under synctest virtual time neither can fire before CloseContext starts.
		coord.Schedule("ten_1", "owner_1", 5*time.Millisecond)
		coord.Schedule("ten_1", "owner_2", 5*time.Millisecond)

		// A short CloseContext deadline MUST cancel the flush context immediately,
		// cancel owner_2's pending timer, return DeadlineExceeded while blocked, and NOT drop the waiter.
		shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer shortCancel()
		if err := coord.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
		}
		<-flushCtxCanceled

		// Concurrent second Close() MUST still wait until the flush actually exits!
		close2Done := make(chan struct{})
		go func() {
			coord.Close()
			close(close2Done)
		}()
		synctest.Wait()
		select {
		case <-close2Done:
			t.Fatal("second Close() returned while in-flight flush was still active")
		default:
		}

		// Release the flush; both Close() and CloseContext() must now finish cleanly.
		close(releaseFlush)
		<-close2Done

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
		synctest.Wait()

		if got := owner1Calls.Load(); got != 1 {
			t.Fatalf("owner1Calls = %d, want 1", got)
		}
		if got := owner2Calls.Load(); got != 0 {
			t.Fatalf("owner2Calls = %d, want 0 (pending timer must be canceled by CloseContext)", got)
		}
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
	})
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
	var startOnce sync.Once
	var cancelOnce sync.Once
	baseBackend := newFakeWorkspace()
	slowBackend := &blockingResolveBackend{
		fakeAuthorityBackend: baseBackend,
		onResolveByActor: func(ctx context.Context) {
			startOnce.Do(func() { close(started) })
			<-ctx.Done()
			cancelOnce.Do(func() { close(canceled) })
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

type blockingDirectBackend struct {
	*fakeAuthorityBackend
	block          atomic.Bool
	closed         atomic.Bool
	entered        chan struct{}
	release        chan struct{}
	activeCalls    atomic.Int32
	canceledCalls  atomic.Int32
	postCloseCalls atomic.Int32
}

func (b *blockingDirectBackend) intercept(ctx context.Context) error {
	if b.closed.Load() {
		b.postCloseCalls.Add(1)
	}
	b.activeCalls.Add(1)
	defer b.activeCalls.Add(-1)
	if b.block.Load() {
		if b.entered != nil {
			select {
			case b.entered <- struct{}{}:
			default:
			}
		}
		<-ctx.Done()
		b.canceledCalls.Add(1)
		<-b.release
	}
	return ctx.Err()
}

func (b *blockingDirectBackend) ResolveOwner(ctx context.Context, accountID, tenantID string) (OwnerIdentity, error) {
	if err := b.intercept(ctx); err != nil {
		return OwnerIdentity{}, err
	}
	return b.fakeAuthorityBackend.ResolveOwner(ctx, accountID, tenantID)
}

func (b *blockingDirectBackend) ResolveOwnerByAgentManagementID(ctx context.Context, agentManagementID string) (OwnerIdentity, string, error) {
	if err := b.intercept(ctx); err != nil {
		return OwnerIdentity{}, "", err
	}
	return b.fakeAuthorityBackend.ResolveOwnerByAgentManagementID(ctx, agentManagementID)
}

func (b *blockingDirectBackend) ResolveRoutineTarget(ctx context.Context, accountID, routineID string) (OwnerIdentity, string, error) {
	if err := b.intercept(ctx); err != nil {
		return OwnerIdentity{}, "", err
	}
	return b.fakeAuthorityBackend.ResolveRoutineTarget(ctx, accountID, routineID)
}

func (b *blockingDirectBackend) CollectWorkspace(ctx context.Context, owner OwnerIdentity) (WorkspaceSnapshotData, error) {
	if err := b.intercept(ctx); err != nil {
		return WorkspaceSnapshotData{}, err
	}
	return b.fakeAuthorityBackend.CollectWorkspace(ctx, owner)
}

func TestService_CloseContextCancelsAndDrainsDirectOperationsUnderRace(t *testing.T) {
	t.Parallel()

	t.Run("drains in-flight direct calls and rejects post-close calls", func(t *testing.T) {
		t.Parallel()
		const directCalls = 6
		backend := &blockingDirectBackend{
			fakeAuthorityBackend: newFakeWorkspace(),
			entered:              make(chan struct{}, directCalls),
			release:              make(chan struct{}),
		}
		backend.block.Store(true)
		svc := newWithBackend(backend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), time.Now)

		var wg sync.WaitGroup
		launch := func(fn func()) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				fn()
			}()
		}
		launch(func() {
			svc.CapturePreMutationSnapshot(context.Background(), "acc_demo", "ten_demo", TriggerPreSoulEdit, "act_helper", "note")
		})
		launch(func() {
			svc.CapturePreMutationForAgentManagementID(context.Background(), "am_helper", TriggerPreMemoryEdit, "note")
		})
		launch(func() {
			svc.CapturePreMutationSnapshotByRoutineID(context.Background(), "acc_demo", "rem_1", TriggerPreRoutinesEdit, "note")
		})
		launch(func() {
			svc.ScheduleSync(context.Background(), "acc_demo", "ten_demo")
		})
		launch(func() {
			svc.ScheduleSyncForAgentManagementID(context.Background(), "am_helper")
		})
		var syncErr atomic.Value
		launch(func() {
			if _, err := svc.SyncNow(context.Background(), "acc_demo", "ten_demo"); err != nil {
				syncErr.Store(err)
			}
		})

		for range directCalls {
			select {
			case <-backend.entered:
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for direct operations to enter backend")
			}
		}

		// Short CloseContext must cancel all 6 direct op contexts and wait until release.
		shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer shortCancel()
		if err := svc.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
		}

		deadline := time.Now().Add(2 * time.Second)
		for backend.canceledCalls.Load() < directCalls && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if got := backend.canceledCalls.Load(); got != directCalls {
			t.Fatalf("canceled direct ops = %d, want %d", got, directCalls)
		}

		// Releasing blocked calls lets CloseContext complete cleanly with zero active ops.
		close(backend.release)
		drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer drainCancel()
		if err := svc.CloseContext(drainCtx); err != nil {
			t.Fatalf("CloseContext(drainCtx) = %v, want nil", err)
		}
		if got := backend.activeCalls.Load(); got != 0 {
			t.Fatalf("activeCalls after CloseContext = %d, want 0", got)
		}
		wg.Wait()
		if gotErr, _ := syncErr.Load().(error); !errors.Is(gotErr, context.Canceled) {
			t.Fatalf("in-flight SyncNow err = %v, want context.Canceled", gotErr)
		}

		// Mark backend closed and prove ZERO post-close direct or request calls touch the DB.
		backend.block.Store(false)
		backend.closed.Store(true)
		svc.CapturePreMutationSnapshot(context.Background(), "acc_demo", "ten_demo", TriggerPreSoulEdit, "act_helper", "after")
		svc.CapturePreMutationForAgentManagementID(context.Background(), "am_helper", TriggerPreMemoryEdit, "after")
		svc.CapturePreMutationSnapshotByRoutineID(context.Background(), "acc_demo", "rem_1", TriggerPreRoutinesEdit, "after")
		svc.ScheduleSync(context.Background(), "acc_demo", "ten_demo")
		svc.ScheduleSyncForAgentManagementID(context.Background(), "am_helper")
		if _, err := svc.SyncNow(context.Background(), "acc_demo", "ten_demo"); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("post-close SyncNow err = %v, want ErrUnavailable", err)
		}
		if _, err := svc.GetStatus(context.Background(), "acc_demo", "ten_demo"); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("post-close GetStatus err = %v, want ErrUnavailable", err)
		}
		if _, err := svc.RestoreSnapshot(context.Background(), "acc_demo", "ten_demo", "snap_1", nil, ""); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("post-close RestoreSnapshot err = %v, want ErrUnavailable", err)
		}
		if _, err := svc.GetStyleProfile(context.Background(), "acc_demo", "ten_demo"); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("post-close GetStyleProfile err = %v, want ErrUnavailable", err)
		}
		if _, err := svc.PutStyleProfile(context.Background(), "acc_demo", "ten_demo", "concise"); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("post-close PutStyleProfile err = %v, want ErrUnavailable", err)
		}
		if got := backend.postCloseCalls.Load(); got != 0 {
			t.Fatalf("postCloseCalls = %d, want 0", got)
		}
	})

	t.Run("concurrent direct calls racing CloseContext never hit backend after CloseContext returns", func(t *testing.T) {
		t.Parallel()
		for iter := range 15 {
			backend := &blockingDirectBackend{
				fakeAuthorityBackend: newFakeWorkspace(),
			}
			svc := newWithBackend(backend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), time.Now)

			start := make(chan struct{})
			var wg sync.WaitGroup
			for g := range 8 {
				wg.Add(1)
				go func(id int) {
					defer wg.Done()
					<-start
					for j := range 20 {
						switch (id + j) % 4 {
						case 0:
							svc.CapturePreMutationSnapshot(context.Background(), "acc_demo", "ten_demo", TriggerPreSoulEdit, "act_helper", "race")
						case 1:
							svc.ScheduleSync(context.Background(), "acc_demo", "ten_demo")
						case 2:
							svc.ScheduleSyncForAgentManagementID(context.Background(), "am_helper")
						case 3:
							_, _ = svc.GetStatus(context.Background(), "acc_demo", "ten_demo")
						}
					}
				}(g)
			}

			close(start)
			time.Sleep(time.Millisecond)
			if err := svc.CloseContext(context.Background()); err != nil {
				t.Fatalf("iter %d CloseContext: %v", iter, err)
			}
			backend.closed.Store(true)
			wg.Wait()

			if got := backend.postCloseCalls.Load(); got != 0 {
				t.Fatalf("iter %d: %d backend calls occurred after CloseContext returned", iter, got)
			}
		}
	})
}

func TestService_PreWriteCancellationFencesSyncDiscardAndSnapshots(t *testing.T) {
	t.Parallel()

	newHookedService := func(t *testing.T) (*Service, *fakeAuthorityBackend, *atomic.Int32, func(func(int))) {
		t.Helper()
		backend := newFakeWorkspace()
		baseTime := time.Date(2026, 12, 28, 3, 30, 0, 0, time.UTC)
		var nowCalls atomic.Int32
		var hookMu sync.Mutex
		var onNow func(int)
		setOnNow := func(fn func(int)) {
			hookMu.Lock()
			onNow = fn
			hookMu.Unlock()
		}
		nowFn := func() time.Time {
			call := int(nowCalls.Add(1))
			hookMu.Lock()
			fn := onNow
			hookMu.Unlock()
			if fn != nil {
				fn(call)
			}
			return baseTime.Add(time.Duration(call) * time.Second)
		}
		svc := newWithBackend(backend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), nowFn)
		t.Cleanup(svc.Close)
		return svc, backend, &nowCalls, setOnNow
	}

	t.Run("cancel during out-of-band rule detection blocks nightly_dreaming snapshot and SyncToDisk", func(t *testing.T) {
		t.Parallel()
		svc, backend, nowCalls, setOnNow := newHookedService(t)
		owner := backend.owner

		if _, err := svc.SyncNow(context.Background(), owner.AccountID, owner.TenantID); err != nil {
			t.Fatalf("baseline SyncNow: %v", err)
		}
		mirrorDir := svc.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
		rulesPath := filepath.Join(mirrorDir, "profile", "RULES.md")
		rulesBefore, err := os.ReadFile(rulesPath)
		if err != nil {
			t.Fatalf("read baseline RULES.md: %v", err)
		}

		// Simulate out-of-band Nightly Dreaming rules version bump.
		backend.workspace.RulesVersion++
		backend.workspace.Rules[0].Text = "Nightly updated rule that must not be synced after cancel"

		// Cancel on call #2 of s.now(): call #1 is inside renderWorkspace, call #2 is
		// inside detectOutOfBandDreamingLocked right after hasTrackedRulesTransition & LoadPolicy,
		// immediately before WriteSnapshot.
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 2 {
				cancel()
			}
		})
		if _, err := svc.SyncNow(ctx, owner.AccountID, owner.TenantID); !errors.Is(err, context.Canceled) {
			t.Fatalf("SyncNow canceled in detectOutOfBandDreamingLocked: err = %v, want context.Canceled", err)
		}
		setOnNow(nil)

		page, err := svc.ListSnapshots(context.Background(), owner.AccountID, owner.TenantID, SnapshotListFilter{Limit: 10})
		if err != nil {
			t.Fatalf("ListSnapshots: %v", err)
		}
		if len(page.Items) != 0 {
			t.Fatalf("expected 0 snapshots when canceled before nightly_dreaming WriteSnapshot, got %+v", page.Items)
		}
		rulesAfter, err := os.ReadFile(rulesPath)
		if err != nil {
			t.Fatalf("read RULES.md after cancel: %v", err)
		}
		if !bytes.Equal(rulesBefore, rulesAfter) {
			t.Fatal("SyncToDisk ran despite cancellation inside detectOutOfBandDreamingLocked")
		}
	})

	t.Run("cancel immediately before SyncToDisk blocks SyncNow and forced DiscardLocalEdits", func(t *testing.T) {
		t.Parallel()
		svc, backend, nowCalls, setOnNow := newHookedService(t)
		owner := backend.owner

		if _, err := svc.SyncNow(context.Background(), owner.AccountID, owner.TenantID); err != nil {
			t.Fatalf("baseline SyncNow: %v", err)
		}
		mirrorDir := svc.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
		manifest, ok, err := ReadManifest(mirrorDir)
		if err != nil || !ok {
			t.Fatalf("ReadManifest: ok=%v err=%v", ok, err)
		}
		writerDir := manifest.AgentDirs["act_writer"]
		soulRel := "agents/" + writerDir + "/SOUL.md"
		soulDisk := filepath.Join(mirrorDir, filepath.FromSlash(soulRel))
		origSoul, err := os.ReadFile(soulDisk)
		if err != nil {
			t.Fatalf("read baseline SOUL.md: %v", err)
		}
		localEdit := append(bytes.Clone(origSoul), []byte("\nLOCAL UNSAVED EDIT\n")...)
		if err := os.WriteFile(soulDisk, localEdit, 0o600); err != nil {
			t.Fatalf("write local edit: %v", err)
		}

		// SyncNow: cancel on call #2 of s.now() (right after renderWorkspace + detectOutOfBandDreamingLocked,
		// immediately before SyncToDisk).
		backend.workspace.ProfileMarkdown = "# Updated Profile"
		ctxSync, cancelSync := context.WithCancel(context.Background())
		defer cancelSync()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 2 {
				cancelSync()
			}
		})
		if _, err := svc.SyncNow(ctxSync, owner.AccountID, owner.TenantID); !errors.Is(err, context.Canceled) {
			t.Fatalf("SyncNow canceled before SyncToDisk: err = %v, want context.Canceled", err)
		}
		setOnNow(nil)
		profileBytes, err := os.ReadFile(filepath.Join(mirrorDir, "profile", "USER_PROFILE.md"))
		if err != nil {
			t.Fatalf("read USER_PROFILE.md: %v", err)
		}
		if strings.Contains(string(profileBytes), "# Updated Profile") {
			t.Fatal("SyncNow wrote USER_PROFILE.md despite cancellation immediately before SyncToDisk")
		}

		// DiscardLocalEdits: call #1 is DiscardLocalEdits renderWorkspace, call #2 is
		// syncLocked renderWorkspace, call #3 is immediately before forced SyncToDisk.
		ctxDiscard, cancelDiscard := context.WithCancel(context.Background())
		defer cancelDiscard()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 3 {
				cancelDiscard()
			}
		})
		if _, err := svc.DiscardLocalEdits(ctxDiscard, owner.AccountID, owner.TenantID, []string{soulRel}); !errors.Is(err, context.Canceled) {
			t.Fatalf("DiscardLocalEdits canceled before SyncToDisk: err = %v, want context.Canceled", err)
		}
		setOnNow(nil)
		gotDisk, err := os.ReadFile(soulDisk)
		if err != nil {
			t.Fatalf("read SOUL.md after canceled DiscardLocalEdits: %v", err)
		}
		if !bytes.Equal(gotDisk, localEdit) {
			t.Fatalf("canceled DiscardLocalEdits overwrote local edit on disk")
		}
	})

	t.Run("cancel after policy read and sorting blocks WriteSnapshot across all entrypoints", func(t *testing.T) {
		t.Parallel()
		svc, backend, nowCalls, setOnNow := newHookedService(t)
		owner := backend.owner

		if _, err := svc.SyncNow(context.Background(), owner.AccountID, owner.TenantID); err != nil {
			t.Fatalf("baseline SyncNow: %v", err)
		}
		baselineSnap, err := svc.CreateManualSnapshot(context.Background(), owner.AccountID, owner.TenantID, "baseline", "")
		if err != nil {
			t.Fatalf("baseline CreateManualSnapshot: %v", err)
		}
		if _, err := svc.PutStyleProfile(context.Background(), owner.AccountID, owner.TenantID, "initial style"); err != nil {
			t.Fatalf("baseline PutStyleProfile: %v", err)
		}
		basePage, err := svc.ListSnapshots(context.Background(), owner.AccountID, owner.TenantID, SnapshotListFilter{Limit: 20})
		if err != nil {
			t.Fatalf("ListSnapshots baseline: %v", err)
		}
		wantSnapCount := len(basePage.Items)

		assertSnapCountUnchanged := func(label string) {
			t.Helper()
			page, listErr := svc.ListSnapshots(context.Background(), owner.AccountID, owner.TenantID, SnapshotListFilter{Limit: 20})
			if listErr != nil {
				t.Fatalf("%s ListSnapshots: %v", label, listErr)
			}
			if len(page.Items) != wantSnapCount {
				t.Fatalf("%s wrote unexpected snapshot: got %d want %d", label, len(page.Items), wantSnapCount)
			}
		}

		// 1. CreateManualSnapshot: s.now() call #1 = renderWorkspace, call #2 = right before WriteSnapshot.
		ctxManual, cancelManual := context.WithCancel(context.Background())
		defer cancelManual()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 2 {
				cancelManual()
			}
		})
		if _, err := svc.CreateManualSnapshot(ctxManual, owner.AccountID, owner.TenantID, "should not persist", ""); !errors.Is(err, context.Canceled) {
			t.Fatalf("CreateManualSnapshot err = %v, want context.Canceled", err)
		}
		setOnNow(nil)
		assertSnapCountUnchanged("CreateManualSnapshot")

		// 2. RestoreSnapshot: s.now() call #1 = renderWorkspace, call #2 = right before pre_rollback WriteSnapshot.
		origInstructions := backend.workspace.Agents[1].Agent.Instructions
		backend.workspace.Agents[1].Agent.Instructions = "Mutated instructions before canceled restore"
		ctxRestore, cancelRestore := context.WithCancel(context.Background())
		defer cancelRestore()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 2 {
				cancelRestore()
			}
		})
		if _, err := svc.RestoreSnapshot(ctxRestore, owner.AccountID, owner.TenantID, baselineSnap.Summary.ID, nil, ""); !errors.Is(err, context.Canceled) {
			t.Fatalf("RestoreSnapshot err = %v, want context.Canceled", err)
		}
		setOnNow(nil)
		assertSnapCountUnchanged("RestoreSnapshot")
		if backend.workspace.Agents[1].Agent.Instructions != "Mutated instructions before canceled restore" {
			t.Fatal("canceled RestoreSnapshot mutated agent authority")
		}
		backend.workspace.Agents[1].Agent.Instructions = origInstructions

		// 3. ApplyExternalEdits: edit SOUL.md on disk, cancel on s.now() call #2 right before pre_mirror_apply WriteSnapshot.
		mirrorDir := svc.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
		manifest, ok, err := ReadManifest(mirrorDir)
		if err != nil || !ok {
			t.Fatalf("ReadManifest: ok=%v err=%v", ok, err)
		}
		soulRel := "agents/" + manifest.AgentDirs["act_writer"] + "/SOUL.md"
		soulDisk := filepath.Join(mirrorDir, filepath.FromSlash(soulRel))
		origDisk, err := os.ReadFile(soulDisk)
		if err != nil {
			t.Fatalf("read SOUL.md: %v", err)
		}
		editedDisk := strings.Replace(string(origDisk), origInstructions, "Edited instructions from disk", 1)
		if err := os.WriteFile(soulDisk, []byte(editedDisk), 0o600); err != nil {
			t.Fatalf("write edited SOUL.md: %v", err)
		}
		ctxApply, cancelApply := context.WithCancel(context.Background())
		defer cancelApply()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 2 {
				cancelApply()
			}
		})
		if _, err := svc.ApplyExternalEdits(ctxApply, owner.AccountID, owner.TenantID, []string{soulRel}, false); !errors.Is(err, context.Canceled) {
			t.Fatalf("ApplyExternalEdits err = %v, want context.Canceled", err)
		}
		setOnNow(nil)
		assertSnapCountUnchanged("ApplyExternalEdits")
		if backend.workspace.Agents[1].Agent.Instructions != origInstructions {
			t.Fatal("canceled ApplyExternalEdits mutated agent authority")
		}

		// 4. CapturePreMutationSnapshot: cancel on s.now() call #2 right before WriteSnapshot.
		ctxCap, cancelCap := context.WithCancel(context.Background())
		defer cancelCap()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 2 {
				cancelCap()
			}
		})
		svc.CapturePreMutationSnapshot(ctxCap, owner.AccountID, owner.TenantID, TriggerPreSoulEdit, "act_writer", "canceled capture")
		setOnNow(nil)
		assertSnapCountUnchanged("CapturePreMutationSnapshot")

		// 5. PutStyleProfile: cancel on s.now() call #2 right before pre_style_edit WriteSnapshot.
		ctxStyle, cancelStyle := context.WithCancel(context.Background())
		defer cancelStyle()
		nowCalls.Store(0)
		setOnNow(func(call int) {
			if call == 2 {
				cancelStyle()
			}
		})
		if _, err := svc.PutStyleProfile(ctxStyle, owner.AccountID, owner.TenantID, "should not save"); !errors.Is(err, context.Canceled) {
			t.Fatalf("PutStyleProfile err = %v, want context.Canceled", err)
		}
		setOnNow(nil)
		assertSnapCountUnchanged("PutStyleProfile")
		rec, err := svc.GetStyleProfile(context.Background(), owner.AccountID, owner.TenantID)
		if err != nil {
			t.Fatalf("GetStyleProfile: %v", err)
		}
		if rec.Markdown != "initial style" {
			t.Fatalf("canceled PutStyleProfile overwrote style profile: got %q, want %q", rec.Markdown, "initial style")
		}
	})
}

func waitForOwnerLockRefs(t *testing.T, coord *syncCoordinator, tenantID, ownerActorID string, want int) {
	t.Helper()
	key := ownerKey{tenantID: tenantID, ownerActorID: ownerActorID}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		coord.mu.Lock()
		entry := coord.ownerLocks[key]
		refs := 0
		if entry != nil {
			refs = entry.refs
		}
		coord.mu.Unlock()
		if refs >= want {
			return
		}
		runtime.Gosched()
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for ownerLock refs >= %d on %s", want, key)
}

func TestService_HeldOwnerLockRechecksContextBeforeMutations(t *testing.T) {
	t.Parallel()

	modes := []struct {
		name          string
		cancelByClose bool
	}{
		{name: "caller context canceled while waiting on ownerLock", cancelByClose: false},
		{name: "BeginClose cancels opCtx while waiting on ownerLock", cancelByClose: true},
	}

	for _, mode := range modes {
		t.Run(mode.name, func(t *testing.T) {
			t.Parallel()

			// Run each mutating operation in its own fresh Service so BeginClose tests stay isolated.
			t.Run("DeleteSnapshot", func(t *testing.T) {
				t.Parallel()
				backend := newFakeWorkspace()
				owner := backend.owner
				svc := newWithBackend(backend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), time.Now)
				t.Cleanup(svc.Close)

				snap, err := svc.CreateManualSnapshot(context.Background(), owner.AccountID, owner.TenantID, "keep me", "")
				if err != nil {
					t.Fatalf("CreateManualSnapshot: %v", err)
				}

				unlock := svc.coordinator.lockOwner(owner.TenantID, owner.OwnerActorID)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()

				errCh := make(chan error, 1)
				go func() {
					errCh <- svc.DeleteSnapshot(ctx, owner.AccountID, owner.TenantID, snap.Summary.ID)
				}()
				waitForOwnerLockRefs(t, svc.coordinator, owner.TenantID, owner.OwnerActorID, 2)

				if mode.cancelByClose {
					svc.BeginClose()
				} else {
					cancel()
				}
				unlock()

				if gotErr := <-errCh; !errors.Is(gotErr, context.Canceled) {
					t.Fatalf("DeleteSnapshot err = %v, want context.Canceled", gotErr)
				}
				recoveryDir := svc.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
				if _, err := GetSnapshot(recoveryDir, snap.Summary.ID); err != nil {
					t.Fatalf("canceled DeleteSnapshot deleted snapshot from disk: %v", err)
				}
			})

			t.Run("UpdateSnapshot", func(t *testing.T) {
				t.Parallel()
				backend := newFakeWorkspace()
				owner := backend.owner
				svc := newWithBackend(backend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), time.Now)
				t.Cleanup(svc.Close)

				snap, err := svc.CreateManualSnapshot(context.Background(), owner.AccountID, owner.TenantID, "original note", "")
				if err != nil {
					t.Fatalf("CreateManualSnapshot: %v", err)
				}

				unlock := svc.coordinator.lockOwner(owner.TenantID, owner.OwnerActorID)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()

				newNote := "mutated after cancel"
				pinned := true
				errCh := make(chan error, 1)
				go func() {
					_, updErr := svc.UpdateSnapshot(ctx, owner.AccountID, owner.TenantID, snap.Summary.ID, &newNote, &pinned)
					errCh <- updErr
				}()
				waitForOwnerLockRefs(t, svc.coordinator, owner.TenantID, owner.OwnerActorID, 2)

				if mode.cancelByClose {
					svc.BeginClose()
				} else {
					cancel()
				}
				unlock()

				if gotErr := <-errCh; !errors.Is(gotErr, context.Canceled) {
					t.Fatalf("UpdateSnapshot err = %v, want context.Canceled", gotErr)
				}
				recoveryDir := svc.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
				got, err := GetSnapshot(recoveryDir, snap.Summary.ID)
				if err != nil {
					t.Fatalf("GetSnapshot: %v", err)
				}
				if got.Note != "original note" || got.Pinned {
					t.Fatalf("canceled UpdateSnapshot mutated metadata: note=%q pinned=%v", got.Note, got.Pinned)
				}
			})

			t.Run("UpdateSettings", func(t *testing.T) {
				t.Parallel()
				backend := newFakeWorkspace()
				owner := backend.owner
				baseTime := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
				var tick atomic.Int64
				nowFn := func() time.Time {
					return baseTime.Add(time.Duration(tick.Add(1)) * time.Hour)
				}
				svc := newWithBackend(backend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), nowFn)
				t.Cleanup(svc.Close)

				// Seed 22 snapshots so lowering MaxSnapshots to MinMaxSnapshots (20) would prune 2 if UpdateSettings ran!
				for i := range 22 {
					if _, err := svc.CreateManualSnapshot(context.Background(), owner.AccountID, owner.TenantID, fmt.Sprintf("snap-%02d", i), ""); err != nil {
						t.Fatalf("seed snapshot %d: %v", i, err)
					}
				}
				recoveryDir := svc.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
				policyBefore, err := LoadPolicy(recoveryDir)
				if err != nil {
					t.Fatalf("LoadPolicy before: %v", err)
				}

				unlock := svc.coordinator.lockOwner(owner.TenantID, owner.OwnerActorID)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()

				autoSyncFalse := false
				maxSnaps := MinMaxSnapshots
				retentionDays := MinRetentionDays
				errCh := make(chan error, 1)
				go func() {
					_, updErr := svc.UpdateSettings(ctx, owner.AccountID, owner.TenantID, PolicyPatch{
						AutoSync:      &autoSyncFalse,
						MaxSnapshots:  &maxSnaps,
						RetentionDays: &retentionDays,
					})
					errCh <- updErr
				}()
				waitForOwnerLockRefs(t, svc.coordinator, owner.TenantID, owner.OwnerActorID, 2)

				if mode.cancelByClose {
					svc.BeginClose()
				} else {
					cancel()
				}
				unlock()

				if gotErr := <-errCh; !errors.Is(gotErr, context.Canceled) {
					t.Fatalf("UpdateSettings err = %v, want context.Canceled", gotErr)
				}
				policyAfter, err := LoadPolicy(recoveryDir)
				if err != nil {
					t.Fatalf("LoadPolicy after: %v", err)
				}
				if policyAfter != policyBefore {
					t.Fatalf("canceled UpdateSettings mutated policy: got %+v, want %+v", policyAfter, policyBefore)
				}
				page, err := ListSnapshots(recoveryDir, SnapshotListFilter{Limit: 100})
				if err != nil {
					t.Fatalf("ListSnapshots after canceled UpdateSettings: %v", err)
				}
				if len(page.Items) != 22 {
					t.Fatalf("canceled UpdateSettings pruned snapshots: got %d, want 22", len(page.Items))
				}
			})
		})
	}
}

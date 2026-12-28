package vaultmirror

import (
	"container/list"
	"context"
	"sync"
	"time"
)

const (
	defaultFlushTimeout           = 30 * time.Second
	defaultMaxRuntimeStampEntries = 4096
)

type ownerKey struct {
	tenantID     string
	ownerActorID string
}

type ownerLockEntry struct {
	mu   sync.Mutex
	refs int
}

type runtimeStampEntry struct {
	agentActorID string
	lastCapture  time.Time
}

type ownerSyncState struct {
	pending          bool
	syncing          bool
	requeueAfterSync bool
	firstQueuedAt    time.Time
	debounce         time.Duration
	timer            *time.Timer
}

// syncCoordinator coalesces bursts of mutation events per (tenant, owner) into
// single debounced mirror syncs with zero idle goroutines and zero polling loops.
type syncCoordinator struct {
	mu         sync.Mutex
	closed     bool
	baseCtx    context.Context
	cancel     context.CancelFunc
	closeOnce  sync.Once
	closeDone  chan struct{}
	inFlight   int
	owners     map[ownerKey]*ownerSyncState
	ownerLocks map[ownerKey]*ownerLockEntry
	// runtimeStamp and runtimeOrder implement bounded best-effort write-throttling
	// (TTL + oldest-first eviction capped at maxRuntimeStamp) to cap memory under
	// high agent cardinality. Eviction is never a correctness dependency: if an
	// entry is evicted early, the next runtime memory commit simply captures one
	// extra idempotent workspace snapshot.
	runtimeStamp    map[string]*list.Element
	runtimeOrder    *list.List
	maxRuntimeStamp int
	maxWait         time.Duration
	flushTimeout    time.Duration
	now             func() time.Time
	flush           func(ctx context.Context, tenantID, ownerActorID string)
	wg              sync.WaitGroup
}

func newSyncCoordinator(now func() time.Time, flush func(ctx context.Context, tenantID, ownerActorID string)) *syncCoordinator {
	if now == nil {
		now = time.Now
	}
	baseCtx, cancel := context.WithCancel(context.Background())
	return &syncCoordinator{
		baseCtx:         baseCtx,
		cancel:          cancel,
		closeDone:       make(chan struct{}),
		owners:          make(map[ownerKey]*ownerSyncState),
		ownerLocks:      make(map[ownerKey]*ownerLockEntry),
		runtimeStamp:    make(map[string]*list.Element),
		runtimeOrder:    list.New(),
		maxRuntimeStamp: defaultMaxRuntimeStampEntries,
		maxWait:         DefaultMaxWait,
		flushTimeout:    defaultFlushTimeout,
		now:             now,
		flush:           flush,
	}
}

// beginOp atomically checks c.closed and registers an in-flight operation on
// c.wg under c.mu. The returned opCtx inherits parent and is also canceled as
// soon as BeginClose/Close/CloseContext cancels the coordinator lifecycle
// context. Callers must invoke done() when the operation finishes.
func (c *syncCoordinator) beginOp(parent context.Context) (context.Context, func(), bool) {
	if parent == nil {
		parent = context.Background()
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, nil, false
	}
	c.inFlight++
	c.wg.Add(1)
	baseCtx := c.baseCtx
	c.mu.Unlock()

	opCtx, cancel := context.WithCancel(parent)
	stopCancel := context.AfterFunc(baseCtx, cancel)

	var once sync.Once
	done := func() {
		once.Do(func() {
			stopCancel()
			cancel()
			c.mu.Lock()
			c.inFlight--
			c.mu.Unlock()
			c.wg.Done()
		})
	}
	return opCtx, done, true
}

// lockOwner acquires the ref-counted per-owner mutex and returns an idempotent
// unlock function that evicts the entry once no goroutine holds or awaits it.
func (c *syncCoordinator) lockOwner(tenantID, ownerActorID string) func() {
	key := ownerKey{tenantID: tenantID, ownerActorID: ownerActorID}
	c.mu.Lock()
	entry, ok := c.ownerLocks[key]
	if !ok {
		entry = &ownerLockEntry{}
		c.ownerLocks[key] = entry
	}
	entry.refs++
	c.mu.Unlock()

	entry.mu.Lock()

	var once sync.Once
	return func() {
		once.Do(func() {
			entry.mu.Unlock()
			c.mu.Lock()
			entry.refs--
			if entry.refs == 0 && c.ownerLocks[key] == entry {
				delete(c.ownerLocks, key)
			}
			c.mu.Unlock()
		})
	}
}

// ShouldCaptureRuntimeCommit applies best-effort write-throttling for autonomous
// runtime memory snapshots to at most one per RuntimeCommitMinGap per agent so
// rapid agent turns do not spam history. Bounded TTL and oldest-first eviction
// cap memory; an evicted key simply performs one idempotent snapshot on its
// next capture without affecting correctness.
func (c *syncCoordinator) ShouldCaptureRuntimeCommit(agentActorID string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()

	if elem, ok := c.runtimeStamp[agentActorID]; ok {
		entry := elem.Value.(*runtimeStampEntry)
		if now.Sub(entry.lastCapture) < RuntimeCommitMinGap {
			return false
		}
		entry.lastCapture = now
		c.runtimeOrder.MoveToBack(elem)
		c.pruneExpiredRuntimeStampsLocked(now)
		return true
	}

	c.pruneExpiredRuntimeStampsLocked(now)
	maxEntries := c.maxRuntimeStamp
	if maxEntries <= 0 {
		maxEntries = defaultMaxRuntimeStampEntries
	}
	for c.runtimeOrder.Len() >= maxEntries {
		oldest := c.runtimeOrder.Front()
		if oldest == nil {
			break
		}
		ent := oldest.Value.(*runtimeStampEntry)
		c.runtimeOrder.Remove(oldest)
		delete(c.runtimeStamp, ent.agentActorID)
	}
	elem := c.runtimeOrder.PushBack(&runtimeStampEntry{
		agentActorID: agentActorID,
		lastCapture:  now,
	})
	c.runtimeStamp[agentActorID] = elem
	return true
}

func (c *syncCoordinator) pruneExpiredRuntimeStampsLocked(now time.Time) {
	for front := c.runtimeOrder.Front(); front != nil; {
		next := front.Next()
		ent := front.Value.(*runtimeStampEntry)
		if now.Sub(ent.lastCapture) < RuntimeCommitMinGap {
			break
		}
		c.runtimeOrder.Remove(front)
		delete(c.runtimeStamp, ent.agentActorID)
		front = next
	}
}

// Schedule queues a debounced sync for (tenantID, ownerActorID). Repeated calls
// within debounce coalesce into a single flush bounded by maxWait.
func (c *syncCoordinator) Schedule(tenantID, ownerActorID string, debounce time.Duration) {
	if tenantID == "" || ownerActorID == "" || c.flush == nil {
		return
	}
	if debounce <= 0 {
		debounce = DefaultDebounce
	}
	key := ownerKey{tenantID: tenantID, ownerActorID: ownerActorID}

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	st, ok := c.owners[key]
	if !ok {
		st = &ownerSyncState{}
		c.owners[key] = st
	}
	st.debounce = debounce
	if st.syncing {
		st.requeueAfterSync = true
		return
	}

	now := c.now()
	if !st.pending {
		st.pending = true
		st.firstQueuedAt = now
		delay := debounce
		if delay > c.maxWait {
			delay = c.maxWait
		}
		st.timer = time.AfterFunc(delay, func() {
			c.runFlush(key)
		})
		return
	}

	// Already pending: extend up to firstQueuedAt + maxWait so bursts coalesce
	// without starving indefinite flushes.
	remainingMax := st.firstQueuedAt.Add(c.maxWait).Sub(now)
	if remainingMax <= 0 {
		return
	}
	nextDelay := debounce
	if nextDelay > remainingMax {
		nextDelay = remainingMax
	}
	if st.timer != nil {
		st.timer.Reset(nextDelay)
	}
}

func (c *syncCoordinator) runFlush(key ownerKey) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	st, ok := c.owners[key]
	if !ok || !st.pending || st.syncing {
		c.mu.Unlock()
		return
	}
	st.pending = false
	st.syncing = true
	st.timer = nil
	c.inFlight++
	c.wg.Add(1)
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		c.inFlight--
		if st2, ok2 := c.owners[key]; ok2 {
			st2.syncing = false
			if st2.requeueAfterSync && !c.closed {
				st2.requeueAfterSync = false
				st2.pending = true
				st2.firstQueuedAt = c.now()
				delay := st2.debounce
				if delay <= 0 {
					delay = DefaultDebounce
				}
				if delay > c.maxWait {
					delay = c.maxWait
				}
				st2.timer = time.AfterFunc(delay, func() {
					c.runFlush(key)
				})
			} else if !st2.pending {
				delete(c.owners, key)
			}
		}
		c.mu.Unlock()
		c.wg.Done()
	}()

	if c.baseCtx.Err() != nil {
		return
	}
	timeout := c.flushTimeout
	if timeout <= 0 {
		timeout = defaultFlushTimeout
	}
	ctx, cancel := context.WithTimeout(c.baseCtx, timeout)
	defer cancel()
	c.flush(ctx, key.tenantID, key.ownerActorID)
}

// BeginClose stops pending timers, blocks new schedules and direct operations,
// and cancels the coordinator lifecycle context without blocking on in-flight work.
func (c *syncCoordinator) BeginClose() {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		for key, st := range c.owners {
			if st.timer != nil {
				st.timer.Stop()
				st.timer = nil
			}
			st.pending = false
			st.requeueAfterSync = false
			if !st.syncing {
				delete(c.owners, key)
			}
		}
		clear(c.runtimeStamp)
		c.runtimeOrder.Init()
		c.cancel()
		hasInFlight := c.inFlight > 0
		c.mu.Unlock()

		if !hasInFlight {
			c.wg.Wait()
			close(c.closeDone)
			return
		}
		go func() {
			c.wg.Wait()
			close(c.closeDone)
		}()
	})
}

// CloseContext cancels all pending timers, in-flight flushes, and tracked direct
// operations, then waits for all active work to exit or ctx to expire.
func (c *syncCoordinator) CloseContext(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	c.BeginClose()
	select {
	case <-c.closeDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close cancels all pending timers, in-flight flushes, and tracked direct
// operations and waits until every operation has exited.
func (c *syncCoordinator) Close() {
	_ = c.CloseContext(context.Background())
}

package vaultmirror

import (
	"context"
	"sync"
	"time"
)

type ownerKey struct {
	tenantID     string
	ownerActorID string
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
	mu           sync.Mutex
	closed       bool
	owners       map[ownerKey]*ownerSyncState
	ownerLocks   map[ownerKey]*sync.Mutex
	runtimeStamp map[string]time.Time
	maxWait      time.Duration
	now          func() time.Time
	flush        func(ctx context.Context, tenantID, ownerActorID string)
	wg           sync.WaitGroup
}

func newSyncCoordinator(now func() time.Time, flush func(ctx context.Context, tenantID, ownerActorID string)) *syncCoordinator {
	if now == nil {
		now = time.Now
	}
	return &syncCoordinator{
		owners:       make(map[ownerKey]*ownerSyncState),
		ownerLocks:   make(map[ownerKey]*sync.Mutex),
		runtimeStamp: make(map[string]time.Time),
		maxWait:      DefaultMaxWait,
		now:          now,
		flush:        flush,
	}
}

func (c *syncCoordinator) lockForOwner(tenantID, ownerActorID string) *sync.Mutex {
	key := ownerKey{tenantID: tenantID, ownerActorID: ownerActorID}
	c.mu.Lock()
	defer c.mu.Unlock()
	m, ok := c.ownerLocks[key]
	if !ok {
		m = &sync.Mutex{}
		c.ownerLocks[key] = m
	}
	return m
}

// ShouldCaptureRuntimeCommit throttles autonomous runtime memory snapshots to
// at most one per RuntimeCommitMinGap per agent so rapid agent turns do not spam history.
func (c *syncCoordinator) ShouldCaptureRuntimeCommit(agentActorID string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	last, ok := c.runtimeStamp[agentActorID]
	if ok && now.Sub(last) < RuntimeCommitMinGap {
		return false
	}
	c.runtimeStamp[agentActorID] = now
	return true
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
	c.wg.Add(1)
	c.mu.Unlock()

	defer func() {
		c.wg.Done()
		c.mu.Lock()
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
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	c.flush(ctx, key.tenantID, key.ownerActorID)
}

// Close cancels all pending timers and waits briefly for in-flight syncs to settle.
func (c *syncCoordinator) Close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	for _, st := range c.owners {
		if st.timer != nil {
			st.timer.Stop()
			st.timer = nil
		}
		st.pending = false
		st.requeueAfterSync = false
	}
	c.mu.Unlock()

	done := make(chan struct{})
	go func() {
		c.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
	}
}

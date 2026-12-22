package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

const (
	daemonOpIdemTTL        = 15 * time.Minute
	daemonOpIdemMaxEntries = 512
)

type daemonOpIdemEntry struct {
	payloadHash [32]byte
	inFlight    bool
	completed   bool
	protected   bool
	encodedBody []byte
	done        chan struct{}
	expiresAt   time.Time
}

// daemonOpIdempotencyCache deduplicates retried local-model control mutations
// carrying the same operation_id inside one daemon process (15-minute TTL,
// hard 512-entry capacity; single-process in-memory cache).
//
// Invariants:
//   - Prune only expired settled entries (now >= expiresAt) before lookup.
//   - Look up existing keys BEFORE considering capacity/eviction so a retry at
//     capacity never evicts itself.
//   - When inserting a brand-new key at capacity, evict only the oldest
//     completed non-protected entry; never evict unexpired in-flight or
//     destructive-removal receipts and never exceed maxEntries (failing closed
//     with IDEMPOTENCY_STORE_FULL instead).
type daemonOpIdempotencyCache struct {
	mu         sync.Mutex
	entries    map[string]*daemonOpIdemEntry
	maxEntries int
	now        func() time.Time
}

func isProtectedDaemonIdemAction(action string) bool {
	return action == "local_custom_models_remove"
}

func (c *daemonOpIdempotencyCache) nowTime() time.Time {
	if c != nil && c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *daemonOpIdempotencyCache) capacity() int {
	if c != nil && c.maxEntries > 0 {
		return c.maxEntries
	}
	return daemonOpIdemMaxEntries
}

func (c *daemonOpIdempotencyCache) Execute(
	ctx context.Context,
	action string,
	operationID string,
	semanticPayload any,
	fn func() (map[string]any, error),
) (map[string]any, error) {
	opID := strings.TrimSpace(operationID)
	if c == nil || opID == "" {
		return fn()
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rawSemantic, _ := json.Marshal(semanticPayload)
	payloadHash := sha256.Sum256(rawSemantic)
	key := action + "|" + opID

	var owned *daemonOpIdemEntry
	for {
		now := c.nowTime()
		c.mu.Lock()
		if c.entries == nil {
			c.entries = make(map[string]*daemonOpIdemEntry)
		}

		// Step 1: Prune ONLY genuinely expired entries (now >= expiresAt).
		c.pruneExpiredLocked(now)

		// Step 2: Check existing key BEFORE any capacity eviction so an
		// at-capacity retry never evicts itself.
		if existing, ok := c.entries[key]; ok {
			if existing.payloadHash != payloadHash {
				c.mu.Unlock()
				return nil, &multimodal.ManagerActionError{
					Code:    "CUSTOM_MODEL_CONFLICT",
					Message: "operation_id already used with different request parameters",
				}
			}
			if existing.completed {
				copied := append([]byte(nil), existing.encodedBody...)
				c.mu.Unlock()
				return decodeDaemonIdemMap(copied)
			}
			waitCh := existing.done
			c.mu.Unlock()

			select {
			case <-waitCh:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			continue
		}

		// Step 3: Inserting a brand-new key; enforce strict capacity without
		// evicting unexpired in-flight or protected destructive-removal receipts.
		if len(c.entries) >= c.capacity() {
			if !c.evictOneEvictableLocked() {
				c.mu.Unlock()
				return nil, &multimodal.ManagerActionError{
					Code:    "IDEMPOTENCY_STORE_FULL",
					Message: "Local operation idempotency cache is at capacity; retry shortly",
				}
			}
		}

		owned = &daemonOpIdemEntry{
			payloadHash: payloadHash,
			inFlight:    true,
			protected:   isProtectedDaemonIdemAction(action),
			done:        make(chan struct{}),
		}
		c.entries[key] = owned
		c.mu.Unlock()
		break
	}

	res, err := fn()
	if err != nil {
		c.mu.Lock()
		if cur, ok := c.entries[key]; ok && cur == owned {
			delete(c.entries, key)
		}
		owned.inFlight = false
		close(owned.done)
		c.mu.Unlock()
		return nil, err
	}

	encoded, encErr := json.Marshal(res)
	c.mu.Lock()
	if encErr == nil {
		owned.completed = true
		owned.encodedBody = encoded
		owned.expiresAt = c.nowTime().Add(daemonOpIdemTTL)
	} else if cur, ok := c.entries[key]; ok && cur == owned {
		delete(c.entries, key)
	}
	owned.inFlight = false
	close(owned.done)
	c.mu.Unlock()

	if encErr == nil {
		return decodeDaemonIdemMap(encoded)
	}
	return res, nil
}

func (c *daemonOpIdempotencyCache) pruneExpiredLocked(now time.Time) {
	for k, e := range c.entries {
		if !e.inFlight && !e.expiresAt.IsZero() && !now.Before(e.expiresAt) {
			delete(c.entries, k)
		}
	}
}

func (c *daemonOpIdempotencyCache) evictOneEvictableLocked() bool {
	var oldestKey string
	var oldestExp time.Time
	for k, e := range c.entries {
		if e.inFlight || e.protected {
			continue
		}
		if oldestKey == "" || e.expiresAt.Before(oldestExp) {
			oldestKey = k
			oldestExp = e.expiresAt
		}
	}
	if oldestKey == "" {
		return false
	}
	delete(c.entries, oldestKey)
	return true
}

func decodeDaemonIdemMap(encoded []byte) (map[string]any, error) {
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, err
	}
	return out, nil
}

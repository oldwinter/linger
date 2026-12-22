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
	encodedBody []byte
	done        chan struct{}
	expiresAt   time.Time
}

// daemonOpIdempotencyCache deduplicates retried local-model control mutations
// carrying the same operation_id inside one daemon process (15-minute TTL,
// bounded 512-entry capacity; single-process in-memory cache).
type daemonOpIdempotencyCache struct {
	mu      sync.Mutex
	entries map[string]*daemonOpIdemEntry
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
		now := time.Now()
		c.mu.Lock()
		if c.entries == nil {
			c.entries = make(map[string]*daemonOpIdemEntry)
		}
		c.pruneLocked(now)
		existing, ok := c.entries[key]
		if !ok {
			owned = &daemonOpIdemEntry{
				payloadHash: payloadHash,
				inFlight:    true,
				done:        make(chan struct{}),
			}
			c.entries[key] = owned
			c.mu.Unlock()
			break
		}
		if existing.payloadHash != payloadHash {
			c.mu.Unlock()
			return nil, &multimodal.ManagerActionError{
				Code:    "CUSTOM_MODEL_CONFLICT",
				Message: "operation_id already used with different request parameters",
			}
		}
		if existing.completed && !now.After(existing.expiresAt) {
			copied := append([]byte(nil), existing.encodedBody...)
			c.mu.Unlock()
			return decodeDaemonIdemMap(copied)
		}
		if !existing.inFlight {
			owned = &daemonOpIdemEntry{
				payloadHash: payloadHash,
				inFlight:    true,
				done:        make(chan struct{}),
			}
			c.entries[key] = owned
			c.mu.Unlock()
			break
		}
		waitCh := existing.done
		c.mu.Unlock()

		select {
		case <-waitCh:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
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
		owned.expiresAt = time.Now().Add(daemonOpIdemTTL)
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

func (c *daemonOpIdempotencyCache) pruneLocked(now time.Time) {
	for k, e := range c.entries {
		if !e.inFlight && !e.expiresAt.IsZero() && now.After(e.expiresAt) {
			delete(c.entries, k)
		}
	}
	if len(c.entries) < daemonOpIdemMaxEntries {
		return
	}
	var oldestKey string
	var oldestExp time.Time
	for k, e := range c.entries {
		if e.inFlight {
			continue
		}
		if oldestKey == "" || e.expiresAt.Before(oldestExp) {
			oldestKey = k
			oldestExp = e.expiresAt
		}
	}
	if oldestKey != "" {
		delete(c.entries, oldestKey)
	}
}

func decodeDaemonIdemMap(encoded []byte) (map[string]any, error) {
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, err
	}
	return out, nil
}

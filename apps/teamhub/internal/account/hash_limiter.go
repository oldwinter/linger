package account

import (
	"context"
	"errors"
	"sync"
	"time"
)

// ErrHashBusy means no hash permit became free within the wait limit.
var ErrHashBusy = errors.New("password hashing is busy")

// HashLimiter limits concurrent Argon2id computations. Each computation uses 64 MiB, so the process admits only
// a few at a time; other requests wait at most a fixed duration and cannot exhaust memory.
type HashLimiter struct {
	permits chan struct{}
	wait    time.Duration
}

// NewHashLimiter constructs a HashLimiter admitting at most permits concurrent
// hashes (clamped to at least 1) and waiting at most wait before failing busy.
func NewHashLimiter(permits int, wait time.Duration) *HashLimiter {
	if permits < 1 {
		permits = 1
	}
	if wait < 0 {
		wait = 0
	}
	return &HashLimiter{permits: make(chan struct{}, permits), wait: wait}
}

// Acquire waits for a permit until the wait limit is exceeded or ctx ends. Callers call release after computing the hash.
// The returned release function is idempotent and safe to call more than once.
func (l *HashLimiter) Acquire(ctx context.Context) (release func(), err error) {
	if l == nil || l.permits == nil {
		return nil, ErrHashBusy
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	makeRelease := func() func() {
		var once sync.Once
		return func() {
			once.Do(func() {
				<-l.permits
			})
		}
	}
	// Fast path: acquire immediately without timer allocation when a permit is free.
	select {
	case l.permits <- struct{}{}:
		return makeRelease(), nil
	default:
	}
	if l.wait <= 0 {
		return nil, ErrHashBusy
	}
	timer := time.NewTimer(l.wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case l.permits <- struct{}{}:
		return makeRelease(), nil
	case <-timer.C:
		return nil, ErrHashBusy
	}
}

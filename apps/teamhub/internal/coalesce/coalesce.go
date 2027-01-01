// Package coalesce deduplicates concurrent in-flight reads per key with
// reference-counted waiter cancellation. Canceling one caller never aborts
// coalesced peers, while canceling the final remaining waiter immediately
// cancels the shared backend context so abandoned work does not linger.
package coalesce

import (
	"context"
	"sync"
	"time"
)

type flight[T any] struct {
	waiters  int
	cancel   context.CancelFunc
	done     chan struct{}
	val      T
	err      error
	panicked bool
	panicVal any
}

// Group coalesces concurrent in-flight calls sharing a key while preserving
// cancellation isolation across peers and canceling the shared backend context
// immediately once all waiters leave.
type Group[T any] struct {
	mu         sync.Mutex
	flights    map[string]*flight[T]
	onJoinHook func(key string, waiters int)
}

// SetOnJoinHook registers an optional callback invoked whenever a caller joins
// an existing in-flight call (passing the updated waiter count). Intended for
// deterministic concurrency tests.
func (g *Group[T]) SetOnJoinHook(fn func(key string, waiters int)) {
	g.mu.Lock()
	g.onJoinHook = fn
	g.mu.Unlock()
}

// Do executes fn at most once concurrently for key. A caller waiting on an
// in-flight call shares its result unless that caller's ctx is canceled first.
// The shared backend context derives from context.WithoutCancel(ctx) with the
// given timeout and is canceled immediately if every waiter leaves before fn
// returns.
func (g *Group[T]) Do(
	ctx context.Context,
	key string,
	timeout time.Duration,
	fn func(context.Context) (T, error),
) (T, error) {
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}

	g.mu.Lock()
	if g.flights == nil {
		g.flights = make(map[string]*flight[T])
	}
	f, joined := g.flights[key]
	var (
		flightCtx    context.Context
		flightCancel context.CancelFunc
	)
	if !joined {
		flightCtx, flightCancel = context.WithTimeout(context.WithoutCancel(ctx), timeout)
		f = &flight[T]{
			waiters: 1,
			cancel:  flightCancel,
			done:    make(chan struct{}),
		}
		g.flights[key] = f
	} else {
		f.waiters++
	}
	waitersAfterJoin := f.waiters
	hook := g.onJoinHook
	g.mu.Unlock()

	if !joined {
		go func() {
			defer func() {
				if r := recover(); r != nil {
					f.panicked = true
					f.panicVal = r
				}
				g.mu.Lock()
				if g.flights[key] == f {
					delete(g.flights, key)
				}
				f.cancel = nil
				g.mu.Unlock()
				flightCancel()
				close(f.done)
			}()
			f.val, f.err = fn(flightCtx)
		}()
	} else if hook != nil {
		hook(key, waitersAfterJoin)
	}

	select {
	case <-f.done:
		if f.panicked {
			panic(f.panicVal)
		}
		if f.err != nil {
			return zero, f.err
		}
		return f.val, nil
	case <-ctx.Done():
		var cancelToCall context.CancelFunc
		g.mu.Lock()
		f.waiters--
		if f.waiters == 0 {
			if g.flights[key] == f {
				delete(g.flights, key)
			}
			cancelToCall = f.cancel
			f.cancel = nil
		}
		g.mu.Unlock()
		if cancelToCall != nil {
			cancelToCall()
		}
		return zero, ctx.Err()
	}
}

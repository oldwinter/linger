package agentconnectedapps

import (
	"context"
	"errors"
	"sync"

	"golang.org/x/sync/errgroup"
)

// runOrderedConcurrent runs fn for indices [0, count) with bounded concurrency
// and deterministic lowest-index error precedence. When index k fails, only
// strictly higher indices (j > k) are canceled; lower indices (i < k) finish
// under ctx so error selection never depends on goroutine completion order.
func runOrderedConcurrent(ctx context.Context, count, limit int, fn func(context.Context, int) error) error {
	if count == 0 {
		return nil
	}
	if limit <= 0 || limit > count {
		limit = count
	}

	itemCtxs := make([]context.Context, count)
	itemCancels := make([]context.CancelFunc, count)
	for i := range count {
		itemCtxs[i], itemCancels[i] = context.WithCancel(ctx)
	}
	defer func() {
		for _, cancel := range itemCancels {
			cancel()
		}
	}()

	var mu sync.Mutex
	earliestFailed := count
	errs := make([]error, count)

	recordFailure := func(idx int, err error) {
		mu.Lock()
		errs[idx] = err
		prevEarliest := earliestFailed
		if idx < earliestFailed {
			earliestFailed = idx
		}
		mu.Unlock()
		for j := idx + 1; j < prevEarliest; j++ {
			itemCancels[j]()
		}
	}

	var group errgroup.Group
	group.SetLimit(limit)
	for idx := range count {
		mu.Lock()
		skip := idx >= earliestFailed
		mu.Unlock()
		if skip {
			break
		}
		itemCtx := itemCtxs[idx]
		group.Go(func() error {
			mu.Lock()
			superseded := idx >= earliestFailed
			mu.Unlock()
			if superseded {
				return nil
			}
			if err := itemCtx.Err(); err != nil {
				if ctxErr := ctx.Err(); ctxErr != nil {
					recordFailure(idx, ctxErr)
				}
				return nil
			}
			if err := fn(itemCtx, idx); err != nil {
				recordFailure(idx, err)
			}
			return nil
		})
	}
	_ = group.Wait()

	for idx, err := range errs {
		if err == nil {
			continue
		}
		if idx > earliestFailed && errors.Is(err, context.Canceled) && ctx.Err() == nil {
			continue
		}
		return err
	}
	return nil
}

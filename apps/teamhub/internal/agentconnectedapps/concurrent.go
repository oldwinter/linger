package agentconnectedapps

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"golang.org/x/sync/errgroup"
)

// runOrderedConcurrent runs fn for indices [0, count) with bounded concurrency,
// canceling sibling work immediately on the first error while deterministically
// selecting the lowest-index real error (ignoring peer context.Canceled errors
// caused solely by sibling cancellation when the parent ctx is still active).
func runOrderedConcurrent(ctx context.Context, count, limit int, fn func(context.Context, int) error) error {
	if count == 0 {
		return nil
	}
	if limit <= 0 || limit > count {
		limit = count
	}

	groupCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		mu                     sync.Mutex
		errs                   = make([]error, count)
		siblingCanceled        = make([]bool, count)
		firstErrIdx            = -1
		earliestRealErrIdx     = count
		siblingCancelTriggered = false
	)

	var group errgroup.Group
	group.SetLimit(limit)
	started := 0
	for idx := range count {
		if groupCtx.Err() != nil {
			break
		}
		started++
		group.Go(func() error {
			if parentErr := ctx.Err(); parentErr != nil {
				mu.Lock()
				errs[idx] = parentErr
				if idx < earliestRealErrIdx {
					earliestRealErrIdx = idx
				}
				if firstErrIdx < 0 {
					firstErrIdx = idx
				}
				mu.Unlock()
				return nil
			}
			mu.Lock()
			superseded := earliestRealErrIdx < idx
			mu.Unlock()
			if superseded {
				return nil
			}
			err := fn(groupCtx, idx)
			if err == nil {
				return nil
			}
			mu.Lock()
			wasSiblingCanceled := siblingCancelTriggered && isPureContextCanceled(err) && ctx.Err() == nil
			errs[idx] = err
			siblingCanceled[idx] = wasSiblingCanceled
			if !wasSiblingCanceled && idx < earliestRealErrIdx {
				earliestRealErrIdx = idx
			}
			if firstErrIdx < 0 {
				firstErrIdx = idx
			}
			trigger := !siblingCancelTriggered
			if trigger {
				siblingCancelTriggered = true
			}
			mu.Unlock()
			if trigger {
				cancel()
			}
			return nil
		})
	}
	_ = group.Wait()

	for idx, err := range errs {
		if err == nil || siblingCanceled[idx] {
			continue
		}
		return err
	}
	if firstErrIdx >= 0 {
		return errs[firstErrIdx]
	}
	if started < count && ctx.Err() != nil {
		return ctx.Err()
	}
	return nil
}

func isPureContextCanceled(err error) bool {
	if err == nil {
		return false
	}
	var domain *Error
	if errors.As(err, &domain) {
		return false
	}
	var rateLimit *composio.RateLimitError
	if errors.As(err, &rateLimit) {
		return false
	}
	if _, ok := composio.ErrorStatus(err); ok {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		children := multi.Unwrap()
		hasChild := false
		for _, child := range children {
			if child == nil {
				continue
			}
			hasChild = true
			if !isPureContextCanceled(child) {
				return false
			}
		}
		return hasChild
	}
	if single, ok := err.(interface{ Unwrap() error }); ok {
		return isPureContextCanceled(single.Unwrap())
	}
	return errors.Is(err, context.Canceled)
}

func isNetTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

// sanitizedErrorClass returns a safe, closed diagnostic classification without
// including raw provider or PostgreSQL error text.
func sanitizedErrorClass(err error) string {
	if err == nil {
		return ""
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code != "" {
		return "pg_" + pgErr.Code
	}
	var pgConnErr *pgconn.ConnectError
	if errors.As(err, &pgConnErr) || errors.Is(err, pgconn.ErrConnClosed) {
		return "pg_connect_error"
	}
	var domain *Error
	if errors.As(err, &domain) && domain.Code != "" {
		return domain.Code
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "deadline_exceeded"
	}
	if errors.Is(err, context.Canceled) {
		return "context_canceled"
	}
	if errors.Is(err, directgoogle.ErrRPCTimeout) {
		return "rpc_timeout"
	}
	if isNetTimeoutError(err) {
		return "network_timeout"
	}
	var rateLimit *composio.RateLimitError
	if errors.As(err, &rateLimit) {
		return "provider_rate_limited"
	}
	if status, ok := composio.ErrorStatus(err); ok {
		return fmt.Sprintf("http_%d", status)
	}
	return fmt.Sprintf("%T", err)
}

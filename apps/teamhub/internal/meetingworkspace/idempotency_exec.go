package meetingworkspace

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
)

const (
	idempotencyDetachedTimeout = 5 * time.Second
	idempotencyInitialPollWait = 20 * time.Millisecond
	idempotencyMaxPollWait     = 100 * time.Millisecond
)

type idempotencyAcquisition struct {
	Replayed bool
	Body     []byte
	Reserved bool
}

// acquireOrWaitIdempotency atomically reserves key in PostgreSQL before any
// external provider call (STT or LLM) runs. Concurrent retries with the same
// key and matching request hash wait for the active owner to finish and return
// the finalized cached body without double-invoking the provider. A mismatched
// request hash fails immediately with ErrIdempotencyConflict.
func (s *Service) acquireOrWaitIdempotency(
	ctx context.Context,
	key idempotency.Key,
	reqHash []byte,
) (idempotencyAcquisition, error) {
	if key.Key == "" || s.pool == nil {
		return idempotencyAcquisition{}, nil
	}
	pollDelay := idempotencyInitialPollWait
	for {
		var acq idempotencyAcquisition
		var inProgress bool
		err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			if lockErr := idempotency.Lock(ctx, tx, key); lockErr != nil {
				return lockErr
			}
			rec, found, lookErr := idempotency.Lookup(ctx, tx, key, reqHash)
			if lookErr != nil {
				if errors.Is(lookErr, idempotency.ErrConflict) {
					return ErrIdempotencyConflict
				}
				return lookErr
			}
			if found {
				if !rec.Reserved && len(rec.Body) > 0 {
					acq = idempotencyAcquisition{Replayed: true, Body: rec.Body}
					return nil
				}
				if rec.Reserved {
					inProgress = true
					return nil
				}
			}
			if resErr := idempotency.Reserve(ctx, tx, key, reqHash, idempotency.Record{
				Status: http.StatusAccepted,
			}); resErr != nil {
				return fmt.Errorf("reserve idempotency key: %w", resErr)
			}
			acq = idempotencyAcquisition{Reserved: true}
			return nil
		})
		if err != nil {
			return idempotencyAcquisition{}, err
		}
		if !inProgress {
			return acq, nil
		}
		timer := time.NewTimer(pollDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return idempotencyAcquisition{}, ctx.Err()
		case <-timer.C:
		}
		if pollDelay < idempotencyMaxPollWait {
			pollDelay = min(pollDelay*2, idempotencyMaxPollWait)
		}
	}
}

// completeIdempotencyDetached finalizes a reserved idempotency record using a
// bounded detached context so request cancellation after durable commit cannot
// leave the key stuck in reserved state.
func (s *Service) completeIdempotencyDetached(
	parent context.Context,
	key idempotency.Key,
	rec idempotency.Record,
) error {
	if key.Key == "" || s.pool == nil {
		return nil
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), idempotencyDetachedTimeout)
	defer cancel()
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := idempotency.Lock(ctx, tx, key); err != nil {
			return err
		}
		return idempotency.Complete(ctx, tx, key, rec)
	})
}

// releaseIdempotencyReservationDetached deletes a reserved idempotency record
// after a pre-commit failure using a bounded detached context so retries are
// not permanently blocked.
func (s *Service) releaseIdempotencyReservationDetached(parent context.Context, key idempotency.Key) {
	if key.Key == "" || s.pool == nil {
		return
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), idempotencyDetachedTimeout)
	defer cancel()
	_ = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := idempotency.Lock(ctx, tx, key); err != nil {
			return err
		}
		return idempotency.DeleteReserved(ctx, tx, key)
	})
}

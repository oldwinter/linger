package meetingworkspace

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	idempotencyDetachedTimeout     = 5 * time.Second
	idempotencyInitialPollWait     = 20 * time.Millisecond
	idempotencyMaxPollWait         = 100 * time.Millisecond
	defaultPreBriefIdemWaitTimeout = 5 * time.Second
	defaultPreBriefIdemStaleTTL    = 60 * time.Second
	minPreBriefIdemRenewInterval   = 10 * time.Millisecond
)

type idempotencyAcquisition struct {
	Replayed   bool
	Body       []byte
	Reserved   bool
	OwnerToken string
}

func (s *Service) preBriefIdemWaitTimeout() time.Duration {
	if s.idemWaitTimeout > 0 {
		return s.idemWaitTimeout
	}
	return defaultPreBriefIdemWaitTimeout
}

func (s *Service) preBriefIdemStaleTTL() time.Duration {
	if s.idemStaleTTL > 0 {
		return s.idemStaleTTL
	}
	return defaultPreBriefIdemStaleTTL
}

func (s *Service) preBriefIdemRenewInterval() time.Duration {
	if s.idemRenewInterval > 0 {
		return s.idemRenewInterval
	}
	interval := s.preBriefIdemStaleTTL() / 3
	if interval < minPreBriefIdemRenewInterval {
		return minPreBriefIdemRenewInterval
	}
	return interval
}

// acquireOrWaitIdempotency atomically reserves key with a unique ownership token
// before any external model call runs. The full wait budget (including acquiring
// the PostgreSQL advisory lock, querying command_replays, and poll sleeps) is
// enforced via a bounded deadline context that maps budget expiration to
// ErrIdempotencyInProgress while preserving parent caller cancellation.
// Abandoned reservations older than preBriefIdemStaleTTL are atomically taken
// over via CAS without ever interrupting actively renewed live owners.
func (s *Service) acquireOrWaitIdempotency(
	ctx context.Context,
	key idempotency.Key,
	reqHash []byte,
) (idempotencyAcquisition, error) {
	if key.Key == "" || s.pool == nil {
		return idempotencyAcquisition{}, nil
	}
	deadline := time.Now().Add(s.preBriefIdemWaitTimeout())
	waitCtx, cancelWait := context.WithDeadline(ctx, deadline)
	defer cancelWait()

	staleTTLSecs := s.preBriefIdemStaleTTL().Seconds()
	pollDelay := idempotencyInitialPollWait
	for {
		var acq idempotencyAcquisition
		var inProgress bool
		err := pgx.BeginFunc(waitCtx, s.pool, func(tx pgx.Tx) error {
			if lockErr := idempotency.Lock(waitCtx, tx, key); lockErr != nil {
				return lockErr
			}
			q := s.queries.WithTx(tx)
			row, lookErr := q.GetPreBriefCommandReplay(waitCtx, store.GetPreBriefCommandReplayParams{
				StaleTtlSecs: staleTTLSecs,
				Scope:        key.Scope,
				Operation:    key.Operation,
				Key:          key.Key,
			})
			if lookErr != nil && !errors.Is(lookErr, pgx.ErrNoRows) {
				return lookErr
			}
			if lookErr == nil {
				if !bytes.Equal(row.RequestHash, reqHash) {
					return ErrIdempotencyConflict
				}
				if row.State == "completed" && len(row.ResponseBody) > 0 {
					acq = idempotencyAcquisition{Replayed: true, Body: row.ResponseBody}
					return nil
				}
				if row.State == "reserved" {
					if row.IsStale {
						ownerToken := idgen.New("mpb_res")
						changed, takeErr := q.TakeOverStalePreBriefCommandReplay(waitCtx, store.TakeOverStalePreBriefCommandReplayParams{
							NewOwnerToken:      ownerToken,
							Scope:              key.Scope,
							Operation:          key.Operation,
							Key:                key.Key,
							ExpectedOwnerToken: row.ResourceID,
							ExpectedCreatedAt:  row.CreatedAt,
						})
						if takeErr != nil {
							return fmt.Errorf("take over stale pre-brief reservation: %w", takeErr)
						}
						if changed == 1 {
							acq = idempotencyAcquisition{Reserved: true, OwnerToken: ownerToken}
							return nil
						}
					}
					inProgress = true
					return nil
				}
			}
			ownerToken := idgen.New("mpb_res")
			if resErr := idempotency.Reserve(waitCtx, tx, key, reqHash, idempotency.Record{
				ResourceID: ownerToken,
				Status:     http.StatusAccepted,
			}); resErr != nil {
				return fmt.Errorf("reserve idempotency key: %w", resErr)
			}
			acq = idempotencyAcquisition{Reserved: true, OwnerToken: ownerToken}
			return nil
		})
		if err != nil {
			if ctx.Err() != nil {
				return idempotencyAcquisition{}, ctx.Err()
			}
			if waitCtx.Err() != nil {
				return idempotencyAcquisition{}, ErrIdempotencyInProgress
			}
			return idempotencyAcquisition{}, err
		}
		if !inProgress {
			return acq, nil
		}
		if s.idemWaitHook != nil {
			s.idemWaitHook()
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return idempotencyAcquisition{}, ErrIdempotencyInProgress
		}
		waitFor := min(pollDelay, remaining)
		timer := time.NewTimer(waitFor)
		select {
		case <-waitCtx.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return idempotencyAcquisition{}, ctx.Err()
			}
			return idempotencyAcquisition{}, ErrIdempotencyInProgress
		case <-timer.C:
		}
		if pollDelay < idempotencyMaxPollWait {
			pollDelay = min(pollDelay*2, idempotencyMaxPollWait)
		}
	}
}

// startPreBriefLeaseRenewer periodically refreshes created_at on an active
// token-fenced pre-brief reservation so slow live evidence collection and model
// synthesis never expire and cause duplicate synthesis. The returned stop func
// is idempotent and waits for the renewal goroutine to exit cleanly.
func (s *Service) startPreBriefLeaseRenewer(parent context.Context, key idempotency.Key, ownerToken string) func() {
	if key.Key == "" || s.pool == nil || ownerToken == "" {
		return func() {}
	}
	if parent == nil {
		parent = context.Background()
	}
	interval := s.preBriefIdemRenewInterval()
	renewTimeout := min(max(interval*2, time.Second), idempotencyDetachedTimeout)
	renewBase, cancelRenew := context.WithCancel(context.WithoutCancel(parent))
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	var stopOnce sync.Once
	go func() {
		defer close(doneCh)
		defer cancelRenew()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-parent.Done():
				return
			case <-ticker.C:
				rCtx, cancel := context.WithTimeout(renewBase, renewTimeout)
				changed, err := s.queries.RenewOwnedPreBriefCommandReplay(rCtx, store.RenewOwnedPreBriefCommandReplayParams{
					Scope:      key.Scope,
					Operation:  key.Operation,
					Key:        key.Key,
					OwnerToken: ownerToken,
				})
				cancel()
				if err == nil && changed == 0 {
					return
				}
			}
		}
	}()
	return func() {
		stopOnce.Do(func() {
			close(stopCh)
			cancelRenew()
		})
		<-doneCh
	}
}

func (s *Service) completeIdempotencyDetached(
	parent context.Context,
	key idempotency.Key,
	ownerToken string,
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
		changed, err := s.queries.WithTx(tx).CompleteOwnedPreBriefCommandReplay(ctx, store.CompleteOwnedPreBriefCommandReplayParams{
			BriefID:        rec.ResourceID,
			ResponseStatus: int32(rec.Status),
			ResponseBody:   rec.Body,
			Scope:          key.Scope,
			Operation:      key.Operation,
			Key:            key.Key,
			OwnerToken:     ownerToken,
		})
		if err != nil {
			return err
		}
		if changed != 1 {
			return ErrIdempotencyInProgress
		}
		return nil
	})
}

func (s *Service) releaseIdempotencyReservationDetached(parent context.Context, key idempotency.Key, ownerToken string) {
	if key.Key == "" || s.pool == nil || ownerToken == "" {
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
		_, err := s.queries.WithTx(tx).DeleteOwnedReservedPreBriefCommandReplay(ctx, store.DeleteOwnedReservedPreBriefCommandReplayParams{
			Scope:      key.Scope,
			Operation:  key.Operation,
			Key:        key.Key,
			OwnerToken: ownerToken,
		})
		return err
	})
}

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

// ErrIdempotencyOwnershipLost reports that a worker lost ownership of its
// pre-brief idempotency reservation lease before completing synthesis or commit.
var ErrIdempotencyOwnershipLost = errors.New("pre-brief idempotency reservation ownership lost")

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
	AcquiredAt time.Time
}

func (s *Service) preBriefIdemWaitTimeout() time.Duration {
	if s.preBrief.idemWaitTimeout > 0 {
		return s.preBrief.idemWaitTimeout
	}
	return defaultPreBriefIdemWaitTimeout
}

func (s *Service) preBriefIdemStaleTTL() time.Duration {
	if s.preBrief.idemStaleTTL > 0 {
		return s.preBrief.idemStaleTTL
	}
	return defaultPreBriefIdemStaleTTL
}

func (s *Service) preBriefIdemRenewInterval() time.Duration {
	if s.preBrief.idemRenewInterval > 0 {
		return s.preBrief.idemRenewInterval
	}
	interval := s.preBriefIdemStaleTTL() / 3
	if interval < minPreBriefIdemRenewInterval {
		return minPreBriefIdemRenewInterval
	}
	return interval
}

func effectivePreBriefLeaseDuration(staleTTL time.Duration) time.Duration {
	margin := min(staleTTL/10, time.Second)
	if margin < time.Millisecond {
		margin = time.Millisecond
	}
	if staleTTL <= margin {
		return max(staleTTL/2, time.Millisecond)
	}
	return staleTTL - margin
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
						attemptStart := time.Now()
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
							acq = idempotencyAcquisition{Reserved: true, OwnerToken: ownerToken, AcquiredAt: attemptStart}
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
			// Stamp created_at with post-lock clock_timestamp() so waiting on
			// idempotency.Lock never ages a fresh reservation prematurely.
			attemptStart := time.Now()
			if _, stampErr := q.RenewOwnedPreBriefCommandReplay(waitCtx, store.RenewOwnedPreBriefCommandReplayParams{
				Scope:      key.Scope,
				Operation:  key.Operation,
				Key:        key.Key,
				OwnerToken: ownerToken,
			}); stampErr != nil {
				return fmt.Errorf("stamp fresh pre-brief reservation lease: %w", stampErr)
			}
			acq = idempotencyAcquisition{Reserved: true, OwnerToken: ownerToken, AcquiredAt: attemptStart}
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
		if s.preBrief.idemWaitHook != nil {
			s.preBrief.idemWaitHook()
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

// preBriefLease owns the cancellable work context bound to a reserved
// pre-brief idempotency key. It tracks the conservative monotonic confirmed
// lease deadline, cancels workCtx with ErrIdempotencyOwnershipLost immediately
// upon 0-row renewal or sustained renewal failure past confirmedUntil, and
// performs synchronous fail-closed lease revalidation before every external
// model provider call.
type preBriefLease struct {
	svc            *Service
	key            idempotency.Key
	ownerToken     string
	staleTTL       time.Duration
	effectiveLease time.Duration

	workCtx    context.Context
	cancelWork context.CancelCauseFunc

	mu             sync.Mutex
	confirmedUntil time.Time
	stopped        bool

	cancelRenew context.CancelFunc
	stopOnce    sync.Once
	stopCh      chan struct{}
	doneCh      chan struct{}
	renewed     chan struct{}
	active      bool
}

func (s *Service) startPreBriefLease(
	parent context.Context,
	key idempotency.Key,
	ownerToken string,
	acquiredAt time.Time,
) *preBriefLease {
	if parent == nil {
		parent = context.Background()
	}
	workCtx, cancelWork := context.WithCancelCause(parent)
	lease := &preBriefLease{
		svc:        s,
		key:        key,
		ownerToken: ownerToken,
		workCtx:    workCtx,
		cancelWork: cancelWork,
	}
	if key.Key == "" || s.pool == nil || ownerToken == "" {
		return lease
	}
	if acquiredAt.IsZero() {
		acquiredAt = time.Now()
	}

	staleTTL := s.preBriefIdemStaleTTL()
	effective := effectivePreBriefLeaseDuration(staleTTL)
	initialUntil := acquiredAt.Add(effective)
	lease.staleTTL = staleTTL
	lease.effectiveLease = effective
	lease.confirmedUntil = initialUntil
	lease.stopCh = make(chan struct{})
	lease.doneCh = make(chan struct{})
	lease.renewed = make(chan struct{}, 1)

	if !time.Now().Before(initialUntil) {
		lease.cancelWork(ErrIdempotencyOwnershipLost)
		return lease
	}

	interval := s.preBriefIdemRenewInterval()
	renewTimeout := min(max(interval*2, time.Second), idempotencyDetachedTimeout)
	renewBase, cancelRenew := context.WithCancel(context.WithoutCancel(parent))
	lease.cancelRenew = cancelRenew
	lease.active = true

	go func() {
		defer close(lease.doneCh)
		defer cancelRenew()

		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		leaseTimer := time.NewTimer(max(time.Until(lease.getConfirmedUntil()), 0))
		defer leaseTimer.Stop()
		resetLeaseTimer := func(until time.Time) {
			if !leaseTimer.Stop() {
				select {
				case <-leaseTimer.C:
				default:
				}
			}
			leaseTimer.Reset(max(time.Until(until), 0))
		}

		for {
			select {
			case <-lease.stopCh:
				return
			case <-lease.workCtx.Done():
				return
			case <-lease.renewed:
				resetLeaseTimer(lease.getConfirmedUntil())
			case <-leaseTimer.C:
				until := lease.getConfirmedUntil()
				if !time.Now().Before(until) {
					lease.failClosedOwnershipLost()
					return
				}
				resetLeaseTimer(until)
			case <-ticker.C:
				until := lease.getConfirmedUntil()
				if !time.Now().Before(until) {
					lease.failClosedOwnershipLost()
					return
				}
				callDeadline := time.Now().Add(renewTimeout)
				if until.Before(callDeadline) {
					callDeadline = until
				}
				attemptStart := time.Now()
				rCtx, cancel := context.WithDeadline(renewBase, callDeadline)
				changed, err := s.queries.RenewOwnedPreBriefCommandReplay(rCtx, store.RenewOwnedPreBriefCommandReplayParams{
					Scope:      key.Scope,
					Operation:  key.Operation,
					Key:        key.Key,
					OwnerToken: ownerToken,
				})
				cancel()
				if err == nil {
					if changed == 0 {
						// Confirmed ownership loss: another owner took over or completed.
						lease.failClosedOwnershipLost()
						return
					}
					nextUntil := lease.advanceConfirmedUntil(attemptStart)
					resetLeaseTimer(nextUntil)
					continue
				}
				if !time.Now().Before(lease.getConfirmedUntil()) {
					lease.failClosedOwnershipLost()
					return
				}
			}
		}
	}()

	return lease
}

func (l *preBriefLease) WorkCtx() context.Context {
	return l.workCtx
}

func (l *preBriefLease) getConfirmedUntil() time.Time {
	l.mu.Lock()
	until := l.confirmedUntil
	l.mu.Unlock()
	return until
}

func (l *preBriefLease) advanceConfirmedUntil(attemptStart time.Time) time.Time {
	nextUntil := attemptStart.Add(l.effectiveLease)
	l.mu.Lock()
	if nextUntil.After(l.confirmedUntil) {
		l.confirmedUntil = nextUntil
	}
	cur := l.confirmedUntil
	l.mu.Unlock()
	return cur
}

func (l *preBriefLease) failClosedOwnershipLost() {
	l.mu.Lock()
	if !l.stopped {
		l.cancelWork(ErrIdempotencyOwnershipLost)
	}
	l.mu.Unlock()
}

// CheckAlive verifies that neither the caller nor lease ownership cancelled
// workCtx and that the last confirmed lease deadline has not elapsed.
func (l *preBriefLease) CheckAlive() error {
	if l == nil {
		return nil
	}
	if err := l.workCtx.Err(); err != nil {
		if cause := context.Cause(l.workCtx); cause != nil {
			return cause
		}
		return err
	}
	if l.key.Key == "" || l.svc == nil || l.svc.pool == nil || l.ownerToken == "" {
		return nil
	}
	if !time.Now().Before(l.getConfirmedUntil()) {
		l.failClosedOwnershipLost()
		return ErrIdempotencyOwnershipLost
	}
	return nil
}

// RevalidateBeforeProviderCall synchronously confirms and extends the token-fenced
// PostgreSQL reservation lease immediately before invoking an external model
// provider (both local loopback and runtime fallback). Any ownership loss,
// expiry, or renewal error fails closed without invoking the provider.
func (l *preBriefLease) RevalidateBeforeProviderCall() error {
	if err := l.CheckAlive(); err != nil {
		return err
	}
	if l == nil || l.key.Key == "" || l.svc == nil || l.svc.pool == nil || l.ownerToken == "" {
		return nil
	}
	until := l.getConfirmedUntil()
	callTimeout := min(l.staleTTL, idempotencyDetachedTimeout)
	callDeadline := time.Now().Add(callTimeout)
	if until.Before(callDeadline) {
		callDeadline = until
	}
	attemptStart := time.Now()
	rCtx, cancel := context.WithDeadline(l.workCtx, callDeadline)
	changed, err := l.svc.queries.RenewOwnedPreBriefCommandReplay(rCtx, store.RenewOwnedPreBriefCommandReplayParams{
		Scope:      l.key.Scope,
		Operation:  l.key.Operation,
		Key:        l.key.Key,
		OwnerToken: l.ownerToken,
	})
	cancel()
	if err != nil {
		if l.workCtx.Err() != nil {
			if cause := context.Cause(l.workCtx); cause != nil {
				return cause
			}
			return l.workCtx.Err()
		}
		if !time.Now().Before(l.getConfirmedUntil()) {
			l.failClosedOwnershipLost()
			return ErrIdempotencyOwnershipLost
		}
		return fmt.Errorf("revalidate pre-brief reservation lease: %w", err)
	}
	if changed != 1 {
		l.failClosedOwnershipLost()
		return ErrIdempotencyOwnershipLost
	}
	l.advanceConfirmedUntil(attemptStart)
	if l.renewed != nil {
		select {
		case l.renewed <- struct{}{}:
		default:
		}
	}
	return nil
}

// Stop halts background renewal idempotently and waits for the renewer
// goroutine to exit cleanly without altering an already-recorded cancellation
// cause on workCtx.
func (l *preBriefLease) Stop() {
	if l == nil || !l.active {
		return
	}
	l.stopOnce.Do(func() {
		l.mu.Lock()
		l.stopped = true
		l.mu.Unlock()
		close(l.stopCh)
		if l.cancelRenew != nil {
			l.cancelRenew()
		}
	})
	<-l.doneCh
}

// Close stops background renewal and releases the derived workCtx resources.
func (l *preBriefLease) Close() {
	if l == nil {
		return
	}
	l.Stop()
	l.cancelWork(nil)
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
			return ErrIdempotencyOwnershipLost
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

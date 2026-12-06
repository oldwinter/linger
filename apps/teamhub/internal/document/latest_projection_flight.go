package document

import (
	"context"
	"fmt"
	"time"
)

type latestProjectionFlight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	settled bool
	err     error
}

// Close cancels all in-flight latest-projection computations and waits for
// their goroutines to release database connections and advisory locks before
// returning. It is safe to call repeatedly or on a nil receiver.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.latestProjectionMu.Lock()
	s.latestProjectionClosed = true
	cancel := s.latestProjectionBaseCancel
	for key, flight := range s.latestProjectionFlights {
		if flight != nil && flight.cancel != nil {
			flight.cancel()
		}
		delete(s.latestProjectionFlights, key)
	}
	s.latestProjectionMu.Unlock()

	if cancel != nil {
		cancel()
	}
	s.latestProjectionWG.Wait()
}

func (s *Service) isLatestProjectionClosed() bool {
	s.latestProjectionMu.Lock()
	closed := s.latestProjectionClosed
	s.latestProjectionMu.Unlock()
	return closed
}

// A flight owns compute AND settlement. An object lock acquired after rendering
// cannot prevent competing consumers from loading and rendering the same state.
func (s *Service) ensureLatestProjection(ctx context.Context, tenantID string, candidate latestProjectionCandidate) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	key := tenantID + "\x00" + candidate.documentID + "\x00" + candidate.revisionID + "\x00" + candidate.representationFormat
	s.latestProjectionMu.Lock()
	if s.latestProjectionClosed {
		s.latestProjectionMu.Unlock()
		return false, context.Canceled
	}
	if s.latestProjectionBaseCtx == nil {
		s.latestProjectionBaseCtx, s.latestProjectionBaseCancel = context.WithCancel(context.Background())
	}
	if s.latestProjectionFlights == nil {
		s.latestProjectionFlights = make(map[string]*latestProjectionFlight)
	}
	flight := s.latestProjectionFlights[key]
	if flight == nil {
		sharedCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
		stopBaseCancel := context.AfterFunc(s.latestProjectionBaseCtx, cancel)
		flight = &latestProjectionFlight{done: make(chan struct{}), cancel: cancel}
		s.latestProjectionFlights[key] = flight
		s.latestProjectionWG.Add(1)
		materialize := s.materializeProjection
		if materialize == nil {
			materialize = s.materializeLatestProjection
		}
		go func() {
			defer s.latestProjectionWG.Done()
			defer cancel()
			defer stopBaseCancel()
			var (
				settled bool
				err     error
			)
			defer func() {
				if r := recover(); r != nil {
					settled = false
					err = fmt.Errorf("latest projection panic: %v", r)
				}
				s.latestProjectionMu.Lock()
				flight.settled, flight.err = settled, err
				if s.latestProjectionFlights[key] == flight {
					delete(s.latestProjectionFlights, key)
				}
				close(flight.done)
				s.latestProjectionMu.Unlock()
			}()
			settled, err = materialize(sharedCtx, tenantID, candidate)
		}()
	}
	flight.waiters++
	s.latestProjectionMu.Unlock()
	defer func() {
		s.latestProjectionMu.Lock()
		flight.waiters--
		if flight.waiters == 0 {
			if s.latestProjectionFlights[key] == flight {
				delete(s.latestProjectionFlights, key)
			}
			flight.cancel()
		}
		s.latestProjectionMu.Unlock()
	}()
	select {
	case <-ctx.Done():
		return false, ctx.Err()
	case <-flight.done:
		return flight.settled, flight.err
	}
}

func (s *Service) materializeLatestProjection(ctx context.Context, tenantID string, candidate latestProjectionCandidate) (bool, error) {
	var current bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM document_latest_projections
		WHERE tenant_id=$1 AND document_id=$2 AND revision_id=$3 AND representation_format=$4
	)`, tenantID, candidate.documentID, candidate.revisionID, candidate.representationFormat).Scan(&current); err != nil {
		return false, err
	}
	if current {
		return true, nil
	}
	projection, err := s.renderRevisionProjection(ctx, tenantID, candidate)
	if err != nil {
		return false, err
	}
	return s.storeAndSettleLatestProjection(ctx, tenantID, candidate, projection)
}

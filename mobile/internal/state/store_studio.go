package state

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// DefaultStudioRefreshDebounce coalesces rapid SSE run/decision/room bursts
// into a single GET /studio/snapshot request.
const DefaultStudioRefreshDebounce = 350 * time.Millisecond

func cloneStudioSnapshot(src *api.LiveStudioSnapshotResponse) *api.LiveStudioSnapshotResponse {
	if src == nil {
		return nil
	}
	cp := *src
	if src.QuotaResetAt != nil {
		ts := *src.QuotaResetAt
		cp.QuotaResetAt = &ts
	}
	if len(src.Agents) > 0 {
		cp.Agents = make([]api.LiveStudioAgentEntry, len(src.Agents))
		for i, a := range src.Agents {
			if a.QuotaResetAt != nil {
				ts := *a.QuotaResetAt
				a.QuotaResetAt = &ts
			}
			if a.UpdatedAt != nil {
				ts := *a.UpdatedAt
				a.UpdatedAt = &ts
			}
			cp.Agents[i] = a
		}
	} else if src.Agents != nil {
		cp.Agents = []api.LiveStudioAgentEntry{}
	}
	if len(src.HandoffEdges) > 0 {
		cp.HandoffEdges = make([]api.LiveStudioHandoffEdge, len(src.HandoffEdges))
		for i, e := range src.HandoffEdges {
			if e.OccurredAt != nil {
				ts := *e.OccurredAt
				e.OccurredAt = &ts
			}
			cp.HandoffEdges[i] = e
		}
	} else if src.HandoffEdges != nil {
		cp.HandoffEdges = []api.LiveStudioHandoffEdge{}
	}
	return &cp
}

func cloneStudioTimelapse(src *api.LiveStudioTimelapseResponse) *api.LiveStudioTimelapseResponse {
	if src == nil {
		return nil
	}
	cp := *src
	if src.Summary.LocalSavingsUSD != nil {
		val := *src.Summary.LocalSavingsUSD
		cp.Summary.LocalSavingsUSD = &val
	}
	if len(src.Events) > 0 {
		cp.Events = append([]api.LiveStudioTimelapseEvent(nil), src.Events...)
	} else if src.Events != nil {
		cp.Events = []api.LiveStudioTimelapseEvent{}
	}
	return &cp
}

// resetStudioStateLocked clears all host-bound studio snapshot, timelapse, and
// pending debounced SSE refresh timers. Caller must hold s.mu.
func (s *AppStore) resetStudioStateLocked() {
	if s.studioRefreshTimer != nil {
		s.studioRefreshTimer.Stop()
		s.studioRefreshTimer = nil
	}
	s.studioSnapshot = nil
	s.studioErr = ""
	s.studioLoading = false
	s.studioLastSyncedAt = time.Time{}
	s.studioTimelapse = nil
	s.studioTimelapseErr = ""
	s.studioTimelapseUnavailable = false
	s.studioTimelapseLoading = false
}

// RefreshStudioSnapshot fetches GET /v0/tenants/{tenantId}/studio/snapshot for
// the active connected host and publishes the updated snapshot to subscribers.
func (s *AppStore) RefreshStudioSnapshot(ctx context.Context) error {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, gen := session.Client, session.Generation
	tenantID := strings.TrimSpace(s.tenantID)
	if client == nil || tenantID == "" {
		s.studioLoading = false
		s.mu.Unlock()
		s.notify()
		return errors.New("state: no connected tenant for studio snapshot")
	}
	s.studioLoading = true
	s.mu.Unlock()
	s.notify()

	resp, err := client.GetLiveStudioSnapshot(ctx, tenantID)

	s.mu.Lock()
	if s.workspaceGen != gen || s.client != client {
		s.mu.Unlock()
		return context.Canceled
	}
	s.studioLoading = false
	if err != nil {
		s.studioErr = api.PresentError(err)
		s.mu.Unlock()
		s.notify()
		return err
	}
	s.studioSnapshot = cloneStudioSnapshot(&resp)
	s.studioErr = ""
	s.studioLastSyncedAt = time.Now().UTC()
	s.mu.Unlock()
	s.notify()
	return nil
}

// RefreshStudioTimelapse fetches GET /v0/tenants/{tenantId}/studio/timelapse.
// By default unredact is false (requests redact=true). Timelapse payloads are
// kept strictly in memory and are NEVER persisted to the local SQLite cache.
func (s *AppStore) RefreshStudioTimelapse(ctx context.Context, unredact bool) error {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, gen := session.Client, session.Generation
	tenantID := strings.TrimSpace(s.tenantID)
	if client == nil || tenantID == "" {
		s.studioTimelapseLoading = false
		s.mu.Unlock()
		s.notify()
		return errors.New("state: no connected tenant for studio timelapse")
	}
	s.studioTimelapseLoading = true
	s.studioTimelapseErr = ""
	s.mu.Unlock()
	s.notify()

	resp, err := client.GetLiveStudioTimelapse(ctx, tenantID, api.LiveStudioTimelapseOptions{
		Unredact: unredact,
	})

	s.mu.Lock()
	if s.workspaceGen != gen || s.client != client {
		s.mu.Unlock()
		return context.Canceled
	}
	s.studioTimelapseLoading = false
	if err != nil {
		if errors.Is(err, api.ErrStudioTimelapseUnavailable) {
			s.studioTimelapseUnavailable = true
			s.studioTimelapse = nil
			s.studioTimelapseErr = ""
		} else {
			s.studioTimelapseErr = api.PresentError(err)
		}
		s.mu.Unlock()
		s.notify()
		return err
	}
	s.studioTimelapse = cloneStudioTimelapse(&resp)
	s.studioTimelapseUnavailable = false
	s.studioTimelapseErr = ""
	s.mu.Unlock()
	s.notify()
	return nil
}

// ScheduleStudioSnapshotRefresh schedules a debounced RefreshStudioSnapshot on
// the active connection session when SSE delivers run, decision, or room updates.
func (s *AppStore) ScheduleStudioSnapshotRefresh() {
	s.mu.Lock()
	session := s.outboxSessionLocked()
	if session.Client == nil || strings.TrimSpace(s.tenantID) == "" || s.connSessionCtx == nil {
		s.mu.Unlock()
		return
	}
	gen := s.workspaceGen
	sessCtx := context.WithValue(s.connSessionCtx, workspaceContextKey{}, session)
	delay := s.studioRefreshDebounce
	if delay <= 0 {
		delay = DefaultStudioRefreshDebounce
	}
	if s.studioRefreshTimer != nil {
		s.studioRefreshTimer.Reset(delay)
		s.mu.Unlock()
		return
	}
	s.studioRefreshTimer = time.AfterFunc(delay, func() {
		s.mu.Lock()
		if s.workspaceGen != gen || s.client == nil {
			s.mu.Unlock()
			return
		}
		s.studioRefreshTimer = nil
		s.mu.Unlock()

		ctx, cancel := context.WithTimeout(sessCtx, 8*time.Second)
		defer cancel()
		_ = s.RefreshStudioSnapshot(ctx)
	})
	s.mu.Unlock()
}

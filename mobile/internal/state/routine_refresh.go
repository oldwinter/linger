package state

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// nil refreshes all Rooms. An empty set reconciles only membership changes.
type routineRooms map[string]bool

func (s *AppStore) scheduleCoalescedRefresh(ctx context.Context, gen uint64) {
	s.scheduleRefresh(ctx, gen, nil)
}

func (s *AppStore) scheduleRefresh(ctx context.Context, gen uint64, targets routineRooms) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.connGen != gen {
		return
	}
	if s.refreshRunning {
		// Merge overlapping hints. A reconnect must dominate narrower pending work.
		if !s.refreshPending || targets == nil {
			s.pendingRoutines = targets
		} else if s.pendingRoutines != nil {
			maps.Copy(s.pendingRoutines, targets)
		}
		s.refreshPending = true
		return
	}
	s.refreshRunning = true
	s.beginBackgroundDrainLocked()
	s.bgWG.Go(func() {
		defer s.endBackgroundDrain()
		for {
			if ctx.Err() == nil {
				// Wait for any active reachability recheck to complete (even across
				// an account switch) so this full refresh never races with it.
				s.waitRecheck(ctx)
				if session, err := s.refreshHost(ctx, targets, nil, true); err == nil && targets == nil && session.Verified {
					s.drainOutboxesForSession(ctx, session)
				}
			}
			s.mu.Lock()
			if s.connGen != gen {
				s.mu.Unlock()
				return
			}
			if !s.refreshPending || ctx.Err() != nil {
				s.refreshRunning = false
				s.refreshPending = false
				s.mu.Unlock()
				return
			}
			targets = s.pendingRoutines
			s.pendingRoutines = nil
			s.refreshPending = false
			s.mu.Unlock()
		}
	})
}

// Each connection owns a separate lock. A slow request on a previous host
// cannot block the next host or publish into its cache.
type routineSession struct {
	mu     sync.Mutex
	tenant string
	pages  cache.RoutinePages
	retry  map[string]*api.APIError
}

func (s *AppStore) routineSessionFor(client *api.Client) (*routineSession, *cache.Store) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if client == nil || client != s.client {
		return nil, nil
	}
	return s.routineSession, s.cacheStore
}

// RefreshRoutines is used for an explicit pull-to-refresh in Work.
func (s *AppStore) RefreshRoutines(ctx context.Context) error {
	s.mu.RLock()
	v := sessionFor(ctx, s.outboxSessionLocked())
	client, tenant, rooms := v.Client, v.TenantID, slices.Clone(s.rooms)
	s.mu.RUnlock()
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	if len(rooms) == 0 && tenant != "" {
		page, err := client.ListRooms(ctx, tenant, 50, "")
		if err != nil && !routineAccessLost(err) {
			return err
		}
		complete := !page.Page.HasMore && (page.Page.NextCursor == nil || *page.Page.NextCursor == "")
		return s.refreshRoutines(ctx, client, tenant, page.Items, nil, complete)
	}
	return s.refreshRoutines(ctx, client, tenant, rooms, nil, false)
}

// RoomRoutines uses the source Room, which can differ from a shared routine's
// canonical RoomID. A filtered read must obey the same revocations as a full one.
func (s *AppStore) RoomRoutines(ctx context.Context, client *api.Client, room string, online bool) ([]api.Routine, bool, error) {
	v := s.SessionFor(ctx)
	if !online && v.Scope != "" && client == nil {
		s.mu.RLock()
		session := s.routineSession
		current := s.workspaceGen == v.Generation
		s.mu.RUnlock()
		if !current || session == nil {
			return nil, false, context.Canceled
		}
		session.mu.Lock()
		defer session.mu.Unlock()
		return slices.Clone(session.pages[room]), true, nil
	}
	if v.Client != client {
		return nil, false, context.Canceled
	}
	session, cs := s.routineSessionFor(client)
	if session == nil {
		return nil, false, context.Canceled
	}
	if !online {
		session.mu.Lock()
		items := slices.Clone(session.pages[room])
		session.mu.Unlock()
		return items, true, nil
	}
	leaveDefer := s.enterDeferHostIO()
	defer leaveDefer()
	session.mu.Lock()
	defer session.mu.Unlock()
	result := session.fetch(ctx, client, room)
	session.apply(result)
	if err := s.publishRoutines(ctx, client, session, cs); err != nil {
		return nil, false, err
	}
	items := slices.Clone(session.pages[room])
	if result.err != nil && len(items) == 0 {
		return nil, false, result.err
	}
	return items, result.err != nil, nil
}

func (s *AppStore) refreshRoutines(ctx context.Context, client *api.Client, tenant string, rooms []api.RoomListItem, targets routineRooms, complete bool) error {
	if s.SessionFor(ctx).Client != client {
		return context.Canceled
	}
	session, cs := s.routineSessionFor(client)
	if session == nil {
		return context.Canceled
	}
	leaveDefer := s.enterDeferHostIO()
	defer leaveDefer()
	session.mu.Lock()
	defer session.mu.Unlock()
	switched := session.tenant != tenant
	if switched || session.pages == nil {
		pages := cache.RoutinePages{}
		if cs != nil {
			var err error
			pages, err = cs.RoutinePages(ctx, tenant)
			if err != nil {
				return err
			}
		}
		session.tenant, session.pages, session.retry = tenant, pages, nil
		targets = nil
	}
	seen := routineRooms{}
	var selected []string
	for _, rm := range rooms {
		if strings.TrimSpace(rm.ID) == "" || rm.Kind == "thread" || seen[rm.ID] || (rm.TenantID != "" && rm.TenantID != tenant) {
			continue
		}
		seen[rm.ID] = true
		if _, known := session.pages[rm.ID]; !known || targets == nil || targets[rm.ID] {
			selected = append(selected, rm.ID)
		}
	}
	// A partial directory cannot prove membership or revocation beyond
	// its first page. Full refreshes must also revalidate every off-page
	// source that still contributes data, even if it has no SSE cursor.
	var removed []string
	for room, items := range session.pages {
		if seen[room] {
			continue
		}
		if complete {
			removed = append(removed, room)
		} else if targets[room] || (targets == nil && len(items) != 0) {
			selected = append(selected, room)
		}
	}
	if !switched && len(removed) == 0 && len(selected) == 0 {
		return nil
	}
	results := fetchAllRoomRoutines(ctx, selected, func(room string) routineResult {
		// A replayed hint that arrived before this GET is covered by it.
		// Hints arriving after the GET starts remain queued for a second read.
		s.mu.Lock()
		if s.client == client {
			delete(s.pendingRoutines, room)
		}
		s.mu.Unlock()
		return session.fetch(ctx, client, room)
	})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	for _, room := range removed {
		delete(session.pages, room)
		delete(session.retry, room)
	}
	for _, result := range results {
		session.apply(result)
	}
	return s.publishRoutines(ctx, client, session, cs)
}

func (s *AppStore) publishRoutines(ctx context.Context, client *api.Client, session *routineSession, cs *cache.Store) error {
	// Sanitize every routine before updating cached in-memory pages or SQLite
	// so raw owner webhook IDs (`wh_...`) and secret-shaped cadence tokens are
	// never persisted to disk or leaked through cached list snapshots.
	session.pages = cache.SanitizeRoutinePagesForCache(session.pages)
	visible := session.pages.Visible()
	s.mu.Lock()
	if sessionFor(context.WithoutCancel(ctx), s.outboxSessionLocked()).Client != client || s.routineSession != session || s.cacheStore != cs {
		s.mu.Unlock()
		return context.Canceled
	}
	s.mu.Unlock()
	var syncErr error
	if cs != nil {
		// Persist to SQLite before publishing s.routines so a reader observing
		// the updated snapshot (or shutting down immediately after) sees the
		// durable cache in sync, and a committed deletion is never lost if the
		// caller leaves the screen.
		syncErr = cs.SyncRoutines(context.WithoutCancel(ctx), session.tenant, session.pages, visible)
	}
	s.mu.Lock()
	if sessionFor(context.WithoutCancel(ctx), s.outboxSessionLocked()).Client != client || s.routineSession != session || s.cacheStore != cs {
		s.mu.Unlock()
		return context.Canceled
	}
	s.routines = visible
	s.mu.Unlock()
	return syncErr
}

// FetchRoutineForEdit performs a fresh live owner fetch for one routine before
// opening the edit form, bypassing sanitized SQLite caches. The live response
// is returned transiently in memory without mutating the cached list state, so
// a slow read can never roll back a newer revision or revive a deleted routine.
func (s *AppStore) FetchRoutineForEdit(ctx context.Context, client *api.Client, roomID, routineID string) (api.Routine, bool, error) {
	if client == nil {
		return api.Routine{}, false, errors.New(i18n.T("state.err.not_connected"))
	}
	items, err := client.ListRoomRoutines(ctx, roomID)
	if err != nil {
		return api.Routine{}, false, err
	}
	for _, rt := range items {
		if rt.ID == routineID {
			return rt, true, nil
		}
	}
	return api.Routine{}, false, nil
}

// ApplyRoutineChange reconciles a successful write even on legacy hosts
// without invalidation events. Delete every alias of a locally deleted ID.
func (s *AppStore) ApplyRoutineChange(ctx context.Context, client *api.Client, id string, updated *api.Routine) {
	if s.SessionFor(context.WithoutCancel(ctx)).Client != client {
		return
	}
	session, cs := s.routineSessionFor(client)
	if session == nil {
		return
	}
	var publishErr error
	func() {
		session.mu.Lock()
		defer session.mu.Unlock()
		found := false
		for room, rows := range session.pages {
			if updated == nil {
				session.pages[room] = slices.DeleteFunc(rows, func(rt api.Routine) bool { return rt.ID == id })
				continue
			}
			for i := range rows {
				if rows[i].ID == id {
					rows[i] = *updated
					found = true
				}
			}
		}
		if updated != nil && !found {
			if session.pages == nil {
				session.pages = cache.RoutinePages{}
			}
			session.pages[updated.RoomID] = append(session.pages[updated.RoomID], *updated)
		}
		publishErr = s.publishRoutines(ctx, client, session, cs)
	}()
	if publishErr != nil && !errors.Is(publishErr, context.Canceled) {
		s.SetTransientError(api.PresentError(publishErr))
	}
}

type routineResult struct {
	room  string
	items []api.Routine
	err   error
}

func (session *routineSession) fetch(ctx context.Context, client *api.Client, room string) routineResult {
	if retry := session.retry[room]; retry != nil && time.Now().Before(retry.RetryAfter) {
		return routineResult{room: room, err: retry}
	}
	items, err := client.ListRoomRoutines(ctx, room)
	return routineResult{room: room, items: items, err: err}
}

func (session *routineSession) apply(r routineResult) {
	delete(session.retry, r.room)
	if session.pages == nil {
		session.pages = cache.RoutinePages{}
	}
	if r.err == nil {
		session.pages[r.room] = r.items
		return
	}
	if routineAccessLost(r.err) {
		session.pages[r.room] = nil
		return
	}
	var e *api.APIError
	if errors.As(r.err, &e) && (e.StatusCode == http.StatusTooManyRequests || e.StatusCode == http.StatusServiceUnavailable) && !e.RetryAfter.IsZero() {
		if session.retry == nil {
			session.retry = make(map[string]*api.APIError)
		}
		// Match TeamHub reminder polling's one-hour cap. An extreme delta or
		// HTTP date must not disable a Room for the rest of this session.
		if limit := time.Now().Add(time.Hour); e.RetryAfter.After(limit) {
			bounded := *e
			bounded.RetryAfter = limit
			e = &bounded
		}
		session.retry[r.room] = e
	}
	// Transient failures leave the last successful list intact. An unseen room
	// is retried on the next targeted or full refresh, not every unrelated event.
	if _, known := session.pages[r.room]; !known {
		session.pages[r.room] = nil
	}
}

func routineAccessLost(err error) bool {
	var e *api.APIError
	if !errors.As(err, &e) {
		return false
	}
	switch e.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone:
		return true
	}
	return false
}

func fetchAllRoomRoutines(ctx context.Context, rooms []string, fetch func(string) routineResult) []routineResult {
	const maxConcurrent = 4
	results := make([]routineResult, len(rooms))
	sem := make(chan struct{}, maxConcurrent)
	var wg sync.WaitGroup
	for i, room := range rooms {
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			wg.Wait()
			return nil
		}
		wg.Go(func() {
			defer func() { <-sem }()
			results[i] = fetch(room)
		})
	}
	wg.Wait()
	return results
}

func (s *AppStore) matchesRoutineTenant(tenant string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return tenant == "" || tenant == s.tenantID
}

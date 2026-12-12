package state

import (
	"context"
	"errors"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// nil refreshes every room. An empty set leaves the routine snapshot untouched.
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
	go func() {
		for {
			if ctx.Err() == nil {
				_ = s.refreshActiveHost(ctx, targets)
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
	}()
}

// RefreshRoutines is used for an explicit pull-to-refresh in Work.
func (s *AppStore) RefreshRoutines(ctx context.Context) error {
	s.mu.RLock()
	client, tenant, rooms := s.client, s.tenantID, slices.Clone(s.rooms)
	s.mu.RUnlock()
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	if len(rooms) == 0 && tenant != "" {
		page, err := client.ListRooms(ctx, tenant, 50, "")
		if err != nil {
			return err
		}
		rooms = page.Items
	}
	s.refreshRoutines(ctx, client, rooms, nil)
	return ctx.Err()
}

func (s *AppStore) refreshRoutines(ctx context.Context, client *api.Client, rooms []api.RoomListItem, targets routineRooms) {
	s.routineMu.Lock()
	defer s.routineMu.Unlock()
	s.mu.RLock()
	prev := slices.Clone(s.routines)
	current := s.client == client
	s.mu.RUnlock()
	if !current || ctx.Err() != nil {
		return
	}
	var retained []api.Routine
	if targets != nil {
		rooms = slices.DeleteFunc(slices.Clone(rooms), func(r api.RoomListItem) bool { return !targets[r.ID] })
		for _, rt := range prev {
			if !targets[rt.RoomID] {
				retained = append(retained, rt)
			}
		}
	}
	loaded := fetchAllRoomRoutines(ctx, client, rooms, prev)
	s.mu.Lock()
	if s.client != client || ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	s.routines = mergeRoutines(loaded, retained)
	cs := s.cacheStore
	s.mu.Unlock()
	if cs != nil {
		_ = cs.UpsertRoutines(ctx, loaded)
	}
}

// ApplyRoutineChange keeps subsequent passive Work reads consistent with a
// successful local mutation, even on hosts that don't publish routine events.
func (s *AppStore) ApplyRoutineChange(ctx context.Context, client *api.Client, id string, updated *api.Routine) {
	s.routineMu.Lock()
	defer s.routineMu.Unlock()
	s.mu.Lock()
	if s.client != client {
		s.mu.Unlock()
		return
	}
	s.routines = slices.DeleteFunc(s.routines, func(r api.Routine) bool { return r.ID == id })
	if updated != nil {
		s.routines = mergeRoutines([]api.Routine{*updated}, s.routines)
	}
	cs := s.cacheStore
	s.mu.Unlock()
	if cs != nil {
		if updated != nil {
			_ = cs.UpsertRoutines(ctx, []api.Routine{*updated})
		} else {
			_ = cs.DeleteRoutine(ctx, id)
		}
	}
}

func fetchAllRoomRoutines(ctx context.Context, client *api.Client, rooms []api.RoomListItem, previous []api.Routine) []api.Routine {
	if client == nil || len(rooms) == 0 {
		return nil
	}
	const maxConcurrent = 4
	sem := make(chan struct{}, maxConcurrent)
	results := make([][]api.Routine, len(rooms))
	requested := map[string]bool{}
	var wg sync.WaitGroup
	for i, rm := range rooms {
		if strings.TrimSpace(rm.ID) == "" || rm.Kind == "thread" || requested[rm.ID] {
			continue
		}
		requested[rm.ID] = true
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			wg.Wait()
			return nil
		}
		wg.Add(1)
		go func(idx int, roomID string) {
			defer wg.Done()
			defer func() { <-sem }()
			rts, err := client.ListRoomRoutines(ctx, roomID)
			if err != nil {
				var apiErr *api.APIError
				if errors.As(err, &apiErr) && apiErr.StatusCode >= 400 && apiErr.StatusCode < 500 {
					return
				}
				// A transient room failure should not erase the last successful snapshot.
				for _, rt := range previous {
					if rt.RoomID == roomID {
						results[idx] = append(results[idx], rt)
					}
				}
				return
			}
			results[idx] = rts
		}(i, rm.ID)
	}
	wg.Wait()

	return mergeRoutines(results...)
}

func mergeRoutines(groups ...[]api.Routine) []api.Routine {
	seen := make(map[string]struct{})
	var all []api.Routine
	for _, res := range groups {
		for _, rt := range res {
			if rt.ID != "" {
				if _, ok := seen[rt.ID]; ok {
					continue
				}
				seen[rt.ID] = struct{}{}
			}
			all = append(all, rt)
		}
	}
	sort.SliceStable(all, func(i, j int) bool {
		if !all[i].UpdatedAt.Equal(all[j].UpdatedAt) {
			return all[i].UpdatedAt.After(all[j].UpdatedAt)
		}
		return all[i].ID < all[j].ID
	})
	return all
}

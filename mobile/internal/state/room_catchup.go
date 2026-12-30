package state

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/realtime"
)

const (
	defaultRoomCatchupRetryBaseDelay = 250 * time.Millisecond
	maxRoomCatchupRetryDelay         = 8 * time.Second
	maxRoomCatchupRetries            = 6
)

// Protected by AppStore.mu. Only the latest messages page advances applied.
// Neither a list watermark nor a delivered event includes the message bodies.
type roomBodySync struct {
	current    string
	applied    map[string]int64
	pending    map[string]int64
	retries    map[string]int
	deferred   map[string]bool
	retryTimer *time.Timer
	retryGen   uint64
	running    bool
}

func (b *roomBodySync) stopRetryTimer() {
	if b.retryTimer != nil {
		b.retryTimer.Stop()
		b.retryTimer = nil
	}
	b.retryGen++
}

func (s *AppStore) setRoomPaginationLocked(id string, page api.PageMeta) {
	s.roomHasMore[id] = page.HasMore
	s.roomNextCursor[id] = ""
	if page.NextCursor != nil {
		s.roomNextCursor[id] = *page.NextCursor
	}
}

// Fetching history must not acknowledge messages newer than the loaded window.
func (s *AppStore) prependRoomHistoryLocked(id string, page api.MessagePage) []api.Message {
	visible := s.filterMessagesAgainstTombstonesLocked(id, page.Items)
	existing := s.filterMessagesAgainstTombstonesLocked(id, s.roomMessages[id])
	seen := make(map[string]bool, len(existing))
	for _, m := range existing {
		seen[m.ID] = true
	}
	merged := make([]api.Message, 0, len(visible)+len(existing))
	for _, m := range visible {
		if !seen[m.ID] {
			merged = append(merged, m)
		}
	}
	s.roomMessages[id] = append(merged, existing...)
	s.setRoomPaginationLocked(id, page.Page)
	return visible
}

func (s *AppStore) applyRoomBodyLocked(id string, page api.MessagePage, keepHistory bool) (bool, []string, []string, []api.Message) {
	b := &s.roomBodies
	if page.SnapshotRoomSeq < b.applied[id] {
		return false, nil, nil, nil
	}
	confirmedRetracted, inferredRetracted := s.detectRetractedInPageLocked(id, page)
	for _, rid := range confirmedRetracted {
		s.recordRetractedIDLocked(id, rid)
	}
	for _, rid := range inferredRetracted {
		s.recordInferredRetractedIDLocked(id, rid, page.SnapshotRoomSeq)
	}
	visible := s.filterPageMessagesLocked(id, page)

	// Retain already paged-in history and its older-page cursor when a
	// background refresh overlaps the loaded window.
	var history []api.Message
	if keepHistory && page.Page.HasMore && len(visible) > 0 && visible[0].RoomSeq != nil {
		for _, msg := range s.filterMessagesAgainstTombstonesLocked(id, s.roomMessages[id]) {
			if msg.RoomSeq == nil || *msg.RoomSeq >= *visible[0].RoomSeq {
				break
			}
			history = append(history, msg)
		}
	}
	if len(history) == 0 {
		s.setRoomPaginationLocked(id, page.Page)
	}
	if b.applied == nil {
		b.applied = make(map[string]int64)
	}
	b.applied[id] = page.SnapshotRoomSeq
	// Cache writes continue to use visible items outside the lock.
	s.roomMessages[id] = append(history, visible...)
	for i := range s.rooms {
		if s.rooms[i].ID != id {
			continue
		}
		tombstones := s.retractedSetForRoomLocked(id)
		cur := s.rooms[i].LatestMessage
		curInvalid := cur == nil ||
			isRetractedMessageKind(cur.MessageKind) ||
			tombstones[strings.TrimSpace(cur.ID)]
		if len(s.roomMessages[id]) > 0 {
			candidate := s.latestCleanRoomMessageSummaryLocked(id, tombstones)
			if curInvalid {
				s.rooms[i].LatestMessage = candidate
			} else if candidate != nil && candidate.RoomSeq >= cur.RoomSeq {
				s.rooms[i].LatestMessage = candidate
			}
		} else if cur != nil && curInvalid {
			s.rooms[i].LatestMessage = nil
		}
		break
	}
	return true, confirmedRetracted, inferredRetracted, visible
}

// Fetch only as far back as the last applied snapshot. Pages are oldest
// first and their cursor points at the next older page. Keep the watermark
// from the first response even if more messages arrive while paging.
func readRoomGap(ctx context.Context, client *api.Client, id string, applied int64, loaded bool) (api.MessagePage, error) {
	page, err := client.ListMessages(ctx, id, 50, "")
	if err != nil || !loaded {
		return page, err
	}
	var pages [][]api.Message
	for page.Page.HasMore && len(page.Items) > 0 {
		first := page.Items[0].RoomSeq
		if first == nil || *first <= applied+1 || page.Page.NextCursor == nil || *page.Page.NextCursor == "" {
			break
		}
		older, err := client.ListMessages(ctx, id, 50, *page.Page.NextCursor)
		if err != nil {
			return api.MessagePage{}, err
		}
		if len(older.Items) == 0 || older.Items[0].RoomSeq == nil || *older.Items[0].RoomSeq >= *first {
			return api.MessagePage{}, errors.New("room catch-up cursor did not advance")
		}
		pages = append(pages, page.Items)
		page.Items, page.Page = older.Items, older.Page
	}
	if len(pages) > 0 {
		pages = append(pages, page.Items)
		slices.Reverse(pages)
		page.Items = slices.Concat(pages...)
	}
	return page, nil
}

// An empty hint reconciles the open room after a reconnect or lost hints.
func (s *AppStore) catchUpCurrentRoom(ctx context.Context, gen uint64, hint realtime.ResourceInvalidation) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := s.roomBodies.current
	if id == "" || (hint.ID != "" && hint.ID != id) || (hint.TenantID != "" && s.tenantID != "" && hint.TenantID != s.tenantID) {
		return
	}
	s.queueRoomBodyLocked(ctx, gen, id, hint.RoomSeq)
}

func mergePendingRoomSeq(pending map[string]int64, id string, seq int64) {
	if prev, ok := pending[id]; !ok || seq == 0 || (prev > 0 && seq > prev) {
		pending[id] = seq
	}
}

// One reader per stream, with at most one pending target per room. Coalesce
// live events and hints, including a higher sequence arriving during a read.
func (s *AppStore) queueRoomBodyLocked(ctx context.Context, gen uint64, id string, seq int64) {
	b := &s.roomBodies
	if s.connGen != gen || ctx.Err() != nil || (seq > 0 && seq <= b.applied[id]) {
		return
	}
	if b.pending == nil {
		b.pending = make(map[string]int64)
	}
	// A hint without a sequence requires a read even when a numbered
	// hint in the same burst is covered by the in-flight response.
	mergePendingRoomSeq(b.pending, id, seq)
	if b.deferred != nil {
		delete(b.deferred, id)
	}
	if !b.running {
		b.running = true
		s.bgWG.Go(func() { s.readRoomBodies(ctx, gen) })
	}
}

func (s *AppStore) scheduleRoomCatchupRetryLocked(ctx context.Context, gen uint64, workspaceGen uint64, attempt int) {
	b := &s.roomBodies
	if b.retryTimer != nil || s.connGen != gen || s.workspaceGen != workspaceGen || ctx.Err() != nil {
		return
	}
	base := s.roomCatchupRetryBaseDelay
	if base <= 0 {
		base = defaultRoomCatchupRetryBaseDelay
	}
	delay := base
	for i := 1; i < attempt && delay < maxRoomCatchupRetryDelay; i++ {
		delay *= 2
		if delay > maxRoomCatchupRetryDelay {
			delay = maxRoomCatchupRetryDelay
		}
	}
	b.retryGen++
	myRetryGen := b.retryGen
	b.retryTimer = time.AfterFunc(delay, func() {
		s.mu.Lock()
		if s.connGen != gen || s.workspaceGen != workspaceGen || ctx.Err() != nil || s.roomBodies.retryGen != myRetryGen {
			s.mu.Unlock()
			return
		}
		s.roomBodies.retryTimer = nil
		clear(s.roomBodies.deferred)
		if len(s.roomBodies.pending) > 0 && !s.roomBodies.running {
			s.roomBodies.running = true
			s.bgWG.Go(func() { s.readRoomBodies(ctx, gen) })
		}
		s.mu.Unlock()
	})
}

func (s *AppStore) readRoomBodies(ctx context.Context, gen uint64) {
	for {
		s.mu.Lock()
		if s.connGen != gen {
			s.mu.Unlock()
			return
		}
		b := &s.roomBodies
		if len(b.pending) == 0 || ctx.Err() != nil {
			b.running = false
			s.mu.Unlock()
			return
		}
		id := ""
		if b.current != "" {
			if _, ok := b.pending[b.current]; ok && !b.deferred[b.current] {
				id = b.current
			}
		}
		if id == "" {
			for cand := range b.pending {
				if !b.deferred[cand] {
					id = cand
					break
				}
			}
		}
		if id == "" {
			// All remaining targets are backed off awaiting retryTimer.
			b.running = false
			s.mu.Unlock()
			return
		}
		seq := b.pending[id]
		delete(b.pending, id)
		applied, loaded := b.applied[id]
		session := s.outboxSessionLocked()
		client := session.Client
		s.mu.Unlock()
		if client == nil || (seq > 0 && seq <= applied) {
			continue
		}
		page, err := readRoomGap(ctx, client, id, applied, loaded)
		if err != nil {
			s.mu.Lock()
			if s.connGen == gen && session.Generation == s.workspaceGen && ctx.Err() == nil {
				if b.pending == nil {
					b.pending = make(map[string]int64)
				}
				if b.retries == nil {
					b.retries = make(map[string]int)
				}
				if b.deferred == nil {
					b.deferred = make(map[string]bool)
				}
				b.retries[id]++
				if b.retries[id] <= maxRoomCatchupRetries {
					mergePendingRoomSeq(b.pending, id, seq)
					b.deferred[id] = true
					s.scheduleRoomCatchupRetryLocked(ctx, gen, session.Generation, b.retries[id])
				} else {
					delete(b.retries, id)
				}
			}
			s.mu.Unlock()
			continue
		}
		runs, _ := client.ListRoomRunStatuses(ctx, id)

		s.mu.Lock()
		if s.connGen != gen || session.Generation != s.workspaceGen || ctx.Err() != nil {
			s.mu.Unlock()
			continue
		}
		delete(b.retries, id)
		delete(b.deferred, id)
		bodyApplied, confirmedRetracted, inferredRetracted, visibleItems := s.applyRoomBodyLocked(id, page, loaded)
		if !bodyApplied {
			s.mu.Unlock()
			continue
		}
		if len(runs) > 0 {
			s.mergeRoomRunsLocked(id, runs)
		}
		s.rebuildPendingDecisionsLocked()
		cs := session.Cache
		s.mu.Unlock()
		if cs != nil && len(visibleItems) > 0 {
			_ = s.writeRoomMessagesToCache(ctx, session, cs, id, visibleItems)
		}
		if len(confirmedRetracted) > 0 || len(inferredRetracted) > 0 {
			s.applyPageRetractionsForSession(s.closeContext(), session, id, confirmedRetracted, inferredRetracted, page.SnapshotRoomSeq, true)
		}
		s.notify()
	}
}

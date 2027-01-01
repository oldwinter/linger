package state

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

const maxExhaustedOutboxItems = 512

var errOutboxExhausted = errors.New("state: outbox item exhausted")

type pendingScrubEmbed struct {
	scrubCtx context.Context
	msgs     []api.Message
}

type pendingScrubEffects struct {
	needsNotify  bool
	cacheMutated bool
	surviving    []api.Message
	scrubCtx     context.Context
}

// outboxRuntimeState groups workspace-scoped outbox exhaustion fences,
// monotonic per-item attempt floors, independent monotonic ticket ordering for
// aggregate and per-kind cache counts, write-ahead in-flight retraction scrubs,
// and in-RAM per-scope pending cache scrubs that survive biometric lock/unlock
// and workspace resets without any external JSON files. All map/counter
// fields are guarded by s.mu (except cacheStatsTicketGen which is atomic).
type outboxRuntimeState struct {
	exhaustedOutboxItems           map[int64]error
	exhaustedOutboxOrder           []int64
	outboxMinAttempts              map[int64]int
	cacheStatsTicketGen            atomic.Uint64
	cacheStatsAppliedTicket        uint64
	quickAskCountAppliedTicket     uint64
	edgeHandoffCountAppliedTicket  uint64
	pendingCacheScrubConfirmed     map[string]map[string]bool
	inFlightCacheScrubs            map[string]map[string]int
	inFlightCacheScrubConfirmed    map[string]map[string]int
	workspacePendingCacheScrubs    map[string]map[string]map[string]bool
	workspacePendingScrubConfirmed map[string]map[string]map[string]bool
	draftHydrationDeferred         bool
	testBeforeHydrateReconcile     func()
}

// cacheStatsGuard snapshots workspace ownership, generation counters, and a
// strictly monotonic read-start ticket before an unlocked cs.Stats(ctx) or
// kind-count query. Independent applied-ticket watermarks for aggregate stats,
// Quick Ask counts, and Edge Handoff counts linearize concurrent refreshes
// without cross-kind suppression or false rejections.
type cacheStatsGuard struct {
	scope      string
	tenantID   string
	cs         *cache.Store
	gen        uint64
	connGen    uint64
	offlineGen uint64
	ticket     uint64
}

func (s *AppStore) snapshotCacheStatsGuardLocked(cs *cache.Store) cacheStatsGuard {
	return cacheStatsGuard{
		scope:      s.workspaceScope,
		tenantID:   s.tenantID,
		cs:         cs,
		gen:        s.workspaceGen,
		connGen:    s.connGen,
		offlineGen: s.offlineGen,
		ticket:     s.cacheStatsTicketGen.Add(1),
	}
}

func (s *AppStore) isStatsGenerationCurrentLocked(g cacheStatsGuard) bool {
	if !s.sameWorkspaceCacheLocked(g.scope, g.tenantID, g.cs, g.gen) {
		return false
	}
	return s.workspaceGen == g.gen &&
		s.connGen == g.connGen &&
		s.offlineGen == g.offlineGen
}

func (s *AppStore) isCacheStatsGuardCurrentLocked(g cacheStatsGuard) bool {
	return s.isStatsGenerationCurrentLocked(g) && g.ticket > s.cacheStatsAppliedTicket
}

func (s *AppStore) applyCacheStatsIfCurrentLocked(g cacheStatsGuard, stats cache.CacheStats) bool {
	if !s.isCacheStatsGuardCurrentLocked(g) {
		return false
	}
	s.cacheStats = stats
	s.cacheStatsAppliedTicket = g.ticket
	return true
}

func (s *AppStore) applyQuickAskCountIfCurrentLocked(g cacheStatsGuard, count int) bool {
	if !s.isStatsGenerationCurrentLocked(g) || g.ticket <= s.quickAskCountAppliedTicket {
		return false
	}
	s.pendingQuickAsks = count
	s.quickAskCountAppliedTicket = g.ticket
	return true
}

func (s *AppStore) applyEdgeHandoffCountIfCurrentLocked(g cacheStatsGuard, count int) bool {
	if !s.isStatsGenerationCurrentLocked(g) || g.ticket <= s.edgeHandoffCountAppliedTicket {
		return false
	}
	s.pendingHandoffs = count
	s.edgeHandoffCountAppliedTicket = g.ticket
	return true
}

// outboxAttemptAccountedError marks a preflight/send failure whose SQLite
// attempt increment, exhaustion fence, or MaxOutboxAttempts ACK-deletion was
// already recorded under outboxMu.Lock() before releasing messageDrainMu.
type outboxAttemptAccountedError struct {
	err          error
	continueNext bool
}

func (e outboxAttemptAccountedError) Error() string { return e.err.Error() }
func (e outboxAttemptAccountedError) Unwrap() error { return e.err }

func (s *AppStore) recordCommittedOutboxItem(session OutboxSession, itemID int64) bool {
	if itemID <= 0 {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation) {
		return false
	}
	if s.committedOutboxItems == nil {
		s.committedOutboxItems = map[int64]struct{}{}
	}
	if _, exists := s.committedOutboxItems[itemID]; exists {
		return true
	}
	s.committedOutboxItems[itemID] = struct{}{}
	s.committedOutboxOrder = append(s.committedOutboxOrder, itemID)
	for len(s.committedOutboxItems) > maxCommittedOutboxItems && len(s.committedOutboxOrder) > 0 {
		oldest := s.committedOutboxOrder[0]
		s.committedOutboxOrder = s.committedOutboxOrder[1:]
		delete(s.committedOutboxItems, oldest)
	}
	if len(s.committedOutboxOrder) > maxCommittedOutboxItems*2 {
		compacted := make([]int64, 0, len(s.committedOutboxItems))
		for _, id := range s.committedOutboxOrder {
			if _, ok := s.committedOutboxItems[id]; ok {
				compacted = append(compacted, id)
			}
		}
		s.committedOutboxOrder = compacted
	}
	return true
}

func (s *AppStore) hasCommittedOutboxItem(itemID int64) bool {
	if itemID <= 0 {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.committedOutboxItems[itemID]
	return ok
}

func (s *AppStore) clearCommittedOutboxItem(itemID int64) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	delete(s.committedOutboxItems, itemID)
	if len(s.committedOutboxItems) == 0 {
		s.committedOutboxOrder = nil
	}
	s.mu.Unlock()
}

func (s *AppStore) recordExhaustedOutboxItemLocked(itemID int64, cause error) {
	if itemID <= 0 {
		return
	}
	if cause == nil {
		cause = errOutboxExhausted
	}
	if s.exhaustedOutboxItems == nil {
		s.exhaustedOutboxItems = map[int64]error{}
	}
	if _, exists := s.exhaustedOutboxItems[itemID]; exists {
		return
	}
	s.exhaustedOutboxItems[itemID] = cause
	s.exhaustedOutboxOrder = append(s.exhaustedOutboxOrder, itemID)
	for len(s.exhaustedOutboxItems) > maxExhaustedOutboxItems && len(s.exhaustedOutboxOrder) > 0 {
		oldest := s.exhaustedOutboxOrder[0]
		s.exhaustedOutboxOrder = s.exhaustedOutboxOrder[1:]
		delete(s.exhaustedOutboxItems, oldest)
	}
	if len(s.exhaustedOutboxOrder) > maxExhaustedOutboxItems*2 {
		compacted := make([]int64, 0, len(s.exhaustedOutboxItems))
		for _, id := range s.exhaustedOutboxOrder {
			if _, ok := s.exhaustedOutboxItems[id]; ok {
				compacted = append(compacted, id)
			}
		}
		s.exhaustedOutboxOrder = compacted
	}
}

func (s *AppStore) recordExhaustedOutboxItem(cs *cache.Store, itemID int64, cause error) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if cs != nil && s.cacheStore != cs {
		return
	}
	s.recordExhaustedOutboxItemLocked(itemID, cause)
}

func (s *AppStore) exhaustedOutboxItemError(cs *cache.Store, itemID int64) (error, bool) {
	if itemID <= 0 {
		return nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if cs != nil && s.cacheStore != cs {
		return nil, false
	}
	err, ok := s.exhaustedOutboxItems[itemID]
	return err, ok
}

func (s *AppStore) clearExhaustedOutboxItem(itemID int64) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	delete(s.exhaustedOutboxItems, itemID)
	if len(s.exhaustedOutboxItems) == 0 {
		s.exhaustedOutboxOrder = nil
	}
	s.mu.Unlock()
}

func (s *AppStore) recordOutboxMinAttemptsLocked(itemID int64, attempts int) {
	if itemID <= 0 || attempts <= 0 {
		return
	}
	if s.outboxMinAttempts == nil {
		s.outboxMinAttempts = map[int64]int{}
	}
	if attempts > s.outboxMinAttempts[itemID] {
		s.outboxMinAttempts[itemID] = attempts
	}
}

func (s *AppStore) recordOutboxMinAttempts(cs *cache.Store, itemID int64, attempts int) {
	if itemID <= 0 || attempts <= 0 {
		return
	}
	s.mu.Lock()
	if cs == nil || s.cacheStore == cs {
		s.recordOutboxMinAttemptsLocked(itemID, attempts)
	}
	s.mu.Unlock()
}

func (s *AppStore) outboxMinAttemptsFor(cs *cache.Store, itemID int64) int {
	if itemID <= 0 {
		return 0
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if cs != nil && s.cacheStore != cs {
		return 0
	}
	return s.outboxMinAttempts[itemID]
}

func (s *AppStore) clearOutboxMinAttempts(itemID int64) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	delete(s.outboxMinAttempts, itemID)
	if len(s.outboxMinAttempts) == 0 {
		s.outboxMinAttempts = nil
	}
	s.mu.Unlock()
}

// persistExhaustedOutboxAttemptsLocked advances SQLite attempts to at least
// cache.MaxOutboxAttempts when AckOutbox DELETE or GetOutboxItem SELECT fails
// so exhaustion persists across store Close()/reopen in SQLite itself.
// Caller must hold s.outboxMu.Lock().
func (s *AppStore) persistExhaustedOutboxAttemptsLocked(
	opCtx context.Context,
	cs *cache.Store,
	itemID int64,
	currentAttempts int,
	cause error,
) bool {
	if cs == nil || itemID <= 0 {
		return false
	}
	errMsg := "outbox item exhausted"
	if cause != nil && strings.TrimSpace(cause.Error()) != "" {
		errMsg = cause.Error()
	}
	needed := cache.MaxOutboxAttempts - currentAttempts
	if needed < 1 {
		needed = 1
	}
	for range needed {
		if err := cs.MarkOutboxAttempt(opCtx, itemID, errMsg); err != nil {
			return false
		}
	}
	return true
}

// checkAndDropExhaustedOutboxItem re-checks the in-memory exhaustion fence,
// monotonic per-item attempt floor, and live SQLite row (e.g. after releasing
// messageDrainMu to synchronous callbacks) so an outer drain never resumes
// POST after a nested callback exhausted or deleted the row.
func (s *AppStore) checkAndDropExhaustedOutboxItem(
	cs *cache.Store,
	item cache.OutboxItem,
	onAck func(cache.OutboxItem),
) (bool, error) {
	if cs == nil || item.ID <= 0 {
		return false, nil
	}
	opCtx := s.closeContext()
	s.outboxMu.Lock()
	defer s.outboxMu.Unlock()

	fenceErr, fenced := s.exhaustedOutboxItemError(cs, item.ID)
	minAtt := s.outboxMinAttemptsFor(cs, item.ID)
	liveItem, exists, getErr := cs.GetOutboxItem(opCtx, item.ID)
	if fenced {
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			s.clearOutboxMinAttempts(item.ID)
			if onAck != nil {
				onAck(item)
			}
			return true, outboxAttemptAccountedError{err: fenceErr, continueNext: true}
		}
		attempts := item.Attempts
		if getErr == nil && exists {
			attempts = liveItem.Attempts
		}
		if attempts < cache.MaxOutboxAttempts {
			s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, attempts, fenceErr)
		}
		return true, outboxAttemptAccountedError{err: ackErr, continueNext: false}
	}
	if getErr != nil {
		return false, wrapOutboxPreflightReadError(getErr)
	}
	if !exists {
		s.clearExhaustedOutboxItem(item.ID)
		s.clearOutboxMinAttempts(item.ID)
		if onAck != nil {
			onAck(item)
		}
		return true, cache.ErrSkipOutboxItem
	}
	if max(liveItem.Attempts, minAtt) >= cache.MaxOutboxAttempts {
		var cause error
		if strings.TrimSpace(liveItem.LastError) != "" {
			cause = errors.New(liveItem.LastError)
		}
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			s.clearOutboxMinAttempts(item.ID)
			if onAck != nil {
				onAck(liveItem)
			}
			if cause != nil {
				return true, outboxAttemptAccountedError{err: cause, continueNext: true}
			}
			return true, cache.ErrSkipOutboxItem
		}
		s.recordExhaustedOutboxItem(cs, item.ID, cause)
		if liveItem.Attempts < cache.MaxOutboxAttempts {
			s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, liveItem.Attempts, cause)
		}
		return true, outboxAttemptAccountedError{err: ackErr, continueNext: false}
	}
	return false, nil
}

// recordOutboxItemFailure charges sendErr against item in SQLite under
// outboxMu.Lock() using store-scoped closeContext so caller ctx cancellation
// never aborts 5th-attempt drop. Tracks a monotonic per-item attempt floor in
// outboxMinAttempts (kept until AckOutbox succeeds or workspace resets) so:
//   - Earlier attempts (1..MaxOutboxAttempts-1) that hit transient SELECT +
//     UPDATE faults are never falsely marked exhausted or deleted, while still
//     recording their attempt floor so total POSTs never exceed MaxOutboxAttempts.
//   - Fifth-attempt or permanent failures whose AckOutbox DELETE or SELECT
//     fails stay fenced in RAM and bump SQLite outbox_queue.attempts to
//     >= MaxOutboxAttempts so store Close()/reopen never sends a 6th POST.
func (s *AppStore) recordOutboxItemFailure(
	cs *cache.Store,
	item cache.OutboxItem,
	sendErr error,
	onAck func(cache.OutboxItem),
) (continueNext bool, retErr error) {
	opCtx := s.closeContext()
	errMsg := "outbox attempt failed"
	if sendErr != nil && strings.TrimSpace(sendErr.Error()) != "" {
		errMsg = sendErr.Error()
	}

	if errors.Is(sendErr, cache.ErrPermanentOutboxFailure) {
		s.outboxMu.Lock()
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			s.clearOutboxMinAttempts(item.ID)
			if onAck != nil {
				onAck(item)
			}
		} else {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
			s.recordOutboxMinAttempts(cs, item.ID, cache.MaxOutboxAttempts)
			s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, item.Attempts, sendErr)
		}
		s.outboxMu.Unlock()
		if ackErr != nil {
			return false, ackErr
		}
		return true, sendErr
	}

	s.outboxMu.Lock()
	liveItem, exists, getErr := cs.GetOutboxItem(opCtx, item.ID)
	if getErr != nil {
		priorFloor := s.outboxMinAttemptsFor(cs, item.ID)
		knownAttempts := max(item.Attempts, priorFloor)
		nextAttempts := knownAttempts + 1
		s.recordOutboxMinAttempts(cs, item.ID, nextAttempts)
		if nextAttempts >= cache.MaxOutboxAttempts {
			sqliteBase := min(item.Attempts, knownAttempts)
			if !s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, sqliteBase, sendErr) {
				s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
			}
		} else {
			_ = cs.MarkOutboxAttempt(opCtx, item.ID, errMsg)
		}
		s.outboxMu.Unlock()
		return false, getErr
	}
	if !exists {
		s.clearExhaustedOutboxItem(item.ID)
		s.clearOutboxMinAttempts(item.ID)
		if onAck != nil {
			onAck(item)
		}
		s.outboxMu.Unlock()
		return false, sendErr
	}
	priorFloor := s.outboxMinAttemptsFor(cs, item.ID)
	knownAttempts := max(liveItem.Attempts, priorFloor)
	nextAttempts := knownAttempts + 1
	s.recordOutboxMinAttempts(cs, item.ID, nextAttempts)
	if nextAttempts >= cache.MaxOutboxAttempts {
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			s.clearOutboxMinAttempts(item.ID)
			if onAck != nil {
				onAck(liveItem)
			}
		} else {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
			s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, liveItem.Attempts, sendErr)
		}
		s.outboxMu.Unlock()
		if ackErr != nil {
			return false, ackErr
		}
		return true, sendErr
	}
	markErr := cs.MarkOutboxAttempt(opCtx, item.ID, errMsg)
	s.outboxMu.Unlock()
	if markErr != nil {
		return false, markErr
	}
	return false, sendErr
}

func (s *AppStore) flushPendingCacheScrubsUnderCacheMu(ctx context.Context, session OutboxSession, cs *cache.Store) ([]api.Message, context.Context, bool, bool, error) {
	if cs == nil {
		return nil, nil, false, false, nil
	}
	type scrubJob struct {
		roomID  string
		ids     []string
		confIDs []string
		liveIDs []string
		room    *api.RoomListItem
		tenant  string
		withSet map[string]bool
	}
	s.mu.RLock()
	if !s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) || len(s.pendingCacheScrubs) == 0 {
		s.mu.RUnlock()
		return nil, nil, false, false, nil
	}
	scope := s.workspaceScope
	gen := s.workspaceGen
	tenantID := session.TenantID
	if tenantID == "" {
		tenantID = s.tenantID
	}
	jobs := make([]scrubJob, 0, len(s.pendingCacheScrubs))
	for rid, idSet := range s.pendingCacheScrubs {
		ids := sortedIDsFromSet(idSet)
		confSet := s.pendingCacheScrubConfirmed[rid]
		var confIDs []string
		for _, id := range ids {
			if confSet != nil && confSet[id] {
				confIDs = append(confIDs, id)
			}
		}
		withSet := mergeRetractedSets(s.retractedSetForRoomLocked(rid), idSet)
		jobs = append(jobs, scrubJob{
			roomID:  rid,
			ids:     ids,
			confIDs: confIDs,
			liveIDs: sortedIDsFromSet(withSet),
			room:    s.liveScrubbedRoomCopyLocked(rid, withSet),
			tenant:  tenantID,
			withSet: withSet,
		})
	}
	s.mu.RUnlock()

	scrubCtx, ok := s.storeScrubContext(scope, tenantID, cs, gen)
	if !ok {
		return nil, nil, false, false, nil
	}

	var (
		firstErr     error
		surviving    []api.Message
		reconciled   bool
		cacheMutated bool
	)
	for _, job := range jobs {
		s.mu.Lock()
		if s.scrubPendingJobLiveRoomStateLocked(scope, tenantID, cs, gen, job.roomID, job.ids) {
			reconciled = true
		}
		s.mu.Unlock()
		if len(job.confIDs) > 0 {
			_ = cs.RecordRetractedMessages(scrubCtx, job.roomID, job.confIDs)
		}
		jobFailed := false
		roomSurviving, err := cs.ScrubRetractedRoomDataWithoutEmbedding(scrubCtx, job.roomID, job.liveIDs, job.room)
		if err != nil {
			jobFailed = true
			if firstErr == nil {
				firstErr = err
			}
		} else {
			cacheMutated = true
			surviving = append(surviving, roomSurviving...)
			s.mu.Lock()
			if s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
				for i := range s.rooms {
					if s.rooms[i].ID == job.roomID && s.rooms[i].LatestMessage != nil &&
						(isRetractedMessageKind(s.rooms[i].LatestMessage.MessageKind) || job.withSet[strings.TrimSpace(s.rooms[i].LatestMessage.ID)]) {
						s.rooms[i].LatestMessage = s.latestCleanRoomMessageSummaryLocked(job.roomID, job.withSet)
					}
				}
				reconciled = true
			}
			s.mu.Unlock()
		}
		if bodyCh, replyCh, _, _, draftErr := s.syncRoomDraftToCacheUnderCacheMu(scrubCtx, cs, scope, tenantID, gen, job.roomID, job.withSet); draftErr != nil {
			jobFailed = true
			if firstErr == nil {
				firstErr = draftErr
			}
		} else if bodyCh || replyCh {
			reconciled = true
			cacheMutated = true
		}
		s.outboxMu.Lock()
		outboxUpdated, outboxDropped, outboxErr := s.scrubOutboxRowsUnderOutboxMu(scrubCtx, scope, job.tenant, cs, gen, job.roomID, job.withSet)
		s.outboxMu.Unlock()
		if outboxUpdated > 0 || outboxDropped > 0 {
			reconciled = true
			cacheMutated = true
		}
		if outboxErr != nil {
			jobFailed = true
			if firstErr == nil {
				firstErr = outboxErr
			}
		}
		if jobFailed {
			continue
		}
		if len(job.confIDs) > 0 {
			if delErr := cs.DeleteRetractedMessages(scrubCtx, job.roomID, job.confIDs); delErr != nil {
				if firstErr == nil {
					firstErr = delErr
				}
				continue
			}
		}
		s.mu.Lock()
		if s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
			if s.scrubPendingJobLiveRoomStateLocked(scope, tenantID, cs, gen, job.roomID, job.ids) {
				reconciled = true
			}
			if cur := s.pendingCacheScrubs[job.roomID]; cur != nil {
				for _, id := range job.ids {
					delete(cur, id)
				}
				if len(cur) == 0 {
					delete(s.pendingCacheScrubs, job.roomID)
				}
			}
			if curConf := s.pendingCacheScrubConfirmed[job.roomID]; curConf != nil {
				for _, id := range job.ids {
					delete(curConf, id)
				}
				if len(curConf) == 0 {
					delete(s.pendingCacheScrubConfirmed, job.roomID)
				}
				s.enforceRetractedTombstoneCapsLocked(job.roomID)
			}
		}
		s.mu.Unlock()
	}
	return surviving, scrubCtx, reconciled, cacheMutated, firstErr
}

func (s *AppStore) runPendingScrubEffects(session OutboxSession, eff pendingScrubEffects) {
	if eff.needsNotify {
		s.notify()
	}
	if len(eff.surviving) > 0 && session.Cache != nil {
		s.refreshScrubbedMessageEmbeddings(eff.scrubCtx, session.Scope, session.TenantID, session.Cache, session.Generation, eff.surviving)
	}
}

func (s *AppStore) needsTombstoneReconcile() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.draftHydrationDeferred || len(s.pendingCacheScrubs) > 0
}

// reconcilePendingCacheScrubsCore loads confirmed pending tombstones from
// SQLite retracted_messages, scrubs live RAM drafts/messages/pins, flushes
// pure-SQLite scrubs under cacheWriteMu, and completes any draft hydration
// deferred by an earlier tombstone read fault without invoking s.notify() or
// embedding callbacks while any caller lock (including messageDrainMu) is held.
func (s *AppStore) reconcilePendingCacheScrubsCore(ctx context.Context, session OutboxSession, cs *cache.Store) (pendingScrubEffects, error) {
	if cs == nil || session.Scope == "" {
		return pendingScrubEffects{}, nil
	}
	if !s.sameWorkspaceCache(session.Scope, session.TenantID, cs, session.Generation) {
		return pendingScrubEffects{}, nil
	}
	opCtx := s.closeContext()
	sqliteRetracted, listErr := cs.ListRetractedMessageIDs(opCtx)
	if listErr != nil {
		return pendingScrubEffects{}, listErr
	}

	ramChanged := false
	hasPending := false
	s.mu.Lock()
	if !s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) {
		s.mu.Unlock()
		return pendingScrubEffects{}, nil
	}
	for rid, ids := range sqliteRetracted {
		if len(ids) == 0 {
			continue
		}
		// Skip IDs currently executing Phase 1/2 in-flight on this store so
		// concurrent outbox drains serialize cleanly on outboxMu without
		// stealing or double-deleting an active retraction's write-ahead row.
		inFlight := s.inFlightCacheScrubs[rid]
		var orphaned []string
		for _, id := range ids {
			if inFlight != nil && inFlight[id] > 0 {
				continue
			}
			orphaned = append(orphaned, id)
		}
		if len(orphaned) == 0 {
			continue
		}
		s.recordPendingCacheScrubWithModeLocked(rid, orphaned, true)
		for _, id := range orphaned {
			s.recordRetractedIDLocked(rid, id)
		}
		if s.scrubLiveRoomStateForPendingIDsLocked(rid, orphaned, true) {
			ramChanged = true
		}
	}
	for rid, idSet := range s.pendingCacheScrubs {
		if s.scrubPendingJobLiveRoomStateLocked(session.Scope, session.TenantID, cs, session.Generation, rid, sortedIDsFromSet(idSet)) {
			ramChanged = true
		}
	}
	hasPending = len(s.pendingCacheScrubs) > 0
	s.mu.Unlock()

	var (
		surviving    []api.Message
		scrubCtx     context.Context
		reconciled   bool
		cacheMutated bool
	)
	if hasPending {
		s.cacheWriteMu.Lock()
		surviving, scrubCtx, reconciled, cacheMutated, _ = s.flushPendingCacheScrubsUnderCacheMu(opCtx, session, cs)
		s.cacheWriteMu.Unlock()
	}

	s.mu.RLock()
	needDeferredDrafts := s.draftHydrationDeferred && s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation)
	s.mu.RUnlock()
	if needDeferredDrafts {
		s.cacheWriteMu.RLock()
		persistedDraftMeta, draftErr := cs.ListRoomDraftMeta(opCtx)
		s.mu.Lock()
		if draftErr == nil && s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) && s.draftHydrationDeferred {
			s.draftHydrationDeferred = false
			s.restorePersistedRoomDraftsLocked(persistedDraftMeta)
			ramChanged = true
		}
		s.mu.Unlock()
		s.cacheWriteMu.RUnlock()
	}

	return pendingScrubEffects{
		needsNotify:  ramChanged || reconciled,
		cacheMutated: cacheMutated,
		surviving:    surviving,
		scrubCtx:     scrubCtx,
	}, nil
}

func (s *AppStore) reconcilePendingCacheScrubsOnMount(ctx context.Context, session OutboxSession, cs *cache.Store) (int, error) {
	eff, err := s.reconcilePendingCacheScrubsCore(ctx, session, cs)
	if eff.cacheMutated && cs != nil {
		s.RefreshCacheStats(s.closeContext(), session)
	}
	s.runPendingScrubEffects(session, eff)
	if eff.needsNotify {
		return 1, err
	}
	return 0, err
}

// ensurePendingSQLiteScrubsCore reconciles any durable SQLite retracted_messages
// or in-RAM pending scrubs before DrainMessageOutbox reads outbox_queue (for
// example if SetOnline(true) races ahead of hydrateFromCache). Returns deferred
// notifier and embedding effects so callers holding messageDrainMu execute them
// strictly after unlocking messageDrainMu.
func (s *AppStore) ensurePendingSQLiteScrubsCore(ctx context.Context, session OutboxSession) (pendingScrubEffects, error) {
	if session.Cache == nil || strings.TrimSpace(session.Scope) == "" {
		return pendingScrubEffects{}, nil
	}
	if !s.sameWorkspaceCache(session.Scope, session.TenantID, session.Cache, session.Generation) {
		return pendingScrubEffects{}, cache.ErrStopOutboxDrain
	}
	return s.reconcilePendingCacheScrubsCore(s.closeContext(), session, session.Cache)
}

// flushPendingCacheScrubsBeforeExpiry performs a bounded synchronous SQLite
// retry of any failed retraction scrubs before 401 auth expiry closes the
// workspace cache. Caller must obey messageDrainMu -> cacheWriteMu -> outboxMu -> s.mu.
func (s *AppStore) flushPendingCacheScrubsBeforeExpiry(session OutboxSession) {
	if session.Cache == nil || s.PendingCacheScrubCount() == 0 {
		return
	}
	s.cacheWriteMu.Lock()
	_, _, _, _, _ = s.flushPendingCacheScrubsUnderCacheMu(s.closeContext(), session, session.Cache)
	s.cacheWriteMu.Unlock()
}

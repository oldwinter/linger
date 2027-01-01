package state

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/oldwinter/linger/mobile/internal/cache"
)

const maxExhaustedOutboxItems = 512

// outboxRuntimeState groups workspace-scoped outbox exhaustion fences,
// monotonic cache-stats ticket ordering, write-ahead in-flight retraction scrubs,
// and per-scope pending cache scrubs that survive resetWorkspaceLocked across
// 401/SSE expiry cycles. All map/counter fields are guarded by s.mu (except
// cacheStatsTicketGen which is atomic); pendingScrubFileMu serializes disk
// sidecar writes strictly outside s.mu
// (lock order: messageDrainMu -> cacheWriteMu -> pendingScrubFileMu -> s.mu).
type outboxRuntimeState struct {
	exhaustedOutboxItems        map[int64]error
	exhaustedOutboxOrder        []int64
	cacheStatsTicketGen         atomic.Uint64
	cacheStatsAppliedTicket     uint64
	workspacePendingCacheScrubs map[string]map[string]map[string]bool
	inFlightCacheScrubs         map[string]map[string]int
	pendingScrubFileMu          sync.Mutex
}

// cacheStatsGuard snapshots workspace ownership, generation counters, and a
// strictly monotonic read-start ticket before an unlocked cs.Stats(ctx) call.
// Comparing g.ticket > s.cacheStatsAppliedTicket linearizes concurrent stats
// refreshes without false rejections when an older read finishes while a newer
// post-mutation read is in flight.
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

func (s *AppStore) isCacheStatsGuardCurrentLocked(g cacheStatsGuard) bool {
	if !s.sameWorkspaceCacheLocked(g.scope, g.tenantID, g.cs, g.gen) {
		return false
	}
	return s.workspaceGen == g.gen &&
		s.connGen == g.connGen &&
		s.offlineGen == g.offlineGen &&
		g.ticket > s.cacheStatsAppliedTicket
}

func (s *AppStore) applyCacheStatsIfCurrentLocked(g cacheStatsGuard, stats cache.CacheStats) bool {
	if !s.isCacheStatsGuardCurrentLocked(g) {
		return false
	}
	s.cacheStats = stats
	s.cacheStatsAppliedTicket = g.ticket
	return true
}

func (s *AppStore) preservePendingScrubsForScopeLocked(scope string) bool {
	if strings.TrimSpace(scope) == "" {
		return false
	}
	merged := mergePendingScrubMaps(nil, s.pendingCacheScrubs)
	merged = mergeInFlightScrubsInto(merged, s.inFlightCacheScrubs)
	if len(merged) == 0 {
		return len(s.workspacePendingCacheScrubs[scope]) > 0
	}
	if s.workspacePendingCacheScrubs == nil {
		s.workspacePendingCacheScrubs = make(map[string]map[string]map[string]bool)
	}
	s.workspacePendingCacheScrubs[scope] = mergePendingScrubMaps(s.workspacePendingCacheScrubs[scope], merged)
	return true
}

func (s *AppStore) restorePendingScrubsForScopeLocked(scope string) {
	if strings.TrimSpace(scope) == "" {
		return
	}
	saved := s.workspacePendingCacheScrubs[scope]
	if len(saved) == 0 {
		return
	}
	delete(s.workspacePendingCacheScrubs, scope)
	for rid, idSet := range saved {
		ids := sortedIDsFromSet(idSet)
		if len(ids) == 0 {
			continue
		}
		s.recordPendingCacheScrubLocked(rid, ids)
		for _, id := range ids {
			s.recordRetractedIDLocked(rid, id)
		}
		allWithdrawn := mergeRetractedSets(s.retractedSetForRoomLocked(rid), idSet)
		curDraft := s.roomDrafts[rid]
		curMeta := s.roomDraftMeta[rid]
		if curDraft != "" || curMeta.ReplyToID != "" || len(curMeta.InlineQuotes) > 0 || curMeta.TargetComputerID != "" {
			nextDraft, nextMeta, bodyCh, replyCh := CleanDraftForRetracted(curDraft, curMeta, allWithdrawn)
			if bodyCh || replyCh {
				if nextDraft == "" {
					delete(s.roomDrafts, rid)
				} else {
					s.roomDrafts[rid] = nextDraft
				}
				if nextMeta.ReplyToID == "" && len(nextMeta.InlineQuotes) == 0 && nextMeta.TargetComputerID == "" {
					delete(s.roomDraftMeta, rid)
				} else {
					if s.roomDraftMeta == nil {
						s.roomDraftMeta = map[string]RoomDraftMeta{}
					}
					s.roomDraftMeta[rid] = nextMeta
				}
				s.roomDraftSeq[rid]++
			}
		}
	}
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

func (s *AppStore) recordExhaustedOutboxItem(cs *cache.Store, itemID int64, cause error) {
	if itemID <= 0 {
		return
	}
	if cause == nil {
		cause = errors.New("state: outbox item exhausted")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if cs != nil && s.cacheStore != cs {
		return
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

// persistExhaustedOutboxAttemptsLocked advances SQLite attempts to at least
// cache.MaxOutboxAttempts when AckOutbox DELETE fails so exhaustion survives
// store Close()/reopen even after the in-memory exhaustedOutboxItems fence is
// gone. Caller must hold s.outboxMu.Lock().
func (s *AppStore) persistExhaustedOutboxAttemptsLocked(
	opCtx context.Context,
	cs *cache.Store,
	itemID int64,
	currentAttempts int,
	cause error,
) {
	if cs == nil || itemID <= 0 {
		return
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
			return
		}
	}
}

// checkAndDropExhaustedOutboxItem re-checks both the in-memory exhaustion fence
// and the live SQLite row (e.g. after releasing messageDrainMu to synchronous
// callbacks) so an outer drain never resumes POST after a nested callback
// exhausted or deleted the row.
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
	liveItem, exists, getErr := cs.GetOutboxItem(opCtx, item.ID)
	if fenced {
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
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
		if onAck != nil {
			onAck(item)
		}
		return true, cache.ErrSkipOutboxItem
	}
	if liveItem.Attempts >= cache.MaxOutboxAttempts {
		var cause error
		if strings.TrimSpace(liveItem.LastError) != "" {
			cause = errors.New(liveItem.LastError)
		}
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			if onAck != nil {
				onAck(liveItem)
			}
			if cause != nil {
				return true, outboxAttemptAccountedError{err: cause, continueNext: true}
			}
			return true, cache.ErrSkipOutboxItem
		}
		s.recordExhaustedOutboxItem(cs, item.ID, cause)
		return true, outboxAttemptAccountedError{err: ackErr, continueNext: false}
	}
	return false, nil
}

// recordOutboxItemFailure charges sendErr against item in SQLite under
// outboxMu.Lock() using store-scoped closeContext so caller ctx cancellation
// never aborts fifth-attempt accounting or ACK-deletion. When AckOutbox or
// fifth-attempt lookup fails with a storage error, item.ID is fenced in
// exhaustedOutboxItems and SQLite attempts are bumped to >= MaxOutboxAttempts
// so neither re-entrant drains nor store restarts can replay past attempt 5.
func (s *AppStore) recordOutboxItemFailure(
	cs *cache.Store,
	item cache.OutboxItem,
	sendErr error,
	onAck func(cache.OutboxItem),
) (continueNext bool, retErr error) {
	opCtx := s.closeContext()
	if errors.Is(sendErr, cache.ErrPermanentOutboxFailure) {
		s.outboxMu.Lock()
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			if onAck != nil {
				onAck(item)
			}
		} else {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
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
		// GetOutboxItem SELECT failed transiently; never leave the failed
		// attempt uncharged (a nested drain may have already bumped SQLite
		// attempts to MaxOutboxAttempts-1). Atomically increment SQLite
		// attempts via UPDATE without requiring a SELECT, and fence if the
		// known snapshot already reached MaxOutboxAttempts or UPDATE also fails.
		errMsg := "outbox attempt failed"
		if sendErr != nil && strings.TrimSpace(sendErr.Error()) != "" {
			errMsg = sendErr.Error()
		}
		if item.Attempts+1 >= cache.MaxOutboxAttempts {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
			s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, item.Attempts, sendErr)
		} else if markErr := cs.MarkOutboxAttempt(opCtx, item.ID, errMsg); markErr != nil {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
		}
		s.outboxMu.Unlock()
		return false, getErr
	}
	if !exists {
		s.clearExhaustedOutboxItem(item.ID)
		if onAck != nil {
			onAck(item)
		}
		s.outboxMu.Unlock()
		return false, sendErr
	}
	if liveItem.Attempts+1 >= cache.MaxOutboxAttempts {
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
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
	markErr := cs.MarkOutboxAttempt(opCtx, item.ID, sendErr.Error())
	s.outboxMu.Unlock()
	if markErr != nil {
		return false, markErr
	}
	return false, sendErr
}

func clonePendingCacheScrubs(src map[string]map[string]bool) map[string]map[string]bool {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]map[string]bool, len(src))
	for rid, ids := range src {
		if len(ids) == 0 {
			continue
		}
		cp := make(map[string]bool, len(ids))
		for id, v := range ids {
			if v {
				cp[id] = true
			}
		}
		if len(cp) > 0 {
			out[rid] = cp
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *AppStore) pendingCacheScrubsFilePath(scope string) string {
	if s.dataDir == "" || strings.TrimSpace(scope) == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
}

// syncPendingCacheScrubsFile mirrors non-empty pending tombstone IDs (opaque
// roomID/messageID pairs only, never message plaintext) beside the workspace
// SQLite file so even persistent SQLite UPDATE faults before 401 expiry are
// scrubbed immediately when the workspace reopens.
func (s *AppStore) syncPendingCacheScrubsFile(scope string, pending map[string]map[string]bool) {
	path := s.pendingCacheScrubsFilePath(scope)
	if path == "" {
		return
	}
	if len(pending) == 0 {
		_ = os.Remove(path)
		return
	}
	serialized := make(map[string][]string, len(pending))
	for rid, idSet := range pending {
		if ids := sortedIDsFromSet(idSet); len(ids) > 0 {
			serialized[rid] = ids
		}
	}
	if len(serialized) == 0 {
		_ = os.Remove(path)
		return
	}
	raw, err := json.Marshal(serialized)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(path), 0o700)
	_ = os.WriteFile(path, raw, 0o600)
}

func mergePendingScrubMaps(dst, src map[string]map[string]bool) map[string]map[string]bool {
	if len(src) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string]map[string]bool, len(src))
	}
	for rid, ids := range src {
		if len(ids) == 0 {
			continue
		}
		if dst[rid] == nil {
			dst[rid] = make(map[string]bool, len(ids))
		}
		for id, v := range ids {
			if v {
				dst[rid][id] = true
			}
		}
	}
	return dst
}

func mergeInFlightScrubsInto(dst map[string]map[string]bool, inFlight map[string]map[string]int) map[string]map[string]bool {
	if len(inFlight) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string]map[string]bool, len(inFlight))
	}
	for rid, counts := range inFlight {
		for id, n := range counts {
			if n <= 0 {
				continue
			}
			if dst[rid] == nil {
				dst[rid] = make(map[string]bool)
			}
			dst[rid][id] = true
		}
	}
	return dst
}

func (s *AppStore) recordInFlightCacheScrubLocked(roomID string, ids []string) {
	if roomID == "" || len(ids) == 0 {
		return
	}
	if s.inFlightCacheScrubs == nil {
		s.inFlightCacheScrubs = map[string]map[string]int{}
	}
	if s.inFlightCacheScrubs[roomID] == nil {
		s.inFlightCacheScrubs[roomID] = map[string]int{}
	}
	for _, id := range ids {
		s.inFlightCacheScrubs[roomID][id]++
	}
}

func (s *AppStore) completeInFlightCacheScrubLocked(
	scope string,
	tenantID string,
	cs *cache.Store,
	gen uint64,
	roomID string,
	ids []string,
	persistPending bool,
) {
	if s.workspaceScope == scope && s.inFlightCacheScrubs[roomID] != nil {
		for _, id := range ids {
			if n := s.inFlightCacheScrubs[roomID][id]; n <= 1 {
				delete(s.inFlightCacheScrubs[roomID], id)
			} else {
				s.inFlightCacheScrubs[roomID][id] = n - 1
			}
		}
		if len(s.inFlightCacheScrubs[roomID]) == 0 {
			delete(s.inFlightCacheScrubs, roomID)
		}
	}
	if !persistPending {
		return
	}
	if s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
		s.recordPendingCacheScrubLocked(roomID, ids)
		return
	}
	if strings.TrimSpace(scope) == "" || roomID == "" || len(ids) == 0 {
		return
	}
	if s.workspacePendingCacheScrubs == nil {
		s.workspacePendingCacheScrubs = make(map[string]map[string]map[string]bool)
	}
	if s.workspacePendingCacheScrubs[scope] == nil {
		s.workspacePendingCacheScrubs[scope] = make(map[string]map[string]bool)
	}
	if s.workspacePendingCacheScrubs[scope][roomID] == nil {
		s.workspacePendingCacheScrubs[scope][roomID] = make(map[string]bool, len(ids))
	}
	for _, id := range ids {
		s.workspacePendingCacheScrubs[scope][roomID][id] = true
	}
}

func (s *AppStore) snapshotAndSyncPendingCacheScrubsFile(scope string) {
	if s.dataDir == "" || strings.TrimSpace(scope) == "" {
		return
	}
	s.pendingScrubFileMu.Lock()
	defer s.pendingScrubFileMu.Unlock()
	s.mu.RLock()
	var snap map[string]map[string]bool
	if s.workspaceScope == scope {
		snap = mergePendingScrubMaps(snap, s.pendingCacheScrubs)
		snap = mergeInFlightScrubsInto(snap, s.inFlightCacheScrubs)
	}
	if saved := s.workspacePendingCacheScrubs[scope]; len(saved) > 0 {
		snap = mergePendingScrubMaps(snap, saved)
	}
	s.mu.RUnlock()
	s.syncPendingCacheScrubsFile(scope, snap)
}

func (s *AppStore) loadPendingCacheScrubsFile(scope string) map[string][]string {
	path := s.pendingCacheScrubsFilePath(scope)
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return nil
	}
	var loaded map[string][]string
	if json.Unmarshal(raw, &loaded) != nil {
		return nil
	}
	return loaded
}

func (s *AppStore) reconcilePendingCacheScrubsOnMount(ctx context.Context, session OutboxSession, cs *cache.Store) {
	if cs == nil || session.Scope == "" {
		return
	}
	if diskPending := s.loadPendingCacheScrubsFile(session.Scope); len(diskPending) > 0 {
		s.mu.Lock()
		if s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) {
			for rid, ids := range diskPending {
				if len(ids) == 0 {
					continue
				}
				s.recordPendingCacheScrubLocked(rid, ids)
				for _, id := range ids {
					s.recordRetractedIDLocked(rid, id)
				}
			}
		}
		s.mu.Unlock()
	}
	if s.PendingCacheScrubCount() > 0 {
		s.maybeFlushPendingCacheScrubs(s.closeContext(), session, cs)
	}
}

// flushPendingCacheScrubsBeforeExpiry performs a bounded synchronous retry of
// any failed retraction SQLite scrubs (e.g., transient outbox payload UPDATE
// error) before 401 auth expiry closes the workspace cache. Caller must obey
// messageDrainMu -> cacheWriteMu -> outboxMu -> s.mu.
func (s *AppStore) flushPendingCacheScrubsBeforeExpiry(session OutboxSession) {
	if session.Cache == nil || s.PendingCacheScrubCount() == 0 {
		return
	}
	s.cacheWriteMu.Lock()
	_, _, _, _ = s.flushPendingCacheScrubsUnderCacheMu(s.closeContext(), session, session.Cache)
	s.cacheWriteMu.Unlock()
}

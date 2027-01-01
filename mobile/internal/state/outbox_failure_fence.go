package state

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

const maxExhaustedOutboxItems = 512

var (
	errOutboxExhaustedFromDisk = errors.New("state: outbox item exhausted")
	errSidecarReadStale        = errors.New("state: sidecar read superseded by workspace or biometric transition")
)

type sidecarMountStamp struct {
	cache *cache.Store
	epoch uint64
}

// outboxRuntimeState groups workspace-scoped outbox exhaustion fences,
// per-item attempt floors, independent monotonic ticket ordering for aggregate
// and per-kind cache counts, write-ahead in-flight retraction scrubs, and
// per-scope pending cache scrubs that survive resetWorkspaceLocked across
// 401/SSE/biometric cycles. All map/counter fields are guarded by s.mu (except
// cacheStatsTicketGen which is atomic); pendingScrubFileMu serializes disk
// sidecar reads/writes strictly outside s.mu
// (lock order: messageDrainMu -> cacheWriteMu -> pendingScrubFileMu -> s.mu).
type outboxRuntimeState struct {
	exhaustedOutboxItems           map[int64]error
	exhaustedOutboxOrder           []int64
	outboxMinAttempts              map[int64]int
	outboxLaggingMinAttempts       map[int64]int
	workspaceExhaustedOutboxIDs    map[string]map[int64]bool
	workspaceOutboxMinAttempts     map[string]map[int64]int
	cacheStatsTicketGen            atomic.Uint64
	cacheStatsAppliedTicket        uint64
	quickAskCountAppliedTicket     uint64
	edgeHandoffCountAppliedTicket  uint64
	pendingCacheScrubConfirmed     map[string]map[string]bool
	inFlightCacheScrubs            map[string]map[string]int
	inFlightCacheScrubConfirmed    map[string]map[string]int
	workspacePendingCacheScrubs    map[string]map[string]map[string]bool
	workspacePendingScrubConfirmed map[string]map[string]map[string]bool
	sidecarReadEpoch               uint64
	pendingScrubsLoadedCache       map[string]sidecarMountStamp
	pendingMetaLoadedCache         map[string]sidecarMountStamp
	pendingScrubFileMu             sync.Mutex
	testBeforeHydrateReconcile     func()
	testReadSidecarFile            func(string) ([]byte, error)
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
		cause = errOutboxExhaustedFromDisk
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

func (s *AppStore) recordOutboxLaggingMinAttemptsLocked(itemID int64, attempts int) {
	if itemID <= 0 || attempts <= 0 {
		return
	}
	s.recordOutboxMinAttemptsLocked(itemID, attempts)
	if s.outboxLaggingMinAttempts == nil {
		s.outboxLaggingMinAttempts = map[int64]int{}
	}
	if attempts > s.outboxLaggingMinAttempts[itemID] {
		s.outboxLaggingMinAttempts[itemID] = attempts
	}
}

func (s *AppStore) recordOutboxLaggingMinAttempts(cs *cache.Store, itemID int64, attempts int) {
	if itemID <= 0 || attempts <= 0 {
		return
	}
	s.mu.Lock()
	if cs == nil || s.cacheStore == cs {
		s.recordOutboxLaggingMinAttemptsLocked(itemID, attempts)
	}
	s.mu.Unlock()
}

func (s *AppStore) clearOutboxLaggingMinAttempts(itemID int64) bool {
	if itemID <= 0 {
		return false
	}
	s.mu.Lock()
	_, existed := s.outboxLaggingMinAttempts[itemID]
	delete(s.outboxLaggingMinAttempts, itemID)
	if len(s.outboxLaggingMinAttempts) == 0 {
		s.outboxLaggingMinAttempts = nil
	}
	s.mu.Unlock()
	return existed
}

func (s *AppStore) clearOutboxMinAttempts(itemID int64) bool {
	if itemID <= 0 {
		return false
	}
	s.mu.Lock()
	_, hadLagging := s.outboxLaggingMinAttempts[itemID]
	delete(s.outboxMinAttempts, itemID)
	if len(s.outboxMinAttempts) == 0 {
		s.outboxMinAttempts = nil
	}
	delete(s.outboxLaggingMinAttempts, itemID)
	if len(s.outboxLaggingMinAttempts) == 0 {
		s.outboxLaggingMinAttempts = nil
	}
	s.mu.Unlock()
	return hadLagging
}

func (s *AppStore) workspaceScopeForCache(cs *cache.Store) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if cs != nil && s.cacheStore != cs {
		return ""
	}
	return s.workspaceScope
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
// per-item attempt floor, and live SQLite row (e.g. after releasing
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
	scope := s.workspaceScopeForCache(cs)
	needSyncSidecar := false

	handled, retErr := func() (bool, error) {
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
				needSyncSidecar = true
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
			needSyncSidecar = true
			return true, outboxAttemptAccountedError{err: ackErr, continueNext: false}
		}
		if getErr != nil {
			return false, wrapOutboxPreflightReadError(getErr)
		}
		if !exists {
			s.clearExhaustedOutboxItem(item.ID)
			if s.clearOutboxMinAttempts(item.ID) {
				needSyncSidecar = true
			}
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
				needSyncSidecar = true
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
			needSyncSidecar = true
			return true, outboxAttemptAccountedError{err: ackErr, continueNext: false}
		}
		return false, nil
	}()
	if needSyncSidecar && scope != "" {
		s.snapshotAndSyncPendingCacheScrubsFile(scope)
	}
	return handled, retErr
}

// recordOutboxItemFailure charges sendErr against item in SQLite under
// outboxMu.Lock() using store-scoped closeContext so caller ctx cancellation
// never aborts failure accounting. Tracks a monotonic per-item attempt floor
// in outboxMinAttempts (and mirrors failed DELETE/UPDATE persistence into the
// workspace sidecar) so:
//   - Earlier attempts (1..MaxOutboxAttempts-1) that hit transient SELECT +
//     UPDATE faults are NEVER falsely marked exhausted or deleted, while still
//     recording their attempt floor so total POSTs never exceed MaxOutboxAttempts.
//   - Fifth-attempt or permanent failures whose AckOutbox DELETE fails stay
//     fenced in RAM, bump SQLite attempts to >= MaxOutboxAttempts, and mirror
//     their ID to disk so store Close()/reopen never sends a 6th POST.
func (s *AppStore) recordOutboxItemFailure(
	cs *cache.Store,
	item cache.OutboxItem,
	sendErr error,
	onAck func(cache.OutboxItem),
) (continueNext bool, retErr error) {
	opCtx := s.closeContext()
	scope := s.workspaceScopeForCache(cs)
	needSyncSidecar := false

	errMsg := "outbox attempt failed"
	if sendErr != nil && strings.TrimSpace(sendErr.Error()) != "" {
		errMsg = sendErr.Error()
	}

	continueNext, retErr = func() (bool, error) {
		if errors.Is(sendErr, cache.ErrPermanentOutboxFailure) {
			s.outboxMu.Lock()
			ackErr := cs.AckOutbox(opCtx, item.ID)
			if ackErr == nil {
				s.clearExhaustedOutboxItem(item.ID)
				if s.clearOutboxMinAttempts(item.ID) {
					needSyncSidecar = true
				}
				if onAck != nil {
					onAck(item)
				}
			} else {
				s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
				s.recordOutboxLaggingMinAttempts(cs, item.ID, cache.MaxOutboxAttempts)
				s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, item.Attempts, sendErr)
				needSyncSidecar = true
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
					s.recordOutboxLaggingMinAttempts(cs, item.ID, nextAttempts)
					needSyncSidecar = true
				} else if item.Attempts < knownAttempts {
					s.recordOutboxLaggingMinAttempts(cs, item.ID, nextAttempts)
					needSyncSidecar = true
				}
			} else if markErr := cs.MarkOutboxAttempt(opCtx, item.ID, errMsg); markErr != nil || item.Attempts+1 < nextAttempts {
				// Earlier attempt (1..MaxOutboxAttempts-1): keep lagging floor
				// in RAM + sidecar whenever UPDATE failed or SQLite lags RAM.
				s.recordOutboxLaggingMinAttempts(cs, item.ID, nextAttempts)
				needSyncSidecar = true
			}
			s.outboxMu.Unlock()
			return false, getErr
		}
		if !exists {
			s.clearExhaustedOutboxItem(item.ID)
			if s.clearOutboxMinAttempts(item.ID) {
				needSyncSidecar = true
			}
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
				if s.clearOutboxMinAttempts(item.ID) {
					needSyncSidecar = true
				}
				if onAck != nil {
					onAck(liveItem)
				}
			} else {
				s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
				s.recordOutboxLaggingMinAttempts(cs, item.ID, nextAttempts)
				s.persistExhaustedOutboxAttemptsLocked(opCtx, cs, item.ID, liveItem.Attempts, sendErr)
				needSyncSidecar = true
			}
			s.outboxMu.Unlock()
			if ackErr != nil {
				return false, ackErr
			}
			return true, sendErr
		}
		markErr := cs.MarkOutboxAttempt(opCtx, item.ID, errMsg)
		if markErr != nil || liveItem.Attempts+1 < nextAttempts {
			// Persist lagging floor whenever UPDATE failed OR SQLite still lags
			// behind RAM's monotonic outboxMinAttempts after an earlier fault.
			s.recordOutboxLaggingMinAttempts(cs, item.ID, nextAttempts)
			needSyncSidecar = true
		} else if s.clearOutboxLaggingMinAttempts(item.ID) {
			// SQLite caught up cleanly (liveItem.Attempts+1 >= nextAttempts):
			// prune only the disk sidecar lagging floor while preserving the
			// monotonic RAM outboxMinAttempts[item.ID] until AckOutbox deletes it.
			needSyncSidecar = true
		}
		s.outboxMu.Unlock()
		if markErr != nil {
			return false, markErr
		}
		return false, sendErr
	}()

	if needSyncSidecar && scope != "" {
		s.snapshotAndSyncPendingCacheScrubsFile(scope)
	}
	return continueNext, retErr
}

func messageQuoteRefChanged(before, after api.Message) bool {
	beforeReply := before.ReplyToMessageID != nil && strings.TrimSpace(*before.ReplyToMessageID) != ""
	afterReply := after.ReplyToMessageID != nil && strings.TrimSpace(*after.ReplyToMessageID) != ""
	if beforeReply != afterReply {
		return true
	}
	if beforeReply && strings.TrimSpace(*before.ReplyToMessageID) != strings.TrimSpace(*after.ReplyToMessageID) {
		return true
	}
	return len(before.ContextMessages) != len(after.ContextMessages) || before.RawMessage != after.RawMessage
}

// draftScrubSetForRoomLocked unions confirmed/inferred tombstones with pending
// and in-flight scrub IDs (including inferred-only IDs) for draft scrubbing
// without ever promoting inferred IDs into confirmed s.retractedMessages.
func (s *AppStore) draftScrubSetForRoomLocked(roomID string) map[string]bool {
	out := s.retractedSetForRoomLocked(roomID)
	if pend := s.pendingCacheScrubs[roomID]; len(pend) > 0 {
		out = mergeRetractedSets(out, pend)
	}
	if inflight := s.inFlightCacheScrubs[roomID]; len(inflight) > 0 {
		if out == nil {
			out = make(map[string]bool, len(inflight))
		}
		for id, n := range inflight {
			if n > 0 && id != "" {
				out[id] = true
			}
		}
	}
	return out
}

// scrubPendingJobLiveRoomStateLocked scrubs live RAM drafts (and confirmed
// messages/pins) for a pending scrub job while preserving the confirmed vs
// inferred distinction. Caller holds s.mu.Lock().
func (s *AppStore) scrubPendingJobLiveRoomStateLocked(
	scope, tenantID string,
	cs *cache.Store,
	gen uint64,
	roomID string,
	ids []string,
) bool {
	if !s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) || roomID == "" || len(ids) == 0 {
		return false
	}
	confSet := s.pendingCacheScrubConfirmed[roomID]
	var confIDs, infIDs []string
	for _, id := range ids {
		if id == "" {
			continue
		}
		if confSet != nil && confSet[id] {
			confIDs = append(confIDs, id)
		} else {
			infIDs = append(infIDs, id)
		}
	}
	changed := false
	if len(confIDs) > 0 && s.scrubLiveRoomStateForPendingIDsLocked(roomID, confIDs, true) {
		changed = true
	}
	if len(infIDs) > 0 && s.scrubLiveRoomStateForPendingIDsLocked(roomID, infIDs, false) {
		changed = true
	}
	return changed
}

// invalidateSidecarLoadedCacheLocked advances the monotonic sidecarReadEpoch
// and clears cached sidecar readiness for scope on biometric lock/unlock,
// workspace reset, and cache remount so overlapping reads from earlier epochs
// cannot republish readiness or delete sidecars after the transition.
func (s *AppStore) invalidateSidecarLoadedCacheLocked(scope string) {
	s.sidecarReadEpoch++
	if strings.TrimSpace(scope) == "" {
		return
	}
	delete(s.pendingScrubsLoadedCache, scope)
	delete(s.pendingMetaLoadedCache, scope)
}

func (s *AppStore) isSidecarLoadedLocked(m map[string]sidecarMountStamp, scope string, cs *cache.Store) bool {
	if cs == nil || s.biometricLocked || s.workspaceScope != scope || s.cacheStore != cs {
		return false
	}
	stamp, ok := m[scope]
	return ok && stamp.cache == cs && stamp.epoch == s.sidecarReadEpoch
}

func (s *AppStore) isSidecarEpochCurrentLocked(scope, tenantID string, cs *cache.Store, gen, readEpoch uint64) bool {
	return s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) && s.sidecarReadEpoch == readEpoch
}

func (s *AppStore) canDeleteSidecarAtEpoch(scope string, cs *cache.Store, syncEpoch uint64, isMeta bool) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.sidecarReadEpoch != syncEpoch {
		return false
	}
	if isMeta {
		return s.isSidecarLoadedLocked(s.pendingMetaLoadedCache, scope, cs)
	}
	return s.isSidecarLoadedLocked(s.pendingScrubsLoadedCache, scope, cs)
}

func (s *AppStore) preservedPendingScopesLocked(extraScope string) []string {
	seen := map[string]bool{}
	var scopes []string
	add := func(sc string) {
		sc = strings.TrimSpace(sc)
		if sc == "" || seen[sc] {
			return
		}
		seen[sc] = true
		scopes = append(scopes, sc)
	}
	for sc, m := range s.workspacePendingCacheScrubs {
		if len(m) > 0 {
			add(sc)
		}
	}
	for sc, m := range s.workspaceExhaustedOutboxIDs {
		if len(m) > 0 {
			add(sc)
		}
	}
	for sc, m := range s.workspaceOutboxMinAttempts {
		if len(m) > 0 {
			add(sc)
		}
	}
	if extraScope != "" && !seen[extraScope] && (len(s.workspacePendingCacheScrubs[extraScope]) > 0 ||
		len(s.workspaceExhaustedOutboxIDs[extraScope]) > 0 ||
		len(s.workspaceOutboxMinAttempts[extraScope]) > 0) {
		add(extraScope)
	}
	slices.Sort(scopes)
	return scopes
}

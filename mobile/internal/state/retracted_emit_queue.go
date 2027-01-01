package state

import (
	"context"
	"strings"
	"sync"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

type retractedEmitState struct {
	retractedEmitMu     sync.Mutex
	retractedEmitQueue  []pendingRetractedEmit
	retractedEmitActive bool
}

type outboxRetractionTestHooks struct {
	testBeforeRecordCommittedOutbox func(itemID int64)
	testAfterRetractionPhase1       func(roomID string)
	testBeforeDrainOutboxMuLock     func()
	testBeforeRevalidateDrainMuLock func()
	testBetweenScrubOutboxRows      func(roomID string, itemID int64)
}

func (s *AppStore) isPinnedConfirmedRetractedLocked(roomID, messageID string) bool {
	if s.pendingCacheScrubConfirmed[roomID][messageID] {
		return true
	}
	if inFlight := s.inFlightCacheScrubConfirmed[roomID]; inFlight != nil && inFlight[messageID] > 0 {
		return true
	}
	return false
}

func (s *AppStore) isConfirmedRetractedLocked(roomID, messageID string) bool {
	return s.retractedMessages[roomID][messageID] || s.isPinnedConfirmedRetractedLocked(roomID, messageID)
}

func (s *AppStore) confirmedRetractedSetForRoomLocked(roomID string) map[string]bool {
	confirmed := s.retractedMessages[roomID]
	pendingConf := s.pendingCacheScrubConfirmed[roomID]
	inFlightConf := s.inFlightCacheScrubConfirmed[roomID]
	if len(confirmed) == 0 && len(pendingConf) == 0 && len(inFlightConf) == 0 {
		return nil
	}
	out := make(map[string]bool, len(confirmed)+len(pendingConf)+len(inFlightConf))
	for id, v := range confirmed {
		if v {
			out[id] = true
		}
	}
	for id, v := range pendingConf {
		if v {
			out[id] = true
		}
	}
	for id, n := range inFlightConf {
		if n > 0 && id != "" {
			out[id] = true
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *AppStore) retractedSetForRoomLocked(roomID string) map[string]bool {
	out := s.confirmedRetractedSetForRoomLocked(roomID)
	inferred := s.inferredRetractedSeq[roomID]
	if len(inferred) == 0 {
		return out
	}
	if out == nil {
		out = make(map[string]bool, len(inferred))
	}
	for id := range inferred {
		out[id] = true
	}
	return out
}

// recordRetractedIDLocked inserts (roomID, messageID) into the confirmed
// tombstone set with per-room (512) and per-workspace (4096) FIFO bounds while
// never evicting confirmed IDs still pending or in-flight for SQLite scrubbing.
func (s *AppStore) recordRetractedIDLocked(roomID, messageID string) {
	if roomID == "" || messageID == "" {
		return
	}
	if s.retractedMessages == nil {
		s.retractedMessages = map[string]map[string]bool{}
	}
	if s.retractedMessages[roomID] == nil {
		s.retractedMessages[roomID] = map[string]bool{}
	}
	if inferred := s.inferredRetractedSeq[roomID]; inferred != nil {
		delete(inferred, messageID)
	}
	if s.retractedMessages[roomID][messageID] {
		return
	}
	s.retractedMessages[roomID][messageID] = true
	s.retractedTotal++
	if s.retractedRoomOrder == nil {
		s.retractedRoomOrder = map[string][]string{}
	}
	s.retractedRoomOrder[roomID] = append(s.retractedRoomOrder[roomID], messageID)
	s.retractedOrder = append(s.retractedOrder, retractedTombstoneEntry{roomID: roomID, messageID: messageID})
	s.enforceRetractedTombstoneCapsLocked(roomID)
}

func (s *AppStore) enforceRetractedTombstoneCapsLocked(roomID string) {
	if roomID != "" && len(s.retractedMessages[roomID]) > maxRetractedPerRoom {
		order := s.retractedRoomOrder[roomID]
		kept := order[:0]
		for _, id := range order {
			if !s.retractedMessages[roomID][id] {
				continue
			}
			if len(s.retractedMessages[roomID]) > maxRetractedPerRoom && !s.isPinnedConfirmedRetractedLocked(roomID, id) {
				delete(s.retractedMessages[roomID], id)
				s.retractedTotal--
				continue
			}
			kept = append(kept, id)
		}
		if len(kept) == 0 {
			delete(s.retractedRoomOrder, roomID)
		} else {
			s.retractedRoomOrder[roomID] = kept
		}
	}
	if s.retractedTotal > maxRetractedPerWorkspace {
		kept := s.retractedOrder[:0]
		for _, entry := range s.retractedOrder {
			rm := s.retractedMessages[entry.roomID]
			if rm == nil || !rm[entry.messageID] {
				continue
			}
			if s.retractedTotal > maxRetractedPerWorkspace && !s.isPinnedConfirmedRetractedLocked(entry.roomID, entry.messageID) {
				delete(rm, entry.messageID)
				s.retractedTotal--
				if len(rm) == 0 {
					delete(s.retractedMessages, entry.roomID)
					delete(s.retractedRoomOrder, entry.roomID)
				}
				continue
			}
			kept = append(kept, entry)
		}
		s.retractedOrder = kept
	}
	if len(s.retractedOrder) > maxRetractedPerWorkspace*2 {
		live := make([]retractedTombstoneEntry, 0, s.retractedTotal)
		for _, entry := range s.retractedOrder {
			if s.retractedMessages[entry.roomID][entry.messageID] {
				live = append(live, entry)
			}
		}
		s.retractedOrder = live
	}
}

func (s *AppStore) recordInferredRetractedIDLocked(roomID, messageID string, snapshotSeq int64) {
	if roomID == "" || messageID == "" {
		return
	}
	if s.isConfirmedRetractedLocked(roomID, messageID) {
		return
	}
	if s.inferredRetractedSeq == nil {
		s.inferredRetractedSeq = map[string]map[string]int64{}
	}
	if s.inferredRetractedSeq[roomID] == nil {
		s.inferredRetractedSeq[roomID] = map[string]int64{}
	}
	if prev, ok := s.inferredRetractedSeq[roomID][messageID]; !ok || snapshotSeq > prev {
		s.inferredRetractedSeq[roomID][messageID] = snapshotSeq
	}
	if len(s.inferredRetractedSeq[roomID]) > maxRetractedPerRoom {
		var oldestID string
		var oldestSeq int64
		first := true
		for id, seq := range s.inferredRetractedSeq[roomID] {
			if first || seq < oldestSeq {
				oldestID = id
				oldestSeq = seq
				first = false
			}
		}
		if oldestID != "" {
			delete(s.inferredRetractedSeq[roomID], oldestID)
		}
	}
}

func (s *AppStore) retractedSetForRoom(roomID string) map[string]bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.retractedSetForRoomLocked(roomID)
}

type pendingRetractedEmit struct {
	scope                  string
	tenantID               string
	cache                  *cache.Store
	gen                    uint64
	roomID                 string
	unhydratedDraftCleared bool
	fallbackDraft          string
	fallbackMeta           RoomDraftMeta
	batchWithdrawn         map[string]bool
	ev                     RetractedMessageEvent
}

type retractionPostLockEffects struct {
	ev                     RetractedMessageEvent
	shouldNotify           bool
	hasEmit                bool
	emitItem               pendingRetractedEmit
	scope                  string
	tenantID               string
	cache                  *cache.Store
	gen                    uint64
	roomID                 string
	unhydratedDraftCleared bool
	fallbackDraft          string
	fallbackMeta           RoomDraftMeta
	batchWithdrawn         map[string]bool
	scrubCtx               context.Context
	scrubbedSurviving      []api.Message
}

func cloneRetractedMessageEvent(ev RetractedMessageEvent) RetractedMessageEvent {
	if ev.MessageIDs != nil {
		ev.MessageIDs = append([]string(nil), ev.MessageIDs...)
	}
	return ev
}

func (s *AppStore) snapshotLiveEventDraftLocked(
	rid string,
	unhydratedDraftCleared bool,
	fallbackDraft string,
	fallbackMeta RoomDraftMeta,
	batchWithdrawn map[string]bool,
) (string, RoomDraftMeta) {
	liveDraft := s.roomDrafts[rid]
	rawMeta := s.roomDraftMeta[rid]
	liveMeta := RoomDraftMeta{
		ReplyToID:        rawMeta.ReplyToID,
		InlineQuotes:     append([]InlineQuote(nil), rawMeta.InlineQuotes...),
		TargetComputerID: rawMeta.TargetComputerID,
	}
	liveWithdrawn := mergeRetractedSets(s.retractedSetForRoomLocked(rid), batchWithdrawn)
	if unhydratedDraftCleared && s.roomDraftSeq[rid] == 0 && liveDraft == "" &&
		liveMeta.ReplyToID == "" && len(liveMeta.InlineQuotes) == 0 && liveMeta.TargetComputerID == "" {
		if len(liveWithdrawn) > 0 && (fallbackDraft != "" || fallbackMeta.ReplyToID != "" || len(fallbackMeta.InlineQuotes) > 0 || fallbackMeta.TargetComputerID != "") {
			d, m, _, _ := CleanDraftForRetracted(fallbackDraft, fallbackMeta, liveWithdrawn)
			return d, m
		}
		return fallbackDraft, fallbackMeta
	}
	if len(liveWithdrawn) > 0 && (liveDraft != "" || liveMeta.ReplyToID != "" || len(liveMeta.InlineQuotes) > 0 || liveMeta.TargetComputerID != "") {
		liveDraft, liveMeta, _, _ = CleanDraftForRetracted(liveDraft, liveMeta, liveWithdrawn)
	}
	return liveDraft, liveMeta
}

func (s *AppStore) enqueueRetractedEmit(item pendingRetractedEmit) {
	item.ev = cloneRetractedMessageEvent(item.ev)
	s.retractedEmitMu.Lock()
	s.retractedEmitQueue = append(s.retractedEmitQueue, item)
	s.retractedEmitMu.Unlock()
}

func (s *AppStore) popNextRetractedEmitLocked() (pendingRetractedEmit, bool) {
	if len(s.retractedEmitQueue) == 0 {
		return pendingRetractedEmit{}, false
	}
	item := s.retractedEmitQueue[0]
	s.retractedEmitQueue[0] = pendingRetractedEmit{}
	s.retractedEmitQueue = s.retractedEmitQueue[1:]
	if len(s.retractedEmitQueue) == 0 {
		s.retractedEmitQueue = nil
	}
	return item, true
}

func (s *AppStore) deliverRetractedEmitItem(item pendingRetractedEmit) {
	s.mu.RLock()
	emitSame := s.sameWorkspaceCacheLocked(item.scope, item.tenantID, item.cache, item.gen)
	cb := s.onMessageRetracted
	ev := cloneRetractedMessageEvent(item.ev)
	if emitSame {
		ev.WorkspaceGeneration = s.workspaceGen
		liveDraft, liveMeta := s.snapshotLiveEventDraftLocked(
			item.roomID,
			item.unhydratedDraftCleared,
			item.fallbackDraft,
			item.fallbackMeta,
			item.batchWithdrawn,
		)
		ev.DraftText = liveDraft
		ev.DraftReplyToID = liveMeta.ReplyToID
	}
	s.mu.RUnlock()
	if emitSame && cb != nil {
		cb(ev)
	}
}

func (s *AppStore) deliverRetractedEmitItemSafe(item pendingRetractedEmit) {
	defer func() {
		_ = recover()
	}()
	s.deliverRetractedEmitItem(item)
}

func (s *AppStore) drainRetractedEmitQueueSafe() {
	s.retractedEmitMu.Lock()
	if s.retractedEmitActive || len(s.retractedEmitQueue) == 0 {
		s.retractedEmitMu.Unlock()
		return
	}
	s.retractedEmitActive = true
	s.retractedEmitMu.Unlock()

	active := true
	defer func() {
		if active {
			s.retractedEmitMu.Lock()
			s.retractedEmitActive = false
			s.retractedEmitMu.Unlock()
		}
	}()
	for {
		s.retractedEmitMu.Lock()
		item, ok := s.popNextRetractedEmitLocked()
		if !ok {
			s.retractedEmitActive = false
			active = false
			s.retractedEmitMu.Unlock()
			return
		}
		s.retractedEmitMu.Unlock()
		s.deliverRetractedEmitItemSafe(item)
	}
}

// drainRetractedEmitQueue delivers queued RetractedMessageEvents strictly in
// FIFO order with ZERO locks held across the callback so same-goroutine or
// cross-goroutine re-entry from HostBridge.OnEvent never deadlocks. If a
// callback panics while subsequent events are queued, remaining queued events
// are drained with per-delivery secondary-panic isolation so all queued items
// still deliver, retractedEmitActive resets to false with an empty queue, and
// the original panic continues unwinding unchanged.
func (s *AppStore) drainRetractedEmitQueue() {
	s.retractedEmitMu.Lock()
	if s.retractedEmitActive || len(s.retractedEmitQueue) == 0 {
		s.retractedEmitMu.Unlock()
		return
	}
	s.retractedEmitActive = true
	s.retractedEmitMu.Unlock()

	active := true
	// Outermost defer guarantees retractedEmitActive resets even if an
	// unexpected unwind skips the inner defer.
	defer func() {
		if active {
			s.retractedEmitMu.Lock()
			s.retractedEmitActive = false
			s.retractedEmitMu.Unlock()
		}
	}()
	// Inner defer runs first on panic unwind: drains any remaining queued items
	// with per-delivery panic isolation while keeping retractedEmitActive=true,
	// then lets the original panic keep unwinding to the caller's recover().
	defer func() {
		if !active {
			return
		}
		for {
			s.retractedEmitMu.Lock()
			item, ok := s.popNextRetractedEmitLocked()
			if !ok {
				s.retractedEmitActive = false
				active = false
				s.retractedEmitMu.Unlock()
				return
			}
			s.retractedEmitMu.Unlock()
			s.deliverRetractedEmitItemSafe(item)
		}
	}()

	for {
		s.retractedEmitMu.Lock()
		item, ok := s.popNextRetractedEmitLocked()
		if !ok {
			s.retractedEmitActive = false
			active = false
			s.retractedEmitMu.Unlock()
			return
		}
		s.retractedEmitMu.Unlock()
		s.deliverRetractedEmitItem(item)
	}
}

func (s *AppStore) runRetractionPostLockEffects(eff retractionPostLockEffects) RetractedMessageEvent {
	if eff.hasEmit {
		// Enqueue strictly BEFORE s.notify() and external embedding (and strictly
		// AFTER any messageDrainMu release) so synchronous retractions invoked
		// inside SetNotifier always enqueue behind this event ([A, B]).
		s.enqueueRetractedEmit(eff.emitItem)
		drained := false
		defer func() {
			if !drained {
				s.drainRetractedEmitQueueSafe()
			}
		}()
		if len(eff.scrubbedSurviving) > 0 {
			s.refreshScrubbedMessageEmbeddings(eff.scrubCtx, eff.scope, eff.tenantID, eff.cache, eff.gen, eff.scrubbedSurviving)
		}
		if eff.shouldNotify && s.sameWorkspaceCache(eff.scope, eff.tenantID, eff.cache, eff.gen) {
			s.notify()
		}
		drained = true
		s.drainRetractedEmitQueue()
		s.mu.RLock()
		if s.sameWorkspaceCacheLocked(eff.scope, eff.tenantID, eff.cache, eff.gen) {
			eff.ev.WorkspaceGeneration = s.workspaceGen
			liveDraft, liveMeta := s.snapshotLiveEventDraftLocked(
				eff.roomID,
				eff.unhydratedDraftCleared,
				eff.fallbackDraft,
				eff.fallbackMeta,
				eff.batchWithdrawn,
			)
			eff.ev.DraftText = liveDraft
			eff.ev.DraftReplyToID = liveMeta.ReplyToID
		}
		s.mu.RUnlock()
		return cloneRetractedMessageEvent(eff.ev)
	}
	if len(eff.scrubbedSurviving) > 0 {
		s.refreshScrubbedMessageEmbeddings(eff.scrubCtx, eff.scope, eff.tenantID, eff.cache, eff.gen, eff.scrubbedSurviving)
	}
	if eff.shouldNotify && s.sameWorkspaceCache(eff.scope, eff.tenantID, eff.cache, eff.gen) {
		s.notify()
	}
	return cloneRetractedMessageEvent(eff.ev)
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

func (s *AppStore) recordPendingCacheScrubWithModeLocked(roomID string, ids []string, confirmed bool) {
	if roomID == "" || len(ids) == 0 {
		return
	}
	if s.pendingCacheScrubs == nil {
		s.pendingCacheScrubs = map[string]map[string]bool{}
	}
	if s.pendingCacheScrubs[roomID] == nil {
		s.pendingCacheScrubs[roomID] = map[string]bool{}
	}
	if confirmed {
		if s.pendingCacheScrubConfirmed == nil {
			s.pendingCacheScrubConfirmed = map[string]map[string]bool{}
		}
		if s.pendingCacheScrubConfirmed[roomID] == nil {
			s.pendingCacheScrubConfirmed[roomID] = map[string]bool{}
		}
	}
	// Never evict unflushed pending scrub IDs at a fixed cap; retain every ID
	// until SQLite confirms scrub completion (cache queries chunk by 500).
	for _, id := range ids {
		s.pendingCacheScrubs[roomID][id] = true
		if confirmed {
			s.pendingCacheScrubConfirmed[roomID][id] = true
		}
	}
}

func (s *AppStore) recordInFlightCacheScrubLocked(roomID string, ids []string, confirmed bool) {
	if roomID == "" || len(ids) == 0 {
		return
	}
	if s.inFlightCacheScrubs == nil {
		s.inFlightCacheScrubs = map[string]map[string]int{}
	}
	if s.inFlightCacheScrubs[roomID] == nil {
		s.inFlightCacheScrubs[roomID] = map[string]int{}
	}
	if confirmed {
		if s.inFlightCacheScrubConfirmed == nil {
			s.inFlightCacheScrubConfirmed = map[string]map[string]int{}
		}
		if s.inFlightCacheScrubConfirmed[roomID] == nil {
			s.inFlightCacheScrubConfirmed[roomID] = map[string]int{}
		}
	}
	for _, id := range ids {
		s.inFlightCacheScrubs[roomID][id]++
		if confirmed {
			s.inFlightCacheScrubConfirmed[roomID][id]++
		}
	}
}

func (s *AppStore) completeInFlightCacheScrubLocked(
	scope string,
	tenantID string,
	cs *cache.Store,
	gen uint64,
	roomID string,
	ids []string,
	confirmed bool,
	persistPending bool,
) {
	if s.workspaceScope == scope {
		if s.inFlightCacheScrubs[roomID] != nil {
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
		if confirmed && s.inFlightCacheScrubConfirmed[roomID] != nil {
			for _, id := range ids {
				if n := s.inFlightCacheScrubConfirmed[roomID][id]; n <= 1 {
					delete(s.inFlightCacheScrubConfirmed[roomID], id)
				} else {
					s.inFlightCacheScrubConfirmed[roomID][id] = n - 1
				}
			}
			if len(s.inFlightCacheScrubConfirmed[roomID]) == 0 {
				delete(s.inFlightCacheScrubConfirmed, roomID)
			}
		}
	}
	if !persistPending {
		if confirmed && s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
			s.enforceRetractedTombstoneCapsLocked(roomID)
		}
		return
	}
	if s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
		s.recordPendingCacheScrubWithModeLocked(roomID, ids, confirmed)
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
	if confirmed {
		if s.workspacePendingScrubConfirmed == nil {
			s.workspacePendingScrubConfirmed = make(map[string]map[string]map[string]bool)
		}
		if s.workspacePendingScrubConfirmed[scope] == nil {
			s.workspacePendingScrubConfirmed[scope] = make(map[string]map[string]bool)
		}
		if s.workspacePendingScrubConfirmed[scope][roomID] == nil {
			s.workspacePendingScrubConfirmed[scope][roomID] = make(map[string]bool, len(ids))
		}
		for _, id := range ids {
			s.workspacePendingScrubConfirmed[scope][roomID][id] = true
		}
	}
}

func (s *AppStore) preservePendingScrubsForScopeLocked(scope string) {
	if strings.TrimSpace(scope) == "" {
		return
	}
	mergedAll := mergePendingScrubMaps(nil, s.pendingCacheScrubs)
	mergedAll = mergeInFlightScrubsInto(mergedAll, s.inFlightCacheScrubs)
	if len(mergedAll) > 0 {
		if s.workspacePendingCacheScrubs == nil {
			s.workspacePendingCacheScrubs = make(map[string]map[string]map[string]bool)
		}
		s.workspacePendingCacheScrubs[scope] = mergePendingScrubMaps(s.workspacePendingCacheScrubs[scope], mergedAll)
	}
	mergedConf := mergePendingScrubMaps(nil, s.pendingCacheScrubConfirmed)
	mergedConf = mergeInFlightScrubsInto(mergedConf, s.inFlightCacheScrubConfirmed)
	if len(mergedConf) > 0 {
		if s.workspacePendingScrubConfirmed == nil {
			s.workspacePendingScrubConfirmed = make(map[string]map[string]map[string]bool)
		}
		s.workspacePendingScrubConfirmed[scope] = mergePendingScrubMaps(s.workspacePendingScrubConfirmed[scope], mergedConf)
	}
}

func (s *AppStore) restorePendingScrubsForScopeLocked(scope string) bool {
	if strings.TrimSpace(scope) == "" {
		return false
	}
	saved := s.workspacePendingCacheScrubs[scope]
	savedConf := s.workspacePendingScrubConfirmed[scope]
	delete(s.workspacePendingCacheScrubs, scope)
	delete(s.workspacePendingScrubConfirmed, scope)
	changed := false
	for rid, idSet := range saved {
		ids := sortedIDsFromSet(idSet)
		if len(ids) == 0 {
			continue
		}
		confSet := savedConf[rid]
		var confIDs, infIDs []string
		for _, id := range ids {
			if confSet != nil && confSet[id] {
				confIDs = append(confIDs, id)
			} else {
				infIDs = append(infIDs, id)
			}
		}
		if len(confIDs) > 0 {
			s.recordPendingCacheScrubWithModeLocked(rid, confIDs, true)
			for _, id := range confIDs {
				s.recordRetractedIDLocked(rid, id)
			}
			if s.scrubLiveRoomStateForPendingIDsLocked(rid, confIDs, true) {
				changed = true
			}
		}
		if len(infIDs) > 0 {
			// Inferred-only retractions must NEVER be promoted into confirmed
			// s.retractedMessages so a live message on a newer page stays visible.
			s.recordPendingCacheScrubWithModeLocked(rid, infIDs, false)
			if s.scrubLiveRoomStateForPendingIDsLocked(rid, infIDs, false) {
				changed = true
			}
		}
	}
	return changed
}

func (s *AppStore) scrubLiveRoomStateForPendingIDsLocked(roomID string, ids []string, confirmed bool) bool {
	if roomID == "" || len(ids) == 0 {
		return false
	}
	idSet := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id != "" {
			idSet[id] = true
		}
	}
	if len(idSet) == 0 {
		return false
	}
	changed := false
	allWithdrawn := mergeRetractedSets(s.retractedSetForRoomLocked(roomID), idSet)
	curDraft := s.roomDrafts[roomID]
	curMeta := s.roomDraftMeta[roomID]
	if curDraft != "" || curMeta.ReplyToID != "" || len(curMeta.InlineQuotes) > 0 || curMeta.TargetComputerID != "" {
		nextDraft, nextMeta, bodyCh, replyCh := CleanDraftForRetracted(curDraft, curMeta, allWithdrawn)
		if bodyCh || replyCh || nextDraft != curDraft || nextMeta.ReplyToID != curMeta.ReplyToID || len(nextMeta.InlineQuotes) != len(curMeta.InlineQuotes) {
			if nextDraft == "" {
				delete(s.roomDrafts, roomID)
			} else {
				s.roomDrafts[roomID] = nextDraft
			}
			if nextMeta.ReplyToID == "" && len(nextMeta.InlineQuotes) == 0 && nextMeta.TargetComputerID == "" {
				delete(s.roomDraftMeta, roomID)
			} else {
				if s.roomDraftMeta == nil {
					s.roomDraftMeta = map[string]RoomDraftMeta{}
				}
				s.roomDraftMeta[roomID] = nextMeta
			}
			s.roomDraftSeq[roomID]++
			changed = true
		}
	}
	if !confirmed {
		return changed
	}
	if existing := s.roomMessages[roomID]; len(existing) > 0 {
		kept := make([]api.Message, 0, len(existing))
		for _, m := range existing {
			if allWithdrawn[m.ID] {
				changed = true
				continue
			}
			scrubbed := scrubMessageQuoteRefs(m, allWithdrawn)
			if messageQuoteRefChanged(m, scrubbed) {
				changed = true
			}
			kept = append(kept, scrubbed)
		}
		s.roomMessages[roomID] = kept
	}
	if pins := s.roomPins[roomID]; len(pins) > 0 {
		keptPins := make([]api.Message, 0, len(pins))
		for _, p := range pins {
			if allWithdrawn[p.ID] {
				changed = true
				continue
			}
			scrubbed := scrubMessageQuoteRefs(p, allWithdrawn)
			if messageQuoteRefChanged(p, scrubbed) {
				changed = true
			}
			keptPins = append(keptPins, scrubbed)
		}
		s.roomPins[roomID] = keptPins
	}
	for i := range s.rooms {
		if s.rooms[i].ID == roomID && s.rooms[i].LatestMessage != nil &&
			(isRetractedMessageKind(s.rooms[i].LatestMessage.MessageKind) || allWithdrawn[strings.TrimSpace(s.rooms[i].LatestMessage.ID)]) {
			s.rooms[i].LatestMessage = s.latestCleanRoomMessageSummaryLocked(roomID, allWithdrawn)
			changed = true
		}
	}
	return changed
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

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

func (s *AppStore) retractedSetForRoomLocked(roomID string) map[string]bool {
	confirmed := s.retractedMessages[roomID]
	inferred := s.inferredRetractedSeq[roomID]
	if len(confirmed) == 0 && len(inferred) == 0 {
		return nil
	}
	out := make(map[string]bool, len(confirmed)+len(inferred))
	for id, v := range confirmed {
		if v {
			out[id] = true
		}
	}
	for id := range inferred {
		out[id] = true
	}
	return out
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

func (s *AppStore) flushPendingCacheScrubsUnderCacheMu(ctx context.Context, session OutboxSession, cs *cache.Store) ([]api.Message, context.Context, bool, error) {
	if cs == nil {
		return nil, nil, false, nil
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
		return nil, nil, false, nil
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
		return nil, nil, false, nil
	}

	var (
		firstErr   error
		surviving  []api.Message
		reconciled bool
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
		roomSurviving, err := cs.ScrubRetractedRoomDataWithoutEmbedding(scrubCtx, job.roomID, job.liveIDs, job.room)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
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
		if _, _, _, _, draftErr := s.syncRoomDraftToCacheUnderCacheMu(scrubCtx, cs, scope, tenantID, gen, job.roomID, job.withSet); draftErr != nil {
			if firstErr == nil {
				firstErr = draftErr
			}
			continue
		}
		s.outboxMu.Lock()
		_, _, outboxErr := s.scrubOutboxRowsUnderOutboxMu(scrubCtx, scope, job.tenant, cs, gen, job.roomID, job.withSet)
		s.outboxMu.Unlock()
		if outboxErr != nil {
			if firstErr == nil {
				firstErr = outboxErr
			}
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
			}
		}
		s.mu.Unlock()
	}
	return surviving, scrubCtx, reconciled, firstErr
}

func (s *AppStore) runPendingScrubEffects(session OutboxSession, eff pendingScrubEffects) {
	if eff.needsNotify {
		s.notify()
	}
	if len(eff.surviving) > 0 && session.Cache != nil {
		s.refreshScrubbedMessageEmbeddings(eff.scrubCtx, session.Scope, session.TenantID, session.Cache, session.Generation, eff.surviving)
	}
}

// reconcilePendingCacheScrubsCore loads confirmed pending tombstones from
// SQLite retracted_messages, scrubs live RAM drafts/messages/pins, and flushes
// pure-SQLite scrubs under cacheWriteMu without invoking s.notify() or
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
		surviving  []api.Message
		scrubCtx   context.Context
		reconciled bool
	)
	if hasPending {
		s.cacheWriteMu.Lock()
		surviving, scrubCtx, reconciled, _ = s.flushPendingCacheScrubsUnderCacheMu(opCtx, session, cs)
		s.cacheWriteMu.Unlock()
	}
	return pendingScrubEffects{
		needsNotify: ramChanged || reconciled,
		surviving:   surviving,
		scrubCtx:    scrubCtx,
	}, nil
}

func (s *AppStore) reconcilePendingCacheScrubsOnMount(ctx context.Context, session OutboxSession, cs *cache.Store) (int, error) {
	eff, err := s.reconcilePendingCacheScrubsCore(ctx, session, cs)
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
	_, _, _, _ = s.flushPendingCacheScrubsUnderCacheMu(s.closeContext(), session, session.Cache)
	s.cacheWriteMu.Unlock()
}

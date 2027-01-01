package state

import (
	"context"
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

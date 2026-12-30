package state

import (
	"context"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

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
	s.retractedEmitMu.Lock()
	s.retractedEmitQueue = append(s.retractedEmitQueue, item)
	s.retractedEmitMu.Unlock()
}

// drainRetractedEmitQueue delivers queued RetractedMessageEvents strictly in
// FIFO order with ZERO locks held across the callback so same-goroutine or
// cross-goroutine re-entry from HostBridge.OnEvent never deadlocks.
func (s *AppStore) drainRetractedEmitQueue() {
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
		if len(s.retractedEmitQueue) == 0 {
			s.retractedEmitActive = false
			active = false
			s.retractedEmitMu.Unlock()
			return
		}
		item := s.retractedEmitQueue[0]
		s.retractedEmitQueue[0] = pendingRetractedEmit{}
		s.retractedEmitQueue = s.retractedEmitQueue[1:]
		if len(s.retractedEmitQueue) == 0 {
			s.retractedEmitQueue = nil
		}
		s.retractedEmitMu.Unlock()

		s.mu.RLock()
		emitSame := s.sameWorkspaceCacheLocked(item.scope, item.tenantID, item.cache, item.gen)
		cb := s.onMessageRetracted
		ev := item.ev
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
}

func (s *AppStore) runRetractionPostLockEffects(eff retractionPostLockEffects) RetractedMessageEvent {
	if len(eff.scrubbedSurviving) > 0 {
		s.refreshScrubbedMessageEmbeddings(eff.scrubCtx, eff.scope, eff.tenantID, eff.cache, eff.gen, eff.scrubbedSurviving)
	}
	if eff.shouldNotify && s.sameWorkspaceCache(eff.scope, eff.tenantID, eff.cache, eff.gen) {
		s.notify()
	}
	if eff.hasEmit {
		s.enqueueRetractedEmit(eff.emitItem)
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
	}
	return eff.ev
}

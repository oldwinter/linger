package state

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

func scrubMessageQuoteRefs(msg api.Message, withdrawn map[string]bool) api.Message {
	if len(withdrawn) == 0 {
		return msg
	}
	if msg.ReplyToMessageID != nil && withdrawn[strings.TrimSpace(*msg.ReplyToMessageID)] {
		msg.ReplyToMessageID = nil
	}
	if len(msg.ContextMessages) > 0 {
		kept := make([]api.MessageContextPreview, 0, len(msg.ContextMessages))
		for _, ctxMsg := range msg.ContextMessages {
			if withdrawn[strings.TrimSpace(ctxMsg.MessageID)] {
				continue
			}
			kept = append(kept, ctxMsg)
		}
		msg.ContextMessages = kept
	}
	return msg
}

func latestMessageSummaryFrom(m api.Message) *api.LatestMessageSummary {
	var seq int64
	if m.RoomSeq != nil {
		seq = *m.RoomSeq
	}
	return &api.LatestMessageSummary{
		ID:          m.ID,
		RoomSeq:     seq,
		RawMessage:  m.RawMessage,
		MessageKind: m.MessageKind,
		Author:      m.Author,
		CreatedAt:   m.CreatedAt,
	}
}

func isRetractedMessageKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "hidden", "withdrawn", "deleted":
		return true
	default:
		return false
	}
}

func (s *AppStore) latestCleanRoomMessageSummaryLocked(roomID string, withdrawn map[string]bool) *api.LatestMessageSummary {
	msgs := s.roomMessages[roomID]
	for j := len(msgs) - 1; j >= 0; j-- {
		m := msgs[j]
		if m.IsRetracted() || withdrawn[strings.TrimSpace(m.ID)] {
			continue
		}
		return latestMessageSummaryFrom(scrubMessageQuoteRefs(m, withdrawn))
	}
	return nil
}

func (s *AppStore) scrubRoomsForCacheLocked(rooms []api.RoomListItem) []api.RoomListItem {
	scrubbed := make([]api.RoomListItem, len(rooms))
	for i, rm := range rooms {
		if rm.LatestMessage != nil {
			tombstones := s.retractedSetForRoomLocked(rm.ID)
			if isRetractedMessageKind(rm.LatestMessage.MessageKind) || tombstones[strings.TrimSpace(rm.LatestMessage.ID)] {
				rm.LatestMessage = s.latestCleanRoomMessageSummaryLocked(rm.ID, tombstones)
			}
		}
		scrubbed[i] = rm
	}
	return scrubbed
}

// reconcileRoomsForCacheLocked resolves rooms strictly from live RAM s.rooms
// while also applying live tombstones so a stale pre-callback refresh slice
// can never resurrect a retracted preview in SQLite after 512-FIFO eviction.
func (s *AppStore) reconcileRoomsForCacheLocked(rooms []api.RoomListItem) []api.RoomListItem {
	liveByID := make(map[string]api.RoomListItem, len(s.rooms))
	for _, live := range s.rooms {
		liveByID[live.ID] = live
	}
	reconciled := make([]api.RoomListItem, 0, len(rooms))
	for _, rm := range rooms {
		live, ok := liveByID[rm.ID]
		if !ok {
			continue
		}
		if live.LatestMessage != nil {
			tombstones := s.retractedSetForRoomLocked(live.ID)
			if isRetractedMessageKind(live.LatestMessage.MessageKind) || tombstones[strings.TrimSpace(live.LatestMessage.ID)] {
				live.LatestMessage = s.latestCleanRoomMessageSummaryLocked(live.ID, tombstones)
			}
		}
		reconciled = append(reconciled, live)
	}
	return reconciled
}

func (s *AppStore) liveScrubbedRoomCopyLocked(roomID string, withdrawn map[string]bool) *api.RoomListItem {
	for i := range s.rooms {
		if s.rooms[i].ID != roomID {
			continue
		}
		cp := s.rooms[i]
		if cp.LatestMessage != nil && (isRetractedMessageKind(cp.LatestMessage.MessageKind) || withdrawn[strings.TrimSpace(cp.LatestMessage.ID)]) {
			cp.LatestMessage = s.latestCleanRoomMessageSummaryLocked(roomID, withdrawn)
		}
		return &cp
	}
	return nil
}

func (s *AppStore) filterMessagesAgainstTombstonesLocked(roomID string, msgs []api.Message) []api.Message {
	if len(msgs) == 0 {
		return nil
	}
	tombstones := s.retractedSetForRoomLocked(roomID)
	out := make([]api.Message, 0, len(msgs))
	for _, m := range msgs {
		if m.IsRetracted() {
			if m.ID != "" {
				s.recordRetractedIDLocked(roomID, m.ID)
				tombstones = s.retractedSetForRoomLocked(roomID)
			}
			continue
		}
		if len(tombstones) > 0 && tombstones[m.ID] {
			continue
		}
		out = append(out, scrubMessageQuoteRefs(m, tombstones))
	}
	return out
}

func (s *AppStore) filterMessagesReadOnlyLocked(roomID string, msgs []api.Message) []api.Message {
	if len(msgs) == 0 {
		return nil
	}
	tombstones := s.retractedSetForRoomLocked(roomID)
	out := make([]api.Message, 0, len(msgs))
	for _, m := range msgs {
		if m.IsRetracted() {
			continue
		}
		if len(tombstones) > 0 && tombstones[m.ID] {
			continue
		}
		out = append(out, scrubMessageQuoteRefs(m, tombstones))
	}
	return out
}

func (s *AppStore) filterPageMessagesLocked(roomID string, page api.MessagePage) []api.Message {
	if len(page.Items) == 0 {
		return nil
	}
	inferred := s.inferredRetractedSeq[roomID]
	if len(inferred) > 0 && page.SnapshotRoomSeq > 0 {
		for _, m := range page.Items {
			if m.ID == "" || m.IsRetracted() || s.isConfirmedRetractedLocked(roomID, m.ID) {
				continue
			}
			if infSeq, ok := inferred[m.ID]; ok && page.SnapshotRoomSeq > infSeq {
				delete(inferred, m.ID)
			}
		}
	}
	return s.filterMessagesAgainstTombstonesLocked(roomID, page.Items)
}

func (s *AppStore) detectRetractedInPageLocked(roomID string, page api.MessagePage) (confirmedIDs, inferredIDs []string) {
	seenConfirmed := make(map[string]bool)
	seenInferred := make(map[string]bool)
	addConfirmed := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seenConfirmed[id] {
			return
		}
		seenConfirmed[id] = true
		confirmedIDs = append(confirmedIDs, id)
	}
	addInferred := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seenConfirmed[id] || seenInferred[id] {
			return
		}
		seenInferred[id] = true
		inferredIDs = append(inferredIDs, id)
	}

	present := make(map[string]bool, len(page.Items))
	for _, m := range page.Items {
		if m.IsRetracted() {
			addConfirmed(m.ID)
			continue
		}
		if m.ID != "" {
			present[m.ID] = true
		}
	}

	prev := s.roomMessages[roomID]
	if len(prev) == 0 {
		return confirmedIDs, inferredIDs
	}

	var windowMinSeq int64
	bounded := false
	if !page.Page.HasMore {
		windowMinSeq = 0
		bounded = true
	} else if len(page.Items) > 0 && page.Items[0].RoomSeq != nil {
		windowMinSeq = *page.Items[0].RoomSeq
		bounded = true
	}
	if !bounded {
		return confirmedIDs, inferredIDs
	}

	for _, old := range prev {
		if old.ID == "" || present[old.ID] {
			continue
		}
		if old.RoomSeq != nil {
			if *old.RoomSeq >= windowMinSeq && (page.SnapshotRoomSeq == 0 || *old.RoomSeq <= page.SnapshotRoomSeq) {
				addInferred(old.ID)
			}
		} else if !page.Page.HasMore {
			addInferred(old.ID)
		}
	}
	return confirmedIDs, inferredIDs
}

func (s *AppStore) retryPendingCacheScrubs(ctx context.Context) error {
	s.mu.RLock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	s.mu.RUnlock()
	if cs == nil {
		return nil
	}
	eff, listErr := s.reconcilePendingCacheScrubsCore(ctx, session, cs)
	if listErr != nil {
		return listErr
	}
	var flushErr error
	if s.PendingCacheScrubCount() > 0 {
		s.cacheWriteMu.Lock()
		surviving, scrubCtx, reconciled, cacheMutated, err := s.flushPendingCacheScrubsUnderCacheMu(ctx, session, cs)
		s.cacheWriteMu.Unlock()
		flushErr = err
		if reconciled {
			eff.needsNotify = true
		}
		if cacheMutated {
			eff.cacheMutated = true
		}
		if len(surviving) > 0 {
			eff.surviving = append(eff.surviving, surviving...)
			eff.scrubCtx = scrubCtx
		}
	}
	if eff.cacheMutated {
		s.RefreshCacheStats(s.closeContext(), session)
	}
	s.runPendingScrubEffects(session, eff)
	return flushErr
}

func (s *AppStore) maybeFlushPendingCacheScrubs(ctx context.Context, session OutboxSession, cs *cache.Store) {
	if cs == nil || s.PendingCacheScrubCount() == 0 {
		return
	}
	s.cacheWriteMu.Lock()
	surviving, scrubCtx, reconciled, cacheMutated, _ := s.flushPendingCacheScrubsUnderCacheMu(ctx, session, cs)
	s.cacheWriteMu.Unlock()
	if cacheMutated {
		s.RefreshCacheStats(s.closeContext(), session)
	}
	if reconciled {
		s.notify()
	}
	if len(surviving) > 0 {
		s.refreshScrubbedMessageEmbeddings(scrubCtx, session.Scope, session.TenantID, cs, session.Generation, surviving)
	}
}

func (s *AppStore) recordPendingCacheScrubLocked(roomID string, ids []string) {
	s.recordPendingCacheScrubWithModeLocked(roomID, ids, true)
}

func (s *AppStore) applyRetractionsForSession(
	ctx context.Context,
	session OutboxSession,
	roomID string,
	messageIDs []string,
	notifyUser bool,
) RetractedMessageEvent {
	return s.applyRetractionsWithMode(ctx, session, roomID, messageIDs, true, 0, notifyUser)
}

func (s *AppStore) applyPageRetractionsForSession(
	ctx context.Context,
	session OutboxSession,
	roomID string,
	confirmedIDs []string,
	inferredIDs []string,
	snapshotSeq int64,
	notifyUser bool,
) RetractedMessageEvent {
	if len(inferredIDs) == 0 {
		return s.applyRetractionsWithMode(ctx, session, roomID, confirmedIDs, true, snapshotSeq, notifyUser)
	}
	if len(confirmedIDs) > 0 {
		s.applyRetractionsWithMode(ctx, session, roomID, confirmedIDs, true, snapshotSeq, false)
	}
	combined := append(append([]string(nil), confirmedIDs...), inferredIDs...)
	return s.applyRetractionsWithMode(ctx, session, roomID, combined, false, snapshotSeq, notifyUser)
}

func (s *AppStore) applyRetractionsWithMode(
	ctx context.Context,
	session OutboxSession,
	roomID string,
	messageIDs []string,
	confirmed bool,
	inferredSeq int64,
	notifyUser bool,
) RetractedMessageEvent {
	eff := s.applyRetractionsPhase1And2Only(ctx, session, roomID, messageIDs, confirmed, inferredSeq, notifyUser)
	return s.runRetractionPostLockEffects(eff)
}

func (s *AppStore) applyRetractionsPhase1And2Only(
	ctx context.Context,
	session OutboxSession,
	roomID string,
	messageIDs []string,
	confirmed bool,
	inferredSeq int64,
	notifyUser bool,
) retractionPostLockEffects {
	if ctx != nil && ctx.Err() != nil && !errors.Is(context.Cause(ctx), errWorkspaceSessionBoundCanceled) {
		return retractionPostLockEffects{}
	}
	rid := strings.TrimSpace(roomID)
	ids := normalizeIDList(messageIDs)
	if rid == "" || len(ids) == 0 {
		return retractionPostLockEffects{}
	}
	withdrawn := make(map[string]bool, len(ids))
	for _, id := range ids {
		withdrawn[id] = true
	}

	// Phase 1 (immediate, never waits on cacheWriteMu or slow embedder I/O):
	// acquire outboxMu -> s.mu to publish tombstones, cancel matching in-flight
	// sends, scrub in-memory state, and scrub SQLite outbox_queue rows atomically.
	s.outboxMu.Lock()
	s.mu.Lock()
	if s.biometricLocked {
		s.mu.Unlock()
		s.outboxMu.Unlock()
		return retractionPostLockEffects{}
	}
	cur := s.outboxSessionLocked()
	if s.workspaceGen != 0 || session.Scope != "" || session.Generation != 0 {
		if !s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation) ||
			(session.connGen != 0 && cur.connGen != session.connGen) {
			s.mu.Unlock()
			s.outboxMu.Unlock()
			return retractionPostLockEffects{}
		}
	}
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	// Pin active in-flight confirmed IDs BEFORE recordRetractedIDLocked so large
	// batches (> maxRetractedPerRoom == 512) never evict earlier batch IDs while
	// SQLite outbox/draft/message scrubs are still in flight.
	if cs != nil {
		s.recordInFlightCacheScrubLocked(rid, ids, confirmed)
	}
	for _, id := range ids {
		if confirmed {
			s.recordRetractedIDLocked(rid, id)
		} else {
			s.recordInferredRetractedIDLocked(rid, id, inferredSeq)
		}
	}
	// Always union the full active batch with retained tombstones so batches
	// exceeding the 512-entry per-room FIFO cap never drop earlier batch IDs.
	allWithdrawn := mergeRetractedSets(s.retractedSetForRoomLocked(rid), withdrawn)
	withdrawnSnapshot := make(map[string]bool, len(allWithdrawn))
	for id, v := range allWithdrawn {
		withdrawnSnapshot[id] = v
	}

	// Cancel any in-flight online or outbox sends referencing these withdrawn IDs.
	s.cancelInFlightSendsLocked(rid, withdrawnSnapshot)

	timelineRemoved := 0
	if existing := s.roomMessages[rid]; len(existing) > 0 {
		kept := make([]api.Message, 0, len(existing))
		for _, m := range existing {
			if withdrawn[m.ID] || allWithdrawn[m.ID] {
				timelineRemoved++
				continue
			}
			kept = append(kept, scrubMessageQuoteRefs(m, allWithdrawn))
		}
		s.roomMessages[rid] = kept
	}

	for i := range s.rooms {
		if s.rooms[i].ID == rid && s.rooms[i].LatestMessage != nil &&
			(isRetractedMessageKind(s.rooms[i].LatestMessage.MessageKind) || allWithdrawn[strings.TrimSpace(s.rooms[i].LatestMessage.ID)]) {
			s.rooms[i].LatestMessage = s.latestCleanRoomMessageSummaryLocked(rid, allWithdrawn)
		}
	}

	pinsRemoved := 0
	if pins := s.roomPins[rid]; len(pins) > 0 {
		keptPins := make([]api.Message, 0, len(pins))
		for _, p := range pins {
			if withdrawn[p.ID] || allWithdrawn[p.ID] {
				pinsRemoved++
				continue
			}
			keptPins = append(keptPins, scrubMessageQuoteRefs(p, allWithdrawn))
		}
		s.roomPins[rid] = keptPins
	}

	if len(s.needsYouDecisions) > 0 {
		kept := s.needsYouDecisions[:0]
		for _, d := range s.needsYouDecisions {
			if d.RoomID == rid && allWithdrawn[d.MessageID] {
				continue
			}
			kept = append(kept, d)
		}
		s.needsYouDecisions = kept
	}
	if len(s.snoozedDecisions) > 0 {
		kept := s.snoozedDecisions[:0]
		for _, d := range s.snoozedDecisions {
			if d.RoomID == rid && allWithdrawn[d.MessageID] {
				continue
			}
			kept = append(kept, d)
		}
		s.snoozedDecisions = kept
	}
	s.rebuildPendingDecisionsLocked()

	curDraft := s.roomDrafts[rid]
	curMeta := s.roomDraftMeta[rid]
	nextDraft, nextMeta, draftCleared, draftReplyCleared := CleanDraftForRetracted(curDraft, curMeta, allWithdrawn)
	if draftCleared || draftReplyCleared {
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

	tenantID := session.TenantID
	if tenantID == "" {
		tenantID = s.tenantID
	}
	scope := s.workspaceScope
	gen := s.workspaceGen
	connGen := s.connGen
	offlineGen := s.offlineGen
	afterPhase1Hook := s.testAfterRetractionPhase1
	s.mu.Unlock()

	outboxUpdated := 0
	outboxDropped := 0
	var scrubErr error
	if cs != nil {
		if scrubCtx, ok := s.storeScrubContext(scope, tenantID, cs, gen); ok {
			if confirmed {
				// Write-ahead confirmed tombstones into SQLite retracted_messages
				// before outbox/draft scrubs so concurrent StateExpired or SQLite
				// UPDATE faults never lose confirmed retractions across restart.
				if recErr := cs.RecordRetractedMessages(scrubCtx, rid, ids); recErr != nil && scrubErr == nil {
					scrubErr = recErr
				}
			}
			upd, drp, oErr := s.scrubOutboxRowsUnderOutboxMu(scrubCtx, scope, tenantID, cs, gen, rid, withdrawnSnapshot)
			outboxUpdated = upd
			outboxDropped = drp
			if oErr != nil && scrubErr == nil {
				scrubErr = oErr
			}
		}
	}
	s.outboxMu.Unlock()
	if afterPhase1Hook != nil {
		afterPhase1Hook(rid)
	}

	// Phase 2 (SQLite room/message/draft cache scrub under cacheWriteMu):
	// uses storeScrubContext (store-level closeCtx, never inheriting caller RPC
	// or ephemeral session.Bind cancellation) and pure-SQLite scrubbing without
	// loopback HTTP embedding under cacheWriteMu.
	phase2Aborted := false
	var scrubbedSurviving []api.Message
	var phase2ScrubCtx context.Context
	var unhydratedDraftCleared bool
	if cs != nil {
		s.cacheWriteMu.Lock()
		if scrubCtx, ok := s.storeScrubContext(scope, tenantID, cs, gen); ok {
			phase2ScrubCtx = scrubCtx
			flushedSurviving, _, _, _, _ := s.flushPendingCacheScrubsUnderCacheMu(scrubCtx, session, cs)
			s.mu.RLock()
			liveWithdrawn := mergeRetractedSets(s.retractedSetForRoomLocked(rid), withdrawn)
			liveIDs := sortedIDsFromSet(liveWithdrawn)
			liveRoomCopy := s.liveScrubbedRoomCopyLocked(rid, liveWithdrawn)
			s.mu.RUnlock()

			surviving, err := cs.ScrubRetractedRoomDataWithoutEmbedding(scrubCtx, rid, liveIDs, liveRoomCopy)
			if err != nil && scrubErr == nil {
				scrubErr = err
			}
			scrubbedSurviving = append(flushedSurviving, surviving...)

			bodyCh, replyCh, liveDraft, liveMeta, dErr := s.syncRoomDraftToCacheUnderCacheMu(scrubCtx, cs, scope, tenantID, gen, rid, liveWithdrawn)
			if dErr != nil && scrubErr == nil {
				scrubErr = dErr
			}
			if bodyCh || replyCh {
				draftCleared = draftCleared || bodyCh
				draftReplyCleared = draftReplyCleared || replyCh
				unhydratedDraftCleared = true
			}
			nextDraft = liveDraft
			nextMeta = liveMeta
			if scrubErr == nil && confirmed {
				if delErr := cs.DeleteRetractedMessages(scrubCtx, rid, ids); delErr != nil {
					scrubErr = delErr
				}
			}
		} else {
			phase2Aborted = true
		}
		s.mu.Lock()
		s.completeInFlightCacheScrubLocked(scope, tenantID, cs, gen, rid, ids, confirmed, phase2Aborted || scrubErr != nil)
		s.mu.Unlock()
		s.cacheWriteMu.Unlock()

		if !phase2Aborted {
			s.mu.RLock()
			statsGuard := cacheStatsGuard{
				scope:      scope,
				tenantID:   tenantID,
				cs:         cs,
				gen:        gen,
				connGen:    connGen,
				offlineGen: offlineGen,
				ticket:     s.cacheStatsTicketGen.Add(1),
			}
			stillSameGen := s.isCacheStatsGuardCurrentLocked(statsGuard)
			s.mu.RUnlock()
			if stillSameGen {
				if stats, err := cs.Stats(phase2ScrubCtx); err == nil {
					s.mu.Lock()
					s.applyCacheStatsIfCurrentLocked(statsGuard, stats)
					s.mu.Unlock()
				}
			}
		}
	}

	evGen := gen
	stillSameWorkspace := !phase2Aborted
	fallbackDraft := nextDraft
	fallbackMeta := nextMeta
	s.mu.RLock()
	if stillSameWorkspace {
		stillSameWorkspace = s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen)
	}
	if stillSameWorkspace {
		evGen = s.workspaceGen
		nextDraft, nextMeta = s.snapshotLiveEventDraftLocked(rid, unhydratedDraftCleared, fallbackDraft, fallbackMeta, withdrawn)
	}
	s.mu.RUnlock()

	ev := RetractedMessageEvent{
		WorkspaceScope:       scope,
		WorkspaceGeneration:  evGen,
		RoomID:               rid,
		MessageIDs:           ids,
		DraftCleared:         draftCleared,
		DraftText:            nextDraft,
		DraftReplyToID:       nextMeta.ReplyToID,
		DraftReplyCleared:    draftReplyCleared,
		OutboxUpdatedCount:   outboxUpdated,
		OutboxDroppedCount:   outboxDropped,
		PinsRemovedCount:     pinsRemoved,
		TimelineRemovedCount: timelineRemoved,
	}
	if scrubErr != nil {
		ev.CacheScrubError = scrubErr.Error()
	}

	if !stillSameWorkspace {
		return retractionPostLockEffects{ev: ev}
	}
	if notifyUser {
		toast := ""
		switch {
		case outboxDropped > 0:
			toast = i18n.T("state.toast.retracted_outbox_dropped")
		case outboxUpdated > 0:
			toast = i18n.T("state.toast.retracted_outbox_cleared")
		case draftCleared || draftReplyCleared:
			toast = i18n.T("state.toast.retracted_quote_cleared")
		}
		if toast != "" {
			s.mu.Lock()
			if s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
				s.statusMessage = toast
			}
			s.mu.Unlock()
		}
	}

	if !s.sameWorkspaceCache(scope, tenantID, cs, gen) {
		return retractionPostLockEffects{ev: ev}
	}

	return retractionPostLockEffects{
		ev:           cloneRetractedMessageEvent(ev),
		shouldNotify: true,
		hasEmit:      true,
		emitItem: pendingRetractedEmit{
			scope:                  scope,
			tenantID:               tenantID,
			cache:                  cs,
			gen:                    gen,
			roomID:                 rid,
			unhydratedDraftCleared: unhydratedDraftCleared,
			fallbackDraft:          fallbackDraft,
			fallbackMeta:           fallbackMeta,
			batchWithdrawn:         withdrawn,
			ev:                     cloneRetractedMessageEvent(ev),
		},
		scope:                  scope,
		tenantID:               tenantID,
		cache:                  cs,
		gen:                    gen,
		roomID:                 rid,
		unhydratedDraftCleared: unhydratedDraftCleared,
		fallbackDraft:          fallbackDraft,
		fallbackMeta:           fallbackMeta,
		batchWithdrawn:         withdrawn,
		scrubCtx:               phase2ScrubCtx,
		scrubbedSurviving:      scrubbedSurviving,
	}
}

func (s *AppStore) workspaceMatches(scope string, gen uint64) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked {
		return false
	}
	return s.workspaceScope == scope && s.workspaceGen == gen
}

func (s *AppStore) collectOutboxInlineQuoteTargetIDs(pl messageOutboxPayload) []string {
	seen := make(map[string]bool)
	var ids []string
	for _, q := range pl.InlineQuotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	if _, _, hasBlock := extractLeadingBlockquote(normalizeQuoteNewlines(pl.RawMessage)); hasBlock {
		for _, cid := range pl.ContextMessageIDs {
			cid = strings.TrimSpace(cid)
			if cid == "" || seen[cid] {
				continue
			}
			seen[cid] = true
			ids = append(ids, cid)
		}
	}
	return ids
}

func collectAllPayloadRefIDs(contextIDs []string, quotes []InlineQuote) []string {
	seen := make(map[string]bool)
	var ids []string
	for _, cid := range contextIDs {
		cid = strings.TrimSpace(cid)
		if cid == "" || seen[cid] {
			continue
		}
		seen[cid] = true
		ids = append(ids, cid)
	}
	for _, q := range quotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	return ids
}

func (s *AppStore) collectReferencedQuoteIDs(ctx context.Context, session OutboxSession, roomID string) []string {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return nil
	}
	seen := make(map[string]bool)
	var ids []string
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		ids = append(ids, id)
	}

	s.mu.RLock()
	if s.workspaceGen == session.Generation && s.workspaceScope == session.Scope {
		meta := s.roomDraftMeta[rid]
		add(meta.ReplyToID)
		for _, q := range meta.InlineQuotes {
			add(q.MessageID)
		}
		for _, p := range s.roomPins[rid] {
			add(p.ID)
		}
	}
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	tenantID := session.TenantID
	if tenantID == "" {
		tenantID = s.tenantID
	}
	s.mu.RUnlock()

	if cs != nil {
		s.outboxMu.RLock()
		items, err := cs.ListOutbox(ctx)
		s.outboxMu.RUnlock()
		if err == nil {
			for _, item := range items {
				if item.Kind != "message.create" || item.TargetID != rid {
					continue
				}
				var pl messageOutboxPayload
				if json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil {
					continue
				}
				if pl.TenantID != "" && tenantID != "" && pl.TenantID != tenantID {
					continue
				}
				for _, cid := range pl.ContextMessageIDs {
					add(cid)
				}
				for _, q := range pl.InlineQuotes {
					add(q.MessageID)
				}
			}
		}
	}
	return ids
}

func (s *AppStore) verifyRoomQuoteTargetsAsync(ctx context.Context, gen uint64, roomID string) {
	rid := strings.TrimSpace(roomID)
	if rid == "" || ctx.Err() != nil {
		return
	}
	s.mu.RLock()
	if s.connGen != gen || s.biometricLocked {
		s.mu.RUnlock()
		return
	}
	session := s.outboxSessionLocked()
	client := session.Client
	s.mu.RUnlock()
	if client == nil {
		return
	}

	targetIDs := s.collectReferencedQuoteIDs(ctx, session, rid)
	if len(targetIDs) == 0 {
		return
	}
	s.bgWG.Go(func() {
		var withdrawn []string
		for _, mid := range targetIDs {
			if ctx.Err() != nil {
				return
			}
			msg, err := client.GetMessage(ctx, rid, mid)
			if err != nil {
				if isMessageUnavailableError(err) {
					withdrawn = append(withdrawn, mid)
				}
				continue
			}
			if msg.IsRetracted() {
				withdrawn = append(withdrawn, mid)
			}
		}
		if len(withdrawn) > 0 && ctx.Err() == nil {
			s.applyRetractionsForSession(ctx, session, rid, withdrawn, true)
		}
	})
}

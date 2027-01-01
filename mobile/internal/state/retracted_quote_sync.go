package state

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

func (s *AppStore) registerInFlightSend(ctx context.Context, roomID string, refIDs []string) (uint64, context.Context, *inFlightSend, bool) {
	refSet := make(map[string]bool, len(refIDs))
	for _, raw := range refIDs {
		if id := strings.TrimSpace(raw); id != "" {
			refSet[id] = true
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(refSet) > 0 {
		tombstones := s.retractedSetForRoomLocked(roomID)
		for id := range refSet {
			if tombstones[id] {
				return 0, ctx, nil, true
			}
		}
	}
	sendCtx, cancel := context.WithCancel(ctx)
	s.nextInFlightSendID++
	id := s.nextInFlightSendID
	entry := &inFlightSend{
		roomID:    roomID,
		refMsgIDs: refSet,
		cancel:    cancel,
	}
	if s.inFlightSends == nil {
		s.inFlightSends = map[uint64]*inFlightSend{}
	}
	s.inFlightSends[id] = entry
	return id, sendCtx, entry, false
}

func (s *AppStore) unregisterInFlightSend(id uint64, entry *inFlightSend) {
	if id == 0 && entry == nil {
		return
	}
	s.mu.Lock()
	delete(s.inFlightSends, id)
	s.mu.Unlock()
	if entry != nil && entry.cancel != nil {
		entry.cancel()
	}
}

func (s *AppStore) cancelInFlightSendsLocked(roomID string, withdrawn map[string]bool) {
	if len(s.inFlightSends) == 0 || len(withdrawn) == 0 {
		return
	}
	for _, entry := range s.inFlightSends {
		if entry == nil || entry.roomID != roomID || len(entry.refMsgIDs) == 0 {
			continue
		}
		for refID := range entry.refMsgIDs {
			if withdrawn[refID] {
				entry.retracted.Store(true)
				if entry.cancel != nil {
					entry.cancel()
				}
				break
			}
		}
	}
}

func (s *AppStore) cancelAllInFlightSendsLocked() {
	for id, entry := range s.inFlightSends {
		if entry != nil && entry.cancel != nil {
			entry.cancel()
		}
		delete(s.inFlightSends, id)
	}
}

func (s *AppStore) hasAnyRetractedRef(roomID string, refIDs []string) bool {
	if len(refIDs) == 0 {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	tombstones := s.retractedSetForRoomLocked(roomID)
	for _, raw := range refIDs {
		if id := strings.TrimSpace(raw); id != "" && tombstones[id] {
			return true
		}
	}
	return false
}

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
	confirmed := s.retractedMessages[roomID]
	inferred := s.inferredRetractedSeq[roomID]
	if len(inferred) > 0 && page.SnapshotRoomSeq > 0 {
		for _, m := range page.Items {
			if m.ID == "" || m.IsRetracted() || confirmed[m.ID] {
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

func (s *AppStore) maybeFlushPendingCacheScrubs(ctx context.Context, session OutboxSession, cs *cache.Store) {
	if cs == nil || s.PendingCacheScrubCount() == 0 {
		return
	}
	s.cacheWriteMu.Lock()
	_ = s.flushPendingCacheScrubsUnderCacheMu(ctx, session, cs)
	s.cacheWriteMu.Unlock()
}

// writeRoomMessagesToCache serializes message SQLite upserts (RLock) against
// exclusive retraction scrubs (Lock) using lock order cacheWriteMu -> s.mu,
// re-filtering against the freshest tombstones immediately before persisting.
func (s *AppStore) writeRoomMessagesToCache(ctx context.Context, session OutboxSession, cs *cache.Store, roomID string, msgs []api.Message) error {
	if cs == nil || len(msgs) == 0 {
		return nil
	}
	s.mu.RLock()
	hook := s.testBeforeCacheUpsert
	s.mu.RUnlock()
	if hook != nil {
		hook(roomID)
	}

	s.maybeFlushPendingCacheScrubs(ctx, session, cs)

	s.cacheWriteMu.RLock()
	defer s.cacheWriteMu.RUnlock()

	s.mu.RLock()
	if s.biometricLocked || s.cacheStore != cs ||
		(s.workspaceGen != 0 && (s.workspaceGen != session.Generation || s.workspaceScope != session.Scope)) {
		s.mu.RUnlock()
		return context.Canceled
	}
	filtered := s.filterMessagesReadOnlyLocked(roomID, msgs)
	s.mu.RUnlock()

	if len(filtered) == 0 {
		return nil
	}
	return cs.UpsertMessages(ctx, filtered)
}

// writeRoomsToCache serializes room preview SQLite upserts (RLock) against
// exclusive retraction scrubs (Lock) so a stale refresh can never resurrect a
// withdrawn latest_message preview in SQLite.
func (s *AppStore) writeRoomsToCache(ctx context.Context, session OutboxSession, cs *cache.Store, rooms []api.RoomListItem) error {
	if cs == nil || len(rooms) == 0 {
		return nil
	}
	s.maybeFlushPendingCacheScrubs(ctx, session, cs)

	s.cacheWriteMu.RLock()
	defer s.cacheWriteMu.RUnlock()

	s.mu.RLock()
	if s.biometricLocked || s.cacheStore != cs ||
		(s.workspaceGen != 0 && (s.workspaceGen != session.Generation || s.workspaceScope != session.Scope)) {
		s.mu.RUnlock()
		return context.Canceled
	}
	scrubbed := make([]api.RoomListItem, len(rooms))
	for i, rm := range rooms {
		if rm.LatestMessage != nil {
			tombstones := s.retractedSetForRoomLocked(rm.ID)
			if isRetractedMessageKind(rm.LatestMessage.MessageKind) || tombstones[rm.LatestMessage.ID] {
				if msgs := s.roomMessages[rm.ID]; len(msgs) > 0 {
					rm.LatestMessage = latestMessageSummaryFrom(msgs[len(msgs)-1])
				} else {
					rm.LatestMessage = nil
				}
			}
		}
		scrubbed[i] = rm
	}
	s.mu.RUnlock()

	return cs.UpsertRooms(ctx, scrubbed)
}

func (s *AppStore) writeRoomDraftToCache(ctx context.Context, session OutboxSession, cs *cache.Store, roomID, text string, meta RoomDraftMeta) {
	if cs == nil || strings.TrimSpace(roomID) == "" {
		return
	}
	s.cacheWriteMu.RLock()
	defer s.cacheWriteMu.RUnlock()

	s.mu.RLock()
	if s.biometricLocked || s.cacheStore != cs ||
		(s.workspaceGen != 0 && (s.workspaceGen != session.Generation || s.workspaceScope != session.Scope)) {
		s.mu.RUnlock()
		return
	}
	if tombstones := s.retractedSetForRoomLocked(roomID); len(tombstones) > 0 {
		text, meta, _, _ = CleanDraftForRetracted(text, meta, tombstones)
	}
	s.mu.RUnlock()

	if text == "" && meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
		_ = cs.DeleteRoomDraftMeta(ctx, roomID)
		return
	}
	_ = cs.SaveRoomDraftMeta(ctx, roomID, persistedRoomDraftRecord{
		Text:             text,
		ReplyToID:        meta.ReplyToID,
		InlineQuotes:     meta.InlineQuotes,
		TargetComputerID: meta.TargetComputerID,
	})
}

func (s *AppStore) recordPendingCacheScrubLocked(roomID string, ids []string) {
	if roomID == "" || len(ids) == 0 {
		return
	}
	if s.pendingCacheScrubs == nil {
		s.pendingCacheScrubs = map[string]map[string]bool{}
	}
	if s.pendingCacheScrubs[roomID] == nil {
		s.pendingCacheScrubs[roomID] = map[string]bool{}
	}
	for _, id := range ids {
		if len(s.pendingCacheScrubs[roomID]) >= maxRetractedPerRoom {
			break
		}
		s.pendingCacheScrubs[roomID][id] = true
	}
}

func (s *AppStore) flushPendingCacheScrubsUnderCacheMu(ctx context.Context, session OutboxSession, cs *cache.Store) error {
	if cs == nil {
		return nil
	}
	type scrubJob struct {
		roomID  string
		ids     []string
		room    *api.RoomListItem
		tenant  string
		withSet map[string]bool
	}
	s.mu.RLock()
	if s.biometricLocked || len(s.pendingCacheScrubs) == 0 ||
		(s.workspaceGen != 0 && (s.workspaceGen != session.Generation || s.workspaceScope != session.Scope)) {
		s.mu.RUnlock()
		return nil
	}
	tenantID := session.TenantID
	if tenantID == "" {
		tenantID = s.tenantID
	}
	jobs := make([]scrubJob, 0, len(s.pendingCacheScrubs))
	for rid, idSet := range s.pendingCacheScrubs {
		ids := make([]string, 0, len(idSet))
		withSet := make(map[string]bool, len(idSet))
		for id := range idSet {
			ids = append(ids, id)
			withSet[id] = true
		}
		var rmCopy *api.RoomListItem
		for i := range s.rooms {
			if s.rooms[i].ID == rid {
				cp := s.rooms[i]
				rmCopy = &cp
				break
			}
		}
		jobs = append(jobs, scrubJob{roomID: rid, ids: ids, room: rmCopy, tenant: tenantID, withSet: withSet})
	}
	s.mu.RUnlock()

	var firstErr error
	for _, job := range jobs {
		if err := cs.ScrubRetractedRoomData(ctx, job.roomID, job.ids, job.room); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if _, _, err := s.scrubOutboxRowsUnderCacheMu(ctx, cs, job.roomID, job.tenant, job.withSet); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		s.mu.Lock()
		if s.workspaceGen == session.Generation && s.workspaceScope == session.Scope {
			if cur := s.pendingCacheScrubs[job.roomID]; cur != nil {
				for _, id := range job.ids {
					delete(cur, id)
				}
				if len(cur) == 0 {
					delete(s.pendingCacheScrubs, job.roomID)
				}
			}
		}
		s.mu.Unlock()
	}
	return firstErr
}

func (s *AppStore) scrubOutboxRowsUnderCacheMu(
	ctx context.Context,
	cs *cache.Store,
	roomID string,
	tenantID string,
	withdrawn map[string]bool,
) (int, int, error) {
	items, err := cs.ListOutbox(ctx)
	if err != nil {
		return 0, 0, err
	}
	outboxUpdated := 0
	outboxDropped := 0
	var firstErr error
	for _, item := range items {
		if item.Kind != "message.create" || item.TargetID != roomID {
			continue
		}
		var pl messageOutboxPayload
		if json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil {
			continue
		}
		if pl.TenantID != "" && tenantID != "" && pl.TenantID != tenantID {
			continue
		}
		cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, withdrawn)
		if !changed {
			continue
		}
		if shouldDrop {
			if ackErr := cs.AckOutbox(ctx, item.ID); ackErr != nil {
				if firstErr == nil {
					firstErr = ackErr
				}
			} else {
				s.clearPausedTargetOutboxItem(item.ID)
				outboxDropped++
			}
			continue
		}
		if updErr := cs.UpdateOutboxPayload(ctx, item.ID, cleaned); updErr != nil {
			if firstErr == nil {
				firstErr = updErr
			}
		} else {
			outboxUpdated++
		}
	}
	return outboxUpdated, outboxDropped, firstErr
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
	if ctx != nil && ctx.Err() != nil {
		return RetractedMessageEvent{}
	}
	rid := strings.TrimSpace(roomID)
	ids := normalizeIDList(messageIDs)
	if rid == "" || len(ids) == 0 {
		return RetractedMessageEvent{}
	}
	withdrawn := make(map[string]bool, len(ids))
	for _, id := range ids {
		withdrawn[id] = true
	}

	s.mu.Lock()
	if s.biometricLocked {
		s.mu.Unlock()
		return RetractedMessageEvent{}
	}
	cur := s.outboxSessionLocked()
	if s.workspaceGen != 0 || session.Scope != "" || session.Generation != 0 {
		if cur.Generation != session.Generation || cur.Scope != session.Scope || (session.connGen != 0 && cur.connGen != session.connGen) {
			s.mu.Unlock()
			return RetractedMessageEvent{}
		}
	}
	for _, id := range ids {
		if confirmed {
			s.recordRetractedIDLocked(rid, id)
		} else {
			s.recordInferredRetractedIDLocked(rid, id, inferredSeq)
		}
	}
	allWithdrawn := s.retractedSetForRoomLocked(rid)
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

	var updatedRoomCopy *api.RoomListItem
	for i := range s.rooms {
		if s.rooms[i].ID != rid {
			continue
		}
		if s.rooms[i].LatestMessage != nil && allWithdrawn[s.rooms[i].LatestMessage.ID] {
			msgs := s.roomMessages[rid]
			if len(msgs) > 0 {
				s.rooms[i].LatestMessage = latestMessageSummaryFrom(msgs[len(msgs)-1])
			} else {
				s.rooms[i].LatestMessage = nil
			}
		}
		cp := s.rooms[i]
		updatedRoomCopy = &cp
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

	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	tenantID := session.TenantID
	if tenantID == "" {
		tenantID = s.tenantID
	}
	scope := s.workspaceScope
	gen := s.workspaceGen
	onRetracted := s.onMessageRetracted
	s.mu.Unlock()

	outboxUpdated := 0
	outboxDropped := 0
	var scrubErr error
	if cs != nil {
		s.cacheWriteMu.Lock()
		if s.workspaceMatches(scope, gen) {
			_ = s.flushPendingCacheScrubsUnderCacheMu(ctx, session, cs)
			if err := cs.ScrubRetractedRoomData(ctx, rid, ids, updatedRoomCopy); err != nil {
				scrubErr = err
			}
			// Clean persisted room_draft_meta even if RAM draft had not been hydrated yet.
			if draftCleared || draftReplyCleared {
				var dErr error
				if nextDraft == "" && nextMeta.ReplyToID == "" && len(nextMeta.InlineQuotes) == 0 && nextMeta.TargetComputerID == "" {
					dErr = cs.DeleteRoomDraftMeta(ctx, rid)
				} else {
					dErr = cs.SaveRoomDraftMeta(ctx, rid, persistedRoomDraftRecord{
						Text:             nextDraft,
						ReplyToID:        nextMeta.ReplyToID,
						InlineQuotes:     nextMeta.InlineQuotes,
						TargetComputerID: nextMeta.TargetComputerID,
					})
				}
				if dErr != nil && scrubErr == nil {
					scrubErr = dErr
				}
			} else if rawDrafts, lErr := cs.ListRoomDraftMeta(ctx); lErr == nil {
				if raw, ok := rawDrafts[rid]; ok {
					var rec persistedRoomDraftRecord
					if json.Unmarshal([]byte(raw), &rec) == nil {
						cleanedText, cleanedMeta, bodyCh, replyCh := CleanDraftForRetracted(
							rec.Text,
							RoomDraftMeta{ReplyToID: rec.ReplyToID, InlineQuotes: rec.InlineQuotes, TargetComputerID: rec.TargetComputerID},
							withdrawnSnapshot,
						)
						if bodyCh || replyCh {
							draftCleared = bodyCh
							draftReplyCleared = replyCh
							nextDraft = cleanedText
							nextMeta = cleanedMeta
							var dErr error
							if cleanedText == "" && cleanedMeta.ReplyToID == "" && len(cleanedMeta.InlineQuotes) == 0 && cleanedMeta.TargetComputerID == "" {
								dErr = cs.DeleteRoomDraftMeta(ctx, rid)
							} else {
								dErr = cs.SaveRoomDraftMeta(ctx, rid, persistedRoomDraftRecord{
									Text:             cleanedText,
									ReplyToID:        cleanedMeta.ReplyToID,
									InlineQuotes:     cleanedMeta.InlineQuotes,
									TargetComputerID: cleanedMeta.TargetComputerID,
								})
							}
							if dErr != nil && scrubErr == nil {
								scrubErr = dErr
							}
						}
					}
				}
			}
			upd, drp, oErr := s.scrubOutboxRowsUnderCacheMu(ctx, cs, rid, tenantID, withdrawnSnapshot)
			outboxUpdated = upd
			outboxDropped = drp
			if oErr != nil && scrubErr == nil {
				scrubErr = oErr
			}
			if scrubErr != nil {
				s.mu.Lock()
				if s.workspaceScope == scope && s.workspaceGen == gen {
					s.recordPendingCacheScrubLocked(rid, ids)
				}
				s.mu.Unlock()
			}
		}
		s.cacheWriteMu.Unlock()

		if session.Cache != nil {
			s.RefreshCacheStats(ctx, session)
		} else if stats, err := cs.Stats(ctx); err == nil {
			s.mu.Lock()
			if s.workspaceScope == scope && s.workspaceGen == gen && s.cacheStore == cs {
				s.cacheStats = stats
			}
			s.mu.Unlock()
		}
	}

	ev := RetractedMessageEvent{
		WorkspaceScope:       scope,
		WorkspaceGeneration:  gen,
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
			if s.workspaceScope == scope && s.workspaceGen == gen {
				s.statusMessage = toast
			}
			s.mu.Unlock()
		}
	}

	if !s.workspaceMatches(scope, gen) {
		return ev
	}
	s.notify()
	if onRetracted != nil {
		onRetracted(ev)
	}
	return ev
}

func (s *AppStore) workspaceMatches(scope string, gen uint64) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked {
		return false
	}
	return s.workspaceScope == scope && s.workspaceGen == gen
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
		items, err := cs.ListOutbox(ctx)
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

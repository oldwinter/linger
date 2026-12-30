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

const maxPausedTargetOutboxEntries = 512

// TargetComputerError represents a fail-closed rejection when a pinned
// target_computer_id is offline, revoked/unavailable, or mismatched with the
// room's agent recipient. Callers inspect Code rather than matching prose.
type TargetComputerError struct {
	Code       string
	ComputerID string
	Err        error
	PersistErr error
}

func (e *TargetComputerError) Error() string {
	if e == nil {
		return ""
	}
	if msg := targetComputerLocalizedMessage(e.Code); msg != "" {
		return msg
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	if e.PersistErr != nil {
		return e.PersistErr.Error()
	}
	return e.Code
}

func (e *TargetComputerError) Unwrap() []error {
	if e == nil {
		return nil
	}
	var errs []error
	if e.Err != nil {
		errs = append(errs, e.Err)
	}
	if e.PersistErr != nil {
		errs = append(errs, e.PersistErr)
	}
	return errs
}

// TargetComputerCode exposes the canonical code for api.ClassifyTargetComputerError.
func (e *TargetComputerError) TargetComputerCode() string {
	if e == nil {
		return ""
	}
	return e.Code
}

func targetComputerLocalizedMessage(code string) string {
	switch code {
	case api.ErrCodeTargetComputerOffline:
		return i18n.T("state.err.target_computer_offline")
	case api.ErrCodeTargetComputerUnavailable:
		return i18n.T("state.err.target_computer_unavailable")
	case api.ErrCodeTargetComputerMismatch:
		return i18n.T("state.err.target_computer_mismatch")
	default:
		return ""
	}
}

type pausedOutboxMarker struct {
	roomID           string
	targetComputerID string
	code             string
	persisted        bool
	persistErr       error
}

// Computers returns a defensive copy of the active workspace's paired computer
// roster and whether the roster has been loaded from the host.
func (s *AppStore) Computers() ([]api.LocalComputer, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return nil, false
	}
	return append([]api.LocalComputer(nil), s.computers...), s.computersLoaded
}

// SetCachedComputersForTest updates the workspace computer roster in unit tests.
func (s *AppStore) SetCachedComputersForTest(computers []api.LocalComputer, loaded bool) {
	s.mu.Lock()
	s.computers = append([]api.LocalComputer(nil), computers...)
	s.computersLoaded = loaded
	s.mu.Unlock()
}

// SetTestUpdateOutboxPayloadHook injects an outbox payload update override for
// unit tests verifying fail-closed behavior when SQLite persistence fails.
func (s *AppStore) SetTestUpdateOutboxPayloadHook(fn func(ctx context.Context, cs *cache.Store, id int64, payload any) error) {
	s.mu.Lock()
	s.testUpdateOutboxPayloadHook = fn
	s.mu.Unlock()
}

func (s *AppStore) updateOutboxPayloadUnderOutboxMu(ctx context.Context, cs *cache.Store, id int64, payload any) error {
	s.mu.RLock()
	hook := s.testUpdateOutboxPayloadHook
	s.mu.RUnlock()
	if hook != nil {
		return hook(ctx, cs, id, payload)
	}
	if cs == nil {
		return nil
	}
	return cs.UpdateOutboxPayload(ctx, id, payload)
}

func (s *AppStore) recordPausedTargetOutbox(session OutboxSession, itemID int64, marker pausedOutboxMarker) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.sameWorkspaceSessionLocked(session) {
		return
	}
	if s.pausedTargetOutbox == nil {
		s.pausedTargetOutbox = make(map[int64]pausedOutboxMarker)
	}
	if _, exists := s.pausedTargetOutbox[itemID]; !exists && len(s.pausedTargetOutbox) >= maxPausedTargetOutboxEntries {
		var oldest int64
		first := true
		for id := range s.pausedTargetOutbox {
			if first || id < oldest {
				oldest = id
				first = false
			}
		}
		if !first {
			delete(s.pausedTargetOutbox, oldest)
		}
	}
	s.pausedTargetOutbox[itemID] = marker
}

func (s *AppStore) lookupPausedTargetOutbox(session OutboxSession, itemID int64) (pausedOutboxMarker, bool) {
	if itemID <= 0 {
		return pausedOutboxMarker{}, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.sameWorkspaceSessionLocked(session) {
		return pausedOutboxMarker{}, false
	}
	marker, ok := s.pausedTargetOutbox[itemID]
	return marker, ok
}

func (s *AppStore) clearPausedTargetOutboxItem(itemID int64) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	delete(s.pausedTargetOutbox, itemID)
	s.mu.Unlock()
}

// HasPausedTargetOutboxItem reports whether an in-memory pause marker is active
// for the given outbox row ID.
func (s *AppStore) HasPausedTargetOutboxItem(itemID int64) bool {
	if itemID <= 0 {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.pausedTargetOutbox[itemID]
	return ok
}

// PausedTargetOutboxCount returns the number of active in-memory pause markers.
func (s *AppStore) PausedTargetOutboxCount() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.pausedTargetOutbox)
}

// RefreshLocalComputers fetches GET /v0/tenants/:tenantId/local-computers for
// the active workspace session and updates the cached computer roster safely.
func (s *AppStore) RefreshLocalComputers(ctx context.Context) ([]api.LocalComputer, error) {
	session := s.SessionFor(ctx)
	if session.Client == nil || strings.TrimSpace(session.TenantID) == "" {
		return nil, errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	items, err := session.Client.ListLocalComputers(ctx, session.TenantID)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return nil, context.Canceled
	}
	s.computers = append([]api.LocalComputer(nil), items...)
	s.computersLoaded = true
	out := append([]api.LocalComputer(nil), s.computers...)
	s.mu.Unlock()
	s.notify()
	return out, nil
}

// SetDraftTargetComputerFor updates only the pinned target_computer_id for
// roomID while preserving existing draft text, reply target, and inline quotes,
// persisting to SQLite room_draft_meta for app relaunch retention.
func (s *AppStore) SetDraftTargetComputerFor(ctx context.Context, roomID, targetComputerID string) {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return
	}
	cleanTarget := strings.TrimSpace(targetComputerID)
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	if s.biometricLocked || (s.workspaceGen != 0 && session.Scope == "") {
		s.mu.Unlock()
		return
	}
	text := s.roomDrafts[rid]
	meta := s.roomDraftMeta[rid]
	meta.TargetComputerID = cleanTarget
	if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
		delete(s.roomDraftMeta, rid)
	} else {
		if s.roomDraftMeta == nil {
			s.roomDraftMeta = map[string]RoomDraftMeta{}
		}
		s.roomDraftMeta[rid] = meta
	}
	s.roomDraftSeq[rid]++
	metaCopy := RoomDraftMeta{
		ReplyToID:        meta.ReplyToID,
		InlineQuotes:     append([]InlineQuote(nil), meta.InlineQuotes...),
		TargetComputerID: meta.TargetComputerID,
	}
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	s.mu.Unlock()

	s.writeRoomDraftToCache(ctx, session, cs, rid, text, metaCopy)
}

// SetDraftWithFullMetaFor atomically persists draft text, reply/quote provenance,
// and an optional target_computer_id override (nil preserves existing target).
func (s *AppStore) SetDraftWithFullMetaFor(
	ctx context.Context,
	roomID, text, replyToID string,
	inlineQuotes []InlineQuote,
	targetComputerID *string,
) {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return
	}
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	if s.biometricLocked || (s.workspaceGen != 0 && session.Scope == "") {
		s.mu.Unlock()
		return
	}
	effectiveTarget := strings.TrimSpace(s.roomDraftMeta[rid].TargetComputerID)
	if targetComputerID != nil {
		effectiveTarget = strings.TrimSpace(*targetComputerID)
	}
	meta := RoomDraftMeta{
		ReplyToID:        strings.TrimSpace(replyToID),
		InlineQuotes:     FilterActiveInlineQuotes(text, inlineQuotes),
		TargetComputerID: effectiveTarget,
	}
	if tombstones := s.retractedSetForRoomLocked(rid); len(tombstones) > 0 {
		text, meta, _, _ = CleanDraftForRetracted(text, meta, tombstones)
	}
	if text == "" {
		delete(s.roomDrafts, rid)
	} else {
		s.roomDrafts[rid] = text
	}
	if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
		delete(s.roomDraftMeta, rid)
	} else {
		if s.roomDraftMeta == nil {
			s.roomDraftMeta = map[string]RoomDraftMeta{}
		}
		s.roomDraftMeta[rid] = meta
	}
	s.roomDraftSeq[rid]++
	metaCopy := RoomDraftMeta{
		ReplyToID:        meta.ReplyToID,
		InlineQuotes:     append([]InlineQuote(nil), meta.InlineQuotes...),
		TargetComputerID: meta.TargetComputerID,
	}
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	s.mu.Unlock()

	s.writeRoomDraftToCache(ctx, session, cs, rid, text, metaCopy)
}

func evaluateTargetComputerInList(targetID string, computers []api.LocalComputer) (string, bool) {
	cleanID := strings.TrimSpace(targetID)
	if cleanID == "" {
		return "", false
	}
	for _, c := range computers {
		if strings.TrimSpace(c.ComputerID) != cleanID {
			continue
		}
		if !api.IsLocalComputerAvailable(c) {
			return api.ErrCodeTargetComputerOffline, true
		}
		return "", false
	}
	return api.ErrCodeTargetComputerUnavailable, true
}

func (s *AppStore) retainDraftTargetComputer(ctx context.Context, session OutboxSession, roomID, targetComputerID string, preserveDraft bool) {
	if preserveDraft || strings.TrimSpace(roomID) == "" || strings.TrimSpace(targetComputerID) == "" {
		return
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return
	}
	if s.roomDraftMeta == nil {
		s.roomDraftMeta = map[string]RoomDraftMeta{}
	}
	meta := s.roomDraftMeta[roomID]
	changed := meta.TargetComputerID != targetComputerID
	if changed {
		meta.TargetComputerID = targetComputerID
		s.roomDraftMeta[roomID] = meta
	}
	text := s.roomDrafts[roomID]
	metaCopy := RoomDraftMeta{
		ReplyToID:        meta.ReplyToID,
		InlineQuotes:     append([]InlineQuote(nil), meta.InlineQuotes...),
		TargetComputerID: meta.TargetComputerID,
	}
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	s.mu.Unlock()
	if changed {
		s.writeRoomDraftToCache(ctx, session, cs, roomID, text, metaCopy)
	}
}

func (s *AppStore) preflightTargetComputer(ctx context.Context, session OutboxSession, roomID, targetComputerID string, preserveDraft bool) error {
	s.mu.RLock()
	loaded := s.computersLoaded
	var computers []api.LocalComputer
	if loaded {
		computers = append([]api.LocalComputer(nil), s.computers...)
	}
	s.mu.RUnlock()
	if !loaded {
		return nil
	}
	code, rejected := evaluateTargetComputerInList(targetComputerID, computers)
	if !rejected {
		return nil
	}
	s.retainDraftTargetComputer(ctx, session, roomID, targetComputerID, preserveDraft)
	tcErr := &TargetComputerError{Code: code, ComputerID: targetComputerID}
	s.setTransientErrorForSession(session, tcErr.Error())
	return tcErr
}

func (s *AppStore) handleTargetComputerSendRejection(
	ctx context.Context,
	session OutboxSession,
	roomID, targetComputerID, code string,
	origErr error,
	preserveDraft bool,
) error {
	s.retainDraftTargetComputer(ctx, session, roomID, targetComputerID, preserveDraft)
	tcErr := &TargetComputerError{
		Code:       code,
		ComputerID: targetComputerID,
		Err:        origErr,
	}
	if !s.setTransientErrorForSession(session, tcErr.Error()) {
		return context.Canceled
	}
	return tcErr
}

func (s *AppStore) preflightOutboxTargetComputer(
	dCtx context.Context,
	session OutboxSession,
	item cache.OutboxItem,
	roomID string,
	pl *messageOutboxPayload,
	firstTargetErr *error,
	pendingNotify *bool,
	pendingDeferredClears *[]deferredWorkspaceProofClear,
) error {
	targetID := strings.TrimSpace(pl.TargetComputerID)
	if targetID == "" {
		return nil
	}
	// Already paused awaiting explicit user revalidation: never blindly retry
	// or strip target_computer_id on subsequent automatic drains.
	if code := strings.TrimSpace(pl.TargetRevalidationCode); code != "" {
		s.outboxMu.RLock()
		livePl := *pl
		if session.Cache != nil {
			liveItem, exists, gErr := session.Cache.GetOutboxItem(dCtx, item.ID)
			if gErr != nil {
				s.outboxMu.RUnlock()
				return wrapOutboxPreflightReadError(gErr)
			}
			if !exists {
				s.clearPausedTargetOutboxItem(item.ID)
				s.outboxMu.RUnlock()
				s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
				return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
			}
			if liveItem.PayloadJSON != "" {
				var reloaded messageOutboxPayload
				if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr != nil {
					s.outboxMu.RUnlock()
					return cache.PermanentOutboxError(uErr)
				}
				livePl = reloaded
			}
		}
		if strings.TrimSpace(roomID) != "" {
			if withdrawn := s.retractedSetForRoom(roomID); len(withdrawn) > 0 {
				if _, changed, shouldDrop := CleanOutboxPayloadForRetracted(livePl, withdrawn); changed && shouldDrop {
					// Row is still present in SQLite: leave pausedTargetOutbox intact
					// until AckOutbox deletes it in drainMessageOutboxItems.
					s.outboxMu.RUnlock()
					s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
			}
		}
		*pl = livePl
		targetID = strings.TrimSpace(pl.TargetComputerID)
		liveCode := strings.TrimSpace(pl.TargetRevalidationCode)
		if liveCode != "" {
			s.recordPausedTargetOutbox(session, item.ID, pausedOutboxMarker{
				roomID:           roomID,
				targetComputerID: targetID,
				code:             liveCode,
				persisted:        true,
			})
			s.outboxMu.RUnlock()
			if *firstTargetErr == nil {
				*firstTargetErr = &TargetComputerError{Code: liveCode, ComputerID: targetID}
			}
			return cache.ErrSkipOutboxItem
		}
		s.outboxMu.RUnlock()
		if targetID == "" {
			return nil
		}
	}
	if marker, paused := s.lookupPausedTargetOutbox(session, item.ID); paused {
		persistErr := marker.persistErr
		if !marker.persisted && session.Cache != nil {
			s.outboxMu.Lock()
			curMarker, stillPaused := s.lookupPausedTargetOutbox(session, item.ID)
			if !stillPaused {
				s.outboxMu.Unlock()
			} else {
				marker = curMarker
				persistErr = marker.persistErr
				liveItem, exists, gErr := session.Cache.GetOutboxItem(dCtx, item.ID)
				if gErr != nil {
					s.outboxMu.Unlock()
					return wrapOutboxPreflightReadError(gErr)
				}
				if !exists {
					s.clearPausedTargetOutboxItem(item.ID)
					s.outboxMu.Unlock()
					s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
				plCopy := *pl
				if liveItem.PayloadJSON != "" {
					var reloaded messageOutboxPayload
					if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr != nil {
						s.outboxMu.Unlock()
						return cache.PermanentOutboxError(uErr)
					}
					plCopy = reloaded
				}
				if strings.TrimSpace(roomID) != "" {
					if withdrawn := s.retractedSetForRoom(roomID); len(withdrawn) > 0 {
						if cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(plCopy, withdrawn); changed {
							if shouldDrop {
								// Row is still present in SQLite: leave pausedTargetOutbox
								// intact until AckOutbox succeeds.
								s.outboxMu.Unlock()
								s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
								return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
							}
							plCopy = cleaned
						}
					}
				}
				plCopy.TargetRevalidationCode = marker.code
				if retryErr := s.updateOutboxPayloadUnderOutboxMu(dCtx, session.Cache, item.ID, plCopy); retryErr == nil {
					marker.persisted = true
					marker.persistErr = nil
					persistErr = nil
				} else {
					marker.persistErr = retryErr
					persistErr = retryErr
				}
				s.recordPausedTargetOutbox(session, item.ID, marker)
				s.outboxMu.Unlock()
				if *firstTargetErr == nil {
					*firstTargetErr = &TargetComputerError{
						Code:       marker.code,
						ComputerID: targetID,
						PersistErr: persistErr,
					}
				}
				return cache.ErrSkipOutboxItem
			}
		} else {
			if session.Cache != nil {
				s.outboxMu.RLock()
				liveItem, exists, gErr := session.Cache.GetOutboxItem(dCtx, item.ID)
				if gErr != nil {
					s.outboxMu.RUnlock()
					return wrapOutboxPreflightReadError(gErr)
				}
				if !exists {
					s.clearPausedTargetOutboxItem(item.ID)
					s.outboxMu.RUnlock()
					s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
				livePl := *pl
				if liveItem.PayloadJSON != "" {
					var reloaded messageOutboxPayload
					if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr != nil {
						s.outboxMu.RUnlock()
						return cache.PermanentOutboxError(uErr)
					}
					livePl = reloaded
				}
				if strings.TrimSpace(roomID) != "" {
					if withdrawn := s.retractedSetForRoom(roomID); len(withdrawn) > 0 {
						if _, changed, shouldDrop := CleanOutboxPayloadForRetracted(livePl, withdrawn); changed && shouldDrop {
							s.outboxMu.RUnlock()
							s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
							return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
						}
					}
				}
				s.outboxMu.RUnlock()
			}
			if *firstTargetErr == nil {
				*firstTargetErr = &TargetComputerError{
					Code:       marker.code,
					ComputerID: targetID,
					PersistErr: persistErr,
				}
			}
			return cache.ErrSkipOutboxItem
		}
	}

	// Fast fail-closed check against cached roster before hitting the network.
	s.mu.RLock()
	loaded := s.computersLoaded
	var cached []api.LocalComputer
	if loaded {
		cached = append([]api.LocalComputer(nil), s.computers...)
	}
	s.mu.RUnlock()
	if loaded {
		if code, rejected := evaluateTargetComputerInList(targetID, cached); rejected {
			return s.pauseTargetComputerOutboxItem(dCtx, session, item, roomID, *pl, code, nil, firstTargetErr)
		}
	}

	// Verify fresh computer availability on the server before POSTing so an
	// offline/revoked target computer never triggers silent fallback or blind replay.
	if session.Client != nil && strings.TrimSpace(session.TenantID) != "" {
		liveComputers, listErr := session.Client.ListLocalComputers(dCtx, session.TenantID)
		accepted, needsNotify, deferredClear := s.acceptReplayResultNoNotify(session, listErr)
		if needsNotify && pendingNotify != nil {
			*pendingNotify = true
		}
		if deferredClear.hasWork() && pendingDeferredClears != nil {
			*pendingDeferredClears = append(*pendingDeferredClears, deferredClear)
		}
		if !accepted || s.OutboxSession() != session {
			return cache.ErrStopOutboxDrain
		}
		if listErr != nil {
			return classifyOutboxSendError(listErr)
		}
		s.mu.Lock()
		if s.sameWorkspaceSessionLocked(session) {
			s.computers = append([]api.LocalComputer(nil), liveComputers...)
			s.computersLoaded = true
		}
		s.mu.Unlock()
		if code, rejected := evaluateTargetComputerInList(targetID, liveComputers); rejected {
			return s.pauseTargetComputerOutboxItem(dCtx, session, item, roomID, *pl, code, nil, firstTargetErr)
		}
	}
	return nil
}

func (s *AppStore) pauseTargetComputerOutboxItem(
	dCtx context.Context,
	session OutboxSession,
	item cache.OutboxItem,
	roomID string,
	pl messageOutboxPayload,
	code string,
	origErr error,
	firstTargetErr *error,
) error {
	if session.Cache == nil {
		return cache.ErrStopOutboxDrain
	}
	targetID := strings.TrimSpace(pl.TargetComputerID)
	var persistErr error
	var restored bool
	var restoredText string
	var restoredMeta RoomDraftMeta

	// Serialize row existence, tombstone sanitization, SQLite payload update,
	// pausedTargetOutbox tracking, and draft restoration against concurrent
	// retraction scrubs under outboxMu -> s.mu so a deleted row or DB read error
	// can never leak a phantom pause marker or resurrect a withdrawn quote.
	s.outboxMu.Lock()
	liveItem, exists, getErr := session.Cache.GetOutboxItem(dCtx, item.ID)
	if getErr != nil {
		s.outboxMu.Unlock()
		return wrapOutboxPreflightReadError(getErr)
	}
	if !exists {
		s.clearPausedTargetOutboxItem(item.ID)
		s.outboxMu.Unlock()
		s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
		return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
	}
	if liveItem.PayloadJSON != "" {
		var reloaded messageOutboxPayload
		if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr != nil {
			s.outboxMu.Unlock()
			return cache.PermanentOutboxError(uErr)
		}
		pl = reloaded
		if reloadedTarget := strings.TrimSpace(pl.TargetComputerID); reloadedTarget != "" {
			targetID = reloadedTarget
		}
	}
	if strings.TrimSpace(roomID) != "" {
		if latestWithdrawn := s.retractedSetForRoom(roomID); len(latestWithdrawn) > 0 {
			if cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, latestWithdrawn); changed {
				if shouldDrop {
					// Row is still live in SQLite: leave pausedTargetOutbox intact
					// until AckOutbox deletes it in drainMessageOutboxItems.
					s.outboxMu.Unlock()
					s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
				pl = cleaned
			}
		}
	}

	pl.TargetRevalidationCode = code
	persistErr = s.updateOutboxPayloadUnderOutboxMu(dCtx, session.Cache, item.ID, pl)
	s.recordPausedTargetOutbox(session, item.ID, pausedOutboxMarker{
		roomID:           roomID,
		targetComputerID: targetID,
		code:             code,
		persisted:        persistErr == nil,
		persistErr:       persistErr,
	})

	// Restore sanitized draft text + pinned target_computer_id into the room
	// composer only after live-row existence and SQLite payload update succeed.
	if persistErr == nil && strings.TrimSpace(roomID) != "" {
		s.mu.Lock()
		if s.sameWorkspaceSessionLocked(session) {
			if strings.TrimSpace(s.roomDrafts[roomID]) == "" {
				if s.roomDrafts == nil {
					s.roomDrafts = map[string]string{}
				}
				if s.roomDraftMeta == nil {
					s.roomDraftMeta = map[string]RoomDraftMeta{}
				}
				draftText := pl.RawMessage
				meta := s.roomDraftMeta[roomID]
				meta.TargetComputerID = targetID
				if len(pl.ContextMessageIDs) > 0 && meta.ReplyToID == "" {
					meta.ReplyToID = strings.TrimSpace(pl.ContextMessageIDs[0])
				}
				if len(pl.InlineQuotes) > 0 && len(meta.InlineQuotes) == 0 {
					meta.InlineQuotes = append([]InlineQuote(nil), pl.InlineQuotes...)
				}
				if tombstones := s.retractedSetForRoomLocked(roomID); len(tombstones) > 0 {
					draftText, meta, _, _ = CleanDraftForRetracted(draftText, meta, tombstones)
				}
				if draftText != "" {
					s.roomDrafts[roomID] = draftText
				}
				if meta.ReplyToID != "" || len(meta.InlineQuotes) > 0 || meta.TargetComputerID != "" {
					s.roomDraftMeta[roomID] = meta
				}
				s.roomDraftSeq[roomID]++
				restored = true
				restoredText = draftText
				restoredMeta = RoomDraftMeta{
					ReplyToID:        meta.ReplyToID,
					InlineQuotes:     append([]InlineQuote(nil), meta.InlineQuotes...),
					TargetComputerID: meta.TargetComputerID,
				}
			}
		}
		s.mu.Unlock()
	}
	s.outboxMu.Unlock()

	if restored {
		s.writeRoomDraftToCache(dCtx, session, session.Cache, roomID, restoredText, restoredMeta)
	}

	s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.target_computer_outbox_paused"))
	if *firstTargetErr == nil {
		*firstTargetErr = &TargetComputerError{
			Code:       code,
			ComputerID: targetID,
			Err:        origErr,
			PersistErr: persistErr,
		}
	}
	return cache.ErrSkipOutboxItem
}

// RevalidatePausedTargetOutbox updates paused target-computer outbox rows for
// roomID after the user explicitly chooses a replacement computer (or "" for
// automatic delivery) so the next drain can replay them cleanly.
func (s *AppStore) RevalidatePausedTargetOutbox(ctx context.Context, roomID, nextTargetComputerID string) (int, error) {
	replacement := strings.TrimSpace(nextTargetComputerID)
	return s.RevalidatePausedTargetOutboxForComputer(ctx, roomID, "", &replacement)
}

// RevalidatePausedTargetOutboxForComputer unpauses paused outbox rows for
// roomID (optionally restricted to rows pinned to matchTargetComputerID).
// When replacementComputerID is nil, each row preserves its original
// target_computer_id (explicit Retry/Revalidate without silent substitution);
// when non-nil, rows are re-targeted to the user-confirmed replacement (or ""
// for automatic routing). Serializes under messageDrainMu -> outboxMu -> s.mu.
func (s *AppStore) RevalidatePausedTargetOutboxForComputer(
	ctx context.Context,
	roomID, matchTargetComputerID string,
	replacementComputerID *string,
) (int, error) {
	s.mu.RLock()
	beforeLockHook := s.testBeforeRevalidateDrainMuLock
	s.mu.RUnlock()
	if beforeLockHook != nil {
		beforeLockHook()
	}
	s.messageDrainMu.Lock()
	defer s.messageDrainMu.Unlock()
	return s.revalidatePausedTargetOutboxLocked(ctx, roomID, matchTargetComputerID, replacementComputerID, nil, false)
}

func (s *AppStore) revalidatePausedTargetOutboxLocked(
	ctx context.Context,
	roomID, matchTargetComputerID string,
	replacementComputerID *string,
	freshRoster []api.LocalComputer,
	requireFreshRoster bool,
) (int, error) {
	session := s.SessionFor(ctx)
	cs := session.Cache
	if cs == nil || strings.TrimSpace(roomID) == "" {
		return 0, nil
	}
	rid := strings.TrimSpace(roomID)
	matchTarget := strings.TrimSpace(matchTargetComputerID)

	var firstRejectErr error
	updated, updateErr := func() (int, error) {
		s.outboxMu.Lock()
		defer s.outboxMu.Unlock()
		s.mu.RLock()
		pausedInMem := make(map[int64]pausedOutboxMarker, len(s.pausedTargetOutbox))
		for id, m := range s.pausedTargetOutbox {
			pausedInMem[id] = m
		}
		s.mu.RUnlock()
		items, err := cs.ListOutboxByKind(ctx, "message.create")
		if err != nil {
			return 0, err
		}
		var revalidatedIDs []int64
		clearRevalidated := func() {
			if len(revalidatedIDs) == 0 {
				return
			}
			s.mu.Lock()
			for _, id := range revalidatedIDs {
				delete(s.pausedTargetOutbox, id)
			}
			s.mu.Unlock()
		}
		count := 0
		for _, item := range items {
			if item.TargetID != rid {
				continue
			}
			var pl messageOutboxPayload
			if json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil {
				continue
			}
			if pl.TenantID != "" && session.TenantID != "" && pl.TenantID != session.TenantID {
				continue
			}
			_, inMemPaused := pausedInMem[item.ID]
			if strings.TrimSpace(pl.TargetRevalidationCode) == "" && !inMemPaused {
				continue
			}
			curTarget := strings.TrimSpace(pl.TargetComputerID)
			if matchTarget != "" && curTarget != matchTarget {
				continue
			}
			nextTarget := curTarget
			if replacementComputerID != nil {
				nextTarget = strings.TrimSpace(*replacementComputerID)
			}
			if requireFreshRoster && nextTarget != "" {
				if freshRoster == nil {
					if firstRejectErr == nil {
						firstRejectErr = &TargetComputerError{
							Code:       api.ErrCodeTargetComputerUnavailable,
							ComputerID: nextTarget,
						}
					}
					continue
				}
				if code, rejected := evaluateTargetComputerInList(nextTarget, freshRoster); rejected {
					if firstRejectErr == nil {
						firstRejectErr = &TargetComputerError{
							Code:       code,
							ComputerID: nextTarget,
						}
					}
					continue
				}
			}
			needsPersist := strings.TrimSpace(pl.TargetRevalidationCode) != "" || curTarget != nextTarget
			if needsPersist {
				pl.TargetComputerID = nextTarget
				pl.TargetRevalidationCode = ""
				if uErr := s.updateOutboxPayloadUnderOutboxMu(ctx, cs, item.ID, pl); uErr != nil {
					clearRevalidated()
					return count, uErr
				}
			}
			revalidatedIDs = append(revalidatedIDs, item.ID)
			count++
		}
		clearRevalidated()
		return count, nil
	}()
	if updateErr != nil {
		return updated, updateErr
	}
	if updated == 0 && firstRejectErr != nil {
		return 0, firstRejectErr
	}
	return updated, nil
}

// RevalidateAndDrainPausedTargetOutbox atomically unpauses matching target-computer
// outbox rows verified against freshRoster and drains the message outbox under
// messageDrainMu. Passing a non-nil freshRoster requires every retained non-empty
// target_computer_id to be online in freshRoster before clearing any pause marker.
func (s *AppStore) RevalidateAndDrainPausedTargetOutbox(
	ctx context.Context,
	roomID, matchTargetComputerID string,
	replacementComputerID *string,
	freshRoster []api.LocalComputer,
) (int, int, error) {
	s.messageDrainMu.Lock()

	requireFresh := replacementComputerID == nil || strings.TrimSpace(*replacementComputerID) != ""
	revalidated, err := s.revalidatePausedTargetOutboxLocked(
		ctx,
		roomID,
		matchTargetComputerID,
		replacementComputerID,
		freshRoster,
		requireFresh,
	)
	if err != nil {
		s.messageDrainMu.Unlock()
		return revalidated, 0, err
	}
	drained, drainErr := s.drainMessageOutboxLocked(ctx, s.ReplaySession(ctx))
	return revalidated, drained, drainErr
}

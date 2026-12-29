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

// TargetComputerError represents a fail-closed rejection when a pinned
// target_computer_id is offline, revoked/unavailable, or mismatched with the
// room's agent recipient. Callers inspect Code rather than matching prose.
type TargetComputerError struct {
	Code       string
	ComputerID string
	Err        error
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
	return e.Code
}

func (e *TargetComputerError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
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
) error {
	targetID := strings.TrimSpace(pl.TargetComputerID)
	if targetID == "" {
		return nil
	}
	// Already paused awaiting explicit user revalidation: never blindly retry
	// or strip target_computer_id on subsequent automatic drains.
	if code := strings.TrimSpace(pl.TargetRevalidationCode); code != "" {
		if *firstTargetErr == nil {
			*firstTargetErr = &TargetComputerError{Code: code, ComputerID: targetID}
		}
		return cache.ErrSkipOutboxItem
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
		if !s.acceptReplayResult(session, listErr) || s.OutboxSession() != session {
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
	targetID := strings.TrimSpace(pl.TargetComputerID)
	pl.TargetRevalidationCode = code
	s.cacheWriteMu.Lock()
	_ = session.Cache.UpdateOutboxPayload(dCtx, item.ID, pl)
	s.cacheWriteMu.Unlock()

	// Restore draft text + pinned target_computer_id into the room composer when
	// the user has not typed a newer draft, ensuring zero lost text on relaunch.
	if strings.TrimSpace(roomID) != "" {
		restored := false
		var restoredText string
		var restoredMeta RoomDraftMeta
		s.mu.Lock()
		if s.sameWorkspaceSessionLocked(session) {
			if strings.TrimSpace(s.roomDrafts[roomID]) == "" {
				if s.roomDrafts == nil {
					s.roomDrafts = map[string]string{}
				}
				if s.roomDraftMeta == nil {
					s.roomDraftMeta = map[string]RoomDraftMeta{}
				}
				s.roomDrafts[roomID] = pl.RawMessage
				meta := s.roomDraftMeta[roomID]
				meta.TargetComputerID = targetID
				if len(pl.ContextMessageIDs) > 0 && meta.ReplyToID == "" {
					meta.ReplyToID = strings.TrimSpace(pl.ContextMessageIDs[0])
				}
				if len(pl.InlineQuotes) > 0 && len(meta.InlineQuotes) == 0 {
					meta.InlineQuotes = append([]InlineQuote(nil), pl.InlineQuotes...)
				}
				s.roomDraftMeta[roomID] = meta
				s.roomDraftSeq[roomID]++
				restored = true
				restoredText = pl.RawMessage
				restoredMeta = RoomDraftMeta{
					ReplyToID:        meta.ReplyToID,
					InlineQuotes:     append([]InlineQuote(nil), meta.InlineQuotes...),
					TargetComputerID: meta.TargetComputerID,
				}
			}
		}
		s.mu.Unlock()
		if restored {
			s.writeRoomDraftToCache(dCtx, session, session.Cache, roomID, restoredText, restoredMeta)
		}
	}

	s.setStatusMessageForSession(session, i18n.T("state.toast.target_computer_outbox_paused"))
	if *firstTargetErr == nil {
		*firstTargetErr = &TargetComputerError{
			Code:       code,
			ComputerID: targetID,
			Err:        origErr,
		}
	}
	return cache.ErrSkipOutboxItem
}

// RevalidatePausedTargetOutbox updates paused target-computer outbox rows for
// roomID after the user explicitly chooses a replacement computer (or "" for
// automatic delivery) so the next drain can replay them cleanly.
func (s *AppStore) RevalidatePausedTargetOutbox(ctx context.Context, roomID, nextTargetComputerID string) (int, error) {
	session := s.SessionFor(ctx)
	cs := session.Cache
	if cs == nil || strings.TrimSpace(roomID) == "" {
		return 0, nil
	}
	rid := strings.TrimSpace(roomID)
	cleanTarget := strings.TrimSpace(nextTargetComputerID)
	s.cacheWriteMu.Lock()
	defer s.cacheWriteMu.Unlock()
	items, err := cs.ListOutboxByKind(ctx, "message.create")
	if err != nil {
		return 0, err
	}
	updated := 0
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
		if strings.TrimSpace(pl.TargetRevalidationCode) == "" {
			continue
		}
		pl.TargetComputerID = cleanTarget
		pl.TargetRevalidationCode = ""
		if uErr := cs.UpdateOutboxPayload(ctx, item.ID, pl); uErr != nil {
			return updated, uErr
		}
		updated++
	}
	return updated, nil
}

package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/herdr"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

// PendingDecisionItem aggregates an unresolved DecisionRequestedMessageCard with its source Room context.
type PendingDecisionItem struct {
	RoomID         string
	RoomName       string
	RoomKind       string
	ParentRoomID   *string
	AlterEgoTaskID *string
	MessageID      string
	Card           api.DecisionRequestedMessageCard
	CreatedAt      time.Time
	Snoozed        bool
	SnoozedUntil   *time.Time
}

// SetComposerReturnSends toggles and persists whether pressing bare Return in the mobile chat
// composer submits the message (false by default on mobile; Cmd/Ctrl+Enter always sends).
func (s *AppStore) SetComposerReturnSends(enabled bool) {
	p := s.effectivePreferences()
	p.ComposerReturnSends = enabled
	_ = s.UpdatePreferences(p)
}

// GetDraft returns the unsent draft text for roomID.
func (s *AppStore) GetDraft(roomID string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return ""
	}
	return s.roomDrafts[roomID]
}

// SetDraft stores the unsent draft text for roomID without losing state across tab/room switches.
func (s *AppStore) SetDraft(roomID, text string) {
	s.SetDraftFor(context.Background(), roomID, text)
}

func (s *AppStore) SetDraftFor(ctx context.Context, roomID, text string) {
	if roomID == "" {
		return
	}
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	if s.biometricLocked || (s.workspaceGen != 0 && session.Scope == "") {
		s.mu.Unlock()
		return
	}
	if text == "" {
		delete(s.roomDrafts, roomID)
		if meta, ok := s.roomDraftMeta[roomID]; ok {
			meta.InlineQuotes = nil
			if meta.ReplyToID == "" && meta.TargetComputerID == "" {
				delete(s.roomDraftMeta, roomID)
			} else {
				s.roomDraftMeta[roomID] = meta
			}
		}
	} else {
		s.roomDrafts[roomID] = text
		if meta, ok := s.roomDraftMeta[roomID]; ok && len(meta.InlineQuotes) > 0 {
			meta.InlineQuotes = FilterActiveInlineQuotes(text, meta.InlineQuotes)
			if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
				delete(s.roomDraftMeta, roomID)
			} else {
				s.roomDraftMeta[roomID] = meta
			}
		}
	}
	s.roomDraftSeq[roomID]++
	metaCopy := s.roomDraftMeta[roomID]
	metaCopy.InlineQuotes = append([]InlineQuote(nil), metaCopy.InlineQuotes...)
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	s.mu.Unlock()

	s.writeRoomDraftToCache(ctx, session, cs, roomID, text, metaCopy)
}

// DraftSeq returns the monotonic revision number for roomID's stored draft.
func (s *AppStore) DraftSeq(roomID string) uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.roomDraftSeq[roomID]
}

// ClearDraftIfSeq removes roomID's stored draft only if it has not been edited
// since seq was captured, preventing an in-flight send from clobbering newer input.
func (s *AppStore) ClearDraftIfSeq(roomID string, seq uint64) {
	if roomID == "" {
		return
	}
	s.mu.Lock()
	cleared := false
	session := s.outboxSessionLocked()
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	if s.roomDraftSeq[roomID] == seq {
		delete(s.roomDrafts, roomID)
		delete(s.roomDraftMeta, roomID)
		s.roomDraftSeq[roomID]++
		cleared = true
	}
	s.mu.Unlock()
	if cleared {
		s.writeRoomDraftToCache(context.Background(), session, cs, roomID, "", RoomDraftMeta{})
	}
}

// ExportDrafts returns a copy of all unsent drafts (suitable for mygo.KeepState persistence).
func (s *AppStore) ExportDrafts() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return nil
	}
	out := make(map[string]string, len(s.roomDrafts))
	for k, v := range s.roomDrafts {
		out[k] = v
	}
	return out
}

// RestoreDrafts merges restored drafts without clobbering newer in-memory drafts.
func (s *AppStore) RestoreDrafts(drafts map[string]string) {
	s.mu.Lock()
	// The legacy in-memory API has no owner. Never import it into a host.
	if s.identityHostID != "" || s.workspaceGen != 0 || s.biometricLocked {
		s.mu.Unlock()
		return
	}
	for k, v := range drafts {
		if _, exists := s.roomDrafts[k]; !exists && v != "" {
			s.roomDrafts[k] = v
			s.roomDraftSeq[k]++
		}
	}
	s.mu.Unlock()
}

// RoomMessages returns a copy of currently loaded/cached messages for roomID.
func (s *AppStore) RoomMessages(roomID string) ([]api.Message, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return nil, false
	}
	return append([]api.Message(nil), s.roomMessages[roomID]...), s.roomHasMore[roomID]
}

// RunPresentationEvents returns the parsed runtime presentation event timeline for runID.
func (s *AppStore) RunPresentationEvents(runID string) []api.ParsedPresentationEvent {
	s.mu.RLock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		s.mu.RUnlock()
		return nil
	}
	raw := append([]api.RuntimePresentationEvent(nil), s.runPresEvents[runID]...)
	s.mu.RUnlock()
	out := make([]api.ParsedPresentationEvent, 0, len(raw))
	for _, ev := range raw {
		out = append(out, api.ParsePresentationEvent(ev))
	}
	return out
}

// RoomRunStatuses returns active/recent runs belonging to roomID.
func (s *AppStore) RoomRunStatuses(roomID string) []api.RoomRunStatus {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return nil
	}
	var out []api.RoomRunStatus
	for _, run := range s.activeRuns {
		if run.RoomID == roomID {
			out = append(out, run)
		}
	}
	return out
}

// LoadRoomMessages fetches messages for roomID (with SQLite cache fallback when offline)
// and registers the room cursor on the single SSE stream.
func (s *AppStore) LoadRoomMessages(ctx context.Context, roomID string, older bool) error {
	if roomID == "" {
		return nil
	}
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, gen, cs := session.Client, session.Generation, session.Cache
	if gen != s.workspaceGen || s.biometricLocked {
		s.mu.Unlock()
		return context.Canceled
	}
	cursor := ""
	if older {
		cursor = s.roomNextCursor[roomID]
	} else {
		// Record the selection before I/O. Neither pagination nor a late
		// response from another room should move the live detail target.
		s.roomBodies.current = roomID
	}
	s.mu.Unlock()

	if !older && cs != nil {
		if cached, err := cs.ListMessages(ctx, roomID, 100); err == nil && len(cached) > 0 {
			s.mu.Lock()
			if s.sameWorkspaceSessionLocked(session) && s.roomBodies.current == roomID && len(s.roomMessages[roomID]) == 0 {
				s.roomMessages[roomID] = s.filterMessagesAgainstTombstonesLocked(roomID, cached)
				s.rebuildPendingDecisionsLocked()
			}
			s.mu.Unlock()
			s.notify()
		}
	}

	if client == nil {
		s.mu.Lock()
		if s.sameWorkspaceSessionLocked(session) {
			s.offlineViewingCache = true
		}
		s.mu.Unlock()
		s.notify()
		return errors.New(i18n.T("state.toast.offline_cached_messages"))
	}

	ctx, release := session.Bind(ctx)
	defer release()
	page, err := client.ListMessages(ctx, roomID, 50, cursor)
	if err != nil {
		s.mu.Lock()
		if s.sameWorkspaceSessionLocked(session) && s.roomBodies.current == roomID && len(s.roomMessages[roomID]) > 0 {
			s.offlineViewingCache = true
		}
		s.mu.Unlock()
		s.notify()
		return err
	}

	// Sample the local run mutation sequence immediately before issuing this
	// room's run-statuses GET so SSE updates received while ListMessages was
	// blocked are not misclassified as newer than this GET.
	s.mu.RLock()
	preGetRunSeq := s.nextRunMutationSeq
	s.mu.RUnlock()

	// Fetch active run statuses for this room too.
	runs, runsErr := client.ListRoomRunStatuses(ctx, roomID)

	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) || (!older && s.roomBodies.current != roomID) {
		s.mu.Unlock()
		return context.Canceled
	}
	var confirmedRetracted, inferredRetracted []string
	var visibleItems []api.Message
	if older {
		visibleItems = s.prependRoomHistoryLocked(roomID, page)
	} else {
		var applied bool
		applied, confirmedRetracted, inferredRetracted, visibleItems = s.applyRoomBodyLocked(roomID, page, false)
		if !applied {
			s.mu.Unlock()
			return nil
		}
		if s.stream != nil {
			s.stream.SetRoomCursor(roomID, page.SnapshotRoomSeq)
		}
	}
	if runsErr == nil {
		s.mergeRoomRunsSinceLocked(roomID, runs, preGetRunSeq)
	}
	s.rebuildPendingDecisionsLocked()
	s.offlineViewingCache = false
	s.transientError = ""
	s.mu.Unlock()

	if cs != nil && len(visibleItems) > 0 {
		_ = s.writeRoomMessagesToCache(ctx, session, cs, roomID, visibleItems)
	}
	if len(confirmedRetracted) > 0 || len(inferredRetracted) > 0 {
		s.applyPageRetractionsForSession(ctx, session, roomID, confirmedRetracted, inferredRetracted, page.SnapshotRoomSeq, true)
	}
	s.notify()
	return nil
}

// SendMessageOptions configures optional draft-preservation, inline-quote
// provenance, explicit paired-computer targeting, and stable idempotency
// behavior for SendMessageWithOptions.
type SendMessageOptions struct {
	PreserveDraft       bool
	ClientMessageID     string
	InlineQuotes        []InlineQuote
	TargetComputerID    string
	ClearTargetComputer bool
}

// IsValidClientMessageID reports whether raw is a safe ASCII token (1..128 chars,
// [A-Za-z0-9._:-]) suitable for HTTP Idempotency-Key propagation and SQLite outbox dedup.
func IsValidClientMessageID(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > 128 {
		return false
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		ok := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '_' || c == '-' || c == '.' || c == ':'
		if !ok {
			return false
		}
	}
	return true
}

// SendMessage posts a new message (with optional reply and attachment uploads) to roomID.
// When offline, queues into the SQLite outbox so it never loses user input.
func (s *AppStore) SendMessage(ctx context.Context, roomID, text string, replyToID *string, uploadIDs []string) (api.Message, error) {
	return s.sendMessageInternal(ctx, roomID, text, replyToID, uploadIDs, s.DraftSeq(roomID), SendMessageOptions{})
}

// SendMessageWithOptions posts a new message honoring optional draft preservation and a
// caller-provided stable client idempotency key.
func (s *AppStore) SendMessageWithOptions(ctx context.Context, roomID, text string, replyToID *string, uploadIDs []string, opts SendMessageOptions) (api.Message, error) {
	return s.sendMessageInternal(ctx, roomID, text, replyToID, uploadIDs, s.DraftSeq(roomID), opts)
}

// SendMessageForDraftSeq posts a new message and clears roomID's draft on success
// only if its revision still matches expectedDraftSeq (never clobbering edits made
// while the send request was in flight).
func (s *AppStore) SendMessageForDraftSeq(ctx context.Context, roomID, text string, replyToID *string, uploadIDs []string, expectedDraftSeq uint64) (api.Message, error) {
	return s.sendMessageInternal(ctx, roomID, text, replyToID, uploadIDs, expectedDraftSeq, SendMessageOptions{})
}

func (s *AppStore) sendMessageInternal(ctx context.Context, roomID, text string, replyToID *string, uploadIDs []string, expectedDraftSeq uint64, opts SendMessageOptions) (api.Message, error) {
	rawText := text
	text = strings.TrimSpace(text)
	if text == "" && len(uploadIDs) == 0 {
		return api.Message{}, errors.New(i18n.T("state.err.empty_message"))
	}
	ikey := fmt.Sprintf("mob_%d", time.Now().UnixNano())
	if customKey := strings.TrimSpace(opts.ClientMessageID); customKey != "" {
		if !IsValidClientMessageID(customKey) {
			return api.Message{}, errors.New("state: invalid client_message_id")
		}
		ikey = customKey
	}

	s.mu.RLock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, online, cs, tenantID := session.Client, session.Online, session.Cache, session.TenantID
	helperID := s.findHelperIDForRoomLocked(roomID)
	archived := s.isRoomOrHelperArchivedLocked(roomID, helperID)
	tombstones := s.retractedSetForRoomLocked(roomID)
	draftQuotes := append([]InlineQuote(nil), s.roomDraftMeta[roomID].InlineQuotes...)
	draftTargetComputerID := strings.TrimSpace(s.roomDraftMeta[roomID].TargetComputerID)
	s.mu.RUnlock()

	targetComputerID := strings.TrimSpace(opts.TargetComputerID)
	if targetComputerID == "" && !opts.PreserveDraft && !opts.ClearTargetComputer {
		targetComputerID = draftTargetComputerID
	}

	effectiveQuotes := FilterActiveInlineQuotes(rawText, opts.InlineQuotes)
	if len(effectiveQuotes) == 0 && !opts.PreserveDraft && len(draftQuotes) > 0 {
		effectiveQuotes = FilterActiveInlineQuotes(rawText, draftQuotes)
	}
	if len(effectiveQuotes) == 0 {
		effectiveQuotes = FilterActiveInlineQuotes(text, opts.InlineQuotes)
	}

	var contextMsgIDs []string
	replyStripped := false
	if replyToID != nil && strings.TrimSpace(*replyToID) != "" {
		rid := strings.TrimSpace(*replyToID)
		if tombstones[rid] {
			replyStripped = true
		} else {
			contextMsgIDs = []string{rid}
		}
	}
	quoteStripped := false
	if len(tombstones) > 0 && len(effectiveQuotes) > 0 {
		cleaned, kept, stripped := CleanQuotePrefixes(rawText, effectiveQuotes, tombstones)
		if stripped {
			quoteStripped = true
			text = strings.TrimSpace(cleaned)
			effectiveQuotes = kept
		} else if cleanedTrimmed, keptTrimmed, strippedTrimmed := CleanQuotePrefixes(text, effectiveQuotes, tombstones); strippedTrimmed {
			quoteStripped = true
			text = strings.TrimSpace(cleanedTrimmed)
			effectiveQuotes = keptTrimmed
		}
	}
	if (quoteStripped || replyStripped) && text == "" && len(uploadIDs) == 0 {
		cleared := false
		s.mu.Lock()
		if !opts.PreserveDraft && s.roomDraftSeq[roomID] == expectedDraftSeq {
			delete(s.roomDrafts, roomID)
			delete(s.roomDraftMeta, roomID)
			s.roomDraftSeq[roomID]++
			cleared = true
		}
		s.mu.Unlock()
		if cleared {
			s.writeRoomDraftToCache(ctx, session, cs, roomID, "", RoomDraftMeta{})
		}
		s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
		return api.Message{}, ErrQuotedMessageWithdrawn
	}

	if replyStripped && !quoteStripped && text != "" {
		if _, rest, hasBlock := extractLeadingBlockquote(normalizeQuoteNewlines(text)); hasBlock {
			quoteStripped = true
			text = strings.TrimSpace(rest)
			if text == "" && len(uploadIDs) == 0 {
				cleared := false
				s.mu.Lock()
				if !opts.PreserveDraft && s.roomDraftSeq[roomID] == expectedDraftSeq {
					delete(s.roomDrafts, roomID)
					delete(s.roomDraftMeta, roomID)
					s.roomDraftSeq[roomID]++
					cleared = true
				}
				s.mu.Unlock()
				if cleared {
					s.writeRoomDraftToCache(ctx, session, cs, roomID, "", RoomDraftMeta{})
				}
				s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
				return api.Message{}, ErrQuotedMessageWithdrawn
			}
		}
	}

	segments := []api.MessageSegment{}
	if text != "" {
		segments = append(segments, api.MessageSegment{Type: "text", Content: text})
	}
	req := api.CreateMessageRequest{
		RawMessage:          text,
		Segments:            segments,
		ContextMessageIDs:   contextMsgIDs,
		AttachmentUploadIDs: uploadIDs,
		TargetComputerID:    targetComputerID,
	}

	if archived {
		s.SetTransientError(helpers.ErrHelperArchived.Error())
		return api.Message{}, helpers.ErrHelperArchived
	}

	if targetComputerID != "" {
		if tcErr := s.preflightTargetComputer(ctx, session, roomID, targetComputerID, opts.PreserveDraft); tcErr != nil {
			return api.Message{}, tcErr
		}
	}

	if client == nil || !online {
		if cs != nil {
			pl := messageOutboxPayload{
				CreateMessageRequest: req,
				TenantID:             tenantID,
				HelperID:             helperID,
				InlineQuotes:         FilterActiveInlineQuotes(text, effectiveQuotes),
			}
			if err := cs.EnqueueOutbox(ctx, ikey, "message.create", roomID, pl); err != nil {
				return api.Message{}, err
			}
			cleared := false
			s.mu.Lock()
			if s.workspaceGen != session.Generation {
				s.mu.Unlock()
				return api.Message{}, context.Canceled
			}
			if !opts.PreserveDraft && s.roomDraftSeq[roomID] == expectedDraftSeq {
				delete(s.roomDrafts, roomID)
				delete(s.roomDraftMeta, roomID)
				s.roomDraftSeq[roomID]++
				cleared = true
			}
			s.mu.Unlock()
			if cleared {
				s.writeRoomDraftToCache(ctx, session, cs, roomID, "", RoomDraftMeta{})
			}
			s.RefreshCacheStats(ctx, session)
			s.setStatusMessageForSession(session, i18n.T("state.toast.offline_queued_outbox"))
			return api.Message{}, nil
		}
		return api.Message{}, errors.New(i18n.T("state.err.not_connected"))
	}

	callerCtx := ctx
	ctx, release := session.Bind(ctx)
	defer release()

	s.mu.RLock()
	beforePostHook := s.testBeforeOnlineMessagePost
	s.mu.RUnlock()

	refIDs := collectAllPayloadRefIDs(req.ContextMessageIDs, effectiveQuotes)
	sendID, sendCtx, sendEntry, alreadyRetracted := s.registerInFlightSend(ctx, roomID, refIDs)
	if alreadyRetracted {
		latestWithdrawn := s.retractedSetForRoom(roomID)
		cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(messageOutboxPayload{
			CreateMessageRequest: req,
			InlineQuotes:         effectiveQuotes,
		}, latestWithdrawn)
		if changed && shouldDrop {
			s.ClearDraftIfSeq(roomID, expectedDraftSeq)
			s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
			return api.Message{}, ErrQuotedMessageWithdrawn
		}
		if changed {
			req = cleaned.CreateMessageRequest
			effectiveQuotes = cleaned.InlineQuotes
			refIDs = collectAllPayloadRefIDs(req.ContextMessageIDs, effectiveQuotes)
		}
		sendID, sendCtx, sendEntry, _ = s.registerInFlightSend(ctx, roomID, refIDs)
	}
	defer s.unregisterInFlightSend(sendID, sendEntry)

	if beforePostHook != nil {
		beforePostHook(roomID)
	}
	if sendEntry != nil && sendEntry.retracted.Load() {
		latestWithdrawn := s.retractedSetForRoom(roomID)
		cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(messageOutboxPayload{
			CreateMessageRequest: req,
			InlineQuotes:         effectiveQuotes,
		}, latestWithdrawn)
		if !changed || shouldDrop {
			s.ClearDraftIfSeq(roomID, expectedDraftSeq)
			s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
			return api.Message{}, ErrQuotedMessageWithdrawn
		}
		req = cleaned.CreateMessageRequest
		effectiveQuotes = cleaned.InlineQuotes
		refIDs = collectAllPayloadRefIDs(req.ContextMessageIDs, effectiveQuotes)
		s.unregisterInFlightSend(sendID, sendEntry)
		sendID, sendCtx, sendEntry, alreadyRetracted = s.registerInFlightSend(ctx, roomID, refIDs)
		if alreadyRetracted {
			s.ClearDraftIfSeq(roomID, expectedDraftSeq)
			s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
			return api.Message{}, ErrQuotedMessageWithdrawn
		}
	}

	msg, err := client.CreateMessage(sendCtx, roomID, req, ikey)
	retractedDuringPost := (sendEntry != nil && sendEntry.retracted.Load()) || s.hasAnyRetractedRef(roomID, refIDs)
	if retractedDuringPost {
		s.ClearDraftIfSeq(roomID, expectedDraftSeq)
		s.mu.Lock()
		if s.sameWorkspaceSessionLocked(session) {
			catchupCtx := s.connSessionCtx
			if catchupCtx == nil || catchupCtx.Err() != nil {
				catchupCtx = s.workspaceCtx
			}
			if catchupCtx == nil || catchupCtx.Err() != nil {
				catchupCtx = callerCtx
			}
			s.queueRoomBodyLocked(catchupCtx, session.connGen, roomID, 0)
		}
		s.mu.Unlock()
		s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
		return api.Message{}, ErrQuotedMessageWithdrawn
	}
	if err != nil {
		if code, ok := api.ClassifyTargetComputerError(err); ok {
			return api.Message{}, s.handleTargetComputerSendRejection(ctx, session, roomID, targetComputerID, code, err, opts.PreserveDraft)
		}
		if isArchived, reason := helpers.ClassifyArchivedRejection(err, false); isArchived {
			s.quarantineDraft(ctx, session, tenantID, helperID, roomID, ikey, text, reason)
		}
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.Message{}, context.Canceled
		}
		return api.Message{}, err
	}

	cleared := false
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.Message{}, context.Canceled
	}
	s.upsertRoomMessageLocked(roomID, msg)
	if !opts.PreserveDraft && s.roomDraftSeq[roomID] == expectedDraftSeq {
		delete(s.roomDrafts, roomID)
		delete(s.roomDraftMeta, roomID)
		s.roomDraftSeq[roomID]++
		cleared = true
	}
	s.transientError = ""
	s.mu.Unlock()

	if cleared {
		s.writeRoomDraftToCache(ctx, session, cs, roomID, "", RoomDraftMeta{})
	}
	if cs != nil {
		_ = s.writeRoomMessagesToCache(ctx, session, cs, roomID, []api.Message{msg})
	}
	s.notify()
	return msg, nil
}

// QueueHelperMessage defers direct-room resolution when the helper has
// no cached room. Looking it up while offline would require an unverified client.
func (s *AppStore) QueueHelperMessage(ctx context.Context, helperID, agentID, text string) error {
	session := s.SessionFor(ctx)
	if session.Scope == "" || session.Cache == nil || session.TenantID == "" || helperID == "" || agentID == "" {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	pl := messageOutboxPayload{TenantID: session.TenantID, HelperID: helperID, DirectPeerID: agentID,
		CreateMessageRequest: api.CreateMessageRequest{RawMessage: text, Segments: []api.MessageSegment{{Type: "text", Content: text}}}}
	if err := session.Cache.EnqueueOutbox(ctx, fmt.Sprintf("mob_%d", time.Now().UnixNano()), "message.create", agentID, pl); err != nil {
		return err
	}
	s.RefreshCacheStats(ctx, session)
	s.notify()
	return nil
}

// DrainMessageOutbox replays any queued offline "message.create" entries from
// the per-host SQLite outbox without touching other outbox kinds or other
// tenants. Messages whose target room or helper was archived remotely are
// quarantined as recovered drafts and permanently removed from the outbox so
// they never replay on reconnect or after a later restore.
func (s *AppStore) DrainMessageOutbox(ctx context.Context) (int, error) {
	s.messageDrainMu.Lock()
	defer s.messageDrainMu.Unlock()

	return s.drainMessageOutbox(ctx, s.ReplaySession(ctx))
}

func (s *AppStore) drainMessageOutbox(ctx context.Context, session OutboxSession) (int, error) {
	if session.Client == nil || session.Cache == nil || !session.Online {
		return 0, nil
	}
	callerCtx := ctx
	ctx, release := session.Bind(ctx)
	defer release()
	matchTenant := func(item cache.OutboxItem) bool {
		var pl messageOutboxPayload
		if json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil {
			// Let sendFn reject corrupt JSON permanently.
			return true
		}
		if pl.TenantID != "" && pl.TenantID != session.TenantID {
			return false
		}
		return true
	}
	var firstTargetErr error
	sent, err := session.Cache.DrainOutboxFiltered(ctx, "message.create", matchTenant, func(dCtx context.Context, item cache.OutboxItem) (cbErr error) {
		defer func() {
			if cbErr == nil || errors.Is(cbErr, cache.ErrPermanentOutboxFailure) ||
				(!errors.Is(cbErr, cache.ErrSkipOutboxItem) && !errors.Is(cbErr, cache.ErrStopOutboxDrain) && item.Attempts+1 >= cache.MaxOutboxAttempts) {
				s.clearPausedTargetOutboxItem(item.ID)
			}
		}()
		var pl messageOutboxPayload
		uErr := json.Unmarshal([]byte(item.PayloadJSON), &pl)
		roomID := item.TargetID
		if pl.DirectPeerID != "" {
			if pl.TenantID != session.TenantID || session.TenantID == "" || pl.HelperID == "" || pl.DirectPeerID != item.TargetID {
				return cache.ErrSkipOutboxItem
			}
			roomID = ""
		}
		archived := s.isRoomOrHelperArchived(roomID, pl.HelperID)
		// Listing the queue or sending the previous row can outlive this session.
		// Stop before dispatch or quarantine, not after a successful send needs its ACK.
		if s.OutboxSession() != session {
			return cache.ErrStopOutboxDrain
		}
		if uErr != nil {
			return cache.PermanentOutboxError(uErr)
		}
		if archived {
			if !s.quarantineDraft(dCtx, session, session.TenantID, pl.HelperID, roomID, item.IdempotencyKey, pl.RawMessage, "helper_archived") {
				return cache.ErrStopOutboxDrain
			}
			return cache.PermanentOutboxError(helpers.ErrHelperArchived)
		}
		if pl.DirectPeerID != "" {
			room, err := session.Client.OpenDirectRoom(dCtx, session.TenantID, pl.DirectPeerID)
			if !s.acceptReplayResult(session, err) || s.OutboxSession() != session {
				return cache.ErrStopOutboxDrain
			}
			if err != nil {
				return err
			}
			if room.ID == "" {
				return errors.New("state: helper room unavailable")
			}
			roomID = room.ID
		}
		var sendID uint64
		var sendEntry *inFlightSend
		sendCtx := dCtx
		cleanupSend := func() {
			if sendID != 0 || sendEntry != nil {
				s.unregisterInFlightSend(sendID, sendEntry)
				sendID = 0
				sendEntry = nil
			}
		}
		defer cleanupSend()

		if roomID != "" {
			if knownWithdrawn := s.retractedSetForRoom(roomID); len(knownWithdrawn) > 0 {
				cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, knownWithdrawn)
				if changed {
					if shouldDrop {
						s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
						return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
					}
					pl = cleaned
					s.cacheWriteMu.Lock()
					_ = session.Cache.UpdateOutboxPayload(dCtx, item.ID, pl)
					s.cacheWriteMu.Unlock()
					s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_cleared"))
				}
			}

			refIDs := collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
			var alreadyRetracted bool
			sendID, sendCtx, sendEntry, alreadyRetracted = s.registerInFlightSend(dCtx, roomID, refIDs)
			if alreadyRetracted {
				if knownWithdrawn := s.retractedSetForRoom(roomID); len(knownWithdrawn) > 0 {
					cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, knownWithdrawn)
					if changed && shouldDrop {
						s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
						return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
					}
					if changed {
						pl = cleaned
						s.cacheWriteMu.Lock()
						_ = session.Cache.UpdateOutboxPayload(dCtx, item.ID, pl)
						s.cacheWriteMu.Unlock()
					}
				}
				refIDs = collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
				sendID, sendCtx, sendEntry, _ = s.registerInFlightSend(dCtx, roomID, refIDs)
			}

			if quoteTargets := s.collectOutboxInlineQuoteTargetIDs(pl); len(quoteTargets) > 0 {
				var confirmedWithdrawn []string
				for _, targetID := range quoteTargets {
					checked, checkErr := session.Client.GetMessage(sendCtx, roomID, targetID)
					if sendEntry != nil && sendEntry.retracted.Load() {
						break
					}
					if !s.acceptReplayResult(session, checkErr) || s.OutboxSession() != session {
						return cache.ErrStopOutboxDrain
					}
					if checkErr != nil {
						if isMessageUnavailableError(checkErr) {
							confirmedWithdrawn = append(confirmedWithdrawn, targetID)
							continue
						}
						return classifyOutboxSendError(checkErr)
					}
					if checked.IsRetracted() {
						confirmedWithdrawn = append(confirmedWithdrawn, targetID)
					}
				}
				if len(confirmedWithdrawn) > 0 {
					s.applyRetractionsForSession(dCtx, session, roomID, confirmedWithdrawn, false)
				}
			}

			// Re-verify the live SQLite outbox row AND current tombstones
			// immediately before POST so a concurrent RetractRoomMessage during
			// preflight GET can never allow a stale quote to be POSTed.
			s.cacheWriteMu.RLock()
			liveItem, exists, getErr := session.Cache.GetOutboxItem(dCtx, item.ID)
			s.cacheWriteMu.RUnlock()
			if getErr != nil {
				return classifyOutboxSendError(getErr)
			}
			if !exists {
				s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
				return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
			}
			if liveItem.PayloadJSON != "" && liveItem.PayloadJSON != item.PayloadJSON {
				var reloaded messageOutboxPayload
				if json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded) == nil {
					pl = reloaded
				}
			}
			if latestWithdrawn := s.retractedSetForRoom(roomID); len(latestWithdrawn) > 0 {
				cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, latestWithdrawn)
				if changed {
					if shouldDrop {
						s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
						return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
					}
					pl = cleaned
					s.cacheWriteMu.Lock()
					_ = session.Cache.UpdateOutboxPayload(dCtx, item.ID, pl)
					s.cacheWriteMu.Unlock()
					s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_cleared"))
				}
			}
			// If our preflight context was canceled by a concurrent retraction
			// but the sanitized payload still has valid non-quoted text, bind a
			// fresh cancelable context for the surviving refs before POSTing.
			if sendEntry != nil && sendEntry.retracted.Load() {
				if strings.TrimSpace(pl.RawMessage) == "" && len(pl.AttachmentUploadIDs) == 0 {
					s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
				cleanupSend()
				refIDs = collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
				sendID, sendCtx, sendEntry, alreadyRetracted = s.registerInFlightSend(dCtx, roomID, refIDs)
				if alreadyRetracted {
					s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
			}
		}

		if strings.TrimSpace(pl.TargetComputerID) != "" {
			if skipErr := s.preflightOutboxTargetComputer(dCtx, session, item, roomID, &pl, &firstTargetErr); skipErr != nil {
				return skipErr
			}
		}

		postRefs := collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
		msg, sendErr := session.Client.CreateMessage(sendCtx, roomID, pl.CreateMessageRequest, item.IdempotencyKey)
		if sendEntry != nil && sendEntry.retracted.Load() || s.hasAnyRetractedRef(roomID, postRefs) {
			s.mu.Lock()
			if s.workspaceGen == session.Generation {
				catchupCtx := s.connSessionCtx
				if catchupCtx == nil || catchupCtx.Err() != nil {
					catchupCtx = s.workspaceCtx
				}
				if catchupCtx == nil || catchupCtx.Err() != nil {
					catchupCtx = callerCtx
				}
				s.queueRoomBodyLocked(catchupCtx, s.connGen, roomID, 0)
			}
			s.mu.Unlock()
			if sendErr == nil {
				return nil
			}
			s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
			return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
		}
		if !s.acceptReplayResult(session, sendErr) {
			return cache.ErrStopOutboxDrain
		}
		if sendErr != nil {
			if strings.TrimSpace(pl.TargetComputerID) != "" {
				if code, ok := api.ClassifyTargetComputerError(sendErr); ok {
					return s.pauseTargetComputerOutboxItem(dCtx, session, item, roomID, pl, code, sendErr, &firstTargetErr)
				}
			}
			if isArchived, reason := helpers.ClassifyArchivedRejection(sendErr, false); isArchived {
				if !s.quarantineDraft(dCtx, session, session.TenantID, pl.HelperID, roomID, item.IdempotencyKey, pl.RawMessage, reason) {
					return cache.ErrStopOutboxDrain
				}
				return cache.PermanentOutboxError(sendErr)
			}
			return classifyOutboxSendError(sendErr)
		}
		s.mu.Lock()
		if s.workspaceGen != session.Generation {
			s.mu.Unlock()
			return cache.ErrStopOutboxDrain
		}
		s.upsertRoomMessageLocked(roomID, msg)
		s.mu.Unlock()
		_ = s.writeRoomMessagesToCache(dCtx, session, session.Cache, roomID, []api.Message{msg})
		return nil
	})
	if err == nil && firstTargetErr != nil {
		err = firstTargetErr
	}
	if sent > 0 || err != nil {
		s.RefreshCacheStats(ctx, session)
		s.notify()
	}
	return sent, err
}

// ToggleRoomPin pins or unpins a room via PUT /v0/rooms/:r/pin.
func (s *AppStore) ToggleRoomPin(ctx context.Context, roomID string, pinned bool) error {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if err := client.UpdateRoomPin(ctx, roomID, pinned); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	for i := range s.rooms {
		if s.rooms[i].ID == roomID {
			if pinned {
				now := time.Now().UTC()
				s.rooms[i].PinnedAt = &now
			} else {
				s.rooms[i].PinnedAt = nil
			}
		}
	}
	s.transientError = ""
	if primary, authErr := s.authorizedRoomOrgScopeKeyLocked(); authErr == nil && primary != "" {
		curOrg := s.loadRoomOrganizationLocked()
		nextOrg := ApplyRoomPinChange(curOrg, roomID, pinned)
		if !config.RoomSidebarOrganizationsEqual(curOrg, nextOrg) {
			if err := s.cfg.SetRoomSidebarOrganization(primary, nextOrg); err == nil {
				s.noteLocalRoomOrgMutationLocked()
			}
		}
	}
	s.mu.Unlock()
	s.notify()
	return nil
}

// SetRoomArchive archives or restores a room via PUT /v0/rooms/:r/archive,
// updates cached room & child thread archived_at state, and clears unread counts
// when archiving.
func (s *AppStore) SetRoomArchive(ctx context.Context, roomID string, archived bool) (api.Room, error) {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		return api.Room{}, errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	updated, err := client.SetRoomArchive(ctx, roomID, archived)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.Room{}, context.Canceled
		}
		return api.Room{}, err
	}
	archivedAt := updated.ArchivedAt
	if archived && archivedAt == nil {
		now := time.Now().UTC()
		archivedAt = &now
	}
	if !archived {
		archivedAt = nil
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.Room{}, context.Canceled
	}
	for i := range s.rooms {
		isTarget := s.rooms[i].ID == roomID
		isChildThread := s.rooms[i].ParentRoomID != nil && *s.rooms[i].ParentRoomID == roomID
		if !isTarget && !isChildThread {
			continue
		}
		if archivedAt != nil {
			ts := *archivedAt
			s.rooms[i].ArchivedAt = &ts
			s.rooms[i].UnreadMessageCount = 0
			s.rooms[i].UnreadMentionCount = 0
		} else {
			s.rooms[i].ArchivedAt = nil
		}
		if isTarget && !updated.UpdatedAt.IsZero() {
			s.rooms[i].UpdatedAt = updated.UpdatedAt
		}
	}
	s.transientError = ""
	freshHelpers := s.rebuildHelpersFromStateLocked()
	cs := s.cacheStore
	tid := s.tenantID
	s.mu.Unlock()
	if cs != nil && tid != "" {
		_ = cs.ReplaceHelpers(ctx, tid, freshHelpers)
	}
	s.notify()
	return updated, nil
}

// MarkRoomRead advances read_through_room_seq via PUT /v0/rooms/:r/read-state.
func (s *AppStore) MarkRoomRead(ctx context.Context, roomID string) error {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	var seq int64
	s.mu.RLock()
	for _, r := range s.rooms {
		if r.ID == roomID {
			seq = r.LatestRoomSeq
			break
		}
	}
	s.mu.RUnlock()
	if seq <= 0 {
		seq = 1
	}
	if err := client.UpdateRoomReadState(ctx, roomID, seq); err != nil {
		return err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	for i := range s.rooms {
		if s.rooms[i].ID == roomID {
			s.rooms[i].ReadThroughRoomSeq = seq
			s.rooms[i].UnreadMessageCount = 0
			s.rooms[i].UnreadMentionCount = 0
		}
	}
	s.mu.Unlock()
	s.notify()
	return nil
}

// MarkAllRoomsRead marks every unread active (non-archived) room as caught up.
func (s *AppStore) MarkAllRoomsRead(ctx context.Context) error {
	session := s.SessionFor(ctx)
	ctx, release := session.Bind(ctx)
	defer release()
	snap := s.Snapshot()
	archivedIDs := make(map[string]bool)
	for _, r := range snap.Rooms {
		if r.ArchivedAt != nil {
			archivedIDs[r.ID] = true
		}
	}
	for _, r := range snap.Rooms {
		if r.ArchivedAt != nil || (r.ParentRoomID != nil && archivedIDs[*r.ParentRoomID]) {
			continue
		}
		if r.UnreadMessageCount > 0 {
			_ = s.MarkRoomRead(ctx, r.ID)
		}
	}
	s.setStatusMessageForSession(session, i18n.T("state.toast.all_caught_up"))
	return nil
}

// SetRoomParticipation switches participation between "joined" and "left" (snooze/mute).
func (s *AppStore) SetRoomParticipation(ctx context.Context, roomID, status string) error {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if _, err := client.SetRoomParticipation(ctx, roomID, status); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	for i := range s.rooms {
		if s.rooms[i].ID == roomID {
			st := status
			s.rooms[i].Participation = &st
		}
	}
	s.transientError = ""
	s.mu.Unlock()
	s.notify()
	return nil
}

// CreateRoom creates a new group Room and prepends it to the room list.
func (s *AppStore) CreateRoom(ctx context.Context, name, description string, memberIDs []string) (api.Room, error) {
	session := s.SessionFor(ctx)
	client, tenantID := session.Client, session.TenantID
	if client == nil || tenantID == "" {
		return api.Room{}, errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	rm, err := client.CreateRoom(ctx, tenantID, strings.TrimSpace(name), strings.TrimSpace(description), memberIDs)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.Room{}, context.Canceled
		}
		return api.Room{}, err
	}
	s.mu.RLock()
	same := s.sameWorkspaceSessionLocked(session)
	s.mu.RUnlock()
	if !same {
		return api.Room{}, context.Canceled
	}
	_ = s.RefreshActiveHost(ctx)
	return rm, nil
}

// OpenDirectRoom opens or creates a DM with peerActorID.
func (s *AppStore) OpenDirectRoom(ctx context.Context, peerActorID string) (api.Room, error) {
	session := s.SessionFor(ctx)
	client, tenantID := session.Client, session.TenantID
	if client == nil || tenantID == "" {
		return api.Room{}, errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	rm, err := client.OpenDirectRoom(ctx, tenantID, peerActorID)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.Room{}, context.Canceled
		}
		return api.Room{}, err
	}
	s.mu.RLock()
	same := s.sameWorkspaceSessionLocked(session)
	s.mu.RUnlock()
	if !same {
		return api.Room{}, context.Canceled
	}
	_ = s.RefreshActiveHost(ctx)
	return rm, nil
}

// DecideCard submits a decision for any of the 14 TeamHub Decision Card kinds
// and updates both Room Chat and Tab 2's Pending Approvals Inbox immediately.
func (s *AppStore) DecideCard(ctx context.Context, roomID, decisionID string, req api.DecisionRequest) (api.Message, error) {
	s.mu.RLock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	cachedCard := s.lookupDecisionCardLocked(roomID, decisionID)
	curActorID := s.currentActorIDForTenantLocked()
	s.mu.RUnlock()

	sanitizedReq, gateErr := enforceCliActionDecisionGate(cachedCard, curActorID, time.Now(), req)
	if gateErr != nil {
		s.setTransientErrorForSession(session, gateErr.Error())
		return api.Message{}, gateErr
	}
	req = sanitizedReq

	client := session.Client
	if client == nil {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.setTransientErrorForSession(session, err.Error())
		return api.Message{}, err
	}
	ctx, release := session.Bind(ctx)
	defer release()
	updated, err := client.DecideDecision(ctx, decisionID, req)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.Message{}, context.Canceled
		}
		return api.Message{}, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.Message{}, context.Canceled
	}
	targetRoom := updated.RoomID
	if targetRoom == "" {
		targetRoom = roomID
	}
	if targetRoom != "" {
		s.upsertRoomMessageLocked(targetRoom, updated)
	}
	// Also update any matching decision across loaded rooms in case roomID was omitted.
	for rid, msgs := range s.roomMessages {
		for i := range msgs {
			if msgs[i].Card != nil && msgs[i].Card.DecisionID == decisionID && updated.Card != nil {
				msgs[i].Card = updated.Card
			}
		}
		s.roomMessages[rid] = msgs
	}
	// Reconcile Needs You inbox decision entries so resolved cards clear immediately.
	if len(s.needsYouDecisions) > 0 {
		kept := s.needsYouDecisions[:0]
		for _, item := range s.needsYouDecisions {
			if item.Card.DecisionID != decisionID {
				kept = append(kept, item)
				continue
			}
			if updated.Card != nil && IsDecisionPending(updated.Card.Status) {
				item.Card = *updated.Card
				kept = append(kept, item)
			}
		}
		s.needsYouDecisions = kept
	}
	if len(s.snoozedDecisions) > 0 {
		kept := s.snoozedDecisions[:0]
		for _, item := range s.snoozedDecisions {
			if item.Card.DecisionID != decisionID {
				kept = append(kept, item)
				continue
			}
			if updated.Card != nil && IsDecisionPending(updated.Card.Status) {
				item.Card = *updated.Card
				kept = append(kept, item)
			}
		}
		s.snoozedDecisions = kept
	}
	s.rebuildPendingDecisionsLocked()
	if s.needsYouAvailable {
		s.needsYouCounts.NeedsYou = len(s.pendingDecisions) + len(s.blockedTerminals)
		s.needsYouCounts.Snoozed = len(s.snoozedDecisions) + len(s.snoozedWorkItems) + len(s.snoozedTerminals)
	}
	s.transientError = ""
	freshHelpers := s.rebuildHelpersFromStateLocked()
	cs := s.cacheStore
	tid := s.tenantID
	s.mu.Unlock()
	if cs != nil && tid != "" {
		_ = cs.ReplaceHelpers(ctx, tid, freshHelpers)
	}
	s.notify()
	return updated, nil
}

type decisionCardCandidate struct {
	card           api.DecisionRequestedMessageCard
	roomID         string
	inTargetRoom   bool
	sourcePriority int
}

func isBetterDecisionCardCandidate(cand, best decisionCardCandidate) bool {
	if cand.card.Version != best.card.Version {
		return cand.card.Version > best.card.Version
	}
	candTerminal := !IsDecisionPending(cand.card.Status)
	bestTerminal := !IsDecisionPending(best.card.Status)
	if candTerminal != bestTerminal {
		return candTerminal
	}
	if cand.inTargetRoom != best.inTargetRoom {
		return cand.inTargetRoom
	}
	if cand.sourcePriority != best.sourcePriority {
		return cand.sourcePriority > best.sourcePriority
	}
	if cand.roomID != best.roomID {
		return cand.roomID < best.roomID
	}
	return false
}

// lookupDecisionCardLocked reconciles all cached sources for decisionID and
// returns the freshest card (highest Version, preferring non-pending terminal
// states on equal versions, then target-room messages over inbox snapshots).
func (s *AppStore) lookupDecisionCardLocked(roomID, decisionID string) *api.DecisionRequestedMessageCard {
	id := strings.TrimSpace(decisionID)
	if id == "" {
		return nil
	}
	targetRoom := strings.TrimSpace(roomID)
	var best decisionCardCandidate
	found := false
	consider := func(card api.DecisionRequestedMessageCard, candRoomID string, sourcePriority int) {
		cand := decisionCardCandidate{
			card:           card,
			roomID:         candRoomID,
			inTargetRoom:   targetRoom != "" && candRoomID == targetRoom,
			sourcePriority: sourcePriority,
		}
		if !found || isBetterDecisionCardCandidate(cand, best) {
			best = cand
			found = true
		}
	}

	if targetRoom != "" {
		msgs := s.roomMessages[targetRoom]
		for i := len(msgs) - 1; i >= 0; i-- {
			if c := msgs[i].Card; c != nil && c.DecisionID == id {
				consider(*c, targetRoom, 3)
			}
		}
	}
	for rid, msgs := range s.roomMessages {
		if targetRoom != "" && rid == targetRoom {
			continue
		}
		for i := len(msgs) - 1; i >= 0; i-- {
			if c := msgs[i].Card; c != nil && c.DecisionID == id {
				consider(*c, rid, 2)
			}
		}
	}
	for i := range s.pendingDecisions {
		if s.pendingDecisions[i].Card.DecisionID == id {
			consider(s.pendingDecisions[i].Card, s.pendingDecisions[i].RoomID, 1)
		}
	}
	for i := range s.needsYouDecisions {
		if s.needsYouDecisions[i].Card.DecisionID == id {
			consider(s.needsYouDecisions[i].Card, s.needsYouDecisions[i].RoomID, 0)
		}
	}
	for i := range s.snoozedDecisions {
		if s.snoozedDecisions[i].Card.DecisionID == id {
			consider(s.snoozedDecisions[i].Card, s.snoozedDecisions[i].RoomID, 0)
		}
	}
	if !found {
		return nil
	}
	card := best.card
	return &card
}

// currentActorIDForTenantLocked returns the active human actor ID for the current
// tenant, failing closed ("") when tenantID is set but no actor matches it.
func (s *AppStore) currentActorIDForTenantLocked() string {
	if s.identity == nil || len(s.identity.Actors) == 0 {
		return ""
	}
	tid := strings.TrimSpace(s.tenantID)
	if tid != "" {
		for _, a := range s.identity.Actors {
			if a.TenantID == tid {
				return strings.TrimSpace(a.ID)
			}
		}
		return ""
	}
	return strings.TrimSpace(s.identity.Actors[0].ID)
}

type cliActionGateReason string

const (
	cliActionGateUnsupportedVerb cliActionGateReason = "unsupported_verb"
	cliActionGateOwnerOnly       cliActionGateReason = "owner_only"
	cliActionGateNotPending      cliActionGateReason = "not_pending"
	cliActionGateExpired         cliActionGateReason = "expired"
	cliActionGateInvalidPayload  cliActionGateReason = "invalid_payload"
)

type cliActionGateError struct {
	reason  cliActionGateReason
	message string
}

func (e *cliActionGateError) Error() string {
	return e.message
}

func newCliActionGateError(reason cliActionGateReason, i18nKey string) error {
	return &cliActionGateError{
		reason:  reason,
		message: i18n.T(i18nKey),
	}
}

// enforceCliActionDecisionGate provides defense-in-depth enforcement for Tier C
// cli_action_confirmation decisions inside the Go core layer regardless of UI caller.
func enforceCliActionDecisionGate(
	card *api.DecisionRequestedMessageCard,
	currentActorID string,
	now time.Time,
	req api.DecisionRequest,
) (api.DecisionRequest, error) {
	if card == nil || !strings.EqualFold(strings.TrimSpace(card.Kind), "cli_action_confirmation") {
		return req, nil
	}
	verb := strings.ToLower(strings.TrimSpace(req.Decision))
	if verb != "approve" && verb != "deny" {
		return api.DecisionRequest{}, newCliActionGateError(cliActionGateUnsupportedVerb, "state.err.cli_action_unsupported_verb")
	}
	ownerID := strings.TrimSpace(card.DecisionOwner.ID)
	actorID := strings.TrimSpace(currentActorID)
	if actorID == "" || ownerID == "" || actorID != ownerID {
		return api.DecisionRequest{}, newCliActionGateError(cliActionGateOwnerOnly, "state.err.cli_action_owner_only")
	}
	if !IsDecisionPending(card.Status) {
		return api.DecisionRequest{}, newCliActionGateError(cliActionGateNotPending, "state.err.cli_action_not_pending")
	}
	if card.ExpiresAt != nil && !now.Before(*card.ExpiresAt) {
		return api.DecisionRequest{}, newCliActionGateError(cliActionGateExpired, "state.err.cli_action_expired")
	}
	if verb == "approve" {
		var view api.CliActionConfirmationDecisionView
		if len(card.CliActionConfirmation) == 0 ||
			json.Unmarshal(card.CliActionConfirmation, &view) != nil ||
			strings.TrimSpace(view.ActionCode) == "" ||
			strings.TrimSpace(view.Domain) == "" ||
			strings.TrimSpace(view.ActionDigest) == "" {
			return api.DecisionRequest{}, newCliActionGateError(cliActionGateInvalidPayload, "state.err.cli_action_invalid_payload")
		}
	}
	// Never allow persistent remember/approval_scope on Tier C confirmations.
	req.Decision = verb
	req.Remember = false
	req.ApprovalScope = ""
	return req, nil
}

// RefreshNeedsYouInbox fetches the unified Needs You / Waiting / Snoozed inbox
// for the active tenant and updates store state without running room message scans.
func (s *AppStore) RefreshNeedsYouInbox(ctx context.Context) error {
	session := s.SessionFor(ctx)
	client, tenantID := session.Client, session.TenantID
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	if tenantID == "" {
		return nil
	}
	ctx, release := session.Bind(ctx)
	defer release()
	ny, err := client.GetNeedsYouInbox(ctx, tenantID, true, 100)
	if err != nil {
		return err
	}
	activeDec, snoozedDec := partitionNeedsYouDecisions(ny.Decisions)
	activeWait, snoozedWait := partitionNeedsYouWorkItems(ny.WaitingWorkItems)
	activeTerm, snoozedTerm := partitionNeedsYouTerminals(ny.HerdrTerminals)

	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	s.needsYouAvailable = true
	s.needsYouCounts = ny.Counts
	s.needsYouDecisions = activeDec
	s.snoozedDecisions = snoozedDec
	s.waitingWorkItems = activeWait
	s.snoozedWorkItems = snoozedWait
	s.blockedTerminals = activeTerm
	s.snoozedTerminals = snoozedTerm
	s.rebuildPendingDecisionsLocked()
	s.mu.Unlock()
	s.notify()
	return nil
}

// SnoozeNeedsYouItem defers one Needs You inbox item (decision, work_item, or
// herdr_terminal) until snoozedUntil and refreshes the inbox snapshot.
func (s *AppStore) SnoozeNeedsYouItem(ctx context.Context, itemKind, itemID string, snoozedUntil time.Time) error {
	session := s.SessionFor(ctx)
	client, tenantID := session.Client, session.TenantID
	if client == nil {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.SetTransientError(err.Error())
		return err
	}
	if tenantID == "" {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if _, err := client.SnoozeNeedsYouItem(ctx, tenantID, itemKind, itemID, snoozedUntil); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	if !s.clearTransientErrorForSession(session) {
		return context.Canceled
	}
	_ = s.RefreshNeedsYouInbox(ctx)
	return nil
}

// UnsnoozeNeedsYouItem restores one snoozed Needs You inbox item back into active
// Needs You / Waiting state and refreshes the inbox snapshot.
func (s *AppStore) UnsnoozeNeedsYouItem(ctx context.Context, itemKind, itemID string) error {
	session := s.SessionFor(ctx)
	client, tenantID := session.Client, session.TenantID
	if client == nil {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.SetTransientError(err.Error())
		return err
	}
	if tenantID == "" {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if _, err := client.UnsnoozeNeedsYouItem(ctx, tenantID, itemKind, itemID); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	if !s.clearTransientErrorForSession(session) {
		return context.Canceled
	}
	_ = s.RefreshNeedsYouInbox(ctx)
	return nil
}

// ResumeWaitingWorkItem transitions a waiting Work Item back to in_progress
// and updates both store work items and the Needs You inbox snapshot.
func (s *AppStore) ResumeWaitingWorkItem(ctx context.Context, workItemID string, expectedVersion int64) (api.WorkItem, error) {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.SetTransientError(err.Error())
		return api.WorkItem{}, err
	}
	ctx, release := session.Bind(ctx)
	defer release()
	updated, err := client.TransitionWorkItemIdempotent(ctx, workItemID, "in_progress", nil, expectedVersion, "")
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.WorkItem{}, context.Canceled
		}
		return api.WorkItem{}, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.WorkItem{}, context.Canceled
	}
	replaced := false
	for i := range s.workItems {
		if s.workItems[i].ID == updated.ID {
			s.workItems[i] = updated
			replaced = true
			break
		}
	}
	if !replaced {
		s.workItems = append([]api.WorkItem{updated}, s.workItems...)
	}
	keptWait := s.waitingWorkItems[:0]
	for _, entry := range s.waitingWorkItems {
		if entry.WorkItem.ID != updated.ID {
			keptWait = append(keptWait, entry)
		}
	}
	s.waitingWorkItems = keptWait
	if s.needsYouAvailable {
		s.needsYouCounts.Waiting = len(s.waitingWorkItems)
	}
	s.transientError = ""
	s.mu.Unlock()
	s.notify()
	_ = s.RefreshNeedsYouInbox(ctx)
	return updated, nil
}

// TransitionWorkItemState transitions a Work Item's state (e.g. "done" or "open")
// via TeamHub and updates the local store snapshot + cache.
func (s *AppStore) TransitionWorkItemState(ctx context.Context, workItemID, nextState string, expectedVersion int64) (api.WorkItem, error) {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.SetTransientError(err.Error())
		return api.WorkItem{}, err
	}
	targetID := strings.TrimSpace(workItemID)
	targetState := strings.TrimSpace(nextState)
	if targetID == "" || targetState == "" {
		return api.WorkItem{}, errors.New("state: work_item_id and state are required")
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if expectedVersion <= 0 {
		s.mu.RLock()
		for _, wi := range s.workItems {
			if wi.ID == targetID {
				expectedVersion = wi.Version
				break
			}
		}
		s.mu.RUnlock()
	}
	updated, err := client.TransitionWorkItemIdempotent(ctx, targetID, targetState, nil, expectedVersion, "")
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.WorkItem{}, context.Canceled
		}
		return api.WorkItem{}, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.WorkItem{}, context.Canceled
	}
	replaced := false
	for i := range s.workItems {
		if s.workItems[i].ID == updated.ID {
			s.workItems[i] = updated
			replaced = true
			break
		}
	}
	if !replaced {
		s.workItems = append([]api.WorkItem{updated}, s.workItems...)
	}
	s.transientError = ""
	cs := s.cacheStore
	s.mu.Unlock()
	if cs != nil {
		_ = cs.UpsertWorkItems(ctx, []api.WorkItem{updated})
	}
	s.notify()
	return updated, nil
}

// ToggleRoutineEnabled enables or disables a Routine via TeamHub and updates the store snapshot.
func (s *AppStore) ToggleRoutineEnabled(ctx context.Context, routineID string, enabled bool) (api.Routine, error) {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.SetTransientError(err.Error())
		return api.Routine{}, err
	}
	targetID := strings.TrimSpace(routineID)
	if targetID == "" {
		return api.Routine{}, errors.New("state: routine_id is required")
	}
	ctx, release := session.Bind(ctx)
	defer release()
	var expectedRev int64
	s.mu.RLock()
	for _, rt := range s.routines {
		if rt.ID == targetID {
			expectedRev = rt.Revision
			break
		}
	}
	s.mu.RUnlock()
	if expectedRev < 1 {
		expectedRev = 1
	}
	updated, err := client.UpdateRoutineTyped(ctx, targetID, api.RoutineUpdateInput{
		ExpectedRevision: expectedRev,
		Enabled:          &enabled,
	})
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.Routine{}, context.Canceled
		}
		return api.Routine{}, err
	}
	s.ApplyRoutineChange(ctx, client, targetID, &updated)
	if !s.clearTransientErrorForSession(session) {
		return api.Routine{}, context.Canceled
	}
	return updated, nil
}

// AppendTodayPocketNote appends a line to today's Pocket Note on TeamHub and updates local state.
func (s *AppStore) AppendTodayPocketNote(ctx context.Context, text string) (api.PocketNoteRecord, error) {
	entry := strings.TrimSpace(text)
	if entry == "" {
		return api.PocketNoteRecord{}, errors.New("state: pocket note text is required")
	}
	today := time.Now().Format("2006-01-02")
	s.mu.RLock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, tenantID := session.Client, session.TenantID
	var existingBody string
	for _, n := range s.pocketNotes {
		if n.NoteDate == today && strings.TrimSpace(n.Body) != "" {
			existingBody = strings.TrimRight(n.Body, "\n")
			break
		}
	}
	s.mu.RUnlock()
	if client == nil || tenantID == "" {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.SetTransientError(err.Error())
		return api.PocketNoteRecord{}, err
	}
	ctx, release := session.Bind(ctx)
	defer release()
	nextBody := entry
	if existingBody != "" {
		nextBody = existingBody + "\n" + entry
	}
	saved, err := client.PutTodayPocketNoteC2(ctx, tenantID, nextBody)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.PocketNoteRecord{}, context.Canceled
		}
		return api.PocketNoteRecord{}, err
	}
	noteDate := saved.Date
	if noteDate == "" {
		noteDate = today
	}
	noteItem := saved.ToPocketNote()
	noteItem.NoteDate = noteDate
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.PocketNoteRecord{}, context.Canceled
	}
	replaced := false
	for i := range s.pocketNotes {
		if s.pocketNotes[i].NoteDate == noteDate {
			s.pocketNotes[i] = noteItem
			replaced = true
			break
		}
	}
	if !replaced {
		s.pocketNotes = append([]api.PocketNote{noteItem}, s.pocketNotes...)
	}
	s.transientError = ""
	cs := s.cacheStore
	s.mu.Unlock()
	if cs != nil {
		_ = cs.UpsertPocketNotes(ctx, tenantID, []api.PocketNote{noteItem})
	}
	s.notify()
	return saved, nil
}

// ReplyBlockedTerminal sends an inline reply to a blocked herdr-core terminal
// guarded by if="blocked" (and turn number when numeric) and refreshes the inbox.
func (s *AppStore) ReplyBlockedTerminal(ctx context.Context, item api.NeedsYouInboxHerdrTerminalItem, text string) error {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		err := errors.New(i18n.T("state.err.not_connected"))
		s.SetTransientError(err.Error())
		return err
	}
	ctx, release := session.Bind(ctx)
	defer release()
	req := herdr.SendRequest{
		Address: item.Address,
		Text:    text,
		If:      "blocked",
	}
	if turn, ok := item.Turn.Int(); ok {
		req.Turn = &turn
	}
	hc := herdr.NewClientFromAPI(client, item.ComputerID)
	if _, err := hc.Send(ctx, req); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	if !s.clearTransientErrorForSession(session) {
		return context.Canceled
	}
	_ = s.RefreshNeedsYouInbox(ctx)
	return nil
}

func (s *AppStore) currentAppVersion() string {
	s.mu.RLock()
	mgr := s.updaterMgr
	s.mu.RUnlock()
	if mgr != nil {
		if v := strings.TrimSpace(mgr.Snapshot().CurrentVersion); v != "" {
			return v
		}
	}
	return updater.CurrentVersion()
}

// SyncRunPresentation pulls latest incremental runtime presentation events for runID.
func (s *AppStore) SyncRunPresentation(ctx context.Context, roomID, runID string) error {
	session := s.SessionFor(ctx)
	ctx, release := session.Bind(ctx)
	defer release()
	client := session.Client
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	s.mu.RLock()
	existing := s.runPresEvents[runID]
	var after int64
	for _, ev := range existing {
		if ord := ev.EffectiveOrdinal(); ord > after {
			after = ord
		}
	}
	s.mu.RUnlock()

	page, err := client.ListRoomRuntimePresentationEvents(ctx, roomID, runID, after)
	if err != nil {
		return err
	}
	for i, raw := range page.Items {
		var ev api.RuntimePresentationEvent
		_ = json.Unmarshal(raw, &ev)
		ev.Raw = raw
		if ev.EffectiveOrdinal() == 0 {
			ev.EventOrdinal = after + int64(i+1)
		}
		s.appendRunPresentationEvent(ctx, session.connGen, runID, ev)
	}
	s.notify()
	return nil
}

// NormalizeRunningTasks deduplicates tenant running background tasks by task_id
// while preserving server oldest-first order and skipping empty task IDs.
func NormalizeRunningTasks(tasks []api.TenantRunningTask) []api.TenantRunningTask {
	if len(tasks) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(tasks))
	out := make([]api.TenantRunningTask, 0, len(tasks))
	for _, task := range tasks {
		id := strings.TrimSpace(task.TaskID)
		if id == "" {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		task.TaskID = id
		task.OriginRoomID = strings.TrimSpace(task.OriginRoomID)
		task.AssigneeRoomID = strings.TrimSpace(task.AssigneeRoomID)
		out = append(out, task)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// GroupRunningTasksByRoom indexes running background Tasks by every Room row
// that should reflect them (both origin_room_id and assignee_room_id),
// deduplicating each Task per Room by task_id while preserving oldest-first order.
func GroupRunningTasksByRoom(tasks []api.TenantRunningTask) map[string][]api.TenantRunningTask {
	if len(tasks) == 0 {
		return nil
	}
	grouped := make(map[string][]api.TenantRunningTask)
	seenByRoom := make(map[string]map[string]struct{})
	attach := func(roomID string, task api.TenantRunningTask) {
		roomID = strings.TrimSpace(roomID)
		taskID := strings.TrimSpace(task.TaskID)
		if roomID == "" || taskID == "" {
			return
		}
		seen := seenByRoom[roomID]
		if seen == nil {
			seen = make(map[string]struct{})
			seenByRoom[roomID] = seen
		}
		if _, exists := seen[taskID]; exists {
			return
		}
		seen[taskID] = struct{}{}
		grouped[roomID] = append(grouped[roomID], task)
	}
	for _, task := range tasks {
		origin := strings.TrimSpace(task.OriginRoomID)
		assignee := strings.TrimSpace(task.AssigneeRoomID)
		attach(origin, task)
		if assignee != "" && assignee != origin {
			attach(assignee, task)
		}
	}
	if len(grouped) == 0 {
		return nil
	}
	return grouped
}

// RunningTasksForRoom returns all running background tasks associated with roomID
// (as either origin_room_id or assignee_room_id), deduplicated by task_id.
func (s Snapshot) RunningTasksForRoom(roomID string) []api.TenantRunningTask {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		return nil
	}
	if s.RunningTasksByRoom != nil {
		list := s.RunningTasksByRoom[roomID]
		if len(list) == 0 {
			return nil
		}
		return append([]api.TenantRunningTask(nil), list...)
	}
	if len(s.RunningTasks) == 0 {
		return nil
	}
	grouped := GroupRunningTasksByRoom(s.RunningTasks)
	list := grouped[roomID]
	if len(list) == 0 {
		return nil
	}
	return append([]api.TenantRunningTask(nil), list...)
}

// HasRoomRunningActivity reports whether roomID has either an active conversation
// run or at least one running background task.
func (s Snapshot) HasRoomRunningActivity(roomID string) bool {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		return false
	}
	if s.WorkingRoomIDs[roomID] {
		return true
	}
	if s.RunningTasksByRoom != nil {
		return len(s.RunningTasksByRoom[roomID]) > 0
	}
	return len(s.RunningTasksForRoom(roomID)) > 0
}

// RunningTasksForRoom returns a copy of all running background tasks indexed for roomID
// (covering both origin_room_id and assignee_room_id, deduplicated by task_id).
func (s *AppStore) RunningTasksForRoom(roomID string) []api.TenantRunningTask {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		return nil
	}
	s.mu.RLock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		s.mu.RUnlock()
		return nil
	}
	list := s.runningTasksByRoom[roomID]
	var out []api.TenantRunningTask
	if len(list) > 0 {
		out = append([]api.TenantRunningTask(nil), list...)
	}
	s.mu.RUnlock()
	return out
}

// CancelBackgroundTask cancels a running background task via
// POST /v0/rooms/:roomId/background-tasks/:taskId/cancel and removes it from live state.
func (s *AppStore) CancelBackgroundTask(ctx context.Context, roomID, taskID string) error {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	roomID = strings.TrimSpace(roomID)
	taskID = strings.TrimSpace(taskID)
	if roomID == "" || taskID == "" {
		return errors.New("room_id and task_id are required")
	}
	if err := client.CancelRoomBackgroundTask(ctx, roomID, taskID); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	if len(s.runningTasks) > 0 {
		next := make([]api.TenantRunningTask, 0, len(s.runningTasks))
		for _, task := range s.runningTasks {
			if task.TaskID == taskID {
				continue
			}
			next = append(next, task)
		}
		if len(next) == 0 {
			s.runningTasks = nil
			s.runningTasksByRoom = nil
		} else {
			s.runningTasks = next
			s.runningTasksByRoom = GroupRunningTasksByRoom(next)
		}
	}
	s.transientError = ""
	s.statusMessage = i18n.T("state.toast.bg_task_cancel_requested")
	s.mu.Unlock()
	s.notify()
	return nil
}

// CancelRun cancels an active Agent run via POST /v0/rooms/:r/runs/:run/cancel.
func (s *AppStore) CancelRun(ctx context.Context, roomID, runID string) error {
	_, err := s.CancelRunWithRequestID(ctx, roomID, runID, "")
	return err
}

// CancelRunWithRequestID requests cancellation of one exact (roomID, runID) with
// an idempotent requestID. Unlike optimistic UI mutations, cancel_requested never
// flips local run state to aborted; only server-confirmed terminal states or
// subsequent authoritative events transition the run, and late receipts for a
// superseded run never affect a newer active run in the same room.
func (s *AppStore) CancelRunWithRequestID(ctx context.Context, roomID, runID, requestID string) (api.RoomRunCancelResult, error) {
	roomID = strings.TrimSpace(roomID)
	runID = strings.TrimSpace(runID)
	requestID = strings.TrimSpace(requestID)
	if roomID == "" || runID == "" {
		return api.RoomRunCancelResult{}, errors.New("state: room_id and run_id are required")
	}
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil || !session.Online {
		return api.RoomRunCancelResult{}, errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()

	attemptKey := cancelAttemptKey(roomID, runID)
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.RoomRunCancelResult{}, context.Canceled
	}
	if s.cancelAttemptSeq == nil {
		s.cancelAttemptSeq = make(map[string]uint64)
	}
	s.nextCancelAttemptSeq++
	attemptSeq := s.nextCancelAttemptSeq
	s.cancelAttemptSeq[attemptKey] = attemptSeq
	s.mu.Unlock()

	res, err := client.CancelRoomRunWithRequestID(ctx, roomID, runID, requestID)
	if err != nil {
		s.mu.Lock()
		if !s.sameWorkspaceSessionLocked(session) {
			s.mu.Unlock()
			return api.RoomRunCancelResult{}, context.Canceled
		}
		targetStale := s.isCancelTargetStaleLocked(roomID, runID)
		staleAttempt := s.cancelAttemptSeq[attemptKey] != attemptSeq
		if targetStale || !staleAttempt {
			delete(s.cancelAttemptSeq, attemptKey)
		}
		stale := targetStale || staleAttempt
		if !stale {
			s.transientError = api.PresentError(err)
		}
		s.mu.Unlock()
		if !stale {
			s.notify()
		}
		return api.RoomRunCancelResult{}, err
	}
	if resRunID := strings.TrimSpace(res.RunID); resRunID != "" && resRunID != runID {
		return api.RoomRunCancelResult{}, fmt.Errorf("state: cancel run receipt run_id mismatch: got %q, want %q", resRunID, runID)
	}
	if res.Status == "already_terminal" {
		// Immediately clear the confirmed-terminal active row and record its
		// watermark under s.mu BEFORE issuing the optional off-lock follow-up GET,
		// so a hanging follow-up GET never leaves the run active or working=true.
		s.mu.Lock()
		if !s.sameWorkspaceSessionLocked(session) {
			s.mu.Unlock()
			return api.RoomRunCancelResult{}, context.Canceled
		}
		targetStale := s.isCancelTargetStaleLocked(roomID, runID)
		s.recordConfirmedTerminalIDLocked(roomID, runID)
		s.dropActiveRunLocked(roomID, runID)
		delete(s.cancelAttemptSeq, attemptKey)
		if !targetStale {
			s.transientError = ""
			s.statusMessage = i18n.T("state.toast.run_cancel_requested")
		}
		s.mu.Unlock()
		s.notify()

		refreshCtx, cancelRefresh := context.WithTimeout(ctx, 3*time.Second)
		runs, rsErr := client.ListRoomRunStatuses(refreshCtx, roomID)
		cancelRefresh()
		if rsErr == nil {
			s.mu.Lock()
			if !s.sameWorkspaceSessionLocked(session) {
				s.mu.Unlock()
				return api.RoomRunCancelResult{}, context.Canceled
			}
			s.mergeAlreadyTerminalRefreshLocked(roomID, runID, runs)
			s.mu.Unlock()
			s.notify()
		}
		return res, nil
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.RoomRunCancelResult{}, context.Canceled
	}
	targetStale := s.isCancelTargetStaleLocked(roomID, runID)
	isLatestAttempt := s.cancelAttemptSeq[attemptKey] == attemptSeq
	shouldNotify := false
	if !targetStale {
		// Never optimistically flip active -> aborted on cancel_requested; keep the
		// run active until server confirmation or SSE/poll delivers terminal state.
		if res.Status == "canceled" {
			foundActive := false
			for i := range s.activeRuns {
				if s.activeRuns[i].RoomID == roomID && s.activeRuns[i].RunID == runID && s.activeRuns[i].Status == "active" {
					s.activeRuns[i].Status = "aborted"
					s.recordTerminalRunLocked(s.activeRuns[i])
					foundActive = true
				}
			}
			if !foundActive {
				s.recordConfirmedTerminalIDLocked(roomID, runID)
			}
			s.updateWorkingRoomLocked(roomID)
			delete(s.cancelAttemptSeq, attemptKey)
			s.transientError = ""
			s.statusMessage = i18n.T("state.toast.run_cancel_requested")
			shouldNotify = true
		} else if isLatestAttempt {
			s.transientError = ""
			s.statusMessage = i18n.T("state.toast.run_cancel_requested")
			shouldNotify = true
		}
	} else {
		delete(s.cancelAttemptSeq, attemptKey)
		if res.Status == "canceled" {
			s.recordConfirmedTerminalIDLocked(roomID, runID)
			s.dropActiveRunLocked(roomID, runID)
		}
	}
	s.mu.Unlock()
	if shouldNotify {
		s.notify()
	}
	return res, nil
}

const maxRecentTerminalRuns = 256

// terminalRunWatermark records either a concrete terminal RoomRunStatus
// (hasRun == true, observed via SSE/GET/canceled) or a confirmed-terminal run ID
// sentinel (hasRun == false, e.g. from already_terminal when the server omits
// completed rows or the follow-up GET fails) without fabricating a terminal reason.
type terminalRunWatermark struct {
	run        api.RoomRunStatus
	hasRun     bool
	recordedAt time.Time
}

func cancelAttemptKey(roomID, runID string) string {
	return roomID + "\x00" + runID
}

func isTerminalRunStatus(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "completed", "aborted", "failed":
		return true
	default:
		return false
	}
}

// isStaleRunStatusSnapshot reports whether incoming is strictly older than
// existing (e.g. a stale GET response trying to regress a terminal run back to
// active or overwrite a higher EventOrdinal / newer UpdatedAt).
func isStaleRunStatusSnapshot(existing, incoming api.RoomRunStatus) bool {
	existingTerminal := isTerminalRunStatus(existing.Status)
	incomingTerminal := isTerminalRunStatus(incoming.Status)
	if existingTerminal && !incomingTerminal {
		return true
	}
	if existing.EventOrdinal > 0 && incoming.EventOrdinal > 0 {
		if incoming.EventOrdinal < existing.EventOrdinal {
			return true
		}
		if incoming.EventOrdinal > existing.EventOrdinal {
			return false
		}
		if !incoming.UpdatedAt.IsZero() && !existing.UpdatedAt.IsZero() && incoming.UpdatedAt.Before(existing.UpdatedAt) {
			return true
		}
		return existing.Replied && !incoming.Replied
	}
	if existing.EventOrdinal > 0 && incoming.EventOrdinal == 0 {
		if !existingTerminal && incomingTerminal {
			return false
		}
		if !incoming.UpdatedAt.IsZero() && !existing.UpdatedAt.IsZero() && incoming.UpdatedAt.After(existing.UpdatedAt) {
			return false
		}
		return true
	}
	if existing.EventOrdinal == 0 && incoming.EventOrdinal > 0 {
		return !incoming.UpdatedAt.IsZero() && !existing.UpdatedAt.IsZero() && incoming.UpdatedAt.Before(existing.UpdatedAt)
	}
	if !existingTerminal && incomingTerminal {
		return false
	}
	if !incoming.UpdatedAt.IsZero() && !existing.UpdatedAt.IsZero() && incoming.UpdatedAt.Before(existing.UpdatedAt) {
		return true
	}
	return existing.Replied && !incoming.Replied
}

func (s *AppStore) recordTerminalRunLocked(run api.RoomRunStatus) {
	if !isTerminalRunStatus(run.Status) || run.RunID == "" {
		return
	}
	if s.recentTerminalRuns == nil {
		s.recentTerminalRuns = make(map[string]terminalRunWatermark)
	}
	if prev, ok := s.recentTerminalRuns[run.RunID]; ok && prev.hasRun && isStaleRunStatusSnapshot(prev.run, run) {
		return
	}
	now := time.Now().UTC()
	if !run.UpdatedAt.IsZero() && run.UpdatedAt.After(now) {
		now = run.UpdatedAt
	}
	s.recentTerminalRuns[run.RunID] = terminalRunWatermark{
		run:        run,
		hasRun:     true,
		recordedAt: now,
	}
	s.evictExcessTerminalRunsLocked(run.RunID)
}

func (s *AppStore) recordConfirmedTerminalIDLocked(roomID, runID string) {
	if runID == "" {
		return
	}
	if s.recentTerminalRuns == nil {
		s.recentTerminalRuns = make(map[string]terminalRunWatermark)
	}
	if prev, ok := s.recentTerminalRuns[runID]; ok && prev.hasRun {
		return
	}
	var maxOrd int64
	var maxUpdated time.Time
	for _, r := range s.activeRuns {
		if r.RunID == runID {
			if r.EventOrdinal > maxOrd {
				maxOrd = r.EventOrdinal
			}
			if r.UpdatedAt.After(maxUpdated) {
				maxUpdated = r.UpdatedAt
			}
		}
	}
	s.recentTerminalRuns[runID] = terminalRunWatermark{
		run: api.RoomRunStatus{
			RunID:        runID,
			RoomID:       roomID,
			EventOrdinal: maxOrd,
			UpdatedAt:    maxUpdated,
		},
		hasRun:     false,
		recordedAt: time.Now().UTC(),
	}
	s.evictExcessTerminalRunsLocked(runID)
}

func (s *AppStore) evictExcessTerminalRunsLocked(keepID string) {
	if len(s.recentTerminalRuns) <= maxRecentTerminalRuns {
		return
	}
	var oldestID string
	var oldestTime time.Time
	first := true
	for id, wm := range s.recentTerminalRuns {
		if id == keepID {
			continue
		}
		if first || wm.recordedAt.Before(oldestTime) {
			oldestID = id
			oldestTime = wm.recordedAt
			first = false
		}
	}
	if oldestID != "" {
		delete(s.recentTerminalRuns, oldestID)
	}
}

func (s *AppStore) dropActiveRunLocked(roomID, runID string) {
	if runID == "" {
		return
	}
	next := make([]api.RoomRunStatus, 0, len(s.activeRuns))
	changed := false
	for _, r := range s.activeRuns {
		if r.RoomID == roomID && r.RunID == runID && r.Status == "active" {
			changed = true
			continue
		}
		next = append(next, r)
	}
	if changed {
		s.activeRuns = next
		s.updateWorkingRoomLocked(roomID)
		s.pruneRunMutationSeqLocked()
	}
	s.pruneCancelAttemptSeqForRoomLocked(roomID)
}

func (s *AppStore) markRunMutatedLocked(runID string) {
	if runID == "" {
		return
	}
	if s.runMutationSeq == nil {
		s.runMutationSeq = make(map[string]uint64)
	}
	s.nextRunMutationSeq++
	s.runMutationSeq[runID] = s.nextRunMutationSeq
}

func (s *AppStore) pruneRunMutationSeqLocked() {
	if len(s.runMutationSeq) == 0 {
		return
	}
	present := make(map[string]struct{}, len(s.activeRuns))
	for _, run := range s.activeRuns {
		present[run.RunID] = struct{}{}
	}
	for id := range s.runMutationSeq {
		if _, ok := present[id]; !ok {
			delete(s.runMutationSeq, id)
		}
	}
}

// resolveIncomingRunLocked reconciles an incoming run snapshot against both an
// existing slice row (if any) and s.recentTerminalRuns watermarks so no stale
// snapshot can downgrade a higher-ordinal or terminal run back to active.
func (s *AppStore) resolveIncomingRunLocked(existing *api.RoomRunStatus, incoming api.RoomRunStatus) (api.RoomRunStatus, bool) {
	best := incoming
	if existing != nil && isStaleRunStatusSnapshot(*existing, best) {
		best = *existing
	}
	if wm, ok := s.recentTerminalRuns[incoming.RunID]; ok {
		if wm.hasRun {
			if isStaleRunStatusSnapshot(wm.run, best) {
				best = wm.run
			}
		} else if !isTerminalRunStatus(best.Status) {
			return api.RoomRunStatus{}, false
		}
	}
	return best, true
}

func (s *AppStore) pruneCancelAttemptSeqLocked() {
	if len(s.cancelAttemptSeq) == 0 {
		return
	}
	activeKeys := make(map[string]struct{}, len(s.activeRuns))
	for _, run := range s.activeRuns {
		if run.Status == "active" {
			activeKeys[cancelAttemptKey(run.RoomID, run.RunID)] = struct{}{}
		}
	}
	for key := range s.cancelAttemptSeq {
		if _, ok := activeKeys[key]; !ok {
			delete(s.cancelAttemptSeq, key)
		}
	}
}

func (s *AppStore) pruneCancelAttemptSeqForRoomLocked(roomID string) {
	if len(s.cancelAttemptSeq) == 0 {
		return
	}
	prefix := roomID + "\x00"
	activeKeys := make(map[string]struct{}, len(s.activeRuns))
	for _, run := range s.activeRuns {
		if run.RoomID == roomID && run.Status == "active" {
			activeKeys[cancelAttemptKey(run.RoomID, run.RunID)] = struct{}{}
		}
	}
	for key := range s.cancelAttemptSeq {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		if _, ok := activeKeys[key]; !ok {
			delete(s.cancelAttemptSeq, key)
		}
	}
}

// mergeAlreadyTerminalRefreshLocked merges a post-already_terminal room run
// refresh for canceledRunID without letting a stale GET snapshot erase newer
// active runs or regress terminal/higher-ordinal runs in the same room.
func (s *AppStore) mergeAlreadyTerminalRefreshLocked(roomID, canceledRunID string, refreshedRuns []api.RoomRunStatus) {
	refreshedByID := make(map[string]api.RoomRunStatus, len(refreshedRuns))
	for _, r := range refreshedRuns {
		if r.RunID == "" {
			continue
		}
		if r.RoomID == "" {
			r.RoomID = roomID
		}
		if r.RunID == canceledRunID && !isTerminalRunStatus(r.Status) {
			continue
		}
		if prev, ok := refreshedByID[r.RunID]; !ok || !isStaleRunStatusSnapshot(prev, r) {
			refreshedByID[r.RunID] = r
		}
	}
	existingByID := make(map[string]api.RoomRunStatus, len(s.activeRuns))
	byID := make(map[string]api.RoomRunStatus, len(s.activeRuns)+len(refreshedByID))
	for _, r := range s.activeRuns {
		if r.RoomID != roomID {
			if resolved, keep := s.resolveIncomingRunLocked(nil, r); keep {
				byID[r.RunID] = resolved
			}
			continue
		}
		existingByID[r.RunID] = r
		if _, inRefreshed := refreshedByID[r.RunID]; inRefreshed {
			continue
		}
		// Never let a stale GET from canceling canceledRunID erase another
		// concurrently active run in the same room.
		if r.RunID != canceledRunID && r.Status == "active" {
			if resolved, keep := s.resolveIncomingRunLocked(nil, r); keep {
				byID[r.RunID] = resolved
			}
		}
	}
	for runID, r := range refreshedByID {
		var existingPtr *api.RoomRunStatus
		if existing, ok := existingByID[runID]; ok {
			ex := existing
			existingPtr = &ex
		}
		if resolved, keep := s.resolveIncomingRunLocked(existingPtr, r); keep {
			if isTerminalRunStatus(resolved.Status) {
				s.recordTerminalRunLocked(resolved)
			}
			byID[runID] = resolved
		}
	}
	next := make([]api.RoomRunStatus, 0, len(byID))
	for _, r := range byID {
		if isTerminalRunStatus(r.Status) {
			s.recordTerminalRunLocked(r)
		}
		next = append(next, r)
	}
	sort.Slice(next, func(i, j int) bool {
		return next[i].UpdatedAt.After(next[j].UpdatedAt)
	})
	s.activeRuns = next
	s.updateWorkingRoomLocked(roomID)
	s.pruneCancelAttemptSeqForRoomLocked(roomID)
}

// mergeHostRefreshRunsLocked merges a full-host RefreshActiveHost run snapshot
// with live SSE rows and terminal watermarks under s.mu so stale full-host GETs
// never regress terminal/higher-ordinal runs or erase active runs added via SSE
// after each room's own run-statuses GET (or the room-activity GET for rooms
// that were not fetched individually).
func (s *AppStore) mergeHostRefreshRunsLocked(
	refreshedRuns []api.RoomRunStatus,
	failedRunStatusRooms map[string]bool,
	roomPreGetSeq map[string]uint64,
	activityPreGetSeq uint64,
	sameTenant bool,
) {
	existingByID := make(map[string]api.RoomRunStatus, len(s.activeRuns))
	if sameTenant {
		for _, r := range s.activeRuns {
			existingByID[r.RunID] = r
		}
	}
	refreshedByID := make(map[string]api.RoomRunStatus, len(refreshedRuns))
	for _, r := range refreshedRuns {
		if r.RunID == "" {
			continue
		}
		if prev, ok := refreshedByID[r.RunID]; !ok || !isStaleRunStatusSnapshot(prev, r) {
			refreshedByID[r.RunID] = r
		}
	}
	byID := make(map[string]api.RoomRunStatus, len(refreshedByID)+len(existingByID))
	for runID, r := range refreshedByID {
		var existingPtr *api.RoomRunStatus
		if existing, ok := existingByID[runID]; ok {
			ex := existing
			existingPtr = &ex
		}
		if resolved, keep := s.resolveIncomingRunLocked(existingPtr, r); keep {
			if isTerminalRunStatus(resolved.Status) {
				s.recordTerminalRunLocked(resolved)
			}
			byID[runID] = resolved
		}
	}
	if sameTenant {
		for _, prev := range s.activeRuns {
			if _, ok := byID[prev.RunID]; ok {
				continue
			}
			preserveFailed := failedRunStatusRooms[prev.RoomID]
			cutoffSeq, hasRoomSeq := roomPreGetSeq[prev.RoomID]
			if !hasRoomSeq {
				cutoffSeq = activityPreGetSeq
			}
			preserveNewerSSE := prev.Status == "active" && s.runMutationSeq[prev.RunID] > cutoffSeq
			if !preserveFailed && !preserveNewerSSE {
				continue
			}
			if resolved, keep := s.resolveIncomingRunLocked(nil, prev); keep {
				byID[prev.RunID] = resolved
			}
		}
	}
	next := make([]api.RoomRunStatus, 0, len(byID))
	for _, r := range byID {
		if isTerminalRunStatus(r.Status) {
			s.recordTerminalRunLocked(r)
		}
		next = append(next, r)
	}
	sort.Slice(next, func(i, j int) bool {
		return next[i].UpdatedAt.After(next[j].UpdatedAt)
	})
	s.activeRuns = next
	s.pruneCancelAttemptSeqLocked()
	s.pruneRunMutationSeqLocked()
}

// isCancelTargetStaleLocked reports whether (roomID, runID) is no longer the
// active stoppable target: either runID is already terminal/absent (including
// when the room is idle), or runID has already replied while a newer unreplied
// active run has taken over in roomID.
func (s *AppStore) isCancelTargetStaleLocked(roomID, runID string) bool {
	targetActive := false
	targetReplied := false
	otherUnrepliedActive := false
	for _, run := range s.activeRuns {
		if run.RoomID != roomID {
			continue
		}
		if run.RunID == runID {
			if run.Status == "active" {
				targetActive = true
				targetReplied = run.Replied
			}
		} else if run.Status == "active" && !run.Replied {
			otherUnrepliedActive = true
		}
	}
	if !targetActive {
		return true
	}
	return targetReplied && otherUnrepliedActive
}

// RedeliverRunInputs retries unconfirmed inputs on a stopped run.
func (s *AppStore) RedeliverRunInputs(ctx context.Context, roomID, runID string) error {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if err := client.RedeliverRoomRunUnconfirmedInputs(ctx, roomID, runID); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	if !s.setStatusMessageForSession(session, i18n.T("state.toast.inputs_redelivered")) {
		return context.Canceled
	}
	return nil
}

// ActOnLocalModel invokes download, cancel, load (with optional unloadFirst), unload, or remove.
func (s *AppStore) ActOnLocalModel(ctx context.Context, computerID, modelID, action string, unloadFirst []string) error {
	return s.ActOnLocalModelWithOptions(ctx, computerID, modelID, api.LocalModelActionRequest{
		Action:      action,
		UnloadFirst: unloadFirst,
	})
}

// ActOnLocalModelWithOptions invokes a local model action including optional unload_first and force load.
func (s *AppStore) ActOnLocalModelWithOptions(ctx context.Context, computerID, modelID string, req api.LocalModelActionRequest) error {
	session := s.SessionFor(ctx)
	client := session.Client
	tenantID := session.TenantID
	if client == nil || tenantID == "" {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if err := client.ActOnLocalComputerModelWithOptions(ctx, tenantID, computerID, modelID, req); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	lm, err := client.GetLocalComputerModels(ctx, tenantID, computerID)
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	if err == nil {
		s.localModels = &lm
		s.transientError = ""
	}
	s.mu.Unlock()
	s.notify()
	return nil
}

// RecheckLocalModels triggers hardware & model catalog recheck on Desktop.
func (s *AppStore) RecheckLocalModels(ctx context.Context, computerID string) error {
	session := s.SessionFor(ctx)
	client := session.Client
	tenantID := session.TenantID
	if client == nil || tenantID == "" {
		return errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if err := client.RefreshLocalComputerModels(ctx, tenantID, computerID); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	lm, err := client.GetLocalComputerModels(ctx, tenantID, computerID)
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	if err == nil {
		s.localModels = &lm
		s.transientError = ""
	}
	s.statusMessage = i18n.T("state.toast.recheck_requested")
	s.mu.Unlock()
	s.notify()
	return nil
}

// SwitchModelSource switches a Local Computer's model source (local / subscription / byok).
func (s *AppStore) SwitchModelSource(ctx context.Context, computerID string, req api.ModelSourceSwitchRequest) (api.ModelSourceView, error) {
	session := s.SessionFor(ctx)
	client := session.Client
	tenantID := session.TenantID
	if client == nil || tenantID == "" {
		return api.ModelSourceView{}, errors.New(i18n.T("state.err.not_connected"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	view, err := client.SwitchLocalComputerModelSource(ctx, tenantID, computerID, req)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return api.ModelSourceView{}, context.Canceled
		}
		return api.ModelSourceView{}, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.ModelSourceView{}, context.Canceled
	}
	s.modelSource = &view
	s.transientError = ""
	s.statusMessage = i18n.Tf("state.toast.model_source_updated", map[string]any{"source": i18n.ModelSourceLabel(req.Mode)})
	s.mu.Unlock()
	s.notify()
	return view, nil
}

// --- Internal live SSE & projection helpers ---

func (s *AppStore) appendRunPresentationEvent(ctx context.Context, gen uint64, runID string, ev api.RuntimePresentationEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.connGen != gen || sessionFor(ctx, s.outboxSessionLocked()).Client == nil {
		return
	}
	cur := s.runPresEvents[runID]
	ord := ev.EffectiveOrdinal()
	for _, existing := range cur {
		if ord > 0 && existing.EffectiveOrdinal() == ord {
			return
		}
	}
	cur = append(cur, ev)
	sort.Slice(cur, func(i, j int) bool {
		return cur[i].EffectiveOrdinal() < cur[j].EffectiveOrdinal()
	})
	s.runPresEvents[runID] = cur
}

func (s *AppStore) handleLiveRoomEvent(ctx context.Context, gen uint64, ev api.RoomEventEnvelope) {
	if IsRetractionRoomEvent(ev) {
		session := sessionFor(ctx, s.OutboxSession())
		if explicitIDs := ExtractRetractedMessageIDs(ev); len(explicitIDs) > 0 {
			s.applyRetractionsForSession(ctx, session, ev.RoomID, explicitIDs, true)
		}
		s.mu.Lock()
		if ev.RoomID != "" {
			s.queueRoomBodyLocked(ctx, gen, ev.RoomID, 0)
		}
		s.mu.Unlock()
		s.verifyRoomQuoteTargetsAsync(ctx, gen, ev.RoomID)
		s.ScheduleStudioSnapshotRefresh()
		return
	}
	switch ev.EventType {
	case "message.created", "card.changed", "message.reactions.changed", "message.thread_summary.updated":
		s.mu.Lock()
		s.queueRoomBodyLocked(ctx, gen, ev.RoomID, ev.RoomSeq)
		s.mu.Unlock()
		s.ScheduleStudioSnapshotRefresh()
	case "agent_run.status_changed":
		if run, ok := api.ParseRunStatusEvent(ev); ok {
			if run.RoomID == "" {
				run.RoomID = ev.RoomID
			}
			if run.Agent.DisplayName == "" {
				run.Agent.DisplayName = i18n.T("role.agent")
			}
			s.mu.Lock()
			if s.connGen != gen || sessionFor(ctx, s.outboxSessionLocked()).Generation != s.workspaceGen {
				s.mu.Unlock()
				return
			}
			if wm, ok := s.recentTerminalRuns[run.RunID]; ok {
				if wm.hasRun {
					if isStaleRunStatusSnapshot(wm.run, run) {
						s.mu.Unlock()
						return
					}
				} else if !isTerminalRunStatus(run.Status) {
					// Ignore out-of-order stale active SSE for a run already confirmed terminal.
					s.mu.Unlock()
					return
				}
			}
			updated := false
			for i := range s.activeRuns {
				if s.activeRuns[i].RunID == run.RunID {
					prev := s.activeRuns[i]
					if isStaleRunStatusSnapshot(prev, run) {
						updated = true
						break
					}
					if run.RoomID == "" {
						run.RoomID = prev.RoomID
					}
					if run.Agent.ID == "" {
						run.Agent.ID = prev.Agent.ID
					}
					if run.Agent.DisplayName == "" || (run.Agent.DisplayName == i18n.T("role.agent") && prev.Agent.DisplayName != "") {
						run.Agent.DisplayName = prev.Agent.DisplayName
					}
					if !prev.CreatedAt.IsZero() && (run.CreatedAt.IsZero() || run.CreatedAt.Equal(ev.OccurredAt)) {
						run.CreatedAt = prev.CreatedAt
					}
					s.activeRuns[i] = run
					s.markRunMutatedLocked(run.RunID)
					updated = true
					break
				}
			}
			isResumableAborted := run.Status == "aborted" && run.ResumeAvailable != nil && *run.ResumeAvailable
			if !updated && (run.Status == "active" || isResumableAborted) {
				s.activeRuns = append(s.activeRuns, run)
				s.markRunMutatedLocked(run.RunID)
			}
			if isTerminalRunStatus(run.Status) {
				s.recordTerminalRunLocked(run)
				delete(s.cancelAttemptSeq, cancelAttemptKey(run.RoomID, run.RunID))
			}
			s.updateWorkingRoomLocked(run.RoomID)
			s.mu.Unlock()
		}
		s.ScheduleStudioSnapshotRefresh()
	}
}

func (s *AppStore) upsertRoomMessageLocked(roomID string, msg api.Message) {
	if msg.IsRetracted() {
		if msg.ID != "" {
			s.recordRetractedIDLocked(roomID, msg.ID)
		}
		return
	}
	if tombstones := s.retractedSetForRoomLocked(roomID); len(tombstones) > 0 {
		if tombstones[msg.ID] {
			return
		}
		msg = scrubMessageQuoteRefs(msg, tombstones)
	}
	msgs := s.roomMessages[roomID]
	for i := range msgs {
		if msgs[i].ID == msg.ID {
			msgs[i] = msg
			s.roomMessages[roomID] = msgs
			return
		}
	}
	s.roomMessages[roomID] = append(msgs, msg)
}

func (s *AppStore) mergeRoomRunsLocked(roomID string, runs []api.RoomRunStatus) {
	s.mergeRoomRunsSinceLocked(roomID, runs, math.MaxUint64)
}

// mergeRoomRunsSinceLocked merges a room run-status GET snapshot while
// preserving active runs written locally via SSE after preGetRunSeq so an older
// in-flight GET (e.g. LoadRoomMessages pagination) cannot erase a newer Run B.
func (s *AppStore) mergeRoomRunsSinceLocked(roomID string, runs []api.RoomRunStatus, preGetRunSeq uint64) {
	existingForRoom := make(map[string]api.RoomRunStatus)
	byID := make(map[string]api.RoomRunStatus, len(s.activeRuns)+len(runs))
	for _, r := range s.activeRuns {
		if r.RoomID != roomID {
			if resolved, keep := s.resolveIncomingRunLocked(nil, r); keep {
				byID[r.RunID] = resolved
			}
		} else {
			existingForRoom[r.RunID] = r
		}
	}
	refreshedByID := make(map[string]api.RoomRunStatus, len(runs))
	for _, r := range runs {
		if r.RunID == "" {
			continue
		}
		if r.RoomID == "" {
			r.RoomID = roomID
		}
		if prev, ok := refreshedByID[r.RunID]; !ok || !isStaleRunStatusSnapshot(prev, r) {
			refreshedByID[r.RunID] = r
		}
	}
	for runID, r := range refreshedByID {
		var existingPtr *api.RoomRunStatus
		if existing, ok := existingForRoom[runID]; ok {
			ex := existing
			existingPtr = &ex
		}
		if resolved, keep := s.resolveIncomingRunLocked(existingPtr, r); keep {
			if isTerminalRunStatus(resolved.Status) {
				s.recordTerminalRunLocked(resolved)
			}
			byID[runID] = resolved
		}
	}
	for runID, prev := range existingForRoom {
		if _, ok := byID[runID]; ok {
			continue
		}
		if prev.Status == "active" && s.runMutationSeq[runID] > preGetRunSeq {
			if resolved, keep := s.resolveIncomingRunLocked(nil, prev); keep {
				byID[runID] = resolved
			}
		}
	}
	next := make([]api.RoomRunStatus, 0, len(byID))
	for _, r := range byID {
		next = append(next, r)
	}
	sort.Slice(next, func(i, j int) bool {
		return next[i].UpdatedAt.After(next[j].UpdatedAt)
	})
	s.activeRuns = next
	s.updateWorkingRoomLocked(roomID)
	s.pruneCancelAttemptSeqForRoomLocked(roomID)
	s.pruneRunMutationSeqLocked()
}

// updateWorkingRoomLocked recomputes s.workingRoomIDs only for roomID without
// clearing working indicators recorded for other rooms (such as a room reported
// running by /room-activity whose /run-statuses GET failed with 503).
func (s *AppStore) updateWorkingRoomLocked(roomID string) {
	if roomID == "" {
		return
	}
	if s.workingRoomIDs == nil {
		s.workingRoomIDs = make(map[string]bool)
	}
	for _, run := range s.activeRuns {
		if run.RoomID == roomID && run.Status == "active" && !run.Replied {
			s.workingRoomIDs[roomID] = true
			return
		}
	}
	delete(s.workingRoomIDs, roomID)
}

func (s *AppStore) rebuildWorkingRoomsLocked() {
	working := make(map[string]bool)
	for _, run := range s.activeRuns {
		if run.Status == "active" && !run.Replied {
			working[run.RoomID] = true
		}
	}
	s.workingRoomIDs = working
}

func partitionNeedsYouDecisions(items []api.NeedsYouInboxDecisionItem) (active, snoozed []PendingDecisionItem) {
	if len(items) == 0 {
		return nil, nil
	}
	for _, it := range items {
		if len(it.Card) == 0 {
			continue
		}
		var card api.DecisionRequestedMessageCard
		if err := json.Unmarshal(it.Card, &card); err != nil {
			continue
		}
		if card.DecisionID == "" {
			card.DecisionID = it.DecisionID
		}
		if card.DecisionID == "" || !IsDecisionPending(card.Status) {
			continue
		}
		name := strings.TrimSpace(it.RoomName)
		if name == "" {
			name = it.RoomID
		}
		entry := PendingDecisionItem{
			RoomID:         it.RoomID,
			RoomName:       name,
			RoomKind:       it.RoomKind,
			ParentRoomID:   it.ParentRoomID,
			AlterEgoTaskID: it.AlterEgoTaskID,
			MessageID:      it.MessageID,
			Card:           card,
			CreatedAt:      it.CreatedAt,
			Snoozed:        it.Snoozed,
			SnoozedUntil:   it.SnoozedUntil,
		}
		if it.Snoozed {
			snoozed = append(snoozed, entry)
		} else {
			active = append(active, entry)
		}
	}
	return active, snoozed
}

func partitionNeedsYouWorkItems(items []api.NeedsYouInboxWorkItemEntry) (active, snoozed []api.NeedsYouInboxWorkItemEntry) {
	if len(items) == 0 {
		return nil, nil
	}
	for _, it := range items {
		if it.Snoozed {
			snoozed = append(snoozed, it)
		} else {
			active = append(active, it)
		}
	}
	return active, snoozed
}

func partitionNeedsYouTerminals(items []api.NeedsYouInboxHerdrTerminalItem) (active, snoozed []api.NeedsYouInboxHerdrTerminalItem) {
	if len(items) == 0 {
		return nil, nil
	}
	for _, it := range items {
		if it.Snoozed {
			snoozed = append(snoozed, it)
		} else {
			active = append(active, it)
		}
	}
	return active, snoozed
}

func (s *AppStore) rebuildPendingDecisionsLocked() {
	roomNames := make(map[string]string, len(s.rooms))
	for _, rm := range s.rooms {
		roomNames[rm.ID] = rm.Name
	}
	snoozedIDs := make(map[string]bool, len(s.snoozedDecisions))
	for _, item := range s.snoozedDecisions {
		if item.Card.DecisionID != "" {
			snoozedIDs[item.Card.DecisionID] = true
		}
	}
	var out []PendingDecisionItem
	seen := map[string]bool{}
	resolved := map[string]bool{}
	for roomID, msgs := range s.roomMessages {
		for _, m := range msgs {
			if m.Card == nil {
				continue
			}
			if !IsDecisionPending(m.Card.Status) {
				if m.Card.DecisionID != "" {
					resolved[m.Card.DecisionID] = true
				}
				continue
			}
			if seen[m.Card.DecisionID] || (s.needsYouAvailable && snoozedIDs[m.Card.DecisionID]) {
				continue
			}
			seen[m.Card.DecisionID] = true
			name := roomNames[roomID]
			if name == "" {
				name = roomID
			}
			out = append(out, PendingDecisionItem{
				RoomID:    roomID,
				RoomName:  name,
				MessageID: m.ID,
				Card:      *m.Card,
				CreatedAt: m.CreatedAt,
			})
		}
	}
	for _, item := range s.needsYouDecisions {
		id := item.Card.DecisionID
		if id == "" || seen[id] || resolved[id] || snoozedIDs[id] || !IsDecisionPending(item.Card.Status) {
			continue
		}
		seen[id] = true
		if item.RoomName == "" {
			if rn := roomNames[item.RoomID]; rn != "" {
				item.RoomName = rn
			} else {
				item.RoomName = item.RoomID
			}
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	s.pendingDecisions = out
}

// IsDecisionPending reports whether a DecisionRequestedMessageCard still awaits human action.
func IsDecisionPending(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "pending", "open", "waiting", "requested":
		return true
	default:
		return false
	}
}

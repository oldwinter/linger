package state

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// ErrQuotedMessageWithdrawn is returned when sending or draining a message
// whose entire payload consisted of a quote referencing a withdrawn message.
var ErrQuotedMessageWithdrawn = errors.New("state: quoted message withdrawn")

// InlineQuote records composer provenance for an inline quote prefix inserted
// into a room draft or queued offline outbox message. Only prefixes with
// recorded provenance are stripped on withdrawal; ordinary user Markdown lines
// starting with ">" are never modified.
type InlineQuote struct {
	MessageID string `json:"message_id"`
	Text      string `json:"text"`
}

// RoomDraftMeta holds workspace-scoped reply/quote provenance accompanying a
// room draft in AppStore.
type RoomDraftMeta struct {
	ReplyToID    string        `json:"reply_to_id,omitempty"`
	InlineQuotes []InlineQuote `json:"inline_quotes,omitempty"`
}

// RetractedMessageEvent describes a synchronous state scrub triggered when one
// or more messages in a room are withdrawn, hidden, or deleted.
type RetractedMessageEvent struct {
	WorkspaceScope       string   `json:"workspace_scope,omitempty"`
	WorkspaceGeneration  uint64   `json:"workspace_generation"`
	RoomID               string   `json:"room_id"`
	MessageIDs           []string `json:"message_ids"`
	DraftCleared         bool     `json:"draft_cleared"`
	DraftText            string   `json:"draft_text"`
	DraftReplyToID       string   `json:"draft_reply_to_id,omitempty"`
	DraftReplyCleared    bool     `json:"draft_reply_cleared"`
	OutboxUpdatedCount   int      `json:"outbox_updated_count"`
	OutboxDroppedCount   int      `json:"outbox_dropped_count"`
	PinsRemovedCount     int      `json:"pins_removed_count"`
	TimelineRemovedCount int      `json:"timeline_removed_count"`
}

// WithoutQuotePrefix removes quoteText from the start of body when it appears
// verbatim as a complete block prefix (matching Web's retracted-quote rules).
func WithoutQuotePrefix(body, quoteText string) (string, bool) {
	if quoteText == "" {
		return body, false
	}
	if body == quoteText {
		return "", true
	}
	if strings.HasPrefix(body, quoteText+"\n\n") {
		return body[len(quoteText)+2:], true
	}
	if strings.HasPrefix(body, quoteText+"\n") {
		return body[len(quoteText)+1:], true
	}
	return body, false
}

// FilterActiveInlineQuotes keeps only provenance entries whose verbatim text
// still occupies the corresponding leading prefix of body.
func FilterActiveInlineQuotes(body string, quotes []InlineQuote) []InlineQuote {
	if len(quotes) == 0 || body == "" {
		return nil
	}
	remaining := body
	var kept []InlineQuote
	for _, q := range quotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || q.Text == "" {
			continue
		}
		next, ok := WithoutQuotePrefix(remaining, q.Text)
		if !ok {
			continue
		}
		kept = append(kept, InlineQuote{MessageID: id, Text: q.Text})
		remaining = next
	}
	return kept
}

// CleanQuotePrefixes strips any leading inline quote prefixes whose message ID
// is present in withdrawn while preserving non-withdrawn prefixes and user text.
func CleanQuotePrefixes(body string, quotes []InlineQuote, withdrawn map[string]bool) (string, []InlineQuote, bool) {
	if len(quotes) == 0 || len(withdrawn) == 0 || body == "" {
		return body, FilterActiveInlineQuotes(body, quotes), false
	}
	remaining := body
	var kept []InlineQuote
	stripped := false
	for _, q := range quotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || q.Text == "" {
			continue
		}
		next, ok := WithoutQuotePrefix(remaining, q.Text)
		if !ok {
			continue
		}
		remaining = next
		if withdrawn[id] {
			stripped = true
		} else {
			kept = append(kept, InlineQuote{MessageID: id, Text: q.Text})
		}
	}
	if !stripped {
		return body, kept, false
	}
	parts := make([]string, 0, len(kept)+1)
	for _, q := range kept {
		parts = append(parts, q.Text)
	}
	if remaining != "" {
		parts = append(parts, remaining)
	}
	return strings.Join(parts, "\n\n"), kept, true
}

// CleanDraftForRetracted removes withdrawn inline quote prefixes and clears a
// withdrawn reply target from a room draft without disturbing user-typed text.
func CleanDraftForRetracted(body string, meta RoomDraftMeta, withdrawn map[string]bool) (string, RoomDraftMeta, bool, bool) {
	nextBody, keptQuotes, bodyChanged := CleanQuotePrefixes(body, meta.InlineQuotes, withdrawn)
	replyID := strings.TrimSpace(meta.ReplyToID)
	replyCleared := false
	if replyID != "" && withdrawn[replyID] {
		replyID = ""
		replyCleared = true
	}
	return nextBody, RoomDraftMeta{
		ReplyToID:    replyID,
		InlineQuotes: keptQuotes,
	}, bodyChanged, replyCleared
}

// CleanOutboxPayloadForRetracted strips withdrawn quote prefixes and context
// message references from a queued offline message payload. shouldDrop is true
// when sanitization leaves no sendable content (empty text and no attachments).
func CleanOutboxPayloadForRetracted(pl messageOutboxPayload, withdrawn map[string]bool) (messageOutboxPayload, bool, bool) {
	if len(withdrawn) == 0 {
		return pl, false, false
	}
	next := pl
	nextBody, keptQuotes, bodyChanged := CleanQuotePrefixes(pl.RawMessage, pl.InlineQuotes, withdrawn)
	next.InlineQuotes = keptQuotes

	contextChanged := false
	if len(pl.ContextMessageIDs) > 0 {
		filtered := make([]string, 0, len(pl.ContextMessageIDs))
		for _, id := range pl.ContextMessageIDs {
			trimmed := strings.TrimSpace(id)
			if trimmed == "" || withdrawn[trimmed] {
				contextChanged = true
				continue
			}
			filtered = append(filtered, trimmed)
		}
		next.ContextMessageIDs = filtered
	}

	changed := bodyChanged || contextChanged
	if !changed {
		return pl, false, false
	}

	trimmedBody := strings.TrimSpace(nextBody)
	next.RawMessage = trimmedBody

	nonTextSegments := make([]api.MessageSegment, 0, len(pl.Segments))
	for _, seg := range pl.Segments {
		if seg.Type != "text" {
			nonTextSegments = append(nonTextSegments, seg)
		}
	}
	if trimmedBody != "" {
		next.Segments = append([]api.MessageSegment{{Type: "text", Content: trimmedBody}}, nonTextSegments...)
	} else {
		next.Segments = nonTextSegments
	}

	shouldDrop := trimmedBody == "" && len(next.AttachmentUploadIDs) == 0 && len(nonTextSegments) == 0
	return next, true, shouldDrop
}

// IsRetractionRoomEvent reports whether an SSE room event signals that one or
// more messages were hidden, withdrawn, or deleted.
func IsRetractionRoomEvent(ev api.RoomEventEnvelope) bool {
	if isRetractionKind(ev.EventType) {
		return true
	}
	if len(ev.Payload) == 0 {
		return false
	}
	var obj struct {
		Kind string `json:"kind"`
		Type string `json:"type"`
	}
	if json.Unmarshal(ev.Payload, &obj) == nil {
		return isRetractionKind(obj.Kind) || isRetractionKind(obj.Type)
	}
	return false
}

func isRetractionKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "message.hidden", "message.withdrawn", "message.deleted",
		"message_hidden", "message_withdrawn", "message_deleted":
		return true
	default:
		return false
	}
}

// ExtractRetractedMessageIDs extracts every explicit withdrawn message ID from
// a room event envelope while ignoring redacted TeamHub placeholders whose
// resource_id equals event_id.
func ExtractRetractedMessageIDs(ev api.RoomEventEnvelope) []string {
	var out []string
	seen := make(map[string]bool)
	add := func(raw string) {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		out = append(out, id)
	}

	if resID := strings.TrimSpace(ev.ResourceID); resID != "" && resID != strings.TrimSpace(ev.EventID) {
		add(resID)
	}

	if len(ev.Payload) > 0 {
		var payload struct {
			MessageID          string   `json:"message_id"`
			TargetMessageID    string   `json:"target_message_id"`
			HiddenMessageID    string   `json:"hidden_message_id"`
			WithdrawnMessageID string   `json:"withdrawn_message_id"`
			DeletedMessageID   string   `json:"deleted_message_id"`
			RetractedMessageID string   `json:"retracted_message_id"`
			MessageIDs         []string `json:"message_ids"`
			HiddenMessageIDs   []string `json:"hidden_message_ids"`
			WithdrawnIDs       []string `json:"withdrawn_message_ids"`
			DeletedMessageIDs  []string `json:"deleted_message_ids"`
			Message            *struct {
				ID string `json:"id"`
			} `json:"message"`
		}
		if json.Unmarshal(ev.Payload, &payload) == nil {
			add(payload.MessageID)
			add(payload.TargetMessageID)
			add(payload.HiddenMessageID)
			add(payload.WithdrawnMessageID)
			add(payload.DeletedMessageID)
			add(payload.RetractedMessageID)
			for _, id := range payload.MessageIDs {
				add(id)
			}
			for _, id := range payload.HiddenMessageIDs {
				add(id)
			}
			for _, id := range payload.WithdrawnIDs {
				add(id)
			}
			for _, id := range payload.DeletedMessageIDs {
				add(id)
			}
			if payload.Message != nil {
				add(payload.Message.ID)
			}
		}
	}
	return out
}

func isMessageUnavailableError(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) {
		return false
	}
	return apiErr.StatusCode == 403 || apiErr.StatusCode == 404 || apiErr.StatusCode == 410
}

func cloneDraftMetaMap(src map[string]RoomDraftMeta) map[string]RoomDraftMeta {
	if len(src) == 0 {
		return map[string]RoomDraftMeta{}
	}
	out := make(map[string]RoomDraftMeta, len(src))
	for roomID, meta := range src {
		out[roomID] = RoomDraftMeta{
			ReplyToID:    meta.ReplyToID,
			InlineQuotes: append([]InlineQuote(nil), meta.InlineQuotes...),
		}
	}
	return out
}

func normalizeIDList(ids []string) []string {
	if len(ids) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(ids))
	out := make([]string, 0, len(ids))
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out
}

// SetOnMessageRetracted registers a callback notified after synchronous state
// cleanup completes for one or more retracted messages.
func (s *AppStore) SetOnMessageRetracted(fn func(RetractedMessageEvent)) {
	s.mu.Lock()
	s.onMessageRetracted = fn
	s.mu.Unlock()
}

// GetDraftMeta returns a defensive copy of reply/quote provenance for roomID.
func (s *AppStore) GetDraftMeta(roomID string) RoomDraftMeta {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return RoomDraftMeta{}
	}
	meta := s.roomDraftMeta[roomID]
	return RoomDraftMeta{
		ReplyToID:    meta.ReplyToID,
		InlineQuotes: append([]InlineQuote(nil), meta.InlineQuotes...),
	}
}

// SetDraftWithMetaFor stores room draft text together with reply and inline
// quote provenance, scrubbing any references to already-retracted messages.
func (s *AppStore) SetDraftWithMetaFor(ctx context.Context, roomID, text, replyToID string, inlineQuotes []InlineQuote) {
	if roomID == "" {
		return
	}
	s.mu.Lock()
	if s.biometricLocked || (s.workspaceGen != 0 && sessionFor(ctx, s.outboxSessionLocked()).Scope == "") {
		s.mu.Unlock()
		return
	}
	meta := RoomDraftMeta{
		ReplyToID:    strings.TrimSpace(replyToID),
		InlineQuotes: FilterActiveInlineQuotes(text, inlineQuotes),
	}
	if tombstones := s.retractedSetForRoomLocked(roomID); len(tombstones) > 0 {
		text, meta, _, _ = CleanDraftForRetracted(text, meta, tombstones)
	}
	if text == "" {
		delete(s.roomDrafts, roomID)
	} else {
		s.roomDrafts[roomID] = text
	}
	if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 {
		delete(s.roomDraftMeta, roomID)
	} else {
		if s.roomDraftMeta == nil {
			s.roomDraftMeta = map[string]RoomDraftMeta{}
		}
		s.roomDraftMeta[roomID] = meta
	}
	s.roomDraftSeq[roomID]++
	s.mu.Unlock()
}

// RetractedMessageIDs returns the sorted list of known retracted message IDs
// in roomID for the active workspace.
func (s *AppStore) RetractedMessageIDs(roomID string) []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return nil
	}
	tombstones := s.retractedSetForRoomLocked(roomID)
	if len(tombstones) == 0 {
		return nil
	}
	out := make([]string, 0, len(tombstones))
	for id := range tombstones {
		out = append(out, id)
	}
	slices.Sort(out)
	return out
}

// RoomPins returns cached pinned messages for roomID filtered against known
// retraction tombstones.
func (s *AppStore) RoomPins(roomID string) []api.Message {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceGen != 0 && s.outboxSessionLocked().Scope == "") {
		return nil
	}
	return s.filterMessagesAgainstTombstonesLocked(roomID, s.roomPins[roomID])
}

// FilterAndCacheRoomPins removes retracted items and scrubs retracted reply
// references from server-returned pins while caching them for roomID.
func (s *AppStore) FilterAndCacheRoomPins(ctx context.Context, roomID string, pins []api.Message) []api.Message {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return nil
	}
	s.mu.Lock()
	if s.biometricLocked || (s.workspaceGen != 0 && sessionFor(ctx, s.outboxSessionLocked()).Scope == "") {
		s.mu.Unlock()
		return nil
	}
	var newlyRetracted []string
	for _, m := range pins {
		if m.IsRetracted() && m.ID != "" {
			newlyRetracted = append(newlyRetracted, m.ID)
			s.recordRetractedIDLocked(rid, m.ID)
		}
	}
	filtered := s.filterMessagesAgainstTombstonesLocked(rid, pins)
	if s.roomPins == nil {
		s.roomPins = map[string][]api.Message{}
	}
	s.roomPins[rid] = append([]api.Message(nil), filtered...)
	session := sessionFor(ctx, s.outboxSessionLocked())
	s.mu.Unlock()

	if len(newlyRetracted) > 0 {
		s.applyRetractionsForSession(ctx, session, rid, newlyRetracted, true)
	}
	return filtered
}

// RetractRoomMessage synchronously scrubs a single withdrawn/retracted message
// across timeline cache, SQLite store, pins, room drafts, and offline outbox.
func (s *AppStore) RetractRoomMessage(ctx context.Context, roomID, messageID string) RetractedMessageEvent {
	return s.RetractRoomMessages(ctx, roomID, []string{messageID})
}

// RetractRoomMessages synchronously scrubs one or more withdrawn/retracted
// messages across all workspace-scoped surfaces.
func (s *AppStore) RetractRoomMessages(ctx context.Context, roomID string, messageIDs []string) RetractedMessageEvent {
	session := s.SessionFor(ctx)
	return s.applyRetractionsForSession(ctx, session, roomID, messageIDs, true)
}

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
	s.retractedMessages[roomID][messageID] = true
	if inferred := s.inferredRetractedSeq[roomID]; inferred != nil {
		delete(inferred, messageID)
	}
}

func (s *AppStore) recordInferredRetractedIDLocked(roomID, messageID string, snapshotSeq int64) {
	if roomID == "" || messageID == "" {
		return
	}
	if s.retractedMessages[roomID][messageID] {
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
	if len(confirmedIDs) > 0 && len(inferredIDs) == 0 {
		return s.applyRetractionsWithMode(ctx, session, roomID, confirmedIDs, true, snapshotSeq, notifyUser)
	}
	if len(confirmedIDs) == 0 && len(inferredIDs) > 0 {
		return s.applyRetractionsWithMode(ctx, session, roomID, inferredIDs, false, snapshotSeq, notifyUser)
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
		if nextMeta.ReplyToID == "" && len(nextMeta.InlineQuotes) == 0 {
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
	if cs != nil {
		_ = cs.DeleteMessages(ctx, rid, ids)
		if items, err := cs.ListOutboxByKind(ctx, "message.create"); err == nil {
			for _, item := range items {
				if item.TargetID != rid {
					continue
				}
				var pl messageOutboxPayload
				if json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil {
					continue
				}
				if pl.TenantID != "" && tenantID != "" && pl.TenantID != tenantID {
					continue
				}
				if !s.workspaceMatches(scope, gen) {
					break
				}
				cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, withdrawnSnapshot)
				if !changed {
					continue
				}
				if shouldDrop {
					if cs.AckOutbox(ctx, item.ID) == nil {
						outboxDropped++
					}
				} else {
					if cs.UpdateOutboxPayload(ctx, item.ID, cleaned) == nil {
						outboxUpdated++
					}
				}
			}
		}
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
	add := func(raw string) {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		ids = append(ids, id)
	}

	s.mu.RLock()
	if s.workspaceGen == session.Generation && s.workspaceScope == session.Scope {
		tombstones := s.retractedMessages[rid]
		meta := s.roomDraftMeta[rid]
		if meta.ReplyToID != "" && !tombstones[meta.ReplyToID] {
			add(meta.ReplyToID)
		}
		for _, q := range meta.InlineQuotes {
			if q.MessageID != "" && !tombstones[q.MessageID] {
				add(q.MessageID)
			}
		}
		for _, p := range s.roomPins[rid] {
			if p.ID != "" && !tombstones[p.ID] {
				add(p.ID)
			}
		}
	}
	s.mu.RUnlock()

	if session.Cache != nil {
		if items, err := session.Cache.ListOutboxByKind(ctx, "message.create"); err == nil {
			tombstones := s.retractedSetForRoom(rid)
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
				for _, cid := range pl.ContextMessageIDs {
					if cid != "" && !tombstones[cid] {
						add(cid)
					}
				}
				for _, q := range pl.InlineQuotes {
					if q.MessageID != "" && !tombstones[q.MessageID] {
						add(q.MessageID)
					}
				}
			}
		}
	}
	return ids
}

// verifyRoomQuoteTargetsAsync verifies whether any message IDs currently
// referenced by drafts, offline outbox entries, or pins in roomID are no longer
// available on the server (403/404/410), without revoking on transient errors.
func (s *AppStore) verifyRoomQuoteTargetsAsync(ctx context.Context, gen uint64, roomID string) {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return
	}
	s.mu.RLock()
	session := s.outboxSessionLocked()
	s.mu.RUnlock()
	if session.connGen != gen || session.Client == nil || !session.Verified {
		return
	}
	targets := s.collectReferencedQuoteIDs(ctx, session, rid)
	if len(targets) == 0 {
		return
	}
	s.bgWG.Go(func() {
		bound, release := session.Bind(ctx)
		defer release()
		var withdrawn []string
		for _, targetID := range targets {
			if bound.Err() != nil {
				return
			}
			msg, err := session.Client.GetMessage(bound, rid, targetID)
			if err != nil {
				if isMessageUnavailableError(err) {
					withdrawn = append(withdrawn, targetID)
				}
				continue
			}
			if msg.IsRetracted() {
				withdrawn = append(withdrawn, targetID)
			}
		}
		if len(withdrawn) > 0 {
			s.applyRetractionsForSession(bound, session, rid, withdrawn, true)
		}
	})
}

func (s *AppStore) collectOutboxInlineQuoteTargetIDs(pl messageOutboxPayload) []string {
	if len(pl.InlineQuotes) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(pl.InlineQuotes))
	var ids []string
	for _, q := range pl.InlineQuotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	return ids
}

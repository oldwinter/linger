package state

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync/atomic"
	"unicode"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// ErrQuotedMessageWithdrawn is returned when sending or draining a message
// whose entire payload consisted of a quote referencing a withdrawn message.
var ErrQuotedMessageWithdrawn = errors.New("state: quoted message withdrawn")

const (
	maxRetractedPerRoom      = 512
	maxRetractedPerWorkspace = 4096
	minFuzzyLevenshteinRunes = 4
	maxFuzzyLevenshteinRunes = 512
)

type retractedTombstoneEntry struct {
	roomID    string
	messageID string
}

type inFlightSend struct {
	roomID    string
	refMsgIDs map[string]bool
	cancel    context.CancelFunc
	retracted atomic.Bool
}

type persistedRoomDraftRecord struct {
	Text             string        `json:"text,omitempty"`
	ReplyToID        string        `json:"reply_to_id,omitempty"`
	InlineQuotes     []InlineQuote `json:"inline_quotes,omitempty"`
	TargetComputerID string        `json:"target_computer_id,omitempty"`
}

// InlineQuote records composer provenance for an inline quote prefix inserted
// into a room draft or queued offline outbox message. Only prefixes with
// recorded provenance (or a leading blockquote paired with a matching
// reply_to_id) are stripped on withdrawal; ordinary unprovenanced user
// Markdown lines starting with ">" are never modified.
type InlineQuote struct {
	MessageID  string `json:"message_id"`
	Text       string `json:"text"`
	SourceText string `json:"source_text,omitempty"`
}

// RoomDraftMeta holds workspace-scoped reply/quote provenance and optional
// pinned target computer accompanying a room draft in AppStore.
type RoomDraftMeta struct {
	ReplyToID        string        `json:"reply_to_id,omitempty"`
	InlineQuotes     []InlineQuote `json:"inline_quotes,omitempty"`
	TargetComputerID string        `json:"target_computer_id,omitempty"`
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
	CacheScrubError      string   `json:"cache_scrub_error,omitempty"`
}

func normalizeQuoteNewlines(s string) string {
	if !strings.ContainsRune(s, '\r') {
		return s
	}
	return strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\r", "\n")
}

// extractLeadingBlockquote extracts a contiguous leading Markdown blockquote
// (one or more lines starting with ">") and the remaining body after its
// separating newline(s).
func extractLeadingBlockquote(s string) (block string, rest string, ok bool) {
	if s == "" {
		return "", s, false
	}
	lines := strings.Split(s, "\n")
	count := 0
	for count < len(lines) {
		trimmed := strings.TrimLeft(lines[count], " \t")
		if !strings.HasPrefix(trimmed, ">") {
			break
		}
		count++
	}
	if count == 0 {
		return "", s, false
	}
	block = strings.Join(lines[:count], "\n")
	remainingLines := lines[count:]
	if len(remainingLines) > 0 && strings.TrimSpace(remainingLines[0]) == "" {
		remainingLines = remainingLines[1:]
	}
	rest = strings.Join(remainingLines, "\n")
	return block, rest, true
}

func quoteBlockSignatureLines(block string) []string {
	norm := normalizeQuoteNewlines(block)
	rawLines := strings.Split(norm, "\n")
	out := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		trimmed := strings.TrimSpace(line)
		for strings.HasPrefix(trimmed, ">") {
			trimmed = strings.TrimSpace(strings.TrimPrefix(trimmed, ">"))
		}
		if trimmed == "" || trimmed == "..." {
			continue
		}
		out = append(out, strings.ToLower(trimmed))
	}
	return out
}

func splitQuoteSignature(block string) (authorLine string, contentLines []string) {
	lines := quoteBlockSignatureLines(block)
	if len(lines) == 0 {
		return "", nil
	}
	if len(lines) >= 2 && strings.HasSuffix(lines[0], ":") {
		return lines[0], lines[1:]
	}
	return "", lines
}

func quoteCompact(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func quoteWordTokens(s string) []string {
	var tokens []string
	var cur strings.Builder
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else if cur.Len() > 0 {
			tokens = append(tokens, cur.String())
			cur.Reset()
		}
	}
	if cur.Len() > 0 {
		tokens = append(tokens, cur.String())
	}
	return tokens
}

func boundedLevenshtein(a, b []rune, maxDist int) int {
	if maxDist < 0 {
		return 1
	}
	n, m := len(a), len(b)
	if n > maxFuzzyLevenshteinRunes || m > maxFuzzyLevenshteinRunes {
		return maxDist + 1
	}
	diff := n - m
	if diff < 0 {
		diff = -diff
	}
	if diff > maxDist {
		return maxDist + 1
	}
	if n == 0 {
		return m
	}
	if m == 0 {
		return n
	}
	prev := make([]int, m+1)
	curr := make([]int, m+1)
	for j := 0; j <= m; j++ {
		prev[j] = j
	}
	for i := 1; i <= n; i++ {
		curr[0] = i
		rowMin := curr[0]
		for j := 1; j <= m; j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			v := prev[j] + 1
			if ins := curr[j-1] + 1; ins < v {
				v = ins
			}
			if sub := prev[j-1] + cost; sub < v {
				v = sub
			}
			curr[j] = v
			if v < rowMin {
				rowMin = v
			}
		}
		if rowMin > maxDist {
			return maxDist + 1
		}
		prev, curr = curr, prev
	}
	return prev[m]
}

func blockquoteMatchesProvenance(block string, q InlineQuote) bool {
	anchor := q.SourceText
	if strings.TrimSpace(anchor) == "" {
		anchor = q.Text
	}
	if strings.TrimSpace(anchor) == "" {
		return false
	}
	provAuthor, provContent := splitQuoteSignature(anchor)
	candAuthor, candContent := splitQuoteSignature(block)
	if len(provContent) == 0 || len(candContent) == 0 {
		return false
	}
	if provAuthor != "" && candAuthor != "" && candAuthor != provAuthor {
		return false
	}
	provBody := strings.Join(provContent, "\n")
	candBody := strings.Join(candContent, "\n")

	provCompact := quoteCompact(provBody)
	candCompact := quoteCompact(candBody)
	if provCompact != "" && candCompact == provCompact {
		return true
	}

	provTokens := quoteWordTokens(provBody)
	candTokens := quoteWordTokens(candBody)
	if len(provTokens) > 0 && len(candTokens) > 0 {
		candSet := make(map[string]bool, len(candTokens))
		for _, tok := range candTokens {
			candSet[tok] = true
		}
		matched := 0
		for _, tok := range provTokens {
			if candSet[tok] {
				matched++
			}
		}
		needed := (len(provTokens)*3 + 4) / 5
		if matched >= needed {
			return true
		}
	}

	if provCompact != "" && candCompact != "" {
		provRunes := []rune(provCompact)
		candRunes := []rune(candCompact)
		pLen := len(provRunes)
		cLen := len(candRunes)
		if pLen >= minFuzzyLevenshteinRunes && cLen >= minFuzzyLevenshteinRunes &&
			pLen <= maxFuzzyLevenshteinRunes && cLen <= maxFuzzyLevenshteinRunes {
			maxDist := pLen / 4
			if maxDist < 1 {
				maxDist = 1
			}
			maxExtra := pLen / 3
			if maxExtra < 2 {
				maxExtra = 2
			}
			diff := cLen - pLen
			if diff < 0 {
				diff = -diff
			}
			if diff <= maxDist && cLen <= pLen+maxExtra && boundedLevenshtein(provRunes, candRunes, maxDist) <= maxDist {
				return true
			}
		}
	}
	return false
}

func matchQuoteAtPrefix(remaining string, q InlineQuote) (matchedText string, nextRemaining string, ok bool) {
	normQuote := normalizeQuoteNewlines(q.Text)
	if normQuote != "" {
		if next, exact := WithoutQuotePrefix(remaining, normQuote); exact {
			return normQuote, next, true
		}
	}
	if q.SourceText != "" {
		normSource := normalizeQuoteNewlines(q.SourceText)
		if normSource != "" && normSource != normQuote {
			if next, exact := WithoutQuotePrefix(remaining, normSource); exact {
				return normSource, next, true
			}
		}
	}
	if block, rest, hasBlock := extractLeadingBlockquote(remaining); hasBlock {
		if blockquoteMatchesProvenance(block, q) {
			return block, rest, true
		}
	}
	return "", remaining, false
}

// WithoutQuotePrefix removes quoteText from the start of body when it appears
// verbatim as a complete block prefix (after normalizing CRLF/CR to LF).
func WithoutQuotePrefix(body, quoteText string) (string, bool) {
	if quoteText == "" {
		return body, false
	}
	normBody := normalizeQuoteNewlines(body)
	normQuote := normalizeQuoteNewlines(quoteText)
	if normBody == normQuote {
		return "", true
	}
	if strings.HasPrefix(normBody, normQuote+"\n\n") {
		return normBody[len(normQuote)+2:], true
	}
	if strings.HasPrefix(normBody, normQuote+"\n") {
		return normBody[len(normQuote)+1:], true
	}
	return body, false
}

// FilterActiveInlineQuotes keeps provenance entries whose verbatim or
// lightly-edited blockquote prefix still occupies the leading block of body.
// Provenance is dropped once the user deletes the quoted blockquote.
func FilterActiveInlineQuotes(body string, quotes []InlineQuote) []InlineQuote {
	if len(quotes) == 0 || body == "" {
		return nil
	}
	remaining := normalizeQuoteNewlines(body)
	var kept []InlineQuote
	for _, q := range quotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || (q.Text == "" && q.SourceText == "") {
			continue
		}
		matched, next, ok := matchQuoteAtPrefix(remaining, q)
		if !ok {
			continue
		}
		normQuote := normalizeQuoteNewlines(q.Text)
		source := q.SourceText
		if source == "" && matched != normQuote {
			source = normQuote
		}
		kept = append(kept, InlineQuote{
			MessageID:  id,
			Text:       matched,
			SourceText: source,
		})
		remaining = next
	}
	return kept
}

// CleanQuotePrefixes strips any leading inline quote prefixes (exact, CRLF, or
// lightly-edited blockquote blocks with matching provenance) whose message ID
// is present in withdrawn while preserving non-withdrawn prefixes and user text.
func CleanQuotePrefixes(body string, quotes []InlineQuote, withdrawn map[string]bool) (string, []InlineQuote, bool) {
	if len(quotes) == 0 || len(withdrawn) == 0 || body == "" {
		return body, FilterActiveInlineQuotes(body, quotes), false
	}
	remaining := normalizeQuoteNewlines(body)
	var kept []InlineQuote
	stripped := false
	for _, q := range quotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || (q.Text == "" && q.SourceText == "") {
			continue
		}
		matched, next, ok := matchQuoteAtPrefix(remaining, q)
		if !ok {
			continue
		}
		remaining = next
		if withdrawn[id] {
			stripped = true
		} else {
			normQuote := normalizeQuoteNewlines(q.Text)
			source := q.SourceText
			if source == "" && matched != normQuote {
				source = normQuote
			}
			kept = append(kept, InlineQuote{
				MessageID:  id,
				Text:       matched,
				SourceText: source,
			})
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
// When ReplyToID points to a withdrawn message and no inline provenance entry
// matched yet, a leading Markdown blockquote block is also stripped while
// plain-text replies and unprovenanced Markdown without matching ReplyToID stay intact.
func CleanDraftForRetracted(body string, meta RoomDraftMeta, withdrawn map[string]bool) (string, RoomDraftMeta, bool, bool) {
	nextBody, keptQuotes, bodyChanged := CleanQuotePrefixes(body, meta.InlineQuotes, withdrawn)
	replyID := strings.TrimSpace(meta.ReplyToID)
	replyCleared := false
	if replyID != "" && withdrawn[replyID] {
		replyID = ""
		replyCleared = true
	}
	if replyCleared && !bodyChanged && len(keptQuotes) == 0 && nextBody != "" {
		norm := normalizeQuoteNewlines(nextBody)
		if _, rest, hasBlock := extractLeadingBlockquote(norm); hasBlock {
			nextBody = rest
			bodyChanged = true
		}
	}
	return nextBody, RoomDraftMeta{
		ReplyToID:        replyID,
		InlineQuotes:     keptQuotes,
		TargetComputerID: meta.TargetComputerID,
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
	if contextChanged && !bodyChanged && len(keptQuotes) == 0 && nextBody != "" {
		norm := normalizeQuoteNewlines(nextBody)
		if _, rest, hasBlock := extractLeadingBlockquote(norm); hasBlock {
			nextBody = rest
			bodyChanged = true
		}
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
			ReplyToID:        meta.ReplyToID,
			InlineQuotes:     append([]InlineQuote(nil), meta.InlineQuotes...),
			TargetComputerID: meta.TargetComputerID,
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
		ReplyToID:        meta.ReplyToID,
		InlineQuotes:     append([]InlineQuote(nil), meta.InlineQuotes...),
		TargetComputerID: meta.TargetComputerID,
	}
}

func (s *AppStore) restorePersistedRoomDraftsLocked(rawByRoom map[string]string) {
	if len(rawByRoom) == 0 {
		return
	}
	if s.roomDrafts == nil {
		s.roomDrafts = map[string]string{}
	}
	if s.roomDraftMeta == nil {
		s.roomDraftMeta = map[string]RoomDraftMeta{}
	}
	for roomID, raw := range rawByRoom {
		rid := strings.TrimSpace(roomID)
		if rid == "" {
			continue
		}
		if _, hasText := s.roomDrafts[rid]; hasText {
			continue
		}
		if _, hasMeta := s.roomDraftMeta[rid]; hasMeta {
			continue
		}
		var rec persistedRoomDraftRecord
		if json.Unmarshal([]byte(raw), &rec) != nil {
			continue
		}
		meta := RoomDraftMeta{
			ReplyToID:        strings.TrimSpace(rec.ReplyToID),
			InlineQuotes:     FilterActiveInlineQuotes(rec.Text, rec.InlineQuotes),
			TargetComputerID: strings.TrimSpace(rec.TargetComputerID),
		}
		text := rec.Text
		if tombstones := s.retractedSetForRoomLocked(rid); len(tombstones) > 0 {
			text, meta, _, _ = CleanDraftForRetracted(text, meta, tombstones)
		}
		if text != "" {
			s.roomDrafts[rid] = text
		}
		if meta.ReplyToID != "" || len(meta.InlineQuotes) > 0 || meta.TargetComputerID != "" {
			s.roomDraftMeta[rid] = meta
		}
	}
}

// SetDraftWithMetaFor stores room draft text together with reply and inline
// quote provenance, scrubbing any references to already-retracted messages and
// persisting provenance to the workspace SQLite cache for relaunch safety.
func (s *AppStore) SetDraftWithMetaFor(ctx context.Context, roomID, text, replyToID string, inlineQuotes []InlineQuote) {
	if roomID == "" {
		return
	}
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	if s.biometricLocked || (s.workspaceGen != 0 && session.Scope == "") {
		s.mu.Unlock()
		return
	}
	meta := RoomDraftMeta{
		ReplyToID:        strings.TrimSpace(replyToID),
		InlineQuotes:     FilterActiveInlineQuotes(text, inlineQuotes),
		TargetComputerID: strings.TrimSpace(s.roomDraftMeta[roomID].TargetComputerID),
	}
	if tombstones := s.retractedSetForRoomLocked(roomID); len(tombstones) > 0 {
		text, meta, _, _ = CleanDraftForRetracted(text, meta, tombstones)
	}
	if text == "" {
		delete(s.roomDrafts, roomID)
	} else {
		s.roomDrafts[roomID] = text
	}
	if meta.ReplyToID == "" && len(meta.InlineQuotes) == 0 && meta.TargetComputerID == "" {
		delete(s.roomDraftMeta, roomID)
	} else {
		if s.roomDraftMeta == nil {
			s.roomDraftMeta = map[string]RoomDraftMeta{}
		}
		s.roomDraftMeta[roomID] = meta
	}
	s.roomDraftSeq[roomID]++
	cs := session.Cache
	if cs == nil {
		cs = s.cacheStore
	}
	s.mu.Unlock()

	s.writeRoomDraftToCache(ctx, session, cs, roomID, text, meta)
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

// PendingCacheScrubCount returns the total number of message IDs still awaiting
// a SQLite cache scrub retry after an earlier storage error.
func (s *AppStore) PendingCacheScrubCount() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	total := 0
	for _, ids := range s.pendingCacheScrubs {
		total += len(ids)
	}
	return total
}

// RetryPendingCacheScrubs retries any queued SQLite scrubs that previously
// failed due to transient cache/lock errors.
func (s *AppStore) RetryPendingCacheScrubs(ctx context.Context) error {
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
	s.cacheWriteMu.Lock()
	defer s.cacheWriteMu.Unlock()
	return s.flushPendingCacheScrubsUnderCacheMu(ctx, session, cs)
}

// recordRetractedIDLocked inserts (roomID, messageID) into the confirmed
// tombstone set with strict per-room (512) and per-workspace (4096) FIFO bounds.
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

	// Enforce per-room FIFO cap.
	for len(s.retractedMessages[roomID]) > maxRetractedPerRoom && len(s.retractedRoomOrder[roomID]) > 0 {
		oldestID := s.retractedRoomOrder[roomID][0]
		s.retractedRoomOrder[roomID] = s.retractedRoomOrder[roomID][1:]
		if s.retractedMessages[roomID][oldestID] {
			delete(s.retractedMessages[roomID], oldestID)
			s.retractedTotal--
		}
	}
	// Enforce per-workspace FIFO cap.
	for s.retractedTotal > maxRetractedPerWorkspace && len(s.retractedOrder) > 0 {
		oldest := s.retractedOrder[0]
		s.retractedOrder = s.retractedOrder[1:]
		if rm := s.retractedMessages[oldest.roomID]; rm != nil && rm[oldest.messageID] {
			delete(rm, oldest.messageID)
			s.retractedTotal--
			if len(rm) == 0 {
				delete(s.retractedMessages, oldest.roomID)
				delete(s.retractedRoomOrder, oldest.roomID)
			}
		}
	}
	// Compact backing array periodically when front-popping leaves dead prefix entries.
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
	// Keep inferred tombstones bounded per room as well.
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

package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"golang.org/x/text/unicode/norm"
)

const (
	// MinPreBriefPriorMeetings is the minimum bounded lookback window for prior published summaries.
	MinPreBriefPriorMeetings = 3
	// MaxPreBriefPriorMeetings is the maximum bounded lookback window for prior published summaries.
	MaxPreBriefPriorMeetings = 5
	// MaxPreBriefSeriesScanCaptures bounds total finalized captures scanned across
	// pages when skipping empty/ineligible captures to fill maxPrior summaries.
	MaxPreBriefSeriesScanCaptures = 50
	preBriefSeriesScanPageSize    = 20
	// MaxPreBriefAttendees bounds caller-supplied attendee names per pre-brief request.
	MaxPreBriefAttendees = 50
	// MaxPreBriefAttendeeContext bounds Personal Wiki attendee context cards returned.
	MaxPreBriefAttendeeContext = 10
	// MaxPreBriefActionItems bounds open action items carried into a pre-brief.
	MaxPreBriefActionItems = 12
	// MaxPreBriefWikiExcerptRunes caps each Personal Wiki excerpt included in a pre-brief.
	MaxPreBriefWikiExcerptRunes = 600
	// MaxPreBriefSummaryExcerptRunes caps each prior published summary excerpt.
	MaxPreBriefSummaryExcerptRunes = 2_400
)

var canonicalRecordingSourceRefPattern = regexp.MustCompile(`^evidence/[0-9]{4}-[0-9]{2}-[0-9]{2}/sessions/recordings/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.md$`)

// PreBriefPriorSummary is one sanitized published prior meeting summary used as
// pre-brief source evidence.
type PreBriefPriorSummary struct {
	MeetingID       string `json:"meeting_id"`
	Title           string `json:"title"`
	MeetingDate     string `json:"meeting_date"`
	SummaryMarkdown string `json:"summary_markdown"`
}

// PreBriefActionItem is one open / incomplete action item carried forward from
// prior sessions in the same recurring series.
type PreBriefActionItem struct {
	ID              string `json:"id,omitempty"`
	Source          string `json:"source"`
	SourceMeetingID string `json:"source_meeting_id,omitempty"`
	Content         string `json:"content"`
	DueText         string `json:"due_text,omitempty"`
}

// PreBriefAttendeeContext holds read-only Personal Wiki entity context for one
// meeting attendee, strictly scoped to the requesting user and tenant.
type PreBriefAttendeeContext struct {
	DisplayName string `json:"display_name"`
	PageKey     string `json:"page_key"`
	DocumentID  string `json:"document_id"`
	Excerpt     string `json:"excerpt"`
}

// structuredActionSectionKeys enumerates language-agnostic structured section
// keys/kinds that represent action items or open follow-ups. Behavior never
// depends on matching natural-language heading text.
var structuredActionSectionKeys = map[string]bool{
	"action_items":   true,
	"action_item":    true,
	"next_steps":     true,
	"follow_ups":     true,
	"open_questions": true,
	"todos":          true,
	"todo":           true,
}

func optionalText(v string) pgtype.Text {
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: trimmed, Valid: true}
}

func (s *Service) collectPublishedSeriesSummaries(
	ctx context.Context,
	tenantID, ownerActorID, seriesID, excludeMeetingID string,
	maxPrior int,
) ([]PreBriefPriorSummary, []string, []PreBriefActionItem, error) {
	summaries := make([]PreBriefPriorSummary, 0, maxPrior)
	sourceIDs := make([]string, 0, maxPrior)
	var parsedActions []PreBriefActionItem

	var cursorCreatedAt pgtype.Timestamptz
	cursorID := ""
	scanned := 0
	requireQuickNotesReady := s.loadMemorySummary == nil

	for len(summaries) < maxPrior && scanned < MaxPreBriefSeriesScanCaptures {
		if ctx.Err() != nil {
			return nil, nil, nil, context.Cause(ctx)
		}
		remaining := MaxPreBriefSeriesScanCaptures - scanned
		pageLimit := min(preBriefSeriesScanPageSize, remaining)
		rows, err := s.queries.ListRecentPublishedSeriesCaptures(ctx, store.ListRecentPublishedSeriesCapturesParams{
			OwnerActorID:           ownerActorID,
			TenantID:               tenantID,
			CalendarSeriesID:       seriesID,
			RequireQuickNotesReady: requireQuickNotesReady,
			ExcludeMeetingID:       optionalText(excludeMeetingID),
			CursorCreatedAt:        cursorCreatedAt,
			CursorID:               cursorID,
			LimitRows:              int32(pageLimit),
		})
		if err != nil {
			return nil, nil, nil, fmt.Errorf("list recent series captures: %w", err)
		}
		if len(rows) == 0 {
			break
		}
		scanned += len(rows)
		lastRow := rows[len(rows)-1]
		cursorCreatedAt = lastRow.CreatedAt
		cursorID = lastRow.ID

		for _, row := range rows {
			if ctx.Err() != nil {
				return nil, nil, nil, context.Cause(ctx)
			}
			if len(summaries) >= maxPrior {
				break
			}
			title := ""
			summaryMD := ""

			// Strictly NEVER read meeting_memos or memo-fused summaries from any user
			// so private memos can never leak into a pre-meeting brief.
			if !row.LastSummaryMemoFused && !row.QuickNotesMemoFused && s.loadMemorySummary != nil {
				loadedTitle, loadedSummary, loadErr := s.loadMemorySummary(ctx, tenantID, ownerActorID, row.ID)
				if ctx.Err() != nil {
					return nil, nil, nil, context.Cause(ctx)
				}
				if loadErr == nil {
					title = strings.TrimSpace(loadedTitle)
					summaryMD = strings.TrimSpace(loadedSummary)
				}
			}
			if summaryMD == "" && !row.QuickNotesMemoFused && row.QuickNotesState == "ready" {
				qnTitle, qnSummary := quickNotesFallbackSummary(row.QuickNotes)
				if title == "" {
					title = qnTitle
				}
				summaryMD = qnSummary
			}
			var rowActions []PreBriefActionItem
			if !row.QuickNotesMemoFused && row.QuickNotesState == "ready" {
				rowActions = extractStructuredActionItemsFromQuickNotes(row.ID, row.QuickNotes)
			}
			if summaryMD == "" && len(rowActions) == 0 {
				continue
			}
			sourceIDs = append(sourceIDs, row.ID)
			parsedActions = append(parsedActions, rowActions...)
			if summaryMD == "" {
				continue
			}
			if title == "" {
				if rn := strings.TrimSpace(row.RoomName); rn != "" {
					title = rn
				} else {
					title = "Meeting " + row.CreatedAt.Time.UTC().Format(time.DateOnly)
				}
			}
			summaries = append(summaries, PreBriefPriorSummary{
				MeetingID:       row.ID,
				Title:           clipMeetingRunes(title, MaxShareTitleRunes),
				MeetingDate:     row.CreatedAt.Time.UTC().Format(time.DateOnly),
				SummaryMarkdown: clipMeetingRunes(summaryMD, MaxPreBriefSummaryExcerptRunes),
			})
		}
		if len(rows) < pageLimit {
			break
		}
	}
	return summaries, sourceIDs, parsedActions, nil
}

func (s *Service) collectSeriesOpenActionItems(
	ctx context.Context,
	tenantID, ownerActorID string,
	sourceCaptureIDs []string,
	summaryActions []PreBriefActionItem,
) ([]PreBriefActionItem, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	items := make([]PreBriefActionItem, 0, MaxPreBriefActionItems)
	seen := make(map[string]struct{})
	add := func(item PreBriefActionItem) {
		if len(items) >= MaxPreBriefActionItems {
			return
		}
		key := strings.ToLower(strings.TrimSpace(item.Content))
		if key == "" {
			return
		}
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		items = append(items, item)
	}

	if len(sourceCaptureIDs) > 0 {
		captureSet := make(map[string]struct{}, len(sourceCaptureIDs))
		for _, cid := range sourceCaptureIDs {
			if cid != "" {
				captureSet[cid] = struct{}{}
			}
		}
		trackingRows, err := s.queries.ListOwnerOpenTrackingItemsForMeetings(ctx, store.ListOwnerOpenTrackingItemsForMeetingsParams{
			TenantID:          tenantID,
			OwnerActorID:      ownerActorID,
			CaptureSessionIds: sourceCaptureIDs,
			LimitRows:         100,
		})
		if err != nil {
			return nil, fmt.Errorf("list open tracking items: %w", err)
		}
		for _, row := range trackingRows {
			matchedCaptureID := matchCanonicalTrackingSourceCapture(row.SourceRef, captureSet)
			if matchedCaptureID == "" {
				continue
			}
			dueText := strings.TrimSpace(row.DueText.String)
			if dueText == "" && row.DueAt.Valid {
				dueText = row.DueAt.Time.UTC().Format(time.DateOnly)
			}
			add(PreBriefActionItem{
				ID:              row.ID,
				Source:          "tracking_" + row.Kind,
				SourceMeetingID: matchedCaptureID,
				Content:         clipMeetingRunes(strings.TrimSpace(row.Content), 240),
				DueText:         clipMeetingRunes(dueText, 80),
			})
		}
	}

	for _, action := range summaryActions {
		add(action)
	}
	return items, nil
}

type explicitSpeakerWikiBinding struct {
	displayName string
	docID       string
	pageKey     string // exact lower(wiki_contact_id), matching VerifyOwnerWikiContact
}

type unboundAttendeeCandidate struct {
	displayName string
	token       string
}

func (s *Service) collectPersonalWikiAttendeeContext(
	ctx context.Context,
	tenantID, ownerActorID string,
	sourceCaptureIDs []string,
	requestedAttendees []string,
) ([]PreBriefAttendeeContext, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	var explicitBindings []explicitSpeakerWikiBinding
	explicitDocIDs := make([]string, 0, 8)
	explicitPageKeys := make([]string, 0, 8)
	seenDocIDs := make(map[string]struct{})
	seenPageKeys := make(map[string]struct{})
	explicitlyBoundNames := make(map[string]struct{})
	unboundSpeakerNames := make([]string, 0, 8)

	if len(sourceCaptureIDs) > 0 {
		bindings, err := s.queries.ListSeriesSpeakerBindingsForOwner(ctx, store.ListSeriesSpeakerBindingsForOwnerParams{
			TenantID:          tenantID,
			OwnerActorID:      ownerActorID,
			CaptureSessionIds: sourceCaptureIDs,
		})
		if err != nil {
			return nil, fmt.Errorf("list series speaker bindings: %w", err)
		}
		for _, b := range bindings {
			if b.IsSelf {
				continue
			}
			displayName := strings.TrimSpace(b.DisplayName)
			docID := ""
			if b.ContactDocumentID.Valid {
				docID = strings.TrimSpace(b.ContactDocumentID.String)
			}
			pageKey := ""
			rawPageKey := ""
			if b.WikiContactID.Valid {
				rawPageKey = strings.TrimSpace(b.WikiContactID.String)
				pageKey = strings.ToLower(rawPageKey)
			}
			if docID != "" || pageKey != "" {
				// Preserve strict per-speaker binding association and EXCLUDE
				// this speaker's name from Phase-2 fallback name matching so an
				// explicit binding never leaks into or falls back to unrelated
				// pages with the same bare name.
				explicitBindings = append(explicitBindings, explicitSpeakerWikiBinding{
					displayName: displayName,
					docID:       docID,
					pageKey:     pageKey,
				})
				if norm := normalizePreBriefLookupToken(displayName); norm != "" {
					explicitlyBoundNames[norm] = struct{}{}
				}
				if docID != "" {
					if _, dup := seenDocIDs[docID]; !dup {
						seenDocIDs[docID] = struct{}{}
						explicitDocIDs = append(explicitDocIDs, docID)
					}
				}
				if pageKey != "" {
					// Include both full Unicode lower and ASCII-only lower so
					// SQL lower(page.page_key) matches identically under both
					// PostgreSQL C locale (--no-locale) and UTF-8 locales.
					for _, candidateKey := range []string{pageKey, asciiLower(rawPageKey)} {
						if candidateKey == "" {
							continue
						}
						if _, dup := seenPageKeys[candidateKey]; !dup {
							seenPageKeys[candidateKey] = struct{}{}
							explicitPageKeys = append(explicitPageKeys, candidateKey)
						}
					}
				}
				continue
			}
			if displayName != "" {
				unboundSpeakerNames = append(unboundSpeakerNames, displayName)
			}
		}
	}

	// Build genuinely unbound fallback candidates (excluding any name that has
	// an explicit speaker binding in this series).
	unboundCandidates := make([]unboundAttendeeCandidate, 0, len(requestedAttendees)+len(unboundSpeakerNames))
	seenUnboundTokens := make(map[string]struct{})
	addUnbound := func(raw string) {
		name := strings.TrimSpace(raw)
		token := normalizePreBriefLookupToken(name)
		if token == "" {
			return
		}
		if _, bound := explicitlyBoundNames[token]; bound {
			return
		}
		if _, dup := seenUnboundTokens[token]; dup {
			return
		}
		seenUnboundTokens[token] = struct{}{}
		unboundCandidates = append(unboundCandidates, unboundAttendeeCandidate{
			displayName: name,
			token:       token,
		})
	}
	for _, a := range requestedAttendees {
		addUnbound(a)
	}
	for _, name := range unboundSpeakerNames {
		addUnbound(name)
	}

	if len(explicitBindings) == 0 && len(unboundCandidates) == 0 {
		return []PreBriefAttendeeContext{}, nil
	}

	out := make([]PreBriefAttendeeContext, 0, MaxPreBriefAttendeeContext)
	addedDocs := make(map[string]struct{}, MaxPreBriefAttendeeContext)
	appendPage := func(docID, pageKey, title, markdown, displayName string) {
		if len(out) >= MaxPreBriefAttendeeContext {
			return
		}
		if _, dup := addedDocs[docID]; dup {
			return
		}
		addedDocs[docID] = struct{}{}
		excerpt := summarizeWikiPageForBrief(title, markdown)
		if excerpt == "" {
			excerpt = strings.TrimSpace(title)
		}
		out = append(out, PreBriefAttendeeContext{
			DisplayName: displayName,
			PageKey:     pageKey,
			DocumentID:  docID,
			Excerpt:     clipMeetingRunes(excerpt, MaxPreBriefWikiExcerptRunes),
		})
	}

	// Phase 1: Resolve explicit speaker bindings directly via exact document_id
	// and exact lower(page_key) (aligned with VerifyOwnerWikiContact, no 200-row
	// cap). Deleted, unavailable, or inconsistent bindings fail closed.
	if len(explicitDocIDs) > 0 || len(explicitPageKeys) > 0 {
		boundRows, err := s.queries.ListOwnerBoundPersonalWikiPages(ctx, store.ListOwnerBoundPersonalWikiPagesParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			DocumentIds:  explicitDocIDs,
			PageKeys:     explicitPageKeys,
		})
		if err != nil {
			return nil, fmt.Errorf("list bound Personal Wiki attendee pages: %w", err)
		}
		byDocID := make(map[string]store.ListOwnerBoundPersonalWikiPagesRow, len(boundRows))
		byPageKey := make(map[string]store.ListOwnerBoundPersonalWikiPagesRow, len(boundRows))
		for _, row := range boundRows {
			byDocID[row.DocumentID] = row
			byPageKey[strings.ToLower(row.PageKey)] = row
		}
		for _, b := range explicitBindings {
			if len(out) >= MaxPreBriefAttendeeContext {
				break
			}
			var resolved store.ListOwnerBoundPersonalWikiPagesRow
			var ok bool
			switch {
			case b.docID != "" && b.pageKey != "":
				resolved, ok = byDocID[b.docID]
				if ok && strings.ToLower(resolved.PageKey) != b.pageKey {
					// Inconsistent binding (docID and wiki_contact_id disagree): fail closed.
					ok = false
				}
			case b.docID != "":
				resolved, ok = byDocID[b.docID]
			case b.pageKey != "":
				resolved, ok = byPageKey[b.pageKey]
			}
			if !ok {
				continue
			}
			label := strings.TrimSpace(resolved.Title)
			if label == "" {
				label = b.displayName
			}
			if label == "" {
				label = resolved.PageKey
			}
			appendPage(resolved.DocumentID, resolved.PageKey, resolved.Title, resolved.Markdown, label)
		}
	}

	// Phase 2: Load the uncapped owner contacts/clients metadata index and apply
	// ONE canonical Unicode normalization rule in Go identically to attendee
	// candidates, page titles, and final slug segments so PostgreSQL C-locale
	// whitespace/casing differences can never cause Go/SQL divergence or silent
	// misattribution. Full markdown is loaded only for unambiguous matches.
	if len(out) < MaxPreBriefAttendeeContext && len(unboundCandidates) > 0 {
		indexRows, err := s.queries.ListOwnerPersonalWikiAttendeeIndex(ctx, store.ListOwnerPersonalWikiAttendeeIndexParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			return nil, fmt.Errorf("list Personal Wiki attendee index: %w", err)
		}
		wantedTokens := make(map[string]struct{}, len(unboundCandidates))
		for _, cand := range unboundCandidates {
			wantedTokens[cand.token] = struct{}{}
		}
		matchesByToken := make(map[string]map[string]store.ListOwnerPersonalWikiAttendeeIndexRow, len(unboundCandidates))
		recordMatch := func(token string, row store.ListOwnerPersonalWikiAttendeeIndexRow) {
			if token == "" {
				return
			}
			if _, wanted := wantedTokens[token]; !wanted {
				return
			}
			docs := matchesByToken[token]
			if docs == nil {
				docs = make(map[string]store.ListOwnerPersonalWikiAttendeeIndexRow, 2)
				matchesByToken[token] = docs
			}
			if _, exists := docs[row.DocumentID]; !exists {
				docs[row.DocumentID] = row
			}
		}
		for _, row := range indexRows {
			titleToken := normalizePreBriefLookupToken(row.Title)
			slugToken := normalizeWikiFinalSlugToken(row.PageKey)
			recordMatch(titleToken, row)
			if slugToken != titleToken {
				recordMatch(slugToken, row)
			}
		}

		type resolvedUnbound struct {
			displayName string
			docID       string
		}
		remainingSlots := MaxPreBriefAttendeeContext - len(out)
		resolvedList := make([]resolvedUnbound, 0, remainingSlots)
		docIDsToFetch := make([]string, 0, remainingSlots)
		queuedDocs := make(map[string]struct{}, remainingSlots)
		for _, cand := range unboundCandidates {
			if len(resolvedList) >= remainingSlots {
				break
			}
			docs := matchesByToken[cand.token]
			if len(docs) != 1 {
				continue
			}
			var onlyDocID string
			for docID := range docs {
				onlyDocID = docID
			}
			if _, alreadyAdded := addedDocs[onlyDocID]; alreadyAdded {
				continue
			}
			if _, alreadyQueued := queuedDocs[onlyDocID]; alreadyQueued {
				continue
			}
			queuedDocs[onlyDocID] = struct{}{}
			docIDsToFetch = append(docIDsToFetch, onlyDocID)
			resolvedList = append(resolvedList, resolvedUnbound{
				displayName: cand.displayName,
				docID:       onlyDocID,
			})
		}

		if len(docIDsToFetch) > 0 {
			contentRows, err := s.queries.ListOwnerBoundPersonalWikiPages(ctx, store.ListOwnerBoundPersonalWikiPagesParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				DocumentIds:  docIDsToFetch,
				PageKeys:     []string{},
			})
			if err != nil {
				return nil, fmt.Errorf("load unambiguous Personal Wiki attendee pages: %w", err)
			}
			byDocID := make(map[string]store.ListOwnerBoundPersonalWikiPagesRow, len(contentRows))
			for _, row := range contentRows {
				byDocID[row.DocumentID] = row
			}
			for _, match := range resolvedList {
				if len(out) >= MaxPreBriefAttendeeContext {
					break
				}
				row, ok := byDocID[match.docID]
				if !ok {
					continue
				}
				appendPage(row.DocumentID, row.PageKey, row.Title, row.Markdown, match.displayName)
			}
		}
	}

	return out, nil
}

func matchCanonicalTrackingSourceCapture(sourceRef string, captureSet map[string]struct{}) string {
	matches := canonicalRecordingSourceRefPattern.FindStringSubmatch(strings.TrimSpace(sourceRef))
	if len(matches) != 2 {
		return ""
	}
	if _, ok := captureSet[matches[1]]; ok {
		return matches[1]
	}
	return ""
}

// extractStructuredActionItemsFromQuickNotes reads ONLY language-agnostic
// structured action fields (top-level action_items[] or sections with an
// explicit structured key/kind/section_type and open status), never matching
// English or localized natural-language heading text.
func extractStructuredActionItemsFromQuickNotes(meetingID string, raw []byte) []PreBriefActionItem {
	if len(raw) == 0 {
		return nil
	}
	type structuredItem struct {
		ID      string `json:"id"`
		Type    string `json:"type"`
		Kind    string `json:"kind"`
		Status  string `json:"status"`
		Content string `json:"content"`
		Text    string `json:"text"`
		DueText string `json:"due_text"`
	}
	var notes struct {
		ActionItems []structuredItem `json:"action_items"`
		Sections    []struct {
			Key         string           `json:"key"`
			Kind        string           `json:"kind"`
			SectionType string           `json:"section_type"`
			Heading     string           `json:"heading"`
			Bullets     []string         `json:"bullets"`
			Items       []structuredItem `json:"items"`
		} `json:"sections"`
	}
	if err := json.Unmarshal(raw, &notes); err != nil {
		return nil
	}
	isOpenStatus := func(status string) bool {
		switch strings.ToLower(strings.TrimSpace(status)) {
		case "", "open", "pending", "in_progress":
			return true
		default:
			return false
		}
	}
	isActionType := func(itemType, itemKind string) bool {
		t := strings.ToLower(strings.TrimSpace(itemType))
		k := strings.ToLower(strings.TrimSpace(itemKind))
		if t == "" && k == "" {
			return true
		}
		return structuredActionSectionKeys[t] || structuredActionSectionKeys[k] ||
			t == "action" || k == "action" || t == "question" || k == "question"
	}

	var out []PreBriefActionItem
	for _, item := range notes.ActionItems {
		if !isOpenStatus(item.Status) || !isActionType(item.Type, item.Kind) {
			continue
		}
		text := strings.TrimSpace(item.Content)
		if text == "" {
			text = strings.TrimSpace(item.Text)
		}
		if text == "" {
			continue
		}
		out = append(out, PreBriefActionItem{
			ID:              strings.TrimSpace(item.ID),
			Source:          "prior_summary",
			SourceMeetingID: meetingID,
			Content:         clipMeetingRunes(text, 240),
			DueText:         clipMeetingRunes(strings.TrimSpace(item.DueText), 80),
		})
	}
	for _, sec := range notes.Sections {
		sectionKey := strings.ToLower(strings.TrimSpace(sec.Key))
		sectionKind := strings.ToLower(strings.TrimSpace(sec.Kind))
		sectionType := strings.ToLower(strings.TrimSpace(sec.SectionType))
		isActionSection := structuredActionSectionKeys[sectionKey] ||
			structuredActionSectionKeys[sectionKind] ||
			structuredActionSectionKeys[sectionType]

		if len(sec.Items) > 0 {
			for _, item := range sec.Items {
				if !isOpenStatus(item.Status) {
					continue
				}
				if !isActionSection && !isActionType(item.Type, item.Kind) {
					continue
				}
				if !isActionSection && strings.TrimSpace(item.Type) == "" && strings.TrimSpace(item.Kind) == "" {
					continue
				}
				text := strings.TrimSpace(item.Content)
				if text == "" {
					text = strings.TrimSpace(item.Text)
				}
				if text == "" {
					continue
				}
				out = append(out, PreBriefActionItem{
					ID:              strings.TrimSpace(item.ID),
					Source:          "prior_summary",
					SourceMeetingID: meetingID,
					Content:         clipMeetingRunes(text, 240),
					DueText:         clipMeetingRunes(strings.TrimSpace(item.DueText), 80),
				})
			}
			continue
		}
		if !isActionSection {
			continue
		}
		for _, bullet := range sec.Bullets {
			trimmed := strings.TrimSpace(bullet)
			if trimmed == "" {
				continue
			}
			out = append(out, PreBriefActionItem{
				Source:          "prior_summary",
				SourceMeetingID: meetingID,
				Content:         clipMeetingRunes(trimmed, 240),
			})
		}
	}
	return out
}

func asciiLower(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}

// normalizePreBriefLookupToken applies one canonical Unicode NFC, case-folding,
// and separator/whitespace collapsing rule used identically for attendee names,
// bound speaker names, Wiki document titles, and final Wiki slug segments.
func normalizePreBriefLookupToken(raw string) string {
	folded := strings.ToLower(norm.NFC.String(strings.TrimSpace(raw)))
	var b strings.Builder
	b.Grow(len(folded))
	prevSpace := true
	for _, r := range folded {
		if unicode.IsSpace(r) || r == '-' || r == '_' {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

// normalizeWikiFinalSlugToken extracts ONLY the final filename stem (excluding
// directory prefixes and trailing .md) and normalizes it with the exact same
// normalizePreBriefLookupToken rule as attendee names and page titles.
func normalizeWikiFinalSlugToken(pageKey string) string {
	segment := strings.TrimSpace(pageKey)
	if idx := strings.LastIndexByte(segment, '/'); idx >= 0 {
		segment = segment[idx+1:]
	}
	if len(segment) >= 3 && strings.EqualFold(segment[len(segment)-3:], ".md") {
		segment = segment[:len(segment)-3]
	}
	return normalizePreBriefLookupToken(segment)
}

func summarizeWikiPageForBrief(title, markdown string) string {
	normalized := strings.ReplaceAll(markdown, "\r\n", "\n")
	if strings.HasPrefix(normalized, "---\n") {
		if idx := strings.Index(normalized[4:], "\n---"); idx >= 0 {
			normalized = normalized[4+idx+4:]
		}
	}
	lines := make([]string, 0, 6)
	for _, line := range strings.Split(normalized, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "# ") {
			continue
		}
		lines = append(lines, trimmed)
		if len(lines) >= 6 {
			break
		}
	}
	if len(lines) == 0 {
		return strings.TrimSpace(title)
	}
	return strings.Join(lines, " ")
}

func parsePreBriefJSON(raw []byte) (PreBriefSynthesisOutput, error) {
	var parsed PreBriefSynthesisOutput
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return PreBriefSynthesisOutput{}, fmt.Errorf("decode pre-brief json: %w", err)
	}
	parsed.Headline = clipMeetingRunes(strings.TrimSpace(parsed.Headline), 160)
	if parsed.Headline == "" {
		return PreBriefSynthesisOutput{}, errors.New("pre-brief headline is empty")
	}
	cleanSections := make([]PreBriefSection, 0, min(len(parsed.Sections), 4))
	for _, sec := range parsed.Sections {
		if len(cleanSections) >= 4 {
			break
		}
		h := clipMeetingRunes(strings.TrimSpace(sec.Heading), 100)
		bullets := make([]string, 0, min(len(sec.Bullets), 6))
		for _, b := range sec.Bullets {
			if len(bullets) >= 6 {
				break
			}
			if trimmed := clipMeetingRunes(strings.TrimSpace(b), 280); trimmed != "" {
				bullets = append(bullets, trimmed)
			}
		}
		if h != "" && len(bullets) > 0 {
			cleanSections = append(cleanSections, PreBriefSection{Heading: h, Bullets: bullets})
		}
	}
	parsed.Sections = cleanSections
	cleanAgenda := make([]string, 0, min(len(parsed.SuggestedAgenda), 6))
	for _, item := range parsed.SuggestedAgenda {
		if len(cleanAgenda) >= 6 {
			break
		}
		if trimmed := clipMeetingRunes(strings.TrimSpace(item), 200); trimmed != "" {
			cleanAgenda = append(cleanAgenda, trimmed)
		}
	}
	parsed.SuggestedAgenda = cleanAgenda
	return parsed, nil
}

func buildDeterministicPreBrief(
	seriesID, meetingTitle string,
	priorSummaries []PreBriefPriorSummary,
	openActions []PreBriefActionItem,
	attendeeCtx []PreBriefAttendeeContext,
) PreBriefSynthesisOutput {
	headline := "Pre-Meeting Brief"
	if strings.TrimSpace(meetingTitle) != "" {
		headline = "Pre-Meeting Brief: " + strings.TrimSpace(meetingTitle)
	} else if len(priorSummaries) > 0 && strings.TrimSpace(priorSummaries[0].Title) != "" {
		headline = "Pre-Meeting Brief: " + strings.TrimSpace(priorSummaries[0].Title)
	} else if seriesID != "" {
		headline = "Pre-Meeting Brief: " + seriesID
	}

	sections := make([]PreBriefSection, 0, 4)
	if len(priorSummaries) > 0 {
		bullets := make([]string, 0, len(priorSummaries))
		for _, ps := range priorSummaries {
			firstLine := firstConciseLine(ps.SummaryMarkdown)
			bullets = append(bullets, fmt.Sprintf("%s (%s): %s", ps.Title, ps.MeetingDate, clipMeetingRunes(firstLine, 200)))
		}
		sections = append(sections, PreBriefSection{
			Heading: "Recent Series Context",
			Bullets: bullets,
		})
	}
	if len(openActions) > 0 {
		bullets := make([]string, 0, min(len(openActions), 6))
		for i := range min(len(openActions), 6) {
			line := openActions[i].Content
			if openActions[i].DueText != "" {
				line += " (Due: " + openActions[i].DueText + ")"
			}
			bullets = append(bullets, line)
		}
		sections = append(sections, PreBriefSection{
			Heading: "Open Action Items",
			Bullets: bullets,
		})
	}
	if len(attendeeCtx) > 0 {
		bullets := make([]string, 0, min(len(attendeeCtx), 6))
		for i := range min(len(attendeeCtx), 6) {
			bullets = append(bullets, fmt.Sprintf("%s: %s", attendeeCtx[i].DisplayName, clipMeetingRunes(attendeeCtx[i].Excerpt, 180)))
		}
		sections = append(sections, PreBriefSection{
			Heading: "Attendee Context (Personal Wiki)",
			Bullets: bullets,
		})
	}
	if len(sections) == 0 {
		sections = append(sections, PreBriefSection{
			Heading: "Preparation Status",
			Bullets: []string{"No prior published series summaries or open action items were found yet."},
		})
	}

	agenda := make([]string, 0, 4)
	if len(openActions) > 0 {
		agenda = append(agenda, "Review status of "+fmt.Sprintf("%d", len(openActions))+" open action item(s) carried from prior sessions")
	}
	if len(priorSummaries) > 0 {
		agenda = append(agenda, "Follow up on decisions and open questions from "+priorSummaries[0].Title)
	}
	agenda = append(agenda, "Align on priorities, owners, and target dates for the upcoming cycle")

	return PreBriefSynthesisOutput{
		Headline:        headline,
		Sections:        sections,
		SuggestedAgenda: agenda,
	}
}

func renderPreBriefMarkdown(output PreBriefSynthesisOutput, openActions []PreBriefActionItem, attendeeCtx []PreBriefAttendeeContext) string {
	var out strings.Builder
	out.WriteString("# ")
	out.WriteString(strings.ReplaceAll(strings.ReplaceAll(output.Headline, "\r", " "), "\n", " "))
	for _, sec := range output.Sections {
		if strings.TrimSpace(sec.Heading) == "" || len(sec.Bullets) == 0 {
			continue
		}
		out.WriteString("\n\n## ")
		out.WriteString(strings.TrimSpace(sec.Heading))
		out.WriteString("\n")
		for _, b := range sec.Bullets {
			if trimmed := strings.TrimSpace(b); trimmed != "" {
				out.WriteString("- ")
				out.WriteString(trimmed)
				out.WriteString("\n")
			}
		}
	}
	if len(output.SuggestedAgenda) > 0 {
		out.WriteString("\n\n## Suggested Agenda\n")
		for i, item := range output.SuggestedAgenda {
			fmt.Fprintf(&out, "%d. %s\n", i+1, strings.TrimSpace(item))
		}
	}
	if len(openActions) == 0 && len(attendeeCtx) == 0 && len(output.Sections) == 0 {
		out.WriteString("\n\nNo prior series context available yet.\n")
	}
	return strings.TrimSpace(out.String())
}

func extractFirstJSONObject(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "```") {
		if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
			trimmed = trimmed[nl+1:]
		}
		if end := strings.LastIndex(trimmed, "```"); end >= 0 {
			trimmed = trimmed[:end]
		}
		trimmed = strings.TrimSpace(trimmed)
	}
	start := strings.IndexByte(trimmed, '{')
	end := strings.LastIndexByte(trimmed, '}')
	if start < 0 || end <= start {
		return ""
	}
	return trimmed[start : end+1]
}

func firstConciseLine(md string) string {
	fallback := ""
	for _, line := range strings.Split(strings.ReplaceAll(md, "\r\n", "\n"), "\n") {
		raw := strings.TrimSpace(line)
		if raw == "" {
			continue
		}
		trimmed := strings.TrimSpace(strings.TrimLeft(raw, "#-* "))
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(raw, "#") {
			if fallback == "" {
				fallback = trimmed
			}
			continue
		}
		return trimmed
	}
	if fallback != "" {
		return fallback
	}
	return strings.TrimSpace(md)
}

func nonNilSections(in []PreBriefSection) []PreBriefSection {
	if in == nil {
		return []PreBriefSection{}
	}
	return in
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func nonNilActionItems(in []PreBriefActionItem) []PreBriefActionItem {
	if in == nil {
		return []PreBriefActionItem{}
	}
	return in
}

func nonNilAttendeeContext(in []PreBriefAttendeeContext) []PreBriefAttendeeContext {
	if in == nil {
		return []PreBriefAttendeeContext{}
	}
	return in
}

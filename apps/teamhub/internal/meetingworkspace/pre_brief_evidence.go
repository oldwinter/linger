package meetingworkspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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

	idempotencyDetachedTimeout     = 5 * time.Second
	idempotencyInitialPollWait     = 20 * time.Millisecond
	idempotencyMaxPollWait         = 100 * time.Millisecond
	defaultPreBriefIdemWaitTimeout = 5 * time.Second
	defaultPreBriefIdemStaleTTL    = 60 * time.Second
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
			if len(summaries) >= maxPrior {
				break
			}
			title := ""
			summaryMD := ""

			// Strictly NEVER read meeting_memos or memo-fused summaries from any user
			// so private memos can never leak into a pre-meeting brief.
			if !row.LastSummaryMemoFused && !row.QuickNotesMemoFused && s.loadMemorySummary != nil {
				if loadedTitle, loadedSummary, loadErr := s.loadMemorySummary(ctx, tenantID, ownerActorID, row.ID); loadErr == nil {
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

func (s *Service) collectPersonalWikiAttendeeContext(
	ctx context.Context,
	tenantID, ownerActorID string,
	sourceCaptureIDs []string,
	requestedAttendees []string,
) ([]PreBriefAttendeeContext, error) {
	targetNames := make([]string, 0, len(requestedAttendees)+8)
	targetPageKeys := make(map[string]struct{})
	targetDocIDs := make(map[string]struct{})
	addName := func(raw string) {
		n := strings.TrimSpace(raw)
		if n != "" && !slices.ContainsFunc(targetNames, func(existing string) bool {
			return strings.EqualFold(existing, n)
		}) {
			targetNames = append(targetNames, n)
		}
	}
	for _, a := range requestedAttendees {
		addName(a)
	}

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
			addName(b.DisplayName)
			if b.WikiContactID.Valid {
				if canonical := canonicalWikiPageKey(b.WikiContactID.String); canonical != "" {
					targetPageKeys[canonical] = struct{}{}
				}
			}
			if b.ContactDocumentID.Valid && strings.TrimSpace(b.ContactDocumentID.String) != "" {
				targetDocIDs[strings.TrimSpace(b.ContactDocumentID.String)] = struct{}{}
			}
		}
	}

	if len(targetNames) == 0 && len(targetPageKeys) == 0 && len(targetDocIDs) == 0 {
		return []PreBriefAttendeeContext{}, nil
	}

	wikiRows, err := s.queries.ListOwnerPersonalWikiAttendeePages(ctx, store.ListOwnerPersonalWikiAttendeePagesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    200,
	})
	if err != nil {
		return nil, fmt.Errorf("list owner Personal Wiki attendee pages: %w", err)
	}

	return selectAttendeeWikiContext(wikiRows, targetNames, targetPageKeys, targetDocIDs), nil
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

func canonicalWikiPageKey(raw string) string {
	k := strings.Trim(strings.ToLower(strings.TrimSpace(raw)), "/")
	k = strings.TrimSuffix(k, ".md")
	return strings.Trim(k, "/")
}

func normalizeAttendeeToken(raw string) string {
	var b strings.Builder
	prevSpace := true
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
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

func extractFinalWikiSlugToken(pageKey string) string {
	canonical := canonicalWikiPageKey(pageKey)
	if canonical == "" {
		return ""
	}
	if idx := strings.LastIndexByte(canonical, '/'); idx >= 0 {
		canonical = canonical[idx+1:]
	}
	return normalizeAttendeeToken(canonical)
}

// selectAttendeeWikiContext matches explicit speaker bindings (document ID or
// canonical page key) FIRST, then falls back ONLY to unambiguous normalized
// exact page titles or exact final slug segments (excluding directory prefixes
// like "clients/" and skipping ambiguous duplicate display names).
func selectAttendeeWikiContext(
	wikiRows []store.ListOwnerPersonalWikiAttendeePagesRow,
	targetNames []string,
	targetPageKeys map[string]struct{},
	targetDocIDs map[string]struct{},
) []PreBriefAttendeeContext {
	out := make([]PreBriefAttendeeContext, 0, min(len(wikiRows), MaxPreBriefAttendeeContext))
	addedDocs := make(map[string]struct{}, MaxPreBriefAttendeeContext)
	appendPage := func(page store.ListOwnerPersonalWikiAttendeePagesRow, displayName string) {
		if len(out) >= MaxPreBriefAttendeeContext {
			return
		}
		if _, dup := addedDocs[page.DocumentID]; dup {
			return
		}
		addedDocs[page.DocumentID] = struct{}{}
		excerpt := summarizeWikiPageForBrief(page.Title, page.Markdown)
		if excerpt == "" {
			excerpt = strings.TrimSpace(page.Title)
		}
		out = append(out, PreBriefAttendeeContext{
			DisplayName: displayName,
			PageKey:     page.PageKey,
			DocumentID:  page.DocumentID,
			Excerpt:     clipMeetingRunes(excerpt, MaxPreBriefWikiExcerptRunes),
		})
	}

	// Phase 1: explicit bindings always win and are never crowded out.
	for _, page := range wikiRows {
		_, byKey := targetPageKeys[canonicalWikiPageKey(page.PageKey)]
		_, byDoc := targetDocIDs[page.DocumentID]
		if !byKey && !byDoc {
			continue
		}
		label := strings.TrimSpace(page.Title)
		if label == "" {
			label = page.PageKey
		}
		appendPage(page, label)
	}

	// Phase 2: unambiguous exact normalized title or final slug segment only.
	if len(out) >= MaxPreBriefAttendeeContext || len(targetNames) == 0 {
		return out
	}
	normTitles := make([]string, len(wikiRows))
	finalSlugs := make([]string, len(wikiRows))
	for i, page := range wikiRows {
		normTitles[i] = normalizeAttendeeToken(page.Title)
		finalSlugs[i] = extractFinalWikiSlugToken(page.PageKey)
	}
	for _, name := range targetNames {
		if len(out) >= MaxPreBriefAttendeeContext {
			break
		}
		normName := normalizeAttendeeToken(name)
		if normName == "" {
			continue
		}
		matchIdx := -1
		matchCount := 0
		for i := range wikiRows {
			if (normTitles[i] != "" && normTitles[i] == normName) ||
				(finalSlugs[i] != "" && finalSlugs[i] == normName) {
				matchIdx = i
				matchCount++
			}
		}
		// Require a single unambiguous page when not explicitly bound.
		if matchCount == 1 {
			appendPage(wikiRows[matchIdx], name)
		}
	}
	return out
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

type idempotencyAcquisition struct {
	Replayed   bool
	Body       []byte
	Reserved   bool
	OwnerToken string
}

func (s *Service) preBriefIdemWaitTimeout() time.Duration {
	if s.idemWaitTimeout > 0 {
		return s.idemWaitTimeout
	}
	return defaultPreBriefIdemWaitTimeout
}

func (s *Service) preBriefIdemStaleTTL() time.Duration {
	if s.idemStaleTTL > 0 {
		return s.idemStaleTTL
	}
	return defaultPreBriefIdemStaleTTL
}

// acquireOrWaitIdempotency atomically reserves key with a unique ownership token
// before any external model call runs. Concurrent retries wait up to a bounded
// deadline (returning ErrIdempotencyInProgress rather than polling infinitely),
// while abandoned reservations older than preBriefIdemStaleTTL are atomically
// taken over via CAS without ever interrupting live owners.
func (s *Service) acquireOrWaitIdempotency(
	ctx context.Context,
	key idempotency.Key,
	reqHash []byte,
) (idempotencyAcquisition, error) {
	if key.Key == "" || s.pool == nil {
		return idempotencyAcquisition{}, nil
	}
	deadline := time.Now().Add(s.preBriefIdemWaitTimeout())
	staleTTLSecs := s.preBriefIdemStaleTTL().Seconds()
	pollDelay := idempotencyInitialPollWait
	for {
		var acq idempotencyAcquisition
		var inProgress bool
		err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			if lockErr := idempotency.Lock(ctx, tx, key); lockErr != nil {
				return lockErr
			}
			q := s.queries.WithTx(tx)
			row, lookErr := q.GetPreBriefCommandReplay(ctx, store.GetPreBriefCommandReplayParams{
				StaleTtlSecs: staleTTLSecs,
				Scope:        key.Scope,
				Operation:    key.Operation,
				Key:          key.Key,
			})
			if lookErr != nil && !errors.Is(lookErr, pgx.ErrNoRows) {
				return lookErr
			}
			if lookErr == nil {
				if !bytes.Equal(row.RequestHash, reqHash) {
					return ErrIdempotencyConflict
				}
				if row.State == "completed" && len(row.ResponseBody) > 0 {
					acq = idempotencyAcquisition{Replayed: true, Body: row.ResponseBody}
					return nil
				}
				if row.State == "reserved" {
					if row.IsStale {
						ownerToken := idgen.New("mpb_res")
						changed, takeErr := q.TakeOverStalePreBriefCommandReplay(ctx, store.TakeOverStalePreBriefCommandReplayParams{
							NewOwnerToken:      ownerToken,
							Scope:              key.Scope,
							Operation:          key.Operation,
							Key:                key.Key,
							ExpectedOwnerToken: row.ResourceID,
							ExpectedCreatedAt:  row.CreatedAt,
						})
						if takeErr != nil {
							return fmt.Errorf("take over stale pre-brief reservation: %w", takeErr)
						}
						if changed == 1 {
							acq = idempotencyAcquisition{Reserved: true, OwnerToken: ownerToken}
							return nil
						}
					}
					inProgress = true
					return nil
				}
			}
			ownerToken := idgen.New("mpb_res")
			if resErr := idempotency.Reserve(ctx, tx, key, reqHash, idempotency.Record{
				ResourceID: ownerToken,
				Status:     http.StatusAccepted,
			}); resErr != nil {
				return fmt.Errorf("reserve idempotency key: %w", resErr)
			}
			acq = idempotencyAcquisition{Reserved: true, OwnerToken: ownerToken}
			return nil
		})
		if err != nil {
			return idempotencyAcquisition{}, err
		}
		if !inProgress {
			return acq, nil
		}
		if s.idemWaitHook != nil {
			s.idemWaitHook()
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return idempotencyAcquisition{}, ErrIdempotencyInProgress
		}
		waitFor := min(pollDelay, remaining)
		timer := time.NewTimer(waitFor)
		select {
		case <-ctx.Done():
			timer.Stop()
			return idempotencyAcquisition{}, ctx.Err()
		case <-timer.C:
		}
		if pollDelay < idempotencyMaxPollWait {
			pollDelay = min(pollDelay*2, idempotencyMaxPollWait)
		}
	}
}

func (s *Service) completeIdempotencyDetached(
	parent context.Context,
	key idempotency.Key,
	ownerToken string,
	rec idempotency.Record,
) error {
	if key.Key == "" || s.pool == nil {
		return nil
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), idempotencyDetachedTimeout)
	defer cancel()
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := idempotency.Lock(ctx, tx, key); err != nil {
			return err
		}
		changed, err := s.queries.WithTx(tx).CompleteOwnedPreBriefCommandReplay(ctx, store.CompleteOwnedPreBriefCommandReplayParams{
			BriefID:        rec.ResourceID,
			ResponseStatus: int32(rec.Status),
			ResponseBody:   rec.Body,
			Scope:          key.Scope,
			Operation:      key.Operation,
			Key:            key.Key,
			OwnerToken:     ownerToken,
		})
		if err != nil {
			return err
		}
		if changed != 1 {
			return ErrIdempotencyInProgress
		}
		return nil
	})
}

func (s *Service) releaseIdempotencyReservationDetached(parent context.Context, key idempotency.Key, ownerToken string) {
	if key.Key == "" || s.pool == nil || ownerToken == "" {
		return
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), idempotencyDetachedTimeout)
	defer cancel()
	_ = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := idempotency.Lock(ctx, tx, key); err != nil {
			return err
		}
		_, err := s.queries.WithTx(tx).DeleteOwnedReservedPreBriefCommandReplay(ctx, store.DeleteOwnedReservedPreBriefCommandReplayParams{
			Scope:      key.Scope,
			Operation:  key.Operation,
			Key:        key.Key,
			OwnerToken: ownerToken,
		})
		return err
	})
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

func clipMeetingRunes(text string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(text) <= limit {
		return text
	}
	runes := []rune(text)
	return string(runes[:limit])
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

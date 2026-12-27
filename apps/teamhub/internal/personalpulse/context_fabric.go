package personalpulse

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	maxUserProfileRunes     = 600
	maxCompiledMemoryRunes  = 800
	maxWikiDigestRunes      = 520
	maxMemoDigestRunes      = 600
	maxConversationRunes    = 420
	maxCurationPromptRunes  = 400
	defaultMorningLocalHour = 7
)

var wikiLinkRe = regexp.MustCompile(`\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]`)

// CompiledMemoryDigest holds structured fields extracted from already-compiled
// Daily and Weekly Memory reports so Pulse does not regex raw logs.
type CompiledMemoryDigest struct {
	TomorrowFocus   []string
	UnresolvedItems []string
	ResolvedItems   []string
	Patterns        []string
	WeeklySummary   []string
	SourceRefs      []EvidenceItem
}

// WikiContextPage holds a multi-paragraph Personal Wiki page digest with its
// explicit [[wikilink]] and RRF/inferred-edge connections.
type WikiContextPage struct {
	PageKey      string
	Directory    string
	DocumentID   string
	Title        string
	Digest       string
	UpdatedAt    time.Time
	LinkedPages  []string
	InferredRefs []string
}

// TrackingCommitment models one real commitment from memory_index.tracking_items.
type TrackingCommitment struct {
	ID        string
	Kind      string
	Content   string
	DueAt     *time.Time
	DueText   string
	SourceRef string
	Status    string
	UpdatedAt time.Time
}

// MeetingContextItem pairs a finalized meeting with the owner's strictly
// private meeting_memos markdown and meeting_speaker_bindings ("is_self" + contacts).
type MeetingContextItem struct {
	CaptureID       string
	RoomID          string
	Title           string
	CreatedAt       time.Time
	QuickNotes      parsedMeetingNotes
	PrivateMemo     string
	SelfSpeakerName string
	SelfCommitments []string
	ContactAnchors  []string
	AttendeeNames   []string
	MemoUpdatedAt   *time.Time
}

// ConversationThreadDigest groups bidirectional messages (owner + peer/agent)
// inside one active Room so Pulse reads full context instead of owner-only line 1.
type ConversationThreadDigest struct {
	RoomID       string
	RoomName     string
	LatestAt     time.Time
	LatestMsgID  string
	Digest       string
	Participants []string
	HasOwnerTurn bool
}

// SuppressionEntry mirrors one row of public.personal_pulse_suppressions.
type SuppressionEntry struct {
	TopicKey        string
	EntityAnchors   []string
	Reason          string
	ExposureCount   int
	SuppressedUntil time.Time
}

// ContextFabric is the Layer 1 unified, tenant+owner-isolated context packet
// powering Moments, Ideas, Goals, and Async LLM Synthesis.
type ContextFabric struct {
	TenantID         string
	OwnerActorID     string
	OwnerDisplayName string
	AccountLanguage  string
	Locale           Locale
	UserProfileCard  string

	Curation        Curation
	RuleBook        proactive.RuleBook
	Suppressions    []SuppressionEntry
	ActionHomeMutes []ActionHomeMute

	CompiledMemory CompiledMemoryDigest
	WikiPages      []WikiContextPage
	WikiRRFHits    map[string][]string // query/anchor -> related wiki page keys
	TrackingItems  []TrackingCommitment
	Meetings       []MeetingContextItem
	Conversations  []ConversationThreadDigest

	Goals         []Goal
	Ideas         []Idea
	WorkItems     []store.ListRecentOwnerWorkItemsForPulseRow
	PocketNotes   []store.ListPocketNotesInDateRangeRow
	WikiProposals []store.ListPendingOwnerWikiProposalsForPulseRow
	Documents     []store.ListRecentOwnerDocumentsForPulseRow
	RoutineRuns   []store.ListRecentOwnerRoutineRunsForPulseRow
	Undercurrents []store.LifeUndercurrentExperiment
	FeedbackByKey map[string]store.ListPersonalMomentFeedbackByOwnerRow

	ScannedSources []string
}

func defaultCuration() Curation {
	return Curation{
		FocusPrompt:        "",
		MutedTopics:        []string{},
		AutoNightlyEnabled: true,
		LocalMorningHour:   defaultMorningLocalHour,
		Timezone:           "UTC",
	}
}

func curationFromRow(row store.PersonalPulseCuration) Curation {
	muted := []string{}
	_ = json.Unmarshal(row.MutedTopics, &muted)
	if muted == nil {
		muted = []string{}
	}
	ts := row.UpdatedAt.Time.UTC()
	tz := strings.TrimSpace(row.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	return Curation{
		FocusPrompt:        row.FocusPrompt,
		MutedTopics:        muted,
		AutoNightlyEnabled: row.AutoNightlyEnabled,
		LocalMorningHour:   int(row.LocalMorningHour),
		Timezone:           tz,
		UpdatedAt:          &ts,
	}
}

func suppressionFromRow(row store.PersonalPulseSuppression) SuppressionEntry {
	var anchors []string
	_ = json.Unmarshal(row.EntityAnchors, &anchors)
	return SuppressionEntry{
		TopicKey:        row.TopicKey,
		EntityAnchors:   anchors,
		Reason:          row.Reason,
		ExposureCount:   int(row.ExposureCount),
		SuppressedUntil: row.SuppressedUntil.Time.UTC(),
	}
}

// loadContextFabric gathers all 5 Layer 1 data foundations plus live workspace
// sources strictly scoped to (tenantID, ownerActorID) under bounded token budgets.
func (s *Service) loadContextFabric(
	ctx context.Context,
	tenantID, ownerActorID string,
	explicitLocale, acceptLanguage string,
	refDay, refDayEndUTC, now time.Time,
) (*ContextFabric, error) {
	fabric := &ContextFabric{
		TenantID:      tenantID,
		OwnerActorID:  ownerActorID,
		Curation:      defaultCuration(),
		WikiRRFHits:   make(map[string][]string),
		FeedbackByKey: make(map[string]store.ListPersonalMomentFeedbackByOwnerRow),
	}
	if s.queries == nil {
		fabric.Locale = ResolveLocaleWithAccount(explicitLocale, "", acceptLanguage)
		return fabric, nil
	}

	sampleTexts := make([]string, 0, 32)
	addSample := func(text string) {
		if len(sampleTexts) < 32 && strings.TrimSpace(text) != "" {
			sampleTexts = append(sampleTexts, truncateRunes(text, 120))
		}
	}

	// Foundation 1: user_memory_revisions (memory.md) + accounts.generation_language.
	if profileRow, err := s.queries.GetOwnerPulseMemoryProfile(ctx, store.GetOwnerPulseMemoryProfileParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err == nil {
		fabric.OwnerDisplayName = strings.TrimSpace(profileRow.DisplayName)
		fabric.AccountLanguage = strings.TrimSpace(profileRow.GenerationLanguage)
		if cleaned, _ := lifealchemy.ScrubPermanent(extractMultiParagraphDigest(profileRow.MemoryMarkdown, 5, maxUserProfileRunes), maxUserProfileRunes); cleaned != "" {
			fabric.UserProfileCard = cleaned
			fabric.ScannedSources = append(fabric.ScannedSources, "user_memory")
			addSample(cleaned)
		}
	}

	// Curation preferences, suppressions, Proactive Rules, and ActionHome mutes.
	if curRow, err := s.queries.GetPersonalPulseCuration(ctx, store.GetPersonalPulseCurationParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err == nil {
		fabric.Curation = curationFromRow(curRow)
		addSample(fabric.Curation.FocusPrompt)
	}
	if supRows, err := s.queries.ListPersonalPulseSuppressionsByOwner(ctx, store.ListPersonalPulseSuppressionsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    200,
	}); err == nil {
		for _, row := range supRows {
			fabric.Suppressions = append(fabric.Suppressions, suppressionFromRow(row))
		}
	}
	if s.proactive != nil {
		if rb, err := s.proactive.Rules(ctx, proactive.Owner{TenantID: tenantID, ActorID: ownerActorID}); err == nil {
			fabric.RuleBook = rb
		}
	}
	if s.actionHomeMutes != nil {
		if mutes, err := s.actionHomeMutes.ListMutesForPulse(tenantID, ownerActorID); err == nil {
			fabric.ActionHomeMutes = mutes
		}
	}

	// Existing Pulse state: Goals, Ideas, Feedback, Work Items, Pocket Notes.
	goalRows, err := s.queries.ListPersonalGoalsByOwner(ctx, store.ListPersonalGoalsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxGoalsPerOwner,
	})
	if err != nil {
		return nil, err
	}
	rawGoals := make([]Goal, 0, len(goalRows))
	for _, row := range goalRows {
		g := goalFromRow(row)
		rawGoals = append(rawGoals, g)
		addSample(g.Title)
	}

	ideaRows, err := s.queries.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
		return nil, err
	}
	for _, row := range ideaRows {
		idea := ideaFromRow(row)
		fabric.Ideas = append(fabric.Ideas, idea)
		addSample(idea.Title)
	}

	if fbRows, fbErr := s.queries.ListPersonalMomentFeedbackByOwner(ctx, store.ListPersonalMomentFeedbackByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    160,
	}); fbErr == nil {
		for _, fb := range fbRows {
			fabric.FeedbackByKey[fb.MomentKey] = fb
		}
	}

	workItems, err := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    30,
	})
	if err != nil {
		return nil, err
	}
	fabric.WorkItems = workItems
	fabric.ScannedSources = append(fabric.ScannedSources, "work_items")
	for _, wi := range workItems {
		addSample(wi.Title)
	}

	notes, err := s.queries.ListPocketNotesInDateRange(ctx, store.ListPocketNotesInDateRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartDate:    toPGDate(refDay.AddDate(0, 0, -14)),
		EndDate:      toPGDate(refDay.AddDate(0, 0, 1)),
		LimitRows:    12,
	})
	if err != nil {
		return nil, err
	}
	fabric.PocketNotes = notes
	fabric.ScannedSources = append(fabric.ScannedSources, "pocket_notes")
	for _, n := range notes {
		addSample(n.Body)
	}

	// Foundation 2 + 3: Full-Directory Personal Wiki (all directories including
	// people/, contacts/, clients/, decisions/, daily/, weekly/) + Compiled Daily/Weekly Memory.
	wikiRows, wikiErr := s.queries.ListPublishedPersonalWikiAllDirsForPulse(ctx, store.ListPublishedPersonalWikiAllDirsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		RowLimit:     36,
	})
	if wikiErr == nil && len(wikiRows) > 0 {
		fabric.ScannedSources = append(fabric.ScannedSources, "personal_wiki")
		seenReportRefs := make(map[string]struct{})
		for _, wp := range wikiRows {
			pageKey := strings.TrimPrefix(strings.TrimSpace(wp.PageKey), "/")
			dir := wikiDirectoryPrefix(pageKey)
			if dir == "daily" || dir == "weekly" {
				if _, dup := seenReportRefs[pageKey]; !dup {
					seenReportRefs[pageKey] = struct{}{}
					mergeCompiledMemoryMarkdown(&fabric.CompiledMemory, dir, wp.DocumentTitle, wp.Content, wp.DocumentID, wp.UpdatedAt.Time.UTC().Format(dateLayout))
				}
			}
			ct, _ := lifealchemy.ScrubPermanent(wp.DocumentTitle, 110)
			if ct == "" {
				continue
			}
			digest, _ := lifealchemy.ScrubPermanent(extractMultiParagraphDigest(wp.Content, 4, maxWikiDigestRunes), maxWikiDigestRunes)
			links := extractWikiLinks(wp.Content)
			fabric.WikiPages = append(fabric.WikiPages, WikiContextPage{
				PageKey:     pageKey,
				Directory:   dir,
				DocumentID:  wp.DocumentID,
				Title:       ct,
				Digest:      digest,
				UpdatedAt:   wp.UpdatedAt.Time.UTC(),
				LinkedPages: links,
			})
			addSample(ct)
		}
	} else if wikiErr != nil && s.logger != nil {
		s.logger.Warn("personal pulse full-dir wiki scan skipped", "error", wikiErr)
	}

	// Read compiled Daily & Weekly Memory directly from Memory service when available.
	if s.memory != nil {
		for _, memKind := range []string{"daily", "weekly"} {
			k := memKind
			lim := 3
			page, memErr := s.memory.ListPersonalMemoryEntries(ctx, tenantID, ownerActorID, &k, nil, &lim)
			if memErr != nil {
				if s.logger != nil {
					s.logger.Warn("personal pulse compiled memory read skipped", "kind", memKind, "error", memErr)
				}
				continue
			}
			for _, entry := range page.Items {
				ed := entry.UpdatedAt.UTC().Format(dateLayout)
				if entry.Date != nil {
					ed = entry.Date.Time.Format(dateLayout)
				}
				mergeCompiledMemoryMarkdown(&fabric.CompiledMemory, memKind, entry.Title, entry.Content, entry.Id, ed)
				addSample(entry.Title)
			}
		}
	}
	if len(fabric.CompiledMemory.TomorrowFocus) > 0 || len(fabric.CompiledMemory.UnresolvedItems) > 0 ||
		len(fabric.CompiledMemory.ResolvedItems) > 0 || len(fabric.CompiledMemory.Patterns) > 0 ||
		len(fabric.CompiledMemory.WeeklySummary) > 0 {
		fabric.ScannedSources = append(fabric.ScannedSources, "compiled_memory")
	}

	// Foundation 4: Real Commitments from memory_index.tracking_items.
	if tiRows, tiErr := s.queries.ListOwnerTrackingItemsForPulse(ctx, store.ListOwnerTrackingItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		DoneSince:    toPGTimestamptz(now.AddDate(0, 0, -14)),
		LimitRows:    30,
	}); tiErr == nil {
		fabric.ScannedSources = append(fabric.ScannedSources, "tracking_items")
		for _, row := range tiRows {
			content, _ := lifealchemy.ScrubPermanent(row.Content, 200)
			if content == "" {
				continue
			}
			var dueAt *time.Time
			if row.DueAt.Valid {
				ts := row.DueAt.Time.UTC()
				dueAt = &ts
			}
			fabric.TrackingItems = append(fabric.TrackingItems, TrackingCommitment{
				ID:        row.ID,
				Kind:      row.Kind,
				Content:   content,
				DueAt:     dueAt,
				DueText:   strings.TrimSpace(row.DueText),
				SourceRef: strings.TrimSpace(row.SourceRef),
				Status:    row.Status,
				UpdatedAt: row.UpdatedAt.Time.UTC(),
			})
			addSample(content)
		}
	} else if s.logger != nil {
		s.logger.Warn("personal pulse tracking_items scan skipped", "error", tiErr)
	}

	// Foundation 5A: Finalized Meetings + Anarlog Wave 1 owner-private meeting_memos + speaker_bindings.
	meetings, err := s.queries.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(refDayEndUTC.AddDate(0, 0, -21)),
		EndAt:        toPGTimestamptz(refDayEndUTC),
		LimitRows:    10,
	})
	if err != nil {
		return nil, err
	}
	fabric.ScannedSources = append(fabric.ScannedSources, "meetings")
	captureIDs := make([]string, 0, len(meetings))
	for _, m := range meetings {
		captureIDs = append(captureIDs, m.ID)
	}
	memosByCapture := make(map[string]store.ListPulseOwnerMeetingMemosRow)
	speakersByCapture := make(map[string][]store.ListPulseOwnerMeetingSpeakerBindingsRow)
	if len(captureIDs) > 0 {
		if memoRows, mErr := s.queries.ListPulseOwnerMeetingMemos(ctx, store.ListPulseOwnerMeetingMemosParams{
			TenantID:          tenantID,
			OwnerActorID:      ownerActorID,
			CaptureSessionIds: captureIDs,
		}); mErr == nil {
			for _, mr := range memoRows {
				memosByCapture[mr.CaptureSessionID] = mr
			}
			if len(memoRows) > 0 {
				fabric.ScannedSources = append(fabric.ScannedSources, "meeting_memos")
			}
		} else if s.logger != nil {
			s.logger.Warn("personal pulse meeting_memos scan skipped", "error", mErr)
		}
		if spRows, spErr := s.queries.ListPulseOwnerMeetingSpeakerBindings(ctx, store.ListPulseOwnerMeetingSpeakerBindingsParams{
			TenantID:          tenantID,
			OwnerActorID:      ownerActorID,
			CaptureSessionIds: captureIDs,
		}); spErr == nil {
			for _, sr := range spRows {
				speakersByCapture[sr.CaptureSessionID] = append(speakersByCapture[sr.CaptureSessionID], sr)
			}
		}
	}
	for _, m := range meetings {
		parsed := parseMeetingQuickNotes(m.QuickNotes)
		titleClean, _ := lifealchemy.ScrubPermanent(firstNonEmpty(m.Title, parsed.Title), 120)
		item := MeetingContextItem{
			CaptureID:  m.ID,
			RoomID:     m.RoomID,
			Title:      titleClean,
			CreatedAt:  m.CreatedAt.Time.UTC(),
			QuickNotes: parsed,
		}
		if memoRow, ok := memosByCapture[m.ID]; ok {
			memoDigest, _ := lifealchemy.ScrubPermanent(extractMultiParagraphDigest(memoRow.MemoMarkdown, 4, maxMemoDigestRunes), maxMemoDigestRunes)
			item.PrivateMemo = memoDigest
			ts := memoRow.UpdatedAt.Time.UTC()
			item.MemoUpdatedAt = &ts
			addSample(memoDigest)
		}
		for _, sp := range speakersByCapture[m.ID] {
			name := strings.TrimSpace(sp.DisplayName)
			if name != "" {
				item.AttendeeNames = append(item.AttendeeNames, name)
			}
			if sp.IsSelf {
				item.SelfSpeakerName = name
			}
			if sp.WikiContactID != "" {
				item.ContactAnchors = append(item.ContactAnchors, "contact:"+strings.ToLower(sp.WikiContactID))
			}
			if sp.ContactDocumentID != "" {
				item.ContactAnchors = append(item.ContactAnchors, "wiki:"+sp.ContactDocumentID)
			}
			if name != "" && !sp.IsSelf {
				item.ContactAnchors = append(item.ContactAnchors, "person:"+strings.ToLower(name))
			}
		}
		item.SelfCommitments = extractSelfCommitments(parsed, item.PrivateMemo, item.SelfSpeakerName, fabric.OwnerDisplayName)
		fabric.Meetings = append(fabric.Meetings, item)
		addSample(titleClean)
	}

	// Foundation 5B: Bidirectional Room Conversations (owner + peer/agent context).
	if biMsgs, chatErr := s.queries.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(refDayEndUTC.AddDate(0, 0, -14)),
		EndAt:        toPGTimestamptz(refDayEndUTC),
		LimitRows:    40,
	}); chatErr == nil {
		fabric.ScannedSources = append(fabric.ScannedSources, "conversations")
		fabric.Conversations = groupBidirectionalConversations(biMsgs, ownerActorID)
		for _, conv := range fabric.Conversations {
			addSample(conv.Digest)
		}
	} else if s.logger != nil {
		s.logger.Warn("personal pulse bidirectional conversations scan skipped", "error", chatErr)
	}

	// Supporting workspace sources: Wiki Proposals, Documents, Automations, Life Undercurrents.
	if props, propErr := s.queries.ListPendingOwnerWikiProposalsForPulse(ctx, store.ListPendingOwnerWikiProposalsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    10,
	}); propErr == nil {
		fabric.WikiProposals = props
		fabric.ScannedSources = append(fabric.ScannedSources, "wiki_proposals")
		for _, p := range props {
			addSample(p.Title)
		}
	}
	if docs, docErr := s.queries.ListRecentOwnerDocumentsForPulse(ctx, store.ListRecentOwnerDocumentsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(refDayEndUTC.AddDate(0, 0, -21)),
		EndAt:        toPGTimestamptz(refDayEndUTC),
		LimitRows:    12,
	}); docErr == nil {
		fabric.Documents = docs
		fabric.ScannedSources = append(fabric.ScannedSources, "documents")
		for _, d := range docs {
			addSample(d.Title)
		}
	}
	if runs, runErr := s.queries.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(refDayEndUTC.AddDate(0, 0, -14)),
		EndAt:        toPGTimestamptz(refDayEndUTC),
		LimitRows:    12,
	}); runErr == nil {
		fabric.RoutineRuns = runs
		fabric.ScannedSources = append(fabric.ScannedSources, "automations")
	}
	if ucs, ucErr := s.queries.ListLifeUndercurrentsByOwner(ctx, store.ListLifeUndercurrentsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    6,
	}); ucErr == nil {
		fabric.Undercurrents = ucs
		fabric.ScannedSources = append(fabric.ScannedSources, "life_undercurrents")
	}

	// Resolve authoritative locale with accounts.generation_language precedence.
	fabric.Locale = ResolveLocaleWithAccount(explicitLocale, fabric.AccountLanguage, acceptLanguage, sampleTexts...)

	// Hydrate Goals in resolved locale.
	hydratedGoals, err := s.hydrateGoals(ctx, s.queries, tenantID, rawGoals, now, fabric.Locale)
	if err != nil {
		return nil, err
	}
	fabric.Goals = hydratedGoals

	// Enrich Personal Wiki with RRF hybrid search & inferred related edges when Memory client supports it.
	s.enrichWikiWithSemanticGraph(ctx, fabric)

	return fabric, nil
}

// enrichWikiWithSemanticGraph wires SearchPersonalWiki (RRF hybrid search) and
// GetRelatedPersonalWikiPages (graph inferred edges) into the ContextFabric.
func (s *Service) enrichWikiWithSemanticGraph(ctx context.Context, fabric *ContextFabric) {
	if s.memory == nil || fabric == nil {
		return
	}
	// 1. Run RRF search for top focus queries (curation focus, active goals, open commitments).
	if searcher, ok := s.memory.(WikiSearchReader); ok {
		queries := make([]string, 0, 3)
		if fp := strings.TrimSpace(fabric.Curation.FocusPrompt); fp != "" {
			queries = append(queries, truncateRunes(fp, 120))
		}
		for _, g := range fabric.Goals {
			if g.Status == "active" && len(queries) < 3 {
				queries = append(queries, truncateRunes(g.Title, 100))
			}
		}
		for _, ti := range fabric.TrackingItems {
			if ti.Status == "open" && len(queries) < 3 {
				queries = append(queries, truncateRunes(ti.Content, 100))
			}
		}
		lim := 5
		for _, q := range queries {
			res, err := searcher.SearchPersonalWiki(ctx, fabric.TenantID, fabric.OwnerActorID, q, nil, &lim)
			if err != nil {
				continue
			}
			keys := make([]string, 0, len(res.Items))
			for _, hit := range res.Items {
				pk := normalizeWikiPageKey(hit.PageKey)
				if pk != "" {
					keys = append(keys, pk)
				}
			}
			if len(keys) > 0 {
				fabric.WikiRRFHits[q] = keys
			}
		}
	}

	// 2. Fetch related Wiki pages (graph inferred edges) for top recent Wiki pages.
	if relatedReader, ok := s.memory.(WikiRelatedReader); ok {
		lim := 4
		for i := 0; i < len(fabric.WikiPages) && i < 3; i++ {
			docID := fabric.WikiPages[i].DocumentID
			pk := fabric.WikiPages[i].PageKey
			if docID == "" && pk == "" {
				continue
			}
			var docPtr, pkPtr *string
			if docID != "" {
				docPtr = &docID
			}
			if pk != "" {
				pkPtr = &pk
			}
			res, err := relatedReader.GetRelatedPersonalWikiPages(ctx, fabric.TenantID, fabric.OwnerActorID, docPtr, pkPtr, nil, &lim)
			if err != nil {
				continue
			}
			for _, rel := range res.Items {
				ref := normalizeWikiPageKey(rel.PageKey)
				if ref == "" && rel.DocumentId != nil {
					ref = *rel.DocumentId
				}
				if ref != "" && ref != normalizeWikiPageKey(pk) {
					fabric.WikiPages[i].InferredRefs = appendUniqueString(fabric.WikiPages[i].InferredRefs, ref, 8)
				}
			}
		}
	}
}

// extractMultiParagraphDigest extracts up to maxParagraphs non-boilerplate
// paragraphs capped at maxRunes, replacing shallow line-1 truncation across
// Wiki pages, documents, meeting memos, and user memory.
func extractMultiParagraphDigest(body string, maxParagraphs, maxRunes int) string {
	if maxParagraphs <= 0 || maxRunes <= 0 || strings.TrimSpace(body) == "" {
		return ""
	}
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	inFrontmatter := false
	inCode := false
	paragraphs := make([]string, 0, maxParagraphs)
	var cur []string

	flush := func() {
		if len(cur) == 0 {
			return
		}
		joined := strings.TrimSpace(strings.Join(cur, " "))
		cur = cur[:0]
		if joined == "" || effectiveTextLength(joined) < 8 {
			return
		}
		paragraphs = append(paragraphs, joined)
	}

	for idx, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if idx == 0 && trimmed == "---" {
			inFrontmatter = true
			continue
		}
		if inFrontmatter {
			if trimmed == "---" {
				inFrontmatter = false
			}
			continue
		}
		if strings.HasPrefix(trimmed, "```") {
			inCode = !inCode
			continue
		}
		if inCode {
			continue
		}
		if trimmed == "" || trimmed == "---" || trimmed == "***" {
			flush()
			if len(paragraphs) >= maxParagraphs {
				break
			}
			continue
		}
		if strings.HasPrefix(trimmed, "#") {
			flush()
			if len(paragraphs) >= maxParagraphs {
				break
			}
			heading := strings.TrimSpace(strings.TrimLeft(trimmed, "# "))
			if heading != "" && !dateOnlyHeadingRe.MatchString(heading) && effectiveTextLength(heading) >= 6 {
				cur = append(cur, heading+":")
			}
			continue
		}
		cleaned := strings.TrimSpace(strings.TrimLeft(trimmed, "-*•> "))
		cleaned = strings.TrimSpace(markdownCheckboxRe.ReplaceAllString(cleaned, ""))
		if cleaned == "" || bareURLRe.MatchString(cleaned) {
			continue
		}
		cur = append(cur, cleaned)
		if len(cur) >= 4 {
			flush()
			if len(paragraphs) >= maxParagraphs {
				break
			}
		}
	}
	if len(paragraphs) < maxParagraphs {
		flush()
	}
	return truncateRunes(strings.Join(paragraphs, "\n"), maxRunes)
}

// mergeCompiledMemoryMarkdown parses structured sections generated by
// apps/node-services/src/memory/daily-report.ts and weekly-report.ts.
func mergeCompiledMemoryMarkdown(digest *CompiledMemoryDigest, kind, title, content, refID, dateStr string) {
	if digest == nil || strings.TrimSpace(content) == "" {
		return
	}
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	inFrontmatter := false
	section := ""
	addedAny := false

	for idx, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if idx == 0 && trimmed == "---" {
			inFrontmatter = true
			continue
		}
		if inFrontmatter {
			if trimmed == "---" {
				inFrontmatter = false
			}
			continue
		}
		if strings.HasPrefix(trimmed, "## ") {
			section = strings.ToLower(strings.TrimSpace(trimmed[3:]))
			continue
		}
		if section == "" || section == "sources" || !strings.HasPrefix(trimmed, "- ") {
			continue
		}
		item := strings.TrimSpace(trimmed[2:])
		if item == "" || strings.EqualFold(item, "none observed.") {
			continue
		}
		item = strings.TrimPrefix(item, "Suggested focus:")
		item = strings.TrimSpace(item)
		scrubbed, _ := lifealchemy.ScrubPermanent(item, 220)
		if scrubbed == "" {
			continue
		}
		switch section {
		case "tomorrow focus":
			digest.TomorrowFocus = appendUniqueString(digest.TomorrowFocus, scrubbed, 6)
			addedAny = true
		case "unresolved items", "open works", "ongoing works":
			digest.UnresolvedItems = appendUniqueString(digest.UnresolvedItems, scrubbed, 8)
			addedAny = true
		case "resolved items", "closed works":
			digest.ResolvedItems = appendUniqueString(digest.ResolvedItems, scrubbed, 16)
			addedAny = true
		case "pattern", "patterns":
			digest.Patterns = appendUniqueString(digest.Patterns, scrubbed, 6)
			addedAny = true
		case "big change", "changes compared to yesterday":
			if kind == "weekly" {
				digest.WeeklySummary = appendUniqueString(digest.WeeklySummary, scrubbed, 6)
				addedAny = true
			}
		}
	}
	if addedAny {
		label, _ := lifealchemy.ScrubPermanent(firstNonEmpty(title, strings.ToUpper(kind)+" Memory"), 90)
		digest.SourceRefs = append(digest.SourceRefs, EvidenceItem{
			Label: label,
			Kind:  "compiled_memory",
			Ref:   refID,
			Date:  dateStr,
		})
	}
}

func extractWikiLinks(content string) []string {
	matches := wikiLinkRe.FindAllStringSubmatch(content, 16)
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		norm := normalizeWikiPageKey(m[1])
		if norm != "" {
			out = appendUniqueString(out, norm, 12)
		}
	}
	return out
}

func normalizeWikiPageKey(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "/")
	s = strings.TrimSuffix(s, ".md")
	s = strings.TrimSuffix(s, "/index")
	return s
}

func wikiDirectoryPrefix(pageKey string) string {
	norm := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(pageKey), "/"))
	if idx := strings.IndexByte(norm, '/'); idx > 0 {
		return norm[:idx]
	}
	return "root"
}

// extractSelfCommitments finds action items and private memo lines belonging to
// the owner ("things I personally committed to") using is_self speaker bindings.
func extractSelfCommitments(notes parsedMeetingNotes, privateMemo, selfSpeakerName, ownerDisplayName string) []string {
	selfNames := make([]string, 0, 2)
	if s := strings.ToLower(strings.TrimSpace(selfSpeakerName)); s != "" {
		selfNames = append(selfNames, s)
	}
	if o := strings.ToLower(strings.TrimSpace(ownerDisplayName)); o != "" && o != strings.ToLower(strings.TrimSpace(selfSpeakerName)) {
		selfNames = append(selfNames, o)
	}
	matchesSelf := func(line string) bool {
		lower := strings.ToLower(line)
		for _, name := range selfNames {
			if name != "" && strings.Contains(lower, name) {
				return true
			}
		}
		return false
	}
	out := make([]string, 0, 6)
	for _, act := range notes.ActionItems {
		clean, _ := lifealchemy.ScrubPermanent(act, 180)
		if clean == "" {
			continue
		}
		if len(selfNames) == 0 || matchesSelf(clean) {
			out = appendUniqueString(out, clean, 6)
		}
	}
	if strings.TrimSpace(privateMemo) != "" {
		for _, line := range extractMeaningfulPocketThoughts(privateMemo, 4) {
			clean, _ := lifealchemy.ScrubPermanent(line, 180)
			if clean != "" {
				out = appendUniqueString(out, clean, 6)
			}
		}
	}
	return out
}

func groupBidirectionalConversations(rows []store.ListRecentBidirectionalConversationsForPulseRow, ownerActorID string) []ConversationThreadDigest {
	type roomBucket struct {
		roomID       string
		roomName     string
		latestAt     time.Time
		latestMsgID  string
		lines        []string
		participants []string
		hasOwner     bool
	}
	buckets := make(map[string]*roomBucket)
	order := make([]string, 0, 8)
	for _, row := range rows {
		thoughts := extractConversationThoughts(row.Body, 2)
		if len(thoughts) == 0 {
			continue
		}
		b, ok := buckets[row.RoomID]
		if !ok {
			if len(order) >= 8 {
				continue
			}
			b = &roomBucket{
				roomID:      row.RoomID,
				roomName:    strings.TrimSpace(row.RoomName),
				latestAt:    row.CreatedAt.Time.UTC(),
				latestMsgID: row.ID,
			}
			buckets[row.RoomID] = b
			order = append(order, row.RoomID)
		}
		if row.AuthorActorID == ownerActorID {
			b.hasOwner = true
		}
		authorName := strings.TrimSpace(row.AuthorDisplayName)
		if authorName != "" {
			b.participants = appendUniqueString(b.participants, authorName, 6)
		}
		if len(b.lines) < 4 {
			snippet, _ := lifealchemy.ScrubPermanent(strings.Join(thoughts, " "), 160)
			if snippet != "" {
				if authorName != "" {
					b.lines = append(b.lines, fmt.Sprintf("%s: %s", authorName, snippet))
				} else {
					b.lines = append(b.lines, snippet)
				}
			}
		}
	}
	out := make([]ConversationThreadDigest, 0, len(order))
	for _, roomID := range order {
		b := buckets[roomID]
		if len(b.lines) == 0 {
			continue
		}
		// Reverse collected newest-first turns into chronological reading order.
		chron := make([]string, len(b.lines))
		for i := range b.lines {
			chron[len(b.lines)-1-i] = b.lines[i]
		}
		out = append(out, ConversationThreadDigest{
			RoomID:       b.roomID,
			RoomName:     b.roomName,
			LatestAt:     b.latestAt,
			LatestMsgID:  b.latestMsgID,
			Digest:       truncateRunes(strings.Join(chron, "\n"), maxConversationRunes),
			Participants: b.participants,
			HasOwnerTurn: b.hasOwner,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].LatestAt.After(out[j].LatestAt)
	})
	return out
}

func appendUniqueString(list []string, value string, maxLen int) []string {
	v := strings.TrimSpace(value)
	if v == "" {
		return list
	}
	for _, existing := range list {
		if existing == v {
			return list
		}
	}
	if maxLen > 0 && len(list) >= maxLen {
		return list
	}
	return append(list, v)
}

package agentruntimestate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxForgetFactRunes   = 500
	maxForgetReasonRunes = 240
)

var (
	fenceOpenRegex    = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})(.*)$")
	fenceCloseRegex   = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})[ \t]*$")
	docTitleRegex     = regexp.MustCompile(`^# +\S`)
	bulletLeadRegex   = regexp.MustCompile(`^[-*•]\s+`)
	isoDateLeadRegex  = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}\s+`)
	fromSuffixRegex   = regexp.MustCompile(`(?i)\s*·\s*from:\s*.*$`)
	bracketDateSuffix = regexp.MustCompile(`\s*\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*$`)
)

// ForgetMemoryInput describes an audited, atomic cross-layer memory forget
// operation spanning L1 User Memory, L2 Agent working memory (+ 14-day
// anti-resurrection ledger), and L3/L4 Personal Knowledge.
type ForgetMemoryInput struct {
	TenantID            string
	OwnerActorID        string
	CallerActorID       string
	DefaultAgentActorID string
	Fact                string
	Scope               httpapi.MemoryForgetScope
	TargetAgentID       string
	Reason              string
}

type userMemoryEntryRecord struct {
	Text string `json:"text"`
	Date string `json:"date"`
}

type userMemorySectionSpec struct {
	key   string
	title string
}

var canonicalUserMemorySections = []userMemorySectionSpec{
	{key: "profile", title: "Profile"},
	{key: "career", title: "Career"},
	{key: "interests", title: "Interests"},
	{key: "communication_and_working_style", title: "Communication & Working Style"},
	{key: "milestones", title: "Milestones"},
}

// ForgetTenantMemory resolves the authenticated Human in tenantID and executes
// an atomic cross-layer forget across the requested memory scope.
func (s *Service) ForgetTenantMemory(
	ctx context.Context,
	accountID, tenantID string,
	req httpapi.ForgetMemoryRequest,
) (httpapi.ForgetMemoryResponse, error) {
	human, err := store.New(s.pool).GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: optionalText(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ForgetMemoryResponse{}, ErrNotFound
	}
	if err != nil {
		return httpapi.ForgetMemoryResponse{}, err
	}
	scope := httpapi.MemoryForgetScopeAll
	if req.Scope != nil {
		scope = *req.Scope
	}
	targetAgentID := ""
	if req.AgentId != nil {
		targetAgentID = strings.TrimSpace(*req.AgentId)
	}
	reason := ""
	if req.Reason != nil {
		reason = strings.TrimSpace(*req.Reason)
	}
	return s.ForgetMemory(ctx, ForgetMemoryInput{
		TenantID:      tenantID,
		OwnerActorID:  human.ID,
		CallerActorID: human.ID,
		Fact:          req.Fact,
		Scope:         scope,
		TargetAgentID: targetAgentID,
		Reason:        reason,
	})
}

// ForgetMemory atomically removes matching entries across L1 user_memory_revisions,
// L2 agent_memories (recording explicit forget revisions and 14-day
// anti-resurrection fingerprints), and L3/L4 session_facts, tracking_items, and
// Wiki exclusions inside a single PostgreSQL transaction.
func (s *Service) ForgetMemory(
	ctx context.Context,
	input ForgetMemoryInput,
) (httpapi.ForgetMemoryResponse, error) {
	fact := strings.TrimSpace(input.Fact)
	if fact == "" || !utf8.ValidString(fact) || strings.ContainsRune(fact, '\x00') || utf8.RuneCountInString(fact) > maxForgetFactRunes {
		return httpapi.ForgetMemoryResponse{}, ErrInvalid
	}
	if strings.TrimSpace(input.TenantID) == "" || strings.TrimSpace(input.OwnerActorID) == "" ||
		strings.ContainsRune(input.TenantID, '\x00') || strings.ContainsRune(input.OwnerActorID, '\x00') {
		return httpapi.ForgetMemoryResponse{}, ErrInvalid
	}
	scope := input.Scope
	if scope == "" {
		scope = httpapi.MemoryForgetScopeAll
	}
	if !scope.Valid() {
		return httpapi.ForgetMemoryResponse{}, ErrInvalid
	}
	reason := strings.TrimSpace(input.Reason)
	if !utf8.ValidString(reason) || strings.ContainsRune(reason, '\x00') || utf8.RuneCountInString(reason) > maxForgetReasonRunes {
		return httpapi.ForgetMemoryResponse{}, ErrInvalid
	}
	targetAgentID := strings.TrimSpace(input.TargetAgentID)
	if !utf8.ValidString(targetAgentID) || strings.ContainsRune(targetAgentID, '\x00') {
		return httpapi.ForgetMemoryResponse{}, ErrInvalid
	}
	callerActorID := strings.TrimSpace(input.CallerActorID)
	if callerActorID == "" {
		callerActorID = input.OwnerActorID
	}
	if !utf8.ValidString(callerActorID) || strings.ContainsRune(callerActorID, '\x00') {
		return httpapi.ForgetMemoryResponse{}, ErrInvalid
	}

	return executeTx(ctx, s, func(ctx context.Context, tx pgx.Tx, queries *store.Queries) (httpapi.ForgetMemoryResponse, error) {
		resp := httpapi.ForgetMemoryResponse{
			Fact:  fact,
			Scope: scope,
			UserMemory: httpapi.ForgetUserMemorySummary{
				Updated:        false,
				RemovedCount:   0,
				RemovedEntries: []httpapi.ForgottenUserMemoryEntry{},
			},
			AgentMemory: httpapi.ForgetAgentMemorySummary{
				AgentsUpdated:   0,
				RemovedCount:    0,
				RetiredRecorded: 0,
				Agents:          []httpapi.ForgottenAgentMemoryItem{},
			},
			Knowledge: httpapi.ForgetKnowledgeMemorySummary{
				SessionFactsRemoved:  0,
				TrackingItemsRemoved: 0,
				WikiPagesExcluded:    []string{},
			},
			TotalAffected: 0,
		}

		now := time.Now().UTC()

		// L1: User Memory (user_memory_revisions).
		if scope == httpapi.MemoryForgetScopeAll || scope == httpapi.MemoryForgetScopeUser {
			summary, err := forgetUserMemoryTx(ctx, tx, input.TenantID, input.OwnerActorID, fact, reason)
			if err != nil {
				return httpapi.ForgetMemoryResponse{}, err
			}
			resp.UserMemory = summary
		}

		// L2: Agent working memory (agent_memories + explicit forget revision + 14-day anti-resurrection).
		if scope == httpapi.MemoryForgetScopeAll || scope == httpapi.MemoryForgetScopeAgent {
			summary, err := forgetAgentMemoriesTx(
				ctx,
				tx,
				queries,
				input.TenantID,
				input.OwnerActorID,
				callerActorID,
				input.DefaultAgentActorID,
				targetAgentID,
				scope,
				fact,
				reason,
				now,
			)
			if err != nil {
				return httpapi.ForgetMemoryResponse{}, err
			}
			resp.AgentMemory = summary
		}

		// L3/L4: Personal Knowledge (session_facts, tracking_items, wiki_page_display_states & annotations).
		if scope == httpapi.MemoryForgetScopeAll || scope == httpapi.MemoryForgetScopeKnowledge {
			summary, err := forgetKnowledgeTx(ctx, tx, queries, input.TenantID, input.OwnerActorID, callerActorID, fact)
			if err != nil {
				return httpapi.ForgetMemoryResponse{}, err
			}
			resp.Knowledge = summary
		}

		resp.TotalAffected = resp.UserMemory.RemovedCount +
			resp.AgentMemory.RemovedCount +
			resp.Knowledge.SessionFactsRemoved +
			resp.Knowledge.TrackingItemsRemoved +
			len(resp.Knowledge.WikiPagesExcluded)
		return resp, nil
	})
}

func forgetUserMemoryTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, ownerActorID, fact, reason string,
) (httpapi.ForgetUserMemorySummary, error) {
	summary := httpapi.ForgetUserMemorySummary{
		Updated:        false,
		RemovedCount:   0,
		RemovedEntries: []httpapi.ForgottenUserMemoryEntry{},
	}
	lockKey := fmt.Sprintf("user-memory:%s:%s", tenantID, ownerActorID)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, lockKey); err != nil {
		return summary, err
	}

	var (
		version               int
		rawSections           []byte
		baseProfileRevisionID pgtype.Text
	)
	err := tx.QueryRow(ctx, `
		SELECT version, sections, base_profile_revision_id
		FROM public.user_memory_revisions
		WHERE tenant_id = $1 AND owner_actor_id = $2
		ORDER BY version DESC
		LIMIT 1`, tenantID, ownerActorID).Scan(&version, &rawSections, &baseProfileRevisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return summary, nil
	}
	if err != nil {
		return summary, err
	}

	sections := map[string][]userMemoryEntryRecord{}
	if err := json.Unmarshal(rawSections, &sections); err != nil {
		return summary, err
	}
	for _, spec := range canonicalUserMemorySections {
		if _, ok := sections[spec.key]; !ok {
			sections[spec.key] = []userMemoryEntryRecord{}
		}
	}

	for _, spec := range canonicalUserMemorySections {
		entries := sections[spec.key]
		kept := make([]userMemoryEntryRecord, 0, len(entries))
		for _, entry := range entries {
			if MatchesForgetFact(entry.Text, fact) {
				summary.RemovedEntries = append(summary.RemovedEntries, httpapi.ForgottenUserMemoryEntry{
					Section: spec.key,
					Text:    entry.Text,
				})
				continue
			}
			kept = append(kept, entry)
		}
		sections[spec.key] = kept
	}

	if len(summary.RemovedEntries) == 0 {
		return summary, nil
	}

	rendered := renderCanonicalUserMemory(sections)
	encodedSections, err := json.Marshal(sections)
	if err != nil {
		return summary, err
	}
	evidence, err := json.Marshal([]map[string]any{
		{
			"op":      "forget",
			"fact":    fact,
			"reason":  reason,
			"removed": summary.RemovedEntries,
		},
	})
	if err != nil {
		return summary, err
	}
	note := buildForgetAuditNote(fact, reason)
	nextVersion := version + 1
	if _, err := tx.Exec(ctx, `
		INSERT INTO public.user_memory_revisions (
			tenant_id, owner_actor_id, version, sections, markdown,
			base_profile_revision_id, change_note, source, evidence
		)
		VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, 'forget', $8::jsonb)`,
		tenantID,
		ownerActorID,
		nextVersion,
		encodedSections,
		rendered,
		baseProfileRevisionID,
		note,
		evidence,
	); err != nil {
		return summary, err
	}

	summary.Updated = true
	summary.Version = &nextVersion
	summary.RemovedCount = len(summary.RemovedEntries)
	return summary, nil
}

type forgetAgentTarget struct {
	actorID      string
	managementID string
}

func resolveForgetAgentTargetsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, ownerActorID, defaultAgentActorID, targetAgentID string,
	scope httpapi.MemoryForgetScope,
) ([]forgetAgentTarget, error) {
	if targetAgentID != "" {
		var (
			actorID           string
			managementID      pgtype.Text
			agentType         string
			createdByActorID  string
			representedHuman  pgtype.Text
			registrationState string
		)
		err := tx.QueryRow(ctx, `
			SELECT actor_id, agent_management_id, agent_type, created_by_actor_id, represented_human_actor_id, status
			FROM public.agent_registrations
			WHERE tenant_id = $1 AND (actor_id = $2 OR agent_management_id = $2)
			LIMIT 1`, tenantID, targetAgentID).Scan(
			&actorID,
			&managementID,
			&agentType,
			&createdByActorID,
			&representedHuman,
			&registrationState,
		)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		if err != nil {
			return nil, err
		}
		if registrationState != "active" || !managementID.Valid || managementID.String == "" {
			return nil, ErrNotFound
		}
		isSponsor := createdByActorID == ownerActorID ||
			(agentType == "anotherme" && representedHuman.Valid && representedHuman.String == ownerActorID)
		if !isSponsor {
			return nil, ErrMemoryForbidden
		}
		return []forgetAgentTarget{{actorID: actorID, managementID: managementID.String}}, nil
	}

	if scope == httpapi.MemoryForgetScopeAgent && defaultAgentActorID != "" {
		var managementID pgtype.Text
		err := tx.QueryRow(ctx, `
			SELECT agent_management_id
			FROM public.agent_registrations
			WHERE tenant_id = $1 AND actor_id = $2 AND status = 'active'`,
			tenantID, defaultAgentActorID).Scan(&managementID)
		if errors.Is(err, pgx.ErrNoRows) {
			return []forgetAgentTarget{}, nil
		}
		if err != nil {
			return nil, err
		}
		if !managementID.Valid || managementID.String == "" {
			return []forgetAgentTarget{}, nil
		}
		return []forgetAgentTarget{{actorID: defaultAgentActorID, managementID: managementID.String}}, nil
	}

	rows, err := tx.Query(ctx, `
		SELECT actor_id, agent_management_id
		FROM public.agent_registrations
		WHERE tenant_id = $1
		  AND status = 'active'
		  AND agent_management_id IS NOT NULL
		  AND agent_management_id <> ''
		  AND (
			created_by_actor_id = $2
			OR (agent_type = 'anotherme' AND represented_human_actor_id = $2)
		  )
		ORDER BY agent_management_id ASC`, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	targets := make([]forgetAgentTarget, 0)
	for rows.Next() {
		var target forgetAgentTarget
		if err := rows.Scan(&target.actorID, &target.managementID); err != nil {
			return nil, err
		}
		targets = append(targets, target)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return targets, nil
}

func forgetAgentMemoriesTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	tenantID, ownerActorID, callerActorID, defaultAgentActorID, targetAgentID string,
	scope httpapi.MemoryForgetScope,
	fact, reason string,
	now time.Time,
) (httpapi.ForgetAgentMemorySummary, error) {
	summary := httpapi.ForgetAgentMemorySummary{
		AgentsUpdated:   0,
		RemovedCount:    0,
		RetiredRecorded: 0,
		Agents:          []httpapi.ForgottenAgentMemoryItem{},
	}
	targets, err := resolveForgetAgentTargetsTx(ctx, tx, tenantID, ownerActorID, defaultAgentActorID, targetAgentID, scope)
	if err != nil {
		return summary, err
	}
	if len(targets) == 0 {
		return summary, nil
	}

	note := buildForgetAuditNote(fact, reason)
	expiresAt := now.Add(retiredEntryTTL)
	factNormalized := normalizeMemoryLineKey(fact)
	factFingerprint := canonicalMemoryFingerprint(factNormalized)

	for _, target := range targets {
		currentRevision, currentDoc, err := lockAgentMemoryRowTx(ctx, tx, target.managementID)
		if err != nil {
			return summary, err
		}
		before := extractStoredMemoryFields(currentDoc)
		nextMemory, removedLines := RemoveMatchingMemoryLines(before.Memory, fact)

		reviews, err := reconcileReviews(target.managementID, storedReviews(currentDoc), nextMemory, fact)
		if err != nil {
			return summary, err
		}
		for _, r := range storedReviews(currentDoc) {
			if r.Correction != nil && MatchesForgetFact(*r.Correction, fact) {
				removedLines = append(removedLines, *r.Correction)
			}
		}
		nextSummary, _ := RemoveMatchingMemoryLines(before.Summary, fact)
		// Always record the forgotten fact itself in the 14-day anti-resurrection
		// ledger so pending unconsolidated candidates cannot re-introduce it.
		recordedFps := map[string]struct{}{}
		if factNormalized != "" {
			if err := recordAgentMemoryRetiredEntry(
				ctx,
				queries,
				target.managementID,
				truncateJournalRunes(factNormalized, 2000),
				factFingerprint,
				"forgotten",
				now,
				expiresAt,
			); err != nil {
				return summary, err
			}
			recordedFps[factFingerprint] = struct{}{}
			summary.RetiredRecorded++
		}

		for _, line := range removedLines {
			norm := normalizeMemoryLineKey(line)
			if norm == "" {
				continue
			}
			fp := canonicalMemoryFingerprint(norm)
			if _, exists := recordedFps[fp]; exists {
				continue
			}
			if err := recordAgentMemoryRetiredEntry(
				ctx,
				queries,
				target.managementID,
				truncateJournalRunes(norm, 2000),
				fp,
				"forgotten",
				now,
				expiresAt,
			); err != nil {
				return summary, err
			}
			recordedFps[fp] = struct{}{}
			summary.RetiredRecorded++
		}
		if _, err := queries.DeleteExpiredAgentMemoryRetiredEntriesForAgent(ctx, target.managementID); err != nil {
			return summary, err
		}

		if len(removedLines) == 0 && nextSummary == before.Summary {
			continue
		}
		currentDoc, err = writeReviews(currentDoc, reviews)
		if err != nil {
			return summary, err
		}
		nextDoc, err := updateMemoryDocumentContent(currentDoc, nextMemory, nextSummary)
		if err != nil {
			return summary, err
		}
		newRevision, err := writeAgentMemoryDocumentTx(ctx, tx, target.managementID, currentRevision, nextDoc)
		if err != nil {
			return summary, err
		}
		rev := store.InsertAgentMemoryRevisionParams{
			ID:            idgen.New("amrev"),
			AgentID:       target.managementID,
			Revision:      newRevision,
			Source:        "forget",
			ActorID:       optionalText(callerActorID),
			Note:          note,
			BeforeSummary: before.Summary,
			AfterSummary:  nextSummary,
			BeforeMemory:  before.Memory,
			AfterMemory:   nextMemory,
		}
		if err := recordAgentMemoryRevision(ctx, queries, rev); err != nil {
			return summary, err
		}
		if _, err := queries.DeleteExpiredAgentMemoryRevisionsForAgent(ctx, target.managementID); err != nil {
			return summary, err
		}

		summary.AgentsUpdated++
		summary.RemovedCount += len(removedLines)
		summary.Agents = append(summary.Agents, httpapi.ForgottenAgentMemoryItem{
			AgentActorId: target.actorID,
			Revision:     int(newRevision),
			RemovedLines: removedLines,
		})
	}
	return summary, nil
}

func forgetKnowledgeTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	tenantID, ownerActorID, callerActorID, fact string,
) (httpapi.ForgetKnowledgeMemorySummary, error) {
	summary := httpapi.ForgetKnowledgeMemorySummary{
		SessionFactsRemoved:  0,
		TrackingItemsRemoved: 0,
		WikiPagesExcluded:    []string{},
	}

	lockKey := fmt.Sprintf("tracking_items:%s:%s", tenantID, ownerActorID)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, lockKey); err != nil {
		return summary, err
	}

	// 1. L3 memory_index.session_facts: match and delete.
	factRows, err := tx.Query(ctx, `
		SELECT id, text
		FROM memory_index.session_facts
		WHERE tenant_id = $1 AND owner_id = $2`, tenantID, ownerActorID)
	if err != nil {
		return summary, err
	}
	matchedFactIDs := make([]string, 0)
	for factRows.Next() {
		var id, text string
		if err := factRows.Scan(&id, &text); err != nil {
			factRows.Close()
			return summary, err
		}
		if MatchesForgetFact(text, fact) {
			matchedFactIDs = append(matchedFactIDs, id)
		}
	}
	if err := factRows.Err(); err != nil {
		factRows.Close()
		return summary, err
	}
	factRows.Close()
	if len(matchedFactIDs) > 0 {
		tag, err := tx.Exec(ctx, `
			DELETE FROM memory_index.session_facts
			WHERE tenant_id = $1 AND owner_id = $2 AND id = ANY($3::text[])`,
			tenantID, ownerActorID, matchedFactIDs)
		if err != nil {
			return summary, err
		}
		summary.SessionFactsRemoved = int(tag.RowsAffected())
	}

	// 2. L3 memory_index.tracking_items: match and delete (cascading wakes/reminders).
	trackingRows, err := tx.Query(ctx, `
		SELECT id, content
		FROM memory_index.tracking_items
		WHERE tenant_id = $1 AND owner_actor_id = $2`, tenantID, ownerActorID)
	if err != nil {
		return summary, err
	}
	matchedTrackingIDs := make([]string, 0)
	for trackingRows.Next() {
		var id, content string
		if err := trackingRows.Scan(&id, &content); err != nil {
			trackingRows.Close()
			return summary, err
		}
		if MatchesForgetFact(content, fact) {
			matchedTrackingIDs = append(matchedTrackingIDs, id)
		}
	}
	if err := trackingRows.Err(); err != nil {
		trackingRows.Close()
		return summary, err
	}
	trackingRows.Close()
	if len(matchedTrackingIDs) > 0 {
		tag, err := tx.Exec(ctx, `
			DELETE FROM memory_index.tracking_items
			WHERE tenant_id = $1 AND owner_actor_id = $2 AND id = ANY($3::text[])`,
			tenantID, ownerActorID, matchedTrackingIDs)
		if err != nil {
			return summary, err
		}
		summary.TrackingItemsRemoved = int(tag.RowsAffected())
	}

	// 3. L4 Wiki exclusions: find Personal Wiki pages matching via page_key,
	//    document title, or active indexed chunk content, mark them hidden in
	//    wiki_page_display_states, and record archive_exclude curation annotations.
	wikiPageKeys := map[string]struct{}{}
	wikiDocRows, err := tx.Query(ctx, `
		SELECT dwp.page_key, d.title
		FROM public.personal_wikis pw
		JOIN public.document_wiki_pages dwp
		  ON dwp.wiki_id = pw.id AND dwp.tenant_id = pw.tenant_id
		JOIN public.documents d
		  ON d.id = dwp.document_id AND d.tenant_id = dwp.tenant_id AND d.status = 'active'
		WHERE pw.tenant_id = $1
		  AND pw.owner_actor_id = $2
		  AND pw.deleted_at IS NULL`, tenantID, ownerActorID)
	if err != nil {
		return summary, err
	}
	for wikiDocRows.Next() {
		var pageKey, title string
		if err := wikiDocRows.Scan(&pageKey, &title); err != nil {
			wikiDocRows.Close()
			return summary, err
		}
		if MatchesForgetFact(pageKey, fact) || MatchesForgetFact(title, fact) {
			wikiPageKeys[normalizeWikiExclusionPageKey(pageKey)] = struct{}{}
		}
	}
	if err := wikiDocRows.Err(); err != nil {
		wikiDocRows.Close()
		return summary, err
	}
	wikiDocRows.Close()

	chunkRows, err := tx.Query(ctx, `
		SELECT COALESCE(s.metadata->>'page_key', '') AS page_key, c.content
		FROM memory_index.sources s
		JOIN memory_index.chunks c
		  ON c.source_id = s.id AND c.source_sha256 = s.active_sha256
		WHERE s.tenant_id = $1
		  AND s.owner_id = $2
		  AND COALESCE(s.metadata->>'page_key', '') <> ''`, tenantID, ownerActorID)
	if err != nil {
		return summary, err
	}
	for chunkRows.Next() {
		var pageKey, content string
		if err := chunkRows.Scan(&pageKey, &content); err != nil {
			chunkRows.Close()
			return summary, err
		}
		if MatchesForgetFact(content, fact) {
			if normalized := normalizeWikiExclusionPageKey(pageKey); normalized != "" {
				wikiPageKeys[normalized] = struct{}{}
			}
		}
	}
	if err := chunkRows.Err(); err != nil {
		chunkRows.Close()
		return summary, err
	}
	chunkRows.Close()

	if len(wikiPageKeys) > 0 {
		sortedKeys := make([]string, 0, len(wikiPageKeys))
		for key := range wikiPageKeys {
			if key != "" {
				sortedKeys = append(sortedKeys, key)
			}
		}
		slices.Sort(sortedKeys)
		annotationContent := truncateJournalRunes("Forgotten fact: "+fact, 2000)
		for _, pageKey := range sortedKeys {
			if err := hideForgottenWikiPage(
				ctx,
				queries,
				tenantID,
				ownerActorID,
				callerActorID,
				pageKey,
				annotationContent,
			); err != nil {
				return summary, err
			}
		}
		summary.WikiPagesExcluded = sortedKeys
	}

	return summary, nil
}

func hideForgottenWikiPage(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, callerActorID, pageKey, annotationContent string,
) error {
	displayParams := store.UpsertWikiPageDisplayStateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		PageKey:      pageKey,
		State:        "hidden",
	}
	if _, err := queries.UpsertWikiPageDisplayState(ctx, displayParams); err != nil {
		return err
	}
	annotationParams := store.CreateWikiPageAnnotationParams{
		ID:               idgen.New("wpa"),
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		PageKey:          pageKey,
		Kind:             "archive_exclude",
		TargetSection:    "",
		Content:          annotationContent,
		CreatedByActorID: callerActorID,
	}
	_, err := queries.CreateWikiPageAnnotation(ctx, annotationParams)
	return err
}

// RemoveMatchingMemoryLines strips durable content lines in markdown that match
// fact (outside fenced code blocks and headings) and returns the resulting
// Markdown alongside the exact removed lines.
func RemoveMatchingMemoryLines(markdown, fact string) (string, []string) {
	if strings.TrimSpace(markdown) == "" || strings.TrimSpace(fact) == "" {
		return markdown, nil
	}
	rawLines := strings.Split(markdown, "\n")
	kept := make([]string, 0, len(rawLines))
	removed := make([]string, 0)
	fence := ""
	for _, line := range rawLines {
		nextFence, isFenceLine := nextMarkdownFenceState(line, fence)
		fence = nextFence
		if isFenceLine || fence != "" {
			kept = append(kept, line)
			continue
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || sectionHeadingRegex.MatchString(line) || docTitleRegex.MatchString(line) {
			kept = append(kept, line)
			continue
		}
		if MatchesForgetFact(line, fact) {
			removed = append(removed, line)
			continue
		}
		kept = append(kept, line)
	}
	if len(removed) == 0 {
		return markdown, nil
	}
	return strings.Join(kept, "\n"), removed
}

// MatchesForgetFact reports whether candidate text matches a forget target fact
// using case-insensitive normalized substring matching and punctuation-agnostic
// canonical matching.
func MatchesForgetFact(candidate, fact string) bool {
	trimmedFact := strings.TrimSpace(fact)
	trimmedCandidate := strings.TrimSpace(candidate)
	if trimmedFact == "" || trimmedCandidate == "" {
		return false
	}
	lowerCandidate := strings.ToLower(normalizeMemoryLineKey(trimmedCandidate))
	lowerFact := strings.ToLower(normalizeMemoryLineKey(trimmedFact))
	if strings.Contains(lowerCandidate, lowerFact) {
		return true
	}
	canonCandidate := canonicalForgetSimilarityText(trimmedCandidate)
	canonFact := canonicalForgetSimilarityText(trimmedFact)
	if canonFact != "" && strings.Contains(canonCandidate, canonFact) {
		return true
	}
	return false
}

func canonicalForgetSimilarityText(raw string) string {
	s := strings.TrimSpace(raw)
	s = bulletLeadRegex.ReplaceAllString(s, "")
	s = isoDateLeadRegex.ReplaceAllString(s, "")
	s = fromSuffixRegex.ReplaceAllString(s, "")
	s = bracketDateSuffix.ReplaceAllString(s, "")
	s = strings.ToLower(s)
	var b strings.Builder
	prevSpace := false
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			b.WriteRune(r)
			prevSpace = false
		} else if !prevSpace {
			b.WriteByte(' ')
			prevSpace = true
		}
	}
	return strings.TrimSpace(b.String())
}

func canonicalMemoryFingerprint(line string) string {
	canonical := canonicalForgetSimilarityText(line)
	if canonical == "" {
		canonical = normalizeMemoryLineKey(line)
	}
	return sha256HexString(canonical)
}

func nextMarkdownFenceState(line, currentFence string) (string, bool) {
	if currentFence != "" {
		if m := fenceCloseRegex.FindStringSubmatch(line); len(m) == 2 {
			marker := m[1]
			if len(marker) >= len(currentFence) && marker[0] == currentFence[0] {
				return "", true
			}
		}
		return currentFence, false
	}
	if m := fenceOpenRegex.FindStringSubmatch(line); len(m) == 3 {
		marker := m[1]
		info := m[2]
		if marker[0] == '`' && strings.ContainsRune(info, '`') {
			return "", false
		}
		return marker, true
	}
	return "", false
}

func renderCanonicalUserMemory(sections map[string][]userMemoryEntryRecord) string {
	parts := make([]string, 0, len(canonicalUserMemorySections))
	for _, spec := range canonicalUserMemorySections {
		entries := sections[spec.key]
		if len(entries) == 0 {
			parts = append(parts, fmt.Sprintf("## %s\nNone recorded.", spec.title))
			continue
		}
		lines := make([]string, 0, len(entries))
		for _, entry := range entries {
			lines = append(lines, fmt.Sprintf("- %s [%s]", entry.Text, entry.Date))
		}
		parts = append(parts, fmt.Sprintf("## %s\n%s", spec.title, strings.Join(lines, "\n")))
	}
	return "# Memory\n\n" + strings.Join(parts, "\n\n") + "\n"
}

func normalizeWikiExclusionPageKey(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimLeft(trimmed, "/")
	if len(trimmed) > 512 {
		return ""
	}
	return trimmed
}

func buildForgetAuditNote(fact, reason string) string {
	note := "Forgot: " + fact
	if reason != "" {
		note += " (" + reason + ")"
	}
	return truncateJournalRunes(note, maxAgentMemoryNoteRunes)
}

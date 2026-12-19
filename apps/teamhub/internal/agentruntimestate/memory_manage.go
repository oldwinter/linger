package agentruntimestate

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrMemoryForbidden reports that the authenticated Human is in the Tenant but
// is not the Sponsor or owner allowed to inspect or modify the Agent's memory.
var ErrMemoryForbidden = errors.New("only the Agent Sponsor can view or edit this Agent's memory")

const (
	defaultMemoryHistoryLimit = 30
	maxMemoryHistoryLimit     = 100
)

type sponsorAgentMemoryTarget struct {
	callerActorID     string
	agentActorID      string
	agentManagementID string
}

type memoryHistoryCursor struct {
	CreatedAt time.Time `json:"created_at"`
	ID        string    `json:"id"`
}

// GetTenantAgentMemory returns the Sponsor-owned Agent's working memory,
// optimistic concurrency revision, and deterministic monthly work journals.
func (s *Service) GetTenantAgentMemory(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
) (httpapi.AgentMemoryState, error) {
	return executeTx(ctx, s, func(ctx context.Context, tx pgx.Tx, queries *store.Queries) (httpapi.AgentMemoryState, error) {
		target, err := resolveSponsorAgentForMemory(ctx, queries, accountID, tenantID, agentActorID, true)
		if err != nil {
			return httpapi.AgentMemoryState{}, err
		}
		return loadAgentMemoryStateTx(ctx, tx, queries, target)
	})
}

// UpdateTenantAgentMemory edits one Sponsor-owned Agent's working memory under
// optimistic concurrency control and appends a 90-day revision snapshot.
func (s *Service) UpdateTenantAgentMemory(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	req httpapi.AgentMemoryUpdateRequest,
) (httpapi.AgentMemoryUpdateResponse, error) {
	if req.ExpectedRevision < 0 || req.ExpectedRevision >= maxMemoryRevisionNumber ||
		len(req.Memory) > maxAgentMemoryBytes || !utf8.ValidString(req.Memory) {
		return httpapi.AgentMemoryUpdateResponse{}, ErrInvalid
	}
	if req.Summary != nil && (len(*req.Summary) > maxAgentMemorySummaryBytes || !utf8.ValidString(*req.Summary)) {
		return httpapi.AgentMemoryUpdateResponse{}, ErrInvalid
	}
	note := ""
	if req.Note != nil {
		note = strings.TrimSpace(*req.Note)
		if !utf8.ValidString(note) || utf8.RuneCountInString(note) > maxAgentMemoryNoteRunes {
			return httpapi.AgentMemoryUpdateResponse{}, ErrInvalid
		}
	}
	return executeTx(ctx, s, func(ctx context.Context, tx pgx.Tx, queries *store.Queries) (httpapi.AgentMemoryUpdateResponse, error) {
		target, err := resolveSponsorAgentForMemory(ctx, queries, accountID, tenantID, agentActorID, false)
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		currentRevision, currentDoc, err := lockAgentMemoryRowTx(ctx, tx, target.agentManagementID)
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		if currentRevision != int64(req.ExpectedRevision) {
			return httpapi.AgentMemoryUpdateResponse{}, ErrConflict
		}
		before := extractStoredMemoryFields(currentDoc)
		nextSummary := before.Summary
		if req.Summary != nil {
			nextSummary = *req.Summary
		}
		reviews, err := reconcileReviews(target.agentManagementID, storedReviews(currentDoc), req.Memory, "")
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		revisionID := idgen.New("amrev")
		if req.Review != nil {
			if req.Memory != before.Memory || nextSummary != before.Summary {
				return httpapi.AgentMemoryUpdateResponse{}, ErrInvalid
			}
			review := *req.Review
			if err := validateReview(ctx, queries, tenantID, target, before.Memory, reviews, review); err != nil {
				return httpapi.AgentMemoryUpdateResponse{}, err
			}
			review.Id = &revisionID
			reviews = append(reviews, review)
			note = "Memory review: " + string(review.Action)
		}
		currentDoc, err = writeReviews(currentDoc, reviews)
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		nextDoc, err := updateMemoryDocumentContent(currentDoc, req.Memory, nextSummary)
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		newRevision, err := writeAgentMemoryDocumentTx(ctx, tx, target.agentManagementID, currentRevision, nextDoc)
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		revRow, err := queries.InsertAgentMemoryRevision(ctx, store.InsertAgentMemoryRevisionParams{
			ID:            revisionID,
			AgentID:       target.agentManagementID,
			Revision:      newRevision,
			Source:        "human_edit",
			ActorID:       optionalText(target.callerActorID),
			Note:          note,
			BeforeSummary: before.Summary,
			AfterSummary:  nextSummary,
			BeforeMemory:  before.Memory,
			AfterMemory:   req.Memory,
		})
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		if _, err := queries.DeleteExpiredAgentMemoryRevisionsForAgent(ctx, target.agentManagementID); err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		state, err := loadAgentMemoryStateTx(ctx, tx, queries, target)
		if err != nil {
			return httpapi.AgentMemoryUpdateResponse{}, err
		}
		return httpapi.AgentMemoryUpdateResponse{
			State:         state,
			RevisionEntry: memoryRevisionModel(revRow),
		}, nil
	})
}

// ListTenantAgentMemoryHistory returns up to 90 days of memory revisions for a
// Sponsor-owned Agent, newest first.
func (s *Service) ListTenantAgentMemoryHistory(
	ctx context.Context,
	accountID, tenantID, agentActorID, cursor string,
	limit int32,
) (httpapi.AgentMemoryHistoryResponse, error) {
	if limit <= 0 {
		limit = defaultMemoryHistoryLimit
	}
	if limit > maxMemoryHistoryLimit || len(cursor) > 512 {
		return httpapi.AgentMemoryHistoryResponse{}, ErrInvalid
	}
	parsedCursor, hasCursor, err := decodeMemoryHistoryCursor(cursor)
	if err != nil {
		return httpapi.AgentMemoryHistoryResponse{}, ErrInvalid
	}
	return executeTx(ctx, s, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (httpapi.AgentMemoryHistoryResponse, error) {
		target, err := resolveSponsorAgentForMemory(ctx, queries, accountID, tenantID, agentActorID, true)
		if err != nil {
			return httpapi.AgentMemoryHistoryResponse{}, err
		}
		rows, err := queries.ListAgentMemoryRevisions(ctx, store.ListAgentMemoryRevisionsParams{
			AgentID:         target.agentManagementID,
			HasCursor:       hasCursor,
			CursorCreatedAt: pgtype.Timestamptz{Time: parsedCursor.CreatedAt, Valid: hasCursor},
			CursorID:        parsedCursor.ID,
			PageLimit:       limit + 1,
		})
		if err != nil {
			return httpapi.AgentMemoryHistoryResponse{}, err
		}
		hasMore := len(rows) > int(limit)
		if hasMore {
			rows = rows[:limit]
		}
		items := make([]httpapi.AgentMemoryRevision, 0, len(rows))
		for _, row := range rows {
			items = append(items, memoryRevisionModel(row))
		}
		resp := httpapi.AgentMemoryHistoryResponse{
			Items:   items,
			HasMore: hasMore,
		}
		if hasMore && len(rows) > 0 {
			last := rows[len(rows)-1]
			next := encodeMemoryHistoryCursor(last.CreatedAt.Time, last.ID)
			resp.NextCursor = &next
		}
		return resp, nil
	})
}

// UndoTenantAgentMemory performs a conflict-aware revert of a target revision
// recorded within the last 90 days. Lines modified by newer revisions are
// preserved and reported in skipped_conflicts instead of silently clobbered.
func (s *Service) UndoTenantAgentMemory(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	req httpapi.AgentMemoryUndoRequest,
) (httpapi.AgentMemoryUndoResponse, error) {
	revisionID := strings.TrimSpace(req.RevisionId)
	if req.ExpectedRevision < 1 || req.ExpectedRevision >= maxMemoryRevisionNumber || revisionID == "" || len(revisionID) > 128 {
		return httpapi.AgentMemoryUndoResponse{}, ErrInvalid
	}
	return executeTx(ctx, s, func(ctx context.Context, tx pgx.Tx, queries *store.Queries) (httpapi.AgentMemoryUndoResponse, error) {
		target, err := resolveSponsorAgentForMemory(ctx, queries, accountID, tenantID, agentActorID, false)
		if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		currentRevision, currentDoc, err := lockAgentMemoryRowTx(ctx, tx, target.agentManagementID)
		if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		if currentRevision != int64(req.ExpectedRevision) {
			return httpapi.AgentMemoryUndoResponse{}, ErrConflict
		}
		before := extractStoredMemoryFields(currentDoc)
		nextMemory, nextSummary, skippedConflicts := before.Memory, before.Summary, []string{}
		reviews := storedReviews(currentDoc)
		review := reviewIndex(reviews, revisionID)
		revTarget, err := queries.GetAgentMemoryRevision(ctx, store.GetAgentMemoryRevisionParams{ID: revisionID, AgentID: target.agentManagementID})
		if errors.Is(err, pgx.ErrNoRows) {
			if review < 0 {
				return httpapi.AgentMemoryUndoResponse{}, ErrNotFound
			}
		} else if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		undoNote := fmt.Sprintf("Reverted revision r%d", revTarget.Revision)
		if review >= 0 {
			// The review can outlive its 90-day audit snapshot. Never restore
			// snapshot text when releasing a decision.
			reviews = slices.Delete(reviews, review, review+1)
			undoNote = "Undid memory review"
		} else {
			// A cleared decision is a metadata-only revision. Its original
			// snapshot must never become a path around a later forget.
			if revTarget.Source == "forget" || (revTarget.BeforeMemory == revTarget.AfterMemory && revTarget.BeforeSummary == revTarget.AfterSummary) {
				return httpapi.AgentMemoryUndoResponse{}, ErrConflict
			}
			laterRevisions, err := queries.ListAgentMemoryRevisionsAfter(ctx, store.ListAgentMemoryRevisionsAfterParams{
				AgentID: target.agentManagementID, AfterRevision: revTarget.Revision,
			})
			if err != nil {
				return httpapi.AgentMemoryUndoResponse{}, err
			}
			nextMemory, nextSummary, skippedConflicts = computeConflictAwareUndo(before.Memory, before.Summary, revTarget, laterRevisions)
			reviews, err = reconcileReviews(target.agentManagementID, reviews, nextMemory, "")
			if err != nil {
				return httpapi.AgentMemoryUndoResponse{}, err
			}
		}
		currentDoc, err = writeReviews(currentDoc, reviews)
		if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		if len(nextMemory) > maxAgentMemoryBytes || len(nextSummary) > maxAgentMemorySummaryBytes {
			return httpapi.AgentMemoryUndoResponse{}, ErrInvalid
		}
		nextDoc, err := updateMemoryDocumentContent(currentDoc, nextMemory, nextSummary)
		if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		newRevision, err := writeAgentMemoryDocumentTx(ctx, tx, target.agentManagementID, currentRevision, nextDoc)
		if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		revRow, err := queries.InsertAgentMemoryRevision(ctx, store.InsertAgentMemoryRevisionParams{
			ID:                     idgen.New("amrev"),
			AgentID:                target.agentManagementID,
			Revision:               newRevision,
			Source:                 "undo",
			ActorID:                optionalText(target.callerActorID),
			Note:                   undoNote,
			BeforeSummary:          before.Summary,
			AfterSummary:           nextSummary,
			BeforeMemory:           before.Memory,
			AfterMemory:            nextMemory,
			RestoredFromRevisionID: optionalText(revTarget.ID),
		})
		if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		if _, err := queries.DeleteExpiredAgentMemoryRevisionsForAgent(ctx, target.agentManagementID); err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		state, err := loadAgentMemoryStateTx(ctx, tx, queries, target)
		if err != nil {
			return httpapi.AgentMemoryUndoResponse{}, err
		}
		if skippedConflicts == nil {
			skippedConflicts = []string{}
		}
		return httpapi.AgentMemoryUndoResponse{
			State:            state,
			RevisionEntry:    memoryRevisionModel(revRow),
			SkippedConflicts: skippedConflicts,
		}, nil
	})
}

func resolveSponsorAgentForMemory(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, agentActorID string,
	allowArchived bool,
) (sponsorAgentMemoryTarget, error) {
	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: optionalText(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return sponsorAgentMemoryTarget{}, ErrNotFound
	}
	if err != nil {
		return sponsorAgentMemoryTarget{}, err
	}
	row, err := queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
		ActorID:  agentActorID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return sponsorAgentMemoryTarget{}, ErrNotFound
	}
	if err != nil {
		return sponsorAgentMemoryTarget{}, err
	}
	statusAllowed := row.Status == "active" || (allowArchived && row.Status == "archived")
	if !statusAllowed || !row.AgentManagementID.Valid || row.AgentManagementID.String == "" {
		return sponsorAgentMemoryTarget{}, ErrNotFound
	}
	isSponsor := row.CreatedByActorID == caller.ID ||
		(row.AgentType == "anotherme" && row.RepresentedHumanActorID.Valid && row.RepresentedHumanActorID.String == caller.ID)
	if !isSponsor {
		return sponsorAgentMemoryTarget{}, ErrMemoryForbidden
	}
	return sponsorAgentMemoryTarget{
		callerActorID:     caller.ID,
		agentActorID:      row.ActorID,
		agentManagementID: row.AgentManagementID.String,
	}, nil
}

func lockAgentMemoryRowTx(ctx context.Context, tx pgx.Tx, agentManagementID string) (int64, []byte, error) {
	var revision int64
	var doc []byte
	err := tx.QueryRow(ctx, `SELECT revision, document FROM agent_memories WHERE agent_id = $1 FOR UPDATE`, agentManagementID).Scan(&revision, &doc)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, []byte(defaultEmptyMemoryDocument), nil
	}
	if err != nil {
		return 0, nil, err
	}
	return revision, doc, nil
}

func writeAgentMemoryDocumentTx(ctx context.Context, tx pgx.Tx, agentManagementID string, currentRevision int64, document []byte) (int64, error) {
	if err := validateMemoryDocument(document); err != nil {
		return 0, err
	}
	if _, err := projectMemoryReviews(agentManagementID, "", document, false); err != nil {
		return 0, err
	}
	var newRevision int64
	var err error
	if currentRevision == 0 {
		err = tx.QueryRow(ctx, `INSERT INTO agent_memories(agent_id, revision, document)
            SELECT agent_management_id, 1, jsonb_set($2::jsonb - 'journals', '{revision}', '1'::jsonb)
            FROM agent_registrations WHERE agent_management_id = $1 AND status = 'active'
            ON CONFLICT (agent_id) DO NOTHING RETURNING revision`, agentManagementID, document).Scan(&newRevision)
	} else {
		err = tx.QueryRow(ctx, `UPDATE agent_memories m SET revision = m.revision + 1,
            document = jsonb_set($3::jsonb - 'journals', '{revision}', to_jsonb(m.revision + 1))
            FROM agent_registrations a WHERE m.agent_id = $1 AND m.revision = $2
            AND a.agent_management_id = m.agent_id AND a.status = 'active' RETURNING m.revision`, agentManagementID, currentRevision, document).Scan(&newRevision)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrConflict
	}
	return newRevision, err
}

func loadAgentMemoryStateTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	target sponsorAgentMemoryTarget,
) (httpapi.AgentMemoryState, error) {
	var revision int64
	var doc []byte
	err := tx.QueryRow(ctx, `SELECT revision, document FROM agent_memories WHERE agent_id = $1`, target.agentManagementID).Scan(&revision, &doc)
	if errors.Is(err, pgx.ErrNoRows) {
		revision = 0
		doc = []byte(defaultEmptyMemoryDocument)
	} else if err != nil {
		return httpapi.AgentMemoryState{}, err
	}
	fields := extractStoredMemoryFields(doc)
	entries, err := queries.ListAgentMemoryJournalEntries(ctx, target.agentManagementID)
	if err != nil {
		return httpapi.AgentMemoryState{}, err
	}
	months, _ := RenderMonthlyJournals(entries)
	var updatedAt *time.Time
	recentRevs, err := queries.ListAgentMemoryRevisions(ctx, store.ListAgentMemoryRevisionsParams{
		AgentID:   target.agentManagementID,
		HasCursor: false,
		PageLimit: 1,
	})
	if err != nil {
		return httpapi.AgentMemoryState{}, err
	}
	if len(recentRevs) > 0 && recentRevs[0].CreatedAt.Valid {
		ts := recentRevs[0].CreatedAt.Time.UTC()
		updatedAt = &ts
	}
	facts := reviewFacts(target.agentManagementID, fields.Memory)
	reviews := storedReviews(doc)
	return httpapi.AgentMemoryState{
		ReviewFacts:   &facts,
		Reviews:       &reviews,
		AgentActorId:  target.agentActorID,
		Revision:      int(revision),
		Summary:       fields.Summary,
		Memory:        fields.Memory,
		UpdatedAt:     updatedAt,
		JournalMonths: months,
	}, nil
}

func updateMemoryDocumentContent(currentDoc []byte, memory, summary string) ([]byte, error) {
	envelope := map[string]json.RawMessage{}
	if len(currentDoc) > 0 {
		if err := json.Unmarshal(currentDoc, &envelope); err != nil {
			envelope = map[string]json.RawMessage{}
		}
	}
	if _, ok := envelope["sessions"]; !ok {
		envelope["sessions"] = json.RawMessage(`{}`)
	}
	if _, ok := envelope["cursors"]; !ok {
		envelope["cursors"] = json.RawMessage(`{}`)
	}
	delete(envelope, "journals")
	encodedMemory, err := json.Marshal(memory)
	if err != nil {
		return nil, err
	}
	encodedSummary, err := json.Marshal(summary)
	if err != nil {
		return nil, err
	}
	envelope["memory"] = encodedMemory
	envelope["summary"] = encodedSummary
	return json.Marshal(envelope)
}

func memoryRevisionModel(row store.AgentMemoryRevision) httpapi.AgentMemoryRevision {
	added, removed := countLineDelta(row.BeforeMemory, row.AfterMemory)
	model := httpapi.AgentMemoryRevision{
		Id:            row.ID,
		Revision:      int(row.Revision),
		Source:        httpapi.AgentMemoryRevisionSource(row.Source),
		Note:          row.Note,
		BeforeSummary: row.BeforeSummary,
		AfterSummary:  row.AfterSummary,
		BeforeMemory:  row.BeforeMemory,
		AfterMemory:   row.AfterMemory,
		AddedLines:    added,
		RemovedLines:  removed,
		CreatedAt:     row.CreatedAt.Time.UTC(),
	}
	if row.ActorID.Valid && row.ActorID.String != "" {
		actorID := row.ActorID.String
		model.ActorId = &actorID
	}
	if row.RestoredFromRevisionID.Valid && row.RestoredFromRevisionID.String != "" {
		restored := row.RestoredFromRevisionID.String
		model.RestoredFromRevisionId = &restored
	}
	return model
}

func encodeMemoryHistoryCursor(createdAt time.Time, id string) string {
	payload, _ := json.Marshal(memoryHistoryCursor{CreatedAt: createdAt.UTC(), ID: id})
	return base64.RawURLEncoding.EncodeToString(payload)
}

func decodeMemoryHistoryCursor(raw string) (memoryHistoryCursor, bool, error) {
	if strings.TrimSpace(raw) == "" {
		return memoryHistoryCursor{}, false, nil
	}
	decoded, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || bytes.IndexByte(decoded, 0) >= 0 || !utf8.Valid(decoded) {
		return memoryHistoryCursor{}, false, ErrInvalid
	}
	var cursor memoryHistoryCursor
	if err := json.Unmarshal(decoded, &cursor); err != nil || cursor.ID == "" || cursor.CreatedAt.IsZero() ||
		strings.ContainsRune(cursor.ID, 0) || !utf8.ValidString(cursor.ID) {
		return memoryHistoryCursor{}, false, ErrInvalid
	}
	return cursor, true, nil
}

// countLineDelta counts distinct non-empty content lines added and removed
// between before and after Markdown documents.
func countLineDelta(before, after string) (added int, removed int) {
	beforeCounts := nonEmptyLineHistogram(before)
	afterCounts := nonEmptyLineHistogram(after)
	for line, afterCount := range afterCounts {
		if delta := afterCount - beforeCounts[line]; delta > 0 {
			added += delta
		}
	}
	for line, beforeCount := range beforeCounts {
		if delta := beforeCount - afterCounts[line]; delta > 0 {
			removed += delta
		}
	}
	return added, removed
}

func nonEmptyLineHistogram(text string) map[string]int {
	counts := map[string]int{}
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		counts[trimmed]++
	}
	return counts
}

var sectionHeadingRegex = regexp.MustCompile(`^## +(.*\S)\s*$`)

type memorySectionLine struct {
	section string
	raw     string
	key     string
}

func parseSectionLines(markdown string) []memorySectionLine {
	section := ""
	out := make([]memorySectionLine, 0)
	for _, raw := range strings.Split(markdown, "\n") {
		if match := sectionHeadingRegex.FindStringSubmatch(raw); len(match) == 2 {
			section = strings.TrimSpace(match[1])
			continue
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		out = append(out, memorySectionLine{
			section: section,
			raw:     raw,
			key:     normalizeMemoryLineKey(trimmed),
		})
	}
	return out
}

func normalizeMemoryLineKey(trimmed string) string {
	return strings.Join(strings.Fields(trimmed), " ")
}

// computeConflictAwareUndo reverts target into currentMemory while preserving
// lines touched by any revision that landed after target.
func computeConflictAwareUndo(
	currentMemory, currentSummary string,
	target store.AgentMemoryRevision,
	laterRevisions []store.AgentMemoryRevision,
) (string, string, []string) {
	if len(laterRevisions) == 0 {
		return target.BeforeMemory, target.BeforeSummary, []string{}
	}
	beforeLines := parseSectionLines(target.BeforeMemory)
	afterLines := parseSectionLines(target.AfterMemory)

	beforeKeys := map[string]int{}
	for _, line := range beforeLines {
		beforeKeys[line.key]++
	}
	afterKeys := map[string]int{}
	for _, line := range afterLines {
		afterKeys[line.key]++
	}

	// Lines target added (present more times in After than Before) and removed.
	targetAdded := map[string]int{}
	for _, line := range afterLines {
		if afterKeys[line.key] > beforeKeys[line.key] {
			targetAdded[line.key] = afterKeys[line.key] - beforeKeys[line.key]
		}
	}
	targetRemoved := make([]memorySectionLine, 0)
	removedBudget := map[string]int{}
	for key, count := range beforeKeys {
		if count > afterKeys[key] {
			removedBudget[key] = count - afterKeys[key]
		}
	}
	for _, line := range beforeLines {
		if removedBudget[line.key] > 0 {
			targetRemoved = append(targetRemoved, line)
			removedBudget[line.key]--
		}
	}

	laterTouched := map[string]bool{}
	summaryChangedLater := false
	for _, rev := range laterRevisions {
		if rev.BeforeSummary != rev.AfterSummary {
			summaryChangedLater = true
		}
		bMap := nonEmptyLineHistogram(rev.BeforeMemory)
		aMap := nonEmptyLineHistogram(rev.AfterMemory)
		for line, count := range bMap {
			if aMap[line] != count {
				laterTouched[normalizeMemoryLineKey(line)] = true
			}
		}
		for line, count := range aMap {
			if bMap[line] != count {
				laterTouched[normalizeMemoryLineKey(line)] = true
			}
		}
	}

	skipped := make([]string, 0)
	removeQuota := map[string]int{}
	for key, count := range targetAdded {
		if laterTouched[key] {
			skipped = append(skipped, key)
			continue
		}
		removeQuota[key] = count
	}

	currentLines := strings.Split(currentMemory, "\n")
	keptLines := make([]string, 0, len(currentLines))
	for _, raw := range currentLines {
		trimmed := strings.TrimSpace(raw)
		key := normalizeMemoryLineKey(trimmed)
		if trimmed != "" && !sectionHeadingRegex.MatchString(raw) && removeQuota[key] > 0 {
			removeQuota[key]--
			continue
		}
		keptLines = append(keptLines, raw)
	}
	rebuilt := strings.Join(keptLines, "\n")

	for _, line := range targetRemoved {
		if laterTouched[line.key] {
			skipped = append(skipped, line.key)
			continue
		}
		rebuilt = restoreLineIntoSection(rebuilt, line.section, line.raw)
	}

	slices.Sort(skipped)
	skipped = slices.Compact(skipped)

	nextSummary := currentSummary
	if !summaryChangedLater && target.BeforeSummary != target.AfterSummary {
		nextSummary = target.BeforeSummary
	}
	return rebuilt, nextSummary, skipped
}

func restoreLineIntoSection(markdown, section, line string) string {
	if section == "" {
		if strings.TrimSpace(markdown) == "" {
			return line + "\n"
		}
		if strings.HasSuffix(markdown, "\n") {
			return markdown + line + "\n"
		}
		return markdown + "\n" + line + "\n"
	}
	lines := strings.Split(markdown, "\n")
	heading := "## " + section
	insertAt := -1
	inTarget := false
	for i, raw := range lines {
		if match := sectionHeadingRegex.FindStringSubmatch(raw); len(match) == 2 {
			if inTarget {
				insertAt = i
				break
			}
			if strings.TrimSpace(match[1]) == section {
				inTarget = true
			}
		}
	}
	if inTarget {
		if insertAt == -1 {
			insertAt = len(lines)
		}
		for insertAt > 0 && strings.TrimSpace(lines[insertAt-1]) == "" {
			insertAt--
		}
		updated := make([]string, 0, len(lines)+1)
		updated = append(updated, lines[:insertAt]...)
		updated = append(updated, line)
		updated = append(updated, lines[insertAt:]...)
		return strings.Join(updated, "\n")
	}
	trimmed := strings.TrimRight(markdown, "\n")
	if trimmed == "" {
		return heading + "\n\n" + line + "\n"
	}
	return trimmed + "\n\n" + heading + "\n\n" + line + "\n"
}

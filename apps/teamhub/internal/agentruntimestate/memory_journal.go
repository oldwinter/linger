package agentruntimestate

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxJournalTitleRunes = 160
	maxJournalLineRunes  = 500
)

// WorkItemJournalParams describes one resolved Work Item whose completion is
// recorded deterministically (zero LLM tokens) in each associated Agent's
// monthly work journal.
type WorkItemJournalParams struct {
	TenantID         string
	WorkItemID       string
	Number           int64
	Title            string
	Resolution       string
	ActorDisplayName string
	ExternalLinkRef  string
	OccurredAt       time.Time
}

// AppendWorkItemCompletionJournalInTx appends a concise, idempotent journal
// entry for every active Agent associated with a resolved Work Item inside the
// caller's transaction. Repeated resolutions of the same Work Item are ignored
// via UNIQUE(agent_id, work_item_id).
func AppendWorkItemCompletionJournalInTx(
	ctx context.Context,
	queries *store.Queries,
	params WorkItemJournalParams,
) error {
	if queries == nil || strings.TrimSpace(params.TenantID) == "" || strings.TrimSpace(params.WorkItemID) == "" {
		return nil
	}
	agentIDs, err := queries.ListWorkItemAssociatedAgentManagementIDs(ctx, store.ListWorkItemAssociatedAgentManagementIDsParams{
		TenantID:   params.TenantID,
		WorkItemID: params.WorkItemID,
	})
	if err != nil {
		return err
	}
	if len(agentIDs) == 0 {
		return nil
	}
	occurredAt := params.OccurredAt.UTC()
	if occurredAt.IsZero() {
		occurredAt = time.Now().UTC()
	}
	monthKey := occurredAt.Format("2006-01")
	entryLine := FormatWorkItemJournalLine(params, occurredAt)
	for _, agentID := range agentIDs {
		if strings.TrimSpace(agentID) == "" {
			continue
		}
		if _, err := queries.InsertAgentMemoryJournalEntry(ctx, store.InsertAgentMemoryJournalEntryParams{
			ID:         idgen.New("amj"),
			AgentID:    agentID,
			WorkItemID: params.WorkItemID,
			MonthKey:   monthKey,
			EntryLine:  entryLine,
			OccurredAt: pgtype.Timestamptz{Time: occurredAt, Valid: true},
		}); err != nil {
			return err
		}
	}
	return nil
}

// FormatWorkItemJournalLine renders one deterministic Markdown list line for a
// completed Work Item without invoking any model.
func FormatWorkItemJournalLine(params WorkItemJournalParams, occurredAt time.Time) string {
	date := occurredAt.UTC().Format("2006-01-02")
	title := sanitizeSingleLine(params.Title, maxJournalTitleRunes)
	if title == "" {
		title = "Untitled work item"
	}
	resolution := sanitizeSingleLine(params.Resolution, 40)
	if resolution == "" {
		resolution = "resolved"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "- %s [workitem #%d] %s (%s)", date, params.Number, title, resolution)
	if link := sanitizeSingleLine(params.ExternalLinkRef, 120); link != "" {
		fmt.Fprintf(&b, " · %s", link)
	}
	if actor := sanitizeSingleLine(params.ActorDisplayName, 80); actor != "" {
		fmt.Fprintf(&b, " · by %s", actor)
	}
	return truncateJournalRunes(b.String(), maxJournalLineRunes)
}

// RenderMonthlyJournals groups ordered journal rows by YYYY-MM month key and
// renders deterministic Markdown files for both public API responses and
// runtime agent-memory/journal/YYYY-MM.md projections.
func RenderMonthlyJournals(entries []store.AgentMemoryJournalEntry) ([]httpapi.AgentMemoryJournalMonth, map[string]string) {
	if len(entries) == 0 {
		return []httpapi.AgentMemoryJournalMonth{}, map[string]string{}
	}
	type bucket struct {
		month string
		lines []string
	}
	buckets := make([]*bucket, 0)
	indexByMonth := make(map[string]int)
	for _, entry := range entries {
		idx, ok := indexByMonth[entry.MonthKey]
		if !ok {
			idx = len(buckets)
			indexByMonth[entry.MonthKey] = idx
			buckets = append(buckets, &bucket{month: entry.MonthKey})
		}
		buckets[idx].lines = append(buckets[idx].lines, entry.EntryLine)
	}
	months := make([]httpapi.AgentMemoryJournalMonth, 0, len(buckets))
	byMonth := make(map[string]string, len(buckets))
	for _, b := range buckets {
		markdown := fmt.Sprintf("# Work Journal %s\n\n%s\n", b.month, strings.Join(b.lines, "\n"))
		months = append(months, httpapi.AgentMemoryJournalMonth{
			Month:      b.month,
			Markdown:   markdown,
			EntryCount: len(b.lines),
		})
		byMonth[b.month] = markdown
	}
	return months, byMonth
}

func sanitizeSingleLine(value string, maxRunes int) string {
	collapsed := strings.Join(strings.Fields(value), " ")
	return truncateJournalRunes(collapsed, maxRunes)
}

func truncateJournalRunes(value string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	runes := []rune(value)
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return string(runes[:maxRunes-3]) + "..."
}

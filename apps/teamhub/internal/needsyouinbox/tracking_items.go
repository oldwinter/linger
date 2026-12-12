package needsyouinbox

import (
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// ItemKindTrackingItem identifies a due or overdue personal Tracking Item.
	ItemKindTrackingItem = "tracking_item"
	// dueTrackingItemHorizon includes overdue items plus items due within 24 hours.
	dueTrackingItemHorizon = 24 * time.Hour
)

// TrackingItemEntry represents one overdue or due-soon open Tracking Item
// surfaced inside the unified Needs You inbox.
type TrackingItemEntry struct {
	ID           string
	Kind         string
	Content      string
	DueAt        time.Time
	DueText      *string
	SourceRef    string
	Overdue      bool
	CreatedAt    time.Time
	UpdatedAt    time.Time
	SnoozedUntil *time.Time
	Snoozed      bool
}

func buildTrackingItemEntries(
	rows []store.ListDueTrackingItemsForHumanRow,
	now time.Time,
	includeSnoozed bool,
) []TrackingItemEntry {
	entries := make([]TrackingItemEntry, 0, len(rows))
	for _, row := range rows {
		snoozedUntil, snoozed := evaluateSnooze(row.SnoozedUntil, now)
		if !includeSnoozed && snoozed {
			continue
		}
		var dueText *string
		if row.DueText.Valid && row.DueText.String != "" {
			val := row.DueText.String
			dueText = &val
		}
		dueAt := row.DueAt.Time.UTC()
		entries = append(entries, TrackingItemEntry{
			ID:           row.ID,
			Kind:         row.Kind,
			Content:      row.Content,
			DueAt:        dueAt,
			DueText:      dueText,
			SourceRef:    row.SourceRef,
			Overdue:      !dueAt.After(now),
			CreatedAt:    row.CreatedAt.Time.UTC(),
			UpdatedAt:    row.UpdatedAt.Time.UTC(),
			SnoozedUntil: snoozedUntil,
			Snoozed:      snoozed,
		})
	}
	return entries
}

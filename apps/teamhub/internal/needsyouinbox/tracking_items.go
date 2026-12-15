package needsyouinbox

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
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
	Revision     int64
	Overdue      bool
	CreatedAt    time.Time
	UpdatedAt    time.Time
	SnoozedUntil *time.Time
	Snoozed      bool
}

type dueTrackingItemRow struct {
	ID           string
	Kind         string
	Content      string
	DueAt        pgtype.Timestamptz
	DueText      pgtype.Text
	SourceRef    string
	Revision     int64
	CreatedAt    pgtype.Timestamptz
	UpdatedAt    pgtype.Timestamptz
	SnoozedUntil pgtype.Timestamptz
}

func listDueTrackingItemsForHumanWithRevision(
	ctx context.Context,
	pool *pgxpool.Pool,
	callerActorID, tenantID string,
	dueBefore, now pgtype.Timestamptz,
	includeSnoozed bool,
	pageLimit int32,
) ([]dueTrackingItemRow, error) {
	rows, err := pool.Query(ctx, `
SELECT ti.id,
       ti.kind,
       ti.content,
       ti.due_at,
       ti.due_text,
       ti.source_ref,
       ti.revision,
       ti.created_at,
       ti.updated_at,
       snooze.snoozed_until
FROM memory_index.tracking_items ti
LEFT JOIN needs_you_inbox_snoozes snooze
  ON snooze.tenant_id = ti.tenant_id
 AND snooze.actor_id = $1::text
 AND snooze.item_kind = 'tracking_item'
 AND snooze.item_id = ti.id
WHERE ti.tenant_id = $2::text
  AND ti.owner_actor_id = $1::text
  AND ti.status = 'open'
  AND ti.due_at IS NOT NULL
  AND ti.due_at <= $3::timestamptz
  AND (
      $4::boolean
      OR snooze.snoozed_until IS NULL
      OR snooze.snoozed_until <= $5::timestamptz
  )
ORDER BY ti.due_at ASC, ti.id ASC
LIMIT $6::int`,
		callerActorID, tenantID, dueBefore, includeSnoozed, now, pageLimit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]dueTrackingItemRow, 0)
	for rows.Next() {
		var r dueTrackingItemRow
		if err := rows.Scan(
			&r.ID,
			&r.Kind,
			&r.Content,
			&r.DueAt,
			&r.DueText,
			&r.SourceRef,
			&r.Revision,
			&r.CreatedAt,
			&r.UpdatedAt,
			&r.SnoozedUntil,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func buildTrackingItemEntries(
	rows []dueTrackingItemRow,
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
		rev := row.Revision
		if rev < 1 {
			rev = 1
		}
		entries = append(entries, TrackingItemEntry{
			ID:           row.ID,
			Kind:         row.Kind,
			Content:      row.Content,
			DueAt:        dueAt,
			DueText:      dueText,
			SourceRef:    row.SourceRef,
			Revision:     rev,
			Overdue:      !dueAt.After(now),
			CreatedAt:    row.CreatedAt.Time.UTC(),
			UpdatedAt:    row.UpdatedAt.Time.UTC(),
			SnoozedUntil: snoozedUntil,
			Snoozed:      snoozed,
		})
	}
	return entries
}

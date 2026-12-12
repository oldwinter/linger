package workitem

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// DefaultWaitingWatchdogThreshold is the age after which a stranded waiting
	// Work Item with no active wake trigger is surfaced by the watchdog.
	DefaultWaitingWatchdogThreshold = 72 * time.Hour
	// DefaultWaitingWatchdogInterval is the River periodic interval between
	// scans for stranded waiting Work Items.
	DefaultWaitingWatchdogInterval = 15 * time.Minute
	// DefaultWaitingWatchdogBatchLimit caps how many stranded waiting items one
	// watchdog sweep inspects.
	DefaultWaitingWatchdogBatchLimit int32 = 100
)

// WaitingWatchdogCandidate describes one non-archived waiting Work Item that
// has exceeded the stranded waiting threshold without a wake trigger.
type WaitingWatchdogCandidate struct {
	WorkItemID       string
	TenantID         string
	Number           int64
	Title            string
	WaitReason       string
	WakeSource       string
	CreatedByActorID string
	UpdatedAt        time.Time
}

// WaitingWatchdogWake carries the resolved Room and Actor identity used to wake
// the owning Agent inside the watchdog's commit transaction.
type WaitingWatchdogWake struct {
	TenantID   string
	RoomID     string
	WorkItemID string
	Author     store.Actor
	Agent      store.Actor
	Body       string
}

// WaitingWatchdogWakeFunc optionally enqueues a wake for the owning Agent inside
// the watchdog's PostgreSQL transaction.
type WaitingWatchdogWakeFunc func(ctx context.Context, tx pgx.Tx, wake WaitingWatchdogWake) error

// WaitingWatchdogStore abstracts the PostgreSQL operations used by
// WaitingWatchdog so production sweeps and unit tests share identical logic.
type WaitingWatchdogStore interface {
	DatabaseNow(ctx context.Context) (time.Time, error)
	ListStrandedWaitingWorkItems(ctx context.Context, now, cutoff time.Time, limit int32) ([]WaitingWatchdogCandidate, error)
	NotifyStrandedWaitingWorkItem(ctx context.Context, candidate WaitingWatchdogCandidate, now, cutoff time.Time, threshold time.Duration) (bool, error)
}

// WaitingWatchdogOptions configures threshold, batch size, logging, and wake
// delivery for WaitingWatchdog.
type WaitingWatchdogOptions struct {
	Threshold  time.Duration
	BatchLimit int32
	Logger     *slog.Logger
	WakeFn     WaitingWatchdogWakeFunc
}

// WaitingWatchdogSweepStats summarizes one 72-hour waiting watchdog pass.
type WaitingWatchdogSweepStats struct {
	Scanned  int
	Notified int
	Skipped  int
	Failed   int
}

// WaitingWatchdog scans for waiting Work Items stranded past 72 hours with no
// active wake trigger, appends a system activity note, surfaces them to Needs
// You Inbox, and wakes the owning Agent at most once per waiting period.
type WaitingWatchdog struct {
	store      WaitingWatchdogStore
	threshold  time.Duration
	batchLimit int32
	logger     *slog.Logger
}

// NewWaitingWatchdog constructs a WaitingWatchdog backed by PostgreSQL pool.
func NewWaitingWatchdog(pool *pgxpool.Pool, opts WaitingWatchdogOptions) *WaitingWatchdog {
	var st WaitingWatchdogStore
	if pool != nil {
		st = &pgWaitingWatchdogStore{pool: pool, wakeFn: opts.WakeFn}
	}
	return NewWaitingWatchdogWithStore(st, opts)
}

// NewWaitingWatchdogWithStore constructs a WaitingWatchdog over an injected store.
func NewWaitingWatchdogWithStore(st WaitingWatchdogStore, opts WaitingWatchdogOptions) *WaitingWatchdog {
	threshold := opts.Threshold
	if threshold <= 0 {
		threshold = DefaultWaitingWatchdogThreshold
	}
	batchLimit := opts.BatchLimit
	if batchLimit <= 0 {
		batchLimit = DefaultWaitingWatchdogBatchLimit
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &WaitingWatchdog{
		store:      st,
		threshold:  threshold,
		batchLimit: batchLimit,
		logger:     logger,
	}
}

// Sweep inspects stranded waiting Work Items and notifies each eligible item at
// most once per waiting period.
func (w *WaitingWatchdog) Sweep(ctx context.Context) (WaitingWatchdogSweepStats, error) {
	if w == nil || w.store == nil {
		return WaitingWatchdogSweepStats{}, nil
	}
	now, err := w.store.DatabaseNow(ctx)
	if err != nil {
		return WaitingWatchdogSweepStats{}, err
	}
	cutoff := now.Add(-w.threshold)
	candidates, err := w.store.ListStrandedWaitingWorkItems(ctx, now, cutoff, w.batchLimit)
	if err != nil {
		return WaitingWatchdogSweepStats{}, err
	}
	stats := WaitingWatchdogSweepStats{Scanned: len(candidates)}
	var sweepErrs []error
	for _, candidate := range candidates {
		notified, notifyErr := w.store.NotifyStrandedWaitingWorkItem(ctx, candidate, now, cutoff, w.threshold)
		if notifyErr != nil {
			stats.Failed++
			sweepErrs = append(sweepErrs, notifyErr)
			w.logger.WarnContext(ctx, "work_item.waiting_watchdog_failed",
				"work_item_id", candidate.WorkItemID,
				"tenant_id", candidate.TenantID,
				"error", notifyErr,
			)
			continue
		}
		if !notified {
			stats.Skipped++
			continue
		}
		stats.Notified++
		w.logger.InfoContext(ctx, "work_item.waiting_watchdog_notified",
			"work_item_id", candidate.WorkItemID,
			"tenant_id", candidate.TenantID,
			"number", candidate.Number,
		)
	}
	return stats, errors.Join(sweepErrs...)
}

// FormatWaitingWatchdogNote builds the canonical activity note appended when a
// waiting Work Item crosses the stranded-waiting threshold.
func FormatWaitingWatchdogNote(waitReason string, threshold time.Duration) string {
	hours := int(threshold / time.Hour)
	if hours < 1 {
		hours = 72
	}
	trimmed := strings.TrimSpace(waitReason)
	if trimmed == "" {
		return fmt.Sprintf("Waited %d hours with no active wake trigger.", hours)
	}
	return fmt.Sprintf("Waited %d hours on %q with no active wake trigger.", hours, trimmed)
}

type pgWaitingWatchdogStore struct {
	pool   *pgxpool.Pool
	wakeFn WaitingWatchdogWakeFunc
}

func (s *pgWaitingWatchdogStore) DatabaseNow(ctx context.Context) (time.Time, error) {
	now, err := store.New(s.pool).WorkItemDatabaseNow(ctx)
	if err != nil {
		return time.Time{}, err
	}
	return now.Time.UTC(), nil
}

func (s *pgWaitingWatchdogStore) ListStrandedWaitingWorkItems(
	ctx context.Context,
	now, cutoff time.Time,
	limit int32,
) ([]WaitingWatchdogCandidate, error) {
	rows, err := store.New(s.pool).ListStrandedWaitingWorkItemsForWatchdog(ctx, store.ListStrandedWaitingWorkItemsForWatchdogParams{
		Cutoff:     pgtype.Timestamptz{Time: cutoff.UTC(), Valid: true},
		Now:        pgtype.Timestamptz{Time: now.UTC(), Valid: true},
		BatchLimit: limit,
	})
	if err != nil {
		return nil, err
	}
	out := make([]WaitingWatchdogCandidate, 0, len(rows))
	for _, row := range rows {
		candidate := WaitingWatchdogCandidate{
			WorkItemID:       row.ID,
			TenantID:         row.TenantID,
			Number:           row.Number,
			Title:            row.Title,
			CreatedByActorID: row.CreatedByActorID,
			UpdatedAt:        row.UpdatedAt.Time.UTC(),
		}
		if row.WaitReason.Valid {
			candidate.WaitReason = row.WaitReason.String
		}
		if row.WakeSource.Valid {
			candidate.WakeSource = row.WakeSource.String
		}
		out = append(out, candidate)
	}
	return out, nil
}

func (s *pgWaitingWatchdogStore) NotifyStrandedWaitingWorkItem(
	ctx context.Context,
	candidate WaitingWatchdogCandidate,
	now, cutoff time.Time,
	threshold time.Duration,
) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	queries := store.New(tx)
	locked, err := queries.LockWorkItemForWaitingWatchdog(ctx, candidate.WorkItemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if locked.ArchivedAt.Valid || locked.State != "waiting" || locked.WaitingWatchdogNotifiedAt.Valid {
		return false, nil
	}
	if locked.UpdatedAt.Time.UTC().After(cutoff.UTC()) {
		return false, nil
	}
	if locked.SnoozedUntil.Valid && locked.SnoozedUntil.Time.UTC().After(now.UTC()) {
		return false, nil
	}
	if err := lockDeliveryScope(ctx, tx, queries, locked); err != nil {
		return false, err
	}

	target, hasTarget, err := resolveWatchdogAgentTarget(ctx, queries, locked.TenantID, locked.ID)
	if err != nil {
		return false, err
	}
	actingActorID := locked.CreatedByActorID
	if hasTarget {
		actingActorID = target.AgentActorID
	}

	updated, err := queries.MarkWorkItemWaitingWatchdogNotified(ctx, store.MarkWorkItemWaitingWatchdogNotifiedParams{
		NotifiedAt: pgtype.Timestamptz{Time: now.UTC(), Valid: true},
		ID:         locked.ID,
		TenantID:   locked.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}

	waitReason := ""
	if locked.WaitReason.Valid {
		waitReason = strings.TrimSpace(locked.WaitReason.String)
	}
	hoursWaited := int(now.UTC().Sub(locked.UpdatedAt.Time.UTC()) / time.Hour)
	if hoursWaited < 1 {
		hoursWaited = int(threshold / time.Hour)
		if hoursWaited < 1 {
			hoursWaited = 1
		}
	}
	note := FormatWaitingWatchdogNote(waitReason, threshold)
	detailsPayload := map[string]any{
		"note":         note,
		"hours_waited": hoursWaited,
	}
	if waitReason != "" {
		detailsPayload["wait_reason"] = waitReason
	}
	detailsJSON, err := json.Marshal(detailsPayload)
	if err != nil {
		return false, err
	}
	if err := createActivityWithDetails(ctx, queries, updated.ID, updated.TenantID, "waiting_watchdog_notified", actingActorID, "", "", detailsJSON); err != nil {
		return false, err
	}

	items, err := loadItems(ctx, queries, []store.WorkItem{updated})
	if err != nil {
		return false, err
	}
	if err := appendChangedEvents(ctx, queries, items[0], actingActorID); err != nil {
		return false, err
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: updated.TenantID,
		Resource: realtime.InvalidateWorkItems,
		ID:       updated.TenantID,
	}); err != nil {
		return false, err
	}

	if s.wakeFn != nil && hasTarget {
		roomID := target.DirectRoomID
		if items[0].OriginRoomID != nil && *items[0].OriginRoomID != "" {
			roomID = *items[0].OriginRoomID
		}
		if roomID != "" {
			actors, actorErr := resolveActors(ctx, queries, updated.TenantID, []string{target.AgentActorID, target.SponsorActorID})
			if actorErr == nil {
				wakeBody := fmt.Sprintf("Work Item #%d (%s): %s", updated.Number, updated.Title, note)
				if wakeErr := s.wakeFn(ctx, tx, WaitingWatchdogWake{
					TenantID:   updated.TenantID,
					RoomID:     roomID,
					WorkItemID: updated.ID,
					Author:     actors[target.SponsorActorID],
					Agent:      actors[target.AgentActorID],
					Body:       wakeBody,
				}); wakeErr != nil {
					return false, wakeErr
				}
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return true, nil
}

func resolveWatchdogAgentTarget(
	ctx context.Context,
	queries *store.Queries,
	tenantID, workItemID string,
) (store.GetWorkItemWatchdogAgentTargetRow, bool, error) {
	row, err := queries.GetWorkItemWatchdogAgentTarget(ctx, store.GetWorkItemWatchdogAgentTargetParams{
		WorkItemID: workItemID,
		TenantID:   tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return row, false, nil
	}
	if err != nil {
		return row, false, err
	}
	return row, true, nil
}

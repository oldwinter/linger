// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package activitysummary

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// PostgresStore persists activity group summaries in PostgreSQL and publishes
// room-activity-summaries invalidation hints atomically on commit.
type PostgresStore struct {
	pool *pgxpool.Pool
}

// NewPostgresStore creates a PostgreSQL-backed Store.
func NewPostgresStore(pool *pgxpool.Pool) *PostgresStore {
	return &PostgresStore{pool: pool}
}

// GetByKeys reads cached summaries for one Tenant and Room.
func (s *PostgresStore) GetByKeys(ctx context.Context, tenantID, roomID string, keys []string) (map[string]Summary, error) {
	if s == nil || s.pool == nil || len(keys) == 0 {
		return map[string]Summary{}, nil
	}
	rows, err := store.New(s.pool).GetActivityGroupSummariesByKeys(ctx, store.GetActivityGroupSummariesByKeysParams{
		TenantID: tenantID,
		RoomID:   roomID,
		Column3:  keys,
	})
	if err != nil {
		return nil, err
	}
	out := make(map[string]Summary, len(rows))
	for _, row := range rows {
		out[row.SegmentKey] = Summary{
			Zh:    row.SummaryZh,
			En:    row.SummaryEn,
			Model: row.Model,
		}
	}
	return out, nil
}

// GetByKey reads a single cached summary row for double-check before generation.
func (s *PostgresStore) GetByKey(ctx context.Context, tenantID, roomID, segmentKey string) (Summary, bool, error) {
	if s == nil || s.pool == nil {
		return Summary{}, false, nil
	}
	row, err := store.New(s.pool).GetActivityGroupSummaryByKey(ctx, store.GetActivityGroupSummaryByKeyParams{
		TenantID:   tenantID,
		RoomID:     roomID,
		SegmentKey: segmentKey,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Summary{}, false, nil
	}
	if err != nil {
		return Summary{}, false, err
	}
	return Summary{
		Zh:    row.SummaryZh,
		En:    row.SummaryEn,
		Model: row.Model,
	}, true, nil
}

// UpsertAndNotify persists one summary and notifies Room SSE subscribers in the
// same transaction so clients only refetch after commit.
func (s *PostgresStore) UpsertAndNotify(ctx context.Context, row StoredSummary) error {
	if s == nil || s.pool == nil {
		return nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	queries := store.New(tx)
	if err := queries.UpsertActivityGroupSummary(ctx, store.UpsertActivityGroupSummaryParams{
		TenantID:       row.TenantID,
		RoomID:         row.RoomID,
		SegmentKey:     row.SegmentKey,
		EntrySignature: row.EntrySignature,
		SummaryZh:      row.Summary.Zh,
		SummaryEn:      row.Summary.En,
		Model:          row.Summary.Model,
	}); err != nil {
		return err
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: row.TenantID,
		Resource: realtime.InvalidateRoomActivitySummaries,
		ID:       row.RoomID,
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

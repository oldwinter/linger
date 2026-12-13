package cache

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/helpers"
)

// ReplaceHelpers atomically replaces the cached helper mirror for tenantID and
// refreshes FTS5 index entries so helpers archived or removed on another device
// never linger as stale active entries.
func (s *Store) ReplaceHelpers(ctx context.Context, tenantID string, items []helpers.Helper) error {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return nil
	}
	stmts := make([]Statement, 0, len(items)*3+2)
	// Remove old FTS rows for helpers in this tenant before replacing.
	stmts = append(stmts,
		Statement{
			SQL: `DELETE FROM search_fts WHERE entity_type='helper' AND entity_id IN (
				SELECT helper_id FROM helpers_cache WHERE tenant_id = ?
			)`,
			Args: []any{tid},
		},
		Statement{SQL: `DELETE FROM helpers_cache WHERE tenant_id = ?`, Args: []any{tid}},
	)
	for _, h := range items {
		hid := strings.TrimSpace(h.ID)
		if hid == "" {
			continue
		}
		if strings.TrimSpace(h.TenantID) == "" {
			h.TenantID = tid
		}
		raw, err := json.Marshal(h)
		if err != nil {
			return err
		}
		archived := int64(0)
		if h.IsArchived() {
			archived = 1
		}
		updated := h.UpdatedAt
		if updated.IsZero() {
			updated = time.Now().UTC()
		}
		searchBody := buildHelperSearchBody(h)
		stmts = append(stmts,
			Statement{
				SQL: `INSERT INTO helpers_cache(tenant_id, helper_id, kind, name, archived, payload_json, updated_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?)`,
				Args: []any{tid, hid, string(h.Kind), h.Name, archived, string(raw), updated.UTC().Format(time.RFC3339Nano)},
			},
			Statement{
				SQL:  `INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('helper', ?, ?, ?, ?)`,
				Args: []any{hid, h.RoomID, h.Name, searchBody},
			},
		)
	}
	return s.db.Transaction(ctx, stmts)
}

// ListHelpers returns all cached helpers (active and archived) for tenantID.
func (s *Store) ListHelpers(ctx context.Context, tenantID string) ([]helpers.Helper, error) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return nil, nil
	}
	rows, err := s.db.Query(
		ctx,
		`SELECT payload_json FROM helpers_cache WHERE tenant_id = ? ORDER BY archived ASC, updated_at DESC`,
		tid,
	)
	if err != nil {
		return nil, err
	}
	out := make([]helpers.Helper, 0, len(rows.Values))
	for _, row := range rows.Values {
		raw, _ := row[0].(string)
		var h helpers.Helper
		if json.Unmarshal([]byte(raw), &h) == nil && strings.TrimSpace(h.ID) != "" {
			out = append(out, h)
		}
	}
	return out, nil
}

// SaveRecoveredDraft persists an offline-queued message that was quarantined
// because its target helper or room was archived on another device. It uses
// idempotency_key uniqueness so repeated sync passes never create duplicates.
func (s *Store) SaveRecoveredDraft(ctx context.Context, draft helpers.RecoveredDraft) error {
	tid := strings.TrimSpace(draft.TenantID)
	text := strings.TrimSpace(draft.Text)
	if tid == "" || text == "" {
		return errors.New("cache: tenant_id and text are required for recovered draft")
	}
	id := strings.TrimSpace(draft.ID)
	ikey := strings.TrimSpace(draft.IdempotencyKey)
	if ikey == "" {
		ikey = id
	}
	if id == "" {
		id = ikey
	}
	if id == "" {
		return errors.New("cache: id or idempotency_key is required for recovered draft")
	}
	createdAt := draft.CreatedAt
	if createdAt.IsZero() {
		createdAt = time.Now().UTC()
	}
	reason := strings.TrimSpace(draft.ReasonCode)
	if reason == "" {
		reason = "helper_archived"
	}
	return s.db.Execute(
		ctx,
		`INSERT OR IGNORE INTO helper_recovered_drafts(id, tenant_id, helper_id, room_id, idempotency_key, text, reason_code, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		id, tid, strings.TrimSpace(draft.HelperID), strings.TrimSpace(draft.RoomID), ikey, text, reason, createdAt.UTC().Format(time.RFC3339Nano),
	)
}

// ListRecoveredDrafts returns all quarantined offline drafts for tenantID.
func (s *Store) ListRecoveredDrafts(ctx context.Context, tenantID string) ([]helpers.RecoveredDraft, error) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return nil, nil
	}
	rows, err := s.db.Query(
		ctx,
		`SELECT id, tenant_id, helper_id, room_id, idempotency_key, text, reason_code, created_at
		 FROM helper_recovered_drafts
		 WHERE tenant_id = ?
		 ORDER BY created_at DESC`,
		tid,
	)
	if err != nil {
		return nil, err
	}
	out := make([]helpers.RecoveredDraft, 0, len(rows.Values))
	for _, row := range rows.Values {
		id, _ := row[0].(string)
		tenant, _ := row[1].(string)
		hid, _ := row[2].(string)
		rid, _ := row[3].(string)
		ikey, _ := row[4].(string)
		text, _ := row[5].(string)
		reason, _ := row[6].(string)
		createdStr, _ := row[7].(string)
		createdAt, _ := time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, helpers.RecoveredDraft{
			ID:             id,
			TenantID:       tenant,
			HelperID:       hid,
			RoomID:         rid,
			IdempotencyKey: ikey,
			Text:           text,
			ReasonCode:     reason,
			CreatedAt:      createdAt,
		})
	}
	return out, nil
}

// DismissRecoveredDraft deletes a recovered draft once the user copies or dismisses it.
func (s *Store) DismissRecoveredDraft(ctx context.Context, tenantID, draftID string) error {
	tid := strings.TrimSpace(tenantID)
	did := strings.TrimSpace(draftID)
	if tid == "" || did == "" {
		return nil
	}
	return s.db.Execute(ctx, `DELETE FROM helper_recovered_drafts WHERE tenant_id = ? AND id = ?`, tid, did)
}

func buildHelperSearchBody(h helpers.Helper) string {
	parts := make([]string, 0, 4+len(h.Goals)+len(h.Sources))
	if strings.TrimSpace(h.Description) != "" {
		parts = append(parts, h.Description)
	}
	if strings.TrimSpace(h.Rule) != "" {
		parts = append(parts, h.Rule)
	}
	if strings.TrimSpace(h.LatestSummary) != "" {
		parts = append(parts, h.LatestSummary)
	}
	for _, g := range h.Goals {
		if strings.TrimSpace(g.Title) != "" {
			parts = append(parts, g.Title)
		}
		if strings.TrimSpace(g.Summary) != "" {
			parts = append(parts, g.Summary)
		}
	}
	for _, src := range h.Sources {
		if strings.TrimSpace(src.Title) != "" {
			parts = append(parts, src.Title)
		}
		if strings.TrimSpace(src.Content) != "" {
			parts = append(parts, src.Content)
		}
	}
	return strings.Join(parts, "\n")
}

package cache

import (
	"context"
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"sort"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// RoutinePages retains the source Room of each response. A shared routine can
// have the same ID (and canonical RoomID) in more than one Room's list.
type RoutinePages map[string][]api.Routine

// Visible returns one current copy per ID, independent of response order.
func (pages RoutinePages) Visible() []api.Routine {
	byID := make(map[string]api.Routine)
	for _, room := range slices.Sorted(maps.Keys(pages)) {
		for _, rt := range pages[room] {
			prev, ok := byID[rt.ID]
			if !ok || rt.Revision > prev.Revision || (rt.Revision == prev.Revision && rt.UpdatedAt.After(prev.UpdatedAt)) {
				byID[rt.ID] = rt
			}
		}
	}
	out := slices.Collect(maps.Values(byID))
	sort.Slice(out, func(i, j int) bool {
		if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].UpdatedAt.After(out[j].UpdatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// RoutinePages reads only the active tenant within this host database.
func (s *Store) RoutinePages(ctx context.Context, tenant string) (RoutinePages, error) {
	pages := RoutinePages{}
	rows, err := s.db.Query(ctx, `SELECT room_id, payload_json FROM routine_pages WHERE tenant_id=?`, tenant)
	if err != nil {
		return nil, err
	}
	for _, r := range rows.Values {
		var items []api.Routine
		if err := json.Unmarshal([]byte(r[1].(string)), &items); err != nil {
			return nil, err
		}
		pages[r[0].(string)] = items
	}
	return pages, nil
}

const deleteRoutineEmbedding = "DELETE FROM entity_embeddings WHERE entity_type='routine' AND entity_id=?"

// SyncRoutines commits source changes and the active tenant's searchable view
// together. Other tenants keep their own source pages, never searchable here.
func (s *Store) SyncRoutines(ctx context.Context, tenant string, pages RoutinePages, visible []api.Routine) error {
	oldPages, err := s.RoutinePages(ctx, tenant)
	if err != nil {
		return err
	}
	existing, err := s.ListRoutines(ctx)
	if err != nil {
		return err
	}
	var stmts []Statement
	for room := range oldPages {
		if _, ok := pages[room]; !ok {
			stmts = append(stmts, Statement{SQL: "DELETE FROM routine_pages WHERE tenant_id=? AND room_id=?", Args: []any{tenant, room}})
		}
	}
	for room, rows := range pages {
		if old, ok := oldPages[room]; ok && reflect.DeepEqual(old, rows) {
			continue
		}
		data, err := json.Marshal(rows)
		if err != nil {
			return err
		}
		stmts = append(stmts, Statement{SQL: "INSERT OR REPLACE INTO routine_pages(tenant_id, room_id, payload_json) VALUES (?, ?, ?)", Args: []any{tenant, room, string(data)}})
	}
	previous := make(map[string]api.Routine, len(existing))
	for _, rt := range existing {
		previous[rt.ID] = rt
	}
	for _, rt := range visible {
		if old, ok := previous[rt.ID]; ok && reflect.DeepEqual(old, rt) {
			delete(previous, rt.ID)
			continue
		}
		delete(previous, rt.ID)
		raw, err := json.Marshal(rt)
		if err != nil {
			return err
		}
		enabledInt := 0
		if rt.Enabled {
			enabledInt = 1
		}
		stmts = append(stmts,
			Statement{
				SQL: `INSERT INTO routines(routine_id, room_id, name, instruction, enabled, payload_json, updated_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?)
				      ON CONFLICT(routine_id) DO UPDATE SET
				        room_id=excluded.room_id, name=excluded.name, instruction=excluded.instruction, enabled=excluded.enabled,
				        payload_json=excluded.payload_json, updated_at=excluded.updated_at`,
				Args: []any{rt.ID, rt.RoomID, rt.Name, rt.Instruction, enabledInt, string(raw), rt.UpdatedAt.UTC().Format(time.RFC3339Nano)},
			},
			Statement{SQL: `DELETE FROM search_fts WHERE entity_type='routine' AND entity_id=?`, Args: []any{rt.ID}},
			Statement{SQL: `INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('routine', ?, ?, ?, ?)`, Args: []any{rt.ID, rt.RoomID, rt.Name, rt.Instruction}},
		)
		stmts = append(stmts, Statement{SQL: deleteRoutineEmbedding, Args: []any{rt.ID}})
		if embStmt, ok := s.buildEmbeddingStatement("routine", rt.ID, rt.RoomID, rt.Name, rt.Instruction); ok {
			stmts = append(stmts, embStmt)
		}
	}

	for id := range previous {
		stmts = append(stmts,
			Statement{SQL: "DELETE FROM routines WHERE routine_id=?", Args: []any{id}},
			Statement{SQL: "DELETE FROM search_fts WHERE entity_type='routine' AND entity_id=?", Args: []any{id}},
			Statement{SQL: deleteRoutineEmbedding, Args: []any{id}},
		)
	}
	if len(stmts) == 0 {
		return nil
	}
	return s.db.Transaction(ctx, stmts)
}

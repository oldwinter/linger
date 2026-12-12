package cache

import "context"

// DeleteRoutine removes a deleted routine and its offline search entries.
func (s *Store) DeleteRoutine(ctx context.Context, id string) error {
	return s.db.Transaction(ctx, []Statement{
		{SQL: "DELETE FROM routines WHERE routine_id=?", Args: []any{id}},
		{SQL: "DELETE FROM search_fts WHERE entity_type='routine' AND entity_id=?", Args: []any{id}},
		{SQL: "DELETE FROM entity_embeddings WHERE entity_type='routine' AND entity_id=?", Args: []any{id}},
	})
}

package cache

import (
	"context"
	"encoding/json"
	"strings"
)

// DeleteMessages atomically removes withdrawn or hidden messages from the
// cached messages table, FTS5 search index, and local embedding store so
// retracted plaintext can never resurface offline or via search.
func (s *Store) DeleteMessages(ctx context.Context, roomID string, messageIDs []string) error {
	if s == nil || s.db == nil || len(messageIDs) == 0 {
		return nil
	}
	cleanRoom := strings.TrimSpace(roomID)
	seen := make(map[string]struct{}, len(messageIDs))
	stmts := make([]Statement, 0, len(messageIDs)*3)
	for _, rawID := range messageIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		if cleanRoom != "" {
			stmts = append(stmts, Statement{
				SQL:  `DELETE FROM messages WHERE message_id = ? AND room_id = ?`,
				Args: []any{id, cleanRoom},
			})
		} else {
			stmts = append(stmts, Statement{
				SQL:  `DELETE FROM messages WHERE message_id = ?`,
				Args: []any{id},
			})
		}
		stmts = append(stmts,
			Statement{
				SQL:  `DELETE FROM search_fts WHERE entity_type='message' AND entity_id=?`,
				Args: []any{id},
			},
			Statement{
				SQL:  `DELETE FROM entity_embeddings WHERE entity_type='message' AND entity_id = ?`,
				Args: []any{id},
			},
		)
	}
	if len(stmts) == 0 {
		return nil
	}
	return s.db.Transaction(ctx, stmts)
}

// UpdateOutboxPayload replaces payload_json for an existing outbox entry while
// preserving its FIFO id, idempotency_key, attempts, and created_at metadata.
func (s *Store) UpdateOutboxPayload(ctx context.Context, id int64, payload any) error {
	if s == nil || s.db == nil || id <= 0 {
		return nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return s.db.Execute(ctx, `UPDATE outbox_queue SET payload_json = ? WHERE id = ?`, string(raw), id)
}

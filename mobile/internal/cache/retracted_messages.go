package cache

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// DeleteMessages atomically removes withdrawn or hidden messages and scrubs
// surviving context previews and room latest-message previews in SQLite.
func (s *Store) DeleteMessages(ctx context.Context, roomID string, messageIDs []string) error {
	return s.ScrubRetractedRoomData(ctx, roomID, messageIDs, nil)
}

// ScrubRetractedRoomData atomically deletes withdrawn messages (plus their FTS5
// and embedding rows), strips references to withdrawn messages from surviving
// cached messages (reply_to_message_id and context_messages) in roomID, and
// rolls back rooms.payload_json latest_message so retracted plaintext never
// survives a cache close and reopen.
func (s *Store) ScrubRetractedRoomData(ctx context.Context, roomID string, messageIDs []string, updatedRoom *api.RoomListItem) error {
	if s == nil || s.db == nil || len(messageIDs) == 0 {
		return nil
	}
	cleanRoom := strings.TrimSpace(roomID)
	withdrawn := make(map[string]bool, len(messageIDs))
	uniqueIDs := make([]string, 0, len(messageIDs))
	for _, rawID := range messageIDs {
		id := strings.TrimSpace(rawID)
		if id == "" || withdrawn[id] {
			continue
		}
		withdrawn[id] = true
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) == 0 {
		return nil
	}

	stmts := make([]Statement, 0, len(uniqueIDs)*3+8)
	for _, id := range uniqueIDs {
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

	var newestSurviving *api.Message
	if cleanRoom != "" {
		existingMsgs, err := s.ListMessages(ctx, cleanRoom, 10000)
		if err != nil {
			return err
		}
		for i := range existingMsgs {
			m := existingMsgs[i]
			if withdrawn[m.ID] {
				continue
			}
			changed := false
			if m.ReplyToMessageID != nil && withdrawn[strings.TrimSpace(*m.ReplyToMessageID)] {
				m.ReplyToMessageID = nil
				changed = true
			}
			if len(m.ContextMessages) > 0 {
				kept := make([]api.MessageContextPreview, 0, len(m.ContextMessages))
				for _, preview := range m.ContextMessages {
					if withdrawn[strings.TrimSpace(preview.MessageID)] {
						changed = true
						continue
					}
					kept = append(kept, preview)
				}
				if changed {
					m.ContextMessages = kept
				}
			}
			copyMsg := m
			newestSurviving = &copyMsg
			if !changed {
				continue
			}
			raw, mErr := json.Marshal(m)
			if mErr != nil {
				return mErr
			}
			var seq int64
			if m.RoomSeq != nil {
				seq = *m.RoomSeq
			}
			stmts = append(stmts,
				Statement{
					SQL: `INSERT INTO messages(message_id, room_id, room_seq, author_name, raw_message, payload_json, created_at)
					      VALUES (?, ?, ?, ?, ?, ?, ?)
					      ON CONFLICT(message_id) DO UPDATE SET
					        room_seq=excluded.room_seq, author_name=excluded.author_name,
					        raw_message=excluded.raw_message, payload_json=excluded.payload_json`,
					Args: []any{m.ID, m.RoomID, seq, m.Author.DisplayName, m.RawMessage, string(raw), m.CreatedAt.UTC().Format(time.RFC3339Nano)},
				},
				Statement{SQL: `DELETE FROM search_fts WHERE entity_type='message' AND entity_id=?`, Args: []any{m.ID}},
				Statement{SQL: `INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('message', ?, ?, ?, ?)`, Args: []any{m.ID, m.RoomID, m.Author.DisplayName, m.RawMessage}},
			)
			if embStmt, ok := s.buildEmbeddingStatement("message", m.ID, m.RoomID, m.Author.DisplayName, m.RawMessage); ok {
				stmts = append(stmts, embStmt)
			}
		}

		var roomToPersist *api.RoomListItem
		if updatedRoom != nil && updatedRoom.ID == cleanRoom {
			cp := *updatedRoom
			if cp.LatestMessage != nil && withdrawn[strings.TrimSpace(cp.LatestMessage.ID)] {
				cp.LatestMessage = latestSummaryFromMessage(newestSurviving)
			}
			roomToPersist = &cp
		} else if cachedRoom, found, rErr := s.getRoomByID(ctx, cleanRoom); rErr != nil {
			return rErr
		} else if found && cachedRoom.LatestMessage != nil && withdrawn[strings.TrimSpace(cachedRoom.LatestMessage.ID)] {
			cachedRoom.LatestMessage = latestSummaryFromMessage(newestSurviving)
			roomToPersist = &cachedRoom
		}

		if roomToPersist != nil {
			rawRoom, rErr := json.Marshal(*roomToPersist)
			if rErr != nil {
				return rErr
			}
			desc := ""
			if roomToPersist.Description != nil {
				desc = *roomToPersist.Description
			}
			stmts = append(stmts,
				Statement{
					SQL: `INSERT INTO rooms(room_id, tenant_id, name, kind, latest_room_seq, read_through_room_seq, unread_count, payload_json, updated_at)
					      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					      ON CONFLICT(room_id) DO UPDATE SET
					        name=excluded.name, kind=excluded.kind, latest_room_seq=excluded.latest_room_seq,
					        read_through_room_seq=excluded.read_through_room_seq, unread_count=excluded.unread_count,
					        payload_json=excluded.payload_json, updated_at=excluded.updated_at`,
					Args: []any{
						roomToPersist.ID,
						roomToPersist.TenantID,
						roomToPersist.Name,
						roomToPersist.Kind,
						roomToPersist.LatestRoomSeq,
						roomToPersist.ReadThroughRoomSeq,
						roomToPersist.UnreadMessageCount,
						string(rawRoom),
						roomToPersist.UpdatedAt.UTC().Format(time.RFC3339Nano),
					},
				},
				Statement{SQL: `DELETE FROM search_fts WHERE entity_type='room' AND entity_id=?`, Args: []any{roomToPersist.ID}},
				Statement{SQL: `INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('room', ?, ?, ?, ?)`, Args: []any{roomToPersist.ID, roomToPersist.ID, roomToPersist.Name, desc}},
			)
		}
	}

	return s.db.Transaction(ctx, stmts)
}

func latestSummaryFromMessage(m *api.Message) *api.LatestMessageSummary {
	if m == nil {
		return nil
	}
	var seq int64
	if m.RoomSeq != nil {
		seq = *m.RoomSeq
	}
	return &api.LatestMessageSummary{
		ID:          m.ID,
		RoomSeq:     seq,
		RawMessage:  m.RawMessage,
		MessageKind: m.MessageKind,
		Author:      m.Author,
		CreatedAt:   m.CreatedAt,
	}
}

func (s *Store) getRoomByID(ctx context.Context, roomID string) (api.RoomListItem, bool, error) {
	rows, err := s.db.Query(ctx, `SELECT payload_json FROM rooms WHERE room_id = ?`, roomID)
	if err != nil {
		return api.RoomListItem{}, false, err
	}
	if len(rows.Values) == 0 {
		return api.RoomListItem{}, false, nil
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		return api.RoomListItem{}, false, nil
	}
	var item api.RoomListItem
	if err := json.Unmarshal([]byte(raw), &item); err != nil {
		return api.RoomListItem{}, false, err
	}
	return item, true, nil
}

// GetOutboxItem fetches a single outbox row by id so in-flight drains can verify
// whether the row was dropped or sanitized concurrently before POSTing.
func (s *Store) GetOutboxItem(ctx context.Context, id int64) (OutboxItem, bool, error) {
	if s == nil || s.db == nil || id <= 0 {
		return OutboxItem{}, false, nil
	}
	rows, err := s.db.Query(ctx, `SELECT id, idempotency_key, kind, target_id, payload_json, created_at, attempts, last_error FROM outbox_queue WHERE id = ?`, id)
	if err != nil {
		return OutboxItem{}, false, err
	}
	if len(rows.Values) == 0 {
		return OutboxItem{}, false, nil
	}
	row := rows.Values[0]
	rowID, _ := row[0].(int64)
	ikey, _ := row[1].(string)
	kind, _ := row[2].(string)
	target, _ := row[3].(string)
	payload, _ := row[4].(string)
	createdStr, _ := row[5].(string)
	attempts, _ := row[6].(int64)
	lastErr, _ := row[7].(string)
	createdAt, _ := time.Parse(time.RFC3339Nano, createdStr)
	return OutboxItem{
		ID:             rowID,
		IdempotencyKey: ikey,
		Kind:           kind,
		TargetID:       target,
		PayloadJSON:    payload,
		CreatedAt:      createdAt,
		Attempts:       int(attempts),
		LastError:      lastErr,
	}, true, nil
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

// SaveRoomDraftMeta persists workspace-scoped room draft text and quote provenance
// in SQLite so retracted quotes remain strippable across app relaunches.
func (s *Store) SaveRoomDraftMeta(ctx context.Context, roomID string, payload any) error {
	if s == nil || s.db == nil {
		return nil
	}
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return s.db.Execute(
		ctx,
		`INSERT INTO room_draft_meta(room_id, payload_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(room_id) DO UPDATE SET payload_json=excluded.payload_json, updated_at=excluded.updated_at`,
		rid,
		string(raw),
		time.Now().UTC().Format(time.RFC3339Nano),
	)
}

// DeleteRoomDraftMeta removes persisted draft provenance for roomID.
func (s *Store) DeleteRoomDraftMeta(ctx context.Context, roomID string) error {
	if s == nil || s.db == nil {
		return nil
	}
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return nil
	}
	return s.db.Execute(ctx, `DELETE FROM room_draft_meta WHERE room_id = ?`, rid)
}

// ListRoomDraftMeta loads all persisted room draft provenance payloads for the workspace.
func (s *Store) ListRoomDraftMeta(ctx context.Context) (map[string]string, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(ctx, `SELECT room_id, payload_json FROM room_draft_meta`)
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) < 2 {
			continue
		}
		rid, _ := row[0].(string)
		raw, _ := row[1].(string)
		if rid != "" && raw != "" {
			out[rid] = raw
		}
	}
	return out, nil
}

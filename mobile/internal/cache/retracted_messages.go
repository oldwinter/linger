package cache

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

const retractedIDQueryChunkSize = 500

// DeleteMessages atomically removes withdrawn or hidden messages and scrubs
// surviving context previews and room latest-message previews in SQLite.
func (s *Store) DeleteMessages(ctx context.Context, roomID string, messageIDs []string) error {
	return s.ScrubRetractedRoomData(ctx, roomID, messageIDs, nil)
}

// ScrubRetractedRoomData atomically deletes withdrawn messages (plus their FTS5
// and embedding rows), strips references to withdrawn messages from surviving
// cached messages (reply_to_message_id and context_messages), and rolls back
// rooms.payload_json latest_message so retracted plaintext never survives a
// cache close and reopen. When roomID is empty, every room owning or still
// referencing any withdrawn message ID is discovered and scrubbed inside the
// same transaction.
func (s *Store) ScrubRetractedRoomData(ctx context.Context, roomID string, messageIDs []string, updatedRoom *api.RoomListItem) error {
	scrubbedSurviving, err := s.ScrubRetractedRoomDataWithoutEmbedding(ctx, roomID, messageIDs, updatedRoom)
	if err != nil || len(scrubbedSurviving) == 0 {
		return err
	}
	recs := s.ComputeMessageEmbeddings(scrubbedSurviving)
	if len(recs) == 0 {
		return nil
	}
	byRoom := make(map[string][]EmbeddingRecord)
	for _, rec := range recs {
		byRoom[rec.RoomID] = append(byRoom[rec.RoomID], rec)
	}
	for rid, roomRecs := range byRoom {
		_ = s.UpsertMessageEmbeddingsIfPresent(ctx, rid, roomRecs)
	}
	return nil
}

// ScrubRetractedRoomDataWithoutEmbedding runs the pure-SQLite atomic retraction
// scrub transaction without calling any embedder callback (safe to invoke under
// cacheWriteMu.Lock without blocking on slow loopback HTTP), deleting stale
// entity_embeddings for scrubbed surviving rows and returning those rows so the
// caller can refresh vectors outside cacheWriteMu.
func (s *Store) ScrubRetractedRoomDataWithoutEmbedding(ctx context.Context, roomID string, messageIDs []string, updatedRoom *api.RoomListItem) ([]api.Message, error) {
	if s == nil || s.db == nil || len(messageIDs) == 0 {
		return nil, nil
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
		return nil, nil
	}

	var scrubbedSurviving []api.Message
	err := s.runInTx(ctx, func(tx txSession) error {
		var (
			targetRooms []string
			err         error
		)
		if cleanRoom != "" {
			targetRooms = []string{cleanRoom}
		} else {
			targetRooms, err = collectAffectedRoomsForRetractionTx(ctx, tx, uniqueIDs, withdrawn, updatedRoom)
			if err != nil {
				return err
			}
		}

		scrubStmts := make([]Statement, 0, len(targetRooms)*4)
		for _, rid := range targetRooms {
			roomStmts, roomSurviving, err := s.collectScrubRoomStatementsTx(ctx, tx, rid, withdrawn, updatedRoom)
			if err != nil {
				return err
			}
			scrubStmts = append(scrubStmts, roomStmts...)
			scrubbedSurviving = append(scrubbedSurviving, roomSurviving...)
		}

		for _, stmt := range scrubStmts {
			if err := tx.Execute(ctx, stmt.SQL, stmt.Args...); err != nil {
				return err
			}
		}

		for _, id := range uniqueIDs {
			if cleanRoom != "" {
				if err := tx.Execute(ctx, `DELETE FROM messages WHERE message_id = ? AND room_id = ?`, id, cleanRoom); err != nil {
					return err
				}
			} else {
				if err := tx.Execute(ctx, `DELETE FROM messages WHERE message_id = ?`, id); err != nil {
					return err
				}
			}
			if err := tx.Execute(ctx, `DELETE FROM search_fts WHERE entity_type='message' AND entity_id=?`, id); err != nil {
				return err
			}
			if err := tx.Execute(ctx, `DELETE FROM entity_embeddings WHERE entity_type='message' AND entity_id = ?`, id); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return scrubbedSurviving, nil
}

type bufferedTx struct {
	db    DB
	stmts []Statement
}

func (b *bufferedTx) Query(ctx context.Context, sql string, args ...any) (Rows, error) {
	return b.db.Query(ctx, sql, args...)
}

func (b *bufferedTx) Execute(ctx context.Context, sql string, args ...any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	b.stmts = append(b.stmts, Statement{SQL: sql, Args: args})
	return nil
}

func runBufferedTx(ctx context.Context, db DB, fn func(tx txSession) error) error {
	b := &bufferedTx{db: db}
	if err := fn(b); err != nil {
		return err
	}
	if len(b.stmts) == 0 {
		return nil
	}
	return db.Transaction(ctx, b.stmts)
}

func (s *Store) runInTx(ctx context.Context, fn func(tx txSession) error) error {
	if runner, ok := s.db.(txRunner); ok {
		return runner.runTx(ctx, fn)
	}
	return runBufferedTx(ctx, s.db, fn)
}

func collectAffectedRoomsForRetractionTx(
	ctx context.Context,
	tx txSession,
	uniqueIDs []string,
	withdrawn map[string]bool,
	updatedRoom *api.RoomListItem,
) ([]string, error) {
	roomSet := make(map[string]struct{})
	addRoom := func(raw string) {
		if strings.TrimSpace(raw) == "" {
			return
		}
		roomSet[raw] = struct{}{}
	}
	if updatedRoom != nil {
		addRoom(strings.TrimSpace(updatedRoom.ID))
	}

	// Collect rooms owning the messages being deleted before DELETE runs.
	for start := 0; start < len(uniqueIDs); start += retractedIDQueryChunkSize {
		end := min(start+retractedIDQueryChunkSize, len(uniqueIDs))
		chunk := uniqueIDs[start:end]
		placeholders := strings.Repeat("?,", len(chunk))
		placeholders = placeholders[:len(placeholders)-1]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		rows, err := tx.Query(ctx, `SELECT DISTINCT room_id FROM messages WHERE message_id IN (`+placeholders+`)`, args...)
		if err != nil {
			return nil, err
		}
		for _, row := range rows.Values {
			if len(row) == 0 {
				continue
			}
			if rid, ok := row[0].(string); ok {
				addRoom(rid)
			}
		}
	}

	// Orphan-reference defense: discover rooms whose cached latest_message still
	// points at any withdrawn ID even if that message row is absent from messages.
	roomRows, err := tx.Query(ctx, `SELECT room_id, payload_json FROM rooms`)
	if err != nil {
		return nil, err
	}
	type roomLatestRef struct {
		ID            string `json:"id"`
		LatestMessage *struct {
			ID string `json:"id"`
		} `json:"latest_message"`
	}
	for _, row := range roomRows.Values {
		if len(row) < 2 {
			continue
		}
		rid, _ := row[0].(string)
		raw, ok := row[1].(string)
		if !ok || raw == "" {
			continue
		}
		var ref roomLatestRef
		if json.Unmarshal([]byte(raw), &ref) != nil {
			continue
		}
		if ref.LatestMessage != nil && withdrawn[strings.TrimSpace(ref.LatestMessage.ID)] {
			if strings.TrimSpace(rid) == "" {
				rid = ref.ID
			}
			addRoom(rid)
		}
	}

	// Orphan-reference defense: discover rooms with surviving sibling messages
	// quoting or replying to any withdrawn ID even when the target row is absent.
	msgRefRows, err := tx.Query(ctx, `SELECT room_id, payload_json FROM messages WHERE payload_json LIKE '%"reply_to_message_id"%' OR payload_json LIKE '%"context_messages"%'`)
	if err != nil {
		return nil, err
	}
	type siblingRef struct {
		ReplyToMessageID *string `json:"reply_to_message_id"`
		ContextMessages  []struct {
			MessageID string `json:"message_id"`
		} `json:"context_messages"`
	}
	for _, row := range msgRefRows.Values {
		if len(row) < 2 {
			continue
		}
		rid, _ := row[0].(string)
		raw, ok := row[1].(string)
		if !ok || raw == "" {
			continue
		}
		var ref siblingRef
		if json.Unmarshal([]byte(raw), &ref) != nil {
			continue
		}
		matched := ref.ReplyToMessageID != nil && withdrawn[strings.TrimSpace(*ref.ReplyToMessageID)]
		if !matched {
			for _, preview := range ref.ContextMessages {
				if withdrawn[strings.TrimSpace(preview.MessageID)] {
					matched = true
					break
				}
			}
		}
		if matched {
			addRoom(rid)
		}
	}

	rooms := make([]string, 0, len(roomSet))
	for rid := range roomSet {
		rooms = append(rooms, rid)
	}
	slices.Sort(rooms)
	return rooms, nil
}

func (s *Store) collectScrubRoomStatementsTx(
	ctx context.Context,
	tx txSession,
	roomID string,
	withdrawn map[string]bool,
	updatedRoom *api.RoomListItem,
) ([]Statement, []api.Message, error) {
	existingMsgs, err := listRoomMessagesTx(ctx, tx, roomID)
	if err != nil {
		return nil, nil, err
	}

	var (
		stmts             []Statement
		scrubbedSurviving []api.Message
		newestSurviving   *api.Message
	)
	for i := range existingMsgs {
		m := existingMsgs[i]
		if withdrawn[strings.TrimSpace(m.ID)] {
			continue
		}
		changed := false
		if m.ReplyToMessageID != nil && withdrawn[strings.TrimSpace(*m.ReplyToMessageID)] {
			m.ReplyToMessageID = nil
			changed = true
		}
		if len(m.ContextMessages) > 0 {
			kept := make([]api.MessageContextPreview, 0, len(m.ContextMessages))
			contextChanged := false
			for _, preview := range m.ContextMessages {
				if withdrawn[strings.TrimSpace(preview.MessageID)] {
					contextChanged = true
					continue
				}
				kept = append(kept, preview)
			}
			if contextChanged {
				changed = true
				if len(kept) == 0 {
					m.ContextMessages = nil
				} else {
					m.ContextMessages = kept
				}
			}
		}
		copyMsg := m
		newestSurviving = &copyMsg
		if !changed {
			continue
		}
		raw, mErr := json.Marshal(m)
		if mErr != nil {
			return nil, nil, mErr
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
			Statement{SQL: `DELETE FROM entity_embeddings WHERE entity_type='message' AND entity_id = ?`, Args: []any{m.ID}},
		)
		scrubbedSurviving = append(scrubbedSurviving, m)
	}

	prevRoom, prevFound, rErr := getRoomByIDTx(ctx, tx, roomID)
	if rErr != nil {
		return nil, nil, rErr
	}
	var roomToPersist *api.RoomListItem
	if updatedRoom != nil && strings.TrimSpace(updatedRoom.ID) == roomID {
		cp := *updatedRoom
		if cp.LatestMessage != nil && withdrawn[strings.TrimSpace(cp.LatestMessage.ID)] {
			cp.LatestMessage = latestSummaryFromMessage(newestSurviving)
		}
		roomToPersist = &cp
	} else if prevFound && prevRoom.LatestMessage != nil && withdrawn[strings.TrimSpace(prevRoom.LatestMessage.ID)] {
		cp := prevRoom
		cp.LatestMessage = latestSummaryFromMessage(newestSurviving)
		roomToPersist = &cp
	}

	if roomToPersist != nil {
		rawRoom, rErr := json.Marshal(*roomToPersist)
		if rErr != nil {
			return nil, nil, rErr
		}
		desc := ""
		if roomToPersist.Description != nil {
			desc = *roomToPersist.Description
		}
		prevDesc := ""
		if prevFound && prevRoom.Description != nil {
			prevDesc = *prevRoom.Description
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
		if !prevFound || prevRoom.Name != roomToPersist.Name || prevDesc != desc {
			stmts = append(stmts, Statement{
				SQL:  `DELETE FROM entity_embeddings WHERE entity_type='room' AND entity_id = ?`,
				Args: []any{roomToPersist.ID},
			})
		}
	}

	return stmts, scrubbedSurviving, nil
}

func listRoomMessagesTx(ctx context.Context, tx txSession, roomID string) ([]api.Message, error) {
	rows, err := tx.Query(ctx, `SELECT payload_json FROM messages WHERE room_id = ? ORDER BY room_seq ASC, created_at ASC`, roomID)
	if err != nil {
		return nil, err
	}
	out := make([]api.Message, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) == 0 {
			continue
		}
		if raw, ok := row[0].(string); ok {
			var item api.Message
			if json.Unmarshal([]byte(raw), &item) == nil {
				out = append(out, item)
			}
		}
	}
	return out, nil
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

func getRoomByIDTx(ctx context.Context, tx txSession, roomID string) (api.RoomListItem, bool, error) {
	rows, err := tx.Query(ctx, `SELECT payload_json FROM rooms WHERE room_id = ?`, roomID)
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

const createRetractedMessagesTableSQL = `CREATE TABLE IF NOT EXISTS retracted_messages (
	room_id TEXT NOT NULL,
	message_id TEXT NOT NULL,
	recorded_at TEXT NOT NULL,
	PRIMARY KEY (room_id, message_id)
)`

func isMissingRetractedMessagesTableErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "no such table") && strings.Contains(msg, "retracted_messages")
}

func normalizeRetractedIDs(messageIDs []string) []string {
	if len(messageIDs) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(messageIDs))
	out := make([]string, 0, len(messageIDs))
	for _, raw := range messageIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

// RecordRetractedMessages durably records confirmed withdrawn message IDs into
// the workspace SQLite retracted_messages table (idempotent INSERT OR IGNORE)
// so a subsequent outbox_queue or room_draft_meta scrub fault never loses
// confirmed retraction tombstones across app restart or session expiry.
func (s *Store) RecordRetractedMessages(ctx context.Context, roomID string, messageIDs []string) error {
	if s == nil || s.db == nil {
		return nil
	}
	rid := strings.TrimSpace(roomID)
	uniqueIDs := normalizeRetractedIDs(messageIDs)
	if rid == "" || len(uniqueIDs) == 0 {
		return nil
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	stmts := make([]Statement, 0, len(uniqueIDs)+1)
	stmts = append(stmts, Statement{SQL: createRetractedMessagesTableSQL})
	for _, id := range uniqueIDs {
		stmts = append(stmts, Statement{
			SQL:  `INSERT OR IGNORE INTO retracted_messages(room_id, message_id, recorded_at) VALUES (?, ?, ?)`,
			Args: []any{rid, id, now},
		})
	}
	return s.db.Transaction(ctx, stmts)
}

// ListRetractedMessageIDs loads all pending confirmed retracted message IDs
// recorded in SQLite retracted_messages, grouped by room ID.
func (s *Store) ListRetractedMessageIDs(ctx context.Context) (map[string][]string, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(ctx, `SELECT room_id, message_id FROM retracted_messages ORDER BY room_id ASC, message_id ASC`)
	if err != nil {
		if isMissingRetractedMessagesTableErr(err) {
			return nil, nil
		}
		return nil, err
	}
	if len(rows.Values) == 0 {
		return nil, nil
	}
	out := make(map[string][]string)
	for _, row := range rows.Values {
		if len(row) < 2 {
			continue
		}
		rid, _ := row[0].(string)
		mid, _ := row[1].(string)
		rid = strings.TrimSpace(rid)
		mid = strings.TrimSpace(mid)
		if rid != "" && mid != "" {
			out[rid] = append(out[rid], mid)
		}
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// DeleteRetractedMessages removes confirmed retracted message IDs from SQLite
// retracted_messages after messages, rooms, drafts, and outbox rows have all
// been scrubbed cleanly.
func (s *Store) DeleteRetractedMessages(ctx context.Context, roomID string, messageIDs []string) error {
	if s == nil || s.db == nil {
		return nil
	}
	rid := strings.TrimSpace(roomID)
	uniqueIDs := normalizeRetractedIDs(messageIDs)
	if rid == "" || len(uniqueIDs) == 0 {
		return nil
	}
	stmts := make([]Statement, 0, (len(uniqueIDs)+retractedIDQueryChunkSize-1)/retractedIDQueryChunkSize)
	for start := 0; start < len(uniqueIDs); start += retractedIDQueryChunkSize {
		end := min(start+retractedIDQueryChunkSize, len(uniqueIDs))
		chunk := uniqueIDs[start:end]
		placeholders := strings.Repeat("?,", len(chunk))
		placeholders = placeholders[:len(placeholders)-1]
		args := make([]any, 0, len(chunk)+1)
		args = append(args, rid)
		for _, id := range chunk {
			args = append(args, id)
		}
		stmts = append(stmts, Statement{
			SQL:  `DELETE FROM retracted_messages WHERE room_id = ? AND message_id IN (` + placeholders + `)`,
			Args: args,
		})
	}
	err := s.db.Transaction(ctx, stmts)
	if isMissingRetractedMessagesTableErr(err) {
		return nil
	}
	return err
}

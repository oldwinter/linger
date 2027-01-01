package cache

import (
	"context"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// ComputeMessageEmbeddings computes embedding records for msgs using the
// attached embedder without acquiring SQLite transactions or cache write locks.
func (s *Store) ComputeMessageEmbeddings(msgs []api.Message) []EmbeddingRecord {
	if s == nil || len(msgs) == 0 {
		return nil
	}
	s.embedMu.RLock()
	fn := s.embedFn
	modelID := s.embedModelID
	s.embedMu.RUnlock()
	if fn == nil {
		return nil
	}
	out := make([]EmbeddingRecord, 0, len(msgs))
	for _, m := range msgs {
		combined := strings.TrimSpace(m.Author.DisplayName + "\n" + m.RawMessage)
		if combined == "" || m.ID == "" {
			continue
		}
		vec := fn(combined)
		if len(vec) == 0 {
			continue
		}
		out = append(out, EmbeddingRecord{
			EntityType:          "message",
			EntityID:            m.ID,
			RoomID:              m.RoomID,
			Title:               m.Author.DisplayName,
			Snippet:             m.RawMessage,
			ModelID:             modelID,
			Quant:               QuantInt8,
			Vector:              vec,
			ExpectedFingerprint: messageGuardFingerprint(m),
		})
	}
	return out
}

// ComputeRoomEmbeddings computes embedding records for rooms using the attached
// embedder without holding SQLite transactions or cache write locks.
func (s *Store) ComputeRoomEmbeddings(rooms []api.RoomListItem) []EmbeddingRecord {
	if s == nil || len(rooms) == 0 {
		return nil
	}
	s.embedMu.RLock()
	fn := s.embedFn
	modelID := s.embedModelID
	s.embedMu.RUnlock()
	if fn == nil {
		return nil
	}
	out := make([]EmbeddingRecord, 0, len(rooms))
	for _, r := range rooms {
		desc := ""
		if r.Description != nil {
			desc = *r.Description
		}
		combined := strings.TrimSpace(r.Name + "\n" + desc)
		if combined == "" || r.ID == "" {
			continue
		}
		vec := fn(combined)
		if len(vec) == 0 {
			continue
		}
		out = append(out, EmbeddingRecord{
			EntityType: "room",
			EntityID:   r.ID,
			RoomID:     r.ID,
			Title:      r.Name,
			Snippet:    desc,
			ModelID:    modelID,
			Quant:      QuantInt8,
			Vector:     vec,
		})
	}
	return out
}

// ReindexEmbeddings builds or refreshes quantized vector embeddings for every
// entity currently stored in search_fts using the attached embedder, guarding
// each write inside a single transaction against concurrent deletes or updates
// (matching UpsertMessageEmbeddingsIfPresent / UpsertRoomEmbeddingsIfPresent
// across both SQLite and memoryDB).
func (s *Store) ReindexEmbeddings(ctx context.Context) (int, error) {
	if s == nil || s.db == nil {
		return 0, nil
	}
	s.embedMu.RLock()
	hasEmbedder := s.embedFn != nil
	s.embedMu.RUnlock()
	if !hasEmbedder {
		return 0, nil
	}

	type ftsSnapshot struct{ roomID, title, body string }
	type reindexCand struct {
		et, eid, rid, title, body, expectedFP string
		stmt                                  Statement
	}

	rows, err := s.db.Query(ctx, `SELECT entity_type, entity_id, room_id, title, body FROM search_fts`)
	if err != nil {
		return 0, err
	}
	msgSnapByRoom := map[string]map[string]api.Message{}
	cands := make([]reindexCand, 0, len(rows.Values))
	for _, row := range rows.Values {
		et, _ := row[0].(string)
		eid, _ := row[1].(string)
		rid, _ := row[2].(string)
		title, _ := row[3].(string)
		body, _ := row[4].(string)
		expectedFP := ""
		if et == "message" && rid != "" {
			byID, loaded := msgSnapByRoom[rid]
			if !loaded {
				msgs, mErr := listRoomMessagesTx(ctx, s.db, rid)
				if mErr != nil {
					return 0, mErr
				}
				byID = make(map[string]api.Message, len(msgs))
				for _, m := range msgs {
					if m.ID != "" {
						byID[m.ID] = m
					}
				}
				msgSnapByRoom[rid] = byID
			}
			cur, ok := byID[eid]
			if !ok || cur.RawMessage != body || cur.Author.DisplayName != title {
				continue
			}
			expectedFP = messageGuardFingerprint(cur)
		}
		if stmt, ok := s.buildEmbeddingStatement(et, eid, rid, title, body); ok {
			cands = append(cands, reindexCand{et, eid, rid, title, body, expectedFP, stmt})
		}
	}
	if len(cands) == 0 {
		return 0, nil
	}

	written := 0
	err = s.runInTx(ctx, func(tx txSession) error {
		curRows, qErr := tx.Query(ctx, `SELECT entity_type, entity_id, room_id, title, body FROM search_fts`)
		if qErr != nil {
			return qErr
		}
		curFTS := make(map[string]ftsSnapshot, len(curRows.Values))
		for _, r := range curRows.Values {
			et, _ := r[0].(string)
			eid, _ := r[1].(string)
			rid, _ := r[2].(string)
			title, _ := r[3].(string)
			body, _ := r[4].(string)
			curFTS[et+"\x00"+eid] = ftsSnapshot{rid, title, body}
		}
		liveMsgsByRoom := map[string]map[string]api.Message{}
		for _, c := range cands {
			snap, ok := curFTS[c.et+"\x00"+c.eid]
			if !ok || snap.roomID != c.rid || snap.title != c.title || snap.body != c.body {
				continue
			}
			switch c.et {
			case "message":
				byID, loaded := liveMsgsByRoom[c.rid]
				if !loaded {
					msgs, mErr := listRoomMessagesTx(ctx, tx, c.rid)
					if mErr != nil {
						return mErr
					}
					byID = make(map[string]api.Message, len(msgs))
					for _, m := range msgs {
						if m.ID != "" {
							byID[m.ID] = m
						}
					}
					liveMsgsByRoom[c.rid] = byID
				}
				cur, exists := byID[c.eid]
				if !exists || cur.RawMessage != c.body || cur.Author.DisplayName != c.title {
					continue
				}
				if c.expectedFP != "" && messageGuardFingerprint(cur) != c.expectedFP {
					continue
				}
			case "room":
				room, found, rErr := getRoomByIDTx(ctx, tx, c.eid)
				if rErr != nil {
					return rErr
				}
				desc := ""
				if found && room.Description != nil {
					desc = *room.Description
				}
				if !found || room.Name != c.title || desc != c.body {
					continue
				}
			}
			if execErr := tx.Execute(ctx, c.stmt.SQL, c.stmt.Args...); execErr != nil {
				return execErr
			}
			written++
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return written, nil
}

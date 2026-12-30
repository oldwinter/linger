package cache

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

type memPayloadRow struct {
	tenantID  string
	payload   string
	updatedAt string
}

type memMessageRow struct {
	roomID    string
	roomSeq   int64
	payload   string
	createdAt string
}

type memPocketNoteRow struct {
	tenantID  string
	noteDate  string
	body      string
	updatedAt string
}

type memFTSRow struct {
	entityType string
	entityID   string
	roomID     string
	title      string
	body       string
}

type memOutboxRow struct {
	id             int64
	idempotencyKey string
	kind           string
	targetID       string
	payloadJSON    string
	createdAt      string
	attempts       int64
	lastError      string
}

type memEmbeddingRow struct {
	entityType string
	entityID   string
	roomID     string
	title      string
	snippet    string
	dim        int64
	quant      string
	scale      float64
	vecBlob    []byte
}

type memHelperRow struct {
	tenantID  string
	helperID  string
	archived  int64
	payload   string
	updatedAt string
}

type memRecoveredDraftRow struct {
	id             string
	tenantID       string
	helperID       string
	roomID         string
	idempotencyKey string
	text           string
	reasonCode     string
	createdAt      string
}

type memoryDB struct {
	mu                   sync.RWMutex
	closed               bool
	maxVersion           int64
	appliedVersions      map[int64]bool
	nextOutbox           int64
	rooms                map[string]memPayloadRow
	messages             map[string]memMessageRow
	actors               map[string]memPayloadRow
	workItems            map[string]memPayloadRow
	routines             map[string]memPayloadRow
	rtPages              map[[2]string]string
	pocketNotes          map[string]memPocketNoteRow
	documents            map[string]memPayloadRow
	localModels          map[string]string
	searchFTS            []memFTSRow
	outbox               []memOutboxRow
	outboxKeys           map[string]struct{}
	embeddings           map[string]memEmbeddingRow
	memories             map[string]memPayloadRow
	wikiNodes            map[string]memPayloadRow
	helpers              map[string]memHelperRow
	recoveredDrafts      map[string]memRecoveredDraftRow
	recoveredKeys        map[string]struct{}
	roomDraftMeta        map[string]string
	roomDraftMetaUpdated map[string]string
}

func newMemoryDB() *memoryDB {
	return &memoryDB{
		appliedVersions:      map[int64]bool{},
		nextOutbox:           1,
		rooms:                map[string]memPayloadRow{},
		messages:             map[string]memMessageRow{},
		actors:               map[string]memPayloadRow{},
		workItems:            map[string]memPayloadRow{},
		routines:             map[string]memPayloadRow{},
		rtPages:              map[[2]string]string{},
		pocketNotes:          map[string]memPocketNoteRow{},
		documents:            map[string]memPayloadRow{},
		localModels:          map[string]string{},
		outboxKeys:           map[string]struct{}{},
		embeddings:           map[string]memEmbeddingRow{},
		memories:             map[string]memPayloadRow{},
		wikiNodes:            map[string]memPayloadRow{},
		helpers:              map[string]memHelperRow{},
		recoveredDrafts:      map[string]memRecoveredDraftRow{},
		recoveredKeys:        map[string]struct{}{},
		roomDraftMeta:        map[string]string{},
		roomDraftMetaUpdated: map[string]string{},
	}
}

func (m *memoryDB) Close() error {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	return nil
}

func (m *memoryDB) Execute(ctx context.Context, rawSQL string, args ...any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return errors.New("cache: database is closed")
	}
	return m.execLocked(rawSQL, args)
}

type memoryDBSnapshot struct {
	maxVersion           int64
	appliedVersions      map[int64]bool
	nextOutbox           int64
	rooms                map[string]memPayloadRow
	messages             map[string]memMessageRow
	actors               map[string]memPayloadRow
	workItems            map[string]memPayloadRow
	routines             map[string]memPayloadRow
	rtPages              map[[2]string]string
	pocketNotes          map[string]memPocketNoteRow
	documents            map[string]memPayloadRow
	localModels          map[string]string
	searchFTS            []memFTSRow
	outbox               []memOutboxRow
	outboxKeys           map[string]struct{}
	embeddings           map[string]memEmbeddingRow
	memories             map[string]memPayloadRow
	wikiNodes            map[string]memPayloadRow
	helpers              map[string]memHelperRow
	recoveredDrafts      map[string]memRecoveredDraftRow
	recoveredKeys        map[string]struct{}
	roomDraftMeta        map[string]string
	roomDraftMetaUpdated map[string]string
}

func (m *memoryDB) snapshotLocked() memoryDBSnapshot {
	embeddings := make(map[string]memEmbeddingRow, len(m.embeddings))
	for k, v := range m.embeddings {
		v.vecBlob = slices.Clone(v.vecBlob)
		embeddings[k] = v
	}
	return memoryDBSnapshot{
		maxVersion:           m.maxVersion,
		appliedVersions:      maps.Clone(m.appliedVersions),
		nextOutbox:           m.nextOutbox,
		rooms:                maps.Clone(m.rooms),
		messages:             maps.Clone(m.messages),
		actors:               maps.Clone(m.actors),
		workItems:            maps.Clone(m.workItems),
		routines:             maps.Clone(m.routines),
		rtPages:              maps.Clone(m.rtPages),
		pocketNotes:          maps.Clone(m.pocketNotes),
		documents:            maps.Clone(m.documents),
		localModels:          maps.Clone(m.localModels),
		searchFTS:            slices.Clone(m.searchFTS),
		outbox:               slices.Clone(m.outbox),
		outboxKeys:           maps.Clone(m.outboxKeys),
		embeddings:           embeddings,
		memories:             maps.Clone(m.memories),
		wikiNodes:            maps.Clone(m.wikiNodes),
		helpers:              maps.Clone(m.helpers),
		recoveredDrafts:      maps.Clone(m.recoveredDrafts),
		recoveredKeys:        maps.Clone(m.recoveredKeys),
		roomDraftMeta:        maps.Clone(m.roomDraftMeta),
		roomDraftMetaUpdated: maps.Clone(m.roomDraftMetaUpdated),
	}
}

func (m *memoryDB) restoreLocked(s memoryDBSnapshot) {
	m.maxVersion = s.maxVersion
	m.appliedVersions = s.appliedVersions
	m.nextOutbox = s.nextOutbox
	m.rooms = s.rooms
	m.messages = s.messages
	m.actors = s.actors
	m.workItems = s.workItems
	m.routines = s.routines
	m.rtPages = s.rtPages
	m.pocketNotes = s.pocketNotes
	m.documents = s.documents
	m.localModels = s.localModels
	m.searchFTS = s.searchFTS
	m.outbox = s.outbox
	m.outboxKeys = s.outboxKeys
	m.embeddings = s.embeddings
	m.memories = s.memories
	m.wikiNodes = s.wikiNodes
	m.helpers = s.helpers
	m.recoveredDrafts = s.recoveredDrafts
	m.recoveredKeys = s.recoveredKeys
	m.roomDraftMeta = s.roomDraftMeta
	m.roomDraftMetaUpdated = s.roomDraftMetaUpdated
}

func (m *memoryDB) Transaction(ctx context.Context, stmts []Statement) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return errors.New("cache: database is closed")
	}
	snap := m.snapshotLocked()
	committed := false
	defer func() {
		if !committed {
			m.restoreLocked(snap)
		}
	}()
	for _, st := range stmts {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := m.execLocked(st.SQL, st.Args); err != nil {
			return err
		}
	}
	committed = true
	return nil
}

type memoryTx struct {
	m *memoryDB
}

func (t *memoryTx) Query(ctx context.Context, rawSQL string, args ...any) (Rows, error) {
	if err := ctx.Err(); err != nil {
		return Rows{}, err
	}
	return t.m.queryLocked(rawSQL, args)
}

func (t *memoryTx) Execute(ctx context.Context, rawSQL string, args ...any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return t.m.execLocked(rawSQL, args)
}

func (m *memoryDB) runTx(ctx context.Context, fn func(tx txSession) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return errors.New("cache: database is closed")
	}
	snap := m.snapshotLocked()
	committed := false
	defer func() {
		if !committed {
			m.restoreLocked(snap)
		}
	}()
	if err := fn(&memoryTx{m: m}); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	committed = true
	return nil
}

func (m *memoryDB) Query(ctx context.Context, rawSQL string, args ...any) (Rows, error) {
	if err := ctx.Err(); err != nil {
		return Rows{}, err
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.closed {
		return Rows{}, errors.New("cache: database is closed")
	}
	return m.queryLocked(rawSQL, args)
}

func (m *memoryDB) queryLocked(rawSQL string, args []any) (Rows, error) {
	norm := normalizeSQL(rawSQL)

	switch {
	case norm == "SELECT version FROM schema_migrations":
		vals := make([][]any, 0, len(m.appliedVersions))
		for v := range m.appliedVersions {
			vals = append(vals, []any{v})
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT COALESCE(MAX(version), 0) FROM schema_migrations"):
		return Rows{Values: [][]any{{m.maxVersion}}}, nil

	case norm == "SELECT payload_json FROM rooms WHERE room_id = ?":
		if row, ok := m.rooms[asString(args, 0)]; ok {
			return Rows{Values: [][]any{{row.payload}}}, nil
		}
		return Rows{}, nil

	case norm == "SELECT room_id, payload_json FROM rooms":
		vals := make([][]any, 0, len(m.rooms))
		for rid, row := range m.rooms {
			vals = append(vals, []any{rid, row.payload})
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM rooms"):
		return queryPayloadTable(m.rooms, optionalStringArg(args, 0)), nil

	case strings.HasPrefix(norm, "SELECT DISTINCT room_id FROM messages WHERE message_id IN ("):
		seen := make(map[string]struct{}, len(args))
		vals := make([][]any, 0, len(args))
		for _, raw := range args {
			id, ok := raw.(string)
			if !ok {
				continue
			}
			if row, exists := m.messages[id]; exists {
				if _, dup := seen[row.roomID]; !dup {
					seen[row.roomID] = struct{}{}
					vals = append(vals, []any{row.roomID})
				}
			}
		}
		return Rows{Values: vals}, nil

	case norm == `SELECT room_id, payload_json FROM messages WHERE payload_json LIKE '%"reply_to_message_id"%' OR payload_json LIKE '%"context_messages"%'`:
		vals := make([][]any, 0)
		for _, r := range m.messages {
			if strings.Contains(r.payload, `"reply_to_message_id"`) || strings.Contains(r.payload, `"context_messages"`) {
				vals = append(vals, []any{r.roomID, r.payload})
			}
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM messages WHERE room_id = ?"):
		roomID := asString(args, 0)
		limit := int(asInt64(args, 1))
		var list []memMessageRow
		for _, r := range m.messages {
			if r.roomID == roomID {
				list = append(list, r)
			}
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].roomSeq != list[j].roomSeq {
				return list[i].roomSeq < list[j].roomSeq
			}
			return list[i].createdAt < list[j].createdAt
		})
		if limit > 0 && len(list) > limit {
			list = list[:limit]
		}
		vals := make([][]any, len(list))
		for i, r := range list {
			vals[i] = []any{r.payload}
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM work_items"):
		return queryPayloadTable(m.workItems, optionalStringArg(args, 0)), nil

	case norm == "SELECT room_id, payload_json FROM routine_pages WHERE tenant_id=?":
		var rows Rows
		for key, payload := range m.rtPages {
			if key[0] == asString(args, 0) {
				rows.Values = append(rows.Values, []any{key[1], payload})
			}
		}
		return rows, nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM routines"):
		return queryPayloadTable(m.routines, ""), nil

	case strings.HasPrefix(norm, "SELECT note_date, body, updated_at FROM pocket_notes WHERE tenant_id = ?"):
		tenantID := asString(args, 0)
		var list []memPocketNoteRow
		for _, r := range m.pocketNotes {
			if r.tenantID == tenantID {
				list = append(list, r)
			}
		}
		sort.Slice(list, func(i, j int) bool { return list[i].noteDate > list[j].noteDate })
		vals := make([][]any, len(list))
		for i, r := range list {
			vals[i] = []any{r.noteDate, r.body, r.updatedAt}
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM documents"):
		return queryPayloadTable(m.documents, optionalStringArg(args, 0)), nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM local_models_snapshot WHERE computer_id = ?"):
		cid := asString(args, 0)
		if payload, ok := m.localModels[cid]; ok {
			return Rows{Values: [][]any{{payload}}}, nil
		}
		return Rows{}, nil

	case strings.Contains(norm, "FROM search_fts WHERE search_fts MATCH ?"):
		return m.queryFTSLocked(asString(args, 0), int(asInt64(args, 1))), nil

	case norm == "SELECT entity_type, entity_id, room_id, title, body FROM search_fts":
		vals := make([][]any, len(m.searchFTS))
		for i, r := range m.searchFTS {
			vals[i] = []any{r.entityType, r.entityID, r.roomID, r.title, r.body}
		}
		return Rows{Values: vals}, nil

	case norm == "SELECT id, idempotency_key, kind, target_id, payload_json, created_at, attempts, last_error FROM outbox_queue WHERE id = ?":
		wantID := asInt64(args, 0)
		for _, r := range m.outbox {
			if r.id == wantID {
				return Rows{Values: [][]any{{r.id, r.idempotencyKey, r.kind, r.targetID, r.payloadJSON, r.createdAt, r.attempts, r.lastError}}}, nil
			}
		}
		return Rows{}, nil

	case strings.HasPrefix(norm, "SELECT id, idempotency_key, kind, target_id, payload_json, created_at, attempts, last_error FROM outbox_queue"):
		filterKind := ""
		if strings.Contains(norm, "WHERE kind = ?") {
			filterKind = asString(args, 0)
		}
		var vals [][]any
		for _, r := range m.outbox {
			if filterKind != "" && r.kind != filterKind {
				continue
			}
			vals = append(vals, []any{r.id, r.idempotencyKey, r.kind, r.targetID, r.payloadJSON, r.createdAt, r.attempts, r.lastError})
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT entity_type, entity_id, room_id, title, snippet, dim, quant, scale, vec_blob FROM entity_embeddings"):
		vals := make([][]any, 0, len(m.embeddings))
		for _, r := range m.embeddings {
			vals = append(vals, []any{r.entityType, r.entityID, r.roomID, r.title, r.snippet, r.dim, r.quant, r.scale, slices.Clone(r.vecBlob)})
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM memory_entries"):
		return queryPayloadTable(m.memories, optionalStringArg(args, 0)), nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM wiki_nodes"):
		return queryPayloadTable(m.wikiNodes, optionalStringArg(args, 0)), nil

	case strings.HasPrefix(norm, "SELECT payload_json FROM helpers_cache WHERE tenant_id = ?"):
		tenantID := asString(args, 0)
		list := make([]memHelperRow, 0, len(m.helpers))
		for _, r := range m.helpers {
			if r.tenantID == tenantID {
				list = append(list, r)
			}
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].archived != list[j].archived {
				return list[i].archived < list[j].archived
			}
			return list[i].updatedAt > list[j].updatedAt
		})
		vals := make([][]any, len(list))
		for i, r := range list {
			vals[i] = []any{r.payload}
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT id, tenant_id, helper_id, room_id, idempotency_key, text, reason_code, created_at FROM helper_recovered_drafts WHERE tenant_id = ?"):
		tenantID := asString(args, 0)
		list := make([]memRecoveredDraftRow, 0, len(m.recoveredDrafts))
		for _, r := range m.recoveredDrafts {
			if r.tenantID == tenantID {
				list = append(list, r)
			}
		}
		sort.Slice(list, func(i, j int) bool { return list[i].createdAt > list[j].createdAt })
		vals := make([][]any, len(list))
		for i, r := range list {
			vals[i] = []any{r.id, r.tenantID, r.helperID, r.roomID, r.idempotencyKey, r.text, r.reasonCode, r.createdAt}
		}
		return Rows{Values: vals}, nil

	case norm == "SELECT room_id, payload_json FROM room_draft_meta":
		vals := make([][]any, 0, len(m.roomDraftMeta))
		for rid, payload := range m.roomDraftMeta {
			vals = append(vals, []any{rid, payload})
		}
		return Rows{Values: vals}, nil

	case norm == "SELECT room_id, payload_json, updated_at FROM room_draft_meta":
		vals := make([][]any, 0, len(m.roomDraftMeta))
		for rid, payload := range m.roomDraftMeta {
			vals = append(vals, []any{rid, payload, m.roomDraftMetaUpdated[rid]})
		}
		return Rows{Values: vals}, nil

	case strings.HasPrefix(norm, "SELECT COUNT(*) FROM "):
		table := strings.TrimSpace(strings.TrimPrefix(norm, "SELECT COUNT(*) FROM "))
		return Rows{Values: [][]any{{m.tableCountLocked(table)}}}, nil

	default:
		return Rows{}, fmt.Errorf("cache: unsupported memory query %q", norm)
	}
}

func (m *memoryDB) execLocked(rawSQL string, args []any) error {
	norm := normalizeSQL(rawSQL)
	switch {
	case strings.HasPrefix(norm, "CREATE "),
		strings.HasPrefix(norm, "DROP "),
		strings.HasPrefix(norm, "ALTER "),
		strings.HasPrefix(norm, "INSERT OR REPLACE INTO pocket_notes_v2"):
		return nil

	case strings.HasPrefix(norm, "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES ("):
		rest := strings.TrimPrefix(norm, "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (")
		var v int64
		if _, err := fmt.Sscanf(rest, "%d", &v); err == nil {
			m.appliedVersions[v] = true
			if v > m.maxVersion {
				m.maxVersion = v
			}
		}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO rooms("):
		m.rooms[asString(args, 0)] = memPayloadRow{tenantID: asString(args, 1), payload: asString(args, 7), updatedAt: asString(args, 8)}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO messages("):
		m.messages[asString(args, 0)] = memMessageRow{roomID: asString(args, 1), roomSeq: asInt64(args, 2), payload: asString(args, 5), createdAt: asString(args, 6)}
		return nil

	case norm == "DELETE FROM messages WHERE message_id = ? AND room_id = ?":
		id := asString(args, 0)
		roomID := asString(args, 1)
		if row, ok := m.messages[id]; ok && row.roomID == roomID {
			delete(m.messages, id)
		}
		return nil

	case norm == "DELETE FROM messages WHERE message_id = ?":
		delete(m.messages, asString(args, 0))
		return nil

	case norm == "DELETE FROM entity_embeddings WHERE entity_type='message' AND entity_id = ?":
		delete(m.embeddings, "message\x00"+asString(args, 0))
		return nil

	case norm == "DELETE FROM entity_embeddings WHERE entity_type='room' AND entity_id = ?":
		delete(m.embeddings, "room\x00"+asString(args, 0))
		return nil

	case strings.HasPrefix(norm, "INSERT INTO actors("):
		m.actors[asString(args, 0)] = memPayloadRow{tenantID: asString(args, 1), payload: asString(args, 4), updatedAt: asString(args, 5)}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO work_items("):
		m.workItems[asString(args, 0)] = memPayloadRow{tenantID: asString(args, 1), payload: asString(args, 7), updatedAt: asString(args, 8)}
		return nil

	case strings.HasPrefix(norm, "DELETE FROM routines WHERE NOT EXISTS ("),
		strings.HasPrefix(norm, "DELETE FROM search_fts WHERE entity_type='routine' AND NOT EXISTS ("),
		strings.HasPrefix(norm, "DELETE FROM entity_embeddings WHERE entity_type='routine' AND NOT EXISTS ("),
		strings.HasPrefix(norm, "INSERT OR IGNORE INTO routine_pages("):
		// The in-memory database is always created empty and has no v3 rows.
		return nil
	case strings.HasPrefix(norm, "INSERT OR REPLACE INTO routine_pages("):
		m.rtPages[[2]string{asString(args, 0), asString(args, 1)}] = asString(args, 2)
		return nil
	case norm == "DELETE FROM routine_pages WHERE tenant_id=? AND room_id=?":
		delete(m.rtPages, [2]string{asString(args, 0), asString(args, 1)})
		return nil
	case norm == "DELETE FROM routines WHERE routine_id=?":
		delete(m.routines, asString(args, 0))
		return nil
	case norm == deleteRoutineEmbedding:
		delete(m.embeddings, "routine\x00"+asString(args, 0))
		return nil
	case strings.HasPrefix(norm, "INSERT INTO routines("):
		m.routines[asString(args, 0)] = memPayloadRow{payload: asString(args, 5), updatedAt: asString(args, 6)}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO pocket_notes("):
		tenantID := asString(args, 0)
		noteDate := asString(args, 1)
		m.pocketNotes[tenantID+"\x00"+noteDate] = memPocketNoteRow{tenantID: tenantID, noteDate: noteDate, body: asString(args, 2), updatedAt: asString(args, 3)}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO documents("):
		m.documents[asString(args, 0)] = memPayloadRow{tenantID: asString(args, 1), payload: asString(args, 4), updatedAt: asString(args, 5)}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO local_models_snapshot("):
		m.localModels[asString(args, 0)] = asString(args, 1)
		return nil

	case strings.HasPrefix(norm, "DELETE FROM search_fts WHERE entity_type='helper' AND entity_id IN ("):
		tenantID := asString(args, 0)
		tenantHelpers := map[string]struct{}{}
		for _, h := range m.helpers {
			if h.tenantID == tenantID {
				tenantHelpers[h.helperID] = struct{}{}
			}
		}
		dst := m.searchFTS[:0]
		for _, r := range m.searchFTS {
			if r.entityType == "helper" {
				if _, ok := tenantHelpers[r.entityID]; ok {
					continue
				}
			}
			dst = append(dst, r)
		}
		m.searchFTS = dst
		return nil

	case norm == "DELETE FROM helpers_cache WHERE tenant_id = ?":
		tenantID := asString(args, 0)
		for k, h := range m.helpers {
			if h.tenantID == tenantID {
				delete(m.helpers, k)
			}
		}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO helpers_cache("):
		tid := asString(args, 0)
		hid := asString(args, 1)
		m.helpers[tid+"\x00"+hid] = memHelperRow{
			tenantID:  tid,
			helperID:  hid,
			archived:  asInt64(args, 4),
			payload:   asString(args, 5),
			updatedAt: asString(args, 6),
		}
		return nil

	case strings.HasPrefix(norm, "INSERT OR IGNORE INTO helper_recovered_drafts("):
		id := asString(args, 0)
		ikey := asString(args, 4)
		if _, dup := m.recoveredDrafts[id]; dup {
			return nil
		}
		if _, dup := m.recoveredKeys[ikey]; dup {
			return nil
		}
		m.recoveredKeys[ikey] = struct{}{}
		m.recoveredDrafts[id] = memRecoveredDraftRow{
			id:             id,
			tenantID:       asString(args, 1),
			helperID:       asString(args, 2),
			roomID:         asString(args, 3),
			idempotencyKey: ikey,
			text:           asString(args, 5),
			reasonCode:     asString(args, 6),
			createdAt:      asString(args, 7),
		}
		return nil

	case norm == "DELETE FROM helper_recovered_drafts WHERE tenant_id = ? AND id = ?":
		tid := asString(args, 0)
		id := asString(args, 1)
		if row, ok := m.recoveredDrafts[id]; ok && row.tenantID == tid {
			delete(m.recoveredDrafts, id)
			delete(m.recoveredKeys, row.idempotencyKey)
		}
		return nil

	case strings.HasPrefix(norm, "DELETE FROM search_fts WHERE entity_type='"):
		et := extractQuotedAfter(norm, "entity_type='")
		id1 := asString(args, 0)
		id2 := optionalStringArg(args, 1)
		dst := m.searchFTS[:0]
		for _, r := range m.searchFTS {
			if r.entityType == et && (r.entityID == id1 || (id2 != "" && r.entityID == id2)) {
				continue
			}
			dst = append(dst, r)
		}
		m.searchFTS = dst
		return nil

	case strings.HasPrefix(norm, "INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('"):
		et := extractQuotedAfter(norm, "VALUES ('")
		var row memFTSRow
		row.entityType = et
		if strings.Contains(norm, ", '', ?, ?)") {
			row.entityID = asString(args, 0)
			row.title = asString(args, 1)
			row.body = asString(args, 2)
		} else {
			row.entityID = asString(args, 0)
			row.roomID = asString(args, 1)
			row.title = asString(args, 2)
			row.body = asString(args, 3)
		}
		m.searchFTS = append(m.searchFTS, row)
		return nil

	case strings.HasPrefix(norm, "INSERT OR IGNORE INTO outbox_queue("), strings.HasPrefix(norm, "INSERT INTO outbox_queue("):
		ikey := asString(args, 0)
		if _, dup := m.outboxKeys[ikey]; dup {
			if strings.HasPrefix(norm, "INSERT INTO") {
				return errors.New("cache: duplicate outbox key")
			}
			return nil
		}
		m.outboxKeys[ikey] = struct{}{}
		m.outbox = append(m.outbox, memOutboxRow{
			id:             m.nextOutbox,
			idempotencyKey: ikey,
			kind:           asString(args, 1),
			targetID:       asString(args, 2),
			payloadJSON:    asString(args, 3),
			createdAt:      asString(args, 4),
		})
		m.nextOutbox++
		return nil

	case norm == "DELETE FROM outbox_queue WHERE id = ?":
		id := asInt64(args, 0)
		dst := m.outbox[:0]
		for _, r := range m.outbox {
			if r.id == id {
				delete(m.outboxKeys, r.idempotencyKey)
				continue
			}
			dst = append(dst, r)
		}
		m.outbox = dst
		return nil

	case norm == "DELETE FROM outbox_queue WHERE id = ? AND kind = ? AND target_id = ?":
		id := asInt64(args, 0)
		kind := asString(args, 1)
		targetID := asString(args, 2)
		dst := m.outbox[:0]
		for _, r := range m.outbox {
			if r.id == id && r.kind == kind && r.targetID == targetID {
				delete(m.outboxKeys, r.idempotencyKey)
				continue
			}
			dst = append(dst, r)
		}
		m.outbox = dst
		return nil

	case norm == "UPDATE outbox_queue SET attempts = attempts + 1, last_error = ? WHERE id = ?":
		lastErr := asString(args, 0)
		id := asInt64(args, 1)
		for i := range m.outbox {
			if m.outbox[i].id == id {
				m.outbox[i].attempts++
				m.outbox[i].lastError = lastErr
				break
			}
		}
		return nil

	case norm == "UPDATE outbox_queue SET payload_json = ? WHERE id = ?":
		payload := asString(args, 0)
		id := asInt64(args, 1)
		for i := range m.outbox {
			if m.outbox[i].id == id {
				m.outbox[i].payloadJSON = payload
				break
			}
		}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO entity_embeddings("):
		et := asString(args, 0)
		eid := asString(args, 1)
		var blob []byte
		if len(args) > 9 {
			if b, ok := args[9].([]byte); ok {
				blob = slices.Clone(b)
			}
		}
		m.embeddings[et+"\x00"+eid] = memEmbeddingRow{
			entityType: et,
			entityID:   eid,
			roomID:     asString(args, 2),
			title:      asString(args, 3),
			snippet:    asString(args, 4),
			dim:        asInt64(args, 6),
			quant:      asString(args, 7),
			scale:      asFloat64(args, 8),
			vecBlob:    blob,
		}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO memory_entries("):
		m.memories[asString(args, 0)] = memPayloadRow{tenantID: asString(args, 1), payload: asString(args, 6), updatedAt: asString(args, 7)}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO wiki_nodes("):
		m.wikiNodes[asString(args, 0)] = memPayloadRow{tenantID: asString(args, 1), payload: asString(args, 6), updatedAt: asString(args, 7)}
		return nil

	case strings.HasPrefix(norm, "INSERT INTO room_draft_meta("):
		rid := asString(args, 0)
		m.roomDraftMeta[rid] = asString(args, 1)
		m.roomDraftMetaUpdated[rid] = asString(args, 2)
		return nil

	case norm == "DELETE FROM room_draft_meta WHERE room_id = ?":
		rid := asString(args, 0)
		delete(m.roomDraftMeta, rid)
		delete(m.roomDraftMetaUpdated, rid)
		return nil

	case strings.HasPrefix(norm, "DELETE FROM ") && !strings.Contains(norm, " WHERE "):
		table := strings.TrimSpace(strings.TrimPrefix(norm, "DELETE FROM "))
		m.clearTableLocked(table)
		return nil

	default:
		return fmt.Errorf("cache: unsupported memory statement %q", norm)
	}
}

func (m *memoryDB) tableCountLocked(table string) int64 {
	switch table {
	case "rooms":
		return int64(len(m.rooms))
	case "messages":
		return int64(len(m.messages))
	case "actors":
		return int64(len(m.actors))
	case "work_items":
		return int64(len(m.workItems))
	case "routines":
		return int64(len(m.routines))
	case "pocket_notes":
		return int64(len(m.pocketNotes))
	case "documents":
		return int64(len(m.documents))
	case "outbox_queue":
		return int64(len(m.outbox))
	case "entity_embeddings":
		return int64(len(m.embeddings))
	case "memory_entries":
		return int64(len(m.memories))
	case "wiki_nodes":
		return int64(len(m.wikiNodes))
	case "helpers_cache":
		return int64(len(m.helpers))
	case "helper_recovered_drafts":
		return int64(len(m.recoveredDrafts))
	case "room_draft_meta":
		return int64(len(m.roomDraftMeta))
	default:
		return 0
	}
}

func (m *memoryDB) clearTableLocked(table string) {
	switch table {
	case "rooms":
		clear(m.rooms)
	case "messages":
		clear(m.messages)
	case "actors":
		clear(m.actors)
	case "work_items":
		clear(m.workItems)
	case "routine_pages":
		clear(m.rtPages)
	case "routines":
		clear(m.routines)
	case "pocket_notes":
		clear(m.pocketNotes)
	case "room_draft_meta":
		clear(m.roomDraftMeta)
		clear(m.roomDraftMetaUpdated)
	case "documents":
		clear(m.documents)
	case "local_models_snapshot":
		clear(m.localModels)
	case "search_fts":
		m.searchFTS = nil
	case "outbox_queue":
		m.outbox = nil
		clear(m.outboxKeys)
	case "entity_embeddings":
		clear(m.embeddings)
	case "memory_entries":
		clear(m.memories)
	case "wiki_nodes":
		clear(m.wikiNodes)
	case "helpers_cache":
		clear(m.helpers)
	case "helper_recovered_drafts":
		clear(m.recoveredDrafts)
		clear(m.recoveredKeys)
	}
}

func (m *memoryDB) queryFTSLocked(ftsQuery string, limit int) Rows {
	tokens := parseSanitizedFTSTokens(ftsQuery)
	if len(tokens) == 0 {
		return Rows{}
	}
	type scoredHit struct {
		row   memFTSRow
		score int
		snip  string
	}
	var hits []scoredHit
	for _, r := range m.searchFTS {
		hayTitle := strings.ToLower(r.title)
		hayBody := strings.ToLower(r.body)
		score := 0
		matchedAll := true
		for _, tok := range tokens {
			tc := strings.Count(hayTitle, tok)
			bc := strings.Count(hayBody, tok)
			if tc == 0 && bc == 0 {
				matchedAll = false
				break
			}
			score += tc*2 + bc
		}
		if !matchedAll {
			continue
		}
		hits = append(hits, scoredHit{row: r, score: score, snip: buildFTSSnippet(r.body, tokens[0])})
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		if hits[i].row.entityType != hits[j].row.entityType {
			return hits[i].row.entityType < hits[j].row.entityType
		}
		return hits[i].row.entityID < hits[j].row.entityID
	})
	if limit > 0 && len(hits) > limit {
		hits = hits[:limit]
	}
	vals := make([][]any, len(hits))
	for i, h := range hits {
		vals[i] = []any{h.row.entityType, h.row.entityID, h.row.roomID, h.row.title, h.snip}
	}
	return Rows{Values: vals}
}

func parseSanitizedFTSTokens(q string) []string {
	var out []string
	i := 0
	for i < len(q) {
		if q[i] == '"' {
			i++
			var b strings.Builder
			for i < len(q) {
				if q[i] == '"' {
					if i+1 < len(q) && q[i+1] == '"' {
						b.WriteByte('"')
						i += 2
						continue
					}
					i++
					break
				}
				b.WriteByte(q[i])
				i++
			}
			if tok := strings.ToLower(strings.TrimSpace(b.String())); tok != "" {
				out = append(out, tok)
			}
			for i < len(q) && (q[i] == '*' || q[i] == ' ') {
				i++
			}
			continue
		}
		start := i
		for i < len(q) && q[i] != ' ' {
			i++
		}
		tok := strings.ToLower(strings.Trim(q[start:i], `*" `))
		if tok != "" {
			out = append(out, tok)
		}
		for i < len(q) && q[i] == ' ' {
			i++
		}
	}
	return out
}

func buildFTSSnippet(body, firstToken string) string {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" || firstToken == "" {
		return truncateSnippet(trimmed, 120)
	}
	// Map each byte of strings.ToLower(trimmed) back to the original UTF-8 rune's
	// byte span in trimmed so Unicode case expansions/contractions (e.g. U+023A 'Ⱥ'
	// 2B -> U+2C65 'ⱥ' 3B, U+0130 'İ' 2B -> 'i' 1B) never panic or split runes.
	var lowerBuf strings.Builder
	lowerBuf.Grow(len(trimmed))
	origStart := make([]int, 0, len(trimmed))
	origEnd := make([]int, 0, len(trimmed))
	for i := 0; i < len(trimmed); {
		_, size := utf8.DecodeRuneInString(trimmed[i:])
		if size <= 0 {
			size = 1
		}
		next := i + size
		lowered := strings.ToLower(trimmed[i:next])
		lowerBuf.WriteString(lowered)
		for range len(lowered) {
			origStart = append(origStart, i)
			origEnd = append(origEnd, next)
		}
		i = next
	}
	lower := lowerBuf.String()
	idx := strings.Index(lower, firstToken)
	if idx < 0 || idx >= len(origStart) {
		return truncateSnippet(trimmed, 120)
	}
	lastLower := idx + len(firstToken) - 1
	if lastLower >= len(origEnd) {
		lastLower = len(origEnd) - 1
	}
	matchStart := origStart[idx]
	matchEnd := origEnd[lastLower]
	if matchStart < 0 || matchEnd > len(trimmed) || matchStart > matchEnd {
		return truncateSnippet(trimmed, 120)
	}
	highlighted := trimmed[:matchStart] + "[" + trimmed[matchStart:matchEnd] + "]" + trimmed[matchEnd:]
	return truncateSnippet(highlighted, 140)
}

func queryPayloadTable(tbl map[string]memPayloadRow, tenantID string) Rows {
	list := make([]memPayloadRow, 0, len(tbl))
	for _, r := range tbl {
		if tenantID != "" && r.tenantID != tenantID {
			continue
		}
		list = append(list, r)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].updatedAt > list[j].updatedAt })
	vals := make([][]any, len(list))
	for i, r := range list {
		vals[i] = []any{r.payload}
	}
	return Rows{Values: vals}
}

func normalizeSQL(raw string) string {
	return strings.Join(strings.Fields(strings.TrimSpace(raw)), " ")
}

func extractQuotedAfter(s, prefix string) string {
	idx := strings.Index(s, prefix)
	if idx < 0 {
		return ""
	}
	rest := s[idx+len(prefix):]
	end := strings.IndexByte(rest, '\'')
	if end < 0 {
		return rest
	}
	return rest[:end]
}

func asString(args []any, i int) string {
	if i >= len(args) || args[i] == nil {
		return ""
	}
	if s, ok := args[i].(string); ok {
		return s
	}
	return fmt.Sprint(args[i])
}

func optionalStringArg(args []any, i int) string {
	if i >= len(args) {
		return ""
	}
	return asString(args, i)
}

func asInt64(args []any, i int) int64 {
	if i >= len(args) || args[i] == nil {
		return 0
	}
	switch v := args[i].(type) {
	case int64:
		return v
	case int:
		return int64(v)
	case int32:
		return int64(v)
	case float64:
		return int64(v)
	default:
		return 0
	}
}

func asFloat64(args []any, i int) float64 {
	if i >= len(args) || args[i] == nil {
		return 0
	}
	switch v := args[i].(type) {
	case float64:
		return v
	case float32:
		return float64(v)
	case int64:
		return float64(v)
	case int:
		return float64(v)
	default:
		return 0
	}
}

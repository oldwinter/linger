package cache

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/oldwinter/linger/mobile/internal/api"
)

// QuantFormat identifies how an embedding vector is encoded in entity_embeddings.vec_blob.
const (
	QuantInt8    = "int8"
	QuantFloat32 = "float32"

	rrfRankConstant     = 60.0
	minVectorSimilarity = 0.22
)

// EmbeddingRecord represents one entity vector to persist in SQLite.
type EmbeddingRecord struct {
	EntityType string
	EntityID   string
	RoomID     string
	Title      string
	Snippet    string
	ModelID    string
	Quant      string // QuantInt8 (default) or QuantFloat32
	Vector     []float32
}

// HybridSearchResult is one fused FTS5 BM25 + semantic vector hit ranked via
// Reciprocal Rank Fusion (RRF).
type HybridSearchResult struct {
	EntityType  string
	EntityID    string
	RoomID      string
	Title       string
	Snippet     string
	RRFScore    float64
	FTSRank     int
	VectorRank  int
	VectorScore float64
	MatchMode   string // "hybrid" | "fts" | "semantic"
}

// SetEmbedder attaches an automatic on-device embedder used to populate
// entity_embeddings alongside search_fts during entity upserts and reindexing.
func (s *Store) SetEmbedder(modelID string, fn func(string) []float32) {
	if s == nil {
		return
	}
	s.embedMu.Lock()
	s.embedModelID = strings.TrimSpace(modelID)
	s.embedFn = fn
	s.embedMu.Unlock()
}

func (s *Store) buildEmbeddingStatement(entityType, entityID, roomID, title, body string) (sqlite.Statement, bool) {
	s.embedMu.RLock()
	fn := s.embedFn
	modelID := s.embedModelID
	s.embedMu.RUnlock()
	if fn == nil {
		return sqlite.Statement{}, false
	}
	combined := strings.TrimSpace(title + "\n" + body)
	if combined == "" {
		return sqlite.Statement{}, false
	}
	vec := fn(combined)
	if len(vec) == 0 {
		return sqlite.Statement{}, false
	}
	if modelID == "" {
		modelID = "embed-multilingual-small:builtin"
	}
	blob, scale := quantizeVecInt8(vec)
	return sqlite.Statement{
		SQL: `INSERT INTO entity_embeddings(entity_type, entity_id, room_id, title, snippet, model_id, dim, quant, scale, vec_blob, updated_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		      ON CONFLICT(entity_type, entity_id) DO UPDATE SET
		        room_id=excluded.room_id, title=excluded.title, snippet=excluded.snippet,
		        model_id=excluded.model_id, dim=excluded.dim, quant=excluded.quant,
		        scale=excluded.scale, vec_blob=excluded.vec_blob, updated_at=excluded.updated_at`,
		Args: []any{
			entityType,
			entityID,
			roomID,
			title,
			truncateSnippet(body, 220),
			modelID,
			len(vec),
			QuantInt8,
			float64(scale),
			blob,
			time.Now().UTC().Format(time.RFC3339Nano),
		},
	}, true
}

// UpsertEmbedding stores an explicit embedding vector as a compact int8 or float32 blob.
func (s *Store) UpsertEmbedding(ctx context.Context, rec EmbeddingRecord) error {
	if s == nil || s.db == nil || len(rec.Vector) == 0 || rec.EntityType == "" || rec.EntityID == "" {
		return nil
	}
	quant := strings.ToLower(strings.TrimSpace(rec.Quant))
	if quant != QuantFloat32 {
		quant = QuantInt8
	}
	var blob []byte
	var scale float32
	if quant == QuantFloat32 {
		blob = encodeFloat32Blob(rec.Vector)
		scale = 1.0
	} else {
		blob, scale = quantizeVecInt8(rec.Vector)
	}
	modelID := strings.TrimSpace(rec.ModelID)
	if modelID == "" {
		modelID = "embed-multilingual-small:builtin"
	}
	_, err := s.db.Execute(ctx, `
		INSERT INTO entity_embeddings(entity_type, entity_id, room_id, title, snippet, model_id, dim, quant, scale, vec_blob, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(entity_type, entity_id) DO UPDATE SET
		  room_id=excluded.room_id, title=excluded.title, snippet=excluded.snippet,
		  model_id=excluded.model_id, dim=excluded.dim, quant=excluded.quant,
		  scale=excluded.scale, vec_blob=excluded.vec_blob, updated_at=excluded.updated_at`,
		rec.EntityType,
		rec.EntityID,
		rec.RoomID,
		rec.Title,
		truncateSnippet(rec.Snippet, 220),
		modelID,
		len(rec.Vector),
		quant,
		float64(scale),
		blob,
		time.Now().UTC().Format(time.RFC3339Nano),
	)
	return err
}

// ReindexEmbeddings builds or refreshes quantized vector embeddings for every
// entity currently stored in search_fts using the attached embedder.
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

	rows, err := s.db.Query(ctx, `SELECT entity_type, entity_id, room_id, title, body FROM search_fts`)
	if err != nil {
		return 0, err
	}
	stmts := make([]sqlite.Statement, 0, len(rows.Values))
	for _, row := range rows.Values {
		et, _ := row[0].(string)
		eid, _ := row[1].(string)
		rid, _ := row[2].(string)
		title, _ := row[3].(string)
		body, _ := row[4].(string)
		if stmt, ok := s.buildEmbeddingStatement(et, eid, rid, title, body); ok {
			stmts = append(stmts, stmt)
		}
	}
	if len(stmts) == 0 {
		return 0, nil
	}
	if _, err := s.db.Transaction(ctx, stmts); err != nil {
		return 0, err
	}
	return len(stmts), nil
}

// VectorSearch ranks cached entities by pure-Go cosine similarity against queryVec.
func (s *Store) VectorSearch(ctx context.Context, queryVec []float32, limit int) ([]HybridSearchResult, error) {
	if s == nil || s.db == nil || len(queryVec) == 0 {
		return nil, nil
	}
	if limit <= 0 {
		limit = 30
	}
	rows, err := s.db.Query(ctx, `
		SELECT entity_type, entity_id, room_id, title, snippet, dim, quant, scale, vec_blob
		FROM entity_embeddings`)
	if err != nil {
		return nil, err
	}

	qNorm := vectorNorm(queryVec)
	if qNorm == 0 {
		return nil, nil
	}

	scored := make([]HybridSearchResult, 0, len(rows.Values))
	for _, row := range rows.Values {
		et, _ := row[0].(string)
		eid, _ := row[1].(string)
		rid, _ := row[2].(string)
		title, _ := row[3].(string)
		snip, _ := row[4].(string)
		dim, _ := row[5].(int64)
		quant, _ := row[6].(string)
		scale, _ := row[7].(float64)
		blob, _ := row[8].([]byte)
		if int(dim) != len(queryVec) || len(blob) == 0 {
			continue
		}
		var sim float64
		if quant == QuantFloat32 {
			sim = cosineFloat32Blob(queryVec, qNorm, blob)
		} else {
			sim = cosineInt8Blob(queryVec, qNorm, blob, scale)
		}
		if sim < minVectorSimilarity {
			continue
		}
		scored = append(scored, HybridSearchResult{
			EntityType:  et,
			EntityID:    eid,
			RoomID:      rid,
			Title:       title,
			Snippet:     snip,
			VectorScore: sim,
			MatchMode:   "semantic",
		})
	}

	sort.Slice(scored, func(i, j int) bool {
		if scored[i].VectorScore != scored[j].VectorScore {
			return scored[i].VectorScore > scored[j].VectorScore
		}
		return scored[i].EntityID < scored[j].EntityID
	})
	if len(scored) > limit {
		scored = scored[:limit]
	}
	for i := range scored {
		scored[i].VectorRank = i + 1
	}
	return scored, nil
}

// HybridSearch fuses SQLite FTS5 BM25 search with pure-Go semantic vector search
// using Reciprocal Rank Fusion (RRF: 1/(60+rank_fts) + 1/(60+rank_vec)).
func (s *Store) HybridSearch(ctx context.Context, query string, queryVec []float32, limit int) ([]HybridSearchResult, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	if limit <= 0 {
		limit = 30
	}
	candLimit := limit * 3
	if candLimit < 40 {
		candLimit = 40
	}

	ftsHits, ftsErr := s.Search(ctx, query, candLimit)
	if ftsErr != nil {
		ftsHits = nil
	}
	vecHits, vecErr := s.VectorSearch(ctx, queryVec, candLimit)
	if vecErr != nil {
		vecHits = nil
	}
	if len(ftsHits) == 0 && len(vecHits) == 0 {
		return nil, ftsErr
	}

	type acc struct {
		res HybridSearchResult
	}
	byKey := make(map[string]*acc, len(ftsHits)+len(vecHits))

	for idx, h := range ftsHits {
		rank := idx + 1
		key := h.EntityType + ":" + h.EntityID
		item := &acc{
			res: HybridSearchResult{
				EntityType: h.EntityType,
				EntityID:   h.EntityID,
				RoomID:     h.RoomID,
				Title:      h.Title,
				Snippet:    h.Snippet,
				FTSRank:    rank,
				RRFScore:   1.0 / (rrfRankConstant + float64(rank)),
				MatchMode:  "fts",
			},
		}
		byKey[key] = item
	}

	for idx, v := range vecHits {
		rank := idx + 1
		key := v.EntityType + ":" + v.EntityID
		vecContrib := 1.0 / (rrfRankConstant + float64(rank))
		if existing, ok := byKey[key]; ok {
			existing.res.VectorRank = rank
			existing.res.VectorScore = v.VectorScore
			existing.res.RRFScore += vecContrib
			existing.res.MatchMode = "hybrid"
			if existing.res.Snippet == "" && v.Snippet != "" {
				existing.res.Snippet = v.Snippet
			}
			continue
		}
		byKey[key] = &acc{
			res: HybridSearchResult{
				EntityType:  v.EntityType,
				EntityID:    v.EntityID,
				RoomID:      v.RoomID,
				Title:       v.Title,
				Snippet:     v.Snippet,
				VectorRank:  rank,
				VectorScore: v.VectorScore,
				RRFScore:    vecContrib,
				MatchMode:   "semantic",
			},
		}
	}

	fused := make([]HybridSearchResult, 0, len(byKey))
	for _, a := range byKey {
		fused = append(fused, a.res)
	}
	sort.Slice(fused, func(i, j int) bool {
		if math.Abs(fused[i].RRFScore-fused[j].RRFScore) > 1e-9 {
			return fused[i].RRFScore > fused[j].RRFScore
		}
		if fused[i].VectorScore != fused[j].VectorScore {
			return fused[i].VectorScore > fused[j].VectorScore
		}
		if fused[i].FTSRank != fused[j].FTSRank {
			if fused[i].FTSRank == 0 {
				return false
			}
			if fused[j].FTSRank == 0 {
				return true
			}
			return fused[i].FTSRank < fused[j].FTSRank
		}
		return fused[i].EntityID < fused[j].EntityID
	})
	if len(fused) > limit {
		fused = fused[:limit]
	}
	return fused, nil
}

// UpsertMemoryEntries caches Personal Memory journals and indexes them for FTS5 and vector search.
func (s *Store) UpsertMemoryEntries(ctx context.Context, tenantID string, entries []api.PersonalMemoryEntryC2) error {
	if s == nil || s.db == nil || len(entries) == 0 {
		return nil
	}
	stmts := make([]sqlite.Statement, 0, len(entries)*4)
	for _, e := range entries {
		raw, err := json.Marshal(e)
		if err != nil {
			return err
		}
		body := strings.TrimSpace(e.Summary)
		if strings.TrimSpace(e.Content) != "" {
			if body != "" {
				body += "\n" + strings.TrimSpace(e.Content)
			} else {
				body = strings.TrimSpace(e.Content)
			}
		}
		upd := e.UpdatedAt
		if upd.IsZero() {
			upd = time.Now().UTC()
		}
		stmts = append(stmts,
			sqlite.Statement{
				SQL: `INSERT INTO memory_entries(entry_id, tenant_id, kind, title, summary, content, payload_json, updated_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				      ON CONFLICT(entry_id) DO UPDATE SET
				        kind=excluded.kind, title=excluded.title, summary=excluded.summary,
				        content=excluded.content, payload_json=excluded.payload_json, updated_at=excluded.updated_at`,
				Args: []any{e.ID, tenantID, e.Kind, e.Title, e.Summary, e.Content, string(raw), upd.UTC().Format(time.RFC3339Nano)},
			},
			sqlite.Statement{SQL: `DELETE FROM search_fts WHERE entity_type='memory' AND entity_id=?`, Args: []any{e.ID}},
			sqlite.Statement{SQL: `INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('memory', ?, '', ?, ?)`, Args: []any{e.ID, e.Title, body}},
		)
		if embStmt, ok := s.buildEmbeddingStatement("memory", e.ID, "", e.Title, body); ok {
			stmts = append(stmts, embStmt)
		}
	}
	_, err := s.db.Transaction(ctx, stmts)
	return err
}

// ListMemoryEntries returns cached Personal Memory entries newest first.
func (s *Store) ListMemoryEntries(ctx context.Context, tenantID string) ([]api.PersonalMemoryEntryC2, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	sql := `SELECT payload_json FROM memory_entries`
	var args []any
	if tenantID != "" {
		sql += ` WHERE tenant_id = ?`
		args = append(args, tenantID)
	}
	sql += ` ORDER BY updated_at DESC`
	rows, err := s.db.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out := make([]api.PersonalMemoryEntryC2, 0, len(rows.Values))
	for _, row := range rows.Values {
		if raw, ok := row[0].(string); ok {
			var item api.PersonalMemoryEntryC2
			if json.Unmarshal([]byte(raw), &item) == nil {
				out = append(out, item)
			}
		}
	}
	return out, nil
}

// UpsertWikiNodes caches Personal Wiki nodes and indexes them for FTS5 and vector search.
func (s *Store) UpsertWikiNodes(ctx context.Context, tenantID string, nodes []api.WikiGraphNode) error {
	if s == nil || s.db == nil || len(nodes) == 0 {
		return nil
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	stmts := make([]sqlite.Statement, 0, len(nodes)*4)
	for _, n := range nodes {
		raw, err := json.Marshal(n)
		if err != nil {
			return err
		}
		bodyParts := []string{}
		if strings.TrimSpace(n.Description) != "" {
			bodyParts = append(bodyParts, strings.TrimSpace(n.Description))
		}
		if strings.TrimSpace(n.Body) != "" {
			bodyParts = append(bodyParts, strings.TrimSpace(n.Body))
		}
		if len(n.Tags) > 0 {
			bodyParts = append(bodyParts, strings.Join(n.Tags, " "))
		}
		body := strings.Join(bodyParts, "\n")
		stmts = append(stmts,
			sqlite.Statement{
				SQL: `INSERT INTO wiki_nodes(node_id, tenant_id, title, category, description, body, payload_json, updated_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				      ON CONFLICT(node_id) DO UPDATE SET
				        title=excluded.title, category=excluded.category, description=excluded.description,
				        body=excluded.body, payload_json=excluded.payload_json, updated_at=excluded.updated_at`,
				Args: []any{n.ID, tenantID, n.Title, n.Category, n.Description, n.Body, string(raw), now},
			},
			sqlite.Statement{SQL: `DELETE FROM search_fts WHERE entity_type='wiki' AND entity_id=?`, Args: []any{n.ID}},
			sqlite.Statement{SQL: `INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('wiki', ?, '', ?, ?)`, Args: []any{n.ID, n.Title, body}},
		)
		if embStmt, ok := s.buildEmbeddingStatement("wiki", n.ID, "", n.Title, body); ok {
			stmts = append(stmts, embStmt)
		}
	}
	_, err := s.db.Transaction(ctx, stmts)
	return err
}

// ListWikiNodes returns cached Personal Wiki graph nodes.
func (s *Store) ListWikiNodes(ctx context.Context, tenantID string) ([]api.WikiGraphNode, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	sql := `SELECT payload_json FROM wiki_nodes`
	var args []any
	if tenantID != "" {
		sql += ` WHERE tenant_id = ?`
		args = append(args, tenantID)
	}
	sql += ` ORDER BY updated_at DESC`
	rows, err := s.db.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out := make([]api.WikiGraphNode, 0, len(rows.Values))
	for _, row := range rows.Values {
		if raw, ok := row[0].(string); ok {
			var item api.WikiGraphNode
			if json.Unmarshal([]byte(raw), &item) == nil {
				out = append(out, item)
			}
		}
	}
	return out, nil
}

// ListRoutines returns cached routines ordered by updated_at descending.
func (s *Store) ListRoutines(ctx context.Context) ([]api.Routine, error) {
	if s == nil || s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(ctx, `SELECT payload_json FROM routines ORDER BY updated_at DESC`)
	if err != nil {
		return nil, err
	}
	out := make([]api.Routine, 0, len(rows.Values))
	for _, row := range rows.Values {
		if raw, ok := row[0].(string); ok {
			var item api.Routine
			if json.Unmarshal([]byte(raw), &item) == nil {
				out = append(out, item)
			}
		}
	}
	return out, nil
}

func quantizeVecInt8(vec []float32) ([]byte, float32) {
	var maxAbs float32
	for _, v := range vec {
		av := float32(math.Abs(float64(v)))
		if av > maxAbs {
			maxAbs = av
		}
	}
	blob := make([]byte, len(vec))
	if maxAbs == 0 {
		return blob, 0
	}
	scale := maxAbs / 127.0
	invScale := 127.0 / maxAbs
	for i, v := range vec {
		q := int(math.Round(float64(v * invScale)))
		if q > 127 {
			q = 127
		} else if q < -127 {
			q = -127
		}
		blob[i] = byte(int8(q))
	}
	return blob, scale
}

func encodeFloat32Blob(vec []float32) []byte {
	blob := make([]byte, len(vec)*4)
	for i, v := range vec {
		binary.LittleEndian.PutUint32(blob[i*4:(i+1)*4], math.Float32bits(v))
	}
	return blob
}

func vectorNorm(vec []float32) float64 {
	var sum float64
	for _, v := range vec {
		f := float64(v)
		sum += f * f
	}
	return math.Sqrt(sum)
}

func cosineInt8Blob(query []float32, qNorm float64, blob []byte, scale float64) float64 {
	if len(query) != len(blob) || scale == 0 || qNorm == 0 {
		return 0
	}
	var dot, bSum float64
	for i := 0; i < len(query); i++ {
		bv := float64(int8(blob[i])) * scale
		dot += float64(query[i]) * bv
		bSum += bv * bv
	}
	if bSum == 0 {
		return 0
	}
	return dot / (qNorm * math.Sqrt(bSum))
}

func cosineFloat32Blob(query []float32, qNorm float64, blob []byte) float64 {
	if len(blob) != len(query)*4 || qNorm == 0 {
		return 0
	}
	var dot, bSum float64
	for i := 0; i < len(query); i++ {
		bv := float64(math.Float32frombits(binary.LittleEndian.Uint32(blob[i*4 : (i+1)*4])))
		dot += float64(query[i]) * bv
		bSum += bv * bv
	}
	if bSum == 0 {
		return 0
	}
	return dot / (qNorm * math.Sqrt(bSum))
}

func truncateSnippet(s string, maxRunes int) string {
	s = strings.Join(strings.Fields(strings.TrimSpace(s)), " ")
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "..."
}

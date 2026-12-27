package telemetry

import (
	"database/sql"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	sdb "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
)

const (
	rollupRetentionDays         = 35
	maxRollupSamplesPerModelDay = 256
	maxRollupSummaryModels      = 128
	// Physical/sanity ceilings so clock-quantization glitches or cumulative
	// multi-step token totals never poison 7d/30d averages or percentiles.
	maxRollupDecodeTokS  = 20_000.0
	maxRollupPrefillTokS = 100_000.0
	maxRollupTTFTMs      = 3_600_000.0
)

// CompletedRequestMetric holds privacy-safe numeric metrics from one finalized
// inference call recorded into the persistent SQLite rollup store.
type CompletedRequestMetric struct {
	ModelID          string
	Engine           string
	Client           string
	Timestamp        time.Time
	PromptTokens     uint64
	CompletionTokens uint64
	CachedTokens     uint64
	DecodeTokS       *float64
	PrefillTokS      *float64
	TTFTMs           *float64
}

// ModelPerfRollup summarizes persistent daily aggregates for one local model
// across a 7d or 30d window.
type ModelPerfRollup struct {
	ModelID          string   `json:"model_id"`
	Engine           string   `json:"engine"`
	RequestCount     int64    `json:"request_count"`
	PromptTokens     int64    `json:"prompt_tokens"`
	CompletionTokens int64    `json:"completion_tokens"`
	CachedTokens     int64    `json:"cached_tokens"`
	DecodeTokSAvg    *float64 `json:"decode_tok_s_avg,omitempty"`
	DecodeTokSP50    *float64 `json:"decode_tok_s_p50,omitempty"`
	DecodeTokSP95    *float64 `json:"decode_tok_s_p95,omitempty"`
	PrefillTokSAvg   *float64 `json:"prefill_tok_s_avg,omitempty"`
	PrefillTokSP50   *float64 `json:"prefill_tok_s_p50,omitempty"`
	TTFTMsP50        *float64 `json:"ttft_ms_p50,omitempty"`
	TTFTMsP95        *float64 `json:"ttft_ms_p95,omitempty"`
	ErrorCount       int64    `json:"error_count"`
	EvictionCount    int64    `json:"eviction_count"`
	LastSeenDay      string   `json:"last_seen_day,omitempty"`
}

// PerfRollupSummary is returned by PerfRollupStore.Summary.
type PerfRollupSummary struct {
	Window      string            `json:"window"`
	WindowDays  int               `json:"window_days"`
	GeneratedAt string            `json:"generated_at"`
	Models      []ModelPerfRollup `json:"models"`
}

// PerfRollupStore persists lightweight daily per-model inference aggregates and
// bounded latency/throughput sample reservoirs in a Daemon-local SQLite file.
type PerfRollupStore struct {
	mu          sync.Mutex
	db          *sql.DB
	now         func() time.Time
	closed      bool
	writeCount  uint64
	lastPrunedD string
}

// OpenPerfRollupStore opens or initializes the SQLite rollup database at dbPath.
func OpenPerfRollupStore(dbPath string, now func() time.Time) (*PerfRollupStore, error) {
	if now == nil {
		now = time.Now
	}
	db, err := sdb.Open(dbPath)
	if err != nil {
		return nil, err
	}
	// SQLite WAL works best with a single writer connection inside the Daemon.
	db.SetMaxOpenConns(1)
	if err := initPerfRollupSchema(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &PerfRollupStore{
		db:  db,
		now: now,
	}, nil
}

func initPerfRollupSchema(db *sql.DB) error {
	const schema = `
CREATE TABLE IF NOT EXISTS model_perf_daily (
	model_id TEXT NOT NULL,
	engine TEXT NOT NULL,
	day TEXT NOT NULL,
	request_count INTEGER NOT NULL DEFAULT 0,
	prompt_tokens INTEGER NOT NULL DEFAULT 0,
	completion_tokens INTEGER NOT NULL DEFAULT 0,
	cached_tokens INTEGER NOT NULL DEFAULT 0,
	decode_tok_s_sum REAL NOT NULL DEFAULT 0,
	decode_tok_s_count INTEGER NOT NULL DEFAULT 0,
	prefill_tok_s_sum REAL NOT NULL DEFAULT 0,
	prefill_tok_s_count INTEGER NOT NULL DEFAULT 0,
	ttft_ms_sum REAL NOT NULL DEFAULT 0,
	ttft_ms_count INTEGER NOT NULL DEFAULT 0,
	error_count INTEGER NOT NULL DEFAULT 0,
	eviction_count INTEGER NOT NULL DEFAULT 0,
	updated_at_ms INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (model_id, engine, day)
);

CREATE TABLE IF NOT EXISTS model_perf_samples (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	model_id TEXT NOT NULL,
	engine TEXT NOT NULL,
	day TEXT NOT NULL,
	decode_tok_s REAL,
	prefill_tok_s REAL,
	ttft_ms REAL,
	recorded_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_perf_daily_day
	ON model_perf_daily (day);

CREATE INDEX IF NOT EXISTS idx_model_perf_samples_lookup
	ON model_perf_samples (model_id, engine, day, id);
`
	_, err := db.Exec(schema)
	return err
}

// Close closes the underlying SQLite connection.
func (s *PerfRollupStore) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if s.db == nil {
		return nil
	}
	return s.db.Close()
}

// RecordRequest upserts daily request counters and records one bounded numeric sample.
func (s *PerfRollupStore) RecordRequest(m CompletedRequestMetric) error {
	if s == nil {
		return nil
	}
	modelID := clipTelemetryString(m.ModelID, 160)
	if modelID == "" {
		return nil
	}
	engine := normalizeRollupEngine(modelID, m.Engine, m.Client)
	ts := m.Timestamp
	if ts.IsZero() {
		ts = s.now()
	}
	day := ts.UTC().Format("2006-01-02")
	tsMs := max(ts.UnixMilli(), 0)

	promptTok := clampUint64ToInt64(m.PromptTokens)
	compTok := clampUint64ToInt64(m.CompletionTokens)
	cachedTok := min(clampUint64ToInt64(m.CachedTokens), promptTok)

	var decSum, preSum, ttftSum float64
	var decCnt, preCnt, ttftCnt int64
	var decVal, preVal, ttftVal sql.NullFloat64
	hasValidDecode := validBoundedPositiveFloat(m.DecodeTokS, maxRollupDecodeTokS)
	if hasValidDecode {
		v := round2(*m.DecodeTokS)
		decSum = v
		decCnt = 1
		decVal = sql.NullFloat64{Float64: v, Valid: true}
	}
	// Context-occupancy-only reports (0 completion tokens and no decode rate)
	// lack cache/decode separation and must not fabricate prefill throughput.
	if (compTok > 0 || hasValidDecode) && validBoundedPositiveFloat(m.PrefillTokS, maxRollupPrefillTokS) {
		v := round2(*m.PrefillTokS)
		preSum = v
		preCnt = 1
		preVal = sql.NullFloat64{Float64: v, Valid: true}
	}
	if validBoundedNonNegativeFloat(m.TTFTMs, maxRollupTTFTMs) {
		v := round1(*m.TTFTMs)
		ttftSum = v
		ttftCnt = 1
		ttftVal = sql.NullFloat64{Float64: v, Valid: true}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return errors.New("perf rollup store is closed")
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() {
		if tx != nil {
			_ = tx.Rollback()
		}
	}()

	_, err = tx.Exec(`
INSERT INTO model_perf_daily (
	model_id, engine, day,
	request_count, prompt_tokens, completion_tokens, cached_tokens,
	decode_tok_s_sum, decode_tok_s_count,
	prefill_tok_s_sum, prefill_tok_s_count,
	ttft_ms_sum, ttft_ms_count,
	updated_at_ms
) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(model_id, engine, day) DO UPDATE SET
	request_count = CASE WHEN request_count < 0 THEN 1 WHEN request_count >= 9223372036854775807 - 1 THEN 9223372036854775807 ELSE request_count + 1 END,
	prompt_tokens = CASE WHEN prompt_tokens < 0 THEN excluded.prompt_tokens WHEN prompt_tokens >= 9223372036854775807 - excluded.prompt_tokens THEN 9223372036854775807 ELSE prompt_tokens + excluded.prompt_tokens END,
	completion_tokens = CASE WHEN completion_tokens < 0 THEN excluded.completion_tokens WHEN completion_tokens >= 9223372036854775807 - excluded.completion_tokens THEN 9223372036854775807 ELSE completion_tokens + excluded.completion_tokens END,
	cached_tokens = CASE WHEN cached_tokens < 0 THEN excluded.cached_tokens WHEN cached_tokens >= 9223372036854775807 - excluded.cached_tokens THEN 9223372036854775807 ELSE cached_tokens + excluded.cached_tokens END,
	decode_tok_s_sum = decode_tok_s_sum + excluded.decode_tok_s_sum,
	decode_tok_s_count = CASE WHEN decode_tok_s_count < 0 THEN excluded.decode_tok_s_count WHEN decode_tok_s_count >= 9223372036854775807 - excluded.decode_tok_s_count THEN 9223372036854775807 ELSE decode_tok_s_count + excluded.decode_tok_s_count END,
	prefill_tok_s_sum = prefill_tok_s_sum + excluded.prefill_tok_s_sum,
	prefill_tok_s_count = CASE WHEN prefill_tok_s_count < 0 THEN excluded.prefill_tok_s_count WHEN prefill_tok_s_count >= 9223372036854775807 - excluded.prefill_tok_s_count THEN 9223372036854775807 ELSE prefill_tok_s_count + excluded.prefill_tok_s_count END,
	ttft_ms_sum = ttft_ms_sum + excluded.ttft_ms_sum,
	ttft_ms_count = CASE WHEN ttft_ms_count < 0 THEN excluded.ttft_ms_count WHEN ttft_ms_count >= 9223372036854775807 - excluded.ttft_ms_count THEN 9223372036854775807 ELSE ttft_ms_count + excluded.ttft_ms_count END,
	updated_at_ms = excluded.updated_at_ms
`,
		modelID, engine, day,
		promptTok, compTok, cachedTok,
		decSum, decCnt,
		preSum, preCnt,
		ttftSum, ttftCnt,
		tsMs,
	)
	if err != nil {
		return err
	}

	if decVal.Valid || preVal.Valid || ttftVal.Valid {
		if _, err = tx.Exec(`
INSERT INTO model_perf_samples (model_id, engine, day, decode_tok_s, prefill_tok_s, ttft_ms, recorded_at_ms)
VALUES (?, ?, ?, ?, ?, ?, ?)
`, modelID, engine, day, decVal, preVal, ttftVal, tsMs); err != nil {
			return err
		}
		// Keep sample reservoir bounded per (model_id, engine, day) so disk usage remains tiny.
		if _, err = tx.Exec(`
DELETE FROM model_perf_samples
WHERE model_id = ? AND engine = ? AND day = ?
  AND id NOT IN (
	SELECT id FROM model_perf_samples
	WHERE model_id = ? AND engine = ? AND day = ?
	ORDER BY id DESC
	LIMIT ?
  )
`, modelID, engine, day, modelID, engine, day, maxRollupSamplesPerModelDay); err != nil {
			return err
		}
	}

	s.writeCount++
	if s.lastPrunedD != day || s.writeCount%64 == 0 {
		cutoff := ts.UTC().AddDate(0, 0, -rollupRetentionDays).Format("2006-01-02")
		_, _ = tx.Exec(`DELETE FROM model_perf_daily WHERE day < ?`, cutoff)
		_, _ = tx.Exec(`DELETE FROM model_perf_samples WHERE day < ?`, cutoff)
		s.lastPrunedD = day
	}

	if err = tx.Commit(); err != nil {
		return err
	}
	tx = nil
	return nil
}

// RecordError increments the daily error counter for a model.
func (s *PerfRollupStore) RecordError(modelID, engine string, at time.Time) error {
	return s.incrementCounter(modelID, engine, at, "error_count")
}

// RecordEviction increments the daily eviction counter (SoftYield, ExclusiveLease, OOM step-down) for a model.
func (s *PerfRollupStore) RecordEviction(modelID, engine string, at time.Time) error {
	return s.incrementCounter(modelID, engine, at, "eviction_count")
}

func (s *PerfRollupStore) incrementCounter(modelID, engine string, at time.Time, column string) error {
	if s == nil {
		return nil
	}
	trimmedModel := clipTelemetryString(modelID, 160)
	if trimmedModel == "" {
		return nil
	}
	var query string
	switch column {
	case "error_count":
		query = `
INSERT INTO model_perf_daily (model_id, engine, day, error_count, updated_at_ms)
VALUES (?, ?, ?, 1, ?)
ON CONFLICT(model_id, engine, day) DO UPDATE SET
	error_count = CASE WHEN error_count < 0 THEN 1 WHEN error_count >= 9223372036854775807 - 1 THEN 9223372036854775807 ELSE error_count + 1 END,
	updated_at_ms = excluded.updated_at_ms
`
	case "eviction_count":
		query = `
INSERT INTO model_perf_daily (model_id, engine, day, eviction_count, updated_at_ms)
VALUES (?, ?, ?, 1, ?)
ON CONFLICT(model_id, engine, day) DO UPDATE SET
	eviction_count = CASE WHEN eviction_count < 0 THEN 1 WHEN eviction_count >= 9223372036854775807 - 1 THEN 9223372036854775807 ELSE eviction_count + 1 END,
	updated_at_ms = excluded.updated_at_ms
`
	default:
		return fmt.Errorf("unsupported counter column %q", column)
	}
	normEngine := normalizeRollupEngine(trimmedModel, engine, "")
	if at.IsZero() {
		at = s.now()
	}
	day := at.UTC().Format("2006-01-02")
	tsMs := max(at.UnixMilli(), 0)

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return errors.New("perf rollup store is closed")
	}
	_, err := s.db.Exec(query, trimmedModel, normEngine, day, tsMs)
	return err
}

// Summary aggregates per-model performance across windowDays (7 or 30).
func (s *PerfRollupStore) Summary(windowDays int) (PerfRollupSummary, error) {
	return s.SummaryWithEngineResolver(windowDays, nil)
}

// SummaryWithEngineResolver aggregates per-model performance across windowDays
// (7 or 30), reclassifying legacy rows stamped with empty/"local"/"other"
// engines without mutating existing SQLite schemas.
func (s *PerfRollupStore) SummaryWithEngineResolver(
	windowDays int,
	resolveEngine func(modelID, storedEngine string) string,
) (PerfRollupSummary, error) {
	if windowDays != 30 {
		windowDays = 7
	}
	windowLabel := "7d"
	if windowDays == 30 {
		windowLabel = "30d"
	}
	now := time.Now()
	if s != nil && s.now != nil {
		now = s.now()
	}
	res := PerfRollupSummary{
		Window:      windowLabel,
		WindowDays:  windowDays,
		GeneratedAt: now.UTC().Format(time.RFC3339),
		Models:      []ModelPerfRollup{},
	}
	if s == nil {
		return res, nil
	}

	cutoffDay := now.UTC().AddDate(0, 0, -(windowDays - 1)).Format("2006-01-02")

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil {
		return res, errors.New("perf rollup store is closed")
	}

	type modelKey struct {
		modelID string
		engine  string
	}
	type rawDailyRow struct {
		modelID       string
		storedEngine  string
		resolved      string
		legacyProxy   bool
		reqCount      int64
		promptTok     int64
		compTok       int64
		cachedTok     int64
		decSum        float64
		decCnt        int64
		preSum        float64
		preCnt        int64
		errCount      int64
		evictionCount int64
		lastDay       string
	}
	// Query per-day rows directly instead of SQLite SUM() so multi-day
	// integer totals exceeding math.MaxInt64 never trigger SQLite's
	// "integer overflow" error and legacy REAL columns scan cleanly.
	rows, err := s.db.Query(`
SELECT
	model_id,
	engine,
	request_count,
	prompt_tokens,
	completion_tokens,
	cached_tokens,
	decode_tok_s_sum,
	decode_tok_s_count,
	prefill_tok_s_sum,
	prefill_tok_s_count,
	error_count,
	eviction_count,
	day
FROM model_perf_daily
WHERE day >= ?
`, cutoffDay)
	if err != nil {
		return res, err
	}
	defer rows.Close()

	rawRows := make([]rawDailyRow, 0)
	concreteEngines := make(map[string]map[string]struct{})
	for rows.Next() {
		var r rawDailyRow
		var reqCnt, promptTok, compTok, cachedTok, decCnt, preCnt, errCnt, evictCnt saturatedInt64
		if scanErr := rows.Scan(
			&r.modelID, &r.storedEngine,
			&reqCnt, &promptTok, &compTok, &cachedTok,
			&r.decSum, &decCnt,
			&r.preSum, &preCnt,
			&errCnt, &evictCnt,
			&r.lastDay,
		); scanErr != nil {
			return res, scanErr
		}
		r.reqCount = int64(reqCnt)
		r.promptTok = int64(promptTok)
		r.compTok = int64(compTok)
		r.cachedTok = int64(cachedTok)
		r.decCnt = int64(decCnt)
		r.preCnt = int64(preCnt)
		r.errCount = int64(errCnt)
		r.evictionCount = int64(evictCnt)
		if r.compTok == 0 && r.decCnt == 0 {
			r.preSum = 0
			r.preCnt = 0
		}

		if resolveEngine != nil {
			r.resolved = normalizeRollupEngine(r.modelID, resolveEngine(r.modelID, r.storedEngine), "")
		} else {
			r.resolved = normalizeRollupEngine(r.modelID, r.storedEngine, "")
		}
		r.legacyProxy = r.resolved == "proxy" && isLegacyLocalDefaultEngine(r.storedEngine)
		if !r.legacyProxy && isConcreteRollupEngine(r.resolved) {
			if concreteEngines[r.modelID] == nil {
				concreteEngines[r.modelID] = make(map[string]struct{})
			}
			concreteEngines[r.modelID][r.resolved] = struct{}{}
		}
		rawRows = append(rawRows, r)
	}
	if err := rows.Err(); err != nil {
		return res, err
	}
	if len(rawRows) == 0 {
		return res, nil
	}

	type mergedRollup struct {
		item   ModelPerfRollup
		decSum float64
		decCnt int64
		preSum float64
		preCnt int64
	}
	byKey := make(map[modelKey]*mergedRollup, len(rawRows))
	rawToMerged := make(map[modelKey]modelKey, len(rawRows))
	for i := range rawRows {
		r := &rawRows[i]
		// If a legacy empty/"local"/"other" row fell back to generic "proxy"
		// and the same model already has a single concrete engine in this
		// window (e.g. post-upgrade "antigravity" or an uninstalled local
		// model's "omlx"), fold them cleanly instead of splitting the model
		// into two rows.
		if r.legacyProxy && len(concreteEngines[r.modelID]) == 1 {
			for onlyEngine := range concreteEngines[r.modelID] {
				r.resolved = onlyEngine
			}
		}
		rawKey := modelKey{modelID: r.modelID, engine: r.storedEngine}
		mergedKey := modelKey{modelID: r.modelID, engine: r.resolved}
		rawToMerged[rawKey] = mergedKey

		agg := byKey[mergedKey]
		if agg == nil {
			agg = &mergedRollup{
				item: ModelPerfRollup{
					ModelID: r.modelID,
					Engine:  r.resolved,
				},
			}
			byKey[mergedKey] = agg
		}
		agg.item.RequestCount = saturatingAddInt64(agg.item.RequestCount, r.reqCount)
		agg.item.PromptTokens = saturatingAddInt64(agg.item.PromptTokens, r.promptTok)
		agg.item.CompletionTokens = saturatingAddInt64(agg.item.CompletionTokens, r.compTok)
		agg.item.CachedTokens = saturatingAddInt64(agg.item.CachedTokens, r.cachedTok)
		agg.item.ErrorCount = saturatingAddInt64(agg.item.ErrorCount, r.errCount)
		agg.item.EvictionCount = saturatingAddInt64(agg.item.EvictionCount, r.evictionCount)
		if r.lastDay > agg.item.LastSeenDay {
			agg.item.LastSeenDay = r.lastDay
		}
		agg.decSum += r.decSum
		agg.decCnt = saturatingAddInt64(agg.decCnt, r.decCnt)
		agg.preSum += r.preSum
		agg.preCnt = saturatingAddInt64(agg.preCnt, r.preCnt)
	}

	sampleRows, err := s.db.Query(`
SELECT
	s.model_id,
	s.engine,
	s.decode_tok_s,
	CASE WHEN COALESCE(d.completion_tokens, 0) > 0 OR COALESCE(d.decode_tok_s_count, 0) > 0 THEN s.prefill_tok_s ELSE NULL END,
	s.ttft_ms
FROM model_perf_samples s
LEFT JOIN model_perf_daily d
	ON d.model_id = s.model_id AND d.engine = s.engine AND d.day = s.day
WHERE s.day >= ?
`, cutoffDay)
	if err != nil {
		return res, err
	}
	defer sampleRows.Close()

	type sampleBuckets struct {
		decode  []float64
		prefill []float64
		ttft    []float64
	}
	buckets := make(map[modelKey]*sampleBuckets, len(byKey))
	for sampleRows.Next() {
		var modelID, storedEngine string
		var dec, pre, ttft sql.NullFloat64
		if scanErr := sampleRows.Scan(&modelID, &storedEngine, &dec, &pre, &ttft); scanErr != nil {
			return res, scanErr
		}
		mergedKey, exists := rawToMerged[modelKey{modelID: modelID, engine: storedEngine}]
		if !exists {
			continue
		}
		b := buckets[mergedKey]
		if b == nil {
			b = &sampleBuckets{}
			buckets[mergedKey] = b
		}
		if dec.Valid && validBoundedPositiveFloat(&dec.Float64, maxRollupDecodeTokS) {
			b.decode = append(b.decode, dec.Float64)
		}
		if pre.Valid && validBoundedPositiveFloat(&pre.Float64, maxRollupPrefillTokS) {
			b.prefill = append(b.prefill, pre.Float64)
		}
		if ttft.Valid && validBoundedNonNegativeFloat(&ttft.Float64, maxRollupTTFTMs) {
			b.ttft = append(b.ttft, ttft.Float64)
		}
	}
	if err := sampleRows.Err(); err != nil {
		return res, err
	}

	order := make([]modelKey, 0, len(byKey))
	for key := range byKey {
		order = append(order, key)
	}
	slices.SortFunc(order, func(a, b modelKey) int {
		ra := byKey[a].item.RequestCount
		rb := byKey[b].item.RequestCount
		if ra != rb {
			if ra > rb {
				return -1
			}
			return 1
		}
		if c := strings.Compare(a.modelID, b.modelID); c != 0 {
			return c
		}
		return strings.Compare(a.engine, b.engine)
	})
	if len(order) > maxRollupSummaryModels {
		order = order[:maxRollupSummaryModels]
	}

	res.Models = make([]ModelPerfRollup, 0, len(order))
	for _, key := range order {
		agg := byKey[key]
		item := agg.item
		if item.CachedTokens > item.PromptTokens {
			item.CachedTokens = item.PromptTokens
		}
		if agg.decCnt > 0 && agg.decSum > 0 {
			avg := round1(agg.decSum / float64(agg.decCnt))
			if avg > 0 && avg <= maxRollupDecodeTokS {
				item.DecodeTokSAvg = &avg
			}
		}
		if (item.CompletionTokens > 0 || agg.decCnt > 0) && agg.preCnt > 0 && agg.preSum > 0 {
			avg := round1(agg.preSum / float64(agg.preCnt))
			if avg > 0 && avg <= maxRollupPrefillTokS {
				item.PrefillTokSAvg = &avg
			}
		}
		if b := buckets[key]; b != nil {
			if len(b.decode) > 0 {
				slices.Sort(b.decode)
				p50 := round1(percentile(b.decode, 0.50))
				p95 := round1(percentile(b.decode, 0.95))
				item.DecodeTokSP50 = &p50
				item.DecodeTokSP95 = &p95
			}
			if (item.CompletionTokens > 0 || agg.decCnt > 0) && len(b.prefill) > 0 {
				slices.Sort(b.prefill)
				p50 := round1(percentile(b.prefill, 0.50))
				item.PrefillTokSP50 = &p50
			}
			if len(b.ttft) > 0 {
				slices.Sort(b.ttft)
				p50 := round1(percentile(b.ttft, 0.50))
				p95 := round1(percentile(b.ttft, 0.95))
				item.TTFTMsP50 = &p50
				item.TTFTMsP95 = &p95
			}
		}
		res.Models = append(res.Models, item)
	}
	return res, nil
}

func canonicalizeKnownLocalEngine(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "llama.cpp", "llama_cpp", "llamacpp", "llama-server":
		return "llama.cpp"
	case "omlx", "omlx_managed", "omlx_attached", "omlx-server", "omlx-serve", "o-mlx":
		return "omlx"
	case "mlx", "mlx-lm", "mlx-serve":
		return "mlx"
	case "ollama":
		return "ollama"
	case "lmstudio", "lm_studio", "lm-studio":
		return "lmstudio"
	case "polystrata":
		return "polystrata"
	case "strata":
		return "strata"
	case "vllm":
		return "vllm"
	case "coreml":
		return "coreml"
	case "gguf":
		return "gguf"
	case "local-llm":
		return "local-llm"
	case "local_llm":
		return "local_llm"
	case "pi-local":
		return "pi-local"
	default:
		return ""
	}
}

// CanonicalConcreteEngine returns the canonical rollup engine token when
// engine names a concrete local runtime or known cloud/agent provider, or ""
// for generic, unresolved, or malformed tokens (such as "local", "cloud",
// "api", "gateway", "proxy", "remote", "other", "pi", or arbitrary strings).
func CanonicalConcreteEngine(engine string) string {
	if localEng := canonicalizeKnownLocalEngine(engine); localEng != "" {
		return localEng
	}
	return canonicalizeKnownProviderEngine(engine)
}

func canonicalizeKnownProviderEngine(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "codex":
		return "codex"
	case "antigravity", "agy":
		return "antigravity"
	case "claude", "claude-code", "claude_code":
		return "claude"
	case "byok":
		return "byok"
	case "byor":
		return "byor"
	case "cursor":
		return "cursor"
	case "opencode":
		return "opencode"
	case "hermes":
		return "hermes"
	case "dsh":
		return "dsh"
	case "openai":
		return "openai"
	case "anthropic":
		return "anthropic"
	case "google":
		return "google"
	case "gemini":
		return "gemini"
	case "deepseek":
		return "deepseek"
	case "openrouter":
		return "openrouter"
	case "magpie":
		return "magpie"
	case "kimi", "moonshot", "qwen", "qwen-code", "aider", "goose", "cline", "windsurf",
		"xai", "grok", "mistral", "cohere", "groq", "together", "fireworks",
		"bedrock", "vertex", "azure", "perplexity", "minimax", "zhipu", "glm",
		"siliconflow", "volcengine", "doubao", "baichuan":
		return strings.ToLower(strings.TrimSpace(engine))
	default:
		return ""
	}
}

func isByokModelID(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	return lower == "localmodels-byok" ||
		strings.HasPrefix(lower, "localmodels-byok/") ||
		strings.HasSuffix(lower, "/localmodels-byok")
}

func isExternalGatewayModelID(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	return lower == "extgw-magpie" || strings.HasPrefix(lower, "extgw-magpie/")
}

func isLocalLibraryModelID(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	if lower == "" || isByokModelID(lower) || isExternalGatewayModelID(lower) {
		return false
	}
	return strings.HasPrefix(lower, "localmodels-lib-") ||
		strings.HasPrefix(lower, "localmodels-lib/") ||
		strings.HasPrefix(lower, "localmodels-library/") ||
		strings.HasPrefix(lower, "localmodels/")
}

// ResolveExplicitRollupEngine returns the canonical rollup engine implied by
// explicitEngine for modelID, rejecting generic/malformed tokens and rejecting
// conflicting local engines on reserved cloud/BYOR/proxy model namespaces.
// Returns "" when caller fallback (such as runtimeType or catalog lookup)
// should continue.
func ResolveExplicitRollupEngine(modelID, explicitEngine string) string {
	reservedEng, isReservedNonLocal := reservedNonLocalEngineFromModelID(modelID)
	if isReservedNonLocal {
		if providerEng := canonicalizeKnownProviderEngine(explicitEngine); providerEng != "" {
			return providerEng
		}
		return reservedEng
	}
	return CanonicalConcreteEngine(explicitEngine)
}

func reservedNonLocalEngineFromModelID(modelID string) (engine string, reserved bool) {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	if lower == "" || isLocalLibraryModelID(lower) || isByokModelID(lower) {
		return "", false
	}
	if isExternalGatewayModelID(lower) || strings.HasPrefix(lower, "auto/") || strings.HasPrefix(lower, "group/") {
		return "proxy", true
	}
	if prefix, _, hasSlash := strings.Cut(lower, "/"); hasSlash {
		if prefix == "deepseek-official" {
			return "deepseek", true
		}
		if provider := canonicalizeKnownProviderEngine(prefix); provider != "" {
			return provider, true
		}
	}
	if provider := canonicalizeKnownProviderEngine(lower); provider != "" {
		return provider, true
	}
	if strings.HasPrefix(lower, "gemini-") {
		return "", true
	}
	if strings.HasPrefix(lower, "claude-") {
		return "claude", true
	}
	return "", false
}

func classifyRollupEngineFromClient(client string) string {
	switch strings.ToLower(strings.TrimSpace(client)) {
	case "codex":
		return "codex"
	case "antigravity":
		return "antigravity"
	case "claude", "claude code":
		return "claude"
	default:
		return ""
	}
}

func isConcreteRollupEngine(engine string) bool {
	return CanonicalConcreteEngine(engine) != ""
}

func isLegacyLocalDefaultEngine(storedEngine string) bool {
	switch strings.ToLower(strings.TrimSpace(storedEngine)) {
	case "", "local", "other":
		return true
	default:
		return false
	}
}

func normalizeRollupEngine(modelID, engine, client string) string {
	if reservedEng, isReservedNonLocal := reservedNonLocalEngineFromModelID(modelID); isReservedNonLocal {
		if providerEng := canonicalizeKnownProviderEngine(engine); providerEng != "" {
			return providerEng
		}
		if reservedEng != "" {
			return reservedEng
		}
		if fromClient := classifyRollupEngineFromClient(client); fromClient != "" {
			return fromClient
		}
		return "proxy"
	}
	if localEng := canonicalizeKnownLocalEngine(engine); localEng != "" {
		return localEng
	}
	if isByokModelID(modelID) {
		return "byok"
	}
	if isLocalLibraryModelID(modelID) {
		return "local"
	}
	if providerEng := canonicalizeKnownProviderEngine(engine); providerEng != "" {
		return providerEng
	}
	if fromClient := classifyRollupEngineFromClient(client); fromClient != "" {
		return fromClient
	}
	return "proxy"
}

type saturatedInt64 int64

func (s *saturatedInt64) Scan(src any) error {
	switch v := src.(type) {
	case nil:
		*s = 0
		return nil
	case int64:
		if v < 0 {
			*s = 0
		} else {
			*s = saturatedInt64(v)
		}
		return nil
	case float64:
		*s = saturateFloatToInt64(v)
		return nil
	case []byte:
		return s.scanString(string(v))
	case string:
		return s.scanString(v)
	default:
		return fmt.Errorf("unsupported rollup integer type %T", src)
	}
}

func (s *saturatedInt64) scanString(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		*s = 0
		return nil
	}
	if iv, err := strconv.ParseInt(trimmed, 10, 64); err == nil {
		if iv < 0 {
			*s = 0
		} else {
			*s = saturatedInt64(iv)
		}
		return nil
	}
	fv, err := strconv.ParseFloat(trimmed, 64)
	if err != nil {
		return err
	}
	*s = saturateFloatToInt64(fv)
	return nil
}

func saturateFloatToInt64(v float64) saturatedInt64 {
	if math.IsNaN(v) || v <= 0 {
		return 0
	}
	if math.IsInf(v, 1) || v >= float64(math.MaxInt64) {
		return saturatedInt64(math.MaxInt64)
	}
	return saturatedInt64(v)
}

func saturatingAddInt64(a, b int64) int64 {
	if a < 0 {
		a = 0
	}
	if b <= 0 {
		return a
	}
	if a >= math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

func validBoundedPositiveFloat(v *float64, maxVal float64) bool {
	return v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) && *v > 0 && *v <= maxVal
}

func validBoundedNonNegativeFloat(v *float64, maxVal float64) bool {
	return v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) && *v >= 0 && *v <= maxVal
}

func clampUint64ToInt64(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v)
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

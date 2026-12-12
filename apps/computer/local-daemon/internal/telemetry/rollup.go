package telemetry

import (
	"database/sql"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	sdb "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
)

const (
	rollupRetentionDays         = 35
	maxRollupSamplesPerModelDay = 256
)

// CompletedRequestMetric holds privacy-safe numeric metrics from one finalized
// local inference call recorded into the persistent SQLite rollup store.
type CompletedRequestMetric struct {
	ModelID          string
	Engine           string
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
	engine := normalizeRollupEngine(m.Engine)
	ts := m.Timestamp
	if ts.IsZero() {
		ts = s.now()
	}
	day := ts.UTC().Format("2006-01-02")
	tsMs := max(ts.UnixMilli(), 0)

	var decSum, preSum, ttftSum float64
	var decCnt, preCnt, ttftCnt int64
	var decVal, preVal, ttftVal sql.NullFloat64
	if validNonNegativeFloat(m.DecodeTokS) && *m.DecodeTokS > 0 {
		v := round2(*m.DecodeTokS)
		decSum = v
		decCnt = 1
		decVal = sql.NullFloat64{Float64: v, Valid: true}
	}
	if validNonNegativeFloat(m.PrefillTokS) && *m.PrefillTokS > 0 {
		v := round2(*m.PrefillTokS)
		preSum = v
		preCnt = 1
		preVal = sql.NullFloat64{Float64: v, Valid: true}
	}
	if validNonNegativeFloat(m.TTFTMs) {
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
	request_count = request_count + 1,
	prompt_tokens = prompt_tokens + excluded.prompt_tokens,
	completion_tokens = completion_tokens + excluded.completion_tokens,
	cached_tokens = cached_tokens + excluded.cached_tokens,
	decode_tok_s_sum = decode_tok_s_sum + excluded.decode_tok_s_sum,
	decode_tok_s_count = decode_tok_s_count + excluded.decode_tok_s_count,
	prefill_tok_s_sum = prefill_tok_s_sum + excluded.prefill_tok_s_sum,
	prefill_tok_s_count = prefill_tok_s_count + excluded.prefill_tok_s_count,
	ttft_ms_sum = ttft_ms_sum + excluded.ttft_ms_sum,
	ttft_ms_count = ttft_ms_count + excluded.ttft_ms_count,
	updated_at_ms = excluded.updated_at_ms
`,
		modelID, engine, day,
		int64(m.PromptTokens), int64(m.CompletionTokens), int64(m.CachedTokens),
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
	error_count = error_count + 1,
	updated_at_ms = excluded.updated_at_ms
`
	case "eviction_count":
		query = `
INSERT INTO model_perf_daily (model_id, engine, day, eviction_count, updated_at_ms)
VALUES (?, ?, ?, 1, ?)
ON CONFLICT(model_id, engine, day) DO UPDATE SET
	eviction_count = eviction_count + 1,
	updated_at_ms = excluded.updated_at_ms
`
	default:
		return fmt.Errorf("unsupported counter column %q", column)
	}
	normEngine := normalizeRollupEngine(engine)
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

// Summary aggregates per-model local performance across windowDays (7 or 30).
func (s *PerfRollupStore) Summary(windowDays int) (PerfRollupSummary, error) {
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
	rows, err := s.db.Query(`
SELECT
	model_id,
	engine,
	SUM(request_count),
	SUM(prompt_tokens),
	SUM(completion_tokens),
	SUM(cached_tokens),
	SUM(decode_tok_s_sum),
	SUM(decode_tok_s_count),
	SUM(prefill_tok_s_sum),
	SUM(prefill_tok_s_count),
	SUM(error_count),
	SUM(eviction_count),
	MAX(day)
FROM model_perf_daily
WHERE day >= ?
GROUP BY model_id, engine
ORDER BY SUM(request_count) DESC, model_id ASC
LIMIT 128
`, cutoffDay)
	if err != nil {
		return res, err
	}
	defer rows.Close()

	byKey := make(map[modelKey]*ModelPerfRollup)
	order := make([]modelKey, 0)
	for rows.Next() {
		var (
			modelID, engine, lastDay                string
			reqCount, promptTok, compTok, cachedTok int64
			decSum, preSum                          float64
			decCnt, preCnt, errCount, evictionCount int64
		)
		if scanErr := rows.Scan(
			&modelID, &engine,
			&reqCount, &promptTok, &compTok, &cachedTok,
			&decSum, &decCnt,
			&preSum, &preCnt,
			&errCount, &evictionCount,
			&lastDay,
		); scanErr != nil {
			return res, scanErr
		}
		item := &ModelPerfRollup{
			ModelID:          modelID,
			Engine:           engine,
			RequestCount:     reqCount,
			PromptTokens:     promptTok,
			CompletionTokens: compTok,
			CachedTokens:     cachedTok,
			ErrorCount:       errCount,
			EvictionCount:    evictionCount,
			LastSeenDay:      lastDay,
		}
		if decCnt > 0 && decSum > 0 {
			avg := round1(decSum / float64(decCnt))
			item.DecodeTokSAvg = &avg
		}
		if preCnt > 0 && preSum > 0 {
			avg := round1(preSum / float64(preCnt))
			item.PrefillTokSAvg = &avg
		}
		key := modelKey{modelID: modelID, engine: engine}
		byKey[key] = item
		order = append(order, key)
	}
	if err := rows.Err(); err != nil {
		return res, err
	}
	if len(order) == 0 {
		return res, nil
	}

	sampleRows, err := s.db.Query(`
SELECT model_id, engine, decode_tok_s, prefill_tok_s, ttft_ms
FROM model_perf_samples
WHERE day >= ?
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
	buckets := make(map[modelKey]*sampleBuckets, len(order))
	for sampleRows.Next() {
		var modelID, engine string
		var dec, pre, ttft sql.NullFloat64
		if scanErr := sampleRows.Scan(&modelID, &engine, &dec, &pre, &ttft); scanErr != nil {
			return res, scanErr
		}
		key := modelKey{modelID: modelID, engine: engine}
		if _, exists := byKey[key]; !exists {
			continue
		}
		b := buckets[key]
		if b == nil {
			b = &sampleBuckets{}
			buckets[key] = b
		}
		if dec.Valid && dec.Float64 > 0 {
			b.decode = append(b.decode, dec.Float64)
		}
		if pre.Valid && pre.Float64 > 0 {
			b.prefill = append(b.prefill, pre.Float64)
		}
		if ttft.Valid && ttft.Float64 >= 0 {
			b.ttft = append(b.ttft, ttft.Float64)
		}
	}
	if err := sampleRows.Err(); err != nil {
		return res, err
	}

	res.Models = make([]ModelPerfRollup, 0, len(order))
	for _, key := range order {
		item := byKey[key]
		if b := buckets[key]; b != nil {
			if len(b.decode) > 0 {
				slices.Sort(b.decode)
				p50 := round1(percentile(b.decode, 0.50))
				p95 := round1(percentile(b.decode, 0.95))
				item.DecodeTokSP50 = &p50
				item.DecodeTokSP95 = &p95
			}
			if len(b.prefill) > 0 {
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
		res.Models = append(res.Models, *item)
	}
	return res, nil
}

func normalizeRollupEngine(engine string) string {
	trimmed := strings.ToLower(strings.TrimSpace(engine))
	if trimmed == "" {
		return "local"
	}
	if len(trimmed) > 64 {
		return trimmed[:64]
	}
	return trimmed
}

func validNonNegativeFloat(v *float64) bool {
	return v != nil && !math.IsNaN(*v) && !math.IsInf(*v, 0) && *v >= 0
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

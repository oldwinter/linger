package localhealth

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	healthdb "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
)

const (
	retentionDays              = 45
	maxTurnSamplesPerHour      = 512
	defaultPeriodicIntervalHrs = 168
	defaultVerificationHrs     = 48
	defaultMinSampleTurns      = 20
	longPromptThresholdTokens  = 4096
	smokeMinPromptTokens       = 32
	smokeMinCompletionTokens   = 16
	rollbackCooldownDays       = 30
	dismissCooldownDays        = 30
	criticalCooldownHours      = 24
	verificationWarmupMinutes  = 5
)

// TurnSample records one compact timestamped turn inside an hourly bucket so
// mid-hour verification boundaries (e.g. applied_at=14:30 UTC, +5m warmup)
// slice baseline vs post windows with zero cross-boundary contamination.
type TurnSample struct {
	TsMs             int64   `json:"t"`
	Valid            bool    `json:"v,omitempty"`
	PromptTokens     int64   `json:"in,omitempty"`
	CachedTokens     int64   `json:"ca,omitempty"`
	CompletionTokens int64   `json:"out,omitempty"`
	ReasoningTokens  int64   `json:"r,omitempty"`
	DecodeTokS       float64 `json:"d,omitempty"`
	PrefillTokS      float64 `json:"p,omitempty"`
	TTFTMs           float64 `json:"f,omitempty"`
	QueuedMs         int64   `json:"q,omitempty"`
	HasQueued        bool    `json:"hq,omitempty"`
	IsError          bool    `json:"e,omitempty"`
	IsUserCancel     bool    `json:"c,omitempty"`
	IsStandbyReject  bool    `json:"s,omitempty"`
	IsColdLoad       bool    `json:"cl,omitempty"`
	ColdLoadMs       int64   `json:"clms,omitempty"`
	IsColdLoadFail   bool    `json:"clf,omitempty"`
	IsEviction       bool    `json:"ev,omitempty"`
	IsKVDegraded     bool    `json:"kv,omitempty"`
	IsQueueYield     bool    `json:"qy,omitempty"`
	WorkloadGroup    string  `json:"wg,omitempty"`
}

// HourlyBucket represents one persisted row in model_perf_hourly.
type HourlyBucket struct {
	ModelID             string
	Engine              string
	WorkloadGroup       string
	HourEpoch           int64
	RequestCount        int64
	ValidTurnCount      int64
	LongPromptTurnCount int64
	PromptTokens        int64
	CachedTokens        int64
	CompletionTokens    int64
	ReasoningTokens     int64
	ThinkingTurnCount   int64
	DecodeTokSSum       float64
	DecodeTokSCount     int64
	PrefillTokSSum      float64
	PrefillTokSCount    int64
	TTFTMsSum           float64
	TTFTMsCount         int64
	QueuedMsSum         float64
	QueuedMsMax         int64
	QueuedCount         int64
	ErrorCount          int64
	UserCancelCount     int64
	StandbyRejectCount  int64
	ColdLoadCount       int64
	ColdLoadMsSum       int64
	ColdLoadFailCount   int64
	EvictionCount       int64
	KVDegradedCount     int64
	QueueYieldCount     int64
	MemPressureWarn     int64
	TurnSamples         []TurnSample
	UpdatedAtMs         int64
}

// IncidentRecord represents one row in health_incident_events.
type IncidentRecord struct {
	ID         int64
	TsMs       int64
	Kind       string
	Severity   string
	ModelID    string
	Engine     string
	DetailJSON string
}

// DedupState represents one row in checkup_dedup_state.
type DedupState struct {
	DedupFingerprint        string
	RuleID                  string
	ModelID                 string
	LastSeverity            string
	LastNotifiedAtMs        int64
	CooldownUntilMs         int64
	SnoozedUntilMs          int64
	DismissedAtMs           int64
	DismissedConfigHash     string
	DismissedMetricVal      float64
	RollbackCooldownUntilMs int64
}

// OverrideRecord represents one row in tuning_overrides.
type OverrideRecord struct {
	OverrideKey string
	ValueJSON   string
	SnapshotID  string
	Generation  int64
	UpdatedAtMs int64
}

// StoredReportEnvelope holds non-OpenAPI report internals persisted in
// checkup_reports.evidence_json while keeping OpenAPI findings_json clean.
type StoredReportEnvelope struct {
	Metrics           WindowMetrics             `json:"metrics"`
	LowSampleWarning  bool                      `json:"low_sample_warning"`
	PrimaryBottleneck string                    `json:"primary_bottleneck_code"`
	SecondaryFindings []Finding                 `json:"secondary_findings"`
	FindingPlans      map[string][]MutationStep `json:"finding_plans"`
	FindingReloadMeta map[string]ReloadMeta     `json:"finding_reload_meta"`
	PrimaryMetrics    map[string]float64        `json:"primary_metrics,omitempty"`
}

// ReloadMeta records reload requirements for one planned finding.
type ReloadMeta struct {
	RequiresReload     bool `json:"requires_reload"`
	EstimatedReloadSec int  `json:"estimated_reload_sec"`
}

// StoredReport pairs the public Report with its internal execution plans.
type StoredReport struct {
	Report         Report
	FindingPlans   map[string][]MutationStep
	ReloadMeta     map[string]ReloadMeta
	PrimaryMetrics map[string]float64
}

// Store persists local health telemetry, incidents, reports, dedup state,
// tuning snapshots, verifications, overrides, and policy in SQLite.
type Store struct {
	mu          sync.Mutex
	db          *sql.DB
	now         func() time.Time
	closed      bool
	lastPruneHr int64
}

// OpenStore opens or creates <dbPath> using WAL + 0600 settings and runs DDL.
func OpenStore(dbPath string, now func() time.Time) (*Store, error) {
	if now == nil {
		now = time.Now
	}
	db, err := healthdb.Open(dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := initSchema(db, now().UnixMilli()); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &Store{db: db, now: now}, nil
}

// Close closes the underlying SQLite connection.
func (s *Store) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return s.db.Close()
}

func initSchema(db *sql.DB, nowMs int64) error {
	ddl := `
CREATE TABLE IF NOT EXISTS model_perf_hourly (
    model_id               TEXT    NOT NULL,
    engine                 TEXT    NOT NULL,
    workload_group         TEXT    NOT NULL,
    hour_epoch             INTEGER NOT NULL,
    request_count          INTEGER NOT NULL DEFAULT 0,
    valid_turn_count       INTEGER NOT NULL DEFAULT 0,
    long_prompt_turn_count INTEGER NOT NULL DEFAULT 0,
    prompt_tokens          INTEGER NOT NULL DEFAULT 0,
    cached_tokens          INTEGER NOT NULL DEFAULT 0,
    completion_tokens      INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens       INTEGER NOT NULL DEFAULT 0,
    thinking_turn_count    INTEGER NOT NULL DEFAULT 0,
    decode_tok_s_sum       REAL    NOT NULL DEFAULT 0,
    decode_tok_s_count     INTEGER NOT NULL DEFAULT 0,
    prefill_tok_s_sum      REAL    NOT NULL DEFAULT 0,
    prefill_tok_s_count    INTEGER NOT NULL DEFAULT 0,
    ttft_ms_sum            REAL    NOT NULL DEFAULT 0,
    ttft_ms_count          INTEGER NOT NULL DEFAULT 0,
    queued_ms_sum          REAL    NOT NULL DEFAULT 0,
    queued_ms_max          INTEGER NOT NULL DEFAULT 0,
    queued_count           INTEGER NOT NULL DEFAULT 0,
    error_count            INTEGER NOT NULL DEFAULT 0,
    user_cancel_count      INTEGER NOT NULL DEFAULT 0,
    standby_reject_count   INTEGER NOT NULL DEFAULT 0,
    cold_load_count        INTEGER NOT NULL DEFAULT 0,
    cold_load_ms_sum       INTEGER NOT NULL DEFAULT 0,
    cold_load_fail_count   INTEGER NOT NULL DEFAULT 0,
    eviction_count         INTEGER NOT NULL DEFAULT 0,
    kv_degraded_count      INTEGER NOT NULL DEFAULT 0,
    queue_yield_count      INTEGER NOT NULL DEFAULT 0,
    mem_pressure_warn      INTEGER NOT NULL DEFAULT 0,
    turn_samples_json      TEXT    NOT NULL DEFAULT '[]',
    updated_at_ms          INTEGER NOT NULL,
    PRIMARY KEY (model_id, engine, workload_group, hour_epoch)
);
CREATE INDEX IF NOT EXISTS idx_model_perf_hourly_epoch ON model_perf_hourly(hour_epoch);

CREATE TABLE IF NOT EXISTS health_incident_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms       INTEGER NOT NULL,
    kind        TEXT    NOT NULL,
    severity    TEXT    NOT NULL,
    model_id    TEXT    NOT NULL DEFAULT '',
    engine      TEXT    NOT NULL DEFAULT '',
    detail_json TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_health_incidents_ts_kind ON health_incident_events(ts_ms, kind);

CREATE TABLE IF NOT EXISTS checkup_reports (
    report_id            TEXT    PRIMARY KEY,
    computer_id          TEXT    NOT NULL,
    hardware_fingerprint TEXT    NOT NULL,
    trigger_mode         TEXT    NOT NULL,
    severity             TEXT    NOT NULL,
    health_score         INTEGER NOT NULL,
    window_start_ms      INTEGER NOT NULL,
    window_end_ms        INTEGER NOT NULL,
    sample_turns         INTEGER NOT NULL,
    status               TEXT    NOT NULL,
    dedup_fingerprints   TEXT    NOT NULL,
    evidence_json        TEXT    NOT NULL,
    findings_json        TEXT    NOT NULL,
    created_at_ms        INTEGER NOT NULL,
    notified_at_ms       INTEGER,
    snoozed_until_ms     INTEGER,
    dismissed_at_ms      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_checkup_reports_created ON checkup_reports(created_at_ms DESC);

CREATE TABLE IF NOT EXISTS checkup_dedup_state (
    dedup_fingerprint          TEXT    PRIMARY KEY,
    rule_id                    TEXT    NOT NULL,
    model_id                   TEXT    NOT NULL,
    last_severity              TEXT    NOT NULL,
    last_notified_at_ms        INTEGER NOT NULL DEFAULT 0,
    cooldown_until_ms          INTEGER NOT NULL DEFAULT 0,
    snoozed_until_ms           INTEGER NOT NULL DEFAULT 0,
    dismissed_at_ms            INTEGER NOT NULL DEFAULT 0,
    dismissed_config_hash      TEXT    NOT NULL DEFAULT '',
    dismissed_metric_val       REAL    NOT NULL DEFAULT 0,
    rollback_cooldown_until_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tuning_snapshots (
    snapshot_id              TEXT    PRIMARY KEY,
    idempotency_key          TEXT    NOT NULL UNIQUE,
    report_id                TEXT    NOT NULL,
    finding_ids_json         TEXT    NOT NULL,
    computer_id              TEXT    NOT NULL,
    execution_mode           TEXT    NOT NULL,
    status                   TEXT    NOT NULL,
    daemon_config_gen_before INTEGER NOT NULL,
    daemon_config_gen_after  INTEGER,
    before_state_json        TEXT    NOT NULL,
    diff_json                TEXT    NOT NULL,
    after_state_json         TEXT,
    auto_rollback_guard_json TEXT    NOT NULL,
    error_detail             TEXT    NOT NULL DEFAULT '',
    created_at_ms            INTEGER NOT NULL,
    updated_at_ms            INTEGER NOT NULL DEFAULT 0,
    lease_expires_at_ms      INTEGER NOT NULL DEFAULT 0,
    applied_at_ms            INTEGER,
    rolled_back_at_ms        INTEGER,
    rollback_reason          TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tuning_snapshots_status ON tuning_snapshots(status, applied_at_ms DESC);

CREATE TABLE IF NOT EXISTS tuning_verifications (
    verification_id         TEXT    PRIMARY KEY,
    snapshot_id             TEXT    NOT NULL UNIQUE REFERENCES tuning_snapshots(snapshot_id),
    report_id               TEXT    NOT NULL,
    computer_id             TEXT    NOT NULL,
    baseline_start_ms       INTEGER NOT NULL,
    baseline_end_ms         INTEGER NOT NULL,
    baseline_metrics_json   TEXT    NOT NULL,
    eval_start_ms           INTEGER NOT NULL,
    eval_target_end_ms      INTEGER NOT NULL,
    min_post_turns          INTEGER NOT NULL DEFAULT 15,
    post_metrics_json       TEXT    NOT NULL DEFAULT '{}',
    delta_json              TEXT    NOT NULL DEFAULT '[]',
    verdict                 TEXT    NOT NULL,
    verdict_summary         TEXT    NOT NULL DEFAULT '',
    rollback_recommended    INTEGER NOT NULL DEFAULT 0,
    auto_rollback_triggered INTEGER NOT NULL DEFAULT 0,
    evaluated_at_ms         INTEGER,
    updated_at_ms           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tuning_overrides (
    override_key  TEXT    PRIMARY KEY,
    value_json    TEXT    NOT NULL,
    snapshot_id   TEXT    NOT NULL DEFAULT '',
    generation    INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS health_policy (
    id                      INTEGER PRIMARY KEY CHECK (id = 1),
    mode                    TEXT    NOT NULL DEFAULT 'recommend_only',
    periodic_interval_hours INTEGER NOT NULL DEFAULT 168,
    verification_hours      INTEGER NOT NULL DEFAULT 48,
    min_sample_turns        INTEGER NOT NULL DEFAULT 20,
    max_auto_risk_level     TEXT    NOT NULL DEFAULT 'low',
    auto_rollback_enabled   INTEGER NOT NULL DEFAULT 0,
    daemon_config_gen       INTEGER NOT NULL DEFAULT 1,
    updated_at_ms           INTEGER NOT NULL
);
`
	if _, err := db.Exec(ddl); err != nil {
		return fmt.Errorf("init localhealth schema: %w", err)
	}
	// Idempotent forward-compatible column migrations for existing local-health.sqlite databases.
	for _, stmt := range []string{
		`ALTER TABLE tuning_snapshots ADD COLUMN updated_at_ms INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE tuning_snapshots ADD COLUMN lease_expires_at_ms INTEGER NOT NULL DEFAULT 0`,
	} {
		if _, err := db.Exec(stmt); err != nil && !strings.Contains(strings.ToLower(err.Error()), "duplicate column") {
			return fmt.Errorf("migrate localhealth schema: %w", err)
		}
	}
	_, err := db.Exec(`
INSERT OR IGNORE INTO health_policy (
    id, mode, periodic_interval_hours, verification_hours, min_sample_turns,
    max_auto_risk_level, auto_rollback_enabled, daemon_config_gen, updated_at_ms
) VALUES (1, ?, ?, ?, ?, ?, 0, 1, ?)`,
		PolicyModeRecommendOnly, defaultPeriodicIntervalHrs, defaultVerificationHrs,
		defaultMinSampleTurns, RiskLow, nowMs,
	)
	return err
}

func floorHourEpoch(t time.Time) int64 {
	sec := t.UTC().Unix()
	if sec < 0 {
		return 0
	}
	return (sec / 3600) * 3600
}

func (s *Store) pruneOldLocked(now time.Time) {
	hr := floorHourEpoch(now)
	if s.lastPruneHr == hr {
		return
	}
	s.lastPruneHr = hr
	cutoffEpoch := hr - int64(retentionDays)*24*3600
	cutoffMs := now.Add(-time.Duration(retentionDays) * 24 * time.Hour).UnixMilli()
	_, _ = s.db.Exec(`DELETE FROM model_perf_hourly WHERE hour_epoch < ?`, cutoffEpoch)
	_, _ = s.db.Exec(`DELETE FROM health_incident_events WHERE ts_ms < ?`, cutoffMs)
}

// AddHourlyDelta merges one hourly delta (and optional TurnSample) into model_perf_hourly.
func (s *Store) AddHourlyDelta(delta HourlyBucket, sample *TurnSample) error {
	if s == nil {
		return nil
	}
	modelID := strings.TrimSpace(delta.ModelID)
	if modelID == "" {
		modelID = "local-model"
	}
	engine := strings.TrimSpace(delta.Engine)
	if engine == "" {
		engine = "local"
	}
	wg := normalizeWorkloadGroup(delta.WorkloadGroup)
	now := s.now()
	nowMs := now.UnixMilli()
	if delta.UpdatedAtMs > 0 {
		nowMs = delta.UpdatedAtMs
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}

	var existingSamplesJSON string
	err := s.db.QueryRow(
		`SELECT turn_samples_json FROM model_perf_hourly WHERE model_id=? AND engine=? AND workload_group=? AND hour_epoch=?`,
		modelID, engine, wg, delta.HourEpoch,
	).Scan(&existingSamplesJSON)
	var samples []TurnSample
	if err == nil && existingSamplesJSON != "" {
		_ = json.Unmarshal([]byte(existingSamplesJSON), &samples)
	}
	if sample != nil {
		sampleCopy := *sample
		sampleCopy.WorkloadGroup = wg
		samples = append(samples, sampleCopy)
		if len(samples) > maxTurnSamplesPerHour {
			samples = samples[len(samples)-maxTurnSamplesPerHour:]
		}
	}
	if samples == nil {
		samples = []TurnSample{}
	}
	encodedSamples, _ := json.Marshal(samples)

	_, err = s.db.Exec(`
INSERT INTO model_perf_hourly (
    model_id, engine, workload_group, hour_epoch,
    request_count, valid_turn_count, long_prompt_turn_count,
    prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens, thinking_turn_count,
    decode_tok_s_sum, decode_tok_s_count, prefill_tok_s_sum, prefill_tok_s_count,
    ttft_ms_sum, ttft_ms_count, queued_ms_sum, queued_ms_max, queued_count,
    error_count, user_cancel_count, standby_reject_count,
    cold_load_count, cold_load_ms_sum, cold_load_fail_count,
    eviction_count, kv_degraded_count, queue_yield_count, mem_pressure_warn,
    turn_samples_json, updated_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(model_id, engine, workload_group, hour_epoch) DO UPDATE SET
    request_count          = request_count + excluded.request_count,
    valid_turn_count       = valid_turn_count + excluded.valid_turn_count,
    long_prompt_turn_count = long_prompt_turn_count + excluded.long_prompt_turn_count,
    prompt_tokens          = prompt_tokens + excluded.prompt_tokens,
    cached_tokens          = cached_tokens + excluded.cached_tokens,
    completion_tokens      = completion_tokens + excluded.completion_tokens,
    reasoning_tokens       = reasoning_tokens + excluded.reasoning_tokens,
    thinking_turn_count    = thinking_turn_count + excluded.thinking_turn_count,
    decode_tok_s_sum       = decode_tok_s_sum + excluded.decode_tok_s_sum,
    decode_tok_s_count     = decode_tok_s_count + excluded.decode_tok_s_count,
    prefill_tok_s_sum      = prefill_tok_s_sum + excluded.prefill_tok_s_sum,
    prefill_tok_s_count    = prefill_tok_s_count + excluded.prefill_tok_s_count,
    ttft_ms_sum            = ttft_ms_sum + excluded.ttft_ms_sum,
    ttft_ms_count          = ttft_ms_count + excluded.ttft_ms_count,
    queued_ms_sum          = queued_ms_sum + excluded.queued_ms_sum,
    queued_ms_max          = MAX(queued_ms_max, excluded.queued_ms_max),
    queued_count           = queued_count + excluded.queued_count,
    error_count            = error_count + excluded.error_count,
    user_cancel_count      = user_cancel_count + excluded.user_cancel_count,
    standby_reject_count   = standby_reject_count + excluded.standby_reject_count,
    cold_load_count        = cold_load_count + excluded.cold_load_count,
    cold_load_ms_sum       = cold_load_ms_sum + excluded.cold_load_ms_sum,
    cold_load_fail_count   = cold_load_fail_count + excluded.cold_load_fail_count,
    eviction_count         = eviction_count + excluded.eviction_count,
    kv_degraded_count      = kv_degraded_count + excluded.kv_degraded_count,
    queue_yield_count      = queue_yield_count + excluded.queue_yield_count,
    mem_pressure_warn      = MAX(mem_pressure_warn, excluded.mem_pressure_warn),
    turn_samples_json      = excluded.turn_samples_json,
    updated_at_ms          = excluded.updated_at_ms`,
		modelID, engine, wg, delta.HourEpoch,
		delta.RequestCount, delta.ValidTurnCount, delta.LongPromptTurnCount,
		delta.PromptTokens, delta.CachedTokens, delta.CompletionTokens, delta.ReasoningTokens, delta.ThinkingTurnCount,
		delta.DecodeTokSSum, delta.DecodeTokSCount, delta.PrefillTokSSum, delta.PrefillTokSCount,
		delta.TTFTMsSum, delta.TTFTMsCount, delta.QueuedMsSum, delta.QueuedMsMax, delta.QueuedCount,
		delta.ErrorCount, delta.UserCancelCount, delta.StandbyRejectCount,
		delta.ColdLoadCount, delta.ColdLoadMsSum, delta.ColdLoadFailCount,
		delta.EvictionCount, delta.KVDegradedCount, delta.QueueYieldCount, delta.MemPressureWarn,
		string(encodedSamples), nowMs,
	)
	if err != nil {
		return err
	}
	s.pruneOldLocked(now)
	return nil
}

// InsertIncident persists one durable health incident event.
func (s *Store) InsertIncident(rec IncidentRecord) error {
	if s == nil {
		return nil
	}
	now := s.now()
	tsMs := rec.TsMs
	if tsMs <= 0 {
		tsMs = now.UnixMilli()
	}
	detail := strings.TrimSpace(rec.DetailJSON)
	if detail == "" {
		detail = "{}"
	}
	severity := strings.TrimSpace(rec.Severity)
	if severity == "" {
		severity = "warn"
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	_, err := s.db.Exec(
		`INSERT INTO health_incident_events (ts_ms, kind, severity, model_id, engine, detail_json) VALUES (?, ?, ?, ?, ?, ?)`,
		tsMs, strings.TrimSpace(rec.Kind), severity, strings.TrimSpace(rec.ModelID), strings.TrimSpace(rec.Engine), detail,
	)
	if err != nil {
		return err
	}
	s.pruneOldLocked(now)
	return nil
}

// QueryHourlyBuckets returns hourly rows overlapping [startMs, endMs).
func (s *Store) QueryHourlyBuckets(startMs, endMs int64, modelID string) ([]HourlyBucket, error) {
	if s == nil {
		return []HourlyBucket{}, nil
	}
	startEpoch := (max(startMs, 0) / 1000 / 3600) * 3600
	endEpoch := (max(endMs, 0) / 1000 / 3600) * 3600

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return []HourlyBucket{}, nil
	}
	query := `
SELECT model_id, engine, workload_group, hour_epoch,
       request_count, valid_turn_count, long_prompt_turn_count,
       prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens, thinking_turn_count,
       decode_tok_s_sum, decode_tok_s_count, prefill_tok_s_sum, prefill_tok_s_count,
       ttft_ms_sum, ttft_ms_count, queued_ms_sum, queued_ms_max, queued_count,
       error_count, user_cancel_count, standby_reject_count,
       cold_load_count, cold_load_ms_sum, cold_load_fail_count,
       eviction_count, kv_degraded_count, queue_yield_count, mem_pressure_warn,
       turn_samples_json, updated_at_ms
FROM model_perf_hourly
WHERE hour_epoch >= ? AND hour_epoch <= ?`
	args := []any{startEpoch, endEpoch}
	if trimmed := strings.TrimSpace(modelID); trimmed != "" {
		query += ` AND model_id = ?`
		args = append(args, trimmed)
	}
	query += ` ORDER BY hour_epoch ASC, model_id ASC`
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := []HourlyBucket{}
	for rows.Next() {
		var b HourlyBucket
		var samplesRaw string
		if err := rows.Scan(
			&b.ModelID, &b.Engine, &b.WorkloadGroup, &b.HourEpoch,
			&b.RequestCount, &b.ValidTurnCount, &b.LongPromptTurnCount,
			&b.PromptTokens, &b.CachedTokens, &b.CompletionTokens, &b.ReasoningTokens, &b.ThinkingTurnCount,
			&b.DecodeTokSSum, &b.DecodeTokSCount, &b.PrefillTokSSum, &b.PrefillTokSCount,
			&b.TTFTMsSum, &b.TTFTMsCount, &b.QueuedMsSum, &b.QueuedMsMax, &b.QueuedCount,
			&b.ErrorCount, &b.UserCancelCount, &b.StandbyRejectCount,
			&b.ColdLoadCount, &b.ColdLoadMsSum, &b.ColdLoadFailCount,
			&b.EvictionCount, &b.KVDegradedCount, &b.QueueYieldCount, &b.MemPressureWarn,
			&samplesRaw, &b.UpdatedAtMs,
		); err != nil {
			return nil, err
		}
		if samplesRaw != "" {
			_ = json.Unmarshal([]byte(samplesRaw), &b.TurnSamples)
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// ListIncidents returns persisted incident events in [startMs, endMs).
func (s *Store) ListIncidents(startMs, endMs int64, modelID string) ([]IncidentRecord, error) {
	if s == nil {
		return []IncidentRecord{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return []IncidentRecord{}, nil
	}
	query := `SELECT id, ts_ms, kind, severity, model_id, engine, detail_json FROM health_incident_events WHERE ts_ms >= ? AND ts_ms < ?`
	args := []any{startMs, endMs}
	if trimmed := strings.TrimSpace(modelID); trimmed != "" {
		query += ` AND (model_id = ? OR model_id = '')`
		args = append(args, trimmed)
	}
	query += ` ORDER BY ts_ms ASC, id ASC`
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []IncidentRecord{}
	for rows.Next() {
		var r IncidentRecord
		if err := rows.Scan(&r.ID, &r.TsMs, &r.Kind, &r.Severity, &r.ModelID, &r.Engine, &r.DetailJSON); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GetPolicyAndGen reads the singleton health_policy row and current daemon_config_gen.
func (s *Store) GetPolicyAndGen() (Policy, int64, error) {
	if s == nil {
		return defaultPolicy(time.Now().UnixMilli()), 1, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.getPolicyAndGenLocked()
}

func (s *Store) getPolicyAndGenLocked() (Policy, int64, error) {
	var p Policy
	var autoRB int
	var gen int64
	err := s.db.QueryRow(`
SELECT mode, periodic_interval_hours, verification_hours, min_sample_turns,
       max_auto_risk_level, auto_rollback_enabled, daemon_config_gen, updated_at_ms
FROM health_policy WHERE id = 1`,
	).Scan(&p.Mode, &p.PeriodicIntervalHours, &p.VerificationHours, &p.MinSampleTurns,
		&p.MaxAutoRiskLevel, &autoRB, &gen, &p.UpdatedAtMs)
	if err != nil {
		return defaultPolicy(s.now().UnixMilli()), 1, err
	}
	p.AutoRollbackEnabled = autoRB != 0
	return p, gen, nil
}

// UpdatePolicy applies validated partial updates to health_policy.
func (s *Store) UpdatePolicy(patch PolicyPatch) (Policy, error) {
	if s == nil {
		return Policy{}, errors.New("local health store is nil")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, _, err := s.getPolicyAndGenLocked()
	if err != nil {
		return Policy{}, err
	}
	if patch.Mode != nil {
		switch *patch.Mode {
		case PolicyModeRecommendOnly, PolicyModeAutoSafe, PolicyModeDisabled:
			cur.Mode = *patch.Mode
		default:
			return Policy{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid health policy mode"}
		}
	}
	if patch.PeriodicIntervalHours != nil {
		if *patch.PeriodicIntervalHours < 24 || *patch.PeriodicIntervalHours > 720 {
			return Policy{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "periodic_interval_hours must be between 24 and 720"}
		}
		cur.PeriodicIntervalHours = *patch.PeriodicIntervalHours
	}
	if patch.VerificationHours != nil {
		if *patch.VerificationHours < 6 || *patch.VerificationHours > 168 {
			return Policy{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "verification_hours must be between 6 and 168"}
		}
		cur.VerificationHours = *patch.VerificationHours
	}
	if patch.MinSampleTurns != nil {
		if *patch.MinSampleTurns < 5 || *patch.MinSampleTurns > 200 {
			return Policy{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "min_sample_turns must be between 5 and 200"}
		}
		cur.MinSampleTurns = *patch.MinSampleTurns
	}
	if patch.MaxAutoRiskLevel != nil {
		switch *patch.MaxAutoRiskLevel {
		case RiskLow, RiskMedium:
			cur.MaxAutoRiskLevel = *patch.MaxAutoRiskLevel
		default:
			return Policy{}, &ControlError{Code: "LOCAL_HEALTH_INVALID", Message: "invalid max_auto_risk_level"}
		}
	}
	if patch.AutoRollbackEnabled != nil {
		cur.AutoRollbackEnabled = *patch.AutoRollbackEnabled
	}
	cur.UpdatedAtMs = s.now().UnixMilli()
	autoRB := 0
	if cur.AutoRollbackEnabled {
		autoRB = 1
	}
	_, err = s.db.Exec(`
UPDATE health_policy SET
    mode=?, periodic_interval_hours=?, verification_hours=?, min_sample_turns=?,
    max_auto_risk_level=?, auto_rollback_enabled=?, updated_at_ms=?
WHERE id = 1`,
		cur.Mode, cur.PeriodicIntervalHours, cur.VerificationHours, cur.MinSampleTurns,
		cur.MaxAutoRiskLevel, autoRB, cur.UpdatedAtMs,
	)
	return cur, err
}

// IncrementDaemonConfigGen atomically increments daemon_config_gen and returns the new value.
func (s *Store) IncrementDaemonConfigGen() (int64, error) {
	if s == nil {
		return 1, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.incrementDaemonConfigGenLocked()
}

func (s *Store) incrementDaemonConfigGenLocked() (int64, error) {
	nowMs := s.now().UnixMilli()
	if _, err := s.db.Exec(`UPDATE health_policy SET daemon_config_gen = daemon_config_gen + 1, updated_at_ms = ? WHERE id = 1`, nowMs); err != nil {
		return 0, err
	}
	var gen int64
	if err := s.db.QueryRow(`SELECT daemon_config_gen FROM health_policy WHERE id = 1`).Scan(&gen); err != nil {
		return 0, err
	}
	return gen, nil
}

// SetOverride persists one tuning override key and bumps daemon_config_gen.
func (s *Store) SetOverride(key, valueJSON, snapshotID string, bumpGen bool) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var gen int64
	var err error
	if bumpGen {
		gen, err = s.incrementDaemonConfigGenLocked()
	} else {
		_, gen, err = s.getPolicyAndGenLocked()
	}
	if err != nil {
		return 0, err
	}
	_, err = s.db.Exec(`
INSERT INTO tuning_overrides (override_key, value_json, snapshot_id, generation, updated_at_ms)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(override_key) DO UPDATE SET
    value_json=excluded.value_json, snapshot_id=excluded.snapshot_id,
    generation=excluded.generation, updated_at_ms=excluded.updated_at_ms`,
		key, valueJSON, snapshotID, gen, s.now().UnixMilli(),
	)
	return gen, err
}

// DeleteOverride removes one tuning override key.
func (s *Store) DeleteOverride(key string, bumpGen bool) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var gen int64
	var err error
	if bumpGen {
		gen, err = s.incrementDaemonConfigGenLocked()
	} else {
		_, gen, err = s.getPolicyAndGenLocked()
	}
	if err != nil {
		return 0, err
	}
	_, err = s.db.Exec(`DELETE FROM tuning_overrides WHERE override_key = ?`, key)
	return gen, err
}

// ListOverrides returns all persisted tuning overrides keyed by override_key.
func (s *Store) ListOverrides() (map[string]OverrideRecord, error) {
	out := make(map[string]OverrideRecord)
	if s == nil {
		return out, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT override_key, value_json, snapshot_id, generation, updated_at_ms FROM tuning_overrides`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var r OverrideRecord
		if err := rows.Scan(&r.OverrideKey, &r.ValueJSON, &r.SnapshotID, &r.Generation, &r.UpdatedAtMs); err != nil {
			return nil, err
		}
		out[r.OverrideKey] = r
	}
	return out, rows.Err()
}

// GetDedupState retrieves one dedup state row, returning (zero, false, nil) if absent.
func (s *Store) GetDedupState(fingerprint string) (DedupState, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var d DedupState
	err := s.db.QueryRow(`
SELECT dedup_fingerprint, rule_id, model_id, last_severity, last_notified_at_ms,
       cooldown_until_ms, snoozed_until_ms, dismissed_at_ms,
       dismissed_config_hash, dismissed_metric_val, rollback_cooldown_until_ms
FROM checkup_dedup_state WHERE dedup_fingerprint = ?`, fingerprint,
	).Scan(&d.DedupFingerprint, &d.RuleID, &d.ModelID, &d.LastSeverity, &d.LastNotifiedAtMs,
		&d.CooldownUntilMs, &d.SnoozedUntilMs, &d.DismissedAtMs,
		&d.DismissedConfigHash, &d.DismissedMetricVal, &d.RollbackCooldownUntilMs)
	if errors.Is(err, sql.ErrNoRows) {
		return DedupState{}, false, nil
	}
	return d, err == nil, err
}

// UpsertDedupState persists one dedup state row.
func (s *Store) UpsertDedupState(d DedupState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`
INSERT INTO checkup_dedup_state (
    dedup_fingerprint, rule_id, model_id, last_severity, last_notified_at_ms,
    cooldown_until_ms, snoozed_until_ms, dismissed_at_ms,
    dismissed_config_hash, dismissed_metric_val, rollback_cooldown_until_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(dedup_fingerprint) DO UPDATE SET
    rule_id=excluded.rule_id, model_id=excluded.model_id, last_severity=excluded.last_severity,
    last_notified_at_ms=excluded.last_notified_at_ms, cooldown_until_ms=excluded.cooldown_until_ms,
    snoozed_until_ms=excluded.snoozed_until_ms, dismissed_at_ms=excluded.dismissed_at_ms,
    dismissed_config_hash=excluded.dismissed_config_hash, dismissed_metric_val=excluded.dismissed_metric_val,
    rollback_cooldown_until_ms=excluded.rollback_cooldown_until_ms`,
		d.DedupFingerprint, d.RuleID, d.ModelID, d.LastSeverity, d.LastNotifiedAtMs,
		d.CooldownUntilMs, d.SnoozedUntilMs, d.DismissedAtMs,
		d.DismissedConfigHash, d.DismissedMetricVal, d.RollbackCooldownUntilMs,
	)
	return err
}

// ListDedupStates returns all dedup state rows keyed by fingerprint.
func (s *Store) ListDedupStates() (map[string]DedupState, error) {
	out := make(map[string]DedupState)
	if s == nil {
		return out, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`
SELECT dedup_fingerprint, rule_id, model_id, last_severity, last_notified_at_ms,
       cooldown_until_ms, snoozed_until_ms, dismissed_at_ms,
       dismissed_config_hash, dismissed_metric_val, rollback_cooldown_until_ms
FROM checkup_dedup_state`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var d DedupState
		if err := rows.Scan(&d.DedupFingerprint, &d.RuleID, &d.ModelID, &d.LastSeverity, &d.LastNotifiedAtMs,
			&d.CooldownUntilMs, &d.SnoozedUntilMs, &d.DismissedAtMs,
			&d.DismissedConfigHash, &d.DismissedMetricVal, &d.RollbackCooldownUntilMs); err != nil {
			return nil, err
		}
		out[d.DedupFingerprint] = d
	}
	return out, rows.Err()
}

// SaveReport inserts or updates a checkup report and its internal finding plans.
func (s *Store) SaveReport(sr StoredReport) error {
	r := normalizeReport(sr.Report)
	fps := make([]string, 0, len(r.Findings))
	for _, f := range r.Findings {
		fps = append(fps, f.DedupFingerprint)
	}
	fpsJSON, _ := json.Marshal(fps)
	findingsJSON, _ := json.Marshal(r.Findings)
	env := StoredReportEnvelope{
		Metrics:           r.Metrics,
		LowSampleWarning:  r.LowSampleWarning,
		PrimaryBottleneck: r.PrimaryBottleneck,
		SecondaryFindings: r.SecondaryFindings,
		FindingPlans:      sr.FindingPlans,
		FindingReloadMeta: sr.ReloadMeta,
		PrimaryMetrics:    sr.PrimaryMetrics,
	}
	if env.FindingPlans == nil {
		env.FindingPlans = map[string][]MutationStep{}
	}
	if env.FindingReloadMeta == nil {
		env.FindingReloadMeta = map[string]ReloadMeta{}
	}
	if env.PrimaryMetrics == nil {
		env.PrimaryMetrics = map[string]float64{}
	}
	envJSON, _ := json.Marshal(env)

	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`
INSERT INTO checkup_reports (
    report_id, computer_id, hardware_fingerprint, trigger_mode, severity, health_score,
    window_start_ms, window_end_ms, sample_turns, status, dedup_fingerprints,
    evidence_json, findings_json, created_at_ms, notified_at_ms, snoozed_until_ms, dismissed_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(report_id) DO UPDATE SET
    severity=excluded.severity, health_score=excluded.health_score,
    window_start_ms=excluded.window_start_ms, window_end_ms=excluded.window_end_ms,
    sample_turns=excluded.sample_turns, status=excluded.status,
    dedup_fingerprints=excluded.dedup_fingerprints, evidence_json=excluded.evidence_json,
    findings_json=excluded.findings_json, notified_at_ms=excluded.notified_at_ms,
    snoozed_until_ms=excluded.snoozed_until_ms, dismissed_at_ms=excluded.dismissed_at_ms`,
		r.ReportID, r.ComputerID, r.HardwareFingerprint, r.TriggerMode, r.Severity, r.HealthScore,
		r.WindowStartMs, r.WindowEndMs, r.SampleTurns, r.Status, string(fpsJSON),
		string(envJSON), string(findingsJSON), r.CreatedAtMs,
		nullInt64(r.NotifiedAtMs), nullInt64(r.SnoozedUntilMs), nullInt64(r.DismissedAtMs),
	)
	return err
}

// GetReport fetches one stored report by report_id.
func (s *Store) GetReport(reportID string) (StoredReport, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row := s.db.QueryRow(`
SELECT report_id, computer_id, hardware_fingerprint, trigger_mode, severity, health_score,
       window_start_ms, window_end_ms, sample_turns, status,
       evidence_json, findings_json, created_at_ms, notified_at_ms, snoozed_until_ms, dismissed_at_ms
FROM checkup_reports WHERE report_id = ?`, reportID)
	sr, err := scanStoredReport(row)
	if errors.Is(err, sql.ErrNoRows) {
		return StoredReport{}, false, nil
	}
	return sr, err == nil, err
}

// LatestReport returns the most recent report for computerID (or any if empty).
func (s *Store) LatestReport(computerID string) (StoredReport, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	query := `
SELECT report_id, computer_id, hardware_fingerprint, trigger_mode, severity, health_score,
       window_start_ms, window_end_ms, sample_turns, status,
       evidence_json, findings_json, created_at_ms, notified_at_ms, snoozed_until_ms, dismissed_at_ms
FROM checkup_reports`
	var args []any
	if strings.TrimSpace(computerID) != "" {
		query += ` WHERE computer_id = ?`
		args = append(args, strings.TrimSpace(computerID))
	}
	query += ` ORDER BY created_at_ms DESC LIMIT 1`
	sr, err := scanStoredReport(s.db.QueryRow(query, args...))
	if errors.Is(err, sql.ErrNoRows) {
		return StoredReport{}, false, nil
	}
	return sr, err == nil, err
}

// ListRecentReports returns compact history items (newest first, up to limit).
func (s *Store) ListRecentReports(computerID string, limit int) ([]ReportSummary, error) {
	if limit <= 0 || limit > 32 {
		limit = 16
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	query := `
SELECT report_id, trigger_mode, severity, health_score, sample_turns, status,
       evidence_json, findings_json, created_at_ms
FROM checkup_reports`
	var args []any
	if strings.TrimSpace(computerID) != "" {
		query += ` WHERE computer_id = ?`
		args = append(args, strings.TrimSpace(computerID))
	}
	query += ` ORDER BY created_at_ms DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []ReportSummary{}
	for rows.Next() {
		var sum ReportSummary
		var envRaw, findingsRaw string
		if err := rows.Scan(
			&sum.ReportID, &sum.TriggerMode, &sum.Severity, &sum.HealthScore,
			&sum.SampleTurns, &sum.Status, &envRaw, &findingsRaw, &sum.CreatedAtMs,
		); err != nil {
			return nil, err
		}
		var env StoredReportEnvelope
		_ = json.Unmarshal([]byte(envRaw), &env)
		var findings []Finding
		_ = json.Unmarshal([]byte(findingsRaw), &findings)
		sum.LowSampleWarning = env.LowSampleWarning
		sum.PrimaryBottleneck = env.PrimaryBottleneck
		sum.FindingCount = len(findings)
		out = append(out, sum)
	}
	return out, rows.Err()
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanStoredReport(row rowScanner) (StoredReport, error) {
	var r Report
	var envRaw, findingsRaw string
	var notified, snoozed, dismissed sql.NullInt64
	if err := row.Scan(
		&r.ReportID, &r.ComputerID, &r.HardwareFingerprint, &r.TriggerMode, &r.Severity, &r.HealthScore,
		&r.WindowStartMs, &r.WindowEndMs, &r.SampleTurns, &r.Status,
		&envRaw, &findingsRaw, &r.CreatedAtMs, &notified, &snoozed, &dismissed,
	); err != nil {
		return StoredReport{}, err
	}
	var env StoredReportEnvelope
	_ = json.Unmarshal([]byte(envRaw), &env)
	_ = json.Unmarshal([]byte(findingsRaw), &r.Findings)
	r.Metrics = env.Metrics
	r.LowSampleWarning = env.LowSampleWarning
	r.PrimaryBottleneck = env.PrimaryBottleneck
	r.SecondaryFindings = env.SecondaryFindings
	r.NotifiedAtMs = ptrInt64(notified)
	r.SnoozedUntilMs = ptrInt64(snoozed)
	r.DismissedAtMs = ptrInt64(dismissed)
	r = normalizeReport(r)
	if env.FindingPlans == nil {
		env.FindingPlans = map[string][]MutationStep{}
	}
	if env.FindingReloadMeta == nil {
		env.FindingReloadMeta = map[string]ReloadMeta{}
	}
	if env.PrimaryMetrics == nil {
		env.PrimaryMetrics = map[string]float64{}
	}
	return StoredReport{
		Report:         r,
		FindingPlans:   env.FindingPlans,
		ReloadMeta:     env.FindingReloadMeta,
		PrimaryMetrics: env.PrimaryMetrics,
	}, nil
}

func defaultPolicy(nowMs int64) Policy {
	return Policy{
		Mode:                  PolicyModeRecommendOnly,
		PeriodicIntervalHours: defaultPeriodicIntervalHrs,
		VerificationHours:     defaultVerificationHrs,
		MinSampleTurns:        defaultMinSampleTurns,
		MaxAutoRiskLevel:      RiskLow,
		AutoRollbackEnabled:   false,
		UpdatedAtMs:           nowMs,
	}
}

func normalizeWorkloadGroup(wg string) string {
	switch strings.ToLower(strings.TrimSpace(wg)) {
	case WorkloadInteractive:
		return WorkloadInteractive
	case WorkloadBackground:
		return WorkloadBackground
	default:
		return WorkloadAll
	}
}

func nullInt64(p *int64) sql.NullInt64 {
	if p == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *p, Valid: true}
}

func ptrInt64(n sql.NullInt64) *int64 {
	if !n.Valid {
		return nil
	}
	v := n.Int64
	return &v
}

func nullString(p *string) sql.NullString {
	if p == nil || *p == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: *p, Valid: true}
}

func ptrString(s string) *string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	v := s
	return &v
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func calcPercentile(vals []float64, p float64) *float64 {
	if len(vals) == 0 {
		return nil
	}
	sorted := append([]float64(nil), vals...)
	slices.Sort(sorted)
	if len(sorted) == 1 {
		v := round1(sorted[0])
		return &v
	}
	idx := p * float64(len(sorted)-1)
	lo := int(math.Floor(idx))
	hi := int(math.Ceil(idx))
	res := sorted[lo]
	if lo != hi {
		res = sorted[lo] + (idx-float64(lo))*(sorted[hi]-sorted[lo])
	}
	v := round1(res)
	return &v
}

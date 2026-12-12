package lookaround

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeRiverJob struct {
	queue   string
	kind    string
	state   string
	attempt int16
}

// fakeLookAroundStore provides an in-memory transactional pgx.Tx harness
// matching sqlc's look_around.sql queries so Service lifecycle, lease recovery,
// River enqueueing, retries, and concurrency can be tested under -race without
// an external PostgreSQL server.
type fakeLookAroundStore struct {
	mu                sync.Mutex
	configs           map[string]store.AgentLookAroundConfig
	activeSuggestions map[string]int32
	dismissedKeys     map[string][]string
	suggestions       []store.AgentSuggestion
	watermarks        map[string]store.GetAgentLookAroundTeamHubWatermarkRow
	riverJobs         []fakeRiverJob
	enqueuedJobs      []RunArgs

	// Optional fault injection hooks (called under no lock or with mu held carefully).
	failUpsertRemaining atomic.Int32
	failUpsertErr       error
}

func newFakeLookAroundStore() *fakeLookAroundStore {
	return &fakeLookAroundStore{
		configs:           map[string]store.AgentLookAroundConfig{},
		activeSuggestions: map[string]int32{},
		dismissedKeys:     map[string][]string{},
		watermarks:        map[string]store.GetAgentLookAroundTeamHubWatermarkRow{},
	}
}

func configKey(tenantID, agentActorID string) string {
	return tenantID + "\x00" + agentActorID
}

func (f *fakeLookAroundStore) seedConfig(cfg store.AgentLookAroundConfig) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if cfg.CadencePreset == "" {
		cfg.CadencePreset = DefaultCadencePreset
	}
	if cfg.IntervalHours == 0 {
		cfg.IntervalHours = DefaultIntervalHours
	}
	if cfg.ActiveHoursEnd == 0 {
		cfg.ActiveHoursStart = DefaultActiveHoursStart
		cfg.ActiveHoursEnd = DefaultActiveHoursEnd
	}
	if cfg.Timezone == "" {
		cfg.Timezone = DefaultTimezone
	}
	if cfg.MaxDurationSec == 0 {
		cfg.MaxDurationSec = DefaultMaxDurationSec
	}
	if cfg.MaxActiveSuggestions == 0 {
		cfg.MaxActiveSuggestions = DefaultMaxActiveSuggestions
	}
	if cfg.FeaturedSuggestionsLimit == 0 {
		cfg.FeaturedSuggestionsLimit = DefaultFeaturedSuggestionsLimit
	}
	if len(cfg.ScopeReposJson) == 0 {
		cfg.ScopeReposJson = []byte("[]")
	}
	if len(cfg.ScopeChannelsJson) == 0 {
		cfg.ScopeChannelsJson = []byte("[]")
	}
	if cfg.LastStatus == "" {
		cfg.LastStatus = "idle"
	}
	f.configs[configKey(cfg.TenantID, cfg.AgentActorID)] = cfg
}

func (f *fakeLookAroundStore) getConfig(tenantID, agentActorID string) (store.AgentLookAroundConfig, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cfg, ok := f.configs[configKey(tenantID, agentActorID)]
	return cfg, ok
}

func (f *fakeLookAroundStore) enqueued() []RunArgs {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]RunArgs, len(f.enqueuedJobs))
	copy(out, f.enqueuedJobs)
	return out
}

func (f *fakeLookAroundStore) newService(runner SweepRunner, logger *slog.Logger) *Service {
	svc := New(nil, nil, runner, logger)
	svc.beginTx = func(ctx context.Context) (pgx.Tx, error) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		f.mu.Lock()
		tx := &fakeLookAroundTx{
			parent:            f,
			stagedConfigs:     cloneConfigMap(f.configs),
			stagedSuggestions: append([]store.AgentSuggestion(nil), f.suggestions...),
			stagedRiverJobs:   append([]fakeRiverJob(nil), f.riverJobs...),
		}
		return tx, nil
	}
	svc.insertJobTx = func(_ context.Context, tx pgx.Tx, args river.JobArgs, _ *river.InsertOpts) error {
		runArgs, ok := args.(RunArgs)
		if !ok {
			return fmt.Errorf("unexpected job args type %T", args)
		}
		fakeTx := tx.(*fakeLookAroundTx)
		fakeTx.stagedEnqueued = append(fakeTx.stagedEnqueued, runArgs)
		return nil
	}
	svc.statusWriteRetryDelay = time.Millisecond
	return svc
}

func cloneConfigMap(src map[string]store.AgentLookAroundConfig) map[string]store.AgentLookAroundConfig {
	dst := make(map[string]store.AgentLookAroundConfig, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

type fakeLookAroundTx struct {
	parent            *fakeLookAroundStore
	stagedConfigs     map[string]store.AgentLookAroundConfig
	stagedSuggestions []store.AgentSuggestion
	stagedRiverJobs   []fakeRiverJob
	stagedEnqueued    []RunArgs
	done              bool
}

func (tx *fakeLookAroundTx) finish() {
	if !tx.done {
		tx.done = true
		tx.parent.mu.Unlock()
	}
}

func (tx *fakeLookAroundTx) Begin(context.Context) (pgx.Tx, error) {
	return nil, errors.New("nested tx unsupported")
}

func (tx *fakeLookAroundTx) Commit(ctx context.Context) error {
	defer tx.finish()
	if err := ctx.Err(); err != nil {
		return err
	}
	tx.parent.configs = tx.stagedConfigs
	tx.parent.suggestions = tx.stagedSuggestions
	tx.parent.riverJobs = tx.stagedRiverJobs
	tx.parent.enqueuedJobs = append(tx.parent.enqueuedJobs, tx.stagedEnqueued...)
	return nil
}

func (tx *fakeLookAroundTx) Rollback(context.Context) error {
	tx.finish()
	return nil
}

func (tx *fakeLookAroundTx) CopyFrom(context.Context, pgx.Identifier, []string, pgx.CopyFromSource) (int64, error) {
	return 0, errors.New("unsupported")
}

func (tx *fakeLookAroundTx) SendBatch(context.Context, *pgx.Batch) pgx.BatchResults {
	panic("unsupported")
}

func (tx *fakeLookAroundTx) LargeObjects() pgx.LargeObjects {
	panic("unsupported")
}

func (tx *fakeLookAroundTx) Prepare(context.Context, string, string) (*pgconn.StatementDescription, error) {
	return nil, errors.New("unsupported")
}

func (tx *fakeLookAroundTx) Conn() *pgx.Conn { return nil }

func sqlQueryName(sql string) string {
	fields := strings.Fields(sql)
	if len(fields) >= 3 && fields[0] == "--" && fields[1] == "name:" {
		return fields[2]
	}
	return ""
}

func (tx *fakeLookAroundTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch sqlQueryName(sql) {
	case "WakeExpiredSnoozedAgentSuggestions", "WakeExpiredSnoozedAgentSuggestionsForAgent":
		return pgconn.NewCommandTag("UPDATE 0"), nil
	case "ReclaimExpiredRunningAgentLookAroundConfigs":
		graceSec := args[0].(int32)
		now := args[1].(pgtype.Timestamptz).Time.UTC()
		var count int64
		for key, cfg := range tx.stagedConfigs {
			if cfg.LastStatus != "running" {
				continue
			}
			expired := !cfg.LastRunAt.Valid
			if !expired {
				deadline := cfg.LastRunAt.Time.UTC().Add(time.Duration(cfg.MaxDurationSec+graceSec) * time.Second)
				expired = !now.Before(deadline)
			}
			if expired {
				cfg.LastStatus = "idle"
				cfg.UpdatedAt = pgtype.Timestamptz{Time: now, Valid: true}
				tx.stagedConfigs[key] = cfg
				count++
			}
		}
		return pgconn.NewCommandTag(fmt.Sprintf("UPDATE %d", count)), nil
	case "RecoverInterruptedAgentLookAroundRuns":
		var count int64
		for key, cfg := range tx.stagedConfigs {
			if cfg.LastStatus == "running" {
				cfg.LastStatus = "idle"
				tx.stagedConfigs[key] = cfg
				count++
			}
		}
		return pgconn.NewCommandTag(fmt.Sprintf("UPDATE %d", count)), nil
	case "ResumeInterruptedLookAroundJobs":
		queue := args[0].(string)
		kind := args[1].(string)
		var count int64
		for i := range tx.stagedRiverJobs {
			job := &tx.stagedRiverJobs[i]
			if job.queue == queue && job.kind == kind && job.state == "running" {
				job.state = "available"
				if job.attempt > 0 {
					job.attempt--
				}
				count++
			}
		}
		return pgconn.NewCommandTag(fmt.Sprintf("UPDATE %d", count)), nil
	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec query %q", sqlQueryName(sql))
	}
}

func (tx *fakeLookAroundTx) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	switch sqlQueryName(sql) {
	case "ListDueAgentLookAroundConfigs":
		now := args[0].(pgtype.Timestamptz).Time.UTC()
		maxRows := int(args[1].(int32))
		var due []store.AgentLookAroundConfig
		for _, cfg := range tx.stagedConfigs {
			if cfg.Enabled && cfg.NextRunAt.Valid && !cfg.NextRunAt.Time.UTC().After(now) && cfg.LastStatus != "running" {
				due = append(due, cfg)
			}
		}
		sort.Slice(due, func(i, j int) bool {
			if !due[i].NextRunAt.Time.Equal(due[j].NextRunAt.Time) {
				return due[i].NextRunAt.Time.Before(due[j].NextRunAt.Time)
			}
			return due[i].AgentActorID < due[j].AgentActorID
		})
		if len(due) > maxRows {
			due = due[:maxRows]
		}
		rows := make([][]any, 0, len(due))
		for _, cfg := range due {
			rows = append(rows, configRowValues(cfg))
		}
		return &fakeRows{rows: rows}, nil
	case "ListDismissedAgentSuggestionDedupeKeys":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		keys := tx.parent.dismissedKeys[configKey(tenantID, agentID)]
		rows := make([][]any, 0, len(keys))
		for _, k := range keys {
			rows = append(rows, []any{k})
		}
		for _, s := range tx.stagedSuggestions {
			if s.TenantID == tenantID && s.AgentActorID == agentID && s.Status == "dismissed" {
				rows = append(rows, []any{s.DedupeKey})
			}
		}
		return &fakeRows{rows: rows}, nil
	case "ListAgentSuggestionFeedbackWindow":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		openSince := args[2].(pgtype.Timestamptz).Time.UTC()
		promotedSince := args[3].(pgtype.Timestamptz).Time.UTC()
		dismissedSince := args[4].(pgtype.Timestamptz).Time.UTC()
		rows := make([][]any, 0)
		for _, s := range tx.stagedSuggestions {
			if s.TenantID != tenantID || s.AgentActorID != agentID {
				continue
			}
			updatedAt := s.UpdatedAt.Time.UTC()
			include := (s.Status == "open" && !updatedAt.Before(openSince)) ||
				(s.Status == "promoted" && !updatedAt.Before(promotedSince)) ||
				(s.Status == "dismissed" && !updatedAt.Before(dismissedSince))
			if !include {
				continue
			}
			rows = append(rows, []any{s.Status, s.Title, s.Category, s.Priority, s.DedupeKey, s.SourceUrl, s.UpdatedAt})
		}
		return &fakeRows{rows: rows}, nil
	case "ListAgentSuggestionsForCanonicalDedupe":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		dismissedSince := args[2].(pgtype.Timestamptz).Time.UTC()
		rows := make([][]any, 0)
		for _, s := range tx.stagedSuggestions {
			if s.TenantID != tenantID || s.AgentActorID != agentID {
				continue
			}
			if s.Status == "open" || s.Status == "snoozed" || (s.Status == "dismissed" && !s.UpdatedAt.Time.UTC().Before(dismissedSince)) {
				rows = append(rows, []any{s.ID, s.Status, s.Title, s.DedupeKey, s.SourceUrl, s.UpdatedAt})
			}
		}
		return &fakeRows{rows: rows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query %q", sqlQueryName(sql))
	}
}

func (tx *fakeLookAroundTx) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch sqlQueryName(sql) {
	case "AuthorizeAgentLookAroundWrite":
		agentID := args[0].(string)
		tenantID := args[1].(string)
		accountID := args[2].(string)
		return fakeRow{values: []any{
			agentID,
			tenantID,
			pgtype.Text{String: "agt_" + agentID, Valid: true},
			"actor_human_" + accountID,
		}}
	case "FindActiveNonOwnerExternalLinkForContext":
		return fakeRow{err: pgx.ErrNoRows}
	case "GetAgentLookAroundConfigForUpdate", "GetAgentLookAroundConfig":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		cfg, ok := tx.stagedConfigs[configKey(tenantID, agentID)]
		if !ok {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{values: configRowValues(cfg)}
	case "CountActiveAgentSuggestions":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		count := tx.parent.activeSuggestions[configKey(tenantID, agentID)]
		for _, s := range tx.stagedSuggestions {
			if s.TenantID == tenantID && s.AgentActorID == agentID && s.Status == "open" {
				count++
			}
		}
		return fakeRow{values: []any{count}}
	case "CountAgentSuggestionsCreatedSince":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		since := args[2].(pgtype.Timestamptz).Time.UTC()
		var count int32
		for _, s := range tx.stagedSuggestions {
			if s.TenantID == tenantID && s.AgentActorID == agentID && !s.CreatedAt.Time.UTC().Before(since) {
				count++
			}
		}
		return fakeRow{values: []any{count}}
	case "HasDismissedAgentSuggestionDedupeKey":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		dedupeKey := args[2].(string)
		for _, k := range tx.parent.dismissedKeys[configKey(tenantID, agentID)] {
			if k == dedupeKey {
				return fakeRow{values: []any{true}}
			}
		}
		for _, s := range tx.stagedSuggestions {
			if s.TenantID == tenantID && s.AgentActorID == agentID && s.Status == "dismissed" && s.DedupeKey == dedupeKey {
				return fakeRow{values: []any{true}}
			}
		}
		return fakeRow{values: []any{false}}
	case "FindActiveAgentSuggestionByDedupeKey":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		dedupeKey := args[2].(string)
		for _, s := range tx.stagedSuggestions {
			if s.TenantID == tenantID && s.AgentActorID == agentID && s.DedupeKey == dedupeKey && (s.Status == "open" || s.Status == "snoozed") {
				return fakeRow{values: suggestionRowValues(s)}
			}
		}
		return fakeRow{err: pgx.ErrNoRows}
	case "RefreshAgentSuggestion":
		title := args[0].(string)
		summary := args[1].(string)
		rationale := args[2].(string)
		category := args[3].(string)
		priority := args[4].(string)
		sourceURL := args[5].(pgtype.Text)
		id := args[6].(string)
		tenantID := args[7].(string)
		for i := range tx.stagedSuggestions {
			if tx.stagedSuggestions[i].ID == id && tx.stagedSuggestions[i].TenantID == tenantID {
				tx.stagedSuggestions[i].Title = title
				tx.stagedSuggestions[i].Summary = summary
				tx.stagedSuggestions[i].Rationale = rationale
				tx.stagedSuggestions[i].Category = category
				tx.stagedSuggestions[i].Priority = priority
				tx.stagedSuggestions[i].SourceUrl = sourceURL
				tx.stagedSuggestions[i].UpdatedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
				return fakeRow{values: suggestionRowValues(tx.stagedSuggestions[i])}
			}
		}
		return fakeRow{err: pgx.ErrNoRows}
	case "InsertAgentSuggestion":
		now := time.Now().UTC()
		s := store.AgentSuggestion{
			ID:           args[0].(string),
			TenantID:     args[1].(string),
			AgentActorID: args[2].(string),
			Title:        args[3].(string),
			Summary:      args[4].(string),
			Rationale:    args[5].(string),
			Category:     args[6].(string),
			Priority:     args[7].(string),
			DedupeKey:    args[8].(string),
			SourceUrl:    args[9].(pgtype.Text),
			Status:       "open",
			CreatedAt:    pgtype.Timestamptz{Time: now, Valid: true},
			UpdatedAt:    pgtype.Timestamptz{Time: now, Valid: true},
		}
		tx.stagedSuggestions = append(tx.stagedSuggestions, s)
		return fakeRow{values: suggestionRowValues(s)}
	case "GetAgentLookAroundTeamHubWatermark":
		tenantID := args[0].(string)
		agentID := args[1].(string)
		wm := tx.parent.watermarks[configKey(tenantID, agentID)]
		return fakeRow{values: []any{
			wm.LatestMessageAt,
			wm.RoomMessageCount,
			wm.OpenWorkItemsCount,
			wm.LatestWorkItemAt,
			wm.PendingDecisionsCount,
			wm.LatestDecisionAt,
			wm.OpenSuggestionsCount,
			wm.LatestSuggestionAt,
		}}
	case "UpsertAgentLookAroundConfig":
		if remaining := tx.parent.failUpsertRemaining.Load(); remaining > 0 {
			tx.parent.failUpsertRemaining.Add(-1)
			err := tx.parent.failUpsertErr
			if err == nil {
				err = errors.New("transient database write error")
			}
			return fakeRow{err: err}
		}
		now := time.Now().UTC()
		cfg := store.AgentLookAroundConfig{
			AgentActorID:             args[0].(string),
			TenantID:                 args[1].(string),
			Enabled:                  args[2].(bool),
			CadencePreset:            args[3].(string),
			IntervalHours:            args[4].(int32),
			WeekdaysOnly:             args[5].(bool),
			ActiveHoursStart:         args[6].(int32),
			ActiveHoursEnd:           args[7].(int32),
			Timezone:                 args[8].(string),
			MaxDurationSec:           args[9].(int32),
			MaxActiveSuggestions:     args[10].(int32),
			FeaturedSuggestionsLimit: args[11].(int32),
			ConsecutiveFailures:      args[12].(int32),
			AutoDisabledAt:           args[13].(pgtype.Timestamptz),
			AutoDisabledReason:       args[14].(string),
			ScopeReposJson:           args[15].([]byte),
			ScopeChannelsJson:        args[16].([]byte),
			NextRunAt:                args[17].(pgtype.Timestamptz),
			LastRunAt:                args[18].(pgtype.Timestamptz),
			LastStatus:               args[19].(string),
			LastError:                args[20].(string),
			UpdatedByActorID:         args[21].(pgtype.Text),
			LastFingerprint:          args[22].(string),
			CreatedAt:                pgtype.Timestamptz{Time: now, Valid: true},
			UpdatedAt:                pgtype.Timestamptz{Time: now, Valid: true},
		}
		tx.stagedConfigs[configKey(cfg.TenantID, cfg.AgentActorID)] = cfg
		return fakeRow{values: configRowValues(cfg)}
	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow %q", sqlQueryName(sql))}
	}
}

func suggestionRowValues(s store.AgentSuggestion) []any {
	return []any{
		s.ID,
		s.TenantID,
		s.AgentActorID,
		s.Title,
		s.Summary,
		s.Rationale,
		s.Category,
		s.Priority,
		s.DedupeKey,
		s.SourceUrl,
		s.Status,
		s.SnoozedUntil,
		s.PromotedWorkItemID,
		s.CreatedAt,
		s.UpdatedAt,
	}
}

func configRowValues(cfg store.AgentLookAroundConfig) []any {
	return []any{
		cfg.AgentActorID,
		cfg.TenantID,
		cfg.Enabled,
		cfg.CadencePreset,
		cfg.IntervalHours,
		cfg.WeekdaysOnly,
		cfg.ActiveHoursStart,
		cfg.ActiveHoursEnd,
		cfg.Timezone,
		cfg.MaxDurationSec,
		cfg.MaxActiveSuggestions,
		cfg.FeaturedSuggestionsLimit,
		cfg.ConsecutiveFailures,
		cfg.AutoDisabledAt,
		cfg.AutoDisabledReason,
		cfg.ScopeReposJson,
		cfg.ScopeChannelsJson,
		cfg.NextRunAt,
		cfg.LastRunAt,
		cfg.LastStatus,
		cfg.LastError,
		cfg.UpdatedByActorID,
		cfg.CreatedAt,
		cfg.UpdatedAt,
		cfg.LastFingerprint,
	}
}

type fakeRow struct {
	values []any
	err    error
}

func (r fakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	for i, val := range r.values {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	return nil
}

type fakeRows struct {
	pgx.Rows
	rows [][]any
	idx  int
}

func (r *fakeRows) Close()                                       {}
func (r *fakeRows) Err() error                                   { return nil }
func (r *fakeRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *fakeRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *fakeRows) Next() bool {
	if r.idx >= len(r.rows) {
		return false
	}
	r.idx++
	return true
}
func (r *fakeRows) Scan(dest ...any) error {
	row := r.rows[r.idx-1]
	for i, val := range row {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	return nil
}
func (r *fakeRows) Values() ([]any, error) { return nil, nil }
func (r *fakeRows) RawValues() [][]byte    { return nil }
func (r *fakeRows) Conn() *pgx.Conn        { return nil }

func TestEnqueueDueSweepsDecouplesRunnerAndReclaimsExpiredRunningLeases(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	db := newFakeLookAroundStore()

	// Agent A: ordinary due sweep.
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:       "tenant_1",
		AgentActorID:   "agent_a",
		Enabled:        true,
		MaxDurationSec: 600,
		NextRunAt:      pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
		LastStatus:     "idle",
	})
	// Agent B: historically stuck in last_status='running' past max_duration_sec + RunningLeaseGrace.
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:            "tenant_1",
		AgentActorID:        "agent_b",
		Enabled:             true,
		MaxDurationSec:      600,
		ConsecutiveFailures: 2,
		NextRunAt:           pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
		LastRunAt:           pgtype.Timestamptz{Time: now.Add(-(600*time.Second + RunningLeaseGrace + time.Second)), Valid: true},
		LastStatus:          "running",
	})
	// Agent C: genuinely active running sweep (within lease window).
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:       "tenant_1",
		AgentActorID:   "agent_c",
		Enabled:        true,
		MaxDurationSec: 600,
		NextRunAt:      pgtype.Timestamptz{Time: now.Add(-3 * time.Minute), Valid: true},
		LastRunAt:      pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
		LastStatus:     "running",
	})
	// Agent D: corrupted last_status='running' row with NULL last_run_at.
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:       "tenant_1",
		AgentActorID:   "agent_d",
		Enabled:        true,
		MaxDurationSec: 600,
		NextRunAt:      pgtype.Timestamptz{Time: now.Add(-30 * time.Second), Valid: true},
		LastStatus:     "running",
	})

	runnerCalled := false
	svc := db.newService(func(context.Context, SweepDispatchRequest) error {
		runnerCalled = true
		return nil
	}, nil)
	svc.SetClock(func() time.Time { return now })

	enqueued, err := svc.EnqueueDueSweeps(t.Context())
	if err != nil {
		t.Fatalf("EnqueueDueSweeps: %v", err)
	}
	if runnerCalled {
		t.Fatal("EnqueueDueSweeps executed SweepRunner synchronously inside maintenance sweep")
	}
	if enqueued != 3 {
		t.Fatalf("enqueued = %d, want 3 (agent_a, agent_b, agent_d)", enqueued)
	}

	gotJobs := db.enqueued()
	wantJobs := []RunArgs{
		{TenantID: "tenant_1", AgentActorID: "agent_b"},
		{TenantID: "tenant_1", AgentActorID: "agent_a"},
		{TenantID: "tenant_1", AgentActorID: "agent_d"},
	}
	if !reflect.DeepEqual(gotJobs, wantJobs) {
		t.Fatalf("enqueued River jobs = %+v, want %+v", gotJobs, wantJobs)
	}

	cfgB, _ := db.getConfig("tenant_1", "agent_b")
	if cfgB.LastStatus != "queued" || cfgB.ConsecutiveFailures != 2 {
		t.Fatalf("reclaimed agent_b = (status=%q, failures=%d), want (queued, 2)", cfgB.LastStatus, cfgB.ConsecutiveFailures)
	}
	if !cfgB.NextRunAt.Valid || !cfgB.NextRunAt.Time.After(now) {
		t.Fatalf("agent_b next_run_at was not advanced: %+v", cfgB.NextRunAt)
	}
	cfgC, _ := db.getConfig("tenant_1", "agent_c")
	if cfgC.LastStatus != "running" {
		t.Fatalf("active agent_c status = %q, want running", cfgC.LastStatus)
	}
}

func TestRunScheduledSweepDeadlineExceededDoesNotPenalizeAndRealTimeoutRecordsFailure(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	futureSlot := now.Add(4 * time.Hour)

	t.Run("caller DeadlineExceeded releases without incrementing consecutive_failures", func(t *testing.T) {
		t.Parallel()
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:            "tenant_1",
			AgentActorID:        "agent_1",
			Enabled:             true,
			MaxDurationSec:      600,
			ConsecutiveFailures: 3,
			NextRunAt:           pgtype.Timestamptz{Time: futureSlot, Valid: true},
			LastStatus:          "queued",
		})
		svc := db.newService(func(runCtx context.Context, _ SweepDispatchRequest) error {
			<-runCtx.Done()
			return runCtx.Err()
		}, nil)
		svc.SetClock(func() time.Time { return now })

		deadlineCtx, cancel := context.WithTimeout(t.Context(), 25*time.Millisecond)
		defer cancel()
		err := svc.RunScheduledSweep(deadlineCtx, "tenant_1", "agent_1")
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("RunScheduledSweep(deadline) err = %v, want context.DeadlineExceeded", err)
		}
		cfg, _ := db.getConfig("tenant_1", "agent_1")
		if cfg.LastStatus != "idle" || cfg.ConsecutiveFailures != 3 || !cfg.Enabled {
			t.Fatalf("after caller deadline: status=%q failures=%d enabled=%v, want (idle, 3, true)", cfg.LastStatus, cfg.ConsecutiveFailures, cfg.Enabled)
		}
		if !cfg.NextRunAt.Valid || !cfg.NextRunAt.Time.Equal(futureSlot) {
			t.Fatalf("after caller deadline next_run_at = %v, want %v", cfg.NextRunAt.Time, futureSlot)
		}
	})

	t.Run("caller Canceled releases and restores due next_run_at", func(t *testing.T) {
		t.Parallel()
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:       "tenant_1",
			AgentActorID:   "agent_1",
			Enabled:        true,
			MaxDurationSec: 600,
			NextRunAt:      pgtype.Timestamptz{Time: futureSlot, Valid: true},
			LastStatus:     "queued",
		})
		cancelCtx, cancel := context.WithCancel(t.Context())
		svc := db.newService(func(runCtx context.Context, _ SweepDispatchRequest) error {
			cancel()
			return runCtx.Err()
		}, nil)
		svc.SetClock(func() time.Time { return now })

		err := svc.RunScheduledSweep(cancelCtx, "tenant_1", "agent_1")
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("RunScheduledSweep(cancel) err = %v, want context.Canceled", err)
		}
		cfg, _ := db.getConfig("tenant_1", "agent_1")
		if cfg.LastStatus != "idle" || cfg.ConsecutiveFailures != 0 {
			t.Fatalf("after caller cancel: status=%q failures=%d, want (idle, 0)", cfg.LastStatus, cfg.ConsecutiveFailures)
		}
		if !cfg.NextRunAt.Valid || !cfg.NextRunAt.Time.Equal(now) {
			t.Fatalf("after caller cancel next_run_at = %v, want %v", cfg.NextRunAt.Time, now)
		}
	})

	t.Run("runner-internal DeadlineExceeded while caller ctx alive increments failures", func(t *testing.T) {
		t.Parallel()
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:       "tenant_1",
			AgentActorID:   "agent_1",
			Enabled:        true,
			MaxDurationSec: 600,
			NextRunAt:      pgtype.Timestamptz{Time: futureSlot, Valid: true},
			LastStatus:     "queued",
		})
		svc := db.newService(func(_ context.Context, _ SweepDispatchRequest) error {
			return fmt.Errorf("dispatch look around sweep to node services: %w", context.DeadlineExceeded)
		}, nil)
		svc.SetClock(func() time.Time { return now })

		if err := svc.RunScheduledSweep(t.Context(), "tenant_1", "agent_1"); err != nil {
			t.Fatalf("RunScheduledSweep(runner timeout) unexpected err = %v", err)
		}
		cfg, _ := db.getConfig("tenant_1", "agent_1")
		if cfg.LastStatus != "failed" || cfg.ConsecutiveFailures != 1 {
			t.Fatalf("after runner timeout: status=%q failures=%d, want (failed, 1)", cfg.LastStatus, cfg.ConsecutiveFailures)
		}
	})

	t.Run("offline preserves consecutive_failures and disabled skips cleanly", func(t *testing.T) {
		t.Parallel()
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:            "tenant_1",
			AgentActorID:        "agent_offline",
			Enabled:             true,
			ConsecutiveFailures: 4,
			NextRunAt:           pgtype.Timestamptz{Time: futureSlot, Valid: true},
			LastStatus:          "queued",
		})
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:     "tenant_1",
			AgentActorID: "agent_disabled",
			Enabled:      false,
			LastStatus:   "queued",
		})
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:     "tenant_1",
			AgentActorID: "agent_already_done",
			Enabled:      true,
			LastStatus:   "succeeded",
		})

		var ran []string
		svc := db.newService(func(_ context.Context, req SweepDispatchRequest) error {
			ran = append(ran, req.AgentActorID)
			return fmt.Errorf("%w: computer asleep", ErrComputerOffline)
		}, nil)
		svc.SetClock(func() time.Time { return now })

		if err := svc.RunScheduledSweep(t.Context(), "tenant_1", "agent_offline"); err != nil {
			t.Fatalf("offline sweep err = %v", err)
		}
		if err := svc.RunScheduledSweep(t.Context(), "tenant_1", "agent_disabled"); err != nil {
			t.Fatalf("disabled sweep err = %v", err)
		}
		if err := svc.RunScheduledSweep(t.Context(), "tenant_1", "agent_already_done"); err != nil {
			t.Fatalf("already-done sweep err = %v", err)
		}
		if !reflect.DeepEqual(ran, []string{"agent_offline"}) {
			t.Fatalf("ran = %v, want [agent_offline]", ran)
		}
		cfgOffline, _ := db.getConfig("tenant_1", "agent_offline")
		if cfgOffline.LastStatus != "failed" || cfgOffline.ConsecutiveFailures != 4 {
			t.Fatalf("offline cfg = (status=%q, failures=%d), want (failed, 4)", cfgOffline.LastStatus, cfgOffline.ConsecutiveFailures)
		}
		cfgDisabled, _ := db.getConfig("tenant_1", "agent_disabled")
		if cfgDisabled.LastStatus != "idle" {
			t.Fatalf("disabled queued cfg status = %q, want idle", cfgDisabled.LastStatus)
		}
	})
}

func TestProcessDueSweepsDeadlineExceededReleasesAllWithoutPenalizingAndReclaimsStuckRows(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	db := newFakeLookAroundStore()
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:       "tenant_1",
		AgentActorID:   "agent_1",
		Enabled:        true,
		MaxDurationSec: 600,
		NextRunAt:      pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
		LastRunAt:      pgtype.Timestamptz{Time: now.Add(-(600*time.Second + RunningLeaseGrace + time.Minute)), Valid: true},
		LastStatus:     "running", // historically stuck row!
	})
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:       "tenant_1",
		AgentActorID:   "agent_2",
		Enabled:        true,
		MaxDurationSec: 600,
		NextRunAt:      pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
		LastStatus:     "idle",
	})

	svc := db.newService(func(runCtx context.Context, _ SweepDispatchRequest) error {
		<-runCtx.Done()
		return runCtx.Err()
	}, nil)
	svc.SetClock(func() time.Time { return now })

	deadlineCtx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	dispatched, err := svc.ProcessDueSweeps(deadlineCtx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("ProcessDueSweeps(deadline) err = %v, want context.DeadlineExceeded", err)
	}
	if dispatched != 1 {
		t.Fatalf("dispatched = %d, want 1", dispatched)
	}
	for _, agentID := range []string{"agent_1", "agent_2"} {
		cfg, _ := db.getConfig("tenant_1", agentID)
		if cfg.LastStatus != "idle" || cfg.ConsecutiveFailures != 0 || !cfg.Enabled {
			t.Fatalf("%s after deadline = (status=%q, failures=%d, enabled=%v), want (idle, 0, true)",
				agentID, cfg.LastStatus, cfg.ConsecutiveFailures, cfg.Enabled)
		}
	}
}

func TestTriggerRunAndTriggerRunForAgentLeaseRecoveryRetriesAndErrorLogging(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)

	t.Run("active running conflicts while expired running lease auto-reclaims", func(t *testing.T) {
		t.Parallel()
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:            "tenant_1",
			AgentActorID:        "agent_1",
			Enabled:             true,
			MaxDurationSec:      600,
			ConsecutiveFailures: 1,
			LastRunAt:           pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
			LastStatus:          "running",
		})
		svc := db.newService(func(context.Context, SweepDispatchRequest) error { return nil }, nil)
		svc.SetClock(func() time.Time { return now })

		// Non-expired running lease must still return ErrConflict.
		if _, err := svc.TriggerRun(t.Context(), "acc_1", "tenant_1", "agent_1"); !errors.Is(err, ErrConflict) {
			t.Fatalf("active running TriggerRun err = %v, want ErrConflict", err)
		}

		// Advance clock past max_duration_sec + RunningLeaseGrace -> reclaimed automatically.
		svc.SetClock(func() time.Time { return now.Add(600*time.Second + RunningLeaseGrace) })
		resp, err := svc.TriggerRun(t.Context(), "acc_1", "tenant_1", "agent_1")
		if err != nil {
			t.Fatalf("expired running TriggerRun err = %v", err)
		}
		if resp.Status != "succeeded" || resp.Config.ConsecutiveFailures != 0 {
			t.Fatalf("reclaimed TriggerRun resp = %+v, want succeeded with failures=0", resp)
		}
	})

	t.Run("TriggerRun retries transient status write failures and succeeds", func(t *testing.T) {
		t.Parallel()
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:     "tenant_1",
			AgentActorID: "agent_1",
			Enabled:      true,
			LastStatus:   "idle",
		})
		svc := db.newService(func(context.Context, SweepDispatchRequest) error {
			// Inject 2 transient failures on the status settlement upsert; attempt 3 succeeds.
			db.failUpsertRemaining.Store(2)
			return nil
		}, logger)
		svc.SetClock(func() time.Time { return now })

		resp, err := svc.TriggerRun(t.Context(), "acc_1", "tenant_1", "agent_1")
		if err != nil {
			t.Fatalf("TriggerRun with transient status write errors failed: %v", err)
		}
		if resp.Status != "succeeded" {
			t.Fatalf("resp.Status = %q, want succeeded", resp.Status)
		}
		if !strings.Contains(logs.String(), "look_around.record_status_attempt_failed") {
			t.Fatalf("expected retry warning log, got: %s", logs.String())
		}
		cfg, _ := db.getConfig("tenant_1", "agent_1")
		if cfg.LastStatus != "succeeded" {
			t.Fatalf("persisted status = %q, want succeeded", cfg.LastStatus)
		}
	})

	t.Run("TriggerRunForAgent logs error and fails instead of swallowing permanent status write errors", func(t *testing.T) {
		t.Parallel()
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:     "tenant_1",
			AgentActorID: "agent_1",
			Enabled:      true,
			LastStatus:   "running",
			LastRunAt:    pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true}, // expired lease
		})
		svc := db.newService(func(context.Context, SweepDispatchRequest) error {
			db.failUpsertRemaining.Store(10)
			return nil
		}, logger)
		svc.SetClock(func() time.Time { return now })

		auth := agentauth.Authorization{
			Principal: &agentcredential.Principal{
				AgentActorID: "agent_1",
				TenantID:     "tenant_1",
			},
		}
		_, err := svc.TriggerRunForAgent(t.Context(), auth, "self")
		if err == nil {
			t.Fatal("TriggerRunForAgent silently swallowed permanent status persistence failure")
		}
		logText := logs.String()
		if !strings.Contains(logText, "look_around.record_status_failed") {
			t.Fatalf("expected ERROR log look_around.record_status_failed, got: %s", logText)
		}
	})

	t.Run("stale late settlement does not overwrite newer reclaimed run", func(t *testing.T) {
		t.Parallel()
		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:       "tenant_1",
			AgentActorID:   "agent_1",
			Enabled:        true,
			MaxDurationSec: 600,
			LastStatus:     "idle",
		})

		run1Started := make(chan struct{})
		releaseRun1 := make(chan struct{})
		var callNum atomic.Int32
		svc := db.newService(func(context.Context, SweepDispatchRequest) error {
			if callNum.Add(1) == 1 {
				close(run1Started)
				<-releaseRun1
				return errors.New("run 1 late failure")
			}
			return nil
		}, nil)
		svc.SetClock(func() time.Time { return now })

		run1Done := make(chan error, 1)
		go func() {
			_, err := svc.TriggerRun(t.Context(), "acc_1", "tenant_1", "agent_1")
			run1Done <- err
		}()
		<-run1Started

		// Advance clock past Run 1's lease and start Run 2, which succeeds at T2 > T1.
		svc.SetClock(func() time.Time { return now.Add(600*time.Second + RunningLeaseGrace + time.Second) })
		resp2, err := svc.TriggerRun(t.Context(), "acc_1", "tenant_1", "agent_1")
		if err != nil || resp2.Status != "succeeded" {
			t.Fatalf("Run 2 = (%+v, %v), want succeeded", resp2, err)
		}

		// Now let Run 1 finish late with a failure; it must NOT clobber Run 2's success.
		close(releaseRun1)
		if err := <-run1Done; err != nil {
			t.Fatalf("Run 1 returned error: %v", err)
		}
		cfg, _ := db.getConfig("tenant_1", "agent_1")
		if cfg.LastStatus != "succeeded" || cfg.ConsecutiveFailures != 0 {
			t.Fatalf("stale Run 1 clobbered Run 2: status=%q failures=%d", cfg.LastStatus, cfg.ConsecutiveFailures)
		}
	})
}

func TestUpdateConfigUnlocksExpiredRunningLeaseAndPreservesActiveRun(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	db := newFakeLookAroundStore()
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:       "tenant_1",
		AgentActorID:   "agent_expired",
		Enabled:        true,
		MaxDurationSec: 600,
		LastRunAt:      pgtype.Timestamptz{Time: now.Add(-(600*time.Second + RunningLeaseGrace + time.Second)), Valid: true},
		LastStatus:     "running",
	})
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:       "tenant_1",
		AgentActorID:   "agent_active",
		Enabled:        true,
		MaxDurationSec: 600,
		LastRunAt:      pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
		LastStatus:     "running",
	})

	svc := db.newService(nil, nil)
	svc.SetClock(func() time.Time { return now })

	enabled := true
	updatedExpired, err := svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_expired", httpapi.AgentLookAroundConfigUpdateRequest{
		Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("UpdateConfig(expired): %v", err)
	}
	if updatedExpired.LastStatus != httpapi.LookAroundLastStatusIdle {
		t.Fatalf("expired running config after UpdateConfig = %q, want idle", updatedExpired.LastStatus)
	}

	updatedActive, err := svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_active", httpapi.AgentLookAroundConfigUpdateRequest{
		Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("UpdateConfig(active): %v", err)
	}
	if updatedActive.LastStatus != httpapi.LookAroundLastStatusRunning {
		t.Fatalf("active running config after UpdateConfig = %q, want running", updatedActive.LastStatus)
	}
}

func TestResumeInterruptedRunsRecoversRunningConfigsAndRiverJobs(t *testing.T) {
	t.Parallel()

	db := newFakeLookAroundStore()
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:            "tenant_1",
		AgentActorID:        "agent_stuck_1",
		Enabled:             true,
		ConsecutiveFailures: 2,
		LastStatus:          "running",
	})
	db.seedConfig(store.AgentLookAroundConfig{
		TenantID:     "tenant_1",
		AgentActorID: "agent_ok",
		Enabled:      true,
		LastStatus:   "succeeded",
	})
	db.riverJobs = []fakeRiverJob{
		{queue: Queue, kind: RunArgs{}.Kind(), state: "running", attempt: 1},
		{queue: Queue, kind: RunArgs{}.Kind(), state: "available", attempt: 0},
		{queue: "maintenance", kind: "maintenance.retention", state: "running", attempt: 1},
	}

	var logs bytes.Buffer
	svc := db.newService(nil, slog.New(slog.NewJSONHandler(&logs, nil)))
	if err := svc.ResumeInterruptedRuns(t.Context()); err != nil {
		t.Fatalf("ResumeInterruptedRuns: %v", err)
	}

	cfgStuck, _ := db.getConfig("tenant_1", "agent_stuck_1")
	if cfgStuck.LastStatus != "idle" || cfgStuck.ConsecutiveFailures != 2 {
		t.Fatalf("recovered stuck config = (status=%q, failures=%d), want (idle, 2)", cfgStuck.LastStatus, cfgStuck.ConsecutiveFailures)
	}
	cfgOK, _ := db.getConfig("tenant_1", "agent_ok")
	if cfgOK.LastStatus != "succeeded" {
		t.Fatalf("unrelated succeeded config status = %q, want succeeded", cfgOK.LastStatus)
	}

	if db.riverJobs[0].state != "available" || db.riverJobs[0].attempt != 0 {
		t.Fatalf("running lookaround job = %+v, want available with attempt=0", db.riverJobs[0])
	}
	if db.riverJobs[2].state != "running" || db.riverJobs[2].attempt != 1 {
		t.Fatalf("unrelated maintenance job modified: %+v", db.riverJobs[2])
	}
	if !strings.Contains(logs.String(), "look_around.resumed_interrupted_runs") {
		t.Fatalf("expected resume warning log, got: %s", logs.String())
	}
}

func TestConcurrentLookAroundServiceOperationsRaceFree(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	db := newFakeLookAroundStore()
	for i := range 6 {
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:     "tenant_1",
			AgentActorID: fmt.Sprintf("agent_%d", i),
			Enabled:      true,
			NextRunAt:    pgtype.Timestamptz{Time: now.Add(-time.Duration(i+1) * time.Minute), Valid: true},
			LastStatus:   "idle",
		})
	}

	var ran atomic.Int32
	svc := db.newService(func(context.Context, SweepDispatchRequest) error {
		ran.Add(1)
		time.Sleep(5 * time.Millisecond)
		return nil
	}, nil)
	svc.SetClock(func() time.Time { return now })

	var wg sync.WaitGroup
	errCh := make(chan error, 8)
	for i := range 4 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if idx == 0 {
				svc.SetClock(func() time.Time { return now.Add(time.Second) })
			}
			if _, err := svc.EnqueueDueSweeps(t.Context()); err != nil {
				errCh <- err
			}
		}(i)
	}
	wg.Wait()

	jobs := db.enqueued()
	if len(jobs) != 6 {
		t.Fatalf("enqueued = %d jobs, want 6", len(jobs))
	}
	for _, job := range jobs {
		wg.Add(1)
		go func(j RunArgs) {
			defer wg.Done()
			if err := svc.RunScheduledSweep(t.Context(), j.TenantID, j.AgentActorID); err != nil {
				errCh <- err
			}
		}(job)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent error: %v", err)
	}
	if got := ran.Load(); got != 6 {
		t.Fatalf("executed sweeps = %d, want 6", got)
	}
}

type fakeBatchSuggestionsDB struct {
	mu       sync.Mutex
	calls    int
	lastArgs []any
	rows     [][]any
	err      error
}

func (f *fakeBatchSuggestionsDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec on read-only batch query")
}

func (f *fakeBatchSuggestionsDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	if sqlQueryName(sql) != "ListOpenAgentSuggestionsForHuman" {
		return nil, fmt.Errorf("unexpected Query %q", sqlQueryName(sql))
	}
	f.mu.Lock()
	f.calls++
	f.lastArgs = append([]any(nil), args...)
	err := f.err
	rows := f.rows
	f.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return &fakeRows{rows: rows}, nil
}

func (f *fakeBatchSuggestionsDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return fakeRow{err: errors.New("unexpected QueryRow")}
}

func TestListOpenSuggestionsForHumanUnitAndConcurrency(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

	t.Run("nil service, nil db, and blank identifiers return empty slice", func(t *testing.T) {
		t.Parallel()

		var nilSvc *Service
		items, err := nilSvc.ListOpenSuggestionsForHuman(t.Context(), "acc_1", "tenant_1", 10)
		if err != nil || len(items) != 0 {
			t.Fatalf("nilSvc = (%+v, %v), want empty slice and nil err", items, err)
		}

		noDBSvc := New(nil, nil, nil, nil)
		items, err = noDBSvc.ListOpenSuggestionsForHuman(t.Context(), "acc_1", "tenant_1", 10)
		if err != nil || len(items) != 0 {
			t.Fatalf("noDBSvc = (%+v, %v), want empty slice and nil err", items, err)
		}

		fakeDB := &fakeBatchSuggestionsDB{}
		svc := New(nil, nil, nil, nil)
		svc.queryDB = fakeDB
		for _, tc := range []struct{ acc, ten string }{
			{"", "tenant_1"},
			{"   ", "tenant_1"},
			{"acc_1", ""},
			{"acc_1", "   "},
		} {
			items, err = svc.ListOpenSuggestionsForHuman(t.Context(), tc.acc, tc.ten, 10)
			if err != nil || len(items) != 0 {
				t.Fatalf("blank (%q,%q) = (%+v, %v), want empty", tc.acc, tc.ten, items, err)
			}
		}
		if fakeDB.calls != 0 {
			t.Fatalf("expected 0 DB calls on blank identifiers, got %d", fakeDB.calls)
		}
	})

	t.Run("limit clamping, projection, and expired snoozed mapped as open", func(t *testing.T) {
		t.Parallel()

		createdAt := fixedNow.Add(-2 * time.Hour)
		updatedAt := fixedNow.Add(-15 * time.Minute)
		fakeDB := &fakeBatchSuggestionsDB{
			rows: [][]any{
				{
					"sugg_1",
					"tenant_1",
					"agent_alpha",
					"Alpha Reviewer",
					"Fix flaky lock",
					"Two workers raced on cache refresh.",
					"Seen in nightly CI",
					"ci_failure",
					"urgent",
					"dedupe_1",
					pgtype.Text{String: "https://example.com/pr/42", Valid: true},
					"open",
					pgtype.Timestamptz{}, // expired snoozed returned with NULL snoozed_until and status=open
					pgtype.Text{},
					pgtype.Timestamptz{Time: createdAt, Valid: true},
					pgtype.Timestamptz{Time: updatedAt, Valid: true},
				},
			},
		}
		svc := New(nil, nil, nil, nil)
		svc.queryDB = fakeDB
		svc.SetClock(func() time.Time { return fixedNow })

		// limit <= 0 clamps to default 16.
		items, err := svc.ListOpenSuggestionsForHuman(t.Context(), "acc_alice", "tenant_1", 0)
		if err != nil {
			t.Fatalf("ListOpenSuggestionsForHuman(0): %v", err)
		}
		if gotLimit := fakeDB.lastArgs[0].(int32); gotLimit != 16 {
			t.Fatalf("default clamped limit = %d, want 16", gotLimit)
		}
		if gotTenant := fakeDB.lastArgs[1].(string); gotTenant != "tenant_1" {
			t.Fatalf("tenant arg = %q, want tenant_1", gotTenant)
		}
		if gotAccount := fakeDB.lastArgs[2].(string); gotAccount != "acc_alice" {
			t.Fatalf("account arg = %q, want acc_alice", gotAccount)
		}
		if gotNow := fakeDB.lastArgs[3].(pgtype.Timestamptz); !gotNow.Valid || !gotNow.Time.Equal(fixedNow) {
			t.Fatalf("now arg = %+v, want %v", gotNow, fixedNow)
		}
		if len(items) != 1 {
			t.Fatalf("len(items) = %d, want 1", len(items))
		}
		got := items[0]
		if got.AgentDisplayName != "Alpha Reviewer" {
			t.Fatalf("AgentDisplayName = %q, want Alpha Reviewer", got.AgentDisplayName)
		}
		if got.Suggestion.Id != "sugg_1" ||
			got.Suggestion.AgentActorId != "agent_alpha" ||
			got.Suggestion.Status != httpapi.LookAroundSuggestionStatusOpen ||
			got.Suggestion.SnoozedUntil != nil ||
			got.Suggestion.Priority != httpapi.LookAroundSuggestionPriorityUrgent ||
			got.Suggestion.SourceUrl == nil || *got.Suggestion.SourceUrl != "https://example.com/pr/42" {
			t.Fatalf("unexpected projected suggestion: %+v", got.Suggestion)
		}

		// limit > 100 clamps to 100.
		if _, err := svc.ListOpenSuggestionsForHuman(t.Context(), "acc_alice", "tenant_1", 500); err != nil {
			t.Fatalf("ListOpenSuggestionsForHuman(500): %v", err)
		}
		if gotLimit := fakeDB.lastArgs[0].(int32); gotLimit != 100 {
			t.Fatalf("max clamped limit = %d, want 100", gotLimit)
		}

		// Valid in-range limit passes through unchanged.
		if _, err := svc.ListOpenSuggestionsForHuman(t.Context(), "acc_alice", "tenant_1", 24); err != nil {
			t.Fatalf("ListOpenSuggestionsForHuman(24): %v", err)
		}
		if gotLimit := fakeDB.lastArgs[0].(int32); gotLimit != 24 {
			t.Fatalf("explicit limit = %d, want 24", gotLimit)
		}
	})

	t.Run("query error propagation and concurrent race-free reads", func(t *testing.T) {
		t.Parallel()

		wantErr := errors.New("connection refused")
		errDB := &fakeBatchSuggestionsDB{err: wantErr}
		errSvc := New(nil, nil, nil, nil)
		errSvc.queryDB = errDB
		if _, err := errSvc.ListOpenSuggestionsForHuman(t.Context(), "acc_1", "tenant_1", 16); !errors.Is(err, wantErr) {
			t.Fatalf("error = %v, want %v", err, wantErr)
		}

		okDB := &fakeBatchSuggestionsDB{
			rows: [][]any{
				{
					"sugg_race", "tenant_1", "agent_1", "Bot 1",
					"Title", "Summary", "", "general", "high", "dk_1",
					pgtype.Text{}, "open", pgtype.Timestamptz{}, pgtype.Text{},
					pgtype.Timestamptz{Time: fixedNow, Valid: true},
					pgtype.Timestamptz{Time: fixedNow, Valid: true},
				},
			},
		}
		svc := New(nil, nil, nil, nil)
		svc.queryDB = okDB
		svc.SetClock(func() time.Time { return fixedNow })

		var wg sync.WaitGroup
		errCh := make(chan error, 8)
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				res, err := svc.ListOpenSuggestionsForHuman(t.Context(), "acc_1", "tenant_1", 16)
				if err != nil {
					errCh <- err
					return
				}
				if len(res) != 1 || res[0].Suggestion.Id != "sugg_race" {
					errCh <- fmt.Errorf("unexpected concurrent result: %+v", res)
				}
			}()
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}
	})
}

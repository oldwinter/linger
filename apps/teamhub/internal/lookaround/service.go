package lookaround

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// WorkItemTxCreator creates a WorkItem within an existing database transaction
// when promoting a Look Around suggestion.
type WorkItemTxCreator interface {
	CreateForHumanTx(ctx context.Context, tx pgx.Tx, accountID, tenantID string, input workitem.CreateInput) (workitem.Item, error)
}

// SweepDispatchRequest describes a single Look Around read-only sweep run
// handed to a runtime executor or scheduler hook.
type SweepDispatchRequest struct {
	RunID                string
	TenantID             string
	AgentActorID         string
	PolicyMode           string
	MaxDurationSec       int
	MaxActiveSuggestions int
	ActiveSuggestions    int
	ScopeRepos           []string
	ScopeChannels        []string
	FocusPrompt          string
	DismissedDedupeKeys  []string
	Feedback             SweepFeedbackContext
	TriggeredByActorID   string
	Manual               bool
}

// SweepRunner executes or dispatches one read-only Look Around sweep.
type SweepRunner func(ctx context.Context, req SweepDispatchRequest) error

const (
	recordRunStatusTimeout     = 5 * time.Second
	recordRunStatusMaxAttempts = 3
	recordRunStatusRetryBase   = 150 * time.Millisecond
	dueSweepBatchLimit         = 25
)

// HumanOpenSuggestion pairs an open Look Around suggestion with the display
// name of the Agent that produced it.
type HumanOpenSuggestion struct {
	AgentDisplayName string
	Suggestion       httpapi.AgentLookAroundSuggestion
}

// Service manages per-Agent Look Around sweep configurations, scheduler hooks,
// and the Suggestions Queue.
type Service struct {
	pool                   *pgxpool.Pool
	queryDB                store.DBTX
	workItems              WorkItemTxCreator
	mu                     sync.RWMutex
	runner                 SweepRunner
	prober                 SweepProber
	autoDisableNotifier    AutoDisableNotifier
	logger                 *slog.Logger
	now                    func() time.Time
	beginTx                func(ctx context.Context) (pgx.Tx, error)
	insertJobTx            func(ctx context.Context, tx pgx.Tx, args river.JobArgs, opts *river.InsertOpts) error
	statusWriteMaxAttempts int
	statusWriteRetryDelay  time.Duration
	paused                 func() bool
}

// New constructs a Look Around Service backed by PostgreSQL.
func New(pool *pgxpool.Pool, workItems WorkItemTxCreator, runner SweepRunner, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:                   pool,
		workItems:              workItems,
		runner:                 runner,
		logger:                 logger,
		now:                    func() time.Time { return time.Now().UTC() },
		insertJobTx:            jobs.InsertTx,
		statusWriteMaxAttempts: recordRunStatusMaxAttempts,
		statusWriteRetryDelay:  recordRunStatusRetryBase,
	}
}

// SetPaused configures an optional runtime pause predicate (for example when
// the routines-proactive Core Module is disabled locally) without deleting any
// Look Around configuration rows.
func (s *Service) SetPaused(fn func() bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.paused = fn
	s.mu.Unlock()
}

func (s *Service) isPaused() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	fn := s.paused
	s.mu.RUnlock()
	return fn != nil && fn()
}

// SetRunner attaches or replaces the sweep dispatch runner hook.
func (s *Service) SetRunner(runner SweepRunner) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.runner = runner
	s.mu.Unlock()
}

func (s *Service) getRunner() SweepRunner {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	runner := s.runner
	s.mu.RUnlock()
	return runner
}

// SetProber attaches or replaces the Stage-0 zero-token fingerprint/wake probe hook.
func (s *Service) SetProber(prober SweepProber) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.prober = prober
	s.mu.Unlock()
}

func (s *Service) getProber() SweepProber {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	prober := s.prober
	s.mu.RUnlock()
	return prober
}

// SetAutoDisableNotifier attaches or replaces the owner notification hook used
// when Look Around auto-disables after MaxConsecutiveFailures real failures.
func (s *Service) SetAutoDisableNotifier(notifier AutoDisableNotifier) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.autoDisableNotifier = notifier
	s.mu.Unlock()
}

// SetClock overrides the service clock for deterministic testing.
func (s *Service) SetClock(clock func() time.Time) {
	if s == nil || clock == nil {
		return
	}
	s.mu.Lock()
	s.now = clock
	s.mu.Unlock()
}

func (s *Service) currentTime() time.Time {
	if s != nil {
		s.mu.RLock()
		clock := s.now
		s.mu.RUnlock()
		if clock != nil {
			return clock().UTC()
		}
	}
	return time.Now().UTC()
}

func recordStatusContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), recordRunStatusTimeout)
}

func (s *Service) hasDB() bool {
	return s != nil && (s.pool != nil || s.beginTx != nil)
}

func (s *Service) readDB() store.DBTX {
	if s == nil {
		return nil
	}
	if s.queryDB != nil {
		return s.queryDB
	}
	if s.pool == nil {
		return nil
	}
	return s.pool
}

func (s *Service) begin(ctx context.Context) (pgx.Tx, error) {
	if s.beginTx != nil {
		return s.beginTx(ctx)
	}
	if s.pool == nil {
		return nil, errors.New("look around database pool is not configured")
	}
	return s.pool.Begin(ctx)
}

func (s *Service) enqueueRunJobTx(ctx context.Context, tx pgx.Tx, tenantID, agentActorID string) error {
	insert := s.insertJobTx
	if insert == nil {
		insert = jobs.InsertTx
	}
	return insert(ctx, tx, RunArgs{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	}, nil)
}

func isRunningLeaseExpired(row store.AgentLookAroundConfig, now time.Time) bool {
	if row.LastStatus != "running" {
		return false
	}
	if !row.LastRunAt.Valid {
		return true
	}
	maxDur := int(row.MaxDurationSec)
	if maxDur < MinMaxDurationSec {
		maxDur = DefaultMaxDurationSec
	}
	expiresAt := row.LastRunAt.Time.UTC().Add(time.Duration(maxDur)*time.Second + RunningLeaseGrace)
	return !now.UTC().Before(expiresAt)
}

func isCallerInterrupted(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	err := ctx.Err()
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}

func isStaleSettlement(current store.AgentLookAroundConfig, claimedAt pgtype.Timestamptz) bool {
	return claimedAt.Valid && current.LastRunAt.Valid && current.LastRunAt.Time.After(claimedAt.Time)
}

type runSettlementInput struct {
	tenantID        string
	agentActorID    string
	runID           string
	claimedAt       pgtype.Timestamptz
	restoreNextRun  pgtype.Timestamptz
	restoreStatus   string
	restoreError    string
	skipStatus      string
	nextFingerprint string
	runErr          error
}

func (s *Service) recordRunStatusWithRetry(
	ctx context.Context,
	opName, tenantID, agentActorID, runID string,
	fn func(context.Context) (store.AgentLookAroundConfig, error),
) (store.AgentLookAroundConfig, error) {
	attempts := s.statusWriteMaxAttempts
	if attempts < 1 {
		attempts = recordRunStatusMaxAttempts
	}
	baseDelay := s.statusWriteRetryDelay
	if baseDelay <= 0 {
		baseDelay = recordRunStatusRetryBase
	}
	var lastErr error
	for attempt := 1; attempt <= attempts; attempt++ {
		recCtx, cancel := recordStatusContext(ctx)
		rec, err := fn(recCtx)
		cancel()
		if err == nil {
			return rec, nil
		}
		lastErr = err
		s.logger.Warn(
			"look_around.record_status_attempt_failed",
			"operation", opName,
			"tenant_id", tenantID,
			"agent_actor_id", agentActorID,
			"run_id", runID,
			"attempt", attempt,
			"max_attempts", attempts,
			"error", err,
		)
		if attempt < attempts {
			delay := baseDelay << (attempt - 1)
			timer := time.NewTimer(delay)
			<-timer.C
		}
	}
	s.logger.Error(
		"look_around.record_status_failed",
		"operation", opName,
		"tenant_id", tenantID,
		"agent_actor_id", agentActorID,
		"run_id", runID,
		"attempts", attempts,
		"error", lastErr,
	)
	return store.AgentLookAroundConfig{}, lastErr
}

func (s *Service) settleDispatchedRun(ctx context.Context, in runSettlementInput) (store.AgentLookAroundConfig, error) {
	if in.skipStatus != "" {
		return s.recordRunStatusWithRetry(ctx, "record_skipped", in.tenantID, in.agentActorID, in.runID, func(recCtx context.Context) (store.AgentLookAroundConfig, error) {
			return s.recordRunSkippedIfOwned(recCtx, in.tenantID, in.agentActorID, in.skipStatus, in.claimedAt)
		})
	}
	if in.runErr == nil {
		return s.recordRunStatusWithRetry(ctx, "record_success", in.tenantID, in.agentActorID, in.runID, func(recCtx context.Context) (store.AgentLookAroundConfig, error) {
			return s.recordRunSuccessIfOwned(recCtx, in.tenantID, in.agentActorID, in.claimedAt, in.nextFingerprint)
		})
	}
	switch {
	case errors.Is(in.runErr, ErrComputerOffline):
		s.logger.Info("look_around.computer_offline", "tenant_id", in.tenantID, "agent_actor_id", in.agentActorID, "run_id", in.runID, "error", in.runErr)
		return s.recordRunStatusWithRetry(ctx, "record_offline", in.tenantID, in.agentActorID, in.runID, func(recCtx context.Context) (store.AgentLookAroundConfig, error) {
			return s.recordRunOfflineIfOwned(recCtx, in.tenantID, in.agentActorID, in.runErr.Error(), in.claimedAt)
		})
	case errors.Is(in.runErr, ErrQuotaLimited):
		s.logger.Info("look_around.quota_limited", "tenant_id", in.tenantID, "agent_actor_id", in.agentActorID, "run_id", in.runID, "error", in.runErr)
		return s.recordRunStatusWithRetry(ctx, "record_quota_cooldown", in.tenantID, in.agentActorID, in.runID, func(recCtx context.Context) (store.AgentLookAroundConfig, error) {
			return s.recordRunOfflineIfOwned(recCtx, in.tenantID, in.agentActorID, in.runErr.Error(), in.claimedAt)
		})
	case isCallerInterrupted(ctx):
		s.logger.Warn("look_around.sweep_interrupted", "tenant_id", in.tenantID, "agent_actor_id", in.agentActorID, "run_id", in.runID, "reason", ctx.Err())
		return s.recordRunStatusWithRetry(ctx, "release_interrupted", in.tenantID, in.agentActorID, in.runID, func(recCtx context.Context) (store.AgentLookAroundConfig, error) {
			return s.releaseInterruptedRunIfOwned(recCtx, in.tenantID, in.agentActorID, in.claimedAt, in.restoreNextRun, in.restoreStatus, in.restoreError)
		})
	default:
		return s.recordRunStatusWithRetry(ctx, "record_failure", in.tenantID, in.agentActorID, in.runID, func(recCtx context.Context) (store.AgentLookAroundConfig, error) {
			return s.recordRunFailureIfOwned(recCtx, in.tenantID, in.agentActorID, in.runErr.Error(), in.claimedAt)
		})
	}
}

// GetConfig returns the Agent's persisted Look Around configuration, or the
// default disabled configuration when not yet customized.
func (s *Service) GetConfig(ctx context.Context, accountID, tenantID, agentActorID string) (httpapi.AgentLookAroundConfig, error) {
	queries := store.New(s.pool)
	auth, err := queries.AuthorizeAgentLookAroundRead(ctx, store.AuthorizeAgentLookAroundReadParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentLookAroundConfig{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentLookAroundConfig{}, err
	}
	row, err := queries.GetAgentLookAroundConfig(ctx, store.GetAgentLookAroundConfigParams{
		TenantID:     tenantID,
		AgentActorID: auth.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return defaultPublicConfig(auth.ActorID), nil
	}
	if err != nil {
		return httpapi.AgentLookAroundConfig{}, err
	}
	return projectPublicConfig(row), nil
}

// UpdateConfig validates and persists a partial update to an Agent's Look Around
// configuration. Explicitly enabling Look Around resets consecutive failures and
// clears any prior auto-disable metadata.
func (s *Service) UpdateConfig(
	ctx context.Context,
	accountID, tenantID, agentActorID string,
	req httpapi.AgentLookAroundConfigUpdateRequest,
) (httpapi.AgentLookAroundConfig, error) {
	tx, err := s.begin(ctx)
	if err != nil {
		return httpapi.AgentLookAroundConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	auth, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return httpapi.AgentLookAroundConfig{}, err
	}
	updated, err := s.applyConfigUpdateTx(ctx, queries, tenantID, auth.ActorID, auth.CallerActorID, req)
	if err != nil {
		return httpapi.AgentLookAroundConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentLookAroundConfig{}, err
	}
	return projectPublicConfig(updated), nil
}

// TriggerRun dispatches an on-demand read-only Look Around sweep for the Agent
// under PolicyModeReadOnlySweep and updates its run metadata.
func (s *Service) TriggerRun(ctx context.Context, accountID, tenantID, agentActorID string) (httpapi.AgentLookAroundRunResponse, error) {
	tx, err := s.begin(ctx)
	if err != nil {
		return httpapi.AgentLookAroundRunResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	auth, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return httpapi.AgentLookAroundRunResponse{}, err
	}
	now := s.currentTime()
	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, tenantID, auth.ActorID)
	if err != nil {
		return httpapi.AgentLookAroundRunResponse{}, err
	}
	if current.LastStatus == "running" {
		if !isRunningLeaseExpired(current, now) {
			return httpapi.AgentLookAroundRunResponse{}, fmt.Errorf("%w: a Look Around sweep is already running", ErrConflict)
		}
		s.logger.Warn("look_around.stale_running_lease_reclaimed", "tenant_id", tenantID, "agent_actor_id", auth.ActorID, "stale_last_run_at", current.LastRunAt.Time)
	}

	runner := s.getRunner()
	prevNextRun := current.NextRunAt
	prevStatus := current.LastStatus
	prevError := current.LastError
	nextRun := current.NextRunAt
	if current.Enabled {
		computed := ComputeNextRunAt(scheduleSpecFromRow(current), now)
		nextRun = pgtype.Timestamptz{Time: computed, Valid: true}
	}
	initialStatus := "queued"
	if runner != nil {
		initialStatus = "running"
	}
	saved, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             auth.ActorID,
		TenantID:                 tenantID,
		Enabled:                  current.Enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      current.ConsecutiveFailures,
		AutoDisabledAt:           current.AutoDisabledAt,
		AutoDisabledReason:       current.AutoDisabledReason,
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               initialStatus,
		LastError:                "",
		LastFingerprint:          current.LastFingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         pgtype.Text{String: auth.CallerActorID, Valid: true},
	})
	if err != nil {
		return httpapi.AgentLookAroundRunResponse{}, err
	}
	feedback, dismissedKeys, activeCount, err := loadSweepPromptContext(ctx, queries, tenantID, auth.ActorID, now)
	if err != nil {
		return httpapi.AgentLookAroundRunResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentLookAroundRunResponse{}, err
	}

	runID := idgen.New("lookaround_run")
	dispatchReq := SweepDispatchRequest{
		RunID:                runID,
		TenantID:             tenantID,
		AgentActorID:         auth.ActorID,
		PolicyMode:           PolicyModeReadOnlySweep,
		MaxDurationSec:       int(saved.MaxDurationSec),
		MaxActiveSuggestions: int(saved.MaxActiveSuggestions),
		ActiveSuggestions:    activeCount,
		ScopeRepos:           decodeStringSlice(saved.ScopeReposJson),
		ScopeChannels:        decodeStringSlice(saved.ScopeChannelsJson),
		FocusPrompt:          saved.FocusPrompt.String,
		DismissedDedupeKeys:  dismissedKeys,
		Feedback:             feedback,
		TriggeredByActorID:   auth.CallerActorID,
		Manual:               true,
	}

	finalRow := saved
	if runner != nil {
		skipStatus, nextFingerprint, runErr := s.executeTwoStageSweep(ctx, runner, dispatchReq, current.LastFingerprint)
		rec, settleErr := s.settleDispatchedRun(ctx, runSettlementInput{
			tenantID:        tenantID,
			agentActorID:    auth.ActorID,
			runID:           runID,
			claimedAt:       saved.LastRunAt,
			restoreNextRun:  prevNextRun,
			restoreStatus:   prevStatus,
			restoreError:    prevError,
			skipStatus:      skipStatus,
			nextFingerprint: nextFingerprint,
			runErr:          runErr,
		})
		if settleErr != nil {
			return httpapi.AgentLookAroundRunResponse{}, fmt.Errorf("persist look around run status: %w", settleErr)
		}
		finalRow = rec
	}

	return httpapi.AgentLookAroundRunResponse{
		RunId:       runID,
		Status:      httpapi.LookAroundLastStatus(finalRow.LastStatus),
		PolicyMode:  httpapi.AgentLookAroundRunResponsePolicyMode(PolicyModeReadOnlySweep),
		TriggeredAt: now,
		Config:      projectPublicConfig(finalRow),
	}, nil
}

// ListSuggestions returns the Agent's Suggestions Queue after waking any
// expired snoozed items back to open status.
func (s *Service) ListSuggestions(
	ctx context.Context,
	accountID, tenantID, agentActorID, statusFilter string,
) (httpapi.AgentLookAroundSuggestionListResponse, error) {
	normalizedFilter, err := normalizeSuggestionStatusFilter(statusFilter)
	if err != nil {
		return httpapi.AgentLookAroundSuggestionListResponse{}, err
	}
	queries := store.New(s.pool)
	auth, err := queries.AuthorizeAgentLookAroundRead(ctx, store.AuthorizeAgentLookAroundReadParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentLookAroundSuggestionListResponse{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentLookAroundSuggestionListResponse{}, err
	}
	return s.listSuggestionsForAgentID(ctx, queries, tenantID, auth.ActorID, normalizedFilter)
}

// ListOpenSuggestionsForHuman returns open and due snoozed Look Around
// suggestions across all active Agents readable by accountID in tenantID,
// ordered globally by priority and recency without issuing write queries.
func (s *Service) ListOpenSuggestionsForHuman(
	ctx context.Context,
	accountID, tenantID string,
	limit int,
) ([]HumanOpenSuggestion, error) {
	if s == nil || strings.TrimSpace(accountID) == "" || strings.TrimSpace(tenantID) == "" {
		return []HumanOpenSuggestion{}, nil
	}
	db := s.readDB()
	if db == nil {
		return []HumanOpenSuggestion{}, nil
	}
	if limit <= 0 {
		limit = 16
	}
	if limit > 100 {
		limit = 100
	}
	queries := store.New(db)
	rows, err := queries.ListOpenAgentSuggestionsForHuman(ctx, store.ListOpenAgentSuggestionsForHumanParams{
		TenantID:  tenantID,
		AccountID: accountID,
		Now:       pgtype.Timestamptz{Time: s.currentTime(), Valid: true},
		MaxRows:   int32(limit),
	})
	if err != nil {
		return nil, err
	}
	items := make([]HumanOpenSuggestion, 0, len(rows))
	for _, row := range rows {
		items = append(items, HumanOpenSuggestion{
			AgentDisplayName: row.AgentDisplayName,
			Suggestion: projectPublicSuggestion(store.AgentSuggestion{
				ID:                 row.ID,
				TenantID:           row.TenantID,
				AgentActorID:       row.AgentActorID,
				Title:              row.Title,
				Summary:            row.Summary,
				Rationale:          row.Rationale,
				Category:           row.Category,
				Priority:           row.Priority,
				DedupeKey:          row.DedupeKey,
				SourceUrl:          row.SourceUrl,
				Status:             row.Status,
				SnoozedUntil:       row.SnoozedUntil,
				PromotedWorkItemID: row.PromotedWorkItemID,
				CreatedAt:          row.CreatedAt,
				UpdatedAt:          row.UpdatedAt,
			}),
		})
	}
	return items, nil
}

// PromoteSuggestion atomically creates a TeamHub WorkItem assigned to the Agent
// and marks the Look Around suggestion as promoted with its linked WorkItem ID.
func (s *Service) PromoteSuggestion(
	ctx context.Context,
	accountID, tenantID, agentActorID, suggestionID string,
) (httpapi.AgentLookAroundSuggestionPromoteResponse, error) {
	if s.workItems == nil {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, fmt.Errorf("%w: work item promotion service is unavailable", ErrConflict)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	auth, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, err
	}
	suggestion, err := queries.GetAgentSuggestionByIDForUpdate(ctx, store.GetAgentSuggestionByIDForUpdateParams{
		ID:           suggestionID,
		TenantID:     tenantID,
		AgentActorID: auth.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, err
	}
	if suggestion.Status != "open" && suggestion.Status != "snoozed" {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, fmt.Errorf("%w: suggestion is already %s", ErrConflict, suggestion.Status)
	}

	description := buildPromotedWorkItemDescription(suggestion)
	var externalLinks []workitem.ExternalLink
	if suggestion.SourceUrl.Valid && strings.TrimSpace(suggestion.SourceUrl.String) != "" {
		externalLinks = append(externalLinks, workitem.ExternalLink{
			Kind:  externalLinkKindForCategory(suggestion.Category),
			Label: suggestion.Title,
			URL:   suggestion.SourceUrl.String,
		})
	}
	createdItem, err := s.workItems.CreateForHumanTx(ctx, tx, accountID, tenantID, workitem.CreateInput{
		Kind:             "issue",
		Title:            suggestion.Title,
		Description:      description,
		Priority:         suggestion.Priority,
		AssigneeActorIDs: []string{auth.ActorID},
		ExternalLinks:    externalLinks,
	})
	if err != nil {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, err
	}
	promoted, err := queries.MarkAgentSuggestionPromoted(ctx, store.MarkAgentSuggestionPromotedParams{
		ID:                 suggestion.ID,
		TenantID:           tenantID,
		PromotedWorkItemID: createdItem.ID,
	})
	if err != nil {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentLookAroundSuggestionPromoteResponse{}, err
	}
	return httpapi.AgentLookAroundSuggestionPromoteResponse{
		Suggestion:     projectPublicSuggestion(promoted),
		WorkItemId:     createdItem.ID,
		WorkItemNumber: int(createdItem.Number),
	}, nil
}

// DismissSuggestion marks a suggestion dismissed while retaining its dedupe_key
// so subsequent Look Around sweeps do not re-create the dismissed item.
func (s *Service) DismissSuggestion(
	ctx context.Context,
	accountID, tenantID, agentActorID, suggestionID string,
) (httpapi.AgentLookAroundSuggestion, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	auth, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	suggestion, err := queries.GetAgentSuggestionByIDForUpdate(ctx, store.GetAgentSuggestionByIDForUpdateParams{
		ID:           suggestionID,
		TenantID:     tenantID,
		AgentActorID: auth.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentLookAroundSuggestion{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	if suggestion.Status == "promoted" {
		return httpapi.AgentLookAroundSuggestion{}, fmt.Errorf("%w: promoted suggestions cannot be dismissed", ErrConflict)
	}
	dismissed, err := queries.MarkAgentSuggestionDismissed(ctx, store.MarkAgentSuggestionDismissedParams{
		ID:       suggestion.ID,
		TenantID: tenantID,
	})
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	return projectPublicSuggestion(dismissed), nil
}

// SnoozeSuggestion hides a suggestion until snoozed_until or duration_hours in the future.
func (s *Service) SnoozeSuggestion(
	ctx context.Context,
	accountID, tenantID, agentActorID, suggestionID string,
	req httpapi.AgentLookAroundSuggestionSnoozeRequest,
) (httpapi.AgentLookAroundSuggestion, error) {
	now := s.currentTime()
	snoozeUntil, err := resolveSnoozeUntil(now, req)
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	auth, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	suggestion, err := queries.GetAgentSuggestionByIDForUpdate(ctx, store.GetAgentSuggestionByIDForUpdateParams{
		ID:           suggestionID,
		TenantID:     tenantID,
		AgentActorID: auth.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentLookAroundSuggestion{}, ErrNotFound
	}
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	if suggestion.Status != "open" && suggestion.Status != "snoozed" {
		return httpapi.AgentLookAroundSuggestion{}, fmt.Errorf("%w: suggestion is already %s", ErrConflict, suggestion.Status)
	}
	snoozed, err := queries.MarkAgentSuggestionSnoozed(ctx, store.MarkAgentSuggestionSnoozedParams{
		ID:           suggestion.ID,
		TenantID:     tenantID,
		SnoozedUntil: pgtype.Timestamptz{Time: snoozeUntil, Valid: true},
	})
	if err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.AgentLookAroundSuggestion{}, err
	}
	return projectPublicSuggestion(snoozed), nil
}

// GetConfigForAgent returns the Look Around configuration for the calling
// Agent, or for a target Sponsor-owned General Agent when targetAgentID is set.
func (s *Service) GetConfigForAgent(ctx context.Context, auth agentauth.Authorization, targetAgentID string) (api.AgentLookAroundConfig, error) {
	if auth.Principal == nil {
		return api.AgentLookAroundConfig{}, ErrForbidden
	}
	queries := store.New(s.pool)
	agentActorID, err := resolveTargetAgentForCLI(ctx, queries, auth, targetAgentID)
	if err != nil {
		return api.AgentLookAroundConfig{}, err
	}
	row, err := queries.GetAgentLookAroundConfig(ctx, store.GetAgentLookAroundConfigParams{
		TenantID:     auth.TenantID,
		AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return projectAgentConfigFromPublic(defaultPublicConfig(agentActorID)), nil
	}
	if err != nil {
		return api.AgentLookAroundConfig{}, err
	}
	return projectAgentConfigFromPublic(projectPublicConfig(row)), nil
}

// UpdateConfigForAgent updates the calling Agent's Look Around configuration,
// or a target Sponsor-owned General Agent's configuration from a Meta Room Context.
func (s *Service) UpdateConfigForAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentID string,
	req api.AgentLookAroundConfigUpdateRequest,
) (api.AgentLookAroundConfig, error) {
	if auth.Principal == nil {
		return api.AgentLookAroundConfig{}, ErrForbidden
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return api.AgentLookAroundConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if err := rejectExternalNonOwnerLookAroundInTx(ctx, queries, auth); err != nil {
		return api.AgentLookAroundConfig{}, err
	}

	if trimmed := strings.TrimSpace(targetAgentID); trimmed != "" && trimmed != "self" && trimmed != auth.AgentActorID {
		if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, trimmed); err != nil {
			return api.AgentLookAroundConfig{}, err
		}
	}
	agentActorID, err := resolveTargetAgentForCLI(ctx, queries, auth, targetAgentID)
	if err != nil {
		return api.AgentLookAroundConfig{}, err
	}
	publicReq := convertAgentConfigUpdateRequest(req)
	updated, err := s.applyConfigUpdateTx(ctx, queries, auth.TenantID, agentActorID, auth.AgentActorID, publicReq)
	if err != nil {
		return api.AgentLookAroundConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return api.AgentLookAroundConfig{}, err
	}
	return projectAgentConfigFromPublic(projectPublicConfig(updated)), nil
}

// TriggerRunForAgent dispatches an on-demand read-only Look Around sweep for
// the calling Agent or for a target Sponsor-owned General Agent from a Meta Room Context.
func (s *Service) TriggerRunForAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentID string,
) (api.AgentLookAroundRunResponse, error) {
	if auth.Principal == nil {
		return api.AgentLookAroundRunResponse{}, ErrForbidden
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return api.AgentLookAroundRunResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if err := rejectExternalNonOwnerLookAroundInTx(ctx, queries, auth); err != nil {
		return api.AgentLookAroundRunResponse{}, err
	}

	if trimmed := strings.TrimSpace(targetAgentID); trimmed != "" && trimmed != "self" && trimmed != auth.AgentActorID {
		if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, trimmed); err != nil {
			return api.AgentLookAroundRunResponse{}, err
		}
	}
	agentActorID, err := resolveTargetAgentForCLI(ctx, queries, auth, targetAgentID)
	if err != nil {
		return api.AgentLookAroundRunResponse{}, err
	}
	now := s.currentTime()
	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, auth.TenantID, agentActorID)
	if err != nil {
		return api.AgentLookAroundRunResponse{}, err
	}
	if current.LastStatus == "running" {
		if !isRunningLeaseExpired(current, now) {
			return api.AgentLookAroundRunResponse{}, fmt.Errorf("%w: a Look Around sweep is already running", ErrConflict)
		}
		s.logger.Warn("look_around.stale_running_lease_reclaimed", "tenant_id", auth.TenantID, "agent_actor_id", agentActorID, "stale_last_run_at", current.LastRunAt.Time)
	}

	runner := s.getRunner()
	prevNextRun := current.NextRunAt
	prevStatus := current.LastStatus
	prevError := current.LastError
	nextRun := current.NextRunAt
	if current.Enabled {
		computed := ComputeNextRunAt(scheduleSpecFromRow(current), now)
		nextRun = pgtype.Timestamptz{Time: computed, Valid: true}
	}
	initialStatus := "queued"
	if runner != nil {
		initialStatus = "running"
	}
	saved, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 auth.TenantID,
		Enabled:                  current.Enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      current.ConsecutiveFailures,
		AutoDisabledAt:           current.AutoDisabledAt,
		AutoDisabledReason:       current.AutoDisabledReason,
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               initialStatus,
		LastError:                "",
		LastFingerprint:          current.LastFingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         pgtype.Text{String: auth.AgentActorID, Valid: true},
	})
	if err != nil {
		return api.AgentLookAroundRunResponse{}, err
	}
	feedback, dismissedKeys, activeCount, err := loadSweepPromptContext(ctx, queries, auth.TenantID, agentActorID, now)
	if err != nil {
		return api.AgentLookAroundRunResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return api.AgentLookAroundRunResponse{}, err
	}

	runID := idgen.New("lookaround_run")
	dispatchReq := SweepDispatchRequest{
		RunID:                runID,
		TenantID:             auth.TenantID,
		AgentActorID:         agentActorID,
		PolicyMode:           PolicyModeReadOnlySweep,
		MaxDurationSec:       int(saved.MaxDurationSec),
		MaxActiveSuggestions: int(saved.MaxActiveSuggestions),
		ActiveSuggestions:    activeCount,
		ScopeRepos:           decodeStringSlice(saved.ScopeReposJson),
		ScopeChannels:        decodeStringSlice(saved.ScopeChannelsJson),
		FocusPrompt:          saved.FocusPrompt.String,
		DismissedDedupeKeys:  dismissedKeys,
		Feedback:             feedback,
		TriggeredByActorID:   auth.AgentActorID,
		Manual:               true,
	}

	finalRow := saved
	if runner != nil {
		skipStatus, nextFingerprint, runErr := s.executeTwoStageSweep(ctx, runner, dispatchReq, current.LastFingerprint)
		rec, settleErr := s.settleDispatchedRun(ctx, runSettlementInput{
			tenantID:        auth.TenantID,
			agentActorID:    agentActorID,
			runID:           runID,
			claimedAt:       saved.LastRunAt,
			restoreNextRun:  prevNextRun,
			restoreStatus:   prevStatus,
			restoreError:    prevError,
			skipStatus:      skipStatus,
			nextFingerprint: nextFingerprint,
			runErr:          runErr,
		})
		if settleErr != nil {
			return api.AgentLookAroundRunResponse{}, fmt.Errorf("persist look around run status: %w", settleErr)
		}
		finalRow = rec
	}

	return api.AgentLookAroundRunResponse{
		RunId:       runID,
		Status:      api.LookAroundLastStatus(finalRow.LastStatus),
		PolicyMode:  api.AgentLookAroundRunResponsePolicyMode(PolicyModeReadOnlySweep),
		TriggeredAt: now,
		Config:      projectAgentConfigFromPublic(projectPublicConfig(finalRow)),
	}, nil
}

// ListSuggestionsForAgent lists suggestions queued for the calling Agent,
// or for a target Sponsor-owned General Agent when targetAgentID is set.
func (s *Service) ListSuggestionsForAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentID, statusFilter string,
) (api.AgentLookAroundSuggestionListResponse, error) {
	if auth.Principal == nil {
		return api.AgentLookAroundSuggestionListResponse{}, ErrForbidden
	}
	normalizedFilter, err := normalizeSuggestionStatusFilter(statusFilter)
	if err != nil {
		return api.AgentLookAroundSuggestionListResponse{}, err
	}
	queries := store.New(s.pool)
	agentActorID, err := resolveTargetAgentForCLI(ctx, queries, auth, targetAgentID)
	if err != nil {
		return api.AgentLookAroundSuggestionListResponse{}, err
	}
	list, err := s.listSuggestionsForAgentID(ctx, queries, auth.TenantID, agentActorID, normalizedFilter)
	if err != nil {
		return api.AgentLookAroundSuggestionListResponse{}, err
	}
	return projectAgentSuggestionListFromPublic(list), nil
}

// resolveTargetAgentForCLI resolves targetAgentID for Agent CLI Look Around
// operations. Empty, "self", or the caller's own actor ID targets self; any
// other actor ID requires a Meta Room Context where the Sponsor is an active
// member and the target is an active General Agent owned by the exact same Sponsor.
func resolveTargetAgentForCLI(
	ctx context.Context,
	queries *store.Queries,
	auth agentauth.Authorization,
	targetAgentID string,
) (string, error) {
	if auth.Principal == nil {
		return "", ErrForbidden
	}
	target := strings.TrimSpace(targetAgentID)
	if target == "" || target == "self" || target == auth.AgentActorID {
		return auth.AgentActorID, nil
	}
	if auth.Target.Kind != "room" || auth.RoomID == "" || auth.ParticipantTaskID != "" {
		return "", fmt.Errorf("%w: cross-Agent Look Around operations require a Room Context", ErrForbidden)
	}
	if auth.SponsorActorID == "" {
		return "", fmt.Errorf("%w: calling Agent has no active Sponsor", ErrForbidden)
	}
	sponsorMember, err := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
		RoomID:   auth.RoomID,
		TenantID: auth.TenantID,
		ActorID:  auth.SponsorActorID,
	})
	if err != nil {
		return "", err
	}
	if !sponsorMember {
		return "", fmt.Errorf("%w: your Sponsor must be an active member of this Room to manage another Agent's Look Around", ErrForbidden)
	}
	reg, err := queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
		ActorID:  target,
		TenantID: auth.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	if err != nil {
		return "", err
	}
	if reg.Status != "active" || reg.AgentType != "general" || reg.CreatedByActorID != auth.SponsorActorID {
		return "", fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: target, TenantID: auth.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && actor.Kind != "agent") {
		return "", fmt.Errorf("%w: target Agent is unavailable", ErrForbidden)
	}
	if err != nil {
		return "", err
	}
	return target, nil
}

// CreateSuggestionForAgent validates and writes a suggestion from a read-only
// Look Around sweep while filtering dismissed dedupe keys, rejecting
// credential-bearing URLs, deduplicating open entries, and enforcing the active cap.
func (s *Service) CreateSuggestionForAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	req api.AgentLookAroundSuggestionCreateRequest,
) (api.AgentLookAroundSuggestionCreateResponse, error) {
	if auth.Principal == nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, ErrForbidden
	}
	normalized, err := normalizeSuggestionCreate(req)
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}

	tx, err := s.begin(ctx)
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if err := rejectExternalNonOwnerLookAroundInTx(ctx, queries, auth); err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}

	if err := queries.WakeExpiredSnoozedAgentSuggestionsForAgent(ctx, store.WakeExpiredSnoozedAgentSuggestionsForAgentParams{
		TenantID:     auth.TenantID,
		AgentActorID: auth.AgentActorID,
		Now:          pgtype.Timestamptz{Time: s.currentTime(), Valid: true},
	}); err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}

	cfgRow, err := loadOrDefaultConfigRowForUpdate(ctx, queries, auth.TenantID, auth.AgentActorID)
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}
	maxActive := int(cfgRow.MaxActiveSuggestions)
	if maxActive < 1 {
		maxActive = DefaultMaxActiveSuggestions
	}

	activeCount, err := queries.CountActiveAgentSuggestions(ctx, store.CountActiveAgentSuggestionsParams{
		TenantID:     auth.TenantID,
		AgentActorID: auth.AgentActorID,
	})
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}

	dismissed, err := queries.HasDismissedAgentSuggestionDedupeKey(ctx, store.HasDismissedAgentSuggestionDedupeKeyParams{
		TenantID:     auth.TenantID,
		AgentActorID: auth.AgentActorID,
		DedupeKey:    normalized.DedupeKey,
	})
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}
	if dismissed {
		if err := tx.Commit(ctx); err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		reason := "a suggestion with this dedupe_key was previously dismissed"
		return api.AgentLookAroundSuggestionCreateResponse{
			Outcome:              api.LookAroundSuggestionCreateOutcomeSkippedDismissed,
			Reason:               &reason,
			ActiveCount:          int(activeCount),
			MaxActiveSuggestions: maxActive,
		}, nil
	}

	existing, err := queries.FindActiveAgentSuggestionByDedupeKey(ctx, store.FindActiveAgentSuggestionByDedupeKeyParams{
		TenantID:     auth.TenantID,
		AgentActorID: auth.AgentActorID,
		DedupeKey:    normalized.DedupeKey,
	})
	if err == nil {
		refreshed, err := queries.RefreshAgentSuggestion(ctx, store.RefreshAgentSuggestionParams{
			ID:        existing.ID,
			TenantID:  auth.TenantID,
			Title:     normalized.Title,
			Summary:   normalized.Summary,
			Rationale: normalized.Rationale,
			Category:  normalized.Category,
			Priority:  normalized.Priority,
			SourceUrl: optionalText(normalized.SourceURL),
		})
		if err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		projected := projectAgentSuggestionFromPublic(projectPublicSuggestion(refreshed))
		return api.AgentLookAroundSuggestionCreateResponse{
			Outcome:              api.LookAroundSuggestionCreateOutcomeUpdated,
			Suggestion:           &projected,
			ActiveCount:          int(activeCount),
			MaxActiveSuggestions: maxActive,
		}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}

	canonicalMatch, err := findCanonicalSuggestionMatch(ctx, queries, auth.TenantID, auth.AgentActorID, normalized, s.currentTime())
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}
	if canonicalMatch.matchedDismissed {
		if err := tx.Commit(ctx); err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		reason := "a canonically equivalent suggestion was recently dismissed"
		return api.AgentLookAroundSuggestionCreateResponse{
			Outcome:              api.LookAroundSuggestionCreateOutcomeSkippedDismissed,
			Reason:               &reason,
			ActiveCount:          int(activeCount),
			MaxActiveSuggestions: maxActive,
		}, nil
	}
	if canonicalMatch.matchedActiveID != "" {
		refreshed, err := queries.RefreshAgentSuggestion(ctx, store.RefreshAgentSuggestionParams{
			ID:        canonicalMatch.matchedActiveID,
			TenantID:  auth.TenantID,
			Title:     normalized.Title,
			Summary:   normalized.Summary,
			Rationale: normalized.Rationale,
			Category:  normalized.Category,
			Priority:  normalized.Priority,
			SourceUrl: optionalText(normalized.SourceURL),
		})
		if err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		projected := projectAgentSuggestionFromPublic(projectPublicSuggestion(refreshed))
		return api.AgentLookAroundSuggestionCreateResponse{
			Outcome:              api.LookAroundSuggestionCreateOutcomeUpdated,
			Suggestion:           &projected,
			ActiveCount:          int(activeCount),
			MaxActiveSuggestions: maxActive,
		}, nil
	}

	perRunCapped, runCreated, err := isPerRunSuggestionCapReached(ctx, queries, cfgRow, auth.TenantID, auth.AgentActorID)
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}
	if perRunCapped {
		if err := tx.Commit(ctx); err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		reason := fmt.Sprintf("sweep run reached per-run suggestion limit (%d/%d)", runCreated, MaxSuggestionsPerRun)
		return api.AgentLookAroundSuggestionCreateResponse{
			Outcome:              api.LookAroundSuggestionCreateOutcomeCapped,
			Reason:               &reason,
			ActiveCount:          int(activeCount),
			MaxActiveSuggestions: maxActive,
		}, nil
	}

	if int(activeCount) >= maxActive {
		if err := tx.Commit(ctx); err != nil {
			return api.AgentLookAroundSuggestionCreateResponse{}, err
		}
		reason := fmt.Sprintf("active suggestion queue is at capacity (%d/%d)", activeCount, maxActive)
		return api.AgentLookAroundSuggestionCreateResponse{
			Outcome:              api.LookAroundSuggestionCreateOutcomeCapped,
			Reason:               &reason,
			ActiveCount:          int(activeCount),
			MaxActiveSuggestions: maxActive,
		}, nil
	}

	created, err := queries.InsertAgentSuggestion(ctx, store.InsertAgentSuggestionParams{
		ID:           idgen.New("suggestion"),
		TenantID:     auth.TenantID,
		AgentActorID: auth.AgentActorID,
		Title:        normalized.Title,
		Summary:      normalized.Summary,
		Rationale:    normalized.Rationale,
		Category:     normalized.Category,
		Priority:     normalized.Priority,
		DedupeKey:    normalized.DedupeKey,
		SourceUrl:    optionalText(normalized.SourceURL),
	})
	if err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return api.AgentLookAroundSuggestionCreateResponse{}, err
	}
	projected := projectAgentSuggestionFromPublic(projectPublicSuggestion(created))
	return api.AgentLookAroundSuggestionCreateResponse{
		Outcome:              api.LookAroundSuggestionCreateOutcomeCreated,
		Suggestion:           &projected,
		ActiveCount:          int(activeCount) + 1,
		MaxActiveSuggestions: maxActive,
	}, nil
}

// EnqueueDueSweeps wakes expired snoozed suggestions, reclaims expired
// last_status='running' leases, and atomically enqueues one independent River
// lookaround.run job per due Agent without executing SweepRunner inline.
func (s *Service) EnqueueDueSweeps(ctx context.Context) (int, error) {
	if !s.hasDB() {
		return 0, nil
	}
	now := s.currentTime()
	tx, err := s.begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.WakeExpiredSnoozedAgentSuggestions(ctx, pgtype.Timestamptz{Time: now, Valid: true}); err != nil {
		return 0, err
	}
	reclaimed, err := queries.ReclaimExpiredRunningAgentLookAroundConfigs(ctx, store.ReclaimExpiredRunningAgentLookAroundConfigsParams{
		GraceSeconds: int32(RunningLeaseGrace / time.Second),
		Now:          pgtype.Timestamptz{Time: now, Valid: true},
	})
	if err != nil {
		return 0, err
	}
	if reclaimed > 0 {
		s.logger.Warn("look_around.reclaimed_expired_running_leases", "count", reclaimed)
	}
	dueRows, err := queries.ListDueAgentLookAroundConfigs(ctx, store.ListDueAgentLookAroundConfigsParams{
		Now:     pgtype.Timestamptz{Time: now, Valid: true},
		MaxRows: dueSweepBatchLimit,
	})
	if err != nil {
		return 0, err
	}

	runnerConfigured := s.getRunner() != nil
	enqueued := 0
	var autoDisabledNotices []AutoDisableNotice
	for _, row := range dueRows {
		if int(row.ConsecutiveFailures) >= MaxConsecutiveFailures {
			reason := fmt.Sprintf("auto-disabled after %d consecutive sweep failures", row.ConsecutiveFailures)
			if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
				AgentActorID:             row.AgentActorID,
				TenantID:                 row.TenantID,
				Enabled:                  false,
				CadencePreset:            row.CadencePreset,
				IntervalHours:            row.IntervalHours,
				WeekdaysOnly:             row.WeekdaysOnly,
				ActiveHoursStart:         row.ActiveHoursStart,
				ActiveHoursEnd:           row.ActiveHoursEnd,
				Timezone:                 row.Timezone,
				MaxDurationSec:           row.MaxDurationSec,
				MaxActiveSuggestions:     row.MaxActiveSuggestions,
				FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
				ConsecutiveFailures:      row.ConsecutiveFailures,
				AutoDisabledAt:           pgtype.Timestamptz{Time: now, Valid: true},
				AutoDisabledReason:       reason,
				ScopeReposJson:           row.ScopeReposJson,
				ScopeChannelsJson:        row.ScopeChannelsJson,
				NextRunAt:                pgtype.Timestamptz{},
				LastRunAt:                row.LastRunAt,
				LastStatus:               "auto_disabled",
				LastError:                row.LastError,
				LastFingerprint:          row.LastFingerprint,
				FocusPrompt:              row.FocusPrompt,
				UpdatedByActorID:         row.UpdatedByActorID,
			}); err != nil {
				return 0, err
			}
			autoDisabledNotices = append(autoDisabledNotices, AutoDisableNotice{
				TenantID:            row.TenantID,
				AgentActorID:        row.AgentActorID,
				ConsecutiveFailures: row.ConsecutiveFailures,
				Reason:              reason,
				LastError:           row.LastError,
			})
			continue
		}

		nextRun := ComputeNextRunAt(scheduleSpecFromRow(row), now)
		activeCount, err := queries.CountActiveAgentSuggestions(ctx, store.CountActiveAgentSuggestionsParams{
			TenantID:     row.TenantID,
			AgentActorID: row.AgentActorID,
		})
		if err != nil {
			return 0, err
		}
		if int(activeCount) >= int(row.MaxActiveSuggestions) {
			// Skip redundant sweep while the queue is already full; advance next_run_at.
			if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
				AgentActorID:             row.AgentActorID,
				TenantID:                 row.TenantID,
				Enabled:                  row.Enabled,
				CadencePreset:            row.CadencePreset,
				IntervalHours:            row.IntervalHours,
				WeekdaysOnly:             row.WeekdaysOnly,
				ActiveHoursStart:         row.ActiveHoursStart,
				ActiveHoursEnd:           row.ActiveHoursEnd,
				Timezone:                 row.Timezone,
				MaxDurationSec:           row.MaxDurationSec,
				MaxActiveSuggestions:     row.MaxActiveSuggestions,
				FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
				ConsecutiveFailures:      row.ConsecutiveFailures,
				AutoDisabledAt:           row.AutoDisabledAt,
				AutoDisabledReason:       row.AutoDisabledReason,
				ScopeReposJson:           row.ScopeReposJson,
				ScopeChannelsJson:        row.ScopeChannelsJson,
				NextRunAt:                pgtype.Timestamptz{Time: nextRun, Valid: true},
				LastRunAt:                row.LastRunAt,
				LastStatus:               row.LastStatus,
				LastError:                row.LastError,
				LastFingerprint:          row.LastFingerprint,
				FocusPrompt:              row.FocusPrompt,
				UpdatedByActorID:         row.UpdatedByActorID,
			}); err != nil {
				return 0, err
			}
			continue
		}

		lastRunAt := row.LastRunAt
		if !runnerConfigured {
			lastRunAt = pgtype.Timestamptz{Time: now, Valid: true}
		}
		if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
			AgentActorID:             row.AgentActorID,
			TenantID:                 row.TenantID,
			Enabled:                  row.Enabled,
			CadencePreset:            row.CadencePreset,
			IntervalHours:            row.IntervalHours,
			WeekdaysOnly:             row.WeekdaysOnly,
			ActiveHoursStart:         row.ActiveHoursStart,
			ActiveHoursEnd:           row.ActiveHoursEnd,
			Timezone:                 row.Timezone,
			MaxDurationSec:           row.MaxDurationSec,
			MaxActiveSuggestions:     row.MaxActiveSuggestions,
			FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
			ConsecutiveFailures:      row.ConsecutiveFailures,
			AutoDisabledAt:           row.AutoDisabledAt,
			AutoDisabledReason:       row.AutoDisabledReason,
			ScopeReposJson:           row.ScopeReposJson,
			ScopeChannelsJson:        row.ScopeChannelsJson,
			NextRunAt:                pgtype.Timestamptz{Time: nextRun, Valid: true},
			LastRunAt:                lastRunAt,
			LastStatus:               "queued",
			LastError:                "",
			LastFingerprint:          row.LastFingerprint,
			FocusPrompt:              row.FocusPrompt,
			UpdatedByActorID:         row.UpdatedByActorID,
		}); err != nil {
			return 0, err
		}
		if runnerConfigured {
			if err := s.enqueueRunJobTx(ctx, tx, row.TenantID, row.AgentActorID); err != nil {
				return 0, err
			}
		}
		enqueued++
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	for _, notice := range autoDisabledNotices {
		s.notifyOwnerAutoDisabled(ctx, notice)
	}
	return enqueued, nil
}

// RunScheduledSweep executes a single queued Look Around sweep inside its
// dedicated long-running River worker. It claims last_status='running' in a
// short transaction, executes the configured SweepRunner outside the database
// transaction, and persists the final status with bounded retries.
func (s *Service) RunScheduledSweep(ctx context.Context, tenantID, agentActorID string) error {
	if !s.hasDB() || s.isPaused() {
		return nil
	}
	runner := s.getRunner()
	if runner == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	now := s.currentTime()
	tx, err := s.begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.WakeExpiredSnoozedAgentSuggestionsForAgent(ctx, store.WakeExpiredSnoozedAgentSuggestionsForAgentParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		Now:          pgtype.Timestamptz{Time: now, Valid: true},
	}); err != nil {
		return err
	}

	row, err := queries.GetAgentLookAroundConfigForUpdate(ctx, store.GetAgentLookAroundConfigForUpdateParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}

	staleRunning := row.LastStatus == "running" && isRunningLeaseExpired(row, now)
	if row.LastStatus == "running" && !staleRunning {
		return nil
	}
	if staleRunning {
		s.logger.Warn("look_around.stale_running_lease_reclaimed", "tenant_id", tenantID, "agent_actor_id", agentActorID, "stale_last_run_at", row.LastRunAt.Time)
	}

	if !row.Enabled {
		if row.LastStatus == "queued" || staleRunning {
			if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
				AgentActorID:             row.AgentActorID,
				TenantID:                 row.TenantID,
				Enabled:                  row.Enabled,
				CadencePreset:            row.CadencePreset,
				IntervalHours:            row.IntervalHours,
				WeekdaysOnly:             row.WeekdaysOnly,
				ActiveHoursStart:         row.ActiveHoursStart,
				ActiveHoursEnd:           row.ActiveHoursEnd,
				Timezone:                 row.Timezone,
				MaxDurationSec:           row.MaxDurationSec,
				MaxActiveSuggestions:     row.MaxActiveSuggestions,
				FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
				ConsecutiveFailures:      row.ConsecutiveFailures,
				AutoDisabledAt:           row.AutoDisabledAt,
				AutoDisabledReason:       row.AutoDisabledReason,
				ScopeReposJson:           row.ScopeReposJson,
				ScopeChannelsJson:        row.ScopeChannelsJson,
				NextRunAt:                row.NextRunAt,
				LastRunAt:                row.LastRunAt,
				LastStatus:               "idle",
				LastError:                row.LastError,
				LastFingerprint:          row.LastFingerprint,
				FocusPrompt:              row.FocusPrompt,
				UpdatedByActorID:         row.UpdatedByActorID,
			}); err != nil {
				return err
			}
			return tx.Commit(ctx)
		}
		return nil
	}

	// Skip when another run (such as a manual trigger) already settled this Agent.
	if row.LastStatus != "queued" && row.LastStatus != "idle" && !staleRunning {
		return nil
	}

	if int(row.ConsecutiveFailures) >= MaxConsecutiveFailures {
		reason := fmt.Sprintf("auto-disabled after %d consecutive sweep failures", row.ConsecutiveFailures)
		if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
			AgentActorID:             row.AgentActorID,
			TenantID:                 row.TenantID,
			Enabled:                  false,
			CadencePreset:            row.CadencePreset,
			IntervalHours:            row.IntervalHours,
			WeekdaysOnly:             row.WeekdaysOnly,
			ActiveHoursStart:         row.ActiveHoursStart,
			ActiveHoursEnd:           row.ActiveHoursEnd,
			Timezone:                 row.Timezone,
			MaxDurationSec:           row.MaxDurationSec,
			MaxActiveSuggestions:     row.MaxActiveSuggestions,
			FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
			ConsecutiveFailures:      row.ConsecutiveFailures,
			AutoDisabledAt:           pgtype.Timestamptz{Time: now, Valid: true},
			AutoDisabledReason:       reason,
			ScopeReposJson:           row.ScopeReposJson,
			ScopeChannelsJson:        row.ScopeChannelsJson,
			NextRunAt:                pgtype.Timestamptz{},
			LastRunAt:                row.LastRunAt,
			LastStatus:               "auto_disabled",
			LastError:                row.LastError,
			LastFingerprint:          row.LastFingerprint,
			FocusPrompt:              row.FocusPrompt,
			UpdatedByActorID:         row.UpdatedByActorID,
		}); err != nil {
			return err
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
		s.notifyOwnerAutoDisabled(ctx, AutoDisableNotice{
			TenantID:            row.TenantID,
			AgentActorID:        row.AgentActorID,
			ConsecutiveFailures: row.ConsecutiveFailures,
			Reason:              reason,
			LastError:           row.LastError,
		})
		return nil
	}

	activeCount, err := queries.CountActiveAgentSuggestions(ctx, store.CountActiveAgentSuggestionsParams{
		TenantID:     row.TenantID,
		AgentActorID: row.AgentActorID,
	})
	if err != nil {
		return err
	}
	nextRun := row.NextRunAt
	if !nextRun.Valid || !nextRun.Time.After(now) {
		nextRun = pgtype.Timestamptz{Time: ComputeNextRunAt(scheduleSpecFromRow(row), now), Valid: true}
	}
	if int(activeCount) >= int(row.MaxActiveSuggestions) {
		if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
			AgentActorID:             row.AgentActorID,
			TenantID:                 row.TenantID,
			Enabled:                  row.Enabled,
			CadencePreset:            row.CadencePreset,
			IntervalHours:            row.IntervalHours,
			WeekdaysOnly:             row.WeekdaysOnly,
			ActiveHoursStart:         row.ActiveHoursStart,
			ActiveHoursEnd:           row.ActiveHoursEnd,
			Timezone:                 row.Timezone,
			MaxDurationSec:           row.MaxDurationSec,
			MaxActiveSuggestions:     row.MaxActiveSuggestions,
			FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
			ConsecutiveFailures:      row.ConsecutiveFailures,
			AutoDisabledAt:           row.AutoDisabledAt,
			AutoDisabledReason:       row.AutoDisabledReason,
			ScopeReposJson:           row.ScopeReposJson,
			ScopeChannelsJson:        row.ScopeChannelsJson,
			NextRunAt:                nextRun,
			LastRunAt:                row.LastRunAt,
			LastStatus:               "idle",
			LastError:                row.LastError,
			LastFingerprint:          row.LastFingerprint,
			FocusPrompt:              row.FocusPrompt,
			UpdatedByActorID:         row.UpdatedByActorID,
		}); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}

	saved, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             row.AgentActorID,
		TenantID:                 row.TenantID,
		Enabled:                  row.Enabled,
		CadencePreset:            row.CadencePreset,
		IntervalHours:            row.IntervalHours,
		WeekdaysOnly:             row.WeekdaysOnly,
		ActiveHoursStart:         row.ActiveHoursStart,
		ActiveHoursEnd:           row.ActiveHoursEnd,
		Timezone:                 row.Timezone,
		MaxDurationSec:           row.MaxDurationSec,
		MaxActiveSuggestions:     row.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      row.ConsecutiveFailures,
		AutoDisabledAt:           row.AutoDisabledAt,
		AutoDisabledReason:       row.AutoDisabledReason,
		ScopeReposJson:           row.ScopeReposJson,
		ScopeChannelsJson:        row.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               "running",
		LastError:                "",
		LastFingerprint:          row.LastFingerprint,
		FocusPrompt:              row.FocusPrompt,
		UpdatedByActorID:         row.UpdatedByActorID,
	})
	if err != nil {
		return err
	}
	feedback, dismissedKeys, err := loadSweepFeedbackAndDismissedKeys(ctx, queries, row.TenantID, row.AgentActorID, now)
	if err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}

	runID := idgen.New("lookaround_run")
	dispatchReq := SweepDispatchRequest{
		RunID:                runID,
		TenantID:             row.TenantID,
		AgentActorID:         row.AgentActorID,
		PolicyMode:           PolicyModeReadOnlySweep,
		MaxDurationSec:       int(saved.MaxDurationSec),
		MaxActiveSuggestions: int(saved.MaxActiveSuggestions),
		ActiveSuggestions:    int(activeCount),
		ScopeRepos:           decodeStringSlice(saved.ScopeReposJson),
		ScopeChannels:        decodeStringSlice(saved.ScopeChannelsJson),
		FocusPrompt:          saved.FocusPrompt.String,
		DismissedDedupeKeys:  dismissedKeys,
		Feedback:             feedback,
	}

	skipStatus, nextFingerprint, runErr := s.executeTwoStageSweep(ctx, runner, dispatchReq, row.LastFingerprint)
	restoreNextRun := saved.NextRunAt
	if errors.Is(ctx.Err(), context.Canceled) {
		// Restore due timestamp so the next sweep catches up after shutdown/restart.
		restoreNextRun = pgtype.Timestamptz{Time: now, Valid: true}
	}
	if _, settleErr := s.settleDispatchedRun(ctx, runSettlementInput{
		tenantID:        row.TenantID,
		agentActorID:    row.AgentActorID,
		runID:           runID,
		claimedAt:       saved.LastRunAt,
		restoreNextRun:  restoreNextRun,
		restoreStatus:   "idle",
		restoreError:    row.LastError,
		skipStatus:      skipStatus,
		nextFingerprint: nextFingerprint,
		runErr:          runErr,
	}); settleErr != nil {
		return fmt.Errorf("persist look around run status: %w", settleErr)
	}
	if isCallerInterrupted(ctx) {
		return ctx.Err()
	}
	return nil
}

// ResumeInterruptedRuns resets any Look Around configs left in
// last_status='running' by a previously crashed or stopped TeamHub process
// back to 'idle' (without incrementing consecutive_failures) and makes any
// interrupted lookaround.run River jobs available again before River starts.
func (s *Service) ResumeInterruptedRuns(ctx context.Context) error {
	if !s.hasDB() {
		return nil
	}
	tx, err := s.begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	recoveredConfigs, err := queries.RecoverInterruptedAgentLookAroundRuns(ctx)
	if err != nil {
		return err
	}
	resumedJobs, err := queries.ResumeInterruptedLookAroundJobs(ctx, store.ResumeInterruptedLookAroundJobsParams{
		Queue: Queue,
		Kind:  RunArgs{}.Kind(),
	})
	if err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	if recoveredConfigs > 0 || resumedJobs > 0 {
		s.logger.Warn(
			"look_around.resumed_interrupted_runs",
			"recovered_configs", recoveredConfigs,
			"resumed_jobs", resumedJobs,
		)
	}
	return nil
}

// ProcessDueSweeps wakes expired snoozed suggestions, reclaims expired running
// leases, and dispatches due Look Around sweeps inline while respecting
// consecutive-failure auto-disable and active queue caps. Periodic production
// scheduling uses EnqueueDueSweeps + RunScheduledSweep via River instead.
func (s *Service) ProcessDueSweeps(ctx context.Context) (int, error) {
	if !s.hasDB() {
		return 0, nil
	}
	now := s.currentTime()
	tx, err := s.begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.WakeExpiredSnoozedAgentSuggestions(ctx, pgtype.Timestamptz{Time: now, Valid: true}); err != nil {
		return 0, err
	}
	reclaimed, err := queries.ReclaimExpiredRunningAgentLookAroundConfigs(ctx, store.ReclaimExpiredRunningAgentLookAroundConfigsParams{
		GraceSeconds: int32(RunningLeaseGrace / time.Second),
		Now:          pgtype.Timestamptz{Time: now, Valid: true},
	})
	if err != nil {
		return 0, err
	}
	if reclaimed > 0 {
		s.logger.Warn("look_around.reclaimed_expired_running_leases", "count", reclaimed)
	}
	dueRows, err := queries.ListDueAgentLookAroundConfigs(ctx, store.ListDueAgentLookAroundConfigsParams{
		Now:     pgtype.Timestamptz{Time: now, Valid: true},
		MaxRows: dueSweepBatchLimit,
	})
	if err != nil {
		return 0, err
	}

	type claimedSweep struct {
		req                 SweepDispatchRequest
		claimedAt           pgtype.Timestamptz
		prevNextRun         pgtype.Timestamptz
		prevStatus          string
		prevError           string
		previousFingerprint string
	}
	runner := s.getRunner()
	var claimed []claimedSweep
	var autoDisabledNotices []AutoDisableNotice
	for _, row := range dueRows {
		if int(row.ConsecutiveFailures) >= MaxConsecutiveFailures {
			reason := fmt.Sprintf("auto-disabled after %d consecutive sweep failures", row.ConsecutiveFailures)
			if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
				AgentActorID:             row.AgentActorID,
				TenantID:                 row.TenantID,
				Enabled:                  false,
				CadencePreset:            row.CadencePreset,
				IntervalHours:            row.IntervalHours,
				WeekdaysOnly:             row.WeekdaysOnly,
				ActiveHoursStart:         row.ActiveHoursStart,
				ActiveHoursEnd:           row.ActiveHoursEnd,
				Timezone:                 row.Timezone,
				MaxDurationSec:           row.MaxDurationSec,
				MaxActiveSuggestions:     row.MaxActiveSuggestions,
				FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
				ConsecutiveFailures:      row.ConsecutiveFailures,
				AutoDisabledAt:           pgtype.Timestamptz{Time: now, Valid: true},
				AutoDisabledReason:       reason,
				ScopeReposJson:           row.ScopeReposJson,
				ScopeChannelsJson:        row.ScopeChannelsJson,
				NextRunAt:                pgtype.Timestamptz{},
				LastRunAt:                row.LastRunAt,
				LastStatus:               "auto_disabled",
				LastError:                row.LastError,
				LastFingerprint:          row.LastFingerprint,
				FocusPrompt:              row.FocusPrompt,
				UpdatedByActorID:         row.UpdatedByActorID,
			}); err != nil {
				return 0, err
			}
			autoDisabledNotices = append(autoDisabledNotices, AutoDisableNotice{
				TenantID:            row.TenantID,
				AgentActorID:        row.AgentActorID,
				ConsecutiveFailures: row.ConsecutiveFailures,
				Reason:              reason,
				LastError:           row.LastError,
			})
			continue
		}

		nextRun := ComputeNextRunAt(scheduleSpecFromRow(row), now)
		activeCount, err := queries.CountActiveAgentSuggestions(ctx, store.CountActiveAgentSuggestionsParams{
			TenantID:     row.TenantID,
			AgentActorID: row.AgentActorID,
		})
		if err != nil {
			return 0, err
		}
		if int(activeCount) >= int(row.MaxActiveSuggestions) {
			// Skip redundant sweep while the queue is already full; advance next_run_at.
			if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
				AgentActorID:             row.AgentActorID,
				TenantID:                 row.TenantID,
				Enabled:                  row.Enabled,
				CadencePreset:            row.CadencePreset,
				IntervalHours:            row.IntervalHours,
				WeekdaysOnly:             row.WeekdaysOnly,
				ActiveHoursStart:         row.ActiveHoursStart,
				ActiveHoursEnd:           row.ActiveHoursEnd,
				Timezone:                 row.Timezone,
				MaxDurationSec:           row.MaxDurationSec,
				MaxActiveSuggestions:     row.MaxActiveSuggestions,
				FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
				ConsecutiveFailures:      row.ConsecutiveFailures,
				AutoDisabledAt:           row.AutoDisabledAt,
				AutoDisabledReason:       row.AutoDisabledReason,
				ScopeReposJson:           row.ScopeReposJson,
				ScopeChannelsJson:        row.ScopeChannelsJson,
				NextRunAt:                pgtype.Timestamptz{Time: nextRun, Valid: true},
				LastRunAt:                row.LastRunAt,
				LastStatus:               row.LastStatus,
				LastError:                row.LastError,
				LastFingerprint:          row.LastFingerprint,
				FocusPrompt:              row.FocusPrompt,
				UpdatedByActorID:         row.UpdatedByActorID,
			}); err != nil {
				return 0, err
			}
			continue
		}

		status := "queued"
		if runner != nil {
			status = "running"
		}
		saved, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
			AgentActorID:             row.AgentActorID,
			TenantID:                 row.TenantID,
			Enabled:                  row.Enabled,
			CadencePreset:            row.CadencePreset,
			IntervalHours:            row.IntervalHours,
			WeekdaysOnly:             row.WeekdaysOnly,
			ActiveHoursStart:         row.ActiveHoursStart,
			ActiveHoursEnd:           row.ActiveHoursEnd,
			Timezone:                 row.Timezone,
			MaxDurationSec:           row.MaxDurationSec,
			MaxActiveSuggestions:     row.MaxActiveSuggestions,
			FeaturedSuggestionsLimit: row.FeaturedSuggestionsLimit,
			ConsecutiveFailures:      row.ConsecutiveFailures,
			AutoDisabledAt:           row.AutoDisabledAt,
			AutoDisabledReason:       row.AutoDisabledReason,
			ScopeReposJson:           row.ScopeReposJson,
			ScopeChannelsJson:        row.ScopeChannelsJson,
			NextRunAt:                pgtype.Timestamptz{Time: nextRun, Valid: true},
			LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
			LastStatus:               status,
			LastError:                "",
			LastFingerprint:          row.LastFingerprint,
			FocusPrompt:              row.FocusPrompt,
			UpdatedByActorID:         row.UpdatedByActorID,
		})
		if err != nil {
			return 0, err
		}
		feedback, dismissedKeys, err := loadSweepFeedbackAndDismissedKeys(ctx, queries, row.TenantID, row.AgentActorID, now)
		if err != nil {
			return 0, err
		}
		claimed = append(claimed, claimedSweep{
			req: SweepDispatchRequest{
				RunID:                idgen.New("lookaround_run"),
				TenantID:             row.TenantID,
				AgentActorID:         row.AgentActorID,
				PolicyMode:           PolicyModeReadOnlySweep,
				MaxDurationSec:       int(row.MaxDurationSec),
				MaxActiveSuggestions: int(row.MaxActiveSuggestions),
				ActiveSuggestions:    int(activeCount),
				ScopeRepos:           decodeStringSlice(row.ScopeReposJson),
				ScopeChannels:        decodeStringSlice(row.ScopeChannelsJson),
				FocusPrompt:          row.FocusPrompt.String,
				DismissedDedupeKeys:  dismissedKeys,
				Feedback:             feedback,
			},
			claimedAt:           saved.LastRunAt,
			prevNextRun:         row.NextRunAt,
			prevStatus:          row.LastStatus,
			prevError:           row.LastError,
			previousFingerprint: row.LastFingerprint,
		})
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	for _, notice := range autoDisabledNotices {
		s.notifyOwnerAutoDisabled(ctx, notice)
	}

	releaseRemaining := func(items []claimedSweep) {
		for _, item := range items {
			_, _ = s.recordRunStatusWithRetry(
				ctx,
				"release_interrupted",
				item.req.TenantID,
				item.req.AgentActorID,
				item.req.RunID,
				func(recCtx context.Context) (store.AgentLookAroundConfig, error) {
					return s.releaseInterruptedRunIfOwned(recCtx, item.req.TenantID, item.req.AgentActorID, item.claimedAt, item.prevNextRun, item.prevStatus, item.prevError)
				},
			)
		}
	}

	if runner != nil {
		dispatched := 0
		for i, item := range claimed {
			if err := ctx.Err(); err != nil {
				releaseRemaining(claimed[i:])
				return dispatched, err
			}
			req := item.req
			skipStatus, nextFingerprint, runErr := s.executeTwoStageSweep(ctx, runner, req, item.previousFingerprint)
			dispatched++
			_, _ = s.settleDispatchedRun(ctx, runSettlementInput{
				tenantID:        req.TenantID,
				agentActorID:    req.AgentActorID,
				runID:           req.RunID,
				claimedAt:       item.claimedAt,
				restoreNextRun:  item.prevNextRun,
				restoreStatus:   item.prevStatus,
				restoreError:    item.prevError,
				skipStatus:      skipStatus,
				nextFingerprint: nextFingerprint,
				runErr:          runErr,
			})
			if err := ctx.Err(); err != nil {
				releaseRemaining(claimed[i+1:])
				return dispatched, err
			}
		}
		return dispatched, nil
	}
	return len(claimed), nil
}

// RecordRunSuccess resets consecutive failures and marks the latest sweep succeeded.
func (s *Service) RecordRunSuccess(ctx context.Context, tenantID, agentActorID string) (store.AgentLookAroundConfig, error) {
	return s.recordRunSuccessIfOwned(ctx, tenantID, agentActorID, pgtype.Timestamptz{}, "")
}

func (s *Service) recordRunSuccessIfOwned(ctx context.Context, tenantID, agentActorID string, claimedAt pgtype.Timestamptz, nextFingerprint string) (store.AgentLookAroundConfig, error) {
	tx, err := s.begin(ctx)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	now := s.currentTime()

	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if isStaleSettlement(current, claimedAt) {
		s.logger.Warn("look_around.stale_run_settlement_skipped", "operation", "record_success", "tenant_id", tenantID, "agent_actor_id", agentActorID, "claimed_at", claimedAt.Time, "current_last_run_at", current.LastRunAt.Time)
		if err := tx.Commit(ctx); err != nil {
			return store.AgentLookAroundConfig{}, err
		}
		return current, nil
	}
	nextRun := current.NextRunAt
	if current.Enabled {
		nextRun = pgtype.Timestamptz{Time: ComputeNextRunAt(scheduleSpecFromRow(current), now), Valid: true}
	}
	fingerprint := current.LastFingerprint
	if trimmed := strings.TrimSpace(nextFingerprint); trimmed != "" {
		fingerprint = truncateRunes(trimmed, 128)
	}
	updated, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  current.Enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      0,
		AutoDisabledAt:           pgtype.Timestamptz{},
		AutoDisabledReason:       "",
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               "succeeded",
		LastError:                "",
		LastFingerprint:          fingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         current.UpdatedByActorID,
	})
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	return updated, nil
}

// RecordRunFailure increments consecutive_failures and automatically disables
// Look Around once failures reach MaxConsecutiveFailures (10).
func (s *Service) RecordRunFailure(ctx context.Context, tenantID, agentActorID, errMessage string) (store.AgentLookAroundConfig, error) {
	return s.recordRunFailureIfOwned(ctx, tenantID, agentActorID, errMessage, pgtype.Timestamptz{})
}

func (s *Service) recordRunFailureIfOwned(ctx context.Context, tenantID, agentActorID, errMessage string, claimedAt pgtype.Timestamptz) (store.AgentLookAroundConfig, error) {
	tx, err := s.begin(ctx)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	now := s.currentTime()

	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if isStaleSettlement(current, claimedAt) {
		s.logger.Warn("look_around.stale_run_settlement_skipped", "operation", "record_failure", "tenant_id", tenantID, "agent_actor_id", agentActorID, "claimed_at", claimedAt.Time, "current_last_run_at", current.LastRunAt.Time)
		if err := tx.Commit(ctx); err != nil {
			return store.AgentLookAroundConfig{}, err
		}
		return current, nil
	}
	trimmedErr := truncateRunes(strings.TrimSpace(errMessage), 1000)
	failures := current.ConsecutiveFailures + 1
	enabled := current.Enabled
	status := "failed"
	autoDisabledAt := current.AutoDisabledAt
	autoDisabledReason := current.AutoDisabledReason
	nextRun := current.NextRunAt
	if int(failures) >= MaxConsecutiveFailures {
		enabled = false
		status = "auto_disabled"
		autoDisabledAt = pgtype.Timestamptz{Time: now, Valid: true}
		autoDisabledReason = fmt.Sprintf("auto-disabled after %d consecutive sweep failures", failures)
		nextRun = pgtype.Timestamptz{}
	} else if enabled {
		nextRun = pgtype.Timestamptz{Time: ComputeNextRunAt(scheduleSpecFromRow(current), now), Valid: true}
	}

	updated, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      failures,
		AutoDisabledAt:           autoDisabledAt,
		AutoDisabledReason:       autoDisabledReason,
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               status,
		LastError:                trimmedErr,
		LastFingerprint:          current.LastFingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         current.UpdatedByActorID,
	})
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if current.Enabled && !enabled && status == "auto_disabled" {
		s.notifyOwnerAutoDisabled(ctx, AutoDisableNotice{
			TenantID:            tenantID,
			AgentActorID:        agentActorID,
			ConsecutiveFailures: failures,
			Reason:              autoDisabledReason,
			LastError:           trimmedErr,
		})
	}
	return updated, nil
}

// RecordRunOffline records that a Look Around sweep could not execute because
// the Agent's bound Local Computer was offline. It updates last_run_at,
// last_status, last_error, and next_run_at while preserving
// consecutive_failures so transient offline periods do not auto-disable sweeps.
func (s *Service) RecordRunOffline(ctx context.Context, tenantID, agentActorID, errMessage string) (store.AgentLookAroundConfig, error) {
	return s.recordRunOfflineIfOwned(ctx, tenantID, agentActorID, errMessage, pgtype.Timestamptz{})
}

func (s *Service) recordRunOfflineIfOwned(ctx context.Context, tenantID, agentActorID, errMessage string, claimedAt pgtype.Timestamptz) (store.AgentLookAroundConfig, error) {
	tx, err := s.begin(ctx)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	now := s.currentTime()

	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if isStaleSettlement(current, claimedAt) {
		s.logger.Warn("look_around.stale_run_settlement_skipped", "operation", "record_offline", "tenant_id", tenantID, "agent_actor_id", agentActorID, "claimed_at", claimedAt.Time, "current_last_run_at", current.LastRunAt.Time)
		if err := tx.Commit(ctx); err != nil {
			return store.AgentLookAroundConfig{}, err
		}
		return current, nil
	}
	trimmedErr := truncateRunes(strings.TrimSpace(errMessage), 1000)
	if trimmedErr == "" {
		trimmedErr = ErrComputerOffline.Error()
	}
	nextRun := current.NextRunAt
	if current.Enabled {
		nextRun = pgtype.Timestamptz{Time: ComputeNextRunAt(scheduleSpecFromRow(current), now), Valid: true}
	}

	updated, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  current.Enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      current.ConsecutiveFailures,
		AutoDisabledAt:           current.AutoDisabledAt,
		AutoDisabledReason:       current.AutoDisabledReason,
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               "failed",
		LastError:                trimmedErr,
		LastFingerprint:          current.LastFingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         current.UpdatedByActorID,
	})
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	return updated, nil
}

func (s *Service) recordRunSkippedIfOwned(
	ctx context.Context,
	tenantID, agentActorID, status string,
	claimedAt pgtype.Timestamptz,
) (store.AgentLookAroundConfig, error) {
	tx, err := s.begin(ctx)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	now := s.currentTime()

	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if isStaleSettlement(current, claimedAt) {
		s.logger.Warn("look_around.stale_run_settlement_skipped", "operation", "record_skipped", "status", status, "tenant_id", tenantID, "agent_actor_id", agentActorID, "claimed_at", claimedAt.Time, "current_last_run_at", current.LastRunAt.Time)
		if err := tx.Commit(ctx); err != nil {
			return store.AgentLookAroundConfig{}, err
		}
		return current, nil
	}
	nextRun := current.NextRunAt
	if current.Enabled {
		nextRun = pgtype.Timestamptz{Time: ComputeNextRunAt(scheduleSpecFromRow(current), now), Valid: true}
	}
	updated, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  current.Enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      current.ConsecutiveFailures,
		AutoDisabledAt:           current.AutoDisabledAt,
		AutoDisabledReason:       current.AutoDisabledReason,
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               status,
		LastError:                "",
		LastFingerprint:          current.LastFingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         current.UpdatedByActorID,
	})
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	return updated, nil
}

// releaseInterruptedRunIfOwned clears a claimed "running" state when the caller
// context is canceled or hits its deadline before/during dispatch so the Agent
// is never stuck in last_status="running" or penalized with consecutive_failures.
func (s *Service) releaseInterruptedRunIfOwned(
	ctx context.Context,
	tenantID, agentActorID string,
	claimedAt pgtype.Timestamptz,
	restoreNextRun pgtype.Timestamptz,
	restoreStatus, restoreError string,
) (store.AgentLookAroundConfig, error) {
	tx, err := s.begin(ctx)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if current.LastStatus != "running" {
		if err := tx.Commit(ctx); err != nil {
			return store.AgentLookAroundConfig{}, err
		}
		return current, nil
	}
	if isStaleSettlement(current, claimedAt) {
		s.logger.Warn("look_around.stale_run_settlement_skipped", "operation", "release_interrupted", "tenant_id", tenantID, "agent_actor_id", agentActorID, "claimed_at", claimedAt.Time, "current_last_run_at", current.LastRunAt.Time)
		if err := tx.Commit(ctx); err != nil {
			return store.AgentLookAroundConfig{}, err
		}
		return current, nil
	}
	status := restoreStatus
	if status == "" || status == "running" || status == "queued" {
		status = "idle"
	}
	nextRun := current.NextRunAt
	if current.Enabled && restoreNextRun.Valid {
		nextRun = restoreNextRun
	}
	updated, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  current.Enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      current.ConsecutiveFailures,
		AutoDisabledAt:           current.AutoDisabledAt,
		AutoDisabledReason:       current.AutoDisabledReason,
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                current.LastRunAt,
		LastStatus:               status,
		LastError:                restoreError,
		LastFingerprint:          current.LastFingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         current.UpdatedByActorID,
	})
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	return updated, nil
}

func loadSweepPromptContext(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
	now time.Time,
) (SweepFeedbackContext, []string, int, error) {
	activeCount, err := queries.CountActiveAgentSuggestions(ctx, store.CountActiveAgentSuggestionsParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return SweepFeedbackContext{}, nil, 0, err
	}
	feedback, keys, err := loadSweepFeedbackAndDismissedKeys(ctx, queries, tenantID, agentActorID, now)
	if err != nil {
		return SweepFeedbackContext{}, nil, 0, err
	}
	return feedback, keys, int(activeCount), nil
}

func loadDismissedDedupeKeys(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
) ([]string, error) {
	rawKeys, err := queries.ListDismissedAgentSuggestionDedupeKeys(ctx, store.ListDismissedAgentSuggestionDedupeKeysParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		MaxRows:      200,
	})
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{}, len(rawKeys))
	keys := make([]string, 0, len(rawKeys))
	for _, raw := range rawKeys {
		key := strings.TrimSpace(raw)
		if key == "" {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		keys = append(keys, key)
	}
	return keys, nil
}

func authorizeHumanWrite(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, agentActorID string,
) (store.AuthorizeAgentLookAroundWriteRow, error) {
	auth, err := queries.AuthorizeAgentLookAroundWrite(ctx, store.AuthorizeAgentLookAroundWriteParams{
		AgentActorID: agentActorID,
		TenantID:     tenantID,
		AccountID:    accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if _, readErr := queries.AuthorizeAgentLookAroundRead(ctx, store.AuthorizeAgentLookAroundReadParams{
			AgentActorID: agentActorID,
			TenantID:     tenantID,
			AccountID:    accountID,
		}); readErr == nil {
			return store.AuthorizeAgentLookAroundWriteRow{}, ErrForbidden
		}
		return store.AuthorizeAgentLookAroundWriteRow{}, ErrNotFound
	}
	return auth, err
}

func (s *Service) applyConfigUpdateTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, updatedByActorID string,
	req httpapi.AgentLookAroundConfigUpdateRequest,
) (store.AgentLookAroundConfig, error) {
	current, err := loadOrDefaultConfigRowForUpdate(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	enabled := current.Enabled
	cadencePreset := current.CadencePreset
	intervalHours := int(current.IntervalHours)
	weekdaysOnly := current.WeekdaysOnly
	activeStart := int(current.ActiveHoursStart)
	activeEnd := int(current.ActiveHoursEnd)
	timezone := current.Timezone
	maxDuration := int(current.MaxDurationSec)
	maxActive := int(current.MaxActiveSuggestions)
	featuredLimit := int(current.FeaturedSuggestionsLimit)
	failures := current.ConsecutiveFailures
	autoDisabledAt := current.AutoDisabledAt
	autoDisabledReason := current.AutoDisabledReason
	lastStatus := current.LastStatus
	lastFingerprint := current.LastFingerprint
	prevRepos := decodeStringSlice(current.ScopeReposJson)
	prevChannels := decodeStringSlice(current.ScopeChannelsJson)
	repos := prevRepos
	channels := prevChannels
	focusPrompt := current.FocusPrompt

	if req.CadencePreset != nil {
		preset := string(*req.CadencePreset)
		switch preset {
		case "weekdays_4h":
			cadencePreset = preset
			intervalHours = DefaultIntervalHours
			weekdaysOnly = true
		case "daily":
			cadencePreset = preset
			intervalHours = 24
		case "custom_hours":
			cadencePreset = preset
		default:
			return store.AgentLookAroundConfig{}, fmt.Errorf("%w: unsupported cadence_preset %q", ErrInvalid, preset)
		}
	}
	if req.IntervalHours != nil {
		if *req.IntervalHours < 1 || *req.IntervalHours > 168 {
			return store.AgentLookAroundConfig{}, fmt.Errorf("%w: interval_hours must be between 1 and 168", ErrInvalid)
		}
		intervalHours = *req.IntervalHours
	}
	if req.WeekdaysOnly != nil {
		weekdaysOnly = *req.WeekdaysOnly
	}
	if req.ActiveHoursStart != nil {
		activeStart = *req.ActiveHoursStart
	}
	if req.ActiveHoursEnd != nil {
		activeEnd = *req.ActiveHoursEnd
	}
	if activeStart < 0 || activeStart > 23 || activeEnd < 1 || activeEnd > 24 || activeEnd <= activeStart {
		return store.AgentLookAroundConfig{}, fmt.Errorf("%w: active_hours_end must be greater than active_hours_start within 0..24", ErrInvalid)
	}
	if req.Timezone != nil {
		tz, _, tzErr := ValidateTimezone(*req.Timezone)
		if tzErr != nil {
			return store.AgentLookAroundConfig{}, tzErr
		}
		timezone = tz
	}
	now := s.currentTime()
	if lastStatus == "running" && isRunningLeaseExpired(current, now) {
		s.logger.Warn("look_around.stale_running_lease_reclaimed", "tenant_id", tenantID, "agent_actor_id", agentActorID, "stale_last_run_at", current.LastRunAt.Time)
		lastStatus = "idle"
	}
	if req.MaxDurationSec != nil {
		if *req.MaxDurationSec < MinMaxDurationSec || *req.MaxDurationSec > MaxMaxDurationSec {
			return store.AgentLookAroundConfig{}, fmt.Errorf("%w: max_duration_sec must be between %d and %d", ErrInvalid, MinMaxDurationSec, MaxMaxDurationSec)
		}
		maxDuration = *req.MaxDurationSec
	}
	if req.MaxActiveSuggestions != nil {
		if *req.MaxActiveSuggestions < 1 || *req.MaxActiveSuggestions > 20 {
			return store.AgentLookAroundConfig{}, fmt.Errorf("%w: max_active_suggestions must be between 1 and 20", ErrInvalid)
		}
		maxActive = *req.MaxActiveSuggestions
	}
	if req.FeaturedSuggestionsLimit != nil {
		if *req.FeaturedSuggestionsLimit < 1 || *req.FeaturedSuggestionsLimit > 10 {
			return store.AgentLookAroundConfig{}, fmt.Errorf("%w: featured_suggestions_limit must be between 1 and 10", ErrInvalid)
		}
		featuredLimit = *req.FeaturedSuggestionsLimit
	}
	if featuredLimit > maxActive {
		featuredLimit = maxActive
	}
	if req.ScopeRepos != nil {
		validatedRepos, scopeErr := ValidateScopeList(*req.ScopeRepos, "scope_repos")
		if scopeErr != nil {
			return store.AgentLookAroundConfig{}, scopeErr
		}
		repos = validatedRepos
	}
	if req.ScopeChannels != nil {
		validatedChannels, scopeErr := ValidateScopeList(*req.ScopeChannels, "scope_channels")
		if scopeErr != nil {
			return store.AgentLookAroundConfig{}, scopeErr
		}
		channels = validatedChannels
	}
	if req.ClearFocusPrompt != nil && *req.ClearFocusPrompt {
		focusPrompt = pgtype.Text{}
	} else if req.FocusPrompt != nil {
		validatedFocus, focusErr := ValidateFocusPrompt(*req.FocusPrompt)
		if focusErr != nil {
			return store.AgentLookAroundConfig{}, focusErr
		}
		if validatedFocus == "" {
			focusPrompt = pgtype.Text{}
		} else {
			focusPrompt = pgtype.Text{String: validatedFocus, Valid: true}
		}
	}
	if !slices.Equal(prevRepos, repos) || !slices.Equal(prevChannels, channels) || focusPrompt != current.FocusPrompt {
		lastFingerprint = ""
	}
	if req.Enabled != nil {
		enabled = *req.Enabled
		if enabled {
			failures = 0
			autoDisabledAt = pgtype.Timestamptz{}
			autoDisabledReason = ""
			if lastStatus == "auto_disabled" {
				lastStatus = "idle"
				lastFingerprint = ""
			}
		}
	}

	var nextRun pgtype.Timestamptz
	if enabled {
		spec := ScheduleSpec{
			CadencePreset:    cadencePreset,
			IntervalHours:    intervalHours,
			WeekdaysOnly:     weekdaysOnly,
			ActiveHoursStart: activeStart,
			ActiveHoursEnd:   activeEnd,
			Timezone:         timezone,
		}
		nextRun = pgtype.Timestamptz{Time: ComputeNextRunAt(spec, now), Valid: true}
	}

	reposJSON, err := json.Marshal(repos)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}
	channelsJSON, err := json.Marshal(channels)
	if err != nil {
		return store.AgentLookAroundConfig{}, err
	}

	return queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  enabled,
		CadencePreset:            cadencePreset,
		IntervalHours:            int32(intervalHours),
		WeekdaysOnly:             weekdaysOnly,
		ActiveHoursStart:         int32(activeStart),
		ActiveHoursEnd:           int32(activeEnd),
		Timezone:                 timezone,
		MaxDurationSec:           int32(maxDuration),
		MaxActiveSuggestions:     int32(maxActive),
		FeaturedSuggestionsLimit: int32(featuredLimit),
		ConsecutiveFailures:      failures,
		AutoDisabledAt:           autoDisabledAt,
		AutoDisabledReason:       autoDisabledReason,
		ScopeReposJson:           reposJSON,
		ScopeChannelsJson:        channelsJSON,
		NextRunAt:                nextRun,
		LastRunAt:                current.LastRunAt,
		LastStatus:               lastStatus,
		LastError:                current.LastError,
		LastFingerprint:          lastFingerprint,
		FocusPrompt:              focusPrompt,
		UpdatedByActorID:         pgtype.Text{String: updatedByActorID, Valid: updatedByActorID != ""},
	})
}

func (s *Service) listSuggestionsForAgentID(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, statusFilter string,
) (httpapi.AgentLookAroundSuggestionListResponse, error) {
	if err := queries.WakeExpiredSnoozedAgentSuggestionsForAgent(ctx, store.WakeExpiredSnoozedAgentSuggestionsForAgentParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		Now:          pgtype.Timestamptz{Time: s.currentTime(), Valid: true},
	}); err != nil {
		return httpapi.AgentLookAroundSuggestionListResponse{}, err
	}

	maxActive := DefaultMaxActiveSuggestions
	featuredLimit := DefaultFeaturedSuggestionsLimit
	if cfg, err := queries.GetAgentLookAroundConfig(ctx, store.GetAgentLookAroundConfigParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	}); err == nil {
		maxActive = int(cfg.MaxActiveSuggestions)
		featuredLimit = int(cfg.FeaturedSuggestionsLimit)
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentLookAroundSuggestionListResponse{}, err
	}

	var rows []store.AgentSuggestion
	var err error
	if statusFilter != "" {
		rows, err = queries.ListAgentSuggestionsByStatus(ctx, store.ListAgentSuggestionsByStatusParams{
			TenantID:     tenantID,
			AgentActorID: agentActorID,
			Status:       statusFilter,
			MaxRows:      50,
		})
	} else {
		rows, err = queries.ListAgentSuggestions(ctx, store.ListAgentSuggestionsParams{
			TenantID:     tenantID,
			AgentActorID: agentActorID,
			MaxRows:      50,
		})
	}
	if err != nil {
		return httpapi.AgentLookAroundSuggestionListResponse{}, err
	}
	activeCount, err := queries.CountActiveAgentSuggestions(ctx, store.CountActiveAgentSuggestionsParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return httpapi.AgentLookAroundSuggestionListResponse{}, err
	}

	items := make([]httpapi.AgentLookAroundSuggestion, 0, len(rows))
	for _, row := range rows {
		items = append(items, projectPublicSuggestion(row))
	}
	return httpapi.AgentLookAroundSuggestionListResponse{
		Items:                    items,
		ActiveCount:              int(activeCount),
		MaxActiveSuggestions:     maxActive,
		FeaturedSuggestionsLimit: featuredLimit,
	}, nil
}

type nonOwnerExternalLinkFinder interface {
	FindActiveNonOwnerExternalLinkForContext(ctx context.Context, arg store.FindActiveNonOwnerExternalLinkForContextParams) (store.FindActiveNonOwnerExternalLinkForContextRow, error)
}

func rejectExternalNonOwnerLookAroundInTx(ctx context.Context, finder nonOwnerExternalLinkFinder, auth agentauth.Authorization) error {
	if auth.ExternalAttribution.ExternalNonOwner {
		return fmt.Errorf("%w: Look Around changes are forbidden in an external non-Owner context", ErrForbidden)
	}
	if auth.TenantID == "" || auth.AgentActorID == "" || (auth.RoomID == "" && auth.ParticipantTaskID == "") {
		return nil
	}
	_, err := finder.FindActiveNonOwnerExternalLinkForContext(ctx, store.FindActiveNonOwnerExternalLinkForContextParams{
		TenantID:     auth.TenantID,
		AgentActorID: auth.AgentActorID,
		TaskID:       auth.ParticipantTaskID,
		RoomID:       auth.RoomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return fmt.Errorf("%w: Look Around mutations are forbidden in an externally triggered non-owner context", ErrForbidden)
}

func resolveSnoozeUntil(now time.Time, req httpapi.AgentLookAroundSuggestionSnoozeRequest) (time.Time, error) {
	if req.SnoozedUntil != nil {
		target := req.SnoozedUntil.UTC()
		if !target.After(now) {
			return time.Time{}, fmt.Errorf("%w: snoozed_until must be in the future", ErrInvalid)
		}
		if target.After(now.Add(30 * 24 * time.Hour)) {
			return time.Time{}, fmt.Errorf("%w: snoozed_until cannot exceed 30 days", ErrInvalid)
		}
		return target, nil
	}
	hours := DefaultSnoozeDurationHours
	if req.DurationHours != nil {
		if *req.DurationHours < 1 || *req.DurationHours > 720 {
			return time.Time{}, fmt.Errorf("%w: duration_hours must be between 1 and 720", ErrInvalid)
		}
		hours = *req.DurationHours
	}
	return now.Add(time.Duration(hours) * time.Hour), nil
}

func normalizeSuggestionStatusFilter(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	switch trimmed {
	case "", "all":
		return "", nil
	case "open", "promoted", "dismissed", "snoozed":
		return trimmed, nil
	default:
		return "", fmt.Errorf("%w: invalid status filter %q", ErrInvalid, raw)
	}
}

func loadOrDefaultConfigRowForUpdate(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
) (store.AgentLookAroundConfig, error) {
	row, err := queries.GetAgentLookAroundConfigForUpdate(ctx, store.GetAgentLookAroundConfigForUpdateParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err == nil {
		return row, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return store.AgentLookAroundConfig{}, err
	}
	return store.AgentLookAroundConfig{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  false,
		CadencePreset:            DefaultCadencePreset,
		IntervalHours:            DefaultIntervalHours,
		WeekdaysOnly:             true,
		ActiveHoursStart:         DefaultActiveHoursStart,
		ActiveHoursEnd:           DefaultActiveHoursEnd,
		Timezone:                 DefaultTimezone,
		MaxDurationSec:           DefaultMaxDurationSec,
		MaxActiveSuggestions:     DefaultMaxActiveSuggestions,
		FeaturedSuggestionsLimit: DefaultFeaturedSuggestionsLimit,
		ConsecutiveFailures:      0,
		ScopeReposJson:           []byte("[]"),
		ScopeChannelsJson:        []byte("[]"),
		LastStatus:               "idle",
	}, nil
}

func buildPromotedWorkItemDescription(suggestion store.AgentSuggestion) string {
	var parts []string
	parts = append(parts, strings.TrimSpace(suggestion.Summary))
	if r := strings.TrimSpace(suggestion.Rationale); r != "" {
		parts = append(parts, "Rationale:\n"+r)
	}
	if suggestion.SourceUrl.Valid && strings.TrimSpace(suggestion.SourceUrl.String) != "" {
		parts = append(parts, "Source: "+strings.TrimSpace(suggestion.SourceUrl.String))
	}
	return strings.Join(parts, "\n\n")
}

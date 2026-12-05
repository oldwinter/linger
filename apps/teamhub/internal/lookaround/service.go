package lookaround

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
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
	DismissedDedupeKeys  []string
	TriggeredByActorID   string
	Manual               bool
}

// SweepRunner executes or dispatches one read-only Look Around sweep.
type SweepRunner func(ctx context.Context, req SweepDispatchRequest) error

const recordRunStatusTimeout = 5 * time.Second

// Service manages per-Agent Look Around sweep configurations, scheduler hooks,
// and the Suggestions Queue.
type Service struct {
	pool      *pgxpool.Pool
	workItems WorkItemTxCreator
	mu        sync.RWMutex
	runner    SweepRunner
	logger    *slog.Logger
	now       func() time.Time
}

// New constructs a Look Around Service backed by PostgreSQL.
func New(pool *pgxpool.Pool, workItems WorkItemTxCreator, runner SweepRunner, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:      pool,
		workItems: workItems,
		runner:    runner,
		logger:    logger,
		now:       func() time.Time { return time.Now().UTC() },
	}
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
	tx, err := s.pool.Begin(ctx)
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
	tx, err := s.pool.Begin(ctx)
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
		return httpapi.AgentLookAroundRunResponse{}, fmt.Errorf("%w: a Look Around sweep is already running", ErrConflict)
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
		UpdatedByActorID:         pgtype.Text{String: auth.CallerActorID, Valid: true},
	})
	if err != nil {
		return httpapi.AgentLookAroundRunResponse{}, err
	}
	dismissedKeys, activeCount, err := loadSweepPromptContext(ctx, queries, tenantID, auth.ActorID)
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
		DismissedDedupeKeys:  dismissedKeys,
		TriggeredByActorID:   auth.CallerActorID,
		Manual:               true,
	}

	finalRow := saved
	if runner != nil {
		runErr := runner(ctx, dispatchReq)
		recCtx, cancel := recordStatusContext(ctx)
		defer cancel()
		if runErr != nil {
			switch {
			case errors.Is(runErr, ErrComputerOffline):
				s.logger.Info("look_around.computer_offline", "tenant_id", tenantID, "agent_actor_id", auth.ActorID, "run_id", runID, "error", runErr)
				if rec, err := s.RecordRunOffline(recCtx, tenantID, auth.ActorID, runErr.Error()); err == nil {
					finalRow = rec
				}
			case errors.Is(ctx.Err(), context.Canceled):
				if rec, err := s.releaseInterruptedRun(recCtx, tenantID, auth.ActorID, prevNextRun, prevStatus, prevError); err == nil {
					finalRow = rec
				}
			default:
				if rec, err := s.RecordRunFailure(recCtx, tenantID, auth.ActorID, runErr.Error()); err == nil {
					finalRow = rec
				}
			}
		} else {
			if rec, err := s.RecordRunSuccess(recCtx, tenantID, auth.ActorID); err == nil {
				finalRow = rec
			}
		}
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
	tx, err := s.pool.Begin(ctx)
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
	tx, err := s.pool.Begin(ctx)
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
		return api.AgentLookAroundRunResponse{}, fmt.Errorf("%w: a Look Around sweep is already running", ErrConflict)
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
		UpdatedByActorID:         pgtype.Text{String: auth.AgentActorID, Valid: true},
	})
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
		ScopeRepos:           decodeStringSlice(saved.ScopeReposJson),
		ScopeChannels:        decodeStringSlice(saved.ScopeChannelsJson),
		TriggeredByActorID:   auth.AgentActorID,
		Manual:               true,
	}

	finalRow := saved
	if runner != nil {
		runErr := runner(ctx, dispatchReq)
		recCtx, cancel := recordStatusContext(ctx)
		defer cancel()
		if runErr != nil {
			switch {
			case errors.Is(runErr, ErrComputerOffline):
				s.logger.Info("look_around.computer_offline", "tenant_id", auth.TenantID, "agent_actor_id", agentActorID, "run_id", runID, "error", runErr)
				if rec, err := s.RecordRunOffline(recCtx, auth.TenantID, agentActorID, runErr.Error()); err == nil {
					finalRow = rec
				}
			case errors.Is(ctx.Err(), context.Canceled):
				if rec, err := s.releaseInterruptedRun(recCtx, auth.TenantID, agentActorID, prevNextRun, prevStatus, prevError); err == nil {
					finalRow = rec
				}
			default:
				if rec, err := s.RecordRunFailure(recCtx, auth.TenantID, agentActorID, runErr.Error()); err == nil {
					finalRow = rec
				}
			}
		} else {
			if rec, err := s.RecordRunSuccess(recCtx, auth.TenantID, agentActorID); err == nil {
				finalRow = rec
			}
		}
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

	tx, err := s.pool.Begin(ctx)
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

// ProcessDueSweeps wakes expired snoozed suggestions and dispatches due Look
// Around sweeps while respecting consecutive-failure auto-disable and active queue caps.
func (s *Service) ProcessDueSweeps(ctx context.Context) (int, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	now := s.currentTime()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.WakeExpiredSnoozedAgentSuggestions(ctx, pgtype.Timestamptz{Time: now, Valid: true}); err != nil {
		return 0, err
	}
	dueRows, err := queries.ListDueAgentLookAroundConfigs(ctx, store.ListDueAgentLookAroundConfigsParams{
		Now:     pgtype.Timestamptz{Time: now, Valid: true},
		MaxRows: 25,
	})
	if err != nil {
		return 0, err
	}

	type claimedSweep struct {
		req         SweepDispatchRequest
		prevNextRun pgtype.Timestamptz
		prevStatus  string
		prevError   string
	}
	runner := s.getRunner()
	var claimed []claimedSweep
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
				UpdatedByActorID:         row.UpdatedByActorID,
			}); err != nil {
				return 0, err
			}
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
			LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
			LastStatus:               status,
			LastError:                "",
			UpdatedByActorID:         row.UpdatedByActorID,
		}); err != nil {
			return 0, err
		}
		dismissedKeys, err := loadDismissedDedupeKeys(ctx, queries, row.TenantID, row.AgentActorID)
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
				DismissedDedupeKeys:  dismissedKeys,
			},
			prevNextRun: row.NextRunAt,
			prevStatus:  row.LastStatus,
			prevError:   row.LastError,
		})
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}

	releaseRemaining := func(items []claimedSweep) {
		if len(items) == 0 {
			return
		}
		recCtx, cancel := recordStatusContext(ctx)
		defer cancel()
		for _, item := range items {
			if _, err := s.releaseInterruptedRun(recCtx, item.req.TenantID, item.req.AgentActorID, item.prevNextRun, item.prevStatus, item.prevError); err != nil {
				s.logger.Warn("look_around.release_interrupted_failed", "agent_actor_id", item.req.AgentActorID, "error", err)
			}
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
			runErr := runner(ctx, req)
			dispatched++
			recCtx, cancel := recordStatusContext(ctx)
			if runErr != nil {
				switch {
				case errors.Is(runErr, ErrComputerOffline):
					s.logger.Info("look_around.computer_offline", "tenant_id", req.TenantID, "agent_actor_id", req.AgentActorID, "run_id", req.RunID, "error", runErr)
					if _, err := s.RecordRunOffline(recCtx, req.TenantID, req.AgentActorID, runErr.Error()); err != nil {
						s.logger.Warn("look_around.record_offline_failed", "agent_actor_id", req.AgentActorID, "error", err)
					}
				case errors.Is(ctx.Err(), context.Canceled):
					if _, err := s.releaseInterruptedRun(recCtx, req.TenantID, req.AgentActorID, item.prevNextRun, item.prevStatus, item.prevError); err != nil {
						s.logger.Warn("look_around.release_interrupted_failed", "agent_actor_id", req.AgentActorID, "error", err)
					}
					cancel()
					releaseRemaining(claimed[i+1:])
					return dispatched, ctx.Err()
				default:
					if _, err := s.RecordRunFailure(recCtx, req.TenantID, req.AgentActorID, runErr.Error()); err != nil {
						s.logger.Warn("look_around.record_failure_failed", "agent_actor_id", req.AgentActorID, "error", err)
					}
				}
			} else if _, err := s.RecordRunSuccess(recCtx, req.TenantID, req.AgentActorID); err != nil {
				s.logger.Warn("look_around.record_success_failed", "agent_actor_id", req.AgentActorID, "error", err)
			}
			cancel()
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
	tx, err := s.pool.Begin(ctx)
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
		ConsecutiveFailures:      0,
		AutoDisabledAt:           pgtype.Timestamptz{},
		AutoDisabledReason:       "",
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                pgtype.Timestamptz{Time: now, Valid: true},
		LastStatus:               "succeeded",
		LastError:                "",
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
	tx, err := s.pool.Begin(ctx)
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

// RecordRunOffline records that a Look Around sweep could not execute because
// the Agent's bound Local Computer was offline. It updates last_run_at,
// last_status, last_error, and next_run_at while preserving
// consecutive_failures so transient offline periods do not auto-disable sweeps.
func (s *Service) RecordRunOffline(ctx context.Context, tenantID, agentActorID, errMessage string) (store.AgentLookAroundConfig, error) {
	tx, err := s.pool.Begin(ctx)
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

// releaseInterruptedRun clears a claimed "running" state when the caller
// context is canceled before or during dispatch so the Agent is never stuck in
// last_status="running" across restarts or cancellations.
func (s *Service) releaseInterruptedRun(
	ctx context.Context,
	tenantID, agentActorID string,
	restoreNextRun pgtype.Timestamptz,
	restoreStatus, restoreError string,
) (store.AgentLookAroundConfig, error) {
	tx, err := s.pool.Begin(ctx)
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
	status := restoreStatus
	if status == "" || status == "running" {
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
) ([]string, int, error) {
	activeCount, err := queries.CountActiveAgentSuggestions(ctx, store.CountActiveAgentSuggestionsParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return nil, 0, err
	}
	keys, err := loadDismissedDedupeKeys(ctx, queries, tenantID, agentActorID)
	if err != nil {
		return nil, 0, err
	}
	return keys, int(activeCount), nil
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
	repos := decodeStringSlice(current.ScopeReposJson)
	channels := decodeStringSlice(current.ScopeChannelsJson)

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
	if req.MaxDurationSec != nil {
		if *req.MaxDurationSec < 60 || *req.MaxDurationSec > 1800 {
			return store.AgentLookAroundConfig{}, fmt.Errorf("%w: max_duration_sec must be between 60 and 1800", ErrInvalid)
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
	if req.Enabled != nil {
		enabled = *req.Enabled
		if enabled {
			failures = 0
			autoDisabledAt = pgtype.Timestamptz{}
			autoDisabledReason = ""
			if lastStatus == "auto_disabled" {
				lastStatus = "idle"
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
		nextRun = pgtype.Timestamptz{Time: ComputeNextRunAt(spec, s.currentTime()), Valid: true}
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

type normalizedSuggestion struct {
	Title     string
	Summary   string
	Rationale string
	Category  string
	Priority  string
	DedupeKey string
	SourceURL string
}

func normalizeSuggestionCreate(req api.AgentLookAroundSuggestionCreateRequest) (normalizedSuggestion, error) {
	title := strings.TrimSpace(req.Title)
	summary := strings.TrimSpace(req.Summary)
	if title == "" || utf8.RuneCountInString(title) > 200 || hasControlChar(title, false) {
		return normalizedSuggestion{}, fmt.Errorf("%w: title must be 1-200 characters without control characters", ErrInvalid)
	}
	if summary == "" || utf8.RuneCountInString(summary) > 2000 || hasControlChar(summary, true) {
		return normalizedSuggestion{}, fmt.Errorf("%w: summary must be 1-2000 characters", ErrInvalid)
	}
	rationale := ""
	if req.Rationale != nil {
		rationale = strings.TrimSpace(*req.Rationale)
		if utf8.RuneCountInString(rationale) > 4000 || hasControlChar(rationale, true) {
			return normalizedSuggestion{}, fmt.Errorf("%w: rationale must be at most 4000 characters", ErrInvalid)
		}
	}
	category := "general"
	if req.Category != nil && strings.TrimSpace(string(*req.Category)) != "" {
		category = strings.TrimSpace(string(*req.Category))
		switch category {
		case "pr_review", "ci_failure", "issue_triage", "stale_branch", "code_health", "channel_followup", "general":
		default:
			return normalizedSuggestion{}, fmt.Errorf("%w: unsupported category %q", ErrInvalid, category)
		}
	}
	priority := "medium"
	if req.Priority != nil && strings.TrimSpace(string(*req.Priority)) != "" {
		priority = strings.TrimSpace(string(*req.Priority))
		switch priority {
		case "low", "medium", "high", "urgent":
		default:
			return normalizedSuggestion{}, fmt.Errorf("%w: unsupported priority %q", ErrInvalid, priority)
		}
	}
	sourceURL := ""
	if req.SourceUrl != nil {
		validatedURL, err := ValidateSourceURL(*req.SourceUrl)
		if err != nil {
			return normalizedSuggestion{}, err
		}
		sourceURL = validatedURL
	}
	rawDedupe := ""
	if req.DedupeKey != nil {
		validatedDedupe, dedupeErr := ValidateDedupeKey(*req.DedupeKey)
		if dedupeErr != nil {
			return normalizedSuggestion{}, dedupeErr
		}
		rawDedupe = validatedDedupe
	}
	return normalizedSuggestion{
		Title:     title,
		Summary:   summary,
		Rationale: rationale,
		Category:  category,
		Priority:  priority,
		DedupeKey: DeriveDedupeKey(rawDedupe, title, sourceURL),
		SourceURL: sourceURL,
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

func scheduleSpecFromRow(row store.AgentLookAroundConfig) ScheduleSpec {
	return ScheduleSpec{
		CadencePreset:    row.CadencePreset,
		IntervalHours:    int(row.IntervalHours),
		WeekdaysOnly:     row.WeekdaysOnly,
		ActiveHoursStart: int(row.ActiveHoursStart),
		ActiveHoursEnd:   int(row.ActiveHoursEnd),
		Timezone:         row.Timezone,
	}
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

func externalLinkKindForCategory(category string) string {
	switch category {
	case "pr_review":
		return "pr"
	case "issue_triage":
		return "issue"
	default:
		return "url"
	}
}

func defaultPublicConfig(agentActorID string) httpapi.AgentLookAroundConfig {
	return httpapi.AgentLookAroundConfig{
		AgentActorId:             agentActorID,
		Enabled:                  false,
		CadencePreset:            httpapi.LookAroundCadencePreset(DefaultCadencePreset),
		IntervalHours:            DefaultIntervalHours,
		WeekdaysOnly:             true,
		ActiveHoursStart:         DefaultActiveHoursStart,
		ActiveHoursEnd:           DefaultActiveHoursEnd,
		Timezone:                 DefaultTimezone,
		MaxDurationSec:           DefaultMaxDurationSec,
		MaxActiveSuggestions:     DefaultMaxActiveSuggestions,
		FeaturedSuggestionsLimit: DefaultFeaturedSuggestionsLimit,
		ConsecutiveFailures:      0,
		ScopeRepos:               []string{},
		ScopeChannels:            []string{},
		PolicyMode:               httpapi.AgentLookAroundConfigPolicyMode(PolicyModeReadOnlySweep),
		LastStatus:               httpapi.LookAroundLastStatusIdle,
	}
}

func projectPublicConfig(row store.AgentLookAroundConfig) httpapi.AgentLookAroundConfig {
	out := httpapi.AgentLookAroundConfig{
		AgentActorId:             row.AgentActorID,
		Enabled:                  row.Enabled,
		CadencePreset:            httpapi.LookAroundCadencePreset(row.CadencePreset),
		IntervalHours:            int(row.IntervalHours),
		WeekdaysOnly:             row.WeekdaysOnly,
		ActiveHoursStart:         int(row.ActiveHoursStart),
		ActiveHoursEnd:           int(row.ActiveHoursEnd),
		Timezone:                 row.Timezone,
		MaxDurationSec:           int(row.MaxDurationSec),
		MaxActiveSuggestions:     int(row.MaxActiveSuggestions),
		FeaturedSuggestionsLimit: int(row.FeaturedSuggestionsLimit),
		ConsecutiveFailures:      int(row.ConsecutiveFailures),
		ScopeRepos:               decodeStringSlice(row.ScopeReposJson),
		ScopeChannels:            decodeStringSlice(row.ScopeChannelsJson),
		PolicyMode:               httpapi.AgentLookAroundConfigPolicyMode(PolicyModeReadOnlySweep),
		LastStatus:               httpapi.LookAroundLastStatus(row.LastStatus),
	}
	if row.AutoDisabledAt.Valid {
		ts := row.AutoDisabledAt.Time.UTC()
		out.AutoDisabledAt = &ts
	}
	if row.AutoDisabledReason != "" {
		reason := row.AutoDisabledReason
		out.AutoDisabledReason = &reason
	}
	if row.NextRunAt.Valid {
		ts := row.NextRunAt.Time.UTC()
		out.NextRunAt = &ts
	}
	if row.LastRunAt.Valid {
		ts := row.LastRunAt.Time.UTC()
		out.LastRunAt = &ts
	}
	if row.LastError != "" {
		errText := row.LastError
		out.LastError = &errText
	}
	if row.CreatedAt.Valid {
		ts := row.CreatedAt.Time.UTC()
		out.CreatedAt = &ts
	}
	if row.UpdatedAt.Valid {
		ts := row.UpdatedAt.Time.UTC()
		out.UpdatedAt = &ts
	}
	return out
}

func projectPublicSuggestion(row store.AgentSuggestion) httpapi.AgentLookAroundSuggestion {
	out := httpapi.AgentLookAroundSuggestion{
		Id:           row.ID,
		AgentActorId: row.AgentActorID,
		Title:        row.Title,
		Summary:      row.Summary,
		Rationale:    row.Rationale,
		Category:     httpapi.LookAroundSuggestionCategory(row.Category),
		Priority:     httpapi.LookAroundSuggestionPriority(row.Priority),
		DedupeKey:    row.DedupeKey,
		Status:       httpapi.LookAroundSuggestionStatus(row.Status),
		CreatedAt:    row.CreatedAt.Time.UTC(),
		UpdatedAt:    row.UpdatedAt.Time.UTC(),
	}
	if row.SourceUrl.Valid && row.SourceUrl.String != "" {
		u := row.SourceUrl.String
		out.SourceUrl = &u
	}
	if row.SnoozedUntil.Valid {
		ts := row.SnoozedUntil.Time.UTC()
		out.SnoozedUntil = &ts
	}
	if row.PromotedWorkItemID.Valid && row.PromotedWorkItemID.String != "" {
		id := row.PromotedWorkItemID.String
		out.PromotedWorkItemId = &id
	}
	return out
}

func projectAgentConfigFromPublic(cfg httpapi.AgentLookAroundConfig) api.AgentLookAroundConfig {
	return api.AgentLookAroundConfig{
		AgentActorId:             cfg.AgentActorId,
		Enabled:                  cfg.Enabled,
		CadencePreset:            api.LookAroundCadencePreset(cfg.CadencePreset),
		IntervalHours:            cfg.IntervalHours,
		WeekdaysOnly:             cfg.WeekdaysOnly,
		ActiveHoursStart:         cfg.ActiveHoursStart,
		ActiveHoursEnd:           cfg.ActiveHoursEnd,
		Timezone:                 cfg.Timezone,
		MaxDurationSec:           cfg.MaxDurationSec,
		MaxActiveSuggestions:     cfg.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: cfg.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      cfg.ConsecutiveFailures,
		AutoDisabledAt:           cfg.AutoDisabledAt,
		AutoDisabledReason:       cfg.AutoDisabledReason,
		ScopeRepos:               cfg.ScopeRepos,
		ScopeChannels:            cfg.ScopeChannels,
		PolicyMode:               api.AgentLookAroundConfigPolicyMode(cfg.PolicyMode),
		NextRunAt:                cfg.NextRunAt,
		LastRunAt:                cfg.LastRunAt,
		LastStatus:               api.LookAroundLastStatus(cfg.LastStatus),
		LastError:                cfg.LastError,
		CreatedAt:                cfg.CreatedAt,
		UpdatedAt:                cfg.UpdatedAt,
	}
}

func projectAgentSuggestionFromPublic(s httpapi.AgentLookAroundSuggestion) api.AgentLookAroundSuggestion {
	return api.AgentLookAroundSuggestion{
		Id:                 s.Id,
		AgentActorId:       s.AgentActorId,
		Title:              s.Title,
		Summary:            s.Summary,
		Rationale:          s.Rationale,
		Category:           api.LookAroundSuggestionCategory(s.Category),
		Priority:           api.LookAroundSuggestionPriority(s.Priority),
		DedupeKey:          s.DedupeKey,
		SourceUrl:          s.SourceUrl,
		Status:             api.LookAroundSuggestionStatus(s.Status),
		SnoozedUntil:       s.SnoozedUntil,
		PromotedWorkItemId: s.PromotedWorkItemId,
		CreatedAt:          s.CreatedAt,
		UpdatedAt:          s.UpdatedAt,
	}
}

func projectAgentSuggestionListFromPublic(list httpapi.AgentLookAroundSuggestionListResponse) api.AgentLookAroundSuggestionListResponse {
	items := make([]api.AgentLookAroundSuggestion, 0, len(list.Items))
	for _, item := range list.Items {
		items = append(items, projectAgentSuggestionFromPublic(item))
	}
	return api.AgentLookAroundSuggestionListResponse{
		Items:                    items,
		ActiveCount:              list.ActiveCount,
		MaxActiveSuggestions:     list.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: list.FeaturedSuggestionsLimit,
	}
}

func convertAgentConfigUpdateRequest(req api.AgentLookAroundConfigUpdateRequest) httpapi.AgentLookAroundConfigUpdateRequest {
	var preset *httpapi.LookAroundCadencePreset
	if req.CadencePreset != nil {
		value := httpapi.LookAroundCadencePreset(*req.CadencePreset)
		preset = &value
	}
	return httpapi.AgentLookAroundConfigUpdateRequest{
		Enabled:                  req.Enabled,
		CadencePreset:            preset,
		IntervalHours:            req.IntervalHours,
		WeekdaysOnly:             req.WeekdaysOnly,
		ActiveHoursStart:         req.ActiveHoursStart,
		ActiveHoursEnd:           req.ActiveHoursEnd,
		Timezone:                 req.Timezone,
		MaxDurationSec:           req.MaxDurationSec,
		MaxActiveSuggestions:     req.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: req.FeaturedSuggestionsLimit,
		ScopeRepos:               req.ScopeRepos,
		ScopeChannels:            req.ScopeChannels,
	}
}

func decodeStringSlice(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func optionalText(value string) pgtype.Text {
	if strings.TrimSpace(value) == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: value, Valid: true}
}

func truncateRunes(value string, maxRunes int) string {
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	return string([]rune(value)[:maxRunes])
}

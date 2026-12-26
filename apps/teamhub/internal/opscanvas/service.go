package opscanvas

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
)

// Config configures the OpsCanvas Service dependencies.
type Config struct {
	Pool           *pgxpool.Pool
	NeedsYou       *needsyouinbox.Service
	Reader         Reader
	DataRoot       string
	WakeCallback   WakeCallback
	WakeClaimTTL   time.Duration
	EventPublisher EventPublisher
	Logger         *slog.Logger
	Now            func() time.Time
}

// Service coordinates Agent Operations Canvas topology snapshots, honest
// concurrent occupancy conflict detection, idempotent DAG queue-after rules,
// tenant-isolated 0600 local layout persistence, and redacted JSON Canvas 1.0
// exports.
type Service struct {
	reader    Reader
	store     *sidecarStore
	queue     *queueAfterEngine
	publisher EventPublisher
	logger    *slog.Logger
	now       func() time.Time
}

// New constructs an OpsCanvas Service from cfg.
func New(cfg Config) *Service {
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	reader := cfg.Reader
	if reader == nil {
		reader = newPostgresReader(cfg.Pool, cfg.NeedsYou, logger)
	}
	store := newSidecarStore(cfg.DataRoot)
	queue := newQueueAfterEngine(store, cfg.WakeCallback, cfg.EventPublisher, logger, cfg.WakeClaimTTL, nowFn)
	return &Service{
		reader:    reader,
		store:     store,
		queue:     queue,
		publisher: cfg.EventPublisher,
		logger:    logger,
		now:       nowFn,
	}
}

// SetWakeCallback registers or replaces the callback invoked when a queue-after
// predecessor transitions into terminal done state.
func (s *Service) SetWakeCallback(cb WakeCallback) {
	if s == nil || s.queue == nil {
		return
	}
	s.queue.SetWakeCallback(cb)
}

// HasWakeCallback reports whether a WakeCallback is currently configured.
func (s *Service) HasWakeCallback() bool {
	if s == nil || s.queue == nil {
		return false
	}
	return s.queue.HasWakeCallback()
}

// GetSnapshot loads authorized live tenant state, overlays the caller's
// account-scoped queue-after rules and persisted layout, detects honest active
// conflicts, and returns the unified redacted Snapshot.
func (s *Service) GetSnapshot(ctx context.Context, scope Scope) (Snapshot, error) {
	if s == nil || s.reader == nil || s.store == nil || s.queue == nil {
		return Snapshot{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return Snapshot{}, err
	}
	now := s.now().UTC()
	raw, err := s.reader.LoadRawState(ctx, scope, now)
	if err != nil {
		return Snapshot{}, err
	}
	rules, err := s.queue.ListRulesForAccount(scope)
	if err != nil {
		return Snapshot{}, err
	}
	layout, err := s.store.LoadLayout(scope.TenantID, scope.AccountID, now)
	if err != nil {
		return Snapshot{}, err
	}
	return BuildSnapshot(now, raw, rules, layout), nil
}

// CreateQueueAfter validates caller visibility, completable wait node kind,
// per-account idempotency, anti-self, and anti-cycle invariants before
// persisting an armed queue-after rule (or immediately dispatching if
// waitForNodeId is already terminal done).
func (s *Service) CreateQueueAfter(ctx context.Context, scope Scope, input CreateQueueAfterInput) (QueueAfterResult, error) {
	if s == nil || s.reader == nil || s.queue == nil {
		return QueueAfterResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return QueueAfterResult{}, err
	}
	now := s.now().UTC()
	raw, err := s.reader.LoadRawState(ctx, scope, now)
	if err != nil {
		return QueueAfterResult{}, err
	}
	snap := BuildSnapshot(now, raw, nil, DefaultLayout(now))
	visible := make(map[string]Node, len(snap.Nodes))
	for _, n := range snap.Nodes {
		visible[n.ID] = n
	}
	return s.queue.Create(ctx, scope, input, visible)
}

// CancelQueueAfter cancels a queued or ready rule owned by scope.AccountID in
// scope.TenantID and returns the cancelled rule record.
func (s *Service) CancelQueueAfter(ctx context.Context, scope Scope, ruleID string) (QueueRule, error) {
	if s == nil || s.queue == nil {
		return QueueRule{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return QueueRule{}, err
	}
	return s.queue.Cancel(ctx, scope, ruleID)
}

// SaveLayout validates and atomically persists the caller's canvas layout in
// tenant-and-account isolated 0600 sidecar storage and broadcasts an invalidation hint.
func (s *Service) SaveLayout(ctx context.Context, scope Scope, input Layout) (Layout, error) {
	if s == nil || s.store == nil {
		return Layout{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return Layout{}, err
	}
	saved, err := s.store.SaveLayout(scope.TenantID, scope.AccountID, input, s.now().UTC())
	if err != nil {
		return Layout{}, err
	}
	if s.publisher != nil {
		s.publisher(ctx, scope.TenantID)
	}
	return saved, nil
}

// ExportCanvas projects the authorized live snapshot and exports a strictly
// redacted Obsidian JSON Canvas 1.0 document.
func (s *Service) ExportCanvas(ctx context.Context, scope Scope) (ObsidianCanvasDocument, error) {
	snap, err := s.GetSnapshot(ctx, scope)
	if err != nil {
		return ObsidianCanvasDocument{}, err
	}
	return ExportJSONCanvas(snap), nil
}

// ObserveNodeState delivers an event-driven status observation for nodeID in
// tenantID; when status is NodeStatusDone, any armed queue-after rules waiting
// on nodeID trigger their wake callback.
func (s *Service) ObserveNodeState(ctx context.Context, tenantID, nodeID string, status NodeStatus) ([]WakeEvent, error) {
	if s == nil || s.queue == nil {
		return nil, ErrUnavailable
	}
	return s.queue.ObserveNodeState(ctx, tenantID, nodeID, status)
}

// RetryReadyRules re-attempts wake delivery for any rules currently in ready
// state after a prior transient wake delivery error.
func (s *Service) RetryReadyRules(ctx context.Context, tenantID string) ([]WakeEvent, error) {
	if s == nil || s.queue == nil {
		return nil, ErrUnavailable
	}
	return s.queue.RetryReadyRules(ctx, tenantID)
}

// OnAgentWorkSettled connects directly to agentruntimestate.OnAgentLocalWorkSettled
// to evaluate armed queue-after rules and retry ready rules without polling.
func (s *Service) OnAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error {
	if s == nil || s.queue == nil || s.reader == nil || strings.TrimSpace(tenantID) == "" {
		return nil
	}
	triggeredAny := false

	// Retry any previously-ready rules whose earlier wake delivery failed transiently.
	if retried, retryErr := s.queue.RetryReadyRules(ctx, tenantID); retryErr != nil {
		s.logger.WarnContext(ctx, "ops_canvas.ready_wake_retry_failed", "tenant_id", tenantID, "error", retryErr)
	} else if len(retried) > 0 {
		triggeredAny = true
	}

	waitedIDs, err := s.queue.ActiveWaitNodeIDs(tenantID)
	if err != nil {
		s.logger.WarnContext(ctx, "ops_canvas.work_settled_read_failed", "tenant_id", tenantID, "error", err)
		return nil
	}
	for _, nodeID := range waitedIDs {
		done, checkErr := s.reader.NodeSucceeded(ctx, tenantID, nodeID)
		if checkErr != nil {
			s.logger.WarnContext(ctx, "ops_canvas.work_settled_check_failed", "tenant_id", tenantID, "node_id", nodeID, "error", checkErr)
			continue
		}
		if !done {
			continue
		}
		wakes, obsErr := s.queue.ObserveNodeState(ctx, tenantID, nodeID, NodeStatusDone)
		if obsErr != nil {
			s.logger.WarnContext(ctx, "ops_canvas.work_settled_wake_failed", "tenant_id", tenantID, "node_id", nodeID, "error", obsErr)
			continue
		}
		if len(wakes) > 0 {
			triggeredAny = true
		}
	}
	if !triggeredAny && s.publisher != nil && strings.TrimSpace(agentActorID) != "" {
		s.publisher(ctx, tenantID)
	}
	return nil
}

// OnWorkItemSettled reacts to Work Item transitions, acceptance resolutions,
// archival, and managed Task execution reconciliations.
func (s *Service) OnWorkItemSettled(ctx context.Context, tenantID, workItemID, state, resolution string, _ bool) error {
	if s == nil || s.queue == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(workItemID) == "" {
		return nil
	}
	triggered := false
	if strings.EqualFold(strings.TrimSpace(state), "resolved") && !strings.EqualFold(strings.TrimSpace(resolution), "failed") {
		wakes, err := s.queue.ObserveNodeState(ctx, tenantID, TaskNodeID(workItemID), NodeStatusDone)
		if err != nil {
			s.logger.WarnContext(ctx, "ops_canvas.work_item_wake_failed", "tenant_id", tenantID, "work_item_id", workItemID, "error", err)
		}
		if len(wakes) > 0 {
			triggered = true
		}
	}
	if retried, retryErr := s.queue.RetryReadyRules(ctx, tenantID); retryErr != nil {
		s.logger.WarnContext(ctx, "ops_canvas.ready_wake_retry_failed", "tenant_id", tenantID, "error", retryErr)
	} else if len(retried) > 0 {
		triggered = true
	}
	if !triggered && s.publisher != nil {
		s.publisher(ctx, tenantID)
	}
	return nil
}

// OnRoutineRunSettled reacts when a Room Routine run reaches terminal status.
func (s *Service) OnRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) error {
	if s == nil || s.queue == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(routineID) == "" {
		return nil
	}
	triggered := false
	if strings.EqualFold(strings.TrimSpace(status), "succeeded") {
		wakes, err := s.queue.ObserveNodeState(ctx, tenantID, AutomationNodeID(routineID), NodeStatusDone)
		if err != nil {
			s.logger.WarnContext(ctx, "ops_canvas.routine_wake_failed", "tenant_id", tenantID, "routine_id", routineID, "error", err)
		}
		if len(wakes) > 0 {
			triggered = true
		}
	}
	if retried, retryErr := s.queue.RetryReadyRules(ctx, tenantID); retryErr != nil {
		s.logger.WarnContext(ctx, "ops_canvas.ready_wake_retry_failed", "tenant_id", tenantID, "error", retryErr)
	} else if len(retried) > 0 {
		triggered = true
	}
	if !triggered && s.publisher != nil {
		s.publisher(ctx, tenantID)
	}
	return nil
}

func validateScope(scope Scope) error {
	if strings.TrimSpace(scope.TenantID) == "" || strings.TrimSpace(scope.AccountID) == "" || strings.TrimSpace(scope.HumanActorID) == "" {
		return fmt.Errorf("%w: tenant, account, and human actor scope are required", ErrInvalidInput)
	}
	return nil
}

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
	Pool                     *pgxpool.Pool
	NeedsYou                 *needsyouinbox.Service
	Reader                   Reader
	ZoneContextResolver      ZoneContextResolver
	DataRoot                 string
	WakeCallback             WakeCallback
	HandoffDispatchCallback  HandoffDispatchCallback
	HandoffRiskAssessor      HandoffRiskAssessor
	EnterpriseAutoReviewLock EnterpriseAutoReviewLockChecker
	WakeClaimTTL             time.Duration
	EventPublisher           EventPublisher
	Logger                   *slog.Logger
	Now                      func() time.Time
}

// Service coordinates Agent Operations Canvas topology snapshots, honest
// concurrent occupancy conflict detection, idempotent DAG queue-after rules,
// directed live handoff wires with safety circuit breakers, Project Context
// Zones with dynamic zero-residue context mounting/revocation, lightweight
// mobile outline projections, tenant-isolated 0600 local layout persistence,
// and redacted JSON Canvas 1.0 exports.
type Service struct {
	reader    Reader
	store     *sidecarStore
	queue     *queueAfterEngine
	handoff   *handoffWireEngine
	zones     *projectZoneEngine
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
	riskAssessor := cfg.HandoffRiskAssessor
	if riskAssessor == nil && cfg.Pool != nil {
		riskAssessor = newPostgresHandoffRiskAssessor(cfg.Pool)
	}
	zoneResolver := cfg.ZoneContextResolver
	if zoneResolver == nil && cfg.Pool != nil {
		zoneResolver = newPostgresZoneContextResolver(cfg.Pool)
	}
	store := newSidecarStore(cfg.DataRoot)
	queue := newQueueAfterEngine(store, cfg.WakeCallback, cfg.EventPublisher, logger, cfg.WakeClaimTTL, nowFn)
	zones := newProjectZoneEngine(store, zoneResolver, cfg.EventPublisher, logger, nowFn)
	handoff := newHandoffWireEngine(
		store,
		cfg.HandoffDispatchCallback,
		riskAssessor,
		cfg.EnterpriseAutoReviewLock,
		cfg.EventPublisher,
		logger,
		nowFn,
	)
	handoff.SetZonePauseChecker(zones.IsHandoffPausedByZone)
	svc := &Service{
		reader:    reader,
		store:     store,
		queue:     queue,
		handoff:   handoff,
		zones:     zones,
		publisher: cfg.EventPublisher,
		logger:    logger,
		now:       nowFn,
	}
	handoff.SetEndpointAuthorizer(svc.authorizeHandoffEndpoints)
	return svc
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

// SetHandoffDispatchCallback registers or replaces the callback used to deliver
// authorized live handoff wire dispatches.
func (s *Service) SetHandoffDispatchCallback(cb HandoffDispatchCallback) {
	if s == nil || s.handoff == nil {
		return
	}
	s.handoff.SetDispatchCallback(cb)
}

// HasHandoffDispatchCallback reports whether a HandoffDispatchCallback is configured.
func (s *Service) HasHandoffDispatchCallback() bool {
	if s == nil || s.handoff == nil {
		return false
	}
	return s.handoff.HasDispatchCallback()
}

// GetSnapshot loads authorized live tenant state, overlays the caller's
// account-scoped queue-after rules, live handoff wires, and persisted layout,
// detects honest active conflicts, and returns the unified redacted Snapshot.
func (s *Service) GetSnapshot(ctx context.Context, scope Scope) (Snapshot, error) {
	if s == nil || s.reader == nil || s.store == nil || s.queue == nil || s.handoff == nil {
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
	// BuildSnapshotWithWires filters wires against the already-loaded visible
	// node map, so read account wires once without a second LoadRawState call.
	wires, err := s.handoff.listWiresForAccountWithVisible(ctx, scope, nil)
	if err != nil {
		return Snapshot{}, err
	}
	zones, err := s.zones.ListZonesForAccount(scope, false)
	if err != nil {
		return Snapshot{}, err
	}
	layout, err := s.store.LoadLayout(scope.TenantID, scope.AccountID, now)
	if err != nil {
		return Snapshot{}, err
	}
	return BuildSnapshotWithWiresAndZones(now, raw, rules, wires, zones, layout), nil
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
	visible, err := s.loadVisibleNodes(ctx, scope)
	if err != nil {
		return QueueAfterResult{}, err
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

// ListHandoffWires returns all live handoff wires owned by scope.AccountID in
// scope.TenantID whose source and target endpoints remain visible to scope.
func (s *Service) ListHandoffWires(ctx context.Context, scope Scope) ([]HandoffWire, error) {
	if s == nil || s.reader == nil || s.handoff == nil {
		return nil, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return nil, err
	}
	return s.handoff.ListWiresForAccountContext(ctx, scope)
}

// CreateHandoffWire validates endpoint visibility, DAG acyclicity across enabled
// wires (including direct room/agent execution aliases), bounded prompt/maxHops
// limits, and per-account idempotency before persisting a new live handoff wire.
func (s *Service) CreateHandoffWire(ctx context.Context, scope Scope, input CreateHandoffWireInput) (HandoffWireCreateResult, error) {
	if s == nil || s.reader == nil || s.handoff == nil {
		return HandoffWireCreateResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return HandoffWireCreateResult{}, err
	}
	raw, visible, err := s.loadVisibleState(ctx, scope)
	if err != nil {
		return HandoffWireCreateResult{}, err
	}
	return s.handoff.Create(ctx, scope, input, raw, visible)
}

// UpdateHandoffWire updates an owned handoff wire with atomic alias-aware DAG
// cycle checks on enable/endpoint mutation and Cut-to-Cancel when disabling.
func (s *Service) UpdateHandoffWire(ctx context.Context, scope Scope, wireID string, input UpdateHandoffWireInput) (HandoffWireUpdateResult, error) {
	if s == nil || s.reader == nil || s.handoff == nil {
		return HandoffWireUpdateResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return HandoffWireUpdateResult{}, err
	}
	raw, visible, err := s.loadVisibleState(ctx, scope)
	if err != nil {
		return HandoffWireUpdateResult{}, err
	}
	return s.handoff.Update(ctx, scope, wireID, input, raw, visible, func(innerCtx context.Context, target HandoffEndpoint) (int, error) {
		return s.countLiveRunningForTarget(innerCtx, scope, target)
	})
}

// DeleteHandoffWire applies Cut-to-Cancel to pending runs, leaves already-dispatched
// downstream executions untouched, and removes an owned handoff wire.
func (s *Service) DeleteHandoffWire(ctx context.Context, scope Scope, wireID string) (DeleteHandoffWireResult, error) {
	if s == nil || s.reader == nil || s.handoff == nil {
		return DeleteHandoffWireResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return DeleteHandoffWireResult{}, err
	}
	return s.handoff.Delete(ctx, scope, wireID, func(innerCtx context.Context, target HandoffEndpoint) (int, error) {
		return s.countLiveRunningForTarget(innerCtx, scope, target)
	})
}

// ApproveHandoffWireRun authorizes and dispatches a pending awaiting_approval
// handoff run owned by scope.AccountID after re-verifying enabled state, hop
// limits, cycle lineage, and live target membership.
func (s *Service) ApproveHandoffWireRun(ctx context.Context, scope Scope, wireID, operationID string) (HandoffWireDecisionResult, error) {
	if s == nil || s.handoff == nil {
		return HandoffWireDecisionResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return HandoffWireDecisionResult{}, err
	}
	return s.handoff.ApproveRun(ctx, scope, wireID, operationID)
}

// RejectHandoffWireRun rejects and cancels a pending awaiting_approval handoff
// run owned by scope.AccountID without dispatching.
func (s *Service) RejectHandoffWireRun(ctx context.Context, scope Scope, wireID, operationID, reason string) (HandoffWireDecisionResult, error) {
	if s == nil || s.handoff == nil {
		return HandoffWireDecisionResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return HandoffWireDecisionResult{}, err
	}
	return s.handoff.RejectRun(ctx, scope, wireID, operationID, reason)
}

// TriggerHandoff evaluates all enabled handoff wires matching event inside event.TenantID.
func (s *Service) TriggerHandoff(ctx context.Context, event HandoffTriggerEvent) ([]HandoffRunReceipt, error) {
	if s == nil || s.handoff == nil {
		return nil, ErrUnavailable
	}
	return s.handoff.TriggerHandoff(ctx, event)
}

// ListZones returns Project Context Zones owned by scope.AccountID in scope.TenantID.
func (s *Service) ListZones(_ context.Context, scope Scope, includeArchived bool) ([]ProjectZone, error) {
	if s == nil || s.zones == nil {
		return nil, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return nil, err
	}
	return s.zones.ListZonesForAccount(scope, includeArchived)
}

// CreateZone validates caller visibility of member rooms/agents and same-tenant
// read/ownership authorization for every sharedWikiRef before creating a new
// Project Context Zone.
func (s *Service) CreateZone(ctx context.Context, scope Scope, input CreateProjectZoneInput) (ProjectZoneCreateResult, error) {
	if s == nil || s.reader == nil || s.zones == nil {
		return ProjectZoneCreateResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZoneCreateResult{}, err
	}
	visible, err := s.loadVisibleNodes(ctx, scope)
	if err != nil {
		return ProjectZoneCreateResult{}, err
	}
	return s.zones.Create(ctx, scope, input, visible)
}

// UpdateZone atomically updates an active Project Context Zone owned by scope.AccountID.
func (s *Service) UpdateZone(ctx context.Context, scope Scope, zoneID string, input UpdateProjectZoneInput) (ProjectZone, error) {
	if s == nil || s.reader == nil || s.zones == nil {
		return ProjectZone{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZone{}, err
	}
	visible, err := s.loadVisibleNodes(ctx, scope)
	if err != nil {
		return ProjectZone{}, err
	}
	return s.zones.Update(ctx, scope, zoneID, input, visible)
}

// DeleteZone deletes a Project Context Zone owned by scope.AccountID and
// immediately revokes all mounted context slots contributed by that zone.
func (s *Service) DeleteZone(ctx context.Context, scope Scope, zoneID string) (DeleteProjectZoneResult, error) {
	if s == nil || s.zones == nil {
		return DeleteProjectZoneResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return DeleteProjectZoneResult{}, err
	}
	return s.zones.Delete(ctx, scope, zoneID)
}

// AddZoneMember drags a visible Room or Agent into an active zone and
// dynamically mounts its read-only sharedWikiRefs for that member.
func (s *Service) AddZoneMember(ctx context.Context, scope Scope, zoneID string, input ZoneMemberMutationInput) (ZoneMemberMutationResult, error) {
	if s == nil || s.reader == nil || s.zones == nil {
		return ZoneMemberMutationResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ZoneMemberMutationResult{}, err
	}
	visible, err := s.loadVisibleNodes(ctx, scope)
	if err != nil {
		return ZoneMemberMutationResult{}, err
	}
	return s.zones.AddMember(ctx, scope, zoneID, input, visible)
}

// RemoveZoneMember drags a Room or Agent out of a zone and immediately revokes
// 100% of context slots contributed by that zone (zero residue).
func (s *Service) RemoveZoneMember(ctx context.Context, scope Scope, zoneID string, input ZoneMemberMutationInput) (ZoneMemberMutationResult, error) {
	if s == nil || s.zones == nil {
		return ZoneMemberMutationResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ZoneMemberMutationResult{}, err
	}
	return s.zones.RemoveMember(ctx, scope, zoneID, input)
}

// PauseZone marks an active zone paused, cancels pending queued and
// awaiting_approval Track B2 handoff wire runs touching the zone, halts future
// handoff wire dispatches and scheduled routines inside the zone, and preserves
// currently running downstream executions truthfully.
func (s *Service) PauseZone(ctx context.Context, scope Scope, zoneID string) (ProjectZonePauseResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil || s.reader == nil {
		return ProjectZonePauseResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZonePauseResult{}, err
	}
	zone, err := s.zones.SetPaused(ctx, scope, zoneID, true)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	matchedWires, cancelledPending, untouchedRunning, err := s.handoff.CancelPendingForZone(
		ctx,
		scope,
		zone.ZoneID,
		zone.MemberRoomIDs,
		zone.MemberAgentIDs,
		func(innerCtx context.Context, target HandoffEndpoint) (int, error) {
			return s.countLiveRunningForTarget(innerCtx, scope, target)
		},
	)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	pausedRoutines := 0
	if raw, loadErr := s.reader.LoadRawState(ctx, scope, s.now().UTC()); loadErr == nil {
		pausedRoutines = countEnabledRoutinesInZone(raw.Automations, scope.AccountID, zone.MemberRoomIDs, zone.MemberAgentIDs)
	}
	return ProjectZonePauseResult{
		Zone:                         zone,
		PausedHandoffWireCount:       matchedWires,
		CancelledPendingHandoffCount: cancelledPending,
		PausedRoutineCount:           pausedRoutines,
		UntouchedRunningCount:        untouchedRunning,
	}, nil
}

// ResumeZone clears paused state on an active non-archived zone so handoff wires
// and scheduled routines inside the zone can execute again.
func (s *Service) ResumeZone(ctx context.Context, scope Scope, zoneID string) (ProjectZoneResumeResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil || s.reader == nil {
		return ProjectZoneResumeResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZoneResumeResult{}, err
	}
	zone, err := s.zones.SetPaused(ctx, scope, zoneID, false)
	if err != nil {
		return ProjectZoneResumeResult{}, err
	}
	resumedWires, err := s.handoff.CountWiresForZone(ctx, scope, zone.MemberRoomIDs, zone.MemberAgentIDs)
	if err != nil {
		return ProjectZoneResumeResult{}, err
	}
	resumedRoutines := 0
	if raw, loadErr := s.reader.LoadRawState(ctx, scope, s.now().UTC()); loadErr == nil {
		resumedRoutines = countEnabledRoutinesInZone(raw.Automations, scope.AccountID, zone.MemberRoomIDs, zone.MemberAgentIDs)
	}
	return ProjectZoneResumeResult{
		Zone:                    zone,
		ResumedHandoffWireCount: resumedWires,
		ResumedRoutineCount:     resumedRoutines,
	}, nil
}

// ArchiveZone non-destructively archives a zone, immediately revoking 100% of
// shared context slots and cancelling pending zone handoff runs while
// preserving 100% of underlying rooms, messages, agents, work items, and memory.
func (s *Service) ArchiveZone(ctx context.Context, scope Scope, zoneID string) (ProjectZoneArchiveResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil {
		return ProjectZoneArchiveResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZoneArchiveResult{}, err
	}
	res, err := s.zones.Archive(ctx, scope, zoneID)
	if err != nil {
		return ProjectZoneArchiveResult{}, err
	}
	if _, _, _, cancelErr := s.handoff.CancelPendingForZone(
		ctx,
		scope,
		res.Zone.ZoneID,
		res.Zone.MemberRoomIDs,
		res.Zone.MemberAgentIDs,
		nil,
	); cancelErr != nil {
		s.logger.WarnContext(ctx, "ops_canvas.archive_zone_cancel_handoffs_failed",
			"tenant_id", scope.TenantID,
			"zone_id", res.Zone.ZoneID,
			"error", cancelErr,
		)
	}
	return res, nil
}

// GetMountedContext inspects live read-only Project Context Zone slots currently
// mounted onto a visible Room or Agent owned/visible to scope.
func (s *Service) GetMountedContext(ctx context.Context, scope Scope, kind ZoneMemberKind, targetID string) (MountedContextResult, error) {
	if s == nil || s.reader == nil || s.zones == nil {
		return MountedContextResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return MountedContextResult{}, err
	}
	targetID = strings.TrimSpace(targetID)
	if !ValidZoneMemberKind(kind) || !validEndpointRawID(targetID) {
		return MountedContextResult{}, fmt.Errorf("%w: valid kind (room|agent) and id are required", ErrInvalidInput)
	}
	visible, err := s.loadVisibleNodes(ctx, scope)
	if err != nil {
		return MountedContextResult{}, err
	}
	if !isZoneMemberVisible(visible, kind, targetID) {
		return MountedContextResult{}, fmt.Errorf("%w: %s:%s", ErrNodeNotFound, kind, targetID)
	}
	return s.zones.ResolveMountedContext(ctx, scope.TenantID, scope.AccountID, kind, targetID)
}

// ResolveMountedZoneContextForAgent resolves live read-only Project Context Zone
// slots currently mounted on agentActorID inside tenantID for AgentIdentity /
// runtime prompt assembly. Removing the agent from a zone or archiving/deleting
// the zone immediately returns 0 slots / 0 bytes for that zone.
func (s *Service) ResolveMountedZoneContextForAgent(ctx context.Context, tenantID, agentActorID string) ([]MountedContextSlot, error) {
	if s == nil || s.zones == nil {
		return nil, nil
	}
	res, err := s.zones.ResolveMountedContext(ctx, tenantID, "", ZoneMemberKindAgent, agentActorID)
	if err != nil {
		return nil, err
	}
	return res.MountedSlots, nil
}

// IsRoutinePausedByZone reports whether a scheduled or event-driven Room Routine
// owned by ownerAccountID in (tenantID, roomID, agentActorID) is halted by an
// active paused Project Context Zone owned by the same account.
func (s *Service) IsRoutinePausedByZone(ctx context.Context, tenantID, ownerAccountID, roomID, agentActorID string) (bool, string) {
	if s == nil || s.zones == nil {
		return false, ""
	}
	return s.zones.IsRoutinePausedByZone(ctx, tenantID, ownerAccountID, roomID, agentActorID)
}

// GetMobileOutline builds a lightweight, read-only, strictly redacted grouped
// outline ordered strictly as: (1) needsYouApprovals, (2) zones, (3) activeItems.
func (s *Service) GetMobileOutline(ctx context.Context, scope Scope) (MobileOutline, error) {
	snap, err := s.GetSnapshot(ctx, scope)
	if err != nil {
		return MobileOutline{}, err
	}
	return BuildMobileOutline(snap, snap.Zones), nil
}

func countEnabledRoutinesInZone(automations []AutomationRecord, ownerAccountID string, roomIDs, agentIDs []string) int {
	ownerAccountID = strings.TrimSpace(ownerAccountID)
	if ownerAccountID == "" {
		return 0
	}
	count := 0
	for _, auto := range automations {
		if !auto.Enabled || strings.TrimSpace(auto.OwnerAccountID) != ownerAccountID {
			continue
		}
		if (auto.RoomID != "" && containsString(roomIDs, auto.RoomID)) ||
			(auto.MentionAgentID != "" && containsString(agentIDs, auto.MentionAgentID)) ||
			(auto.TemplateAgentID != "" && containsString(agentIDs, auto.TemplateAgentID)) {
			count++
		}
	}
	return count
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
// to evaluate armed queue-after rules, retry ready rules, and fire matching
// on_complete live handoff wires for settled agents and rooms without polling.
func (s *Service) OnAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error {
	if s == nil || s.queue == nil || s.reader == nil || strings.TrimSpace(tenantID) == "" {
		return nil
	}
	triggeredAny := false

	// Retry any previously-ready queue-after rules whose earlier wake delivery failed transiently.
	if retried, retryErr := s.queue.RetryReadyRules(ctx, tenantID); retryErr != nil {
		s.logger.WarnContext(ctx, "ops_canvas.ready_wake_retry_failed", "tenant_id", tenantID, "error", retryErr)
	} else if len(retried) > 0 {
		triggeredAny = true
	}

	waitedIDs, err := s.queue.ActiveWaitNodeIDs(tenantID)
	if err != nil {
		s.logger.WarnContext(ctx, "ops_canvas.work_settled_read_failed", "tenant_id", tenantID, "error", err)
	} else {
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
	}

	// Evaluate on_complete live handoff wires for the settled agent (and its room when idle),
	// resolving lineage strictly through trusted sidecar messageId bindings when inputs are
	// observed and clearing stale lineage whenever a run terminates without succeeding.
	if s.handoff != nil && strings.TrimSpace(agentActorID) != "" {
		if inspector, ok := s.reader.(RunCompletionInspector); ok {
			settled, runErr := inspector.LatestSettledAgentRun(ctx, tenantID, agentActorID)
			if runErr != nil {
				s.logger.WarnContext(ctx, "ops_canvas.handoff_settled_run_lookup_failed", "tenant_id", tenantID, "agent_actor_id", agentActorID, "error", runErr)
			} else if settled.RunID != "" {
				switch settled.Status {
				case "succeeded":
					batch := make([]HandoffTriggerEvent, 0, 2)
					if !settled.AgentHasActiveRuns {
						var aliases []string
						if settled.RoomID != "" {
							aliases = []string{RoomNodeID(settled.RoomID)}
						}
						batch = append(batch, HandoffTriggerEvent{
							TenantID:             tenantID,
							Source:               HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: agentActorID},
							SourceAliases:        aliases,
							Trigger:              HandoffTriggerOnComplete,
							SourceEventID:        "agent-run:" + settled.RunID,
							SourceMessageIDs:     settled.SourceMessageIDs,
							StrictMessageLineage: settled.InputsObserved,
						})
					}
					if settled.RoomID != "" && !settled.RoomHasActiveRuns {
						batch = append(batch, HandoffTriggerEvent{
							TenantID:             tenantID,
							Source:               HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: settled.RoomID},
							SourceAliases:        []string{AgentNodeID(agentActorID)},
							Trigger:              HandoffTriggerOnComplete,
							SourceEventID:        "room-run:" + settled.RunID,
							SourceMessageIDs:     settled.SourceMessageIDs,
							StrictMessageLineage: settled.InputsObserved,
						})
					}
					if len(batch) > 0 {
						receipts, hErr := s.handoff.TriggerHandoffEvents(ctx, batch)
						if hErr != nil {
							s.logger.WarnContext(ctx, "ops_canvas.agent_handoff_trigger_failed", "tenant_id", tenantID, "agent_actor_id", agentActorID, "room_id", settled.RoomID, "error", hErr)
						}
						if len(receipts) > 0 {
							triggeredAny = true
						}
					}
				case "", "queued", "running":
					// Not yet terminal.
				default:
					// Terminal non-succeeded run (failed/canceled/superseded):
					// consume matching DispatchedMessages and clear stale ActiveLineage
					// so a later unrelated human conversation run starts fresh.
					targetKeys := []string{AgentNodeID(agentActorID)}
					if settled.RoomID != "" {
						targetKeys = append(targetKeys, RoomNodeID(settled.RoomID))
					}
					if clearErr := s.handoff.ClearSettledNonSucceededLineage(ctx, tenantID, settled.SourceMessageIDs, targetKeys); clearErr != nil {
						s.logger.WarnContext(ctx, "ops_canvas.handoff_clear_stale_lineage_failed",
							"tenant_id", tenantID,
							"agent_actor_id", agentActorID,
							"run_id", settled.RunID,
							"status", settled.Status,
							"error", clearErr,
						)
					}
				}
			}
		} else if done, checkErr := s.reader.NodeSucceeded(ctx, tenantID, AgentNodeID(agentActorID)); checkErr == nil && done {
			receipts, hErr := s.handoff.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: agentActorID},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "agent-settled:" + agentActorID,
			})
			if hErr != nil {
				s.logger.WarnContext(ctx, "ops_canvas.agent_handoff_trigger_failed", "tenant_id", tenantID, "agent_actor_id", agentActorID, "error", hErr)
			}
			if len(receipts) > 0 {
				triggeredAny = true
			}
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
	resolvedOK := strings.EqualFold(strings.TrimSpace(state), "resolved") && !strings.EqualFold(strings.TrimSpace(resolution), "failed")
	if resolvedOK {
		wakes, err := s.queue.ObserveNodeState(ctx, tenantID, TaskNodeID(workItemID), NodeStatusDone)
		if err != nil {
			s.logger.WarnContext(ctx, "ops_canvas.work_item_wake_failed", "tenant_id", tenantID, "work_item_id", workItemID, "error", err)
		}
		if len(wakes) > 0 {
			triggered = true
		}
		if s.handoff != nil {
			receipts, hErr := s.handoff.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: workItemID},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "task-resolved:" + workItemID + ":" + strings.ToLower(strings.TrimSpace(resolution)),
			})
			if hErr != nil {
				s.logger.WarnContext(ctx, "ops_canvas.work_item_handoff_failed", "tenant_id", tenantID, "work_item_id", workItemID, "error", hErr)
			}
			if len(receipts) > 0 {
				triggered = true
			}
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

// OnDecisionSettled connects to typedcard.Service.OnDecisionSettled so Human
// approvals fire matching on_approval live handoff wires for the approved Room,
// requesting Agent, and bound Task without polling.
func (s *Service) OnDecisionSettled(ctx context.Context, tenantID, decisionID, roomID, agentActorID, taskID, decision, status string) error {
	if s == nil || strings.TrimSpace(tenantID) == "" {
		return nil
	}
	triggered := false
	approved := strings.EqualFold(strings.TrimSpace(decision), "approve") &&
		(strings.EqualFold(strings.TrimSpace(status), "approved") ||
			strings.EqualFold(strings.TrimSpace(status), "succeeded") ||
			strings.EqualFold(strings.TrimSpace(status), "answered"))

	if approved && s.handoff != nil && strings.TrimSpace(decisionID) != "" {
		sources := []struct {
			kind   HandoffEndpointKind
			id     string
			suffix string
		}{
			{kind: HandoffEndpointKindRoom, id: strings.TrimSpace(roomID), suffix: "room"},
			{kind: HandoffEndpointKindAgent, id: strings.TrimSpace(agentActorID), suffix: "agent"},
			{kind: HandoffEndpointKindTask, id: strings.TrimSpace(taskID), suffix: "task"},
		}
		for _, src := range sources {
			if src.id == "" {
				continue
			}
			receipts, err := s.handoff.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: src.kind, ID: src.id},
				Trigger:       HandoffTriggerOnApproval,
				SourceEventID: "decision:" + strings.TrimSpace(decisionID) + ":" + src.suffix,
			})
			if err != nil {
				s.logger.WarnContext(ctx, "ops_canvas.decision_handoff_failed",
					"tenant_id", tenantID,
					"decision_id", decisionID,
					"source", string(src.kind)+":"+src.id,
					"error", err,
				)
			}
			if len(receipts) > 0 {
				triggered = true
			}
		}
	}

	if !triggered && s.publisher != nil {
		s.publisher(ctx, tenantID)
	}
	return nil
}

func (s *Service) countLiveRunningForTarget(ctx context.Context, scope Scope, target HandoffEndpoint) (int, error) {
	if s == nil || s.reader == nil {
		return 0, ErrUnavailable
	}
	if counter, ok := s.reader.(LiveTargetRunCounter); ok {
		return counter.CountLiveRunningOnTarget(ctx, scope.TenantID, target)
	}
	raw, visible, err := s.loadVisibleState(ctx, scope)
	if err != nil {
		return 0, err
	}
	return countLiveRunningOnEndpoint(raw, visible, target), nil
}

func (s *Service) loadVisibleState(ctx context.Context, scope Scope) (RawState, map[string]Node, error) {
	now := s.now().UTC()
	raw, err := s.reader.LoadRawState(ctx, scope, now)
	if err != nil {
		return RawState{}, nil, err
	}
	snap := BuildSnapshot(now, raw, nil, DefaultLayout(now))
	visible := make(map[string]Node, len(snap.Nodes))
	for _, n := range snap.Nodes {
		visible[n.ID] = n
	}
	return raw, visible, nil
}

func (s *Service) loadVisibleNodes(ctx context.Context, scope Scope) (map[string]Node, error) {
	_, visible, err := s.loadVisibleState(ctx, scope)
	return visible, err
}

func (s *Service) authorizeHandoffEndpoints(
	ctx context.Context,
	scope Scope,
	endpoints []HandoffEndpoint,
) (map[string]bool, error) {
	if s == nil || s.reader == nil {
		return nil, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return nil, err
	}
	unique := dedupeHandoffEndpoints(endpoints)
	if len(unique) == 0 {
		return map[string]bool{}, nil
	}
	if authorizer, ok := s.reader.(EndpointAuthorizer); ok {
		authMap, err := authorizer.AuthorizeHandoffEndpoints(ctx, scope, unique)
		if err != nil {
			return nil, err
		}
		if authMap == nil {
			return map[string]bool{}, nil
		}
		return authMap, nil
	}
	visible, err := s.loadVisibleNodes(ctx, scope)
	if err != nil {
		return nil, err
	}
	authorized := make(map[string]bool, len(unique))
	for _, ep := range unique {
		authorized[ep.CanonicalNodeID()] = isEndpointAuthorized(visible, ep)
	}
	return authorized, nil
}

func validateScope(scope Scope) error {
	if strings.TrimSpace(scope.TenantID) == "" || strings.TrimSpace(scope.AccountID) == "" || strings.TrimSpace(scope.HumanActorID) == "" {
		return fmt.Errorf("%w: tenant, account, and human actor scope are required", ErrInvalidInput)
	}
	return nil
}

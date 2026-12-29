package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"sort"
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
	handoff.SetActiveZonesResolver(zones.ActiveZoneBindingsForHandoff)
	handoff.SetZoneAttributionValidator(zones.ValidateHandoffZoneAttribution)
	handoff.SetLegacyPauseEpochChecker(zones.HasStalePausedZoneForLegacyRun)
	if cfg.Pool != nil {
		handoff.SetCommittedDispatchLookup(newPostgresCommittedHandoffLookup(cfg.Pool))
	}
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

// SendBackHandoffWireRun sends a deliverable paused at a node-level you_review
// gate back to the upstream source step with structured owner revision feedback,
// enforcing durable send_back_limit (default 3, hard ceiling 5) and tripping
// the circuit breaker into needs_you_escalated once exhausted.
func (s *Service) SendBackHandoffWireRun(ctx context.Context, scope Scope, wireID string, input SendBackHandoffInput) (HandoffSendBackResult, error) {
	if s == nil || s.handoff == nil {
		return HandoffSendBackResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return HandoffSendBackResult{}, err
	}
	return s.handoff.SendBackRun(ctx, scope, wireID, input)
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

// UpdateZone atomically updates an active Project Context Zone owned by
// scope.AccountID, cancelling attributed pending handoff runs for any removed
// members before committing and sweeping post-commit without swallowing errors.
func (s *Service) UpdateZone(ctx context.Context, scope Scope, zoneID string, input UpdateProjectZoneInput) (ProjectZone, error) {
	if s == nil || s.reader == nil || s.zones == nil || s.handoff == nil {
		return ProjectZone{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZone{}, err
	}
	visible, err := s.loadVisibleNodes(ctx, scope)
	if err != nil {
		return ProjectZone{}, err
	}
	return s.updateZoneWithHandoffRevocation(ctx, scope, zoneID, input, visible)
}

// DeleteZone deletes a Project Context Zone owned by scope.AccountID,
// cancelling attributed pending handoff runs before deleting and sweeping
// post-commit so cancellation errors never acknowledge a partial delete.
func (s *Service) DeleteZone(ctx context.Context, scope Scope, zoneID string) (DeleteProjectZoneResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil {
		return DeleteProjectZoneResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return DeleteProjectZoneResult{}, err
	}
	return s.deleteZoneWithHandoffRevocation(ctx, scope, zoneID)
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

// RemoveZoneMember drags a Room or Agent out of a zone, cancelling attributed
// pending handoff runs for the removed member before committing and sweeping
// post-commit without swallowing cancellation errors.
func (s *Service) RemoveZoneMember(ctx context.Context, scope Scope, zoneID string, input ZoneMemberMutationInput) (ZoneMemberMutationResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil {
		return ZoneMemberMutationResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ZoneMemberMutationResult{}, err
	}
	return s.removeZoneMemberWithHandoffRevocation(ctx, scope, zoneID, input)
}

// PauseZone marks an active zone paused, cancelling attributed pending queued
// and awaiting_approval handoff runs before committing pause and sweeping
// post-commit, halting future dispatches and scheduled routines while
// preserving currently running downstream executions truthfully.
func (s *Service) PauseZone(ctx context.Context, scope Scope, zoneID string) (ProjectZonePauseResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil || s.reader == nil {
		return ProjectZonePauseResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZonePauseResult{}, err
	}
	return s.pauseZoneWithHandoffRevocation(ctx, scope, zoneID)
}

// ResumeZone sweeps any stale pre-pause pending runs and clears paused state
// on an active non-archived zone so handoff wires and scheduled routines inside
// the zone can execute again.
func (s *Service) ResumeZone(ctx context.Context, scope Scope, zoneID string) (ProjectZoneResumeResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil || s.reader == nil {
		return ProjectZoneResumeResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZoneResumeResult{}, err
	}
	return s.resumeZoneWithHandoffSweep(ctx, scope, zoneID)
}

// ArchiveZone non-destructively archives a zone, cancelling attributed pending
// zone handoff runs before committing archival and sweeping post-commit while
// preserving 100% of underlying rooms, messages, agents, work items, and memory.
func (s *Service) ArchiveZone(ctx context.Context, scope Scope, zoneID string) (ProjectZoneArchiveResult, error) {
	if s == nil || s.zones == nil || s.handoff == nil {
		return ProjectZoneArchiveResult{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return ProjectZoneArchiveResult{}, err
	}
	return s.archiveZoneWithHandoffRevocation(ctx, scope, zoneID)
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
	return s.zones.ResolveMountedContext(ctx, scope, kind, targetID)
}

// ResolveMountedZoneContextForAgent resolves live read-only Project Context Zone
// slots currently mounted on agentActorID inside tenantID strictly for
// accountID (for AgentIdentity / runtime prompt assembly). It fails closed
// whenever tenantID, accountID, or agentActorID is empty so cross-account zones
// are never mixed on shared Agents. Removing the agent from a zone or
// archiving/deleting the zone immediately returns 0 slots / 0 bytes for that zone.
func (s *Service) ResolveMountedZoneContextForAgent(ctx context.Context, tenantID, accountID, agentActorID string) ([]MountedContextSlot, error) {
	if s == nil || s.zones == nil {
		return nil, nil
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	agentActorID = strings.TrimSpace(agentActorID)
	if tenantID == "" || accountID == "" || agentActorID == "" {
		return nil, nil
	}
	res, err := s.zones.ResolveMountedContext(
		ctx,
		Scope{TenantID: tenantID, AccountID: accountID},
		ZoneMemberKindAgent,
		agentActorID,
	)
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

// LayoutConflictError reports that a conditional layout save observed a newer
// authoritative snapshot concurrency token inside the shared storage lock.
type LayoutConflictError struct {
	CurrentToken string
}

func (e *LayoutConflictError) Error() string {
	return "ops canvas snapshot changed before layout save"
}

// ComputeConcurrencyToken computes a deterministic 64-char lowercase hex SHA-256
// token over the authoritative snapshot's persisted layout, visible node
// topology (including blockedBy and triggers), edges, queue rules, handoff
// wires (+ pending runs), and zones. Volatile fields (node status, summary,
// runId, title, updatedAt, generatedAt, revision, conflicts) are intentionally
// excluded so pure status ticks on already-visible nodes keep the token stable,
// while any remote layout edit, zone/wire/queue mutation, or late task re-entry
// changes the token immediately.
func ComputeConcurrencyToken(snap Snapshot) string {
	type triggerSig struct {
		Source         string `json:"source"`
		TargetRoomID   string `json:"targetRoomId"`
		TargetAgentID  string `json:"targetAgentId"`
		DeliveryTarget string `json:"deliveryTarget"`
	}
	type nodeSig struct {
		ID           string       `json:"id"`
		Kind         string       `json:"kind"`
		RoomID       string       `json:"roomId"`
		TaskID       string       `json:"taskId"`
		ApprovalID   string       `json:"approvalId"`
		AgentID      string       `json:"agentId"`
		ParentRoomID string       `json:"parentRoomId"`
		AutomationID string       `json:"automationId"`
		BlockedBy    []string     `json:"blockedBy"`
		Triggers     []triggerSig `json:"triggers"`
	}
	type edgeSig struct {
		ID         string `json:"id"`
		FromNodeID string `json:"fromNodeId"`
		ToNodeID   string `json:"toNodeId"`
		Kind       string `json:"kind"`
		Label      string `json:"label"`
	}
	type queueRuleSig struct {
		RuleID        string `json:"ruleId"`
		WaitForNodeID string `json:"waitForNodeId"`
		QueuedNodeID  string `json:"queuedNodeId"`
		Status        string `json:"status"`
	}
	type pendingRunSig struct {
		OperationID       string `json:"operationId"`
		ApprovalRequestID string `json:"approvalRequestId"`
		Status            string `json:"status"`
		HopCount          int    `json:"hopCount"`
	}
	type wireSig struct {
		WireID                string          `json:"wireId"`
		OperationID           string          `json:"operationId"`
		Source                HandoffEndpoint `json:"source"`
		Target                HandoffEndpoint `json:"target"`
		Trigger               string          `json:"trigger"`
		HandoffPromptTemplate string          `json:"handoffPromptTemplate"`
		RequireOwnerApproval  bool            `json:"requireOwnerApproval"`
		YouReview             bool            `json:"youReview"`
		SendBackLimit         int             `json:"sendBackLimit"`
		WorkflowTemplateID    string          `json:"workflowTemplateId"`
		SourceStepID          string          `json:"sourceStepId"`
		TargetStepID          string          `json:"targetStepId"`
		HandIn                string          `json:"handIn"`
		Enabled               bool            `json:"enabled"`
		MaxHops               int             `json:"maxHops"`
		PendingRuns           []pendingRunSig `json:"pendingRuns"`
	}
	type wikiRefSig struct {
		RefID       string `json:"refId"`
		Kind        string `json:"kind"`
		DocumentID  string `json:"documentId"`
		WikiPageKey string `json:"wikiPageKey"`
		Title       string `json:"title"`
		ReadOnly    bool   `json:"readOnly"`
	}
	type zoneSig struct {
		ZoneID           string       `json:"zoneId"`
		OperationID      string       `json:"operationId"`
		Title            string       `json:"title"`
		Color            string       `json:"color"`
		MemberRoomIDs    []string     `json:"memberRoomIds"`
		MemberAgentIDs   []string     `json:"memberAgentIds"`
		Paused           bool         `json:"paused"`
		PausedAt         string       `json:"pausedAt"`
		ArchivedAt       string       `json:"archivedAt"`
		MountedSlotCount int          `json:"mountedSlotCount"`
		SharedWikiRefs   []wikiRefSig `json:"sharedWikiRefs"`
	}
	type layoutNodeEntry struct {
		ID     string  `json:"id"`
		X      float64 `json:"x"`
		Y      float64 `json:"y"`
		Width  float64 `json:"width"`
		Height float64 `json:"height"`
	}
	type layoutGroupSig struct {
		ID      string   `json:"id"`
		Label   string   `json:"label"`
		X       float64  `json:"x"`
		Y       float64  `json:"y"`
		Width   float64  `json:"width"`
		Height  float64  `json:"height"`
		Color   string   `json:"color"`
		NodeIDs []string `json:"nodeIds"`
	}
	type layoutSig struct {
		Version  int               `json:"version"`
		ViewMode string            `json:"viewMode"`
		Viewport *Viewport         `json:"viewport"`
		Nodes    []layoutNodeEntry `json:"nodes"`
		Groups   []layoutGroupSig  `json:"groups"`
	}

	nodes := make([]nodeSig, 0, len(snap.Nodes))
	for _, n := range snap.Nodes {
		blocked := append([]string(nil), n.BlockedBy...)
		sort.Strings(blocked)
		triggers := make([]triggerSig, 0, len(n.Triggers))
		for _, tr := range n.Triggers {
			triggers = append(triggers, triggerSig{
				Source:         tr.Source,
				TargetRoomID:   tr.TargetRoomID,
				TargetAgentID:  tr.TargetAgentID,
				DeliveryTarget: tr.DeliveryTarget,
			})
		}
		sort.Slice(triggers, func(i, j int) bool {
			if triggers[i].Source != triggers[j].Source {
				return triggers[i].Source < triggers[j].Source
			}
			if triggers[i].TargetRoomID != triggers[j].TargetRoomID {
				return triggers[i].TargetRoomID < triggers[j].TargetRoomID
			}
			if triggers[i].TargetAgentID != triggers[j].TargetAgentID {
				return triggers[i].TargetAgentID < triggers[j].TargetAgentID
			}
			return triggers[i].DeliveryTarget < triggers[j].DeliveryTarget
		})
		nodes = append(nodes, nodeSig{
			ID:           n.ID,
			Kind:         string(n.Kind),
			RoomID:       n.RoomID,
			TaskID:       n.TaskID,
			ApprovalID:   n.ApprovalID,
			AgentID:      n.AgentID,
			ParentRoomID: n.ParentRoomID,
			AutomationID: n.AutomationID,
			BlockedBy:    blocked,
			Triggers:     triggers,
		})
	}
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].ID < nodes[j].ID })

	edges := make([]edgeSig, 0, len(snap.Edges))
	for _, e := range snap.Edges {
		edges = append(edges, edgeSig{
			ID:         e.ID,
			FromNodeID: e.FromNodeID,
			ToNodeID:   e.ToNodeID,
			Kind:       string(e.Kind),
			Label:      e.Label,
		})
	}
	sort.Slice(edges, func(i, j int) bool { return edges[i].ID < edges[j].ID })

	queueRules := make([]queueRuleSig, 0, len(snap.QueueRules))
	for _, r := range snap.QueueRules {
		queueRules = append(queueRules, queueRuleSig{
			RuleID:        r.RuleID,
			WaitForNodeID: r.WaitForNodeID,
			QueuedNodeID:  r.QueuedNodeID,
			Status:        string(r.Status),
		})
	}
	sort.Slice(queueRules, func(i, j int) bool { return queueRules[i].RuleID < queueRules[j].RuleID })

	wires := make([]wireSig, 0, len(snap.HandoffWires))
	for _, w := range snap.HandoffWires {
		pending := make([]pendingRunSig, 0, len(w.PendingRuns))
		for _, pr := range w.PendingRuns {
			pending = append(pending, pendingRunSig{
				OperationID:       pr.OperationID,
				ApprovalRequestID: pr.ApprovalRequestID,
				Status:            string(pr.Status),
				HopCount:          pr.HopCount,
			})
		}
		sort.Slice(pending, func(i, j int) bool { return pending[i].OperationID < pending[j].OperationID })
		wires = append(wires, wireSig{
			WireID:                w.WireID,
			OperationID:           w.OperationID,
			Source:                w.Source,
			Target:                w.Target,
			Trigger:               string(w.Trigger),
			HandoffPromptTemplate: w.HandoffPromptTemplate,
			RequireOwnerApproval:  w.RequireOwnerApproval,
			YouReview:             w.YouReview,
			SendBackLimit:         w.SendBackLimit,
			WorkflowTemplateID:    w.WorkflowTemplateID,
			SourceStepID:          w.SourceStepID,
			TargetStepID:          w.TargetStepID,
			HandIn:                w.HandIn,
			Enabled:               w.Enabled,
			MaxHops:               w.MaxHops,
			PendingRuns:           pending,
		})
	}
	sort.Slice(wires, func(i, j int) bool { return wires[i].WireID < wires[j].WireID })

	zones := make([]zoneSig, 0, len(snap.Zones))
	for _, z := range snap.Zones {
		rooms := append([]string(nil), z.MemberRoomIDs...)
		sort.Strings(rooms)
		agents := append([]string(nil), z.MemberAgentIDs...)
		sort.Strings(agents)
		refs := make([]wikiRefSig, 0, len(z.SharedWikiRefs))
		for _, ref := range z.SharedWikiRefs {
			refs = append(refs, wikiRefSig{
				RefID:       ref.RefID,
				Kind:        string(ref.Kind),
				DocumentID:  ref.DocumentID,
				WikiPageKey: ref.WikiPageKey,
				Title:       ref.Title,
				ReadOnly:    ref.ReadOnly,
			})
		}
		sort.Slice(refs, func(i, j int) bool {
			if refs[i].RefID != refs[j].RefID {
				return refs[i].RefID < refs[j].RefID
			}
			if refs[i].Kind != refs[j].Kind {
				return refs[i].Kind < refs[j].Kind
			}
			if refs[i].DocumentID != refs[j].DocumentID {
				return refs[i].DocumentID < refs[j].DocumentID
			}
			return refs[i].WikiPageKey < refs[j].WikiPageKey
		})
		pausedAt := ""
		if z.PausedAt != nil {
			pausedAt = z.PausedAt.UTC().Format(time.RFC3339Nano)
		}
		archivedAt := ""
		if z.ArchivedAt != nil {
			archivedAt = z.ArchivedAt.UTC().Format(time.RFC3339Nano)
		}
		zones = append(zones, zoneSig{
			ZoneID:           z.ZoneID,
			OperationID:      z.OperationID,
			Title:            z.Title,
			Color:            z.Color,
			MemberRoomIDs:    rooms,
			MemberAgentIDs:   agents,
			Paused:           z.Paused,
			PausedAt:         pausedAt,
			ArchivedAt:       archivedAt,
			MountedSlotCount: z.MountedSlotCount,
			SharedWikiRefs:   refs,
		})
	}
	sort.Slice(zones, func(i, j int) bool { return zones[i].ZoneID < zones[j].ZoneID })

	layoutNodes := make([]layoutNodeEntry, 0, len(snap.Layout.Nodes))
	for id, g := range snap.Layout.Nodes {
		layoutNodes = append(layoutNodes, layoutNodeEntry{
			ID:     id,
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		})
	}
	sort.Slice(layoutNodes, func(i, j int) bool { return layoutNodes[i].ID < layoutNodes[j].ID })

	layoutGroups := make([]layoutGroupSig, 0, len(snap.Layout.Groups))
	for _, g := range snap.Layout.Groups {
		nodeIDs := append([]string(nil), g.NodeIDs...)
		sort.Strings(nodeIDs)
		layoutGroups = append(layoutGroups, layoutGroupSig{
			ID:      g.ID,
			Label:   g.Label,
			X:       g.X,
			Y:       g.Y,
			Width:   g.Width,
			Height:  g.Height,
			Color:   g.Color,
			NodeIDs: nodeIDs,
		})
	}
	sort.Slice(layoutGroups, func(i, j int) bool { return layoutGroups[i].ID < layoutGroups[j].ID })

	payload := struct {
		Nodes        []nodeSig      `json:"nodes"`
		Edges        []edgeSig      `json:"edges"`
		QueueRules   []queueRuleSig `json:"queueRules"`
		HandoffWires []wireSig      `json:"handoffWires"`
		Zones        []zoneSig      `json:"zones"`
		Layout       layoutSig      `json:"layout"`
	}{
		Nodes:        nodes,
		Edges:        edges,
		QueueRules:   queueRules,
		HandoffWires: wires,
		Zones:        zones,
		Layout: layoutSig{
			Version:  snap.Layout.Version,
			ViewMode: string(snap.Layout.ViewMode),
			Viewport: snap.Layout.Viewport,
			Nodes:    layoutNodes,
			Groups:   layoutGroups,
		},
	}

	raw, _ := json.Marshal(payload)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (s *Service) buildSnapshotWithLayout(ctx context.Context, scope Scope, now time.Time, layout Layout) (Snapshot, error) {
	if s == nil || s.reader == nil || s.queue == nil || s.handoff == nil || s.zones == nil {
		return Snapshot{}, ErrUnavailable
	}
	raw, err := s.reader.LoadRawState(ctx, scope, now)
	if err != nil {
		return Snapshot{}, err
	}
	rules, err := s.queue.ListRulesForAccount(scope)
	if err != nil {
		return Snapshot{}, err
	}
	wires, err := s.handoff.listWiresForAccountWithVisible(ctx, scope, nil)
	if err != nil {
		return Snapshot{}, err
	}
	zones, err := s.zones.ListZonesForAccount(scope, false)
	if err != nil {
		return Snapshot{}, err
	}
	return BuildSnapshotWithWiresAndZones(now, raw, rules, wires, zones, layout), nil
}

// SaveLayoutConditional atomically validates, checks expectedToken (when
// non-empty) against a live snapshot built inside the cross-instance/cross-
// process shared layout file lock, persists the layout, and computes the
// authoritative post-save concurrency token before releasing the lock.
//
// When expectedToken is empty, executes a backward-compatible unconditional
// save under the exact same shared storage lock (so unconditional writers
// cannot race inside a conditional writer's read-check-write window) and
// returns the post-save concurrency token when snapshot dependencies are available.
func (s *Service) SaveLayoutConditional(
	ctx context.Context,
	scope Scope,
	input Layout,
	expectedToken string,
) (Layout, string, error) {
	if s == nil || s.store == nil {
		return Layout{}, "", ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return Layout{}, "", err
	}
	expectedToken = strings.TrimSpace(expectedToken)
	if expectedToken != "" && (s.reader == nil || s.queue == nil || s.handoff == nil || s.zones == nil) {
		return Layout{}, "", ErrUnavailable
	}

	now := s.now().UTC()
	normalized, encoded, err := prepareEncodedLayout(scope.TenantID, scope.AccountID, input, now)
	if err != nil {
		return Layout{}, "", err
	}

	var saved Layout
	var postSaveToken string
	lockErr := s.store.withLayoutLockCtx(ctx, scope.TenantID, scope.AccountID, func() error {
		if expectedToken != "" {
			existingLayout, loadErr := s.store.LoadLayout(scope.TenantID, scope.AccountID, now)
			if loadErr != nil {
				return loadErr
			}
			beforeSnap, snapErr := s.buildSnapshotWithLayout(ctx, scope, now, existingLayout)
			if snapErr != nil {
				return snapErr
			}
			currentToken := ComputeConcurrencyToken(beforeSnap)
			if currentToken != expectedToken {
				return &LayoutConflictError{CurrentToken: currentToken}
			}
		}

		if writeErr := s.store.writePreparedLayoutLocked(scope.TenantID, scope.AccountID, encoded); writeErr != nil {
			return writeErr
		}
		saved = cloneLayout(normalized)

		// Compute the true post-save concurrency token from a fresh live
		// snapshot built inside the same shared lock so the returned token
		// reflects both the committed layout and live visible topology.
		if s.reader != nil && s.queue != nil && s.handoff != nil && s.zones != nil {
			if afterSnap, snapErr := s.buildSnapshotWithLayout(ctx, scope, now, saved); snapErr == nil {
				postSaveToken = ComputeConcurrencyToken(afterSnap)
			}
		}
		return nil
	})
	if lockErr != nil {
		return Layout{}, "", lockErr
	}

	if s.publisher != nil {
		s.publisher(ctx, scope.TenantID)
	}
	return saved, postSaveToken, nil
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

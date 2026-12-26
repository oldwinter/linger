package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

type handoffWireEngine struct {
	store       *sidecarStore
	instanceID  string
	claimTTL    time.Duration
	lineageTTL  time.Duration
	cbMu        sync.RWMutex
	dispatchCB  HandoffDispatchCallback
	riskAssess  HandoffRiskAssessor
	lockChecker EnterpriseAutoReviewLockChecker
	publisher   EventPublisher
	logger      *slog.Logger
	now         func() time.Time
}

func newHandoffWireEngine(
	store *sidecarStore,
	dispatchCB HandoffDispatchCallback,
	riskAssessor HandoffRiskAssessor,
	lockChecker EnterpriseAutoReviewLockChecker,
	publisher EventPublisher,
	logger *slog.Logger,
	claimTTL time.Duration,
	now func() time.Time,
) *handoffWireEngine {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	if logger == nil {
		logger = slog.Default()
	}
	if claimTTL <= 0 {
		claimTTL = DefaultWakeClaimTTL
	}
	return &handoffWireEngine{
		store:       store,
		instanceID:  newRandomHexID("hwinst"),
		claimTTL:    claimTTL,
		lineageTTL:  DefaultHandoffLineageTTL,
		dispatchCB:  dispatchCB,
		riskAssess:  riskAssessor,
		lockChecker: lockChecker,
		publisher:   publisher,
		logger:      logger,
		now:         now,
	}
}

func (e *handoffWireEngine) SetDispatchCallback(cb HandoffDispatchCallback) {
	e.cbMu.Lock()
	e.dispatchCB = cb
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) HasDispatchCallback() bool {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.dispatchCB != nil
}

func (e *handoffWireEngine) getDispatchCallback() HandoffDispatchCallback {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.dispatchCB
}

func (e *handoffWireEngine) SetRiskAssessor(assessor HandoffRiskAssessor) {
	e.cbMu.Lock()
	e.riskAssess = assessor
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getRiskDependencies() (HandoffRiskAssessor, EnterpriseAutoReviewLockChecker) {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.riskAssess, e.lockChecker
}

func hasActiveHandoffClaim(run persistedHandoffRun, now time.Time) bool {
	return run.ClaimToken != "" && run.ClaimExpiresAt != nil && run.ClaimExpiresAt.After(now)
}

func validateHandoffPrompt(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("%w: handoffPromptTemplate must be valid UTF-8", ErrInvalidInput)
	}
	for _, r := range raw {
		if r == 0 || (unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t') {
			return "", fmt.Errorf("%w: handoffPromptTemplate contains illegal control characters", ErrInvalidInput)
		}
	}
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\r\n", "\n"))
	if trimmed == "" {
		return "", fmt.Errorf("%w: handoffPromptTemplate is required", ErrInvalidInput)
	}
	if utf8.RuneCountInString(trimmed) > MaxHandoffPromptRunes {
		return "", fmt.Errorf("%w: handoffPromptTemplate exceeds %d runes", ErrInvalidInput, MaxHandoffPromptRunes)
	}
	// Redact any embedded credentials before persisting or forwarding downstream.
	return SanitizeMultiline(trimmed, MaxHandoffPromptRunes), nil
}

func validateHandoffMaxHops(maxHops *int, defaultValue int) (int, error) {
	if maxHops == nil {
		return defaultValue, nil
	}
	if *maxHops < MinHandoffHops || *maxHops > MaxHandoffHops {
		return 0, fmt.Errorf("%w: maxHops must be between %d and %d", ErrInvalidInput, MinHandoffHops, MaxHandoffHops)
	}
	return *maxHops, nil
}

func resolveVisibleEndpointNode(visibleNodes map[string]Node, ep HandoffEndpoint) (Node, bool) {
	if visibleNodes == nil {
		return Node{}, true
	}
	norm := ep.Normalize()
	switch norm.Kind {
	case HandoffEndpointKindRoom:
		if n, ok := visibleNodes[RoomNodeID(norm.ID)]; ok {
			return n, true
		}
		if n, ok := visibleNodes[SideChatNodeID(norm.ID)]; ok {
			return n, true
		}
		return Node{}, false
	case HandoffEndpointKindAgent:
		n, ok := visibleNodes[AgentNodeID(norm.ID)]
		return n, ok
	case HandoffEndpointKindTask:
		n, ok := visibleNodes[TaskNodeID(norm.ID)]
		return n, ok
	default:
		return Node{}, false
	}
}

func isCanonicalNodeVisible(visibleNodes map[string]Node, canonical string) bool {
	if visibleNodes == nil {
		return true
	}
	if _, ok := visibleNodes[canonical]; ok {
		return true
	}
	if roomID, ok := strings.CutPrefix(canonical, "room:"); ok {
		if _, found := visibleNodes[SideChatNodeID(roomID)]; found {
			return true
		}
	}
	return false
}

func sanitizeCyclePathForCaller(path []string, visibleNodes map[string]Node) []string {
	out := make([]string, len(path))
	for i, node := range path {
		if isCanonicalNodeVisible(visibleNodes, node) {
			out[i] = node
		} else {
			out[i] = "[restricted-node]"
		}
	}
	return out
}

// ListWiresForAccount returns all handoff wires owned by scope.AccountID inside
// scope.TenantID in deterministic order.
func (e *handoffWireEngine) ListWiresForAccount(scope Scope) ([]HandoffWire, error) {
	var out []HandoffWire
	err := e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		out = make([]HandoffWire, 0, len(state.Wires))
		for _, w := range state.Wires {
			if w.AccountID == scope.AccountID {
				out = append(out, w.toDomain(scope.TenantID))
			}
		}
		sortHandoffWires(out)
		return nil
	})
	return out, err
}

// Create validates endpoint visibility, schema bounds, per-account idempotency,
// self-loops, and tenant-wide enabled DAG acyclicity under a cross-process
// advisory file lock before persisting a new live handoff wire.
func (e *handoffWireEngine) Create(
	ctx context.Context,
	scope Scope,
	input CreateHandoffWireInput,
	visibleNodes map[string]Node,
) (HandoffWireCreateResult, error) {
	opID := strings.TrimSpace(input.OperationID)
	if opID != "" && (len(opID) > MaxOperationIDLength || !operationIDPattern.MatchString(opID)) {
		return HandoffWireCreateResult{}, fmt.Errorf("%w: operationId must match ^[A-Za-z0-9][A-Za-z0-9._:-]*$ (max %d chars)", ErrInvalidInput, MaxOperationIDLength)
	}

	source := input.Source.Normalize()
	target := input.Target.Normalize()
	if !source.ValidSource() {
		return HandoffWireCreateResult{}, fmt.Errorf("%w: source must specify kind (room|agent|task) and valid id", ErrInvalidInput)
	}
	if !target.ValidTarget() {
		return HandoffWireCreateResult{}, fmt.Errorf("%w: target must specify kind (room|agent) and valid id", ErrInvalidInput)
	}
	trigger := HandoffTrigger(strings.TrimSpace(string(input.Trigger)))
	if !ValidHandoffTrigger(trigger) {
		return HandoffWireCreateResult{}, fmt.Errorf("%w: trigger must be on_complete or on_approval", ErrInvalidInput)
	}
	prompt, err := validateHandoffPrompt(input.HandoffPromptTemplate)
	if err != nil {
		return HandoffWireCreateResult{}, err
	}
	maxHops, err := validateHandoffMaxHops(input.MaxHops, DefaultHandoffHops)
	if err != nil {
		return HandoffWireCreateResult{}, err
	}
	requireApproval := true
	if input.RequireOwnerApproval != nil {
		requireApproval = *input.RequireOwnerApproval
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}

	// 1. Enforce caller visibility of BOTH endpoints FIRST so unprivileged
	// callers cannot probe invisible nodes via cycle or idempotency errors.
	if visibleNodes != nil {
		if _, ok := resolveVisibleEndpointNode(visibleNodes, source); !ok {
			return HandoffWireCreateResult{}, fmt.Errorf("%w: source %s", ErrNodeNotFound, source.CanonicalNodeID())
		}
		if _, ok := resolveVisibleEndpointNode(visibleNodes, target); !ok {
			return HandoffWireCreateResult{}, fmt.Errorf("%w: target %s", ErrNodeNotFound, target.CanonicalNodeID())
		}
	}

	// 2. Reject self-loops immediately (even when created disabled).
	if source.CanonicalNodeID() == target.CanonicalNodeID() {
		nodeID := source.CanonicalNodeID()
		return HandoffWireCreateResult{}, &WireCycleError{
			SelfLoop: true,
			Path:     []string{nodeID, nodeID},
		}
	}

	var result HandoffWireCreateResult
	err = e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}

		// 3. Per-account idempotency check when operationId is supplied.
		if opID != "" {
			for _, existing := range state.Wires {
				if existing.AccountID != scope.AccountID || existing.OperationID != opID {
					continue
				}
				if existing.Source.Normalize() == source &&
					existing.Target.Normalize() == target &&
					existing.Trigger == trigger &&
					existing.HandoffPromptTemplate == prompt &&
					existing.RequireOwnerApproval == requireApproval &&
					existing.Enabled == enabled &&
					clampHandoffHops(existing.MaxHops) == maxHops {
					result = HandoffWireCreateResult{
						Wire:             existing.toDomain(scope.TenantID),
						IdempotentReplay: true,
					}
					return nil
				}
				return ErrIdempotencyConflict
			}
		}

		// 4. Reject duplicate (account, source, target, trigger) wire.
		for _, existing := range state.Wires {
			if existing.AccountID != scope.AccountID {
				continue
			}
			if existing.Source.Normalize() == source &&
				existing.Target.Normalize() == target &&
				existing.Trigger == trigger {
				return ErrDuplicateHandoffWire
			}
		}

		// 5. Tenant-wide DAG cycle detection under atomic lock for enabled wires.
		if enabled {
			if cycle := findWireCyclePath(state.Wires, "", source.CanonicalNodeID(), target.CanonicalNodeID()); len(cycle) > 0 {
				return &WireCycleError{
					SelfLoop: false,
					Path:     sanitizeCyclePathForCaller(cycle, visibleNodes),
				}
			}
		}

		// 6. Bound total active wires per tenant.
		if len(state.Wires) >= MaxHandoffWiresPerTenant {
			return fmt.Errorf("%w: tenant handoff wire cap (%d) reached", ErrWireLimitExceeded, MaxHandoffWiresPerTenant)
		}

		now := e.now().UTC()
		created := persistedHandoffWire{
			WireID:                newRandomHexID("hwire"),
			AccountID:             scope.AccountID,
			HumanActorID:          scope.HumanActorID,
			OperationID:           opID,
			Source:                source,
			Target:                target,
			Trigger:               trigger,
			HandoffPromptTemplate: prompt,
			RequireOwnerApproval:  requireApproval,
			Enabled:               enabled,
			MaxHops:               maxHops,
			CreatedAt:             now,
			UpdatedAt:             now,
		}
		state.Wires = append(state.Wires, created)
		if err := e.store.writeHandoffStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		result = HandoffWireCreateResult{
			Wire:             created.toDomain(scope.TenantID),
			IdempotentReplay: false,
		}
		return nil
	})
	if err != nil {
		return HandoffWireCreateResult{}, err
	}

	if !result.IdempotentReplay {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return result, nil
}

// Update mutates an owned handoff wire under cross-process locking, re-running
// tenant-wide DAG cycle checks whenever enabling or mutating endpoints, and
// applying Cut-to-Cancel when transitioning enabled true -> false.
func (e *handoffWireEngine) Update(
	ctx context.Context,
	scope Scope,
	wireID string,
	input UpdateHandoffWireInput,
	visibleNodes map[string]Node,
) (HandoffWireUpdateResult, error) {
	wireID = strings.TrimSpace(wireID)
	if !validOpaqueID(wireID, 128) {
		return HandoffWireUpdateResult{}, fmt.Errorf("%w: wireId is invalid", ErrInvalidInput)
	}
	if input.Source == nil &&
		input.Target == nil &&
		input.Trigger == nil &&
		input.HandoffPromptTemplate == nil &&
		input.RequireOwnerApproval == nil &&
		input.Enabled == nil &&
		input.MaxHops == nil {
		return HandoffWireUpdateResult{}, fmt.Errorf("%w: at least one field must be provided for update", ErrInvalidInput)
	}

	var nextSource *HandoffEndpoint
	if input.Source != nil {
		s := input.Source.Normalize()
		if !s.ValidSource() {
			return HandoffWireUpdateResult{}, fmt.Errorf("%w: source must specify kind (room|agent|task) and valid id", ErrInvalidInput)
		}
		if visibleNodes != nil {
			if _, ok := resolveVisibleEndpointNode(visibleNodes, s); !ok {
				return HandoffWireUpdateResult{}, fmt.Errorf("%w: source %s", ErrNodeNotFound, s.CanonicalNodeID())
			}
		}
		nextSource = &s
	}
	var nextTarget *HandoffEndpoint
	if input.Target != nil {
		t := input.Target.Normalize()
		if !t.ValidTarget() {
			return HandoffWireUpdateResult{}, fmt.Errorf("%w: target must specify kind (room|agent) and valid id", ErrInvalidInput)
		}
		if visibleNodes != nil {
			if _, ok := resolveVisibleEndpointNode(visibleNodes, t); !ok {
				return HandoffWireUpdateResult{}, fmt.Errorf("%w: target %s", ErrNodeNotFound, t.CanonicalNodeID())
			}
		}
		nextTarget = &t
	}
	var nextTrigger *HandoffTrigger
	if input.Trigger != nil {
		tr := HandoffTrigger(strings.TrimSpace(string(*input.Trigger)))
		if !ValidHandoffTrigger(tr) {
			return HandoffWireUpdateResult{}, fmt.Errorf("%w: trigger must be on_complete or on_approval", ErrInvalidInput)
		}
		nextTrigger = &tr
	}
	var nextPrompt *string
	if input.HandoffPromptTemplate != nil {
		p, err := validateHandoffPrompt(*input.HandoffPromptTemplate)
		if err != nil {
			return HandoffWireUpdateResult{}, err
		}
		nextPrompt = &p
	}
	var nextMaxHops *int
	if input.MaxHops != nil {
		mh, err := validateHandoffMaxHops(input.MaxHops, DefaultHandoffHops)
		if err != nil {
			return HandoffWireUpdateResult{}, err
		}
		nextMaxHops = &mh
	}

	var result HandoffWireUpdateResult
	err := e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := -1
		for i := range state.Wires {
			if state.Wires[i].WireID == wireID && state.Wires[i].AccountID == scope.AccountID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return ErrWireNotFound
		}

		candidate := state.Wires[idx]
		prevEnabled := candidate.Enabled
		if nextSource != nil {
			candidate.Source = *nextSource
		}
		if nextTarget != nil {
			candidate.Target = *nextTarget
		}
		if nextTrigger != nil {
			candidate.Trigger = *nextTrigger
		}
		if nextPrompt != nil {
			candidate.HandoffPromptTemplate = *nextPrompt
		}
		if input.RequireOwnerApproval != nil {
			candidate.RequireOwnerApproval = *input.RequireOwnerApproval
		}
		if input.Enabled != nil {
			candidate.Enabled = *input.Enabled
		}
		if nextMaxHops != nil {
			candidate.MaxHops = *nextMaxHops
		}

		// Self-loop check on updated endpoints.
		if candidate.Source.CanonicalNodeID() == candidate.Target.CanonicalNodeID() {
			nodeID := candidate.Source.CanonicalNodeID()
			return &WireCycleError{SelfLoop: true, Path: []string{nodeID, nodeID}}
		}

		// Duplicate wire check against caller's other wires.
		for i, other := range state.Wires {
			if i == idx || other.AccountID != scope.AccountID {
				continue
			}
			if other.Source.Normalize() == candidate.Source.Normalize() &&
				other.Target.Normalize() == candidate.Target.Normalize() &&
				other.Trigger == candidate.Trigger {
				return ErrDuplicateHandoffWire
			}
		}

		// Re-run tenant-wide DAG cycle detection whenever resulting wire is enabled.
		if candidate.Enabled {
			if cycle := findWireCyclePath(state.Wires, wireID, candidate.Source.CanonicalNodeID(), candidate.Target.CanonicalNodeID()); len(cycle) > 0 {
				return &WireCycleError{
					SelfLoop: false,
					Path:     sanitizeCyclePathForCaller(cycle, visibleNodes),
				}
			}
		}

		now := e.now().UTC()
		var cancelledPending, untouchedDownstream int
		if prevEnabled && !candidate.Enabled {
			targetRunning := isEndpointNodeWorking(visibleNodes, candidate.Target)
			cancelledPending, untouchedDownstream = cutWirePendingRuns(&candidate, targetRunning, now)
		}
		candidate.UpdatedAt = now
		candidate.Runs = trimPersistedHandoffRuns(candidate.Runs, MaxTerminalHandoffRunsRetained)
		state.Wires[idx] = candidate

		if err := e.store.writeHandoffStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		result = HandoffWireUpdateResult{
			Wire:                            candidate.toDomain(scope.TenantID),
			CancelledPendingCount:           cancelledPending,
			UntouchedRunningDownstreamCount: untouchedDownstream,
		}
		return nil
	})
	if err != nil {
		return HandoffWireUpdateResult{}, err
	}

	e.publishUpdate(ctx, scope.TenantID)
	return result, nil
}

// Delete applies Cut-to-Cancel to all pending queued/awaiting_approval runs on
// wireID, leaves already-dispatched independent downstream executions untouched,
// removes the wire, and records a per-account tombstone so stale approval calls
// fail closed with ErrWireCut.
func (e *handoffWireEngine) Delete(
	ctx context.Context,
	scope Scope,
	wireID string,
	visibleNodes map[string]Node,
) (DeleteHandoffWireResult, error) {
	wireID = strings.TrimSpace(wireID)
	if !validOpaqueID(wireID, 128) {
		return DeleteHandoffWireResult{}, fmt.Errorf("%w: wireId is invalid", ErrInvalidInput)
	}

	var result DeleteHandoffWireResult
	err := e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := -1
		for i := range state.Wires {
			if state.Wires[i].WireID == wireID && state.Wires[i].AccountID == scope.AccountID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return ErrWireNotFound
		}

		now := e.now().UTC()
		target := state.Wires[idx]
		targetRunning := isEndpointNodeWorking(visibleNodes, target.Target)
		cancelledPending, untouchedDownstream := cutWirePendingRuns(&target, targetRunning, now)

		state.Wires = append(state.Wires[:idx], state.Wires[idx+1:]...)
		state.DeletedTombstones = append(state.DeletedTombstones, persistedDeletedWire{
			WireID:         target.WireID,
			AccountID:      target.AccountID,
			DeletedAt:      now,
			LastRunReceipt: cloneHandoffRunReceipt(target.LastRunReceipt),
		})

		if err := e.store.writeHandoffStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		result = DeleteHandoffWireResult{
			WireID:                          target.WireID,
			Deleted:                         true,
			CancelledPendingCount:           cancelledPending,
			UntouchedRunningDownstreamCount: untouchedDownstream,
			LastRunReceipt:                  cloneHandoffRunReceipt(target.LastRunReceipt),
		}
		return nil
	})
	if err != nil {
		return DeleteHandoffWireResult{}, err
	}

	e.publishUpdate(ctx, scope.TenantID)
	return result, nil
}

// cutWirePendingRuns transitions all unclaimed queued and awaiting_approval runs
// on wire to cancelled with reasonCode "wire_cut", while leaving already-dispatched
// (and actively mid-flight) downstream executions untouched and honestly counted.
func cutWirePendingRuns(wire *persistedHandoffWire, targetRunning bool, now time.Time) (cancelledPending int, untouchedDownstream int) {
	var (
		lastCancelledOpID  string
		lastCancelledHop   int
		lastCancelledChain string
	)
	for i := range wire.Runs {
		r := &wire.Runs[i]
		switch r.Status {
		case HandoffRunStatusQueued, HandoffRunStatusAwaitingApproval:
			if hasActiveHandoffClaim(*r, now) {
				// Delivery is actively in flight in Phase 2; never abort an already-launched downstream execution.
				untouchedDownstream++
				continue
			}
			r.Status = HandoffRunStatusCancelled
			r.ReasonCode = "wire_cut"
			r.Message = "Cancelled because handoff wire was cut or disabled"
			r.CancelledAt = &now
			r.UpdatedAt = now
			r.ClaimToken = ""
			r.ClaimOwner = ""
			r.ClaimExpiresAt = nil
			cancelledPending++
			lastCancelledOpID = r.OperationID
			lastCancelledHop = r.HopCount
			lastCancelledChain = r.ChainID
		case HandoffRunStatusDispatched:
			untouchedDownstream++
		}
	}
	if untouchedDownstream == 0 && targetRunning && wire.LastRunReceipt != nil && wire.LastRunReceipt.Status == HandoffRunStatusDispatched {
		untouchedDownstream = 1
	}
	if cancelledPending > 0 {
		msg := fmt.Sprintf("Wire cut: cancelled %d pending handoff(s); %d already-dispatched downstream execution(s) left untouched",
			cancelledPending, untouchedDownstream)
		receipt := HandoffRunReceipt{
			OperationID: lastCancelledOpID,
			Status:      HandoffRunStatusCancelled,
			HopCount:    lastCancelledHop,
			ChainID:     lastCancelledChain,
			ReasonCode:  "wire_cut",
			Message:     msg,
			UpdatedAt:   now,
		}
		wire.LastRunReceipt = &receipt
	}
	return cancelledPending, untouchedDownstream
}

func isEndpointNodeWorking(visibleNodes map[string]Node, ep HandoffEndpoint) bool {
	if visibleNodes == nil {
		return false
	}
	node, ok := resolveVisibleEndpointNode(visibleNodes, ep)
	return ok && node.Status == NodeStatusWorking
}

type claimedHandoffCandidate struct {
	wire         HandoffWire
	operationID  string
	chainID      string
	hopCount     int
	visitedNodes []string
	claimToken   string
	triggeredAt  time.Time
}

type phase2HandoffOutcome struct {
	candidate         claimedHandoffCandidate
	status            HandoffRunStatus
	approvalRequestID string
	reasonCode        string
	message           string
	riskFlags         []string
	err               error
}

// TriggerHandoff evaluates all enabled handoff wires matching (event.Source, event.Trigger)
// inside event.TenantID. It strictly enforces (wireId, operationId) and sourceEventID
// idempotency, runtime visitedNodeIds cycle detection, hard maxHops <= 5 caps,
// fail-closed owner-approval / cross-trust-domain gating, and live target authorization.
func (e *handoffWireEngine) TriggerHandoff(ctx context.Context, event HandoffTriggerEvent) ([]HandoffRunReceipt, error) {
	tenantID := strings.TrimSpace(event.TenantID)
	source := event.Source.Normalize()
	trigger := HandoffTrigger(strings.TrimSpace(string(event.Trigger)))
	if tenantID == "" || !source.ValidSource() || !ValidHandoffTrigger(trigger) {
		return nil, nil
	}
	sourceEventID := strings.TrimSpace(event.SourceEventID)
	explicitOpID := strings.TrimSpace(event.OperationID)
	if explicitOpID != "" && (len(explicitOpID) > MaxOperationIDLength || !operationIDPattern.MatchString(explicitOpID)) {
		return nil, fmt.Errorf("%w: trigger operationId is invalid", ErrInvalidInput)
	}

	var (
		immediateReceipts []HandoffRunReceipt
		candidates        []claimedHandoffCandidate
		mutatedInPhase1   bool
	)

	// Phase 1: Atomically inspect matching enabled wires, enforce idempotency,
	// enforce runtime cycle + hop<=5 circuit breakers, and persist claimed queued
	// runs under cross-process flock.
	err := e.store.withWireLock(tenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		state.ActiveLineage = pruneExpiredActiveLineage(state.ActiveLineage, now, e.lineageTTL)

		sourceKey := source.CanonicalNodeID()
		consumedLineageAccounts := make(map[string]struct{})

		for i := range state.Wires {
			w := &state.Wires[i]
			if !w.Enabled {
				continue
			}
			if w.Source.Normalize() != source || w.Trigger != trigger {
				continue
			}

			opID := deriveTriggerOperationID(w.WireID, trigger, sourceEventID, explicitOpID)

			// Strict idempotency on (wireId, operationId) and (wireId, sourceEventID).
			if hasExistingHandoffRun(w.Runs, opID, sourceEventID) {
				continue
			}

			// Resolve incoming lineage (explicit event lineage or persisted active target lineage).
			lineage := resolveIncomingLineage(event.Lineage, state.ActiveLineage, w.AccountID, sourceKey)
			if event.Lineage == nil {
				consumedLineageAccounts[w.AccountID] = struct{}{}
			}
			visited := appendUnique(append([]string(nil), lineage.VisitedNodeIDs...), sourceKey)
			incomingHop := max(0, lineage.HopCount)
			nextHop := incomingHop + 1
			effectiveMax := clampHandoffHops(w.MaxHops)
			targetKey := w.Target.CanonicalNodeID()

			// Defense-in-depth runtime cycle guard (even if wire graph changed mid-flight).
			if containsString(visited, targetKey) {
				msg := fmt.Sprintf("Handoff halted: target %s already visited in lineage chain %s", targetKey, lineage.ChainID)
				run := persistedHandoffRun{
					OperationID:    opID,
					SourceEventID:  sourceEventID,
					Status:         HandoffRunStatusBlockedCycle,
					ChainID:        lineage.ChainID,
					HopCount:       nextHop,
					VisitedNodeIDs: visited,
					ReasonCode:     "runtime_cycle_detected",
					Message:        SanitizeSingleLine(msg, MaxSummaryRunes),
					CreatedAt:      now,
					UpdatedAt:      now,
				}
				rec := run.toReceipt()
				w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				immediateReceipts = append(immediateReceipts, rec)
				mutatedInPhase1 = true
				continue
			}

			// Hard runtime hop cap: strictly enforce hopCount < min(wire.MaxHops, 5)
			// so hop 6 is NEVER dispatched.
			if incomingHop >= effectiveMax {
				msg := fmt.Sprintf("Handoff halted at hop %d: exceeds maxHops limit (%d)", nextHop, effectiveMax)
				run := persistedHandoffRun{
					OperationID:    opID,
					SourceEventID:  sourceEventID,
					Status:         HandoffRunStatusBlockedMaxHops,
					ChainID:        lineage.ChainID,
					HopCount:       nextHop,
					VisitedNodeIDs: visited,
					ReasonCode:     "max_hops_exceeded",
					Message:        SanitizeSingleLine(msg, MaxSummaryRunes),
					CreatedAt:      now,
					UpdatedAt:      now,
				}
				rec := run.toReceipt()
				w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				immediateReceipts = append(immediateReceipts, rec)
				mutatedInPhase1 = true
				continue
			}

			// Claim candidate run under flock before running risk evaluation / dispatch outside flock.
			token := newRandomHexID("hwclaim")
			exp := now.Add(e.claimTTL)
			run := persistedHandoffRun{
				OperationID:    opID,
				SourceEventID:  sourceEventID,
				Status:         HandoffRunStatusQueued,
				ChainID:        lineage.ChainID,
				HopCount:       nextHop,
				VisitedNodeIDs: visited,
				PromptRendered: SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes),
				Message:        "Queued for risk evaluation and handoff dispatch",
				CreatedAt:      now,
				UpdatedAt:      now,
				ClaimToken:     token,
				ClaimOwner:     e.instanceID,
				ClaimExpiresAt: &exp,
			}
			rec := run.toReceipt()
			w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			mutatedInPhase1 = true

			candidates = append(candidates, claimedHandoffCandidate{
				wire:         w.toDomain(tenantID),
				operationID:  opID,
				chainID:      lineage.ChainID,
				hopCount:     nextHop,
				visitedNodes: visited,
				claimToken:   token,
				triggeredAt:  now,
			})
		}

		// Consume active lineage entries on sourceKey after all matching wires
		// for this event have captured it, so unrelated future runs on sourceKey
		// start fresh while fan-out wires from the same event share the chain.
		if len(consumedLineageAccounts) > 0 {
			state.ActiveLineage = consumeActiveLineage(state.ActiveLineage, consumedLineageAccounts, sourceKey)
		}

		if mutatedInPhase1 {
			return e.store.writeHandoffStateUnlocked(tenantID, state)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	if len(candidates) == 0 {
		if mutatedInPhase1 {
			e.publishUpdate(ctx, tenantID)
		}
		return immediateReceipts, nil
	}

	// Phase 2: Outside flock, evaluate risk/cross-trust gate and dispatch only
	// when explicitly safe (or suspend into awaiting_approval / needs_you).
	assessor, lockChecker := e.getRiskDependencies()
	dispatchCB := e.getDispatchCallback()

	outcomes := make([]phase2HandoffOutcome, 0, len(candidates))
	var errs []error
	for _, cand := range candidates {
		risk := EvaluateHandoffRisk(ctx, assessor, lockChecker, HandoffRiskRequest{
			TenantID:     tenantID,
			AccountID:    cand.wire.AccountID,
			HumanActorID: cand.wire.HumanActorID,
			Wire:         cand.wire,
			OperationID:  cand.operationID,
			ChainID:      cand.chainID,
			HopCount:     cand.hopCount,
		})
		if risk.RequiresOwnerApproval {
			approvalID := newRandomHexID("hwapr")
			reason := risk.ReasonCode
			if reason == "" {
				reason = "owner_approval_required"
			}
			msg := risk.Explanation
			if msg == "" {
				msg = "Awaiting explicit owner approval before dispatching handoff"
			}
			outcomes = append(outcomes, phase2HandoffOutcome{
				candidate:         cand,
				status:            HandoffRunStatusAwaitingApproval,
				approvalRequestID: approvalID,
				reasonCode:        reason,
				message:           SanitizeSingleLine(msg, MaxSummaryRunes),
				riskFlags:         risk.Flags,
			})
			continue
		}

		if dispatchCB == nil {
			errUnavail := fmt.Errorf("%w: handoff dispatch callback is not configured", ErrUnavailable)
			errs = append(errs, errUnavail)
			outcomes = append(outcomes, phase2HandoffOutcome{
				candidate:  cand,
				status:     HandoffRunStatusFailed,
				reasonCode: "dispatcher_unavailable",
				message:    "Handoff dispatcher is unavailable",
				err:        errUnavail,
			})
			continue
		}

		dispatchErr := dispatchCB(ctx, HandoffDispatchEvent{
			TenantID:       tenantID,
			AccountID:      cand.wire.AccountID,
			HumanActorID:   cand.wire.HumanActorID,
			WireID:         cand.wire.WireID,
			OperationID:    cand.operationID,
			Source:         cand.wire.Source,
			Target:         cand.wire.Target,
			Trigger:        cand.wire.Trigger,
			Prompt:         cand.wire.HandoffPromptTemplate,
			ChainID:        cand.chainID,
			HopCount:       cand.hopCount,
			MaxHops:        cand.wire.MaxHops,
			VisitedNodeIDs: append([]string(nil), cand.visitedNodes...),
			TriggeredAt:    cand.triggeredAt,
		})
		if dispatchErr != nil {
			errs = append(errs, dispatchErr)
			reasonCode, msg := classifyHandoffDispatchError(dispatchErr)
			e.logger.WarnContext(ctx, "ops_canvas.handoff_dispatch_failed",
				"tenant_id", tenantID,
				"wire_id", cand.wire.WireID,
				"operation_id", cand.operationID,
				"reason_code", reasonCode,
				"error", dispatchErr,
			)
			outcomes = append(outcomes, phase2HandoffOutcome{
				candidate:  cand,
				status:     HandoffRunStatusFailed,
				reasonCode: reasonCode,
				message:    msg,
				err:        dispatchErr,
			})
			continue
		}

		outcomes = append(outcomes, phase2HandoffOutcome{
			candidate: cand,
			status:    HandoffRunStatusDispatched,
			message:   fmt.Sprintf("Dispatched handoff to %s (hop %d/%d)", cand.wire.Target.CanonicalNodeID(), cand.hopCount, cand.wire.MaxHops),
		})
	}

	// Phase 3: Re-acquire flock, verify wire and ClaimToken ownership, commit
	// final receipts, and propagate active lineage on dispatched targets.
	finalReceipts := append([]HandoffRunReceipt(nil), immediateReceipts...)
	commitErr := e.store.withWireLock(tenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		changed := false

		for _, outcome := range outcomes {
			wireIdx := findWireIndexByID(state.Wires, outcome.candidate.wire.WireID)
			if wireIdx < 0 {
				continue
			}
			w := &state.Wires[wireIdx]
			runIdx := findRunIndexByOpID(w.Runs, outcome.candidate.operationID)
			if runIdx < 0 {
				continue
			}
			r := &w.Runs[runIdx]
			if r.ClaimToken != outcome.candidate.claimToken {
				continue
			}
			// If wire was disabled while awaiting risk evaluation and we did NOT
			// dispatch yet, honor Cut-to-Cancel cleanly.
			if !w.Enabled && outcome.status == HandoffRunStatusAwaitingApproval {
				r.Status = HandoffRunStatusCancelled
				r.ReasonCode = "wire_cut"
				r.Message = "Cancelled because handoff wire was disabled"
				r.CancelledAt = &now
				r.UpdatedAt = now
				r.ClaimToken = ""
				r.ClaimOwner = ""
				r.ClaimExpiresAt = nil
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				finalReceipts = append(finalReceipts, rec)
				changed = true
				continue
			}

			r.Status = outcome.status
			r.ApprovalRequestID = outcome.approvalRequestID
			r.ReasonCode = outcome.reasonCode
			r.Message = SanitizeSingleLine(outcome.message, MaxSummaryRunes)
			if len(outcome.riskFlags) > 0 {
				r.RiskFlags = append([]string(nil), outcome.riskFlags...)
			}
			r.UpdatedAt = now
			r.ClaimToken = ""
			r.ClaimOwner = ""
			r.ClaimExpiresAt = nil
			if outcome.status == HandoffRunStatusDispatched {
				ts := now
				r.DispatchedAt = &ts
				targetKey := w.Target.CanonicalNodeID()
				propagatedVisited := appendUnique(append([]string(nil), r.VisitedNodeIDs...), targetKey)
				state.ActiveLineage = upsertActiveLineage(state.ActiveLineage, persistedActiveLineage{
					AccountID:      w.AccountID,
					NodeKey:        targetKey,
					ChainID:        r.ChainID,
					HopCount:       r.HopCount,
					VisitedNodeIDs: propagatedVisited,
					SourceWireID:   w.WireID,
					UpdatedAt:      now,
				})
			}

			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			finalReceipts = append(finalReceipts, rec)
			changed = true
		}

		if !changed {
			return nil
		}
		return e.store.writeHandoffStateUnlocked(tenantID, state)
	})
	if commitErr != nil {
		errs = append(errs, commitErr)
	}

	e.publishUpdate(ctx, tenantID)
	return finalReceipts, errors.Join(errs...)
}

// ApproveRun authorizes and dispatches a suspended awaiting_approval handoff run.
// It fails closed if the wire was cut/deleted (ErrWireCut), disabled (ErrWireDisabled),
// exceeds current maxHops/visitedNodeIds limits, or fails live target authorization.
func (e *handoffWireEngine) ApproveRun(
	ctx context.Context,
	scope Scope,
	wireID, operationID string,
) (HandoffWireDecisionResult, error) {
	wireID = strings.TrimSpace(wireID)
	operationID = strings.TrimSpace(operationID)
	if !validOpaqueID(wireID, 128) {
		return HandoffWireDecisionResult{}, fmt.Errorf("%w: wireId is invalid", ErrInvalidInput)
	}
	if operationID == "" || len(operationID) > MaxOperationIDLength || !operationIDPattern.MatchString(operationID) {
		return HandoffWireDecisionResult{}, fmt.Errorf("%w: operationId is invalid", ErrInvalidInput)
	}

	var (
		replayResult *HandoffWireDecisionResult
		claimed      *claimedHandoffCandidate
		blockedErr   error
		blockedDirty bool
	)

	// Phase 1: Validate ownership, wire enabled state, hop/cycle invariants, and
	// claim the awaiting_approval run under cross-process flock.
	err := e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()

		wireIdx := -1
		for i := range state.Wires {
			if state.Wires[i].WireID == wireID && state.Wires[i].AccountID == scope.AccountID {
				wireIdx = i
				break
			}
		}
		if wireIdx < 0 {
			if hasDeletedWireTombstone(state.DeletedTombstones, wireID, scope.AccountID) {
				return ErrWireCut
			}
			return ErrWireNotFound
		}

		w := &state.Wires[wireIdx]
		if !w.Enabled {
			return ErrWireDisabled
		}
		runIdx := findRunIndexByOpID(w.Runs, operationID)
		if runIdx < 0 {
			return ErrHandoffRunNotFound
		}
		r := &w.Runs[runIdx]

		switch r.Status {
		case HandoffRunStatusDispatched:
			res := HandoffWireDecisionResult{
				Wire:             w.toDomain(scope.TenantID),
				Receipt:          r.toReceipt(),
				IdempotentReplay: true,
			}
			replayResult = &res
			return nil
		case HandoffRunStatusCancelled:
			return ErrWireCut
		case HandoffRunStatusAwaitingApproval:
			// proceed
		default:
			return ErrHandoffRunNotAwaitingReview
		}

		if hasActiveHandoffClaim(*r, now) {
			return ErrHandoffRunInFlight
		}

		// Re-check runtime cycle & hop cap in case maxHops was tightened while pending.
		effectiveMax := clampHandoffHops(w.MaxHops)
		targetKey := w.Target.CanonicalNodeID()
		if containsString(r.VisitedNodeIDs, targetKey) {
			r.Status = HandoffRunStatusBlockedCycle
			r.ReasonCode = "runtime_cycle_detected"
			r.Message = SanitizeSingleLine(fmt.Sprintf("Approval blocked: target %s already visited in chain %s", targetKey, r.ChainID), MaxSummaryRunes)
			r.UpdatedAt = now
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			blockedErr = &WireCycleError{Path: append(append([]string(nil), r.VisitedNodeIDs...), targetKey)}
			blockedDirty = true
			return nil
		}
		if r.HopCount > effectiveMax {
			r.Status = HandoffRunStatusBlockedMaxHops
			r.ReasonCode = "max_hops_exceeded"
			r.Message = SanitizeSingleLine(fmt.Sprintf("Approval blocked at hop %d: exceeds maxHops limit (%d)", r.HopCount, effectiveMax), MaxSummaryRunes)
			r.UpdatedAt = now
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			blockedErr = fmt.Errorf("%w: hop %d exceeds limit %d", ErrMaxHopsExceeded, r.HopCount, effectiveMax)
			blockedDirty = true
			return nil
		}

		token := newRandomHexID("hwclaim")
		exp := now.Add(e.claimTTL)
		r.Status = HandoffRunStatusQueued
		r.ClaimToken = token
		r.ClaimOwner = e.instanceID
		r.ClaimExpiresAt = &exp
		r.UpdatedAt = now
		w.UpdatedAt = now

		if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
			return writeErr
		}
		claimed = &claimedHandoffCandidate{
			wire:         w.toDomain(scope.TenantID),
			operationID:  r.OperationID,
			chainID:      r.ChainID,
			hopCount:     r.HopCount,
			visitedNodes: append([]string(nil), r.VisitedNodeIDs...),
			claimToken:   token,
			triggeredAt:  now,
		}
		return nil
	})
	if err != nil {
		return HandoffWireDecisionResult{}, err
	}
	if blockedDirty {
		e.publishUpdate(ctx, scope.TenantID)
		return HandoffWireDecisionResult{}, blockedErr
	}
	if replayResult != nil {
		return *replayResult, nil
	}

	// Phase 2: Deliver approved handoff outside flock with live target authorization.
	dispatchCB := e.getDispatchCallback()
	var dispatchErr error
	if dispatchCB == nil {
		dispatchErr = fmt.Errorf("%w: handoff dispatch callback is not configured", ErrUnavailable)
	} else {
		dispatchErr = dispatchCB(ctx, HandoffDispatchEvent{
			TenantID:       scope.TenantID,
			AccountID:      scope.AccountID,
			HumanActorID:   scope.HumanActorID,
			WireID:         claimed.wire.WireID,
			OperationID:    claimed.operationID,
			Source:         claimed.wire.Source,
			Target:         claimed.wire.Target,
			Trigger:        claimed.wire.Trigger,
			Prompt:         claimed.wire.HandoffPromptTemplate,
			ChainID:        claimed.chainID,
			HopCount:       claimed.hopCount,
			MaxHops:        claimed.wire.MaxHops,
			VisitedNodeIDs: append([]string(nil), claimed.visitedNodes...),
			TriggeredAt:    claimed.triggeredAt,
		})
	}

	// Phase 3: Commit final dispatched/failed status under flock.
	var finalResult HandoffWireDecisionResult
	commitErr := e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		wireIdx := findWireIndexByID(state.Wires, claimed.wire.WireID)
		if wireIdx < 0 {
			return ErrWireCut
		}
		w := &state.Wires[wireIdx]
		runIdx := findRunIndexByOpID(w.Runs, claimed.operationID)
		if runIdx < 0 {
			return ErrHandoffRunNotFound
		}
		r := &w.Runs[runIdx]
		if r.ClaimToken != claimed.claimToken {
			return ErrHandoffRunInFlight
		}

		r.ClaimToken = ""
		r.ClaimOwner = ""
		r.ClaimExpiresAt = nil
		r.UpdatedAt = now

		if dispatchErr != nil {
			reasonCode, msg := classifyHandoffDispatchError(dispatchErr)
			if errors.Is(dispatchErr, ErrWakeUnauthorized) || errors.Is(dispatchErr, ErrWakeTargetUnavailable) {
				r.Status = HandoffRunStatusFailed
			} else {
				// Preserve awaiting_approval on transient errors so owner can retry safely.
				r.Status = HandoffRunStatusAwaitingApproval
			}
			r.ReasonCode = reasonCode
			r.Message = msg
		} else {
			ts := now
			r.Status = HandoffRunStatusDispatched
			r.ReasonCode = "owner_approved"
			r.Message = SanitizeSingleLine(fmt.Sprintf("Approved by owner and dispatched to %s (hop %d/%d)", w.Target.CanonicalNodeID(), r.HopCount, clampHandoffHops(w.MaxHops)), MaxSummaryRunes)
			r.DispatchedAt = &ts

			targetKey := w.Target.CanonicalNodeID()
			propagatedVisited := appendUnique(append([]string(nil), r.VisitedNodeIDs...), targetKey)
			state.ActiveLineage = upsertActiveLineage(state.ActiveLineage, persistedActiveLineage{
				AccountID:      w.AccountID,
				NodeKey:        targetKey,
				ChainID:        r.ChainID,
				HopCount:       r.HopCount,
				VisitedNodeIDs: propagatedVisited,
				SourceWireID:   w.WireID,
				UpdatedAt:      now,
			})
		}

		rec := r.toReceipt()
		w.LastRunReceipt = &rec
		w.UpdatedAt = now
		w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
		if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
			return writeErr
		}
		finalResult = HandoffWireDecisionResult{
			Wire:             w.toDomain(scope.TenantID),
			Receipt:          rec,
			IdempotentReplay: false,
		}
		return nil
	})
	e.publishUpdate(ctx, scope.TenantID)

	if commitErr != nil {
		return HandoffWireDecisionResult{}, commitErr
	}
	if dispatchErr != nil {
		return HandoffWireDecisionResult{}, dispatchErr
	}
	return finalResult, nil
}

// RejectRun rejects a suspended awaiting_approval handoff run, transitioning it
// to cancelled with reasonCode "owner_rejected" without dispatching.
func (e *handoffWireEngine) RejectRun(
	ctx context.Context,
	scope Scope,
	wireID, operationID, reason string,
) (HandoffWireDecisionResult, error) {
	wireID = strings.TrimSpace(wireID)
	operationID = strings.TrimSpace(operationID)
	if !validOpaqueID(wireID, 128) {
		return HandoffWireDecisionResult{}, fmt.Errorf("%w: wireId is invalid", ErrInvalidInput)
	}
	if operationID == "" || len(operationID) > MaxOperationIDLength || !operationIDPattern.MatchString(operationID) {
		return HandoffWireDecisionResult{}, fmt.Errorf("%w: operationId is invalid", ErrInvalidInput)
	}
	cleanReason := SanitizeSingleLine(reason, MaxHandoffReasonRunes)
	if cleanReason == "" {
		cleanReason = "Rejected by owner"
	}

	var result HandoffWireDecisionResult
	err := e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		wireIdx := -1
		for i := range state.Wires {
			if state.Wires[i].WireID == wireID && state.Wires[i].AccountID == scope.AccountID {
				wireIdx = i
				break
			}
		}
		if wireIdx < 0 {
			if hasDeletedWireTombstone(state.DeletedTombstones, wireID, scope.AccountID) {
				return ErrWireCut
			}
			return ErrWireNotFound
		}

		w := &state.Wires[wireIdx]
		runIdx := findRunIndexByOpID(w.Runs, operationID)
		if runIdx < 0 {
			return ErrHandoffRunNotFound
		}
		r := &w.Runs[runIdx]

		switch r.Status {
		case HandoffRunStatusCancelled:
			result = HandoffWireDecisionResult{
				Wire:             w.toDomain(scope.TenantID),
				Receipt:          r.toReceipt(),
				IdempotentReplay: true,
			}
			return nil
		case HandoffRunStatusDispatched:
			return ErrHandoffRunAlreadyDispatched
		case HandoffRunStatusAwaitingApproval, HandoffRunStatusQueued:
			if hasActiveHandoffClaim(*r, now) {
				return ErrHandoffRunAlreadyDispatched
			}
		default:
			return ErrHandoffRunNotAwaitingReview
		}

		r.Status = HandoffRunStatusCancelled
		r.ReasonCode = "owner_rejected"
		r.Message = cleanReason
		r.CancelledAt = &now
		r.UpdatedAt = now
		r.ClaimToken = ""
		r.ClaimOwner = ""
		r.ClaimExpiresAt = nil
		rec := r.toReceipt()
		w.LastRunReceipt = &rec
		w.UpdatedAt = now
		w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)

		if err := e.store.writeHandoffStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		result = HandoffWireDecisionResult{
			Wire:             w.toDomain(scope.TenantID),
			Receipt:          rec,
			IdempotentReplay: false,
		}
		return nil
	})
	if err != nil {
		return HandoffWireDecisionResult{}, err
	}

	if !result.IdempotentReplay {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return result, nil
}

func (e *handoffWireEngine) publishUpdate(ctx context.Context, tenantID string) {
	if e.publisher != nil && tenantID != "" {
		e.publisher(ctx, tenantID)
	}
}

// findWireCyclePath builds the directed graph of all enabled wires in the tenant
// (excluding excludeWireID) and returns the exact cycle path if adding edge
// fromNode -> toNode creates a self-loop or multi-hop directed cycle.
func findWireCyclePath(wires []persistedHandoffWire, excludeWireID, fromNode, toNode string) []string {
	if fromNode == "" || toNode == "" {
		return nil
	}
	if fromNode == toNode {
		return []string{fromNode, toNode}
	}
	adj := make(map[string][]string)
	for _, w := range wires {
		if !w.Enabled || (excludeWireID != "" && w.WireID == excludeWireID) {
			continue
		}
		u := w.Source.CanonicalNodeID()
		v := w.Target.CanonicalNodeID()
		if u == "" || v == "" {
			continue
		}
		adj[u] = append(adj[u], v)
	}
	for k := range adj {
		sort.Strings(adj[k])
	}

	parent := map[string]string{toNode: ""}
	queue := []string{toNode}
	found := false

	for len(queue) > 0 && !found {
		curr := queue[0]
		queue = queue[1:]
		for _, next := range adj[curr] {
			if next == fromNode {
				parent[fromNode] = curr
				found = true
				break
			}
			if _, visited := parent[next]; !visited {
				parent[next] = curr
				queue = append(queue, next)
			}
		}
	}
	if !found {
		return nil
	}

	chain := []string{fromNode}
	for cur := parent[fromNode]; cur != ""; cur = parent[cur] {
		chain = append(chain, cur)
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	return append([]string{fromNode}, chain...)
}

func deriveTriggerOperationID(wireID string, trigger HandoffTrigger, sourceEventID, explicitOpID string) string {
	if explicitOpID != "" {
		return explicitOpID
	}
	if sourceEventID != "" {
		sum := sha256.Sum256([]byte(wireID + "\x00" + string(trigger) + "\x00" + sourceEventID))
		return "hwop_" + hex.EncodeToString(sum[:8])
	}
	return newRandomHexID("hwop")
}

func hasExistingHandoffRun(runs []persistedHandoffRun, opID, sourceEventID string) bool {
	for _, r := range runs {
		if r.OperationID == opID {
			return true
		}
		if sourceEventID != "" && r.SourceEventID == sourceEventID {
			return true
		}
	}
	return false
}

func resolveIncomingLineage(
	explicit *HandoffLineage,
	active []persistedActiveLineage,
	accountID, sourceKey string,
) HandoffLineage {
	if explicit != nil {
		chainID := strings.TrimSpace(explicit.ChainID)
		if chainID == "" {
			chainID = newRandomHexID("hchain")
		}
		return HandoffLineage{
			ChainID:        chainID,
			HopCount:       max(0, explicit.HopCount),
			VisitedNodeIDs: append([]string(nil), explicit.VisitedNodeIDs...),
		}
	}
	for _, entry := range active {
		if entry.AccountID == accountID && entry.NodeKey == sourceKey {
			return HandoffLineage{
				ChainID:        entry.ChainID,
				HopCount:       max(0, entry.HopCount),
				VisitedNodeIDs: append([]string(nil), entry.VisitedNodeIDs...),
			}
		}
	}
	return HandoffLineage{
		ChainID:        newRandomHexID("hchain"),
		HopCount:       0,
		VisitedNodeIDs: []string{sourceKey},
	}
}

func pruneExpiredActiveLineage(entries []persistedActiveLineage, now time.Time, ttl time.Duration) []persistedActiveLineage {
	if len(entries) == 0 {
		return nil
	}
	out := make([]persistedActiveLineage, 0, len(entries))
	for _, entry := range entries {
		if now.Sub(entry.UpdatedAt) <= ttl {
			out = append(out, entry)
		}
	}
	return out
}

func upsertActiveLineage(entries []persistedActiveLineage, next persistedActiveLineage) []persistedActiveLineage {
	for i := range entries {
		if entries[i].AccountID == next.AccountID && entries[i].NodeKey == next.NodeKey {
			entries[i] = next
			return entries
		}
	}
	return append(entries, next)
}

func consumeActiveLineage(entries []persistedActiveLineage, accounts map[string]struct{}, nodeKey string) []persistedActiveLineage {
	if len(entries) == 0 {
		return nil
	}
	out := make([]persistedActiveLineage, 0, len(entries))
	for _, entry := range entries {
		if entry.NodeKey == nodeKey {
			if _, consumed := accounts[entry.AccountID]; consumed {
				continue
			}
		}
		out = append(out, entry)
	}
	return out
}

func hasDeletedWireTombstone(tombstones []persistedDeletedWire, wireID, accountID string) bool {
	for _, t := range tombstones {
		if t.WireID == wireID && t.AccountID == accountID {
			return true
		}
	}
	return false
}

func findWireIndexByID(wires []persistedHandoffWire, wireID string) int {
	for i := range wires {
		if wires[i].WireID == wireID {
			return i
		}
	}
	return -1
}

func findRunIndexByOpID(runs []persistedHandoffRun, opID string) int {
	for i := range runs {
		if runs[i].OperationID == opID {
			return i
		}
	}
	return -1
}

func containsString(items []string, target string) bool {
	for _, item := range items {
		if item == target {
			return true
		}
	}
	return false
}

func classifyHandoffDispatchError(err error) (reasonCode, message string) {
	switch {
	case errors.Is(err, ErrWakeUnauthorized):
		return "target_unauthorized", SanitizeSingleLine("Target room or agent is no longer authorized for this owner", MaxSummaryRunes)
	case errors.Is(err, ErrWakeTargetUnavailable):
		return "target_unavailable", SanitizeSingleLine("Target room or agent has no active reachable participant", MaxSummaryRunes)
	case errors.Is(err, ErrUnavailable):
		return "dispatcher_unavailable", "Handoff dispatcher is temporarily unavailable"
	default:
		return "dispatch_failed", SanitizeSingleLine("Handoff delivery failed: "+err.Error(), MaxSummaryRunes)
	}
}

func sortHandoffWires(wires []HandoffWire) {
	sort.Slice(wires, func(i, j int) bool {
		if !wires[i].CreatedAt.Equal(wires[j].CreatedAt) {
			return wires[i].CreatedAt.Before(wires[j].CreatedAt)
		}
		return wires[i].WireID < wires[j].WireID
	})
}

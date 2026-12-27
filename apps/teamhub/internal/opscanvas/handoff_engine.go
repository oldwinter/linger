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

type handoffZonePauseChecker func(tenantID, accountID string, source, target HandoffEndpoint) (bool, string, error)
type handoffActiveZonesResolver func(tenantID, accountID string, source, target HandoffEndpoint) ([]persistedHandoffZoneBinding, error)
type handoffZoneAttributionValidator func(tenantID, accountID string, bindings []persistedHandoffZoneBinding, source, target HandoffEndpoint) (string, string, bool, error)
type handoffLegacyPauseEpochChecker func(tenantID, accountID string, createdAt time.Time, source, target HandoffEndpoint) (string, bool, error)

type handoffWireEngine struct {
	store                   *sidecarStore
	lineageTTL              time.Duration
	cbMu                    sync.RWMutex
	dispatchCB              HandoffDispatchCallback
	riskAssess              HandoffRiskAssessor
	lockChecker             EnterpriseAutoReviewLockChecker
	zonePauseChecker        handoffZonePauseChecker
	activeZonesResolver     handoffActiveZonesResolver
	zoneAttributionValidate handoffZoneAttributionValidator
	legacyPauseEpochChecker handoffLegacyPauseEpochChecker
	publisher               EventPublisher
	logger                  *slog.Logger
	now                     func() time.Time
}

func newHandoffWireEngine(
	store *sidecarStore,
	dispatchCB HandoffDispatchCallback,
	riskAssessor HandoffRiskAssessor,
	lockChecker EnterpriseAutoReviewLockChecker,
	publisher EventPublisher,
	logger *slog.Logger,
	now func() time.Time,
) *handoffWireEngine {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &handoffWireEngine{
		store:       store,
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

func (e *handoffWireEngine) getRiskDependencies() (HandoffRiskAssessor, EnterpriseAutoReviewLockChecker) {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.riskAssess, e.lockChecker
}

func (e *handoffWireEngine) SetZonePauseChecker(fn handoffZonePauseChecker) {
	e.cbMu.Lock()
	e.zonePauseChecker = fn
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getZonePauseChecker() handoffZonePauseChecker {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.zonePauseChecker
}

func (e *handoffWireEngine) SetActiveZonesResolver(fn handoffActiveZonesResolver) {
	e.cbMu.Lock()
	e.activeZonesResolver = fn
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getActiveZonesResolver() handoffActiveZonesResolver {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.activeZonesResolver
}

func (e *handoffWireEngine) SetZoneAttributionValidator(fn handoffZoneAttributionValidator) {
	e.cbMu.Lock()
	e.zoneAttributionValidate = fn
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getZoneAttributionValidator() handoffZoneAttributionValidator {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.zoneAttributionValidate
}

func (e *handoffWireEngine) SetLegacyPauseEpochChecker(fn handoffLegacyPauseEpochChecker) {
	e.cbMu.Lock()
	e.legacyPauseEpochChecker = fn
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getLegacyPauseEpochChecker() handoffLegacyPauseEpochChecker {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.legacyPauseEpochChecker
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

func validateSendBackLimit(limit *int, defaultValue int) (int, error) {
	if limit == nil {
		return defaultValue, nil
	}
	if *limit < MinSendBackLimit || *limit > MaxSendBackLimit {
		return 0, fmt.Errorf("%w: sendBackLimit must be between %d and %d", ErrInvalidInput, MinSendBackLimit, MaxSendBackLimit)
	}
	return *limit, nil
}

func validateSendBackFeedback(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("%w: feedback must be valid UTF-8", ErrInvalidInput)
	}
	for _, r := range raw {
		if r == 0 || (unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t') {
			return "", fmt.Errorf("%w: feedback contains illegal control characters", ErrInvalidInput)
		}
	}
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\r\n", "\n"))
	if trimmed == "" {
		return "", fmt.Errorf("%w: feedback is required for send-back", ErrInvalidInput)
	}
	if utf8.RuneCountInString(trimmed) > MaxSendBackFeedbackRunes {
		return "", fmt.Errorf("%w: feedback exceeds %d runes", ErrInvalidInput, MaxSendBackFeedbackRunes)
	}
	return SanitizeMultiline(trimmed, MaxSendBackFeedbackRunes), nil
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
// self-loops (including direct room/agent execution aliases), and tenant-wide
// enabled DAG acyclicity under a cross-process advisory file lock before
// persisting a new live handoff wire.
func (e *handoffWireEngine) Create(
	ctx context.Context,
	scope Scope,
	input CreateHandoffWireInput,
	raw RawState,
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
	sendBackLimit, err := validateSendBackLimit(input.SendBackLimit, DefaultSendBackLimit)
	if err != nil {
		return HandoffWireCreateResult{}, err
	}
	requireApproval := true
	if input.RequireOwnerApproval != nil {
		requireApproval = *input.RequireOwnerApproval
	}
	youReview := false
	if input.YouReview != nil {
		youReview = *input.YouReview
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

	aliases := buildTargetCompletionAliases(raw)
	srcCanonical := source.CanonicalNodeID()
	dstCanonical := target.CanonicalNodeID()

	// 2. Reject self-loops and direct execution-alias self-loops immediately (even when created disabled).
	if srcCanonical == dstCanonical {
		return HandoffWireCreateResult{}, &WireCycleError{
			SelfLoop: true,
			Path:     []string{srcCanonical, dstCanonical},
		}
	}
	if containsString(aliases[dstCanonical], srcCanonical) {
		return HandoffWireCreateResult{}, &WireCycleError{
			SelfLoop: true,
			Path:     sanitizeCyclePathForCaller([]string{srcCanonical, dstCanonical, srcCanonical}, visibleNodes),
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
					existing.YouReview == youReview &&
					clampSendBackLimit(existing.SendBackLimit) == sendBackLimit &&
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

		// 5. Tenant-wide alias-aware DAG cycle detection under atomic lock for enabled wires.
		if enabled {
			if cycle, selfLoop := findWireCyclePath(state.Wires, "", srcCanonical, dstCanonical, aliases); len(cycle) > 0 {
				return &WireCycleError{
					SelfLoop: selfLoop,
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
			YouReview:             youReview,
			SendBackLimit:         sendBackLimit,
			WorkflowTemplateID:    SanitizeSingleLine(input.WorkflowTemplateID, 128),
			SourceStepID:          SanitizeSingleLine(input.SourceStepID, 64),
			TargetStepID:          SanitizeSingleLine(input.TargetStepID, 64),
			HandIn:                SanitizeSingleLine(input.HandIn, 32),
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

type liveRunningCountFn func(ctx context.Context, target HandoffEndpoint) (int, error)

// Update mutates an owned handoff wire under cross-process locking, re-running
// tenant-wide alias-aware DAG cycle checks whenever enabling or mutating
// endpoints, and applying Cut-to-Cancel when transitioning enabled true -> false.
func (e *handoffWireEngine) Update(
	ctx context.Context,
	scope Scope,
	wireID string,
	input UpdateHandoffWireInput,
	raw RawState,
	visibleNodes map[string]Node,
	refreshLiveRunning liveRunningCountFn,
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
		input.YouReview == nil &&
		input.SendBackLimit == nil &&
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
	var nextSendBackLimit *int
	if input.SendBackLimit != nil {
		sbl, err := validateSendBackLimit(input.SendBackLimit, DefaultSendBackLimit)
		if err != nil {
			return HandoffWireUpdateResult{}, err
		}
		nextSendBackLimit = &sbl
	}

	aliases := buildTargetCompletionAliases(raw)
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
		if input.YouReview != nil {
			candidate.YouReview = *input.YouReview
		}
		if nextSendBackLimit != nil {
			candidate.SendBackLimit = *nextSendBackLimit
		}
		if input.Enabled != nil {
			candidate.Enabled = *input.Enabled
		}
		if nextMaxHops != nil {
			candidate.MaxHops = *nextMaxHops
		}

		candSrc := candidate.Source.CanonicalNodeID()
		candDst := candidate.Target.CanonicalNodeID()

		// Self-loop and direct execution-alias self-loop check on updated endpoints.
		if candSrc == candDst {
			return &WireCycleError{SelfLoop: true, Path: []string{candSrc, candDst}}
		}
		if containsString(aliases[candDst], candSrc) {
			return &WireCycleError{
				SelfLoop: true,
				Path:     sanitizeCyclePathForCaller([]string{candSrc, candDst, candSrc}, visibleNodes),
			}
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

		// Re-run tenant-wide alias-aware DAG cycle detection whenever resulting wire is enabled.
		if candidate.Enabled {
			if cycle, selfLoop := findWireCyclePath(state.Wires, wireID, candSrc, candDst, aliases); len(cycle) > 0 {
				return &WireCycleError{
					SelfLoop: selfLoop,
					Path:     sanitizeCyclePathForCaller(cycle, visibleNodes),
				}
			}
		}

		now := e.now().UTC()
		var cancelledPending, untouchedDownstream int
		if prevEnabled && !candidate.Enabled {
			liveRunning := countLiveRunningOnEndpoint(raw, visibleNodes, candidate.Target)
			if refreshLiveRunning != nil {
				if freshCount, freshErr := refreshLiveRunning(ctx, candidate.Target); freshErr == nil {
					liveRunning = freshCount
				}
			}
			cancelledPending, untouchedDownstream = cutWirePendingRuns(&candidate, liveRunning, now)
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
// fail closed with ErrWireCut. Live running counts are refreshed strictly AFTER
// acquiring withWireLock so a dispatch linearized just before Delete is reflected accurately.
func (e *handoffWireEngine) Delete(
	ctx context.Context,
	scope Scope,
	wireID string,
	refreshLiveRunning liveRunningCountFn,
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
		liveRunning := 0
		if refreshLiveRunning != nil {
			if freshCount, freshErr := refreshLiveRunning(ctx, target.Target); freshErr == nil {
				liveRunning = freshCount
			}
		}
		cancelledPending, untouchedDownstream := cutWirePendingRuns(&target, liveRunning, now)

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

// cutWirePendingRuns transitions all pending queued and awaiting_approval runs
// on wire to cancelled with reasonCode "wire_cut", computes honest live running
// downstream counts strictly from active executions on wire.Target (never
// counting historical completed dispatches when idle), and always records a
// wire_cut receipt on wire.LastRunReceipt.
func cutWirePendingRuns(wire *persistedHandoffWire, liveRunningTargetCount int, now time.Time) (cancelledPending int, untouchedDownstream int) {
	var (
		lastCancelledOpID  string
		lastCancelledHop   int
		lastCancelledChain string
		dispatchedCount    int
	)
	for i := range wire.Runs {
		r := &wire.Runs[i]
		switch r.Status {
		case HandoffRunStatusQueued,
			HandoffRunStatusAwaitingApproval,
			HandoffRunStatusAwaitingReview,
			HandoffRunStatusNeedsYouEscalated:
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
			dispatchedCount++
		}
	}
	if dispatchedCount == 0 && wire.LastRunReceipt != nil && wire.LastRunReceipt.Status == HandoffRunStatusDispatched {
		dispatchedCount = 1
	}
	if liveRunningTargetCount > 0 && dispatchedCount > 0 {
		untouchedDownstream = min(dispatchedCount, liveRunningTargetCount)
	}

	opID := lastCancelledOpID
	if opID == "" {
		opID = newRandomHexID("hwcut")
	}
	msg := fmt.Sprintf("Wire cut: cancelled %d pending handoff(s); %d currently running downstream execution(s) left untouched",
		cancelledPending, untouchedDownstream)
	receipt := HandoffRunReceipt{
		OperationID: opID,
		Status:      HandoffRunStatusCancelled,
		HopCount:    lastCancelledHop,
		ChainID:     lastCancelledChain,
		ReasonCode:  "wire_cut",
		Message:     msg,
		UpdatedAt:   now,
	}
	wire.LastRunReceipt = &receipt
	return cancelledPending, untouchedDownstream
}

func countLiveRunningOnEndpoint(raw RawState, visibleNodes map[string]Node, ep HandoffEndpoint) int {
	norm := ep.Normalize()
	switch norm.Kind {
	case HandoffEndpointKindRoom:
		for _, rm := range raw.Rooms {
			if rm.ID == norm.ID {
				if rm.ActiveRunCount > 0 {
					return rm.ActiveRunCount
				}
				break
			}
		}
	case HandoffEndpointKindAgent:
		for _, ag := range raw.Agents {
			if ag.ActorID == norm.ID {
				if strings.EqualFold(ag.ActiveRunStatus, "running") {
					return 1
				}
				break
			}
		}
	}
	if isEndpointNodeWorking(visibleNodes, norm) {
		return 1
	}
	return 0
}

func isEndpointNodeWorking(visibleNodes map[string]Node, ep HandoffEndpoint) bool {
	if visibleNodes == nil {
		return false
	}
	node, ok := resolveVisibleEndpointNode(visibleNodes, ep)
	return ok && node.Status == NodeStatusWorking
}

type queuedHandoffCandidate struct {
	wire         HandoffWire
	operationID  string
	chainID      string
	hopCount     int
	visitedNodes []string
	triggeredAt  time.Time
	risk         HandoffRiskDecision
}

// TriggerHandoff evaluates all enabled handoff wires matching (event.Source, event.Trigger)
// inside event.TenantID.
func (e *handoffWireEngine) TriggerHandoff(ctx context.Context, event HandoffTriggerEvent) ([]HandoffRunReceipt, error) {
	return e.TriggerHandoffEvents(ctx, []HandoffTriggerEvent{event})
}

// TriggerHandoffEvents evaluates one or more events from the same settlement
// batch inside a tenant, sharing active lineage resolution across sibling
// source aliases (e.g. agent + room for the same settled run) and linearizing
// risk-evaluated dispatches under the wire lock so Cut-to-Cancel never suffers
// a TOCTOU dispatch leak.
func (e *handoffWireEngine) TriggerHandoffEvents(ctx context.Context, events []HandoffTriggerEvent) ([]HandoffRunReceipt, error) {
	if len(events) == 0 {
		return nil, nil
	}
	tenantID := strings.TrimSpace(events[0].TenantID)
	if tenantID == "" {
		return nil, nil
	}
	validEvents := make([]HandoffTriggerEvent, 0, len(events))
	for _, ev := range events {
		if strings.TrimSpace(ev.TenantID) != tenantID {
			continue
		}
		src := ev.Source.Normalize()
		tr := HandoffTrigger(strings.TrimSpace(string(ev.Trigger)))
		if !src.ValidSource() || !ValidHandoffTrigger(tr) {
			continue
		}
		explicitOpID := strings.TrimSpace(ev.OperationID)
		if explicitOpID != "" && (len(explicitOpID) > MaxOperationIDLength || !operationIDPattern.MatchString(explicitOpID)) {
			return nil, fmt.Errorf("%w: trigger operationId is invalid", ErrInvalidInput)
		}
		ev.Source = src
		ev.Trigger = tr
		ev.SourceEventID = strings.TrimSpace(ev.SourceEventID)
		ev.OperationID = explicitOpID
		validEvents = append(validEvents, ev)
	}
	if len(validEvents) == 0 {
		return nil, nil
	}

	var (
		immediateReceipts []HandoffRunReceipt
		candidates        []queuedHandoffCandidate
		mutatedInPhase1   bool
	)

	// Phase 1: Atomically inspect matching enabled wires, enforce idempotency,
	// enforce runtime cycle + hop<=5 circuit breakers, and persist UNCLAIMED
	// queued runs (immediately cancellable by Cut-to-Cancel during Phase 2).
	err := e.store.withWireLock(tenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		state.ActiveLineage = pruneExpiredActiveLineage(state.ActiveLineage, now, e.lineageTTL)
		state.DispatchedMessages = pruneExpiredDispatchedMessages(state.DispatchedMessages, now, e.lineageTTL)

		consumedAccountChains := make(map[string]struct{})
		consumedTenantChains := make(map[string]struct{})
		consumedMessageIDs := make(map[string]struct{})
		clearActiveNodeKeys := make(map[string]struct{})

		for _, event := range validEvents {
			sourceKey := event.Source.CanonicalNodeID()
			lookupKeys := buildLineageLookupKeys(sourceKey, event.SourceAliases)

			var (
				verifiedMsgLineage *HandoffLineage
				verifiedMsgChains  []string
			)
			if event.StrictMessageLineage {
				if msgLin, msgChains, ok := resolveLineageFromDispatchedMessages(state.DispatchedMessages, event.SourceMessageIDs); ok {
					verifiedMsgLineage = &msgLin
					verifiedMsgChains = msgChains
					for _, mid := range event.SourceMessageIDs {
						if trimmed := strings.TrimSpace(mid); trimmed != "" {
							consumedMessageIDs[trimmed] = struct{}{}
						}
					}
					for _, cid := range msgChains {
						consumedTenantChains[cid] = struct{}{}
					}
				} else {
					// Observed non-handoff run (e.g. unrelated human conversation):
					// never inherit stale ActiveLineage and clear any stale node keys.
					for _, key := range lookupKeys {
						clearActiveNodeKeys[key] = struct{}{}
					}
				}
			}

			for i := range state.Wires {
				w := &state.Wires[i]
				if !w.Enabled {
					continue
				}
				if w.Source.Normalize() != event.Source || w.Trigger != event.Trigger {
					continue
				}

				opID := deriveTriggerOperationID(w.WireID, event.Trigger, event.SourceEventID, event.OperationID)

				// Strict idempotency on (wireId, operationId) and (wireId, sourceEventID).
				if hasExistingHandoffRun(w.Runs, opID, event.SourceEventID) {
					continue
				}

				// Honor paused Project Context Zones cleanly: halt new dispatches
				// originating from or targeting any paused zone without firing.
				// Fail closed on read/lock errors so paused zones can never be bypassed.
				if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
					zonePaused, pausedZoneID, pauseErr := pauseChecker(tenantID, w.AccountID, w.Source, w.Target)
					if pauseErr != nil {
						run := persistedHandoffRun{
							OperationID:   opID,
							SourceEventID: event.SourceEventID,
							Status:        HandoffRunStatusFailed,
							HopCount:      0,
							ReasonCode:    "zone_pause_check_failed",
							Message:       "Handoff halted: unable to verify project zone pause state",
							CreatedAt:     now,
							UpdatedAt:     now,
						}
						rec := run.toReceipt()
						w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
						w.LastRunReceipt = &rec
						w.UpdatedAt = now
						immediateReceipts = append(immediateReceipts, rec)
						mutatedInPhase1 = true
						continue
					}
					if zonePaused {
						msg := fmt.Sprintf("Handoff paused because project zone %s is paused", pausedZoneID)
						cancelledAt := now
						run := persistedHandoffRun{
							OperationID:   opID,
							SourceEventID: event.SourceEventID,
							Status:        HandoffRunStatusCancelled,
							HopCount:      0,
							ReasonCode:    "zone_paused",
							Message:       SanitizeSingleLine(msg, MaxSummaryRunes),
							CreatedAt:     now,
							UpdatedAt:     now,
							CancelledAt:   &cancelledAt,
						}
						rec := run.toReceipt()
						w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
						w.LastRunReceipt = &rec
						w.UpdatedAt = now
						immediateReceipts = append(immediateReceipts, rec)
						mutatedInPhase1 = true
						continue
					}
				}

				// Resolve incoming lineage:
				// - explicit event.Lineage (direct API/test caller) takes priority;
				// - StrictMessageLineage uses ONLY trusted sidecar DispatchedMessages
				//   bound to the run's structured source_message_id(s) (never prose,
				//   never stale ActiveLineage fallback);
				// - otherwise fall back to ActiveLineage across source + aliases.
				var lineage HandoffLineage
				switch {
				case event.Lineage != nil:
					chainID := strings.TrimSpace(event.Lineage.ChainID)
					if chainID == "" {
						chainID = newRandomHexID("hchain")
					}
					lineage = HandoffLineage{
						ChainID:        chainID,
						HopCount:       max(0, event.Lineage.HopCount),
						VisitedNodeIDs: append([]string(nil), event.Lineage.VisitedNodeIDs...),
					}
					consumedAccountChains[w.AccountID+"\x00"+chainID] = struct{}{}
				case event.StrictMessageLineage:
					if verifiedMsgLineage != nil {
						lineage = HandoffLineage{
							ChainID:        verifiedMsgLineage.ChainID,
							HopCount:       verifiedMsgLineage.HopCount,
							VisitedNodeIDs: append([]string(nil), verifiedMsgLineage.VisitedNodeIDs...),
						}
						for _, cid := range verifiedMsgChains {
							consumedTenantChains[cid] = struct{}{}
						}
					} else {
						lineage = HandoffLineage{
							ChainID:        newRandomHexID("hchain"),
							HopCount:       0,
							VisitedNodeIDs: []string{sourceKey},
						}
					}
				default:
					var matchedChainID string
					lineage, matchedChainID = resolveIncomingLineage(nil, state.ActiveLineage, w.AccountID, sourceKey, lookupKeys)
					if matchedChainID != "" {
						consumedAccountChains[w.AccountID+"\x00"+matchedChainID] = struct{}{}
					}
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
						SourceEventID:  event.SourceEventID,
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
						SourceEventID:  event.SourceEventID,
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

				// Defense-in-depth send-back circuit breaker guard across automated
				// upstream regenerations on the same chain: if a prior run on this
				// wire & chain already tripped the breaker, refuse infinite loops.
				// Preserve the snapshotted run-level sendBackLimit across regenerations
				// on the same chain so mutating the wire cannot expand an in-flight cap.
				effectiveSendBackLimit := clampSendBackLimit(w.SendBackLimit)
				priorSendBackCount, priorLimit, priorTripped, priorHistory := carryForwardSendBackState(w.Runs, lineage.ChainID)
				if priorLimit >= MinSendBackLimit && priorLimit <= MaxSendBackLimit {
					effectiveSendBackLimit = priorLimit
				}
				if priorTripped || (w.YouReview && priorSendBackCount >= effectiveSendBackLimit && priorSendBackCount > 0 && hasTrippedChainRun(w.Runs, lineage.ChainID)) {
					msg := fmt.Sprintf("Handoff halted: send-back circuit breaker already tripped (%d/%d) on chain %s", priorSendBackCount, effectiveSendBackLimit, lineage.ChainID)
					run := persistedHandoffRun{
						OperationID:           opID,
						SourceEventID:         event.SourceEventID,
						Status:                HandoffRunStatusNeedsYouEscalated,
						ChainID:               lineage.ChainID,
						HopCount:              nextHop,
						VisitedNodeIDs:        visited,
						ApprovalRequestID:     newRandomHexID("hwrev"),
						ReasonCode:            "send_back_circuit_breaker_tripped",
						Message:               SanitizeSingleLine(msg, MaxSummaryRunes),
						SendBackCount:         priorSendBackCount,
						SendBackLimit:         effectiveSendBackLimit,
						CircuitBreakerTripped: true,
						SendBackHistory:       priorHistory,
						CreatedAt:             now,
						UpdatedAt:             now,
					}
					rec := run.toReceipt()
					w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
					w.LastRunReceipt = &rec
					w.UpdatedAt = now
					immediateReceipts = append(immediateReceipts, rec)
					mutatedInPhase1 = true
					continue
				}

				// Attribute this run deterministically to the active Project Context Zones
				// currently owned by w.AccountID covering source/target endpoints so later
				// mutations to unrelated or overlapping zones cannot cancel this run.
				var zoneBindings []persistedHandoffZoneBinding
				if resolver := e.getActiveZonesResolver(); resolver != nil {
					resolvedBindings, zErr := resolver(tenantID, w.AccountID, w.Source, w.Target)
					if zErr != nil {
						return zErr
					}
					zoneBindings = resolvedBindings
				}

				// Persist unclaimed queued run so a concurrent Cut-to-Cancel during
				// unlocked risk evaluation cancels it deterministically with 0 dispatches.
				run := persistedHandoffRun{
					OperationID:             opID,
					SourceEventID:           event.SourceEventID,
					Status:                  HandoffRunStatusQueued,
					ChainID:                 lineage.ChainID,
					HopCount:                nextHop,
					VisitedNodeIDs:          visited,
					ZoneAttributionRecorded: true,
					ZoneBindings:            zoneBindings,
					PromptRendered:          SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes),
					Message:                 "Queued for risk evaluation and handoff dispatch",
					SendBackCount:           priorSendBackCount,
					SendBackLimit:           effectiveSendBackLimit,
					SendBackHistory:         priorHistory,
					CreatedAt:               now,
					UpdatedAt:               now,
				}
				rec := run.toReceipt()
				w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				mutatedInPhase1 = true

				candidates = append(candidates, queuedHandoffCandidate{
					wire:         w.toDomain(tenantID),
					operationID:  opID,
					chainID:      lineage.ChainID,
					hopCount:     nextHop,
					visitedNodes: visited,
					triggeredAt:  now,
				})
			}
		}

		// Consume dispatched message bindings and active lineage entries for chains
		// captured or cleared by this settlement batch so stale lineage never leaks
		// onto future unrelated human conversation runs.
		if len(consumedMessageIDs) > 0 {
			before := len(state.DispatchedMessages)
			state.DispatchedMessages = consumeDispatchedMessages(state.DispatchedMessages, consumedMessageIDs)
			if len(state.DispatchedMessages) != before {
				mutatedInPhase1 = true
			}
		}
		if len(consumedAccountChains) > 0 || len(consumedTenantChains) > 0 || len(clearActiveNodeKeys) > 0 {
			before := len(state.ActiveLineage)
			state.ActiveLineage = consumeActiveLineage(state.ActiveLineage, consumedAccountChains, consumedTenantChains, clearActiveNodeKeys)
			if len(state.ActiveLineage) != before {
				mutatedInPhase1 = true
			}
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

	// Phase 2: Outside flock, evaluate risk/cross-trust/policy gate ONLY.
	// Never dispatch outside the lock so Cut-to-Cancel cannot race past dispatch.
	assessor, lockChecker := e.getRiskDependencies()
	for i := range candidates {
		candidates[i].risk = EvaluateHandoffRisk(ctx, assessor, lockChecker, HandoffRiskRequest{
			TenantID:     tenantID,
			AccountID:    candidates[i].wire.AccountID,
			HumanActorID: candidates[i].wire.HumanActorID,
			Wire:         candidates[i].wire,
			OperationID:  candidates[i].operationID,
			ChainID:      candidates[i].chainID,
			HopCount:     candidates[i].hopCount,
		})
	}

	// Phase 3: Re-acquire flock per candidate, verify wire STILL exists, is enabled,
	// and the run is STILL queued (not cut/cancelled during Phase 2), then either
	// suspend in awaiting_approval or linearize dispatchCB + commit atomically.
	dispatchCB := e.getDispatchCallback()
	finalReceipts := append([]HandoffRunReceipt(nil), immediateReceipts...)
	var errs []error
	publishedAny := mutatedInPhase1

	for _, cand := range candidates {
		commitErr := e.store.withWireLock(tenantID, func() error {
			state, err := e.store.readHandoffStateUnlocked(tenantID)
			if err != nil {
				return err
			}
			now := e.now().UTC()
			wireIdx := findWireIndexByID(state.Wires, cand.wire.WireID)
			if wireIdx < 0 {
				// Wire was deleted by Cut-to-Cancel during Phase 2 -> 0 dispatches!
				return nil
			}
			w := &state.Wires[wireIdx]
			runIdx := findRunIndexByOpID(w.Runs, cand.operationID)
			if runIdx < 0 {
				return nil
			}
			r := &w.Runs[runIdx]
			if r.Status != HandoffRunStatusQueued {
				// Run was already cancelled by Cut-to-Cancel (or settled) during Phase 2 -> 0 dispatches!
				return nil
			}
			if !w.Enabled {
				r.Status = HandoffRunStatusCancelled
				r.ReasonCode = "wire_cut"
				r.Message = "Cancelled because handoff wire was disabled"
				r.CancelledAt = &now
				r.UpdatedAt = now
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}
			if r.ZoneAttributionRecorded {
				// Validate strictly against this run's recorded zone bindings so an
				// unrelated overlapping zone created/paused during Phase 2 cannot cancel it.
				if len(r.ZoneBindings) > 0 {
					if validator := e.getZoneAttributionValidator(); validator != nil {
						invalidZoneID, reasonCode, _, valErr := validator(tenantID, w.AccountID, r.ZoneBindings, w.Source, w.Target)
						if valErr != nil {
							rec := failRunForZoneCheckErrorInPlace(w, r, now)
							if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
								return writeErr
							}
							finalReceipts = append(finalReceipts, rec)
							publishedAny = true
							return nil
						}
						if invalidZoneID != "" {
							cancelRunForZoneInPlace(w, r, invalidZoneID, reasonCode, now)
							if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
								return writeErr
							}
							finalReceipts = append(finalReceipts, r.toReceipt())
							publishedAny = true
							return nil
						}
					}
				} else if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
					// Fail closed if the zone store itself is unreadable; ignore
					// pauses on unrelated later zones for 0-binding attributed runs.
					if _, _, pauseErr := pauseChecker(tenantID, w.AccountID, w.Source, w.Target); pauseErr != nil {
						rec := failRunForZoneCheckErrorInPlace(w, r, now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, rec)
						publishedAny = true
						return nil
					}
				}
			} else {
				// Legacy unattributed run: fail closed on wire-level zone pause checks.
				if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
					zonePaused, pausedZoneID, pauseErr := pauseChecker(tenantID, w.AccountID, w.Source, w.Target)
					if pauseErr != nil {
						rec := failRunForZoneCheckErrorInPlace(w, r, now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, rec)
						publishedAny = true
						return nil
					}
					if zonePaused {
						cancelRunForZoneInPlace(w, r, pausedZoneID, "zone_paused", now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, r.toReceipt())
						publishedAny = true
						return nil
					}
				}
				if legacyChecker := e.getLegacyPauseEpochChecker(); legacyChecker != nil {
					if staleZoneID, _, staleErr := legacyChecker(tenantID, w.AccountID, r.CreatedAt, w.Source, w.Target); staleErr != nil {
						rec := failRunForZoneCheckErrorInPlace(w, r, now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, rec)
						publishedAny = true
						return nil
					} else if staleZoneID != "" {
						cancelRunForZoneInPlace(w, r, staleZoneID, "zone_paused", now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, r.toReceipt())
						publishedAny = true
						return nil
					}
				}
			}

			// Re-verify runtime cycle and maxHops in case wire settings changed during Phase 2.
			effectiveMax := clampHandoffHops(w.MaxHops)
			targetKey := w.Target.CanonicalNodeID()
			if containsString(r.VisitedNodeIDs, targetKey) {
				r.Status = HandoffRunStatusBlockedCycle
				r.ReasonCode = "runtime_cycle_detected"
				r.Message = SanitizeSingleLine(fmt.Sprintf("Handoff halted: target %s already visited in lineage chain %s", targetKey, r.ChainID), MaxSummaryRunes)
				r.UpdatedAt = now
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}
			if r.HopCount > effectiveMax {
				r.Status = HandoffRunStatusBlockedMaxHops
				r.ReasonCode = "max_hops_exceeded"
				r.Message = SanitizeSingleLine(fmt.Sprintf("Handoff halted at hop %d: exceeds maxHops limit (%d)", r.HopCount, effectiveMax), MaxSummaryRunes)
				r.UpdatedAt = now
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}

			if w.YouReview {
				reviewID := newRandomHexID("hwrev")
				reason := "you_review_required"
				if cand.risk.ReasonCode != "" && cand.risk.ReasonCode != "owner_approval_required" {
					reason = cand.risk.ReasonCode
				}
				r.Status = HandoffRunStatusAwaitingReview
				r.ApprovalRequestID = reviewID
				if r.SendBackLimit < MinSendBackLimit || r.SendBackLimit > MaxSendBackLimit {
					r.SendBackLimit = clampSendBackLimit(w.SendBackLimit)
				}
				r.ReasonCode = reason
				r.Message = "Awaiting owner review: approve to advance downstream or send back for revision"
				if len(cand.risk.Flags) > 0 {
					r.RiskFlags = append([]string(nil), cand.risk.Flags...)
				}
				r.UpdatedAt = now
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}

			if cand.risk.RequiresOwnerApproval {
				approvalID := newRandomHexID("hwapr")
				reason := cand.risk.ReasonCode
				if reason == "" {
					reason = "owner_approval_required"
				}
				msg := cand.risk.Explanation
				if msg == "" {
					msg = "Awaiting explicit owner approval before dispatching handoff"
				}
				r.Status = HandoffRunStatusAwaitingApproval
				r.ApprovalRequestID = approvalID
				r.ReasonCode = reason
				r.Message = SanitizeSingleLine(msg, MaxSummaryRunes)
				if len(cand.risk.Flags) > 0 {
					r.RiskFlags = append([]string(nil), cand.risk.Flags...)
				}
				r.UpdatedAt = now
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}

			// Linearized dispatch point-of-no-return under wire lock: Cut cannot
			// return until dispatch + commit complete, and dispatch cannot run
			// after Cut has disabled or deleted the wire.
			var (
				dispatchReceipt HandoffDispatchReceipt
				dispatchErr     error
			)
			if dispatchCB == nil {
				dispatchErr = fmt.Errorf("%w: handoff dispatch callback is not configured", ErrUnavailable)
			} else {
				dispatchReceipt, dispatchErr = dispatchCB(ctx, HandoffDispatchEvent{
					TenantID:       tenantID,
					AccountID:      w.AccountID,
					HumanActorID:   w.HumanActorID,
					WireID:         w.WireID,
					OperationID:    r.OperationID,
					Source:         w.Source.Normalize(),
					Target:         w.Target.Normalize(),
					Trigger:        w.Trigger,
					Prompt:         w.HandoffPromptTemplate,
					ChainID:        r.ChainID,
					HopCount:       r.HopCount,
					MaxHops:        effectiveMax,
					VisitedNodeIDs: append([]string(nil), r.VisitedNodeIDs...),
					TriggeredAt:    cand.triggeredAt,
				})
			}

			r.UpdatedAt = now
			if dispatchErr != nil {
				errs = append(errs, dispatchErr)
				reasonCode, msg := classifyHandoffDispatchError(dispatchErr)
				e.logger.WarnContext(ctx, "ops_canvas.handoff_dispatch_failed",
					"tenant_id", tenantID,
					"wire_id", w.WireID,
					"operation_id", r.OperationID,
					"reason_code", reasonCode,
					"error", dispatchErr,
				)
				r.Status = HandoffRunStatusFailed
				r.ReasonCode = reasonCode
				r.Message = msg
			} else {
				ts := now
				r.Status = HandoffRunStatusDispatched
				r.ReasonCode = ""
				r.Message = SanitizeSingleLine(fmt.Sprintf("Dispatched handoff to %s (hop %d/%d)", targetKey, r.HopCount, effectiveMax), MaxSummaryRunes)
				r.DispatchedAt = &ts
				recordDispatchedLineage(
					&state,
					w.AccountID,
					w.WireID,
					w.Target,
					dispatchReceipt,
					r.ChainID,
					r.HopCount,
					r.VisitedNodeIDs,
					now,
					e.lineageTTL,
				)
			}

			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
				return writeErr
			}
			finalReceipts = append(finalReceipts, rec)
			publishedAny = true
			return nil
		})
		if commitErr != nil {
			errs = append(errs, commitErr)
		}
	}

	if publishedAny {
		e.publishUpdate(ctx, tenantID)
	}
	return finalReceipts, errors.Join(errs...)
}

// ApproveRun authorizes and dispatches a suspended awaiting_approval handoff run
// in a single wire-locked critical section so Cut-to-Cancel cannot race past
// dispatch or produce inconsistent ErrWireCut errors after publishing.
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

	dispatchCB := e.getDispatchCallback()
	var (
		finalResult   HandoffWireDecisionResult
		returnedErr   error
		shouldPublish bool
	)

	lockErr := e.store.withWireLock(scope.TenantID, func() error {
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

		// Return idempotent replay for already-dispatched runs BEFORE checking
		// zone pause state so replaying /approve on a completed run stays 200 OK.
		if r.Status == HandoffRunStatusDispatched {
			finalResult = HandoffWireDecisionResult{
				Wire:             w.toDomain(scope.TenantID),
				Receipt:          r.toReceipt(),
				IdempotentReplay: true,
			}
			return nil
		}
		switch r.Status {
		case HandoffRunStatusCancelled:
			return e.checkCancelledZonePauseError(scope, *w, *r)
		case HandoffRunStatusFailed:
			if err := e.checkFailedZoneCheckError(scope, *w, *r); err != nil {
				return err
			}
			return ErrHandoffRunNotAwaitingReview
		case HandoffRunStatusNeedsYouEscalated:
			return &SendBackCircuitBreakerError{
				WireID:        w.WireID,
				OperationID:   r.OperationID,
				SendBackCount: r.SendBackCount,
				SendBackLimit: effectiveRunSendBackLimit(r.SendBackLimit, w.SendBackLimit),
				Status:        r.Status,
			}
		case HandoffRunStatusAwaitingApproval, HandoffRunStatusAwaitingReview:
			// proceed
		default:
			return ErrHandoffRunNotAwaitingReview
		}

		// Fail-closed revalidation of zone attribution and pause epochs before approval dispatch.
		if halted, zoneRetErr, zoneLockErr := e.revalidatePendingRunZoneInPlace(scope, &state, w, r, now); zoneLockErr != nil {
			return zoneLockErr
		} else if halted {
			returnedErr = zoneRetErr
			shouldPublish = true
			return nil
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
			returnedErr = &WireCycleError{Path: append(append([]string(nil), r.VisitedNodeIDs...), targetKey)}
			shouldPublish = true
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
			returnedErr = fmt.Errorf("%w: hop %d exceeds limit %d", ErrMaxHopsExceeded, r.HopCount, effectiveMax)
			shouldPublish = true
			return nil
		}

		// Linearized dispatch + commit under wire lock with live target authorization.
		var (
			dispatchReceipt HandoffDispatchReceipt
			dispatchErr     error
		)
		if dispatchCB == nil {
			dispatchErr = fmt.Errorf("%w: handoff dispatch callback is not configured", ErrUnavailable)
		} else {
			dispatchReceipt, dispatchErr = dispatchCB(ctx, HandoffDispatchEvent{
				TenantID:       scope.TenantID,
				AccountID:      scope.AccountID,
				HumanActorID:   scope.HumanActorID,
				WireID:         w.WireID,
				OperationID:    r.OperationID,
				Source:         w.Source.Normalize(),
				Target:         w.Target.Normalize(),
				Trigger:        w.Trigger,
				Prompt:         w.HandoffPromptTemplate,
				ChainID:        r.ChainID,
				HopCount:       r.HopCount,
				MaxHops:        effectiveMax,
				VisitedNodeIDs: append([]string(nil), r.VisitedNodeIDs...),
				TriggeredAt:    now,
			})
		}

		r.ClaimToken = ""
		r.ClaimOwner = ""
		r.ClaimExpiresAt = nil
		r.UpdatedAt = now

		if dispatchErr != nil {
			reasonCode, msg := classifyHandoffDispatchError(dispatchErr)
			if errors.Is(dispatchErr, ErrWakeUnauthorized) || errors.Is(dispatchErr, ErrWakeTargetUnavailable) {
				r.Status = HandoffRunStatusFailed
			} else if w.YouReview {
				// Preserve awaiting_review on transient errors so owner can retry safely.
				r.Status = HandoffRunStatusAwaitingReview
			} else {
				// Preserve awaiting_approval on transient errors so owner can retry safely.
				r.Status = HandoffRunStatusAwaitingApproval
			}
			r.ReasonCode = reasonCode
			r.Message = msg
			returnedErr = dispatchErr
		} else {
			ts := now
			r.Status = HandoffRunStatusDispatched
			r.ReasonCode = "owner_approved"
			r.Message = SanitizeSingleLine(fmt.Sprintf("Approved by owner and dispatched to %s (hop %d/%d)", targetKey, r.HopCount, effectiveMax), MaxSummaryRunes)
			r.DispatchedAt = &ts
			recordDispatchedLineage(
				&state,
				w.AccountID,
				w.WireID,
				w.Target,
				dispatchReceipt,
				r.ChainID,
				r.HopCount,
				r.VisitedNodeIDs,
				now,
				e.lineageTTL,
			)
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
		shouldPublish = true
		return nil
	})
	if shouldPublish {
		e.publishUpdate(ctx, scope.TenantID)
	}
	if lockErr != nil {
		return HandoffWireDecisionResult{}, lockErr
	}
	if returnedErr != nil {
		return HandoffWireDecisionResult{}, returnedErr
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
		case HandoffRunStatusAwaitingApproval,
			HandoffRunStatusAwaitingReview,
			HandoffRunStatusNeedsYouEscalated,
			HandoffRunStatusQueued:
			// Safe to cancel directly because dispatch runs under withWireLock.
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

// SendBackRun sends a deliverable paused at a node-level you_review gate back
// to the upstream source step with structured owner revision feedback.
// Every transition runs atomically under the per-tenant cross-process wire lock
// so concurrent send-back / approve calls can never bypass sendBackLimit or
// double-advance downstream. Idempotent replay of an already-recorded
// sendBackOperationId succeeds even while a zone is paused; new send-backs
// while paused are refused with ErrZonePaused. Attempting to send back once
// sendBackCount reaches sendBackLimit (default 3, hard ceiling 5) trips the
// circuit breaker, transitions the run into needs_you_escalated with zero
// upstream dispatches, and returns SendBackCircuitBreakerError.
func (e *handoffWireEngine) SendBackRun(
	ctx context.Context,
	scope Scope,
	wireID string,
	input SendBackHandoffInput,
) (HandoffSendBackResult, error) {
	wireID = strings.TrimSpace(wireID)
	if !validOpaqueID(wireID, 128) {
		return HandoffSendBackResult{}, fmt.Errorf("%w: wireId is invalid", ErrInvalidInput)
	}
	operationID := strings.TrimSpace(input.OperationID)
	if operationID == "" || len(operationID) > MaxOperationIDLength || !operationIDPattern.MatchString(operationID) {
		return HandoffSendBackResult{}, fmt.Errorf("%w: operationId is invalid", ErrInvalidInput)
	}
	sendBackOpID := strings.TrimSpace(input.SendBackOperationID)
	if sendBackOpID != "" && (len(sendBackOpID) > MaxOperationIDLength || !operationIDPattern.MatchString(sendBackOpID)) {
		return HandoffSendBackResult{}, fmt.Errorf("%w: sendBackOperationId is invalid", ErrInvalidInput)
	}
	feedback, err := validateSendBackFeedback(input.Feedback)
	if err != nil {
		return HandoffSendBackResult{}, err
	}
	cleanReason := SanitizeSingleLine(input.Reason, MaxHandoffReasonRunes)

	dispatchCB := e.getDispatchCallback()
	var (
		finalResult   HandoffSendBackResult
		returnedErr   error
		shouldPublish bool
	)

	lockErr := e.store.withWireLock(scope.TenantID, func() error {
		state, readErr := e.store.readHandoffStateUnlocked(scope.TenantID)
		if readErr != nil {
			return readErr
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
		// Always enforce the run's persisted snapshotted SendBackLimit (clamped
		// 1..5); only fall back to the wire/default limit for legacy pre-Phase-3
		// runs that lack a snapshotted cap.
		limit := effectiveRunSendBackLimit(r.SendBackLimit, w.SendBackLimit)
		if r.SendBackLimit < MinSendBackLimit || r.SendBackLimit > MaxSendBackLimit {
			r.SendBackLimit = limit
		}

		// Idempotent replay of an already-recorded sendBackOperationId runs BEFORE
		// zone pause checks so retries remain safe even after pauseZone.
		if sendBackOpID != "" {
			for _, rec := range r.SendBackHistory {
				if rec.SendBackOperationID != sendBackOpID {
					continue
				}
				if rec.Feedback == feedback && rec.Reason == cleanReason {
					remaining := max(0, limit-r.SendBackCount)
					finalResult = HandoffSendBackResult{
						Wire:                  w.toDomain(scope.TenantID),
						Receipt:               r.toReceipt(),
						SendBackCount:         r.SendBackCount,
						SendBackLimit:         limit,
						RemainingSendBacks:    remaining,
						CircuitBreakerTripped: r.CircuitBreakerTripped,
						IdempotentReplay:      true,
					}
					return nil
				}
				return ErrIdempotencyConflict
			}
		}

		switch r.Status {
		case HandoffRunStatusDispatched:
			return ErrHandoffRunAlreadyDispatched
		case HandoffRunStatusCancelled:
			return e.checkCancelledZonePauseError(scope, *w, *r)
		case HandoffRunStatusFailed:
			if err := e.checkFailedZoneCheckError(scope, *w, *r); err != nil {
				return err
			}
			return ErrHandoffRunNotReviewGate
		case HandoffRunStatusNeedsYouEscalated:
			return &SendBackCircuitBreakerError{
				WireID:        w.WireID,
				OperationID:   r.OperationID,
				SendBackCount: r.SendBackCount,
				SendBackLimit: limit,
				Status:        r.Status,
			}
		case HandoffRunStatusAwaitingReview:
			// proceed
		default:
			return ErrHandoffRunNotReviewGate
		}

		// Fail-closed revalidation of zone attribution and pause epochs before send-back dispatch.
		if halted, zoneRetErr, zoneLockErr := e.revalidatePendingRunZoneInPlace(scope, &state, w, r, now); zoneLockErr != nil {
			return zoneLockErr
		} else if halted {
			returnedErr = zoneRetErr
			shouldPublish = true
			return nil
		}

		// Hard circuit breaker: once sendBackCount reaches sendBackLimit (default 3,
		// hard ceiling 5), refuse further send-back dispatches and transition into
		// escalated needs_you pause state.
		if r.SendBackCount >= limit {
			r.CircuitBreakerTripped = true
			r.Status = HandoffRunStatusNeedsYouEscalated
			r.SendBackLimit = limit
			r.ReasonCode = "send_back_circuit_breaker_tripped"
			r.Message = SanitizeSingleLine(
				fmt.Sprintf("Send-back limit (%d/%d) reached; escalated to needs_you pause state", r.SendBackCount, limit),
				MaxSummaryRunes,
			)
			r.UpdatedAt = now
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = &SendBackCircuitBreakerError{
				WireID:        w.WireID,
				OperationID:   r.OperationID,
				SendBackCount: r.SendBackCount,
				SendBackLimit: limit,
				Status:        r.Status,
			}
			shouldPublish = true
			return nil
		}

		nextAttempt := r.SendBackCount + 1
		var dispatchErr error
		if dispatchCB == nil {
			dispatchErr = fmt.Errorf("%w: handoff dispatch callback is not configured", ErrUnavailable)
		} else {
			_, dispatchErr = dispatchCB(ctx, HandoffDispatchEvent{
				TenantID:        scope.TenantID,
				AccountID:       scope.AccountID,
				HumanActorID:    scope.HumanActorID,
				WireID:          w.WireID,
				OperationID:     r.OperationID,
				Source:          w.Target.Normalize(),
				Target:          w.Source.Normalize(),
				Trigger:         w.Trigger,
				Prompt:          feedback,
				ChainID:         r.ChainID,
				HopCount:        r.HopCount,
				MaxHops:         clampHandoffHops(w.MaxHops),
				VisitedNodeIDs:  append([]string(nil), r.VisitedNodeIDs...),
				IsSendBack:      true,
				SendBackAttempt: nextAttempt,
				SendBackLimit:   limit,
				SendBackReason:  cleanReason,
				TriggeredAt:     now,
			})
		}

		r.UpdatedAt = now
		if dispatchErr != nil {
			reasonCode, msg := classifyHandoffDispatchError(dispatchErr)
			if errors.Is(dispatchErr, ErrWakeUnauthorized) || errors.Is(dispatchErr, ErrWakeTargetUnavailable) {
				r.Status = HandoffRunStatusFailed
			} else {
				r.Status = HandoffRunStatusAwaitingReview
			}
			r.ReasonCode = reasonCode
			r.Message = msg
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = dispatchErr
			shouldPublish = true
			return nil
		}

		if sendBackOpID == "" {
			sendBackOpID = newRandomHexID("hwsb")
		}
		r.SendBackCount = nextAttempt
		r.SendBackLimit = limit
		r.SendBackHistory = append(r.SendBackHistory, HandoffSendBackRecord{
			SendBackOperationID: sendBackOpID,
			Attempt:             nextAttempt,
			Feedback:            feedback,
			Reason:              cleanReason,
			SentAt:              now,
		})
		r.Status = HandoffRunStatusAwaitingReview
		r.ReasonCode = "sent_back_for_revision"
		r.Message = SanitizeSingleLine(
			fmt.Sprintf("Sent back to %s for revision (%d/%d)", w.Source.CanonicalNodeID(), nextAttempt, limit),
			MaxSummaryRunes,
		)

		rec := r.toReceipt()
		w.LastRunReceipt = &rec
		w.UpdatedAt = now
		w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
		if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
			return writeErr
		}
		finalResult = HandoffSendBackResult{
			Wire:                  w.toDomain(scope.TenantID),
			Receipt:               rec,
			SendBackCount:         r.SendBackCount,
			SendBackLimit:         limit,
			RemainingSendBacks:    max(0, limit-r.SendBackCount),
			CircuitBreakerTripped: r.CircuitBreakerTripped,
			IdempotentReplay:      false,
		}
		shouldPublish = true
		return nil
	})
	if shouldPublish {
		e.publishUpdate(ctx, scope.TenantID)
	}
	if lockErr != nil {
		return HandoffSendBackResult{}, lockErr
	}
	if returnedErr != nil {
		return HandoffSendBackResult{}, returnedErr
	}
	return finalResult, nil
}

func effectiveRunSendBackLimit(runLimit, wireLimit int) int {
	if runLimit >= MinSendBackLimit && runLimit <= MaxSendBackLimit {
		return runLimit
	}
	return clampSendBackLimit(wireLimit)
}

func carryForwardSendBackState(runs []persistedHandoffRun, chainID string) (int, int, bool, []HandoffSendBackRecord) {
	if strings.TrimSpace(chainID) == "" {
		return 0, 0, false, nil
	}
	var (
		maxCount int
		minLimit int
		tripped  bool
		bestHist []HandoffSendBackRecord
	)
	for _, run := range runs {
		if run.ChainID != chainID {
			continue
		}
		if run.SendBackLimit >= MinSendBackLimit && run.SendBackLimit <= MaxSendBackLimit {
			if minLimit == 0 || run.SendBackLimit < minLimit {
				minLimit = run.SendBackLimit
			}
		}
		if run.CircuitBreakerTripped || run.Status == HandoffRunStatusNeedsYouEscalated {
			tripped = true
		}
		if run.SendBackCount > maxCount {
			maxCount = run.SendBackCount
			if len(run.SendBackHistory) > 0 {
				bestHist = append([]HandoffSendBackRecord(nil), run.SendBackHistory...)
			}
		}
	}
	return maxCount, minLimit, tripped, bestHist
}

func hasTrippedChainRun(runs []persistedHandoffRun, chainID string) bool {
	if strings.TrimSpace(chainID) == "" {
		return false
	}
	for _, run := range runs {
		if run.ChainID == chainID && (run.CircuitBreakerTripped || run.Status == HandoffRunStatusNeedsYouEscalated) {
			return true
		}
	}
	return false
}

func (e *handoffWireEngine) publishUpdate(ctx context.Context, tenantID string) {
	if e.publisher != nil && tenantID != "" {
		e.publisher(ctx, tenantID)
	}
}

// buildTargetCompletionAliases maps each canonical target node ID to any
// additional canonical node IDs that emit on_complete when that target executes
// (e.g., waking a direct room executes its direct agent; waking an agent
// dispatches into its primary direct room).
func buildTargetCompletionAliases(raw RawState) map[string][]string {
	aliases := make(map[string][]string)
	parentDirectAgent := make(map[string]string, len(raw.Rooms))
	for _, rm := range raw.Rooms {
		if aid := strings.TrimSpace(rm.DirectAgentActorID); aid != "" {
			parentDirectAgent[rm.ID] = aid
		}
	}
	for _, rm := range raw.Rooms {
		directAgent := strings.TrimSpace(rm.DirectAgentActorID)
		if directAgent == "" && rm.SideChatOfRoomID != "" {
			directAgent = parentDirectAgent[rm.SideChatOfRoomID]
		}
		if directAgent == "" {
			continue
		}
		roomKey := RoomNodeID(rm.ID)
		agentKey := AgentNodeID(directAgent)
		aliases[roomKey] = appendUnique(aliases[roomKey], agentKey)
		if strings.TrimSpace(rm.SideChatOfRoomID) == "" {
			aliases[agentKey] = appendUnique(aliases[agentKey], roomKey)
		}
	}
	for k := range aliases {
		sort.Strings(aliases[k])
	}
	return aliases
}

// findWireCyclePath builds the directed graph of all enabled wires in the tenant
// (excluding excludeWireID), expands target completion aliases across each wire
// hop, and returns the exact cycle path if adding edge fromNode -> toNode
// creates a self-loop or multi-hop directed cycle.
func findWireCyclePath(
	wires []persistedHandoffWire,
	excludeWireID, fromNode, toNode string,
	aliases map[string][]string,
) ([]string, bool) {
	if fromNode == "" || toNode == "" {
		return nil, false
	}
	if fromNode == toNode {
		return []string{fromNode, toNode}, true
	}
	if containsString(aliases[toNode], fromNode) {
		return []string{fromNode, toNode, fromNode}, true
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
	for _, alias := range aliases[toNode] {
		if alias == "" || alias == toNode {
			continue
		}
		if _, visited := parent[alias]; !visited {
			parent[alias] = toNode
			queue = append(queue, alias)
		}
	}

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
			for _, alias := range aliases[next] {
				if alias == "" || alias == next {
					continue
				}
				if alias == fromNode {
					parent[fromNode] = next
					found = true
					break
				}
				if _, visited := parent[alias]; !visited {
					parent[alias] = next
					queue = append(queue, alias)
				}
			}
			if found {
				break
			}
		}
	}
	if !found {
		return nil, false
	}

	chain := []string{fromNode}
	for cur := parent[fromNode]; cur != ""; cur = parent[cur] {
		chain = append(chain, cur)
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	return append([]string{fromNode}, chain...), false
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

func buildLineageLookupKeys(sourceKey string, aliases []string) []string {
	keys := make([]string, 0, 1+len(aliases))
	if sourceKey != "" {
		keys = append(keys, sourceKey)
	}
	for _, alias := range aliases {
		if trimmed := strings.TrimSpace(alias); trimmed != "" {
			keys = appendUnique(keys, trimmed)
		}
	}
	return keys
}

func targetLineageKeys(target HandoffEndpoint, receipt HandoffDispatchReceipt) []string {
	keys := make([]string, 0, 3)
	if canonical := target.CanonicalNodeID(); canonical != "" {
		keys = appendUnique(keys, canonical)
	}
	if roomID := strings.TrimSpace(receipt.TargetRoomID); roomID != "" {
		keys = appendUnique(keys, RoomNodeID(roomID))
	}
	if agentID := strings.TrimSpace(receipt.TargetAgentID); agentID != "" {
		keys = appendUnique(keys, AgentNodeID(agentID))
	}
	return keys
}

// ClearSettledNonSucceededLineage removes any DispatchedMessages and ActiveLineage
// entries associated with a failed, cancelled, or superseded run so stale handoff
// lineage never poisons a subsequent unrelated human conversation run.
func (e *handoffWireEngine) ClearSettledNonSucceededLineage(
	tenantID string,
	sourceMessageIDs []string,
	targetKeys []string,
) error {
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" || (len(sourceMessageIDs) == 0 && len(targetKeys) == 0) {
		return nil
	}
	return e.store.withWireLock(tenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		beforeActive := len(state.ActiveLineage)
		beforeDispatched := len(state.DispatchedMessages)
		state.ActiveLineage = pruneExpiredActiveLineage(state.ActiveLineage, now, e.lineageTTL)
		state.DispatchedMessages = pruneExpiredDispatchedMessages(state.DispatchedMessages, now, e.lineageTTL)

		msgSet := make(map[string]struct{}, len(sourceMessageIDs))
		for _, id := range sourceMessageIDs {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				msgSet[trimmed] = struct{}{}
			}
		}
		tenantChains := make(map[string]struct{})
		if len(msgSet) > 0 {
			for _, entry := range state.DispatchedMessages {
				if _, matched := msgSet[entry.MessageID]; matched && entry.ChainID != "" {
					tenantChains[entry.ChainID] = struct{}{}
				}
			}
			state.DispatchedMessages = consumeDispatchedMessages(state.DispatchedMessages, msgSet)
		}
		nodeKeySet := make(map[string]struct{}, len(targetKeys))
		for _, key := range targetKeys {
			if trimmed := strings.TrimSpace(key); trimmed != "" {
				nodeKeySet[trimmed] = struct{}{}
			}
		}
		state.ActiveLineage = consumeActiveLineage(state.ActiveLineage, nil, tenantChains, nodeKeySet)

		if len(state.ActiveLineage) == beforeActive && len(state.DispatchedMessages) == beforeDispatched {
			return nil
		}
		return e.store.writeHandoffStateUnlocked(tenantID, state)
	})
}

func recordDispatchedLineage(
	state *persistedHandoffWiresState,
	accountID, wireID string,
	target HandoffEndpoint,
	receipt HandoffDispatchReceipt,
	chainID string,
	hopCount int,
	visitedNodeIDs []string,
	now time.Time,
	ttl time.Duration,
) {
	if state == nil {
		return
	}
	state.ActiveLineage = pruneExpiredActiveLineage(state.ActiveLineage, now, ttl)
	state.DispatchedMessages = pruneExpiredDispatchedMessages(state.DispatchedMessages, now, ttl)

	targetKeys := targetLineageKeys(target, receipt)
	propagatedVisited := append([]string(nil), visitedNodeIDs...)
	for _, key := range targetKeys {
		propagatedVisited = appendUnique(propagatedVisited, key)
	}
	for _, key := range targetKeys {
		state.ActiveLineage = upsertActiveLineage(state.ActiveLineage, persistedActiveLineage{
			AccountID:      accountID,
			NodeKey:        key,
			ChainID:        chainID,
			HopCount:       hopCount,
			VisitedNodeIDs: append([]string(nil), propagatedVisited...),
			SourceWireID:   wireID,
			UpdatedAt:      now,
		})
	}
	if msgID := strings.TrimSpace(receipt.MessageID); msgID != "" {
		state.DispatchedMessages = upsertDispatchedMessage(state.DispatchedMessages, persistedDispatchedMessage{
			AccountID:      accountID,
			MessageID:      msgID,
			WireID:         wireID,
			ChainID:        chainID,
			HopCount:       hopCount,
			VisitedNodeIDs: append([]string(nil), propagatedVisited...),
			TargetRoomID:   strings.TrimSpace(receipt.TargetRoomID),
			TargetAgentID:  strings.TrimSpace(receipt.TargetAgentID),
			CreatedAt:      now,
		})
	}
}

func resolveLineageFromDispatchedMessages(
	dispatched []persistedDispatchedMessage,
	sourceMessageIDs []string,
) (HandoffLineage, []string, bool) {
	if len(dispatched) == 0 || len(sourceMessageIDs) == 0 {
		return HandoffLineage{}, nil, false
	}
	msgSet := make(map[string]struct{}, len(sourceMessageIDs))
	for _, id := range sourceMessageIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			msgSet[trimmed] = struct{}{}
		}
	}
	if len(msgSet) == 0 {
		return HandoffLineage{}, nil, false
	}
	var (
		best          *persistedDispatchedMessage
		matchedChains []string
		allVisited    []string
	)
	for i := range dispatched {
		entry := &dispatched[i]
		if _, ok := msgSet[entry.MessageID]; !ok {
			continue
		}
		if best == nil ||
			entry.HopCount > best.HopCount ||
			(entry.HopCount == best.HopCount && entry.CreatedAt.After(best.CreatedAt)) {
			best = entry
		}
		if entry.ChainID != "" {
			matchedChains = appendUnique(matchedChains, entry.ChainID)
		}
		for _, v := range entry.VisitedNodeIDs {
			allVisited = appendUnique(allVisited, v)
		}
	}
	if best == nil {
		return HandoffLineage{}, nil, false
	}
	return HandoffLineage{
		ChainID:        best.ChainID,
		HopCount:       max(0, best.HopCount),
		VisitedNodeIDs: allVisited,
	}, matchedChains, true
}

func resolveIncomingLineage(
	explicit *HandoffLineage,
	active []persistedActiveLineage,
	accountID, sourceKey string,
	lookupKeys []string,
) (HandoffLineage, string) {
	if explicit != nil {
		chainID := strings.TrimSpace(explicit.ChainID)
		if chainID == "" {
			chainID = newRandomHexID("hchain")
		}
		return HandoffLineage{
			ChainID:        chainID,
			HopCount:       max(0, explicit.HopCount),
			VisitedNodeIDs: append([]string(nil), explicit.VisitedNodeIDs...),
		}, ""
	}
	var best *persistedActiveLineage
	for i := range active {
		entry := &active[i]
		if entry.AccountID != accountID || !containsString(lookupKeys, entry.NodeKey) {
			continue
		}
		if best == nil ||
			entry.HopCount > best.HopCount ||
			(entry.HopCount == best.HopCount && entry.UpdatedAt.After(best.UpdatedAt)) {
			best = entry
		}
	}
	if best != nil {
		visited := append([]string(nil), best.VisitedNodeIDs...)
		for i := range active {
			entry := &active[i]
			if entry.AccountID == accountID && entry.ChainID == best.ChainID {
				for _, v := range entry.VisitedNodeIDs {
					visited = appendUnique(visited, v)
				}
			}
		}
		return HandoffLineage{
			ChainID:        best.ChainID,
			HopCount:       max(0, best.HopCount),
			VisitedNodeIDs: visited,
		}, best.ChainID
	}
	return HandoffLineage{
		ChainID:        newRandomHexID("hchain"),
		HopCount:       0,
		VisitedNodeIDs: []string{sourceKey},
	}, ""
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

func pruneExpiredDispatchedMessages(entries []persistedDispatchedMessage, now time.Time, ttl time.Duration) []persistedDispatchedMessage {
	if len(entries) == 0 {
		return nil
	}
	out := make([]persistedDispatchedMessage, 0, len(entries))
	for _, entry := range entries {
		if now.Sub(entry.CreatedAt) <= ttl {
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

func upsertDispatchedMessage(entries []persistedDispatchedMessage, next persistedDispatchedMessage) []persistedDispatchedMessage {
	for i := range entries {
		if entries[i].MessageID == next.MessageID {
			entries[i] = next
			return entries
		}
	}
	return append(entries, next)
}

func consumeDispatchedMessages(entries []persistedDispatchedMessage, consumedIDs map[string]struct{}) []persistedDispatchedMessage {
	if len(entries) == 0 || len(consumedIDs) == 0 {
		return entries
	}
	out := make([]persistedDispatchedMessage, 0, len(entries))
	for _, entry := range entries {
		if _, consumed := consumedIDs[entry.MessageID]; consumed {
			continue
		}
		out = append(out, entry)
	}
	return out
}

func consumeActiveLineage(
	entries []persistedActiveLineage,
	consumedAccountChains map[string]struct{},
	consumedTenantChains map[string]struct{},
	clearNodeKeys map[string]struct{},
) []persistedActiveLineage {
	if len(entries) == 0 {
		return nil
	}
	out := make([]persistedActiveLineage, 0, len(entries))
	for _, entry := range entries {
		if len(consumedAccountChains) > 0 {
			if _, consumed := consumedAccountChains[entry.AccountID+"\x00"+entry.ChainID]; consumed {
				continue
			}
		}
		if len(consumedTenantChains) > 0 {
			if _, consumed := consumedTenantChains[entry.ChainID]; consumed {
				continue
			}
		}
		if len(clearNodeKeys) > 0 {
			if _, cleared := clearNodeKeys[entry.NodeKey]; cleared {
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

func wireTouchesZone(w persistedHandoffWire, roomIDs, agentIDs []string) bool {
	checkEndpoint := func(ep HandoffEndpoint) bool {
		norm := ep.Normalize()
		switch norm.Kind {
		case HandoffEndpointKindRoom:
			return containsString(roomIDs, norm.ID)
		case HandoffEndpointKindAgent:
			return containsString(agentIDs, norm.ID)
		default:
			return false
		}
	}
	return checkEndpoint(w.Source) || checkEndpoint(w.Target)
}

// CountWiresForZone counts enabled handoff wires owned by scope.AccountID that
// originate from or target any member of the specified zone.
func (e *handoffWireEngine) CountWiresForZone(scope Scope, roomIDs, agentIDs []string) (int, error) {
	if e == nil || e.store == nil {
		return 0, nil
	}
	count := 0
	err := e.store.withWireLock(scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		for _, w := range state.Wires {
			if w.AccountID == scope.AccountID && w.Enabled && wireTouchesZone(w, roomIDs, agentIDs) {
				count++
			}
		}
		return nil
	})
	return count, err
}

// CancelPendingForZone transitions all pending queued and awaiting_approval
// handoff runs on wires owned by scope.AccountID touching the zone to cancelled
// with reasonCode "zone_paused" while leaving currently running executions
// untouched and truthfully counted.
func (e *handoffWireEngine) CancelPendingForZone(
	ctx context.Context,
	scope Scope,
	zoneID string,
	roomIDs, agentIDs []string,
	refreshLiveRunning func(ctx context.Context, target HandoffEndpoint) (int, error),
) (matchedWires int, cancelledPending int, untouchedRunning int, err error) {
	return e.CancelPendingForZoneWithReason(ctx, scope, zoneID, "zone_paused", roomIDs, agentIDs, refreshLiveRunning)
}

// CancelPendingForZoneWithReason transitions pending queued and
// awaiting_approval handoff runs attributed to zoneID (via ZoneBindings) on
// wires owned by scope.AccountID to cancelled with the given reasonCode while
// leaving unrelated zones' runs and currently running executions untouched.
// A blank zoneID fails closed as a no-op.
func (e *handoffWireEngine) CancelPendingForZoneWithReason(
	ctx context.Context,
	scope Scope,
	zoneID string,
	reasonCode string,
	roomIDs, agentIDs []string,
	refreshLiveRunning func(ctx context.Context, target HandoffEndpoint) (int, error),
) (matchedWires int, cancelledPending int, untouchedRunning int, err error) {
	zoneID = strings.TrimSpace(zoneID)
	if e == nil || e.store == nil || zoneID == "" {
		return 0, 0, 0, nil
	}
	reasonCode = strings.TrimSpace(reasonCode)
	if reasonCode == "" {
		reasonCode = "zone_paused"
	}
	memberScoped := reasonCode == "zone_member_removed"
	if memberScoped && len(roomIDs) == 0 && len(agentIDs) == 0 {
		return 0, 0, 0, nil
	}
	mutated := false
	err = e.store.withWireLock(scope.TenantID, func() error {
		state, readErr := e.store.readHandoffStateUnlocked(scope.TenantID)
		if readErr != nil {
			return readErr
		}
		now := e.now().UTC()
		countedTargets := make(map[string]struct{})
		runMsg, _ := zoneCancelMessages(zoneID, reasonCode, 0)
		for i := range state.Wires {
			w := &state.Wires[i]
			if w.AccountID != scope.AccountID || !w.Enabled {
				continue
			}
			touches := wireTouchesZone(*w, roomIDs, agentIDs)
			if touches {
				matchedWires++
			}
			if memberScoped && !touches {
				continue
			}
			wireCancelled := 0
			var lastOpID, lastChainID string
			var lastHop int
			for j := range w.Runs {
				r := &w.Runs[j]
				if r.Status != HandoffRunStatusQueued &&
					r.Status != HandoffRunStatusAwaitingApproval &&
					r.Status != HandoffRunStatusAwaitingReview {
					continue
				}
				if !runMatchesZoneCancellation(*r, zoneID, memberScoped, touches, roomIDs, agentIDs) {
					continue
				}
				r.Status = HandoffRunStatusCancelled
				r.ReasonCode = reasonCode
				r.Message = SanitizeSingleLine(runMsg, MaxSummaryRunes)
				r.CancelledAt = &now
				r.UpdatedAt = now
				r.ClaimToken = ""
				r.ClaimOwner = ""
				r.ClaimExpiresAt = nil
				wireCancelled++
				cancelledPending++
				lastOpID = r.OperationID
				lastHop = r.HopCount
				lastChainID = r.ChainID
			}
			if wireCancelled > 0 {
				_, receiptMsg := zoneCancelMessages(zoneID, reasonCode, wireCancelled)
				rec := HandoffRunReceipt{
					OperationID: lastOpID,
					Status:      HandoffRunStatusCancelled,
					HopCount:    lastHop,
					ChainID:     lastChainID,
					ReasonCode:  reasonCode,
					Message:     SanitizeSingleLine(receiptMsg, MaxSummaryRunes),
					UpdatedAt:   now,
				}
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				mutated = true
			}
			if touches && refreshLiveRunning != nil {
				targetKey := w.Target.CanonicalNodeID()
				if _, seen := countedTargets[targetKey]; !seen {
					countedTargets[targetKey] = struct{}{}
					if liveCount, countErr := refreshLiveRunning(ctx, w.Target); countErr == nil && liveCount > 0 {
						untouchedRunning += liveCount
					}
				}
			}
		}
		if mutated {
			return e.store.writeHandoffStateUnlocked(scope.TenantID, state)
		}
		return nil
	})
	if err != nil {
		return 0, 0, 0, err
	}
	if mutated {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return matchedWires, cancelledPending, untouchedRunning, nil
}

func zoneCancelMessages(zoneID, reasonCode string, cancelledCount int) (runMsg, receiptMsg string) {
	switch reasonCode {
	case "zone_deleted":
		return fmt.Sprintf("Cancelled because project zone %s was deleted", zoneID),
			fmt.Sprintf("Zone %s deleted: cancelled %d pending handoff(s)", zoneID, cancelledCount)
	case "zone_archived":
		return fmt.Sprintf("Cancelled because project zone %s was archived", zoneID),
			fmt.Sprintf("Zone %s archived: cancelled %d pending handoff(s)", zoneID, cancelledCount)
	case "zone_member_removed":
		return fmt.Sprintf("Cancelled because member was removed from project zone %s", zoneID),
			fmt.Sprintf("Zone %s member removed: cancelled %d pending handoff(s)", zoneID, cancelledCount)
	default:
		return fmt.Sprintf("Cancelled because project zone %s was paused", zoneID),
			fmt.Sprintf("Zone %s paused: cancelled %d pending handoff(s)", zoneID, cancelledCount)
	}
}

// CancelStalePausedRunsForZone sweeps and cancels pending runs attributed to
// zoneID whose recorded PauseEpoch predates pauseEpoch (plus legacy
// unattributed runs touching the zone created at or before lastPausedAt) so
// ResumeZone can never resurrect a stale pre-pause approval.
func (e *handoffWireEngine) CancelStalePausedRunsForZone(
	ctx context.Context,
	scope Scope,
	zoneID string,
	pauseEpoch uint64,
	lastPausedAt *time.Time,
	roomIDs, agentIDs []string,
) (cancelledPending int, err error) {
	zoneID = strings.TrimSpace(zoneID)
	if e == nil || e.store == nil || zoneID == "" {
		return 0, nil
	}
	mutated := false
	err = e.store.withWireLock(scope.TenantID, func() error {
		state, readErr := e.store.readHandoffStateUnlocked(scope.TenantID)
		if readErr != nil {
			return readErr
		}
		now := e.now().UTC()
		runMsg, _ := zoneCancelMessages(zoneID, "zone_paused", 0)
		for i := range state.Wires {
			w := &state.Wires[i]
			if w.AccountID != scope.AccountID || !w.Enabled {
				continue
			}
			touches := wireTouchesZone(*w, roomIDs, agentIDs)
			wireCancelled := 0
			var lastOpID, lastChainID string
			var lastHop int
			for j := range w.Runs {
				r := &w.Runs[j]
				if r.Status != HandoffRunStatusQueued &&
					r.Status != HandoffRunStatusAwaitingApproval &&
					r.Status != HandoffRunStatusAwaitingReview {
					continue
				}
				stale := false
				if r.ZoneAttributionRecorded {
					if b, ok := findRunZoneBinding(*r, zoneID); ok && b.PauseEpoch < pauseEpoch {
						stale = true
					}
				} else if touches && (lastPausedAt == nil || !r.CreatedAt.After(*lastPausedAt)) {
					stale = true
				}
				if !stale {
					continue
				}
				r.Status = HandoffRunStatusCancelled
				r.ReasonCode = "zone_paused"
				r.Message = SanitizeSingleLine(runMsg, MaxSummaryRunes)
				r.CancelledAt = &now
				r.UpdatedAt = now
				r.ClaimToken = ""
				r.ClaimOwner = ""
				r.ClaimExpiresAt = nil
				wireCancelled++
				cancelledPending++
				lastOpID = r.OperationID
				lastHop = r.HopCount
				lastChainID = r.ChainID
			}
			if wireCancelled > 0 {
				_, receiptMsg := zoneCancelMessages(zoneID, "zone_paused", wireCancelled)
				rec := HandoffRunReceipt{
					OperationID: lastOpID,
					Status:      HandoffRunStatusCancelled,
					HopCount:    lastHop,
					ChainID:     lastChainID,
					ReasonCode:  "zone_paused",
					Message:     SanitizeSingleLine(receiptMsg, MaxSummaryRunes),
					UpdatedAt:   now,
				}
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				mutated = true
			}
		}
		if mutated {
			return e.store.writeHandoffStateUnlocked(scope.TenantID, state)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	if mutated {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return cancelledPending, nil
}

func cancelRunForZoneInPlace(w *persistedHandoffWire, r *persistedHandoffRun, zoneID, reasonCode string, now time.Time) {
	runMsg, _ := zoneCancelMessages(zoneID, reasonCode, 0)
	r.Status = HandoffRunStatusCancelled
	r.ReasonCode = reasonCode
	r.Message = SanitizeSingleLine(runMsg, MaxSummaryRunes)
	r.CancelledAt = &now
	r.UpdatedAt = now
	r.ClaimToken = ""
	r.ClaimOwner = ""
	r.ClaimExpiresAt = nil
	rec := r.toReceipt()
	w.LastRunReceipt = &rec
	w.UpdatedAt = now
	w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
}

func failRunForZoneCheckErrorInPlace(w *persistedHandoffWire, r *persistedHandoffRun, now time.Time) HandoffRunReceipt {
	r.Status = HandoffRunStatusFailed
	r.ReasonCode = "zone_pause_check_failed"
	r.Message = "Handoff halted: unable to verify project zone pause state"
	r.UpdatedAt = now
	r.ClaimToken = ""
	r.ClaimOwner = ""
	r.ClaimExpiresAt = nil
	rec := r.toReceipt()
	w.LastRunReceipt = &rec
	w.UpdatedAt = now
	w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
	return rec
}

func wrapZoneCheckUnavailable(err error) error {
	if err == nil || errors.Is(err, ErrUnavailable) {
		return err
	}
	return fmt.Errorf("%w: verify project zone state: %w", ErrUnavailable, err)
}

func (e *handoffWireEngine) checkFailedZoneCheckError(scope Scope, w persistedHandoffWire, r persistedHandoffRun) error {
	if r.ReasonCode != "zone_pause_check_failed" {
		return nil
	}
	if r.ZoneAttributionRecorded {
		if len(r.ZoneBindings) > 0 {
			if validator := e.getZoneAttributionValidator(); validator != nil {
				if _, _, _, valErr := validator(scope.TenantID, scope.AccountID, r.ZoneBindings, w.Source, w.Target); valErr != nil {
					return wrapZoneCheckUnavailable(valErr)
				}
			}
			return nil
		}
		if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
			if _, _, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, w.Source, w.Target); pauseErr != nil {
				return wrapZoneCheckUnavailable(pauseErr)
			}
		}
		return nil
	}
	if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
		if _, _, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, w.Source, w.Target); pauseErr != nil {
			return wrapZoneCheckUnavailable(pauseErr)
		}
	}
	if legacyChecker := e.getLegacyPauseEpochChecker(); legacyChecker != nil {
		if _, _, staleErr := legacyChecker(scope.TenantID, scope.AccountID, r.CreatedAt, w.Source, w.Target); staleErr != nil {
			return wrapZoneCheckUnavailable(staleErr)
		}
	}
	return nil
}

func (e *handoffWireEngine) checkCancelledZonePauseError(scope Scope, w persistedHandoffWire, r persistedHandoffRun) error {
	if r.ReasonCode != "zone_paused" {
		return ErrWireCut
	}
	if r.ZoneAttributionRecorded {
		if len(r.ZoneBindings) > 0 {
			if validator := e.getZoneAttributionValidator(); validator != nil {
				invalidZoneID, _, currentlyPaused, valErr := validator(scope.TenantID, scope.AccountID, r.ZoneBindings, w.Source, w.Target)
				if valErr != nil {
					return wrapZoneCheckUnavailable(valErr)
				}
				if currentlyPaused {
					return fmt.Errorf("%w: project zone %s is paused", ErrZonePaused, invalidZoneID)
				}
			}
		}
		return ErrWireCut
	}
	if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
		zonePaused, pausedZoneID, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, w.Source, w.Target)
		if pauseErr != nil {
			return pauseErr
		}
		if zonePaused {
			return fmt.Errorf("%w: project zone %s is paused", ErrZonePaused, pausedZoneID)
		}
	}
	return ErrWireCut
}

func (e *handoffWireEngine) revalidatePendingRunZoneInPlace(
	scope Scope,
	state *persistedHandoffWiresState,
	w *persistedHandoffWire,
	r *persistedHandoffRun,
	now time.Time,
) (halted bool, returnedErr error, lockErr error) {
	failOnZoneCheckError := func(checkErr error) (bool, error, error) {
		failRunForZoneCheckErrorInPlace(w, r, now)
		if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, *state); writeErr != nil {
			return false, nil, writeErr
		}
		return true, wrapZoneCheckUnavailable(checkErr), nil
	}
	if r.ZoneAttributionRecorded {
		if len(r.ZoneBindings) > 0 {
			if validator := e.getZoneAttributionValidator(); validator != nil {
				invalidZoneID, reasonCode, currentlyPaused, valErr := validator(scope.TenantID, scope.AccountID, r.ZoneBindings, w.Source, w.Target)
				if valErr != nil {
					return failOnZoneCheckError(valErr)
				}
				if invalidZoneID != "" {
					cancelRunForZoneInPlace(w, r, invalidZoneID, reasonCode, now)
					if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, *state); writeErr != nil {
						return false, nil, writeErr
					}
					if currentlyPaused {
						return true, fmt.Errorf("%w: project zone %s is paused", ErrZonePaused, invalidZoneID), nil
					}
					return true, ErrWireCut, nil
				}
			}
			return false, nil, nil
		}
		if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
			if _, _, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, w.Source, w.Target); pauseErr != nil {
				return failOnZoneCheckError(pauseErr)
			}
		}
		return false, nil, nil
	}

	// Legacy unattributed run: cancel fail-closed if a touching zone is paused or was paused since enqueue.
	if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
		zonePaused, pausedZoneID, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, w.Source, w.Target)
		if pauseErr != nil {
			return failOnZoneCheckError(pauseErr)
		}
		if zonePaused {
			cancelRunForZoneInPlace(w, r, pausedZoneID, "zone_paused", now)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, *state); writeErr != nil {
				return false, nil, writeErr
			}
			return true, fmt.Errorf("%w: project zone %s is paused", ErrZonePaused, pausedZoneID), nil
		}
	}
	if legacyChecker := e.getLegacyPauseEpochChecker(); legacyChecker != nil {
		staleZoneID, currentlyPaused, staleErr := legacyChecker(scope.TenantID, scope.AccountID, r.CreatedAt, w.Source, w.Target)
		if staleErr != nil {
			return failOnZoneCheckError(staleErr)
		}
		if staleZoneID != "" {
			cancelRunForZoneInPlace(w, r, staleZoneID, "zone_paused", now)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, *state); writeErr != nil {
				return false, nil, writeErr
			}
			if currentlyPaused {
				return true, fmt.Errorf("%w: project zone %s is paused", ErrZonePaused, staleZoneID), nil
			}
			return true, ErrWireCut, nil
		}
	}
	return false, nil, nil
}

func findRunZoneBinding(r persistedHandoffRun, zoneID string) (persistedHandoffZoneBinding, bool) {
	for _, b := range r.ZoneBindings {
		if b.ZoneID == zoneID {
			return b, true
		}
	}
	return persistedHandoffZoneBinding{}, false
}

func bindingIntersectsMembers(b persistedHandoffZoneBinding, roomIDs, agentIDs []string) bool {
	for _, rid := range b.RoomIDs {
		if containsString(roomIDs, rid) {
			return true
		}
	}
	for _, aid := range b.AgentIDs {
		if containsString(agentIDs, aid) {
			return true
		}
	}
	return false
}

func runMatchesZoneCancellation(
	r persistedHandoffRun,
	zoneID string,
	memberScoped bool,
	wireTouches bool,
	roomIDs, agentIDs []string,
) bool {
	if !r.ZoneAttributionRecorded {
		// Pre-upgrade unattributed run: fail closed whenever the wire touches the zone/removed members.
		return wireTouches
	}
	b, ok := findRunZoneBinding(r, zoneID)
	if !ok {
		return false
	}
	if memberScoped {
		return bindingIntersectsMembers(b, roomIDs, agentIDs)
	}
	return true
}

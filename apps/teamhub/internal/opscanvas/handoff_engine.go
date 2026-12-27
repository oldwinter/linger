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

type visibleNodesLoaderFn func(ctx context.Context, scope Scope) (map[string]Node, error)

type handoffZonePauseChecker func(tenantID, accountID string, source, target HandoffEndpoint) (bool, string, error)
type handoffActiveZonesResolver func(tenantID, accountID string, source, target HandoffEndpoint) ([]persistedHandoffZoneBinding, error)
type handoffZoneAttributionValidator func(tenantID, accountID string, bindings []persistedHandoffZoneBinding, source, target HandoffEndpoint) (string, string, bool, error)
type handoffLegacyPauseEpochChecker func(tenantID, accountID string, createdAt time.Time, source, target HandoffEndpoint) (string, bool, error)
type handoffCommittedDispatchLookup func(ctx context.Context, tenantID, wireID, operationID string) (HandoffDispatchReceipt, bool, error)

type handoffWireEngine struct {
	store                   *sidecarStore
	lineageTTL              time.Duration
	inLockLookupTimeout     time.Duration
	queuedRunLeaseTimeout   time.Duration
	cbMu                    sync.RWMutex
	dispatchCB              HandoffDispatchCallback
	committedDispatchLookup handoffCommittedDispatchLookup
	riskAssess              HandoffRiskAssessor
	lockChecker             EnterpriseAutoReviewLockChecker
	endpointAuthorizer      endpointAuthorizerFn
	visibleNodesLoader      visibleNodesLoaderFn
	zonePauseChecker        handoffZonePauseChecker
	activeZonesResolver     handoffActiveZonesResolver
	zoneAttributionValidate handoffZoneAttributionValidator
	legacyPauseEpochChecker handoffLegacyPauseEpochChecker
	queuedRunsMu            sync.Mutex
	activeQueuedRuns        map[string]struct{}
	abandonedQueuedRuns     map[string]time.Time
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
		store:               store,
		lineageTTL:          DefaultHandoffLineageTTL,
		dispatchCB:          dispatchCB,
		riskAssess:          riskAssessor,
		lockChecker:         lockChecker,
		activeQueuedRuns:    make(map[string]struct{}),
		abandonedQueuedRuns: make(map[string]time.Time),
		publisher:           publisher,
		logger:              logger,
		now:                 now,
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

func (e *handoffWireEngine) SetCommittedDispatchLookup(fn handoffCommittedDispatchLookup) {
	e.cbMu.Lock()
	e.committedDispatchLookup = fn
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getCommittedDispatchLookup() handoffCommittedDispatchLookup {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.committedDispatchLookup
}

func (e *handoffWireEngine) getRiskDependencies() (HandoffRiskAssessor, EnterpriseAutoReviewLockChecker) {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.riskAssess, e.lockChecker
}

func (e *handoffWireEngine) SetVisibleNodesLoader(fn visibleNodesLoaderFn) {
	e.cbMu.Lock()
	e.visibleNodesLoader = fn
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getVisibleNodesLoader() visibleNodesLoaderFn {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.visibleNodesLoader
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

func isEndpointAuthorized(visibleNodes map[string]Node, ep HandoffEndpoint) bool {
	if visibleNodes == nil {
		return false
	}
	_, ok := resolveVisibleEndpointNode(visibleNodes, ep)
	return ok
}

func handoffOwnerAuthKey(accountID, humanActorID string) string {
	return accountID + "\x00" + humanActorID
}

func computeHandoffSnapshotDigest(source, target HandoffEndpoint, trigger HandoffTrigger, promptRendered string) string {
	src := source.Normalize()
	dst := target.Normalize()
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "%s\x00%s\x00%s\x00%s", src.CanonicalNodeID(), dst.CanonicalNodeID(), strings.TrimSpace(string(trigger)), promptRendered)
	return hex.EncodeToString(h.Sum(nil))
}

func wireConfigMatchesCandidate(w persistedHandoffWire, cand queuedHandoffCandidate) bool {
	return w.ConfigRevision == cand.configRevision &&
		w.Source.Normalize() == cand.wire.Source.Normalize() &&
		w.Target.Normalize() == cand.wire.Target.Normalize() &&
		w.Trigger == cand.wire.Trigger &&
		SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes) == cand.renderedPrompt &&
		w.RequireOwnerApproval == cand.wire.RequireOwnerApproval &&
		w.YouReview == cand.wire.YouReview &&
		clampSendBackLimit(w.SendBackLimit) == clampSendBackLimit(cand.wire.SendBackLimit)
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
// scope.TenantID whose source and target endpoints remain visible to scope.
func (e *handoffWireEngine) ListWiresForAccount(scope Scope) ([]HandoffWire, error) {
	return e.ListWiresForAccountContext(context.Background(), scope)
}

// ListWiresForAccountContext returns all handoff wires owned by scope.AccountID
// inside scope.TenantID in deterministic order, failing closed whenever live
// endpoint visibility cannot be verified or either endpoint is no longer visible.
func (e *handoffWireEngine) ListWiresForAccountContext(ctx context.Context, scope Scope) ([]HandoffWire, error) {
	if !e.hasEndpointVerifier() {
		return nil, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}
	var out []HandoffWire
	err := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		owned := make([]persistedHandoffWire, 0, len(state.Wires))
		endpoints := make([]HandoffEndpoint, 0, len(state.Wires)*2)
		for _, w := range state.Wires {
			if w.AccountID != scope.AccountID {
				continue
			}
			owned = append(owned, w)
			endpoints = append(endpoints, w.Source, w.Target)
		}
		if len(owned) == 0 {
			out = []HandoffWire{}
			return nil
		}
		authMap, err := e.authorizeEndpoints(lookupCtx, scope, endpoints...)
		if err != nil {
			return err
		}
		out = make([]HandoffWire, 0, len(owned))
		for _, w := range owned {
			if !authMap[w.Source.Normalize().CanonicalNodeID()] || !authMap[w.Target.Normalize().CanonicalNodeID()] {
				continue
			}
			out = append(out, w.toDomain(scope.TenantID))
		}
		sortHandoffWires(out)
		return nil
	})
	return out, err
}

func (e *handoffWireEngine) listWiresForAccountWithVisible(ctx context.Context, scope Scope, visibleNodes map[string]Node) ([]HandoffWire, error) {
	var out []HandoffWire
	err := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		out = make([]HandoffWire, 0, len(state.Wires))
		for _, w := range state.Wires {
			if w.AccountID != scope.AccountID {
				continue
			}
			if visibleNodes != nil {
				if !isEndpointAuthorized(visibleNodes, w.Source) || !isEndpointAuthorized(visibleNodes, w.Target) {
					continue
				}
			}
			out = append(out, w.toDomain(scope.TenantID))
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

	if !e.hasEndpointVerifier() && visibleNodes == nil {
		return HandoffWireCreateResult{}, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}

	aliases := buildTargetCompletionAliases(raw)
	srcCanonical := source.CanonicalNodeID()
	dstCanonical := target.CanonicalNodeID()

	var result HandoffWireCreateResult
	err = e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()

		// 1. Enforce live caller authorization on BOTH endpoints inside the wire
		// lock FIRST so unprivileged callers cannot probe invisible nodes via
		// cycle or idempotency errors and revocations cannot race past Create.
		authMap, authErr := e.authorizeEndpointsForMutation(lookupCtx, scope, visibleNodes, source, target)
		if authErr != nil {
			return authErr
		}
		if !authMap[srcCanonical] {
			return fmt.Errorf("%w: source %s", ErrNodeNotFound, srcCanonical)
		}
		if !authMap[dstCanonical] {
			return fmt.Errorf("%w: target %s", ErrNodeNotFound, dstCanonical)
		}

		// 2. Reject self-loops and direct execution-alias self-loops immediately (even when created disabled).
		if srcCanonical == dstCanonical {
			return &WireCycleError{
				SelfLoop: true,
				Path:     []string{srcCanonical, dstCanonical},
			}
		}
		if containsString(aliases[dstCanonical], srcCanonical) {
			sanitizedPath, sanitizeErr := e.sanitizeCyclePath(lookupCtx, scope, []string{srcCanonical, dstCanonical, srcCanonical}, visibleNodes)
			if sanitizeErr != nil {
				return sanitizeErr
			}
			return &WireCycleError{
				SelfLoop: true,
				Path:     sanitizedPath,
			}
		}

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
				sanitizedPath, sanitizeErr := e.sanitizeCyclePath(lookupCtx, scope, cycle, visibleNodes)
				if sanitizeErr != nil {
					return sanitizeErr
				}
				return &WireCycleError{
					SelfLoop: selfLoop,
					Path:     sanitizedPath,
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
			ConfigRevision:        1,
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
		nextSource = &s
	}
	var nextTarget *HandoffEndpoint
	if input.Target != nil {
		t := input.Target.Normalize()
		if !t.ValidTarget() {
			return HandoffWireUpdateResult{}, fmt.Errorf("%w: target must specify kind (room|agent) and valid id", ErrInvalidInput)
		}
		nextTarget = &t
	}
	if !e.hasEndpointVerifier() && visibleNodes == nil {
		return HandoffWireUpdateResult{}, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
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
	err := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()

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

		prevWire := state.Wires[idx]
		candidate := prevWire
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

		// Re-verify live caller authorization on BOTH source and target INSIDE
		// withWireLock on every Update, even when source or target was omitted.
		authMap, authErr := e.authorizeEndpointsForMutation(lookupCtx, scope, visibleNodes, candidate.Source, candidate.Target)
		if authErr != nil {
			return authErr
		}
		if !authMap[candSrc] {
			return fmt.Errorf("%w: source %s", ErrNodeNotFound, candSrc)
		}
		if !authMap[candDst] {
			return fmt.Errorf("%w: target %s", ErrNodeNotFound, candDst)
		}

		// Self-loop and direct execution-alias self-loop check on updated endpoints.
		if candSrc == candDst {
			return &WireCycleError{SelfLoop: true, Path: []string{candSrc, candDst}}
		}
		if containsString(aliases[candDst], candSrc) {
			sanitizedPath, sanitizeErr := e.sanitizeCyclePath(lookupCtx, scope, []string{candSrc, candDst, candSrc}, visibleNodes)
			if sanitizeErr != nil {
				return sanitizeErr
			}
			return &WireCycleError{
				SelfLoop: true,
				Path:     sanitizedPath,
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
				sanitizedPath, sanitizeErr := e.sanitizeCyclePath(lookupCtx, scope, cycle, visibleNodes)
				if sanitizeErr != nil {
					return sanitizeErr
				}
				return &WireCycleError{
					SelfLoop: selfLoop,
					Path:     sanitizedPath,
				}
			}
		}

		now := e.now().UTC()
		if candidate.ConfigRevision == 0 {
			candidate.ConfigRevision = 1
		}
		candidate.ConfigRevision++

		dispatchConfigChanged := candidate.Source.Normalize() != prevWire.Source.Normalize() ||
			candidate.Target.Normalize() != prevWire.Target.Normalize() ||
			candidate.Trigger != prevWire.Trigger ||
			candidate.HandoffPromptTemplate != prevWire.HandoffPromptTemplate

		var cancelledPending, untouchedDownstream int
		if prevEnabled && !candidate.Enabled {
			liveRunning := countLiveRunningOnEndpoint(raw, visibleNodes, candidate.Target)
			if refreshLiveRunning != nil && lookupCtx.Err() == nil {
				freshCount, freshErr := refreshLiveRunning(lookupCtx, candidate.Target)
				if freshErr == nil {
					liveRunning = freshCount
				}
			}
			cancelledPending, untouchedDownstream = cutWirePendingRuns(&candidate, liveRunning, now)
		} else if dispatchConfigChanged {
			cancelledPending = invalidateAwaitingApprovalRuns(&candidate, now)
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
	if !e.hasEndpointVerifier() {
		return DeleteHandoffWireResult{}, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}

	var result DeleteHandoffWireResult
	err := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()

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
		authMap, authErr := e.authorizeEndpoints(lookupCtx, scope, target.Source, target.Target)
		if authErr != nil {
			return authErr
		}
		bothVisible := authMap[target.Source.Normalize().CanonicalNodeID()] &&
			authMap[target.Target.Normalize().CanonicalNodeID()]

		var (
			cancelledPending    int
			untouchedDownstream int
			receipt             *HandoffRunReceipt
		)
		if bothVisible {
			liveRunning := 0
			if refreshLiveRunning != nil && lookupCtx.Err() == nil {
				freshCount, freshErr := refreshLiveRunning(lookupCtx, target.Target)
				if freshErr == nil {
					liveRunning = freshCount
				}
			}
			cancelledPending, untouchedDownstream = cutWirePendingRuns(&target, liveRunning, now)
			receipt = cloneHandoffRunReceipt(target.LastRunReceipt)
		} else {
			// When access to either endpoint has been revoked, still allow the
			// owner to delete the stale wire and cancel pending runs, but skip
			// CountLiveRunningOnTarget completely and omit LastRunReceipt so
			// revoked-target live execution activity can never be probed.
			cancelledPending, _ = cutWirePendingRuns(&target, 0, now)
			untouchedDownstream = 0
			receipt = nil
		}

		state.Wires = append(state.Wires[:idx], state.Wires[idx+1:]...)
		state.DeletedTombstones = append(state.DeletedTombstones, persistedDeletedWire{
			WireID:         target.WireID,
			AccountID:      target.AccountID,
			DeletedAt:      now,
			LastRunReceipt: cloneHandoffRunReceipt(receipt),
		})

		if err := e.store.writeHandoffStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		result = DeleteHandoffWireResult{
			WireID:                          target.WireID,
			Deleted:                         true,
			CancelledPendingCount:           cancelledPending,
			UntouchedRunningDownstreamCount: untouchedDownstream,
			LastRunReceipt:                  cloneHandoffRunReceipt(receipt),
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
		cancelledOpIDs     []string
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
			clearQueuedRunMetadata(r)
			cancelledPending++
			cancelledOpIDs = append(cancelledOpIDs, r.OperationID)
			lastCancelledOpID = r.OperationID
			lastCancelledHop = r.HopCount
			lastCancelledChain = r.ChainID
		case HandoffRunStatusDispatched:
			dispatchedCount++
		}
	}
	for _, opID := range cancelledOpIDs {
		wire.Runs = stripQueuedLeaseSupersededSentinels(wire.Runs, opID)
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

// invalidateAwaitingApprovalRuns cancels pending awaiting_approval and
// awaiting_review runs when dispatch-defining wire fields (source, target,
// trigger, or prompt) change so ApproveRun and SendBackRun can never suffer a
// target/prompt bait-and-switch.
func invalidateAwaitingApprovalRuns(wire *persistedHandoffWire, now time.Time) int {
	var (
		cancelled      int
		lastRec        *HandoffRunReceipt
		cancelledOpIDs []string
	)
	for i := range wire.Runs {
		r := &wire.Runs[i]
		if r.Status != HandoffRunStatusAwaitingApproval && r.Status != HandoffRunStatusAwaitingReview {
			continue
		}
		r.Status = HandoffRunStatusCancelled
		r.ReasonCode = "wire_config_changed"
		r.Message = "Cancelled because handoff wire source, target, trigger, or prompt changed while awaiting approval"
		r.CancelledAt = &now
		r.UpdatedAt = now
		clearQueuedRunMetadata(r)
		rec := r.toReceipt()
		lastRec = &rec
		cancelledOpIDs = append(cancelledOpIDs, r.OperationID)
		cancelled++
	}
	for _, opID := range cancelledOpIDs {
		wire.Runs = stripQueuedLeaseSupersededSentinels(wire.Runs, opID)
	}
	if lastRec != nil {
		wire.LastRunReceipt = lastRec
	}
	return cancelled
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
	wire                   HandoffWire
	configRevision         uint64
	renderedPrompt         string
	operationID            string
	queuedAttemptID        string
	chainID                string
	hopCount               int
	visitedNodes           []string
	triggeredAt            time.Time
	risk                   HandoffRiskDecision
	consumedActiveLineage  []persistedActiveLineage
	consumedDispatchedMsgs []persistedDispatchedMessage
}

type candidateLineageCapture struct {
	msgIDs       map[string]struct{}
	chainWires   map[string]struct{}
	tenantChains map[string]struct{}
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

	if !e.hasEndpointVerifier() {
		return nil, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}

	var (
		immediateReceipts []HandoffRunReceipt
		candidates        []queuedHandoffCandidate
		activeKeys        []string
		mutatedInPhase1   bool
		phase1Errs        []error
	)
	defer func() {
		e.unmarkActiveQueuedRuns(activeKeys)
	}()

	// Phase 1: Atomically verify live endpoint authorization inside withWireLock,
	// inspect matching enabled wires, enforce idempotency and runtime cycle +
	// hop<=5 circuit breakers, and persist UNCLAIMED queued runs (immediately
	// cancellable by Cut-to-Cancel during Phase 2).
	err := e.store.withWireLockCtx(ctx, tenantID, func() error {
		state, err := e.store.readHandoffStateUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		state.ActiveLineage = pruneExpiredActiveLineage(state.ActiveLineage, now, e.lineageTTL)
		state.DispatchedMessages = pruneExpiredDispatchedMessages(state.DispatchedMessages, now, e.lineageTTL)

		ownerScopes := make(map[string]Scope)
		ownerEndpoints := make(map[string][]HandoffEndpoint)
		for _, ev := range validEvents {
			for _, w := range state.Wires {
				if !w.Enabled || w.Source.Normalize() != ev.Source || w.Trigger != ev.Trigger {
					continue
				}
				ownerKey := handoffOwnerAuthKey(w.AccountID, w.HumanActorID)
				if _, exists := ownerScopes[ownerKey]; !exists {
					ownerScopes[ownerKey] = Scope{
						TenantID:     tenantID,
						AccountID:    w.AccountID,
						HumanActorID: w.HumanActorID,
					}
				}
				ownerEndpoints[ownerKey] = append(ownerEndpoints[ownerKey], w.Source, w.Target)
			}
		}
		ownerKeys := make([]string, 0, len(ownerScopes))
		for ownerKey := range ownerScopes {
			ownerKeys = append(ownerKeys, ownerKey)
		}
		sort.Strings(ownerKeys)
		ownerAuthMap := make(map[string]map[string]bool, len(ownerScopes))
		ownerAuthErr := make(map[string]error)
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()
		recordedLookupErr := false
		for _, ownerKey := range ownerKeys {
			if lookupErr := lookupCtx.Err(); lookupErr != nil {
				ownerAuthErr[ownerKey] = lookupErr
				if !recordedLookupErr {
					phase1Errs = append(phase1Errs, lookupErr)
					recordedLookupErr = true
				}
				continue
			}
			ownerScope := ownerScopes[ownerKey]
			authMap, authErr := e.authorizeEndpoints(lookupCtx, ownerScope, ownerEndpoints[ownerKey]...)
			if authErr != nil {
				ownerAuthErr[ownerKey] = authErr
				phase1Errs = append(phase1Errs, authErr)
				if lookupErr := lookupCtx.Err(); lookupErr != nil && errors.Is(authErr, lookupErr) {
					recordedLookupErr = true
				}
				continue
			}
			ownerAuthMap[ownerKey] = authMap
		}
		if callerErr := ctx.Err(); callerErr != nil {
			return callerErr
		}

		// Reclaim abandoned or lease-expired queued runs on matching enabled
		// wires ONLY when the run matches an incoming event's OperationID (or
		// SourceEventID), reconciling already-committed PG dispatches first so
		// crash-window retries never duplicate messages and unrelated in-flight
		// events on the same wire are never dropped.
		leaseTTL := e.queuedRunLeaseTTL()
		committedLookup := e.getCommittedDispatchLookup()
		reclaimedKeys := make([]string, 0)
		newActiveKeys := make([]string, 0)
		reclaimedOldRuns := make(map[string]reclaimedQueuedRunMeta)
		for i := range state.Wires {
			w := &state.Wires[i]
			if !w.Enabled || len(w.Runs) == 0 {
				continue
			}
			matchingOps, matchingSourceEvents := matchingIncomingEventsForWire(*w, validEvents)
			if len(matchingOps) == 0 && len(matchingSourceEvents) == 0 {
				continue
			}
			ownerKey := handoffOwnerAuthKey(w.AccountID, w.HumanActorID)
			if ownerAuthErr[ownerKey] != nil {
				continue
			}
			if !ownerAuthMap[ownerKey][w.Source.Normalize().CanonicalNodeID()] {
				continue
			}

			// Drop any orphaned superseded sentinel whose queued replacement run is already gone.
			activeQueuedOps := make(map[string]struct{}, len(w.Runs))
			activeQueuedSourceEvents := make(map[string]struct{}, len(w.Runs))
			for _, r := range w.Runs {
				if r.Status == HandoffRunStatusQueued {
					if r.OperationID != "" {
						activeQueuedOps[r.OperationID] = struct{}{}
					}
					if r.SourceEventID != "" {
						activeQueuedSourceEvents[r.SourceEventID] = struct{}{}
					}
				}
			}

			wireMutated := false
			reconciledOps := make(map[string]struct{})
			kept := make([]persistedHandoffRun, 0, len(w.Runs))
			for _, existing := range w.Runs {
				if isQueuedLeaseSupersededSentinel(existing) {
					if !isProtectedQueuedLeaseSupersededSentinel(existing, activeQueuedOps, activeQueuedSourceEvents) {
						wireMutated = true
						continue
					}
					kept = append(kept, existing)
					continue
				}
				if existing.Status != HandoffRunStatusQueued ||
					!queuedRunMatchesIncomingEvent(existing, matchingOps, matchingSourceEvents) {
					kept = append(kept, existing)
					continue
				}
				key := queuedRunTrackingKey(tenantID, w.WireID, existing.OperationID, effectiveQueuedAttemptID(existing))
				if !e.isQueuedRunReclaimable(key, existing, now, leaseTTL) {
					kept = append(kept, existing)
					continue
				}
				if committedLookup != nil {
					if lookupErr := lookupCtx.Err(); lookupErr != nil {
						phase1Errs = append(phase1Errs, lookupErr)
						kept = append(kept, existing)
						continue
					}
					committedReceipt, found, lookupErr := committedLookup(lookupCtx, tenantID, w.WireID, existing.OperationID)
					if lookupErr != nil {
						phase1Errs = append(phase1Errs, lookupErr)
						kept = append(kept, existing)
						continue
					}
					if found {
						target := existing.SnapshotTarget.Normalize()
						if !target.ValidTarget() {
							target = w.Target.Normalize()
						}
						effectiveMax := clampHandoffHops(w.MaxHops)
						ts := now
						if !committedReceipt.DispatchedAt.IsZero() {
							ts = committedReceipt.DispatchedAt.UTC()
						}
						existing.Status = HandoffRunStatusDispatched
						existing.ReasonCode = ""
						existing.Message = SanitizeSingleLine(
							fmt.Sprintf("Dispatched handoff to %s (hop %d/%d)", target.CanonicalNodeID(), existing.HopCount, effectiveMax),
							MaxSummaryRunes,
						)
						existing.DispatchedAt = &ts
						existing.UpdatedAt = now
						clearQueuedRunMetadata(&existing)
						recordDispatchedLineage(
							&state,
							w.AccountID,
							w.WireID,
							target,
							committedReceipt,
							existing.ChainID,
							existing.HopCount,
							existing.VisitedNodeIDs,
							now,
							e.lineageTTL,
						)
						reclaimedKeys = append(reclaimedKeys, key)
						reconciledOps[existing.OperationID] = struct{}{}
						kept = append(kept, existing)
						immediateReceipts = append(immediateReceipts, existing.toReceipt())
						wireMutated = true
						continue
					}
				}
				meta := reclaimedQueuedRunMeta{
					opID:          existing.OperationID,
					sourceEventID: existing.SourceEventID,
					createdAt:     existing.CreatedAt,
				}
				recordReclaimedQueuedMeta(reclaimedOldRuns, w.WireID, meta)
				reclaimedKeys = append(reclaimedKeys, key)
				restoreConsumedLineageUnlocked(
					&state,
					existing.QueuedConsumedActiveLineage,
					existing.QueuedConsumedDispatchedMsgs,
					now,
					e.lineageTTL,
				)
				wireMutated = true
			}
			if wireMutated {
				for opID := range reconciledOps {
					kept = stripQueuedLeaseSupersededSentinels(kept, opID)
				}
				w.Runs = trimPersistedHandoffRuns(kept, MaxTerminalHandoffRunsRetained)
				recomputeWireLastRunReceipt(w)
				w.UpdatedAt = now
				mutatedInPhase1 = true
			}
		}

		consumedChainWires := make(map[string]struct{})
		consumedTenantChains := make(map[string]struct{})
		blockedChainWires := make(map[string]struct{})
		blockedTenantChains := make(map[string]struct{})
		consumedMessageIDs := make(map[string]struct{})
		clearActiveNodeKeys := make(map[string]struct{})
		candCaptures := make([]candidateLineageCapture, 0)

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

				// Enforce live owner authorization on source and target before recording
				// any run or receipt so revoked-source rooms cannot leak activity and
				// visibility loader errors fail closed with 0 dispatches.
				ownerKey := handoffOwnerAuthKey(w.AccountID, w.HumanActorID)
				if ownerAuthErr[ownerKey] != nil {
					continue
				}
				authMap := ownerAuthMap[ownerKey]
				if !authMap[w.Source.Normalize().CanonicalNodeID()] {
					continue
				}
				if !authMap[w.Target.Normalize().CanonicalNodeID()] {
					opID := deriveTriggerOperationID(w.WireID, event.Trigger, event.SourceEventID, event.OperationID)
					if hasExistingHandoffRun(w.Runs, opID, event.SourceEventID) {
						continue
					}
					unauthErr := fmt.Errorf("%w: target %s is no longer authorized for this owner", ErrWakeUnauthorized, w.Target.CanonicalNodeID())
					phase1Errs = append(phase1Errs, unauthErr)
					run := persistedHandoffRun{
						OperationID:   opID,
						SourceEventID: event.SourceEventID,
						Status:        HandoffRunStatusFailed,
						ReasonCode:    "target_unauthorized",
						Message:       SanitizeSingleLine("Target room or agent is no longer authorized for this owner", MaxSummaryRunes),
						CreatedAt:     now,
						UpdatedAt:     now,
					}
					rec := run.toReceipt()
					w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
					w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
					w.LastRunReceipt = &rec
					w.UpdatedAt = now
					immediateReceipts = append(immediateReceipts, rec)
					mutatedInPhase1 = true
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
						w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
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
						w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
						w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
						w.LastRunReceipt = &rec
						w.UpdatedAt = now
						immediateReceipts = append(immediateReceipts, rec)
						mutatedInPhase1 = true
						continue
					}
				}

				// Resolve incoming lineage at tenant scope WITHOUT consuming it
				// yet; blocked_cycle and blocked_max_hops runs must never consume
				// the upstream lineage marker.
				var (
					lineage             HandoffLineage
					matchedChainID      string
					matchedSourceWireID string
				)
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
				case event.StrictMessageLineage:
					if verifiedMsgLineage != nil {
						lineage = HandoffLineage{
							ChainID:        verifiedMsgLineage.ChainID,
							HopCount:       verifiedMsgLineage.HopCount,
							VisitedNodeIDs: append([]string(nil), verifiedMsgLineage.VisitedNodeIDs...),
						}
					} else {
						lineage = HandoffLineage{
							ChainID:        newRandomHexID("hchain"),
							HopCount:       0,
							VisitedNodeIDs: []string{sourceKey},
						}
					}
				default:
					lineage, matchedChainID, matchedSourceWireID = resolveIncomingLineage(nil, state.ActiveLineage, sourceKey, lookupKeys)
				}
				visited := appendUnique(append([]string(nil), lineage.VisitedNodeIDs...), sourceKey)
				incomingHop := max(0, lineage.HopCount)
				nextHop := incomingHop + 1
				effectiveMax := clampHandoffHops(w.MaxHops)
				targetKey := w.Target.CanonicalNodeID()

				recordBlockedLineage := func() {
					if matchedChainID != "" {
						if matchedSourceWireID != "" {
							blockedChainWires[matchedChainID+"\x00"+matchedSourceWireID] = struct{}{}
						} else {
							blockedTenantChains[matchedChainID] = struct{}{}
						}
					}
					for _, cid := range verifiedMsgChains {
						blockedTenantChains[cid] = struct{}{}
					}
					if event.Lineage != nil && lineage.ChainID != "" {
						blockedTenantChains[lineage.ChainID] = struct{}{}
					}
				}

				// Defense-in-depth runtime cycle guard (even if wire graph changed mid-flight).
				if containsString(visited, targetKey) {
					recordBlockedLineage()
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
					w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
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
					recordBlockedLineage()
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
					w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
					w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
					w.LastRunReceipt = &rec
					w.UpdatedAt = now
					immediateReceipts = append(immediateReceipts, rec)
					mutatedInPhase1 = true
					continue
				}

				// Defense-in-depth send-back circuit breaker guard across automated
				// upstream regenerations on the same chain: if a prior run on this
				// wire & chain already tripped the breaker, refuse infinite loops
				// without consuming upstream lineage markers.
				// Preserve the snapshotted run-level sendBackLimit across regenerations
				// on the same chain so mutating the wire cannot expand an in-flight cap.
				effectiveSendBackLimit := clampSendBackLimit(w.SendBackLimit)
				priorSendBackCount, priorLimit, priorTripped, priorHistory := carryForwardSendBackState(w.Runs, lineage.ChainID)
				if priorLimit >= MinSendBackLimit && priorLimit <= MaxSendBackLimit {
					effectiveSendBackLimit = priorLimit
				}
				if priorTripped || (w.YouReview && priorSendBackCount >= effectiveSendBackLimit && priorSendBackCount > 0 && hasTrippedChainRun(w.Runs, lineage.ChainID)) {
					recordBlockedLineage()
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
					w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
					w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
					w.LastRunReceipt = &rec
					w.UpdatedAt = now
					immediateReceipts = append(immediateReceipts, rec)
					mutatedInPhase1 = true
					continue
				}

				// Only mark matched upstream lineage for consumption once this
				// wire actually clears cycle, maxHops, and send-back breaker guards and queues.
				capture := candidateLineageCapture{}
				switch {
				case event.Lineage != nil:
					consumedTenantChains[lineage.ChainID] = struct{}{}
					capture.tenantChains = map[string]struct{}{lineage.ChainID: {}}
				case event.StrictMessageLineage:
					if verifiedMsgLineage != nil {
						capture.msgIDs = make(map[string]struct{}, len(event.SourceMessageIDs))
						for _, mid := range event.SourceMessageIDs {
							if trimmed := strings.TrimSpace(mid); trimmed != "" {
								consumedMessageIDs[trimmed] = struct{}{}
								capture.msgIDs[trimmed] = struct{}{}
							}
						}
						capture.tenantChains = make(map[string]struct{}, len(verifiedMsgChains))
						for _, cid := range verifiedMsgChains {
							consumedTenantChains[cid] = struct{}{}
							capture.tenantChains[cid] = struct{}{}
						}
					}
				default:
					if matchedChainID != "" {
						if matchedSourceWireID != "" {
							chainWireKey := matchedChainID + "\x00" + matchedSourceWireID
							consumedChainWires[chainWireKey] = struct{}{}
							capture.chainWires = map[string]struct{}{chainWireKey: {}}
						} else {
							consumedTenantChains[matchedChainID] = struct{}{}
							capture.tenantChains = map[string]struct{}{matchedChainID: {}}
						}
					}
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

				// Persist unclaimed queued run with immutable dispatch snapshot so a
				// concurrent Cut-to-Cancel or config mutation during unlocked Phase 2
				// cannot bypass risk evaluation or approval bindings.
				if w.ConfigRevision == 0 {
					w.ConfigRevision = 1
				}
				renderedPrompt := SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes)
				normSrc := w.Source.Normalize()
				normDst := w.Target.Normalize()
				queuedAttemptID := newRandomHexID("hqatt")
				runCreatedAt := now
				if reclaimedMeta, wasReclaimed := lookupReclaimedQueuedMeta(reclaimedOldRuns, w.WireID, opID, event.SourceEventID); wasReclaimed {
					sentinelCreatedAt := reclaimedMeta.createdAt
					if sentinelCreatedAt.IsZero() {
						sentinelCreatedAt = now
					}
					sentinelSourceEventID := reclaimedMeta.sourceEventID
					if sentinelSourceEventID == "" {
						sentinelSourceEventID = event.SourceEventID
					}
					sentinelCreatedAt = upsertQueuedLeaseSupersededSentinel(w, reclaimedMeta.opID, sentinelSourceEventID, sentinelCreatedAt, now)
					if !runCreatedAt.After(sentinelCreatedAt) {
						runCreatedAt = sentinelCreatedAt.Add(time.Nanosecond)
					}
				}
				leaseExpiresAt := runCreatedAt.Add(leaseTTL)
				claimExpiresAt := leaseExpiresAt
				run := persistedHandoffRun{
					OperationID:             opID,
					SourceEventID:           event.SourceEventID,
					Status:                  HandoffRunStatusQueued,
					ChainID:                 lineage.ChainID,
					HopCount:                nextHop,
					VisitedNodeIDs:          visited,
					ZoneAttributionRecorded: true,
					ZoneBindings:            zoneBindings,
					WireConfigRevision:      w.ConfigRevision,
					SnapshotSource:          normSrc,
					SnapshotTarget:          normDst,
					SnapshotTrigger:         w.Trigger,
					SnapshotDigest:          computeHandoffSnapshotDigest(normSrc, normDst, w.Trigger, renderedPrompt),
					PromptRendered:          renderedPrompt,
					Message:                 "Queued for risk evaluation and handoff dispatch",
					SendBackCount:           priorSendBackCount,
					SendBackLimit:           effectiveSendBackLimit,
					SendBackHistory:         priorHistory,
					CreatedAt:               runCreatedAt,
					UpdatedAt:               runCreatedAt,
					ClaimToken:              queuedAttemptID,
					ClaimExpiresAt:          &claimExpiresAt,
					QueuedAttemptID:         queuedAttemptID,
					QueuedLeaseExpiresAt:    &leaseExpiresAt,
				}
				rec := run.toReceipt()
				w.Runs = trimPersistedHandoffRuns(append(w.Runs, run), MaxTerminalHandoffRunsRetained)
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				mutatedInPhase1 = true

				candidates = append(candidates, queuedHandoffCandidate{
					wire:            w.toDomain(tenantID),
					configRevision:  w.ConfigRevision,
					renderedPrompt:  renderedPrompt,
					operationID:     opID,
					queuedAttemptID: queuedAttemptID,
					chainID:         lineage.ChainID,
					hopCount:        nextHop,
					visitedNodes:    visited,
					triggeredAt:     runCreatedAt,
				})
				newActiveKeys = append(newActiveKeys, queuedRunTrackingKey(tenantID, w.WireID, opID, queuedAttemptID))
				candCaptures = append(candCaptures, capture)
			}
		}

		// Never consume any lineage marker that blocked a wire in this batch.
		for key := range blockedChainWires {
			delete(consumedChainWires, key)
		}
		for cid := range blockedTenantChains {
			delete(consumedTenantChains, cid)
		}

		// Snapshot lineage entries actually consumed on behalf of queued
		// candidates so cancellation cleanup can restore them for retries.
		if len(consumedMessageIDs) > 0 {
			for _, entry := range state.DispatchedMessages {
				if _, consumed := consumedMessageIDs[entry.MessageID]; !consumed {
					continue
				}
				for k := range candCaptures {
					if _, ok := candCaptures[k].msgIDs[entry.MessageID]; ok {
						cloned := entry
						cloned.VisitedNodeIDs = append([]string(nil), entry.VisitedNodeIDs...)
						candidates[k].consumedDispatchedMsgs = append(candidates[k].consumedDispatchedMsgs, cloned)
					}
				}
			}
			before := len(state.DispatchedMessages)
			state.DispatchedMessages = consumeDispatchedMessages(state.DispatchedMessages, consumedMessageIDs)
			if len(state.DispatchedMessages) != before {
				mutatedInPhase1 = true
			}
		}
		if len(consumedChainWires) > 0 || len(consumedTenantChains) > 0 || len(clearActiveNodeKeys) > 0 {
			for _, entry := range state.ActiveLineage {
				chainWireKey := entry.ChainID + "\x00" + entry.SourceWireID
				consumedByWire := entry.SourceWireID != "" && hasMapKey(consumedChainWires, chainWireKey)
				consumedByChain := hasMapKey(consumedTenantChains, entry.ChainID)
				if !consumedByWire && !consumedByChain {
					continue
				}
				for k := range candCaptures {
					matchedWire := consumedByWire && hasMapKey(candCaptures[k].chainWires, chainWireKey)
					matchedChain := consumedByChain && hasMapKey(candCaptures[k].tenantChains, entry.ChainID)
					if matchedWire || matchedChain {
						cloned := entry
						cloned.VisitedNodeIDs = append([]string(nil), entry.VisitedNodeIDs...)
						candidates[k].consumedActiveLineage = append(candidates[k].consumedActiveLineage, cloned)
					}
				}
			}
			before := len(state.ActiveLineage)
			state.ActiveLineage = consumeActiveLineage(state.ActiveLineage, consumedChainWires, consumedTenantChains, clearActiveNodeKeys)
			if len(state.ActiveLineage) != before {
				mutatedInPhase1 = true
			}
		}

		for k := range candidates {
			if len(candidates[k].consumedActiveLineage) == 0 && len(candidates[k].consumedDispatchedMsgs) == 0 {
				continue
			}
			wireIdx := findWireIndexByID(state.Wires, candidates[k].wire.WireID)
			if wireIdx < 0 {
				continue
			}
			runIdx := findQueuedRunIndexForCandidate(state.Wires[wireIdx].Runs, candidates[k])
			if runIdx < 0 {
				continue
			}
			r := &state.Wires[wireIdx].Runs[runIdx]
			r.QueuedConsumedActiveLineage = cloneActiveLineageEntries(candidates[k].consumedActiveLineage)
			r.QueuedConsumedDispatchedMsgs = cloneDispatchedMessageEntries(candidates[k].consumedDispatchedMsgs)
		}

		if mutatedInPhase1 {
			if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
				return writeErr
			}
			e.clearAbandonedQueuedRuns(reclaimedKeys)
			activeKeys = newActiveKeys
			e.markActiveQueuedRuns(activeKeys)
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
		return immediateReceipts, errors.Join(phase1Errs...)
	}

	// Phase 2: Outside flock, evaluate risk/cross-trust/policy gate ONLY.
	// Endpoint authorization is re-verified inside Phase 3's wire lock so a
	// concurrent revocation cannot race past dispatch.
	assessor, lockChecker := e.getRiskDependencies()
	for i := range candidates {
		if ctx.Err() != nil {
			break
		}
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
	// its config revision/snapshot matches Phase 2, endpoints remain authorized
	// INSIDE withWireLock, and the run is STILL queued (not cut/cancelled during
	// Phase 2), then either suspend in awaiting_approval or linearize dispatchCB + commit.
	dispatchCB := e.getDispatchCallback()
	finalReceipts := append([]HandoffRunReceipt(nil), immediateReceipts...)
	errs := append([]error(nil), phase1Errs...)
	publishedAny := mutatedInPhase1

	// If caller ctx was cancelled during Phase 2, clean up still-queued runs
	// under a bounded detached context without advancing to awaiting_approval
	// or dispatching wakes so retries of the same SourceEventID recover cleanly.
	if cancelErr := ctx.Err(); cancelErr != nil {
		cleaned, cleanupErr := e.cleanupQueuedCandidatesOnCancel(ctx, tenantID, candidates)
		errs = append(errs, cancelErr)
		if cleanupErr != nil {
			errs = append(errs, cleanupErr)
		}
		if publishedAny || cleaned {
			pubCtx, pubCancel := context.WithTimeout(context.WithoutCancel(ctx), inLockEndpointLookupTimeout)
			e.publishUpdate(pubCtx, tenantID)
			pubCancel()
		}
		return finalReceipts, errors.Join(errs...)
	}

	for i, cand := range candidates {
		if cancelErr := ctx.Err(); cancelErr != nil {
			cleaned, cleanupErr := e.cleanupQueuedCandidatesOnCancel(ctx, tenantID, candidates[i:])
			errs = append(errs, cancelErr)
			if cleanupErr != nil {
				errs = append(errs, cleanupErr)
			}
			if cleaned {
				publishedAny = true
			}
			break
		}
		enteredLock := false
		dispatchedInPhase3 := false
		rolledBackInPhase3 := false
		candKey := queuedRunTrackingKey(tenantID, cand.wire.WireID, cand.operationID, cand.queuedAttemptID)
		commitErr := e.store.withWireLockCtx(ctx, tenantID, func() error {
			enteredLock = true
			lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
			defer cancelLookup()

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
			runIdx := findQueuedRunIndexForCandidate(w.Runs, cand)
			if runIdx < 0 {
				// Run was already cancelled, reclaimed by a newer retry, or settled during Phase 2 -> 0 dispatches!
				return nil
			}
			r := &w.Runs[runIdx]
			if !w.Enabled {
				r.Status = HandoffRunStatusCancelled
				r.ReasonCode = "wire_cut"
				r.Message = "Cancelled because handoff wire was disabled"
				r.CancelledAt = &now
				r.UpdatedAt = now
				clearQueuedRunMetadata(r)
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}
			// Fail closed if wire configuration changed during unlocked Phase 2 so
			// stale risk decisions can never dispatch mutated targets or prompts.
			if !wireConfigMatchesCandidate(*w, cand) {
				r.Status = HandoffRunStatusCancelled
				r.ReasonCode = "wire_config_changed"
				r.Message = "Cancelled because handoff wire configuration changed during risk evaluation"
				r.CancelledAt = &now
				r.UpdatedAt = now
				clearQueuedRunMetadata(r)
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}

			dispatchSource := cand.wire.Source.Normalize()
			dispatchTarget := cand.wire.Target.Normalize()

			// Re-verify live endpoint authorization INSIDE withWireLock before
			// approval suspension or dispatch so revocations cannot race past Phase 3.
			authMap, authErr := e.authorizeEndpoints(lookupCtx, Scope{
				TenantID:     tenantID,
				AccountID:    w.AccountID,
				HumanActorID: w.HumanActorID,
			}, dispatchSource, dispatchTarget)
			if authErr != nil {
				errs = append(errs, authErr)
				if rollbackQueuedCandidateUnlocked(&state, cand, now, e.lineageTTL) {
					publishedAny = true
					return e.store.writeHandoffStateUnlocked(tenantID, state)
				}
				return nil
			}
			if !authMap[dispatchSource.CanonicalNodeID()] {
				if rollbackQueuedCandidateUnlocked(&state, cand, now, e.lineageTTL) {
					publishedAny = true
					return e.store.writeHandoffStateUnlocked(tenantID, state)
				}
				return nil
			}
			if !authMap[dispatchTarget.CanonicalNodeID()] {
				unauthErr := fmt.Errorf("%w: target %s is no longer authorized for this owner", ErrWakeUnauthorized, dispatchTarget.CanonicalNodeID())
				errs = append(errs, unauthErr)
				r.Status = HandoffRunStatusFailed
				r.ReasonCode = "target_unauthorized"
				r.Message = SanitizeSingleLine("Target room or agent is no longer authorized for this owner", MaxSummaryRunes)
				r.UpdatedAt = now
				clearQueuedRunMetadata(r)
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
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
						invalidZoneID, reasonCode, _, valErr := validator(tenantID, w.AccountID, r.ZoneBindings, dispatchSource, dispatchTarget)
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
							rec := cancelRunForZoneInPlace(w, r, invalidZoneID, reasonCode, now)
							if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
								return writeErr
							}
							finalReceipts = append(finalReceipts, rec)
							publishedAny = true
							return nil
						}
					}
				} else if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
					// Fail closed if the zone store itself is unreadable; ignore
					// pauses on unrelated later zones for 0-binding attributed runs.
					if _, _, pauseErr := pauseChecker(tenantID, w.AccountID, dispatchSource, dispatchTarget); pauseErr != nil {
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
					zonePaused, pausedZoneID, pauseErr := pauseChecker(tenantID, w.AccountID, dispatchSource, dispatchTarget)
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
						rec := cancelRunForZoneInPlace(w, r, pausedZoneID, "zone_paused", now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, rec)
						publishedAny = true
						return nil
					}
				}
				if legacyChecker := e.getLegacyPauseEpochChecker(); legacyChecker != nil {
					if staleZoneID, _, staleErr := legacyChecker(tenantID, w.AccountID, r.CreatedAt, dispatchSource, dispatchTarget); staleErr != nil {
						rec := failRunForZoneCheckErrorInPlace(w, r, now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, rec)
						publishedAny = true
						return nil
					} else if staleZoneID != "" {
						rec := cancelRunForZoneInPlace(w, r, staleZoneID, "zone_paused", now)
						if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
							return writeErr
						}
						finalReceipts = append(finalReceipts, rec)
						publishedAny = true
						return nil
					}
				}
			}

			// Re-verify runtime cycle and maxHops against the verified snapshot.
			effectiveMax := clampHandoffHops(w.MaxHops)
			dispatchTrigger := cand.wire.Trigger
			dispatchPrompt := cand.renderedPrompt
			targetKey := dispatchTarget.CanonicalNodeID()
			if containsString(r.VisitedNodeIDs, targetKey) {
				r.Status = HandoffRunStatusBlockedCycle
				r.ReasonCode = "runtime_cycle_detected"
				r.Message = SanitizeSingleLine(fmt.Sprintf("Handoff halted: target %s already visited in lineage chain %s", targetKey, r.ChainID), MaxSummaryRunes)
				r.UpdatedAt = now
				clearQueuedRunMetadata(r)
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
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
				clearQueuedRunMetadata(r)
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
					return writeErr
				}
				finalReceipts = append(finalReceipts, rec)
				publishedAny = true
				return nil
			}

			if cancelErr := ctx.Err(); cancelErr != nil {
				if rollbackQueuedCandidateUnlocked(&state, cand, now, e.lineageTTL) {
					publishedAny = true
					if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
						return errors.Join(cancelErr, writeErr)
					}
					rolledBackInPhase3 = true
				}
				return cancelErr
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
				r.WireConfigRevision = cand.configRevision
				r.SnapshotSource = dispatchSource
				r.SnapshotTarget = dispatchTarget
				r.SnapshotTrigger = dispatchTrigger
				r.PromptRendered = dispatchPrompt
				r.SnapshotDigest = computeHandoffSnapshotDigest(dispatchSource, dispatchTarget, dispatchTrigger, dispatchPrompt)
				r.UpdatedAt = now
				clearQueuedRunMetadata(r)
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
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
				r.WireConfigRevision = cand.configRevision
				r.SnapshotSource = dispatchSource
				r.SnapshotTarget = dispatchTarget
				r.SnapshotTrigger = dispatchTrigger
				r.PromptRendered = dispatchPrompt
				r.SnapshotDigest = computeHandoffSnapshotDigest(dispatchSource, dispatchTarget, dispatchTrigger, dispatchPrompt)
				r.UpdatedAt = now
				clearQueuedRunMetadata(r)
				rec := r.toReceipt()
				w.LastRunReceipt = &rec
				w.UpdatedAt = now
				w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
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
				dispatchedInPhase3 = true
				dispatchReceipt, dispatchErr = dispatchCB(ctx, HandoffDispatchEvent{
					TenantID:       tenantID,
					AccountID:      w.AccountID,
					HumanActorID:   w.HumanActorID,
					WireID:         w.WireID,
					OperationID:    r.OperationID,
					Source:         dispatchSource,
					Target:         dispatchTarget,
					Trigger:        dispatchTrigger,
					Prompt:         dispatchPrompt,
					ChainID:        r.ChainID,
					HopCount:       r.HopCount,
					MaxHops:        effectiveMax,
					VisitedNodeIDs: append([]string(nil), r.VisitedNodeIDs...),
					TriggeredAt:    cand.triggeredAt,
				})
			}

			r.UpdatedAt = now
			clearQueuedRunMetadata(r)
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
				if !dispatchReceipt.DispatchedAt.IsZero() {
					ts = dispatchReceipt.DispatchedAt.UTC()
				}
				r.Status = HandoffRunStatusDispatched
				r.ReasonCode = ""
				r.Message = SanitizeSingleLine(fmt.Sprintf("Dispatched handoff to %s (hop %d/%d)", targetKey, r.HopCount, effectiveMax), MaxSummaryRunes)
				r.DispatchedAt = &ts
				recordDispatchedLineage(
					&state,
					w.AccountID,
					w.WireID,
					dispatchTarget,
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
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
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
			if !enteredLock {
				remaining := candidates[i : i+1]
				if ctx.Err() != nil {
					remaining = candidates[i:]
				}
				cleaned, cleanupErr := e.cleanupQueuedCandidatesOnCancel(ctx, tenantID, remaining)
				if cleanupErr != nil {
					errs = append(errs, cleanupErr)
				}
				if cleaned {
					publishedAny = true
				}
				if ctx.Err() != nil {
					break
				}
			} else if !dispatchedInPhase3 && !rolledBackInPhase3 {
				e.markQueuedCandidatesAbandoned(tenantID, []queuedHandoffCandidate{cand})
			} else {
				e.unmarkActiveQueuedRuns([]string{candKey})
			}
		} else {
			e.unmarkActiveQueuedRuns([]string{candKey})
		}
	}

	if publishedAny {
		if ctx.Err() != nil {
			pubCtx, pubCancel := context.WithTimeout(context.WithoutCancel(ctx), inLockEndpointLookupTimeout)
			e.publishUpdate(pubCtx, tenantID)
			pubCancel()
		} else {
			e.publishUpdate(ctx, tenantID)
		}
	}
	return finalReceipts, errors.Join(errs...)
}

func hasMapKey(m map[string]struct{}, key string) bool {
	if len(m) == 0 {
		return false
	}
	_, ok := m[key]
	return ok
}

const (
	maxAbandonedQueuedRuns             = 1024
	handoffReasonQueuedLeaseSuperseded = "queued_lease_superseded"
)

type reclaimedQueuedRunMeta struct {
	opID          string
	sourceEventID string
	createdAt     time.Time
}

func recordReclaimedQueuedMeta(m map[string]reclaimedQueuedRunMeta, wireID string, meta reclaimedQueuedRunMeta) {
	if m == nil || wireID == "" || meta.opID == "" {
		return
	}
	m[wireID+"\x00"+meta.opID] = meta
	if meta.sourceEventID != "" {
		m[wireID+"\x00src:"+meta.sourceEventID] = meta
	}
}

func lookupReclaimedQueuedMeta(m map[string]reclaimedQueuedRunMeta, wireID, opID, sourceEventID string) (reclaimedQueuedRunMeta, bool) {
	if len(m) == 0 || wireID == "" {
		return reclaimedQueuedRunMeta{}, false
	}
	if meta, ok := m[wireID+"\x00"+opID]; ok {
		return meta, true
	}
	if sourceEventID != "" {
		if meta, ok := m[wireID+"\x00src:"+sourceEventID]; ok {
			return meta, true
		}
	}
	return reclaimedQueuedRunMeta{}, false
}

func matchingIncomingEventsForWire(w persistedHandoffWire, events []HandoffTriggerEvent) (map[string]struct{}, map[string]struct{}) {
	var (
		matchingOps          map[string]struct{}
		matchingSourceEvents map[string]struct{}
	)
	wireSrc := w.Source.Normalize()
	for _, ev := range events {
		if wireSrc != ev.Source || w.Trigger != ev.Trigger {
			continue
		}
		if ev.OperationID == "" && ev.SourceEventID == "" {
			continue
		}
		if matchingOps == nil {
			matchingOps = make(map[string]struct{})
		}
		if ev.OperationID != "" {
			matchingOps[ev.OperationID] = struct{}{}
		}
		if ev.SourceEventID != "" {
			if matchingSourceEvents == nil {
				matchingSourceEvents = make(map[string]struct{})
			}
			matchingSourceEvents[ev.SourceEventID] = struct{}{}
			if ev.OperationID == "" {
				matchingOps[deriveTriggerOperationID(w.WireID, ev.Trigger, ev.SourceEventID, "")] = struct{}{}
			}
		}
	}
	return matchingOps, matchingSourceEvents
}

func queuedRunMatchesIncomingEvent(
	r persistedHandoffRun,
	matchingOps map[string]struct{},
	matchingSourceEvents map[string]struct{},
) bool {
	if hasMapKey(matchingOps, r.OperationID) {
		return true
	}
	if r.SourceEventID != "" && hasMapKey(matchingSourceEvents, r.SourceEventID) {
		return true
	}
	return false
}

func isQueuedLeaseSupersededSentinel(r persistedHandoffRun) bool {
	return r.Status == HandoffRunStatusCancelled && r.ReasonCode == handoffReasonQueuedLeaseSuperseded
}

func isProtectedQueuedLeaseSupersededSentinel(
	r persistedHandoffRun,
	activeQueuedOps map[string]struct{},
	activeQueuedSourceEvents map[string]struct{},
) bool {
	if !isQueuedLeaseSupersededSentinel(r) {
		return false
	}
	if r.OperationID != "" {
		if _, ok := activeQueuedOps[r.OperationID]; ok {
			return true
		}
	}
	if r.SourceEventID != "" {
		if _, ok := activeQueuedSourceEvents[r.SourceEventID]; ok {
			return true
		}
	}
	return false
}

func stripQueuedLeaseSupersededSentinels(runs []persistedHandoffRun, opID string) []persistedHandoffRun {
	found := false
	for _, r := range runs {
		if isQueuedLeaseSupersededSentinel(r) && (opID == "" || r.OperationID == opID) {
			found = true
			break
		}
	}
	if !found {
		return runs
	}
	out := make([]persistedHandoffRun, 0, len(runs)-1)
	for _, r := range runs {
		if isQueuedLeaseSupersededSentinel(r) && (opID == "" || r.OperationID == opID) {
			continue
		}
		out = append(out, r)
	}
	return out
}

// upsertQueuedLeaseSupersededSentinel places a cancelled sentinel ahead of a
// reclaimed queued replacement (strictly earlier CreatedAt).
// trimPersistedHandoffRuns exempts this sentinel from terminal-history 200-cap
// eviction for as long as an active status=queued replacement run exists for
// the same OperationID or SourceEventID. Older writers that locate queued runs
// by first matching OperationID see status=cancelled and abort instead of
// deleting or double-dispatching the newer replacement.
func upsertQueuedLeaseSupersededSentinel(
	w *persistedHandoffWire,
	opID, sourceEventID string,
	oldCreatedAt, now time.Time,
) time.Time {
	for i := range w.Runs {
		if w.Runs[i].OperationID == opID && isQueuedLeaseSupersededSentinel(w.Runs[i]) {
			if w.Runs[i].SourceEventID == "" && sourceEventID != "" {
				w.Runs[i].SourceEventID = sourceEventID
			}
			if oldCreatedAt.Before(w.Runs[i].CreatedAt) {
				w.Runs[i].CreatedAt = oldCreatedAt
			}
			w.Runs[i].UpdatedAt = now
			ts := now
			w.Runs[i].CancelledAt = &ts
			return w.Runs[i].CreatedAt
		}
	}
	ts := now
	w.Runs = append(w.Runs, persistedHandoffRun{
		OperationID:   opID,
		SourceEventID: sourceEventID,
		Status:        HandoffRunStatusCancelled,
		ReasonCode:    handoffReasonQueuedLeaseSuperseded,
		Message:       "Superseded by reclaimed handoff retry attempt",
		CreatedAt:     oldCreatedAt,
		UpdatedAt:     now,
		CancelledAt:   &ts,
	})
	return oldCreatedAt
}

func effectiveQueuedAttemptID(r persistedHandoffRun) string {
	if r.ClaimToken != "" {
		return r.ClaimToken
	}
	return r.QueuedAttemptID
}

func effectiveQueuedLeaseExpiresAt(r persistedHandoffRun) *time.Time {
	if r.ClaimExpiresAt != nil && !r.ClaimExpiresAt.IsZero() {
		return r.ClaimExpiresAt
	}
	if r.QueuedLeaseExpiresAt != nil && !r.QueuedLeaseExpiresAt.IsZero() {
		return r.QueuedLeaseExpiresAt
	}
	return nil
}

func queuedRunMatchesCandidate(r persistedHandoffRun, cand queuedHandoffCandidate) bool {
	if r.OperationID != cand.operationID || r.Status != HandoffRunStatusQueued {
		return false
	}
	if storedAttempt := effectiveQueuedAttemptID(r); storedAttempt != "" {
		return storedAttempt == cand.queuedAttemptID
	}
	// If an older writer stripped attempt fields during an unrelated rewrite,
	// match on exact Phase 1 CreatedAt so the genuine in-flight attempt finishes
	// while a stale zombie still cannot hijack a newer replacement run.
	return !cand.triggeredAt.IsZero() && r.CreatedAt.Equal(cand.triggeredAt)
}

func findQueuedRunIndexForCandidate(runs []persistedHandoffRun, cand queuedHandoffCandidate) int {
	for i := range runs {
		if queuedRunMatchesCandidate(runs[i], cand) {
			return i
		}
	}
	return -1
}

func queuedRunTrackingKey(tenantID, wireID, opID, attemptID string) string {
	return tenantID + "\x00" + wireID + "\x00" + opID + "\x00" + attemptID
}

func (e *handoffWireEngine) queuedRunLeaseTTL() time.Duration {
	if e != nil && e.queuedRunLeaseTimeout > 0 {
		return e.queuedRunLeaseTimeout
	}
	return inLockEndpointLookupTimeout
}

func isQueuedRunLeaseExpired(r persistedHandoffRun, now time.Time, leaseTTL time.Duration) bool {
	if exp := effectiveQueuedLeaseExpiresAt(r); exp != nil {
		return !now.Before(*exp)
	}
	if r.CreatedAt.IsZero() {
		return true
	}
	return !now.Before(r.CreatedAt.Add(leaseTTL))
}

func clearQueuedRunMetadata(r *persistedHandoffRun) {
	if r == nil {
		return
	}
	r.ClaimToken = ""
	r.ClaimOwner = ""
	r.ClaimExpiresAt = nil
	r.QueuedAttemptID = ""
	r.QueuedLeaseExpiresAt = nil
	r.QueuedConsumedActiveLineage = nil
	r.QueuedConsumedDispatchedMsgs = nil
}

func cloneActiveLineageEntries(in []persistedActiveLineage) []persistedActiveLineage {
	if len(in) == 0 {
		return nil
	}
	out := make([]persistedActiveLineage, len(in))
	for i, entry := range in {
		cloned := entry
		cloned.VisitedNodeIDs = append([]string(nil), entry.VisitedNodeIDs...)
		out[i] = cloned
	}
	return out
}

func cloneDispatchedMessageEntries(in []persistedDispatchedMessage) []persistedDispatchedMessage {
	if len(in) == 0 {
		return nil
	}
	out := make([]persistedDispatchedMessage, len(in))
	for i, entry := range in {
		cloned := entry
		cloned.VisitedNodeIDs = append([]string(nil), entry.VisitedNodeIDs...)
		out[i] = cloned
	}
	return out
}

func restoreConsumedLineageUnlocked(
	state *persistedHandoffWiresState,
	active []persistedActiveLineage,
	dispatched []persistedDispatchedMessage,
	now time.Time,
	lineageTTL time.Duration,
) {
	if state == nil {
		return
	}
	for _, entry := range active {
		if now.Sub(entry.UpdatedAt) <= lineageTTL {
			state.ActiveLineage = upsertActiveLineage(state.ActiveLineage, entry)
		}
	}
	for _, entry := range dispatched {
		if now.Sub(entry.CreatedAt) <= lineageTTL {
			state.DispatchedMessages = upsertDispatchedMessage(state.DispatchedMessages, entry)
		}
	}
}

func (e *handoffWireEngine) markActiveQueuedRuns(keys []string) {
	if e == nil || len(keys) == 0 {
		return
	}
	e.queuedRunsMu.Lock()
	if e.activeQueuedRuns == nil {
		e.activeQueuedRuns = make(map[string]struct{}, len(keys))
	}
	for _, key := range keys {
		e.activeQueuedRuns[key] = struct{}{}
	}
	e.queuedRunsMu.Unlock()
}

func (e *handoffWireEngine) unmarkActiveQueuedRuns(keys []string) {
	if e == nil || len(keys) == 0 {
		return
	}
	e.queuedRunsMu.Lock()
	for _, key := range keys {
		delete(e.activeQueuedRuns, key)
	}
	e.queuedRunsMu.Unlock()
}

func (e *handoffWireEngine) clearAbandonedQueuedRuns(keys []string) {
	if e == nil || len(keys) == 0 {
		return
	}
	e.queuedRunsMu.Lock()
	for _, key := range keys {
		delete(e.abandonedQueuedRuns, key)
	}
	e.queuedRunsMu.Unlock()
}

func (e *handoffWireEngine) markQueuedCandidatesAbandoned(tenantID string, candidates []queuedHandoffCandidate) {
	if e == nil || len(candidates) == 0 {
		return
	}
	recordedAt := time.Now().UTC()
	e.queuedRunsMu.Lock()
	if e.abandonedQueuedRuns == nil {
		e.abandonedQueuedRuns = make(map[string]time.Time, len(candidates))
	}
	for _, cand := range candidates {
		key := queuedRunTrackingKey(tenantID, cand.wire.WireID, cand.operationID, cand.queuedAttemptID)
		delete(e.activeQueuedRuns, key)
		e.abandonedQueuedRuns[key] = recordedAt
	}
	if len(e.abandonedQueuedRuns) > maxAbandonedQueuedRuns {
		cutoff := recordedAt.Add(-max(2*e.queuedRunLeaseTTL(), time.Minute))
		for k, ts := range e.abandonedQueuedRuns {
			if ts.Before(cutoff) {
				delete(e.abandonedQueuedRuns, k)
			}
		}
		if len(e.abandonedQueuedRuns) > maxAbandonedQueuedRuns {
			type kv struct {
				key string
				ts  time.Time
			}
			entries := make([]kv, 0, len(e.abandonedQueuedRuns))
			for k, ts := range e.abandonedQueuedRuns {
				entries = append(entries, kv{key: k, ts: ts})
			}
			sort.Slice(entries, func(i, j int) bool {
				if !entries[i].ts.Equal(entries[j].ts) {
					return entries[i].ts.Before(entries[j].ts)
				}
				return entries[i].key < entries[j].key
			})
			excess := len(entries) - maxAbandonedQueuedRuns
			for i := 0; i < excess; i++ {
				delete(e.abandonedQueuedRuns, entries[i].key)
			}
		}
	}
	e.queuedRunsMu.Unlock()
}

func (e *handoffWireEngine) isQueuedRunReclaimable(
	key string,
	run persistedHandoffRun,
	now time.Time,
	leaseTTL time.Duration,
) bool {
	if run.Status != HandoffRunStatusQueued {
		return false
	}
	if e != nil {
		e.queuedRunsMu.Lock()
		_, active := e.activeQueuedRuns[key]
		_, abandoned := e.abandonedQueuedRuns[key]
		e.queuedRunsMu.Unlock()
		if active {
			return false
		}
		if abandoned {
			return true
		}
	}
	return isQueuedRunLeaseExpired(run, now, leaseTTL)
}

// recomputeWireLastRunReceipt derives wire.LastRunReceipt strictly from the
// remaining persisted runs (or nil when no runs remain) so overlapping Phase 2
// rollbacks or reclamations never resurrect a stale pre-Phase-1 receipt.
func recomputeWireLastRunReceipt(w *persistedHandoffWire) {
	if w == nil {
		return
	}
	currentOpID := ""
	if w.LastRunReceipt != nil {
		currentOpID = w.LastRunReceipt.OperationID
	}
	bestIdx := -1
	for i := range w.Runs {
		cur := w.Runs[i]
		if isQueuedLeaseSupersededSentinel(cur) {
			continue
		}
		if bestIdx < 0 {
			bestIdx = i
			continue
		}
		best := w.Runs[bestIdx]
		if cur.UpdatedAt.After(best.UpdatedAt) {
			bestIdx = i
			continue
		}
		if best.UpdatedAt.After(cur.UpdatedAt) {
			continue
		}
		if cur.CreatedAt.After(best.CreatedAt) {
			bestIdx = i
			continue
		}
		if best.CreatedAt.After(cur.CreatedAt) {
			continue
		}
		if currentOpID != "" && cur.OperationID == currentOpID && best.OperationID != currentOpID {
			bestIdx = i
			continue
		}
		if currentOpID != "" && best.OperationID == currentOpID && cur.OperationID != currentOpID {
			continue
		}
		if cur.OperationID > best.OperationID {
			bestIdx = i
		}
	}
	if bestIdx < 0 {
		w.LastRunReceipt = nil
		return
	}
	rec := w.Runs[bestIdx].toReceipt()
	w.LastRunReceipt = &rec
}

// rollbackQueuedCandidateUnlocked removes a Phase 1 queued run only when it is
// still queued for this exact attempt (preserving concurrent wire cuts, newer
// retry attempts, or terminal transitions), recomputes LastRunReceipt from the
// remaining persisted runs, and restores lineage markers consumed on behalf of
// cand so retries of the same SourceEventID recover cleanly without losing hop
// or cycle protection.
func rollbackQueuedCandidateUnlocked(
	state *persistedHandoffWiresState,
	cand queuedHandoffCandidate,
	now time.Time,
	lineageTTL time.Duration,
) bool {
	if state == nil {
		return false
	}
	wireIdx := findWireIndexByID(state.Wires, cand.wire.WireID)
	if wireIdx < 0 {
		return false
	}
	w := &state.Wires[wireIdx]
	runIdx := findQueuedRunIndexForCandidate(w.Runs, cand)
	if runIdx < 0 {
		return false
	}
	w.Runs = append(w.Runs[:runIdx], w.Runs[runIdx+1:]...)
	w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, cand.operationID)
	recomputeWireLastRunReceipt(w)
	w.UpdatedAt = now
	restoreConsumedLineageUnlocked(state, cand.consumedActiveLineage, cand.consumedDispatchedMsgs, now, lineageTTL)
	return true
}

func (e *handoffWireEngine) cleanupQueuedCandidatesOnCancel(
	ctx context.Context,
	tenantID string,
	candidates []queuedHandoffCandidate,
) (bool, error) {
	if len(candidates) == 0 {
		return false, nil
	}
	// Mark candidates abandoned before waiting for the wire lock so a retry that
	// wins the lock ahead of cleanup can reclaim them immediately without racing.
	e.markQueuedCandidatesAbandoned(tenantID, candidates)
	cleanupKeys := make([]string, len(candidates))
	for i, cand := range candidates {
		cleanupKeys[i] = queuedRunTrackingKey(tenantID, cand.wire.WireID, cand.operationID, cand.queuedAttemptID)
	}

	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), e.queuedRunLeaseTTL())
	defer cancel()

	cleaned := false
	err := e.store.withWireLockCtx(cleanupCtx, tenantID, func() error {
		state, readErr := e.store.readHandoffStateUnlocked(tenantID)
		if readErr != nil {
			return readErr
		}
		now := e.now().UTC()
		for i := len(candidates) - 1; i >= 0; i-- {
			if rollbackQueuedCandidateUnlocked(&state, candidates[i], now, e.lineageTTL) {
				cleaned = true
			}
		}
		if cleaned {
			if writeErr := e.store.writeHandoffStateUnlocked(tenantID, state); writeErr != nil {
				return writeErr
			}
		}
		e.clearAbandonedQueuedRuns(cleanupKeys)
		return nil
	})
	return cleaned, err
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
	if !e.hasEndpointVerifier() {
		return HandoffWireDecisionResult{}, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}
	var (
		finalResult   HandoffWireDecisionResult
		returnedErr   error
		shouldPublish bool
	)

	lockErr := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()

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

		currentSource := w.Source.Normalize()
		currentTarget := w.Target.Normalize()
		currentTrigger := w.Trigger
		currentPrompt := SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes)

		// Return idempotent replay for already-dispatched runs BEFORE checking
		// zone pause state so replaying /approve on a completed run stays 200 OK.
		if r.Status == HandoffRunStatusDispatched {
			replaySource := currentSource
			if r.SnapshotSource.ValidSource() {
				replaySource = r.SnapshotSource.Normalize()
			}
			replayTarget := currentTarget
			if r.SnapshotTarget.ValidTarget() {
				replayTarget = r.SnapshotTarget.Normalize()
			}
			replayAuth, authErr := e.authorizeEndpoints(lookupCtx, scope, replaySource, replayTarget)
			if authErr != nil {
				return authErr
			}
			if !replayAuth[replaySource.CanonicalNodeID()] || !replayAuth[replayTarget.CanonicalNodeID()] {
				return fmt.Errorf("%w: handoff endpoints are no longer authorized for this owner", ErrWakeUnauthorized)
			}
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

		wasAwaitingReview := r.Status == HandoffRunStatusAwaitingReview

		// Fail-closed revalidation of zone attribution and pause epochs before
		// snapshot/dispatch checks so paused zones and zone store failures
		// consistently surface before legacy snapshot checks.
		if halted, zoneRetErr, zoneLockErr := e.revalidatePendingRunZoneInPlace(scope, &state, w, r, now); zoneLockErr != nil {
			return zoneLockErr
		} else if halted {
			returnedErr = zoneRetErr
			shouldPublish = true
			return nil
		}

		// Fail closed if the pending run lacks a complete immutable approval
		// snapshot (for example a legacy v1 sidecar run without snapshot bindings)
		// or if the wire's dispatch-defining parameters changed after entering
		// awaiting_approval (target/prompt bait-and-switch defense).
		hasCompleteSnapshot := r.SnapshotDigest != "" &&
			r.WireConfigRevision > 0 &&
			r.SnapshotSource.ValidSource() &&
			r.SnapshotTarget.ValidTarget() &&
			ValidHandoffTrigger(r.SnapshotTrigger)
		approvedSource := r.SnapshotSource.Normalize()
		approvedTarget := r.SnapshotTarget.Normalize()
		approvedTrigger := r.SnapshotTrigger
		approvedPrompt := r.PromptRendered

		snapshotDigest := computeHandoffSnapshotDigest(approvedSource, approvedTarget, approvedTrigger, approvedPrompt)
		currentDigest := computeHandoffSnapshotDigest(currentSource, currentTarget, currentTrigger, currentPrompt)
		snapshotMismatch := !hasCompleteSnapshot ||
			r.SnapshotDigest != snapshotDigest ||
			r.SnapshotDigest != currentDigest ||
			approvedSource != currentSource ||
			approvedTarget != currentTarget ||
			approvedTrigger != currentTrigger ||
			approvedPrompt != currentPrompt
		if snapshotMismatch {
			r.Status = HandoffRunStatusCancelled
			r.ReasonCode = "approval_snapshot_mismatch"
			if !hasCompleteSnapshot {
				r.Message = "Approval cancelled because pending run lacks a complete immutable approval snapshot"
			} else {
				r.Message = "Approval cancelled because handoff wire source, target, trigger, or prompt changed"
			}
			r.CancelledAt = &now
			r.UpdatedAt = now
			clearQueuedRunMetadata(r)
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = ErrWireCut
			shouldPublish = true
			return nil
		}

		// Re-verify live endpoint authorization by ID INSIDE withWireLock so
		// delayed approvals beyond canvas display windows succeed while genuine
		// revocations fail closed with 0 dispatches.
		authMap, authErr := e.authorizeEndpoints(lookupCtx, scope, approvedSource, approvedTarget)
		if authErr != nil {
			return authErr
		}
		if !authMap[approvedSource.CanonicalNodeID()] {
			r.Status = HandoffRunStatusFailed
			r.ReasonCode = "source_unauthorized"
			r.Message = SanitizeSingleLine("Source room, agent, or task is no longer authorized for this owner", MaxSummaryRunes)
			r.UpdatedAt = now
			clearQueuedRunMetadata(r)
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = fmt.Errorf("%w: source %s is no longer authorized for this owner", ErrWakeUnauthorized, approvedSource.CanonicalNodeID())
			shouldPublish = true
			return nil
		}
		if !authMap[approvedTarget.CanonicalNodeID()] {
			r.Status = HandoffRunStatusFailed
			r.ReasonCode = "target_unauthorized"
			r.Message = SanitizeSingleLine("Target room or agent is no longer authorized for this owner", MaxSummaryRunes)
			r.UpdatedAt = now
			clearQueuedRunMetadata(r)
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = fmt.Errorf("%w: target %s is no longer authorized for this owner", ErrWakeUnauthorized, approvedTarget.CanonicalNodeID())
			shouldPublish = true
			return nil
		}

		// Re-check runtime cycle & hop cap in case maxHops was tightened while pending.
		effectiveMax := clampHandoffHops(w.MaxHops)
		targetKey := approvedTarget.CanonicalNodeID()
		if containsString(r.VisitedNodeIDs, targetKey) {
			cyclePath := append(append([]string(nil), r.VisitedNodeIDs...), targetKey)
			sanitizedPath, sanitizeErr := e.sanitizeCyclePath(lookupCtx, scope, cyclePath, nil)
			if sanitizeErr != nil {
				return sanitizeErr
			}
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
			returnedErr = &WireCycleError{Path: sanitizedPath}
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

		// Linearized dispatch + commit under wire lock strictly bound to the
		// verified immutable approval snapshot with live target authorization.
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
				Source:         approvedSource,
				Target:         approvedTarget,
				Trigger:        approvedTrigger,
				Prompt:         approvedPrompt,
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
			} else if wasAwaitingReview || w.YouReview {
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
			if !dispatchReceipt.DispatchedAt.IsZero() {
				ts = dispatchReceipt.DispatchedAt.UTC()
			}
			r.Status = HandoffRunStatusDispatched
			r.ReasonCode = "owner_approved"
			r.Message = SanitizeSingleLine(fmt.Sprintf("Approved by owner and dispatched to %s (hop %d/%d)", targetKey, r.HopCount, effectiveMax), MaxSummaryRunes)
			r.DispatchedAt = &ts
			recordDispatchedLineage(
				&state,
				w.AccountID,
				w.WireID,
				approvedTarget,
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
		w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
		w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
		if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
			return writeErr
		}
		finalResult = HandoffWireDecisionResult{
			Wire:             w.toDomain(scope.TenantID),
			Receipt:          rec,
			IdempotentReplay: dispatchReceipt.AlreadyDispatched,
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
	if !e.hasEndpointVerifier() {
		return HandoffWireDecisionResult{}, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}

	var result HandoffWireDecisionResult
	err := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()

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
		endpointsToVerify := []HandoffEndpoint{w.Source.Normalize(), w.Target.Normalize()}
		if runIdx >= 0 {
			if w.Runs[runIdx].SnapshotSource.ValidSource() {
				endpointsToVerify = append(endpointsToVerify, w.Runs[runIdx].SnapshotSource.Normalize())
			}
			if w.Runs[runIdx].SnapshotTarget.ValidTarget() {
				endpointsToVerify = append(endpointsToVerify, w.Runs[runIdx].SnapshotTarget.Normalize())
			}
		}
		authMap, authErr := e.authorizeEndpoints(lookupCtx, scope, endpointsToVerify...)
		if authErr != nil {
			return authErr
		}
		for _, ep := range endpointsToVerify {
			if !authMap[ep.CanonicalNodeID()] {
				return fmt.Errorf("%w: handoff endpoints are no longer authorized for this owner", ErrWakeUnauthorized)
			}
		}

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
		clearQueuedRunMetadata(r)
		rec := r.toReceipt()
		w.LastRunReceipt = &rec
		w.UpdatedAt = now
		w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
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
	if !e.hasEndpointVerifier() {
		return HandoffSendBackResult{}, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}
	var (
		finalResult   HandoffSendBackResult
		returnedErr   error
		shouldPublish bool
	)

	lockErr := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()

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

		currentSource := w.Source.Normalize()
		currentTarget := w.Target.Normalize()
		currentTrigger := w.Trigger
		currentPrompt := SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes)

		// Always enforce the run's persisted snapshotted SendBackLimit (clamped
		// 1..5); only fall back to the wire/default limit for legacy pre-Phase-3
		// runs that lack a snapshotted cap.
		limit := effectiveRunSendBackLimit(r.SendBackLimit, w.SendBackLimit)
		if r.SendBackLimit < MinSendBackLimit || r.SendBackLimit > MaxSendBackLimit {
			r.SendBackLimit = limit
		}

		// Idempotent replay of an already-recorded sendBackOperationId runs BEFORE
		// zone pause checks so retries remain safe even after pauseZone, while still
		// enforcing live by-ID endpoint authorization inside withWireLockCtx.
		if sendBackOpID != "" {
			for _, rec := range r.SendBackHistory {
				if rec.SendBackOperationID != sendBackOpID {
					continue
				}
				replaySource := currentSource
				if r.SnapshotSource.ValidSource() {
					replaySource = r.SnapshotSource.Normalize()
				}
				replayTarget := currentTarget
				if r.SnapshotTarget.ValidTarget() {
					replayTarget = r.SnapshotTarget.Normalize()
				}
				replayAuth, authErr := e.authorizeEndpoints(lookupCtx, scope, replaySource, replayTarget)
				if authErr != nil {
					return authErr
				}
				if !replayAuth[replaySource.CanonicalNodeID()] || !replayAuth[replayTarget.CanonicalNodeID()] {
					return fmt.Errorf("%w: handoff endpoints are no longer authorized for this owner", ErrWakeUnauthorized)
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

		// Fail-closed revalidation of zone attribution and pause epochs before
		// snapshot/authorization/send-back checks so paused zones and zone store
		// failures consistently surface first.
		if halted, zoneRetErr, zoneLockErr := e.revalidatePendingRunZoneInPlace(scope, &state, w, r, now); zoneLockErr != nil {
			return zoneLockErr
		} else if halted {
			returnedErr = zoneRetErr
			shouldPublish = true
			return nil
		}

		// Fail closed if the pending review run lacks a complete immutable snapshot
		// or if the wire's dispatch-defining fields changed while awaiting review
		// (source/target/prompt bait-and-switch defense).
		hasCompleteSnapshot := r.SnapshotDigest != "" &&
			r.WireConfigRevision > 0 &&
			r.SnapshotSource.ValidSource() &&
			r.SnapshotTarget.ValidTarget() &&
			ValidHandoffTrigger(r.SnapshotTrigger)
		approvedSource := r.SnapshotSource.Normalize()
		approvedTarget := r.SnapshotTarget.Normalize()
		approvedTrigger := r.SnapshotTrigger
		approvedPrompt := r.PromptRendered

		snapshotDigest := computeHandoffSnapshotDigest(approvedSource, approvedTarget, approvedTrigger, approvedPrompt)
		currentDigest := computeHandoffSnapshotDigest(currentSource, currentTarget, currentTrigger, currentPrompt)
		snapshotMismatch := !hasCompleteSnapshot ||
			r.SnapshotDigest != snapshotDigest ||
			r.SnapshotDigest != currentDigest ||
			approvedSource != currentSource ||
			approvedTarget != currentTarget ||
			approvedTrigger != currentTrigger ||
			approvedPrompt != currentPrompt
		if snapshotMismatch {
			r.Status = HandoffRunStatusCancelled
			r.ReasonCode = "approval_snapshot_mismatch"
			if !hasCompleteSnapshot {
				r.Message = "Review send-back cancelled because pending run lacks a complete immutable approval snapshot"
			} else {
				r.Message = "Review send-back cancelled because handoff wire source, target, trigger, or prompt changed"
			}
			r.CancelledAt = &now
			r.UpdatedAt = now
			clearQueuedRunMetadata(r)
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = ErrWireCut
			shouldPublish = true
			return nil
		}

		// Re-verify live endpoint authorization by ID INSIDE withWireLockCtx so
		// revoked upstream/downstream endpoints fail closed with 0 dispatches.
		authMap, authErr := e.authorizeEndpoints(lookupCtx, scope, approvedSource, approvedTarget)
		if authErr != nil {
			return authErr
		}
		if !authMap[approvedSource.CanonicalNodeID()] {
			r.Status = HandoffRunStatusFailed
			r.ReasonCode = "source_unauthorized"
			r.Message = SanitizeSingleLine("Source room, agent, or task is no longer authorized for this owner", MaxSummaryRunes)
			r.UpdatedAt = now
			clearQueuedRunMetadata(r)
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = fmt.Errorf("%w: source %s is no longer authorized for this owner", ErrWakeUnauthorized, approvedSource.CanonicalNodeID())
			shouldPublish = true
			return nil
		}
		if !authMap[approvedTarget.CanonicalNodeID()] {
			r.Status = HandoffRunStatusFailed
			r.ReasonCode = "target_unauthorized"
			r.Message = SanitizeSingleLine("Target room or agent is no longer authorized for this owner", MaxSummaryRunes)
			r.UpdatedAt = now
			clearQueuedRunMetadata(r)
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
			if writeErr := e.store.writeHandoffStateUnlocked(scope.TenantID, state); writeErr != nil {
				return writeErr
			}
			returnedErr = fmt.Errorf("%w: target %s is no longer authorized for this owner", ErrWakeUnauthorized, approvedTarget.CanonicalNodeID())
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
			clearQueuedRunMetadata(r)
			rec := r.toReceipt()
			w.LastRunReceipt = &rec
			w.UpdatedAt = now
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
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

		if err := ctx.Err(); err != nil {
			return err
		}

		nextAttempt := r.SendBackCount + 1
		var (
			dispatchReceipt HandoffDispatchReceipt
			dispatchErr     error
		)
		if dispatchCB == nil {
			dispatchErr = fmt.Errorf("%w: handoff dispatch callback is not configured", ErrUnavailable)
		} else {
			dispatchReceipt, dispatchErr = dispatchCB(ctx, HandoffDispatchEvent{
				TenantID:        scope.TenantID,
				AccountID:       scope.AccountID,
				HumanActorID:    scope.HumanActorID,
				WireID:          w.WireID,
				OperationID:     r.OperationID,
				Source:          approvedTarget,
				Target:          approvedSource,
				Trigger:         approvedTrigger,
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
		clearQueuedRunMetadata(r)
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
			w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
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
			fmt.Sprintf("Sent back to %s for revision (%d/%d)", approvedSource.CanonicalNodeID(), nextAttempt, limit),
			MaxSummaryRunes,
		)

		rec := r.toReceipt()
		w.LastRunReceipt = &rec
		w.UpdatedAt = now
		w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, operationID)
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
			IdempotentReplay:      dispatchReceipt.AlreadyDispatched,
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
		if isQueuedLeaseSupersededSentinel(run) || run.ChainID != chainID {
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
		if !isQueuedLeaseSupersededSentinel(run) && run.ChainID == chainID && (run.CircuitBreakerTripped || run.Status == HandoffRunStatusNeedsYouEscalated) {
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
		if isQueuedLeaseSupersededSentinel(r) {
			continue
		}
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
	ctx context.Context,
	tenantID string,
	sourceMessageIDs []string,
	targetKeys []string,
) error {
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" || (len(sourceMessageIDs) == 0 && len(targetKeys) == 0) {
		return nil
	}
	return e.store.withWireLockCtx(ctx, tenantID, func() error {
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
	consumedChainWires map[string]struct{},
	consumedTenantChains map[string]struct{},
	clearNodeKeys map[string]struct{},
) []persistedActiveLineage {
	if len(entries) == 0 {
		return nil
	}
	out := make([]persistedActiveLineage, 0, len(entries))
	for _, entry := range entries {
		if len(consumedChainWires) > 0 && entry.SourceWireID != "" {
			if _, consumed := consumedChainWires[entry.ChainID+"\x00"+entry.SourceWireID]; consumed {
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
	fallback := -1
	for i := range runs {
		if runs[i].OperationID != opID {
			continue
		}
		if !isQueuedLeaseSupersededSentinel(runs[i]) {
			return i
		}
		if fallback < 0 {
			fallback = i
		}
	}
	return fallback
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
func (e *handoffWireEngine) CountWiresForZone(ctx context.Context, scope Scope, roomIDs, agentIDs []string) (int, error) {
	if e == nil || e.store == nil {
		return 0, nil
	}
	count := 0
	err := e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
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
	err = e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
		lookupCtx, cancelLookup := e.withInLockLookupTimeout(ctx)
		defer cancelLookup()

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
			var cancelledOpIDs []string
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
				clearQueuedRunMetadata(r)
				wireCancelled++
				cancelledPending++
				cancelledOpIDs = append(cancelledOpIDs, r.OperationID)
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
				for _, opID := range cancelledOpIDs {
					w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
				}
				w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
				mutated = true
			}
			if touches && refreshLiveRunning != nil {
				targetKey := w.Target.CanonicalNodeID()
				if _, seen := countedTargets[targetKey]; !seen {
					countedTargets[targetKey] = struct{}{}
					if lookupCtx.Err() == nil {
						liveCount, countErr := refreshLiveRunning(lookupCtx, w.Target)
						if countErr == nil && liveCount > 0 {
							untouchedRunning += liveCount
						}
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
	err = e.store.withWireLockCtx(ctx, scope.TenantID, func() error {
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
			var cancelledOpIDs []string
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
				clearQueuedRunMetadata(r)
				wireCancelled++
				cancelledPending++
				cancelledOpIDs = append(cancelledOpIDs, r.OperationID)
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
				for _, opID := range cancelledOpIDs {
					w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
				}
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

func cancelRunForZoneInPlace(w *persistedHandoffWire, r *persistedHandoffRun, zoneID, reasonCode string, now time.Time) HandoffRunReceipt {
	runMsg, _ := zoneCancelMessages(zoneID, reasonCode, 0)
	opID := r.OperationID
	r.Status = HandoffRunStatusCancelled
	r.ReasonCode = reasonCode
	r.Message = SanitizeSingleLine(runMsg, MaxSummaryRunes)
	r.CancelledAt = &now
	r.UpdatedAt = now
	clearQueuedRunMetadata(r)
	rec := r.toReceipt()
	w.LastRunReceipt = &rec
	w.UpdatedAt = now
	w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
	w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
	return rec
}

func failRunForZoneCheckErrorInPlace(w *persistedHandoffWire, r *persistedHandoffRun, now time.Time) HandoffRunReceipt {
	opID := r.OperationID
	r.Status = HandoffRunStatusFailed
	r.ReasonCode = "zone_pause_check_failed"
	r.Message = "Handoff halted: unable to verify project zone pause state"
	r.UpdatedAt = now
	clearQueuedRunMetadata(r)
	rec := r.toReceipt()
	w.LastRunReceipt = &rec
	w.UpdatedAt = now
	w.Runs = stripQueuedLeaseSupersededSentinels(w.Runs, opID)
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
		zonePaused, pausedZoneID, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, w.Source.Normalize(), w.Target.Normalize())
		if pauseErr != nil {
			return wrapZoneCheckUnavailable(pauseErr)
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
	src := w.Source.Normalize()
	dst := w.Target.Normalize()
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
				invalidZoneID, reasonCode, currentlyPaused, valErr := validator(scope.TenantID, scope.AccountID, r.ZoneBindings, src, dst)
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
			if _, _, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, src, dst); pauseErr != nil {
				return failOnZoneCheckError(pauseErr)
			}
		}
		return false, nil, nil
	}

	// Legacy unattributed run: cancel fail-closed if a touching zone is paused or was paused since enqueue.
	if pauseChecker := e.getZonePauseChecker(); pauseChecker != nil {
		zonePaused, pausedZoneID, pauseErr := pauseChecker(scope.TenantID, scope.AccountID, src, dst)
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
		staleZoneID, currentlyPaused, staleErr := legacyChecker(scope.TenantID, scope.AccountID, r.CreatedAt, src, dst)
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

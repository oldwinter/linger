package opscanvas

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

var operationIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]*$`)

type queueAfterEngine struct {
	store      *sidecarStore
	instanceID string
	claimTTL   time.Duration
	cbMu       sync.RWMutex
	wakeCB     WakeCallback
	publisher  EventPublisher
	logger     *slog.Logger
	now        func() time.Time
}

func newQueueAfterEngine(
	store *sidecarStore,
	wakeCB WakeCallback,
	publisher EventPublisher,
	logger *slog.Logger,
	claimTTL time.Duration,
	now func() time.Time,
) *queueAfterEngine {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	if logger == nil {
		logger = slog.Default()
	}
	if claimTTL <= 0 {
		claimTTL = DefaultWakeClaimTTL
	}
	return &queueAfterEngine{
		store:      store,
		instanceID: newRandomHexID("ocinst"),
		claimTTL:   claimTTL,
		wakeCB:     wakeCB,
		publisher:  publisher,
		logger:     logger,
		now:        now,
	}
}

func (e *queueAfterEngine) SetWakeCallback(cb WakeCallback) {
	e.cbMu.Lock()
	e.wakeCB = cb
	e.cbMu.Unlock()
}

func (e *queueAfterEngine) HasWakeCallback() bool {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.wakeCB != nil
}

func (e *queueAfterEngine) getWakeCallback() WakeCallback {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.wakeCB
}

func hasActiveWakeClaim(rule QueueRule, now time.Time) bool {
	return rule.ClaimToken != "" && rule.ClaimExpiresAt != nil && rule.ClaimExpiresAt.After(now)
}

// ListRulesForAccount returns stored queue-after rules owned by scope.AccountID
// inside scope.TenantID in deterministic order.
func (e *queueAfterEngine) ListRulesForAccount(scope Scope) ([]QueueRule, error) {
	var out []QueueRule
	err := e.store.withQueueLock(scope.TenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		out = make([]QueueRule, 0, len(rules))
		for _, r := range rules {
			if r.AccountID == scope.AccountID {
				out = append(out, cloneQueueRule(r))
			}
		}
		sortQueueRules(out)
		return nil
	})
	return out, err
}

// Create validates node visibility, completable wait node kind, per-account
// idempotency, self-dependency, and multi-hop DAG acyclicity under a
// cross-process file lock before atomically persisting a new queue-after rule.
// If waitForNodeId is already in terminal done state, it immediately dispatches
// a single-shot wake instead of stranding the rule in queued state.
func (e *queueAfterEngine) Create(
	ctx context.Context,
	scope Scope,
	input CreateQueueAfterInput,
	visibleNodes map[string]Node,
) (QueueAfterResult, error) {
	opID := strings.TrimSpace(input.OperationID)
	waitFor := strings.TrimSpace(input.WaitForNodeID)
	queued := strings.TrimSpace(input.QueuedNodeID)
	note := SanitizeSingleLine(input.Note, MaxNoteRunes)

	if opID == "" || len(opID) > MaxOperationIDLength || !operationIDPattern.MatchString(opID) {
		return QueueAfterResult{}, fmt.Errorf("%w: operationId must match ^[A-Za-z0-9][A-Za-z0-9._:-]*$ (max %d chars)", ErrInvalidInput, MaxOperationIDLength)
	}
	if !validOpaqueID(waitFor, MaxNodeIDLength) {
		return QueueAfterResult{}, fmt.Errorf("%w: waitForNodeId is invalid", ErrInvalidInput)
	}
	if !validOpaqueID(queued, MaxNodeIDLength) {
		return QueueAfterResult{}, fmt.Errorf("%w: queuedNodeId is invalid", ErrInvalidInput)
	}
	if waitFor == queued {
		return QueueAfterResult{}, fmt.Errorf("%w: %s cannot wait on itself", ErrSelfDependency, waitFor)
	}

	// 1. Always verify caller visibility of BOTH referenced nodes BEFORE any
	// idempotency or DAG check so a second account can never probe or replay
	// rules referencing nodes it cannot see.
	var waitNode Node
	if visibleNodes != nil {
		var ok bool
		waitNode, ok = visibleNodes[waitFor]
		if !ok {
			return QueueAfterResult{}, fmt.Errorf("%w: waitForNodeId %q", ErrNodeNotFound, waitFor)
		}
		if _, ok := visibleNodes[queued]; !ok {
			return QueueAfterResult{}, fmt.Errorf("%w: queuedNodeId %q", ErrNodeNotFound, queued)
		}
		if !IsCompletableWaitNodeKind(waitNode.Kind) {
			return QueueAfterResult{}, fmt.Errorf("%w: waitForNodeId kind %q cannot complete; allowed kinds are task, agent, automation", ErrInvalidInput, waitNode.Kind)
		}
	}

	var (
		result          QueueAfterResult
		immediateWakeID string
	)

	err := e.store.withQueueLock(scope.TenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(scope.TenantID)
		if err != nil {
			return err
		}

		// 2. Per-account idempotency check on (tenantId, accountId, operationId).
		for _, existing := range rules {
			if existing.AccountID != scope.AccountID || existing.OperationID != opID {
				continue
			}
			if existing.WaitForNodeID == waitFor && existing.QueuedNodeID == queued {
				result = QueueAfterResult{
					Rule:             cloneQueueRule(existing),
					IdempotentReplay: true,
				}
				return nil
			}
			return ErrIdempotencyConflict
		}

		// 3. Account-scoped active rules for duplicate-edge and cycle checks
		// so another account's private rules never leak via cycle paths.
		accountRules := make([]QueueRule, 0, len(rules))
		activeTenantCount := 0
		for _, existing := range rules {
			if isActiveQueueRule(existing.Status) {
				activeTenantCount++
			}
			if existing.AccountID == scope.AccountID {
				accountRules = append(accountRules, existing)
			}
		}

		for _, existing := range accountRules {
			if !isActiveQueueRule(existing.Status) {
				continue
			}
			if existing.WaitForNodeID == waitFor && existing.QueuedNodeID == queued {
				return ErrDuplicateQueueRule
			}
		}

		// 4. Multi-hop DAG cycle detection on this account's active dependency graph.
		if cyclePath := findCyclePath(accountRules, waitFor, queued); len(cyclePath) > 0 {
			return &CycleError{Path: cyclePath}
		}

		// 5. Active-only tenant queue cap (terminal rules do not consume cap).
		if activeTenantCount >= MaxQueueRulesPerTenant {
			return fmt.Errorf("%w: active tenant queue-after rule cap (%d) reached", ErrQueueLimitExceeded, MaxQueueRulesPerTenant)
		}

		now := e.now().UTC()
		created := QueueRule{
			RuleID:        newQueueRuleID(),
			TenantID:      scope.TenantID,
			AccountID:     scope.AccountID,
			HumanActorID:  scope.HumanActorID,
			OperationID:   opID,
			WaitForNodeID: waitFor,
			QueuedNodeID:  queued,
			Status:        QueueRuleStatusQueued,
			Note:          note,
			CreatedAt:     now,
			UpdatedAt:     now,
		}
		rules = append(rules, created)
		rules = trimTerminalQueueRules(rules, MaxTerminalQueueRulesRetained)
		if err := e.store.writeQueueRulesUnlocked(scope.TenantID, rules); err != nil {
			return err
		}
		result = QueueAfterResult{
			Rule:             cloneQueueRule(created),
			IdempotentReplay: false,
		}
		if visibleNodes != nil && waitNode.Status == NodeStatusDone {
			immediateWakeID = created.RuleID
		}
		return nil
	})
	if err != nil {
		return QueueAfterResult{}, err
	}

	if result.IdempotentReplay {
		return result, nil
	}

	// If waitForNodeId is already terminal done at creation time, dispatch immediately
	// rather than stranding the rule forever in queued state. Ensure an ops-canvas
	// invalidation is ALWAYS published for the newly created rule even if immediate
	// dispatch returns early.
	if immediateWakeID != "" {
		_, published, wakeErr := e.dispatchRules(ctx, scope.TenantID, func(r QueueRule) bool {
			return r.RuleID == immediateWakeID
		})
		if wakeErr != nil {
			e.logger.WarnContext(ctx, "ops_canvas.immediate_wake_failed",
				"tenant_id", scope.TenantID,
				"rule_id", immediateWakeID,
				"wait_for_node_id", waitFor,
				"queued_node_id", queued,
				"error", wakeErr,
			)
		}
		if !published {
			e.publishUpdate(ctx, scope.TenantID)
		}
		if refreshed, ok := e.findRuleByID(scope.TenantID, scope.AccountID, immediateWakeID); ok {
			result.Rule = refreshed
		}
		return result, nil
	}

	e.publishUpdate(ctx, scope.TenantID)
	return result, nil
}

// Cancel transitions a queued or unclaimed ready rule owned by scope.AccountID
// to terminal cancelled status so it will never trigger a wake. If any process
// currently holds an unexpired persisted wake claim or has already dispatched
// the rule, Cancel rejects with ErrRuleAlreadyDispatched.
func (e *queueAfterEngine) Cancel(ctx context.Context, scope Scope, ruleID string) (QueueRule, error) {
	ruleID = strings.TrimSpace(ruleID)
	if !validOpaqueID(ruleID, 128) {
		return QueueRule{}, fmt.Errorf("%w: ruleId is invalid", ErrInvalidInput)
	}

	var updated ruleCancelOutcome
	err := e.store.withQueueLock(scope.TenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(scope.TenantID)
		if err != nil {
			return err
		}

		idx := -1
		for i := range rules {
			if rules[i].RuleID == ruleID && rules[i].AccountID == scope.AccountID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return ErrRuleNotFound
		}

		rule := rules[idx]
		switch rule.Status {
		case QueueRuleStatusCancelled:
			updated = ruleCancelOutcome{rule: cloneQueueRule(rule), changed: false}
			return nil
		case QueueRuleStatusDispatched:
			return ErrRuleAlreadyDispatched
		}

		now := e.now().UTC()
		if hasActiveWakeClaim(rule, now) {
			return ErrRuleAlreadyDispatched
		}

		rule.Status = QueueRuleStatusCancelled
		rule.CancelledAt = &now
		rule.UpdatedAt = now
		rule.ClaimToken = ""
		rule.ClaimOwner = ""
		rule.ClaimExpiresAt = nil
		rules[idx] = rule
		rules = trimTerminalQueueRules(rules, MaxTerminalQueueRulesRetained)

		if err := e.store.writeQueueRulesUnlocked(scope.TenantID, rules); err != nil {
			return err
		}
		updated = ruleCancelOutcome{rule: cloneQueueRule(rule), changed: true}
		return nil
	})
	if err != nil {
		return QueueRule{}, err
	}

	if updated.changed {
		e.publishUpdate(ctx, scope.TenantID)
	}
	return updated.rule, nil
}

type ruleCancelOutcome struct {
	rule    QueueRule
	changed bool
}

type claimedWake struct {
	event      WakeEvent
	claimToken string
}

// ObserveNodeState advances any armed queue-after rules waiting on nodeID when
// nodeID enters terminal NodeStatusDone. Phase 1 persists queued -> ready with
// a cross-process ClaimToken/ClaimExpiresAt lease under flock; Phase 2 invokes
// WakeCallback unlocked; Phase 3 checks ClaimToken match under flock before
// marking ready -> dispatched (or releasing the claim on delivery failure).
func (e *queueAfterEngine) ObserveNodeState(ctx context.Context, tenantID, nodeID string, status NodeStatus) ([]WakeEvent, error) {
	if status != NodeStatusDone || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(nodeID) == "" {
		return nil, nil
	}
	nodeID = strings.TrimSpace(nodeID)
	wakes, _, err := e.dispatchRules(ctx, tenantID, func(r QueueRule) bool {
		return r.WaitForNodeID == nodeID && (r.Status == QueueRuleStatusQueued || r.Status == QueueRuleStatusReady)
	})
	return wakes, err
}

// RetryReadyRules re-attempts delivery for any unclaimed (or expired-claim)
// rules in tenantID that previously transitioned to ready but failed wake delivery.
func (e *queueAfterEngine) RetryReadyRules(ctx context.Context, tenantID string) ([]WakeEvent, error) {
	if strings.TrimSpace(tenantID) == "" {
		return nil, nil
	}
	wakes, _, err := e.dispatchRules(ctx, tenantID, func(r QueueRule) bool {
		return r.Status == QueueRuleStatusReady
	})
	return wakes, err
}

func (e *queueAfterEngine) dispatchRules(
	ctx context.Context,
	tenantID string,
	match func(QueueRule) bool,
) ([]WakeEvent, bool, error) {
	var claimed []claimedWake

	// Phase 1: Atomically claim eligible queued/ready rules under cross-process
	// flock, persisting ClaimToken + ClaimOwner + ClaimExpiresAt so another
	// process cannot concurrently redeliver or cancel an in-flight wake.
	err := e.store.withQueueLock(tenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		changed := false
		for i := range rules {
			if !match(rules[i]) {
				continue
			}
			if rules[i].Status == QueueRuleStatusDispatched || rules[i].Status == QueueRuleStatusCancelled {
				continue
			}
			if hasActiveWakeClaim(rules[i], now) {
				continue
			}
			token := newRandomHexID("wclaim")
			exp := now.Add(e.claimTTL)
			rules[i].Status = QueueRuleStatusReady
			rules[i].ClaimToken = token
			rules[i].ClaimOwner = e.instanceID
			rules[i].ClaimExpiresAt = &exp
			rules[i].UpdatedAt = now
			changed = true

			claimed = append(claimed, claimedWake{
				claimToken: token,
				event: WakeEvent{
					TenantID:      tenantID,
					AccountID:     rules[i].AccountID,
					HumanActorID:  rules[i].HumanActorID,
					RuleID:        rules[i].RuleID,
					OperationID:   rules[i].OperationID,
					WaitForNodeID: rules[i].WaitForNodeID,
					QueuedNodeID:  rules[i].QueuedNodeID,
					Note:          rules[i].Note,
					TriggeredAt:   now,
				},
			})
		}
		if changed {
			if err := e.store.writeQueueRulesUnlocked(tenantID, rules); err != nil {
				claimed = nil
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	if len(claimed) == 0 {
		return nil, false, nil
	}

	// Phase 2: Deliver wakes outside flock. If WakeCallback is unset or returns
	// an error, release our persisted claim in Phase 3 while keeping status ready
	// (NEVER mark dispatched).
	cb := e.getWakeCallback()
	if cb == nil {
		releaseErr := e.releaseClaims(tenantID, claimed)
		e.publishUpdate(ctx, tenantID)
		return nil, true, errors.Join(fmt.Errorf("%w: ops canvas wake callback is not configured", ErrUnavailable), releaseErr)
	}

	succeeded := make(map[string]claimedWake, len(claimed))
	failed := make(map[string]claimedWake)
	dispatched := make([]WakeEvent, 0, len(claimed))
	var deliveryErrs []error
	for _, entry := range claimed {
		ev := entry.event
		if wakeErr := cb(ctx, ev); wakeErr != nil {
			failed[ev.RuleID] = entry
			deliveryErrs = append(deliveryErrs, fmt.Errorf("wake rule %s (%s -> %s): %w", ev.RuleID, ev.WaitForNodeID, ev.QueuedNodeID, wakeErr))
			e.logger.WarnContext(ctx, "ops_canvas.wake_delivery_failed",
				"tenant_id", tenantID,
				"rule_id", ev.RuleID,
				"wait_for_node_id", ev.WaitForNodeID,
				"queued_node_id", ev.QueuedNodeID,
				"error", wakeErr,
			)
			continue
		}
		succeeded[ev.RuleID] = entry
		dispatched = append(dispatched, ev)
	}

	// Phase 3: Re-acquire cross-process flock, verify ClaimToken ownership on
	// every rule, commit ready -> dispatched for successes, and clear claims for
	// failures so subsequent retries can reclaim cleanly.
	commitErr := e.store.withQueueLock(tenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		changed := false
		for i := range rules {
			if entry, ok := succeeded[rules[i].RuleID]; ok {
				if rules[i].Status != QueueRuleStatusReady || rules[i].ClaimToken != entry.claimToken {
					continue
				}
				ts := entry.event.TriggeredAt
				if ts.IsZero() {
					ts = now
				}
				rules[i].Status = QueueRuleStatusDispatched
				rules[i].TriggeredAt = &ts
				rules[i].UpdatedAt = now
				rules[i].ClaimToken = ""
				rules[i].ClaimOwner = ""
				rules[i].ClaimExpiresAt = nil
				changed = true
			} else if entry, ok := failed[rules[i].RuleID]; ok {
				if rules[i].Status != QueueRuleStatusReady || rules[i].ClaimToken != entry.claimToken {
					continue
				}
				rules[i].ClaimToken = ""
				rules[i].ClaimOwner = ""
				rules[i].ClaimExpiresAt = nil
				rules[i].UpdatedAt = now
				changed = true
			}
		}
		if !changed {
			return nil
		}
		rules = trimTerminalQueueRules(rules, MaxTerminalQueueRulesRetained)
		return e.store.writeQueueRulesUnlocked(tenantID, rules)
	})
	if commitErr != nil {
		deliveryErrs = append(deliveryErrs, commitErr)
	}

	e.publishUpdate(ctx, tenantID)
	return dispatched, true, errors.Join(deliveryErrs...)
}

func (e *queueAfterEngine) releaseClaims(tenantID string, claimed []claimedWake) error {
	if len(claimed) == 0 {
		return nil
	}
	byID := make(map[string]string, len(claimed))
	for _, entry := range claimed {
		byID[entry.event.RuleID] = entry.claimToken
	}
	return e.store.withQueueLock(tenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(tenantID)
		if err != nil {
			return err
		}
		now := e.now().UTC()
		changed := false
		for i := range rules {
			token, ok := byID[rules[i].RuleID]
			if !ok || rules[i].ClaimToken != token {
				continue
			}
			rules[i].ClaimToken = ""
			rules[i].ClaimOwner = ""
			rules[i].ClaimExpiresAt = nil
			rules[i].UpdatedAt = now
			changed = true
		}
		if !changed {
			return nil
		}
		return e.store.writeQueueRulesUnlocked(tenantID, rules)
	})
}

func (e *queueAfterEngine) findRuleByID(tenantID, accountID, ruleID string) (QueueRule, bool) {
	var (
		found QueueRule
		ok    bool
	)
	_ = e.store.withQueueLock(tenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(tenantID)
		if err != nil {
			return err
		}
		for _, r := range rules {
			if r.RuleID == ruleID && r.AccountID == accountID {
				found = cloneQueueRule(r)
				ok = true
				break
			}
		}
		return nil
	})
	return found, ok
}

// ActiveWaitNodeIDs returns the deduplicated set of waitForNodeIds currently
// armed in queued state for tenantID.
func (e *queueAfterEngine) ActiveWaitNodeIDs(tenantID string) ([]string, error) {
	var ids []string
	err := e.store.withQueueLock(tenantID, func() error {
		rules, err := e.store.readQueueRulesUnlocked(tenantID)
		if err != nil {
			return err
		}
		seen := make(map[string]struct{})
		ids = make([]string, 0)
		for _, r := range rules {
			if r.Status != QueueRuleStatusQueued {
				continue
			}
			if _, ok := seen[r.WaitForNodeID]; !ok {
				seen[r.WaitForNodeID] = struct{}{}
				ids = append(ids, r.WaitForNodeID)
			}
		}
		sort.Strings(ids)
		return nil
	})
	return ids, err
}

func (e *queueAfterEngine) publishUpdate(ctx context.Context, tenantID string) {
	if e.publisher != nil && tenantID != "" {
		e.publisher(ctx, tenantID)
	}
}

func isActiveQueueRule(status QueueRuleStatus) bool {
	return status == QueueRuleStatusQueued || status == QueueRuleStatusReady
}

// trimTerminalQueueRules preserves all active (queued/ready) rules while
// capping retained terminal (dispatched/cancelled) audit entries to the newest
// maxTerminal records so completed history never wedges a tenant.
func trimTerminalQueueRules(rules []QueueRule, maxTerminal int) []QueueRule {
	if maxTerminal < 0 {
		maxTerminal = 0
	}
	active := make([]QueueRule, 0, len(rules))
	terminal := make([]QueueRule, 0)
	for _, r := range rules {
		if isActiveQueueRule(r.Status) {
			active = append(active, r)
		} else {
			terminal = append(terminal, r)
		}
	}
	if len(terminal) > maxTerminal {
		sort.Slice(terminal, func(i, j int) bool {
			if !terminal[i].UpdatedAt.Equal(terminal[j].UpdatedAt) {
				return terminal[i].UpdatedAt.After(terminal[j].UpdatedAt)
			}
			return terminal[i].RuleID > terminal[j].RuleID
		})
		terminal = terminal[:maxTerminal]
	}
	out := make([]QueueRule, 0, len(active)+len(terminal))
	out = append(out, active...)
	out = append(out, terminal...)
	sortQueueRules(out)
	return out
}

// findCyclePath returns the exact directed cycle path when adding edge
// waitFor -> queued would introduce a cycle among active queue-after rules.
func findCyclePath(rules []QueueRule, waitFor, queued string) []string {
	adj := make(map[string][]string)
	for _, r := range rules {
		if !isActiveQueueRule(r.Status) {
			continue
		}
		adj[r.WaitForNodeID] = append(adj[r.WaitForNodeID], r.QueuedNodeID)
	}
	for k := range adj {
		sort.Strings(adj[k])
	}

	type bfsEntry struct {
		node string
	}
	parent := map[string]string{queued: ""}
	queue := []bfsEntry{{node: queued}}
	found := false

	for len(queue) > 0 && !found {
		curr := queue[0].node
		queue = queue[1:]
		for _, next := range adj[curr] {
			if next == waitFor {
				parent[waitFor] = curr
				found = true
				break
			}
			if _, visited := parent[next]; !visited {
				parent[next] = curr
				queue = append(queue, bfsEntry{node: next})
			}
		}
	}
	if !found {
		return nil
	}

	chain := []string{waitFor}
	for cur := parent[waitFor]; cur != ""; cur = parent[cur] {
		chain = append(chain, cur)
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	return append([]string{waitFor}, chain...)
}

func sortQueueRules(rules []QueueRule) {
	sort.Slice(rules, func(i, j int) bool {
		if !rules[i].CreatedAt.Equal(rules[j].CreatedAt) {
			return rules[i].CreatedAt.Before(rules[j].CreatedAt)
		}
		return rules[i].RuleID < rules[j].RuleID
	})
}

func newQueueRuleID() string {
	return newRandomHexID("qrule")
}

func newRandomHexID(prefix string) string {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return prefix + "_" + hex.EncodeToString(buf[:])
}

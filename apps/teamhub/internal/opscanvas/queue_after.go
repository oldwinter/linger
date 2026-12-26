package opscanvas

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

var operationIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]*$`)

type queueAfterEngine struct {
	store     *sidecarStore
	locksMu   sync.Mutex
	locks     map[string]*sync.Mutex
	cbMu      sync.RWMutex
	wakeCB    WakeCallback
	publisher EventPublisher
	now       func() time.Time
}

func newQueueAfterEngine(store *sidecarStore, wakeCB WakeCallback, publisher EventPublisher, now func() time.Time) *queueAfterEngine {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	return &queueAfterEngine{
		store:     store,
		locks:     make(map[string]*sync.Mutex),
		wakeCB:    wakeCB,
		publisher: publisher,
		now:       now,
	}
}

func (e *queueAfterEngine) SetWakeCallback(cb WakeCallback) {
	e.cbMu.Lock()
	e.wakeCB = cb
	e.cbMu.Unlock()
}

func (e *queueAfterEngine) tenantLock(tenantID string) *sync.Mutex {
	e.locksMu.Lock()
	defer e.locksMu.Unlock()
	mu, ok := e.locks[tenantID]
	if !ok {
		mu = &sync.Mutex{}
		e.locks[tenantID] = mu
	}
	return mu
}

// ListRules returns all stored queue-after rules for tenantID in deterministic order.
func (e *queueAfterEngine) ListRules(tenantID string) ([]QueueRule, error) {
	mu := e.tenantLock(tenantID)
	mu.Lock()
	defer mu.Unlock()
	rules, err := e.store.readQueueRulesUnlocked(tenantID)
	if err != nil {
		return nil, err
	}
	sortQueueRules(rules)
	return rules, nil
}

// Create validates node ownership, idempotency, self-dependency, and multi-hop
// DAG acyclicity before atomically persisting a new queue-after rule.
func (e *queueAfterEngine) Create(
	ctx context.Context,
	tenantID string,
	input CreateQueueAfterInput,
	visibleNodes map[string]struct{},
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

	mu := e.tenantLock(tenantID)
	mu.Lock()

	rules, err := e.store.readQueueRulesUnlocked(tenantID)
	if err != nil {
		mu.Unlock()
		return QueueAfterResult{}, err
	}

	// 1. Idempotency check on (tenantId, operationId) runs first so retries
	// replay the original rule cleanly even after the edge is in the DAG.
	for _, existing := range rules {
		if existing.OperationID != opID {
			continue
		}
		if existing.WaitForNodeID == waitFor && existing.QueuedNodeID == queued {
			mu.Unlock()
			return QueueAfterResult{
				Rule:             cloneQueueRule(existing),
				IdempotentReplay: true,
			}, nil
		}
		mu.Unlock()
		return QueueAfterResult{}, ErrIdempotencyConflict
	}

	// 2. Verify referenced nodes are valid and visible in this tenant.
	if visibleNodes != nil {
		if _, ok := visibleNodes[waitFor]; !ok {
			mu.Unlock()
			return QueueAfterResult{}, fmt.Errorf("%w: waitForNodeId %q", ErrNodeNotFound, waitFor)
		}
		if _, ok := visibleNodes[queued]; !ok {
			mu.Unlock()
			return QueueAfterResult{}, fmt.Errorf("%w: queuedNodeId %q", ErrNodeNotFound, queued)
		}
	}

	// 3. Reject duplicate active edge under a different operationId.
	for _, existing := range rules {
		if !isActiveQueueRule(existing.Status) {
			continue
		}
		if existing.WaitForNodeID == waitFor && existing.QueuedNodeID == queued {
			mu.Unlock()
			return QueueAfterResult{}, ErrDuplicateQueueRule
		}
	}

	// 4. Multi-hop DAG cycle detection: adding waitFor -> queued forms a cycle
	// iff waitFor is reachable from queued in the active dependency graph.
	if cyclePath := findCyclePath(rules, waitFor, queued); len(cyclePath) > 0 {
		mu.Unlock()
		return QueueAfterResult{}, &CycleError{Path: cyclePath}
	}

	if len(rules) >= MaxQueueRulesPerTenant {
		mu.Unlock()
		return QueueAfterResult{}, fmt.Errorf("%w: tenant queue-after rule cap (%d) reached", ErrLayoutLimitExceeded, MaxQueueRulesPerTenant)
	}

	now := e.now().UTC()
	created := QueueRule{
		RuleID:        newQueueRuleID(),
		TenantID:      tenantID,
		OperationID:   opID,
		WaitForNodeID: waitFor,
		QueuedNodeID:  queued,
		Status:        QueueRuleStatusQueued,
		Note:          note,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	rules = append(rules, created)
	sortQueueRules(rules)
	if err := e.store.writeQueueRulesUnlocked(tenantID, rules); err != nil {
		mu.Unlock()
		return QueueAfterResult{}, err
	}
	mu.Unlock()

	e.publishUpdate(ctx, tenantID)
	return QueueAfterResult{
		Rule:             cloneQueueRule(created),
		IdempotentReplay: false,
	}, nil
}

// Cancel transitions a queued rule to terminal cancelled status so it will
// never trigger a wake. Re-cancelling an already cancelled rule is idempotent.
func (e *queueAfterEngine) Cancel(ctx context.Context, tenantID, ruleID string) (QueueRule, error) {
	ruleID = strings.TrimSpace(ruleID)
	if !validOpaqueID(ruleID, 128) {
		return QueueRule{}, fmt.Errorf("%w: ruleId is invalid", ErrInvalidInput)
	}

	mu := e.tenantLock(tenantID)
	mu.Lock()

	rules, err := e.store.readQueueRulesUnlocked(tenantID)
	if err != nil {
		mu.Unlock()
		return QueueRule{}, err
	}

	idx := -1
	for i := range rules {
		if rules[i].RuleID == ruleID {
			idx = i
			break
		}
	}
	if idx < 0 {
		mu.Unlock()
		return QueueRule{}, ErrRuleNotFound
	}

	rule := rules[idx]
	switch rule.Status {
	case QueueRuleStatusCancelled:
		mu.Unlock()
		return cloneQueueRule(rule), nil
	case QueueRuleStatusDispatched:
		mu.Unlock()
		return QueueRule{}, ErrRuleAlreadyDispatched
	}

	now := e.now().UTC()
	rule.Status = QueueRuleStatusCancelled
	rule.CancelledAt = &now
	rule.UpdatedAt = now
	rules[idx] = rule

	if err := e.store.writeQueueRulesUnlocked(tenantID, rules); err != nil {
		mu.Unlock()
		return QueueRule{}, err
	}
	mu.Unlock()

	e.publishUpdate(ctx, tenantID)
	return cloneQueueRule(rule), nil
}

// ObserveNodeState advances any armed queue-after rules waiting on nodeID when
// nodeID enters terminal NodeStatusDone. The state transition queued -> ready ->
// dispatched is committed atomically under the tenant lock before invoking
// callbacks, preventing re-entrant or duplicate wake triggers.
func (e *queueAfterEngine) ObserveNodeState(ctx context.Context, tenantID, nodeID string, status NodeStatus) ([]WakeEvent, error) {
	if status != NodeStatusDone || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(nodeID) == "" {
		return nil, nil
	}
	nodeID = strings.TrimSpace(nodeID)

	mu := e.tenantLock(tenantID)
	mu.Lock()

	rules, err := e.store.readQueueRulesUnlocked(tenantID)
	if err != nil {
		mu.Unlock()
		return nil, err
	}

	now := e.now().UTC()
	var wakes []WakeEvent
	changed := false
	for i := range rules {
		if rules[i].WaitForNodeID != nodeID || rules[i].Status != QueueRuleStatusQueued {
			continue
		}
		// Atomic single-shot transition: queued -> ready -> dispatched before
		// releasing lock so no concurrent observer can fire a second wake.
		rules[i].Status = QueueRuleStatusReady
		rules[i].Status = QueueRuleStatusDispatched
		ts := now
		rules[i].TriggeredAt = &ts
		rules[i].UpdatedAt = ts
		changed = true
		wakes = append(wakes, WakeEvent{
			TenantID:      tenantID,
			RuleID:        rules[i].RuleID,
			OperationID:   rules[i].OperationID,
			WaitForNodeID: rules[i].WaitForNodeID,
			QueuedNodeID:  rules[i].QueuedNodeID,
			Note:          rules[i].Note,
			TriggeredAt:   ts,
		})
	}
	if !changed {
		mu.Unlock()
		return nil, nil
	}
	if err := e.store.writeQueueRulesUnlocked(tenantID, rules); err != nil {
		mu.Unlock()
		return nil, err
	}
	mu.Unlock()

	e.cbMu.RLock()
	cb := e.wakeCB
	e.cbMu.RUnlock()
	if cb != nil {
		for _, ev := range wakes {
			cb(ctx, ev)
		}
	}
	e.publishUpdate(ctx, tenantID)
	return wakes, nil
}

// ActiveWaitNodeIDs returns the deduplicated set of waitForNodeIds currently
// armed in queued state for tenantID.
func (e *queueAfterEngine) ActiveWaitNodeIDs(tenantID string) ([]string, error) {
	rules, err := e.ListRules(tenantID)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{})
	ids := make([]string, 0)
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
	return ids, nil
}

func (e *queueAfterEngine) publishUpdate(ctx context.Context, tenantID string) {
	if e.publisher != nil && tenantID != "" {
		e.publisher(ctx, tenantID)
	}
}

func isActiveQueueRule(status QueueRuleStatus) bool {
	return status == QueueRuleStatusQueued || status == QueueRuleStatusReady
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

	// BFS from queued to waitFor for shortest human-readable cycle path.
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

	// Reconstruct queued -> ... -> waitFor, then prefix with waitFor so the
	// reported path reads: waitFor -> queued -> ... -> waitFor.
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
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return "qrule_" + hex.EncodeToString(buf[:])
}

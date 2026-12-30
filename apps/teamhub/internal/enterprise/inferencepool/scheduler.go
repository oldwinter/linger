package inferencepool

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool/quotamath"
)

type slotLease struct {
	accountID string
	nodeID    string
	nodeKind  NodeKind
	baseURL   string
	apiKey    string
	headers   map[string]string
	halfOpen  bool
	released  bool
}

type queueWaiter struct {
	seq         uint64
	accountID   string
	model       string
	memberLimit int
	priority    PriorityTier
	excluded    map[string]bool
	granted     chan slotLease
	done        bool
}

const maxNormalizedLatencySeconds = 5.0

func (p *Pool) acquireSlot(ctx context.Context, accountID, model string, memberLimit int, priority PriorityTier, excluded map[string]bool) (*slotLease, error) {
	memberLimit = quotamath.NormalizeMaxConcurrency(memberLimit)
	priority = NormalizePriority(priority)

	p.mu.Lock()
	now := p.now()
	if !p.hasAnyRoutableNodeLocked(model, excluded, now) {
		p.mu.Unlock()
		return nil, noAvailableNodeError(model)
	}

	if p.canGrantImmediatelyLocked(accountID, model, memberLimit, priority, excluded, now) {
		lease := p.grantBestNodeLocked(accountID, model, excluded, now)
		p.mu.Unlock()
		return lease, nil
	}

	if p.cfg.MaxQueueSize > 0 && len(p.waiters) >= p.cfg.MaxQueueSize {
		p.mu.Unlock()
		return nil, poolBusyError("inference pool wait queue is full")
	}

	p.nextSeq++
	waiter := &queueWaiter{
		seq:         p.nextSeq,
		accountID:   accountID,
		model:       model,
		memberLimit: memberLimit,
		priority:    priority,
		excluded:    cloneExcluded(excluded),
		granted:     make(chan slotLease, 1),
	}
	p.insertWaiterLocked(waiter)
	p.mu.Unlock()

	var timer *time.Timer
	var timeoutCh <-chan time.Time
	if p.cfg.QueueTimeout > 0 {
		timer = time.NewTimer(p.cfg.QueueTimeout)
		defer timer.Stop()
		timeoutCh = timer.C
	}

	select {
	case lease := <-waiter.granted:
		return &lease, nil
	case <-timeoutCh:
		p.cancelWaiter(waiter)
		return nil, poolBusyError(fmt.Sprintf("timed out waiting for inference slot after %s", p.cfg.QueueTimeout))
	case <-ctx.Done():
		p.cancelWaiter(waiter)
		return nil, ctx.Err()
	}
}

func (p *Pool) cancelWaiter(waiter *queueWaiter) {
	p.mu.Lock()
	if !waiter.done {
		waiter.done = true
		p.removeWaiterLocked(waiter)
		p.mu.Unlock()
		return
	}
	p.mu.Unlock()

	// The waiter was granted in the race window before cancellation; release the
	// granted lease cleanly so neither member nor node slots leak.
	select {
	case lease := <-waiter.granted:
		p.releaseSlot(&lease)
	default:
	}
}

func (p *Pool) failoverLease(ctx context.Context, current *slotLease, model string, memberLimit int, priority PriorityTier, excluded map[string]bool) (*slotLease, error) {
	if current == nil {
		return nil, noAvailableNodeError(model)
	}
	accountID := current.accountID
	// Release the failed node slot while attempting an immediate swap to a
	// healthy backup node under the same member slot.
	p.mu.Lock()
	if !current.released {
		if n, ok := p.nodes[current.nodeID]; ok {
			n.activeSlots = max(n.activeSlots-1, 0)
			if current.halfOpen && n.circuit == CircuitHalfOpen && n.halfOpenInFlight {
				n.halfOpenInFlight = false
				n.circuit = CircuitOpen
			}
		}
		now := p.now()
		if nextNode := p.pickBestFreeNodeLocked(model, excluded, now); nextNode != nil {
			nextLease := p.reserveNodeForMemberLocked(accountID, nextNode, now, false)
			current.released = true
			p.dispatchWaitersLocked()
			p.mu.Unlock()
			return nextLease, nil
		}
		// No immediately free backup node; release the member slot as well and
		// fall through to normal priority queue acquisition.
		p.decrementMemberLocked(accountID)
		current.released = true
		p.dispatchWaitersLocked()
	}
	p.mu.Unlock()

	return p.acquireSlot(ctx, accountID, model, memberLimit, priority, excluded)
}

func (p *Pool) releaseSlot(lease *slotLease) {
	if lease == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()

	if lease.released {
		return
	}
	lease.released = true
	if n, ok := p.nodes[lease.nodeID]; ok {
		n.activeSlots = max(n.activeSlots-1, 0)
		if lease.halfOpen && n.circuit == CircuitHalfOpen && n.halfOpenInFlight {
			n.halfOpenInFlight = false
			n.circuit = CircuitOpen
		}
	}
	p.decrementMemberLocked(lease.accountID)
	p.dispatchWaitersLocked()
}

func (p *Pool) decrementMemberLocked(accountID string) {
	if current := p.memberActive[accountID]; current <= 1 {
		delete(p.memberActive, accountID)
	} else {
		p.memberActive[accountID] = current - 1
	}
}

func (p *Pool) canGrantImmediatelyLocked(accountID, model string, memberLimit int, priority PriorityTier, excluded map[string]bool, now time.Time) bool {
	if !quotamath.CanAcquireConcurrencySlot(p.memberActive[accountID], memberLimit) {
		return false
	}
	if p.pickBestFreeNodeLocked(model, excluded, now) == nil {
		return false
	}
	// Preserve strict priority and FIFO ordering against already-queued waiters
	// competing for the same model or member capacity.
	for _, w := range p.waiters {
		if w.done {
			continue
		}
		if w.priority <= priority {
			if w.accountID == accountID || w.model == model {
				return false
			}
		}
	}
	return true
}

func (p *Pool) grantBestNodeLocked(accountID, model string, excluded map[string]bool, now time.Time) *slotLease {
	n := p.pickBestFreeNodeLocked(model, excluded, now)
	if n == nil {
		return nil
	}
	return p.reserveNodeForMemberLocked(accountID, n, now, true)
}

func (p *Pool) reserveNodeForMemberLocked(accountID string, n *nodeState, now time.Time, incrementMember bool) *slotLease {
	halfOpen := false
	if n.circuit == CircuitOpen && !now.Before(n.openUntil) {
		n.circuit = CircuitHalfOpen
		n.halfOpenInFlight = true
		halfOpen = true
	}
	n.activeSlots++
	if incrementMember {
		p.memberActive[accountID]++
	}
	headers := make(map[string]string, len(n.cfg.Headers))
	for k, v := range n.cfg.Headers {
		headers[k] = v
	}
	return &slotLease{
		accountID: accountID,
		nodeID:    n.cfg.ID,
		nodeKind:  n.cfg.Kind,
		baseURL:   n.normalizedBaseURL,
		apiKey:    n.cfg.APIKey,
		headers:   headers,
		halfOpen:  halfOpen,
	}
}

func (p *Pool) dispatchWaitersLocked() {
	if len(p.waiters) == 0 {
		return
	}
	now := p.now()
	remaining := p.waiters[:0]
	for _, w := range p.waiters {
		if w.done {
			continue
		}
		if !quotamath.CanAcquireConcurrencySlot(p.memberActive[w.accountID], w.memberLimit) {
			remaining = append(remaining, w)
			continue
		}
		node := p.pickBestFreeNodeLocked(w.model, w.excluded, now)
		if node == nil {
			remaining = append(remaining, w)
			continue
		}
		lease := p.reserveNodeForMemberLocked(w.accountID, node, now, true)
		w.done = true
		w.granted <- *lease
	}
	p.waiters = remaining
}

func (p *Pool) insertWaiterLocked(w *queueWaiter) {
	idx := len(p.waiters)
	for i, existing := range p.waiters {
		if w.priority < existing.priority || (w.priority == existing.priority && w.seq < existing.seq) {
			idx = i
			break
		}
	}
	p.waiters = append(p.waiters, nil)
	copy(p.waiters[idx+1:], p.waiters[idx:])
	p.waiters[idx] = w
}

func (p *Pool) removeWaiterLocked(target *queueWaiter) {
	for i, w := range p.waiters {
		if w == target {
			copy(p.waiters[i:], p.waiters[i+1:])
			p.waiters[len(p.waiters)-1] = nil
			p.waiters = p.waiters[:len(p.waiters)-1]
			return
		}
	}
}

func (p *Pool) hasAnyRoutableNodeLocked(model string, excluded map[string]bool, now time.Time) bool {
	for _, n := range p.nodes {
		if p.isNodeRoutableLocked(n, model, excluded, now) {
			return true
		}
	}
	return false
}

func (p *Pool) isNodeRoutableLocked(n *nodeState, model string, excluded map[string]bool, now time.Time) bool {
	if !n.cfg.Enabled {
		return false
	}
	if excluded != nil && excluded[n.cfg.ID] {
		return false
	}
	if !n.supportsModel(model) {
		return false
	}
	switch n.circuit {
	case CircuitClosed:
		return true
	case CircuitOpen:
		return !now.Before(n.openUntil) && !n.halfOpenInFlight
	case CircuitHalfOpen:
		return !n.halfOpenInFlight
	default:
		return false
	}
}

// pickBestFreeNodeLocked scores all eligible nodes that have at least one free
// slot by active_slots/max_concurrency plus weighted latency, divided by node
// weight (lower score wins).
func (p *Pool) pickBestFreeNodeLocked(model string, excluded map[string]bool, now time.Time) *nodeState {
	var best *nodeState
	bestScore := math.Inf(1)

	for _, n := range p.nodes {
		if !p.isNodeRoutableLocked(n, model, excluded, now) {
			continue
		}
		if n.activeSlots >= n.cfg.MaxConcurrency {
			continue
		}
		score := p.scoreNodeLocked(n)
		if best == nil || score < bestScore ||
			(score == bestScore && n.activeSlots < best.activeSlots) ||
			(score == bestScore && n.activeSlots == best.activeSlots && n.ewmaLatency < best.ewmaLatency) ||
			(score == bestScore && n.activeSlots == best.activeSlots && n.ewmaLatency == best.ewmaLatency && n.cfg.Weight > best.cfg.Weight) ||
			(score == bestScore && n.activeSlots == best.activeSlots && n.ewmaLatency == best.ewmaLatency && n.cfg.Weight == best.cfg.Weight && n.cfg.ID < best.cfg.ID) {
			best = n
			bestScore = score
		}
	}
	return best
}

func (p *Pool) scoreNodeLocked(n *nodeState) float64 {
	util := float64(n.activeSlots) / float64(max(n.cfg.MaxConcurrency, 1))
	latencySec := min(n.ewmaLatency.Seconds(), maxNormalizedLatencySeconds)
	weight := n.cfg.Weight
	if weight <= 0 {
		weight = defaultNodeWeight
	}
	return (util + p.cfg.LatencyWeight*latencySec) / weight
}

func cloneExcluded(src map[string]bool) map[string]bool {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]bool, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func poolBusyError(msg string) error {
	return &PoolError{
		Code:       ErrCodePoolBusy,
		Message:    msg,
		HTTPStatus: http.StatusServiceUnavailable,
		RetryAfter: time.Second,
		Err:        ErrPoolBusy,
	}
}

func noAvailableNodeError(model string) error {
	return &PoolError{
		Code:       ErrCodeNoAvailableNode,
		Message:    fmt.Sprintf("no healthy inference pool node available for model %q", model),
		HTTPStatus: http.StatusServiceUnavailable,
		RetryAfter: 2 * time.Second,
		Err:        ErrNoAvailableNode,
	}
}

package localmodels

import (
	"bytes"
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// MemoryArbiterSignalFilename is the atomic signal file watched by hybrid-router.
	MemoryArbiterSignalFilename = "memory-arbiter-event.json"
	// HybridRouterAvailabilityEventsPath is the Seam 4B loopback HTTP push path.
	HybridRouterAvailabilityEventsPath = "/internal/v1/hybrid-router/availability-events"
	// MemoryArbiterEventKindYield is the Seam 4B event kind emitted on active yield.
	MemoryArbiterEventKindYield = "memory_arbiter_yield"
	// MemoryArbiterEventKindResume is the Seam 4B event kind emitted when yield clears.
	MemoryArbiterEventKindResume = "memory_arbiter_resume"
	// DefaultMemoryArbiterYieldTTLMs matches Seam 4B DEFAULT_YIELD_LEASE_TTL_MS.
	DefaultMemoryArbiterYieldTTLMs int64 = 30_000

	minYieldTTLMs, maxYieldTTLMs           int64  = 50, 300_000
	defaultPushTimeout, defaultMonitorTick        = 400 * time.Millisecond, 10 * time.Millisecond
	reasonSoftYield, reasonExclusiveLease         = "multimodal_soft_yield", "multimodal_exclusive_lease"
	reasonLeasesReleased, reasonClosed            = "leases_released", "arbiter_closed"
	arbiterObservedLeaseID                 uint64 = 0
	maxJSSafeInteger                       int64  = (1 << 53) - 1
	maxYieldReasonLength, maxQueuedEvents         = 128, 64
	minSecretSeedLength                           = 32
	serviceCredentialKDFSalt, nodeSvcTag          = "simplexai/service-credential/v1", "node-services-internal"
)

// MemoryArbiterYieldStrategy classifies an active yield or exclusive lease transition.
type MemoryArbiterYieldStrategy string

const (
	// MemoryArbiterStrategySoftYield marks an unpinned-LLM soft-yield lease.
	MemoryArbiterStrategySoftYield MemoryArbiterYieldStrategy = "soft_yield"
	// MemoryArbiterStrategyExclusive marks a serialized exclusive unified-memory lease.
	MemoryArbiterStrategyExclusive MemoryArbiterYieldStrategy = "exclusive_lease"
)

var (
	// ErrNonLoopbackYieldPushURL reports a non-loopback or malformed hybrid-router push URL.
	ErrNonLoopbackYieldPushURL = errors.New("hybrid-router availability push URL must be a direct loopback HTTP URL")
	// ErrInvalidYieldBearerToken reports a bearer token containing disallowed control characters.
	ErrInvalidYieldBearerToken = errors.New("hybrid-router availability bearer token contains control characters")
	// ErrSymlinkedYieldSignalPath reports a symlinked state directory or signal file target.
	ErrSymlinkedYieldSignalPath = errors.New("refusing symlinked memory-arbiter signal path")
	// ErrYieldPushHTTPStatus reports a non-2xx HTTP status (including blocked redirects) from hybrid-router push.
	ErrYieldPushHTTPStatus = errors.New("hybrid-router availability push returned non-2xx status")

	processYieldGenerationSeq atomic.Int64
)

// MemoryArbiterYieldEvent is the Seam 4B JSON wire payload written atomically
// to memory-arbiter-event.json and pushed to node-services hybrid-router.
type MemoryArbiterYieldEvent struct {
	Kind                 string `json:"kind"`
	MemoryArbiterYielded bool   `json:"memoryArbiterYielded"`
	Generation           int64  `json:"generation"`
	EventSeq             int64  `json:"eventSeq"`
	UpdatedAtMs          int64  `json:"updatedAtMs"`
	TTLMs                int64  `json:"ttlMs,omitempty"`
	Reason               string `json:"reason,omitempty"`
}

// MemoryArbiterYieldPublisherConfig configures a MemoryArbiterYieldPublisher.
type MemoryArbiterYieldPublisherConfig struct {
	StateDir, PushURL, BearerToken string
	PushTimeout, MonitorInterval   time.Duration
	TTLMs, Generation              int64
	YieldActiveProbe               func() bool
	Now                            func() time.Time
}

type activeYieldLeaseEntry struct {
	strategy MemoryArbiterYieldStrategy
	reason   string
}

type queuedYieldEvent struct {
	ticket uint64
	event  MemoryArbiterYieldEvent
}

type yieldQueue struct {
	sinkName                                           string
	events                                             []queuedYieldEvent
	running, coalescing, enqueuedYield, completedYield bool
	enqueuedTicket, completedTicket, failedTicket      uint64
	lastErr                                            error
	progressCh                                         chan struct{}
}

type yieldSinkWait struct {
	target             uint64
	dropped, satisfied bool
	err                error
}

func (s yieldSinkWait) done() bool { return s.satisfied || s.err != nil }

type yieldFlushWaiter struct {
	file, http yieldSinkWait
}

// MemoryArbiterYieldPublisher delivers non-blocking, strictly ordered Seam 4B
// MemoryArbiter yield and resume events via an atomic signal file and optional
// loopback-only HTTP push.
type MemoryArbiterYieldPublisher struct {
	stateDir, pushURL, bearerToken                  string
	ttlMs, generation                               int64
	monitorInterval                                 time.Duration
	yieldActiveProbe                                func() bool
	now                                             func() time.Time
	writeSignalFile                                 func(context.Context, string, []byte) error
	httpClient                                      *http.Client
	abortCtx                                        context.Context
	abortCancel                                     context.CancelFunc
	mu                                              sync.Mutex
	closed, aborted, effectiveYielded, monitorAlive bool
	activeWorkers                                   int
	workersDone                                     chan struct{}
	leaseIDSeq, observedEpoch                       uint64
	leases                                          map[uint64]activeYieldLeaseEntry
	flushWaiters                                    map[*yieldFlushWaiter]struct{}
	effectiveStrategy                               MemoryArbiterYieldStrategy
	nextEventSeq, lastUpdatedAtMs                   int64
	fileQ, httpQ                                    yieldQueue
	monitorWakeCh                                   chan struct{}
}

// NewMemoryArbiterYieldPublisher constructs a validated, non-blocking publisher.
func NewMemoryArbiterYieldPublisher(cfg MemoryArbiterYieldPublisherConfig) (*MemoryArbiterYieldPublisher, error) {
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	var stateDir, pushURL string
	if trimmed := strings.TrimSpace(cfg.StateDir); trimmed != "" {
		if hasYieldASCIIControl(trimmed) {
			return nil, ErrSymlinkedYieldSignalPath
		}
		stateDir = filepath.Clean(trimmed)
	}
	if rawPush := strings.TrimSpace(cfg.PushURL); rawPush != "" {
		var err error
		if pushURL, err = ValidateHybridRouterLoopbackPushURL(rawPush); err != nil {
			return nil, err
		}
	}
	bearer := strings.TrimSpace(cfg.BearerToken)
	if hasYieldASCIIControl(bearer) || strings.ContainsAny(bearer, " \t") {
		return nil, ErrInvalidYieldBearerToken
	}
	gen := cfg.Generation
	if gen < 1 || gen > maxJSSafeInteger {
		gen = nextMemoryArbiterGeneration(nowFn())
	}
	abortCtx, abortCancel := context.WithCancel(context.Background())
	var client *http.Client
	if pushURL != "" {
		client = newLoopbackYieldHTTPClient(clampPositive(cfg.PushTimeout, defaultPushTimeout, 50*time.Millisecond, 2*time.Second))
	}
	return &MemoryArbiterYieldPublisher{
		stateDir: stateDir, pushURL: pushURL, bearerToken: bearer,
		ttlMs:      clampPositive(cfg.TTLMs, DefaultMemoryArbiterYieldTTLMs, minYieldTTLMs, maxYieldTTLMs),
		generation: gen, monitorInterval: clampPositive(cfg.MonitorInterval, defaultMonitorTick, 2*time.Millisecond, 50*time.Millisecond),
		yieldActiveProbe: cfg.YieldActiveProbe, now: nowFn,
		writeSignalFile: atomicWriteYieldSignalFileContext, httpClient: client,
		abortCtx: abortCtx, abortCancel: abortCancel,
		leases: make(map[uint64]activeYieldLeaseEntry), flushWaiters: make(map[*yieldFlushWaiter]struct{}),
		nextEventSeq: 1, fileQ: yieldQueue{sinkName: "file"}, httpQ: yieldQueue{sinkName: "http"},
		monitorWakeCh: make(chan struct{}, 1),
	}, nil
}

// NewDaemonMemoryArbiterYieldPublisher wires a live local-daemon publisher using
// the resolved local-models signal directory and any configured loopback endpoint.
func NewDaemonMemoryArbiterYieldPublisher(computerStateDir string, yieldActiveProbe func() bool) *MemoryArbiterYieldPublisher {
	stateDir := resolveMemoryArbiterSignalDir(computerStateDir, os.Getenv)
	pushURL, bearer := resolveHybridRouterLoopbackPushConfig(os.Getenv)
	if stateDir == "" && pushURL == "" {
		return nil
	}
	pub, _ := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir: stateDir, PushURL: pushURL, BearerToken: bearer, YieldActiveProbe: yieldActiveProbe,
	})
	return pub
}

func resolveHybridRouterLoopbackPushConfig(lookup func(string) string) (pushURL, bearerToken string) {
	if lookup == nil {
		return "", ""
	}
	token := strings.TrimSpace(lookup("NODE_SERVICES_INTERNAL_TOKEN"))
	if hasYieldASCIIControl(token) || strings.ContainsAny(token, " \t") {
		token = ""
	}
	if token == "" {
		if seed := strings.TrimSpace(lookup("LINGER_SECRET_SEED")); len(seed) >= minSecretSeedLength && !hasYieldASCIIControl(seed) {
			if key, err := hkdf.Key(sha256.New, []byte(seed), []byte(serviceCredentialKDFSalt), nodeSvcTag, 32); err == nil {
				token = base64.RawURLEncoding.EncodeToString(key)
			}
		}
	}
	for _, rawURL := range []string{lookup("NODE_SERVICES_INTERNAL_URL"), lookup("TEAMHUB_NODE_SERVICES_URL")} {
		if token != "" {
			if validated, err := ValidateHybridRouterLoopbackPushURL(rawURL); err == nil && validated != "" {
				return validated, token
			}
		}
	}
	return "", ""
}

// ValidateHybridRouterLoopbackPushURL validates rawURL as a direct loopback HTTP push endpoint.
func ValidateHybridRouterLoopbackPushURL(rawURL string) (string, error) {
	if hasYieldASCIIControl(rawURL) {
		return "", ErrNonLoopbackYieldPushURL
	}
	parsed, ok := parseLoopbackHTTPURL(rawURL, false)
	if !ok || strings.HasSuffix(parsed.Host, ":") || strings.Contains(parsed.Hostname(), "%") {
		return "", ErrNonLoopbackYieldPushURL
	}
	if parsed.Path == "" {
		return "http://" + strings.ToLower(parsed.Host) + HybridRouterAvailabilityEventsPath, nil
	}
	return "http://" + strings.ToLower(parsed.Host) + "/" + strings.TrimLeft(parsed.Path, "/"), nil
}

// AcquireYield records an active soft-yield or exclusive lease on the publisher
// and returns an idempotent release function. It never blocks on file or HTTP I/O.
func (p *MemoryArbiterYieldPublisher) AcquireYield(strategy MemoryArbiterYieldStrategy, reason string) func() {
	if p == nil {
		return func() {}
	}
	normStrategy, normReason := normalizeYieldEntry(strategy, reason)
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return func() {}
	}
	p.leaseIDSeq++
	id := p.leaseIDSeq
	p.leases[id] = activeYieldLeaseEntry{strategy: normStrategy, reason: normReason}
	p.reconcileYieldStateLocked(false, "")
	p.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			if !p.closed {
				if _, exists := p.leases[id]; exists {
					delete(p.leases, id)
					p.reconcileYieldStateLocked(false, reasonLeasesReleased)
				}
			}
		})
	}
}

// ObserveArbiterYield records an off-lock MemoryArbiter SoftYield or
// ExclusiveLease callback with zero blocking I/O.
func (p *MemoryArbiterYieldPublisher) ObserveArbiterYield(strategy MemoryArbiterYieldStrategy, reason string) {
	if p == nil {
		return
	}
	normStrategy, normReason := normalizeYieldEntry(strategy, reason)
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		_, hadPrev := p.leases[arbiterObservedLeaseID]
		p.leases[arbiterObservedLeaseID] = activeYieldLeaseEntry{strategy: normStrategy, reason: normReason}
		p.observedEpoch++
		p.reconcileYieldStateLocked(hadPrev, "")
	}
}

// Flush waits until all transitions enqueued prior to Flush (or the coalesced
// latest state superseding them on overflow) have been delivered across both
// the atomic signal file queue and the loopback HTTP push queue.
func (p *MemoryArbiterYieldPublisher) Flush(ctx context.Context) error {
	if p == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	p.mu.Lock()
	abortErr := p.abortCtx.Err()
	waiter := &yieldFlushWaiter{
		file: initYieldSinkWaitLocked(&p.fileQ, p.stateDir != "", p.aborted, abortErr),
		http: initYieldSinkWaitLocked(&p.httpQ, p.pushURL != "" && p.httpClient != nil, p.aborted, abortErr),
	}
	if waiter.file.done() && waiter.http.done() {
		p.mu.Unlock()
		return errors.Join(waiter.file.err, waiter.http.err)
	}
	if p.flushWaiters == nil {
		p.flushWaiters = make(map[*yieldFlushWaiter]struct{})
	}
	p.flushWaiters[waiter] = struct{}{}
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.flushWaiters, waiter)
		p.mu.Unlock()
	}()
	for {
		p.mu.Lock()
		fileState, httpState, allDone := p.snapshotWaiterLocked(waiter)
		var waitCh chan struct{}
		if !fileState.done() {
			waitCh = p.fileQ.progressCh
		} else if !httpState.done() {
			waitCh = p.httpQ.progressCh
		}
		p.mu.Unlock()
		if allDone {
			return errors.Join(fileState.err, httpState.err)
		}
		select {
		case <-waitCh:
		case <-p.abortCtx.Done():
		case <-ctx.Done():
			p.mu.Lock()
			fState, hState, done := p.snapshotWaiterLocked(waiter)
			p.mu.Unlock()
			if done {
				return errors.Join(fState.err, hState.err)
			}
			return errors.Join(fState.err, hState.err, ctx.Err())
		}
	}
}

func (p *MemoryArbiterYieldPublisher) snapshotWaiterLocked(w *yieldFlushWaiter) (yieldSinkWait, yieldSinkWait, bool) {
	abortErr := p.abortCtx.Err()
	if !w.file.done() && (p.aborted || abortErr != nil || !p.fileQ.running) {
		w.file.err = resolveStoppedSinkErrLocked(&p.fileQ, p.aborted, abortErr)
	}
	if !w.http.done() && (p.aborted || abortErr != nil || !p.httpQ.running) {
		w.http.err = resolveStoppedSinkErrLocked(&p.httpQ, p.aborted, abortErr)
	}
	return w.file, w.http, w.file.done() && w.http.done()
}

func initYieldSinkWaitLocked(q *yieldQueue, enabled, aborted bool, abortErr error) yieldSinkWait {
	if !enabled || q.enqueuedTicket == 0 {
		return yieldSinkWait{satisfied: true}
	}
	target := q.enqueuedTicket
	if q.completedTicket >= target {
		return yieldSinkWait{target: target, satisfied: true}
	}
	if q.failedTicket >= target && q.enqueuedTicket == q.failedTicket && q.lastErr != nil {
		return yieldSinkWait{target: target, err: q.lastErr}
	}
	if aborted || abortErr != nil || !q.running {
		return yieldSinkWait{target: target, err: resolveStoppedSinkErrLocked(q, aborted, abortErr)}
	}
	return yieldSinkWait{target: target}
}

func resolveStoppedSinkErrLocked(q *yieldQueue, aborted bool, abortErr error) error {
	if !aborted && abortErr == nil && q.failedTicket > q.completedTicket && q.lastErr != nil {
		return q.lastErr
	}
	if abortErr == nil {
		abortErr = context.Canceled
	}
	sink := q.sinkName
	if sink == "" {
		sink = "yield"
	}
	closedErr := fmt.Errorf("memory-arbiter yield publisher aborted before %s sink flushed: %w", sink, abortErr)
	if q.failedTicket > q.completedTicket && q.lastErr != nil {
		return errors.Join(q.lastErr, closedErr)
	}
	return closedErr
}

func (p *MemoryArbiterYieldPublisher) abortPublisher() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.aborted {
		return
	}
	p.aborted = true
	p.abortCancel()
	for w := range p.flushWaiters {
		_, _, _ = p.snapshotWaiterLocked(w)
	}
	notifyYieldQueueProgressLocked(&p.fileQ)
	notifyYieldQueueProgressLocked(&p.httpQ)
}

func (p *MemoryArbiterYieldPublisher) waiterSink(w *yieldFlushWaiter, q *yieldQueue) *yieldSinkWait {
	if q == &p.fileQ {
		return &w.file
	}
	return &w.http
}

// Close stops background monitoring, emits a clean memory_arbiter_resume event
// if still yielded, and drains in-flight deliveries within ctx.
func (p *MemoryArbiterYieldPublisher) Close(ctx context.Context) error {
	if p == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		clear(p.leases)
		if p.effectiveYielded {
			p.effectiveYielded, p.effectiveStrategy = false, ""
			p.enqueueTransitionLocked(MemoryArbiterEventKindResume, false, 0, reasonClosed)
		}
		p.wakeMonitorLocked()
	}
	waitCh := p.workersDone
	p.mu.Unlock()
	if waitCh == nil {
		p.abortPublisher()
		return nil
	}
	select {
	case <-waitCh:
		p.abortPublisher()
		return nil
	case <-ctx.Done():
		p.abortPublisher()
		return ctx.Err()
	}
}

func (p *MemoryArbiterYieldPublisher) startWorkerLocked() {
	if p.activeWorkers == 0 {
		p.workersDone = make(chan struct{})
	}
	p.activeWorkers++
}

func (p *MemoryArbiterYieldPublisher) finishWorkerLocked() {
	p.activeWorkers--
	if p.activeWorkers == 0 && p.workersDone != nil {
		close(p.workersDone)
		p.workersDone = nil
	}
}

func (p *MemoryArbiterYieldPublisher) wakeMonitorLocked() {
	select {
	case p.monitorWakeCh <- struct{}{}:
	default:
	}
}

func (p *MemoryArbiterYieldPublisher) reconcileYieldStateLocked(forceRefresh bool, overrideReason string) {
	if len(p.leases) == 0 {
		if p.effectiveYielded {
			p.effectiveYielded, p.effectiveStrategy = false, ""
			p.enqueueTransitionLocked(MemoryArbiterEventKindResume, false, 0, sanitizeYieldReason(overrideReason, reasonLeasesReleased))
		}
		p.wakeMonitorLocked()
		return
	}
	desiredStrategy, desiredReason := p.computeEffectiveStrategyLocked()
	if forceRefresh && overrideReason != "" {
		desiredReason = overrideReason
	}
	upgraded := p.effectiveYielded && p.effectiveStrategy != MemoryArbiterStrategyExclusive && desiredStrategy == MemoryArbiterStrategyExclusive
	p.effectiveStrategy = desiredStrategy
	if !p.effectiveYielded || upgraded || forceRefresh {
		p.effectiveYielded = true
		p.enqueueTransitionLocked(MemoryArbiterEventKindYield, true, p.ttlMs, desiredReason)
	}
	_, hasObserved := p.leases[arbiterObservedLeaseID]
	if !p.closed && !p.monitorAlive && hasObserved && p.yieldActiveProbe != nil {
		p.monitorAlive = true
		p.startWorkerLocked()
		go p.runYieldMonitor()
	}
}

func (p *MemoryArbiterYieldPublisher) computeEffectiveStrategyLocked() (MemoryArbiterYieldStrategy, string) {
	bestStrategy, bestReason, bestID := MemoryArbiterStrategySoftYield, "", ^uint64(0)
	for id, entry := range p.leases {
		if entry.strategy == MemoryArbiterStrategyExclusive && bestStrategy != MemoryArbiterStrategyExclusive {
			bestStrategy, bestReason, bestID = MemoryArbiterStrategyExclusive, entry.reason, id
		} else if entry.strategy == bestStrategy && (bestReason == "" || id < bestID) {
			bestReason, bestID = entry.reason, id
		}
	}
	return bestStrategy, bestReason
}

func (p *MemoryArbiterYieldPublisher) enqueueTransitionLocked(kind string, yielded bool, ttlMs int64, reason string) {
	nowMs := max(min(max(p.now().UnixMilli(), int64(0)), maxJSSafeInteger), p.lastUpdatedAtMs)
	p.lastUpdatedAtMs = nowMs
	seq := min(p.nextEventSeq, maxJSSafeInteger)
	if p.nextEventSeq < maxJSSafeInteger {
		p.nextEventSeq++
	}
	ev := MemoryArbiterYieldEvent{
		Kind: kind, MemoryArbiterYielded: yielded, Generation: p.generation,
		EventSeq: seq, UpdatedAtMs: nowMs, TTLMs: ttlMs, Reason: reason,
	}
	if p.stateDir != "" {
		writeFn := p.writeSignalFile
		if writeFn == nil {
			writeFn = atomicWriteYieldSignalFileContext
		}
		p.enqueueQueueLocked(&p.fileQ, ev, func(b []byte) error {
			return writeFn(p.abortCtx, p.stateDir, append(bytes.Clone(b), '\n'))
		})
	}
	if p.pushURL != "" && p.httpClient != nil {
		p.enqueueQueueLocked(&p.httpQ, ev, p.postYieldEventHTTP)
	}
}

func notifyYieldQueueProgressLocked(q *yieldQueue) {
	if q.progressCh != nil {
		close(q.progressCh)
	}
	q.progressCh = make(chan struct{})
}

func (p *MemoryArbiterYieldPublisher) enqueueQueueLocked(q *yieldQueue, ev MemoryArbiterYieldEvent, deliver func([]byte) error) {
	q.enqueuedTicket++
	q.enqueuedYield = ev.MemoryArbiterYielded
	item := queuedYieldEvent{ticket: q.enqueuedTicket, event: ev}
	if q.coalescing || len(q.events) >= maxQueuedEvents {
		droppedFrom := item.ticket
		if len(q.events) > 0 {
			droppedFrom = q.events[0].ticket
			q.events[0] = item
			q.events = q.events[:1]
		} else {
			q.events = append(q.events, item)
		}
		q.coalescing = true
		for w := range p.flushWaiters {
			if s := p.waiterSink(w, q); !s.done() && s.target >= droppedFrom && s.target < item.ticket {
				s.target, s.dropped = item.ticket, true
			}
		}
	} else {
		q.events = append(q.events, item)
	}
	if q.progressCh == nil {
		q.progressCh = make(chan struct{})
	}
	if !q.running {
		q.running = true
		p.startWorkerLocked()
		go p.runQueue(q, deliver)
	}
}

func (p *MemoryArbiterYieldPublisher) stopQueueLocked(q *yieldQueue) {
	q.events, q.running, q.coalescing = nil, false, false
	if !p.aborted && p.abortCtx.Err() == nil && q.failedTicket > q.completedTicket && q.lastErr != nil {
		for w := range p.flushWaiters {
			if s := p.waiterSink(w, q); !s.done() && q.failedTicket >= s.target {
				s.err = q.lastErr
			}
		}
	}
	notifyYieldQueueProgressLocked(q)
	p.finishWorkerLocked()
}

func (p *MemoryArbiterYieldPublisher) completeQueueDeliveryLocked(q *yieldQueue, item queuedYieldEvent, deliveryErr error) {
	if deliveryErr == nil {
		if item.ticket > q.completedTicket {
			q.completedTicket, q.completedYield = item.ticket, item.event.MemoryArbiterYielded
			if q.completedTicket >= q.failedTicket {
				q.failedTicket, q.lastErr = 0, nil
			}
		}
		for w := range p.flushWaiters {
			if s := p.waiterSink(w, q); !s.done() && q.completedTicket >= s.target {
				if s.dropped && q.completedYield && !q.enqueuedYield && q.completedTicket < q.enqueuedTicket {
					s.target = q.enqueuedTicket
				} else {
					s.satisfied = true
				}
			}
		}
		notifyYieldQueueProgressLocked(q)
		return
	}
	sink := q.sinkName
	if sink == "" {
		sink = "yield"
	}
	wrappedErr := fmt.Errorf("memory-arbiter %s sink failed delivering %s (eventSeq=%d): %w",
		sink, item.event.Kind, item.event.EventSeq, deliveryErr)
	if item.ticket > q.completedTicket && item.ticket >= q.failedTicket {
		q.failedTicket, q.lastErr = item.ticket, wrappedErr
	}
	for w := range p.flushWaiters {
		if s := p.waiterSink(w, q); !s.done() && item.ticket >= s.target {
			s.err = wrappedErr
		}
	}
	notifyYieldQueueProgressLocked(q)
}

func (p *MemoryArbiterYieldPublisher) runQueue(q *yieldQueue, deliver func([]byte) error) {
	exitedCleanly := false
	defer func() {
		if !exitedCleanly {
			p.mu.Lock()
			p.stopQueueLocked(q)
			p.mu.Unlock()
		}
	}()
	for {
		p.mu.Lock()
		if len(q.events) == 0 || p.aborted || p.abortCtx.Err() != nil {
			p.stopQueueLocked(q)
			exitedCleanly = true
			p.mu.Unlock()
			return
		}
		item := q.events[0]
		copy(q.events, q.events[1:])
		q.events = q.events[:len(q.events)-1]
		q.coalescing = false
		p.mu.Unlock()
		if p.abortCtx.Err() != nil {
			continue
		}
		encoded, err := json.Marshal(item.event)
		if err == nil {
			err = deliver(encoded)
		}
		if p.abortCtx.Err() == nil {
			p.mu.Lock()
			if !p.aborted && p.abortCtx.Err() == nil {
				p.completeQueueDeliveryLocked(q, item, err)
			}
			p.mu.Unlock()
		}
	}
}

func (p *MemoryArbiterYieldPublisher) stopMonitorLocked(exitedCleanly *bool) {
	p.monitorAlive, *exitedCleanly = false, true
	p.finishWorkerLocked()
}

func (p *MemoryArbiterYieldPublisher) runYieldMonitor() {
	exitedCleanly := false
	defer func() {
		if !exitedCleanly {
			p.mu.Lock()
			_, hasObserved := p.leases[arbiterObservedLeaseID]
			if !p.closed && hasObserved && p.yieldActiveProbe != nil && p.abortCtx.Err() == nil {
				go p.runYieldMonitor()
			} else {
				p.monitorAlive = false
				p.finishWorkerLocked()
			}
			p.mu.Unlock()
		}
	}()
	ticker := time.NewTicker(p.monitorInterval)
	defer ticker.Stop()
	for {
		p.mu.Lock()
		_, hasObserved := p.leases[arbiterObservedLeaseID]
		if p.closed || !hasObserved || p.yieldActiveProbe == nil || p.abortCtx.Err() != nil {
			p.stopMonitorLocked(&exitedCleanly)
			p.mu.Unlock()
			return
		}
		epoch := p.observedEpoch
		p.mu.Unlock()
		if !p.yieldActiveProbe() {
			p.mu.Lock()
			if _, ok := p.leases[arbiterObservedLeaseID]; !p.closed && ok && p.yieldActiveProbe != nil && p.abortCtx.Err() == nil {
				if p.observedEpoch != epoch {
					p.mu.Unlock()
					continue
				}
				delete(p.leases, arbiterObservedLeaseID)
				p.reconcileYieldStateLocked(false, reasonLeasesReleased)
			}
			p.stopMonitorLocked(&exitedCleanly)
			p.mu.Unlock()
			return
		}
		select {
		case <-ticker.C:
		case <-p.monitorWakeCh:
		case <-p.abortCtx.Done():
			p.mu.Lock()
			p.stopMonitorLocked(&exitedCleanly)
			p.mu.Unlock()
			return
		}
	}
}

func (p *MemoryArbiterYieldPublisher) postYieldEventHTTP(encoded []byte) error {
	reqCtx, cancel := context.WithTimeout(p.abortCtx, p.httpClient.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, p.pushURL, bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if p.bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+p.bearerToken)
	}
	resp, err := p.httpClient.Do(req)
	if err != nil {
		return err
	}
	if _, upgraded := resp.Body.(io.ReadWriteCloser); upgraded || resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		if resp.Body != nil {
			_ = resp.Body.Close()
		}
		if resp.StatusCode >= http.StatusMultipleChoices && resp.StatusCode < http.StatusBadRequest {
			return fmt.Errorf("%w: redirect status %d refused", ErrYieldPushHTTPStatus, resp.StatusCode)
		}
		return fmt.Errorf("%w: status %d", ErrYieldPushHTTPStatus, resp.StatusCode)
	}
	if resp.Body != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}
	return nil
}

func newLoopbackYieldHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy: nil, DisableKeepAlives: true, ResponseHeaderTimeout: timeout,
			DialContext: dialDirectLoopbackWithTimeout(min(timeout, 250*time.Millisecond)),
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func clampPositive[T ~int64](v, def, lo, hi T) T {
	if v <= 0 {
		return def
	}
	return min(max(v, lo), hi)
}

func nextMemoryArbiterGeneration(now time.Time) int64 {
	base := max(now.UnixMilli(), int64(1))
	for {
		prev := processYieldGenerationSeq.Load()
		next := min(max(base, prev+1), maxJSSafeInteger)
		if processYieldGenerationSeq.CompareAndSwap(prev, next) {
			return next
		}
	}
}

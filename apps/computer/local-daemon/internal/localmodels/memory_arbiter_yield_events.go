package localmodels

import (
	"bytes"
	"context"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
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

type yieldQueue struct {
	events []MemoryArbiterYieldEvent
	done   chan struct{}
}

// MemoryArbiterYieldPublisher delivers non-blocking, strictly ordered Seam 4B
// MemoryArbiter yield and resume events via an atomic signal file and optional
// loopback-only HTTP push.
type MemoryArbiterYieldPublisher struct {
	stateDir, pushURL, bearerToken         string
	ttlMs, generation                      int64
	monitorInterval                        time.Duration
	yieldActiveProbe                       func() bool
	now                                    func() time.Time
	httpClient                             *http.Client
	abortCtx                               context.Context
	abortCancel                            context.CancelFunc
	mu                                     sync.Mutex
	closed, effectiveYielded, monitorAlive bool
	leaseIDSeq, observedEpoch              uint64
	leases                                 map[uint64]activeYieldLeaseEntry
	effectiveStrategy                      MemoryArbiterYieldStrategy
	nextEventSeq, lastUpdatedAtMs          int64
	fileQ, httpQ                           yieldQueue
	monitorWakeCh                          chan struct{}
	wg                                     sync.WaitGroup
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
		yieldActiveProbe: cfg.YieldActiveProbe, now: nowFn, httpClient: client,
		abortCtx: abortCtx, abortCancel: abortCancel,
		leases: make(map[uint64]activeYieldLeaseEntry), nextEventSeq: 1, monitorWakeCh: make(chan struct{}, 1),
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

func resolveMemoryArbiterSignalDir(computerStateDir string, lookup func(string) string) string {
	if lookup != nil {
		for _, k := range []string{"LINGER_OMLX_DESCRIPTOR_FILE", "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE", "OMLX_RUNTIME_DESCRIPTOR_FILE"} {
			if d := strings.TrimSpace(lookup(k)); d != "" && !hasYieldASCIIControl(d) {
				return filepath.Dir(filepath.Clean(d))
			}
		}
		if d := strings.TrimSpace(lookup("LOCALMODELS_STATE_DIR")); d != "" && !hasYieldASCIIControl(d) {
			return filepath.Clean(d)
		}
	}
	comp := strings.TrimSpace(computerStateDir)
	if comp == "" && lookup != nil {
		comp = strings.TrimSpace(lookup("LINGER_COMPUTER_STATE_DIR"))
	}
	if comp != "" && !hasYieldASCIIControl(comp) {
		return filepath.Join(filepath.Clean(comp), "local-models")
	}
	return ""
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
		p.reconcileYieldStateLocked(hadPrev && strings.TrimSpace(reason) != "", "")
	}
}

// Flush waits until all transitions enqueued prior to Flush have been delivered.
func (p *MemoryArbiterYieldPublisher) Flush(ctx context.Context) error {
	if p == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		p.mu.Lock()
		done := p.fileQ.done
		if done == nil {
			done = p.httpQ.done
		}
		p.mu.Unlock()
		if done == nil {
			return nil
		}
		select {
		case <-done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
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
	p.mu.Unlock()
	done := make(chan struct{})
	go func() { p.wg.Wait(); close(done) }()
	select {
	case <-done:
		p.abortCancel()
		return nil
	case <-ctx.Done():
		p.abortCancel()
		<-done
		return ctx.Err()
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
	if !p.effectiveYielded || upgraded || forceRefresh {
		p.effectiveYielded, p.effectiveStrategy = true, desiredStrategy
		p.enqueueTransitionLocked(MemoryArbiterEventKindYield, true, p.ttlMs, desiredReason)
	}
	_, hasObserved := p.leases[arbiterObservedLeaseID]
	if !p.closed && !p.monitorAlive && hasObserved && p.yieldActiveProbe != nil {
		p.monitorAlive = true
		p.wg.Add(1)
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
		p.enqueueQueueLocked(&p.fileQ, ev, func(b []byte) { _ = atomicWriteYieldSignalFile(p.stateDir, append(bytes.Clone(b), '\n')) })
	}
	if p.pushURL != "" && p.httpClient != nil {
		p.enqueueQueueLocked(&p.httpQ, ev, p.postYieldEventHTTP)
	}
}

func (p *MemoryArbiterYieldPublisher) enqueueQueueLocked(q *yieldQueue, ev MemoryArbiterYieldEvent, deliver func([]byte)) {
	if len(q.events) >= maxQueuedEvents {
		copy(q.events, q.events[len(q.events)-(maxQueuedEvents-1):])
		q.events = q.events[:maxQueuedEvents-1]
	}
	q.events = append(q.events, ev)
	if q.done == nil {
		done := make(chan struct{})
		q.done = done
		p.wg.Add(1)
		go p.runQueue(q, done, deliver)
	}
}

func (p *MemoryArbiterYieldPublisher) runQueue(q *yieldQueue, done chan struct{}, deliver func([]byte)) {
	defer p.wg.Done()
	for {
		p.mu.Lock()
		if len(q.events) == 0 || p.abortCtx.Err() != nil {
			q.events, q.done = nil, nil
			close(done)
			p.mu.Unlock()
			return
		}
		ev := q.events[0]
		q.events = q.events[1:]
		p.mu.Unlock()
		if encoded, err := json.Marshal(ev); err == nil && p.abortCtx.Err() == nil {
			deliver(encoded)
		}
	}
}

func (p *MemoryArbiterYieldPublisher) runYieldMonitor() {
	defer p.wg.Done()
	defer func() {
		p.mu.Lock()
		p.monitorAlive = false
		p.mu.Unlock()
	}()
	ticker := time.NewTicker(p.monitorInterval)
	defer ticker.Stop()
	for {
		p.mu.Lock()
		_, hasObserved := p.leases[arbiterObservedLeaseID]
		if p.closed || !hasObserved || p.yieldActiveProbe == nil {
			p.mu.Unlock()
			return
		}
		epoch := p.observedEpoch
		p.mu.Unlock()
		if !p.yieldActiveProbe() {
			p.mu.Lock()
			if _, ok := p.leases[arbiterObservedLeaseID]; !p.closed && ok && p.observedEpoch == epoch {
				delete(p.leases, arbiterObservedLeaseID)
				p.reconcileYieldStateLocked(false, reasonLeasesReleased)
			}
			p.mu.Unlock()
			return
		}
		select {
		case <-ticker.C:
		case <-p.monitorWakeCh:
		case <-p.abortCtx.Done():
			return
		}
	}
}

func (p *MemoryArbiterYieldPublisher) postYieldEventHTTP(encoded []byte) {
	reqCtx, cancel := context.WithTimeout(p.abortCtx, p.httpClient.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, p.pushURL, bytes.NewReader(encoded))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if p.bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+p.bearerToken)
	}
	resp, err := p.httpClient.Do(req)
	if err != nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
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

func atomicWriteYieldSignalFile(stateDir string, payload []byte) error {
	cleanDir, err := ensureNonSymlinkYieldDir(stateDir)
	if err != nil {
		return err
	}
	targetPath := filepath.Join(cleanDir, MemoryArbiterSignalFilename)
	if err := checkNonSymlinkSignalTarget(targetPath); err != nil {
		return err
	}
	var nonce [12]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpPath := filepath.Join(cleanDir, "."+MemoryArbiterSignalFilename+".tmp-"+hex.EncodeToString(nonce[:]))
	f, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	published := false
	defer func() {
		if !published {
			_ = os.Remove(tmpPath)
		}
	}()
	if runtime.GOOS != "windows" {
		if chmodErr := f.Chmod(0o600); chmodErr != nil {
			_ = f.Close()
			return chmodErr
		}
	}
	_, writeErr := f.Write(payload)
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	if info, err := os.Lstat(cleanDir); err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return ErrSymlinkedYieldSignalPath
	}
	if err := checkNonSymlinkSignalTarget(targetPath); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return err
	}
	published = true
	return nil
}

func ensureNonSymlinkYieldDir(rawDir string) (string, error) {
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" || hasYieldASCIIControl(trimmed) {
		return "", ErrSymlinkedYieldSignalPath
	}
	cleanDir := filepath.Clean(trimmed)
	var missing []string
	for cur := cleanDir; ; {
		info, err := os.Lstat(cur)
		if err == nil {
			isDarwinRoot := runtime.GOOS == "darwin" && cur != cleanDir && (cur == "/tmp" || cur == "/var")
			if !isDarwinRoot && (info.Mode()&os.ModeSymlink != 0 || !info.IsDir()) {
				return "", ErrSymlinkedYieldSignalPath
			}
			break
		}
		if !os.IsNotExist(err) {
			return "", err
		}
		missing = append(missing, cur)
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		cur = parent
	}
	for i := len(missing) - 1; i >= 0; i-- {
		if err := os.Mkdir(missing[i], 0o700); err != nil && !os.IsExist(err) {
			return "", err
		}
		if info, err := os.Lstat(missing[i]); err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", ErrSymlinkedYieldSignalPath
		}
	}
	return cleanDir, nil
}

func checkNonSymlinkSignalTarget(targetPath string) error {
	info, err := os.Lstat(targetPath)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if err == nil && (info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular()) {
		return ErrSymlinkedYieldSignalPath
	}
	return nil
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

func normalizeYieldEntry(strategy MemoryArbiterYieldStrategy, reason string) (MemoryArbiterYieldStrategy, string) {
	if s := strings.TrimSpace(string(strategy)); strings.EqualFold(s, string(MemoryArbiterStrategyExclusive)) || strings.EqualFold(s, "exclusive") {
		return MemoryArbiterStrategyExclusive, sanitizeYieldReason(reason, reasonExclusiveLease)
	}
	return MemoryArbiterStrategySoftYield, sanitizeYieldReason(reason, reasonSoftYield)
}

func sanitizeYieldReason(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxYieldReasonLength ||
		trimmed == "__proto__" || trimmed == "constructor" || trimmed == "prototype" ||
		!isPrintableASCII(trimmed) {
		return fallback
	}
	return trimmed
}

func hasYieldASCIIControl(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0
}

func isPrintableASCII(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return r < 0x20 || r >= 0x7f }) < 0
}

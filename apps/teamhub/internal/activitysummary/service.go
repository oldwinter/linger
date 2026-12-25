// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package activitysummary

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"
)

const (
	// MaxRequestItems caps how many activity groups a single batch request may inspect.
	MaxRequestItems = 100
	// MaxPerBatch caps how many cache misses one batch request may enqueue.
	MaxPerBatch = 12
	// DefaultConcurrency bounds simultaneous background summary model calls.
	DefaultConcurrency = 2
	// MaxQueueSize bounds queued generation jobs so bursts never cause OOM.
	MaxQueueSize = 64
	// DefaultGenerateTimeout bounds one background summary model call.
	DefaultGenerateTimeout = 25 * time.Second
	// DefaultFailCooldown prevents hot-looping a failing segment key.
	DefaultFailCooldown = 10 * time.Minute
	// MaxFailedEntries bounds the in-memory cooldown map size.
	MaxFailedEntries = 1024
	// DefaultBreakerThreshold opens the circuit breaker after this many
	// consecutive provider failures.
	DefaultBreakerThreshold = 3
	// DefaultBreakerPause pauses background generation while the breaker is open.
	DefaultBreakerPause = 5 * time.Minute
)

var (
	// ErrAirgapBlocked indicates Air-Gapped or enterprise cloud-block policy
	// refused outbound generation when no loaded local model is available.
	ErrAirgapBlocked = errors.New("activity group summary blocked by airgap policy")
	// ErrInvalidOutput indicates the model produced empty, malformed, or generic
	// filler text; it enters per-key cooldown without tripping the provider breaker.
	ErrInvalidOutput = errors.New("activity group summary output invalid or generic")
)

// Summary is one cleaned bilingual one-line summary for a collapsed group.
type Summary struct {
	Zh    string
	En    string
	Model string
}

// NonEmpty reports whether at least one localized summary string is present.
func (s Summary) NonEmpty() bool {
	return strings.TrimSpace(s.Zh) != "" || strings.TrimSpace(s.En) != ""
}

// StoredSummary is one row persisted to activity_group_summaries.
type StoredSummary struct {
	TenantID       string
	RoomID         string
	SegmentKey     string
	EntrySignature string
	Summary        Summary
}

// BatchItem describes one collapsed activity group in a batch lookup.
type BatchItem struct {
	SegmentKey     string
	EntrySignature string
	Entries        []Entry
}

// BatchInput is the authorized Room-scoped batch request.
type BatchInput struct {
	TenantID     string
	RoomID       string
	OwnerActorID string
	ReadOnly     bool
	Items        []BatchItem
}

// BatchOutput returns immediate cache hits and segment keys queued or running.
type BatchOutput struct {
	Summaries map[string]Summary
	Pending   []string
}

// LocalPlacement identifies an owner's active Computer and Another Me Agent
// that currently have a loaded local Pi model available for Air-Gapped mode.
type LocalPlacement struct {
	ComputerID string
	AgentID    string
}

// GenerateRequest carries one minimal-disclosure summary prompt to Node Services.
type GenerateRequest struct {
	TenantID     string
	OwnerActorID string
	RoomID       string
	ComputerID   string
	AgentID      string
	SegmentKey   string
	Instructions string
	Prompt       string
	LocalOnly    bool
	Timeout      time.Duration
}

// Store persists cached summaries and notifies Room subscribers on write.
type Store interface {
	GetByKeys(ctx context.Context, tenantID, roomID string, keys []string) (map[string]Summary, error)
	GetByKey(ctx context.Context, tenantID, roomID, segmentKey string) (Summary, bool, error)
	UpsertAndNotify(ctx context.Context, row StoredSummary) error
}

// Generator executes one background summary prompt against the auxiliary model.
type Generator interface {
	Generate(ctx context.Context, req GenerateRequest) (Summary, error)
}

// Options configures a Service; zero fields use safe production defaults.
type Options struct {
	Store                  Store
	Generator              Generator
	Logger                 *slog.Logger
	AirgapEnabled          func() bool
	EnterpriseCloudBlocked func(ctx context.Context, tenantID string) bool
	HasLoadedLocalModel    func(ctx context.Context, tenantID, ownerActorID string) bool
	ResolveLocalPlacement  func(ctx context.Context, tenantID, ownerActorID string) (LocalPlacement, bool)
	Now                    func() time.Time
	Concurrency            int
	MaxQueueSize           int
	MaxPerBatch            int
	GenerateTimeout        time.Duration
	FailCooldown           time.Duration
	BreakerThreshold       int
	BreakerPause           time.Duration
}

type summaryJob struct {
	cacheKey       string
	tenantID       string
	roomID         string
	ownerActorID   string
	segmentKey     string
	entrySignature string
	entries        []Entry
	localOnly      bool
}

// Service serves cached activity group summaries immediately and generates
// misses asynchronously with bounded concurrency, per-key cooldown, and a
// provider circuit breaker.
type Service struct {
	store                  Store
	generator              Generator
	logger                 *slog.Logger
	airgapEnabled          func() bool
	enterpriseCloudBlocked func(ctx context.Context, tenantID string) bool
	hasLoadedLocalModel    func(ctx context.Context, tenantID, ownerActorID string) bool
	resolveLocalPlacement  func(ctx context.Context, tenantID, ownerActorID string) (LocalPlacement, bool)
	now                    func() time.Time

	concurrency      int
	maxQueueSize     int
	maxPerBatch      int
	generateTimeout  time.Duration
	failCooldown     time.Duration
	breakerThreshold int
	breakerPause     time.Duration

	workerCtx    context.Context
	cancelWorker context.CancelFunc
	notifyCh     chan struct{}
	wg           sync.WaitGroup

	mu                  sync.Mutex
	closed              bool
	workersStarted      bool
	queue               []summaryJob
	queued              map[string]struct{}
	inflight            map[string]struct{}
	failedUntil         map[string]time.Time
	consecutiveFailures int
	breakerUntil        time.Time
}

// New constructs a Service without spawning background goroutines; workers
// start lazily on the first enqueued job and stop cleanly on Close.
func New(opts Options) *Service {
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	concurrency := opts.Concurrency
	if concurrency < 1 {
		concurrency = DefaultConcurrency
	}
	maxQueue := opts.MaxQueueSize
	if maxQueue < 1 {
		maxQueue = MaxQueueSize
	}
	maxPerBatch := opts.MaxPerBatch
	if maxPerBatch < 1 {
		maxPerBatch = MaxPerBatch
	}
	timeout := opts.GenerateTimeout
	if timeout <= 0 {
		timeout = DefaultGenerateTimeout
	}
	cooldown := opts.FailCooldown
	if cooldown <= 0 {
		cooldown = DefaultFailCooldown
	}
	threshold := opts.BreakerThreshold
	if threshold < 1 {
		threshold = DefaultBreakerThreshold
	}
	pause := opts.BreakerPause
	if pause <= 0 {
		pause = DefaultBreakerPause
	}
	workerCtx, cancelWorker := context.WithCancel(context.Background())
	return &Service{
		store:                  opts.Store,
		generator:              opts.Generator,
		logger:                 logger,
		airgapEnabled:          opts.AirgapEnabled,
		enterpriseCloudBlocked: opts.EnterpriseCloudBlocked,
		hasLoadedLocalModel:    opts.HasLoadedLocalModel,
		resolveLocalPlacement:  opts.ResolveLocalPlacement,
		now:                    nowFn,
		concurrency:            concurrency,
		maxQueueSize:           maxQueue,
		maxPerBatch:            maxPerBatch,
		generateTimeout:        timeout,
		failCooldown:           cooldown,
		breakerThreshold:       threshold,
		breakerPause:           pause,
		workerCtx:              workerCtx,
		cancelWorker:           cancelWorker,
		notifyCh:               make(chan struct{}, 1),
		queued:                 make(map[string]struct{}),
		inflight:               make(map[string]struct{}),
		failedUntil:            make(map[string]time.Time),
	}
}

// Close cancels active generation jobs, drops queued work, and waits for all
// worker goroutines to exit.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.queue = nil
	clear(s.queued)
	s.mu.Unlock()
	s.cancelWorker()
	s.signalWorkers()
	s.wg.Wait()
}

// Batch returns persisted summaries immediately and queues cache misses from
// tail to head (newest activity groups first) without blocking on model I/O.
func (s *Service) Batch(ctx context.Context, input BatchInput) (BatchOutput, error) {
	out := BatchOutput{
		Summaries: make(map[string]Summary),
		Pending:   make([]string, 0),
	}
	if s == nil || s.store == nil || strings.TrimSpace(input.TenantID) == "" || strings.TrimSpace(input.RoomID) == "" {
		return out, nil
	}
	items := deduplicateItems(input.Items, MaxRequestItems)
	if len(items) == 0 {
		return out, nil
	}

	keys := make([]string, 0, len(items))
	for _, item := range items {
		keys = append(keys, item.SegmentKey)
	}
	cached, err := s.store.GetByKeys(ctx, input.TenantID, input.RoomID, keys)
	if err != nil {
		return out, err
	}
	for k, v := range cached {
		if v.NonEmpty() {
			out.Summaries[k] = v
		}
	}

	var missed []BatchItem
	for _, item := range items {
		if _, hit := out.Summaries[item.SegmentKey]; hit {
			continue
		}
		missed = append(missed, item)
	}
	if len(missed) == 0 {
		return out, nil
	}

	localOnly := s.isLocalOnly(ctx, input.TenantID)
	canGenerate := !input.ReadOnly && s.generator != nil
	if canGenerate && localOnly {
		if _, ok := s.resolveAvailableLocal(ctx, input.TenantID, input.OwnerActorID); !ok {
			// Air-Gapped / enterprise cloud-blocked mode with no loaded local model:
			// silently return cache hits with empty pending and zero outbound work.
			canGenerate = false
		}
	}

	now := s.now()
	pendingSet := make(map[string]struct{})
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return out, nil
	}

	// Report keys already inflight or queued as pending even on read_only polls.
	for _, item := range missed {
		ck := scopedKey(input.TenantID, input.RoomID, item.SegmentKey)
		if _, ok := s.inflight[ck]; ok {
			pendingSet[item.SegmentKey] = struct{}{}
			continue
		}
		if _, ok := s.queued[ck]; ok {
			pendingSet[item.SegmentKey] = struct{}{}
		}
	}

	if canGenerate && now.After(s.breakerUntil) && !now.Equal(s.breakerUntil) || (canGenerate && s.breakerUntil.IsZero()) {
		enqueued := 0
		// Tail-first enqueue prioritizes the latest collapsed groups at the
		// bottom of the Room viewport.
		for i := len(missed) - 1; i >= 0 && enqueued < s.maxPerBatch; i-- {
			item := missed[i]
			if len(item.Entries) == 0 {
				continue
			}
			ck := scopedKey(input.TenantID, input.RoomID, item.SegmentKey)
			if _, ok := s.inflight[ck]; ok {
				pendingSet[item.SegmentKey] = struct{}{}
				continue
			}
			if _, ok := s.queued[ck]; ok {
				pendingSet[item.SegmentKey] = struct{}{}
				continue
			}
			if until, failed := s.failedUntil[ck]; failed {
				if now.Before(until) {
					continue
				}
				delete(s.failedUntil, ck)
			}
			s.enqueueLocked(summaryJob{
				cacheKey:       ck,
				tenantID:       input.TenantID,
				roomID:         input.RoomID,
				ownerActorID:   input.OwnerActorID,
				segmentKey:     item.SegmentKey,
				entrySignature: item.EntrySignature,
				entries:        cloneEntries(item.Entries),
				localOnly:      localOnly,
			})
			pendingSet[item.SegmentKey] = struct{}{}
			enqueued++
		}
		if enqueued > 0 {
			s.ensureWorkersLocked()
			s.signalWorkers()
		}
	}

	for _, item := range missed {
		if _, ok := pendingSet[item.SegmentKey]; ok {
			out.Pending = append(out.Pending, item.SegmentKey)
		}
	}
	return out, nil
}

func (s *Service) isLocalOnly(ctx context.Context, tenantID string) bool {
	if s.airgapEnabled != nil && s.airgapEnabled() {
		return true
	}
	if s.enterpriseCloudBlocked != nil && s.enterpriseCloudBlocked(ctx, tenantID) {
		return true
	}
	return false
}

func (s *Service) resolveAvailableLocal(ctx context.Context, tenantID, ownerActorID string) (LocalPlacement, bool) {
	if s.resolveLocalPlacement != nil {
		return s.resolveLocalPlacement(ctx, tenantID, ownerActorID)
	}
	if s.hasLoadedLocalModel != nil {
		return LocalPlacement{}, s.hasLoadedLocalModel(ctx, tenantID, ownerActorID)
	}
	return LocalPlacement{}, true
}

func (s *Service) enqueueLocked(job summaryJob) {
	if len(s.queue) >= s.maxQueueSize {
		dropped := s.queue[0]
		s.queue = s.queue[1:]
		delete(s.queued, dropped.cacheKey)
	}
	s.queue = append(s.queue, job)
	s.queued[job.cacheKey] = struct{}{}
}

func (s *Service) ensureWorkersLocked() {
	if s.workersStarted || s.closed {
		return
	}
	s.workersStarted = true
	for range s.concurrency {
		s.wg.Add(1)
		go s.workerLoop()
	}
}

func (s *Service) signalWorkers() {
	select {
	case s.notifyCh <- struct{}{}:
	default:
	}
}

func (s *Service) workerLoop() {
	defer s.wg.Done()
	for {
		job, ok := s.popJob()
		if ok {
			s.runJob(job)
			continue
		}
		select {
		case <-s.workerCtx.Done():
			return
		case <-s.notifyCh:
		}
	}
}

func (s *Service) popJob() (summaryJob, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(s.queue) == 0 {
		return summaryJob{}, false
	}
	job := s.queue[0]
	s.queue = s.queue[1:]
	delete(s.queued, job.cacheKey)
	s.inflight[job.cacheKey] = struct{}{}
	return job, true
}

func (s *Service) runJob(job summaryJob) {
	defer func() {
		s.mu.Lock()
		delete(s.inflight, job.cacheKey)
		hasMore := len(s.queue) > 0 && !s.closed
		s.mu.Unlock()
		if hasMore {
			s.signalWorkers()
		}
	}()

	if s.workerCtx.Err() != nil {
		return
	}

	// Double-check DB before spending a model invocation.
	if existing, found, err := s.store.GetByKey(s.workerCtx, job.tenantID, job.roomID, job.segmentKey); err == nil && found && existing.NonEmpty() {
		return
	}

	now := s.now()
	s.mu.Lock()
	breakerOpen := !s.breakerUntil.IsZero() && now.Before(s.breakerUntil)
	s.mu.Unlock()
	if breakerOpen {
		return
	}

	localOnly := job.localOnly || s.isLocalOnly(s.workerCtx, job.tenantID)
	var placement LocalPlacement
	if localOnly {
		resolved, ok := s.resolveAvailableLocal(s.workerCtx, job.tenantID, job.ownerActorID)
		if !ok {
			s.recordKeyCooldown(job.cacheKey)
			return
		}
		placement = resolved
	}

	instructions, prompt := BuildPrompt(job.entries)
	if prompt == "" {
		s.recordKeyCooldown(job.cacheKey)
		return
	}

	genCtx, cancel := context.WithTimeout(s.workerCtx, s.generateTimeout)
	defer cancel()
	rawSummary, err := s.generator.Generate(genCtx, GenerateRequest{
		TenantID:     job.tenantID,
		OwnerActorID: job.ownerActorID,
		RoomID:       job.roomID,
		ComputerID:   placement.ComputerID,
		AgentID:      placement.AgentID,
		SegmentKey:   job.segmentKey,
		Instructions: instructions,
		Prompt:       prompt,
		LocalOnly:    localOnly,
		Timeout:      s.generateTimeout,
	})
	if err != nil {
		if s.workerCtx.Err() != nil {
			return
		}
		s.recordKeyCooldown(job.cacheKey)
		if errors.Is(err, ErrAirgapBlocked) || errors.Is(err, ErrInvalidOutput) {
			s.logger.Debug("activitysummary.skipped",
				"room_id", job.roomID,
				"segment_key", job.segmentKey,
				"reason", err.Error(),
			)
			return
		}
		tripped := s.recordProviderFailure()
		s.logger.Warn("activitysummary.generate_failed",
			"room_id", job.roomID,
			"segment_key", job.segmentKey,
			"breaker_tripped", tripped,
			"error", err,
		)
		return
	}

	cleaned := Summary{
		Zh:    CleanSummary(rawSummary.Zh),
		En:    CleanSummary(rawSummary.En),
		Model: truncateRunes(stripControlAndFormat(rawSummary.Model), 120),
	}
	if !cleaned.NonEmpty() {
		// Invalid or generic output enters per-key cooldown without tripping
		// the global provider circuit breaker.
		s.recordKeyCooldown(job.cacheKey)
		return
	}

	s.resetProviderFailures()
	sig := strings.TrimSpace(job.entrySignature)
	if sig == "" {
		sig = EntrySignature(job.entries)
	}
	if err := s.store.UpsertAndNotify(s.workerCtx, StoredSummary{
		TenantID:       job.tenantID,
		RoomID:         job.roomID,
		SegmentKey:     job.segmentKey,
		EntrySignature: sig,
		Summary:        cleaned,
	}); err != nil && s.workerCtx.Err() == nil {
		s.logger.Warn("activitysummary.persist_failed",
			"room_id", job.roomID,
			"segment_key", job.segmentKey,
			"error", err,
		)
	}
}

func (s *Service) recordKeyCooldown(cacheKey string) {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.failedUntil) >= MaxFailedEntries {
		for k, exp := range s.failedUntil {
			if !now.Before(exp) {
				delete(s.failedUntil, k)
			}
		}
		if len(s.failedUntil) >= MaxFailedEntries {
			clear(s.failedUntil)
		}
	}
	s.failedUntil[cacheKey] = now.Add(s.failCooldown)
}

func (s *Service) recordProviderFailure() bool {
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.consecutiveFailures++
	if s.consecutiveFailures >= s.breakerThreshold {
		s.consecutiveFailures = 0
		s.breakerUntil = now.Add(s.breakerPause)
		return true
	}
	return false
}

func (s *Service) resetProviderFailures() {
	s.mu.Lock()
	s.consecutiveFailures = 0
	s.mu.Unlock()
}

func scopedKey(tenantID, roomID, segmentKey string) string {
	return tenantID + "\x00" + roomID + "\x00" + segmentKey
}

func deduplicateItems(raw []BatchItem, maxItems int) []BatchItem {
	if len(raw) == 0 {
		return nil
	}
	limit := min(len(raw), maxItems)
	out := make([]BatchItem, 0, limit)
	seen := make(map[string]struct{}, limit)
	for _, item := range raw {
		if len(out) >= maxItems {
			break
		}
		key := trimSegmentWhitespace(item.SegmentKey)
		if key == "" {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		item.SegmentKey = key
		out = append(out, item)
	}
	return out
}

func cloneEntries(entries []Entry) []Entry {
	cp := make([]Entry, len(entries))
	for i, entry := range entries {
		cp[i] = SanitizeEntry(entry)
	}
	return cp
}

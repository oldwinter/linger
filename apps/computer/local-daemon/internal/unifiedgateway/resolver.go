package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const (
	defaultMaxWaitersPerModel = 8
	defaultQueueWaitTimeout   = 30 * time.Second
)

// resolutionError maps internal model scheduling failures to HTTP status/codes.
type resolutionError struct {
	Status  int
	ErrType string
	Code    string
	Message string
}

func (e *resolutionError) Error() string { return e.Message }

type modelGate struct {
	limit   int
	active  int
	waiters []chan struct{}
}

// concurrencyManager enforces per-model bounded concurrency and bounded wait
// queues so concurrent external tool calls never OOM small-VRAM local GPUs.
type concurrencyManager struct {
	mu          sync.Mutex
	gates       map[string]*modelGate
	maxWaiters  int
	waitTimeout time.Duration
}

func newConcurrencyManager(maxWaiters int, waitTimeout time.Duration) *concurrencyManager {
	if maxWaiters <= 0 {
		maxWaiters = defaultMaxWaitersPerModel
	}
	if waitTimeout <= 0 {
		waitTimeout = defaultQueueWaitTimeout
	}
	return &concurrencyManager{
		gates:       make(map[string]*modelGate),
		maxWaiters:  maxWaiters,
		waitTimeout: waitTimeout,
	}
}

func (m *concurrencyManager) ActiveFor(modelID string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	if g := m.gates[modelID]; g != nil {
		return g.active
	}
	return 0
}

func (m *concurrencyManager) Acquire(ctx context.Context, modelID string, limit int) (func(), error) {
	if limit <= 0 {
		limit = 1
	}
	m.mu.Lock()
	g := m.gates[modelID]
	if g == nil {
		g = &modelGate{limit: limit}
		m.gates[modelID] = g
	} else {
		g.limit = limit
	}
	if g.active < g.limit {
		g.active++
		m.mu.Unlock()
		return m.makeRelease(modelID), nil
	}
	if len(g.waiters) >= m.maxWaiters {
		m.mu.Unlock()
		return nil, &resolutionError{
			Status:  429,
			ErrType: "rate_limit_error",
			Code:    "model_concurrency_limit",
			Message: fmt.Sprintf("Local model %q is at maximum concurrency (%d) with a full wait queue; retry shortly.", modelID, limit),
		}
	}
	ch := make(chan struct{})
	g.waiters = append(g.waiters, ch)
	m.mu.Unlock()

	timer := time.NewTimer(m.waitTimeout)
	defer timer.Stop()

	select {
	case <-ch:
		return m.makeRelease(modelID), nil
	case <-ctx.Done():
		if m.cancelWaiter(modelID, ch) {
			return nil, ctx.Err()
		}
		// Slot was handed off concurrently; release immediately.
		m.makeRelease(modelID)()
		return nil, ctx.Err()
	case <-timer.C:
		if m.cancelWaiter(modelID, ch) {
			return nil, &resolutionError{
				Status:  503,
				ErrType: "overloaded_error",
				Code:    "model_queue_timeout",
				Message: fmt.Sprintf("Timed out waiting for a serving slot on local model %q.", modelID),
			}
		}
		// Handed off right as timer fired; honor the acquired slot.
		return m.makeRelease(modelID), nil
	}
}

func (m *concurrencyManager) cancelWaiter(modelID string, target chan struct{}) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	g := m.gates[modelID]
	if g == nil {
		return false
	}
	for i, w := range g.waiters {
		if w == target {
			g.waiters = append(g.waiters[:i], g.waiters[i+1:]...)
			return true
		}
	}
	return false
}

func (m *concurrencyManager) makeRelease(modelID string) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			m.mu.Lock()
			defer m.mu.Unlock()
			g := m.gates[modelID]
			if g == nil {
				return
			}
			for len(g.waiters) > 0 && g.active <= g.limit {
				next := g.waiters[0]
				g.waiters = g.waiters[1:]
				// Transfer this active slot directly to the next waiter.
				close(next)
				return
			}
			if g.active > 0 {
				g.active--
			}
			if g.active == 0 && len(g.waiters) == 0 {
				delete(m.gates, modelID)
			}
		})
	}
}

// preparedModel holds a resolved, loaded, leased, and concurrency-guarded local model.
type preparedModel struct {
	Model   ModelInfo
	Release func()
}

// prepareModel resolves requestedModelID, enforces exposure rules, acquires a
// per-model concurrency slot, lazily loads idle models with optional SSE
// keepalive callbacks, and holds a Library use lease for the request lifetime.
func (s *Service) prepareModel(ctx context.Context, requestedModelID string, onKeepalive func()) (*preparedModel, error) {
	if s.catalog == nil {
		return nil, &resolutionError{
			Status:  503,
			ErrType: "service_unavailable",
			Code:    "local_models_unavailable",
			Message: "Local model library is unavailable on this computer.",
		}
	}
	reqID := strings.TrimSpace(requestedModelID)
	if reqID == "" {
		return nil, &resolutionError{
			Status:  400,
			ErrType: "invalid_request_error",
			Code:    "missing_model",
			Message: "Field 'model' is required.",
		}
	}
	model, found := s.catalog.ResolveModel(ctx, reqID)
	if !found || !model.Installed {
		return nil, &resolutionError{
			Status:  404,
			ErrType: "invalid_request_error",
			Code:    "model_not_found",
			Message: fmt.Sprintf("Local model %q is not installed.", reqID),
		}
	}
	cfg := s.Config()
	if !cfg.IsModelExposed(model.ID) {
		return nil, &resolutionError{
			Status:  404,
			ErrType: "invalid_request_error",
			Code:    "model_not_exposed",
			Message: fmt.Sprintf("Local model %q is not exposed via the Unified Gateway.", model.ID),
		}
	}

	releaseSlot, err := s.limiter.Acquire(ctx, model.ID, model.EffectiveMaxConcurrency())
	if err != nil {
		return nil, err
	}

	if model.State != "loaded" {
		if !cfg.AutoLoadIdle {
			releaseSlot()
			return nil, &resolutionError{
				Status:  503,
				ErrType: "overloaded_error",
				Code:    "model_not_loaded",
				Message: fmt.Sprintf("Local model %q is currently %s and auto-load on demand is disabled.", model.ID, model.State),
			}
		}
		if err := s.ensureModelLoadedWithKeepalive(ctx, model.ID, onKeepalive); err != nil {
			releaseSlot()
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return nil, err
			}
			return nil, &resolutionError{
				Status:  503,
				ErrType: "overloaded_error",
				Code:    "model_load_failed",
				Message: fmt.Sprintf("Failed to load local model %q: %v", model.ID, err),
			}
		}
		refreshed, ok := s.catalog.ResolveModel(ctx, model.ID)
		if !ok || refreshed.State != "loaded" {
			releaseSlot()
			return nil, &resolutionError{
				Status:  503,
				ErrType: "overloaded_error",
				Code:    "model_load_failed",
				Message: fmt.Sprintf("Local model %q did not reach loaded state.", model.ID),
			}
		}
		model = refreshed
	}

	leaseKey := model.PiModel
	if strings.TrimSpace(leaseKey) == "" {
		leaseKey = model.ID
	}
	releaseLease, leased := s.catalog.AcquireLease(leaseKey)
	if !leased {
		releaseSlot()
		return nil, &resolutionError{
			Status:  503,
			ErrType: "overloaded_error",
			Code:    "model_busy_unloading",
			Message: fmt.Sprintf("Local model %q is unloading or restarting; retry shortly.", model.ID),
		}
	}

	if _, urlErr := validateLoopbackBaseURL(model.BaseURL); urlErr != nil {
		releaseLease()
		releaseSlot()
		return nil, &resolutionError{
			Status:  503,
			ErrType: "api_error",
			Code:    "model_endpoint_invalid",
			Message: fmt.Sprintf("Local model %q does not have a valid loopback endpoint.", model.ID),
		}
	}

	var releaseOnce sync.Once
	return &preparedModel{
		Model: model,
		Release: func() {
			releaseOnce.Do(func() {
				releaseLease()
				releaseSlot()
			})
		},
	}, nil
}

func (s *Service) ensureModelLoadedWithKeepalive(ctx context.Context, modelID string, onKeepalive func()) error {
	done := make(chan error, 1)
	go func() {
		done <- s.catalog.EnsureLoaded(ctx, modelID)
	}()
	if onKeepalive == nil {
		select {
		case err := <-done:
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ticker := time.NewTicker(sseKeepaliveInterval)
	defer ticker.Stop()
	for {
		select {
		case err := <-done:
			return err
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			onKeepalive()
		}
	}
}

package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

const (
	defaultMaxWaitersPerModel = 8
	defaultQueueWaitTimeout   = 30 * time.Second
)

// resolutionError maps internal model scheduling failures to HTTP status/codes
// plus a safe static metric category so untrusted input never enters telemetry.
type resolutionError struct {
	Status       int
	ErrType      string
	Code         string
	Message      string
	MetricTarget string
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

func (m *concurrencyManager) WaitersFor(modelID string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	if g := m.gates[modelID]; g != nil {
		return len(g.waiters)
	}
	return 0
}

func (m *concurrencyManager) ActiveModelIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var ids []string
	for id, g := range m.gates {
		if g != nil && g.active > 0 {
			ids = append(ids, id)
		}
	}
	return ids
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
			Status:       429,
			ErrType:      "rate_limit_error",
			Code:         "model_concurrency_limit",
			Message:      fmt.Sprintf("Local model %q is at maximum concurrency (%d) with a full wait queue; retry shortly.", modelID, limit),
			MetricTarget: modelID,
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
				Status:       503,
				ErrType:      "overloaded_error",
				Code:         "model_queue_timeout",
				Message:      fmt.Sprintf("Timed out waiting for a serving slot on local model %q.", modelID),
				MetricTarget: modelID,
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
	Offload *meshOffloadSession
}

// prepareModel resolves requestedModelID unambiguously for chat/responses/messages
// inference, enforces exposure rules both before and after waiting/loading/leasing,
// acquires a per-model concurrency slot, lazily loads idle models with optional
// SSE keepalives, and verifies a fresh loopback endpoint + exact ServedModel
// identity before use.
func (s *Service) prepareModel(ctx context.Context, requestedModelID string, onKeepalive func()) (*preparedModel, error) {
	return s.prepareModelWithMeshOffload(ctx, requestedModelID, CapabilityChat, normalizeComparableBaseURL, onKeepalive)
}

// prepareEmbeddingModel applies the identical fail-closed resolution, exposure,
// concurrency, cold-load, lease, and endpoint-drift protection to /v1/embeddings.
func (s *Service) prepareEmbeddingModel(ctx context.Context, requestedModelID string) (*preparedModel, error) {
	return s.prepareModelWithMeshOffload(ctx, requestedModelID, CapabilityEmbedding, normalizeComparableEmbeddingsURL, nil)
}

func (s *Service) resolveExposedModel(
	ctx context.Context,
	requestedModelID string,
	requiredCapability string,
) (ModelInfo, *resolutionError) {
	if s.catalog == nil {
		return ModelInfo{}, &resolutionError{
			Status:       503,
			ErrType:      "service_unavailable",
			Code:         "local_models_unavailable",
			Message:      "Local model library is unavailable on this computer.",
			MetricTarget: "unknown",
		}
	}
	reqID := strings.TrimSpace(requestedModelID)
	if reqID == "" {
		return ModelInfo{}, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "missing_model",
			Message:      "Field 'model' is required.",
			MetricTarget: "invalid_request",
		}
	}
	if len(reqID) > maxModelIDBytes {
		return ModelInfo{}, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "invalid_model",
			Message:      "Field 'model' exceeds maximum allowed length.",
			MetricTarget: "invalid_request",
		}
	}

	models, _ := s.listModelsForResolution(ctx, reqID)
	model, found, ambiguous := ResolveUniqueModel(models, reqID)
	if ambiguous {
		return ModelInfo{}, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "ambiguous_model",
			Message:      "Model identifier matches multiple installed models; specify the canonical model ID.",
			MetricTarget: "invalid_request",
		}
	}
	if !found || !model.Installed {
		return ModelInfo{}, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_found",
			Message:      "Requested local model is not installed.",
			MetricTarget: "unknown",
		}
	}
	canonicalID := model.ID
	if !s.Config().IsModelExposed(canonicalID) {
		return ModelInfo{}, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_exposed",
			Message:      fmt.Sprintf("Local model %q is not exposed via the Unified Gateway.", canonicalID),
			MetricTarget: "unexposed",
		}
	}
	if requiredCapability != "" && !model.HasCapability(requiredCapability) {
		return ModelInfo{}, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "model_capability_unsupported",
			Message:      fmt.Sprintf("Local model %q does not support capability %q.", canonicalID, requiredCapability),
			MetricTarget: canonicalID,
		}
	}
	return model, nil
}

func (s *Service) resolveCanonicalExposedModel(
	ctx context.Context,
	cfg Config,
	canonicalID string,
	requiredCapability string,
) (ModelInfo, *resolutionError) {
	if s.catalog == nil {
		return ModelInfo{}, &resolutionError{
			Status:       503,
			ErrType:      "service_unavailable",
			Code:         "local_models_unavailable",
			Message:      "Local model library is unavailable on this computer.",
			MetricTarget: "unknown",
		}
	}
	refreshedModels, _ := s.listModelsForResolution(ctx, canonicalID)
	refreshed, ok, amb := FindCanonicalModel(refreshedModels, canonicalID)
	if amb {
		return ModelInfo{}, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "ambiguous_model",
			Message:      "Canonical model identifier is ambiguous across installed models.",
			MetricTarget: "invalid_request",
		}
	}
	if !ok || !refreshed.Installed {
		return ModelInfo{}, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_found",
			Message:      fmt.Sprintf("Local model %q is no longer installed.", canonicalID),
			MetricTarget: "unknown",
		}
	}
	if !cfg.IsModelExposed(canonicalID) || !cfg.IsModelExposed(refreshed.ID) {
		return ModelInfo{}, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_exposed",
			Message:      fmt.Sprintf("Local model %q is no longer exposed via the Unified Gateway.", refreshed.ID),
			MetricTarget: "unexposed",
		}
	}
	if requiredCapability != "" && !refreshed.HasCapability(requiredCapability) {
		return ModelInfo{}, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "model_capability_unsupported",
			Message:      fmt.Sprintf("Local model %q no longer supports capability %q.", canonicalID, requiredCapability),
			MetricTarget: canonicalID,
		}
	}
	return refreshed, nil
}

func (s *Service) prepareResolvedModelForEndpoint(
	ctx context.Context,
	model ModelInfo,
	requiredCapability string,
	normalizeEndpoint func(string) string,
	onKeepalive func(),
) (*preparedModel, error) {
	canonicalID := model.ID
	expectedPiModel := strings.TrimSpace(model.PiModel)
	expectedBaseURL := normalizeEndpoint(model.BaseURL)
	expectedServedModel := strings.TrimSpace(model.ServedModel)

	// Enforce endpoint completeness immediately for already-loaded catalog rows
	// so a loaded row missing BaseURL or ServedModel can never be silently
	// backfilled during queue wait or AcquireLease.
	if model.State == "loaded" {
		if _, urlErr := validateLoopbackBaseURL(model.BaseURL); urlErr != nil {
			return nil, &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_endpoint_invalid",
				Message:      fmt.Sprintf("Local model %q does not have a valid loopback endpoint.", canonicalID),
				MetricTarget: canonicalID,
			}
		}
		if expectedServedModel == "" {
			return nil, &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_identity_unresolved",
				Message:      fmt.Sprintf("Local model %q does not have a verified upstream model identity.", canonicalID),
				MetricTarget: canonicalID,
			}
		}
	}

	releaseSlot, err := s.limiter.Acquire(ctx, canonicalID, model.EffectiveMaxConcurrency())
	if err != nil {
		return nil, err
	}
	var releaseLease func()
	handedOff := false
	defer func() {
		if handedOff {
			return
		}
		if releaseLease != nil {
			releaseLease()
		}
		releaseSlot()
	}()

	// lookupCanonical re-fetches ONLY by locked case-sensitive canonicalID (zero
	// alias fallback) and enforces exposure, capability, and strict stability of
	// PiModel, path-case-sensitive BaseURL, and ServedModel once locked.
	lookupCanonical := func(cfg Config) (ModelInfo, *resolutionError) {
		refreshed, canonErr := s.resolveCanonicalExposedModel(ctx, cfg, canonicalID, requiredCapability)
		if canonErr != nil {
			return ModelInfo{}, canonErr
		}
		if expectedPiModel != "" && strings.TrimSpace(refreshed.PiModel) != expectedPiModel {
			return ModelInfo{}, &resolutionError{
				Status:       404,
				ErrType:      "invalid_request_error",
				Code:         "model_identity_changed",
				Message:      fmt.Sprintf("Local model %q identity changed while waiting; retry request.", canonicalID),
				MetricTarget: "unknown",
			}
		}
		if expectedBaseURL != "" && normalizeEndpoint(refreshed.BaseURL) != expectedBaseURL {
			return ModelInfo{}, &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_endpoint_changed",
				Message:      fmt.Sprintf("Local model %q runtime endpoint changed while waiting; retry request.", canonicalID),
				MetricTarget: "unknown",
			}
		}
		if expectedServedModel != "" && strings.TrimSpace(refreshed.ServedModel) != expectedServedModel {
			return ModelInfo{}, &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_identity_changed",
				Message:      fmt.Sprintf("Local model %q served model identity changed while waiting; retry request.", canonicalID),
				MetricTarget: "unknown",
			}
		}
		return refreshed, nil
	}

	// lockLoadedEndpoint validates and freezes BaseURL + ServedModel once a row
	// is in the loaded state so AcquireLease can never backfill or drift them.
	lockLoadedEndpoint := func(m ModelInfo) *resolutionError {
		if _, urlErr := validateLoopbackBaseURL(m.BaseURL); urlErr != nil {
			return &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_endpoint_invalid",
				Message:      fmt.Sprintf("Local model %q does not have a valid loopback endpoint.", canonicalID),
				MetricTarget: canonicalID,
			}
		}
		served := strings.TrimSpace(m.ServedModel)
		if served == "" {
			return &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_identity_unresolved",
				Message:      fmt.Sprintf("Local model %q does not have a verified upstream model identity.", canonicalID),
				MetricTarget: canonicalID,
			}
		}
		normURL := normalizeEndpoint(m.BaseURL)
		if expectedBaseURL != "" && normURL != expectedBaseURL {
			return &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_endpoint_changed",
				Message:      fmt.Sprintf("Local model %q runtime endpoint changed while waiting; retry request.", canonicalID),
				MetricTarget: "unknown",
			}
		}
		if expectedServedModel != "" && served != expectedServedModel {
			return &resolutionError{
				Status:       503,
				ErrType:      "api_error",
				Code:         "model_identity_changed",
				Message:      fmt.Sprintf("Local model %q served model identity changed while waiting; retry request.", canonicalID),
				MetricTarget: "unknown",
			}
		}
		if expectedPiModel == "" && strings.TrimSpace(m.PiModel) != "" {
			expectedPiModel = strings.TrimSpace(m.PiModel)
		}
		expectedBaseURL = normURL
		expectedServedModel = served
		return nil
	}

	// Re-validate exposure and catalog state AFTER waking from the wait queue.
	cfg := s.Config()
	refreshed, lookupErr := lookupCanonical(cfg)
	if lookupErr != nil {
		return nil, lookupErr
	}
	model = refreshed
	if expectedPiModel == "" && strings.TrimSpace(model.PiModel) != "" {
		expectedPiModel = strings.TrimSpace(model.PiModel)
	}
	if model.State == "loaded" {
		if lockErr := lockLoadedEndpoint(model); lockErr != nil {
			return nil, lockErr
		}
	}

	if model.State != "loaded" {
		if !cfg.AutoLoadIdle {
			return nil, &resolutionError{
				Status:       503,
				ErrType:      "overloaded_error",
				Code:         "model_not_loaded",
				Message:      fmt.Sprintf("Local model %q is currently %s and auto-load on demand is disabled.", canonicalID, model.State),
				MetricTarget: canonicalID,
			}
		}
		if err := s.ensureModelLoadedWithKeepalive(ctx, canonicalID, onKeepalive); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return nil, err
			}
			if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
				return nil, &resolutionError{
					Status:       503,
					ErrType:      "overloaded_error",
					Code:         strings.ToLower(arbCode),
					Message:      localmodels.MemoryArbiterSafeMessage(arbCode),
					MetricTarget: canonicalID,
				}
			}
			var gErr *GatewayError
			if errors.As(err, &gErr) {
				status := gErr.Status
				if status <= 0 {
					status = 503
				}
				code := strings.ToLower(strings.TrimSpace(gErr.Code))
				if code == "" {
					code = "model_load_failed"
				}
				msg := strings.TrimSpace(gErr.Message)
				if localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
					status = 503
					msg = localmodels.MemoryArbiterSafeMessage(gErr.Code)
				} else if msg == "" {
					msg = fmt.Sprintf("Failed to load local model %q.", canonicalID)
				}
				return nil, &resolutionError{
					Status:       status,
					ErrType:      "overloaded_error",
					Code:         code,
					Message:      msg,
					MetricTarget: canonicalID,
				}
			}
			return nil, &resolutionError{
				Status:       503,
				ErrType:      "overloaded_error",
				Code:         "model_load_failed",
				Message:      fmt.Sprintf("Failed to load local model %q: %v", canonicalID, err),
				MetricTarget: canonicalID,
			}
		}
		// Re-check exposure and fresh loaded endpoint strictly by canonicalID.
		loadedModel, loadLookupErr := lookupCanonical(s.Config())
		if loadLookupErr != nil {
			return nil, loadLookupErr
		}
		if loadedModel.State != "loaded" {
			return nil, &resolutionError{
				Status:       503,
				ErrType:      "overloaded_error",
				Code:         "model_load_failed",
				Message:      fmt.Sprintf("Local model %q did not reach loaded state.", canonicalID),
				MetricTarget: canonicalID,
			}
		}
		model = loadedModel
		if lockErr := lockLoadedEndpoint(model); lockErr != nil {
			return nil, lockErr
		}
	}

	// Ensure endpoint identity is non-empty and locked BEFORE AcquireLease.
	if lockErr := lockLoadedEndpoint(model); lockErr != nil {
		return nil, lockErr
	}

	leaseKey := strings.TrimSpace(model.PiModel)
	if leaseKey == "" {
		leaseKey = canonicalID
	}
	var (
		leased   bool
		leaseErr error
	)
	if errAcquirer, ok := s.catalog.(ModelLeaseAcquirer); ok {
		releaseLease, leaseErr = errAcquirer.AcquireLeaseWithError(leaseKey)
		leased = leaseErr == nil
	} else {
		releaseLease, leased = s.catalog.AcquireLease(leaseKey)
	}
	if !leased {
		releaseLease = nil
		if leaseErr != nil {
			if arbCode, _, isArb := multimodal.ArbiterErrorCode(leaseErr); isArb {
				return nil, &resolutionError{
					Status:       503,
					ErrType:      "overloaded_error",
					Code:         strings.ToLower(arbCode),
					Message:      localmodels.MemoryArbiterSafeMessage(arbCode),
					MetricTarget: canonicalID,
				}
			}
			var gErr *GatewayError
			if errors.As(leaseErr, &gErr) && localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
				return nil, &resolutionError{
					Status:       503,
					ErrType:      "overloaded_error",
					Code:         strings.ToLower(strings.TrimSpace(gErr.Code)),
					Message:      localmodels.MemoryArbiterSafeMessage(gErr.Code),
					MetricTarget: canonicalID,
				}
			}
		}
		return nil, &resolutionError{
			Status:       503,
			ErrType:      "overloaded_error",
			Code:         "model_busy_unloading",
			Message:      fmt.Sprintf("Local model %q is unloading or restarting; retry shortly.", canonicalID),
			MetricTarget: canonicalID,
		}
	}

	// Final post-lease verification strictly by canonicalID: if the model was
	// removed, became ambiguous, was hidden, or any of PiModel/BaseURL/ServedModel
	// drifted during AcquireLease, release the lease immediately and fail closed.
	postLease, postErr := lookupCanonical(s.Config())
	if postErr != nil {
		return nil, postErr
	}
	postLeaseKey := strings.TrimSpace(postLease.PiModel)
	if postLeaseKey == "" {
		postLeaseKey = strings.TrimSpace(postLease.ID)
	}
	if postLeaseKey != leaseKey {
		return nil, &resolutionError{
			Status:       503,
			ErrType:      "api_error",
			Code:         "model_identity_changed",
			Message:      fmt.Sprintf("Local model %q identity changed during lease acquisition; retry request.", canonicalID),
			MetricTarget: "unknown",
		}
	}
	model = postLease
	if model.State != "loaded" {
		return nil, &resolutionError{
			Status:       503,
			ErrType:      "overloaded_error",
			Code:         "model_not_loaded",
			Message:      fmt.Sprintf("Local model %q is no longer loaded.", canonicalID),
			MetricTarget: canonicalID,
		}
	}
	if _, urlErr := validateLoopbackBaseURL(model.BaseURL); urlErr != nil {
		return nil, &resolutionError{
			Status:       503,
			ErrType:      "api_error",
			Code:         "model_endpoint_invalid",
			Message:      fmt.Sprintf("Local model %q does not have a valid loopback endpoint.", canonicalID),
			MetricTarget: canonicalID,
		}
	}
	if strings.TrimSpace(model.ServedModel) == "" {
		return nil, &resolutionError{
			Status:       503,
			ErrType:      "api_error",
			Code:         "model_identity_unresolved",
			Message:      fmt.Sprintf("Local model %q does not have a verified upstream model identity.", canonicalID),
			MetricTarget: canonicalID,
		}
	}

	var releaseOnce sync.Once
	finalReleaseLease := releaseLease
	handedOff = true
	return &preparedModel{
		Model: model,
		Release: func() {
			releaseOnce.Do(func() {
				if finalReleaseLease != nil {
					finalReleaseLease()
				}
				releaseSlot()
			})
		},
	}, nil
}

// normalizeComparableBaseURL delegates directly to the authoritative
// chatCompletionsURL builder so locked endpoint identity matches the exact
// upstream request URI byte-for-byte (preserving escaped paths like %2F/%2f,
// path case like /v1 vs /V1, and rejecting query/fragment drift).
func normalizeComparableBaseURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if endpoint, err := chatCompletionsURL(trimmed); err == nil {
		return endpoint
	}
	return trimmed
}

// normalizeComparableEmbeddingsURL delegates directly to embeddingsURL so
// endpoint-drift locking matches the exact /v1/embeddings request URI.
func normalizeComparableEmbeddingsURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if endpoint, err := embeddingsURL(trimmed); err == nil {
		return endpoint
	}
	return trimmed
}

// prepareAuxiliaryModel resolves a local ASR, TTS, or OCR model unambiguously,
// verifies capability and exposure both before and after acquiring its
// per-model concurrency slot, and returns a release guard.
func (s *Service) prepareAuxiliaryModel(ctx context.Context, requestedModelID, requiredCapability string) (*preparedModel, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	reqID := strings.TrimSpace(requestedModelID)
	if reqID == "" {
		return nil, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "missing_model",
			Message:      "Field 'model' is required.",
			MetricTarget: "invalid_request",
		}
	}
	if len(reqID) > maxModelIDBytes {
		return nil, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "invalid_model",
			Message:      "Field 'model' exceeds maximum allowed length.",
			MetricTarget: "invalid_request",
		}
	}

	models, probeErr := s.listModelsForResolution(ctx, reqID)
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	model, found, ambiguous := ResolveUniqueModel(models, reqID)
	if ambiguous {
		return nil, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "ambiguous_model",
			Message:      "Model identifier matches multiple installed models; specify the canonical model ID.",
			MetricTarget: "invalid_request",
		}
	}
	if !found && probeErr != nil {
		if errors.Is(probeErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
			return nil, context.Canceled
		}
		if requiredCapability == CapabilityOCR && s.isRecognizedOCRModelID(reqID) {
			return nil, normalizeOCRProbeError(ctx, probeErr)
		}
	}
	if !found || !model.Installed {
		return nil, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_found",
			Message:      "Requested local model is not installed.",
			MetricTarget: "unknown",
		}
	}
	canonicalID := model.ID
	if !s.Config().IsModelExposed(canonicalID) {
		return nil, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_exposed",
			Message:      fmt.Sprintf("Local model %q is not exposed via the Unified Gateway.", canonicalID),
			MetricTarget: "unexposed",
		}
	}
	if !model.HasCapability(requiredCapability) {
		return nil, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "model_capability_unsupported",
			Message:      fmt.Sprintf("Local model %q does not support capability %q.", canonicalID, requiredCapability),
			MetricTarget: canonicalID,
		}
	}

	releaseSlot, err := s.limiter.Acquire(ctx, canonicalID, model.EffectiveMaxConcurrency())
	if err != nil {
		return nil, err
	}
	handedOff := false
	defer func() {
		if !handedOff {
			releaseSlot()
		}
	}()

	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	refreshedModels, refreshErr := s.listModelsForResolution(ctx, canonicalID)
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	refreshed, ok, amb := FindCanonicalModel(refreshedModels, canonicalID)
	if amb {
		return nil, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "ambiguous_model",
			Message:      "Canonical model identifier is ambiguous across installed models.",
			MetricTarget: "invalid_request",
		}
	}
	if !ok && refreshErr != nil {
		if errors.Is(refreshErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
			return nil, context.Canceled
		}
		if requiredCapability == CapabilityOCR {
			return nil, normalizeOCRProbeError(ctx, refreshErr)
		}
	}
	if !ok || !refreshed.Installed {
		return nil, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_found",
			Message:      fmt.Sprintf("Local model %q is no longer installed.", canonicalID),
			MetricTarget: "unknown",
		}
	}
	if !s.Config().IsModelExposed(canonicalID) {
		return nil, &resolutionError{
			Status:       404,
			ErrType:      "invalid_request_error",
			Code:         "model_not_exposed",
			Message:      fmt.Sprintf("Local model %q is no longer exposed via the Unified Gateway.", canonicalID),
			MetricTarget: "unexposed",
		}
	}
	if !refreshed.HasCapability(requiredCapability) {
		return nil, &resolutionError{
			Status:       400,
			ErrType:      "invalid_request_error",
			Code:         "model_capability_unsupported",
			Message:      fmt.Sprintf("Local model %q no longer supports capability %q.", canonicalID, requiredCapability),
			MetricTarget: canonicalID,
		}
	}

	var releaseOnce sync.Once
	handedOff = true
	return &preparedModel{
		Model: refreshed,
		Release: func() {
			releaseOnce.Do(releaseSlot)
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

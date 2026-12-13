package inferencepool

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// NodeKind identifies the inference runtime protocol served by a LAN pool node.
type NodeKind string

// Supported LAN inference pool node runtimes.
const (
	NodeKindOMLX         NodeKind = "omlx"
	NodeKindPolyStrata   NodeKind = "polystrata"
	NodeKindOllama       NodeKind = "ollama"
	NodeKindVLLM         NodeKind = "vllm"
	NodeKindOpenAICompat NodeKind = "openai_compat"
)

// IsValidNodeKind reports whether k is a supported inference node kind.
func IsValidNodeKind(k NodeKind) bool {
	switch k {
	case NodeKindOMLX, NodeKindPolyStrata, NodeKindOllama, NodeKindVLLM, NodeKindOpenAICompat:
		return true
	default:
		return false
	}
}

// CircuitState represents the circuit breaker state of an inference node.
type CircuitState string

// Circuit breaker states for pool nodes.
const (
	CircuitClosed   CircuitState = "closed"
	CircuitOpen     CircuitState = "open"
	CircuitHalfOpen CircuitState = "half_open"
)

// ModelInfo describes a model advertised by one or more inference pool nodes.
type ModelInfo struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Created int64  `json:"created,omitempty"`
	OwnedBy string `json:"owned_by,omitempty"`
}

// NodeConfig defines static configuration for registering a LAN inference node.
type NodeConfig struct {
	ID             string
	Name           string
	Kind           NodeKind
	BaseURL        string
	APIKey         string
	MaxConcurrency int
	Weight         float64
	Models         []string
	Enabled        bool
	Headers        map[string]string
	RequestTimeout time.Duration
}

// NodeSnapshot is a concurrency-safe read-only point-in-time status view of a
// registered inference node.
type NodeSnapshot struct {
	ID                  string
	Name                string
	Kind                NodeKind
	BaseURL             string
	Enabled             bool
	Healthy             bool
	CircuitState        CircuitState
	ActiveSlots         int
	MaxConcurrency      int
	Weight              float64
	LastLatency         time.Duration
	EWMALatency         time.Duration
	Models              []ModelInfo
	ConsecutiveFailures int
	LastCheckedAt       time.Time
	LastSuccessAt       time.Time
	LastError           string
	OpenUntil           time.Time
}

type nodeState struct {
	cfg                 NodeConfig
	normalizedBaseURL   string
	healthy             bool
	circuit             CircuitState
	halfOpenInFlight    bool
	activeSlots         int
	lastLatency         time.Duration
	ewmaLatency         time.Duration
	hasLatencySample    bool
	staticModels        map[string]ModelInfo
	discoveredModels    map[string]ModelInfo
	consecutiveFailures int
	lastCheckedAt       time.Time
	lastSuccessAt       time.Time
	lastError           string
	openUntil           time.Time
}

const (
	defaultNodeMaxConcurrency = 4
	defaultNodeWeight         = 1.0
	ewmaAlpha                 = 0.3
	maxModelsResponseBytes    = 4 << 20
)

func (n *nodeState) supportsModel(model string) bool {
	if model == "" {
		return false
	}
	models := n.activeModelMap()
	if len(models) == 0 {
		return false
	}
	if _, ok := models[model]; ok {
		return true
	}
	_, wildcard := models["*"]
	return wildcard
}

func (n *nodeState) activeModelMap() map[string]ModelInfo {
	if len(n.discoveredModels) > 0 {
		return n.discoveredModels
	}
	return n.staticModels
}

func (n *nodeState) snapshot() NodeSnapshot {
	modelsMap := n.activeModelMap()
	models := make([]ModelInfo, 0, len(modelsMap))
	for _, m := range modelsMap {
		models = append(models, m)
	}
	sort.Slice(models, func(i, j int) bool { return models[i].ID < models[j].ID })

	return NodeSnapshot{
		ID:                  n.cfg.ID,
		Name:                n.cfg.Name,
		Kind:                n.cfg.Kind,
		BaseURL:             n.normalizedBaseURL,
		Enabled:             n.cfg.Enabled,
		Healthy:             n.healthy,
		CircuitState:        n.circuit,
		ActiveSlots:         n.activeSlots,
		MaxConcurrency:      n.cfg.MaxConcurrency,
		Weight:              n.cfg.Weight,
		LastLatency:         n.lastLatency,
		EWMALatency:         n.ewmaLatency,
		Models:              models,
		ConsecutiveFailures: n.consecutiveFailures,
		LastCheckedAt:       n.lastCheckedAt,
		LastSuccessAt:       n.lastSuccessAt,
		LastError:           n.lastError,
		OpenUntil:           n.openUntil,
	}
}

// RegisterNode validates and registers (or updates) an inference node in the
// pool. Cloud IMDS addresses and non-HTTP(S) schemes are strictly rejected.
func (p *Pool) RegisterNode(cfg NodeConfig) error {
	cfg.ID = strings.TrimSpace(cfg.ID)
	cfg.Name = strings.TrimSpace(cfg.Name)
	cfg.BaseURL = strings.TrimSpace(cfg.BaseURL)
	if cfg.ID == "" {
		return &PoolError{
			Code:       ErrCodeInvalidNode,
			Message:    "node id is required",
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidNode,
		}
	}
	if !IsValidNodeKind(cfg.Kind) {
		return &PoolError{
			Code:       ErrCodeInvalidNode,
			Message:    fmt.Sprintf("unsupported node kind %q", cfg.Kind),
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidNode,
		}
	}
	if _, err := ValidateNodeURL(cfg.BaseURL); err != nil {
		return err
	}
	if cfg.Name == "" {
		cfg.Name = cfg.ID
	}
	if cfg.MaxConcurrency <= 0 {
		cfg.MaxConcurrency = defaultNodeMaxConcurrency
	}
	if cfg.Weight <= 0 {
		cfg.Weight = defaultNodeWeight
	}
	if len(cfg.Headers) > 0 {
		copied := make(map[string]string, len(cfg.Headers))
		for k, v := range cfg.Headers {
			copied[k] = v
		}
		cfg.Headers = copied
	}

	staticModels := make(map[string]ModelInfo, len(cfg.Models))
	for _, id := range cfg.Models {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		staticModels[id] = ModelInfo{
			ID:      id,
			Object:  "model",
			OwnedBy: string(cfg.Kind),
		}
	}

	normURL := normalizeBaseURL(cfg.BaseURL)

	p.mu.Lock()
	defer p.mu.Unlock()

	if existing, exists := p.nodes[cfg.ID]; exists {
		existing.cfg = cfg
		existing.normalizedBaseURL = normURL
		existing.staticModels = staticModels
		p.dispatchWaitersLocked()
		return nil
	}

	p.nodes[cfg.ID] = &nodeState{
		cfg:               cfg,
		normalizedBaseURL: normURL,
		healthy:           cfg.Enabled,
		circuit:           CircuitClosed,
		staticModels:      staticModels,
		discoveredModels:  make(map[string]ModelInfo),
	}
	p.dispatchWaitersLocked()
	return nil
}

// UnregisterNode removes a node from the pool registry.
func (p *Pool) UnregisterNode(nodeID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.nodes, nodeID)
}

// GetNode returns a snapshot of a single registered node by ID.
func (p *Pool) GetNode(nodeID string) (NodeSnapshot, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	n, ok := p.nodes[nodeID]
	if !ok {
		return NodeSnapshot{}, false
	}
	return n.snapshot(), true
}

// ListNodes returns snapshots of all registered nodes sorted by node ID.
func (p *Pool) ListNodes() []NodeSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]NodeSnapshot, 0, len(p.nodes))
	for _, n := range p.nodes {
		out = append(out, n.snapshot())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// Start launches the background health probe loop (default 15s interval) until
// ctx is canceled or Close is called. Calling Start more than once is a no-op.
func (p *Pool) Start(ctx context.Context) {
	p.probeLifecycleMu.Lock()
	if p.probeCancel != nil {
		p.probeLifecycleMu.Unlock()
		return
	}
	probeCtx, cancel := context.WithCancel(ctx)
	p.probeCancel = cancel
	p.probeWG.Add(1)
	p.probeLifecycleMu.Unlock()

	go func() {
		defer p.probeWG.Done()
		p.ProbeAll(probeCtx)

		ticker := time.NewTicker(p.cfg.HealthProbeInterval)
		defer ticker.Stop()
		for {
			select {
			case <-probeCtx.Done():
				return
			case <-ticker.C:
				p.ProbeAll(probeCtx)
			}
		}
	}()
}

// Close stops the background health probe loop and waits for it to exit.
func (p *Pool) Close() {
	p.probeLifecycleMu.Lock()
	cancel := p.probeCancel
	p.probeCancel = nil
	p.probeLifecycleMu.Unlock()

	if cancel != nil {
		cancel()
		p.probeWG.Wait()
	}
}

// ProbeAll concurrently probes all enabled nodes via GET /v1/models and updates
// their latency, model inventory, and circuit breaker state.
func (p *Pool) ProbeAll(ctx context.Context) {
	p.mu.Lock()
	nodeIDs := make([]string, 0, len(p.nodes))
	for id, n := range p.nodes {
		if n.cfg.Enabled {
			nodeIDs = append(nodeIDs, id)
		}
	}
	p.mu.Unlock()

	var wg sync.WaitGroup
	for _, id := range nodeIDs {
		wg.Add(1)
		go func(nodeID string) {
			defer wg.Done()
			_ = p.ProbeNode(ctx, nodeID)
		}(id)
	}
	wg.Wait()
}

// ProbeNode probes a single node's GET /v1/models endpoint, updating latency,
// discovered model list, and circuit breaker state.
func (p *Pool) ProbeNode(ctx context.Context, nodeID string) error {
	p.mu.Lock()
	n, ok := p.nodes[nodeID]
	if !ok || !n.cfg.Enabled {
		p.mu.Unlock()
		return nil
	}
	now := p.now()
	halfOpenProbe := false
	if n.circuit == CircuitOpen {
		if now.Before(n.openUntil) {
			p.mu.Unlock()
			return nil
		}
		if n.halfOpenInFlight {
			p.mu.Unlock()
			return nil
		}
		n.circuit = CircuitHalfOpen
		n.halfOpenInFlight = true
		halfOpenProbe = true
	} else if n.circuit == CircuitHalfOpen && n.halfOpenInFlight {
		p.mu.Unlock()
		return nil
	}
	baseURL := n.normalizedBaseURL
	apiKey := n.cfg.APIKey
	kind := n.cfg.Kind
	headers := make(map[string]string, len(n.cfg.Headers))
	for k, v := range n.cfg.Headers {
		headers[k] = v
	}
	p.mu.Unlock()

	probeCtx, cancel := context.WithTimeout(ctx, p.cfg.HealthProbeTimeout)
	defer cancel()

	start := p.now()
	models, err := p.fetchNodeModels(probeCtx, baseURL, apiKey, kind, headers)
	latency := p.now().Sub(start)

	if err != nil {
		p.recordNodeFailure(nodeID, halfOpenProbe, err)
		return err
	}
	p.recordProbeSuccess(nodeID, halfOpenProbe, latency, models)
	return nil
}

type openAIModelsList struct {
	Object string      `json:"object"`
	Data   []ModelInfo `json:"data"`
	Models []struct {
		Name  string `json:"name"`
		Model string `json:"model"`
	} `json:"models"`
}

func (p *Pool) fetchNodeModels(ctx context.Context, baseURL, apiKey string, kind NodeKind, headers map[string]string) ([]ModelInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/v1/models", http.NoBody)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	resp, err := p.probeClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("probe /v1/models returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxModelsResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxModelsResponseBytes {
		return nil, fmt.Errorf("models payload exceeds %d bytes", maxModelsResponseBytes)
	}

	var parsed openAIModelsList
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("decode /v1/models response: %w", err)
	}

	out := make([]ModelInfo, 0, len(parsed.Data)+len(parsed.Models))
	seen := make(map[string]bool)
	for _, m := range parsed.Data {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if m.Object == "" {
			m.Object = "model"
		}
		if m.OwnedBy == "" {
			m.OwnedBy = string(kind)
		}
		m.ID = id
		out = append(out, m)
	}
	for _, m := range parsed.Models {
		id := strings.TrimSpace(m.Model)
		if id == "" {
			id = strings.TrimSpace(m.Name)
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, ModelInfo{
			ID:      id,
			Object:  "model",
			OwnedBy: string(kind),
		})
	}
	return out, nil
}

func (p *Pool) recordProbeSuccess(nodeID string, wasHalfOpen bool, latency time.Duration, models []ModelInfo) {
	p.mu.Lock()
	defer p.mu.Unlock()

	n, ok := p.nodes[nodeID]
	if !ok {
		return
	}
	now := p.now()
	n.healthy = true
	n.circuit = CircuitClosed
	if wasHalfOpen {
		n.halfOpenInFlight = false
	}
	n.consecutiveFailures = 0
	n.lastCheckedAt = now
	n.lastSuccessAt = now
	n.lastError = ""
	n.openUntil = time.Time{}
	n.updateLatency(latency)

	if len(models) > 0 {
		discovered := make(map[string]ModelInfo, len(models))
		for _, m := range models {
			discovered[m.ID] = m
		}
		n.discoveredModels = discovered
	}
	p.dispatchWaitersLocked()
}

func (p *Pool) recordNodeSuccess(nodeID string, wasHalfOpen bool, latency time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()

	n, ok := p.nodes[nodeID]
	if !ok {
		return
	}
	now := p.now()
	n.healthy = true
	n.circuit = CircuitClosed
	if wasHalfOpen {
		n.halfOpenInFlight = false
	}
	n.consecutiveFailures = 0
	n.lastSuccessAt = now
	n.lastError = ""
	n.openUntil = time.Time{}
	n.updateLatency(latency)
	p.dispatchWaitersLocked()
}

func (p *Pool) recordNodeFailure(nodeID string, wasHalfOpen bool, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	n, ok := p.nodes[nodeID]
	if !ok {
		return
	}
	now := p.now()
	n.lastCheckedAt = now
	if err != nil {
		n.lastError = err.Error()
	}
	n.consecutiveFailures++
	if wasHalfOpen {
		n.halfOpenInFlight = false
		n.healthy = false
		n.circuit = CircuitOpen
		n.openUntil = now.Add(p.cfg.CircuitOpenCooldown)
		return
	}
	if n.consecutiveFailures >= p.cfg.CircuitFailureThreshold {
		n.healthy = false
		n.circuit = CircuitOpen
		n.openUntil = now.Add(p.cfg.CircuitOpenCooldown)
	}
}

func (n *nodeState) updateLatency(sample time.Duration) {
	if sample < 0 {
		sample = 0
	}
	n.lastLatency = sample
	if !n.hasLatencySample {
		n.ewmaLatency = sample
		n.hasLatencySample = true
		return
	}
	blended := ewmaAlpha*float64(sample) + (1-ewmaAlpha)*float64(n.ewmaLatency)
	n.ewmaLatency = time.Duration(blended)
}

// AggregatedModel represents a model aggregated across one or more healthy
// inference pool nodes for GET /v1/models.
type AggregatedModel struct {
	ID        string   `json:"id"`
	Object    string   `json:"object"`
	Created   int64    `json:"created,omitempty"`
	OwnedBy   string   `json:"owned_by,omitempty"`
	PoolNodes []string `json:"pool_nodes,omitempty"`
}

// ListAggregatedModels returns the deduplicated list of models currently
// served by enabled, non-open-circuit nodes.
func (p *Pool) ListAggregatedModels() []AggregatedModel {
	p.mu.Lock()
	defer p.mu.Unlock()

	now := p.now()
	byID := make(map[string]*AggregatedModel)
	for _, n := range p.nodes {
		if !n.cfg.Enabled {
			continue
		}
		if n.circuit == CircuitOpen && now.Before(n.openUntil) {
			continue
		}
		for _, m := range n.activeModelMap() {
			if m.ID == "*" {
				continue
			}
			agg, exists := byID[m.ID]
			if !exists {
				agg = &AggregatedModel{
					ID:      m.ID,
					Object:  "model",
					Created: m.Created,
					OwnedBy: m.OwnedBy,
				}
				byID[m.ID] = agg
			}
			if !slices.Contains(agg.PoolNodes, n.cfg.ID) {
				agg.PoolNodes = append(agg.PoolNodes, n.cfg.ID)
			}
		}
	}

	out := make([]AggregatedModel, 0, len(byID))
	for _, m := range byID {
		sort.Strings(m.PoolNodes)
		out = append(out, *m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

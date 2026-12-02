package computemesh

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	defaultPeerStaleTTL     = 60 * time.Second
	defaultFailureThreshold = 3
	defaultOpenCooldown     = 30 * time.Second
	defaultMaxRTTMs         = 250.0
)

// RouterConfig controls peer freshness, circuit-breaker thresholds, and scoring weights.
type RouterConfig struct {
	// PeerStaleTTL marks peers older than this duration ineligible.
	PeerStaleTTL time.Duration
	// FailureThreshold is the number of consecutive failures required to open a peer's circuit breaker.
	FailureThreshold int
	// OpenCooldown is how long an open circuit stays open before allowing a half-open probe.
	OpenCooldown time.Duration
	// Now overrides the clock in tests.
	Now func() time.Time
}

// RouteRequest describes an inference workload seeking an optimal compute mesh peer.
type RouteRequest struct {
	// ModelID is the required model identifier.
	ModelID string `json:"model_id"`
	// RequiredMemoryBytes is the free memory headroom needed if the model must be cold-loaded.
	RequiredMemoryBytes uint64 `json:"required_memory_bytes,omitempty"`
	// MaxAcceptableRTTMs rejects remote peers whose latency exceeds this cap (defaults to 250ms when 0).
	MaxAcceptableRTTMs float64 `json:"max_acceptable_rtt_ms,omitempty"`
	// PreferLocal adds a scoring bonus to the local node when healthy and unthrottled.
	PreferLocal bool `json:"prefer_local"`
	// AllowColdLoad permits routing to a peer that has the model downloaded/available (or space to load) even if not currently loaded.
	AllowColdLoad bool `json:"allow_cold_load"`
	// ExcludePeerIDs skips specific peers (for example, the local node during Game-Mode migration).
	ExcludePeerIDs []string `json:"exclude_peer_ids,omitempty"`
}

// ScoreBreakdown explains each weighted dimension of a peer's routing score.
type ScoreBreakdown struct {
	ModelReadiness float64 `json:"model_readiness"`
	MemoryHeadroom float64 `json:"memory_headroom"`
	QueueDepth     float64 `json:"queue_depth"`
	Latency        float64 `json:"latency"`
	ThermalHealth  float64 `json:"thermal_health"`
	TransportBonus float64 `json:"transport_bonus"`
	Total          float64 `json:"total"`
}

// CandidateEvaluation records the score or rejection reason for one evaluated peer.
type CandidateEvaluation struct {
	PeerID          string          `json:"peer_id"`
	DisplayName     string          `json:"display_name"`
	IsLocal         bool            `json:"is_local"`
	DiscoverySource DiscoverySource `json:"discovery_source"`
	EndpointURL     string          `json:"endpoint_url"`
	Eligible        bool            `json:"eligible"`
	RejectReason    string          `json:"reject_reason,omitempty"`
	CircuitState    CircuitState    `json:"circuit_state"`
	Score           ScoreBreakdown  `json:"score"`
}

// RouteDecision captures the winning peer, endpoint, fallback flag, and full candidate audit.
type RouteDecision struct {
	TargetPeerID    string                `json:"target_peer_id"`
	DisplayName     string                `json:"display_name"`
	TargetEndpoint  string                `json:"target_endpoint"`
	DiscoverySource DiscoverySource       `json:"discovery_source"`
	IsLocalFallback bool                  `json:"is_local_fallback"`
	ModelWarm       bool                  `json:"model_warm"`
	Score           float64               `json:"score"`
	ReasonCode      string                `json:"reason_code"`
	Candidates      []CandidateEvaluation `json:"candidates"`
}

type peerRecord struct {
	node                PeerNode
	circuitState        CircuitState
	consecutiveFailures int
	openedAt            time.Time
}

// MeshRouter tracks LAN mDNS and Tailscale peer Local Computers, maintains
// per-peer circuit breakers, and selects the highest-scoring healthy peer with
// deterministic fallback to the local machine.
type MeshRouter struct {
	cfg RouterConfig
	now func() time.Time

	mu    sync.RWMutex
	peers map[string]*peerRecord
}

// NewMeshRouter builds a MeshRouter with sensible failover defaults.
func NewMeshRouter(cfg RouterConfig) *MeshRouter {
	if cfg.PeerStaleTTL <= 0 {
		cfg.PeerStaleTTL = defaultPeerStaleTTL
	}
	if cfg.FailureThreshold <= 0 {
		cfg.FailureThreshold = defaultFailureThreshold
	}
	if cfg.OpenCooldown <= 0 {
		cfg.OpenCooldown = defaultOpenCooldown
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &MeshRouter{
		cfg:   cfg,
		now:   now,
		peers: make(map[string]*peerRecord),
	}
}

// UpsertPeer registers or refreshes a peer's endpoints, models, RTT, and live telemetry.
// Existing circuit-breaker state for the peer is preserved across heartbeats.
func (r *MeshRouter) UpsertPeer(peer PeerNode) error {
	peer.PeerID = strings.TrimSpace(peer.PeerID)
	if peer.PeerID == "" {
		return fmt.Errorf("%w: peer_id is required", ErrInvalidPeer)
	}
	if !peer.IsLocal && strings.TrimSpace(peer.EndpointURL) == "" && len(peer.AltEndpoints) == 0 {
		return fmt.Errorf("%w: remote peer requires an endpoint", ErrInvalidPeer)
	}
	if peer.LastSeenAt.IsZero() {
		peer.LastSeenAt = r.now()
	}
	if peer.IsLocal && peer.DiscoverySource == "" {
		peer.DiscoverySource = DiscoverySourceLocal
	}
	// Resolve fastest reachable endpoint when AltEndpoints are supplied (e.g., LAN mDNS + Tailscale).
	resolvedURL, resolvedSrc, resolvedRTT := resolveBestEndpoint(peer)
	peer.EndpointURL = resolvedURL
	peer.DiscoverySource = resolvedSrc
	peer.RTTMs = resolvedRTT

	r.mu.Lock()
	defer r.mu.Unlock()
	if existing, ok := r.peers[peer.PeerID]; ok {
		existing.node = clonePeerNode(peer)
		return nil
	}
	r.peers[peer.PeerID] = &peerRecord{
		node:         clonePeerNode(peer),
		circuitState: CircuitClosed,
	}
	return nil
}

// RemovePeer deletes a peer from the mesh routing table.
func (r *MeshRouter) RemovePeer(peerID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.peers, strings.TrimSpace(peerID))
}

// UpdateTelemetry refreshes a peer's live telemetry snapshot, RTT, and heartbeat timestamp.
func (r *MeshRouter) UpdateTelemetry(peerID string, snap wire.SystemTelemetrySnapshot, rttMs float64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	rec, ok := r.peers[strings.TrimSpace(peerID)]
	if !ok {
		return false
	}
	rec.node.Telemetry = snap
	rec.node.LastSeenAt = r.now()
	rec.node.Online = true
	if rttMs >= 0 {
		rec.node.RTTMs = rttMs
	}
	return true
}

// RecordSuccess marks a routed call to peerID successful, closing any half-open circuit.
func (r *MeshRouter) RecordSuccess(peerID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rec, ok := r.peers[strings.TrimSpace(peerID)]
	if !ok {
		return
	}
	rec.consecutiveFailures = 0
	rec.circuitState = CircuitClosed
	rec.openedAt = time.Time{}
}

// RecordFailure records a failed call to peerID and trips the circuit breaker once
// consecutive failures reach FailureThreshold (or immediately if currently half-open).
func (r *MeshRouter) RecordFailure(peerID string) CircuitState {
	r.mu.Lock()
	defer r.mu.Unlock()
	rec, ok := r.peers[strings.TrimSpace(peerID)]
	if !ok {
		return CircuitClosed
	}
	now := r.now()
	effective := r.effectiveCircuitStateLocked(rec, now)
	rec.consecutiveFailures++
	if effective == CircuitHalfOpen || rec.consecutiveFailures >= r.cfg.FailureThreshold {
		rec.circuitState = CircuitOpen
		rec.openedAt = now
	}
	return rec.circuitState
}

// SnapshotPeers returns a deterministic snapshot of all peers and their circuit-breaker state.
func (r *MeshRouter) SnapshotPeers() []PeerRuntimeStatus {
	r.mu.RLock()
	defer r.mu.RUnlock()
	now := r.now()
	out := make([]PeerRuntimeStatus, 0, len(r.peers))
	for _, rec := range r.peers {
		state := r.effectiveCircuitStateLocked(rec, now)
		freeBytes, totalBytes := freeAndTotalMemoryBytes(rec.node.Telemetry.Hardware)
		var opensUntil *time.Time
		if state == CircuitOpen && !rec.openedAt.IsZero() {
			until := rec.openedAt.Add(r.cfg.OpenCooldown)
			opensUntil = &until
		}
		out = append(out, PeerRuntimeStatus{
			PeerNode:            clonePeerNode(rec.node),
			CircuitState:        state,
			ConsecutiveFailures: rec.consecutiveFailures,
			CircuitOpensUntil:   opensUntil,
			FreeMemoryBytes:     freeBytes,
			TotalMemoryBytes:    totalBytes,
			ActiveQueueDepth:    rec.node.Telemetry.Inference.QueuedRequestsCount + rec.node.Telemetry.Inference.ActiveRequestsCount,
			ThermallyHealthy:    !isPeerThermallyUnhealthy(rec.node.Telemetry),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsLocal != out[j].IsLocal {
			return out[i].IsLocal
		}
		return out[i].PeerID < out[j].PeerID
	})
	return out
}

// SelectPeer scores every known peer against req and selects the best eligible
// remote or local target, falling back cleanly to the local machine when remote
// peers are unavailable or circuit-broken.
func (r *MeshRouter) SelectPeer(req RouteRequest) (RouteDecision, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()

	now := r.now()
	maxRTT := req.MaxAcceptableRTTMs
	if maxRTT <= 0 {
		maxRTT = defaultMaxRTTMs
	}

	candidates := make([]CandidateEvaluation, 0, len(r.peers))
	var bestRemote *candidatePick
	var localPick *candidatePick

	for _, rec := range r.peers {
		state := r.effectiveCircuitStateLocked(rec, now)
		eval, warm := r.evaluateCandidate(rec.node, state, req, maxRTT, now)
		candidates = append(candidates, eval)
		if !eval.Eligible {
			continue
		}
		pick := &candidatePick{
			node: rec.node,
			eval: eval,
			warm: warm,
		}
		if rec.node.IsLocal {
			localPick = pick
		} else if bestRemote == nil || pick.eval.Score.Total > bestRemote.eval.Score.Total ||
			(pick.eval.Score.Total == bestRemote.eval.Score.Total && pick.node.PeerID < bestRemote.node.PeerID) {
			bestRemote = pick
		}
	}

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].Eligible != candidates[j].Eligible {
			return candidates[i].Eligible
		}
		if candidates[i].Score.Total != candidates[j].Score.Total {
			return candidates[i].Score.Total > candidates[j].Score.Total
		}
		return candidates[i].PeerID < candidates[j].PeerID
	})

	// Choose winner between best eligible remote and local fallback.
	if bestRemote != nil && localPick != nil {
		if req.PreferLocal && localPick.eval.Score.Total >= bestRemote.eval.Score.Total {
			return RouteDecision{
				TargetPeerID:    localPick.node.PeerID,
				DisplayName:     localPick.node.DisplayName,
				TargetEndpoint:  localPick.node.EndpointURL,
				DiscoverySource: localPick.node.DiscoverySource,
				IsLocalFallback: false,
				ModelWarm:       localPick.warm,
				Score:           localPick.eval.Score.Total,
				ReasonCode:      "local_preferred",
				Candidates:      candidates,
			}, nil
		}
		if bestRemote.eval.Score.Total >= localPick.eval.Score.Total {
			return RouteDecision{
				TargetPeerID:    bestRemote.node.PeerID,
				DisplayName:     bestRemote.node.DisplayName,
				TargetEndpoint:  bestRemote.node.EndpointURL,
				DiscoverySource: bestRemote.node.DiscoverySource,
				IsLocalFallback: false,
				ModelWarm:       bestRemote.warm,
				Score:           bestRemote.eval.Score.Total,
				ReasonCode:      "optimal_remote_peer",
				Candidates:      candidates,
			}, nil
		}
		return RouteDecision{
			TargetPeerID:    localPick.node.PeerID,
			DisplayName:     localPick.node.DisplayName,
			TargetEndpoint:  localPick.node.EndpointURL,
			DiscoverySource: localPick.node.DiscoverySource,
			IsLocalFallback: false,
			ModelWarm:       localPick.warm,
			Score:           localPick.eval.Score.Total,
			ReasonCode:      "local_higher_score",
			Candidates:      candidates,
		}, nil
	}

	if bestRemote != nil {
		return RouteDecision{
			TargetPeerID:    bestRemote.node.PeerID,
			DisplayName:     bestRemote.node.DisplayName,
			TargetEndpoint:  bestRemote.node.EndpointURL,
			DiscoverySource: bestRemote.node.DiscoverySource,
			IsLocalFallback: false,
			ModelWarm:       bestRemote.warm,
			Score:           bestRemote.eval.Score.Total,
			ReasonCode:      "optimal_remote_peer",
			Candidates:      candidates,
		}, nil
	}

	if localPick != nil {
		reason := "fallback_to_local"
		if len(r.peers) == 1 {
			reason = "local_only_node"
		}
		return RouteDecision{
			TargetPeerID:    localPick.node.PeerID,
			DisplayName:     localPick.node.DisplayName,
			TargetEndpoint:  localPick.node.EndpointURL,
			DiscoverySource: localPick.node.DiscoverySource,
			IsLocalFallback: true,
			ModelWarm:       localPick.warm,
			Score:           localPick.eval.Score.Total,
			ReasonCode:      reason,
			Candidates:      candidates,
		}, nil
	}

	return RouteDecision{
		ReasonCode: "no_eligible_peer",
		Candidates: candidates,
	}, ErrNoEligiblePeer
}

type candidatePick struct {
	node PeerNode
	eval CandidateEvaluation
	warm bool
}

func (r *MeshRouter) effectiveCircuitStateLocked(rec *peerRecord, now time.Time) CircuitState {
	if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Sub(rec.openedAt) >= r.cfg.OpenCooldown {
		return CircuitHalfOpen
	}
	return rec.circuitState
}

func (r *MeshRouter) evaluateCandidate(
	peer PeerNode,
	circuit CircuitState,
	req RouteRequest,
	maxRTT float64,
	now time.Time,
) (CandidateEvaluation, bool) {
	eval := CandidateEvaluation{
		PeerID:          peer.PeerID,
		DisplayName:     peer.DisplayName,
		IsLocal:         peer.IsLocal,
		DiscoverySource: peer.DiscoverySource,
		EndpointURL:     peer.EndpointURL,
		CircuitState:    circuit,
	}

	if slices.Contains(req.ExcludePeerIDs, peer.PeerID) {
		eval.RejectReason = "excluded_by_request"
		return eval, false
	}
	if !peer.Online {
		eval.RejectReason = "peer_offline"
		return eval, false
	}
	if !peer.IsLocal && !peer.LastSeenAt.IsZero() && now.Sub(peer.LastSeenAt) > r.cfg.PeerStaleTTL {
		eval.RejectReason = "heartbeat_stale"
		return eval, false
	}
	if !peer.IsLocal && circuit == CircuitOpen {
		eval.RejectReason = "circuit_open"
		return eval, false
	}
	if isPeerThermallyUnhealthy(peer.Telemetry) {
		eval.RejectReason = "thermal_throttled"
		return eval, false
	}
	if peer.Telemetry.Hardware.Memory.MemoryPressure == "critical" {
		eval.RejectReason = "memory_pressure_critical"
		return eval, false
	}
	if !peer.IsLocal && peer.RTTMs > maxRTT {
		eval.RejectReason = "rtt_exceeds_limit"
		return eval, false
	}

	wantModel := strings.TrimSpace(req.ModelID)
	modelWarm := wantModel == "" || containsModel(peer.LoadedModels, wantModel)
	modelAvail := modelWarm || containsModel(peer.AvailableModels, wantModel)

	freeBytes, totalBytes := freeAndTotalMemoryBytes(peer.Telemetry.Hardware)
	if !modelWarm {
		if !req.AllowColdLoad {
			eval.RejectReason = "model_not_loaded"
			return eval, false
		}
		if !modelAvail && len(peer.AvailableModels) > 0 {
			eval.RejectReason = "model_unavailable"
			return eval, false
		}
		if req.RequiredMemoryBytes > 0 && freeBytes < req.RequiredMemoryBytes {
			eval.RejectReason = "insufficient_vram_headroom"
			return eval, false
		}
	}

	breakdown := ScoreBreakdown{}

	// 1. Model readiness (0..35)
	if modelWarm {
		breakdown.ModelReadiness = 35.0
	} else {
		breakdown.ModelReadiness = 10.0
	}

	// 2. Free VRAM/unified memory headroom (0..25)
	if totalBytes > 0 {
		headroomRatio := clampFloat(float64(freeBytes)/float64(totalBytes), 0, 1)
		breakdown.MemoryHeadroom = round1(headroomRatio * 25.0)
	} else {
		breakdown.MemoryHeadroom = 10.0
	}

	// 3. Queue depth & slot availability (0..20)
	inf := peer.Telemetry.Inference
	queueScore := 20.0
	if inf.TotalSlots > 0 {
		busyRatio := clampFloat(float64(inf.ActiveSlots)/float64(inf.TotalSlots), 0, 1)
		queueScore -= busyRatio * 10.0
	}
	queueScore -= float64(inf.QueuedRequestsCount) * 4.5
	breakdown.QueueDepth = round1(clampFloat(queueScore, 0, 20))

	// 4. RTT latency score (0..15)
	effectiveRTT := peer.RTTMs
	if peer.IsLocal {
		effectiveRTT = 0
	}
	rttPenalty := clampFloat(effectiveRTT/max(1.0, maxRTT), 0, 1)
	breakdown.Latency = round1((1.0 - rttPenalty) * 15.0)

	// 5. Thermal health score (0..10)
	breakdown.ThermalHealth = round1(scoreThermalHealth(peer.Telemetry.Hardware.Thermal))

	// 6. Transport & locality preference bonus (0..8)
	switch {
	case peer.IsLocal && req.PreferLocal:
		breakdown.TransportBonus = 8.0
	case peer.DiscoverySource == DiscoverySourceMDNS:
		breakdown.TransportBonus = 5.0
	case peer.DiscoverySource == DiscoverySourceTailscale:
		breakdown.TransportBonus = 2.0
	}

	// Slight penalty while probing a HalfOpen circuit so healthy Closed peers win ties.
	halfOpenPenalty := 0.0
	if circuit == CircuitHalfOpen {
		halfOpenPenalty = 6.0
	}

	breakdown.Total = round1(max(0.0,
		breakdown.ModelReadiness+
			breakdown.MemoryHeadroom+
			breakdown.QueueDepth+
			breakdown.Latency+
			breakdown.ThermalHealth+
			breakdown.TransportBonus-
			halfOpenPenalty,
	))

	eval.Eligible = true
	eval.Score = breakdown
	return eval, modelWarm
}

func resolveBestEndpoint(peer PeerNode) (string, DiscoverySource, float64) {
	bestURL := strings.TrimSpace(peer.EndpointURL)
	bestSrc := peer.DiscoverySource
	bestRTT := peer.RTTMs

	for _, alt := range peer.AltEndpoints {
		u := strings.TrimSpace(alt.URL)
		if u == "" {
			continue
		}
		if bestURL == "" {
			bestURL, bestSrc, bestRTT = u, alt.Source, alt.RTTMs
			continue
		}
		// Prefer LAN mDNS over Tailscale when RTT is comparable or lower.
		if alt.RTTMs < bestRTT || (alt.Source == DiscoverySourceMDNS && bestSrc == DiscoverySourceTailscale && alt.RTTMs <= bestRTT+3.0) {
			bestURL, bestSrc, bestRTT = u, alt.Source, alt.RTTMs
		}
	}
	return bestURL, bestSrc, bestRTT
}

func isPeerThermallyUnhealthy(snap wire.SystemTelemetrySnapshot) bool {
	th := snap.Hardware.Thermal
	if th.Throttling {
		return true
	}
	if th.CpuSpeedLimitPct != nil && *th.CpuSpeedLimitPct < 90 {
		return true
	}
	if th.GpuTempC != nil && th.ThrottleTempC != nil && *th.GpuTempC >= *th.ThrottleTempC-4 {
		return true
	}
	if strings.EqualFold(th.State, "critical") {
		return true
	}
	diag := telemetry.DiagnoseBottleneck(snap.Hardware, snap.Inference)
	return diag.Kind == "thermal_throttled"
}

func scoreThermalHealth(th wire.SystemTelemetryThermal) float64 {
	score := 10.0
	switch strings.ToLower(strings.TrimSpace(th.State)) {
	case "fair":
		score -= 2.5
	case "serious":
		score -= 6.0
	case "critical":
		score = 0
	}
	if th.GpuTempC != nil && th.ThrottleTempC != nil && *th.ThrottleTempC > 0 {
		margin := *th.ThrottleTempC - *th.GpuTempC
		if margin < 12 {
			score -= (12 - margin) * 0.5
		}
	} else if th.SocTempC != nil && *th.SocTempC > 75 {
		score -= (*th.SocTempC - 75) * 0.25
	}
	return clampFloat(score, 0, 10)
}

func containsModel(models []string, target string) bool {
	for _, m := range models {
		if strings.EqualFold(strings.TrimSpace(m), target) {
			return true
		}
	}
	return false
}

func clonePeerNode(p PeerNode) PeerNode {
	cp := p
	if p.AltEndpoints != nil {
		cp.AltEndpoints = append([]PeerEndpoint(nil), p.AltEndpoints...)
	}
	if p.LoadedModels != nil {
		cp.LoadedModels = append([]string(nil), p.LoadedModels...)
	}
	if p.AvailableModels != nil {
		cp.AvailableModels = append([]string(nil), p.AvailableModels...)
	}
	return cp
}

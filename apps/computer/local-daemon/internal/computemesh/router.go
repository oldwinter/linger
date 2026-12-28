package computemesh

import (
	"encoding/json"
	"fmt"
	"math"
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
	defaultMaxPeers         = 1024
)

// RouterConfig controls peer freshness, circuit-breaker thresholds, and scoring weights.
type RouterConfig struct {
	// PeerStaleTTL marks peers older than this duration ineligible.
	PeerStaleTTL time.Duration
	// FailureThreshold is the number of consecutive failures required to open a peer's circuit breaker.
	FailureThreshold int
	// OpenCooldown is how long an open circuit stays open before allowing a half-open probe.
	OpenCooldown time.Duration
	// MaxPeers bounds the total number of tracked peers (defaults to 1024 when <= 0).
	MaxPeers int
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
	rttInvalid          bool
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
	if cfg.MaxPeers <= 0 {
		cfg.MaxPeers = defaultMaxPeers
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
	resolvedURL, resolvedSrc, resolvedRTT, validRTT := resolveBestEndpointWithValidity(peer)
	if !peer.IsLocal && resolvedURL == "" {
		return fmt.Errorf("%w: remote peer requires a non-empty endpoint", ErrInvalidPeer)
	}
	peer.EndpointURL = resolvedURL
	peer.DiscoverySource = resolvedSrc
	peer.RTTMs = resolvedRTT
	rttInvalid := !peer.IsLocal && !validRTT

	r.mu.Lock()
	defer r.mu.Unlock()
	if existing, ok := r.peers[peer.PeerID]; ok {
		existing.node = sanitizeClonedPeer(clonePeerNode(peer))
		existing.rttInvalid = rttInvalid
		if !peer.IsLocal && len(r.peers) > r.cfg.MaxPeers {
			now := r.now()
			for len(r.peers) > r.cfg.MaxPeers {
				if !r.evictOneRemotePeerLocked(now) {
					break
				}
			}
		}
		return nil
	}
	if len(r.peers) >= r.cfg.MaxPeers {
		now := r.now()
		for len(r.peers) >= r.cfg.MaxPeers {
			if !r.evictOneRemotePeerLocked(now) {
				break
			}
		}
		// Never evict local nodes; drop remote overflow when capacity is full of local peers.
		if !peer.IsLocal && len(r.peers) >= r.cfg.MaxPeers {
			return nil
		}
	}
	r.peers[peer.PeerID] = &peerRecord{
		node:         sanitizeClonedPeer(clonePeerNode(peer)),
		rttInvalid:   rttInvalid,
		circuitState: CircuitClosed,
	}
	return nil
}

// evictOneRemotePeerLocked removes one remote peer to keep r.peers bounded,
// preferring offline or stale peers first and then the oldest LastSeenAt.
// Local nodes are never evicted. It reports whether a remote peer was evicted.
func (r *MeshRouter) evictOneRemotePeerLocked(now time.Time) bool {
	var (
		victimID   string
		victimRank int
		victimSeen time.Time
	)
	for id, rec := range r.peers {
		if rec.node.IsLocal {
			continue
		}
		rank := 2 // healthy online remote
		switch {
		case !rec.node.Online:
			rank = 0
		case !rec.node.LastSeenAt.IsZero() && now.Sub(rec.node.LastSeenAt) > r.cfg.PeerStaleTTL:
			rank = 1
		}
		if victimID == "" ||
			rank < victimRank ||
			(rank == victimRank && (rec.node.LastSeenAt.Before(victimSeen) || (rec.node.LastSeenAt.Equal(victimSeen) && id < victimID))) {
			victimID = id
			victimRank = rank
			victimSeen = rec.node.LastSeenAt
		}
	}
	if victimID != "" {
		delete(r.peers, victimID)
		return true
	}
	return false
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
	rec.node.Telemetry = cloneTelemetrySnapshot(snap)
	rec.node.LastSeenAt = r.now()
	rec.node.Online = true
	if isValidRTT(rttMs) {
		rec.node.RTTMs = rttMs
		rec.rttInvalid = false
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
			anchor := rec.openedAt
			if now.Before(anchor) {
				anchor = now
			}
			until := anchor.Add(r.cfg.OpenCooldown)
			opensUntil = &until
		}
		out = append(out, PeerRuntimeStatus{
			PeerNode:            clonePeerNode(rec.node),
			CircuitState:        state,
			ConsecutiveFailures: rec.consecutiveFailures,
			CircuitOpensUntil:   opensUntil,
			FreeMemoryBytes:     freeBytes,
			TotalMemoryBytes:    totalBytes,
			ActiveQueueDepth:    saturatingAddUint64(rec.node.Telemetry.Inference.QueuedRequestsCount, rec.node.Telemetry.Inference.ActiveRequestsCount),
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
	now := r.now()
	if r.hasFutureOpenCircuitLocked(now) {
		r.mu.RUnlock()
		r.reanchorOpenCircuits()
		r.mu.RLock()
		now = r.now()
	}
	defer r.mu.RUnlock()

	maxRTT := req.MaxAcceptableRTTMs
	if !isFinite(maxRTT) || maxRTT <= 0 {
		maxRTT = defaultMaxRTTMs
	}

	candidates := make([]CandidateEvaluation, 0, len(r.peers))
	var bestRemote *candidatePick
	var localPick *candidatePick
	hasRemotePeer := false

	for _, rec := range r.peers {
		if !rec.node.IsLocal {
			hasRemotePeer = true
		}
		state := r.effectiveCircuitStateLocked(rec, now)
		peer := rec.node
		if !peer.IsLocal && rec.rttInvalid {
			peer.RTTMs = math.NaN()
		}
		eval, warm := r.evaluateCandidate(peer, state, req, maxRTT, now)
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
			if isBetterCandidate(pick, localPick) {
				localPick = pick
			}
		} else if isBetterCandidate(pick, bestRemote) {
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
		if !hasRemotePeer {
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

func isBetterCandidate(a, b *candidatePick) bool {
	if b == nil {
		return true
	}
	if a.eval.Score.Total != b.eval.Score.Total {
		return a.eval.Score.Total > b.eval.Score.Total
	}
	return a.node.PeerID < b.node.PeerID
}

func (r *MeshRouter) hasFutureOpenCircuitLocked(now time.Time) bool {
	for _, rec := range r.peers {
		if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Before(rec.openedAt) {
			return true
		}
	}
	return false
}

func (r *MeshRouter) reanchorOpenCircuits() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	for _, rec := range r.peers {
		if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Before(rec.openedAt) {
			rec.openedAt = now
		}
	}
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

	if containsTrimmedID(req.ExcludePeerIDs, peer.PeerID) {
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
	if strings.EqualFold(strings.TrimSpace(peer.Telemetry.Hardware.Memory.MemoryPressure), "critical") {
		eval.RejectReason = "memory_pressure_critical"
		return eval, false
	}
	if !peer.IsLocal {
		if !isValidRTT(peer.RTTMs) {
			eval.RejectReason = "invalid_rtt"
			return eval, false
		}
		if !isFinite(maxRTT) || maxRTT <= 0 {
			maxRTT = defaultMaxRTTMs
		}
		if peer.RTTMs > maxRTT {
			eval.RejectReason = "rtt_exceeds_limit"
			return eval, false
		}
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
	u, src, rtt, _ := resolveBestEndpointWithValidity(peer)
	return u, src, rtt
}

func resolveBestEndpointWithValidity(peer PeerNode) (string, DiscoverySource, float64, bool) {
	bestURL := strings.TrimSpace(peer.EndpointURL)
	bestSrc := peer.DiscoverySource
	bestRTT := math.Inf(1)
	hasValidRTT := false
	if bestURL != "" && isValidRTT(peer.RTTMs) {
		bestRTT = peer.RTTMs
		hasValidRTT = true
	}

	for _, alt := range peer.AltEndpoints {
		u := strings.TrimSpace(alt.URL)
		if u == "" {
			continue
		}
		altValid := isValidRTT(alt.RTTMs)
		altRTT := math.Inf(1)
		if altValid {
			altRTT = alt.RTTMs
		}
		if bestURL == "" {
			bestURL, bestSrc, bestRTT, hasValidRTT = u, alt.Source, altRTT, altValid
			continue
		}
		// Prefer LAN mDNS over Tailscale when RTT is comparable or lower.
		preferMDNS := alt.Source == DiscoverySourceMDNS && bestSrc == DiscoverySourceTailscale &&
			((altValid && (!hasValidRTT || altRTT <= bestRTT+3.0)) || (!hasValidRTT && !altValid))
		if altRTT < bestRTT || preferMDNS {
			bestURL, bestSrc, bestRTT, hasValidRTT = u, alt.Source, altRTT, altValid
		}
	}
	if !hasValidRTT {
		return bestURL, bestSrc, 0, false
	}
	return bestURL, bestSrc, bestRTT, true
}

func sanitizeClonedPeer(p PeerNode) PeerNode {
	for i := range p.AltEndpoints {
		if !isFinite(p.AltEndpoints[i].RTTMs) {
			p.AltEndpoints[i].RTTMs = -1
		}
	}
	return p
}

func isValidRTT(rttMs float64) bool {
	return isFiniteNonNegative(rttMs)
}

func containsTrimmedID(ids []string, target string) bool {
	for _, id := range ids {
		if strings.TrimSpace(id) == target {
			return true
		}
	}
	return false
}

func sanitizeThermalForDiagnosis(th wire.SystemTelemetryThermal) wire.SystemTelemetryThermal {
	if th.CpuSpeedLimitPct != nil && !isFiniteNonNegative(*th.CpuSpeedLimitPct) {
		th.CpuSpeedLimitPct = nil
	}
	if th.GpuTempC == nil || th.ThrottleTempC == nil ||
		!isFinite(*th.GpuTempC) || !isFinite(*th.ThrottleTempC) || *th.ThrottleTempC <= 0 {
		th.GpuTempC = nil
		th.ThrottleTempC = nil
	}
	return th
}

func isPeerThermallyUnhealthy(snap wire.SystemTelemetrySnapshot) bool {
	th := snap.Hardware.Thermal
	if th.Throttling {
		return true
	}
	if th.CpuSpeedLimitPct != nil && isFiniteNonNegative(*th.CpuSpeedLimitPct) && *th.CpuSpeedLimitPct < 90 {
		return true
	}
	if th.GpuTempC != nil && th.ThrottleTempC != nil &&
		isFinite(*th.GpuTempC) && isFinite(*th.ThrottleTempC) &&
		*th.ThrottleTempC > 0 && *th.GpuTempC >= *th.ThrottleTempC-4 {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(th.State), "critical") {
		return true
	}
	hw := snap.Hardware
	hw.Thermal = sanitizeThermalForDiagnosis(th)
	diag := telemetry.DiagnoseBottleneck(hw, snap.Inference)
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
	if th.GpuTempC != nil && th.ThrottleTempC != nil &&
		isFinite(*th.GpuTempC) && isFinite(*th.ThrottleTempC) && *th.ThrottleTempC > 0 {
		margin := *th.ThrottleTempC - *th.GpuTempC
		if margin < 12 {
			score -= (12 - margin) * 0.5
		}
	} else if th.SocTempC != nil && isFinite(*th.SocTempC) && *th.SocTempC > 75 {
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
	cp.Telemetry = cloneTelemetrySnapshot(p.Telemetry)
	return cp
}

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneTelemetrySnapshot(s wire.SystemTelemetrySnapshot) wire.SystemTelemetrySnapshot {
	cp := s
	cp.SampleIntervalMs = clonePtr(s.SampleIntervalMs)

	// Hardware
	cp.Hardware.GpuCoreCount = clonePtr(s.Hardware.GpuCoreCount)
	cp.Hardware.AneCores = clonePtr(s.Hardware.AneCores)

	cp.Hardware.Memory.RecommendedWorkingSetBytes = clonePtr(s.Hardware.Memory.RecommendedWorkingSetBytes)
	cp.Hardware.Memory.PinnedRetrievalBytes = clonePtr(s.Hardware.Memory.PinnedRetrievalBytes)
	cp.Hardware.Memory.MultimodalBytes = clonePtr(s.Hardware.Memory.MultimodalBytes)
	cp.Hardware.Memory.VoiceBytes = clonePtr(s.Hardware.Memory.VoiceBytes)
	cp.Hardware.Memory.OsWiredBytes = clonePtr(s.Hardware.Memory.OsWiredBytes)
	cp.Hardware.Memory.CompressedBytes = clonePtr(s.Hardware.Memory.CompressedBytes)
	cp.Hardware.Memory.VramTotalBytes = clonePtr(s.Hardware.Memory.VramTotalBytes)
	cp.Hardware.Memory.VramUsedBytes = clonePtr(s.Hardware.Memory.VramUsedBytes)
	cp.Hardware.Memory.VramFreeBytes = clonePtr(s.Hardware.Memory.VramFreeBytes)
	cp.Hardware.Memory.SwapUsedBytes = clonePtr(s.Hardware.Memory.SwapUsedBytes)
	cp.Hardware.Memory.SwapTotalBytes = clonePtr(s.Hardware.Memory.SwapTotalBytes)
	cp.Hardware.Memory.SwapIoMbS = clonePtr(s.Hardware.Memory.SwapIoMbS)

	cp.Hardware.Bandwidth.EffectiveDecodeGbS = clonePtr(s.Hardware.Bandwidth.EffectiveDecodeGbS)
	cp.Hardware.Bandwidth.TheoreticalGbS = clonePtr(s.Hardware.Bandwidth.TheoreticalGbS)
	cp.Hardware.Bandwidth.UtilizationPct = clonePtr(s.Hardware.Bandwidth.UtilizationPct)

	cp.Hardware.Disk.TotalBytes = clonePtr(s.Hardware.Disk.TotalBytes)
	cp.Hardware.Disk.FreeBytes = clonePtr(s.Hardware.Disk.FreeBytes)
	cp.Hardware.Disk.ModelCacheBytes = clonePtr(s.Hardware.Disk.ModelCacheBytes)
	cp.Hardware.Disk.ReadMbS = clonePtr(s.Hardware.Disk.ReadMbS)
	cp.Hardware.Disk.WriteMbS = clonePtr(s.Hardware.Disk.WriteMbS)

	cp.Hardware.Cpu.LogicalThreads = clonePtr(s.Hardware.Cpu.LogicalThreads)
	cp.Hardware.Cpu.LoadPct = clonePtr(s.Hardware.Cpu.LoadPct)
	if s.Hardware.Cpu.LoadAvg != nil {
		cp.Hardware.Cpu.LoadAvg = append([]float64(nil), s.Hardware.Cpu.LoadAvg...)
	}
	if s.Hardware.Cpu.Clusters != nil {
		clusters := make([]wire.SystemTelemetryCpuCluster, len(s.Hardware.Cpu.Clusters))
		for i, cl := range s.Hardware.Cpu.Clusters {
			cl.LoadPct = clonePtr(cl.LoadPct)
			cl.FreqGhz = clonePtr(cl.FreqGhz)
			clusters[i] = cl
		}
		cp.Hardware.Cpu.Clusters = clusters
	}

	cp.Hardware.Gpu.UtilPct = clonePtr(s.Hardware.Gpu.UtilPct)
	cp.Hardware.Gpu.RendererPct = clonePtr(s.Hardware.Gpu.RendererPct)
	cp.Hardware.Gpu.TilerPct = clonePtr(s.Hardware.Gpu.TilerPct)
	cp.Hardware.Gpu.AllocSystemBytes = clonePtr(s.Hardware.Gpu.AllocSystemBytes)
	cp.Hardware.Gpu.InUseSystemBytes = clonePtr(s.Hardware.Gpu.InUseSystemBytes)
	cp.Hardware.Gpu.FreqMhz = clonePtr(s.Hardware.Gpu.FreqMhz)
	cp.Hardware.Gpu.MaxFreqMhz = clonePtr(s.Hardware.Gpu.MaxFreqMhz)
	cp.Hardware.Gpu.AneUtilPct = clonePtr(s.Hardware.Gpu.AneUtilPct)

	cp.Hardware.Power.PackageW = clonePtr(s.Hardware.Power.PackageW)
	cp.Hardware.Power.LimitW = clonePtr(s.Hardware.Power.LimitW)
	cp.Hardware.Power.CpuW = clonePtr(s.Hardware.Power.CpuW)
	cp.Hardware.Power.GpuW = clonePtr(s.Hardware.Power.GpuW)
	cp.Hardware.Power.AneW = clonePtr(s.Hardware.Power.AneW)

	cp.Hardware.Thermal.SocTempC = clonePtr(s.Hardware.Thermal.SocTempC)
	cp.Hardware.Thermal.GpuTempC = clonePtr(s.Hardware.Thermal.GpuTempC)
	cp.Hardware.Thermal.ThrottleTempC = clonePtr(s.Hardware.Thermal.ThrottleTempC)
	cp.Hardware.Thermal.CpuSpeedLimitPct = clonePtr(s.Hardware.Thermal.CpuSpeedLimitPct)
	cp.Hardware.Thermal.FanRpm = clonePtr(s.Hardware.Thermal.FanRpm)
	cp.Hardware.Thermal.FanMaxRpm = clonePtr(s.Hardware.Thermal.FanMaxRpm)
	cp.Hardware.Thermal.FanPct = clonePtr(s.Hardware.Thermal.FanPct)

	// Inference
	cp.Inference.TtftLiveMs = clonePtr(s.Inference.TtftLiveMs)
	cp.Inference.TtftP50Ms = clonePtr(s.Inference.TtftP50Ms)
	cp.Inference.TtftP95Ms = clonePtr(s.Inference.TtftP95Ms)
	cp.Inference.TheoreticalDecodeCeilingTokS = clonePtr(s.Inference.TheoreticalDecodeCeilingTokS)
	cp.Inference.BandwidthEfficiencyPct = clonePtr(s.Inference.BandwidthEfficiencyPct)
	cp.Inference.RequestsDeferred = clonePtr(s.Inference.RequestsDeferred)
	cp.Inference.KvCacheUsedPct = clonePtr(s.Inference.KvCacheUsedPct)
	cp.Inference.KvCacheUsageRatio = clonePtr(s.Inference.KvCacheUsageRatio)
	cp.Inference.PrefixCacheHitRatePct = clonePtr(s.Inference.PrefixCacheHitRatePct)
	cp.Inference.Bottleneck.DominantFactorPct = clonePtr(s.Inference.Bottleneck.DominantFactorPct)

	if s.Inference.LoadedModels != nil {
		models := make([]wire.SystemTelemetryLoadedModel, len(s.Inference.LoadedModels))
		for i, m := range s.Inference.LoadedModels {
			m.KvBytes = clonePtr(m.KvBytes)
			m.RamBytes = clonePtr(m.RamBytes)
			m.KeepAliveRemainingSec = clonePtr(m.KeepAliveRemainingSec)
			m.WarmDecodeTokS = clonePtr(m.WarmDecodeTokS)
			m.WarmPrefillTokS = clonePtr(m.WarmPrefillTokS)
			m.TrainedContextTokens = clonePtr(m.TrainedContextTokens)
			m.KvCacheUsageRatio = clonePtr(m.KvCacheUsageRatio)
			m.RequestsDeferred = clonePtr(m.RequestsDeferred)
			m.HotCacheUsedBytes = clonePtr(m.HotCacheUsedBytes)
			m.HotCacheMaxBytes = clonePtr(m.HotCacheMaxBytes)
			m.PagedSsdCacheUsedBytes = clonePtr(m.PagedSsdCacheUsedBytes)
			m.PagedSsdCacheMaxBytes = clonePtr(m.PagedSsdCacheMaxBytes)
			m.CacheEfficiency = clonePtr(m.CacheEfficiency)
			m.AvgPrefillTps = clonePtr(m.AvgPrefillTps)
			m.AvgGenerationTps = clonePtr(m.AvgGenerationTps)
			m.AnePrefillAvailable = clonePtr(m.AnePrefillAvailable)
			m.NativeKernelActive = clonePtr(m.NativeKernelActive)
			m.CustomKernelsAvailable = clonePtr(m.CustomKernelsAvailable)
			m.CustomKernelsTotal = clonePtr(m.CustomKernelsTotal)
			m.WaitingRequests = clonePtr(m.WaitingRequests)
			m.PrefillingRequests = clonePtr(m.PrefillingRequests)
			m.GeneratingRequests = clonePtr(m.GeneratingRequests)
			m.PreflightRejections = clonePtr(m.PreflightRejections)
			m.OldestActiveSeconds = clonePtr(m.OldestActiveSeconds)
			m.Stalled = clonePtr(m.Stalled)
			m.MemoryGuardGb = clonePtr(m.MemoryGuardGb)
			models[i] = m
		}
		cp.Inference.LoadedModels = models
	}
	if s.Inference.Slots != nil {
		slots := make([]wire.SystemTelemetrySlot, len(s.Inference.Slots))
		for i, sl := range s.Inference.Slots {
			sl.NCtx = clonePtr(sl.NCtx)
			sl.PromptTokens = clonePtr(sl.PromptTokens)
			sl.PromptProcessed = clonePtr(sl.PromptProcessed)
			sl.CachedPromptTokens = clonePtr(sl.CachedPromptTokens)
			sl.DecodedTokens = clonePtr(sl.DecodedTokens)
			sl.LiveDecodeTokS = clonePtr(sl.LiveDecodeTokS)
			slots[i] = sl
		}
		cp.Inference.Slots = slots
	}
	if s.Inference.Requests != nil {
		reqs := make([]wire.SystemTelemetryRequest, len(s.Inference.Requests))
		for i, req := range s.Inference.Requests {
			req.SlotID = clonePtr(req.SlotID)
			req.TtftMs = clonePtr(req.TtftMs)
			req.LiveDecodeTokS = clonePtr(req.LiveDecodeTokS)
			req.ContextUsedPct = clonePtr(req.ContextUsedPct)
			req.CompletedAtMs = clonePtr(req.CompletedAtMs)
			reqs[i] = req
		}
		cp.Inference.Requests = reqs
	}

	cp.HistoryDelta = clonePtr(s.HistoryDelta)
	if s.History != nil {
		history := make([]wire.SystemTelemetryHistorySample, len(s.History))
		for i, h := range s.History {
			h.TtftMs = clonePtr(h.TtftMs)
			h.SwapUsedBytes = clonePtr(h.SwapUsedBytes)
			h.GpuUtilPct = clonePtr(h.GpuUtilPct)
			h.SystemPowerW = clonePtr(h.SystemPowerW)
			h.GpuTempC = clonePtr(h.GpuTempC)
			history[i] = h
		}
		cp.History = history
	}

	cp.EventsDelta = clonePtr(s.EventsDelta)
	if s.Events != nil {
		events := make([]wire.SystemTelemetryEvent, len(s.Events))
		for i, ev := range s.Events {
			if ev.Detail != nil {
				ev.Detail = append(json.RawMessage(nil), ev.Detail...)
			}
			events[i] = ev
		}
		cp.Events = events
	}

	return cp
}

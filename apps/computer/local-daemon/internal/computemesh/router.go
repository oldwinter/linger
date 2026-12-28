package computemesh

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/url"
	"reflect"
	"sort"
	"strconv"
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
	// HalfOpenProbeTimeout bounds how long an unconfirmed half-open probe reservation stays active
	// before another probe is permitted (defaults to OpenCooldown when <= 0).
	HalfOpenProbeTimeout time.Duration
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
	node                  PeerNode
	endpoints             []PeerEndpoint
	lastValidRTTAt        time.Time
	circuitState          CircuitState
	consecutiveFailures   int
	openedAt              time.Time
	halfOpenProbeInFlight bool
	halfOpenProbeSince    time.Time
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
	if cfg.HalfOpenProbeTimeout <= 0 {
		cfg.HalfOpenProbeTimeout = cfg.OpenCooldown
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
	// Resolve fastest reachable valid endpoint when AltEndpoints are supplied (e.g., LAN mDNS + Tailscale).
	endpoints := collectPeerEndpoints(peer)
	if !peer.IsLocal && len(endpoints) == 0 {
		return fmt.Errorf("%w: remote peer requires a valid endpoint URL", ErrInvalidPeer)
	}
	resolvedURL, resolvedSrc, resolvedRTT, validRTT := resolveEndpointFromList(
		endpoints,
		math.Inf(1),
		strings.TrimSpace(peer.EndpointURL),
		peer.DiscoverySource,
	)
	if !peer.IsLocal && resolvedURL == "" {
		return fmt.Errorf("%w: remote peer requires a valid endpoint URL", ErrInvalidPeer)
	}
	peer.EndpointURL = resolvedURL
	peer.DiscoverySource = resolvedSrc
	peer.RTTMs = resolvedRTT
	peer.RTTInvalid = !peer.IsLocal && !validRTT
	var lastValidRTTAt time.Time
	if !peer.IsLocal && validRTT {
		lastValidRTTAt = peer.LastSeenAt
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if existing, ok := r.peers[peer.PeerID]; ok {
		existing.node = sanitizeClonedPeer(clonePeerNode(peer))
		existing.endpoints = clonePeerEndpoints(endpoints)
		existing.lastValidRTTAt = lastValidRTTAt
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
		node:           sanitizeClonedPeer(clonePeerNode(peer)),
		endpoints:      clonePeerEndpoints(endpoints),
		lastValidRTTAt: lastValidRTTAt,
		circuitState:   CircuitClosed,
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
	now := r.now()
	rec.node.Telemetry = cloneTelemetrySnapshot(snap)
	rec.node.LastSeenAt = now
	rec.node.Online = true
	if isValidRTT(rttMs) {
		rec.node.RTTMs = rttMs
		rec.node.RTTInvalid = false
		if !rec.node.IsLocal {
			rec.lastValidRTTAt = now
			updateActiveEndpointRTT(rec, rttMs)
		}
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
	rec.halfOpenProbeInFlight = false
	rec.halfOpenProbeSince = time.Time{}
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
	r.reanchorCircuitsLocked(now)
	effective := r.effectiveCircuitStateLocked(rec, now)
	rec.halfOpenProbeInFlight = false
	rec.halfOpenProbeSince = time.Time{}
	rec.consecutiveFailures++
	if effective == CircuitHalfOpen || rec.consecutiveFailures >= r.cfg.FailureThreshold {
		rec.circuitState = CircuitOpen
		rec.openedAt = now
	}
	return rec.circuitState
}

// SnapshotPeers returns a deterministic snapshot of all peers and their circuit-breaker state.
func (r *MeshRouter) SnapshotPeers() []PeerRuntimeStatus {
	now := r.lockReadWithReanchoredCircuits()
	defer r.mu.RUnlock()
	out := make([]PeerRuntimeStatus, 0, len(r.peers))
	for _, rec := range r.peers {
		state := r.effectiveCircuitStateLocked(rec, now)
		freeBytes, totalBytes := freeAndTotalMemoryBytes(rec.node.Telemetry.Hardware)
		var opensUntil *time.Time
		if state == CircuitOpen && !rec.openedAt.IsZero() {
			until := rec.openedAt.Add(r.cfg.OpenCooldown)
			opensUntil = &until
		}
		nodeSnap := clonePeerNode(rec.node)
		if !rec.node.IsLocal && !rec.lastValidRTTAt.IsZero() && now.Sub(rec.lastValidRTTAt) > r.cfg.PeerStaleTTL {
			nodeSnap.RTTInvalid = true
		}
		out = append(out, PeerRuntimeStatus{
			PeerNode:            nodeSnap,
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

// SelectFailoverPeer selects the highest-scoring eligible remote peer whose
// circuit breaker is currently closed, using the router's clock, freshness TTL,
// RTT/URL validation, thermal/memory checks, and score ranking. It is strictly
// read-only with respect to half-open probe reservations (it never picks local
// nodes or half-open circuits).
func (r *MeshRouter) SelectFailoverPeer() (RouteDecision, bool) {
	now := r.lockReadWithReanchoredCircuits()
	defer r.mu.RUnlock()

	req := RouteRequest{AllowColdLoad: true}
	candidates := make([]CandidateEvaluation, 0, len(r.peers))
	var bestRemote *candidatePick

	for _, rec := range r.peers {
		if rec.node.IsLocal {
			continue
		}
		state := r.effectiveCircuitStateLocked(rec, now)
		if state != CircuitClosed {
			reject := "circuit_open"
			if state == CircuitHalfOpen {
				reject = "circuit_half_open"
			}
			candidates = append(candidates, CandidateEvaluation{
				PeerID:          rec.node.PeerID,
				DisplayName:     rec.node.DisplayName,
				IsLocal:         false,
				DiscoverySource: rec.node.DiscoverySource,
				EndpointURL:     rec.node.EndpointURL,
				Eligible:        false,
				RejectReason:    reject,
				CircuitState:    state,
			})
			continue
		}
		resolvedNode, eval, warm := r.evaluateRecordLocked(rec, state, req, defaultMaxRTTMs, now, true)
		candidates = append(candidates, eval)
		if !eval.Eligible {
			continue
		}
		pick := &candidatePick{
			node: resolvedNode,
			eval: eval,
			warm: warm,
		}
		if isBetterCandidate(pick, bestRemote) {
			bestRemote = pick
		}
	}

	sortCandidates(candidates)
	if bestRemote == nil {
		return RouteDecision{
			ReasonCode: "no_eligible_peer",
			Candidates: candidates,
		}, false
	}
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
	}, true
}

// SelectPeer scores every known peer against req and selects the best eligible
// remote or local target, falling back cleanly to the local machine when remote
// peers are unavailable or circuit-broken. Winning half-open probes are reserved
// atomically so at most one probe is in flight per peer at a time.
func (r *MeshRouter) SelectPeer(req RouteRequest) (RouteDecision, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	now := r.now()
	r.reanchorCircuitsLocked(now)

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
		resolvedNode, eval, warm := r.evaluateRecordLocked(rec, state, req, maxRTT, now, false)
		candidates = append(candidates, eval)
		if !eval.Eligible {
			continue
		}
		pick := &candidatePick{
			node: resolvedNode,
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

	sortCandidates(candidates)

	reserveIfHalfOpen := func(pick *candidatePick) {
		if pick == nil || pick.node.IsLocal || pick.eval.CircuitState != CircuitHalfOpen {
			return
		}
		if rec, ok := r.peers[pick.node.PeerID]; ok {
			rec.halfOpenProbeInFlight = true
			rec.halfOpenProbeSince = now
		}
	}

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
			reserveIfHalfOpen(bestRemote)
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
		reserveIfHalfOpen(bestRemote)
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

func sortCandidates(candidates []CandidateEvaluation) {
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].Eligible != candidates[j].Eligible {
			return candidates[i].Eligible
		}
		if candidates[i].Score.Total != candidates[j].Score.Total {
			return candidates[i].Score.Total > candidates[j].Score.Total
		}
		return candidates[i].PeerID < candidates[j].PeerID
	})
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

func (r *MeshRouter) lockReadWithReanchoredCircuits() time.Time {
	r.mu.RLock()
	now := r.now()
	if r.hasFutureCircuitAnchorLocked(now) {
		r.mu.RUnlock()
		r.mu.Lock()
		r.reanchorCircuitsLocked(r.now())
		r.mu.Unlock()
		r.mu.RLock()
		now = r.now()
	}
	return now
}

func (r *MeshRouter) hasFutureCircuitAnchorLocked(now time.Time) bool {
	for _, rec := range r.peers {
		if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Before(rec.openedAt) {
			return true
		}
		if rec.halfOpenProbeInFlight && !rec.halfOpenProbeSince.IsZero() && now.Before(rec.halfOpenProbeSince) {
			return true
		}
		if !rec.node.IsLocal && !rec.lastValidRTTAt.IsZero() && now.Before(rec.lastValidRTTAt) {
			return true
		}
	}
	return false
}

func (r *MeshRouter) reanchorCircuitsLocked(now time.Time) {
	for _, rec := range r.peers {
		if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Before(rec.openedAt) {
			rec.openedAt = now
			rec.halfOpenProbeInFlight = false
			rec.halfOpenProbeSince = time.Time{}
		}
		if rec.halfOpenProbeInFlight && !rec.halfOpenProbeSince.IsZero() && now.Before(rec.halfOpenProbeSince) {
			rec.halfOpenProbeSince = now
		}
		if !rec.node.IsLocal && !rec.lastValidRTTAt.IsZero() && now.Before(rec.lastValidRTTAt) {
			rec.lastValidRTTAt = now
		}
	}
}

func (r *MeshRouter) effectiveCircuitStateLocked(rec *peerRecord, now time.Time) CircuitState {
	if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Sub(rec.openedAt) >= r.cfg.OpenCooldown {
		return CircuitHalfOpen
	}
	return rec.circuitState
}

func (r *MeshRouter) halfOpenProbeActiveLocked(rec *peerRecord, now time.Time) bool {
	if !rec.halfOpenProbeInFlight || rec.halfOpenProbeSince.IsZero() {
		return false
	}
	if now.Before(rec.halfOpenProbeSince) {
		return true
	}
	return now.Sub(rec.halfOpenProbeSince) < r.cfg.HalfOpenProbeTimeout
}

func (r *MeshRouter) evaluateRecordLocked(
	rec *peerRecord,
	circuit CircuitState,
	req RouteRequest,
	maxRTT float64,
	now time.Time,
	requirePositiveMeasuredHeadroom bool,
) (PeerNode, CandidateEvaluation, bool) {
	peer := rec.node
	if !isFinite(maxRTT) || maxRTT <= 0 {
		maxRTT = defaultMaxRTTMs
	}
	if !peer.IsLocal {
		if circuit == CircuitHalfOpen && r.halfOpenProbeActiveLocked(rec, now) {
			return peer, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    "half_open_probe_in_flight",
			}, false
		}
		// Resolve best valid in-cap endpoint before scoring so transport preference
		// applies strictly among endpoints within maxRTT.
		endpoints := rec.endpoints
		if len(endpoints) == 0 {
			endpoints = collectPeerEndpoints(peer)
		}
		if len(endpoints) == 0 {
			return peer, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    "invalid_endpoint",
			}, false
		}
		if !rec.lastValidRTTAt.IsZero() && now.Sub(rec.lastValidRTTAt) > r.cfg.PeerStaleTTL {
			return peer, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    "rtt_stale",
			}, false
		}
		if peer.RTTInvalid {
			return peer, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    "invalid_rtt",
			}, false
		}
		inCapURL, inCapSrc, inCapRTT, inCapOK := resolveEndpointFromList(
			endpoints,
			maxRTT,
			peer.EndpointURL,
			peer.DiscoverySource,
		)
		if !inCapOK {
			_, _, _, anyValidRTT := resolveEndpointFromList(
				endpoints,
				math.Inf(1),
				peer.EndpointURL,
				peer.DiscoverySource,
			)
			reject := "rtt_exceeds_limit"
			if !anyValidRTT {
				reject = "invalid_rtt"
			}
			return peer, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    reject,
			}, false
		}
		peer.EndpointURL = inCapURL
		peer.DiscoverySource = inCapSrc
		peer.RTTMs = inCapRTT
	}

	eval, warm := r.evaluateCandidateWithOptions(peer, circuit, req, maxRTT, now, requirePositiveMeasuredHeadroom)
	return peer, eval, warm
}

func (r *MeshRouter) evaluateCandidate(
	peer PeerNode,
	circuit CircuitState,
	req RouteRequest,
	maxRTT float64,
	now time.Time,
) (CandidateEvaluation, bool) {
	return r.evaluateCandidateWithOptions(peer, circuit, req, maxRTT, now, false)
}

func (r *MeshRouter) evaluateCandidateWithOptions(
	peer PeerNode,
	circuit CircuitState,
	req RouteRequest,
	maxRTT float64,
	now time.Time,
	requirePositiveMeasuredHeadroom bool,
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
		if !isValidEndpointURL(peer.EndpointURL) {
			eval.RejectReason = "invalid_endpoint"
			return eval, false
		}
		if peer.RTTInvalid || !isValidRTT(peer.RTTMs) {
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
	if requirePositiveMeasuredHeadroom && hasZeroMeasuredHeadroom(peer.Telemetry.Hardware, freeBytes, totalBytes) {
		eval.RejectReason = "insufficient_vram_headroom"
		return eval, false
	}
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

func hasZeroMeasuredHeadroom(hw wire.SystemTelemetryHardware, freeBytes, totalBytes uint64) bool {
	if totalBytes > 0 && freeBytes == 0 {
		return true
	}
	if isDiscreteArchitecture(hw.Architecture) && hw.Memory.VramFreeBytes != nil && *hw.Memory.VramFreeBytes == 0 {
		return true
	}
	return false
}

func isValidEndpointURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if u.User != nil {
		return false
	}
	host := u.Hostname()
	if host == "" || strings.ContainsAny(host, " \t\r\n[]") {
		return false
	}
	if strings.HasSuffix(u.Host, ":") {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return false
		}
	}
	if strings.Contains(u.Host, ":") {
		if _, _, err := net.SplitHostPort(u.Host); err != nil {
			if ip := net.ParseIP(strings.Trim(u.Host, "[]")); ip == nil {
				return false
			}
		}
	}
	return true
}

func collectPeerEndpoints(peer PeerNode) []PeerEndpoint {
	out := make([]PeerEndpoint, 0, 1+len(peer.AltEndpoints))
	add := func(src DiscoverySource, rawURL string, rtt float64, markedInvalid bool) {
		u := strings.TrimSpace(rawURL)
		if u == "" {
			return
		}
		if !peer.IsLocal && !isValidEndpointURL(u) {
			return
		}
		storedRTT := -1.0
		if !markedInvalid && isValidRTT(rtt) {
			storedRTT = rtt
		}
		for i := range out {
			if out[i].URL == u && out[i].Source == src {
				if isValidRTT(storedRTT) && (!isValidRTT(out[i].RTTMs) || storedRTT < out[i].RTTMs) {
					out[i].RTTMs = storedRTT
				}
				return
			}
		}
		out = append(out, PeerEndpoint{
			Source: src,
			URL:    u,
			RTTMs:  storedRTT,
		})
	}
	add(peer.DiscoverySource, peer.EndpointURL, peer.RTTMs, peer.RTTInvalid)
	for _, alt := range peer.AltEndpoints {
		add(alt.Source, alt.URL, alt.RTTMs, false)
	}
	return out
}

func clonePeerEndpoints(eps []PeerEndpoint) []PeerEndpoint {
	if eps == nil {
		return nil
	}
	return append([]PeerEndpoint(nil), eps...)
}

func updateActiveEndpointRTT(rec *peerRecord, rttMs float64) {
	updated := false
	for i := range rec.endpoints {
		if rec.endpoints[i].URL == rec.node.EndpointURL && rec.endpoints[i].Source == rec.node.DiscoverySource {
			rec.endpoints[i].RTTMs = rttMs
			updated = true
		}
	}
	if !updated {
		for i := range rec.endpoints {
			if rec.endpoints[i].URL == rec.node.EndpointURL {
				rec.endpoints[i].RTTMs = rttMs
				updated = true
			}
		}
	}
	if !updated && isValidEndpointURL(rec.node.EndpointURL) {
		rec.endpoints = append(rec.endpoints, PeerEndpoint{
			Source: rec.node.DiscoverySource,
			URL:    rec.node.EndpointURL,
			RTTMs:  rttMs,
		})
	}
}

func resolveBestEndpoint(peer PeerNode) (string, DiscoverySource, float64) {
	endpoints := collectPeerEndpoints(peer)
	u, src, rtt, _ := resolveEndpointFromList(
		endpoints,
		math.Inf(1),
		strings.TrimSpace(peer.EndpointURL),
		peer.DiscoverySource,
	)
	return u, src, rtt
}

func resolveEndpointFromList(
	endpoints []PeerEndpoint,
	maxRTT float64,
	preferURL string,
	preferSrc DiscoverySource,
) (string, DiscoverySource, float64, bool) {
	if len(endpoints) == 0 {
		return "", preferSrc, 0, false
	}

	isBetterInCap := func(a, b PeerEndpoint) bool {
		if a.RTTMs != b.RTTMs {
			return a.RTTMs < b.RTTMs
		}
		aPref := a.URL == preferURL && a.Source == preferSrc
		bPref := b.URL == preferURL && b.Source == preferSrc
		if aPref != bPref {
			return aPref
		}
		if a.URL != b.URL {
			return a.URL < b.URL
		}
		return a.Source < b.Source
	}

	var (
		fastest   PeerEndpoint
		hasInCap  bool
		bestMDNS  PeerEndpoint
		hasMDNS   bool
		fallback  PeerEndpoint
		hasFallbk bool
	)

	for _, ep := range endpoints {
		if !hasFallbk ||
			(ep.Source == DiscoverySourceMDNS && fallback.Source == DiscoverySourceTailscale) {
			fallback = ep
			hasFallbk = true
		}
		if !isValidRTT(ep.RTTMs) || ep.RTTMs > maxRTT {
			continue
		}
		if !hasInCap || isBetterInCap(ep, fastest) {
			fastest = ep
			hasInCap = true
		}
		if ep.Source == DiscoverySourceMDNS && (!hasMDNS || isBetterInCap(ep, bestMDNS)) {
			bestMDNS = ep
			hasMDNS = true
		}
	}

	if hasInCap {
		// Prefer LAN mDNS over Tailscale among in-cap endpoints when RTT is comparable or lower.
		if fastest.Source == DiscoverySourceTailscale && hasMDNS && bestMDNS.RTTMs <= fastest.RTTMs+3.0 {
			return bestMDNS.URL, bestMDNS.Source, bestMDNS.RTTMs, true
		}
		return fastest.URL, fastest.Source, fastest.RTTMs, true
	}

	if hasFallbk {
		return fallback.URL, fallback.Source, 0, false
	}
	return "", preferSrc, 0, false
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

	sanitizeTelemetrySnapshot(&cp)
	return cp
}

var jsonRawMessageType = reflect.TypeOf(json.RawMessage(nil))

// sanitizeTelemetrySnapshot recursively normalizes non-finite float values and
// invalid json.RawMessage payloads so snapshots never fail json.Marshal.
func sanitizeTelemetrySnapshot(s *wire.SystemTelemetrySnapshot) {
	sanitizeReflectValue(reflect.ValueOf(s).Elem())
}

func sanitizeReflectValue(v reflect.Value) {
	if !v.IsValid() {
		return
	}
	if v.Type() == jsonRawMessageType {
		if v.CanSet() {
			raw, _ := v.Interface().(json.RawMessage)
			if len(raw) > 0 && !json.Valid(raw) {
				v.Set(reflect.Zero(jsonRawMessageType))
			}
		}
		return
	}
	switch v.Kind() {
	case reflect.Float64, reflect.Float32:
		if v.CanSet() && !isFinite(v.Float()) {
			v.SetFloat(0)
		}
	case reflect.Pointer:
		if v.IsNil() {
			return
		}
		elem := v.Elem()
		if elem.Kind() == reflect.Float64 || elem.Kind() == reflect.Float32 {
			if !isFinite(elem.Float()) && v.CanSet() {
				v.Set(reflect.Zero(v.Type()))
			}
			return
		}
		sanitizeReflectValue(elem)
	case reflect.Struct:
		for i := range v.NumField() {
			sanitizeReflectValue(v.Field(i))
		}
	case reflect.Slice, reflect.Array:
		for i := range v.Len() {
			sanitizeReflectValue(v.Index(i))
		}
	case reflect.Map:
		if v.IsNil() {
			return
		}
		iter := v.MapRange()
		for iter.Next() {
			mk := iter.Key()
			mv := iter.Value()
			if cleaned, changed := sanitizeAnyValue(mv); changed {
				v.SetMapIndex(mk, cleaned)
			}
		}
	case reflect.Interface:
		if v.IsNil() || !v.CanSet() {
			return
		}
		if cleaned, changed := sanitizeAnyValue(v.Elem()); changed {
			v.Set(cleaned)
		}
	}
}

func sanitizeAnyValue(v reflect.Value) (reflect.Value, bool) {
	if !v.IsValid() {
		return v, false
	}
	switch v.Kind() {
	case reflect.Float64:
		if !isFinite(v.Float()) {
			return reflect.ValueOf(float64(0)), true
		}
	case reflect.Float32:
		if !isFinite(v.Float()) {
			return reflect.ValueOf(float32(0)), true
		}
	case reflect.Interface:
		if v.IsNil() {
			return v, false
		}
		return sanitizeAnyValue(v.Elem())
	case reflect.Slice, reflect.Map, reflect.Pointer, reflect.Struct:
		sanitizeReflectValue(v)
	}
	return v, false
}

package computemesh

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/netip"
	"net/url"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	defaultPeerStaleTTL        = 60 * time.Second
	defaultFailureThreshold    = 3
	defaultOpenCooldown        = 30 * time.Second
	defaultMaxRTTMs            = 250.0
	defaultMaxPeers            = 1024
	maxTrackedEndpointsPerPeer = 16
	maxDiscreteCutoffs         = 64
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
	ProbeGeneration uint64                `json:"probe_generation,omitempty"`
	Candidates      []CandidateEvaluation `json:"candidates"`
}

type discreteCutoff struct {
	at  time.Time
	seq uint64
}

func maxCutoff(a, b discreteCutoff) discreteCutoff {
	if b.at.IsZero() {
		return a
	}
	if a.at.IsZero() || b.at.After(a.at) {
		return b
	}
	if b.at.Equal(a.at) && b.seq > a.seq {
		return b
	}
	return a
}

// discreteCutoffs stores up to maxDiscreteCutoffs exact sorted timestamps.
// On overflow the oldest-accepted discrete point (smallest seq) is evicted;
// an older-accepted entry never evicts a newer-accepted entry, and gaps
// between distinct timestamps are never coalesced into ranges.
type discreteCutoffs struct {
	entries []discreteCutoff
}

func (c *discreteCutoffs) clear() {
	if c != nil {
		c.entries = nil
	}
}

func (c *discreteCutoffs) addEntry(entry discreteCutoff) {
	if c == nil || entry.at.IsZero() {
		return
	}
	idx := sort.Search(len(c.entries), func(i int) bool {
		return !c.entries[i].at.Before(entry.at)
	})
	if idx < len(c.entries) && c.entries[idx].at.Equal(entry.at) {
		if entry.seq > c.entries[idx].seq {
			c.entries[idx].seq = entry.seq
		}
		return
	}
	if len(c.entries) >= maxDiscreteCutoffs {
		evictIdx := 0
		for i := 1; i < len(c.entries); i++ {
			if c.entries[i].seq < c.entries[evictIdx].seq {
				evictIdx = i
			}
		}
		if entry.seq <= c.entries[evictIdx].seq {
			return
		}
		copy(c.entries[evictIdx:], c.entries[evictIdx+1:])
		c.entries[len(c.entries)-1] = discreteCutoff{}
		c.entries = c.entries[:len(c.entries)-1]
		if evictIdx < idx {
			idx--
		}
	}
	c.entries = append(c.entries, discreteCutoff{})
	copy(c.entries[idx+1:], c.entries[idx:])
	c.entries[idx] = entry
}

func (c *discreteCutoffs) matchesCaughtUp(ts, now time.Time) bool {
	if c == nil || ts.IsZero() {
		return false
	}
	for _, pt := range c.entries {
		if pt.at.After(now) {
			break
		}
		if !ts.After(pt.at) {
			return true
		}
	}
	return false
}

// heartbeatFloor enforces monotonic peer-level LastSeenAt freshness across
// expiries, live writes, supersessions, and nested clock rollbacks using exact
// discrete cutoff timestamps with immutable acceptance seq (never filling gaps).
type heartbeatFloor struct {
	floorAt         discreteCutoff  // monotonic current-window floor (<= now)
	lastLiveAt      discreteCutoff  // latest active untimestamped live write (<= now)
	recentCutoffs   discreteCutoffs // discrete cutoffs <= now (for rewind splitting)
	futureCutoffs   discreteCutoffs // pre-rewind discrete cutoffs > now (waiting for catch-up)
	maxFutureCutoff discreteCutoff  // greatest pre-rewind discrete cutoff > now (preserved across overflow)
	nextSeq         uint64          // monotonic acceptance sequence, incremented ONLY on genuine acceptance
}

func (f *heartbeatFloor) allocSeq() uint64 {
	if f == nil {
		return 0
	}
	f.nextSeq++
	return f.nextSeq
}

func (f *heartbeatFloor) addCutoffEntry(entry discreteCutoff, now time.Time) {
	if f == nil || entry.at.IsZero() {
		return
	}
	if !now.IsZero() && entry.at.After(now) {
		f.futureCutoffs.addEntry(entry)
		f.maxFutureCutoff = maxCutoff(f.maxFutureCutoff, entry)
		return
	}
	f.recentCutoffs.addEntry(entry)
	f.floorAt = maxCutoff(f.floorAt, entry)
}

func (f *heartbeatFloor) needsReconcile(now time.Time) bool {
	if f == nil || now.IsZero() {
		return false
	}
	if !f.lastLiveAt.at.IsZero() && now.Before(f.lastLiveAt.at) {
		return true
	}
	if !f.floorAt.at.IsZero() && f.floorAt.at.After(now) {
		return true
	}
	if len(f.futureCutoffs.entries) > 0 && !f.futureCutoffs.entries[0].at.After(now) {
		return true
	}
	if !f.maxFutureCutoff.at.IsZero() && !f.maxFutureCutoff.at.After(now) {
		return true
	}
	return false
}

func (f *heartbeatFloor) reconcile(now time.Time) {
	if f == nil || now.IsZero() {
		return
	}
	if !f.lastLiveAt.at.IsZero() && now.Before(f.lastLiveAt.at) {
		f.futureCutoffs.addEntry(f.lastLiveAt)
		f.maxFutureCutoff = maxCutoff(f.maxFutureCutoff, f.lastLiveAt)
		f.lastLiveAt = discreteCutoff{}
	}
	if !f.floorAt.at.IsZero() && f.floorAt.at.After(now) {
		kept := f.recentCutoffs.entries[:0]
		var newFloor discreteCutoff
		foundFloor := false
		for _, pt := range f.recentCutoffs.entries {
			if pt.at.After(now) {
				if pt.at.Equal(f.floorAt.at) {
					foundFloor = true
				}
				f.futureCutoffs.addEntry(pt)
				f.maxFutureCutoff = maxCutoff(f.maxFutureCutoff, pt)
			} else {
				kept = append(kept, pt)
				newFloor = maxCutoff(newFloor, pt)
			}
		}
		if !foundFloor {
			f.futureCutoffs.addEntry(f.floorAt)
			f.maxFutureCutoff = maxCutoff(f.maxFutureCutoff, f.floorAt)
		}
		if len(kept) == 0 {
			f.recentCutoffs.entries = nil
		} else {
			f.recentCutoffs.entries = kept
		}
		f.floorAt = newFloor
	}
	if len(f.futureCutoffs.entries) > 0 {
		kept := f.futureCutoffs.entries[:0]
		for _, pt := range f.futureCutoffs.entries {
			if !pt.at.After(now) {
				f.recentCutoffs.addEntry(pt)
				f.floorAt = maxCutoff(f.floorAt, pt)
			} else {
				kept = append(kept, pt)
			}
		}
		if len(kept) == 0 {
			f.futureCutoffs.entries = nil
		} else {
			f.futureCutoffs.entries = kept
		}
	}
	if !f.maxFutureCutoff.at.IsZero() && !f.maxFutureCutoff.at.After(now) {
		f.recentCutoffs.addEntry(f.maxFutureCutoff)
		f.floorAt = maxCutoff(f.floorAt, f.maxFutureCutoff)
		f.maxFutureCutoff = discreteCutoff{}
	}
	if !f.lastLiveAt.at.IsZero() && !f.floorAt.at.Before(f.lastLiveAt.at) {
		f.lastLiveAt = discreteCutoff{}
	}
}

func (f *heartbeatFloor) recordSupersession(prev discreteCutoff, rollbacks *discreteCutoffs, maxRollback discreteCutoff, now time.Time) {
	if f == nil {
		return
	}
	f.reconcile(now)
	f.addCutoffEntry(prev, now)
	if rollbacks != nil {
		for _, pt := range rollbacks.entries {
			f.addCutoffEntry(pt, now)
		}
	}
	f.addCutoffEntry(maxRollback, now)
	// Once floorAt reaches or exceeds lastLiveAt, floorAt subsumes the live cutoff.
	if !f.lastLiveAt.at.IsZero() && !f.floorAt.at.Before(f.lastLiveAt.at) {
		f.lastLiveAt = discreteCutoff{}
	}
}

// admits enforces the peer-level LastSeenAt freshness invariant: never admitting
// future, expired, below-floor, superseded-by-live, pre-rewind, or non-advancing
// explicit heartbeats on an existing peer.
func (f *heartbeatFloor) admits(
	ts time.Time,
	currentActiveAt time.Time,
	activeRollbacks *discreteCutoffs,
	maxActiveRollback time.Time,
	now time.Time,
	ttl time.Duration,
) bool {
	if ts.IsZero() {
		return true
	}
	if ts.After(now) {
		return false
	}
	if ttl > 0 && now.Sub(ts) > ttl {
		return false
	}
	if f != nil {
		if !f.floorAt.at.IsZero() && !ts.After(f.floorAt.at) {
			return false
		}
		if !f.lastLiveAt.at.IsZero() && !ts.After(f.lastLiveAt.at) {
			return false
		}
		if f.futureCutoffs.matchesCaughtUp(ts, now) {
			return false
		}
		if !f.maxFutureCutoff.at.IsZero() && !f.maxFutureCutoff.at.After(now) && !ts.After(f.maxFutureCutoff.at) {
			return false
		}
	}
	if activeRollbacks.matchesCaughtUp(ts, now) {
		return false
	}
	if !maxActiveRollback.IsZero() && !maxActiveRollback.After(now) && !ts.After(maxActiveRollback) {
		return false
	}
	if !currentActiveAt.IsZero() && !ts.After(currentActiveAt) {
		return false
	}
	return true
}

// wouldRejectExplicitHeartbeat evaluates read-only whether rec would reject an
// explicit non-zero remote heartbeat ts at now after reconciling rec alone,
// allowing UpsertPeer to drop rejected writes before mutating unrelated peers.
func wouldRejectExplicitHeartbeat(rec *peerRecord, ts, now time.Time, ttl time.Duration) bool {
	if rec == nil || ts.IsZero() {
		return false
	}
	if ts.After(now) {
		return true
	}
	if ttl > 0 && now.Sub(ts) > ttl {
		return true
	}

	var effFloorAt time.Time
	if !rec.heartbeatFloor.floorAt.at.IsZero() && !rec.heartbeatFloor.floorAt.at.After(now) {
		effFloorAt = rec.heartbeatFloor.floorAt.at
	} else {
		for _, pt := range rec.heartbeatFloor.recentCutoffs.entries {
			if !pt.at.After(now) {
				effFloorAt = maxTime(effFloorAt, pt.at)
			}
		}
	}
	for _, pt := range rec.heartbeatFloor.futureCutoffs.entries {
		if pt.at.After(now) {
			break
		}
		effFloorAt = maxTime(effFloorAt, pt.at)
	}
	if !rec.heartbeatFloor.maxFutureCutoff.at.IsZero() && !rec.heartbeatFloor.maxFutureCutoff.at.After(now) {
		effFloorAt = maxTime(effFloorAt, rec.heartbeatFloor.maxFutureCutoff.at)
	}
	if !effFloorAt.IsZero() && !ts.After(effFloorAt) {
		return true
	}
	if !rec.heartbeatFloor.lastLiveAt.at.IsZero() && !rec.heartbeatFloor.lastLiveAt.at.After(now) && !ts.After(rec.heartbeatFloor.lastLiveAt.at) {
		return true
	}

	if !rec.node.IsLocal && !rec.heartbeatExpired && !rec.ttlAnchorAt.IsZero() {
		if rec.heartbeatRollbacks.matchesCaughtUp(ts, now) {
			return true
		}
		if !rec.maxRollbackLastSeen.at.IsZero() && !rec.maxRollbackLastSeen.at.After(now) && !ts.After(rec.maxRollbackLastSeen.at) {
			return true
		}
		if now.Before(rec.ttlAnchorAt) {
			// Synthetic rollback re-anchor clears acceptedLastSeen so the first
			// genuine heartbeat stamped at the rewound clock is admitted.
			return false
		}
		if ttl > 0 && now.Sub(rec.ttlAnchorAt) > ttl {
			// Expiry at now promotes only genuine acceptedLastSeen (never synthetic ttlAnchorAt).
			return !rec.acceptedLastSeen.at.IsZero() && !ts.After(rec.acceptedLastSeen.at)
		}
		if !rec.acceptedLastSeen.at.IsZero() && !ts.After(rec.acceptedLastSeen.at) {
			return true
		}
	}
	return false
}

type trackedEndpoint struct {
	source         DiscoverySource
	url            string
	rttMs          float64
	rttInvalid     bool
	expired        bool
	observedRTTAt  time.Time // genuine observation timestamp for export bounding (never synthetically re-anchored)
	rttTTLAnchorAt time.Time // internal TTL countdown anchor (moves backward on clock rewind)
}

type peerRecord struct {
	node                  PeerNode
	endpoints             []trackedEndpoint
	acceptedLastSeen      discreteCutoff // actual accepted heartbeat timestamp + original seq; cleared on synthetic rollback re-anchor
	ttlAnchorAt           time.Time      // internal TTL countdown anchor; moves backward on clock rewind, never exported or added to heartbeatFloor
	heartbeatExpired      bool
	heartbeatRollbacks    discreteCutoffs
	maxRollbackLastSeen   discreteCutoff
	heartbeatFloor        heartbeatFloor
	circuitState          CircuitState
	consecutiveFailures   int
	openedAt              time.Time
	halfOpenProbeInFlight bool
	halfOpenProbeSince    time.Time
	halfOpenProbeGen      uint64
}

// MeshRouter tracks LAN mDNS and Tailscale peer Local Computers, maintains
// per-peer circuit breakers, and selects the highest-scoring healthy peer with
// deterministic fallback to the local machine.
type MeshRouter struct {
	cfg RouterConfig
	now func() time.Time

	mu            sync.RWMutex
	peers         map[string]*peerRecord
	peerTokens    map[string]string
	tokenResolver func(peerID string) string
	nextProbeGen  uint64
	offloadStats  offloadTelemetryCounters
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
		now:   func() time.Time { return now().Round(0) },
		peers: make(map[string]*peerRecord),
	}
}

// nowWall returns the current wall-clock timestamp with any Go monotonic clock
// reading stripped so Before/After/Sub comparisons track wall-clock steps
// consistently with JSON-decoded timestamps.
func (r *MeshRouter) nowWall() time.Time {
	return r.now().Round(0)
}

// UpsertPeer registers or refreshes a peer's endpoints, models, RTT, and live telemetry.
// Existing circuit-breaker state for the peer is preserved across heartbeats.
// Remote peers reject future explicit LastSeenAt timestamps immediately with no
// side effects, require strictly newer explicit LastSeenAt (or an untimestamped
// live call) to update an existing peer, keep the primary endpoint present
// (with RTTInvalid=true when invalid/expired), and prune invalid or expired
// non-primary alternates so tracked endpoints stay bounded at 16 per peer.
func (r *MeshRouter) UpsertPeer(peer PeerNode) error {
	peer.PeerID = strings.TrimSpace(peer.PeerID)
	if peer.PeerID == "" {
		return fmt.Errorf("%w: peer_id is required", ErrInvalidPeer)
	}
	if !peer.IsLocal && strings.TrimSpace(peer.EndpointURL) == "" && len(peer.AltEndpoints) == 0 {
		return fmt.Errorf("%w: remote peer requires an endpoint", ErrInvalidPeer)
	}
	if !peer.IsLocal && !hasAnyValidEndpointURL(peer) {
		return fmt.Errorf("%w: remote peer requires a valid endpoint URL", ErrInvalidPeer)
	}
	if peer.IsLocal && peer.DiscoverySource == "" {
		peer.DiscoverySource = DiscoverySourceLocal
	}
	if !peer.LastSeenAt.IsZero() {
		peer.LastSeenAt = peer.LastSeenAt.Round(0)
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	now := r.nowWall()
	// Reject future, stale, or non-advancing explicit remote heartbeats BEFORE
	// global reconciliation so a rejected write cannot re-anchor unrelated peers.
	if !peer.IsLocal && !peer.LastSeenAt.IsZero() {
		if peer.LastSeenAt.After(now) {
			return nil
		}
		if existing, hasExisting := r.peers[peer.PeerID]; hasExisting {
			if wouldRejectExplicitHeartbeat(existing, peer.LastSeenAt, now, r.cfg.PeerStaleTTL) {
				r.retireElapsedTargetDeadlinesLocked(existing, now)
				return nil
			}
		}
	}

	r.reconcileAnchorsAndExpiryLocked(now)

	existing, hasExisting := r.peers[peer.PeerID]
	if peer.IsLocal {
		if peer.LastSeenAt.IsZero() || peer.LastSeenAt.After(now) {
			peer.LastSeenAt = now
		}
		endpoints := collectSimpleTrackedEndpoints(peer, now)
		chosen, validRTT := selectCanonicalEndpoint(endpoints, now, 0, strings.TrimSpace(peer.EndpointURL), peer.DiscoverySource)
		endpoints = pruneAndBoundEndpoints(endpoints, chosen.url, chosen.source, now, 0)
		applyEndpointProjection(&peer, chosen, validRTT, endpoints, now, 0)
		if hasExisting {
			existing.node = sanitizeClonedPeer(clonePeerNode(peer))
			existing.endpoints = cloneTrackedEndpoints(endpoints)
			return nil
		}
		r.evictToCapacityLocked(r.cfg.MaxPeers-1, now)
		r.peers[peer.PeerID] = &peerRecord{
			node:         sanitizeClonedPeer(clonePeerNode(peer)),
			endpoints:    cloneTrackedEndpoints(endpoints),
			circuitState: CircuitClosed,
		}
		return nil
	}

	rawIncomingLastSeen := peer.LastSeenAt
	var (
		hbEff     time.Time
		hbLive    bool
		hbExpired bool
	)
	if rawIncomingLastSeen.IsZero() {
		hbEff, hbLive = now, true
	} else if hasExisting {
		var (
			curActive         time.Time
			activeRollbacks   *discreteCutoffs
			maxActiveRollback time.Time
		)
		if !existing.heartbeatExpired {
			curActive = existing.acceptedLastSeen.at
			activeRollbacks = &existing.heartbeatRollbacks
			maxActiveRollback = existing.maxRollbackLastSeen.at
		}
		if !existing.heartbeatFloor.admits(rawIncomingLastSeen, curActive, activeRollbacks, maxActiveRollback, now, r.cfg.PeerStaleTTL) {
			return nil
		}
		hbEff = rawIncomingLastSeen
	} else {
		hbEff = rawIncomingLastSeen
		if r.cfg.PeerStaleTTL > 0 && now.Sub(rawIncomingLastSeen) > r.cfg.PeerStaleTTL {
			hbExpired = true
		}
	}

	endpoints := collectRemoteEndpoints(peer, hbEff, hbExpired)
	if len(endpoints) == 0 {
		return fmt.Errorf("%w: remote peer requires a valid endpoint URL", ErrInvalidPeer)
	}
	chosen, validRTT := selectCanonicalEndpoint(endpoints, now, r.cfg.PeerStaleTTL, strings.TrimSpace(peer.EndpointURL), peer.DiscoverySource)
	if chosen.url == "" {
		return fmt.Errorf("%w: remote peer requires a valid endpoint URL", ErrInvalidPeer)
	}
	endpoints = pruneAndBoundEndpoints(endpoints, chosen.url, chosen.source, now, r.cfg.PeerStaleTTL)

	target := existing
	if !hasExisting {
		target = &peerRecord{circuitState: CircuitClosed}
	}
	if hasExisting && !existing.heartbeatExpired {
		target.heartbeatFloor.recordSupersession(existing.acceptedLastSeen, &existing.heartbeatRollbacks, existing.maxRollbackLastSeen, now)
	}
	acceptedCutoff := discreteCutoff{at: hbEff, seq: target.heartbeatFloor.allocSeq()}
	if hbLive {
		target.heartbeatFloor.lastLiveAt = acceptedCutoff
	}
	if hbExpired {
		target.heartbeatFloor.addCutoffEntry(acceptedCutoff, now)
	}
	target.heartbeatRollbacks.clear()
	target.maxRollbackLastSeen = discreteCutoff{}

	nextNode := sanitizeClonedPeer(clonePeerNode(peer))
	nextNode.LastSeenAt = hbEff
	target.heartbeatExpired = hbExpired
	if hbExpired {
		target.acceptedLastSeen = discreteCutoff{}
		target.ttlAnchorAt = time.Time{}
	} else {
		target.acceptedLastSeen = acceptedCutoff
		target.ttlAnchorAt = hbEff
	}
	applyEndpointProjection(&nextNode, chosen, validRTT, endpoints, now, r.cfg.PeerStaleTTL)

	if hasExisting {
		existing.node = nextNode
		existing.endpoints = cloneTrackedEndpoints(endpoints)
		r.evictToCapacityLocked(r.cfg.MaxPeers, now)
		return nil
	}
	r.evictToCapacityLocked(r.cfg.MaxPeers-1, now)
	// Never evict local nodes; drop remote overflow when capacity is full of local peers.
	if len(r.peers) >= r.cfg.MaxPeers {
		return nil
	}
	target.node = nextNode
	target.endpoints = cloneTrackedEndpoints(endpoints)
	r.peers[peer.PeerID] = target
	return nil
}

func (r *MeshRouter) evictToCapacityLocked(targetLen int, now time.Time) {
	if targetLen < 0 {
		targetLen = 0
	}
	for len(r.peers) > targetLen {
		if !r.evictOneRemotePeerLocked(now) {
			break
		}
	}
}

func applyEndpointProjection(
	node *PeerNode,
	chosen trackedEndpoint,
	validRTT bool,
	endpoints []trackedEndpoint,
	now time.Time,
	ttl time.Duration,
) {
	node.EndpointURL = chosen.url
	node.DiscoverySource = chosen.source
	if validRTT {
		node.RTTMs = chosen.rttMs
		node.RTTInvalid = false
	} else {
		node.RTTMs = 0
		node.RTTInvalid = !node.IsLocal
	}
	node.AltEndpoints, _ = buildCanonicalAltEndpoints(endpoints, node.EndpointURL, node.DiscoverySource, now, ttl, time.Time{})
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
		case rec.heartbeatExpired || (!rec.ttlAnchorAt.IsZero() && now.Sub(rec.ttlAnchorAt) > r.cfg.PeerStaleTTL):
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
		delete(r.peerTokens, victimID)
		return true
	}
	return false
}

// RemovePeer deletes a peer from the mesh routing table.
func (r *MeshRouter) RemovePeer(peerID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	id := strings.TrimSpace(peerID)
	if _, ok := r.peers[id]; !ok {
		return
	}
	r.reconcileAnchorsAndExpiryLocked(r.nowWall())
	delete(r.peers, id)
	delete(r.peerTokens, id)
}

// UpdateTelemetry refreshes a peer's live telemetry snapshot, active-endpoint RTT,
// and heartbeat timestamp. Untouched alternate endpoints keep their own sample timestamps.
func (r *MeshRouter) UpdateTelemetry(peerID string, snap wire.SystemTelemetrySnapshot, rttMs float64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.nowWall()
	rec, ok := r.peers[strings.TrimSpace(peerID)]
	if !ok {
		return false
	}
	r.reconcileAnchorsAndExpiryLocked(now)
	if !rec.node.IsLocal {
		if !rec.heartbeatExpired {
			rec.heartbeatFloor.recordSupersession(rec.acceptedLastSeen, &rec.heartbeatRollbacks, rec.maxRollbackLastSeen, now)
		}
		rec.heartbeatRollbacks.clear()
		rec.maxRollbackLastSeen = discreteCutoff{}
		liveCutoff := discreteCutoff{at: now, seq: rec.heartbeatFloor.allocSeq()}
		rec.heartbeatFloor.lastLiveAt = liveCutoff
		rec.acceptedLastSeen = liveCutoff
	} else {
		rec.acceptedLastSeen = discreteCutoff{at: now}
	}
	rec.node.Telemetry = cloneTelemetrySnapshot(snap)
	rec.node.LastSeenAt = now
	rec.ttlAnchorAt = now
	rec.heartbeatExpired = false
	rec.node.Online = true
	if isValidRTT(rttMs) {
		rec.node.RTTMs = rttMs
		rec.node.RTTInvalid = false
		if !rec.node.IsLocal {
			updateActiveEndpointRTT(rec, rttMs, now)
		}
	}
	return true
}

// RecordSuccess marks a routed call to peerID successful, closing any half-open circuit.
func (r *MeshRouter) RecordSuccess(peerID string) {
	_ = r.RecordProbeSuccess(peerID, 0)
}

// RecordProbeSuccess settles a routed call or half-open probe for peerID.
// When probeGen is non-zero, obsolete completions from timed-out or superseded
// half-open probes are ignored and return false.
func (r *MeshRouter) RecordProbeSuccess(peerID string, probeGen uint64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.nowWall()
	rec, ok := r.peers[strings.TrimSpace(peerID)]
	if !ok {
		return false
	}
	if probeGen > 0 {
		effective := r.effectiveCircuitStateLocked(rec, now)
		if effective != CircuitHalfOpen || !rec.halfOpenProbeInFlight || rec.halfOpenProbeGen != probeGen || !r.halfOpenProbeActiveLocked(rec, now) {
			r.retireElapsedTargetDeadlinesLocked(rec, now)
			return false
		}
	}
	r.reconcileAnchorsAndExpiryLocked(now)
	if probeGen > 0 {
		effective := r.effectiveCircuitStateLocked(rec, now)
		if effective != CircuitHalfOpen || !r.halfOpenProbeActiveLocked(rec, now) || rec.halfOpenProbeGen != probeGen {
			return false
		}
	}
	rec.consecutiveFailures = 0
	rec.circuitState = CircuitClosed
	rec.openedAt = time.Time{}
	rec.halfOpenProbeInFlight = false
	rec.halfOpenProbeSince = time.Time{}
	rec.halfOpenProbeGen = 0
	return true
}

// RecordFailure records a failed call to peerID and trips the circuit breaker once
// consecutive failures reach FailureThreshold (or immediately if currently half-open).
func (r *MeshRouter) RecordFailure(peerID string) CircuitState {
	state, _ := r.RecordProbeFailure(peerID, 0)
	return state
}

// RecordProbeFailure settles a failed routed call or half-open probe for peerID.
// When probeGen is non-zero, obsolete failures from timed-out or superseded
// half-open probes are ignored and return applied=false.
func (r *MeshRouter) RecordProbeFailure(peerID string, probeGen uint64) (CircuitState, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.nowWall()
	rec, ok := r.peers[strings.TrimSpace(peerID)]
	if !ok {
		return CircuitClosed, false
	}
	effective := r.effectiveCircuitStateLocked(rec, now)
	if probeGen > 0 {
		if effective != CircuitHalfOpen || !rec.halfOpenProbeInFlight || rec.halfOpenProbeGen != probeGen || !r.halfOpenProbeActiveLocked(rec, now) {
			r.retireElapsedTargetDeadlinesLocked(rec, now)
			return effective, false
		}
	}
	r.reconcileAnchorsAndExpiryLocked(now)
	effective = r.effectiveCircuitStateLocked(rec, now)
	if probeGen > 0 {
		if effective != CircuitHalfOpen || !r.halfOpenProbeActiveLocked(rec, now) || rec.halfOpenProbeGen != probeGen {
			return effective, false
		}
	}
	rec.halfOpenProbeInFlight = false
	rec.halfOpenProbeSince = time.Time{}
	rec.halfOpenProbeGen = 0
	rec.consecutiveFailures++
	if effective == CircuitHalfOpen || rec.consecutiveFailures >= r.cfg.FailureThreshold {
		rec.circuitState = CircuitOpen
		rec.openedAt = now
	}
	return rec.circuitState, true
}

// SnapshotPeers returns a deterministic snapshot of all peers and their circuit-breaker state.
// For remote peers, the primary endpoint stays present (with RTTInvalid=true and
// RTTMs=0 when invalid or expired), invalid or expired non-primary alternates are
// pruned so AltEndpoints contains at most 15 valid alternates, and exported
// LastSeenAt is bounded by the oldest represented valid endpoint's sample time.
func (r *MeshRouter) SnapshotPeers() []PeerRuntimeStatus {
	var out []PeerRuntimeStatus
	r.withReanchoredRead(func(now time.Time) {
		out = make([]PeerRuntimeStatus, 0, len(r.peers))
		for _, rec := range r.peers {
			out = append(out, r.buildPeerRuntimeStatusLocked(rec, now, nil))
		}
		sortPeerStatuses(out)
	})
	return out
}

// SnapshotMeshStatus atomically captures all peer runtime statuses and the
// read-only closed-circuit remote failover decision under a single router lock
// and timestamp. Eligible remote rows project the exact in-cap endpoint chosen
// for failover evaluation (pruning invalid/expired alternates and bounding
// exported LastSeenAt by the oldest represented valid endpoint) so peer rows
// and failover_target_id stay consistent.
func (r *MeshRouter) SnapshotMeshStatus() ([]PeerRuntimeStatus, *RouteDecision) {
	var (
		peers    []PeerRuntimeStatus
		failover *RouteDecision
	)
	r.withReanchoredRead(func(now time.Time) {
		dec, ok, eligibleEndpoints := r.selectFailoverPeerLocked(now)
		if ok {
			decCopy := dec
			failover = &decCopy
		}
		peers = make([]PeerRuntimeStatus, 0, len(r.peers))
		for _, rec := range r.peers {
			var override *trackedEndpoint
			if ep, found := eligibleEndpoints[rec.node.PeerID]; found {
				epCopy := ep
				override = &epCopy
			}
			peers = append(peers, r.buildPeerRuntimeStatusLocked(rec, now, override))
		}
		sortPeerStatuses(peers)
	})
	return peers, failover
}

func (r *MeshRouter) buildPeerRuntimeStatusLocked(rec *peerRecord, now time.Time, overrideEP *trackedEndpoint) PeerRuntimeStatus {
	state := r.effectiveCircuitStateLocked(rec, now)
	freeBytes, totalBytes := freeAndTotalMemoryBytes(rec.node.Telemetry.Hardware)
	var opensUntil *time.Time
	if state == CircuitOpen && !rec.openedAt.IsZero() {
		until := rec.openedAt.Add(r.cfg.OpenCooldown)
		opensUntil = &until
	}
	nodeSnap := clonePeerNode(rec.node)
	liveEndpointURL := nodeSnap.EndpointURL
	liveDiscoverySource := nodeSnap.DiscoverySource
	liveRTTMs := nodeSnap.RTTMs
	liveRTTValid := !nodeSnap.RTTInvalid && isValidRTT(nodeSnap.RTTMs)
	if !rec.node.IsLocal {
		exportLastSeen := nodeSnap.LastSeenAt
		var oldestValidRTTAt time.Time
		trackValidAt := func(ts time.Time) {
			if ts.IsZero() {
				return
			}
			if oldestValidRTTAt.IsZero() || ts.Before(oldestValidRTTAt) {
				oldestValidRTTAt = ts
			}
		}
		if overrideEP != nil {
			liveEndpointURL = overrideEP.url
			liveDiscoverySource = overrideEP.source
			liveRTTMs = overrideEP.rttMs
			liveRTTValid = true
		} else if ep, found := findTrackedEndpoint(rec.endpoints, nodeSnap.EndpointURL, nodeSnap.DiscoverySource); found {
			liveEndpointURL = ep.url
			liveDiscoverySource = ep.source
			if ep.rttInvalid || !isValidRTT(ep.rttMs) || isEndpointExpired(ep, now, r.cfg.PeerStaleTTL) {
				liveRTTMs = 0
				liveRTTValid = false
			} else {
				liveRTTMs = ep.rttMs
				liveRTTValid = true
			}
		}
		if overrideEP != nil && !isCrossRewindEndpoint(*overrideEP, exportLastSeen) {
			nodeSnap.EndpointURL = overrideEP.url
			nodeSnap.DiscoverySource = overrideEP.source
			nodeSnap.RTTMs = overrideEP.rttMs
			nodeSnap.RTTInvalid = false
			trackValidAt(overrideEP.observedRTTAt)
		} else if ep, found := findTrackedEndpoint(rec.endpoints, nodeSnap.EndpointURL, nodeSnap.DiscoverySource); found {
			if ep.rttInvalid || !isValidRTT(ep.rttMs) || isEndpointExpired(ep, now, r.cfg.PeerStaleTTL) || isCrossRewindEndpoint(ep, exportLastSeen) {
				nodeSnap.RTTInvalid = true
				nodeSnap.RTTMs = 0
			} else {
				nodeSnap.RTTInvalid = false
				nodeSnap.RTTMs = ep.rttMs
				trackValidAt(ep.observedRTTAt)
			}
		}
		var oldestAltAt time.Time
		nodeSnap.AltEndpoints, oldestAltAt = buildCanonicalAltEndpoints(
			rec.endpoints,
			nodeSnap.EndpointURL,
			nodeSnap.DiscoverySource,
			now,
			r.cfg.PeerStaleTTL,
			exportLastSeen,
		)
		trackValidAt(oldestAltAt)
		if !oldestValidRTTAt.IsZero() && (nodeSnap.LastSeenAt.IsZero() || oldestValidRTTAt.Before(nodeSnap.LastSeenAt)) {
			nodeSnap.LastSeenAt = oldestValidRTTAt
		}
	}
	return PeerRuntimeStatus{
		PeerNode:            nodeSnap,
		CircuitState:        state,
		ConsecutiveFailures: rec.consecutiveFailures,
		CircuitOpensUntil:   opensUntil,
		FreeMemoryBytes:     freeBytes,
		TotalMemoryBytes:    totalBytes,
		ActiveQueueDepth:    saturatingAddUint64(rec.node.Telemetry.Inference.QueuedRequestsCount, rec.node.Telemetry.Inference.ActiveRequestsCount),
		ThermallyHealthy:    !isPeerThermallyUnhealthy(rec.node.Telemetry),
		LiveEndpointURL:     liveEndpointURL,
		LiveDiscoverySource: liveDiscoverySource,
		LiveRTTMs:           liveRTTMs,
		LiveRTTValid:        liveRTTValid,
	}
}

func sortPeerStatuses(out []PeerRuntimeStatus) {
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsLocal != out[j].IsLocal {
			return out[i].IsLocal
		}
		return out[i].PeerID < out[j].PeerID
	})
}

// SelectFailoverPeer selects the highest-scoring eligible remote peer whose
// circuit breaker is currently closed, using the router's clock, freshness TTL,
// RTT/URL validation, thermal/memory checks, and score ranking. It is strictly
// read-only with respect to half-open probe reservations (it never picks local
// nodes or half-open circuits).
func (r *MeshRouter) SelectFailoverPeer() (RouteDecision, bool) {
	var (
		dec RouteDecision
		ok  bool
	)
	r.withReanchoredRead(func(now time.Time) {
		dec, ok, _ = r.selectFailoverPeerLocked(now)
	})
	return dec, ok
}

func (r *MeshRouter) selectFailoverPeerLocked(now time.Time) (RouteDecision, bool, map[string]trackedEndpoint) {
	req := RouteRequest{AllowColdLoad: true}
	candidates := make([]CandidateEvaluation, 0, len(r.peers))
	eligibleEndpoints := make(map[string]trackedEndpoint)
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
		resolvedNode, resolvedEP, eval, warm := r.evaluateRecordLocked(rec, state, req, defaultMaxRTTMs, now, true)
		candidates = append(candidates, eval)
		if !eval.Eligible {
			continue
		}
		eligibleEndpoints[rec.node.PeerID] = resolvedEP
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
		}, false, eligibleEndpoints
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
	}, true, eligibleEndpoints
}

// SelectPeer scores every known peer against req and selects the best eligible
// remote or local target, falling back cleanly to the local machine when remote
// peers are unavailable or circuit-broken. Winning half-open probes are reserved
// atomically with a monotonic ProbeGeneration token so at most one probe is in
// flight per peer at a time.
func (r *MeshRouter) SelectPeer(req RouteRequest) (RouteDecision, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	now := r.nowWall()
	r.reconcileAnchorsAndExpiryLocked(now)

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
		resolvedNode, _, eval, warm := r.evaluateRecordLocked(rec, state, req, maxRTT, now, false)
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

	reserveIfHalfOpen := func(pick *candidatePick) uint64 {
		if pick == nil || pick.node.IsLocal || pick.eval.CircuitState != CircuitHalfOpen {
			return 0
		}
		if rec, ok := r.peers[pick.node.PeerID]; ok {
			r.nextProbeGen++
			rec.halfOpenProbeGen = r.nextProbeGen
			rec.halfOpenProbeInFlight = true
			rec.halfOpenProbeSince = now
			return rec.halfOpenProbeGen
		}
		return 0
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
			probeGen := reserveIfHalfOpen(bestRemote)
			return RouteDecision{
				TargetPeerID:    bestRemote.node.PeerID,
				DisplayName:     bestRemote.node.DisplayName,
				TargetEndpoint:  bestRemote.node.EndpointURL,
				DiscoverySource: bestRemote.node.DiscoverySource,
				IsLocalFallback: false,
				ModelWarm:       bestRemote.warm,
				Score:           bestRemote.eval.Score.Total,
				ReasonCode:      "optimal_remote_peer",
				ProbeGeneration: probeGen,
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
		probeGen := reserveIfHalfOpen(bestRemote)
		return RouteDecision{
			TargetPeerID:    bestRemote.node.PeerID,
			DisplayName:     bestRemote.node.DisplayName,
			TargetEndpoint:  bestRemote.node.EndpointURL,
			DiscoverySource: bestRemote.node.DiscoverySource,
			IsLocalFallback: false,
			ModelWarm:       bestRemote.warm,
			Score:           bestRemote.eval.Score.Total,
			ReasonCode:      "optimal_remote_peer",
			ProbeGeneration: probeGen,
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

// withReanchoredRead executes fn with a consistent timestamp while holding r.mu.
// On normal forward clocks with no unpersisted expiry it stays under r.mu.RLock;
// if any timestamp lies in the future (backward clock jump) or any remote peer
// or endpoint has just crossed PeerStaleTTL, it upgrades to r.mu.Lock, persists
// the re-anchored timestamps and sticky expiries for that exact now, and executes
// fn directly under that write lock so repeated rollbacks cannot create a TOCTOU
// mismatch or revive expired observations.
func (r *MeshRouter) withReanchoredRead(fn func(now time.Time)) {
	r.mu.RLock()
	now := r.nowWall()
	if !r.needsReconcileLocked(now) {
		defer r.mu.RUnlock()
		fn(now)
		return
	}
	r.mu.RUnlock()

	r.mu.Lock()
	defer r.mu.Unlock()
	now = r.nowWall()
	r.reconcileAnchorsAndExpiryLocked(now)
	fn(now)
}

func (r *MeshRouter) needsReconcileLocked(now time.Time) bool {
	for _, rec := range r.peers {
		if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Before(rec.openedAt) {
			return true
		}
		if rec.halfOpenProbeInFlight && !rec.halfOpenProbeSince.IsZero() {
			if now.Before(rec.halfOpenProbeSince) || now.Sub(rec.halfOpenProbeSince) >= r.cfg.HalfOpenProbeTimeout {
				return true
			}
		}
		if !rec.node.IsLocal {
			if rec.heartbeatFloor.needsReconcile(now) {
				return true
			}
			if !rec.heartbeatExpired && !rec.ttlAnchorAt.IsZero() {
				if now.Before(rec.ttlAnchorAt) || now.Sub(rec.ttlAnchorAt) > r.cfg.PeerStaleTTL {
					return true
				}
			}
			for i := range rec.endpoints {
				ep := &rec.endpoints[i]
				if ep.rttInvalid || ep.expired || ep.rttTTLAnchorAt.IsZero() {
					continue
				}
				if now.Before(ep.rttTTLAnchorAt) || now.Sub(ep.rttTTLAnchorAt) > r.cfg.PeerStaleTTL {
					return true
				}
			}
		}
	}
	return false
}

// retireElapsedTargetDeadlinesLocked persists only forward-elapsed deadlines
// (heartbeat TTL, endpoint RTT TTL, and half-open probe timeout) on a single
// target peer without moving anchors backward or touching unrelated peers.
func (r *MeshRouter) retireElapsedTargetDeadlinesLocked(rec *peerRecord, now time.Time) {
	if rec == nil || now.IsZero() {
		return
	}
	if rec.halfOpenProbeInFlight && !rec.halfOpenProbeSince.IsZero() && now.Sub(rec.halfOpenProbeSince) >= r.cfg.HalfOpenProbeTimeout {
		rec.halfOpenProbeInFlight = false
		rec.halfOpenProbeSince = time.Time{}
		rec.halfOpenProbeGen = 0
	}
	if rec.node.IsLocal {
		return
	}
	if !rec.heartbeatExpired && !rec.ttlAnchorAt.IsZero() && now.Sub(rec.ttlAnchorAt) > r.cfg.PeerStaleTTL {
		rec.heartbeatExpired = true
		rec.heartbeatFloor.recordSupersession(rec.acceptedLastSeen, &rec.heartbeatRollbacks, rec.maxRollbackLastSeen, now)
		rec.acceptedLastSeen = discreteCutoff{}
		rec.ttlAnchorAt = time.Time{}
		rec.heartbeatRollbacks.clear()
		rec.maxRollbackLastSeen = discreteCutoff{}
	}
	anyExpired := false
	for i := range rec.endpoints {
		ep := &rec.endpoints[i]
		if ep.rttInvalid || ep.expired || ep.rttTTLAnchorAt.IsZero() {
			continue
		}
		if now.Sub(ep.rttTTLAnchorAt) > r.cfg.PeerStaleTTL {
			ep.expired = true
			ep.rttTTLAnchorAt = time.Time{}
			ep.observedRTTAt = time.Time{}
			anyExpired = true
			if ep.url == rec.node.EndpointURL && ep.source == rec.node.DiscoverySource {
				rec.node.RTTInvalid = true
			}
		}
	}
	if anyExpired {
		rec.endpoints = pruneAndBoundEndpoints(rec.endpoints, rec.node.EndpointURL, rec.node.DiscoverySource, now, r.cfg.PeerStaleTTL)
	}
}

func (r *MeshRouter) reconcileAnchorsAndExpiryLocked(now time.Time) {
	for _, rec := range r.peers {
		if rec.circuitState == CircuitOpen && !rec.openedAt.IsZero() && now.Before(rec.openedAt) {
			rec.openedAt = now
			rec.halfOpenProbeInFlight = false
			rec.halfOpenProbeSince = time.Time{}
			rec.halfOpenProbeGen = 0
		}
		if rec.halfOpenProbeInFlight && !rec.halfOpenProbeSince.IsZero() {
			if now.Before(rec.halfOpenProbeSince) {
				rec.halfOpenProbeSince = now
			} else if now.Sub(rec.halfOpenProbeSince) >= r.cfg.HalfOpenProbeTimeout {
				rec.halfOpenProbeInFlight = false
				rec.halfOpenProbeSince = time.Time{}
				rec.halfOpenProbeGen = 0
			}
		}
		if !rec.node.IsLocal {
			rec.heartbeatFloor.reconcile(now)
			if !rec.heartbeatExpired && !rec.ttlAnchorAt.IsZero() {
				if now.Before(rec.ttlAnchorAt) {
					if !rec.acceptedLastSeen.at.IsZero() {
						rec.heartbeatRollbacks.addEntry(rec.acceptedLastSeen)
						rec.maxRollbackLastSeen = maxCutoff(rec.maxRollbackLastSeen, rec.acceptedLastSeen)
						rec.acceptedLastSeen = discreteCutoff{}
					}
					rec.ttlAnchorAt = now
				} else if now.Sub(rec.ttlAnchorAt) > r.cfg.PeerStaleTTL {
					rec.heartbeatExpired = true
					rec.heartbeatFloor.recordSupersession(rec.acceptedLastSeen, &rec.heartbeatRollbacks, rec.maxRollbackLastSeen, now)
					rec.acceptedLastSeen = discreteCutoff{}
					rec.ttlAnchorAt = time.Time{}
					rec.heartbeatRollbacks.clear()
					rec.maxRollbackLastSeen = discreteCutoff{}
				}
			}
			anyExpired := false
			for i := range rec.endpoints {
				ep := &rec.endpoints[i]
				if ep.rttInvalid || ep.expired || ep.rttTTLAnchorAt.IsZero() {
					continue
				}
				if now.Before(ep.rttTTLAnchorAt) {
					ep.rttTTLAnchorAt = now
					continue
				}
				if now.Sub(ep.rttTTLAnchorAt) > r.cfg.PeerStaleTTL {
					ep.expired = true
					ep.rttTTLAnchorAt = time.Time{}
					ep.observedRTTAt = time.Time{}
					anyExpired = true
					if ep.url == rec.node.EndpointURL && ep.source == rec.node.DiscoverySource {
						rec.node.RTTInvalid = true
					}
				}
			}
			if anyExpired {
				rec.endpoints = pruneAndBoundEndpoints(rec.endpoints, rec.node.EndpointURL, rec.node.DiscoverySource, now, r.cfg.PeerStaleTTL)
			}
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
) (PeerNode, trackedEndpoint, CandidateEvaluation, bool) {
	peer := rec.node
	var chosenEP trackedEndpoint
	if !isFinite(maxRTT) || maxRTT <= 0 {
		maxRTT = defaultMaxRTTMs
	}
	if !peer.IsLocal {
		if circuit == CircuitHalfOpen && r.halfOpenProbeActiveLocked(rec, now) {
			return peer, chosenEP, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    "half_open_probe_in_flight",
			}, false
		}
		endpoints := rec.endpoints
		if len(endpoints) == 0 {
			endpoints = collectSimpleTrackedEndpoints(peer, time.Time{})
		}
		if len(endpoints) == 0 {
			return peer, chosenEP, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    "invalid_endpoint",
			}, false
		}
		inCapEP, inCapOK := selectEndpointWithinCap(
			endpoints,
			maxRTT,
			now,
			r.cfg.PeerStaleTTL,
			peer.EndpointURL,
			peer.DiscoverySource,
		)
		if !inCapOK {
			reject := classifyEndpointFailure(endpoints, now, r.cfg.PeerStaleTTL)
			return peer, chosenEP, CandidateEvaluation{
				PeerID:          peer.PeerID,
				DisplayName:     peer.DisplayName,
				IsLocal:         peer.IsLocal,
				DiscoverySource: peer.DiscoverySource,
				EndpointURL:     peer.EndpointURL,
				CircuitState:    circuit,
				RejectReason:    reject,
			}, false
		}
		chosenEP = inCapEP
		peer.EndpointURL = inCapEP.url
		peer.DiscoverySource = inCapEP.source
		peer.RTTMs = inCapEP.rttMs
		peer.RTTInvalid = false
	}

	eval, warm := r.evaluateCandidateWithOptions(peer, circuit, req, maxRTT, now, requirePositiveMeasuredHeadroom, rec.heartbeatExpired, rec.ttlAnchorAt)
	return peer, chosenEP, eval, warm
}

func (r *MeshRouter) evaluateCandidate(
	peer PeerNode,
	circuit CircuitState,
	req RouteRequest,
	maxRTT float64,
	now time.Time,
) (CandidateEvaluation, bool) {
	return r.evaluateCandidateWithOptions(peer, circuit, req, maxRTT, now, false, false, time.Time{})
}

func (r *MeshRouter) evaluateCandidateWithOptions(
	peer PeerNode,
	circuit CircuitState,
	req RouteRequest,
	maxRTT float64,
	now time.Time,
	requirePositiveMeasuredHeadroom bool,
	heartbeatExpired bool,
	ttlAnchorAt time.Time,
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
	now = now.Round(0)
	staleAnchor := ttlAnchorAt
	if staleAnchor.IsZero() {
		staleAnchor = peer.LastSeenAt
	}
	staleAnchor = staleAnchor.Round(0)
	if !peer.IsLocal && (heartbeatExpired || (!staleAnchor.IsZero() && now.Sub(staleAnchor) > r.cfg.PeerStaleTTL)) {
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

	headroom := resolveMemoryHeadroom(peer.Telemetry.Hardware)
	if useDiscreteVRAMAccounting(peer.Telemetry.Hardware) && !headroom.freeKnown {
		eval.RejectReason = "insufficient_vram_headroom"
		return eval, false
	}
	if requirePositiveMeasuredHeadroom && hasUnavailableMeasuredHeadroom(peer.Telemetry.Hardware, headroom) {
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
		if req.RequiredMemoryBytes > 0 && (!headroom.freeKnown || headroom.freeBytes < req.RequiredMemoryBytes) {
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
	if headroom.freeKnown && headroom.totalKnown && headroom.totalBytes > 0 {
		headroomRatio := clampFloat(float64(headroom.freeBytes)/float64(headroom.totalBytes), 0, 1)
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

func hasUnavailableMeasuredHeadroom(hw wire.SystemTelemetryHardware, h memoryHeadroom) bool {
	if useDiscreteVRAMAccounting(hw) {
		return !h.freeKnown || h.freeBytes == 0
	}
	if h.totalKnown && h.totalBytes > 0 {
		return !h.freeKnown || h.freeBytes == 0
	}
	return false
}

func isValidPort(port string) bool {
	if len(port) == 0 || len(port) > 5 {
		return false
	}
	for i := range len(port) {
		if port[i] < '0' || port[i] > '9' {
			return false
		}
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 1 && n <= 65535
}

func isValidIPv6Zone(zone string) bool {
	if zone == "" {
		return false
	}
	for i := range len(zone) {
		b := zone[i]
		isAlpha := (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
		isDigit := b >= '0' && b <= '9'
		if !isAlpha && !isDigit && b != '.' && b != '_' && b != '-' {
			return false
		}
	}
	return true
}

func isValidEndpointURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	for i := range len(trimmed) {
		b := trimmed[i]
		if b <= 0x20 || b >= 0x7f {
			return false
		}
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if u.User != nil || u.Host == "" {
		return false
	}
	if strings.HasSuffix(u.Host, ":") {
		return false
	}
	for _, r := range u.Host {
		if r <= 0x20 || r >= 0x7f || unicode.IsSpace(r) {
			return false
		}
	}

	if strings.ContainsAny(u.Host, "[]") {
		if u.Host[0] != '[' || strings.Count(u.Host, "[") != 1 || strings.Count(u.Host, "]") != 1 {
			return false
		}
		closeIdx := strings.IndexByte(u.Host, ']')
		rest := u.Host[closeIdx+1:]
		if rest == "" {
			if splitHost, _, err := net.SplitHostPort(u.Host + ":443"); err != nil || splitHost == "" {
				return false
			}
		} else {
			if rest[0] != ':' || len(rest) == 1 {
				return false
			}
			splitHost, splitPort, err := net.SplitHostPort(u.Host)
			if err != nil || splitHost == "" || !isValidPort(splitPort) {
				return false
			}
		}
		host := u.Hostname()
		if host == "" {
			return false
		}
		for _, r := range host {
			if r <= 0x20 || r >= 0x7f || unicode.IsSpace(r) {
				return false
			}
		}
		addr, err := netip.ParseAddr(host)
		if err != nil || !addr.Is6() {
			return false
		}
		if zone := addr.Zone(); zone != "" && !isValidIPv6Zone(zone) {
			return false
		}
		return true
	}

	if strings.Contains(u.Host, ":") {
		splitHost, splitPort, err := net.SplitHostPort(u.Host)
		if err != nil || splitHost == "" || !isValidPort(splitPort) {
			return false
		}
	}
	host := u.Hostname()
	if host == "" || strings.ContainsAny(host, "[]%:") {
		return false
	}
	for _, r := range host {
		if r <= 0x20 || r >= 0x7f || unicode.IsSpace(r) {
			return false
		}
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.Is4()
	}
	return isValidDNSName(host)
}

func isValidDNSName(host string) bool {
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	if strings.HasSuffix(host, ".") {
		if len(host) == 1 {
			return false
		}
		host = host[:len(host)-1]
	}
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := range len(label) {
			b := label[i]
			isAlpha := (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
			isDigit := b >= '0' && b <= '9'
			if !isAlpha && !isDigit && b != '-' {
				return false
			}
		}
	}
	if len(labels) > 1 {
		last := labels[len(labels)-1]
		allDigits := true
		for i := range len(last) {
			if last[i] < '0' || last[i] > '9' {
				allDigits = false
				break
			}
		}
		if allDigits {
			return false
		}
	}
	return true
}

func maxTime(times ...time.Time) time.Time {
	var best time.Time
	for _, t := range times {
		if t.IsZero() {
			continue
		}
		if best.IsZero() || t.After(best) {
			best = t
		}
	}
	return best
}

func isBetterEndpointValue(a, b trackedEndpoint) bool {
	aValid := !a.rttInvalid
	bValid := !b.rttInvalid
	if aValid != bValid {
		return aValid
	}
	if aValid {
		return a.rttMs < b.rttMs
	}
	return false
}

func hasAnyValidEndpointURL(peer PeerNode) bool {
	if isValidEndpointURL(peer.EndpointURL) {
		return true
	}
	for _, alt := range peer.AltEndpoints {
		if isValidEndpointURL(alt.URL) {
			return true
		}
	}
	return false
}

func collectSimpleTrackedEndpoints(peer PeerNode, clampNow time.Time) []trackedEndpoint {
	sampleAt := peer.LastSeenAt
	if !clampNow.IsZero() && (sampleAt.IsZero() || sampleAt.After(clampNow)) {
		sampleAt = clampNow
	}
	return collectEndpoints(peer, sampleAt, false, !peer.IsLocal)
}

func collectRemoteEndpoints(peer PeerNode, sampleAt time.Time, expired bool) []trackedEndpoint {
	return collectEndpoints(peer, sampleAt, expired, true)
}

func collectEndpoints(peer PeerNode, sampleAt time.Time, expired bool, validateURL bool) []trackedEndpoint {
	out := make([]trackedEndpoint, 0, 1+len(peer.AltEndpoints))
	add := func(src DiscoverySource, rawURL string, rtt float64, markedInvalid bool) {
		u := strings.TrimSpace(rawURL)
		if u == "" || (validateURL && !isValidEndpointURL(u)) {
			return
		}
		ep := trackedEndpoint{source: src, url: u, rttMs: -1, rttInvalid: true}
		if !markedInvalid && isValidRTT(rtt) {
			ep.rttMs = rtt
			ep.rttInvalid = false
			ep.expired = expired
			if !expired {
				ep.observedRTTAt = sampleAt
				ep.rttTTLAnchorAt = sampleAt
			}
		}
		for i := range out {
			if out[i].url == u && out[i].source == src {
				if isBetterEndpointValue(ep, out[i]) {
					out[i] = ep
				}
				return
			}
		}
		out = append(out, ep)
	}
	add(peer.DiscoverySource, peer.EndpointURL, peer.RTTMs, peer.RTTInvalid)
	for _, alt := range peer.AltEndpoints {
		add(alt.Source, alt.URL, alt.RTTMs, false)
	}
	return out
}

func pruneAndBoundEndpoints(
	eps []trackedEndpoint,
	primaryURL string,
	primarySrc DiscoverySource,
	now time.Time,
	ttl time.Duration,
) []trackedEndpoint {
	if len(eps) == 0 {
		return eps
	}
	var (
		primary    trackedEndpoint
		hasPrimary bool
		freshAlts  []trackedEndpoint
	)
	for _, ep := range eps {
		if !hasPrimary && ep.url == primaryURL && ep.source == primarySrc {
			primary = ep
			hasPrimary = true
			continue
		}
		if ep.rttInvalid || ep.expired || !isValidRTT(ep.rttMs) || isEndpointExpired(ep, now, ttl) {
			continue
		}
		freshAlts = append(freshAlts, ep)
	}
	if !hasPrimary {
		if len(freshAlts) > 0 {
			primary = freshAlts[0]
			freshAlts = freshAlts[1:]
		} else {
			return eps[:1]
		}
	}
	maxAlts := maxTrackedEndpointsPerPeer - 1
	if len(freshAlts) > maxAlts {
		sort.Slice(freshAlts, func(i, j int) bool {
			if freshAlts[i].rttMs != freshAlts[j].rttMs {
				return freshAlts[i].rttMs < freshAlts[j].rttMs
			}
			if freshAlts[i].url != freshAlts[j].url {
				return freshAlts[i].url < freshAlts[j].url
			}
			return freshAlts[i].source < freshAlts[j].source
		})
		freshAlts = freshAlts[:maxAlts]
	}
	out := make([]trackedEndpoint, 0, 1+len(freshAlts))
	out = append(out, primary)
	out = append(out, freshAlts...)
	return out
}

func cloneTrackedEndpoints(eps []trackedEndpoint) []trackedEndpoint {
	if eps == nil {
		return nil
	}
	return append([]trackedEndpoint(nil), eps...)
}

func findTrackedEndpoint(eps []trackedEndpoint, urlStr string, src DiscoverySource) (trackedEndpoint, bool) {
	for _, ep := range eps {
		if ep.url == urlStr && ep.source == src {
			return ep, true
		}
	}
	for _, ep := range eps {
		if ep.url == urlStr {
			return ep, true
		}
	}
	return trackedEndpoint{}, false
}

func isEndpointExpired(ep trackedEndpoint, now time.Time, ttl time.Duration) bool {
	if ep.expired {
		return true
	}
	if now.IsZero() || ttl <= 0 || ep.rttTTLAnchorAt.IsZero() {
		return false
	}
	return now.Sub(ep.rttTTLAnchorAt) > ttl
}

func updateActiveEndpointRTT(rec *peerRecord, rttMs float64, now time.Time) {
	apply := func(ep *trackedEndpoint) {
		ep.rttMs = rttMs
		ep.rttInvalid = false
		ep.expired = false
		ep.observedRTTAt = now
		ep.rttTTLAnchorAt = now
	}
	updated := false
	for i := range rec.endpoints {
		if rec.endpoints[i].url == rec.node.EndpointURL && rec.endpoints[i].source == rec.node.DiscoverySource {
			apply(&rec.endpoints[i])
			updated = true
		}
	}
	if !updated {
		for i := range rec.endpoints {
			if rec.endpoints[i].url == rec.node.EndpointURL {
				apply(&rec.endpoints[i])
				updated = true
			}
		}
	}
	if !updated && isValidEndpointURL(rec.node.EndpointURL) {
		rec.endpoints = append(rec.endpoints, trackedEndpoint{
			source:         rec.node.DiscoverySource,
			url:            rec.node.EndpointURL,
			rttMs:          rttMs,
			rttInvalid:     false,
			expired:        false,
			observedRTTAt:  now,
			rttTTLAnchorAt: now,
		})
	}
}

func isCrossRewindEndpoint(ep trackedEndpoint, exportLastSeen time.Time) bool {
	if !ep.observedRTTAt.IsZero() && !ep.rttTTLAnchorAt.IsZero() && ep.rttTTLAnchorAt.Before(ep.observedRTTAt) {
		return true
	}
	return !exportLastSeen.IsZero() && !ep.observedRTTAt.IsZero() && ep.observedRTTAt.After(exportLastSeen)
}

func buildCanonicalAltEndpoints(
	eps []trackedEndpoint,
	primaryURL string,
	primarySrc DiscoverySource,
	now time.Time,
	ttl time.Duration,
	exportLastSeen time.Time,
) ([]PeerEndpoint, time.Time) {
	if len(eps) <= 1 {
		return nil, time.Time{}
	}
	alts := make([]PeerEndpoint, 0, len(eps)-1)
	var oldestValidAt time.Time
	for _, ep := range eps {
		if ep.url == primaryURL && ep.source == primarySrc {
			continue
		}
		if ep.rttInvalid || !isValidRTT(ep.rttMs) || isEndpointExpired(ep, now, ttl) || isCrossRewindEndpoint(ep, exportLastSeen) {
			continue
		}
		alts = append(alts, PeerEndpoint{
			Source: ep.source,
			URL:    ep.url,
			RTTMs:  ep.rttMs,
		})
		if !ep.observedRTTAt.IsZero() && (oldestValidAt.IsZero() || ep.observedRTTAt.Before(oldestValidAt)) {
			oldestValidAt = ep.observedRTTAt
		}
	}
	if len(alts) == 0 {
		return nil, time.Time{}
	}
	return alts, oldestValidAt
}

func resolveBestEndpoint(peer PeerNode) (string, DiscoverySource, float64) {
	endpoints := collectSimpleTrackedEndpoints(peer, time.Time{})
	chosen, valid := selectCanonicalEndpoint(
		endpoints,
		time.Time{},
		0,
		strings.TrimSpace(peer.EndpointURL),
		peer.DiscoverySource,
	)
	if !valid {
		return chosen.url, chosen.source, 0
	}
	return chosen.url, chosen.source, chosen.rttMs
}

func selectCanonicalEndpoint(
	endpoints []trackedEndpoint,
	now time.Time,
	ttl time.Duration,
	preferURL string,
	preferSrc DiscoverySource,
) (trackedEndpoint, bool) {
	if len(endpoints) == 0 {
		return trackedEndpoint{source: preferSrc}, false
	}
	// First prefer fresh valid endpoints within defaultMaxRTTMs so an in-cap
	// endpoint (e.g. Tailscale 249ms) is never shadowed by an over-cap mDNS (251ms).
	if ep, ok := selectEndpointWithinCap(endpoints, defaultMaxRTTMs, now, ttl, preferURL, preferSrc); ok {
		return ep, true
	}
	// Otherwise choose the best fresh valid endpoint overall (preserves display RTT > defaultMaxRTTMs).
	if ep, ok := selectEndpointWithinCap(endpoints, math.Inf(1), now, ttl, preferURL, preferSrc); ok {
		return ep, true
	}
	// No fresh valid RTT exists. Preserve the caller-supplied primary endpoint
	// when present so an invalid alternate cannot displace a valid-URL primary;
	// only fall back across alternates when the primary URL was blank/invalid.
	var (
		fallback    trackedEndpoint
		hasFallback bool
	)
	if preferURL != "" {
		for _, ep := range endpoints {
			if ep.url == preferURL && ep.source == preferSrc {
				fallback = ep
				hasFallback = true
				break
			}
		}
	}
	if !hasFallback {
		fallback = endpoints[0]
		for _, ep := range endpoints[1:] {
			if ep.source == DiscoverySourceMDNS && fallback.source == DiscoverySourceTailscale {
				fallback = ep
			}
		}
	}
	fallback.rttMs = 0
	fallback.rttInvalid = true
	fallback.observedRTTAt = time.Time{}
	fallback.rttTTLAnchorAt = time.Time{}
	return fallback, false
}

func selectEndpointWithinCap(
	endpoints []trackedEndpoint,
	maxRTT float64,
	now time.Time,
	ttl time.Duration,
	preferURL string,
	preferSrc DiscoverySource,
) (trackedEndpoint, bool) {
	if len(endpoints) == 0 {
		return trackedEndpoint{}, false
	}

	isBetter := func(a, b trackedEndpoint) bool {
		if a.rttMs != b.rttMs {
			return a.rttMs < b.rttMs
		}
		aPref := a.url == preferURL && a.source == preferSrc
		bPref := b.url == preferURL && b.source == preferSrc
		if aPref != bPref {
			return aPref
		}
		if a.url != b.url {
			return a.url < b.url
		}
		return a.source < b.source
	}

	var (
		fastest  trackedEndpoint
		hasFast  bool
		bestMDNS trackedEndpoint
		hasMDNS  bool
	)

	for _, ep := range endpoints {
		if ep.rttInvalid || !isValidRTT(ep.rttMs) || isEndpointExpired(ep, now, ttl) || ep.rttMs > maxRTT {
			continue
		}
		if !hasFast || isBetter(ep, fastest) {
			fastest = ep
			hasFast = true
		}
		if ep.source == DiscoverySourceMDNS && (!hasMDNS || isBetter(ep, bestMDNS)) {
			bestMDNS = ep
			hasMDNS = true
		}
	}

	if !hasFast {
		return trackedEndpoint{}, false
	}
	if fastest.source == DiscoverySourceTailscale && hasMDNS && bestMDNS.rttMs <= fastest.rttMs+3.0 {
		return bestMDNS, true
	}
	return fastest, true
}

func classifyEndpointFailure(endpoints []trackedEndpoint, now time.Time, ttl time.Duration) string {
	hasFreshValid := false
	hasExpiredValid := false
	for _, ep := range endpoints {
		if ep.rttInvalid {
			continue
		}
		if isEndpointExpired(ep, now, ttl) {
			hasExpiredValid = true
			continue
		}
		if !isValidRTT(ep.rttMs) {
			continue
		}
		hasFreshValid = true
	}
	if hasFreshValid {
		return "rtt_exceeds_limit"
	}
	if hasExpiredValid {
		return "rtt_stale"
	}
	return "invalid_rtt"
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

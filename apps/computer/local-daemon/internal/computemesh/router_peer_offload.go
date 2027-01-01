package computemesh

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	// HeaderMeshOffloadHop tracks the mesh peer offload hop count on HTTP requests
	// so multi-host offload cycles (Peer A -> Peer B -> Peer A) fail closed.
	HeaderMeshOffloadHop = "X-Linger-Mesh-Offload-Hop"
	// HeaderComputeRoute reports the non-secret execution route selected by the gateway.
	HeaderComputeRoute = "X-Linger-Compute-Route"
	// ComputeRouteMeshPeer identifies responses served by a verified LAN ComputeMesh peer.
	ComputeRouteMeshPeer = "mesh-peer"
	// MaxMeshOffloadHops bounds peer offload to a single verified LAN hop.
	MaxMeshOffloadHops = 1
)

var (
	// ErrOffloadHopLimitExceeded indicates the request already traversed a mesh peer hop
	// or carried a malformed hop-count header.
	ErrOffloadHopLimitExceeded = errors.New("compute mesh offload hop limit exceeded")
	// ErrDisallowedOffloadEndpoint indicates an endpoint URL lies outside the permitted
	// remote LAN (RFC1918 / ULA) or Tailscale mesh boundary, or targets a loopback,
	// unspecified, link-local, metadata, multicast, or public address.
	ErrDisallowedOffloadEndpoint = errors.New("compute mesh offload endpoint is outside permitted LAN boundary")
)

type offloadTelemetryCounters struct {
	selected       atomic.Uint64
	succeeded      atomic.Uint64
	failed         atomic.Uint64
	loopPrevented  atomic.Uint64
	rejectedNonLAN atomic.Uint64
}

// OffloadTelemetrySnapshot reports secret-free peer offload counters.
type OffloadTelemetrySnapshot struct {
	Selected       uint64 `json:"selected"`
	Succeeded      uint64 `json:"succeeded"`
	Failed         uint64 `json:"failed"`
	LoopPrevented  uint64 `json:"loop_prevented"`
	RejectedNonLAN uint64 `json:"rejected_non_lan"`
}

// OffloadRequest describes a local-contention inference request seeking a healthy LAN peer.
type OffloadRequest struct {
	ModelID             string
	ServedModel         string
	Aliases             []string
	RequiredMemoryBytes uint64
	MaxAcceptableRTTMs  float64
	AllowColdLoad       bool
	IncomingHop         int
	InboundHeaders      http.Header
	ExcludePeerIDs      []string
	SelfEndpoints       []string
}

// OffloadTarget holds a verified, healthy LAN peer endpoint selected for single-hop offload.
type OffloadTarget struct {
	PeerID          string          `json:"peer_id"`
	DisplayName     string          `json:"display_name"`
	BaseURL         string          `json:"base_url"`
	DiscoverySource DiscoverySource `json:"discovery_source"`
	ModelID         string          `json:"model_id"`
	ModelWarm       bool            `json:"model_warm"`
	RTTMs           float64         `json:"rtt_ms"`
	FreeMemoryBytes uint64          `json:"free_memory_bytes"`
	ActiveLoad      uint64          `json:"active_load"`
	Score           float64         `json:"score"`
	NextHop         int             `json:"next_hop"`
	ProbeGeneration uint64          `json:"probe_generation,omitempty"`
	AuthToken       string          `json:"-"`
}

// String redacts AuthToken if an OffloadTarget is formatted in logs.
func (t OffloadTarget) String() string {
	return fmt.Sprintf("OffloadTarget{peer=%s source=%s model=%s warm=%t hop=%d}",
		t.PeerID, t.DiscoverySource, t.ModelID, t.ModelWarm, t.NextHop)
}

// ParseOffloadHopHeader parses X-Linger-Mesh-Offload-Hop case-insensitively across
// all header entries, failing closed on duplicate, negative, malformed, or >= 1 values.
func ParseOffloadHopHeader(h http.Header) (hop int, allowed bool) {
	if len(h) == 0 {
		return 0, true
	}
	var values []string
	for k, vals := range h {
		if strings.EqualFold(strings.TrimSpace(k), HeaderMeshOffloadHop) {
			values = append(values, vals...)
		}
	}
	if len(values) == 0 {
		return 0, true
	}
	if len(values) > 1 {
		return MaxMeshOffloadHops, false
	}
	trimmed := strings.TrimSpace(values[0])
	if trimmed == "" || len(trimmed) > 4 {
		return MaxMeshOffloadHops, false
	}
	for i := range len(trimmed) {
		if trimmed[i] < '0' || trimmed[i] > '9' {
			return MaxMeshOffloadHops, false
		}
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil || n < 0 {
		return MaxMeshOffloadHops, false
	}
	return n, n < MaxMeshOffloadHops
}

// IsAllowedOffloadPeerIP reports whether addr is a permitted remote LAN or
// mesh peer IP (RFC1918 private, IPv6 ULA, or Tailscale CGNAT 100.64.0.0/10),
// strictly rejecting loopback (127.0.0.0/8, ::1, ::ffff:127.0.0.0/104),
// unspecified (0.0.0.0/8, ::), link-local/IMDS, multicast, zoned, reserved,
// globally routable public addresses, and every IP assigned to this host's own
// network interfaces (failing closed if interface enumeration fails).
func IsAllowedOffloadPeerIP(addr netip.Addr) bool {
	if netaddr.IsDisallowedMetadataOrSpecial(addr) {
		return false
	}
	ip := addr.Unmap()
	if ip.IsLoopback() ||
		ip.IsUnspecified() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() {
		return false
	}
	if !netaddr.IsPrivateIP(ip) {
		return false
	}
	isLocal, err := IsLocalInterfaceIP(ip)
	if err != nil || isLocal {
		return false
	}
	return true
}

// IsAllowedOffloadPeerHost reports whether rawHost is a permitted remote mesh
// DNS hostname (single-label mDNS .local excluding localhost.local, or
// Tailscale MagicDNS *.ts.net with at least 3 dots). IP literals, localhost
// variants, trailing dots, non-canonical numeric hosts, metadata hostnames,
// and public domains are rejected fail-closed.
func IsAllowedOffloadPeerHost(rawHost string) bool {
	trimmed := strings.TrimSpace(rawHost)
	if trimmed == "" || strings.HasSuffix(trimmed, ".") {
		return false
	}
	if err := netaddr.ValidateHostSyntax(trimmed); err != nil {
		return false
	}
	normHost := netaddr.NormalizeHost(trimmed)
	if _, ipErr := netip.ParseAddr(normHost); ipErr == nil {
		return false
	}
	return isAllowedMeshDNSName(normHost)
}

// ValidateOffloadEndpointURL verifies that raw is a clean HTTP(S) base URL with no
// userinfo, query, fragment, whitespace, trailing empty port colon, leading-zero
// port, IPv6 zone, trailing host dot, or path traversal, targeting strictly a
// remote LAN (RFC1918 / ULA), Tailscale mesh (100.64.0.0/10 / .ts.net), or mDNS
// single-label .local peer endpoint. All loopback, host own-NIC, unspecified,
// link-local/IMDS, multicast, reserved, and public endpoints fail closed with
// ErrDisallowedOffloadEndpoint.
func ValidateOffloadEndpointURL(raw string) (canonicalURL string, hostPort string, isLoopback bool, err error) {
	if raw == "" || strings.ContainsAny(raw, "?#") {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	for i := range len(raw) {
		if raw[i] <= 0x20 || raw[i] >= 0x7f {
			return "", "", false, ErrDisallowedOffloadEndpoint
		}
	}
	trimmed := strings.TrimRight(raw, "/")
	if trimmed == "" || !isValidEndpointURL(trimmed) {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	u, parseErr := url.Parse(trimmed)
	if parseErr != nil || u.User != nil || u.Host == "" || strings.HasSuffix(u.Host, ":") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	scheme := strings.ToLower(u.Scheme)
	if (scheme != "http" && scheme != "https") || strings.Contains(u.Host, "%") {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	escapedPath := u.EscapedPath()
	lowerEscaped := strings.ToLower(escapedPath)
	if hasDotPathSegment(u.Path) || strings.Contains(lowerEscaped, "%2f") || strings.Contains(lowerEscaped, "%5c") {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	rawHost := u.Hostname()
	port := u.Port()
	if port != "" {
		if !IsValidPort(port) {
			return "", "", false, ErrDisallowedOffloadEndpoint
		}
	} else if scheme == "https" {
		port = "443"
	} else {
		port = "80"
	}
	if strings.HasSuffix(rawHost, ".") {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	if err := netaddr.ValidateHostSyntax(rawHost); err != nil {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	normHost := netaddr.NormalizeHost(rawHost)
	if ip, ipErr := netip.ParseAddr(normHost); ipErr == nil {
		if ip.Is4In6() || !IsAllowedOffloadPeerIP(ip) {
			return "", "", false, ErrDisallowedOffloadEndpoint
		}
		return scheme + "://" + strings.ToLower(u.Host) + escapedPath, net.JoinHostPort(ip.String(), port), false, nil
	}
	if !isAllowedMeshDNSName(normHost) {
		return "", "", false, ErrDisallowedOffloadEndpoint
	}
	return scheme + "://" + strings.ToLower(u.Host) + escapedPath, net.JoinHostPort(normHost, port), false, nil
}

func hasDotPathSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return true
		}
	}
	return false
}

func isAllowedMeshDNSName(normHost string) bool {
	if !isValidDNSName(normHost) || netaddr.IsMetadataHostname(normHost) || netaddr.IsNonCanonicalNumericHost(normHost) {
		return false
	}
	if normHost == "localhost" || strings.HasSuffix(normHost, ".localhost") || normHost == "localhost.local" {
		return false
	}
	if strings.HasSuffix(normHost, ".local") {
		return strings.Count(normHost, ".") == 1
	}
	return strings.HasSuffix(normHost, ".ts.net") && strings.Count(normHost, ".") >= 3
}

type selfEndpointFilter struct {
	hostPorts map[string]struct{}
}

func normalizeSelfEndpointHostPort(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	var rawHost, port string
	if strings.Contains(trimmed, "://") {
		u, err := url.Parse(trimmed)
		if err != nil || u.Host == "" || strings.HasSuffix(u.Host, ":") {
			return "", false
		}
		rawHost = u.Hostname()
		port = u.Port()
		if port == "" {
			switch strings.ToLower(u.Scheme) {
			case "https":
				port = "443"
			case "http":
				port = "80"
			default:
				return "", false
			}
		}
	} else {
		var err error
		rawHost, port, err = net.SplitHostPort(trimmed)
		if err != nil {
			return "", false
		}
	}
	canonPort, ok := canonicalizeSelfEndpointPort(port)
	if !ok {
		return "", false
	}
	norm := netaddr.NormalizeHost(rawHost)
	if norm == "" {
		return "", false
	}
	if ip, ipErr := netip.ParseAddr(norm); ipErr == nil {
		return net.JoinHostPort(ip.Unmap().WithZone("").String(), canonPort), true
	}
	return net.JoinHostPort(norm, canonPort), true
}

func newSelfEndpointFilter(rawList []string) selfEndpointFilter {
	f := selfEndpointFilter{
		hostPorts: make(map[string]struct{}),
	}
	for _, raw := range rawList {
		if hp, ok := normalizeSelfEndpointHostPort(raw); ok {
			f.hostPorts[hp] = struct{}{}
		}
	}
	return f
}

func (f selfEndpointFilter) matches(hostPort string) bool {
	_, exact := f.hostPorts[hostPort]
	return exact
}

// IsSelfEndpoint reports whether hostPort matches any endpoint in selfEndpoints
// (accepting either host:port entries or full HTTP(S) URLs), canonicalizing IP
// literals and decimal port strings (including leading zeros) before comparison.
func IsSelfEndpoint(hostPort string, selfEndpoints []string) bool {
	if len(selfEndpoints) == 0 {
		return false
	}
	normTarget, ok := normalizeSelfEndpointHostPort(hostPort)
	if !ok {
		return false
	}
	return newSelfEndpointFilter(selfEndpoints).matches(normTarget)
}

// SetPeerAuthToken associates a scoped mesh bearer token with peerID without
// exposing it in PeerNode snapshots. Passing an empty token clears any stored token.
func (r *MeshRouter) SetPeerAuthToken(peerID, token string) {
	if r == nil {
		return
	}
	id := strings.TrimSpace(peerID)
	if id == "" {
		return
	}
	tok := strings.TrimSpace(token)
	r.mu.Lock()
	defer r.mu.Unlock()
	if tok == "" {
		delete(r.peerTokens, id)
		return
	}
	if r.peerTokens == nil {
		r.peerTokens = make(map[string]string)
	}
	r.peerTokens[id] = tok
}

// ClearPeerAuthToken removes any stored mesh bearer token for peerID.
func (r *MeshRouter) ClearPeerAuthToken(peerID string) {
	r.SetPeerAuthToken(peerID, "")
}

// SetPeerTokenResolver configures an optional callback invoked outside router locks
// to resolve scoped mesh bearer tokens dynamically when no static token is set.
func (r *MeshRouter) SetPeerTokenResolver(fn func(peerID string) string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.tokenResolver = fn
	r.mu.Unlock()
}

// OffloadStats returns a snapshot of peer offload selection and outcome counters.
func (r *MeshRouter) OffloadStats() OffloadTelemetrySnapshot {
	if r == nil {
		return OffloadTelemetrySnapshot{}
	}
	return OffloadTelemetrySnapshot{
		Selected:       r.offloadStats.selected.Load(),
		Succeeded:      r.offloadStats.succeeded.Load(),
		Failed:         r.offloadStats.failed.Load(),
		LoopPrevented:  r.offloadStats.loopPrevented.Load(),
		RejectedNonLAN: r.offloadStats.rejectedNonLAN.Load(),
	}
}

type offloadCandidatePick struct {
	target  OffloadTarget
	circuit CircuitState
}

func isBetterOffloadPick(a, b *offloadCandidatePick) bool {
	if b == nil {
		return true
	}
	at, bt := a.target, b.target
	if at.Score != bt.Score {
		return at.Score > bt.Score
	}
	if at.ModelWarm != bt.ModelWarm {
		return at.ModelWarm
	}
	if at.ActiveLoad != bt.ActiveLoad {
		return at.ActiveLoad < bt.ActiveLoad
	}
	if at.FreeMemoryBytes != bt.FreeMemoryBytes {
		return at.FreeMemoryBytes > bt.FreeMemoryBytes
	}
	if at.RTTMs != bt.RTTMs {
		return at.RTTMs < bt.RTTMs
	}
	return at.PeerID < bt.PeerID
}

func collectWantedModels(req OffloadRequest) []string {
	var out []string
	add := func(s string) {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			return
		}
		for _, existing := range out {
			if strings.EqualFold(existing, trimmed) {
				return
			}
		}
		out = append(out, trimmed)
	}
	add(req.ModelID)
	add(req.ServedModel)
	for _, alias := range req.Aliases {
		add(alias)
	}
	return out
}

func matchPeerAdvertisedModel(peerModels, wanted []string) (matched string, ok bool) {
	for _, want := range wanted {
		for _, adv := range peerModels {
			if trimmed := strings.TrimSpace(adv); trimmed != "" && strings.EqualFold(trimmed, want) {
				return trimmed, true
			}
		}
	}
	return "", false
}

// SelectOffloadPeer chooses the highest-scoring healthy, verified LAN/mesh peer
// eligible to serve req during local ExclusiveLease or MemoryArbiter contention.
func (r *MeshRouter) SelectOffloadPeer(ctx context.Context, req OffloadRequest) (OffloadTarget, bool, error) {
	if ctx != nil && ctx.Err() != nil {
		return OffloadTarget{}, false, ctx.Err()
	}
	if r == nil {
		return OffloadTarget{}, false, nil
	}
	if req.IncomingHop < 0 || req.IncomingHop >= MaxMeshOffloadHops {
		r.offloadStats.loopPrevented.Add(1)
		return OffloadTarget{}, false, ErrOffloadHopLimitExceeded
	}
	if req.InboundHeaders != nil {
		if hop, allowed := ParseOffloadHopHeader(req.InboundHeaders); !allowed || hop >= MaxMeshOffloadHops {
			r.offloadStats.loopPrevented.Add(1)
			return OffloadTarget{}, false, ErrOffloadHopLimitExceeded
		}
	}

	maxRTT := req.MaxAcceptableRTTMs
	if !isFinite(maxRTT) || maxRTT <= 0 {
		maxRTT = defaultMaxRTTMs
	}
	wantedModels := collectWantedModels(req)
	selfFilter := newSelfEndpointFilter(req.SelfEndpoints)

	var (
		best          *offloadCandidatePick
		probeGen      uint64
		staticToken   string
		tokenResolver func(string) string
		rejectedLAN   uint64
	)

	r.mu.Lock()
	now := r.nowWall()
	r.reconcileAnchorsAndExpiryLocked(now)
	tokenResolver = r.tokenResolver

	for _, rec := range r.peers {
		if rec.node.IsLocal || !rec.node.Online || containsTrimmedID(req.ExcludePeerIDs, rec.node.PeerID) {
			continue
		}
		circuit := r.effectiveCircuitStateLocked(rec, now)
		if circuit == CircuitOpen || (circuit == CircuitHalfOpen && r.halfOpenProbeActiveLocked(rec, now)) {
			continue
		}
		rawEndpoints := rec.endpoints
		if len(rawEndpoints) == 0 {
			rawEndpoints = collectSimpleTrackedEndpoints(rec.node, time.Time{})
		}
		lanEndpoints := make([]trackedEndpoint, 0, len(rawEndpoints))
		for _, ep := range rawEndpoints {
			canonURL, hp, isLoop, valErr := ValidateOffloadEndpointURL(ep.url)
			if valErr != nil || isLoop || selfFilter.matches(hp) {
				continue
			}
			ep.url = canonURL
			lanEndpoints = append(lanEndpoints, ep)
		}
		if len(lanEndpoints) == 0 {
			if len(rawEndpoints) > 0 {
				rejectedLAN++
			}
			continue
		}
		chosenEP, inCap := selectEndpointWithinCap(lanEndpoints, maxRTT, now, r.cfg.PeerStaleTTL, rec.node.EndpointURL, rec.node.DiscoverySource)
		if !inCap {
			continue
		}
		matchedModel, warm, modelOK := resolvePeerOffloadModel(rec.node, wantedModels, req)
		if !modelOK {
			continue
		}
		evalPeer := rec.node
		evalPeer.EndpointURL = chosenEP.url
		evalPeer.DiscoverySource = chosenEP.source
		evalPeer.RTTMs = chosenEP.rttMs
		evalPeer.RTTInvalid = false

		routeModel := ""
		if len(wantedModels) > 0 {
			routeModel = matchedModel
		}
		eval, _ := r.evaluateCandidateWithOptions(evalPeer, circuit, RouteRequest{
			ModelID:             routeModel,
			RequiredMemoryBytes: req.RequiredMemoryBytes,
			MaxAcceptableRTTMs:  maxRTT,
			AllowColdLoad:       req.AllowColdLoad,
		}, maxRTT, now, true, rec.heartbeatExpired, rec.ttlAnchorAt)
		if !eval.Eligible {
			continue
		}
		headroom := resolveMemoryHeadroom(evalPeer.Telemetry.Hardware)
		inf := evalPeer.Telemetry.Inference
		adjustedScore := eval.Score.Total
		if inf.TotalSlots == 0 && inf.ActiveRequestsCount > 0 {
			adjustedScore = round1(max(0.0, adjustedScore-min(10.0, float64(inf.ActiveRequestsCount)*2.5)))
		}
		pick := &offloadCandidatePick{
			target: OffloadTarget{
				PeerID:          evalPeer.PeerID,
				DisplayName:     evalPeer.DisplayName,
				BaseURL:         chosenEP.url,
				DiscoverySource: chosenEP.source,
				ModelID:         matchedModel,
				ModelWarm:       warm,
				RTTMs:           chosenEP.rttMs,
				FreeMemoryBytes: headroom.freeBytes,
				ActiveLoad:      saturatingAddUint64(inf.ActiveRequestsCount, inf.QueuedRequestsCount),
				Score:           adjustedScore,
				NextHop:         req.IncomingHop + 1,
			},
			circuit: circuit,
		}
		if isBetterOffloadPick(pick, best) {
			best = pick
		}
	}

	if rejectedLAN > 0 {
		r.offloadStats.rejectedNonLAN.Add(rejectedLAN)
	}
	if best == nil {
		r.mu.Unlock()
		return OffloadTarget{}, false, nil
	}
	if best.circuit == CircuitHalfOpen {
		if rec, ok := r.peers[best.target.PeerID]; ok {
			r.nextProbeGen++
			rec.halfOpenProbeGen = r.nextProbeGen
			rec.halfOpenProbeInFlight = true
			rec.halfOpenProbeSince = now
			probeGen = rec.halfOpenProbeGen
		}
	}
	staticToken = r.peerTokens[best.target.PeerID]
	r.mu.Unlock()

	out := best.target
	out.ProbeGeneration = probeGen
	out.AuthToken = staticToken
	if out.AuthToken == "" && tokenResolver != nil {
		out.AuthToken = strings.TrimSpace(tokenResolver(out.PeerID))
	}
	r.offloadStats.selected.Add(1)
	return out, true, nil
}

func resolvePeerOffloadModel(node PeerNode, wantedModels []string, req OffloadRequest) (matched string, warm bool, ok bool) {
	matched = strings.TrimSpace(req.ModelID)
	if matched == "" {
		matched = strings.TrimSpace(req.ServedModel)
	}
	if len(wantedModels) == 0 {
		return matched, true, true
	}
	if m, found := matchPeerAdvertisedModel(node.LoadedModels, wantedModels); found {
		return m, true, true
	}
	if !req.AllowColdLoad {
		return "", false, false
	}
	if m, found := matchPeerAdvertisedModel(node.AvailableModels, wantedModels); found {
		return m, false, true
	}
	if len(node.LoadedModels) == 0 && len(node.AvailableModels) == 0 {
		return matched, false, true
	}
	return "", false, false
}

// RecordOffloadSuccess records a completed offloaded peer call, closing any
// matching half-open circuit probe without mutating heartbeat LastSeenAt anchors.
func (r *MeshRouter) RecordOffloadSuccess(peerID string, probeGen uint64, _ float64) {
	if r == nil {
		return
	}
	if id := strings.TrimSpace(peerID); id != "" && r.RecordProbeSuccess(id, probeGen) {
		r.offloadStats.succeeded.Add(1)
	}
}

// RecordOffloadFailure records a failed offloaded peer call and updates the peer's
// circuit breaker without holding locks across network operations.
func (r *MeshRouter) RecordOffloadFailure(peerID string, probeGen uint64) CircuitState {
	if r == nil {
		return CircuitClosed
	}
	id := strings.TrimSpace(peerID)
	if id == "" {
		return CircuitClosed
	}
	state, applied := r.RecordProbeFailure(id, probeGen)
	if applied {
		r.offloadStats.failed.Add(1)
	}
	return state
}

// ReleaseOffloadProbe releases an unused half-open probe reservation when a caller
// aborts before dispatching the offloaded network request.
func (r *MeshRouter) ReleaseOffloadProbe(peerID string, probeGen uint64) {
	if r == nil || probeGen == 0 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if rec, ok := r.peers[strings.TrimSpace(peerID)]; ok && rec.halfOpenProbeInFlight && rec.halfOpenProbeGen == probeGen {
		rec.halfOpenProbeInFlight = false
		rec.halfOpenProbeSince = time.Time{}
		rec.halfOpenProbeGen = 0
	}
}

// ExcludeAndAppend returns a copy of base with peerID appended if not already present.
func ExcludeAndAppend(base []string, peerID string) []string {
	trimmed := strings.TrimSpace(peerID)
	if trimmed == "" || containsTrimmedID(base, trimmed) {
		return slices.Clone(base)
	}
	return append(slices.Clone(base), trimmed)
}

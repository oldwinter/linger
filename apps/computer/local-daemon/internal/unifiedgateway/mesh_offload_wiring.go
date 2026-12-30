package unifiedgateway

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	defaultMeshHeaderTimeout   = 15 * time.Second
	maxMeshPeerOffloadAttempts = 2
)

// MeshOffloadRouter selects healthy LAN ComputeMesh peers when local inference
// admission is refused under ExclusiveLease / MemoryArbiter contention.
// *computemesh.MeshRouter implements this interface directly.
type MeshOffloadRouter interface {
	SelectOffloadPeer(ctx context.Context, req computemesh.OffloadRequest) (computemesh.OffloadTarget, bool, error)
	RecordOffloadSuccess(peerID string, probeGen uint64, observedRTTMs float64)
	RecordOffloadFailure(peerID string, probeGen uint64) computemesh.CircuitState
}

type meshOffloadProbeReleaser interface {
	ReleaseOffloadProbe(peerID string, probeGen uint64)
}

// GameModeStatusProvider reports live Game-Mode Auto-Yield status so UnifiedGateway
// can offload inference to a healthy LAN peer while local GPU work is yielding.
// *computemesh.GameModeYieldController implements this interface directly.
type GameModeStatusProvider interface {
	Status() computemesh.YieldStatus
}

type meshRouterBox struct{ router MeshOffloadRouter }
type gameModeBox struct{ provider GameModeStatusProvider }
type contentionFnBox struct {
	fn func(ctx context.Context, modelID string) error
}

type meshOffloadState struct {
	router          atomic.Pointer[meshRouterBox]
	httpClient      atomic.Pointer[http.Client]
	gameMode        atomic.Pointer[gameModeBox]
	contentionCheck atomic.Pointer[contentionFnBox]
	headerTimeoutNs atomic.Int64
	defaultClientMu sync.Mutex
	defaultClient   *http.Client

	airgapGenMu  sync.Mutex
	airgapCtx    context.Context
	airgapCancel context.CancelFunc
}

type inboundMeshHopKey struct{}
type activeMeshOffloadKey struct{}

type inboundMeshHopInfo struct {
	hop     int
	allowed bool
}

func withInboundMeshHop(ctx context.Context, h http.Header) context.Context {
	hop, allowed := computemesh.ParseOffloadHopHeader(h)
	return context.WithValue(ctx, inboundMeshHopKey{}, inboundMeshHopInfo{hop: hop, allowed: allowed})
}

func inboundMeshHopFromContext(ctx context.Context) (hop int, allowed bool) {
	if ctx == nil {
		return 0, true
	}
	if info, ok := ctx.Value(inboundMeshHopKey{}).(inboundMeshHopInfo); ok {
		return info.hop, info.allowed
	}
	return 0, true
}

func withActiveMeshOffload(ctx context.Context, sess *meshOffloadSession) context.Context {
	if sess == nil {
		return ctx
	}
	return context.WithValue(ctx, activeMeshOffloadKey{}, sess)
}

func activeMeshOffloadFromContext(ctx context.Context) *meshOffloadSession {
	if ctx == nil {
		return nil
	}
	sess, _ := ctx.Value(activeMeshOffloadKey{}).(*meshOffloadSession)
	return sess
}

func (s *Service) initMeshOffload(opts Options) {
	s.SetMeshOffloadRouter(opts.MeshOffload)
	s.SetMeshHTTPClient(opts.MeshHTTPClient)
	s.SetMeshHeaderTimeout(opts.MeshHeaderTimeout)
	s.SetGameModeController(opts.GameMode)
	s.SetLocalContentionCheck(opts.LocalContentionCheck)
}

// SetMeshOffloadRouter wires or clears the optional LAN ComputeMesh offload router.
func (s *Service) SetMeshOffloadRouter(router MeshOffloadRouter) {
	if s == nil {
		return
	}
	if router == nil {
		s.meshOffload.router.Store(nil)
		return
	}
	s.meshOffload.router.Store(&meshRouterBox{router: router})
}

// MeshOffloadRouter returns the currently configured MeshOffloadRouter, if any.
func (s *Service) MeshOffloadRouter() MeshOffloadRouter {
	if s == nil {
		return nil
	}
	if box := s.meshOffload.router.Load(); box != nil {
		return box.router
	}
	return nil
}

// SetMeshHTTPClient overrides the SSRF-guarded LAN HTTP client used for peer offload.
func (s *Service) SetMeshHTTPClient(client *http.Client) {
	if s == nil {
		return
	}
	if client == nil {
		s.meshOffload.httpClient.Store(nil)
		return
	}
	cp := *client
	if cp.Transport == nil {
		cp.Transport = newMeshOffloadHTTPClientWithOptions(meshOffloadDialOptions{
			timeout:         10 * time.Second,
			selfEndpointsFn: s.selfGatewayEndpoints,
		}).Transport
	}
	cp.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	s.meshOffload.httpClient.Store(&cp)
}

// SetMeshHeaderTimeout overrides the response-header timeout for offloaded LAN requests.
func (s *Service) SetMeshHeaderTimeout(timeout time.Duration) {
	if s == nil {
		return
	}
	if timeout <= 0 {
		s.meshOffload.headerTimeoutNs.Store(0)
		return
	}
	s.meshOffload.headerTimeoutNs.Store(int64(timeout))
}

// SetGameModeController wires or clears the optional Game-Mode Auto-Yield status provider.
func (s *Service) SetGameModeController(gm GameModeStatusProvider) {
	if s == nil {
		return
	}
	if gm == nil {
		s.meshOffload.gameMode.Store(nil)
		return
	}
	s.meshOffload.gameMode.Store(&gameModeBox{provider: gm})
}

// SetLocalContentionCheck wires or clears an optional pre-flight local contention hook.
func (s *Service) SetLocalContentionCheck(fn func(ctx context.Context, modelID string) error) {
	if s == nil {
		return
	}
	if fn == nil {
		s.meshOffload.contentionCheck.Store(nil)
		return
	}
	s.meshOffload.contentionCheck.Store(&contentionFnBox{fn: fn})
}

var (
	meshDisallowedAWSIMDSv4     = netip.MustParseAddr("169.254.169.254")
	meshDisallowedAlibabaIMDSv4 = netip.MustParseAddr("100.100.100.200")
	meshDisallowedAWSIMDSv6     = netip.MustParseAddr("fd00:ec2::254")
)

func isMeshOffloadImmediateRejectIP(ip netip.Addr) bool {
	return ip.IsLoopback() ||
		ip.IsUnspecified() ||
		ip == meshDisallowedAWSIMDSv4 ||
		ip == meshDisallowedAlibabaIMDSv4 ||
		ip == meshDisallowedAWSIMDSv6
}

type meshOffloadDialOptions struct {
	timeout         time.Duration
	lookupIP        func(ctx context.Context, network, host string) ([]netip.Addr, error)
	selfEndpointsFn func() []string
	isLocalIP       func(addr netip.Addr) (bool, error)
}

func newMeshOffloadDialContext(
	timeout time.Duration,
	lookupIP func(ctx context.Context, network, host string) ([]netip.Addr, error),
) func(ctx context.Context, network, address string) (net.Conn, error) {
	return newMeshOffloadDialContextWithOptions(meshOffloadDialOptions{
		timeout:  timeout,
		lookupIP: lookupIP,
	})
}

func newMeshOffloadDialContextWithOptions(
	opts meshOffloadDialOptions,
) func(ctx context.Context, network, address string) (net.Conn, error) {
	timeout := opts.timeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	lookupIP := opts.lookupIP
	if lookupIP == nil {
		lookupIP = net.DefaultResolver.LookupNetIP
	}
	isLocalIP := opts.isLocalIP
	if isLocalIP == nil {
		isLocalIP = computemesh.IsLocalInterfaceIP
	}
	snapshotSelfEndpoints := func() []string {
		if opts.selfEndpointsFn == nil {
			return nil
		}
		return opts.selfEndpointsFn()
	}
	checkRemotePeerIP := func(addr netip.Addr) error {
		isLocal, err := isLocalIP(addr)
		if err != nil || isLocal {
			return computemesh.ErrDisallowedOffloadEndpoint
		}
		if !computemesh.IsAllowedOffloadPeerIP(addr) {
			return computemesh.ErrDisallowedOffloadEndpoint
		}
		return nil
	}
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			if airgap.Enabled() {
				return airgap.ErrBlocked
			}
			addrPort, err := netip.ParseAddrPort(address)
			if err != nil {
				return computemesh.ErrDisallowedOffloadEndpoint
			}
			if err := checkRemotePeerIP(addrPort.Addr()); err != nil {
				return err
			}
			if selfEndpoints := snapshotSelfEndpoints(); len(selfEndpoints) > 0 {
				canonHP := net.JoinHostPort(
					addrPort.Addr().Unmap().WithZone("").String(),
					strconv.Itoa(int(addrPort.Port())),
				)
				if computemesh.IsSelfEndpoint(canonHP, selfEndpoints) {
					return computemesh.ErrDisallowedOffloadEndpoint
				}
			}
			return nil
		},
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if airgap.Enabled() {
			return nil, airgap.ErrBlocked
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, computemesh.ErrDisallowedOffloadEndpoint
		}
		rawHost := strings.TrimSpace(host)
		if rawHost == "" || rawHost != host || !computemesh.IsValidPort(port) || strings.HasSuffix(rawHost, ".") {
			return nil, computemesh.ErrDisallowedOffloadEndpoint
		}
		if err := netaddr.ValidateHostSyntax(rawHost); err != nil {
			return nil, computemesh.ErrDisallowedOffloadEndpoint
		}
		normHost := netaddr.NormalizeHost(rawHost)
		selfEndpoints := snapshotSelfEndpoints()
		if ip, parseErr := netip.ParseAddr(normHost); parseErr == nil {
			if ip.Is4In6() {
				return nil, computemesh.ErrDisallowedOffloadEndpoint
			}
			if err := checkRemotePeerIP(ip); err != nil {
				return nil, err
			}
			canonHP := net.JoinHostPort(ip.Unmap().WithZone("").String(), port)
			if computemesh.IsSelfEndpoint(canonHP, selfEndpoints) {
				return nil, computemesh.ErrDisallowedOffloadEndpoint
			}
			return dialer.DialContext(ctx, network, canonHP)
		}
		if !computemesh.IsAllowedOffloadPeerHost(rawHost) {
			return nil, computemesh.ErrDisallowedOffloadEndpoint
		}
		if computemesh.IsSelfEndpoint(net.JoinHostPort(normHost, port), selfEndpoints) {
			return nil, computemesh.ErrDisallowedOffloadEndpoint
		}
		ips, err := lookupIP(ctx, "ip", normHost)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, computemesh.ErrDisallowedOffloadEndpoint
		}
		allowed := make([]netip.Addr, 0, len(ips))
		for _, rawIP := range ips {
			if !rawIP.IsValid() {
				continue
			}
			unmapped := rawIP.Unmap().WithZone("")
			if isMeshOffloadImmediateRejectIP(unmapped) {
				return nil, computemesh.ErrDisallowedOffloadEndpoint
			}
			isLocal, localErr := isLocalIP(unmapped)
			if localErr != nil || isLocal {
				return nil, computemesh.ErrDisallowedOffloadEndpoint
			}
			if computemesh.IsSelfEndpoint(net.JoinHostPort(unmapped.String(), port), selfEndpoints) {
				return nil, computemesh.ErrDisallowedOffloadEndpoint
			}
			if rawIP.Zone() != "" {
				continue
			}
			if !computemesh.IsAllowedOffloadPeerIP(unmapped) {
				continue
			}
			allowed = append(allowed, unmapped)
		}
		if len(allowed) == 0 {
			return nil, computemesh.ErrDisallowedOffloadEndpoint
		}
		var lastErr error
		for _, ip := range netaddr.PreferIPv4(allowed) {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func newMeshOffloadHTTPClient() *http.Client {
	return newMeshOffloadHTTPClientWithOptions(meshOffloadDialOptions{
		timeout: 10 * time.Second,
	})
}

func newMeshOffloadHTTPClientWithOptions(opts meshOffloadDialOptions) *http.Client {
	tr := airgap.CloneDefaultTransport()
	tr.Proxy = nil
	tr.DialContext = newMeshOffloadDialContextWithOptions(opts)
	tr.Dial = nil
	tr.DialTLS = nil
	tr.DialTLSContext = nil
	tr.MaxIdleConns = 32
	tr.MaxIdleConnsPerHost = 8
	tr.IdleConnTimeout = 60 * time.Second
	tr.TLSHandshakeTimeout = 10 * time.Second
	tr.ExpectContinueTimeout = 1 * time.Second
	return &http.Client{
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func (s *Service) effectiveMeshHTTPClient() *http.Client {
	if custom := s.meshOffload.httpClient.Load(); custom != nil {
		return custom
	}
	s.meshOffload.defaultClientMu.Lock()
	defer s.meshOffload.defaultClientMu.Unlock()
	if s.meshOffload.defaultClient == nil {
		s.meshOffload.defaultClient = newMeshOffloadHTTPClientWithOptions(meshOffloadDialOptions{
			timeout:         10 * time.Second,
			selfEndpointsFn: s.selfGatewayEndpoints,
		})
	}
	return s.meshOffload.defaultClient
}

func (s *Service) effectiveMeshHeaderTimeout() time.Duration {
	if ns := s.meshOffload.headerTimeoutNs.Load(); ns > 0 {
		return time.Duration(ns)
	}
	if s.upstreamIdleTimeout > 0 && s.upstreamIdleTimeout < defaultMeshHeaderTimeout {
		return s.upstreamIdleTimeout
	}
	return defaultMeshHeaderTimeout
}

func (s *Service) canAttemptMeshOffload(ctx context.Context) bool {
	if s == nil || s.MeshOffloadRouter() == nil || s.isAirgapActive() {
		return false
	}
	hop, allowed := inboundMeshHopFromContext(ctx)
	return allowed && hop >= 0 && hop < computemesh.MaxMeshOffloadHops
}

func (s *Service) meshAirgapContext() context.Context {
	s.meshOffload.airgapGenMu.Lock()
	defer s.meshOffload.airgapGenMu.Unlock()
	if s.meshOffload.airgapCtx == nil {
		s.meshOffload.airgapCtx, s.meshOffload.airgapCancel = context.WithCancel(context.Background())
	}
	return s.meshOffload.airgapCtx
}

func (s *Service) cancelActiveMeshOffloadsOnAirgap() {
	if s == nil {
		return
	}
	s.meshOffload.airgapGenMu.Lock()
	cancel := s.meshOffload.airgapCancel
	s.meshOffload.airgapCtx = nil
	s.meshOffload.airgapCancel = nil
	s.meshOffload.airgapGenMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *Service) selfGatewayEndpoints() []string {
	s.mu.RLock()
	running := s.running
	port := s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	s.airgapMu.RLock()
	lanIPs := append([]string(nil), s.lanBoundIPs...)
	s.airgapMu.RUnlock()
	s.mu.RUnlock()
	if !running || port <= 0 {
		return nil
	}
	portStr := strconv.Itoa(port)
	out := make([]string, 0, 1+len(lanIPs))
	out = append(out, net.JoinHostPort("127.0.0.1", portStr))
	for _, ip := range lanIPs {
		out = append(out, net.JoinHostPort(ip, portStr))
	}
	return out
}

func (s *Service) precheckLocalContention(ctx context.Context, canonicalID string) error {
	if box := s.meshOffload.gameMode.Load(); box != nil && box.provider != nil {
		st := box.provider.Status()
		if st.Enabled && st.State == computemesh.YieldStateYielding {
			return &GatewayError{
				Code:    localmodels.CodeMemoryArbiterExclusiveLeaseActive,
				Message: localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterExclusiveLeaseActive),
				Status:  http.StatusServiceUnavailable,
			}
		}
	}
	if box := s.meshOffload.contentionCheck.Load(); box != nil && box.fn != nil {
		return box.fn(ctx, canonicalID)
	}
	return nil
}

func isContentionGatewayCode(code string) bool {
	if localmodels.IsMemoryArbiterRefusalCode(code) {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "memory_insufficient",
		"exclusive_lease_active",
		"insufficient_memory",
		"local_busy",
		"local_backend_busy",
		"game_mode_yielding",
		"model_concurrency_limit",
		"model_queue_timeout",
		"model_busy_unloading":
		return true
	default:
		return false
	}
}

func classifyLocalContention(err error, canonicalID string) (*resolutionError, bool) {
	if err == nil {
		return nil, false
	}
	target := sanitizeSafeMetricTarget(canonicalID)
	if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
		return &resolutionError{
			Status:       http.StatusServiceUnavailable,
			ErrType:      "overloaded_error",
			Code:         strings.ToLower(arbCode),
			Message:      localmodels.MemoryArbiterSafeMessage(arbCode),
			MetricTarget: target,
		}, true
	}
	var gErr *GatewayError
	if errors.As(err, &gErr) && isContentionGatewayCode(gErr.Code) {
		code := strings.ToLower(strings.TrimSpace(gErr.Code))
		if code == "model_concurrency_limit" {
			return &resolutionError{
				Status:       http.StatusTooManyRequests,
				ErrType:      "rate_limit_error",
				Code:         code,
				Message:      "Local model is at maximum concurrency with a full wait queue; retry shortly.",
				MetricTarget: target,
			}, true
		}
		msg := localmodels.MemoryArbiterSafeMessage(gErr.Code)
		if code == "local_busy" || code == "local_backend_busy" {
			msg = "Local model backend is temporarily busy; retry shortly."
		}
		return &resolutionError{
			Status:       http.StatusServiceUnavailable,
			ErrType:      "overloaded_error",
			Code:         code,
			Message:      msg,
			MetricTarget: target,
		}, true
	}
	var rErr *resolutionError
	if errors.As(err, &rErr) && isContentionGatewayCode(rErr.Code) {
		cp := *rErr
		cp.Code = strings.ToLower(strings.TrimSpace(cp.Code))
		if cp.MetricTarget == "" {
			cp.MetricTarget = target
		} else {
			cp.MetricTarget = sanitizeSafeMetricTarget(cp.MetricTarget)
		}
		if cp.Code == "model_concurrency_limit" {
			cp.Status = http.StatusTooManyRequests
			cp.ErrType = "rate_limit_error"
			return &cp, true
		}
		cp.Status = http.StatusServiceUnavailable
		cp.ErrType = "overloaded_error"
		switch cp.Code {
		case "model_queue_timeout", "model_busy_unloading":
			// Preserve locally formatted message generated from canonicalID.
		case "local_busy", "local_backend_busy":
			cp.Message = "Local model backend is temporarily busy; retry shortly."
		default:
			cp.Message = localmodels.MemoryArbiterSafeMessage(cp.Code)
		}
		return &cp, true
	}
	return nil, false
}

type meshOffloadSession struct {
	router      MeshOffloadRouter
	offloadReq  computemesh.OffloadRequest
	target      computemesh.OffloadTarget
	fallbackErr error
	startedAt   time.Time

	mu          sync.Mutex
	dispatched  bool
	settled     bool
	cancelBound context.CancelFunc
}

func (m *meshOffloadSession) ReleaseUnused() {
	if m == nil {
		return
	}
	m.mu.Lock()
	shouldRelease := !m.dispatched && !m.settled && m.target.ProbeGeneration > 0
	peerID := m.target.PeerID
	probeGen := m.target.ProbeGeneration
	if shouldRelease {
		m.settled = true
	}
	m.mu.Unlock()
	if shouldRelease {
		if rel, ok := m.router.(meshOffloadProbeReleaser); ok {
			rel.ReleaseOffloadProbe(peerID, probeGen)
		}
	}
}

func (m *meshOffloadSession) bindAttempt(target computemesh.OffloadTarget, startedAt time.Time, cancel context.CancelFunc) {
	m.mu.Lock()
	m.target = target
	m.startedAt = startedAt
	m.dispatched = true
	m.settled = false
	m.cancelBound = cancel
	m.mu.Unlock()
}

func (m *meshOffloadSession) RecordSuccess(now time.Time) {
	if m == nil || m.router == nil {
		return
	}
	m.mu.Lock()
	if m.settled {
		m.mu.Unlock()
		return
	}
	m.settled = true
	target := m.target
	rttMs := float64(now.Sub(m.startedAt).Milliseconds())
	m.mu.Unlock()
	if rttMs < 0 {
		rttMs = 0
	}
	m.router.RecordOffloadSuccess(target.PeerID, target.ProbeGeneration, rttMs)
}

func (m *meshOffloadSession) RecordFailure() {
	if m == nil || m.router == nil {
		return
	}
	m.mu.Lock()
	if m.settled {
		m.mu.Unlock()
		return
	}
	m.settled = true
	target := m.target
	m.mu.Unlock()
	m.router.RecordOffloadFailure(target.PeerID, target.ProbeGeneration)
}

func (m *meshOffloadSession) MarkCancelled() {
	if m == nil {
		return
	}
	m.mu.Lock()
	alreadySettled := m.settled
	m.settled = true
	target := m.target
	m.mu.Unlock()
	if !alreadySettled && target.ProbeGeneration > 0 {
		if rel, ok := m.router.(meshOffloadProbeReleaser); ok {
			rel.ReleaseOffloadProbe(target.PeerID, target.ProbeGeneration)
		}
	}
}

func (m *meshOffloadSession) Close() {
	if m == nil {
		return
	}
	m.mu.Lock()
	cancel := m.cancelBound
	m.cancelBound = nil
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	m.MarkCancelled()
}

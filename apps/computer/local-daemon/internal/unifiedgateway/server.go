package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	maxMetricsRingSize         = 100
	defaultReadHeaderTTL       = 10 * time.Second
	defaultServerIdleTTL       = 120 * time.Second
	defaultUpstreamIdleTimeout = 2 * time.Minute
	defaultClientReadTimeout   = 30 * time.Second
	defaultClientWriteTimeout  = 30 * time.Second
	defaultLANRefreshInterval  = 15 * time.Second
	gracefulStopTimeout        = 5 * time.Second
)

type listenerBoundaryKey struct{}

const (
	listenerBoundaryLocal = "local"
	listenerBoundaryLAN   = "lan"
)

// Options configures a Unified Gateway Service instance.
type Options struct {
	StateDirectory      string
	Catalog             ModelCatalog
	HTTPClient          *http.Client
	DiscoverLANIPs      func() []string
	AirgapEnabled       func() bool
	RecordActivity      func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64)
	Listen              func(network, addr string) (net.Listener, error)
	MaxWaiters          int
	QueueTimeout        time.Duration
	UpstreamIdleTimeout time.Duration
	ClientReadTimeout   time.Duration
	ClientWriteTimeout  time.Duration
	LANRefreshInterval  time.Duration
	Now                 func() time.Time
}

// EndpointURLs describes all client-facing protocol URLs served by the gateway.
type EndpointURLs struct {
	Base             string `json:"base"`
	OpenAIChat       string `json:"openai_chat"`
	OpenAIResponses  string `json:"openai_responses"`
	AnthropicMessage string `json:"anthropic_messages"`
	Models           string `json:"models"`
}

// StatusSnapshot is the secret-free runtime & configuration state exposed to UI/CLI.
type StatusSnapshot struct {
	Running                       bool            `json:"running"`
	Enabled                       bool            `json:"enabled"`
	Port                          int             `json:"port"`
	BoundPort                     int             `json:"bound_port,omitempty"`
	BindAddress                   string          `json:"bind_address,omitempty"`
	BaseURL                       string          `json:"base_url"`
	Endpoints                     EndpointURLs    `json:"endpoints"`
	LANEnabled                    bool            `json:"lan_enabled"`
	LANEffective                  bool            `json:"lan_effective"`
	LANAddresses                  []string        `json:"lan_addresses"`
	LANBaseURLs                   []string        `json:"lan_base_urls"`
	AirgapEnabled                 bool            `json:"airgap_enabled"`
	AirgapLANSuspended            bool            `json:"airgap_lan_suspended"`
	AllowUnauthenticatedLocalhost bool            `json:"allow_unauthenticated_localhost"`
	AuthRequiredEffective         bool            `json:"auth_required_effective"`
	AutoLoadIdle                  bool            `json:"auto_load_idle"`
	IdleUnloadTTLSec              int             `json:"idle_unload_ttl_sec"`
	ActiveRequests                int64           `json:"active_requests"`
	HasAPIKey                     bool            `json:"has_api_key"`
	MaskedAPIKey                  string          `json:"masked_api_key"`
	KeyRotatedAt                  string          `json:"key_rotated_at,omitempty"`
	ModelCount                    int             `json:"model_count"`
	ExposedModelCount             int             `json:"exposed_model_count"`
	LoadedModelCount              int             `json:"loaded_model_count"`
	LastErrorCode                 string          `json:"last_error_code,omitempty"`
	LastError                     string          `json:"last_error,omitempty"`
	ModelExposure                 map[string]bool `json:"model_exposure"`
	UpdatedAt                     string          `json:"updated_at,omitempty"`
}

// ModelEntry is returned by GET /v1/unified-gateway/models for the UI list.
type ModelEntry struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	PiModel        string   `json:"pi_model"`
	State          string   `json:"state"`
	Engine         string   `json:"engine,omitempty"`
	ContextTokens  uint64   `json:"context_tokens,omitempty"`
	Vision         bool     `json:"vision"`
	Reasoning      bool     `json:"reasoning"`
	Efforts        []string `json:"efforts,omitempty"`
	MaxConcurrency int      `json:"max_concurrency"`
	Exposed        bool     `json:"exposed"`
	ActiveRequests int      `json:"active_requests"`
}

// RequestMetric stores one secret-free call telemetry record in memory.
type RequestMetric struct {
	AtMs             int64  `json:"at_ms"`
	Protocol         string `json:"protocol"`
	ModelID          string `json:"model_id"`
	Boundary         string `json:"boundary"`
	Status           int    `json:"status"`
	DurationMs       int64  `json:"duration_ms"`
	TTFTMs           int64  `json:"ttft_ms"`
	PromptTokens     int    `json:"prompt_tokens"`
	CompletionTokens int    `json:"completion_tokens"`
	RequestBytes     int64  `json:"request_bytes"`
	ResponseBytes    int64  `json:"response_bytes"`
	State            string `json:"state"`
}

// MetricsSnapshot is returned by GET /v1/unified-gateway/metrics.
type MetricsSnapshot struct {
	TotalRequests    int64           `json:"total_requests"`
	ActiveRequests   int64           `json:"active_requests"`
	ErrorRequests    int64           `json:"error_requests"`
	BlockedRequests  int64           `json:"blocked_requests"`
	PromptTokens     int64           `json:"prompt_tokens"`
	CompletionTokens int64           `json:"completion_tokens"`
	Recent           []RequestMetric `json:"recent"`
}

type boundServer struct {
	ip       string
	boundary string
	srv      *http.Server
	ln       net.Listener
	cancel   context.CancelFunc
}

// Service owns the Unified Gateway HTTP listeners, config/secret persistence,
// Airgap LAN suspension, model scheduling, and observability metrics.
type Service struct {
	stateDir            string
	catalog             ModelCatalog
	httpClient          *http.Client
	discoverLANIPs      func() []string
	airgapEnabled       func() bool
	recordActivity      func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64)
	listen              func(network, addr string) (net.Listener, error)
	limiter             *concurrencyManager
	upstreamIdleTimeout time.Duration
	clientReadTimeout   time.Duration
	clientWriteTimeout  time.Duration
	now                 func() time.Time
	handler             http.Handler

	// lifecycleMu serializes all state-mutating lifecycle transitions and disk
	// persistence. Lock ordering: ALWAYS acquire lifecycleMu before mu.
	lifecycleMu sync.Mutex

	mu                 sync.RWMutex
	cfg                Config
	secret             Secret
	running            bool
	desiredRunning     bool
	generation         uint64
	boundPort          int
	bindAddr           string
	lanEffective       bool
	lanBoundIPs        []string
	airgapActive       bool
	airgapSyncEpoch    string
	airgapSyncVersion  uint64
	airgapLANSuspended bool
	lastErrorCode      string
	lastError          string
	loopbackServer     *boundServer
	lanServers         []*boundServer
	drainingLANServers []*boundServer
	activeDrainCancel  context.CancelFunc
	stopRefreshCh      chan struct{}
	unsubAirgap        func()
	closed             bool

	refreshWG      sync.WaitGroup
	activeRequests atomic.Int64

	metricsMu       sync.Mutex
	totalRequests   int64
	errorRequests   int64
	blockedRequests int64
	totalPromptTok  int64
	totalCompTok    int64
	recentMetrics   []RequestMetric
}

// NewService constructs a Unified Gateway Service, loading persisted settings
// and ensuring a valid CSPRNG API key exists in owner-only (0600) storage.
func NewService(opts Options) (*Service, error) {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	client := opts.HTTPClient
	if client == nil {
		client = newLoopbackHTTPClient()
	}
	discoverLAN := opts.DiscoverLANIPs
	if discoverLAN == nil {
		discoverLAN = DiscoverLANAddresses
	}
	airgapFn := opts.AirgapEnabled
	if airgapFn == nil {
		airgapFn = airgap.Enabled
	}
	recordFn := opts.RecordActivity
	if recordFn == nil {
		recordFn = networkactivity.RecordUnifiedGatewayEvent
	}
	listenFn := opts.Listen
	if listenFn == nil {
		listenFn = net.Listen
	}
	idleTimeout := opts.UpstreamIdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = defaultUpstreamIdleTimeout
	}
	readTimeout := opts.ClientReadTimeout
	if readTimeout <= 0 {
		readTimeout = defaultClientReadTimeout
	}
	writeTimeout := opts.ClientWriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = defaultClientWriteTimeout
	}
	lanRefreshInterval := opts.LANRefreshInterval
	if lanRefreshInterval == 0 {
		lanRefreshInterval = defaultLANRefreshInterval
	}

	cfg, err := loadConfig(opts.StateDirectory)
	if err != nil {
		slog.Warn("unified_gateway.config_load_fallback", "error", err)
		cfg = DefaultConfig()
	}
	sec, err := loadOrCreateSecret(opts.StateDirectory, nowFn)
	if err != nil {
		return nil, err
	}

	s := &Service{
		stateDir:            strings.TrimSpace(opts.StateDirectory),
		catalog:             opts.Catalog,
		httpClient:          client,
		discoverLANIPs:      discoverLAN,
		airgapEnabled:       airgapFn,
		recordActivity:      recordFn,
		listen:              listenFn,
		limiter:             newConcurrencyManager(opts.MaxWaiters, opts.QueueTimeout),
		upstreamIdleTimeout: idleTimeout,
		clientReadTimeout:   readTimeout,
		clientWriteTimeout:  writeTimeout,
		now:                 nowFn,
		cfg:                 cfg,
		secret:              sec,
		airgapActive:        airgapFn(),
	}
	s.handler = s.buildGatewayHandler()
	if opts.AirgapEnabled == nil {
		s.unsubAirgap = airgap.OnChange(func(enabled bool) {
			s.SetAirgapEnabled(enabled)
		})
	}
	if lanRefreshInterval > 0 {
		stopCh := make(chan struct{})
		s.stopRefreshCh = stopCh
		s.refreshWG.Add(1)
		go func() {
			defer s.refreshWG.Done()
			ticker := time.NewTicker(lanRefreshInterval)
			defer ticker.Stop()
			for {
				select {
				case <-stopCh:
					return
				case <-ticker.C:
					s.reconcileLANListeners(false)
				}
			}
		}()
	}
	return s, nil
}

// StartIfEnabled boots the gateway listener on daemon startup when the user
// previously left it enabled.
func (s *Service) StartIfEnabled() error {
	s.mu.RLock()
	enabled := s.cfg.Enabled
	s.mu.RUnlock()
	if !enabled {
		return nil
	}
	_, err := s.Start()
	return err
}

// Config returns a copy of the current gateway configuration.
func (s *Service) Config() Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cfg.Clone()
}

// SecretAPIKey returns the active raw API key (owner-only control path).
func (s *Service) SecretAPIKey() (string, string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.secret.APIKey, s.secret.RotatedAt
}

func (s *Service) effectiveAirgapLocked() bool {
	return s.airgapEnabled() || s.airgapActive
}

func (s *Service) acceptAirgapVersionLocked(epoch string, version uint64) bool {
	if version == 0 {
		return true
	}
	if epoch != "" && epoch != s.airgapSyncEpoch {
		s.airgapSyncEpoch = epoch
		s.airgapSyncVersion = version
		return true
	}
	if version <= s.airgapSyncVersion {
		return false
	}
	s.airgapSyncVersion = version
	return true
}

func (s *Service) preemptionErrorLocked() error {
	if s.closed {
		return &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}
	return &GatewayError{
		Code:    ErrCodeTransitionCanceled,
		Message: "Unified Gateway update was canceled by a concurrent stop or shutdown.",
		Status:  409,
	}
}

// Start binds the HTTP listener(s) according to current Config and Airgap state,
// persisting enabled=true atomically within the publish lock so a concurrent
// Close or Stop can never leave disk enabled=true diverged from memory.
func (s *Service) Start() (StatusSnapshot, error) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return s.Status(context.Background()), &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}
	if s.running {
		s.mu.Unlock()
		return s.Status(context.Background()), nil
	}
	cfgCopy := s.cfg.Clone()
	airgapOn := s.effectiveAirgapLocked()
	secretKey := s.secret.APIKey
	s.desiredRunning = true
	s.generation++
	gen := s.generation
	s.mu.Unlock()

	wantLAN := cfgCopy.LANEnabled && !airgapOn
	var lanSecretErr error
	if wantLAN {
		if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
			// Fail closed on LAN while still allowing loopback service to come up.
			wantLAN = false
			lanSecretErr = err
		}
	}

	loopback, lanSrvs, actualPort, bindErr := s.bindAllListeners(cfgCopy.Port, wantLAN)
	if bindErr != nil {
		s.mu.Lock()
		if s.generation == gen {
			s.desiredRunning = false
		}
		s.mu.Unlock()
		return s.Status(context.Background()), bindErr
	}

	cfgCopy.Enabled = true
	cfgCopy.UpdatedAt = s.now().UTC().Format(time.RFC3339)

	// Commit disk persistence + in-memory publication atomically under s.mu so
	// Close()/Stop() cannot interleave between generation check and disk write.
	var discardLAN []*boundServer
	s.mu.Lock()
	if s.closed || !s.desiredRunning || s.generation != gen {
		preemptErr := s.preemptionErrorLocked()
		s.mu.Unlock()
		closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
		return s.Status(context.Background()), preemptErr
	}
	airgapNow := s.effectiveAirgapLocked()
	if airgapNow && len(lanSrvs) > 0 {
		discardLAN = lanSrvs
		lanSrvs = nil
	}
	if err := saveConfig(s.stateDir, cfgCopy); err != nil {
		s.desiredRunning = false
		s.lastErrorCode = ErrCodePersistFailed
		s.lastError = "Failed to persist gateway configuration."
		s.mu.Unlock()
		closeBoundServersImmediately(append(append([]*boundServer{loopback}, lanSrvs...), discardLAN...))
		return s.Status(context.Background()), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
			Status:  500,
		}
	}
	s.cfg = cfgCopy
	s.publishServersLocked(loopback, lanSrvs, actualPort, cfgCopy.LANEnabled, airgapNow)
	if lanSecretErr != nil {
		s.lastErrorCode = ErrCodeAuthRequiredForLAN
		s.lastError = lanSecretErr.Error()
	}
	s.mu.Unlock()

	closeBoundServersImmediately(discardLAN)
	serveBoundServer(loopback)
	for _, ls := range lanSrvs {
		serveBoundServer(ls)
	}
	return s.Status(context.Background()), lanSecretErr
}

// Stop gracefully shuts down all active HTTP listeners and persists enabled=false.
// Stop immediately interrupts any in-flight UpdateConfig drain and has absolute
// precedence so a stopped gateway can never resurrect.
func (s *Service) Stop(ctx context.Context) (StatusSnapshot, error) {
	// Preempt any active rebind drain immediately without waiting for lifecycleMu.
	s.mu.Lock()
	s.desiredRunning = false
	s.generation++
	drainCancel := s.activeDrainCancel
	s.mu.Unlock()
	if drainCancel != nil {
		drainCancel()
	}

	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.Lock()
	s.desiredRunning = false
	detachedLoop, detachedLAN := s.detachAllServersLocked()
	if len(detachedLAN) > 0 {
		s.drainingLANServers = append(s.drainingLANServers, detachedLAN...)
	}
	s.mu.Unlock()

	shutdownBoundServers(ctx, append(detachedLoop, detachedLAN...), false)

	s.mu.Lock()
	s.removeDrainingLANLocked(detachedLAN)
	cfgCopy := s.cfg.Clone()
	cfgCopy.Enabled = false
	cfgCopy.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	s.cfg = cfgCopy
	saveErr := saveConfig(s.stateDir, cfgCopy)
	if saveErr != nil {
		s.lastErrorCode = ErrCodePersistFailed
		s.lastError = "Failed to persist stopped state."
	}
	s.mu.Unlock()

	if saveErr != nil {
		return s.Status(context.Background()), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Gateway stopped, but failed to persist configuration: %v", saveErr),
			Status:  500,
		}
	}
	return s.Status(context.Background()), nil
}

// Close shuts down all listeners and unregisters Airgap callbacks without
// modifying the user's persisted enabled flag.
func (s *Service) Close(ctx context.Context) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.desiredRunning = false
	s.generation++
	drainCancel := s.activeDrainCancel
	stopRefresh := s.stopRefreshCh
	s.stopRefreshCh = nil
	s.mu.Unlock()

	if stopRefresh != nil {
		close(stopRefresh)
	}
	if drainCancel != nil {
		drainCancel()
	}

	s.lifecycleMu.Lock()
	s.mu.Lock()
	unsub := s.unsubAirgap
	s.unsubAirgap = nil
	detachedLoop, detachedLAN := s.detachAllServersLocked()
	draining := s.drainingLANServers
	s.drainingLANServers = nil
	s.mu.Unlock()

	if unsub != nil {
		unsub()
	}
	allDetached := make([]*boundServer, 0, len(detachedLoop)+len(detachedLAN)+len(draining))
	allDetached = append(allDetached, detachedLoop...)
	allDetached = append(allDetached, detachedLAN...)
	allDetached = append(allDetached, draining...)
	shutdownBoundServers(ctx, allDetached, true)
	s.lifecycleMu.Unlock()

	s.refreshWG.Wait()
}

// UpdateConfig validates and applies partial config changes atomically:
//   - Port changes while running drain old servers with Stop/Close preemption
//     and generation validation before rebinding or rolling back.
//   - LAN sharing toggles while running add/remove ONLY the separate LAN
//     listeners without interrupting active 127.0.0.1 loopback streams.
//   - Disk persistence & secret integrity checks fail closed cleanly.
func (s *Service) UpdateConfig(ctx context.Context, patch ConfigPatch) (StatusSnapshot, error) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return s.Status(ctx), &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}
	prevCfg := s.cfg.Clone()
	next := s.cfg.Clone()
	if patch.Port != nil {
		next.Port = *patch.Port
	}
	if patch.LANEnabled != nil {
		next.LANEnabled = *patch.LANEnabled
	}
	if patch.AllowUnauthenticatedLocalhost != nil {
		next.AllowUnauthenticatedLocalhost = *patch.AllowUnauthenticatedLocalhost
	}
	if patch.AutoLoadIdle != nil {
		next.AutoLoadIdle = *patch.AutoLoadIdle
	}
	if patch.IdleUnloadTTLSec != nil {
		next.IdleUnloadTTLSec = *patch.IdleUnloadTTLSec
	}
	if patch.ModelExposure != nil {
		if next.ModelExposure == nil {
			next.ModelExposure = map[string]bool{}
		}
		for k, v := range patch.ModelExposure {
			if err := validateModelExposureKey(k); err != nil {
				s.mu.Unlock()
				return s.Status(ctx), err
			}
			next.ModelExposure[strings.TrimSpace(k)] = v
		}
	}
	if err := next.Validate(); err != nil {
		s.mu.Unlock()
		return s.Status(ctx), err
	}
	// Fail-closed invariant: enabling LAN sharing cannot allow unauthenticated access.
	if next.LANEnabled && patch.AllowUnauthenticatedLocalhost != nil && *patch.AllowUnauthenticatedLocalhost {
		s.mu.Unlock()
		return s.Status(ctx), &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "Authentication cannot be disabled while LAN sharing is enabled.",
			Status:  400,
		}
	}
	if next.LANEnabled && next.AllowUnauthenticatedLocalhost {
		next.AllowUnauthenticatedLocalhost = false
	}
	next.UpdatedAt = s.now().UTC().Format(time.RFC3339)

	wasRunning := s.running
	portChanged := next.Port != prevCfg.Port
	lanChanged := next.LANEnabled != prevCfg.LANEnabled
	airgapOn := s.effectiveAirgapLocked()
	gen := s.generation
	boundPort := s.boundPort
	secretKey := s.secret.APIKey
	s.mu.Unlock()

	// Whenever enabling LAN sharing explicitly, verify on-disk 0600 secret integrity
	// fail-closed before changing state or touching any listener.
	if patch.LANEnabled != nil && *patch.LANEnabled {
		if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
			s.setLastError(ErrCodeAuthRequiredForLAN, err.Error())
			return s.Status(ctx), err
		}
	}

	// Case 1: Port change while running — drain and rebind all listeners.
	if wasRunning && portChanged {
		drainCtx, drainCancel := context.WithTimeout(context.Background(), gracefulStopTimeout)
		s.mu.Lock()
		if s.closed || !s.desiredRunning || s.generation != gen {
			preemptErr := s.preemptionErrorLocked()
			s.mu.Unlock()
			drainCancel()
			return s.Status(ctx), preemptErr
		}
		detachedLoop, detachedLAN := s.detachAllServersLocked()
		if len(detachedLAN) > 0 {
			s.drainingLANServers = append(s.drainingLANServers, detachedLAN...)
		}
		s.activeDrainCancel = drainCancel
		s.mu.Unlock()

		shutdownBoundServers(drainCtx, append(detachedLoop, detachedLAN...), false)
		drainCancel()

		s.mu.Lock()
		s.removeDrainingLANLocked(detachedLAN)
		s.activeDrainCancel = nil
		if s.closed || !s.desiredRunning || s.generation != gen {
			// Stop or Close preempted this rebind during drain — never resurrect or fake success!
			preemptErr := s.preemptionErrorLocked()
			s.mu.Unlock()
			return s.Status(ctx), preemptErr
		}
		airgapNow := s.effectiveAirgapLocked()
		secretKeyNow := s.secret.APIKey
		s.mu.Unlock()

		wantLAN := next.LANEnabled && !airgapNow
		var lanSecretErr error
		if wantLAN {
			if err := verifyDiskSecretMatches(s.stateDir, secretKeyNow); err != nil {
				wantLAN = false
				lanSecretErr = err
			}
		}

		loopback, lanSrvs, actualPort, bindErr := s.bindAllListeners(next.Port, wantLAN)
		if bindErr != nil {
			s.rollbackRebind(prevCfg, gen)
			return s.Status(ctx), bindErr
		}

		var discardLAN []*boundServer
		s.mu.Lock()
		if s.closed || !s.desiredRunning || s.generation != gen {
			preemptErr := s.preemptionErrorLocked()
			s.mu.Unlock()
			closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
			return s.Status(ctx), preemptErr
		}
		airgapCommit := s.effectiveAirgapLocked()
		if airgapCommit && len(lanSrvs) > 0 {
			discardLAN = lanSrvs
			lanSrvs = nil
		}
		if err := saveConfig(s.stateDir, next); err != nil {
			s.mu.Unlock()
			closeBoundServersImmediately(append(append([]*boundServer{loopback}, lanSrvs...), discardLAN...))
			s.rollbackRebind(prevCfg, gen)
			return s.Status(ctx), &GatewayError{
				Code:    ErrCodePersistFailed,
				Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
				Status:  500,
			}
		}
		s.cfg = next
		s.publishServersLocked(loopback, lanSrvs, actualPort, next.LANEnabled, airgapCommit)
		if lanSecretErr != nil {
			s.lastErrorCode = ErrCodeAuthRequiredForLAN
			s.lastError = lanSecretErr.Error()
		}
		s.mu.Unlock()

		closeBoundServersImmediately(discardLAN)
		serveBoundServer(loopback)
		for _, ls := range lanSrvs {
			serveBoundServer(ls)
		}
		return s.Status(ctx), lanSecretErr
	}

	// Case 2: LAN sharing toggled while running on the same port — loopback
	// listener stays untouched so active 127.0.0.1 streams never drop!
	if wasRunning && lanChanged {
		targetPort := boundPort
		if targetPort == 0 {
			targetPort = next.Port
		}
		if next.LANEnabled && !airgapOn {
			lanSrvs, bindErr := s.bindLANListeners(targetPort)
			if bindErr != nil {
				return s.Status(ctx), bindErr
			}
			var oldLAN []*boundServer
			var discardLAN []*boundServer
			s.mu.Lock()
			if s.closed || !s.desiredRunning || s.generation != gen || !s.running {
				preemptErr := s.preemptionErrorLocked()
				s.mu.Unlock()
				closeBoundServersImmediately(lanSrvs)
				return s.Status(ctx), preemptErr
			}
			airgapCommit := s.effectiveAirgapLocked()
			if airgapCommit && len(lanSrvs) > 0 {
				discardLAN = lanSrvs
				lanSrvs = nil
			}
			if err := saveConfig(s.stateDir, next); err != nil {
				s.mu.Unlock()
				closeBoundServersImmediately(append(lanSrvs, discardLAN...))
				return s.Status(ctx), &GatewayError{
					Code:    ErrCodePersistFailed,
					Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
					Status:  500,
				}
			}
			oldLAN = s.lanServers
			s.cfg = next
			s.setLANServersLocked(lanSrvs, true, airgapCommit)
			s.mu.Unlock()

			closeBoundServersImmediately(append(oldLAN, discardLAN...))
			for _, ls := range lanSrvs {
				serveBoundServer(ls)
			}
			return s.Status(ctx), nil
		}

		// Disabling LAN or enabling while Airgap is active: persist atomically, then close LAN sockets only.
		var oldLAN []*boundServer
		s.mu.Lock()
		if s.closed || s.generation != gen {
			preemptErr := s.preemptionErrorLocked()
			s.mu.Unlock()
			return s.Status(ctx), preemptErr
		}
		if err := saveConfig(s.stateDir, next); err != nil {
			s.mu.Unlock()
			return s.Status(ctx), &GatewayError{
				Code:    ErrCodePersistFailed,
				Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
				Status:  500,
			}
		}
		oldLAN = s.lanServers
		s.cfg = next
		s.setLANServersLocked(nil, next.LANEnabled, s.effectiveAirgapLocked())
		s.mu.Unlock()

		closeBoundServersImmediately(oldLAN)
		return s.Status(ctx), nil
	}

	// Case 3: Stopped OR non-listener settings changed (exposure, auth, auto-load).
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return s.Status(ctx), &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}
	if err := saveConfig(s.stateDir, next); err != nil {
		s.mu.Unlock()
		return s.Status(ctx), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
			Status:  500,
		}
	}
	s.cfg = next
	s.airgapLANSuspended = s.cfg.LANEnabled && s.effectiveAirgapLocked()
	s.mu.Unlock()
	return s.Status(ctx), nil
}

func (s *Service) rollbackRebind(prevCfg Config, gen uint64) {
	s.mu.Lock()
	canRollback := !s.closed && s.desiredRunning && s.generation == gen
	airgapNow := s.effectiveAirgapLocked()
	secretKey := s.secret.APIKey
	s.mu.Unlock()
	if !canRollback {
		return
	}
	wantLAN := prevCfg.LANEnabled && !airgapNow
	if wantLAN && verifyDiskSecretMatches(s.stateDir, secretKey) != nil {
		wantLAN = false
	}
	rbLoop, rbLAN, rbPort, rbErr := s.bindAllListeners(prevCfg.Port, wantLAN)
	if rbErr != nil {
		return
	}
	var discardLAN []*boundServer
	s.mu.Lock()
	if !s.closed && s.desiredRunning && s.generation == gen {
		airgapCommit := s.effectiveAirgapLocked()
		if airgapCommit && len(rbLAN) > 0 {
			discardLAN = rbLAN
			rbLAN = nil
		}
		s.publishServersLocked(rbLoop, rbLAN, rbPort, prevCfg.LANEnabled, airgapCommit)
		s.mu.Unlock()
		closeBoundServersImmediately(discardLAN)
		serveBoundServer(rbLoop)
		for _, ls := range rbLAN {
			serveBoundServer(ls)
		}
		return
	}
	s.mu.Unlock()
	closeBoundServersImmediately(append([]*boundServer{rbLoop}, rbLAN...))
}

// RotateAPIKey generates a fresh CSPRNG key, atomically persists it to 0600
// storage under lifecycleMu, and publishes it to memory ONLY after disk write succeeds.
func (s *Service) RotateAPIKey() (string, string, error) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return "", "", &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}

	key, err := GenerateAPIKey()
	if err != nil {
		return "", "", err
	}
	sec := Secret{
		Schema:    SecretSchema,
		APIKey:    key,
		RotatedAt: s.now().UTC().Format(time.RFC3339),
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return "", "", &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}
	if err := saveSecret(s.stateDir, sec); err != nil {
		s.mu.Unlock()
		return "", "", err
	}
	s.secret = sec
	s.mu.Unlock()
	return sec.APIKey, sec.RotatedAt, nil
}

// SetAirgapEnabled reacts immediately to in-process Air-Gapped Mode transitions.
func (s *Service) SetAirgapEnabled(enabled bool) {
	s.SetAirgapEnabledVersioned(enabled, "", 0)
}

// SetAirgapEnabledVersioned reacts to Air-Gapped Mode transitions with optional
// monotonic (epoch, version) ordering so stale timed-out IPC notifications can
// never overwrite a newer state.
//
// Critical invariant:
//   - Hardening (enabled=true) NEVER waits on lifecycleMu! Under s.mu it
//     immediately flips airgapActive, marks LAN suspended, and cancels/closes
//     EVERY running AND draining LAN server so zero LAN bytes can escape even
//     during a 5s port-rebind drain, while keeping 127.0.0.1 streams intact.
//   - Disarming (enabled=false) acquires lifecycleMu, re-verifies on-disk 0600
//     secret integrity via privatefs, and rebinds LAN listeners if lan_enabled.
func (s *Service) SetAirgapEnabledVersioned(enabled bool, epoch string, version uint64) {
	if enabled {
		s.mu.Lock()
		if s.closed || !s.acceptAirgapVersionLocked(epoch, version) {
			s.mu.Unlock()
			return
		}
		s.airgapActive = true
		toKill := make([]*boundServer, 0, len(s.lanServers)+len(s.drainingLANServers))
		toKill = append(toKill, s.lanServers...)
		toKill = append(toKill, s.drainingLANServers...)
		s.lanServers = nil
		s.drainingLANServers = nil
		s.setLANServersLocked(nil, s.cfg.LANEnabled, true)
		s.mu.Unlock()

		// Immediately cancel BaseContext and close all running + draining LAN sockets.
		closeBoundServersImmediately(toKill)
		return
	}

	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.Lock()
	if s.closed || !s.acceptAirgapVersionLocked(epoch, version) {
		s.mu.Unlock()
		return
	}
	s.airgapActive = false
	effective := s.effectiveAirgapLocked()
	lanWanted := s.cfg.LANEnabled
	running := s.running
	port := s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	gen := s.generation

	if effective {
		// External airgap callback still reports active; stay suspended.
		s.airgapLANSuspended = lanWanted
		s.lanEffective = false
		s.mu.Unlock()
		return
	}
	if !running || !lanWanted {
		s.airgapLANSuspended = false
		s.lanEffective = false
		s.mu.Unlock()
		return
	}
	if len(s.lanServers) > 0 {
		s.airgapLANSuspended = false
		s.lanEffective = true
		s.mu.Unlock()
		return
	}
	secretKey := s.secret.APIKey
	s.mu.Unlock()

	if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
		slog.Warn("unified_gateway.airgap_lan_restore_refused_secret_check", "error", err)
		s.setLastError(ErrCodeAuthRequiredForLAN, err.Error())
		return
	}

	lanSrvs, err := s.bindLANListeners(port)
	if err != nil {
		slog.Warn("unified_gateway.airgap_lan_restore_failed", "error", err)
		return
	}

	s.mu.Lock()
	if s.closed || !s.running || s.generation != gen || !s.cfg.LANEnabled || s.effectiveAirgapLocked() {
		s.mu.Unlock()
		closeBoundServersImmediately(lanSrvs)
		return
	}
	s.lastErrorCode = ""
	s.lastError = ""
	s.setLANServersLocked(lanSrvs, true, false)
	s.mu.Unlock()

	for _, ls := range lanSrvs {
		serveBoundServer(ls)
	}
}

// ReconcileLANListeners synchronously reconciles active LAN listeners against
// the current physical LAN/Tailscale IP set so NIC IP changes take effect
// without restarting the gateway or interrupting unchanged listeners.
func (s *Service) ReconcileLANListeners() {
	s.reconcileLANListeners(true)
}

func (s *Service) reconcileLANListeners(blocking bool) {
	s.mu.RLock()
	if s.closed || !s.running || !s.cfg.LANEnabled || s.effectiveAirgapLocked() {
		s.mu.RUnlock()
		return
	}
	currentIPs := slices.Clone(s.lanBoundIPs)
	s.mu.RUnlock()

	desiredIPs := normalizeLANIPList(s.discoverLANIPs())
	if sameSortedStrings(currentIPs, desiredIPs) {
		return
	}

	if blocking {
		s.lifecycleMu.Lock()
	} else if !s.lifecycleMu.TryLock() {
		return
	}
	defer s.lifecycleMu.Unlock()

	s.mu.RLock()
	if s.closed || !s.running || !s.cfg.LANEnabled || s.effectiveAirgapLocked() {
		s.mu.RUnlock()
		return
	}
	port := s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	gen := s.generation
	secretKey := s.secret.APIKey
	existingByIP := make(map[string]*boundServer, len(s.lanServers))
	for _, ls := range s.lanServers {
		if ls != nil && ls.ip != "" {
			existingByIP[ls.ip] = ls
		}
	}
	s.mu.RUnlock()

	desiredIPs = normalizeLANIPList(s.discoverLANIPs())
	desiredSet := make(map[string]struct{}, len(desiredIPs))
	for _, ip := range desiredIPs {
		desiredSet[ip] = struct{}{}
	}

	kept := make([]*boundServer, 0, len(desiredIPs))
	toAdd := make([]string, 0, len(desiredIPs))
	for _, ip := range desiredIPs {
		if existing, ok := existingByIP[ip]; ok {
			kept = append(kept, existing)
		} else {
			toAdd = append(toAdd, ip)
		}
	}
	toRemove := make([]*boundServer, 0)
	for ip, existing := range existingByIP {
		if _, ok := desiredSet[ip]; !ok {
			toRemove = append(toRemove, existing)
		}
	}

	var added []*boundServer
	if len(toAdd) > 0 {
		if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
			slog.Warn("unified_gateway.lan_refresh_refused_secret_check", "error", err)
			s.setLastError(ErrCodeAuthRequiredForLAN, err.Error())
		} else {
			var bindErr error
			added, bindErr = s.bindSpecificLANIPs(port, toAdd)
			if bindErr != nil {
				slog.Warn("unified_gateway.lan_refresh_bind_failed", "error", bindErr)
			}
		}
	}

	nextLAN := make([]*boundServer, 0, len(kept)+len(added))
	nextLAN = append(nextLAN, kept...)
	nextLAN = append(nextLAN, added...)

	s.mu.Lock()
	if s.closed || !s.running || s.generation != gen || !s.cfg.LANEnabled || s.effectiveAirgapLocked() {
		s.mu.Unlock()
		closeBoundServersImmediately(added)
		return
	}
	s.setLANServersLocked(nextLAN, true, false)
	s.mu.Unlock()

	closeBoundServersImmediately(toRemove)
	for _, ls := range added {
		serveBoundServer(ls)
	}
}

func normalizeLANIPList(raw []string) []string {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		ip := strings.TrimSpace(item)
		if ip == "" {
			continue
		}
		addr, err := netip.ParseAddr(ip)
		if err != nil {
			continue
		}
		addr = addr.Unmap()
		if !addr.Is4() || addr.IsLoopback() {
			continue
		}
		canonical := addr.String()
		if _, dup := seen[canonical]; dup {
			continue
		}
		seen[canonical] = struct{}{}
		out = append(out, canonical)
	}
	sort.Strings(out)
	return out
}

func sameSortedStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	ac := slices.Clone(a)
	bc := slices.Clone(b)
	sort.Strings(ac)
	sort.Strings(bc)
	for i := range ac {
		if ac[i] != bc[i] {
			return false
		}
	}
	return true
}

func (s *Service) setLastError(code, msg string) {
	s.mu.Lock()
	s.lastErrorCode = code
	s.lastError = msg
	s.mu.Unlock()
}

func (s *Service) newBoundServer(ln net.Listener, ip, boundary string) *boundServer {
	rootCtx, rootCancel := context.WithCancel(context.Background())
	srv := &http.Server{
		Handler:           s.handler,
		ReadHeaderTimeout: defaultReadHeaderTTL,
		IdleTimeout:       defaultServerIdleTTL,
		BaseContext: func(net.Listener) context.Context {
			return context.WithValue(rootCtx, listenerBoundaryKey{}, boundary)
		},
	}
	return &boundServer{
		ip:       ip,
		boundary: boundary,
		srv:      srv,
		ln:       ln,
		cancel:   rootCancel,
	}
}

func (s *Service) bindAllListeners(port int, wantLAN bool) (*boundServer, []*boundServer, int, error) {
	loopAddr := fmt.Sprintf("127.0.0.1:%d", port)
	loopLn, err := s.listen("tcp4", loopAddr)
	if err != nil {
		gErr := s.wrapListenError(loopAddr, port, err)
		s.setLastError(gErr.Code, gErr.Message)
		return nil, nil, 0, gErr
	}
	actualPort := port
	if tcpAddr, ok := loopLn.Addr().(*net.TCPAddr); ok && tcpAddr.Port > 0 {
		actualPort = tcpAddr.Port
	}
	loopSrv := s.newBoundServer(loopLn, "127.0.0.1", listenerBoundaryLocal)

	if !wantLAN {
		return loopSrv, nil, actualPort, nil
	}
	lanSrvs, lanErr := s.bindLANListeners(actualPort)
	if lanErr != nil {
		closeBoundServersImmediately([]*boundServer{loopSrv})
		return nil, nil, 0, lanErr
	}
	return loopSrv, lanSrvs, actualPort, nil
}

func (s *Service) bindLANListeners(port int) ([]*boundServer, error) {
	return s.bindSpecificLANIPs(port, normalizeLANIPList(s.discoverLANIPs()))
}

func (s *Service) bindSpecificLANIPs(port int, lanIPs []string) ([]*boundServer, error) {
	bound := make([]*boundServer, 0, len(lanIPs))
	for _, ip := range lanIPs {
		bindAddr := fmt.Sprintf("%s:%d", ip, port)
		ln, err := s.listen("tcp4", bindAddr)
		if err != nil {
			if isTransientAddrNotAvailError(err) {
				// Transient address disappearance during interface roam: log and skip.
				slog.Warn("unified_gateway.lan_bind_skipped_transient", "addr", bindAddr, "error", err)
				continue
			}
			// Non-transient bind error (EADDRINUSE, EACCES, etc.): fail closed and
			// release every already-bound LAN listener immediately.
			closeBoundServersImmediately(bound)
			gErr := s.wrapListenError(bindAddr, port, err)
			s.setLastError(gErr.Code, gErr.Message)
			return nil, gErr
		}
		bound = append(bound, s.newBoundServer(ln, ip, listenerBoundaryLAN))
	}
	return bound, nil
}

func (s *Service) wrapListenError(addr string, port int, err error) *GatewayError {
	if isAddrInUseError(err) {
		return &GatewayError{
			Code:    ErrCodePortInUse,
			Message: fmt.Sprintf("Port %d is already in use by another process. Choose a different port in Advanced settings.", port),
			Status:  409,
		}
	}
	return &GatewayError{
		Code:    "GATEWAY_BIND_FAILED",
		Message: fmt.Sprintf("Failed to bind %s: %v", addr, err),
		Status:  500,
	}
}

func (s *Service) publishServersLocked(loopback *boundServer, lanSrvs []*boundServer, actualPort int, lanWanted, airgapOn bool) {
	s.loopbackServer = loopback
	s.running = true
	s.boundPort = actualPort
	s.lastErrorCode = ""
	s.lastError = ""
	s.setLANServersLocked(lanSrvs, lanWanted, airgapOn)
}

func (s *Service) setLANServersLocked(lanSrvs []*boundServer, lanWanted, airgapOn bool) {
	s.lanServers = lanSrvs
	ips := make([]string, 0, len(lanSrvs))
	for _, ls := range lanSrvs {
		if ls != nil && ls.ip != "" {
			ips = append(ips, ls.ip)
		}
	}
	sort.Strings(ips)
	s.lanBoundIPs = ips
	s.lanEffective = s.running && lanWanted && !airgapOn && len(lanSrvs) > 0
	s.airgapLANSuspended = lanWanted && airgapOn
	if !s.running {
		s.bindAddr = ""
		return
	}
	port := s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	if len(ips) > 0 {
		parts := make([]string, 0, 1+len(ips))
		parts = append(parts, fmt.Sprintf("127.0.0.1:%d", port))
		for _, ip := range ips {
			parts = append(parts, fmt.Sprintf("%s:%d", ip, port))
		}
		s.bindAddr = strings.Join(parts, ", ")
	} else {
		s.bindAddr = fmt.Sprintf("127.0.0.1:%d", port)
	}
}

func (s *Service) detachAllServersLocked() (loop []*boundServer, lan []*boundServer) {
	if s.loopbackServer != nil {
		loop = []*boundServer{s.loopbackServer}
		s.loopbackServer = nil
	}
	if len(s.lanServers) > 0 {
		lan = s.lanServers
		s.lanServers = nil
	}
	s.running = false
	s.boundPort = 0
	s.bindAddr = ""
	s.lanEffective = false
	s.lanBoundIPs = nil
	s.airgapLANSuspended = s.cfg.LANEnabled && s.effectiveAirgapLocked()
	return loop, lan
}

func (s *Service) removeDrainingLANLocked(targets []*boundServer) {
	if len(targets) == 0 || len(s.drainingLANServers) == 0 {
		return
	}
	targetSet := make(map[*boundServer]struct{}, len(targets))
	for _, t := range targets {
		targetSet[t] = struct{}{}
	}
	kept := s.drainingLANServers[:0]
	for _, cur := range s.drainingLANServers {
		if _, rm := targetSet[cur]; !rm {
			kept = append(kept, cur)
		}
	}
	if len(kept) == 0 {
		s.drainingLANServers = nil
	} else {
		s.drainingLANServers = kept
	}
}

func serveBoundServer(bs *boundServer) {
	if bs == nil || bs.srv == nil || bs.ln == nil {
		return
	}
	go func(server *http.Server, listener net.Listener) {
		if serveErr := server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) && !errors.Is(serveErr, net.ErrClosed) {
			slog.Warn("unified_gateway.serve_ended", "error", serveErr)
		}
	}(bs.srv, bs.ln)
}

// closeBoundServersImmediately cancels active request contexts AND explicitly
// closes both http.Server and the underlying net.Listener so un-Serve()d
// sockets never leak open in the kernel.
func closeBoundServersImmediately(servers []*boundServer) {
	for _, bs := range servers {
		if bs == nil {
			continue
		}
		if bs.cancel != nil {
			bs.cancel()
		}
		if bs.srv != nil {
			_ = bs.srv.Close()
		}
		if bs.ln != nil {
			_ = bs.ln.Close()
		}
	}
}

// shutdownBoundServers always enforces a bounded deadline (capped at
// gracefulStopTimeout) so callers with unbounded contexts cannot hang shutdown.
// When cancelImmediately is true (Close or Airgap LAN teardown), active request
// contexts are canceled immediately and sockets closed without waiting.
func shutdownBoundServers(ctx context.Context, servers []*boundServer, cancelImmediately bool) {
	if len(servers) == 0 {
		return
	}
	if cancelImmediately {
		closeBoundServersImmediately(servers)
		return
	}
	base := ctx
	if base == nil {
		base = context.Background()
	}
	bounded, cancel := context.WithTimeout(base, gracefulStopTimeout)
	defer cancel()

	var wg sync.WaitGroup
	for _, bs := range servers {
		if bs == nil {
			continue
		}
		wg.Add(1)
		go func(target *boundServer) {
			defer wg.Done()
			if target.srv != nil {
				if err := target.srv.Shutdown(bounded); err != nil {
					if target.cancel != nil {
						target.cancel()
					}
					_ = target.srv.Close()
				} else if target.cancel != nil {
					target.cancel()
				}
			} else if target.cancel != nil {
				target.cancel()
			}
			if target.ln != nil {
				_ = target.ln.Close()
			}
		}(bs)
	}
	wg.Wait()
}

// runtimeSecuritySnapshot returns an atomically consistent security snapshot
// using the actual bound LAN IPs so Host/peer/auth checks never drift from the
// active listener set.
func (s *Service) runtimeSecuritySnapshot() (lanEffective bool, port int, boundLANIPs []string, cfg Config, key string) {
	s.mu.RLock()
	lanEffective = s.lanEffective
	port = s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	boundLANIPs = slices.Clone(s.lanBoundIPs)
	cfg = s.cfg.Clone()
	key = s.secret.APIKey
	s.mu.RUnlock()
	return lanEffective, port, boundLANIPs, cfg, key
}

func (s *Service) listCatalogModels(ctx context.Context) []ModelInfo {
	if s.catalog == nil {
		return nil
	}
	return s.catalog.ListModels(ctx)
}

// Models returns installed models with exposure status and live request counts.
func (s *Service) Models(ctx context.Context) []ModelEntry {
	cfg := s.Config()
	all := s.listCatalogModels(ctx)
	entries := make([]ModelEntry, 0, len(all))
	for _, m := range all {
		if !m.Installed {
			continue
		}
		entries = append(entries, ModelEntry{
			ID:             m.ID,
			Name:           m.Name,
			PiModel:        m.PiModel,
			State:          m.State,
			Engine:         m.Engine,
			ContextTokens:  m.ContextTokens,
			Vision:         m.Vision,
			Reasoning:      m.Reasoning,
			Efforts:        m.Efforts,
			MaxConcurrency: m.EffectiveMaxConcurrency(),
			Exposed:        cfg.IsModelExposed(m.ID),
			ActiveRequests: s.limiter.ActiveFor(m.ID),
		})
	}
	return entries
}

// Status returns a complete, secret-free status snapshot for UI & CLI consumers.
func (s *Service) Status(ctx context.Context) StatusSnapshot {
	// Keep LAN bindings fresh on status polls without blocking active drains.
	s.reconcileLANListeners(false)

	s.mu.RLock()
	cfg := s.cfg.Clone()
	running := s.running
	port := cfg.Port
	boundPort := s.boundPort
	bindAddr := s.bindAddr
	lanEffective := s.lanEffective
	boundLANIPs := slices.Clone(s.lanBoundIPs)
	airgapOn := s.effectiveAirgapLocked()
	airgapSuspended := cfg.LANEnabled && airgapOn
	hasKey := ValidateAPIKeyFormat(s.secret.APIKey) == nil
	maskedKey := MaskAPIKey(s.secret.APIKey)
	rotatedAt := s.secret.RotatedAt
	lastErrCode := s.lastErrorCode
	lastErr := s.lastError
	s.mu.RUnlock()

	displayPort := port
	if running && boundPort > 0 {
		displayPort = boundPort
	}
	baseURL := fmt.Sprintf("http://127.0.0.1:%d/v1", displayPort)

	effectiveLAN := running && lanEffective && !airgapOn && len(boundLANIPs) > 0
	lanIPs := []string{}
	lanURLs := []string{}
	if effectiveLAN {
		lanIPs = boundLANIPs
		lanURLs = make([]string, 0, len(lanIPs))
		for _, ip := range lanIPs {
			lanURLs = append(lanURLs, fmt.Sprintf("http://%s:%d/v1", ip, displayPort))
		}
	}

	models := s.listCatalogModels(ctx)
	modelCount := 0
	exposedCount := 0
	loadedCount := 0
	for _, m := range models {
		if !m.Installed {
			continue
		}
		modelCount++
		if cfg.IsModelExposed(m.ID) {
			exposedCount++
		}
		if m.State == "loaded" {
			loadedCount++
		}
	}

	exposureCopy := maps.Clone(cfg.ModelExposure)
	if exposureCopy == nil {
		exposureCopy = map[string]bool{}
	}

	return StatusSnapshot{
		Running:     running,
		Enabled:     cfg.Enabled,
		Port:        port,
		BoundPort:   boundPort,
		BindAddress: bindAddr,
		BaseURL:     baseURL,
		Endpoints: EndpointURLs{
			Base:             baseURL,
			OpenAIChat:       baseURL + "/chat/completions",
			OpenAIResponses:  baseURL + "/responses",
			AnthropicMessage: baseURL + "/messages",
			Models:           baseURL + "/models",
		},
		LANEnabled:                    cfg.LANEnabled,
		LANEffective:                  effectiveLAN,
		LANAddresses:                  lanIPs,
		LANBaseURLs:                   lanURLs,
		AirgapEnabled:                 airgapOn,
		AirgapLANSuspended:            airgapSuspended,
		AllowUnauthenticatedLocalhost: cfg.AllowUnauthenticatedLocalhost,
		AuthRequiredEffective:         cfg.EffectiveAuthRequired(),
		AutoLoadIdle:                  cfg.AutoLoadIdle,
		IdleUnloadTTLSec:              cfg.IdleUnloadTTLSec,
		ActiveRequests:                s.activeRequests.Load(),
		HasAPIKey:                     hasKey,
		MaskedAPIKey:                  maskedKey,
		KeyRotatedAt:                  rotatedAt,
		ModelCount:                    modelCount,
		ExposedModelCount:             exposedCount,
		LoadedModelCount:              loadedCount,
		LastErrorCode:                 lastErrCode,
		LastError:                     lastErr,
		ModelExposure:                 exposureCopy,
		UpdatedAt:                     cfg.UpdatedAt,
	}
}

// Metrics returns in-memory counters and recent request summaries.
func (s *Service) Metrics() MetricsSnapshot {
	s.metricsMu.Lock()
	defer s.metricsMu.Unlock()
	recent := make([]RequestMetric, len(s.recentMetrics))
	copy(recent, s.recentMetrics)
	return MetricsSnapshot{
		TotalRequests:    s.totalRequests,
		ActiveRequests:   s.activeRequests.Load(),
		ErrorRequests:    s.errorRequests,
		BlockedRequests:  s.blockedRequests,
		PromptTokens:     s.totalPromptTok,
		CompletionTokens: s.totalCompTok,
		Recent:           recent,
	}
}

// recordRequestMetric records telemetry with device-perspective byte direction
// (device sent = HTTP response bytes; device received = HTTP request bytes) and
// guarantees untrusted client strings never enter Recent or networkactivity.
func (s *Service) recordRequestMetric(
	started time.Time,
	protocol string,
	safeTarget string,
	boundary string,
	status int,
	ttftMs int64,
	promptTok int,
	compTok int,
	reqBytes int64,
	respBytes int64,
	state string,
) {
	durMs := s.now().Sub(started).Milliseconds()
	if durMs < 0 {
		durMs = 0
	}
	cleanTarget := sanitizeSafeMetricTarget(safeTarget)
	isUtility := protocol == "count_tokens"

	s.metricsMu.Lock()
	if !isUtility {
		s.totalRequests++
		if state == "blocked" {
			s.blockedRequests++
		} else if status >= 400 || state == "failed" {
			s.errorRequests++
		}
		if promptTok > 0 {
			s.totalPromptTok += int64(promptTok)
		}
		if compTok > 0 {
			s.totalCompTok += int64(compTok)
		}
	} else if state == "blocked" {
		s.blockedRequests++
	} else if status >= 400 || state == "failed" {
		s.errorRequests++
	}

	entry := RequestMetric{
		AtMs:             s.now().UnixMilli(),
		Protocol:         protocol,
		ModelID:          cleanTarget,
		Boundary:         boundary,
		Status:           status,
		DurationMs:       durMs,
		TTFTMs:           ttftMs,
		PromptTokens:     promptTok,
		CompletionTokens: compTok,
		RequestBytes:     reqBytes,
		ResponseBytes:    respBytes,
		State:            state,
	}
	if len(s.recentMetrics) >= maxMetricsRingSize {
		copy(s.recentMetrics, s.recentMetrics[1:])
		s.recentMetrics[len(s.recentMetrics)-1] = entry
	} else {
		s.recentMetrics = append(s.recentMetrics, entry)
	}
	s.metricsMu.Unlock()

	if s.recordActivity != nil {
		// Device perspective: sentBytes = HTTP response body sent by this host;
		// receivedBytes = HTTP request body received by this host.
		s.recordActivity(protocol, cleanTarget, boundary, state, respBytes, reqBytes)
	}
}

func (s *Service) recordBlockedMetric(protocol, reason, boundary string, status int) {
	s.recordRequestMetric(s.now(), protocol, reason, boundary, status, 0, 0, 0, 0, 0, "blocked")
}

func sanitizeSafeMetricTarget(target string) string {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" || len(trimmed) > maxModelIDBytes {
		return "unknown"
	}
	return trimmed
}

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
	airgapLANSuspended bool
	lastErrorCode      string
	lastError          string
	loopbackServer     *boundServer
	lanServers         []*boundServer
	activeDrainCancel  context.CancelFunc
	unsubAirgap        func()
	closed             bool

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

// Start binds the HTTP listener(s) according to current Config and Airgap state,
// persisting enabled=true atomically before publishing.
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

	if cfgCopy.LANEnabled && ValidateAPIKeyFormat(secretKey) != nil {
		s.mu.Lock()
		s.desiredRunning = false
		s.mu.Unlock()
		gErr := &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "Cannot start LAN sharing without a valid API key.",
			Status:  400,
		}
		s.setLastError(gErr.Code, gErr.Message)
		return s.Status(context.Background()), gErr
	}

	loopback, lanSrvs, actualPort, bindErr := s.bindAllListeners(cfgCopy.Port, cfgCopy.LANEnabled && !airgapOn)
	if bindErr != nil {
		s.mu.Lock()
		s.desiredRunning = false
		s.mu.Unlock()
		return s.Status(context.Background()), bindErr
	}

	cfgCopy.Enabled = true
	cfgCopy.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	if err := saveConfig(s.stateDir, cfgCopy); err != nil {
		closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
		s.mu.Lock()
		s.desiredRunning = false
		s.lastErrorCode = ErrCodePersistFailed
		s.lastError = "Failed to persist gateway configuration."
		s.mu.Unlock()
		return s.Status(context.Background()), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
			Status:  500,
		}
	}

	s.mu.Lock()
	if s.closed || !s.desiredRunning || s.generation != gen {
		s.mu.Unlock()
		closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
		return s.Status(context.Background()), nil
	}
	s.cfg = cfgCopy
	s.publishServersLocked(loopback, lanSrvs, actualPort, cfgCopy.LANEnabled, airgapOn)
	s.mu.Unlock()

	serveBoundServer(loopback)
	for _, ls := range lanSrvs {
		serveBoundServer(ls)
	}
	return s.Status(context.Background()), nil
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
	detached := s.detachAllServersLocked()
	cfgCopy := s.cfg.Clone()
	cfgCopy.Enabled = false
	cfgCopy.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	s.cfg = cfgCopy
	s.mu.Unlock()

	shutdownBoundServers(ctx, detached, false)

	if err := saveConfig(s.stateDir, cfgCopy); err != nil {
		s.setLastError(ErrCodePersistFailed, "Failed to persist stopped state.")
		return s.Status(context.Background()), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Gateway stopped, but failed to persist configuration: %v", err),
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
	s.mu.Unlock()
	if drainCancel != nil {
		drainCancel()
	}

	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.Lock()
	unsub := s.unsubAirgap
	s.unsubAirgap = nil
	detached := s.detachAllServersLocked()
	s.mu.Unlock()

	if unsub != nil {
		unsub()
	}
	shutdownBoundServers(ctx, detached, true)
}

// UpdateConfig validates and applies partial config changes atomically:
//   - Port changes while running drain old servers with Stop/Close preemption
//     and generation validation before rebinding or rolling back.
//   - LAN sharing toggles while running add/remove ONLY the separate LAN
//     listeners without interrupting active 127.0.0.1 loopback streams.
//   - Disk persistence failures abort config publication cleanly.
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
	if next.LANEnabled && ValidateAPIKeyFormat(s.secret.APIKey) != nil {
		s.mu.Unlock()
		return s.Status(ctx), &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "A valid API key is required before enabling LAN sharing.",
			Status:  400,
		}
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
	s.mu.Unlock()

	// Case 1: Port change while running — must drain and rebind all listeners.
	if wasRunning && portChanged {
		drainCtx, drainCancel := context.WithTimeout(context.Background(), gracefulStopTimeout)
		s.mu.Lock()
		if s.closed || !s.desiredRunning || s.generation != gen {
			s.mu.Unlock()
			drainCancel()
			return s.Status(ctx), nil
		}
		detached := s.detachAllServersLocked()
		s.activeDrainCancel = drainCancel
		s.mu.Unlock()

		shutdownBoundServers(drainCtx, detached, false)
		drainCancel()

		s.mu.Lock()
		s.activeDrainCancel = nil
		if s.closed || !s.desiredRunning || s.generation != gen {
			// Stop or Close preempted this rebind during drain — never resurrect!
			s.mu.Unlock()
			return s.Status(ctx), nil
		}
		airgapNow := s.effectiveAirgapLocked()
		s.mu.Unlock()

		loopback, lanSrvs, actualPort, bindErr := s.bindAllListeners(next.Port, next.LANEnabled && !airgapNow)
		if bindErr != nil {
			// Roll back to previous port ONLY if Stop/Close did not preempt us.
			s.mu.Lock()
			canRollback := !s.closed && s.desiredRunning && s.generation == gen
			s.mu.Unlock()
			if canRollback {
				if rbLoop, rbLAN, rbPort, rbErr := s.bindAllListeners(prevCfg.Port, prevCfg.LANEnabled && !airgapNow); rbErr == nil {
					s.mu.Lock()
					if !s.closed && s.desiredRunning && s.generation == gen {
						s.publishServersLocked(rbLoop, rbLAN, rbPort, prevCfg.LANEnabled, airgapNow)
						s.mu.Unlock()
						serveBoundServer(rbLoop)
						for _, ls := range rbLAN {
							serveBoundServer(ls)
						}
					} else {
						s.mu.Unlock()
						closeBoundServersImmediately(append([]*boundServer{rbLoop}, rbLAN...))
					}
				}
			}
			return s.Status(ctx), bindErr
		}

		s.mu.Lock()
		if s.closed || !s.desiredRunning || s.generation != gen {
			s.mu.Unlock()
			closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
			return s.Status(ctx), nil
		}
		s.mu.Unlock()

		if err := saveConfig(s.stateDir, next); err != nil {
			closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
			s.mu.Lock()
			canRollback := !s.closed && s.desiredRunning && s.generation == gen
			s.mu.Unlock()
			if canRollback {
				if rbLoop, rbLAN, rbPort, rbErr := s.bindAllListeners(prevCfg.Port, prevCfg.LANEnabled && !airgapNow); rbErr == nil {
					s.mu.Lock()
					if !s.closed && s.desiredRunning && s.generation == gen {
						s.publishServersLocked(rbLoop, rbLAN, rbPort, prevCfg.LANEnabled, airgapNow)
						s.mu.Unlock()
						serveBoundServer(rbLoop)
						for _, ls := range rbLAN {
							serveBoundServer(ls)
						}
					} else {
						s.mu.Unlock()
						closeBoundServersImmediately(append([]*boundServer{rbLoop}, rbLAN...))
					}
				}
			}
			return s.Status(ctx), &GatewayError{
				Code:    ErrCodePersistFailed,
				Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
				Status:  500,
			}
		}

		s.mu.Lock()
		if s.closed || !s.desiredRunning || s.generation != gen {
			s.mu.Unlock()
			closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
			return s.Status(ctx), nil
		}
		s.cfg = next
		s.publishServersLocked(loopback, lanSrvs, actualPort, next.LANEnabled, airgapNow)
		s.mu.Unlock()

		serveBoundServer(loopback)
		for _, ls := range lanSrvs {
			serveBoundServer(ls)
		}
		return s.Status(ctx), nil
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
			s.mu.Lock()
			if s.closed || !s.desiredRunning || s.generation != gen || !s.running {
				s.mu.Unlock()
				closeBoundServersImmediately(lanSrvs)
				return s.Status(ctx), nil
			}
			s.mu.Unlock()

			if err := saveConfig(s.stateDir, next); err != nil {
				closeBoundServersImmediately(lanSrvs)
				return s.Status(ctx), &GatewayError{
					Code:    ErrCodePersistFailed,
					Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
					Status:  500,
				}
			}
			s.mu.Lock()
			if s.closed || !s.desiredRunning || s.generation != gen || !s.running {
				s.mu.Unlock()
				closeBoundServersImmediately(lanSrvs)
				return s.Status(ctx), nil
			}
			oldLAN := s.lanServers
			s.cfg = next
			s.setLANServersLocked(lanSrvs, true, s.effectiveAirgapLocked())
			s.mu.Unlock()

			shutdownBoundServers(ctx, oldLAN, true)
			for _, ls := range lanSrvs {
				serveBoundServer(ls)
			}
			return s.Status(ctx), nil
		}

		// Disabling LAN or enabling while Airgap is active: persist first, then close LAN sockets only.
		s.mu.Lock()
		if s.closed || s.generation != gen {
			s.mu.Unlock()
			return s.Status(ctx), nil
		}
		s.mu.Unlock()

		if err := saveConfig(s.stateDir, next); err != nil {
			return s.Status(ctx), &GatewayError{
				Code:    ErrCodePersistFailed,
				Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
				Status:  500,
			}
		}
		s.mu.Lock()
		if s.closed || s.generation != gen {
			s.mu.Unlock()
			return s.Status(ctx), nil
		}
		oldLAN := s.lanServers
		s.cfg = next
		s.setLANServersLocked(nil, next.LANEnabled, s.effectiveAirgapLocked())
		s.mu.Unlock()

		shutdownBoundServers(ctx, oldLAN, true)
		return s.Status(ctx), nil
	}

	// Case 3: Stopped OR non-listener settings changed (exposure, auth, auto-load).
	if err := saveConfig(s.stateDir, next); err != nil {
		return s.Status(ctx), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
			Status:  500,
		}
	}
	s.mu.Lock()
	if !s.closed {
		s.cfg = next
		s.airgapLANSuspended = s.cfg.LANEnabled && s.effectiveAirgapLocked()
	}
	s.mu.Unlock()
	return s.Status(ctx), nil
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
	if err := saveSecret(s.stateDir, sec); err != nil {
		return "", "", err
	}
	s.mu.Lock()
	s.secret = sec
	s.mu.Unlock()
	return sec.APIKey, sec.RotatedAt, nil
}

// SetAirgapEnabled reacts immediately to Air-Gapped Mode transitions:
//   - Local 127.0.0.1 listener and all active loopback streams stay 100% untouched.
//   - Entering Airgap immediately cancels active LAN request contexts and closes
//     all LAN listeners without mutating persisted lan_enabled.
//   - Exiting Airgap rebinds only the separate LAN listeners when lan_enabled is true.
func (s *Service) SetAirgapEnabled(enabled bool) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.airgapActive = enabled
	effective := s.effectiveAirgapLocked()
	lanWanted := s.cfg.LANEnabled
	running := s.running
	port := s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	gen := s.generation

	if !running || !lanWanted {
		s.airgapLANSuspended = lanWanted && effective
		s.lanEffective = false
		s.mu.Unlock()
		return
	}

	if effective {
		// Immediately cancel and detach ALL LAN servers while leaving loopbackServer untouched!
		oldLAN := s.lanServers
		s.setLANServersLocked(nil, lanWanted, true)
		s.mu.Unlock()
		shutdownBoundServers(context.Background(), oldLAN, true)
		return
	}

	// Airgap disarmed: restore LAN listeners if not already bound.
	if len(s.lanServers) > 0 {
		s.airgapLANSuspended = false
		s.lanEffective = true
		s.mu.Unlock()
		return
	}
	secretKey := s.secret.APIKey
	s.mu.Unlock()

	if ValidateAPIKeyFormat(secretKey) != nil {
		slog.Warn("unified_gateway.airgap_lan_restore_refused_invalid_key")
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
	s.setLANServersLocked(lanSrvs, true, false)
	s.mu.Unlock()

	for _, ls := range lanSrvs {
		serveBoundServer(ls)
	}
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
	lanIPs := s.discoverLANIPs()
	bound := make([]*boundServer, 0, len(lanIPs))
	seen := make(map[string]struct{}, len(lanIPs))
	for _, rawIP := range lanIPs {
		ip := strings.TrimSpace(rawIP)
		if ip == "" {
			continue
		}
		if _, dup := seen[ip]; dup {
			continue
		}
		seen[ip] = struct{}{}
		addr, parseErr := netip.ParseAddr(ip)
		if parseErr != nil || addr.Unmap().IsLoopback() {
			continue
		}
		bindAddr := fmt.Sprintf("%s:%d", addr.Unmap().String(), port)
		ln, err := s.listen("tcp4", bindAddr)
		if err != nil {
			if isAddrInUseError(err) {
				closeBoundServersImmediately(bound)
				gErr := s.wrapListenError(bindAddr, port, err)
				s.setLastError(gErr.Code, gErr.Message)
				return nil, gErr
			}
			// Stale/transient interface address that is not currently assignable:
			// log and skip rather than breaking loopback service.
			slog.Warn("unified_gateway.lan_bind_skipped", "addr", bindAddr, "error", err)
			continue
		}
		bound = append(bound, s.newBoundServer(ln, addr.Unmap().String(), listenerBoundaryLAN))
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

func (s *Service) detachAllServersLocked() []*boundServer {
	out := make([]*boundServer, 0, 1+len(s.lanServers))
	if s.loopbackServer != nil {
		out = append(out, s.loopbackServer)
		s.loopbackServer = nil
	}
	if len(s.lanServers) > 0 {
		out = append(out, s.lanServers...)
		s.lanServers = nil
	}
	s.running = false
	s.boundPort = 0
	s.bindAddr = ""
	s.lanEffective = false
	s.lanBoundIPs = nil
	s.airgapLANSuspended = s.cfg.LANEnabled && s.effectiveAirgapLocked()
	return out
}

func serveBoundServer(bs *boundServer) {
	if bs == nil || bs.srv == nil || bs.ln == nil {
		return
	}
	go func(server *http.Server, listener net.Listener) {
		if serveErr := server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Warn("unified_gateway.serve_ended", "error", serveErr)
		}
	}(bs.srv, bs.ln)
}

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
		} else if bs.ln != nil {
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
				return
			}
			if target.cancel != nil {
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

	lanIPs := boundLANIPs
	if len(lanIPs) == 0 {
		lanIPs = s.discoverLANIPs()
	}
	if lanIPs == nil {
		lanIPs = []string{}
	}
	lanURLs := make([]string, 0, len(lanIPs))
	for _, ip := range lanIPs {
		lanURLs = append(lanURLs, fmt.Sprintf("http://%s:%d/v1", ip, displayPort))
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
		LANEffective:                  running && lanEffective && !airgapOn,
		LANAddresses:                  lanIPs,
		LANBaseURLs:                   lanURLs,
		AirgapEnabled:                 airgapOn,
		AirgapLANSuspended:            airgapSuspended,
		AllowUnauthenticatedLocalhost: cfg.AllowUnauthenticatedLocalhost && !cfg.LANEnabled,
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

// Metrics returns bounded recent request telemetry for observability.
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

// recordRequestMetric records telemetry and networkactivity using ONLY trusted
// canonical model IDs or static safe category labels (never untrusted user input).
// Device-perspective byte direction: sentBytes = respBytes, receivedBytes = reqBytes.
func (s *Service) recordRequestMetric(
	started time.Time,
	protocol string,
	trustedModelTarget string,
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
	safeTarget := sanitizeSafeMetricTarget(trustedModelTarget)
	isCountTokens := protocol == "count_tokens"

	s.metricsMu.Lock()
	if !isCountTokens {
		s.totalRequests++
		if state == "blocked" {
			s.blockedRequests++
		} else if status >= 400 || state == "failed" {
			s.errorRequests++
		}
		s.totalPromptTok += int64(promptTok)
		s.totalCompTok += int64(compTok)
	}
	entry := RequestMetric{
		AtMs:             s.now().UnixMilli(),
		Protocol:         protocol,
		ModelID:          safeTarget,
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
	if isCountTokens {
		// Keep count_tokens estimates separate from actual inference token totals.
		entry.PromptTokens = 0
		entry.CompletionTokens = 0
	}
	if len(s.recentMetrics) >= maxMetricsRingSize {
		copy(s.recentMetrics, s.recentMetrics[1:])
		s.recentMetrics[len(s.recentMetrics)-1] = entry
	} else {
		s.recentMetrics = append(s.recentMetrics, entry)
	}
	s.metricsMu.Unlock()

	if s.recordActivity != nil {
		// Device perspective: outbound response bytes are sent; inbound request bytes are received.
		s.recordActivity(protocol, safeTarget, boundary, state, respBytes, reqBytes)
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

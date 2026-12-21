package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	maxMetricsRingSize   = 100
	gracefulStopTimeout  = 5 * time.Second
	defaultReadHeaderTTL = 30 * time.Second
)

// Options configures a Unified Gateway Service.
type Options struct {
	StateDirectory string
	Catalog        ModelCatalog
	HTTPClient     *http.Client
	DiscoverLANIPs func() []string
	AirgapEnabled  func() bool
	RecordActivity func(kind, target, boundary, state string, sent, received int64)
	MaxWaiters     int
	QueueTimeout   time.Duration
	Now            func() time.Time
}

// RequestMetric records secret-free telemetry for one gateway request.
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

// StatusSnapshot is the public non-secret status returned on control.sock.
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

// EndpointURLs enumerates ready-to-copy local protocol endpoint URLs.
type EndpointURLs struct {
	Base             string `json:"base"`
	OpenAIChat       string `json:"openai_chat"`
	OpenAIResponses  string `json:"openai_responses"`
	AnthropicMessage string `json:"anthropic_messages"`
	Models           string `json:"models"`
}

// ModelEntry is one row returned by GET /v1/unified-gateway/models.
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

// Service manages the Unified Gateway HTTP server, security policy, Airgap
// reactions, and owner-only control plane.
type Service struct {
	stateDir       string
	catalog        ModelCatalog
	httpClient     *http.Client
	discoverLANIPs func() []string
	airgapEnabled  func() bool
	recordActivity func(kind, target, boundary, state string, sent, received int64)
	limiter        *concurrencyManager
	now            func() time.Time
	handler        http.Handler

	mu                 sync.RWMutex
	cfg                Config
	secret             Secret
	running            bool
	boundPort          int
	bindAddr           string
	lanEffective       bool
	airgapActive       bool
	airgapLANSuspended bool
	lastErrorCode      string
	lastError          string
	server             *http.Server
	listener           net.Listener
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
// and ensuring a CSPRNG API key exists in mode 0600 storage.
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
		stateDir:       strings.TrimSpace(opts.StateDirectory),
		catalog:        opts.Catalog,
		httpClient:     client,
		discoverLANIPs: discoverLAN,
		airgapEnabled:  airgapFn,
		recordActivity: recordFn,
		limiter:        newConcurrencyManager(opts.MaxWaiters, opts.QueueTimeout),
		now:            nowFn,
		cfg:            cfg,
		secret:         sec,
		airgapActive:   airgapFn(),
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

// Start binds the HTTP server according to current Config and Airgap state,
// persisting enabled=true on success.
func (s *Service) Start() (StatusSnapshot, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return s.Status(context.Background()), &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}
	if s.running {
		s.mu.Unlock()
		return s.Status(context.Background()), nil
	}
	if err := s.startListenerLocked(); err != nil {
		s.mu.Unlock()
		return s.Status(context.Background()), err
	}
	s.cfg.Enabled = true
	s.cfg.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	cfgCopy := s.cfg.Clone()
	s.mu.Unlock()

	if err := saveConfig(s.stateDir, cfgCopy); err != nil {
		slog.Warn("unified_gateway.config_save_failed", "error", err)
	}
	return s.Status(context.Background()), nil
}

// Stop gracefully shuts down the active HTTP listener and persists enabled=false.
func (s *Service) Stop(ctx context.Context) (StatusSnapshot, error) {
	s.mu.Lock()
	srv := s.server
	ln := s.listener
	s.server = nil
	s.listener = nil
	s.running = false
	s.boundPort = 0
	s.bindAddr = ""
	s.lanEffective = false
	s.airgapLANSuspended = false
	s.cfg.Enabled = false
	s.cfg.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	cfgCopy := s.cfg.Clone()
	s.mu.Unlock()

	shutdownHTTPServer(ctx, srv, ln)
	if err := saveConfig(s.stateDir, cfgCopy); err != nil {
		slog.Warn("unified_gateway.config_save_failed", "error", err)
	}
	return s.Status(context.Background()), nil
}

// Close shuts down the listener and unregisters Airgap callbacks without
// modifying the user's persisted enabled flag.
func (s *Service) Close(ctx context.Context) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	unsub := s.unsubAirgap
	s.unsubAirgap = nil
	srv := s.server
	ln := s.listener
	s.server = nil
	s.listener = nil
	s.running = false
	s.boundPort = 0
	s.bindAddr = ""
	s.lanEffective = false
	s.mu.Unlock()

	if unsub != nil {
		unsub()
	}
	shutdownHTTPServer(ctx, srv, ln)
}

// UpdateConfig validates and applies partial config changes, hot-rebinding the
// listener when port or LAN sharing changed while running.
func (s *Service) UpdateConfig(ctx context.Context, patch ConfigPatch) (StatusSnapshot, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return s.Status(ctx), &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}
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
			trimmed := strings.TrimSpace(k)
			if trimmed != "" {
				next.ModelExposure[trimmed] = v
			}
		}
	}
	if err := next.Validate(); err != nil {
		s.mu.Unlock()
		return s.Status(ctx), err
	}
	if next.LANEnabled && strings.TrimSpace(s.secret.APIKey) == "" {
		s.mu.Unlock()
		return s.Status(ctx), &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "A valid API key is required before enabling LAN sharing.",
			Status:  400,
		}
	}
	// Fail-closed invariant: enabling LAN sharing cannot allow unauthenticated access.
	if next.LANEnabled && next.AllowUnauthenticatedLocalhost {
		next.AllowUnauthenticatedLocalhost = false
	}

	airgapOn := s.effectiveAirgapLocked()
	needsRebind := s.running && (next.Port != s.cfg.Port || next.LANEnabled != s.cfg.LANEnabled)
	prevCfg := s.cfg
	var oldSrv *http.Server
	var oldLn net.Listener

	next.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	s.cfg = next
	if needsRebind {
		oldSrv, oldLn = s.server, s.listener
		s.server, s.listener = nil, nil
		s.running = false
		s.boundPort = 0
		s.bindAddr = ""
		// Release old port cleanly before rebinding same port on new interface.
		s.mu.Unlock()
		shutdownHTTPServer(ctx, oldSrv, oldLn)
		s.mu.Lock()
		if err := s.startListenerLocked(); err != nil {
			// Roll back to previous working config if rebind fails (e.g. port in use).
			s.cfg = prevCfg
			_ = s.startListenerLocked()
			s.mu.Unlock()
			return s.Status(ctx), err
		}
	} else if s.running {
		s.airgapLANSuspended = s.cfg.LANEnabled && airgapOn
		s.lanEffective = s.cfg.LANEnabled && !airgapOn
	}
	cfgCopy := s.cfg.Clone()
	s.mu.Unlock()

	if err := saveConfig(s.stateDir, cfgCopy); err != nil {
		slog.Warn("unified_gateway.config_save_failed", "error", err)
	}
	return s.Status(ctx), nil
}

// RotateAPIKey generates a fresh CSPRNG key, atomically persists it to 0600
// storage, and immediately invalidates the old key.
func (s *Service) RotateAPIKey() (string, string, error) {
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
//   - Local 127.0.0.1 inference continues undisturbed.
//   - If LAN sharing is enabled while running, rebinds cleanly to 127.0.0.1
//     without mutating persisted lan_enabled, and restores 0.0.0.0 when Airgap
//     disarms.
func (s *Service) SetAirgapEnabled(enabled bool) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.airgapActive = enabled
	effective := s.effectiveAirgapLocked()
	if !s.running || !s.cfg.LANEnabled {
		s.airgapLANSuspended = s.cfg.LANEnabled && effective
		s.lanEffective = false
		s.mu.Unlock()
		return
	}
	wantLAN := !effective
	if s.lanEffective == wantLAN {
		s.airgapLANSuspended = effective
		s.mu.Unlock()
		return
	}
	oldSrv, oldLn := s.server, s.listener
	s.server, s.listener = nil, nil
	s.running = false
	s.boundPort = 0
	s.bindAddr = ""
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), gracefulStopTimeout)
	shutdownHTTPServer(ctx, oldSrv, oldLn)
	cancel()

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || !s.cfg.Enabled {
		return
	}
	if err := s.startListenerLocked(); err != nil {
		slog.Warn("unified_gateway.airgap_rebind_failed", "airgap", enabled, "error", err)
	}
}

func (s *Service) startListenerLocked() error {
	lanWanted := s.cfg.LANEnabled
	airgapOn := s.effectiveAirgapLocked()
	lanEffective := lanWanted && !airgapOn
	if lanEffective && strings.TrimSpace(s.secret.APIKey) == "" {
		gErr := &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "Cannot start LAN sharing without an API key.",
			Status:  400,
		}
		s.lastErrorCode = gErr.Code
		s.lastError = gErr.Message
		return gErr
	}
	bindHost := "127.0.0.1"
	network := "tcp4"
	if lanEffective {
		bindHost = "0.0.0.0"
	}
	addr := fmt.Sprintf("%s:%d", bindHost, s.cfg.Port)
	ln, err := net.Listen(network, addr)
	if err != nil {
		code := "GATEWAY_BIND_FAILED"
		msg := fmt.Sprintf("Failed to bind %s: %v", addr, err)
		status := 500
		if isAddrInUseError(err) {
			code = ErrCodePortInUse
			msg = fmt.Sprintf("Port %d is already in use by another process. Choose a different port in Advanced settings.", s.cfg.Port)
			status = 409
		}
		s.lastErrorCode = code
		s.lastError = msg
		return &GatewayError{Code: code, Message: msg, Status: status}
	}
	actualPort := s.cfg.Port
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok && tcpAddr.Port > 0 {
		actualPort = tcpAddr.Port
	}
	srv := &http.Server{
		Handler:           s.handler,
		ReadHeaderTimeout: defaultReadHeaderTTL,
	}
	s.listener = ln
	s.server = srv
	s.running = true
	s.boundPort = actualPort
	s.bindAddr = fmt.Sprintf("%s:%d", bindHost, actualPort)
	s.lanEffective = lanEffective
	s.airgapLANSuspended = lanWanted && airgapOn
	s.lastErrorCode = ""
	s.lastError = ""
	go func(server *http.Server, listener net.Listener) {
		if serveErr := server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Warn("unified_gateway.serve_ended", "error", serveErr)
		}
	}(srv, ln)
	return nil
}

func isAddrInUseError(err error) bool {
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "address already in use") ||
		strings.Contains(strings.ToLower(err.Error()), "only one usage of each socket address")
}

func shutdownHTTPServer(ctx context.Context, srv *http.Server, ln net.Listener) {
	if srv != nil {
		if ctx == nil {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(context.Background(), gracefulStopTimeout)
			defer cancel()
		}
		if err := srv.Shutdown(ctx); err != nil {
			_ = srv.Close()
		}
		return
	}
	if ln != nil {
		_ = ln.Close()
	}
}

func (s *Service) runtimeSecuritySnapshot() (lanEffective bool, port int, lanIPs []string, cfg Config, key string) {
	s.mu.RLock()
	lanEffective = s.lanEffective
	port = s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	cfg = s.cfg.Clone()
	key = s.secret.APIKey
	s.mu.RUnlock()
	if lanEffective {
		lanIPs = s.discoverLANIPs()
	}
	return lanEffective, port, lanIPs, cfg, key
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
	airgapOn := s.effectiveAirgapLocked()
	airgapSuspended := cfg.LANEnabled && airgapOn
	hasKey := strings.TrimSpace(s.secret.APIKey) != ""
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
	lanIPs := s.discoverLANIPs()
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

func (s *Service) recordRequestMetric(
	started time.Time,
	protocol string,
	modelID string,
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
	s.metricsMu.Lock()
	s.totalRequests++
	if state == "blocked" {
		s.blockedRequests++
	} else if status >= 400 || state == "failed" {
		s.errorRequests++
	}
	s.totalPromptTok += int64(promptTok)
	s.totalCompTok += int64(compTok)
	entry := RequestMetric{
		AtMs:             s.now().UnixMilli(),
		Protocol:         protocol,
		ModelID:          modelID,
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
		target := modelID
		if strings.TrimSpace(target) == "" {
			target = "127.0.0.1"
		}
		s.recordActivity(protocol, target, boundary, state, reqBytes, respBytes)
	}
}

func (s *Service) recordBlockedMetric(protocol, reason, boundary string) {
	s.recordRequestMetric(s.now(), protocol, reason, boundary, http.StatusForbidden, 0, 0, 0, 0, 0, "blocked")
}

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
	maxRetiredAirgapEpochs     = 1024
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
	StateDirectory         string
	Catalog                ModelCatalog
	Speech                 SpeechProvider
	TTS                    TTSProvider
	Images                 ImageProvider
	Lifecycle              ModelLifecycleController
	LibraryManager         ModelLibraryManager
	OnIdleUnloadTTLChanged func(ttlSec int)
	NetworkActivitySnap    func() []networkactivity.Event
	NetworkActivityClear   func()
	HTTPClient             *http.Client
	DiscoverLANIPs         func() []string
	AirgapEnabled          func() bool
	RecordActivity         func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64)
	Listen                 func(network, addr string) (net.Listener, error)
	MaxWaiters             int
	QueueTimeout           time.Duration
	UpstreamIdleTimeout    time.Duration
	ClientReadTimeout      time.Duration
	ClientWriteTimeout     time.Duration
	LANRefreshInterval     time.Duration
	ResponsesMaxEntries    int
	ResponsesMaxEntryBytes int
	ResponsesMaxTotalBytes int
	ResponsesTTL           time.Duration
	ResponsesMaxChainDepth int
	ImageGenerationTimeout time.Duration
	Now                    func() time.Time
}

// EndpointURLs describes all client-facing protocol URLs served by the gateway.
type EndpointURLs struct {
	Base                string `json:"base"`
	OpenAIChat          string `json:"openai_chat"`
	OpenAIResponses     string `json:"openai_responses"`
	AnthropicMessage    string `json:"anthropic_messages"`
	OpenAIEmbeddings    string `json:"openai_embeddings"`
	AudioTranscriptions string `json:"audio_transcriptions"`
	AudioSpeech         string `json:"audio_speech"`
	ImagesGenerations   string `json:"images_generations"`
	Models              string `json:"models"`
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
	KeyVersion                    uint64          `json:"key_version,omitempty"`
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
	Kind           string   `json:"kind,omitempty"`
	Capabilities   []string `json:"capabilities,omitempty"`
	PiModel        string   `json:"pi_model"`
	State          string   `json:"state"`
	Engine         string   `json:"engine,omitempty"`
	ContextTokens  uint64   `json:"context_tokens,omitempty"`
	SizeBytes      uint64   `json:"size_bytes,omitempty"`
	VRAMBytes      uint64   `json:"vram_bytes,omitempty"`
	Vision         bool     `json:"vision"`
	Reasoning      bool     `json:"reasoning"`
	Efforts        []string `json:"efforts,omitempty"`
	Voices         []string `json:"voices,omitempty"`
	DefaultVoice   string   `json:"default_voice,omitempty"`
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
//
// Strict global lock ordering (NEVER violate):
//
//	lifecycleMu -> mu -> airgapMu
//
// Neither mu nor airgapMu is EVER held across disk I/O (saveConfig/saveSecret),
// network binds, or graceful drains, guaranteeing SetAirgapEnabled(true) and
// Close() cut all running and draining LAN sockets in sub-millisecond time even
// under slow fsync or in-flight 5s drains.
type Service struct {
	stateDir               string
	catalog                ModelCatalog
	speech                 SpeechProvider
	tts                    TTSProvider
	images                 ImageProvider
	lifecycle              ModelLifecycleController
	libraryManager         ModelLibraryManager
	responsesStore         *responsesStore
	imageGenerationTimeout time.Duration
	onIdleUnloadTTLChanged func(ttlSec int)
	networkActivitySnap    func() []networkactivity.Event
	networkActivityClear   func()
	httpClient             *http.Client
	discoverLANIPs         func() []string
	airgapEnabled          func() bool
	recordActivity         func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64)
	listen                 func(network, addr string) (net.Listener, error)
	saveConfigFn           func(stateDir string, cfg Config) error
	saveSecretFn           func(stateDir string, sec Secret) error
	limiter                *concurrencyManager
	upstreamIdleTimeout    time.Duration
	clientReadTimeout      time.Duration
	clientWriteTimeout     time.Duration
	now                    func() time.Time
	handler                http.Handler

	// lifecycleMu serializes state-mutating lifecycle transitions and all disk I/O.
	lifecycleMu sync.Mutex

	// mu protects in-memory config, secret, loopback listener, and lifecycle flags.
	mu                sync.RWMutex
	cfg               Config
	secret            Secret
	keyVersion        uint64
	running           bool
	desiredRunning    bool
	generation        uint64
	boundPort         int
	lastErrorCode     string
	lastError         string
	loopbackServer    *boundServer
	activeDrainCancel context.CancelFunc
	stopRefreshCh     chan struct{}
	unsubAirgap       func()
	closed            bool

	// airgapMu is a leaf lock (never held across disk/network I/O) dedicated to
	// Airgap epoch/version state and all running/draining LAN listener handles.
	airgapMu            sync.RWMutex
	airgapActive        bool
	airgapSyncEpoch     string
	airgapSyncVersion   uint64
	retiredAirgapEpochs map[string]struct{}
	retiredEpochOrder   []string
	lanServers          []*boundServer
	drainingLANServers  []*boundServer
	lanBoundIPs         []string
	lanEffective        bool

	refreshWG      sync.WaitGroup
	activeRequests atomic.Int64
	activityHook   atomic.Pointer[func()]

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

	netSnapFn := opts.NetworkActivitySnap
	if netSnapFn == nil {
		netSnapFn = func() []networkactivity.Event { return networkactivity.Device.Snapshot("") }
	}
	netClearFn := opts.NetworkActivityClear
	if netClearFn == nil {
		netClearFn = func() { networkactivity.Device.Clear("") }
	}
	lifecycleCtrl := opts.Lifecycle
	if lifecycleCtrl == nil && opts.Catalog != nil {
		if lc, ok := opts.Catalog.(ModelLifecycleController); ok {
			lifecycleCtrl = lc
		}
	}
	libraryMgr := opts.LibraryManager
	if libraryMgr == nil && opts.Catalog != nil {
		if lm, ok := opts.Catalog.(ModelLibraryManager); ok {
			libraryMgr = lm
		}
	}
	respStore := newResponsesStore(responsesStoreOptions{
		maxEntries:    opts.ResponsesMaxEntries,
		maxEntryBytes: opts.ResponsesMaxEntryBytes,
		maxTotalBytes: opts.ResponsesMaxTotalBytes,
		ttl:           opts.ResponsesTTL,
		maxChainDepth: opts.ResponsesMaxChainDepth,
	})

	s := &Service{
		stateDir:               strings.TrimSpace(opts.StateDirectory),
		catalog:                opts.Catalog,
		speech:                 opts.Speech,
		tts:                    opts.TTS,
		images:                 opts.Images,
		lifecycle:              lifecycleCtrl,
		libraryManager:         libraryMgr,
		responsesStore:         respStore,
		imageGenerationTimeout: opts.ImageGenerationTimeout,
		onIdleUnloadTTLChanged: opts.OnIdleUnloadTTLChanged,
		networkActivitySnap:    netSnapFn,
		networkActivityClear:   netClearFn,
		httpClient:             client,
		discoverLANIPs:         discoverLAN,
		airgapEnabled:          airgapFn,
		recordActivity:         recordFn,
		listen:                 listenFn,
		saveConfigFn:           saveConfig,
		saveSecretFn:           saveSecret,
		limiter:                newConcurrencyManager(opts.MaxWaiters, opts.QueueTimeout),
		upstreamIdleTimeout:    idleTimeout,
		clientReadTimeout:      readTimeout,
		clientWriteTimeout:     writeTimeout,
		now:                    nowFn,
		cfg:                    cfg,
		secret:                 sec,
		keyVersion:             1,
		airgapActive:           airgapFn(),
		retiredAirgapEpochs:    make(map[string]struct{}),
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
	key, rotatedAt, _ := s.SecretAPIKeyWithVersion()
	return key, rotatedAt
}

// SecretAPIKeyWithVersion returns the active raw API key, rotation timestamp,
// and monotonic key rotation version counter.
func (s *Service) SecretAPIKeyWithVersion() (string, string, uint64) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.secret.APIKey, s.secret.RotatedAt, s.keyVersion
}

func (s *Service) currentKeyVersion() uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.keyVersion
}

func (s *Service) isAirgapActive() bool {
	s.airgapMu.RLock()
	active := s.airgapActive
	s.airgapMu.RUnlock()
	return s.airgapEnabled() || active
}

func (s *Service) effectiveAirgapUnderAirgapLock() bool {
	return s.airgapEnabled() || s.airgapActive
}

// acceptAirgapVersionUnderAirgapLock enforces monotonic version progression
// within an epoch and permanently rejects any notification from a retired epoch.
func (s *Service) acceptAirgapVersionUnderAirgapLock(epoch string, version uint64) bool {
	if version == 0 {
		return true
	}
	if epoch != "" {
		if _, retired := s.retiredAirgapEpochs[epoch]; retired {
			return false
		}
		if s.airgapSyncEpoch != "" && epoch != s.airgapSyncEpoch {
			s.retireAirgapEpochLocked(s.airgapSyncEpoch)
			s.airgapSyncEpoch = epoch
			s.airgapSyncVersion = version
			return true
		}
		if s.airgapSyncEpoch == "" {
			s.airgapSyncEpoch = epoch
			s.airgapSyncVersion = version
			return true
		}
	}
	if version <= s.airgapSyncVersion {
		return false
	}
	s.airgapSyncVersion = version
	return true
}

func (s *Service) retireAirgapEpochLocked(oldEpoch string) {
	if oldEpoch == "" {
		return
	}
	if _, exists := s.retiredAirgapEpochs[oldEpoch]; exists {
		return
	}
	if len(s.retiredEpochOrder) >= maxRetiredAirgapEpochs {
		evict := s.retiredEpochOrder[0]
		s.retiredEpochOrder = s.retiredEpochOrder[1:]
		delete(s.retiredAirgapEpochs, evict)
	}
	s.retiredAirgapEpochs[oldEpoch] = struct{}{}
	s.retiredEpochOrder = append(s.retiredEpochOrder, oldEpoch)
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

func (s *Service) rollbackConfigPersist(prevCfg Config, cause error) error {
	if rbErr := s.saveConfigFn(s.stateDir, prevCfg); rbErr != nil {
		msg := fmt.Sprintf("Failed to roll back gateway configuration after preemption: %v", rbErr)
		s.setLastError(ErrCodePersistFailed, msg)
		return &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: msg,
			Status:  500,
		}
	}
	return cause
}

func (s *Service) rollbackSecretPersist(prevSec Secret, cause error) error {
	if rbErr := s.saveSecretFn(s.stateDir, prevSec); rbErr != nil {
		msg := fmt.Sprintf("Failed to roll back gateway API key after preemption: %v", rbErr)
		s.setLastError(ErrCodePersistFailed, msg)
		return &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: msg,
			Status:  500,
		}
	}
	return cause
}

// revokeLANOnSecretFailure atomically tears down every active and draining LAN
// listener whenever on-disk secret verification fails, leaving loopback alive.
func (s *Service) revokeLANOnSecretFailure(err error) {
	s.airgapMu.Lock()
	toKill := make([]*boundServer, 0, len(s.lanServers)+len(s.drainingLANServers))
	toKill = append(toKill, s.lanServers...)
	toKill = append(toKill, s.drainingLANServers...)
	s.lanServers = nil
	s.drainingLANServers = nil
	s.lanBoundIPs = nil
	s.lanEffective = false
	s.airgapMu.Unlock()

	closeBoundServersImmediately(toKill)
	s.responsesStore.Clear()
	if err != nil {
		s.setLastError(ErrCodeAuthRequiredForLAN, err.Error())
	}
}

func (s *Service) setLANServersUnderAirgapLock(lanSrvs []*boundServer, running, lanWanted, airgapOn bool) {
	s.lanServers = lanSrvs
	ips := make([]string, 0, len(lanSrvs))
	for _, ls := range lanSrvs {
		if ls != nil && ls.ip != "" {
			ips = append(ips, ls.ip)
		}
	}
	sort.Strings(ips)
	s.lanBoundIPs = ips
	s.lanEffective = running && lanWanted && !airgapOn && len(lanSrvs) > 0
}

func (s *Service) removeDrainingLAN(targets []*boundServer) {
	if len(targets) == 0 {
		return
	}
	s.airgapMu.Lock()
	defer s.airgapMu.Unlock()
	if len(s.drainingLANServers) == 0 {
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

// Start binds HTTP listener(s) according to current Config and Airgap state.
// Disk persistence executes under lifecycleMu OUTSIDE mu/airgapMu so slow fsync
// never blocks Airgap LAN kills; if Close/Stop preempts during disk write,
// disk state is rolled back cleanly before releasing lifecycleMu.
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
	prevCfg := s.cfg.Clone()
	cfgCopy := s.cfg.Clone()
	secretKey := s.secret.APIKey
	s.desiredRunning = true
	s.generation++
	gen := s.generation
	s.mu.Unlock()

	airgapOn := s.isAirgapActive()
	wantLAN := cfgCopy.LANEnabled && !airgapOn
	var lanSecretErr error
	if wantLAN {
		if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
			s.revokeLANOnSecretFailure(err)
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

	// Pre-persist preemption check.
	s.mu.RLock()
	if s.closed || !s.desiredRunning || s.generation != gen {
		preemptErr := s.preemptionErrorLocked()
		s.mu.RUnlock()
		closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
		return s.Status(context.Background()), preemptErr
	}
	s.mu.RUnlock()

	cfgCopy.Enabled = true
	cfgCopy.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	if err := s.saveConfigFn(s.stateDir, cfgCopy); err != nil {
		closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
		s.mu.Lock()
		if s.generation == gen {
			s.desiredRunning = false
		}
		s.lastErrorCode = ErrCodePersistFailed
		s.lastError = "Failed to persist gateway configuration."
		s.mu.Unlock()
		return s.Status(context.Background()), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Failed to persist gateway configuration: %v", err),
			Status:  500,
		}
	}

	// Final commit under short locks: if Close/Stop preempted during disk write,
	// roll back disk state and surface any rollback persistence error cleanly.
	var discardLAN []*boundServer
	s.mu.Lock()
	if s.closed || !s.desiredRunning || s.generation != gen {
		preemptErr := s.preemptionErrorLocked()
		s.mu.Unlock()
		closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
		finalErr := s.rollbackConfigPersist(prevCfg, preemptErr)
		return s.Status(context.Background()), finalErr
	}
	s.airgapMu.Lock()
	airgapNow := s.effectiveAirgapUnderAirgapLock()
	if airgapNow && len(lanSrvs) > 0 {
		discardLAN = lanSrvs
		lanSrvs = nil
	}
	s.setLANServersUnderAirgapLock(lanSrvs, true, cfgCopy.LANEnabled, airgapNow)
	s.airgapMu.Unlock()

	s.cfg = cfgCopy
	s.loopbackServer = loopback
	s.running = true
	s.boundPort = actualPort
	if lanSecretErr != nil {
		s.lastErrorCode = ErrCodeAuthRequiredForLAN
		s.lastError = lanSecretErr.Error()
	} else {
		s.lastErrorCode = ""
		s.lastError = ""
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
// Stop registers its drain canceler so a concurrent Close() can immediately
// preempt Stop's drain, and tracks detached LAN servers in drainingLANServers
// so Airgap kills them immediately.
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

	drainBase := ctx
	if drainBase == nil {
		drainBase = context.Background()
	}
	drainCtx, stopDrainCancel := context.WithTimeout(drainBase, gracefulStopTimeout)
	defer stopDrainCancel()

	s.mu.Lock()
	s.desiredRunning = false
	detachedLoop, detachedLAN := s.detachAllServersLocked(true)
	wasClosedBeforeDrain := s.closed
	if !wasClosedBeforeDrain {
		s.activeDrainCancel = stopDrainCancel
	}
	s.mu.Unlock()

	// If Close() already arrived, cancel immediately instead of gracefully draining!
	shutdownBoundServers(drainCtx, append(detachedLoop, detachedLAN...), wasClosedBeforeDrain)
	s.removeDrainingLAN(detachedLAN)
	s.responsesStore.Clear()

	s.mu.Lock()
	s.activeDrainCancel = nil
	cfgCopy := s.cfg.Clone()
	cfgCopy.Enabled = false
	cfgCopy.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	s.cfg = cfgCopy
	s.mu.Unlock()

	if saveErr := s.saveConfigFn(s.stateDir, cfgCopy); saveErr != nil {
		s.setLastError(ErrCodePersistFailed, "Failed to persist stopped state.")
		return s.Status(context.Background()), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: fmt.Sprintf("Gateway stopped, but failed to persist configuration: %v", saveErr),
			Status:  500,
		}
	}
	return s.Status(context.Background()), nil
}

// Close immediately kills ALL running and draining LAN listeners under leaf
// airgapMu, cancels any active drain (including Stop's drain), and shuts down
// all remaining listeners without modifying persisted enabled state.
func (s *Service) Close(ctx context.Context) {
	// 1. Immediately detach & kill all running + draining LAN sockets BEFORE
	//    waiting on mu or lifecycleMu so zero LAN bytes can leak during Close.
	s.airgapMu.Lock()
	immediateLAN := make([]*boundServer, 0, len(s.lanServers)+len(s.drainingLANServers))
	immediateLAN = append(immediateLAN, s.lanServers...)
	immediateLAN = append(immediateLAN, s.drainingLANServers...)
	s.lanServers = nil
	s.drainingLANServers = nil
	s.lanBoundIPs = nil
	s.lanEffective = false
	s.airgapMu.Unlock()
	closeBoundServersImmediately(immediateLAN)

	// 2. Mark closed and preempt any in-flight drain (UpdateConfig or Stop).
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

	// 3. Serialize final teardown after any in-flight lifecycle operation finishes.
	s.lifecycleMu.Lock()
	s.mu.Lock()
	unsub := s.unsubAirgap
	s.unsubAirgap = nil
	detachedLoop, detachedLAN := s.detachAllServersLocked(false)
	s.mu.Unlock()

	s.airgapMu.Lock()
	remainingDraining := s.drainingLANServers
	s.drainingLANServers = nil
	s.airgapMu.Unlock()

	if unsub != nil {
		unsub()
	}
	allDetached := make([]*boundServer, 0, len(detachedLoop)+len(detachedLAN)+len(remainingDraining))
	allDetached = append(allDetached, detachedLoop...)
	allDetached = append(allDetached, detachedLAN...)
	allDetached = append(allDetached, remainingDraining...)
	shutdownBoundServers(ctx, allDetached, true)
	s.responsesStore.Clear()
	s.lifecycleMu.Unlock()

	s.refreshWG.Wait()
}

// GracefulClose drains in-flight local inference requests up to ctx's deadline
// (bounded by gracefulStopTimeout) before tearing down listeners, while still
// immediately severing LAN sockets whenever Air-Gapped mode is active.
func (s *Service) GracefulClose(ctx context.Context) {
	s.airgapMu.Lock()
	airgapActive := s.effectiveAirgapUnderAirgapLock()
	var immediateLAN []*boundServer
	if airgapActive {
		immediateLAN = make([]*boundServer, 0, len(s.lanServers)+len(s.drainingLANServers))
		immediateLAN = append(immediateLAN, s.lanServers...)
		immediateLAN = append(immediateLAN, s.drainingLANServers...)
		s.lanServers = nil
		s.drainingLANServers = nil
		s.lanBoundIPs = nil
		s.lanEffective = false
	}
	s.airgapMu.Unlock()
	closeBoundServersImmediately(immediateLAN)

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.desiredRunning = false
	s.generation++
	stopRefresh := s.stopRefreshCh
	s.stopRefreshCh = nil
	s.mu.Unlock()

	if stopRefresh != nil {
		close(stopRefresh)
	}

	s.lifecycleMu.Lock()
	s.mu.Lock()
	unsub := s.unsubAirgap
	s.unsubAirgap = nil
	detachedLoop, detachedLAN := s.detachAllServersLocked(false)
	s.mu.Unlock()

	s.airgapMu.Lock()
	airgapActive = s.effectiveAirgapUnderAirgapLock()
	remainingDraining := s.drainingLANServers
	s.drainingLANServers = nil
	s.airgapMu.Unlock()

	if unsub != nil {
		unsub()
	}
	lanAll := make([]*boundServer, 0, len(detachedLAN)+len(remainingDraining))
	lanAll = append(lanAll, detachedLAN...)
	lanAll = append(lanAll, remainingDraining...)
	if airgapActive {
		closeBoundServersImmediately(lanAll)
		shutdownBoundServers(ctx, detachedLoop, false)
	} else {
		allDetached := make([]*boundServer, 0, len(detachedLoop)+len(lanAll))
		allDetached = append(allDetached, detachedLoop...)
		allDetached = append(allDetached, lanAll...)
		shutdownBoundServers(ctx, allDetached, false)
	}
	s.responsesStore.Clear()
	s.lifecycleMu.Unlock()

	s.refreshWG.Wait()
}

// UpdateConfig validates and applies partial config changes atomically:
//   - Port changes while running drain old servers with Stop/Close preemption
//     and generation validation before rebinding or rolling back.
//   - LAN sharing toggles while running add/remove ONLY separate LAN listeners
//     without interrupting active 127.0.0.1 loopback streams.
//   - Disk persistence runs outside mu/airgapMu; secret integrity failures
//     atomically revoke LAN listeners while preserving loopback.
func (s *Service) UpdateConfig(ctx context.Context, patch ConfigPatch) (snap StatusSnapshot, retErr error) {
	s.lifecycleMu.Lock()
	var notifyIdleTTL *int
	defer func() {
		s.lifecycleMu.Unlock()
		if retErr == nil && notifyIdleTTL != nil && s.onIdleUnloadTTLChanged != nil {
			s.onIdleUnloadTTLChanged(*notifyIdleTTL)
		}
	}()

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
		if *patch.IdleUnloadTTLSec != prevCfg.IdleUnloadTTLSec {
			v := *patch.IdleUnloadTTLSec
			notifyIdleTTL = &v
		}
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
	gen := s.generation
	boundPort := s.boundPort
	secretKey := s.secret.APIKey
	s.mu.Unlock()

	airgapOn := s.isAirgapActive()

	// Whenever enabling/re-enabling LAN sharing explicitly, verify on-disk 0600
	// secret integrity fail-closed and revoke any stale LAN listeners if corrupt!
	if patch.LANEnabled != nil && *patch.LANEnabled {
		if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
			s.revokeLANOnSecretFailure(err)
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
		detachedLoop, detachedLAN := s.detachAllServersLocked(true)
		s.activeDrainCancel = drainCancel
		s.mu.Unlock()

		shutdownBoundServers(drainCtx, append(detachedLoop, detachedLAN...), false)
		drainCancel()
		s.removeDrainingLAN(detachedLAN)

		s.mu.Lock()
		s.activeDrainCancel = nil
		if s.closed || !s.desiredRunning || s.generation != gen {
			preemptErr := s.preemptionErrorLocked()
			s.mu.Unlock()
			return s.Status(ctx), preemptErr
		}
		secretKeyNow := s.secret.APIKey
		s.mu.Unlock()

		airgapNow := s.isAirgapActive()
		wantLAN := next.LANEnabled && !airgapNow
		var lanSecretErr error
		if wantLAN {
			if err := verifyDiskSecretMatches(s.stateDir, secretKeyNow); err != nil {
				s.revokeLANOnSecretFailure(err)
				wantLAN = false
				lanSecretErr = err
			}
		}

		loopback, lanSrvs, actualPort, bindErr := s.bindAllListeners(next.Port, wantLAN)
		if bindErr != nil {
			s.rollbackRebind(prevCfg, gen)
			return s.Status(ctx), bindErr
		}

		// Pre-persist preemption check.
		s.mu.RLock()
		if s.closed || !s.desiredRunning || s.generation != gen {
			preemptErr := s.preemptionErrorLocked()
			s.mu.RUnlock()
			closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
			return s.Status(ctx), preemptErr
		}
		s.mu.RUnlock()

		if err := s.saveConfigFn(s.stateDir, next); err != nil {
			closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
			s.rollbackRebind(prevCfg, gen)
			msg := fmt.Sprintf("Failed to persist gateway configuration: %v", err)
			s.setLastError(ErrCodePersistFailed, msg)
			return s.Status(ctx), &GatewayError{
				Code:    ErrCodePersistFailed,
				Message: msg,
				Status:  500,
			}
		}

		var discardLAN []*boundServer
		s.mu.Lock()
		if s.closed || !s.desiredRunning || s.generation != gen {
			preemptErr := s.preemptionErrorLocked()
			s.mu.Unlock()
			closeBoundServersImmediately(append([]*boundServer{loopback}, lanSrvs...))
			finalErr := s.rollbackConfigPersist(prevCfg, preemptErr)
			return s.Status(ctx), finalErr
		}
		s.airgapMu.Lock()
		airgapCommit := s.effectiveAirgapUnderAirgapLock()
		if airgapCommit && len(lanSrvs) > 0 {
			discardLAN = lanSrvs
			lanSrvs = nil
		}
		s.setLANServersUnderAirgapLock(lanSrvs, true, next.LANEnabled, airgapCommit)
		s.airgapMu.Unlock()

		s.cfg = next
		s.loopbackServer = loopback
		s.running = true
		s.boundPort = actualPort
		if lanSecretErr != nil {
			s.lastErrorCode = ErrCodeAuthRequiredForLAN
			s.lastError = lanSecretErr.Error()
		} else {
			s.lastErrorCode = ""
			s.lastError = ""
		}
		s.mu.Unlock()

		closeBoundServersImmediately(discardLAN)
		serveBoundServer(loopback)
		for _, ls := range lanSrvs {
			serveBoundServer(ls)
		}
		return s.Status(ctx), lanSecretErr
	}

	// Case 2: LAN sharing toggled (or explicitly re-requested while LAN is not
	// currently bound) while running on the same port — loopback listener stays
	// untouched so active 127.0.0.1 streams never drop!
	s.airgapMu.RLock()
	lanEffectiveNow := s.lanEffective
	s.airgapMu.RUnlock()
	explicitLANRebind := patch.LANEnabled != nil && *patch.LANEnabled && !airgapOn && !lanEffectiveNow
	if wasRunning && (lanChanged || explicitLANRebind) {
		targetPort := boundPort
		if targetPort == 0 {
			targetPort = next.Port
		}
		if next.LANEnabled && !airgapOn {
			lanSrvs, bindErr := s.bindLANListeners(targetPort)
			if bindErr != nil {
				return s.Status(ctx), bindErr
			}
			s.mu.RLock()
			if s.closed || !s.desiredRunning || s.generation != gen || !s.running {
				preemptErr := s.preemptionErrorLocked()
				s.mu.RUnlock()
				closeBoundServersImmediately(lanSrvs)
				return s.Status(ctx), preemptErr
			}
			s.mu.RUnlock()

			if err := s.saveConfigFn(s.stateDir, next); err != nil {
				closeBoundServersImmediately(lanSrvs)
				msg := fmt.Sprintf("Failed to persist gateway configuration: %v", err)
				s.setLastError(ErrCodePersistFailed, msg)
				return s.Status(ctx), &GatewayError{
					Code:    ErrCodePersistFailed,
					Message: msg,
					Status:  500,
				}
			}

			var oldLAN []*boundServer
			var discardLAN []*boundServer
			s.mu.Lock()
			if s.closed || !s.desiredRunning || s.generation != gen || !s.running {
				preemptErr := s.preemptionErrorLocked()
				s.mu.Unlock()
				closeBoundServersImmediately(lanSrvs)
				finalErr := s.rollbackConfigPersist(prevCfg, preemptErr)
				return s.Status(ctx), finalErr
			}
			s.airgapMu.Lock()
			airgapCommit := s.effectiveAirgapUnderAirgapLock()
			if airgapCommit && len(lanSrvs) > 0 {
				discardLAN = lanSrvs
				lanSrvs = nil
			}
			oldLAN = s.lanServers
			s.setLANServersUnderAirgapLock(lanSrvs, true, true, airgapCommit)
			s.airgapMu.Unlock()

			s.cfg = next
			if len(lanSrvs) > 0 {
				s.lastErrorCode = ""
				s.lastError = ""
			}
			s.mu.Unlock()

			closeBoundServersImmediately(append(oldLAN, discardLAN...))
			for _, ls := range lanSrvs {
				serveBoundServer(ls)
			}
			return s.Status(ctx), nil
		}

		// Disabling LAN or enabling while Airgap is active: persist outside locks, then close LAN sockets only.
		if err := s.saveConfigFn(s.stateDir, next); err != nil {
			msg := fmt.Sprintf("Failed to persist gateway configuration: %v", err)
			s.setLastError(ErrCodePersistFailed, msg)
			return s.Status(ctx), &GatewayError{
				Code:    ErrCodePersistFailed,
				Message: msg,
				Status:  500,
			}
		}
		var oldLAN []*boundServer
		s.mu.Lock()
		if s.closed || s.generation != gen {
			preemptErr := s.preemptionErrorLocked()
			s.mu.Unlock()
			finalErr := s.rollbackConfigPersist(prevCfg, preemptErr)
			return s.Status(ctx), finalErr
		}
		s.airgapMu.Lock()
		oldLAN = s.lanServers
		s.setLANServersUnderAirgapLock(nil, s.running, next.LANEnabled, s.effectiveAirgapUnderAirgapLock())
		s.airgapMu.Unlock()
		s.cfg = next
		s.mu.Unlock()

		closeBoundServersImmediately(oldLAN)
		return s.Status(ctx), nil
	}

	// Case 3: Stopped OR non-listener settings changed (exposure, auth, auto-load).
	if err := s.saveConfigFn(s.stateDir, next); err != nil {
		msg := fmt.Sprintf("Failed to persist gateway configuration: %v", err)
		s.setLastError(ErrCodePersistFailed, msg)
		return s.Status(ctx), &GatewayError{
			Code:    ErrCodePersistFailed,
			Message: msg,
			Status:  500,
		}
	}
	s.mu.Lock()
	if s.closed {
		preemptErr := s.preemptionErrorLocked()
		s.mu.Unlock()
		finalErr := s.rollbackConfigPersist(prevCfg, preemptErr)
		return s.Status(ctx), finalErr
	}
	s.cfg = next
	s.mu.Unlock()
	return s.Status(ctx), nil
}

func (s *Service) rollbackRebind(prevCfg Config, gen uint64) {
	s.mu.RLock()
	canRollback := !s.closed && s.desiredRunning && s.generation == gen
	secretKey := s.secret.APIKey
	s.mu.RUnlock()
	if !canRollback {
		return
	}
	airgapNow := s.isAirgapActive()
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
		s.airgapMu.Lock()
		airgapCommit := s.effectiveAirgapUnderAirgapLock()
		if airgapCommit && len(rbLAN) > 0 {
			discardLAN = rbLAN
			rbLAN = nil
		}
		s.setLANServersUnderAirgapLock(rbLAN, true, prevCfg.LANEnabled, airgapCommit)
		s.airgapMu.Unlock()
		s.loopbackServer = rbLoop
		s.running = true
		s.boundPort = rbPort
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
	key, rotatedAt, _, err := s.RotateAPIKeyWithVersion()
	return key, rotatedAt, err
}

// RotateAPIKeyWithVersion rotates the API key and returns the new key,
// RFC3339 timestamp, and incremented monotonic key version counter.
func (s *Service) RotateAPIKeyWithVersion() (string, string, uint64, error) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.RLock()
	closed := s.closed
	prevSec := s.secret
	s.mu.RUnlock()
	if closed {
		return "", "", 0, &GatewayError{Code: "GATEWAY_CLOSED", Message: "Unified Gateway is shutting down.", Status: 503}
	}

	key, err := GenerateAPIKey()
	if err != nil {
		return "", "", 0, err
	}
	sec := Secret{
		Schema:    SecretSchema,
		APIKey:    key,
		RotatedAt: s.now().UTC().Format(time.RFC3339),
	}
	// Persist outside mu/airgapMu so slow disk fsync never stalls Airgap kills.
	if err := s.saveSecretFn(s.stateDir, sec); err != nil {
		msg := fmt.Sprintf("Failed to persist gateway API key: %v", err)
		s.setLastError(ErrCodePersistFailed, msg)
		return "", "", 0, err
	}
	s.mu.Lock()
	if s.closed {
		preemptErr := s.preemptionErrorLocked()
		s.mu.Unlock()
		return "", "", 0, s.rollbackSecretPersist(prevSec, preemptErr)
	}
	s.secret = sec
	s.keyVersion++
	ver := s.keyVersion
	s.mu.Unlock()
	s.responsesStore.Clear()
	return sec.APIKey, sec.RotatedAt, ver, nil
}

// SetAirgapEnabled reacts immediately to in-process Air-Gapped Mode transitions.
func (s *Service) SetAirgapEnabled(enabled bool) {
	s.SetAirgapEnabledVersioned(enabled, "", 0)
}

// SetAirgapEnabledVersioned reacts to Air-Gapped Mode transitions with monotonic
// (epoch, version) ordering and retired-epoch rejection.
//
// Critical invariants:
//   - Hardening (enabled=true) acquires ONLY the leaf airgapMu (NEVER waits on
//     lifecycleMu, mu, or disk fsync), does NOT skip teardown even if closed==true,
//     and immediately kills EVERY running AND draining LAN server so zero LAN
//     bytes escape while keeping 127.0.0.1 loopback streams untouched.
//   - Disarming (enabled=false) acquires lifecycleMu, checks epoch/version,
//     re-verifies on-disk 0600 secret integrity via privatefs (revoking LAN
//     fail-closed on failure), and rebinds LAN listeners if lan_enabled.
func (s *Service) SetAirgapEnabledVersioned(enabled bool, epoch string, version uint64) {
	if enabled {
		s.airgapMu.Lock()
		if !s.acceptAirgapVersionUnderAirgapLock(epoch, version) {
			s.airgapMu.Unlock()
			return
		}
		s.airgapActive = true
		toKill := make([]*boundServer, 0, len(s.lanServers)+len(s.drainingLANServers))
		toKill = append(toKill, s.lanServers...)
		toKill = append(toKill, s.drainingLANServers...)
		s.lanServers = nil
		s.drainingLANServers = nil
		s.lanBoundIPs = nil
		s.lanEffective = false
		s.airgapMu.Unlock()

		// Immediately cancel BaseContext and close all running + draining LAN sockets.
		closeBoundServersImmediately(toKill)
		s.responsesStore.Clear()
		return
	}

	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()

	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return
	}
	lanWanted := s.cfg.LANEnabled
	running := s.running
	port := s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	gen := s.generation
	secretKey := s.secret.APIKey
	s.mu.RUnlock()

	s.airgapMu.Lock()
	if !s.acceptAirgapVersionUnderAirgapLock(epoch, version) {
		s.airgapMu.Unlock()
		return
	}
	s.airgapActive = false
	effective := s.effectiveAirgapUnderAirgapLock()
	alreadyBound := len(s.lanServers) > 0
	if effective || !running || !lanWanted {
		s.lanEffective = false
		s.airgapMu.Unlock()
		return
	}
	if alreadyBound {
		s.lanEffective = true
		s.airgapMu.Unlock()
		return
	}
	s.airgapMu.Unlock()

	if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
		slog.Warn("unified_gateway.airgap_lan_restore_refused_secret_check", "error", err)
		s.revokeLANOnSecretFailure(err)
		return
	}

	lanSrvs, err := s.bindLANListeners(port)
	if err != nil {
		slog.Warn("unified_gateway.airgap_lan_restore_failed", "error", err)
		return
	}

	s.mu.Lock()
	if s.closed || !s.running || s.generation != gen || !s.cfg.LANEnabled {
		s.mu.Unlock()
		closeBoundServersImmediately(lanSrvs)
		return
	}
	s.airgapMu.Lock()
	if s.effectiveAirgapUnderAirgapLock() {
		s.airgapMu.Unlock()
		s.mu.Unlock()
		closeBoundServersImmediately(lanSrvs)
		return
	}
	s.setLANServersUnderAirgapLock(lanSrvs, true, true, false)
	s.airgapMu.Unlock()
	if len(lanSrvs) > 0 {
		s.clearStaleLANErrorLocked()
	}
	s.mu.Unlock()

	for _, ls := range lanSrvs {
		serveBoundServer(ls)
	}
}

func (s *Service) clearStaleLANErrorLocked() {
	switch s.lastErrorCode {
	case "GATEWAY_BIND_FAILED", ErrCodePortInUse, ErrCodeAuthRequiredForLAN:
		s.lastErrorCode = ""
		s.lastError = ""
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
	if s.closed || !s.running || !s.cfg.LANEnabled {
		s.mu.RUnlock()
		return
	}
	s.mu.RUnlock()

	s.airgapMu.RLock()
	if s.effectiveAirgapUnderAirgapLock() {
		s.airgapMu.RUnlock()
		return
	}
	s.airgapMu.RUnlock()

	// Serialize against key rotation and lifecycle transitions BEFORE verifying
	// disk secret integrity so unchanged-IP periodic refreshes always catch
	// deleted/tampered secret files without racing RotateAPIKeyWithVersion.
	if blocking {
		s.lifecycleMu.Lock()
	} else if !s.lifecycleMu.TryLock() {
		return
	}
	defer s.lifecycleMu.Unlock()

	s.mu.RLock()
	if s.closed || !s.running || !s.cfg.LANEnabled {
		s.mu.RUnlock()
		return
	}
	port := s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	gen := s.generation
	secretKey := s.secret.APIKey
	s.mu.RUnlock()

	s.airgapMu.RLock()
	if s.effectiveAirgapUnderAirgapLock() {
		s.airgapMu.RUnlock()
		return
	}
	currentIPs := slices.Clone(s.lanBoundIPs)
	lanEffNow := s.lanEffective
	existingByIP := make(map[string]*boundServer, len(s.lanServers))
	for _, ls := range s.lanServers {
		if ls != nil && ls.ip != "" {
			existingByIP[ls.ip] = ls
		}
	}
	s.airgapMu.RUnlock()

	// Unconditionally re-verify disk secret integrity BEFORE the unchanged-IP
	// fast return so periodic refreshes immediately revoke LAN when the secret
	// file is deleted, chmodded, symlinked, or tampered even if NIC IPs never changed.
	if err := verifyDiskSecretMatches(s.stateDir, secretKey); err != nil {
		slog.Warn("unified_gateway.lan_refresh_revoked_secret_check", "error", err)
		s.revokeLANOnSecretFailure(err)
		return
	}

	desiredIPs := normalizeLANIPList(s.discoverLANIPs())
	if !blocking && sameSortedStrings(currentIPs, desiredIPs) {
		if lanEffNow && len(currentIPs) == len(desiredIPs) {
			s.mu.Lock()
			s.clearStaleLANErrorLocked()
			s.mu.Unlock()
		}
		return
	}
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
	var bindErr error
	if len(toAdd) > 0 {
		added, bindErr = s.bindSpecificLANIPs(port, toAdd)
		if bindErr != nil {
			slog.Warn("unified_gateway.lan_refresh_bind_failed", "error", bindErr)
		}
	}

	nextLAN := make([]*boundServer, 0, len(kept)+len(added))
	nextLAN = append(nextLAN, kept...)
	nextLAN = append(nextLAN, added...)

	s.mu.Lock()
	if s.closed || !s.running || s.generation != gen || !s.cfg.LANEnabled {
		s.mu.Unlock()
		closeBoundServersImmediately(added)
		return
	}
	s.airgapMu.Lock()
	if s.effectiveAirgapUnderAirgapLock() {
		s.airgapMu.Unlock()
		s.mu.Unlock()
		closeBoundServersImmediately(added)
		return
	}
	s.setLANServersUnderAirgapLock(nextLAN, true, true, false)
	lanEff := s.lanEffective
	s.airgapMu.Unlock()
	// Clear stale LAN bind errors ONLY on complete success (every desired LAN IP
	// bound with zero bind errors), never when a newly added NIC failed to bind!
	if bindErr == nil && lanEff && len(nextLAN) == len(desiredIPs) {
		s.clearStaleLANErrorLocked()
	}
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
				slog.Warn("unified_gateway.lan_bind_skipped_transient", "addr", bindAddr, "error", err)
				continue
			}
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

func formatBindAddress(running bool, port int, lanIPs []string) string {
	if !running || port <= 0 {
		return ""
	}
	if len(lanIPs) == 0 {
		return fmt.Sprintf("127.0.0.1:%d", port)
	}
	parts := make([]string, 0, 1+len(lanIPs))
	parts = append(parts, fmt.Sprintf("127.0.0.1:%d", port))
	for _, ip := range lanIPs {
		parts = append(parts, fmt.Sprintf("%s:%d", ip, port))
	}
	return strings.Join(parts, ", ")
}

// detachAllServersLocked detaches loopback under s.mu and atomically moves
// LAN servers into drainingLANServers (when recordDraining is true) inside a
// single s.airgapMu critical section so SetAirgapEnabled(true) / Close() can
// never miss an in-flight LAN server between detach and drain registration.
func (s *Service) detachAllServersLocked(recordDraining bool) (loop []*boundServer, lan []*boundServer) {
	if s.loopbackServer != nil {
		loop = []*boundServer{s.loopbackServer}
		s.loopbackServer = nil
	}
	s.running = false
	s.boundPort = 0

	s.airgapMu.Lock()
	if len(s.lanServers) > 0 {
		lan = s.lanServers
		s.lanServers = nil
		if recordDraining {
			s.drainingLANServers = append(s.drainingLANServers, lan...)
		}
	}
	s.lanEffective = false
	s.lanBoundIPs = nil
	s.airgapMu.Unlock()
	return loop, lan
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
	port = s.boundPort
	if port == 0 {
		port = s.cfg.Port
	}
	cfg = s.cfg.Clone()
	key = s.secret.APIKey
	s.airgapMu.RLock()
	lanEffective = s.lanEffective && !s.effectiveAirgapUnderAirgapLock()
	boundLANIPs = slices.Clone(s.lanBoundIPs)
	s.airgapMu.RUnlock()
	s.mu.RUnlock()
	return lanEffective, port, boundLANIPs, cfg, key
}

func (s *Service) listCatalogModels(ctx context.Context) []ModelInfo {
	if s.catalog == nil {
		return nil
	}
	return s.catalog.ListModels(ctx)
}

// listAllModels merges installed LLM/Embedding models from ModelCatalog with
// installed ASR models from SpeechProvider and TTS models from TTSProvider.
func (s *Service) listAllModels(ctx context.Context) []ModelInfo {
	var out []ModelInfo
	seen := make(map[string]struct{})
	appendUnique := func(items []ModelInfo) {
		for _, m := range items {
			id := strings.TrimSpace(m.ID)
			if id == "" {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			out = append(out, m)
		}
	}
	if s.catalog != nil {
		// Preserve duplicate-ID rows emitted by the primary catalog so
		// FindCanonicalModel / ResolveUniqueModel still fail closed on
		// catalog ambiguity in unit tests and production.
		primary := s.catalog.ListModels(ctx)
		out = append(out, primary...)
		for _, m := range primary {
			if id := strings.TrimSpace(m.ID); id != "" {
				seen[id] = struct{}{}
			}
		}
	}
	if s.speech != nil {
		appendUnique(s.speech.ListSpeechModels(ctx))
	}
	if s.tts != nil {
		appendUnique(s.tts.ListTTSModels(ctx))
	}
	if s.images != nil {
		appendUnique(s.images.ListImageModels(ctx))
	}
	return out
}

// Catalog returns the full local model catalog (installed, downloading, and
// downloadable models) with current gateway exposure flags for zero-DB
// standalone Gateway Console management.
func (s *Service) Catalog(ctx context.Context, refresh bool) CatalogSnapshot {
	cfg := s.Config()
	if s.libraryManager != nil {
		snap := s.libraryManager.CatalogSnapshot(ctx, refresh)
		for i := range snap.Models {
			snap.Models[i].Exposed = cfg.IsModelExposed(snap.Models[i].ID)
		}
		if snap.Models == nil {
			snap.Models = []CatalogModelEntry{}
		}
		return snap
	}
	installed := s.listAllModels(ctx)
	entries := make([]CatalogModelEntry, 0, len(installed))
	for _, m := range installed {
		if !isValidCatalogModel(m) {
			continue
		}
		entries = append(entries, CatalogModelEntry{
			ID:            m.ID,
			Name:          m.Name,
			Kind:          m.EffectiveKind(),
			Capabilities:  m.EffectiveCapabilities(),
			State:         m.State,
			Installed:     m.Installed,
			Engine:        m.Engine,
			ContextTokens: m.ContextTokens,
			DownloadBytes: m.SizeBytes,
			VRAMBytes:     m.VRAMBytes,
			Downloadable:  false,
			Vision:        m.Vision,
			Reasoning:     m.Reasoning,
			Exposed:       cfg.IsModelExposed(m.ID),
		})
	}
	return CatalogSnapshot{
		Available: true,
		Models:    entries,
	}
}

// DownloadModel initiates a local model download over control.sock with zero
// TeamHub dependency, honoring Air-Gapped Mode and networkactivity accounting.
func (s *Service) DownloadModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if id == "" || len(id) > maxModelIDBytes || strings.ContainsAny(id, "\x00\r\n") {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	if s.isAirgapActive() {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "download", id)
		return &GatewayError{
			Code:    "AIRGAP_BLOCKED",
			Message: "Air-Gapped Mode is active: downloading local models from the internet is blocked.",
			Status:  403,
		}
	}
	if s.libraryManager == nil {
		return &GatewayError{Code: "LIBRARY_UNAVAILABLE", Message: "Local model download manager is unavailable.", Status: 503}
	}
	return s.libraryManager.DownloadModel(ctx, id)
}

// CancelModelDownload cancels an in-progress local model download over control.sock.
func (s *Service) CancelModelDownload(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if id == "" || len(id) > maxModelIDBytes || strings.ContainsAny(id, "\x00\r\n") {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	if s.libraryManager == nil {
		return &GatewayError{Code: "LIBRARY_UNAVAILABLE", Message: "Local model download manager is unavailable.", Status: 503}
	}
	return s.libraryManager.CancelModelDownload(ctx, id)
}

// RemoveModel deletes an installed local model from disk over control.sock.
func (s *Service) RemoveModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if id == "" || len(id) > maxModelIDBytes || strings.ContainsAny(id, "\x00\r\n") {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	if s.libraryManager == nil {
		return &GatewayError{Code: "LIBRARY_UNAVAILABLE", Message: "Local model download manager is unavailable.", Status: 503}
	}
	return s.libraryManager.RemoveModel(ctx, id)
}

// Models returns valid installed models (canonical ID <= 160 bytes) with
// exposure status, capabilities, and live request counts.
func (s *Service) Models(ctx context.Context) []ModelEntry {
	cfg := s.Config()
	all := s.listAllModels(ctx)
	entries := make([]ModelEntry, 0, len(all))
	for _, m := range all {
		if !isValidCatalogModel(m) {
			continue
		}
		entries = append(entries, ModelEntry{
			ID:             m.ID,
			Name:           m.Name,
			Kind:           m.EffectiveKind(),
			Capabilities:   m.EffectiveCapabilities(),
			PiModel:        m.PiModel,
			State:          m.State,
			Engine:         m.Engine,
			ContextTokens:  m.ContextTokens,
			SizeBytes:      m.SizeBytes,
			VRAMBytes:      m.VRAMBytes,
			Vision:         m.Vision,
			Reasoning:      m.Reasoning,
			Efforts:        m.Efforts,
			Voices:         m.Voices,
			DefaultVoice:   m.DefaultVoice,
			MaxConcurrency: m.EffectiveMaxConcurrency(),
			Exposed:        cfg.IsModelExposed(m.ID),
			ActiveRequests: s.limiter.ActiveFor(m.ID),
		})
	}
	return entries
}

// SetActivityHook registers a non-blocking callback invoked whenever in-flight
// Unified Gateway request activity changes (start/end) so callers such as the
// Desktop power awake guard can react immediately without polling delay.
func (s *Service) SetActivityHook(fn func()) {
	if fn == nil {
		s.activityHook.Store(nil)
		return
	}
	s.activityHook.Store(&fn)
}

func (s *Service) notifyActivityChange() {
	if fn := s.activityHook.Load(); fn != nil && *fn != nil {
		(*fn)()
	}
}

// ActiveRequestCount returns the current number of in-flight Unified Gateway
// inference/API requests.
func (s *Service) ActiveRequestCount() int {
	n := s.activeRequests.Load()
	if n < 0 {
		return 0
	}
	return int(n)
}

// ActiveModelIDs returns the model IDs currently executing requests through the
// Unified Gateway limiter.
func (s *Service) ActiveModelIDs() []string {
	if s.limiter == nil {
		return nil
	}
	return s.limiter.ActiveModelIDs()
}

// LoadModel loads an installed LLM, embedding, ASR, or TTS model directly via
// the Daemon without requiring TeamHub (used by the standalone Gateway Console).
func (s *Service) LoadModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if id == "" || len(id) > maxModelIDBytes {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	model, found, ambiguous := ResolveUniqueModel(s.listAllModels(ctx), id)
	if ambiguous {
		return &GatewayError{Code: "AMBIGUOUS_MODEL", Message: "Model ID matches multiple installed models.", Status: 400}
	}
	if !found || !model.Installed {
		return &GatewayError{Code: "MODEL_NOT_FOUND", Message: fmt.Sprintf("Model %q is not installed.", id), Status: 404}
	}
	switch model.EffectiveKind() {
	case ModelKindAudioTranscription:
		if s.speech == nil {
			return &GatewayError{Code: "SPEECH_UNAVAILABLE", Message: "Local speech engine is unavailable.", Status: 503}
		}
		return s.speech.LoadModel(ctx, model.ID)
	case ModelKindAudioSpeech:
		if s.tts == nil {
			return &GatewayError{Code: "TTS_UNAVAILABLE", Message: "Local TTS engine is unavailable.", Status: 503}
		}
		return s.tts.LoadModel(ctx, model.ID)
	default:
		if s.lifecycle != nil {
			return s.lifecycle.LoadModel(ctx, model.ID)
		}
		if s.catalog != nil {
			return s.catalog.EnsureLoaded(ctx, model.ID)
		}
		return &GatewayError{Code: "LOCAL_MODELS_UNAVAILABLE", Message: "Local model library is unavailable.", Status: 503}
	}
}

// UnloadModel unloads a loaded LLM, embedding, ASR, or TTS model directly via
// the Daemon without requiring TeamHub (used by the standalone Gateway Console).
func (s *Service) UnloadModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if id == "" || len(id) > maxModelIDBytes {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	model, found, ambiguous := ResolveUniqueModel(s.listAllModels(ctx), id)
	if ambiguous {
		return &GatewayError{Code: "AMBIGUOUS_MODEL", Message: "Model ID matches multiple installed models.", Status: 400}
	}
	if !found || !model.Installed {
		return &GatewayError{Code: "MODEL_NOT_FOUND", Message: fmt.Sprintf("Model %q is not installed.", id), Status: 404}
	}
	switch model.EffectiveKind() {
	case ModelKindAudioTranscription:
		if s.speech == nil {
			return &GatewayError{Code: "SPEECH_UNAVAILABLE", Message: "Local speech engine is unavailable.", Status: 503}
		}
		return s.speech.UnloadModel(ctx, model.ID)
	case ModelKindAudioSpeech:
		if s.tts == nil {
			return &GatewayError{Code: "TTS_UNAVAILABLE", Message: "Local TTS engine is unavailable.", Status: 503}
		}
		return s.tts.UnloadModel(ctx, model.ID)
	default:
		if s.lifecycle != nil {
			return s.lifecycle.UnloadModel(ctx, model.ID)
		}
		return &GatewayError{Code: "UNLOAD_UNSUPPORTED", Message: "Local model unload controller is unavailable.", Status: 503}
	}
}

// NetworkActivitySnapshot returns sanitized process-local network activity events.
func (s *Service) NetworkActivitySnapshot() []networkactivity.Event {
	if s.networkActivitySnap == nil {
		return []networkactivity.Event{}
	}
	events := s.networkActivitySnap()
	if events == nil {
		return []networkactivity.Event{}
	}
	return events
}

// ClearNetworkActivity clears the process-local device network activity ledger.
func (s *Service) ClearNetworkActivity() {
	if s.networkActivityClear != nil {
		s.networkActivityClear()
	}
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
	hasKey := ValidateAPIKeyFormat(s.secret.APIKey) == nil
	maskedKey := MaskAPIKey(s.secret.APIKey)
	rotatedAt := s.secret.RotatedAt
	keyVer := s.keyVersion
	lastErrCode := s.lastErrorCode
	lastErr := s.lastError

	s.airgapMu.RLock()
	lanEffective := s.lanEffective
	boundLANIPs := slices.Clone(s.lanBoundIPs)
	airgapOn := s.effectiveAirgapUnderAirgapLock()
	s.airgapMu.RUnlock()
	s.mu.RUnlock()

	airgapSuspended := cfg.LANEnabled && airgapOn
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
	bindAddr := formatBindAddress(running, displayPort, lanIPs)

	models := s.listAllModels(ctx)
	modelCount := 0
	exposedCount := 0
	loadedCount := 0
	for _, m := range models {
		if !isValidCatalogModel(m) {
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
			Base:                baseURL,
			OpenAIChat:          baseURL + "/chat/completions",
			OpenAIResponses:     baseURL + "/responses",
			AnthropicMessage:    baseURL + "/messages",
			OpenAIEmbeddings:    baseURL + "/embeddings",
			AudioTranscriptions: baseURL + "/audio/transcriptions",
			AudioSpeech:         baseURL + "/audio/speech",
			ImagesGenerations:   baseURL + "/images/generations",
			Models:              baseURL + "/models",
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
		KeyVersion:                    keyVer,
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

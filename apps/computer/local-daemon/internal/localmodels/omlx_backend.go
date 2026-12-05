package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// OMLXDefaultHost forces loopback binding so oMLX never triggers an
	// interactive prompt or exposes unauthenticated inference on the network.
	OMLXDefaultHost = "127.0.0.1"
	// OMLXDefaultPort is the default loopback port for managed oMLX instances.
	OMLXDefaultPort = 8000
	// OMLXDefaultMemoryGuardMode reserves 6 GiB for macOS and desktop apps on
	// 24 GB Apple Silicon systems.
	OMLXDefaultMemoryGuardMode = "safe"
	// OMLXDefault24GBMemoryGuardGB is the deterministic memory ceiling in GiB
	// for 24 GB Apple Silicon Macs.
	OMLXDefault24GBMemoryGuardGB = 15
	// OMLXDefaultMaxConcurrentRequests bounds concurrent KV/prefill spikes on
	// 24 GB Apple Silicon systems.
	OMLXDefaultMaxConcurrentRequests = 2
	// OMLXDefaultHotCacheMaxSize bounds in-RAM hot KV prefix cache size.
	OMLXDefaultHotCacheMaxSize = "1GB"
	// OMLXDefaultPagedSSDCacheMaxSize caps SSD KV prefix cache disk usage so
	// oMLX does not consume unbounded disk space.
	OMLXDefaultPagedSSDCacheMaxSize = "32GB"
	// OMLXDefaultGracefulShutdownTimeout gives oMLX enough headroom to finish
	// its internal 5s graceful shutdown cleanly before force termination.
	OMLXDefaultGracefulShutdownTimeout = 10 * time.Second

	omlxBasePathEnvKey       = "OMLX_BASE_PATH"
	omlx24GiBThresholdBytes  = uint64(26) << 30
	omlx48GiBThresholdBytes  = uint64(48) << 30
	defaultOMLXContextTokens = uint64(32768)
	defaultOMLXProbeTimeout  = 5 * time.Second
	maxOMLXModelsBodyBytes   = 1 << 20
)

var omlxModelIDSanitizer = regexp.MustCompile(`[^A-Za-z0-9._:-]+`)

// LocalModelBackend represents a pluggable local inference engine backend (such
// as oMLX) that can supply snapshots, Pi specs, health checks, and capability
// declarations independently of the legacy external localmodels Tool.
type LocalModelBackend interface {
	Name() string
	Snapshot(ctx context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error)
	Healthy(ctx context.Context) bool
	SupportsNativeJSONSchema(model wire.LocalModel) bool
	Close(ctx context.Context) error
}

// BackendAuthProvider is an optional interface implemented by pluggable
// backends that can supply loopback probe credentials and served model IDs
// directly without reading legacy library/models/*.json files.
type BackendAuthProvider interface {
	LookupProbeAuth(model wire.LocalModel, baseURL string) (requestModel, apiKey string, ok bool)
}

// IdleUnloadableBackend is an optional interface implemented by pluggable
// backends that support unloading idle model weights from RAM while keeping
// engine-managed caches (such as oMLX paged SSD KV blocks) intact on disk.
type IdleUnloadableBackend interface {
	HandlesModel(model wire.LocalModel) bool
	UnloadModel(ctx context.Context, modelID string) error
}

// OMLXMemoryGuard specifies adaptive memory-guard and cache limits derived for
// an Apple Silicon host's unified memory capacity.
type OMLXMemoryGuard struct {
	Mode                  string
	LimitGB               int
	MaxConcurrentRequests int
	HotCacheMaxSize       string
	PagedSSDCacheMaxSize  string
}

// AdaptiveOMLXMemoryGuard returns conservative oMLX limits tuned for the host's
// unified memory size. Hosts with <= 24 GB (<= 26 GiB threshold) default to
// safe mode, a 15 GB ceiling, 2 concurrent requests, 1 GB hot RAM cache, and
// 32 GB paged SSD cache.
func AdaptiveOMLXMemoryGuard(totalMemoryBytes uint64) OMLXMemoryGuard {
	switch {
	case totalMemoryBytes == 0 || totalMemoryBytes <= omlx24GiBThresholdBytes:
		return OMLXMemoryGuard{
			Mode:                  OMLXDefaultMemoryGuardMode,
			LimitGB:               OMLXDefault24GBMemoryGuardGB,
			MaxConcurrentRequests: OMLXDefaultMaxConcurrentRequests,
			HotCacheMaxSize:       OMLXDefaultHotCacheMaxSize,
			PagedSSDCacheMaxSize:  OMLXDefaultPagedSSDCacheMaxSize,
		}
	case totalMemoryBytes <= omlx48GiBThresholdBytes:
		return OMLXMemoryGuard{
			Mode:                  OMLXDefaultMemoryGuardMode,
			LimitGB:               24,
			MaxConcurrentRequests: 3,
			HotCacheMaxSize:       "2GB",
			PagedSSDCacheMaxSize:  "48GB",
		}
	default:
		return OMLXMemoryGuard{
			Mode:                  "balanced",
			LimitGB:               0,
			MaxConcurrentRequests: 4,
			HotCacheMaxSize:       "4GB",
			PagedSSDCacheMaxSize:  "64GB",
		}
	}
}

// OMLXConfig configures a managed or attached loopback oMLX engine adapter.
type OMLXConfig struct {
	BinaryPath              string
	BasePath                string
	ModelDir                string
	Host                    string
	Port                    int
	BaseURL                 string
	APIKey                  string
	APIKeyFile              string
	TotalMemoryBytes        uint64
	MemoryGuardMode         string
	MemoryGuardGB           int
	MaxConcurrentRequests   int
	HotCacheMaxSize         string
	PagedSSDCacheMaxSize    string
	GracefulShutdownTimeout time.Duration
	StallTimeout            time.Duration
	RequestTimeout          time.Duration
	HTTPClient              *http.Client
	Now                     func() time.Time
	ExtraArgs               []string
}

// Validate checks loopback safety, port bounds, and guard constraints.
func (c OMLXConfig) Validate() error {
	if strings.TrimSpace(c.BaseURL) != "" {
		if validatedLoopbackURL(c.BaseURL) == "" {
			return errors.New("omlx base_url must be a direct loopback HTTP URL with an explicit port")
		}
	}
	host := strings.TrimSpace(c.Host)
	if host == "" {
		host = OMLXDefaultHost
	}
	if !isLoopbackHost(host) {
		return fmt.Errorf("omlx host %q must be a loopback address (for example %s)", host, OMLXDefaultHost)
	}
	if c.Port < 0 || c.Port > 65535 {
		return fmt.Errorf("omlx port %d is out of range", c.Port)
	}
	if c.MemoryGuardGB < 0 {
		return errors.New("omlx memory_guard_gb must be non-negative")
	}
	if c.MaxConcurrentRequests < 0 {
		return errors.New("omlx max_concurrent_requests must be non-negative")
	}
	if bin := strings.TrimSpace(c.BinaryPath); bin != "" {
		if strings.ContainsAny(bin, "\x00\r\n;|&$`<>") {
			return errors.New("omlx binary_path contains forbidden control or shell characters")
		}
		if !filepath.IsAbs(bin) && strings.HasPrefix(bin, "-") {
			return errors.New("omlx binary_path must not start with '-'")
		}
		for _, seg := range strings.Split(filepath.ToSlash(bin), "/") {
			if seg == ".." {
				return errors.New("omlx binary_path must not contain path traversal segments")
			}
		}
	}
	for _, extra := range c.ExtraArgs {
		trimmed := strings.TrimSpace(extra)
		if trimmed == "" {
			continue
		}
		if strings.ContainsAny(trimmed, "\x00\r\n;|&$`<>") {
			return errors.New("omlx extra_args contains forbidden control or shell characters")
		}
		lower := strings.ToLower(trimmed)
		if lower == "--mcp-config" || strings.HasPrefix(lower, "--mcp-config=") {
			return errors.New("omlx server-side --mcp-config is forbidden; MCP tools are managed solely by Pi Harness")
		}
		for _, blocked := range []string{
			"--host", "--bind", "--listen", "--port",
			"--model-dir", "--memory-guard", "--memory-guard-gb",
			"--max-concurrent-requests", "--hot-cache-max-size",
			"--paged-ssd-cache-max-size",
		} {
			if lower == blocked || strings.HasPrefix(lower, blocked+"=") {
				return fmt.Errorf("omlx extra arg %q is forbidden", blocked)
			}
		}
		for _, blocked := range []string{"-H", "-p"} {
			if trimmed == blocked || strings.HasPrefix(trimmed, blocked+"=") {
				return fmt.Errorf("omlx extra arg %q is forbidden", blocked)
			}
		}
	}
	return nil
}

// EffectiveHost returns the validated loopback host, defaulting to 127.0.0.1.
func (c OMLXConfig) EffectiveHost() string {
	host := strings.TrimSpace(c.Host)
	if host == "" {
		return OMLXDefaultHost
	}
	return host
}

// EffectivePort returns the configured port, defaulting to OMLXDefaultPort.
func (c OMLXConfig) EffectivePort() int {
	if c.Port > 0 {
		return c.Port
	}
	return OMLXDefaultPort
}

// EffectiveBaseURL returns the normalized loopback root URL (without /v1).
func (c OMLXConfig) EffectiveBaseURL() (string, error) {
	if err := c.Validate(); err != nil {
		return "", err
	}
	if strings.TrimSpace(c.BaseURL) != "" {
		return strings.TrimSuffix(validatedLoopbackURL(c.BaseURL), "/v1"), nil
	}
	host := c.EffectiveHost()
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	return fmt.Sprintf("http://%s:%d", host, c.EffectivePort()), nil
}

// EffectiveMemoryGuard merges explicit overrides with adaptive host defaults.
func (c OMLXConfig) EffectiveMemoryGuard() OMLXMemoryGuard {
	guard := AdaptiveOMLXMemoryGuard(c.TotalMemoryBytes)
	if mode := strings.TrimSpace(c.MemoryGuardMode); mode != "" {
		guard.Mode = mode
	}
	if c.MemoryGuardGB > 0 {
		guard.LimitGB = c.MemoryGuardGB
	}
	if c.MaxConcurrentRequests > 0 {
		guard.MaxConcurrentRequests = c.MaxConcurrentRequests
	}
	if hot := strings.TrimSpace(c.HotCacheMaxSize); hot != "" {
		guard.HotCacheMaxSize = hot
	}
	if ssd := strings.TrimSpace(c.PagedSSDCacheMaxSize); ssd != "" {
		guard.PagedSSDCacheMaxSize = ssd
	}
	return guard
}

// EffectiveGracefulShutdownTimeout returns the shutdown grace period,
// defaulting to 10s so oMLX's internal 5s shutdown finishes cleanly.
func (c OMLXConfig) EffectiveGracefulShutdownTimeout() time.Duration {
	if c.GracefulShutdownTimeout > 0 {
		return c.GracefulShutdownTimeout
	}
	return OMLXDefaultGracefulShutdownTimeout
}

// ServeArgs builds the headless oMLX CLI invocation enforcing loopback binding,
// adaptive 24 GB memory guards, concurrency caps, and bounded SSD KV caching.
func (c OMLXConfig) ServeArgs() ([]string, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	guard := c.EffectiveMemoryGuard()
	args := []string{
		"serve",
		"--headless",
		"--host", c.EffectiveHost(),
		"--port", strconv.Itoa(c.EffectivePort()),
	}
	if modelDir := strings.TrimSpace(c.ModelDir); modelDir != "" {
		args = append(args, "--model-dir", filepath.Clean(modelDir))
	}
	if guard.Mode != "" {
		args = append(args, "--memory-guard", guard.Mode)
	}
	if guard.LimitGB > 0 {
		args = append(args, "--memory-guard-gb", strconv.Itoa(guard.LimitGB))
	}
	if guard.MaxConcurrentRequests > 0 {
		args = append(args, "--max-concurrent-requests", strconv.Itoa(guard.MaxConcurrentRequests))
	}
	if guard.HotCacheMaxSize != "" {
		args = append(args, "--hot-cache-max-size", guard.HotCacheMaxSize)
	}
	if guard.PagedSSDCacheMaxSize != "" {
		args = append(args, "--paged-ssd-cache-max-size", guard.PagedSSDCacheMaxSize)
	}
	for _, extra := range c.ExtraArgs {
		if trimmed := strings.TrimSpace(extra); trimmed != "" {
			args = append(args, trimmed)
		}
	}
	return args, nil
}

// ProcessEnv builds an isolated process environment for headless oMLX, setting
// OMLX_BASE_PATH when configured so LingerX never collides with a user's
// standalone oMLX menu-bar installation.
func (c OMLXConfig) ProcessEnv(baseEnv map[string]string) []string {
	merged := make(map[string]string, len(baseEnv)+2)
	for key, value := range baseEnv {
		if strings.EqualFold(key, omlxBasePathEnvKey) {
			continue
		}
		merged[key] = value
	}
	if basePath := strings.TrimSpace(c.BasePath); basePath != "" {
		merged[omlxBasePathEnvKey] = filepath.Clean(basePath)
	}
	keys := make([]string, 0, len(merged))
	for key := range merged {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, key := range keys {
		out = append(out, key+"="+merged[key])
	}
	return out
}

// BuildServeCommand prepares an isolated *exec.Cmd for launching headless oMLX.
func (c OMLXConfig) BuildServeCommand(ctx context.Context, baseEnv map[string]string) (*exec.Cmd, error) {
	binary := strings.TrimSpace(c.BinaryPath)
	if binary == "" {
		return nil, errors.New("omlx binary_path is required to launch headless server")
	}
	args, err := c.ServeArgs()
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Env = c.ProcessEnv(baseEnv)
	process.Prepare(cmd)
	return cmd, nil
}

// OMLXBackend implements LocalModelBackend for a headless or loopback-attached
// oMLX inference server without depending on the external localmodels kit.
type OMLXBackend struct {
	cfg       OMLXConfig
	baseURL   string
	apiKey    string
	client    *http.Client
	telemetry *OMLXTelemetryClient
	now       func() time.Time

	mu           sync.Mutex
	cmd          *exec.Cmd
	exited       chan struct{}
	running      bool
	servedModels map[string]string
}

// NewOMLXBackend constructs an OMLXBackend validated for direct loopback use.
func NewOMLXBackend(cfg OMLXConfig) (*OMLXBackend, error) {
	baseURL, err := cfg.EffectiveBaseURL()
	if err != nil {
		return nil, err
	}
	apiKey := strings.TrimSpace(cfg.APIKey)
	if apiKey == "" && strings.TrimSpace(cfg.APIKeyFile) != "" {
		if resolved := readLocalAPIKey(cfg.APIKeyFile); resolved != defaultDirectAPIKey {
			apiKey = resolved
		}
	}
	timeout := cfg.RequestTimeout
	if timeout <= 0 {
		timeout = defaultOMLXProbeTimeout
	}
	httpClient := wrapDirectLoopbackHTTPClient(cfg.HTTPClient, timeout)
	nowFunc := cfg.Now
	if nowFunc == nil {
		nowFunc = time.Now
	}
	telemetryClient, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		BaseURL:      baseURL,
		APIKey:       apiKey,
		HTTPClient:   httpClient,
		Timeout:      min(timeout, defaultOMLXTelemetryTimeout),
		StallTimeout: cfg.StallTimeout,
		Now:          nowFunc,
	})
	if err != nil {
		return nil, err
	}
	return &OMLXBackend{
		cfg:          cfg,
		baseURL:      baseURL,
		apiKey:       apiKey,
		client:       httpClient,
		telemetry:    telemetryClient,
		now:          nowFunc,
		servedModels: make(map[string]string),
	}, nil
}

// Name returns the stable backend identifier ("omlx").
func (b *OMLXBackend) Name() string {
	return EngineOMLX
}

// BaseURL returns the normalized loopback server root URL without /v1.
func (b *OMLXBackend) BaseURL() string {
	if b == nil {
		return ""
	}
	return b.baseURL
}

// Config returns a copy of the backend configuration.
func (b *OMLXBackend) Config() OMLXConfig {
	if b == nil {
		return OMLXConfig{}
	}
	return b.cfg
}

// Telemetry returns the secondary telemetry and stall-detection client.
func (b *OMLXBackend) Telemetry() *OMLXTelemetryClient {
	if b == nil {
		return nil
	}
	return b.telemetry
}

// Start launches the configured headless oMLX binary as a supervised child
// process. Calling Start when already running is a no-op.
func (b *OMLXBackend) Start(ctx context.Context, baseEnv map[string]string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	b.mu.Lock()
	if b.running {
		b.mu.Unlock()
		return nil
	}
	cmd, err := b.cfg.BuildServeCommand(context.Background(), baseEnv)
	if err != nil {
		b.mu.Unlock()
		return err
	}
	if ctx.Err() != nil {
		b.mu.Unlock()
		return ctx.Err()
	}
	if err := process.Start(cmd); err != nil {
		b.mu.Unlock()
		return fmt.Errorf("start headless omlx: %w", err)
	}
	exited := make(chan struct{})
	b.cmd = cmd
	b.exited = exited
	b.running = true
	b.mu.Unlock()

	go func() {
		_ = cmd.Wait()
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)
		b.mu.Lock()
		if b.cmd == cmd {
			b.running = false
			b.cmd = nil
		}
		b.mu.Unlock()
		close(exited)
	}()
	return nil
}

// Running reports whether a supervised headless oMLX subprocess is active.
func (b *OMLXBackend) Running() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.running
}

// Stop gracefully shuts down a supervised headless oMLX subprocess, waiting up
// to GracefulShutdownTimeout (default 10s) before force killing.
func (b *OMLXBackend) Stop(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	cmd := b.cmd
	exited := b.exited
	running := b.running
	b.mu.Unlock()
	if !running || cmd == nil || cmd.Process == nil {
		return nil
	}
	_ = signalOMLXGracefulStop(cmd)
	timer := time.NewTimer(b.cfg.EffectiveGracefulShutdownTimeout())
	defer timer.Stop()
	select {
	case <-exited:
		return nil
	case <-timer.C:
		_ = killOMLXGroup(cmd)
		<-exited
		return nil
	case <-ctx.Done():
		_ = killOMLXGroup(cmd)
		<-exited
		return ctx.Err()
	}
}

// Close stops any supervised oMLX process cleanly.
func (b *OMLXBackend) Close(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.telemetry.ResetStallDetector()
	return b.Stop(ctx)
}

// Healthy checks both GET /health and secondary /admin/api/activity stall state.
func (b *OMLXBackend) Healthy(ctx context.Context) bool {
	if b == nil || b.telemetry == nil {
		return false
	}
	return b.telemetry.AssessHealth(ctx).Healthy
}

// AssessHealth returns the full sanitized two-level health assessment.
func (b *OMLXBackend) AssessHealth(ctx context.Context) OMLXHealthAssessment {
	if b == nil || b.telemetry == nil {
		return OMLXHealthAssessment{
			Healthy:    false,
			Reason:     OMLXHealthReasonInvalidEndpoint,
			ObservedAt: time.Now().UTC(),
		}
	}
	return b.telemetry.AssessHealth(ctx)
}

// SupportsNativeJSONSchema reports whether an oMLX- or MLX-backed model
// supports OpenAI-compatible structured json_schema output.
func (b *OMLXBackend) SupportsNativeJSONSchema(model wire.LocalModel) bool {
	if model.Engine == EngineOMLX || model.Engine == EngineMLX {
		return true
	}
	return model.Engine == "" && b.HandlesModel(model)
}

// HandlesModel reports whether model is served by this oMLX backend instance.
// An empty Engine is accepted when endpoint or served-model tracking matches so
// forward-compatibility engine downgrades never hide active oMLX models from
// MemoryArbiter or idle unloading.
func (b *OMLXBackend) HandlesModel(model wire.LocalModel) bool {
	if b == nil {
		return false
	}
	if model.Engine != "" && model.Engine != EngineOMLX && model.Engine != EngineMLX {
		return false
	}
	if model.Endpoint != nil && normalizeEndpointURL(model.Endpoint.BaseURL) == normalizeEndpointURL(b.baseURL+"/v1") {
		return true
	}
	b.mu.Lock()
	_, known := b.servedModels[model.ID]
	b.mu.Unlock()
	return known
}

// LookupProbeAuth resolves the served model ID and bearer key for an oMLX model
// directly from in-memory backend state without reading legacy deploy records.
func (b *OMLXBackend) LookupProbeAuth(model wire.LocalModel, baseURL string) (requestModel, apiKey string, ok bool) {
	if b == nil {
		return "", "", false
	}
	wantBase := normalizeEndpointURL(b.baseURL + "/v1")
	gotBase := normalizeEndpointURL(baseURL)
	matchesURL := gotBase != "" && (gotBase == wantBase || gotBase == normalizeEndpointURL(b.baseURL))
	b.mu.Lock()
	served, known := b.servedModels[model.ID]
	b.mu.Unlock()
	if !known && !matchesURL {
		return "", "", false
	}
	if served == "" {
		served = model.ID
		if _, suffix, hasSlash := strings.Cut(strings.TrimSpace(model.PiModel), "/"); hasSlash && suffix != "" {
			served = suffix
		}
	}
	return served, b.apiKey, true
}

func (b *OMLXBackend) resolveServedModelID(modelID string) string {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return ""
	}
	b.mu.Lock()
	served := b.servedModels[trimmed]
	b.mu.Unlock()
	if served != "" {
		return served
	}
	return trimmed
}

// UnloadModel requests oMLX to unload model weights from unified RAM while
// preserving paged SSD KV prefix cache blocks on disk for fast reload.
func (b *OMLXBackend) UnloadModel(ctx context.Context, modelID string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	served := b.resolveServedModelID(modelID)
	if served == "" {
		return errors.New("omlx unload requires a model ID")
	}
	endpoint := b.baseURL + "/admin/api/models/" + url.PathEscape(served) + "/unload"
	if validatedLoopbackURL(endpoint) == "" {
		return errors.New("refusing non-loopback omlx unload request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return errors.New("build omlx unload request")
	}
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := b.client.Do(req)
	if err != nil {
		return errors.New("omlx unload request failed")
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode == http.StatusNotFound {
		return nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("omlx unload returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// ConfigureModelIdleTTL pushes an engine-level idle_ttl setting (in seconds) to
// oMLX's loopback admin API so oMLX unloads idle weights while preserving SSD KV.
func (b *OMLXBackend) ConfigureModelIdleTTL(ctx context.Context, modelID string, ttl time.Duration) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	served := b.resolveServedModelID(modelID)
	if served == "" {
		return errors.New("omlx idle ttl requires a model ID")
	}
	seconds := max(0, int(ttl.Seconds()))
	endpoint := b.baseURL + "/admin/api/models/" + url.PathEscape(served) + "/settings"
	if validatedLoopbackURL(endpoint) == "" {
		return errors.New("refusing non-loopback omlx settings request")
	}
	encoded, err := json.Marshal(map[string]int{"idle_ttl": seconds})
	if err != nil {
		return errors.New("encode omlx idle ttl settings")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return errors.New("build omlx settings request")
	}
	req.Header.Set("Content-Type", "application/json")
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := b.client.Do(req)
	if err != nil {
		return errors.New("omlx settings request failed")
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("omlx settings returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// MicroProbe runs a minimal 1-token chat completion with X-oMLX-Cache-Store: off
// to verify the decode loop is genuinely making progress without polluting KV cache.
func (b *OMLXBackend) MicroProbe(ctx context.Context, modelID string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	servedModel := strings.TrimSpace(modelID)
	if servedModel == "" {
		return errors.New("omlx micro-probe requires a model ID")
	}
	payload := map[string]any{
		"model":      servedModel,
		"max_tokens": 1,
		"stream":     false,
		"messages": []map[string]string{
			{"role": "user", "content": "."},
		},
	}
	return b.postChatCompletion(ctx, payload, true)
}

// WarmupPrefix sends a standard max_tokens=1 prefill request without strata_pin
// and with cache storage enabled so oMLX persists the static system prompt into
// its paged RAM / SSD KV prefix cache.
func (b *OMLXBackend) WarmupPrefix(ctx context.Context, modelID, systemPrompt string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	servedModel := strings.TrimSpace(modelID)
	if servedModel == "" || strings.TrimSpace(systemPrompt) == "" {
		return errors.New("omlx prefix warmup requires model ID and system prompt")
	}
	payload := map[string]any{
		"model":      servedModel,
		"max_tokens": 1,
		"stream":     false,
		"messages": []map[string]string{
			{"role": "system", "content": systemPrompt},
			{"role": "user", "content": "."},
		},
	}
	return b.postChatCompletion(ctx, payload, false)
}

func (b *OMLXBackend) postChatCompletion(ctx context.Context, payload map[string]any, cacheStoreOff bool) error {
	endpoint := b.baseURL + "/v1/chat/completions"
	if validatedLoopbackURL(endpoint) == "" {
		return errors.New("refusing non-loopback omlx request")
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return errors.New("encode omlx chat completion payload")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return errors.New("build omlx chat completion request")
	}
	req.Header.Set("Content-Type", "application/json")
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	if cacheStoreOff {
		ApplyOMLXCacheStoreOffHeader(req.Header)
	}
	resp, err := b.client.Do(req)
	if err != nil {
		return errors.New("omlx chat completion request failed")
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("omlx chat completion returned HTTP %d", resp.StatusCode)
	}
	return nil
}

type omlxModelListEntry struct {
	ID            string   `json:"id"`
	OwnedBy       string   `json:"owned_by"`
	ContextLength uint64   `json:"context_length"`
	MaxModelLen   uint64   `json:"max_model_len"`
	Vision        bool     `json:"vision"`
	Modalities    []string `json:"modalities"`
	Quantization  string   `json:"quantization"`
	MemoryBytes   uint64   `json:"memory_bytes"`
}

// Snapshot queries oMLX's loopback /v1/models and telemetry endpoints and
// returns a contract-valid LocalModelsSnapshot plus DirectPiModelSpecs.
func (b *OMLXBackend) Snapshot(ctx context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	if b == nil {
		return wire.LocalModelsSnapshot{}, nil, errors.New("omlx backend is nil")
	}
	if now.IsZero() {
		now = b.now().UTC()
	}
	health := b.AssessHealth(ctx)
	if !health.Healthy {
		return wire.LocalModelsSnapshot{}, nil, fmt.Errorf("omlx backend unhealthy: %s", health.Reason)
	}

	entries, err := b.listModels(ctx)
	if err != nil {
		return wire.LocalModelsSnapshot{}, nil, err
	}
	var stats *OMLXStatsSnapshot
	if fetched, statsErr := b.telemetry.FetchStats(ctx); statsErr == nil {
		stats = &fetched
	}

	guard := b.cfg.EffectiveMemoryGuard()
	baseConcurrency := uint64(guard.MaxConcurrentRequests)
	memBudget := ComputeUnifiedMemoryBudget(b.cfg.TotalMemoryBytes, 0)
	safeRedline := computeUnifiedMemorySafeRedlineBytes(b.cfg.TotalMemoryBytes, 0)
	v1URL := b.baseURL + "/v1"

	models := make([]wire.LocalModel, 0, len(entries))
	specs := make([]DirectPiModelSpec, 0, len(entries))
	seenIDs := make(map[string]struct{}, len(entries))
	servedByWireID := make(map[string]string, len(entries))
	var usedPoolBytes uint64

	for _, entry := range entries {
		servedID := strings.TrimSpace(entry.ID)
		if servedID == "" {
			continue
		}
		wireID := normalizeOMLXWireModelID(servedID)
		if wireID == "" {
			continue
		}
		if _, dup := seenIDs[wireID]; dup {
			continue
		}
		seenIDs[wireID] = struct{}{}

		contextTokens := entry.ContextLength
		if contextTokens == 0 {
			contextTokens = entry.MaxModelLen
		}
		if contextTokens == 0 {
			contextTokens = defaultOMLXContextTokens
		}
		family := DetectOMLXModelFamily(servedID, "")
		profile := ResolveOMLXProfile(servedID, family, contextTokens)
		vision := entry.Vision || slices.ContainsFunc(entry.Modalities, func(m string) bool {
			return strings.EqualFold(strings.TrimSpace(m), "vision") || strings.EqualFold(strings.TrimSpace(m), "image")
		})
		providerID := localPiProviderID("omlx-" + wireID)
		piModel := providerID + "/" + servedID
		if len(piModel) > 200 {
			piModel = clip(piModel, 200)
		}

		capabilitiesList := []string{"tool_use", "reasoning"}
		if vision {
			capabilitiesList = append(capabilitiesList, "vision")
		}
		if family == "qwen" || family == "openai" || family == "deepseek" || strings.Contains(strings.ToLower(servedID), "coder") {
			capabilitiesList = append(capabilitiesList, "coding")
		}

		var promptTPS *float64
		var genTPS *float64
		if stats != nil {
			if stats.AvgPrefillTPS > 0 {
				v := stats.AvgPrefillTPS
				promptTPS = &v
			}
			if stats.AvgGenerationTPS > 0 {
				v := stats.AvgGenerationTPS
				genTPS = &v
			}
		}

		poolID := "unified"
		fit := "unified"
		offload := "unified"
		if runtime.GOOS != "darwin" {
			poolID = "system"
			fit = "system"
			offload = "cpu"
		}

		memBytes := entry.MemoryBytes
		usedPoolBytes += memBytes
		rowConcurrency := memBudget.MaxSafeConcurrency(memBytes, baseConcurrency)
		if rowConcurrency == 0 {
			rowConcurrency = 1
		}
		var fitsNow *bool
		var pressureWarning *wire.LocalModelPressureWarning
		if b.cfg.TotalMemoryBytes > 0 && b.cfg.TotalMemoryBytes <= UnifiedMemory24GiBThresholdBytes && safeRedline > 0 && memBytes > 0 {
			redlineCopy := min(safeRedline, maxWireInteger)
			if memBytes > safeRedline {
				fits := false
				fitsNow = &fits
				pressureWarning = &wire.LocalModelPressureWarning{
					Level:       "high",
					Pool:        poolID,
					BudgetBytes: &redlineCopy,
				}
			} else {
				fits := true
				fitsNow = &fits
				if memBytes+UnifiedMemoryConcurrencyReserveBytes > safeRedline {
					pressureWarning = &wire.LocalModelPressureWarning{
						Level:       "soft",
						Pool:        poolID,
						BudgetBytes: &redlineCopy,
					}
				}
			}
		}
		quant := clip(strings.TrimSpace(entry.Quantization), 64)
		if quant == "" {
			quant = "MLX"
		}

		row := wire.LocalModel{
			ID:                    wireID,
			Name:                  clip(servedID, 120),
			DisplayName:           clip(servedID, 120),
			Description:           "Served locally via oMLX.",
			Quant:                 quant,
			QuantMethod:           "mlx",
			ContextTokens:         min(contextTokens, maxWireInteger),
			Vision:                vision,
			MemoryBytes:           min(memBytes, maxWireInteger),
			Fit:                   fit,
			Pool:                  poolID,
			OffloadMode:           offload,
			State:                 "loaded",
			FitsNow:               fitsNow,
			MemoryPressureWarning: pressureWarning,
			Availability:          wire.LocalModelAvailability{Downloadable: true},
			Endpoint:              &wire.LocalModelEndpoint{BaseURL: v1URL},
			PiModel:               piModel,
			Family:                family,
			Publisher:             clip(strings.TrimSpace(entry.OwnedBy), 120),
			Capabilities:          capabilitiesList,
			Engine:                EngineOMLX,
			EngineDisplayName:     "oMLX",
			EngineLabel:           omlxEngineLabel(),
			Concurrency:           &rowConcurrency,
			TokensPerSecond:       genTPS,
			PromptTokensPerSecond: promptTPS,
		}
		sanitizeModel(&row)
		if err := checkModel(row); err != nil {
			continue
		}
		models = append(models, row)
		servedByWireID[wireID] = servedID

		spec := DirectPiModelSpec{
			Provider:      providerID,
			Model:         servedID,
			PiModel:       piModel,
			Name:          clip(servedID, 120),
			API:           "openai-completions",
			BaseURL:       v1URL,
			ContextTokens: contextTokens,
			Vision:        vision,
			Efforts:       slices.Clone(profile.Efforts),
			DefaultEffort: profile.DefaultEffort,
			APIKeyFile:    strings.TrimSpace(b.cfg.APIKeyFile),
			Engine:        EngineOMLX,
			Family:        family,
		}
		specs = append(specs, spec)
	}

	b.mu.Lock()
	b.servedModels = servedByWireID
	b.mu.Unlock()

	var pools []wire.LocalModelPool
	if b.cfg.TotalMemoryBytes > 0 {
		poolID := "unified"
		poolKindVal := "unified"
		if runtime.GOOS != "darwin" {
			poolID = "system"
			poolKindVal = "system"
		}
		holders := make([]wire.LocalModelPoolHolder, 0, len(models))
		for _, m := range models {
			if m.MemoryBytes > 0 {
				holders = append(holders, wire.LocalModelPoolHolder{
					Kind:  "model",
					ID:    m.ID,
					Name:  m.Name,
					Bytes: m.MemoryBytes,
				})
			}
		}
		pools = []wire.LocalModelPool{
			{
				ID:         poolID,
				Kind:       poolKindVal,
				TotalBytes: min(b.cfg.TotalMemoryBytes, maxWireInteger),
				UsedBytes:  min(usedPoolBytes, maxWireInteger),
				Holders:    holders,
			},
		}
	} else {
		pools = []wire.LocalModelPool{}
	}

	host := omlxHostInfo(b.cfg.ModelDir)
	if b.cfg.TotalMemoryBytes > 0 {
		host.RamTotalBytes = min(b.cfg.TotalMemoryBytes, maxWireInteger)
	}
	snapshot := wire.LocalModelsSnapshot{
		Available:   true,
		ObservedAt:  now.UTC().Format(time.RFC3339Nano),
		ToolVersion: "omlx-adapter/v1",
		Host:        &host,
		Pools:       pools,
		Models:      models,
	}
	return snapshot, specs, nil
}

func (b *OMLXBackend) listModels(ctx context.Context) ([]omlxModelListEntry, error) {
	endpoint := b.baseURL + "/v1/models"
	if validatedLoopbackURL(endpoint) == "" {
		return nil, errors.New("refusing non-loopback omlx models request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, errors.New("build omlx models request")
	}
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := b.client.Do(req)
	if err != nil {
		return nil, errors.New("omlx models endpoint unreachable")
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("omlx models endpoint returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOMLXModelsBodyBytes+1))
	if err != nil {
		return nil, errors.New("read omlx models response")
	}
	if len(body) > maxOMLXModelsBodyBytes {
		return nil, errors.New("omlx models response exceeded size cap")
	}
	var doc struct {
		Data []omlxModelListEntry `json:"data"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, errors.New("decode omlx models response")
	}
	return doc.Data, nil
}

func normalizeOMLXWireModelID(servedID string) string {
	trimmed := strings.TrimSpace(servedID)
	if trimmed == "" {
		return ""
	}
	replaced := strings.ReplaceAll(trimmed, "/", "--")
	cleaned := omlxModelIDSanitizer.ReplaceAllString(replaced, "-")
	cleaned = strings.TrimLeft(cleaned, "._:-")
	cleaned = clip(cleaned, 160)
	if cleaned == "" || !ValidModelID(cleaned) {
		return ""
	}
	return cleaned
}

func isLoopbackHost(host string) bool {
	trimmed := strings.TrimSpace(host)
	if strings.EqualFold(trimmed, "localhost") {
		return true
	}
	trimmed = strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "[")
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

func omlxEngineLabel() string {
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		return "oMLX · Apple Silicon Metal"
	}
	return "oMLX"
}

func omlxHostInfo(modelDir string) wire.LocalModelHost {
	platform := runtime.GOOS
	if !slices.Contains([]string{"linux", "darwin", "windows"}, platform) {
		platform = "linux"
	}
	arch := runtime.GOARCH
	switch arch {
	case "amd64":
		arch = "x86_64"
	case "aarch64":
		arch = "arm64"
	}
	if arch != "x86_64" && arch != "arm64" {
		arch = "arm64"
	}
	osLabel := platform
	if platform == "darwin" {
		osLabel = "macOS"
	}
	host := wire.LocalModelHost{
		Platform:    platform,
		Arch:        arch,
		OsLabel:     osLabel,
		EngineLabel: omlxEngineLabel(),
		Gpus:        []wire.LocalModelGpu{},
	}
	if cleaned := clip(strings.TrimSpace(modelDir), 4096); cleaned != "" {
		host.ModelsDir = cleaned
		if info, err := os.Stat(cleaned); err == nil && info.IsDir() {
			exists := true
			host.ModelsDirExists = &exists
		} else {
			exists := false
			host.ModelsDirExists = &exists
		}
	}
	return host
}

func signalOMLXGracefulStop(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	if runtime.GOOS == "windows" {
		if err := process.Signal(cmd, syscall.SIGTERM); err == nil {
			return nil
		}
		return cmd.Process.Kill()
	}
	if err := process.Signal(cmd, syscall.SIGINT); err == nil {
		return nil
	}
	return cmd.Process.Signal(os.Interrupt)
}

func killOMLXGroup(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	if err := process.Signal(cmd, syscall.SIGKILL); err != nil {
		return cmd.Process.Kill()
	}
	return nil
}

// mergeBackendSnapshots combines pluggable backend snapshots with the legacy
// Tool snapshot. When the legacy Tool is unavailable or not installed, any
// healthy pluggable backend still produces an Available=true snapshot so
// LingerX operates cleanly without the closed-source kit. Duplicate pool IDs
// (such as "unified") merge their holders and used bytes instead of dropping
// backend accounting, and model/pool counts stay within wire contract caps.
func mergeBackendSnapshots(
	base wire.LocalModelsSnapshot,
	baseSpecs []DirectPiModelSpec,
	backendSnapshots []wire.LocalModelsSnapshot,
	backendSpecs [][]DirectPiModelSpec,
) (wire.LocalModelsSnapshot, []DirectPiModelSpec) {
	if len(backendSnapshots) == 0 {
		return base, baseSpecs
	}
	merged := cloneSnapshot(base)
	specs := slices.Clone(baseSpecs)
	seenModels := make(map[string]struct{}, len(merged.Models))
	for _, m := range merged.Models {
		seenModels[m.ID] = struct{}{}
	}
	poolIndexByID := make(map[string]int, len(merged.Pools))
	for i, p := range merged.Pools {
		poolIndexByID[p.ID] = i
	}
	seenSpecs := make(map[string]struct{}, len(specs))
	for _, s := range specs {
		seenSpecs[NormalizeLocalPiModel(s.PiModel)] = struct{}{}
	}

	for idx, bs := range backendSnapshots {
		if !bs.Available {
			continue
		}
		if !merged.Available {
			merged = cloneSnapshot(bs)
			merged.Reason = nil
			seenModels = make(map[string]struct{}, len(merged.Models))
			for _, m := range merged.Models {
				seenModels[m.ID] = struct{}{}
			}
			poolIndexByID = make(map[string]int, len(merged.Pools))
			for i, p := range merged.Pools {
				poolIndexByID[p.ID] = i
			}
			if idx < len(backendSpecs) {
				for _, s := range backendSpecs[idx] {
					key := NormalizeLocalPiModel(s.PiModel)
					if _, dup := seenSpecs[key]; !dup {
						seenSpecs[key] = struct{}{}
						specs = append(specs, s)
					}
				}
			}
			continue
		}
		for _, pool := range bs.Pools {
			if existingIdx, dup := poolIndexByID[pool.ID]; dup {
				mergePoolEntry(&merged.Pools[existingIdx], pool)
				continue
			}
			if len(merged.Pools) >= maxLocalModelsPools {
				continue
			}
			poolIndexByID[pool.ID] = len(merged.Pools)
			merged.Pools = append(merged.Pools, clonePool(pool))
		}
		for _, m := range bs.Models {
			if _, dup := seenModels[m.ID]; dup {
				continue
			}
			if len(merged.Models) < maxLocalModelsSnapshotModels {
				seenModels[m.ID] = struct{}{}
				merged.Models = append(merged.Models, m)
				continue
			}
			if evictIdx := findEvictableAbsentModelIndex(merged.Models); evictIdx >= 0 {
				delete(seenModels, merged.Models[evictIdx].ID)
				merged.Models[evictIdx] = m
				seenModels[m.ID] = struct{}{}
			}
		}
		if idx < len(backendSpecs) {
			for _, s := range backendSpecs[idx] {
				key := NormalizeLocalPiModel(s.PiModel)
				if _, dup := seenSpecs[key]; !dup {
					seenSpecs[key] = struct{}{}
					specs = append(specs, s)
				}
			}
		}
	}
	return merged, specs
}

func clonePool(pool wire.LocalModelPool) wire.LocalModelPool {
	copied := pool
	if pool.GpuIndex != nil {
		v := *pool.GpuIndex
		copied.GpuIndex = &v
	}
	if pool.Holders != nil {
		copied.Holders = slices.Clone(pool.Holders)
	}
	if pool.ExternalHolders != nil {
		copied.ExternalHolders = slices.Clone(pool.ExternalHolders)
	}
	return copied
}

func mergePoolEntry(dst *wire.LocalModelPool, incoming wire.LocalModelPool) {
	if dst == nil {
		return
	}
	if incoming.TotalBytes > dst.TotalBytes {
		dst.TotalBytes = min(incoming.TotalBytes, maxWireInteger)
	}
	seenHolders := make(map[string]struct{}, len(dst.Holders))
	for _, holder := range dst.Holders {
		seenHolders[holder.Kind+"\x00"+holder.ID] = struct{}{}
	}
	var addedBytes uint64
	for _, holder := range incoming.Holders {
		key := holder.Kind + "\x00" + holder.ID
		if _, dup := seenHolders[key]; dup {
			continue
		}
		seenHolders[key] = struct{}{}
		dst.Holders = append(dst.Holders, holder)
		if holder.Bytes > 0 {
			addedBytes = saturatingAddWireBytes(addedBytes, holder.Bytes)
		}
	}
	if addedBytes > 0 {
		dst.UsedBytes = saturatingAddWireBytes(dst.UsedBytes, addedBytes)
	} else if len(incoming.Holders) == 0 && incoming.UsedBytes > dst.UsedBytes {
		dst.UsedBytes = min(incoming.UsedBytes, maxWireInteger)
	}
}

func saturatingAddWireBytes(a, b uint64) uint64 {
	if a >= maxWireInteger || b >= maxWireInteger-a {
		return maxWireInteger
	}
	return a + b
}

func findEvictableAbsentModelIndex(models []wire.LocalModel) int {
	for i := len(models) - 1; i >= 0; i-- {
		if models[i].State == "absent" && !models[i].Recommended {
			return i
		}
	}
	for i := len(models) - 1; i >= 0; i-- {
		if models[i].State == "absent" {
			return i
		}
	}
	return -1
}

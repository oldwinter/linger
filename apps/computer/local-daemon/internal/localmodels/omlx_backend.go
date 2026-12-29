package localmodels

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/http/httptrace"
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
	"sync/atomic"
	"syscall"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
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

	omlxBasePathEnvKey               = "OMLX_BASE_PATH"
	omlx24GiBThresholdBytes          = uint64(26) << 30
	omlx48GiBThresholdBytes          = uint64(48) << 30
	omlx24GiBHeavyModelBytes         = (uint64(7) << 30) / 2 // 3.5 GiB
	omlxMaxPinnedAuxModelBytes       = uint64(2) << 30       // 2 GiB
	omlx24GiBNativeContextClampAbove = uint64(65536)
	omlx24GiBHeavyClampedContext     = uint64(32768)
	omlx24GiBSmallClampedContext     = uint64(65536)
	defaultOMLXContextTokens         = uint64(32768)
	defaultOMLXProbeTimeout          = 5 * time.Second
	defaultOMLXLoadTimeout           = 2 * time.Minute
	defaultOMLXReadyTimeout          = 45 * time.Second
	defaultOMLXReadyPollInterval     = 100 * time.Millisecond
	defaultOMLXAsyncLoadTimeout      = 5 * time.Minute
	defaultOMLXSettingsTimeout       = 2 * time.Second
	defaultOMLXAuxPinSnapshotBudget  = time.Second
	omlxAuxPinMaxAttempts            = 3
	omlxAuxPinBaseBackoff            = 2 * time.Second
	omlxAuxPinMaxBackoff             = 30 * time.Second
	defaultOMLXAbortTimeout          = 2 * time.Second
	defaultOMLXUnloadPollInterval    = 150 * time.Millisecond
	defaultOMLXUnloadDrainTimeout    = 8 * time.Second
	defaultOMLXLoadPollInterval      = 250 * time.Millisecond
	maxOMLXLoadPollInterval          = 2 * time.Second
	maxOMLXModelsBodyBytes           = 1 << 20
)

var (
	omlxModelIDSanitizer  = regexp.MustCompile(`[^A-Za-z0-9._:-]+`)
	omlxParamCountPattern = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(\d+(?:\.\d+)?)b(?:$|[^a-z0-9])`)
)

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

// BackendAuthBindingProvider is an optional interface implemented by pluggable
// backends that can also report the cleaned API key file path bound to the
// resolved loopback probe credential.
type BackendAuthBindingProvider interface {
	LookupProbeAuthWithBinding(model wire.LocalModel, baseURL string) (requestModel, apiKey, keyPath string, ok bool)
}

// IdleUnloadableBackend is an optional interface implemented by pluggable
// backends that support unloading idle model weights from RAM while keeping
// engine-managed caches (such as oMLX paged SSD KV blocks) intact on disk.
type IdleUnloadableBackend interface {
	HandlesModel(model wire.LocalModel) bool
	UnloadModel(ctx context.Context, modelID string) error
}

// LoadableBackend is an optional interface implemented by pluggable backends
// that support loading a downloaded/standby model into memory on demand.
type LoadableBackend interface {
	HandlesModel(model wire.LocalModel) bool
	LoadModel(ctx context.Context, modelID string) error
}

// PinnedModelBackend is an optional interface implemented by pluggable backends
// that track engine-level pinned models exempt from automatic idle unloading.
type PinnedModelBackend interface {
	IsModelPinned(modelID string) bool
}

// AuxiliaryPinnedModelBackend is an optional interface implemented by pluggable
// backends that resolve pin state in the auxiliary (embedding, reranker,
// decision) namespace without falling through to colliding chat wire IDs.
type AuxiliaryPinnedModelBackend interface {
	IsAuxiliaryModelPinned(modelID string) bool
}

// AuxiliaryUnloadableBackend is an optional interface implemented by pluggable
// backends that unload an auxiliary model in the auxiliary role namespace
// without resolving colliding identifiers to a chat model.
type AuxiliaryUnloadableBackend interface {
	UnloadAuxiliaryModel(ctx context.Context, modelID string) error
}

// AuxiliaryLoadableBackend is an optional interface implemented by pluggable
// backends that load an auxiliary model in the auxiliary role namespace
// without resolving colliding identifiers to a chat model.
type AuxiliaryLoadableBackend interface {
	LoadAuxiliaryModel(ctx context.Context, modelID string) error
}

type omlxTargetRole uint8

const (
	omlxTargetRoleAny omlxTargetRole = iota
	omlxTargetRoleChat
	omlxTargetRoleAux
)

// OMLXEmbeddingModel describes one local embedding model discovered on an
// oMLX instance so the Unified Gateway can expose it on /v1/models and serve
// /v1/embeddings without altering the chat-only wire LocalModelsSnapshot.
type OMLXEmbeddingModel struct {
	ID              string
	ServedModel     string
	BaseURL         string
	APIKey          string
	State           string
	SizeBytes       uint64
	VRAMBytes       uint64
	ModelType       string
	ConfigModelType string
	Modalities      []string
	Capabilities    []string
	Dimensions      int
	ContextLength   uint64
}

// OMLXRuntimeDescriptor is the v1 runtime descriptor atomically persisted at
// <stateDir>/local-models/omlx-runtime.json (0600) so sibling local services
// (such as node-services retrieval/decision routing) share the active loopback
// oMLX instance and discovered model IDs without spawning a duplicate engine.
type OMLXRuntimeDescriptor struct {
	Version        int    `json:"version"`
	BaseURL        string `json:"base_url"`
	APIKey         string `json:"api_key"`
	APIKeyFile     string `json:"api_key_file"`
	ChatModel      string `json:"chat_model"`
	EmbeddingModel string `json:"embedding_model"`
	RerankModel    string `json:"rerank_model"`
	DecisionModel  string `json:"decision_model"`
	UpdatedAt      string `json:"updated_at"`
}

func (d OMLXRuntimeDescriptor) sameContent(other OMLXRuntimeDescriptor) bool {
	return d.Version == other.Version &&
		d.BaseURL == other.BaseURL &&
		d.APIKey == other.APIKey &&
		d.APIKeyFile == other.APIKeyFile &&
		d.ChatModel == other.ChatModel &&
		d.EmbeddingModel == other.EmbeddingModel &&
		d.RerankModel == other.RerankModel &&
		d.DecisionModel == other.DecisionModel
}

type omlxHTTPStatusError struct {
	op         string
	statusCode int
	body       []byte
}

func (e *omlxHTTPStatusError) Error() string {
	if e != nil && e.IsMetalOOM() {
		return fmt.Sprintf("omlx %s rejected with HTTP 503 (%s: Apple Silicon Metal memory pressure)", e.op, OMLXFailureCodeMetalOOM)
	}
	return fmt.Sprintf("omlx %s returned HTTP %d", e.op, e.statusCode)
}

// StatusCode returns the upstream HTTP status code recorded on the error.
func (e *omlxHTTPStatusError) StatusCode() int {
	if e == nil {
		return 0
	}
	return e.statusCode
}

// Op returns the logical oMLX operation that failed.
func (e *omlxHTTPStatusError) Op() string {
	if e == nil {
		return ""
	}
	return e.op
}

// IsMetalOOM reports whether this HTTP status error represents a verified oMLX
// inference HTTP 503 Metal memory-pressure / OOM rejection rather than a
// generic service-unavailable response or server crash.
func (e *omlxHTTPStatusError) IsMetalOOM() bool {
	if e == nil || e.statusCode != http.StatusServiceUnavailable {
		return false
	}
	return ClassifyOMLXHTTPStatus(e.statusCode, e.body, e.op).IsMetalOOM
}

func isOMLXIgnorableSettingsStatus(err error) bool {
	var statusErr *omlxHTTPStatusError
	if !errors.As(err, &statusErr) {
		return false
	}
	switch statusErr.statusCode {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity:
		return true
	default:
		return false
	}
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
	BinaryPath string
	BasePath   string
	ModelDir   string
	Host       string
	Port       int
	BaseURL    string
	APIKey     string
	APIKeyFile string
	// AllowAdminWrite explicitly authorizes controlled local loopback admin
	// mutations (such as hot/SSD cache clear) for a non-managed loopback
	// instance. External attached engines leave this false so they stay
	// strictly read-only.
	AllowAdminWrite         bool
	NoHFCache               bool
	TotalMemoryBytes        uint64
	MaxContextTokens        uint64
	RuntimeDescriptorPath   string
	MemoryGuardMode         string
	MemoryGuardGB           int
	MaxConcurrentRequests   int
	HotCacheMaxSize         string
	PagedSSDCacheMaxSize    string
	GracefulShutdownTimeout time.Duration
	StallTimeout            time.Duration
	RequestTimeout          time.Duration
	// ReadyTimeout bounds managed process cold-boot readiness polling (including
	// each health probe inside the readiness wait). Values <= 0 default to 45s.
	ReadyTimeout time.Duration
	// AsyncLoadTimeout bounds background HTTP 202 async load settlement tracking
	// before settling waiters with ErrOMLXAsyncLoadTimeout and marking the model's
	// server state unconfirmed for the current process generation. Values <= 0
	// default to max(RequestTimeout, 5m).
	AsyncLoadTimeout   time.Duration
	UnloadPollInterval time.Duration
	UnloadDrainTimeout time.Duration
	HTTPClient         *http.Client
	Now                func() time.Time
	HostCPUBrandString string
	ExtraArgs          []string
}

var blockedOMLXLongFlags = []string{
	"--mcp-config",
	"--host",
	"--bind",
	"--listen",
	"--port",
	"--base-path",
	"--api-key",
	"--auth",
	"--headless",
	"--no-headless",
	"--no-hf-cache",
	"--model",
	"--model-dir",
	"--model-path",
	"--memory-guard",
	"--memory-guard-gb",
	"--max-concurrent-requests",
	"--hot-cache-max-size",
	"--paged-ssd-cache-max-size",
}

var blockedOMLXShortFlags = []string{"-H", "-p", "-b", "-m"}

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
	if err := ValidateExtraCLIArgs(c.ExtraArgs, blockedOMLXLongFlags, blockedOMLXShortFlags); err != nil {
		if strings.Contains(err.Error(), "--mcp-config") {
			return errors.New("omlx server-side --mcp-config is forbidden; MCP tools are managed solely by Pi Harness")
		}
		return fmt.Errorf("omlx %w", err)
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

func (c OMLXConfig) resolvedAPIKey() string {
	apiKey := strings.TrimSpace(c.APIKey)
	if apiKey == "" && strings.TrimSpace(c.APIKeyFile) != "" {
		if resolved := readLocalAPIKey(c.APIKeyFile); resolved != defaultDirectAPIKey {
			apiKey = resolved
		}
	}
	return apiKey
}

// ServeArgs builds the headless oMLX CLI invocation enforcing loopback binding,
// isolated --base-path (CD-11), authenticated --api-key for /admin/api/* (CD-01),
// optional --no-hf-cache isolation, adaptive 24 GB memory guards, concurrency
// caps, and bounded SSD KV caching.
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
	// Pass --base-path explicitly in addition to OMLX_BASE_PATH env so wrapper
	// scripts such as ~/.omlx/bin/omlx cannot silently redirect state into the
	// user's standalone oMLX installation (CD-11).
	if basePath := strings.TrimSpace(c.BasePath); basePath != "" {
		args = append(args, "--base-path", filepath.Clean(basePath))
	}
	if modelDir := strings.TrimSpace(c.ModelDir); modelDir != "" {
		args = append(args, "--model-dir", filepath.Clean(modelDir))
	}
	// CD-01: oMLX v0.8.5 rejects every /admin/api/* call with HTTP 401 unless
	// started with an explicit --api-key.
	if apiKey := c.resolvedAPIKey(); apiKey != "" {
		args = append(args, "--api-key", apiKey)
	}
	if c.NoHFCache {
		args = append(args, "--no-hf-cache")
	}
	// Note: In oMLX v0.8.5, supplying --memory-guard-gb 15 overrides
	// --memory-guard safe into tier=custom (ceiling=15GB, soft=13.5GB,
	// hard=14.5GB). On live 24 GiB Macs with busy compressed RAM (~6.5 GiB
	// active + ~6.4 GiB compressed), passing --memory-guard safe ALONE causes
	// oMLX to compute final_ceiling ~969 MB and reject loads with HTTP 507, so
	// keeping --memory-guard-gb 15 is required for deterministic loading on
	// <= 24 GiB hosts.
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

// ErrOMLXAsyncLoadTimeout indicates that an accepted oMLX HTTP 202 async load
// did not reach a confirmed terminal state before its tracking deadline.
var ErrOMLXAsyncLoadTimeout = fmt.Errorf("omlx async load tracking timed out: %w", context.DeadlineExceeded)

// ErrOMLXAsyncLoadUnconfirmed indicates that a prior oMLX HTTP 202 async load
// timed out without confirmed server settlement, so unloading cannot safely
// report idle until the server confirms terminal state or the process restarts.
var ErrOMLXAsyncLoadUnconfirmed = errors.New("omlx async load timed out unconfirmed: queued load may still commit")

var (
	errOMLXDeliberateStop    = errors.New("omlx process deliberately stopped")
	errOMLXGenerationChanged = errors.New("omlx process generation changed")
	errOMLXStatusUnsupported = errors.New("omlx status endpoint unsupported")
	errOMLXProcessExited     = errors.New("omlx process exited")
	errOMLXBackendClosed     = errors.New("omlx backend closed")
)

// asyncBindingCtxKey carries the caller's binding slot in LoadModel ctx.
type asyncBindingCtxKey struct{}

// asyncLoadBindingSlot receives the immutable (generation, exited, done)
// operation handle captured at admission, written by the LoadModel call
// itself before it returns — later replacements can never overwrite it.
type asyncLoadBindingSlot struct {
	gen    uint64
	exited chan struct{}
	done   chan struct{}
}

func asyncBindingSlotFromCtx(ctx context.Context) *asyncLoadBindingSlot {
	if ctx == nil {
		return nil
	}
	if slot, ok := ctx.Value(asyncBindingCtxKey{}).(*asyncLoadBindingSlot); ok {
		return slot
	}
	return nil
}

// omlxAsyncLoadOp tracks one admitted async load operation. gen, exited,
// genChanged, genCtx, done, and reported are initialized together at admission
// under b.mu (never rebound at accept time): done closes when active tracking
// finishes (confirmed terminal settlement, synchronous resolution, process or
// generation termination, backend Close, or AsyncLoadTimeout expiry), while
// reported closes earlier when the caller-visible result (loaded / unsupported
// / timeout / failed) is published. An unsupported result retains active
// admission until a terminal signal, process/generation termination, backend
// Close, or AsyncLoadTimeout expiry. When AsyncLoadTimeout expires without
// confirmed termination, active tracking stops and the model is recorded in
// unconfirmedAsyncTimeouts for its processGeneration so UnloadModel never
// treats an unconfirmed timeout as confirmed server termination.
type omlxAsyncLoadOp struct {
	served     string
	role       omlxTargetRole
	baseURL    string
	done       chan struct{}
	reported   chan struct{}
	gen        uint64
	exited     chan struct{}
	genChanged chan struct{}
	genCtx     context.Context
	// loaded/unsupported/err are the published caller-visible result,
	// guarded by b.mu and written before reported closes (first wins).
	loaded                bool
	unsupported           bool
	err                   error
	reportedSet           bool   // guarded by b.mu
	settledLoaded         bool   // guarded by b.mu; confirmed terminal load even after an earlier error/unsupported report
	ownershipDone         bool   // guarded by b.mu; done closed exactly once
	possiblyDispatched    bool   // guarded by b.mu; set only right before an actual load POST is dispatched
	externalStopMarkerSeq uint64 // guarded by b.mu; seq recorded if external Stop marked this op unconfirmed
}

type omlxInflightCancel struct {
	gen    uint64
	cancel context.CancelFunc
}

type managedRequestCancelGuardKey struct{}

func withManagedRequestCancelGuard(ctx context.Context) context.Context {
	return context.WithValue(ctx, managedRequestCancelGuardKey{}, ctx)
}

func managedRequestCancelGuard(ctx context.Context) context.Context {
	if ctx == nil {
		return nil
	}
	if guard, ok := ctx.Value(managedRequestCancelGuardKey{}).(context.Context); ok {
		return guard
	}
	return nil
}

func hardenManagedLifecycleHTTPClient(client *http.Client) *http.Client {
	if client == nil {
		return nil
	}
	tr, ok := client.Transport.(*http.Transport)
	if !ok || tr == nil {
		return client
	}
	// DisableKeepAlives prevents a stale request paused at httptrace.GetConn
	// from reusing an idle connection opened by a newer process generation on
	// the same loopback port. Wrapping DialContext checks the generation-bound
	// cancel guard even though net/http detaches dialCtx via context.WithoutCancel.
	tr.DisableKeepAlives = true
	baseDial := tr.DialContext
	if baseDial != nil {
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if guard := managedRequestCancelGuard(ctx); guard != nil {
				if err := guard.Err(); err != nil {
					return nil, err
				}
			}
			return baseDial(ctx, network, addr)
		}
	}
	return client
}

type omlxUnconfirmedAsyncTimeout struct {
	gen    uint64
	seq    uint64
	exited chan struct{}
}

type omlxCancelUnloadEndpointKey struct {
	endpoint string
	wireID   string
}

type omlxCancelUnloadGenKey struct {
	gen    uint64
	wireID string
}

type omlxCancelUnloadKey struct {
	gen      uint64
	wireID   string
	baseURL  string
	endpoint string
}

func (k omlxCancelUnloadKey) genKey() omlxCancelUnloadGenKey {
	return omlxCancelUnloadGenKey{gen: k.gen, wireID: k.wireID}
}

func (k omlxCancelUnloadKey) endpointKey() omlxCancelUnloadEndpointKey {
	return omlxCancelUnloadEndpointKey{endpoint: k.endpoint, wireID: k.wireID}
}

type omlxCancelUnloadState struct {
	gen         uint64
	wireID      string
	endpoint    string
	exited      chan struct{}
	inflight    int
	unconfirmed bool
}

type omlxAsyncPollKey struct {
	endpoint string
	wireID   string
}

type omlxAsyncPollOutcome struct {
	loaded           bool
	found            bool
	unsupported      bool
	legacyState      legacyStateKind
	unconfirmedState omlxUnconfirmedLoadProbeState
}

type omlxModelPollKind int

const (
	omlxModelPollTracker omlxModelPollKind = iota
	omlxModelPollReconcile
	omlxModelPollUnloadDrain
)

type omlxModelPollRequest struct {
	kind           omlxModelPollKind
	served         string
	role           omlxTargetRole
	wireID         string
	gen            uint64
	exited         chan struct{}
	op             *omlxAsyncLoadOp
	unconfirmedSeq uint64
	cancelSeq      uint64
	drainToken     uint64
	timeout        time.Duration
}

// omlxInflightAsyncPoll represents the single shared status poll worker
// allowed in flight per (endpoint, wireID) across tracker lifecycles,
// synchronous unconfirmed reconciliation, and unload draining so repeated
// expiries or retries against a non-cooperative RoundTripper never
// accumulate blocked status GET goroutines.
type omlxInflightAsyncPoll struct {
	key            omlxAsyncPollKey
	kind           omlxModelPollKind
	served         string
	role           omlxTargetRole
	gen            uint64
	op             *omlxAsyncLoadOp
	unconfirmedSeq uint64
	cancelSeq      uint64
	drainToken     uint64
	done           chan struct{}
	outcome        omlxAsyncPollOutcome
	cancel         func()
	waiters        int
	cancelled      bool
}

func (p *omlxInflightAsyncPoll) matchesRequest(req omlxModelPollRequest) bool {
	if p == nil || p.kind != req.kind || p.served != req.served || p.role != req.role {
		return false
	}
	switch req.kind {
	case omlxModelPollTracker:
		return p.op != nil && p.op == req.op
	case omlxModelPollReconcile:
		return p.unconfirmedSeq == req.unconfirmedSeq && p.cancelSeq == req.cancelSeq
	case omlxModelPollUnloadDrain:
		return req.drainToken != 0 && p.drainToken == req.drainToken
	default:
		return false
	}
}

// omlxInflightHealthProbe represents the single shared health probe goroutine
// allowed in flight per OMLXBackend so repeated readiness waits or cancelled
// loads against a non-cooperative RoundTripper never accumulate blocked probes.
type omlxInflightHealthProbe struct {
	gen       uint64
	done      chan struct{}
	healthy   bool
	cancel    context.CancelFunc
	waiters   int
	cancelled bool
}

// OMLXBackend implements LocalModelBackend for a headless or loopback-attached
// oMLX inference server without depending on the external localmodels kit.
type OMLXBackend struct {
	cfg        OMLXConfig
	baseURL    string
	apiKey     string
	client     *http.Client
	loadClient *http.Client
	telemetry  *OMLXTelemetryClient
	now        func() time.Time

	mu                    sync.Mutex
	cmd                   *exec.Cmd
	exited                chan struct{}
	running               bool
	servedModels          map[string]string
	chatWireModels        map[string]string
	currentChatServedIDs  map[string]bool
	auxServedModels       map[string]bool
	currentAuxServedIDs   map[string]bool
	auxPinAliases         map[string]string
	auxUniqueWireModels   map[string]string
	modelAliases          map[string]string
	configModelTypes      map[string]string
	bench                 *omlxBenchCoordinator
	pinnedModels          map[string]bool
	auxPinStates          map[string]*omlxAuxPinState
	auxPinGeneration      uint64
	auxPinSeq             uint64
	attemptedA8Models     map[string]bool
	tunedA8Models         map[string]bool
	anePrefillModels      map[string]bool
	hostBrandFn           func() string
	lastDescriptor        OMLXRuntimeDescriptor
	hasDescriptor         bool
	embeddingModels       []OMLXEmbeddingModel
	lastWrittenDescriptor OMLXRuntimeDescriptor
	hasWrittenDescriptor  bool
	// Managed-process exit tracking: deliberateStop is set by Stop (tuning,
	// rollback, shutdown); unexpectedExit is set by the wait goroutine when
	// the supervised process exits on its own. Only the latter may produce
	// a crash row / process recovery. lastLoaded caches the last healthy
	// snapshot's loaded models so an unexpected exit can report them failed.
	deliberateStop bool
	unexpectedExit bool
	// consecutiveUnhealthy counts consecutive failed health reads while
	// managed+running; >= 3 distinguishes persistent 503 failure from an
	// isolated probe blip. restartMu serializes managed process restart
	// and readiness across all models (single shared barrier).
	consecutiveUnhealthy int
	restartMu            sync.Mutex
	// processGeneration increments on every spawn and every deliberate
	// Stop intent, so readiness waiters can atomically recheck whether
	// the process they are waiting on is still the current deliberate one.
	processGeneration uint64
	// externalStopGen is the generation recorded by the last external
	// Stop(); recoveryStopGen is the generation transition owned by the
	// recovery path's private stop. They let spawn checks tell an
	// external deliberate stop apart from recovery's own internal stop.
	externalStopGen uint64
	recoveryStopGen uint64
	// inflightCancels tracks generation-scoped cancellable contexts of in-flight
	// managed HTTP lifecycle requests so Stop(), stopForRecovery(), and
	// unexpected process exits cancel them immediately.
	inflightCancels map[uint64]omlxInflightCancel
	nextInflightID  uint64
	// asyncLoads tracks accepted HTTP 202 load operations per wire model
	// ID until confirmed terminal settlement, process/generation exit, or
	// AsyncLoadTimeout expiry. Active tracking outlives the LoadModel
	// caller's context.
	asyncLoads          map[string]*omlxAsyncLoadOp
	activeAsyncTrackers atomic.Int32
	// unconfirmedAsyncTimeouts records models whose HTTP 202 async load
	// tracker expired without confirmed server termination, scoped to the
	// processGeneration (and child exit channel) that accepted the load and
	// tagged with a monotonic sequence number so older probes cannot clear a
	// newer marker. Managed markers clear on child exit or new managed spawn;
	// external (unmanaged) markers persist across Stop until a live probe
	// started after the marker confirms terminal loaded/failed state.
	unconfirmedAsyncTimeoutSeq uint64
	unconfirmedAsyncTimeouts   map[string]omlxUnconfirmedAsyncTimeout
	// unconfirmedModelSeqs retains the latest monotonic sequence assigned to
	// each model key so UnloadModel rejects races where a new unconfirmed
	// marker appeared and vanished while an unload was in flight.
	unconfirmedModelSeqs map[string]uint64
	// cancelUnloads tracks unsettled post-return cancellation unload POSTs
	// issued on dual-unsupported async loads so a lost-response, HTTP 202,
	// or non-terminal cancel-unload can never outlive the unconfirmed marker
	// and tear down a subsequent same-model load retry. inflightCancelUnloads
	// tracks every currently executing cancel-unload transport call keyed by
	// (canonicalEndpoint, wireID) across process generations — including
	// managed same-port restarts — and atomically hands off any unsettled
	// return into cancelUnloads for the live generation serving that endpoint
	// before decrementing.
	cancelUnloads         map[omlxCancelUnloadGenKey]*omlxCancelUnloadState
	inflightCancelUnloads map[omlxCancelUnloadEndpointKey]int
	cancelUnloadSeq       uint64
	cancelModelSeqs       map[string]uint64
	// inflightAsyncPolls caps in-flight per-model status poll workers at 1
	// per (canonicalEndpoint, wireID) across async load trackers, synchronous
	// unconfirmed reconciliation, and async unload draining so repeated
	// expiries or retries under an uncooperative RoundTripper never accumulate
	// blocked GET goroutines.
	inflightAsyncPolls map[omlxAsyncPollKey]*omlxInflightAsyncPoll
	// inflightHealthProbes caps outstanding bounded health probes at 1 per
	// processGeneration so repeated readiness waits or cancelled loads against
	// a custom RoundTripper that ignores req.Context() cancellation never
	// accumulate blocked probes, while a freshly spawned generation is never
	// blocked behind a dead generation's stuck probe.
	inflightHealthProbes map[uint64]*omlxInflightHealthProbe
	// lastAsyncOps retains the most recently settled async operation per
	// wire model so corrective drain can bind to the ORIGINAL load's
	// (generation, exited) even after the tracker settles and unregisters.
	lastAsyncOps     map[string]*omlxAsyncLoadOp
	startEnv         map[string]string
	lastLoaded       []wire.LocalModel
	lastCrashIDs     []string
	lastAmbiguousIDs []string
	lastHost         *wire.LocalModelHost
	lastPools        []wire.LocalModelPool
	restartFence     func(reason string) (func(), error)
	// shutdownCh is the backend-lifetime cancellation signal: Close
	// closes it in ALL modes (managed and BaseURL-only attached), so
	// trackers and waiters stop polling/POSTing even when there is no
	// child process exit channel to observe.
	shutdownCh   chan struct{}
	shutdownOnce sync.Once
	genChangedCh chan struct{}
	// genCtx / genCancel scope background async-load tracker requests to
	// the current process generation and are cancelled immediately on
	// child exit, Stop, stopForRecovery, Start, or Close.
	genCtx            context.Context
	genCancel         context.CancelFunc
	readyPollInterval time.Duration
	loadPollInterval  time.Duration
	goosOverride      string
	goarchOverride    string
	// globalBaselineGuard captures the active pure global memory and KV cache
	// baseline (initialized from startup config and refreshed only from global
	// tuning patches) so per-model presets merge against the user's current
	// global policy without leaking model overrides into global defaults.
	globalBaselineGuard OMLXMemoryGuard
	// tuningMu serializes process-level restart/guard tuning transitions on
	// this shared backend (acquired strictly after any crash-restart fence and
	// before b.mu) so concurrent ActionLoad and immediate-PUT rollbacks never
	// race or interleave Stop/Start.
	tuningMu sync.Mutex
	// tuningEpoch advances atomically on every committed process-level tuning
	// or guard-override change so a failed preset transaction rolls back ONLY
	// if it still owns the backend's current tuning epoch.
	tuningEpoch uint64
	// tuningOwnerModel records the model ID that currently owns
	// activeModelGuardOverride (empty when pure global baseline is active).
	tuningOwnerModel string
	// activeModelGuardOverride records any per-model memory/KV override
	// currently overlaid onto the running oMLX process.
	activeModelGuardOverride *OMLXModelGuardOverride
	// modelContextMeta records each model's unclamped native context length
	// and sizing metadata observed from oMLX before applying context clamps.
	modelContextMeta map[string]omlxModelContextMeta
	// modelContextPresets stores active per-model context overrides so
	// co-loaded models on the same oMLX process never pollute each other.
	// modelContextPresetSeq / modelContextPresetGen version each per-model
	// context write/clear so failed transaction rollbacks compare-and-restore
	// without overwriting a subsequent unload or fresh load.
	modelContextPresets   map[string]uint64
	modelContextPresetSeq uint64
	modelContextPresetGen map[string]uint64
}

// OMLXModelGuardOverride captures process-level memory/KV limits overlaid by a
// model preset independently from the backend's global tuning baseline.
type OMLXModelGuardOverride struct {
	MemoryGuardGB        *int
	HotCacheMaxSize      string
	PagedSSDCacheMaxSize string
}

func (o *OMLXModelGuardOverride) isEmpty() bool {
	return o == nil ||
		(o.MemoryGuardGB == nil &&
			strings.TrimSpace(o.HotCacheMaxSize) == "" &&
			strings.TrimSpace(o.PagedSSDCacheMaxSize) == "")
}

func cloneOMLXModelGuardOverride(in *OMLXModelGuardOverride) *OMLXModelGuardOverride {
	if in.isEmpty() {
		return nil
	}
	out := &OMLXModelGuardOverride{
		HotCacheMaxSize:      strings.TrimSpace(in.HotCacheMaxSize),
		PagedSSDCacheMaxSize: strings.TrimSpace(in.PagedSSDCacheMaxSize),
	}
	if in.MemoryGuardGB != nil {
		v := *in.MemoryGuardGB
		out.MemoryGuardGB = &v
	}
	return out
}

func buildOMLXModelGuardOverride(preset *ModelPreset) *OMLXModelGuardOverride {
	if preset == nil {
		return nil
	}
	var out OMLXModelGuardOverride
	if preset.MemoryGuardGB != nil && *preset.MemoryGuardGB > 0 {
		v := *preset.MemoryGuardGB
		out.MemoryGuardGB = &v
	}
	if hot := strings.TrimSpace(preset.HotCacheMaxSize); hot != "" {
		out.HotCacheMaxSize = hot
	}
	if ssd := strings.TrimSpace(preset.PagedSSDCacheMaxSize); ssd != "" {
		out.PagedSSDCacheMaxSize = ssd
	}
	if out.isEmpty() {
		return nil
	}
	return &out
}

func omlxModelGuardOverrideEqual(a, b *OMLXModelGuardOverride) bool {
	if a.isEmpty() && b.isEmpty() {
		return true
	}
	if a.isEmpty() || b.isEmpty() {
		return false
	}
	if (a.MemoryGuardGB == nil) != (b.MemoryGuardGB == nil) {
		return false
	}
	if a.MemoryGuardGB != nil && *a.MemoryGuardGB != *b.MemoryGuardGB {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(a.HotCacheMaxSize), strings.TrimSpace(b.HotCacheMaxSize)) &&
		strings.EqualFold(strings.TrimSpace(a.PagedSSDCacheMaxSize), strings.TrimSpace(b.PagedSSDCacheMaxSize))
}

// TuningEpoch returns the backend's current monotonic process-tuning epoch.
func (b *OMLXBackend) TuningEpoch() uint64 {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.tuningEpoch
}

// TuningOwnerModel returns the model ID that currently owns the backend's
// active per-model memory/KV override, or empty when pure global defaults hold.
func (b *OMLXBackend) TuningOwnerModel() string {
	if b == nil {
		return ""
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.tuningOwnerModel
}

// SnapshotModelGuardOverride returns a copy of the currently active per-model
// memory/KV override overlaid on the oMLX process, or nil when none is active.
func (b *OMLXBackend) SnapshotModelGuardOverride() *OMLXModelGuardOverride {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return cloneOMLXModelGuardOverride(b.activeModelGuardOverride)
}

type omlxModelContextMeta struct {
	nativeContextTokens uint64
	memoryBytes         uint64
	servedID            string
	parameters          string
}

// NewOMLXBackend constructs an OMLXBackend validated for direct loopback use.
func NewOMLXBackend(cfg OMLXConfig) (*OMLXBackend, error) {
	baseURL, err := cfg.EffectiveBaseURL()
	if err != nil {
		return nil, err
	}
	apiKey := cfg.resolvedAPIKey()
	timeout := cfg.RequestTimeout
	if timeout <= 0 {
		timeout = defaultOMLXProbeTimeout
	}
	httpClient := hardenManagedLifecycleHTTPClient(wrapDirectLoopbackHTTPClient(cfg.HTTPClient, timeout))
	loadClient := hardenManagedLifecycleHTTPClient(wrapDirectLoopbackHTTPClient(cfg.HTTPClient, max(timeout, defaultOMLXLoadTimeout)))
	nowFunc := cfg.Now
	if nowFunc == nil {
		nowFunc = time.Now
	}
	hostBrandFn := detectHostCPUBrandString
	if trimmedBrand := strings.TrimSpace(cfg.HostCPUBrandString); trimmedBrand != "" {
		hostBrandFn = func() string { return trimmedBrand }
	}
	telemetryClient, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		// Pass the published OpenAI endpoint URL (root + "/v1") so
		// NewOMLXTelemetryClient's single "/v1" trim preserves mounts whose
		// own path ends in "/v1" (such as "/custom/v1").
		BaseURL:      omlxPublishedOpenAIBaseURL(baseURL),
		APIKey:       apiKey,
		HTTPClient:   httpClient,
		Timeout:      min(timeout, defaultOMLXTelemetryTimeout),
		StallTimeout: cfg.StallTimeout,
		Now:          nowFunc,
	})
	if err != nil {
		return nil, err
	}
	genCtx, genCancel := context.WithCancel(context.Background())
	return &OMLXBackend{
		cfg:                   cfg,
		baseURL:               baseURL,
		apiKey:                apiKey,
		client:                httpClient,
		loadClient:            loadClient,
		telemetry:             telemetryClient,
		now:                   nowFunc,
		hostBrandFn:           hostBrandFn,
		servedModels:          make(map[string]string),
		chatWireModels:        make(map[string]string),
		auxServedModels:       make(map[string]bool),
		currentAuxServedIDs:   make(map[string]bool),
		auxPinAliases:         make(map[string]string),
		auxUniqueWireModels:   make(map[string]string),
		shutdownCh:            make(chan struct{}),
		genChangedCh:          make(chan struct{}),
		genCtx:                genCtx,
		genCancel:             genCancel,
		configModelTypes:      make(map[string]string),
		pinnedModels:          make(map[string]bool),
		auxPinStates:          make(map[string]*omlxAuxPinState),
		attemptedA8Models:     make(map[string]bool),
		tunedA8Models:         make(map[string]bool),
		anePrefillModels:      make(map[string]bool),
		globalBaselineGuard:   cfg.EffectiveMemoryGuard(),
		modelContextMeta:      make(map[string]omlxModelContextMeta),
		modelContextPresets:   make(map[string]uint64),
		modelContextPresetGen: make(map[string]uint64),
	}, nil
}

// DefaultMemoryGuard returns the current effective global memory and KV cache
// guard baseline (startup defaults or the latest global tuning API update).
func (b *OMLXBackend) DefaultMemoryGuard() OMLXMemoryGuard {
	if b == nil {
		return AdaptiveOMLXMemoryGuard(0)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.globalBaselineGuard
}

// DefaultMaxContextTokens returns the current global context-token ceiling
// (0 means automatic host-memory protection applies).
func (b *OMLXBackend) DefaultMaxContextTokens() uint64 {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.cfg.MaxContextTokens
}

// NativeContextTokens returns the last observed unclamped native context
// length for modelID before applying any context ceiling.
func (b *OMLXBackend) NativeContextTokens(modelID string) uint64 {
	if b == nil {
		return 0
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return 0
	}
	served := b.resolveServedModelID(trimmed)
	wireID := normalizeOMLXWireModelID(trimmed)
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, key := range []string{trimmed, wireID, served} {
		if key == "" {
			continue
		}
		if meta, ok := b.modelContextMeta[key]; ok && meta.nativeContextTokens > 0 {
			return meta.nativeContextTokens
		}
	}
	return 0
}

// DefaultContextTokens returns the real automatic safe default context window
// for modelID under the host's memory protection and current global
// MaxContextTokens policy, without applying per-model context presets.
func (b *OMLXBackend) DefaultContextTokens(modelID string, row *wire.LocalModel) uint64 {
	if b == nil {
		return defaultOMLXContextTokens
	}
	trimmed := strings.TrimSpace(modelID)
	served := b.resolveServedModelID(trimmed)
	wireID := normalizeOMLXWireModelID(trimmed)
	b.mu.Lock()
	cfg := b.cfg
	var (
		meta    omlxModelContextMeta
		hasMeta bool
	)
	for _, key := range []string{trimmed, wireID, served} {
		if key == "" {
			continue
		}
		if found, ok := b.modelContextMeta[key]; ok {
			meta = found
			hasMeta = true
			break
		}
	}
	b.mu.Unlock()

	native := meta.nativeContextTokens
	memBytes := meta.memoryBytes
	servedID := meta.servedID
	params := meta.parameters
	if !hasMeta && row != nil {
		if row.ContextTokens > 0 {
			native = row.ContextTokens
		}
	}
	if row != nil {
		if memBytes == 0 && row.MemoryBytes > 0 {
			memBytes = row.MemoryBytes
		}
		if params == "" {
			params = row.Parameters
		}
	}
	if servedID == "" {
		servedID = served
	}
	if servedID == "" {
		servedID = trimmed
	}
	if native == 0 {
		native = defaultOMLXContextTokens
	}
	return clampOMLXContextTokens(native, cfg.TotalMemoryBytes, memBytes, servedID, params, cfg.MaxContextTokens)
}

const maxOMLXContextPresetGenEntries = 1024

func (b *OMLXBackend) setModelContextPresetLocked(modelID string, tokens uint64, retainZeroToken bool) uint64 {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return 0
	}
	wireID := normalizeOMLXWireModelID(trimmed)
	served := ""
	if s, ok := b.servedModels[trimmed]; ok {
		served = strings.TrimSpace(s)
	} else if wireID != "" {
		if s, ok := b.servedModels[wireID]; ok {
			served = strings.TrimSpace(s)
		}
	}
	if tokens == 0 {
		delete(b.modelContextPresets, trimmed)
		if wireID != "" {
			delete(b.modelContextPresets, wireID)
		}
		if served != "" {
			delete(b.modelContextPresets, served)
		}
		b.modelContextPresetSeq++
		if !retainZeroToken {
			delete(b.modelContextPresetGen, trimmed)
			if wireID != "" {
				delete(b.modelContextPresetGen, wireID)
			}
			if served != "" {
				delete(b.modelContextPresetGen, served)
			}
			return 0
		}
		if b.modelContextPresetGen == nil {
			b.modelContextPresetGen = make(map[string]uint64)
		}
		gen := b.modelContextPresetSeq
		b.modelContextPresetGen[trimmed] = gen
		if wireID != "" {
			b.modelContextPresetGen[wireID] = gen
		}
		if served != "" {
			b.modelContextPresetGen[served] = gen
		}
		b.pruneZeroContextPresetGenLocked()
		return gen
	}
	if b.modelContextPresets == nil {
		b.modelContextPresets = make(map[string]uint64)
	}
	if b.modelContextPresetGen == nil {
		b.modelContextPresetGen = make(map[string]uint64)
	}
	b.modelContextPresetSeq++
	gen := b.modelContextPresetSeq
	b.modelContextPresets[trimmed] = tokens
	b.modelContextPresetGen[trimmed] = gen
	if wireID != "" {
		b.modelContextPresets[wireID] = tokens
		b.modelContextPresetGen[wireID] = gen
	}
	if served != "" {
		b.modelContextPresets[served] = tokens
		b.modelContextPresetGen[served] = gen
	}
	return gen
}

func (b *OMLXBackend) pruneZeroContextPresetGenLocked() {
	if len(b.modelContextPresetGen) <= maxOMLXContextPresetGenEntries {
		return
	}
	for k := range b.modelContextPresetGen {
		if _, active := b.modelContextPresets[k]; !active {
			delete(b.modelContextPresetGen, k)
		}
	}
}

// SetModelContextPreset sets or clears (when tokens == 0) the per-model
// context ceiling for modelID without affecting sibling models or the global
// MaxContextTokens ceiling.
func (b *OMLXBackend) SetModelContextPreset(modelID string, tokens uint64) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.setModelContextPresetLocked(modelID, tokens, false)
	b.mu.Unlock()
}

// SetModelContextPresetWithToken sets or clears (when tokens == 0) the
// per-model context ceiling for modelID and returns a monotonic generation
// token that can later be verified via RestoreModelContextPresetIfGen.
func (b *OMLXBackend) SetModelContextPresetWithToken(modelID string, tokens uint64) uint64 {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	gen := b.setModelContextPresetLocked(modelID, tokens, true)
	b.mu.Unlock()
	return gen
}

// RestoreModelContextPresetIfGen restores modelID's per-model context ceiling
// to tokens ONLY if modelID's current context generation still matches
// expectedGen inside b.mu. A subsequent unload or fresh load invalidates
// expectedGen and prevents stale transaction rollbacks from clobbering it.
func (b *OMLXBackend) RestoreModelContextPresetIfGen(modelID string, expectedGen uint64, tokens uint64) bool {
	if b == nil || expectedGen == 0 {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	wireID := normalizeOMLXWireModelID(trimmed)
	b.mu.Lock()
	defer b.mu.Unlock()
	served := ""
	if s, ok := b.servedModels[trimmed]; ok {
		served = strings.TrimSpace(s)
	} else if wireID != "" {
		if s, ok := b.servedModels[wireID]; ok {
			served = strings.TrimSpace(s)
		}
	}
	matched := b.modelContextPresetGen[trimmed] == expectedGen
	if !matched && wireID != "" && b.modelContextPresetGen[wireID] == expectedGen {
		matched = true
	}
	if !matched {
		return false
	}
	for _, key := range []string{trimmed, wireID, served} {
		if key == "" {
			continue
		}
		if g := b.modelContextPresetGen[key]; g != 0 && g != expectedGen {
			return false
		}
	}
	b.setModelContextPresetLocked(trimmed, tokens, false)
	return true
}

// ReleaseZeroContextPresetToken removes a retained zero-context generation
// token when a transaction commits cleanly so map size stays minimal.
func (b *OMLXBackend) ReleaseZeroContextPresetToken(modelID string, expectedGen uint64) {
	if b == nil || expectedGen == 0 {
		return
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return
	}
	wireID := normalizeOMLXWireModelID(trimmed)
	b.mu.Lock()
	defer b.mu.Unlock()
	served := ""
	if s, ok := b.servedModels[trimmed]; ok {
		served = strings.TrimSpace(s)
	} else if wireID != "" {
		if s, ok := b.servedModels[wireID]; ok {
			served = strings.TrimSpace(s)
		}
	}
	for _, key := range []string{trimmed, wireID, served} {
		if key == "" {
			continue
		}
		if _, active := b.modelContextPresets[key]; !active && b.modelContextPresetGen[key] == expectedGen {
			delete(b.modelContextPresetGen, key)
		}
	}
}

// ModelContextPreset returns the active per-model context override for modelID.
func (b *OMLXBackend) ModelContextPreset(modelID string) (uint64, bool) {
	if b == nil {
		return 0, false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return 0, false
	}
	served := b.resolveServedModelID(trimmed)
	wireID := normalizeOMLXWireModelID(trimmed)
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, key := range []string{trimmed, wireID, served} {
		if key == "" {
			continue
		}
		if v, ok := b.modelContextPresets[key]; ok && v > 0 {
			return v, true
		}
	}
	return 0, false
}

// SnapshotModelContextPresets returns a copy of all active per-model context overrides.
func (b *OMLXBackend) SnapshotModelContextPresets() map[string]uint64 {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.modelContextPresets) == 0 {
		return nil
	}
	out := make(map[string]uint64, len(b.modelContextPresets))
	for k, v := range b.modelContextPresets {
		out[k] = v
	}
	return out
}

// ClearAllModelContextPresets clears all per-model context overrides without
// altering the global MaxContextTokens ceiling.
func (b *OMLXBackend) ClearAllModelContextPresets() {
	if b == nil {
		return
	}
	b.mu.Lock()
	clear(b.modelContextPresets)
	clear(b.modelContextPresetGen)
	b.modelContextPresetSeq++
	b.mu.Unlock()
}

func (b *OMLXBackend) effectiveModelMaxContextTokens(wireID, servedID string) uint64 {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if wireID != "" {
		if v := b.modelContextPresets[wireID]; v > 0 {
			return v
		}
	}
	if servedID != "" {
		if v := b.modelContextPresets[servedID]; v > 0 {
			return v
		}
	}
	return b.cfg.MaxContextTokens
}

// Name returns the stable backend identifier ("omlx").
func (b *OMLXBackend) Name() string {
	return EngineOMLX
}

// omlxPublishedOpenAIBaseURL appends the OpenAI "/v1" suffix to an already
// normalized backend root URL (matching Snapshot's endpoint construction) so
// helpers that strip a single trailing "/v1" preserve mount paths ending in "/v1".
func omlxPublishedOpenAIBaseURL(rootBaseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(rootBaseURL), "/")
	if trimmed == "" {
		return ""
	}
	return trimmed + "/v1"
}

func canonicalOMLXEndpoint(raw string) string {
	return normalizeEndpointURL(raw)
}

func (b *OMLXBackend) canonicalEndpointLocked() string {
	return canonicalOMLXEndpoint(b.baseURL)
}

func (b *OMLXBackend) currentBaseURL() string {
	if b == nil {
		return ""
	}
	b.mu.Lock()
	baseURL := b.baseURL
	b.mu.Unlock()
	return baseURL
}

// BaseURL returns the normalized loopback server root URL without /v1.
func (b *OMLXBackend) BaseURL() string {
	return b.currentBaseURL()
}

// Config returns a copy of the backend configuration.
func (b *OMLXBackend) Config() OMLXConfig {
	if b == nil {
		return OMLXConfig{}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.cfg
}

func (b *OMLXBackend) setRestartFenceHook(hook func(reason string) (func(), error)) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.restartFence = hook
	b.mu.Unlock()
}

func (b *OMLXBackend) restartFenceHook() func(reason string) (func(), error) {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.restartFence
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
	return b.startInternal(ctx, baseEnv, 0, false)
}

// startInternal spawns the managed process. When requireGeneration is set,
// the spawn is aborted if any deliberate Stop intent or other spawn changed
// the process generation since expectGeneration was captured.
func (b *OMLXBackend) startInternal(ctx context.Context, baseEnv map[string]string, expectGeneration uint64, requireGeneration bool) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	b.mu.Lock()
	if requireGeneration && b.processGeneration != expectGeneration {
		b.mu.Unlock()
		return errOMLXGenerationChanged
	}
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
	var logWriter *boundedRotatingLogWriter
	if logPath := b.managedLogFilePath(); logPath != "" {
		if w, openErr := newBoundedRotatingLogWriter(logPath, omlxMaxLogFileBytes); openErr == nil {
			logWriter = w
			cmd.Stdout = w
			cmd.Stderr = w
			if cmd.WaitDelay == 0 {
				cmd.WaitDelay = 2 * time.Second
			}
		}
	}
	if err := process.Start(cmd); err != nil {
		if logWriter != nil {
			_ = logWriter.Close()
		}
		b.mu.Unlock()
		return fmt.Errorf("start headless omlx: %w", err)
	}
	exited := make(chan struct{})
	b.cmd = cmd
	b.exited = exited
	b.running = true
	b.deliberateStop = false
	b.unexpectedExit = false
	b.consecutiveUnhealthy = 0
	clear(b.unconfirmedAsyncTimeouts)
	clear(b.attemptedA8Models)
	clear(b.anePrefillModels)
	b.advanceGenerationLocked()
	b.pruneManagedCancelUnloadsLocked()
	spawnedGen := b.processGeneration
	if baseEnv != nil {
		envClone := make(map[string]string, len(baseEnv))
		for k, v := range baseEnv {
			envClone[k] = v
		}
		b.startEnv = envClone
	}
	b.mu.Unlock()

	go func() {
		_ = process.Wait(cmd)
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)
		if logWriter != nil {
			_ = logWriter.Close()
		}
		b.mu.Lock()
		if b.cmd == cmd {
			b.running = false
			b.cmd = nil
			if !b.deliberateStop {
				b.unexpectedExit = true
			}
			if b.processGeneration == spawnedGen && b.genCancel != nil {
				b.genCancel()
				b.genCancel = nil
				b.genCtx = nil
			}
			b.cancelInflightRequestsForGenerationLocked(spawnedGen)
			clear(b.unconfirmedAsyncTimeouts)
			close(exited)
			b.pruneManagedCancelUnloadsLocked()
			b.failAsyncOpsForGenerationLocked(spawnedGen, errOMLXProcessExited)
		} else {
			b.cancelInflightRequestsForGenerationLocked(spawnedGen)
			close(exited)
		}
		b.mu.Unlock()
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

func (b *OMLXBackend) managedLogFilePath() string {
	if b == nil {
		return ""
	}
	if base := strings.TrimSpace(b.cfg.BasePath); base != "" && filepath.IsAbs(base) {
		return filepath.Join(filepath.Clean(base), "logs", "omlx.log")
	}
	if desc := strings.TrimSpace(b.cfg.RuntimeDescriptorPath); desc != "" && filepath.IsAbs(desc) {
		return filepath.Join(filepath.Dir(filepath.Clean(desc)), "omlx.log")
	}
	return ""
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
	managed := b.isManagedLocked()
	// Deliberate intent is recorded for managed backends even when the
	// process is already down, so a readiness waiter racing a replacement
	// spawn always loses. External (unmanaged) servers are not terminated by
	// Stop, so their unconfirmed async timeout markers stay intact and any
	// in-flight external async loads are recorded as unconfirmed before
	// cancelling trackers.
	if managed {
		b.deliberateStop = true
	} else if !b.backendClosedLocked() {
		b.markActiveAsyncLoadsUnconfirmedLocked()
	}
	b.advanceGenerationLocked()
	b.externalStopGen = b.processGeneration
	b.cancelInflightRequestsLocked()
	if managed {
		b.pruneManagedCancelUnloadsLocked()
		if !running || cmd == nil || cmd.Process == nil {
			clear(b.unconfirmedAsyncTimeouts)
		}
	}
	gracefulTimeout := b.cfg.EffectiveGracefulShutdownTimeout()
	b.mu.Unlock()
	if !running || cmd == nil || cmd.Process == nil {
		return nil
	}
	return b.signalAndWaitStop(ctx, cmd, exited, gracefulTimeout)
}

// stopForRecovery is Stop's private recovery-only sibling: it stops the
// process only if the generation still equals expectGen and no deliberate
// (external) stop intent exists, recording the transition under
// recoveryStopGen. It never clears deliberateStop for a newer generation:
// an external Stop landing during the signal wait bumps the generation
// (and externalStopGen), so the replacement-spawn generation check fails
// and no new child is spawned. Returns (genAfterStop, stopped, err).
func (b *OMLXBackend) stopForRecovery(ctx context.Context, expectGen uint64) (uint64, bool, error) {
	if b == nil {
		return 0, false, nil
	}
	b.mu.Lock()
	if b.processGeneration != expectGen || b.deliberateStop {
		b.mu.Unlock()
		return 0, false, nil
	}
	cmd := b.cmd
	exited := b.exited
	running := b.running
	b.deliberateStop = true
	b.advanceGenerationLocked()
	b.recoveryStopGen = b.processGeneration
	b.cancelInflightRequestsLocked()
	b.pruneManagedCancelUnloadsLocked()
	if !running || cmd == nil || cmd.Process == nil {
		clear(b.unconfirmedAsyncTimeouts)
	}
	genAfter := b.processGeneration
	gracefulTimeout := b.cfg.EffectiveGracefulShutdownTimeout()
	b.mu.Unlock()
	if !running || cmd == nil || cmd.Process == nil {
		return genAfter, true, nil
	}
	err := b.signalAndWaitStop(ctx, cmd, exited, gracefulTimeout)
	return genAfter, true, err
}

func (b *OMLXBackend) signalAndWaitStop(ctx context.Context, cmd *exec.Cmd, exited chan struct{}, gracefulTimeout time.Duration) error {
	_ = signalOMLXGracefulStop(cmd)
	timer := time.NewTimer(gracefulTimeout)
	defer timer.Stop()
	select {
	case <-exited:
		b.revokeRuntimeDescriptorOnStop()
		return nil
	case <-timer.C:
		_ = killOMLXGroup(cmd)
		<-exited
		b.revokeRuntimeDescriptorOnStop()
		return nil
	case <-ctx.Done():
		_ = killOMLXGroup(cmd)
		<-exited
		b.revokeRuntimeDescriptorOnStop()
		return ctx.Err()
	}
}

func (b *OMLXBackend) revokeRuntimeDescriptorOnStop() {
	if b == nil {
		return
	}
	b.mu.Lock()
	descriptorPath := strings.TrimSpace(b.cfg.RuntimeDescriptorPath)
	b.hasWrittenDescriptor = false
	b.hasDescriptor = false
	b.mu.Unlock()
	if descriptorPath != "" {
		if err := revokeOMLXRuntimeDescriptor(descriptorPath); err != nil {
			slog.Warn("local_models.omlx_runtime_descriptor_revoke_failed", "error", err)
		}
	}
}

func (b *OMLXBackend) ensureGenCtxLocked() context.Context {
	if b.genCtx == nil {
		b.genCtx, b.genCancel = context.WithCancel(context.Background())
	}
	return b.genCtx
}

func (b *OMLXBackend) failAsyncOpsForGenerationLocked(targetGen uint64, opErr error) {
	for _, op := range b.asyncLoads {
		if op == nil {
			continue
		}
		if targetGen == 0 || op.gen == targetGen {
			b.resolveAsyncOpLocked(op, false, false, opErr, true)
		}
	}
}

func (b *OMLXBackend) failStaleAsyncOpsLocked(opErr error) {
	for _, op := range b.asyncLoads {
		if op == nil {
			continue
		}
		if op.gen != b.processGeneration {
			b.resolveAsyncOpLocked(op, false, false, opErr, true)
		}
	}
}

func (b *OMLXBackend) isManagedLocked() bool {
	return strings.TrimSpace(b.cfg.BinaryPath) != ""
}

func (b *OMLXBackend) advanceGenerationLocked() {
	if b.genCancel != nil {
		b.genCancel()
	}
	b.processGeneration++
	clear(b.auxPinStates)
	b.auxPinSeq = 0
	b.auxPinGeneration = b.processGeneration
	b.genCtx, b.genCancel = context.WithCancel(context.Background())
	b.cancelStaleInflightRequestsLocked()
	if b.genChangedCh != nil {
		close(b.genChangedCh)
		b.genChangedCh = make(chan struct{})
	}
	staleErr := errOMLXGenerationChanged
	if b.backendClosedLocked() {
		staleErr = errOMLXBackendClosed
	} else if b.deliberateStop && b.isManagedLocked() {
		staleErr = errOMLXDeliberateStop
	}
	b.failStaleAsyncOpsLocked(staleErr)
}

// backendShutdownCh returns the backend-lifetime shutdown channel
// (nil for literal-constructed backends that never initialized it).
func (b *OMLXBackend) backendShutdownCh() chan struct{} {
	if b == nil {
		return nil
	}
	return b.shutdownCh
}

func (b *OMLXBackend) backendClosedLocked() bool {
	if b.shutdownCh == nil {
		return false
	}
	select {
	case <-b.shutdownCh:
		return true
	default:
		return false
	}
}

// Close stops any supervised oMLX process cleanly and cancels the
// backend-lifetime shutdown signal in ALL modes (managed and attached),
// waking every tracker/waiter so a closed backend never polls or POSTs
// against its server again.
func (b *OMLXBackend) Close(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.shutdownOnce.Do(func() {
		if b.shutdownCh != nil {
			close(b.shutdownCh)
		}
	})
	b.telemetry.ResetStallDetector()
	err := b.Stop(ctx)
	b.telemetry.CloseIdleConnections()
	closeOwnedHTTPTransport(b.client)
	closeOwnedHTTPTransport(b.loadClient)
	return err
}

// Healthy checks both GET /health and secondary /admin/api/activity stall state.
func (b *OMLXBackend) Healthy(ctx context.Context) bool {
	if b == nil || b.telemetry == nil {
		return false
	}
	if ctx != nil && ctx.Err() != nil {
		return false
	}
	if !b.telemetry.AssessHealth(ctx).Healthy {
		return false
	}
	return ctx == nil || ctx.Err() == nil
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
	b.mu.Lock()
	baseURL := b.baseURL
	_, known := b.servedModels[model.ID]
	b.mu.Unlock()
	if model.Endpoint != nil && normalizeEndpointURL(model.Endpoint.BaseURL) == normalizeEndpointURL(baseURL+"/v1") {
		return true
	}
	return known
}

// LookupProbeAuth resolves the served model ID and bearer key for an oMLX model
// directly from in-memory backend state without reading legacy deploy records.
// Requires BOTH normalized loopback endpoint match AND exact known model match.
func (b *OMLXBackend) LookupProbeAuth(model wire.LocalModel, baseURL string) (requestModel, apiKey string, ok bool) {
	if b == nil {
		return "", "", false
	}
	curBaseURL := b.currentBaseURL()
	wantBase := normalizeEndpointURL(curBaseURL + "/v1")
	gotBase := normalizeEndpointURL(baseURL)
	matchesURL := gotBase != "" && (gotBase == wantBase || gotBase == normalizeEndpointURL(curBaseURL))
	if !matchesURL {
		return "", "", false
	}
	b.mu.Lock()
	served, known := b.servedModels[model.ID]
	if !known {
		if _, suffix, hasSlash := strings.Cut(strings.TrimSpace(model.PiModel), "/"); hasSlash && strings.TrimSpace(suffix) != "" {
			candidate := strings.TrimSpace(suffix)
			for _, servedID := range b.servedModels {
				if servedID == candidate {
					served = servedID
					known = true
					break
				}
			}
		}
	}
	b.mu.Unlock()
	if !known {
		return "", "", false
	}
	if served == "" {
		served = model.ID
	}
	return served, b.apiKey, true
}

// LookupProbeAuthWithBinding resolves the served model ID, bearer key, and
// cleaned API key file path for an oMLX model strictly bound to endpoint+model.
func (b *OMLXBackend) LookupProbeAuthWithBinding(model wire.LocalModel, baseURL string) (requestModel, apiKey, keyPath string, ok bool) {
	reqModel, key, found := b.LookupProbeAuth(model, baseURL)
	if !found {
		return "", "", "", false
	}
	if p := strings.TrimSpace(b.Config().APIKeyFile); p != "" {
		keyPath = filepath.Clean(p)
	}
	return reqModel, key, keyPath, true
}

func (b *OMLXBackend) resolveServedModelID(modelID string) string {
	served, _ := b.resolveModelTargetForRole(modelID, omlxTargetRoleAny)
	return served
}

func (b *OMLXBackend) resolveChatServedLocked(target string) (string, bool) {
	if served := b.chatWireModels[target]; served != "" {
		return served, true
	}
	if b.currentChatServedIDs[target] {
		return target, true
	}
	if b.currentAuxServedIDs[target] || b.auxPinAliases[target] != "" {
		return "", false
	}
	if served := b.servedModels[target]; served != "" {
		return served, true
	}
	if len(b.modelAliases) > 0 {
		if aliased := b.modelAliases[strings.ToLower(target)]; aliased != "" && !b.currentAuxServedIDs[aliased] && !b.auxServedModels[aliased] {
			return aliased, true
		}
	}
	wireID := normalizeOMLXWireModelID(target)
	if wireID != "" {
		if mapped := b.servedModels[wireID]; mapped == target {
			return target, true
		}
	}
	for _, mapped := range b.servedModels {
		if mapped == target {
			return target, true
		}
	}
	return "", false
}

func (b *OMLXBackend) resolveAuxServedLocked(target string) (string, bool) {
	if auxServed := b.auxPinAliases[target]; auxServed != "" {
		return auxServed, true
	}
	if b.currentAuxServedIDs[target] {
		return target, true
	}
	if auxServed := b.auxUniqueWireModels[target]; auxServed != "" {
		return auxServed, true
	}
	if b.auxServedModels[target] {
		return target, true
	}
	if len(b.modelAliases) > 0 {
		if aliased := b.modelAliases[strings.ToLower(target)]; aliased != "" && (b.currentAuxServedIDs[aliased] || b.auxServedModels[aliased]) {
			return aliased, true
		}
	}
	return "", false
}

func (b *OMLXBackend) resolveAuxTargetLocked(trimmed string) string {
	if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
		return auxServed
	}
	if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
		auxTarget = strings.TrimSpace(auxTarget)
		if auxTarget == "" {
			return ""
		}
		if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
			return auxServed
		}
		return auxTarget
	}
	return trimmed
}

func (b *OMLXBackend) resolveModelTargetForRole(modelID string, requestedRole omlxTargetRole) (string, omlxTargetRole) {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" || b == nil {
		return trimmed, requestedRole
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	switch requestedRole {
	case omlxTargetRoleAux:
		return b.resolveAuxTargetLocked(trimmed), omlxTargetRoleAux
	case omlxTargetRoleChat:
		if served, ok := b.resolveChatServedLocked(trimmed); ok {
			return served, omlxTargetRoleChat
		}
		return trimmed, omlxTargetRoleChat
	default:
		// Literal and normalized chat catalog IDs always take precedence over
		// the "omlx-embed:" selector prefix so valid chat IDs containing a
		// colon never redirect operations to a prefix-colliding auxiliary row.
		if served, ok := b.resolveChatServedLocked(trimmed); ok {
			return served, omlxTargetRoleChat
		}
		if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
			return auxServed, omlxTargetRoleAux
		}
		if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
			auxTarget = strings.TrimSpace(auxTarget)
			if auxTarget == "" {
				return "", omlxTargetRoleAux
			}
			if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
				return auxServed, omlxTargetRoleAux
			}
			return auxTarget, omlxTargetRoleAux
		}
		return trimmed, omlxTargetRoleAny
	}
}

func (b *OMLXBackend) isAuxModelPinnedLocked(trimmed string) bool {
	if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
		return b.pinnedModels[auxServed]
	}
	if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
		auxTarget = strings.TrimSpace(auxTarget)
		if auxTarget == "" {
			return false
		}
		if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
			return b.pinnedModels[auxServed]
		}
		return false
	}
	return false
}

func (b *OMLXBackend) isModelPinnedLocked(trimmed string) bool {
	if served, ok := b.resolveChatServedLocked(trimmed); ok {
		return b.pinnedModels[served]
	}
	if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
		return b.pinnedModels[auxServed]
	}
	if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
		auxTarget = strings.TrimSpace(auxTarget)
		if auxTarget == "" {
			return false
		}
		if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
			return b.pinnedModels[auxServed]
		}
		return false
	}
	return b.pinnedModels[trimmed]
}

// IsAuxiliaryModelPinned reports whether the last oMLX snapshot observed an
// auxiliary (embedding, reranker, decision) model matching modelID with
// pinned / is_pinned enabled, strictly within the auxiliary role namespace.
func (b *OMLXBackend) IsAuxiliaryModelPinned(modelID string) bool {
	if b == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	b.mu.Lock()
	pinned := b.isAuxModelPinnedLocked(trimmed)
	b.mu.Unlock()
	return pinned
}

// IsModelPinned reports whether the last oMLX snapshot observed modelID (chat
// wire ID, exact served ID, unambiguous auxiliary wire alias, or auxiliary
// selector) with pinned / is_pinned enabled, preserving literal and wire chat
// precedence before falling back to auxiliary aliases or "omlx-embed:" selectors.
func (b *OMLXBackend) IsModelPinned(modelID string) bool {
	if b == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	b.mu.Lock()
	pinned := b.isModelPinnedLocked(trimmed)
	b.mu.Unlock()
	return pinned
}

// RuntimeDescriptor returns the most recently computed v1 runtime descriptor
// (chat, embedding, rerank, and decision model IDs plus loopback connection).
func (b *OMLXBackend) RuntimeDescriptor() (OMLXRuntimeDescriptor, bool) {
	if b == nil {
		return OMLXRuntimeDescriptor{}, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lastDescriptor, b.hasDescriptor
}

// EmbeddingModels returns a snapshot of locally discovered oMLX embedding
// models from the most recent Snapshot probe.
func (b *OMLXBackend) EmbeddingModels() []OMLXEmbeddingModel {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.Clone(b.embeddingModels)
}

func (b *OMLXBackend) unloadPollInterval() time.Duration {
	if b != nil {
		b.mu.Lock()
		interval := b.cfg.UnloadPollInterval
		b.mu.Unlock()
		if interval > 0 {
			return interval
		}
	}
	return defaultOMLXUnloadPollInterval
}

func (b *OMLXBackend) unloadDrainTimeout() time.Duration {
	if b != nil {
		b.mu.Lock()
		timeout := b.cfg.UnloadDrainTimeout
		b.mu.Unlock()
		if timeout > 0 {
			return timeout
		}
	}
	return defaultOMLXUnloadDrainTimeout
}

func (b *OMLXBackend) readyTimeout() time.Duration {
	if b != nil {
		b.mu.Lock()
		timeout := b.cfg.ReadyTimeout
		b.mu.Unlock()
		if timeout > 0 {
			return timeout
		}
	}
	return defaultOMLXReadyTimeout
}

func (b *OMLXBackend) asyncLoadTimeout() time.Duration {
	if b != nil {
		b.mu.Lock()
		timeout := b.cfg.AsyncLoadTimeout
		reqTimeout := b.cfg.RequestTimeout
		b.mu.Unlock()
		if timeout > 0 {
			return timeout
		}
		if reqTimeout > defaultOMLXAsyncLoadTimeout {
			return reqTimeout
		}
	}
	return defaultOMLXAsyncLoadTimeout
}

// awaitAsyncResult waits for the sole settlement tracker's published
// result on op, honoring this caller's context deadline, the load
// timeout, child exit, generation changes, and backend shutdown.
// Termination (deliberate stop, generation change, child exit, backend
// Close) takes precedence over loaded, unsupported, and timeout results.
func (b *OMLXBackend) awaitAsyncResult(ctx context.Context, op *omlxAsyncLoadOp) error {
	timer := time.NewTimer(defaultOMLXLoadTimeout)
	defer timer.Stop()
	select {
	case <-op.reported:
		b.mu.Lock()
		loadedCurrent := op.loaded && b.asyncOpStillCurrentLocked(op)
		unsupportedOp := op.unsupported
		opErr := op.err
		b.mu.Unlock()
		if loadedCurrent {
			return nil
		}
		if cause := b.terminationCause(op.gen, op.exited); cause != nil {
			return cause
		}
		if unsupportedOp {
			return errOMLXStatusUnsupported
		}
		if opErr != nil {
			return opErr
		}
		return errors.New("omlx async load did not complete")
	case <-op.exited:
		if cause := b.terminationCause(op.gen, op.exited); cause != nil {
			return cause
		}
		return errors.New("omlx process exited while waiting for model state")
	case <-op.genChanged:
		if cause := b.terminationCause(op.gen, op.exited); cause != nil {
			return cause
		}
		return errOMLXGenerationChanged
	case <-b.backendShutdownCh():
		if cause := b.terminationCause(op.gen, op.exited); cause != nil {
			return cause
		}
		return errOMLXBackendClosed
	case <-timer.C:
		if cause := b.terminationCause(op.gen, op.exited); cause != nil {
			return cause
		}
		return errors.New("omlx load timed out waiting for model to become loaded")
	case <-ctx.Done():
		if cause := b.terminationCause(op.gen, op.exited); cause != nil {
			return cause
		}
		return ctx.Err()
	}
}

// LoadModel loads a standby oMLX model into unified memory via
// POST /admin/api/models/{id}/load, falling back to POST /v1/models/{id}/load
// when the admin endpoint returns HTTP 401 or 404. On darwin/arm64, Qwen3.5
// models receive a best-effort a8_prefill_enabled=true setting beforehand.
// admitAsyncLoad registers the single in-flight async-load admission for a
// model BEFORE any POST is issued. If an operation is already admitted, it
// returns that operation with joined=true and the caller must not POST a
// second load; it joins the existing operation instead.
func omlxAsyncModelKey(served string) string {
	if wireID := normalizeOMLXWireModelID(served); wireID != "" {
		return wireID
	}
	return strings.TrimSpace(served)
}

func omlxAsyncRoleKey(served string, role omlxTargetRole) string {
	if role == omlxTargetRoleAux {
		trimmed := strings.TrimSpace(served)
		if trimmed == "" {
			return ""
		}
		return "omlx-aux-op:" + trimmed
	}
	return omlxAsyncModelKey(served)
}

func (b *OMLXBackend) admitAsyncLoad(ctx context.Context, served string, role omlxTargetRole) (*omlxAsyncLoadOp, bool, error) {
	wireID := omlxAsyncRoleKey(served, role)
	slot := asyncBindingSlotFromCtx(ctx)
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.backendClosedLocked() {
		return nil, false, errOMLXBackendClosed
	}
	if b.isManagedLocked() {
		if b.deliberateStop {
			return nil, false, errOMLXDeliberateStop
		}
		if exitedClosed(b.exited) || (!b.running && b.unexpectedExit) {
			return nil, false, errOMLXProcessExited
		}
	}
	if b.asyncLoads == nil {
		b.asyncLoads = make(map[string]*omlxAsyncLoadOp)
	}
	if op, ok := b.asyncLoads[wireID]; ok {
		if b.asyncOpStillCurrentLocked(op) {
			if slot != nil {
				slot.gen, slot.exited, slot.done = op.gen, op.exited, op.done
			}
			return op, true, nil
		}
		staleErr := errOMLXGenerationChanged
		if b.backendClosedLocked() {
			staleErr = errOMLXBackendClosed
		} else if b.deliberateStop && b.isManagedLocked() {
			staleErr = errOMLXDeliberateStop
		} else if exitedClosed(op.exited) {
			staleErr = errOMLXProcessExited
		}
		b.resolveAsyncOpLocked(op, false, false, staleErr, true)
	}
	// Block submitting a duplicate load for a model whose earlier HTTP 202
	// async load timed out unconfirmed in the same server process, or whose
	// dual-unsupported cancellation unload POST has not yet settled on the
	// server; sibling models remain unaffected.
	if _, _, hasUnconfirmed := b.lookupUnconfirmedAsyncTimeoutForRoleLocked(wireID, served, role, 0); hasUnconfirmed {
		return nil, false, ErrOMLXAsyncLoadUnconfirmed
	}
	if b.hasPendingCancelUnloadForRoleLocked(wireID, served, role, 0) {
		return nil, false, ErrOMLXAsyncLoadUnconfirmed
	}
	genCtx := b.ensureGenCtxLocked()
	if b.genChangedCh == nil {
		b.genChangedCh = make(chan struct{})
	}
	op := &omlxAsyncLoadOp{
		served:     served,
		role:       role,
		baseURL:    b.baseURL,
		done:       make(chan struct{}),
		reported:   make(chan struct{}),
		gen:        b.processGeneration,
		exited:     b.exited,
		genChanged: b.genChangedCh,
		genCtx:     genCtx,
	}
	b.asyncLoads[wireID] = op
	if slot != nil {
		slot.gen, slot.exited, slot.done = op.gen, op.exited, op.done
	}
	return op, false, nil
}

// acceptAsyncLoad starts the settlement tracker for an admitted operation
// whose HTTP 202 response was just accepted by the server. The operation
// identity (gen, exited, done, reported) was fixed at admission and is
// never rebound here, so synchronous joiners and the owner observe the
// exact same immutable handle.
func (b *OMLXBackend) acceptAsyncLoad(op *omlxAsyncLoadOp) {
	if op == nil {
		return
	}
	wireID := omlxAsyncRoleKey(op.served, op.role)
	if wireID == "" {
		wireID = op.served
	}
	b.activeAsyncTrackers.Add(1)
	go b.runAsyncLoadTracker(wireID, op)
}

// resolveAsyncOpLocked publishes the caller-visible result (first publish
// wins; a stale-generation publish is downgraded to failure) and, when
// settleOwnership is set, releases backend ownership atomically in the
// same critical section: the operation leaves the admission map, is
// retained as the last settled op for binding lookups, and done closes.
// Caller holds b.mu.
func (b *OMLXBackend) resolveAsyncOpLocked(op *omlxAsyncLoadOp, loaded, unsupported bool, opErr error, settleOwnership bool) {
	if op == nil {
		return
	}
	if loaded && !b.asyncOpStillCurrentLocked(op) {
		loaded, unsupported, opErr = false, false, nil
	}
	if !op.reportedSet {
		op.loaded, op.unsupported, op.err, op.reportedSet = loaded, unsupported, opErr, true
		close(op.reported)
	}
	if settleOwnership && !op.ownershipDone {
		if loaded {
			op.settledLoaded = true
		}
		op.ownershipDone = true
		wireID := omlxAsyncRoleKey(op.served, op.role)
		if cur, ok := b.asyncLoads[wireID]; ok && cur == op {
			delete(b.asyncLoads, wireID)
		}
		if b.lastAsyncOps == nil {
			b.lastAsyncOps = make(map[string]*omlxAsyncLoadOp)
		}
		b.lastAsyncOps[wireID] = op
		close(op.done)
	}
}

// publishAsyncResult publishes the caller-visible result WITHOUT releasing
// ownership (used for the unsupported result, where a queued load may
// still commit server-side).
func (b *OMLXBackend) publishAsyncResult(op *omlxAsyncLoadOp, loaded, unsupported bool) {
	if op == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.resolveAsyncOpLocked(op, loaded, unsupported, nil, false)
}

// settleAsyncOp releases ownership (publishing a failure result first if
// none was published), so waiters on reported/done never hang.
func (b *OMLXBackend) settleAsyncOp(op *omlxAsyncLoadOp) {
	b.settleAsyncOpWithErr(op, nil)
}

func (b *OMLXBackend) settleAsyncOpWithErr(op *omlxAsyncLoadOp, opErr error) {
	if op == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.resolveAsyncOpLocked(op, false, false, opErr, true)
}

func (b *OMLXBackend) modelCandidateKeysLocked(modelID, served string) []string {
	candidates := []string{
		omlxAsyncModelKey(served),
		omlxAsyncModelKey(modelID),
		strings.TrimSpace(modelID),
		strings.TrimSpace(served),
	}
	if mapped, ok := b.servedModels[strings.TrimSpace(modelID)]; ok && mapped != "" {
		candidates = append(candidates, omlxAsyncModelKey(mapped), strings.TrimSpace(mapped))
	}
	return candidates
}

func (b *OMLXBackend) modelCandidateKeysForRoleLocked(modelID, served string, role omlxTargetRole) []string {
	if role == omlxTargetRoleAux {
		key := omlxAsyncRoleKey(served, omlxTargetRoleAux)
		if key == "" {
			return nil
		}
		return []string{key}
	}
	return b.modelCandidateKeysLocked(modelID, served)
}

func (b *OMLXBackend) recordUnconfirmedAsyncTimeoutLocked(served string, gen uint64, exited chan struct{}) uint64 {
	return b.recordUnconfirmedAsyncTimeoutForRoleLocked(served, omlxTargetRoleAny, gen, exited)
}

func (b *OMLXBackend) recordUnconfirmedAsyncTimeoutForRoleLocked(served string, role omlxTargetRole, gen uint64, exited chan struct{}) uint64 {
	key := omlxAsyncRoleKey(served, role)
	if key == "" {
		return 0
	}
	if b.unconfirmedAsyncTimeouts == nil {
		b.unconfirmedAsyncTimeouts = make(map[string]omlxUnconfirmedAsyncTimeout)
	}
	if b.unconfirmedModelSeqs == nil {
		b.unconfirmedModelSeqs = make(map[string]uint64)
	}
	b.unconfirmedAsyncTimeoutSeq++
	seq := b.unconfirmedAsyncTimeoutSeq
	b.unconfirmedAsyncTimeouts[key] = omlxUnconfirmedAsyncTimeout{
		gen:    gen,
		seq:    seq,
		exited: exited,
	}
	b.unconfirmedModelSeqs[key] = seq
	return seq
}

func (b *OMLXBackend) markActiveAsyncLoadsUnconfirmedLocked() {
	for _, op := range b.asyncLoads {
		if op == nil || op.ownershipDone || !op.possiblyDispatched {
			continue
		}
		if seq := b.recordUnconfirmedAsyncTimeoutForRoleLocked(op.served, op.role, op.gen, op.exited); seq != 0 {
			op.externalStopMarkerSeq = seq
		}
	}
}

func (b *OMLXBackend) clearExternalStopMarkerLocked(op *omlxAsyncLoadOp) {
	if op == nil || op.externalStopMarkerSeq == 0 {
		return
	}
	key := omlxAsyncRoleKey(op.served, op.role)
	if key != "" {
		if cur, ok := b.unconfirmedAsyncTimeouts[key]; ok && cur.seq == op.externalStopMarkerSeq {
			delete(b.unconfirmedAsyncTimeouts, key)
		}
	}
	op.externalStopMarkerSeq = 0
}

func (b *OMLXBackend) clearExternalStopMarkerIfUnaccepted(op *omlxAsyncLoadOp) {
	if b == nil || op == nil {
		return
	}
	b.mu.Lock()
	b.clearExternalStopMarkerLocked(op)
	b.mu.Unlock()
}

func (b *OMLXBackend) bumpCancelUnloadSeqLocked(wireID string) {
	if wireID == "" {
		return
	}
	if b.cancelModelSeqs == nil {
		b.cancelModelSeqs = make(map[string]uint64)
	}
	b.cancelUnloadSeq++
	b.cancelModelSeqs[wireID] = b.cancelUnloadSeq
	// Advance any existing unconfirmed timeout marker sequence so overlapping
	// Snapshot or reconcile probes started before or during this cancel-unload
	// cannot clear the marker with a pre-unload observation.
	if rec, ok := b.unconfirmedAsyncTimeouts[wireID]; ok {
		b.unconfirmedAsyncTimeoutSeq++
		rec.seq = b.unconfirmedAsyncTimeoutSeq
		b.unconfirmedAsyncTimeouts[wireID] = rec
		if b.unconfirmedModelSeqs == nil {
			b.unconfirmedModelSeqs = make(map[string]uint64)
		}
		b.unconfirmedModelSeqs[wireID] = rec.seq
	}
}

func (b *OMLXBackend) beginCancelUnload(op *omlxAsyncLoadOp) (omlxCancelUnloadKey, bool) {
	if b == nil || op == nil {
		return omlxCancelUnloadKey{}, false
	}
	wireID := omlxAsyncRoleKey(op.served, op.role)
	if wireID == "" {
		return omlxCancelUnloadKey{}, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.asyncOpStillCurrentLocked(op) || op.ownershipDone {
		return omlxCancelUnloadKey{}, false
	}
	baseURL := b.baseURL
	endpoint := canonicalOMLXEndpoint(baseURL)
	key := omlxCancelUnloadKey{
		gen:      op.gen,
		wireID:   wireID,
		baseURL:  baseURL,
		endpoint: endpoint,
	}
	if b.inflightCancelUnloads == nil {
		b.inflightCancelUnloads = make(map[omlxCancelUnloadEndpointKey]int)
	}
	b.inflightCancelUnloads[key.endpointKey()]++
	if b.cancelUnloads == nil {
		b.cancelUnloads = make(map[omlxCancelUnloadGenKey]*omlxCancelUnloadState)
	}
	gKey := key.genKey()
	st := b.cancelUnloads[gKey]
	if st == nil {
		st = &omlxCancelUnloadState{
			gen:      op.gen,
			wireID:   wireID,
			endpoint: endpoint,
			exited:   op.exited,
		}
		b.cancelUnloads[gKey] = st
	}
	st.inflight++
	b.bumpCancelUnloadSeqLocked(wireID)
	return key, true
}

func (b *OMLXBackend) managedProcessDeadLocked(gen uint64, exited chan struct{}) bool {
	return gen != b.processGeneration ||
		exitedClosed(exited) ||
		b.deliberateStop ||
		(!b.running && b.unexpectedExit) ||
		b.backendClosedLocked()
}

func (b *OMLXBackend) liveEndpointServingLocked(endpoint string) bool {
	if b.backendClosedLocked() {
		return false
	}
	if endpoint == "" || b.canonicalEndpointLocked() != endpoint {
		return false
	}
	if !b.isManagedLocked() {
		return true
	}
	return !b.managedProcessDeadLocked(b.processGeneration, b.exited)
}

func (b *OMLXBackend) finishCancelUnload(key omlxCancelUnloadKey, settledOnServer bool) {
	if b == nil || key.wireID == "" {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	managed := b.isManagedLocked()
	gKey := key.genKey()
	st := b.cancelUnloads[gKey]
	if st != nil && st.inflight > 0 {
		st.inflight--
	}
	origProcessAlive := !b.backendClosedLocked() &&
		(!managed || (st != nil && !b.managedProcessDeadLocked(st.gen, st.exited)))
	endpointAlive := b.liveEndpointServingLocked(key.endpoint)

	// Record any unsettled cancel-unload against the LIVE generation serving
	// key.endpoint BEFORE decrementing inflightCancelUnloads so there is zero
	// window where a same-port replacement (or external server) can admit a
	// load or unload while a queued/lost cancel-unload may still commit.
	var (
		recordedTargetKey omlxCancelUnloadGenKey
		recordedTarget    bool
	)
	if !settledOnServer && (origProcessAlive || endpointAlive) {
		targetGen := key.gen
		var targetExited chan struct{}
		if st != nil {
			targetExited = st.exited
		}
		if endpointAlive {
			targetGen = b.processGeneration
			targetExited = b.exited
		}
		targetKey := omlxCancelUnloadGenKey{gen: targetGen, wireID: key.wireID}
		if b.cancelUnloads == nil {
			b.cancelUnloads = make(map[omlxCancelUnloadGenKey]*omlxCancelUnloadState)
		}
		targetSt := b.cancelUnloads[targetKey]
		if targetSt == nil {
			targetSt = &omlxCancelUnloadState{
				gen:      targetGen,
				wireID:   key.wireID,
				endpoint: key.endpoint,
				exited:   targetExited,
			}
			b.cancelUnloads[targetKey] = targetSt
		} else {
			if targetSt.endpoint == "" {
				targetSt.endpoint = key.endpoint
			}
			if targetExited != nil && targetSt.exited == nil {
				targetSt.exited = targetExited
			}
		}
		targetSt.unconfirmed = true
		recordedTargetKey = targetKey
		recordedTarget = true
	}

	if origProcessAlive || endpointAlive || (!b.backendClosedLocked() && b.canonicalEndpointLocked() == key.endpoint) {
		b.bumpCancelUnloadSeqLocked(key.wireID)
	}

	if st != nil && st.inflight == 0 {
		switch {
		case recordedTarget && recordedTargetKey == gKey:
			// Keep gKey: we just recorded targetSt.unconfirmed = true on it.
		case recordedTarget && recordedTargetKey != gKey:
			// Unsettled cancel state was carried forward into targetKey on the
			// live generation serving key.endpoint.
			delete(b.cancelUnloads, gKey)
		case !st.unconfirmed || !origProcessAlive:
			delete(b.cancelUnloads, gKey)
		}
	}

	epKey := key.endpointKey()
	if cur := b.inflightCancelUnloads[epKey]; cur > 1 {
		b.inflightCancelUnloads[epKey] = cur - 1
	} else {
		delete(b.inflightCancelUnloads, epKey)
	}
}

func (b *OMLXBackend) pruneManagedCancelUnloadsLocked() {
	if len(b.cancelUnloads) == 0 || !b.isManagedLocked() {
		return
	}
	for key, st := range b.cancelUnloads {
		if st == nil || (st.inflight == 0 && b.managedProcessDeadLocked(st.gen, st.exited)) {
			delete(b.cancelUnloads, key)
		}
	}
}

func (b *OMLXBackend) hasInflightCancelUnloadForCurrentEndpointLocked(candidates []string) bool {
	if len(b.inflightCancelUnloads) == 0 {
		return false
	}
	endpoint := b.canonicalEndpointLocked()
	for _, wireID := range candidates {
		if wireID == "" {
			continue
		}
		if b.inflightCancelUnloads[omlxCancelUnloadEndpointKey{endpoint: endpoint, wireID: wireID}] > 0 {
			return true
		}
	}
	return false
}

func (b *OMLXBackend) hasPendingCancelUnloadLocked(modelID, served string, expectGen uint64) bool {
	return b.hasPendingCancelUnloadForRoleLocked(modelID, served, omlxTargetRoleAny, expectGen)
}

func (b *OMLXBackend) hasPendingCancelUnloadForRoleLocked(modelID, served string, role omlxTargetRole, expectGen uint64) bool {
	if b.backendClosedLocked() {
		return false
	}
	candidates := b.modelCandidateKeysForRoleLocked(modelID, served, role)
	// Keep same-(endpoint, wireID) admission fenced across process generations
	// (including managed same-port restarts) until the in-flight cancel-unload
	// transport call actually returns.
	if b.hasInflightCancelUnloadForCurrentEndpointLocked(candidates) {
		return true
	}
	if len(b.cancelUnloads) == 0 {
		return false
	}
	managed := b.isManagedLocked()
	currentEndpoint := b.canonicalEndpointLocked()
	for key, st := range b.cancelUnloads {
		if st == nil {
			delete(b.cancelUnloads, key)
			continue
		}
		if managed {
			if b.managedProcessDeadLocked(st.gen, st.exited) {
				if st.inflight == 0 {
					delete(b.cancelUnloads, key)
				}
				continue
			}
			if expectGen != 0 && st.gen != expectGen {
				continue
			}
		}
		if st.inflight == 0 && !st.unconfirmed {
			delete(b.cancelUnloads, key)
			continue
		}
		if st.endpoint != "" && st.endpoint != currentEndpoint {
			continue
		}
		if slices.Contains(candidates, st.wireID) {
			return true
		}
	}
	return false
}

func (b *OMLXBackend) latestCancelUnloadSeqLocked(modelID, served string) uint64 {
	return b.latestCancelUnloadSeqForRoleLocked(modelID, served, omlxTargetRoleAny)
}

func (b *OMLXBackend) latestCancelUnloadSeqForRoleLocked(modelID, served string, role omlxTargetRole) uint64 {
	if len(b.cancelModelSeqs) == 0 {
		return 0
	}
	var latest uint64
	for _, key := range b.modelCandidateKeysForRoleLocked(modelID, served, role) {
		if key == "" {
			continue
		}
		if seq := b.cancelModelSeqs[key]; seq > latest {
			latest = seq
		}
	}
	return latest
}

func (b *OMLXBackend) latestUnconfirmedModelSeqLocked(modelID, served string) uint64 {
	return b.latestUnconfirmedModelSeqForRoleLocked(modelID, served, omlxTargetRoleAny)
}

func (b *OMLXBackend) latestUnconfirmedModelSeqForRoleLocked(modelID, served string, role omlxTargetRole) uint64 {
	if len(b.unconfirmedModelSeqs) == 0 {
		return 0
	}
	var latest uint64
	for _, key := range b.modelCandidateKeysForRoleLocked(modelID, served, role) {
		if key == "" {
			continue
		}
		if seq := b.unconfirmedModelSeqs[key]; seq > latest {
			latest = seq
		}
	}
	return latest
}

// settleAsyncOpTimedOut atomically records an unconfirmed-timeout marker for
// the operation's process generation before detaching active slot tracking and
// settling waiters with ErrOMLXAsyncLoadTimeout. Returns false if the process
// or generation already terminated (in which case no unconfirmed marker is kept).
func (b *OMLXBackend) settleAsyncOpTimedOut(op *omlxAsyncLoadOp) bool {
	if op == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.asyncOpStillCurrentLocked(op) {
		b.resolveAsyncOpLocked(op, false, false, nil, true)
		return false
	}
	b.recordUnconfirmedAsyncTimeoutForRoleLocked(op.served, op.role, op.gen, op.exited)
	b.resolveAsyncOpLocked(op, false, false, ErrOMLXAsyncLoadTimeout, true)
	return true
}

// settleAsyncOpUnconfirmed atomically records an unconfirmed-load marker for
// the operation's generation (when still live) and releases slot ownership so
// an unwinding panic after a possibly-dispatched load POST neither wedges the
// admission slot nor leaks a tracker goroutine.
func (b *OMLXBackend) settleAsyncOpUnconfirmed(op *omlxAsyncLoadOp) {
	if op == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.asyncOpStillCurrentLocked(op) {
		b.resolveAsyncOpLocked(op, false, false, nil, true)
		return
	}
	b.recordUnconfirmedAsyncTimeoutForRoleLocked(op.served, op.role, op.gen, op.exited)
	b.resolveAsyncOpLocked(op, false, false, ErrOMLXAsyncLoadUnconfirmed, true)
}

func (b *OMLXBackend) lookupUnconfirmedAsyncTimeoutLocked(modelID, served string, expectGen uint64) (string, omlxUnconfirmedAsyncTimeout, bool) {
	return b.lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served, omlxTargetRoleAny, expectGen)
}

func (b *OMLXBackend) lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served string, role omlxTargetRole, expectGen uint64) (string, omlxUnconfirmedAsyncTimeout, bool) {
	if len(b.unconfirmedAsyncTimeouts) == 0 || b.backendClosedLocked() {
		return "", omlxUnconfirmedAsyncTimeout{}, false
	}
	managed := b.isManagedLocked()
	for _, key := range b.modelCandidateKeysForRoleLocked(modelID, served, role) {
		if key == "" {
			continue
		}
		rec, ok := b.unconfirmedAsyncTimeouts[key]
		if !ok {
			continue
		}
		if managed {
			if rec.gen != b.processGeneration || exitedClosed(rec.exited) || b.deliberateStop {
				delete(b.unconfirmedAsyncTimeouts, key)
				continue
			}
			if expectGen != 0 && rec.gen != expectGen {
				continue
			}
		}
		return key, rec, true
	}
	return "", omlxUnconfirmedAsyncTimeout{}, false
}

func (b *OMLXBackend) snapshotUnconfirmedSeqsLocked(expectGen uint64) map[string]uint64 {
	if len(b.unconfirmedAsyncTimeouts) == 0 || b.backendClosedLocked() {
		return nil
	}
	managed := b.isManagedLocked()
	if managed && (b.processGeneration != expectGen || b.deliberateStop) {
		return nil
	}
	var out map[string]uint64
	for key, rec := range b.unconfirmedAsyncTimeouts {
		if managed && (rec.gen != expectGen || exitedClosed(rec.exited)) {
			continue
		}
		if b.hasPendingCancelUnloadLocked(key, key, expectGen) {
			continue
		}
		if out == nil {
			out = make(map[string]uint64, len(b.unconfirmedAsyncTimeouts))
		}
		out[key] = rec.seq
	}
	return out
}

func (b *OMLXBackend) clearUnconfirmedAsyncTimeoutIfSeqLocked(modelOrServed string, role omlxTargetRole, expectGen uint64, observedSeqs map[string]uint64) {
	if len(b.unconfirmedAsyncTimeouts) == 0 || len(observedSeqs) == 0 {
		return
	}
	managed := b.isManagedLocked()
	var keys []string
	if role == omlxTargetRoleAux {
		keys = []string{omlxAsyncRoleKey(modelOrServed, omlxTargetRoleAux)}
	} else {
		keys = []string{omlxAsyncModelKey(modelOrServed), strings.TrimSpace(modelOrServed)}
	}
	for _, key := range keys {
		if key == "" {
			continue
		}
		if b.hasPendingCancelUnloadForRoleLocked(key, key, role, expectGen) {
			continue
		}
		observedSeq, existedBeforeProbe := observedSeqs[key]
		if !existedBeforeProbe || observedSeq == 0 {
			continue
		}
		if cur, ok := b.unconfirmedAsyncTimeouts[key]; ok {
			if cur.seq != observedSeq {
				continue
			}
			if managed && cur.gen != expectGen {
				continue
			}
			delete(b.unconfirmedAsyncTimeouts, key)
		}
	}
}

func (b *OMLXBackend) hasUnconfirmedAsyncLoadTimeout(modelID string, expectGen uint64) bool {
	if b == nil {
		return false
	}
	served, role := b.resolveModelTargetForRole(modelID, omlxTargetRoleAny)
	b.mu.Lock()
	defer b.mu.Unlock()
	_, _, ok := b.lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served, role, expectGen)
	return ok
}

func (b *OMLXBackend) confirmedAsyncLoadLoaded(modelID string, expectGen uint64, expectDone chan struct{}) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	checkOp := func(op *omlxAsyncLoadOp) bool {
		if op == nil || (!op.loaded && !op.settledLoaded) {
			return false
		}
		if expectGen != 0 && op.gen != expectGen {
			return false
		}
		if expectDone != nil && op.done != expectDone {
			return false
		}
		return true
	}
	if op := b.lookupAsyncLoadLocked(modelID); checkOp(op) {
		return true
	}
	wireID := omlxAsyncModelKey(modelID)
	if checkOp(b.lastAsyncOps[wireID]) {
		return true
	}
	if served, ok := b.servedModels[strings.TrimSpace(modelID)]; ok {
		if checkOp(b.lastAsyncOps[omlxAsyncModelKey(served)]) {
			return true
		}
	}
	if expectDone != nil {
		for _, op := range b.lastAsyncOps {
			if checkOp(op) {
				return true
			}
		}
	}
	return false
}

// releaseAsyncAdmission resolves an admitted operation that will not be
// tracked (synchronous completion/failure): joiners wake with the result.
// A loaded result is revalidated against the original generation and
// child exit channel here, so a synchronous success can never acknowledge
// a process that already exited.
func (b *OMLXBackend) releaseAsyncAdmission(op *omlxAsyncLoadOp, loaded bool) {
	if op == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if loaded && !b.asyncOpStillCurrentLocked(op) {
		loaded = false
	}
	b.resolveAsyncOpLocked(op, loaded, false, nil, true)
}

func (b *OMLXBackend) lookupAsyncLoadLocked(modelID string) *omlxAsyncLoadOp {
	wireID := normalizeOMLXWireModelID(modelID)
	for key, op := range b.asyncLoads {
		if op != nil && op.role == omlxTargetRoleAux {
			continue
		}
		if key == wireID || key == modelID || (op != nil && op.served == modelID) {
			return op
		}
	}
	if served, ok := b.servedModels[strings.TrimSpace(modelID)]; ok {
		for key, op := range b.asyncLoads {
			if op != nil && op.role == omlxTargetRoleAux {
				continue
			}
			if key == wireID || (op != nil && op.served == served) {
				return op
			}
		}
	}
	return nil
}

func (b *OMLXBackend) lookupAsyncLoadForRoleLocked(modelID, served string, role omlxTargetRole) *omlxAsyncLoadOp {
	if role == omlxTargetRoleAux {
		return b.asyncLoads[omlxAsyncRoleKey(served, omlxTargetRoleAux)]
	}
	return b.lookupAsyncLoadLocked(modelID)
}

// ProcessGenerationAndExited returns the current process generation and
// the current child exit channel (nil when not running).
func (b *OMLXBackend) ProcessGenerationAndExited() (uint64, chan struct{}) {
	if b == nil {
		return 0, nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.processGeneration, b.exited
}

// AsyncLoadBinding returns the (generation, exited) captured by the
// model's pending or most recently settled async load operation.
func (b *OMLXBackend) AsyncLoadBinding(modelID string) (uint64, chan struct{}, bool) {
	if b == nil {
		return 0, nil, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if op := b.lookupAsyncLoadLocked(modelID); op != nil {
		return op.gen, op.exited, true
	}
	wireID := normalizeOMLXWireModelID(modelID)
	if op, ok := b.lastAsyncOps[wireID]; ok {
		return op.gen, op.exited, true
	}
	if served, ok := b.servedModels[strings.TrimSpace(modelID)]; ok {
		if op, ok2 := b.lastAsyncOps[normalizeOMLXWireModelID(served)]; ok2 {
			return op.gen, op.exited, true
		}
	}
	return 0, nil, false
}

// PendingAsyncLoad reports whether an async load operation is currently
// admitted/accepted for modelID.
func (b *OMLXBackend) PendingAsyncLoad(modelID string) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lookupAsyncLoadLocked(modelID) != nil
}

func isOMLXChatCatalogEntry(entry omlxCatalogEntry, entryID string, role omlxTargetRole, exact bool, knownAuxServed map[string]bool) bool {
	if strings.TrimSpace(entry.ModelType) == "" && strings.TrimSpace(entry.EngineType) == "" {
		if exact && role == omlxTargetRoleChat {
			return true
		}
		if exact && role == omlxTargetRoleAux {
			return false
		}
		if knownAuxServed[entryID] {
			return false
		}
	}
	classified := classifyOMLXModelRole(entry.ModelType, entry.EngineType, entryID)
	return classified == "llm" || classified == "vlm"
}

func selectOMLXCatalogEntry(
	entries []omlxCatalogEntry,
	servedID string,
	role omlxTargetRole,
	knownAuxServed map[string]bool,
) (omlxCatalogEntry, bool) {
	target := strings.TrimSpace(servedID)
	if target == "" {
		return omlxCatalogEntry{}, false
	}
	wireID := normalizeOMLXWireModelID(target)
	targetIsNormalizedWire := wireID != "" && target == wireID

	var (
		best     omlxCatalogEntry
		bestRank int
	)
	for _, entry := range entries {
		entryID := strings.TrimSpace(entry.ID)
		if entryID == "" {
			continue
		}
		exact := entryID == target
		alias := !exact && targetIsNormalizedWire && wireID != "" && normalizeOMLXWireModelID(entryID) == wireID
		if !exact && !alias {
			continue
		}
		isChat := isOMLXChatCatalogEntry(entry, entryID, role, exact, knownAuxServed)
		if alias && knownAuxServed[entryID] {
			isChat = false
		}
		switch role {
		case omlxTargetRoleChat:
			if !exact || !isChat {
				continue
			}
			return entry, true
		case omlxTargetRoleAux:
			if !exact || isChat {
				continue
			}
			return entry, true
		}
		var rank int
		switch {
		case exact && isChat:
			rank = 4
		case exact:
			rank = 3
		case isChat:
			rank = 2
		default:
			rank = 1
		}
		if rank > bestRank {
			best = entry
			bestRank = rank
			if bestRank == 4 {
				break
			}
		}
	}
	return best, bestRank > 0
}

func (b *OMLXBackend) snapshotKnownAuxServedModels() map[string]bool {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.auxServedModels) == 0 {
		return nil
	}
	cp := make(map[string]bool, len(b.auxServedModels))
	for k, v := range b.auxServedModels {
		if v {
			cp[k] = true
		}
	}
	return cp
}

// A catalog-only row or a load in progress cannot settle a queued
// operation, even if the row also reports a provisional loaded flag.
func settledOMLXModelState(
	entries []omlxCatalogEntry,
	servedID string,
	role omlxTargetRole,
	knownAuxServed map[string]bool,
) (loaded, known bool) {
	entry, ok := selectOMLXCatalogEntry(entries, servedID, role, knownAuxServed)
	if !ok || !entry.HasLoadState || entry.IsLoading {
		return false, false
	}
	return entry.Loaded, true
}

// pollModelStatusOutcome executes the single typed status-endpoint probe
// sequence shared by the async load tracker, synchronous unconfirmed
// reconciliation, and unload drain waiter: /v1/models/status, falling back to
// /admin/api/models, and when both explicitly return 404/405/501, /v1/models.
// Transport, decode, or 5xx errors are unresolved, never unsupported.
func (b *OMLXBackend) pollModelStatusOutcome(ctx context.Context, baseURL, servedID string, role omlxTargetRole, expectGen uint64, exited chan struct{}) omlxAsyncPollOutcome {
	knownAuxServed := b.snapshotKnownAuxServedModels()
	entries, _, ok, status1, _ := b.fetchModelsStatusTypedAt(ctx, baseURL, "/v1/models/status")
	if ok {
		loaded, found := settledOMLXModelState(entries, servedID, role, knownAuxServed)
		return omlxAsyncPollOutcome{
			loaded:           loaded,
			found:            found,
			unconfirmedState: classifyUnconfirmedOMLXEntries(entries, servedID, role, knownAuxServed),
		}
	}
	// Guard the fallback GET: a cancelled context or a terminated
	// original binding (generation change, deliberate stop, child
	// exit, backend Close) must never reach the server after Close.
	if ctx.Err() != nil || b.terminationCause(expectGen, exited) != nil {
		return omlxAsyncPollOutcome{}
	}
	entries2, _, ok2, status2, _ := b.fetchModelsStatusTypedAt(ctx, baseURL, "/admin/api/models")
	if ok2 {
		loaded, found := settledOMLXModelState(entries2, servedID, role, knownAuxServed)
		return omlxAsyncPollOutcome{
			loaded:           loaded,
			found:            found,
			unconfirmedState: classifyUnconfirmedOMLXEntries(entries2, servedID, role, knownAuxServed),
		}
	}
	if !isUnsupportedStatusCode(status1) || !isUnsupportedStatusCode(status2) {
		return omlxAsyncPollOutcome{}
	}
	out := omlxAsyncPollOutcome{unsupported: true}
	if ctx.Err() != nil || b.terminationCause(expectGen, exited) != nil {
		return out
	}
	// Dual-unsupported ONLY: inspect legacy /v1/models once. Presence alone
	// never confirms a load; only entries supplying explicit load state count.
	legacyEntries, statusCode, legacyErr := b.listLegacyModelsTypedAt(ctx, baseURL)
	if legacyErr != nil {
		if isUnsupportedStatusCode(statusCode) {
			out.legacyState = legacyStateUnsupported
		} else {
			out.legacyState = legacyStateTransient
		}
		return out
	}
	out.unconfirmedState = classifyUnconfirmedOMLXEntries(legacyEntries, servedID, role, knownAuxServed)
	loaded, known := settledOMLXModelState(legacyEntries, servedID, role, knownAuxServed)
	switch {
	case !known:
		out.legacyState = legacyStateUnknown
	case loaded:
		out.legacyState = legacyStateLoaded
	default:
		out.legacyState = legacyStateIdle
	}
	return out
}

// legacyStateKind classifies one legacy /v1/models validation.
type legacyStateKind int

const (
	// legacyStateUnknown: readable listing without explicit load state
	// for the model (absent, ID-only, or loading). Proves nothing.
	legacyStateUnknown legacyStateKind = iota
	// legacyStateLoaded: explicit loaded=true and not loading.
	legacyStateLoaded
	// legacyStateIdle: explicit loaded=false and not loading. Proves
	// nothing about a QUEUED load (it may still commit); only a
	// standalone unload drain with zero load ownership may accept it.
	legacyStateIdle
	// legacyStateUnsupported: the legacy endpoint itself is permanently
	// unsupported (explicit HTTP 404/405/501).
	legacyStateUnsupported
	// legacyStateTransient: transient read failure (5xx, transport,
	// decode). Unresolved: retry, never publish unsupported and never
	// issue destructive cleanup.
	legacyStateTransient
)

// asyncOpStillCurrentLocked revalidates an operation; caller holds b.mu.
func (b *OMLXBackend) asyncOpStillCurrentLocked(op *omlxAsyncLoadOp) bool {
	if b.processGeneration != op.gen || (b.isManagedLocked() && b.deliberateStop) || b.backendClosedLocked() {
		return false
	}
	if op.baseURL != "" && b.baseURL != op.baseURL {
		return false
	}
	if op.exited != nil {
		select {
		case <-op.exited:
			return false
		default:
		}
	}
	if b.isManagedLocked() && (exitedClosed(b.exited) || (!b.running && b.unexpectedExit)) {
		return false
	}
	return true
}

func (b *OMLXBackend) runAsyncLoadTracker(wireID string, op *omlxAsyncLoadOp) {
	defer b.activeAsyncTrackers.Add(-1)
	// Ownership release is centralized in settleAsyncOp: every exit path
	// publishes a caller-visible result (if none yet) and closes done.
	defer b.settleAsyncOp(op)
	// Active tracking survives transient poll failures, missing rows,
	// unsupported status endpoints, and plain idle observations within the
	// bounded tracking deadline so a queued server-side load cannot race an
	// unload or duplicate admission. Active tracking stops on confirmed
	// terminal loaded, process/generation termination, backend Close, or
	// AsyncLoadTimeout expiry (which leaves an unconfirmed-timeout guard
	// scoped to processGeneration).
	b.mu.Lock()
	basePoll := b.loadPollInterval
	b.mu.Unlock()
	if basePoll <= 0 {
		basePoll = defaultOMLXLoadPollInterval
	}
	maxPoll := maxOMLXLoadPollInterval
	if scaled := basePoll * 8; scaled > 0 && scaled < maxPoll {
		maxPoll = scaled
	}
	if basePoll > maxPoll {
		maxPoll = basePoll
	}
	pollInterval := basePoll
	trackTimeout := b.asyncLoadTimeout()
	parentCtx := op.genCtx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	deadline := time.Now().Add(trackTimeout)
	trackCtx, trackCancel := context.WithDeadline(parentCtx, deadline)
	defer trackCancel()
	deadlineTimer := time.NewTimer(trackTimeout)
	defer deadlineTimer.Stop()

	deadlineExpired := func() bool {
		return parentCtx.Err() == nil && (trackCtx.Err() != nil || !time.Now().Before(deadline))
	}
	expireTracking := func() {
		if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
			b.publishAsyncResult(op, false, false)
			return
		}
		if b.settleAsyncOpTimedOut(op) {
			slog.Warn("local_models.omlx_async_load_tracker_timeout", "model", wireID, "timeout", trackTimeout)
		}
	}
	resolveLoaded := func() {
		if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
			b.publishAsyncResult(op, false, false)
			return
		}
		if deadlineExpired() {
			expireTracking()
			return
		}
		b.mu.Lock()
		if parentCtx.Err() != nil || !b.asyncOpStillCurrentLocked(op) {
			b.resolveAsyncOpLocked(op, false, false, nil, true)
			b.mu.Unlock()
			return
		}
		if trackCtx.Err() != nil || !time.Now().Before(deadline) {
			b.mu.Unlock()
			expireTracking()
			return
		}
		b.resolveAsyncOpLocked(op, true, false, nil, true)
		b.mu.Unlock()
	}

	pollTimer := time.NewTimer(pollInterval)
	pollTimer.Stop()
	defer pollTimer.Stop()

	var (
		poll        *omlxInflightAsyncPoll
		pollUsable  bool
		pollRelease func(completed bool)
	)
	releaseActivePoll := func(completed bool) {
		if pollRelease != nil {
			pollRelease(completed)
			pollRelease = nil
		}
		poll = nil
		pollUsable = false
	}
	defer func() {
		releaseActivePoll(false)
	}()

	exitedCh := op.exited
	genChangedCh := op.genChanged
	cancelAttempted := false
	for {
		if cause := b.terminationCause(op.gen, op.exited); cause != nil || parentCtx.Err() != nil {
			releaseActivePoll(false)
			b.publishAsyncResult(op, false, false)
			return
		}
		if deadlineExpired() {
			releaseActivePoll(false)
			expireTracking()
			return
		}
		// Backend-scoped single-flight poll worker keyed by (canonicalEndpoint,
		// wireID): at most one per-model status poll HTTP call runs at a time
		// across tracker lifecycles and synchronous reconciliation so a
		// non-cooperative RoundTripper ignoring req.Context() cancellation
		// cannot delay AsyncLoadTimeout slot expiry or accumulate blocked GETs.
		if poll == nil {
			var pollErr error
			poll, pollUsable, _, _, pollRelease, pollErr = b.acquireModelStatusPoll(trackCtx, omlxModelPollRequest{
				kind:    omlxModelPollTracker,
				served:  op.served,
				role:    op.role,
				wireID:  wireID,
				gen:     op.gen,
				exited:  op.exited,
				op:      op,
				timeout: defaultOMLXProbeTimeout,
			})
			if pollErr != nil {
				if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
					b.publishAsyncResult(op, false, false)
				} else if deadlineExpired() {
					expireTracking()
				} else {
					b.publishAsyncResult(op, false, false)
				}
				return
			}
		}

		var (
			outcome omlxAsyncPollOutcome
			usable  bool
		)
		select {
		case <-poll.done:
			outcome = poll.outcome
			usable = pollUsable
			releaseActivePoll(true)
		case <-exitedCh:
			releaseActivePoll(false)
			b.publishAsyncResult(op, false, false)
			return
		case <-genChangedCh:
			releaseActivePoll(false)
			b.publishAsyncResult(op, false, false)
			return
		case <-b.backendShutdownCh():
			releaseActivePoll(false)
			b.publishAsyncResult(op, false, false)
			return
		case <-parentCtx.Done():
			releaseActivePoll(false)
			b.publishAsyncResult(op, false, false)
			return
		case <-deadlineTimer.C:
			releaseActivePoll(false)
			if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
				b.publishAsyncResult(op, false, false)
				return
			}
			expireTracking()
			return
		case <-trackCtx.Done():
			releaseActivePoll(false)
			if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
				b.publishAsyncResult(op, false, false)
				return
			}
			expireTracking()
			return
		}
		if !usable {
			continue
		}

		if cause := b.terminationCause(op.gen, op.exited); cause != nil || parentCtx.Err() != nil {
			b.publishAsyncResult(op, false, false)
			return
		}
		if deadlineExpired() {
			expireTracking()
			return
		}
		if outcome.unsupported {
			switch outcome.legacyState {
			case legacyStateLoaded:
				resolveLoaded()
				return
			case legacyStateTransient:
				// Transient legacy read failure (HTTP 5xx, transport,
				// decode): unresolved. Keep polling — never publish
				// unsupported and never issue a destructive
				// cancellation unload on a transient read failure.
			default:
				// Dual-unsupported with a readable legacy listing (or
				// a permanently unsupported legacy endpoint) and no
				// confirmed load: publish the unsupported result to
				// callers but retain active tracking until terminal
				// signal, termination, or tracking deadline. One bounded
				// generation-checked cancellation unload is attempted
				// under backend-level fencing so it can never outlive
				// the unconfirmed marker and tear down a later retry.
				b.publishAsyncResult(op, false, true)
				if !cancelAttempted {
					cancelAttempted = true
					if cancelKey, ok := b.beginCancelUnload(op); ok {
						unloadDone := make(chan struct{}, 1)
						// Use parentCtx (op.genCtx), not trackCtx: if
						// AsyncLoadTimeout expires while the server is still
						// handling the dispatched unload POST, the tracker
						// expires the slot promptly while runAsyncCancelUnload
						// waits for the server's HTTP response (cancelled
						// immediately on Stop/Close/child exit) and fences
						// retries until the unload settles on the server.
						go b.runAsyncCancelUnload(parentCtx, op, cancelKey, unloadDone)
						select {
						case <-unloadDone:
						case <-exitedCh:
							b.publishAsyncResult(op, false, false)
							return
						case <-genChangedCh:
							b.publishAsyncResult(op, false, false)
							return
						case <-b.backendShutdownCh():
							b.publishAsyncResult(op, false, false)
							return
						case <-parentCtx.Done():
							b.publishAsyncResult(op, false, false)
							return
						case <-deadlineTimer.C:
							if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
								b.publishAsyncResult(op, false, false)
								return
							}
							expireTracking()
							return
						case <-trackCtx.Done():
							if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
								b.publishAsyncResult(op, false, false)
								return
							}
							expireTracking()
							return
						}
					}
				}
			}
		} else if outcome.found && outcome.loaded {
			resolveLoaded()
			return
		}
		if deadlineExpired() {
			expireTracking()
			return
		}
		// Missing, not-yet-loaded, transient, or unsupported-unconfirmed:
		// still unresolved. Keep tracking and poll again with capped
		// exponential backoff, waking immediately on child exit, generation
		// change, backend shutdown, or tracking deadline.
		pollTimer.Reset(pollInterval)
		select {
		case <-exitedCh:
			b.publishAsyncResult(op, false, false)
			return
		case <-genChangedCh:
			b.publishAsyncResult(op, false, false)
			return
		case <-b.backendShutdownCh():
			b.publishAsyncResult(op, false, false)
			return
		case <-parentCtx.Done():
			b.publishAsyncResult(op, false, false)
			return
		case <-deadlineTimer.C:
			if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
				b.publishAsyncResult(op, false, false)
				return
			}
			expireTracking()
			return
		case <-trackCtx.Done():
			if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
				b.publishAsyncResult(op, false, false)
				return
			}
			expireTracking()
			return
		case <-pollTimer.C:
			if pollInterval < maxPoll {
				next := pollInterval * 2
				if next <= 0 || next > maxPoll {
					next = maxPoll
				}
				pollInterval = next
			}
		}
	}
}

func (b *OMLXBackend) acquireModelStatusPoll(callerCtx context.Context, req omlxModelPollRequest) (*omlxInflightAsyncPoll, bool, bool, chan struct{}, func(completed bool), error) {
	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return nil, false, false, nil, nil, errOMLXBackendClosed
	}
	if b.processGeneration != req.gen {
		b.mu.Unlock()
		return nil, false, false, nil, nil, errOMLXGenerationChanged
	}
	if b.isManagedLocked() && b.deliberateStop {
		b.mu.Unlock()
		return nil, false, false, nil, nil, errOMLXDeliberateStop
	}
	if exitedClosed(req.exited) {
		b.mu.Unlock()
		return nil, false, false, nil, nil, errOMLXProcessExited
	}
	if callerCtx != nil {
		if err := callerCtx.Err(); err != nil {
			b.mu.Unlock()
			return nil, false, false, nil, nil, err
		}
	}
	if b.genChangedCh == nil {
		b.genChangedCh = make(chan struct{})
	}
	genChangedCh := b.genChangedCh
	baseURL := b.baseURL
	key := omlxAsyncPollKey{endpoint: canonicalOMLXEndpoint(baseURL), wireID: req.wireID}
	if existing := b.inflightAsyncPolls[key]; existing != nil {
		usable := !existing.cancelled && existing.gen == req.gen && existing.matchesRequest(req)
		alreadyCancelled := existing.cancelled
		if usable {
			existing.waiters++
		}
		b.mu.Unlock()
		var once sync.Once
		return existing, usable, alreadyCancelled, genChangedCh, func(completed bool) {
			if !usable {
				return
			}
			once.Do(func() {
				var cancelFn func()
				b.mu.Lock()
				existing.waiters--
				if existing.waiters == 0 && !completed && b.inflightAsyncPolls[key] == existing {
					existing.cancelled = true
					cancelFn = existing.cancel
				}
				b.mu.Unlock()
				if cancelFn != nil {
					cancelFn()
				}
			})
		}, nil
	}
	var parentCtx context.Context
	if req.kind == omlxModelPollTracker && callerCtx != nil {
		parentCtx = callerCtx
	} else {
		parentCtx = b.ensureGenCtxLocked()
		if callerCtx != nil {
			if trace := httptrace.ContextClientTrace(callerCtx); trace != nil {
				parentCtx = httptrace.WithClientTrace(parentCtx, trace)
			}
		}
	}
	pollTimeout := req.timeout
	if pollTimeout <= 0 || pollTimeout > defaultOMLXProbeTimeout {
		pollTimeout = defaultOMLXProbeTimeout
	}
	pollCtx, pDone, err := b.beginAsyncPollLocked(parentCtx, req.gen, pollTimeout)
	if err != nil {
		b.mu.Unlock()
		return nil, false, false, nil, nil, err
	}
	p := &omlxInflightAsyncPoll{
		key:            key,
		kind:           req.kind,
		served:         req.served,
		role:           req.role,
		gen:            req.gen,
		op:             req.op,
		unconfirmedSeq: req.unconfirmedSeq,
		cancelSeq:      req.cancelSeq,
		drainToken:     req.drainToken,
		done:           make(chan struct{}),
		cancel:         pDone,
		waiters:        1,
	}
	if b.inflightAsyncPolls == nil {
		b.inflightAsyncPolls = make(map[omlxAsyncPollKey]*omlxInflightAsyncPoll)
	}
	b.inflightAsyncPolls[key] = p
	b.mu.Unlock()

	go b.runAsyncPollWorker(pollCtx, p, baseURL, req.served, req.role, req.gen, req.exited)

	var once sync.Once
	return p, true, false, genChangedCh, func(completed bool) {
		once.Do(func() {
			var cancelFn func()
			b.mu.Lock()
			p.waiters--
			if p.waiters == 0 && !completed && b.inflightAsyncPolls[key] == p {
				p.cancelled = true
				cancelFn = p.cancel
			}
			b.mu.Unlock()
			if cancelFn != nil {
				cancelFn()
			}
		})
	}, nil
}

func (b *OMLXBackend) runAsyncPollWorker(pollCtx context.Context, p *omlxInflightAsyncPoll, baseURL, served string, role omlxTargetRole, gen uint64, exited chan struct{}) {
	defer p.cancel()
	out := b.pollModelStatusOutcome(pollCtx, baseURL, served, role, gen, exited)
	b.mu.Lock()
	p.outcome = out
	if b.inflightAsyncPolls[p.key] == p {
		delete(b.inflightAsyncPolls, p.key)
	}
	close(p.done)
	b.mu.Unlock()
}

func (b *OMLXBackend) runAsyncCancelUnload(parentCtx context.Context, op *omlxAsyncLoadOp, key omlxCancelUnloadKey, done chan<- struct{}) {
	settled := false
	defer func() {
		b.finishCancelUnload(key, settled)
		done <- struct{}{}
	}()
	settled = b.postModelUnloadBounded(parentCtx, op, key.baseURL)
}

// WaitModelLoadSettled blocks until the caller-visible result of any
// admitted async load for modelID has been published (loaded, unsupported,
// ErrOMLXAsyncLoadTimeout, or failed), the caller's ctx ends, or no async
// operation is pending (synchronous loads settle immediately). Publication
// does not imply confirmed server settlement: an unsupported result leaves
// active tracking retained until a terminal signal, termination, or
// AsyncLoadTimeout expiry, and a tracking timeout records an unconfirmed
// guard for the current process generation so unload paths verify server
// state rather than assuming the queued load terminated.
func (b *OMLXBackend) WaitModelLoadSettled(ctx context.Context, modelID string) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	op := b.lookupAsyncLoadLocked(modelID)
	var reported chan struct{}
	if op != nil {
		reported = op.reported
	}
	b.mu.Unlock()
	if reported == nil {
		return nil
	}
	select {
	case <-reported:
		return nil
	case <-b.backendShutdownCh():
		// Backend Close settles every waiter immediately, even while
		// an HTTP response is still held by the server.
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ensureManagedProcessForLoad is the single shared managed-process
// restart + readiness barrier for all models of this backend: callers
// serialize on restartMu, so a cold start's readiness wait is paid once
// and concurrent model loads queue behind it instead of burning their
// per-model attempts against a not-yet-ready server. It restarts the
// process only for confirmed unexpected exits or persistent (3+)
// consecutive unhealthy reads; attached external servers and deliberate
// stops are excluded and proceed to the HTTP load as before. A deliberate
// Stop landing any time before a replacement spawn aborts the restart
// via the process generation check.
// NeedsManagedRecovery reports whether this managed oMLX backend requires
// process restart and readiness recovery (after an unexpected exit or
// persistent unhealthy state) before live probes, settings writes, or model
// loads execute.
func (b *OMLXBackend) NeedsManagedRecovery() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.isManagedLocked() || b.deliberateStop || b.backendClosedLocked() {
		return false
	}
	return (!b.running && (b.unexpectedExit || exitedClosed(b.exited))) || b.consecutiveUnhealthy >= 3
}

// EnsureManagedProcessReady recovers a managed oMLX backend after an unexpected
// exit or persistent unhealthy state and waits until the replacement process
// generation is healthy and ready to accept requests.
func (b *OMLXBackend) EnsureManagedProcessReady(ctx context.Context) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	return b.ensureManagedProcessForLoad(ctx)
}

func (b *OMLXBackend) ensureManagedProcessForLoad(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.restartMu.Lock()
	defer b.restartMu.Unlock()

	// Re-check caller cancellation immediately after acquiring the
	// shared readiness barrier, before any health probe or lifecycle
	// state is touched.
	if err := ctx.Err(); err != nil {
		return err
	}

	b.mu.Lock()
	managed := strings.TrimSpace(b.cfg.BinaryPath) != ""
	unexpected := b.unexpectedExit
	deliberate := b.deliberateStop
	running := b.running
	persistent := b.consecutiveUnhealthy >= 3
	gen := b.processGeneration
	env := b.startEnv
	b.mu.Unlock()
	if !managed {
		return nil
	}
	if deliberate {
		return errOMLXDeliberateStop
	}
	if !running {
		if !unexpected && !persistent {
			return nil
		}
		if err := b.startInternal(ctx, env, gen, true); err != nil {
			if errors.Is(err, errOMLXGenerationChanged) {
				return err
			}
			if ctx.Err() != nil {
				b.mu.Lock()
				deliberateNow := b.deliberateStop
				b.mu.Unlock()
				if !deliberateNow {
					return ctx.Err()
				}
				return errOMLXDeliberateStop
			}
			b.mu.Lock()
			if b.processGeneration == gen && !b.deliberateStop && !b.running {
				b.unexpectedExit = true
			}
			b.mu.Unlock()
			return fmt.Errorf("restart omlx after unexpected exit: %w", err)
		}
		return b.pollManagedReadyForGen(ctx, gen+1)
	}
	// Process running: when failure is already confirmed persistent (3+
	// consecutive unhealthy reads), run one bounded immediate health probe to
	// allow recovery without restart, then skip pollManagedReady and proceed
	// directly to stopForRecovery so we do not stall restartMu for ReadyTimeout
	// against persistent 503s. For non-persistent states, pollManagedReady
	// probes immediately on iteration 0 under the same ReadyTimeout deadline.
	if persistent {
		b.mu.Lock()
		exitedCh := b.exited
		genChangedCh := b.genChangedCh
		b.mu.Unlock()
		probeDeadline := time.Now().Add(b.readyTimeout())
		probeCtx, probeCancel := context.WithDeadline(ctx, probeDeadline)
		healthy := b.probeHealthyBounded(probeCtx, gen, probeDeadline, exitedCh, genChangedCh)
		matched := false
		if healthy {
			matched = b.clearManagedFailureIfMatching(probeCtx, gen)
		}
		probeCancel()
		if matched {
			return nil
		}
		if healthy {
			b.mu.Lock()
			deliberateNow := b.deliberateStop
			closedNow := b.backendClosedLocked()
			genNow := b.processGeneration
			b.mu.Unlock()
			if deliberateNow {
				return errOMLXDeliberateStop
			}
			if closedNow {
				return errOMLXBackendClosed
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if genNow != gen {
				return errOMLXGenerationChanged
			}
		}
	} else {
		err := b.pollManagedReadyForGen(ctx, gen)
		if err == nil {
			return nil
		}
		if errors.Is(err, errOMLXDeliberateStop) || errors.Is(err, errOMLXGenerationChanged) || errors.Is(err, errOMLXBackendClosed) {
			return err
		}
	}
	// Still unhealthy after the readiness window (or already confirmed
	// persistently unhealthy): restart a hung process only when failure is
	// persistent/confirmed AND the generation captured before health probing is
	// still active; otherwise reject cross-generation recovery.
	b.mu.Lock()
	needsRestart := b.unexpectedExit || b.consecutiveUnhealthy >= 3
	deliberateNow := b.deliberateStop
	closedNow := b.backendClosedLocked()
	genNow := b.processGeneration
	b.mu.Unlock()
	if deliberateNow {
		return errOMLXDeliberateStop
	}
	if closedNow {
		return errOMLXBackendClosed
	}
	if genNow != gen {
		return errOMLXGenerationChanged
	}
	if ctx.Err() != nil {
		// Caller cancellation during readiness or health check: propagate it
		// directly — never count it as persistent server failure and never
		// recovery-stop the shared process.
		return ctx.Err()
	}
	if !needsRestart {
		return errors.New("omlx managed process not ready")
	}
	// Private generation-checked stop: never public Stop(), never an
	// unconditional deliberateStop clear. Pass gen captured before health
	// probing so a newer healthy generation can never be killed.
	genAfterStop, stopped, stopErr := b.stopForRecovery(ctx, gen)
	if !stopped {
		return errOMLXGenerationChanged
	}
	// The private recovery stop transitioned deliberateStop. Before ANY
	// cancellation return, clear that flag while this recovery still
	// owns it (generation still at the recovery stamp, no external
	// Stop/Close raced in): returning ctx.Err() with the still-owned
	// private flag set would poison every later live load as
	// deliberately stopped even though no external stop ever happened.
	b.mu.Lock()
	externalRaced := (b.externalStopGen != 0 && b.externalStopGen >= genAfterStop) || b.backendClosedLocked()
	stillOwned := b.processGeneration == genAfterStop && b.recoveryStopGen == genAfterStop && !externalRaced
	if stillOwned {
		b.deliberateStop = false
	}
	b.mu.Unlock()
	if externalRaced {
		// An external Stop()/Close() raced the recovery stop: keep
		// its deliberate intent intact and surface it.
		return errOMLXDeliberateStop
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if stopErr != nil {
		return stopErr
	}
	b.mu.Lock()
	if b.processGeneration != genAfterStop || b.externalStopGen == genAfterStop {
		b.mu.Unlock()
		return errOMLXGenerationChanged
	}
	b.deliberateStop = false
	b.mu.Unlock()
	if err := b.startInternal(ctx, env, genAfterStop, true); err != nil {
		if errors.Is(err, errOMLXGenerationChanged) {
			return err
		}
		b.mu.Lock()
		if b.processGeneration == genAfterStop && !b.deliberateStop && !b.running {
			b.unexpectedExit = true
			b.consecutiveUnhealthy = 3
		}
		b.mu.Unlock()
		return fmt.Errorf("restart omlx after persistent unhealthy: %w", err)
	}
	return b.pollManagedReadyForGen(ctx, genAfterStop+1)
}

// cancellationCause maps a transport/context POST failure to the typed
// cancellation when a deliberate stop or generation change caused it.
func (b *OMLXBackend) cancellationCause(expectGen uint64) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if strings.TrimSpace(b.cfg.BinaryPath) == "" {
		return nil
	}
	if b.deliberateStop {
		return errOMLXDeliberateStop
	}
	if b.processGeneration != expectGen {
		return errOMLXGenerationChanged
	}
	return nil
}

func (b *OMLXBackend) terminationCauseLocked(expectGen uint64, exited chan struct{}) error {
	if b.isManagedLocked() {
		if b.deliberateStop {
			return errOMLXDeliberateStop
		}
		if b.processGeneration != expectGen {
			return errOMLXGenerationChanged
		}
		if b.backendClosedLocked() {
			return errOMLXBackendClosed
		}
		if exitedClosed(exited) || exitedClosed(b.exited) || (!b.running && b.unexpectedExit) {
			return errOMLXProcessExited
		}
		return nil
	}
	// Attached mode has no child process, but Stop/Close still
	// advance the generation: a mismatch means the operation's
	// backend epoch ended.
	if b.processGeneration != expectGen {
		return errOMLXGenerationChanged
	}
	if b.backendClosedLocked() {
		return errOMLXBackendClosed
	}
	if exitedClosed(exited) {
		return errOMLXProcessExited
	}
	return nil
}

// terminationCause reports typed process termination for an operation:
// deliberate stop, generation change, or the original child exit channel
// closing. It takes precedence over every other poll result (including
// unsupported status), so a cancellation can never be masked as a
// retryable failure. Attached backends (no managed process) never report
// termination here.
func (b *OMLXBackend) terminationCause(expectGen uint64, exited chan struct{}) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.terminationCauseLocked(expectGen, exited)
}

func (b *OMLXBackend) terminationCauseForBaseURL(expectGen uint64, exited chan struct{}, expectBaseURL string) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if cause := b.terminationCauseLocked(expectGen, exited); cause != nil {
		return cause
	}
	if expectBaseURL != "" && b.baseURL != expectBaseURL {
		return errOMLXGenerationChanged
	}
	return nil
}

func exitedClosed(exited chan struct{}) bool {
	if exited == nil {
		return false
	}
	select {
	case <-exited:
		return true
	default:
		return false
	}
}

// clearManagedFailureIfMatching clears unexpectedExit and consecutiveUnhealthy
// ONLY when ctx is still active and the managed process is still running on the
// expected generation without a deliberate stop or backend shutdown. This
// prevents a stale or cancelled health probe (for example where /health
// succeeded before child exit or cancellation hit /admin/api/activity) from
// wiping unexpectedExit and suppressing recovery restarts.
func (b *OMLXBackend) clearManagedFailureIfMatching(ctx context.Context, expectGen uint64) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if ctx != nil && ctx.Err() != nil {
		return false
	}
	if !b.running || b.deliberateStop || b.backendClosedLocked() || b.processGeneration != expectGen || exitedClosed(b.exited) {
		return false
	}
	b.unexpectedExit = false
	b.consecutiveUnhealthy = 0
	return true
}

func (b *OMLXBackend) pollManagedReadyCallerCancelled(ctx context.Context, expectGen uint64) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.deliberateStop {
		return errOMLXDeliberateStop
	}
	if b.backendClosedLocked() {
		return errOMLXBackendClosed
	}
	if b.processGeneration != expectGen {
		return errOMLXGenerationChanged
	}
	if b.running {
		// Caller cancellation while the child is alive and the backend is not
		// stopped: propagate the caller's cancellation WITHOUT marking
		// persistent failure — recovery must never kill a healthy shared
		// process (and its other loaded models) for one caller's cancelled
		// readiness probe.
		return ctx.Err()
	}
	b.unexpectedExit = true
	b.consecutiveUnhealthy = 3
	return ctx.Err()
}

func (b *OMLXBackend) pollManagedReadyTimedOut(expectGen uint64) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.deliberateStop {
		return errOMLXDeliberateStop
	}
	if b.backendClosedLocked() {
		return errOMLXBackendClosed
	}
	if b.processGeneration != expectGen {
		return errOMLXGenerationChanged
	}
	b.unexpectedExit = true
	b.consecutiveUnhealthy = 3
	return errors.New("omlx did not become healthy after restart")
}

// acquireHealthProbe returns the single in-flight health probe for gen or
// launches one if none is currently running for gen. This caps blocked health
// probes at 1 per processGeneration across serial readiness waits and
// cancelled loads even when a custom RoundTripper ignores req.Context()
// cancellation, without deadlocking a newly spawned generation behind a dead
// generation's probe. usable is true only when the probe has not been
// cancelled.
func (b *OMLXBackend) acquireHealthProbe(ctx context.Context, gen uint64, deadline time.Time) (*omlxInflightHealthProbe, bool, func(completed bool)) {
	b.mu.Lock()
	if existing := b.inflightHealthProbes[gen]; existing != nil {
		usable := !existing.cancelled
		if usable {
			existing.waiters++
		}
		b.mu.Unlock()
		var once sync.Once
		return existing, usable, func(completed bool) {
			if !usable {
				return
			}
			once.Do(func() {
				var cancelFn context.CancelFunc
				b.mu.Lock()
				existing.waiters--
				if existing.waiters == 0 && !completed && b.inflightHealthProbes[gen] == existing {
					existing.cancelled = true
					cancelFn = existing.cancel
				}
				b.mu.Unlock()
				if cancelFn != nil {
					cancelFn()
				}
			})
		}
	}
	parentCtx := b.ensureGenCtxLocked()
	if trace := httptrace.ContextClientTrace(ctx); trace != nil {
		parentCtx = httptrace.WithClientTrace(parentCtx, trace)
	}
	pCtx, pCancel := context.WithDeadline(parentCtx, deadline)
	p := &omlxInflightHealthProbe{
		gen:     gen,
		done:    make(chan struct{}),
		cancel:  pCancel,
		waiters: 1,
	}
	if b.inflightHealthProbes == nil {
		b.inflightHealthProbes = make(map[uint64]*omlxInflightHealthProbe)
	}
	b.inflightHealthProbes[gen] = p
	b.mu.Unlock()

	go func() {
		healthy := b.Healthy(pCtx)
		pCancel()
		b.mu.Lock()
		p.healthy = healthy
		if b.inflightHealthProbes[gen] == p {
			delete(b.inflightHealthProbes, gen)
		}
		close(p.done)
		b.mu.Unlock()
	}()

	var once sync.Once
	return p, true, func(completed bool) {
		once.Do(func() {
			var cancelFn context.CancelFunc
			b.mu.Lock()
			p.waiters--
			if p.waiters == 0 && !completed && b.inflightHealthProbes[gen] == p {
				p.cancelled = true
				cancelFn = p.cancel
			}
			b.mu.Unlock()
			if cancelFn != nil {
				cancelFn()
			}
		})
	}
}

// probeHealthyBounded runs a single health check via the generation's
// single-flight probe slot so callers return promptly at deadline, ctx cancel,
// child exit, or generation change without accumulating blocked goroutines
// when a custom RoundTripper ignores req.Context() cancellation.
func (b *OMLXBackend) probeHealthyBounded(ctx context.Context, gen uint64, deadline time.Time, exitedCh, genChangedCh chan struct{}) bool {
	if ctx.Err() != nil || !time.Now().Before(deadline) {
		return false
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return false
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	for {
		if ctx.Err() != nil || !time.Now().Before(deadline) {
			return false
		}
		probe, usable, release := b.acquireHealthProbe(ctx, gen, deadline)
		select {
		case <-probe.done:
			release(true)
			if !usable {
				continue
			}
			return probe.healthy && ctx.Err() == nil && !time.Now().After(deadline)
		case <-exitedCh:
			release(false)
			return false
		case <-genChangedCh:
			release(false)
			return false
		case <-b.backendShutdownCh():
			release(false)
			return false
		case <-ctx.Done():
			release(false)
			return false
		case <-timer.C:
			release(false)
			return false
		}
	}
}

// pollManagedReady waits boundedly (ReadyTimeout, default 45s, or ctx) for the
// current managed process generation to report healthy. Caller holds restartMu.
func (b *OMLXBackend) pollManagedReady(ctx context.Context) error {
	b.mu.Lock()
	gen0 := b.processGeneration
	b.mu.Unlock()
	return b.pollManagedReadyForGen(ctx, gen0)
}

// pollManagedReadyForGen waits boundedly (ReadyTimeout, default 45s, or ctx)
// for process generation gen0 to report healthy. At most one health probe runs
// in flight per backend via acquireHealthProbe so a custom RoundTripper that
// ignores req.Context() cancellation cannot stall past ReadyTimeout or
// accumulate blocked probe goroutines across serial waits or cancelled loads.
// Every failure write checks b.processGeneration == gen0 under b.mu so a stale
// probe never marks or kills a newer generation.
func (b *OMLXBackend) pollManagedReadyForGen(ctx context.Context, gen0 uint64) error {
	b.mu.Lock()
	readyPoll := b.readyPollInterval
	exitedCh := b.exited
	genChangedCh := b.genChangedCh
	b.mu.Unlock()
	readyTimeout := b.readyTimeout()
	if readyPoll <= 0 {
		readyPoll = defaultOMLXReadyPollInterval
	}
	readyDeadline := time.Now().Add(readyTimeout)
	readyCtx, readyCancel := context.WithDeadline(ctx, readyDeadline)
	defer readyCancel()
	readyTimer := time.NewTimer(readyTimeout)
	defer readyTimer.Stop()
	ticker := time.NewTicker(readyPoll)
	defer ticker.Stop()

	var (
		probe        *omlxInflightHealthProbe
		probeUsable  bool
		probeRelease func(completed bool)
	)
	releaseActiveProbe := func(completed bool) {
		if probeRelease != nil {
			probeRelease(completed)
			probeRelease = nil
		}
		probe = nil
		probeUsable = false
	}
	defer func() {
		releaseActiveProbe(false)
	}()

	checkProcessState := func() error {
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.deliberateStop {
			return errOMLXDeliberateStop
		}
		if b.backendClosedLocked() {
			return errOMLXBackendClosed
		}
		if b.processGeneration != gen0 {
			return errOMLXGenerationChanged
		}
		if !b.running {
			b.unexpectedExit = true
			b.consecutiveUnhealthy = 3
			return errors.New("omlx process exited during restart")
		}
		return nil
	}

	for {
		if err := checkProcessState(); err != nil {
			return err
		}
		if ctx.Err() != nil {
			return b.pollManagedReadyCallerCancelled(ctx, gen0)
		}
		if readyCtx.Err() != nil || !time.Now().Before(readyDeadline) {
			return b.pollManagedReadyTimedOut(gen0)
		}
		if probe == nil {
			probe, probeUsable, probeRelease = b.acquireHealthProbe(ctx, gen0, readyDeadline)
		}
		select {
		case <-probe.done:
			healthy := probe.healthy
			usable := probeUsable
			releaseActiveProbe(true)
			if !usable {
				continue
			}
			if healthy && readyCtx.Err() == nil && !time.Now().After(readyDeadline) {
				if b.clearManagedFailureIfMatching(readyCtx, gen0) {
					return nil
				}
			}
		case <-exitedCh:
			if err := checkProcessState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-genChangedCh:
			if err := checkProcessState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-b.backendShutdownCh():
			return errOMLXBackendClosed
		case <-ctx.Done():
			return b.pollManagedReadyCallerCancelled(ctx, gen0)
		case <-readyTimer.C:
			if ctx.Err() != nil {
				return b.pollManagedReadyCallerCancelled(ctx, gen0)
			}
			return b.pollManagedReadyTimedOut(gen0)
		}

		if err := checkProcessState(); err != nil {
			return err
		}
		if ctx.Err() != nil {
			return b.pollManagedReadyCallerCancelled(ctx, gen0)
		}
		if readyCtx.Err() != nil || !time.Now().Before(readyDeadline) {
			return b.pollManagedReadyTimedOut(gen0)
		}
		select {
		case <-exitedCh:
			if err := checkProcessState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-genChangedCh:
			if err := checkProcessState(); err != nil {
				return err
			}
			return errOMLXGenerationChanged
		case <-b.backendShutdownCh():
			return errOMLXBackendClosed
		case <-ctx.Done():
			return b.pollManagedReadyCallerCancelled(ctx, gen0)
		case <-readyTimer.C:
			if ctx.Err() != nil {
				return b.pollManagedReadyCallerCancelled(ctx, gen0)
			}
			return b.pollManagedReadyTimedOut(gen0)
		case <-ticker.C:
		}
	}
}

// beginManagedRequest atomically validates shutdown, deliberate stop,
// processGeneration, child exit state, and baseURL under b.mu, then registers
// a generation-scoped cancellable child context and returns the validated
// baseURL. The returned done func unregisters and cancels the child context.
func (b *OMLXBackend) beginManagedRequest(
	ctx context.Context,
	expectGen uint64,
	requireGen bool,
	expectExited chan struct{},
	expectBaseURL string,
) (context.Context, string, func(), error) {
	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return nil, "", nil, errOMLXBackendClosed
	}
	if b.isManagedLocked() && b.deliberateStop {
		b.mu.Unlock()
		return nil, "", nil, errOMLXDeliberateStop
	}
	// Generation fencing applies in attached mode too when the caller
	// demands an exact generation (Stop/Close advance it there as well).
	if requireGen && b.processGeneration != expectGen {
		b.mu.Unlock()
		return nil, "", nil, errOMLXGenerationChanged
	}
	if exitedClosed(expectExited) || (b.isManagedLocked() && (exitedClosed(b.exited) || (!b.running && b.unexpectedExit))) {
		b.mu.Unlock()
		return nil, "", nil, errOMLXProcessExited
	}
	baseURL := b.baseURL
	if expectBaseURL != "" && baseURL != expectBaseURL {
		b.mu.Unlock()
		return nil, "", nil, errOMLXGenerationChanged
	}
	if ctx.Err() != nil {
		b.mu.Unlock()
		return nil, "", nil, ctx.Err()
	}
	if b.inflightCancels == nil {
		b.inflightCancels = make(map[uint64]omlxInflightCancel)
	}
	b.nextInflightID++
	id := b.nextInflightID
	regGen := b.processGeneration
	childCtx, cancel := context.WithCancel(ctx)
	childCtx = withManagedRequestCancelGuard(childCtx)
	b.inflightCancels[id] = omlxInflightCancel{gen: regGen, cancel: cancel}
	b.mu.Unlock()
	var once sync.Once
	done := func() {
		once.Do(func() {
			b.mu.Lock()
			delete(b.inflightCancels, id)
			b.mu.Unlock()
			cancel()
		})
	}
	return childCtx, baseURL, done, nil
}

// beginCurrentManagedRequest atomically captures (processGeneration, exited,
// baseURL) and registers a generation-scoped cancellable request context under
// a single b.mu lock acquisition.
func (b *OMLXBackend) beginCurrentManagedRequest(ctx context.Context) (context.Context, uint64, chan struct{}, string, func(), error) {
	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return nil, 0, nil, "", nil, errOMLXBackendClosed
	}
	if b.isManagedLocked() {
		if b.deliberateStop {
			b.mu.Unlock()
			return nil, 0, nil, "", nil, errOMLXDeliberateStop
		}
		if exitedClosed(b.exited) || (!b.running && b.unexpectedExit) {
			b.mu.Unlock()
			return nil, 0, nil, "", nil, errOMLXProcessExited
		}
	}
	if ctx.Err() != nil {
		b.mu.Unlock()
		return nil, 0, nil, "", nil, ctx.Err()
	}
	expectGen := b.processGeneration
	exited := b.exited
	baseURL := b.baseURL
	if b.inflightCancels == nil {
		b.inflightCancels = make(map[uint64]omlxInflightCancel)
	}
	b.nextInflightID++
	id := b.nextInflightID
	childCtx, cancel := context.WithCancel(ctx)
	childCtx = withManagedRequestCancelGuard(childCtx)
	b.inflightCancels[id] = omlxInflightCancel{gen: expectGen, cancel: cancel}
	b.mu.Unlock()
	var once sync.Once
	done := func() {
		once.Do(func() {
			b.mu.Lock()
			delete(b.inflightCancels, id)
			b.mu.Unlock()
			cancel()
		})
	}
	return childCtx, expectGen, exited, baseURL, done, nil
}

// beginLoadPostRequest atomically validates caller context, processGeneration,
// child exit state, ownership, and baseURL under b.mu, builds and validates
// the target loopback endpoint, registers a generation-scoped cancellable
// child context, and marks op.possiblyDispatched so external Stop() records an
// unconfirmed marker only once an actual load POST is about to be dispatched.
func (b *OMLXBackend) beginLoadPostRequest(ctx context.Context, op *omlxAsyncLoadOp, pathSuffix string) (context.Context, string, func(), error) {
	if op == nil {
		return nil, "", nil, errOMLXGenerationChanged
	}
	if err := ctx.Err(); err != nil {
		if cause := b.terminationCauseForBaseURL(op.gen, op.exited, op.baseURL); cause != nil {
			return nil, "", nil, cause
		}
		return nil, "", nil, err
	}
	b.mu.Lock()
	if b.backendClosedLocked() {
		b.mu.Unlock()
		return nil, "", nil, errOMLXBackendClosed
	}
	if b.isManagedLocked() && b.deliberateStop {
		b.mu.Unlock()
		return nil, "", nil, errOMLXDeliberateStop
	}
	if b.processGeneration != op.gen {
		b.mu.Unlock()
		return nil, "", nil, errOMLXGenerationChanged
	}
	if exitedClosed(op.exited) || (b.isManagedLocked() && (exitedClosed(b.exited) || (!b.running && b.unexpectedExit))) {
		b.mu.Unlock()
		return nil, "", nil, errOMLXProcessExited
	}
	if op.ownershipDone {
		b.mu.Unlock()
		return nil, "", nil, errOMLXGenerationChanged
	}
	baseURL := b.baseURL
	if op.baseURL != "" && baseURL != op.baseURL {
		b.mu.Unlock()
		return nil, "", nil, errOMLXGenerationChanged
	}
	endpoint := baseURL + pathSuffix
	if validatedLoopbackURL(endpoint) == "" {
		b.mu.Unlock()
		return nil, "", nil, errors.New("refusing non-loopback omlx lifecycle request")
	}
	if b.inflightCancels == nil {
		b.inflightCancels = make(map[uint64]omlxInflightCancel)
	}
	b.nextInflightID++
	id := b.nextInflightID
	childCtx, cancel := context.WithCancel(ctx)
	childCtx = withManagedRequestCancelGuard(childCtx)
	b.inflightCancels[id] = omlxInflightCancel{gen: op.gen, cancel: cancel}
	op.possiblyDispatched = true
	b.mu.Unlock()
	var once sync.Once
	done := func() {
		once.Do(func() {
			b.mu.Lock()
			delete(b.inflightCancels, id)
			b.mu.Unlock()
			cancel()
		})
	}
	return childCtx, endpoint, done, nil
}

// beginAsyncPollLocked registers one bounded poll context with the backend
// in-flight cancellation mechanism: Stop/Close/child exit cancels it
// immediately (even while the HTTP response is held), and admission checks
// generation and shutdown under b.mu for BOTH managed and attached backends.
// Caller holds b.mu.
func (b *OMLXBackend) beginAsyncPollLocked(parentCtx context.Context, expectGen uint64, timeout time.Duration) (context.Context, func(), error) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	if b.backendClosedLocked() {
		return nil, nil, errOMLXBackendClosed
	}
	if b.processGeneration != expectGen {
		return nil, nil, errOMLXGenerationChanged
	}
	if b.isManagedLocked() {
		if b.deliberateStop {
			return nil, nil, errOMLXDeliberateStop
		}
		if exitedClosed(b.exited) || (!b.running && b.unexpectedExit) {
			return nil, nil, errOMLXProcessExited
		}
	}
	if err := parentCtx.Err(); err != nil {
		return nil, nil, err
	}
	if timeout <= 0 {
		timeout = defaultOMLXProbeTimeout
	}
	if b.inflightCancels == nil {
		b.inflightCancels = make(map[uint64]omlxInflightCancel)
	}
	b.nextInflightID++
	id := b.nextInflightID
	pollCtx, cancel := context.WithTimeout(parentCtx, timeout)
	pollCtx = withManagedRequestCancelGuard(pollCtx)
	b.inflightCancels[id] = omlxInflightCancel{gen: expectGen, cancel: cancel}
	var once sync.Once
	done := func() {
		once.Do(func() {
			b.mu.Lock()
			delete(b.inflightCancels, id)
			b.mu.Unlock()
			cancel()
		})
	}
	return pollCtx, done, nil
}

func (b *OMLXBackend) targetPlatform() (string, string) {
	goos, goarch := runtime.GOOS, runtime.GOARCH
	if b != nil {
		b.mu.Lock()
		if b.goosOverride != "" {
			goos = b.goosOverride
		}
		if b.goarchOverride != "" {
			goarch = b.goarchOverride
		}
		b.mu.Unlock()
	}
	return goos, goarch
}

func (b *OMLXBackend) cancelInflightRequestsLocked() {
	for id, entry := range b.inflightCancels {
		entry.cancel()
		delete(b.inflightCancels, id)
	}
}

func (b *OMLXBackend) cancelInflightRequestsForGenerationLocked(targetGen uint64) {
	for id, entry := range b.inflightCancels {
		if targetGen == 0 || entry.gen == targetGen {
			entry.cancel()
			delete(b.inflightCancels, id)
		}
	}
}

func (b *OMLXBackend) cancelStaleInflightRequestsLocked() {
	for id, entry := range b.inflightCancels {
		if entry.gen != b.processGeneration {
			entry.cancel()
			delete(b.inflightCancels, id)
		}
	}
}

// LoadModel loads a standby oMLX model into unified memory via
// POST /admin/api/models/{id}/load, falling back to POST /v1/models/{id}/load
// when the admin endpoint returns HTTP 401 or 404.
func (b *OMLXBackend) LoadModel(ctx context.Context, modelID string) error {
	return b.loadModelWithRole(ctx, modelID, omlxTargetRoleAny)
}

// LoadAuxiliaryModel loads an auxiliary (embedding, reranker, decision) oMLX
// model in the auxiliary role namespace without colliding with any chat wire ID.
func (b *OMLXBackend) LoadAuxiliaryModel(ctx context.Context, modelID string) error {
	return b.loadModelWithRole(ctx, modelID, omlxTargetRoleAux)
}

func (b *OMLXBackend) loadModelWithRole(ctx context.Context, modelID string, requestedRole omlxTargetRole) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	// Caller cancellation BEFORE entry must never be mistaken for a
	// server health failure: return before touching readiness probes,
	// failure counters, or process lifecycle state (a shared healthy
	// child serving other loaded models must survive untouched).
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := b.verifyExpectedTuningEpoch(ctx); err != nil {
		return err
	}
	if err := b.ensureManagedProcessForLoad(ctx); err != nil {
		return err
	}
	if err := b.verifyExpectedTuningEpoch(ctx); err != nil {
		return err
	}
	served, role := b.resolveModelTargetForRole(modelID, requestedRole)
	if served == "" {
		return errors.New("omlx load requires a model ID")
	}

	// If an earlier HTTP 202 async load for this same model timed out
	// unconfirmed in the same server process, verify live status first and
	// block submitting a duplicate load while it remains unresolved.
	b.mu.Lock()
	expectGen := b.processGeneration
	exitedAtEntry := b.exited
	entryBaseURL := b.baseURL
	b.mu.Unlock()
	reconcileState, _, reconcileErr := b.reconcileUnconfirmedAsyncTimeout(ctx, modelID, served, role, expectGen, exitedAtEntry)
	if reconcileErr != nil {
		return reconcileErr
	}
	if reconcileState == omlxUnconfirmedStateCommitted {
		slot := asyncBindingSlotFromCtx(ctx)
		if cause := b.terminationCauseForBaseURL(expectGen, exitedAtEntry, entryBaseURL); cause != nil {
			return cause
		}
		if err := b.verifyExpectedTuningEpoch(ctx); err != nil {
			return err
		}
		if slot != nil {
			done := make(chan struct{})
			close(done)
			slot.gen, slot.exited, slot.done = expectGen, exitedAtEntry, done
		}
		if role != omlxTargetRoleChat {
			b.setCachedEmbeddingState(served, "loaded")
		}
		return nil
	}

	// Single admission BEFORE POST: atomically binds (gen, exited, baseURL)
	// under b.mu. Joiners wait on the existing operation instead of issuing a
	// second HTTP load.
	op, joined, admitErr := b.admitAsyncLoad(ctx, served, role)
	if admitErr != nil {
		return admitErr
	}
	if joined {
		// Joiners consume the ONE validated result published by the
		// sole settlement tracker, independent of this caller's
		// context lifetime; termination takes precedence at join time.
		if err := b.awaitAsyncResult(ctx, op); err != nil {
			return err
		}
		if err := b.verifyExpectedTuningEpoch(ctx); err != nil {
			return err
		}
		if role != omlxTargetRoleChat {
			b.setCachedEmbeddingState(served, "loaded")
		}
		return nil
	}

	// Panic-safe load-slot cleanup: if any transport/callback panics before
	// op is explicitly released or handed to the settlement tracker, release
	// cleanly when the load POST was proven unsent (pre-load GET/PUT or
	// pre-write standard transport), or convert to an unconfirmed marker and
	// release the active slot when a load POST may have been dispatched, then
	// allow the panic to propagate untouched.
	opHandled := false
	var postDispatched atomic.Bool
	defer func() {
		if opHandled {
			return
		}
		if !postDispatched.Load() {
			b.clearExternalStopMarkerIfUnaccepted(op)
			b.releaseAsyncAdmission(op, false)
			return
		}
		b.settleAsyncOpUnconfirmed(op)
	}()
	releaseOp := func(loaded bool) {
		opHandled = true
		b.releaseAsyncAdmission(op, loaded)
	}
	acceptOp := func() {
		opHandled = true
		b.acceptAsyncLoad(op)
	}

	b.mu.Lock()
	cfgModelType := b.configModelTypes[served]
	if cfgModelType == "" {
		cfgModelType = b.configModelTypes[strings.TrimSpace(modelID)]
	}
	alreadyAttemptedA8 := b.attemptedA8Models[served]
	b.mu.Unlock()
	goos, goarch := b.targetPlatform()
	if !alreadyAttemptedA8 && goos == "darwin" && goarch == "arm64" && IsOMLXA8PrefillEligibleModel(served, cfgModelType) {
		func() {
			tuneBaseCtx, tuneBaseCancel := context.WithTimeout(ctx, defaultOMLXSettingsTimeout)
			defer tuneBaseCancel()
			tuneReqCtx, boundBaseURL, tuneReqDone, guardErr := b.beginManagedRequest(tuneBaseCtx, op.gen, true, op.exited, op.baseURL)
			if guardErr != nil {
				return
			}
			defer tuneReqDone()
			_ = b.ensureA8PrefillForBoundGen(tuneReqCtx, served, cfgModelType, goos, goarch, b.resolveHostCPUBrandString(), op.gen, op.exited, boundBaseURL, true)
		}()
	}

	escaped := url.PathEscape(served)
	// ONE dispatch-aware failure handler shared by the primary admin
	// POST and the 401/404 fallback POST. Order matters: termination of
	// the original generation (deliberate stop, replacement, child
	// exit, backend Close) releases immediately; a PROVEN unsent
	// request (cancelled before dispatch, or standard transport failed
	// before writing headers) also releases cleanly so fresh retries
	// succeed with zero polls; a possibly-sent request whose response
	// was lost (caller cancellation mid-POST or client timeout with a
	// live parent context) publishes failure once and RETAINS the
	// original op under the tracker until terminal confirmation or
	// termination — releasing there would let an unload succeed that
	// the queued load then undoes, and forbid duplicate admissions.
	handleLoadPostError := func(dispatched bool) error {
		if !dispatched {
			b.clearExternalStopMarkerIfUnaccepted(op)
		}
		if cause := b.terminationCauseForBaseURL(op.gen, op.exited, op.baseURL); cause != nil {
			releaseOp(false)
			return cause
		}
		if !dispatched {
			releaseOp(false)
			return errors.New("omlx load request failed")
		}
		b.publishAsyncResult(op, false, false)
		acceptOp()
		return errors.New("omlx load request failed")
	}
	// Pre-dispatch guard immediately before EACH POST (also after the
	// settings/prefill PUT above): a context cancelled before dispatch
	// never reaches the server, so release cleanly instead of retaining
	// an admission no POST backs — fresh retries must not join it.
	prePostGuard := func() error {
		if cause := b.terminationCauseForBaseURL(op.gen, op.exited, op.baseURL); cause != nil {
			releaseOp(false)
			return cause
		}
		if ctx.Err() != nil {
			releaseOp(false)
			return ctx.Err()
		}
		if err := b.verifyExpectedTuningEpoch(ctx); err != nil {
			releaseOp(false)
			return err
		}
		return nil
	}
	runLoadPost := func(pathSuffix string) (statusCode int, dispatched bool, guardErr, postErr error) {
		postDispatched.Store(false)
		reqCtx, endpoint, reqDone, err := b.beginLoadPostRequest(ctx, op, pathSuffix)
		if err != nil {
			return 0, false, err, nil
		}
		defer reqDone()
		statusCode, dispatched, postErr = b.postModelLifecycleTracked(reqCtx, b.loadClient, endpoint, &postDispatched)
		return statusCode, dispatched, nil, postErr
	}
	if err := prePostGuard(); err != nil {
		return err
	}
	// EVERY POST (admin and the 401/404 fallback, managed and external) is
	// fenced by the same deliberate-stop + generation + baseURL check,
	// registered so Stop/Close/crash cancels it in flight, and only marked
	// possiblyDispatched right before the load POST itself is dispatched.
	statusCode, dispatched, guardErr, err := runLoadPost("/admin/api/models/" + escaped + "/load")
	if guardErr != nil {
		releaseOp(false)
		return guardErr
	}
	if err != nil {
		return handleLoadPostError(dispatched)
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusNotFound {
		// Admin load returned 401/404 without accepting a load; clear
		// possiblyDispatched and any external-stop marker from this rejected
		// attempt until the fallback POST itself is ready.
		postDispatched.Store(false)
		b.mu.Lock()
		op.possiblyDispatched = false
		b.clearExternalStopMarkerLocked(op)
		b.mu.Unlock()
		if err := prePostGuard(); err != nil {
			return err
		}
		statusCode, dispatched, guardErr, err = runLoadPost("/v1/models/" + escaped + "/load")
		if guardErr != nil {
			releaseOp(false)
			return guardErr
		}
		if err != nil {
			return handleLoadPostError(dispatched)
		}
	}
	if statusCode == http.StatusAccepted {
		// Retain ownership of the accepted async operation beyond this
		// caller's context: a queued load reporting loaded:false is NOT
		// settlement. The tracker confirms terminal completion; unload
		// paths wait for it before corrective unload.
		acceptOp()
		// The tracker is the SOLE poller/validator for HTTP 202: the
		// owner awaits the same published result as joiners (honoring
		// its own ctx deadline and termination checks) instead of
		// running an independent poll that could disagree with — or
		// be undone by — the tracker's delayed validation.
		if err := b.awaitAsyncResult(ctx, op); err != nil {
			return err
		}
		if err := b.verifyExpectedTuningEpoch(ctx); err != nil {
			return err
		}
		if role != omlxTargetRoleChat {
			b.setCachedEmbeddingState(served, "loaded")
		}
		return nil
	}
	if statusCode < 200 || statusCode >= 300 {
		b.clearExternalStopMarkerIfUnaccepted(op)
		releaseOp(false)
		return &omlxHTTPStatusError{op: "load", statusCode: statusCode}
	}
	// Synchronous success must validate the ORIGINAL generation, stop
	// flag, baseURL, and child exit channel under b.mu before publishing: a
	// child that exited while the response was in flight can never be
	// acknowledged as loaded. releaseAsyncAdmission revalidates under
	// b.mu as the final guard for joiners.
	if cause := b.terminationCauseForBaseURL(op.gen, op.exited, op.baseURL); cause != nil {
		releaseOp(false)
		return cause
	}
	releaseOp(true)
	b.mu.Lock()
	stillCurrent := b.asyncOpStillCurrentLocked(op)
	b.mu.Unlock()
	if !stillCurrent {
		if cause := b.terminationCauseForBaseURL(op.gen, op.exited, op.baseURL); cause != nil {
			return cause
		}
		return errors.New("omlx async load did not complete")
	}
	if err := b.verifyExpectedTuningEpoch(ctx); err != nil {
		return err
	}
	if role != omlxTargetRoleChat {
		b.setCachedEmbeddingState(served, "loaded")
	}
	return nil
}

func (b *OMLXBackend) setCachedEmbeddingState(served, state string) {
	if b == nil {
		return
	}
	trimmed := strings.TrimSpace(served)
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := range b.embeddingModels {
		em := &b.embeddingModels[i]
		if em.ServedModel == trimmed || em.ID == trimmed {
			em.State = state
			if state == "idle" {
				em.VRAMBytes = 0
			} else if state == "loaded" && em.VRAMBytes == 0 && em.SizeBytes > 0 {
				em.VRAMBytes = em.SizeBytes
			}
		}
	}
}

// postModelLifecycle POSTs a lifecycle request and reports dispatch
// evidence alongside the HTTP status: dispatched is true when the
// request may have reached the server (httptrace WroteHeaders/
// WroteRequest fired, or a non-standard RoundTripper failed without
// trace evidence). dispatched is false only when the request is PROVEN
// unsent: context already cancelled before Do, or the standard
// http.Transport failed before writing headers (pre-dial cancellation,
// connection refused). Callers use this to distinguish an ambiguous
// response loss (retain load ownership) from a confirmed unsent
// request (release cleanly).
func (b *OMLXBackend) postModelLifecycle(ctx context.Context, client *http.Client, endpoint string) (int, bool, error) {
	return b.postModelLifecycleTracked(ctx, client, endpoint, nil)
}

func (b *OMLXBackend) postModelLifecycleTracked(ctx context.Context, client *http.Client, endpoint string, postDispatched *atomic.Bool) (int, bool, error) {
	if validatedLoopbackURL(endpoint) == "" {
		return 0, false, errors.New("refusing non-loopback omlx lifecycle request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return 0, false, err
	}
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	if ctx.Err() != nil {
		return 0, false, ctx.Err()
	}
	var dispatched atomic.Bool
	trace := &httptrace.ClientTrace{
		WroteHeaders: func() {
			dispatched.Store(true)
			if postDispatched != nil {
				postDispatched.Store(true)
			}
		},
		WroteRequest: func(httptrace.WroteRequestInfo) {
			dispatched.Store(true)
			if postDispatched != nil {
				postDispatched.Store(true)
			}
		},
	}
	if postDispatched != nil && client.Transport != nil {
		if _, standard := client.Transport.(*http.Transport); !standard {
			// Custom RoundTripper may dispatch without firing httptrace hooks.
			postDispatched.Store(true)
		}
	}
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
	resp, err := client.Do(req)
	if err != nil {
		if dispatched.Load() {
			return 0, true, err
		}
		if isConnectionRefused(err) {
			return 0, false, err
		}
		if client.Transport == nil {
			return 0, false, err
		}
		if _, standard := client.Transport.(*http.Transport); standard {
			return 0, false, err
		}
		// Custom RoundTripper without trace evidence: once Do started,
		// the request may have been handled — treat as possibly sent.
		return 0, true, err
	}
	if postDispatched != nil {
		postDispatched.Store(true)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	return resp.StatusCode, true, nil
}

// isSettledCancelUnloadStatus reports whether an HTTP response to a
// cancellation unload POST proves no asynchronous unload remains queued on
// the server (confirmed synchronous terminal unload or pre-execution
// rejection). HTTP 202 Accepted and ambiguous 408/409/429/5xx statuses return
// false so callers keep the model fenced until settlement or process exit.
func isSettledCancelUnloadStatus(statusCode int) bool {
	switch statusCode {
	case http.StatusOK,
		http.StatusNoContent,
		http.StatusBadRequest,
		http.StatusUnauthorized,
		http.StatusForbidden,
		http.StatusNotFound,
		http.StatusMethodNotAllowed,
		http.StatusUnprocessableEntity,
		http.StatusNotImplemented:
		return true
	default:
		return false
	}
}

// postModelUnloadBounded issues one bounded, generation-fenced unload
// POST to cancel a queued async load whose status endpoints are
// unsupported. It bypasses UnloadModel's settlement wait (which would
// wait on this very operation): the POST is only a cancellation attempt —
// it never releases ownership; the tracker releases only on a later
// terminal signal (confirmed loaded), termination, or timeout expiry.
// It returns true only when no unload POST remains unsettled on the server
// (never dispatched, connection refused before dispatch, or the server
// replied synchronously with a terminal non-202 status) and false when a
// dispatched POST's server outcome is unconfirmed (EOF/transport error,
// HTTP 202 Accepted, or ambiguous server error).
func (b *OMLXBackend) postModelUnloadBounded(parentCtx context.Context, op *omlxAsyncLoadOp, baseURL string) bool {
	if op == nil {
		return true
	}
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	// Generation, backend shutdown, and operation ownership are rechecked
	// before EVERY POST (admin and fallback), in managed and attached modes
	// alike: a closed, replaced, or already-expired operation never POSTs.
	if b.terminationCause(op.gen, op.exited) != nil || parentCtx.Err() != nil {
		return true
	}
	b.mu.Lock()
	alreadyExpired := op.ownershipDone
	b.mu.Unlock()
	if alreadyExpired {
		return true
	}
	ctx, cancel := context.WithTimeout(parentCtx, defaultOMLXProbeTimeout)
	defer cancel()
	escaped := url.PathEscape(op.served)
	runUnloadPost := func(pathSuffix string) (statusCode int, dispatched bool, guardErr, postErr error) {
		reqCtx, boundBaseURL, reqDone, err := b.beginManagedRequest(ctx, op.gen, true, op.exited, baseURL)
		if err != nil {
			return 0, false, err, nil
		}
		defer reqDone()
		statusCode, dispatched, postErr = b.postModelLifecycle(reqCtx, b.client, boundBaseURL+pathSuffix)
		return statusCode, dispatched, nil, postErr
	}
	statusCode, dispatched, guardErr, err := runUnloadPost("/admin/api/models/" + escaped + "/unload")
	if guardErr != nil {
		return true
	}
	if err != nil {
		return !dispatched
	}
	if statusCode != http.StatusUnauthorized && statusCode != http.StatusNotFound {
		return isSettledCancelUnloadStatus(statusCode)
	}
	if b.terminationCauseForBaseURL(op.gen, op.exited, baseURL) != nil || parentCtx.Err() != nil {
		return true
	}
	b.mu.Lock()
	alreadyExpired = op.ownershipDone
	b.mu.Unlock()
	if alreadyExpired {
		return true
	}
	statusCode, dispatched, guardErr, err = runUnloadPost("/v1/models/" + escaped + "/unload")
	if guardErr != nil {
		return true
	}
	if err != nil {
		return !dispatched
	}
	return isSettledCancelUnloadStatus(statusCode)
}

// UnloadModel requests oMLX to unload model weights from unified RAM while
// preserving paged SSD KV prefix cache blocks on disk for fast reload.
// HTTP 404 and HTTP 400 ("not loaded") are treated as idempotent success.
// HTTP 202 Accepted async draining polls GET /v1/models/status (150ms interval,
// 8s cap) until loaded == false so MemoryArbiter never races active Metal RAM.
func (b *OMLXBackend) UnloadModel(ctx context.Context, modelID string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	// Capture the process generation before any settlement wait: an unload
	// paused across Stop()+Start() must fail the generation check instead
	// of unloading the replacement process's model.
	b.mu.Lock()
	expectGen := b.processGeneration
	exitedAtEntry := b.exited
	b.mu.Unlock()
	return b.unloadModelForGenerationWithRole(ctx, modelID, omlxTargetRoleAny, expectGen, exitedAtEntry)
}

// UnloadAuxiliaryModel unloads an auxiliary (embedding, reranker, decision)
// oMLX model strictly within the auxiliary role namespace so colliding raw
// served names never target a primary chat model.
func (b *OMLXBackend) UnloadAuxiliaryModel(ctx context.Context, modelID string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	b.mu.Lock()
	expectGen := b.processGeneration
	exitedAtEntry := b.exited
	b.mu.Unlock()
	return b.unloadModelForGenerationWithRole(ctx, modelID, omlxTargetRoleAux, expectGen, exitedAtEntry)
}

// UnloadModelForGeneration is UnloadModel bound to the caller's captured
// original process generation and child exit channel: if that process has
// exited or been replaced, it fails with typed cancellation instead of
// POSTing an unload against the replacement process.
func (b *OMLXBackend) UnloadModelForGeneration(ctx context.Context, modelID string, expectGen uint64, expectExited chan struct{}) error {
	return b.unloadModelForGenerationWithRole(ctx, modelID, omlxTargetRoleAny, expectGen, expectExited)
}

func (b *OMLXBackend) unloadModelForGenerationWithRole(ctx context.Context, modelID string, requestedRole omlxTargetRole, expectGen uint64, exitedAtEntry chan struct{}) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	served, role := b.resolveModelTargetForRole(modelID, requestedRole)
	if served == "" {
		return errors.New("omlx unload requires a model ID")
	}
	// Termination/generation on the ORIGINAL binding is checked FIRST,
	// before any model-ID lookup: a stale bound unload (e.g. gen 2 after
	// the replacement gen 4 accepted a fresh load) fails immediately
	// instead of waiting on the replacement's operation.
	if cause := b.terminationCause(expectGen, exitedAtEntry); cause != nil {
		return cause
	}
	// An accepted async load owns the model until terminal settlement:
	// unload must not race its queued completion. Wait for the published
	// caller-visible result first, then require OWNERSHIP release: an
	// unsupported-published operation retains ownership (its queued load
	// may still commit), so the unload refuses success instead of
	// acknowledging an idle state the queued load can still undo.
	if err := b.waitAsyncOwnershipReleasedForRole(ctx, modelID, served, role, expectGen, exitedAtEntry); err != nil {
		return err
	}
	if cause := b.cancellationCause(expectGen); cause != nil {
		return cause
	}
	if exitedClosed(exitedAtEntry) {
		if cause := b.cancellationCause(expectGen); cause != nil {
			return cause
		}
		return errOMLXGenerationChanged
	}
	// A prior HTTP 202 async load that hit AsyncLoadTimeout without confirmed
	// server settlement may still commit server-side. Verify the server's live
	// status before issuing an unload so UnloadModel never acknowledges idle
	// while a queued load is about to flip the model back to loaded.
	_, expectedModelSeq, err := b.reconcileUnconfirmedAsyncTimeout(ctx, modelID, served, role, expectGen, exitedAtEntry)
	if err != nil {
		return err
	}
	b.mu.Lock()
	_, _, newUnconfirmed := b.lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served, role, expectGen)
	newPending := b.lookupAsyncLoadForRoleLocked(modelID, served, role) != nil
	pendingCancelUnload := b.hasPendingCancelUnloadForRoleLocked(modelID, served, role, expectGen)
	preUnloadSeq := b.latestUnconfirmedModelSeqForRoleLocked(modelID, served, role)
	expectedCancelSeq := b.latestCancelUnloadSeqForRoleLocked(modelID, served, role)
	b.mu.Unlock()
	if newUnconfirmed || newPending || pendingCancelUnload || preUnloadSeq != expectedModelSeq {
		return ErrOMLXAsyncLoadUnconfirmed
	}
	reqCtx, baseURL, reqDone, guardErr := b.beginManagedRequest(ctx, expectGen, true, exitedAtEntry, "")
	if guardErr != nil {
		return guardErr
	}
	defer reqDone()
	endpoint := baseURL + "/admin/api/models/" + url.PathEscape(served) + "/unload"
	if validatedLoopbackURL(endpoint) == "" {
		return errors.New("refusing non-loopback omlx unload request")
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, nil)
	if err != nil {
		return errors.New("build omlx unload request")
	}
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := doObserved(b.client, req, "probe", "metadata")
	if err != nil {
		return errors.New("omlx unload request failed")
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()

	checkPostUnloadUnconfirmed := func() error {
		b.mu.Lock()
		_, _, postUnconfirmed := b.lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served, role, expectGen)
		postPending := b.lookupAsyncLoadForRoleLocked(modelID, served, role) != nil
		postCancelUnload := b.hasPendingCancelUnloadForRoleLocked(modelID, served, role, expectGen)
		postModelSeq := b.latestUnconfirmedModelSeqForRoleLocked(modelID, served, role)
		postCancelSeq := b.latestCancelUnloadSeqForRoleLocked(modelID, served, role)
		b.mu.Unlock()
		if postUnconfirmed || postPending || postCancelUnload || postModelSeq != expectedModelSeq || postCancelSeq != expectedCancelSeq {
			return ErrOMLXAsyncLoadUnconfirmed
		}
		return nil
	}

	if resp.StatusCode == http.StatusNotFound {
		if err := checkPostUnloadUnconfirmed(); err != nil {
			return err
		}
		if role != omlxTargetRoleChat {
			b.setCachedEmbeddingState(served, "idle")
		}
		return nil
	}
	if resp.StatusCode == http.StatusBadRequest && isOMLXAlreadyUnloadedBody(body) {
		if err := checkPostUnloadUnconfirmed(); err != nil {
			return err
		}
		if role != omlxTargetRoleChat {
			b.setCachedEmbeddingState(served, "idle")
		}
		return nil
	}
	if resp.StatusCode == http.StatusAccepted {
		// Poll with the REGISTERED request context (reqCtx), not the
		// raw caller context: Stop/Close cancels the in-flight
		// registration and wakes the drain immediately.
		if err := b.waitModelLoadedStateForRole(reqCtx, served, role, false, b.unloadPollInterval(), b.unloadDrainTimeout(), false, expectGen, exitedAtEntry); err != nil {
			return err
		}
		if err := checkPostUnloadUnconfirmed(); err != nil {
			return err
		}
		if role != omlxTargetRoleChat {
			b.setCachedEmbeddingState(served, "idle")
		}
		return nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &omlxHTTPStatusError{op: "unload", statusCode: resp.StatusCode}
	}
	if err := checkPostUnloadUnconfirmed(); err != nil {
		return err
	}
	if role != omlxTargetRoleChat {
		b.setCachedEmbeddingState(served, "idle")
	}
	return nil
}

// waitAsyncOwnershipReleasedForRole waits for the admitted operation's
// caller-visible result and then its ownership release (done). Reported
// without ownership release means an unsupported-unconfirmed queued load:
// the unload refuses with an unconfirmed error rather than POSTing
// success the queued load could undo. A replacement generation's pending
// operation fails the generation check instead.
func (b *OMLXBackend) waitAsyncOwnershipReleasedForRole(ctx context.Context, modelID, served string, role omlxTargetRole, expectGen uint64, expectExited chan struct{}) error {
	// Compare generations under b.mu BEFORE waiting on reported: if the
	// currently admitted operation belongs to a different generation
	// than the caller's original binding, fail typed immediately.
	b.mu.Lock()
	op := b.lookupAsyncLoadForRoleLocked(modelID, served, role)
	if op != nil && expectGen != 0 && op.gen != expectGen {
		b.mu.Unlock()
		return errOMLXGenerationChanged
	}
	b.mu.Unlock()
	if op == nil {
		return nil
	}
	select {
	case <-op.reported:
	case <-expectExited:
		if cause := b.terminationCause(expectGen, expectExited); cause != nil {
			return cause
		}
		return errOMLXGenerationChanged
	case <-op.genChanged:
		if cause := b.terminationCause(expectGen, expectExited); cause != nil {
			return cause
		}
		return errOMLXGenerationChanged
	case <-b.backendShutdownCh():
		if cause := b.terminationCause(expectGen, expectExited); cause != nil {
			return cause
		}
		return errOMLXBackendClosed
	case <-ctx.Done():
		if cause := b.terminationCause(expectGen, expectExited); cause != nil {
			return cause
		}
		return ctx.Err()
	}
	if cause := b.terminationCause(expectGen, expectExited); cause != nil {
		return cause
	}
	select {
	case <-op.done:
		return nil
	default:
	}
	if expectGen != 0 && op.gen != expectGen {
		return errOMLXGenerationChanged
	}
	return errors.New("omlx async load ownership unconfirmed: queued load may still commit")
}

type omlxUnconfirmedLoadProbeState int

const (
	omlxUnconfirmedStateUnresolved omlxUnconfirmedLoadProbeState = iota
	omlxUnconfirmedStateCommitted
	omlxUnconfirmedStateFailed
)

func classifyUnconfirmedOMLXEntries(
	entries []omlxCatalogEntry,
	servedID string,
	role omlxTargetRole,
	knownAuxServed map[string]bool,
) omlxUnconfirmedLoadProbeState {
	entry, ok := selectOMLXCatalogEntry(entries, servedID, role, knownAuxServed)
	if !ok || entry.IsLoading {
		return omlxUnconfirmedStateUnresolved
	}
	if entry.HasLoadState && entry.Loaded {
		return omlxUnconfirmedStateCommitted
	}
	if entry.Failed && !entry.Loaded {
		return omlxUnconfirmedStateFailed
	}
	return omlxUnconfirmedStateUnresolved
}

func (b *OMLXBackend) probeUnconfirmedLoadStateBounded(
	ctx context.Context,
	servedID string,
	role omlxTargetRole,
	expectGen uint64,
	exited chan struct{},
	entryModelSeq uint64,
	entryCancelSeq uint64,
	probeTimeout time.Duration,
) (omlxUnconfirmedLoadProbeState, error) {
	if cause := b.terminationCause(expectGen, exited); cause != nil {
		return omlxUnconfirmedStateUnresolved, cause
	}
	if err := ctx.Err(); err != nil {
		return omlxUnconfirmedStateUnresolved, err
	}
	if probeTimeout <= 0 {
		probeTimeout = defaultOMLXProbeTimeout
	}
	deadline := time.Now().Add(probeTimeout)
	timer := time.NewTimer(probeTimeout)
	defer timer.Stop()

	req := omlxModelPollRequest{
		kind:           omlxModelPollReconcile,
		served:         servedID,
		role:           role,
		wireID:         omlxAsyncRoleKey(servedID, role),
		gen:            expectGen,
		exited:         exited,
		unconfirmedSeq: entryModelSeq,
		cancelSeq:      entryCancelSeq,
		timeout:        probeTimeout,
	}
	for {
		if cause := b.terminationCause(expectGen, exited); cause != nil {
			return omlxUnconfirmedStateUnresolved, cause
		}
		if err := ctx.Err(); err != nil {
			return omlxUnconfirmedStateUnresolved, err
		}
		if !time.Now().Before(deadline) {
			return omlxUnconfirmedStateUnresolved, nil
		}
		poll, usable, alreadyCancelled, genChangedCh, release, err := b.acquireModelStatusPoll(ctx, req)
		if err != nil {
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return omlxUnconfirmedStateUnresolved, cause
			}
			return omlxUnconfirmedStateUnresolved, err
		}

		// When waiting behind a poll that was already cancelled (e.g. a
		// non-cooperative RoundTripper holding a prior tracker GET), cap the
		// drain wait so repeated retries return promptly without stalling for
		// the full probeTimeout or spawning a second concurrent GET.
		var (
			cancelledDrainTimer *time.Timer
			cancelledDrainCh    <-chan time.Time
		)
		if alreadyCancelled {
			drainCap := b.asyncLoadTimeout()
			if drainCap < 50*time.Millisecond {
				drainCap = 50 * time.Millisecond
			}
			if drainCap > probeTimeout {
				drainCap = probeTimeout
			}
			if remaining := time.Until(deadline); remaining < drainCap {
				drainCap = remaining
			}
			if drainCap <= 0 {
				release(false)
				return omlxUnconfirmedStateUnresolved, nil
			}
			cancelledDrainTimer = time.NewTimer(drainCap)
			cancelledDrainCh = cancelledDrainTimer.C
		}

		var (
			outcome   omlxAsyncPollOutcome
			completed bool
			waitErr   error
		)
		select {
		case <-poll.done:
			outcome = poll.outcome
			completed = true
		case <-exited:
			waitErr = errOMLXProcessExited
		case <-genChangedCh:
			waitErr = errOMLXGenerationChanged
		case <-b.backendShutdownCh():
			waitErr = errOMLXBackendClosed
		case <-ctx.Done():
			waitErr = ctx.Err()
		case <-timer.C:
		case <-cancelledDrainCh:
		}
		if cancelledDrainTimer != nil {
			cancelledDrainTimer.Stop()
		}
		if !completed {
			release(false)
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return omlxUnconfirmedStateUnresolved, cause
			}
			if waitErr != nil {
				return omlxUnconfirmedStateUnresolved, waitErr
			}
			if err := ctx.Err(); err != nil {
				return omlxUnconfirmedStateUnresolved, err
			}
			return omlxUnconfirmedStateUnresolved, nil
		}
		release(true)
		if !usable {
			continue
		}
		return outcome.unconfirmedState, nil
	}
}

func (b *OMLXBackend) reconcileUnconfirmedAsyncTimeout(ctx context.Context, modelID, served string, role omlxTargetRole, expectGen uint64, exitedAtEntry chan struct{}) (omlxUnconfirmedLoadProbeState, uint64, error) {
	b.mu.Lock()
	if b.hasPendingCancelUnloadForRoleLocked(modelID, served, role, expectGen) {
		b.mu.Unlock()
		return omlxUnconfirmedStateUnresolved, 0, ErrOMLXAsyncLoadUnconfirmed
	}
	entryCancelSeq := b.latestCancelUnloadSeqForRoleLocked(modelID, served, role)
	key, rec, hasUnconfirmed := b.lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served, role, expectGen)
	entryModelSeq := b.latestUnconfirmedModelSeqForRoleLocked(modelID, served, role)
	probeTimeout := defaultOMLXProbeTimeout
	if b.cfg.RequestTimeout > 0 && b.cfg.RequestTimeout < probeTimeout {
		probeTimeout = b.cfg.RequestTimeout
	}
	b.mu.Unlock()
	if !hasUnconfirmed {
		return omlxUnconfirmedStateUnresolved, entryModelSeq, nil
	}
	if cause := b.terminationCause(expectGen, exitedAtEntry); cause != nil {
		return omlxUnconfirmedStateUnresolved, 0, cause
	}
	state, probeErr := b.probeUnconfirmedLoadStateBounded(ctx, served, role, expectGen, exitedAtEntry, entryModelSeq, entryCancelSeq, probeTimeout)
	if cause := b.terminationCause(expectGen, exitedAtEntry); cause != nil {
		return omlxUnconfirmedStateUnresolved, 0, cause
	}
	if probeErr != nil {
		return omlxUnconfirmedStateUnresolved, 0, probeErr
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.processGeneration != expectGen {
		return omlxUnconfirmedStateUnresolved, 0, errOMLXGenerationChanged
	}
	if b.hasPendingCancelUnloadForRoleLocked(modelID, served, role, expectGen) || b.latestCancelUnloadSeqForRoleLocked(modelID, served, role) != entryCancelSeq {
		return omlxUnconfirmedStateUnresolved, 0, ErrOMLXAsyncLoadUnconfirmed
	}
	curKey, curRec, stillHas := b.lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served, role, expectGen)
	// The captured unconfirmed timeout marker must still exist with the exact
	// same key, sequence token, and generation: if it disappeared (for example
	// seq 1 -> 2 -> absent) or was replaced while this probe was in flight,
	// reject the stale probe instead of treating absence as safe to proceed.
	if !stillHas || curKey != key || curRec.seq != rec.seq || curRec.gen != rec.gen {
		return omlxUnconfirmedStateUnresolved, 0, ErrOMLXAsyncLoadUnconfirmed
	}
	switch state {
	case omlxUnconfirmedStateCommitted, omlxUnconfirmedStateFailed:
		delete(b.unconfirmedAsyncTimeouts, key)
		if b.lookupAsyncLoadForRoleLocked(modelID, served, role) != nil {
			return omlxUnconfirmedStateUnresolved, 0, ErrOMLXAsyncLoadUnconfirmed
		}
		return state, b.latestUnconfirmedModelSeqForRoleLocked(modelID, served, role), nil
	default:
		if ctx.Err() != nil {
			return omlxUnconfirmedStateUnresolved, 0, ctx.Err()
		}
		return omlxUnconfirmedStateUnresolved, 0, ErrOMLXAsyncLoadUnconfirmed
	}
}

func isOMLXAlreadyUnloadedBody(body []byte) bool {
	lower := strings.ToLower(strings.TrimSpace(string(body)))
	if lower == "" {
		return false
	}
	return strings.Contains(lower, "not loaded") ||
		strings.Contains(lower, "not currently loaded") ||
		strings.Contains(lower, "already unloaded") ||
		strings.Contains(lower, "no loaded model")
}

func (b *OMLXBackend) waitModelLoadedState(
	ctx context.Context,
	servedID string,
	wantLoaded bool,
	interval time.Duration,
	maxWait time.Duration,
	allowUnsupported bool,
	expectGen uint64,
	exited chan struct{},
) error {
	_, role := b.resolveModelTargetForRole(servedID, omlxTargetRoleAny)
	return b.waitModelLoadedStateForRole(ctx, servedID, role, wantLoaded, interval, maxWait, allowUnsupported, expectGen, exited)
}

func (b *OMLXBackend) waitModelLoadedStateForRole(
	ctx context.Context,
	servedID string,
	role omlxTargetRole,
	wantLoaded bool,
	interval time.Duration,
	maxWait time.Duration,
	allowUnsupported bool,
	expectGen uint64,
	exited chan struct{},
) error {
	if interval <= 0 {
		interval = defaultOMLXUnloadPollInterval
	}
	if maxWait <= 0 {
		maxWait = defaultOMLXUnloadDrainTimeout
	}
	deadline := time.Now().Add(maxWait)
	waitTimer := time.NewTimer(maxWait)
	defer waitTimer.Stop()

	b.mu.Lock()
	b.nextInflightID++
	drainToken := b.nextInflightID
	probeTimeout := defaultOMLXProbeTimeout
	if b.cfg.RequestTimeout > 0 && b.cfg.RequestTimeout < probeTimeout {
		probeTimeout = b.cfg.RequestTimeout
	}
	b.mu.Unlock()
	if maxWait < probeTimeout {
		probeTimeout = maxWait
	}

	// unsupportedResult gives process termination precedence over the
	// unsupported classification on every return path.
	unsupportedResult := func() error {
		if cause := b.terminationCause(expectGen, exited); cause != nil {
			return cause
		}
		return errOMLXStatusUnsupported
	}
	doneResult := func() error {
		if cause := b.terminationCause(expectGen, exited); cause != nil {
			return cause
		}
		return nil
	}
	timeoutResult := func() error {
		if cause := b.terminationCause(expectGen, exited); cause != nil {
			return cause
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if wantLoaded {
			return errors.New("omlx load timed out waiting for model to become loaded")
		}
		return errors.New("omlx unload drain timed out waiting for model to unload")
	}

	req := omlxModelPollRequest{
		kind:       omlxModelPollUnloadDrain,
		served:     servedID,
		role:       role,
		wireID:     omlxAsyncRoleKey(servedID, role),
		gen:        expectGen,
		exited:     exited,
		drainToken: drainToken,
		timeout:    probeTimeout,
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if cause := b.terminationCause(expectGen, exited); cause != nil {
			return cause
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if !time.Now().Before(deadline) {
			return timeoutResult()
		}
		poll, usable, _, genChangedCh, release, err := b.acquireModelStatusPoll(ctx, req)
		if err != nil {
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return cause
			}
			return err
		}
		var (
			outcome   omlxAsyncPollOutcome
			completed bool
			waitErr   error
		)
		select {
		case <-poll.done:
			outcome = poll.outcome
			completed = true
		case <-ctx.Done():
			waitErr = ctx.Err()
		case <-exited:
			waitErr = errors.New("omlx process exited while waiting for model state")
		case <-genChangedCh:
			waitErr = errOMLXGenerationChanged
		case <-b.backendShutdownCh():
			waitErr = errOMLXBackendClosed
		case <-waitTimer.C:
		}
		if !completed {
			release(false)
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return cause
			}
			if waitErr != nil {
				return waitErr
			}
			return timeoutResult()
		}
		release(true)
		if !usable {
			continue
		}
		if cause := b.terminationCause(expectGen, exited); cause != nil {
			return cause
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !time.Now().Before(deadline) {
			return timeoutResult()
		}
		if outcome.unsupported {
			// Dual-unsupported ONLY: settle via an explicitly validated
			// legacy load state where available; otherwise surface
			// unsupported explicitly — never falsely succeed. Presence
			// in the legacy catalog alone never confirms anything.
			switch outcome.legacyState {
			case legacyStateLoaded:
				if wantLoaded {
					return doneResult()
				}
			case legacyStateIdle:
				// Explicit idle settles ONLY a standalone unload
				// drain (wantLoaded=false) with generation intact
				// (doneResult rechecks) and ZERO outstanding load
				// admission for the model. A queued load may still
				// commit behind an idle row, so with any admission
				// outstanding this never settles ownership.
				if !wantLoaded && !b.PendingAsyncLoad(servedID) {
					return doneResult()
				}
				return unsupportedResult()
			case legacyStateTransient:
				// Transient legacy failure: unresolved, keep polling.
			default:
				// Unknown or permanently unsupported legacy endpoint:
				// surface unsupported explicitly.
				return unsupportedResult()
			}
		} else if outcome.found && outcome.loaded == wantLoaded {
			return doneResult()
		}

		select {
		case <-ctx.Done():
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return cause
			}
			return ctx.Err()
		case <-exited:
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return cause
			}
			return errors.New("omlx process exited while waiting for model state")
		case <-genChangedCh:
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return cause
			}
			return errOMLXGenerationChanged
		case <-b.backendShutdownCh():
			if cause := b.terminationCause(expectGen, exited); cause != nil {
				return cause
			}
			return errOMLXBackendClosed
		case <-waitTimer.C:
			return timeoutResult()
		case <-ticker.C:
		}
	}
}

// ConfigureModelSettings sends a partial model-settings patch to oMLX's
// loopback PUT /admin/api/models/{id}/settings endpoint.
func (b *OMLXBackend) ConfigureModelSettings(ctx context.Context, modelID string, patch map[string]any) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	return b.configureModelSettingsAt(ctx, b.currentBaseURL(), modelID, patch)
}

func (b *OMLXBackend) configureModelSettingsAt(ctx context.Context, baseURL, modelID string, patch map[string]any) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	served := b.resolveServedModelID(modelID)
	return b.configureModelSettingsWithServedID(ctx, baseURL, served, modelID, patch)
}

func (b *OMLXBackend) configureServedModelSettingsAt(ctx context.Context, baseURL, servedID string, patch map[string]any) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	served := strings.TrimSpace(servedID)
	return b.configureModelSettingsWithServedID(ctx, baseURL, served, served, patch)
}

func (b *OMLXBackend) configureModelSettingsWithServedID(ctx context.Context, baseURL, served, rawModelID string, patch map[string]any) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	if served == "" {
		return errors.New("omlx settings requires a model ID")
	}
	if len(patch) == 0 {
		return nil
	}
	endpoint := baseURL + "/admin/api/models/" + url.PathEscape(served) + "/settings"
	if validatedLoopbackURL(endpoint) == "" {
		return errors.New("refusing non-loopback omlx settings request")
	}
	encoded, err := json.Marshal(patch)
	if err != nil {
		return errors.New("encode omlx model settings")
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
	resp, err := doObserved(b.client, req, "probe", "metadata")
	if err != nil {
		return errOMLXSettingsRequestFailed
	}
	_, upgraded := resp.Body.(io.ReadWriteCloser)
	if upgraded || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.Body != nil {
			_ = resp.Body.Close()
		}
		return &omlxHTTPStatusError{op: "settings", statusCode: resp.StatusCode}
	}
	defer func() {
		if resp.Body != nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
		}
	}()
	if aneEnabled, ok := patch["qwen35_ane_prefill_enabled"].(bool); ok {
		trimmed := strings.TrimSpace(rawModelID)
		b.mu.Lock()
		if b.anePrefillModels == nil {
			b.anePrefillModels = make(map[string]bool)
		}
		if trimmed != "" {
			b.anePrefillModels[trimmed] = aneEnabled
		}
		b.anePrefillModels[served] = aneEnabled
		b.mu.Unlock()
	}
	return nil
}

// FetchModelSettings reads oMLX's loopback GET /admin/api/models/{id}/settings
// endpoint with bounded body reading so callers can inspect active toggles such
// as qwen35_ane_prefill_enabled before mutating model settings.
func (b *OMLXBackend) FetchModelSettings(ctx context.Context, modelID string) (map[string]any, error) {
	if b == nil {
		return nil, errors.New("omlx backend is nil")
	}
	return b.fetchModelSettingsAt(ctx, b.currentBaseURL(), modelID)
}

func (b *OMLXBackend) fetchModelSettingsAt(ctx context.Context, baseURL, modelID string) (map[string]any, error) {
	if b == nil {
		return nil, errors.New("omlx backend is nil")
	}
	served := b.resolveServedModelID(modelID)
	if served == "" {
		return nil, errors.New("omlx settings requires a model ID")
	}
	endpoint := baseURL + "/admin/api/models/" + url.PathEscape(served) + "/settings"
	if validatedLoopbackURL(endpoint) == "" {
		return nil, errors.New("refusing non-loopback omlx settings request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, errors.New("build omlx settings request")
	}
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := doObserved(b.client, req, "probe", "metadata")
	if err != nil {
		return nil, errors.New("omlx settings request failed")
	}
	defer func() {
		if resp.Body != nil {
			_ = resp.Body.Close()
		}
	}()
	_, upgraded := resp.Body.(io.ReadWriteCloser)
	if upgraded || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &omlxHTTPStatusError{op: "settings", statusCode: resp.StatusCode}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOMLXAdminResponseBytes+1))
	if err != nil {
		return nil, errors.New("failed reading omlx settings response")
	}
	if len(body) > maxOMLXAdminResponseBytes {
		return nil, errors.New("omlx settings response exceeded size cap")
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' || !json.Valid(trimmed) {
		return nil, errors.New("invalid omlx settings payload")
	}
	if err := validateOMLXSettingsJSONNoDuplicateKeys(trimmed); err != nil {
		return nil, err
	}
	var decoded map[string]any
	if err := json.Unmarshal(trimmed, &decoded); err != nil {
		return nil, errors.New("invalid omlx settings payload")
	}
	return decoded, nil
}

const maxOMLXSettingsJSONDepth = 64

var errOMLXDuplicateSettingsKey = errors.New("duplicate key in omlx settings payload")

var errOMLXSettingsRequestFailed = errors.New("omlx settings request failed")

type omlxAuxPinStatus uint8

const (
	omlxAuxPinUnattempted omlxAuxPinStatus = iota
	omlxAuxPinRetryable
	omlxAuxPinSucceeded
	omlxAuxPinUnsupported
	omlxAuxPinExhausted
)

type omlxAuxPinOutcome uint8

const (
	omlxAuxPinOutcomeSucceeded omlxAuxPinOutcome = iota
	omlxAuxPinOutcomeRetryable
	omlxAuxPinOutcomeUnsupported
	omlxAuxPinOutcomeCanceled
)

type omlxAuxPinState struct {
	status         omlxAuxPinStatus
	inFlight       bool
	attempts       int
	nextRetryAt    time.Time
	lastAttemptSeq uint64
}

type omlxAuxPinCandidate struct {
	servedID string
}

type omlxRankedAuxPinCandidate struct {
	cand       omlxAuxPinCandidate
	attemptSeq uint64
	catalogIdx int
}

func omlxAuxPinBackoff(attempts int) time.Duration {
	if attempts <= 1 {
		return omlxAuxPinBaseBackoff
	}
	shift := min(attempts-1, 16)
	backoff := omlxAuxPinBaseBackoff << shift
	if backoff <= 0 || backoff > omlxAuxPinMaxBackoff {
		return omlxAuxPinMaxBackoff
	}
	return backoff
}

func (b *OMLXBackend) auxPinNow() time.Time {
	if b != nil && b.now != nil {
		return b.now()
	}
	return time.Now()
}

func (b *OMLXBackend) syncAuxPinGenerationLocked() {
	if b.auxPinStates == nil {
		b.auxPinStates = make(map[string]*omlxAuxPinState)
		b.auxPinGeneration = b.processGeneration
		b.auxPinSeq = 0
		return
	}
	if b.auxPinGeneration != b.processGeneration {
		clear(b.auxPinStates)
		b.auxPinSeq = 0
		b.auxPinGeneration = b.processGeneration
	}
}

func (b *OMLXBackend) canAuxPinInGenerationLocked(snapGen uint64, snapExited chan struct{}, baseURL string) bool {
	if b.terminationCauseLocked(snapGen, snapExited) != nil {
		return false
	}
	if baseURL != "" && b.baseURL != baseURL {
		return false
	}
	return true
}

func (b *OMLXBackend) orderAuxPinCandidates(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	candidates []omlxAuxPinCandidate,
	now time.Time,
) []omlxAuxPinCandidate {
	b.mu.Lock()
	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		b.mu.Unlock()
		return nil
	}
	seen := make(map[string]struct{}, len(candidates))
	ranked := make([]omlxRankedAuxPinCandidate, 0, len(candidates))
	for idx, cand := range candidates {
		if cand.servedID == "" {
			continue
		}
		if _, dup := seen[cand.servedID]; dup {
			continue
		}
		seen[cand.servedID] = struct{}{}

		var attemptSeq uint64
		if st := b.auxPinStates[cand.servedID]; st != nil {
			if st.inFlight {
				continue
			}
			switch st.status {
			case omlxAuxPinSucceeded, omlxAuxPinUnsupported, omlxAuxPinExhausted:
				continue
			case omlxAuxPinRetryable:
				if st.attempts >= omlxAuxPinMaxAttempts {
					continue
				}
				if !st.nextRetryAt.IsZero() && now.Before(st.nextRetryAt) {
					continue
				}
				attemptSeq = st.lastAttemptSeq
			default:
				attemptSeq = st.lastAttemptSeq
			}
		}
		ranked = append(ranked, omlxRankedAuxPinCandidate{
			cand:       cand,
			attemptSeq: attemptSeq,
			catalogIdx: idx,
		})
	}
	b.mu.Unlock()

	sort.SliceStable(ranked, func(i, j int) bool {
		if ranked[i].attemptSeq != ranked[j].attemptSeq {
			return ranked[i].attemptSeq < ranked[j].attemptSeq
		}
		return ranked[i].catalogIdx < ranked[j].catalogIdx
	})

	ordered := make([]omlxAuxPinCandidate, len(ranked))
	for i, item := range ranked {
		ordered[i] = item.cand
	}
	return ordered
}

func (b *OMLXBackend) beginAuxPinAttempt(
	ctx context.Context,
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	servedID string,
	now time.Time,
) (context.Context, uint64, uint64, func(), bool, bool) {
	if b == nil || servedID == "" {
		return nil, 0, 0, nil, false, false
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, 0, 0, nil, false, false
	}
	b.mu.Lock()
	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		b.mu.Unlock()
		return nil, 0, 0, nil, false, false
	}
	if ctx != nil && ctx.Err() != nil {
		b.mu.Unlock()
		return nil, 0, 0, nil, false, true
	}
	st := b.auxPinStates[servedID]
	if st != nil {
		if st.inFlight {
			b.mu.Unlock()
			return nil, 0, 0, nil, false, true
		}
		switch st.status {
		case omlxAuxPinSucceeded, omlxAuxPinUnsupported, omlxAuxPinExhausted:
			b.mu.Unlock()
			return nil, 0, 0, nil, false, true
		case omlxAuxPinRetryable:
			if st.attempts >= omlxAuxPinMaxAttempts || (!st.nextRetryAt.IsZero() && now.Before(st.nextRetryAt)) {
				b.mu.Unlock()
				return nil, 0, 0, nil, false, true
			}
		}
	} else {
		st = &omlxAuxPinState{status: omlxAuxPinUnattempted}
		b.auxPinStates[servedID] = st
	}

	prevSeq := st.lastAttemptSeq
	b.auxPinSeq++
	claimSeq := b.auxPinSeq
	st.lastAttemptSeq = claimSeq
	st.inFlight = true

	if b.inflightCancels == nil {
		b.inflightCancels = make(map[uint64]omlxInflightCancel)
	}
	b.nextInflightID++
	inflightID := b.nextInflightID
	parentCtx := ctx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	reqCtx, cancel := context.WithCancel(parentCtx)
	reqCtx = withManagedRequestCancelGuard(reqCtx)
	b.inflightCancels[inflightID] = omlxInflightCancel{gen: snapGen, cancel: cancel}
	b.mu.Unlock()

	var once sync.Once
	done := func() {
		once.Do(func() {
			b.mu.Lock()
			delete(b.inflightCancels, inflightID)
			b.mu.Unlock()
			cancel()
		})
	}
	return reqCtx, prevSeq, claimSeq, done, true, true
}

func (b *OMLXBackend) releaseUnusedAuxPinClaim(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	servedID string,
	prevSeq uint64,
	claimSeq uint64,
) {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		return
	}
	st := b.auxPinStates[servedID]
	if st == nil || !st.inFlight || st.lastAttemptSeq != claimSeq {
		return
	}
	st.inFlight = false
	st.lastAttemptSeq = prevSeq
	if b.auxPinSeq == claimSeq {
		b.auxPinSeq--
	}
	if st.status == omlxAuxPinUnattempted && st.attempts == 0 && st.lastAttemptSeq == 0 {
		delete(b.auxPinStates, servedID)
	}
}

func classifyOMLXAuxPinHTTPStatus(statusCode int) omlxAuxPinOutcome {
	switch {
	case statusCode >= http.StatusOK && statusCode < http.StatusMultipleChoices:
		return omlxAuxPinOutcomeSucceeded
	case statusCode == http.StatusRequestTimeout,
		statusCode == http.StatusTooManyRequests:
		return omlxAuxPinOutcomeRetryable
	case statusCode == http.StatusNotImplemented:
		return omlxAuxPinOutcomeUnsupported
	case statusCode >= http.StatusInternalServerError && statusCode < 600:
		return omlxAuxPinOutcomeRetryable
	default:
		return omlxAuxPinOutcomeUnsupported
	}
}

func (b *OMLXBackend) classifyAuxPinOutcome(
	ctx context.Context,
	reqCancelErr error,
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	err error,
) omlxAuxPinOutcome {
	if b.terminationCauseForBaseURL(snapGen, snapExited, baseURL) != nil {
		return omlxAuxPinOutcomeCanceled
	}
	if err == nil {
		return omlxAuxPinOutcomeSucceeded
	}
	var statusErr *omlxHTTPStatusError
	if errors.As(err, &statusErr) {
		if outcome := classifyOMLXAuxPinHTTPStatus(statusErr.statusCode); outcome != omlxAuxPinOutcomeRetryable {
			return outcome
		}
	}
	// Caller cancellation or caller deadline expiry before a definitive
	// permanent response never consumes retry budget. Internal per-snapshot
	// budget timeouts expire attemptCtx while ctx.Err() and reqCancelErr
	// remain nil.
	if ctx != nil && ctx.Err() != nil {
		return omlxAuxPinOutcomeCanceled
	}
	if reqCancelErr != nil {
		return omlxAuxPinOutcomeCanceled
	}
	if statusErr != nil {
		return classifyOMLXAuxPinHTTPStatus(statusErr.statusCode)
	}
	if errors.Is(err, errOMLXSettingsRequestFailed) {
		return omlxAuxPinOutcomeRetryable
	}
	return omlxAuxPinOutcomeUnsupported
}

func (b *OMLXBackend) finishAuxPinAttempt(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	servedID string,
	claimSeq uint64,
	outcome omlxAuxPinOutcome,
	completedAt time.Time,
) bool {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		return false
	}
	st := b.auxPinStates[servedID]
	if st == nil || st.lastAttemptSeq != claimSeq {
		return false
	}
	st.inFlight = false
	if st.status == omlxAuxPinSucceeded {
		st.nextRetryAt = time.Time{}
		return outcome == omlxAuxPinOutcomeSucceeded
	}
	switch outcome {
	case omlxAuxPinOutcomeSucceeded:
		st.status = omlxAuxPinSucceeded
		st.nextRetryAt = time.Time{}
		return true
	case omlxAuxPinOutcomeUnsupported:
		st.status = omlxAuxPinUnsupported
		st.nextRetryAt = time.Time{}
		return false
	case omlxAuxPinOutcomeRetryable:
		st.attempts++
		if st.attempts >= omlxAuxPinMaxAttempts {
			st.status = omlxAuxPinExhausted
			st.nextRetryAt = time.Time{}
		} else {
			st.status = omlxAuxPinRetryable
			st.nextRetryAt = completedAt.Add(omlxAuxPinBackoff(st.attempts))
		}
		return false
	case omlxAuxPinOutcomeCanceled:
		// Preserve lastAttemptSeq for a dispatched request so short caller
		// deadlines rotate fairly across candidates without burning retries.
		return false
	default:
		return false
	}
}

func (b *OMLXBackend) noteCatalogObservedAuxPins(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	observedPinnedAuxIDs []string,
	pinnedByID map[string]bool,
) {
	if b == nil || (len(observedPinnedAuxIDs) == 0 && len(pinnedByID) == 0) {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		return
	}
	for _, servedID := range observedPinnedAuxIDs {
		if servedID == "" {
			continue
		}
		st := b.auxPinStates[servedID]
		if st == nil {
			st = &omlxAuxPinState{}
			b.auxPinStates[servedID] = st
		}
		st.status = omlxAuxPinSucceeded
		st.nextRetryAt = time.Time{}
	}
	for servedID, st := range b.auxPinStates {
		if st != nil && pinnedByID[servedID] {
			st.status = omlxAuxPinSucceeded
			st.nextRetryAt = time.Time{}
		}
	}
}

func (b *OMLXBackend) pinAuxiliaryModelsForSnapshot(
	ctx context.Context,
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	candidates []omlxAuxPinCandidate,
	pinnedByID map[string]bool,
) {
	if b == nil || len(candidates) == 0 {
		return
	}
	if ctx != nil && ctx.Err() != nil {
		return
	}
	pinStart := b.auxPinNow()
	pinDeadline := pinStart.Add(defaultOMLXAuxPinSnapshotBudget)
	ordered := b.orderAuxPinCandidates(snapGen, snapExited, baseURL, candidates, pinStart)
	for _, cand := range ordered {
		if ctx != nil && ctx.Err() != nil {
			return
		}
		now := b.auxPinNow()
		if !now.Before(pinDeadline) {
			return
		}
		reqCtx, prevSeq, claimSeq, reqDone, claimed, genCurrent := b.beginAuxPinAttempt(ctx, snapGen, snapExited, baseURL, cand.servedID, now)
		if !genCurrent {
			return
		}
		if !claimed {
			continue
		}
		remaining := pinDeadline.Sub(b.auxPinNow())
		if remaining <= 0 || (ctx != nil && ctx.Err() != nil) || reqCtx.Err() != nil {
			reqDone()
			b.releaseUnusedAuxPinClaim(snapGen, snapExited, baseURL, cand.servedID, prevSeq, claimSeq)
			if remaining <= 0 || (ctx != nil && ctx.Err() != nil) {
				return
			}
			if b.terminationCauseForBaseURL(snapGen, snapExited, baseURL) != nil {
				return
			}
			continue
		}
		attemptTimeout := min(remaining, defaultOMLXSettingsTimeout)
		attemptCtx, attemptCancel := context.WithTimeout(reqCtx, attemptTimeout)
		err := b.configureServedModelSettingsAt(attemptCtx, baseURL, cand.servedID, map[string]any{"is_pinned": true})
		reqCancelErr := reqCtx.Err()
		outcome := b.classifyAuxPinOutcome(ctx, reqCancelErr, snapGen, snapExited, baseURL, err)
		attemptCancel()
		reqDone()
		if b.finishAuxPinAttempt(snapGen, snapExited, baseURL, cand.servedID, claimSeq, outcome, b.auxPinNow()) && pinnedByID != nil {
			pinnedByID[cand.servedID] = true
		}
	}
}

func validateOMLXSettingsJSONNoDuplicateKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return errors.New("invalid omlx settings payload")
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return errors.New("invalid omlx settings payload")
	}
	if err := validateOMLXSettingsJSONObject(dec, 1); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errors.New("invalid omlx settings payload")
	}
	return nil
}

func validateOMLXSettingsJSONObject(dec *json.Decoder, depth int) error {
	if depth > maxOMLXSettingsJSONDepth {
		return errors.New("invalid omlx settings payload")
	}
	seenNormalized := make(map[string]struct{})
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return errors.New("invalid omlx settings payload")
		}
		key, ok := keyTok.(string)
		if !ok {
			return errors.New("invalid omlx settings payload")
		}
		norm := strings.ToLower(strings.TrimSpace(key))
		if _, dup := seenNormalized[norm]; dup {
			return errOMLXDuplicateSettingsKey
		}
		seenNormalized[norm] = struct{}{}
		if err := validateOMLXSettingsJSONValue(dec, depth+1); err != nil {
			return err
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return errors.New("invalid omlx settings payload")
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != '}' {
		return errors.New("invalid omlx settings payload")
	}
	return nil
}

func validateOMLXSettingsJSONValue(dec *json.Decoder, depth int) error {
	if depth > maxOMLXSettingsJSONDepth {
		return errors.New("invalid omlx settings payload")
	}
	tok, err := dec.Token()
	if err != nil {
		return errors.New("invalid omlx settings payload")
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		return validateOMLXSettingsJSONObject(dec, depth)
	case '[':
		for dec.More() {
			if err := validateOMLXSettingsJSONValue(dec, depth+1); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil {
			return errors.New("invalid omlx settings payload")
		}
		if endDelim, ok := endTok.(json.Delim); !ok || endDelim != ']' {
			return errors.New("invalid omlx settings payload")
		}
		return nil
	default:
		return errors.New("invalid omlx settings payload")
	}
}

// ConfigureModelIdleTTL pushes an engine-level ttl_seconds setting to oMLX's
// loopback admin API so oMLX unloads idle weights while preserving SSD KV.
// Note (CD-02): oMLX v0.8.5 uses strict extra="forbid" validation and requires
// "ttl_seconds" (legacy "idle_ttl" returns HTTP 422).
func (b *OMLXBackend) ConfigureModelIdleTTL(ctx context.Context, modelID string, ttl time.Duration) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	if strings.TrimSpace(b.resolveServedModelID(modelID)) == "" {
		return errors.New("omlx idle ttl requires a model ID")
	}
	seconds := max(0, int(ttl.Seconds()))
	return b.ConfigureModelSettings(ctx, modelID, map[string]any{"ttl_seconds": seconds})
}

// PinLightweightAuxiliaryModel pins lightweight (<= 2 GiB) embedding/reranker
// models in oMLX via {"is_pinned": true} (CD-09) so LLM prefill never evicts
// retrieval models into cold reloads. HTTP 401/403/404/422 are skipped cleanly.
func (b *OMLXBackend) PinLightweightAuxiliaryModel(ctx context.Context, modelID string, sizeBytes uint64) error {
	if sizeBytes > omlxMaxPinnedAuxModelBytes {
		return nil
	}
	err := b.ConfigureModelSettings(ctx, modelID, map[string]any{"is_pinned": true})
	if err != nil && isOMLXIgnorableSettingsStatus(err) {
		return nil
	}
	return err
}

// EnsureQwen35A8Prefill enables oMLX's Apple Silicon INT8/A8 prefill path
// ({"a8_prefill_enabled": true}) for eligible model families (qwen3_5, qwen3_6,
// qwen3_8, deepseek_v41, minimax_m3, muse_glimmer) on darwin/arm64 hosts ONLY
// when:
//  1. The host SoC is strictly Apple M5+ (never M1-M4) OR oMLX GET /api/status
//     explicitly advertises native INT8/NAX support; AND
//  2. qwen35_ane_prefill_enabled is NOT enabled (mutually exclusive).
//
// HTTP 401/403/404/422 are ignored gracefully so loading is never blocked.
func (b *OMLXBackend) resolveHostCPUBrandString() string {
	if b != nil && b.hostBrandFn != nil {
		return b.hostBrandFn()
	}
	return detectHostCPUBrandString()
}

func (b *OMLXBackend) EnsureQwen35A8Prefill(ctx context.Context, modelID, configModelType string) error {
	return b.ensureA8PrefillForHost(ctx, modelID, configModelType, runtime.GOOS, runtime.GOARCH, b.resolveHostCPUBrandString())
}

func (b *OMLXBackend) ensureQwen35A8PrefillForPlatform(ctx context.Context, modelID, configModelType, goos, goarch string) error {
	return b.ensureA8PrefillForHost(ctx, modelID, configModelType, goos, goarch, b.resolveHostCPUBrandString())
}

func (b *OMLXBackend) ensureA8PrefillForHost(ctx context.Context, modelID, configModelType, goos, goarch, brandString string) error {
	if b == nil || goos != "darwin" || goarch != "arm64" || !IsOMLXA8PrefillEligibleModel(modelID, configModelType) {
		return nil
	}
	reqCtx, expectGen, exited, baseURL, reqDone, guardErr := b.beginCurrentManagedRequest(ctx)
	if guardErr != nil {
		return guardErr
	}
	defer reqDone()
	return b.ensureA8PrefillForBoundGen(reqCtx, modelID, configModelType, goos, goarch, brandString, expectGen, exited, baseURL, false)
}

func (b *OMLXBackend) markAttemptedA8IfCurrent(served string, expectGen uint64, exited chan struct{}, baseURL string) {
	if b == nil || served == "" {
		return
	}
	b.mu.Lock()
	if b.terminationCauseLocked(expectGen, exited) == nil && (baseURL == "" || b.baseURL == baseURL) {
		if b.attemptedA8Models == nil {
			b.attemptedA8Models = make(map[string]bool)
		}
		b.attemptedA8Models[served] = true
	}
	b.mu.Unlock()
}

func (b *OMLXBackend) ensureA8PrefillForBoundGen(
	reqCtx context.Context,
	modelID, configModelType, goos, goarch, brandString string,
	expectGen uint64,
	exited chan struct{},
	baseURL string,
	recordAttempt bool,
) error {
	if b == nil || goos != "darwin" || goarch != "arm64" || !IsOMLXA8PrefillEligibleModel(modelID, configModelType) {
		return nil
	}
	served := b.resolveServedModelID(modelID)
	trimmed := strings.TrimSpace(modelID)
	b.mu.Lock()
	if cause := b.terminationCauseLocked(expectGen, exited); cause != nil {
		b.mu.Unlock()
		return cause
	}
	if baseURL != "" && b.baseURL != baseURL {
		b.mu.Unlock()
		return errOMLXGenerationChanged
	}
	localANE := b.anePrefillModels[served] || (trimmed != "" && b.anePrefillModels[trimmed])
	telemetry := b.telemetry
	b.mu.Unlock()
	if localANE {
		return nil
	}

	isM5Plus := IsAppleSiliconM5OrNewer(brandString)
	statusNAX := false
	if telemetry != nil {
		if statusSnap, statusErr := telemetry.FetchStatus(reqCtx); statusErr == nil {
			if statusSnap.ANEPrefillEnabled != nil && *statusSnap.ANEPrefillEnabled {
				return nil
			}
			if statusSnap.NativeINT8NAXSupported != nil && *statusSnap.NativeINT8NAXSupported {
				statusNAX = true
			}
		}
	}
	if cause := b.terminationCauseForBaseURL(expectGen, exited, baseURL); cause != nil {
		return cause
	}
	if reqCtx.Err() != nil {
		return reqCtx.Err()
	}
	if !isM5Plus && !statusNAX {
		if recordAttempt {
			b.markAttemptedA8IfCurrent(served, expectGen, exited, baseURL)
		}
		return nil
	}

	settings, settingsErr := b.fetchModelSettingsAt(reqCtx, baseURL, served)
	if settingsErr != nil {
		// Fail CLOSED: never enable a8_prefill_enabled without positively
		// confirming qwen35_ane_prefill_enabled is false.
		if cause := b.terminationCauseForBaseURL(expectGen, exited, baseURL); cause != nil {
			return cause
		}
		if errors.Is(settingsErr, errOMLXDuplicateSettingsKey) {
			return nil
		}
		if isOMLXIgnorableSettingsStatus(settingsErr) {
			if recordAttempt && reqCtx.Err() == nil {
				b.markAttemptedA8IfCurrent(served, expectGen, exited, baseURL)
			}
			return nil
		}
		return settingsErr
	}

	switch parseOMLXANEPrefillState(settings) {
	case omlxANEPrefillEnabled:
		b.mu.Lock()
		if b.terminationCauseLocked(expectGen, exited) == nil && (baseURL == "" || b.baseURL == baseURL) && reqCtx.Err() == nil {
			if b.anePrefillModels == nil {
				b.anePrefillModels = make(map[string]bool)
			}
			if trimmed != "" {
				b.anePrefillModels[trimmed] = true
			}
			if served != "" {
				b.anePrefillModels[served] = true
			}
			if recordAttempt {
				if b.attemptedA8Models == nil {
					b.attemptedA8Models = make(map[string]bool)
				}
				b.attemptedA8Models[served] = true
			}
		}
		b.mu.Unlock()
		return nil
	case omlxANEPrefillDisabled:
		// Eligible: ANE is explicitly present and unambiguously false across
		// all present ANE indicator fields.
	default:
		// Fail closed on missing, null, non-boolean, unknown, or contradictory
		// ANE indicator fields.
		return nil
	}

	// Re-verify processGeneration == expectGen, !exited, unchanged baseURL, and
	// live generation-bound request context immediately BEFORE caching into
	// attemptedA8Models and BEFORE issuing the A8 PUT.
	if reqCtx.Err() != nil {
		if cause := b.terminationCauseForBaseURL(expectGen, exited, baseURL); cause != nil {
			return cause
		}
		return reqCtx.Err()
	}
	b.mu.Lock()
	if cause := b.terminationCauseLocked(expectGen, exited); cause != nil {
		b.mu.Unlock()
		return cause
	}
	if baseURL != "" && b.baseURL != baseURL {
		b.mu.Unlock()
		return errOMLXGenerationChanged
	}
	if recordAttempt {
		if b.attemptedA8Models == nil {
			b.attemptedA8Models = make(map[string]bool)
		}
		b.attemptedA8Models[served] = true
	}
	b.mu.Unlock()

	err := b.configureModelSettingsAt(reqCtx, baseURL, modelID, map[string]any{"a8_prefill_enabled": true})
	if err != nil {
		if cause := b.terminationCauseForBaseURL(expectGen, exited, baseURL); cause != nil {
			return cause
		}
		if isOMLXIgnorableSettingsStatus(err) {
			return nil
		}
		return err
	}
	b.mu.Lock()
	if b.terminationCauseLocked(expectGen, exited) == nil && (baseURL == "" || b.baseURL == baseURL) {
		if b.tunedA8Models == nil {
			b.tunedA8Models = make(map[string]bool)
		}
		if trimmed != "" {
			b.tunedA8Models[trimmed] = true
		}
		if served != "" {
			b.tunedA8Models[served] = true
		}
	}
	b.mu.Unlock()
	return nil
}

type omlxANEPrefillState int

const (
	omlxANEPrefillUnknown omlxANEPrefillState = iota
	omlxANEPrefillDisabled
	omlxANEPrefillEnabled
)

func inspectOMLXANEScope(scope map[string]any, sawPrimaryFalse, sawAnyFalse, sawTrue, sawInvalid *bool) {
	if scope == nil {
		return
	}
	seenNormalized := make(map[string]struct{}, len(scope))
	for key, raw := range scope {
		lower := strings.ToLower(strings.TrimSpace(key))
		if _, dup := seenNormalized[lower]; dup {
			*sawInvalid = true
			continue
		}
		seenNormalized[lower] = struct{}{}
		switch lower {
		case "qwen35_ane_prefill_enabled":
			v, ok := raw.(bool)
			if !ok {
				*sawInvalid = true
				continue
			}
			if v {
				*sawTrue = true
			} else {
				*sawPrimaryFalse = true
				*sawAnyFalse = true
			}
		case "ane_prefill_enabled", "ane_enabled", "use_ane":
			v, ok := raw.(bool)
			if !ok {
				*sawInvalid = true
				continue
			}
			if v {
				*sawTrue = true
			} else {
				*sawAnyFalse = true
			}
		case "ane", "ane_prefill":
			switch typed := raw.(type) {
			case bool:
				if typed {
					*sawTrue = true
				} else {
					*sawAnyFalse = true
				}
			case map[string]any:
				seenSubNormalized := make(map[string]struct{}, len(typed))
				for subKey, subRaw := range typed {
					subLower := strings.ToLower(strings.TrimSpace(subKey))
					if _, dup := seenSubNormalized[subLower]; dup {
						*sawInvalid = true
						continue
					}
					seenSubNormalized[subLower] = struct{}{}
					switch subLower {
					case "enabled", "active", "qwen35_ane_prefill_enabled", "ane_prefill_enabled", "ane_enabled", "use_ane":
						v, ok := subRaw.(bool)
						if !ok {
							*sawInvalid = true
							continue
						}
						if v {
							*sawTrue = true
						} else {
							*sawAnyFalse = true
						}
					}
				}
			default:
				*sawInvalid = true
			}
		}
	}
}

func parseOMLXANEPrefillState(settings map[string]any) omlxANEPrefillState {
	if settings == nil {
		return omlxANEPrefillUnknown
	}
	var sawPrimaryFalse, sawAnyFalse, sawTrue, sawInvalid bool
	inspectOMLXANEScope(settings, &sawPrimaryFalse, &sawAnyFalse, &sawTrue, &sawInvalid)
	settingsScopes := 0
	for key, rawNested := range settings {
		if strings.ToLower(strings.TrimSpace(key)) != "settings" {
			continue
		}
		settingsScopes++
		if settingsScopes > 1 {
			return omlxANEPrefillUnknown
		}
		nested, ok := rawNested.(map[string]any)
		if !ok {
			return omlxANEPrefillUnknown
		}
		inspectOMLXANEScope(nested, &sawPrimaryFalse, &sawAnyFalse, &sawTrue, &sawInvalid)
	}
	if sawInvalid {
		return omlxANEPrefillUnknown
	}
	if sawTrue && sawAnyFalse {
		return omlxANEPrefillUnknown
	}
	if sawTrue {
		return omlxANEPrefillEnabled
	}
	if sawPrimaryFalse {
		return omlxANEPrefillDisabled
	}
	return omlxANEPrefillUnknown
}

func isValidOMLXRequestID(requestID string) bool {
	trimmed := strings.TrimSpace(requestID)
	if trimmed == "" || len(trimmed) > 256 || trimmed == "." || trimmed == ".." || trimmed != requestID {
		return false
	}
	if strings.Contains(trimmed, "..") {
		return false
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '.' && c != '_' && c != ':' && c != '-' {
			return false
		}
	}
	return true
}

func isValidOMLXServedID(servedID string) bool {
	trimmed := strings.TrimSpace(servedID)
	if trimmed == "" || len(trimmed) > 256 || trimmed != servedID {
		return false
	}
	if trimmed == "." || trimmed == ".." || strings.Contains(trimmed, "..") {
		return false
	}
	for _, r := range trimmed {
		if r <= 0x20 || r == 0x7f || unicode.IsSpace(r) || unicode.IsControl(r) {
			return false
		}
		switch r {
		case '/', '%', '\\', '?', '#':
			return false
		}
	}
	return true
}

// AbortOMLXRequest cancels a single in-flight inference request on a loopback
// oMLX v0.8.6+ server via POST /admin/api/models/{servedID}/requests/{requestID}/abort
// without unloading the model or affecting concurrent requests.
//
// Security invariants:
//   - Refuses any non-loopback baseURL before sending requests or credentials.
//   - Rejects malformed or path-traversal servedID / requestID values.
//   - Detaches from a cancelled parent context with a strict 2s timeout.
//   - Degrades silently (debug log only, nil error) when older oMLX returns
//     HTTP 400/401/403/404/405/501 or transport errors.
func AbortOMLXRequest(ctx context.Context, client *http.Client, baseURL, apiKey, servedID, requestID string) error {
	root := validatedLoopbackURL(baseURL)
	if root == "" {
		return errors.New("refusing non-loopback omlx abort request")
	}
	root = strings.TrimSuffix(root, "/v1")
	if !isValidOMLXServedID(servedID) {
		return errors.New("invalid omlx served model ID for abort")
	}
	if !isValidOMLXRequestID(requestID) {
		return errors.New("invalid omlx request ID for abort")
	}
	endpoint := root + "/admin/api/models/" + url.PathEscape(servedID) + "/requests/" + url.PathEscape(requestID) + "/abort"
	if validatedLoopbackURL(endpoint) == "" {
		return errors.New("refusing non-loopback omlx abort request")
	}
	parent := ctx
	if parent == nil {
		parent = context.Background()
	}
	abortCtx, cancel := context.WithTimeout(context.WithoutCancel(parent), defaultOMLXAbortTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(abortCtx, http.MethodPost, endpoint, nil)
	if err != nil {
		return errors.New("build omlx abort request")
	}
	if key := strings.TrimSpace(apiKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	httpClient := wrapOneShotDirectLoopbackHTTPClient(client, defaultOMLXAbortTimeout)
	defer closeOwnedHTTPTransport(httpClient)
	resp, err := httpClient.Do(req)
	if err != nil {
		slog.Debug("local_models.omlx_request_abort_degraded", "reason", "transport_error")
		return nil
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	slog.Debug("local_models.omlx_request_abort_degraded", "status", resp.StatusCode)
	return nil
}

// AbortRequest cancels a single in-flight inference request on this oMLX
// backend without unloading the model or affecting concurrent requests.
func (b *OMLXBackend) AbortRequest(ctx context.Context, modelID, requestID string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	served := modelID
	if strings.TrimSpace(modelID) == modelID {
		if resolved := b.resolveServedModelID(modelID); resolved != "" {
			served = resolved
		}
	}
	// Pass the published OpenAI endpoint URL (root + "/v1") so
	// AbortOMLXRequest's single "/v1" trim preserves mounts ending in "/v1".
	return AbortOMLXRequest(ctx, b.client, omlxPublishedOpenAIBaseURL(b.currentBaseURL()), b.apiKey, served, requestID)
}

// CanAdminAbort reports whether this backend is a manageable or authenticated
// local oMLX server eligible for admin single-request abort calls.
func (b *OMLXBackend) CanAdminAbort() bool {
	if b == nil {
		return false
	}
	return b.IsManaged() || strings.TrimSpace(b.apiKey) != ""
}

// CanAdminWrite reports whether this backend is a managed local oMLX instance
// or was explicitly marked write-authorized for controlled loopback admin
// cache clears. External read-only attached instances return false even when
// configured with a read-only admin API key.
func (b *OMLXBackend) CanAdminWrite() bool {
	if b == nil {
		return false
	}
	return b.IsManaged() || b.cfg.AllowAdminWrite
}

// MicroProbe runs a minimal 1-token chat completion with X-oMLX-Cache: off
// (and X-oMLX-Cache-Store: off for older oMLX builds) to verify the decode
// loop is genuinely making progress with cold-cache determinism and without
// reading or polluting KV cache.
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
	return b.postChatCompletionWithCacheMode(ctx, payload, omlxChatCacheOff)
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

// WarmupPrefixForked runs two minimal divergent max_tokens=1 warmup requests
// ("a" and "b", without X-oMLX-Cache-Store: off) for hybrid GDN models such as
// Qwen3.5 so oMLX creates a shared recurrent boundary snapshot right at
// len(system) (CD-10). Non-GDN models issue a single "." warmup turn.
func (b *OMLXBackend) WarmupPrefixForked(ctx context.Context, modelID, systemPrompt string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	servedModel := strings.TrimSpace(modelID)
	if servedModel == "" || strings.TrimSpace(systemPrompt) == "" {
		return errors.New("omlx prefix warmup requires model ID and system prompt")
	}
	prompts := []string{"."}
	if IsOMLXHybridGDNModel(servedModel) {
		prompts = []string{"a", "b"}
	}
	for _, userPrompt := range prompts {
		payload := map[string]any{
			"model":      servedModel,
			"max_tokens": 1,
			"stream":     false,
			"messages": []map[string]string{
				{"role": "system", "content": systemPrompt},
				{"role": "user", "content": userPrompt},
			},
		}
		if err := b.postChatCompletion(ctx, payload, false); err != nil {
			return err
		}
	}
	return nil
}

type omlxChatCacheMode int

const (
	omlxChatCacheNormal omlxChatCacheMode = iota
	omlxChatCacheStoreOff
	omlxChatCacheOff
)

func (b *OMLXBackend) postChatCompletion(ctx context.Context, payload map[string]any, cacheStoreOff bool) error {
	mode := omlxChatCacheNormal
	if cacheStoreOff {
		mode = omlxChatCacheStoreOff
	}
	return b.postChatCompletionWithCacheMode(ctx, payload, mode)
}

func (b *OMLXBackend) postChatCompletionWithCacheMode(ctx context.Context, payload map[string]any, mode omlxChatCacheMode) error {
	endpoint := b.currentBaseURL() + "/v1/chat/completions"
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
	switch mode {
	case omlxChatCacheStoreOff:
		ApplyOMLXCacheStoreOffHeader(req.Header)
	case omlxChatCacheOff:
		ApplyOMLXCacheOffHeader(req.Header)
		ApplyOMLXCacheStoreOffHeader(req.Header)
	}
	resp, err := doObserved(b.client, req, "model", "prompt")
	if err != nil {
		return errors.New("omlx chat completion request failed")
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxOMLXErrorBodyCaptureBytes))
		return &omlxHTTPStatusError{
			op:         "chat completion",
			statusCode: resp.StatusCode,
			body:       errBody,
		}
	}
	return nil
}

type omlxCatalogEntry struct {
	ID              string
	OwnedBy         string
	ModelType       string
	EngineType      string
	ConfigModelType string
	Loaded          bool
	// HasLoadState records whether the wire entry explicitly supplied
	// load state (loaded/is_loaded/status). An entry without it carries
	// no load evidence even when Loaded defaulted true (legacy listing).
	HasLoadState          bool
	IsLoading             bool
	Failed                bool
	Pinned                bool
	ContextLength         uint64
	MaxModelLen           uint64
	Vision                bool
	Modalities            []string
	SupportedModalities   []string
	InputModalities       []string
	Capabilities          []string
	AdditionalAliases     []string
	EmbeddingDimensions   int
	Quantization          string
	Parameters            string
	MemoryBytes           uint64
	ActualSize            uint64
	ResidentEstimatedSize uint64
	EstimatedSize         uint64
	DiskSize              uint64
}

func (e omlxCatalogEntry) effectiveMemoryBytes(loaded bool) uint64 {
	if loaded {
		for _, candidate := range []uint64{e.ActualSize, e.ResidentEstimatedSize, e.MemoryBytes, e.EstimatedSize, e.DiskSize} {
			if candidate > 0 {
				return candidate
			}
		}
		return 0
	}
	for _, candidate := range []uint64{e.EstimatedSize, e.ResidentEstimatedSize, e.MemoryBytes, e.ActualSize, e.DiskSize} {
		if candidate > 0 {
			return candidate
		}
	}
	return 0
}

func (e omlxCatalogEntry) effectiveContextTokens() uint64 {
	if e.ContextLength > 0 {
		return e.ContextLength
	}
	return e.MaxModelLen
}

type rawOMLXCatalogEntry struct {
	ID                    string   `json:"id"`
	Name                  string   `json:"name"`
	OwnedBy               string   `json:"owned_by"`
	ModelType             string   `json:"model_type"`
	Type                  string   `json:"type"`
	EngineType            string   `json:"engine_type"`
	ConfigModelType       string   `json:"config_model_type"`
	Status                string   `json:"status"`
	State                 string   `json:"state"`
	Loaded                *bool    `json:"loaded"`
	IsLoaded              *bool    `json:"is_loaded"`
	IsLoading             *bool    `json:"is_loading"`
	Loading               *bool    `json:"loading"`
	Pinned                *bool    `json:"pinned"`
	IsPinned              *bool    `json:"is_pinned"`
	ContextLength         *float64 `json:"context_length"`
	MaxModelLen           *float64 `json:"max_model_len"`
	Vision                bool     `json:"vision"`
	SupportsVision        bool     `json:"supports_vision"`
	Modalities            []string `json:"modalities"`
	SupportedModalities   []string `json:"supported_modalities"`
	InputModalities       []string `json:"input_modalities"`
	Capabilities          []string `json:"capabilities"`
	AdditionalAliases     []string `json:"additional_aliases"`
	Aliases               []string `json:"aliases"`
	EmbeddingDimensions   *float64 `json:"embedding_dimensions"`
	Dimensions            *float64 `json:"dimensions"`
	HiddenSize            *float64 `json:"hidden_size"`
	Quantization          string   `json:"quantization"`
	Parameters            string   `json:"parameters"`
	ParameterSize         string   `json:"parameter_size"`
	MemoryBytes           *float64 `json:"memory_bytes"`
	ActualSize            *float64 `json:"actual_size"`
	ResidentEstimatedSize *float64 `json:"resident_estimated_size"`
	EstimatedSize         *float64 `json:"estimated_size"`
	DiskSize              *float64 `json:"disk_size"`
	FileSize              *float64 `json:"file_size"`
	SizeBytes             *float64 `json:"size_bytes"`
	Config                *struct {
		ModelType string `json:"model_type"`
	} `json:"config"`
}

func floatPtrToUint64(v *float64) uint64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v <= 0 {
		return 0
	}
	if *v >= float64(math.MaxUint64) {
		return math.MaxUint64
	}
	return uint64(*v)
}

func (r rawOMLXCatalogEntry) toCatalogEntry(defaultLoaded bool) omlxCatalogEntry {
	id := strings.TrimSpace(r.ID)
	if id == "" {
		id = strings.TrimSpace(r.Name)
	}
	modelType := strings.TrimSpace(r.ModelType)
	if modelType == "" {
		modelType = strings.TrimSpace(r.Type)
	}
	cfgModelType := strings.TrimSpace(r.ConfigModelType)
	if cfgModelType == "" && r.Config != nil {
		cfgModelType = strings.TrimSpace(r.Config.ModelType)
	}
	statusLower := strings.ToLower(strings.TrimSpace(r.Status))
	if statusLower == "" {
		statusLower = strings.ToLower(strings.TrimSpace(r.State))
	}
	loaded := defaultLoaded
	hasLoadState := r.Loaded != nil || r.IsLoaded != nil
	failed := statusLower == "failed" || statusLower == "error"
	switch {
	case r.Loaded != nil:
		loaded = *r.Loaded
	case r.IsLoaded != nil:
		loaded = *r.IsLoaded
	case statusLower == "loaded" || statusLower == "ready" || statusLower == "running":
		loaded = true
		hasLoadState = true
	case statusLower == "idle" || statusLower == "unloaded" || statusLower == "loading" || statusLower == "stopped" || failed:
		loaded = false
		hasLoadState = true
	}
	isLoading := false
	switch {
	case r.IsLoading != nil:
		isLoading = *r.IsLoading
	case r.Loading != nil:
		isLoading = *r.Loading
	case statusLower == "loading":
		isLoading = true
	}
	pinned := (r.Pinned != nil && *r.Pinned) || (r.IsPinned != nil && *r.IsPinned)
	params := strings.TrimSpace(r.Parameters)
	if params == "" {
		params = strings.TrimSpace(r.ParameterSize)
	}
	diskSize := floatPtrToUint64(r.DiskSize)
	if diskSize == 0 {
		diskSize = floatPtrToUint64(r.FileSize)
	}
	if diskSize == 0 {
		diskSize = floatPtrToUint64(r.SizeBytes)
	}
	return omlxCatalogEntry{
		ID:                    id,
		OwnedBy:               strings.TrimSpace(r.OwnedBy),
		ModelType:             modelType,
		EngineType:            strings.TrimSpace(r.EngineType),
		ConfigModelType:       cfgModelType,
		Loaded:                loaded,
		HasLoadState:          hasLoadState,
		IsLoading:             isLoading,
		Failed:                failed,
		Pinned:                pinned,
		ContextLength:         floatPtrToUint64(r.ContextLength),
		MaxModelLen:           floatPtrToUint64(r.MaxModelLen),
		Vision:                r.Vision || r.SupportsVision,
		Modalities:            r.Modalities,
		SupportedModalities:   r.SupportedModalities,
		InputModalities:       r.InputModalities,
		Capabilities:          r.Capabilities,
		AdditionalAliases:     append(slices.Clone(r.AdditionalAliases), r.Aliases...),
		EmbeddingDimensions:   int(min(maxOMLXEmbeddingDimensions, max(floatPtrToUint64(r.EmbeddingDimensions), floatPtrToUint64(r.Dimensions), floatPtrToUint64(r.HiddenSize)))),
		Quantization:          strings.TrimSpace(r.Quantization),
		Parameters:            params,
		MemoryBytes:           floatPtrToUint64(r.MemoryBytes),
		ActualSize:            floatPtrToUint64(r.ActualSize),
		ResidentEstimatedSize: floatPtrToUint64(r.ResidentEstimatedSize),
		EstimatedSize:         floatPtrToUint64(r.EstimatedSize),
		DiskSize:              diskSize,
	}
}

func decodeOMLXModelsStatus(body []byte) ([]omlxCatalogEntry, uint64, bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, 0, false
	}
	var rawEntries []rawOMLXCatalogEntry
	var poolUsedBytes uint64
	switch trimmed[0] {
	case '[':
		if err := json.Unmarshal(trimmed, &rawEntries); err != nil {
			return nil, 0, false
		}
	case '{':
		var doc struct {
			Models          json.RawMessage `json:"models"`
			Data            json.RawMessage `json:"data"`
			ModelMemoryUsed *float64        `json:"model_memory_used"`
			MemoryUsed      *float64        `json:"memory_used"`
			UsedBytes       *float64        `json:"used_bytes"`
			MemoryPressure  *struct {
				CurrentBytes *float64 `json:"current_bytes"`
			} `json:"memory_pressure"`
		}
		if err := json.Unmarshal(trimmed, &doc); err != nil {
			return nil, 0, false
		}
		var listRaw []byte
		if m := bytes.TrimSpace(doc.Models); len(m) > 0 && string(m) != "null" {
			listRaw = m
		} else if d := bytes.TrimSpace(doc.Data); len(d) > 0 && string(d) != "null" {
			listRaw = d
		} else {
			return nil, 0, false
		}
		if err := json.Unmarshal(listRaw, &rawEntries); err != nil {
			return nil, 0, false
		}
		for _, candidate := range []*float64{doc.ModelMemoryUsed, doc.MemoryUsed, doc.UsedBytes} {
			if v := floatPtrToUint64(candidate); v > poolUsedBytes {
				poolUsedBytes = v
			}
		}
		if doc.MemoryPressure != nil {
			if v := floatPtrToUint64(doc.MemoryPressure.CurrentBytes); v > poolUsedBytes {
				poolUsedBytes = v
			}
		}
	default:
		return nil, 0, false
	}
	entries := make([]omlxCatalogEntry, 0, len(rawEntries))
	for _, raw := range rawEntries {
		entry := raw.toCatalogEntry(false)
		if entry.ID == "" {
			continue
		}
		entries = append(entries, entry)
	}
	return entries, poolUsedBytes, true
}

func decodeOMLXLegacyModelsList(body []byte) ([]omlxCatalogEntry, bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, false
	}
	var doc struct {
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return nil, false
	}
	dataRaw := bytes.TrimSpace(doc.Data)
	if len(dataRaw) == 0 || string(dataRaw) == "null" {
		return nil, false
	}
	var rawEntries []rawOMLXCatalogEntry
	if err := json.Unmarshal(dataRaw, &rawEntries); err != nil {
		return nil, false
	}
	entries := make([]omlxCatalogEntry, 0, len(rawEntries))
	for _, raw := range rawEntries {
		entry := raw.toCatalogEntry(true)
		if entry.ID == "" {
			continue
		}
		entries = append(entries, entry)
	}
	return entries, true
}

func classifyOMLXModelRole(modelType, engineType, modelID string) string {
	classifyToken := func(raw string, strictUnknown bool) string {
		lower := strings.ToLower(strings.TrimSpace(raw))
		if lower == "" {
			return ""
		}
		switch lower {
		case "llm", "text", "chat", "causal_lm", "mlx-lm", "mlx_lm":
			return "llm"
		case "vlm", "vision", "multimodal", "mlx-vlm", "mlx_vlm":
			return "vlm"
		case "embedding", "embeddings", "embed":
			return "embedding"
		case "reranker", "rerank", "cross_encoder", "cross-encoder":
			return "reranker"
		case "decision", "classifier", "router", "systemone":
			return "decision"
		case "audio_tts", "tts":
			return "audio_tts"
		case "audio_stt", "stt", "asr", "whisper":
			return "audio_stt"
		case "audio_sts", "sts", "speech_to_speech":
			return "audio_sts"
		case "ocr":
			return "ocr"
		case "markitdown", "document":
			return "markitdown"
		}
		switch {
		case strings.Contains(lower, "embed"):
			return "embedding"
		case strings.Contains(lower, "rerank"):
			return "reranker"
		case strings.Contains(lower, "decision"):
			return "decision"
		case strings.Contains(lower, "audio_tts") || strings.Contains(lower, "tts"):
			return "audio_tts"
		case strings.Contains(lower, "audio_stt") || strings.Contains(lower, "stt") || strings.Contains(lower, "asr") || strings.Contains(lower, "whisper"):
			return "audio_stt"
		case strings.Contains(lower, "audio_sts") || strings.Contains(lower, "sts"):
			return "audio_sts"
		case strings.Contains(lower, "ocr"):
			return "ocr"
		case strings.Contains(lower, "markitdown"):
			return "markitdown"
		case strings.Contains(lower, "vlm") || strings.Contains(lower, "vision"):
			return "vlm"
		case strings.Contains(lower, "llm") || strings.Contains(lower, "mlx-lm") || strings.Contains(lower, "mlx_lm"):
			return "llm"
		}
		if strictUnknown {
			return "other"
		}
		return ""
	}
	if role := classifyToken(modelType, true); role != "" {
		return role
	}
	if role := classifyToken(engineType, false); role != "" {
		return role
	}
	lowerID := strings.ToLower(strings.TrimSpace(modelID))
	switch {
	case strings.Contains(lowerID, "embedding") || strings.Contains(lowerID, "-embed") || strings.Contains(lowerID, "embed-"):
		return "embedding"
	case strings.Contains(lowerID, "reranker") || strings.Contains(lowerID, "rerank"):
		return "reranker"
	case strings.Contains(lowerID, "markitdown"):
		return "markitdown"
	case strings.Contains(lowerID, "-ocr") || strings.Contains(lowerID, "ocr-") || strings.HasSuffix(lowerID, "/ocr"):
		return "ocr"
	case strings.Contains(lowerID, "whisper"):
		return "audio_stt"
	}
	// Preserve backward compatibility with minimal /v1/models mock fixtures that
	// omit model_type and engine_type.
	return "llm"
}

func parseOMLXParameterBillions(parameters, modelID string) float64 {
	for _, candidate := range []string{parameters, modelID} {
		if m := omlxParamCountPattern.FindStringSubmatch(candidate); len(m) == 2 {
			if parsed, err := strconv.ParseFloat(m[1], 64); err == nil && parsed > 0 {
				return parsed
			}
		}
	}
	return 0
}

// clampOMLXContextTokens protects <= 24 GiB unified-memory hosts from huge
// native context declarations (for example Qwen3.5-9B reporting 262144) so
// <= 64K minimal prompts, deferred external MCP loading, and rolling compaction
// actually activate (P1-7). explicitMax (LINGER_OMLX_MAX_CONTEXT_TOKENS)
// overrides the automatic 24 GiB clamp while remaining bounded by native length.
func clampOMLXContextTokens(nativeTokens, totalMemoryBytes, modelBytes uint64, modelID, parameters string, explicitMax uint64) uint64 {
	if nativeTokens == 0 {
		nativeTokens = defaultOMLXContextTokens
	}
	if explicitMax > 0 {
		if nativeTokens > explicitMax {
			return explicitMax
		}
		return nativeTokens
	}
	if totalMemoryBytes == 0 || totalMemoryBytes > UnifiedMemory24GiBThresholdBytes || nativeTokens <= omlx24GiBNativeContextClampAbove {
		return nativeTokens
	}
	paramB := parseOMLXParameterBillions(parameters, modelID)
	if modelBytes >= omlx24GiBHeavyModelBytes || paramB >= 7.0 {
		return omlx24GiBHeavyClampedContext
	}
	if (paramB > 0 && paramB <= 4.0) || (paramB == 0 && modelBytes > 0 && modelBytes < omlx24GiBHeavyModelBytes) {
		return omlx24GiBSmallClampedContext
	}
	return omlx24GiBHeavyClampedContext
}

// cacheLoadedSnapshot remembers the loaded rows (and host/pools) of a
// healthy snapshot for unexpected-exit crash reporting. A healthy snapshot
// also clears unexpectedExit and consecutiveUnhealthy ONLY when the backend is
// still on expectGen (captured before the health/snapshot probe started), so a
// stale pre-restart snapshot can never overwrite a newer generation's failure
// counters or crash state.
func (b *OMLXBackend) cacheLoadedSnapshot(snapshot wire.LocalModelsSnapshot, expectGen uint64) {
	if b == nil {
		return
	}
	var loaded []wire.LocalModel
	for _, m := range snapshot.Models {
		if m.State != "loaded" {
			continue
		}
		row := m
		if m.Endpoint != nil {
			endpoint := *m.Endpoint
			row.Endpoint = &endpoint
		}
		row.Error = nil
		loaded = append(loaded, row)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.processGeneration != expectGen || b.backendClosedLocked() {
		return
	}
	managed := b.isManagedLocked()
	if managed && (!b.running || b.deliberateStop || exitedClosed(b.exited)) {
		return
	}
	b.lastLoaded = loaded
	b.lastCrashIDs = nil
	if snapshot.Host != nil {
		host := *snapshot.Host
		b.lastHost = &host
	}
	b.lastPools = nil
	for _, pool := range snapshot.Pools {
		poolCopy := pool
		poolCopy.Holders = append([]wire.LocalModelPoolHolder(nil), pool.Holders...)
		b.lastPools = append(b.lastPools, poolCopy)
	}
	b.unexpectedExit = false
	b.consecutiveUnhealthy = 0
}

// unexpectedExitSnapshot builds a structured transient-crash snapshot for
// the cached loaded models when the managed process exited unexpectedly.
// It reports false for attached servers, deliberate stops, a still-running
// process (isolated probe miss), cross-generation snapshots, or when nothing
// was loaded.
func (b *OMLXBackend) unexpectedExitSnapshot(now time.Time, expectGen uint64) (wire.LocalModelsSnapshot, bool) {
	if b == nil {
		return wire.LocalModelsSnapshot{}, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.isManagedLocked() || b.deliberateStop || b.backendClosedLocked() || b.processGeneration != expectGen || !b.unexpectedExit || b.running || len(b.lastLoaded) == 0 {
		return wire.LocalModelsSnapshot{}, false
	}
	return b.buildCrashSnapshotLocked(now), true
}

// notePersistentUnhealthySnapshot counts a failed health read of a managed,
// non-deliberately-stopped backend on expectGen. Caller-cancelled contexts are
// excluded so cancelling a snapshot never inflates consecutiveUnhealthy or
// triggers a spurious managed restart. At 3 consecutive failures it reports
// the cached loaded models as a structured transient crash (persistent 503
// recovery), distinct from an isolated single probe blip.
func (b *OMLXBackend) notePersistentUnhealthySnapshot(ctx context.Context, now time.Time, expectGen uint64) (wire.LocalModelsSnapshot, bool) {
	if b == nil {
		return wire.LocalModelsSnapshot{}, false
	}
	if ctx != nil && ctx.Err() != nil {
		return wire.LocalModelsSnapshot{}, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.isManagedLocked() || b.deliberateStop || b.backendClosedLocked() || b.processGeneration != expectGen {
		return wire.LocalModelsSnapshot{}, false
	}
	b.consecutiveUnhealthy++
	if b.consecutiveUnhealthy < 3 || len(b.lastLoaded) == 0 {
		return wire.LocalModelsSnapshot{}, false
	}
	return b.buildCrashSnapshotLocked(now), true
}

// buildCrashSnapshotLocked converts cached loaded rows to failed crash rows.
// Caller holds b.mu and has verified len(lastLoaded) > 0.
func (b *OMLXBackend) buildCrashSnapshotLocked(now time.Time) wire.LocalModelsSnapshot {
	clear(b.modelContextPresets)
	models := make([]wire.LocalModel, 0, len(b.lastLoaded))
	b.lastCrashIDs = nil
	for _, cached := range b.lastLoaded {
		b.lastCrashIDs = append(b.lastCrashIDs, cached.ID)
		row := cached
		row.State = "failed"
		row.Endpoint = nil
		row.ConcurrencyProbing = nil
		row.Download = nil
		row.Error = &wire.LocalModelError{
			Code:   "HEALTH_CHECK_FAILED",
			Detail: "managed omlx process exited unexpectedly",
		}
		models = append(models, row)
	}
	var host *wire.LocalModelHost
	if b.lastHost != nil {
		hostCopy := *b.lastHost
		host = &hostCopy
	}
	pools := make([]wire.LocalModelPool, 0, len(b.lastPools))
	for _, pool := range b.lastPools {
		poolCopy := pool
		poolCopy.UsedBytes = 0
		poolCopy.Holders = []wire.LocalModelPoolHolder{}
		pools = append(pools, poolCopy)
	}
	return wire.LocalModelsSnapshot{
		Available:   true,
		ObservedAt:  now.UTC().Format(time.RFC3339Nano),
		ToolVersion: "omlx-adapter/v1",
		Host:        host,
		Pools:       pools,
		Models:      models,
	}
}

// TransientCrashModelIDs returns the model IDs reported by the most
// recent unexpected-exit / persistent-unhealthy crash snapshot (typed
// transient-crash producer signal), or nil after a healthy snapshot.
func (b *OMLXBackend) TransientCrashModelIDs() []string {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.lastCrashIDs...)
}

// AmbiguousSnapshotModelIDs returns any normalized wire model IDs that
// collided across multiple upstream oMLX catalog entries during the most
// recent healthy Snapshot (for example "org/model" and "org--model" both
// normalizing to "org--model").
func (b *OMLXBackend) AmbiguousSnapshotModelIDs() []string {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.lastAmbiguousIDs...)
}

// Snapshot queries oMLX's loopback /v1/models/status (falling back to
// /admin/api/models, then /v1/models) and telemetry endpoints, filters out
// non-LLM auxiliary models from Pi chat exposure, applies 24 GiB context
// clamping, updates <stateDir>/local-models/omlx-runtime.json atomically when
// configured, and returns a contract-valid LocalModelsSnapshot plus
// DirectPiModelSpecs for loaded models.
func (b *OMLXBackend) Snapshot(ctx context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	if b == nil {
		return wire.LocalModelsSnapshot{}, nil, errors.New("omlx backend is nil")
	}
	if now.IsZero() {
		now = b.now().UTC()
	}
	// Caller cancellation before probing says nothing about server health:
	// abort before touching health counters or telemetry state.
	if ctx != nil && ctx.Err() != nil {
		return wire.LocalModelsSnapshot{}, nil, ctx.Err()
	}
	// Snapshot a consistent configuration and processGeneration under b.mu
	// BEFORE any health or catalog I/O so a stale pre-restart snapshot never
	// mutates a newer generation's failure counters or cached state.
	b.mu.Lock()
	cfg := b.cfg
	snapGen := b.processGeneration
	snapExited := b.exited
	managed := b.isManagedLocked()
	baseURL := b.baseURL
	b.mu.Unlock()

	health := b.AssessHealth(ctx)
	if !health.Healthy {
		// Exclude caller-initiated context cancellations (and caller-imposed
		// deadlines when the server was merely unreachable, as distinct from
		// internal telemetry probe timeouts where ctx.Err() stays nil) from
		// counting toward consecutiveUnhealthy or triggering recovery.
		if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
			return wire.LocalModelsSnapshot{}, nil, ctx.Err()
		}
		if ctx != nil && ctx.Err() != nil && health.Reason == OMLXHealthReasonUnreachable {
			return wire.LocalModelsSnapshot{}, nil, ctx.Err()
		}
		// A confirmed unexpected exit of the managed process (not an
		// attached server, not a deliberate stop, not a single probe blip
		// while the process still runs) reports the previously loaded
		// models as a structured transient crash row so bounded crash
		// auto-restart can restore them once LoadModel restarts the
		// process and readiness returns.
		if crashSnap, crashed := b.unexpectedExitSnapshot(now, snapGen); crashed {
			return crashSnap, nil, nil
		}
		if crashSnap, crashed := b.notePersistentUnhealthySnapshot(ctx, now, snapGen); crashed {
			return crashSnap, nil, nil
		}
		return wire.LocalModelsSnapshot{}, nil, fmt.Errorf("omlx backend unhealthy: %s", health.Reason)
	}

	b.mu.Lock()
	observedUnconfirmedSeqs := b.snapshotUnconfirmedSeqsLocked(snapGen)
	b.mu.Unlock()
	entries, statusPoolUsedBytes, hasLoadedFlag, err := b.listCatalogModels(ctx)
	if err != nil {
		return wire.LocalModelsSnapshot{}, nil, err
	}
	type confirmedClearItem struct {
		servedID string
		role     omlxTargetRole
	}
	confirmedUnconfirmedClear := make([]confirmedClearItem, 0, len(entries))
	for _, entry := range entries {
		servedID := strings.TrimSpace(entry.ID)
		if servedID == "" || entry.IsLoading {
			continue
		}
		if (entry.HasLoadState && entry.Loaded) || (entry.Failed && !entry.Loaded) {
			entryRole := classifyOMLXModelRole(entry.ModelType, entry.EngineType, servedID)
			targetRole := omlxTargetRoleChat
			if entryRole != "llm" && entryRole != "vlm" {
				targetRole = omlxTargetRoleAux
			}
			confirmedUnconfirmedClear = append(confirmedUnconfirmedClear, confirmedClearItem{
				servedID: servedID,
				role:     targetRole,
			})
		}
	}
	var stats *OMLXStatsSnapshot
	if fetched, statsErr := b.telemetry.FetchStats(ctx); statsErr == nil {
		stats = &fetched
	}

	guard := cfg.EffectiveMemoryGuard()
	baseConcurrency := uint64(guard.MaxConcurrentRequests)
	memBudget := ComputeUnifiedMemoryBudget(cfg.TotalMemoryBytes, 0)
	safeRedline := computeUnifiedMemorySafeRedlineBytes(cfg.TotalMemoryBytes, 0)
	v1URL := baseURL + "/v1"

	models := make([]wire.LocalModel, 0, len(entries))
	specs := make([]DirectPiModelSpec, 0, len(entries))
	seenIDs := make(map[string]struct{}, len(entries))
	exactCatalogIDs := make(map[string]bool, len(entries))
	seenServedByWireID := make(map[string]string, len(entries))
	ambiguousWireIDs := make(map[string]struct{})
	seenAuxServedByWireID := make(map[string]string, len(entries))
	ambiguousAuxWireIDs := make(map[string]struct{})
	servedByWireID := make(map[string]string, len(entries))
	chatServedByID := make(map[string]bool, len(entries))
	auxServedByID := make(map[string]bool, len(entries))
	aliasesByLower := make(map[string]string)
	configTypes := make(map[string]string, len(entries))
	pinnedByID := make(map[string]bool, len(entries))

	var (
		usedPoolBytes        uint64
		firstChatModel       string
		loadedChatModel      string
		firstEmbeddingModel  string
		loadedEmbeddingModel string
		firstRerankModel     string
		loadedRerankModel    string
		firstDecisionModel   string
		loadedDecisionModel  string
		embeddingModels      []OMLXEmbeddingModel
		observedPinnedAuxIDs []string
		pinCandidates        []omlxAuxPinCandidate
	)

	for _, entry := range entries {
		servedID := strings.TrimSpace(entry.ID)
		if servedID == "" {
			continue
		}
		exactCatalogIDs[servedID] = true
		wireID := normalizeOMLXWireModelID(servedID)
		if wireID != "" {
			if prevServed, exists := seenServedByWireID[wireID]; exists && prevServed != servedID {
				ambiguousWireIDs[wireID] = struct{}{}
			} else if !exists {
				seenServedByWireID[wireID] = servedID
			}
		}
		if entry.Pinned {
			pinnedByID[servedID] = true
		}
		if entry.ConfigModelType != "" {
			configTypes[servedID] = entry.ConfigModelType
			if wireID != "" {
				configTypes[wireID] = entry.ConfigModelType
			}
		}
		for _, alias := range entry.AdditionalAliases {
			if a := strings.TrimSpace(alias); a != "" {
				aliasesByLower[strings.ToLower(a)] = servedID
			}
		}

		role := classifyOMLXModelRole(entry.ModelType, entry.EngineType, servedID)
		if role != "llm" && role != "vlm" {
			auxServedByID[servedID] = true
			if wireID != "" {
				if prevAux, exists := seenAuxServedByWireID[wireID]; exists && prevAux != servedID {
					ambiguousAuxWireIDs[wireID] = struct{}{}
				} else if !exists {
					seenAuxServedByWireID[wireID] = servedID
				}
			}
			if (role == "embedding" || role == "reranker") && entry.Pinned {
				observedPinnedAuxIDs = append(observedPinnedAuxIDs, servedID)
			}
			switch role {
			case "embedding":
				if firstEmbeddingModel == "" {
					firstEmbeddingModel = servedID
				}
				if entry.Loaded && loadedEmbeddingModel == "" {
					loadedEmbeddingModel = servedID
				}
				embState := "loaded"
				if hasLoadedFlag {
					switch {
					case entry.Loaded:
						embState = "loaded"
					case entry.IsLoading:
						embState = "loading"
					default:
						embState = "idle"
					}
				}
				embWireID := wireID
				if embWireID == "" {
					embWireID = servedID
				}
				var embVRAM uint64
				if !hasLoadedFlag || entry.Loaded {
					embVRAM = entry.effectiveMemoryBytes(true)
				}
				embeddingModels = append(embeddingModels, buildOMLXEmbeddingModel(embWireID, servedID, v1URL, b.apiKey, embState, entry, embVRAM))
			case "reranker":
				if firstRerankModel == "" {
					firstRerankModel = servedID
				}
				if entry.Loaded && loadedRerankModel == "" {
					loadedRerankModel = servedID
				}
			case "decision":
				if firstDecisionModel == "" {
					firstDecisionModel = servedID
				}
				if entry.Loaded && loadedDecisionModel == "" {
					loadedDecisionModel = servedID
				}
			}
			if hasLoadedFlag && entry.Loaded {
				usedPoolBytes += entry.effectiveMemoryBytes(true)
			}
			if hasLoadedFlag && b.apiKey != "" && (role == "embedding" || role == "reranker") && !entry.Pinned {
				size := entry.effectiveMemoryBytes(entry.Loaded)
				if size > 0 && size <= omlxMaxPinnedAuxModelBytes {
					pinCandidates = append(pinCandidates, omlxAuxPinCandidate{
						servedID: servedID,
					})
				}
			}
			continue
		}

		if wireID == "" {
			continue
		}
		if _, dup := seenIDs[wireID]; dup {
			ambiguousWireIDs[wireID] = struct{}{}
			continue
		}
		seenIDs[wireID] = struct{}{}

		state := "loaded"
		if hasLoadedFlag {
			switch {
			case entry.Loaded:
				state = "loaded"
			case entry.IsLoading:
				state = "loading"
			default:
				state = "idle"
			}
		}
		if firstChatModel == "" {
			firstChatModel = servedID
		}
		if state == "loaded" && loadedChatModel == "" {
			loadedChatModel = servedID
		}

		memBytes := entry.effectiveMemoryBytes(state == "loaded")
		if state == "loaded" {
			usedPoolBytes += memBytes
		}
		nativeContextTokens := entry.effectiveContextTokens()
		unclampedNative := nativeContextTokens
		if unclampedNative == 0 {
			unclampedNative = defaultOMLXContextTokens
		}
		meta := omlxModelContextMeta{
			nativeContextTokens: unclampedNative,
			memoryBytes:         memBytes,
			servedID:            servedID,
			parameters:          entry.Parameters,
		}
		b.mu.Lock()
		if b.modelContextMeta == nil {
			b.modelContextMeta = make(map[string]omlxModelContextMeta)
		}
		b.modelContextMeta[wireID] = meta
		b.modelContextMeta[servedID] = meta
		b.mu.Unlock()
		contextTokens := clampOMLXContextTokens(
			nativeContextTokens,
			cfg.TotalMemoryBytes,
			memBytes,
			servedID,
			entry.Parameters,
			b.effectiveModelMaxContextTokens(wireID, servedID),
		)
		family := DetectOMLXModelFamily(servedID, "")
		profile := ResolveOMLXProfile(servedID, family, contextTokens)
		vision := role == "vlm" || entry.Vision || slices.ContainsFunc(entry.Modalities, func(m string) bool {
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
		if stats != nil && state == "loaded" {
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

		rowConcurrency := memBudget.MaxSafeConcurrency(memBytes, baseConcurrency)
		if rowConcurrency == 0 {
			rowConcurrency = 1
		}
		var fitsNow *bool
		var pressureWarning *wire.LocalModelPressureWarning
		if cfg.TotalMemoryBytes > 0 && cfg.TotalMemoryBytes <= UnifiedMemory24GiBThresholdBytes && safeRedline > 0 && memBytes > 0 {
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
		var endpoint *wire.LocalModelEndpoint
		if state == "loaded" {
			endpoint = &wire.LocalModelEndpoint{BaseURL: v1URL}
		}

		row := wire.LocalModel{
			ID:                    wireID,
			Name:                  clip(servedID, 120),
			DisplayName:           clip(servedID, 120),
			Description:           "Served locally via oMLX.",
			Quant:                 quant,
			QuantMethod:           "mlx",
			Parameters:            clip(strings.TrimSpace(entry.Parameters), 32),
			ContextTokens:         min(contextTokens, maxWireInteger),
			Vision:                vision,
			MemoryBytes:           min(memBytes, maxWireInteger),
			Fit:                   fit,
			Pool:                  poolID,
			OffloadMode:           offload,
			State:                 state,
			FitsNow:               fitsNow,
			MemoryPressureWarning: pressureWarning,
			Availability:          wire.LocalModelAvailability{Downloadable: true},
			Endpoint:              endpoint,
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
		sanitizeModel(&row, kitpolicy.Current().Catalog)
		if err := checkModel(row); err != nil {
			continue
		}
		models = append(models, row)
		servedByWireID[wireID] = servedID
		chatServedByID[servedID] = true

		if state == "loaded" {
			specManaged := strings.TrimSpace(cfg.BinaryPath) != ""
			spec := DirectPiModelSpec{
				Provider:            providerID,
				Model:               servedID,
				ModelID:             wireID,
				PiModel:             piModel,
				Name:                clip(servedID, 120),
				API:                 "openai-completions",
				BaseURL:             v1URL,
				ContextTokens:       contextTokens,
				NativeContextTokens: unclampedNative,
				Vision:              vision,
				Efforts:             slices.Clone(profile.Efforts),
				DefaultEffort:       profile.DefaultEffort,
				APIKeyFile:          strings.TrimSpace(cfg.APIKeyFile),
				APIKey:              b.apiKey,
				Engine:              EngineOMLX,
				Managed:             &specManaged,
				Family:              family,
			}
			specs = append(specs, spec)
		}
	}

	b.noteCatalogObservedAuxPins(snapGen, snapExited, baseURL, observedPinnedAuxIDs, pinnedByID)

	// Best-effort pin newly discovered lightweight (<= 2 GiB) embedding/reranker
	// models within a bounded per-snapshot budget and generation-scoped retry
	// state so LLM prefill never evicts them into cold reloads.
	b.pinAuxiliaryModelsForSnapshot(ctx, snapGen, snapExited, baseURL, pinCandidates, pinnedByID)

	if statusPoolUsedBytes > usedPoolBytes {
		usedPoolBytes = statusPoolUsedBytes
	}

	chatModel := loadedChatModel
	if chatModel == "" {
		chatModel = firstChatModel
	}
	embeddingModel := loadedEmbeddingModel
	if embeddingModel == "" {
		embeddingModel = firstEmbeddingModel
	}
	rerankModel := loadedRerankModel
	if rerankModel == "" {
		rerankModel = firstRerankModel
	}
	decisionModel := loadedDecisionModel
	if decisionModel == "" {
		decisionModel = firstDecisionModel
	}
	if decisionModel == "" {
		decisionModel = chatModel
	}
	descriptor := OMLXRuntimeDescriptor{
		Version:        1,
		BaseURL:        baseURL,
		APIKey:         b.apiKey,
		APIKeyFile:     strings.TrimSpace(cfg.APIKeyFile),
		ChatModel:      chatModel,
		EmbeddingModel: embeddingModel,
		RerankModel:    rerankModel,
		DecisionModel:  decisionModel,
		UpdatedAt:      now.UTC().Format(time.RFC3339),
	}

	var nextAmbiguousIDs []string
	if len(ambiguousWireIDs) > 0 {
		nextAmbiguousIDs = make([]string, 0, len(ambiguousWireIDs))
		for id := range ambiguousWireIDs {
			nextAmbiguousIDs = append(nextAmbiguousIDs, id)
		}
		slices.Sort(nextAmbiguousIDs)
	}

	auxUniqueWireModels := make(map[string]string, len(seenAuxServedByWireID))
	for wireID, auxServed := range seenAuxServedByWireID {
		if _, amb := ambiguousAuxWireIDs[wireID]; amb {
			continue
		}
		if auxServedByID[wireID] && wireID != auxServed {
			continue
		}
		auxUniqueWireModels[wireID] = auxServed
	}

	auxPinAliases := make(map[string]string, len(auxServedByID)+len(embeddingModels))
	for wireID, servedID := range seenServedByWireID {
		if _, amb := ambiguousWireIDs[wireID]; amb {
			continue
		}
		if servedByWireID[wireID] != "" || !auxServedByID[servedID] {
			continue
		}
		if exactCatalogIDs[wireID] && wireID != servedID {
			continue
		}
		auxPinAliases[wireID] = servedID
	}

	if len(embeddingModels) > 0 {
		embBaseWireCounts := make(map[string]int, len(embeddingModels))
		for i := range embeddingModels {
			embBaseWireCounts[embeddingModels[i].ID]++
		}
		reservedIDs := make(map[string]struct{}, len(exactCatalogIDs)+len(seenServedByWireID)+len(embeddingModels))
		for exactID := range exactCatalogIDs {
			reservedIDs[exactID] = struct{}{}
		}
		for wireID := range seenServedByWireID {
			reservedIDs[wireID] = struct{}{}
		}
		claimedEmbIDs := make(map[string]struct{}, len(embeddingModels))
		for i := range embeddingModels {
			em := &embeddingModels[i]
			baseID := em.ID
			_, chatCollision := servedByWireID[baseID]
			_, wireAmbiguous := ambiguousWireIDs[baseID]
			exactOtherCollision := exactCatalogIDs[baseID] && baseID != em.ServedModel
			_, dupEmbID := claimedEmbIDs[baseID]
			if chatCollision || wireAmbiguous || exactOtherCollision || dupEmbID {
				aliasID := disambiguateOMLXAuxWireID(em.ServedModel, baseID, embBaseWireCounts[baseID] > 1, reservedIDs)
				em.ID = aliasID
				auxPinAliases[aliasID] = em.ServedModel
			}
			reservedIDs[em.ID] = struct{}{}
			claimedEmbIDs[em.ID] = struct{}{}
		}
	}

	var contentChanged bool
	descriptorPath := strings.TrimSpace(cfg.RuntimeDescriptorPath)
	b.mu.Lock()
	b.lastAmbiguousIDs = nextAmbiguousIDs
	snapStillCurrent := b.processGeneration == snapGen && (!managed || !b.deliberateStop) && !b.backendClosedLocked()
	if snapStillCurrent {
		// Merge (do not replace): a model temporarily omitted from the
		// catalog (e.g. queued async load) stays resolvable/handlable.
		if b.servedModels == nil {
			b.servedModels = make(map[string]string, len(servedByWireID))
		}
		if b.auxServedModels == nil {
			b.auxServedModels = make(map[string]bool, len(auxServedByID))
		}
		for servedID := range auxServedByID {
			b.auxServedModels[servedID] = true
		}
		for wireID, servedID := range servedByWireID {
			b.servedModels[wireID] = servedID
			delete(b.auxServedModels, servedID)
		}
		b.chatWireModels = servedByWireID
		b.currentChatServedIDs = chatServedByID
		b.currentAuxServedIDs = auxServedByID
		b.auxPinAliases = auxPinAliases
		b.auxUniqueWireModels = auxUniqueWireModels
		b.mergeModelAliasesLocked(aliasesByLower)
		b.configModelTypes = configTypes
		b.pinnedModels = pinnedByID
		b.embeddingModels = embeddingModels
		b.lastDescriptor = descriptor
		b.hasDescriptor = true
		if len(observedUnconfirmedSeqs) > 0 {
			for _, item := range confirmedUnconfirmedClear {
				b.clearUnconfirmedAsyncTimeoutIfSeqLocked(item.servedID, item.role, snapGen, observedUnconfirmedSeqs)
				if item.role == omlxTargetRoleAux {
					if wireKey := omlxAsyncModelKey(item.servedID); wireKey != "" && servedByWireID[wireKey] == "" {
						b.clearUnconfirmedAsyncTimeoutIfSeqLocked(item.servedID, omlxTargetRoleAny, snapGen, observedUnconfirmedSeqs)
					}
				}
			}
		}
		if descriptorPath != "" && (!b.hasWrittenDescriptor || !b.lastWrittenDescriptor.sameContent(descriptor)) {
			contentChanged = true
		}
	}
	b.mu.Unlock()

	if snapStillCurrent && descriptorPath != "" {
		wrote, writeErr := publishOMLXRuntimeDescriptor(descriptorPath, descriptor, contentChanged)
		if writeErr != nil {
			slog.Warn("local_models.omlx_runtime_descriptor_write_failed", "error", writeErr)
		} else if wrote {
			b.mu.Lock()
			if b.processGeneration == snapGen && !b.backendClosedLocked() {
				b.lastWrittenDescriptor = descriptor
				b.hasWrittenDescriptor = true
			}
			b.mu.Unlock()
		}
	}

	var pools []wire.LocalModelPool
	if cfg.TotalMemoryBytes > 0 {
		poolID := "unified"
		poolKindVal := "unified"
		if runtime.GOOS != "darwin" {
			poolID = "system"
			poolKindVal = "system"
		}
		holders := make([]wire.LocalModelPoolHolder, 0, len(models))
		for _, m := range models {
			if m.State == "loaded" && m.MemoryBytes > 0 {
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
				TotalBytes: min(cfg.TotalMemoryBytes, maxWireInteger),
				UsedBytes:  min(usedPoolBytes, maxWireInteger),
				Holders:    holders,
			},
		}
	} else {
		pools = []wire.LocalModelPool{}
	}

	host := omlxHostInfo(cfg.ModelDir, DiskFreeBytes)
	if cfg.TotalMemoryBytes > 0 {
		host.RamTotalBytes = min(cfg.TotalMemoryBytes, maxWireInteger)
	}
	snapshot := wire.LocalModelsSnapshot{
		Available:   true,
		ObservedAt:  now.UTC().Format(time.RFC3339Nano),
		ToolVersion: "omlx-adapter/v1",
		Host:        &host,
		Pools:       pools,
		Models:      models,
	}
	b.cacheLoadedSnapshot(snapshot, snapGen)
	return snapshot, specs, nil
}

func (b *OMLXBackend) listCatalogModels(ctx context.Context) (entries []omlxCatalogEntry, poolUsedBytes uint64, hasLoadedFlag bool, err error) {
	if entries, poolUsedBytes, ok, fetchErr := b.fetchModelsStatus(ctx, "/v1/models/status"); fetchErr != nil {
		return nil, 0, false, fetchErr
	} else if ok {
		return entries, poolUsedBytes, true, nil
	}
	if entries, poolUsedBytes, ok, fetchErr := b.fetchModelsStatus(ctx, "/admin/api/models"); fetchErr != nil {
		return nil, 0, false, fetchErr
	} else if ok {
		return entries, poolUsedBytes, true, nil
	}
	legacy, legacyErr := b.listLegacyModels(ctx)
	if legacyErr != nil {
		return nil, 0, false, legacyErr
	}
	return legacy, 0, false, nil
}

func (b *OMLXBackend) fetchModelsStatus(ctx context.Context, path string) ([]omlxCatalogEntry, uint64, bool, error) {
	entries, poolUsed, ok, _, _ := b.fetchModelsStatusTyped(ctx, path)
	return entries, poolUsed, ok, nil
}

// fetchModelsStatusTyped additionally reports transport failure (dial/EOF/
// context errors) distinctly from genuine unsupported HTTP statuses: a
// transport failure is never an "unsupported endpoint" signal.
func (b *OMLXBackend) fetchModelsStatusTyped(ctx context.Context, path string) ([]omlxCatalogEntry, uint64, bool, int, bool) {
	return b.fetchModelsStatusTypedAt(ctx, b.currentBaseURL(), path)
}

func (b *OMLXBackend) fetchModelsStatusTypedAt(ctx context.Context, baseURL, path string) ([]omlxCatalogEntry, uint64, bool, int, bool) {
	endpoint := baseURL + path
	if validatedLoopbackURL(endpoint) == "" {
		return nil, 0, false, 0, false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, 0, false, 0, false
	}
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := b.client.Do(req)
	if err != nil {
		return nil, 0, false, 0, true
	}
	defer func() { _ = resp.Body.Close() }()
	statusCode := resp.StatusCode
	if statusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, 0, false, statusCode, false
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOMLXModelsBodyBytes+1))
	if err != nil {
		return nil, 0, false, statusCode, false
	}
	if len(body) > maxOMLXModelsBodyBytes {
		return nil, 0, false, statusCode, false
	}
	entries, poolUsed, ok := decodeOMLXModelsStatus(body)
	if !ok {
		return nil, 0, false, statusCode, false
	}
	return entries, poolUsed, true, statusCode, false
}

// isUnsupportedStatusCode reports whether an HTTP status explicitly means
// the status endpoint is unsupported (only 404/405/501 ever count).
func isUnsupportedStatusCode(statusCode int) bool {
	return statusCode == http.StatusNotFound || statusCode == http.StatusMethodNotAllowed || statusCode == http.StatusNotImplemented
}

func (b *OMLXBackend) listLegacyModels(ctx context.Context) ([]omlxCatalogEntry, error) {
	entries, _, err := b.listLegacyModelsTyped(ctx)
	return entries, err
}

// listLegacyModelsTyped additionally preserves the HTTP status code so
// callers can distinguish a permanently unsupported legacy endpoint
// (404/405/501) from transient failures (5xx, transport, decode).
// statusCode is 0 for transport/build failures.
func (b *OMLXBackend) listLegacyModelsTyped(ctx context.Context) ([]omlxCatalogEntry, int, error) {
	return b.listLegacyModelsTypedAt(ctx, b.currentBaseURL())
}

func (b *OMLXBackend) listLegacyModelsTypedAt(ctx context.Context, baseURL string) ([]omlxCatalogEntry, int, error) {
	endpoint := baseURL + "/v1/models"
	if validatedLoopbackURL(endpoint) == "" {
		return nil, 0, errors.New("refusing non-loopback omlx models request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, 0, errors.New("build omlx models request")
	}
	if b.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+b.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := b.client.Do(req)
	if err != nil {
		return nil, 0, errors.New("omlx models endpoint unreachable")
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, resp.StatusCode, fmt.Errorf("omlx models endpoint returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOMLXModelsBodyBytes+1))
	if err != nil {
		return nil, resp.StatusCode, errors.New("read omlx models response")
	}
	if len(body) > maxOMLXModelsBodyBytes {
		return nil, resp.StatusCode, errors.New("omlx models response exceeded size cap")
	}
	entries, ok := decodeOMLXLegacyModelsList(body)
	if !ok {
		return nil, resp.StatusCode, errors.New("decode omlx models response")
	}
	return entries, resp.StatusCode, nil
}

// NormalizeOMLXModelID converts a raw served oMLX model name (e.g.
// "team/sample-embedding") into its canonical wire/catalog ID
// ("team--sample-embedding").
func NormalizeOMLXModelID(servedID string) string {
	return normalizeOMLXWireModelID(servedID)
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

const maxOMLXDisambiguatedAuxIDBytes = 148

func disambiguateOMLXAuxWireID(servedID, baseWireID string, forceHash bool, reserved map[string]struct{}) string {
	const prefix = "omlx-aux--"
	stem := strings.TrimSpace(baseWireID)
	if stem == "" {
		stem = "model"
	}
	if !forceHash {
		plain := prefix + stem
		if len(plain) <= maxOMLXDisambiguatedAuxIDBytes && ValidModelID(plain) {
			if _, exists := reserved[plain]; !exists {
				return plain
			}
		}
	}
	sum := sha256.Sum256([]byte(servedID))
	hashSuffix := "--" + hex.EncodeToString(sum[:4])
	maxStem := maxOMLXDisambiguatedAuxIDBytes - len(prefix) - len(hashSuffix)
	clippedStem := strings.TrimRight(clip(stem, maxStem), "._:-")
	if clippedStem == "" {
		clippedStem = "model"
	}
	cand := prefix + clippedStem + hashSuffix
	if _, exists := reserved[cand]; !exists && ValidModelID(cand) {
		return cand
	}
	for seq := 2; ; seq++ {
		seqSuffix := fmt.Sprintf("%s-%d", hashSuffix, seq)
		seqStemMax := maxOMLXDisambiguatedAuxIDBytes - len(prefix) - len(seqSuffix)
		seqStem := strings.TrimRight(clip(stem, max(seqStemMax, 1)), "._:-")
		if seqStem == "" {
			seqStem = "m"
		}
		next := prefix + seqStem + seqSuffix
		if _, exists := reserved[next]; !exists && ValidModelID(next) {
			return next
		}
	}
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

func omlxHostInfo(modelDir string, freeBytes func(string) (uint64, error)) wire.LocalModelHost {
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
	if dir := strings.TrimSpace(modelDir); dir != "" {
		host.ModelsDir = clip(dir, 4096)
		info, err := os.Stat(dir)
		exists := err == nil && info.IsDir()
		host.ModelsDirExists = &exists
		// When the legacy library is unavailable this is the Computer's
		// only host snapshot. Probe the model volume, not the working directory.
		if exists {
			if free, err := freeBytes(dir); err == nil {
				host.DiskFreeBytes = min(free, maxWireInteger)
			}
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

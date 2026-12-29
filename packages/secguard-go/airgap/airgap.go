// Package airgap coordinates process-wide Air-Gapped Mode (strict loopback-only
// outbound enforcement) across Go services in LingerX.
package airgap

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"weak"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// StateFileName is the shared atomic state file written inside LINGER_HOME
	// so Desktop, TeamHub, Node Services, Local Daemon, and CLI stay synchronized
	// across cold starts with zero database migrations.
	StateFileName = "airgap-state.json"
	// EnvVar activates fail-closed Air-Gapped Mode from process startup.
	EnvVar = "LINGER_AIRGAP_MODE"
	// ErrorCodeBlocked is the stable wire error code for blocked outbound calls.
	ErrorCodeBlocked = "AIRGAP_BLOCKED"
	// ErrorCodeCloudModelBlocked is the stable HTTP error code returned when a
	// cloud LLM provider or proxy is refused under Air-Gapped Mode.
	ErrorCodeCloudModelBlocked = "AIRGAP_CLOUD_MODEL_BLOCKED"
	// FailureCodeCloudModelBlocked is the snake_case runtime failure contract
	// code recorded on failed Runs when Air-Gapped Mode refuses a cloud model.
	FailureCodeCloudModelBlocked = "airgap_cloud_model_blocked"
)

// ErrBlocked aliases networkactivity.ErrBlockedByAirgap so callers can match
// with errors.Is regardless of which layer rejected the call.
var ErrBlocked = networkactivity.ErrBlockedByAirgap

// StateFile is the on-disk schema for <LINGER_HOME>/airgap-state.json.
type StateFile struct {
	Version   int    `json:"version"`
	Enabled   bool   `json:"enabled"`
	UpdatedAt string `json:"updatedAt,omitempty"`
	Source    string `json:"source,omitempty"`
}

// State is a point-in-time snapshot of the process Air-Gapped Mode state.
type State struct {
	Enabled      bool   `json:"enabled"`
	InstanceID   string `json:"instance_id,omitempty"`
	Generation   uint64 `json:"generation,omitempty"`
	UpdatedAt    string `json:"updated_at,omitempty"`
	Source       string `json:"source,omitempty"`
	BlockedCount int64  `json:"blocked_count"`
}

// BlockedError wraps an Air-Gapped Mode rejection with a stable error code and
// actionable hint (never leaking URLs, headers, or credentials).
type BlockedError struct {
	Code            string
	Message         string
	SuggestedAction string
}

func (e *BlockedError) Error() string {
	if e == nil {
		return ErrBlocked.Error()
	}
	if e.Message != "" {
		return e.Message
	}
	return ErrBlocked.Error()
}

func (e *BlockedError) Unwrap() error {
	return ErrBlocked
}

// NewCloudModelBlockedError builds a structured refusal error for cloud models
// and cloud-forwarding gateways (such as Magpie or remote BYOK).
func NewCloudModelBlockedError(detail string) *BlockedError {
	msg := "Air-Gapped Mode is active: cloud models are blocked. Switch to a local model to continue."
	if strings.TrimSpace(detail) != "" {
		msg = strings.TrimSpace(detail)
	}
	return &BlockedError{
		Code:            ErrorCodeCloudModelBlocked,
		Message:         msg,
		SuggestedAction: "switch_local_model",
	}
}

type closer interface {
	CloseIdleConnections()
}

type transportGuardConfig struct {
	ledger *networkactivity.Ledger
	source string
	kind   string
}

var (
	enabledFlag         atomic.Bool
	stateGeneration     atomic.Uint64
	blockedCount        atomic.Int64
	stateMu             sync.RWMutex
	instanceIDStr       string
	updatedAtStr        string
	sourceStr           string
	stateFilePath       string
	listeners           = map[uint64]func(bool){}
	nextListener        uint64
	transports          = map[closer]struct{}{}
	weakTransports      = map[weak.Pointer[http.Transport]]struct{}{}
	loopbackPool        = newLoopbackTransport()
	defaultOnce         sync.Once
	defaultGuardConfig  atomic.Pointer[transportGuardConfig]
	defaultGuardApplied atomic.Bool
	defaultTransportRef atomic.Pointer[http.Transport]
	guardedTransportsMu sync.RWMutex
	guardedTransports   = map[weak.Pointer[http.Transport]]*atomic.Pointer[transportGuardConfig]{}
)

func newTransportGuardConfig(ledger *networkactivity.Ledger, source, kind string) *transportGuardConfig {
	if source == "" {
		source = "sync"
	}
	if kind == "" {
		kind = "unknown"
	}
	return &transportGuardConfig{
		ledger: ledger,
		source: source,
		kind:   kind,
	}
}

func newInstanceID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func init() {
	instanceIDStr = newInstanceID()
	stateGeneration.Store(1)
	netaddr.SetAirgapModeProvider(Enabled)
	networkactivity.SetAirgapChecker(func(req *http.Request) bool {
		if !Enabled() || req == nil || req.URL == nil {
			return false
		}
		return CheckURL(req.URL.String()) != nil
	})
	defaultGuardConfig.Store(newTransportGuardConfig(nil, "sync", "unknown"))
	installDefaultTransportGuardOnInit()
}

func installDefaultTransportGuardOnInit() {
	if dt, ok := http.DefaultTransport.(*http.Transport); ok && dt != nil {
		guardTransportFieldsOnce(dt, &defaultGuardConfig)
		RegisterTransport(dt)
		defaultTransportRef.Store(dt)
		defaultGuardApplied.Store(true)
	}
}

func newLoopbackTransport() *http.Transport {
	var base *http.Transport
	if dt, ok := http.DefaultTransport.(*http.Transport); ok && dt != nil {
		base = dt.Clone()
	} else {
		base = &http.Transport{
			MaxIdleConns:        100,
			IdleConnTimeout:     90 * time.Second,
			TLSHandshakeTimeout: 10 * time.Second,
		}
	}
	// Never inherit ambient HTTP(S)_PROXY or PAC rules in Air-Gapped Mode.
	base.Proxy = nil
	base.DialContext = netaddr.DialContext(netaddr.PolicyLoopbackOnly, 15*time.Second)
	return base
}

// EnvEnabled reports whether LINGER_AIRGAP_MODE enables Air-Gapped Mode.
func EnvEnabled() bool {
	raw := strings.TrimSpace(strings.ToLower(os.Getenv(EnvVar)))
	return raw == "1" || raw == "true" || raw == "yes" || raw == "on"
}

// StatePathForHome returns <homeDir>/airgap-state.json when homeDir is
// non-empty, or falls back to ~/.linger/airgap-state.json (matching Node
// airgap-state.ts) when homeDir is empty.
func StatePathForHome(homeDir string) string {
	trimmed := strings.TrimSpace(homeDir)
	if trimmed == "" {
		userHome, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(userHome) == "" {
			return ""
		}
		trimmed = filepath.Join(strings.TrimSpace(userHome), ".linger")
	}
	return filepath.Join(trimmed, StateFileName)
}

// ReadStateFile reads <path> if present; missing files return enabled=false.
func ReadStateFile(path string) (StateFile, bool, error) {
	if strings.TrimSpace(path) == "" {
		return StateFile{Version: 1}, false, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return StateFile{Version: 1}, false, nil
		}
		return StateFile{Version: 1}, false, err
	}
	var parsed StateFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return StateFile{Version: 1}, false, err
	}
	if parsed.Version == 0 {
		parsed.Version = 1
	}
	return parsed, true, nil
}

// WriteStateFileAtomic persists state atomically with 0600 permissions.
func WriteStateFileAtomic(path string, state StateFile) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	if state.Version == 0 {
		state.Version = 1
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create airgap state dir: %w", err)
	}
	payload, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal airgap state: %w", err)
	}
	payload = append(payload, '\n')
	tmp, err := os.CreateTemp(dir, ".airgap-state-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp airgap state: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp airgap state: %w", err)
	}
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp airgap state: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp airgap state: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp airgap state: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("rename airgap state: %w", err)
	}
	cleanup = false
	return nil
}

// InitFromEnvOrFile loads fail-closed initial state from LINGER_AIRGAP_MODE or
// <homeDir>/airgap-state.json before any outbound sockets are opened.
func InitFromEnvOrFile(homeDir string) State {
	path := StatePathForHome(homeDir)
	stateMu.Lock()
	stateFilePath = path
	stateMu.Unlock()

	if EnvEnabled() {
		state, _ := SetEnabled(true, "env", false)
		return state
	}
	if path != "" {
		disk, found, err := ReadStateFile(path)
		if err != nil {
			// An existing but unreadable or corrupt state file fails closed so
			// persisted Air-Gapped Mode cannot be bypassed via truncation or
			// corruption.
			stateMu.Lock()
			updatedAtStr = time.Now().UTC().Format(time.RFC3339)
			sourceStr = "corrupt_state_fail_closed"
			enabledFlag.Store(true)
			stateGeneration.Add(1)
			stateMu.Unlock()
			closeAllIdleConnections()
			return Snapshot()
		}
		if found {
			stateMu.Lock()
			updatedAtStr = disk.UpdatedAt
			sourceStr = disk.Source
			enabledFlag.Store(disk.Enabled)
			stateGeneration.Add(1)
			stateMu.Unlock()
			if disk.Enabled {
				closeAllIdleConnections()
			}
			return Snapshot()
		}
	}
	return Snapshot()
}

// SetStateFilePath sets the persistence target for SetEnabled(..., persist=true).
func SetStateFilePath(path string) {
	stateMu.Lock()
	stateFilePath = strings.TrimSpace(path)
	stateMu.Unlock()
}

// Enabled reports whether Air-Gapped Mode is currently active in this process.
func Enabled() bool {
	return enabledFlag.Load()
}

// Generation returns the monotonically increasing Air-Gapped Mode state generation.
func Generation() uint64 {
	return stateGeneration.Load()
}

// InstanceID returns the unique process boot UUID associated with Generation().
func InstanceID() string {
	stateMu.RLock()
	id := instanceIDStr
	stateMu.RUnlock()
	return id
}

// BlockedCount returns the total number of outbound attempts blocked in this process.
func BlockedCount() int64 {
	return blockedCount.Load()
}

// ResetBlockedCount clears the process blocked counter (for example on activity Clear).
func ResetBlockedCount() {
	blockedCount.Store(0)
}

// Snapshot returns the current Air-Gapped Mode state.
func Snapshot() State {
	stateMu.RLock()
	enabled := enabledFlag.Load()
	gen := stateGeneration.Load()
	instanceID := instanceIDStr
	updatedAt := updatedAtStr
	source := sourceStr
	stateMu.RUnlock()
	return State{
		Enabled:      enabled,
		InstanceID:   instanceID,
		Generation:   gen,
		UpdatedAt:    updatedAt,
		Source:       source,
		BlockedCount: blockedCount.Load(),
	}
}

// SetEnabled atomically toggles Air-Gapped Mode, optionally persisting to
// <LINGER_HOME>/airgap-state.json, closing idle pools when enabling, and
// notifying registered listeners.
func SetEnabled(enabled bool, source string, persist bool) (State, error) {
	now := time.Now().UTC().Format(time.RFC3339)
	cleanSource := strings.TrimSpace(source)
	if cleanSource == "" {
		cleanSource = "runtime"
	}

	stateMu.Lock()
	path := stateFilePath
	if persist && path == "" {
		path = StatePathForHome("")
		stateFilePath = path
	}
	stateMu.Unlock()

	if persist && path != "" {
		if err := WriteStateFileAtomic(path, StateFile{
			Version:   1,
			Enabled:   enabled,
			UpdatedAt: now,
			Source:    cleanSource,
		}); err != nil {
			return Snapshot(), err
		}
	}

	stateMu.Lock()
	prev := enabledFlag.Swap(enabled)
	stateGeneration.Add(1)
	updatedAtStr = now
	sourceStr = cleanSource
	cbs := make([]func(bool), 0, len(listeners))
	for _, cb := range listeners {
		cbs = append(cbs, cb)
	}
	stateMu.Unlock()

	if enabled {
		closeAllIdleConnections()
	}
	if prev != enabled {
		for _, cb := range cbs {
			cb(enabled)
		}
	}
	return Snapshot(), nil
}

// OnChange registers a callback invoked whenever Air-Gapped Mode transitions
// between enabled and disabled. Returns an unsubscribe function.
func OnChange(fn func(enabled bool)) func() {
	if fn == nil {
		return func() {}
	}
	stateMu.Lock()
	nextListener++
	id := nextListener
	listeners[id] = fn
	stateMu.Unlock()
	return func() {
		stateMu.Lock()
		delete(listeners, id)
		stateMu.Unlock()
	}
}

// RegisterTransport registers a transport whose idle connections are evicted
// immediately whenever Air-Gapped Mode is enabled. Concrete *http.Transport
// instances are tracked via weak pointers with GC cleanup so ephemeral clients
// cannot pin transports indefinitely.
func RegisterTransport(tr closer) {
	if tr == nil {
		return
	}
	if ht, ok := tr.(*http.Transport); ok {
		if ht == nil {
			return
		}
		wp := weak.Make(ht)
		stateMu.Lock()
		_, exists := weakTransports[wp]
		if !exists {
			weakTransports[wp] = struct{}{}
		}
		stateMu.Unlock()
		if !exists {
			runtime.AddCleanup(ht, func(p weak.Pointer[http.Transport]) {
				stateMu.Lock()
				delete(weakTransports, p)
				stateMu.Unlock()
			}, wp)
		}
		return
	}
	stateMu.Lock()
	transports[tr] = struct{}{}
	stateMu.Unlock()
}

// UnregisterTransport removes a previously registered transport from the
// Air-Gapped Mode idle-connection eviction set.
func UnregisterTransport(tr closer) {
	if tr == nil {
		return
	}
	if ht, ok := tr.(*http.Transport); ok {
		if ht == nil {
			return
		}
		wp := weak.Make(ht)
		stateMu.Lock()
		delete(weakTransports, wp)
		stateMu.Unlock()
		return
	}
	stateMu.Lock()
	delete(transports, tr)
	stateMu.Unlock()
}

// RegisteredTransportCount returns the number of currently live registered
// transports tracked for Air-Gapped Mode idle-connection eviction.
func RegisteredTransportCount() int {
	stateMu.RLock()
	count := len(transports)
	for wp := range weakTransports {
		if wp.Value() != nil {
			count++
		}
	}
	stateMu.RUnlock()
	return count
}

func closeAllIdleConnections() {
	stateMu.Lock()
	items := make([]closer, 0, len(transports)+len(weakTransports))
	for tr := range transports {
		items = append(items, tr)
	}
	for wp := range weakTransports {
		if ht := wp.Value(); ht != nil {
			items = append(items, ht)
		} else {
			delete(weakTransports, wp)
		}
	}
	stateMu.Unlock()
	for _, tr := range items {
		tr.CloseIdleConnections()
	}
	if dt, ok := http.DefaultTransport.(closer); ok && dt != nil {
		dt.CloseIdleConnections()
	}
	loopbackPool.CloseIdleConnections()
}

// CheckURL validates whether rawURL is allowed when Air-Gapped Mode is active.
// It enforces strict loopback-only host syntax for http/https/ws/wss URLs
// without triggering DNS resolution.
func CheckURL(rawURL string) error {
	if !Enabled() {
		return nil
	}
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Hostname() == "" {
		return ErrBlocked
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https", "ws", "wss":
	default:
		return ErrBlocked
	}
	if err := netaddr.ValidateLoopbackHostSyntax(parsed.Hostname()); err != nil {
		return ErrBlocked
	}
	return nil
}

// CheckHost validates whether host is allowed when Air-Gapped Mode is active.
func CheckHost(host string) error {
	if !Enabled() {
		return nil
	}
	if err := netaddr.ValidateLoopbackHostSyntax(host); err != nil {
		return ErrBlocked
	}
	return nil
}

// RecordBlocked increments the process blocked counter and appends a 0-byte
// blocked_by_airgap event to ledger (defaulting to networkactivity.Device).
func RecordBlocked(ledger *networkactivity.Ledger, scope networkactivity.Scope, source, kind, targetHost string) {
	blockedCount.Add(1)
	if ledger == nil {
		ledger = &networkactivity.Device
	}
	if source == "" {
		source = "sync"
	}
	if kind == "" {
		kind = "unknown"
	}
	ledger.RecordBlockedWithReason(scope, source, kind, targetHost, networkactivity.ReasonBlockedByAirgap)
}

type guardedTransport struct {
	base   http.RoundTripper
	ledger *networkactivity.Ledger
	source string
	kind   string
}

func (g *guardedTransport) CloseIdleConnections() {
	if c, ok := g.base.(closer); ok && c != nil {
		c.CloseIdleConnections()
	}
	loopbackPool.CloseIdleConnections()
}

func (g *guardedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if Enabled() {
		host := ""
		if req != nil && req.URL != nil {
			host = req.URL.Hostname()
		}
		if req == nil || req.URL == nil || CheckURL(req.URL.String()) != nil {
			if req != nil && req.Body != nil {
				_ = req.Body.Close()
			}
			RecordBlocked(g.ledger, networkactivity.Scope{}, g.source, g.kind, host)
			return nil, ErrBlocked
		}
		// Route allowed loopback requests through the proxy-free,
		// PolicyLoopbackOnly transport so ambient HTTP(S)_PROXY or DNS tricks
		// cannot hijack loopback calls.
		return loopbackPool.RoundTrip(req)
	}
	base := g.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(req)
}

// WrapTransport wraps base with a fail-closed Air-Gapped Mode RoundTripper.
func WrapTransport(base http.RoundTripper, ledger *networkactivity.Ledger, source, kind string) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	if c, ok := base.(closer); ok {
		RegisterTransport(c)
	}
	g := &guardedTransport{
		base:   base,
		ledger: ledger,
		source: source,
		kind:   kind,
	}
	RegisterTransport(g)
	return g
}

// WrapProxy returns a Proxy selector that always suppresses proxy routing while
// Air-Gapped Mode is enabled so local or ambient HTTP(S)_PROXY tunnels cannot
// forward off-device traffic.
func WrapProxy(base func(*http.Request) (*url.URL, error)) func(*http.Request) (*url.URL, error) {
	if base == nil {
		return nil
	}
	return func(req *http.Request) (*url.URL, error) {
		if Enabled() {
			return nil, nil
		}
		return base(req)
	}
}

// GuardTransportInPlace hardens an *http.Transport in place while preserving
// its TLSClientConfig, timeouts, and pool settings: suppresses Proxy under
// Air-Gapped Mode, enforces pre-DNS loopback-only DialContext, registers the
// transport for idle-pool eviction, and records blocked_by_airgap events.
//
// When tr is http.DefaultTransport or has already been hardened by
// GuardTransportInPlace, only its atomic telemetry target is updated; no
// transport struct fields are rewritten, so repeated calls never race with
// concurrent Clone or RoundTrip operations.
func GuardTransportInPlace(tr *http.Transport, ledger *networkactivity.Ledger, source, kind string) *http.Transport {
	if tr == nil {
		return nil
	}
	cfg := newTransportGuardConfig(ledger, source, kind)
	if tr == defaultTransportRef.Load() {
		defaultGuardConfig.Store(cfg)
		return tr
	}
	wp := weak.Make(tr)
	guardedTransportsMu.RLock()
	cfgPtr, exists := guardedTransports[wp]
	guardedTransportsMu.RUnlock()
	if exists {
		cfgPtr.Store(cfg)
		return tr
	}

	guardedTransportsMu.Lock()
	if cfgPtr, exists = guardedTransports[wp]; exists {
		guardedTransportsMu.Unlock()
		cfgPtr.Store(cfg)
		return tr
	}
	cfgPtr = &atomic.Pointer[transportGuardConfig]{}
	cfgPtr.Store(cfg)
	guardTransportFieldsOnce(tr, cfgPtr)
	guardedTransports[wp] = cfgPtr
	guardedTransportsMu.Unlock()

	runtime.AddCleanup(tr, func(p weak.Pointer[http.Transport]) {
		guardedTransportsMu.Lock()
		delete(guardedTransports, p)
		guardedTransportsMu.Unlock()
	}, wp)
	RegisterTransport(tr)
	return tr
}

// CloneDefaultTransport returns an independent *http.Transport cloned from
// http.DefaultTransport (or a fresh transport with standard defaults if
// http.DefaultTransport is not a concrete *http.Transport). The returned
// transport enforces Air-Gapped Mode Proxy and DialContext guards and is
// registered for idle-connection eviction whenever Air-Gapped Mode is enabled.
func CloneDefaultTransport() *http.Transport {
	if dt, ok := http.DefaultTransport.(*http.Transport); ok && dt != nil {
		tr := dt.Clone()
		if dt != defaultTransportRef.Load() {
			guardTransportFieldsOnce(tr, &defaultGuardConfig)
		}
		RegisterTransport(tr)
		return tr
	}
	tr := &http.Transport{
		Proxy:                 WrapProxy(http.ProxyFromEnvironment),
		DialContext:           wrapDynamicDialContext(nil, &defaultGuardConfig),
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	RegisterTransport(tr)
	return tr
}

// InstallDefaultTransportGuard configures the telemetry target used by the
// process-wide http.DefaultTransport Air-Gapped Mode guard. Because the guard
// itself is installed on http.DefaultTransport during package initialization,
// runtime calls atomically swap only the telemetry target and never mutate
// http.DefaultTransport fields concurrently with Clone or RoundTrip callers.
func InstallDefaultTransportGuard(ledger *networkactivity.Ledger, source, kind string) {
	defaultGuardConfig.Store(newTransportGuardConfig(ledger, source, kind))
	if defaultGuardApplied.Load() {
		return
	}
	defaultOnce.Do(func() {
		if dt, ok := http.DefaultTransport.(*http.Transport); ok && dt != nil {
			guardTransportFieldsOnce(dt, &defaultGuardConfig)
			RegisterTransport(dt)
			defaultTransportRef.Store(dt)
			defaultGuardApplied.Store(true)
		} else if http.DefaultTransport != nil {
			http.DefaultTransport = WrapTransport(http.DefaultTransport, ledger, source, kind)
			defaultGuardApplied.Store(true)
		}
	})
}

func guardTransportFieldsOnce(tr *http.Transport, cfgPtr *atomic.Pointer[transportGuardConfig]) {
	tr.Proxy = WrapProxy(tr.Proxy)
	tr.DialContext = wrapDynamicDialContext(tr.DialContext, cfgPtr)
	if tr.DialTLSContext != nil {
		tr.DialTLSContext = wrapDynamicTLSGuardDialContext(tr.DialTLSContext, cfgPtr)
	}
	if tr.Dial != nil {
		tr.Dial = wrapDynamicDial(tr.Dial, cfgPtr)
	}
	if tr.DialTLS != nil {
		tr.DialTLS = wrapDynamicTLSGuardDial(tr.DialTLS, cfgPtr)
	}
}

func recordBlockedWithConfig(cfgPtr *atomic.Pointer[transportGuardConfig], host string) {
	var ledger *networkactivity.Ledger
	source, kind := "sync", "unknown"
	if cfgPtr != nil {
		if cfg := cfgPtr.Load(); cfg != nil {
			ledger = cfg.ledger
			source = cfg.source
			kind = cfg.kind
		}
	}
	RecordBlocked(ledger, networkactivity.Scope{}, source, kind, host)
}

func wrapDynamicDialContext(
	base func(ctx context.Context, network, addr string) (net.Conn, error),
	cfgPtr *atomic.Pointer[transportGuardConfig],
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	loopbackDial := netaddr.DialContext(netaddr.PolicyLoopbackOnly, 15*time.Second)
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if Enabled() {
			host, _, err := net.SplitHostPort(addr)
			if err != nil || netaddr.ValidateLoopbackHostSyntax(host) != nil {
				recordBlockedWithConfig(cfgPtr, host)
				return nil, ErrBlocked
			}
			return loopbackDial(ctx, network, addr)
		}
		if base == nil {
			return (&net.Dialer{Timeout: 15 * time.Second}).DialContext(ctx, network, addr)
		}
		return base(ctx, network, addr)
	}
}

func wrapDynamicTLSGuardDialContext(
	base func(ctx context.Context, network, addr string) (net.Conn, error),
	cfgPtr *atomic.Pointer[transportGuardConfig],
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if Enabled() {
			host, _, err := net.SplitHostPort(addr)
			if err != nil || netaddr.ValidateLoopbackHostSyntax(host) != nil {
				recordBlockedWithConfig(cfgPtr, host)
				return nil, ErrBlocked
			}
		}
		return base(ctx, network, addr)
	}
}

func wrapDynamicDial(
	base func(network, addr string) (net.Conn, error),
	cfgPtr *atomic.Pointer[transportGuardConfig],
) func(network, addr string) (net.Conn, error) {
	loopbackDial := netaddr.DialContext(netaddr.PolicyLoopbackOnly, 15*time.Second)
	return func(network, addr string) (net.Conn, error) {
		if Enabled() {
			host, _, err := net.SplitHostPort(addr)
			if err != nil || netaddr.ValidateLoopbackHostSyntax(host) != nil {
				recordBlockedWithConfig(cfgPtr, host)
				return nil, ErrBlocked
			}
			return loopbackDial(context.Background(), network, addr)
		}
		return base(network, addr)
	}
}

func wrapDynamicTLSGuardDial(
	base func(network, addr string) (net.Conn, error),
	cfgPtr *atomic.Pointer[transportGuardConfig],
) func(network, addr string) (net.Conn, error) {
	return func(network, addr string) (net.Conn, error) {
		if Enabled() {
			host, _, err := net.SplitHostPort(addr)
			if err != nil || netaddr.ValidateLoopbackHostSyntax(host) != nil {
				recordBlockedWithConfig(cfgPtr, host)
				return nil, ErrBlocked
			}
		}
		return base(network, addr)
	}
}

// WrapDialContext wraps any DialContext (such as WebSocket dialers) with
// pre-DNS Air-Gapped Mode loopback enforcement and blocked_by_airgap telemetry.
func WrapDialContext(
	base func(ctx context.Context, network, addr string) (net.Conn, error),
	ledger *networkactivity.Ledger,
	source, kind string,
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	loopbackDial := netaddr.DialContext(netaddr.PolicyLoopbackOnly, 15*time.Second)
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if Enabled() {
			host, _, err := net.SplitHostPort(addr)
			if err != nil || netaddr.ValidateLoopbackHostSyntax(host) != nil {
				RecordBlocked(ledger, networkactivity.Scope{}, source, kind, host)
				return nil, ErrBlocked
			}
			return loopbackDial(ctx, network, addr)
		}
		if base == nil {
			return (&net.Dialer{Timeout: 15 * time.Second}).DialContext(ctx, network, addr)
		}
		return base(ctx, network, addr)
	}
}

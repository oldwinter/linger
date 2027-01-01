package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// desktopStatusInterval is how often a Desktop-owned Daemon checks its state.
const desktopStatusInterval = 500 * time.Millisecond

// desktopPermissionTimeout bounds one permission request to the Desktop app.
const desktopPermissionTimeout = 10 * time.Second

// desktopPermissionsFeature is the hello feature of a Desktop app that
// answers permission requests.
const desktopPermissionsFeature = "permissions.v1"

// desktopBridgeProtocolVersion is the control-socket wire protocol version
// advertised by this Daemon so newly launched Desktop shells can gate safe
// live-reattach compatibility fail-closed across updates.
const desktopBridgeProtocolVersion = 1

// desktopIdentity identifies the running Daemon binary and computer instance so
// a newly launched Desktop shell can verify compatibility and schedule an idle
// binary rotation after an app update.
type desktopIdentity struct {
	PID                   int
	ExecutablePath        string
	BinarySHA256          string
	AppVersion            string
	DaemonVersion         string
	ComputerID            string
	BridgeProtocolVersion int
}

// desktopStatus is one JSON line a Desktop-owned Daemon writes to stdout or the
// Desktop control socket.
type desktopStatus struct {
	Type                  string                                      `json:"type"`
	GatewayState          string                                      `json:"gateway_state"`
	DaemonMode            string                                      `json:"daemon_mode,omitempty"`
	ActiveOperations      int                                         `json:"active_operations"`
	ExecutingOperations   *int                                        `json:"executing_operations,omitempty"`
	ActiveModelInvokes    int                                         `json:"active_model_invokes"`
	ActiveGatewayRequests *int                                        `json:"active_gateway_requests,omitempty"`
	LocalModelBusyIDs     []string                                    `json:"local_model_busy_ids,omitempty"`
	HerdrCoreWorkingIDs   []string                                    `json:"herdr_core_working_ids,omitempty"`
	HerdrCoreWatchOnline  *bool                                       `json:"herdr_core_watch_online,omitempty"`
	ComputerUseApps       []localtools.ComputerUseApp                 `json:"computer_use_apps,omitempty"`
	PID                   int                                         `json:"pid,omitempty"`
	ExecutablePath        string                                      `json:"executable_path,omitempty"`
	BinarySHA256          string                                      `json:"binary_sha256,omitempty"`
	AppVersion            string                                      `json:"app_version,omitempty"`
	DaemonVersion         string                                      `json:"daemon_version,omitempty"`
	ComputerID            string                                      `json:"computer_id,omitempty"`
	BridgeProtocolVersion int                                         `json:"bridge_protocol_version,omitempty"`
	ForegroundLease       *localtools.ExternalForegroundLeaseSnapshot `json:"foreground_lease,omitempty"`
}

type desktopStatusSource interface {
	GatewayState() string
	ActiveOperationCount() int
	ActiveModelInvokeCount() int
	ActiveComputerUseApps() []localtools.ComputerUseApp
}

type desktopForegroundLeaseSource interface {
	ExternalForegroundLeaseStatus() localtools.ExternalForegroundLeaseSnapshot
}

type daemonModeStatusSource interface {
	DaemonMode() string
}

type executingOperationsStatusSource interface {
	ActiveExecutingOperationCount() int
}

type gatewayActivityStatusSource interface {
	ActiveGatewayRequestCount() int
	LocalModelBusyIDs() []string
}

type herdrCoreActivityStatusSource interface {
	HerdrCoreWorkingIDs() []string
	HerdrCoreWatchOnline() *bool
}

type statusChangeNotifier interface {
	StatusNotify() <-chan struct{}
}

// desktopDrainAck acknowledges a `drain_enter` command with the atomic live
// workload snapshot observed immediately after engaging the drain fence.
type desktopDrainAck struct {
	Type               string `json:"type"`
	ID                 string `json:"id"`
	Draining           bool   `json:"draining"`
	ActiveOperations   int    `json:"active_operations"`
	ActiveModelInvokes int    `json:"active_model_invokes"`
}

// desktopRequest asks the Desktop app for permissions or bundled Kit preparation.
type desktopRequest struct {
	Type       string `json:"type"`
	ID         string `json:"id"`
	Op         string `json:"op,omitempty"`
	Permission string `json:"permission,omitempty"`
}

// desktopRuntimeProxy carries runtime proxy overrides pushed by Desktop over
// Desktop Bridge (either in `hello.runtime_proxy` or `update_runtime_proxy`).
type desktopRuntimeProxy struct {
	HTTPSProxy string `json:"https_proxy,omitempty"`
	HTTPProxy  string `json:"http_proxy,omitempty"`
	NoProxy    string `json:"no_proxy,omitempty"`
}

func (p desktopRuntimeProxy) toOverride() computerconfig.RuntimeProxyOverride {
	return computerconfig.RuntimeProxyOverride{
		HTTPSProxy: strings.TrimSpace(p.HTTPSProxy),
		HTTPProxy:  strings.TrimSpace(p.HTTPProxy),
		NoProxy:    strings.TrimSpace(p.NoProxy),
	}
}

// desktopLine is any line the Desktop app writes to the Daemon's stdin or
// Desktop control socket.
type desktopLine struct {
	Action                  string                        `json:"action"`
	HolderID                string                        `json:"holder_id"`
	OwnerKind               string                        `json:"owner_kind"`
	TTLMS                   int64                         `json:"ttl_ms"`
	DeferLocalUnifiedMemory bool                          `json:"defer_local_unified_memory"`
	Type                    string                        `json:"type"`
	AuthToken               string                        `json:"auth_token,omitempty"`
	BridgeProtocolVersion   int                           `json:"bridge_protocol_version,omitempty"`
	Features                []string                      `json:"features"`
	ID                      string                        `json:"id"`
	OK                      bool                          `json:"ok"`
	Permissions             []localtools.LingerPermission `json:"permissions"`
	Error                   string                        `json:"error"`
	Reason                  string                        `json:"reason"`
	BundleID                string                        `json:"bundle_id"`
	PID                     int                           `json:"pid"`
	Python                  string                        `json:"python"`
	ModuleDirectory         string                        `json:"module_dir"`
	Enabled                 *bool                         `json:"enabled,omitempty"`
	Module                  string                        `json:"module,omitempty"`
	Mode                    string                        `json:"mode,omitempty"`
	Source                  string                        `json:"source,omitempty"`
	StopManagedServices     bool                          `json:"stop_managed_services"`
	HTTPSProxy              string                        `json:"https_proxy,omitempty"`
	HTTPProxy               string                        `json:"http_proxy,omitempty"`
	NoProxy                 string                        `json:"no_proxy,omitempty"`
	RuntimeProxy            *desktopRuntimeProxy          `json:"runtime_proxy,omitempty"`
}

func (l desktopLine) foregroundLeaseRequest() localtools.ExternalForegroundLeaseRequest {
	return localtools.ExternalForegroundLeaseRequest{
		Action:                  l.Action,
		HolderID:                l.HolderID,
		OwnerKind:               l.OwnerKind,
		Mode:                    l.Mode,
		TTLMS:                   l.TTLMS,
		DeferLocalUnifiedMemory: l.DeferLocalUnifiedMemory,
	}
}

func (l desktopLine) runtimeProxyOverride() (computerconfig.RuntimeProxyOverride, bool) {
	if l.RuntimeProxy != nil {
		return l.RuntimeProxy.toOverride(), true
	}
	if l.Type == "update_runtime_proxy" {
		return computerconfig.RuntimeProxyOverride{
			HTTPSProxy: strings.TrimSpace(l.HTTPSProxy),
			HTTPProxy:  strings.TrimSpace(l.HTTPProxy),
			NoProxy:    strings.TrimSpace(l.NoProxy),
		}, true
	}
	return computerconfig.RuntimeProxyOverride{}, false
}

// desktopChannel is the stdio channel to the Desktop app that runs this
// Daemon. Every stdout line goes through one locked encoder, so status lines
// and permission requests never interleave within a line.
type desktopChannel struct {
	writeMu sync.Mutex
	encoder *json.Encoder
	timeout time.Duration

	// drainTransitionMu serializes drain_enter, drain_exit, interrupt_for_update
	// admission transitions, terminal shutdown start, and channel close.
	// Lock order is strictly drainTransitionMu -> mu.
	drainTransitionMu sync.Mutex

	mu sync.Mutex
	// permissions is set once the app's hello announced permission requests;
	// an app without it never answers them.
	permissions, prepareKit     bool
	closed                      bool
	shutdownReason              string
	pending                     map[string]chan desktopLine
	onStopComputerUseApp        func(bundleID string, pid int)
	onStopAllComputerUse        func()
	onDrainEnter                func(reason string)
	onDrainEnterSnapshot        func(reason string) (bool, int, int)
	onDrainExit                 func()
	onInterruptForUpdate        func(reason string)
	onInterruptForUpdateStart   func(reason string) func()
	onShutdownStart             func(reason string) func()
	onAirgapSet                 func(enabled bool, source string) error
	onModuleSet                 func(module string, enabled bool) error
	onDaemonModeSet             func(mode string) (string, int, int, error)
	onSetWorldRadioAirGapped    func(enabled bool)
	onRuntimeProxyUpdate        func(override computerconfig.RuntimeProxyOverride)
	onPrepareShutdown           func(stopManagedServices bool)
	onForegroundLease           func(req localtools.ExternalForegroundLeaseRequest)
	onForegroundLeaseReleaseAll func()
}

func newDesktopChannel(stdout io.Writer) *desktopChannel {
	return &desktopChannel{encoder: json.NewEncoder(stdout), timeout: desktopPermissionTimeout, pending: map[string]chan desktopLine{}}
}

// encode writes one JSON line to the Desktop app.
func (c *desktopChannel) encode(value any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.encoder.Encode(value)
}

// read handles the Desktop app's stdin lines until EOF, then calls shutdown:
// the app closes the Daemon's stdin when it stops it, and the pipe closes
// when the app exits without stopping it.
func (c *desktopChannel) read(stdin io.Reader, shutdown func()) {
	c.readWithShutdown(stdin, func(string) { shutdown() })
}

// readWithShutdown handles the Desktop app's stdin lines until EOF, then calls
// shutdown with any structured reason sent by a preceding "shutdown" message.
func (c *desktopChannel) readWithShutdown(stdin io.Reader, shutdown func(reason string)) {
	lines := bufio.NewScanner(stdin)
	lines.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for lines.Scan() {
		var line desktopLine
		if err := json.Unmarshal(lines.Bytes(), &line); err != nil {
			slog.Warn("desktop.stdin_invalid_line", "error", err)
			continue
		}
		c.receive(line)
	}
	if err := lines.Err(); err != nil {
		slog.Warn("desktop.stdin_read_failed", "error", err)
		// An overlong line stops the scanner, but only EOF means the app is
		// gone.
		_, _ = io.Copy(io.Discard, stdin)
	}
	c.drainTransitionMu.Lock()
	c.mu.Lock()
	c.closed = true
	reason := c.shutdownReason
	startCb := c.onShutdownStart
	releaseAll := c.onForegroundLeaseReleaseAll
	for id, reply := range c.pending {
		close(reply)
		delete(c.pending, id)
	}
	c.mu.Unlock()
	if releaseAll != nil {
		releaseAll()
	}
	var wait func()
	if startCb != nil {
		wait = startCb(reason)
	}
	c.drainTransitionMu.Unlock()
	if wait != nil {
		wait()
	} else if startCb == nil && shutdown != nil {
		shutdown(reason)
	}
}

func (c *desktopChannel) handleDrainEnter(line desktopLine) {
	c.drainTransitionMu.Lock()
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		c.drainTransitionMu.Unlock()
		return
	}
	snapCb := c.onDrainEnterSnapshot
	cb := c.onDrainEnter
	c.mu.Unlock()
	var draining bool
	var activeOps, activeModelInvokes int
	if snapCb != nil {
		draining, activeOps, activeModelInvokes = snapCb(line.Reason)
	} else if cb != nil {
		cb(line.Reason)
		draining = true
	}
	c.drainTransitionMu.Unlock()
	if line.ID != "" {
		_ = c.encode(desktopDrainAck{
			Type:               "drain_ack",
			ID:                 line.ID,
			Draining:           draining,
			ActiveOperations:   activeOps,
			ActiveModelInvokes: activeModelInvokes,
		})
	}
}

func (c *desktopChannel) handleDrainExit() {
	c.drainTransitionMu.Lock()
	defer c.drainTransitionMu.Unlock()
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	cb := c.onDrainExit
	c.mu.Unlock()
	if cb != nil {
		cb()
	}
}

// handleInterruptForUpdate performs the admission-state transition synchronously
// under drainTransitionMu before starting any asynchronous wait goroutine so a
// subsequent drain_exit on the stdio channel cannot be overwritten by a delayed
// interrupt goroutine.
//
// Compatibility boundary: older Daemon binaries execute interrupt_for_update
// entirely in a detached goroutine, so Desktop clients talking to an older
// Daemon binary must not assume callback return implies completed teardown.
// This stdio transport guarantees synchronous admission switching and
// epoch-fenced asynchronous waiting on current Daemon binaries.
func (c *desktopChannel) handleInterruptForUpdate(reason string) {
	c.drainTransitionMu.Lock()
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		c.drainTransitionMu.Unlock()
		return
	}
	startCb := c.onInterruptForUpdateStart
	legacyCb := c.onInterruptForUpdate
	c.mu.Unlock()
	var wait func()
	if startCb != nil {
		wait = startCb(reason)
	}
	c.drainTransitionMu.Unlock()
	if wait != nil {
		go wait()
	} else if startCb == nil && legacyCb != nil {
		go legacyCb(reason)
	}
}

func (c *desktopChannel) receive(line desktopLine) {
	c.mu.Lock()
	switch line.Type {
	case "network.snapshot", "network.clear":
		c.mu.Unlock()
		_ = c.encode(networkSnapshot(line))
	case "hello":
		c.permissions = slices.Contains(line.Features, desktopPermissionsFeature)
		c.prepareKit = slices.Contains(line.Features, "localmodels.prepare.v1")
		proxyOverride, hasProxy := line.runtimeProxyOverride()
		proxyCb := c.onRuntimeProxyUpdate
		c.mu.Unlock()
		if hasProxy && proxyCb != nil {
			proxyCb(proxyOverride)
		}
	case "update_runtime_proxy":
		proxyOverride, _ := line.runtimeProxyOverride()
		proxyCb := c.onRuntimeProxyUpdate
		c.mu.Unlock()
		if proxyCb != nil {
			proxyCb(proxyOverride)
		}
	case "shutdown":
		if line.Reason != "" {
			c.shutdownReason = line.Reason
		}
		cb := c.onPrepareShutdown
		stopManagedServices := line.StopManagedServices
		c.mu.Unlock()
		if cb != nil {
			cb(stopManagedServices)
		}
	case "permission.response", "localmodels.prepared":
		// A response after its request timed out has no waiter.
		if reply, ok := c.pending[line.ID]; ok {
			delete(c.pending, line.ID)
			reply <- line
		}
		c.mu.Unlock()
	case "computer_use.stop_app":
		cb := c.onStopComputerUseApp
		c.mu.Unlock()
		if cb != nil {
			go cb(line.BundleID, line.PID)
		}
	case "computer_use.stop_all":
		cb := c.onStopAllComputerUse
		c.mu.Unlock()
		if cb != nil {
			go cb()
		}
	case "desktop.foreground_lease":
		cb := c.onForegroundLease
		req := line.foregroundLeaseRequest()
		c.mu.Unlock()
		// Execute synchronously on the stdin reader goroutine so acquire/release
		// messages and EOF auto-release preserve strict FIFO ordering.
		if cb != nil {
			cb(req)
		}
	case "drain_enter":
		c.mu.Unlock()
		c.handleDrainEnter(line)
	case "drain_exit":
		c.mu.Unlock()
		c.handleDrainExit()
	case "interrupt_for_update":
		c.mu.Unlock()
		c.handleInterruptForUpdate(line.Reason)
	case "world_radio.set_air_gapped":
		cb := c.onSetWorldRadioAirGapped
		enabled := line.Enabled != nil && *line.Enabled
		reqID := line.ID
		c.mu.Unlock()
		if cb != nil {
			cb(enabled)
		}
		if reqID != "" {
			_ = c.encode(struct {
				Type    string `json:"type"`
				ID      string `json:"id"`
				Enabled bool   `json:"enabled"`
			}{
				Type:    "world_radio.air_gap_ack",
				ID:      reqID,
				Enabled: enabled,
			})
		}
	case "airgap.set":
		cb := c.onAirgapSet
		c.mu.Unlock()
		_ = c.encode(handleAirgapLine(line, cb))
	case "module.set":
		cb := c.onModuleSet
		c.mu.Unlock()
		_ = c.encode(handleModuleLine(line, cb))
	case "daemon_mode.set":
		cb := c.onDaemonModeSet
		c.mu.Unlock()
		_ = c.encode(handleDaemonModeLine(line, cb))
	default:
		c.mu.Unlock()
	}
}

// LingerPermissions sends one permission request to the Desktop app and
// waits for its answer.
func (c *desktopChannel) LingerPermissions(ctx context.Context, op, permission string) ([]localtools.LingerPermission, error) {
	line, err := c.request(ctx, desktopRequest{Type: "permission.request", Op: op, Permission: permission}, c.timeout)
	if err == nil && !line.OK {
		return nil, &localtools.LingerBridgeError{Code: line.Error}
	}
	return line.Permissions, err
}

func (c *desktopChannel) prepareBundledKit(ctx context.Context) (*localmodels.Tool, error) {
	line, err := c.request(ctx, desktopRequest{Type: "localmodels.prepare"}, 5*time.Minute)
	if errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !line.OK {
		return nil, errors.New("could not prepare the bundled Desktop Kit")
	}
	if line.ModuleDirectory == "" {
		return nil, nil
	}
	return &localmodels.Tool{Python: line.Python, ModuleDirectory: line.ModuleDirectory}, nil
}

func (c *desktopChannel) request(ctx context.Context, req desktopRequest, timeout time.Duration) (desktopLine, error) {
	req.ID = rand.Text()
	reply := make(chan desktopLine, 1)
	c.mu.Lock()
	if c.closed || (req.Type == "permission.request" && !c.permissions) || (req.Type == "localmodels.prepare" && !c.prepareKit) {
		c.mu.Unlock()
		return desktopLine{}, localtools.ErrLingerBridgeUnavailable
	}
	c.pending[req.ID] = reply
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, req.ID)
		c.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := c.encode(req); err != nil {
		return desktopLine{}, fmt.Errorf("write Desktop request: %w", err)
	}
	select {
	case line, ok := <-reply:
		if !ok {
			return desktopLine{}, errors.New("the Desktop app closed the Daemon's stdin")
		}
		return line, nil
	case <-ctx.Done():
		return desktopLine{}, ctx.Err()
	}
}

// LingerPermissions sends one permission request to the currently attached
// Desktop client over the control bridge and waits for its answer.
func (b *desktopBridge) LingerPermissions(ctx context.Context, op, permission string) ([]localtools.LingerPermission, error) {
	id := rand.Text()
	reply := make(chan desktopLine, 1)
	b.mu.Lock()
	if b.closed || b.quiescing || b.active == nil || !b.permissions {
		b.mu.Unlock()
		return nil, localtools.ErrLingerBridgeUnavailable
	}
	client := b.active
	b.pending[id] = reply
	b.mu.Unlock()

	forget := func() {
		b.mu.Lock()
		delete(b.pending, id)
		b.mu.Unlock()
	}

	ctx, cancel := context.WithTimeout(ctx, b.permissionTimeout)
	defer cancel()
	if err := b.writeClientJSON(client, "permission.request", desktopRequest{Type: "permission.request", ID: id, Op: op, Permission: permission}); err != nil {
		forget()
		return nil, fmt.Errorf("write Desktop permission request: %w", err)
	}
	select {
	case line, ok := <-reply:
		switch {
		case !ok:
			return nil, fmt.Errorf("the Desktop app disconnected from the Daemon bridge: %w", localtools.ErrLingerBridgeUnavailable)
		case !line.OK:
			return nil, &localtools.LingerBridgeError{Code: line.Error}
		}
		return line.Permissions, nil
	case <-ctx.Done():
		forget()
		return nil, ctx.Err()
	}
}

// computeDesktopIdentity resolves the Daemon executable path and SHA-256 digest
// once at startup so the reported identity remains stable even if the app
// bundle is replaced on disk during an update.
func computeDesktopIdentity(executablePath, appVersion, daemonVersion, computerID string) desktopIdentity {
	resolved := filepath.Clean(executablePath)
	if evaluated, err := filepath.EvalSymlinks(resolved); err == nil {
		resolved = evaluated
	}
	return desktopIdentity{
		PID:                   os.Getpid(),
		ExecutablePath:        resolved,
		BinarySHA256:          hashFileSHA256(resolved),
		AppVersion:            appVersion,
		DaemonVersion:         daemonVersion,
		ComputerID:            computerID,
		BridgeProtocolVersion: desktopBridgeProtocolVersion,
	}
}

func hashFileSHA256(path string) string {
	if path == "" {
		return ""
	}
	file, err := os.Open(filepath.Clean(path))
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	hasher := sha256.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return ""
	}
	return hex.EncodeToString(hasher.Sum(nil))
}

func buildDesktopStatus(source desktopStatusSource, identity desktopIdentity) desktopStatus {
	var mode string
	if ms, ok := source.(daemonModeStatusSource); ok {
		mode = ms.DaemonMode()
	}
	var executingOps *int
	if es, ok := source.(executingOperationsStatusSource); ok {
		n := max(0, es.ActiveExecutingOperationCount())
		executingOps = &n
	}
	var activeGatewayReqs *int
	var localModelBusyIDs []string
	if gs, ok := source.(gatewayActivityStatusSource); ok {
		n := max(0, gs.ActiveGatewayRequestCount())
		activeGatewayReqs = &n
		raw := gs.LocalModelBusyIDs()
		if len(raw) > 0 {
			copied := slices.Clone(raw)
			slices.Sort(copied)
			localModelBusyIDs = slices.Compact(copied)
		}
	}
	var herdrWorkingIDs []string
	var herdrWatchOnline *bool
	if hs, ok := source.(herdrCoreActivityStatusSource); ok {
		raw := hs.HerdrCoreWorkingIDs()
		if len(raw) > 0 {
			herdrWorkingIDs = slices.Clone(raw)
			slices.Sort(herdrWorkingIDs)
			herdrWorkingIDs = slices.Compact(herdrWorkingIDs)
		}
		herdrWatchOnline = hs.HerdrCoreWatchOnline()
	}
	var foregroundLease *localtools.ExternalForegroundLeaseSnapshot
	if ls, ok := source.(desktopForegroundLeaseSource); ok {
		if lease := ls.ExternalForegroundLeaseStatus(); lease.Active {
			foregroundLease = &lease
		}
	}
	return desktopStatus{
		ForegroundLease:       foregroundLease,
		Type:                  "status",
		GatewayState:          source.GatewayState(),
		DaemonMode:            mode,
		ActiveOperations:      source.ActiveOperationCount(),
		ExecutingOperations:   executingOps,
		ActiveModelInvokes:    source.ActiveModelInvokeCount(),
		ActiveGatewayRequests: activeGatewayReqs,
		LocalModelBusyIDs:     localModelBusyIDs,
		HerdrCoreWorkingIDs:   herdrWorkingIDs,
		HerdrCoreWatchOnline:  herdrWatchOnline,
		ComputerUseApps:       source.ActiveComputerUseApps(),
		PID:                   identity.PID,
		ExecutablePath:        identity.ExecutablePath,
		BinarySHA256:          identity.BinarySHA256,
		AppVersion:            identity.AppVersion,
		DaemonVersion:         identity.DaemonVersion,
		ComputerID:            identity.ComputerID,
		BridgeProtocolVersion: identity.BridgeProtocolVersion,
	}
}

func cloneOptionalInt(v *int) *int {
	if v == nil {
		return nil
	}
	copied := *v
	return &copied
}

func cloneDesktopStatus(current desktopStatus) desktopStatus {
	snapshot := current
	if current.ForegroundLease != nil {
		lease := *current.ForegroundLease
		snapshot.ForegroundLease = &lease
	}
	snapshot.ExecutingOperations = cloneOptionalInt(current.ExecutingOperations)
	snapshot.ActiveGatewayRequests = cloneOptionalInt(current.ActiveGatewayRequests)
	snapshot.LocalModelBusyIDs = slices.Clone(current.LocalModelBusyIDs)
	snapshot.HerdrCoreWorkingIDs = slices.Clone(current.HerdrCoreWorkingIDs)
	if current.HerdrCoreWatchOnline != nil {
		online := *current.HerdrCoreWatchOnline
		snapshot.HerdrCoreWatchOnline = &online
	}
	snapshot.ComputerUseApps = cloneComputerUseApps(current.ComputerUseApps)
	return snapshot
}

func optionalIntEqual(a, b *int) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// reportDesktopStatus writes the Daemon state when it changes until ctx ends.
// Logs go to stderr, so stdout carries only Desktop channel lines.
func reportDesktopStatus(ctx context.Context, encode func(any) error, source desktopStatusSource, interval time.Duration) {
	reportDesktopStatusWithIdentity(ctx, encode, source, desktopIdentity{}, interval)
}

func reportDesktopStatusWithIdentity(ctx context.Context, encode func(any) error, source desktopStatusSource, identity desktopIdentity, interval time.Duration) {
	var last *desktopStatus
	var notifyCh <-chan struct{}
	if n, ok := source.(statusChangeNotifier); ok {
		notifyCh = n.StatusNotify()
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		current := buildDesktopStatus(source, identity)
		if last == nil || !desktopStatusEqual(current, *last) {
			if encode(current) != nil {
				return
			}
			snapshot := cloneDesktopStatus(current)
			last = &snapshot
		}
		select {
		case <-ctx.Done():
			return
		case <-notifyCh:
		case <-ticker.C:
		}
	}
}

func cloneComputerUseApps(apps []localtools.ComputerUseApp) []localtools.ComputerUseApp {
	if len(apps) == 0 {
		return nil
	}
	copied := make([]localtools.ComputerUseApp, len(apps))
	for i, app := range apps {
		copied[i] = localtools.ComputerUseApp{
			BundleID:  app.BundleID,
			AppName:   app.AppName,
			PID:       app.PID,
			WindowIDs: slices.Clone(app.WindowIDs),
		}
	}
	return copied
}

func desktopStatusEqual(a, b desktopStatus) bool {
	if a.Type != b.Type ||
		a.GatewayState != b.GatewayState ||
		a.DaemonMode != b.DaemonMode ||
		a.ActiveOperations != b.ActiveOperations ||
		!optionalIntEqual(a.ExecutingOperations, b.ExecutingOperations) ||
		a.ActiveModelInvokes != b.ActiveModelInvokes ||
		!optionalIntEqual(a.ActiveGatewayRequests, b.ActiveGatewayRequests) ||
		!slices.Equal(a.LocalModelBusyIDs, b.LocalModelBusyIDs) ||
		!slices.Equal(a.HerdrCoreWorkingIDs, b.HerdrCoreWorkingIDs) ||
		(a.HerdrCoreWatchOnline == nil) != (b.HerdrCoreWatchOnline == nil) ||
		(a.HerdrCoreWatchOnline != nil && b.HerdrCoreWatchOnline != nil && *a.HerdrCoreWatchOnline != *b.HerdrCoreWatchOnline) ||
		a.PID != b.PID ||
		a.ExecutablePath != b.ExecutablePath ||
		a.BinarySHA256 != b.BinarySHA256 ||
		a.AppVersion != b.AppVersion ||
		a.DaemonVersion != b.DaemonVersion ||
		a.ComputerID != b.ComputerID ||
		a.BridgeProtocolVersion != b.BridgeProtocolVersion {
		return false
	}
	if len(a.ComputerUseApps) != len(b.ComputerUseApps) {
		return false
	}
	for i := range a.ComputerUseApps {
		left, right := a.ComputerUseApps[i], b.ComputerUseApps[i]
		if left.BundleID != right.BundleID || left.AppName != right.AppName || left.PID != right.PID || !slices.Equal(left.WindowIDs, right.WindowIDs) {
			return false
		}
	}
	return foregroundLeaseEqual(a.ForegroundLease, b.ForegroundLease)
}

func foregroundLeaseEqual(a, b *localtools.ExternalForegroundLeaseSnapshot) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return a.Active == b.Active &&
		a.HolderID == b.HolderID &&
		a.OwnerKind == b.OwnerKind &&
		a.Mode == b.Mode &&
		a.DeferLocalUnifiedMemory == b.DeferLocalUnifiedMemory &&
		a.ExpiresAt.Equal(b.ExpiresAt)
}

type desktopUpdateDrainController interface {
	BeginUpdateDrain(reason string) bool
	BeginUpdateDrainSnapshot(reason string) (bool, int, int)
	EndUpdateDrain() bool
	StartUpdateInterrupt(reason string) func()
	StartShutdown(reason string) func()
}

func wireDesktopBridgeHandlers(
	bridge *desktopBridge,
	channel *desktopChannel,
	d interface {
		StopComputerUseApp(bundleID string, pid int)
		StopAllComputerUse()
		SetWorldRadioAirGapped(enabled bool)
	},
	drain desktopUpdateDrainController,
) {
	if bridge != nil {
		bridge.SetComputerUseHandlers(d.StopComputerUseApp, d.StopAllComputerUse)
		bridge.SetUpdateDrainHandlers(
			func(reason string) { _ = drain.BeginUpdateDrain(reason) },
			func() { _ = drain.EndUpdateDrain() },
			nil,
		)
		bridge.SetUpdateDrainSnapshotHandler(drain.BeginUpdateDrainSnapshot)
		bridge.SetUpdateInterruptStartHandler(drain.StartUpdateInterrupt)
		bridge.SetShutdownStartHandler(drain.StartShutdown)
		bridge.SetWorldRadioAirGapHandler(d.SetWorldRadioAirGapped)
	} else if channel != nil {
		channel.onStopComputerUseApp = d.StopComputerUseApp
		channel.onStopAllComputerUse = d.StopAllComputerUse
		channel.onDrainEnter = func(reason string) { _ = drain.BeginUpdateDrain(reason) }
		channel.onDrainEnterSnapshot = drain.BeginUpdateDrainSnapshot
		channel.onDrainExit = func() { _ = drain.EndUpdateDrain() }
		channel.onInterruptForUpdateStart = drain.StartUpdateInterrupt
		channel.onShutdownStart = drain.StartShutdown
		channel.onSetWorldRadioAirGapped = d.SetWorldRadioAirGapped
	}
}

func applyToolInstallationProviderEnv(base map[string]string, installation *localtools.Installation, goos string) (map[string]string, string, string) {
	if installation == nil {
		return base, "", ""
	}
	if installation.PowerShellPath != "" {
		base = withBundledPowerShellPath(base, installation.PowerShellPath, goos)
	}
	toolsNodePath := ""
	if installation.NodePath != "" && filepath.IsAbs(installation.NodePath) {
		toolsNodePath = installation.NodePath
		base["LINGER_TOOLS_NODE_PATH"] = toolsNodePath
	}
	return base, installation.GitBashPath, toolsNodePath
}

func networkSnapshot(line desktopLine) any {
	if line.Type == "network.clear" {
		networkactivity.Device.Clear("")
		airgap.ResetBlockedCount()
	}
	return struct {
		Type   string                  `json:"type"`
		ID     string                  `json:"id"`
		Events []networkactivity.Event `json:"events"`
	}{"network.snapshot", line.ID, networkactivity.Device.Snapshot("")}
}

func handleAirgapLine(line desktopLine, cb func(enabled bool, source string) error) any {
	enabled := line.Enabled != nil && *line.Enabled
	source := line.Source
	if source == "" {
		source = "desktop"
	}
	var err error
	if cb != nil {
		err = cb(enabled, source)
	} else {
		_, err = airgap.SetEnabled(enabled, source, false)
	}
	if err == nil && enabled {
		computerconfig.ClearRuntimeProxyOverride()
	}
	state := airgap.Snapshot()
	errText := ""
	if err != nil {
		errText = err.Error()
	}
	return struct {
		Type         string `json:"type"`
		ID           string `json:"id"`
		OK           bool   `json:"ok"`
		Enabled      bool   `json:"enabled"`
		BlockedCount int64  `json:"blocked_count"`
		Error        string `json:"error,omitempty"`
	}{
		Type:         "airgap.ack",
		ID:           line.ID,
		OK:           err == nil,
		Enabled:      state.Enabled,
		BlockedCount: state.BlockedCount,
		Error:        errText,
	}
}

func handleDaemonModeLine(line desktopLine, cb func(mode string) (string, int, int, error)) any {
	var (
		mode         string
		running      int
		modelInvokes int
		err          error
	)
	if cb != nil {
		mode, running, modelInvokes, err = cb(line.Mode)
	} else {
		err = errors.New("daemon mode switching unavailable")
	}
	errText := ""
	if err != nil {
		errText = err.Error()
	}
	return struct {
		Type         string `json:"type"`
		ID           string `json:"id"`
		OK           bool   `json:"ok"`
		Mode         string `json:"mode,omitempty"`
		Running      int    `json:"running"`
		ModelInvokes int    `json:"model_invokes"`
		Error        string `json:"error,omitempty"`
	}{
		Type:         "daemon_mode.ack",
		ID:           line.ID,
		OK:           err == nil,
		Mode:         mode,
		Running:      running,
		ModelInvokes: modelInvokes,
		Error:        errText,
	}
}

func handleModuleLine(line desktopLine, cb func(module string, enabled bool) error) any {
	enabled := line.Enabled == nil || *line.Enabled
	var err error
	if cb != nil {
		err = cb(line.Module, enabled)
	}
	errText := ""
	if err != nil {
		errText = err.Error()
	}
	return struct {
		Type    string `json:"type"`
		ID      string `json:"id"`
		OK      bool   `json:"ok"`
		Module  string `json:"module"`
		Enabled bool   `json:"enabled"`
		Error   string `json:"error,omitempty"`
	}{
		Type:    "module.ack",
		ID:      line.ID,
		OK:      err == nil,
		Module:  line.Module,
		Enabled: enabled,
		Error:   errText,
	}
}

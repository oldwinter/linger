package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

const (
	desktopBridgeTokenName        = "desktop-bridge.token"
	desktopBridgeTokenBytes       = 32
	desktopBridgeHandshakeTimeout = 3 * time.Second
	desktopBridgeMaxPendingAuth   = 16
)

// defaultDesktopOrphanTimeout is how long a socket-managed Daemon stays alive
// without an attached Desktop client while completely idle before exiting.
const defaultDesktopOrphanTimeout = 10 * time.Minute

// desktopBridgeWriteTimeout bounds a single NDJSON line write to a Desktop
// control-bridge client so a stalled client cannot block Daemon status reporting.
const desktopBridgeWriteTimeout = 5 * time.Second

// desktopBridgeBackpressureWriteTimeout caps subsequent status write probes
// while a Desktop client is already backpressured, keeping writeMu contention
// bounded while still waking immediately as soon as the peer drains its socket.
const desktopBridgeBackpressureWriteTimeout = 500 * time.Millisecond

// desktopBridgeBackpressureLogInterval rate-limits repeated write-timeout
// warnings while a live Desktop client remains blocked from reading status frames.
const desktopBridgeBackpressureLogInterval = time.Minute

// desktopBridgeProbeTimeout bounds the liveness dial probe used to distinguish
// an active Daemon bridge from a stale socket left after a crash.
const desktopBridgeProbeTimeout = 200 * time.Millisecond

var errDesktopBridgeInUse = errors.New("desktop bridge socket is already served by a live process")

// desktopPeerIdentity records kernel-verified peer process details captured on
// accept/attach so orphan cleanup can verify whether the owning Desktop process
// is still alive without trusting client-supplied PIDs.
type desktopPeerIdentity struct {
	PID       int
	UID       int
	HasUID    bool
	StartTime string
}

type desktopBridgeOptions struct {
	SocketPath               string
	TokenPath                string
	Identity                 desktopIdentity
	StatusInterval           time.Duration
	OrphanTimeout            time.Duration
	PermissionTimeout        time.Duration
	HandshakeTimeout         time.Duration
	WriteTimeout             time.Duration
	BackpressureWriteTimeout time.Duration
	BackpressureLogInterval  time.Duration
	Now                      func() time.Time
	InspectPeer              func(net.Conn) desktopPeerIdentity
	IsPeerAlive              func(desktopPeerIdentity) bool
}

type desktopBridgeBackpressureEvent struct {
	shouldLog        bool
	backpressuredFor time.Duration
	timeoutCount     int
	suppressedCount  int
	pendingBytes     int
}

type desktopBridgeClient struct {
	id                       uint64
	conn                     net.Conn
	peer                     desktopPeerIdentity
	writeTimeout             time.Duration
	backpressureWriteTimeout time.Duration
	backpressureLogInterval  time.Duration
	now                      func() time.Time
	detached                 atomic.Bool
	abortWrites              atomic.Bool

	writeMu                sync.Mutex
	pending                []byte
	lastSent               *desktopStatus
	backpressuredSince     time.Time
	lastBackpressureLog    time.Time
	backpressureTimeouts   int
	suppressedBackpressure int
}

func isDesktopBridgeWriteTimeout(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func (c *desktopBridgeClient) nowTime() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *desktopBridgeClient) effectiveWriteTimeoutLocked() time.Duration {
	timeout := c.writeTimeout
	if timeout <= 0 {
		timeout = desktopBridgeWriteTimeout
	}
	if !c.backpressuredSince.IsZero() {
		bpTimeout := c.backpressureWriteTimeout
		if bpTimeout <= 0 {
			bpTimeout = desktopBridgeBackpressureWriteTimeout
		}
		if bpTimeout < timeout {
			return bpTimeout
		}
	}
	return timeout
}

func (c *desktopBridgeClient) flushPendingLocked(deadline time.Time) error {
	for len(c.pending) > 0 {
		if c.abortWrites.Load() {
			return os.ErrDeadlineExceeded
		}
		_ = c.conn.SetWriteDeadline(deadline)
		if c.abortWrites.Load() {
			_ = c.conn.SetWriteDeadline(time.Unix(1, 0))
			return os.ErrDeadlineExceeded
		}
		n, err := c.conn.Write(c.pending)
		if n > 0 {
			c.pending = c.pending[n:]
			if len(c.pending) == 0 {
				c.pending = nil
			}
		}
		if err != nil {
			_ = c.conn.SetWriteDeadline(time.Time{})
			return err
		}
		if n == 0 {
			_ = c.conn.SetWriteDeadline(time.Time{})
			return io.ErrShortWrite
		}
	}
	_ = c.conn.SetWriteDeadline(time.Time{})
	return nil
}

func (c *desktopBridgeClient) writeFrameLocked(frame []byte) (time.Duration, int, error) {
	if c.abortWrites.Load() {
		return 0, 0, os.ErrDeadlineExceeded
	}
	deadline := time.Now().Add(c.effectiveWriteTimeoutLocked())
	if err := c.flushPendingLocked(deadline); err != nil {
		return 0, 0, err
	}
	remaining := frame
	for len(remaining) > 0 {
		if c.abortWrites.Load() {
			return 0, 0, os.ErrDeadlineExceeded
		}
		_ = c.conn.SetWriteDeadline(deadline)
		if c.abortWrites.Load() {
			_ = c.conn.SetWriteDeadline(time.Unix(1, 0))
			return 0, 0, os.ErrDeadlineExceeded
		}
		n, err := c.conn.Write(remaining)
		if n > 0 {
			remaining = remaining[n:]
		}
		if err != nil {
			_ = c.conn.SetWriteDeadline(time.Time{})
			if len(remaining) > 0 && len(remaining) < len(frame) && isDesktopBridgeWriteTimeout(err) {
				// Preserve the unwritten tail of this line so subsequent writes
				// complete the NDJSON record cleanly instead of splicing frames.
				c.pending = append([]byte(nil), remaining...)
			}
			return 0, 0, err
		}
		if n == 0 {
			_ = c.conn.SetWriteDeadline(time.Time{})
			return 0, 0, io.ErrShortWrite
		}
	}
	_ = c.conn.SetWriteDeadline(time.Time{})
	if !c.backpressuredSince.IsZero() {
		now := c.nowTime()
		recoveredFor := now.Sub(c.backpressuredSince)
		if recoveredFor < 0 {
			recoveredFor = 0
		}
		recoveredTimeouts := c.backpressureTimeouts
		c.backpressuredSince = time.Time{}
		c.lastBackpressureLog = time.Time{}
		c.backpressureTimeouts = 0
		c.suppressedBackpressure = 0
		return recoveredFor, recoveredTimeouts, nil
	}
	return 0, 0, nil
}

func (c *desktopBridgeClient) recordWriteTimeout(alwaysLog bool) desktopBridgeBackpressureEvent {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	now := c.nowTime()
	if c.backpressuredSince.IsZero() {
		c.backpressuredSince = now
		c.lastBackpressureLog = now
		c.backpressureTimeouts = 1
		c.suppressedBackpressure = 0
		return desktopBridgeBackpressureEvent{
			shouldLog:    true,
			timeoutCount: 1,
			pendingBytes: len(c.pending),
		}
	}
	c.backpressureTimeouts++
	logInterval := c.backpressureLogInterval
	if logInterval <= 0 {
		logInterval = desktopBridgeBackpressureLogInterval
	}
	if alwaysLog || now.Sub(c.lastBackpressureLog) >= logInterval {
		suppressed := c.suppressedBackpressure
		c.lastBackpressureLog = now
		c.suppressedBackpressure = 0
		bpFor := now.Sub(c.backpressuredSince)
		if bpFor < 0 {
			bpFor = 0
		}
		return desktopBridgeBackpressureEvent{
			shouldLog:        true,
			backpressuredFor: bpFor,
			timeoutCount:     c.backpressureTimeouts,
			suppressedCount:  suppressed,
			pendingBytes:     len(c.pending),
		}
	}
	c.suppressedBackpressure++
	return desktopBridgeBackpressureEvent{
		shouldLog:    false,
		timeoutCount: c.backpressureTimeouts,
		pendingBytes: len(c.pending),
	}
}

func (c *desktopBridgeClient) writeJSON(value any) (time.Duration, int, error) {
	raw, err := json.Marshal(value)
	if err != nil {
		return 0, 0, err
	}
	raw = append(raw, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.writeFrameLocked(raw)
}

func (c *desktopBridgeClient) sendStatus(current desktopStatus) (time.Duration, int, error) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if len(c.pending) == 0 && c.lastSent != nil && desktopStatusEqual(current, *c.lastSent) {
		return 0, 0, nil
	}
	raw, err := json.Marshal(current)
	if err != nil {
		return 0, 0, err
	}
	raw = append(raw, '\n')
	recoveredFor, recoveredTimeouts, err := c.writeFrameLocked(raw)
	if err != nil {
		return 0, 0, err
	}
	snapshot := cloneDesktopStatus(current)
	c.lastSent = &snapshot
	return recoveredFor, recoveredTimeouts, nil
}

// desktopBridge serves the local control plane (Unix domain socket on macOS/Linux,
// Owner-ACL Named Pipe on Windows) for a detached Desktop-managed Daemon. Desktop
// shells may detach and reconnect across app updates without terminating the
// Daemon or its running Operations.
type desktopBridge struct {
	socketPath               string
	tokenPath                string
	identity                 desktopIdentity
	statusInterval           time.Duration
	orphanTimeout            time.Duration
	permissionTimeout        time.Duration
	handshakeTimeout         time.Duration
	writeTimeout             time.Duration
	backpressureWriteTimeout time.Duration
	backpressureLogInterval  time.Duration
	now                      func() time.Time
	verifyPeer               func(net.Conn) error
	inspectPeer              func(net.Conn) desktopPeerIdentity
	isPeerAlive              func(desktopPeerIdentity) bool
	authSem                  chan struct{}

	// drainTransitionMu serializes drain_enter, drain_exit, interrupt_for_update
	// admission transitions, terminal shutdown start, and disconnect release.
	// Lock order is strictly cleanupMu -> drainTransitionMu -> mu.
	cleanupMu         sync.Mutex
	drainTransitionMu sync.Mutex

	mu                        sync.Mutex
	listener                  net.Listener
	ownedSocket               bool
	ownedSocketInfo           os.FileInfo
	ownedTokenInfo            os.FileInfo
	ownedTokenValue           string
	transportCleaned          bool
	authToken                 string
	started                   bool
	quiescing                 bool
	closed                    bool
	shutdownRequested         bool
	statusCtx                 context.Context
	statusCancel              context.CancelFunc
	transportCtx              context.Context
	transportCancel           context.CancelFunc
	active                    *desktopBridgeClient
	lastClientPeer            desktopPeerIdentity
	lastClientExplicitDetach  bool
	handshaking               map[net.Conn]struct{}
	clientEpoch               uint64
	permissions               bool
	preparedShutdownReason    string
	pending                   map[string]chan desktopLine
	onStopComputerUseApp      func(bundleID string, pid int)
	onStopAllComputerUse      func()
	onForegroundLease         func(desktopLine) bool
	onForegroundLeaseRelease  func(string)
	foregroundLeaseHolder     string
	onDrainEnter              func(reason string)
	onDrainEnterSnapshot      func(reason string) (bool, int, int)
	onDrainExit               func()
	onInterruptForUpdate      func(reason string)
	onInterruptForUpdateStart func(reason string) func()
	onShutdownStart           func(reason string) func()
	onAirgapSet               func(enabled bool, source string) error
	onModuleSet               func(module string, enabled bool) error
	onDaemonModeSet           func(mode string) (string, int, int, error)
	onSetWorldRadioAirGapped  func(enabled bool)
	onRuntimeProxyUpdate      func(override computerconfig.RuntimeProxyOverride)
	onPrepareShutdown         func(stopManagedServices bool)
	statusSource              desktopStatusSource
	shutdown                  func(reason string)
	shutdownOnce              sync.Once

	acceptWG sync.WaitGroup
	statusWG sync.WaitGroup
	rpcWG    sync.WaitGroup
	wg       sync.WaitGroup
}

func newDesktopBridge(opts desktopBridgeOptions) *desktopBridge {
	if opts.Identity.BridgeProtocolVersion == 0 {
		opts.Identity.BridgeProtocolVersion = desktopBridgeProtocolVersion
	}
	interval := opts.StatusInterval
	if interval <= 0 {
		interval = desktopStatusInterval
	}
	orphan := opts.OrphanTimeout
	if orphan == 0 {
		orphan = defaultDesktopOrphanTimeout
	}
	permTimeout := opts.PermissionTimeout
	if permTimeout <= 0 {
		permTimeout = desktopPermissionTimeout
	}
	handshakeTimeout := opts.HandshakeTimeout
	if handshakeTimeout <= 0 {
		handshakeTimeout = desktopBridgeHandshakeTimeout
	}
	writeTimeout := opts.WriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = desktopBridgeWriteTimeout
	}
	backpressureWriteTimeout := opts.BackpressureWriteTimeout
	if backpressureWriteTimeout <= 0 {
		backpressureWriteTimeout = desktopBridgeBackpressureWriteTimeout
	}
	backpressureLogInterval := opts.BackpressureLogInterval
	if backpressureLogInterval <= 0 {
		backpressureLogInterval = desktopBridgeBackpressureLogInterval
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	inspectPeerFn := opts.InspectPeer
	if inspectPeerFn == nil {
		inspectPeerFn = inspectDesktopPeer
	}
	isPeerAliveFn := opts.IsPeerAlive
	if isPeerAliveFn == nil {
		isPeerAliveFn = isDesktopPeerAlive
	}
	return &desktopBridge{
		socketPath:               strings.TrimSpace(opts.SocketPath),
		tokenPath:                strings.TrimSpace(opts.TokenPath),
		identity:                 opts.Identity,
		statusInterval:           interval,
		orphanTimeout:            orphan,
		permissionTimeout:        permTimeout,
		handshakeTimeout:         handshakeTimeout,
		writeTimeout:             writeTimeout,
		backpressureWriteTimeout: backpressureWriteTimeout,
		backpressureLogInterval:  backpressureLogInterval,
		now:                      nowFn,
		verifyPeer:               verifyDesktopPeer,
		inspectPeer:              inspectPeerFn,
		isPeerAlive:              isPeerAliveFn,
		authSem:                  make(chan struct{}, desktopBridgeMaxPendingAuth),
		handshaking:              map[net.Conn]struct{}{},
		pending:                  map[string]chan desktopLine{},
	}
}

func (b *desktopBridge) SetComputerUseHandlers(stopApp func(bundleID string, pid int), stopAll func()) {
	b.mu.Lock()
	b.onStopComputerUseApp = stopApp
	b.onStopAllComputerUse = stopAll
	b.mu.Unlock()
}

func (b *desktopBridge) SetUpdateDrainHandlers(onEnter func(reason string), onExit func(), onInterrupt func(reason string)) {
	b.mu.Lock()
	b.onDrainEnter = onEnter
	b.onDrainExit = onExit
	b.onInterruptForUpdate = onInterrupt
	b.mu.Unlock()
}

func (b *desktopBridge) SetUpdateDrainSnapshotHandler(onEnterSnapshot func(reason string) (bool, int, int)) {
	b.mu.Lock()
	b.onDrainEnterSnapshot = onEnterSnapshot
	b.mu.Unlock()
}

// SetUpdateInterruptStartHandler registers a two-phase interrupt_for_update
// handler whose synchronous phase transitions admission state before any
// returned wait function runs asynchronously.
func (b *desktopBridge) SetUpdateInterruptStartHandler(onStart func(reason string) func()) {
	b.mu.Lock()
	b.onInterruptForUpdateStart = onStart
	b.mu.Unlock()
}

// SetShutdownStartHandler registers a two-phase terminal shutdown handler
// whose synchronous phase establishes terminal shutdown ownership and
// admission fencing on the calling goroutine before any returned wait
// function runs asynchronously.
func (b *desktopBridge) SetShutdownStartHandler(onStart func(reason string) func()) {
	b.mu.Lock()
	b.onShutdownStart = onStart
	b.mu.Unlock()
}

func (b *desktopBridge) SetWorldRadioAirGapHandler(onSet func(enabled bool)) {
	b.mu.Lock()
	b.onSetWorldRadioAirGapped = onSet
	b.mu.Unlock()
}

func (b *desktopBridge) SetRuntimeProxyUpdateHandler(onUpdate func(override computerconfig.RuntimeProxyOverride)) {
	b.mu.Lock()
	b.onRuntimeProxyUpdate = onUpdate
	b.mu.Unlock()
}

type desktopBridgeOwnedFiles struct {
	socketPath string
	tokenPath  string
	socketInfo os.FileInfo
	tokenInfo  os.FileInfo
	tokenValue string
}

type desktopBridgeTransport struct {
	listener   net.Listener
	socketPath string
	tokenPath  string
	socketInfo os.FileInfo
	tokenInfo  os.FileInfo
	tokenValue string
}

func (t desktopBridgeTransport) ownedFiles() desktopBridgeOwnedFiles {
	return desktopBridgeOwnedFiles{
		socketPath: t.socketPath,
		tokenPath:  t.tokenPath,
		socketInfo: t.socketInfo,
		tokenInfo:  t.tokenInfo,
		tokenValue: t.tokenValue,
	}
}

func generateDesktopBridgeToken() (string, error) {
	var raw [desktopBridgeTokenBytes]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate desktop bridge auth token: %w", err)
	}
	return hex.EncodeToString(raw[:]), nil
}

// Start binds the platform-specific private control listener (Unix socket or
// Owner-ACL Named Pipe), writes the high-entropy handshake token file, and
// starts the accept and status/orphan loops.
func (b *desktopBridge) Start(ctx context.Context, source desktopStatusSource, shutdown func(reason string)) error {
	if b.socketPath == "" {
		return errors.New("desktop bridge socket path is empty")
	}
	authToken, err := generateDesktopBridgeToken()
	if err != nil {
		return err
	}
	tr, err := bindDesktopBridge(ctx, b.socketPath, b.tokenPath, authToken)
	if err != nil {
		return err
	}

	statusCtx, statusCancel := context.WithCancel(ctx)
	transportCtx, transportCancel := context.WithCancel(context.Background())
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		statusCancel()
		transportCancel()
		_ = tr.listener.Close()
		_ = cleanupDesktopBridgeTransport(tr.ownedFiles())
		return errors.New("desktop bridge is already closed")
	}
	b.socketPath = tr.socketPath
	b.tokenPath = tr.tokenPath
	b.authToken = authToken
	b.listener = tr.listener
	b.ownedSocket = true
	b.ownedSocketInfo = tr.socketInfo
	b.ownedTokenInfo = tr.tokenInfo
	b.ownedTokenValue = tr.tokenValue
	b.transportCleaned = false
	b.started = true
	b.statusCtx = statusCtx
	b.statusCancel = statusCancel
	b.transportCtx = transportCtx
	b.transportCancel = transportCancel
	b.statusSource = source
	b.shutdown = shutdown
	b.wg.Add(2)
	b.acceptWG.Add(1)
	b.statusWG.Add(1)
	b.mu.Unlock()

	go b.acceptLoop(transportCtx, statusCtx, tr.listener, source)
	go b.runStatusAndOrphanLoop(statusCtx, source)
	return nil
}

// Quiesce stops status/orphan reporting, aborts unauthenticated handshakes,
// fails pending permission requests, and waits for in-flight status and RPC
// callbacks to finish without closing the active bridge connection or removing
// transport files. Call CleanupTransportFiles after subsystem teardown while
// instanceLease is still held, then release instanceLease, then call
// CloseConnections so client EOF strictly happens after both file cleanup and
// lease release without risking deleting a successor daemon's fresh files.
func (b *desktopBridge) Quiesce() {
	b.mu.Lock()
	if !b.started {
		b.mu.Unlock()
		return
	}
	alreadyQuiescing := b.quiescing || b.closed
	b.quiescing = true
	var (
		statusCancel context.CancelFunc
		active       *desktopBridgeClient
		handshaking  []net.Conn
	)
	if !alreadyQuiescing {
		// Release the desktop lease before the local tools shut down.
		b.releaseForegroundLeaseLocked()
		statusCancel = b.statusCancel
		active = b.active
		handshaking = make([]net.Conn, 0, len(b.handshaking))
		for conn := range b.handshaking {
			handshaking = append(handshaking, conn)
		}
		clear(b.handshaking)
		b.permissions = false
		b.failPendingLocked()
	}
	b.mu.Unlock()

	if statusCancel != nil {
		statusCancel()
	}
	for _, conn := range handshaking {
		_ = conn.Close()
	}
	if active != nil {
		active.abortWrites.Store(true)
		_ = active.conn.SetWriteDeadline(time.Unix(1, 0))
	}
	b.statusWG.Wait()
	b.rpcWG.Wait()
}

// CleanupTransportFiles closes the bridge listener, waits for the accept loop
// and in-flight status/RPC callbacks to finish, and removes only the owned
// socket/token artifacts while keeping any active client connection open as a
// shutdown completion barrier. Call after subsystem teardown and strictly
// BEFORE instanceLease.Release so a successor daemon acquiring the lease can
// never have its fresh socket or token files removed by this process.
func (b *desktopBridge) CleanupTransportFiles() error {
	b.cleanupMu.Lock()
	defer b.cleanupMu.Unlock()

	b.mu.Lock()
	if !b.started {
		b.mu.Unlock()
		return nil
	}
	alreadyCleaned := b.transportCleaned
	b.quiescing = true
	b.transportCleaned = true
	listener := b.listener
	b.listener = nil
	statusCancel := b.statusCancel
	active := b.active
	var owned *desktopBridgeOwnedFiles
	if b.ownedSocket {
		owned = &desktopBridgeOwnedFiles{
			socketPath: b.socketPath,
			tokenPath:  b.tokenPath,
			socketInfo: b.ownedSocketInfo,
			tokenInfo:  b.ownedTokenInfo,
			tokenValue: b.ownedTokenValue,
		}
		b.ownedSocket = false
		b.ownedSocketInfo = nil
		b.ownedTokenInfo = nil
		b.ownedTokenValue = ""
	}
	b.authToken = ""
	b.permissions = false
	handshaking := make([]net.Conn, 0, len(b.handshaking))
	for conn := range b.handshaking {
		handshaking = append(handshaking, conn)
	}
	clear(b.handshaking)
	b.failPendingLocked()
	b.mu.Unlock()

	if statusCancel != nil {
		statusCancel()
	}
	for _, conn := range handshaking {
		_ = conn.Close()
	}
	if active != nil {
		active.abortWrites.Store(true)
		_ = active.conn.SetWriteDeadline(time.Unix(1, 0))
	}
	if listener != nil {
		_ = listener.Close()
	}
	b.acceptWG.Wait()
	b.statusWG.Wait()
	b.rpcWG.Wait()

	if alreadyCleaned || owned == nil {
		return nil
	}
	return cleanupDesktopBridgeTransport(*owned)
}

// CloseConnections tears down all remaining in-memory desktop bridge client
// connections and waits for bridge goroutines to exit without touching any
// files on disk. Call after instanceLease.Release so client EOF proves both
// file cleanup and lease release completed while guaranteeing zero filesystem
// writes or removals after the lease is freed.
func (b *desktopBridge) CloseConnections() error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		b.wg.Wait()
		b.rpcWG.Wait()
		return nil
	}
	b.quiescing = true
	b.closed = true
	listener := b.listener
	active := b.active
	statusCancel := b.statusCancel
	transportCancel := b.transportCancel
	handshaking := make([]net.Conn, 0, len(b.handshaking))
	for conn := range b.handshaking {
		handshaking = append(handshaking, conn)
	}
	clear(b.handshaking)
	b.listener = nil
	b.releaseForegroundLeaseLocked()
	b.active = nil
	b.authToken = ""
	b.permissions = false
	b.failPendingLocked()
	b.mu.Unlock()

	if statusCancel != nil {
		statusCancel()
	}
	if listener != nil {
		_ = listener.Close()
	}
	if transportCancel != nil {
		transportCancel()
	}
	if active != nil {
		active.abortWrites.Store(true)
		_ = active.conn.Close()
	}
	for _, conn := range handshaking {
		_ = conn.Close()
	}
	b.wg.Wait()
	b.rpcWG.Wait()
	return nil
}

// Close cleans up owned transport files (if not already cleaned up) and then
// closes all remaining active and handshaking client connections.
func (b *desktopBridge) Close() error {
	cleanupErr := b.CleanupTransportFiles()
	closeErr := b.CloseConnections()
	return errors.Join(cleanupErr, closeErr)
}

func (b *desktopBridge) currentAuthToken() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.authToken
}

func (b *desktopBridge) failPendingLocked() {
	for id, reply := range b.pending {
		close(reply)
		delete(b.pending, id)
	}
}

func (b *desktopBridge) requestShutdown(reason string) {
	b.shutdownOnce.Do(func() {
		b.drainTransitionMu.Lock()
		b.mu.Lock()
		b.shutdownRequested = true
		startCb := b.onShutdownStart
		legacyFn := b.shutdown
		b.mu.Unlock()
		var wait func()
		if startCb != nil {
			wait = startCb(reason)
		}
		b.drainTransitionMu.Unlock()
		if wait != nil {
			go wait()
		} else if startCb == nil && legacyFn != nil {
			go legacyFn(reason)
		}
	})
}

func (b *desktopBridge) acceptLoop(transportCtx, statusCtx context.Context, listener net.Listener, source desktopStatusSource) {
	defer b.wg.Done()
	defer b.acceptWG.Done()
	for {
		conn, err := listener.Accept()
		if err != nil {
			if isDesktopBridgeClosedErr(err) || transportCtx.Err() != nil {
				return
			}
			b.mu.Lock()
			closed := b.closed || b.transportCleaned
			b.mu.Unlock()
			if closed {
				return
			}
			slog.Warn("desktop_bridge.accept_failed", "error", err)
			select {
			case <-transportCtx.Done():
				return
			case <-time.After(50 * time.Millisecond):
			}
			continue
		}
		b.mu.Lock()
		rejectNew := b.closed || b.quiescing
		b.mu.Unlock()
		if rejectNew || statusCtx.Err() != nil {
			_ = conn.Close()
			continue
		}
		if err := b.verifyPeer(conn); err != nil {
			slog.Warn("desktop_bridge.peer_rejected", "error", err)
			_ = conn.Close()
			continue
		}
		select {
		case b.authSem <- struct{}{}:
		default:
			slog.Warn("desktop_bridge.auth_saturated")
			_ = conn.Close()
			continue
		}

		b.mu.Lock()
		if b.closed || b.quiescing || statusCtx.Err() != nil {
			b.mu.Unlock()
			<-b.authSem
			_ = conn.Close()
			continue
		}
		b.handshaking[conn] = struct{}{}
		b.wg.Add(1)
		b.mu.Unlock()

		go b.handleConnection(transportCtx, statusCtx, conn, source)
	}
}

func (b *desktopBridge) handleConnection(transportCtx, statusCtx context.Context, conn net.Conn, source desktopStatusSource) {
	defer b.wg.Done()
	stopWatch := context.AfterFunc(transportCtx, func() { _ = conn.Close() })
	defer stopWatch()

	lines := bufio.NewScanner(conn)
	lines.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	hello, ok := b.authenticateHandshake(conn, lines, b.currentAuthToken())
	<-b.authSem

	if !ok {
		b.mu.Lock()
		delete(b.handshaking, conn)
		b.mu.Unlock()
		_ = conn.Close()
		return
	}
	configureDesktopBridgeConn(conn)
	peer := b.inspectPeer(conn)

	b.drainTransitionMu.Lock()
	b.mu.Lock()
	delete(b.handshaking, conn)
	if b.closed || b.quiescing || statusCtx.Err() != nil {
		b.mu.Unlock()
		b.drainTransitionMu.Unlock()
		_ = conn.Close()
		return
	}
	b.clientEpoch++
	client := &desktopBridgeClient{
		id:                       b.clientEpoch,
		conn:                     conn,
		peer:                     peer,
		writeTimeout:             b.writeTimeout,
		backpressureWriteTimeout: b.backpressureWriteTimeout,
		backpressureLogInterval:  b.backpressureLogInterval,
		now:                      b.now,
	}
	prev := b.active
	b.releaseForegroundLeaseLocked()
	b.active = client
	b.lastClientPeer = peer
	b.lastClientExplicitDetach = false
	b.permissions = slices.Contains(hello.Features, desktopPermissionsFeature)
	proxyOverride, hasProxy := hello.runtimeProxyOverride()
	proxyCb := b.onRuntimeProxyUpdate
	var onDrainExit func()
	if prev != nil && !b.shutdownRequested {
		onDrainExit = b.onDrainExit
	}
	runPromoteCallbacks := onDrainExit != nil || (hasProxy && proxyCb != nil)
	if runPromoteCallbacks {
		b.rpcWG.Add(1)
	}
	b.failPendingLocked()
	b.mu.Unlock()
	if onDrainExit != nil {
		onDrainExit()
	}
	b.drainTransitionMu.Unlock()

	if prev != nil {
		_ = prev.conn.Close()
	}
	if hasProxy && proxyCb != nil {
		proxyCb(proxyOverride)
	}
	if runPromoteCallbacks {
		b.rpcWG.Done()
	}
	b.serveClient(transportCtx, client, lines, source)
}

func (b *desktopBridge) authenticateHandshake(conn net.Conn, lines *bufio.Scanner, expectedToken string) (desktopLine, bool) {
	if expectedToken == "" {
		return desktopLine{}, false
	}
	_ = conn.SetReadDeadline(time.Now().Add(b.handshakeTimeout))
	defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	if !lines.Scan() {
		if err := lines.Err(); err != nil && !isDesktopBridgeClosedErr(err) {
			slog.Warn("desktop_bridge.handshake_read_failed", "error", err)
		}
		return desktopLine{}, false
	}
	var line desktopLine
	if err := json.Unmarshal(lines.Bytes(), &line); err != nil {
		slog.Warn("desktop_bridge.handshake_invalid_json", "error", err)
		return desktopLine{}, false
	}
	if line.Type != "hello" {
		slog.Warn("desktop_bridge.handshake_unexpected_type", "type", line.Type)
		return desktopLine{}, false
	}
	if line.BridgeProtocolVersion < 0 {
		slog.Warn("desktop_bridge.handshake_invalid_protocol_version", "version", line.BridgeProtocolVersion)
		return desktopLine{}, false
	}
	if len(line.AuthToken) != len(expectedToken) || subtle.ConstantTimeCompare([]byte(line.AuthToken), []byte(expectedToken)) != 1 {
		slog.Warn("desktop_bridge.handshake_token_rejected")
		return desktopLine{}, false
	}
	return line, true
}

func (b *desktopBridge) isClientLiveForLogging(client *desktopBridgeClient) bool {
	if client.detached.Load() {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || b.quiescing || b.active != client {
		return false
	}
	return b.statusCtx == nil || b.statusCtx.Err() == nil
}

func (b *desktopBridge) logWriteRecovered(client *desktopBridgeClient, op string, recoveredFor time.Duration, timeoutCount int) {
	if timeoutCount <= 0 {
		return
	}
	slog.Info("desktop_bridge.write_recovered",
		"op", op,
		"client_id", client.id,
		"peer_pid", client.peer.PID,
		"backpressured_for", recoveredFor.String(),
		"timeout_count", timeoutCount,
	)
}

func (b *desktopBridge) handleWriteError(client *desktopBridgeClient, op string, err error) {
	if err == nil {
		return
	}
	if isDesktopBridgeWriteTimeout(err) {
		if b.isClientLiveForLogging(client) {
			ev := client.recordWriteTimeout(op != "status")
			if ev.shouldLog {
				attrs := []any{
					"op", op,
					"client_id", client.id,
					"peer_pid", client.peer.PID,
					"timeout", true,
					"disconnect", false,
					"pending_bytes", ev.pendingBytes,
					"timeout_count", ev.timeoutCount,
					"error", err,
				}
				if ev.timeoutCount > 1 {
					attrs = append(attrs,
						"backpressured_for", ev.backpressuredFor.String(),
						"suppressed_count", ev.suppressedCount,
					)
				}
				slog.Warn("desktop_bridge.write_failed", attrs...)
			}
		}
		return
	}
	if b.isClientLiveForLogging(client) {
		slog.Warn("desktop_bridge.write_failed",
			"op", op,
			"client_id", client.id,
			"peer_pid", client.peer.PID,
			"timeout", false,
			"disconnect", true,
			"error", err,
		)
	}
	_ = client.conn.Close()
	b.dropClient(client)
}

func (b *desktopBridge) sendClientStatus(client *desktopBridgeClient, current desktopStatus, op string) error {
	recoveredFor, recoveredTimeouts, err := client.sendStatus(current)
	if err != nil {
		b.handleWriteError(client, op, err)
		return err
	}
	b.logWriteRecovered(client, op, recoveredFor, recoveredTimeouts)
	return nil
}

func (b *desktopBridge) writeClientJSON(client *desktopBridgeClient, op string, value any) error {
	recoveredFor, recoveredTimeouts, err := client.writeJSON(value)
	if err != nil {
		b.handleWriteError(client, op, err)
		return err
	}
	b.logWriteRecovered(client, op, recoveredFor, recoveredTimeouts)
	return nil
}

func (b *desktopBridge) isStatusStopped() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.closed || b.quiescing || (b.statusCtx != nil && b.statusCtx.Err() != nil)
}

func (b *desktopBridge) serveClient(ctx context.Context, client *desktopBridgeClient, lines *bufio.Scanner, source desktopStatusSource) {
	disconnectReason := "eof"
	defer func() {
		_ = client.conn.Close()
		if b.dropClient(client) && ctx.Err() == nil && !b.isStatusStopped() && disconnectReason != "detached" && disconnectReason != "write_error" {
			slog.Info("desktop_bridge.client_disconnected",
				"client_id", client.id,
				"peer_pid", client.peer.PID,
				"reason", disconnectReason,
			)
		}
	}()

	if source != nil {
		b.mu.Lock()
		canSendInitial := !b.closed && !b.quiescing && (b.statusCtx == nil || b.statusCtx.Err() == nil)
		if canSendInitial {
			b.rpcWG.Add(1)
		}
		b.mu.Unlock()
		if canSendInitial {
			var err error
			func() {
				defer b.rpcWG.Done()
				current := buildDesktopStatus(source, b.identity)
				err = b.sendClientStatus(client, current, "initial_status")
			}()
			if err != nil && !isDesktopBridgeWriteTimeout(err) {
				disconnectReason = "write_error"
				return
			}
		}
	}

	for lines.Scan() {
		var line desktopLine
		if err := json.Unmarshal(lines.Bytes(), &line); err != nil {
			slog.Warn("desktop_bridge.invalid_line", "error", err)
			continue
		}
		if detached := b.receive(client, line); detached {
			disconnectReason = "detached"
			slog.Info("desktop_bridge.client_detached",
				"client_id", client.id,
				"peer_pid", client.peer.PID,
			)
			return
		}
		if ctx.Err() != nil {
			return
		}
	}
	if err := lines.Err(); err != nil && !isDesktopBridgeClosedErr(err) && ctx.Err() == nil && !b.isStatusStopped() {
		disconnectReason = "read_error"
		slog.Warn("desktop_bridge.read_failed",
			"client_id", client.id,
			"peer_pid", client.peer.PID,
			"error", err,
		)
	}
}

// The bridge can replace a client before its old read loop reaches EOF.
func (b *desktopBridge) releaseForegroundLeaseLocked() {
	if b.foregroundLeaseHolder != "" && b.onForegroundLeaseRelease != nil {
		b.onForegroundLeaseRelease(b.foregroundLeaseHolder)
	}
	b.foregroundLeaseHolder = ""
}

func (b *desktopBridge) dropClient(client *desktopBridgeClient) bool {
	b.drainTransitionMu.Lock()
	defer b.drainTransitionMu.Unlock()
	var onDrainExit func()
	var dropped bool
	b.mu.Lock()
	if b.active == client {
		b.releaseForegroundLeaseLocked()
		b.active = nil
		b.permissions = false
		b.failPendingLocked()
		if !b.shutdownRequested && !b.quiescing && !b.closed && (b.statusCtx == nil || b.statusCtx.Err() == nil) {
			onDrainExit = b.onDrainExit
			if onDrainExit != nil {
				b.rpcWG.Add(1)
			}
		}
		dropped = true
	}
	b.mu.Unlock()
	// If the attached Desktop exits or detaches while holding a reversible
	// update drain fence, release it immediately so the Daemon never remains
	// wedged without a controller.
	if onDrainExit != nil {
		defer b.rpcWG.Done()
		onDrainExit()
	}
	return dropped
}

func (b *desktopBridge) handleDrainEnter(client *desktopBridgeClient, line desktopLine) {
	b.drainTransitionMu.Lock()
	b.mu.Lock()
	if b.closed || b.quiescing || b.shutdownRequested || b.active != client {
		b.mu.Unlock()
		b.drainTransitionMu.Unlock()
		return
	}
	snapCb := b.onDrainEnterSnapshot
	cb := b.onDrainEnter
	source := b.statusSource
	b.mu.Unlock()
	var draining bool
	var activeOps, activeModelInvokes int
	if snapCb != nil {
		draining, activeOps, activeModelInvokes = snapCb(line.Reason)
	} else {
		if cb != nil {
			cb(line.Reason)
		}
		draining = true
		if source != nil {
			activeOps = source.ActiveOperationCount()
			activeModelInvokes = source.ActiveModelInvokeCount()
		}
	}
	b.drainTransitionMu.Unlock()
	if line.ID != "" {
		_ = b.writeClientJSON(client, "drain_ack", desktopDrainAck{
			Type:               "drain_ack",
			ID:                 line.ID,
			Draining:           draining,
			ActiveOperations:   activeOps,
			ActiveModelInvokes: activeModelInvokes,
		})
	}
}

func (b *desktopBridge) handleDrainExit(client *desktopBridgeClient) {
	b.drainTransitionMu.Lock()
	defer b.drainTransitionMu.Unlock()
	b.mu.Lock()
	if b.closed || b.quiescing || b.shutdownRequested || b.active != client {
		b.mu.Unlock()
		return
	}
	cb := b.onDrainExit
	b.mu.Unlock()
	if cb != nil {
		cb()
	}
}

// handleInterruptForUpdate transitions update-interrupt admission state
// synchronously under drainTransitionMu before dispatching the epoch-fenced
// asynchronous wait goroutine so an immediate drain_exit or disconnect can
// never be overwritten by a delayed interrupt goroutine.
//
// Compatibility boundary: older Daemon binaries run the entire
// interrupt_for_update callback in a detached goroutine, so Desktop clients
// connected to older Daemon binaries must not assume that callback return
// implies completed teardown. This bridge guarantees synchronous admission
// switching and epoch-fenced asynchronous waiting on current Daemon binaries.
func (b *desktopBridge) handleInterruptForUpdate(client *desktopBridgeClient, reason string) {
	b.drainTransitionMu.Lock()
	b.mu.Lock()
	if b.closed || b.quiescing || b.shutdownRequested || b.active != client {
		b.mu.Unlock()
		b.drainTransitionMu.Unlock()
		return
	}
	startCb := b.onInterruptForUpdateStart
	legacyCb := b.onInterruptForUpdate
	b.mu.Unlock()
	var wait func()
	if startCb != nil {
		wait = startCb(reason)
	}
	b.drainTransitionMu.Unlock()
	if wait != nil {
		go wait()
	} else if startCb == nil && legacyCb != nil {
		go legacyCb(reason)
	}
}

func (b *desktopBridge) receive(client *desktopBridgeClient, line desktopLine) (detached bool) {
	b.mu.Lock()
	if b.active != client || b.closed {
		b.mu.Unlock()
		return false
	}
	if line.Type == "detach" {
		client.detached.Store(true)
		b.lastClientExplicitDetach = true
		b.mu.Unlock()
		return true
	}
	if b.quiescing || (b.statusCtx != nil && b.statusCtx.Err() != nil) {
		b.mu.Unlock()
		return false
	}
	b.rpcWG.Add(1)
	defer b.rpcWG.Done()
	switch line.Type {
	case "network.snapshot", "network.clear":
		b.mu.Unlock()
		_ = b.writeClientJSON(client, line.Type, networkSnapshot(line))
		return false
	case "hello":
		b.permissions = slices.Contains(line.Features, desktopPermissionsFeature)
		proxyOverride, hasProxy := line.runtimeProxyOverride()
		proxyCb := b.onRuntimeProxyUpdate
		b.mu.Unlock()
		if hasProxy && proxyCb != nil {
			proxyCb(proxyOverride)
		}
		return false
	case "update_runtime_proxy":
		proxyOverride, _ := line.runtimeProxyOverride()
		proxyCb := b.onRuntimeProxyUpdate
		b.mu.Unlock()
		if proxyCb != nil {
			proxyCb(proxyOverride)
		}
		return false
	case "prepare_shutdown":
		if line.Reason != "" {
			b.preparedShutdownReason = line.Reason
		}
		cb := b.onPrepareShutdown
		stopManagedServices := line.StopManagedServices
		b.mu.Unlock()
		if cb != nil && stopManagedServices {
			cb(true)
		}
		return false
	case "shutdown":
		reason := line.Reason
		if reason == "" {
			reason = b.preparedShutdownReason
		}
		cb := b.onPrepareShutdown
		stopManagedServices := line.StopManagedServices
		b.mu.Unlock()
		if cb != nil {
			cb(stopManagedServices)
		}
		slog.Info("desktop_bridge.shutdown_requested", "reason", reason)
		b.requestShutdown(reason)
		return false
	case "permission.response":
		if reply, ok := b.pending[line.ID]; ok {
			delete(b.pending, line.ID)
			reply <- line
		}
		b.mu.Unlock()
		return false
	case "desktop.foreground_lease":
		// Serialize lease changes with client replacement and disconnection.
		if b.onForegroundLease != nil && b.onForegroundLease(line) {
			switch strings.ToLower(strings.TrimSpace(line.Action)) {
			case "acquire", "renew":
				b.foregroundLeaseHolder = strings.TrimSpace(line.HolderID)
			case "release":
				if b.foregroundLeaseHolder == strings.TrimSpace(line.HolderID) {
					b.foregroundLeaseHolder = ""
				}
			case "release_all":
				b.foregroundLeaseHolder = ""
			}
		}
		b.mu.Unlock()
		return false
	case "computer_use.stop_app":
		cb := b.onStopComputerUseApp
		if cb != nil {
			b.rpcWG.Add(1)
		}
		b.mu.Unlock()
		if cb != nil {
			bundleID, pid := line.BundleID, line.PID
			go func() {
				defer b.rpcWG.Done()
				cb(bundleID, pid)
			}()
		}
		return false
	case "computer_use.stop_all":
		cb := b.onStopAllComputerUse
		if cb != nil {
			b.rpcWG.Add(1)
		}
		b.mu.Unlock()
		if cb != nil {
			go func() {
				defer b.rpcWG.Done()
				cb()
			}()
		}
		return false
	case "drain_enter":
		b.mu.Unlock()
		b.handleDrainEnter(client, line)
		return false
	case "drain_exit":
		b.mu.Unlock()
		b.handleDrainExit(client)
		return false
	case "interrupt_for_update":
		b.mu.Unlock()
		b.handleInterruptForUpdate(client, line.Reason)
		return false
	case "world_radio.set_air_gapped":
		cb := b.onSetWorldRadioAirGapped
		enabled := line.Enabled != nil && *line.Enabled
		reqID := line.ID
		b.mu.Unlock()
		if cb != nil {
			cb(enabled)
		}
		if reqID != "" {
			_ = b.writeClientJSON(client, "world_radio.air_gap_ack", struct {
				Type    string `json:"type"`
				ID      string `json:"id"`
				Enabled bool   `json:"enabled"`
			}{
				Type:    "world_radio.air_gap_ack",
				ID:      reqID,
				Enabled: enabled,
			})
		}
		return false
	case "airgap.set":
		b.handleAirgapSetLine(client, line)
		return false
	case "module.set":
		b.handleModuleSetLine(client, line)
		return false
	case "daemon_mode.set":
		b.handleDaemonModeSetLine(client, line)
		return false
	default:
		b.mu.Unlock()
		return false
	}
}

func (b *desktopBridge) runStatusAndOrphanLoop(ctx context.Context, source desktopStatusSource) {
	defer b.wg.Done()
	defer b.statusWG.Done()
	ticker := time.NewTicker(b.statusInterval)
	defer ticker.Stop()

	var idleDetachedSince time.Time
	var lastOrphanDeferredLog time.Time
	var lastObservedEpoch uint64
	var notifyCh <-chan struct{}
	if n, ok := source.(statusChangeNotifier); ok {
		notifyCh = n.StatusNotify()
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-notifyCh:
		case <-ticker.C:
		}
		if source == nil {
			continue
		}
		current := buildDesktopStatus(source, b.identity)

		b.mu.Lock()
		client := b.active
		epoch := b.clientEpoch
		stopped := b.closed || b.quiescing
		lastPeer := b.lastClientPeer
		explicitDetach := b.lastClientExplicitDetach
		b.mu.Unlock()
		if stopped {
			return
		}

		if epoch != lastObservedEpoch {
			lastObservedEpoch = epoch
			idleDetachedSince = time.Time{}
			lastOrphanDeferredLog = time.Time{}
		}

		if client != nil {
			idleDetachedSince = time.Time{}
			lastOrphanDeferredLog = time.Time{}
			_ = b.sendClientStatus(client, current, "status")
			continue
		}

		if current.ActiveOperations > 0 || current.ActiveModelInvokes > 0 {
			idleDetachedSince = time.Time{}
			lastOrphanDeferredLog = time.Time{}
			continue
		}
		if b.orphanTimeout <= 0 {
			continue
		}
		now := b.now()
		if idleDetachedSince.IsZero() {
			idleDetachedSince = now
			continue
		}
		idleFor := now.Sub(idleDetachedSince)
		if idleFor >= b.orphanTimeout {
			if !explicitDetach && lastPeer.PID > 1 && b.isPeerAlive(lastPeer) {
				if lastOrphanDeferredLog.IsZero() || now.Sub(lastOrphanDeferredLog) >= b.orphanTimeout {
					slog.Info("desktop_bridge.orphan_idle_deferred",
						"idle_for", idleFor.String(),
						"peer_pid", lastPeer.PID,
						"reason", "desktop_peer_alive",
					)
					lastOrphanDeferredLog = now
				}
				continue
			}
			slog.Info("desktop_bridge.orphan_idle_timeout",
				"idle_for", idleFor.String(),
				"explicit_detach", explicitDetach,
				"peer_pid", lastPeer.PID,
			)
			b.requestShutdown("desktop_orphan_timeout")
			return
		}
	}
}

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
	"log/slog"
	"net"
	"slices"
	"strings"
	"sync"
	"time"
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

// desktopBridgeProbeTimeout bounds the liveness dial probe used to distinguish
// an active Daemon bridge from a stale socket left after a crash.
const desktopBridgeProbeTimeout = 200 * time.Millisecond

var errDesktopBridgeInUse = errors.New("desktop bridge socket is already served by a live process")

type desktopBridgeOptions struct {
	SocketPath        string
	TokenPath         string
	Identity          desktopIdentity
	StatusInterval    time.Duration
	OrphanTimeout     time.Duration
	PermissionTimeout time.Duration
	HandshakeTimeout  time.Duration
	Now               func() time.Time
}

type desktopBridgeClient struct {
	id       uint64
	conn     net.Conn
	writeMu  sync.Mutex
	encoder  *json.Encoder
	lastSent *desktopStatus
}

func (c *desktopBridgeClient) writeJSON(value any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(desktopBridgeWriteTimeout))
	err := c.encoder.Encode(value)
	_ = c.conn.SetWriteDeadline(time.Time{})
	return err
}

func (c *desktopBridgeClient) sendStatus(current desktopStatus) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.lastSent != nil && desktopStatusEqual(current, *c.lastSent) {
		return nil
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(desktopBridgeWriteTimeout))
	if err := c.encoder.Encode(current); err != nil {
		_ = c.conn.SetWriteDeadline(time.Time{})
		return err
	}
	_ = c.conn.SetWriteDeadline(time.Time{})
	snapshot := current
	snapshot.ComputerUseApps = cloneComputerUseApps(current.ComputerUseApps)
	c.lastSent = &snapshot
	return nil
}

// desktopBridge serves the local control plane (Unix domain socket on macOS/Linux,
// Owner-ACL Named Pipe on Windows) for a detached Desktop-managed Daemon. Desktop
// shells may detach and reconnect across app updates without terminating the
// Daemon or its running Operations.
type desktopBridge struct {
	socketPath        string
	tokenPath         string
	identity          desktopIdentity
	statusInterval    time.Duration
	orphanTimeout     time.Duration
	permissionTimeout time.Duration
	handshakeTimeout  time.Duration
	now               func() time.Time
	verifyPeer        func(net.Conn) error
	authSem           chan struct{}

	mu                       sync.Mutex
	listener                 net.Listener
	ownedSocket              bool
	authToken                string
	started                  bool
	closed                   bool
	loopCancel               context.CancelFunc
	active                   *desktopBridgeClient
	handshaking              map[net.Conn]struct{}
	clientEpoch              uint64
	permissions              bool
	preparedShutdownReason   string
	pending                  map[string]chan desktopLine
	onStopComputerUseApp     func(bundleID string, pid int)
	onStopAllComputerUse     func()
	onDrainEnter             func(reason string)
	onDrainEnterSnapshot     func(reason string) (bool, int, int)
	onDrainExit              func()
	onInterruptForUpdate     func(reason string)
	onAirgapSet              func(enabled bool, source string) error
	onModuleSet              func(module string, enabled bool) error
	onSetWorldRadioAirGapped func(enabled bool)
	statusSource             desktopStatusSource
	shutdown                 func(reason string)
	shutdownOnce             sync.Once

	wg sync.WaitGroup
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
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &desktopBridge{
		socketPath:        strings.TrimSpace(opts.SocketPath),
		tokenPath:         strings.TrimSpace(opts.TokenPath),
		identity:          opts.Identity,
		statusInterval:    interval,
		orphanTimeout:     orphan,
		permissionTimeout: permTimeout,
		handshakeTimeout:  handshakeTimeout,
		now:               nowFn,
		verifyPeer:        verifyDesktopPeer,
		authSem:           make(chan struct{}, desktopBridgeMaxPendingAuth),
		handshaking:       map[net.Conn]struct{}{},
		pending:           map[string]chan desktopLine{},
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

func (b *desktopBridge) SetWorldRadioAirGapHandler(onSet func(enabled bool)) {
	b.mu.Lock()
	b.onSetWorldRadioAirGapped = onSet
	b.mu.Unlock()
}

type desktopBridgeTransport struct {
	listener   net.Listener
	socketPath string
	tokenPath  string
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

	loopCtx, loopCancel := context.WithCancel(ctx)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		loopCancel()
		_ = tr.listener.Close()
		_ = cleanupDesktopBridgeTransport(tr.socketPath, tr.tokenPath)
		return errors.New("desktop bridge is already closed")
	}
	b.socketPath = tr.socketPath
	b.tokenPath = tr.tokenPath
	b.authToken = authToken
	b.listener = tr.listener
	b.ownedSocket = true
	b.started = true
	b.loopCancel = loopCancel
	b.statusSource = source
	b.shutdown = shutdown
	b.wg.Add(2)
	b.mu.Unlock()

	go b.acceptLoop(loopCtx, tr.listener, source)
	go b.runStatusAndOrphanLoop(loopCtx, source)
	return nil
}

// Close shuts down the listener, disconnects any active or handshaking clients,
// fails pending permission requests, waits for all bridge goroutines, and
// removes owned transport artifacts (socket/token files).
func (b *desktopBridge) Close() error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.closed = true
	listener := b.listener
	active := b.active
	loopCancel := b.loopCancel
	ownedSocket := b.ownedSocket
	socketPath := b.socketPath
	tokenPath := b.tokenPath
	handshaking := make([]net.Conn, 0, len(b.handshaking))
	for conn := range b.handshaking {
		handshaking = append(handshaking, conn)
	}
	clear(b.handshaking)
	b.listener = nil
	b.active = nil
	b.authToken = ""
	b.permissions = false
	b.failPendingLocked()
	b.mu.Unlock()

	if loopCancel != nil {
		loopCancel()
	}
	if listener != nil {
		_ = listener.Close()
	}
	if active != nil {
		_ = active.conn.Close()
	}
	for _, conn := range handshaking {
		_ = conn.Close()
	}
	b.wg.Wait()

	if ownedSocket {
		return cleanupDesktopBridgeTransport(socketPath, tokenPath)
	}
	return nil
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
		b.mu.Lock()
		fn := b.shutdown
		b.mu.Unlock()
		if fn != nil {
			go fn(reason)
		}
	})
}

func (b *desktopBridge) acceptLoop(ctx context.Context, listener net.Listener, source desktopStatusSource) {
	defer b.wg.Done()
	for {
		conn, err := listener.Accept()
		if err != nil {
			if isDesktopBridgeClosedErr(err) || ctx.Err() != nil {
				return
			}
			b.mu.Lock()
			closed := b.closed
			b.mu.Unlock()
			if closed {
				return
			}
			slog.Warn("desktop_bridge.accept_failed", "error", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(50 * time.Millisecond):
			}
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
		if b.closed {
			b.mu.Unlock()
			<-b.authSem
			_ = conn.Close()
			return
		}
		b.handshaking[conn] = struct{}{}
		b.wg.Add(1)
		b.mu.Unlock()

		go b.handleConnection(ctx, conn, source)
	}
}

func (b *desktopBridge) handleConnection(ctx context.Context, conn net.Conn, source desktopStatusSource) {
	defer b.wg.Done()
	stopWatch := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopWatch()

	lines := bufio.NewScanner(conn)
	lines.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	hello, ok := b.authenticateHandshake(conn, lines, b.currentAuthToken())
	<-b.authSem

	b.mu.Lock()
	delete(b.handshaking, conn)
	if !ok || b.closed {
		b.mu.Unlock()
		_ = conn.Close()
		return
	}
	b.clientEpoch++
	client := &desktopBridgeClient{
		id:      b.clientEpoch,
		conn:    conn,
		encoder: json.NewEncoder(conn),
	}
	prev := b.active
	b.active = client
	b.permissions = slices.Contains(hello.Features, desktopPermissionsFeature)
	b.failPendingLocked()
	b.mu.Unlock()

	if prev != nil {
		_ = prev.conn.Close()
	}
	b.serveClient(ctx, client, lines, source)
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

func (b *desktopBridge) serveClient(ctx context.Context, client *desktopBridgeClient, lines *bufio.Scanner, source desktopStatusSource) {
	defer func() {
		_ = client.conn.Close()
		b.dropClient(client)
	}()

	if source != nil {
		if err := client.sendStatus(buildDesktopStatus(source, b.identity)); err != nil {
			return
		}
	}

	for lines.Scan() {
		var line desktopLine
		if err := json.Unmarshal(lines.Bytes(), &line); err != nil {
			slog.Warn("desktop_bridge.invalid_line", "error", err)
			continue
		}
		if detached := b.receive(client, line); detached {
			slog.Info("desktop_bridge.client_detached")
			return
		}
		if ctx.Err() != nil {
			return
		}
	}
	if err := lines.Err(); err != nil && !isDesktopBridgeClosedErr(err) && ctx.Err() == nil {
		slog.Warn("desktop_bridge.read_failed", "error", err)
	}
}

func (b *desktopBridge) dropClient(client *desktopBridgeClient) {
	var onDrainExit func()
	b.mu.Lock()
	if b.active == client {
		b.active = nil
		b.permissions = false
		b.failPendingLocked()
		onDrainExit = b.onDrainExit
	}
	b.mu.Unlock()
	// If the attached Desktop exits or detaches while holding a reversible
	// update drain fence, release it immediately so the Daemon never remains
	// wedged without a controller.
	if onDrainExit != nil {
		onDrainExit()
	}
}

func (b *desktopBridge) receive(client *desktopBridgeClient, line desktopLine) (detached bool) {
	b.mu.Lock()
	if b.active != client {
		b.mu.Unlock()
		return false
	}
	switch line.Type {
	case "network.snapshot", "network.clear":
		b.mu.Unlock()
		_ = client.writeJSON(networkSnapshot(line))
		return false
	case "hello":
		b.permissions = slices.Contains(line.Features, desktopPermissionsFeature)
		b.mu.Unlock()
		return false
	case "detach":
		b.mu.Unlock()
		return true
	case "prepare_shutdown":
		if line.Reason != "" {
			b.preparedShutdownReason = line.Reason
		}
		b.mu.Unlock()
		return false
	case "shutdown":
		reason := line.Reason
		if reason == "" {
			reason = b.preparedShutdownReason
		}
		b.mu.Unlock()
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
	case "computer_use.stop_app":
		cb := b.onStopComputerUseApp
		b.mu.Unlock()
		if cb != nil {
			go cb(line.BundleID, line.PID)
		}
		return false
	case "computer_use.stop_all":
		cb := b.onStopAllComputerUse
		b.mu.Unlock()
		if cb != nil {
			go cb()
		}
		return false
	case "drain_enter":
		snapCb := b.onDrainEnterSnapshot
		cb := b.onDrainEnter
		source := b.statusSource
		reason := line.Reason
		reqID := line.ID
		b.mu.Unlock()
		var draining bool
		var activeOps, activeModelInvokes int
		if snapCb != nil {
			draining, activeOps, activeModelInvokes = snapCb(reason)
		} else {
			if cb != nil {
				cb(reason)
			}
			draining = true
			if source != nil {
				activeOps = source.ActiveOperationCount()
				activeModelInvokes = source.ActiveModelInvokeCount()
			}
		}
		if reqID != "" {
			_ = client.writeJSON(desktopDrainAck{
				Type:               "drain_ack",
				ID:                 reqID,
				Draining:           draining,
				ActiveOperations:   activeOps,
				ActiveModelInvokes: activeModelInvokes,
			})
		}
		return false
	case "drain_exit":
		cb := b.onDrainExit
		b.mu.Unlock()
		if cb != nil {
			cb()
		}
		return false
	case "interrupt_for_update":
		cb := b.onInterruptForUpdate
		reason := line.Reason
		b.mu.Unlock()
		if cb != nil {
			go cb(reason)
		}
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
			_ = client.writeJSON(struct {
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
	default:
		b.mu.Unlock()
		return false
	}
}

func (b *desktopBridge) runStatusAndOrphanLoop(ctx context.Context, source desktopStatusSource) {
	defer b.wg.Done()
	ticker := time.NewTicker(b.statusInterval)
	defer ticker.Stop()

	var idleDetachedSince time.Time
	var lastObservedEpoch uint64

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if source == nil {
			continue
		}
		current := buildDesktopStatus(source, b.identity)

		b.mu.Lock()
		client := b.active
		epoch := b.clientEpoch
		closed := b.closed
		b.mu.Unlock()
		if closed {
			return
		}

		if epoch != lastObservedEpoch {
			lastObservedEpoch = epoch
			idleDetachedSince = time.Time{}
		}

		if client != nil {
			idleDetachedSince = time.Time{}
			if err := client.sendStatus(current); err != nil {
				_ = client.conn.Close()
				b.dropClient(client)
			}
			continue
		}

		if current.ActiveOperations > 0 || current.ActiveModelInvokes > 0 {
			idleDetachedSince = time.Time{}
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
		if now.Sub(idleDetachedSince) >= b.orphanTimeout {
			slog.Info("desktop_bridge.orphan_idle_timeout", "idle_for", now.Sub(idleDetachedSince).String())
			b.requestShutdown("desktop_orphan_timeout")
			return
		}
	}
}

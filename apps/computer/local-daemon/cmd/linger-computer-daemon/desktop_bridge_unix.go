//go:build !windows

package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// defaultDesktopOrphanTimeout is how long a socket-managed Daemon stays alive
// without an attached Desktop client while completely idle before exiting.
const defaultDesktopOrphanTimeout = 10 * time.Minute

// desktopBridgeWriteTimeout bounds a single NDJSON line write to a Desktop
// socket client so a stalled client cannot block Daemon status reporting.
const desktopBridgeWriteTimeout = 5 * time.Second

// desktopBridgeProbeTimeout bounds the liveness dial probe used to distinguish
// an active Daemon socket from a stale socket file left after a crash.
const desktopBridgeProbeTimeout = 200 * time.Millisecond

var errDesktopBridgeInUse = errors.New("desktop bridge socket is already served by a live process")

func desktopBridgeSupported() bool {
	return true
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

// desktopBridge serves the local Unix domain socket control plane for a
// detached Desktop-managed Daemon. Desktop shells may detach and reconnect
// across app updates without terminating the Daemon or its running Operations.
type desktopBridge struct {
	socketPath        string
	identity          desktopIdentity
	statusInterval    time.Duration
	orphanTimeout     time.Duration
	permissionTimeout time.Duration
	now               func() time.Time
	verifyPeer        func(net.Conn) error

	mu                     sync.Mutex
	listener               net.Listener
	ownedSocket            bool
	started                bool
	closed                 bool
	loopCancel             context.CancelFunc
	active                 *desktopBridgeClient
	clientEpoch            uint64
	permissions            bool
	preparedShutdownReason string
	pending                map[string]chan desktopLine
	onStopComputerUseApp   func(bundleID string, pid int)
	onStopAllComputerUse   func()
	shutdown               func(reason string)
	shutdownOnce           sync.Once

	wg sync.WaitGroup
}

func newDesktopBridge(opts desktopBridgeOptions) *desktopBridge {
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
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &desktopBridge{
		socketPath:        strings.TrimSpace(opts.SocketPath),
		identity:          opts.Identity,
		statusInterval:    interval,
		orphanTimeout:     orphan,
		permissionTimeout: permTimeout,
		now:               nowFn,
		verifyPeer:        verifyDesktopPeerUID,
		pending:           map[string]chan desktopLine{},
	}
}

func (b *desktopBridge) SetComputerUseHandlers(stopApp func(bundleID string, pid int), stopAll func()) {
	b.mu.Lock()
	b.onStopComputerUseApp = stopApp
	b.onStopAllComputerUse = stopAll
	b.mu.Unlock()
}

// Start validates the socket parent directory, cleans any stale socket, listens
// with 0600 permissions, and starts the accept and status/orphan loops.
func (b *desktopBridge) Start(ctx context.Context, source desktopStatusSource, shutdown func(reason string)) error {
	if b.socketPath == "" {
		return errors.New("desktop bridge socket path is empty")
	}
	socketPath, err := filepath.Abs(b.socketPath)
	if err != nil {
		return err
	}
	parent := filepath.Dir(socketPath)
	if info, statErr := os.Lstat(parent); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("desktop bridge socket parent directory must not be a symlink")
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}
	if err := privatefs.EnsureDir(parent); err != nil {
		return err
	}
	if info, statErr := os.Lstat(socketPath); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeSocket == 0 {
			return errors.New("desktop bridge socket path is occupied by a non-socket")
		}
		probeDialer := &net.Dialer{Timeout: desktopBridgeProbeTimeout}
		if probe, dialErr := probeDialer.DialContext(ctx, "unix", socketPath); dialErr == nil {
			_ = probe.Close()
			return errDesktopBridgeInUse
		}
		if removeErr := os.Remove(socketPath); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return removeErr
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}

	listener, err := (&net.ListenConfig{}).Listen(ctx, "unix", socketPath)
	if err != nil {
		return err
	}
	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return err
	}

	loopCtx, loopCancel := context.WithCancel(ctx)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		loopCancel()
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return errors.New("desktop bridge is already closed")
	}
	b.socketPath = socketPath
	b.listener = listener
	b.ownedSocket = true
	b.started = true
	b.loopCancel = loopCancel
	b.shutdown = shutdown
	b.wg.Add(2)
	b.mu.Unlock()

	go b.acceptLoop(loopCtx, listener, source)
	go b.runStatusAndOrphanLoop(loopCtx, source)
	return nil
}

// Close shuts down the listener, disconnects any active client, fails pending
// permission requests, waits for all bridge goroutines, and unlinks the socket.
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
	b.listener = nil
	b.active = nil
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
	b.wg.Wait()

	if ownedSocket && socketPath != "" {
		if err := os.Remove(socketPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		parent := filepath.Dir(socketPath)
		if strings.HasPrefix(filepath.Base(parent), "lx-db-") {
			_ = os.Remove(parent)
		}
	}
	return nil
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
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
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

		b.mu.Lock()
		if b.closed {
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
		b.permissions = false
		b.failPendingLocked()
		b.wg.Add(1)
		b.mu.Unlock()

		if prev != nil {
			_ = prev.conn.Close()
		}
		go b.serveClient(ctx, client, source)
	}
}

func (b *desktopBridge) serveClient(ctx context.Context, client *desktopBridgeClient, source desktopStatusSource) {
	defer b.wg.Done()
	defer func() {
		_ = client.conn.Close()
		b.dropClient(client)
	}()

	if source != nil {
		if err := client.sendStatus(buildDesktopStatus(source, b.identity)); err != nil {
			return
		}
	}

	lines := bufio.NewScanner(client.conn)
	lines.Buffer(make([]byte, 0, 64*1024), 1024*1024)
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
	if err := lines.Err(); err != nil && !errors.Is(err, net.ErrClosed) && ctx.Err() == nil {
		slog.Warn("desktop_bridge.read_failed", "error", err)
	}
}

func (b *desktopBridge) dropClient(client *desktopBridgeClient) {
	b.mu.Lock()
	if b.active == client {
		b.active = nil
		b.permissions = false
		b.failPendingLocked()
	}
	b.mu.Unlock()
}

func (b *desktopBridge) receive(client *desktopBridgeClient, line desktopLine) (detached bool) {
	b.mu.Lock()
	if b.active != client {
		b.mu.Unlock()
		return false
	}
	switch line.Type {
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

// LingerPermissions sends one permission request to the currently attached
// Desktop client and waits for its answer.
func (b *desktopBridge) LingerPermissions(ctx context.Context, op, permission string) ([]localtools.LingerPermission, error) {
	id := rand.Text()
	reply := make(chan desktopLine, 1)
	b.mu.Lock()
	if b.closed || b.active == nil || !b.permissions {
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
	if err := client.writeJSON(desktopPermissionRequest{Type: "permission.request", ID: id, Op: op, Permission: permission}); err != nil {
		forget()
		_ = client.conn.Close()
		b.dropClient(client)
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

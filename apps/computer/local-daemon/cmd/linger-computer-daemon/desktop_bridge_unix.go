//go:build !windows

package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	desktopBridgeSocketName         = "desktop-bridge.sock"
	desktopBridgeTokenName          = "desktop-bridge.token"
	desktopBridgeMaxSocketPathBytes = 100
	desktopBridgeFallbackDirPrefix  = "lx-db-"
	desktopBridgeHomeDirPrefix      = ".lx-db-"
	desktopBridgeDigestHexLen       = 16
	desktopBridgeTokenBytes         = 32
	desktopBridgeHandshakeTimeout   = 3 * time.Second
	desktopBridgeMaxPendingAuth     = 16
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

type desktopBridgeSocketPathOptions struct {
	UID    *int
	Env    map[string]string
	TmpDir string
}

func desktopBridgeTokenPath(socketPath string) string {
	return filepath.Join(filepath.Dir(filepath.Clean(socketPath)), desktopBridgeTokenName)
}

func isDesktopBridgeFallbackDirName(base string) bool {
	return strings.HasPrefix(base, desktopBridgeFallbackDirPrefix) || strings.HasPrefix(base, desktopBridgeHomeDirPrefix)
}

// desktopBridgeSocketPath computes the private Unix domain socket path for
// Desktop <-> Daemon control. Its priority chain and hashing format match
// Desktop's desktopBridgeSocketPath() exactly:
//  1. <stateDir>/desktop-bridge.sock when within the 100-byte sun_path budget
//  2. $XDG_RUNTIME_DIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700)
//  3. $TMPDIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700; e.g. macOS /var/folders/.../T)
//  4. $HOME/.lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, non-group/world-writable)
//  5. Last-resort sticky/private tmpDir/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock
//     only when the subdirectory either does not exist or is an owned 0700 non-symlink directory.
func desktopBridgeSocketPath(stateDirectory string, opts *desktopBridgeSocketPathOptions) (string, error) {
	absolute, err := filepath.Abs(stateDirectory)
	if err != nil {
		return "", err
	}
	colocated := filepath.Join(absolute, desktopBridgeSocketName)
	if len([]byte(colocated)) <= desktopBridgeMaxSocketPathBytes {
		return colocated, nil
	}

	uid := os.Geteuid()
	if opts != nil && opts.UID != nil {
		uid = *opts.UID
	}
	if uid < 0 {
		return "", errors.New("invalid desktop bridge user ID")
	}
	lookupEnv := os.Getenv
	if opts != nil && opts.Env != nil {
		lookupEnv = func(key string) string { return opts.Env[key] }
	}

	sum := sha256.Sum256([]byte(absolute))
	digest := hex.EncodeToString(sum[:])[:desktopBridgeDigestHexLen]
	uidStr := strconv.Itoa(uid)
	subDir := desktopBridgeFallbackDirPrefix + uidStr + "-" + digest
	homeSubDir := desktopBridgeHomeDirPrefix + uidStr + "-" + digest

	if dir, ok := validatePrivateOwnedBaseDir(lookupEnv("XDG_RUNTIME_DIR"), uid, true); ok {
		cand := filepath.Join(dir, subDir, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes {
			return cand, nil
		}
	}
	if dir, ok := validatePrivateOwnedBaseDir(lookupEnv("TMPDIR"), uid, true); ok {
		cand := filepath.Join(dir, subDir, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes {
			return cand, nil
		}
	}
	if dir, ok := validatePrivateOwnedBaseDir(lookupEnv("HOME"), uid, false); ok {
		cand := filepath.Join(dir, homeSubDir, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes {
			return cand, nil
		}
	}

	tmpRoot := "/tmp"
	if opts != nil && opts.TmpDir != "" {
		tmpRoot = opts.TmpDir
	}
	if cleanTmp, ok := validateSafeFallbackTmpRoot(tmpRoot, uid); ok {
		candParent := filepath.Join(cleanTmp, subDir)
		cand := filepath.Join(candParent, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes && isReusablePrivateSubdir(candParent, uid) {
			return cand, nil
		}
	}
	return "", errors.New("no safe private directory available for desktop bridge socket")
}

func validatePrivateOwnedBaseDir(rawDir string, expectedUID int, requireOwnerOnly bool) (string, bool) {
	if rawDir == "" || strings.ContainsAny(rawDir, "\x00\r\n") || !filepath.IsAbs(rawDir) {
		return "", false
	}
	cleaned := filepath.Clean(rawDir)
	if cleaned == filepath.Dir(cleaned) {
		return "", false
	}
	info, err := os.Lstat(cleaned)
	if err != nil {
		return "", false
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || expectedUID < 0 || uint64(stat.Uid) != uint64(expectedUID) {
		return "", false
	}
	mask := os.FileMode(0o022)
	if requireOwnerOnly {
		mask = 0o077
	}
	if info.Mode().Perm()&mask != 0 {
		return "", false
	}
	return cleaned, true
}

func validateSafeFallbackTmpRoot(rawTmp string, expectedUID int) (string, bool) {
	if rawTmp == "" || strings.ContainsAny(rawTmp, "\x00\r\n") || !filepath.IsAbs(rawTmp) {
		return "", false
	}
	cleaned := filepath.Clean(rawTmp)
	if cleaned == filepath.Dir(cleaned) {
		return "", false
	}
	info, err := os.Stat(cleaned)
	if err != nil || !info.IsDir() {
		return "", false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", false
	}
	ownerPrivate := expectedUID >= 0 && uint64(stat.Uid) == uint64(expectedUID) && info.Mode().Perm()&0o077 == 0
	stickyDir := info.Mode()&os.ModeSticky != 0
	if !ownerPrivate && !stickyDir {
		return "", false
	}
	return cleaned, true
}

func isReusablePrivateSubdir(dir string, expectedUID int) bool {
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || expectedUID < 0 || uint64(stat.Uid) != uint64(expectedUID) {
		return false
	}
	return info.Mode().Perm()&0o077 == 0
}

func removeOwnedRegularFile(filePath string) {
	if filePath == "" {
		return
	}
	info, err := os.Lstat(filePath)
	if err != nil {
		return
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	expectedUID := os.Geteuid()
	if !ok || expectedUID < 0 || uint64(stat.Uid) != uint64(expectedUID) {
		return
	}
	_ = os.Remove(filePath)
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
	tokenPath         string
	identity          desktopIdentity
	statusInterval    time.Duration
	orphanTimeout     time.Duration
	permissionTimeout time.Duration
	handshakeTimeout  time.Duration
	now               func() time.Time
	verifyPeer        func(net.Conn) error
	authSem           chan struct{}

	mu                     sync.Mutex
	listener               net.Listener
	ownedSocket            bool
	authToken              string
	started                bool
	closed                 bool
	loopCancel             context.CancelFunc
	active                 *desktopBridgeClient
	handshaking            map[net.Conn]struct{}
	clientEpoch            uint64
	permissions            bool
	preparedShutdownReason string
	pending                map[string]chan desktopLine
	onStopComputerUseApp   func(bundleID string, pid int)
	onStopAllComputerUse   func()
	onDrainEnter           func(reason string)
	onDrainEnterSnapshot   func(reason string) (bool, int, int)
	onDrainExit            func()
	onInterruptForUpdate   func(reason string)
	statusSource           desktopStatusSource
	shutdown               func(reason string)
	shutdownOnce           sync.Once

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
		verifyPeer:        verifyDesktopPeerUID,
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

// Start validates the socket parent directory, cleans any stale socket, listens
// with 0600 permissions, writes a high-entropy 0600 handshake token file, and
// starts the accept and status/orphan loops.
func (b *desktopBridge) Start(ctx context.Context, source desktopStatusSource, shutdown func(reason string)) error {
	if b.socketPath == "" {
		return errors.New("desktop bridge socket path is empty")
	}
	socketPath, err := filepath.Abs(b.socketPath)
	if err != nil {
		return err
	}
	tokenPath := b.tokenPath
	if tokenPath == "" {
		tokenPath = desktopBridgeTokenPath(socketPath)
	} else {
		tokenPath, err = filepath.Abs(tokenPath)
		if err != nil {
			return err
		}
	}

	expectedUID := os.Geteuid()
	if expectedUID < 0 {
		return errors.New("invalid desktop bridge effective UID")
	}
	parent := filepath.Dir(socketPath)
	if err := ensureOwnedPrivateDir(parent, expectedUID); err != nil {
		return err
	}
	tokenParent := filepath.Dir(tokenPath)
	if tokenParent != parent {
		if err := ensureOwnedPrivateDir(tokenParent, expectedUID); err != nil {
			return err
		}
	}

	if info, statErr := os.Lstat(socketPath); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeSocket == 0 {
			return errors.New("desktop bridge socket path is occupied by a non-socket")
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || uint64(stat.Uid) != uint64(expectedUID) {
			return errors.New("desktop bridge socket path is not owned by the current user")
		}
		probeDialer := &net.Dialer{Timeout: desktopBridgeProbeTimeout}
		if probe, dialErr := probeDialer.DialContext(ctx, "unix", socketPath); dialErr == nil {
			_ = probe.Close()
			return errDesktopBridgeInUse
		}
		if removeErr := os.Remove(socketPath); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return removeErr
		}
		removeOwnedRegularFile(tokenPath)
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}

	var tokenRaw [desktopBridgeTokenBytes]byte
	if _, err := rand.Read(tokenRaw[:]); err != nil {
		return fmt.Errorf("generate desktop bridge auth token: %w", err)
	}
	authToken := hex.EncodeToString(tokenRaw[:])

	listener, err := (&net.ListenConfig{}).Listen(ctx, "unix", socketPath)
	if err != nil {
		return err
	}
	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return err
	}
	if err := privatefs.WriteFile(tokenPath, []byte(authToken+"\n"), false); err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return fmt.Errorf("write desktop bridge auth token: %w", err)
	}

	loopCtx, loopCancel := context.WithCancel(ctx)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		loopCancel()
		_ = listener.Close()
		_ = os.Remove(socketPath)
		removeOwnedRegularFile(tokenPath)
		return errors.New("desktop bridge is already closed")
	}
	b.socketPath = socketPath
	b.tokenPath = tokenPath
	b.authToken = authToken
	b.listener = listener
	b.ownedSocket = true
	b.started = true
	b.loopCancel = loopCancel
	b.statusSource = source
	b.shutdown = shutdown
	b.wg.Add(2)
	b.mu.Unlock()

	go b.acceptLoop(loopCtx, listener, source)
	go b.runStatusAndOrphanLoop(loopCtx, source)
	return nil
}

func ensureOwnedPrivateDir(dir string, expectedUID int) error {
	if info, statErr := os.Lstat(dir); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("desktop bridge socket parent directory must not be a symlink")
		}
		if !info.IsDir() {
			return errors.New("desktop bridge socket parent path is not a directory")
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || uint64(stat.Uid) != uint64(expectedUID) {
			return errors.New("desktop bridge socket parent directory is not owned by the current user")
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}
	if err := privatefs.EnsureDir(dir); err != nil {
		return err
	}
	return privatefs.CheckPath(dir, "directory", true)
}

// Close shuts down the listener, disconnects any active or handshaking clients,
// fails pending permission requests, waits for all bridge goroutines, and
// unlinks the socket and token files.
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
		removeOwnedRegularFile(tokenPath)
		if socketPath != "" {
			if err := os.Remove(socketPath); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			parent := filepath.Dir(socketPath)
			if isDesktopBridgeFallbackDirName(filepath.Base(parent)) {
				_ = os.Remove(parent)
			}
		}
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
		if err := lines.Err(); err != nil && !errors.Is(err, net.ErrClosed) {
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
	if err := lines.Err(); err != nil && !errors.Is(err, net.ErrClosed) && ctx.Err() == nil {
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

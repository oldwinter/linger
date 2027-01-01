//go:build !windows

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const helperRunRealDaemonEnv = "LINGER_TEST_HELPER_RUN_REAL_DAEMON"

// TestHelperRunRealDaemon runs the real daemon run() entrypoint in an isolated
// process group when invoked as a test subprocess.
func TestHelperRunRealDaemon(t *testing.T) {
	if os.Getenv(helperRunRealDaemonEnv) != "1" {
		return
	}
	configPath := os.Getenv("LINGER_TEST_CONFIG_PATH")
	socketPath := os.Getenv("LINGER_TEST_SOCKET_PATH")
	if configPath == "" || socketPath == "" {
		t.Fatalf("missing helper config/socket env")
	}
	if err := run([]string{
		"--config", configPath,
		"--gateway-only",
		"--standalone-gateway",
		"--desktop-socket", socketPath,
	}); err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("daemon run returned error: %v", err)
	}
}

// TestRealDaemonBinaryRotationReleasesLeaseBeforeBridgeCloses proves that on
// desktop_binary_rotation shutdown, the real daemon does not close the desktop
// bridge client connection or remove desktop-bridge.sock until after subsystem
// teardown and instanceLease.Release() have completed.
func TestRealDaemonBinaryRotationReleasesLeaseBeforeBridgeCloses(t *testing.T) {
	if !desktopBridgeSupported() {
		t.Skip("desktop bridge not supported on this platform")
	}

	root := shortTempSocketDir(t)
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatalf("chmod temp dir: %v", err)
	}
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatalf("mkdir stateDir: %v", err)
	}
	configPath := filepath.Join(root, "standalone-config.json")
	socketPath := filepath.Join(stateDir, desktopBridgeSocketName)

	payload, err := json.Marshal(map[string]any{
		"runner_id":               "standalone-gateway",
		"display_name":            "Rotation Test Daemon",
		"standalone_gateway_only": true,
		"state_directory":         stateDir,
		"desktop":                 map[string]any{},
	})
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	if err := os.WriteFile(configPath, payload, 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}

	emptyBin := filepath.Join(root, "empty-bin")
	if err := os.MkdirAll(emptyBin, 0o700); err != nil {
		t.Fatalf("mkdir empty-bin: %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestHelperRunRealDaemon$")
	cmd.Dir = root
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Env = []string{
		"PATH=" + emptyBin,
		helperRunRealDaemonEnv + "=1",
		"LINGER_TEST_CONFIG_PATH=" + configPath,
		"LINGER_TEST_SOCKET_PATH=" + socketPath,
		"LINGER_HOME=" + root,
		"HOME=" + root,
		"XDG_CONFIG_HOME=" + filepath.Join(root, "xdg-config"),
		"XDG_STATE_HOME=" + filepath.Join(root, "xdg-state"),
		"XDG_CACHE_HOME=" + filepath.Join(root, "xdg-cache"),
		"TMPDIR=" + root,
		"GORACE=atexit_sleep_ms=0",
	}
	var outputBuf bytes.Buffer
	cmd.Stdout = &outputBuf
	cmd.Stderr = &outputBuf
	waitErrCh := make(chan error, 1)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper daemon: %v", err)
	}
	go func() {
		waitErrCh <- cmd.Wait()
	}()
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		select {
		case <-waitErrCh:
		case <-time.After(2 * time.Second):
		}
	})

	// Wait for the real daemon to bind desktop-bridge.sock and write desktop-bridge.token.
	tokenPath := desktopBridgeTokenPath(socketPath)
	deadline := time.Now().Add(25 * time.Second)
	for {
		_, sockErr := os.Lstat(socketPath)
		_, tokErr := os.Lstat(tokenPath)
		if sockErr == nil && tokErr == nil {
			break
		}
		select {
		case waitErr := <-waitErrCh:
			t.Fatalf("helper daemon exited before binding bridge: %v\noutput:\n%s", waitErr, outputBuf.String())
		default:
		}
		if time.Now().After(deadline) {
			if cmd.Process != nil {
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			}
			<-waitErrCh
			t.Fatalf("timed out waiting for desktop bridge artifacts (sock=%v tok=%v)\noutput:\n%s", sockErr, tokErr, outputBuf.String())
		}
		time.Sleep(20 * time.Millisecond)
	}

	client := dialBridgeClient(t, socketPath)
	status := client.nextStatus(t, 5*time.Second)
	if status.PID != cmd.Process.Pid {
		t.Fatalf("bridge status pid = %d, want helper pid %d", status.PID, cmd.Process.Pid)
	}

	// Confirm the instance lock is currently held by the running daemon.
	leaseLockPath := filepath.Join(stateDir, "daemon-instance.lock")
	if lockFile, acquired, lockErr := privatefs.AcquireLock(leaseLockPath); lockErr != nil {
		t.Fatalf("probe active lease lock: %v", lockErr)
	} else if acquired {
		privatefs.ReleaseLock(lockFile)
		t.Fatal("expected daemon-instance.lock to be held while daemon is running")
	}

	// Request desktop_binary_rotation shutdown over the bridge.
	client.send(t, `{"type":"shutdown","reason":"desktop_binary_rotation"}`)

	// Wait for the bridge connection to observe EOF.
	_ = client.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	for client.scanner.Scan() {
		// Drain any final status frames until EOF.
	}

	// THE INSTANT the bridge closes:
	// 1. instanceLease MUST ALREADY be released (single non-blocking attempt, 0 retries).
	lockFile, acquired, lockErr := privatefs.AcquireLock(leaseLockPath)
	if lockErr != nil {
		t.Fatalf("AcquireLock immediately after bridge EOF: %v", lockErr)
	}
	if !acquired {
		t.Fatal("instanceLease is STILL HELD after desktop bridge closed during desktop_binary_rotation")
	}
	privatefs.ReleaseLock(lockFile)

	// 2. desktop-bridge.sock, desktop-bridge.token, and owner.json MUST ALREADY be removed
	// before EOF was signaled so a fresh daemon never races with stale cleanup.
	if _, err := os.Lstat(socketPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("desktop-bridge.sock still exists on bridge EOF: %v", err)
	}
	if _, err := os.Lstat(tokenPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("desktop-bridge.token still exists on bridge EOF: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(stateDir, "daemon.lock", "owner.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("daemon.lock/owner.json still exists on bridge EOF: %v", err)
	}

	select {
	case waitErr := <-waitErrCh:
		if waitErr != nil {
			t.Fatalf("helper daemon exited with error: %v\noutput:\n%s", waitErr, outputBuf.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for helper daemon process exit")
	}
}

// TestDesktopBridgeQuiesceKeepsBarrierUntilClose verifies the two-phase
// Quiesce() -> subsystem teardown -> lease release -> Close() protocol:
// Quiesce stops status reporting, fails pending permissions, and rejects new
// clients while preserving desktop-bridge.sock/token and the active connection
// until Close() runs after lease release.
func TestDesktopBridgeQuiesceKeepsBarrierUntilClose(t *testing.T) {
	dir := shortTempSocketDir(t)
	stateDir := filepath.Join(dir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatalf("mkdir stateDir: %v", err)
	}
	socketPath := filepath.Join(stateDir, desktopBridgeSocketName)
	tokenPath := desktopBridgeTokenPath(socketPath)
	leaseLockPath := filepath.Join(stateDir, "daemon-instance.lock")

	leaseFile, acquired, err := privatefs.AcquireLock(leaseLockPath)
	if err != nil || !acquired {
		t.Fatalf("acquire initial lease lock: acquired=%v err=%v", acquired, err)
	}
	defer func() {
		if leaseFile != nil {
			privatefs.ReleaseLock(leaseFile)
		}
	}()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	var rpcAfterQuiesce atomic.Int32
	source := &fakeStatusSource{state: "connected", active: 0}
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:        socketPath,
		StatusInterval:    10 * time.Millisecond,
		OrphanTimeout:     time.Minute,
		PermissionTimeout: 5 * time.Second,
	})
	bridge.SetComputerUseHandlers(nil, func() {
		rpcAfterQuiesce.Add(1)
	})
	if err := bridge.Start(ctx, source, func(string) { cancel() }); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	client := dialBridgeClient(t, socketPath, desktopPermissionsFeature)
	_ = client.nextStatus(t, 2*time.Second)

	// Start a pending permission request so Quiesce must unblock it cleanly.
	permErrCh := make(chan error, 1)
	go func() {
		_, permErr := bridge.LingerPermissions(t.Context(), "status", "")
		permErrCh <- permErr
	}()
	for {
		msg := client.nextJSON(t, 2*time.Second)
		if msg["type"] == "permission.request" {
			break
		}
	}

	// Cancel daemon ctx and run Phase 1 Quiesce (as main.go does before subsystem teardown).
	cancel()
	bridge.Quiesce()
	// Idempotent second Quiesce is a safe no-op.
	bridge.Quiesce()

	select {
	case permErr := <-permErrCh:
		if !errors.Is(permErr, localtools.ErrLingerBridgeUnavailable) {
			t.Fatalf("pending permission err after Quiesce = %v, want ErrLingerBridgeUnavailable", permErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending permission did not unblock on Quiesce")
	}

	// Transport artifacts and active client connection remain intact during subsystem teardown.
	if _, err := os.Lstat(socketPath); err != nil {
		t.Fatalf("socket removed prematurely during Quiesce: %v", err)
	}
	if _, err := os.Lstat(tokenPath); err != nil {
		t.Fatalf("token removed prematurely during Quiesce: %v", err)
	}

	// Sending a subsystem RPC after Quiesce must be ignored without closing the active barrier.
	client.send(t, `{"type":"computer_use.stop_all"}`)
	time.Sleep(40 * time.Millisecond)
	if got := rpcAfterQuiesce.Load(); got != 0 {
		t.Fatalf("subsystem RPC fired after Quiesce: count=%d", got)
	}

	// A new incoming peer dialing during Quiesce is closed without removing the socket.
	probeConn, dialErr := (&net.Dialer{Timeout: time.Second}).DialContext(t.Context(), "unix", socketPath)
	if dialErr != nil {
		t.Fatalf("dial during Quiesce should see live listener, got: %v", dialErr)
	}
	_ = probeConn.SetReadDeadline(time.Now().Add(time.Second))
	buf := make([]byte, 1)
	if _, readErr := probeConn.Read(buf); readErr == nil {
		t.Fatal("expected rejected probe connection during Quiesce to close immediately")
	}
	_ = probeConn.Close()
	if _, err := os.Lstat(socketPath); err != nil {
		t.Fatalf("socket missing after rejected probe during Quiesce: %v", err)
	}

	// Active client must NOT have observed EOF yet while lease is still held.
	_ = client.conn.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if client.scanner.Scan() {
		t.Fatalf("unexpected frame after Quiesce: %q", client.scanner.Text())
	}
	if !isDesktopBridgeWriteTimeout(client.scanner.Err()) {
		t.Fatalf("expected active connection to remain open (timeout) before Close, got err=%v", client.scanner.Err())
	}

	// Phase 2: CleanupTransportFiles while lease is STILL held (keeps active
	// connection open), then release lease, then CloseConnections (zero disk touches).
	if err := bridge.CleanupTransportFiles(); err != nil {
		t.Fatalf("bridge.CleanupTransportFiles: %v", err)
	}
	if _, err := os.Lstat(socketPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket still exists after CleanupTransportFiles: %v", err)
	}
	if _, err := os.Lstat(tokenPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("token still exists after CleanupTransportFiles: %v", err)
	}

	// Active client STILL has not observed EOF until after lease release.
	_ = client.conn.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if client.scanner.Scan() {
		t.Fatalf("unexpected frame after CleanupTransportFiles: %q", client.scanner.Text())
	}
	if !isDesktopBridgeWriteTimeout(client.scanner.Err()) {
		t.Fatalf("expected active connection open before CloseConnections, got err=%v", client.scanner.Err())
	}

	privatefs.ReleaseLock(leaseFile)
	leaseFile = nil
	if err := bridge.CloseConnections(); err != nil {
		t.Fatalf("bridge.CloseConnections: %v", err)
	}

	// Client observes EOF and fresh lease acquisition succeeds immediately.
	_ = client.conn.SetReadDeadline(time.Now().Add(time.Second))
	if client.scanner.Scan() {
		t.Fatalf("expected EOF after CloseConnections, got %q", client.scanner.Text())
	}
	freshLock, freshAcquired, freshErr := privatefs.AcquireLock(leaseLockPath)
	if freshErr != nil || !freshAcquired {
		t.Fatalf("fresh AcquireLock after CloseConnections failed: acquired=%v err=%v", freshAcquired, freshErr)
	}
	privatefs.ReleaseLock(freshLock)
}

// TestDesktopBridgePostLeaseReleaseDoesNotDeleteSuccessorFiles proves that even
// if an old daemon pauses between instanceLease.Release and final
// CloseConnections while a successor daemon acquires the fresh lease and writes
// brand-new desktop-bridge.sock and desktop-bridge.token files, resuming the old
// daemon leaves both successor files completely intact.
func TestDesktopBridgePostLeaseReleaseDoesNotDeleteSuccessorFiles(t *testing.T) {
	dir := shortTempSocketDir(t)
	stateDir := filepath.Join(dir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatalf("mkdir stateDir: %v", err)
	}
	socketPath := filepath.Join(stateDir, desktopBridgeSocketName)
	tokenPath := desktopBridgeTokenPath(socketPath)
	leaseLockPath := filepath.Join(stateDir, "daemon-instance.lock")

	oldLease, acquired, err := privatefs.AcquireLock(leaseLockPath)
	if err != nil || !acquired {
		t.Fatalf("acquire old lease: acquired=%v err=%v", acquired, err)
	}
	defer func() {
		if oldLease != nil {
			privatefs.ReleaseLock(oldLease)
		}
	}()

	oldCtx, oldCancel := context.WithCancel(t.Context())
	defer oldCancel()
	oldBridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 10 * time.Millisecond,
		OrphanTimeout:  time.Minute,
	})
	if err := oldBridge.Start(oldCtx, &fakeStatusSource{state: "connected"}, func(string) { oldCancel() }); err != nil {
		t.Fatalf("oldBridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = oldBridge.Close() })

	oldClient := dialBridgeClient(t, socketPath)
	_ = oldClient.nextStatus(t, 2*time.Second)

	// Steps 1-4 on old daemon: Quiesce -> CleanupTransportFiles (under lease) -> ReleaseLease.
	oldCancel()
	oldBridge.Quiesce()
	if err := oldBridge.CleanupTransportFiles(); err != nil {
		t.Fatalf("oldBridge.CleanupTransportFiles: %v", err)
	}
	privatefs.ReleaseLock(oldLease)
	oldLease = nil

	// Pause old daemon right here (BEFORE Step 5 CloseConnections) and start a
	// successor daemon under a fresh lock creating brand-new socket & token files.
	newLease, newAcquired, newLockErr := privatefs.AcquireLock(leaseLockPath)
	if newLockErr != nil || !newAcquired {
		t.Fatalf("successor AcquireLock failed: acquired=%v err=%v", newAcquired, newLockErr)
	}
	defer privatefs.ReleaseLock(newLease)

	newCtx, newCancel := context.WithCancel(t.Context())
	defer newCancel()
	newBridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 10 * time.Millisecond,
		OrphanTimeout:  time.Minute,
	})
	if err := newBridge.Start(newCtx, &fakeStatusSource{state: "connected"}, func(string) { newCancel() }); err != nil {
		t.Fatalf("newBridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = newBridge.Close() })

	successorSockInfo, err := os.Lstat(socketPath)
	if err != nil {
		t.Fatalf("stat successor socket: %v", err)
	}
	successorTokenInfo, err := os.Lstat(tokenPath)
	if err != nil {
		t.Fatalf("stat successor token: %v", err)
	}
	successorTokenBytes, err := os.ReadFile(tokenPath)
	if err != nil {
		t.Fatalf("read successor token: %v", err)
	}

	newClient := dialBridgeClient(t, socketPath)
	_ = newClient.nextStatus(t, 2*time.Second)

	// Resume old daemon: Step 5 CloseConnections (and redundant Close) MUST close
	// oldClient without touching the successor's socket or token on disk.
	if err := oldBridge.CloseConnections(); err != nil {
		t.Fatalf("oldBridge.CloseConnections: %v", err)
	}
	if err := oldBridge.Close(); err != nil {
		t.Fatalf("oldBridge.Close after CloseConnections: %v", err)
	}

	_ = oldClient.conn.SetReadDeadline(time.Now().Add(time.Second))
	if oldClient.scanner.Scan() {
		t.Fatalf("expected oldClient EOF after CloseConnections, got %q", oldClient.scanner.Text())
	}

	afterSockInfo, err := os.Lstat(socketPath)
	if err != nil {
		t.Fatalf("oldBridge deleted successor socket: %v", err)
	}
	if !os.SameFile(successorSockInfo, afterSockInfo) {
		t.Fatal("successor socket inode changed after oldBridge CloseConnections")
	}
	afterTokenInfo, err := os.Lstat(tokenPath)
	if err != nil {
		t.Fatalf("oldBridge deleted successor token: %v", err)
	}
	if !os.SameFile(successorTokenInfo, afterTokenInfo) {
		t.Fatal("successor token inode changed after oldBridge CloseConnections")
	}
	afterTokenBytes, err := os.ReadFile(tokenPath)
	if err != nil || !bytes.Equal(successorTokenBytes, afterTokenBytes) {
		t.Fatalf("successor token altered after oldBridge CloseConnections: err=%v", err)
	}

	// Verify a fresh client can still dial and authenticate to the live successor.
	verifyClient := dialBridgeClient(t, socketPath)
	_ = verifyClient.nextStatus(t, 2*time.Second)
}

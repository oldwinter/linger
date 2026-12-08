//go:build !windows

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

type bridgeTestClient struct {
	conn    net.Conn
	scanner *bufio.Scanner
}

func dialBridgeClient(t *testing.T, socketPath string) *bridgeTestClient {
	t.Helper()
	conn, err := (&net.Dialer{Timeout: 2 * time.Second}).DialContext(t.Context(), "unix", socketPath)
	if err != nil {
		t.Fatalf("dial desktop bridge %s: %v", socketPath, err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	return &bridgeTestClient{conn: conn, scanner: scanner}
}

func (c *bridgeTestClient) send(t *testing.T, line string) {
	t.Helper()
	if _, err := c.conn.Write([]byte(line + "\n")); err != nil {
		t.Fatalf("write bridge line: %v", err)
	}
}

func (c *bridgeTestClient) nextJSON(t *testing.T, timeout time.Duration) map[string]any {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(timeout))
	defer func() { _ = c.conn.SetReadDeadline(time.Time{}) }()
	if !c.scanner.Scan() {
		t.Fatalf("expected bridge line, scanner stopped: %v", c.scanner.Err())
	}
	var payload map[string]any
	if err := json.Unmarshal(c.scanner.Bytes(), &payload); err != nil {
		t.Fatalf("invalid JSON %q: %v", c.scanner.Text(), err)
	}
	return payload
}

func (c *bridgeTestClient) nextStatus(t *testing.T, timeout time.Duration) desktopStatus {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(timeout))
	defer func() { _ = c.conn.SetReadDeadline(time.Time{}) }()
	for c.scanner.Scan() {
		var status desktopStatus
		if err := json.Unmarshal(c.scanner.Bytes(), &status); err != nil {
			t.Fatalf("invalid status JSON %q: %v", c.scanner.Text(), err)
		}
		if status.Type == "status" {
			return status
		}
	}
	t.Fatalf("status stream ended before status line: %v", c.scanner.Err())
	return desktopStatus{}
}

func shortTempSocketDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "lxdb-*")
	if err != nil {
		t.Fatalf("mkdir temp socket dir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestDesktopBridgeDetachReconnectPermissionsAndShutdown(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected", active: 1}
	identity := desktopIdentity{
		PID:            4242,
		ExecutablePath: "/opt/linger/linger-computer-daemon",
		BinarySHA256:   "abc123",
		AppVersion:     "0.3.7",
		DaemonVersion:  "0.3.7",
		ComputerID:     "comp-1",
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	shutdownReasons := make(chan string, 1)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:        socketPath,
		Identity:          identity,
		StatusInterval:    10 * time.Millisecond,
		OrphanTimeout:     80 * time.Millisecond,
		PermissionTimeout: 2 * time.Second,
	})
	if err := bridge.Start(ctx, source, func(reason string) {
		shutdownReasons <- reason
		cancel()
	}); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	// Socket file and parent directory permissions must be owner-only.
	parentInfo, err := os.Lstat(filepath.Dir(socketPath))
	if err != nil {
		t.Fatalf("lstat parent: %v", err)
	}
	if parentInfo.Mode().Perm() != 0o700 {
		t.Fatalf("parent mode = %o, want 0700", parentInfo.Mode().Perm())
	}
	sockInfo, err := os.Lstat(socketPath)
	if err != nil {
		t.Fatalf("lstat socket: %v", err)
	}
	if sockInfo.Mode()&os.ModeSocket == 0 || sockInfo.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode = %v (%o), want socket 0600", sockInfo.Mode(), sockInfo.Mode().Perm())
	}

	// Client 1 connects and immediately receives status with identity fields.
	client1 := dialBridgeClient(t, socketPath)
	first := client1.nextStatus(t, 2*time.Second)
	if first.GatewayState != "connected" || first.ActiveOperations != 1 {
		t.Fatalf("first status = %+v", first)
	}
	if first.PID != 4242 || first.AppVersion != "0.3.7" || first.BinarySHA256 != "abc123" || first.ComputerID != "comp-1" {
		t.Fatalf("identity fields = %+v", first)
	}

	// Client 1 sends detach and disconnects while an operation is active.
	client1.send(t, `{"type":"detach"}`)
	_ = client1.conn.Close()

	// Wait longer than orphan timeout: active_operations == 1 keeps Daemon alive!
	select {
	case reason := <-shutdownReasons:
		t.Fatalf("daemon shut down while operation was active (reason=%q)", reason)
	case <-time.After(160 * time.Millisecond):
	}

	// Permissions are cleanly unavailable while no Desktop client is attached.
	if _, err := bridge.LingerPermissions(t.Context(), "status", ""); !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
		t.Fatalf("LingerPermissions while detached = %v, want ErrLingerBridgeUnavailable", err)
	}

	// Client 2 reconnects, announces permissions.v1, receives status and handles permission RPC + Computer Use stop.
	stoppedAll := make(chan struct{}, 1)
	bridge.SetComputerUseHandlers(nil, func() { stoppedAll <- struct{}{} })

	client2 := dialBridgeClient(t, socketPath)
	reconnected := client2.nextStatus(t, 2*time.Second)
	if reconnected.ActiveOperations != 1 || reconnected.PID != 4242 {
		t.Fatalf("reconnected status = %+v", reconnected)
	}
	client2.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	time.Sleep(25 * time.Millisecond)

	type permResult struct {
		perms []localtools.LingerPermission
		err   error
	}
	permCh := make(chan permResult, 1)
	go func() {
		perms, err := bridge.LingerPermissions(t.Context(), "status", "")
		permCh <- permResult{perms: perms, err: err}
	}()

	var req map[string]any
	for {
		msg := client2.nextJSON(t, 2*time.Second)
		if msg["type"] == "permission.request" {
			req = msg
			break
		}
	}
	client2.send(t, `{"type":"permission.response","id":"`+req["id"].(string)+`","ok":true,"permissions":[{"id":"accessibility","state":"granted","relaunch_required":false}]}`)
	res := <-permCh
	if res.err != nil || len(res.perms) != 1 || res.perms[0].State != "granted" {
		t.Fatalf("permission round-trip = %+v", res)
	}

	client2.send(t, `{"type":"computer_use.stop_all"}`)
	select {
	case <-stoppedAll:
	case <-time.After(2 * time.Second):
		t.Fatal("computer_use.stop_all callback was not invoked")
	}

	// Explicit shutdown triggers shutdown callback with structured reason and removes socket on Close.
	client2.send(t, `{"type":"shutdown","reason":"desktop_quit_stop_tasks"}`)
	select {
	case reason := <-shutdownReasons:
		if reason != "desktop_quit_stop_tasks" {
			t.Fatalf("shutdown reason = %q, want desktop_quit_stop_tasks", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown callback did not fire")
	}
	if err := bridge.Close(); err != nil {
		t.Fatalf("bridge.Close: %v", err)
	}
	if _, err := os.Lstat(socketPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket still exists after Close: %v", err)
	}
}

func TestDesktopBridgeOrphanTimeoutExitsOnlyWhenIdleAndDetached(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected", active: 0, modelInvokes: 1}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	shutdownReasons := make(chan string, 1)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 10 * time.Millisecond,
		OrphanTimeout:  60 * time.Millisecond,
	})
	if err := bridge.Start(ctx, source, func(reason string) {
		shutdownReasons <- reason
		cancel()
	}); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	// Active model invoke prevents orphan timeout even with no client connected.
	select {
	case reason := <-shutdownReasons:
		t.Fatalf("daemon exited while model invoke active: %q", reason)
	case <-time.After(140 * time.Millisecond):
	}

	// Once both operations and model invokes reach 0 while detached, orphan timeout fires.
	source.setModelInvokes(0)
	select {
	case reason := <-shutdownReasons:
		if reason != "desktop_orphan_timeout" {
			t.Fatalf("reason = %q, want desktop_orphan_timeout", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("daemon did not exit after idle orphan timeout")
	}
}

func TestDesktopBridgeReplacesExistingClientAndResetsPendingPermissions(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected"}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:        socketPath,
		StatusInterval:    10 * time.Millisecond,
		OrphanTimeout:     time.Minute,
		PermissionTimeout: 5 * time.Second,
	})
	if err := bridge.Start(ctx, source, func(string) { cancel() }); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	client1 := dialBridgeClient(t, socketPath)
	_ = client1.nextStatus(t, 2*time.Second)
	client1.send(t, `{"type":"hello","features":["permissions.v1"]}`)
	time.Sleep(25 * time.Millisecond)

	permErrCh := make(chan error, 1)
	go func() {
		_, err := bridge.LingerPermissions(t.Context(), "prompt", "screen_recording")
		permErrCh <- err
	}()
	for {
		msg := client1.nextJSON(t, 2*time.Second)
		if msg["type"] == "permission.request" {
			break
		}
	}

	// A second client connects and replaces client1; pending permission must unblock cleanly.
	client2 := dialBridgeClient(t, socketPath)
	_ = client2.nextStatus(t, 2*time.Second)

	select {
	case err := <-permErrCh:
		if !errors.Is(err, localtools.ErrLingerBridgeUnavailable) {
			t.Fatalf("replaced pending permission err = %v, want ErrLingerBridgeUnavailable", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending permission did not unblock when client was replaced")
	}

	// client1's socket should now be closed.
	_ = client1.conn.SetReadDeadline(time.Now().Add(time.Second))
	if client1.scanner.Scan() {
		t.Fatalf("expected replaced client1 to observe EOF, got %q", client1.scanner.Text())
	}
}

func TestDesktopBridgeSecurityChecksAndStaleSocketCleanup(t *testing.T) {
	t.Run("rejects symlink parent directory", func(t *testing.T) {
		dir := shortTempSocketDir(t)
		realDir := filepath.Join(dir, "real")
		if err := os.Mkdir(realDir, 0o700); err != nil {
			t.Fatal(err)
		}
		linkDir := filepath.Join(dir, "link")
		if err := os.Symlink(realDir, linkDir); err != nil {
			t.Fatal(err)
		}
		bridge := newDesktopBridge(desktopBridgeOptions{
			SocketPath: filepath.Join(linkDir, "desktop-bridge.sock"),
		})
		if err := bridge.Start(t.Context(), &fakeStatusSource{}, func(string) {}); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected symlink parent error, got %v", err)
		}
	})

	t.Run("cleans stale socket and refuses live socket", func(t *testing.T) {
		dir := shortTempSocketDir(t)
		socketPath := filepath.Join(dir, "desktop-bridge.sock")

		// Create a stale socket file by binding and removing the listener fd without unlinking.
		ln, err := net.Listen("unix", socketPath)
		if err != nil {
			t.Fatal(err)
		}
		ln.(*net.UnixListener).SetUnlinkOnClose(false)
		_ = ln.Close()

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		bridge1 := newDesktopBridge(desktopBridgeOptions{
			SocketPath:     socketPath,
			StatusInterval: 20 * time.Millisecond,
			OrphanTimeout:  time.Minute,
		})
		if err := bridge1.Start(ctx, &fakeStatusSource{state: "connected"}, func(string) {}); err != nil {
			t.Fatalf("bridge1.Start failed to clean stale socket: %v", err)
		}
		defer func() { _ = bridge1.Close() }()

		// A second bridge on the same live socket must fail without unlinking bridge1's socket.
		bridge2 := newDesktopBridge(desktopBridgeOptions{SocketPath: socketPath})
		if err := bridge2.Start(ctx, &fakeStatusSource{}, func(string) {}); !errors.Is(err, errDesktopBridgeInUse) {
			t.Fatalf("bridge2.Start = %v, want errDesktopBridgeInUse", err)
		}
		_ = bridge2.Close()
		if _, err := os.Lstat(socketPath); err != nil {
			t.Fatalf("bridge2.Close unlinked bridge1's live socket: %v", err)
		}
	})

	t.Run("rejects unauthorized peer without disturbing active client", func(t *testing.T) {
		dir := shortTempSocketDir(t)
		socketPath := filepath.Join(dir, "desktop-bridge.sock")

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var mu sync.Mutex
		rejectNext := false
		bridge := newDesktopBridge(desktopBridgeOptions{
			SocketPath:     socketPath,
			StatusInterval: 10 * time.Millisecond,
			OrphanTimeout:  time.Minute,
		})
		bridge.verifyPeer = func(conn net.Conn) error {
			if err := verifyDesktopPeerUID(conn); err != nil {
				return err
			}
			mu.Lock()
			defer mu.Unlock()
			if rejectNext {
				return errors.New("peer UID mismatch")
			}
			return nil
		}
		source := &fakeStatusSource{state: "connecting"}
		if err := bridge.Start(ctx, source, func(string) {}); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = bridge.Close() }()

		client1 := dialBridgeClient(t, socketPath)
		_ = client1.nextStatus(t, 2*time.Second)

		mu.Lock()
		rejectNext = true
		mu.Unlock()

		rejected := dialBridgeClient(t, socketPath)
		_ = rejected.conn.SetReadDeadline(time.Now().Add(time.Second))
		if rejected.scanner.Scan() {
			t.Fatalf("rejected peer unexpectedly received data: %q", rejected.scanner.Text())
		}

		// Active client1 must still receive subsequent status updates.
		source.set("connected", 2)
		updated := client1.nextStatus(t, 2*time.Second)
		if updated.GatewayState != "connected" || updated.ActiveOperations != 2 {
			t.Fatalf("client1 status after rejected peer = %+v", updated)
		}
	})
}

func TestDesktopBridgePrepareShutdownPreservesReasonUntilShutdown(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected", active: 1}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	shutdownReasons := make(chan string, 1)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 10 * time.Millisecond,
		OrphanTimeout:  time.Minute,
	})
	if err := bridge.Start(ctx, source, func(reason string) {
		shutdownReasons <- reason
		cancel()
	}); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	client := dialBridgeClient(t, socketPath)
	_ = client.nextStatus(t, 2*time.Second)

	// prepare_shutdown records the reason without terminating the Daemon yet.
	client.send(t, `{"type":"prepare_shutdown","reason":"desktop_quit_stop_tasks"}`)
	select {
	case reason := <-shutdownReasons:
		t.Fatalf("daemon shut down early on prepare_shutdown: %q", reason)
	case <-time.After(60 * time.Millisecond):
	}

	// Subsequent shutdown without an explicit reason inherits the prepared reason.
	client.send(t, `{"type":"shutdown"}`)
	select {
	case reason := <-shutdownReasons:
		if reason != "desktop_quit_stop_tasks" {
			t.Fatalf("reason = %q, want desktop_quit_stop_tasks", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown callback did not fire")
	}
}

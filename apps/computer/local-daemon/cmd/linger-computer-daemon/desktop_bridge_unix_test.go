//go:build !windows

package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

type bridgeTestClient struct {
	conn    net.Conn
	scanner *bufio.Scanner
}

func dialBridgeClientRaw(t *testing.T, socketPath string) *bridgeTestClient {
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

func readBridgeToken(t *testing.T, socketPath string) string {
	t.Helper()
	raw, err := os.ReadFile(desktopBridgeTokenPath(socketPath))
	if err != nil {
		t.Fatalf("read desktop bridge token: %v", err)
	}
	return strings.TrimSpace(string(raw))
}

func dialBridgeClient(t *testing.T, socketPath string, features ...string) *bridgeTestClient {
	t.Helper()
	client := dialBridgeClientRaw(t, socketPath)
	token := readBridgeToken(t, socketPath)
	payload := map[string]any{
		"type":       "hello",
		"auth_token": token,
	}
	if len(features) > 0 {
		payload["features"] = features
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal hello: %v", err)
	}
	client.send(t, string(encoded))
	return client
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
	tokenPath := desktopBridgeTokenPath(socketPath)
	tokenInfo, err := os.Lstat(tokenPath)
	if err != nil {
		t.Fatalf("lstat token: %v", err)
	}
	if !tokenInfo.Mode().IsRegular() || tokenInfo.Mode().Perm() != 0o600 {
		t.Fatalf("token mode = %v (%o), want regular file 0600", tokenInfo.Mode(), tokenInfo.Mode().Perm())
	}
	if token := readBridgeToken(t, socketPath); len(token) != 64 {
		t.Fatalf("token length = %d, want 64 hex chars", len(token))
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
	if _, err := os.Lstat(tokenPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("token still exists after Close: %v", err)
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

		rejected := dialBridgeClientRaw(t, socketPath)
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

func TestDesktopBridgeUpdateDrainAndDisconnectRelease(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected", active: 1}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	enterReasons := make(chan string, 2)
	exits := make(chan struct{}, 4)
	interruptReasons := make(chan string, 2)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 10 * time.Millisecond,
		OrphanTimeout:  time.Minute,
	})
	bridge.SetUpdateDrainHandlers(
		func(reason string) { enterReasons <- reason },
		func() { exits <- struct{}{} },
		func(reason string) { interruptReasons <- reason },
	)
	if err := bridge.Start(ctx, source, func(string) { cancel() }); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	client := dialBridgeClient(t, socketPath)
	_ = client.nextStatus(t, 2*time.Second)

	client.send(t, `{"type":"drain_enter","reason":"update_install"}`)
	select {
	case reason := <-enterReasons:
		if reason != "update_install" {
			t.Fatalf("enter reason = %q, want update_install", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("drain_enter handler did not fire")
	}

	client.send(t, `{"type":"interrupt_for_update","reason":"update_install"}`)
	select {
	case reason := <-interruptReasons:
		if reason != "update_install" {
			t.Fatalf("interrupt reason = %q, want update_install", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("interrupt_for_update handler did not fire")
	}

	client.send(t, `{"type":"drain_exit"}`)
	select {
	case <-exits:
	case <-time.After(2 * time.Second):
		t.Fatal("drain_exit handler did not fire")
	}

	// Re-enter and drop client abruptly: disconnect must release the drain fence.
	client.send(t, `{"type":"drain_enter","reason":"update_install"}`)
	<-enterReasons
	_ = client.conn.Close()
	select {
	case <-exits:
	case <-time.After(2 * time.Second):
		t.Fatal("disconnect did not release update drain fence")
	}
}

func TestDesktopBridgeTokenHandshakeRejectsUnauthorizedWithoutEvictingActiveClient(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connecting", active: 1}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	shutdownReasons := make(chan string, 1)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:        socketPath,
		StatusInterval:    10 * time.Millisecond,
		OrphanTimeout:     time.Minute,
		PermissionTimeout: 5 * time.Second,
		HandshakeTimeout:  120 * time.Millisecond,
	})
	if err := bridge.Start(ctx, source, func(reason string) {
		shutdownReasons <- reason
		cancel()
	}); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	// Legitimate client1 authenticates with the 0600 token and announces permissions.v1.
	client1 := dialBridgeClient(t, socketPath, desktopPermissionsFeature)
	_ = client1.nextStatus(t, 2*time.Second)

	// Start an in-flight permission request on client1 so any unintended eviction
	// immediately fails or interrupts the RPC.
	type permResult struct {
		perms []localtools.LingerPermission
		err   error
	}
	permCh := make(chan permResult, 1)
	go func() {
		perms, err := bridge.LingerPermissions(t.Context(), "status", "")
		permCh <- permResult{perms: perms, err: err}
	}()
	var permReqID string
	for {
		msg := client1.nextJSON(t, 2*time.Second)
		if msg["type"] == "permission.request" {
			permReqID = msg["id"].(string)
			break
		}
	}

	assertRejected := func(name string, sendPayload string) {
		t.Helper()
		attacker := dialBridgeClientRaw(t, socketPath)
		if sendPayload != "" {
			attacker.send(t, sendPayload)
		}
		_ = attacker.conn.SetReadDeadline(time.Now().Add(time.Second))
		if attacker.scanner.Scan() {
			t.Fatalf("%s unexpectedly received data: %q", name, attacker.scanner.Text())
		}
	}

	assertRejected("missing auth_token", `{"type":"hello","features":["permissions.v1"]}`)
	assertRejected("wrong auth_token", `{"type":"hello","auth_token":"`+strings.Repeat("0", 64)+`","features":["permissions.v1"]}`)
	assertRejected("unauthenticated shutdown", `{"type":"shutdown","reason":"hijack"}`)
	assertRejected("invalid json", `{not-valid-json`)
	assertRejected("silent handshake timeout", "")

	// None of the unauthorized peers may have triggered shutdown.
	select {
	case reason := <-shutdownReasons:
		t.Fatalf("unauthorized peer triggered shutdown: %q", reason)
	case <-time.After(50 * time.Millisecond):
	}

	// client1 must still be active and complete the pending permission RPC and status updates.
	client1.send(t, `{"type":"permission.response","id":"`+permReqID+`","ok":true,"permissions":[{"id":"accessibility","state":"granted","relaunch_required":false}]}`)
	select {
	case res := <-permCh:
		if res.err != nil || len(res.perms) != 1 || res.perms[0].State != "granted" {
			t.Fatalf("permission round-trip after unauthorized attempts = %+v", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("permission RPC did not complete on client1")
	}

	source.set("connected", 2)
	updated := client1.nextStatus(t, 2*time.Second)
	if updated.GatewayState != "connected" || updated.ActiveOperations != 2 {
		t.Fatalf("client1 status after unauthorized attempts = %+v", updated)
	}

	// A legitimate authenticated client2 cleanly replaces client1.
	client2 := dialBridgeClient(t, socketPath, desktopPermissionsFeature)
	got2 := client2.nextStatus(t, 2*time.Second)
	if got2.GatewayState != "connected" || got2.ActiveOperations != 2 {
		t.Fatalf("client2 status = %+v", got2)
	}
	_ = client1.conn.SetReadDeadline(time.Now().Add(time.Second))
	if client1.scanner.Scan() {
		t.Fatalf("expected replaced client1 to observe EOF, got %q", client1.scanner.Text())
	}
}

func TestDesktopBridgeSocketPathSymmetryAndFallbackHierarchy(t *testing.T) {
	uid := os.Geteuid()
	uidPtr := &uid

	// Short state directory stays co-located.
	shortState := "/tmp/linger/state"
	got, err := desktopBridgeSocketPath(shortState, &desktopBridgeSocketPathOptions{UID: uidPtr, Env: map[string]string{}})
	if err != nil {
		t.Fatalf("desktopBridgeSocketPath(short): %v", err)
	}
	if got != filepath.Join(shortState, desktopBridgeSocketName) {
		t.Fatalf("short path = %q, want %q", got, filepath.Join(shortState, desktopBridgeSocketName))
	}

	// Shared cross-language test vector matching Desktop vitest test.
	longState := "/opt/linger/" + strings.Repeat("segment-", 16) + "state"
	sum := sha256.Sum256([]byte(longState))
	wantDigest := hex.EncodeToString(sum[:])[:16]

	base := shortTempSocketDir(t)
	xdgDir := filepath.Join(base, "xdg")
	tmpPrivateDir := filepath.Join(base, "tmpd")
	homeDir := filepath.Join(base, "home")
	for _, d := range []string{xdgDir, tmpPrivateDir, homeDir} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(homeDir, 0o750); err != nil {
		t.Fatal(err)
	}

	// Priority 1: owned 0700 XDG_RUNTIME_DIR wins over TMPDIR and HOME.
	p1, err := desktopBridgeSocketPath(longState, &desktopBridgeSocketPathOptions{
		UID: uidPtr,
		Env: map[string]string{
			"XDG_RUNTIME_DIR": xdgDir,
			"TMPDIR":          tmpPrivateDir,
			"HOME":            homeDir,
		},
		TmpDir: base,
	})
	if err != nil {
		t.Fatalf("priority 1: %v", err)
	}
	wantP1 := filepath.Join(xdgDir, "lx-db-"+strconv.Itoa(uid)+"-"+wantDigest, desktopBridgeSocketName)
	if p1 != wantP1 || len([]byte(p1)) > 100 {
		t.Fatalf("priority 1 = %q (len %d), want %q", p1, len([]byte(p1)), wantP1)
	}

	// Broad XDG_RUNTIME_DIR (0755) or symlink is skipped -> Priority 2 (owned 0700 TMPDIR).
	broadXDG := filepath.Join(base, "xdg-broad")
	if err := os.Mkdir(broadXDG, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(broadXDG, 0o755); err != nil {
		t.Fatal(err)
	}
	p2, err := desktopBridgeSocketPath(longState, &desktopBridgeSocketPathOptions{
		UID: uidPtr,
		Env: map[string]string{
			"XDG_RUNTIME_DIR": broadXDG,
			"TMPDIR":          tmpPrivateDir,
			"HOME":            homeDir,
		},
		TmpDir: base,
	})
	if err != nil {
		t.Fatalf("priority 2: %v", err)
	}
	wantP2 := filepath.Join(tmpPrivateDir, "lx-db-"+strconv.Itoa(uid)+"-"+wantDigest, desktopBridgeSocketName)
	if p2 != wantP2 {
		t.Fatalf("priority 2 = %q, want %q", p2, wantP2)
	}

	// Symlink TMPDIR is skipped -> Priority 3 (owned 0750 HOME).
	linkTMP := filepath.Join(base, "tmp-link")
	if err := os.Symlink(tmpPrivateDir, linkTMP); err != nil {
		t.Fatal(err)
	}
	p3, err := desktopBridgeSocketPath(longState, &desktopBridgeSocketPathOptions{
		UID: uidPtr,
		Env: map[string]string{
			"XDG_RUNTIME_DIR": broadXDG,
			"TMPDIR":          linkTMP,
			"HOME":            homeDir,
		},
		TmpDir: base,
	})
	if err != nil {
		t.Fatalf("priority 3: %v", err)
	}
	wantP3 := filepath.Join(homeDir, ".lx-db-"+strconv.Itoa(uid)+"-"+wantDigest, desktopBridgeSocketName)
	if p3 != wantP3 {
		t.Fatalf("priority 3 = %q, want %q", p3, wantP3)
	}

	// Group-writable HOME is skipped -> Priority 4 (sticky / private tmpDir).
	writableHome := filepath.Join(base, "home-writable")
	if err := os.Mkdir(writableHome, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(writableHome, 0o775); err != nil {
		t.Fatal(err)
	}
	stickyTmp := filepath.Join(base, "sticky")
	if err := os.Mkdir(stickyTmp, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(stickyTmp, os.ModeSticky|0o777); err != nil {
		t.Fatal(err)
	}
	p4, err := desktopBridgeSocketPath(longState, &desktopBridgeSocketPathOptions{
		UID: uidPtr,
		Env: map[string]string{
			"HOME": writableHome,
		},
		TmpDir: stickyTmp,
	})
	if err != nil {
		t.Fatalf("priority 4: %v", err)
	}
	wantP4 := filepath.Join(stickyTmp, "lx-db-"+strconv.Itoa(uid)+"-"+wantDigest, desktopBridgeSocketName)
	if p4 != wantP4 {
		t.Fatalf("priority 4 = %q, want %q", p4, wantP4)
	}

	// Pre-existing broad-permission fallback subdir under stickyTmp is rejected (fail-closed).
	squattedDir := filepath.Dir(wantP4)
	if err := os.Mkdir(squattedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(squattedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := desktopBridgeSocketPath(longState, &desktopBridgeSocketPathOptions{
		UID:    uidPtr,
		Env:    map[string]string{},
		TmpDir: stickyTmp,
	}); err == nil {
		t.Fatal("expected fail-closed error for broad-permission pre-existing fallback subdir")
	}

	// Non-sticky world-writable tmpDir is rejected (fail-closed).
	nonStickyTmp := filepath.Join(base, "world")
	if err := os.Mkdir(nonStickyTmp, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(nonStickyTmp, 0o777); err != nil {
		t.Fatal(err)
	}
	if _, err := desktopBridgeSocketPath(longState, &desktopBridgeSocketPathOptions{
		UID:    uidPtr,
		Env:    map[string]string{},
		TmpDir: nonStickyTmp,
	}); err == nil {
		t.Fatal("expected fail-closed error for non-sticky world-writable tmpDir")
	}
}

func TestDesktopBridgeProtocolVersionInStatusAndHandshakeValidation(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected", active: 0}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 15 * time.Millisecond,
		OrphanTimeout:  5 * time.Second,
	})
	if err := bridge.Start(ctx, source, func(string) { cancel() }); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	// Valid hello receives bridge_protocol_version == 1 on status frame.
	client := dialBridgeClient(t, socketPath)
	st := client.nextStatus(t, 2*time.Second)
	if st.BridgeProtocolVersion != desktopBridgeProtocolVersion {
		t.Fatalf("BridgeProtocolVersion = %d, want %d", st.BridgeProtocolVersion, desktopBridgeProtocolVersion)
	}

	// Negative bridge_protocol_version on hello is rejected (connection closed).
	bad := dialBridgeClientRaw(t, socketPath)
	token := readBridgeToken(t, socketPath)
	bad.send(t, `{"type":"hello","auth_token":"`+token+`","bridge_protocol_version":-1}`)
	_ = bad.conn.SetReadDeadline(time.Now().Add(time.Second))
	if bad.scanner.Scan() {
		t.Fatalf("expected connection rejection for negative bridge_protocol_version, got %q", bad.scanner.Text())
	}
}

func TestDesktopBridgeDrainEnterRepliesWithAtomicDrainAck(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected", active: 0}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 200 * time.Millisecond,
		OrphanTimeout:  5 * time.Second,
	})
	var (
		mu              sync.Mutex
		enteredReasons  []string
		nextActiveOps   = 1
		nextModelInvoke = 2
		exitedCount     int
	)
	bridge.SetUpdateDrainSnapshotHandler(func(reason string) (bool, int, int) {
		mu.Lock()
		defer mu.Unlock()
		enteredReasons = append(enteredReasons, reason)
		return true, nextActiveOps, nextModelInvoke
	})
	bridge.SetUpdateDrainHandlers(
		func(string) {},
		func() {
			mu.Lock()
			exitedCount++
			mu.Unlock()
		},
		func(string) {},
	)

	if err := bridge.Start(ctx, source, func(string) { cancel() }); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	client := dialBridgeClient(t, socketPath)
	_ = client.nextStatus(t, 2*time.Second)

	// Send drain_enter with id while a racing operation + model invokes exist.
	client.send(t, `{"type":"drain_enter","id":"drain-1","reason":"deferred_upgrade"}`)
	var ack map[string]any
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		msg := client.nextJSON(t, time.Until(deadline))
		if msg["type"] == "drain_ack" {
			ack = msg
			break
		}
	}
	if ack == nil {
		t.Fatal("did not receive drain_ack response")
	}
	if ack["id"] != "drain-1" {
		t.Fatalf("drain_ack id = %v, want drain-1", ack["id"])
	}
	if ack["draining"] != true {
		t.Fatalf("drain_ack draining = %v, want true", ack["draining"])
	}
	if ack["active_operations"] != float64(1) || ack["active_model_invokes"] != float64(2) {
		t.Fatalf("drain_ack counts = (%v, %v), want (1, 2)", ack["active_operations"], ack["active_model_invokes"])
	}

	// Send drain_exit and confirm handler fires, then second drain_enter reports idle (0, 0).
	client.send(t, `{"type":"drain_exit"}`)
	mu.Lock()
	nextActiveOps = 0
	nextModelInvoke = 0
	mu.Unlock()
	client.send(t, `{"type":"drain_enter","id":"drain-2","reason":"deferred_upgrade"}`)
	var ack2 map[string]any
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		msg := client.nextJSON(t, time.Until(deadline))
		if msg["type"] == "drain_ack" && msg["id"] == "drain-2" {
			ack2 = msg
			break
		}
	}
	if ack2 == nil {
		t.Fatal("did not receive second drain_ack response")
	}
	if ack2["active_operations"] != float64(0) || ack2["active_model_invokes"] != float64(0) {
		t.Fatalf("second drain_ack counts = (%v, %v), want (0, 0)", ack2["active_operations"], ack2["active_model_invokes"])
	}
	mu.Lock()
	defer mu.Unlock()
	if len(enteredReasons) != 2 || exitedCount != 1 {
		t.Fatalf("enteredReasons=%v exitedCount=%d", enteredReasons, exitedCount)
	}
}

func TestDesktopBridgeWorldRadioSetAirGapped(t *testing.T) {
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 20 * time.Millisecond,
		OrphanTimeout:  time.Hour,
	})
	toggles := make(chan bool, 4)
	bridge.SetWorldRadioAirGapHandler(func(enabled bool) {
		toggles <- enabled
	})

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	source := &fakeStatusSource{state: "connected"}
	if err := bridge.Start(ctx, source, func(string) { cancel() }); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	client := dialBridgeClient(t, socketPath)
	_ = client.nextStatus(t, 2*time.Second)

	client.send(t, `{"type":"world_radio.set_air_gapped","id":"wr-ag-1","enabled":true}`)
	select {
	case got := <-toggles:
		if !got {
			t.Fatal("expected enabled=true")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for world_radio.set_air_gapped true")
	}
	deadline := time.Now().Add(2 * time.Second)
	var ack map[string]any
	for time.Now().Before(deadline) {
		msg := client.nextJSON(t, time.Until(deadline))
		if msg["type"] == "world_radio.air_gap_ack" {
			ack = msg
			break
		}
	}
	if ack == nil || ack["id"] != "wr-ag-1" || ack["enabled"] != true {
		t.Fatalf("unexpected ack: %+v", ack)
	}

	client.send(t, `{"type":"world_radio.set_air_gapped","enabled":false}`)
	select {
	case got := <-toggles:
		if got {
			t.Fatal("expected enabled=false")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for world_radio.set_air_gapped false")
	}
}

func TestDesktopBridgeBackpressureLogsAndKeepsLiveClientAliveUntilEOF(t *testing.T) {
	logs := captureBridgeLogs(t)
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

	source := &fakeStatusSource{state: "connected", active: 1}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	shutdownReasons := make(chan string, 1)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:               socketPath,
		StatusInterval:           5 * time.Millisecond,
		OrphanTimeout:            100 * time.Millisecond,
		WriteTimeout:             30 * time.Millisecond,
		BackpressureWriteTimeout: 20 * time.Millisecond,
		BackpressureLogInterval:  60 * time.Millisecond,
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

	// Shrink client receive buffer and stop reading to simulate a frozen Electron
	// main thread holding its socket open while the Daemon keeps pushing status.
	if uc, ok := client.conn.(*net.UnixConn); ok {
		_ = uc.SetReadBuffer(4096)
	}

	// Rapidly mutate status with a ~2 KiB computer_use_apps payload until the
	// kernel Unix socket buffer fills and triggers real i/o timeout backpressure.
	pad := strings.Repeat("a", 2048)
	stopPump := make(chan struct{})
	pumpDone := make(chan struct{})
	go func() {
		defer close(pumpDone)
		for i := 2; ; i++ {
			select {
			case <-stopPump:
				return
			default:
			}
			source.setComputerUseApps([]localtools.ComputerUseApp{{
				BundleID: "com.example.backpressure",
				AppName:  pad + "-" + strconv.Itoa(i),
				PID:      i,
			}})
			source.set("connected", i)
			time.Sleep(2 * time.Millisecond)
		}
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		recs := logs.find("desktop_bridge.write_failed")
		if len(recs) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	close(stopPump)
	<-pumpDone

	writeFails := logs.find("desktop_bridge.write_failed")
	if len(writeFails) == 0 {
		t.Fatal("expected desktop_bridge.write_failed warning when Unix socket buffer filled")
	}
	if writeFails[0].Attrs["timeout"] != true || writeFails[0].Attrs["disconnect"] != false || writeFails[0].Attrs["op"] != "status" {
		t.Fatalf("unexpected first write_failed attrs = %+v", writeFails[0].Attrs)
	}

	// Become completely idle while the client is STILL blocked (not reading) for > 2.5x OrphanTimeout.
	// Daemon must NOT drop the live client or trigger desktop_orphan_timeout.
	source.setComputerUseApps(nil)
	source.set("connected", 0)
	select {
	case reason := <-shutdownReasons:
		t.Fatalf("daemon shut down during live-client backpressure (reason=%q)", reason)
	case <-time.After(280 * time.Millisecond):
	}

	bridge.mu.Lock()
	activeWhileFrozen := bridge.active != nil
	bridge.mu.Unlock()
	if !activeWhileFrozen {
		t.Fatal("active client was dropped during status write backpressure")
	}

	// Simulate Desktop unfreezing and resuming reads: every line must remain valid
	// NDJSON and the client must receive the latest status update + recovery log.
	source.set("connected", 9)
	gotLatest := false
	readDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(readDeadline) {
		st := client.nextStatus(t, time.Until(readDeadline))
		if st.ActiveOperations == 9 {
			gotLatest = true
			break
		}
	}
	if !gotLatest {
		t.Fatal("did not receive latest status after resuming client reads")
	}

	recoverDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(recoverDeadline) && len(logs.find("desktop_bridge.write_recovered")) == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if len(logs.find("desktop_bridge.write_recovered")) == 0 {
		t.Fatal("expected desktop_bridge.write_recovered log after client resumed reading")
	}

	// Now simulate real Desktop exit (socket EOF) while idle: orphan timeout must reclaim daemon.
	source.set("connected", 0)
	_ = client.conn.Close()
	select {
	case reason := <-shutdownReasons:
		if reason != "desktop_orphan_timeout" {
			t.Fatalf("shutdown reason after client EOF = %q, want desktop_orphan_timeout", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("daemon did not reclaim after real client EOF and idle orphan timeout")
	}
	if len(logs.find("desktop_bridge.orphan_idle_timeout")) == 0 {
		t.Fatal("expected desktop_bridge.orphan_idle_timeout log on orphan exit")
	}
}

func TestDesktopBridgeOrphanTimeoutDefersWhilePeerAliveAndHonorsExplicitDetach(t *testing.T) {
	t.Run("defers while non-detached peer is alive and exits once peer dies", func(t *testing.T) {
		logs := captureBridgeLogs(t)
		dir := shortTempSocketDir(t)
		socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

		var peerAlive atomic.Bool
		peerAlive.Store(true)

		source := &fakeStatusSource{state: "connected", active: 0}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		shutdownReasons := make(chan string, 1)
		bridge := newDesktopBridge(desktopBridgeOptions{
			SocketPath:     socketPath,
			StatusInterval: 10 * time.Millisecond,
			OrphanTimeout:  60 * time.Millisecond,
			InspectPeer: func(net.Conn) desktopPeerIdentity {
				return desktopPeerIdentity{PID: 424242, StartTime: "fake-start-1"}
			},
			IsPeerAlive: func(peer desktopPeerIdentity) bool {
				return peer.PID == 424242 && peerAlive.Load()
			},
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

		// Close client unexpectedly (no explicit detach) while peer process is still alive.
		_ = client.conn.Close()

		select {
		case reason := <-shutdownReasons:
			t.Fatalf("daemon exited while Desktop peer was still alive (reason=%q)", reason)
		case <-time.After(180 * time.Millisecond):
		}

		deferred := logs.find("desktop_bridge.orphan_idle_deferred")
		if len(deferred) == 0 {
			t.Fatal("expected desktop_bridge.orphan_idle_deferred log while peer is alive")
		}
		if deferred[0].Attrs["peer_pid"] != int64(424242) {
			t.Fatalf("orphan_idle_deferred attrs = %+v", deferred[0].Attrs)
		}

		// Once Desktop process actually exits, orphan timeout fires cleanly.
		peerAlive.Store(false)
		select {
		case reason := <-shutdownReasons:
			if reason != "desktop_orphan_timeout" {
				t.Fatalf("shutdown reason = %q, want desktop_orphan_timeout", reason)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("daemon did not exit after Desktop peer died")
		}
	})

	t.Run("explicit detach still honors orphan timeout even when peer remains alive", func(t *testing.T) {
		dir := shortTempSocketDir(t)
		socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

		source := &fakeStatusSource{state: "connected", active: 0}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		shutdownReasons := make(chan string, 1)
		bridge := newDesktopBridge(desktopBridgeOptions{
			SocketPath:     socketPath,
			StatusInterval: 10 * time.Millisecond,
			OrphanTimeout:  60 * time.Millisecond,
			InspectPeer: func(net.Conn) desktopPeerIdentity {
				return desktopPeerIdentity{PID: 424243, StartTime: "fake-start-2"}
			},
			IsPeerAlive: func(desktopPeerIdentity) bool { return true },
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

		// Explicit hot-update / incompatible-daemon detach must still allow orphan exit.
		client.send(t, `{"type":"detach"}`)
		_ = client.conn.Close()

		select {
		case reason := <-shutdownReasons:
			if reason != "desktop_orphan_timeout" {
				t.Fatalf("shutdown reason after explicit detach = %q, want desktop_orphan_timeout", reason)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("daemon did not honor orphan timeout after explicit detach")
		}
	})
}

func TestDesktopBridgePeerLivenessHelperProcess(t *testing.T) {
	if os.Getenv("LINGER_TEST_BRIDGE_PEER_HELPER") != "1" {
		return
	}
	socketPath := os.Getenv("LINGER_TEST_BRIDGE_SOCKET")
	token := os.Getenv("LINGER_TEST_BRIDGE_TOKEN")
	conn, err := (&net.Dialer{Timeout: 2 * time.Second}).DialContext(context.Background(), "unix", socketPath)
	if err != nil {
		os.Exit(2)
	}
	defer func() { _ = conn.Close() }()
	_, _ = conn.Write([]byte(`{"type":"hello","auth_token":"` + token + `"}` + "\n"))
	// Block until stdin closes or killed by parent test.
	buf := make([]byte, 16)
	_, _ = os.Stdin.Read(buf)
	os.Exit(0)
}

func TestDesktopBridgePeerLivenessInspectsRealSubprocess(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("kernel peer PID inspection test requires darwin or linux")
	}
	if isDesktopPeerAlive(desktopPeerIdentity{PID: os.Getpid()}) {
		t.Fatal("isDesktopPeerAlive(self) = true, want false")
	}

	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "state", "desktop-bridge.sock")

	observedPeer := make(chan desktopPeerIdentity, 1)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 20 * time.Millisecond,
		OrphanTimeout:  time.Hour,
		InspectPeer: func(conn net.Conn) desktopPeerIdentity {
			peer := inspectDesktopPeer(conn)
			select {
			case observedPeer <- peer:
			default:
			}
			return peer
		},
	})
	if err := bridge.Start(ctx, &fakeStatusSource{state: "connected"}, func(string) { cancel() }); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestDesktopBridgePeerLivenessHelperProcess$")
	cmd.Env = append(os.Environ(),
		"LINGER_TEST_BRIDGE_PEER_HELPER=1",
		"LINGER_TEST_BRIDGE_SOCKET="+socketPath,
		"LINGER_TEST_BRIDGE_TOKEN="+readBridgeToken(t, socketPath),
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("StdinPipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper subprocess: %v", err)
	}
	t.Cleanup(func() {
		_ = stdin.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	})

	var peer desktopPeerIdentity
	select {
	case peer = <-observedPeer:
	case <-time.After(3 * time.Second):
		t.Fatal("did not observe helper subprocess connection")
	}
	if peer.PID != cmd.Process.Pid {
		t.Fatalf("observed peer PID = %d, want %d", peer.PID, cmd.Process.Pid)
	}
	if peer.StartTime == "" {
		t.Fatalf("observed peer StartTime is empty: %+v", peer)
	}
	if !isDesktopPeerAlive(peer) {
		t.Fatalf("isDesktopPeerAlive(%+v) = false while helper is running", peer)
	}

	// Terminate helper subprocess and verify liveness immediately reports false.
	_ = stdin.Close()
	if err := cmd.Wait(); err != nil {
		t.Fatalf("helper wait: %v", err)
	}
	if isDesktopPeerAlive(peer) {
		t.Fatalf("isDesktopPeerAlive(%+v) = true after helper exited", peer)
	}
}

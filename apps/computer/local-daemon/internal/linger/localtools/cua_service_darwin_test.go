package localtools

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// TestCuaServiceFixtureProcess stands in for the Cua service in the tests
// below, which re-execute this binary; run directly, it skips.
func TestCuaServiceFixtureProcess(t *testing.T) {
	socket := os.Getenv("LINGER_TEST_CUA_SERVICE_SOCKET")
	if socket == "" {
		t.Skip("fixture process for the Cua service tests")
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	for {
		connection, err := listener.Accept()
		if err != nil {
			return
		}
		// Keep the connection until the caller closes it, as the real service
		// does: a caller reads the peer pid after connecting, and that read
		// fails once this side has closed.
		go func() {
			_, _ = io.Copy(io.Discard, connection)
			_ = connection.Close()
		}()
	}
}

// startCuaServiceFixture runs a separate process listening on the
// installation's service socket, so the socket peer pid is not this test.
func startCuaServiceFixture(t *testing.T, socket string) (string, <-chan error) {
	t.Helper()
	directory := filepath.Dir(socket)
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	if err := privatefs.EnsureDir(directory); err != nil {
		t.Fatal(err)
	}
	service := exec.Command(os.Args[0], "-test.run=^TestCuaServiceFixtureProcess$")
	service.Env = append(os.Environ(), "LINGER_TEST_CUA_SERVICE_SOCKET="+socket)
	if err := service.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- service.Wait() }()
	t.Cleanup(func() { _ = service.Process.Kill() })
	for deadline := time.Now().Add(10 * time.Second); cuaServicePID(socket) != service.Process.Pid; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("fixture Cua service did not listen")
		}
	}
	if err := privatefs.WriteFile(filepath.Join(directory, "environment"), []byte("settings"), false); err != nil {
		t.Fatal(err)
	}
	return directory, exited
}

func TestManagerCloseStopsTheInstallationCuaService(t *testing.T) {
	m, err := New(Options{StateDirectory: t.TempDir(), CuaPath: filepath.Join(t.TempDir(), "cua-driver")})
	if err != nil {
		t.Fatal(err)
	}
	directory, exited := startCuaServiceFixture(t, filepath.Join(m.cuaServiceDirectory(), "driver.sock"))
	if err := m.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		t.Fatal("Daemon exit left its Cua service running")
	}
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatalf("Cua service directory remains after exit: %v", err)
	}
}

func TestManagerCloseLeavesAnEmbeddedHostCuaServiceRunning(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "linger-host-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	socket := filepath.Join(root, "host.sock")
	m, err := New(Options{StateDirectory: t.TempDir(), CuaPath: filepath.Join(t.TempDir(), "cua-driver"), CuaEmbedded: true, CuaSocket: socket})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.ensureCuaService(t.Context()); err == nil {
		t.Fatal("accepted missing host socket")
	}
	directory, exited := startCuaServiceFixture(t, socket)
	if got, err := m.ensureCuaService(t.Context()); got != socket || err != nil {
		t.Fatalf("host socket = %q, %v", got, err)
	}
	if err := os.Chmod(directory, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ensureCuaService(t.Context()); err == nil {
		t.Fatal("accepted non-private host directory")
	}
	if err := m.RestartCua(); err != nil {
		t.Fatal(err)
	}
	if err := m.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-exited:
		t.Fatalf("Daemon exit stopped the embedding host's Cua service: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	if _, err := os.Stat(filepath.Join(directory, "environment")); err != nil {
		t.Fatalf("embedding host's Cua stamp was removed: %v", err)
	}
}

// TestCuaDaemonHostedFixtureProcess emulates `cua-driver serve --embedded`
// listening on `--socket` and exiting cleanly when stdin closes (parent liveness).
func TestCuaDaemonHostedFixtureProcess(t *testing.T) {
	if os.Getenv("LINGER_TEST_CUA_DAEMON_HOSTED") != "1" {
		t.Skip("fixture process for daemon-hosted embedded Cua test")
	}
	var socket, pidFile string
	args := os.Args
	for i := 0; i < len(args)-1; i++ {
		switch args[i] {
		case "--socket":
			socket = args[i+1]
		case "--pid-file":
			pidFile = args[i+1]
		}
	}
	if socket == "" {
		t.Fatal("missing --socket argument")
	}
	if pidFile != "" {
		_ = os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())), 0o600)
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				_, _ = io.Copy(io.Discard, conn)
				_ = conn.Close()
			}()
		}
	}()
	// Exit cleanly when parent closes stdin (CUA_DRIVER_PARENT_LIVENESS_STDIN=1).
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func TestManagerDaemonHostedEmbeddedCuaLifecycle(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	if err := privatefs.EnsureDir(stateDir); err != nil {
		t.Fatal(err)
	}

	// Build a minimal wrapper script at CuaPath that invokes this test binary in fixture mode.
	wrapper := filepath.Join(root, "cua-driver")
	script := fmt.Sprintf("#!/bin/sh\nLINGER_TEST_CUA_DAEMON_HOSTED=1 exec %q -test.run=^TestCuaDaemonHostedFixtureProcess$ -- \"$@\"\n", os.Args[0])
	if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	var verifiedPath string
	m, err := New(Options{
		StateDirectory: stateDir,
		CuaPath:        wrapper,
		CuaEmbedded:    true,
		CuaSocket:      "",
	})
	if err != nil {
		t.Fatal(err)
	}
	m.verifyCuaBinaryFn = func(_ context.Context, executable string) error {
		verifiedPath = executable
		return nil
	}

	sock1, err := m.ensureCuaService(t.Context())
	if err != nil {
		t.Fatalf("first ensureCuaService: %v", err)
	}
	if verifiedPath == "" || !strings.HasSuffix(verifiedPath, "cua-driver") {
		t.Fatalf("verifyCuaBinaryFn received %q", verifiedPath)
	}
	pid1 := cuaServicePID(sock1)
	if pid1 <= 0 {
		t.Fatalf("expected live daemon-hosted Cua pid, got %d", pid1)
	}

	// Second call reuses the exact same running process and socket.
	sock2, err := m.ensureCuaService(t.Context())
	if err != nil {
		t.Fatalf("second ensureCuaService: %v", err)
	}
	if sock2 != sock1 || cuaServicePID(sock2) != pid1 {
		t.Fatalf("expected socket/pid reuse (%q, %d), got (%q, %d)", sock1, pid1, sock2, cuaServicePID(sock2))
	}

	// RestartCua stops the first child and next ensureCuaService starts a fresh pid.
	if err := m.RestartCua(); err != nil {
		t.Fatalf("RestartCua: %v", err)
	}
	if cuaServicePID(sock1) != 0 {
		t.Fatal("RestartCua left previous daemon-hosted Cua listening")
	}
	sock3, err := m.ensureCuaService(t.Context())
	if err != nil {
		t.Fatalf("ensureCuaService after RestartCua: %v", err)
	}
	pid3 := cuaServicePID(sock3)
	if pid3 <= 0 || pid3 == pid1 {
		t.Fatalf("expected fresh pid != %d after RestartCua, got %d", pid1, pid3)
	}

	// Manager.Close terminates the child cleanly and deletes its private temp dir.
	socketDir := filepath.Dir(sock3)
	if err := m.Close(); err != nil {
		t.Fatalf("Manager.Close: %v", err)
	}
	if cuaServicePID(sock3) != 0 {
		t.Fatal("Manager.Close left daemon-hosted Cua listening")
	}
	if _, err := os.Stat(socketDir); !os.IsNotExist(err) {
		t.Fatalf("daemon-hosted Cua socket dir still exists after Close: %v", err)
	}
}

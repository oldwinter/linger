//go:build !windows

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

type stubDesktopProxyStatusSource struct{}

func (stubDesktopProxyStatusSource) GatewayState() string                               { return "connected" }
func (stubDesktopProxyStatusSource) ActiveOperationCount() int                          { return 0 }
func (stubDesktopProxyStatusSource) ActiveModelInvokeCount() int                        { return 0 }
func (stubDesktopProxyStatusSource) ActiveComputerUseApps() []localtools.ComputerUseApp { return nil }

func TestDesktopBridgeHandlesHelloAndUpdateRuntimeProxy(t *testing.T) {
	t.Cleanup(computerconfig.ClearRuntimeProxyOverride)

	dir, err := os.MkdirTemp("/tmp", "lbp-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socketPath := filepath.Join(dir, "b.sock")
	tokenPath := filepath.Join(dir, "b.token")

	updates := make(chan computerconfig.RuntimeProxyOverride, 4)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		TokenPath:      tokenPath,
		Identity:       desktopIdentity{ComputerID: "comp-proxy-test", PID: os.Getpid()},
		StatusInterval: time.Hour,
		OrphanTimeout:  time.Hour,
	})
	bridge.SetRuntimeProxyUpdateHandler(func(override computerconfig.RuntimeProxyOverride) {
		updates <- override
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := bridge.Start(ctx, stubDesktopProxyStatusSource{}, func(string) {}); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	tokenBytes, err := os.ReadFile(tokenPath)
	if err != nil {
		t.Fatalf("read bridge token: %v", err)
	}
	token := strings.TrimSpace(string(tokenBytes))

	conn, err := net.DialTimeout("unix", socketPath, 2*time.Second)
	if err != nil {
		t.Fatalf("dial bridge socket: %v", err)
	}
	defer func() { _ = conn.Close() }()

	sendJSON := func(payload map[string]any) {
		t.Helper()
		raw, marshalErr := json.Marshal(payload)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		if _, writeErr := conn.Write(append(raw, '\n')); writeErr != nil {
			t.Fatalf("write bridge frame: %v", writeErr)
		}
	}

	// 1. Hello handshake with initial runtime_proxy.
	sendJSON(map[string]any{
		"type":       "hello",
		"auth_token": token,
		"runtime_proxy": map[string]string{
			"https_proxy": "http://linger:tok1@127.0.0.1:41001",
			"http_proxy":  "http://linger:tok1@127.0.0.1:41001",
			"no_proxy":    "localhost,127.0.0.1,::1",
		},
	})

	reader := bufio.NewReader(conn)
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	statusLine, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read initial status frame: %v", err)
	}
	if !strings.Contains(statusLine, `"status"`) {
		t.Fatalf("unexpected initial frame: %q", statusLine)
	}

	select {
	case got := <-updates:
		if got.HTTPSProxy != "http://linger:tok1@127.0.0.1:41001" || got.NoProxy != "localhost,127.0.0.1,::1" {
			t.Fatalf("hello runtime_proxy = %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for hello runtime_proxy callback")
	}

	// 2. Dynamic update_runtime_proxy push after attach/re-bind.
	sendJSON(map[string]any{
		"type":        "update_runtime_proxy",
		"https_proxy": "http://linger:tok2@127.0.0.1:42002",
		"http_proxy":  "http://linger:tok2@127.0.0.1:42002",
		"no_proxy":    "localhost,127.0.0.1",
	})

	select {
	case got := <-updates:
		if got.HTTPSProxy != "http://linger:tok2@127.0.0.1:42002" || got.HTTPProxy != "http://linger:tok2@127.0.0.1:42002" {
			t.Fatalf("update_runtime_proxy = %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for update_runtime_proxy callback")
	}
}

func TestAirgapEnableClearsRuntimeProxyOverrideAndLoopbackCache(t *testing.T) {
	prevAirgap := airgap.Enabled()
	t.Cleanup(func() {
		computerconfig.ClearRuntimeProxyOverride()
		_, _ = airgap.SetEnabled(prevAirgap, "test-bridge-airgap-restore", false)
	})
	t.Setenv("LINGER_RUNTIME_HTTPS_PROXY", "")
	t.Setenv("LINGER_RUNTIME_HTTP_PROXY", "")

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	proxyURL := "http://linger:tok@" + addr
	computerconfig.SetRuntimeProxyOverride(computerconfig.RuntimeProxyOverride{
		HTTPSProxy: proxyURL,
		HTTPProxy:  proxyURL,
	})
	// Prime the 5s loopback liveness cache as alive.
	if resolved := computerconfig.ResolveHealthyRuntimeProxyEnvironment(context.Background()); resolved["HTTPS_PROXY"] != proxyURL {
		_ = ln.Close()
		t.Fatalf("expected live override before airgap, got %+v", resolved)
	}
	_ = ln.Close()

	ctrl := &controlController{}
	if err := ctrl.applyAirgapFromDesktop(true, "test-desktop-airgap"); err != nil {
		t.Fatalf("applyAirgapFromDesktop(true): %v", err)
	}
	if !airgap.Enabled() {
		t.Fatal("expected airgap to be enabled")
	}
	if got := computerconfig.RuntimeProxyEnvironment(); len(got) != 0 {
		t.Fatalf("expected RuntimeProxyOverride cleared when airgap enabled, got %+v", got)
	}
	// Also verify the cached-alive entry for addr was invalidated: if a fallback
	// env var points to the now-closed addr, ResolveHealthyRuntimeProxyEnvironment
	// must re-probe and strip it rather than trusting the stale cache.
	t.Setenv("LINGER_RUNTIME_HTTPS_PROXY", proxyURL)
	if resolved := computerconfig.ResolveHealthyRuntimeProxyEnvironment(context.Background()); resolved["HTTPS_PROXY"] != "" {
		t.Fatalf("expected loopback liveness cache invalidated on airgap enable, got %+v", resolved)
	}
}

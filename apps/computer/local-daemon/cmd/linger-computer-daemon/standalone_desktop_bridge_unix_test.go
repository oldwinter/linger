//go:build !windows

package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

// TestStandaloneDesktopBridgeConfigAndSocketConnection guards against P0-1:
// Desktop's standalone-config.json MUST deserialize with Config.Desktop != nil
// so main.go initializes desktopBridgeServer for --desktop-socket, writes the
// 0600 desktop-bridge.token, and completes the client handshake cleanly.
func TestStandaloneDesktopBridgeConfigAndSocketConnection(t *testing.T) {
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

	// Exact schema emitted by Desktop's standaloneDaemonConfig().
	payload, err := json.Marshal(map[string]any{
		"runner_id":               "standalone-gateway",
		"display_name":            "LingerX Gateway",
		"standalone_gateway_only": true,
		"state_directory":         stateDir,
		"desktop":                 map[string]any{},
	})
	if err != nil {
		t.Fatalf("marshal standalone config: %v", err)
	}
	if err := os.WriteFile(configPath, payload, 0o600); err != nil {
		t.Fatalf("write standalone config: %v", err)
	}

	parsed, err := parseDaemonArgs([]string{
		"--config", configPath,
		"--gateway-only",
		"--standalone-gateway",
		"--desktop-socket", socketPath,
	})
	if err != nil {
		t.Fatalf("parseDaemonArgs: %v", err)
	}
	if !parsed.standaloneGateway || !parsed.gatewayOnly || parsed.desktopSocket != socketPath {
		t.Fatalf("unexpected parsed standalone args: %+v", parsed)
	}

	cfg, err := computerconfig.Load(configPath, map[string]string{})
	if err != nil {
		t.Fatalf("computerconfig.Load standalone config: %v", err)
	}
	if !cfg.StandaloneGatewayOnly {
		t.Fatal("expected cfg.StandaloneGatewayOnly=true")
	}
	if cfg.Desktop == nil {
		t.Fatal("expected cfg.Desktop != nil so --desktop-socket starts desktopBridgeServer")
	}

	tokenPath := desktopBridgeDefaultTokenPath(parsed.desktopSocket, cfg.StateDirectory)
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath: parsed.desktopSocket,
		TokenPath:  tokenPath,
		Identity: computeDesktopIdentity(
			os.Args[0],
			"0.9.80",
			"0.9.80",
			cfg.ComputerID,
		),
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	source := &fakeStatusSource{state: "gateway_only", active: 0}
	if err := bridge.Start(ctx, source, func(string) {}); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	defer func() { _ = bridge.Close() }()

	// Verify desktop-bridge.token was written with 0600 permissions.
	resolvedTokenPath := desktopBridgeTokenPath(parsed.desktopSocket)
	info, err := os.Stat(resolvedTokenPath)
	if err != nil {
		t.Fatalf("expected desktop-bridge.token to exist at %s: %v", resolvedTokenPath, err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("desktop-bridge.token perm = %o, want 0600", info.Mode().Perm())
	}

	// Dial real Unix socket, complete token handshake, and read initial status.
	client := dialBridgeClient(t, parsed.desktopSocket)
	status := client.nextStatus(t, 3*time.Second)
	if status.ComputerID != "standalone-gateway" || status.GatewayState != "gateway_only" || status.BridgeProtocolVersion != desktopBridgeProtocolVersion {
		t.Fatalf("unexpected standalone bridge status: %+v", status)
	}
}

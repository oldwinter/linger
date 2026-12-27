//go:build !windows

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func buildGoBinary(t *testing.T, pkg, outPath string, buildFlags ...string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(outPath), err)
	}
	args := append([]string{"build", "-trimpath"}, buildFlags...)
	args = append(args, "-o", outPath, pkg)
	cmd := exec.Command("go", args...)
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		t.Fatalf("go build %s failed: %v\n%s", pkg, err, out.String())
	}
}

func writeStagedComputerToolsFixture(t *testing.T, toolsDir, piLauncherBin string) {
	t.Helper()
	files := map[string][]byte{
		"extensions/pi-mcp.mjs":                                           []byte("export default {};\n"),
		"node_modules/@playwright/mcp/cli.js":                             []byte("process.exit(0);\n"),
		"node_modules/quickjs-wasi/quickjs.wasm":                          []byte("wasm"),
		"node_modules/quickjs-wasi/dist/index.js":                         []byte("module.exports = {};\n"),
		"node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js": []byte("// bundled pi cli\n"),
	}
	piBytes, err := os.ReadFile(piLauncherBin)
	if err != nil {
		t.Fatalf("read compiled linger-pi-launcher: %v", err)
	}
	files["bin/pi"] = piBytes

	type manifestAsset struct {
		Path string `json:"path"`
		Size int64  `json:"size_bytes"`
	}
	assets := make([]manifestAsset, 0, len(files))
	for rel, content := range files {
		full := filepath.Join(toolsDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", full, err)
		}
		mode := os.FileMode(0o600)
		if rel == "bin/pi" {
			mode = 0o700
		}
		if err := os.WriteFile(full, content, mode); err != nil {
			t.Fatalf("write %s: %v", full, err)
		}
		assets = append(assets, manifestAsset{Path: rel, Size: int64(len(content))})
	}
	manifest := map[string]any{
		"schema_version": 1,
		"versions": map[string]string{
			"Playwright": "0.0.86",
			"Pi":         "1.5.2",
			"Cua":        "0.84.1",
			"QuickJS":    "3.6.2",
		},
		"playwright_entry": "node_modules/@playwright/mcp/cli.js",
		"pi_extension":     "extensions/pi-mcp.mjs",
		"pi_entry":         "bin/pi",
		"assets":           assets,
	}
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(toolsDir, "manifest.json"), encoded, 0o600); err != nil {
		t.Fatalf("write manifest.json: %v", err)
	}
}

func TestStagedDaemonAndPiLauncherBootCleanlyWithShellFallbackToolsNode(t *testing.T) {
	t.Parallel()
	home := shortTempSocketDir(t)
	daemonBin := filepath.Join(home, "store", "runtime", "daemon", "0123456789abcdef", "linger-computer-daemon")
	piBuildBin := filepath.Join(t.TempDir(), "linger-pi-launcher")
	toolsDir := filepath.Join(home, "store", "runtime", "computer-tools", "fedcba9876543210")
	isolatedNode := filepath.Join(home, "desktop", "node", "v22.22.2", "bin", "node")

	buildGoBinary(t, ".", daemonBin, "-tags=linger_daemon_fixture")
	buildGoBinary(t, "../linger-pi-launcher", piBuildBin)
	writeStagedComputerToolsFixture(t, toolsDir, piBuildBin)

	if err := os.MkdirAll(filepath.Dir(isolatedNode), 0o700); err != nil {
		t.Fatalf("mkdir isolated node dir: %v", err)
	}
	nodeStub := "#!/bin/sh\nentry=\"$1\"\nshift\nprintf 'pi-ok entry=%s args=%s\\n' \"$entry\" \"$*\"\n"
	if err := os.WriteFile(isolatedNode, []byte(nodeStub), 0o700); err != nil {
		t.Fatalf("write isolated node stub: %v", err)
	}

	// P0-2: Real compiled linger-pi-launcher under store/runtime/computer-tools/<sha>/bin/pi
	// succeeds (exit 0, not 127) with LINGER_TOOLS_NODE_PATH and via staged-home fallback.
	stagedPi := filepath.Join(toolsDir, "bin", "pi")
	for _, tc := range []struct {
		name      string
		toolsNode string
	}{
		{name: "with LINGER_TOOLS_NODE_PATH", toolsNode: isolatedNode},
		{name: "without env via staged-home desktop/node fallback", toolsNode: ""},
	} {
		t.Run("pi-launcher "+tc.name, func(t *testing.T) {
			cmd := exec.Command(stagedPi, "--version")
			env := []string{"PATH=/usr/bin:/bin", "HOME=" + home}
			if tc.toolsNode != "" {
				env = append(env, "LINGER_TOOLS_NODE_PATH="+tc.toolsNode)
			}
			cmd.Env = env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("staged pi launcher failed: %v (output=%q)", err, string(out))
			}
			if !strings.Contains(string(out), "pi-ok") || !strings.Contains(string(out), "--version") {
				t.Fatalf("unexpected pi launcher output: %q", string(out))
			}
		})
	}

	// Prepare desktop daemon config + bridge socket path under home.
	configDir := filepath.Join(home, "daemon-run")
	stateDir := filepath.Join(configDir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatalf("mkdir state dir: %v", err)
	}
	configPath := filepath.Join(configDir, "config.json")
	socketPath := filepath.Join(stateDir, "desktop-bridge.sock")
	cfg := map[string]any{
		"runner_id":        "cmp_staged_test",
		"display_name":     "Staged Test Mac",
		"gateway":          map[string]any{"url": "ws://127.0.0.1:1/v1/runner-gateway", "token_env": "LINGER_RUNNER_TOKEN"},
		"state_directory":  stateDir,
		"workspace_grants": []any{},
		"desktop":          map[string]any{},
	}
	cfgBytes, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	if err := os.WriteFile(configPath, cfgBytes, 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}

	tokenPayload, err := json.Marshal(map[string]any{
		"runner_id": "cmp_staged_test",
		"tenant_owners": []map[string]string{
			{"tenant_id": "tenant_staged", "owner_actor_id": "actor_staged"},
		},
	})
	if err != nil {
		t.Fatalf("marshal token payload: %v", err)
	}
	runnerToken := "sr1." + base64.RawURLEncoding.EncodeToString(tokenPayload) + ".testsig"

	// Negative check: verify that omitting LINGER_TOOLS_NODE_PATH on staged daemon
	// reproduces the P0-1 localtools.Installed() crash (exit code 1).
	t.Run("staged daemon without LINGER_TOOLS_NODE_PATH fails localtools check", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, daemonBin, "--config", configPath, "--desktop-socket", socketPath)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Dir = configDir
		cmd.Env = []string{
			"PATH=/usr/bin:/bin",
			"HOME=" + home,
			"LINGER_RUNNER_TOKEN=" + runnerToken,
			"LINGER_COMPUTER_TOOLS_DIR=" + toolsDir,
		}
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("expected staged daemon without LINGER_TOOLS_NODE_PATH to fail, output=%q", string(out))
		}
		if !strings.Contains(strings.ToLower(string(out)), "node") {
			t.Fatalf("expected missing Node runtime error, got: %q", string(out))
		}
	})

	// P0-1 + P1-1 + P1-6: Launching staged daemon WITH shellFallback LINGER_TOOLS_NODE_PATH
	// passes localtools.Installed(), opens desktop-bridge, reports protocol v1 + staged exe path,
	// and responds immediately to drain_enter with drain_ack.
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, daemonBin, "--config", configPath, "--desktop-socket", socketPath)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Dir = configDir
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + home,
		"LINGER_RUNNER_TOKEN=" + runnerToken,
		"LINGER_COMPUTER_TOOLS_DIR=" + toolsDir,
		"LINGER_TOOLS_NODE_PATH=" + isolatedNode,
	}
	var daemonOut bytes.Buffer
	cmd.Stdout = &daemonOut
	cmd.Stderr = &daemonOut
	if err := cmd.Start(); err != nil {
		t.Fatalf("start staged daemon: %v", err)
	}
	var waitErr error
	done := make(chan struct{})
	go func() {
		waitErr = cmd.Wait()
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
	})

	// Wait for bridge socket + token to become ready (proves daemon passed localtools.Installed()).
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			t.Fatalf("staged daemon exited prematurely: %v\noutput:\n%s", waitErr, daemonOut.String())
		default:
		}
		if _, err := os.Stat(socketPath); err == nil {
			if _, tokErr := os.Stat(desktopBridgeTokenPath(socketPath)); tokErr == nil {
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}

	client := dialBridgeClient(t, socketPath)
	st := client.nextStatus(t, 3*time.Second)
	if st.BridgeProtocolVersion != desktopBridgeProtocolVersion {
		t.Fatalf("BridgeProtocolVersion = %d, want %d", st.BridgeProtocolVersion, desktopBridgeProtocolVersion)
	}
	realDaemonBin, _ := filepath.EvalSymlinks(daemonBin)
	realReported, _ := filepath.EvalSymlinks(st.ExecutablePath)
	if realReported != realDaemonBin {
		t.Fatalf("ExecutablePath = %q (real %q), want %q", st.ExecutablePath, realReported, realDaemonBin)
	}

	// Verify synchronous drain_enter -> drain_ack on live daemon process.
	client.send(t, `{"type":"drain_enter","id":"staged-drain-1","reason":"update_install"}`)
	var ack map[string]any
	ackDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(ackDeadline) {
		msg := client.nextJSON(t, time.Until(ackDeadline))
		if msg["type"] == "drain_ack" && msg["id"] == "staged-drain-1" {
			ack = msg
			break
		}
	}
	if ack == nil {
		t.Fatalf("did not receive drain_ack from staged daemon; logs:\n%s", daemonOut.String())
	}
	if ack["draining"] != true || ack["active_operations"] != float64(0) || ack["active_model_invokes"] != float64(0) {
		t.Fatalf("unexpected drain_ack payload: %+v", ack)
	}

	// Cleanly shut down the daemon via bridge shutdown frame.
	client.send(t, `{"type":"shutdown","reason":"test_complete"}`)
	select {
	case <-done:
		if waitErr != nil {
			t.Fatalf("staged daemon shutdown returned error: %v\noutput:\n%s", waitErr, daemonOut.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for staged daemon shutdown\noutput:\n%s", daemonOut.String())
	}
}

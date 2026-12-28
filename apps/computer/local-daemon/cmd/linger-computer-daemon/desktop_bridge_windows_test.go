//go:build windows

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

type winBridgeTestSource struct {
	mu           sync.Mutex
	gatewayState string
	activeOps    int
	activeModels int
}

func (s *winBridgeTestSource) GatewayState() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gatewayState
}

func (s *winBridgeTestSource) ActiveOperationCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeOps
}

func (s *winBridgeTestSource) ActiveModelInvokeCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeModels
}

func (s *winBridgeTestSource) ActiveComputerUseApps() []localtools.ComputerUseApp {
	return nil
}

func (s *winBridgeTestSource) setCounts(ops, models int) {
	s.mu.Lock()
	s.activeOps = ops
	s.activeModels = models
	s.mu.Unlock()
}

type winBridgeClient struct {
	conn   net.Conn
	reader *bufio.Scanner
}

func dialWinBridgeRaw(t *testing.T, pipePath string) *winBridgeClient {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := winio.DialPipeContext(ctx, pipePath)
	if err != nil {
		t.Fatalf("winio.DialPipeContext(%s): %v", pipePath, err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	return &winBridgeClient{conn: conn, reader: scanner}
}

func dialWinBridgeAuth(t *testing.T, pipePath, tokenPath string) *winBridgeClient {
	t.Helper()
	tokenBytes, err := os.ReadFile(tokenPath)
	if err != nil {
		t.Fatalf("read bridge token %s: %v", tokenPath, err)
	}
	token := strings.TrimSpace(string(tokenBytes))
	client := dialWinBridgeRaw(t, pipePath)
	client.sendJSON(t, map[string]any{
		"type":                    "hello",
		"auth_token":              token,
		"bridge_protocol_version": desktopBridgeProtocolVersion,
		"features":                []string{},
	})
	return client
}

func (c *winBridgeClient) sendJSON(t *testing.T, payload any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal bridge frame: %v", err)
	}
	if _, err := c.conn.Write(append(raw, '\n')); err != nil {
		t.Fatalf("write bridge frame: %v", err)
	}
}

func (c *winBridgeClient) nextJSON(t *testing.T, timeout time.Duration) map[string]any {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(timeout))
	defer func() { _ = c.conn.SetReadDeadline(time.Time{}) }()
	if !c.reader.Scan() {
		t.Fatalf("bridge read failed/closed: %v", c.reader.Err())
	}
	var out map[string]any
	if err := json.Unmarshal(c.reader.Bytes(), &out); err != nil {
		t.Fatalf("decode bridge json %q: %v", c.reader.Text(), err)
	}
	return out
}

func (c *winBridgeClient) nextStatus(t *testing.T, timeout time.Duration) desktopStatus {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		_ = c.conn.SetReadDeadline(deadline)
		if !c.reader.Scan() {
			t.Fatalf("bridge status read failed: %v", c.reader.Err())
		}
		var st desktopStatus
		if err := json.Unmarshal(c.reader.Bytes(), &st); err != nil {
			t.Fatalf("decode status: %v", err)
		}
		if st.Type == "status" {
			_ = c.conn.SetReadDeadline(time.Time{})
			return st
		}
	}
	t.Fatalf("timed out waiting for status frame")
	return desktopStatus{}
}

func TestWindowsDesktopBridgeSocketPathSymmetry(t *testing.T) {
	if !desktopBridgeSupported() {
		t.Fatal("desktopBridgeSupported() = false on Windows, want true")
	}
	stateDir := filepath.Join(t.TempDir(), "StateDir")
	got, err := desktopBridgeSocketPath(stateDir)
	if err != nil {
		t.Fatalf("desktopBridgeSocketPath: %v", err)
	}
	abs, err := filepath.Abs(stateDir)
	if err != nil {
		t.Fatalf("filepath.Abs: %v", err)
	}
	sum := sha256.Sum256([]byte(strings.ToLower(filepath.ToSlash(abs))))
	want := desktopBridgePipeNamePrefix + hex.EncodeToString(sum[:])[:desktopBridgePipeDigestLen]
	if got != want {
		t.Fatalf("desktopBridgeSocketPath = %q, want %q", got, want)
	}
	if !isWindowsNamedPipePath(got) {
		t.Fatalf("isWindowsNamedPipePath(%q) = false, want true", got)
	}
	if normalizeDesktopBridgeSocketArg("  "+got+"  ") != got {
		t.Fatalf("normalizeDesktopBridgeSocketArg mutated named pipe path: got %q, want %q", normalizeDesktopBridgeSocketArg("  "+got+"  "), got)
	}
	for _, invalid := range []string{"", `C:\temp\desktop-bridge.sock`, `\\.\pipe\`, `\\.\pipe\sub\bad`} {
		if isWindowsNamedPipePath(invalid) {
			t.Fatalf("isWindowsNamedPipePath(%q) = true, want false", invalid)
		}
	}
}

func TestWindowsDesktopBridgeAuthDrainDetachReattachAndShutdown(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	if err := privatefs.EnsureDir(stateDir); err != nil {
		t.Fatalf("EnsureDir(stateDir): %v", err)
	}
	pipePath, err := desktopBridgeSocketPath(stateDir)
	if err != nil {
		t.Fatalf("desktopBridgeSocketPath: %v", err)
	}
	tokenPath := desktopBridgeDefaultTokenPath(pipePath, stateDir)
	if tokenPath != filepath.Join(stateDir, desktopBridgeTokenName) {
		t.Fatalf("tokenPath = %q, want %q", tokenPath, filepath.Join(stateDir, desktopBridgeTokenName))
	}

	source := &winBridgeTestSource{gatewayState: "connected", activeOps: 1, activeModels: 2}
	var shutdownCount atomic.Int32
	var shutdownReason atomic.Value
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     pipePath,
		TokenPath:      tokenPath,
		StatusInterval: 40 * time.Millisecond,
		OrphanTimeout:  5 * time.Second,
		Identity: desktopIdentity{
			PID:                   os.Getpid(),
			ExecutablePath:        `C:\Users\test\.linger\store\runtime\daemon\0123456789abcdef\linger-computer-daemon.exe`,
			AppVersion:            "0.25.0",
			ComputerID:            "cmp_win_pipe_test",
			BridgeProtocolVersion: desktopBridgeProtocolVersion,
		},
	})
	var drained atomic.Bool
	bridge.SetUpdateDrainHandlers(
		func(string) { drained.Store(true) },
		func() { drained.Store(false) },
		nil,
	)
	bridge.SetUpdateDrainSnapshotHandler(func(string) (bool, int, int) {
		drained.Store(true)
		return true, source.ActiveOperationCount(), source.ActiveModelInvokeCount()
	})

	if err := bridge.Start(ctx, source, func(reason string) {
		shutdownReason.Store(reason)
		shutdownCount.Add(1)
	}); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	// Token file must exist with Owner-only ACL.
	if err := privatefs.CheckPath(tokenPath, "file", true); err != nil {
		t.Fatalf("token file failed owner-only CheckPath: %v", err)
	}

	// Second listener on the same Named Pipe must return errDesktopBridgeInUse.
	duplicate := newDesktopBridge(desktopBridgeOptions{SocketPath: pipePath, TokenPath: tokenPath})
	if dupErr := duplicate.Start(ctx, source, func(string) {}); !errors.Is(dupErr, errDesktopBridgeInUse) {
		_ = duplicate.Close()
		t.Fatalf("duplicate bridge Start = %v, want errDesktopBridgeInUse", dupErr)
	}

	// Reject wrong auth token.
	badClient := dialWinBridgeRaw(t, pipePath)
	badClient.sendJSON(t, map[string]any{
		"type":                    "hello",
		"auth_token":              strings.Repeat("0", 64),
		"bridge_protocol_version": desktopBridgeProtocolVersion,
	})
	_ = badClient.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if badClient.reader.Scan() {
		t.Fatalf("expected bad auth token to be rejected, got line: %q", badClient.reader.Text())
	}

	// Valid client receives initial status with protocol v1 and live counts.
	client1 := dialWinBridgeAuth(t, pipePath, tokenPath)
	st1 := client1.nextStatus(t, 2*time.Second)
	if st1.BridgeProtocolVersion != desktopBridgeProtocolVersion {
		t.Fatalf("BridgeProtocolVersion = %d, want %d", st1.BridgeProtocolVersion, desktopBridgeProtocolVersion)
	}
	if st1.ComputerID != "cmp_win_pipe_test" || st1.ActiveOperations != 1 || st1.ActiveModelInvokes != 2 {
		t.Fatalf("unexpected initial status: %+v", st1)
	}

	// Synchronous drain_enter -> drain_ack returns exact post-fence counts.
	client1.sendJSON(t, map[string]any{"type": "drain_enter", "id": "win-drain-1", "reason": "update_install"})
	ack := client1.nextJSON(t, 2*time.Second)
	if ack["type"] != "drain_ack" || ack["id"] != "win-drain-1" || ack["draining"] != true ||
		ack["active_operations"] != float64(1) || ack["active_model_invokes"] != float64(2) {
		t.Fatalf("unexpected drain_ack: %+v", ack)
	}
	if !drained.Load() {
		t.Fatal("expected drain fence to be active after drain_enter")
	}

	// Detach client 1: releases drain fence, keeps server alive, never triggers shutdown.
	client1.sendJSON(t, map[string]any{"type": "detach"})
	_ = client1.conn.Close()
	deadline := time.Now().Add(2 * time.Second)
	for drained.Load() && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if drained.Load() {
		t.Fatal("expected drain fence to be released after detach")
	}
	if shutdownCount.Load() != 0 {
		t.Fatalf("detach must not trigger shutdown, got count=%d", shutdownCount.Load())
	}

	// Client 2 re-attaches seamlessly to the same Named Pipe and reads updated status.
	source.setCounts(1, 0)
	client2 := dialWinBridgeAuth(t, pipePath, tokenPath)
	st2 := client2.nextStatus(t, 2*time.Second)
	if st2.ComputerID != "cmp_win_pipe_test" || st2.ActiveOperations != 1 || st2.ActiveModelInvokes != 0 {
		t.Fatalf("unexpected re-attached status: %+v", st2)
	}

	// Shutdown over bridge invokes shutdown callback cleanly.
	client2.sendJSON(t, map[string]any{"type": "shutdown", "reason": "user_quit"})
	deadline = time.Now().Add(2 * time.Second)
	for shutdownCount.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if shutdownCount.Load() != 1 || shutdownReason.Load() != "user_quit" {
		t.Fatalf("shutdown count=%d reason=%v, want 1 / user_quit", shutdownCount.Load(), shutdownReason.Load())
	}

	// Close cleans up tokenPath without touching the kernel named pipe.
	if err := bridge.Close(); err != nil {
		t.Fatalf("bridge.Close: %v", err)
	}
	if _, err := os.Stat(tokenPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected tokenPath to be removed after Close, stat err=%v", err)
	}
}

type cachedWinBinary struct {
	once sync.Once
	data []byte
	err  error
}

var (
	winGoBinariesMu sync.Mutex
	winGoBinaries   = map[string]*cachedWinBinary{}
	winStubNodeBin  cachedWinBinary
)

func getWinGoBinaryCacheEntry(pkg string) *cachedWinBinary {
	winGoBinariesMu.Lock()
	defer winGoBinariesMu.Unlock()
	entry, ok := winGoBinaries[pkg]
	if !ok {
		entry = &cachedWinBinary{}
		winGoBinaries[pkg] = entry
	}
	return entry
}

func writeCachedWinBinary(t *testing.T, outPath string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(outPath), err)
	}
	if err := os.WriteFile(outPath, data, 0o700); err != nil {
		t.Fatalf("write %s: %v", outPath, err)
	}
}

func buildWinGoBinary(t *testing.T, pkg, outPath string) {
	t.Helper()
	entry := getWinGoBinaryCacheEntry(pkg)
	entry.once.Do(func() {
		dir, err := os.MkdirTemp("", "linger-win-go-bin-*")
		if err != nil {
			entry.err = fmt.Errorf("create temp dir for %s build: %w", pkg, err)
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()

		tmpOut := filepath.Join(dir, "binary.exe")
		cmd := exec.Command("go", "build", "-trimpath", "-buildvcs=false", "-o", tmpOut, pkg)
		cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			entry.err = fmt.Errorf("go build %s failed: %w\n%s", pkg, err, out.String())
			return
		}
		data, err := os.ReadFile(tmpOut)
		if err != nil {
			entry.err = fmt.Errorf("read built %s binary: %w", pkg, err)
			return
		}
		entry.data = data
	})
	if entry.err != nil {
		t.Fatal(entry.err)
	}
	writeCachedWinBinary(t, outPath, entry.data)
}

func buildWinStubNodeExe(t *testing.T, outPath string) {
	t.Helper()
	winStubNodeBin.once.Do(func() {
		srcDir, err := os.MkdirTemp("", "linger-win-stub-node-*")
		if err != nil {
			winStubNodeBin.err = fmt.Errorf("create temp dir for windows stub node.exe: %w", err)
			return
		}
		defer func() { _ = os.RemoveAll(srcDir) }()

		src := `package main

import (
	"fmt"
	"os"
	"strings"
	"time"
)

func main() {
	for _, arg := range os.Args[1:] {
		if arg == "--sleep" {
			fmt.Printf("CHILD_PID=%d\n", os.Getpid())
			time.Sleep(60 * time.Second)
			return
		}
	}
	entry := ""
	rest := []string{}
	if len(os.Args) > 1 {
		entry = os.Args[1]
		rest = os.Args[2:]
	}
	fmt.Printf("pi-ok entry=%s args=%s\n", entry, strings.Join(rest, " "))
}
`
		if err := os.WriteFile(filepath.Join(srcDir, "go.mod"), []byte("module winstubnode\n\ngo 1.24\n"), 0o600); err != nil {
			winStubNodeBin.err = fmt.Errorf("write stub go.mod: %w", err)
			return
		}
		if err := os.WriteFile(filepath.Join(srcDir, "main.go"), []byte(src), 0o600); err != nil {
			winStubNodeBin.err = fmt.Errorf("write stub main.go: %w", err)
			return
		}
		tmpOut := filepath.Join(srcDir, "node.exe")
		cmd := exec.Command("go", "build", "-trimpath", "-buildvcs=false", "-o", tmpOut, ".")
		cmd.Dir = srcDir
		cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOWORK=off")
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		if err := cmd.Run(); err != nil {
			winStubNodeBin.err = fmt.Errorf("build windows stub node.exe failed: %w\n%s", err, out.String())
			return
		}
		data, err := os.ReadFile(tmpOut)
		if err != nil {
			winStubNodeBin.err = fmt.Errorf("read windows stub node.exe: %w", err)
			return
		}
		winStubNodeBin.data = data
	})
	if winStubNodeBin.err != nil {
		t.Fatal(winStubNodeBin.err)
	}
	writeCachedWinBinary(t, outPath, winStubNodeBin.data)
}

func writeWinStagedComputerToolsFixture(t *testing.T, toolsDir, piLauncherBin string) {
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
		t.Fatalf("read compiled linger-pi-launcher.exe: %v", err)
	}
	files["bin/pi.exe"] = piBytes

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
		if err := os.WriteFile(full, content, 0o700); err != nil {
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
		"pi_entry":         "bin/pi.exe",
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

func copyWinFile(t *testing.T, src, dst string) {
	t.Helper()
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatalf("read %s: %v", src, err)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(dst), err)
	}
	if err := os.WriteFile(dst, data, 0o700); err != nil {
		t.Fatalf("write %s: %v", dst, err)
	}
}

func copyWinTree(t *testing.T, srcDir, dstDir string) {
	t.Helper()
	err := filepath.WalkDir(srcDir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dstDir, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, 0o700)
	})
	if err != nil {
		t.Fatalf("copyWinTree(%s -> %s): %v", srcDir, dstDir, err)
	}
}

func TestWindowsStagedDaemonZeroInstallDirLockAndJobObjectCleanup(t *testing.T) {
	home := t.TempDir()
	// Populate a realistic fakeInstallDir mirroring %LOCALAPPDATA%\Programs\Linger
	// with the ACTUAL un-staged source binaries and runtimes, then materialize
	// them into <home>/store/runtime/... before launch. This proves with the real
	// Windows kernel that os.Rename(fakeInstallDir, fakeOldDir) succeeds with ZERO
	// file-handle locks while staged daemon.exe and a live harness process run.
	installRoot := t.TempDir()
	fakeInstallDir := filepath.Join(installRoot, "LingerX")
	fakeOldDir := filepath.Join(installRoot, ".LingerX-old-test")
	srcDaemonExe := filepath.Join(fakeInstallDir, "resources", "computer", "linger-computer-daemon.exe")
	srcToolsDir := filepath.Join(fakeInstallDir, "resources", "cli", "computer-tools")
	srcNodeExe := filepath.Join(fakeInstallDir, "resources", "runtime", "bin", "node.exe")
	srcPwshDir := filepath.Join(fakeInstallDir, "resources", "runtime", "pwsh")
	srcGitBashDir := filepath.Join(fakeInstallDir, "resources", "runtime", "git-bash")
	piBuildExe := filepath.Join(t.TempDir(), "linger-pi-launcher.exe")

	if err := os.MkdirAll(fakeInstallDir, 0o700); err != nil {
		t.Fatalf("mkdir fakeInstallDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fakeInstallDir, "LingerX.exe"), []byte("MZ-lingerx-shell"), 0o700); err != nil {
		t.Fatalf("write fake LingerX.exe: %v", err)
	}
	buildWinGoBinary(t, ".", srcDaemonExe)
	buildWinGoBinary(t, "../linger-pi-launcher", piBuildExe)
	buildWinStubNodeExe(t, srcNodeExe)
	writeWinStagedComputerToolsFixture(t, srcToolsDir, piBuildExe)
	for _, rel := range []string{
		"resources/runtime/pwsh/pwsh.exe",
		"resources/runtime/git-bash/bin/bash.exe",
	} {
		full := filepath.Join(fakeInstallDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", full, err)
		}
		if err := os.WriteFile(full, []byte("MZ-"+filepath.Base(full)), 0o700); err != nil {
			t.Fatalf("write %s: %v", full, err)
		}
	}

	// Stage copies from fakeInstallDir into <home>/store/runtime/... (and desktop/node).
	daemonExe := filepath.Join(home, "store", "runtime", "daemon", "0123456789abcdef", "linger-computer-daemon.exe")
	toolsDir := filepath.Join(home, "store", "runtime", "computer-tools", "fedcba9876543210")
	winRuntimeDir := filepath.Join(home, "store", "runtime", "win-runtime", "1122334455667788")
	isolatedNode := filepath.Join(home, "desktop", "node", "v22.22.2", "node.exe")

	copyWinFile(t, srcDaemonExe, daemonExe)
	copyWinFile(t, srcNodeExe, isolatedNode)
	copyWinTree(t, srcToolsDir, toolsDir)
	copyWinTree(t, srcPwshDir, filepath.Join(winRuntimeDir, "pwsh"))
	copyWinTree(t, srcGitBashDir, filepath.Join(winRuntimeDir, "git-bash"))

	// Verify staged bin/pi.exe executes cleanly with isolated node.exe (both env and fallback).
	stagedPi := filepath.Join(toolsDir, "bin", "pi.exe")
	for _, tc := range []struct {
		name      string
		toolsNode string
	}{
		{name: "with LINGER_TOOLS_NODE_PATH", toolsNode: isolatedNode},
		{name: "without env via staged-home desktop/node fallback", toolsNode: ""},
	} {
		t.Run("staged pi.exe "+tc.name, func(t *testing.T) {
			cmd := exec.Command(stagedPi, "--version")
			env := append(os.Environ(), "LINGER_HOME="+home)
			if tc.toolsNode != "" {
				env = append(env, "LINGER_TOOLS_NODE_PATH="+tc.toolsNode)
			} else {
				filtered := env[:0]
				for _, kv := range env {
					if !strings.HasPrefix(strings.ToUpper(kv), "LINGER_TOOLS_NODE_PATH=") {
						filtered = append(filtered, kv)
					}
				}
				env = filtered
			}
			cmd.Env = env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("staged pi.exe failed: %v (output=%q)", err, string(out))
			}
			if !strings.Contains(string(out), "pi-ok") || !strings.Contains(string(out), "--version") {
				t.Fatalf("unexpected staged pi.exe output: %q", string(out))
			}
		})
	}

	// Verify Windows Job Object child-tree reaping on staged pi.exe termination (zero orphans).
	t.Run("Job Object reaps child node.exe cleanly with zero orphans", func(t *testing.T) {
		launcher := exec.Command(stagedPi, "--sleep")
		launcher.Env = append(os.Environ(), "LINGER_TOOLS_NODE_PATH="+isolatedNode)
		stdout, err := launcher.StdoutPipe()
		if err != nil {
			t.Fatalf("StdoutPipe: %v", err)
		}
		if err := launcher.Start(); err != nil {
			t.Fatalf("start staged pi.exe --sleep: %v", err)
		}
		pidCh := make(chan int, 1)
		go func() {
			sc := bufio.NewScanner(stdout)
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if strings.HasPrefix(line, "CHILD_PID=") {
					if pid, convErr := strconv.Atoi(strings.TrimPrefix(line, "CHILD_PID=")); convErr == nil {
						pidCh <- pid
						return
					}
				}
			}
		}()
		var childPID int
		select {
		case childPID = <-pidCh:
		case <-time.After(5 * time.Second):
			_ = launcher.Process.Kill()
			_ = launcher.Wait()
			t.Fatal("timed out waiting for child node.exe PID")
		}
		childHandle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(childPID))
		if err != nil {
			_ = launcher.Process.Kill()
			_ = launcher.Wait()
			t.Fatalf("OpenProcess(childPID=%d): %v", childPID, err)
		}
		defer func() { _ = windows.CloseHandle(childHandle) }()

		// Terminate launcher; Windows KillOnClose Job Object must reap child node.exe.
		if err := launcher.Process.Kill(); err != nil {
			t.Fatalf("kill launcher: %v", err)
		}
		_ = launcher.Wait()
		event, waitErr := windows.WaitForSingleObject(childHandle, 5000)
		if waitErr != nil || event != windows.WAIT_OBJECT_0 {
			t.Fatalf("child node.exe (pid=%d) survived launcher termination: event=%d err=%v", childPID, event, waitErr)
		}
	})

	// Launch real staged linger-computer-daemon.exe with Owner-ACL Named Pipe bridge.
	configDir := filepath.Join(home, "daemon-run")
	stateDir := filepath.Join(configDir, "state")
	if err := privatefs.EnsureDir(configDir); err != nil {
		t.Fatalf("EnsureDir(configDir): %v", err)
	}
	if err := privatefs.EnsureDir(stateDir); err != nil {
		t.Fatalf("EnsureDir(stateDir): %v", err)
	}
	pipePath, err := desktopBridgeSocketPath(stateDir)
	if err != nil {
		t.Fatalf("desktopBridgeSocketPath: %v", err)
	}
	tokenPath := desktopBridgeDefaultTokenPath(pipePath, stateDir)
	configPath := filepath.Join(configDir, "config.json")
	cfgBytes, err := json.Marshal(map[string]any{
		"runner_id":        "cmp_win_staged_test",
		"display_name":     "Staged Test Windows",
		"gateway":          map[string]any{"url": "ws://127.0.0.1:1/v1/runner-gateway", "token_env": "LINGER_RUNNER_TOKEN"},
		"state_directory":  stateDir,
		"workspace_grants": []any{},
		"desktop":          map[string]any{},
	})
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	if err := privatefs.WriteFile(configPath, cfgBytes, false); err != nil {
		t.Fatalf("WriteFile(config.json): %v", err)
	}

	tokenPayload, err := json.Marshal(map[string]any{
		"runner_id": "cmp_win_staged_test",
		"tenant_owners": []map[string]string{
			{"tenant_id": "tenant_win_staged", "owner_actor_id": "actor_win_staged"},
		},
	})
	if err != nil {
		t.Fatalf("marshal token payload: %v", err)
	}
	runnerToken := "sr1." + base64.RawURLEncoding.EncodeToString(tokenPayload) + ".testsig"

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, daemonExe, "--config", configPath, "--desktop-socket", pipePath)
	cmd.Dir = configDir
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW,
	}
	cmd.Env = append(os.Environ(),
		"LINGER_RUNNER_TOKEN="+runnerToken,
		"LINGER_COMPUTER_TOOLS_DIR="+toolsDir,
		"LINGER_TOOLS_NODE_PATH="+isolatedNode,
		"LINGER_WINDOWS_RUNTIME_DIR="+winRuntimeDir,
	)
	var daemonOut bytes.Buffer
	cmd.Stdout = &daemonOut
	cmd.Stderr = &daemonOut
	if err := cmd.Start(); err != nil {
		t.Fatalf("start staged daemon.exe: %v", err)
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

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			t.Fatalf("staged daemon.exe exited prematurely: %v\noutput:\n%s", waitErr, daemonOut.String())
		default:
		}
		if _, statErr := os.Stat(tokenPath); statErr == nil {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	// Client #1 connects, verifies protocol v1 + staged executable path + drain_ack, then detaches.
	client1 := dialWinBridgeAuth(t, pipePath, tokenPath)
	st1 := client1.nextStatus(t, 4*time.Second)
	if st1.BridgeProtocolVersion != desktopBridgeProtocolVersion {
		t.Fatalf("BridgeProtocolVersion = %d, want %d", st1.BridgeProtocolVersion, desktopBridgeProtocolVersion)
	}
	realDaemonExe := filepath.Clean(daemonExe)
	if resolved, evalErr := filepath.EvalSymlinks(realDaemonExe); evalErr == nil {
		realDaemonExe = resolved
	}
	realReportedExe := filepath.Clean(st1.ExecutablePath)
	if resolved, evalErr := filepath.EvalSymlinks(realReportedExe); evalErr == nil {
		realReportedExe = resolved
	}
	if !strings.EqualFold(realReportedExe, realDaemonExe) {
		t.Fatalf("ExecutablePath = %q (resolved %q), want %q", st1.ExecutablePath, realReportedExe, realDaemonExe)
	}

	client1.sendJSON(t, map[string]any{"type": "drain_enter", "id": "win-live-drain-1", "reason": "update_install"})
	var ack map[string]any
	ackDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(ackDeadline) {
		msg := client1.nextJSON(t, time.Until(ackDeadline))
		if msg["type"] == "drain_ack" && msg["id"] == "win-live-drain-1" {
			ack = msg
			break
		}
	}
	if ack == nil || ack["draining"] != true || ack["active_operations"] != float64(0) {
		t.Fatalf("unexpected drain_ack from live daemon.exe: %+v\nlogs:\n%s", ack, daemonOut.String())
	}

	client1.sendJSON(t, map[string]any{"type": "detach"})
	_ = client1.conn.Close()

	// Start a concurrent staged pi.exe --sleep harness process alongside the
	// detached daemon.exe so BOTH staged binaries are actively running while we
	// swap the original fakeInstallDir out from underneath.
	livePi := exec.Command(stagedPi, "--sleep")
	livePi.Dir = configDir
	livePi.Env = append(os.Environ(),
		"LINGER_HOME="+home,
		"LINGER_TOOLS_NODE_PATH="+isolatedNode,
		"LINGER_WINDOWS_RUNTIME_DIR="+winRuntimeDir,
	)
	livePiOut, err := livePi.StdoutPipe()
	if err != nil {
		t.Fatalf("livePi.StdoutPipe: %v", err)
	}
	if err := livePi.Start(); err != nil {
		t.Fatalf("start concurrent staged pi.exe --sleep: %v", err)
	}
	t.Cleanup(func() {
		if livePi.Process != nil {
			_ = livePi.Process.Kill()
			_ = livePi.Wait()
		}
	})
	liveChildPIDCh := make(chan int, 1)
	go func() {
		sc := bufio.NewScanner(livePiOut)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if strings.HasPrefix(line, "CHILD_PID=") {
				if pid, convErr := strconv.Atoi(strings.TrimPrefix(line, "CHILD_PID=")); convErr == nil {
					liveChildPIDCh <- pid
					return
				}
			}
		}
	}()
	var liveChildPID int
	select {
	case liveChildPID = <-liveChildPIDCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for concurrent staged pi.exe child node.exe PID")
	}
	liveChildHandle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(liveChildPID))
	if err != nil {
		t.Fatalf("OpenProcess(liveChildPID=%d): %v", liveChildPID, err)
	}
	defer func() { _ = windows.CloseHandle(liveChildHandle) }()

	// Real Windows kernel lock-free swap proof: while BOTH staged daemon.exe and
	// the live staged pi.exe (+ child node.exe) are running, renaming the original
	// source fakeInstallDir -> fakeOldDir must succeed with err == nil.
	if err := os.Rename(fakeInstallDir, fakeOldDir); err != nil {
		t.Fatalf("Windows kernel locked fakeInstallDir while staged daemon.exe + pi.exe were running: %v", err)
	}
	for _, rel := range []string{
		"LingerX.exe",
		"resources/computer/linger-computer-daemon.exe",
		"resources/cli/computer-tools/bin/pi.exe",
		"resources/runtime/bin/node.exe",
		"resources/runtime/pwsh/pwsh.exe",
		"resources/runtime/git-bash/bin/bash.exe",
	} {
		if _, err := os.Stat(filepath.Join(fakeOldDir, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("expected renamed fakeOldDir/%s: %v", rel, err)
		}
	}
	if event, waitErr := windows.WaitForSingleObject(liveChildHandle, 0); waitErr != nil || event != uint32(windows.WAIT_TIMEOUT) {
		t.Fatalf("live staged pi.exe child node.exe exited during installDir swap: event=%d err=%v", event, waitErr)
	}

	// Client #2 (new Shell) re-attaches to the SAME Named Pipe and sees the SAME daemon PID!
	client2 := dialWinBridgeAuth(t, pipePath, tokenPath)
	st2 := client2.nextStatus(t, 4*time.Second)
	if st2.PID != st1.PID {
		t.Fatalf("re-attached daemon PID changed: got %d, want %d", st2.PID, st1.PID)
	}

	// Cleanly stop the concurrent staged pi.exe harness and confirm its child is reaped.
	if err := livePi.Process.Kill(); err != nil {
		t.Fatalf("kill livePi: %v", err)
	}
	_ = livePi.Wait()
	if event, waitErr := windows.WaitForSingleObject(liveChildHandle, 5000); waitErr != nil || event != windows.WAIT_OBJECT_0 {
		t.Fatalf("livePi child node.exe (pid=%d) survived kill: event=%d err=%v", liveChildPID, event, waitErr)
	}

	// Shutdown over bridge cleanly stops daemon.exe and removes tokenPath.
	client2.sendJSON(t, map[string]any{"type": "shutdown", "reason": "test_complete"})
	select {
	case <-done:
		if waitErr != nil {
			t.Fatalf("staged daemon.exe shutdown returned error: %v\noutput:\n%s", waitErr, daemonOut.String())
		}
	case <-time.After(6 * time.Second):
		t.Fatalf("timed out waiting for staged daemon.exe shutdown\noutput:\n%s", daemonOut.String())
	}
	if _, err := os.Stat(tokenPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected tokenPath removed after daemon.exe exit, got err=%v", err)
	}
	_ = fmt.Sprintf("verified staged daemon pid=%d survived installDir swap", st1.PID)
}

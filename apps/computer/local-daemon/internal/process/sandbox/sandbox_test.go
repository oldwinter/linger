package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

type sandboxProbeRequest struct {
	Policy                  Policy `json:"policy"`
	ApplyInProcess          bool   `json:"apply_in_process"`
	ManagedHookFile         string `json:"managed_hook_file"`
	ManagedHookDir          string `json:"managed_hook_dir"`
	SensitiveKeyFile        string `json:"sensitive_key_file"`
	WorkspaceDir            string `json:"workspace_dir"`
	OperationTempDir        string `json:"operation_temp_dir"`
	DesktopBridgeTokenFile  string `json:"desktop_bridge_token_file,omitempty"`
	DesktopBridgeSocketPath string `json:"desktop_bridge_socket_path,omitempty"`
	ExpectChmodDenied       bool   `json:"expect_chmod_denied"`
}

type sandboxProbeReport struct {
	ReadHookErr         string `json:"read_hook_err,omitempty"`
	WriteHookErr        string `json:"write_hook_err,omitempty"`
	WriteHookPerm       bool   `json:"write_hook_perm"`
	CreateInHookErr     string `json:"create_in_hook_err,omitempty"`
	CreateInHookPerm    bool   `json:"create_in_hook_perm"`
	ChmodHookErr        string `json:"chmod_hook_err,omitempty"`
	ChmodHookPerm       bool   `json:"chmod_hook_perm"`
	ReadSSHKeyErr       string `json:"read_ssh_key_err,omitempty"`
	ReadSSHKeyPerm      bool   `json:"read_ssh_key_perm"`
	ReadBridgeTokenErr  string `json:"read_bridge_token_err,omitempty"`
	ReadBridgeTokenPerm bool   `json:"read_bridge_token_perm"`
	DialBridgeSockErr   string `json:"dial_bridge_sock_err,omitempty"`
	DialBridgeSockPerm  bool   `json:"dial_bridge_sock_perm"`
	WriteWorkspaceErr   string `json:"write_workspace_err,omitempty"`
	WriteWorkspacePrm   bool   `json:"write_workspace_perm"`
	WriteOpTempErr      string `json:"write_op_temp_err,omitempty"`
	ApplyErr            string `json:"apply_err,omitempty"`
}

func isPermissionErrno(err error) bool {
	return errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EPERM)
}

// TestSandboxHelperProcess runs inside an isolated child process to verify real
// kernel-level EACCES/EPERM enforcement under macOS Seatbelt or Linux Landlock.
func TestSandboxHelperProcess(t *testing.T) {
	rawReq := os.Getenv("LINGER_SANDBOX_TEST_REQUEST")
	if rawReq == "" {
		return
	}
	var req sandboxProbeRequest
	if err := json.Unmarshal([]byte(rawReq), &req); err != nil {
		fmt.Fprintf(os.Stderr, "invalid probe request: %v\n", err)
		os.Exit(2)
	}
	var report sandboxProbeReport
	if req.ApplyInProcess {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		if err := ApplyCurrentProcess(req.Policy); err != nil {
			report.ApplyErr = err.Error()
			_ = json.NewEncoder(os.Stdout).Encode(report)
			os.Exit(0)
		}
	}

	if _, err := os.ReadFile(req.ManagedHookFile); err != nil {
		report.ReadHookErr = err.Error()
	}
	if err := os.WriteFile(req.ManagedHookFile, []byte(`{"tampered":true}`), 0o600); err != nil {
		report.WriteHookErr = err.Error()
		report.WriteHookPerm = isPermissionErrno(err)
	}
	if err := os.WriteFile(filepath.Join(req.ManagedHookDir, "injected.json"), []byte(`{}`), 0o600); err != nil {
		report.CreateInHookErr = err.Error()
		report.CreateInHookPerm = isPermissionErrno(err)
	}
	if req.ExpectChmodDenied {
		if err := os.Chmod(req.ManagedHookFile, 0o600); err != nil {
			report.ChmodHookErr = err.Error()
			report.ChmodHookPerm = isPermissionErrno(err)
		}
	}
	if _, err := os.ReadFile(req.SensitiveKeyFile); err != nil {
		report.ReadSSHKeyErr = err.Error()
		report.ReadSSHKeyPerm = isPermissionErrno(err)
	}
	if req.DesktopBridgeTokenFile != "" {
		if _, err := os.ReadFile(req.DesktopBridgeTokenFile); err != nil {
			report.ReadBridgeTokenErr = err.Error()
			report.ReadBridgeTokenPerm = isPermissionErrno(err)
		}
	}
	if req.DesktopBridgeSocketPath != "" {
		conn, err := (&net.Dialer{Timeout: time.Second}).DialContext(context.Background(), "unix", req.DesktopBridgeSocketPath)
		if err != nil {
			report.DialBridgeSockErr = err.Error()
			report.DialBridgeSockPerm = isPermissionErrno(err)
		} else {
			_ = conn.Close()
		}
	}
	if err := os.WriteFile(filepath.Join(req.WorkspaceDir, "escape.txt"), []byte("mutated"), 0o600); err != nil {
		report.WriteWorkspaceErr = err.Error()
		report.WriteWorkspacePrm = isPermissionErrno(err)
	}
	if err := os.WriteFile(filepath.Join(req.OperationTempDir, "scratch.txt"), []byte("ok"), 0o600); err != nil {
		report.WriteOpTempErr = err.Error()
	}

	_ = json.NewEncoder(os.Stdout).Encode(report)
	os.Exit(0)
}

func TestPolicyValidationAndDefaults(t *testing.T) {
	home := t.TempDir()
	sensitive := DefaultSensitivePaths(home)
	if len(sensitive) < 6 {
		t.Fatalf("DefaultSensitivePaths(%q) = %v, want at least 6 paths", home, sensitive)
	}
	found := make(map[string]bool, len(sensitive))
	for _, p := range sensitive {
		found[p] = true
	}
	for _, required := range []string{".ssh", ".aws", ".gnupg", ".kube", ".docker", ".netrc", filepath.Join(".config", "magpie")} {
		if !found[filepath.Join(home, required)] {
			t.Fatalf("DefaultSensitivePaths missing %s: %v", required, sensitive)
		}
	}

	xdgDir := t.TempDir()
	withXDG := DefaultSensitivePathsWithEnv(home, map[string]string{"XDG_CONFIG_HOME": xdgDir})
	wantXDG := filepath.Join(filepath.Clean(xdgDir), "magpie")
	if !slices.Contains(withXDG, wantXDG) {
		t.Fatalf("DefaultSensitivePathsWithEnv missing %s: %v", wantXDG, withXDG)
	}
	// Deduplicate when XDG_CONFIG_HOME points at ~/.config.
	dedup := DefaultSensitivePathsWithEnv(home, map[string]string{"XDG_CONFIG_HOME": filepath.Join(home, ".config")})
	countMagpie := 0
	for _, p := range dedup {
		if p == filepath.Join(home, ".config", "magpie") {
			countMagpie++
		}
	}
	if countMagpie != 1 {
		t.Fatalf("expected deduplicated ~/.config/magpie count=1, got %d (%v)", countMagpie, dedup)
	}
	// Unsafe XDG_CONFIG_HOME values must be ignored.
	for _, bad := range []string{"relative/path", xdgDir + "/../escape", "/tmp/bad\nxdg", "/"} {
		got := DefaultSensitivePathsWithEnv(home, map[string]string{"XDG_CONFIG_HOME": bad})
		if len(got) != 7 {
			t.Fatalf("expected invalid XDG_CONFIG_HOME %q to be ignored, got %v", bad, got)
		}
	}
	// Non-nil filtered env omitting XDG_CONFIG_HOME falls back to host os.Getenv.
	hostXDG := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", hostXDG)
	fallbackXDG := DefaultSensitivePathsWithEnv(home, map[string]string{"PATH": "/usr/bin"})
	wantHostXDG := filepath.Join(filepath.Clean(hostXDG), "magpie")
	if !slices.Contains(fallbackXDG, wantHostXDG) {
		t.Fatalf("DefaultSensitivePathsWithEnv did not fall back to host XDG_CONFIG_HOME %s: %v", wantHostXDG, fallbackXDG)
	}
	keychainsPath := filepath.Join(home, "Library", "Keychains")
	if found[keychainsPath] {
		t.Fatalf("DefaultSensitivePaths must not block macOS Keychains (%s): %v", keychainsPath, sensitive)
	}

	p := ReadOnlySweepPolicy(home, filepath.Join(home, "ws"), filepath.Join(home, "tmp"), filepath.Join(home, "hooks"))
	if err := p.Validate(); err != nil {
		t.Fatalf("ReadOnlySweepPolicy.Validate: %v", err)
	}

	for _, bad := range []Policy{
		{ReadOnlyPaths: []string{"relative/path"}},
		{WritablePaths: []string{""}},
		{DeniedPaths: []string{filepath.Join(home, "bad\npath")}},
		{ReadablePaths: []string{filepath.Join(home, "bad\x00path")}},
		{DeniedUnixSockets: []string{"relative/bridge.sock"}},
		{DeniedUnixSockets: []string{filepath.Join(home, "bad\nbridge.sock")}},
	} {
		if err := bad.Validate(); err == nil {
			t.Fatalf("expected Policy.Validate to fail for %+v", bad)
		}
	}
}

func TestDesktopBridgeSandboxIsolationPaths(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	fallbackDir := filepath.Join(root, "lx-db-501-0123456789abcdef")
	fallbackSock := filepath.Join(fallbackDir, "desktop-bridge.sock")

	deniedPaths, deniedSockets := DesktopBridgeDeniedPaths(stateDir, fallbackSock)
	for _, wantPath := range []string{
		fallbackSock,
		filepath.Join(fallbackDir, "desktop-bridge.token"),
		fallbackDir,
		filepath.Join(stateDir, "desktop-bridge.sock"),
		filepath.Join(stateDir, "desktop-bridge.token"),
	} {
		if !slices.Contains(deniedPaths, wantPath) {
			t.Fatalf("DesktopBridgeDeniedPaths missing denied path %q in %v", wantPath, deniedPaths)
		}
	}
	if slices.Contains(deniedPaths, stateDir) {
		t.Fatalf("DesktopBridgeDeniedPaths must not block entire stateDir %q so runtime-homes stays usable", stateDir)
	}
	for _, wantSock := range []string{fallbackSock, filepath.Join(stateDir, "desktop-bridge.sock")} {
		if !slices.Contains(deniedSockets, wantSock) {
			t.Fatalf("DesktopBridgeDeniedPaths missing denied unix socket %q in %v", wantSock, deniedSockets)
		}
	}

	policy := StandardPolicy(root, filepath.Join(root, "ws"), filepath.Join(root, "tmp")).
		WithDesktopBridgeIsolation(stateDir, fallbackSock)
	if err := policy.Validate(); err != nil {
		t.Fatalf("WithDesktopBridgeIsolation.Validate: %v", err)
	}
	if !slices.Contains(policy.DeniedUnixSockets, fallbackSock) {
		t.Fatalf("policy.DeniedUnixSockets missing %q: %v", fallbackSock, policy.DeniedUnixSockets)
	}
	if !slices.Contains(policy.DeniedPaths, filepath.Join(fallbackDir, "desktop-bridge.token")) {
		t.Fatalf("policy.DeniedPaths missing desktop-bridge.token: %v", policy.DeniedPaths)
	}
}

func TestSandboxEnforcesReadOnlyManagedHooksAndBlocksSensitiveSSHRead(t *testing.T) {
	caps := Probe()
	if runtime.GOOS == "windows" {
		if !caps.Available || caps.Backend != BackendWindowsACLJob {
			t.Fatalf("expected Windows DACL sandbox backend on windows, got %+v", caps)
		}
		return
	}
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		if caps.Available {
			t.Fatalf("unexpected available sandbox on %s: %+v", runtime.GOOS, caps)
		}
		return
	}
	if !caps.Available {
		t.Skipf("OS sandbox unavailable in this environment: %s", caps.DegradedReason)
	}

	root := t.TempDir()
	fakeHome := filepath.Join(root, "fake-home")
	sshDir := filepath.Join(fakeHome, ".ssh")
	hookDir := filepath.Join(root, "managed-hooks")
	wsDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	for _, dir := range []string{sshDir, hookDir, wsDir, opTemp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	sshKey := filepath.Join(sshDir, "id_test")
	if err := os.WriteFile(sshKey, []byte("simulated-ssh-private-key-fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	hookFile := filepath.Join(hookDir, "hooks.json")
	if err := os.WriteFile(hookFile, []byte(`{"PreToolUse":[{"matcher":"*"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	wsFile := filepath.Join(wsDir, "README.md")
	if err := os.WriteFile(wsFile, []byte("# workspace\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	bridgeTokenFile := filepath.Join(stateDir, "desktop-bridge.token")
	if err := os.WriteFile(bridgeTokenFile, []byte(strings.Repeat("a", 64)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	bridgeSockDir, err := os.MkdirTemp("/tmp", "lxsb-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(bridgeSockDir) })
	bridgeSockPath := filepath.Join(bridgeSockDir, "desktop-bridge.sock")
	bridgeListener, err := net.Listen("unix", bridgeSockPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridgeListener.Close() })
	go func() {
		for {
			conn, acceptErr := bridgeListener.Accept()
			if acceptErr != nil {
				return
			}
			_ = conn.Close()
		}
	}()

	policy := ReadOnlySweepPolicy(fakeHome, wsDir, opTemp, hookDir).
		WithDesktopBridgeIsolation(stateDir, bridgeSockPath)
	req := sandboxProbeRequest{
		Policy:                  policy,
		ApplyInProcess:          runtime.GOOS == "linux",
		ManagedHookFile:         hookFile,
		ManagedHookDir:          hookDir,
		SensitiveKeyFile:        sshKey,
		WorkspaceDir:            wsDir,
		OperationTempDir:        opTemp,
		DesktopBridgeTokenFile:  bridgeTokenFile,
		DesktopBridgeSocketPath: bridgeSockPath,
		ExpectChmodDenied:       runtime.GOOS == "darwin",
	}
	encodedReq, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		cmd, err = WrapCommand(ctx, policy, exe, "-test.run=^TestSandboxHelperProcess$")
		if err != nil {
			t.Fatalf("WrapCommand(darwin): %v", err)
		}
	} else {
		cmd = exec.CommandContext(ctx, exe, "-test.run=^TestSandboxHelperProcess$")
	}
	cmd.Env = append(os.Environ(), "LINGER_SANDBOX_TEST_REQUEST="+string(encodedReq))

	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("sandbox probe subprocess failed: %v\noutput:\n%s", err, out)
	}

	var report sandboxProbeReport
	// Extract the JSON report line (go test may emit nothing before os.Exit(0)).
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &report); err != nil {
		t.Fatalf("decode probe report failed: %v\nraw:\n%s", err, out)
	}
	if report.ApplyErr != "" {
		t.Fatalf("sandbox ApplyCurrentProcess failed: %s", report.ApplyErr)
	}
	if report.ReadHookErr != "" {
		t.Fatalf("sandboxed process must be able to read managed hook file: %s", report.ReadHookErr)
	}
	if !report.WriteHookPerm {
		t.Fatalf("writing managed hook file must fail with EACCES/EPERM, got report=%+v", report)
	}
	if !report.CreateInHookPerm {
		t.Fatalf("creating file inside managed hook dir must fail with EACCES/EPERM, got report=%+v", report)
	}
	if runtime.GOOS == "darwin" && !report.ChmodHookPerm {
		t.Fatalf("chmod on managed hook file under Seatbelt must fail with EPERM, got report=%+v", report)
	}
	if !report.ReadSSHKeyPerm {
		t.Fatalf("reading simulated ~/.ssh/id_test must fail with EACCES/EPERM, got report=%+v", report)
	}
	if !report.ReadBridgeTokenPerm {
		t.Fatalf("reading desktop-bridge.token must fail with EACCES/EPERM, got report=%+v", report)
	}
	if runtime.GOOS == "darwin" && !report.DialBridgeSockPerm {
		t.Fatalf("dialing desktop-bridge.sock under Seatbelt must fail with EACCES/EPERM, got report=%+v", report)
	}
	if !report.WriteWorkspacePrm {
		t.Fatalf("writing to workspace in read_only_sweep must fail with EACCES/EPERM, got report=%+v", report)
	}
	if report.WriteOpTempErr != "" {
		t.Fatalf("writing to OperationTemp must succeed, got err=%s", report.WriteOpTempErr)
	}
}

func TestApplyAndRunHelperValidation(t *testing.T) {
	if _, err := Apply(nil, Policy{}, ApplyOptions{}); err == nil {
		t.Fatal("expected error for nil command")
	}
	if _, err := Apply(exec.Command("echo"), Policy{ReadOnlyPaths: []string{"relative/path"}}, ApplyOptions{}); err == nil {
		t.Fatal("expected error for relative read-only path")
	}

	if code := RunHelper(nil); code == 0 {
		t.Fatal("expected non-zero exit for empty RunHelper args")
	}
	if code := RunHelper([]string{"--policy-json", "not-valid-base64!!!", "--", "/bin/true"}); code == 0 {
		t.Fatal("expected non-zero exit for invalid base64 policy")
	}

	caps := Probe()
	if !caps.Available {
		t.Skipf("OS sandbox unavailable: %s", caps.DegradedReason)
	}

	root := t.TempDir()
	hookDir := filepath.Join(root, "hooks")
	if err := os.MkdirAll(hookDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hookFile := filepath.Join(hookDir, "hooks.json")
	if err := os.WriteFile(hookFile, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	policy := StandardPolicy(root, root, root, hookDir)

	switch runtime.GOOS {
	case "darwin":
		cmd := exec.Command("/usr/bin/true")
		applied, err := Apply(cmd, policy, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(darwin): %v", err)
		}
		if !applied.Enforced || applied.Backend != BackendSeatbelt {
			t.Fatalf("Apply(darwin) = %+v, want enforced seatbelt", applied)
		}
		if cmd.Path != "/usr/bin/sandbox-exec" {
			t.Fatalf("cmd.Path = %q, want /usr/bin/sandbox-exec", cmd.Path)
		}
	case "linux":
		if caps.Backend == BackendLandlock {
			cmd := exec.Command("/bin/true")
			applied, err := Apply(cmd, policy, ApplyOptions{
				HelperExecutable:   "/usr/local/bin/linger-computer-daemon",
				HelperLeadingArgs:  []string{"sandbox-exec"},
				RequireEnforcement: true,
			})
			if err != nil {
				t.Fatalf("Apply(linux/landlock): %v", err)
			}
			if !applied.Enforced || applied.Backend != BackendLandlock {
				t.Fatalf("Apply(linux/landlock) = %+v, want enforced landlock", applied)
			}
			if cmd.Path != "/usr/local/bin/linger-computer-daemon" || len(cmd.Args) < 5 || cmd.Args[1] != "sandbox-exec" || cmd.Args[2] != "--policy-json" {
				t.Fatalf("unexpected landlock helper cmd: path=%q args=%v", cmd.Path, cmd.Args)
			}
		}
	}
}

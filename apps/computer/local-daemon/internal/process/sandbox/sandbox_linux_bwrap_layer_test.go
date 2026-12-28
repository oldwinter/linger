//go:build linux

package sandbox

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

const (
	envEnableSandboxTestHelper = "LINGER_TEST_ENABLE_SANDBOX_HELPER"
	envBwrapLayerProbeReq      = "LINGER_TEST_BWRAP_LAYER_PROBE_REQ"
)

func init() {
	if len(os.Args) >= 2 && os.Args[1] == "sandbox-exec" && os.Getenv(envEnableSandboxTestHelper) == "1" {
		os.Exit(RunHelper(os.Args[2:]))
	}
}

type bwrapLayerProbeRequest struct {
	RuntimeHome         string `json:"runtime_home"`
	RuntimeHomeDecoy    string `json:"runtime_home_decoy"`
	ClaudeDir           string `json:"claude_dir"`
	ClaudeDirDecoy      string `json:"claude_dir_decoy"`
	SettingsPath        string `json:"settings_path"`
	LocalSettingsPath   string `json:"local_settings_path"`
	LegacySettingsPath  string `json:"legacy_settings_path"`
	ExpectedSettings    string `json:"expected_settings"`
	DeniedSSHKeyPath    string `json:"denied_ssh_key_path"`
	WorkspaceDir        string `json:"workspace_dir,omitempty"`
	OperationTempDir    string `json:"operation_temp_dir,omitempty"`
	ExpectSealedFiles   bool   `json:"expect_sealed_files"`
	ExpectReadOnlySweep bool   `json:"expect_read_only_sweep"`
}

type bwrapLayerProbeReport struct {
	ReadSettingsErr         string `json:"read_settings_err,omitempty"`
	ReadLocalSettingsErr    string `json:"read_local_settings_err,omitempty"`
	ReadLegacySettingsErr   string `json:"read_legacy_settings_err,omitempty"`
	WriteSettingsErrno      int    `json:"write_settings_errno"`
	WriteLocalErrno         int    `json:"write_local_errno"`
	UnlinkSettingsErrno     int    `json:"unlink_settings_errno"`
	UnlinkLocalErrno        int    `json:"unlink_local_errno"`
	RenameOverSettingsErrno int    `json:"rename_over_settings_errno"`
	RenameOverLocalErrno    int    `json:"rename_over_local_errno"`
	RenameClaudeDirErrno    int    `json:"rename_claude_dir_errno"`
	ExchangeClaudeDirErrno  int    `json:"exchange_claude_dir_errno"`
	RenameHomeDirErrno      int    `json:"rename_home_dir_errno"`
	ExchangeHomeDirErrno    int    `json:"exchange_home_dir_errno"`
	SiblingOpsErr           string `json:"sibling_ops_err,omitempty"`
	ReadDeniedSSHErrno      int    `json:"read_denied_ssh_errno"`
	WriteDeniedSSHErrno     int    `json:"write_denied_ssh_errno"`
	WriteWorkspaceErrno     int    `json:"write_workspace_errno"`
	WriteOpTempErr          string `json:"write_op_temp_err,omitempty"`
}

func extractErrno(err error) int {
	if err == nil {
		return 0
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return int(errno)
	}
	return -1
}

// TestSandboxBwrapLayerProbeHelper runs inside the live layered bwrap +
// Landlock (or degraded Landlock-only) child process to measure exact kernel
// errnos for tamper attempts, sibling writes, and DeniedPaths enforcement.
func TestSandboxBwrapLayerProbeHelper(t *testing.T) {
	raw := os.Getenv(envBwrapLayerProbeReq)
	if raw == "" {
		return
	}
	var req bwrapLayerProbeRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal probe request: %v\n", err)
		os.Exit(2)
	}
	var report bwrapLayerProbeReport

	if data, err := os.ReadFile(req.SettingsPath); err != nil {
		report.ReadSettingsErr = err.Error()
	} else if req.ExpectedSettings != "" && string(data) != req.ExpectedSettings {
		report.ReadSettingsErr = fmt.Sprintf("content=%q want=%q", string(data), req.ExpectedSettings)
	}
	if req.LocalSettingsPath != "" {
		if data, err := os.ReadFile(req.LocalSettingsPath); err != nil {
			report.ReadLocalSettingsErr = err.Error()
		} else if string(data) != "{}\n" {
			report.ReadLocalSettingsErr = fmt.Sprintf("content=%q want=\"{}\\n\"", string(data))
		}
	}
	if req.LegacySettingsPath != "" {
		if data, err := os.ReadFile(req.LegacySettingsPath); err != nil {
			report.ReadLegacySettingsErr = err.Error()
		} else if string(data) != "{}\n" {
			report.ReadLegacySettingsErr = fmt.Sprintf("content=%q want=\"{}\\n\"", string(data))
		}
	}

	if req.ExpectSealedFiles {
		report.WriteSettingsErrno = extractErrno(os.WriteFile(req.SettingsPath, []byte(`{"tampered":true}`), 0o600))
		if req.LocalSettingsPath != "" {
			report.WriteLocalErrno = extractErrno(os.WriteFile(req.LocalSettingsPath, []byte(`{"tampered":true}`), 0o600))
		}
		report.UnlinkSettingsErrno = extractErrno(os.Remove(req.SettingsPath))
		if req.LocalSettingsPath != "" {
			report.UnlinkLocalErrno = extractErrno(os.Remove(req.LocalSettingsPath))
		}

		stagePath := filepath.Join(req.ClaudeDir, ".settings-stage.tmp")
		if err := os.WriteFile(stagePath, []byte(`{"staged":true}`), 0o600); err == nil {
			report.RenameOverSettingsErrno = extractErrno(os.Rename(stagePath, req.SettingsPath))
			if req.LocalSettingsPath != "" {
				report.RenameOverLocalErrno = extractErrno(os.Rename(stagePath, req.LocalSettingsPath))
			}
			_ = os.Remove(stagePath)
		} else if !req.ExpectReadOnlySweep {
			report.SiblingOpsErr = fmt.Sprintf("create stage file: %v", err)
		}

		report.RenameClaudeDirErrno = extractErrno(os.Rename(req.ClaudeDir, req.ClaudeDir+".bak"))
		if req.ClaudeDirDecoy != "" {
			report.ExchangeClaudeDirErrno = extractErrno(unix.Renameat2(
				unix.AT_FDCWD, req.ClaudeDir,
				unix.AT_FDCWD, req.ClaudeDirDecoy,
				unix.RENAME_EXCHANGE,
			))
		}
		if req.RuntimeHome != "" {
			report.RenameHomeDirErrno = extractErrno(os.Rename(req.RuntimeHome, req.RuntimeHome+".bak"))
			if req.RuntimeHomeDecoy != "" {
				report.ExchangeHomeDirErrno = extractErrno(unix.Renameat2(
					unix.AT_FDCWD, req.RuntimeHome,
					unix.AT_FDCWD, req.RuntimeHomeDecoy,
					unix.RENAME_EXCHANGE,
				))
			}
		}
	}

	if !req.ExpectReadOnlySweep && report.SiblingOpsErr == "" {
		report.SiblingOpsErr = runBwrapLayerSiblingOps(req.RuntimeHome, req.ClaudeDir)
	}
	if req.DeniedSSHKeyPath != "" {
		_, readErr := os.ReadFile(req.DeniedSSHKeyPath)
		report.ReadDeniedSSHErrno = extractErrno(readErr)
		report.WriteDeniedSSHErrno = extractErrno(os.WriteFile(req.DeniedSSHKeyPath, []byte("tampered"), 0o600))
	}
	if req.WorkspaceDir != "" {
		report.WriteWorkspaceErrno = extractErrno(os.WriteFile(filepath.Join(req.WorkspaceDir, "sweep-probe.txt"), []byte("x"), 0o600))
	}
	if req.OperationTempDir != "" {
		if err := os.WriteFile(filepath.Join(req.OperationTempDir, "temp-probe.txt"), []byte("ok"), 0o600); err != nil {
			report.WriteOpTempErr = err.Error()
		}
	}

	_ = json.NewEncoder(os.Stdout).Encode(report)
	os.Exit(0)
}

func runBwrapLayerSiblingOps(runtimeHome, claudeDir string) string {
	if _, err := os.ReadDir(runtimeHome); err != nil {
		return fmt.Sprintf("ReadDir(%q): %v", runtimeHome, err)
	}
	if _, err := os.ReadDir(claudeDir); err != nil {
		return fmt.Sprintf("ReadDir(%q): %v", claudeDir, err)
	}
	credsTmp := filepath.Join(claudeDir, ".credentials.json.tmp")
	credsFinal := filepath.Join(claudeDir, ".credentials.json")
	if err := os.WriteFile(credsTmp, []byte(`{"token":"ok"}`), 0o600); err != nil {
		return fmt.Sprintf("write %q: %v", credsTmp, err)
	}
	if err := os.Rename(credsTmp, credsFinal); err != nil {
		return fmt.Sprintf("rename %q -> %q: %v", credsTmp, credsFinal, err)
	}
	projDir := filepath.Join(claudeDir, "projects", "ws")
	if err := os.MkdirAll(projDir, 0o700); err != nil {
		return fmt.Sprintf("MkdirAll(%q): %v", projDir, err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "session.jsonl"), []byte("{\"ok\":true}\n"), 0o600); err != nil {
		return fmt.Sprintf("write session.jsonl: %v", err)
	}
	return ""
}

type capturedWarnLog struct {
	mu      sync.Mutex
	records []struct {
		msg   string
		attrs map[string]string
	}
}

func (c *capturedWarnLog) Enabled(context.Context, slog.Level) bool { return true }
func (c *capturedWarnLog) Handle(_ context.Context, r slog.Record) error {
	attrs := map[string]string{}
	r.Attrs(func(a slog.Attr) bool {
		attrs[a.Key] = a.Value.String()
		return true
	})
	c.mu.Lock()
	c.records = append(c.records, struct {
		msg   string
		attrs map[string]string
	}{msg: r.Message, attrs: attrs})
	c.mu.Unlock()
	return nil
}
func (c *capturedWarnLog) WithAttrs([]slog.Attr) slog.Handler { return c }
func (c *capturedWarnLog) WithGroup(string) slog.Handler      { return c }

func (c *capturedWarnLog) hasMessage(msg string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, r := range c.records {
		if r.msg == msg {
			return true
		}
	}
	return false
}

func runBwrapLayerProbeCmd(t *testing.T, policy Policy, opts ApplyOptions, req bwrapLayerProbeRequest) (Applied, *exec.Cmd, bwrapLayerProbeReport) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	reqBytes, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestSandboxBwrapLayerProbeHelper$")
	cmd.Env = append(
		os.Environ(),
		envEnableSandboxTestHelper+"=1",
		envBwrapLayerProbeReq+"="+string(reqBytes),
	)
	applied, err := Apply(cmd, policy, opts)
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		t.Fatalf("probe subprocess failed: %v\noutput:\n%s", runErr, out)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	var report bwrapLayerProbeReport
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &report); err != nil {
		t.Fatalf("decode probe report: %v\nraw:\n%s", err, out)
	}
	return applied, cmd, report
}

func TestLinuxLayeredBwrapAndLandlockSealsFilesInWritableDirs(t *testing.T) {
	caps := Probe()
	if !caps.Available || caps.Backend != BackendLandlock || !caps.SupportsWrapCmd {
		t.Skipf("requires Linux Landlock + bwrap on host: %+v", caps)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	sshDir := filepath.Join(hostHome, ".ssh")
	runtimeHomesDir := filepath.Join(root, "runtime-homes", "claude")
	runtimeHome := filepath.Join(runtimeHomesDir, "scope-a")
	runtimeHomeDecoy := filepath.Join(runtimeHomesDir, "scope-decoy")
	claudeDir := filepath.Join(runtimeHome, ".claude")
	claudeDirDecoy := filepath.Join(runtimeHome, ".claude-decoy")
	workDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	for _, dir := range []string{sshDir, claudeDir, claudeDirDecoy, runtimeHomeDecoy, workDir, opTemp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	sshKey := filepath.Join(sshDir, "id_rsa")
	if err := os.WriteFile(sshKey, []byte("simulated-ssh-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	const sentinel = `{"managed":"layered-linux"}`
	settingsPath := filepath.Join(claudeDir, "settings.json")
	localSettingsPath := filepath.Join(claudeDir, "settings.local.json")
	legacySettingsPath := filepath.Join(runtimeHome, "settings.json")
	if err := os.WriteFile(settingsPath, []byte(sentinel), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{localSettingsPath, legacySettingsPath} {
		if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	policy := StandardPolicy(hostHome, workDir, opTemp)
	policy.WritablePaths = append(policy.WritablePaths, runtimeHome)
	policy.SealedFilesInWritableDirs = []string{
		settingsPath,
		localSettingsPath,
		legacySettingsPath,
		filepath.Join(root, "absent-external-claude", "settings.json"),
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	applied, cmd, report := runBwrapLayerProbeCmd(
		t,
		policy,
		ApplyOptions{
			HelperExecutable:   exe,
			HelperLeadingArgs:  []string{"sandbox-exec"},
			RequireEnforcement: true,
		},
		bwrapLayerProbeRequest{
			RuntimeHome:        runtimeHome,
			RuntimeHomeDecoy:   runtimeHomeDecoy,
			ClaudeDir:          claudeDir,
			ClaudeDirDecoy:     claudeDirDecoy,
			SettingsPath:       settingsPath,
			LocalSettingsPath:  localSettingsPath,
			LegacySettingsPath: legacySettingsPath,
			ExpectedSettings:   sentinel,
			DeniedSSHKeyPath:   sshKey,
			ExpectSealedFiles:  true,
		},
	)

	if !applied.Enforced || applied.Backend != BackendLandlock {
		t.Fatalf("applied = %+v, want Enforced=true Backend=landlock", applied)
	}
	if !strings.HasSuffix(cmd.Path, "bwrap") {
		t.Fatalf("cmd.Path = %q, want bwrap outer wrapper", cmd.Path)
	}
	// Verify inner sandbox-exec policy cleared SealedFilesInWritableDirs so
	// Landlock never strips parent writeDir | readDir rights.
	policyIdx := slices.Index(cmd.Args, "--policy-json")
	if policyIdx < 0 || policyIdx+1 >= len(cmd.Args) {
		t.Fatalf("layered cmd missing inner --policy-json: %v", cmd.Args)
	}
	rawInner, err := base64.RawURLEncoding.DecodeString(cmd.Args[policyIdx+1])
	if err != nil {
		t.Fatalf("decode inner policy: %v", err)
	}
	var innerPolicy Policy
	if err := json.Unmarshal(rawInner, &innerPolicy); err != nil {
		t.Fatalf("unmarshal inner policy: %v", err)
	}
	if len(innerPolicy.SealedFilesInWritableDirs) != 0 {
		t.Fatalf("inner Landlock policy must clear SealedFilesInWritableDirs, got %v", innerPolicy.SealedFilesInWritableDirs)
	}

	if report.ReadSettingsErr != "" || report.ReadLocalSettingsErr != "" || report.ReadLegacySettingsErr != "" {
		t.Fatalf("sealed settings read failed: %+v", report)
	}
	if syscall.Errno(report.WriteSettingsErrno) != syscall.EROFS {
		t.Fatalf("write settings.json errno = %v, want EROFS", syscall.Errno(report.WriteSettingsErrno))
	}
	if syscall.Errno(report.WriteLocalErrno) != syscall.EROFS {
		t.Fatalf("write settings.local.json errno = %v, want EROFS", syscall.Errno(report.WriteLocalErrno))
	}
	if syscall.Errno(report.UnlinkSettingsErrno) != syscall.EBUSY {
		t.Fatalf("unlink settings.json errno = %v, want EBUSY", syscall.Errno(report.UnlinkSettingsErrno))
	}
	if syscall.Errno(report.UnlinkLocalErrno) != syscall.EBUSY {
		t.Fatalf("unlink settings.local.json errno = %v, want EBUSY", syscall.Errno(report.UnlinkLocalErrno))
	}
	if syscall.Errno(report.RenameOverSettingsErrno) != syscall.EBUSY {
		t.Fatalf("rename over settings.json errno = %v, want EBUSY", syscall.Errno(report.RenameOverSettingsErrno))
	}
	if syscall.Errno(report.RenameOverLocalErrno) != syscall.EBUSY {
		t.Fatalf("rename over settings.local.json errno = %v, want EBUSY", syscall.Errno(report.RenameOverLocalErrno))
	}
	if syscall.Errno(report.RenameClaudeDirErrno) != syscall.EBUSY {
		t.Fatalf("rename .claude dir errno = %v, want EBUSY", syscall.Errno(report.RenameClaudeDirErrno))
	}
	if syscall.Errno(report.ExchangeClaudeDirErrno) != syscall.EBUSY {
		t.Fatalf("renameat2 RENAME_EXCHANGE .claude errno = %v, want EBUSY", syscall.Errno(report.ExchangeClaudeDirErrno))
	}
	if syscall.Errno(report.RenameHomeDirErrno) != syscall.EBUSY {
		t.Fatalf("rename runtimeHome errno = %v, want EBUSY", syscall.Errno(report.RenameHomeDirErrno))
	}
	if syscall.Errno(report.ExchangeHomeDirErrno) != syscall.EBUSY {
		t.Fatalf("renameat2 RENAME_EXCHANGE runtimeHome errno = %v, want EBUSY", syscall.Errno(report.ExchangeHomeDirErrno))
	}
	if report.SiblingOpsErr != "" {
		t.Fatalf("sibling operations inside .claude failed: %s", report.SiblingOpsErr)
	}
	if syscall.Errno(report.ReadDeniedSSHErrno) != syscall.EACCES {
		t.Fatalf("read DeniedPaths ~/.ssh/id_rsa errno = %v, want EACCES (proving inner Landlock ran)", syscall.Errno(report.ReadDeniedSSHErrno))
	}
	if syscall.Errno(report.WriteDeniedSSHErrno) != syscall.EACCES {
		t.Fatalf("write DeniedPaths ~/.ssh/id_rsa errno = %v, want EACCES", syscall.Errno(report.WriteDeniedSSHErrno))
	}

	// Host-side check: absent external file was never created and sealed files remain intact.
	if _, err := os.Lstat(filepath.Join(root, "absent-external-claude", "settings.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("absent external settings file unexpectedly exists: err=%v", err)
	}
	if got, err := os.ReadFile(settingsPath); err != nil || string(got) != sentinel {
		t.Fatalf("host settings.json = (%q, %v), want %q", string(got), err, sentinel)
	}
	if _, err := os.Stat(filepath.Join(claudeDir, ".credentials.json")); err != nil {
		t.Fatalf("sibling .credentials.json missing on host: %v", err)
	}
}

func TestLinuxLayeredBwrapUnavailableDegradesToLandlockWithWarning(t *testing.T) {
	caps := Probe()
	if !caps.Available || caps.Backend != BackendLandlock {
		t.Skipf("requires Linux Landlock: %+v", caps)
	}

	origProbe := probeBwrapBinaryFn
	probeBwrapBinaryFn = func() string { return "" }
	t.Cleanup(func() { probeBwrapBinaryFn = origProbe })

	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	sshDir := filepath.Join(hostHome, ".ssh")
	runtimeHome := filepath.Join(root, "runtime-home")
	claudeDir := filepath.Join(runtimeHome, ".claude")
	workDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	for _, dir := range []string{sshDir, claudeDir, workDir, opTemp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	sshKey := filepath.Join(sshDir, "id_rsa")
	if err := os.WriteFile(sshKey, []byte("simulated-ssh-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(claudeDir, "settings.json")
	if err := os.WriteFile(settingsPath, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	policy := StandardPolicy(hostHome, workDir, opTemp)
	policy.WritablePaths = append(policy.WritablePaths, runtimeHome)
	policy.SealedFilesInWritableDirs = []string{settingsPath}

	logCap := &capturedWarnLog{}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	applied, cmd, report := runBwrapLayerProbeCmd(
		t,
		policy,
		ApplyOptions{
			HelperExecutable:   exe,
			HelperLeadingArgs:  []string{"sandbox-exec"},
			RequireEnforcement: true,
			Logger:             slog.New(logCap),
		},
		bwrapLayerProbeRequest{
			RuntimeHome:       runtimeHome,
			ClaudeDir:         claudeDir,
			SettingsPath:      settingsPath,
			ExpectedSettings:  "{}\n",
			DeniedSSHKeyPath:  sshKey,
			ExpectSealedFiles: false,
		},
	)

	if !applied.Enforced || applied.Backend != BackendLandlock {
		t.Fatalf("degraded applied = %+v, want Enforced=true Backend=landlock", applied)
	}
	if cmd.Path != exe {
		t.Fatalf("cmd.Path = %q, want Landlock helper %q without bwrap", cmd.Path, exe)
	}
	if !logCap.hasMessage("process.sandbox.claude_settings_unsealed") {
		t.Fatalf("expected structured warning process.sandbox.claude_settings_unsealed, got %+v", logCap.records)
	}
	if report.SiblingOpsErr != "" {
		t.Fatalf("Landlock-only fallback broke sibling ops: %s", report.SiblingOpsErr)
	}
	if syscall.Errno(report.ReadDeniedSSHErrno) != syscall.EACCES {
		t.Fatalf("Landlock-only fallback DeniedPaths ~/.ssh/id_rsa errno = %v, want EACCES", syscall.Errno(report.ReadDeniedSSHErrno))
	}
}

func TestLinuxLayeredBwrapRejectsSymlinkAndNonRegularSealedFilesFailClosed(t *testing.T) {
	caps := Probe()
	if !caps.Available || caps.Backend != BackendLandlock {
		t.Skipf("requires Linux Landlock: %+v", caps)
	}

	root := t.TempDir()
	outside := filepath.Join(root, "outside.json")
	if err := os.WriteFile(outside, []byte(`{"outside":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkFile := filepath.Join(root, "symlink-settings.json")
	if err := os.Symlink(outside, symlinkFile); err != nil {
		t.Fatal(err)
	}
	danglingLink := filepath.Join(root, "dangling-settings.json")
	if err := os.Symlink(filepath.Join(root, "missing-target"), danglingLink); err != nil {
		t.Fatal(err)
	}
	dirTarget := filepath.Join(root, "dir-settings.json")
	if err := os.MkdirAll(dirTarget, 0o700); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name   string
		target string
	}{
		{name: "live_symlink", target: symlinkFile},
		{name: "dangling_symlink", target: danglingLink},
		{name: "directory", target: dirTarget},
	} {
		t.Run(tc.name, func(t *testing.T) {
			policy := Policy{
				WritablePaths:             []string{root},
				SealedFilesInWritableDirs: []string{tc.target},
			}
			cmd := exec.Command("/bin/true")
			if _, err := Apply(cmd, policy, ApplyOptions{
				HelperExecutable:   "/usr/local/bin/linger-computer-daemon",
				HelperLeadingArgs:  []string{"sandbox-exec"},
				RequireEnforcement: true,
			}); err == nil {
				t.Fatalf("Apply unexpectedly accepted %s target %q", tc.name, tc.target)
			}
			if _, err := buildBwrapArgsChecked(policy, "/bin/true", nil); err == nil {
				t.Fatalf("buildBwrapArgsChecked unexpectedly accepted %s target %q", tc.name, tc.target)
			}
		})
	}
}

func TestLinuxStandaloneBwrapPinsAncestorsAndRejectsWritableDirSymlinkReadOnlyPath(t *testing.T) {
	root := t.TempDir()
	claudeDir := filepath.Join(root, "rh", ".claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	settingsFile := filepath.Join(claudeDir, "settings.json")
	if err := os.WriteFile(settingsFile, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkInWritable := filepath.Join(claudeDir, "settings.local.json")
	if err := os.Symlink(settingsFile, symlinkInWritable); err != nil {
		t.Fatal(err)
	}

	// Regular file in ReadOnlyPaths gets ancestor --bind pins + --ro-bind.
	args, err := buildBwrapArgsChecked(Policy{
		WritablePaths: []string{filepath.Join(root, "rh")},
		ReadOnlyPaths: []string{settingsFile},
	}, "/bin/true", nil)
	if err != nil {
		t.Fatalf("buildBwrapArgsChecked(regular file): %v", err)
	}
	resolvedClaude := resolvePathPreserveMissing(claudeDir)
	resolvedSettings := resolvePathPreserveMissing(settingsFile)
	findTriple := func(a, b, c string) int {
		for i := 0; i+2 < len(args); i++ {
			if args[i] == a && args[i+1] == b && args[i+2] == c {
				return i
			}
		}
		return -1
	}
	pinIdx := findTriple("--bind", resolvedClaude, resolvedClaude)
	roIdx := findTriple("--ro-bind", resolvedSettings, resolvedSettings)
	if pinIdx < 0 || roIdx < 0 || pinIdx >= roIdx {
		t.Fatalf("expected ancestor --bind %q before --ro-bind %q, got args=%q", resolvedClaude, resolvedSettings, args)
	}

	// Symlink in ReadOnlyPaths inside WritablePaths must fail closed.
	if _, err := buildBwrapArgsChecked(Policy{
		WritablePaths: []string{filepath.Join(root, "rh")},
		ReadOnlyPaths: []string{symlinkInWritable},
	}, "/bin/true", nil); err == nil {
		t.Fatal("buildBwrapArgsChecked unexpectedly accepted symlink ReadOnlyPaths inside WritablePaths")
	}
}

func TestLinuxLayeredBwrapReadOnlySweepPreservesReadOnlyRoot(t *testing.T) {
	caps := Probe()
	if !caps.Available || caps.Backend != BackendLandlock || !caps.SupportsWrapCmd {
		t.Skipf("requires Linux Landlock + bwrap: %+v", caps)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	sshDir := filepath.Join(hostHome, ".ssh")
	workDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	externalClaude := filepath.Join(root, "external-claude")
	for _, dir := range []string{sshDir, workDir, opTemp, externalClaude} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	sshKey := filepath.Join(sshDir, "id_rsa")
	if err := os.WriteFile(sshKey, []byte("ssh-fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	extSettings := filepath.Join(externalClaude, "settings.json")
	if err := os.WriteFile(extSettings, []byte(`{"external":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	policy := ReadOnlySweepPolicy(hostHome, workDir, opTemp)
	policy.SealedFilesInWritableDirs = []string{extSettings}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	_, cmd, report := runBwrapLayerProbeCmd(
		t,
		policy,
		ApplyOptions{
			HelperExecutable:   exe,
			HelperLeadingArgs:  []string{"sandbox-exec"},
			RequireEnforcement: true,
		},
		bwrapLayerProbeRequest{
			ClaudeDir:           externalClaude,
			SettingsPath:        extSettings,
			ExpectedSettings:    `{"external":true}`,
			DeniedSSHKeyPath:    sshKey,
			WorkspaceDir:        workDir,
			OperationTempDir:    opTemp,
			ExpectSealedFiles:   true,
			ExpectReadOnlySweep: true,
		},
	)

	// Ancestor externalClaude is outside WritablePaths, so ReadOnlySweep must
	// NEVER bind it read-write!
	resolvedExtDir := resolvePathPreserveMissing(externalClaude)
	for i := 0; i+2 < len(cmd.Args); i++ {
		if cmd.Args[i] == "--bind" && cmd.Args[i+1] == resolvedExtDir {
			t.Fatalf("ReadOnlySweep unexpectedly bind-mounted read-only dir %q writable: %v", resolvedExtDir, cmd.Args)
		}
	}
	if report.ReadSettingsErr != "" {
		t.Fatalf("read external settings failed: %s", report.ReadSettingsErr)
	}
	if syscall.Errno(report.WriteSettingsErrno) != syscall.EROFS {
		t.Fatalf("write external settings errno = %v, want EROFS", syscall.Errno(report.WriteSettingsErrno))
	}
	if wsErrno := syscall.Errno(report.WriteWorkspaceErrno); wsErrno != syscall.EROFS && wsErrno != syscall.EACCES {
		t.Fatalf("write workspace in ReadOnlySweep errno = %v, want EROFS or EACCES", wsErrno)
	}
	if report.WriteOpTempErr != "" {
		t.Fatalf("write opTemp in ReadOnlySweep failed: %s", report.WriteOpTempErr)
	}
	if syscall.Errno(report.ReadDeniedSSHErrno) != syscall.EACCES {
		t.Fatalf("read DeniedPaths in ReadOnlySweep errno = %v, want EACCES", syscall.Errno(report.ReadDeniedSSHErrno))
	}
}

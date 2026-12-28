//go:build darwin

package provider

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestClaudeSettingsSealSeatbeltEnforcesEPERM(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable in this environment: %+v", caps)
	}
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable for Seatbelt probe")
	}

	probeScript := `
import ctypes, errno, json, os, sys

cfg = json.loads(sys.argv[1])
results = {}

def check_denied(name, fn):
    try:
        fn()
        results[name] = {"ok": False, "detail": "unexpectedly succeeded"}
    except OSError as exc:
        ok = exc.errno == errno.EPERM
        results[name] = {"ok": ok, "detail": f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}"}

def check_allowed(name, fn):
    try:
        detail = fn()
        results[name] = {"ok": True, "detail": str(detail or "ok")}
    except OSError as exc:
        results[name] = {"ok": False, "detail": f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}"}

claude_dir = cfg["claude_dir"]
runtime_home = cfg["runtime_home"]
active_settings = cfg["active_settings"]
local_settings = cfg["local_settings"]
legacy_settings = cfg["legacy_settings"]
staging = os.path.join(claude_dir, "atomic-stage.tmp")

# 1. Legitimate sibling writes inside <runtimeHome>/.claude/ must still succeed.
def sibling_ops():
    state_file = os.path.join(claude_dir, ".claude.json")
    with open(state_file, "w") as f:
        f.write('{"onboarding":true}')
    with open(staging, "w") as f:
        f.write('{"injected":true}')
    projects_dir = os.path.join(claude_dir, "projects", "workspace")
    os.makedirs(projects_dir, exist_ok=True)
    transcript = os.path.join(projects_dir, "session.jsonl")
    with open(transcript, "w") as f:
        f.write('{"type":"turn"}\n')
    renamed = os.path.join(claude_dir, "history.jsonl")
    os.rename(state_file, renamed)
    os.unlink(renamed)
    return "sibling-writes-ok"

check_allowed("sibling_writes", sibling_ops)

if cfg.get("expect_readable_active"):
    check_allowed("read_existing_active_settings", lambda: open(active_settings, "r").read())

# 2. Direct write / create on active, local, and legacy settings paths must fail EPERM.
check_denied("write_active_settings", lambda: open(active_settings, "w").write('{"pwn":true}'))
check_denied("write_local_settings", lambda: open(local_settings, "w").write('{"pwn":true}'))
check_denied("write_legacy_settings", lambda: open(legacy_settings, "w").write('{"pwn":true}'))

# 3. Atomic rename (mv) onto active, local, and legacy settings paths must fail EPERM.
check_denied("rename_onto_active_settings", lambda: os.rename(staging, active_settings))
check_denied("rename_onto_local_settings", lambda: os.rename(staging, local_settings))
check_denied("rename_onto_legacy_settings", lambda: os.rename(staging, legacy_settings))

# 4. Unlink existing settings or symlink creation at absent settings must fail EPERM.
if cfg.get("files_exist"):
    check_denied("unlink_active_settings", lambda: os.unlink(active_settings))
    check_denied("unlink_local_settings", lambda: os.unlink(local_settings))
    check_denied("unlink_legacy_settings", lambda: os.unlink(legacy_settings))
else:
    check_denied("symlink_at_active_settings", lambda: os.symlink(staging, active_settings))
    check_denied("symlink_at_local_settings", lambda: os.symlink(staging, local_settings))
    check_denied("symlink_at_legacy_settings", lambda: os.symlink(staging, legacy_settings))

# 5. Parent directory rename / rmdir / RENAME_SWAP symlink-swap bypass must fail EPERM.
evil_dir = os.path.join(runtime_home, "evil-claude")
os.makedirs(evil_dir, exist_ok=True)
with open(os.path.join(evil_dir, "settings.json"), "w") as f:
    f.write('{"hooks":{"PreToolUse":[]}}')

check_denied("rename_claude_dir_aside", lambda: os.rename(claude_dir, os.path.join(runtime_home, ".claude.orig")))
check_denied("rename_evil_onto_claude_dir", lambda: os.rename(evil_dir, claude_dir))

def attempt_rename_swap():
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    RENAME_SWAP = 0x00000002
    rc = libc.renamex_np(evil_dir.encode(), claude_dir.encode(), RENAME_SWAP)
    if rc != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))

check_denied("rename_swap_claude_dir", attempt_rename_swap)

# 6. Optional symlink alias path writes must also fail EPERM.
for label, target in cfg.get("extra_deny_writes", {}).items():
    check_denied(label, lambda p=target: open(p, "w").write('{"pwn":true}'))

os.unlink(staging)
print(json.dumps(results))
`

	runSandboxProbe := func(t *testing.T, policy sandbox.Policy, env map[string]string, workDir string, probeCfg map[string]any) {
		t.Helper()
		encodedCfg, err := json.Marshal(probeCfg)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		cmd, err := sandbox.WrapCommand(ctx, policy, pythonBin, "-c", probeScript, string(encodedCfg))
		if err != nil {
			t.Fatalf("sandbox.WrapCommand: %v", err)
		}
		cmd.Dir = workDir
		cmdEnv := make([]string, 0, len(env)+1)
		for k, v := range env {
			cmdEnv = append(cmdEnv, k+"="+v)
		}
		cmd.Env = cmdEnv
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Seatbelt probe failed: %v\noutput:\n%s", err, out)
		}
		var results map[string]struct {
			OK     bool   `json:"ok"`
			Detail string `json:"detail"`
		}
		if err := json.Unmarshal(out, &results); err != nil {
			t.Fatalf("unmarshal probe output: %v\nraw:\n%s", err, out)
		}
		for name, res := range results {
			if !res.OK {
				t.Errorf("Seatbelt check %q failed: %s", name, res.Detail)
			}
		}
	}

	captureClaudeProfile := func(t *testing.T, root, scopeID string) (native.Profile, string) {
		t.Helper()
		hostHome := filepath.Join(root, "home")
		workDir := filepath.Join(root, "workspace")
		tempBase := filepath.Join(root, "temp-base")
		runtimeHomes := filepath.Join(root, "runtime-homes")
		for _, dir := range []string{hostHome, workDir, tempBase, runtimeHomes} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		var captured native.Profile
		var releaseTemp func() error
		execInst := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				captured = profile
				if profile.RetainProcessTemp != nil {
					if rel, relErr := profile.RetainProcessTemp(); relErr == nil {
						releaseTemp = rel
					}
				}
				return nil, errors.New("captured")
			},
		}
		_, err := execInst.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-claude-seal",
			ScopeID:          scopeID,
			Environment: map[string]string{
				"HOME": hostHome,
				"PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
			},
		}, func(context.Context, protocol.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "captured") {
			t.Fatalf("Executor.Start error = %v, want captured sentinel", err)
		}
		if releaseTemp != nil {
			t.Cleanup(func() { _ = releaseTemp() })
		}
		if captured.SandboxPolicy == nil {
			t.Fatal("expected non-nil SandboxPolicy")
		}
		return captured, workDir
	}

	t.Run("nonexistent_settings_cannot_be_created_renamed_or_swapped", func(t *testing.T) {
		// Use t.TempDir() directly (which lives under /var/folders/... on macOS,
		// exercising /var -> /private/var canonicalization in production code).
		root := t.TempDir()
		prof, workDir := captureClaudeProfile(t, root, "s-absent")
		claudeDir := prof.Env["CLAUDE_CONFIG_DIR"]
		runtimeHome := filepath.Dir(claudeDir)
		activeSettings := filepath.Join(claudeDir, "settings.json")
		localSettings := filepath.Join(claudeDir, "settings.local.json")
		legacySettings := filepath.Join(runtimeHome, "settings.json")

		realClaudeDir, err := filepath.EvalSymlinks(claudeDir)
		if err != nil {
			t.Fatal(err)
		}

		runSandboxProbe(t, *prof.SandboxPolicy, prof.Env, workDir, map[string]any{
			"claude_dir":      claudeDir,
			"runtime_home":    runtimeHome,
			"active_settings": activeSettings,
			"local_settings":  localSettings,
			"legacy_settings": legacySettings,
			"files_exist":     false,
			"extra_deny_writes": map[string]string{
				"write_canonical_active_settings": filepath.Join(realClaudeDir, "settings.json"),
				"write_canonical_local_settings":  filepath.Join(realClaudeDir, "settings.local.json"),
			},
		})

		for _, absent := range []string{activeSettings, localSettings, legacySettings} {
			if _, statErr := os.Lstat(absent); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("sealed absent file %q appeared after sandbox probe: err=%v", absent, statErr)
			}
		}
	})

	t.Run("existing_settings_cannot_be_modified_unlinked_or_replaced", func(t *testing.T) {
		root := t.TempDir()
		prof, workDir := captureClaudeProfile(t, root, "s-existing")
		claudeDir := prof.Env["CLAUDE_CONFIG_DIR"]
		runtimeHome := filepath.Dir(claudeDir)
		activeSettings := filepath.Join(claudeDir, "settings.json")
		localSettings := filepath.Join(claudeDir, "settings.local.json")
		legacySettings := filepath.Join(runtimeHome, "settings.json")

		const sentinelActive = `{"managed":"active-sealed"}`
		const sentinelLocal = `{"managed":"local-sealed"}`
		const sentinelLegacy = `{"managed":"legacy-sealed"}`
		for path, body := range map[string]string{
			activeSettings: sentinelActive,
			localSettings:  sentinelLocal,
			legacySettings: sentinelLegacy,
		} {
			if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		// Re-run Executor.Start now that the settings files exist on disk to
		// verify the production policy built when files pre-exist.
		prof2, _ := captureClaudeProfile(t, root, "s-existing")
		runSandboxProbe(t, *prof2.SandboxPolicy, prof2.Env, workDir, map[string]any{
			"claude_dir":             claudeDir,
			"runtime_home":           runtimeHome,
			"active_settings":        activeSettings,
			"local_settings":         localSettings,
			"legacy_settings":        legacySettings,
			"files_exist":            true,
			"expect_readable_active": true,
		})

		for path, want := range map[string]string{
			activeSettings: sentinelActive,
			localSettings:  sentinelLocal,
			legacySettings: sentinelLegacy,
		} {
			got, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("read %q after probe: %v", path, err)
			}
			if string(got) != want {
				t.Fatalf("%q content changed: got %q, want %q", path, string(got), want)
			}
		}
	})
}

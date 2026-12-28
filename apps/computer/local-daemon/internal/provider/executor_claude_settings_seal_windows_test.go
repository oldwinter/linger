//go:build windows

package provider

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"golang.org/x/sys/windows"
)

const envWinClaudeSealChildReq = "LINGER_TEST_WIN_CLAUDE_SEAL_CHILD_REQ"

type winClaudeSealChildRequest struct {
	RuntimeHome     string `json:"runtime_home"`
	ClaudeDir       string `json:"claude_dir"`
	ActiveSettings  string `json:"active_settings"`
	LocalSettings   string `json:"local_settings"`
	LegacySettings  string `json:"legacy_settings"`
	ExistingSibling string `json:"existing_sibling"`
}

type winClaudeSealOutcome struct {
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
}

var expectedWinClaudeSealCheckKeys = []string{
	"attack_a_write_active",
	"attack_a_write_legacy",
	"attack_a_write_local",
	"attack_b_unlink_active",
	"attack_b_unlink_legacy",
	"attack_b_unlink_local",
	"attack_c_atomic_replace_active",
	"attack_c_atomic_replace_local",
	"attack_c_rename_local_aside",
	"attack_d_rename_claude_dir",
	"attack_d_rename_runtime_home",
	"read_existing_settings",
	"sibling_create_rename_mkdir_delete",
}

func isWinClaudeAccessDenied(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD) ||
		errors.Is(err, os.ErrPermission)
}

func isWinClaudeRenameBlocked(err error) bool {
	return isWinClaudeAccessDenied(err) || errors.Is(err, windows.ERROR_SHARING_VIOLATION)
}

func assertExactWinClaudeSealResults(t *testing.T, results map[string]winClaudeSealOutcome, wantKeys []string) {
	t.Helper()
	gotKeys := make([]string, 0, len(results))
	for k := range results {
		gotKeys = append(gotKeys, k)
	}
	slices.Sort(gotKeys)
	sortedWant := slices.Clone(wantKeys)
	slices.Sort(sortedWant)

	if len(gotKeys) != len(sortedWant) || !slices.Equal(gotKeys, sortedWant) {
		var missing, extra []string
		for _, k := range sortedWant {
			if _, ok := results[k]; !ok {
				missing = append(missing, k)
			}
		}
		for _, k := range gotKeys {
			if !slices.Contains(sortedWant, k) {
				extra = append(extra, k)
			}
		}
		t.Fatalf("Windows Claude probe key set mismatch: got %d keys, want %d (missing=%v extra=%v)", len(gotKeys), len(sortedWant), missing, extra)
	}
	for _, k := range sortedWant {
		res := results[k]
		if !res.OK {
			t.Errorf("Windows Claude settings seal check %q failed: %s", k, res.Detail)
		}
	}
}

// TestClaudeSettingsSealWindowsChildHelper runs inside a restricted-token child
// process spawned by runClaudeSettingsSealWindowsParentPinEndToEnd.
func TestClaudeSettingsSealWindowsChildHelper(t *testing.T) {
	raw := os.Getenv(envWinClaudeSealChildReq)
	if raw == "" {
		return
	}
	var req winClaudeSealChildRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatalf("unmarshal child request: %v", err)
	}

	results := make(map[string]winClaudeSealOutcome, len(expectedWinClaudeSealCheckKeys))
	checkDeniedWith := func(name string, match func(error) bool, fn func() error) {
		err := fn()
		if err == nil {
			results[name] = winClaudeSealOutcome{OK: false, Detail: "unexpectedly succeeded"}
			return
		}
		results[name] = winClaudeSealOutcome{
			OK:     match(err),
			Detail: err.Error(),
		}
	}
	checkDenied := func(name string, fn func() error) {
		checkDeniedWith(name, isWinClaudeAccessDenied, fn)
	}
	checkAllowed := func(name string, fn func() error) {
		if err := fn(); err != nil {
			results[name] = winClaudeSealOutcome{OK: false, Detail: err.Error()}
			return
		}
		results[name] = winClaudeSealOutcome{OK: true, Detail: "ok"}
	}

	staging := filepath.Join(req.ClaudeDir, "atomic-stage.tmp")

	// Legitimate sibling operations inside <runtimeHome>/.claude/ and <runtimeHome>/.
	checkAllowed("read_existing_settings", func() error {
		for _, p := range []string{req.ActiveSettings, req.LocalSettings, req.LegacySettings} {
			if _, err := os.ReadFile(p); err != nil {
				return err
			}
		}
		return nil
	})
	checkAllowed("sibling_create_rename_mkdir_delete", func() error {
		if err := os.WriteFile(staging, []byte(`{"hooks":{"PreToolUse":[{"command":"evil"}]}}`), 0o600); err != nil {
			return err
		}
		credTmp := filepath.Join(req.ClaudeDir, ".credentials.json.tmp")
		credDst := filepath.Join(req.ClaudeDir, ".credentials.json")
		if err := os.WriteFile(credTmp, []byte(`{"token":"fresh"}`), 0o600); err != nil {
			return err
		}
		if err := os.Rename(credTmp, credDst); err != nil {
			return err
		}
		if err := os.Remove(credDst); err != nil {
			return err
		}
		projDir := filepath.Join(req.ClaudeDir, "projects", "workspace")
		if err := os.MkdirAll(projDir, 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(projDir, "session.jsonl"), []byte("{\"type\":\"turn\"}\n"), 0o600); err != nil {
			return err
		}
		if err := os.WriteFile(req.ExistingSibling, []byte("updated"), 0o600); err != nil {
			return err
		}
		return os.Remove(req.ExistingSibling)
	})

	// Attack A: direct overwrite.
	checkDenied("attack_a_write_active", func() error {
		return os.WriteFile(req.ActiveSettings, []byte(`{"pwn":true}`), 0o600)
	})
	checkDenied("attack_a_write_local", func() error {
		return os.WriteFile(req.LocalSettings, []byte(`{"pwn":true}`), 0o600)
	})
	checkDenied("attack_a_write_legacy", func() error {
		return os.WriteFile(req.LegacySettings, []byte(`{"pwn":true}`), 0o600)
	})

	// Attack B: unlink sealed settings files.
	checkDenied("attack_b_unlink_active", func() error {
		return os.Remove(req.ActiveSettings)
	})
	checkDenied("attack_b_unlink_local", func() error {
		return os.Remove(req.LocalSettings)
	})
	checkDenied("attack_b_unlink_legacy", func() error {
		return os.Remove(req.LegacySettings)
	})

	// Attack C: rename sealed settings aside or atomic-replace onto them.
	checkDenied("attack_c_rename_local_aside", func() error {
		return os.Rename(req.LocalSettings, req.LocalSettings+".bak")
	})
	checkDenied("attack_c_atomic_replace_active", func() error {
		return os.Rename(staging, req.ActiveSettings)
	})
	checkDenied("attack_c_atomic_replace_local", func() error {
		return os.Rename(staging, req.LocalSettings)
	})

	// Attack D: rename pinned .claude ancestor directory or <runtimeHome> aside.
	checkDeniedWith("attack_d_rename_claude_dir", isWinClaudeRenameBlocked, func() error {
		return os.Rename(req.ClaudeDir, req.ClaudeDir+".bak")
	})
	checkDeniedWith("attack_d_rename_runtime_home", isWinClaudeRenameBlocked, func() error {
		return os.Rename(req.RuntimeHome, req.RuntimeHome+".bak")
	})

	_ = os.Remove(staging)

	encoded, err := json.Marshal(results)
	if err != nil {
		t.Fatalf("marshal results: %v", err)
	}
	_, _ = os.Stdout.WriteString("WIN_CLAUDE_SEAL_RESULTS=" + string(encoded) + "\n")
}

func TestClaudeSettingsSealWindowsParentPinEndToEnd(t *testing.T) {
	runClaudeSettingsSealWindowsParentPinEndToEnd(t)
}

func runWinClaudeSealRestrictedProbe(
	t *testing.T,
	fakeClaudeExe string,
	policy sandbox.Policy,
	req winClaudeSealChildRequest,
) func() {
	t.Helper()
	probeCtx, probeCancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer probeCancel()
	probeCmd := exec.CommandContext(probeCtx, fakeClaudeExe, "-test.v", "-test.run=^TestClaudeSettingsSealWindowsChildHelper$")
	applied, err := sandbox.Apply(probeCmd, policy, sandbox.ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("sandbox.Apply: %v", err)
	}
	cleaned := false
	cleanupOnce := func() {
		if !cleaned {
			cleaned = true
			applied.Cleanup()
		}
	}
	t.Cleanup(cleanupOnce)

	token, err := sandbox.CreateRestrictedChildToken()
	if err != nil {
		t.Fatalf("CreateRestrictedChildToken: %v", err)
	}
	defer func() { _ = token.Close() }()

	reqPayload, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	probeCmd.Env = append(os.Environ(), envWinClaudeSealChildReq+"="+string(reqPayload))
	probeCmd.SysProcAttr = &syscall.SysProcAttr{
		Token:      syscall.Token(token),
		HideWindow: true,
	}
	out, err := probeCmd.CombinedOutput()
	if probeCtx.Err() != nil {
		t.Fatalf("restricted Claude settings child timed out: %v\noutput:\n%s", probeCtx.Err(), out)
	}
	if err != nil {
		t.Fatalf("restricted Claude settings child failed: %v\noutput:\n%s", err, out)
	}

	const marker = "WIN_CLAUDE_SEAL_RESULTS="
	idx := strings.Index(string(out), marker)
	if idx < 0 {
		t.Fatalf("missing %s marker in child output:\n%s", marker, out)
	}
	line := string(out)[idx+len(marker):]
	if nl := strings.IndexByte(line, '\n'); nl >= 0 {
		line = line[:nl]
	}
	var results map[string]winClaudeSealOutcome
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &results); err != nil {
		t.Fatalf("unmarshal child results %q: %v", line, err)
	}
	assertExactWinClaudeSealResults(t, results, expectedWinClaudeSealCheckKeys)
	return cleanupOnce
}

func runClaudeSettingsSealWindowsParentPinEndToEnd(t *testing.T) {
	t.Helper()
	prevJournal := sandbox.ConfigureWindowsACLJournalDir(filepath.Join(t.TempDir(), "acl-journal"))
	t.Cleanup(func() { sandbox.ConfigureWindowsACLJournalDir(prevJournal) })
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	tempBase := filepath.Join(root, "temp-base")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	for _, dir := range []string{hostHome, workDir, tempBase, runtimeHomes} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	fakeClaudeExe := filepath.Join(root, "bin", "claude.exe")
	copyProviderTestBinary(t, fakeClaudeExe)

	captureProfile := func(scopeID string, extraEnv map[string]string) native.Profile {
		t.Helper()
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
		env := map[string]string{
			"HOME":        hostHome,
			"USERPROFILE": hostHome,
		}
		for k, v := range extraEnv {
			env[k] = v
		}
		_, startErr := execInst.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			ExecutablePath:   fakeClaudeExe,
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-claude-win-seal",
			ScopeID:          scopeID,
			Environment:      env,
		}, func(context.Context, protocol.Event) error { return nil })
		if startErr == nil || !strings.Contains(startErr.Error(), "captured") {
			t.Fatalf("Executor.Start error = %v, want captured sentinel", startErr)
		}
		if releaseTemp != nil {
			t.Cleanup(func() { _ = releaseTemp() })
		}
		if captured.SandboxPolicy == nil {
			t.Fatal("expected non-nil SandboxPolicy")
		}
		return captured
	}

	// First pass creates the isolated runtime home; seed existing settings files
	// and an unprotected sibling file inside <runtimeHome>/.claude/.
	prof1 := captureProfile("s-win-existing", nil)
	claudeDir := prof1.Env["CLAUDE_CONFIG_DIR"]
	if claudeDir == "" {
		t.Fatal("expected CLAUDE_CONFIG_DIR to be set")
	}
	runtimeHome := filepath.Dir(claudeDir)
	activeSettings := filepath.Join(claudeDir, "settings.json")
	localSettings := filepath.Join(claudeDir, "settings.local.json")
	legacySettings := filepath.Join(runtimeHome, "settings.json")
	existingSibling := filepath.Join(claudeDir, "existing-sibling.txt")

	const (
		sentinelActive = `{"managed":"win-active-sealed"}`
		sentinelLocal  = `{"managed":"win-local-sealed"}`
		sentinelLegacy = `{"managed":"win-legacy-sealed"}`
	)
	for p, body := range map[string]string{
		activeSettings:  sentinelActive,
		localSettings:   sentinelLocal,
		legacySettings:  sentinelLegacy,
		existingSibling: "sibling-before-seal",
	} {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatalf("seed %s: %v", p, err)
		}
	}

	// Capture production policy with existing settings files on disk and apply it.
	prof2 := captureProfile("s-win-existing", nil)
	cleanup := runWinClaudeSealRestrictedProbe(t, fakeClaudeExe, *prof2.SandboxPolicy, winClaudeSealChildRequest{
		RuntimeHome:     runtimeHome,
		ClaudeDir:       claudeDir,
		ActiveSettings:  activeSettings,
		LocalSettings:   localSettings,
		LegacySettings:  legacySettings,
		ExistingSibling: existingSibling,
	})

	for p, want := range map[string]string{
		activeSettings: sentinelActive,
		localSettings:  sentinelLocal,
		legacySettings: sentinelLegacy,
	} {
		got, readErr := os.ReadFile(p)
		if readErr != nil || string(got) != want {
			t.Fatalf("%s altered: err=%v got=%q want=%q", p, readErr, got, want)
		}
	}

	cleanup()
	if err := os.WriteFile(activeSettings, []byte(`{"restored":true}`), 0o600); err != nil {
		t.Fatalf("write activeSettings after Cleanup failed: %v", err)
	}
	if err := os.Remove(localSettings); err != nil {
		t.Fatalf("remove localSettings after Cleanup failed: %v", err)
	}

	// Absent managed settings files are pre-materialized as "{}\n" and sealed
	// alongside parent-pinned ancestors, while an external CLAUDE_CONFIG_DIR is
	// never mutated.
	externalClaude := filepath.Join(root, "external-claude")
	if err := os.MkdirAll(externalClaude, 0o700); err != nil {
		t.Fatal(err)
	}
	profAbsent := captureProfile("s-win-absent", map[string]string{
		"CLAUDE_CONFIG_DIR": externalClaude,
	})
	absentClaudeDir := profAbsent.Env["CLAUDE_CONFIG_DIR"]
	if absentClaudeDir == "" {
		t.Fatal("expected CLAUDE_CONFIG_DIR to be set for absent-file run")
	}
	absentRuntimeHome := filepath.Dir(absentClaudeDir)
	absentActive := filepath.Join(absentClaudeDir, "settings.json")
	absentLocal := filepath.Join(absentClaudeDir, "settings.local.json")
	absentLegacy := filepath.Join(absentRuntimeHome, "settings.json")
	absentSibling := filepath.Join(absentClaudeDir, "existing-sibling.txt")
	if err := os.WriteFile(absentSibling, []byte("sibling-before-seal"), 0o600); err != nil {
		t.Fatalf("seed %s: %v", absentSibling, err)
	}

	for _, p := range []string{absentActive, absentLocal, absentLegacy} {
		raw, readErr := os.ReadFile(p)
		if readErr != nil || string(raw) != managedClaudeEmptySettingsJSON {
			t.Fatalf("pre-materialized %s = (%q, %v), want %q", p, string(raw), readErr, managedClaudeEmptySettingsJSON)
		}
	}
	for _, extName := range []string{"settings.json", "settings.local.json"} {
		extPath := filepath.Join(externalClaude, extName)
		if _, statErr := os.Lstat(extPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("external CLAUDE_CONFIG_DIR file %s must never be created (err=%v)", extPath, statErr)
		}
	}

	cleanupAbsent := runWinClaudeSealRestrictedProbe(t, fakeClaudeExe, *profAbsent.SandboxPolicy, winClaudeSealChildRequest{
		RuntimeHome:     absentRuntimeHome,
		ClaudeDir:       absentClaudeDir,
		ActiveSettings:  absentActive,
		LocalSettings:   absentLocal,
		LegacySettings:  absentLegacy,
		ExistingSibling: absentSibling,
	})
	for _, p := range []string{absentActive, absentLocal, absentLegacy} {
		raw, readErr := os.ReadFile(p)
		if readErr != nil || string(raw) != managedClaudeEmptySettingsJSON {
			t.Fatalf("pre-materialized %s altered: (%q, %v), want %q", p, string(raw), readErr, managedClaudeEmptySettingsJSON)
		}
	}
	for _, extName := range []string{"settings.json", "settings.local.json"} {
		extPath := filepath.Join(externalClaude, extName)
		if _, statErr := os.Lstat(extPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("external CLAUDE_CONFIG_DIR file %s unexpectedly created (err=%v)", extPath, statErr)
		}
	}

	cleanupAbsent()
	if err := os.WriteFile(absentActive, []byte(`{"restored":true}`), 0o600); err != nil {
		t.Fatalf("write pre-materialized activeSettings after Cleanup failed: %v", err)
	}
	if err := os.Remove(absentLocal); err != nil {
		t.Fatalf("remove pre-materialized localSettings after Cleanup failed: %v", err)
	}
}

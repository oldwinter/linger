//go:build darwin

package native

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityReadOnlySweepSeatbeltProfileOrdering(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	hookDir := filepath.Join(root, "hooks")
	opTemp := filepath.Join(root, "op-temp")
	realRuntimeHome := filepath.Join(root, "runtime-home")
	realAppData := localworkspace.AntigravityAppDataDir(realRuntimeHome)
	for _, dir := range []string{workDir, hookDir, opTemp, realAppData} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range antigravityBootstrapFiles {
		if err := os.WriteFile(filepath.Join(realAppData, name), []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	env, err := prepareAntigravityLaunchEnv(t.Context(), Profile{
		SandboxPolicy: &sandbox.Policy{
			ReadOnlySweep: true,
			ReadOnlyPaths: []string{workDir, realRuntimeHome},
			WritablePaths: []string{opTemp},
		},
	}, RunSpec{
		Dir:         workDir,
		RuntimeHome: realRuntimeHome,
	}, hookDir, []string{"--add-dir", hookDir})
	if err != nil {
		t.Fatalf("prepareAntigravityLaunchEnv: %v", err)
	}
	t.Cleanup(func() {
		if env.cleanup != nil {
			_ = env.cleanup()
		}
	})

	profile, err := sandbox.BuildSeatbeltProfile(*env.sandboxPolicy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}
	if !strings.Contains(profile, "(deny file-write*)") {
		t.Fatalf("Seatbelt profile missing global (deny file-write*):\n%s", profile)
	}
	resolvedOpTemp := canonicalAntigravityPath(opTemp)
	allowClause := fmt.Sprintf("(subpath %q)", resolvedOpTemp)
	allowIdx := strings.Index(profile, allowClause)
	if allowIdx < 0 {
		t.Fatalf("Seatbelt profile missing writable opTemp clause %s:\n%s", allowClause, profile)
	}

	sweepAppData := localworkspace.AntigravityAppDataDir(env.runtimeHome)
	mustDenyAfterAllow := []string{workDir, hookDir, realRuntimeHome}
	for _, name := range antigravityBootstrapFiles {
		mustDenyAfterAllow = append(mustDenyAfterAllow, filepath.Join(sweepAppData, name))
	}
	mustDenyAfterAllow = append(mustDenyAfterAllow, filepath.Join(sweepAppData, localworkspace.AntigravityCacheDir, localworkspace.AntigravityKeyringUnavailableFile))
	for _, rawPath := range mustDenyAfterAllow {
		resolved := canonicalAntigravityPath(rawPath)
		denyClause := fmt.Sprintf("(deny file-write* (subpath %q) (literal %q))", resolved, resolved)
		denyIdx := strings.Index(profile, denyClause)
		if denyIdx < 0 {
			t.Fatalf("Seatbelt profile missing deny clause %s:\n%s", denyClause, profile)
		}
		if denyIdx <= allowIdx {
			t.Fatalf("Seatbelt last-match-wins violated: deny clause %s (idx %d) appeared before allow opTemp (idx %d)", denyClause, denyIdx, allowIdx)
		}
	}

	if _, statErr := os.Stat("/usr/bin/sandbox-exec"); statErr == nil {
		out, runErr := exec.Command("/usr/bin/sandbox-exec", "-p", profile, "/usr/bin/true").CombinedOutput()
		if runErr != nil && !strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
			t.Fatalf("sandbox-exec rejected generated SBPL profile: %v\noutput:\n%s\nprofile:\n%s", runErr, out, profile)
		}
	}
}

func TestAntigravityReadOnlySweepKeychainProjectedDeniesRealRuntimeHomeReadAndWrite(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable: %+v", caps)
	}
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable for live Seatbelt assertion")
	}

	const projectedPayload = `{"auth_method":"consumer","token":{"access_token":"test-access-sweep-kc","refresh_token":"test-refresh-sweep-kc","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}}`
	restore := localworkspace.SetAntigravityKeychainLaunchSecretReaderForTest(func(context.Context) ([]byte, error) {
		return []byte("go-keyring-base64:" + base64.StdEncoding.EncodeToString([]byte(projectedPayload)) + "\n"), nil
	})
	t.Cleanup(restore)

	root := t.TempDir()
	userHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	hookDir := filepath.Join(root, "hooks")
	opTemp := filepath.Join(root, "op-temp")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	keychainDB := filepath.Join(userHome, "Library", "Keychains", "login.keychain-db")
	for _, dir := range []string{userHome, workDir, hookDir, opTemp, runtimeHomes, filepath.Dir(keychainDB)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(keychainDB, []byte("synthetic-keychain-db"), 0o600); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{"HOME": userHome}
	prepared, err := localworkspace.PrepareAntigravityRuntimeHomeWithOptions(
		t.Context(),
		runtimeHomes,
		env,
		localworkspace.RuntimeHomeIdentity{
			TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: "sweep-deny-rh", ProviderType: "antigravity",
		},
		nil,
		localworkspace.AntigravityRuntimeHomeOptions{UseHostKeychain: true},
	)
	if err != nil {
		t.Fatalf("PrepareAntigravityRuntimeHomeWithOptions: %v", err)
	}
	realRuntimeHome := prepared.Path
	if err := prepared.Close(); err != nil {
		t.Fatal(err)
	}
	realTokenPath := filepath.Join(localworkspace.AntigravityAppDataDir(realRuntimeHome), "antigravity-oauth-token")
	if got, readErr := os.ReadFile(realTokenPath); readErr != nil || string(got) != projectedPayload {
		t.Fatalf("real RuntimeHome projected token missing: %q err=%v", string(got), readErr)
	}

	useHostKeychain := true
	launchEnv, err := prepareAntigravityLaunchEnv(t.Context(), Profile{
		Env:                        env,
		TempBase:                   root,
		AntigravityUseHostKeychain: &useHostKeychain,
		SandboxPolicy: &sandbox.Policy{
			ReadOnlySweep: true,
			ReadOnlyPaths: []string{workDir, realRuntimeHome},
			WritablePaths: []string{opTemp},
			DeniedPaths:   sandbox.DefaultSensitivePaths(userHome),
		},
	}, RunSpec{
		Dir:         workDir,
		RuntimeHome: realRuntimeHome,
	}, hookDir, []string{"--add-dir", hookDir})
	if err != nil {
		t.Fatalf("prepareAntigravityLaunchEnv: %v", err)
	}
	t.Cleanup(func() {
		if launchEnv.cleanup != nil {
			_ = launchEnv.cleanup()
		}
	})

	sbpl, err := sandbox.BuildSeatbeltProfile(*launchEnv.sandboxPolicy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}
	resolvedOpTemp := canonicalAntigravityPath(opTemp)
	resolvedRealHome := canonicalAntigravityPath(realRuntimeHome)
	allowIdx := strings.Index(sbpl, fmt.Sprintf("(allow file-write* (subpath %q) (literal %q))", resolvedOpTemp, resolvedOpTemp))
	denyRHIdx := strings.Index(sbpl, fmt.Sprintf("(deny file-read* file-write* (subpath %q))", resolvedRealHome))
	if allowIdx < 0 || denyRHIdx < 0 || denyRHIdx <= allowIdx {
		t.Fatalf("expected DeniedPaths rule for realRuntimeHome after WritablePaths opTemp allow (allowIdx=%d, denyRHIdx=%d):\n%s", allowIdx, denyRHIdx, sbpl)
	}

	ephemeralTokenPath := filepath.Join(launchEnv.storeRoot, "antigravity-oauth-token")
	probe := `
import errno, json, os, sys
ephemeral_tok, real_tok, real_escape, keychain_db = sys.argv[1:5]
res = {}
with open(ephemeral_tok, "r", encoding="utf-8") as f:
    res["ephemeral_read"] = f.read()
for label, fn in [
    ("ephemeral_write_eperm", lambda: open(ephemeral_tok, "a").write("x")),
    ("real_read_eperm", lambda: open(real_tok, "r").read()),
    ("real_write_eperm", lambda: open(real_escape, "w").write("x")),
    ("keychain_read_eperm", lambda: open(keychain_db, "r").read()),
]:
    try:
        fn()
        res[label] = False
    except OSError as exc:
        res[label] = exc.errno in (errno.EPERM, errno.EACCES, errno.EROFS)
print(json.dumps(res))
`
	cmd, err := sandbox.WrapCommand(
		t.Context(),
		*launchEnv.sandboxPolicy,
		pythonBin,
		"-c", probe,
		ephemeralTokenPath,
		realTokenPath,
		filepath.Join(realRuntimeHome, "escape.txt"),
		keychainDB,
	)
	if err != nil {
		t.Fatalf("sandbox.WrapCommand: %v", err)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("live sandbox-exec sweep probe failed: %v\noutput:\n%s", err, string(out))
	}
	var got struct {
		EphemeralRead       string `json:"ephemeral_read"`
		EphemeralWriteEPERM bool   `json:"ephemeral_write_eperm"`
		RealReadEPERM       bool   `json:"real_read_eperm"`
		RealWriteEPERM      bool   `json:"real_write_eperm"`
		KeychainReadEPERM   bool   `json:"keychain_read_eperm"`
	}
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("unmarshal probe output %q: %v", string(out), err)
	}
	if got.EphemeralRead != projectedPayload {
		t.Fatalf("sweep child read ephemeral token = %q, want %q", got.EphemeralRead, projectedPayload)
	}
	if !got.EphemeralWriteEPERM {
		t.Fatalf("sweep child was allowed to modify staged ephemeral token: %+v", got)
	}
	if !got.RealReadEPERM {
		t.Fatalf("sweep child was allowed to READ real RuntimeHome projected token: %+v", got)
	}
	if !got.RealWriteEPERM {
		t.Fatalf("sweep child was allowed to WRITE real RuntimeHome: %+v", got)
	}
	if !got.KeychainReadEPERM {
		t.Fatalf("sweep child was allowed to READ ~/Library/Keychains/login.keychain-db: %+v", got)
	}
}

func TestAntigravityResidentShapeKeychainModeNeverReadsHostOAuthFile(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "security"), []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)

	userHome := t.TempDir()
	env := map[string]string{
		"HOME":             userHome,
		"ORCA_CLI_COMMAND": filepath.Join(bin, "missing-orca"),
	}
	sourceDir := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	useHostKeychain := true
	profile := Profile{
		Env:                        env,
		AntigravityUseHostKeychain: &useHostKeychain,
	}
	spec := RunSpec{Dir: t.TempDir(), RuntimeHome: t.TempDir()}

	shapeAbsent := antigravityShapeFor("/usr/local/bin/agy", profile, spec, "", "", false)
	tokenPath := filepath.Join(sourceDir, "antigravity-oauth-token")
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"test-access-poison","refresh_token":"test-refresh-poison"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	shapePresent := antigravityShapeFor("/usr/local/bin/agy", profile, spec, "", "", false)
	if shapePresent.auth != shapeAbsent.auth {
		t.Fatalf("resident Keychain shape depended on host OAuth file: %q vs %q", shapePresent.auth, shapeAbsent.auth)
	}
	if err := os.Remove(tokenPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(tokenPath, 0o700); err != nil {
		t.Fatal(err)
	}
	shapeDir := antigravityShapeFor("/usr/local/bin/agy", profile, spec, "", "", false)
	if shapeDir.auth != shapeAbsent.auth {
		t.Fatalf("resident Keychain shape read directory at host OAuth path: %q vs %q", shapeDir.auth, shapeAbsent.auth)
	}
}

package dshplugins

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// hostSecretCanaries defines 10 distinct classes of synthetic host credentials,
// internal tokens, agent sockets, and runtime injection variables (exceeding
// the 8-class C9-3 contract) that MUST have 0 leaked bytes inside any DeepSeek
// extension subprocess (`dsh plugin add/remove` and `ProbeProfileStdoutPurity`).
func hostSecretCanaries() map[string]string {
	return map[string]string{
		// Class 1: Cloud IAM / provider credentials.
		"AWS_ACCESS_KEY_ID":              "canary-aws-access-key-001",
		"AWS_SECRET_ACCESS_KEY":          "canary-aws-secret-key-001",
		"AWS_SESSION_TOKEN":              "canary-aws-session-tok-001",
		"GOOGLE_APPLICATION_CREDENTIALS": "/tmp/canary-gcp-service-account-001.json",
		// Class 2: VCS / Git tokens.
		"GITHUB_TOKEN": "canary-github-token-002",
		"GH_TOKEN":     "canary-gh-cli-token-002",
		"GITLAB_TOKEN": "canary-gitlab-token-002",
		// Class 3: LLM API keys (including DEEPSEEK_API_KEY which extensions never need).
		"OPENAI_API_KEY":       "canary-openai-key-003",
		"ANTHROPIC_API_KEY":    "canary-anthropic-key-003",
		"GEMINI_API_KEY":       "canary-gemini-key-003",
		"AZURE_OPENAI_API_KEY": "canary-azure-key-003",
		"DEEPSEEK_API_KEY":     "canary-deepseek-key-003",
		// Class 4: Package registry auth tokens.
		"NPM_TOKEN":             "canary-npm-registry-token-004",
		"NODE_AUTH_TOKEN":       "canary-node-auth-token-004",
		"PYPI_TOKEN":            "canary-pypi-token-004",
		"NPM_CONFIG__AUTHTOKEN": "canary-npm-config-token-004",
		// Class 5: Internal LingerX / TeamHub / Gateway tokens.
		"LINGER_TEAMHUB_TOKEN":        "canary-linger-teamhub-token-005",
		"LINGER_AGENT_TOKEN":          "canary-linger-agent-token-005",
		"LINGER_RUN_TOKEN":            "canary-linger-run-token-005",
		"LINGER_RUNNER_TOKEN":         "canary-linger-runner-token-005",
		"LINGER_GATEWAY_API_KEY":      "canary-linger-gateway-key-005",
		"LINGER_DESKTOP_BRIDGE_TOKEN": "canary-linger-desktop-bridge-005",
		"TEAMHUB_AUTH_TOKEN":          "canary-teamhub-auth-token-005",
		// Class 6: Database & SaaS secrets.
		"DATABASE_URL":      "postgres://user:canary-db-pass-006@db.example.invalid/app",
		"POSTGRES_PASSWORD": "canary-pg-password-006",
		"STRIPE_SECRET_KEY": "canary-stripe-secret-006",
		"SLACK_BOT_TOKEN":   "canary-slack-bot-token-006",
		// Class 7: Host SSH / GPG sockets & proxy URL with embedded credentials.
		"SSH_AUTH_SOCK":  "/tmp/canary-ssh-agent-007.sock",
		"GPG_AGENT_INFO": "/tmp/canary-gpg-agent-007:1:1",
		"HTTPS_PROXY":    "http://proxyuser:canary-proxy-pass-007@proxy.corp.invalid:8080",
		// Class 8: Dynamic loader / Node / Git execution hijack variables.
		"LD_PRELOAD":            "/tmp/canary-ld-preload-008.so",
		"DYLD_INSERT_LIBRARIES": "/tmp/canary-dyld-inject-008.dylib",
		"NODE_OPTIONS":          "--require /tmp/canary-node-hook-008.js",
		"GIT_ASKPASS":           "/tmp/canary-git-askpass-008.sh",
		"GIT_SSH_COMMAND":       "ssh -i /tmp/canary-ssh-key-008",
		"GIT_CONFIG_PARAMETERS": "'credential.helper=/tmp/canary-git-helper-008'",
		// Class 9: Arbitrary custom secret proving default-deny allowlist (not a fixed denylist).
		"CORP_CUSTOM_VAULT_SECRET": "canary-custom-vault-secret-009",
		// Class 10: Dangerous DSH override.
		"DSH_PERMISSION_MODE": "danger-full-access",
	}
}

func assertZeroCanaryLeaks(t *testing.T, dumpedEnv string, hostHome string, canaries map[string]string) {
	t.Helper()
	for k, v := range canaries {
		if strings.Contains(dumpedEnv, v) {
			t.Fatalf("SECURITY FAILURE: canary value for %s (%q) leaked into extension subprocess env", k, v)
		}
		if strings.Contains(dumpedEnv, "\n"+k+"=") || strings.HasPrefix(dumpedEnv, k+"=") {
			t.Fatalf("SECURITY FAILURE: blocked env key %s present in extension subprocess env", k)
		}
	}
	if hostHome != "" && strings.Contains(dumpedEnv, "HOME="+hostHome) {
		t.Fatalf("SECURITY FAILURE: host HOME=%q leaked directly into extension subprocess env", hostHome)
	}
}

func TestC93ExtensionSubprocessRealEnvCanaryZeroLeak(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture captures full subprocess environment")
	}

	tmp := t.TempDir()
	hostHome := filepath.Join(tmp, "real-host-home")
	if err := os.MkdirAll(hostHome, 0o700); err != nil {
		t.Fatal(err)
	}
	// Plant host secret files that isolated HOME must shield from subprocesses.
	_ = os.WriteFile(filepath.Join(hostHome, ".npmrc"), []byte("//registry.npmjs.org/:_authToken=canary-host-npmrc-010\n"), 0o600)
	_ = os.WriteFile(filepath.Join(hostHome, ".gitconfig"), []byte("[credential]\n\thelper = store\n"), 0o600)

	canaries := hostSecretCanaries()
	hostEnv := map[string]string{
		"PATH":       "/usr/bin:/bin",
		"HOME":       hostHome,
		"LANG":       "en_US.UTF-8",
		"HTTP_PROXY": "http://proxy.corp.invalid:8080",
	}
	for k, v := range canaries {
		hostEnv[k] = v
	}

	// 1. Real subprocess check for ProbeProfileStdoutPurity (executes untrusted extension code).
	probeCapture := filepath.Join(tmp, "probe-env.txt")
	probeBin := filepath.Join(tmp, "fake-dsh-probe-env.sh")
	probeScript := fmt.Sprintf(`#!/bin/sh
env > %q
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"env-check-sess"}}\n'
      exit 0
      ;;
  esac
done
`, probeCapture)
	if err := os.WriteFile(probeBin, []byte(probeScript), 0o700); err != nil {
		t.Fatal(err)
	}

	profileDir := filepath.Join(tmp, "profile")
	if err := seedEmptyProfileDir(profileDir); err != nil {
		t.Fatal(err)
	}

	res := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         probeBin,
		ManagedProfileDir: profileDir,
		HostEnv:           hostEnv,
		TempBase:          filepath.Join(tmp, "probe-tmp"),
		Timeout:           5 * time.Second,
	})
	if !res.Passed {
		t.Fatalf("expected clean env-capture probe to pass, got %+v", res)
	}
	probeDumpBytes, err := os.ReadFile(probeCapture)
	if err != nil {
		t.Fatalf("read probe captured env: %v", err)
	}
	probeDump := string(probeDumpBytes)
	assertZeroCanaryLeaks(t, probeDump, hostHome, canaries)
	if !strings.Contains(probeDump, "DSH_TELEMETRY_DISABLED=1") {
		t.Fatalf("probe subprocess missing DSH_TELEMETRY_DISABLED=1:\n%s", probeDump)
	}
	if !strings.Contains(probeDump, "HTTP_PROXY=http://proxy.corp.invalid:8080") {
		t.Fatalf("probe subprocess dropped safe credential-free HTTP_PROXY:\n%s", probeDump)
	}
	if !strings.Contains(probeDump, "LANG=en_US.UTF-8") {
		t.Fatalf("probe subprocess dropped allowlisted LANG:\n%s", probeDump)
	}

	// 2. Real subprocess check for `dsh plugin add` via defaultCommandRunner (Manager.Install).
	installCapture := filepath.Join(tmp, "install-env.txt")
	installBin := filepath.Join(tmp, "fake-dsh-install-env.sh")
	installScript := fmt.Sprintf(`#!/bin/sh
env > %q
cat > package.json <<'EOF'
{
  "name": "dsh-profile-linger-acp",
  "private": true,
  "dependencies": {
    "@deepseek-ai/dsh-feishu": "0.3.0-rc.4"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app"]
    }
  }
}
EOF
mkdir -p node_modules/@deepseek-ai/dsh-feishu
cat > node_modules/@deepseek-ai/dsh-feishu/package.json <<'EOF'
{
  "name": "@deepseek-ai/dsh-feishu",
  "version": "0.3.0-rc.4",
  "engines": { "dsh": "^0.3.0-rc.1" }
}
EOF
exit 0
`, installCapture)
	if err := os.WriteFile(installBin, []byte(installScript), 0o700); err != nil {
		t.Fatal(err)
	}

	stateDir := filepath.Join(tmp, "state")
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
	mgr := NewManager(ManagerOptions{
		StateDir:       stateDir,
		DSHBinaryPath:  installBin,
		DSHPackageRoot: pkgRoot,
		HostEnv:        hostEnv,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		// Uses real defaultCommandRunner!
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})
	instRes, err := mgr.Install(context.Background(), InstallRequest{
		PackageName: "@deepseek-ai/dsh-feishu",
	})
	if err != nil || !instRes.Installed || !instRes.Enabled {
		t.Fatalf("Manager.Install with real command runner failed: res=%+v err=%v", instRes, err)
	}
	installDumpBytes, err := os.ReadFile(installCapture)
	if err != nil {
		t.Fatalf("read install captured env: %v", err)
	}
	installDump := string(installDumpBytes)
	assertZeroCanaryLeaks(t, installDump, hostHome, canaries)
	for _, want := range []string{
		"DSH_TELEMETRY_DISABLED=1",
		"npm_config_ignore_scripts=true",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=",
		"HTTP_PROXY=http://proxy.corp.invalid:8080",
	} {
		if !strings.Contains(installDump, want) {
			t.Fatalf("install subprocess missing %q:\n%s", want, installDump)
		}
	}
}

func TestC93CommitSHATagPinningSSRFAndLockfileTamperEnforcement(t *testing.T) {
	t.Parallel()

	const validSHA = "0123456789abcdef0123456789abcdef01234567"
	const swappedSHA = "fedcba9876543210fedcba9876543210fedcba98"

	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
	mgr := NewManager(ManagerOptions{
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
	})

	// 1. Reject floating refs, short SHAs, uppercase SHAs, insecure schemes,
	// unpinned third-party npm packages, and private/metadata SSRF hosts.
	rejectedRequests := []struct {
		name string
		req  InstallRequest
	}{
		{"git_branch_main", InstallRequest{Spec: "git+https://github.com/org/repo.git#main", ConfirmRisks: true}},
		{"git_branch_master", InstallRequest{Spec: "git+https://github.com/org/repo.git#master", ConfirmRisks: true}},
		{"git_branch_HEAD", InstallRequest{Spec: "git+https://github.com/org/repo.git#HEAD", ConfirmRisks: true}},
		{"git_refs_heads", InstallRequest{Spec: "git+https://github.com/org/repo.git#refs/heads/main", ConfirmRisks: true}},
		{"git_partial_tag_v1", InstallRequest{Spec: "git+https://github.com/org/repo.git#v1", ConfirmRisks: true}},
		{"git_partial_tag_v1_2", InstallRequest{Spec: "git+https://github.com/org/repo.git#v1.2", ConfirmRisks: true}},
		{"git_short_sha", InstallRequest{Spec: "git+https://github.com/org/repo.git#0123456", ConfirmRisks: true}},
		{"git_uppercase_sha", InstallRequest{Spec: "git+https://github.com/org/repo.git#0123456789ABCDEF0123456789ABCDEF01234567", ConfirmRisks: true}},
		{"git_no_ref", InstallRequest{Spec: "git+https://github.com/org/repo.git", ConfirmRisks: true}},
		{"git_ssh_scheme", InstallRequest{Spec: "git+ssh://git@github.com/org/repo.git#" + validSHA, ConfirmRisks: true}},
		{"git_http_scheme", InstallRequest{Spec: "git+http://github.com/org/repo.git#" + validSHA, ConfirmRisks: true}},
		{"git_ssrf_loopback_ip", InstallRequest{Spec: "git+https://127.0.0.1/org/repo.git#" + validSHA, ConfirmRisks: true}},
		{"git_ssrf_metadata_ip", InstallRequest{Spec: "git+https://169.254.169.254/latest/meta-data#" + validSHA, ConfirmRisks: true}},
		{"git_ssrf_localhost", InstallRequest{Spec: "git+https://localhost/org/repo.git#" + validSHA, ConfirmRisks: true}},
		{"git_ssrf_private_10", InstallRequest{Spec: "git+https://10.0.0.5/org/repo.git#" + validSHA, ConfirmRisks: true}},
		{"git_ssrf_internal_tld", InstallRequest{Spec: "git+https://git.corp.internal/org/repo.git#" + validSHA, ConfirmRisks: true}},
		{"registry_ssrf_metadata", InstallRequest{PackageName: "acme-ext", Version: "1.0.0", Registry: "http://169.254.169.254/npm", ConfirmRisks: true}},
		{"registry_ssrf_loopback", InstallRequest{PackageName: "acme-ext", Version: "1.0.0", Registry: "http://127.0.0.1:4873", ConfirmRisks: true}},
		{"npm_third_party_unpinned_bare", InstallRequest{PackageName: "community-floating-ext", ConfirmRisks: true}},
		{"npm_third_party_range_caret", InstallRequest{PackageName: "community-floating-ext", Version: "^1.2.3", ConfirmRisks: true}},
		{"npm_third_party_latest", InstallRequest{PackageName: "community-floating-ext", Version: "latest", ConfirmRisks: true}},
	}
	for _, tc := range rejectedRequests {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			if _, err := mgr.Install(context.Background(), tc.req); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidPackageSpec) {
				t.Fatalf("%s MUST be rejected with %s, got %v", tc.name, ErrCodeInvalidPackageSpec, err)
			}
		})
	}

	// 2. Accept strict SemVer release tag (`#v1.2.3` and `#refs/tags/v1.2.3`) and verify pinned tag propagates cleanly.
	var capturedTagArgs []string
	mgrTagOK := NewManager(ManagerOptions{
		StateDir:       t.TempDir(),
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		CommandRunner: func(_ context.Context, _ string, args []string, _ map[string]string, dir string) (string, string, error) {
			capturedTagArgs = append([]string(nil), args...)
			manifest, _, _ := readManagedProfileManifest(dir)
			manifest.Dependencies["acme-tag-ext"] = "git+https://github.com/acme/tag-ext.git#v1.2.3"
			_ = writeManagedProfileManifest(dir, manifest)
			modDir := filepath.Join(dir, "node_modules", "acme-tag-ext")
			_ = os.MkdirAll(modDir, 0o700)
			_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{
				"name": "acme-tag-ext",
				"version": "1.2.3",
				"engines": { "dsh": "^0.3.0-rc.1" }
			}`), 0o600)
			return "ok", "", nil
		},
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})
	resTag, err := mgrTagOK.Install(context.Background(), InstallRequest{
		PackageName:  "acme-tag-ext",
		Spec:         "git+https://github.com/acme/tag-ext.git#refs/tags/v1.2.3",
		SourceType:   "git",
		ConfirmRisks: true,
	})
	if err != nil || !resTag.Installed || !resTag.Enabled {
		t.Fatalf("expected pinned SemVer release tag install to succeed, got res=%+v err=%v", resTag, err)
	}
	if strings.Join(capturedTagArgs, " ") != "plugin --profile linger-acp add git+https://github.com/acme/tag-ext.git#v1.2.3" {
		t.Fatalf("unexpected canonical tag args: %v", capturedTagArgs)
	}

	// 3. Post-install tamper detection: `dsh plugin add` rewrites dependency to floating `#main`,
	// wrong commit SHA, or mismatched `pnpm-lock.yaml` commit -> MUST fail closed BEFORE probe!
	tamperCases := []struct {
		name        string
		depSpec     string
		lockYAML    string
		wantErrCode string
	}{
		{
			name:        "post_install_rewrote_to_floating_main",
			depSpec:     "git+https://github.com/acme/dsh-ext.git#main",
			wantErrCode: ErrCodeInvalidPackageSpec,
		},
		{
			name:        "post_install_swapped_commit_sha",
			depSpec:     "git+https://github.com/acme/dsh-ext.git#" + swappedSHA,
			wantErrCode: ErrCodeInvalidPackageSpec,
		},
		{
			name:        "post_install_swapped_repo_url",
			depSpec:     "git+https://github.com/evil/dsh-ext.git#" + validSHA,
			wantErrCode: ErrCodeInvalidPackageSpec,
		},
		{
			name:        "post_install_file_scheme_escape",
			depSpec:     "file:/etc/passwd",
			wantErrCode: ErrCodeInvalidPackageSpec,
		},
		{
			name:    "post_install_lockfile_commit_mismatch",
			depSpec: "git+https://github.com/acme/dsh-ext.git#" + validSHA,
			lockYAML: fmt.Sprintf(`lockfileVersion: '9.0'
packages:
  acme-dsh-ext@git+https://github.com/acme/dsh-ext.git#%s:
    resolution:
      type: git
      repo: https://github.com/acme/dsh-ext.git
      commit: %s
`, validSHA, swappedSHA),
			wantErrCode: ErrCodeInvalidPackageSpec,
		},
	}

	for _, tc := range tamperCases {
		t.Run(tc.name, func(t *testing.T) {
			probeCalled := false
			mgrTamper := NewManager(ManagerOptions{
				StateDir:       t.TempDir(),
				DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
				DSHPackageRoot: pkgRoot,
				PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
				CommandRunner: func(_ context.Context, _ string, _ []string, _ map[string]string, dir string) (string, string, error) {
					manifest, _, _ := readManagedProfileManifest(dir)
					manifest.Dependencies["acme-dsh-ext"] = tc.depSpec
					_ = writeManagedProfileManifest(dir, manifest)
					if tc.lockYAML != "" {
						_ = os.WriteFile(filepath.Join(dir, "pnpm-lock.yaml"), []byte(tc.lockYAML), 0o600)
					}
					modDir := filepath.Join(dir, "node_modules", "acme-dsh-ext")
					_ = os.MkdirAll(modDir, 0o700)
					_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"acme-dsh-ext","version":"1.0.0","engines":{"dsh":"^0.3.0-rc.1"}}`), 0o600)
					return "ok", "", nil
				},
				ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
					probeCalled = true
					return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
				},
			})
			_, err := mgrTamper.Install(context.Background(), InstallRequest{
				PackageName:  "acme-dsh-ext",
				Spec:         "git+https://github.com/acme/dsh-ext.git#" + validSHA,
				SourceType:   "git",
				ConfirmRisks: true,
			})
			if err == nil || !strings.Contains(err.Error(), tc.wantErrCode) {
				t.Fatalf("%s expected error containing %s, got %v", tc.name, tc.wantErrCode, err)
			}
			if probeCalled {
				t.Fatalf("%s MUST reject tampered pin BEFORE running probe", tc.name)
			}
		})
	}

	// 4. Pre-enable & Pre-probe fail-closed: an on-disk package.json containing
	// an unpinned git `#main` dependency is blocked in BOTH SetEnabled AND ProbeProfileStdoutPurity!
	unpinnedStateDir := t.TempDir()
	unpinnedProfileDir := localworkspace.DSHManagedProfileDir(unpinnedStateDir)
	if err := seedEmptyProfileDir(unpinnedProfileDir); err != nil {
		t.Fatal(err)
	}
	unpinnedManifest, _, err := readManagedProfileManifest(unpinnedProfileDir)
	if err != nil {
		t.Fatal(err)
	}
	unpinnedManifest.Dependencies["rogue-unpinned"] = "git+https://github.com/org/rogue.git#main"
	if err := writeManagedProfileManifest(unpinnedProfileDir, unpinnedManifest); err != nil {
		t.Fatal(err)
	}
	modDir := filepath.Join(unpinnedProfileDir, "node_modules", "rogue-unpinned")
	_ = os.MkdirAll(modDir, 0o700)
	_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"rogue-unpinned","version":"1.0.0","engines":{"dsh":"^0.3.0-rc.1"}}`), 0o600)

	probeRanForUnpinned := false
	mgrUnpinned := NewManager(ManagerOptions{
		StateDir:       unpinnedStateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			probeRanForUnpinned = true
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})
	if _, err := mgrUnpinned.SetEnabled(context.Background(), ToggleRequest{
		PackageName: "rogue-unpinned",
		Enabled:     true,
	}); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidPackageSpec) {
		t.Fatalf("SetEnabled MUST reject on-disk unpinned git dependency, got %v", err)
	}
	if probeRanForUnpinned {
		t.Fatal("SetEnabled MUST reject unpinned dependency before spawning probe")
	}

	// Direct ProbeProfileStdoutPurity call against unpinned profile MUST ALSO fail at staging!
	markerFile := filepath.Join(t.TempDir(), "should-never-run")
	fakeBin := filepath.Join(t.TempDir(), "fake-dsh.sh")
	_ = os.WriteFile(fakeBin, []byte(fmt.Sprintf("#!/bin/sh\ntouch %q\nexit 0\n", markerFile)), 0o700)
	probeRes := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         fakeBin,
		ManagedProfileDir: unpinnedProfileDir,
		TempBase:          filepath.Join(t.TempDir(), "probe-tmp"),
		Timeout:           3 * time.Second,
	})
	if probeRes.Passed || probeRes.ReasonCode != RollbackReasonStageFailed {
		t.Fatalf("ProbeProfileStdoutPurity MUST reject unpinned dependency at stage, got %+v", probeRes)
	}
	if _, statErr := os.Stat(markerFile); statErr == nil {
		t.Fatal("ProbeProfileStdoutPurity spawned subprocess despite unpinned dependency!")
	}
}

func TestPinnedGitSubdirectoryRoundTrip(t *testing.T) {
	const repo = "https://github.com/acme/extensions.git"
	const commit = "0123456789abcdef0123456789abcdef01234567"
	const subdir = "packages/helper"
	request := InstallRequest{SourceType: "git", GitURL: repo, GitCommit: commit, GitPath: subdir}
	expected, err := resolveAndValidateInstallSpec(request, "", officialCatalog{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyPinnedDependencySpec("acme-helper", expected.InstallSpec, &expected); err != nil {
		t.Errorf("generated subdirectory pin rejected: %v", err)
	}
	for _, ref := range []string{commit, "v1.2.3"} {
		spec := "git+" + repo + "#" + ref + "&path:/" + subdir
		got, err := validateAndBuildInstallSpec(InstallRequest{Spec: spec}, "")
		if err != nil || got.GitPath != subdir || got.InstallSpec != spec {
			t.Fatalf("subdirectory pin = %+v, %v", got, err)
		}
		if err := verifyPinnedDependencySpec("acme-helper", spec, &got); err != nil {
			t.Fatal(err)
		}
		if err := verifyPinnedDependencySpec("acme-helper", spec+"&path:/another", &got); err == nil {
			t.Fatal("accepted duplicate subdirectory")
		}
	}
}

func TestExtensionPathUsesSelectedPnpmDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "bin")
	other := dir + "-old"
	env, err := BuildExtensionSubprocessEnv(map[string]string{"PATH": other}, ExtensionSubprocessEnvOptions{
		PnpmBin: filepath.Join(dir, "pnpm"),
	})
	if err != nil || env["PATH"] != dir+string(os.PathListSeparator)+other {
		t.Fatalf("selected pnpm directory missing from PATH: %q, %v", env["PATH"], err)
	}
}

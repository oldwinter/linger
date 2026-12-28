package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/dshplugins"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func TestLocalAiControlDshExtensionsDispatchAndErrors(t *testing.T) {
	stateDir := t.TempDir()
	fakePkgRoot := filepath.Join(t.TempDir(), "dsh-pkg")
	officialDir := filepath.Join(fakePkgRoot, "node_modules", "@deepseek-ai", "dsh-official-bundles")
	if err := os.MkdirAll(filepath.Join(officialDir, "lib"), 0o755); err != nil {
		t.Fatalf("mkdir officialDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fakePkgRoot, "package.json"), []byte(`{"name":"@deepseek-ai/dsh","version":"0.3.0-rc.4"}`), 0o644); err != nil {
		t.Fatalf("write dsh package.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(officialDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh-official-bundles","version":"0.3.0-rc.4"}`), 0o644); err != nil {
		t.Fatalf("write official package.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(officialDir, "lib", "index.js"), []byte(`
const OPTIONAL_BUNDLES = ["@deepseek-ai/dsh-bundle-memory"];
const HIDDEN_BUNDLES = new Set(["@deepseek-ai/dsh-base"]);
const DESKTOP_ONLY_BUNDLES = new Set([]);
const EXPERIMENTAL_BUNDLES = new Set([]);
const OFFICIAL_CONNECTOR_CATALOG = [
  {
    packageName: "@deepseek-ai/dsh-bundle-feishu",
    meta: { title: { "en": "Feishu" }, description: { "en": "Feishu connector" } }
  }
];
const OFFICIAL_ON_DEMAND_CATALOG = [];
`), 0o644); err != nil {
		t.Fatalf("write official index.js: %v", err)
	}
	memPkgDir := filepath.Join(fakePkgRoot, "node_modules", "@deepseek-ai", "dsh-bundle-memory")
	if err := os.MkdirAll(memPkgDir, 0o755); err != nil {
		t.Fatalf("mkdir memPkgDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(memPkgDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh-bundle-memory","version":"0.3.0-rc.4","description":"Built-in memory extension","dsh":{"manifestVersion":1,"bundle":{"patch":"./cordis.patch.yml","platforms":["darwin","linux","win32"]}},"engines":{"dsh":">=0.3.0-rc.1"}}`), 0o644); err != nil {
		t.Fatalf("write mem package.json: %v", err)
	}
	fakeBin := filepath.Join(t.TempDir(), "dsh")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write fake dsh binary: %v", err)
	}

	probePass := true
	mgr := dshplugins.NewManager(dshplugins.ManagerOptions{
		StateDir:       stateDir,
		DSHBinaryPath:  fakeBin,
		DSHPackageRoot: fakePkgRoot,
		HostEnv:        map[string]string{},
		HostPlatform:   "darwin",
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		ProbeRunner: func(_ context.Context, _ dshplugins.ProbeOptions) dshplugins.ProbeResult {
			if !probePass {
				return dshplugins.ProbeResult{
					Passed:     false,
					DurationMS: 42,
					Diagnostic: "extension wrote unexpected output during startup",
					CheckedAt:  "2026-12-22T10:00:00Z",
				}
			}
			return dshplugins.ProbeResult{
				Passed:     true,
				DurationMS: 18,
				CheckedAt:  "2026-12-22T10:00:00Z",
			}
		},
		CommandRunner: func(_ context.Context, _ string, _ []string, _ map[string]string, _ string) (string, string, error) {
			return "ok", "", nil
		},
		Now: func() time.Time { return time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC) },
	})

	ctrl := NewLocalAiController("comp-dsh-ext")
	ctrl.SetStateDir(stateDir)
	ctrl.SetDSHPluginsManager(mgr)

	// 1. List returns catalog cleanly.
	listRes, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_list", nil)
	if err != nil {
		t.Fatalf("dsh_extensions_list: %v", err)
	}
	if listRes["dsh_installed"] != true {
		t.Fatalf("expected dsh_installed=true, got %#v", listRes["dsh_installed"])
	}

	// 2. Toggle enables extension and verifies purity probe.
	toggleRes, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_set_enabled", json.RawMessage(`{"package_name":"@deepseek-ai/dsh-bundle-memory","enabled":true}`))
	if err != nil {
		t.Fatalf("dsh_extensions_set_enabled: %v", err)
	}
	if toggleRes["rolled_back"] != false || toggleRes["enabled"] != true {
		t.Fatalf("expected enabled=true rolled_back=false, got %#v", toggleRes)
	}

	// 3. Toggle with failing probe rolls back automatically and reports rolled_back=true
	// (disable runs with probePass=true first since disable is also probed!).
	if _, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_set_enabled", json.RawMessage(`{"package_name":"@deepseek-ai/dsh-bundle-memory","enabled":false}`)); err != nil {
		t.Fatalf("disable before rollback test: %v", err)
	}
	probePass = false
	rbRes, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_set_enabled", json.RawMessage(`{"package_name":"@deepseek-ai/dsh-bundle-memory","enabled":true}`))
	if err != nil {
		t.Fatalf("toggle with failing probe should return structured rollback result, got err: %v", err)
	}
	if rbRes["rolled_back"] != true || rbRes["enabled"] != false {
		t.Fatalf("expected rolled_back=true enabled=false, got %#v", rbRes)
	}

	// 4. Probe action runs cleanly.
	probePass = true
	probeRes, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_probe", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("dsh_extensions_probe: %v", err)
	}
	if probeRes["passed"] != true {
		t.Fatalf("expected probe passed=true, got %#v", probeRes)
	}

	// 5. Invalid payloads fail validation cleanly, and protected core bundle classifies cleanly.
	if _, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_set_enabled", json.RawMessage(`{}`)); err == nil {
		t.Fatal("expected error for empty toggle payload")
	}
	if _, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_uninstall", json.RawMessage(`{}`)); err == nil {
		t.Fatal("expected error for empty uninstall payload")
	}
	_, err = ctrl.ExecuteContext(context.Background(), "dsh_extensions_set_enabled", json.RawMessage(`{"package_name":"@deepseek-ai/dsh-base","enabled":false}`))
	code, _, _ := classifyLocalAiControlErrorWithEnterprise(err)
	if code != dshplugins.ErrCodeProtectedBundle {
		t.Fatalf("expected %s, got code=%s err=%v", dshplugins.ErrCodeProtectedBundle, code, err)
	}

	// 6. Refresh market respects Air-Gapped Mode and classifies AIRGAP_BLOCKED.
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	defer func() { _, _ = airgap.SetEnabled(false, "test", false) }()
	_, err = ctrl.ExecuteContext(context.Background(), "dsh_extensions_refresh_market", json.RawMessage(`{"index_url":"https://example.com/index.json"}`))
	code, _, _ = classifyLocalAiControlErrorWithEnterprise(err)
	if code != dshplugins.ErrCodeAirgapBlocked {
		t.Fatalf("expected AIRGAP_BLOCKED under airgap, got code=%s err=%v", code, err)
	}

	// 7. P1-13: Expired context deadline classifies cleanly as LOCAL_AI_CONTROL_EXPIRED and aborts without mutating.
	expiredCtx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	_, err = ctrl.ExecuteContext(expiredCtx, "dsh_extensions_set_enabled", json.RawMessage(`{"package_name":"@deepseek-ai/dsh-bundle-memory","enabled":false}`))
	code, _, _ = classifyLocalAiControlErrorWithEnterprise(err)
	if code != "LOCAL_AI_CONTROL_EXPIRED" {
		t.Fatalf("expected LOCAL_AI_CONTROL_EXPIRED for expired context, got code=%s err=%v", code, err)
	}
}

func TestLocalAiControlDshExtensionsDownloadSource(t *testing.T) {
	root := t.TempDir()
	current := filepath.Join(root, "current.json")
	legacy := filepath.Join(root, "legacy.json")
	if err := os.WriteFile(current, []byte(`{"schema":"linger.installer-region/v1","method":"user","region":"cn","resolved_at":"2026-01-01T00:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacy, []byte(`{"schema":"simplex.region/v1","method":"user","region":"global","resolved_at":"2026-01-01T00:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	const mirror = "https://registry.npmmirror.com"
	npm := dshplugins.InstallRequest{SourceType: "npm", PackageName: "fixture-helper", Version: "1.2.3", ConfirmRisks: true}
	explicit := npm
	explicit.Registry = "https://packages.example.test/npm"
	git := dshplugins.InstallRequest{SourceType: "git", Spec: "git+https://github.com/acme/helper.git#0123456789abcdef0123456789abcdef01234567", ConfirmRisks: true}
	for _, tc := range []struct {
		name, file, oldFile, region string
		request                     dshplugins.InstallRequest
		want                        string
	}{
		{"current before legacy", current, legacy, "", npm, mirror},
		{"legacy only", "", current, "", npm, mirror},
		{"force global", current, "", "global", npm, ""},
		{"force cn", "", legacy, "cn", npm, mirror},
		{"explicit registry", current, "", "", explicit, explicit.Registry},
		{"git", current, "", "", git, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctrl := NewLocalAiController("comp-dsh-region")
			ctrl.SetStateDir(t.TempDir())
			ctrl.SetHubSearchConfig(tc.file, tc.oldFile, map[string]string{"SIMPLEX_REGION": tc.region, "NPM_TOKEN": "fixture-only"})
			ctrl.SetDSHRuntimeLookup(func(context.Context) (string, string, map[string]string, bool, error) {
				return filepath.Join(root, "dsh"), "0.3.0-rc.4", nil, true, nil
			})
			ctrl.mu.Lock()
			opts := ctrl.dshManagerOptionsLocked()
			ctrl.mu.Unlock()
			opts.HostEnv = map[string]string{}
			opts.DSHPackageRoot = root
			opts.PnpmLookup = func(map[string]string) string { return filepath.Join(root, "pnpm") }
			opts.CommandRunner = func(_ context.Context, _ string, args []string, env map[string]string, _ string) (string, string, error) {
				if env["SIMPLEX_REGION"] != "" || env["NPM_TOKEN"] != "" || env["npm_config_ignore_scripts"] != "true" {
					t.Fatal("download settings must remain isolated from the installer")
				}
				var got, want []string
				for _, arg := range args {
					if strings.HasPrefix(arg, "--registry=") {
						got = append(got, arg)
					}
				}
				if tc.want != "" {
					want = []string{"--registry=" + tc.want}
				}
				if !slices.Equal(got, want) {
					t.Errorf("registry flags %v, want %v", got, want)
				}
				return "", "", context.Canceled
			}
			ctrl.SetDSHPluginsManager(dshplugins.NewManager(opts))
			if _, err := ctrl.getDSHPluginsManager().Install(t.Context(), tc.request); !errors.Is(err, context.Canceled) {
				t.Fatalf("expected command stub to cancel the install, got %v", err)
			}
		})
	}
}

func TestDaemonHeartbeatDshExtensionsCapabilityGatedOnWelcomeFeature(t *testing.T) {
	t.Parallel()

	d := &Daemon{}
	// Before welcome advertises "dsh_extensions", heartbeat MUST NOT set dsh_extensions_supported.
	hbBefore, _ := d.buildHeartbeatPayload()
	if hbBefore.DshExtensionsSupported != nil {
		t.Fatalf("expected nil dsh_extensions_supported before welcome feature, got %v", *hbBefore.DshExtensionsSupported)
	}

	// After welcome advertises "dsh_extensions", heartbeat positively sets dsh_extensions_supported=true.
	d.dshExtensions.Store(true)
	hbAfter, _ := d.buildHeartbeatPayload()
	if hbAfter.DshExtensionsSupported == nil || !*hbAfter.DshExtensionsSupported {
		t.Fatalf("expected dsh_extensions_supported=true after welcome feature, got %v", hbAfter.DshExtensionsSupported)
	}
}

func TestLocalAiControlDshRuntimeLookupSharedWithDiscovery(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	fakePkgRoot := filepath.Join(t.TempDir(), "dsh-pkg")
	officialDir := filepath.Join(fakePkgRoot, "node_modules", "@deepseek-ai", "dsh-official-bundles")
	if err := os.MkdirAll(filepath.Join(officialDir, "lib"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(fakePkgRoot, "package.json"), []byte(`{"name":"@deepseek-ai/dsh","version":"0.3.0-rc.4"}`), 0o644)
	_ = os.WriteFile(filepath.Join(officialDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh-official-bundles","version":"0.3.0-rc.4"}`), 0o644)
	_ = os.WriteFile(filepath.Join(officialDir, "lib", "index.js"), []byte(`
const OPTIONAL_BUNDLES = [];
const HIDDEN_BUNDLES = new Set([]);
const DESKTOP_ONLY_BUNDLES = new Set([]);
const EXPERIMENTAL_BUNDLES = new Set([]);
const OFFICIAL_CONNECTOR_CATALOG = [];
const OFFICIAL_ON_DEMAND_CATALOG = [];
`), 0o644)
	binDir := filepath.Join(fakePkgRoot, "bin")
	_ = os.MkdirAll(binDir, 0o755)
	fakeBin := filepath.Join(binDir, "dsh")
	_ = os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o755)

	ctrl := NewLocalAiController("comp-custom-dsh")
	ctrl.SetStateDir(stateDir)
	ctrl.SetDSHRuntimeLookup(func(context.Context) (string, string, map[string]string, bool, error) {
		return fakeBin, "0.3.0-rc.4", map[string]string{}, true, nil
	})

	listRes, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_list", nil)
	if err != nil {
		t.Fatalf("dsh_extensions_list with custom runtime lookup: %v", err)
	}
	if listRes["dsh_installed"] != true || listRes["dsh_version"] != "0.3.0-rc.4" {
		t.Fatalf("expected custom runtime lookup result, got %#v", listRes)
	}

	// P1-12: Failing custom lookup MUST fail closed instead of falling back to PATH.
	ctrl.SetDSHRuntimeLookup(func(context.Context) (string, string, map[string]string, bool, error) {
		return "", "", nil, false, os.ErrNotExist
	})
	if _, err := ctrl.ExecuteContext(context.Background(), "dsh_extensions_list", nil); err == nil {
		t.Fatal("expected error when custom runtime lookup fails")
	}
}

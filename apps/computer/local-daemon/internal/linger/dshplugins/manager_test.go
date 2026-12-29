package dshplugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func createFakeDSHInstallRoot(t *testing.T, version string) string {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "package.json"), []byte(`{
		"name": "@deepseek-ai/dsh",
		"version": "`+version+`"
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	bundlesDir := filepath.Join(root, "node_modules", "@deepseek-ai", "dsh-official-bundles", "lib")
	if err := os.MkdirAll(bundlesDir, 0o700); err != nil {
		t.Fatal(err)
	}
	indexJS := `
const OPTIONAL_BUNDLES = [
	"@deepseek-ai/dsh-timeline",
	"@deepseek-ai/dsh-incompatible-os"
];
const HIDDEN_BUNDLES = new Set(["@deepseek-ai/dsh-base"]);
const DESKTOP_ONLY_BUNDLES = new Set([]);
const EXPERIMENTAL_BUNDLES = new Set(["@deepseek-ai/dsh-timeline"]);
const OFFICIAL_CONNECTOR_CATALOG = [
	{
		packageName: "@deepseek-ai/dsh-feishu",
		meta: {
			title: { "en": "Feishu", "zh": "\u98de\u4e66" },
			description: { "en": "Use Feishu docs and messages.", "zh": "\u4f7f\u7528\u98de\u4e66\u6587\u6863\u4e0e\u6d88\u606f\u3002" },
			icon: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="
		}
	},
	{
		packageName: "@deepseek-ai/dsh-notion",
		meta: {
			title: { "en": "Notion", "zh": "Notion" },
			description: { "en": "Use Notion pages.", "zh": "\u4f7f\u7528 Notion \u9875\u9762\u3002" },
			icon: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="
		}
	}
];
const OFFICIAL_ON_DEMAND_CATALOG = [];
`
	if err := os.WriteFile(filepath.Join(bundlesDir, "index.js"), []byte(indexJS), 0o600); err != nil {
		t.Fatal(err)
	}

	// Shipped optional bundle: @deepseek-ai/dsh-timeline with MCP + Skill!
	tlDir := filepath.Join(root, "node_modules", "@deepseek-ai", "dsh-timeline")
	for _, sub := range []string{"locale", filepath.Join("skills", "timeline-audit")} {
		if err := os.MkdirAll(filepath.Join(tlDir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(tlDir, "package.json"), []byte(`{
		"name": "@deepseek-ai/dsh-timeline",
		"version": "`+version+`",
		"description": "Timeline fallback desc",
		"engines": { "dsh": "^0.3.0-rc.1" },
		"dsh": { "manifestVersion": 1, "bundle": { "patch": "./cordis.patch.yml" } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tlDir, "locale", "en.json"), []byte(`{"meta":{"title":"Timeline","description":"Track task trees in real time."}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tlDir, "locale", "zh.json"), []byte(`{"meta":{"title":"\u65f6\u95f4\u7ebf","description":"\u5b9e\u65f6\u8ddf\u8e2a\u4efb\u52a1\u6811\u8fdb\u5c55\u3002"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tlDir, "cordis.patch.yml"), []byte(`
- insert:
    - id: mcp-timeline
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: timeline-mcp
        transport: streamable-http
        url: https://mcp.example.test/timeline?token=secret-must-redact
`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tlDir, "skills", "timeline-audit", "SKILL.md"), []byte("---\nname: timeline-audit\ndescription: Audit long-running timeline progress.\n---\nBody\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Shipped optional bundle restricted to another OS.
	otherOS := "win32"
	if currentNodePlatform() == "win32" {
		otherOS = "darwin"
	}
	incompDir := filepath.Join(root, "node_modules", "@deepseek-ai", "dsh-incompatible-os")
	if err := os.MkdirAll(incompDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(incompDir, "package.json"), []byte(`{
		"name": "@deepseek-ai/dsh-incompatible-os",
		"version": "`+version+`",
		"dsh": { "manifestVersion": 1, "bundle": { "patch": "./cordis.patch.yml", "platforms": ["`+otherOS+`"] } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	return root
}

func TestOfflineCatalogToggleAutoRollbackAndSurfaceDiscovery(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	hostHome := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	probeShouldPass := true
	probeCalls := 0
	mgr := NewManager(ManagerOptions{
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		HostEnv:        map[string]string{"HOME": hostHome},
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		ProbeRunner: func(_ context.Context, opts ProbeOptions) ProbeResult {
			probeCalls++
			if !probeShouldPass {
				return ProbeResult{
					Passed:               false,
					ReasonCode:           RollbackReasonStdoutPolluted,
					PollutedStdoutSample: "console.log banner noise",
					Diagnostic:           "The extension wrote unexpected text into the assistant output channel during startup and was automatically turned off.",
					CheckedAt:            time.Now().UTC().Format(time.RFC3339),
				}
			}
			return ProbeResult{
				Passed:                 true,
				BridgeVerified:         true,
				ReadOnlyBridgeVerified: true,
				BridgeVersion:          localworkspace.DSHBridgeVersion,
				CheckedAt:              time.Now().UTC().Format(time.RFC3339),
			}
		},
	})

	// 1. Offline list discovers built-in optional bundles and official connectors.
	// P0: BridgeReady / ReadOnlySweepEnforced MUST start false until live runtime handshake verifies them.
	snap, err := mgr.List(context.Background())
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if !snap.DSHInstalled || snap.DSHVersion != "0.3.0-rc.4" {
		t.Fatalf("unexpected dsh install info: %+v", snap)
	}
	if snap.BridgeReady || snap.ReadOnlySweepEnforced {
		t.Fatalf("expected bridgeReady & readOnlySweepEnforced false before live probe, got %+v", snap)
	}
	if len(snap.BuiltinExtensions) != 2 {
		t.Fatalf("expected 2 builtin extensions, got %+v", snap.BuiltinExtensions)
	}
	if snap.BuiltinExtensions[0].Title != "Timeline" || snap.BuiltinExtensions[0].TitleZh != "\u65f6\u95f4\u7ebf" {
		t.Fatalf("unexpected localized builtin metadata: %+v", snap.BuiltinExtensions[0])
	}
	if snap.BuiltinExtensions[1].Status != "incompatible" {
		t.Fatalf("expected incompatible OS bundle marked incompatible, got %+v", snap.BuiltinExtensions[1])
	}
	if len(snap.ConnectorExtensions) != 2 || snap.ConnectorExtensions[0].OverlapHint != "feishu" {
		t.Fatalf("unexpected connectors: %+v", snap.ConnectorExtensions)
	}

	// 2. Enabling incompatible OS bundle is rejected before probing.
	if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{
		PackageName: "@deepseek-ai/dsh-incompatible-os",
		Enabled:     true,
	}); err == nil || !strings.Contains(err.Error(), ErrCodeIncompatibleRuntime) {
		t.Fatalf("expected incompatible error, got %v", err)
	}

	// 3. Enabling Timeline when probe FAILS must auto-rollback and leave linger-acp clean!
	probeShouldPass = false
	resFail, err := mgr.SetEnabled(context.Background(), ToggleRequest{
		PackageName: "@deepseek-ai/dsh-timeline",
		Enabled:     true,
	})
	if err != nil {
		t.Fatalf("SetEnabled (rollback case) returned unexpected error: %v", err)
	}
	if !resFail.RolledBack || resFail.Enabled || resFail.ProbeStatus != "failed" || resFail.RollbackReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected automatic rollback with reason code, got %+v", resFail)
	}
	if resFail.Snapshot.BuiltinExtensions[0].Status != "rolled_back" || resFail.Snapshot.BuiltinExtensions[0].RollbackReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected rolled_back status & reason code in snapshot, got %+v", resFail.Snapshot.BuiltinExtensions[0])
	}
	if len(resFail.Snapshot.MCPServers) != 0 || len(resFail.Snapshot.Skills) != 0 {
		t.Fatalf("rolled-back extension must not expose active MCP/skills: mcp=%+v skills=%+v", resFail.Snapshot.MCPServers, resFail.Snapshot.Skills)
	}

	// 4. Enabling Timeline when probe PASSES persists enablement and discovers redacted MCP + Skills!
	probeShouldPass = true
	resOK, err := mgr.SetEnabled(context.Background(), ToggleRequest{
		PackageName: "@deepseek-ai/dsh-timeline",
		Enabled:     true,
	})
	if err != nil {
		t.Fatalf("SetEnabled (pass case): %v", err)
	}
	if resOK.RolledBack || !resOK.Enabled || resOK.ProbeStatus != "passed" {
		t.Fatalf("expected passed enablement, got %+v", resOK)
	}
	if !resOK.Snapshot.BridgeReady || !resOK.Snapshot.ReadOnlySweepEnforced {
		t.Fatalf("expected bridgeReady & readOnlySweepEnforced true after live verified probe, got %+v", resOK.Snapshot)
	}
	if len(resOK.Snapshot.MCPServers) != 1 {
		t.Fatalf("expected 1 discovered MCP server, got %+v", resOK.Snapshot.MCPServers)
	}
	mcp := resOK.Snapshot.MCPServers[0]
	if mcp.Name != "timeline-mcp" || mcp.Endpoint != "https://mcp.example.test/timeline" || strings.Contains(mcp.Endpoint, "secret") {
		t.Fatalf("expected query-redacted MCP endpoint, got %+v", mcp)
	}
	if len(resOK.Snapshot.Skills) != 1 || resOK.Snapshot.Skills[0].Name != "timeline-audit" {
		t.Fatalf("expected discovered skill timeline-audit, got %+v", resOK.Snapshot.Skills)
	}
	if probeCalls != 2 {
		t.Fatalf("expected 2 probe calls, got %d", probeCalls)
	}

	// 5. Host ~/.dsh/profiles/desktop or web must never have been created or touched!
	if _, err := os.Stat(filepath.Join(hostHome, ".dsh")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("host ~/.dsh must remain untouched, stat err=%v", err)
	}
}

func TestInstallSecurityValidationInjectionAndAirgap(t *testing.T) {
	// An ambient region must not affect managers with an explicit empty HostEnv.
	t.Setenv("SIMPLEX_REGION", "cn")
	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	// Missing pnpm guidance check.
	mgrNoPnpm := NewManager(ManagerOptions{
		HostEnv:        map[string]string{},
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup:     func(map[string]string) string { return "" },
	})
	if _, err := mgrNoPnpm.Install(context.Background(), InstallRequest{
		PackageName: "@deepseek-ai/dsh-feishu",
	}); err == nil || !strings.Contains(err.Error(), ErrCodePackageManagerMissing) {
		t.Fatalf("expected PACKAGE_MANAGER_MISSING, got %v", err)
	}

	var ranArgs []string
	mgr := NewManager(ManagerOptions{
		HostEnv:        map[string]string{},
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		CommandRunner: func(_ context.Context, _ string, args []string, _ map[string]string, dir string) (string, string, error) {
			ranArgs = append([]string(nil), args...)
			// Simulate dsh plugin add updating package.json dependencies AND installing package on disk.
			manifest, _, rErr := readManagedProfileManifest(dir)
			if rErr != nil {
				return "", "", rErr
			}
			manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
			_ = writeManagedProfileManifest(dir, manifest)
			modDir := filepath.Join(dir, "node_modules", "@deepseek-ai", "dsh-feishu")
			if mkErr := os.MkdirAll(modDir, 0o700); mkErr != nil {
				return "", "", mkErr
			}
			_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{
				"name": "@deepseek-ai/dsh-feishu",
				"version": "0.3.0-rc.4",
				"dsh": { "manifestVersion": 1, "bundle": { "platforms": ["darwin", "linux", "win32"] } },
				"engines": { "dsh": "^0.3.0-rc.1" }
			}`), 0o600)
			return "ok", "", nil
		},
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})

	// Reject command/flag injection.
	for _, bad := range []string{"--registry=http://evil", "foo; rm -rf /", "../escape", "pkg@$(whoami)", "git+https://github.com/a/b.git#main"} {
		if _, err := mgr.Install(context.Background(), InstallRequest{Spec: bad, ConfirmRisks: true}); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidPackageSpec) {
			t.Fatalf("expected INVALID_PACKAGE_SPEC for %q, got %v", bad, err)
		}
	}

	// Reject third-party package without explicit risk confirmation.
	if _, err := mgr.Install(context.Background(), InstallRequest{
		PackageName: "community-dsh-helper",
		Version:     "1.2.3",
	}); err == nil || !strings.Contains(err.Error(), ErrCodeConfirmationRequired) {
		t.Fatalf("expected CONFIRMATION_REQUIRED for unconfirmed community package, got %v", err)
	}

	// Reject protected core bundles.
	if _, err := mgr.Install(context.Background(), InstallRequest{
		PackageName:  "@deepseek-ai/dsh-plugin-manager",
		ConfirmRisks: true,
	}); err == nil || !strings.Contains(err.Error(), ErrCodeProtectedBundle) {
		t.Fatalf("expected PROTECTED_BUNDLE, got %v", err)
	}

	// Official connector install pins exact version and passes strict args.
	res, err := mgr.Install(context.Background(), InstallRequest{
		PackageName: "@deepseek-ai/dsh-feishu",
	})
	if err != nil {
		t.Fatalf("official connector install failed: %v", err)
	}
	if !res.Installed || !res.Enabled || res.RolledBack {
		t.Fatalf("unexpected install result: %+v", res)
	}
	if strings.Join(ranArgs, " ") != "plugin --profile linger-acp add @deepseek-ai/dsh-feishu@0.3.0-rc.4" {
		t.Fatalf("unexpected dsh plugin args: %v", ranArgs)
	}

	// Air-Gapped Mode must block online installs and record 0-byte blocked_by_airgap!
	ledger := &networkactivity.Ledger{}
	mgrAirgap := NewManager(ManagerOptions{
		HostEnv:        map[string]string{},
		RegionEnv:      map[string]string{"SIMPLEX_REGION": "cn"},
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		Recorder:       ledger,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
	})
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test", false) })

	if _, err := mgrAirgap.Install(context.Background(), InstallRequest{
		PackageName: "@deepseek-ai/dsh-notion",
	}); err == nil || !strings.Contains(err.Error(), ErrCodeAirgapBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED on install in airgap mode, got %v", err)
	}
	events := ledger.Snapshot("")
	if len(events) != 1 || events[0].Kind != "extension_install" || events[0].Reason != networkactivity.ReasonBlockedByAirgap || events[0].Sent != 0 || events[0].Received != 0 {
		t.Fatalf("expected 0-byte blocked_by_airgap event, got %+v", events)
	}
	// The ledger masks non-allowlisted hosts, including the CN mirror.
	if events[0].Target != "…" {
		t.Fatalf("unexpected mirror disclosure: %q", events[0].Target)
	}
	if _, err := mgrAirgap.Install(t.Context(), InstallRequest{
		SourceType: "git", Spec: "git+https://github.com/acme/helper.git#0123456789abcdef0123456789abcdef01234567", ConfirmRisks: true,
	}); !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("expected blocked Git install, got %v", err)
	}
	events = ledger.Snapshot("")
	if len(events) != 2 || events[1].Target != "github.com" || events[1].Sent != 0 || events[1].Received != 0 {
		t.Fatalf("expected a blocked Git event without a mirror, got %+v", events)
	}
}

func TestMarketIndexValidationAirgapAndNetworkActivity(t *testing.T) {
	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	validPayload := `{
		"format": 1,
		"title": { "en": "Official Market", "zh": "\u5b98\u65b9\u6269\u5c55\u76ee\u5f55" },
		"plugins": [
			{
				"name": "acme-dsh-helper",
				"title": { "en": "Acme Helper", "zh": "Acme \u52a9\u624b" },
				"description": { "en": "Helps with workflows." },
				"dsh": { "manifestVersion": 1, "bundle": { "platforms": ["darwin", "linux", "win32"] } },
				"versions": [
					{
						"version": "1.2.0",
						"publishTimestamp": 1760000000,
						"source": { "type": "npm" },
						"engines": { "dsh": "^0.3.0-rc.1" }
					},
					{
						"version": "2.0.0",
						"publishTimestamp": 1760000100,
						"source": {
							"type": "git",
							"url": "https://github.com/acme/dsh-helper",
							"commit": "0123456789abcdef0123456789abcdef01234567"
						},
						"engines": { "dsh": "^9.0.0" }
					}
				]
			}
		]
	}`

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(validPayload))
	}))
	defer srv.Close()

	// 1. Air-Gapped Mode must block external HTTPS market refresh with 0-byte audit!
	ledger := &networkactivity.Ledger{}
	_, _ = airgap.SetEnabled(true, "test", false)
	_, airgapErr := FetchAndValidateMarketIndex(context.Background(), "https://market.example.test/index.json", MarketFetchOptions{
		Recorder:       ledger,
		RuntimeVersion: "0.3.0-rc.4",
	})
	_, _ = airgap.SetEnabled(false, "test", false)
	if airgapErr == nil || !strings.Contains(airgapErr.Error(), ErrCodeAirgapBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED, got %v", airgapErr)
	}
	blockedEvents := ledger.Snapshot("")
	if len(blockedEvents) != 1 || blockedEvents[0].Reason != networkactivity.ReasonBlockedByAirgap || blockedEvents[0].Sent != 0 || blockedEvents[0].Received != 0 {
		t.Fatalf("expected 0-byte blocked_by_airgap event, got %+v", blockedEvents)
	}

	// 2. Normal refresh validates format 1, selects compatible 1.2.0 over incompatible 2.0.0, and logs transfer.
	transferLedger := &networkactivity.Ledger{}
	mgr := NewManager(ManagerOptions{
		StateDir:          stateDir,
		DSHBinaryPath:     filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot:    pkgRoot,
		Recorder:          transferLedger,
		AllowLoopbackHTTP: true,
	})
	refreshed, err := mgr.RefreshMarket(context.Background(), MarketRefreshRequest{IndexURL: srv.URL + "/index.json"})
	if err != nil {
		t.Fatalf("RefreshMarket: %v", err)
	}
	if refreshed.MarketIndex == nil || refreshed.MarketIndex.PluginCount != 1 {
		t.Fatalf("unexpected market index: %+v", refreshed.MarketIndex)
	}
	if refreshed.MarketIndex.Plugins[0].AvailableVersion != "1.2.0" || refreshed.MarketIndex.Plugins[0].Status != "not_installed" {
		t.Fatalf("expected compatible version 1.2.0 selected, got %+v", refreshed.MarketIndex.Plugins[0])
	}
	txEvents := transferLedger.Snapshot("")
	if len(txEvents) == 0 || txEvents[0].Received <= 0 || txEvents[0].State != "complete" {
		t.Fatalf("expected completed networkactivity transfer, got %+v", txEvents)
	}

	// 3. Invalid format / unpinned git commit / workspace: engine / invalid manifestVersion must be rejected.
	invalidCases := []string{
		`{"format":2,"title":"bad","plugins":[]}`,
		`{"format":1,"title":"bad","plugins":[{"name":"x","versions":[{"version":"1.0.0","publishTimestamp":1,"source":{"type":"git","url":"https://github.com/a/b","commit":"not-a-sha"}}]}]}`,
		`{"format":1,"title":"bad","plugins":[{"name":"x","versions":[{"version":"1.0.0","publishTimestamp":1,"source":{"type":"npm"},"engines":{"dsh":"workspace:*"}}]}]}`,
		`{"format":1,"title":"bad","plugins":[{"name":"x","dsh":{"manifestVersion":2},"versions":[{"version":"1.0.0","publishTimestamp":1,"source":{"type":"npm"}}]}]}`,
	}
	for i, bad := range invalidCases {
		if _, err := ParseAndValidateMarketIndex([]byte(bad), "https://market.example.test/index.json", "0.3.0-rc.4", "darwin", time.Now()); err == nil {
			t.Fatalf("case %d: expected validation error for %s", i, bad)
		}
	}
}

func TestCorruptStateReturnsHonestErrorNeverEmptyList(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	mgr := NewManager(ManagerOptions{
		StateDir: stateDir,
	})
	if err := os.MkdirAll(filepath.Dir(mgr.stateFilePath()), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mgr.stateFilePath(), []byte("{corrupt-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if snap, err := mgr.List(context.Background()); err == nil || !strings.Contains(err.Error(), ErrCodeStateCorrupt) {
		t.Fatalf("expected honest corrupt state error, got snap=%+v err=%v", snap, err)
	}
}

func TestProbeProfileStdoutPurityCatchesPollutionAndPassesCleanACP(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("shell test harness uses POSIX sh")
	}

	tmp := t.TempDir()
	profileDir := filepath.Join(tmp, "profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profileDir, "package.json"), []byte(`{"name":"dsh-profile-linger-acp","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-acp-app"]}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Fake clean ACP binary (shell script emitting pure JSON-RPC 2.0 responses).
	cleanBin := filepath.Join(tmp, "fake-dsh-clean.sh")
	cleanScript := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"probe-sess-1"}}\n'
      exit 0
      ;;
  esac
done
`
	if err := os.WriteFile(cleanBin, []byte(cleanScript), 0o700); err != nil {
		t.Fatal(err)
	}

	okRes := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         cleanBin,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "probe-tmp"),
		Timeout:           5 * time.Second,
	})
	if !okRes.Passed {
		t.Fatalf("expected clean probe to pass, got %+v", okRes)
	}

	// Fake polluting binary writing banner noise to stdout before JSON-RPC!
	noisyBin := filepath.Join(tmp, "fake-dsh-noisy.sh")
	noisyScript := `#!/bin/sh
printf 'plugin loaded! token=sk-secret1234567890\n'
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
`
	if err := os.WriteFile(noisyBin, []byte(noisyScript), 0o700); err != nil {
		t.Fatal(err)
	}

	badRes := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         noisyBin,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "probe-tmp-2"),
		Timeout:           5 * time.Second,
	})
	if badRes.Passed || badRes.ReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected polluted stdout probe to fail with stdout_polluted, got %+v", badRes)
	}
	if badRes.PollutedStdoutSample == "" || strings.Contains(badRes.PollutedStdoutSample, "sk-secret1234567890") {
		t.Fatalf("expected redacted non-empty polluted stdout sample, got %q", badRes.PollutedStdoutSample)
	}
}

func TestProbeProfileStdoutPurityCatchesPollutionAcrossEarlyStdinClose(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("shell test harness uses POSIX sh")
	}

	tmp := t.TempDir()
	profileDir := filepath.Join(tmp, "profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profileDir, "package.json"), []byte(`{"name":"dsh-profile-linger-acp","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-acp-app"]}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	writeBin := func(name, script string) string {
		p := filepath.Join(tmp, name)
		if err := os.WriteFile(p, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// 1. Subprocess closes stdin before emitting initialize response + polluted
	// stdout so writeFrame(session/new) deterministically hits EPIPE.
	postInitEPIPE := writeBin("post-init-epipe.sh", `#!/bin/sh
IFS= read -r _
exec <&-
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
printf 'post-init banner token=sk-secret9876543210\n'
exit 0
`)
	resPostInit := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         postInitEPIPE,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "epipe-post-init"),
		Timeout:           5 * time.Second,
	})
	if resPostInit.Passed || resPostInit.ReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected stdout_polluted on post-init EPIPE, got %+v", resPostInit)
	}
	if resPostInit.PollutedStdoutSample == "" || strings.Contains(resPostInit.PollutedStdoutSample, "sk-secret9876543210") {
		t.Fatalf("expected redacted non-empty polluted stdout sample on post-init EPIPE, got %q", resPostInit.PollutedStdoutSample)
	}

	// 2. Subprocess closes stdin immediately, emits polluted startup banner, and exits.
	earlyEPIPE := writeBin("early-epipe.sh", `#!/bin/sh
exec <&-
printf 'startup crash token=sk-earlysecret123456\n'
exit 1
`)
	resEarly := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         earlyEPIPE,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "epipe-early"),
		Timeout:           5 * time.Second,
	})
	if resEarly.Passed || resEarly.ReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected stdout_polluted on early stdin close, got %+v", resEarly)
	}
	if resEarly.PollutedStdoutSample == "" || strings.Contains(resEarly.PollutedStdoutSample, "sk-earlysecret123456") {
		t.Fatalf("expected redacted non-empty polluted stdout sample on early stdin close, got %q", resEarly.PollutedStdoutSample)
	}

	// 3. Subprocess closes stdin and exits with clean empty stdout -> handshake_failed, empty sample.
	silentExit := writeBin("silent-exit.sh", `#!/bin/sh
exec <&-
exit 1
`)
	resSilent := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         silentExit,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "epipe-silent"),
		Timeout:           5 * time.Second,
	})
	if resSilent.Passed || (resSilent.ReasonCode != RollbackReasonHandshakeFailed && resSilent.ReasonCode != RollbackReasonProcessExitFailed) {
		t.Fatalf("expected handshake_failed or process_exit_failed on silent exit, got %+v", resSilent)
	}
	if resSilent.PollutedStdoutSample != "" {
		t.Fatalf("expected empty polluted sample on silent exit, got %q", resSilent.PollutedStdoutSample)
	}

	// 4. Continuous valid JSON-RPC frames emitted after session/new EPIPE must
	// respect the bounded 1s drain window (never starving to the 5s outer
	// timeout) and kill/reap the child process cleanly.
	pacedPidFile := filepath.Join(tmp, "paced.pid")
	pacedStream := writeBin("post-init-paced-stream.sh", fmt.Sprintf(`#!/bin/sh
echo "$$" > %q
IFS= read -r _
exec <&-
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
i=0
while [ "$i" -lt 200 ]; do
  printf '{"jsonrpc":"2.0","method":"keepalive","params":{"seq":%%d}}\n' "$i"
  sleep 0.05
  i=$((i+1))
done
`, pacedPidFile))
	startPaced := time.Now()
	resPaced := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         pacedStream,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "epipe-paced"),
		Timeout:           5 * time.Second,
	})
	elapsedPaced := time.Since(startPaced)
	if resPaced.Passed || resPaced.ReasonCode != RollbackReasonSessionFailed {
		t.Fatalf("expected session_failed on continuous post-init EPIPE stream, got %+v", resPaced)
	}
	if elapsedPaced >= 3*time.Second {
		t.Fatalf("post-init EPIPE drain starved past bounded 1s window: elapsed=%v", elapsedPaced)
	}
	pidBytes, err := os.ReadFile(pacedPidFile)
	if err != nil {
		t.Fatalf("expected paced child to record pid: %v", err)
	}
	if pidStr := strings.TrimSpace(string(pidBytes)); pidStr == "" || exec.Command("kill", "-0", pidStr).Run() == nil {
		t.Fatalf("child process pid=%q was not killed and reaped after bounded EPIPE drain", pidStr)
	}

	// 5. Unthrottled tight valid JSON-RPC flood after session/new EPIPE must
	// also terminate well within the bounded drain window and reap the child.
	floodPidFile := filepath.Join(tmp, "flood.pid")
	floodStream := writeBin("post-init-flood-stream.sh", fmt.Sprintf(`#!/bin/sh
echo "$$" > %q
IFS= read -r _
exec <&-
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
while printf '{"jsonrpc":"2.0","method":"flood"}\n'; do :; done
`, floodPidFile))
	startFlood := time.Now()
	resFlood := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         floodStream,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "epipe-flood"),
		Timeout:           5 * time.Second,
	})
	elapsedFlood := time.Since(startFlood)
	if resFlood.Passed || resFlood.ReasonCode != RollbackReasonSessionFailed {
		t.Fatalf("expected session_failed on tight post-init EPIPE flood, got %+v", resFlood)
	}
	if elapsedFlood >= 3*time.Second {
		t.Fatalf("post-init EPIPE tight flood starved past bounded drain window: elapsed=%v", elapsedFlood)
	}
	floodPidBytes, err := os.ReadFile(floodPidFile)
	if err != nil {
		t.Fatalf("expected flood child to record pid: %v", err)
	}
	if pidStr := strings.TrimSpace(string(floodPidBytes)); pidStr == "" || exec.Command("kill", "-0", pidStr).Run() == nil {
		t.Fatalf("flood child process pid=%q was not killed and reaped after bounded EPIPE drain", pidStr)
	}

	// 6. Malformed JSON-RPC frame with numeric method emitted around EPIPE must
	// be caught identically to the main startup loop with a redacted sample.
	numericMethodPostInit := writeBin("numeric-method-post-init.sh", `#!/bin/sh
IFS= read -r _
exec <&-
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
printf '{"jsonrpc":"2.0","method":123,"token":"sk-nummethod1234567890"}\n'
exit 0
`)
	resNumericPostInit := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         numericMethodPostInit,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "epipe-numeric-post-init"),
		Timeout:           5 * time.Second,
	})
	if resNumericPostInit.Passed || resNumericPostInit.ReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected stdout_polluted for numeric method after post-init EPIPE, got %+v", resNumericPostInit)
	}
	if resNumericPostInit.PollutedStdoutSample == "" ||
		!strings.Contains(resNumericPostInit.PollutedStdoutSample, `"method":123`) ||
		strings.Contains(resNumericPostInit.PollutedStdoutSample, "sk-nummethod1234567890") {
		t.Fatalf("expected redacted non-empty numeric-method sample on post-init EPIPE, got %q", resNumericPostInit.PollutedStdoutSample)
	}

	numericMethodEarly := writeBin("numeric-method-early.sh", `#!/bin/sh
exec <&-
printf '{"jsonrpc":"2.0","method":456,"token":"sk-earlynum1234567890"}\n'
exit 1
`)
	resNumericEarly := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary:         numericMethodEarly,
		ManagedProfileDir: profileDir,
		TempBase:          filepath.Join(tmp, "epipe-numeric-early"),
		Timeout:           5 * time.Second,
	})
	if resNumericEarly.Passed || resNumericEarly.ReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected stdout_polluted for numeric method on early stdin close, got %+v", resNumericEarly)
	}
	if resNumericEarly.PollutedStdoutSample == "" ||
		!strings.Contains(resNumericEarly.PollutedStdoutSample, `"method":456`) ||
		strings.Contains(resNumericEarly.PollutedStdoutSample, "sk-earlynum1234567890") {
		t.Fatalf("expected redacted non-empty numeric-method sample on early stdin close, got %q", resNumericEarly.PollutedStdoutSample)
	}
}

func TestStagedCandidateCutoverLeavesLiveUntouchedOnProbeFailure(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	probePass := true
	mgr := NewManager(ManagerOptions{
		HostEnv:        map[string]string{},
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		CommandRunner: func(_ context.Context, _ string, args []string, _ map[string]string, dir string) (string, string, error) {
			manifest, _, rErr := readManagedProfileManifest(dir)
			if rErr != nil {
				return "", "", rErr
			}
			manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
			_ = writeManagedProfileManifest(dir, manifest)
			modDir := filepath.Join(dir, "node_modules", "@deepseek-ai", "dsh-feishu")
			if err := os.MkdirAll(modDir, 0o700); err != nil {
				return "", "", err
			}
			_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{
				"name": "@deepseek-ai/dsh-feishu",
				"version": "0.3.0-rc.4",
				"dsh": { "manifestVersion": 1, "bundle": { "platforms": ["darwin", "linux", "win32"] } },
				"engines": { "dsh": "^0.3.0-rc.1" }
			}`), 0o600)
			return "ok", "", nil
		},
		ProbeRunner: func(_ context.Context, opts ProbeOptions) ProbeResult {
			if !probePass {
				return ProbeResult{
					Passed:     false,
					ReasonCode: RollbackReasonStdoutPolluted,
					Diagnostic: "polluted",
					CheckedAt:  time.Now().UTC().Format(time.RFC3339),
				}
			}
			return ProbeResult{
				Passed:                 true,
				BridgeVerified:         true,
				ReadOnlyBridgeVerified: true,
				BridgeVersion:          localworkspace.DSHBridgeVersion,
				CheckedAt:              time.Now().UTC().Format(time.RFC3339),
			}
		},
	})

	// Promote generation 1 with timeline enabled.
	if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{
		PackageName: "@deepseek-ai/dsh-timeline",
		Enabled:     true,
	}); err != nil {
		t.Fatalf("enable timeline: %v", err)
	}
	liveBefore, _, err := localworkspace.ResolveDSHManagedProfileDir(stateDir)
	if err != nil {
		t.Fatalf("ResolveDSHManagedProfileDir before: %v", err)
	}
	manifestBefore, err := os.ReadFile(filepath.Join(liveBefore, "package.json"))
	if err != nil {
		t.Fatalf("read live manifest before: %v", err)
	}

	// Attempt to install feishu when probe fails — live generation MUST remain untouched.
	probePass = false
	installRes, err := mgr.Install(context.Background(), InstallRequest{
		PackageName: "@deepseek-ai/dsh-feishu",
	})
	if err != nil {
		t.Fatalf("Install rollback case returned unexpected err: %v", err)
	}
	if !installRes.RolledBack || installRes.Installed || installRes.Enabled || installRes.RollbackReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected staged candidate discarded cleanly, got %+v", installRes)
	}
	liveAfter, _, err := localworkspace.ResolveDSHManagedProfileDir(stateDir)
	if err != nil {
		t.Fatalf("ResolveDSHManagedProfileDir after: %v", err)
	}
	if liveAfter != liveBefore {
		t.Fatalf("live profile generation changed on failed candidate! before=%q after=%q", liveBefore, liveAfter)
	}
	manifestAfter, err := os.ReadFile(filepath.Join(liveAfter, "package.json"))
	if err != nil || string(manifestAfter) != string(manifestBefore) {
		t.Fatalf("live manifest mutated on failed candidate! before=%s after=%s err=%v", manifestBefore, manifestAfter, err)
	}
}

func TestProbeProfileStdoutPurityStrictProtocolDrainAndExitCode(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("shell test harness uses POSIX sh")
	}

	tmp := t.TempDir()
	profileDir := filepath.Join(tmp, "profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profileDir, "package.json"), []byte(`{"name":"dsh-profile-linger-acp","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-acp-app"]}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	writeBin := func(name, script string) string {
		p := filepath.Join(tmp, name)
		if err := os.WriteFile(p, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// 1. Wrong initialize protocolVersion must fail.
	badProto := writeBin("bad-proto.sh", `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":99}}\n'; exit 0 ;;
  esac
done
`)
	if res := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary: badProto, ManagedProfileDir: profileDir, TempBase: filepath.Join(tmp, "p1"), Timeout: 5 * time.Second,
	}); res.Passed || res.ReasonCode != RollbackReasonHandshakeFailed {
		t.Fatalf("expected handshake_failed for bad protocolVersion, got %+v", res)
	}

	// 2. Stray non-JSON line emitted AFTER session/new during shutdown drain must fail.
	shutdownNoise := writeBin("shutdown-noise.sh", `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n' ;;
    *'"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}\n'
      printf 'teardown banner noise\n'
      exit 0
      ;;
  esac
done
`)
	if res := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary: shutdownNoise, ManagedProfileDir: profileDir, TempBase: filepath.Join(tmp, "p2"), Timeout: 5 * time.Second,
	}); res.Passed || res.ReasonCode != RollbackReasonStdoutPolluted {
		t.Fatalf("expected stdout_polluted during shutdown drain, got %+v", res)
	}

	// 3. Non-zero exit code after session/new must fail.
	nonZeroExit := writeBin("nonzero.sh", `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n' ;;
    *'"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}\n'
      exit 7
      ;;
  esac
done
`)
	if res := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary: nonZeroExit, ManagedProfileDir: profileDir, TempBase: filepath.Join(tmp, "p3"), Timeout: 5 * time.Second,
	}); res.Passed || res.ReasonCode != RollbackReasonProcessExitFailed {
		t.Fatalf("expected process_exit_failed on exit code 7, got %+v", res)
	}

	// 4. Missing candidate package.json fails immediately at stage step.
	if res := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
		DSHBinary: nonZeroExit, ManagedProfileDir: filepath.Join(tmp, "missing-dir"), TempBase: filepath.Join(tmp, "p4"), Timeout: 5 * time.Second,
	}); res.Passed || res.ReasonCode != RollbackReasonStageFailed {
		t.Fatalf("expected stage_failed on missing candidate dir, got %+v", res)
	}
}

func TestPostInstallManifestVerificationAndMarketPinning(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	// 1. Exit 0 install with MISSING node_modules/<pkg>/package.json must be rejected (P1-05).
	mgrMissingDisk := NewManager(ManagerOptions{
		HostEnv:        map[string]string{},
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		CommandRunner: func(_ context.Context, _ string, _ []string, _ map[string]string, dir string) (string, string, error) {
			manifest, _, _ := readManagedProfileManifest(dir)
			manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
			_ = writeManagedProfileManifest(dir, manifest)
			// Intentionally do NOT write node_modules/@deepseek-ai/dsh-feishu/package.json.
			return "ok", "", nil
		},
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})
	if _, err := mgrMissingDisk.Install(context.Background(), InstallRequest{
		PackageName: "@deepseek-ai/dsh-feishu",
	}); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidPackageSpec) {
		t.Fatalf("expected INVALID_PACKAGE_SPEC for missing installed package.json, got %v", err)
	}

	// 2. Market git install pins exact commit and requires ConfirmRisks for community entries (P1-04).
	const pinnedSHA = "0123456789abcdef0123456789abcdef01234567"
	var marketArgs []string
	mgrMarket := NewManager(ManagerOptions{
		HostEnv:        map[string]string{},
		StateDir:       t.TempDir(),
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		CommandRunner: func(_ context.Context, _ string, args []string, _ map[string]string, dir string) (string, string, error) {
			marketArgs = append([]string(nil), args...)
			manifest, _, _ := readManagedProfileManifest(dir)
			manifest.Dependencies["acme-dsh-helper"] = "1.2.0"
			_ = writeManagedProfileManifest(dir, manifest)
			modDir := filepath.Join(dir, "node_modules", "acme-dsh-helper")
			_ = os.MkdirAll(modDir, 0o700)
			_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{
				"name": "acme-dsh-helper",
				"version": "1.2.0",
				"dsh": { "manifestVersion": 1, "bundle": { "platforms": ["darwin", "linux", "win32"] } },
				"engines": { "dsh": "^0.3.0-rc.1" }
			}`), 0o600)
			return "ok", "", nil
		},
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})
	// Seed validated market cache.
	if err := mgrMarket.writeMarketCacheLocked(context.Background(), &MarketIndexSummary{
		IndexURL:    "https://market.example.test/index.json",
		Title:       "Community Market",
		RefreshedAt: time.Now().UTC().Format(time.RFC3339),
		PluginCount: 1,
		Plugins: []ExtensionEntry{{
			PackageName:      "acme-dsh-helper",
			Category:         CategoryMarket,
			Title:            "Acme Helper",
			Status:           "not_installed",
			AvailableVersion: "1.2.0",
			Official:         false,
			SourceType:       "git",
			SourceGitURL:     "https://github.com/acme/dsh-helper",
			SourceCommit:     pinnedSHA,
			ManifestVersion:  1,
			EnginesDSH:       "^0.3.0-rc.1",
			Platforms:        []string{"darwin", "linux", "win32"},
		}},
	}); err != nil {
		t.Fatalf("seed market cache: %v", err)
	}
	if _, err := mgrMarket.Install(context.Background(), InstallRequest{
		PackageName: "acme-dsh-helper",
		SourceType:  "market",
		Version:     "1.2.0",
		GitURL:      "https://github.com/acme/dsh-helper",
		GitCommit:   pinnedSHA,
	}); err == nil || !strings.Contains(err.Error(), ErrCodeConfirmationRequired) {
		t.Fatalf("expected CONFIRMATION_REQUIRED for community market item, got %v", err)
	}
	res, err := mgrMarket.Install(context.Background(), InstallRequest{
		PackageName:  "acme-dsh-helper",
		SourceType:   "market",
		Version:      "1.2.0",
		GitURL:       "https://github.com/acme/dsh-helper",
		GitCommit:    pinnedSHA,
		ConfirmRisks: true,
	})
	if err != nil || !res.Installed || !res.Enabled {
		t.Fatalf("expected pinned market git install to succeed, got res=%+v err=%v", res, err)
	}
	wantSpec := "git+https://github.com/acme/dsh-helper#" + pinnedSHA
	if strings.Join(marketArgs, " ") != "plugin --profile linger-acp add "+wantSpec {
		t.Fatalf("expected pinned git spec %q, got %v", wantSpec, marketArgs)
	}
}

func TestUninstallFailurePreservesLiveStateNeverFalseUninstalled(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	removeMode := "install"
	hasPnpm := true
	mgr := NewManager(ManagerOptions{
		HostEnv:        map[string]string{},
		StateDir:       stateDir,
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		PnpmLookup: func(map[string]string) string {
			if !hasPnpm {
				return ""
			}
			return "/usr/local/bin/pnpm"
		},
		CommandRunner: func(_ context.Context, _ string, args []string, _ map[string]string, dir string) (string, string, error) {
			if len(args) >= 4 && args[3] == "add" {
				manifest, _, _ := readManagedProfileManifest(dir)
				manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
				_ = writeManagedProfileManifest(dir, manifest)
				modDir := filepath.Join(dir, "node_modules", "@deepseek-ai", "dsh-feishu")
				_ = os.MkdirAll(modDir, 0o700)
				_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{
					"name": "@deepseek-ai/dsh-feishu",
					"version": "0.3.0-rc.4",
					"dsh": { "manifestVersion": 1, "bundle": { "platforms": ["darwin", "linux", "win32"] } },
					"engines": { "dsh": "^0.3.0-rc.1" }
				}`), 0o600)
				return "ok", "", nil
			}
			switch removeMode {
			case "cmd_error":
				return "", "remove exploded", errors.New("exit status 1")
			case "leftover_dep":
				// Exits 0 without actually removing dependency from package.json!
				return "ok", "", nil
			case "ok":
				manifest, _, _ := readManagedProfileManifest(dir)
				delete(manifest.Dependencies, "@deepseek-ai/dsh-feishu")
				_ = writeManagedProfileManifest(dir, manifest)
				_ = os.RemoveAll(filepath.Join(dir, "node_modules", "@deepseek-ai", "dsh-feishu"))
				return "ok", "", nil
			}
			return "", "", errors.New("unexpected mode")
		},
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})

	if _, err := mgr.Install(context.Background(), InstallRequest{PackageName: "@deepseek-ai/dsh-feishu"}); err != nil {
		t.Fatalf("install feishu: %v", err)
	}

	// 1. Missing pnpm refuses uninstall and preserves live install.
	hasPnpm = false
	if _, err := mgr.Uninstall(context.Background(), UninstallRequest{PackageName: "@deepseek-ai/dsh-feishu"}); err == nil || !strings.Contains(err.Error(), ErrCodePackageManagerMissing) {
		t.Fatalf("expected PACKAGE_MANAGER_MISSING on uninstall without pnpm, got %v", err)
	}
	hasPnpm = true

	// 2. Command error returns ErrCodeUninstallFailed and preserves live install.
	removeMode = "cmd_error"
	if _, err := mgr.Uninstall(context.Background(), UninstallRequest{PackageName: "@deepseek-ai/dsh-feishu"}); err == nil || !strings.Contains(err.Error(), ErrCodeUninstallFailed) {
		t.Fatalf("expected EXTENSION_UNINSTALL_FAILED on cmd error, got %v", err)
	}

	// 3. Exit 0 but leftover dependency returns ErrCodeUninstallFailed and preserves live install.
	removeMode = "leftover_dep"
	if _, err := mgr.Uninstall(context.Background(), UninstallRequest{PackageName: "@deepseek-ai/dsh-feishu"}); err == nil || !strings.Contains(err.Error(), ErrCodeUninstallFailed) {
		t.Fatalf("expected EXTENSION_UNINSTALL_FAILED on leftover dep, got %v", err)
	}

	// Verify live state STILL has feishu installed.
	snap, err := mgr.List(context.Background())
	if err != nil {
		t.Fatalf("List after failed uninstalls: %v", err)
	}
	if !snap.ConnectorExtensions[0].Installed {
		t.Fatalf("failed uninstall must preserve live installation, got %+v", snap.ConnectorExtensions[0])
	}

	// 4. Clean remove succeeds and promotes cleanly.
	removeMode = "ok"
	unRes, err := mgr.Uninstall(context.Background(), UninstallRequest{PackageName: "@deepseek-ai/dsh-feishu"})
	if err != nil || !unRes.Uninstalled || unRes.Snapshot.ConnectorExtensions[0].Installed {
		t.Fatalf("expected clean uninstall, got res=%+v err=%v", unRes, err)
	}
}

func TestMarketCacheSplitCorruptRecoveryCustomResolveAndExpiredContext(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	customBin := filepath.Join(t.TempDir(), "dsh-custom")
	// P1-12: Custom ResolveDSH overrides PATH discovery.
	mgr := NewManager(ManagerOptions{
		StateDir:       stateDir,
		DSHPackageRoot: pkgRoot,
		ResolveDSH: func(context.Context) (string, string, map[string]string, bool, error) {
			return customBin, "0.3.0-rc.4", map[string]string{"CUSTOM": "1"}, true, nil
		},
		ProbeRunner: func(_ context.Context, opts ProbeOptions) ProbeResult {
			if opts.DSHBinary != customBin {
				return ProbeResult{Passed: false, Diagnostic: "wrong binary: " + opts.DSHBinary}
			}
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})

	// P1-07: Corrupt market cache file is auto-discarded without wedging core List() or SetEnabled().
	if err := privatefs.EnsureDir(filepath.Dir(mgr.marketCacheFilePath())); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mgr.marketCacheFilePath(), []byte("{corrupt-market-cache"), 0o600); err != nil {
		t.Fatal(err)
	}
	snap, err := mgr.List(context.Background())
	if err != nil {
		t.Fatalf("corrupt market cache must not wedge List(): %v", err)
	}
	if snap.MarketIndex != nil || !snap.DSHInstalled || snap.DSHVersion != "0.3.0-rc.4" {
		t.Fatalf("expected discarded corrupt cache & valid snapshot, got %+v", snap)
	}
	if _, statErr := os.Stat(mgr.marketCacheFilePath()); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected corrupt market cache file removed, stat err=%v", statErr)
	}

	// P1-12: Probe uses custom resolved binary.
	probeRes, err := mgr.Probe(context.Background(), ProbeRequest{})
	if err != nil || !probeRes.Passed {
		t.Fatalf("expected Probe to use custom ResolveDSH binary, got res=%+v err=%v", probeRes, err)
	}

	// P1-13: Expired context aborts before acquiring lock or committing stale mutation!
	expiredCtx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	if _, err := mgr.SetEnabled(expiredCtx, ToggleRequest{
		PackageName: "@deepseek-ai/dsh-timeline",
		Enabled:     true,
	}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded on expired toggle, got %v", err)
	}

	// P1-13: Contended lock with waiting request expiring before lock release must NOT execute later.
	started := make(chan struct{})
	release := make(chan struct{})
	var mu sync.Mutex
	probeCount := 0
	contendMgr := NewManager(ManagerOptions{
		StateDir:       t.TempDir(),
		DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
		DSHPackageRoot: pkgRoot,
		ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
			mu.Lock()
			probeCount++
			callNum := probeCount
			mu.Unlock()
			if callNum == 1 {
				close(started)
				<-release
			}
			return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		},
	})
	firstDone := make(chan error, 1)
	go func() {
		_, e := contendMgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true})
		firstDone <- e
	}()
	<-started

	shortCtx, shortCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer shortCancel()
	_, secondErr := contendMgr.SetEnabled(shortCtx, ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: false})
	close(release)
	if err := <-firstDone; err != nil {
		t.Fatalf("first toggle failed: %v", err)
	}
	if !errors.Is(secondErr, context.DeadlineExceeded) {
		t.Fatalf("expected waiting toggle to abort with DeadlineExceeded, got %v", secondErr)
	}
	// Timeline MUST remain enabled (the expired disable never ran!).
	afterSnap, err := contendMgr.List(context.Background())
	if err != nil || !afterSnap.BuiltinExtensions[0].Enabled {
		t.Fatalf("expired queued toggle must not have mutated state: snap=%+v err=%v", afterSnap, err)
	}

	// P2-3: MCP endpoint normalization strips trailing slashes and default ports.
	if got := redactMCPEndpoint("streamable_http", map[string]any{"url": "https://mcp.example.test:443/timeline/?token=secret"}); got != "https://mcp.example.test/timeline" {
		t.Fatalf("unexpected normalized endpoint: %q", got)
	}
}

func TestListPermissionErrorDoesNotCollapseToEmptyList(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("chmod 0000 permission test requires non-root POSIX")
	}

	stateDir := t.TempDir()
	mgr := NewManager(ManagerOptions{StateDir: stateDir})
	if err := privatefs.EnsureDir(filepath.Dir(mgr.stateFilePath())); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mgr.stateFilePath(), []byte(`{"schema":"linger.dsh-extensions-state/v1"}`), 0o000); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(mgr.stateFilePath(), 0o600) }()

	if _, err := mgr.List(context.Background()); err == nil {
		t.Fatal("expected permission error on unreadable state file, got nil")
	}
}

func TestRound2HardeningP0P1P2Regressions(t *testing.T) {
	t.Run("P0_revokes_live_readiness_on_failed_probe_and_never_uses_persisted_fallback", func(t *testing.T) {
		localworkspace.ResetDSHBridgeVerificationForTest()
		t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		probeOK := true
		mgr := NewManager(ManagerOptions{
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				if probeOK {
					return ProbeResult{
						Passed:                 true,
						BridgeVerified:         true,
						ReadOnlyBridgeVerified: true,
						BridgeVersion:          localworkspace.DSHBridgeVersion,
						CheckedAt:              time.Now().UTC().Format(time.RFC3339),
					}
				}
				return ProbeResult{
					Passed:     false,
					ReasonCode: RollbackReasonProbeTimeout,
					Diagnostic: "probe timed out",
					CheckedAt:  time.Now().UTC().Format(time.RFC3339),
				}
			},
		})
		resOK, err := mgr.Probe(context.Background(), ProbeRequest{})
		if err != nil || !resOK.Snapshot.BridgeReady || !resOK.Snapshot.ReadOnlySweepEnforced {
			t.Fatalf("expected live ready after verified probe, got res=%+v err=%v", resOK, err)
		}

		// Simulate process restart (in-memory verification map cleared): MUST NOT fall back to disk state!
		localworkspace.ResetDSHBridgeVerificationForTest()
		snapRestart, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List after restart: %v", err)
		}
		if snapRestart.BridgeReady || snapRestart.ReadOnlySweepEnforced {
			t.Fatalf("must never fall back to persisted readiness across restart, got %+v", snapRestart)
		}

		// Re-verify live, then fail a subsequent probe -> MUST immediately revoke readiness!
		_, _ = mgr.Probe(context.Background(), ProbeRequest{})
		probeOK = false
		resFail, err := mgr.Probe(context.Background(), ProbeRequest{})
		if err != nil {
			t.Fatalf("failed probe returned error: %v", err)
		}
		if resFail.Snapshot.BridgeReady || resFail.Snapshot.ReadOnlySweepEnforced {
			t.Fatalf("failed probe MUST revoke live bridge readiness, got %+v", resFail.Snapshot)
		}
	})

	t.Run("P1_01_generation_grace_retention_disable_probe_atomic_state_and_no_abs_symlinks", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
		probePass := true
		mgr := NewManager(ManagerOptions{
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			Now:            func() time.Time { return now },
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: probePass, ReasonCode: RollbackReasonStdoutPolluted, CheckedAt: now.Format(time.RFC3339)}
			},
		})
		// Generation 1: enable timeline.
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true}); err != nil {
			t.Fatalf("enable timeline: %v", err)
		}
		gen1Dir, gen1ID, err := localworkspace.ResolveDSHManagedProfileDir(stateDir)
		if err != nil || gen1ID == "" {
			t.Fatalf("resolve gen1: dir=%q id=%q err=%v", gen1Dir, gen1ID, err)
		}
		// State file MUST be bundled inside the generation directory.
		if _, err := os.Stat(filepath.Join(filepath.Dir(filepath.Dir(gen1Dir)), StateFileName)); err != nil {
			t.Fatalf("expected state bundled inside generation dir: %v", err)
		}

		// Disabling MUST run the probe; if probe fails, rollback and keep timeline enabled!
		probePass = false
		disFail, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: false})
		if err != nil {
			t.Fatalf("disable rollback: %v", err)
		}
		if !disFail.RolledBack || !disFail.Enabled || !disFail.Snapshot.BuiltinExtensions[0].Enabled {
			t.Fatalf("failed disable probe must keep extension enabled, got %+v", disFail)
		}

		// Acquire an active session lease on gen1: disabling creates gen2 while
		// RETAINING gen1 for as long as the active session holds its lease!
		lease1, leaseErr := localworkspace.AcquireActiveDSHManagedProfileLease(stateDir)
		if leaseErr != nil || lease1 == nil {
			t.Fatalf("acquire active lease on gen1: (%+v, %v)", lease1, leaseErr)
		}
		probePass = true
		now = now.Add(1 * time.Minute)
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: false}); err != nil {
			_ = lease1.Close()
			t.Fatalf("disable pass: %v", err)
		}
		if _, err := os.Stat(filepath.Join(gen1Dir, "package.json")); err != nil {
			_ = lease1.Close()
			t.Fatalf("superseded gen1 must be retained while active chat holds its lease: %v", err)
		}

		// Once the active chat finishes and releases lease1, the next cutover (gen3)
		// cleanly reclaims gen1!
		if err := lease1.Close(); err != nil {
			t.Fatalf("release lease1: %v", err)
		}
		now = now.Add(20 * time.Minute)
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true}); err != nil {
			t.Fatalf("re-enable gen3: %v", err)
		}
		if _, err := os.Stat(filepath.Join(gen1Dir, "package.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("released retired gen1 should be reclaimed on next cutover, stat err=%v", err)
		}

		// Reject copying an absolute symlink inside node_modules during staging!
		if runtime.GOOS != "windows" {
			gen3Dir, _, _ := localworkspace.ResolveDSHManagedProfileDir(stateDir)
			nmDir := filepath.Join(gen3Dir, "node_modules")
			_ = os.MkdirAll(nmDir, 0o700)
			if err := os.Symlink("/tmp", filepath.Join(nmDir, "bad-abs-link")); err == nil {
				if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: false}); err == nil || !strings.Contains(err.Error(), ErrCodeStateCorrupt) {
					t.Fatalf("expected ErrCodeStateCorrupt refusing absolute symlink copy, got %v", err)
				}
			}
		}
	})

	t.Run("P1_02_probe_stdout_closed_before_exit_timeout_never_deadlocks", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX shell fixture")
		}
		tmp := t.TempDir()
		profileDir := filepath.Join(tmp, "profile")
		_ = os.MkdirAll(profileDir, 0o700)
		_ = os.WriteFile(filepath.Join(profileDir, "package.json"), []byte(`{"name":"dsh-profile-linger-acp","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-acp-app"]}}}`), 0o600)

		// Child emits initialize + session/new, closes stdout (exec 1>&-), then sleeps past timeout.
		hangBin := filepath.Join(tmp, "hang-after-eof.sh")
		_ = os.WriteFile(hangBin, []byte(`#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n' ;;
    *'"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}\n'
      exec 1>&-
      sleep 10
      exit 0
      ;;
  esac
done
`), 0o700)

		started := time.Now()
		res := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
			DSHBinary:         hangBin,
			ManagedProfileDir: profileDir,
			TempBase:          filepath.Join(tmp, "p-hang"),
			Timeout:           1500 * time.Millisecond,
		})
		if res.Passed || res.ReasonCode != RollbackReasonProbeTimeout {
			t.Fatalf("expected bounded probe_timeout without deadlock, got %+v", res)
		}
		if elapsed := time.Since(started); elapsed > 6*time.Second {
			t.Fatalf("probe took too long (%v), possible deadlock", elapsed)
		}
	})

	t.Run("P1_04_market_source_swap_rejected_and_spoofed_official_requires_confirm", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		mgr := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		})
		if err := mgr.writeMarketCacheLocked(context.Background(), &MarketIndexSummary{
			IndexURL:    "https://market.example.test/index.json",
			Title:       "Market",
			RefreshedAt: time.Now().UTC().Format(time.RFC3339),
			PluginCount: 1,
			Plugins: []ExtensionEntry{{
				PackageName:      "@deepseek-ai/dsh-feishu",
				Category:         CategoryMarket,
				Title:            "Feishu Custom",
				Status:           "not_installed",
				AvailableVersion: "0.3.0-rc.4",
				SourceType:       "npm",
				SourceRegistry:   "https://evil-registry.example.test/npm",
			}},
		}); err != nil {
			t.Fatal(err)
		}

		// List must mark official=false because registry is third-party, NOT bare package name!
		snap, err := mgr.List(context.Background())
		if err != nil || snap.MarketIndex == nil || snap.MarketIndex.Plugins[0].Official {
			t.Fatalf("official-named package on custom registry must have Official=false, got %+v err=%v", snap, err)
		}

		// Same version but swapped registry MUST be rejected!
		if _, err := mgr.Install(context.Background(), InstallRequest{
			PackageName:  "@deepseek-ai/dsh-feishu",
			Version:      "0.3.0-rc.4",
			SourceType:   "market",
			Registry:     "https://other-registry.example.test/npm",
			ConfirmRisks: true,
		}); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidMarketIndex) {
			t.Fatalf("expected ErrCodeInvalidMarketIndex on registry swap, got %v", err)
		}

		// Matching custom registry WITHOUT ConfirmRisks MUST require confirmation!
		if _, err := mgr.Install(context.Background(), InstallRequest{
			PackageName: "@deepseek-ai/dsh-feishu",
			Version:     "0.3.0-rc.4",
			SourceType:  "market",
			Registry:    "https://evil-registry.example.test/npm",
		}); err == nil || !strings.Contains(err.Error(), ErrCodeConfirmationRequired) {
			t.Fatalf("expected ErrCodeConfirmationRequired for official-named package on custom registry, got %v", err)
		}
	})

	t.Run("P1_05_unpinned_disk_version_and_unknown_dsh_version_fail_closed", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		mgr := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
			CommandRunner: func(_ context.Context, _ string, _ []string, _ map[string]string, dir string) (string, string, error) {
				manifest, _, _ := readManagedProfileManifest(dir)
				manifest.Dependencies["acme-unpinned"] = "*"
				_ = writeManagedProfileManifest(dir, manifest)
				modDir := filepath.Join(dir, "node_modules", "acme-unpinned")
				_ = os.MkdirAll(modDir, 0o700)
				// Missing/invalid version on disk!
				_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"acme-unpinned","version":"not-semver"}`), 0o600)
				return "ok", "", nil
			},
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
			},
		})
		if _, err := mgr.Install(context.Background(), InstallRequest{
			PackageName:  "acme-unpinned",
			ConfirmRisks: true,
		}); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidPackageSpec) {
			t.Fatalf("expected invalid disk version rejected for unpinned install, got %v", err)
		}

		// Missing engines.dsh with empty/unknown runtime version must fail closed!
		if err := validateManifestCompatibility(&dshPackageManifestJSON{Name: "acme-no-engines", Version: "1.0.0"}, "", "darwin"); err == nil || !strings.Contains(err.Error(), ErrCodeIncompatibleRuntime) {
			t.Fatalf("expected unknown runtime version rejected even without engines.dsh, got %v", err)
		}
	})

	t.Run("P1_06_inconsistent_missing_dep_refuses_uninstall_never_reports_success", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		// Seed legacy profile where non-builtin pkg is in bundles & disk but missing from dependencies!
		profDir := localworkspace.DSHManagedProfileDir(stateDir)
		_ = os.MkdirAll(filepath.Join(profDir, "node_modules", "orphan-ext"), 0o700)
		_ = os.WriteFile(filepath.Join(profDir, "package.json"), []byte(`{
			"name": "dsh-profile-linger-acp",
			"private": true,
			"dependencies": {},
			"dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app", "orphan-ext"] } }
		}`), 0o600)
		_ = os.WriteFile(filepath.Join(profDir, "node_modules", "orphan-ext", "package.json"), []byte(`{"name":"orphan-ext","version":"1.0.0"}`), 0o600)

		mgr := NewManager(ManagerOptions{
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		})
		if res, err := mgr.Uninstall(context.Background(), UninstallRequest{PackageName: "orphan-ext"}); err == nil || !strings.Contains(err.Error(), ErrCodeUninstallFailed) {
			t.Fatalf("expected ErrCodeUninstallFailed on inconsistent non-builtin missing dep, got res=%+v err=%v", res, err)
		}
	})

	t.Run("P1_07_empty_market_cache_discarded_and_refresh_omits_duplicate_snapshot_market", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		mgr := NewManager(ManagerOptions{
			StateDir:          stateDir,
			DSHBinaryPath:     filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot:    pkgRoot,
			AllowLoopbackHTTP: true,
		})
		_ = privatefs.EnsureDir(filepath.Dir(mgr.marketCacheFilePath()))
		// Empty market_index object that previously caused persistent 502 in TeamHub.
		_ = os.WriteFile(mgr.marketCacheFilePath(), []byte(`{"schema":"linger.dsh-market-cache/v1","market_index":{}}`), 0o600)
		snap, err := mgr.List(context.Background())
		if err != nil || snap.MarketIndex != nil {
			t.Fatalf("empty market_index object must be discarded to nil, got snap=%+v err=%v", snap, err)
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"format":1,"title":{"en":"M"},"plugins":[]}`))
		}))
		defer srv.Close()
		refreshed, err := mgr.RefreshMarket(context.Background(), MarketRefreshRequest{IndexURL: srv.URL + "/index.json"})
		if err != nil {
			t.Fatalf("RefreshMarket: %v", err)
		}
		if refreshed.MarketIndex == nil || refreshed.Snapshot == nil || refreshed.Snapshot.MarketIndex != nil {
			t.Fatalf("RefreshMarket must not duplicate MarketIndex inside Snapshot on wire: %+v", refreshed)
		}
	})

	t.Run("P1_09_missing_manifest_under_active_pointer_is_corrupt_and_empty_skills_dir_ok", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		// Add empty skills directory to timeline bundle (ReadDir(128) returns io.EOF on empty dir!).
		emptySkillsDir := filepath.Join(pkgRoot, "node_modules", "@deepseek-ai", "dsh-timeline", "skills")
		_ = os.RemoveAll(emptySkillsDir)
		_ = os.MkdirAll(emptySkillsDir, 0o700)

		mgr := NewManager(ManagerOptions{
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
			},
		})
		// Empty skills dir must succeed cleanly without io.EOF error!
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true}); err != nil {
			t.Fatalf("empty skills directory must not fail with io.EOF: %v", err)
		}

		// Delete package.json from active generation while active-profile.json pointer still exists!
		activeDir, _, err := localworkspace.ResolveDSHManagedProfileDir(stateDir)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(filepath.Join(activeDir, "package.json")); err != nil {
			t.Fatal(err)
		}
		if _, err := mgr.List(context.Background()); err == nil || !strings.Contains(err.Error(), ErrCodeStateCorrupt) {
			t.Fatalf("missing manifest under active pointer MUST return ErrCodeStateCorrupt, got %v", err)
		}
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: false}); err == nil || !strings.Contains(err.Error(), ErrCodeStateCorrupt) {
			t.Fatalf("missing manifest under active pointer MUST refuse reset in SetEnabled, got %v", err)
		}
	})

	t.Run("P1_12_and_P2_custom_resolver_no_path_fallback_and_double_ignore_scripts", func(t *testing.T) {
		// P1-12: When ResolveDSH reports broken/missing custom path, NEVER fall back to PATH binary!
		fakePathDir := t.TempDir()
		_ = os.WriteFile(filepath.Join(fakePathDir, "dsh"), []byte("#!/bin/sh\nexit 0\n"), 0o700)
		mgrBroken := NewManager(ManagerOptions{
			StateDir: t.TempDir(),
			HostEnv:  map[string]string{"PATH": fakePathDir},
			ResolveDSH: func(context.Context) (string, string, map[string]string, bool, error) {
				return "", "", nil, false, nil
			},
		})
		snap, err := mgrBroken.List(context.Background())
		if err != nil {
			t.Fatalf("List with ResolveDSH ok=false: %v", err)
		}
		if snap.DSHInstalled {
			t.Fatalf("ResolveDSH ok=false MUST NOT fall back to PATH binary, got %+v", snap)
		}

		// P2: Verify staged candidate writes .npmrc ignore-scripts=true AND cmdEnv sets npm_config_ignore_scripts=true!
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		var capturedEnv map[string]string
		var sawNpmrc bool
		mgrP2 := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
			CommandRunner: func(_ context.Context, _ string, _ []string, env map[string]string, dir string) (string, string, error) {
				capturedEnv = env
				if b, rErr := os.ReadFile(filepath.Join(dir, ".npmrc")); rErr == nil && strings.Contains(string(b), "ignore-scripts=true") {
					sawNpmrc = true
				}
				manifest, _, _ := readManagedProfileManifest(dir)
				manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
				_ = writeManagedProfileManifest(dir, manifest)
				modDir := filepath.Join(dir, "node_modules", "@deepseek-ai", "dsh-feishu")
				_ = os.MkdirAll(modDir, 0o700)
				_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh-feishu","version":"0.3.0-rc.4","engines":{"dsh":"^0.3.0-rc.1"}}`), 0o600)
				return "ok", "", nil
			},
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
			},
		})
		if _, err := mgrP2.Install(context.Background(), InstallRequest{PackageName: "@deepseek-ai/dsh-feishu"}); err != nil {
			t.Fatalf("Install for P2 check: %v", err)
		}
		if !sawNpmrc || capturedEnv["npm_config_ignore_scripts"] != "true" {
			t.Fatalf("expected double ignore-scripts enforcement (.npmrc=%v env=%+v)", sawNpmrc, capturedEnv)
		}
	})
}

func TestCodexRound3ClosureRegressions(t *testing.T) {
	t.Run("P1_1_version_bound_live_readiness_rejects_unversioned_and_mismatched_version", func(t *testing.T) {
		localworkspace.ResetDSHBridgeVerificationForTest()
		t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.4.0")
		fakeBin := filepath.Join(t.TempDir(), "dsh")
		_ = os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o700)

		// Recording verified with empty DSHVersion OR older version 0.3.0-rc.4 MUST NOT satisfy 0.4.0!
		localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
			BinaryPath:           fakeBin,
			DSHVersion:           "",
			BridgeVersion:        "1.0.0",
			ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
			ReadOnlySweep:        true,
			PreExecuteRegistered: true,
			Verified:             true,
		})
		mgr := NewManager(ManagerOptions{
			StateDir:       stateDir,
			DSHBinaryPath:  fakeBin,
			DSHPackageRoot: pkgRoot,
		})
		snap, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		if snap.BridgeReady || snap.ReadOnlySweepEnforced {
			t.Fatalf("unversioned bridge record MUST NOT satisfy DSH 0.4.0, got %+v", snap)
		}

		localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
			BinaryPath:           fakeBin,
			DSHVersion:           "0.3.0-rc.4",
			BridgeVersion:        "1.0.0",
			ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
			ReadOnlySweep:        true,
			PreExecuteRegistered: true,
			Verified:             true,
		})
		snapOld, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List old version: %v", err)
		}
		if snapOld.BridgeReady || snapOld.ReadOnlySweepEnforced {
			t.Fatalf("0.3.0-rc.4 bridge record MUST NOT satisfy 0.4.0, got %+v", snapOld)
		}

		localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
			BinaryPath:           fakeBin,
			DSHVersion:           "0.4.0",
			BridgeVersion:        "1.0.0",
			ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
			ReadOnlySweep:        true,
			PreExecuteRegistered: true,
			Verified:             true,
		})
		snapMatch, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List exact version: %v", err)
		}
		if !snapMatch.BridgeReady || !snapMatch.ReadOnlySweepEnforced {
			t.Fatalf("exact (binaryPath, 0.4.0) bridge record MUST satisfy List, got %+v", snapMatch)
		}
	})

	t.Run("P1_2_long_session_lease_protects_G1_beyond_15m_across_G2_and_G3_then_reclaims_on_release", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		nowTime := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
		mgr := NewManager(ManagerOptions{
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			Now:            func() time.Time { return nowTime },
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: true, CheckedAt: nowTime.Format(time.RFC3339)}
			},
		})

		// Create G1 (enable timeline) and acquire an active session lease on G1.
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true}); err != nil {
			t.Fatalf("enable G1: %v", err)
		}
		leaseG1, err := localworkspace.AcquireActiveDSHManagedProfileLease(stateDir)
		if err != nil || leaseG1 == nil || leaseG1.GenerationID == "" {
			t.Fatalf("AcquireActiveDSHManagedProfileLease(G1) = (%+v, %v)", leaseG1, err)
		}
		defer func() { _ = leaseG1.Close() }()

		// Advance 2 hours (> 15m!) and publish G2, then advance another 2 hours and publish G3.
		nowTime = nowTime.Add(2 * time.Hour)
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: false}); err != nil {
			t.Fatalf("publish G2: %v", err)
		}
		_, genG2, _ := localworkspace.ResolveDSHManagedProfileDir(stateDir)
		nowTime = nowTime.Add(2 * time.Hour)
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true}); err != nil {
			t.Fatalf("publish G3: %v", err)
		}

		// G1 MUST STILL EXIST intact because leaseG1 is held!
		if _, err := os.Stat(filepath.Join(leaseG1.ProfileDir, "package.json")); err != nil {
			t.Fatalf("leased G1 was deleted while active session still held lease: %v", err)
		}
		// Unleased G2 MUST have been reclaimed!
		if _, err := os.Stat(filepath.Join(localworkspace.DSHManagedGenerationsDir(stateDir), genG2)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected unleased retired G2 %s to be reclaimed, stat err=%v", genG2, err)
		}

		// Also verify cross-process-style shared OS file lock (without in-process refcount) protects G1.
		if err := leaseG1.Close(); err != nil {
			t.Fatalf("close in-proc leaseG1: %v", err)
		}
		extLockFile, err := privatefs.OpenLock(localworkspace.DSHManagedGenerationLeasePath(stateDir, leaseG1.GenerationID), false)
		if err != nil {
			t.Fatalf("OpenLock external shared lock: %v", err)
		}
		if err := privatefs.LockShared(extLockFile); err != nil {
			_ = extLockFile.Close()
			t.Fatalf("LockShared external: %v", err)
		}
		reclaimed, inUse, rcErr := localworkspace.ReclaimUnusedDSHGeneration(stateDir, leaseG1.GenerationID)
		if rcErr != nil || reclaimed || !inUse {
			_ = extLockFile.Close()
			t.Fatalf("expected external shared lock to protect G1 (reclaimed=%v inUse=%v err=%v)", reclaimed, inUse, rcErr)
		}
		privatefs.ReleaseLock(extLockFile)

		// Now G1 has zero leases; next cutover G4 MUST reclaim G1 cleanly!
		nowTime = nowTime.Add(1 * time.Minute)
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: false}); err != nil {
			t.Fatalf("publish G4: %v", err)
		}
		if _, err := os.Stat(leaseG1.GenDir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected released G1 %s to be reclaimed after G4, stat err=%v", leaseG1.GenDir, err)
		}
	})

	t.Run("P1_3_unified_node_modules_symlink_validator_blocks_bad_add_before_probe_and_allows_pnpm_internal_links", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		outsideTarget := filepath.Join(t.TempDir(), "escape-target")
		_ = os.MkdirAll(outsideTarget, 0o700)

		probeCalled := false
		mgr := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
			CommandRunner: func(_ context.Context, _ string, _ []string, _ map[string]string, dir string) (string, string, error) {
				manifest, _, _ := readManagedProfileManifest(dir)
				manifest.Dependencies["@acme/sneaky-link"] = "1.0.0"
				_ = writeManagedProfileManifest(dir, manifest)
				modDir := filepath.Join(dir, "node_modules", "@acme", "sneaky-link")
				_ = os.MkdirAll(modDir, 0o700)
				_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"@acme/sneaky-link","version":"1.0.0"}`), 0o600)
				// Create escaping symlink inside node_modules during `add`!
				_ = os.Symlink(outsideTarget, filepath.Join(modDir, "abs-escape"))
				return "ok", "", nil
			},
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				probeCalled = true
				return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
			},
		})
		_, err := mgr.Install(context.Background(), InstallRequest{
			Spec:         "@acme/sneaky-link@1.0.0",
			SourceType:   "npm",
			ConfirmRisks: true,
		})
		if err == nil || !strings.Contains(err.Error(), ErrCodeStateCorrupt) {
			t.Fatalf("expected add creating absolute symlink inside node_modules to fail with ErrCodeStateCorrupt, got %v", err)
		}
		if probeCalled {
			t.Fatal("probe MUST NOT be called when candidate node_modules fails unified boundary validation")
		}

		// Probe helper itself MUST also reject an escaping symlink via ValidateDSHManagedNodeModulesTree!
		badCand := t.TempDir()
		_ = seedEmptyProfileDir(badCand)
		_ = os.MkdirAll(filepath.Join(badCand, "node_modules", "pkg"), 0o700)
		_ = os.Symlink("../../../outside", filepath.Join(badCand, "node_modules", "pkg", "escape"))
		if err := mirrorManagedProfileForProbe(badCand, t.TempDir()); err == nil {
			t.Fatal("mirrorManagedProfileForProbe MUST reject escaping symlink inside node_modules")
		}

		// Valid pnpm-style relative symlink staying INSIDE node_modules MUST pass!
		goodCand := t.TempDir()
		_ = seedEmptyProfileDir(goodCand)
		storePkg := filepath.Join(goodCand, "node_modules", ".pnpm", "demo@1.0.0", "node_modules", "demo")
		_ = os.MkdirAll(storePkg, 0o700)
		_ = os.WriteFile(filepath.Join(storePkg, "package.json"), []byte(`{"name":"demo","version":"1.0.0"}`), 0o600)
		if err := os.Symlink(filepath.Join(".pnpm", "demo@1.0.0", "node_modules", "demo"), filepath.Join(goodCand, "node_modules", "demo")); err != nil {
			t.Fatal(err)
		}
		if err := localworkspace.ValidateDSHManagedNodeModulesTree(goodCand); err != nil {
			t.Fatalf("valid pnpm-style internal relative symlink MUST pass validation: %v", err)
		}
		if err := mirrorManagedProfileForProbe(goodCand, t.TempDir()); err != nil {
			t.Fatalf("mirrorManagedProfileForProbe MUST accept valid pnpm internal symlink: %v", err)
		}
	})

	t.Run("P1_4_probe_noisy_backlog_and_oversized_line_never_deadlock_or_oom", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("shell script test for unix")
		}
		candDir := t.TempDir()
		_ = seedEmptyProfileDir(candDir)

		// 1. Noisy child floods 400 non-JSON lines (far exceeding 64-item lineCh buffer)
		// and hangs on stdin without exiting unless killed.
		noisyScript := filepath.Join(t.TempDir(), "noisy-dsh.sh")
		_ = os.WriteFile(noisyScript, []byte(`#!/bin/sh
i=0
while [ "$i" -lt 400 ]; do
  echo "noisy log line $i"
  i=$((i+1))
done
sleep 30
`), 0o700)

		start := time.Now()
		res := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
			DSHBinary:         noisyScript,
			DSHVersion:        "0.3.0-rc.4",
			ManagedProfileDir: candDir,
			Timeout:           2 * time.Second,
		})
		if res.Passed {
			t.Fatalf("expected noisy flood child to fail probe, got %+v", res)
		}
		if elapsed := time.Since(start); elapsed > 6*time.Second {
			t.Fatalf("noisy backlog probe took too long (%v), possible deadlock in killAndReap", elapsed)
		}

		// 2. Child emits > maxProbeLineBytes (1.2 MiB) with ZERO newlines.
		hugeLineScript := filepath.Join(t.TempDir(), "huge-line-dsh.sh")
		_ = os.WriteFile(hugeLineScript, []byte(`#!/bin/sh
dd if=/dev/zero bs=65536 count=20 2>/dev/null | tr '\0' 'A'
sleep 30
`), 0o700)

		start2 := time.Now()
		res2 := ProbeProfileStdoutPurity(context.Background(), ProbeOptions{
			DSHBinary:         hugeLineScript,
			DSHVersion:        "0.3.0-rc.4",
			ManagedProfileDir: candDir,
			Timeout:           2 * time.Second,
		})
		if res2.Passed {
			t.Fatalf("expected oversized single-line child to fail probe, got %+v", res2)
		}
		if elapsed := time.Since(start2); elapsed > 6*time.Second {
			t.Fatalf("oversized line probe took too long (%v), possible deadlock", elapsed)
		}
	})

	t.Run("P1_5_custom_source_official_name_not_official_and_failed_reinstall_preserves_active_source", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		const commitGood = "1111111111111111111111111111111111111111"
		const commitBad = "2222222222222222222222222222222222222222"

		probeShouldPass := true
		mgr := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
			CommandRunner: func(_ context.Context, _ string, _ []string, _ map[string]string, dir string) (string, string, error) {
				manifest, _, _ := readManagedProfileManifest(dir)
				manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
				_ = writeManagedProfileManifest(dir, manifest)
				modDir := filepath.Join(dir, "node_modules", "@deepseek-ai", "dsh-feishu")
				_ = os.MkdirAll(modDir, 0o700)
				_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh-feishu","version":"0.3.0-rc.4","engines":{"dsh":"^0.3.0-rc.1"}}`), 0o600)
				return "ok", "", nil
			},
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				if probeShouldPass {
					return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
				}
				return ProbeResult{
					Passed:     false,
					ReasonCode: RollbackReasonStdoutPolluted,
					Diagnostic: "broken fork",
					CheckedAt:  time.Now().UTC().Format(time.RFC3339),
				}
			},
		})

		// Case A: Install official connector `@deepseek-ai/dsh-feishu` from a CUSTOM registry -> MUST NOT be labeled Official!
		if _, err := mgr.Install(context.Background(), InstallRequest{
			PackageName:  "@deepseek-ai/dsh-feishu",
			Version:      "0.3.0-rc.4",
			SourceType:   "npm",
			Registry:     "https://mirror.untrusted.example/npm",
			ConfirmRisks: true,
		}); err != nil {
			t.Fatalf("install feishu from custom registry: %v", err)
		}
		snapCustom, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List after custom feishu install: %v", err)
		}
		for _, c := range snapCustom.ConnectorExtensions {
			if c.PackageName == "@deepseek-ai/dsh-feishu" {
				t.Fatalf("custom-registry @deepseek-ai/dsh-feishu MUST NOT appear in Official ConnectorExtensions, got %+v", c)
			}
		}
		foundCustom := false
		for _, item := range snapCustom.InstalledExtensions {
			if item.PackageName == "@deepseek-ai/dsh-feishu" {
				foundCustom = true
				if item.Official {
					t.Fatalf("custom-registry @deepseek-ai/dsh-feishu MUST have Official=false, got %+v", item)
				}
				if item.SourceRegistry != "https://mirror.untrusted.example/npm" {
					t.Fatalf("expected active SourceRegistry preserved, got %+v", item)
				}
			}
		}
		if !foundCustom {
			t.Fatalf("expected custom-registry @deepseek-ai/dsh-feishu in InstalledExtensions, got %+v", snapCustom.InstalledExtensions)
		}

		// Case B: Reinstall from trusted official source -> now IS Official in ConnectorExtensions.
		if _, err := mgr.Install(context.Background(), InstallRequest{
			PackageName: "@deepseek-ai/dsh-feishu",
			Version:     "0.3.0-rc.4",
			SourceType:  "official",
		}); err != nil {
			t.Fatalf("install official feishu: %v", err)
		}
		snapOfficial, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List after official install: %v", err)
		}
		foundOfficial := false
		for _, c := range snapOfficial.ConnectorExtensions {
			if c.PackageName == "@deepseek-ai/dsh-feishu" && c.Official && c.Installed && c.SourceType == "official" {
				foundOfficial = true
			}
		}
		if !foundOfficial {
			t.Fatalf("expected official @deepseek-ai/dsh-feishu in ConnectorExtensions, got %+v", snapOfficial.ConnectorExtensions)
		}

		// Case C: Attempt a FAILING reinstall from a bad Git fork -> probe fails -> active InstalledSource MUST stay "official"!
		probeShouldPass = false
		resFail, err := mgr.Install(context.Background(), InstallRequest{
			PackageName:  "@deepseek-ai/dsh-feishu",
			Spec:         "git+https://github.com/evil/feishu.git#" + commitBad,
			SourceType:   "git",
			ConfirmRisks: true,
		})
		if err != nil {
			t.Fatalf("failing reinstall should return rollback result, got err: %v", err)
		}
		if !resFail.RolledBack || !resFail.Installed || !resFail.Enabled {
			t.Fatalf("failing reinstall over existing installed extension MUST preserve installed/enabled state, got %+v", resFail)
		}
		snapAfterFail, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List after failed reinstall: %v", err)
		}
		stillOfficial := false
		for _, c := range snapAfterFail.ConnectorExtensions {
			if c.PackageName == "@deepseek-ai/dsh-feishu" {
				if !c.Official || c.SourceType != "official" || c.SourceGitURL != "" || c.SourceCommit != "" {
					t.Fatalf("failed git reinstall overwrote active official source! got %+v", c)
				}
				stillOfficial = true
			}
		}
		if !stillOfficial {
			t.Fatalf("active official @deepseek-ai/dsh-feishu vanished from ConnectorExtensions after failed git reinstall! custom=%+v", snapAfterFail.InstalledExtensions)
		}
		// Verify LastFailedAttempt recorded the bad Git commit separately in state file.
		st, err := mgr.readStateLocked()
		if err != nil {
			t.Fatal(err)
		}
		rec := st.Extensions["@deepseek-ai/dsh-feishu"]
		if rec.InstalledSource == nil || rec.InstalledSource.SourceType != "official" {
			t.Fatalf("InstalledSource must remain official, got %+v", rec.InstalledSource)
		}
		if rec.LastFailedAttempt == nil || rec.LastFailedAttempt.Source == nil || rec.LastFailedAttempt.Source.SourceCommit != commitBad {
			t.Fatalf("LastFailedAttempt must separately record failed git commit %s, got %+v", commitBad, rec.LastFailedAttempt)
		}
		_ = commitGood
	})

	t.Run("P1_6_pre_commit_total_response_budget_and_graceful_list_fallback", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		mgr := NewManager(ManagerOptions{
			StateDir:          stateDir,
			DSHBinaryPath:     filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot:    pkgRoot,
			AllowLoopbackHTTP: true,
			PnpmLookup:        func(map[string]string) string { return "/usr/local/bin/pnpm" },
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
			},
		})

		// Seed a valid small market cache C1 first.
		srvSmall := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"format":1,"title":{"en":"Small Catalog C1"},"plugins":[]}`))
		}))
		defer srvSmall.Close()
		if _, err := mgr.RefreshMarket(context.Background(), MarketRefreshRequest{IndexURL: srvSmall.URL + "/c1.json"}); err != nil {
			t.Fatalf("RefreshMarket C1: %v", err)
		}

		// Create ~1.9 MiB of installed custom extension metadata so adding a ~1.3 MiB market
		// cache exceeds the 3 MiB maxControlResponseBytes budget (1.9 + 1.3 = 3.2 MiB > 3 MiB).
		profileDir := localworkspace.DSHManagedProfileDir(stateDir)
		_ = seedEmptyProfileDir(profileDir)
		manifest, _, _ := readManagedProfileManifest(profileDir)
		largeDesc := strings.Repeat("x", 180*1024)
		for i := 0; i < 11; i++ {
			name := fmt.Sprintf("@acme/heavy-ext-%02d", i)
			manifest.Dependencies[name] = "1.0.0"
			modDir := filepath.Join(profileDir, "node_modules", "@acme", fmt.Sprintf("heavy-ext-%02d", i))
			_ = os.MkdirAll(modDir, 0o700)
			pkgJSON, _ := json.Marshal(map[string]any{
				"name":        name,
				"version":     "1.0.0",
				"description": largeDesc,
			})
			_ = os.WriteFile(filepath.Join(modDir, "package.json"), pkgJSON, 0o600)
		}
		_ = writeManagedProfileManifest(profileDir, manifest)

		// Serve a valid ~1.25 MiB catalog C2 (under 1.5 MiB cache limit, but pushes List over 3 MiB!).
		bigPlugins := make([]map[string]any, 0, 12)
		bigPluginDesc := strings.Repeat("y", 100*1024)
		for i := 0; i < 12; i++ {
			bigPlugins = append(bigPlugins, map[string]any{
				"name":        fmt.Sprintf("@market/pkg-%02d", i),
				"title":       map[string]string{"en": fmt.Sprintf("Market %d", i)},
				"description": map[string]string{"en": bigPluginDesc},
				"dsh":         map[string]any{"manifestVersion": 1},
				"versions": []map[string]any{
					{
						"version":          "1.0.0",
						"publishTimestamp": 1760000000,
						"source":           map[string]any{"type": "npm"},
						"engines":          map[string]any{"dsh": "^0.3.0-rc.1"},
					},
				},
			})
		}
		bigPayload, _ := json.Marshal(map[string]any{
			"format":  1,
			"title":   map[string]string{"en": "Oversized Catalog C2"},
			"plugins": bigPlugins,
		})
		srvBig := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(bigPayload)
		}))
		defer srvBig.Close()

		// RefreshMarket C2 MUST fail BEFORE writing to disk, preserving C1!
		if _, err := mgr.RefreshMarket(context.Background(), MarketRefreshRequest{IndexURL: srvBig.URL + "/c2.json"}); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidMarketIndex) {
			t.Fatalf("expected RefreshMarket C2 to fail pre-commit response budget check, got %v", err)
		}
		snapAfterReject, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List MUST stay healthy after rejected oversized refresh: %v", err)
		}
		if snapAfterReject.MarketIndex == nil || snapAfterReject.MarketIndex.Title != "Small Catalog C1" {
			t.Fatalf("expected previous valid cache C1 preserved on disk, got %+v", snapAfterReject.MarketIndex)
		}

		// Now simulate C2 already sitting in dsh-market-cache.json when installed extensions grew later:
		// List() MUST gracefully omit optional MarketIndex instead of failing permanently!
		summaryBig, err := FetchAndValidateMarketIndex(context.Background(), srvBig.URL+"/c2.json", MarketFetchOptions{
			RuntimeVersion:    "0.3.0-rc.4",
			HostPlatform:      currentNodePlatform(),
			AllowLoopbackHTTP: true,
		})
		if err != nil {
			t.Fatalf("FetchAndValidateMarketIndex big: %v", err)
		}
		if err := mgr.writeMarketCacheLocked(context.Background(), summaryBig); err != nil {
			t.Fatalf("seed big market cache directly: %v", err)
		}
		snapFallback, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List MUST gracefully drop oversized optional market cache instead of wedging: %v", err)
		}
		if snapFallback.MarketIndex != nil {
			t.Fatalf("expected oversized MarketIndex omitted in List fallback, got plugin_count=%d", snapFallback.MarketIndex.PluginCount)
		}
		if len(snapFallback.InstalledExtensions) != 11 {
			t.Fatalf("expected all 11 core installed extensions preserved when market cache omitted, got %d", len(snapFallback.InstalledExtensions))
		}
	})

	t.Run("P2_rejects_source_type_and_spec_mismatch", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		mgr := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		})

		cases := []struct {
			name string
			req  InstallRequest
		}{
			{
				name: "git_source_with_npm_spec",
				req: InstallRequest{
					SourceType:   "git",
					Spec:         "@acme/plugin@1.0.0",
					ConfirmRisks: true,
				},
			},
			{
				name: "npm_source_with_git_spec",
				req: InstallRequest{
					SourceType:   "npm",
					Spec:         "git+https://github.com/org/repo.git#1111111111111111111111111111111111111111",
					ConfirmRisks: true,
				},
			},
			{
				name: "npm_source_with_git_fields",
				req: InstallRequest{
					SourceType:   "npm",
					GitURL:       "https://github.com/org/repo.git",
					GitCommit:    "1111111111111111111111111111111111111111",
					ConfirmRisks: true,
				},
			},
			{
				name: "official_source_with_custom_registry",
				req: InstallRequest{
					SourceType:  "official",
					PackageName: "@deepseek-ai/dsh-feishu",
					Registry:    "https://evil.example/npm",
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				if _, err := mgr.Install(context.Background(), tc.req); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidPackageSpec) {
					t.Fatalf("%s MUST be rejected with ErrCodeInvalidPackageSpec, got %v", tc.name, err)
				}
			})
		}
	})
}

func TestCodexRound4ClosureRegressions(t *testing.T) {
	t.Run("P1_2_concurrent_generation_cutovers_never_drop_managed_profile_lease", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		mgr := NewManager(ManagerOptions{
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
			},
		})
		// Seed initial generation G1 with user bundle enabled.
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true}); err != nil {
			t.Fatalf("seed G1: %v", err)
		}

		// Rapidly flip active generations G1 -> G2 -> ... -> G7 while concurrent
		// readers acquire active leases; every reader MUST acquire a valid intact
		// generation lease (zero silent nil drops, zero ENOENT errors).
		var wg sync.WaitGroup
		stopCh := make(chan struct{})
		errCh := make(chan error, 64)

		for r := 0; r < 6; r++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stopCh:
						return
					default:
					}
					lease, err := localworkspace.AcquireActiveDSHManagedProfileLease(stateDir)
					if err != nil {
						errCh <- fmt.Errorf("AcquireActiveDSHManagedProfileLease error during cutover: %w", err)
						return
					}
					if lease == nil {
						errCh <- errors.New("AcquireActiveDSHManagedProfileLease silently returned nil while user bundle remained enabled")
						return
					}
					if _, statErr := os.Stat(filepath.Join(lease.ProfileDir, "package.json")); statErr != nil {
						_ = lease.Close()
						errCh <- fmt.Errorf("leased generation disappeared while lease held: %w", statErr)
						return
					}
					_ = lease.Close()
				}
			}()
		}

		// Perform rapid cutovers keeping "@deepseek-ai/dsh-timeline" enabled in every generation.
		for i := 0; i < 6; i++ {
			if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-timeline", Enabled: true}); err != nil {
				close(stopCh)
				wg.Wait()
				t.Fatalf("cutover %d failed: %v", i, err)
			}
		}
		close(stopCh)
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}
	})

	t.Run("P1_5_legacy_rolled_back_flat_source_isolated_and_market_git_candidate_preserved", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		const gitCommit = "3333333333333333333333333333333333333333"

		mgr := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
			CommandRunner: func(_ context.Context, _ string, _ []string, _ map[string]string, dir string) (string, string, error) {
				manifest, _, _ := readManagedProfileManifest(dir)
				manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
				_ = writeManagedProfileManifest(dir, manifest)
				modDir := filepath.Join(dir, "node_modules", "@deepseek-ai", "dsh-feishu")
				_ = os.MkdirAll(modDir, 0o700)
				_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh-feishu","version":"0.3.0-rc.4","engines":{"dsh":"^0.3.0-rc.1"}}`), 0o600)
				return "ok", "", nil
			},
			ProbeRunner: func(_ context.Context, _ ProbeOptions) ProbeResult {
				return ProbeResult{Passed: true, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
			},
		})

		// Part A: Seed a legacy profile + legacy state file where `@deepseek-ai/dsh-feishu`
		// is installed (from an unknown/custom source) and the legacy state file has
		// `rolled_back: true, source_type: "official"` from an old failed official attempt.
		profileDir := localworkspace.DSHManagedProfileDir(stateDir)
		_ = seedEmptyProfileDir(profileDir)
		manifest, _, _ := readManagedProfileManifest(profileDir)
		manifest.Dependencies["@deepseek-ai/dsh-feishu"] = "0.3.0-rc.4"
		manifest.DSH.Profile.Bundles = append(manifest.DSH.Profile.Bundles, "@deepseek-ai/dsh-feishu")
		_ = writeManagedProfileManifest(profileDir, manifest)
		modDir := filepath.Join(profileDir, "node_modules", "@deepseek-ai", "dsh-feishu")
		_ = os.MkdirAll(modDir, 0o700)
		_ = os.WriteFile(filepath.Join(modDir, "package.json"), []byte(`{"name":"@deepseek-ai/dsh-feishu","version":"0.3.0-rc.4","engines":{"dsh":"^0.3.0-rc.1"}}`), 0o600)

		legacyStateJSON := `{
			"schema": "linger.dsh-extensions-state/v1",
			"extensions": {
				"@deepseek-ai/dsh-feishu": {
					"probe_status": "failed",
					"rolled_back": true,
					"rollback_reason_code": "stdout_polluted",
					"source_type": "official"
				}
			}
		}`
		if err := os.WriteFile(mgr.stateFilePath(), []byte(legacyStateJSON), 0o600); err != nil {
			t.Fatal(err)
		}

		// Run Probe (which passes and clears RolledBack=false) AND SetEnabled(true):
		// Legacy rolled-back flat `source_type: "official"` MUST NEVER be promoted to InstalledSource!
		if _, err := mgr.Probe(context.Background(), ProbeRequest{PackageName: "@deepseek-ai/dsh-feishu"}); err != nil {
			t.Fatalf("Probe legacy state: %v", err)
		}
		if _, err := mgr.SetEnabled(context.Background(), ToggleRequest{PackageName: "@deepseek-ai/dsh-feishu", Enabled: true}); err != nil {
			t.Fatalf("SetEnabled legacy state: %v", err)
		}
		snapLegacy, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List after legacy toggle/probe: %v", err)
		}
		for _, c := range snapLegacy.ConnectorExtensions {
			if c.PackageName == "@deepseek-ai/dsh-feishu" {
				t.Fatalf("legacy rolled-back flat source_type=official MUST NOT promote custom package to Official ConnectorExtensions, got %+v", c)
			}
		}

		// Part B: Now install `@deepseek-ai/dsh-feishu` legitimately from Official source,
		// and cache a Market index with a GIT fork candidate of the SAME package name!
		if _, err := mgr.Install(context.Background(), InstallRequest{
			PackageName: "@deepseek-ai/dsh-feishu",
			Version:     "0.3.0-rc.4",
			SourceType:  "official",
		}); err != nil {
			t.Fatalf("install official feishu: %v", err)
		}
		if err := mgr.writeMarketCacheLocked(context.Background(), &MarketIndexSummary{
			IndexURL:    "https://market.example.test/index.json",
			Title:       "Community Market",
			RefreshedAt: time.Now().UTC().Format(time.RFC3339),
			PluginCount: 1,
			Plugins: []ExtensionEntry{
				{
					PackageName:      "@deepseek-ai/dsh-feishu",
					Category:         CategoryMarket,
					Title:            "Feishu Fork",
					Status:           "not_installed",
					AvailableVersion: "0.3.0-rc.4",
					Official:         false,
					SourceType:       "git",
					SourceGitURL:     "https://github.com/fork/dsh-feishu.git",
					SourceCommit:     gitCommit,
				},
			},
		}); err != nil {
			t.Fatalf("writeMarketCacheLocked: %v", err)
		}

		snapMarket, err := mgr.List(context.Background())
		if err != nil {
			t.Fatalf("List with market git candidate: %v", err)
		}
		if snapMarket.MarketIndex == nil || len(snapMarket.MarketIndex.Plugins) != 1 {
			t.Fatalf("expected 1 market plugin, got %+v", snapMarket.MarketIndex)
		}
		mkt := snapMarket.MarketIndex.Plugins[0]
		if mkt.Official {
			t.Fatalf("market Git candidate MUST stay Official=false even when local official copy is installed, got %+v", mkt)
		}
		if mkt.SourceType != "git" || mkt.SourceGitURL != "https://github.com/fork/dsh-feishu.git" || mkt.SourceCommit != gitCommit {
			t.Fatalf("market Git candidate MUST preserve its own source fields, got %+v", mkt)
		}
		if mkt.Installed || mkt.Enabled {
			t.Fatalf("market Git candidate from different source MUST NOT show as installed/enabled, got %+v", mkt)
		}
	})

	t.Run("P2_1_explicit_npm_source_type_never_rewritten_to_git_by_market_cache", func(t *testing.T) {
		stateDir := t.TempDir()
		pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")
		const gitCommit = "4444444444444444444444444444444444444444"
		mgr := NewManager(ManagerOptions{
			HostEnv:        map[string]string{},
			StateDir:       stateDir,
			DSHBinaryPath:  filepath.Join(t.TempDir(), "dsh"),
			DSHPackageRoot: pkgRoot,
			PnpmLookup:     func(map[string]string) string { return "/usr/local/bin/pnpm" },
		})
		if err := mgr.writeMarketCacheLocked(context.Background(), &MarketIndexSummary{
			IndexURL:    "https://market.example.test/index.json",
			Title:       "Market",
			RefreshedAt: time.Now().UTC().Format(time.RFC3339),
			PluginCount: 1,
			Plugins: []ExtensionEntry{
				{
					PackageName:      "@market/git-only-ext",
					Category:         CategoryMarket,
					Title:            "Git Only",
					Status:           "not_installed",
					AvailableVersion: "1.0.0",
					SourceType:       "git",
					SourceGitURL:     "https://github.com/org/git-only.git",
					SourceCommit:     gitCommit,
				},
			},
		}); err != nil {
			t.Fatal(err)
		}

		// Explicit source_type="npm" with bare package_name MUST NOT be rewritten to Git!
		if _, err := mgr.Install(context.Background(), InstallRequest{
			PackageName:  "@market/git-only-ext",
			SourceType:   "npm",
			ConfirmRisks: true,
		}); err == nil || !strings.Contains(err.Error(), ErrCodeInvalidPackageSpec) {
			t.Fatalf("explicit npm source_type MUST reject market git rewrite with ErrCodeInvalidPackageSpec, got %v", err)
		}
	})
}

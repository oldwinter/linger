package dshplugins

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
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
		DSHBinaryPath:  "/bin/dsh",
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
	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	// Missing pnpm guidance check.
	mgrNoPnpm := NewManager(ManagerOptions{
		StateDir:       stateDir,
		DSHBinaryPath:  "/bin/dsh",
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
		StateDir:       stateDir,
		DSHBinaryPath:  "/bin/dsh",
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
		StateDir:       stateDir,
		DSHBinaryPath:  "/bin/dsh",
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
	if len(events) == 0 || events[0].Reason != networkactivity.ReasonBlockedByAirgap || events[0].Sent != 0 || events[0].Received != 0 {
		t.Fatalf("expected 0-byte blocked_by_airgap event, got %+v", events)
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
		DSHBinaryPath:     "/bin/dsh",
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
	if badRes.Passed {
		t.Fatalf("expected polluted stdout probe to FAIL, got %+v", badRes)
	}
	if badRes.PollutedStdoutSample == "" || strings.Contains(badRes.PollutedStdoutSample, "sk-secret1234567890") {
		t.Fatalf("expected redacted non-empty polluted stdout sample, got %q", badRes.PollutedStdoutSample)
	}
}

func TestStagedCandidateCutoverLeavesLiveUntouchedOnProbeFailure(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	pkgRoot := createFakeDSHInstallRoot(t, "0.3.0-rc.4")

	probePass := true
	mgr := NewManager(ManagerOptions{
		StateDir:       stateDir,
		DSHBinaryPath:  "/bin/dsh",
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
		StateDir:       stateDir,
		DSHBinaryPath:  "/bin/dsh",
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
		StateDir:       t.TempDir(),
		DSHBinaryPath:  "/bin/dsh",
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
	if err := mgrMarket.writeMarketCacheLocked(&MarketIndexSummary{
		IndexURL:    "https://market.example.test/index.json",
		Title:       "Community Market",
		RefreshedAt: time.Now().UTC().Format(time.RFC3339),
		PluginCount: 1,
		Plugins: []ExtensionEntry{{
			PackageName:      "acme-dsh-helper",
			Category:         CategoryMarket,
			Title:            "Acme Helper",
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
		StateDir:       stateDir,
		DSHBinaryPath:  "/bin/dsh",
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

	// P1-12: Custom ResolveDSH overrides PATH discovery.
	mgr := NewManager(ManagerOptions{
		StateDir:       stateDir,
		DSHPackageRoot: pkgRoot,
		ResolveDSH: func(context.Context) (string, string, map[string]string, bool) {
			return "/custom/bin/dsh-custom", "0.3.0-rc.4", map[string]string{"CUSTOM": "1"}, true
		},
		ProbeRunner: func(_ context.Context, opts ProbeOptions) ProbeResult {
			if opts.DSHBinary != "/custom/bin/dsh-custom" {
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
		DSHBinaryPath:  "/bin/dsh",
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

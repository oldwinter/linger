package provider_test

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// TestAntigravityCatalogContractLock enforces the 4 red-line invariants against
// future regressions:
//  1. cmd/linger-computer-daemon/main.go starts desktopBridgeServer BEFORE
//     PruneRuntimeHomes / PruneOperationTemps / RunStartupMaintenance and uses
//     OpenViewStoreDeferredMaintenance instead of synchronous OpenViewStore.
//  2. antigravityCatalog falls back to AvailableModels when configOptions omits
//     a "model" entry.
//  3. A dead loopback proxy triggers self-heal rather than returning an empty
//     model catalog.
//  4. Transient empty catalog failures never clear or overwrite LKG cache.
func TestAntigravityCatalogContractLock(t *testing.T) {
	t.Run("invariant_1_bridge_starts_before_heavy_startup_maintenance", func(t *testing.T) {
		mainPath := filepath.Join("..", "..", "cmd", "linger-computer-daemon", "main.go")
		raw, err := os.ReadFile(mainPath)
		if err != nil {
			t.Fatalf("read %s: %v", mainPath, err)
		}
		src := string(raw)

		bridgeStartIdx := strings.Index(src, "desktopBridgeServer.Start(")
		if bridgeStartIdx < 0 {
			t.Fatal("desktopBridgeServer.Start( not found in cmd/linger-computer-daemon/main.go")
		}
		if strings.Contains(src[:bridgeStartIdx], "OpenViewStore(") {
			t.Fatal("contract violation: synchronous OpenViewStore() runs before desktopBridgeServer.Start()")
		}
		if !strings.Contains(src[:bridgeStartIdx], "OpenViewStoreDeferredMaintenance(") {
			t.Fatal("contract violation: expected OpenViewStoreDeferredMaintenance() before desktopBridgeServer.Start()")
		}
		for _, heavyCall := range []string{
			"PruneOperationTempsContext(",
			"PruneRuntimeHomesContext(",
			"RunStartupMaintenance(",
		} {
			idx := strings.Index(src, heavyCall)
			if idx < 0 {
				t.Fatalf("expected deferred startup maintenance call %q in main.go", heavyCall)
			}
			if idx < bridgeStartIdx {
				t.Fatalf("contract violation: %q (offset %d) runs BEFORE desktopBridgeServer.Start() (offset %d)", heavyCall, idx, bridgeStartIdx)
			}
		}
	})

	t.Run("invariant_2_available_models_fallback_when_config_options_lack_model", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("fixture uses a POSIX shell script")
		}
		root := t.TempDir()
		home := filepath.Join(root, "home")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		fakeAgy := filepath.Join(root, "agy")
		script := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"antigravity","version":"1.6.4"}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-lock","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}],"models":{"currentModelId":"gemini-3-pro-high","availableModels":[{"modelId":"gemini-3-pro-high","name":"Gemini 3 Pro (high)"},{"modelId":"gemini-3-flash-low","name":"Gemini 3 Flash (low)"}]}}}'
      ;;
  esac
done
`
		if err := os.WriteFile(fakeAgy, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		probe, err := native.ProbeAntigravityWithOptions(ctx, native.Invocation{
			Program: fakeAgy,
			Env:     []string{"HOME=" + home, "PATH=" + os.Getenv("PATH"), "GEMINI_API_KEY=test-key"},
		}, native.AntigravityProbeOptions{
			TempBase:           filepath.Join(root, "tmp"),
			SkipContextWindows: true,
		})
		if err != nil {
			t.Fatalf("ProbeAntigravityWithOptions: %v", err)
		}
		if len(probe.Models.Models) != 2 {
			t.Fatalf("contract violation: expected AvailableModels fallback to yield 2 models, got %+v", probe.Models.Models)
		}
	})

	t.Run("invariant_3_dead_loopback_proxy_triggers_self_heal", func(t *testing.T) {
		computerconfig.ClearRuntimeProxyOverride()
		t.Cleanup(computerconfig.ClearRuntimeProxyOverride)
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		deadAddr := ln.Addr().String()
		_ = ln.Close()
		t.Setenv("LINGER_RUNTIME_HTTPS_PROXY", "http://linger:lock@"+deadAddr)
		computerconfig.InvalidateLoopbackProxyCache()
		resolved := computerconfig.ResolveHealthyRuntimeProxyEnvironment(context.Background())
		if resolved["HTTPS_PROXY"] != "" {
			t.Fatalf("contract violation: dead loopback proxy was not auto-stripped: %+v", resolved)
		}
	})

	t.Run("invariant_4_transient_empty_catalog_never_clears_lkg", func(t *testing.T) {
		cache := provider.NewAntigravityLKGCache(t.TempDir())
		cache.SaveFromDiagnostic(provider.RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: "/usr/local/bin/agy",
			Version:        "1.6.4",
			AccountKeyHash: "acct-lock",
			Models:         chaosEightModels(),
		})
		out, used := cache.ReconcileAntigravityDiagnostic(provider.RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "error",
			ExecutablePath: "/usr/local/bin/agy",
			Version:        "1.6.4",
			AccountKeyHash: "acct-lock",
			Models:         []provider.RuntimeModel{},
			Error:          &provider.DiagnosticError{Code: provider.RuntimeErrorCodeCatalogEmpty, Message: "Antigravity returned no selectable models"},
		}, nil, "acct-lock")
		if !used || out.Status != "ready" || len(out.Models) != 8 {
			t.Fatalf("contract violation: transient empty catalog did not preserve 8 LKG models: used=%v out=%+v", used, out)
		}
		snap, ok := cache.Snapshot("antigravity")
		if !ok || len(snap.Models) != 8 {
			t.Fatalf("contract violation: LKG snapshot cleared after transient empty catalog: ok=%v len=%d", ok, len(snap.Models))
		}
	})
}

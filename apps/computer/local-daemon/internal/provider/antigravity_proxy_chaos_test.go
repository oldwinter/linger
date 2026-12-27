package provider_test

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func chaosEightModels() []provider.RuntimeModel {
	return []provider.RuntimeModel{
		{ID: "gemini-3-pro", Label: "Gemini 3 Pro", IsDefault: true, AllowedReasoningEffort: []string{"low", "medium", "high"}, DefaultReasoningEffort: "high"},
		{ID: "gemini-3-flash", Label: "Gemini 3 Flash", AllowedReasoningEffort: []string{"none", "low", "medium", "high"}},
		{ID: "gemini-2.5-pro", Label: "Gemini 2.5 Pro", AllowedReasoningEffort: []string{"low", "medium", "high"}},
		{ID: "gemini-2.5-flash", Label: "Gemini 2.5 Flash", AllowedReasoningEffort: []string{"none", "low", "medium"}},
		{ID: "claude-sonnet-4-6", Label: "Claude Sonnet 4.6", AllowedReasoningEffort: []string{"low", "medium", "high"}},
		{ID: "claude-opus-4-6", Label: "Claude Opus 4.6", AllowedReasoningEffort: []string{"medium", "high", "max"}},
		{ID: "gpt-oss-120b", Label: "GPT-OSS 120B", AllowedReasoningEffort: []string{"low", "high", "xhigh"}},
		{ID: "gemini-2.5-flash-lite", Label: "Gemini 2.5 Flash Lite", AllowedReasoningEffort: []string{}},
	}
}

const chaosEightModelsConfigOptionsJSON = `[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]},{"id":"model","category":"model","currentValue":"gemini-3-pro","options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"},{"value":"gemini-3-flash","name":"Gemini 3 Flash"},{"value":"gemini-2.5-pro","name":"Gemini 2.5 Pro"},{"value":"gemini-2.5-flash","name":"Gemini 2.5 Flash"},{"value":"claude-sonnet-4-6","name":"Claude Sonnet 4.6"},{"value":"claude-opus-4-6","name":"Claude Opus 4.6"},{"value":"gpt-oss-120b","name":"GPT-OSS 120B"},{"value":"gemini-2.5-flash-lite","name":"Gemini 2.5 Flash Lite"}]}]`

const chaosEightModelsAvailableJSON = `{"currentModelId":"gemini-3-pro-high","availableModels":[{"modelId":"gemini-3-pro-low","name":"Gemini 3 Pro (low)"},{"modelId":"gemini-3-pro-high","name":"Gemini 3 Pro (high)"},{"modelId":"gemini-3-flash-low","name":"Gemini 3 Flash (low)"},{"modelId":"gemini-2.5-pro-high","name":"Gemini 2.5 Pro (high)"},{"modelId":"gemini-2.5-flash-low","name":"Gemini 2.5 Flash (low)"},{"modelId":"claude-sonnet-4-6-high","name":"Claude Sonnet 4.6 (high)"},{"modelId":"claude-opus-4-6-high","name":"Claude Opus 4.6 (high)"},{"modelId":"gpt-oss-120b-high","name":"GPT-OSS 120B (high)"},{"modelId":"gemini-2.5-flash-lite","name":"Gemini 2.5 Flash Lite"}]}`

// TestAntigravityDeadLoopbackProxyChaosReproSelfHealsInSingleProbe reproduces
// the exact 2026-12-27 03:31 P0 incident:
//   - An ephemeral 127.0.0.1:0 listener is bound and immediately closed to
//     produce deterministic ECONNREFUSED.
//   - Fake `agy 1.6.4` writes `proxyconnect tcp: dial tcp 127.0.0.1:<port>:
//     connect: connection refused` to `--log-file` (`acp.log`) and returns
//     JSON-RPC success with `configOptions: [{"id":"mode"}]` (0 models) when
//     a dead loopback HTTPS_PROXY is present, and returns all 8 models when
//     clean/direct.
//   - Verifies both direct native probe single-retry self-heal AND Daemon
//     computerconfig dead-proxy stripping return all 8 models in one probe.
func TestAntigravityDeadLoopbackProxyChaosReproSelfHealsInSingleProbe(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX shell script")
	}
	computerconfig.ClearRuntimeProxyOverride()
	t.Cleanup(computerconfig.ClearRuntimeProxyOverride)

	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := deadLn.Addr().String()
	if err := deadLn.Close(); err != nil {
		t.Fatal(err)
	}
	deadProxyURL := "http://linger:p0-secret-token@" + deadAddr

	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	fakeAgy := filepath.Join(root, "agy")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "antigravity 1.6.4"
  exit 0
fi
LOG_FILE=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--log-file" ]; then
    LOG_FILE="$arg"
  fi
  prev="$arg"
done
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"antigravity","version":"1.6.4"}}}'
      ;;
    *'"method":"session/new"'*)
      req_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      [ -z "$req_id" ] && req_id=2
      if [ -n "$HTTPS_PROXY" ]; then
        if [ -n "$LOG_FILE" ]; then
          printf '2026-12-27T03:31:12Z ERROR loadCodeAssist failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": proxyconnect tcp: dial tcp %s: connect: connection refused\n' "` + deadAddr + `" >> "$LOG_FILE"
        fi
        printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-dead-proxy-%s","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}]}}\n' "$req_id" "$req_id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-clean-%s","configOptions":` + chaosEightModelsConfigOptionsJSON + `,"models":` + chaosEightModelsAvailableJSON + `}}\n' "$req_id" "$req_id"
      fi
      ;;
  esac
done
`
	if err := os.WriteFile(fakeAgy, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	// Sub-scenario C1: Even if a dead loopback HTTPS_PROXY reaches
	// ProbeAntigravityWithOptions directly, acp.log forensics detect
	// CatalogFailureProxyRefused and the immediate direct-connect fallback
	// self-heals in a single probe round with all 8 models.
	t.Run("native probe self-heals on acp.log proxyconnect ECONNREFUSED", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		inv := native.Invocation{
			Program: fakeAgy,
			Env: []string{
				"HOME=" + home,
				"PATH=" + os.Getenv("PATH"),
				"GEMINI_API_KEY=test-fake-key",
				"HTTPS_PROXY=" + deadProxyURL,
			},
		}
		probe, probeErr := native.ProbeAntigravityWithOptions(ctx, inv, native.AntigravityProbeOptions{
			TempBase:           filepath.Join(root, "tmp-native"),
			SkipContextWindows: true,
		})
		if probeErr != nil {
			t.Fatalf("ProbeAntigravityWithOptions() error = %v", probeErr)
		}
		if len(probe.Models.Models) != 8 {
			t.Fatalf("self-healed models count = %d, want 8: %+v", len(probe.Models.Models), probe.Models.Models)
		}
	})

	// Sub-scenario C2: Daemon-side StripDeadLoopbackProxyFromEnv +
	// ResolveHealthyRuntimeProxyEnvironment eliminates the dead loopback relay
	// before invoking Discover, returning status="ready" with all 8 models.
	t.Run("daemon proxy health strip + Discover returns 8 models", func(t *testing.T) {
		t.Setenv("LINGER_RUNTIME_HTTPS_PROXY", deadProxyURL)
		computerconfig.InvalidateLoopbackProxyCache()
		env := map[string]string{
			"HOME":           home,
			"PATH":           os.Getenv("PATH"),
			"GEMINI_API_KEY": "test-fake-key",
			"HTTPS_PROXY":    deadProxyURL,
		}
		computerconfig.StripDeadLoopbackProxyFromEnv(context.Background(), env)
		for k, v := range computerconfig.ResolveHealthyRuntimeProxyEnvironment(context.Background()) {
			env[k] = v
		}
		if env["HTTPS_PROXY"] != "" {
			t.Fatalf("expected dead loopback proxy stripped, got %q", env["HTTPS_PROXY"])
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		result, discErr := provider.Discover(ctx, provider.DiscoveryOptions{
			ConfiguredPaths: map[string]string{"antigravity": fakeAgy},
			Runtimes:        []string{"antigravity"},
			TempBase:        filepath.Join(root, "tmp-discover"),
			Environment:     env,
			Timeout:         15 * time.Second,
		})
		if discErr != nil {
			t.Fatalf("Discover() error = %v", discErr)
		}
		if len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" || len(result.Diagnostics[0].Models) != 8 {
			t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
		}
	})
}

// TestAntigravityChaosSlowPushSingleflightAndLKGRecovery verifies Scenario D:
//   - Slow `config_option_update` push arrives after initial empty session/new
//     and wakes the probe immediately with all 8 models.
//   - 5-way concurrent auth/catalog probes deduplicate through singleflight.
//   - Offline/upstream failure falls back to disk LKG with RUNTIME_CATALOG_STALE,
//     then clean recovery clears the stale degraded flag.
func TestAntigravityChaosSlowPushSingleflightAndLKGRecovery(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX shell script")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	modeFile := filepath.Join(root, "mode")
	countFile := filepath.Join(root, "invocations")
	fakeAgy := filepath.Join(root, "agy")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "antigravity 1.6.4"
  exit 0
fi
LOG_FILE=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--log-file" ]; then
    LOG_FILE="$arg"
  fi
  prev="$arg"
done
MODE="slow_push"
if [ -f "` + modeFile + `" ]; then
  MODE=$(cat "` + modeFile + `")
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"antigravity","version":"1.6.4"}}}'
      ;;
    *'"method":"session/new"'*)
      echo 1 >> "` + countFile + `"
      req_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      [ -z "$req_id" ] && req_id=2
      case "$MODE" in
        slow_push)
          printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-slow","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}]}}\n' "$req_id"
          sleep 0.15
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-slow","update":{"sessionUpdate":"config_option_update","configOptions":` + chaosEightModelsConfigOptionsJSON + `}}}\n'
          ;;
        offline)
          if [ -n "$LOG_FILE" ]; then
            echo '2026-12-27T04:00:00Z ERROR fetchAvailableModels failed: dial tcp: lookup cloudcode-pa.googleapis.com: no such host' >> "$LOG_FILE"
          fi
          printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-offline-%s","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}]}}\n' "$req_id" "$req_id"
          ;;
        healthy)
          printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-ok-%s","configOptions":` + chaosEightModelsConfigOptionsJSON + `,"models":` + chaosEightModelsAvailableJSON + `}}\n' "$req_id" "$req_id"
          ;;
      esac
      ;;
  esac
done
`
	if err := os.WriteFile(fakeAgy, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"HOME":           home,
		"PATH":           os.Getenv("PATH"),
		"GEMINI_API_KEY": "test-fake-key",
	}

	// 1. Slow config_option_update push + 5-way singleflight dedupe.
	if err := os.WriteFile(modeFile, []byte("slow_push"), 0o600); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var successCount atomic.Int32
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			outcome, discErr := provider.Discover(ctx, provider.DiscoveryOptions{
				ConfiguredPaths: map[string]string{"antigravity": fakeAgy},
				Runtimes:        []string{"antigravity"},
				TempBase:        filepath.Join(root, "tmp-sf"),
				Environment:     env,
				Timeout:         10 * time.Second,
			})
			if discErr == nil && len(outcome.Diagnostics) == 1 && outcome.Diagnostics[0].Status == "ready" && len(outcome.Diagnostics[0].Models) == 8 {
				successCount.Add(1)
			}
		}()
	}
	wg.Wait()
	if got := successCount.Load(); got != 5 {
		t.Fatalf("5-way concurrent slow-push probe successes = %d, want 5", got)
	}
	countRaw, err := os.ReadFile(countFile)
	if err != nil {
		t.Fatal(err)
	}
	invocations := len(strings.Fields(string(countRaw)))
	if invocations >= 5 {
		t.Fatalf("expected singleflight deduplication (< 5 process launches), got %d", invocations)
	}

	// 2. Disk LKG fallback on offline failure followed by clean recovery.
	stateDir := filepath.Join(root, "state")
	lkg := provider.NewAntigravityLKGCache(stateDir)
	initial := provider.DiscoveryResult{
		Diagnostics: []provider.RuntimeDiagnostic{{
			Type:           "antigravity",
			Status:         "ready",
			Protocol:       "acp",
			Version:        "1.6.4",
			ExecutablePath: fakeAgy,
			AccountKeyHash: "acct-chaos",
			Models:         chaosEightModels(),
		}},
	}
	lkg.SaveFromDiagnostic(initial.Diagnostics[0])

	if err := os.WriteFile(modeFile, []byte("offline"), 0o600); err != nil {
		t.Fatal(err)
	}
	refreshCh := make(chan string, 4)
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()

	var (
		mu              sync.Mutex
		sawStaleLKG     bool
		sawCleanRecover bool
	)
	err = provider.MonitorRuntimeDiagnostics(ctx, provider.RuntimeMonitorOptions{
		Initial:               initial,
		RefreshInterval:       20 * time.Millisecond,
		FullRefreshEveryTicks: 20,
		CatalogLKGCache:       lkg,
		RefreshRuntime:        refreshCh,
		Discovery: provider.DiscoveryOptions{
			ConfiguredPaths: map[string]string{"antigravity": fakeAgy},
			Runtimes:        []string{"antigravity"},
			TempBase:        filepath.Join(root, "tmp-monitor"),
			Environment:     env,
			Timeout:         2 * time.Second,
		},
		Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
			return initial, nil
		},
		OnChanged: func(result provider.DiscoveryResult) error {
			mu.Lock()
			defer mu.Unlock()
			if len(result.Diagnostics) == 0 {
				return nil
			}
			d := result.Diagnostics[0]
			if d.Status == "ready" && len(d.Models) == 8 && d.Error != nil && d.Error.Code == provider.RuntimeErrorCodeCatalogStale {
				if !sawStaleLKG {
					sawStaleLKG = true
					// Flip back to healthy and send event-driven immediate refresh.
					_ = os.WriteFile(modeFile, []byte("healthy"), 0o600)
					select {
					case refreshCh <- "antigravity":
					default:
					}
				}
			} else if sawStaleLKG && d.Status == "ready" && len(d.Models) == 8 && d.Error == nil {
				sawCleanRecover = true
				cancel()
			}
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics() err = %v (sawStale=%v sawRecover=%v)", err, sawStaleLKG, sawCleanRecover)
	}
	if !sawStaleLKG || !sawCleanRecover {
		t.Fatalf("expected stale LKG fallback followed by clean recovery; sawStaleLKG=%v sawCleanRecover=%v (invocations=%s)",
			sawStaleLKG, sawCleanRecover, strconv.Itoa(invocations))
	}
}

package native

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const goldenAgy164AvailableModelsJSON = `[
	{"modelId": "gemini-3-pro-low", "name": "Gemini 3 Pro (low)"},
	{"modelId": "gemini-3-pro-medium", "name": "Gemini 3 Pro (medium)"},
	{"modelId": "gemini-3-pro-high", "name": "Gemini 3 Pro (high)"},
	{"modelId": "gemini-3-flash-none", "name": "Gemini 3 Flash (none)"},
	{"modelId": "gemini-3-flash-low", "name": "Gemini 3 Flash (low)"},
	{"modelId": "gemini-3-flash-medium", "name": "Gemini 3 Flash (medium)"},
	{"modelId": "gemini-3-flash-high", "name": "Gemini 3 Flash (high)"},
	{"modelId": "gemini-2.5-pro-low", "name": "Gemini 2.5 Pro (low)"},
	{"modelId": "gemini-2.5-pro-medium", "name": "Gemini 2.5 Pro (medium)"},
	{"modelId": "gemini-2.5-pro-high", "name": "Gemini 2.5 Pro (high)"},
	{"modelId": "gemini-2.5-flash-none", "name": "Gemini 2.5 Flash (none)"},
	{"modelId": "gemini-2.5-flash-low", "name": "Gemini 2.5 Flash (low)"},
	{"modelId": "gemini-2.5-flash-medium", "name": "Gemini 2.5 Flash (medium)"},
	{"modelId": "claude-sonnet-4-6-low", "name": "Claude Sonnet 4.6 (low)"},
	{"modelId": "claude-sonnet-4-6-medium", "name": "Claude Sonnet 4.6 (medium)"},
	{"modelId": "claude-sonnet-4-6-high", "name": "Claude Sonnet 4.6 (high)"},
	{"modelId": "claude-opus-4-6-medium", "name": "Claude Opus 4.6 (medium)"},
	{"modelId": "claude-opus-4-6-high", "name": "Claude Opus 4.6 (high)"},
	{"modelId": "claude-opus-4-6-max", "name": "Claude Opus 4.6 (max)"},
	{"modelId": "gpt-oss-120b-low", "name": "GPT-OSS 120B (low)"},
	{"modelId": "gpt-oss-120b-high", "name": "GPT-OSS 120B (high)"},
	{"modelId": "gpt-oss-120b-xhigh", "name": "GPT-OSS 120B (xhigh)"},
	{"modelId": "gemini-2.5-flash-lite", "name": "Gemini 2.5 Flash Lite"}
]`

func decodeTestACPSession(t *testing.T, raw string) acpSession {
	t.Helper()
	var session acpSession
	if err := json.Unmarshal([]byte(raw), &session); err != nil {
		t.Fatalf("unmarshal test acpSession: %v", err)
	}
	return session
}

func TestAntigravityCatalogGoldenAgy164Fixture(t *testing.T) {
	session := decodeTestACPSession(t, `{
		"sessionId": "sess-164-golden",
		"configOptions": [
			{
				"id": "mode",
				"name": "Mode",
				"category": "mode",
				"currentValue": "default",
				"options": [{"value": "default", "name": "Default"}]
			},
			{
				"id": "model",
				"name": "Model",
				"category": "model",
				"currentValue": "gemini-3-pro",
				"options": [
					{"value": "gemini-3-pro", "name": "Gemini 3 Pro"},
					{"value": "gemini-3-flash", "name": "Gemini 3 Flash"},
					{"value": "gemini-2.5-pro", "name": "Gemini 2.5 Pro"},
					{"value": "gemini-2.5-flash", "name": "Gemini 2.5 Flash"},
					{"value": "claude-sonnet-4-6", "name": "Claude Sonnet 4.6"},
					{"value": "claude-opus-4-6", "name": "Claude Opus 4.6"},
					{"value": "gpt-oss-120b", "name": "GPT-OSS 120B"},
					{"value": "gemini-2.5-flash-lite", "name": "Gemini 2.5 Flash Lite"}
				]
			}
		],
		"models": {
			"currentModelId": "gemini-3-pro-high",
			"availableModels": `+goldenAgy164AvailableModelsJSON+`
		}
	}`)
	if session.Models == nil || len(session.Models.AvailableModels) != 23 {
		t.Fatalf("fixture sanity check: len(available) = %d, want 23", len(session.Models.AvailableModels))
	}

	catalog := antigravityCatalog(session, map[string]int{"gemini-3-pro": 1_048_576})
	if len(catalog.Models) != 8 {
		t.Fatalf("len(catalog.Models) = %d, want 8: %+v", len(catalog.Models), catalog.Models)
	}
	byID := make(map[string]ModelOption, len(catalog.Models))
	for _, m := range catalog.Models {
		byID[m.ID] = m
	}

	pro := byID["gemini-3-pro"]
	if !pro.Default || pro.Effort == nil || pro.Effort.Default != "high" || pro.ContextWindow != 1_048_576 {
		t.Fatalf("gemini-3-pro = %+v, want Default=true Effort.Default=high ContextWindow=1048576", pro)
	}
	if !slices.Equal(effortTokens(pro.Effort.Options), []string{"low", "medium", "high"}) {
		t.Fatalf("gemini-3-pro efforts = %v, want [low medium high]", effortTokens(pro.Effort.Options))
	}
	opus := byID["claude-opus-4-6"]
	if opus.Effort == nil || !slices.Equal(effortTokens(opus.Effort.Options), []string{"medium", "high", "max"}) {
		t.Fatalf("claude-opus-4-6 efforts = %v, want [medium high max]", opus.Effort)
	}
	gpt := byID["gpt-oss-120b"]
	if gpt.Effort == nil || !slices.Equal(effortTokens(gpt.Effort.Options), []string{"low", "high", "xhigh"}) {
		t.Fatalf("gpt-oss-120b efforts = %v, want [low high xhigh]", gpt.Effort)
	}
	lite := byID["gemini-2.5-flash-lite"]
	if lite.Effort != nil || lite.Label != "Gemini 2.5 Flash Lite" {
		t.Fatalf("gemini-2.5-flash-lite = %+v, want standalone without efforts", lite)
	}
}

func TestAntigravityCatalogFallbackFromAvailableModelsWhenConfigOptionsOmitModel(t *testing.T) {
	cases := []struct {
		name              string
		configOptionsJSON string
	}{
		{
			name:              "only mode configOption",
			configOptionsJSON: `[{"id":"mode","name":"Mode","category":"mode","currentValue":"default"}]`,
		},
		{
			name:              "renamed non-model configOption",
			configOptionsJSON: `[{"id":"agent_model_v2","name":"Selector","category":"other","currentValue":"gemini-3-pro","options":[{"value":"gemini-3-pro","name":"Gemini 3 Pro"}]}]`,
		},
		{
			name:              "empty configOptions",
			configOptionsJSON: `[]`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			session := decodeTestACPSession(t, `{
				"sessionId": "sess-fallback",
				"configOptions": `+tc.configOptionsJSON+`,
				"models": {
					"currentModelId": "claude-opus-4-6-high",
					"availableModels": `+goldenAgy164AvailableModelsJSON+`
				}
			}`)
			catalog := antigravityCatalog(session, nil)
			if len(catalog.Models) != 8 {
				t.Fatalf("fallback len(catalog.Models) = %d, want 8: %+v", len(catalog.Models), catalog.Models)
			}
			byID := make(map[string]ModelOption, len(catalog.Models))
			for _, m := range catalog.Models {
				byID[m.ID] = m
			}
			opus := byID["claude-opus-4-6"]
			if !opus.Default {
				t.Fatalf("expected claude-opus-4-6 to be marked Default=true, got %+v", opus)
			}
			if opus.Label != "Claude Opus 4.6" {
				t.Fatalf("expected parenthetical effort stripped from label, got %q", opus.Label)
			}
			if opus.Effort == nil || opus.Effort.Default != "high" {
				t.Fatalf("expected Effort.Default=high, got %+v", opus.Effort)
			}
			if !slices.Equal(effortTokens(opus.Effort.Options), []string{"medium", "high", "max"}) {
				t.Fatalf("claude-opus-4-6 efforts = %v, want [medium high max]", effortTokens(opus.Effort.Options))
			}
			lite := byID["gemini-2.5-flash-lite"]
			if lite.ID != "gemini-2.5-flash-lite" || lite.Effort != nil {
				t.Fatalf("standalone model not preserved cleanly: %+v", lite)
			}
		})
	}
}

func TestAntigravityCatalogForwardCompatUnknownFieldsFamiliesAndEfforts(t *testing.T) {
	rawJSON := `{
		"sessionId": "sess-future",
		"futureEnvelopeFlag": {"nested": [1, 2, 3]},
		"configOptions": [
			{
				"id": "model",
				"category": "model",
				"currentValue": "future-nova-9-ultra",
				"unknownOptionMeta": "ignored",
				"options": [
					{"value": "gemini-3-pro", "name": "Gemini 3 Pro"},
					{"value": "future-nova-9-ultra", "name": "Future Nova 9 Ultra", "extraBadge": "beta"}
				]
			},
			{
				"id": "thought_level",
				"category": "thought_level",
				"currentValue": "turbo",
				"options": [
					{"value": "low", "name": "Low"},
					{"value": "turbo", "name": "Turbo (future)"}
				]
			}
		],
		"models": {
			"currentModelId": "future-nova-9-ultra-turbo",
			"availableModels": [
				{"modelId": "gemini-3-pro-high", "name": "Gemini 3 Pro (high)", "unknownModelField": true},
				{"modelId": "future-nova-9-ultra-turbo", "name": "Future Nova 9 Ultra (turbo)"}
			]
		}
	}`
	session := decodeTestACPSession(t, rawJSON)
	catalog := antigravityCatalog(session, nil)
	if len(catalog.Models) != 2 {
		t.Fatalf("expected 2 models preserved, got %+v", catalog.Models)
	}
	if catalog.Models[0].ID != "gemini-3-pro" || catalog.Models[1].ID != "future-nova-9-ultra" {
		t.Fatalf("unexpected model IDs: %+v", catalog.Models)
	}
	if !catalog.Models[1].Default {
		t.Fatalf("expected future-nova-9-ultra default=true, got %+v", catalog.Models[1])
	}
}

func TestProbeAntigravityHandlesNoisyNonJSONStdoutInterleavedWithJSONRPC(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX shell script")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(root, "agy")
	script := `#!/bin/sh
echo "Launching Antigravity ACP 1.6.4 banner..."
echo "[boot] warming non-json diagnostic line"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo "non-json noise before initialize response"
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"antigravity","version":"1.6.4"}}}'
      ;;
    *'"method":"session/new"'*)
      echo "WARNING: transient non-json stdout log"
      echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-noisy","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}],"models":{"currentModelId":"gemini-3-pro-high","availableModels":[{"modelId":"gemini-3-pro-high","name":"Gemini 3 Pro (high)"},{"modelId":"gemini-3-flash-low","name":"Gemini 3 Flash (low)"}]}}}'
      ;;
  esac
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	inv := Invocation{
		Program: scriptPath,
		Env: []string{
			"HOME=" + home,
			"PATH=" + os.Getenv("PATH"),
			"GEMINI_API_KEY=test-fake-key",
		},
	}
	probe, err := ProbeAntigravityWithOptions(ctx, inv, AntigravityProbeOptions{
		TempBase:           filepath.Join(root, "tmp"),
		SkipContextWindows: true,
	})
	if err != nil {
		t.Fatalf("ProbeAntigravityWithOptions() error = %v", err)
	}
	if len(probe.Models.Models) != 2 {
		t.Fatalf("expected 2 fallback models despite noisy stdout, got %+v", probe.Models.Models)
	}
}

func TestClassifyAntigravityEmptyCatalogAllFailureKindsAndRedaction(t *testing.T) {
	cases := []struct {
		name      string
		logBody   string
		stderr    string
		env       map[string]string
		wantKind  AntigravityCatalogFailureKind
		forbidden []string
	}{
		{
			name:      "proxy_refused exact P0 acp.log",
			logBody:   "2026-12-27T03:31:12Z ERROR loadCodeAssist user=alice.owner@example.com failed: Post \"https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist?api_key=AIzaSySuperSecret999\": proxyconnect tcp: dial tcp 127.0.0.1:64268: connect: connection refused via http://linger:super-secret-pass@127.0.0.1:64268",
			env:       map[string]string{"HTTPS_PROXY": "http://linger:super-secret-pass@127.0.0.1:64268"},
			wantKind:  CatalogFailureProxyRefused,
			forbidden: []string{"alice.owner@example.com", "AIzaSySuperSecret999", "super-secret-pass"},
		},
		{
			name:      "proxy_error 407 authentication required",
			logBody:   "2026-12-27T03:31:12Z ERROR proxyconnect tcp: HTTP 407 Proxy Authentication Required Authorization: Bearer ya29.secret_oauth_token_12345",
			wantKind:  CatalogFailureProxyError,
			forbidden: []string{"ya29.secret_oauth_token_12345"},
		},
		{
			name:      "upstream_network EOF",
			logBody:   "2026-12-27T03:31:12Z ERROR fetchAvailableModels for bob@corp.example failed: unexpected EOF",
			wantKind:  CatalogFailureUpstreamNetwork,
			forbidden: []string{"bob@corp.example"},
		},
		{
			name:      "upstream_network DNS no such host",
			logBody:   "2026-12-27T03:31:12Z ERROR dial tcp: lookup cloudcode-pa.googleapis.com: no such host",
			wantKind:  CatalogFailureUpstreamNetwork,
			forbidden: nil,
		},
		{
			name:      "upstream_quota_or_server 429",
			logBody:   "2026-12-27T03:31:12Z ERROR fetchAvailableModels status 429 RESOURCE_EXHAUSTED token=eyJhbGciOiJSUzI1NiJ9.payload.sig",
			wantKind:  CatalogFailureUpstreamQuotaOrServer,
			forbidden: []string{"eyJhbGciOiJSUzI1NiJ9"},
		},
		{
			name:      "upstream_quota_or_server 503",
			logBody:   "2026-12-27T03:31:12Z ERROR loadCodeAssist HTTP 503 Service Unavailable",
			wantKind:  CatalogFailureUpstreamQuotaOrServer,
			forbidden: nil,
		},
		{
			name:      "wait_timeout fetch still in flight",
			logBody:   "2026-12-27T03:31:12Z INFO loadCodeAssist request in flight for user@example.com",
			wantKind:  CatalogFailureWaitTimeout,
			forbidden: []string{"user@example.com"},
		},
		{
			name:      "empty_response explicit zero models",
			logBody:   "2026-12-27T03:31:12Z INFO fetchAvailableModels succeeded with availableModels: []",
			wantKind:  CatalogFailureEmptyResponse,
			forbidden: nil,
		},
		{
			name:      "empty_response empty logs",
			logBody:   "",
			wantKind:  CatalogFailureEmptyResponse,
			forbidden: nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logPath := filepath.Join(t.TempDir(), "acp.log")
			if tc.logBody != "" {
				if err := os.WriteFile(logPath, []byte(tc.logBody+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			got := classifyAntigravityEmptyCatalog(logPath, tc.stderr, tc.env)
			if got.Kind != tc.wantKind {
				t.Fatalf("classifyAntigravityEmptyCatalog() Kind = %q, want %q (summary=%q)", got.Kind, tc.wantKind, got.Summary)
			}
			for _, secret := range tc.forbidden {
				if strings.Contains(got.Summary, secret) {
					t.Fatalf("Summary leaked forbidden secret %q: %q", secret, got.Summary)
				}
			}
		})
	}
}

func TestProbeAntigravityAirgapBlocksBeforeProbeAndPreventsDirectRetry(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX shell script")
	}

	prevWait := antigravityProbeCatalogWait
	prevRetry := antigravityProbeCatalogRetryWait
	prevDynamicMax := antigravityProbeCatalogDynamicMaxWait
	prevMinRem := antigravityProxyFallbackMinRemaining
	antigravityProbeCatalogWait = 40 * time.Millisecond
	antigravityProbeCatalogRetryWait = 40 * time.Millisecond
	antigravityProbeCatalogDynamicMaxWait = 80 * time.Millisecond
	antigravityProxyFallbackMinRemaining = 1 * time.Second
	t.Cleanup(func() {
		antigravityProbeCatalogWait = prevWait
		antigravityProbeCatalogRetryWait = prevRetry
		antigravityProbeCatalogDynamicMaxWait = prevDynamicMax
		antigravityProxyFallbackMinRemaining = prevMinRem
	})

	prevAirgap := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "test-ag-airgap-restore", false)
	})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := ln.Addr().String()
	_ = ln.Close()
	deadProxy := "http://linger:airgap-test@" + deadAddr

	t.Run("airgap_enabled_before_probe_blocks_without_spawning_or_stripping", func(t *testing.T) {
		if _, err := airgap.SetEnabled(true, "test-ag-airgap-before", false); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test-ag-airgap-before-cleanup", false)
		})

		root := t.TempDir()
		home := filepath.Join(root, "home")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		marker := filepath.Join(root, "spawned.txt")
		scriptPath := filepath.Join(root, "agy")
		script := "#!/bin/sh\necho invoked >> \"" + marker + "\"\nexit 0\n"
		if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, probeErr := ProbeAntigravityWithOptions(ctx, Invocation{
			Program: scriptPath,
			Env: []string{
				"HOME=" + home,
				"PATH=" + os.Getenv("PATH"),
				"GEMINI_API_KEY=test-key",
				"HTTPS_PROXY=" + deadProxy,
			},
		}, AntigravityProbeOptions{
			TempBase:           filepath.Join(root, "tmp"),
			SkipContextWindows: true,
		})
		if !errors.Is(probeErr, airgap.ErrBlocked) {
			t.Fatalf("expected airgap.ErrBlocked, got %v", probeErr)
		}
		if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("airgap-blocked probe should never launch agy, stat err=%v", statErr)
		}
	})

	t.Run("airgap_toggled_mid_probe_blocks_direct_connect_retry", func(t *testing.T) {
		if _, err := airgap.SetEnabled(false, "test-ag-airgap-mid-init", false); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test-ag-airgap-mid-cleanup", false)
		})

		root := t.TempDir()
		home := filepath.Join(root, "home")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		callsFile := filepath.Join(root, "calls.txt")
		readyFile := filepath.Join(root, "ready.flag")
		releaseFile := filepath.Join(root, "release.flag")
		scriptPath := filepath.Join(root, "agy")
		script := `#!/bin/sh
LOG_FILE=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--log-file" ]; then
    LOG_FILE="$arg"
    prev=""
  elif [ "$arg" = "--log-file" ]; then
    prev="--log-file"
  fi
done
echo "call:${HTTPS_PROXY:-direct}" >> "` + callsFile + `"
touch "` + readyFile + `"
i=0
while [ ! -f "` + releaseFile + `" ] && [ "$i" -lt 200 ]; do
  sleep 0.01
  i=$((i + 1))
done
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"antigravity","version":"1.6.4"}}}'
      ;;
    *'"method":"session/new"'*)
      if [ -n "$HTTPS_PROXY" ]; then
        if [ -n "$LOG_FILE" ]; then
          echo "ERROR loadCodeAssist failed: proxyconnect tcp: dial tcp ` + deadAddr + `: connect: connection refused" >> "$LOG_FILE"
        fi
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-dead","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}]}}'
      else
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-direct","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}],"models":{"currentModelId":"gemini-3-pro-high","availableModels":[{"modelId":"gemini-3-pro-high","name":"Gemini 3 Pro (high)"}]}}}'
      fi
      ;;
  esac
done
`
		if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}

		// Wait for the first probe to launch, then flip Air-Gapped Mode ON
		// before releasing the fake agy response.
		doneFlip := make(chan struct{})
		go func() {
			defer close(doneFlip)
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				if _, err := os.Stat(readyFile); err == nil {
					_, _ = airgap.SetEnabled(true, "test-ag-airgap-mid-flip", false)
					_ = os.WriteFile(releaseFile, []byte("go\n"), 0o600)
					return
				}
				time.Sleep(5 * time.Millisecond)
			}
			_ = os.WriteFile(releaseFile, []byte("timeout\n"), 0o600)
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		probe, probeErr := ProbeAntigravityWithOptions(ctx, Invocation{
			Program: scriptPath,
			Env: []string{
				"HOME=" + home,
				"PATH=" + os.Getenv("PATH"),
				"GEMINI_API_KEY=test-key",
				"HTTPS_PROXY=" + deadProxy,
			},
		}, AntigravityProbeOptions{
			TempBase:           filepath.Join(root, "tmp"),
			SkipContextWindows: true,
		})
		<-doneFlip
		if probeErr != nil {
			t.Fatalf("unexpected probe error: %v", probeErr)
		}
		if len(probe.Models.Models) != 0 {
			t.Fatalf("airgap toggled mid-probe must NOT direct-retry and return cloud models, got %+v", probe.Models.Models)
		}
		if probe.CatalogFailure == nil || probe.CatalogFailure.Kind != CatalogFailureProxyRefused {
			t.Fatalf("expected CatalogFailureProxyRefused from first probe, got %+v", probe.CatalogFailure)
		}
		rawCalls, err := os.ReadFile(callsFile)
		if err != nil {
			t.Fatalf("read calls file: %v", err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawCalls)), "\n")
		if len(lines) != 1 {
			t.Fatalf("expected exactly 1 agy invocation (no direct retry under airgap), got %d: %q", len(lines), string(rawCalls))
		}
	})
}

func TestStripLoopbackProxyEnvPreservesDistinctLiveLoopbackProxy(t *testing.T) {
	liveLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = liveLn.Close() }()
	liveAddr := liveLn.Addr().String()

	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := deadLn.Addr().String()
	_ = deadLn.Close()

	input := map[string]string{
		"HOME":           "/tmp/home",
		"HTTPS_PROXY":    "http://linger:secret@" + deadAddr,
		"https_proxy":    "http://linger:secret@" + deadAddr,
		"HTTP_PROXY":     "http://" + liveAddr,
		"ALL_PROXY":      "http://corp-proxy.example:8080",
		"NO_PROXY":       "localhost,127.0.0.1",
		"GEMINI_API_KEY": "test-key",
	}

	t.Run("strips_only_refused_dead_loopback_proxy", func(t *testing.T) {
		summary := "proxyconnect tcp: dial tcp " + deadAddr + ": connect: connection refused"
		cleaned := stripLoopbackProxyEnv(context.Background(), input, summary)
		if _, exists := cleaned["HTTPS_PROXY"]; exists {
			t.Fatalf("expected dead HTTPS_PROXY to be stripped, got %+v", cleaned)
		}
		if _, exists := cleaned["https_proxy"]; exists {
			t.Fatalf("expected dead https_proxy to be stripped, got %+v", cleaned)
		}
		if cleaned["HTTP_PROXY"] != "http://"+liveAddr {
			t.Fatalf("expected distinct live loopback HTTP_PROXY to survive, got %+v", cleaned)
		}
		if cleaned["ALL_PROXY"] != "http://corp-proxy.example:8080" {
			t.Fatalf("expected non-loopback ALL_PROXY to survive, got %+v", cleaned)
		}
	})

	t.Run("probes_liveness_when_summary_omits_port", func(t *testing.T) {
		cleaned := stripLoopbackProxyEnv(context.Background(), input, "proxyconnect tcp: connection refused")
		if _, exists := cleaned["HTTPS_PROXY"]; exists {
			t.Fatalf("expected dead HTTPS_PROXY to be stripped via liveness probe, got %+v", cleaned)
		}
		if cleaned["HTTP_PROXY"] != "http://"+liveAddr {
			t.Fatalf("expected distinct live loopback HTTP_PROXY to survive liveness probe, got %+v", cleaned)
		}
	})
}

func effortTokens(opts []EffortOption) []string {
	out := make([]string, 0, len(opts))
	for _, opt := range opts {
		out = append(out, opt.Value)
	}
	return out
}

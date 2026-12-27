package main

import (
	"bytes"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

func TestRunProbeRuntimesStripsDeadLoopbackProxyAndReportsSelfHeal(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX script fixture")
	}
	computerconfig.ClearRuntimeProxyOverride()
	t.Cleanup(computerconfig.ClearRuntimeProxyOverride)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := ln.Addr().String()
	_ = ln.Close()
	deadProxyURL := "http://linger:canary-test@" + deadAddr

	home := t.TempDir()
	binDir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	agyExe := filepath.Join(binDir, "agy")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.6.4"
  exit 0
fi
if [ -n "${HTTPS_PROXY:-}${HTTP_PROXY:-}${https_proxy:-}${http_proxy:-}" ]; then
  while IFS= read -r line; do
    case "$line" in
      *'"method":"initialize"'*)
        echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"antigravity","version":"1.6.4"}}}'
        ;;
      *'"method":"session/new"'*)
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-bad","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}]}}'
        ;;
    esac
  done
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"antigravity","version":"1.6.4"}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-ok","configOptions":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]}],"models":{"currentModelId":"gemini-3-pro-high","availableModels":[{"modelId":"gemini-3-pro-high","name":"Gemini 3 Pro (high)"},{"modelId":"gemini-3-flash-low","name":"Gemini 3 Flash (low)"}]}}}'
      ;;
  esac
done
`
	if err := os.WriteFile(agyExe, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	env := map[string]string{
		"HOME":                       home,
		"PATH":                       binDir + string(os.PathListSeparator) + "/usr/bin:/bin",
		"GEMINI_API_KEY":             "test-canary-key",
		"LINGER_RUNTIME_HTTPS_PROXY": deadProxyURL,
		"LINGER_RUNTIME_HTTP_PROXY":  deadProxyURL,
	}
	if err := runProbeRuntimes(
		t.Context(),
		[]string{"--json", "--require-models", "--runtime", "antigravity", "--antigravity-path", agyExe},
		env,
		&out,
	); err != nil {
		t.Fatalf("runProbeRuntimes failed: %v (output=%s)", err, out.String())
	}

	var report runtimeProbeReport
	if err := json.Unmarshal(out.Bytes(), &report); err != nil {
		t.Fatalf("unmarshal report: %v (raw=%s)", err, out.String())
	}
	if !slices.Contains(report.StrippedDeadLoopbackProxies, deadAddr) {
		t.Fatalf("expected stripped_dead_loopback_proxies to include %q, got %+v", deadAddr, report.StrippedDeadLoopbackProxies)
	}
	if len(report.Runtimes) != 1 || report.Runtimes[0].Status != "ready" || report.Runtimes[0].ModelsCount != 2 {
		t.Fatalf("unexpected antigravity probe entry: %+v", report.Runtimes)
	}
}

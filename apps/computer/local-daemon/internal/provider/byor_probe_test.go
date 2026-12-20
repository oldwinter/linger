package provider

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestDiscoverBYORExecutableCandidatesAndFallback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX permissions")
	}
	home := t.TempDir()
	binDir := filepath.Join(home, "bin")
	opencodeDir := filepath.Join(home, ".opencode", "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(opencodeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeStub := func(path string) {
		t.Helper()
		if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// Generic `agent` on PATH must NOT be discovered as Cursor (SEC-L04).
	agentPath := filepath.Join(binDir, "agent")
	writeStub(agentPath)
	// OpenCode is found under ~/.opencode/bin even when not on PATH.
	opencodePath := filepath.Join(opencodeDir, "opencode")
	writeStub(opencodePath)

	opts := DiscoveryOptions{
		Environment: map[string]string{
			"HOME": home,
			"PATH": binDir,
		},
	}
	cursorCandidates := resolveExecutableCandidates(context.Background(), "cursor", "cursor-agent", opts)
	if len(cursorCandidates) != 0 {
		t.Fatalf("generic `agent` binary must not be discovered as cursor: %+v", cursorCandidates)
	}
	// Explicit `cursor-agent` binary IS discovered.
	cursorAgentPath := filepath.Join(binDir, "cursor-agent")
	writeStub(cursorAgentPath)
	cursorCandidates = resolveExecutableCandidates(context.Background(), "cursor", "cursor-agent", opts)
	if len(cursorCandidates) != 1 || filepath.Base(cursorCandidates[0].entry) != "cursor-agent" {
		t.Fatalf("expected cursor-agent to be discovered, got %+v", cursorCandidates)
	}
	opencodeCandidates := resolveExecutableCandidates(context.Background(), "opencode", "opencode", opts)
	if len(opencodeCandidates) == 0 {
		t.Fatalf("expected opencode in ~/.opencode/bin to be discovered")
	}
}

func TestDiscoverBYORRuntimesProtocolAuthAndVersion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX shebang")
	}
	binDir := t.TempDir()
	home := t.TempDir()

	writeFakeACPCLI := func(name, version, expectArg, authMode string) string {
		t.Helper()
		path := filepath.Join(binDir, name)
		script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "` + version + `"
  exit 0
fi
if [ "$1" != "` + expectArg + `" ]; then
  exit 2
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      if [ "` + authMode + `" = "unauth" ]; then
        printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"login required"}}\n'
      else
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":"m1","availableModels":[{"modelId":"m1","name":"M1"}]}}}\n'
      fi
      ;;
  esac
done
`
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		return path
	}

	geminiPath := writeFakeACPCLI("gemini", "0.24.0", "--acp", "ok")
	cursorPath := writeFakeACPCLI("cursor-agent", "2026.12.02-5c6ebdc", "acp", "unauth")
	opencodePath := writeFakeACPCLI("opencode", "2.4.3", "acp", "ok")
	hermesOldPath := writeFakeACPCLI("hermes", "0.1.0", "acp", "ok")

	res, err := Discover(context.Background(), DiscoveryOptions{
		Runtimes: []string{"gemini", "cursor", "opencode", "hermes"},
		ConfiguredPaths: map[string]string{
			"gemini":   geminiPath,
			"cursor":   cursorPath,
			"opencode": opencodePath,
			"hermes":   hermesOldPath,
		},
		Environment: map[string]string{"PATH": binDir, "HOME": home},
		Timeout:     5 * time.Second,
	})
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	byType := map[string]RuntimeDiagnostic{}
	for _, d := range res.Diagnostics {
		byType[d.Type] = d
	}
	if got := byType["gemini"]; got.Status != "ready" || len(got.Models) != 1 || got.Models[0].ID != "m1" {
		t.Fatalf("gemini diagnostic = %+v", got)
	}
	if got := byType["cursor"]; got.Status != "authentication_required" {
		t.Fatalf("cursor diagnostic = %+v, want authentication_required", got)
	}
	if got := byType["opencode"]; got.Status != "ready" || len(got.Models) != 1 {
		t.Fatalf("opencode diagnostic = %+v", got)
	}
	if got := byType["hermes"]; got.Status != "incompatible" {
		t.Fatalf("hermes old version diagnostic = %+v, want incompatible", got)
	}
}

func TestProbeBYORAuthenticationLogsRuntimeSpecificACPErrors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX shebang")
	}
	root := t.TempDir()
	cursorPath := filepath.Join(root, "cursor-agent")
	script := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      if [ "$FAIL_MODE" = "closed" ]; then
        exit 0
      fi
      printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Internal error"}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(cursorPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		mode        string
		wantErr     string
		wantMessage string
	}{
		{mode: "rpc", wantErr: `error="Cursor CLI ACP error -32603: Internal error"`, wantMessage: "Cursor CLI ACP error -32603: Internal error"},
		{mode: "closed", wantErr: `error="Cursor CLI ACP stream closed"`, wantMessage: "Cursor CLI ACP stream closed"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			logged := captureProbeLog(t)
			outcome := probeBYORAuthentication("cursor")(
				context.Background(),
				cursorPath,
				map[string]string{"HOME": root, "FAIL_MODE": tc.mode},
				5*time.Second,
				probeOptions{attempt: 1},
			)
			if outcome.Status != "error" || outcome.Code != "RUNTIME_DIAGNOSTIC_FAILED" {
				t.Fatalf("outcome = %+v, want RUNTIME_DIAGNOSTIC_FAILED error", outcome)
			}
			if outcome.failureKind != runtimeProbeFailureACP || outcome.Message != tc.wantMessage {
				t.Fatalf("outcome failure = kind=%v message=%q, want ACP internal %q", outcome.failureKind, outcome.Message, tc.wantMessage)
			}
			if strings.Contains(outcome.Message, "authentication could not be verified") {
				t.Fatalf("ACP failure was misclassified as authentication failure: %+v", outcome)
			}
			logOutput := logged.String()
			if !strings.Contains(logOutput, "runtime_type=cursor") || !strings.Contains(logOutput, tc.wantErr) {
				t.Fatalf("log missing expected cursor error %q:\n%s", tc.wantErr, logOutput)
			}
			if !strings.Contains(logOutput, "failure_kind=acp_internal") {
				t.Fatalf("log missing ACP failure classification:\n%s", logOutput)
			}
			if strings.Contains(logOutput, "Antigravity") {
				t.Fatalf("cursor probe log mislabeled error as Antigravity:\n%s", logOutput)
			}
		})
	}
}

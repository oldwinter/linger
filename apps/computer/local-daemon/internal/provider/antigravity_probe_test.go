package provider

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/testgorace"
)

type agyProbeTraceEntry struct {
	GeminiDir      string `json:"geminiDir"`
	LogFile        string `json:"logFile"`
	Cwd            string `json:"cwd"`
	PrivateCheckOK bool   `json:"privateCheckOK"`
}

func readAgyProbeTrace(t *testing.T, path string) []agyProbeTraceEntry {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var entries []agyProbeTraceEntry
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		var entry agyProbeTraceEntry
		if err := json.Unmarshal(scanner.Bytes(), &entry); err != nil {
			t.Fatalf("decode trace line %q: %v", scanner.Text(), err)
		}
		entries = append(entries, entry)
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	return entries
}

func TestDiscoverAntigravityUsesTempBaseForProtocolAuthAndCatalog(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	metaFile := filepath.Join(root, "meta.json")
	traceFile := filepath.Join(root, "trace.jsonl")
	badTemp := filepath.Join(root, "not-a-dir")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(badTemp, []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Poison every OS temporary directory variable so any accidental fallback
	// to os.TempDir() fails immediately.
	t.Setenv("TMPDIR", badTemp)
	t.Setenv("TEMP", badTemp)
	t.Setenv("TMP", badTemp)

	env := map[string]string{
		"HOME":                   home,
		"PATH":                   filepath.Dir(executable),
		testAgyProtocolHelperEnv: metaFile,
		testAgyProtocolTraceEnv:  traceFile,
	}
	result, err := Discover(context.Background(), DiscoveryOptions{
		ConfiguredPaths: map[string]string{"antigravity": executable},
		Runtimes:        []string{"antigravity"},
		TempBase:        tempBase,
		Environment:     env,
		Timeout:         5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Diagnostics) != 1 {
		t.Fatalf("diagnostics = %+v, want 1 entry", result.Diagnostics)
	}
	diagnostic := result.Diagnostics[0]
	if diagnostic.Type != "antigravity" || diagnostic.Status != "ready" || diagnostic.Error != nil {
		t.Fatalf("antigravity diagnostic = %+v, want ready", diagnostic)
	}
	if len(diagnostic.Models) != 1 || diagnostic.Models[0].ID != "gemini-pro" {
		t.Fatalf("antigravity models = %+v, want gemini-pro", diagnostic.Models)
	}

	trace := readAgyProbeTrace(t, traceFile)
	if len(trace) != 2 {
		t.Fatalf("expected 2 antigravity probe invocations (protocol + auth/catalog), got %d: %+v", len(trace), trace)
	}
	for i, entry := range trace {
		if !isPathWithin(tempBase, entry.GeminiDir) || !isPathWithin(tempBase, entry.LogFile) || !entry.PrivateCheckOK {
			t.Fatalf("trace[%d] did not run privately inside tempBase %q: %+v", i, tempBase, entry)
		}
	}
	if entries, err := os.ReadDir(tempBase); err != nil || len(entries) != 0 {
		t.Fatalf("tempBase was not cleaned up after Discover: entries=%v err=%v", entries, err)
	}

	// Verify the uncached model-discovery fallback path also uses TempBase.
	models, modelErr := discoverRuntimeModels(context.Background(), "antigravity", executable, env, tempBase)
	if modelErr != "" || len(models) != 1 || models[0].ID != "gemini-pro" {
		t.Fatalf("discoverRuntimeModels() = %+v, err=%q; want gemini-pro", models, modelErr)
	}
	if entries, err := os.ReadDir(tempBase); err != nil || len(entries) != 0 {
		t.Fatalf("tempBase was not cleaned up after discoverRuntimeModels: entries=%v err=%v", entries, err)
	}
}

func TestRefreshRuntimeAuthenticationAntigravityUsesTempBase(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	canonical, err := canonicalExecutable(executable)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	metaFile := filepath.Join(root, "meta.json")
	traceFile := filepath.Join(root, "trace.jsonl")
	badTemp := filepath.Join(root, "not-a-dir")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(badTemp, []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", badTemp)
	t.Setenv("TEMP", badTemp)
	t.Setenv("TMP", badTemp)

	current := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{
			{
				Type:           "antigravity",
				Status:         "ready",
				Version:        "1.5.12",
				ExecutablePath: canonical,
				EntryPath:      executable,
			},
		},
	}
	options := DiscoveryOptions{
		TempBase: tempBase,
		Timeout:  5 * time.Second,
		Environment: map[string]string{
			"HOME":                   home,
			testAgyProtocolHelperEnv: metaFile,
			testAgyProtocolTraceEnv:  traceFile,
		},
	}
	refreshed, err := RefreshRuntimeAuthentication(context.Background(), current, options)
	if err != nil {
		t.Fatal(err)
	}
	if len(refreshed.Diagnostics) != 1 || refreshed.Diagnostics[0].Status != "ready" || len(refreshed.Diagnostics[0].Models) != 1 {
		t.Fatalf("refreshed = %+v, want ready with 1 model", refreshed.Diagnostics)
	}
	trace := readAgyProbeTrace(t, traceFile)
	if len(trace) != 1 || !isPathWithin(tempBase, trace[0].GeminiDir) || !isPathWithin(tempBase, trace[0].LogFile) || !trace[0].PrivateCheckOK {
		t.Fatalf("auth refresh trace = %+v, want single private probe under %q", trace, tempBase)
	}
	if entries, err := os.ReadDir(tempBase); err != nil || len(entries) != 0 {
		t.Fatalf("tempBase was not cleaned up after RefreshRuntimeAuthentication: entries=%v err=%v", entries, err)
	}
}

func TestProbeAntigravityEmptyCatalogRejectedUnlessCatalogSkipped(t *testing.T) {
	t.Cleanup(native.OverrideAntigravityProbeTimingsForTest(30*time.Millisecond, 60*time.Millisecond, 25*time.Millisecond, 10*time.Millisecond))
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"HOME":                   home,
		"PATH":                   filepath.Dir(executable),
		testAgyProtocolHelperEnv: filepath.Join(root, "meta.json"),
		testAgyProtocolModeEnv:   "empty-catalog",
	}

	logged := captureProbeLog(t)
	result, err := Discover(context.Background(), DiscoveryOptions{
		ConfiguredPaths: map[string]string{"antigravity": executable},
		Runtimes:        []string{"antigravity"},
		TempBase:        tempBase,
		Environment:     env,
		Timeout:         5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := result.Diagnostics[0]
	if diagnostic.Status != "error" || !diagnostic.authProbeFailed || diagnostic.ModelCatalogError != "" ||
		diagnostic.Error == nil || diagnostic.Error.Code != RuntimeErrorCodeCatalogEmpty ||
		diagnostic.Error.Message != "Antigravity returned no selectable models" {
		t.Fatalf("empty-catalog Discover diagnostic = %+v (err=%+v), want error RUNTIME_CATALOG_EMPTY with authProbeFailed=true", diagnostic, diagnostic.Error)
	}
	if !strings.Contains(logged.String(), "runner.runtime_auth.empty_catalog") {
		t.Fatalf("expected runner.runtime_auth.empty_catalog log, got: %s", logged.String())
	}

	// Stateless setup probes that skip model catalogs still report ready when auth succeeds.
	skipped, err := Discover(context.Background(), DiscoveryOptions{
		ConfiguredPaths:  map[string]string{"antigravity": executable},
		Runtimes:         []string{"antigravity"},
		TempBase:         tempBase,
		Environment:      env,
		SkipModelCatalog: true,
		Timeout:          5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	if skipped.Diagnostics[0].Status != "ready" || skipped.Diagnostics[0].Error != nil {
		t.Fatalf("SkipModelCatalog Discover diagnostic = %+v, want ready", skipped.Diagnostics[0])
	}
	auth := probeAntigravityAuthentication(t.Context(), executable, env, 5*time.Second, probeOptions{tempBase: tempBase, skipModelCatalog: true})
	if auth.Status != "ready" || auth.catalog != nil {
		t.Fatalf("auth-only probe should not publish a catalog: %+v", auth)
	}

	// Defense-in-depth: probedRuntimeModels never accepts an empty Antigravity catalog.
	empty := native.ModelList{}
	models, catalogErr := probedRuntimeModels(context.Background(), "antigravity", executable, env, runtimeProbeOutcome{
		Status:  "ready",
		catalog: &empty,
	}, tempBase)
	if len(models) != 0 || catalogErr != "Antigravity returned no selectable models" {
		t.Fatalf("probedRuntimeModels(empty antigravity) = %+v, err=%q; want no-selectable-models error", models, catalogErr)
	}
}

func TestRefreshRuntimeAuthenticationAntigravitySkipsContextWindowSweep(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	setConfigLog := filepath.Join(root, "set-config.log")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"HOME":                       home,
		"PATH":                       filepath.Dir(executable),
		testAgyProtocolHelperEnv:     filepath.Join(root, "meta.json"),
		testAgyProtocolModeEnv:       "with-usage",
		testAgyProtocolSetConfigFile: setConfigLog,
	}
	options := DiscoveryOptions{
		ConfiguredPaths: map[string]string{"antigravity": executable},
		Runtimes:        []string{"antigravity"},
		TempBase:        tempBase,
		Environment:     env,
		Timeout:         5 * time.Second,
	}

	initial, err := Discover(context.Background(), options)
	if err != nil {
		t.Fatal(err)
	}
	if len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" || len(initial.Diagnostics[0].Models) != 2 {
		t.Fatalf("initial = %+v, want ready with 2 models", initial.Diagnostics)
	}
	if initial.Diagnostics[0].Models[0].ContextWindow != 1048576 || initial.Diagnostics[0].Models[1].ContextWindow != 200000 {
		t.Fatalf("initial windows = %+v, want 1048576 and 200000", initial.Diagnostics[0].Models)
	}
	if _, statErr := os.Stat(setConfigLog); statErr != nil {
		t.Fatalf("expected full discovery to sweep context windows via session/set_config_option: %v", statErr)
	}
	if err := os.Remove(setConfigLog); err != nil {
		t.Fatal(err)
	}

	refreshed, err := RefreshRuntimeAuthentication(context.Background(), initial, options)
	if err != nil {
		t.Fatal(err)
	}
	if refreshed.Diagnostics[0].Status != "ready" || len(refreshed.Diagnostics[0].Models) != 2 {
		t.Fatalf("refreshed = %+v, want ready with 2 models", refreshed.Diagnostics)
	}
	if refreshed.Diagnostics[0].Models[0].ContextWindow != 1048576 || refreshed.Diagnostics[0].Models[1].ContextWindow != 200000 ||
		refreshed.Diagnostics[0].Models[0].Link != linkSubscription || refreshed.Diagnostics[0].Models[1].Link != linkSubscription {
		t.Fatalf("refreshed models lost carried link/window: %+v", refreshed.Diagnostics[0].Models)
	}
	if _, statErr := os.Stat(setConfigLog); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("steady-state auth refresh unexpectedly invoked session/set_config_option: err=%v", statErr)
	}
}

func TestProbeAntigravityAuthenticationLogsAndCategorizesFailures(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("shutdown_error_does_not_mask_sign_out", func(t *testing.T) {
		logged := captureProbeLog(t)
		probe := native.AntigravityProbe{Stage: "shutdown", AuthenticationRequired: true}
		outcome := antigravityProbeOutcome(t.Context(), time.Now(), probe, errors.New("exit unconfirmed"), false)
		if outcome.Status != "authentication_required" || outcome.Code != "RUNTIME_AUTHENTICATION_REQUIRED" ||
			!strings.Contains(logged.String(), "stage=shutdown") || !strings.Contains(logged.String(), "exit unconfirmed") {
			t.Fatalf("outcome=%+v log=%s", outcome, logged)
		}
	})

	t.Run("prepare_failed", func(t *testing.T) {
		root := t.TempDir()
		fileBase := filepath.Join(root, "blocked-temp-base")
		if err := os.WriteFile(fileBase, []byte("file"), 0o600); err != nil {
			t.Fatal(err)
		}
		logged := captureProbeLog(t)
		outcome := probeAntigravityAuthentication(
			context.Background(),
			executable,
			map[string]string{"HOME": root, testAgyProtocolHelperEnv: filepath.Join(root, "meta.json")},
			5*time.Second,
			probeOptions{tempBase: fileBase},
		)
		if outcome.Status != "error" || outcome.Code != "RUNTIME_DIAGNOSTIC_FAILED" || outcome.Message != "Antigravity diagnostic environment could not be prepared" {
			t.Fatalf("outcome = %+v, want prepare failure RUNTIME_DIAGNOSTIC_FAILED", outcome)
		}
		if strings.Contains(outcome.Message, fileBase) {
			t.Fatalf("outcome.Message leaked local path: %q", outcome.Message)
		}
		logOutput := logged.String()
		for _, want := range []string{"runner.runtime_auth.prepare_failed", "runtime_type=antigravity"} {
			if !strings.Contains(logOutput, want) {
				t.Fatalf("log lacks %q: %s", want, logOutput)
			}
		}
	})

	t.Run("expired_budget_skips_preparation_and_start", func(t *testing.T) {
		root := t.TempDir()
		meta := filepath.Join(root, "meta.json")
		ctx, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
		defer cancel()
		logged := captureProbeLog(t)
		outcome := probeAntigravityAuthentication(ctx, executable, map[string]string{
			"HOME": root, testAgyProtocolHelperEnv: meta,
		}, 5*time.Second, probeOptions{tempBase: executable})
		if outcome.Status != "error" || outcome.Message != "Antigravity authentication check timed out" ||
			!strings.Contains(logged.String(), "budget_ms=0") || strings.Contains(logged.String(), "prepare_failed") {
			t.Fatalf("outcome = %+v, log = %s", outcome, logged)
		}
		if _, err := os.Stat(meta); !os.IsNotExist(err) {
			t.Fatalf("ACP started after its deadline: stat = %v", err)
		}
	})

	t.Run("probe_failed", func(t *testing.T) {
		root := t.TempDir()
		tempBase := filepath.Join(root, "state", "operation-tmp")
		logged := captureProbeLog(t)
		outcome := probeAntigravityAuthentication(
			context.Background(),
			executable,
			map[string]string{
				"HOME":                   root,
				testAgyProtocolHelperEnv: filepath.Join(root, "meta.json"),
				testAgyProtocolModeEnv:   "auth-error",
			},
			5*time.Second,
			probeOptions{tempBase: tempBase},
		)
		if outcome.Status != "error" || outcome.Code != "RUNTIME_DIAGNOSTIC_FAILED" || outcome.Message != "Antigravity authentication could not be verified" {
			t.Fatalf("outcome = %+v, want probe failure RUNTIME_DIAGNOSTIC_FAILED", outcome)
		}
		logOutput := logged.String()
		for _, want := range []string{"runner.runtime_auth.probe_failed", "runtime_type=antigravity", "stage=session_new", "duration_ms=", "budget_ms="} {
			if !strings.Contains(logOutput, want) {
				t.Fatalf("log lacks %q: %s", want, logOutput)
			}
		}
		if entries, err := os.ReadDir(tempBase); err != nil || len(entries) != 0 {
			t.Fatalf("tempBase leaked entries after failed auth probe: entries=%v err=%v", entries, err)
		}
	})

	t.Run("os_temp_fallback_prepare_failed", func(t *testing.T) {
		root := t.TempDir()
		badTemp := filepath.Join(root, "not-a-dir")
		if err := os.WriteFile(badTemp, []byte("file"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("TMPDIR", badTemp)
		t.Setenv("TEMP", badTemp)
		t.Setenv("TMP", badTemp)
		logged := captureProbeLog(t)
		outcome := probeAntigravityAuthentication(
			context.Background(),
			executable,
			map[string]string{"HOME": root, testAgyProtocolHelperEnv: filepath.Join(root, "meta.json")},
			5*time.Second,
			probeOptions{},
		)
		if outcome.Status != "error" || outcome.Code != "RUNTIME_DIAGNOSTIC_FAILED" || outcome.Message != "Antigravity diagnostic environment could not be prepared" {
			t.Fatalf("outcome = %+v, want prepare failure RUNTIME_DIAGNOSTIC_FAILED", outcome)
		}
		if strings.Contains(outcome.Message, badTemp) {
			t.Fatalf("outcome.Message leaked local path %q: %q", badTemp, outcome.Message)
		}
		logOutput := logged.String()
		for _, want := range []string{"runner.runtime_auth.prepare_failed", "runtime_type=antigravity"} {
			if !strings.Contains(logOutput, want) {
				t.Fatalf("log lacks %q: %s", want, logOutput)
			}
		}
	})
}

func TestDiscoverRuntimeModelsAntigravityPrepareFailureIsCategorical(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	badTemp := filepath.Join(root, "not-a-dir")
	if err := os.WriteFile(badTemp, []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", badTemp)
	t.Setenv("TEMP", badTemp)
	t.Setenv("TMP", badTemp)

	logged := captureProbeLog(t)
	models, modelErr := discoverRuntimeModels(
		context.Background(),
		"antigravity",
		executable,
		map[string]string{"HOME": root, testAgyProtocolHelperEnv: filepath.Join(root, "meta.json")},
		"",
	)
	if len(models) != 0 || modelErr != "Antigravity diagnostic environment could not be prepared" {
		t.Fatalf("discoverRuntimeModels() = %+v, err=%q; want empty models and categorical prepare error", models, modelErr)
	}
	if strings.Contains(modelErr, badTemp) {
		t.Fatalf("modelErr leaked local path %q: %q", badTemp, modelErr)
	}
	logOutput := logged.String()
	for _, want := range []string{"runner.runtime_models.prepare_failed", "runtime_type=antigravity"} {
		if !strings.Contains(logOutput, want) {
			t.Fatalf("log lacks %q: %s", want, logOutput)
		}
	}
}

func TestBoundedAntigravityAuthTimeout(t *testing.T) {
	if got := authProbeCap; got != 15*time.Second {
		t.Fatalf("authProbeCap = %v, want 15s", got)
	}
	if got := boundedAntigravityAuthTimeout(0); got != 30*time.Second {
		t.Fatalf("boundedAntigravityAuthTimeout(0) = %v, want 30s", got)
	}
	if got := boundedAntigravityAuthTimeout(5 * time.Second); got != 5*time.Second {
		t.Fatalf("boundedAntigravityAuthTimeout(5s) = %v, want 5s", got)
	}
	if got := boundedAntigravityAuthTimeout(60 * time.Second); got != 30*time.Second {
		t.Fatalf("boundedAntigravityAuthTimeout(60s) = %v, want 30s", got)
	}
	if got := boundedAuthTimeoutForRuntime("antigravity", 0); got != 30*time.Second {
		t.Fatalf("boundedAuthTimeoutForRuntime(antigravity, 0) = %v, want 30s", got)
	}
	if got := boundedAuthTimeoutForRuntime("antigravity", authProbeCap); got != authProbeCap {
		t.Fatalf("boundedAuthTimeoutForRuntime(antigravity, authProbeCap) = %v, want explicit %v (no promotion)", got, authProbeCap)
	}
	if got := boundedAuthTimeoutForRuntime("antigravity", 5*time.Second); got != 5*time.Second {
		t.Fatalf("boundedAuthTimeoutForRuntime(antigravity, 5s) = %v, want 5s", got)
	}
	if got := boundedAuthTimeoutForRuntime("antigravity", 20*time.Second); got != 20*time.Second {
		t.Fatalf("boundedAuthTimeoutForRuntime(antigravity, 20s) = %v, want 20s", got)
	}
	if got := boundedAuthTimeoutForRuntime("antigravity", 60*time.Second); got != 30*time.Second {
		t.Fatalf("boundedAuthTimeoutForRuntime(antigravity, 60s) = %v, want 30s", got)
	}
	for _, other := range []string{"codex", "claude", "cursor"} {
		if got := boundedAuthTimeoutForRuntime(other, 30*time.Second); got != 15*time.Second {
			t.Fatalf("boundedAuthTimeoutForRuntime(%s, 30s) = %v, want 15s", other, got)
		}
	}
	env := map[string]string{"HOME": "/tmp/home"}
	keyZero := authProbeFlightKey("antigravity", "/bin/agy", env, 0, probeOptions{})
	keyExplicitCap := authProbeFlightKey("antigravity", "/bin/agy", env, authProbeCap, probeOptions{})
	keyThirty := authProbeFlightKey("antigravity", "/bin/agy", env, 30*time.Second, probeOptions{})
	keyShort := authProbeFlightKey("antigravity", "/bin/agy", env, 5*time.Second, probeOptions{})
	if keyZero != keyThirty {
		t.Fatalf("antigravity default/30s flight keys diverged: zero=%s thirty=%s", keyZero, keyThirty)
	}
	if keyZero == keyExplicitCap {
		t.Fatal("antigravity explicit 15s flight key must not coalesce with 30s default")
	}
	if keyZero == keyShort {
		t.Fatal("antigravity explicit 5s flight key collided with 30s default")
	}
}

func TestAntigravityAuthProbeDefaultCapAndExplicitTimeout(t *testing.T) {
	t.Run("unset_timeout_uses_300ms_default_and_explicit_100ms_strictly_times_out", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("shell fixture uses POSIX shebang")
		}
		prevAuthCap, prevAgyCap, prevStage := authProbeCap, antigravityAuthProbeCap, discoveryStageBudget
		authProbeCap = 250 * time.Millisecond
		antigravityAuthProbeCap = 1200 * time.Millisecond
		discoveryStageBudget = 300 * time.Millisecond
		t.Cleanup(func() {
			authProbeCap, antigravityAuthProbeCap, discoveryStageBudget = prevAuthCap, prevAgyCap, prevStage
		})

		root := t.TempDir()
		home := filepath.Join(root, "home")
		tempBase := filepath.Join(root, "state", "operation-tmp")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		agyPath := filepath.Join(root, "agy")
		script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.5.21"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      sleep 0.4
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":"gemini-pro-low","availableModels":[{"modelId":"gemini-pro-low","name":"Gemini Pro (Low)"}]},"configOptions":[{"id":"model","category":"model","currentValue":"gemini-pro","options":[{"value":"gemini-pro","name":"Gemini Pro"}]}]}}\n'
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"usage_update","size":1048576}}}\n'
      ;;
  esac
done
`
		if err := os.WriteFile(agyPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		// Warm the temp shell fixture outside the 100ms budget so macOS first-exec scanning does not flake.
		if out, err := exec.CommandContext(t.Context(), agyPath, "--version").CombinedOutput(); err != nil {
			t.Fatalf("warm fixture: %v (%s)", err, out)
		}
		env := map[string]string{
			"HOME": home,
			"PATH": "/usr/bin:/bin",
		}

		// 1) Unset DiscoveryOptions.Timeout = 0 succeeds using the 300ms Antigravity default.
		unsetOpts := DiscoveryOptions{
			ConfiguredPaths: map[string]string{"antigravity": agyPath},
			Runtimes:        []string{"antigravity"},
			TempBase:        tempBase,
			Environment:     env,
			Timeout:         0,
		}
		discovered, err := Discover(t.Context(), unsetOpts)
		if err != nil {
			t.Fatal(err)
		}
		if len(discovered.Diagnostics) != 1 || discovered.Diagnostics[0].Status != "ready" || len(discovered.Diagnostics[0].Models) != 1 {
			t.Fatalf("Discover(Timeout=0) = %+v, want ready with 1 model using 300ms default", discovered.Diagnostics)
		}
		refreshedDefault, err := RefreshRuntimeAuthentication(t.Context(), discovered, unsetOpts)
		if err != nil {
			t.Fatal(err)
		}
		if len(refreshedDefault.Diagnostics) != 1 || refreshedDefault.Diagnostics[0].Status != "ready" {
			t.Fatalf("RefreshRuntimeAuthentication(Timeout=0) = %+v, want ready using 300ms default", refreshedDefault.Diagnostics)
		}

		// 2) Explicit DiscoveryOptions.Timeout = authProbeCap (100ms) strictly times out at 100ms (no promotion).
		explicitOpts := unsetOpts
		explicitOpts.Timeout = authProbeCap
		explicitDiscovered, err := Discover(t.Context(), explicitOpts)
		if err != nil {
			t.Fatal(err)
		}
		if len(explicitDiscovered.Diagnostics) != 1 ||
			explicitDiscovered.Diagnostics[0].Status != "error" ||
			!explicitDiscovered.Diagnostics[0].authProbeTimedOut ||
			explicitDiscovered.Diagnostics[0].authProbeFailureKind != runtimeProbeFailureTimeout {
			t.Fatalf("Discover(Timeout=authProbeCap) = %+v, want timeout error without promotion", explicitDiscovered.Diagnostics)
		}
		refreshedExplicit, err := RefreshRuntimeAuthentication(t.Context(), discovered, explicitOpts)
		if err != nil {
			t.Fatal(err)
		}
		if len(refreshedExplicit.Diagnostics) != 1 ||
			refreshedExplicit.Diagnostics[0].Status != "error" ||
			!refreshedExplicit.Diagnostics[0].authProbeTimedOut ||
			refreshedExplicit.Diagnostics[0].authProbeFailureKind != runtimeProbeFailureTimeout {
			t.Fatalf("RefreshRuntimeAuthentication(Timeout=authProbeCap) = %+v, want timeout error without promotion", refreshedExplicit.Diagnostics)
		}
	})

	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	prevAuthCap, prevAgyCap := authProbeCap, antigravityAuthProbeCap
	authProbeCap, antigravityAuthProbeCap = 120*time.Millisecond, 1000*time.Millisecond
	t.Cleanup(func() {
		authProbeCap, antigravityAuthProbeCap = prevAuthCap, prevAgyCap
	})

	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	slowEnv := testgorace.WithMap(map[string]string{
		"HOME":                         home,
		"PATH":                         filepath.Dir(executable),
		testAgyProtocolHelperEnv:       filepath.Join(root, "meta.json"),
		testAgyProtocolSessionDelayEnv: "200",
	})

	t.Run("default_timeout_succeeds_past_auth_cap", func(t *testing.T) {
		outcome := probeRuntime(t.Context(), "antigravity", executable, slowEnv, authProbeCap, probeOptions{tempBase: tempBase, defaultTimeout: true})
		if outcome.Status != "ready" || outcome.catalog == nil || len(outcome.catalog.Models) != 1 {
			t.Fatalf("probeRuntime(antigravity, defaultTimeout=true) = %+v, want ready with catalog", outcome)
		}
		if entries, err := os.ReadDir(tempBase); err != nil || len(entries) != 0 {
			t.Fatalf("tempBase leaked entries: entries=%v err=%v", entries, err)
		}
	})

	t.Run("explicit_auth_cap_timeout_is_not_promoted", func(t *testing.T) {
		logged := captureProbeLog(t)
		outcome := probeAntigravityAuthentication(t.Context(), executable, slowEnv, authProbeCap, probeOptions{tempBase: tempBase})
		if outcome.Status != "error" || !outcome.timedOut || outcome.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("explicit authProbeCap outcome = %+v, want error timedOut=true failureKind=timeout", outcome)
		}
		if !strings.Contains(logged.String(), "runner.runtime_auth.probe_failed") {
			t.Fatalf("expected probe_failed log, got: %s", logged.String())
		}
	})

	t.Run("canceled_probe_classified_as_inconclusive_cancel", func(t *testing.T) {
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()
		outcome := antigravityProbeOutcome(canceledCtx, time.Now(), native.AntigravityProbe{Stage: "session_new"}, context.Canceled, false)
		if outcome.Status != "error" || outcome.timedOut || outcome.failureKind != runtimeProbeFailureCanceled {
			t.Fatalf("canceled outcome = %+v, want error timedOut=false failureKind=canceled", outcome)
		}
		diag := RuntimeDiagnostic{Type: "antigravity", Status: outcome.Status, authProbeFailureKind: outcome.failureKind}
		if !isInconclusiveRuntimeProbeFailure(diag) {
			t.Fatalf("canceled antigravity diagnostic must be classified as inconclusive: %+v", diag)
		}
	})

	t.Run("genuine_auth_required_is_never_masked", func(t *testing.T) {
		unauthEnv := testgorace.WithMap(map[string]string{
			"HOME":                   home,
			"PATH":                   filepath.Dir(executable),
			testAgyProtocolHelperEnv: filepath.Join(root, "meta-unauth.json"),
			testAgyProtocolModeEnv:   "auth-required",
		})
		outcome := probeRuntime(t.Context(), "antigravity", executable, unauthEnv, 5*time.Second, probeOptions{tempBase: tempBase, defaultTimeout: true})
		if outcome.Status != "authentication_required" || outcome.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("unauth outcome = %+v, want authentication_required", outcome)
		}
	})
}

func TestAntigravityMonitorSlowSessionNewStaysReadyAndSignOutTransitionsImmediately(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	prevAuthCap, prevAgyCap := authProbeCap, antigravityAuthProbeCap
	authProbeCap, antigravityAuthProbeCap = 100*time.Millisecond, 1000*time.Millisecond
	t.Cleanup(func() {
		authProbeCap, antigravityAuthProbeCap = prevAuthCap, prevAgyCap
	})

	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	modeFile := filepath.Join(root, "mode")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(modeFile, []byte("ready"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := testgorace.WithMap(map[string]string{
		"HOME":                         home,
		"PATH":                         filepath.Dir(executable),
		testAgyProtocolHelperEnv:       filepath.Join(root, "meta.json"),
		testAgyProtocolModeFileEnv:     modeFile,
		testAgyProtocolSessionDelayEnv: "160",
	})
	opts := DiscoveryOptions{
		ConfiguredPaths: map[string]string{"antigravity": executable},
		Runtimes:        []string{"antigravity"},
		TempBase:        tempBase,
		Environment:     env,
		Timeout:         0,
	}
	initial, err := Discover(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" {
		t.Fatalf("initial Discover with slow session/new = %+v, want ready", initial.Diagnostics)
	}

	logged := captureProbeLog(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var (
		mu          sync.Mutex
		transitions []string
		ticks       int
	)
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             opts,
		RefreshInterval:       10 * time.Millisecond,
		FullRefreshEveryTicks: 100,
		RefreshAllowed: func() bool {
			mu.Lock()
			ticks++
			currentTick := ticks
			mu.Unlock()
			if currentTick == 3 {
				_ = os.WriteFile(modeFile, []byte("auth-required"), 0o600)
			}
			return true
		},
		OnChanged: func(next DiscoveryResult) error {
			mu.Lock()
			transitions = append(transitions, next.Diagnostics[0].Status)
			mu.Unlock()
			if next.Diagnostics[0].Status == "authentication_required" {
				cancel()
			}
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics exited with %v, want context.Canceled; logs:\n%s", err, logged.String())
	}
	mu.Lock()
	gotTransitions := append([]string(nil), transitions...)
	mu.Unlock()
	if len(gotTransitions) != 1 || gotTransitions[0] != "authentication_required" {
		t.Fatalf("transitions = %v, want single immediate [authentication_required]", gotTransitions)
	}
	if strings.Contains(logged.String(), "retained_ready=false") || strings.Contains(logged.String(), "stage=session_new") {
		t.Fatalf("unexpected slow-probe timeout or false drop in logs:\n%s", logged.String())
	}
}

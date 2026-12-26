package provider

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func warmCursorFixture(t *testing.T, executable string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		return
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var err error
	for range 12 {
		err = exec.CommandContext(ctx, executable, "--fixture-warmup").Run()
		if err == nil || !strings.Contains(err.Error(), "text file busy") {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("warm cursor fixture %s: %v", executable, err)
	}
}

func writeCursorDiscoveryFixture(t *testing.T, path, version, counter string, versionDelay time.Duration) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	counterScript := ""
	if counter != "" {
		counterScript = fmt.Sprintf("printf '1\\n' >> %q\n", counter)
	}
	versionAction := fmt.Sprintf("printf '%%s\\n' %q\nexit 0\n", version)
	if versionDelay > 0 {
		// Replace the shell process directly with /bin/sleep so killing the
		// probe PID closes stdout/stderr immediately with no child process
		// holding inherited pipes open past the per-probe deadline.
		versionAction = fmt.Sprintf("exec /bin/sleep %.3f\n", versionDelay.Seconds())
	}
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$1\" = \"--fixture-warmup\" ]; then exit 0; fi\nif [ \"$1\" = \"--version\" ]; then\n%s%sfi\nif [ \"$1\" != \"acp\" ]; then exit 2; fi\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *'\"method\":\"initialize\"'*) printf '%%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}' ;;\n    *'\"method\":\"session/new\"'*) printf '%%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"s1\",\"models\":{\"currentModelId\":\"m1\",\"availableModels\":[{\"modelId\":\"m1\",\"name\":\"Fixture\"}]}}}' ;;\n  esac\ndone\n", counterScript, versionAction)
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	warmCursorFixture(t, path)
}

func writeCursorSessionTimeoutFixture(t *testing.T, path, version string, sessionDelay time.Duration) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$1\" = \"--fixture-warmup\" ]; then exit 0; fi\nif [ \"$1\" = \"--version\" ]; then\nprintf '%%s\\n' %q\nexit 0\nfi\nif [ \"$1\" != \"acp\" ]; then exit 2; fi\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *'\"method\":\"initialize\"'*) printf '%%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}' ;;\n    *'\"method\":\"session/new\"'*) exec /bin/sleep %.3f ;;\n  esac\ndone\n", version, sessionDelay.Seconds())
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	warmCursorFixture(t, path)
}

func readProbeCount(t *testing.T, counter string) int {
	t.Helper()
	contents, err := os.ReadFile(counter)
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, line := range strings.Split(strings.TrimSpace(string(contents)), "\n") {
		if strings.TrimSpace(line) != "" {
			count++
		}
	}
	return count
}

func discoverCursorFixture(t *testing.T, environment map[string]string, options DiscoveryOptions) RuntimeDiagnostic {
	t.Helper()
	return discoverCursorFixtureWithContext(t, context.Background(), environment, options)
}

func discoverCursorFixtureWithContext(t *testing.T, ctx context.Context, environment map[string]string, options DiscoveryOptions) RuntimeDiagnostic {
	t.Helper()
	if home := environment["HOME"]; home != "" {
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	options.Environment = environment
	options.Runtimes = []string{"cursor"}
	if options.Timeout == 0 {
		options.Timeout = 3 * time.Second
	}
	result, err := Discover(ctx, options)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Diagnostics) != 1 {
		t.Fatalf("diagnostics = %+v", result.Diagnostics)
	}
	return result.Diagnostics[0]
}

func TestCursorDiscoverySkipsForeignShimsAndFindsLaterCLI(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	grokDir, realDir := filepath.Join(root, "early"), filepath.Join(root, "late")
	grokTarget := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
	grokCounter := filepath.Join(root, "grok-probes")
	writeCursorDiscoveryFixture(t, grokTarget, "grok 2.0.25 (public 1.0.116) [unified]", grokCounter, 0)
	if err := os.MkdirAll(grokDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"agent", "cursor-agent"} {
		if err := os.Symlink(grokTarget, filepath.Join(grokDir, name)); err != nil {
			t.Fatal(err)
		}
	}
	realCursor := filepath.Join(realDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, realCursor, "2026.12.02-5c6ebdc", "", 0)
	canonicalRealCursor, err := filepath.EvalSymlinks(realCursor)
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := discoverCursorFixture(t, map[string]string{"PATH": grokDir + string(os.PathListSeparator) + realDir, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true})
	if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalRealCursor || diagnostic.Version != "2026.12.02-5c6ebdc" {
		t.Fatalf("Cursor coexistence diagnostic = %+v error=%+v", diagnostic, diagnostic.Error)
	}
	if _, err := os.Stat(grokCounter); !os.IsNotExist(err) {
		t.Fatalf("foreign Grok shim should be skipped before spawning --version, counter stat err = %v", err)
	}
}

func TestCursorDiscoveryGrokOnlyReportsNotInstalled(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	localBin, grokBin := filepath.Join(root, ".local", "bin"), filepath.Join(root, ".grok", "bin")
	target := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
	grokCounter := filepath.Join(root, "grok-probes")
	writeCursorDiscoveryFixture(t, target, "grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]", grokCounter, 0)
	for _, pair := range [][2]string{{localBin, "agent"}, {localBin, "cursor-agent"}, {grokBin, "agent"}} {
		if err := os.MkdirAll(pair[0], 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(pair[0], pair[1])); err != nil {
			t.Fatal(err)
		}
	}
	diagnostic := discoverCursorFixture(t, map[string]string{"PATH": localBin + string(os.PathListSeparator) + grokBin, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true})
	if diagnostic.Status != "not_installed" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_NOT_INSTALLED" {
		t.Fatalf("Grok-only Cursor diagnostic = %+v", diagnostic)
	}
	if strings.Contains(diagnostic.Error.Message, "grok") || strings.Contains(diagnostic.Error.Message, "below minimum") {
		t.Fatalf("Grok-only diagnostic leaked an incompatibility message = %+v", diagnostic)
	}
	if _, err := os.Stat(grokCounter); !os.IsNotExist(err) {
		t.Fatalf("Grok-only host should not spawn foreign shim, counter stat err = %v", err)
	}
}

func TestCursorMonitorChangedInstallationsSteadyStateAndLaterInstall(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	t.Run("Grok-only PATH stays idle until real Cursor appears", func(t *testing.T) {
		root := t.TempDir()
		localBin := filepath.Join(root, ".local", "bin")
		lateBin := filepath.Join(root, "late")
		homeDir := filepath.Join(root, "home")
		target := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
		grokCounter := filepath.Join(root, "grok-probes")
		writeCursorDiscoveryFixture(t, target, "grok 2.0.25 (public 1.0.116) [unified]", grokCounter, 0)
		for _, dir := range []string{localBin, lateBin, homeDir} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		for _, name := range []string{"agent", "cursor-agent"} {
			if err := os.Symlink(target, filepath.Join(localBin, name)); err != nil {
				t.Fatal(err)
			}
		}
		env := map[string]string{
			"PATH": localBin + string(os.PathListSeparator) + lateBin,
			"HOME": homeDir,
		}
		options := DiscoveryOptions{Environment: env, Runtimes: []string{"cursor"}, SkipModelCatalog: true, Timeout: 3 * time.Second}
		initial := discoverCursorFixture(t, env, options)
		if initial.Status != "not_installed" {
			t.Fatalf("initial status = %+v, want not_installed", initial)
		}
		for tick := 0; tick < 3; tick++ {
			if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{initial}, options, nil); len(changed) != 0 {
				t.Fatalf("tick %d: changedInstallations = %v, want empty on unchanged Grok-only PATH", tick, changed)
			}
		}
		if _, err := os.Stat(grokCounter); !os.IsNotExist(err) {
			t.Fatalf("foreign Grok shim was executed during steady-state monitor checks, stat err = %v", err)
		}

		// Installing a real Cursor binary later must trigger immediate rediscovery.
		realCursor := filepath.Join(lateBin, "cursor-agent")
		writeCursorDiscoveryFixture(t, realCursor, "2026.12.02-5c6ebdc", "", 0)
		if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{initial}, options, nil); !reflect.DeepEqual(changed, []string{"cursor"}) {
			t.Fatalf("changedInstallations after real Cursor install = %v, want [cursor]", changed)
		}
		rediscovered := discoverCursorFixture(t, env, options)
		if rediscovered.Status != "ready" {
			t.Fatalf("rediscovered status = %+v, want ready", rediscovered)
		}
	})

	t.Run("skipped non-Cursor candidatePaths prevent repeated rediscovery", func(t *testing.T) {
		root := t.TempDir()
		earlyBin := filepath.Join(root, "early")
		lateBin := filepath.Join(root, "late")
		homeDir := filepath.Join(root, "home")
		for _, dir := range []string{earlyBin, lateBin, homeDir} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		foreignCounter := filepath.Join(root, "foreign-probes")
		// Path does not match foreign heuristics, so discovery probes --version once and skips it.
		writeCursorDiscoveryFixture(t, filepath.Join(earlyBin, "cursor-agent"), "other-tool 1.0.0", foreignCounter, 0)
		env := map[string]string{
			"PATH": earlyBin + string(os.PathListSeparator) + lateBin,
			"HOME": homeDir,
		}
		options := DiscoveryOptions{Environment: env, Runtimes: []string{"cursor"}, SkipModelCatalog: true, Timeout: 3 * time.Second}
		initial := discoverCursorFixture(t, env, options)
		if initial.Status != "not_installed" {
			t.Fatalf("initial status = %+v, want not_installed", initial)
		}
		if len(initial.candidatePaths) != 1 {
			t.Fatalf("initial.candidatePaths = %v, want 1 skipped candidate recorded", initial.candidatePaths)
		}
		for tick := 0; tick < 3; tick++ {
			if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{initial}, options, nil); len(changed) != 0 {
				t.Fatalf("tick %d: changedInstallations = %v, want empty on unchanged skipped candidate", tick, changed)
			}
		}
		if got := readProbeCount(t, foreignCounter); got != 1 {
			t.Fatalf("probe count after steady-state ticks = %d, want 1", got)
		}

		// Adding a real Cursor binary later changes the candidate set and triggers rediscovery.
		writeCursorDiscoveryFixture(t, filepath.Join(lateBin, "cursor-agent"), "2026.12.02-5c6ebdc", "", 0)
		if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{initial}, options, nil); !reflect.DeepEqual(changed, []string{"cursor"}) {
			t.Fatalf("changedInstallations after adding real Cursor = %v, want [cursor]", changed)
		}
	})
}

func TestCursorDiscoveryDeduplicatesResolvedShimTargets(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	first, second := filepath.Join(root, "first"), filepath.Join(root, "second")
	target, counter := filepath.Join(root, "cursor-agent-real"), filepath.Join(root, "version-probes")
	writeCursorDiscoveryFixture(t, target, "2026.12.02-5c6ebdc", counter, 0)
	for _, dir := range []string{first, second} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, entry := range []string{filepath.Join(first, "agent"), filepath.Join(first, "cursor-agent"), filepath.Join(second, "agent")} {
		if err := os.Symlink(target, entry); err != nil {
			t.Fatal(err)
		}
	}
	diagnostic := discoverCursorFixture(t, map[string]string{"PATH": first + string(os.PathListSeparator) + second, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true})
	if diagnostic.Status != "ready" {
		t.Fatalf("deduplicated Cursor diagnostic = %+v error=%+v", diagnostic, diagnostic.Error)
	}
	if got := readProbeCount(t, counter); got != 1 {
		t.Fatalf("version probe count = %d, want 1", got)
	}
}

func TestCursorDiscoveryPreservesGenuineOutdatedCLI(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	cursor := filepath.Join(root, "cursor-agent")
	writeCursorDiscoveryFixture(t, cursor, "2024.12.01-abcdef1", "", 0)
	diagnostic := discoverCursorFixture(t, map[string]string{"PATH": root, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true})
	if diagnostic.Status != "incompatible" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_INCOMPATIBLE" || !strings.Contains(diagnostic.Error.Message, "below minimum") {
		t.Fatalf("outdated Cursor diagnostic = %+v error=%+v", diagnostic, diagnostic.Error)
	}
}

func TestCursorDiscoveryExplicitForeignOverrideFailsClosed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	t.Run("foreign path fails closed without spawning", func(t *testing.T) {
		root := t.TempDir()
		target := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
		counter := filepath.Join(root, "override-probes")
		writeCursorDiscoveryFixture(t, target, "grok 2.0.25 (public 1.0.116) [unified]", counter, 0)
		override := filepath.Join(root, "cursor-agent")
		if err := os.Symlink(target, override); err != nil {
			t.Fatal(err)
		}
		pathCursorDir := filepath.Join(root, "path-cursor")
		pathCursor := filepath.Join(pathCursorDir, "cursor-agent")
		writeCursorDiscoveryFixture(t, pathCursor, "2026.12.02-5c6ebdc", "", 0)
		diagnostic := discoverCursorFixture(t, map[string]string{"PATH": pathCursorDir, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{ConfiguredPaths: map[string]string{"cursor": override}, SkipModelCatalog: true})
		if diagnostic.Status != "incompatible" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_INCOMPATIBLE" {
			t.Fatalf("explicit Grok override diagnostic = %+v", diagnostic)
		}
		if strings.Contains(diagnostic.Error.Message, "below minimum") || !strings.Contains(diagnostic.Error.Message, "not a supported Cursor CLI") {
			t.Fatalf("explicit Grok override message = %q", diagnostic.Error.Message)
		}
		if _, err := os.Stat(counter); !os.IsNotExist(err) {
			t.Fatalf("foreign explicit override should fail closed before spawning, stat err = %v", err)
		}
	})

	t.Run("non-foreign path with foreign version banner fails closed", func(t *testing.T) {
		root := t.TempDir()
		override := filepath.Join(root, "custom", "cursor-agent")
		writeCursorDiscoveryFixture(t, override, "grok 2.0.25 (public 1.0.116) [unified]", "", 0)
		pathCursorDir := filepath.Join(root, "path-cursor")
		writeCursorDiscoveryFixture(t, filepath.Join(pathCursorDir, "cursor-agent"), "2026.12.02-5c6ebdc", "", 0)
		diagnostic := discoverCursorFixture(t, map[string]string{"PATH": pathCursorDir, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{ConfiguredPaths: map[string]string{"cursor": override}, SkipModelCatalog: true})
		if diagnostic.Status != "incompatible" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_INCOMPATIBLE" || !strings.Contains(diagnostic.Error.Message, "not a supported Cursor CLI") {
			t.Fatalf("explicit non-foreign-path Grok banner diagnostic = %+v", diagnostic)
		}
	})
}

func TestCursorExplicitConfiguredTimeoutAndCancelNotIncompatible(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	homeDir := filepath.Join(root, "home")
	slowCursor := filepath.Join(binDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, slowCursor, "2026.12.02-5c6ebdc", "", 1500*time.Millisecond)

	t.Run("Discover reports diagnostic failure on version timeout", func(t *testing.T) {
		t.Parallel()
		diagnostic := discoverCursorFixture(t, map[string]string{"PATH": binDir, "HOME": homeDir}, DiscoveryOptions{
			ConfiguredPaths:  map[string]string{"cursor": slowCursor},
			SkipModelCatalog: true,
			Timeout:          150 * time.Millisecond,
		})
		if diagnostic.Status != "error" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_DIAGNOSTIC_FAILED" {
			t.Fatalf("configured Cursor timeout diagnostic = %+v error=%+v, want error/RUNTIME_DIAGNOSTIC_FAILED", diagnostic, diagnostic.Error)
		}
		if strings.Contains(diagnostic.Error.Message, "not a supported Cursor CLI") {
			t.Fatalf("configured Cursor timeout misclassified as unsupported binary: %q", diagnostic.Error.Message)
		}
	})

	t.Run("ResolveExecutable propagates timeout instead of unsupported binary", func(t *testing.T) {
		t.Parallel()
		_, err := ResolveExecutable(context.Background(), "cursor", DiscoveryOptions{
			ConfiguredPaths: map[string]string{"cursor": slowCursor},
			Environment:     map[string]string{"PATH": binDir, "HOME": homeDir},
			Timeout:         150 * time.Millisecond,
		})
		if err == nil {
			t.Fatal("ResolveExecutable succeeded on timed-out configured Cursor, want timeout error")
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ResolveExecutable err = %v, want DeadlineExceeded", err)
		}
		if strings.Contains(err.Error(), "not a supported Cursor CLI") {
			t.Fatalf("ResolveExecutable timeout misclassified: %v", err)
		}
	})

	t.Run("Discover reports diagnostic failure on caller context cancellation", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			time.Sleep(60 * time.Millisecond)
			cancel()
		}()
		diagnostic := discoverCursorFixtureWithContext(t, ctx, map[string]string{"PATH": binDir, "HOME": homeDir}, DiscoveryOptions{
			ConfiguredPaths:  map[string]string{"cursor": slowCursor},
			SkipModelCatalog: true,
			Timeout:          2 * time.Second,
		})
		if diagnostic.Status != "error" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_DIAGNOSTIC_FAILED" {
			t.Fatalf("configured Cursor cancel diagnostic = %+v error=%+v, want error/RUNTIME_DIAGNOSTIC_FAILED", diagnostic, diagnostic.Error)
		}
		if strings.Contains(diagnostic.Error.Message, "not a supported Cursor CLI") {
			t.Fatalf("configured Cursor cancel misclassified as unsupported binary: %q", diagnostic.Error.Message)
		}
	})

	t.Run("ResolveExecutable propagates cancellation instead of unsupported binary", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			time.Sleep(60 * time.Millisecond)
			cancel()
		}()
		_, err := ResolveExecutable(ctx, "cursor", DiscoveryOptions{
			ConfiguredPaths: map[string]string{"cursor": slowCursor},
			Environment:     map[string]string{"PATH": binDir, "HOME": homeDir},
			Timeout:         2 * time.Second,
		})
		if err == nil {
			t.Fatal("ResolveExecutable succeeded on canceled context, want Canceled error")
		}
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("ResolveExecutable err = %v, want Canceled", err)
		}
		if strings.Contains(err.Error(), "not a supported Cursor CLI") {
			t.Fatalf("ResolveExecutable cancel misclassified: %v", err)
		}
	})
}

func TestCursorDiscoveryRetainsTimeoutAfterProtocolVerified(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	earlyDir, lateDir := filepath.Join(root, "early"), filepath.Join(root, "late")
	firstCursor := filepath.Join(earlyDir, "cursor-agent")
	secondCursor := filepath.Join(lateDir, "cursor-agent")
	writeCursorSessionTimeoutFixture(t, firstCursor, "2026.12.02-5c6ebdc", 1500*time.Millisecond)
	writeCursorDiscoveryFixture(t, secondCursor, "2026.12.02-5c6ebdc", "", 0)
	canonicalFirst, err := filepath.EvalSymlinks(firstCursor)
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := discoverCursorFixture(t, map[string]string{
		"PATH": earlyDir + string(os.PathListSeparator) + lateDir,
		"HOME": filepath.Join(root, "home"),
	}, DiscoveryOptions{SkipModelCatalog: true, Timeout: 250 * time.Millisecond})
	if diagnostic.Status != "error" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_DIAGNOSTIC_FAILED" {
		t.Fatalf("protocol-verified timeout diagnostic = %+v error=%+v, want error/RUNTIME_DIAGNOSTIC_FAILED", diagnostic, diagnostic.Error)
	}
	if diagnostic.ExecutablePath != canonicalFirst {
		t.Fatalf("diagnostic fell through to %q, want retained protocol-verified %q", diagnostic.ExecutablePath, canonicalFirst)
	}
	if !diagnostic.authProbeTimedOut {
		t.Fatalf("expected authProbeTimedOut=true for retained protocol-verified timeout, got %+v", diagnostic)
	}
}

func TestCursorResolveExecutableSkipsForeignCandidates(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	grokDir, realDir := filepath.Join(root, "early"), filepath.Join(root, "late")
	grokTarget := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
	writeCursorDiscoveryFixture(t, grokTarget, "grok 2.0.25 (public 1.0.116) [unified]", "", 0)
	if err := os.MkdirAll(grokDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(grokTarget, filepath.Join(grokDir, "cursor-agent")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	realCursor := filepath.Join(realDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, realCursor, "2026.12.02-5c6ebdc", "", 0)
	options := DiscoveryOptions{
		Environment: map[string]string{"PATH": grokDir + string(os.PathListSeparator) + realDir, "HOME": filepath.Join(root, "home")},
		Timeout:     3 * time.Second,
	}
	resolved, err := ResolveExecutable(context.Background(), "cursor", options)
	if err != nil || resolved != realCursor {
		t.Fatalf("ResolveExecutable cursor = %q, err=%v, want %q", resolved, err, realCursor)
	}

	options.Environment["PATH"] = grokDir
	if resolved, err := ResolveExecutable(context.Background(), "cursor", options); err == nil || resolved != "" {
		t.Fatalf("ResolveExecutable Grok-only = %q, err=%v, want not found", resolved, err)
	}
}

func TestCursorResolveExecutableSkipsOutdatedForValidCandidate(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	oldDir, validDir := filepath.Join(root, "old"), filepath.Join(root, "valid")
	oldCursor := filepath.Join(oldDir, "cursor-agent")
	validCursor := filepath.Join(validDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, oldCursor, "2024.12.01-abcdef1", "", 0)
	writeCursorDiscoveryFixture(t, validCursor, "2026.12.02-5c6ebdc", "", 0)

	resolved, err := ResolveExecutable(context.Background(), "cursor", DiscoveryOptions{
		Environment: map[string]string{"PATH": oldDir + string(os.PathListSeparator) + validDir, "HOME": filepath.Join(root, "home")},
		Timeout:     3 * time.Second,
	})
	if err != nil || resolved != validCursor {
		t.Fatalf("ResolveExecutable outdated+valid = %q, err=%v, want %q", resolved, err, validCursor)
	}
}

func TestCursorDiscoveryRejectsUnrelatedAgentSymlinkAndNonZeroFallback(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	t.Run("unrelated symlink named agent is never executed", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		otherTarget := filepath.Join(root, "opt", "other", "bin", "other-agent")
		counter := filepath.Join(root, "other-agent-probes")
		writeCursorDiscoveryFixture(t, otherTarget, "2026.12.02-5c6ebdc", counter, 0)
		if err := os.MkdirAll(binDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(otherTarget, filepath.Join(binDir, "agent")); err != nil {
			t.Fatal(err)
		}
		diagnostic := discoverCursorFixture(t, map[string]string{"PATH": binDir, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true})
		if diagnostic.Status != "not_installed" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_NOT_INSTALLED" {
			t.Fatalf("unrelated agent symlink diagnostic = %+v, want not_installed", diagnostic)
		}
		if _, err := os.Stat(counter); !os.IsNotExist(err) {
			t.Fatalf("unrelated agent symlink must never be executed, counter stat err = %v", err)
		}
	})

	t.Run("fallback agent exiting non-zero does not poison discovery", func(t *testing.T) {
		root := t.TempDir()
		cursorDir := filepath.Join(root, ".cursor", "bin")
		realDir := filepath.Join(root, "real")
		if err := os.MkdirAll(cursorDir, 0o700); err != nil {
			t.Fatal(err)
		}
		failingAgent := filepath.Join(cursorDir, "agent")
		if err := os.WriteFile(failingAgent, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		// Without a real Cursor CLI, failing fallback `agent` reports not_installed (not error).
		diagnostic := discoverCursorFixture(t, map[string]string{"PATH": cursorDir, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true})
		if diagnostic.Status != "not_installed" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_NOT_INSTALLED" {
			t.Fatalf("failing fallback agent diagnostic = %+v, want not_installed", diagnostic)
		}

		// With a real Cursor CLI later in PATH, discovery finds it cleanly.
		realCursor := filepath.Join(realDir, "cursor-agent")
		writeCursorDiscoveryFixture(t, realCursor, "2026.12.02-5c6ebdc", "", 0)
		canonicalReal, err := filepath.EvalSymlinks(realCursor)
		if err != nil {
			t.Fatal(err)
		}
		diagnostic = discoverCursorFixture(t, map[string]string{"PATH": cursorDir + string(os.PathListSeparator) + realDir, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true})
		if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalReal {
			t.Fatalf("failing fallback agent + later real Cursor = %+v, want ready %q", diagnostic, canonicalReal)
		}
	})
}

func TestCursorDiscoveryManagedPromotionNotBlockedByForeignShim(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	earlyDir := filepath.Join(root, "early")
	pathDir := filepath.Join(root, "path")
	managedDir := filepath.Join(root, "managed")
	grokTarget := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
	grokCounter := filepath.Join(root, "grok-probes")
	// Even a slow/hanging foreign shim must be skipped before spawning.
	writeCursorDiscoveryFixture(t, grokTarget, "grok 2.0.25 (public 1.0.116) [unified]", grokCounter, 2*time.Second)
	if err := os.MkdirAll(earlyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(grokTarget, filepath.Join(earlyDir, "cursor-agent")); err != nil {
		t.Fatal(err)
	}
	olderPathCursor := filepath.Join(pathDir, "cursor-agent")
	newerManagedCursor := filepath.Join(managedDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, olderPathCursor, "2026.01.01-1111111", "", 0)
	writeCursorDiscoveryFixture(t, newerManagedCursor, "2026.12.02-5c6ebdc", "", 0)
	canonicalManaged, err := filepath.EvalSymlinks(newerManagedCursor)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"PATH": earlyDir + string(os.PathListSeparator) + pathDir,
		"HOME": filepath.Join(root, "home"),
	}
	options := DiscoveryOptions{
		ManagedPaths:     map[string]string{"cursor": newerManagedCursor},
		Environment:      env,
		SkipModelCatalog: true,
		Timeout:          time.Second,
	}
	diagnostic := discoverCursorFixture(t, env, options)
	if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalManaged || diagnostic.Version != "2026.12.02-5c6ebdc" {
		t.Fatalf("managed promotion diagnostic = %+v error=%+v, want managed %q", diagnostic, diagnostic.Error, canonicalManaged)
	}
	resolved, err := ResolveExecutable(context.Background(), "cursor", options)
	if err != nil || resolved != newerManagedCursor {
		t.Fatalf("ResolveExecutable managed promotion = %q, err=%v, want %q", resolved, err, newerManagedCursor)
	}
	if _, err := os.Stat(grokCounter); !os.IsNotExist(err) {
		t.Fatalf("foreign shim should never be spawned during managed promotion, stat err = %v", err)
	}
}

func TestCursorDiscoveryFallbackAgentTimeoutDoesNotRetryTwice(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	cursorDir := filepath.Join(root, ".cursor", "bin")
	realDir := filepath.Join(root, "real")
	counter := filepath.Join(root, "hanging-agent-probes")
	writeCursorDiscoveryFixture(t, filepath.Join(cursorDir, "agent"), "2026.12.02-5c6ebdc", counter, 1500*time.Millisecond)
	realCursor := filepath.Join(realDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, realCursor, "2026.12.02-5c6ebdc", "", 0)
	canonicalReal, err := filepath.EvalSymlinks(realCursor)
	if err != nil {
		t.Fatal(err)
	}
	// Put cursorDir alone first so cursor-agent in realDir is still found via fallback order.
	diagnostic := discoverCursorFixture(t, map[string]string{
		"PATH": cursorDir,
		"HOME": filepath.Join(root, "home"),
	}, DiscoveryOptions{
		ManagedPaths:     map[string]string{"cursor": realCursor},
		SkipModelCatalog: true,
		Timeout:          200 * time.Millisecond,
	})
	if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalReal {
		t.Fatalf("fallback after hanging agent diagnostic = %+v error=%+v, want ready %q", diagnostic, diagnostic.Error, canonicalReal)
	}
	if got := readProbeCount(t, counter); got != 1 {
		t.Fatalf("hanging fallback agent probe count = %d, want 1 (no retry)", got)
	}
}

func TestCursorDiscoverySkipsBrokenNonExecutableAndTimeoutCandidates(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	brokenDir, badDir, realDir := filepath.Join(root, "broken"), filepath.Join(root, "bad"), filepath.Join(root, "real")
	for _, dir := range []string{brokenDir, badDir, realDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"cursor-agent", "agent"} {
		if err := os.Symlink(filepath.Join(root, "missing"), filepath.Join(brokenDir, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(badDir, "agent"), []byte("not executable\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeCursorDiscoveryFixture(t, filepath.Join(badDir, "cursor-agent"), "2026.12.02-5c6ebdc", "", 1500*time.Millisecond)
	realCursor := filepath.Join(realDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, realCursor, "2026.12.02-5c6ebdc", "", 0)
	canonicalRealCursor, err := filepath.EvalSymlinks(realCursor)
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := discoverCursorFixture(t, map[string]string{
		"PATH": strings.Join([]string{brokenDir, badDir, realDir}, string(os.PathListSeparator)),
		"HOME": filepath.Join(root, "home"),
	}, DiscoveryOptions{SkipModelCatalog: true, Timeout: 400 * time.Millisecond})
	if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalRealCursor {
		t.Fatalf("fallback after timeout diagnostic = %+v error=%+v", diagnostic, diagnostic.Error)
	}
}

func TestCursorWindowsGenericAgentNameGuard(t *testing.T) {
	nameCases := []struct {
		entry string
		want  bool
	}{
		{entry: "/usr/local/bin/agent", want: true},
		{entry: `C:\Users\alice\bin\agent.exe`, want: true},
		{entry: `C:\Users\alice\bin\AGENT.CMD`, want: true},
		{entry: `C:\Tools\agent.bat`, want: true},
		{entry: `C:\Tools\agent.ps1`, want: true},
		{entry: `C:\Tools\agent.com`, want: true},
		{entry: `C:\Users\alice\bin\cursor-agent.exe`, want: false},
		{entry: "/usr/local/bin/cursor-agent", want: false},
	}
	for _, tc := range nameCases {
		if got := isGenericCursorAgentName(tc.entry); got != tc.want {
			t.Fatalf("isGenericCursorAgentName(%q) = %t, want %t", tc.entry, got, tc.want)
		}
	}

	// SEC-L04: Windows generic agent.* binaries outside Cursor directories must be rejected.
	for _, entry := range []string{
		`C:\Users\alice\bin\agent.exe`,
		`C:\Users\alice\bin\AGENT.CMD`,
		`C:\Tools\agent.bat`,
		`C:\Tools\agent.ps1`,
		`C:\Tools\agent.com`,
	} {
		if cursorAgentEntryEligible(entry, entry) {
			t.Fatalf("cursorAgentEntryEligible(%q) = true, want false", entry)
		}
		if cursorExecutableIdentity(executableCandidate{entry: entry, canonical: entry}, "2026.12.02-5c6ebdc") {
			t.Fatalf("cursorExecutableIdentity(%q) = true, want false", entry)
		}
	}

	// Cursor-located Windows agent entries remain eligible and accepted.
	for _, entry := range []string{
		`C:\Users\alice\.cursor\bin\agent.cmd`,
		`C:\Users\alice\AppData\Local\cursor-agent\agent.exe`,
	} {
		if !cursorAgentEntryEligible(entry, entry) {
			t.Fatalf("cursorAgentEntryEligible(%q) = false, want true", entry)
		}
		if !cursorExecutableIdentity(executableCandidate{entry: entry, canonical: entry}, "2026.12.02-5c6ebdc") {
			t.Fatalf("cursorExecutableIdentity(%q) = false, want true", entry)
		}
	}
}

func TestCursorForeignPathDetectionAvoidsGrokHomeFalsePositives(t *testing.T) {
	cases := []struct {
		path string
		want bool
	}{
		{path: "/Users/grok/.cursor/bin/cursor-agent", want: false},
		{path: "/home/grok/.cursor/bin/cursor-agent", want: false},
		{path: "/home/grok/.local/bin/cursor-agent", want: false},
		{path: `C:\Users\grok\.cursor\bin\cursor-agent.exe`, want: false},
		{path: "/Users/grok/.grok/downloads/agent-host-2.0.25", want: true},
		{path: "/Users/alice/.grok/bin/cursor-agent", want: true},
		{path: "/opt/grok-cli/bin/agent", want: true},
		{path: "/usr/local/bin/grok", want: true},
		{path: "/usr/local/bin/agent-host", want: true},
		{path: `C:\Users\alice\.grok\downloads\agent-host.exe`, want: true},
	}
	for _, tc := range cases {
		if got := cursorExecutablePathLooksForeign(tc.path); got != tc.want {
			t.Fatalf("cursorExecutablePathLooksForeign(%q) = %t, want %t", tc.path, got, tc.want)
		}
	}
}

func TestCursorDiscoveryIdentityAcceptsSupportedVersionForms(t *testing.T) {
	cases := []struct {
		name, entry, canonical, version string
		want                            bool
	}{
		{name: "calendar", entry: "/opt/Cursor/cursor-agent", canonical: "/opt/Cursor/cursor-agent", version: "2025.0.0-abcdef1", want: true},
		{name: "build-metadata", entry: "/opt/Cursor/cursor-agent", canonical: "/opt/Cursor/cursor-agent", version: "2026.12.02+abc", want: true},
		{name: "prerelease-and-build", entry: "/opt/Cursor/cursor-agent", canonical: "/opt/Cursor/cursor-agent", version: "2026.12.02-rc.1+abc", want: true},
		{name: "prefixed", entry: "/opt/cursor-agent", canonical: "/opt/cursor-agent", version: "cursor-agent 0.9.0", want: true},
		{name: "old-calendar", entry: "/opt/Cursor/cursor-agent", canonical: "/opt/Cursor/cursor-agent", version: "2024.11.0-abc1234", want: true},
		{name: "grok-home-user", entry: "/Users/grok/.cursor/bin/cursor-agent", canonical: "/Users/grok/.cursor/bin/cursor-agent", version: "2026.12.02-5c6ebdc", want: true},
		{name: "grok-entry-rejected", entry: "/Users/alice/.grok/bin/cursor-agent", canonical: "/opt/custom/bin/tool", version: "2026.12.02-5c6ebdc", want: false},
		{name: "grok-banner", entry: "/tmp/agent", canonical: "/tmp/agent", version: "grok 2.0.25 [unified]", want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := cursorExecutableIdentity(executableCandidate{entry: tc.entry, canonical: tc.canonical}, tc.version)
			if got != tc.want {
				t.Fatalf("cursorExecutableIdentity(%q, %q, %q) = %t, want %t", tc.entry, tc.canonical, tc.version, got, tc.want)
			}
		})
	}
}

func TestCursorUsernameDoesNotQualifyGenericAgent(t *testing.T) {
	// Unit checks: OS user-home directory named "cursor", "cursor-agent", or
	// "cursor-cli" must never qualify generic agent.
	rejected := []struct {
		entry, canonical string
	}{
		{entry: "/Users/cursor/.local/bin/agent", canonical: "/opt/homebrew/bin/other-agent"},
		{entry: "/Users/cursor-agent/.local/bin/agent", canonical: "/opt/homebrew/bin/other-agent"},
		{entry: "/Users/cursor-cli/.local/bin/agent", canonical: "/opt/homebrew/bin/other-agent"},
		{entry: "/home/cursor/.local/bin/agent", canonical: "/usr/local/bin/other-agent"},
		{entry: "/home/cursor-agent/.local/bin/agent", canonical: "/usr/local/bin/other-agent"},
		{entry: "/home/cursor-cli/.local/bin/agent", canonical: "/usr/local/bin/other-agent"},
		{entry: `C:\Users\cursor\bin\agent.exe`, canonical: `C:\Users\cursor\bin\agent.exe`},
		{entry: `C:\Users\cursor\bin\agent.cmd`, canonical: `C:\Users\cursor\bin\agent.cmd`},
		{entry: `C:\Users\cursor-agent\bin\agent.exe`, canonical: `C:\Users\cursor-agent\bin\agent.exe`},
		{entry: `C:\Users\cursor-cli\bin\agent.exe`, canonical: `C:\Users\cursor-cli\bin\agent.exe`},
	}
	for _, tc := range rejected {
		if cursorAgentEntryEligible(tc.entry, tc.canonical) {
			t.Fatalf("cursorAgentEntryEligible(%q, %q) = true, want false", tc.entry, tc.canonical)
		}
		if cursorExecutableIdentity(executableCandidate{entry: tc.entry, canonical: tc.canonical}, "2026.12.02-5c6ebdc") {
			t.Fatalf("cursorExecutableIdentity(%q, %q) = true, want false", tc.entry, tc.canonical)
		}
	}

	// Genuine Cursor install layouts remain eligible even inside user homes
	// named "cursor", "cursor-agent", "cursor-cli", "users", or "home".
	accepted := []struct {
		entry, canonical string
	}{
		{entry: "/Users/cursor/.cursor/bin/agent", canonical: "/Users/cursor/.cursor/bin/agent"},
		{entry: "/Users/cursor-agent/.cursor/bin/agent", canonical: "/Users/cursor-agent/.cursor/bin/agent"},
		{entry: "/Users/cursor-cli/.cursor/bin/agent", canonical: "/Users/cursor-cli/.cursor/bin/agent"},
		{entry: "/Users/users/.cursor/bin/agent", canonical: "/Users/users/.cursor/bin/agent"},
		{entry: "/home/home/.cursor/bin/agent", canonical: "/home/home/.cursor/bin/agent"},
		{entry: "/Users/home/.cursor/bin/agent", canonical: "/Users/home/.cursor/bin/agent"},
		{entry: "/home/users/.cursor/bin/agent", canonical: "/home/users/.cursor/bin/agent"},
		{entry: "/Users/users/cursor/bin/agent", canonical: "/Users/users/cursor/bin/agent"},
		{entry: "/home/home/cursor/bin/agent", canonical: "/home/home/cursor/bin/agent"},
		{entry: "/Users/cursor/Applications/Cursor.app/Contents/Resources/app/bin/agent", canonical: "/Users/cursor/Applications/Cursor.app/Contents/Resources/app/bin/agent"},
		{entry: "/Applications/Cursor.app/Contents/Resources/app/bin/agent", canonical: "/Applications/Cursor.app/Contents/Resources/app/bin/agent"},
		{entry: "/Users/cursor/.local/share/cursor-agent/versions/2026.12.02/agent", canonical: "/Users/cursor/.local/share/cursor-agent/versions/2026.12.02/agent"},
		{entry: "/Users/cursor/Library/Application Support/Cursor/bin/agent", canonical: "/Users/cursor/Library/Application Support/Cursor/bin/agent"},
		{entry: `C:\Users\cursor\AppData\Local\Programs\cursor\resources\app\bin\agent.cmd`, canonical: `C:\Users\cursor\AppData\Local\Programs\cursor\resources\app\bin\agent.cmd`},
		{entry: `C:\Users\cursor\AppData\Local\cursor-agent\agent.exe`, canonical: `C:\Users\cursor\AppData\Local\cursor-agent\agent.exe`},
		{entry: `C:\Users\cursor-agent\.cursor\bin\agent.exe`, canonical: `C:\Users\cursor-agent\.cursor\bin\agent.exe`},
		{entry: "/Users/cursor/.local/bin/agent", canonical: "/Users/cursor/.local/share/cursor-agent/versions/2026.12.02/cursor-agent"},
	}
	for _, tc := range accepted {
		if !cursorAgentEntryEligible(tc.entry, tc.canonical) {
			t.Fatalf("cursorAgentEntryEligible(%q, %q) = false, want true", tc.entry, tc.canonical)
		}
		if !cursorExecutableIdentity(executableCandidate{entry: tc.entry, canonical: tc.canonical}, "2026.12.02-5c6ebdc") {
			t.Fatalf("cursorExecutableIdentity(%q, %q) = false, want true", tc.entry, tc.canonical)
		}
	}

	// Real-subprocess checks: /Users/<cursor|cursor-agent|cursor-cli>/.local/bin/agent
	// symlinked to an unrelated binary must be excluded before probing (probe count = 0),
	// while /Users/cursor-agent/.cursor/bin/agent remains discoverable.
	if runtime.GOOS == "windows" {
		return
	}
	for _, username := range []string{"cursor", "cursor-agent", "cursor-cli"} {
		t.Run("unrelated agent under Users/"+username+" is never probed", func(t *testing.T) {
			root := t.TempDir()
			userLocalBin := filepath.Join(root, "Users", username, ".local", "bin")
			unrelatedTarget := filepath.Join(root, "opt", "homebrew", "bin", "unrelated-agent")
			counter := filepath.Join(root, "unrelated-probes")
			writeCursorDiscoveryFixture(t, unrelatedTarget, "2026.12.02-5c6ebdc", counter, 0)
			if err := os.MkdirAll(userLocalBin, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(unrelatedTarget, filepath.Join(userLocalBin, "agent")); err != nil {
				t.Fatal(err)
			}
			diagnostic := discoverCursorFixture(t, map[string]string{
				"PATH": userLocalBin,
				"HOME": filepath.Join(root, "Users", username),
			}, DiscoveryOptions{SkipModelCatalog: true})
			if diagnostic.Status != "not_installed" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_NOT_INSTALLED" {
				t.Fatalf("username=%s unrelated agent diagnostic = %+v, want not_installed", username, diagnostic)
			}
			if got := readProbeCount(t, counter); got != 0 {
				t.Fatalf("unrelated agent under /Users/%s/.local/bin was probed %d times, want 0", username, got)
			}
		})
	}

	t.Run("genuine Cursor binary under Users/cursor-agent/.cursor/bin is discovered", func(t *testing.T) {
		root := t.TempDir()
		cursorBin := filepath.Join(root, "Users", "cursor-agent", ".cursor", "bin")
		agentPath := filepath.Join(cursorBin, "agent")
		writeCursorDiscoveryFixture(t, agentPath, "2026.12.02-5c6ebdc", "", 0)
		canonicalAgent, err := filepath.EvalSymlinks(agentPath)
		if err != nil {
			t.Fatal(err)
		}
		diagnostic := discoverCursorFixture(t, map[string]string{
			"PATH": cursorBin,
			"HOME": filepath.Join(root, "Users", "cursor-agent"),
		}, DiscoveryOptions{SkipModelCatalog: true})
		if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalAgent {
			t.Fatalf("genuine Cursor under /Users/cursor-agent/.cursor/bin diagnostic = %+v, want ready %q", diagnostic, canonicalAgent)
		}
	})
}

func TestCursorResolveExecutableDoesNotReturnOutdatedOnWalkExpiry(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}

	t.Run("caller context expires while probing slow second candidate", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		oldDir, slowDir := filepath.Join(root, "old"), filepath.Join(root, "slow")
		writeCursorDiscoveryFixture(t, filepath.Join(oldDir, "cursor-agent"), "2024.12.01-abcdef1", "", 0)
		writeCursorDiscoveryFixture(t, filepath.Join(slowDir, "cursor-agent"), "2026.12.02-5c6ebdc", "", 1500*time.Millisecond)

		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		resolved, err := ResolveExecutable(ctx, "cursor", DiscoveryOptions{
			Environment: map[string]string{
				"PATH": oldDir + string(os.PathListSeparator) + slowDir,
				"HOME": filepath.Join(root, "home"),
			},
			Timeout: 2 * time.Second,
		})
		if err == nil || resolved != "" {
			t.Fatalf("ResolveExecutable outdated+slow (caller deadline) = %q, err=%v, want non-nil context error and empty path", resolved, err)
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ResolveExecutable err = %v, want context.DeadlineExceeded", err)
		}
	})

	t.Run("walk deadline expires across slow fallback candidates", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		oldDir := filepath.Join(root, "old")
		writeCursorDiscoveryFixture(t, filepath.Join(oldDir, "cursor-agent"), "2024.12.01-abcdef1", "", 0)
		dirs := []string{oldDir}
		// Each slow cursor-agent spends up to 2*budget (retry once); 4 slow candidates
		// exceed cursorCandidateWalkStages*budget (6*budget) without a caller deadline.
		for i := 0; i < 4; i++ {
			slowDir := filepath.Join(root, fmt.Sprintf("slow-%d", i))
			writeCursorDiscoveryFixture(t, filepath.Join(slowDir, "cursor-agent"), "2026.12.02-5c6ebdc", "", 1500*time.Millisecond)
			dirs = append(dirs, slowDir)
		}

		resolved, err := ResolveExecutable(context.Background(), "cursor", DiscoveryOptions{
			Environment: map[string]string{
				"PATH": strings.Join(dirs, string(os.PathListSeparator)),
				"HOME": filepath.Join(root, "home"),
			},
			Timeout: 120 * time.Millisecond,
		})
		if err == nil || resolved != "" {
			t.Fatalf("ResolveExecutable outdated+slow (walk deadline) = %q, err=%v, want non-nil context error and empty path", resolved, err)
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ResolveExecutable err = %v, want context.DeadlineExceeded", err)
		}
	})
}

func TestCursorMonitorDetectsRemovalOfLastTrackedSkippedShim(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	homeDir := filepath.Join(root, "home")
	for _, dir := range []string{binDir, homeDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	shimPath := filepath.Join(binDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, shimPath, "other-tool 1.0.0", "", 0)
	env := map[string]string{"PATH": binDir, "HOME": homeDir}
	options := DiscoveryOptions{Environment: env, Runtimes: []string{"cursor"}, SkipModelCatalog: true, Timeout: 3 * time.Second}

	initial := discoverCursorFixture(t, env, options)
	if initial.Status != "not_installed" || len(initial.candidatePaths) != 1 {
		t.Fatalf("initial diagnostic = %+v (candidatePaths=%v), want not_installed with 1 tracked skipped shim", initial, initial.candidatePaths)
	}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{initial}, options, nil); len(changed) != 0 {
		t.Fatalf("unchanged tick = %v, want empty", changed)
	}

	// Removing the last tracked skipped shim must trigger rediscovery to clear stale candidatePaths.
	if err := os.Remove(shimPath); err != nil {
		t.Fatal(err)
	}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{initial}, options, nil); !reflect.DeepEqual(changed, []string{"cursor"}) {
		t.Fatalf("changedInstallations after removing last tracked shim = %v, want [cursor]", changed)
	}

	// After rediscovery clears candidatePaths, subsequent empty ticks must stay idle.
	rediscovered := discoverCursorFixture(t, env, options)
	if rediscovered.Status != "not_installed" || len(rediscovered.candidatePaths) != 0 {
		t.Fatalf("rediscovered diagnostic = %+v (candidatePaths=%v), want not_installed with 0 candidatePaths", rediscovered, rediscovered.candidatePaths)
	}
	for tick := 0; tick < 3; tick++ {
		if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{rediscovered}, options, nil); len(changed) != 0 {
			t.Fatalf("empty tick %d: changedInstallations = %v, want empty", tick, changed)
		}
	}
}

func TestCursorDiscoveryFallbackAgentTimeoutDoesNotMaskOutdatedCLI(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	cursorDir := filepath.Join(root, ".cursor", "bin")
	managedDir := filepath.Join(root, "managed")
	writeCursorDiscoveryFixture(t, filepath.Join(cursorDir, "agent"), "2026.12.02-5c6ebdc", "", 1500*time.Millisecond)
	outdatedCursor := filepath.Join(managedDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, outdatedCursor, "2024.12.01-abcdef1", "", 0)

	diagnostic := discoverCursorFixture(t, map[string]string{
		"PATH": cursorDir,
		"HOME": filepath.Join(root, "home"),
	}, DiscoveryOptions{
		ManagedPaths:     map[string]string{"cursor": outdatedCursor},
		SkipModelCatalog: true,
		Timeout:          200 * time.Millisecond,
	})
	if diagnostic.Status != "incompatible" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_INCOMPATIBLE" || !strings.Contains(diagnostic.Error.Message, "below minimum") {
		t.Fatalf("hanging fallback agent + genuine outdated cursor-agent diagnostic = %+v error=%+v, want incompatible/RUNTIME_INCOMPATIBLE below minimum", diagnostic, diagnostic.Error)
	}
}

func TestCursorResolveExecutableExplicitOutdatedRespectsDeadlines(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	writePipeHoldingOutdatedCursor := func(t *testing.T, path string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		// Exit 0 after printing an outdated Cursor version while a redirected
		// background child holds stdout and stderr open past the deadline.
		script := "#!/bin/sh\nif [ \"$1\" = \"--fixture-warmup\" ]; then exit 0; fi\nif [ \"$1\" = \"--version\" ]; then\n  printf '2024.12.01-abcdef1\\n'\n  /bin/sleep 3 </dev/null &\n  exit 0\nfi\nexit 2\n"
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		warmCursorFixture(t, path)
	}

	t.Run("caller context deadline expiry returns DeadlineExceeded", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		outdatedCursor := filepath.Join(binDir, "cursor-agent")
		writePipeHoldingOutdatedCursor(t, outdatedCursor)

		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		resolved, err := ResolveExecutable(ctx, "cursor", DiscoveryOptions{
			ConfiguredPaths: map[string]string{"cursor": outdatedCursor},
			Environment:     map[string]string{"PATH": binDir, "HOME": filepath.Join(root, "home")},
			Timeout:         2 * time.Second,
		})
		if err == nil || resolved != "" {
			t.Fatalf("ResolveExecutable explicit outdated (caller deadline) = %q, err=%v, want empty path and context.DeadlineExceeded", resolved, err)
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ResolveExecutable err = %v, want context.DeadlineExceeded", err)
		}
	})

	t.Run("walk deadline expiry returns DeadlineExceeded", func(t *testing.T) {
		root := t.TempDir()
		binDir := filepath.Join(root, "bin")
		outdatedCursor := filepath.Join(binDir, "cursor-agent")
		writePipeHoldingOutdatedCursor(t, outdatedCursor)

		resolved, err := ResolveExecutable(context.Background(), "cursor", DiscoveryOptions{
			ConfiguredPaths: map[string]string{"cursor": outdatedCursor},
			Environment:     map[string]string{"PATH": binDir, "HOME": filepath.Join(root, "home")},
			Timeout:         120 * time.Millisecond,
		})
		if err == nil || resolved != "" {
			t.Fatalf("ResolveExecutable explicit outdated (walk deadline) = %q, err=%v, want empty path and context.DeadlineExceeded", resolved, err)
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ResolveExecutable err = %v, want context.DeadlineExceeded", err)
		}
	})
}

func TestCursorDiscoveryRetainsKnownOutdatedManagedOnWalkExhaustion(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	const hangingShimCount = 7
	pathDirs := make([]string, hangingShimCount)
	for i := 0; i < hangingShimCount; i++ {
		cursorDir := filepath.Join(root, fmt.Sprintf("shim-%d", i), ".cursor", "bin")
		writeCursorDiscoveryFixture(t, filepath.Join(cursorDir, "agent"), "2026.12.02-5c6ebdc", "", 1500*time.Millisecond)
		pathDirs[i] = cursorDir
	}
	outdatedManaged := filepath.Join(root, "managed", "cursor-agent")
	writeCursorDiscoveryFixture(t, outdatedManaged, "2024.12.01-abcdef1", "", 0)
	canonicalManaged, err := filepath.EvalSymlinks(outdatedManaged)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"PATH": strings.Join(pathDirs, string(os.PathListSeparator)),
		"HOME": filepath.Join(root, "home"),
	}

	t.Run("walk exhaustion retains known incompatible managed Cursor CLI", func(t *testing.T) {
		t.Parallel()
		diagnostic := discoverCursorFixture(t, env, DiscoveryOptions{
			ManagedPaths:     map[string]string{"cursor": outdatedManaged},
			SkipModelCatalog: true,
			Timeout:          120 * time.Millisecond,
		})
		if diagnostic.Status != "incompatible" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_INCOMPATIBLE" || !strings.Contains(diagnostic.Error.Message, "below minimum") {
			t.Fatalf("walk-exhausted hanging agents + outdated managed diagnostic = %+v error=%+v, want incompatible/RUNTIME_INCOMPATIBLE below minimum", diagnostic, diagnostic.Error)
		}
		if diagnostic.ExecutablePath != canonicalManaged || diagnostic.Version != "2024.12.01-abcdef1" {
			t.Fatalf("retained outdated diagnostic = %+v, want executable %q version 2024.12.01-abcdef1", diagnostic, canonicalManaged)
		}
	})

	t.Run("caller context cancellation still reports diagnostic error", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
		defer cancel()
		diagnostic := discoverCursorFixtureWithContext(t, ctx, env, DiscoveryOptions{
			ManagedPaths:     map[string]string{"cursor": outdatedManaged},
			SkipModelCatalog: true,
			Timeout:          2 * time.Second,
		})
		if diagnostic.Status != "error" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_DIAGNOSTIC_FAILED" {
			t.Fatalf("caller-canceled discovery diagnostic = %+v error=%+v, want error/RUNTIME_DIAGNOSTIC_FAILED", diagnostic, diagnostic.Error)
		}
	})
}

func TestDiscoveryNonCursorManagedClaudeSurvivesOver64HostPATHCandidates(t *testing.T) {
	isolateClaudeKeychain(t)
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	if got := candidateWalkBudget("claude", time.Second); got != 4*time.Second {
		t.Fatalf("candidateWalkBudget(claude, 1s) = %s, want 4s", got)
	}
	if got := candidateWalkBudget("cursor", time.Second); got != 6*time.Second {
		t.Fatalf("candidateWalkBudget(cursor, 1s) = %s, want 6s", got)
	}

	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	const hostCount = 65
	pathDirs := make([]string, hostCount)
	hostScript := "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'claude 2.1.100'; exit 0; fi\nexit 2\n"
	for i := 0; i < hostCount; i++ {
		dir := filepath.Join(root, fmt.Sprintf("host-%02d", i))
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "claude"), []byte(hostScript), 0o700); err != nil {
			t.Fatal(err)
		}
		pathDirs[i] = dir
	}

	managedClaude := filepath.Join(root, "managed", "claude")
	if err := os.MkdirAll(filepath.Dir(managedClaude), 0o700); err != nil {
		t.Fatal(err)
	}
	managedScript := "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'claude 2.1.282'; exit 0; fi\nif [ \"$1 $2 $3\" = \"auth status --json\" ]; then echo '{\"loggedIn\":false}'; exit 1; fi\nexit 2\n"
	if err := os.WriteFile(managedClaude, []byte(managedScript), 0o700); err != nil {
		t.Fatal(err)
	}
	canonicalManaged, err := filepath.EvalSymlinks(managedClaude)
	if err != nil {
		t.Fatal(err)
	}

	options := DiscoveryOptions{
		Runtimes:     []string{"claude"},
		ManagedPaths: map[string]string{"claude": managedClaude},
		Environment: map[string]string{
			"PATH": strings.Join(pathDirs, string(os.PathListSeparator)),
			"HOME": home,
		},
		SkipModelCatalog: true,
		Timeout:          3 * time.Second,
	}

	candidates := resolveExecutableCandidates(context.Background(), "claude", "claude", options)
	foundManaged := false
	for _, candidate := range candidates {
		if candidate.source == "managed" && candidate.canonical == canonicalManaged {
			foundManaged = true
			break
		}
	}
	if !foundManaged {
		t.Fatalf("managed Claude dropped when %d host PATH binaries exist (total candidates=%d)", hostCount, len(candidates))
	}

	resolved, err := ResolveExecutable(context.Background(), "claude", options)
	if err != nil || resolved != managedClaude {
		t.Fatalf("ResolveExecutable(claude) with 65 host PATH binaries = %q, err=%v, want managed %q", resolved, err, managedClaude)
	}

	result, err := Discover(context.Background(), options)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Diagnostics) != 1 || result.Diagnostics[0].ExecutablePath != canonicalManaged {
		t.Fatalf("Discover(claude) with 65 host PATH binaries = %+v, want managed %q", result.Diagnostics, canonicalManaged)
	}
}

func TestCursorExplicitConfiguredPathOnPATHBeatsNewerManaged(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	cursorDir := filepath.Join(root, ".cursor", "bin")
	managedDir := filepath.Join(root, "managed")
	homeDir := filepath.Join(root, "home")

	configuredAgent := filepath.Join(cursorDir, "agent")
	managedCursor := filepath.Join(managedDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, configuredAgent, "2026.01.01-1111111", "", 0)
	writeCursorDiscoveryFixture(t, managedCursor, "2026.12.02-5c6ebdc", "", 0)

	canonicalConfigured, err := filepath.EvalSymlinks(configuredAgent)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"PATH": cursorDir,
		"HOME": homeDir,
	}
	options := DiscoveryOptions{
		ConfiguredPaths:  map[string]string{"cursor": configuredAgent},
		ManagedPaths:     map[string]string{"cursor": managedCursor},
		Environment:      env,
		SkipModelCatalog: true,
		Timeout:          3 * time.Second,
	}

	diagnostic := discoverCursorFixture(t, env, options)
	if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalConfigured || diagnostic.Version != "2026.01.01-1111111" {
		t.Fatalf("explicit ConfiguredPaths cursor on PATH diagnostic = %+v error=%+v, want configured %q (2026.01.01-1111111)", diagnostic, diagnostic.Error, canonicalConfigured)
	}

	resolved, err := ResolveExecutable(context.Background(), "cursor", options)
	if err != nil || resolved != configuredAgent {
		t.Fatalf("ResolveExecutable explicit ConfiguredPaths cursor on PATH = %q, err=%v, want %q", resolved, err, configuredAgent)
	}
}

package provider

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func writeCursorDiscoveryFixture(t *testing.T, path, version, counter string, versionDelay time.Duration) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	delay := ""
	if versionDelay > 0 {
		delay = fmt.Sprintf("/bin/sleep %.3f\n", versionDelay.Seconds())
	}
	counterScript := ""
	if counter != "" {
		counterScript = fmt.Sprintf("printf '1\\n' >> %q\n", counter)
	}
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n%s%sprintf '%%s\n' %q\nexit 0\nfi\nif [ \"$1\" != \"acp\" ]; then exit 2; fi\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *'\"method\":\"initialize\"'*) printf '%%s\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}' ;;\n    *'\"method\":\"session/new\"'*) printf '%%s\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"s1\",\"models\":{\"currentModelId\":\"m1\",\"availableModels\":[{\"modelId\":\"m1\",\"name\":\"Fixture\"}]}}}' ;;\n  esac\ndone\n", counterScript, delay, version)
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
}

func writeCursorSessionTimeoutFixture(t *testing.T, path, version string, sessionDelay time.Duration) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\nprintf '%%s\n' %q\nexit 0\nfi\nif [ \"$1\" != \"acp\" ]; then exit 2; fi\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *'\"method\":\"initialize\"'*) printf '%%s\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}' ;;\n    *'\"method\":\"session/new\"'*) /bin/sleep %.3f ;;\n  esac\ndone\n", version, sessionDelay.Seconds())
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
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
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	homeDir := filepath.Join(root, "home")
	slowCursor := filepath.Join(binDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, slowCursor, "2026.12.02-5c6ebdc", "", 2*time.Second)

	t.Run("Discover reports diagnostic failure on version timeout", func(t *testing.T) {
		diagnostic := discoverCursorFixture(t, map[string]string{"PATH": binDir, "HOME": homeDir}, DiscoveryOptions{
			ConfiguredPaths:  map[string]string{"cursor": slowCursor},
			SkipModelCatalog: true,
			Timeout:          200 * time.Millisecond,
		})
		if diagnostic.Status != "error" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_DIAGNOSTIC_FAILED" {
			t.Fatalf("configured Cursor timeout diagnostic = %+v error=%+v, want error/RUNTIME_DIAGNOSTIC_FAILED", diagnostic, diagnostic.Error)
		}
		if strings.Contains(diagnostic.Error.Message, "not a supported Cursor CLI") {
			t.Fatalf("configured Cursor timeout misclassified as unsupported binary: %q", diagnostic.Error.Message)
		}
	})

	t.Run("ResolveExecutable propagates timeout instead of unsupported binary", func(t *testing.T) {
		_, err := ResolveExecutable(context.Background(), "cursor", DiscoveryOptions{
			ConfiguredPaths: map[string]string{"cursor": slowCursor},
			Environment:     map[string]string{"PATH": binDir, "HOME": homeDir},
			Timeout:         200 * time.Millisecond,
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
		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			time.Sleep(100 * time.Millisecond)
			cancel()
		}()
		diagnostic := discoverCursorFixtureWithContext(t, ctx, map[string]string{"PATH": binDir, "HOME": homeDir}, DiscoveryOptions{
			ConfiguredPaths:  map[string]string{"cursor": slowCursor},
			SkipModelCatalog: true,
			Timeout:          3 * time.Second,
		})
		if diagnostic.Status != "error" || diagnostic.Error == nil || diagnostic.Error.Code != "RUNTIME_DIAGNOSTIC_FAILED" {
			t.Fatalf("configured Cursor cancel diagnostic = %+v error=%+v, want error/RUNTIME_DIAGNOSTIC_FAILED", diagnostic, diagnostic.Error)
		}
		if strings.Contains(diagnostic.Error.Message, "not a supported Cursor CLI") {
			t.Fatalf("configured Cursor cancel misclassified as unsupported binary: %q", diagnostic.Error.Message)
		}
	})

	t.Run("ResolveExecutable propagates cancellation instead of unsupported binary", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			time.Sleep(100 * time.Millisecond)
			cancel()
		}()
		_, err := ResolveExecutable(ctx, "cursor", DiscoveryOptions{
			ConfiguredPaths: map[string]string{"cursor": slowCursor},
			Environment:     map[string]string{"PATH": binDir, "HOME": homeDir},
			Timeout:         3 * time.Second,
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
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	earlyDir, lateDir := filepath.Join(root, "early"), filepath.Join(root, "late")
	firstCursor := filepath.Join(earlyDir, "cursor-agent")
	secondCursor := filepath.Join(lateDir, "cursor-agent")
	writeCursorSessionTimeoutFixture(t, firstCursor, "2026.12.02-5c6ebdc", 2*time.Second)
	writeCursorDiscoveryFixture(t, secondCursor, "2026.12.02-5c6ebdc", "", 0)
	canonicalFirst, err := filepath.EvalSymlinks(firstCursor)
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := discoverCursorFixture(t, map[string]string{
		"PATH": earlyDir + string(os.PathListSeparator) + lateDir,
		"HOME": filepath.Join(root, "home"),
	}, DiscoveryOptions{SkipModelCatalog: true, Timeout: 400 * time.Millisecond})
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
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts")
	}
	root := t.TempDir()
	cursorDir := filepath.Join(root, ".cursor", "bin")
	realDir := filepath.Join(root, "real")
	counter := filepath.Join(root, "hanging-agent-probes")
	writeCursorDiscoveryFixture(t, filepath.Join(cursorDir, "agent"), "2026.12.02-5c6ebdc", counter, 2*time.Second)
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
		Timeout:          600 * time.Millisecond,
	})
	if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalReal {
		t.Fatalf("fallback after hanging agent diagnostic = %+v error=%+v, want ready %q", diagnostic, diagnostic.Error, canonicalReal)
	}
	if got := readProbeCount(t, counter); got != 1 {
		t.Fatalf("hanging fallback agent probe count = %d, want 1 (no retry)", got)
	}
}

func TestCursorDiscoverySkipsBrokenNonExecutableAndTimeoutCandidates(t *testing.T) {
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
	writeCursorDiscoveryFixture(t, filepath.Join(badDir, "cursor-agent"), "2026.12.02-5c6ebdc", "", 2*time.Second)
	realCursor := filepath.Join(realDir, "cursor-agent")
	writeCursorDiscoveryFixture(t, realCursor, "2026.12.02-5c6ebdc", "", 0)
	canonicalRealCursor, err := filepath.EvalSymlinks(realCursor)
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := discoverCursorFixture(t, map[string]string{
		"PATH": strings.Join([]string{brokenDir, badDir, realDir}, string(os.PathListSeparator)),
		"HOME": filepath.Join(root, "home"),
	}, DiscoveryOptions{SkipModelCatalog: true, Timeout: time.Second})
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

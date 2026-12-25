package provider

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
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
		counterScript = fmt.Sprintf("count=$(cat %q 2>/dev/null || printf '0')\nprintf '%%s\n' $((count + 1)) > %q\n", counter, counter)
	}
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n%s%sprintf '%%s\n' %q\nexit 0\nfi\nif [ \"$1\" != \"acp\" ]; then exit 2; fi\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *'\"method\":\"initialize\"'*) printf '%%s\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}' ;;\n    *'\"method\":\"session/new\"'*) printf '%%s\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"s1\",\"models\":{\"currentModelId\":\"m1\",\"availableModels\":[{\"modelId\":\"m1\",\"name\":\"Fixture\"}]}}}' ;;\n  esac\ndone\n", delay, counterScript, version)
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
}

func discoverCursorFixture(t *testing.T, environment map[string]string, options DiscoveryOptions) RuntimeDiagnostic {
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
	result, err := Discover(context.Background(), options)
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
	writeCursorDiscoveryFixture(t, grokTarget, "grok 2.0.25 (public 1.0.116) [unified]", "", 0)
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
}

func TestCursorDiscoveryGrokOnlyReportsNotInstalled(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	localBin, grokBin := filepath.Join(root, ".local", "bin"), filepath.Join(root, ".grok", "bin")
	target := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
	writeCursorDiscoveryFixture(t, target, "grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]", "", 0)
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
	contents, err := os.ReadFile(counter)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(contents)); got != "1" {
		t.Fatalf("version probe count = %q, want 1", got)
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
	root := t.TempDir()
	target := filepath.Join(root, ".grok", "downloads", "agent-host-2.0.25")
	writeCursorDiscoveryFixture(t, target, "grok 2.0.25 (public 1.0.116) [unified]", "", 0)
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

func TestCursorDiscoverySkipsBrokenNonExecutableAndTimeoutCandidates(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	badDir, realDir := filepath.Join(root, "bad"), filepath.Join(root, "real")
	for _, dir := range []string{badDir, realDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(root, "missing"), filepath.Join(badDir, "broken-cursor-agent")); err != nil {
		t.Fatal(err)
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
	diagnostic := discoverCursorFixture(t, map[string]string{"PATH": badDir + string(os.PathListSeparator) + realDir, "HOME": filepath.Join(root, "home")}, DiscoveryOptions{SkipModelCatalog: true, Timeout: time.Second})
	if diagnostic.Status != "ready" || diagnostic.ExecutablePath != canonicalRealCursor {
		t.Fatalf("fallback after timeout diagnostic = %+v error=%+v", diagnostic, diagnostic.Error)
	}
}

func TestCursorDiscoveryIdentityAcceptsSupportedVersionForms(t *testing.T) {
	cases := []struct {
		name, entry, version string
		want                 bool
	}{
		{name: "calendar", entry: "/opt/Cursor/cursor-agent", version: "2025.0.0-abcdef1", want: true},
		{name: "prefixed", entry: "/opt/cursor-agent", version: "cursor-agent 0.9.0", want: true},
		{name: "old-calendar", entry: "/opt/Cursor/cursor-agent", version: "2024.11.0-abc1234", want: true},
		{name: "grok", entry: "/tmp/agent", version: "grok 2.0.25 [unified]", want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := cursorExecutableIdentity(executableCandidate{entry: tc.entry, canonical: tc.entry}, tc.version)
			if got != tc.want {
				t.Fatalf("cursorExecutableIdentity(%q, %q) = %t, want %t", tc.entry, tc.version, got, tc.want)
			}
		})
	}
}

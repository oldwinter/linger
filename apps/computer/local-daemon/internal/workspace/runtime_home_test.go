package workspace

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/pelletier/go-toml/v2"
)

func TestCodexRuntimeHomeIsStableIsolatedAndExclusivelyClaimed(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	shared := filepath.Join(t.TempDir(), "shared-codex")
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shared, "auth.json"), []byte(`{"token":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("model = \"o3\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	identity := RuntimeHomeIdentity{
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: "room-1", ProviderType: "codex",
	}
	home, err := PrepareCodexRuntimeHome(context.Background(), root, shared, identity, "0.100.0", slog.Default(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer home.Close()
	if !strings.HasPrefix(home.Path, filepath.Join(root, "codex")+string(os.PathSeparator)) {
		t.Fatalf("Runtime home path = %q", home.Path)
	}
	auth, err := os.Lstat(filepath.Join(home.Path, "auth.json"))
	if err != nil || (runtime.GOOS != "windows" && auth.Mode()&os.ModeSymlink == 0) {
		t.Fatalf("Runtime auth link = %+v err=%v", auth, err)
	}
	if runtime.GOOS == "windows" {
		if !auth.Mode().IsRegular() {
			t.Fatalf("Runtime auth mode = %v, want regular file", auth.Mode())
		}
		data, err := os.ReadFile(filepath.Join(home.Path, "auth.json"))
		if err != nil || string(data) != `{"token":"secret"}` {
			t.Fatalf("Runtime auth copy = %q err=%v", data, err)
		}
	}
	config, err := os.ReadFile(filepath.Join(home.Path, "config.toml"))
	var settings struct {
		Model    string         `toml:"model"`
		Features map[string]any `toml:"features"`
	}
	if err != nil || toml.Unmarshal(config, &settings) != nil || settings.Model != "o3" || settings.Features != nil {
		t.Fatalf("Runtime config = %q err=%v", config, err)
	}
	if _, err := PrepareCodexRuntimeHome(context.Background(), root, shared, identity, "0.100.0", slog.Default(), ""); err == nil {
		t.Fatal("concurrent Runtime home claim succeeded")
	}
	path := home.Path
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := PrepareCodexRuntimeHome(context.Background(), root, shared, identity, "0.100.0", slog.Default(), "")
	if err != nil {
		t.Fatal(err)
	}
	if reopened.Path != path {
		t.Fatalf("Runtime home changed across reuse: %q != %q", reopened.Path, path)
	}
	if err := reopened.Close(); err != nil {
		t.Fatal(err)
	}
	otherOwner := identity
	otherOwner.OwnerActorID = "owner-2"
	isolated, err := PrepareCodexRuntimeHome(context.Background(), root, shared, otherOwner, "0.100.0", slog.Default(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer isolated.Close()
	if isolated.Path == path {
		t.Fatal("cross-owner Runtime home identity collided")
	}
}

func TestClaudeRuntimeHomePersistsSessionMarkersAcrossReuse(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	identity := RuntimeHomeIdentity{
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: "room-1", ProviderType: "claude",
	}
	home, err := PrepareClaudeRuntimeHome(context.Background(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(home.Path, "sessions", "session.json")
	if err := os.WriteFile(marker, []byte(`{"session_id":"session"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	path := home.Path
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := PrepareClaudeRuntimeHome(context.Background(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if reopened.Path != path {
		t.Fatalf("Claude Runtime home changed across reuse: %q != %q", reopened.Path, path)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != `{"session_id":"session"}` {
		t.Fatalf("Claude session marker=%q err=%v", data, err)
	}
}

func TestRuntimeHomeInspectionAndReuseIgnoreRetiredBindingMarker(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	identity := RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "context", ProviderType: "claude"}
	home, err := PrepareClaudeRuntimeHome(context.Background(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	expected := home.Path
	if err := os.WriteFile(filepath.Join(expected, "sessions", "retained"), []byte("current session"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	// The old marker must not redirect either execution or read-only inspection.
	if err := os.WriteFile(expected+".legacy-binding", []byte("retired"), 0o600); err != nil {
		t.Fatal(err)
	}
	inspected, err := RuntimeHomePath(root, identity)
	if err != nil || inspected != expected {
		t.Fatalf("inspected = %q, %v", inspected, err)
	}
	reopened, err := PrepareClaudeRuntimeHome(context.Background(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if reopened.Path != expected {
		t.Fatalf("home = %q, want %q", reopened.Path, expected)
	}
	if content, err := os.ReadFile(filepath.Join(reopened.Path, "sessions", "retained")); err != nil || string(content) != "current session" {
		t.Fatalf("retained session = %q, %v", content, err)
	}
}

func TestAntigravitySourceHomeCaseInsensitiveLookup(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home-user")
	profileDir := filepath.Join(base, "profile-user")

	got, err := AntigravitySourceHome(map[string]string{"UserProfile": "  " + profileDir + "  "})
	if err != nil || got != filepath.Join(profileDir, ".gemini", "antigravity-cli") {
		t.Fatalf("UserProfile lookup = %q, %v", got, err)
	}
	got, err = AntigravitySourceHome(map[string]string{"Home": homeDir, "UserProfile": profileDir})
	if err != nil || got != filepath.Join(homeDir, ".gemini", "antigravity-cli") {
		t.Fatalf("Home precedence lookup = %q, %v", got, err)
	}
	got, err = AntigravitySourceHome(map[string]string{"HOME": homeDir, "Home": profileDir})
	if err != nil || got != filepath.Join(homeDir, ".gemini", "antigravity-cli") {
		t.Fatalf("exact HOME lookup = %q, %v", got, err)
	}
}

func TestAntigravityRuntimeHomeIsStableIsolatedAndExclusivelyClaimed(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	identity := RuntimeHomeIdentity{
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: "room-1", ProviderType: "antigravity",
	}

	expectedPath, err := RuntimeHomePath(root, identity)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(expectedPath, filepath.Join(root, "antigravity")+string(os.PathSeparator)) {
		t.Fatalf("RuntimeHomePath = %q", expectedPath)
	}

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	if home.Path != expectedPath {
		_ = home.Close()
		t.Fatalf("home.Path = %q, want %q", home.Path, expectedPath)
	}
	if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil); !errors.Is(err, ErrRuntimeHomeInUse) {
		_ = home.Close()
		t.Fatalf("concurrent claim err = %v, want ErrRuntimeHomeInUse", err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.Path != expectedPath {
		_ = reopened.Close()
		t.Fatalf("reopened.Path = %q, want %q", reopened.Path, expectedPath)
	}
	if err := reopened.Close(); err != nil {
		t.Fatal(err)
	}

	for name, other := range map[string]RuntimeHomeIdentity{
		"owner": {TenantID: "tenant-1", OwnerActorID: "owner-2", AgentID: "agent-1", ScopeID: "room-1", ProviderType: "antigravity"},
		"agent": {TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-2", ScopeID: "room-1", ProviderType: "antigravity"},
		"scope": {TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1", ScopeID: "room-2", ProviderType: "antigravity"},
	} {
		otherHome, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, other, nil)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if otherHome.Path == expectedPath {
			_ = otherHome.Close()
			t.Fatalf("%s collided with %q", name, expectedPath)
		}
		if err := otherHome.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func makeFakeRuntimeHomeDir(t *testing.T, root, provider, hexByte string, payloadSize int, modTime time.Time) string {
	t.Helper()
	name := strings.Repeat(hexByte, 32)
	dir := filepath.Join(root, provider, name)
	appDir := filepath.Join(dir, "gemini", "antigravity-cli")
	if err := os.MkdirAll(appDir, 0o700); err != nil {
		t.Fatal(err)
	}
	payload := bytes.Repeat([]byte("x"), payloadSize)
	dataPath := filepath.Join(appDir, "state.bin")
	if err := os.WriteFile(dataPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(dataPath, modTime, modTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(dir, modTime, modTime); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestPruneRuntimeHomesLRUCapPreservesActiveAndLogsUsage(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)

	// Claim an active runtime home and backdate its mtime so it is the OLDEST.
	activeIdentity := RuntimeHomeIdentity{
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: "active-scope", ProviderType: "antigravity",
	}
	activeHome, err := PrepareAntigravityRuntimeHome(context.Background(), root, map[string]string{"HOME": userHome}, activeIdentity, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = activeHome.Close() }()
	veryOld := now.Add(-30 * 24 * time.Hour)
	_ = os.Chtimes(activeHome.Path, veryOld, veryOld)

	// Create 5 idle Antigravity homes with increasing recency.
	idleDirs := make([]string, 5)
	for i := range 5 {
		idleDirs[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", i+1), 1024, now.Add(-time.Duration(5-i)*time.Hour))
	}
	// Non-hex sibling directory and symlink must never be removed or followed.
	nonHexDir := filepath.Join(root, "antigravity", "keep-me-not-hex")
	if err := os.MkdirAll(nonHexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideTarget := t.TempDir()
	outsideMarker := filepath.Join(outsideTarget, "important.txt")
	if err := os.WriteFile(outsideMarker, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkHex := filepath.Join(root, "antigravity", strings.Repeat("ff", 32))
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideTarget, symlinkHex); err != nil {
			t.Fatal(err)
		}
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		MaxDirsPerProvider: 3,
		Now:                func() time.Time { return now },
	}, logger)
	if err != nil {
		t.Fatal(err)
	}
	// 1 active + 5 idle = 6 before; MaxDirsPerProvider=3 keeps active + 2 newest idle (3, 4), removes 3 oldest (0, 1, 2).
	if report.TotalBeforeDirs != 6 || report.TotalAfterDirs != 3 || report.TotalActiveDirs != 1 || report.TotalRemovedDirs != 3 {
		t.Fatalf("unexpected report: %+v", report)
	}
	if report.TotalFreedBytes != 3*1024 {
		t.Fatalf("TotalFreedBytes = %d, want %d", report.TotalFreedBytes, 3*1024)
	}
	if _, err := os.Stat(activeHome.Path); err != nil {
		t.Fatalf("active runtime home was deleted: %v", err)
	}
	for i := range 3 {
		if _, err := os.Lstat(idleDirs[i]); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected oldest idle home %d (%s) to be removed, err=%v", i, idleDirs[i], err)
		}
	}
	for i := 3; i < 5; i++ {
		if _, err := os.Stat(idleDirs[i]); err != nil {
			t.Fatalf("expected recent idle home %d (%s) to survive: %v", i, idleDirs[i], err)
		}
	}
	if _, err := os.Stat(nonHexDir); err != nil {
		t.Fatalf("non-hex sibling directory was removed: %v", err)
	}
	if runtime.GOOS != "windows" {
		if _, err := os.Stat(outsideMarker); err != nil {
			t.Fatalf("symlink target was touched: %v", err)
		}
	}
	logged := logBuf.String()
	for _, needle := range []string{"runtime_homes.provider_usage", "runtime_homes.usage", "provider=antigravity", "total_dirs=3", "total_bytes=", "removed_dirs=3", "freed_bytes=3072"} {
		if !strings.Contains(logged, needle) {
			t.Fatalf("expected log %q in:\n%s", needle, logged)
		}
	}
}

func TestPruneRuntimeHomesByteBudgetIdleAgeDryRunAndBeforeRemove(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)

	d0 := makeFakeRuntimeHomeDir(t, root, "antigravity", "a0", 2048, now.Add(-14*24*time.Hour))
	d1 := makeFakeRuntimeHomeDir(t, root, "antigravity", "a1", 2048, now.Add(-10*24*time.Hour))
	d2 := makeFakeRuntimeHomeDir(t, root, "antigravity", "a2", 2048, now.Add(-2*time.Hour))
	d3 := makeFakeRuntimeHomeDir(t, root, "antigravity", "a3", 2048, now.Add(-1*time.Hour))
	codexDir := makeFakeRuntimeHomeDir(t, root, "codex", "b0", 512, now.Add(-30*24*time.Hour))

	inspected, err := InspectRuntimeHomes(root)
	if err != nil {
		t.Fatal(err)
	}
	if inspected.TotalBeforeDirs != 5 || inspected.TotalBeforeBytes != 4*2048+512 || inspected.TotalRemovedDirs != 0 {
		t.Fatalf("InspectRuntimeHomes = %+v", inspected)
	}

	// DryRun reports planned eviction without removing files.
	dry, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers:           []string{"antigravity"},
		MaxBytesPerProvider: 4096,
		MaxIdleAge:          7 * 24 * time.Hour,
		MinKeepPerProvider:  2,
		DryRun:              true,
		Now:                 func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if dry.TotalRemovedDirs != 2 || dry.TotalFreedBytes != 4096 || dry.TotalAfterDirs != 2 {
		t.Fatalf("dry report = %+v", dry)
	}
	for _, p := range []string{d0, d1, d2, d3, codexDir} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("DryRun deleted %s: %v", p, err)
		}
	}

	// BeforeRemove error protects d1 (e.g. resident failed to stop) while d0 is removed.
	actual, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers:           []string{"antigravity"},
		MaxBytesPerProvider: 4096,
		MaxIdleAge:          7 * 24 * time.Hour,
		MinKeepPerProvider:  2,
		BeforeRemove: func(provider, homePath string) error {
			if provider == "antigravity" && homePath == d1 {
				return errors.New("resident busy")
			}
			return nil
		},
		Now: func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if actual.TotalRemovedDirs != 1 || actual.TotalAfterDirs != 3 || actual.TotalActiveDirs != 1 {
		t.Fatalf("actual report = %+v", actual)
	}
	if _, err := os.Lstat(d0); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("d0 should be removed, err=%v", err)
	}
	for _, kept := range []string{d1, d2, d3, codexDir} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("expected %s to remain: %v", kept, err)
		}
	}
}

func TestPruneRuntimeHomesValidatesRootAndProvider(t *testing.T) {
	if _, err := PruneRuntimeHomes("relative/path", DefaultRuntimeHomePruneOptions(), nil); err == nil {
		t.Fatal("expected error for relative root")
	}
	missing := filepath.Join(t.TempDir(), "does-not-exist")
	report, err := PruneRuntimeHomes(missing, DefaultRuntimeHomePruneOptions(), nil)
	if err != nil || report.TotalBeforeDirs != 0 || report.TotalRemovedDirs != 0 {
		t.Fatalf("missing root = %+v err=%v", report, err)
	}
	existing := t.TempDir()
	if _, err := PruneRuntimeHomes(existing, RuntimeHomePruneOptions{Providers: []string{"unknown-provider"}}, nil); err == nil {
		t.Fatal("expected error for unsupported provider")
	}
}

package workspace

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pelletier/go-toml/v2"
)

func TestCodexRuntimeHomeIsStableIsolatedAndExclusivelyClaimed(t *testing.T) {
	t.Parallel()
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
	home, err := PrepareCodexRuntimeHome(context.Background(), root, identity, CodexHomeOptions{SharedHome: shared, CodexVersion: "0.100.0"}, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	defer home.Close()
	if !strings.HasPrefix(home.Path, filepath.Join(root, "codex")+string(os.PathSeparator)) {
		t.Fatalf("Runtime home path = %q", home.Path)
	}
	auth, err := os.Lstat(filepath.Join(home.Path, "auth.json"))
	if err != nil || !auth.Mode().IsRegular() {
		t.Fatalf("Runtime auth mode = %+v err=%v, want confined regular file copy", auth, err)
	}
	data, err := os.ReadFile(filepath.Join(home.Path, "auth.json"))
	if err != nil || string(data) != `{"token":"secret"}` {
		t.Fatalf("Runtime auth copy = %q err=%v", data, err)
	}
	config, err := os.ReadFile(filepath.Join(home.Path, "config.toml"))
	var settings struct {
		Model    string         `toml:"model"`
		Features map[string]any `toml:"features"`
	}
	if err != nil || toml.Unmarshal(config, &settings) != nil || settings.Model != "o3" || settings.Features != nil {
		t.Fatalf("Runtime config = %q err=%v", config, err)
	}
	if _, err := PrepareCodexRuntimeHome(context.Background(), root, identity, CodexHomeOptions{SharedHome: shared, CodexVersion: "0.100.0"}, slog.Default()); err == nil {
		t.Fatal("concurrent Runtime home claim succeeded")
	}
	path := home.Path
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := PrepareCodexRuntimeHome(context.Background(), root, identity, CodexHomeOptions{SharedHome: shared, CodexVersion: "0.100.0"}, slog.Default())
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
	isolated, err := PrepareCodexRuntimeHome(context.Background(), root, otherOwner, CodexHomeOptions{SharedHome: shared, CodexVersion: "0.100.0"}, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	defer isolated.Close()
	if isolated.Path == path {
		t.Fatal("cross-owner Runtime home identity collided")
	}
}

func TestClaudeRuntimeHomePersistsSessionMarkersAcrossReuse(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func TestRetainRuntimeHomeResidentProtectsAllProvidersWithoutBlockingClaim(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-30 * 24 * time.Hour)

	providers := []string{"codex", "claude", "pi", "antigravity"}
	leases := make(map[string]func(), len(providers))
	identities := make(map[string]RuntimeHomeIdentity, len(providers))
	homes := make(map[string]string, len(providers))
	for _, provider := range providers {
		id := RuntimeHomeIdentity{
			TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
			ScopeID: "parked-" + provider, ProviderType: provider,
		}
		identities[provider] = id
		claimed, err := claimRuntimeHome(root, id)
		if err != nil {
			t.Fatalf("claim %s: %v", provider, err)
		}
		homePath := claimed.Path
		homes[provider] = homePath
		if err := os.WriteFile(filepath.Join(homePath, "state.bin"), bytes.Repeat([]byte("z"), 4096), 0o600); err != nil {
			_ = claimed.Close()
			t.Fatal(err)
		}
		release, err := RetainManagedRuntimeHomeResident(homePath)
		if err != nil || release == nil {
			_ = claimed.Close()
			t.Fatalf("RetainManagedRuntimeHomeResident(%s): releaseNil=%v err=%v", provider, release == nil, err)
		}
		leases[provider] = release
		if err := claimed.Close(); err != nil {
			release()
			t.Fatal(err)
		}
		_ = os.Chtimes(homePath, oldTime, oldTime)
		_ = os.Chtimes(filepath.Join(homePath, runtimeHomeLockFile), oldTime, oldTime)
		_ = os.Chtimes(filepath.Join(homePath, runtimeHomeResidentLockFile), oldTime, oldTime)
	}
	t.Cleanup(func() {
		for _, release := range leases {
			release()
		}
	})

	// Aggressive prune (MaxDirs=1, MaxBytes=1, MaxIdleAge=1h, BeforeRemove=nil)
	// must protect every live parked resident home across all four providers.
	report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		MaxDirsPerProvider:  1,
		MaxBytesPerProvider: 1,
		MaxIdleAge:          time.Hour,
		MinKeepPerProvider:  0,
		Now:                 func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalActiveDirs != len(providers) || report.TotalRemovedDirs != 0 {
		t.Fatalf("prune evicted retained resident homes: %+v", report)
	}
	for _, provider := range providers {
		if _, err := os.Stat(filepath.Join(homes[provider], "state.bin")); err != nil {
			t.Fatalf("%s resident home lost state.bin: %v", provider, err)
		}
		// Subsequent Operations must still be able to re-claim the same home
		// while the resident remains parked.
		reclaimed, err := claimRuntimeHome(root, identities[provider])
		if err != nil {
			t.Fatalf("re-claim %s while resident retained: %v", provider, err)
		}
		if err := reclaimed.Close(); err != nil {
			t.Fatal(err)
		}
	}

	// Once residents release their leases, idle homes become evictable.
	for _, provider := range providers {
		leases[provider]()
		_ = os.Chtimes(homes[provider], oldTime, oldTime)
		_ = os.Chtimes(filepath.Join(homes[provider], runtimeHomeLockFile), oldTime, oldTime)
		_ = os.Chtimes(filepath.Join(homes[provider], runtimeHomeResidentLockFile), oldTime, oldTime)
	}
	afterRelease, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		MaxIdleAge:         time.Hour,
		MinKeepPerProvider: 0,
		Now:                func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if afterRelease.TotalRemovedDirs != len(providers) || afterRelease.TotalAfterDirs != 0 {
		t.Fatalf("expected all %d released homes to be pruned: %+v", len(providers), afterRelease)
	}
}

func TestRuntimeHomeHelperProcess(t *testing.T) {
	t.Parallel()
	mode := os.Getenv("LINGER_RUNTIME_HOME_TEST_HELPER")
	if mode == "" {
		return
	}
	switch mode {
	case "hold_resident":
		homePath := os.Getenv("LINGER_RUNTIME_HOME_TEST_PATH")
		release, err := RetainRuntimeHomeResident(homePath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "retain failed: %v\n", err)
			os.Exit(2)
		}
		defer release()
		_, _ = fmt.Fprintln(os.Stdout, "READY")
		_, _ = io.ReadAll(os.Stdin)
	case "prune_loop":
		root := os.Getenv("LINGER_RUNTIME_HOME_TEST_ROOT")
		provider := os.Getenv("LINGER_RUNTIME_HOME_TEST_PROVIDER")
		stopCh := make(chan struct{})
		go func() {
			_, _ = io.ReadAll(os.Stdin)
			close(stopCh)
		}()
		_, _ = fmt.Fprintln(os.Stdout, "READY")
		for {
			select {
			case <-stopCh:
				return
			default:
				_, _ = PruneRuntimeHomes(root, RuntimeHomePruneOptions{
					Providers:          []string{provider},
					MaxIdleAge:         time.Nanosecond,
					MinKeepPerProvider: 0,
					Now:                func() time.Time { return time.Now().Add(48 * time.Hour) },
				}, nil)
			}
		}
	}
	os.Exit(0)
}

func TestPruneRuntimeHomesProtectsExternalProcessResidentLock(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-30 * 24 * time.Hour)

	parkedDir := makeFakeRuntimeHomeDir(t, root, "codex", "c1", 2048, oldTime)
	idleDir := makeFakeRuntimeHomeDir(t, root, "codex", "c2", 2048, oldTime)

	cmd := exec.Command(os.Args[0], "-test.run=^TestRuntimeHomeHelperProcess$")
	cmd.Env = append(os.Environ(),
		"LINGER_RUNTIME_HOME_TEST_HELPER=hold_resident",
		"LINGER_RUNTIME_HOME_TEST_PATH="+parkedDir,
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Wait()
	}()

	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "READY" {
		t.Fatalf("helper readiness failed: line=%q err=%v stderr=%s", line, err, stderr.String())
	}
	_ = os.Chtimes(parkedDir, oldTime, oldTime)
	_ = os.Chtimes(filepath.Join(parkedDir, runtimeHomeResidentLockFile), oldTime, oldTime)

	// External stateless prune (BeforeRemove == nil) must skip parkedDir while
	// evicting idleDir.
	report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers:          []string{"codex"},
		MaxIdleAge:         time.Hour,
		MinKeepPerProvider: 0,
		Now:                func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalActiveDirs != 1 || report.TotalRemovedDirs != 1 || report.TotalAfterDirs != 1 {
		t.Fatalf("unexpected prune report while external resident active: %+v", report)
	}
	if _, err := os.Stat(parkedDir); err != nil {
		t.Fatalf("external parked resident home was deleted: %v", err)
	}
	if _, err := os.Lstat(idleDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("idle home should have been evicted: err=%v", err)
	}

	// Once the external process exits, OS releases .resident_lock and prune evicts it.
	_ = stdin.Close()
	if err := cmd.Wait(); err != nil {
		t.Fatalf("helper wait: %v stderr=%s", err, stderr.String())
	}
	_ = os.Chtimes(parkedDir, oldTime, oldTime)
	_ = os.Chtimes(filepath.Join(parkedDir, runtimeHomeResidentLockFile), oldTime, oldTime)
	afterExit, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers:          []string{"codex"},
		MaxIdleAge:         time.Hour,
		MinKeepPerProvider: 0,
		Now:                func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if afterExit.TotalRemovedDirs != 1 || afterExit.TotalAfterDirs != 0 {
		t.Fatalf("expected exited resident home to be evicted: %+v", afterExit)
	}
}

func TestConcurrentInProcessClaimAndPruneNoTOCTOUOrLockBreak(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	identity := RuntimeHomeIdentity{
		TenantID: "tenant-race", OwnerActorID: "owner-race", AgentID: "agent-race",
		ScopeID: "scope-race", ProviderType: "codex",
	}

	var stop atomic.Bool
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stop.Load() {
				_, _ = PruneRuntimeHomes(root, RuntimeHomePruneOptions{
					Providers:          []string{"codex"},
					MaxIdleAge:         time.Nanosecond,
					MinKeepPerProvider: 0,
					Now:                func() time.Time { return time.Now().Add(48 * time.Hour) },
				}, nil)
			}
		}()
	}

	for i := range 60 {
		home, err := claimRuntimeHome(root, identity)
		if err != nil {
			stop.Store(true)
			wg.Wait()
			t.Fatalf("iteration %d: claimRuntimeHome failed during concurrent prune: %v", i, err)
		}
		marker := filepath.Join(home.Path, "active.txt")
		if err := os.WriteFile(marker, []byte("alive"), 0o600); err != nil {
			_ = home.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatalf("iteration %d: write inside claimed home failed: %v", i, err)
		}
		fdInfo, fdErr := home.lock.Stat()
		pathInfo, pathErr := os.Lstat(filepath.Join(home.Path, runtimeHomeLockFile))
		if fdErr != nil || pathErr != nil || !os.SameFile(fdInfo, pathInfo) {
			_ = home.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatalf("iteration %d: lock file broken while claimed: fdErr=%v pathErr=%v", i, fdErr, pathErr)
		}
		if err := home.Close(); err != nil {
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
	}
	stop.Store(true)
	wg.Wait()
}

func TestCrossProcessClaimAndEvictPreservesLiveLockInode(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	identity := RuntimeHomeIdentity{
		TenantID: "tenant-xproc", OwnerActorID: "owner-xproc", AgentID: "agent-xproc",
		ScopeID: "scope-xproc", ProviderType: "claude",
	}

	cmd := exec.Command(os.Args[0], "-test.run=^TestRuntimeHomeHelperProcess$")
	cmd.Env = append(os.Environ(),
		"LINGER_RUNTIME_HOME_TEST_HELPER=prune_loop",
		"LINGER_RUNTIME_HOME_TEST_ROOT="+root,
		"LINGER_RUNTIME_HOME_TEST_PROVIDER=claude",
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Wait()
	}()

	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "READY" {
		t.Fatalf("prune helper readiness failed: line=%q err=%v stderr=%s", line, err, stderr.String())
	}

	for i := range 50 {
		home, err := claimRuntimeHome(root, identity)
		if err != nil {
			t.Fatalf("iteration %d: claimRuntimeHome failed during cross-process prune: %v", i, err)
		}
		marker := filepath.Join(home.Path, "marker.txt")
		if err := os.WriteFile(marker, []byte("ok"), 0o600); err != nil {
			_ = home.Close()
			t.Fatalf("iteration %d: write marker failed: %v", i, err)
		}
		// Give the racing external pruner time to try evicting our claimed home.
		time.Sleep(2 * time.Millisecond)
		fdInfo, fdErr := home.lock.Stat()
		pathInfo, pathErr := os.Lstat(filepath.Join(home.Path, runtimeHomeLockFile))
		if fdErr != nil || pathErr != nil || !os.SameFile(fdInfo, pathInfo) {
			_ = home.Close()
			t.Fatalf("iteration %d: cross-process prune unlinked/replaced active .runtime_lock: fdErr=%v pathErr=%v", i, fdErr, pathErr)
		}
		if _, err := os.Stat(marker); err != nil {
			_ = home.Close()
			t.Fatalf("iteration %d: cross-process prune deleted active home contents: %v", i, err)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPruneRuntimeHomesSweepsAbandonedEvictingStagingDir(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	liveDir := makeFakeRuntimeHomeDir(t, root, "antigravity", "aa", 512, now)
	abandoned := filepath.Join(root, "antigravity", runtimeHomeEvictingPrefix+strings.Repeat("bb", 32)+"-deadbeef")
	if err := os.MkdirAll(abandoned, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(abandoned, "stale.bin"), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}

	report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers:          []string{"antigravity"},
		MaxDirsPerProvider: 4,
		Now:                func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalBeforeDirs != 1 || report.TotalAfterDirs != 1 || report.TotalRemovedDirs != 0 {
		t.Fatalf("unexpected report: %+v", report)
	}
	if _, err := os.Stat(liveDir); err != nil {
		t.Fatalf("live home removed: %v", err)
	}
	if _, err := os.Lstat(abandoned); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("abandoned staging dir was not swept: err=%v", err)
	}
}

func TestPruneRuntimeHomesProtectsRecentActiveMultiAgentSessionsUnderByteBudget(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 9, 15, 30, 0, 0, time.UTC)

	// Simulate a multi-Agent daemon restart (active_dirs=0):
	// - 45 antigravity homes active within the last 18h (< 2 GiB)
	// - 140 claude homes active within the last 12h (> DefaultRuntimeHomeMaxDirsPerProvider=128, << 2 GiB)
	// - 10 older claude homes (3 days idle, outside 24h RecentProtectAge)
	// - 5 expired antigravity homes (10 days idle, outside 7d MaxIdleAge)
	recentAgy := make([]string, 45)
	for i := range len(recentAgy) {
		age := time.Duration(i+1) * 20 * time.Minute
		recentAgy[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", i+1), 4096, now.Add(-age))
	}
	expiredAgy := make([]string, 5)
	for i := range len(expiredAgy) {
		expiredAgy[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", 200+i), 4096, now.Add(-10*24*time.Hour))
	}
	recentClaude := make([]string, DefaultRuntimeHomeMaxDirsPerProvider+12)
	for i := range len(recentClaude) {
		age := time.Duration(i+1) * 5 * time.Minute
		recentClaude[i] = makeFakeRuntimeHomeDir(t, root, "claude", fmt.Sprintf("%02x", i+1), 1024, now.Add(-age))
	}
	olderClaude := make([]string, 10)
	for i := range len(olderClaude) {
		olderClaude[i] = makeFakeRuntimeHomeDir(t, root, "claude", fmt.Sprintf("%02x", 220+i), 1024, now.Add(-3*24*time.Hour))
	}

	opts := DefaultRuntimeHomePruneOptions()
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}

	byProvider := make(map[string]ProviderRuntimeHomeStats, len(report.Providers))
	for _, p := range report.Providers {
		byProvider[p.Provider] = p
	}
	if agy := byProvider["antigravity"]; agy.BeforeDirs != 50 || agy.AfterDirs != 45 || agy.RemovedDirs != 5 {
		t.Fatalf("antigravity stats = %+v, want before=50 after=45 removed=5", agy)
	}
	if claude := byProvider["claude"]; claude.BeforeDirs != len(recentClaude)+len(olderClaude) ||
		claude.AfterDirs != len(recentClaude) || claude.RemovedDirs != len(olderClaude) {
		t.Fatalf("claude stats = %+v, want before=%d after=%d removed=%d",
			claude, len(recentClaude)+len(olderClaude), len(recentClaude), len(olderClaude))
	}
	for _, dir := range recentAgy {
		if _, err := os.Stat(dir); err != nil {
			t.Fatalf("recent antigravity home was evicted: %s (%v)", dir, err)
		}
	}
	for _, dir := range expiredAgy {
		if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expired antigravity home survived: %s (err=%v)", dir, err)
		}
	}
	for _, dir := range recentClaude {
		if _, err := os.Stat(dir); err != nil {
			t.Fatalf("recent claude home was evicted: %s (%v)", dir, err)
		}
	}
	for _, dir := range olderClaude {
		if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("older claude home beyond MaxDirsPerProvider survived: %s (err=%v)", dir, err)
		}
	}
}

func TestPruneRuntimeHomesEnforcesByteBudgetAndMaxIdleEvenWithRecentProtectAge(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 9, 15, 30, 0, 0, time.UTC)

	// 20 very recent homes (all within 2h <= 24h RecentProtectAge), 10 KiB each = 200 KiB.
	// With MaxBytesPerProvider=60 KiB, byte budget must still evict down to <= 60 KiB (6 dirs)
	// so #599 disk-bloat protection never regresses.
	dirs := make([]string, 20)
	for i := range len(dirs) {
		dirs[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", i+1), 10*1024, now.Add(-time.Duration(20-i)*5*time.Minute))
	}

	report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers:           []string{"antigravity"},
		MaxDirsPerProvider:  4,
		MaxBytesPerProvider: 60 * 1024,
		MaxIdleAge:          7 * 24 * time.Hour,
		MinKeepPerProvider:  2,
		RecentProtectAge:    24 * time.Hour,
		Now:                 func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalAfterDirs != 6 || report.TotalAfterBytes != 60*1024 || report.TotalRemovedDirs != 14 {
		t.Fatalf("byte-budget prune report = %+v, want afterDirs=6 afterBytes=61440 removed=14", report)
	}

	// If MaxIdleAge is shorter than RecentProtectAge, expired dirs must not be protected.
	expiredReport, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers:           []string{"antigravity"},
		MaxDirsPerProvider:  2,
		MaxBytesPerProvider: 2 << 30,
		MaxIdleAge:          10 * time.Minute,
		MinKeepPerProvider:  0,
		RecentProtectAge:    24 * time.Hour,
		Now:                 func() time.Time { return now },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Remaining 6 dirs have ages 5m, 10m, 15m, 20m, 25m, 30m; only 5m and 10m are <= 10m.
	if expiredReport.TotalAfterDirs != 2 || expiredReport.TotalRemovedDirs != 4 {
		t.Fatalf("max-idle precedence report = %+v, want afterDirs=2 removed=4", expiredReport)
	}
}

func TestPruneRuntimeHomesStartupProtectsRecentActiveMultiAgentHomes(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 9, 15, 17, 0, 0, time.UTC)

	t.Run("startup_default_options_preserves_multi_agent_recent_homes", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		// Reproduce Issue #700: daemon restart (active_dirs=0) with 43 recent
		// Antigravity dirs (~43 KiB << 2 GiB) and 54 recent Claude dirs (< 24h old).
		for i := range 43 {
			age := time.Duration(1+(i%11)) * time.Hour
			makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", i+1), 1024, now.Add(-age))
		}
		for i := range 54 {
			age := time.Duration(1+(i%11)) * time.Hour
			makeFakeRuntimeHomeDir(t, root, "claude", fmt.Sprintf("%02x", i+1), 512, now.Add(-age))
		}

		opts := DefaultRuntimeHomePruneOptions()
		opts.Now = func() time.Time { return now }
		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalBeforeDirs != 97 || report.TotalAfterDirs != 97 || report.TotalRemovedDirs != 0 {
			t.Fatalf("startup prune evicted recently active multi-agent homes: %+v", report)
		}
	})

	t.Run("recent_protect_window_shields_above_max_dirs_while_evicting_stale_and_expired", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		recentDirs := make([]string, 30)
		for i := range 30 {
			age := time.Duration(1+(i%12)) * time.Hour
			recentDirs[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", i+1), 1024, now.Add(-age))
		}
		staleOverCap := make([]string, 5)
		for i := range 5 {
			age := time.Duration(36+i*6) * time.Hour // > 24h recent protect, < 7d max idle
			staleOverCap[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", 40+i), 1024, now.Add(-age))
		}
		expired := make([]string, 3)
		for i := range 3 {
			expired[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", 60+i), 1024, now.Add(-10*24*time.Hour))
		}

		report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
			Providers:           []string{"antigravity"},
			MaxDirsPerProvider:  16,
			MaxBytesPerProvider: 100 * 1024,
			MaxIdleAge:          7 * 24 * time.Hour,
			RecentProtectAge:    24 * time.Hour,
			MinKeepPerProvider:  4,
			Now:                 func() time.Time { return now },
		}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalBeforeDirs != 38 || report.TotalAfterDirs != 30 || report.TotalRemovedDirs != 8 {
			t.Fatalf("unexpected report: %+v", report)
		}
		for i, p := range recentDirs {
			if _, err := os.Stat(p); err != nil {
				t.Fatalf("recent dir %d (%s) was evicted: %v", i, p, err)
			}
		}
		for _, p := range append(staleOverCap, expired...) {
			if _, err := os.Lstat(p); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("expected stale/expired dir %s to be evicted, err=%v", p, err)
			}
		}
	})

	t.Run("byte_budget_still_evicts_recent_homes_beyond_min_keep", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		dirs := make([]string, 20)
		for i := range 20 {
			// i=19 is newest (1m old), i=0 is oldest (20m old); all within 24h.
			dirs[i] = makeFakeRuntimeHomeDir(t, root, "antigravity", fmt.Sprintf("%02x", i+1), 2048, now.Add(-time.Duration(20-i)*time.Minute))
		}

		report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
			Providers:           []string{"antigravity"},
			MaxDirsPerProvider:  16,
			MaxBytesPerProvider: 10 * 2048,
			MaxIdleAge:          7 * 24 * time.Hour,
			RecentProtectAge:    24 * time.Hour,
			MinKeepPerProvider:  4,
			Now:                 func() time.Time { return now },
		}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalBeforeDirs != 20 || report.TotalAfterDirs != 10 || report.TotalRemovedDirs != 10 || report.TotalAfterBytes > 10*2048 {
			t.Fatalf("byte budget did not bound recent dirs: %+v", report)
		}
		for i := range 10 {
			if _, err := os.Lstat(dirs[i]); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("expected oldest over-budget dir %d to be evicted, err=%v", i, err)
			}
		}
		for i := 10; i < 20; i++ {
			if _, err := os.Stat(dirs[i]); err != nil {
				t.Fatalf("expected newest within-budget dir %d to survive: %v", i, err)
			}
		}
	})
}

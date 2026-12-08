package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// DefaultRuntimeHomeMaxDirsPerProvider caps idle runtime-home directories
	// retained per provider when LRU pruning runs. Active (locked) homes are
	// never evicted even when active concurrency exceeds this threshold.
	DefaultRuntimeHomeMaxDirsPerProvider = 16
	// DefaultRuntimeHomeMaxBytesPerProvider caps regular-file bytes retained
	// per provider (2 GiB) for unlocked runtime-home directories.
	DefaultRuntimeHomeMaxBytesPerProvider int64 = 2 << 30
	// DefaultRuntimeHomeMaxIdleAge evicts unlocked runtime homes older than
	// 7 days beyond DefaultRuntimeHomeMinKeepPerProvider.
	DefaultRuntimeHomeMaxIdleAge = 7 * 24 * time.Hour
	// DefaultRuntimeHomeMinKeepPerProvider preserves at least this many most
	// recently used homes per provider against age and byte-budget eviction
	// (still bounded by MaxDirsPerProvider when explicitly smaller).
	DefaultRuntimeHomeMinKeepPerProvider = 4

	runtimeHomeLockFile = ".runtime_lock"
)

// Authentication checks cannot make a newly arriving Operation fail its home claim.
var claudeAuthCheckMu sync.Mutex

var ErrRuntimeHomeInUse = errors.New("Runtime home is already in use")

var activeRuntimeHomes = struct {
	sync.Mutex
	paths map[string]struct{}
}{paths: make(map[string]struct{})}

type RuntimeHomeIdentity struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
	AgentID      string `json:"agent_id"`
	ScopeID      string `json:"scope_id"`
	ProviderType string `json:"provider_type"`
}

type RuntimeHome struct {
	Path string
	// ConfigArgs are Codex `-c` overrides the daemon owns for this home (the
	// sandbox policy). They must be added to every Codex launch; they are never
	// written to the home's config.toml.
	ConfigArgs []string
	// ConfigDigest and SkillDigest identify the configuration and Skills the
	// Daemon projected into a Codex home. ModelProvider is the effective
	// model_provider from that projected configuration.
	ConfigDigest  string
	SkillDigest   string
	ModelProvider string
	lock          *os.File
	claimPath     string
	once          sync.Once
}

// userHome is the Computer user's HOME used for `.agents/skills` inheritance;
// empty falls back to the parent of sharedHome. The home's models cache is
// seeded from the other Context homes, the source home and modelsCacheHomes.
func PrepareCodexRuntimeHome(ctx context.Context, root, sharedHome string, identity RuntimeHomeIdentity, codexVersion string, logger *slog.Logger, userHome string, modelsCacheHomes ...string) (*RuntimeHome, error) {
	return PrepareCodexRuntimeHomeForMode(ctx, root, sharedHome, identity, codexVersion, false, logger, userHome, modelsCacheHomes...)
}

// PrepareCodexRuntimeHomeForMode prepares a Codex Runtime home with the
// appropriate sandbox mode for readOnlySweep or standard workspace-write runs.
func PrepareCodexRuntimeHomeForMode(ctx context.Context, root, sharedHome string, identity RuntimeHomeIdentity, codexVersion string, readOnlySweep bool, logger *slog.Logger, userHome string, modelsCacheHomes ...string) (*RuntimeHome, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(sharedHome) || identity.ProviderType != "codex" {
		return nil, errors.New("Codex Runtime home source or identity is invalid")
	}
	home, err := claimRuntimeHome(root, identity)
	if err != nil {
		return nil, err
	}
	projection, err := PrepareCodexHome(home.Path, CodexHomeOptions{
		SharedHome: sharedHome, UserHome: userHome, CodexVersion: codexVersion,
		ReadOnlySweep: readOnlySweep,
		ModelsCache:   &CodexModelsCachePeers{Roots: []string{filepath.Dir(home.Path)}, Homes: modelsCacheHomes},
	}, logger)
	if err != nil {
		_ = home.Close()
		return nil, err
	}
	home.ConfigArgs, home.ConfigDigest, home.SkillDigest, home.ModelProvider = projection.Args, projection.ConfigDigest, projection.SkillDigest, projection.ModelProvider
	if err := ctx.Err(); err != nil {
		_ = home.Close()
		return nil, err
	}
	return home, nil
}

func PrepareClaudeRuntimeHome(ctx context.Context, root string, identity RuntimeHomeIdentity) (*RuntimeHome, error) {
	claudeAuthCheckMu.Lock()
	defer claudeAuthCheckMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if identity.ProviderType != "claude" {
		return nil, errors.New("Claude Runtime home identity is invalid")
	}
	home, err := claimRuntimeHome(root, identity)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(home.Path, "sessions"), 0o700); err != nil {
		_ = home.Close()
		return nil, err
	}
	// The authentication check probes the most recently used homes first.
	now := time.Now()
	if err := os.Chtimes(home.Path, now, now); err != nil {
		_ = home.Close()
		return nil, err
	}
	return home, nil
}

func claimRuntimeHome(root string, identity RuntimeHomeIdentity) (*RuntimeHome, error) {
	if err := validateRuntimeHomeIdentity(root, identity); err != nil {
		return nil, err
	}
	digest, err := runtimeHomeDigest(identity)
	if err != nil {
		return nil, err
	}
	providerRoot := filepath.Join(root, identity.ProviderType)
	if err := privatefs.EnsureDir(providerRoot); err != nil {
		return nil, fmt.Errorf("prepare Runtime home root: %w", err)
	}
	homePath := filepath.Join(providerRoot, digest)
	if err := privatefs.EnsureDir(homePath); err != nil {
		return nil, fmt.Errorf("prepare Runtime home: %w", err)
	}
	return claimRuntimeHomePath(homePath)
}

func touchRuntimeHome(homePath string) {
	if homePath == "" {
		return
	}
	now := time.Now()
	_ = os.Chtimes(homePath, now, now)
}

func claimRuntimeHomePath(homePath string) (*RuntimeHome, error) {
	activeRuntimeHomes.Lock()
	if _, claimed := activeRuntimeHomes.paths[homePath]; claimed {
		activeRuntimeHomes.Unlock()
		return nil, ErrRuntimeHomeInUse
	}
	activeRuntimeHomes.paths[homePath] = struct{}{}
	activeRuntimeHomes.Unlock()
	lock, err := LockRuntimeHome(homePath)
	if err != nil {
		activeRuntimeHomes.Lock()
		delete(activeRuntimeHomes.paths, homePath)
		activeRuntimeHomes.Unlock()
		if errors.Is(err, os.ErrExist) {
			return nil, ErrRuntimeHomeInUse
		}
		return nil, fmt.Errorf("claim Runtime home: %w", err)
	}
	touchRuntimeHome(homePath)
	return &RuntimeHome{Path: homePath, lock: lock, claimPath: homePath}, nil
}

func (h *RuntimeHome) Close() error {
	if h == nil {
		return nil
	}
	h.once.Do(func() {
		touchRuntimeHome(h.claimPath)
		ReleaseRuntimeHomeLock(h.lock)
		h.lock = nil
		activeRuntimeHomes.Lock()
		delete(activeRuntimeHomes.paths, h.claimPath)
		activeRuntimeHomes.Unlock()
	})
	return nil
}

func CodexSourceHome(environment map[string]string) (string, error) {
	value := strings.TrimSpace(environment["CODEX_HOME"])
	if value == "" {
		home := strings.TrimSpace(environment["HOME"])
		if home == "" {
			return "", errors.New("local Codex source home requires HOME or CODEX_HOME")
		}
		value = filepath.Join(home, ".codex")
	}
	absolute, err := filepath.Abs(value)
	if err != nil {
		return "", fmt.Errorf("resolve local Codex source home: %w", err)
	}
	return filepath.Clean(absolute), nil
}

// EnvLookup returns the trimmed value of key in environment, preferring an
// exact key match before falling back to a case-insensitive match.
func EnvLookup(environment map[string]string, key string) string {
	if value, ok := environment[key]; ok {
		return strings.TrimSpace(value)
	}
	for k, value := range environment {
		if strings.EqualFold(k, key) {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

// AntigravitySourceHome resolves the Computer user's native Antigravity store,
// honoring ANTIGRAVITY_APP_DATA_DIR and ANTIGRAVITY_HOME before falling back
// to `<home>/.gemini/antigravity-cli` from environment or the current OS user.
func AntigravitySourceHome(environment map[string]string) (string, error) {
	resolved := AntigravityUserAppDataDir(environment)
	if resolved == "" {
		userHome, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("resolve local Antigravity source home: %w", err)
		}
		userHome = strings.TrimSpace(userHome)
		if userHome == "" {
			return "", errors.New("local Antigravity source home requires HOME or USERPROFILE")
		}
		resolved = filepath.Join(userHome, ".gemini", "antigravity-cli")
	}
	absolute, err := filepath.Abs(resolved)
	if err != nil {
		return "", fmt.Errorf("resolve local Antigravity source home: %w", err)
	}
	return filepath.Clean(absolute), nil
}

func validateRuntimeHomeIdentity(root string, identity RuntimeHomeIdentity) error {
	if !filepath.IsAbs(root) {
		return errors.New("Runtime home root must be absolute")
	}
	if identity.TenantID == "" || identity.OwnerActorID == "" || identity.AgentID == "" ||
		identity.ScopeID == "" || !isSupportedProviderType(identity.ProviderType) {
		return errors.New("Runtime home identity is incomplete")
	}
	return nil
}

func isSupportedProviderType(providerType string) bool {
	switch providerType {
	case "codex", "claude", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes":
		return true
	default:
		return false
	}
}

func runtimeHomeDigest(identity RuntimeHomeIdentity) (string, error) {
	encoded, err := json.Marshal(identity)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:]), nil
}

// RuntimeHomePath resolves the stable owner-scoped Runtime home without
// creating or claiming it. It is used by read-only inspection paths.
func RuntimeHomePath(root string, identity RuntimeHomeIdentity) (string, error) {
	if err := validateRuntimeHomeIdentity(root, identity); err != nil {
		return "", err
	}
	digest, err := runtimeHomeDigest(identity)
	if err != nil {
		return "", err
	}
	providerRoot := filepath.Join(root, identity.ProviderType)
	return filepath.Join(providerRoot, digest), nil
}

// RuntimeHomePruneOptions configures LRU inspection and eviction of isolated
// Runtime home directories under `<state>/runtime-homes/<provider>/<64-hex>`.
type RuntimeHomePruneOptions struct {
	// Providers restricts inspection/pruning to these provider names. Empty
	// inspects every supported provider subdirectory present under root.
	Providers []string
	// MaxDirsPerProvider bounds retained runtime homes per provider (LRU
	// eviction beyond this count). Values <= 0 disable the count limit.
	MaxDirsPerProvider int
	// MaxBytesPerProvider bounds total regular-file bytes retained per provider
	// (LRU eviction beyond this budget). Values <= 0 disable the byte limit.
	MaxBytesPerProvider int64
	// MaxIdleAge evicts unlocked runtime homes whose last-used time is older
	// than Now() - MaxIdleAge. Values <= 0 disable age eviction.
	MaxIdleAge time.Duration
	// MinKeepPerProvider preserves at least this many most-recently-used homes
	// per provider against MaxIdleAge and MaxBytesPerProvider (MaxDirsPerProvider
	// still takes precedence when positive and smaller).
	MinKeepPerProvider int
	// DryRun computes statistics and planned evictions without deleting files.
	DryRun bool
	// BeforeRemove runs immediately before deleting a locked-for-eviction
	// candidate (for example to stop a parked resident bound to homePath). A
	// non-nil error aborts deletion of that candidate and preserves the home.
	BeforeRemove func(provider, homePath string) error
	// Now overrides time.Now for deterministic tests.
	Now func() time.Time
}

// DefaultRuntimeHomePruneOptions returns the standard production LRU bounds
// used during Daemon startup and periodic background sweeps.
func DefaultRuntimeHomePruneOptions() RuntimeHomePruneOptions {
	return RuntimeHomePruneOptions{
		MaxDirsPerProvider:  DefaultRuntimeHomeMaxDirsPerProvider,
		MaxBytesPerProvider: DefaultRuntimeHomeMaxBytesPerProvider,
		MaxIdleAge:          DefaultRuntimeHomeMaxIdleAge,
		MinKeepPerProvider:  DefaultRuntimeHomeMinKeepPerProvider,
	}
}

// ProviderRuntimeHomeStats summarizes directory count and byte occupancy for
// one provider under `<state>/runtime-homes`.
type ProviderRuntimeHomeStats struct {
	Provider       string `json:"provider"`
	BeforeDirs     int    `json:"before_dirs"`
	BeforeBytes    int64  `json:"before_bytes"`
	AfterDirs      int    `json:"after_dirs"`
	AfterBytes     int64  `json:"after_bytes"`
	ActiveDirs     int    `json:"active_dirs"`
	RemovedDirs    int    `json:"removed_dirs"`
	FreedBytes     int64  `json:"freed_bytes"`
	FailedRemovals int    `json:"failed_removals,omitempty"`
}

// RuntimeHomePruneReport captures per-provider and aggregate occupancy and
// eviction totals for one InspectRuntimeHomes or PruneRuntimeHomes pass.
type RuntimeHomePruneReport struct {
	Root             string                     `json:"root"`
	DryRun           bool                       `json:"dry_run"`
	TotalBeforeDirs  int                        `json:"total_before_dirs"`
	TotalBeforeBytes int64                      `json:"total_before_bytes"`
	TotalAfterDirs   int                        `json:"total_after_dirs"`
	TotalAfterBytes  int64                      `json:"total_after_bytes"`
	TotalActiveDirs  int                        `json:"total_active_dirs"`
	TotalRemovedDirs int                        `json:"total_removed_dirs"`
	TotalFreedBytes  int64                      `json:"total_freed_bytes"`
	Providers        []ProviderRuntimeHomeStats `json:"providers"`
}

type runtimeHomeCandidate struct {
	name     string
	path     string
	lastUsed time.Time
	bytes    int64
	active   bool
}

// InspectRuntimeHomes measures directory counts, active locks, and byte totals
// under root without removing any directory.
func InspectRuntimeHomes(root string, providers ...string) (RuntimeHomePruneReport, error) {
	return PruneRuntimeHomes(root, RuntimeHomePruneOptions{
		Providers: providers,
		DryRun:    true,
	}, nil)
}

// PruneRuntimeHomes inspects and evicts unlocked, least-recently-used isolated
// Runtime home directories (`<root>/<provider>/<64-hex>`) according to opts.
// Currently active homes (tracked in-process or holding `.runtime_lock`) are
// never removed, symlinks are never followed, and non-hex entries are ignored.
func PruneRuntimeHomes(root string, opts RuntimeHomePruneOptions, logger *slog.Logger) (RuntimeHomePruneReport, error) {
	if !filepath.IsAbs(root) {
		return RuntimeHomePruneReport{}, errors.New("Runtime home root must be absolute")
	}
	cleanRoot := filepath.Clean(root)
	report := RuntimeHomePruneReport{Root: cleanRoot, DryRun: opts.DryRun}
	rootInfo, err := os.Lstat(cleanRoot)
	if errors.Is(err, fs.ErrNotExist) {
		return report, nil
	}
	if err != nil {
		return RuntimeHomePruneReport{}, fmt.Errorf("stat Runtime home root: %w", err)
	}
	if !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return RuntimeHomePruneReport{}, errors.New("Runtime home root must be a real directory")
	}

	providers, err := resolvePruneProviders(cleanRoot, opts.Providers)
	if err != nil {
		return RuntimeHomePruneReport{}, err
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()

	for _, provider := range providers {
		providerRoot := filepath.Join(cleanRoot, provider)
		stats := pruneProviderRuntimeHomes(provider, providerRoot, opts, now, logger)
		report.Providers = append(report.Providers, stats)
		report.TotalBeforeDirs += stats.BeforeDirs
		report.TotalBeforeBytes += stats.BeforeBytes
		report.TotalAfterDirs += stats.AfterDirs
		report.TotalAfterBytes += stats.AfterBytes
		report.TotalActiveDirs += stats.ActiveDirs
		report.TotalRemovedDirs += stats.RemovedDirs
		report.TotalFreedBytes += stats.FreedBytes
		if logger != nil && (stats.BeforeDirs > 0 || stats.RemovedDirs > 0) {
			logger.Info("runtime_homes.provider_usage",
				"provider", stats.Provider,
				"dry_run", opts.DryRun,
				"before_dirs", stats.BeforeDirs,
				"before_bytes", stats.BeforeBytes,
				"dirs", stats.AfterDirs,
				"bytes", stats.AfterBytes,
				"active_dirs", stats.ActiveDirs,
				"removed_dirs", stats.RemovedDirs,
				"freed_bytes", stats.FreedBytes,
				"failed_removals", stats.FailedRemovals,
			)
		}
	}
	if logger != nil && (report.TotalBeforeDirs > 0 || report.TotalRemovedDirs > 0) {
		logger.Info("runtime_homes.usage",
			"root", report.Root,
			"dry_run", opts.DryRun,
			"before_dirs", report.TotalBeforeDirs,
			"before_bytes", report.TotalBeforeBytes,
			"total_dirs", report.TotalAfterDirs,
			"total_bytes", report.TotalAfterBytes,
			"active_dirs", report.TotalActiveDirs,
			"removed_dirs", report.TotalRemovedDirs,
			"freed_bytes", report.TotalFreedBytes,
		)
	}
	return report, nil
}

func resolvePruneProviders(root string, requested []string) ([]string, error) {
	if len(requested) > 0 {
		out := make([]string, 0, len(requested))
		for _, raw := range requested {
			name := strings.TrimSpace(raw)
			if name == "" {
				continue
			}
			if !isSupportedProviderType(name) {
				return nil, fmt.Errorf("unsupported Runtime home provider %q", name)
			}
			if !slices.Contains(out, name) {
				out = append(out, name)
			}
		}
		slices.Sort(out)
		return out, nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, fmt.Errorf("read Runtime home root: %w", err)
	}
	var out []string
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
			continue
		}
		if isSupportedProviderType(entry.Name()) {
			out = append(out, entry.Name())
		}
	}
	slices.Sort(out)
	return out, nil
}

func isRuntimeHomeDigestName(name string) bool {
	if len(name) != 64 {
		return false
	}
	for i := range len(name) {
		c := name[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func runtimeHomeLastUsed(homePath string, dirInfo fs.FileInfo) time.Time {
	latest := dirInfo.ModTime()
	for _, rel := range []string{
		runtimeHomeLockFile,
		"acp.log",
		filepath.Join("gemini", "antigravity-cli", antigravityOAuthTokenFile),
		filepath.Join("gemini", "antigravity-cli", antigravityAuthSourceFile),
	} {
		if info, err := os.Lstat(filepath.Join(homePath, rel)); err == nil && info.ModTime().After(latest) {
			latest = info.ModTime()
		}
	}
	return latest
}

func isRuntimeHomeActive(homePath string) bool {
	activeRuntimeHomes.Lock()
	_, inProcess := activeRuntimeHomes.paths[homePath]
	activeRuntimeHomes.Unlock()
	if inProcess {
		return true
	}
	lockPath := filepath.Join(homePath, runtimeHomeLockFile)
	if info, err := os.Lstat(lockPath); errors.Is(err, fs.ErrNotExist) {
		return false
	} else if err != nil || !info.Mode().IsRegular() {
		return true
	}
	lock, acquired, err := privatefs.AcquireLock(lockPath)
	if err != nil || !acquired {
		return true
	}
	privatefs.ReleaseLock(lock)
	return false
}

func pruneProviderRuntimeHomes(
	provider, providerRoot string,
	opts RuntimeHomePruneOptions,
	now time.Time,
	logger *slog.Logger,
) ProviderRuntimeHomeStats {
	stats := ProviderRuntimeHomeStats{Provider: provider}
	info, err := os.Lstat(providerRoot)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return stats
	}
	entries, err := os.ReadDir(providerRoot)
	if err != nil {
		return stats
	}
	var active []runtimeHomeCandidate
	var idle []runtimeHomeCandidate
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() || !isRuntimeHomeDigestName(entry.Name()) {
			continue
		}
		homePath := filepath.Join(providerRoot, entry.Name())
		dirInfo, statErr := os.Lstat(homePath)
		if statErr != nil || !dirInfo.IsDir() || dirInfo.Mode()&os.ModeSymlink != 0 {
			continue
		}
		candidate := runtimeHomeCandidate{
			name:     entry.Name(),
			path:     homePath,
			lastUsed: runtimeHomeLastUsed(homePath, dirInfo),
			bytes:    regularFileBytes(homePath),
			active:   isRuntimeHomeActive(homePath),
		}
		stats.BeforeDirs++
		stats.BeforeBytes += candidate.bytes
		if candidate.active {
			stats.ActiveDirs++
			active = append(active, candidate)
		} else {
			idle = append(idle, candidate)
		}
	}
	slices.SortFunc(idle, func(a, b runtimeHomeCandidate) int {
		if a.lastUsed.After(b.lastUsed) {
			return -1
		}
		if a.lastUsed.Before(b.lastUsed) {
			return 1
		}
		return strings.Compare(a.name, b.name)
	})

	keptDirs := len(active)
	var keptBytes int64
	for _, c := range active {
		keptBytes += c.bytes
	}
	var evict []runtimeHomeCandidate
	for _, c := range idle {
		switch {
		case opts.MaxDirsPerProvider > 0 && keptDirs >= opts.MaxDirsPerProvider:
			evict = append(evict, c)
		case opts.MinKeepPerProvider > 0 && keptDirs < opts.MinKeepPerProvider:
			keptDirs++
			keptBytes += c.bytes
		case opts.MaxIdleAge > 0 && now.Sub(c.lastUsed) > opts.MaxIdleAge:
			evict = append(evict, c)
		case opts.MaxBytesPerProvider > 0 && keptBytes+c.bytes > opts.MaxBytesPerProvider:
			evict = append(evict, c)
		default:
			keptDirs++
			keptBytes += c.bytes
		}
	}

	stats.AfterDirs = stats.BeforeDirs
	stats.AfterBytes = stats.BeforeBytes
	for _, c := range evict {
		if opts.DryRun {
			stats.RemovedDirs++
			stats.FreedBytes += c.bytes
			stats.AfterDirs--
			stats.AfterBytes -= c.bytes
			continue
		}
		removed, activeNow, removeErr := evictRuntimeHomeDir(provider, c.path, opts.BeforeRemove)
		if activeNow {
			stats.ActiveDirs++
			continue
		}
		if removeErr != nil {
			stats.FailedRemovals++
			if logger != nil {
				logger.Warn("runtime_homes.remove_failed", "provider", provider, "path", c.path, "error", removeErr)
			}
			continue
		}
		if removed {
			stats.RemovedDirs++
			stats.FreedBytes += c.bytes
			stats.AfterDirs--
			stats.AfterBytes -= c.bytes
		}
	}
	return stats
}

func evictRuntimeHomeDir(provider, homePath string, beforeRemove func(provider, homePath string) error) (removed bool, active bool, err error) {
	activeRuntimeHomes.Lock()
	if _, claimed := activeRuntimeHomes.paths[homePath]; claimed {
		activeRuntimeHomes.Unlock()
		return false, true, nil
	}
	activeRuntimeHomes.paths[homePath] = struct{}{}
	activeRuntimeHomes.Unlock()
	defer func() {
		activeRuntimeHomes.Lock()
		delete(activeRuntimeHomes.paths, homePath)
		activeRuntimeHomes.Unlock()
	}()

	info, statErr := os.Lstat(homePath)
	if errors.Is(statErr, fs.ErrNotExist) {
		return false, false, nil
	}
	if statErr != nil {
		return false, false, statErr
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, false, errors.New("Runtime home path is not a real directory")
	}

	lock, lockErr := LockRuntimeHome(homePath)
	if lockErr != nil {
		if errors.Is(lockErr, os.ErrExist) {
			return false, true, nil
		}
		return false, false, lockErr
	}
	lockReleased := false
	releaseLock := func() {
		if !lockReleased {
			ReleaseRuntimeHomeLock(lock)
			lockReleased = true
		}
	}
	defer releaseLock()

	if beforeRemove != nil {
		if err := beforeRemove(provider, homePath); err != nil {
			return false, true, nil
		}
	}

	entries, err := os.ReadDir(homePath)
	if err != nil {
		return false, false, err
	}
	for _, entry := range entries {
		if entry.Name() == runtimeHomeLockFile {
			continue
		}
		child := filepath.Join(homePath, entry.Name())
		if err := os.RemoveAll(child); err != nil {
			if runtime.GOOS == "windows" {
				return false, false, err
			}
			makeOwnerWritable(child)
			if retryErr := os.RemoveAll(child); retryErr != nil {
				return false, false, retryErr
			}
		}
	}
	// Release the flock before unlinking the lock file and root directory so
	// Windows does not reject deletion of an open handle. The in-process
	// activeRuntimeHomes reservation remains held until this function returns.
	releaseLock()
	lockPath := filepath.Join(homePath, runtimeHomeLockFile)
	if err := os.Remove(lockPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, false, err
	}
	if err := os.Remove(homePath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, false, err
	}
	return true, false, nil
}

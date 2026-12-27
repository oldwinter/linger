package workspace

import (
	"context"
	"crypto/rand"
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
	// Sized for multi-Agent / multi-Room workspaces so daemon restarts do not
	// evict active sessions; recently used homes within RecentProtectAge are
	// additionally protected from count-only eviction while under MaxBytes.
	DefaultRuntimeHomeMaxDirsPerProvider = 128
	// DefaultRuntimeHomeMaxBytesPerProvider caps regular-file bytes retained
	// per provider (2 GiB) for unlocked runtime-home directories.
	DefaultRuntimeHomeMaxBytesPerProvider int64 = 2 << 30
	// DefaultRuntimeHomeMaxIdleAge evicts unlocked runtime homes older than
	// 7 days beyond DefaultRuntimeHomeMinKeepPerProvider.
	DefaultRuntimeHomeMaxIdleAge = 7 * 24 * time.Hour
	// DefaultRuntimeHomeRecentProtectAge shields recently active runtime homes
	// (used within the last 24 hours) from count-only MaxDirsPerProvider
	// eviction while total provider bytes stay within MaxBytesPerProvider.
	DefaultRuntimeHomeRecentProtectAge = 24 * time.Hour
	// DefaultRuntimeHomeMinKeepPerProvider preserves at least this many most
	// recently used homes per provider against age and byte-budget eviction
	// (still bounded by MaxDirsPerProvider when explicitly smaller).
	DefaultRuntimeHomeMinKeepPerProvider = 4

	runtimeHomeLockFile         = ".runtime_lock"
	runtimeHomeResidentLockFile = ".resident_lock"
	runtimeHomeEvictingPrefix   = ".evicting-"
)

// Authentication checks cannot make a newly arriving Operation fail its home claim.
var claudeAuthCheckMu sync.Mutex

var (
	// ErrRuntimeHomeInUse reports that another active Operation or eviction
	// currently owns the requested Runtime home directory.
	ErrRuntimeHomeInUse     = errors.New("Runtime home is already in use")
	errStaleRuntimeHomeLock = errors.New("Runtime home lock was replaced during acquisition")
)

type runtimeHomeState struct {
	evicting bool
	done     chan struct{}
	sweep    *codexSweepClaim
}

type residentHomeLease struct {
	refs int
	lock *os.File
}

var (
	// residentLeaseMu serializes acquisition and final release of per-home
	// `.resident_lock` OS locks. Lock order: residentLeaseMu -> runtimeHomeMu.
	residentLeaseMu      sync.Mutex
	runtimeHomeMu        sync.Mutex
	runtimeHomeStates    = make(map[string]*runtimeHomeState)
	residentRuntimeHomes = make(map[string]*residentHomeLease)
)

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
	onClose       []func()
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
	return PrepareCodexRuntimeHomeForWorkingDir(ctx, root, sharedHome, identity, codexVersion, readOnlySweep, "", logger, userHome, modelsCacheHomes...)
}

// PrepareCodexRuntimeHomeForWorkingDir prepares a Codex Runtime home while
// passing the session's working directory so repo-visible root checks align
// with Codex CLI's cwd discovery rules (project_root_markers=[]).
func PrepareCodexRuntimeHomeForWorkingDir(ctx context.Context, root, sharedHome string, identity RuntimeHomeIdentity, codexVersion string, readOnlySweep bool, workingDirectory string, logger *slog.Logger, userHome string, modelsCacheHomes ...string) (*RuntimeHome, error) {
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
	if runtime.GOOS == "darwin" && readOnlySweep {
		if err := home.prepareCodexSweep(identity, logger); err != nil {
			_ = home.Close()
			return nil, fmt.Errorf("prepare Codex sweep home: %w", err)
		}
	}
	projection, err := PrepareCodexHome(home.Path, CodexHomeOptions{
		SharedHome: sharedHome, UserHome: userHome, CodexVersion: codexVersion,
		WorkingDirectory: workingDirectory,
		ReadOnlySweep:    readOnlySweep,
		ModelsCache:      &CodexModelsCachePeers{Roots: []string{filepath.Dir(home.Path)}, Homes: modelsCacheHomes},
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
	return claimRuntimeHomePathWithCreate(homePath, true)
}

func touchRuntimeHome(homePath string) {
	if homePath == "" {
		return
	}
	now := time.Now()
	_ = os.Chtimes(homePath, now, now)
}

func acquireVerifiedHomeLock(homePath, lockFileName string) (*os.File, error) {
	lockPath := filepath.Join(homePath, lockFileName)
	file, acquired, err := privatefs.AcquireLock(lockPath)
	if err != nil {
		return nil, err
	}
	if !acquired {
		return nil, os.ErrExist
	}
	fdInfo, fdErr := file.Stat()
	pathInfo, pathErr := os.Lstat(lockPath)
	if fdErr != nil || pathErr != nil || !pathInfo.Mode().IsRegular() || !os.SameFile(fdInfo, pathInfo) {
		privatefs.ReleaseLock(file)
		if errors.Is(pathErr, fs.ErrNotExist) {
			return nil, fs.ErrNotExist
		}
		return nil, errStaleRuntimeHomeLock
	}
	homeInfo, homeErr := os.Lstat(homePath)
	if homeErr != nil || !homeInfo.IsDir() || homeInfo.Mode()&os.ModeSymlink != 0 {
		privatefs.ReleaseLock(file)
		if errors.Is(homeErr, fs.ErrNotExist) {
			return nil, fs.ErrNotExist
		}
		return nil, errStaleRuntimeHomeLock
	}
	return file, nil
}

func claimRuntimeHomePath(homePath string) (*RuntimeHome, error) {
	return claimRuntimeHomePathWithCreate(homePath, false)
}

func claimRuntimeHomePathWithCreate(homePath string, create bool) (*RuntimeHome, error) {
	homePath = filepath.Clean(homePath)
	// Reserve homePath in-process before calling EnsureDir so concurrent
	// periodic eviction cannot race between directory creation and lock claim.
	for {
		runtimeHomeMu.Lock()
		if state, claimed := runtimeHomeStates[homePath]; claimed {
			if state.evicting && create {
				done := state.done
				runtimeHomeMu.Unlock()
				<-done
				continue
			}
			runtimeHomeMu.Unlock()
			return nil, ErrRuntimeHomeInUse
		}
		runtimeHomeStates[homePath] = &runtimeHomeState{evicting: false}
		runtimeHomeMu.Unlock()
		break
	}

	releaseReservation := func() {
		runtimeHomeMu.Lock()
		delete(runtimeHomeStates, homePath)
		runtimeHomeMu.Unlock()
	}

	const crossProcessRetryBudget = 300 * time.Millisecond
	deadline := time.Now().Add(crossProcessRetryBudget)
	backoff := 2 * time.Millisecond
	sleepBackoff := func() bool {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(backoff)
		if backoff < 15*time.Millisecond {
			backoff *= 2
		}
		return true
	}

	for {
		if create {
			if err := privatefs.EnsureDir(homePath); err != nil {
				if (errors.Is(err, fs.ErrNotExist) || (runtime.GOOS == "windows" && errors.Is(err, fs.ErrPermission))) && sleepBackoff() {
					continue
				}
				releaseReservation()
				return nil, fmt.Errorf("prepare Runtime home: %w", err)
			}
		} else {
			info, err := os.Lstat(homePath)
			if err != nil {
				releaseReservation()
				return nil, fmt.Errorf("claim Runtime home: %w", err)
			}
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				releaseReservation()
				return nil, errors.New("Runtime home path is not a real directory")
			}
		}

		dirBefore, _ := os.Lstat(homePath)
		lock, err := acquireVerifiedHomeLock(homePath, runtimeHomeLockFile)
		if err == nil {
			touchRuntimeHome(homePath)
			return &RuntimeHome{Path: homePath, lock: lock, claimPath: homePath}, nil
		}

		if create {
			// If another process evicted/renamed homePath while opening or
			// verifying .runtime_lock (e.g., Nlink dropped to 0 before fstat,
			// or Darwin APFS returned EINVAL on open(O_CREAT) as the parent
			// vnode was torn down), retry claiming a freshly created homePath.
			dirAfter, statErr := os.Lstat(homePath)
			if errors.Is(statErr, fs.ErrNotExist) || (dirBefore != nil && statErr == nil && !os.SameFile(dirBefore, dirAfter)) {
				if time.Now().Before(deadline) {
					continue
				}
			}
			if errors.Is(err, fs.ErrNotExist) || errors.Is(err, errStaleRuntimeHomeLock) || errors.Is(err, os.ErrExist) || (runtime.GOOS == "windows" && errors.Is(err, fs.ErrPermission)) {
				if sleepBackoff() {
					continue
				}
			}
		}

		releaseReservation()
		if errors.Is(err, os.ErrExist) || errors.Is(err, errStaleRuntimeHomeLock) {
			return nil, ErrRuntimeHomeInUse
		}
		return nil, fmt.Errorf("claim Runtime home: %w", err)
	}
}

// IsManagedRuntimeHomePath reports whether homePath matches the isolated
// `<root>/<provider>/<64-hex>` layout inspected and pruned by PruneRuntimeHomes.
func IsManagedRuntimeHomePath(homePath string) bool {
	trimmed := strings.TrimSpace(homePath)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return false
	}
	clean := filepath.Clean(trimmed)
	provider := filepath.Base(filepath.Dir(clean))
	return isSupportedProviderType(provider) && isRuntimeHomeDigestName(filepath.Base(clean))
}

// RetainManagedRuntimeHomeResident acquires a reference-counted OS lock on
// `<homePath>/.resident_lock` when homePath is a managed runtime-home directory,
// protecting live parked or retiring residents from both periodic and external
// CLI `runtime-homes prune` sweeps without blocking subsequent Operation claims
// on `.runtime_lock`. For non-managed directories it returns (nil, nil).
func RetainManagedRuntimeHomeResident(homePath string) (func(), error) {
	if !IsManagedRuntimeHomePath(homePath) {
		return nil, nil
	}
	return RetainRuntimeHomeResident(homePath)
}

// RetainRuntimeHomeResident acquires a reference-counted `.resident_lock` OS
// flock on homePath until the returned idempotent release callback is called.
func RetainRuntimeHomeResident(homePath string) (func(), error) {
	trimmed := strings.TrimSpace(homePath)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return nil, errors.New("Runtime home path must be absolute")
	}
	clean := filepath.Clean(trimmed)

	residentLeaseMu.Lock()
	defer residentLeaseMu.Unlock()

	runtimeHomeMu.Lock()
	if lease := residentRuntimeHomes[clean]; lease != nil && lease.refs > 0 {
		lease.refs++
		runtimeHomeMu.Unlock()
		return newResidentHomeRelease(clean), nil
	}
	if state := runtimeHomeStates[clean]; state != nil && state.evicting {
		runtimeHomeMu.Unlock()
		return nil, ErrRuntimeHomeInUse
	}
	runtimeHomeMu.Unlock()

	lock, err := acquireVerifiedHomeLock(clean, runtimeHomeResidentLockFile)
	if err != nil {
		if errors.Is(err, os.ErrExist) || errors.Is(err, errStaleRuntimeHomeLock) {
			return nil, ErrRuntimeHomeInUse
		}
		return nil, err
	}

	runtimeHomeMu.Lock()
	if existing := residentRuntimeHomes[clean]; existing != nil && existing.refs > 0 {
		existing.refs++
		runtimeHomeMu.Unlock()
		privatefs.ReleaseLock(lock)
		return newResidentHomeRelease(clean), nil
	}
	residentRuntimeHomes[clean] = &residentHomeLease{refs: 1, lock: lock}
	runtimeHomeMu.Unlock()
	return newResidentHomeRelease(clean), nil
}

func newResidentHomeRelease(homePath string) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			residentLeaseMu.Lock()
			defer residentLeaseMu.Unlock()

			var toClose *os.File
			runtimeHomeMu.Lock()
			if lease := residentRuntimeHomes[homePath]; lease != nil {
				lease.refs--
				if lease.refs <= 0 {
					toClose = lease.lock
					delete(residentRuntimeHomes, homePath)
				}
			}
			runtimeHomeMu.Unlock()
			if toClose != nil {
				touchRuntimeHome(homePath)
				privatefs.ReleaseLock(toClose)
			}
		})
	}
}

func (h *RuntimeHome) Close() error {
	if h == nil {
		return nil
	}
	h.once.Do(func() {
		for i := len(h.onClose) - 1; i >= 0; i-- {
			if h.onClose[i] != nil {
				h.onClose[i]()
			}
		}
		h.onClose = nil
		touchRuntimeHome(h.claimPath)
		ReleaseRuntimeHomeLock(h.lock)
		h.lock = nil
		runtimeHomeMu.Lock()
		delete(runtimeHomeStates, h.claimPath)
		runtimeHomeMu.Unlock()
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
	case "codex", "claude", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh":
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
	// RecentProtectAge shields unlocked runtime homes used within
	// Now() - RecentProtectAge from MaxDirsPerProvider count-only eviction
	// while the provider remains within MaxBytesPerProvider and MaxIdleAge.
	// Values <= 0 disable recent-activity protection beyond MaxDirsPerProvider.
	RecentProtectAge time.Duration
	// MinKeepPerProvider preserves at least this many most-recently-used homes
	// per provider against MaxIdleAge and MaxBytesPerProvider (MaxDirsPerProvider
	// still takes precedence when positive and smaller and outside RecentProtectAge).
	MinKeepPerProvider int
	// BloatTrimIdleAge enables safe in-home trimming of disposable bloat
	// (Codex `logs_<N>.sqlite*`, Antigravity `brain/*/scratch/` and oversized
	// `acp.log`, plus stale `runner-diagnostics.log`) on unlocked idle homes
	// that have been idle for at least this duration before evaluating byte
	// budgets. Values <= 0 disable in-home bloat trimming.
	BloatTrimIdleAge time.Duration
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
		RecentProtectAge:    DefaultRuntimeHomeRecentProtectAge,
		MinKeepPerProvider:  DefaultRuntimeHomeMinKeepPerProvider,
		BloatTrimIdleAge:    DefaultRuntimeHomeBloatTrimAge,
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
	TrimmedDirs    int    `json:"trimmed_dirs,omitempty"`
	TrimmedBytes   int64  `json:"trimmed_bytes,omitempty"`
	FreedBytes     int64  `json:"freed_bytes"`
	FailedRemovals int    `json:"failed_removals,omitempty"`
}

// RuntimeHomePruneReport captures per-provider and aggregate occupancy and
// eviction totals for one InspectRuntimeHomes or PruneRuntimeHomes pass.
type RuntimeHomePruneReport struct {
	Root              string                     `json:"root"`
	DryRun            bool                       `json:"dry_run"`
	TotalBeforeDirs   int                        `json:"total_before_dirs"`
	TotalBeforeBytes  int64                      `json:"total_before_bytes"`
	TotalAfterDirs    int                        `json:"total_after_dirs"`
	TotalAfterBytes   int64                      `json:"total_after_bytes"`
	TotalActiveDirs   int                        `json:"total_active_dirs"`
	TotalRemovedDirs  int                        `json:"total_removed_dirs"`
	TotalTrimmedDirs  int                        `json:"total_trimmed_dirs,omitempty"`
	TotalTrimmedBytes int64                      `json:"total_trimmed_bytes,omitempty"`
	TotalFreedBytes   int64                      `json:"total_freed_bytes"`
	Providers         []ProviderRuntimeHomeStats `json:"providers"`
}

type runtimeHomeCandidate struct {
	name               string
	path               string
	dirInfo            fs.FileInfo
	lastUsed           time.Time
	bytes              int64
	active             bool
	hadDisposableBloat bool
}

// InspectRuntimeHomes measures directory counts, active locks, and byte totals
// under root without removing or trimming any files.
func InspectRuntimeHomes(root string, providers ...string) (RuntimeHomePruneReport, error) {
	return pruneRuntimeHomes(context.Background(), root, RuntimeHomePruneOptions{
		Providers: providers,
		DryRun:    true,
	}, nil, true)
}

// PruneRuntimeHomes inspects and evicts unlocked, least-recently-used isolated
// Runtime home directories (`<root>/<provider>/<64-hex>`) according to opts.
// Currently active homes (tracked in-process or holding `.runtime_lock`) are
// never removed, symlinks are never followed, and non-hex entries are ignored.
func PruneRuntimeHomes(root string, opts RuntimeHomePruneOptions, logger *slog.Logger) (RuntimeHomePruneReport, error) {
	return PruneRuntimeHomesContext(context.Background(), root, opts, logger)
}

// PruneRuntimeHomesContext behaves like PruneRuntimeHomes while honoring ctx
// cancellation between providers and directory entries so daemon shutdown never
// blocks on large prune passes.
func PruneRuntimeHomesContext(ctx context.Context, root string, opts RuntimeHomePruneOptions, logger *slog.Logger) (RuntimeHomePruneReport, error) {
	return pruneRuntimeHomes(ctx, root, opts, logger, false)
}

func pruneRuntimeHomes(ctx context.Context, root string, opts RuntimeHomePruneOptions, logger *slog.Logger, inspectOnly bool) (RuntimeHomePruneReport, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !filepath.IsAbs(root) {
		return RuntimeHomePruneReport{}, errors.New("Runtime home root must be absolute")
	}
	cleanRoot := filepath.Clean(root)
	report := RuntimeHomePruneReport{Root: cleanRoot, DryRun: opts.DryRun}
	if err := ctx.Err(); err != nil {
		return report, err
	}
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
		if err := ctx.Err(); err != nil {
			return report, err
		}
		providerRoot := filepath.Join(cleanRoot, provider)
		stats := pruneProviderRuntimeHomes(ctx, provider, providerRoot, opts, now, logger, inspectOnly)
		report.Providers = append(report.Providers, stats)
		report.TotalBeforeDirs += stats.BeforeDirs
		report.TotalBeforeBytes += stats.BeforeBytes
		report.TotalAfterDirs += stats.AfterDirs
		report.TotalAfterBytes += stats.AfterBytes
		report.TotalActiveDirs += stats.ActiveDirs
		report.TotalRemovedDirs += stats.RemovedDirs
		report.TotalTrimmedDirs += stats.TrimmedDirs
		report.TotalTrimmedBytes += stats.TrimmedBytes
		report.TotalFreedBytes += stats.FreedBytes
		if logger != nil && (stats.BeforeDirs > 0 || stats.RemovedDirs > 0 || stats.TrimmedDirs > 0) {
			logger.Info("runtime_homes.provider_usage",
				"provider", stats.Provider,
				"dry_run", opts.DryRun,
				"before_dirs", stats.BeforeDirs,
				"before_bytes", stats.BeforeBytes,
				"dirs", stats.AfterDirs,
				"bytes", stats.AfterBytes,
				"active_dirs", stats.ActiveDirs,
				"removed_dirs", stats.RemovedDirs,
				"trimmed_dirs", stats.TrimmedDirs,
				"trimmed_bytes", stats.TrimmedBytes,
				"freed_bytes", stats.FreedBytes,
				"failed_removals", stats.FailedRemovals,
			)
		}
		if err := ctx.Err(); err != nil {
			return report, err
		}
	}
	if logger != nil && (report.TotalBeforeDirs > 0 || report.TotalRemovedDirs > 0 || report.TotalTrimmedDirs > 0) {
		logger.Info("runtime_homes.usage",
			"root", report.Root,
			"dry_run", opts.DryRun,
			"before_dirs", report.TotalBeforeDirs,
			"before_bytes", report.TotalBeforeBytes,
			"total_dirs", report.TotalAfterDirs,
			"total_bytes", report.TotalAfterBytes,
			"active_dirs", report.TotalActiveDirs,
			"removed_dirs", report.TotalRemovedDirs,
			"trimmed_dirs", report.TotalTrimmedDirs,
			"trimmed_bytes", report.TotalTrimmedBytes,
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
	scan, err := scanRuntimeHome(homePath)
	if err != nil {
		return dirInfo.ModTime()
	}
	return scan.lastUsed
}

// isLockFileHeld probes whether lockPath exists and is currently locked
// without passing O_CREAT so probing never resurrects a lock file during
// concurrent eviction.
func isLockFileHeld(lockPath string) bool {
	info, err := os.Lstat(lockPath)
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if err != nil || !info.Mode().IsRegular() || isSymlinkOrIrregular(info) {
		return true
	}
	dirRoot, err := os.OpenRoot(filepath.Dir(lockPath))
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if err != nil {
		return true
	}
	defer func() { _ = dirRoot.Close() }()

	file, err := dirRoot.OpenFile(filepath.Base(lockPath), os.O_RDWR, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if err != nil {
		return true
	}
	if err := privatefs.CheckFile(file, "file", false); err != nil {
		_ = file.Close()
		return true
	}
	acquired, lockErr := privatefs.TryLock(file)
	privatefs.ReleaseLock(file)
	return lockErr != nil || !acquired
}

func isRuntimeHomeActive(homePath string) bool {
	clean := filepath.Clean(homePath)
	runtimeHomeMu.Lock()
	_, inProcess := runtimeHomeStates[clean]
	resLease := residentRuntimeHomes[clean]
	hasResident := resLease != nil && resLease.refs > 0
	runtimeHomeMu.Unlock()
	if inProcess || hasResident {
		return true
	}
	if isLockFileHeld(filepath.Join(clean, runtimeHomeLockFile)) {
		return true
	}
	return isLockFileHeld(filepath.Join(clean, runtimeHomeResidentLockFile))
}

func sweepAbandonedEvictionDir(dir string) {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return
	}
	if isLockFileHeld(filepath.Join(dir, runtimeHomeLockFile)) ||
		isLockFileHeld(filepath.Join(dir, runtimeHomeResidentLockFile)) {
		return
	}
	_ = removeDirTree(dir)
}

func randomRuntimeHomeSuffix() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(raw[:])
}

// makeDirsOwnerWritable restores owner rwx permission strictly on verified
// non-symlink directories (never on file leaves) so Unix whole-home eviction
// never mutates permissions on hard-linked files outside the runtime home.
func makeDirsOwnerWritable(root string) {
	info, err := os.Lstat(root)
	if err != nil || isSymlinkOrIrregular(info) || !info.IsDir() {
		return
	}
	_ = os.Chmod(root, 0o700) //nolint:gosec // owner-only directory mode before removal
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		if entry.IsDir() {
			makeDirsOwnerWritable(filepath.Join(root, entry.Name()))
		}
	}
}

func removeDirTree(dir string) error {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		child := filepath.Join(dir, entry.Name())
		if err := os.RemoveAll(child); err != nil {
			if runtime.GOOS == "windows" {
				return err
			}
			makeDirsOwnerWritable(child)
			if retryErr := os.RemoveAll(child); retryErr != nil {
				return retryErr
			}
		}
	}
	if err := os.Remove(dir); err != nil && !errors.Is(err, fs.ErrNotExist) {
		if runtime.GOOS == "windows" {
			return err
		}
		_ = os.Chmod(dir, 0o700) //nolint:gosec // owner-only directory mode before removal
		if retryErr := os.Remove(dir); retryErr != nil && !errors.Is(retryErr, fs.ErrNotExist) {
			return retryErr
		}
	}
	return nil
}

type evictPlanEntry struct {
	candidate    runtimeHomeCandidate
	evictByAge   bool
	evictByCount bool
	evictByBytes bool
}

type evictHomeResult struct {
	removed         bool
	active          bool
	aborted         bool
	hasMeasuredSize bool
	measuredBytes   int64
	freedBytes      int64
}

func pruneProviderRuntimeHomes(
	ctx context.Context,
	provider, providerRoot string,
	opts RuntimeHomePruneOptions,
	now time.Time,
	logger *slog.Logger,
	inspectOnly bool,
) ProviderRuntimeHomeStats {
	stats := ProviderRuntimeHomeStats{Provider: provider}
	if ctx.Err() != nil {
		return stats
	}
	info, err := os.Lstat(providerRoot)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return stats
	}
	entries, err := os.ReadDir(providerRoot)
	if err != nil {
		return stats
	}
	var active []runtimeHomeCandidate
	var idle, protectedRefreshed []runtimeHomeCandidate
	for _, entry := range entries {
		if ctx.Err() != nil {
			stats.AfterDirs = stats.BeforeDirs
			stats.AfterBytes = stats.BeforeBytes
			return stats
		}
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
			continue
		}
		if strings.HasPrefix(entry.Name(), runtimeHomeEvictingPrefix) {
			if !opts.DryRun {
				sweepAbandonedEvictionDir(filepath.Join(providerRoot, entry.Name()))
			}
			continue
		}
		if !isRuntimeHomeDigestName(entry.Name()) {
			continue
		}
		homePath := filepath.Join(providerRoot, entry.Name())
		scan, scanErr := scanRuntimeHome(homePath)
		if scanErr != nil {
			continue
		}
		candidate := runtimeHomeCandidate{
			name:               entry.Name(),
			path:               homePath,
			dirInfo:            scan.dirInfo,
			lastUsed:           scan.lastUsed,
			bytes:              scan.bytes,
			active:             isRuntimeHomeActive(homePath),
			hadDisposableBloat: scan.hasDisposableBloat,
		}
		stats.BeforeDirs++
		stats.BeforeBytes += candidate.bytes
		if candidate.active {
			stats.ActiveDirs++
			active = append(active, candidate)
		} else if scan.incompleteActivity {
			protectedRefreshed = append(protectedRefreshed, candidate)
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

	stats.AfterDirs = stats.BeforeDirs
	stats.AfterBytes = stats.BeforeBytes

	if inspectOnly {
		return stats
	}

	reconcileCandidateBytes := func(c *runtimeHomeCandidate, measuredBytes int64) {
		delta := measuredBytes - c.bytes
		c.bytes = measuredBytes
		stats.AfterBytes += delta
		if stats.AfterBytes < 0 {
			stats.AfterBytes = 0
		}
	}

	// Phase 1: trim strictly allowlisted disposable bloat (Codex tracing log
	// SQLite DBs, Antigravity per-conversation scratch dirs, oversized/stale
	// logs, and DSH crash-leftover overlay patches) inside unlocked idle homes
	// that are not guaranteed to be evicted by age alone (including expired
	// homes retained via MinKeepPerProvider) BEFORE evaluating byte budgets so
	// healthy resumable sessions are not prematurely evicted by disposable bloat.
	stillIdle := make([]runtimeHomeCandidate, 0, len(idle))
	initialActiveCount := len(active)
	for idx, c := range idle {
		if ctx.Err() != nil {
			return stats
		}
		age := now.Sub(c.lastUsed)
		idleExpired := opts.MaxIdleAge > 0 && age > opts.MaxIdleAge
		slot := initialActiveCount + idx
		minKeepProtected := opts.MinKeepPerProvider > 0 && slot < opts.MinKeepPerProvider &&
			(opts.MaxDirsPerProvider <= 0 || slot < opts.MaxDirsPerProvider)
		if !idleExpired || minKeepProtected {
			if plan := buildIdleTrimPlan(provider, age, opts); plan.any() {
				if opts.DryRun {
					trimmed, _ := measureIdleRuntimeHomeBloat(provider, c.path, age, opts)
					if trimmed > 0 {
						c.bytes -= trimmed
						stats.TrimmedDirs++
						stats.TrimmedBytes += trimmed
						stats.FreedBytes += trimmed
						stats.AfterBytes -= trimmed
					}
				} else {
					res, trimErr := trimIdleRuntimeHome(provider, c.path, c.dirInfo, c.lastUsed, c.hadDisposableBloat, now, opts)
					if res.hasMeasuredSize {
						reconcileCandidateBytes(&c, res.measuredBytes)
					}
					if res.active {
						stats.ActiveDirs++
						active = append(active, c)
						continue
					}
					if res.removed && !res.refreshed {
						stats.AfterDirs--
						continue
					}
					if res.refreshed {
						if !res.freshUsed.IsZero() {
							c.lastUsed = res.freshUsed
						}
						// Do not evict a home that received fresh activity after
						// the sweep's initial snapshot.
						protectedRefreshed = append(protectedRefreshed, c)
						continue
					}
					if trimErr != nil && logger != nil {
						logger.Warn("runtime_homes.trim_failed", "provider", provider, "path", c.path, "error", trimErr)
					}
					if res.freedBytes > 0 {
						stats.TrimmedDirs++
						stats.TrimmedBytes += res.freedBytes
						stats.FreedBytes += res.freedBytes
					}
				}
			}
		}
		stillIdle = append(stillIdle, c)
	}

	keptDirs := len(active) + len(protectedRefreshed)
	var keptBytes int64
	for _, c := range active {
		keptBytes += c.bytes
	}
	for _, c := range protectedRefreshed {
		keptBytes += c.bytes
	}
	var evict []evictPlanEntry
	for _, c := range stillIdle {
		age := now.Sub(c.lastUsed)
		idleExpired := opts.MaxIdleAge > 0 && age > opts.MaxIdleAge
		overByteBudget := opts.MaxBytesPerProvider > 0 && keptBytes+c.bytes > opts.MaxBytesPerProvider
		recentProtected := opts.RecentProtectAge > 0 && !idleExpired && age <= opts.RecentProtectAge
		switch {
		case opts.MaxDirsPerProvider > 0 && keptDirs >= opts.MaxDirsPerProvider:
			if recentProtected && !overByteBudget {
				keptDirs++
				keptBytes += c.bytes
			} else {
				evict = append(evict, evictPlanEntry{
					candidate:    c,
					evictByAge:   idleExpired,
					evictByCount: !recentProtected,
					evictByBytes: overByteBudget,
				})
			}
		case opts.MinKeepPerProvider > 0 && keptDirs < opts.MinKeepPerProvider:
			keptDirs++
			keptBytes += c.bytes
		case idleExpired:
			evict = append(evict, evictPlanEntry{
				candidate:    c,
				evictByAge:   true,
				evictByBytes: overByteBudget,
			})
		case overByteBudget:
			evict = append(evict, evictPlanEntry{
				candidate:    c,
				evictByBytes: true,
			})
		default:
			keptDirs++
			keptBytes += c.bytes
		}
	}

	for _, entry := range evict {
		if ctx.Err() != nil {
			return stats
		}
		c := entry.candidate
		if opts.DryRun {
			stats.RemovedDirs++
			stats.FreedBytes += c.bytes
			stats.AfterDirs--
			if c.bytes >= stats.AfterBytes {
				stats.AfterBytes = 0
			} else {
				stats.AfterBytes -= c.bytes
			}
			continue
		}
		evictRes, removeErr := evictRuntimeHomeDir(provider, entry, keptBytes, opts)
		if evictRes.hasMeasuredSize && !evictRes.removed {
			reconcileCandidateBytes(&c, evictRes.measuredBytes)
		}
		if evictRes.active {
			stats.ActiveDirs++
			keptDirs++
			keptBytes += c.bytes
			continue
		}
		if evictRes.aborted {
			keptDirs++
			keptBytes += c.bytes
			continue
		}
		if removeErr != nil {
			stats.FailedRemovals++
			if logger != nil {
				logger.Warn("runtime_homes.remove_failed", "provider", provider, "path", c.path, "error", removeErr)
			}
			continue
		}
		if evictRes.removed {
			// Reconcile any concurrent size drift before subtracting the bytes
			// confirmed removed by this invocation so FreedBytes never
			// double-credits bytes removed by another sweep.
			if evictRes.hasMeasuredSize {
				reconcileCandidateBytes(&c, evictRes.measuredBytes)
			}
			stats.RemovedDirs++
			stats.FreedBytes += evictRes.freedBytes
			stats.AfterDirs--
			if evictRes.freedBytes >= stats.AfterBytes {
				stats.AfterBytes = 0
			} else {
				stats.AfterBytes -= evictRes.freedBytes
			}
		}
	}
	return stats
}

func evictRuntimeHomeDir(
	provider string,
	entry evictPlanEntry,
	keptBytes int64,
	opts RuntimeHomePruneOptions,
) (evictHomeResult, error) {
	c := entry.candidate
	homePath := filepath.Clean(c.path)
	done := make(chan struct{})
	runtimeHomeMu.Lock()
	if _, claimed := runtimeHomeStates[homePath]; claimed {
		runtimeHomeMu.Unlock()
		return evictHomeResult{active: true}, nil
	}
	if lease := residentRuntimeHomes[homePath]; lease != nil && lease.refs > 0 {
		runtimeHomeMu.Unlock()
		return evictHomeResult{active: true}, nil
	}
	runtimeHomeStates[homePath] = &runtimeHomeState{evicting: true, done: done}
	detachHook := testHookAfterEvictDetachBeforeR
	runtimeHomeMu.Unlock()
	defer func() {
		runtimeHomeMu.Lock()
		delete(runtimeHomeStates, homePath)
		runtimeHomeMu.Unlock()
		close(done)
	}()

	locks, activeNow, lockErr := acquireMaintenanceHomeLocks(homePath)
	if activeNow {
		return evictHomeResult{active: true}, nil
	}
	if lockErr != nil || locks == nil {
		return evictHomeResult{}, lockErr
	}
	abortLocks := true
	defer func() {
		if abortLocks {
			_ = locks.release()
		}
	}()

	revalidateLocked := func() (freshBytes int64, shouldAbort bool, abortRes evictHomeResult) {
		if c.dirInfo != nil && !os.SameFile(c.dirInfo, locks.origHomeInfo) {
			return 0, true, evictHomeResult{aborted: true}
		}
		liveInfo, liveErr := os.Lstat(homePath)
		if liveErr != nil || !liveInfo.IsDir() || isSymlinkOrIrregular(liveInfo) || !os.SameFile(locks.origHomeInfo, liveInfo) {
			return 0, true, evictHomeResult{aborted: true}
		}
		effectiveRootMod := locks.observeExternalHomeTouch()
		freshScan := scanRuntimeHomeInRoot(
			locks.homeRoot,
			effectiveRootMod,
			locks.runtimeLock.created,
			locks.residentLock.created,
		)
		if freshScan.incompleteActivity || (!c.lastUsed.IsZero() && freshScan.lastUsed.After(c.lastUsed)) {
			return freshScan.bytes, true, evictHomeResult{
				aborted:         true,
				hasMeasuredSize: true,
				measuredBytes:   freshScan.bytes,
			}
		}
		// If eviction was triggered ONLY by byte budget and concurrent trims
		// brought keptBytes + freshBytes back within MaxBytesPerProvider,
		// abort eviction and preserve this healthy home.
		if entry.evictByBytes && !entry.evictByAge && !entry.evictByCount &&
			opts.MaxBytesPerProvider > 0 && keptBytes+freshScan.bytes <= opts.MaxBytesPerProvider {
			return freshScan.bytes, true, evictHomeResult{
				aborted:         true,
				hasMeasuredSize: true,
				measuredBytes:   freshScan.bytes,
			}
		}
		return freshScan.bytes, false, evictHomeResult{}
	}

	evictedBytes, shouldAbort, abortRes := revalidateLocked()
	if shouldAbort {
		return abortRes, nil
	}

	if opts.BeforeRemove != nil {
		if err := opts.BeforeRemove(provider, homePath); err != nil {
			return evictHomeResult{
				active:          true,
				hasMeasuredSize: true,
				measuredBytes:   evictedBytes,
			}, nil
		}
		// Re-verify live path identity, freshness, and byte budget AFTER
		// BeforeRemove returns because BeforeRemove may block arbitrarily long.
		evictedBytes, shouldAbort, abortRes = revalidateLocked()
		if shouldAbort {
			return abortRes, nil
		}
	}

	// Eviction is committed; take ownership of lock handles.
	abortLocks = false
	origHomeInfo := locks.origHomeInfo
	lock := locks.runtimeLock.file
	resLock := locks.residentLock.file

	lockReleased := false
	releaseLock := func() {
		if !lockReleased {
			ReleaseRuntimeHomeLock(lock)
			lockReleased = true
		}
	}
	defer releaseLock()

	resLockReleased := false
	releaseResLock := func() {
		if !resLockReleased {
			privatefs.ReleaseLock(resLock)
			resLockReleased = true
		}
	}
	defer releaseResLock()

	if runtime.GOOS != "windows" {
		_ = locks.homeRoot.Close()
		// Atomically detach homePath from its live path while holding BOTH
		// .runtime_lock and .resident_lock. Any concurrent Daemon claiming
		// homePath after rename creates a brand-new directory + lock inode that
		// this eviction never touches or unlinks.
		stagingPath := filepath.Join(
			filepath.Dir(homePath),
			runtimeHomeEvictingPrefix+filepath.Base(homePath)+"-"+randomRuntimeHomeSuffix(),
		)
		if err := os.Rename(homePath, stagingPath); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return evictHomeResult{}, nil
			}
			return evictHomeResult{}, err
		}
		if detachHook != nil {
			detachHook(homePath, stagingPath)
		}
		// Verify the detached directory still matches the locked inode before
		// recursively deleting it.
		stagedInfo, sErr := os.Lstat(stagingPath)
		if sErr != nil || !stagedInfo.IsDir() || isSymlinkOrIrregular(stagedInfo) || !os.SameFile(origHomeInfo, stagedInfo) {
			if _, liveErr := os.Lstat(homePath); errors.Is(liveErr, fs.ErrNotExist) {
				_ = os.Rename(stagingPath, homePath)
			}
			return evictHomeResult{aborted: true}, nil
		}
		if err := removeDirTree(stagingPath); err != nil {
			return evictHomeResult{}, err
		}
		return evictHomeResult{
			removed:         true,
			hasMeasuredSize: true,
			measuredBytes:   evictedBytes,
			freedBytes:      evictedBytes,
		}, nil
	}

	// Windows cannot rename a directory while open file handles exist inside it.
	// Remove all non-lock children via the pinned homeRoot first, then mark BOTH
	// lock files delete-pending via homeRoot.Remove WHILE still holding their
	// exclusive handles (preventing any concurrent process from opening them
	// while delete-pending), close the handles and homeRoot so NTFS finishes
	// unlinking them, and remove homePath only if it remains empty.
	childNames, err := readRootEntryNames(locks.homeRoot)
	if err != nil {
		_ = locks.homeRoot.Close()
		if errors.Is(err, fs.ErrNotExist) {
			return evictHomeResult{}, nil
		}
		return evictHomeResult{}, err
	}
	for _, name := range childNames {
		if name == runtimeHomeLockFile || name == runtimeHomeResidentLockFile || !isSingleSegment(name) {
			continue
		}
		if rmErr := locks.homeRoot.RemoveAll(name); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
			_ = locks.homeRoot.Close()
			return evictHomeResult{}, rmErr
		}
	}
	if err := locks.homeRoot.Remove(runtimeHomeResidentLockFile); err != nil && !errors.Is(err, fs.ErrNotExist) {
		_ = locks.homeRoot.Close()
		return evictHomeResult{}, err
	}
	if err := locks.homeRoot.Remove(runtimeHomeLockFile); err != nil && !errors.Is(err, fs.ErrNotExist) {
		_ = locks.homeRoot.Close()
		return evictHomeResult{}, err
	}
	_ = locks.homeRoot.Close()
	releaseResLock()
	releaseLock()
	if err := os.Remove(homePath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		if isRuntimeHomeActive(homePath) {
			return evictHomeResult{active: true}, nil
		}
		return evictHomeResult{}, err
	}
	return evictHomeResult{
		removed:         true,
		hasMeasuredSize: true,
		measuredBytes:   evictedBytes,
		freedBytes:      evictedBytes,
	}, nil
}

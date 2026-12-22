package dshplugins

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	pluginCommandTimeout    = 120 * time.Second
	maxStateFileBytes       = 512 * 1024
	maxMarketCacheBytes     = 1536 * 1024
	maxControlResponseBytes = 3 * 1024 * 1024
	lockPollInterval        = 25 * time.Millisecond
)

type persistedExtensionSource struct {
	SourceType     string `json:"source_type,omitempty"`
	SourceCommit   string `json:"source_commit,omitempty"`
	SourceRegistry string `json:"source_registry,omitempty"`
	SourceGitURL   string `json:"source_git_url,omitempty"`
	SourceGitPath  string `json:"source_git_path,omitempty"`
}

type persistedFailedAttempt struct {
	AttemptedAt        string                    `json:"attempted_at,omitempty"`
	RollbackReasonCode string                    `json:"rollback_reason_code,omitempty"`
	RollbackDiagnostic string                    `json:"rollback_diagnostic,omitempty"`
	Source             *persistedExtensionSource `json:"source,omitempty"`
}

type persistedExtensionStatus struct {
	ProbeStatus        string `json:"probe_status,omitempty"`
	LastProbeAt        string `json:"last_probe_at,omitempty"`
	RolledBack         bool   `json:"rolled_back,omitempty"`
	RollbackReasonCode string `json:"rollback_reason_code,omitempty"`
	RollbackDiagnostic string `json:"rollback_diagnostic,omitempty"`
	// InstalledSource records ONLY the verified source of the currently active
	// promoted installation. Failed install/upgrade attempts are stored in
	// LastFailedAttempt and NEVER overwrite InstalledSource.
	InstalledSource   *persistedExtensionSource `json:"installed_source,omitempty"`
	LastFailedAttempt *persistedFailedAttempt   `json:"last_failed_attempt,omitempty"`
	// Legacy flat source fields kept read-only for backward compatibility with
	// state files written prior to InstalledSource/LastFailedAttempt separation.
	SourceType     string `json:"source_type,omitempty"`
	SourceCommit   string `json:"source_commit,omitempty"`
	SourceRegistry string `json:"source_registry,omitempty"`
	SourceGitURL   string `json:"source_git_url,omitempty"`
	SourceGitPath  string `json:"source_git_path,omitempty"`
}

func normalizePersistedExtensionStatus(s persistedExtensionStatus) persistedExtensionStatus {
	hasLegacyFlat := strings.TrimSpace(s.SourceType) != "" ||
		strings.TrimSpace(s.SourceCommit) != "" ||
		strings.TrimSpace(s.SourceRegistry) != "" ||
		strings.TrimSpace(s.SourceGitURL) != "" ||
		strings.TrimSpace(s.SourceGitPath) != ""
	if s.InstalledSource == nil && hasLegacyFlat {
		legacy := &persistedExtensionSource{
			SourceType:     strings.TrimSpace(s.SourceType),
			SourceCommit:   strings.TrimSpace(s.SourceCommit),
			SourceRegistry: strings.TrimSpace(s.SourceRegistry),
			SourceGitURL:   strings.TrimSpace(s.SourceGitURL),
			SourceGitPath:  strings.TrimSpace(s.SourceGitPath),
		}
		if s.RolledBack || s.ProbeStatus == "failed" {
			// Isolate legacy failed/rolled-back flat source fields strictly into
			// LastFailedAttempt so a later toggle or probe clearing RolledBack
			// can NEVER resurrect a failed attempt as active InstalledSource.
			if s.LastFailedAttempt == nil {
				s.LastFailedAttempt = &persistedFailedAttempt{
					AttemptedAt:        s.LastProbeAt,
					RollbackReasonCode: s.RollbackReasonCode,
					RollbackDiagnostic: s.RollbackDiagnostic,
					Source:             legacy,
				}
			} else if s.LastFailedAttempt.Source == nil {
				copied := *s.LastFailedAttempt
				copied.Source = legacy
				s.LastFailedAttempt = &copied
			}
		} else {
			s.InstalledSource = legacy
		}
	}
	// Always clear legacy flat source fields once normalized into
	// InstalledSource / LastFailedAttempt.
	s.SourceType = ""
	s.SourceCommit = ""
	s.SourceRegistry = ""
	s.SourceGitURL = ""
	s.SourceGitPath = ""
	return s
}

func (s persistedExtensionStatus) activeInstalledSource(isInstalled bool) *persistedExtensionSource {
	if !isInstalled {
		return nil
	}
	normalized := normalizePersistedExtensionStatus(s)
	if normalized.InstalledSource != nil {
		cp := *normalized.InstalledSource
		return &cp
	}
	return nil
}

type persistedState struct {
	Schema             string                                `json:"schema"`
	Extensions         map[string]persistedExtensionStatus   `json:"extensions,omitempty"`
	BridgeVerification *localworkspace.DSHBridgeVerification `json:"bridge_verification,omitempty"`
	UpdatedAt          string                                `json:"updated_at,omitempty"`
}

type persistedMarketCache struct {
	Schema      string              `json:"schema"`
	MarketIndex *MarketIndexSummary `json:"market_index,omitempty"`
	UpdatedAt   string              `json:"updated_at,omitempty"`
}

// CommandRunner executes a controlled `dsh plugin --profile linger-acp ...`
// command without invoking a shell. Injectable for deterministic testing.
type CommandRunner func(ctx context.Context, binPath string, args []string, env map[string]string, dir string) (stdout, stderr string, err error)

// ProbeRunner executes the isolated ACP stdout purity self-check. Injectable
// for deterministic testing; defaults to ProbeProfileStdoutPurity.
type ProbeRunner func(ctx context.Context, opts ProbeOptions) ProbeResult

// DSHRuntimeLookup resolves the exact DeepSeek Harness executable path,
// version, and environment selected by the Daemon's runtime discovery/catalog
// so chats, probes, and extension management always target the same binary.
// Returning a non-nil error fails closed instead of falling back to PATH.
type DSHRuntimeLookup func(ctx context.Context) (binaryPath, version string, env map[string]string, ok bool, err error)

// ManagerOptions configures a DeepSeek Harness extensions Manager.
type ManagerOptions struct {
	StateDir          string
	DSHBinaryPath     string
	DSHPackageRoot    string
	ResolveDSH        DSHRuntimeLookup
	HostEnv           map[string]string
	HostPlatform      string
	HTTPClient        *http.Client
	Recorder          *networkactivity.Ledger
	AllowLoopbackHTTP bool
	CommandRunner     CommandRunner
	ProbeRunner       ProbeRunner
	PnpmLookup        func(env map[string]string) string
	Now               func() time.Time
}

// Manager coordinates LingerX's isolated DeepSeek Harness extension lifecycle
// using cross-process locking, staged candidate directories, and atomic
// immutable generation cutovers under `<stateDir>/dsh-managed/`.
type Manager struct {
	inProcLock        chan struct{}
	stateDir          string
	explicitBinary    string
	explicitPkgRoot   string
	resolveDSH        DSHRuntimeLookup
	hostEnv           map[string]string
	hostPlatform      string
	httpClient        *http.Client
	recorder          *networkactivity.Ledger
	allowLoopbackHTTP bool
	cmdRunner         CommandRunner
	probeRunner       ProbeRunner
	pnpmLookup        func(env map[string]string) string
	now               func() time.Time
}

// NewManager creates a Manager scoped to opts.StateDir.
func NewManager(opts ManagerOptions) *Manager {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	cmdRunner := opts.CommandRunner
	if cmdRunner == nil {
		cmdRunner = defaultCommandRunner
	}
	probeRunner := opts.ProbeRunner
	if probeRunner == nil {
		probeRunner = ProbeProfileStdoutPurity
	}
	pnpmLookup := opts.PnpmLookup
	if pnpmLookup == nil {
		pnpmLookup = detectPnpmBinary
	}
	envCopy := map[string]string{}
	if opts.HostEnv != nil {
		for k, v := range opts.HostEnv {
			envCopy[k] = v
		}
	} else {
		for _, entry := range os.Environ() {
			if k, v, ok := strings.Cut(entry, "="); ok {
				envCopy[k] = v
			}
		}
	}
	platform := strings.TrimSpace(opts.HostPlatform)
	if platform == "" {
		platform = currentNodePlatform()
	}
	return &Manager{
		inProcLock:        make(chan struct{}, 1),
		stateDir:          strings.TrimSpace(opts.StateDir),
		explicitBinary:    strings.TrimSpace(opts.DSHBinaryPath),
		explicitPkgRoot:   strings.TrimSpace(opts.DSHPackageRoot),
		resolveDSH:        opts.ResolveDSH,
		hostEnv:           envCopy,
		hostPlatform:      platform,
		httpClient:        opts.HTTPClient,
		recorder:          opts.Recorder,
		allowLoopbackHTTP: opts.AllowLoopbackHTTP,
		cmdRunner:         cmdRunner,
		probeRunner:       probeRunner,
		pnpmLookup:        pnpmLookup,
		now:               nowFn,
	}
}

func (m *Manager) managedHomeDir() string {
	return localworkspace.DSHManagedHomeDir(m.stateDir)
}

func (m *Manager) stateFilePath() string {
	home := m.managedHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, StateFileName)
}

func (m *Manager) marketCacheFilePath() string {
	home := m.managedHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, MarketCacheFileName)
}

func (m *Manager) profileLockPath() string {
	home := m.managedHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, localworkspace.DSHManagedProfileLockFileName)
}

// lockWithContext acquires both the in-process lock and the cross-process OS
// file lock while strictly honoring ctx cancellation/deadlines so requests that
// time out waiting behind a long install abort immediately without running.
func (m *Manager) lockWithContext(ctx context.Context) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case m.inProcLock <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	releaseInProc := func() {
		<-m.inProcLock
	}

	lockPath := m.profileLockPath()
	if lockPath == "" {
		return releaseInProc, nil
	}
	if err := privatefs.EnsureDir(filepath.Dir(lockPath)); err != nil {
		releaseInProc()
		return nil, err
	}

	var fileLock *os.File
	for {
		if err := ctx.Err(); err != nil {
			releaseInProc()
			return nil, err
		}
		f, acquired, err := privatefs.AcquireLock(lockPath)
		if err != nil {
			releaseInProc()
			return nil, err
		}
		if acquired {
			fileLock = f
			break
		}
		timer := time.NewTimer(lockPollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			releaseInProc()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}

	return func() {
		privatefs.ReleaseLock(fileLock)
		releaseInProc()
	}, nil
}

func (m *Manager) resolveInstall(ctx context.Context) (dshInstallInfo, map[string]string, error) {
	env := m.hostEnv
	if m.resolveDSH != nil {
		// When a Daemon/custom DSH resolver is wired, it is authoritative:
		// never fall back to scanning PATH for a different installation if it
		// fails or reports the configured binary absent.
		binPath, version, runtimeEnv, ok, err := m.resolveDSH(ctx)
		if err != nil {
			return dshInstallInfo{}, env, newCodedError(
				ErrCodeDSHNotInstalled,
				"Failed to resolve the configured DeepSeek Harness runtime.",
				err,
			)
		}
		effectiveEnv := env
		if len(runtimeEnv) > 0 {
			effectiveEnv = make(map[string]string, len(env)+len(runtimeEnv))
			for k, v := range env {
				effectiveEnv[k] = v
			}
			for k, v := range runtimeEnv {
				effectiveEnv[k] = v
			}
		}
		if !ok || strings.TrimSpace(binPath) == "" {
			return dshInstallInfo{}, effectiveEnv, nil
		}
		return resolveDSHInstallation(binPath, m.explicitPkgRoot, version, effectiveEnv), effectiveEnv, nil
	}
	return resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, "", env), env, nil
}

func (m *Manager) activeStateFilePathLocked() (string, error) {
	profileDir, genID, err := localworkspace.ResolveDSHManagedProfileDir(m.stateDir)
	if err != nil {
		return "", newCodedError(ErrCodeStateCorrupt, "Failed to resolve active managed extension profile pointer.", err)
	}
	if genID != "" && profileDir != "" {
		// Generation directory is `<generationsDir>/<genID>`, two levels above `profiles/linger-acp`.
		genRoot := filepath.Dir(filepath.Dir(profileDir))
		return filepath.Join(genRoot, StateFileName), nil
	}
	return m.stateFilePath(), nil
}

func (m *Manager) readStateLocked() (persistedState, error) {
	defaults := persistedState{
		Schema:     StateSchema,
		Extensions: map[string]persistedExtensionStatus{},
	}
	path, err := m.activeStateFilePathLocked()
	if err != nil {
		return defaults, err
	}
	if path == "" {
		return defaults, nil
	}
	raw, err := privatefs.ReadFile(path, maxStateFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// Backward-compatible fallback for pre-generation state file only
			// when reading from a generation path that predates bundled state.
			rootPath := m.stateFilePath()
			if rootPath != "" && rootPath != path {
				raw, err = privatefs.ReadFile(rootPath, maxStateFileBytes)
				if errors.Is(err, os.ErrNotExist) {
					return defaults, nil
				}
			} else {
				return defaults, nil
			}
		}
		if err != nil {
			return defaults, newCodedError(ErrCodeStateCorrupt, "Failed to read saved DeepSeek extension state from disk.", err)
		}
	}
	var st persistedState
	if err := json.Unmarshal(raw, &st); err != nil {
		return defaults, newCodedError(ErrCodeStateCorrupt, "Saved DeepSeek extension state file is corrupted.", err)
	}
	if st.Schema != "" && st.Schema != StateSchema {
		return defaults, newCodedError(ErrCodeStateCorrupt, "Saved DeepSeek extension state uses an unsupported version.", nil)
	}
	st.Schema = StateSchema
	if st.Extensions == nil {
		st.Extensions = map[string]persistedExtensionStatus{}
	}
	for k, entry := range st.Extensions {
		st.Extensions[k] = normalizePersistedExtensionStatus(entry)
	}
	return st, nil
}

func (m *Manager) encodeStateLocked(st persistedState) ([]byte, error) {
	st.Schema = StateSchema
	// Never persist live bridge readiness across process restarts (P0).
	st.BridgeVerification = nil
	st.UpdatedAt = m.now().UTC().Format(time.RFC3339Nano)
	encoded, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return nil, err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxStateFileBytes {
		return nil, newCodedError(ErrCodeStateCorrupt, "Extension state exceeded the maximum allowed file size.", nil)
	}
	return encoded, nil
}

func (m *Manager) writeStateOnlyLocked(ctx context.Context, st persistedState) error {
	path, err := m.activeStateFilePathLocked()
	if err != nil {
		return err
	}
	if path == "" {
		return errors.New("state directory is required to persist extension state")
	}
	if err := privatefs.EnsureDir(filepath.Dir(path)); err != nil {
		return err
	}
	encoded, err := m.encodeStateLocked(st)
	if err != nil {
		return err
	}
	return privatefs.WriteFileContext(ctx, path, encoded, false)
}

func isValidCachedMarketSummary(summary *MarketIndexSummary) bool {
	if summary == nil {
		return false
	}
	if strings.TrimSpace(summary.IndexURL) == "" ||
		strings.TrimSpace(summary.Title) == "" ||
		strings.TrimSpace(summary.RefreshedAt) == "" ||
		summary.Plugins == nil ||
		summary.PluginCount != len(summary.Plugins) {
		return false
	}
	for _, p := range summary.Plugins {
		if strings.TrimSpace(p.PackageName) == "" ||
			strings.TrimSpace(string(p.Category)) == "" ||
			strings.TrimSpace(p.Title) == "" ||
			strings.TrimSpace(p.Status) == "" {
			return false
		}
	}
	return true
}

// readMarketCacheLocked loads the discardable validated market index cache from
// its dedicated file. If the cache file is corrupt, oversized, empty, or uses
// an unsupported schema, it is discarded cleanly so list/toggle/refresh
// operations are never wedged.
func (m *Manager) readMarketCacheLocked() *MarketIndexSummary {
	path := m.marketCacheFilePath()
	if path == "" {
		return nil
	}
	raw, err := privatefs.ReadFile(path, maxMarketCacheBytes)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			_ = os.Remove(path)
		}
		return nil
	}
	var cache persistedMarketCache
	if err := json.Unmarshal(raw, &cache); err != nil ||
		(cache.Schema != "" && cache.Schema != MarketCacheSchema) ||
		!isValidCachedMarketSummary(cache.MarketIndex) {
		_ = os.Remove(path)
		return nil
	}
	return cache.MarketIndex
}

// writeMarketCacheLocked encodes the validated market cache as compact JSON and
// enforces the encoded byte limit BEFORE touching disk so large catalogs can
// never wedge subsequent reads or exceed Runner Gateway WebSocket frame caps.
func (m *Manager) writeMarketCacheLocked(ctx context.Context, summary *MarketIndexSummary) error {
	if !isValidCachedMarketSummary(summary) {
		return newCodedError(
			ErrCodeInvalidMarketIndex,
			"Validated extension catalog is empty or malformed.",
			nil,
		)
	}
	path := m.marketCacheFilePath()
	if path == "" {
		return errors.New("state directory is required to persist extension catalog cache")
	}
	if err := privatefs.EnsureDir(filepath.Dir(path)); err != nil {
		return err
	}
	doc := persistedMarketCache{
		Schema:      MarketCacheSchema,
		MarketIndex: summary,
		UpdatedAt:   m.now().UTC().Format(time.RFC3339Nano),
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	if len(encoded) > maxMarketCacheBytes {
		return newCodedError(
			ErrCodeInvalidMarketIndex,
			"The validated extension catalog exceeds the local cache size limit.",
			nil,
		)
	}
	return privatefs.WriteFileContext(ctx, path, encoded, false)
}

func checkWireResponseSize(v any) error {
	encoded, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if len(encoded) > maxControlResponseBytes {
		return newCodedError(
			ErrCodeInvalidMarketIndex,
			"Extension catalog response exceeded the maximum transport frame size.",
			nil,
		)
	}
	return nil
}

func randomHexToken(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func seedEmptyProfileDir(profileDir string) error {
	if err := privatefs.EnsureDir(profileDir); err != nil {
		return err
	}
	initial := map[string]any{
		"name":         "dsh-profile-" + ManagedProfileName,
		"private":      true,
		"dependencies": map[string]string{},
		"dsh": map[string]any{
			"profile": map[string]any{
				"bundles": []string{CoreProfileBaseBundle, CoreProfileACPBundle},
			},
		},
	}
	encoded, err := json.MarshalIndent(initial, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(filepath.Join(profileDir, "package.json"), encoded, false); err != nil {
		return err
	}
	if err := privatefs.WriteFile(filepath.Join(profileDir, "cordis.yml"), []byte("[]\n"), false); err != nil {
		return err
	}
	if err := privatefs.WriteFile(filepath.Join(profileDir, "pnpm-workspace.yaml"), []byte("allowBuilds: {}\n"), false); err != nil {
		return err
	}
	return privatefs.WriteFile(filepath.Join(profileDir, ".npmrc"), []byte("ignore-scripts=true\n"), false)
}

// stageCandidateFromLiveLocked creates an isolated candidate DSH_HOME under
// `<stateDir>/dsh-managed/staging/cand-<hex>` cloned from the currently active
// live profile (without mutating the live profile). On any error, the staging
// directory is removed cleanly.
func (m *Manager) stageCandidateFromLiveLocked() (stageHome string, stageProfileDir string, cleanup func(), err error) {
	home := m.managedHomeDir()
	if home == "" {
		return "", "", func() {}, errors.New("state directory is required to stage DeepSeek extension changes")
	}
	liveProfileDir, liveGenID, err := localworkspace.ResolveDSHManagedProfileDir(m.stateDir)
	if err != nil {
		return "", "", func() {}, newCodedError(ErrCodeStateCorrupt, "Failed to read active DeepSeek extension profile pointer.", err)
	}

	stagingParent := filepath.Join(home, "staging")
	if err := privatefs.EnsureDir(stagingParent); err != nil {
		return "", "", func() {}, err
	}
	tok, err := randomHexToken(8)
	if err != nil {
		return "", "", func() {}, err
	}
	stageHome = filepath.Join(stagingParent, "cand-"+tok)
	stageProfileDir = filepath.Join(stageHome, "profiles", ManagedProfileName)
	cleanup = func() {
		_ = os.RemoveAll(stageHome)
	}
	if err := privatefs.EnsureDir(stageProfileDir); err != nil {
		cleanup()
		return "", "", func() {}, err
	}

	hasLivePkg := false
	if liveProfileDir != "" {
		exists, statErr := fileExistsOrErr(filepath.Join(liveProfileDir, "package.json"))
		if statErr != nil {
			cleanup()
			return "", "", func() {}, newCodedError(ErrCodeStateCorrupt, "Failed to inspect active managed extension profile.", statErr)
		}
		hasLivePkg = exists
	}

	if !hasLivePkg {
		if liveGenID != "" {
			cleanup()
			return "", "", func() {}, newCodedError(ErrCodeStateCorrupt, "Active managed extension generation is missing its package.json manifest.", nil)
		}
		if err := seedEmptyProfileDir(stageProfileDir); err != nil {
			cleanup()
			return "", "", func() {}, err
		}
		return stageHome, stageProfileDir, cleanup, nil
	}

	// Copy manifests and lockfiles from live profile to candidate.
	for _, name := range []string{"package.json", "cordis.patch.yml", "cordis.yml", "pnpm-lock.yaml"} {
		src := filepath.Join(liveProfileDir, name)
		maxRead := int64(maxManifestReadBytes)
		if name == "pnpm-lock.yaml" {
			maxRead = 8 * 1024 * 1024
		}
		data, readErr := readBoundedRegularFile(src, maxRead)
		if errors.Is(readErr, os.ErrNotExist) {
			if name == "package.json" {
				cleanup()
				return "", "", func() {}, newCodedError(ErrCodeStateCorrupt, "Active managed extension profile is missing package.json.", readErr)
			}
			continue
		}
		if readErr != nil {
			cleanup()
			return "", "", func() {}, newCodedError(ErrCodeStateCorrupt, fmt.Sprintf("Could not read active managed profile file %s.", name), readErr)
		}
		if wErr := privatefs.WriteFile(filepath.Join(stageProfileDir, name), data, false); wErr != nil {
			cleanup()
			return "", "", func() {}, wErr
		}
	}

	hasCordis, err := fileExistsOrErr(filepath.Join(stageProfileDir, "cordis.yml"))
	if err != nil {
		cleanup()
		return "", "", func() {}, err
	}
	if !hasCordis {
		if err := privatefs.WriteFile(filepath.Join(stageProfileDir, "cordis.yml"), []byte("[]\n"), false); err != nil {
			cleanup()
			return "", "", func() {}, err
		}
	}
	// Lifecycle install build scripts remain strictly disabled in every candidate
	// via both pnpm allowBuilds={} and .npmrc ignore-scripts=true.
	if err := privatefs.WriteFile(filepath.Join(stageProfileDir, "pnpm-workspace.yaml"), []byte("allowBuilds: {}\n"), false); err != nil {
		cleanup()
		return "", "", func() {}, err
	}
	if err := privatefs.WriteFile(filepath.Join(stageProfileDir, ".npmrc"), []byte("ignore-scripts=true\n"), false); err != nil {
		cleanup()
		return "", "", func() {}, err
	}

	// Validate live node_modules with the unified runtime boundary validator
	// and clone into the staged candidate with full per-generation isolation.
	if vErr := localworkspace.ValidateDSHManagedNodeModulesTree(liveProfileDir); vErr != nil {
		cleanup()
		return "", "", func() {}, newCodedError(ErrCodeStateCorrupt, "Active managed extension node_modules failed boundary validation.", vErr)
	}
	liveNodeModules := filepath.Join(liveProfileDir, "node_modules")
	nmInfo, nmErr := os.Lstat(liveNodeModules)
	if nmErr != nil && !errors.Is(nmErr, os.ErrNotExist) {
		cleanup()
		return "", "", func() {}, nmErr
	}
	if nmErr == nil {
		if nmInfo.Mode()&os.ModeSymlink != 0 || !nmInfo.IsDir() {
			cleanup()
			return "", "", func() {}, newCodedError(ErrCodeStateCorrupt, "Active managed extension node_modules must be an isolated directory, not a symlink.", nil)
		}
		if cpErr := cloneDirectoryTree(liveNodeModules, liveNodeModules, filepath.Join(stageProfileDir, "node_modules")); cpErr != nil {
			cleanup()
			return "", "", func() {}, cpErr
		}
	}

	return stageHome, stageProfileDir, cleanup, nil
}

func cloneDirectoryTree(srcRoot, srcDir, dstDir string) error {
	cleanRoot := filepath.Clean(srcRoot)
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return err
	}
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		srcPath := filepath.Join(srcDir, entry.Name())
		dstPath := filepath.Join(dstDir, entry.Name())
		info, err := os.Lstat(srcPath)
		if err != nil {
			return err
		}
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			target, err := os.Readlink(srcPath)
			if err != nil {
				return err
			}
			// Never copy absolute symlinks or relative symlinks that escape the
			// generation's isolated node_modules tree.
			if filepath.IsAbs(target) {
				return newCodedError(ErrCodeStateCorrupt, "Refusing to copy an absolute symlink inside managed extension dependencies.", nil)
			}
			resolvedTarget := filepath.Clean(filepath.Join(srcDir, target))
			relToRoot, relErr := filepath.Rel(cleanRoot, resolvedTarget)
			if relErr != nil || relToRoot == ".." || strings.HasPrefix(relToRoot, ".."+string(os.PathSeparator)) {
				return newCodedError(ErrCodeStateCorrupt, "Refusing to copy an escaping symlink inside managed extension dependencies.", nil)
			}
			if err := os.Symlink(target, dstPath); err != nil {
				return err
			}
		case info.IsDir():
			if err := cloneDirectoryTree(cleanRoot, srcPath, dstPath); err != nil {
				return err
			}
		case info.Mode().IsRegular():
			if err := copyFileContents(srcPath, dstPath, info.Mode().Perm()); err != nil {
				return err
			}
		}
	}
	return nil
}

func copyFileContents(srcPath, dstPath string, mode os.FileMode) error {
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()
	if mode == 0 {
		mode = 0o600
	}
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

// promoteStagedCandidateLocked validates the staged node_modules boundary,
// bundles the new extension state alongside the staged profile inside
// stageHome, moves stageHome into an immutable generation directory, and flips
// `active-profile.json` in one atomic context-aware write. Retired generations
// are garbage-collected ONLY when zero in-process and cross-process sessions
// hold an active generation lease, so long-running sessions never lose their
// generation regardless of duration or subsequent cutovers.
func (m *Manager) promoteStagedCandidateLocked(ctx context.Context, stageHome string, nextState persistedState) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := localworkspace.ValidateDSHManagedNodeModulesTree(filepath.Join(stageHome, "profiles", ManagedProfileName)); err != nil {
		return "", newCodedError(ErrCodeStateCorrupt, "Staged extension dependencies failed symlink boundary validation before activation.", err)
	}

	// Bundle the updated state file inside the candidate generation BEFORE
	// moving and switching active-profile.json so half-commits are impossible.
	stateBytes, err := m.encodeStateLocked(nextState)
	if err != nil {
		return "", newCodedError(ErrCodeCommitFailed, "Failed to encode managed extension state for activation.", err)
	}
	if err := privatefs.WriteFileContext(ctx, filepath.Join(stageHome, StateFileName), stateBytes, false); err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return "", err
		}
		return "", newCodedError(ErrCodeCommitFailed, "Failed to stage extension state inside candidate generation.", err)
	}

	generationsDir := localworkspace.DSHManagedGenerationsDir(m.stateDir)
	if err := privatefs.EnsureDir(generationsDir); err != nil {
		return "", newCodedError(ErrCodeCommitFailed, "Failed to prepare managed extension storage for activation.", err)
	}
	tok, err := randomHexToken(6)
	if err != nil {
		return "", newCodedError(ErrCodeCommitFailed, "Failed to allocate managed extension generation identifier.", err)
	}
	nowUTC := m.now().UTC()
	genID := fmt.Sprintf("gen-%d-%s", nowUTC.UnixMilli(), tok)
	genDir := filepath.Join(generationsDir, genID)

	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := os.Rename(stageHome, genDir); err != nil {
		return "", newCodedError(ErrCodeCommitFailed, "Failed to publish verified extension candidate.", err)
	}

	ptr := localworkspace.DSHManagedActiveProfilePointer{
		Schema:       localworkspace.DSHManagedActiveProfilePointerSchema,
		GenerationID: genID,
		UpdatedAt:    nowUTC.Format(time.RFC3339Nano),
	}
	ptrBytes, err := json.MarshalIndent(ptr, "", "  ")
	if err != nil {
		_ = os.RemoveAll(genDir)
		return "", newCodedError(ErrCodeCommitFailed, "Failed to encode active extension profile pointer.", err)
	}
	ptrBytes = append(ptrBytes, '\n')
	if err := privatefs.WriteFileContext(ctx, localworkspace.DSHManagedActiveProfilePointerPath(m.stateDir), ptrBytes, false); err != nil {
		_ = os.RemoveAll(genDir)
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return "", err
		}
		return "", newCodedError(ErrCodeCommitFailed, "Failed to atomically switch active extension profile pointer.", err)
	}

	// Lease-protected GC: reclaim every retired generation that has zero
	// active in-process refcounts and zero cross-process shared OS locks; any
	// generation still used by an active session is skipped and kept intact.
	if entries, readErr := os.ReadDir(generationsDir); readErr == nil {
		for _, entry := range entries {
			name := entry.Name()
			if name == genID {
				continue
			}
			_, _, _ = localworkspace.ReclaimUnusedDSHGeneration(m.stateDir, name)
		}
	}

	return filepath.Join(genDir, "profiles", ManagedProfileName), nil
}

type managedProfileManifest struct {
	Name         string            `json:"name"`
	Private      bool              `json:"private"`
	Dependencies map[string]string `json:"dependencies"`
	DSH          struct {
		Profile struct {
			Bundles []string `json:"bundles"`
		} `json:"profile"`
	} `json:"dsh"`
}

func readManagedProfileManifest(profileDir string) (managedProfileManifest, []byte, error) {
	var manifest managedProfileManifest
	pkgPath := filepath.Join(profileDir, "package.json")
	raw, err := privatefs.ReadFile(pkgPath, maxManifestReadBytes)
	if err != nil {
		return manifest, nil, err
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return manifest, nil, newCodedError(ErrCodeStateCorrupt, "Managed extension configuration file is invalid.", err)
	}
	if manifest.Dependencies == nil {
		manifest.Dependencies = map[string]string{}
	}
	return manifest, raw, nil
}

func writeManagedProfileManifest(profileDir string, manifest managedProfileManifest) error {
	// Ensure core ACP bundles are always present and ordered first.
	bundles := make([]string, 0, len(manifest.DSH.Profile.Bundles)+2)
	bundles = append(bundles, CoreProfileBaseBundle, CoreProfileACPBundle)
	for _, b := range manifest.DSH.Profile.Bundles {
		trimmed := strings.TrimSpace(b)
		if trimmed == "" || trimmed == CoreProfileBaseBundle || trimmed == CoreProfileACPBundle {
			continue
		}
		if !slices.Contains(bundles, trimmed) {
			bundles = append(bundles, trimmed)
		}
	}
	manifest.Name = "dsh-profile-" + ManagedProfileName
	manifest.Private = true
	if manifest.Dependencies == nil {
		manifest.Dependencies = map[string]string{}
	}
	manifest.DSH.Profile.Bundles = bundles
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(filepath.Join(profileDir, "package.json"), encoded, false)
}

// List returns the full authoritative DeepSeek extensions snapshot. It fails
// honestly when saved state, active profile pointer, profile manifests, surface
// files, or settings files are unreadable/corrupted rather than silently
// fabricating an empty list.
func (m *Manager) List(ctx context.Context) (*Snapshot, error) {
	unlock, err := m.lockWithContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	return m.buildSnapshotLocked(ctx)
}

func (m *Manager) resolveLiveBridgeReadiness(install dshInstallInfo) (bridgeReady, readOnlyEnforced bool) {
	if !install.Installed || strings.TrimSpace(install.Version) == "" || !localworkspace.DSHBridgeAvailable() {
		return false, false
	}
	// Strictly require full live in-process handshake verification bound to
	// this exact (BinaryPath, Version) pair; never accept unversioned entries
	// or persisted disk state from previous processes.
	ready, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(install.BinaryPath, install.Version)
	return ready, ready
}

func (m *Manager) recordProbeBridgeState(st *persistedState, install dshInstallInfo, probeRes ProbeResult) {
	if st != nil {
		// Never retain persisted bridge readiness across restarts.
		st.BridgeVerification = nil
	}
	if !install.Installed {
		return
	}
	verified := probeRes.Passed && probeRes.ReadOnlyBridgeVerified
	reason := strings.TrimSpace(probeRes.BridgeFailureReason)
	if !verified && reason == "" {
		if strings.TrimSpace(probeRes.ReasonCode) != "" {
			reason = probeRes.ReasonCode
		} else {
			reason = "live bridge handshake was not confirmed"
		}
	}
	rec := localworkspace.DSHBridgeVerification{
		BinaryPath:           install.BinaryPath,
		DSHVersion:           install.Version,
		BridgeVersion:        probeRes.BridgeVersion,
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        verified,
		PreExecuteRegistered: verified && probeRes.BridgeVerified,
		Verified:             verified,
		FailureReason:        reason,
		VerifiedAt:           probeRes.CheckedAt,
	}
	if !verified {
		rec.ProtocolVersion = 0
	}
	localworkspace.RecordDSHBridgeVerification(rec)
}

func (m *Manager) buildSnapshotLocked(ctx context.Context) (*Snapshot, error) {
	return m.buildSnapshotWithMarketLocked(ctx, nil, false, true)
}

func (m *Manager) buildSnapshotWithMarketLocked(
	ctx context.Context,
	marketOverride *MarketIndexSummary,
	useMarketOverride bool,
	dropMarketIfOversized bool,
) (*Snapshot, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}
	dshSettings, err := localworkspace.ReadDSHSettings(m.stateDir)
	if err != nil {
		return nil, err
	}

	install, effectiveEnv, err := m.resolveInstall(ctx)
	if err != nil {
		return nil, err
	}
	catalog := loadOfficialCatalogOffline(install, m.hostPlatform)
	var cachedMarket *MarketIndexSummary
	if useMarketOverride {
		cachedMarket = marketOverride
	} else {
		cachedMarket = m.readMarketCacheLocked()
	}

	profileDir, genID, err := localworkspace.ResolveDSHManagedProfileDir(m.stateDir)
	if err != nil {
		return nil, newCodedError(ErrCodeStateCorrupt, "Failed to resolve active managed extension profile.", err)
	}
	profileReady := false
	enabledSet := map[string]bool{}
	enabledBundles := []string{}
	installedDeps := map[string]string{}

	if profileDir != "" {
		pkgPath := filepath.Join(profileDir, "package.json")
		exists, statErr := fileExistsOrErr(pkgPath)
		if statErr != nil {
			return nil, newCodedError(ErrCodeStateCorrupt, "Failed to access managed extension profile directory.", statErr)
		}
		if !exists && genID != "" {
			return nil, newCodedError(ErrCodeStateCorrupt, "Active managed extension generation is missing package.json.", nil)
		}
		if exists {
			manifest, _, readErr := readManagedProfileManifest(profileDir)
			if readErr != nil {
				return nil, readErr
			}
			profileReady = true
			installedDeps = manifest.Dependencies
			for _, b := range manifest.DSH.Profile.Bundles {
				enabledSet[b] = true
				enabledBundles = append(enabledBundles, b)
			}
		}
	}

	// Strictly separate:
	//  (1) Static official catalog metadata
	//  (2) Active installed source (`InstalledSource`)
	//  (3) Last failed install/upgrade attempt (`LastFailedAttempt`)
	isInstalledDepTrustedOfficial := func(pkgName string) bool {
		depSpec, inDeps := installedDeps[pkgName]
		if !inDeps {
			return false
		}
		trimmedDep := strings.TrimSpace(depSpec)
		if strings.HasPrefix(trimmedDep, "git+") || strings.Contains(trimmedDep, "://") {
			return false
		}
		saved, hasSaved := st.Extensions[pkgName]
		if !hasSaved {
			return false
		}
		activeSrc := saved.activeInstalledSource(true)
		if activeSrc == nil {
			return false
		}
		return isTrustedOfficialSource(pkgName, activeSrc.SourceType, activeSrc.SourceRegistry, activeSrc.SourceGitURL, catalog)
	}

	applyPersisted := func(entry *ExtensionEntry, isStaticOfficialSlot bool) {
		if entry == nil {
			return
		}
		depSpec, isDepInstalled := installedDeps[entry.PackageName]
		if isDepInstalled {
			entry.Installed = true
			if resolvedVer := readInstalledDepVersion(profileDir, entry.PackageName); resolvedVer != "" {
				entry.InstalledVersion = resolvedVer
			} else if entry.InstalledVersion == "" {
				entry.InstalledVersion = depSpec
			}
		}
		if enabledSet[entry.PackageName] {
			entry.Enabled = true
			entry.Installed = true
		}
		if saved, ok := st.Extensions[entry.PackageName]; ok {
			activeSrc := saved.activeInstalledSource(isDepInstalled)
			if activeSrc != nil {
				entry.SourceType = activeSrc.SourceType
				entry.SourceCommit = activeSrc.SourceCommit
				entry.SourceRegistry = activeSrc.SourceRegistry
				entry.SourceGitURL = activeSrc.SourceGitURL
				entry.SourceGitPath = activeSrc.SourceGitPath
			}
			// Never attribute a failed custom/untrusted-source install attempt
			// onto a static official catalog slot.
			suppressForeignFailure := isStaticOfficialSlot && !isDepInstalled &&
				saved.LastFailedAttempt != nil &&
				saved.LastFailedAttempt.Source != nil &&
				!isTrustedOfficialSource(
					entry.PackageName,
					saved.LastFailedAttempt.Source.SourceType,
					saved.LastFailedAttempt.Source.SourceRegistry,
					saved.LastFailedAttempt.Source.SourceGitURL,
					catalog,
				)
			if !suppressForeignFailure {
				if saved.ProbeStatus != "" {
					entry.ProbeStatus = saved.ProbeStatus
				}
				entry.LastProbeAt = saved.LastProbeAt
				entry.RollbackReasonCode = saved.RollbackReasonCode
				entry.RollbackDiagnostic = saved.RollbackDiagnostic
				if saved.RolledBack && !entry.Enabled {
					entry.Status = "rolled_back"
					return
				}
			}
		}
		if entry.Status == "incompatible" {
			return
		}
		if entry.Enabled {
			entry.Status = "enabled"
		} else if entry.Installed {
			entry.Status = "disabled"
		} else {
			entry.Status = "not_installed"
		}
	}

	titles := map[string][2]string{}
	knownPkgs := map[string]bool{}
	officialCatalogByName := map[string]ExtensionEntry{}

	builtins := make([]ExtensionEntry, 0, len(catalog.Builtins))
	for _, b := range catalog.Builtins {
		officialCatalogByName[b.PackageName] = b
		if _, isDep := installedDeps[b.PackageName]; isDep && !isInstalledDepTrustedOfficial(b.PackageName) {
			// Custom/untrusted-source override sharing an official package name
			// MUST NOT be labeled Official; route it to InstalledExtensions.
			continue
		}
		entry := b
		entry.Official = true
		applyPersisted(&entry, true)
		builtins = append(builtins, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}

	connectors := make([]ExtensionEntry, 0, len(catalog.Connectors)+len(catalog.OnDemand))
	for _, c := range catalog.Connectors {
		officialCatalogByName[c.PackageName] = c
		if _, isDep := installedDeps[c.PackageName]; isDep && !isInstalledDepTrustedOfficial(c.PackageName) {
			continue
		}
		entry := c
		entry.Official = true
		applyPersisted(&entry, true)
		connectors = append(connectors, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}
	for _, od := range catalog.OnDemand {
		officialCatalogByName[od.PackageName] = od
		if _, isDep := installedDeps[od.PackageName]; isDep && !isInstalledDepTrustedOfficial(od.PackageName) {
			continue
		}
		entry := od
		entry.Official = true
		applyPersisted(&entry, true)
		connectors = append(connectors, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}

	// Custom / community / market packages installed in linger-acp dependencies
	// (including packages that share an official package name when their active
	// InstalledSource is NOT a verified trusted official source).
	installedCustom := []ExtensionEntry{}
	depNames := make([]string, 0, len(installedDeps))
	for depName := range installedDeps {
		if knownPkgs[depName] || protectedCoreBundles[depName] {
			continue
		}
		depNames = append(depNames, depName)
	}
	sort.Strings(depNames)
	for _, depName := range depNames {
		defaultSrcType := "npm"
		if strings.HasPrefix(strings.TrimSpace(installedDeps[depName]), "git+") {
			defaultSrcType = "git"
		}
		entry := ExtensionEntry{
			PackageName:      depName,
			Category:         CategoryCustom,
			Title:            humanizeBundleName(depName),
			Installed:        true,
			Enabled:          enabledSet[depName],
			Status:           "disabled",
			InstalledVersion: readInstalledDepVersion(profileDir, depName),
			ProbeStatus:      "unknown",
			OverlapHint:      connectorOverlapHints[depName],
			Official:         false,
			SourceType:       defaultSrcType,
			CanUninstall:     true,
		}
		if catEntry, ok := officialCatalogByName[depName]; ok {
			if catEntry.Title != "" {
				entry.Title = catEntry.Title
			}
			if catEntry.TitleZh != "" {
				entry.TitleZh = catEntry.TitleZh
			}
			if catEntry.OverlapHint != "" && entry.OverlapHint == "" {
				entry.OverlapHint = catEntry.OverlapHint
			}
		}
		pkgDir, dirErr := resolveSafeBundleDirectoryWithErr(profileDir, "", depName)
		if dirErr != nil {
			return nil, newCodedError(ErrCodeStateCorrupt, fmt.Sprintf("Failed to inspect installed extension %s.", depName), dirErr)
		}
		if pkgDir != "" {
			if root, rErr := os.OpenRoot(pkgDir); rErr == nil {
				if rawM, mErr := readBoundedFromRoot(root, "package.json", maxManifestReadBytes); mErr == nil {
					var mf dshPackageManifestJSON
					if json.Unmarshal(rawM, &mf) == nil {
						if mf.Description != "" {
							entry.Description = strings.TrimSpace(mf.Description)
						}
						if mf.Engines.DSH != "" {
							entry.EnginesDSH = strings.TrimSpace(mf.Engines.DSH)
						}
						if mf.DSH != nil && mf.DSH.Bundle != nil {
							entry.Platforms = append([]string(nil), mf.DSH.Bundle.Platforms...)
						}
					}
				}
				if locEn := readBundleLocaleMeta(root, ".", "en"); locEn != nil {
					if locEn.Title != "" {
						entry.Title = locEn.Title
					}
					if locEn.Description != "" {
						entry.Description = locEn.Description
					}
				}
				if locZh := readBundleLocaleMeta(root, ".", "zh"); locZh != nil {
					entry.TitleZh = locZh.Title
					entry.DescriptionZh = locZh.Description
				}
				_ = root.Close()
			}
		}
		applyPersisted(&entry, false)
		// Custom-tier entries are NEVER official unless their active installed
		// source passes trusted official validation (which already routes them
		// to Builtins/Connectors above).
		entry.Official = false
		installedCustom = append(installedCustom, entry)
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}

	// Copy cached market index while strictly preserving each market
	// candidate's OWN source fields and source-derived Official classification.
	// Never overwrite a market Git/custom-registry candidate's source or
	// Official flag with a locally installed official copy of the same package.
	installedMatchesMarketCandidate := func(pkgName string, cand ExtensionEntry) bool {
		if _, isDep := installedDeps[pkgName]; !isDep {
			return false
		}
		saved, ok := st.Extensions[pkgName]
		if !ok {
			return false
		}
		activeSrc := saved.activeInstalledSource(true)
		if activeSrc == nil {
			return false
		}
		if strings.EqualFold(strings.TrimSpace(cand.SourceType), "git") {
			return strings.EqualFold(strings.TrimSpace(activeSrc.SourceType), "git") &&
				strings.TrimSpace(activeSrc.SourceGitURL) == strings.TrimSpace(cand.SourceGitURL) &&
				strings.TrimSpace(activeSrc.SourceCommit) == strings.TrimSpace(cand.SourceCommit) &&
				strings.TrimSpace(activeSrc.SourceGitPath) == strings.TrimSpace(cand.SourceGitPath)
		}
		if strings.EqualFold(strings.TrimSpace(activeSrc.SourceType), "git") {
			return false
		}
		activeReg, aErr := normalizeRegistryURL(activeSrc.SourceRegistry)
		candReg, cErr := normalizeRegistryURL(cand.SourceRegistry)
		if aErr != nil || cErr != nil {
			return false
		}
		return activeReg == candReg
	}

	var marketSummary *MarketIndexSummary
	if cachedMarket != nil {
		copied := *cachedMarket
		copied.Plugins = make([]ExtensionEntry, len(cachedMarket.Plugins))
		for i, p := range cachedMarket.Plugins {
			entry := p
			entry.Official = isTrustedOfficialSource(entry.PackageName, entry.SourceType, entry.SourceRegistry, entry.SourceGitURL, catalog)
			if installedMatchesMarketCandidate(entry.PackageName, entry) {
				entry.Installed = true
				if resolvedVer := readInstalledDepVersion(profileDir, entry.PackageName); resolvedVer != "" {
					entry.InstalledVersion = resolvedVer
				} else if depSpec, ok := installedDeps[entry.PackageName]; ok && entry.InstalledVersion == "" {
					entry.InstalledVersion = depSpec
				}
				entry.Enabled = enabledSet[entry.PackageName]
				if saved, ok := st.Extensions[entry.PackageName]; ok {
					if saved.ProbeStatus != "" {
						entry.ProbeStatus = saved.ProbeStatus
					}
					entry.LastProbeAt = saved.LastProbeAt
					entry.RollbackReasonCode = saved.RollbackReasonCode
					entry.RollbackDiagnostic = saved.RollbackDiagnostic
				}
				if entry.Status != "incompatible" {
					if entry.Enabled {
						entry.Status = "enabled"
					} else {
						entry.Status = "disabled"
					}
				}
			} else {
				entry.Installed = false
				entry.Enabled = false
				entry.InstalledVersion = ""
				if entry.Status != "incompatible" {
					entry.Status = "not_installed"
				}
			}
			copied.Plugins[i] = entry
		}
		marketSummary = &copied
	}

	hostHome := lookupEnvCaseInsensitive(effectiveEnv, "HOME")
	if hostHome == "" {
		hostHome = lookupEnvCaseInsensitive(effectiveEnv, "USERPROFILE")
	}
	hostDSHHome := localworkspace.ResolveHostDSHHome(effectiveEnv, hostHome)
	mcpServers, skills, surfaceErr := discoverExtensionSurface(
		profileDir,
		install,
		enabledBundles,
		titles,
		hostDSHHome,
		dshSettings.AllowHostPlugins,
	)
	if surfaceErr != nil {
		return nil, newCodedError(ErrCodeStateCorrupt, "Failed to inspect enabled DeepSeek extension capabilities.", surfaceErr)
	}

	pnpmAvail := m.pnpmLookup(effectiveEnv) != ""
	bridgeReady, readOnlyEnforced := m.resolveLiveBridgeReadiness(install)

	snap := &Snapshot{
		DSHInstalled:            install.Installed,
		DSHVersion:              install.Version,
		ManagedProfileReady:     profileReady,
		AllowHostPlugins:        dshSettings.AllowHostPlugins,
		BridgeReady:             bridgeReady,
		ReadOnlySweepEnforced:   readOnlyEnforced,
		PackageManagerAvailable: pnpmAvail,
		BuiltinExtensions:       builtins,
		ConnectorExtensions:     connectors,
		InstalledExtensions:     installedCustom,
		MarketIndex:             marketSummary,
		MCPServers:              mcpServers,
		Skills:                  skills,
		UpdatedAt:               m.now().UTC().Format(time.RFC3339),
	}
	if err := checkWireResponseSize(snap); err != nil {
		if dropMarketIfOversized && snap.MarketIndex != nil {
			// Gracefully omit the optional market cache so core installed and
			// official extensions remain readable under the 3 MiB transport budget.
			snap.MarketIndex = nil
			if retryErr := checkWireResponseSize(snap); retryErr != nil {
				return nil, retryErr
			}
			return snap, nil
		}
		return nil, err
	}
	return snap, nil
}

// SetEnabled turns a built-in or installed extension on or off inside an
// isolated staged candidate directory, verifies startup purity against that
// candidate before atomically publishing it, and discards the candidate on any
// failure so live chats are never disrupted.
func (m *Manager) SetEnabled(ctx context.Context, req ToggleRequest) (*ToggleResult, error) {
	pkgName := strings.TrimSpace(req.PackageName)
	if !isValidNPMPackageName(pkgName) {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "The selected extension name is invalid.", nil)
	}
	if protectedCoreBundles[pkgName] {
		return nil, newCodedError(ErrCodeProtectedBundle, "Core assistant components cannot be modified.", nil)
	}

	unlock, err := m.lockWithContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()

	install, effectiveEnv, err := m.resolveInstall(ctx)
	if err != nil {
		return nil, err
	}
	if !install.Installed {
		return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
	}

	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}

	stageHome, stageProfileDir, cleanupStage, err := m.stageCandidateFromLiveLocked()
	if err != nil {
		return nil, err
	}
	defer cleanupStage()

	manifest, _, err := readManagedProfileManifest(stageProfileDir)
	if err != nil {
		return nil, err
	}
	wasEnabled := slices.Contains(manifest.DSH.Profile.Bundles, pkgName)

	// Verify the extension is either a shipped official optional bundle or an
	// installed dependency inside linger-acp.
	catalog := loadOfficialCatalogOffline(install, m.hostPlatform)
	isShippedBuiltin := false
	for _, b := range catalog.Builtins {
		if b.PackageName == pkgName {
			isShippedBuiltin = true
			if b.Status == "incompatible" && req.Enabled {
				return nil, newCodedError(ErrCodeIncompatibleRuntime, "This extension is not compatible with the installed DeepSeek Harness version or operating system.", nil)
			}
			break
		}
	}
	_, isInstalledDep := manifest.Dependencies[pkgName]
	if req.Enabled && !isShippedBuiltin && !isInstalledDep {
		return nil, newCodedError(ErrCodeNotInstalled, "Install this extension before turning it on.", nil)
	}

	// Strictly validate installed dependency manifest before enabling.
	if req.Enabled && isInstalledDep {
		if err := verifyInstalledPackageManifest(stageProfileDir, pkgName, "", install.Version, m.hostPlatform); err != nil {
			return nil, err
		}
	}

	if req.Enabled {
		if !slices.Contains(manifest.DSH.Profile.Bundles, pkgName) {
			manifest.DSH.Profile.Bundles = append(manifest.DSH.Profile.Bundles, pkgName)
		}
	} else {
		filtered := manifest.DSH.Profile.Bundles[:0]
		for _, b := range manifest.DSH.Profile.Bundles {
			if b != pkgName {
				filtered = append(filtered, b)
			}
		}
		manifest.DSH.Profile.Bundles = filtered
	}

	if err := writeManagedProfileManifest(stageProfileDir, manifest); err != nil {
		return nil, err
	}

	// Mandatory isolated ACP stdout purity self-check against the STAGED
	// candidate directory for BOTH enabling and disabling before atomic cutover.
	probeRes := m.probeRunner(ctx, ProbeOptions{
		DSHBinary:         install.BinaryPath,
		DSHVersion:        install.Version,
		ManagedProfileDir: stageProfileDir,
		HostEnv:           effectiveEnv,
		TempBase:          filepath.Join(m.stateDir, "operation-tmp"),
		Now:               m.now,
	})
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.recordProbeBridgeState(&st, install, probeRes)

	if !probeRes.Passed {
		// Candidate is discarded via defer; live profile was NEVER mutated.
		entryState := st.Extensions[pkgName]
		entryState.ProbeStatus = "failed"
		entryState.LastProbeAt = probeRes.CheckedAt
		entryState.RolledBack = true
		entryState.RollbackReasonCode = probeRes.ReasonCode
		entryState.RollbackDiagnostic = probeRes.Diagnostic
		st.Extensions[pkgName] = entryState
		if err := m.writeStateOnlyLocked(ctx, st); err != nil {
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
				return nil, err
			}
			return nil, newCodedError(ErrCodeCommitFailed, "Startup self-check failed and rollback status could not be saved.", err)
		}

		snap, snapErr := m.buildSnapshotLocked(ctx)
		if snapErr != nil {
			return nil, snapErr
		}
		return &ToggleResult{
			PackageName:        pkgName,
			Enabled:            wasEnabled,
			RolledBack:         true,
			ProbeStatus:        "failed",
			RollbackReasonCode: probeRes.ReasonCode,
			Diagnostic:         probeRes.Diagnostic,
			Snapshot:           snap,
		}, nil
	}

	entryState := st.Extensions[pkgName]
	entryState.ProbeStatus = "passed"
	entryState.LastProbeAt = probeRes.CheckedAt
	entryState.RolledBack = false
	entryState.RollbackReasonCode = ""
	entryState.RollbackDiagnostic = ""
	st.Extensions[pkgName] = entryState
	if _, err := m.promoteStagedCandidateLocked(ctx, stageHome, st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked(ctx)
	if err != nil {
		return nil, err
	}
	return &ToggleResult{
		PackageName: pkgName,
		Enabled:     req.Enabled,
		RolledBack:  false,
		ProbeStatus: "passed",
		Snapshot:    snap,
	}, nil
}

// Install installs an official connector, on-demand bundle, verified market
// package, or custom pinned package inside an isolated staged candidate
// directory, strictly validates the installed disk manifest/version/engines,
// runs the mandatory startup purity check on the candidate, and atomically
// publishes the candidate only after all checks pass.
func (m *Manager) Install(ctx context.Context, req InstallRequest) (*InstallResult, error) {
	unlock, err := m.lockWithContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()

	install, effectiveEnv, err := m.resolveInstall(ctx)
	if err != nil {
		return nil, err
	}
	if !install.Installed {
		return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
	}

	catalog := loadOfficialCatalogOffline(install, m.hostPlatform)
	cachedMarket := m.readMarketCacheLocked()

	specInfo, err := resolveAndValidateInstallSpec(req, install.Version, catalog, cachedMarket)
	if err != nil {
		return nil, err
	}
	if protectedCoreBundles[specInfo.PackageName] {
		return nil, newCodedError(ErrCodeProtectedBundle, "Core assistant components cannot be modified.", nil)
	}

	// Non-official / untrusted-source / git extensions ALWAYS require explicit
	// user risk confirmation (judged by trusted source, never bare package name).
	isOfficial := isTrustedOfficialSource(specInfo.PackageName, specInfo.SourceType, specInfo.Registry, specInfo.GitURL, catalog)
	if !isOfficial && !req.ConfirmRisks {
		return nil, newCodedError(
			ErrCodeConfirmationRequired,
			"Confirm the extension safety notice before installing third-party or custom extensions.",
			nil,
		)
	}

	// Hard Air-Gapped Mode gate before any outbound package download.
	if airgap.Enabled() {
		recorder := m.recorder
		if recorder == nil {
			recorder = &networkactivity.Device
		}
		targetHost := "registry.npmjs.org"
		if specInfo.RegistryHost != "" {
			targetHost = specInfo.RegistryHost
		} else if specInfo.GitHost != "" {
			targetHost = specInfo.GitHost
		}
		airgap.RecordBlocked(recorder, networkactivity.Scope{}, marketNetworkSource, "extension_install", targetHost)
		return nil, newCodedError(
			ErrCodeAirgapBlocked,
			"Air-Gapped Mode is active: downloading new extensions from the network is blocked.",
			airgap.ErrBlocked,
		)
	}

	pnpmBin := m.pnpmLookup(effectiveEnv)
	if pnpmBin == "" {
		return nil, newCodedError(
			ErrCodePackageManagerMissing,
			"Extension package installation requires the local Node package installer, which was not found on this computer. Install it first and retry.",
			nil,
		)
	}

	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}

	stageHome, stageProfileDir, cleanupStage, err := m.stageCandidateFromLiveLocked()
	if err != nil {
		return nil, err
	}
	defer cleanupStage()

	prevManifest, _, err := readManagedProfileManifest(stageProfileDir)
	if err != nil {
		return nil, err
	}

	// Build strictly whitelisted command arguments for `dsh plugin --profile linger-acp add ...`
	// executed against the STAGED candidate DSH_HOME (never mutating the live profile).
	args := []string{"plugin", "--profile", ManagedProfileName, "add"}
	if specInfo.Registry != "" {
		args = append(args, "--registry="+specInfo.Registry)
	}
	args = append(args, specInfo.InstallSpec)

	cmdEnv := buildPluginCommandEnv(effectiveEnv, stageHome, pnpmBin)
	cmdCtx, cancel := context.WithTimeout(ctx, pluginCommandTimeout)
	defer cancel()

	_, stderrOut, runErr := m.cmdRunner(cmdCtx, install.BinaryPath, args, cmdEnv, stageProfileDir)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if runErr != nil {
		lowerErr := strings.ToLower(stderrOut + " " + runErr.Error())
		if strings.Contains(lowerErr, "allowbuilds") || strings.Contains(lowerErr, "ignored build scripts") || strings.Contains(lowerErr, "build-blocked") {
			return nil, newCodedError(
				ErrCodeBuildScriptsBlocked,
				"This extension wants to run custom setup scripts during installation, which are strictly blocked for your safety.",
				runErr,
			)
		}
		return nil, newCodedError(
			ErrCodeInvalidPackageSpec,
			fmt.Sprintf("Could not install extension (%s).", sanitizeProbeSample(stderrOut)),
			runErr,
		)
	}

	manifest, _, err := readManagedProfileManifest(stageProfileDir)
	if err != nil {
		return nil, err
	}

	// Determine installed package name if installed via git spec without explicit PackageName.
	installedPkg := specInfo.PackageName
	if installedPkg == "" {
		var added []string
		for dep := range manifest.Dependencies {
			if _, existed := prevManifest.Dependencies[dep]; !existed {
				added = append(added, dep)
			}
		}
		if len(added) == 1 {
			installedPkg = added[0]
		}
	}
	if installedPkg == "" || !isValidNPMPackageName(installedPkg) {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "Installed package could not be identified safely and the candidate was discarded.", nil)
	}
	if protectedCoreBundles[installedPkg] {
		return nil, newCodedError(ErrCodeProtectedBundle, "Core assistant components cannot be modified.", nil)
	}
	if _, inDeps := manifest.Dependencies[installedPkg]; !inDeps {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "Installed package was not recorded in the extension configuration.", nil)
	}

	// Enforce the exact same node_modules symlink/boundary policy BEFORE
	// probing and BEFORE atomic promotion so `add` can never pass probe and
	// later fail at runtime.
	if err := localworkspace.ValidateDSHManagedNodeModulesTree(stageProfileDir); err != nil {
		return nil, newCodedError(
			ErrCodeStateCorrupt,
			"Installed extension created an unsupported dependency symlink layout and was discarded.",
			err,
		)
	}

	// Strict post-install on-disk manifest verification inside the staged candidate:
	// package.json must exist, be readable valid JSON, match package name and
	// pinned version, and pass manifestVersion/platform/engines.dsh checks.
	if err := verifyInstalledPackageManifest(stageProfileDir, installedPkg, specInfo.PinnedVersion, install.Version, m.hostPlatform); err != nil {
		return nil, err
	}

	if !slices.Contains(manifest.DSH.Profile.Bundles, installedPkg) {
		manifest.DSH.Profile.Bundles = append(manifest.DSH.Profile.Bundles, installedPkg)
	}
	if err := writeManagedProfileManifest(stageProfileDir, manifest); err != nil {
		return nil, err
	}

	// Mandatory isolated ACP stdout purity self-check against the STAGED candidate.
	probeRes := m.probeRunner(ctx, ProbeOptions{
		DSHBinary:         install.BinaryPath,
		DSHVersion:        install.Version,
		ManagedProfileDir: stageProfileDir,
		HostEnv:           effectiveEnv,
		TempBase:          filepath.Join(m.stateDir, "operation-tmp"),
		Now:               m.now,
	})
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.recordProbeBridgeState(&st, install, probeRes)

	attemptedSource := persistedExtensionSource{
		SourceType:     specInfo.SourceType,
		SourceCommit:   specInfo.CommitSHA,
		SourceRegistry: specInfo.Registry,
		SourceGitURL:   specInfo.GitURL,
		SourceGitPath:  specInfo.GitPath,
	}

	if !probeRes.Passed {
		// Discard staged candidate completely; live profile, previous dependencies,
		// previous patches, and any active InstalledSource remain 100% untouched.
		_, wasInstalled := prevManifest.Dependencies[installedPkg]
		wasEnabled := slices.Contains(prevManifest.DSH.Profile.Bundles, installedPkg)
		prevEntry := st.Extensions[installedPkg]
		preservedInstalledSource := prevEntry.activeInstalledSource(wasInstalled)

		nextEntry := normalizePersistedExtensionStatus(prevEntry)
		nextEntry.InstalledSource = preservedInstalledSource
		nextEntry.LastFailedAttempt = &persistedFailedAttempt{
			AttemptedAt:        probeRes.CheckedAt,
			RollbackReasonCode: probeRes.ReasonCode,
			RollbackDiagnostic: probeRes.Diagnostic,
			Source:             &attemptedSource,
		}
		if !wasInstalled {
			nextEntry.ProbeStatus = "failed"
			nextEntry.LastProbeAt = probeRes.CheckedAt
			nextEntry.RolledBack = true
			nextEntry.RollbackReasonCode = probeRes.ReasonCode
			nextEntry.RollbackDiagnostic = probeRes.Diagnostic
		}
		st.Extensions[installedPkg] = nextEntry
		if err := m.writeStateOnlyLocked(ctx, st); err != nil {
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
				return nil, err
			}
			return nil, newCodedError(ErrCodeCommitFailed, "Startup self-check failed and rollback status could not be saved.", err)
		}

		snap, snapErr := m.buildSnapshotLocked(ctx)
		if snapErr != nil {
			return nil, snapErr
		}
		return &InstallResult{
			PackageName:        installedPkg,
			Installed:          wasInstalled,
			Enabled:            wasEnabled,
			RolledBack:         true,
			ProbeStatus:        "failed",
			RollbackReasonCode: probeRes.ReasonCode,
			Diagnostic:         probeRes.Diagnostic,
			Snapshot:           snap,
		}, nil
	}

	st.Extensions[installedPkg] = persistedExtensionStatus{
		ProbeStatus:        "passed",
		LastProbeAt:        probeRes.CheckedAt,
		RolledBack:         false,
		RollbackReasonCode: "",
		RollbackDiagnostic: "",
		InstalledSource:    &attemptedSource,
		LastFailedAttempt:  nil,
	}
	if _, err := m.promoteStagedCandidateLocked(ctx, stageHome, st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked(ctx)
	if err != nil {
		return nil, err
	}
	return &InstallResult{
		PackageName: installedPkg,
		Installed:   true,
		Enabled:     true,
		RolledBack:  false,
		ProbeStatus: "passed",
		Snapshot:    snap,
	}, nil
}

// Uninstall removes a non-core extension inside a staged candidate directory,
// strictly running `dsh plugin --profile linger-acp remove` and verifying
// dependencies and disk state before atomically publishing the change. Missing
// tools or failed removals abort cleanly while preserving the live profile.
func (m *Manager) Uninstall(ctx context.Context, req UninstallRequest) (*UninstallResult, error) {
	pkgName := strings.TrimSpace(req.PackageName)
	if !isValidNPMPackageName(pkgName) {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "The selected extension name is invalid.", nil)
	}
	if protectedCoreBundles[pkgName] {
		return nil, newCodedError(ErrCodeProtectedBundle, "Core assistant components cannot be removed.", nil)
	}

	unlock, err := m.lockWithContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()

	liveProfileDir, liveGenID, err := localworkspace.ResolveDSHManagedProfileDir(m.stateDir)
	if err != nil {
		return nil, newCodedError(ErrCodeStateCorrupt, "Failed to read active managed extension profile.", err)
	}
	if liveProfileDir == "" {
		return nil, newCodedError(ErrCodeNotInstalled, "This extension is not installed.", nil)
	}
	hasLivePkg, statErr := fileExistsOrErr(filepath.Join(liveProfileDir, "package.json"))
	if statErr != nil {
		return nil, newCodedError(ErrCodeStateCorrupt, "Failed to access managed extension profile.", statErr)
	}
	if !hasLivePkg {
		if liveGenID != "" {
			return nil, newCodedError(ErrCodeStateCorrupt, "Active managed extension generation is missing package.json.", nil)
		}
		return nil, newCodedError(ErrCodeNotInstalled, "This extension is not installed.", nil)
	}

	liveManifest, _, err := readManagedProfileManifest(liveProfileDir)
	if err != nil {
		return nil, err
	}
	_, hasDep := liveManifest.Dependencies[pkgName]
	inBundles := slices.Contains(liveManifest.DSH.Profile.Bundles, pkgName)
	hasDiskFiles := false
	if rel := packageNodeModulesRelPath(pkgName); rel != "" {
		if _, lErr := os.Lstat(filepath.Join(liveProfileDir, rel)); lErr == nil {
			hasDiskFiles = true
		} else if !errors.Is(lErr, os.ErrNotExist) {
			return nil, newCodedError(ErrCodeStateCorrupt, "Failed to inspect installed extension directory on disk.", lErr)
		}
	}

	if !hasDep && !inBundles && !hasDiskFiles {
		return nil, newCodedError(ErrCodeNotInstalled, "This extension is not installed.", nil)
	}

	install, effectiveEnv, err := m.resolveInstall(ctx)
	if err != nil {
		return nil, err
	}
	catalog := loadOfficialCatalogOffline(install, m.hostPlatform)
	isShippedBuiltin := false
	for _, b := range catalog.Builtins {
		if b.PackageName == pkgName {
			isShippedBuiltin = true
			break
		}
	}
	if !hasDep {
		if isShippedBuiltin {
			return nil, newCodedError(ErrCodeProtectedBundle, "Built-in extensions can be turned off, not uninstalled.", nil)
		}
		// Non-builtin extension is still enabled in bundles or has files on disk,
		// yet is missing from package.json dependencies: refuse cleanly rather
		// than skipping `remove` / disk verification and reporting uninstalled=true.
		return nil, newCodedError(
			ErrCodeUninstallFailed,
			"Extension installation metadata is inconsistent (missing dependency record while still present in profile or disk); keeping previous environment intact.",
			nil,
		)
	}

	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}

	if !install.Installed {
		return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
	}
	pnpmBin := m.pnpmLookup(effectiveEnv)
	if pnpmBin == "" {
		return nil, newCodedError(
			ErrCodePackageManagerMissing,
			"Removing an installed extension requires the local Node package installer, which was not found on this computer.",
			nil,
		)
	}

	stageHome, stageProfileDir, cleanupStage, err := m.stageCandidateFromLiveLocked()
	if err != nil {
		return nil, err
	}
	defer cleanupStage()

	cmdCtx, cancel := context.WithTimeout(ctx, pluginCommandTimeout)
	defer cancel()
	_, stderrOut, runErr := m.cmdRunner(
		cmdCtx,
		install.BinaryPath,
		[]string{"plugin", "--profile", ManagedProfileName, "remove", pkgName},
		buildPluginCommandEnv(effectiveEnv, stageHome, pnpmBin),
		stageProfileDir,
	)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if runErr != nil {
		return nil, newCodedError(
			ErrCodeUninstallFailed,
			fmt.Sprintf("Could not remove extension (%s).", sanitizeProbeSample(stderrOut)),
			runErr,
		)
	}

	manifest, _, err := readManagedProfileManifest(stageProfileDir)
	if err != nil {
		return nil, err
	}
	if _, stillDep := manifest.Dependencies[pkgName]; stillDep {
		return nil, newCodedError(ErrCodeUninstallFailed, "Extension dependency remained present after uninstall; keeping previous environment intact.", nil)
	}
	if rel := packageNodeModulesRelPath(pkgName); rel != "" {
		if _, lstatErr := os.Lstat(filepath.Join(stageProfileDir, rel)); lstatErr == nil {
			return nil, newCodedError(ErrCodeUninstallFailed, "Extension files remained installed on disk after uninstall; keeping previous environment intact.", nil)
		} else if !errors.Is(lstatErr, os.ErrNotExist) {
			return nil, newCodedError(ErrCodeUninstallFailed, "Failed to verify removed extension files.", lstatErr)
		}
	}
	if err := localworkspace.ValidateDSHManagedNodeModulesTree(stageProfileDir); err != nil {
		return nil, newCodedError(ErrCodeUninstallFailed, "Extension dependencies failed boundary validation after uninstall; keeping previous environment intact.", err)
	}

	manifest.DSH.Profile.Bundles = slices.DeleteFunc(manifest.DSH.Profile.Bundles, func(b string) bool {
		return b == pkgName
	})
	if err := writeManagedProfileManifest(stageProfileDir, manifest); err != nil {
		return nil, err
	}

	delete(st.Extensions, pkgName)
	if _, err := m.promoteStagedCandidateLocked(ctx, stageHome, st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked(ctx)
	if err != nil {
		return nil, err
	}
	return &UninstallResult{
		PackageName: pkgName,
		Uninstalled: true,
		Snapshot:    snap,
	}, nil
}

// Probe runs an on-demand isolated startup purity & bridge handshake self-check
// against the active managed profile.
func (m *Manager) Probe(ctx context.Context, req ProbeRequest) (*ProbeResult, error) {
	unlock, err := m.lockWithContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()

	install, effectiveEnv, err := m.resolveInstall(ctx)
	if err != nil {
		return nil, err
	}
	if !install.Installed {
		return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
	}
	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}
	_, stageProfileDir, cleanupStage, err := m.stageCandidateFromLiveLocked()
	if err != nil {
		return nil, err
	}
	defer cleanupStage()

	res := m.probeRunner(ctx, ProbeOptions{
		DSHBinary:         install.BinaryPath,
		DSHVersion:        install.Version,
		ManagedProfileDir: stageProfileDir,
		HostEnv:           effectiveEnv,
		TempBase:          filepath.Join(m.stateDir, "operation-tmp"),
		Now:               m.now,
	})
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.recordProbeBridgeState(&st, install, res)

	if pkgName := strings.TrimSpace(req.PackageName); pkgName != "" && isValidNPMPackageName(pkgName) {
		entry := st.Extensions[pkgName]
		if res.Passed {
			entry.ProbeStatus = "passed"
			entry.RolledBack = false
			entry.RollbackReasonCode = ""
			entry.RollbackDiagnostic = ""
		} else {
			entry.ProbeStatus = "failed"
			entry.RollbackReasonCode = res.ReasonCode
			entry.RollbackDiagnostic = res.Diagnostic
		}
		entry.LastProbeAt = res.CheckedAt
		st.Extensions[pkgName] = entry
	}
	if err := m.writeStateOnlyLocked(ctx, st); err != nil {
		return nil, err
	}

	snap, err := m.buildSnapshotLocked(ctx)
	if err != nil {
		return nil, err
	}
	res.Snapshot = snap
	return &res, nil
}

// RefreshMarket downloads and strictly validates a format-1 plugin market index
// JSON document, enforcing Air-Gapped Mode and persisting the validated cache
// into its own discardable compact-JSON cache file. The wire response carries
// the catalog once (omitting duplicate Snapshot.MarketIndex) and enforces the
// whole-frame byte budget safely below the 4 MiB WebSocket payload limit.
func (m *Manager) RefreshMarket(ctx context.Context, req MarketRefreshRequest) (*MarketRefreshResult, error) {
	unlock, err := m.lockWithContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()

	install, _, err := m.resolveInstall(ctx)
	if err != nil {
		return nil, err
	}
	summary, err := FetchAndValidateMarketIndex(ctx, req.IndexURL, MarketFetchOptions{
		HTTPClient:        m.httpClient,
		Recorder:          m.recorder,
		RuntimeVersion:    install.Version,
		HostPlatform:      m.hostPlatform,
		AllowLoopbackHTTP: m.allowLoopbackHTTP,
		Now:               m.now,
	})
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// Validate the candidate market cache size AND the FULL candidate List and
	// RefreshMarket response sizes BEFORE touching `dsh-market-cache.json` on
	// disk so an oversized catalog is rejected cleanly while preserving any
	// existing valid cache.
	if !isValidCachedMarketSummary(summary) {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Validated extension catalog is empty or malformed.", nil)
	}
	cacheProbeBytes, err := json.Marshal(persistedMarketCache{
		Schema:      MarketCacheSchema,
		MarketIndex: summary,
		UpdatedAt:   m.now().UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		return nil, err
	}
	if len(cacheProbeBytes) > maxMarketCacheBytes {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "The validated extension catalog exceeds the local cache size limit.", nil)
	}
	candidateListSnap, err := m.buildSnapshotWithMarketLocked(ctx, summary, true, false)
	if err != nil {
		return nil, err
	}
	marketOut := candidateListSnap.MarketIndex
	snapForWire := *candidateListSnap
	snapForWire.MarketIndex = nil
	res := &MarketRefreshResult{
		MarketIndex: marketOut,
		Snapshot:    &snapForWire,
	}
	if err := checkWireResponseSize(res); err != nil {
		return nil, err
	}
	if err := m.writeMarketCacheLocked(ctx, summary); err != nil {
		return nil, err
	}
	return res, nil
}

func verifyInstalledPackageManifest(stageProfileDir, installedPkg, pinnedVersion, dshVersion, hostPlatform string) error {
	pkgDir, err := resolveSafeBundleDirectoryWithErr(stageProfileDir, "", installedPkg)
	if err != nil {
		return newCodedError(ErrCodeStateCorrupt, "Failed to inspect installed extension files.", err)
	}
	if pkgDir == "" {
		return newCodedError(
			ErrCodeInvalidPackageSpec,
			"Installed extension files are missing a valid package manifest and were discarded.",
			nil,
		)
	}
	root, err := os.OpenRoot(pkgDir)
	if err != nil {
		return newCodedError(ErrCodeStateCorrupt, "Failed to open installed extension directory.", err)
	}
	defer root.Close()

	rawM, err := readBoundedFromRoot(root, "package.json", maxManifestReadBytes)
	if err != nil {
		return newCodedError(ErrCodeInvalidPackageSpec, "Installed extension is missing a readable package.json manifest.", err)
	}
	var mf dshPackageManifestJSON
	if err := json.Unmarshal(rawM, &mf); err != nil {
		return newCodedError(ErrCodeManifestVersionInvalid, "Installed extension has a corrupted package.json manifest.", err)
	}
	if strings.TrimSpace(mf.Name) != installedPkg {
		return newCodedError(ErrCodeInvalidPackageSpec, "Installed extension package name does not match the requested package.", nil)
	}
	actualVer := strings.TrimSpace(mf.Version)
	if actualVer == "" || !isValidExactSemver(actualVer) {
		return newCodedError(ErrCodeInvalidPackageSpec, "Installed extension package.json is missing a valid version.", nil)
	}
	if strings.TrimSpace(pinnedVersion) != "" && actualVer != strings.TrimSpace(pinnedVersion) {
		return newCodedError(
			ErrCodeInvalidPackageSpec,
			fmt.Sprintf("Installed extension version (%s) did not match the pinned version (%s).", actualVer, strings.TrimSpace(pinnedVersion)),
			nil,
		)
	}
	return validateManifestCompatibility(&mf, dshVersion, hostPlatform)
}

type validatedInstallSpec struct {
	PackageName   string
	PinnedVersion string
	InstallSpec   string
	SourceType    string // official | npm | git
	Registry      string
	RegistryHost  string
	GitURL        string
	GitHost       string
	GitPath       string
	CommitSHA     string
}

func findCachedMarketEntry(market *MarketIndexSummary, pkgName string) (ExtensionEntry, bool) {
	if market == nil || strings.TrimSpace(pkgName) == "" {
		return ExtensionEntry{}, false
	}
	for _, entry := range market.Plugins {
		if entry.PackageName == pkgName {
			return entry, true
		}
	}
	return ExtensionEntry{}, false
}

func findOfficialCatalogEntry(cat officialCatalog, pkgName string) (ExtensionEntry, bool) {
	for _, list := range [][]ExtensionEntry{cat.Builtins, cat.Connectors, cat.OnDemand} {
		for _, entry := range list {
			if entry.PackageName == pkgName {
				return entry, true
			}
		}
	}
	return ExtensionEntry{}, false
}

func buildPinnedGitSpec(rawURL, commit, subPath string) (string, string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !u.IsAbs() || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		!gitRepoPathRe.MatchString(u.Path) || tarballSuffixRe.MatchString(u.Path) {
		return "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension repository URL is invalid.", nil)
	}
	commit = strings.TrimSpace(commit)
	if !isValidCommitSHA(commit) {
		return "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension sources must pin a lowercase 40-character commit hash.", nil)
	}
	spec := "git+" + u.String() + "#" + commit
	if trimmedPath := strings.TrimSpace(subPath); trimmedPath != "" {
		if !isValidRelativePackagePath(trimmedPath) {
			return "", "", newCodedError(ErrCodeInvalidPackageSpec, "Git extension subpath is invalid.", nil)
		}
		spec += "&path:/" + trimmedPath
	}
	return spec, u.Hostname(), nil
}

func resolveAndValidateInstallSpec(
	req InstallRequest,
	dshVersion string,
	catalog officialCatalog,
	cachedMarket *MarketIndexSummary,
) (validatedInstallSpec, error) {
	reqSource := strings.ToLower(strings.TrimSpace(req.SourceType))
	pkgName := strings.TrimSpace(req.PackageName)
	rawSpec := strings.TrimSpace(req.Spec)

	switch reqSource {
	case "", "official", "npm", "git", "market":
	default:
		return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Unsupported extension source type.", nil)
	}

	// Enforce strict agreement between explicit source_type and provided fields/spec
	// so selecting Git with a registry package name (or selecting Registry with
	// a Git URL) is always rejected explicitly rather than silently reclassified.
	if reqSource == "git" {
		if strings.TrimSpace(req.Registry) != "" {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git repository source cannot specify a package registry URL.", nil)
		}
		if rawSpec != "" && !strings.HasPrefix(rawSpec, "git+https://") {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git repository source requires a pinned git+https:// repository URL with a 40-character commit hash.", nil)
		}
		if rawSpec == "" && strings.TrimSpace(req.GitURL) == "" {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git repository source requires a pinned git+https:// repository URL.", nil)
		}
	}
	if reqSource == "npm" || reqSource == "official" {
		if strings.TrimSpace(req.GitURL) != "" || strings.TrimSpace(req.GitCommit) != "" || strings.TrimSpace(req.GitPath) != "" {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Registry source cannot include Git repository fields.", nil)
		}
		if strings.HasPrefix(strings.ToLower(rawSpec), "git+") || strings.Contains(rawSpec, "://") {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Registry source requires an extension package name, not a repository URL.", nil)
		}
		if reqSource == "official" && strings.TrimSpace(req.Registry) != "" && !isTrustedOfficialRegistry(req.Registry) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Official extension installs cannot use a custom registry URL.", nil)
		}
	}

	// When installing from the verified market catalog, bind and pin EVERY
	// identifying field (package name, exact version, source type, registry,
	// git URL, 40-hex commit, git path) against the cached catalog entry so a
	// background catalog refresh can never silently swap the source for the
	// same version after the user reviewed the confirmation dialog.
	if reqSource == "market" {
		if !isValidNPMPackageName(pkgName) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Market installation requires a valid extension package name.", nil)
		}
		entry, ok := findCachedMarketEntry(cachedMarket, pkgName)
		if !ok {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Refresh the extension catalog before installing from it.", nil)
		}
		if entry.Status == "incompatible" {
			return validatedInstallSpec{}, newCodedError(ErrCodeIncompatibleRuntime, "This catalog extension is not compatible with this computer.", nil)
		}
		if strings.TrimSpace(req.Version) == "" || strings.TrimSpace(req.Version) != strings.TrimSpace(entry.AvailableVersion) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Requested version does not match the verified catalog entry; refresh and review again.", nil)
		}
		if entry.SourceType == "git" {
			if strings.TrimSpace(req.Registry) != "" ||
				strings.TrimSpace(req.GitURL) != strings.TrimSpace(entry.SourceGitURL) ||
				strings.TrimSpace(req.GitCommit) != strings.TrimSpace(entry.SourceCommit) ||
				strings.TrimSpace(req.GitPath) != strings.TrimSpace(entry.SourceGitPath) {
				return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Catalog source changed since confirmation; refresh and review again.", nil)
			}
			gitSpec, gitHost, err := buildPinnedGitSpec(entry.SourceGitURL, entry.SourceCommit, entry.SourceGitPath)
			if err != nil {
				return validatedInstallSpec{}, err
			}
			return validatedInstallSpec{
				PackageName:   entry.PackageName,
				PinnedVersion: entry.AvailableVersion,
				InstallSpec:   gitSpec,
				SourceType:    "git",
				GitURL:        entry.SourceGitURL,
				GitHost:       gitHost,
				GitPath:       entry.SourceGitPath,
				CommitSHA:     entry.SourceCommit,
			}, nil
		}
		if !isValidExactSemver(entry.AvailableVersion) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Catalog entry is missing a pinned exact version.", nil)
		}
		if strings.TrimSpace(req.GitURL) != "" || strings.TrimSpace(req.GitCommit) != "" || strings.TrimSpace(req.GitPath) != "" {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Catalog source changed since confirmation; refresh and review again.", nil)
		}
		reqReg, err := normalizeRegistryURL(req.Registry)
		if err != nil {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Registry address must be a valid HTTP(S) URL without credentials.", nil)
		}
		entryReg, err := normalizeRegistryURL(entry.SourceRegistry)
		if err != nil {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Catalog entry contains an invalid registry URL.", nil)
		}
		if reqReg != entryReg {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Catalog registry source changed since confirmation; refresh and review again.", nil)
		}
		var regHost string
		if entryReg != "" {
			if u, uErr := url.Parse(entryReg); uErr == nil {
				regHost = u.Hostname()
			}
		}
		srcType := "npm"
		if isTrustedOfficialSource(entry.PackageName, "official", entryReg, "", catalog) {
			srcType = "official"
		}
		return validatedInstallSpec{
			PackageName:   entry.PackageName,
			PinnedVersion: entry.AvailableVersion,
			InstallSpec:   entry.PackageName + "@" + entry.AvailableVersion,
			SourceType:    srcType,
			Registry:      entryReg,
			RegistryHost:  regHost,
		}, nil
	}

	// Explicit Git fields (`git_url` + `git_commit`) without preformatted `spec`.
	if rawSpec == "" && strings.TrimSpace(req.GitURL) != "" {
		gitSpec, gitHost, err := buildPinnedGitSpec(req.GitURL, req.GitCommit, req.GitPath)
		if err != nil {
			return validatedInstallSpec{}, err
		}
		if pkgName != "" && !isValidNPMPackageName(pkgName) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "The extension package name is invalid.", nil)
		}
		pinnedVer := strings.TrimSpace(req.Version)
		if pinnedVer != "" && !isValidExactSemver(pinnedVer) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Extension version must be an exact version number (for example 1.0.0).", nil)
		}
		return validatedInstallSpec{
			PackageName:   pkgName,
			PinnedVersion: pinnedVer,
			InstallSpec:   gitSpec,
			SourceType:    "git",
			GitURL:        strings.TrimSpace(req.GitURL),
			GitHost:       gitHost,
			GitPath:       strings.TrimSpace(req.GitPath),
			CommitSHA:     strings.TrimSpace(req.GitCommit),
		}, nil
	}

	specInfo, err := validateAndBuildInstallSpec(req, dshVersion)
	if err != nil {
		return validatedInstallSpec{}, err
	}

	// If installing an official catalog entry by package name, bind its exact
	// version from the offline official catalog when not explicitly passed.
	if specInfo.SourceType == "official" && specInfo.PinnedVersion == "" {
		if entry, ok := findOfficialCatalogEntry(catalog, specInfo.PackageName); ok && isValidExactSemver(entry.AvailableVersion) {
			specInfo.PinnedVersion = entry.AvailableVersion
			specInfo.InstallSpec = specInfo.PackageName + "@" + entry.AvailableVersion
		}
	}

	// If the caller omitted source_type and spec (bare package name lookup),
	// bind a matching cached market entry. When the caller EXPLICITLY specified
	// source_type="npm" or "official", NEVER rewrite the request into a Git
	// install (nor into a custom untrusted registry for "official").
	if specInfo.PinnedVersion == "" && specInfo.SourceType != "git" && rawSpec == "" {
		if entry, ok := findCachedMarketEntry(cachedMarket, specInfo.PackageName); ok && isValidExactSemver(entry.AvailableVersion) {
			if entry.SourceType == "git" {
				if reqSource == "npm" || reqSource == "official" {
					return validatedInstallSpec{}, newCodedError(
						ErrCodeInvalidPackageSpec,
						"The extension catalog provides this package as a Git repository source, which does not match the selected registry source.",
						nil,
					)
				}
				gitSpec, gitHost, gErr := buildPinnedGitSpec(entry.SourceGitURL, entry.SourceCommit, entry.SourceGitPath)
				if gErr != nil {
					return validatedInstallSpec{}, gErr
				}
				return validatedInstallSpec{
					PackageName:   entry.PackageName,
					PinnedVersion: entry.AvailableVersion,
					InstallSpec:   gitSpec,
					SourceType:    "git",
					GitURL:        entry.SourceGitURL,
					GitHost:       gitHost,
					GitPath:       entry.SourceGitPath,
					CommitSHA:     entry.SourceCommit,
				}, nil
			}
			if reqSource == "official" && entry.SourceRegistry != "" && !isTrustedOfficialRegistry(entry.SourceRegistry) {
				return specInfo, nil
			}
			specInfo.PinnedVersion = entry.AvailableVersion
			specInfo.InstallSpec = entry.PackageName + "@" + entry.AvailableVersion
			if specInfo.Registry == "" && entry.SourceRegistry != "" {
				if u, uErr := url.Parse(entry.SourceRegistry); uErr == nil {
					specInfo.Registry = u.String()
					specInfo.RegistryHost = u.Hostname()
				}
			}
		}
	}
	return specInfo, nil
}

func validateAndBuildInstallSpec(req InstallRequest, dshVersion string) (validatedInstallSpec, error) {
	rawSpec := strings.TrimSpace(req.Spec)
	pkgName := strings.TrimSpace(req.PackageName)
	version := strings.TrimSpace(req.Version)
	registry := strings.TrimSpace(req.Registry)

	var regHost string
	if registry != "" {
		u, err := url.Parse(registry)
		if err != nil || !u.IsAbs() || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Registry address must be a valid HTTP(S) URL without credentials.", nil)
		}
		registry = u.String()
		regHost = u.Hostname()
	}

	// Reject shell metacharacters, flags, whitespace, or control bytes everywhere.
	for _, field := range []string{rawSpec, pkgName, version} {
		if strings.HasPrefix(field, "-") || containsUnsafeArgChars(field) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "The extension identifier contains unsupported characters.", nil)
		}
	}

	// Case 1: Pinned Git install spec (`git+https://host/org/repo.git#<40-hex-commit>[&path:/sub/dir]`).
	if strings.HasPrefix(rawSpec, "git+https://") {
		basePart, frag, hasFrag := strings.Cut(rawSpec[len("git+"):], "#")
		if !hasFrag {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git extension sources must pin an exact 40-character commit hash.", nil)
		}
		u, err := url.Parse(basePart)
		if err != nil || !u.IsAbs() || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
			!gitRepoPathRe.MatchString(u.Path) || tarballSuffixRe.MatchString(u.Path) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git extension repository URL is invalid.", nil)
		}
		commitPart, extraPart, hasExtra := strings.Cut(frag, "&")
		if !isValidCommitSHA(commitPart) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git extension sources must pin a lowercase 40-character commit hash.", nil)
		}
		subPath := ""
		if hasExtra {
			if !strings.HasPrefix(extraPart, "path:/") || !isValidRelativePackagePath(strings.TrimPrefix(extraPart, "path:/")) {
				return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git extension subpath is invalid.", nil)
			}
			subPath = strings.TrimPrefix(extraPart, "path:/")
		}
		if pkgName != "" && !isValidNPMPackageName(pkgName) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "The extension package name is invalid.", nil)
		}
		if version != "" && !isValidExactSemver(version) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Extension version must be an exact version number (for example 1.0.0).", nil)
		}
		return validatedInstallSpec{
			PackageName:   pkgName,
			PinnedVersion: version,
			InstallSpec:   rawSpec,
			SourceType:    "git",
			GitURL:        u.String(),
			GitHost:       u.Hostname(),
			GitPath:       subPath,
			CommitSHA:     commitPart,
		}, nil
	}

	// Case 2: npm package spec (`pkg` or `pkg@exactVersion`).
	if pkgName == "" && rawSpec != "" {
		namePart, verPart := splitNPMPackageAndVersion(rawSpec)
		pkgName = namePart
		if version == "" {
			version = verPart
		}
	}
	if !isValidNPMPackageName(pkgName) {
		return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Enter a valid extension package name.", nil)
	}
	if version != "" && !isValidExactSemver(version) {
		return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Extension version must be an exact version number (for example 1.0.0).", nil)
	}
	if version == "" && strings.HasPrefix(pkgName, "@deepseek-ai/dsh-") && isValidExactSemver(dshVersion) {
		version = dshVersion
	}

	installSpec := pkgName
	if version != "" {
		installSpec = pkgName + "@" + version
	}
	reqSource := strings.ToLower(strings.TrimSpace(req.SourceType))
	srcType := "npm"
	if strings.HasPrefix(pkgName, "@deepseek-ai/dsh-") && isTrustedOfficialRegistry(registry) && reqSource != "npm" && reqSource != "git" {
		srcType = "official"
	}
	return validatedInstallSpec{
		PackageName:   pkgName,
		PinnedVersion: version,
		InstallSpec:   installSpec,
		SourceType:    srcType,
		Registry:      registry,
		RegistryHost:  regHost,
	}, nil
}

func splitNPMPackageAndVersion(spec string) (name, version string) {
	if strings.HasPrefix(spec, "@") {
		slash := strings.IndexByte(spec, '/')
		if slash < 0 {
			return spec, ""
		}
		at := strings.IndexByte(spec[slash+1:], '@')
		if at < 0 {
			return spec, ""
		}
		splitIdx := slash + 1 + at
		return spec[:splitIdx], spec[splitIdx+1:]
	}
	name, version, _ = strings.Cut(spec, "@")
	return name, version
}

func containsUnsafeArgChars(s string) bool {
	for _, r := range s {
		if r <= 0x20 || r == 0x7f || strings.ContainsRune(";&|`$(){}[]<>\"'\\*?!\n\r\t", r) {
			return true
		}
	}
	return false
}

func normalizeRegistryURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	u, err := url.Parse(trimmed)
	if err != nil || !u.IsAbs() || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("invalid registry url")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	u.Path = strings.TrimRight(u.Path, "/")
	return u.String(), nil
}

func isTrustedOfficialRegistry(registry string) bool {
	norm, err := normalizeRegistryURL(registry)
	if err != nil {
		return false
	}
	return norm == "" || norm == "https://registry.npmjs.org"
}

// isTrustedOfficialSource verifies BOTH that pkgName is in the offline
// `@deepseek-ai/dsh-official-bundles` catalog AND that its installation source
// is trusted (never a git repo or third-party registry masquerading under an
// official package name).
func isTrustedOfficialSource(pkgName, sourceType, registry, gitURL string, cat officialCatalog) bool {
	if !isOfficialPackageName(pkgName, cat) {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(sourceType), "git") || strings.TrimSpace(gitURL) != "" {
		return false
	}
	return isTrustedOfficialRegistry(registry)
}

func isOfficialPackageName(pkgName string, cat officialCatalog) bool {
	for _, entry := range cat.Builtins {
		if entry.PackageName == pkgName {
			return true
		}
	}
	for _, entry := range cat.Connectors {
		if entry.PackageName == pkgName {
			return true
		}
	}
	for _, entry := range cat.OnDemand {
		if entry.PackageName == pkgName {
			return true
		}
	}
	return false
}

func readInstalledDepVersion(profileDir, pkgName string) string {
	if profileDir == "" {
		return ""
	}
	rel := packageNodeModulesRelPath(pkgName)
	if rel == "" {
		return ""
	}
	raw, err := readBoundedRegularFile(filepath.Join(profileDir, rel, "package.json"), maxManifestReadBytes)
	if err != nil {
		return ""
	}
	var mf dshPackageManifestJSON
	if json.Unmarshal(raw, &mf) != nil {
		return ""
	}
	return strings.TrimSpace(mf.Version)
}

func buildPluginCommandEnv(hostEnv map[string]string, dshHomeDir, pnpmBin string) map[string]string {
	env := native.SanitizeDSHEnvironment(hostEnv)
	for k := range env {
		if strings.EqualFold(k, "DSH_HOME") ||
			strings.EqualFold(k, "npm_config_ignore_scripts") {
			delete(env, k)
		}
	}
	env["DSH_HOME"] = dshHomeDir
	// Double-layer enforcement alongside pnpm-workspace.yaml allowBuilds={} and
	// managed .npmrc ignore-scripts=true so lifecycle scripts never execute.
	env["npm_config_ignore_scripts"] = "true"
	if pnpmDir := filepath.Dir(pnpmBin); pnpmDir != "" {
		curPath := lookupEnvCaseInsensitive(env, "PATH")
		if curPath == "" {
			env["PATH"] = pnpmDir
		} else if !strings.Contains(curPath, pnpmDir) {
			env["PATH"] = pnpmDir + string(os.PathListSeparator) + curPath
		}
	}
	return env
}

func detectPnpmBinary(env map[string]string) string {
	if override := lookupEnvCaseInsensitive(env, "LINGER_DSH_PNPM_BIN"); override != "" && fileExists(override) {
		return override
	}
	if p, err := exec.LookPath("pnpm"); err == nil && strings.TrimSpace(p) != "" {
		return p
	}
	home := lookupEnvCaseInsensitive(env, "HOME")
	if home == "" {
		home = lookupEnvCaseInsensitive(env, "USERPROFILE")
	}
	candidates := []string{
		"/opt/homebrew/bin/pnpm",
		"/usr/local/bin/pnpm",
	}
	if home != "" {
		candidates = append(candidates,
			filepath.Join(home, ".local", "share", "pnpm", "pnpm"),
			filepath.Join(home, ".volta", "bin", "pnpm"),
			filepath.Join(home, ".asdf", "shims", "pnpm"),
			filepath.Join(home, ".local", "share", "mise", "shims", "pnpm"),
		)
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}

func defaultCommandRunner(
	ctx context.Context,
	binPath string,
	args []string,
	env map[string]string,
	dir string,
) (string, string, error) {
	cmd := exec.CommandContext(ctx, binPath, args...)
	process.Prepare(cmd)
	cmd.Dir = dir
	envSlice := make([]string, 0, len(env))
	for k, v := range env {
		envSlice = append(envSlice, k+"="+v)
	}
	cmd.Env = envSlice
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &stdout, limit: 32 * 1024}
	cmd.Stderr = &limitedWriter{w: &stderr, limit: 32 * 1024}
	err := cmd.Run()
	return redact.Text(stdout.String()), redact.Text(stderr.String()), err
}

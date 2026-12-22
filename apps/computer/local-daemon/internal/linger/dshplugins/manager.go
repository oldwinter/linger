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
	pluginCommandTimeout = 120 * time.Second
	maxStateFileBytes    = 512 * 1024
	maxMarketCacheBytes  = 4 * 1024 * 1024
	lockPollInterval     = 25 * time.Millisecond
)

type persistedExtensionStatus struct {
	ProbeStatus        string `json:"probe_status,omitempty"`
	LastProbeAt        string `json:"last_probe_at,omitempty"`
	RolledBack         bool   `json:"rolled_back,omitempty"`
	RollbackReasonCode string `json:"rollback_reason_code,omitempty"`
	RollbackDiagnostic string `json:"rollback_diagnostic,omitempty"`
	SourceType         string `json:"source_type,omitempty"`
	SourceCommit       string `json:"source_commit,omitempty"`
	SourceRegistry     string `json:"source_registry,omitempty"`
	SourceGitURL       string `json:"source_git_url,omitempty"`
	SourceGitPath      string `json:"source_git_path,omitempty"`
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
type DSHRuntimeLookup func(ctx context.Context) (binaryPath, version string, env map[string]string, ok bool)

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

func (m *Manager) resolveInstall(ctx context.Context) (dshInstallInfo, map[string]string) {
	env := m.hostEnv
	if m.resolveDSH != nil {
		if binPath, version, runtimeEnv, ok := m.resolveDSH(ctx); ok && strings.TrimSpace(binPath) != "" {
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
			return resolveDSHInstallation(binPath, m.explicitPkgRoot, version, effectiveEnv), effectiveEnv
		}
	}
	return resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, "", env), env
}

func (m *Manager) readStateLocked() (persistedState, error) {
	defaults := persistedState{
		Schema:     StateSchema,
		Extensions: map[string]persistedExtensionStatus{},
	}
	path := m.stateFilePath()
	if path == "" {
		return defaults, nil
	}
	raw, err := privatefs.ReadFile(path, maxStateFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return defaults, nil
		}
		return defaults, newCodedError(ErrCodeStateCorrupt, "Failed to read saved DeepSeek extension state from disk.", err)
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
	return st, nil
}

func (m *Manager) writeStateLocked(st persistedState) error {
	path := m.stateFilePath()
	if path == "" {
		return errors.New("state directory is required to persist extension state")
	}
	if err := privatefs.EnsureDir(filepath.Dir(path)); err != nil {
		return err
	}
	st.Schema = StateSchema
	st.UpdatedAt = m.now().UTC().Format(time.RFC3339Nano)
	encoded, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxStateFileBytes {
		return newCodedError(ErrCodeStateCorrupt, "Extension state exceeded the maximum allowed file size.", nil)
	}
	return privatefs.WriteFile(path, encoded, false)
}

// readMarketCacheLocked loads the discardable validated market index cache from
// its dedicated file. If the cache file is corrupt, oversized, or uses an
// unsupported schema, it is discarded cleanly so list/toggle/refresh operations
// are never wedged.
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
	if err := json.Unmarshal(raw, &cache); err != nil || (cache.Schema != "" && cache.Schema != MarketCacheSchema) || cache.MarketIndex == nil {
		_ = os.Remove(path)
		return nil
	}
	return cache.MarketIndex
}

// writeMarketCacheLocked encodes the validated market cache as compact JSON and
// enforces the encoded byte limit BEFORE touching disk so large catalogs can
// never wedge subsequent reads.
func (m *Manager) writeMarketCacheLocked(summary *MarketIndexSummary) error {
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
	return privatefs.WriteFile(path, encoded, false)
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
	return privatefs.WriteFile(filepath.Join(profileDir, "pnpm-workspace.yaml"), []byte("allowBuilds: {}\n"), false)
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
	liveProfileDir, _, err := localworkspace.ResolveDSHManagedProfileDir(m.stateDir)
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
	// Lifecycle install build scripts remain strictly disabled in every candidate.
	if err := privatefs.WriteFile(filepath.Join(stageProfileDir, "pnpm-workspace.yaml"), []byte("allowBuilds: {}\n"), false); err != nil {
		cleanup()
		return "", "", func() {}, err
	}

	// Clone node_modules into the staged candidate so `dsh plugin add/remove`
	// can never mutate the live profile's dependencies in place.
	liveNodeModules := filepath.Join(liveProfileDir, "node_modules")
	nmInfo, nmErr := os.Lstat(liveNodeModules)
	if nmErr != nil && !errors.Is(nmErr, os.ErrNotExist) {
		cleanup()
		return "", "", func() {}, nmErr
	}
	if nmErr == nil {
		if nmInfo.Mode()&os.ModeSymlink != 0 {
			target, rlErr := os.Readlink(liveNodeModules)
			if rlErr != nil {
				cleanup()
				return "", "", func() {}, rlErr
			}
			if slErr := os.Symlink(target, filepath.Join(stageProfileDir, "node_modules")); slErr != nil {
				cleanup()
				return "", "", func() {}, slErr
			}
		} else if nmInfo.IsDir() {
			if cpErr := cloneDirectoryTree(liveNodeModules, filepath.Join(stageProfileDir, "node_modules")); cpErr != nil {
				cleanup()
				return "", "", func() {}, cpErr
			}
		}
	}

	return stageHome, stageProfileDir, cleanup, nil
}

func cloneDirectoryTree(srcDir, dstDir string) error {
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
			if err := os.Symlink(target, dstPath); err != nil {
				return err
			}
		case info.IsDir():
			if err := cloneDirectoryTree(srcPath, dstPath); err != nil {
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

// promoteStagedCandidateLocked atomically publishes stageHome as a new
// immutable generation and flips `active-profile.json`. If ctx has already
// expired, or if rename / pointer publication fails, the live generation stays
// completely untouched and an explicit error is returned (never falsely claiming
// a rollback).
func (m *Manager) promoteStagedCandidateLocked(ctx context.Context, stageHome string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	generationsDir := localworkspace.DSHManagedGenerationsDir(m.stateDir)
	if err := privatefs.EnsureDir(generationsDir); err != nil {
		return "", newCodedError(ErrCodeCommitFailed, "Failed to prepare managed extension storage for activation.", err)
	}
	tok, err := randomHexToken(6)
	if err != nil {
		return "", newCodedError(ErrCodeCommitFailed, "Failed to allocate managed extension generation identifier.", err)
	}
	genID := fmt.Sprintf("gen-%d-%s", m.now().UTC().UnixMilli(), tok)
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
		UpdatedAt:    m.now().UTC().Format(time.RFC3339Nano),
	}
	ptrBytes, err := json.MarshalIndent(ptr, "", "  ")
	if err != nil {
		_ = os.RemoveAll(genDir)
		return "", newCodedError(ErrCodeCommitFailed, "Failed to encode active extension profile pointer.", err)
	}
	ptrBytes = append(ptrBytes, '\n')
	if err := ctx.Err(); err != nil {
		_ = os.RemoveAll(genDir)
		return "", err
	}
	if err := privatefs.WriteFile(localworkspace.DSHManagedActiveProfilePointerPath(m.stateDir), ptrBytes, false); err != nil {
		_ = os.RemoveAll(genDir)
		return "", newCodedError(ErrCodeCommitFailed, "Failed to atomically switch active extension profile pointer.", err)
	}

	// Best-effort prune of superseded generations (never removing active genID).
	if entries, readErr := os.ReadDir(generationsDir); readErr == nil {
		for _, entry := range entries {
			if entry.Name() == genID {
				continue
			}
			_ = os.RemoveAll(filepath.Join(generationsDir, entry.Name()))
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

func (m *Manager) resolveLiveBridgeReadiness(install dshInstallInfo, st persistedState) (bridgeReady, readOnlyEnforced bool) {
	if !install.Installed || !localworkspace.DSHBridgeAvailable() {
		return false, false
	}
	// Prefer live in-process verification for this exact DSH binary.
	if live, ok := localworkspace.LookupDSHBridgeVerification(install.BinaryPath); ok {
		if install.Version == "" || live.DSHVersion == "" || live.DSHVersion == install.Version {
			ready := live.IsReadOnlyReady()
			return ready, ready
		}
	}
	// Fall back to persisted verification only when both binary path and DSH
	// version match the active installation.
	if st.BridgeVerification != nil && st.BridgeVerification.IsReadOnlyReady() {
		savedBin := filepath.Clean(strings.TrimSpace(st.BridgeVerification.BinaryPath))
		curBin := filepath.Clean(strings.TrimSpace(install.BinaryPath))
		if savedBin != "" && curBin != "" && savedBin == curBin &&
			(install.Version == "" || st.BridgeVerification.DSHVersion == install.Version) {
			return true, true
		}
	}
	return false, false
}

func (m *Manager) recordProbeBridgeState(st *persistedState, install dshInstallInfo, probeRes ProbeResult) {
	if st == nil || !install.Installed {
		return
	}
	if !probeRes.BridgeVerified && !probeRes.ReadOnlyBridgeVerified && probeRes.BridgeFailureReason == "" {
		return
	}
	rec := localworkspace.DSHBridgeVerification{
		BinaryPath:           install.BinaryPath,
		DSHVersion:           install.Version,
		BridgeVersion:        probeRes.BridgeVersion,
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        probeRes.ReadOnlyBridgeVerified,
		PreExecuteRegistered: probeRes.BridgeVerified,
		Verified:             probeRes.ReadOnlyBridgeVerified,
		FailureReason:        probeRes.BridgeFailureReason,
		VerifiedAt:           probeRes.CheckedAt,
	}
	if !probeRes.ReadOnlyBridgeVerified {
		rec.ProtocolVersion = 0
	}
	st.BridgeVerification = &rec
	localworkspace.RecordDSHBridgeVerification(rec)
}

func (m *Manager) buildSnapshotLocked(ctx context.Context) (*Snapshot, error) {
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

	install, effectiveEnv := m.resolveInstall(ctx)
	catalog := loadOfficialCatalogOffline(install, m.hostPlatform)
	cachedMarket := m.readMarketCacheLocked()

	profileDir, _, err := localworkspace.ResolveDSHManagedProfileDir(m.stateDir)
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

	applyPersisted := func(entry *ExtensionEntry) {
		if entry == nil {
			return
		}
		if depVer, ok := installedDeps[entry.PackageName]; ok {
			entry.Installed = true
			if resolvedVer := readInstalledDepVersion(profileDir, entry.PackageName); resolvedVer != "" {
				entry.InstalledVersion = resolvedVer
			} else if entry.InstalledVersion == "" {
				entry.InstalledVersion = depVer
			}
		}
		if enabledSet[entry.PackageName] {
			entry.Enabled = true
			entry.Installed = true
		}
		if saved, ok := st.Extensions[entry.PackageName]; ok {
			if saved.ProbeStatus != "" {
				entry.ProbeStatus = saved.ProbeStatus
			}
			entry.LastProbeAt = saved.LastProbeAt
			entry.RollbackReasonCode = saved.RollbackReasonCode
			entry.RollbackDiagnostic = saved.RollbackDiagnostic
			if saved.SourceType != "" && entry.SourceType == "" {
				entry.SourceType = saved.SourceType
			}
			if saved.SourceCommit != "" && entry.SourceCommit == "" {
				entry.SourceCommit = saved.SourceCommit
			}
			if saved.SourceRegistry != "" && entry.SourceRegistry == "" {
				entry.SourceRegistry = saved.SourceRegistry
			}
			if saved.SourceGitURL != "" && entry.SourceGitURL == "" {
				entry.SourceGitURL = saved.SourceGitURL
			}
			if saved.SourceGitPath != "" && entry.SourceGitPath == "" {
				entry.SourceGitPath = saved.SourceGitPath
			}
			if saved.RolledBack && !entry.Enabled {
				entry.Status = "rolled_back"
				return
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

	builtins := make([]ExtensionEntry, 0, len(catalog.Builtins))
	for _, b := range catalog.Builtins {
		entry := b
		entry.Official = true
		applyPersisted(&entry)
		builtins = append(builtins, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}

	connectors := make([]ExtensionEntry, 0, len(catalog.Connectors)+len(catalog.OnDemand))
	for _, c := range catalog.Connectors {
		entry := c
		entry.Official = true
		applyPersisted(&entry)
		connectors = append(connectors, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}
	for _, od := range catalog.OnDemand {
		entry := od
		entry.Official = true
		applyPersisted(&entry)
		connectors = append(connectors, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}

	// Custom / community / market packages installed in linger-acp dependencies
	// that aren't already represented in Builtins or Connectors.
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
			SourceType:       "npm",
			CanUninstall:     true,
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
		applyPersisted(&entry)
		installedCustom = append(installedCustom, entry)
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}

	// Copy cached market index and overlay current installed/enabled statuses.
	var marketSummary *MarketIndexSummary
	if cachedMarket != nil {
		copied := *cachedMarket
		copied.Plugins = make([]ExtensionEntry, len(cachedMarket.Plugins))
		for i, p := range cachedMarket.Plugins {
			entry := p
			entry.Official = isOfficialPackageName(entry.PackageName, catalog)
			applyPersisted(&entry)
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
	bridgeReady, readOnlyEnforced := m.resolveLiveBridgeReadiness(install, st)

	return &Snapshot{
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
	}, nil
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

	install, effectiveEnv := m.resolveInstall(ctx)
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

	if !req.Enabled {
		if _, err := m.promoteStagedCandidateLocked(ctx, stageHome); err != nil {
			return nil, err
		}
		entryState := st.Extensions[pkgName]
		entryState.RolledBack = false
		entryState.RollbackReasonCode = ""
		entryState.RollbackDiagnostic = ""
		st.Extensions[pkgName] = entryState
		if err := m.writeStateLocked(st); err != nil {
			return nil, err
		}
		snap, err := m.buildSnapshotLocked(ctx)
		if err != nil {
			return nil, err
		}
		return &ToggleResult{
			PackageName: pkgName,
			Enabled:     false,
			RolledBack:  false,
			ProbeStatus: "skipped",
			Snapshot:    snap,
		}, nil
	}

	// Mandatory isolated ACP stdout purity self-check against the STAGED
	// candidate directory before atomic cutover.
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
		if err := m.writeStateLocked(st); err != nil {
			return nil, newCodedError(ErrCodeCommitFailed, "Startup self-check failed and rollback status could not be saved.", err)
		}

		snap, snapErr := m.buildSnapshotLocked(ctx)
		if snapErr != nil {
			return nil, snapErr
		}
		return &ToggleResult{
			PackageName:        pkgName,
			Enabled:            false,
			RolledBack:         true,
			ProbeStatus:        "failed",
			RollbackReasonCode: probeRes.ReasonCode,
			Diagnostic:         probeRes.Diagnostic,
			Snapshot:           snap,
		}, nil
	}

	if _, err := m.promoteStagedCandidateLocked(ctx, stageHome); err != nil {
		return nil, err
	}
	entryState := st.Extensions[pkgName]
	entryState.ProbeStatus = "passed"
	entryState.LastProbeAt = probeRes.CheckedAt
	entryState.RolledBack = false
	entryState.RollbackReasonCode = ""
	entryState.RollbackDiagnostic = ""
	st.Extensions[pkgName] = entryState
	if err := m.writeStateLocked(st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked(ctx)
	if err != nil {
		return nil, err
	}
	return &ToggleResult{
		PackageName: pkgName,
		Enabled:     true,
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

	install, effectiveEnv := m.resolveInstall(ctx)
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

	// Non-official / community / git extensions ALWAYS require explicit user risk confirmation.
	isOfficial := isOfficialPackageName(specInfo.PackageName, catalog)
	if (!isOfficial || specInfo.SourceType == "git") && !req.ConfirmRisks {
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

	if !probeRes.Passed {
		// Discard staged candidate completely; live profile, previous dependencies,
		// and previous patches remain 100% untouched.
		st.Extensions[installedPkg] = persistedExtensionStatus{
			ProbeStatus:        "failed",
			LastProbeAt:        probeRes.CheckedAt,
			RolledBack:         true,
			RollbackReasonCode: probeRes.ReasonCode,
			RollbackDiagnostic: probeRes.Diagnostic,
			SourceType:         specInfo.SourceType,
			SourceCommit:       specInfo.CommitSHA,
			SourceRegistry:     specInfo.Registry,
			SourceGitURL:       specInfo.GitURL,
			SourceGitPath:      specInfo.GitPath,
		}
		if err := m.writeStateLocked(st); err != nil {
			return nil, newCodedError(ErrCodeCommitFailed, "Startup self-check failed and rollback status could not be saved.", err)
		}

		snap, snapErr := m.buildSnapshotLocked(ctx)
		if snapErr != nil {
			return nil, snapErr
		}
		return &InstallResult{
			PackageName:        installedPkg,
			Installed:          false,
			Enabled:            false,
			RolledBack:         true,
			ProbeStatus:        "failed",
			RollbackReasonCode: probeRes.ReasonCode,
			Diagnostic:         probeRes.Diagnostic,
			Snapshot:           snap,
		}, nil
	}

	if _, err := m.promoteStagedCandidateLocked(ctx, stageHome); err != nil {
		return nil, err
	}

	st.Extensions[installedPkg] = persistedExtensionStatus{
		ProbeStatus:        "passed",
		LastProbeAt:        probeRes.CheckedAt,
		RolledBack:         false,
		RollbackReasonCode: "",
		RollbackDiagnostic: "",
		SourceType:         specInfo.SourceType,
		SourceCommit:       specInfo.CommitSHA,
		SourceRegistry:     specInfo.Registry,
		SourceGitURL:       specInfo.GitURL,
		SourceGitPath:      specInfo.GitPath,
	}
	if err := m.writeStateLocked(st); err != nil {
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

	liveProfileDir, _, err := localworkspace.ResolveDSHManagedProfileDir(m.stateDir)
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
		return nil, newCodedError(ErrCodeNotInstalled, "This extension is not installed.", nil)
	}

	liveManifest, _, err := readManagedProfileManifest(liveProfileDir)
	if err != nil {
		return nil, err
	}
	_, hasDep := liveManifest.Dependencies[pkgName]
	inBundles := slices.Contains(liveManifest.DSH.Profile.Bundles, pkgName)
	if !hasDep && !inBundles {
		return nil, newCodedError(ErrCodeNotInstalled, "This extension is not installed.", nil)
	}

	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}

	install, effectiveEnv := m.resolveInstall(ctx)
	var pnpmBin string
	if hasDep {
		if !install.Installed {
			return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
		}
		pnpmBin = m.pnpmLookup(effectiveEnv)
		if pnpmBin == "" {
			return nil, newCodedError(
				ErrCodePackageManagerMissing,
				"Removing an installed extension requires the local Node package installer, which was not found on this computer.",
				nil,
			)
		}
	}

	stageHome, stageProfileDir, cleanupStage, err := m.stageCandidateFromLiveLocked()
	if err != nil {
		return nil, err
	}
	defer cleanupStage()

	if hasDep {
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
	}

	manifest, _, err := readManagedProfileManifest(stageProfileDir)
	if err != nil {
		return nil, err
	}
	if hasDep {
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
	}

	manifest.DSH.Profile.Bundles = slices.DeleteFunc(manifest.DSH.Profile.Bundles, func(b string) bool {
		return b == pkgName
	})
	if err := writeManagedProfileManifest(stageProfileDir, manifest); err != nil {
		return nil, err
	}

	if _, err := m.promoteStagedCandidateLocked(ctx, stageHome); err != nil {
		return nil, err
	}

	delete(st.Extensions, pkgName)
	if err := m.writeStateLocked(st); err != nil {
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

	install, effectiveEnv := m.resolveInstall(ctx)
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
	if err := m.writeStateLocked(st); err != nil {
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
// into its own discardable compact-JSON cache file.
func (m *Manager) RefreshMarket(ctx context.Context, req MarketRefreshRequest) (*MarketRefreshResult, error) {
	unlock, err := m.lockWithContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()

	install, _ := m.resolveInstall(ctx)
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
	if err := m.writeMarketCacheLocked(summary); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked(ctx)
	if err != nil {
		return nil, err
	}
	return &MarketRefreshResult{
		MarketIndex: snap.MarketIndex,
		Snapshot:    snap,
	}, nil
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
	if strings.TrimSpace(pinnedVersion) != "" && strings.TrimSpace(mf.Version) != strings.TrimSpace(pinnedVersion) {
		return newCodedError(
			ErrCodeInvalidPackageSpec,
			fmt.Sprintf("Installed extension version (%s) did not match the pinned version (%s).", strings.TrimSpace(mf.Version), strings.TrimSpace(pinnedVersion)),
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

	// When installing from the verified market catalog, bind and pin exact
	// version, source type, registry, or git URL + commit hash + path from the
	// validated market entry.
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
		if req.Version != "" && strings.TrimSpace(req.Version) != entry.AvailableVersion {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Requested version does not match the verified catalog entry.", nil)
		}
		if entry.SourceType == "git" {
			if req.GitCommit != "" && strings.TrimSpace(req.GitCommit) != entry.SourceCommit {
				return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Requested commit does not match the verified catalog entry.", nil)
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
		var regHost string
		registry := strings.TrimSpace(entry.SourceRegistry)
		if registry != "" {
			u, err := url.Parse(registry)
			if err != nil || !u.IsAbs() || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
				return validatedInstallSpec{}, newCodedError(ErrCodeInvalidMarketIndex, "Catalog entry contains an invalid registry URL.", nil)
			}
			registry = u.String()
			regHost = u.Hostname()
		}
		srcType := "npm"
		if isOfficialPackageName(entry.PackageName, catalog) {
			srcType = "official"
		}
		return validatedInstallSpec{
			PackageName:   entry.PackageName,
			PinnedVersion: entry.AvailableVersion,
			InstallSpec:   entry.PackageName + "@" + entry.AvailableVersion,
			SourceType:    srcType,
			Registry:      registry,
			RegistryHost:  regHost,
		}, nil
	}

	// Explicit Git fields (`git_url` + `git_commit`) without preformatted `spec`.
	if strings.TrimSpace(req.Spec) == "" && strings.TrimSpace(req.GitURL) != "" {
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

	// If the caller also passed an entry matching a cached market item without
	// setting source_type="market", still reject unpinned official installs
	// when a pinned market source exists and no explicit spec was provided.
	if specInfo.PinnedVersion == "" && specInfo.SourceType != "git" && strings.TrimSpace(req.Spec) == "" {
		if entry, ok := findCachedMarketEntry(cachedMarket, specInfo.PackageName); ok && isValidExactSemver(entry.AvailableVersion) {
			if entry.SourceType == "git" {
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
	srcType := "npm"
	if strings.HasPrefix(pkgName, "@deepseek-ai/dsh-") {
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
		if strings.EqualFold(k, "DSH_HOME") {
			delete(env, k)
		}
	}
	env["DSH_HOME"] = dshHomeDir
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

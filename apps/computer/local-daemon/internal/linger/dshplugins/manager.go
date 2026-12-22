package dshplugins

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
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
	maxStateFileBytes    = 2 * 1024 * 1024
)

type persistedExtensionStatus struct {
	ProbeStatus        string `json:"probe_status,omitempty"`
	LastProbeAt        string `json:"last_probe_at,omitempty"`
	RolledBack         bool   `json:"rolled_back,omitempty"`
	RollbackDiagnostic string `json:"rollback_diagnostic,omitempty"`
	SourceType         string `json:"source_type,omitempty"`
	SourceCommit       string `json:"source_commit,omitempty"`
	SourceRegistry     string `json:"source_registry,omitempty"`
}

type persistedState struct {
	Schema      string                              `json:"schema"`
	Extensions  map[string]persistedExtensionStatus `json:"extensions,omitempty"`
	MarketIndex *MarketIndexSummary                 `json:"market_index,omitempty"`
	UpdatedAt   string                              `json:"updated_at,omitempty"`
}

// CommandRunner executes a controlled `dsh plugin --profile linger-acp ...`
// command without invoking a shell. Injectable for deterministic testing.
type CommandRunner func(ctx context.Context, binPath string, args []string, env map[string]string, dir string) (stdout, stderr string, err error)

// ProbeRunner executes the isolated ACP stdout purity self-check. Injectable
// for deterministic testing; defaults to ProbeProfileStdoutPurity.
type ProbeRunner func(ctx context.Context, opts ProbeOptions) ProbeResult

// ManagerOptions configures a DeepSeek Harness extensions Manager.
type ManagerOptions struct {
	StateDir          string
	DSHBinaryPath     string
	DSHPackageRoot    string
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
// inside `<stateDir>/dsh-managed/profiles/linger-acp`.
type Manager struct {
	mu                sync.Mutex
	stateDir          string
	explicitBinary    string
	explicitPkgRoot   string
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
		stateDir:          strings.TrimSpace(opts.StateDir),
		explicitBinary:    strings.TrimSpace(opts.DSHBinaryPath),
		explicitPkgRoot:   strings.TrimSpace(opts.DSHPackageRoot),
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

func (m *Manager) managedProfileDir() string {
	return localworkspace.DSHManagedProfileDir(m.stateDir)
}

func (m *Manager) stateFilePath() string {
	home := m.managedHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, StateFileName)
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
	return privatefs.WriteFile(path, encoded, false)
}

func (m *Manager) ensureManagedProfileLocked() (string, error) {
	profileDir := m.managedProfileDir()
	if profileDir == "" {
		return "", errors.New("state directory is required to initialize isolated DeepSeek extension environment")
	}
	if err := privatefs.EnsureDir(profileDir); err != nil {
		return "", err
	}
	pkgPath := filepath.Join(profileDir, "package.json")
	if !fileExists(pkgPath) {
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
			return "", err
		}
		encoded = append(encoded, '\n')
		if err := privatefs.WriteFile(pkgPath, encoded, false); err != nil {
			return "", err
		}
	}
	cordisRoot := filepath.Join(profileDir, "cordis.yml")
	if !fileExists(cordisRoot) {
		if err := privatefs.WriteFile(cordisRoot, []byte("[]\n"), false); err != nil {
			return "", err
		}
	}
	// Default pnpm-workspace.yaml strictly blocks unapproved lifecycle build scripts.
	wsFile := filepath.Join(profileDir, "pnpm-workspace.yaml")
	if !fileExists(wsFile) {
		if err := privatefs.WriteFile(wsFile, []byte("allowBuilds: {}\n"), false); err != nil {
			return "", err
		}
	}
	return profileDir, nil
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
// honestly when saved state or settings files are unreadable/corrupted rather
// than silently fabricating an empty list.
func (m *Manager) List(ctx context.Context) (*Snapshot, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.buildSnapshotLocked()
}

func (m *Manager) buildSnapshotLocked() (*Snapshot, error) {
	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}
	dshSettings, err := localworkspace.ReadDSHSettings(m.stateDir)
	if err != nil {
		return nil, err
	}

	install := resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, m.hostEnv)
	catalog := loadOfficialCatalogOffline(install, m.hostPlatform)

	profileDir := m.managedProfileDir()
	profileReady := false
	enabledSet := map[string]bool{}
	enabledBundles := []string{}
	installedDeps := map[string]string{}

	if profileDir != "" && fileExists(filepath.Join(profileDir, "package.json")) {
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
			entry.RollbackDiagnostic = saved.RollbackDiagnostic
			if saved.SourceType != "" && entry.SourceType == "" {
				entry.SourceType = saved.SourceType
			}
			if saved.SourceCommit != "" {
				entry.SourceCommit = saved.SourceCommit
			}
			if saved.SourceRegistry != "" {
				entry.SourceRegistry = saved.SourceRegistry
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
		applyPersisted(&entry)
		builtins = append(builtins, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}

	connectors := make([]ExtensionEntry, 0, len(catalog.Connectors)+len(catalog.OnDemand))
	for _, c := range catalog.Connectors {
		entry := c
		applyPersisted(&entry)
		connectors = append(connectors, entry)
		knownPkgs[entry.PackageName] = true
		titles[entry.PackageName] = [2]string{entry.Title, entry.TitleZh}
	}
	for _, od := range catalog.OnDemand {
		entry := od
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
			SourceType:       "npm",
			CanUninstall:     true,
		}
		if pkgDir := resolveSafeBundleDirectory(profileDir, "", depName); pkgDir != "" {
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
	if st.MarketIndex != nil {
		copied := *st.MarketIndex
		copied.Plugins = make([]ExtensionEntry, len(st.MarketIndex.Plugins))
		for i, p := range st.MarketIndex.Plugins {
			entry := p
			applyPersisted(&entry)
			copied.Plugins[i] = entry
		}
		marketSummary = &copied
	}

	hostHome := lookupEnvCaseInsensitive(m.hostEnv, "HOME")
	if hostHome == "" {
		hostHome = lookupEnvCaseInsensitive(m.hostEnv, "USERPROFILE")
	}
	hostDSHHome := localworkspace.ResolveHostDSHHome(m.hostEnv, hostHome)
	mcpServers, skills := discoverExtensionSurface(
		profileDir,
		install,
		enabledBundles,
		titles,
		hostDSHHome,
		dshSettings.AllowHostPlugins,
	)

	pnpmAvail := m.pnpmLookup(m.hostEnv) != ""
	bridgeReady := localworkspace.DSHBridgeAvailable()

	return &Snapshot{
		DSHInstalled:            install.Installed,
		DSHVersion:              install.Version,
		ManagedProfileReady:     profileReady,
		AllowHostPlugins:        dshSettings.AllowHostPlugins,
		BridgeReady:             bridgeReady,
		ReadOnlySweepEnforced:   bridgeReady,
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

// SetEnabled turns a built-in or installed extension on or off in `linger-acp`.
// Turning an extension ON triggers a mandatory isolated startup purity check;
// if the check fails, the extension is automatically rolled back to disabled
// and a human-readable diagnostic is persisted.
func (m *Manager) SetEnabled(ctx context.Context, req ToggleRequest) (*ToggleResult, error) {
	pkgName := strings.TrimSpace(req.PackageName)
	if !isValidNPMPackageName(pkgName) {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "The selected extension name is invalid.", nil)
	}
	if protectedCoreBundles[pkgName] {
		return nil, newCodedError(ErrCodeProtectedBundle, "Core assistant components cannot be modified.", nil)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	install := resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, m.hostEnv)
	if !install.Installed {
		return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
	}

	profileDir, err := m.ensureManagedProfileLocked()
	if err != nil {
		return nil, err
	}
	manifest, prevRaw, err := readManagedProfileManifest(profileDir)
	if err != nil {
		return nil, err
	}
	st, err := m.readStateLocked()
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

	// Validate installed package manifest compatibility before enabling.
	if req.Enabled && isInstalledDep {
		if pkgDir := resolveSafeBundleDirectory(profileDir, install.PackageRoot, pkgName); pkgDir != "" {
			if rawM, rErr := readBoundedRegularFile(filepath.Join(pkgDir, "package.json"), maxManifestReadBytes); rErr == nil {
				var mf dshPackageManifestJSON
				if json.Unmarshal(rawM, &mf) == nil {
					if vErr := validateManifestCompatibility(&mf, install.Version, m.hostPlatform); vErr != nil {
						return nil, vErr
					}
				}
			}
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

	if err := writeManagedProfileManifest(profileDir, manifest); err != nil {
		return nil, err
	}

	if !req.Enabled {
		entryState := st.Extensions[pkgName]
		entryState.RolledBack = false
		entryState.RollbackDiagnostic = ""
		st.Extensions[pkgName] = entryState
		if err := m.writeStateLocked(st); err != nil {
			return nil, err
		}
		snap, err := m.buildSnapshotLocked()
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

	// Mandatory isolated ACP stdout purity self-check before finalizing enablement.
	probeRes := m.probeRunner(ctx, ProbeOptions{
		DSHBinary:         install.BinaryPath,
		ManagedProfileDir: profileDir,
		HostEnv:           m.hostEnv,
		TempBase:          filepath.Join(m.stateDir, "operation-tmp"),
		Now:               m.now,
	})
	if !probeRes.Passed {
		// Automatic rollback: restore previous package.json so normal chats stay clean.
		_ = privatefs.WriteFile(filepath.Join(profileDir, "package.json"), prevRaw, false)
		entryState := st.Extensions[pkgName]
		entryState.ProbeStatus = "failed"
		entryState.LastProbeAt = probeRes.CheckedAt
		entryState.RolledBack = true
		entryState.RollbackDiagnostic = probeRes.Diagnostic
		st.Extensions[pkgName] = entryState
		_ = m.writeStateLocked(st)

		snap, snapErr := m.buildSnapshotLocked()
		if snapErr != nil {
			return nil, snapErr
		}
		return &ToggleResult{
			PackageName: pkgName,
			Enabled:     false,
			RolledBack:  true,
			ProbeStatus: "failed",
			Diagnostic:  probeRes.Diagnostic,
			Snapshot:    snap,
		}, nil
	}

	entryState := st.Extensions[pkgName]
	entryState.ProbeStatus = "passed"
	entryState.LastProbeAt = probeRes.CheckedAt
	entryState.RolledBack = false
	entryState.RollbackDiagnostic = ""
	st.Extensions[pkgName] = entryState
	if err := m.writeStateLocked(st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked()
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

// Install installs an official connector, on-demand bundle, market package, or
// custom package into `linger-acp`, validates manifest/platform/runtime rules,
// and executes the mandatory startup purity check with automatic rollback.
func (m *Manager) Install(ctx context.Context, req InstallRequest) (*InstallResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	install := resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, m.hostEnv)
	if !install.Installed {
		return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
	}

	specInfo, err := validateAndBuildInstallSpec(req, install.Version)
	if err != nil {
		return nil, err
	}
	if protectedCoreBundles[specInfo.PackageName] {
		return nil, newCodedError(ErrCodeProtectedBundle, "Core assistant components cannot be modified.", nil)
	}

	// Non-official / community / git extensions require explicit user risk confirmation.
	isOfficial := isOfficialPackageName(specInfo.PackageName, loadOfficialCatalogOffline(install, m.hostPlatform))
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

	pnpmBin := m.pnpmLookup(m.hostEnv)
	if pnpmBin == "" {
		return nil, newCodedError(
			ErrCodePackageManagerMissing,
			"Extension package installation requires the local Node package installer, which was not found on this computer. Install it first and retry.",
			nil,
		)
	}

	profileDir, err := m.ensureManagedProfileLocked()
	if err != nil {
		return nil, err
	}
	_, prevRaw, err := readManagedProfileManifest(profileDir)
	if err != nil {
		return nil, err
	}
	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}

	// Build strictly whitelisted command arguments for `dsh plugin --profile linger-acp add ...`.
	args := []string{"plugin", "--profile", ManagedProfileName, "add"}
	if specInfo.Registry != "" {
		args = append(args, "--registry="+specInfo.Registry)
	}
	args = append(args, specInfo.InstallSpec)

	cmdEnv := m.buildPluginCommandEnv(pnpmBin)
	cmdCtx, cancel := context.WithTimeout(ctx, pluginCommandTimeout)
	defer cancel()

	_, stderrOut, runErr := m.cmdRunner(cmdCtx, install.BinaryPath, args, cmdEnv, profileDir)
	if runErr != nil {
		lowerErr := strings.ToLower(stderrOut + " " + runErr.Error())
		if strings.Contains(lowerErr, "allowbuilds") || strings.Contains(lowerErr, "ignored build scripts") || strings.Contains(lowerErr, "build-blocked") {
			return nil, newCodedError(
				ErrCodeBuildScriptsBlocked,
				"This extension wants to run custom build scripts during installation, which are blocked by default for your safety.",
				runErr,
			)
		}
		return nil, newCodedError(
			ErrCodeInvalidPackageSpec,
			fmt.Sprintf("Could not install extension (%s).", sanitizeProbeSample(stderrOut)),
			runErr,
		)
	}

	manifest, _, err := readManagedProfileManifest(profileDir)
	if err != nil {
		return nil, err
	}

	// Determine installed package name if installed via git spec without explicit PackageName.
	installedPkg := specInfo.PackageName
	if installedPkg == "" {
		var prevManifest managedProfileManifest
		_ = json.Unmarshal(prevRaw, &prevManifest)
		for dep := range manifest.Dependencies {
			if _, existed := prevManifest.Dependencies[dep]; !existed {
				installedPkg = dep
				break
			}
		}
	}
	if installedPkg == "" || !isValidNPMPackageName(installedPkg) {
		_ = privatefs.WriteFile(filepath.Join(profileDir, "package.json"), prevRaw, false)
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "Installed package could not be identified safely and was rolled back.", nil)
	}

	// Post-install manifest compatibility validation (dsh.manifestVersion, dsh.bundle.platforms, engines.dsh).
	if pkgDir := resolveSafeBundleDirectory(profileDir, install.PackageRoot, installedPkg); pkgDir != "" {
		if rawM, rErr := readBoundedRegularFile(filepath.Join(pkgDir, "package.json"), maxManifestReadBytes); rErr == nil {
			var mf dshPackageManifestJSON
			if json.Unmarshal(rawM, &mf) == nil {
				if vErr := validateManifestCompatibility(&mf, install.Version, m.hostPlatform); vErr != nil {
					_ = privatefs.WriteFile(filepath.Join(profileDir, "package.json"), prevRaw, false)
					return nil, vErr
				}
			}
		}
	}

	if !slices.Contains(manifest.DSH.Profile.Bundles, installedPkg) {
		manifest.DSH.Profile.Bundles = append(manifest.DSH.Profile.Bundles, installedPkg)
	}
	if err := writeManagedProfileManifest(profileDir, manifest); err != nil {
		return nil, err
	}

	// Mandatory isolated ACP stdout purity self-check immediately after install!
	probeRes := m.probeRunner(ctx, ProbeOptions{
		DSHBinary:         install.BinaryPath,
		ManagedProfileDir: profileDir,
		HostEnv:           m.hostEnv,
		TempBase:          filepath.Join(m.stateDir, "operation-tmp"),
		Now:               m.now,
	})
	if !probeRes.Passed {
		// Roll back active bundle enablement so subsequent chats never break.
		manifest.DSH.Profile.Bundles = slices.DeleteFunc(manifest.DSH.Profile.Bundles, func(b string) bool {
			return b == installedPkg
		})
		_ = writeManagedProfileManifest(profileDir, manifest)

		st.Extensions[installedPkg] = persistedExtensionStatus{
			ProbeStatus:        "failed",
			LastProbeAt:        probeRes.CheckedAt,
			RolledBack:         true,
			RollbackDiagnostic: probeRes.Diagnostic,
			SourceType:         specInfo.SourceType,
			SourceCommit:       specInfo.CommitSHA,
			SourceRegistry:     specInfo.Registry,
		}
		_ = m.writeStateLocked(st)

		snap, snapErr := m.buildSnapshotLocked()
		if snapErr != nil {
			return nil, snapErr
		}
		return &InstallResult{
			PackageName: installedPkg,
			Installed:   true,
			Enabled:     false,
			RolledBack:  true,
			ProbeStatus: "failed",
			Diagnostic:  probeRes.Diagnostic,
			Snapshot:    snap,
		}, nil
	}

	st.Extensions[installedPkg] = persistedExtensionStatus{
		ProbeStatus:        "passed",
		LastProbeAt:        probeRes.CheckedAt,
		RolledBack:         false,
		RollbackDiagnostic: "",
		SourceType:         specInfo.SourceType,
		SourceCommit:       specInfo.CommitSHA,
		SourceRegistry:     specInfo.Registry,
	}
	if err := m.writeStateLocked(st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked()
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

// Uninstall removes a non-core extension from `linger-acp`.
func (m *Manager) Uninstall(ctx context.Context, req UninstallRequest) (*UninstallResult, error) {
	pkgName := strings.TrimSpace(req.PackageName)
	if !isValidNPMPackageName(pkgName) {
		return nil, newCodedError(ErrCodeInvalidPackageSpec, "The selected extension name is invalid.", nil)
	}
	if protectedCoreBundles[pkgName] {
		return nil, newCodedError(ErrCodeProtectedBundle, "Core assistant components cannot be removed.", nil)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	profileDir := m.managedProfileDir()
	if profileDir == "" || !fileExists(filepath.Join(profileDir, "package.json")) {
		return nil, newCodedError(ErrCodeNotInstalled, "This extension is not installed.", nil)
	}
	manifest, _, err := readManagedProfileManifest(profileDir)
	if err != nil {
		return nil, err
	}
	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}

	manifest.DSH.Profile.Bundles = slices.DeleteFunc(manifest.DSH.Profile.Bundles, func(b string) bool {
		return b == pkgName
	})
	_, hasDep := manifest.Dependencies[pkgName]
	delete(manifest.Dependencies, pkgName)
	if err := writeManagedProfileManifest(profileDir, manifest); err != nil {
		return nil, err
	}

	if hasDep {
		install := resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, m.hostEnv)
		pnpmBin := m.pnpmLookup(m.hostEnv)
		if install.Installed && pnpmBin != "" {
			cmdCtx, cancel := context.WithTimeout(ctx, pluginCommandTimeout)
			defer cancel()
			_, _, _ = m.cmdRunner(cmdCtx, install.BinaryPath, []string{"plugin", "--profile", ManagedProfileName, "remove", pkgName}, m.buildPluginCommandEnv(pnpmBin), profileDir)
		}
	}

	delete(st.Extensions, pkgName)
	if err := m.writeStateLocked(st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked()
	if err != nil {
		return nil, err
	}
	return &UninstallResult{
		PackageName: pkgName,
		Uninstalled: true,
		Snapshot:    snap,
	}, nil
}

// Probe runs an on-demand isolated startup purity self-check for `linger-acp`.
func (m *Manager) Probe(ctx context.Context, req ProbeRequest) (*ProbeResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	install := resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, m.hostEnv)
	if !install.Installed {
		return nil, newCodedError(ErrCodeDSHNotInstalled, "DeepSeek Harness is not installed on this computer.", nil)
	}
	profileDir, err := m.ensureManagedProfileLocked()
	if err != nil {
		return nil, err
	}
	res := m.probeRunner(ctx, ProbeOptions{
		DSHBinary:         install.BinaryPath,
		ManagedProfileDir: profileDir,
		HostEnv:           m.hostEnv,
		TempBase:          filepath.Join(m.stateDir, "operation-tmp"),
		Now:               m.now,
	})

	if pkgName := strings.TrimSpace(req.PackageName); pkgName != "" && isValidNPMPackageName(pkgName) {
		if st, readErr := m.readStateLocked(); readErr == nil {
			entry := st.Extensions[pkgName]
			if res.Passed {
				entry.ProbeStatus = "passed"
				entry.RolledBack = false
				entry.RollbackDiagnostic = ""
			} else {
				entry.ProbeStatus = "failed"
				entry.RollbackDiagnostic = res.Diagnostic
			}
			entry.LastProbeAt = res.CheckedAt
			st.Extensions[pkgName] = entry
			_ = m.writeStateLocked(st)
		}
	}

	snap, err := m.buildSnapshotLocked()
	if err != nil {
		return nil, err
	}
	res.Snapshot = snap
	return &res, nil
}

// RefreshMarket downloads and strictly validates a format-1 plugin market index
// JSON document, enforcing Air-Gapped Mode and persisting the validated cache.
func (m *Manager) RefreshMarket(ctx context.Context, req MarketRefreshRequest) (*MarketRefreshResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	install := resolveDSHInstallation(m.explicitBinary, m.explicitPkgRoot, m.hostEnv)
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

	st, err := m.readStateLocked()
	if err != nil {
		return nil, err
	}
	st.MarketIndex = summary
	if err := m.writeStateLocked(st); err != nil {
		return nil, err
	}
	snap, err := m.buildSnapshotLocked()
	if err != nil {
		return nil, err
	}
	return &MarketRefreshResult{
		MarketIndex: snap.MarketIndex,
		Snapshot:    snap,
	}, nil
}

type validatedInstallSpec struct {
	PackageName  string
	InstallSpec  string
	SourceType   string // official | npm | git
	Registry     string
	RegistryHost string
	GitHost      string
	CommitSHA    string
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
		if hasExtra {
			if !strings.HasPrefix(extraPart, "path:/") || !isValidRelativePackagePath(strings.TrimPrefix(extraPart, "path:/")) {
				return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "Git extension subpath is invalid.", nil)
			}
		}
		if pkgName != "" && !isValidNPMPackageName(pkgName) {
			return validatedInstallSpec{}, newCodedError(ErrCodeInvalidPackageSpec, "The extension package name is invalid.", nil)
		}
		return validatedInstallSpec{
			PackageName: pkgName,
			InstallSpec: rawSpec,
			SourceType:  "git",
			GitHost:     u.Hostname(),
			CommitSHA:   commitPart,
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
		PackageName:  pkgName,
		InstallSpec:  installSpec,
		SourceType:   srcType,
		Registry:     registry,
		RegistryHost: regHost,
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

func (m *Manager) buildPluginCommandEnv(pnpmBin string) map[string]string {
	env := native.SanitizeDSHEnvironment(m.hostEnv)
	for k := range env {
		if strings.EqualFold(k, "DSH_HOME") {
			delete(env, k)
		}
	}
	env["DSH_HOME"] = m.managedHomeDir()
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

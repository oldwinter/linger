// Package computerconfig reads the Local Computer config file and the process
// environment shared by the Daemon and the linger-computer CLI.
package computerconfig

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// Config is a validated Local Computer config with its Gateway credential.
type Config struct {
	ComputerID      string
	DisplayName     string
	GatewayURL      string
	GatewayToken    string
	CodexAuthFile   string
	StateDirectory  string
	RuntimePaths    map[string]string
	EnabledRuntimes []string
	// PreferredRuntime is the Runtime the person chose at installation, or
	// empty when the installer chose none.
	PreferredRuntime string
	// EnvPassthrough lists explicit non-control-plane environment variable
	// names the user opted into forwarding to Runtime subprocesses.
	EnvPassthrough  []string
	WorkspaceGrants []WorkspaceGrant
	Owners          []Owner
	// DefaultAssistantWorkspaceRoot optionally overrides the default visible
	// root directory (~/LingerX/Assistants) for newly created assistant contexts.
	DefaultAssistantWorkspaceRoot string
	// AssistantWorkspaceOverrides maps opaque assistant IDs to per-assistant
	// visible folder overrides and/or stable folder names.
	AssistantWorkspaceOverrides map[string]AssistantWorkspaceOverride
	// AssistantWorkspacesInstanceID scopes assistant workspace state, journal,
	// and summary isolation when multiple active homes share one StateDirectory.
	AssistantWorkspacesInstanceID string
	// AssistantWorkspacesConfigRevision optionally records the confirmed
	// revision of the Desktop mirror so a stale Desktop cold-start mirror never
	// overwrites newer Daemon state as an offline edit.
	AssistantWorkspacesConfigRevision *int64
	// AssistantWorkspacesMirrorPlaceholder marks an empty Desktop cold-start
	// config written when Desktop has neither a confirmed baseline nor a
	// matching same-instance mirror on disk, telling the Daemon to preserve its
	// existing isolated instance state instead of importing an empty tuple.
	AssistantWorkspacesMirrorPlaceholder bool
	// Desktop is set when the Linger Desktop app runs this Daemon as its child.
	Desktop *Desktop
	// LocalModels locates the localmodels tool the installer prepared; nil
	// when this Computer has none.
	LocalModels *LocalModels
	// AllowHeadlessVaultPrivateFSFallback permits an owner-only privatefs key
	// for the Local Credential Vault ONLY in explicitly configured headless
	// deployments (ignored whenever Desktop owns this Daemon).
	AllowHeadlessVaultPrivateFSFallback bool
	// StandaloneGatewayOnly runs this Daemon purely as a local model manager
	// and Unified Gateway without any TeamHub Runner Gateway URL or credential.
	StandaloneGatewayOnly bool
	// LocalModelsUpdateChannel holds the effective release channel policy
	// ("stable" or "next") resolved from LINGER_LOCALMODELS_UPDATE_CHANNEL,
	// LINGER_UPDATE_CHANNEL, optional local_models.update_channel, or default
	// fail-closed "stable".
	LocalModelsUpdateChannel string
	// UIFeatures holds rollout toggles parsed from LINGER_COMPUTER_UI_FEATURES.
	UIFeatures UIFeatures
	// UIAdvisorModel optionally names an explicit model for UI Advisor calls.
	UIAdvisorModel string
}

// LocalModels is where the installer put the localmodels tool and its state.
// The Daemon runs `python -P -s -m localmodels library ...` with PYTHONPATH
// and the working directory set to ModuleDirectory, LOCALMODELS_STATE set to
// StateDirectory and --base-dir set to BaseDirectory.
type LocalModels struct {
	Python          string
	ModuleDirectory string
	StateDirectory  string
	BaseDirectory   string
}

// Desktop configures a Daemon owned by the Linger Desktop app. The app ships
// and updates the Daemon, so it does not update itself; it exits when the app
// closes its stdin and reports its state as JSON lines on stdout.
type Desktop struct {
	TeamHubCLIDirectory string
	CuaSocket           string
	// CuaDaemonHosted asks the macOS Daemon to own and supervise the signed
	// embedded `cua-driver` child itself (instead of Electron holding its
	// liveness stdin pipe), keeping Computer Use alive across Desktop updates.
	CuaDaemonHosted bool
}

// EmbeddedCua reports whether embedded Computer Use hosting is active, either
// via an Electron-provided socket or directly hosted by the detached Daemon.
func (d *Desktop) EmbeddedCua() bool {
	return d != nil && (d.CuaSocket != "" || d.CuaDaemonHosted)
}

// CuaSocketPath returns the Desktop-owned CUA socket path, or empty when unset.
func (d *Desktop) CuaSocketPath() string {
	if d == nil {
		return ""
	}
	return d.CuaSocket
}

// Owner is one tenant owner scope named by the Gateway credential.
type Owner struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
}

// WorkspaceGrant is one local directory the Computer may expose to a tenant.
type WorkspaceGrant struct {
	GrantID  string          `json:"grant_id"`
	Label    string          `json:"label,omitempty"`
	TenantID string          `json:"tenant_id"`
	RootPath string          `json:"root_path"`
	Mode     string          `json:"mode"`
	Scope    string          `json:"scope,omitempty"`
	Bindings json.RawMessage `json:"bindings,omitempty"`
}

// AssistantWorkspaceOverride configures one assistant's visible workspace
// override path and/or persisted deterministic folder name.
type AssistantWorkspaceOverride struct {
	CustomPath string `json:"custom_path,omitempty"`
	FolderName string `json:"folder_name,omitempty"`
}

// IsValidOpaqueAssistantID reports whether id is a valid opaque assistant
// identifier free of path separators, parent-traversal tokens, NUL/control
// characters, and excessive length.
func IsValidOpaqueAssistantID(id string) bool {
	if id == "" || len(id) > 128 || strings.TrimSpace(id) != id {
		return false
	}
	if id == "." || id == ".." || strings.Contains(id, "..") {
		return false
	}
	for i := range len(id) {
		c := id[i]
		if c < 0x20 || c == 0x7f || c == '/' || c == '\\' {
			return false
		}
	}
	return true
}

func isSafeFolderSegment(name string) bool {
	if name == "" || len(name) > 255 || name == "." || name == ".." {
		return false
	}
	for i := range len(name) {
		c := name[i]
		if c < 0x20 || c == 0x7f || c == '/' || c == '\\' {
			return false
		}
	}
	return true
}

func hasControlOrNul(value string) bool {
	for i := range len(value) {
		c := value[i]
		if c < 0x20 || c == 0x7f {
			return true
		}
	}
	return false
}

type encodedConfig struct {
	RunnerID                             string                                `json:"runner_id"`
	DisplayName                          string                                `json:"display_name"`
	Gateway                              encodedGateway                        `json:"gateway"`
	StateDirectory                       string                                `json:"state_directory"`
	RuntimePaths                         map[string]string                     `json:"runtime_paths,omitempty"`
	EnabledRuntimes                      json.RawMessage                       `json:"enabled_runtimes,omitempty"`
	PreferredRuntime                     string                                `json:"preferred_runtime,omitempty"`
	EnvPassthrough                       []string                              `json:"env_passthrough,omitempty"`
	WorkspaceGrants                      []WorkspaceGrant                      `json:"workspace_grants"`
	DefaultAssistantWorkspaceRoot        string                                `json:"default_assistant_workspace_root,omitempty"`
	AssistantWorkspaceOverrides          map[string]AssistantWorkspaceOverride `json:"assistant_workspace_overrides,omitempty"`
	AssistantWorkspacesInstanceID        string                                `json:"assistant_workspaces_instance_id,omitempty"`
	AssistantWorkspacesConfigRevision    *int64                                `json:"assistant_workspaces_config_revision,omitempty"`
	AssistantWorkspacesMirrorPlaceholder bool                                  `json:"assistant_workspaces_mirror_placeholder,omitempty"`
	CredentialExpiresAt                  string                                `json:"credential_expires_at,omitempty"`
	Codex                                *encodedCodex                         `json:"codex,omitempty"`
	Desktop                              *encodedDesktop                       `json:"desktop,omitempty"`
	LocalModels                          *encodedLocalModels                   `json:"local_models,omitempty"`
	StandaloneGatewayOnly                bool                                  `json:"standalone_gateway_only,omitempty"`
	AllowHeadlessVaultPrivateFSFallback  bool                                  `json:"allow_headless_vault_privatefs_fallback,omitempty"`
}

type encodedLocalModels struct {
	Python          string `json:"python"`
	ModuleDirectory string `json:"module_directory"`
	StateDirectory  string `json:"state_directory"`
	BaseDirectory   string `json:"base_directory"`
	UpdateChannel   string `json:"update_channel,omitempty"`
}

type encodedDesktop struct {
	TeamHubCLIDirectory string `json:"teamhub_cli_directory,omitempty"`
	CuaSocket           string `json:"cua_socket,omitempty"`
	CuaDaemonHosted     bool   `json:"cua_daemon_hosted,omitempty"`
}

type encodedCodex struct {
	AuthFile string `json:"auth_file"`
}

type encodedGateway struct {
	URL       string `json:"url"`
	TokenFile string `json:"token_file,omitempty"`
	TokenEnv  string `json:"token_env,omitempty"`
}

// MaxConfigBytes is the shared size ceiling for reading and writing the owner
// Computer config JSON file so no writer can emit a mirror Load cannot read.
const MaxConfigBytes = 1024 * 1024

// Load reads and validates the owner-only config at path and its credential.
func Load(path string, environment map[string]string) (Config, error) {
	encoded, err := readOwnerFile(path, MaxConfigBytes)
	if err != nil {
		return Config{}, fmt.Errorf("read Computer config: %w", err)
	}
	var value encodedConfig
	if err := decodeConfig(encoded, &value); err != nil {
		migrated, migrateErr := removeOperationLimit(path, encoded, "")
		if migrateErr != nil {
			return Config{}, migrateErr
		}
		if migrated == nil {
			return Config{}, fmt.Errorf("decode Computer config: %w", err)
		}
		value = *migrated
	}
	if value.RunnerID == "" || value.DisplayName == "" || !filepath.IsAbs(value.StateDirectory) {
		return Config{}, errors.New("Computer config identity or state directory is invalid")
	}
	if value.StandaloneGatewayOnly {
		if strings.TrimSpace(value.Gateway.URL) != "" ||
			strings.TrimSpace(value.Gateway.TokenFile) != "" ||
			strings.TrimSpace(value.Gateway.TokenEnv) != "" {
			return Config{}, errors.New("standalone_gateway_only cannot be combined with gateway connection settings")
		}
	} else {
		parsedURL, err := url.Parse(value.Gateway.URL)
		if err != nil || (parsedURL.Scheme != "wss" && parsedURL.Scheme != "ws") || parsedURL.Host == "" {
			return Config{}, errors.New("Computer Gateway URL is invalid")
		}
		if (value.Gateway.TokenFile == "") == (value.Gateway.TokenEnv == "") {
			return Config{}, errors.New("Computer Gateway credential source is invalid")
		}
	}
	if value.Codex != nil && !filepath.IsAbs(value.Codex.AuthFile) {
		return Config{}, errors.New("Computer Codex auth path is invalid")
	}
	var desktop *Desktop
	if value.Desktop != nil {
		if value.Desktop.TeamHubCLIDirectory != "" && !filepath.IsAbs(value.Desktop.TeamHubCLIDirectory) {
			return Config{}, errors.New("Computer Desktop TeamHub CLI path is invalid")
		}
		socket := value.Desktop.CuaSocket
		daemonHosted := value.Desktop.CuaDaemonHosted
		if socket != "" && daemonHosted {
			return Config{}, errors.New("desktop.cua_socket and desktop.cua_daemon_hosted cannot both be set")
		}
		if daemonHosted && runtime.GOOS != "darwin" {
			return Config{}, errors.New("desktop.cua_daemon_hosted requires macOS")
		}
		if socket != "" {
			if runtime.GOOS != "darwin" {
				return Config{}, errors.New("desktop.cua_socket requires macOS")
			}
			// Darwin's sockaddr_un.sun_path has 104 bytes including the terminator.
			if !filepath.IsAbs(socket) || filepath.Clean(socket) != socket || socket == "/" || strings.IndexByte(socket, 0) >= 0 || len(socket) >= 104 {
				return Config{}, errors.New("desktop.cua_socket must be a clean absolute Unix socket path of at most 103 bytes")
			}
		}
		desktop = &Desktop{
			TeamHubCLIDirectory: value.Desktop.TeamHubCLIDirectory,
			CuaSocket:           socket,
			CuaDaemonHosted:     daemonHosted,
		}
	}
	var localModels *LocalModels
	configuredChannel := ""
	if value.LocalModels != nil {
		encoded := value.LocalModels
		for _, path := range []string{encoded.Python, encoded.ModuleDirectory, encoded.StateDirectory, encoded.BaseDirectory} {
			if !filepath.IsAbs(path) {
				return Config{}, errors.New("local_models paths must be absolute")
			}
		}
		configuredChannel = encoded.UpdateChannel
		localModels = &LocalModels{
			Python: encoded.Python, ModuleDirectory: encoded.ModuleDirectory,
			StateDirectory: encoded.StateDirectory, BaseDirectory: encoded.BaseDirectory,
		}
	}
	localModelsUpdateChannel := localmodels.ResolveConfiguredKitChannel(configuredChannel, environment)
	var token string
	var owners []Owner
	if !value.StandaloneGatewayOnly {
		if value.Gateway.TokenFile != "" {
			if !filepath.IsAbs(value.Gateway.TokenFile) {
				return Config{}, errors.New("Computer Gateway credential path is invalid")
			}
			credential, err := readOwnerFile(value.Gateway.TokenFile, 4096)
			if err != nil {
				return Config{}, fmt.Errorf("read Computer Gateway credential: %w", err)
			}
			token = strings.TrimSpace(string(credential))
		} else {
			token = environment[value.Gateway.TokenEnv]
		}
		if token == "" || strings.ContainsAny(token, " \t\r\n") {
			return Config{}, errors.New("Computer Gateway credential is invalid")
		}
		owners, err = tokenOwners(token, value.RunnerID)
		if err != nil {
			return Config{}, err
		}
	}
	for runtimeType, runtimePath := range value.RuntimePaths {
		if !slices.Contains(allRuntimeTypes, runtimeType) || !filepath.IsAbs(runtimePath) {
			return Config{}, errors.New("runtime_paths is invalid")
		}
	}
	var enabledRuntimes []string
	if value.EnabledRuntimes != nil {
		if err := json.Unmarshal(value.EnabledRuntimes, &enabledRuntimes); err != nil || len(enabledRuntimes) == 0 {
			return Config{}, errors.New("enabled_runtimes must be a nonempty supported Runtime subset")
		}
	}
	if err := provider.ValidateRuntimeSelection(enabledRuntimes); err != nil {
		return Config{}, fmt.Errorf("enabled_runtimes: %w", err)
	}
	if value.PreferredRuntime != "" {
		if provider.ValidateRuntimeSelection([]string{value.PreferredRuntime}) != nil ||
			(enabledRuntimes != nil && !slices.Contains(enabledRuntimes, value.PreferredRuntime)) {
			return Config{}, errors.New("preferred_runtime must be an enabled supported Runtime")
		}
	}
	if err := ValidateEnvPassthrough(value.EnvPassthrough); err != nil {
		return Config{}, err
	}
	seenGrants := make(map[string]struct{})
	for index := range value.WorkspaceGrants {
		grant := &value.WorkspaceGrants[index]
		if grant.GrantID == "" || grant.TenantID == "" || !filepath.IsAbs(grant.RootPath) ||
			(grant.Mode != "read-only" && grant.Mode != "workspace-write") ||
			(grant.Scope != "" && grant.Scope != "owner" && grant.Scope != "bindings") {
			return Config{}, errors.New("workspace_grants is invalid")
		}
		if _, duplicate := seenGrants[grant.GrantID]; duplicate {
			return Config{}, errors.New("workspace_grants contains duplicate identity")
		}
		seenGrants[grant.GrantID] = struct{}{}
		if grant.Scope == "" {
			grant.Scope = "bindings"
		}
	}
	defaultAssistantRoot := strings.TrimSpace(value.DefaultAssistantWorkspaceRoot)
	if defaultAssistantRoot != "" {
		if hasControlOrNul(defaultAssistantRoot) || !filepath.IsAbs(defaultAssistantRoot) {
			return Config{}, errors.New("default_assistant_workspace_root must be a clean absolute path")
		}
		defaultAssistantRoot = filepath.Clean(defaultAssistantRoot)
	}
	var assistantOverrides map[string]AssistantWorkspaceOverride
	if len(value.AssistantWorkspaceOverrides) > 0 {
		assistantOverrides = make(map[string]AssistantWorkspaceOverride, len(value.AssistantWorkspaceOverrides))
		for agentID, ov := range value.AssistantWorkspaceOverrides {
			if !IsValidOpaqueAssistantID(agentID) {
				return Config{}, errors.New("assistant_workspace_overrides contains an invalid assistant id")
			}
			customPath := strings.TrimSpace(ov.CustomPath)
			if customPath != "" {
				if hasControlOrNul(customPath) || !filepath.IsAbs(customPath) {
					return Config{}, errors.New("assistant_workspace_overrides custom_path must be a clean absolute path")
				}
				customPath = filepath.Clean(customPath)
			}
			folderName := strings.TrimSpace(ov.FolderName)
			if folderName != "" && !isSafeFolderSegment(folderName) {
				return Config{}, errors.New("assistant_workspace_overrides folder_name is invalid")
			}
			assistantOverrides[agentID] = AssistantWorkspaceOverride{
				CustomPath: customPath,
				FolderName: folderName,
			}
		}
	}
	assistantWorkspacesInstanceID := strings.TrimSpace(value.AssistantWorkspacesInstanceID)
	if assistantWorkspacesInstanceID != "" && !IsValidOpaqueAssistantID(assistantWorkspacesInstanceID) {
		return Config{}, errors.New("assistant_workspaces_instance_id is invalid")
	}
	var assistantWorkspacesConfigRevision *int64
	if value.AssistantWorkspacesConfigRevision != nil {
		if *value.AssistantWorkspacesConfigRevision < 0 {
			return Config{}, errors.New("assistant_workspaces_config_revision must be non-negative")
		}
		rev := *value.AssistantWorkspacesConfigRevision
		assistantWorkspacesConfigRevision = &rev
	}
	return Config{
		ComputerID: value.RunnerID, DisplayName: value.DisplayName,
		GatewayURL: value.Gateway.URL, GatewayToken: token, CodexAuthFile: codexAuthFile(value.Codex), StateDirectory: value.StateDirectory,
		RuntimePaths:    value.RuntimePaths,
		EnabledRuntimes: enabledRuntimes, PreferredRuntime: value.PreferredRuntime,
		EnvPassthrough:                       slices.Clone(value.EnvPassthrough),
		WorkspaceGrants:                      value.WorkspaceGrants,
		DefaultAssistantWorkspaceRoot:        defaultAssistantRoot,
		AssistantWorkspaceOverrides:          assistantOverrides,
		AssistantWorkspacesInstanceID:        assistantWorkspacesInstanceID,
		AssistantWorkspacesConfigRevision:    assistantWorkspacesConfigRevision,
		AssistantWorkspacesMirrorPlaceholder: value.AssistantWorkspacesMirrorPlaceholder,
		Owners:                               owners, Desktop: desktop, LocalModels: localModels,
		AllowHeadlessVaultPrivateFSFallback: desktop == nil && value.AllowHeadlessVaultPrivateFSFallback,
		StandaloneGatewayOnly:               value.StandaloneGatewayOnly,
		LocalModelsUpdateChannel:            localModelsUpdateChannel,
		UIFeatures:                          UIFeaturesFromEnv(environment),
		UIAdvisorModel:                      UIAdvisorModelFromEnv(environment),
	}, nil
}

func decodeConfig(encoded []byte, value *encodedConfig) error {
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	return decoder.Decode(value)
}

// SetupLockName protects changes to the Computer's owner configuration.
const SetupLockName = "setup.lock"

// MigrateSetupConfig upgrades an existing config while setup owns the lock in
// lockedStateDirectory. A new installation has no config to migrate.
func MigrateSetupConfig(path, lockedStateDirectory string) error {
	encoded, err := readOwnerFile(path, MaxConfigBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = removeOperationLimit(path, encoded, lockedStateDirectory)
	return err
}

// UpdateLocalModelsTool atomically updates local_models.python and
// local_models.module_directory inside the Computer config at path while
// holding setup.lock and preserving all other fields.
func UpdateLocalModelsTool(path, pythonPath, moduleDirectory string) error {
	return writeLocalModelsTool(path, pythonPath, moduleDirectory, nil)
}

// InstallLocalModelsTool binds a newly verified standalone Kit to the original
// model-source state. Never overwrite a concurrently configured installation.
func InstallLocalModelsTool(path string, tool *localmodels.Tool) error {
	if tool == nil || !filepath.IsAbs(tool.BaseDirectory) || !filepath.IsAbs(tool.StateDirectory) {
		return errors.New("invalid localmodels paths")
	}
	return writeLocalModelsTool(path, tool.Python, tool.ModuleDirectory, tool)
}

func writeLocalModelsTool(path, pythonPath, moduleDirectory string, firstKit *localmodels.Tool) error {
	trimmedPath := strings.TrimSpace(path)
	cleanPython := filepath.Clean(strings.TrimSpace(pythonPath))
	cleanModule := filepath.Clean(strings.TrimSpace(moduleDirectory))
	if trimmedPath == "" || !filepath.IsAbs(cleanPython) || !filepath.IsAbs(cleanModule) {
		return errors.New("local_models update requires config path and absolute python/module_directory paths")
	}
	initial, err := readOwnerFile(trimmedPath, MaxConfigBytes)
	if err != nil {
		return fmt.Errorf("read Computer config: %w", err)
	}
	var peek struct {
		StateDirectory string `json:"state_directory"`
	}
	if err := json.Unmarshal(initial, &peek); err != nil || !filepath.IsAbs(peek.StateDirectory) {
		return errors.New("Computer state directory is invalid")
	}
	if err := privatefs.EnsureDir(peek.StateDirectory); err != nil {
		return err
	}
	lockPath := filepath.Join(peek.StateDirectory, SetupLockName)
	var lock *os.File
	deadline := time.Now().Add(5 * time.Second)
	for {
		var acquired bool
		lock, acquired, err = privatefs.AcquireLock(lockPath)
		if err != nil {
			return err
		}
		if acquired {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("Computer configuration is being updated")
		}
		time.Sleep(50 * time.Millisecond)
	}
	defer privatefs.ReleaseLock(lock)

	current, err := readOwnerFile(trimmedPath, MaxConfigBytes)
	if err != nil {
		return fmt.Errorf("read Computer config: %w", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(current, &fields); err != nil || fields == nil {
		return errors.New("decode Computer config: invalid JSON object")
	}
	rawLM, exists := fields["local_models"]
	if !exists || len(bytes.TrimSpace(rawLM)) == 0 || bytes.Equal(bytes.TrimSpace(rawLM), []byte("null")) {
		if firstKit == nil {
			return errors.New("Computer config has no local_models section")
		}
		rawLM, err = json.Marshal(encodedLocalModels{BaseDirectory: firstKit.BaseDirectory, StateDirectory: firstKit.StateDirectory})
		if err != nil {
			return err
		}
	} else if firstKit != nil {
		return errors.New("Computer local_models already configured")
	}
	var lmFields map[string]json.RawMessage
	if err := json.Unmarshal(rawLM, &lmFields); err != nil || lmFields == nil {
		return errors.New("Computer config local_models section is invalid")
	}
	var existingPython, existingModule string
	_ = json.Unmarshal(lmFields["python"], &existingPython)
	_ = json.Unmarshal(lmFields["module_directory"], &existingModule)
	if existingPython == cleanPython && existingModule == cleanModule {
		return nil
	}
	encodedPython, err := json.Marshal(cleanPython)
	if err != nil {
		return err
	}
	encodedModule, err := json.Marshal(cleanModule)
	if err != nil {
		return err
	}
	lmFields["python"] = encodedPython
	lmFields["module_directory"] = encodedModule
	updatedLM, err := json.Marshal(lmFields)
	if err != nil {
		return err
	}
	fields["local_models"] = updatedLM
	encoded, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	var validated encodedConfig
	if err := decodeConfig(encoded, &validated); err != nil {
		return fmt.Errorf("validate updated Computer config: %w", err)
	}
	return privatefs.WriteFile(trimmedPath, encoded, false)
}

// UpdateLocalModelsBaseDirectory atomically updates only
// local_models.base_directory inside the Computer config at path while
// holding setup.lock and preserving all other fields. It is the config
// switch step of the local models folder relocation: the caller must have
// fully placed model data at the new location first, and rolls the data
// back when this returns an error.
func UpdateLocalModelsBaseDirectory(path, baseDirectory string) error {
	trimmedPath := strings.TrimSpace(path)
	cleanBase := filepath.Clean(strings.TrimSpace(baseDirectory))
	if trimmedPath == "" || !filepath.IsAbs(cleanBase) {
		return errors.New("local_models base_directory update requires config path and absolute base_directory")
	}
	initial, err := readOwnerFile(trimmedPath, MaxConfigBytes)
	if err != nil {
		return fmt.Errorf("read Computer config: %w", err)
	}
	var peek struct {
		StateDirectory string `json:"state_directory"`
	}
	if err := json.Unmarshal(initial, &peek); err != nil || !filepath.IsAbs(peek.StateDirectory) {
		return errors.New("Computer state directory is invalid")
	}
	if err := privatefs.EnsureDir(peek.StateDirectory); err != nil {
		return err
	}
	lockPath := filepath.Join(peek.StateDirectory, SetupLockName)
	var lock *os.File
	deadline := time.Now().Add(5 * time.Second)
	for {
		var acquired bool
		lock, acquired, err = privatefs.AcquireLock(lockPath)
		if err != nil {
			return err
		}
		if acquired {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("Computer configuration is being updated")
		}
		time.Sleep(50 * time.Millisecond)
	}
	defer privatefs.ReleaseLock(lock)

	current, err := readOwnerFile(trimmedPath, MaxConfigBytes)
	if err != nil {
		return fmt.Errorf("read Computer config: %w", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(current, &fields); err != nil || fields == nil {
		return errors.New("decode Computer config: invalid JSON object")
	}
	rawLM, exists := fields["local_models"]
	if !exists || len(bytes.TrimSpace(rawLM)) == 0 || bytes.Equal(bytes.TrimSpace(rawLM), []byte("null")) {
		return errors.New("Computer config has no local_models section")
	}
	var lmFields map[string]json.RawMessage
	if err := json.Unmarshal(rawLM, &lmFields); err != nil || lmFields == nil {
		return errors.New("Computer config local_models section is invalid")
	}
	var existingBase string
	_ = json.Unmarshal(lmFields["base_directory"], &existingBase)
	if existingBase == cleanBase {
		return nil
	}
	encodedBase, err := json.Marshal(cleanBase)
	if err != nil {
		return err
	}
	lmFields["base_directory"] = encodedBase
	updatedLM, err := json.Marshal(lmFields)
	if err != nil {
		return err
	}
	fields["local_models"] = updatedLM
	encoded, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	var validated encodedConfig
	if err := decodeConfig(encoded, &validated); err != nil {
		return fmt.Errorf("validate updated Computer config: %w", err)
	}
	return privatefs.WriteFile(trimmedPath, encoded, false)
}

// UpdateAssistantWorkspaces atomically updates default_assistant_workspace_root
// and assistant_workspace_overrides in the Computer config at path while
// holding setup.lock and preserving all other fields.
func UpdateAssistantWorkspaces(
	path string,
	defaultRoot string,
	overrides map[string]AssistantWorkspaceOverride,
) error {
	trimmedPath := strings.TrimSpace(path)
	if trimmedPath == "" {
		return errors.New("assistant workspace update requires config path")
	}
	cleanDefaultRoot := strings.TrimSpace(defaultRoot)
	if cleanDefaultRoot != "" {
		if hasControlOrNul(cleanDefaultRoot) || !filepath.IsAbs(cleanDefaultRoot) {
			return errors.New("default_assistant_workspace_root must be a clean absolute path")
		}
		cleanDefaultRoot = filepath.Clean(cleanDefaultRoot)
	}
	cleanOverrides := make(map[string]AssistantWorkspaceOverride, len(overrides))
	for agentID, ov := range overrides {
		if !IsValidOpaqueAssistantID(agentID) {
			return errors.New("assistant_workspace_overrides contains an invalid assistant id")
		}
		customPath := strings.TrimSpace(ov.CustomPath)
		if customPath != "" {
			if hasControlOrNul(customPath) || !filepath.IsAbs(customPath) {
				return errors.New("assistant_workspace_overrides custom_path must be a clean absolute path")
			}
			customPath = filepath.Clean(customPath)
		}
		folderName := strings.TrimSpace(ov.FolderName)
		if folderName != "" && !isSafeFolderSegment(folderName) {
			return errors.New("assistant_workspace_overrides folder_name is invalid")
		}
		if customPath == "" && folderName == "" {
			continue
		}
		cleanOverrides[agentID] = AssistantWorkspaceOverride{
			CustomPath: customPath,
			FolderName: folderName,
		}
	}

	initial, err := readOwnerFile(trimmedPath, MaxConfigBytes)
	if err != nil {
		return fmt.Errorf("read Computer config: %w", err)
	}
	var peek struct {
		StateDirectory string `json:"state_directory"`
	}
	if err := json.Unmarshal(initial, &peek); err != nil || !filepath.IsAbs(peek.StateDirectory) {
		return errors.New("Computer state directory is invalid")
	}
	if err := privatefs.EnsureDir(peek.StateDirectory); err != nil {
		return err
	}
	lockPath := filepath.Join(peek.StateDirectory, SetupLockName)
	var lock *os.File
	deadline := time.Now().Add(5 * time.Second)
	for {
		var acquired bool
		lock, acquired, err = privatefs.AcquireLock(lockPath)
		if err != nil {
			return err
		}
		if acquired {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("Computer configuration is being updated")
		}
		time.Sleep(50 * time.Millisecond)
	}
	defer privatefs.ReleaseLock(lock)

	current, err := readOwnerFile(trimmedPath, MaxConfigBytes)
	if err != nil {
		return fmt.Errorf("read Computer config: %w", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(current, &fields); err != nil || fields == nil {
		return errors.New("decode Computer config: invalid JSON object")
	}
	if cleanDefaultRoot == "" {
		delete(fields, "default_assistant_workspace_root")
	} else {
		encodedRoot, err := json.Marshal(cleanDefaultRoot)
		if err != nil {
			return err
		}
		fields["default_assistant_workspace_root"] = encodedRoot
	}
	if len(cleanOverrides) == 0 {
		delete(fields, "assistant_workspace_overrides")
	} else {
		encodedOverrides, err := json.Marshal(cleanOverrides)
		if err != nil {
			return err
		}
		fields["assistant_workspace_overrides"] = encodedOverrides
	}
	// Clear any older Desktop mirror baseline/placeholder tags whenever the
	// Daemon itself updates config.json so subsequent manual offline edits are
	// still imported normally.
	delete(fields, "assistant_workspaces_config_revision")
	delete(fields, "assistant_workspaces_mirror_placeholder")
	encoded, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > MaxConfigBytes {
		return fmt.Errorf("updated Computer config exceeds max size (%d > %d bytes)", len(encoded), MaxConfigBytes)
	}
	var validated encodedConfig
	if err := decodeConfig(encoded, &validated); err != nil {
		return fmt.Errorf("validate updated Computer config: %w", err)
	}
	return privatefs.WriteFile(trimmedPath, encoded, false)
}

func removeOperationLimit(path string, original []byte, lockedStateDirectory string) (*encodedConfig, error) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(original, &fields) != nil || fields["max_concurrent_operations"] == nil {
		return nil, nil
	}
	delete(fields, "max_concurrent_operations")
	migrated, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return nil, err
	}
	migrated = append(migrated, '\n')
	var value encodedConfig
	if err := decodeConfig(migrated, &value); err != nil {
		return nil, fmt.Errorf("decode Computer config: %w", err)
	}
	if !filepath.IsAbs(value.StateDirectory) {
		return nil, errors.New("Computer state directory is invalid")
	}
	if filepath.Clean(value.StateDirectory) != filepath.Clean(lockedStateDirectory) {
		if err := privatefs.EnsureDir(value.StateDirectory); err != nil {
			return nil, err
		}
		lock, acquired, err := privatefs.AcquireLock(filepath.Join(value.StateDirectory, SetupLockName))
		if err != nil {
			return nil, err
		}
		if !acquired {
			return nil, errors.New("Computer configuration is being updated")
		}
		defer privatefs.ReleaseLock(lock)
	}
	current, err := readOwnerFile(path, 1024*1024)
	if err != nil || bytes.Equal(current, migrated) {
		return &value, err
	}
	if !bytes.Equal(current, original) {
		return nil, errors.New("Computer configuration changed during migration")
	}
	return &value, privatefs.WriteFile(path, migrated, false)
}

func codexAuthFile(value *encodedCodex) string {
	if value == nil {
		return ""
	}
	return value.AuthFile
}

func readOwnerFile(path string, maximum int64) ([]byte, error) {
	data, err := privatefs.ReadFile(path, maximum)
	if err == nil && len(data) == 0 {
		return nil, errors.New("owner file is empty")
	}
	return data, err
}

func tokenOwners(token, expectedComputerID string) ([]Owner, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != "sr1" {
		return nil, errors.New("Computer Gateway credential format is invalid")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, errors.New("Computer Gateway credential payload is invalid")
	}
	var claims struct {
		RunnerID     string `json:"runner_id"`
		TenantOwners []struct {
			TenantID     string `json:"tenant_id"`
			OwnerActorID string `json:"owner_actor_id"`
		} `json:"tenant_owners"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil || claims.RunnerID != expectedComputerID || len(claims.TenantOwners) == 0 {
		return nil, errors.New("Computer Gateway credential identity is invalid")
	}
	owners := make([]Owner, 0, len(claims.TenantOwners))
	seen := make(map[string]struct{})
	for _, owner := range claims.TenantOwners {
		key := owner.TenantID + "\x00" + owner.OwnerActorID
		if owner.TenantID == "" || owner.OwnerActorID == "" {
			return nil, errors.New("Computer Gateway credential owner scope is invalid")
		}
		if _, duplicate := seen[key]; duplicate {
			return nil, errors.New("Computer Gateway credential owner scope is duplicated")
		}
		seen[key] = struct{}{}
		owners = append(owners, Owner{TenantID: owner.TenantID, OwnerActorID: owner.OwnerActorID})
	}
	return owners, nil
}

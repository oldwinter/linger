// Package dshplugins manages DeepSeek Harness extensions inside a LingerX-isolated
// profile (`<stateDir>/dsh-managed/profiles/linger-acp`) without mutating host
// profiles (`desktop`, `web`, or `acp`), enforces offline/online manifest &
// compatibility validation, runs mandatory one-shot ACP stdout purity self-checks
// with automatic rollback on failure, and exposes read-only MCP and Skill summaries
// for Settings > Extensions deduplication.
package dshplugins

import (
	"fmt"
	"strings"
)

const (
	// ManagedProfileName is the isolated dsh profile owned by LingerX.
	ManagedProfileName = "linger-acp"
	// StateFileName persists probe statuses, rollback diagnostics, and live
	// bridge verification inside `<stateDir>/dsh-managed/`.
	StateFileName = "dsh-extensions-state.json"
	// StateSchema versions dsh-extensions-state.json.
	StateSchema = "linger.dsh-extensions-state/v1"
	// MarketCacheFileName stores the discardable validated market catalog cache
	// separately from core extension state so large or corrupt catalogs never
	// wedge core state reads or operations.
	MarketCacheFileName = "dsh-market-cache.json"
	// MarketCacheSchema versions dsh-market-cache.json.
	MarketCacheSchema = "linger.dsh-market-cache/v1"

	// CoreProfileBaseBundle is the base runtime bundle required for ACP sessions
	// and can never be disabled or uninstalled.
	CoreProfileBaseBundle = "@deepseek-ai/dsh-base"
	// CoreProfileACPBundle is the ACP application bundle required for ACP sessions
	// and can never be disabled or uninstalled.
	CoreProfileACPBundle = "@deepseek-ai/dsh-acp-app"
)

// Machine-readable error codes returned across Daemon -> Gateway -> TeamHub -> UI.
const (
	ErrCodeAirgapBlocked          = "AIRGAP_BLOCKED"
	ErrCodePackageManagerMissing  = "PACKAGE_MANAGER_MISSING"
	ErrCodeInvalidPackageSpec     = "INVALID_PACKAGE_SPEC"
	ErrCodeConfirmationRequired   = "CONFIRMATION_REQUIRED"
	ErrCodeIncompatibleRuntime    = "INCOMPATIBLE_RUNTIME"
	ErrCodeUnsupportedPlatform    = "UNSUPPORTED_PLATFORM"
	ErrCodeManifestVersionInvalid = "MANIFEST_VERSION_INVALID"
	ErrCodeProbeFailedRolledBack  = "PROBE_FAILED_ROLLED_BACK"
	ErrCodeDSHNotInstalled        = "DSH_NOT_INSTALLED"
	ErrCodeProtectedBundle        = "PROTECTED_BUNDLE"
	ErrCodeInvalidMarketIndex     = "INVALID_MARKET_INDEX"
	ErrCodeNotInstalled           = "EXTENSION_NOT_INSTALLED"
	ErrCodeBuildScriptsBlocked    = "BUILD_SCRIPTS_BLOCKED"
	ErrCodeInstallTimeout         = "INSTALL_TIMEOUT"
	ErrCodeRegistryNetworkError   = "REGISTRY_NETWORK_ERROR"
	ErrCodeInstallFailed          = "EXTENSION_INSTALL_FAILED"
	ErrCodeStateCorrupt           = "EXTENSION_STATE_CORRUPT"
	ErrCodeCommitFailed           = "EXTENSION_COMMIT_FAILED"
	ErrCodeUninstallFailed        = "EXTENSION_UNINSTALL_FAILED"
)

// Structured probe / rollback reason codes mapped to localized UI copy without
// concatenating raw English diagnostics into localized strings.
const (
	RollbackReasonStdoutPolluted    = "stdout_polluted"
	RollbackReasonProbeTimeout      = "probe_timeout"
	RollbackReasonHandshakeFailed   = "handshake_failed"
	RollbackReasonSessionFailed     = "session_failed"
	RollbackReasonProcessExitFailed = "process_exit_failed"
	RollbackReasonBridgeUnverified  = "bridge_unverified"
	RollbackReasonStageFailed       = "stage_failed"
)

// Error is a structured dshplugins failure carrying a stable error code and a
// plain-language diagnostic suitable for surfacing to users without leaking
// credentials or raw command internals.
type Error struct {
	Code    string
	Message string
	Cause   error
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Code) != "" {
		return fmt.Sprintf("%s: %s", e.Code, e.Message)
	}
	return e.Message
}

func (e *Error) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

func newCodedError(code, msg string, cause error) *Error {
	return &Error{Code: code, Message: msg, Cause: cause}
}

// ExtensionCategory groups DeepSeek Harness extensions into UI tiers.
type ExtensionCategory string

// Extension categories rendered as distinct tiers in Settings > Extensions.
const (
	CategoryBuiltin   ExtensionCategory = "builtin"
	CategoryConnector ExtensionCategory = "connector"
	CategoryOnDemand  ExtensionCategory = "on_demand"
	CategoryCustom    ExtensionCategory = "custom"
	CategoryMarket    ExtensionCategory = "market"
)

// ExtensionEntry describes one DeepSeek Harness extension in the managed
// `linger-acp` environment.
type ExtensionEntry struct {
	PackageName        string            `json:"package_name"`
	Category           ExtensionCategory `json:"category"`
	Title              string            `json:"title"`
	TitleZh            string            `json:"title_zh,omitempty"`
	Description        string            `json:"description,omitempty"`
	DescriptionZh      string            `json:"description_zh,omitempty"`
	Icon               string            `json:"icon,omitempty"`
	Platforms          []string          `json:"platforms,omitempty"`
	EnginesDSH         string            `json:"engines_dsh,omitempty"`
	ManifestVersion    int               `json:"manifest_version,omitempty"`
	Experimental       bool              `json:"experimental,omitempty"`
	Installed          bool              `json:"installed"`
	Enabled            bool              `json:"enabled"`
	Status             string            `json:"status"` // enabled | disabled | checking | rolled_back | incompatible | not_installed
	InstalledVersion   string            `json:"installed_version,omitempty"`
	AvailableVersion   string            `json:"available_version,omitempty"`
	ProbeStatus        string            `json:"probe_status,omitempty"` // unknown | passed | failed
	LastProbeAt        string            `json:"last_probe_at,omitempty"`
	RollbackReasonCode string            `json:"rollback_reason_code,omitempty"`
	RollbackDiagnostic string            `json:"rollback_diagnostic,omitempty"`
	OverlapHint        string            `json:"overlap_hint,omitempty"` // feishu | dingtalk | wecom | notion | linear
	Official           bool              `json:"official,omitempty"`
	SourceType         string            `json:"source_type,omitempty"` // official | npm | git
	SourceCommit       string            `json:"source_commit,omitempty"`
	SourceRegistry     string            `json:"source_registry,omitempty"`
	SourceGitURL       string            `json:"source_git_url,omitempty"`
	SourceGitPath      string            `json:"source_git_path,omitempty"`
	CanUninstall       bool              `json:"can_uninstall,omitempty"`
}

// ExtensionMCPServer is a read-only, secret-redacted summary of an MCP server
// declared by an enabled DeepSeek extension.
type ExtensionMCPServer struct {
	Name                   string `json:"name"`
	Transport              string `json:"transport"`
	Endpoint               string `json:"endpoint,omitempty"`
	SourceExtension        string `json:"source_extension"`
	SourceExtensionTitle   string `json:"source_extension_title,omitempty"`
	SourceExtensionTitleZh string `json:"source_extension_title_zh,omitempty"`
	Enabled                bool   `json:"enabled"`
}

// ExtensionSkill is a read-only summary of a Skill shipped by an enabled
// DeepSeek extension.
type ExtensionSkill struct {
	Name                   string `json:"name"`
	Description            string `json:"description,omitempty"`
	SourceExtension        string `json:"source_extension"`
	SourceExtensionTitle   string `json:"source_extension_title,omitempty"`
	SourceExtensionTitleZh string `json:"source_extension_title_zh,omitempty"`
}

// MarketIndexSummary stores validated format-1 market index metadata.
type MarketIndexSummary struct {
	IndexURL      string           `json:"index_url"`
	Title         string           `json:"title"`
	TitleZh       string           `json:"title_zh,omitempty"`
	Description   string           `json:"description,omitempty"`
	DescriptionZh string           `json:"description_zh,omitempty"`
	RefreshedAt   string           `json:"refreshed_at"`
	PluginCount   int              `json:"plugin_count"`
	Plugins       []ExtensionEntry `json:"plugins"`
}

// Snapshot is the authoritative managed DeepSeek extensions view returned by
// `dsh_extensions_list` and mutations.
type Snapshot struct {
	DSHInstalled            bool                 `json:"dsh_installed"`
	DSHVersion              string               `json:"dsh_version,omitempty"`
	ManagedProfileReady     bool                 `json:"managed_profile_ready"`
	AllowHostPlugins        bool                 `json:"allow_host_plugins"`
	BridgeReady             bool                 `json:"bridge_ready"`
	ReadOnlySweepEnforced   bool                 `json:"read_only_sweep_enforced"`
	PackageManagerAvailable bool                 `json:"package_manager_available"`
	BuiltinExtensions       []ExtensionEntry     `json:"builtin_extensions"`
	ConnectorExtensions     []ExtensionEntry     `json:"connector_extensions"`
	InstalledExtensions     []ExtensionEntry     `json:"installed_extensions"`
	MarketIndex             *MarketIndexSummary  `json:"market_index,omitempty"`
	MCPServers              []ExtensionMCPServer `json:"mcp_servers"`
	Skills                  []ExtensionSkill     `json:"skills"`
	UpdatedAt               string               `json:"updated_at"`
}

// ToggleRequest enables or disables one extension in the managed profile.
type ToggleRequest struct {
	PackageName string `json:"package_name"`
	Enabled     bool   `json:"enabled"`
}

// ToggleResult reports the outcome of Toggle, including auto-rollback details
// if the mandatory isolation self-check detected startup corruption.
type ToggleResult struct {
	PackageName        string    `json:"package_name"`
	Enabled            bool      `json:"enabled"`
	RolledBack         bool      `json:"rolled_back"`
	ProbeStatus        string    `json:"probe_status"` // passed | failed | skipped
	RollbackReasonCode string    `json:"rollback_reason_code,omitempty"`
	Diagnostic         string    `json:"diagnostic,omitempty"`
	Snapshot           *Snapshot `json:"snapshot"`
}

// InstallRequest installs a connector, on-demand, market, or custom extension.
// Lifecycle installation build scripts remain strictly disabled.
type InstallRequest struct {
	PackageName  string `json:"package_name,omitempty"`
	Spec         string `json:"spec,omitempty"`
	Version      string `json:"version,omitempty"`
	SourceType   string `json:"source_type,omitempty"` // official | npm | git | market
	Registry     string `json:"registry,omitempty"`
	GitURL       string `json:"git_url,omitempty"`
	GitCommit    string `json:"git_commit,omitempty"`
	GitPath      string `json:"git_path,omitempty"`
	ConfirmRisks bool   `json:"confirm_risks,omitempty"`
}

// InstallResult reports the outcome of Install, including auto-rollback if the
// mandatory isolation self-check failed.
type InstallResult struct {
	PackageName        string    `json:"package_name"`
	Installed          bool      `json:"installed"`
	Enabled            bool      `json:"enabled"`
	RolledBack         bool      `json:"rolled_back"`
	ProbeStatus        string    `json:"probe_status"`
	RollbackReasonCode string    `json:"rollback_reason_code,omitempty"`
	Diagnostic         string    `json:"diagnostic,omitempty"`
	Snapshot           *Snapshot `json:"snapshot"`
}

// UninstallRequest removes a non-core installed extension from the managed profile.
type UninstallRequest struct {
	PackageName string `json:"package_name"`
}

// UninstallResult reports the outcome of Uninstall.
type UninstallResult struct {
	PackageName string    `json:"package_name"`
	Uninstalled bool      `json:"uninstalled"`
	Snapshot    *Snapshot `json:"snapshot"`
}

// ProbeRequest triggers an isolated compatibility and output-purity check.
type ProbeRequest struct {
	PackageName string `json:"package_name,omitempty"`
}

// ProbeResult reports the outcome of the one-shot isolated startup self-check.
type ProbeResult struct {
	Passed                 bool      `json:"passed"`
	DurationMS             int64     `json:"duration_ms"`
	ReasonCode             string    `json:"reason_code,omitempty"`
	Diagnostic             string    `json:"diagnostic,omitempty"`
	PollutedStdoutSample   string    `json:"polluted_stdout_sample,omitempty"`
	BridgeVerified         bool      `json:"bridge_verified,omitempty"`
	ReadOnlyBridgeVerified bool      `json:"read_only_bridge_verified,omitempty"`
	BridgeVersion          string    `json:"bridge_version,omitempty"`
	BridgeFailureReason    string    `json:"bridge_failure_reason,omitempty"`
	CheckedAt              string    `json:"checked_at"`
	Snapshot               *Snapshot `json:"snapshot,omitempty"`
}

// MarketRefreshRequest fetches and strictly validates a format-1 catalog index.
type MarketRefreshRequest struct {
	IndexURL string `json:"index_url"`
}

// MarketRefreshResult returns the validated market index and refreshed snapshot.
type MarketRefreshResult struct {
	MarketIndex *MarketIndexSummary `json:"market_index"`
	Snapshot    *Snapshot           `json:"snapshot"`
}

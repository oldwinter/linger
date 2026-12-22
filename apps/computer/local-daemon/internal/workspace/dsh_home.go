package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// DSHSettingsFileName persists DeepSeek Harness extension-isolation settings
	// inside the Daemon state directory with owner-only 0600 permissions.
	DSHSettingsFileName = "dsh-settings.json"
	// DSHSettingsSchema versions dsh-settings.json.
	DSHSettingsSchema = "linger.dsh-settings/v1"
	// DSHOverlayPatchFileName is the Linger-managed declarative --patch file
	// written inside the isolated DSH_HOME and sealed read-only by OS sandboxes.
	DSHOverlayPatchFileName = "linger-overlay.patch.json"
	// DSHOverlayPatchEnvKey carries the managed overlay patch path from
	// PrepareBYORRuntimeHomeWithOptions into the native dsh launcher.
	DSHOverlayPatchEnvKey = "LINGER_DSH_OVERLAY_PATCH"
	// DSHHostPluginsEnvKey marks an Operation launched with host DeepSeek
	// Harness extension reuse enabled so stdout framing failures surface an
	// actionable recovery hint.
	DSHHostPluginsEnvKey = "LINGER_DSH_HOST_PLUGINS"
	// DSHCredentialsFileName is the file-backed credentials store read by
	// @deepseek-ai/dsh-credentials-local inside $DSH_HOME.
	DSHCredentialsFileName = ".credentials.yaml"
	// DSHManagedActiveProfilePointerFileName atomically selects the active
	// immutable generation under `<stateDir>/dsh-managed/generations/`.
	DSHManagedActiveProfilePointerFileName = "active-profile.json"
	// DSHManagedActiveProfilePointerSchema versions active-profile.json.
	DSHManagedActiveProfilePointerSchema = "linger.dsh-managed-active-profile/v1"
	// DSHManagedProfileLockFileName is the cross-process OS lock serializing
	// managed DeepSeek extension mutations.
	DSHManagedProfileLockFileName = ".profile.lock"

	dshProfileCopyFileLimit = 1 << 20
)

// DSHManagedActiveProfilePointer identifies the current published immutable
// generation directory for the managed `linger-acp` profile.
type DSHManagedActiveProfilePointer struct {
	Schema       string `json:"schema"`
	GenerationID string `json:"generation_id"`
	UpdatedAt    string `json:"updated_at,omitempty"`
}

// DSHSettings holds the Local Computer owner's persisted preference for
// DeepSeek Harness host extension reuse. AllowHostPlugins defaults to false so
// LingerX runs DeepSeek Harness in a clean isolated profile unless explicitly
// opted in.
type DSHSettings struct {
	Schema           string `json:"schema"`
	AllowHostPlugins bool   `json:"allow_host_plugins"`
	UpdatedAt        string `json:"updated_at,omitempty"`
}

// DSHGatewayModel describes one model entry exposed through a dsh-llm-pi-ai
// openai-completions provider patch (for Magpie / unified gateway / loopback
// local model takeover).
type DSHGatewayModel struct {
	ID            string `json:"id"`
	Name          string `json:"name,omitempty"`
	ContextWindow int    `json:"contextWindow,omitempty"`
	MaxTokens     int    `json:"maxTokens,omitempty"`
}

// BYORDSHGatewayConfig configures a declarative dsh-llm-pi-ai provider overlay
// for DeepSeek Harness without persisting any API key to disk.
type BYORDSHGatewayConfig struct {
	ProviderID   string
	DisplayName  string
	BaseURL      string
	APIKeyEnv    string
	DefaultModel string
	Models       []DSHGatewayModel
}

// DSHOverlayPatchOptions configures BuildDSHOverlayPatch.
type DSHOverlayPatchOptions struct {
	// OuterOSSandboxActive disables dsh's inner sandbox-exec/bwrap layer when
	// LingerX's outer OS sandbox already confines the process, preventing macOS
	// nested Seatbelt Operation-not-permitted crashes while explicitly keeping
	// approval.policy="ask".
	OuterOSSandboxActive bool
	// ProbeSessionsRoot redirects session-persistence-jsonl.root to an ephemeral
	// directory and disables session-query-sqlite for zero-pollution probing.
	ProbeSessionsRoot string
	// Gateway injects an openai-completions route into llm-pi-ai via env-backed
	// apiKeyEnv (never writing secrets to disk).
	Gateway *BYORDSHGatewayConfig
	// BridgeModuleRef mounts @lingerx/dsh-bridge declaratively via `--patch`
	// (relative "./lingerx-dsh-bridge.mjs" or absolute path).
	BridgeModuleRef string
	// BridgeNonce carries a fresh per-subprocess cryptographic handshake token
	// echoed by @lingerx/dsh-bridge in `lingerx/bridge_ready` to prove live
	// registration inside the active child process.
	BridgeNonce string
	// StreamDeltas controls token-by-token streaming in @lingerx/dsh-bridge
	// (defaults to true when BridgeModuleRef is non-empty).
	StreamDeltas *bool
	// ReadOnlySweep enables code-level hard read-only tool interception in
	// @lingerx/dsh-bridge and tightens sandbox-policy when no outer OS sandbox is active.
	ReadOnlySweep bool
	// WithoutNativeWebTools disables dsh's built-in tool-web row.
	WithoutNativeWebTools bool
}

// DSHSettingsPath returns <stateDir>/dsh-settings.json.
func DSHSettingsPath(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), DSHSettingsFileName)
}

// DSHManagedHomeDir returns the LingerX-isolated managed DeepSeek Harness home
// directory (`<stateDir>/dsh-managed`).
func DSHManagedHomeDir(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), "dsh-managed")
}

// DSHManagedProfileDir returns the legacy/default path
// `<stateDir>/dsh-managed/profiles/linger-acp`.
func DSHManagedProfileDir(stateDir string) string {
	home := DSHManagedHomeDir(stateDir)
	if home == "" {
		return ""
	}
	return filepath.Join(home, "profiles", "linger-acp")
}

// DSHManagedGenerationsDir returns `<stateDir>/dsh-managed/generations`.
func DSHManagedGenerationsDir(stateDir string) string {
	home := DSHManagedHomeDir(stateDir)
	if home == "" {
		return ""
	}
	return filepath.Join(home, "generations")
}

// DSHManagedActiveProfilePointerPath returns `<stateDir>/dsh-managed/active-profile.json`.
func DSHManagedActiveProfilePointerPath(stateDir string) string {
	home := DSHManagedHomeDir(stateDir)
	if home == "" {
		return ""
	}
	return filepath.Join(home, DSHManagedActiveProfilePointerFileName)
}

func isValidDSHGenerationID(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return id[0] != '-' && id[0] != '_'
}

// ResolveDSHManagedProfileDir resolves the currently published managed
// `linger-acp` profile directory. When `active-profile.json` exists, it returns
// the immutable generation directory `<stateDir>/dsh-managed/generations/<id>/profiles/linger-acp`;
// when `active-profile.json` does not exist, it falls back to the legacy
// `<stateDir>/dsh-managed/profiles/linger-acp`. Real I/O, permission, or corrupt
// pointer errors are returned honestly instead of silently coerced to empty.
func ResolveDSHManagedProfileDir(stateDir string) (profileDir string, generationID string, err error) {
	home := DSHManagedHomeDir(stateDir)
	if home == "" {
		return "", "", nil
	}
	ptrPath := DSHManagedActiveProfilePointerPath(stateDir)
	raw, readErr := privatefs.ReadFile(ptrPath, 16*1024)
	if readErr != nil {
		if errors.Is(readErr, os.ErrNotExist) {
			return DSHManagedProfileDir(stateDir), "", nil
		}
		return "", "", fmt.Errorf("read managed dsh active profile pointer: %w", readErr)
	}
	var ptr DSHManagedActiveProfilePointer
	if err := json.Unmarshal(raw, &ptr); err != nil {
		return "", "", fmt.Errorf("managed dsh active profile pointer is invalid: %w", err)
	}
	if ptr.Schema != "" && ptr.Schema != DSHManagedActiveProfilePointerSchema {
		return "", "", fmt.Errorf("unsupported managed dsh active profile schema %q", ptr.Schema)
	}
	if !isValidDSHGenerationID(ptr.GenerationID) {
		return "", "", fmt.Errorf("invalid managed dsh generation id %q", ptr.GenerationID)
	}
	genProfileDir := filepath.Join(DSHManagedGenerationsDir(stateDir), ptr.GenerationID, "profiles", "linger-acp")
	pkgPath := filepath.Join(genProfileDir, "package.json")
	info, statErr := os.Lstat(pkgPath)
	if statErr != nil {
		return "", "", fmt.Errorf("active managed dsh generation %q is missing package.json: %w", ptr.GenerationID, statErr)
	}
	if !info.Mode().IsRegular() {
		return "", "", fmt.Errorf("active managed dsh generation %q package.json is not a regular file", ptr.GenerationID)
	}
	return genProfileDir, ptr.GenerationID, nil
}

// ActiveDSHManagedProfileDir returns the published immutable managed linger-acp
// profile directory only when it exists and declares at least one user-enabled
// bundle beyond the two core ACP template bundles (`@deepseek-ai/dsh-base`,
// `@deepseek-ai/dsh-acp-app`).
func ActiveDSHManagedProfileDir(stateDir string) string {
	dir, _, err := ResolveDSHManagedProfileDir(stateDir)
	if err != nil || dir == "" {
		return ""
	}
	pkgPath := filepath.Join(dir, "package.json")
	info, err := os.Lstat(pkgPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > dshProfileCopyFileLimit {
		return ""
	}
	raw, err := os.ReadFile(pkgPath)
	if err != nil {
		return ""
	}
	var manifest struct {
		DSH struct {
			Profile struct {
				Bundles []string `json:"bundles"`
			} `json:"profile"`
		} `json:"dsh"`
	}
	if json.Unmarshal(raw, &manifest) != nil {
		return ""
	}
	for _, b := range manifest.DSH.Profile.Bundles {
		trimmed := strings.TrimSpace(b)
		if trimmed != "" && trimmed != "@deepseek-ai/dsh-base" && trimmed != "@deepseek-ai/dsh-acp-app" {
			return dir
		}
	}
	return ""
}

// ReadDSHSettings reads <stateDir>/dsh-settings.json with owner-only privatefs
// verification. A missing or unconfigured state returns AllowHostPlugins=false.
func ReadDSHSettings(stateDir string) (DSHSettings, error) {
	defaults := DSHSettings{
		Schema:           DSHSettingsSchema,
		AllowHostPlugins: false,
	}
	path := DSHSettingsPath(stateDir)
	if path == "" {
		return defaults, nil
	}
	raw, err := privatefs.ReadFile(path, 64*1024)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return defaults, nil
		}
		return defaults, err
	}
	var doc DSHSettings
	if err := json.Unmarshal(raw, &doc); err != nil {
		return defaults, fmt.Errorf("dsh settings file is invalid: %w", err)
	}
	if doc.Schema != "" && doc.Schema != DSHSettingsSchema {
		return defaults, fmt.Errorf("unsupported dsh settings schema %q", doc.Schema)
	}
	doc.Schema = DSHSettingsSchema
	return doc, nil
}

// WriteDSHSettings atomically writes <stateDir>/dsh-settings.json with 0600
// owner-only permissions.
func WriteDSHSettings(stateDir string, settings DSHSettings) (DSHSettings, error) {
	path := DSHSettingsPath(stateDir)
	if path == "" {
		return DSHSettings{}, errors.New("state directory is required to persist DeepSeek Harness settings")
	}
	if err := privatefs.EnsureDir(filepath.Dir(path)); err != nil {
		return DSHSettings{}, err
	}
	out := DSHSettings{
		Schema:           DSHSettingsSchema,
		AllowHostPlugins: settings.AllowHostPlugins,
		UpdatedAt:        strings.TrimSpace(settings.UpdatedAt),
	}
	if out.UpdatedAt == "" {
		out.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	encoded, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return DSHSettings{}, err
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(path, encoded, false); err != nil {
		return DSHSettings{}, err
	}
	return out, nil
}

// BuildDSHOverlayPatch generates a declarative Cordis patch list (JSON is valid
// YAML 1.2 for dsh --patch) enforcing LingerX security, telemetry, sandbox,
// probe-isolation, and external-gateway policies.
func BuildDSHOverlayPatch(opts DSHOverlayPatchOptions) ([]byte, error) {
	sandboxMode := "workspace-write"
	if opts.OuterOSSandboxActive {
		sandboxMode = "danger-full-access"
	} else if opts.ReadOnlySweep {
		sandboxMode = "read-only"
	}

	patches := []map[string]any{
		{
			"id":       "tool-plugin-manager",
			"disabled": true,
		},
		{
			"id":       "session-telemetry-otel",
			"disabled": true,
		},
		{
			"id": "sandbox-policy",
			"config": map[string]any{
				"mode": sandboxMode,
			},
		},
		{
			"id": "approval",
			"config": map[string]any{
				"policy": "ask",
			},
		},
	}

	if opts.WithoutNativeWebTools || opts.ReadOnlySweep {
		patches = append(patches, map[string]any{
			"id":       "tool-web",
			"disabled": true,
		})
	}

	if bridgeRef := strings.TrimSpace(opts.BridgeModuleRef); bridgeRef != "" {
		streamDeltas := true
		if opts.StreamDeltas != nil {
			streamDeltas = *opts.StreamDeltas
		}
		bridgeCfg := map[string]any{
			"streamDeltas":       streamDeltas,
			"readOnlySweep":      opts.ReadOnlySweep,
			"blockPluginManager": true,
		}
		if nonce := strings.TrimSpace(opts.BridgeNonce); nonce != "" {
			bridgeCfg["bridgeNonce"] = nonce
		}
		patches = append(patches, map[string]any{
			"insert": []map[string]any{
				{
					"id":     "lingerx-dsh-bridge",
					"name":   bridgeRef,
					"config": bridgeCfg,
				},
			},
		})
	}

	if root := strings.TrimSpace(opts.ProbeSessionsRoot); root != "" {
		patches = append(patches,
			map[string]any{
				"id": "session-persistence-jsonl",
				"config": map[string]any{
					"root": root,
				},
			},
			map[string]any{
				"id":       "session-query-sqlite",
				"disabled": true,
			},
		)
	}

	if gw := opts.Gateway; gw != nil && strings.TrimSpace(gw.BaseURL) != "" {
		providerID := strings.TrimSpace(gw.ProviderID)
		if providerID == "" {
			providerID = "extgw-magpie"
		}
		displayName := strings.TrimSpace(gw.DisplayName)
		if displayName == "" {
			displayName = "Magpie"
		}
		apiKeyEnv := strings.TrimSpace(gw.APIKeyEnv)
		if apiKeyEnv == "" {
			apiKeyEnv = "LINGER_GATEWAY_API_KEY"
		}
		baseURL := strings.TrimRight(strings.TrimSpace(gw.BaseURL), "/")

		models := make([]map[string]any, 0, max(1, len(gw.Models)))
		seenModel := map[string]bool{}
		addModel := func(entry DSHGatewayModel) {
			id := strings.TrimSpace(entry.ID)
			if id == "" || seenModel[id] {
				return
			}
			seenModel[id] = true
			item := map[string]any{"id": id}
			if name := strings.TrimSpace(entry.Name); name != "" {
				item["name"] = name
			}
			if entry.ContextWindow > 0 {
				item["contextWindow"] = entry.ContextWindow
			}
			if entry.MaxTokens > 0 {
				item["maxTokens"] = entry.MaxTokens
			}
			models = append(models, item)
		}
		for _, m := range gw.Models {
			addModel(m)
		}
		defaultModel := strings.TrimSpace(gw.DefaultModel)
		if defaultModel != "" {
			// Strip optional provider prefix so the llm-pi-ai route model ID stays clean.
			if prefix, rest, ok := strings.Cut(defaultModel, "/"); ok && strings.EqualFold(prefix, providerID) && strings.TrimSpace(rest) != "" {
				defaultModel = strings.TrimSpace(rest)
			}
			addModel(DSHGatewayModel{ID: defaultModel})
		}
		if len(models) == 0 {
			defaultModel = "default"
			addModel(DSHGatewayModel{ID: defaultModel, Name: displayName + " Default"})
		} else if defaultModel == "" {
			defaultModel, _ = models[0]["id"].(string)
		}

		patches = append(patches,
			map[string]any{
				"id": "llm-pi-ai",
				"config": map[string]any{
					"providers": map[string]any{
						providerID: map[string]any{
							"displayName": displayName,
							"apiKeyEnv":   apiKeyEnv,
							"api":         "openai-completions",
							"baseURL":     baseURL,
							"models":      models,
						},
					},
				},
			},
			map[string]any{
				"id": "agent-default-model",
				"config": map[string]any{
					"provider": providerID,
					"model":    defaultModel,
				},
			},
			map[string]any{
				"id": "acp",
				"config": map[string]any{
					"provider": providerID,
					"model":    defaultModel,
				},
			},
		)
	}

	encoded, err := json.MarshalIndent(patches, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(encoded, '\n'), nil
}

// ResolveHostDSHHome locates the user's host DSH_HOME directory from sourceVars
// or hostHome without mutating it.
func ResolveHostDSHHome(sourceVars map[string]string, hostHome string) string {
	if explicit := lookupVarCaseInsensitive(sourceVars, "DSH_HOME"); explicit != "" && filepath.IsAbs(explicit) {
		return filepath.Clean(explicit)
	}
	if strings.TrimSpace(hostHome) != "" && filepath.IsAbs(hostHome) {
		return filepath.Join(filepath.Clean(hostHome), ".dsh")
	}
	return ""
}

func prepareDSHBYORHome(
	homeRoot *os.Root,
	homePath string,
	sourceVars map[string]string,
	hostHome string,
	opts BYORHomeOptions,
) (patchPath string, bridgePath string, bridgeNonce string, profileName string, err error) {
	hostDSHHome := ResolveHostDSHHome(sourceVars, hostHome)
	skipNativeAuth := opts.SkipNativeOAuth || opts.DSHGateway != nil

	// 1. Credentials: only seed host .credentials.yaml when not routed through
	// an external gateway; purge any stale credentials when gateway/skip is on.
	for _, targetRel := range []string{"dsh", filepath.Join("home", ".dsh")} {
		credRel := filepath.Join(targetRel, DSHCredentialsFileName)
		dotenvRel := filepath.Join(targetRel, ".env")
		if err := removeProjectionFile(homeRoot, dotenvRel); err != nil {
			return "", "", "", "", fmt.Errorf("remove stale dsh .env: %w", err)
		}
		if skipNativeAuth {
			if err := removeProjectionFile(homeRoot, credRel); err != nil {
				return "", "", "", "", fmt.Errorf("remove stale dsh credentials: %w", err)
			}
			continue
		}
		if err := seedOptionalBYORAuthFile(homeRoot, hostDSHHome, DSHCredentialsFileName, credRel); err != nil {
			return "", "", "", "", err
		}
	}

	// 2. Skills sharing: project host ~/.dsh/skills and ~/.agents/skills read-only
	// into the isolated home so user Skills work seamlessly without copying.
	if hostDSHHome != "" {
		hostDSHSkills := filepath.Join(hostDSHHome, "skills")
		if err := syncOptionalDirectoryLink(hostDSHSkills, filepath.Join(homePath, "dsh", "skills")); err != nil {
			return "", "", "", "", fmt.Errorf("link host dsh skills: %w", err)
		}
	}
	if strings.TrimSpace(hostHome) != "" && filepath.IsAbs(hostHome) {
		hostAgentsSkills := filepath.Join(filepath.Clean(hostHome), ".agents", "skills")
		isolatedAgentsDir := filepath.Join(homePath, "home", ".agents")
		if err := privatefs.EnsureDir(isolatedAgentsDir); err != nil {
			return "", "", "", "", err
		}
		if err := syncOptionalDirectoryLink(hostAgentsSkills, filepath.Join(isolatedAgentsDir, "skills")); err != nil {
			return "", "", "", "", fmt.Errorf("link host agents skills: %w", err)
		}
	}

	// 3. Extension isolation (default) vs managed linger-acp profile vs controlled
	// host opt-in reuse. Read-only sweeps ALWAYS run cleanly isolated with zero
	// user extensions.
	profileName = "acp"
	allowHostPlugins := opts.DSHAllowHostPlugins && !opts.DSHReadOnlySweep
	managedProfileDir := ""
	if !opts.DSHReadOnlySweep {
		managedProfileDir = strings.TrimSpace(opts.DSHManagedProfileDir)
	}
	if err := syncDSHHostPluginBridge(homeRoot, homePath, hostDSHHome, allowHostPlugins); err != nil {
		return "", "", "", "", err
	}
	managedActive, err := syncDSHManagedProfileBridge(homeRoot, homePath, managedProfileDir)
	if err != nil {
		return "", "", "", "", err
	}
	if managedActive {
		profileName = "linger-acp"
	}

	// 4. Materialize @lingerx/dsh-bridge beside the declarative --patch overlay
	// and seal both read-only by OS sandboxes.
	bridgeModuleRef := ""
	if DSHBridgeAvailable() {
		bridgeModuleRef = "./" + DSHBridgeFileName
		nonce, nonceErr := NewDSHBridgeNonce()
		if nonceErr != nil {
			return "", "", "", "", fmt.Errorf("generate dsh bridge handshake nonce: %w", nonceErr)
		}
		bridgeNonce = nonce
	} else if opts.DSHReadOnlySweep {
		return "", "", "", "", errors.New("LOOK_AROUND_RUNTIME_UNSUPPORTED: @lingerx/dsh-bridge is unavailable for read_only_sweep")
	}

	patchBytes, err := BuildDSHOverlayPatch(DSHOverlayPatchOptions{
		OuterOSSandboxActive:  opts.DSHOuterOSSandbox,
		Gateway:               opts.DSHGateway,
		BridgeModuleRef:       bridgeModuleRef,
		BridgeNonce:           bridgeNonce,
		ReadOnlySweep:         opts.DSHReadOnlySweep,
		WithoutNativeWebTools: opts.DSHWithoutNativeWebTools,
	})
	if err != nil {
		return "", "", "", "", fmt.Errorf("build dsh overlay patch: %w", err)
	}
	patchRel := filepath.Join("dsh", DSHOverlayPatchFileName)
	bridgeRel := filepath.Join("dsh", DSHBridgeFileName)
	if ephemeralDir := strings.TrimSpace(opts.DSHOverlayPatchDir); ephemeralDir != "" {
		if err := removeProjectionFile(homeRoot, patchRel); err != nil {
			return "", "", "", "", fmt.Errorf("remove stale persistent dsh overlay patch: %w", err)
		}
		if err := removeProjectionFile(homeRoot, bridgeRel); err != nil {
			return "", "", "", "", fmt.Errorf("remove stale persistent dsh bridge: %w", err)
		}
		if err := privatefs.EnsureDir(ephemeralDir); err != nil {
			return "", "", "", "", fmt.Errorf("prepare dsh ephemeral patch dir: %w", err)
		}
		if bridgeModuleRef != "" {
			bridgePath, err = WriteDSHBridgeModule(ephemeralDir)
			if err != nil {
				return "", "", "", "", fmt.Errorf("write ephemeral dsh bridge module: %w", err)
			}
		}
		ephemeralPatchPath := filepath.Join(ephemeralDir, DSHOverlayPatchFileName)
		if err := privatefs.WriteFile(ephemeralPatchPath, patchBytes, false); err != nil {
			return "", "", "", "", fmt.Errorf("write ephemeral dsh overlay patch: %w", err)
		}
		return ephemeralPatchPath, bridgePath, bridgeNonce, profileName, nil
	}
	if bridgeModuleRef != "" {
		if err := replaceProjectionFile(homeRoot, bridgeRel, DSHBridgeSource()); err != nil {
			return "", "", "", "", fmt.Errorf("write dsh bridge module: %w", err)
		}
		bridgePath = filepath.Join(homePath, bridgeRel)
	}
	if err := replaceProjectionFile(homeRoot, patchRel, patchBytes); err != nil {
		return "", "", "", "", fmt.Errorf("write dsh overlay patch: %w", err)
	}
	return filepath.Join(homePath, patchRel), bridgePath, bridgeNonce, profileName, nil
}

func syncDSHManagedProfileBridge(homeRoot *os.Root, homePath, managedProfileDir string) (bool, error) {
	profileRel := filepath.Join("dsh", "profiles", "linger-acp")
	profileAbs := filepath.Join(homePath, profileRel)
	nodeModulesLink := filepath.Join(profileAbs, "node_modules")
	if managedProfileDir == "" {
		for _, stale := range []string{
			filepath.Join(profileRel, "package.json"),
			filepath.Join(profileRel, "cordis.patch.yml"),
			filepath.Join(profileRel, "cordis.yml"),
		} {
			if err := removeProjectionFile(homeRoot, stale); err != nil {
				return false, err
			}
		}
		if err := os.Remove(nodeModulesLink); err != nil && !errors.Is(err, os.ErrNotExist) {
			return false, err
		}
		return false, nil
	}

	pkgPath := filepath.Join(managedProfileDir, "package.json")
	info, statErr := os.Lstat(pkgPath)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return false, nil
		}
		return false, statErr
	}
	if !info.Mode().IsRegular() || info.Size() > dshProfileCopyFileLimit {
		return false, nil
	}
	if err := privatefs.EnsureDir(profileAbs); err != nil {
		return false, err
	}
	if err := localProjectionDirectory(homeRoot, profileRel); err != nil {
		return false, err
	}
	if err := seedOptionalDSHConfigFile(homeRoot, managedProfileDir, "package.json", filepath.Join(profileRel, "package.json")); err != nil {
		return false, err
	}
	if err := seedOptionalDSHConfigFile(homeRoot, managedProfileDir, "cordis.patch.yml", filepath.Join(profileRel, "cordis.patch.yml")); err != nil {
		return false, err
	}
	if err := replaceProjectionFile(homeRoot, filepath.Join(profileRel, "cordis.yml"), []byte("[]\n")); err != nil {
		return false, err
	}
	if err := syncManagedGenerationNodeModulesLink(filepath.Join(managedProfileDir, "node_modules"), nodeModulesLink); err != nil {
		return false, err
	}
	return true, nil
}

func syncManagedGenerationNodeModulesLink(sourceDir, destLink string) error {
	info, err := os.Lstat(sourceDir)
	if errors.Is(err, os.ErrNotExist) {
		if rmErr := os.Remove(destLink); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return rmErr
		}
		return nil
	}
	if err != nil {
		return err
	}
	// Each published generation must own an isolated real node_modules directory
	// rather than chaining through an external symlink.
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("managed extension generation node_modules %q must be a real directory", sourceDir)
	}
	return ensureSymlink(sourceDir, destLink)
}

func syncOptionalDirectoryLink(sourceDir, destLink string) error {
	info, err := os.Stat(sourceDir)
	if errors.Is(err, os.ErrNotExist) || (err == nil && !info.IsDir()) {
		if rmErr := os.Remove(destLink); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return rmErr
		}
		return nil
	}
	if err != nil {
		return err
	}
	return ensureSymlink(sourceDir, destLink)
}

func syncDSHHostPluginBridge(homeRoot *os.Root, homePath, hostDSHHome string, allowHostPlugins bool) error {
	profileRel := filepath.Join("dsh", "profiles", "acp")
	profileAbs := filepath.Join(homePath, profileRel)
	if err := privatefs.EnsureDir(profileAbs); err != nil {
		return err
	}
	if err := localProjectionDirectory(homeRoot, profileRel); err != nil {
		return err
	}

	nodeModulesLink := filepath.Join(profileAbs, "node_modules")
	if !allowHostPlugins || hostDSHHome == "" {
		// Ensure clean isolated profile state with zero host plugin leakage.
		for _, stale := range []string{
			filepath.Join("dsh", "cordis.patch.yml"),
			filepath.Join(profileRel, "package.json"),
			filepath.Join(profileRel, "cordis.patch.yml"),
		} {
			if err := removeProjectionFile(homeRoot, stale); err != nil {
				return err
			}
		}
		if err := os.Remove(nodeModulesLink); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}

	// Controlled opt-in bridge: mirror host profiles/acp dependencies and patches
	// into the isolated DSH_HOME while keeping host directories read-only and
	// allowing Linger's --patch overlay to override security/approval/gateway.
	hostProfileDir := filepath.Join(hostDSHHome, "profiles", "acp")
	if err := seedOptionalDSHConfigFile(homeRoot, hostProfileDir, "package.json", filepath.Join(profileRel, "package.json")); err != nil {
		return err
	}
	if err := seedOptionalDSHConfigFile(homeRoot, hostProfileDir, "cordis.patch.yml", filepath.Join(profileRel, "cordis.patch.yml")); err != nil {
		return err
	}
	if err := seedOptionalDSHConfigFile(homeRoot, hostDSHHome, "cordis.patch.yml", filepath.Join("dsh", "cordis.patch.yml")); err != nil {
		return err
	}
	return syncOptionalDirectoryLink(filepath.Join(hostProfileDir, "node_modules"), nodeModulesLink)
}

func seedOptionalDSHConfigFile(homeRoot *os.Root, sourceDir, fileName, destRel string) error {
	if strings.TrimSpace(sourceDir) == "" {
		return removeProjectionFile(homeRoot, destRel)
	}
	sourcePath := filepath.Join(sourceDir, fileName)
	info, err := os.Lstat(sourcePath)
	if errors.Is(err, os.ErrNotExist) {
		return removeProjectionFile(homeRoot, destRel)
	}
	if err != nil {
		return fmt.Errorf("stat dsh config %s: %w", fileName, err)
	}
	if !info.Mode().IsRegular() || info.Size() > dshProfileCopyFileLimit {
		return removeProjectionFile(homeRoot, destRel)
	}
	data, err := os.ReadFile(sourcePath)
	if errors.Is(err, os.ErrNotExist) {
		return removeProjectionFile(homeRoot, destRel)
	}
	if err != nil {
		return fmt.Errorf("read dsh config %s: %w", fileName, err)
	}
	return replaceProjectionFile(homeRoot, destRel, data)
}

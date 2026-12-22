package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	byorAuthSeedFileLimit = 1 << 20

	byorGeminiManagedSettings = `{"mcpServers":{},"security":{"disableYoloMode":true},"tools":{"approvalMode":"default","autoAccept":false}}` + "\n"
	byorCursorManagedMCP      = `{"mcpServers":{}}` + "\n"
	byorCursorManagedCLICfg   = `{"permissions":{"allow":[],"deny":[]}}` + "\n"
	byorOpenCodeManagedConfig = `{"autoshare":false,"mcp":{},"permission":{"*":"ask","bash":"ask","edit":"ask","webfetch":"ask"}}`
	byorHermesManagedConfig   = "approvals:\n  mode: manual\nmcp_servers: {}\n"
	byorHermesManagedMCP      = `{"mcpServers":{}}` + "\n"
)

// BYORManagedReadOnlyPaths returns the Linger-managed lockdown configuration
// file paths inside an isolated BYOR RuntimeHome that OS sandboxes should
// protect from tampering by the child process.
func BYORManagedReadOnlyPaths(providerType, homePath string) []string {
	if strings.TrimSpace(homePath) == "" {
		return nil
	}
	var rels []string
	switch strings.ToLower(strings.TrimSpace(providerType)) {
	case "gemini":
		rels = []string{
			filepath.Join("gemini", ".gemini", "settings.json"),
			filepath.Join("home", ".gemini", "settings.json"),
		}
	case "cursor":
		rels = []string{
			filepath.Join("cursor", "mcp.json"),
			filepath.Join("cursor", "cli-config.json"),
			filepath.Join("home", ".cursor", "mcp.json"),
			filepath.Join("home", ".cursor", "cli-config.json"),
		}
	case "opencode":
		rels = []string{
			filepath.Join("opencode", "opencode.json"),
			filepath.Join("xdg-config", "opencode", "opencode.json"),
		}
	case "hermes":
		rels = []string{
			filepath.Join("hermes", "config.yaml"),
			filepath.Join("hermes", "mcp.json"),
			filepath.Join("home", ".hermes", "config.yaml"),
			filepath.Join("home", ".hermes", "mcp.json"),
		}
	case "dsh":
		rels = []string{
			filepath.Join("dsh", DSHOverlayPatchFileName),
			filepath.Join("dsh", DSHBridgeFileName),
		}
	default:
		return nil
	}
	out := make([]string, 0, len(rels))
	for _, rel := range rels {
		out = append(out, filepath.Join(homePath, rel))
	}
	return out
}

// IsBYORProviderType reports whether providerType is one of the BYOR ACP
// runtimes managed with an isolated RuntimeHome.
func IsBYORProviderType(providerType string) bool {
	switch providerType {
	case "gemini", "cursor", "opencode", "hermes", "dsh":
		return true
	default:
		return false
	}
}

// BYOROpenCodeGatewayConfig describes an isolated external-gateway provider
// block merged into OpenCode's managed lockdown config (OPENCODE_CONFIG_CONTENT
// and opencode.json) without touching the user's host OpenCode config files.
type BYOROpenCodeGatewayConfig struct {
	ProviderID string
	BaseURL    string
	APIKeyEnv  string
}

// BYORHomeOptions customizes isolated BYOR RuntimeHome preparation.
type BYORHomeOptions struct {
	// SkipNativeOAuth suppresses copying host native credential files (e.g.
	// Gemini CLI oauth_creds.json / google_accounts.json and OpenCode
	// auth.json) into the isolated home and purges any stale copies so
	// explicit API-key / gateway authentication is selected cleanly.
	SkipNativeOAuth bool
	// OpenCodeGateway merges an isolated OpenAI-compatible provider entry into
	// OpenCode's managed lockdown configuration while keeping autoshare/mcp/
	// permission restrictions intact, locking enabled_providers to the gateway
	// provider, clearing disabled_providers, and purging native auth.json
	// credentials so OpenCode cannot bypass the managed gateway.
	OpenCodeGateway *BYOROpenCodeGatewayConfig
	// DSHAllowHostPlugins opts into bridging host DeepSeek Harness profiles/acp
	// extensions into the isolated DSH_HOME (false by default).
	DSHAllowHostPlugins bool
	// DSHOuterOSSandbox marks that LingerX's outer OS sandbox confines dsh, so
	// the declarative --patch disables dsh's inner Seatbelt/bwrap layer while
	// explicitly forcing approval.policy="ask".
	DSHOuterOSSandbox bool
	// DSHGateway injects a declarative dsh-llm-pi-ai openai-completions route
	// into the isolated DSH_HOME overlay patch without persisting credentials.
	DSHGateway *BYORDSHGatewayConfig
	// DSHOverlayPatchDir optionally places the per-Operation declarative
	// --patch file inside an ephemeral temp directory (such as OperationTemp)
	// instead of the persistent RuntimeHome so gateway metadata never lingers on disk.
	DSHOverlayPatchDir string
	// DSHReadOnlySweep enables code-level hard read-only tool interception in
	// @lingerx/dsh-bridge and suppresses host/managed extension loading.
	DSHReadOnlySweep bool
	// DSHWithoutNativeWebTools disables dsh's built-in tool-web plugin.
	DSHWithoutNativeWebTools bool
	// DSHManagedProfileDir optionally points to Linger's managed
	// profiles/linger-acp directory when managed DeepSeek extensions are enabled.
	DSHManagedProfileDir string
}

// BuildOpenCodeManagedConfigJSON returns OpenCode's lockdown JSON config,
// optionally merging an isolated external-gateway provider entry while
// preserving autoshare=false, mcp={}, and ask-all permission rules. When a
// gateway BaseURL is configured, enabled_providers is restricted exclusively to
// [providerID] and disabled_providers is explicitly cleared so OpenCode cannot
// use ambient providers or have the managed provider disabled by lower-precedence
// config layers.
func BuildOpenCodeManagedConfigJSON(gw *BYOROpenCodeGatewayConfig) (string, error) {
	if gw == nil || strings.TrimSpace(gw.BaseURL) == "" {
		return byorOpenCodeManagedConfig, nil
	}
	providerID := strings.TrimSpace(gw.ProviderID)
	if providerID == "" {
		providerID = "extgw-magpie"
	}
	apiKeyEnv := strings.TrimSpace(gw.APIKeyEnv)
	if apiKeyEnv == "" {
		apiKeyEnv = "LINGER_GATEWAY_API_KEY"
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(byorOpenCodeManagedConfig), &doc); err != nil {
		return "", err
	}
	doc["enabled_providers"] = []string{providerID}
	doc["disabled_providers"] = []string{}
	doc["provider"] = map[string]any{
		providerID: map[string]any{
			"npm":  "@ai-sdk/openai-compatible",
			"name": "Magpie",
			"options": map[string]any{
				"baseURL": strings.TrimRight(strings.TrimSpace(gw.BaseURL), "/"),
				"apiKey":  "{env:" + apiKeyEnv + "}",
			},
		},
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}

// PrepareBYORRuntimeHome claims an owner- and Context-scoped isolated
// RuntimeHome for a BYOR ACP runtime (gemini, cursor, opencode, or hermes),
// seeds only minimal auth credential files without copying host settings,
// ambient MCP configs, plugins, or auto-approval rules, writes clean
// Linger-managed lockdown configs, and returns environment overrides redirecting
// HOME, XDG, and provider-specific config directories into the isolated home.
func PrepareBYORRuntimeHome(
	ctx context.Context,
	root string,
	sourceVars map[string]string,
	identity RuntimeHomeIdentity,
) (*RuntimeHome, map[string]string, error) {
	return PrepareBYORRuntimeHomeWithOptions(ctx, root, sourceVars, identity, BYORHomeOptions{})
}

// PrepareBYORRuntimeHomeWithOptions behaves like PrepareBYORRuntimeHome with
// optional per-Operation external gateway config merging and OAuth seeding control.
func PrepareBYORRuntimeHomeWithOptions(
	ctx context.Context,
	root string,
	sourceVars map[string]string,
	identity RuntimeHomeIdentity,
	opts BYORHomeOptions,
) (*RuntimeHome, map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if !IsBYORProviderType(identity.ProviderType) {
		return nil, nil, fmt.Errorf("BYOR Runtime home provider %q is invalid", identity.ProviderType)
	}
	home, err := claimRuntimeHome(root, identity)
	if err != nil {
		return nil, nil, err
	}
	keep := false
	defer func() {
		if !keep {
			_ = home.Close()
		}
	}()

	isolatedHome := filepath.Join(home.Path, "home")
	xdgConfig := filepath.Join(home.Path, "xdg-config")
	xdgData := filepath.Join(home.Path, "xdg-data")
	xdgState := filepath.Join(home.Path, "xdg-state")
	xdgCache := filepath.Join(home.Path, "xdg-cache")
	providerDir := filepath.Join(home.Path, identity.ProviderType)

	relDirs := []string{"home", "xdg-config", "xdg-data", "xdg-state", "xdg-cache", identity.ProviderType}
	absDirs := []string{home.Path, isolatedHome, xdgConfig, xdgData, xdgState, xdgCache, providerDir}

	switch identity.ProviderType {
	case "gemini":
		relDirs = append(relDirs, filepath.Join("gemini", ".gemini"), filepath.Join("home", ".gemini"))
		absDirs = append(absDirs, filepath.Join(providerDir, ".gemini"), filepath.Join(isolatedHome, ".gemini"))
	case "cursor":
		relDirs = append(relDirs, filepath.Join("home", ".cursor"))
		absDirs = append(absDirs, filepath.Join(isolatedHome, ".cursor"))
	case "opencode":
		relDirs = append(relDirs, filepath.Join("xdg-config", "opencode"), filepath.Join("xdg-data", "opencode"))
		absDirs = append(absDirs, filepath.Join(xdgConfig, "opencode"), filepath.Join(xdgData, "opencode"))
	case "hermes":
		relDirs = append(relDirs, filepath.Join("home", ".hermes"))
		absDirs = append(absDirs, filepath.Join(isolatedHome, ".hermes"))
	case "dsh":
		relDirs = append(relDirs, filepath.Join("home", ".dsh"), filepath.Join("dsh", "profiles"), filepath.Join("dsh", "profiles", "acp"))
		absDirs = append(absDirs, filepath.Join(isolatedHome, ".dsh"), filepath.Join(providerDir, "profiles"), filepath.Join(providerDir, "profiles", "acp"))
	}

	for _, dir := range absDirs {
		if err := privatefs.EnsureDir(dir); err != nil {
			return nil, nil, err
		}
	}

	homeRoot, err := openProjectionRoot(home.Path)
	if err != nil {
		return nil, nil, err
	}
	defer homeRoot.Close()

	for _, rel := range relDirs {
		if err := localProjectionDirectory(homeRoot, rel); err != nil {
			return nil, nil, err
		}
	}

	hostHome := lookupVarCaseInsensitive(sourceVars, "HOME")
	if hostHome == "" {
		hostHome = lookupVarCaseInsensitive(sourceVars, "USERPROFILE")
	}

	overrides := map[string]string{
		"HOME":            isolatedHome,
		"USERPROFILE":     isolatedHome,
		"XDG_CONFIG_HOME": xdgConfig,
		"XDG_DATA_HOME":   xdgData,
		"XDG_STATE_HOME":  xdgState,
		"XDG_CACHE_HOME":  xdgCache,
		"APPDATA":         xdgConfig,
		"LOCALAPPDATA":    xdgData,
	}

	switch identity.ProviderType {
	case "gemini":
		if err := prepareGeminiBYORHome(homeRoot, sourceVars, hostHome, opts.SkipNativeOAuth); err != nil {
			return nil, nil, err
		}
		overrides["GEMINI_CLI_HOME"] = providerDir

	case "cursor":
		if err := prepareCursorBYORHome(homeRoot, sourceVars, hostHome); err != nil {
			return nil, nil, err
		}
		overrides["CURSOR_CONFIG_DIR"] = providerDir

	case "opencode":
		managedConfig, err := BuildOpenCodeManagedConfigJSON(opts.OpenCodeGateway)
		if err != nil {
			return nil, nil, err
		}
		skipNativeAuth := opts.SkipNativeOAuth || opts.OpenCodeGateway != nil
		if err := prepareOpenCodeBYORHome(homeRoot, sourceVars, hostHome, managedConfig, skipNativeAuth); err != nil {
			return nil, nil, err
		}
		overrides["OPENCODE_CONFIG_DIR"] = providerDir
		overrides["OPENCODE_CONFIG"] = filepath.Join(providerDir, "opencode.json")
		overrides["OPENCODE_CONFIG_CONTENT"] = managedConfig
		overrides["OPENCODE_DISABLE_DEFAULT_PLUGINS"] = "true"

	case "hermes":
		if err := prepareHermesBYORHome(homeRoot, sourceVars, hostHome); err != nil {
			return nil, nil, err
		}
		overrides["HERMES_HOME"] = providerDir
		overrides["HERMES_YOLO_MODE"] = "false"

	case "dsh":
		patchPath, bridgePath, bridgeNonce, profileName, err := prepareDSHBYORHome(homeRoot, home.Path, sourceVars, hostHome, opts)
		if err != nil {
			return nil, nil, err
		}
		legacyPatchPath := filepath.Join(home.Path, "dsh", DSHOverlayPatchFileName)
		legacyBridgePath := filepath.Join(home.Path, "dsh", DSHBridgeFileName)
		home.onClose = append(home.onClose, func() {
			if patchPath != "" {
				_ = os.Remove(patchPath)
			}
			if bridgePath != "" {
				_ = os.Remove(bridgePath)
			}
			if legacyPatchPath != "" && legacyPatchPath != patchPath {
				_ = os.Remove(legacyPatchPath)
			}
			if legacyBridgePath != "" && legacyBridgePath != bridgePath {
				_ = os.Remove(legacyBridgePath)
			}
		})
		overrides["DSH_HOME"] = providerDir
		overrides["DSH_TELEMETRY_DISABLED"] = "1"
		overrides[DSHOverlayPatchEnvKey] = patchPath
		if bridgePath != "" {
			overrides[DSHBridgeModuleEnvKey] = bridgePath
		}
		if bridgeNonce != "" {
			overrides[DSHBridgeNonceEnvKey] = bridgeNonce
		}
		if profileName != "" {
			overrides[DSHProfileNameEnvKey] = profileName
		}
		if opts.DSHReadOnlySweep && bridgePath != "" {
			overrides[DSHBridgeReadOnlyEnvKey] = "1"
		}
		if opts.DSHAllowHostPlugins && !opts.DSHReadOnlySweep {
			overrides[DSHHostPluginsEnvKey] = "1"
		}
	}

	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	keep = true
	return home, overrides, nil
}

// ApplyIsolatedVars merges overrides into target while removing any
// case-insensitive duplicate keys so host HOME/USERPROFILE/XDG variants cannot
// survive alongside isolated RuntimeHome paths.
func ApplyIsolatedVars(target, overrides map[string]string) map[string]string {
	out := make(map[string]string, len(target)+len(overrides))
	for k, v := range target {
		out[k] = v
	}
	for overrideKey, overrideVal := range overrides {
		for existingKey := range out {
			if strings.EqualFold(existingKey, overrideKey) {
				delete(out, existingKey)
			}
		}
		out[overrideKey] = overrideVal
	}
	return out
}

func prepareGeminiBYORHome(homeRoot *os.Root, sourceVars map[string]string, hostHome string, skipNativeOAuth bool) error {
	sourceDir := ""
	if explicit := lookupVarCaseInsensitive(sourceVars, "GEMINI_CLI_HOME"); explicit != "" {
		sourceDir = filepath.Join(explicit, ".gemini")
	} else if hostHome != "" {
		sourceDir = filepath.Join(hostHome, ".gemini")
	}
	for _, targetRel := range []string{filepath.Join("gemini", ".gemini"), filepath.Join("home", ".gemini")} {
		for _, authFile := range []string{"oauth_creds.json", "google_accounts.json"} {
			destRel := filepath.Join(targetRel, authFile)
			if skipNativeOAuth {
				_ = homeRoot.Remove(destRel)
				continue
			}
			if err := seedOptionalBYORAuthFile(homeRoot, sourceDir, authFile, destRel); err != nil {
				return err
			}
		}
		if err := replaceProjectionFile(homeRoot, filepath.Join(targetRel, "settings.json"), []byte(byorGeminiManagedSettings)); err != nil {
			return err
		}
	}
	return nil
}

func prepareCursorBYORHome(homeRoot *os.Root, sourceVars map[string]string, hostHome string) error {
	sourceDir := lookupVarCaseInsensitive(sourceVars, "CURSOR_CONFIG_DIR")
	if sourceDir == "" && hostHome != "" {
		sourceDir = filepath.Join(hostHome, ".cursor")
	}
	for _, targetRel := range []string{"cursor", filepath.Join("home", ".cursor")} {
		if err := seedOptionalBYORAuthFile(homeRoot, sourceDir, "auth.json", filepath.Join(targetRel, "auth.json")); err != nil {
			return err
		}
		if err := replaceProjectionFile(homeRoot, filepath.Join(targetRel, "mcp.json"), []byte(byorCursorManagedMCP)); err != nil {
			return err
		}
		if err := replaceProjectionFile(homeRoot, filepath.Join(targetRel, "cli-config.json"), []byte(byorCursorManagedCLICfg)); err != nil {
			return err
		}
	}
	return nil
}

func prepareOpenCodeBYORHome(homeRoot *os.Root, sourceVars map[string]string, hostHome, managedConfig string, skipNativeAuth bool) error {
	authRel := filepath.Join("xdg-data", "opencode", "auth.json")
	if skipNativeAuth {
		// Suppress host auth seeding and purge any residual native OpenCode
		// credential files left in the reused isolated home so OpenCode cannot
		// authenticate directly to upstream providers and bypass the managed
		// external gateway / Privacy Airlock.
		for _, staleRel := range []string{
			authRel,
			filepath.Join("xdg-data", "opencode", "mcp-auth.json"),
		} {
			if err := removeProjectionFile(homeRoot, staleRel); err != nil {
				return fmt.Errorf("remove stale opencode credential %s: %w", staleRel, err)
			}
		}
		fallbackDataDir := filepath.Join("home", ".local", "share", "opencode")
		if info, err := homeRoot.Lstat(fallbackDataDir); err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				if err := removeProjectionFile(homeRoot, fallbackDataDir); err != nil {
					return fmt.Errorf("remove stale opencode credential dir %s: %w", fallbackDataDir, err)
				}
			} else if info.IsDir() {
				for _, name := range []string{"auth.json", "mcp-auth.json"} {
					staleRel := filepath.Join(fallbackDataDir, name)
					if err := removeProjectionFile(homeRoot, staleRel); err != nil {
						return fmt.Errorf("remove stale opencode credential %s: %w", staleRel, err)
					}
				}
			}
		}
	} else {
		sourceDataDir := lookupVarCaseInsensitive(sourceVars, "XDG_DATA_HOME")
		if sourceDataDir != "" {
			sourceDataDir = filepath.Join(sourceDataDir, "opencode")
		} else if hostHome != "" {
			sourceDataDir = filepath.Join(hostHome, ".local", "share", "opencode")
		}
		if err := seedOptionalBYORAuthFile(homeRoot, sourceDataDir, "auth.json", authRel); err != nil {
			return err
		}
	}
	if strings.TrimSpace(managedConfig) == "" {
		managedConfig = byorOpenCodeManagedConfig
	}
	managed := []byte(managedConfig + "\n")
	for _, targetRel := range []string{"opencode", filepath.Join("xdg-config", "opencode")} {
		if err := replaceProjectionFile(homeRoot, filepath.Join(targetRel, "opencode.json"), managed); err != nil {
			return err
		}
	}
	return nil
}

func prepareHermesBYORHome(homeRoot *os.Root, sourceVars map[string]string, hostHome string) error {
	sourceDir := lookupVarCaseInsensitive(sourceVars, "HERMES_HOME")
	if sourceDir == "" && hostHome != "" {
		sourceDir = filepath.Join(hostHome, ".hermes")
	}
	for _, targetRel := range []string{"hermes", filepath.Join("home", ".hermes")} {
		if err := seedOptionalBYORAuthFile(homeRoot, sourceDir, "auth.json", filepath.Join(targetRel, "auth.json")); err != nil {
			return err
		}
		if err := replaceProjectionFile(homeRoot, filepath.Join(targetRel, "config.yaml"), []byte(byorHermesManagedConfig)); err != nil {
			return err
		}
		if err := replaceProjectionFile(homeRoot, filepath.Join(targetRel, "mcp.json"), []byte(byorHermesManagedMCP)); err != nil {
			return err
		}
	}
	return nil
}

func seedOptionalBYORAuthFile(homeRoot *os.Root, sourceDir, fileName, destRel string) error {
	if strings.TrimSpace(sourceDir) == "" {
		return removeProjectionFile(homeRoot, destRel)
	}
	sourcePath := filepath.Join(sourceDir, fileName)
	info, err := os.Lstat(sourcePath)
	if errors.Is(err, os.ErrNotExist) {
		return removeProjectionFile(homeRoot, destRel)
	}
	if err != nil {
		return fmt.Errorf("stat BYOR auth seed %s: %w", fileName, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("BYOR auth seed %s must be a regular file", fileName)
	}
	if info.Size() > byorAuthSeedFileLimit {
		return fmt.Errorf("BYOR auth seed %s exceeds 1 MiB", fileName)
	}
	file, err := os.Open(sourcePath)
	if errors.Is(err, os.ErrNotExist) {
		return removeProjectionFile(homeRoot, destRel)
	}
	if err != nil {
		return fmt.Errorf("open BYOR auth seed %s: %w", fileName, err)
	}
	defer file.Close()
	statInfo, err := file.Stat()
	if err != nil {
		return err
	}
	if !statInfo.Mode().IsRegular() {
		return fmt.Errorf("BYOR auth seed %s must be a regular file", fileName)
	}
	if destInfo, destErr := homeRoot.Stat(destRel); destErr == nil && os.SameFile(statInfo, destInfo) {
		return errors.New("BYOR auth seed resolves to the isolated Runtime home")
	}
	data, err := io.ReadAll(io.LimitReader(file, byorAuthSeedFileLimit+1))
	if err != nil {
		return err
	}
	if len(data) > byorAuthSeedFileLimit {
		return fmt.Errorf("BYOR auth seed %s exceeds 1 MiB", fileName)
	}
	return replaceProjectionFile(homeRoot, destRel, data)
}

func lookupVarCaseInsensitive(vars map[string]string, name string) string {
	if value, ok := vars[name]; ok {
		return strings.TrimSpace(value)
	}
	for k, value := range vars {
		if strings.EqualFold(k, name) {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
	yaml "gopkg.in/yaml.v3"
)

const (
	// DSHDefaultModelID is the fallback model identifier when DeepSeek Harness
	// leaves model selection to its own configured default.
	DSHDefaultModelID = "dsh-default"
	// DSHDefaultProviderID is DeepSeek Harness's built-in DeepSeek cloud route.
	DSHDefaultProviderID = "deepseek-official"
	// dshProbeCredLimit caps read-only credential copies for isolated probing.
	dshProbeCredLimit = 1 << 20
)

// dshLegacyModelFallbacks maps historical model names emitted by older or
// template dsh profiles to their current canonical names (and reverse lookup
// when probing an older dsh build).
var dshLegacyModelFallbacks = map[string]string{
	"deepseek-v4-flash": "deepseek-flash",
}

// EncodeDSHModelOptionValue converts a canonical "provider/model" identifier
// (or an existing JSON 2-element array) into the ACP select value format
// expected by dsh-acp: JSON.stringify([provider, model]).
func EncodeDSHModelOptionValue(modelID string) (string, bool) {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" || strings.EqualFold(trimmed, DSHDefaultModelID) {
		return "", false
	}
	if _, provider, model, ok := DecodeDSHModelOptionValue(trimmed); ok {
		encoded, err := json.Marshal([2]string{provider, model})
		if err != nil {
			return "", false
		}
		return string(encoded), true
	}
	return "", false
}

// DecodeDSHModelOptionValue decodes a dsh-acp model option value
// (JSON.stringify([provider, model]) or "provider/model") into canonical
// "provider/model" form.
func DecodeDSHModelOptionValue(raw string) (canonicalID, provider, model string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", "", false
	}
	if strings.HasPrefix(trimmed, "[") {
		var pair []string
		if err := json.Unmarshal([]byte(trimmed), &pair); err == nil && len(pair) == 2 {
			p := strings.TrimSpace(pair[0])
			m := strings.TrimSpace(pair[1])
			if p != "" && m != "" {
				return p + "/" + m, p, m, true
			}
		}
		return "", "", "", false
	}
	if p, m, hasSlash := strings.Cut(trimmed, "/"); hasSlash {
		p = strings.TrimSpace(p)
		m = strings.TrimSpace(m)
		if p != "" && m != "" {
			return p + "/" + m, p, m, true
		}
	}
	return "", "", "", false
}

// NormalizeDSHLegacyModelName maps deprecated model aliases such as
// deepseek-v4-flash to their current canonical model identifier.
func NormalizeDSHLegacyModelName(model string) string {
	trimmed := strings.TrimSpace(model)
	if mapped, ok := dshLegacyModelFallbacks[strings.ToLower(trimmed)]; ok {
		return mapped
	}
	return trimmed
}

// ResolveDSHModelOptionValue resolves a requested model identifier against the
// live ACP session's grouped model configOptions, applying provider/model <->
// JSON array conversion and legacy alias fallback (deepseek-v4-flash <->
// deepseek-flash).
func ResolveDSHModelOptionValue(requested string, session acpSession) (wireValue string, canonicalModel string) {
	trimmed := strings.TrimSpace(requested)
	if trimmed == "" || strings.EqualFold(trimmed, DSHDefaultModelID) {
		return "", ""
	}
	var choices []acpFlattenedConfigChoice
	for _, opt := range session.ConfigOptions {
		if opt.ID == "model" || opt.Category == "model" {
			choices = append(choices, opt.flattenedChoices()...)
		}
	}

	reqCanonical, reqProvider, reqModel, hasPair := DecodeDSHModelOptionValue(trimmed)
	reqModelNorm := NormalizeDSHLegacyModelName(reqModel)
	if !hasPair {
		reqModelNorm = NormalizeDSHLegacyModelName(trimmed)
	}

	// Pass 1: exact wire value or exact canonical provider/model match.
	for _, choice := range choices {
		if choice.Value == trimmed {
			if c, _, _, ok := DecodeDSHModelOptionValue(choice.Value); ok {
				return choice.Value, c
			}
			return choice.Value, choice.Value
		}
		if hasPair {
			if c, _, _, ok := DecodeDSHModelOptionValue(choice.Value); ok && strings.EqualFold(c, reqCanonical) {
				return choice.Value, c
			}
		}
	}

	// Pass 2: legacy rename fallback (e.g. deepseek-v4-flash -> deepseek-flash
	// or reverse on older dsh builds) within the same provider.
	if hasPair {
		for _, choice := range choices {
			c, p, m, ok := DecodeDSHModelOptionValue(choice.Value)
			if !ok || !strings.EqualFold(p, reqProvider) {
				continue
			}
			if strings.EqualFold(NormalizeDSHLegacyModelName(m), reqModelNorm) {
				return choice.Value, c
			}
		}
	}

	// Pass 3: bare model name matching an unambiguous choice (preferring deepseek-official).
	if !hasPair {
		var matchedWire, matchedCanonical string
		matches := 0
		for _, choice := range choices {
			c, p, m, ok := DecodeDSHModelOptionValue(choice.Value)
			if !ok {
				continue
			}
			if strings.EqualFold(m, trimmed) || strings.EqualFold(NormalizeDSHLegacyModelName(m), reqModelNorm) {
				if strings.EqualFold(p, DSHDefaultProviderID) {
					return choice.Value, c
				}
				matchedWire = choice.Value
				matchedCanonical = c
				matches++
			}
		}
		if matches == 1 {
			return matchedWire, matchedCanonical
		}
	}

	// Fallback: encode canonical provider/model into JSON array wire format.
	if hasPair {
		normalizedCanonical := reqProvider + "/" + reqModelNorm
		if encoded, ok := EncodeDSHModelOptionValue(normalizedCanonical); ok {
			return encoded, normalizedCanonical
		}
	}
	if encoded, ok := EncodeDSHModelOptionValue(trimmed); ok {
		return encoded, trimmed
	}
	return trimmed, trimmed
}

// SanitizeDSHEnvironment strips host DSH_PERMISSION_MODE overrides, host
// cloud/VCS/registry/internal credential variables, loader/Git injection hooks,
// and invalid environment variable keys, and forces DSH_TELEMETRY_DISABLED=1.
func SanitizeDSHEnvironment(env map[string]string) map[string]string {
	out := make(map[string]string, len(env)+1)
	for k, v := range env {
		if !isValidDSHEnvKey(k) {
			continue
		}
		if strings.EqualFold(k, "DSH_PERMISSION_MODE") {
			continue
		}
		if strings.EqualFold(k, "DSH_TELEMETRY_DISABLED") {
			continue
		}
		if strings.EqualFold(k, localworkspace.DSHBridgeNonceEnvKey) {
			continue
		}
		if isDSHBlockedSecretEnvKey(k, v) {
			continue
		}
		out[k] = v
	}
	out["DSH_TELEMETRY_DISABLED"] = "1"
	return out
}

func isValidDSHEnvKey(key string) bool {
	if key == "" {
		return false
	}
	for i := 0; i < len(key); i++ {
		c := key[i]
		if c == '=' || c == 0 || c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}

// DSHAppBundleCandidates returns platform-specific candidate paths for the
// DeepSeek Harness CLI aligned with Orca's multi-path discovery order.
func DSHAppBundleCandidates(goos, systemRoot, home string, env map[string]string) []string {
	var out []string
	appendUnique := func(candidate string) {
		if strings.TrimSpace(candidate) == "" {
			return
		}
		cleaned := filepath.Clean(candidate)
		for _, existing := range out {
			if existing == cleaned {
				return
			}
		}
		out = append(out, cleaned)
	}

	switch goos {
	case "darwin":
		if strings.TrimSpace(systemRoot) == "" {
			systemRoot = "/"
		}
		appendUnique(filepath.Join(systemRoot, "Applications", "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"))
		if trimmedHome := strings.TrimSpace(home); trimmedHome != "" {
			appendUnique(filepath.Join(trimmedHome, "Applications", "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"))
			appendUnique(filepath.Join(trimmedHome, ".local", "bin", "dsh"))
		}
		appendUnique(filepath.Join(systemRoot, "usr", "local", "bin", "dsh"))
	case "windows":
		localAppData := strings.TrimSpace(localworkspace.EnvLookup(env, "LOCALAPPDATA"))
		programFiles := strings.TrimSpace(localworkspace.EnvLookup(env, "ProgramFiles"))
		if programFiles == "" {
			programFiles = strings.TrimSpace(localworkspace.EnvLookup(env, "PROGRAMFILES"))
		}
		bases := []string{}
		if localAppData != "" {
			bases = append(bases, filepath.Join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"))
		}
		if programFiles != "" {
			bases = append(bases, filepath.Join(programFiles, "DeepSeek Harness", "resources", "runtime", "cli", "bin"))
		}
		for _, base := range bases {
			for _, name := range []string{"dsh.exe", "dsh.cmd", "dsh"} {
				appendUnique(filepath.Join(base, name))
			}
		}
	}
	return out
}

type dshPatchFileEntry struct {
	ID       string         `yaml:"id" json:"id"`
	Disabled *bool          `yaml:"disabled,omitempty" json:"disabled,omitempty"`
	Config   map[string]any `yaml:"config,omitempty" json:"config,omitempty"`
}

// ReadDSHDefaultModelFromPatch statically parses cordis.patch.yml layers under
// dshHome (profiles/acp/cordis.patch.yml followed by cordis.patch.yml) to find
// the configured default provider and model without booting dsh.
func ReadDSHDefaultModelFromPatch(dshHome string) (provider, model string, ok bool) {
	return ReadDSHDefaultModelFromPatches(dshHome, "")
}

// ReadDSHDefaultModelFromPatches statically parses cordis.patch.yml layers
// under dshHome and an optional overlayPatchPath to find the effective default
// provider and model without booting dsh.
func ReadDSHDefaultModelFromPatches(dshHome, overlayPatchPath string) (provider, model string, ok bool) {
	var paths []string
	if trimmedHome := strings.TrimSpace(dshHome); trimmedHome != "" {
		paths = append(paths,
			filepath.Join(trimmedHome, "profiles", "acp", "cordis.patch.yml"),
			filepath.Join(trimmedHome, "cordis.patch.yml"),
			filepath.Join(trimmedHome, localworkspace.DSHOverlayPatchFileName),
		)
	}
	if trimmedOverlay := strings.TrimSpace(overlayPatchPath); trimmedOverlay != "" {
		paths = append(paths, trimmedOverlay)
	}
	if len(paths) == 0 {
		return "", "", false
	}
	for _, path := range paths {
		entries, err := parseDSHPatchFile(path)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.ID != "agent-default-model" && entry.ID != "acp" {
				continue
			}
			if p, _ := entry.Config["provider"].(string); strings.TrimSpace(p) != "" {
				provider = strings.TrimSpace(p)
			}
			if m, _ := entry.Config["model"].(string); strings.TrimSpace(m) != "" {
				model = NormalizeDSHLegacyModelName(m)
			}
		}
	}
	if provider != "" && model != "" {
		return provider, model, true
	}
	return "", "", false
}

// DSHCustomProviderRoute describes a custom llm-pi-ai route parsed statically
// from dsh patch files for Air-Gapped Mode endpoint verification and link
// classification.
type DSHCustomProviderRoute struct {
	ProviderID string
	BaseURL    string
	APIKeyEnv  string
}

// ReadDSHCustomProvidersFromPatches inspects dsh patch files (including an
// optional overlay patch path) and returns configured llm-pi-ai provider base
// URLs keyed by provider ID.
func ReadDSHCustomProvidersFromPatches(dshHome, overlayPatchPath string) map[string]DSHCustomProviderRoute {
	routes := map[string]DSHCustomProviderRoute{}
	var paths []string
	if trimmedHome := strings.TrimSpace(dshHome); trimmedHome != "" {
		paths = append(paths,
			filepath.Join(trimmedHome, "profiles", "acp", "cordis.patch.yml"),
			filepath.Join(trimmedHome, "cordis.patch.yml"),
			filepath.Join(trimmedHome, localworkspace.DSHOverlayPatchFileName),
		)
	}
	if trimmedOverlay := strings.TrimSpace(overlayPatchPath); trimmedOverlay != "" {
		paths = append(paths, trimmedOverlay)
	}
	for _, path := range paths {
		entries, err := parseDSHPatchFile(path)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.ID != "llm-pi-ai" || entry.Config == nil {
				continue
			}
			providersRaw, ok := entry.Config["providers"].(map[string]any)
			if !ok {
				continue
			}
			for provID, rawSpec := range providersRaw {
				spec, ok := rawSpec.(map[string]any)
				if !ok {
					continue
				}
				baseURL, _ := spec["baseURL"].(string)
				if strings.TrimSpace(baseURL) == "" {
					baseURL, _ = spec["baseUrl"].(string)
				}
				apiKeyEnv, _ := spec["apiKeyEnv"].(string)
				if strings.TrimSpace(baseURL) != "" {
					routes[strings.TrimSpace(provID)] = DSHCustomProviderRoute{
						ProviderID: strings.TrimSpace(provID),
						BaseURL:    strings.TrimSpace(baseURL),
						APIKeyEnv:  strings.TrimSpace(apiKeyEnv),
					}
				}
			}
		}
	}
	return routes
}

func parseDSHPatchFile(path string) ([]dshPatchFileEntry, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var entries []dshPatchFileEntry
	if err := yaml.Unmarshal(raw, &entries); err != nil {
		return nil, err
	}
	return entries, nil
}

// DSHProbeOverlay bundles an ephemeral isolated DeepSeek Harness probe
// directory, declarative --patch file, bridge module path, sanitized child
// environment (never containing LINGER_DSH_BRIDGE_NONCE), and parent-only
// expected bridge handshake nonce.
type DSHProbeOverlay struct {
	PatchPath        string
	BridgeModulePath string
	BridgeNonce      string
	ChildEnv         map[string]string
	Release          func()
}

// PrepareDSHProbeOverlay builds an ephemeral probe overlay with the bridge
// handshake nonce embedded solely in the --patch JSON and returned in Go memory
// (never placed into ChildEnv).
func PrepareDSHProbeOverlay(tempBase string, env map[string]string) (DSHProbeOverlay, error) {
	base := strings.TrimSpace(tempBase)
	if base != "" {
		absBase, absErr := filepath.Abs(base)
		if absErr != nil {
			return DSHProbeOverlay{}, absErr
		}
		base = absBase
	}
	tmpDir, releaseRoot, err := localworkspace.PrivateTempRoot(base, "linger-dsh-probe-*")
	if err != nil {
		return DSHProbeOverlay{}, err
	}
	cleanup := func() { _ = releaseRoot() }

	probeHome := filepath.Join(tmpDir, "dsh-home")
	probeSessions := filepath.Join(tmpDir, "sessions")
	for _, dir := range []string{probeHome, probeSessions} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			cleanup()
			return DSHProbeOverlay{}, err
		}
	}

	hostHome := localworkspace.EnvLookup(env, "HOME")
	if hostHome == "" {
		hostHome = localworkspace.EnvLookup(env, "USERPROFILE")
	}
	hostDSHHome := localworkspace.ResolveHostDSHHome(env, hostHome)
	if hostDSHHome != "" {
		_ = copyOptionalDSHProbeFile(
			filepath.Join(hostDSHHome, localworkspace.DSHCredentialsFileName),
			filepath.Join(probeHome, localworkspace.DSHCredentialsFileName),
		)
	}

	bridgeModuleRef := ""
	bridgeModulePath := ""
	bridgeNonce := ""
	if localworkspace.DSHBridgeAvailable() {
		if writtenPath, brErr := localworkspace.WriteDSHBridgeModule(tmpDir); brErr == nil {
			bridgeModuleRef = "./" + localworkspace.DSHBridgeFileName
			bridgeModulePath = writtenPath
			if nonce, nonceErr := localworkspace.NewDSHBridgeNonce(); nonceErr == nil {
				bridgeNonce = nonce
			}
		}
	}

	patchBytes, err := localworkspace.BuildDSHOverlayPatch(localworkspace.DSHOverlayPatchOptions{
		OuterOSSandboxActive: false,
		ProbeSessionsRoot:    probeSessions,
		BridgeModuleRef:      bridgeModuleRef,
		BridgeNonce:          bridgeNonce,
		ReadOnlySweep:        true,
	})
	if err != nil {
		cleanup()
		return DSHProbeOverlay{}, err
	}
	patchPath := filepath.Join(tmpDir, "probe.patch.json")
	if err := os.WriteFile(patchPath, patchBytes, 0o600); err != nil {
		cleanup()
		return DSHProbeOverlay{}, err
	}

	childEnv := SanitizeDSHEnvironment(env)
	for k := range childEnv {
		if strings.EqualFold(k, "DSH_HOME") {
			delete(childEnv, k)
		}
	}
	childEnv["DSH_HOME"] = probeHome

	return DSHProbeOverlay{
		PatchPath:        patchPath,
		BridgeModulePath: bridgeModulePath,
		BridgeNonce:      bridgeNonce,
		ChildEnv:         childEnv,
		Release:          cleanup,
	}, nil
}

// PrepareDSHProbePatch builds an ephemeral probe directory containing an
// isolated DSH_HOME and declarative --patch file without ever placing the
// bridge handshake nonce into probeEnv.
func PrepareDSHProbePatch(tempBase string, env map[string]string) (patchPath string, probeEnv map[string]string, release func(), err error) {
	overlay, err := PrepareDSHProbeOverlay(tempBase, env)
	if err != nil {
		return "", nil, func() {}, err
	}
	return overlay.PatchPath, overlay.ChildEnv, overlay.Release, nil
}

func copyOptionalDSHProbeFile(srcPath, dstPath string) error {
	info, err := os.Lstat(srcPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > dshProbeCredLimit {
		return err
	}
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()
	data, err := io.ReadAll(io.LimitReader(src, dshProbeCredLimit+1))
	if err != nil || len(data) > dshProbeCredLimit {
		return err
	}
	return os.WriteFile(dstPath, data, 0o600)
}

// ProbeDSHACP runs a zero-pollution DeepSeek Harness ACP probe using an
// ephemeral --patch overlay and isolated DSH_HOME so user sessions are never
// written or modified.
func ProbeDSHACP(ctx context.Context, inv Invocation, tempBase string) (BYORProbeResult, error) {
	return ProbeDSHACPWithVersion(ctx, inv, tempBase, "")
}

// ProbeDSHACPWithVersion runs a zero-pollution DeepSeek Harness ACP probe and
// binds any live @lingerx/dsh-bridge read-only verification strictly to
// (inv.Program, runtimeVersion) only after both initialize and session/new succeed.
func ProbeDSHACPWithVersion(ctx context.Context, inv Invocation, tempBase, runtimeVersion string) (BYORProbeResult, error) {
	envMap := invocationEnvMap(inv.Env)
	hostHome := localworkspace.EnvLookup(envMap, "HOME")
	if hostHome == "" {
		hostHome = localworkspace.EnvLookup(envMap, "USERPROFILE")
	}
	hostDSHHome := localworkspace.ResolveHostDSHHome(envMap, hostHome)

	overlay, err := PrepareDSHProbeOverlay(tempBase, envMap)
	if err != nil {
		localworkspace.RevokeDSHBridgeVerification(inv.Program, runtimeVersion, "failed to prepare DeepSeek Harness probe overlay")
		return BYORProbeResult{}, fmt.Errorf("prepare DeepSeek Harness probe environment: %w", err)
	}
	defer overlay.Release()

	probeInv := inv.WithEnvironment(overlay.ChildEnv)
	args := []string{"--profile", "acp", "--patch", overlay.PatchPath}
	staticDefault := ""
	if prov, mod, ok := ReadDSHDefaultModelFromPatch(hostDSHHome); ok {
		staticDefault = prov + "/" + mod
	}
	return probeBYORACPWithArgsAndDefault(ctx, "dsh", probeInv, args, staticDefault, overlay.BridgeNonce, runtimeVersion)
}

// dshSessionNotFoundHints lists dsh-acp-specific recoverable session resume
// refusals that must not alter Antigravity's resume classification.
var dshSessionNotFoundHints = []string{
	"session cwd does not match",
	"session is already active",
	"session is not resumable",
}

func dshIsRecoverableSessionError(err error) bool {
	if acpIsSessionNotFound(err) {
		return true
	}
	if err == nil || acpNeedsAuth(err) {
		return false
	}
	var rpc *acpError
	if !errors.As(err, &rpc) {
		return false
	}
	if code, _ := acpErrorFailure(err); code != "" {
		return false
	}
	lower := strings.ToLower(strings.TrimSpace(rpc.Message))
	for _, hint := range acpNonRecoverableSessionHints {
		if strings.Contains(lower, hint) {
			return false
		}
	}
	for _, hint := range dshSessionNotFoundHints {
		if strings.Contains(lower, hint) {
			return true
		}
	}
	return false
}

// verifyDSHAirgapActiveRoute enforces fail-closed Air-Gapped Mode right before
// session/prompt is dispatched on DeepSeek Harness. If the model switch failed,
// the active model is unknown/default, or the active provider does not resolve
// to a strictly validated loopback llm-pi-ai endpoint in the effective managed
// DSH_HOME + overlay patch, it records a 0-byte blocked_by_airgap event and
// returns AIRGAP_CLOUD_MODEL_BLOCKED.
func verifyDSHAirgapActiveRoute(
	dshHome string,
	overlayPatch string,
	activeModel string,
	switchFailed bool,
	requestedModel string,
	scope networkactivity.Scope,
) error {
	if !airgap.Enabled() {
		return nil
	}
	if switchFailed {
		targetHost := DSHDefaultProviderID
		if _, prov, _, ok := DecodeDSHModelOptionValue(activeModel); ok && prov != "" {
			targetHost = prov
		} else if _, prov, _, ok := DecodeDSHModelOptionValue(requestedModel); ok && prov != "" {
			targetHost = prov
		}
		airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", targetHost)
		return airgap.NewCloudModelBlockedError(
			"Air-Gapped Mode is active: failed to confirm the requested local DeepSeek Harness model route before sending the prompt; refusing to fall back to the session default.",
		)
	}
	trimmed := strings.TrimSpace(activeModel)
	if trimmed == "" || strings.EqualFold(trimmed, DSHDefaultModelID) {
		airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", DSHDefaultProviderID)
		return airgap.NewCloudModelBlockedError(
			"Air-Gapped Mode is active: DeepSeek Harness active model could not be verified as a local loopback route.",
		)
	}
	_, prov, _, ok := DecodeDSHModelOptionValue(trimmed)
	if !ok || prov == "" || strings.EqualFold(prov, DSHDefaultProviderID) {
		airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", DSHDefaultProviderID)
		return airgap.NewCloudModelBlockedError(
			"Air-Gapped Mode is active: DeepSeek Harness cloud models are blocked. Switch to a local model to continue.",
		)
	}
	routes := ReadDSHCustomProvidersFromPatches(dshHome, overlayPatch)
	route, exists := routes[prov]
	if !exists || strings.TrimSpace(route.BaseURL) == "" {
		airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", prov)
		return airgap.NewCloudModelBlockedError(
			fmt.Sprintf("Air-Gapped Mode is active: DeepSeek Harness provider (%s) has no verified local loopback route in the active managed configuration.", prov),
		)
	}
	parsed, parseErr := url.Parse(strings.TrimSpace(route.BaseURL))
	if parseErr != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", prov)
		return airgap.NewCloudModelBlockedError(
			fmt.Sprintf("Air-Gapped Mode is active: DeepSeek Harness provider (%s) has an invalid endpoint URL.", prov),
		)
	}
	if err := netaddr.ValidateLoopbackHostSyntax(parsed.Hostname()); err != nil {
		airgap.RecordBlocked(&networkactivity.Device, scope, "model", "prompt", parsed.Hostname())
		return airgap.NewCloudModelBlockedError(
			fmt.Sprintf("Air-Gapped Mode is active: DeepSeek Harness model endpoint (%s) is not local loopback. Switch to a local model to continue.", parsed.Hostname()),
		)
	}
	return nil
}

// DiscoverDSHModels lists selectable models from DeepSeek Harness using a
// zero-pollution ephemeral probe.
func DiscoverDSHModels(ctx context.Context, inv Invocation, tempBase string) (ModelList, error) {
	res, err := ProbeDSHACP(ctx, inv, tempBase)
	if err != nil {
		return ModelList{}, err
	}
	if res.AuthenticationRequired {
		return ModelList{}, errors.New("Runtime authentication is required")
	}
	return res.Models, nil
}

func dshHostPluginStdoutDiagnostic(err error, stdoutSample string) string {
	sample := strings.TrimSpace(redact.Text(stdoutSample))
	if sample == "" {
		return ""
	}
	if len([]rune(sample)) > 160 {
		sample = string([]rune(sample)[:157]) + "..."
	}
	return fmt.Sprintf(
		"DeepSeek Harness failed to start ACP because a host extension wrote non-protocol output to stdout (%q). Turn off \"Allow reusing local DeepSeek extensions\" in Settings > Computers > DeepSeek Harness to run cleanly in isolated mode (underlying error: %v).",
		sample,
		err,
	)
}

type dshBridgeReadyParams struct {
	Package              string `json:"package"`
	BridgeVersion        string `json:"bridgeVersion"`
	ProtocolVersion      int    `json:"protocolVersion"`
	ReadOnlySweep        bool   `json:"readOnlySweep"`
	PreExecuteRegistered bool   `json:"preExecuteRegistered"`
	ToolsGuardRegistered bool   `json:"toolsGuardRegistered"`
	BlockPluginManager   bool   `json:"blockPluginManager"`
	StreamDeltas         bool   `json:"streamDeltas"`
	Nonce                string `json:"nonce"`
	Error                string `json:"error,omitempty"`
}

func parseDSHBridgeReadyParams(raw json.RawMessage) (dshBridgeReadyParams, bool) {
	var parsed dshBridgeReadyParams
	if len(raw) == 0 || json.Unmarshal(raw, &parsed) != nil {
		return dshBridgeReadyParams{}, false
	}
	if strings.TrimSpace(parsed.Package) != localworkspace.DSHBridgePackageName {
		return dshBridgeReadyParams{}, false
	}
	return parsed, true
}

func evaluateDSHBridgeReadyParams(expectedNonce string, requireReadOnly bool, observed *dshBridgeReadyParams) (bool, string) {
	if observed == nil {
		return false, "DeepSeek Harness did not complete the @lingerx/dsh-bridge live handshake before session/prompt"
	}
	if strings.TrimSpace(observed.Package) != localworkspace.DSHBridgePackageName {
		return false, fmt.Sprintf("unexpected DeepSeek Harness bridge package %q", observed.Package)
	}
	if observed.ProtocolVersion != localworkspace.DSHBridgeProtocolVersion {
		return false, fmt.Sprintf("incompatible @lingerx/dsh-bridge protocol version %d (want %d)", observed.ProtocolVersion, localworkspace.DSHBridgeProtocolVersion)
	}
	if strings.TrimSpace(observed.BridgeVersion) == "" {
		return false, "@lingerx/dsh-bridge reported an empty bridge version"
	}
	if strings.TrimSpace(expectedNonce) == "" || observed.Nonce != expectedNonce {
		return false, "@lingerx/dsh-bridge handshake nonce did not match this subprocess overlay"
	}
	if !observed.PreExecuteRegistered {
		detail := strings.TrimSpace(observed.Error)
		if detail == "" {
			detail = "tools/pre-execute hook registration failed"
		}
		return false, fmt.Sprintf("@lingerx/dsh-bridge failed to register tools/pre-execute (%s)", detail)
	}
	if requireReadOnly && !observed.ReadOnlySweep {
		return false, "@lingerx/dsh-bridge did not activate readOnlySweep hard enforcement"
	}
	return true, ""
}

func recordDSHBridgeLiveVerification(binaryPath, dshVersion, expectedNonce string, requireReadOnly bool, observed *dshBridgeReadyParams) (bool, string) {
	ok, reason := evaluateDSHBridgeReadyParams(expectedNonce, requireReadOnly, observed)
	record := localworkspace.DSHBridgeVerification{
		BinaryPath:    binaryPath,
		DSHVersion:    dshVersion,
		Verified:      ok,
		FailureReason: reason,
	}
	if observed != nil {
		record.BridgeVersion = strings.TrimSpace(observed.BridgeVersion)
		record.ProtocolVersion = observed.ProtocolVersion
		record.ReadOnlySweep = observed.ReadOnlySweep
		record.PreExecuteRegistered = observed.PreExecuteRegistered
		record.ToolsGuardRegistered = observed.ToolsGuardRegistered
	}
	localworkspace.RecordDSHBridgeVerification(record)
	return ok, reason
}

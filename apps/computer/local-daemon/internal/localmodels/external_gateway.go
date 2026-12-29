package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// ExternalGatewayProviderMagpie is the isolated Pi/OpenCode provider ID for
	// a local Magpie gateway. It intentionally avoids a leading "magpie/" prefix
	// so legacy Windows upgrade guards and MagpieCockpit telemetry UI never collide.
	ExternalGatewayProviderMagpie = "extgw-magpie"
	// ExternalGatewayCodexProviderMagpie is the isolated Codex model_provider key.
	ExternalGatewayCodexProviderMagpie = "extgw_magpie"
	// ExternalGatewayStateFileName persists the orthogonal gateway overlay state
	// beside model-source.json without altering ModelSourceMode or byok.json.
	ExternalGatewayStateFileName = "local-gateway.json"
	// ExternalGatewaySchema versions local-gateway.json.
	ExternalGatewaySchema = "linger.local-gateway/v1"

	// ExternalGatewayDefaultPort is Magpie's default loopback gateway port.
	ExternalGatewayDefaultPort = 3425
	// ExternalGatewayMinPort and ExternalGatewayMaxPort bound valid TCP ports.
	ExternalGatewayMinPort = 1
	ExternalGatewayMaxPort = 65535

	// ExternalGatewayProbeTimeout caps every loopback probe against Magpie.
	ExternalGatewayProbeTimeout = 1500 * time.Millisecond
	// ExternalGatewayMaxSettingsBytes bounds read-only reads of Magpie settings.json.
	ExternalGatewayMaxSettingsBytes = 256 << 10
	// ExternalGatewayMaxHelloBytes bounds GET /api/hello response reads.
	ExternalGatewayMaxHelloBytes = 16 << 10
	// ExternalGatewayMaxModelsBytes bounds GET /v1/models response reads.
	ExternalGatewayMaxModelsBytes = 2 << 20
	// ExternalGatewayMaxListedModels caps validated chat model entries (aligned with byok_probe.go).
	ExternalGatewayMaxListedModels = 1000
	// ExternalGatewayMaxVersionBytes caps sanitized GET /api/hello version strings.
	ExternalGatewayMaxVersionBytes = 64
	// ExternalGatewayMaxModelIDLen caps validated upstream model IDs.
	ExternalGatewayMaxModelIDLen = 200

	// ExternalGatewayHeaderSession carries the stable, PII-free session token
	// forwarded to Magpie for prompt-cache account affinity and route lookup.
	ExternalGatewayHeaderSession = "X-Magpie-Session"
	// ExternalGatewayAttributionPrefix is the official Magpie caller key prefix
	// ("Authorization: Bearer magpie-lingerx-<short-agent-id>" or "x-api-key").
	ExternalGatewayAttributionPrefix = "magpie-lingerx-"
	// ExternalGatewayDaemonAttributionKey identifies daemon-initiated catalog reads.
	ExternalGatewayDaemonAttributionKey = "magpie-lingerx-daemon"
	// ExternalGatewayProxyPlaceholderAPIKey is written into shared pi-home/models.json
	// when requests transit ExternalGatewayProxy, which injects the real per-Operation
	// attribution header server-side.
	ExternalGatewayProxyPlaceholderAPIKey = "magpie-lingerx-proxy" //nolint:gosec // G101: non-secret placeholder sentinel, not a credential

	// ExternalGatewayFallbackFailFast refuses automatic cross-source fallback.
	ExternalGatewayFallbackFailFast = "fail_fast"
	// ExternalGatewayFallbackLocalOMLX allows explicit Pi fallback to direct local oMLX.
	ExternalGatewayFallbackLocalOMLX = "local_omlx"
	// ExternalGatewayFallbackDirect allows fallback to native direct providers only
	// when Privacy Airlock is off; blocked when Airlock is active.
	ExternalGatewayFallbackDirect = "direct"

	// ExternalGatewayTier1 marks standard HTTP harnesses eligible for isolated
	// child_env gateway takeover without mutating global CLI config files.
	ExternalGatewayTier1 = "tier1"
	// ExternalGatewayTier2 marks proprietary-auth harnesses that stay direct.
	ExternalGatewayTier2 = "tier2"
)

// ExternalGatewayProbeCode classifies loopback Magpie health probe outcomes.
// Transient timeouts are never folded into authentication_required.
type ExternalGatewayProbeCode string

const (
	ExternalGatewayStatusReady        ExternalGatewayProbeCode = "ready"
	ExternalGatewayStatusNotInstalled ExternalGatewayProbeCode = "not_installed"
	ExternalGatewayStatusStopped      ExternalGatewayProbeCode = "stopped"
	ExternalGatewayStatusPortMismatch ExternalGatewayProbeCode = "port_mismatch"
	ExternalGatewayStatusTimeout      ExternalGatewayProbeCode = "timeout"
)

var (
	externalGatewayTier1Runtimes = []string{"claude", "codex", "pi", "gemini", "opencode", "dsh"}
	// Hermes v0.23.6 with --ignore-user-config --ignore-rules skips isolated
	// HERMES_HOME/config.yaml and requires per-home runtime bootstrap + gateway daemon,
	// so it stays direct-only in MVP-1's dynamic capability matrix.
	externalGatewayTier2Runtimes = []string{"hermes", "antigravity", "cursor"}

	// externalGatewayShortAgentIDPattern enforces a compact, PII-free attribution ID.
	externalGatewayShortAgentIDPattern = regexp.MustCompile(`^[a-z0-9-]{1,48}$`)
	// externalGatewayModelIDPattern validates Magpie catalog IDs verbatim without
	// allowing whitespace, control characters, query/fragment injection, or shell chars.
	externalGatewayModelIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$`)

	// defaultExternalGatewayBackoff prevents probe storms (Issue #492).
	defaultExternalGatewayBackoff = []time.Duration{
		5 * time.Second,
		15 * time.Second,
		30 * time.Second,
		60 * time.Second,
	}

	// ErrExternalGatewayInvalidPort reports a port outside [1, 65535].
	ErrExternalGatewayInvalidPort = errors.New("external gateway port must be between 1 and 65535")
	// ErrExternalGatewayInvalidRuntime reports an unknown or Tier 2 runtime passed to takeover.
	ErrExternalGatewayInvalidRuntime = errors.New("runtime is not eligible for external gateway takeover")
	// ErrExternalGatewayInvalidFallback reports an unsupported fallback policy value.
	ErrExternalGatewayInvalidFallback = errors.New("unsupported external gateway fallback policy")
	// ErrExternalGatewayInvalidAgentID reports an invalid short agent attribution identifier.
	ErrExternalGatewayInvalidAgentID = errors.New("agent attribution id must match ^[a-z0-9-]{1,48}$")
	// ErrExternalGatewayInvalidConfigPath reports an unsafe XDG_CONFIG_HOME or home path.
	ErrExternalGatewayInvalidConfigPath = errors.New("external gateway config path failed validation")
	// ErrExternalGatewayNonLoopback reports a non-loopback address rejected by strict dial guards.
	ErrExternalGatewayNonLoopback = errors.New("external gateway connections are restricted to loopback addresses")
	// ErrExternalGatewayInvalidState reports a corrupt or incompatible local-gateway.json.
	ErrExternalGatewayInvalidState = errors.New("external gateway state file is invalid")
)

// ExternalGatewaySnapshot captures the pre-takeover runtime/Pi defaults so
// one-click restore leaves existing user providers and defaults intact.
type ExternalGatewaySnapshot struct {
	ModelSourceMode        string `json:"model_source_mode,omitempty"`
	Runtime                string `json:"runtime,omitempty"`
	RuntimeModel           string `json:"runtime_model,omitempty"`
	PiDefaultProvider      string `json:"pi_default_provider,omitempty"`
	PiDefaultModel         string `json:"pi_default_model,omitempty"`
	PiDefaultThinkingLevel string `json:"pi_default_thinking_level,omitempty"`
	CapturedAt             string `json:"captured_at,omitempty"`
}

// ExternalGatewayState is persisted in <state_dir>/local-gateway.json (0600)
// orthogonal to model-source.json and byok.json.
type ExternalGatewayState struct {
	Schema            string                   `json:"schema"`
	Provider          string                   `json:"provider"`
	Enabled           bool                     `json:"enabled"`
	Port              int                      `json:"port"`
	TakenOverRuntimes []string                 `json:"taken_over_runtimes"`
	FallbackPolicy    string                   `json:"fallback_policy,omitempty"`
	PreTakeover       *ExternalGatewaySnapshot `json:"pre_takeover,omitempty"`
	UpdatedAt         string                   `json:"updated_at,omitempty"`
}

// ExternalGatewayRuntimeCapability describes one runtime harness's live
// external-gateway eligibility inside the dynamic capability matrix (never a
// hardcoded 6+2 assumption).
type ExternalGatewayRuntimeCapability struct {
	Runtime          string `json:"runtime"`
	Tier             string `json:"tier"`
	Protocol         string `json:"protocol"`
	TakeoverEligible bool   `json:"takeover_eligible"`
	TakenOver        bool   `json:"taken_over"`
	Status           string `json:"status"` // "taken_over", "available", "paused_unsupported_protocol", "direct_only"
	ReasonCode       string `json:"reason_code,omitempty"`
	Reason           string `json:"reason,omitempty"`
}

// ExternalGatewayInstallDisclosure describes a single mandatory pre-install
// notice that the local Sponsor must acknowledge before installing Magpie.
type ExternalGatewayInstallDisclosure struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Summary string `json:"summary"`
}

// ExternalGatewayInstallSpec exposes the hardcoded, shell-free installation
// paths and mandatory privacy/Keychain disclosures for local Sponsor approval.
type ExternalGatewayInstallSpec struct {
	SponsorConfirmationRequired bool                               `json:"sponsor_confirmation_required"`
	HomebrewCask                string                             `json:"homebrew_cask"`
	HomebrewCommand             []string                           `json:"homebrew_command"`
	ReleasesURL                 string                             `json:"releases_url"`
	ShellPipeAllowed            bool                               `json:"shell_pipe_allowed"`
	Disclosures                 []ExternalGatewayInstallDisclosure `json:"disclosures"`
}

// RequiredMagpieInstallDisclosureIDs returns the canonical disclosure IDs that
// must all be acknowledged by the local Sponsor prior to Homebrew installation.
func RequiredMagpieInstallDisclosureIDs() []string {
	return []string{
		"posthog_telemetry",
		"macos_keychain_discovery",
		"auto_update",
	}
}

// DefaultMagpieInstallSpec returns the hardcoded Magpie installation descriptor
// with zero curl|sh support and explicit privacy/Keychain/update disclosures.
func DefaultMagpieInstallSpec() ExternalGatewayInstallSpec {
	return ExternalGatewayInstallSpec{
		SponsorConfirmationRequired: true,
		HomebrewCask:                "homebrew/cask/magpie",
		HomebrewCommand:             []string{"brew", "install", "--cask", "homebrew/cask/magpie"},
		ReleasesURL:                 "https://github.com/yetone/magpie-releases",
		ShellPipeAllowed:            false,
		Disclosures: []ExternalGatewayInstallDisclosure{
			{
				ID:      "posthog_telemetry",
				Title:   "Default anonymous telemetry",
				Summary: "Magpie enables anonymous PostHog usage telemetry by default; you can disable it in Magpie settings.",
			},
			{
				ID:      "macos_keychain_discovery",
				Title:   "macOS Keychain subscription discovery",
				Summary: "Magpie may request macOS Keychain access to detect existing local CLI subscription credentials.",
			},
			{
				ID:      "auto_update",
				Title:   "Automatic application updates",
				Summary: "Magpie includes automatic update checks and downloads for new releases.",
			},
		},
	}
}

// ExternalGatewayRuntimeCapabilities builds the dynamic per-runtime capability
// matrix for all 8 LingerX harnesses given the current overlay and Airlock state.
func ExternalGatewayRuntimeCapabilities(state *ExternalGatewayState, airlockActive bool) []ExternalGatewayRuntimeCapability {
	ordered := []struct {
		runtime  string
		tier     string
		protocol string
	}{
		{"claude", ExternalGatewayTier1, "anthropic"},
		{"codex", ExternalGatewayTier1, "openai-responses"},
		{"pi", ExternalGatewayTier1, "openai-chat"},
		{"opencode", ExternalGatewayTier1, "openai-chat"},
		{"dsh", ExternalGatewayTier1, "openai-chat"},
		{"gemini", ExternalGatewayTier1, "gemini"},
		{"hermes", ExternalGatewayTier2, "acp"},
		{"antigravity", ExternalGatewayTier2, "acp"},
		{"cursor", ExternalGatewayTier2, "acp"},
	}
	out := make([]ExternalGatewayRuntimeCapability, 0, len(ordered))
	for _, item := range ordered {
		capability := ExternalGatewayRuntimeCapability{
			Runtime:  item.runtime,
			Tier:     item.tier,
			Protocol: item.protocol,
		}
		taken := ExternalGatewayTakesOverRuntime(state, item.runtime)
		switch item.runtime {
		case "claude", "codex", "pi", "opencode", "dsh":
			capability.TakeoverEligible = true
			capability.TakenOver = taken
			if taken {
				capability.Status = "taken_over"
			} else {
				capability.Status = "available"
			}
		case "gemini":
			capability.TakeoverEligible = false
			capability.TakenOver = false
			capability.Status = "paused_unsupported_protocol"
			if airlockActive {
				capability.ReasonCode = ExternalGatewayErrAirlockUnsupportedProtocol
				capability.Reason = "Privacy Airlock does not yet inspect the Gemini wire protocol; kept direct fail-closed."
			} else {
				capability.ReasonCode = ExternalGatewayErrUnsupportedProtocol
				capability.Reason = "The Gemini wire protocol is not yet enabled on the local gateway proxy; kept direct."
			}
		case "hermes":
			capability.TakeoverEligible = false
			capability.TakenOver = false
			capability.Status = "direct_only"
			capability.ReasonCode = "EXTGW_HERMES_IGNORE_USER_CONFIG"
			capability.Reason = "Hermes ACP under --ignore-user-config skips isolated config.yaml and requires per-home bootstrap; kept direct."
		default:
			capability.TakeoverEligible = false
			capability.TakenOver = false
			capability.Status = "direct_only"
			capability.ReasonCode = "EXTGW_PROPRIETARY_AUTH"
			capability.Reason = "Uses native vendor authentication and stays connected directly."
		}
		out = append(out, capability)
	}
	return out
}

// ExternalGatewayTierForRuntime returns "tier1" for standard HTTP harnesses
// modeled as HTTP-routable, "tier2" for direct-only harnesses, or "" for
// unrecognized runtime names.
func ExternalGatewayTierForRuntime(runtimeName string) string {
	normalized := strings.ToLower(strings.TrimSpace(runtimeName))
	if slices.Contains(externalGatewayTier1Runtimes, normalized) {
		return ExternalGatewayTier1
	}
	if slices.Contains(externalGatewayTier2Runtimes, normalized) {
		return ExternalGatewayTier2
	}
	return ""
}

// ExternalGatewayTier1Runtimes returns a copy of eligible Tier 1 runtime names.
func ExternalGatewayTier1Runtimes() []string {
	return slices.Clone(externalGatewayTier1Runtimes)
}

// ExternalGatewayTier2Runtimes returns a copy of direct-only Tier 2 runtime names.
func ExternalGatewayTier2Runtimes() []string {
	return slices.Clone(externalGatewayTier2Runtimes)
}

// ValidExternalGatewayPort reports whether port is a valid TCP port in [1, 65535].
func ValidExternalGatewayPort(port int) bool {
	return port >= ExternalGatewayMinPort && port <= ExternalGatewayMaxPort
}

// ValidExternalGatewayModelID reports whether raw is a safe Magpie catalog model ID.
func ValidExternalGatewayModelID(raw string) bool {
	if raw == "" || len(raw) > ExternalGatewayMaxModelIDLen {
		return false
	}
	if strings.TrimSpace(raw) != raw {
		return false
	}
	if !externalGatewayModelIDPattern.MatchString(raw) {
		return false
	}
	if strings.Contains(raw, "..") || strings.Contains(raw, "//") || strings.HasSuffix(raw, "/") {
		return false
	}
	return true
}

// ValidExternalGatewayPiModelID reports whether raw is a safe Magpie catalog
// model ID whose qualified Pi selector ("extgw-magpie/" + raw) fits within
// the 120-byte runtime model selector limit.
func ValidExternalGatewayPiModelID(raw string) bool {
	return ValidExternalGatewayModelID(raw) &&
		len(ExternalGatewayProviderMagpie)+1+len(raw) <= maxRuntimeModelSelectorBytes
}

// ValidShortAgentID reports whether id conforms to ^[a-z0-9-]{1,48}$.
func ValidShortAgentID(id string) bool {
	return externalGatewayShortAgentIDPattern.MatchString(id)
}

// NormalizeShortAgentID converts an opaque actor or agent identifier into a
// compact, PII-free identifier matching ^[a-z0-9-]{1,48}$, or returns "" when
// no ASCII alphanumeric characters remain.
func NormalizeShortAgentID(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(lower), 48))
	lastDash := true
	for i := 0; i < len(lower) && b.Len() < 48; i++ {
		c := lower[i]
		switch {
		case (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'):
			b.WriteByte(c)
			lastDash = false
		case c == '-' || c == '_':
			if !lastDash {
				b.WriteByte('-')
				lastDash = true
			}
		}
	}
	out := strings.Trim(b.String(), "-")
	if len(out) > 48 {
		out = strings.TrimRight(out[:48], "-")
	}
	if !ValidShortAgentID(out) {
		return ""
	}
	return out
}

// FormatExternalGatewayAttributionKey builds the official Magpie caller key
// ("magpie-lingerx-<short-agent-id>") after strictly validating shortAgentID.
func FormatExternalGatewayAttributionKey(shortAgentID string) (string, error) {
	if !ValidShortAgentID(shortAgentID) {
		return "", ErrExternalGatewayInvalidAgentID
	}
	return ExternalGatewayAttributionPrefix + shortAgentID, nil
}

// IsExternalGatewayRuntimeModel reports whether id targets the isolated
// extgw-magpie provider (aligned with native.IsExternalGatewayPiModel).
func IsExternalGatewayRuntimeModel(id string) bool {
	lower := strings.ToLower(strings.TrimSpace(id))
	return lower == ExternalGatewayProviderMagpie ||
		strings.HasPrefix(lower, ExternalGatewayProviderMagpie+"/")
}

// IsLocalModelBehindExternalGateway reports whether an extgw-magpie model ID
// (or raw Magpie catalog ID) references a local inference backend such as oMLX,
// Ollama, LM Studio, or MLX-Serve. On 24 GiB Macs these entries warrant
// dual-engine memory warnings and direct-oMLX deduplication.
func IsLocalModelBehindExternalGateway(id string) (local bool, backend string) {
	lower := strings.ToLower(strings.TrimSpace(id))
	if rest, ok := strings.CutPrefix(lower, ExternalGatewayProviderMagpie+"/"); ok {
		lower = rest
	}
	switch {
	case strings.HasPrefix(lower, "omlx/"), strings.HasPrefix(lower, "o-mlx/"),
		strings.HasPrefix(lower, "omlx-server/"), strings.HasPrefix(lower, "omlx-serve/"):
		return true, EngineOMLX
	case strings.HasPrefix(lower, "mlx/"), strings.HasPrefix(lower, "mlx-lm/"),
		strings.HasPrefix(lower, "mlx-serve/"):
		return true, EngineMLX
	case strings.HasPrefix(lower, "ollama/"):
		return true, "ollama"
	case strings.HasPrefix(lower, "lmstudio/"), strings.HasPrefix(lower, "lm-studio/"):
		return true, "lmstudio"
	case strings.HasPrefix(lower, "local-llama/"), strings.HasPrefix(lower, "llama.cpp/"),
		strings.HasPrefix(lower, "llamacpp/"):
		return true, "llama.cpp"
	default:
		return false, ""
	}
}

// ExternalGatewayCanFallbackToDirect reports whether an offline Magpie gateway
// may fall back to an unproxied native cloud provider. Whenever Privacy Airlock
// is active, silent fallback to an uninspected cloud endpoint is blocked.
func ExternalGatewayCanFallbackToDirect(state *ExternalGatewayState, airlockActive bool) bool {
	if airlockActive || state == nil {
		return false
	}
	return normalizeFallbackPolicy(state.FallbackPolicy) == ExternalGatewayFallbackDirect
}

// ExternalGatewayCanFallbackToLocalOMLX reports whether an offline Magpie
// gateway is configured to allow explicit Pi fallback to direct local oMLX.
func ExternalGatewayCanFallbackToLocalOMLX(state *ExternalGatewayState, runtimeName string) bool {
	if state == nil || strings.ToLower(strings.TrimSpace(runtimeName)) != "pi" {
		return false
	}
	return normalizeFallbackPolicy(state.FallbackPolicy) == ExternalGatewayFallbackLocalOMLX
}

// ValidExternalGatewayFallbackPolicy reports whether raw is empty (defaulting
// to fail_fast) or one of the supported fallback policy values.
func ValidExternalGatewayFallbackPolicy(raw string) bool {
	return normalizeFallbackPolicy(raw) != ""
}

func normalizeFallbackPolicy(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", ExternalGatewayFallbackFailFast:
		return ExternalGatewayFallbackFailFast
	case ExternalGatewayFallbackLocalOMLX:
		return ExternalGatewayFallbackLocalOMLX
	case ExternalGatewayFallbackDirect:
		return ExternalGatewayFallbackDirect
	default:
		return ""
	}
}

func normalizeTier1Runtimes(runtimes []string) ([]string, error) {
	out := make([]string, 0, len(runtimes))
	for _, raw := range runtimes {
		rt := strings.ToLower(strings.TrimSpace(raw))
		if rt == "" {
			continue
		}
		if ExternalGatewayTierForRuntime(rt) != ExternalGatewayTier1 {
			return nil, fmt.Errorf("%w: %q", ErrExternalGatewayInvalidRuntime, rt)
		}
		if !slices.Contains(out, rt) {
			out = append(out, rt)
		}
	}
	slices.Sort(out)
	return out, nil
}

// ExternalGatewayStatePath returns <stateDir>/local-gateway.json.
func ExternalGatewayStatePath(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), ExternalGatewayStateFileName)
}

// Validate normalizes checks on an ExternalGatewayState record.
func (s ExternalGatewayState) Validate() error {
	if s.Schema != "" && s.Schema != ExternalGatewaySchema {
		return fmt.Errorf("%w: unsupported schema %q", ErrExternalGatewayInvalidState, s.Schema)
	}
	if s.Provider != "" && s.Provider != ExternalGatewayProviderMagpie {
		return fmt.Errorf("%w: unsupported provider %q", ErrExternalGatewayInvalidState, s.Provider)
	}
	if s.Port != 0 && !ValidExternalGatewayPort(s.Port) {
		return ErrExternalGatewayInvalidPort
	}
	if normalizeFallbackPolicy(s.FallbackPolicy) == "" {
		return ErrExternalGatewayInvalidFallback
	}
	if _, err := normalizeTier1Runtimes(s.TakenOverRuntimes); err != nil {
		return err
	}
	return nil
}

// EffectivePort returns the configured loopback port or ExternalGatewayDefaultPort.
func (s ExternalGatewayState) EffectivePort() int {
	if ValidExternalGatewayPort(s.Port) {
		return s.Port
	}
	return ExternalGatewayDefaultPort
}

// ExternalGatewayTakesOverRuntime reports whether state is enabled and covers runtimeName.
func ExternalGatewayTakesOverRuntime(state *ExternalGatewayState, runtimeName string) bool {
	if state == nil || !state.Enabled {
		return false
	}
	target := strings.ToLower(strings.TrimSpace(runtimeName))
	if ExternalGatewayTierForRuntime(target) != ExternalGatewayTier1 {
		return false
	}
	return slices.Contains(state.TakenOverRuntimes, target)
}

// ReadExternalGatewayState reads <stateDir>/local-gateway.json using owner-only
// privatefs verification (O_NOFOLLOW on Unix). A missing file returns (nil, nil).
func ReadExternalGatewayState(stateDir string) (*ExternalGatewayState, error) {
	path := ExternalGatewayStatePath(stateDir)
	if path == "" {
		return nil, nil
	}
	raw, err := privatefs.ReadFile(path, 64*1024)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var doc ExternalGatewayState
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("%w: malformed json", ErrExternalGatewayInvalidState)
	}
	if doc.Schema != ExternalGatewaySchema {
		return nil, fmt.Errorf("%w: unexpected schema %q", ErrExternalGatewayInvalidState, doc.Schema)
	}
	if err := doc.Validate(); err != nil {
		return nil, err
	}
	if doc.Provider == "" {
		doc.Provider = ExternalGatewayProviderMagpie
	}
	doc.Port = doc.EffectivePort()
	doc.FallbackPolicy = normalizeFallbackPolicy(doc.FallbackPolicy)
	doc.TakenOverRuntimes, _ = normalizeTier1Runtimes(doc.TakenOverRuntimes)
	return &doc, nil
}

// WriteExternalGatewayState atomically writes <stateDir>/local-gateway.json with
// 0600 owner-only permissions. It never touches model-source.json or byok.json.
func WriteExternalGatewayState(stateDir string, state ExternalGatewayState) error {
	path := ExternalGatewayStatePath(stateDir)
	if path == "" {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Model source state directory is not configured."}
	}
	if err := state.Validate(); err != nil {
		return err
	}
	runtimes, err := normalizeTier1Runtimes(state.TakenOverRuntimes)
	if err != nil {
		return err
	}
	state.Schema = ExternalGatewaySchema
	state.Provider = ExternalGatewayProviderMagpie
	state.Port = state.EffectivePort()
	state.TakenOverRuntimes = runtimes
	state.FallbackPolicy = normalizeFallbackPolicy(state.FallbackPolicy)
	if strings.TrimSpace(state.UpdatedAt) == "" {
		state.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	return writePrivateJSON(path, state)
}

// CapturePreTakeoverSnapshot records the current model-source and managed Pi
// defaults without mutating any state or unloading loaded local models.
func CapturePreTakeoverSnapshot(stateDir string, now time.Time) *ExternalGatewaySnapshot {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	snap := &ExternalGatewaySnapshot{
		CapturedAt: now.UTC().Format(time.RFC3339Nano),
	}
	if overlay := ReadOverlay(stateDir); overlay != nil {
		snap.ModelSourceMode = overlay.Mode
		snap.Runtime = overlay.Runtime
		snap.RuntimeModel = overlay.RuntimeModel
	}
	if piDir := ManagedPiDir(stateDir); piDir != "" {
		settings := readManagedPiSettings(piDir)
		if settings.DefaultProvider != ExternalGatewayProviderMagpie {
			snap.PiDefaultProvider = settings.DefaultProvider
			snap.PiDefaultModel = settings.DefaultModel
			snap.PiDefaultThinkingLevel = settings.DefaultThinkingLevel
		}
	}
	return snap
}

// TakeoverExternalGateway enables or updates the orthogonal Magpie overlay in
// local-gateway.json. On initial takeover it snapshots existing model-source
// and Pi defaults; subsequent updates while already enabled preserve that
// original snapshot. It never modifies model-source.json or byok.json and never
// unloads resident local oMLX models (which remain governed by idle TTL).
func TakeoverExternalGateway(stateDir string, port int, runtimes []string, fallbackPolicy string) (ExternalGatewayState, error) {
	if port == 0 {
		port = ExternalGatewayDefaultPort
	}
	if !ValidExternalGatewayPort(port) {
		return ExternalGatewayState{}, ErrExternalGatewayInvalidPort
	}
	normalizedRuntimes, err := normalizeTier1Runtimes(runtimes)
	if err != nil {
		return ExternalGatewayState{}, err
	}
	if len(normalizedRuntimes) == 0 {
		return ExternalGatewayState{}, fmt.Errorf("%w: at least one eligible tier1 runtime is required", ErrExternalGatewayInvalidRuntime)
	}
	if slices.Contains(normalizedRuntimes, "gemini") {
		return ExternalGatewayState{}, &ModelSourceError{
			Code:    ExternalGatewayErrUnsupportedProtocol,
			Message: "Gemini CLI cannot be taken over until Gemini wire protocol inspection is enabled on the local gateway proxy.",
		}
	}
	policy := normalizeFallbackPolicy(fallbackPolicy)
	if policy == "" {
		return ExternalGatewayState{}, ErrExternalGatewayInvalidFallback
	}

	now := time.Now().UTC()
	var snapshot *ExternalGatewaySnapshot
	if existing, readErr := ReadExternalGatewayState(stateDir); readErr == nil && existing != nil && existing.Enabled && existing.PreTakeover != nil {
		copied := *existing.PreTakeover
		snapshot = &copied
	} else {
		snapshot = CapturePreTakeoverSnapshot(stateDir, now)
	}

	next := ExternalGatewayState{
		Schema:            ExternalGatewaySchema,
		Provider:          ExternalGatewayProviderMagpie,
		Enabled:           true,
		Port:              port,
		TakenOverRuntimes: normalizedRuntimes,
		FallbackPolicy:    policy,
		PreTakeover:       snapshot,
		UpdatedAt:         now.Format(time.RFC3339Nano),
	}
	if err := WriteExternalGatewayState(stateDir, next); err != nil {
		return ExternalGatewayState{}, err
	}
	return next, nil
}

// RestoreExternalGateway disables the orthogonal Magpie overlay, removes the
// extgw-magpie provider entry from managed pi-home/models.json (while keeping
// localmodels-lib-*, localmodels-byok, and user providers untouched), and
// returns the captured pre-takeover snapshot for caller reconciliation.
func RestoreExternalGateway(stateDir string) (ExternalGatewayState, *ExternalGatewaySnapshot, error) {
	existing, err := ReadExternalGatewayState(stateDir)
	if err != nil {
		return ExternalGatewayState{}, nil, err
	}
	port := ExternalGatewayDefaultPort
	policy := ExternalGatewayFallbackFailFast
	var snapshot *ExternalGatewaySnapshot
	if existing != nil {
		port = existing.EffectivePort()
		policy = normalizeFallbackPolicy(existing.FallbackPolicy)
		if existing.PreTakeover != nil {
			copied := *existing.PreTakeover
			snapshot = &copied
		}
	}
	if err := RemoveExternalGatewayPiProvider(stateDir, snapshot); err != nil {
		return ExternalGatewayState{}, nil, err
	}
	restored := ExternalGatewayState{
		Schema:            ExternalGatewaySchema,
		Provider:          ExternalGatewayProviderMagpie,
		Enabled:           false,
		Port:              port,
		TakenOverRuntimes: []string{},
		FallbackPolicy:    policy,
		PreTakeover:       nil,
		UpdatedAt:         time.Now().UTC().Format(time.RFC3339Nano),
	}
	if err := WriteExternalGatewayState(stateDir, restored); err != nil {
		return ExternalGatewayState{}, nil, err
	}
	return restored, snapshot, nil
}

// ValidateConfigBaseDir verifies that raw is a cleanable, absolute, non-root
// directory path with no control characters or ".." traversal segments.
func ValidateConfigBaseDir(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", ErrExternalGatewayInvalidConfigPath
	}
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", ErrExternalGatewayInvalidConfigPath
	}
	if !filepath.IsAbs(trimmed) {
		return "", ErrExternalGatewayInvalidConfigPath
	}
	for _, seg := range strings.Split(filepath.ToSlash(trimmed), "/") {
		if seg == ".." {
			return "", ErrExternalGatewayInvalidConfigPath
		}
	}
	cleaned := filepath.Clean(trimmed)
	if cleaned == filepath.Dir(cleaned) {
		return "", ErrExternalGatewayInvalidConfigPath
	}
	return cleaned, nil
}

// ResolveMagpieConfigDir returns the read-only Magpie configuration directory
// for hostHome and env. When XDG_CONFIG_HOME is set and passes strict path
// validation it returns $XDG_CONFIG_HOME/magpie; when XDG_CONFIG_HOME is unset
// or empty it returns <hostHome>/.config/magpie. An explicitly set but invalid
// XDG_CONFIG_HOME is rejected fail-closed with ErrExternalGatewayInvalidConfigPath.
func ResolveMagpieConfigDir(hostHome string, env map[string]string) (string, error) {
	if env != nil {
		if rawXDG, ok := lookupGatewayEnvCaseInsensitive(env, "XDG_CONFIG_HOME"); ok && strings.TrimSpace(rawXDG) != "" {
			cleanXDG, err := ValidateConfigBaseDir(rawXDG)
			if err != nil {
				return "", fmt.Errorf("%w: invalid XDG_CONFIG_HOME", err)
			}
			return filepath.Join(cleanXDG, "magpie"), nil
		}
	}
	cleanHome, err := ValidateConfigBaseDir(hostHome)
	if err != nil {
		return "", fmt.Errorf("%w: invalid home directory", err)
	}
	return filepath.Join(cleanHome, ".config", "magpie"), nil
}

func lookupGatewayEnvCaseInsensitive(env map[string]string, target string) (string, bool) {
	if val, ok := env[target]; ok {
		return val, true
	}
	for k, v := range env {
		if strings.EqualFold(k, target) {
			return v, true
		}
	}
	return "", false
}

// resolveUserHomeFromEnv reads HOME with a case-insensitive fallback to
// USERPROFILE for Windows callers.
func resolveUserHomeFromEnv(env map[string]string) string {
	if len(env) == 0 {
		return ""
	}
	if home, ok := lookupGatewayEnvCaseInsensitive(env, "HOME"); ok && strings.TrimSpace(home) != "" {
		return strings.TrimSpace(home)
	}
	if profile, ok := lookupGatewayEnvCaseInsensitive(env, "USERPROFILE"); ok && strings.TrimSpace(profile) != "" {
		return strings.TrimSpace(profile)
	}
	return ""
}

// sanitizeExternalGatewayVersion strips ASCII control characters and clips
// hello.Version to ExternalGatewayMaxVersionBytes.
func sanitizeExternalGatewayVersion(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(trimmed), ExternalGatewayMaxVersionBytes))
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c < 0x20 || c == 0x7f {
			continue
		}
		if b.Len() >= ExternalGatewayMaxVersionBytes {
			break
		}
		b.WriteByte(c)
	}
	return strings.TrimSpace(clipUTF8Bytes(b.String(), ExternalGatewayMaxVersionBytes))
}

// MagpiePortResult describes the read-only port lookup from Magpie settings.json.
type MagpiePortResult struct {
	Port            int
	Source          string // "settings" or "default"
	ConfigDirExists bool
	SettingsExists  bool
	Err             error
}

// ReadMagpiePort reads ONLY the integer "port" field from Magpie's settings.json
// using O_NOFOLLOW + owner / non-group-or-world-writable verification. It never
// writes, chmods, or reads providers.json or any other file in the directory.
func ReadMagpiePort(hostHome string, env map[string]string) MagpiePortResult {
	res := MagpiePortResult{
		Port:   ExternalGatewayDefaultPort,
		Source: "default",
	}
	configDir, err := ResolveMagpieConfigDir(hostHome, env)
	if err != nil {
		res.Err = err
		return res
	}
	if err := privatefs.CheckPath(configDir, "directory", false); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return res
		}
		res.Err = errors.New("magpie config directory failed safety check")
		return res
	}
	res.ConfigDirExists = true

	settingsPath := filepath.Join(configDir, "settings.json")
	file, err := privatefs.OpenRead(settingsPath, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return res
		}
		res.Err = errors.New("magpie settings.json failed safety check")
		return res
	}
	defer func() { _ = file.Close() }()
	res.SettingsExists = true

	raw, err := io.ReadAll(io.LimitReader(file, ExternalGatewayMaxSettingsBytes+1))
	if err != nil {
		res.Err = errors.New("could not read magpie settings.json")
		return res
	}
	if len(raw) > ExternalGatewayMaxSettingsBytes {
		res.Err = errors.New("magpie settings.json exceeds size cap")
		return res
	}

	port, hasPort, parseErr := extractIntegerPortJSON(raw)
	if parseErr != nil {
		res.Err = parseErr
		return res
	}
	if hasPort {
		res.Port = port
		res.Source = "settings"
	}
	return res
}

// extractIntegerPortJSON parses only the top-level "port" field and requires an
// exact JSON integer in [1, 65535]. Unknown fields are discarded immediately.
func extractIntegerPortJSON(raw []byte) (port int, present bool, err error) {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var doc map[string]json.RawMessage
	if err := dec.Decode(&doc); err != nil || doc == nil {
		return 0, false, errors.New("magpie settings.json is not a valid JSON object")
	}
	rawPort, ok := doc["port"]
	if !ok {
		return 0, false, nil
	}
	trimmed := strings.TrimSpace(string(rawPort))
	if trimmed == "" || trimmed == "null" {
		return 0, false, nil
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < '0' || trimmed[i] > '9' {
			return 0, false, ErrExternalGatewayInvalidPort
		}
	}
	parsed, err := strconv.Atoi(trimmed)
	if err != nil || !ValidExternalGatewayPort(parsed) {
		return 0, false, ErrExternalGatewayInvalidPort
	}
	return parsed, true, nil
}

// strictLoopbackIPv4URL constructs a literal http://127.0.0.1:<port><path> URL.
// It deliberately never reuses ValidateByokURL, which permits RFC1918 LAN hosts.
func strictLoopbackIPv4URL(port int, path string) (string, error) {
	if !ValidExternalGatewayPort(port) {
		return "", ErrExternalGatewayInvalidPort
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return fmt.Sprintf("http://127.0.0.1:%d%s", port, path), nil
}

// newStrictLoopbackDialContext dials ONLY literal loopback IP addresses without
// DNS resolution and confirms the connected peer IP is loopback.
func newStrictLoopbackDialContext(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, portStr, err := net.SplitHostPort(address)
		if err != nil {
			return nil, ErrExternalGatewayNonLoopback
		}
		portNum, err := strconv.Atoi(portStr)
		if err != nil || !ValidExternalGatewayPort(portNum) {
			return nil, ErrExternalGatewayInvalidPort
		}
		ip := net.ParseIP(strings.Trim(host, "[]"))
		if ip == nil || !ip.IsLoopback() {
			return nil, ErrExternalGatewayNonLoopback
		}
		switch network {
		case "tcp", "tcp4", "tcp6":
		default:
			return nil, ErrExternalGatewayNonLoopback
		}
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), portStr))
		if err != nil {
			return nil, err
		}
		if tcpAddr, ok := conn.RemoteAddr().(*net.TCPAddr); !ok || tcpAddr.IP == nil || !tcpAddr.IP.IsLoopback() {
			_ = conn.Close()
			return nil, ErrExternalGatewayNonLoopback
		}
		return conn, nil
	}
}

func clampExternalGatewayProbeTimeout(timeout time.Duration) time.Duration {
	if timeout <= 0 || timeout > ExternalGatewayProbeTimeout {
		return ExternalGatewayProbeTimeout
	}
	return timeout
}

func newStrictLoopbackHTTPClient(timeout time.Duration, disableKeepAlives bool) *http.Client {
	bounded := clampExternalGatewayProbeTimeout(timeout)
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           newStrictLoopbackDialContext(bounded),
		DisableKeepAlives:     disableKeepAlives,
		ForceAttemptHTTP2:     false,
		ResponseHeaderTimeout: bounded,
		TLSHandshakeTimeout:   bounded,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   bounded,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// ExternalGatewayHello captures the verified GET /api/hello identity payload.
type ExternalGatewayHello struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// ExternalGatewayModel represents one validated chat model entry from Magpie's
// GET /v1/models response (fetched without ?kind=all).
type ExternalGatewayModel struct {
	ID              string   `json:"id"`
	DisplayName     string   `json:"display_name,omitempty"`
	OwnedBy         string   `json:"owned_by,omitempty"`
	Reasoning       bool     `json:"reasoning"`
	ReasoningLevels []string `json:"reasoning_levels,omitempty"`
	ContextWindow   uint64   `json:"context_window,omitempty"`
	MaxOutputTokens uint64   `json:"max_output_tokens,omitempty"`
	Modalities      []string `json:"modalities,omitempty"`
	IsLocalHint     bool     `json:"is_local_hint,omitempty"`
	LocalBackend    string   `json:"local_backend,omitempty"`
}

// ExternalGatewayProbeResult holds the outcome of a loopback Magpie probe.
type ExternalGatewayProbeResult struct {
	Ready       bool                     `json:"ready"`
	Code        ExternalGatewayProbeCode `json:"code"`
	Port        int                      `json:"port"`
	PortSource  string                   `json:"port_source"`
	Version     string                   `json:"version,omitempty"`
	Message     string                   `json:"message,omitempty"`
	Cached      bool                     `json:"cached,omitempty"`
	Attempt     int                      `json:"attempt"`
	DurationMS  int64                    `json:"duration_ms"`
	TimeoutMS   int64                    `json:"timeout_ms"`
	ObservedAt  time.Time                `json:"observed_at"`
	NextRetryAt time.Time                `json:"next_retry_at,omitempty"`
}

// ExternalGatewayProberOptions configures ExternalGatewayProber.
type ExternalGatewayProberOptions struct {
	HostHome        string
	Env             map[string]string
	PortOverride    int
	Timeout         time.Duration
	BackoffSchedule []time.Duration
	Now             func() time.Time
	IsInstalled     func() bool
	HTTPClient      *http.Client
	Logger          *slog.Logger
}

type probeFlight struct {
	done   chan struct{}
	result ExternalGatewayProbeResult
}

type modelsFlight struct {
	done   chan struct{}
	models []ExternalGatewayModel
	err    error
}

// ExternalGatewayProber performs strict loopback health probes and chat-model
// catalog reads against Magpie with single-flight coalescing, exponential
// backoff (5s -> 15s -> 30s -> 60s), and negative caching to avoid Issue #492
// probe storms.
type ExternalGatewayProber struct {
	hostHome     string
	env          map[string]string
	portOverride int
	timeout      time.Duration
	backoff      []time.Duration
	now          func() time.Time
	isInstalled  func() bool
	client       *http.Client
	logger       *slog.Logger

	mu             sync.Mutex
	inFlight       *probeFlight
	modelsInFlight *modelsFlight
	consecutiveErr int
	hasCachedErr   bool
	cachedErr      ExternalGatewayProbeResult
	nextRetryAt    time.Time
}

// NewExternalGatewayProber constructs a bounded loopback Magpie prober.
func NewExternalGatewayProber(opts ExternalGatewayProberOptions) *ExternalGatewayProber {
	timeout := clampExternalGatewayProbeTimeout(opts.Timeout)
	backoff := slices.Clone(opts.BackoffSchedule)
	if len(backoff) == 0 {
		backoff = slices.Clone(defaultExternalGatewayBackoff)
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	isInstalled := opts.IsInstalled
	if isInstalled == nil {
		isInstalled = func() bool {
			_, err := exec.LookPath("magpie")
			return err == nil
		}
	}
	client := opts.HTTPClient
	if client == nil {
		client = newStrictLoopbackHTTPClient(timeout, true)
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	var envCopy map[string]string
	if opts.Env != nil {
		envCopy = make(map[string]string, len(opts.Env))
		for k, v := range opts.Env {
			envCopy[k] = v
		}
	}
	return &ExternalGatewayProber{
		hostHome:     opts.HostHome,
		env:          envCopy,
		portOverride: opts.PortOverride,
		timeout:      timeout,
		backoff:      backoff,
		now:          nowFn,
		isInstalled:  isInstalled,
		client:       client,
		logger:       logger,
	}
}

// Probe returns Magpie's loopback readiness, serving the cached negative verdict
// during exponential backoff windows and coalescing concurrent callers.
func (p *ExternalGatewayProber) Probe(ctx context.Context) ExternalGatewayProbeResult {
	return p.probe(ctx, false)
}

// ForceProbe bypasses the negative backoff cache for explicit user-initiated
// refresh actions while still coalescing concurrent callers via single-flight.
func (p *ExternalGatewayProber) ForceProbe(ctx context.Context) ExternalGatewayProbeResult {
	return p.probe(ctx, true)
}

// PortOverride returns the explicit loopback port override configured on this
// prober, or 0 when the prober discovers Magpie's port dynamically.
func (p *ExternalGatewayProber) PortOverride() int {
	if p == nil {
		return 0
	}
	return p.portOverride
}

// ResetBackoff clears any cached negative probe state.
func (p *ExternalGatewayProber) ResetBackoff() {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.consecutiveErr = 0
	p.hasCachedErr = false
	p.cachedErr = ExternalGatewayProbeResult{}
	p.nextRetryAt = time.Time{}
	p.mu.Unlock()
}

func (p *ExternalGatewayProber) probe(ctx context.Context, force bool) ExternalGatewayProbeResult {
	now := p.now().UTC()
	p.mu.Lock()
	if !force && p.hasCachedErr && now.Before(p.nextRetryAt) {
		cached := p.cachedErr
		cached.Cached = true
		cached.NextRetryAt = p.nextRetryAt
		p.mu.Unlock()
		return cached
	}
	if p.inFlight != nil {
		flight := p.inFlight
		p.mu.Unlock()
		select {
		case <-flight.done:
			res := flight.result
			res.Cached = true
			return res
		case <-ctx.Done():
			return ExternalGatewayProbeResult{
				Ready:      false,
				Code:       ExternalGatewayStatusTimeout,
				Port:       p.resolvedPortHint(),
				PortSource: "default",
				Message:    "Magpie probe timed out or was canceled.",
				TimeoutMS:  p.timeout.Milliseconds(),
				ObservedAt: p.now().UTC(),
			}
		}
	}
	flight := &probeFlight{done: make(chan struct{})}
	p.inFlight = flight
	p.mu.Unlock()

	probeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.timeout)
	if deadline, ok := ctx.Deadline(); ok {
		if rem := time.Until(deadline); rem > 0 && rem < p.timeout {
			cancel()
			probeCtx, cancel = context.WithTimeout(ctx, rem)
		}
	}
	result := p.executeProbe(probeCtx)
	cancel()

	p.mu.Lock()
	if result.Ready {
		p.consecutiveErr = 0
		p.hasCachedErr = false
		p.cachedErr = ExternalGatewayProbeResult{}
		p.nextRetryAt = time.Time{}
		result.Attempt = 0
	} else {
		p.consecutiveErr++
		result.Attempt = p.consecutiveErr
		stepIdx := min(p.consecutiveErr-1, len(p.backoff)-1)
		wait := p.backoff[stepIdx]
		p.nextRetryAt = result.ObservedAt.Add(wait)
		result.NextRetryAt = p.nextRetryAt
		p.cachedErr = result
		p.hasCachedErr = true
		p.logger.Warn(
			"external_gateway.probe_failed",
			"provider", ExternalGatewayProviderMagpie,
			"code", string(result.Code),
			"port", result.Port,
			"port_source", result.PortSource,
			"attempt", result.Attempt,
			"duration_ms", result.DurationMS,
			"timeout_ms", result.TimeoutMS,
			"next_retry_in_ms", wait.Milliseconds(),
		)
	}
	flight.result = result
	p.inFlight = nil
	close(flight.done)
	p.mu.Unlock()
	return result
}

func (p *ExternalGatewayProber) resolvedPortHint() int {
	if ValidExternalGatewayPort(p.portOverride) {
		return p.portOverride
	}
	return ExternalGatewayDefaultPort
}

func (p *ExternalGatewayProber) resolvePort() MagpiePortResult {
	if ValidExternalGatewayPort(p.portOverride) {
		return MagpiePortResult{
			Port:            p.portOverride,
			Source:          "override",
			ConfigDirExists: true,
		}
	}
	return ReadMagpiePort(p.hostHome, p.env)
}

func (p *ExternalGatewayProber) executeProbe(ctx context.Context) ExternalGatewayProbeResult {
	started := p.now()
	portRes := p.resolvePort()
	res := ExternalGatewayProbeResult{
		Port:       portRes.Port,
		PortSource: portRes.Source,
		TimeoutMS:  p.timeout.Milliseconds(),
	}
	if portRes.Err != nil {
		res.Code = ExternalGatewayStatusPortMismatch
		res.Message = "Magpie settings.json port configuration is invalid or unsafe."
		res.ObservedAt = p.now().UTC()
		res.DurationMS = max(p.now().Sub(started).Milliseconds(), 0)
		return res
	}
	helloURL, err := strictLoopbackIPv4URL(portRes.Port, "/api/hello")
	if err != nil {
		res.Code = ExternalGatewayStatusPortMismatch
		res.Message = "Magpie port is out of range."
		res.ObservedAt = p.now().UTC()
		res.DurationMS = max(p.now().Sub(started).Milliseconds(), 0)
		return res
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, helloURL, nil)
	if err != nil {
		res.Code = ExternalGatewayStatusPortMismatch
		res.Message = "Could not build Magpie health request."
		res.ObservedAt = p.now().UTC()
		res.DurationMS = max(p.now().Sub(started).Milliseconds(), 0)
		return res
	}
	req.Header.Set("Accept", "application/json")

	resp, err := p.client.Do(req)
	res.ObservedAt = p.now().UTC()
	res.DurationMS = max(p.now().Sub(started).Milliseconds(), 0)
	if err != nil {
		if isExternalGatewayTimeoutError(ctx, err) {
			res.Code = ExternalGatewayStatusTimeout
			res.Message = "Magpie loopback health check timed out."
			return res
		}
		if portRes.ConfigDirExists || (p.isInstalled != nil && p.isInstalled()) {
			res.Code = ExternalGatewayStatusStopped
			res.Message = "Magpie appears installed but is not running on loopback."
			return res
		}
		res.Code = ExternalGatewayStatusNotInstalled
		res.Message = "Magpie was not detected on this computer."
		return res
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		res.Code = ExternalGatewayStatusPortMismatch
		res.Message = fmt.Sprintf("Unexpected HTTP %d on Magpie loopback port.", resp.StatusCode)
		return res
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, ExternalGatewayMaxHelloBytes+1))
	if err != nil {
		if isExternalGatewayTimeoutError(ctx, err) {
			res.Code = ExternalGatewayStatusTimeout
			res.Message = "Magpie loopback health response timed out."
			return res
		}
		res.Code = ExternalGatewayStatusPortMismatch
		res.Message = "Could not read Magpie hello payload."
		return res
	}
	if len(body) > ExternalGatewayMaxHelloBytes {
		res.Code = ExternalGatewayStatusPortMismatch
		res.Message = "Loopback hello payload exceeded size limit."
		return res
	}
	var hello ExternalGatewayHello
	if err := json.Unmarshal(body, &hello); err != nil || hello.Name != "magpie" {
		res.Code = ExternalGatewayStatusPortMismatch
		res.Message = "Loopback service on configured port is not Magpie."
		return res
	}
	res.Ready = true
	res.Code = ExternalGatewayStatusReady
	res.Version = sanitizeExternalGatewayVersion(hello.Version)
	return res
}

func isExternalGatewayTimeoutError(ctx context.Context, err error) bool {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

// ListModels fetches validated chat models from GET http://127.0.0.1:<port>/v1/models
// strictly WITHOUT "?kind=all" so image, video, embedding, and rerank models are
// excluded from chat model selectors. Concurrent calls are coalesced via single-flight.
func (p *ExternalGatewayProber) ListModels(ctx context.Context) ([]ExternalGatewayModel, error) {
	p.mu.Lock()
	if p.modelsInFlight != nil {
		flight := p.modelsInFlight
		p.mu.Unlock()
		select {
		case <-flight.done:
			return slices.Clone(flight.models), flight.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	flight := &modelsFlight{done: make(chan struct{})}
	p.modelsInFlight = flight
	p.mu.Unlock()

	reqCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.timeout)
	if deadline, ok := ctx.Deadline(); ok {
		if rem := time.Until(deadline); rem > 0 && rem < p.timeout {
			cancel()
			reqCtx, cancel = context.WithTimeout(context.WithoutCancel(ctx), rem)
		}
	}
	models, err := p.executeListModels(reqCtx)
	cancel()

	p.mu.Lock()
	flight.models = models
	flight.err = err
	p.modelsInFlight = nil
	close(flight.done)
	p.mu.Unlock()
	return slices.Clone(models), err
}

func (p *ExternalGatewayProber) executeListModels(ctx context.Context) ([]ExternalGatewayModel, error) {
	portRes := p.resolvePort()
	if portRes.Err != nil {
		return nil, portRes.Err
	}
	// Strictly omit ?kind=all per Magpie integration spec so only chat models are listed.
	modelsURL, err := strictLoopbackIPv4URL(portRes.Port, "/v1/models")
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, modelsURL, nil)
	if err != nil {
		return nil, errors.New("could not build Magpie models request")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+ExternalGatewayDaemonAttributionKey)

	resp, err := p.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("magpie /v1/models returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, ExternalGatewayMaxModelsBytes+1))
	if err != nil {
		return nil, errors.New("could not read Magpie /v1/models response")
	}
	if len(body) > ExternalGatewayMaxModelsBytes {
		return nil, errors.New("magpie /v1/models response exceeded size limit")
	}
	return ParseExternalGatewayModels(body)
}

type magpieWireReasoningLevel struct {
	Effort string `json:"effort"`
}

type magpieWireModelEntry struct {
	ID                       string                     `json:"id"`
	Kind                     string                     `json:"kind"`
	DisplayName              string                     `json:"display_name"`
	Name                     string                     `json:"name"`
	OwnedBy                  string                     `json:"owned_by"`
	Reasoning                bool                       `json:"reasoning"`
	ReasoningLevels          []string                   `json:"reasoning_levels"`
	SupportedReasoningLevels []magpieWireReasoningLevel `json:"supported_reasoning_levels"`
	ContextWindow            uint64                     `json:"context_window"`
	MaxOutputTokens          uint64                     `json:"max_output_tokens"`
	Modalities               []string                   `json:"modalities"`
}

// ParseExternalGatewayModels decodes a Magpie /v1/models response body, dropping
// non-chat kinds and any entry whose id fails ValidExternalGatewayModelID while
// preserving valid model IDs verbatim.
func ParseExternalGatewayModels(body []byte) ([]ExternalGatewayModel, error) {
	var doc struct {
		Data []magpieWireModelEntry `json:"data"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, errors.New("magpie /v1/models payload is invalid JSON")
	}
	out := make([]ExternalGatewayModel, 0, min(len(doc.Data), ExternalGatewayMaxListedModels))
	seen := make(map[string]struct{}, min(len(doc.Data), ExternalGatewayMaxListedModels))
	for _, entry := range doc.Data {
		if len(out) >= ExternalGatewayMaxListedModels {
			break
		}
		if kind := strings.ToLower(strings.TrimSpace(entry.Kind)); kind != "" && kind != "chat" {
			continue
		}
		if !ValidExternalGatewayModelID(entry.ID) {
			continue
		}
		if _, dup := seen[entry.ID]; dup {
			continue
		}
		seen[entry.ID] = struct{}{}

		display := strings.TrimSpace(entry.DisplayName)
		if display == "" {
			display = strings.TrimSpace(entry.Name)
		}
		if display == "" {
			display = entry.ID
		}
		levels := collectMagpieReasoningLevels(entry.ReasoningLevels, entry.SupportedReasoningLevels)
		modalities := normalizeModalities(entry.Modalities)
		isLocal, backend := IsLocalModelBehindExternalGateway(entry.ID)
		if !isLocal {
			if ownerLocal, ownerBackend := IsLocalModelBehindExternalGateway(strings.TrimSpace(entry.OwnedBy) + "/x"); ownerLocal {
				isLocal, backend = true, ownerBackend
			}
		}
		out = append(out, ExternalGatewayModel{
			ID:              entry.ID,
			DisplayName:     clip(display, 120),
			OwnedBy:         clip(strings.TrimSpace(entry.OwnedBy), 120),
			Reasoning:       entry.Reasoning || len(levels) > 0,
			ReasoningLevels: levels,
			ContextWindow:   entry.ContextWindow,
			MaxOutputTokens: entry.MaxOutputTokens,
			Modalities:      modalities,
			IsLocalHint:     isLocal,
			LocalBackend:    backend,
		})
	}
	return out, nil
}

func collectMagpieReasoningLevels(plain []string, structured []magpieWireReasoningLevel) []string {
	var out []string
	add := func(raw string) {
		level := strings.ToLower(strings.TrimSpace(raw))
		if level == "off" {
			level = "none"
		}
		switch level {
		case "none", "minimal", "low", "medium", "high", "xhigh", "max":
			if !slices.Contains(out, level) {
				out = append(out, level)
			}
		}
	}
	for _, s := range plain {
		add(s)
	}
	for _, item := range structured {
		add(item.Effort)
	}
	return out
}

func normalizeModalities(raw []string) []string {
	var out []string
	for _, item := range raw {
		norm := strings.ToLower(strings.TrimSpace(item))
		if norm == "" || slices.Contains(out, norm) {
			continue
		}
		out = append(out, norm)
	}
	return out
}

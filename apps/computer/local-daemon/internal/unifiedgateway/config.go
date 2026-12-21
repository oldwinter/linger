// Package unifiedgateway exposes LingerX's locally deployed models over a
// unified local HTTP API supporting OpenAI Chat Completions, OpenAI Responses,
// and Anthropic Messages protocols with zero-trust authentication, Airgap
// compliance, per-model concurrency protection, and network activity auditing.
package unifiedgateway

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// DefaultPort is the default loopback TCP port for the Unified Gateway.
	// Confirmed conflict-free against all LingerX services and outside the
	// Windows dynamic ephemeral range (49152-65535).
	DefaultPort = 23333
	// MinPort is the lowest configurable non-privileged TCP port.
	MinPort = 1024
	// MaxPort is the highest configurable non-privileged TCP port.
	MaxPort = 65535

	// ConfigFileName stores non-secret gateway settings under the daemon state dir.
	ConfigFileName = "unified-gateway.json"
	// SecretFileName stores the gateway API key under mode 0600 only.
	SecretFileName = "unified-gateway-secret.json"

	// ConfigSchema versions unified-gateway.json.
	ConfigSchema = "linger.unified-gateway/v1"
	// SecretSchema versions unified-gateway-secret.json.
	SecretSchema = "linger.unified-gateway-secret/v1"

	// KeyPrefix prefixes all CSPRNG-generated gateway keys so diagnostics
	// redaction rules match them reliably.
	KeyPrefix = "sk-lx-"

	// ErrCodePortInUse is returned when the configured port is already occupied.
	ErrCodePortInUse = "GATEWAY_PORT_IN_USE"
	// ErrCodeInvalidConfig is returned when a configuration update fails validation.
	ErrCodeInvalidConfig = "GATEWAY_INVALID_CONFIG"
	// ErrCodeAuthRequiredForLAN is returned when LAN sharing lacks an API key.
	ErrCodeAuthRequiredForLAN = "GATEWAY_LAN_AUTH_REQUIRED"
	// ErrCodePersistFailed is returned when atomic state persistence fails.
	ErrCodePersistFailed = "GATEWAY_PERSIST_FAILED"
	// ErrCodeTransitionCanceled is returned when a concurrent Stop or Close
	// preempts an in-progress Start or configuration rebind.
	ErrCodeTransitionCanceled = "GATEWAY_TRANSITION_CANCELED"

	apiKeyRandomBytes    = 32
	apiKeyEncodedChars   = 43 // base64.RawURLEncoding.EncodedLen(32)
	maxStateFileBytes    = 256 << 10
	maxModelExposureKeys = 512
	maxModelIDBytes      = 160
)

var (
	benchmarkProxyTunPrefix = netip.MustParsePrefix("198.18.0.0/15")
	tailscaleCGNATPrefix    = netip.MustParsePrefix("100.64.0.0/10")
	ipv6ULAPrefix           = netip.MustParsePrefix("fc00::/7")
)

// GatewayError carries a structured error code for control-plane responses.
type GatewayError struct {
	Code    string
	Message string
	Status  int
}

func (e *GatewayError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

// Config is the non-secret configuration persisted in unified-gateway.json.
type Config struct {
	Schema                        string          `json:"schema"`
	Enabled                       bool            `json:"enabled"`
	Port                          int             `json:"port"`
	LANEnabled                    bool            `json:"lan_enabled"`
	AllowUnauthenticatedLocalhost bool            `json:"allow_unauthenticated_localhost"`
	AutoLoadIdle                  bool            `json:"auto_load_idle"`
	IdleUnloadTTLSec              int             `json:"idle_unload_ttl_sec"`
	ModelExposure                 map[string]bool `json:"model_exposure,omitempty"`
	UpdatedAt                     string          `json:"updated_at,omitempty"`
}

// ConfigPatch holds optional fields mutated by PUT /v1/unified-gateway/config.
type ConfigPatch struct {
	Port                          *int            `json:"port,omitempty"`
	LANEnabled                    *bool           `json:"lan_enabled,omitempty"`
	AllowUnauthenticatedLocalhost *bool           `json:"allow_unauthenticated_localhost,omitempty"`
	AutoLoadIdle                  *bool           `json:"auto_load_idle,omitempty"`
	IdleUnloadTTLSec              *int            `json:"idle_unload_ttl_sec,omitempty"`
	ModelExposure                 map[string]bool `json:"model_exposure,omitempty"`
}

// Secret is persisted separately in unified-gateway-secret.json (0600) and
// excluded from diagnostics bundles and logs.
type Secret struct {
	Schema    string `json:"schema"`
	APIKey    string `json:"api_key"`
	RotatedAt string `json:"rotated_at"`
}

// DefaultConfig returns secure-by-default Unified Gateway settings.
func DefaultConfig() Config {
	return Config{
		Schema:                        ConfigSchema,
		Enabled:                       false,
		Port:                          DefaultPort,
		LANEnabled:                    false,
		AllowUnauthenticatedLocalhost: false,
		AutoLoadIdle:                  true,
		IdleUnloadTTLSec:              0,
		ModelExposure:                 map[string]bool{},
	}
}

// Clone returns a deep copy of Config.
func (c Config) Clone() Config {
	out := c
	if c.ModelExposure != nil {
		out.ModelExposure = maps.Clone(c.ModelExposure)
	} else {
		out.ModelExposure = map[string]bool{}
	}
	return out
}

// IsModelExposed reports whether modelID is allowed to be served by the gateway.
// Absent entries default to true so newly installed local models are usable
// immediately unless explicitly hidden by the owner.
func (c Config) IsModelExposed(modelID string) bool {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	if exposed, exists := c.ModelExposure[trimmed]; exists {
		return exposed
	}
	return true
}

// EffectiveAuthRequired enforces the non-negotiable invariant that LAN sharing
// always requires authentication even if AllowUnauthenticatedLocalhost was
// previously set for loopback-only use.
func (c Config) EffectiveAuthRequired() bool {
	if c.LANEnabled {
		return true
	}
	return !c.AllowUnauthenticatedLocalhost
}

// Validate checks port bounds, idle unload constraints, and model exposure map limits.
func (c Config) Validate() error {
	if c.Port < MinPort || c.Port > MaxPort {
		return &GatewayError{
			Code:    ErrCodeInvalidConfig,
			Message: fmt.Sprintf("Port must be between %d and %d.", MinPort, MaxPort),
			Status:  400,
		}
	}
	if c.IdleUnloadTTLSec < 0 || c.IdleUnloadTTLSec > 86400 {
		return &GatewayError{
			Code:    ErrCodeInvalidConfig,
			Message: "Idle unload timeout must be between 0 and 86400 seconds.",
			Status:  400,
		}
	}
	if len(c.ModelExposure) > maxModelExposureKeys {
		return &GatewayError{
			Code:    ErrCodeInvalidConfig,
			Message: fmt.Sprintf("Model exposure map exceeds maximum of %d entries.", maxModelExposureKeys),
			Status:  400,
		}
	}
	for k := range c.ModelExposure {
		if err := validateModelExposureKey(k); err != nil {
			return err
		}
	}
	return nil
}

func validateModelExposureKey(k string) error {
	trimmed := strings.TrimSpace(k)
	if trimmed == "" || len(trimmed) > maxModelIDBytes || strings.ContainsAny(trimmed, "\x00\r\n") {
		return &GatewayError{
			Code:    ErrCodeInvalidConfig,
			Message: "Invalid model ID in model_exposure.",
			Status:  400,
		}
	}
	return nil
}

// GenerateAPIKey creates a CSPRNG 256-bit key prefixed with sk-lx-.
func GenerateAPIKey() (string, error) {
	buf := make([]byte, apiKeyRandomBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate unified gateway API key: %w", err)
	}
	return KeyPrefix + base64.RawURLEncoding.EncodeToString(buf), nil
}

// ValidateAPIKeyFormat enforces that a persisted or rotated key strictly obeys
// canonical sk-lx-<43-char-raw-base64url> encoding with zero whitespace, line
// breaks, padding, or non-canonical trailing bits.
func ValidateAPIKeyFormat(key string) error {
	if !strings.HasPrefix(key, KeyPrefix) {
		return errors.New("API key must use the sk-lx- prefix")
	}
	encoded := strings.TrimPrefix(key, KeyPrefix)
	if len(encoded) != apiKeyEncodedChars {
		return errors.New("API key must contain exactly 43 raw base64url characters after sk-lx-")
	}
	for i := 0; i < len(encoded); i++ {
		c := encoded[i]
		isValid := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !isValid {
			return errors.New("API key contains invalid characters")
		}
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(raw) != apiKeyRandomBytes {
		return errors.New("API key must contain 32 base64url-encoded random bytes")
	}
	if base64.RawURLEncoding.EncodeToString(raw) != encoded {
		return errors.New("API key is not in canonical raw base64url form")
	}
	return nil
}

// MaskAPIKey returns a safe display preview (e.g. sk-lx-ab12••••••••xy89).
func MaskAPIKey(key string) string {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" {
		return ""
	}
	if len(trimmed) <= 12 {
		return "••••••••"
	}
	return trimmed[:10] + "••••••••" + trimmed[len(trimmed)-4:]
}

func configPath(stateDir string) string {
	return filepath.Join(filepath.Clean(stateDir), ConfigFileName)
}

func secretPath(stateDir string) string {
	return filepath.Join(filepath.Clean(stateDir), SecretFileName)
}

func loadConfig(stateDir string) (Config, error) {
	cfg := DefaultConfig()
	if strings.TrimSpace(stateDir) == "" {
		return cfg, nil
	}
	raw, err := privatefs.ReadFile(configPath(stateDir), maxStateFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return cfg, nil
		}
		return cfg, err
	}
	var loaded Config
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return cfg, fmt.Errorf("decode %s: %w", ConfigFileName, err)
	}
	if loaded.Port == 0 {
		loaded.Port = DefaultPort
	}
	loaded.Schema = ConfigSchema
	if loaded.ModelExposure == nil {
		loaded.ModelExposure = map[string]bool{}
	}
	if err := loaded.Validate(); err != nil {
		return cfg, err
	}
	return loaded, nil
}

func saveConfig(stateDir string, cfg Config) error {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	cfg.Schema = ConfigSchema
	if cfg.ModelExposure == nil {
		cfg.ModelExposure = map[string]bool{}
	}
	encoded, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(configPath(stateDir), encoded, false)
}

// loadOrCreateSecret loads an existing owner-only (0600) secret file via
// privatefs and strictly validates its key format. If the file exists with
// unsafe ownership/permissions, symlink, or corrupt/invalid key format, it
// fails closed rather than silently regenerating or accepting a weak key.
func loadOrCreateSecret(stateDir string, now func() time.Time) (Secret, error) {
	if strings.TrimSpace(stateDir) != "" {
		raw, err := privatefs.ReadFile(secretPath(stateDir), maxStateFileBytes)
		if err == nil {
			var loaded Secret
			if jsonErr := json.Unmarshal(raw, &loaded); jsonErr != nil {
				return Secret{}, fmt.Errorf("decode %s: %w", SecretFileName, jsonErr)
			}
			if keyErr := ValidateAPIKeyFormat(loaded.APIKey); keyErr != nil {
				return Secret{}, fmt.Errorf("invalid %s: %w", SecretFileName, keyErr)
			}
			loaded.Schema = SecretSchema
			return loaded, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return Secret{}, fmt.Errorf("read %s: %w", SecretFileName, err)
		}
	}
	key, err := GenerateAPIKey()
	if err != nil {
		return Secret{}, err
	}
	sec := Secret{
		Schema:    SecretSchema,
		APIKey:    key,
		RotatedAt: now().UTC().Format(time.RFC3339),
	}
	if err := saveSecret(stateDir, sec); err != nil {
		return Secret{}, err
	}
	return sec, nil
}

func saveSecret(stateDir string, sec Secret) error {
	if err := ValidateAPIKeyFormat(sec.APIKey); err != nil {
		return err
	}
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	sec.Schema = SecretSchema
	encoded, err := json.MarshalIndent(sec, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(secretPath(stateDir), encoded, false)
}

// verifyDiskSecretMatches performs a read-only fail-closed check of the
// persisted secret file via privatefs (verifying 0600 permissions, ownership,
// non-symlink, canonical key format, and exact equality with expectedKey)
// before permitting any LAN listener bind, rebind, or Airgap restoration.
func verifyDiskSecretMatches(stateDir, expectedKey string) error {
	if err := ValidateAPIKeyFormat(expectedKey); err != nil {
		return &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "LAN sharing requires a valid API key.",
			Status:  400,
		}
	}
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	raw, err := privatefs.ReadFile(secretPath(stateDir), maxStateFileBytes)
	if err != nil {
		return &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: fmt.Sprintf("Refusing LAN sharing because secret file failed integrity check: %v", err),
			Status:  400,
		}
	}
	var loaded Secret
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "Refusing LAN sharing because secret file is unreadable.",
			Status:  400,
		}
	}
	if err := ValidateAPIKeyFormat(loaded.APIKey); err != nil {
		return &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "Refusing LAN sharing because persisted API key format is invalid.",
			Status:  400,
		}
	}
	if subtle.ConstantTimeCompare([]byte(loaded.APIKey), []byte(expectedKey)) != 1 {
		return &GatewayError{
			Code:    ErrCodeAuthRequiredForLAN,
			Message: "Refusing LAN sharing because persisted API key does not match active gateway key.",
			Status:  400,
		}
	}
	return nil
}

var virtualInterfacePrefixes = []string{
	"utun", "tun", "tap", "awdl", "llw", "bridge", "br-",
	"anpi", "docker", "veth", "virbr", "vmnet", "vmenet",
	"vboxnet", "cni", "podman", "wg", "tailscale",
}

func isVirtualOrNonLANInterface(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	for _, prefix := range virtualInterfacePrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

// isBenchmarkOrProxyTunIPv4 rejects RFC 2544 198.18.0.0/15 addresses commonly
// assigned by local proxy TUN adapters (FlClash, Clash/Mihomo, Surge).
func isBenchmarkOrProxyTunIPv4(addr netip.Addr) bool {
	return addr.Is4() && benchmarkProxyTunPrefix.Contains(addr)
}

// isTailscaleIPv4 matches RFC 6598 CGNAT space (100.64.0.0/10).
func isTailscaleIPv4(addr netip.Addr) bool {
	return addr.Is4() && tailscaleCGNATPrefix.Contains(addr)
}

// isIPv6ULA matches fc00::/7 Unique Local Addresses.
func isIPv6ULA(addr netip.Addr) bool {
	return addr.Is6() && ipv6ULAPrefix.Contains(addr)
}

// DiscoverLANAddresses returns clean physical RFC1918 LAN IPv4 addresses (plus
// Tailscale CGNAT addresses when present), excluding loopback, link-local,
// virtual container/VM bridges, and proxy TUN fake-IP ranges.
func DiscoverLANAddresses() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	lanSet := make(map[string]struct{})
	tailscaleSet := make(map[string]struct{})
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, addrErr := iface.Addrs()
		if addrErr != nil {
			continue
		}
		virtual := isVirtualOrNonLANInterface(iface.Name)
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			addr, ok := netip.AddrFromSlice(ip)
			if !ok {
				continue
			}
			addr = addr.Unmap()
			if !addr.Is4() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsMulticast() || isBenchmarkOrProxyTunIPv4(addr) {
				continue
			}
			if isTailscaleIPv4(addr) {
				tailscaleSet[addr.String()] = struct{}{}
				continue
			}
			if virtual {
				continue
			}
			if addr.IsPrivate() {
				lanSet[addr.String()] = struct{}{}
			}
		}
	}
	lan := make([]string, 0, len(lanSet))
	for ip := range lanSet {
		lan = append(lan, ip)
	}
	sort.Strings(lan)
	ts := make([]string, 0, len(tailscaleSet))
	for ip := range tailscaleSet {
		ts = append(ts, ip)
	}
	sort.Strings(ts)
	return append(lan, ts...)
}

// Package unifiedgateway exposes LingerX's locally deployed models over a
// unified local HTTP API supporting OpenAI Chat Completions, OpenAI Responses,
// and Anthropic Messages protocols with zero-trust authentication, Airgap
// compliance, per-model concurrency protection, and network activity auditing.
package unifiedgateway

import (
	"crypto/rand"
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
	// MinPort and MaxPort bound configurable non-privileged TCP ports.
	MinPort = 1024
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

	apiKeyRandomBytes = 32
	maxStateFileBytes = 256 << 10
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

// Validate checks port bounds and idle unload constraints.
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

// MaskAPIKey returns a safe display preview (e.g. sk-lx-ab12••••••xy89).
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
	raw, err := readOwnerRegularFile(configPath(stateDir), maxStateFileBytes)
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
	if err := privatefs.EnsureDir(stateDir); err != nil {
		return err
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
	return writePrivateAtomic(configPath(stateDir), encoded)
}

func loadOrCreateSecret(stateDir string, now func() time.Time) (Secret, error) {
	if strings.TrimSpace(stateDir) != "" {
		raw, err := readOwnerRegularFile(secretPath(stateDir), maxStateFileBytes)
		if err == nil {
			var loaded Secret
			if jsonErr := json.Unmarshal(raw, &loaded); jsonErr == nil && strings.TrimSpace(loaded.APIKey) != "" {
				loaded.Schema = SecretSchema
				return loaded, nil
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return Secret{}, err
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
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	if err := privatefs.EnsureDir(stateDir); err != nil {
		return err
	}
	sec.Schema = SecretSchema
	encoded, err := json.MarshalIndent(sec, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writePrivateAtomic(secretPath(stateDir), encoded)
}

func readOwnerRegularFile(path string, maxBytes int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("refusing non-regular file %s", filepath.Base(path))
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("state file %s exceeds size limit", filepath.Base(path))
	}
	return os.ReadFile(path)
}

func writePrivateAtomic(target string, data []byte) error {
	dir := filepath.Dir(target)
	if err := privatefs.EnsureDir(dir); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(target)+".*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	cleanup = false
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
	if !addr.Is4() {
		return false
	}
	b := addr.As4()
	return b[0] == 198 && (b[1] == 18 || b[1] == 19)
}

// isTailscaleIPv4 matches RFC 6598 CGNAT space (100.64.0.0/10).
func isTailscaleIPv4(addr netip.Addr) bool {
	if !addr.Is4() {
		return false
	}
	b := addr.As4()
	return b[0] == 100 && b[1] >= 64 && b[1] <= 127
}

// isIPv6ULA matches fc00::/7 Unique Local Addresses.
func isIPv6ULA(addr netip.Addr) bool {
	if !addr.Is6() {
		return false
	}
	b := addr.As16()
	return (b[0] & 0xfe) == 0xfc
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

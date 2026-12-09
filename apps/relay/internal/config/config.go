// Package config reads the Relay's environment once at startup.
package config

import (
	"bytes"
	"crypto/ed25519"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// APNsConfig holds direct Apple Push Notification service credentials.
type APNsConfig struct {
	// KeyID is the Apple Developer APNs Auth Key ID ("kid").
	KeyID string
	// TeamID is the Apple Developer Team ID ("iss").
	TeamID string
	// BundleID is the iOS app bundle identifier sent as apns-topic.
	BundleID string
	// PrivateKeyPEM is the PEM-encoded P-256 private key (.p8 contents).
	PrivateKeyPEM []byte
	// Sandbox targets api.sandbox.push.apple.com instead of production.
	Sandbox bool
}

// FCMConfig holds direct Firebase Cloud Messaging HTTP v1 credentials.
type FCMConfig struct {
	// ProjectID is the Firebase / Google Cloud project identifier.
	ProjectID string
	// ClientEmail is the Google Service Account email ("iss").
	ClientEmail string
	// PrivateKeyPEM is the PEM-encoded RSA private key from the Service Account.
	PrivateKeyPEM []byte
}

// Config holds the Relay's typed settings.
type Config struct {
	// HTTPAddress is the TCP address the HTTP server listens on.
	HTTPAddress string
	// TrustedProxies lists the networks whose X-Forwarded-For header is
	// believed when the Relay picks the client address for rate limits.
	TrustedProxies []netip.Prefix
	// PushSealKey turns the Push Service on when set (32 bytes in base64).
	// At least one delivery backend (Expo, APNs, or FCM) must be configured
	// alongside it.
	PushSealKey []byte
	// PushExpoAccessToken authenticates sends to Expo with enhanced push
	// security on.
	PushExpoAccessToken string
	// PushExpoURL is Expo's push endpoint.
	PushExpoURL string
	// PushAPNs optionally enables direct HTTP/2 APNs delivery for iOS tokens.
	PushAPNs *APNsConfig
	// PushFCM optionally enables direct HTTP v1 FCM delivery for Android tokens.
	PushFCM *FCMConfig
	// ConnectorIngressKey turns the External Channel Connector Ingress on
	// when set (32 bytes in base64). Self-hosted deployments may set it to
	// receive Slack/GitHub/Linear webhooks over outbound tunnels.
	ConnectorIngressKey []byte
	// TLSCertFile and TLSKeyFile enable native TLS termination (TLS >= 1.2)
	// on HTTPAddress when both are set.
	TLSCertFile string
	TLSKeyFile  string
	// IdentityPrivateKey is the optional persistent Ed25519 private key loaded
	// from RELAY_IDENTITY_KEY_FILE (mode 0600 or 0400) used to sign host
	// control-link challenges.
	IdentityPrivateKey ed25519.PrivateKey
}

// TLSEnabled reports whether native TLS termination is configured.
func (c Config) TLSEnabled() bool {
	return c.TLSCertFile != "" && c.TLSKeyFile != ""
}

const (
	defaultHTTPAddress     = "0.0.0.0:8090"
	defaultPushExpoURL     = "https://exp.host/--/api/v2/push/send"
	maxPrivateKeyFileBytes = 64 << 10
)

// Load reads the RELAY_* environment.
func Load() (Config, error) {
	cfg := Config{HTTPAddress: strings.TrimSpace(os.Getenv("RELAY_HTTP_ADDRESS"))}
	if cfg.HTTPAddress == "" {
		cfg.HTTPAddress = defaultHTTPAddress
	}
	proxies, err := ParseTrustedProxies(os.Getenv("RELAY_TRUSTED_PROXIES"))
	if err != nil {
		return Config{}, err
	}
	cfg.TrustedProxies = proxies
	if raw := strings.TrimSpace(os.Getenv("RELAY_PUSH_SEAL_KEY")); raw != "" {
		key, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(key) != 32 {
			return Config{}, fmt.Errorf("RELAY_PUSH_SEAL_KEY must be 32 bytes in base64")
		}
		cfg.PushSealKey = key
		cfg.PushExpoAccessToken = strings.TrimSpace(os.Getenv("RELAY_PUSH_EXPO_ACCESS_TOKEN"))
		apnsCfg, err := loadAPNsConfig()
		if err != nil {
			return Config{}, err
		}
		cfg.PushAPNs = apnsCfg
		fcmCfg, err := loadFCMConfig()
		if err != nil {
			return Config{}, err
		}
		cfg.PushFCM = fcmCfg
		if cfg.PushExpoAccessToken == "" && cfg.PushAPNs == nil && cfg.PushFCM == nil {
			return Config{}, fmt.Errorf("at least one push backend is required when RELAY_PUSH_SEAL_KEY is set (RELAY_PUSH_EXPO_ACCESS_TOKEN, RELAY_APNS_*, or RELAY_FCM_*)")
		}
	}
	cfg.PushExpoURL = strings.TrimSpace(os.Getenv("RELAY_PUSH_EXPO_URL"))
	if cfg.PushExpoURL == "" {
		cfg.PushExpoURL = defaultPushExpoURL
	}
	if raw := strings.TrimSpace(os.Getenv("RELAY_CONNECTOR_INGRESS_SECRET")); raw != "" {
		key, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(key) != 32 {
			return Config{}, fmt.Errorf("RELAY_CONNECTOR_INGRESS_SECRET must be 32 bytes in base64")
		}
		cfg.ConnectorIngressKey = key
	}
	certFile := strings.TrimSpace(os.Getenv("RELAY_TLS_CERT_FILE"))
	keyFile := strings.TrimSpace(os.Getenv("RELAY_TLS_KEY_FILE"))
	if (certFile == "") != (keyFile == "") {
		return Config{}, fmt.Errorf("RELAY_TLS_CERT_FILE and RELAY_TLS_KEY_FILE must both be set")
	}
	if certFile != "" {
		cleanCert := filepath.Clean(certFile)
		cleanKey := filepath.Clean(keyFile)
		if _, err := tls.LoadX509KeyPair(cleanCert, cleanKey); err != nil {
			return Config{}, fmt.Errorf("load RELAY_TLS_CERT_FILE/RELAY_TLS_KEY_FILE: %w", err)
		}
		cfg.TLSCertFile = cleanCert
		cfg.TLSKeyFile = cleanKey
	}
	if idKeyFile := strings.TrimSpace(os.Getenv("RELAY_IDENTITY_KEY_FILE")); idKeyFile != "" {
		idKey, err := loadIdentityKeyFile(idKeyFile)
		if err != nil {
			return Config{}, err
		}
		cfg.IdentityPrivateKey = idKey
	}
	return cfg, nil
}

func loadIdentityKeyFile(path string) (ed25519.PrivateKey, error) {
	cleanPath := filepath.Clean(path)
	f, err := os.Open(cleanPath) //nolint:gosec // operator-configured identity key file path from environment
	if err != nil {
		return nil, fmt.Errorf("open RELAY_IDENTITY_KEY_FILE: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat RELAY_IDENTITY_KEY_FILE: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("RELAY_IDENTITY_KEY_FILE %q must be a regular file", cleanPath)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("RELAY_IDENTITY_KEY_FILE %q has insecure permissions %04o; require 0600 or 0400", cleanPath, info.Mode().Perm())
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxPrivateKeyFileBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read RELAY_IDENTITY_KEY_FILE: %w", err)
	}
	if len(raw) > maxPrivateKeyFileBytes {
		return nil, fmt.Errorf("RELAY_IDENTITY_KEY_FILE exceeds %d bytes", maxPrivateKeyFileBytes)
	}
	key, err := parseEd25519PrivateKey(raw)
	if err != nil {
		return nil, fmt.Errorf("parse RELAY_IDENTITY_KEY_FILE: %w", err)
	}
	return key, nil
}

func parseEd25519PrivateKey(raw []byte) (ed25519.PrivateKey, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("key file is empty")
	}
	if block, _ := pem.Decode(trimmed); block != nil {
		parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("parse PKCS#8 private key: %w", err)
		}
		key, ok := parsed.(ed25519.PrivateKey)
		if !ok || len(key) != ed25519.PrivateKeySize {
			return nil, fmt.Errorf("PKCS#8 private key is not Ed25519")
		}
		return append(ed25519.PrivateKey(nil), key...), nil
	}
	text := string(trimmed)
	for _, decode := range []func(string) ([]byte, error){
		base64.RawURLEncoding.DecodeString,
		base64.StdEncoding.DecodeString,
		hex.DecodeString,
	} {
		decoded, err := decode(text)
		if err != nil {
			continue
		}
		switch len(decoded) {
		case ed25519.SeedSize:
			return ed25519.NewKeyFromSeed(decoded), nil
		case ed25519.PrivateKeySize:
			derived := ed25519.NewKeyFromSeed(decoded[:ed25519.SeedSize])
			if subtle.ConstantTimeCompare(decoded[ed25519.SeedSize:], derived[ed25519.SeedSize:]) != 1 {
				return nil, fmt.Errorf("invalid Ed25519 private key: public key half does not match seed")
			}
			return derived, nil
		}
	}
	return nil, fmt.Errorf("unsupported Ed25519 private key format (expected PKCS#8 PEM, base64url/base64, or hex)")
}

func loadAPNsConfig() (*APNsConfig, error) {
	keyID := strings.TrimSpace(os.Getenv("RELAY_APNS_KEY_ID"))
	teamID := strings.TrimSpace(os.Getenv("RELAY_APNS_TEAM_ID"))
	bundleID := strings.TrimSpace(os.Getenv("RELAY_APNS_BUNDLE_ID"))
	keyPEMRaw := os.Getenv("RELAY_APNS_PRIVATE_KEY_PEM")
	keyFile := strings.TrimSpace(os.Getenv("RELAY_APNS_PRIVATE_KEY_FILE"))
	sandboxRaw := strings.TrimSpace(os.Getenv("RELAY_APNS_SANDBOX"))

	sandbox := false
	if sandboxRaw != "" {
		parsed, err := strconv.ParseBool(sandboxRaw)
		if err != nil {
			return nil, fmt.Errorf("RELAY_APNS_SANDBOX must be a boolean")
		}
		sandbox = parsed
	}

	anySet := keyID != "" || teamID != "" || bundleID != "" ||
		strings.TrimSpace(keyPEMRaw) != "" || keyFile != "" || sandbox
	if !anySet {
		return nil, nil
	}
	if keyID == "" {
		return nil, fmt.Errorf("RELAY_APNS_KEY_ID is required when APNs push is configured")
	}
	if teamID == "" {
		return nil, fmt.Errorf("RELAY_APNS_TEAM_ID is required when APNs push is configured")
	}
	if bundleID == "" {
		return nil, fmt.Errorf("RELAY_APNS_BUNDLE_ID is required when APNs push is configured")
	}
	pemBytes, err := resolvePrivateKeyPEM("RELAY_APNS_PRIVATE_KEY_PEM", keyPEMRaw, "RELAY_APNS_PRIVATE_KEY_FILE", keyFile)
	if err != nil {
		return nil, err
	}
	return &APNsConfig{
		KeyID:         keyID,
		TeamID:        teamID,
		BundleID:      bundleID,
		PrivateKeyPEM: pemBytes,
		Sandbox:       sandbox,
	}, nil
}

func loadFCMConfig() (*FCMConfig, error) {
	projectID := strings.TrimSpace(os.Getenv("RELAY_FCM_PROJECT_ID"))
	clientEmail := strings.TrimSpace(os.Getenv("RELAY_FCM_CLIENT_EMAIL"))
	keyPEMRaw := os.Getenv("RELAY_FCM_PRIVATE_KEY_PEM")
	keyFile := strings.TrimSpace(os.Getenv("RELAY_FCM_PRIVATE_KEY_FILE"))

	anySet := projectID != "" || clientEmail != "" ||
		strings.TrimSpace(keyPEMRaw) != "" || keyFile != ""
	if !anySet {
		return nil, nil
	}
	if projectID == "" {
		return nil, fmt.Errorf("RELAY_FCM_PROJECT_ID is required when FCM push is configured")
	}
	if clientEmail == "" {
		return nil, fmt.Errorf("RELAY_FCM_CLIENT_EMAIL is required when FCM push is configured")
	}
	pemBytes, err := resolvePrivateKeyPEM("RELAY_FCM_PRIVATE_KEY_PEM", keyPEMRaw, "RELAY_FCM_PRIVATE_KEY_FILE", keyFile)
	if err != nil {
		return nil, err
	}
	return &FCMConfig{
		ProjectID:     projectID,
		ClientEmail:   clientEmail,
		PrivateKeyPEM: pemBytes,
	}, nil
}

func resolvePrivateKeyPEM(pemEnv, pemRaw, fileEnv, filePath string) ([]byte, error) {
	trimmedPEM := strings.TrimSpace(pemRaw)
	if trimmedPEM != "" && filePath != "" {
		return nil, fmt.Errorf("%s and %s cannot both be set", pemEnv, fileEnv)
	}
	if trimmedPEM != "" {
		return []byte(normalizePEMEnv(trimmedPEM)), nil
	}
	if filePath != "" {
		cleanPath := filepath.Clean(filePath)
		f, err := os.Open(cleanPath) //nolint:gosec // G703: operator-configured private key file path from environment
		if err != nil {
			return nil, fmt.Errorf("open %s: %w", fileEnv, err)
		}
		defer f.Close()
		raw, err := io.ReadAll(io.LimitReader(f, maxPrivateKeyFileBytes+1))
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", fileEnv, err)
		}
		if len(raw) > maxPrivateKeyFileBytes {
			return nil, fmt.Errorf("%s exceeds %d bytes", fileEnv, maxPrivateKeyFileBytes)
		}
		if len(bytes.TrimSpace(raw)) == 0 {
			return nil, fmt.Errorf("%s is empty", fileEnv)
		}
		return raw, nil
	}
	return nil, fmt.Errorf("%s or %s is required", pemEnv, fileEnv)
}

func normalizePEMEnv(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	if !strings.Contains(normalized, "\n") && strings.Contains(normalized, `\n`) {
		normalized = strings.ReplaceAll(normalized, `\n`, "\n")
	}
	return normalized
}

// ParseTrustedProxies parses a comma-separated list of CIDR prefixes or bare
// IP addresses; a bare address trusts only that host.
func ParseTrustedProxies(raw string) ([]netip.Prefix, error) {
	prefixes := []netip.Prefix{}
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		if strings.Contains(item, "/") {
			prefix, err := netip.ParsePrefix(item)
			if err != nil {
				return nil, fmt.Errorf("RELAY_TRUSTED_PROXIES: %w", err)
			}
			prefixes = append(prefixes, prefix.Masked())
			continue
		}
		addr, err := netip.ParseAddr(item)
		if err != nil {
			return nil, fmt.Errorf("RELAY_TRUSTED_PROXIES: %w", err)
		}
		addr = addr.Unmap()
		prefixes = append(prefixes, netip.PrefixFrom(addr, addr.BitLen()))
	}
	return prefixes, nil
}

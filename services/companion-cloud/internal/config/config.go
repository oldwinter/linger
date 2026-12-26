package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	// ModeSelfHosted runs as a single binary backed by SQLite and local disk storage.
	ModeSelfHosted = "self-hosted"
	// ModeCloud runs against PostgreSQL and local or S3-compatible object storage.
	ModeCloud = "cloud"

	// Unlimited marks an unbounded quota dimension.
	Unlimited int64 = -1

	PlanFree          = "free"
	PlanCompanionSync = "companion_sync"
	PlanCompanionPro  = "companion_pro"
	PlanSelfHosted    = "self_hosted"

	BlobBackendLocal = "local"
	BlobBackendS3    = "s3"

	DefaultGraceDays = 14

	// MaxSubscriptionPeriodHorizon bounds the furthest current_period_end
	// accepted from a billing webhook or honored during cloud enforcement
	// (annual plan plus renewal buffer; rejects far-future timestamps such as 2999).
	MaxSubscriptionPeriodHorizon = 400 * 24 * time.Hour

	// MaxGracePeriod caps the maximum offline/billing grace window beyond a
	// subscription period end (or row update timestamp when period has elapsed).
	MaxGracePeriod = 30 * 24 * time.Hour
)

// EffectiveGracePeriod returns grace bounded to (0, MaxGracePeriod], falling
// back to DefaultGraceDays when unset or non-positive.
func EffectiveGracePeriod(grace time.Duration) time.Duration {
	if grace <= 0 {
		grace = DefaultGraceDays * 24 * time.Hour
	}
	if grace > MaxGracePeriod {
		return MaxGracePeriod
	}
	return grace
}

// PlanQuota defines resource limits and feature gates for a subscription tier.
// Negative values (-1) represent unlimited allowance.
type PlanQuota struct {
	Plan              string   `json:"plan"`
	StorageQuotaBytes int64    `json:"sync_storage_bytes"`
	MaxDevices        int      `json:"max_devices"`
	HistoryDays       int      `json:"snapshot_retention_days"`
	MaxGardens        int      `json:"max_gardens"`
	RelayEnabled      bool     `json:"relay_enabled"`
	CustomDomain      bool     `json:"custom_domain"`
	Features          []string `json:"features"`
}

// DefaultQuotas returns the standard tier quota table.
func DefaultQuotas() map[string]PlanQuota {
	const gb = int64(1024 * 1024 * 1024)
	const mb = int64(1024 * 1024)
	return map[string]PlanQuota{
		PlanFree: {
			Plan:              PlanFree,
			StorageQuotaBytes: 100 * mb,
			MaxDevices:        2,
			HistoryDays:       7,
			MaxGardens:        0,
			RelayEnabled:      true,
			CustomDomain:      false,
			Features:          []string{"e2ee_sync", "zero_config_relay"},
		},
		PlanCompanionSync: {
			Plan:              PlanCompanionSync,
			StorageQuotaBytes: 10 * gb,
			MaxDevices:        5,
			HistoryDays:       90,
			MaxGardens:        0,
			RelayEnabled:      true,
			CustomDomain:      false,
			Features:          []string{"e2ee_sync", "zero_config_relay"},
		},
		PlanCompanionPro: {
			Plan:              PlanCompanionPro,
			StorageQuotaBytes: 50 * gb,
			MaxDevices:        10,
			HistoryDays:       365,
			MaxGardens:        3,
			RelayEnabled:      true,
			CustomDomain:      true,
			Features:          []string{"custom_domain", "e2ee_sync", "public_garden_host", "zero_config_relay"},
		},
		PlanSelfHosted: {
			Plan:              PlanSelfHosted,
			StorageQuotaBytes: Unlimited,
			MaxDevices:        int(Unlimited),
			HistoryDays:       int(Unlimited),
			MaxGardens:        int(Unlimited),
			RelayEnabled:      true,
			CustomDomain:      true,
			Features:          []string{"custom_domain", "e2ee_sync", "public_garden_host", "zero_config_relay"},
		},
	}
}

// S3Config holds settings for an S3- or Cloudflare R2-compatible blob store.
type S3Config struct {
	Endpoint        string
	Region          string
	Bucket          string
	Prefix          string
	AccessKeyID     string
	SecretAccessKey string
	ForcePathStyle  bool
	MaxBlobBytes    int64
}

// BillingConfig holds provider credentials and product-to-plan mappings.
type BillingConfig struct {
	DefaultProvider          string
	LemonSqueezyAPIKey       string
	LemonSqueezyStoreID      string
	LemonSqueezyWebhookKey   string
	LemonSqueezyVariantPlans map[string]string
	PaddleAPIKey             string
	PaddleWebhookSecret      string
	PaddlePricePlans         map[string]string
	StripeSecretKey          string
	StripeWebhookSecret      string
	StripePricePlans         map[string]string
	CheckoutSuccessURL       string
	CheckoutCancelURL        string
}

// Config contains runtime settings for companion-cloud.
type Config struct {
	Mode              string
	ListenAddr        string
	PublicURL         string
	DataDir           string
	DatabaseURL       string
	BlobBackend       string
	S3                S3Config
	Issuer            string
	SigningKeyFile    string
	SigningKeysEnv    string
	RelayKeyFile      string
	RelayKeyEnv       string
	RelayPublicHost   string
	RelayPublicURL    string
	RelaySPKIPins     []string
	RelayRequireToken bool
	GardenBaseDomain  string
	DNSResolverAddr   string
	MaxBlobBytes      int64
	MaxGardenZipBytes int64
	GracePeriod       time.Duration
	TokenTTL          time.Duration
	TrustProxyHeaders bool
	Quotas            map[string]PlanQuota
	Billing           BillingConfig
}

// DefaultConfig returns sensible defaults for local self-hosted execution.
func DefaultConfig() Config {
	return Config{
		Mode:              ModeSelfHosted,
		ListenAddr:        ":8080",
		PublicURL:         "http://localhost:8080",
		DataDir:           "./data",
		BlobBackend:       BlobBackendLocal,
		Issuer:            "companion-cloud",
		MaxBlobBytes:      64 * 1024 * 1024,
		MaxGardenZipBytes: 64 * 1024 * 1024,
		GracePeriod:       DefaultGraceDays * 24 * time.Hour,
		TokenTTL:          24 * time.Hour,
		Quotas:            DefaultQuotas(),
		Billing: BillingConfig{
			DefaultProvider:          "self_hosted",
			LemonSqueezyVariantPlans: map[string]string{},
			PaddlePricePlans:         map[string]string{},
			StripePricePlans:         map[string]string{},
		},
	}
}

// LoadFromEnv populates Config from environment variables overlaid on defaults.
func LoadFromEnv() Config {
	cfg := DefaultConfig()
	if v := envStr("COMPANION_MODE"); v != "" {
		cfg.Mode = strings.ToLower(v)
	}
	if v := envStr("COMPANION_LISTEN_ADDR"); v != "" {
		cfg.ListenAddr = v
	}
	if v := envStr("COMPANION_PUBLIC_URL"); v != "" {
		cfg.PublicURL = strings.TrimRight(v, "/")
	}
	if v := envStr("COMPANION_DATA_DIR"); v != "" {
		cfg.DataDir = v
	}
	if v := envStr("COMPANION_DATABASE_URL"); v != "" {
		cfg.DatabaseURL = v
	}
	if v := envStr("COMPANION_BLOB_BACKEND"); v != "" {
		cfg.BlobBackend = strings.ToLower(v)
	}
	cfg.S3 = S3Config{
		Endpoint:        envStr("COMPANION_S3_ENDPOINT"),
		Region:          envStrOr("COMPANION_S3_REGION", "auto"),
		Bucket:          envStr("COMPANION_S3_BUCKET"),
		Prefix:          envStr("COMPANION_S3_PREFIX"),
		AccessKeyID:     envStr("COMPANION_S3_ACCESS_KEY_ID"),
		SecretAccessKey: envStr("COMPANION_S3_SECRET_ACCESS_KEY"),
		ForcePathStyle:  envBool("COMPANION_S3_FORCE_PATH_STYLE", true),
	}
	if v := envStr("COMPANION_ISSUER"); v != "" {
		cfg.Issuer = v
	}
	cfg.SigningKeyFile = envStr("COMPANION_SIGNING_KEY_FILE")
	cfg.SigningKeysEnv = envStr("COMPANION_SIGNING_KEYS")
	cfg.RelayKeyFile = envStr("COMPANION_RELAY_KEY_FILE")
	cfg.RelayKeyEnv = envStr("COMPANION_RELAY_IDENTITY_KEY")
	cfg.RelayPublicHost = envStr("COMPANION_RELAY_PUBLIC_HOST")
	cfg.RelayPublicURL = strings.TrimRight(envStr("COMPANION_RELAY_PUBLIC_URL"), "/")
	cfg.RelaySPKIPins = parseCSVList(envStr("COMPANION_RELAY_SPKI_PINS"))
	cfg.RelayRequireToken = envBool("COMPANION_RELAY_REQUIRE_ENTITLEMENT", false)
	cfg.GardenBaseDomain = strings.ToLower(envStr("COMPANION_GARDEN_BASE_DOMAIN"))
	cfg.DNSResolverAddr = envStr("COMPANION_DNS_RESOLVER")
	cfg.TrustProxyHeaders = envBool("COMPANION_TRUST_PROXY_HEADERS", false)

	if v := envInt64("COMPANION_MAX_BLOB_BYTES"); v > 0 {
		cfg.MaxBlobBytes = v
	}
	if cfg.S3.MaxBlobBytes <= 0 {
		cfg.S3.MaxBlobBytes = cfg.MaxBlobBytes
	}
	if v := envInt64("COMPANION_MAX_GARDEN_BYTES"); v > 0 {
		cfg.MaxGardenZipBytes = v
	}
	if days := envInt64("COMPANION_GRACE_DAYS"); days > 0 {
		cfg.GracePeriod = time.Duration(days) * 24 * time.Hour
	}

	cfg.Billing.DefaultProvider = envStrOr("COMPANION_BILLING_PROVIDER", defaultBillingProviderForMode(cfg.Mode))
	cfg.Billing.LemonSqueezyAPIKey = envStr("COMPANION_LEMON_SQUEEZY_API_KEY")
	cfg.Billing.LemonSqueezyStoreID = envStr("COMPANION_LEMON_SQUEEZY_STORE_ID")
	cfg.Billing.LemonSqueezyWebhookKey = envStr("COMPANION_LEMON_SQUEEZY_WEBHOOK_SECRET")
	cfg.Billing.LemonSqueezyVariantPlans = parseKeyMap(envStr("COMPANION_LEMON_SQUEEZY_VARIANT_PLANS"))
	cfg.Billing.PaddleAPIKey = envStr("COMPANION_PADDLE_API_KEY")
	cfg.Billing.PaddleWebhookSecret = envStr("COMPANION_PADDLE_WEBHOOK_SECRET")
	cfg.Billing.PaddlePricePlans = parseKeyMap(envStr("COMPANION_PADDLE_PRICE_PLANS"))
	cfg.Billing.StripeSecretKey = envStr("COMPANION_STRIPE_SECRET_KEY")
	cfg.Billing.StripeWebhookSecret = envStr("COMPANION_STRIPE_WEBHOOK_SECRET")
	cfg.Billing.StripePricePlans = parseKeyMap(envStr("COMPANION_STRIPE_PRICE_PLANS"))
	cfg.Billing.CheckoutSuccessURL = envStrOr("COMPANION_CHECKOUT_SUCCESS_URL", cfg.PublicURL+"/billing/success")
	cfg.Billing.CheckoutCancelURL = envStrOr("COMPANION_CHECKOUT_CANCEL_URL", cfg.PublicURL+"/billing/cancel")

	return cfg
}

// Validate checks invariants and fills derived defaults.
func (c *Config) Validate() error {
	c.Mode = strings.ToLower(strings.TrimSpace(c.Mode))
	switch c.Mode {
	case ModeSelfHosted, ModeCloud:
	default:
		return fmt.Errorf("invalid mode %q: must be %q or %q", c.Mode, ModeSelfHosted, ModeCloud)
	}
	if strings.TrimSpace(c.ListenAddr) == "" {
		c.ListenAddr = ":8080"
	}
	if strings.TrimSpace(c.DataDir) == "" {
		c.DataDir = "./data"
	}
	if c.Mode == ModeSelfHosted && strings.TrimSpace(c.DatabaseURL) == "" {
		c.DatabaseURL = "sqlite://" + filepath.Join(c.DataDir, "companion.db")
	}
	if c.Mode == ModeCloud && strings.TrimSpace(c.DatabaseURL) == "" {
		return errors.New("cloud mode requires --database-url or COMPANION_DATABASE_URL (postgres://...)")
	}
	if strings.TrimSpace(c.BlobBackend) == "" {
		c.BlobBackend = BlobBackendLocal
	}
	switch c.BlobBackend {
	case BlobBackendLocal:
	case BlobBackendS3:
		if c.S3.Endpoint == "" || c.S3.Bucket == "" || c.S3.AccessKeyID == "" || c.S3.SecretAccessKey == "" {
			return errors.New("s3 blob backend requires endpoint, bucket, access key id, and secret access key")
		}
	default:
		return fmt.Errorf("unsupported blob backend %q", c.BlobBackend)
	}
	if c.SigningKeyFile == "" && c.SigningKeysEnv == "" {
		c.SigningKeyFile = filepath.Join(c.DataDir, "keys", "entitlement-keys.json")
	}
	if c.RelayKeyFile == "" && c.RelayKeyEnv == "" {
		c.RelayKeyFile = filepath.Join(c.DataDir, "keys", "relay-identity.key")
	}
	if len(c.Quotas) == 0 {
		c.Quotas = DefaultQuotas()
	}
	c.GracePeriod = EffectiveGracePeriod(c.GracePeriod)
	if c.TokenTTL <= 0 {
		c.TokenTTL = 24 * time.Hour
	}
	if c.MaxBlobBytes <= 0 {
		c.MaxBlobBytes = 64 * 1024 * 1024
	}
	if c.S3.MaxBlobBytes <= 0 {
		c.S3.MaxBlobBytes = c.MaxBlobBytes
	}
	if c.MaxGardenZipBytes <= 0 {
		c.MaxGardenZipBytes = 64 * 1024 * 1024
	}
	if c.Billing.DefaultProvider == "" {
		c.Billing.DefaultProvider = defaultBillingProviderForMode(c.Mode)
	}
	return nil
}

// QuotaFor returns the PlanQuota for a given plan name, falling back to free
// (or self_hosted in self-hosted mode).
func (c Config) QuotaFor(plan string) PlanQuota {
	quotas := c.Quotas
	if len(quotas) == 0 {
		quotas = DefaultQuotas()
	}
	if c.Mode == ModeSelfHosted {
		if q, ok := quotas[PlanSelfHosted]; ok {
			return q
		}
	}
	if q, ok := quotas[plan]; ok {
		return q
	}
	if q, ok := quotas[PlanFree]; ok {
		return q
	}
	return DefaultQuotas()[PlanFree]
}

// IsValidPlan reports whether plan is a known tier name.
func IsValidPlan(plan string) bool {
	switch plan {
	case PlanFree, PlanCompanionSync, PlanCompanionPro, PlanSelfHosted:
		return true
	default:
		return false
	}
}

func defaultBillingProviderForMode(mode string) string {
	if mode == ModeSelfHosted {
		return "self_hosted"
	}
	return "redeem_code"
}

func envStr(key string) string {
	return strings.TrimSpace(os.Getenv(key))
}

func envStrOr(key, fallback string) string {
	if v := envStr(key); v != "" {
		return v
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	v := strings.ToLower(envStr(key))
	if v == "" {
		return fallback
	}
	switch v {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func envInt64(key string) int64 {
	v := envStr(key)
	if v == "" {
		return 0
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return 0
	}
	return n
}

func parseCSVList(raw string) []string {
	if raw == "" {
		return nil
	}
	var out []string
	for _, item := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(item); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func parseKeyMap(raw string) map[string]string {
	out := map[string]string{}
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		k, v, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if k != "" && v != "" {
			out[k] = v
		}
	}
	return out
}

// Package license implements offline Ed25519 enterprise license signing,
// verification, graceful-degradation evaluation, monotonic clock rollback
// detection, and compliance audit hash-chain verification for LingerX.
package license

import (
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// EnvelopeVersionV1 identifies the offline signed license envelope format.
	EnvelopeVersionV1 = "lingerx.license/v1"
	// PayloadSchemaV1 identifies the signed license payload schema.
	PayloadSchemaV1 = "lingerx.license.payload/v1"
	// DefaultCommunitySeatCap is the default seat limit in enterprise mode without a commercial license.
	DefaultCommunitySeatCap = 5
	// DefaultGracePeriodDays is the default grace window after license expiration.
	DefaultGracePeriodDays = 14
	// DefaultClockRollbackThreshold is the backward clock jump threshold that raises an audit warning.
	DefaultClockRollbackThreshold = 24 * time.Hour
	// MaxGracePeriodDays caps the configured grace period in license payloads.
	MaxGracePeriodDays = 365
)

// Sentinel errors returned by license parsing, verification, and enforcement.
var (
	ErrMalformedEnvelope          = errors.New("malformed license envelope")
	ErrUnsupportedEnvelopeVersion = errors.New("unsupported license envelope version")
	ErrUnknownKeyID               = errors.New("unknown license signing key_id")
	ErrInvalidSignature           = errors.New("invalid license signature")
	ErrMalformedPayload           = errors.New("malformed license payload")
	ErrFingerprintMismatch        = errors.New("license deployment fingerprint mismatch")
	ErrLicenseNotYetValid         = errors.New("license is not yet valid")
	ErrLicenseExpiredReadOnly     = errors.New("license expired and deployment is in read-only mode")
	ErrSeatCapExceeded            = errors.New("enterprise seat cap exceeded")
	ErrInferenceNodeCapExceeded   = errors.New("enterprise inference node cap exceeded")
	ErrModuleNotLicensed          = errors.New("enterprise module is not licensed")
	ErrInvalidPublicKey           = errors.New("invalid Ed25519 public key")
	ErrInvalidPrivateKey          = errors.New("invalid Ed25519 private key")
)

// Edition identifies the licensed product tier.
type Edition string

const (
	// EditionCommunity is the unlicensed on-premises community tier.
	EditionCommunity Edition = "community"
	// EditionTeam is the commercial team tier.
	EditionTeam Edition = "team"
	// EditionEnterprise is the full enterprise tier.
	EditionEnterprise Edition = "enterprise"
	// EditionAirgapEnterprise is the air-gapped on-premises enterprise tier.
	EditionAirgapEnterprise Edition = "airgap_enterprise"
)

// IsValid reports whether e is a recognized license edition.
func (e Edition) IsValid() bool {
	switch e {
	case EditionCommunity, EditionTeam, EditionEnterprise, EditionAirgapEnterprise:
		return true
	default:
		return false
	}
}

// State is the 4-state graceful-degradation status of an enterprise deployment.
type State string

const (
	// StateUnlicensed runs in community tier (default 5 seats, no paid modules).
	StateUnlicensed State = "unlicensed"
	// StateActive indicates a valid, unexpired commercial license.
	StateActive State = "active"
	// StateGrace indicates an expired license still within its grace window.
	StateGrace State = "grace"
	// StateExpiredReadOnly indicates a license past grace; historical data,
	// security policy locks, and compliance audit export remain available while
	// new admin writes and shared inference calls are refused.
	StateExpiredReadOnly State = "expired_readonly"
)

// ModuleName names a commercial enterprise capability gated by the license.
type ModuleName string

const (
	// ModuleSSO gates OIDC/SAML single sign-on.
	ModuleSSO ModuleName = "sso"
	// ModuleRBAC gates enterprise role-based access control and offboarding.
	ModuleRBAC ModuleName = "rbac"
	// ModulePolicyLock gates centrally enforced security policy locks.
	ModulePolicyLock ModuleName = "policy_lock"
	// ModuleAuditExport gates compliance audit report exports.
	ModuleAuditExport ModuleName = "audit_export"
	// ModuleSharedInferencePool gates the on-premises shared inference pool.
	ModuleSharedInferencePool ModuleName = "shared_inference_pool"
	// ModuleLDAP gates LDAP directory integration.
	ModuleLDAP ModuleName = "ldap"
)

// Action names a runtime operation evaluated against a license Decision.
type Action string

const (
	// ActionHistoricalRead reads existing organization data and history.
	ActionHistoricalRead Action = "historical_read"
	// ActionAdminWrite performs an administrative state mutation.
	ActionAdminWrite Action = "admin_write"
	// ActionSharedInference invokes the shared on-premises inference pool.
	ActionSharedInference Action = "shared_inference"
	// ActionAuditExport exports tamper-evident compliance audit reports.
	ActionAuditExport Action = "audit_export"
	// ActionPolicyLockEnforcement enforces existing security policy locks.
	ActionPolicyLockEnforcement Action = "policy_lock_enforcement"
	// ActionLicenseInstall installs or renews an offline license envelope.
	ActionLicenseInstall Action = "license_install"
)

// Modules enumerates the boolean enterprise capabilities unlocked by a license.
type Modules struct {
	SSO                 bool `json:"sso"`
	RBAC                bool `json:"rbac"`
	PolicyLock          bool `json:"policy_lock"`
	AuditExport         bool `json:"audit_export"`
	SharedInferencePool bool `json:"shared_inference_pool"`
	LDAP                bool `json:"ldap"`
}

// Enabled reports whether the named module is unlocked.
func (m Modules) Enabled(name ModuleName) bool {
	switch name {
	case ModuleSSO:
		return m.SSO
	case ModuleRBAC:
		return m.RBAC
	case ModulePolicyLock:
		return m.PolicyLock
	case ModuleAuditExport:
		return m.AuditExport
	case ModuleSharedInferencePool:
		return m.SharedInferencePool
	case ModuleLDAP:
		return m.LDAP
	default:
		return false
	}
}

// AllModules returns a Modules value with every enterprise module enabled.
func AllModules() Modules {
	return Modules{
		SSO:                 true,
		RBAC:                true,
		PolicyLock:          true,
		AuditExport:         true,
		SharedInferencePool: true,
		LDAP:                true,
	}
}

// ParseModules parses a comma-separated list of module names (or "all"/"none").
func ParseModules(spec string) (Modules, error) {
	trimmed := strings.TrimSpace(spec)
	if trimmed == "" || strings.EqualFold(trimmed, "none") {
		return Modules{}, nil
	}
	if strings.EqualFold(trimmed, "all") {
		return AllModules(), nil
	}
	var out Modules
	for _, raw := range strings.Split(trimmed, ",") {
		name := ModuleName(strings.ToLower(strings.TrimSpace(raw)))
		if name == "" {
			continue
		}
		switch name {
		case ModuleSSO:
			out.SSO = true
		case ModuleRBAC:
			out.RBAC = true
		case ModulePolicyLock:
			out.PolicyLock = true
		case ModuleAuditExport:
			out.AuditExport = true
		case ModuleSharedInferencePool:
			out.SharedInferencePool = true
		case ModuleLDAP:
			out.LDAP = true
		default:
			return Modules{}, fmt.Errorf("unknown enterprise module %q", raw)
		}
	}
	return out, nil
}

// Envelope is the outer offline JSON container stored in a .lingerx-license file.
type Envelope struct {
	EnvelopeVersion string `json:"envelope_version"`
	KeyID           string `json:"key_id"`
	PayloadB64      string `json:"payload_b64"`
	SignatureB64    string `json:"signature_b64"`
}

// Payload is the signed enterprise entitlement document inside Envelope.PayloadB64.
type Payload struct {
	Schema                string    `json:"schema"`
	LicenseID             string    `json:"license_id"`
	CustomerName          string    `json:"customer_name"`
	CustomerOrgID         string    `json:"customer_org_id"`
	Edition               Edition   `json:"edition"`
	SeatCap               int       `json:"seat_cap"`
	MaxInferenceNodes     int       `json:"max_inference_nodes"`
	IssuedAt              time.Time `json:"issued_at"`
	NotBefore             time.Time `json:"not_before"`
	ExpiresAt             time.Time `json:"expires_at"`
	GracePeriodDays       int       `json:"grace_period_days"`
	Modules               Modules   `json:"modules"`
	DeploymentFingerprint string    `json:"deployment_fingerprint,omitempty"`
}

// Validate checks structural invariants of the license payload.
func (p Payload) Validate() error {
	if p.Schema != PayloadSchemaV1 {
		return fmt.Errorf("%w: unsupported schema %q", ErrMalformedPayload, p.Schema)
	}
	if strings.TrimSpace(p.LicenseID) == "" || len(p.LicenseID) > 128 {
		return fmt.Errorf("%w: license_id must be 1..128 characters", ErrMalformedPayload)
	}
	if strings.TrimSpace(p.CustomerName) == "" || len(p.CustomerName) > 200 {
		return fmt.Errorf("%w: customer_name must be 1..200 characters", ErrMalformedPayload)
	}
	if strings.TrimSpace(p.CustomerOrgID) == "" || len(p.CustomerOrgID) > 128 {
		return fmt.Errorf("%w: customer_org_id must be 1..128 characters", ErrMalformedPayload)
	}
	if !p.Edition.IsValid() {
		return fmt.Errorf("%w: invalid edition %q", ErrMalformedPayload, p.Edition)
	}
	if p.SeatCap < 1 {
		return fmt.Errorf("%w: seat_cap must be at least 1", ErrMalformedPayload)
	}
	if p.MaxInferenceNodes < 0 {
		return fmt.Errorf("%w: max_inference_nodes must be non-negative", ErrMalformedPayload)
	}
	if p.GracePeriodDays < 0 || p.GracePeriodDays > MaxGracePeriodDays {
		return fmt.Errorf("%w: grace_period_days must be between 0 and %d", ErrMalformedPayload, MaxGracePeriodDays)
	}
	if p.IssuedAt.IsZero() || p.NotBefore.IsZero() || p.ExpiresAt.IsZero() {
		return fmt.Errorf("%w: issued_at, not_before, and expires_at are required", ErrMalformedPayload)
	}
	if !p.ExpiresAt.After(p.NotBefore) {
		return fmt.Errorf("%w: expires_at must be after not_before", ErrMalformedPayload)
	}
	if len(p.DeploymentFingerprint) > 128 {
		return fmt.Errorf("%w: deployment_fingerprint exceeds 128 characters", ErrMalformedPayload)
	}
	return nil
}

// VerifiedLicense holds a cryptographically verified offline license envelope
// and its decoded payload.
type VerifiedLicense struct {
	Envelope      Envelope `json:"envelope"`
	Payload       Payload  `json:"payload"`
	PayloadBytes  []byte   `json:"-"`
	PayloadSHA256 string   `json:"payload_sha256"`
}

// EvaluateOptions configures time, community fallback, and clock rollback checks.
type EvaluateOptions struct {
	Now                    time.Time
	HighWaterMark          time.Time
	CommunitySeatCap       int
	ClockRollbackThreshold time.Duration
}

// Decision is the runtime authorization verdict produced by Evaluate.
type Decision struct {
	State                     State      `json:"state"`
	Edition                   Edition    `json:"edition"`
	EffectiveSeatCap          int        `json:"effective_seat_cap"`
	EffectiveMaxNodes         int        `json:"effective_max_inference_nodes"`
	EffectiveModules          Modules    `json:"effective_modules"`
	LicenseID                 string     `json:"license_id,omitempty"`
	CustomerName              string     `json:"customer_name,omitempty"`
	CustomerOrgID             string     `json:"customer_org_id,omitempty"`
	KeyID                     string     `json:"key_id,omitempty"`
	NotBefore                 *time.Time `json:"not_before,omitempty"`
	ExpiresAt                 *time.Time `json:"expires_at,omitempty"`
	GraceEndsAt               *time.Time `json:"grace_ends_at,omitempty"`
	GraceDaysRemaining        int        `json:"grace_days_remaining"`
	AllowHistoricalRead       bool       `json:"allow_historical_read"`
	AllowAdminWrite           bool       `json:"allow_admin_write"`
	AllowSharedInference      bool       `json:"allow_shared_inference"`
	AllowAuditExport          bool       `json:"allow_audit_export"`
	EnforceSecurityPolicyLock bool       `json:"enforce_security_policy_lock"`
	AllowLicenseInstall       bool       `json:"allow_license_install"`
	ObservedAt                time.Time  `json:"observed_at"`
	NextHighWaterMark         time.Time  `json:"next_high_water_mark"`
	ClockRollbackDetected     bool       `json:"clock_rollback_detected"`
	ClockRollbackSeconds      int64      `json:"clock_rollback_seconds"`
	Warnings                  []string   `json:"warnings"`
}

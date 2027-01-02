package service

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/sso"
)

// Organization RBAC role constants persisted in enterprise_memberships.role.
const (
	RoleOwner         = "owner"
	RoleAdmin         = "admin"
	RoleSecurityAdmin = "security_admin"
	RoleAuditor       = "auditor"
	RoleMember        = "member"
)

// Membership lifecycle status constants persisted in enterprise_memberships.status.
const (
	MemberStatusActive     = "active"
	MemberStatusInvited    = "invited"
	MemberStatusSuspended  = "suspended"
	MemberStatusOffboarded = "offboarded"
)

// Invitation lifecycle status constants.
const (
	InvitationStatusPending  = "pending"
	InvitationStatusAccepted = "accepted"
	InvitationStatusRevoked  = "revoked"
	InvitationStatusExpired  = "expired"
)

// InferenceTokenPrefix prefixes every generated enterprise shared inference pool bearer token.
const InferenceTokenPrefix = "lxpool_"

// InvitationTokenPrefix prefixes every generated enterprise member invitation token.
const InvitationTokenPrefix = "lxinv_"

// IsValidRole reports whether role is a recognized enterprise RBAC role.
func IsValidRole(role string) bool {
	switch role {
	case RoleOwner, RoleAdmin, RoleSecurityAdmin, RoleAuditor, RoleMember:
		return true
	default:
		return false
	}
}

// IsValidMemberStatus reports whether status is a valid membership status.
func IsValidMemberStatus(status string) bool {
	switch status {
	case MemberStatusActive, MemberStatusInvited, MemberStatusSuspended, MemberStatusOffboarded:
		return true
	default:
		return false
	}
}

// CanManageRole reports whether actorRole may assign or modify targetRole.
// Only an owner can assign, demote, or offboard another owner.
func CanManageRole(actorRole, targetRole string) bool {
	switch actorRole {
	case RoleOwner:
		return IsValidRole(targetRole)
	case RoleAdmin, RoleSecurityAdmin:
		return targetRole != RoleOwner && IsValidRole(targetRole)
	default:
		return false
	}
}

// AuditActor captures caller identity and request metadata for audit events.
type AuditActor struct {
	AccountID string
	ActorID   string
	Email     string
	Role      string
	RequestID string
	ClientIP  string
	UserAgent string
}

// SessionRevoker notifies the real-time SSE broker when sessions are revoked
// so active event streams disconnect immediately on member offboarding.
type SessionRevoker interface {
	NotifySessionTokenRevoked(digest []byte)
	NotifyAccountSessionsRevoked(accountID string)
}

// OIDCClientBuilder constructs an OIDC client for a provider configuration.
// Tests may inject a custom builder to supply a custom DNS resolver or clock.
type OIDCClientBuilder func(cfg sso.ProviderConfig) (*sso.Client, error)

// Organization represents one on-premises enterprise organization bound 1:1 to a Tenant Space.
type Organization struct {
	ID                    string
	TenantID              string
	Slug                  string
	DisplayName           string
	DeploymentFingerprint string
	Status                string
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

// Member represents one organization RBAC membership row joined with account email.
type Member struct {
	ID                    string
	OrgID                 string
	TenantID              string
	AccountID             string
	ActorID               string
	Email                 string
	Role                  string
	Status                string
	SeatOccupied          bool
	SSOProviderID         string
	SSOSubject            string
	Department            string
	InvitedByAccountID    string
	JoinedAt              *time.Time
	OffboardedAt          *time.Time
	OffboardedByAccountID string
	OffboardReason        string
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

// PrincipalMembership holds the lightweight membership snapshot attached to
// every authenticated request principal in enterprise mode.
type PrincipalMembership struct {
	OrgID        string
	TenantID     string
	MemberID     string
	AccountID    string
	ActorID      string
	Role         string
	Department   string
	Status       string
	SeatOccupied bool
}

// Invitation represents one organization member invitation.
type Invitation struct {
	ID                  string
	OrgID               string
	TenantID            string
	Email               string
	Role                string
	Status              string
	InvitedByAccountID  string
	AcceptedByAccountID string
	ExpiresAt           time.Time
	AcceptedAt          *time.Time
	RevokedAt           *time.Time
	CreatedAt           time.Time
}

// CreatedInvitation pairs a persisted Invitation with its one-time plaintext token.
type CreatedInvitation struct {
	Invitation  Invitation
	InviteToken string
}

// OffboardResult summarizes an atomic member offboarding operation.
type OffboardResult struct {
	Member                      Member
	RevokedSessionsCount        int64
	RevokedInferenceTokensCount int64
	RevokedPairedPhonesCount    int64
	InvalidatedComputersCount   int64
	RevokedSessionTokenHashes   [][]byte
}

// SSOProvider represents a configured enterprise SSO / OIDC / LDAP provider.
type SSOProvider struct {
	ID                     string
	OrgID                  string
	TenantID               string
	Slug                   string
	DisplayName            string
	Protocol               string
	Enabled                bool
	IssuerURL              string
	AuthorizationEndpoint  string
	TokenEndpoint          string
	UserinfoEndpoint       string
	JWKSUri                string
	ClientID               string
	ClientSecretEncrypted  string
	HasClientSecret        bool
	Scopes                 []string
	AllowedEmailDomains    []string
	DefaultRole            string
	RoleClaimName          string
	RoleMapping            map[string]string
	JITProvisioningEnabled bool
	EnforceSSOOnly         bool
	ExtraConfig            map[string]any
	CreatedByAccountID     string
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// PublicSSOProvider is the unauthenticated descriptor returned on login screens.
type PublicSSOProvider struct {
	ID             string
	OrgID          string
	Slug           string
	DisplayName    string
	Protocol       string
	EnforceSSOOnly bool
}

// OIDCState stores one single-use OIDC PKCE authorization state record.
type OIDCState struct {
	StateHash             []byte
	OrgID                 string
	ProviderID            string
	Nonce                 string
	PKCEVerifierEncrypted string
	RedirectURI           string
	PostLoginPath         string
	ClientIP              string
	ExpiresAt             time.Time
	ConsumedAt            *time.Time
	CreatedAt             time.Time
}

// StartOIDCLoginInput holds inputs to initiate an OIDC PKCE login flow.
type StartOIDCLoginInput struct {
	ProviderSlugOrID string
	RedirectURI      string
	PostLoginPath    string
	ClientIP         string
}

// StartOIDCLoginResult returns the authorization URL, state, expiry, and browser
// binding cookie value to be placed in an HttpOnly SameSite=Lax cookie.
type StartOIDCLoginResult struct {
	AuthorizationURL   string
	State              string
	ExpiresAt          time.Time
	BindingCookieValue string
}

// CompleteOIDCCallbackInput holds parameters received on the OIDC callback.
type CompleteOIDCCallbackInput struct {
	ProviderSlugOrID   string
	State              string
	Code               string
	Error              string
	ErrorDescription   string
	BindingCookieValue string
	ClientIP           string
	UserAgent          string
}

// AuthSessionResult represents a newly minted TeamHub session from SSO login.
type AuthSessionResult struct {
	SessionID        string
	AccountID        string
	Email            string
	AccountCreatedAt time.Time
	HumanActorID     string
	HumanTenantID    string
	HumanDisplayName string
	CreatedAt        time.Time
	ExpiresAt        time.Time
	RawToken         []byte
	PostLoginPath    string
	Member           Member
}

// LicenseRecord represents an installed offline license row in enterprise_licenses.
type LicenseRecord struct {
	ID                    string
	OrgID                 string
	LicenseID             string
	EnvelopeVersion       string
	KeyID                 string
	CustomerName          string
	CustomerOrgID         string
	Edition               string
	SeatCap               int
	MaxInferenceNodes     int
	IssuedAt              time.Time
	NotBefore             time.Time
	ExpiresAt             time.Time
	GracePeriodDays       int
	Modules               license.Modules
	DeploymentFingerprint string
	EnvelopeJSON          []byte
	PayloadSHA256         string
	InstalledByAccountID  string
	InstalledAt           time.Time
	RevokedAt             *time.Time
}

// LicenseState represents the persisted monotonic license evaluation state.
type LicenseState struct {
	OrgID                      string
	ActiveLicenseID            string
	Status                     string
	EffectiveEdition           string
	EffectiveSeatCap           int
	EffectiveMaxInferenceNodes int
	EffectiveModules           license.Modules
	HighWaterMarkAt            time.Time
	ClockRollbackDetectedAt    *time.Time
	ClockRollbackSeconds       int64
	LastEvaluatedAt            time.Time
	UpdatedAt                  time.Time
}

// LicenseStatus aggregates the evaluated license Decision with current occupied seat count.
type LicenseStatus struct {
	Organization  Organization
	OccupiedSeats int
	Decision      license.Decision
}

// SecurityPolicy represents a persisted enterprise_security_policies record.
type SecurityPolicy struct {
	OrgID                     string
	TenantID                  string
	PolicyVersion             int64
	AirgapZeroEgress          bool
	BlockPublicCloudModels    bool
	AllowedModelProviders     []string
	AllowedEgressCIDRs        []string
	AllowExternalMCP          bool
	AllowedMCPServers         []string
	AllowWebSearch            bool
	AllowMobileRelay          bool
	AllowSkillExternalInstall bool
	RequireSSOLogin           bool
	MaxSessionTTLHours        int
	AuditRetentionDays        int
	DLPRedactSecrets          bool
	CustomRules               map[string]any
	LockedFields              []string
	UpdatedByAccountID        string
	CreatedAt                 time.Time
	UpdatedAt                 time.Time
}

// ClampedSession records an active auth_sessions row whose expires_at was
// lowered when an organization tightened max_session_ttl_hours.
type ClampedSession struct {
	SessionID  string
	AccountID  string
	TokenHash  []byte
	ExpiresAt  time.Time
	ExpiredNow bool
}

// UpsertSecurityPolicyResult returns the persisted SecurityPolicy alongside
// any active auth_sessions rows clamped in the same atomic write.
type UpsertSecurityPolicyResult struct {
	Policy          SecurityPolicy
	ClampedSessions []ClampedSession
}

// AuditEventRecord mirrors one row in enterprise_audit_events.
type AuditEventRecord struct {
	ID             string
	OrgID          string
	TenantID       string
	ChainSeq       int64
	OccurredAt     time.Time
	Category       string
	Action         string
	Outcome        string
	Severity       string
	ActorAccountID string
	ActorActorID   string
	ActorEmail     string
	ActorRole      string
	TargetType     string
	TargetID       string
	RequestID      string
	ClientIP       string
	UserAgent      string
	Metadata       map[string]any
	PrevHash       string
	EventHash      string
}

// AppendAuditInput holds caller-supplied fields before hash chaining.
type AppendAuditInput struct {
	OrgID      string
	TenantID   string
	OccurredAt time.Time
	Category   string
	Action     string
	Outcome    string
	Severity   string
	Actor      AuditActor
	TargetType string
	TargetID   string
	Metadata   map[string]any
}

// AuditListFilter scopes paginated queries over enterprise_audit_events.
type AuditListFilter struct {
	Category       string
	Action         string
	Outcome        string
	ActorAccountID string
	BeforeSeq      int64
	Limit          int
}

// AuditListResult holds a page of enterprise_audit_events.
type AuditListResult struct {
	Events        []AuditEventRecord
	HasMore       bool
	NextBeforeSeq *int64
}

// CategoryCountsMap aliases per-category redaction counts for JSON payloads.
type CategoryCountsMap = map[string]int

// DaemonAuditIngestEvent is one zero-plaintext telemetry/airlock/egress event
// submitted by a Local Computer Daemon into the enterprise audit chain.
type DaemonAuditIngestEvent struct {
	EventID                string            `json:"event_id"`
	EventType              audit.EventType   `json:"event_type"`
	OccurredAt             time.Time         `json:"occurred_at"`
	ComputerID             string            `json:"computer_id,omitempty"`
	Action                 string            `json:"action"`
	Outcome                string            `json:"outcome"`
	NetworkMode            string            `json:"network_mode,omitempty"`
	DomainClass            audit.DomainClass `json:"domain_class"`
	TargetHost             string            `json:"target_host,omitempty"`
	ModelSource            string            `json:"model_source,omitempty"`
	ModelID                string            `json:"model_id,omitempty"`
	BytesSent              int64             `json:"bytes_sent"`
	BytesReceived          int64             `json:"bytes_received"`
	LocalTokens            int64             `json:"local_tokens"`
	PoolTokens             int64             `json:"pool_tokens"`
	CloudTokens            int64             `json:"cloud_tokens"`
	RedactedTotal          int               `json:"redacted_total"`
	RedactedCategoryCounts CategoryCountsMap `json:"redacted_category_counts,omitempty"`
	AirgapLocked           bool              `json:"airgap_locked"`
	Attributes             map[string]string `json:"attributes,omitempty"`
}

// AgentUsageTotals holds aggregated token counts from agent_usage_buckets.
type AgentUsageTotals struct {
	LocalTokens int64
	CloudTokens int64
}

// InferenceUsageTotals holds aggregated token and request counts from
// enterprise_inference_usage_daily.
type InferenceUsageTotals struct {
	RequestCount     int64
	ErrorCount       int64
	PromptTokens     int64
	CompletionTokens int64
	TotalTokens      int64
}

// ComplianceExportFormat selects the output encoding for compliance certificates.
type ComplianceExportFormat string

// Supported compliance report formats.
const (
	ComplianceFormatJSON ComplianceExportFormat = "json"
	ComplianceFormatCSV  ComplianceExportFormat = "csv"
	ComplianceFormatHTML ComplianceExportFormat = "html"
)

// ComplianceExportInput selects the sequence range and format for compliance export.
type ComplianceExportInput struct {
	FromSeq   int64
	ToSeq     int64
	MaxEvents int
	Format    ComplianceExportFormat
}

// ComplianceExportOutput carries the rendered report bytes, MIME content type,
// and computed compliance summary.
type ComplianceExportOutput struct {
	ContentType string
	Filename    string
	Body        []byte
	Report      audit.ComplianceReport
}

// InferenceNode represents a registered LAN shared inference node.
type InferenceNode struct {
	ID                string
	OrgID             string
	TenantID          string
	Name              string
	EndpointURL       string
	ProviderKind      string
	APIKeyEncrypted   string
	HasAPIKey         bool
	Models            []string
	Weight            int
	MaxConcurrency    int
	Status            string
	HealthStatus      string
	LastHealthCheckAt *time.Time
	LastLatencyMs     *int
	LastError         string
	HardwareInfo      map[string]any
	CreatedByAccount  string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// InferenceQuota represents an org, role, or account inference quota policy.
type InferenceQuota struct {
	ID                    string
	OrgID                 string
	TenantID              string
	ScopeType             string
	ScopeID               string
	DailyTokenLimit       int64
	MonthlyTokenLimit     int64
	DailyRequestLimit     int
	MaxConcurrentRequests int
	AllowedModels         []string
	Enabled               bool
	UpdatedByAccountID    string
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

// InferenceToken represents a scoped bearer token for the shared inference pool.
type InferenceToken struct {
	ID                 string
	OrgID              string
	TenantID           string
	AccountID          string
	Label              string
	TokenPrefix        string
	AllowedModels      []string
	ExpiresAt          *time.Time
	LastUsedAt         *time.Time
	RevokedAt          *time.Time
	RevokedByAccountID string
	RevokedReason      string
	CreatedByAccountID string
	CreatedAt          time.Time
}

// CreatedInferenceToken pairs persisted token metadata with its one-time plaintext value.
type CreatedInferenceToken struct {
	Token    InferenceToken
	RawToken string
}

// InferenceUsageDaily represents one daily usage rollup record.
type InferenceUsageDaily struct {
	OrgID            string
	TenantID         string
	UsageDate        time.Time
	AccountID        string
	NodeID           string
	Model            string
	RequestCount     int64
	ErrorCount       int64
	PromptTokens     int64
	CompletionTokens int64
	TotalTokens      int64
	TotalLatencyMs   int64
	UpdatedAt        time.Time
}

// InferenceAuthContext holds the verified caller identity for an inference gateway request.
type InferenceAuthContext struct {
	Org           Organization
	Member        Member
	Token         InferenceToken
	Decision      license.Decision
	AllowedModels []string
}

// InferenceGatewayWriter abstracts HTTP streaming response writing for OpenAI gateway calls.
type InferenceGatewayWriter = http.ResponseWriter

// MemberPolicyCheckInput carries a member's proposed personal privacy settings.
type MemberPolicyCheckInput struct {
	Mode                   string
	BlockCategories        []string
	Glossary               []policy.GlossaryEntry
	DisallowCloudOverride  bool
	MaxHighRiskBeforeBlock int
}

// EnterpriseStatusView aggregates top-level enterprise status for a tenant.
type EnterpriseStatusView struct {
	EnterpriseMode bool
	StrictAirgap   bool
	Organization   Organization
	CallerRole     string
	OccupiedSeats  int
	License        license.Decision
}

// MarshalJSONObject serializes a map to compact JSON object bytes, returning "{}" for empty maps.
func MarshalJSONObject(m map[string]any) []byte {
	if len(m) == 0 {
		return []byte("{}")
	}
	raw, err := json.Marshal(m)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		return []byte("{}")
	}
	return raw
}

// UnmarshalJSONObject parses JSON bytes into a non-nil map.
func UnmarshalJSONObject(raw []byte) map[string]any {
	out := map[string]any{}
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]any{}
	}
	return out
}

func normalizeEmail(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

func cloneStrings(src []string) []string {
	if len(src) == 0 {
		return []string{}
	}
	out := make([]string, len(src))
	copy(out, src)
	return out
}

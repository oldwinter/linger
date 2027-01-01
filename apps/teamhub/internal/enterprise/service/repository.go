package service

import (
	"context"
	"time"
)

// Repository abstracts durable enterprise state and ACID transactions.
// Production wires PostgresRepository; unit and matrix tests may use MemoryRepository.
type Repository interface {
	// Organizations
	EnsureOrganization(ctx context.Context, tenantID, defaultSlug, defaultName, fingerprint string) (Organization, error)
	GetOrganizationByTenantID(ctx context.Context, tenantID string) (Organization, error)
	GetOrganizationByID(ctx context.Context, orgID string) (Organization, error)
	GetOrganizationBySlug(ctx context.Context, slug string) (Organization, error)
	UpdateOrganization(ctx context.Context, org Organization) (Organization, error)
	ListOrganizations(ctx context.Context) ([]Organization, error)

	// Memberships & atomic offboarding
	GetMembershipByOrgAndAccount(ctx context.Context, orgID, accountID string) (Member, error)
	GetMembershipByTenantAndAccount(ctx context.Context, tenantID, accountID string) (Member, error)
	GetMembershipByAccount(ctx context.Context, accountID string) (Member, error)
	ListMembershipsByAccount(ctx context.Context, accountID string) ([]Member, error)
	GetMembershipByID(ctx context.Context, orgID, memberID string) (Member, error)
	GetMembershipBySSOSubject(ctx context.Context, orgID, providerID, subject string) (Member, error)
	ListMemberships(ctx context.Context, orgID, statusFilter, roleFilter string, limit, offset int) ([]Member, error)
	CountOccupiedSeats(ctx context.Context, orgID string) (int, error)
	CountActiveOwners(ctx context.Context, orgID string) (int, error)
	EnsureOwnerMembership(ctx context.Context, orgID, tenantID, accountID string) (Member, error)
	UpsertMembership(ctx context.Context, member Member) (Member, error)
	UpdateMembershipTx(ctx context.Context, params UpdateMembershipTxParams) (Member, error)
	OffboardMemberTx(ctx context.Context, params OffboardMemberTxParams) (OffboardResult, error)

	// Invitations
	CreateInvitation(ctx context.Context, params CreateInvitationParams) (Invitation, error)
	ListInvitations(ctx context.Context, orgID, statusFilter string, limit int) ([]Invitation, error)
	GetInvitationByTokenHash(ctx context.Context, tokenHash []byte) (Invitation, error)
	RevokeInvitation(ctx context.Context, orgID, invitationID string) (Invitation, error)
	AcceptInvitationTx(ctx context.Context, params AcceptInvitationTxParams) (AcceptInvitationTxResult, error)

	// Licenses
	InsertLicense(ctx context.Context, rec LicenseRecord) (LicenseRecord, error)
	GetLatestActiveLicense(ctx context.Context, orgID string) (LicenseRecord, error)
	GetLicenseState(ctx context.Context, orgID string) (LicenseState, error)
	UpsertLicenseState(ctx context.Context, state LicenseState) (LicenseState, error)

	// SSO providers & OIDC states
	ListSSOProviders(ctx context.Context, orgID string) ([]SSOProvider, error)
	ListEnabledSSOProvidersPublic(ctx context.Context) ([]PublicSSOProvider, error)
	GetSSOProviderByID(ctx context.Context, orgID, providerID string) (SSOProvider, error)
	GetSSOProviderByIDGlobal(ctx context.Context, providerID string) (SSOProvider, error)
	GetSSOProviderBySlug(ctx context.Context, slug string) (SSOProvider, error)
	CreateSSOProvider(ctx context.Context, provider SSOProvider) (SSOProvider, error)
	UpdateSSOProvider(ctx context.Context, provider SSOProvider) (SSOProvider, error)
	DeleteSSOProvider(ctx context.Context, orgID, providerID string) (bool, error)
	CreateOIDCState(ctx context.Context, st OIDCState) (OIDCState, error)
	ConsumeOIDCState(ctx context.Context, stateHash []byte) (OIDCState, error)
	ProvisionSSOSessionTx(ctx context.Context, params ProvisionSSOSessionTxParams) (AuthSessionResult, error)

	// Security policies
	GetSecurityPolicyByOrgID(ctx context.Context, orgID string) (SecurityPolicy, error)
	GetSecurityPolicyByTenantID(ctx context.Context, tenantID string) (SecurityPolicy, error)
	UpsertSecurityPolicy(ctx context.Context, pol SecurityPolicy) (SecurityPolicy, error)
	UpsertSecurityPolicyAndClampSessions(ctx context.Context, pol SecurityPolicy) (UpsertSecurityPolicyResult, error)

	// Audit ledger & three-source compliance rollups
	AppendAuditEvent(ctx context.Context, in AppendAuditInput) (AuditEventRecord, error)
	ListAuditEvents(ctx context.Context, orgID string, filter AuditListFilter) ([]AuditEventRecord, error)
	ListAuditEventsRange(ctx context.Context, orgID string, fromSeq, toSeq int64, maxRows int) ([]AuditEventRecord, error)
	CountAuditEvents(ctx context.Context, orgID string) (int64, error)
	AggregateAgentUsage(ctx context.Context, tenantID string, from, to time.Time) (AgentUsageTotals, error)
	AggregateInferenceUsage(ctx context.Context, orgID string, from, to time.Time) (InferenceUsageTotals, error)

	// Inference pool nodes, quotas, tokens, usage
	ListInferenceNodes(ctx context.Context, orgID string) ([]InferenceNode, error)
	ListActiveInferenceNodes(ctx context.Context, orgID string) ([]InferenceNode, error)
	GetInferenceNode(ctx context.Context, orgID, nodeID string) (InferenceNode, error)
	CreateInferenceNode(ctx context.Context, node InferenceNode) (InferenceNode, error)
	UpdateInferenceNode(ctx context.Context, node InferenceNode) (InferenceNode, error)
	UpdateInferenceNodeHealth(ctx context.Context, orgID, nodeID, healthStatus string, latencyMs *int, lastErr string) error
	DeleteInferenceNode(ctx context.Context, orgID, nodeID string) (bool, error)
	CountInferenceNodes(ctx context.Context, orgID string) (int, error)

	ListInferenceQuotas(ctx context.Context, orgID string) ([]InferenceQuota, error)
	UpsertInferenceQuota(ctx context.Context, quota InferenceQuota) (InferenceQuota, error)
	DeleteInferenceQuota(ctx context.Context, orgID, quotaID string) (bool, error)

	CreateInferenceToken(ctx context.Context, tok InferenceToken, tokenHash []byte) (InferenceToken, error)
	GetInferenceTokenByHash(ctx context.Context, tokenHash []byte) (InferenceToken, error)
	GetInferenceTokenByID(ctx context.Context, orgID, tokenID string) (InferenceToken, error)
	ListInferenceTokens(ctx context.Context, orgID, accountIDFilter string) ([]InferenceToken, error)
	TouchInferenceTokenUsed(ctx context.Context, tokenID string) error
	RevokeInferenceToken(ctx context.Context, orgID, tokenID, revokedByAccountID, reason string) (bool, error)

	AddInferenceUsageDaily(ctx context.Context, rec InferenceUsageDaily) (InferenceUsageDaily, error)
	GetInferenceUsageDailyForAccount(ctx context.Context, orgID, accountID string, day time.Time) (InferenceUsageTotals, error)
	GetInferenceUsageRangeForAccount(ctx context.Context, orgID, accountID string, from, to time.Time) (InferenceUsageTotals, error)
	ListInferenceUsageDaily(ctx context.Context, orgID string, from, to time.Time, accountID, nodeID, model string, limit int) ([]InferenceUsageDaily, error)
}

// UpdateMembershipTxParams parameterizes a transactional membership update.
type UpdateMembershipTxParams struct {
	OrgID                     string
	TenantID                  string
	MemberID                  string
	Role                      string
	Status                    string
	SeatOccupied              bool
	Department                string
	SeatCap                   int
	Audit                     *AppendAuditInput
	RevokedSessionTokenHashes *[][]byte
}

// OffboardMemberTxParams parameterizes an atomic member offboarding transaction.
type OffboardMemberTxParams struct {
	OrgID          string
	TenantID       string
	MemberID       string
	ActorAccountID string
	Reason         string
	Audit          AppendAuditInput
}

// CreateInvitationParams parameterizes creating an organization invitation.
type CreateInvitationParams struct {
	ID                 string
	OrgID              string
	TenantID           string
	Email              string
	Role               string
	TokenHash          []byte
	InvitedByAccountID string
	ExpiresAt          time.Time
}

// AcceptInvitationTxParams parameterizes accepting an invitation token.
type AcceptInvitationTxParams struct {
	TokenHash    []byte
	DisplayName  string
	PasswordHash string
	SeatCap      int
	Audit        AppendAuditInput
}

// AcceptInvitationTxResult returns the accepted invitation and activated member.
type AcceptInvitationTxResult struct {
	Invitation Invitation
	Member     Member
}

// ProvisionSSOSessionTxParams parameterizes transactional OIDC user provisioning
// and auth_sessions creation.
type ProvisionSSOSessionTxParams struct {
	OrgID                  string
	TenantID               string
	ProviderID             string
	Subject                string
	Email                  string
	EmailVerified          bool
	DisplayName            string
	MappedRole             string
	JITProvisioningEnabled bool
	SeatCap                int
	AllowNewSeats          bool
	PasswordHash           string
	SessionTokenHash       []byte
	SessionExpiresAt       time.Time
	SessionMaxLifetime     time.Duration
	Audit                  AppendAuditInput
}

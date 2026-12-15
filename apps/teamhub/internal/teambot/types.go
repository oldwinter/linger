// Package teambot implements LingerX's B-side Enterprise Intranet Shared Team Bots
// with strict two-layer context isolation:
//   - Layer 1 (Shared): role instructions, Skills, team documents, enterprise
//     connectors, and admin-approved shared workflow knowledge scoped by RBAC
//     (whole organization or selected groups).
//   - Layer 2 (Strictly Private): per-member 1:1 chat history, personal preference
//     memories, and personal authorized connectors encrypted at rest with
//     per-member HKDF-derived keys and inaccessible even to Bot creators, Owners,
//     Admins, Security Admins, and Auditors.
//   - Public-Channel Anti-Leak Guard: automatically scans candidate multi-user Room
//     utterances before delivery so private 1:1 content can never leak into public
//     channels.
package teambot

import (
	"context"
	"errors"
	"time"
)

// Team Bot visibility scopes, leak guard modes, lifecycle states, and RBAC roles.
const (
	VisibilityOrganization = "organization"
	VisibilityGroups       = "groups"

	LeakGuardStrictBlock    = "strict_block"
	LeakGuardRedactAndAudit = "redact_and_audit"

	StatusActive   = "active"
	StatusArchived = "archived"

	ContributionStatusPending  = "pending_approval"
	ContributionStatusApproved = "approved"
	ContributionStatusRejected = "rejected"

	LeakActionAllowed  = "allowed"
	LeakActionBlocked  = "blocked"
	LeakActionRedacted = "redacted"

	RoleOwner         = "owner"
	RoleAdmin         = "admin"
	RoleSecurityAdmin = "security_admin"
	RoleAuditor       = "auditor"
	RoleMember        = "member"
)

// Sentinel errors returned by Enterprise Team Bot operations.
var (
	ErrInvalidInput             = errors.New("invalid team bot request")
	ErrNotFound                 = errors.New("team bot resource not found")
	ErrConflict                 = errors.New("team bot conflict")
	ErrForbidden                = errors.New("operation not permitted for your role or group")
	ErrPrivateContextIsolated   = errors.New("private 1:1 Team Bot context is strictly isolated to its owning member")
	ErrBotArchived              = errors.New("team bot is archived")
	ErrPublicChannelLeakBlocked = errors.New("public-channel message blocked by Team Bot anti-leak guard")
	ErrSecretBoxUnavailable     = errors.New("local secret encryption key is unavailable")
)

// CallerContext describes the authenticated caller's verified identity, RBAC role,
// and organization groups/departments. Never populated from untrusted request payloads.
type CallerContext struct {
	TenantID       string
	OrgID          string
	AccountID      string
	ActorID        string
	Email          string
	OrgRole        string
	Groups         []string
	EnterpriseMode bool
}

// CanManage reports whether the caller holds an enterprise administrative role
// (or is operating in non-enterprise single-user mode).
func (c CallerContext) CanManage() bool {
	if !c.EnterpriseMode {
		return true
	}
	switch c.OrgRole {
	case RoleOwner, RoleAdmin, RoleSecurityAdmin:
		return true
	default:
		return false
	}
}

// IsAuditor reports whether the caller holds the read-only auditor role.
func (c CallerContext) IsAuditor() bool {
	return c.EnterpriseMode && c.OrgRole == RoleAuditor
}

// TeamBot represents a shared specialist role assistant published inside an organization.
type TeamBot struct {
	ID                       string
	TenantID                 string
	OrgID                    string
	SourceAgentActorID       string
	Slug                     string
	DisplayName              string
	Description              string
	VisibilityScope          string
	AllowedGroups            []string
	SharedInstructions       string
	SharedSkillIDs           []string
	SharedDocumentIDs        []string
	EnterpriseConnectorIDs   []string
	LeakGuardMode            string
	KnowledgeRevision        int64
	ApprovedKnowledgeCount   int
	PendingContributionCount int
	Status                   string
	CreatedByAccountID       string
	UpdatedByAccountID       string
	CreatedAt                time.Time
	UpdatedAt                time.Time
}

// PrivateSession represents one member's strictly isolated 1:1 thread with a TeamBot.
type PrivateSession struct {
	ID              string
	TeamBotID       string
	TenantID        string
	MemberAccountID string
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// PrivateMessage is one encrypted 1:1 message inside a member's PrivateSession.
type PrivateMessage struct {
	ID              string
	SessionID       string
	TeamBotID       string
	TenantID        string
	MemberAccountID string
	SenderRole      string
	BodySealed      []byte
	Body            string // Decrypted strictly for owning member in memory only.
	CreatedAt       time.Time
}

// PrivateMemory is one encrypted personal preference memory owned strictly by one member.
type PrivateMemory struct {
	ID              string
	TeamBotID       string
	TenantID        string
	MemberAccountID string
	MemoryKey       string
	ContentSealed   []byte
	Content         string // Decrypted strictly for owning member in memory only.
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// PrivateConnector binds a member's personal connector strictly to their own 1:1 sessions.
type PrivateConnector struct {
	ID              string
	TeamBotID       string
	TenantID        string
	MemberAccountID string
	ConnectorID     string
	ConnectorLabel  string
	Scopes          []string
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// PrivateSessionView aggregates the owning member's strictly private 1:1 context.
type PrivateSessionView struct {
	SessionID          string
	TeamBotID          string
	EncryptedAtRest    bool
	AdminAccessBlocked bool
	Messages           []PrivateMessage
	Memories           []PrivateMemory
	Connectors         []PrivateConnector
}

// KnowledgeContribution is a member-submitted reusable workflow awaiting admin approval.
type KnowledgeContribution struct {
	ID                      string
	TeamBotID               string
	TenantID                string
	ContributorAccountID    string
	Title                   string
	Summary                 string
	ContentMarkdown         string
	Tags                    []string
	Status                  string
	PrivacyPrecheckPassed   bool
	PrivacyPrecheckWarnings []string
	ReviewedByAccountID     string
	ReviewNote              string
	ReviewedAt              *time.Time
	CreatedAt               time.Time
	UpdatedAt               time.Time
}

// SharedKnowledge is an admin-approved team-wide knowledge entry shared by the TeamBot.
type SharedKnowledge struct {
	ID                   string
	TeamBotID            string
	TenantID             string
	SourceContributionID string
	Title                string
	Summary              string
	ContentMarkdown      string
	Tags                 []string
	ApprovedByAccountID  string
	ApprovedAt           time.Time
	CreatedAt            time.Time
}

// LeakAuditEvent is a zero-plaintext record of a public-channel anti-leak intervention.
type LeakAuditEvent struct {
	ID                   string
	TeamBotID            string
	TenantID             string
	RoomID               string
	Action               string
	DetectorKinds        []string
	MatchCount           int
	ProtectedMemberCount int
	OccurredAt           time.Time
}

// PublicChannelCheckResult is the verdict returned by CheckPublicChannelMessage.
// It NEVER echoes matched private text or member identities.
type PublicChannelCheckResult struct {
	Allowed              bool
	Action               string
	SanitizedBody        string
	DetectorKinds        []string
	MatchCount           int
	ProtectedMemberCount int
	Guidance             string
}

// AuditEvent is a zero-plaintext audit callback payload forwarded into Enterprise's
// tamper-evident SHA-256 audit hash chain.
type AuditEvent struct {
	OrgID      string
	TenantID   string
	Category   string
	Action     string
	Outcome    string
	Severity   string
	Caller     CallerContext
	TargetType string
	TargetID   string
	Metadata   map[string]any
}

// AuditRecorder forwards Team Bot governance and security events to Enterprise Audit.
type AuditRecorder func(ctx context.Context, evt AuditEvent)

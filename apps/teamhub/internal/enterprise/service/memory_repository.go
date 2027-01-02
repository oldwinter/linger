package service

import (
	"bytes"
	"context"
	"encoding/hex"
	"sort"
	"strings"
	"sync"
	"time"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

// MemorySessionRecord represents an active or revoked auth_sessions entry
// stored inside MemoryRepository for deterministic unit and handler tests.
type MemorySessionRecord struct {
	ID               string
	AccountID        string
	Email            string
	AccountCreatedAt time.Time
	HumanActorID     string
	HumanTenantID    string
	HumanDisplayName string
	TokenHash        []byte
	CreatedAt        time.Time
	ExpiresAt        time.Time
	RevokedAt        *time.Time
	RevokedReason    string
}

// MemoryRepository is a concurrency-safe, ACID-equivalent in-memory Repository
// for fast unit, race, and HTTP handler matrix tests without PostgreSQL.
type MemoryRepository struct {
	mu                  sync.Mutex
	now                 func() time.Time
	orgs                map[string]Organization
	orgsByTenant        map[string]string
	members             map[string]Member
	invitations         map[string]Invitation
	invitationByHash    map[string]string
	licenses            map[string][]LicenseRecord
	licenseStates       map[string]LicenseState
	ssoProviders        map[string]SSOProvider
	oidcStates          map[string]OIDCState
	policies            map[string]SecurityPolicy
	auditEvents         map[string][]AuditEventRecord
	agentUsage          map[string]AgentUsageTotals
	nodes               map[string]InferenceNode
	quotas              map[string]InferenceQuota
	tokens              map[string]InferenceToken
	tokenHashToID       map[string]string
	usageDaily          map[string]InferenceUsageDaily
	sessions            map[string]*MemorySessionRecord
	accountPhones       map[string]int
	actorComputerGen    map[string]int64
	accountsByEmail     map[string]string
	accountEmails       map[string]string
	accountActors       map[string]string
	accountDisplayNames map[string]string
	accountCreatedAt    map[string]time.Time
}

// NewMemoryRepository creates a new empty MemoryRepository.
func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		now:                 func() time.Time { return time.Now().UTC() },
		orgs:                map[string]Organization{},
		orgsByTenant:        map[string]string{},
		members:             map[string]Member{},
		invitations:         map[string]Invitation{},
		invitationByHash:    map[string]string{},
		licenses:            map[string][]LicenseRecord{},
		licenseStates:       map[string]LicenseState{},
		ssoProviders:        map[string]SSOProvider{},
		oidcStates:          map[string]OIDCState{},
		policies:            map[string]SecurityPolicy{},
		auditEvents:         map[string][]AuditEventRecord{},
		agentUsage:          map[string]AgentUsageTotals{},
		nodes:               map[string]InferenceNode{},
		quotas:              map[string]InferenceQuota{},
		tokens:              map[string]InferenceToken{},
		tokenHashToID:       map[string]string{},
		usageDaily:          map[string]InferenceUsageDaily{},
		sessions:            map[string]*MemorySessionRecord{},
		accountPhones:       map[string]int{},
		actorComputerGen:    map[string]int64{},
		accountsByEmail:     map[string]string{},
		accountEmails:       map[string]string{},
		accountActors:       map[string]string{},
		accountDisplayNames: map[string]string{},
		accountCreatedAt:    map[string]time.Time{},
	}
}

// SetClock overrides the wall clock used by MemoryRepository.
func (m *MemoryRepository) SetClock(fn func() time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if fn != nil {
		m.now = fn
	}
}

// SeedAccount registers a human account and actor in memory for tests.
func (m *MemoryRepository) SeedAccount(tenantID, accountID, actorID, email, displayName string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	norm := normalizeEmail(email)
	m.accountsByEmail[norm] = accountID
	m.accountEmails[accountID] = norm
	m.accountActors[tenantID+"|"+accountID] = actorID
	m.accountDisplayNames[accountID] = displayName
	m.accountCreatedAt[accountID] = now
}

// SeedSession registers an active session token digest for tests.
func (m *MemoryRepository) SeedSession(rec MemorySessionRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := rec
	cp.TokenHash = bytes.Clone(rec.TokenHash)
	m.sessions[hex.EncodeToString(rec.TokenHash)] = &cp
}

// GetActiveSession looks up an active non-revoked, non-expired session by token hash.
func (m *MemoryRepository) GetActiveSession(tokenHash []byte) (MemorySessionRecord, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[hex.EncodeToString(tokenHash)]
	if !ok || sess.RevokedAt != nil || !sess.ExpiresAt.After(m.now().UTC()) {
		return MemorySessionRecord{}, false
	}
	cp := *sess
	cp.TokenHash = bytes.Clone(sess.TokenHash)
	return cp, true
}

// SeedPairedPhones sets the count of active paired phones for an account in tests.
func (m *MemoryRepository) SeedPairedPhones(accountID string, count int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.accountPhones[accountID] = count
}

// PairedPhoneCount returns remaining active paired phones for accountID.
func (m *MemoryRepository) PairedPhoneCount(accountID string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.accountPhones[accountID]
}

// SeedLocalComputer registers an active local computer credential generation for an actor in tests.
func (m *MemoryRepository) SeedLocalComputer(tenantID, actorID string, generation int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.actorComputerGen[tenantID+"|"+actorID] = generation
}

// LocalComputerGeneration returns the current credential generation for an actor's local computer.
func (m *MemoryRepository) LocalComputerGeneration(tenantID, actorID string) int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.actorComputerGen[tenantID+"|"+actorID]
}

// SetAgentUsage seeds agent_usage_buckets totals for a tenant in compliance tests.
func (m *MemoryRepository) SetAgentUsage(tenantID string, totals AgentUsageTotals) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.agentUsage[tenantID] = totals
}

// EnsureOrganization returns the existing organization for tenantID or creates one.
func (m *MemoryRepository) EnsureOrganization(_ context.Context, tenantID, defaultSlug, defaultName, fingerprint string) (Organization, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if orgID, ok := m.orgsByTenant[tenantID]; ok {
		return m.orgs[orgID], nil
	}
	now := m.now().UTC()
	slug := sanitizeOrgSlug(defaultSlug, tenantID)
	for _, existing := range m.orgs {
		if existing.Slug == slug {
			slug = sanitizeOrgSlug(slug+"-"+tenantID, tenantID)
			break
		}
	}
	name := strings.TrimSpace(defaultName)
	if name == "" {
		name = "Enterprise Organization"
	}
	org := Organization{
		ID:                    idgen.New("org"),
		TenantID:              tenantID,
		Slug:                  slug,
		DisplayName:           name,
		DeploymentFingerprint: strings.TrimSpace(fingerprint),
		Status:                "active",
		CreatedAt:             now,
		UpdatedAt:             now,
	}
	m.orgs[org.ID] = org
	m.orgsByTenant[tenantID] = org.ID
	return org, nil
}

// GetOrganizationByTenantID loads an organization by tenantID.
func (m *MemoryRepository) GetOrganizationByTenantID(_ context.Context, tenantID string) (Organization, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	orgID, ok := m.orgsByTenant[tenantID]
	if !ok {
		return Organization{}, ErrNotFound
	}
	return m.orgs[orgID], nil
}

// GetOrganizationByID loads an organization by ID.
func (m *MemoryRepository) GetOrganizationByID(_ context.Context, orgID string) (Organization, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	org, ok := m.orgs[orgID]
	if !ok {
		return Organization{}, ErrNotFound
	}
	return org, nil
}

// GetOrganizationBySlug loads an organization by slug.
func (m *MemoryRepository) GetOrganizationBySlug(_ context.Context, slug string) (Organization, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, org := range m.orgs {
		if org.Slug == slug {
			return org, nil
		}
	}
	return Organization{}, ErrNotFound
}

// UpdateOrganization persists updates to an existing organization.
func (m *MemoryRepository) UpdateOrganization(_ context.Context, org Organization) (Organization, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.orgs[org.ID]
	if !ok {
		return Organization{}, ErrNotFound
	}
	for _, other := range m.orgs {
		if other.ID != org.ID && other.Slug == org.Slug {
			return Organization{}, ErrConflict
		}
	}
	cur.Slug = org.Slug
	cur.DisplayName = org.DisplayName
	cur.DeploymentFingerprint = org.DeploymentFingerprint
	cur.Status = org.Status
	cur.UpdatedAt = m.now().UTC()
	m.orgs[org.ID] = cur
	return cur, nil
}

// ListOrganizations returns all organizations sorted by creation time.
func (m *MemoryRepository) ListOrganizations(_ context.Context) ([]Organization, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Organization, 0, len(m.orgs))
	for _, org := range m.orgs {
		out = append(out, org)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// GetMembershipByOrgAndAccount loads a membership by orgID and accountID.
func (m *MemoryRepository) GetMembershipByOrgAndAccount(_ context.Context, orgID, accountID string) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, mem := range m.members {
		if mem.OrgID == orgID && mem.AccountID == accountID {
			return mem, nil
		}
	}
	return Member{}, ErrNotFound
}

// GetMembershipByTenantAndAccount loads a membership by tenantID and accountID.
func (m *MemoryRepository) GetMembershipByTenantAndAccount(_ context.Context, tenantID, accountID string) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, mem := range m.members {
		if mem.TenantID == tenantID && mem.AccountID == accountID {
			return mem, nil
		}
	}
	return Member{}, ErrNotFound
}

// GetMembershipByAccount loads the first membership for accountID.
func (m *MemoryRepository) GetMembershipByAccount(_ context.Context, accountID string) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var matched []Member
	for _, mem := range m.members {
		if mem.AccountID == accountID {
			matched = append(matched, mem)
		}
	}
	if len(matched) == 0 {
		return Member{}, ErrNotFound
	}
	sort.Slice(matched, func(i, j int) bool {
		if !matched[i].CreatedAt.Equal(matched[j].CreatedAt) {
			return matched[i].CreatedAt.Before(matched[j].CreatedAt)
		}
		return matched[i].ID < matched[j].ID
	})
	return matched[0], nil
}

// ListMembershipsByAccount loads all enterprise memberships for accountID in
// deterministic order.
func (m *MemoryRepository) ListMembershipsByAccount(_ context.Context, accountID string) ([]Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Member
	for _, mem := range m.members {
		if mem.AccountID == accountID {
			out = append(out, mem)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TenantID != out[j].TenantID {
			return out[i].TenantID < out[j].TenantID
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (m *MemoryRepository) clampSSOSessionExpiryLocked(accountID, tenantID string, now, expiresAt time.Time, maxLife time.Duration) time.Time {
	effective := expiresAt.UTC()
	if maxLife > 0 {
		if capAt := now.Add(maxLife); capAt.Before(effective) {
			effective = capAt
		}
	}
	applyTenant := func(tid string) {
		if tid == "" {
			return
		}
		for _, pol := range m.policies {
			if pol.TenantID == tid {
				if policyMax := sessionTTLHoursDuration(pol.MaxSessionTTLHours); policyMax > 0 {
					if capAt := now.Add(policyMax); capAt.Before(effective) {
						effective = capAt
					}
				}
			}
		}
	}
	applyTenant(tenantID)
	for _, mem := range m.members {
		if mem.AccountID == accountID && mem.Status == MemberStatusActive {
			applyTenant(mem.TenantID)
		}
	}
	return effective
}

// GetMembershipByID loads a membership by orgID and memberID.
func (m *MemoryRepository) GetMembershipByID(_ context.Context, orgID, memberID string) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	mem, ok := m.members[memberID]
	if !ok || mem.OrgID != orgID {
		return Member{}, ErrNotFound
	}
	return mem, nil
}

// GetMembershipBySSOSubject loads a membership bound to an SSO provider subject.
func (m *MemoryRepository) GetMembershipBySSOSubject(_ context.Context, orgID, providerID, subject string) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, mem := range m.members {
		if mem.OrgID == orgID && mem.SSOProviderID == providerID && mem.SSOSubject == subject {
			return mem, nil
		}
	}
	return Member{}, ErrNotFound
}

// ListMemberships returns memberships matching optional status and role filters.
func (m *MemoryRepository) ListMemberships(_ context.Context, orgID, statusFilter, roleFilter string, limit, offset int) ([]Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Member
	for _, mem := range m.members {
		if mem.OrgID != orgID {
			continue
		}
		if statusFilter != "" && mem.Status != statusFilter {
			continue
		}
		if roleFilter != "" && mem.Role != roleFilter {
			continue
		}
		out = append(out, mem)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	if offset >= len(out) {
		return []Member{}, nil
	}
	end := min(offset+limit, len(out))
	return out[offset:end], nil
}

// CountOccupiedSeats counts occupied seats in orgID.
func (m *MemoryRepository) CountOccupiedSeats(_ context.Context, orgID string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.countOccupiedSeatsLocked(orgID), nil
}

func (m *MemoryRepository) countOccupiedSeatsLocked(orgID string) int {
	count := 0
	for _, mem := range m.members {
		if mem.OrgID == orgID && mem.SeatOccupied {
			count++
		}
	}
	return count
}

// CountActiveOwners counts active owner memberships in orgID.
func (m *MemoryRepository) CountActiveOwners(_ context.Context, orgID string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.countActiveOwnersLocked(orgID), nil
}

func (m *MemoryRepository) countActiveOwnersLocked(orgID string) int {
	count := 0
	for _, mem := range m.members {
		if mem.OrgID == orgID && mem.Role == RoleOwner && mem.Status == MemberStatusActive {
			count++
		}
	}
	return count
}

// EnsureOwnerMembership creates an active owner membership for accountID if missing.
func (m *MemoryRepository) EnsureOwnerMembership(_ context.Context, orgID, tenantID, accountID string) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, mem := range m.members {
		if mem.OrgID == orgID && mem.AccountID == accountID {
			return mem, nil
		}
	}
	role := RoleMember
	if m.countActiveOwnersLocked(orgID) == 0 {
		role = RoleOwner
	}
	now := m.now().UTC()
	email := m.accountEmails[accountID]
	if email == "" {
		email = accountID + "@enterprise.local"
	}
	actorID := m.accountActors[tenantID+"|"+accountID]
	mem := Member{
		ID:           idgen.New("member"),
		OrgID:        orgID,
		TenantID:     tenantID,
		AccountID:    accountID,
		ActorID:      actorID,
		Email:        email,
		Role:         role,
		Status:       MemberStatusActive,
		SeatOccupied: true,
		JoinedAt:     &now,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	m.members[mem.ID] = mem
	return mem, nil
}

// UpsertMembership inserts or updates a membership row.
func (m *MemoryRepository) UpsertMembership(_ context.Context, member Member) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	for id, existing := range m.members {
		if existing.OrgID == member.OrgID && existing.AccountID == member.AccountID {
			existing.Role = member.Role
			existing.Status = member.Status
			existing.SeatOccupied = member.SeatOccupied
			if member.ActorID != "" {
				existing.ActorID = member.ActorID
			}
			if member.Email != "" {
				existing.Email = member.Email
			}
			if member.SSOProviderID != "" {
				existing.SSOProviderID = member.SSOProviderID
			}
			if member.SSOSubject != "" {
				existing.SSOSubject = member.SSOSubject
			}
			existing.Department = member.Department
			if existing.JoinedAt == nil && member.JoinedAt != nil {
				j := member.JoinedAt.UTC()
				existing.JoinedAt = &j
			}
			if member.Status != MemberStatusOffboarded {
				existing.OffboardedAt = nil
				existing.OffboardedByAccountID = ""
				existing.OffboardReason = ""
			}
			existing.UpdatedAt = now
			m.members[id] = existing
			return existing, nil
		}
	}
	if member.ID == "" {
		member.ID = idgen.New("member")
	}
	if member.Email == "" {
		member.Email = m.accountEmails[member.AccountID]
	}
	if member.CreatedAt.IsZero() {
		member.CreatedAt = now
	}
	member.UpdatedAt = now
	m.members[member.ID] = member
	return member, nil
}

// UpdateMembershipTx atomically checks last-owner protection and seat cap, then updates.
func (m *MemoryRepository) UpdateMembershipTx(_ context.Context, params UpdateMembershipTxParams) (Member, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.members[params.MemberID]
	if !ok || cur.OrgID != params.OrgID {
		return Member{}, ErrNotFound
	}
	if cur.Role == RoleOwner && cur.Status == MemberStatusActive &&
		(params.Role != RoleOwner || params.Status != MemberStatusActive) {
		if m.countActiveOwnersLocked(params.OrgID) <= 1 {
			return Member{}, ErrLastOwnerProtected
		}
	}
	if !cur.SeatOccupied && params.SeatOccupied && params.SeatCap > 0 {
		if m.countOccupiedSeatsLocked(params.OrgID)+1 > params.SeatCap {
			return Member{}, ErrSeatCapExceeded
		}
	}
	now := m.now().UTC()
	cur.Role = params.Role
	cur.Status = params.Status
	cur.SeatOccupied = params.SeatOccupied
	cur.Department = params.Department
	if cur.Status == MemberStatusOffboarded && cur.OffboardedAt == nil {
		cur.OffboardedAt = &now
	} else if cur.Status != MemberStatusOffboarded {
		cur.OffboardedAt = nil
	}
	cur.UpdatedAt = now
	m.members[cur.ID] = cur
	if params.Status == MemberStatusSuspended {
		var suspendedHashes [][]byte
		for _, sess := range m.sessions {
			if sess.AccountID == cur.AccountID && sess.RevokedAt == nil {
				revokedAt := now
				sess.RevokedAt = &revokedAt
				sess.RevokedReason = "admin_revoked"
				suspendedHashes = append(suspendedHashes, bytes.Clone(sess.TokenHash))
			}
		}
		if params.RevokedSessionTokenHashes != nil {
			*params.RevokedSessionTokenHashes = suspendedHashes
		}
	}
	if params.Audit != nil {
		if _, err := m.appendAuditLocked(*params.Audit); err != nil {
			return Member{}, err
		}
	}
	return cur, nil
}

// OffboardMemberTx executes atomic member offboarding in memory.
func (m *MemoryRepository) OffboardMemberTx(_ context.Context, params OffboardMemberTxParams) (OffboardResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	target, ok := m.members[params.MemberID]
	if !ok || target.OrgID != params.OrgID {
		return OffboardResult{}, ErrNotFound
	}
	if target.Role == RoleOwner && target.Status == MemberStatusActive {
		if m.countActiveOwnersLocked(params.OrgID) <= 1 {
			return OffboardResult{}, ErrLastOwnerProtected
		}
	}

	now := m.now().UTC()
	target.Status = MemberStatusOffboarded
	target.SeatOccupied = false
	if target.OffboardedAt == nil {
		target.OffboardedAt = &now
	}
	target.OffboardedByAccountID = params.ActorAccountID
	target.OffboardReason = params.Reason
	target.UpdatedAt = now
	m.members[target.ID] = target

	// Revoke auth sessions.
	var tokenHashes [][]byte
	for _, sess := range m.sessions {
		if sess.AccountID == target.AccountID && sess.RevokedAt == nil {
			revokedAt := now
			sess.RevokedAt = &revokedAt
			sess.RevokedReason = "offboarded"
			tokenHashes = append(tokenHashes, bytes.Clone(sess.TokenHash))
		}
	}

	// Revoke paired phones.
	revokedPhones := int64(m.accountPhones[target.AccountID])
	m.accountPhones[target.AccountID] = 0

	// Revoke enterprise inference tokens.
	var revokedTokens int64
	for id, tok := range m.tokens {
		if tok.OrgID == params.OrgID && tok.AccountID == target.AccountID && tok.RevokedAt == nil {
			revokedAt := now
			tok.RevokedAt = &revokedAt
			tok.RevokedByAccountID = params.ActorAccountID
			tok.RevokedReason = "offboarded"
			m.tokens[id] = tok
			revokedTokens++
		}
	}

	// Invalidate local computers credential generation.
	var invalidatedComputers int64
	if target.ActorID != "" {
		key := params.TenantID + "|" + target.ActorID
		if gen, exists := m.actorComputerGen[key]; exists {
			m.actorComputerGen[key] = gen + 1
			invalidatedComputers = 1
		}
	}

	// Revoke all pending invitations matching the offboarded member's email.
	var revokedInvitations int64
	normTargetEmail := normalizeEmail(target.Email)
	if normTargetEmail != "" {
		for id, inv := range m.invitations {
			if inv.OrgID == params.OrgID && inv.Status == InvitationStatusPending && normalizeEmail(inv.Email) == normTargetEmail {
				revokedAt := now
				inv.Status = InvitationStatusRevoked
				inv.RevokedAt = &revokedAt
				m.invitations[id] = inv
				revokedInvitations++
			}
		}
	}

	auditIn := params.Audit
	if auditIn.Metadata == nil {
		auditIn.Metadata = map[string]any{}
	}
	auditIn.Metadata["revoked_sessions_count"] = len(tokenHashes)
	auditIn.Metadata["revoked_inference_tokens_count"] = revokedTokens
	auditIn.Metadata["revoked_pending_invitations_count"] = revokedInvitations
	auditIn.Metadata["revoked_paired_phones_count"] = revokedPhones
	auditIn.Metadata["invalidated_computers_count"] = invalidatedComputers
	if _, err := m.appendAuditLocked(auditIn); err != nil {
		return OffboardResult{}, err
	}

	return OffboardResult{
		Member:                      target,
		RevokedSessionsCount:        int64(len(tokenHashes)),
		RevokedInferenceTokensCount: revokedTokens,
		RevokedPairedPhonesCount:    revokedPhones,
		InvalidatedComputersCount:   invalidatedComputers,
		RevokedSessionTokenHashes:   tokenHashes,
	}, nil
}

// CreateInvitation creates a pending invitation.
func (m *MemoryRepository) CreateInvitation(_ context.Context, params CreateInvitationParams) (Invitation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	normEmail := normalizeEmail(params.Email)
	for _, inv := range m.invitations {
		if inv.OrgID == params.OrgID && inv.Status == InvitationStatusPending && normalizeEmail(inv.Email) == normEmail {
			return Invitation{}, ErrConflict
		}
	}
	now := m.now().UTC()
	inv := Invitation{
		ID:                 params.ID,
		OrgID:              params.OrgID,
		TenantID:           params.TenantID,
		Email:              normEmail,
		Role:               params.Role,
		Status:             InvitationStatusPending,
		InvitedByAccountID: params.InvitedByAccountID,
		ExpiresAt:          params.ExpiresAt.UTC(),
		CreatedAt:          now,
	}
	m.invitations[inv.ID] = inv
	m.invitationByHash[hex.EncodeToString(params.TokenHash)] = inv.ID
	return inv, nil
}

// ListInvitations lists invitations for orgID.
func (m *MemoryRepository) ListInvitations(_ context.Context, orgID, statusFilter string, limit int) ([]Invitation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Invitation
	for _, inv := range m.invitations {
		if inv.OrgID != orgID {
			continue
		}
		if statusFilter != "" && inv.Status != statusFilter {
			continue
		}
		out = append(out, inv)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// GetInvitationByTokenHash loads an invitation by SHA-256 token hash.
func (m *MemoryRepository) GetInvitationByTokenHash(_ context.Context, tokenHash []byte) (Invitation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	id, ok := m.invitationByHash[hex.EncodeToString(tokenHash)]
	if !ok {
		return Invitation{}, ErrNotFound
	}
	return m.invitations[id], nil
}

// RevokeInvitation revokes a pending invitation.
func (m *MemoryRepository) RevokeInvitation(_ context.Context, orgID, invitationID string) (Invitation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	inv, ok := m.invitations[invitationID]
	if !ok || inv.OrgID != orgID || inv.Status != InvitationStatusPending {
		return Invitation{}, ErrNotFound
	}
	now := m.now().UTC()
	inv.Status = InvitationStatusRevoked
	inv.RevokedAt = &now
	m.invitations[inv.ID] = inv
	return inv, nil
}

// AcceptInvitationTx atomically redeems an invitation token in memory.
func (m *MemoryRepository) AcceptInvitationTx(_ context.Context, params AcceptInvitationTxParams) (AcceptInvitationTxResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	invID, ok := m.invitationByHash[hex.EncodeToString(params.TokenHash)]
	if !ok {
		return AcceptInvitationTxResult{}, ErrInvalidInviteToken
	}
	inv := m.invitations[invID]
	now := m.now().UTC()
	if inv.Status != InvitationStatusPending || !inv.ExpiresAt.After(now) {
		return AcceptInvitationTxResult{}, ErrInvalidInviteToken
	}
	accountID, actorID := m.ensureAccountAndActorLocked(inv.TenantID, inv.Email, params.DisplayName)

	alreadyOccupied := false
	var existingID string
	for id, mem := range m.members {
		if mem.OrgID == inv.OrgID && mem.AccountID == accountID {
			if mem.Status == MemberStatusOffboarded {
				return AcceptInvitationTxResult{}, ErrMemberOffboarded
			}
			if mem.Status == MemberStatusSuspended {
				return AcceptInvitationTxResult{}, ErrMemberSuspended
			}
			alreadyOccupied = mem.SeatOccupied
			existingID = id
			break
		}
	}
	if !alreadyOccupied && params.SeatCap > 0 && m.countOccupiedSeatsLocked(inv.OrgID)+1 > params.SeatCap {
		return AcceptInvitationTxResult{}, ErrSeatCapExceeded
	}

	inv.Status = InvitationStatusAccepted
	inv.AcceptedByAccountID = accountID
	inv.AcceptedAt = &now
	m.invitations[inv.ID] = inv

	if existingID == "" {
		existingID = idgen.New("member")
	}
	mem := Member{
		ID:                 existingID,
		OrgID:              inv.OrgID,
		TenantID:           inv.TenantID,
		AccountID:          accountID,
		ActorID:            actorID,
		Email:              inv.Email,
		Role:               inv.Role,
		Status:             MemberStatusActive,
		SeatOccupied:       true,
		InvitedByAccountID: inv.InvitedByAccountID,
		JoinedAt:           &now,
		CreatedAt:          now,
		UpdatedAt:          now,
	}
	m.members[mem.ID] = mem

	auditIn := params.Audit
	auditIn.OrgID = inv.OrgID
	auditIn.TenantID = inv.TenantID
	auditIn.TargetType = "enterprise_membership"
	auditIn.TargetID = mem.ID
	if auditIn.Actor.AccountID == "" {
		auditIn.Actor.AccountID = accountID
		auditIn.Actor.ActorID = actorID
		auditIn.Actor.Email = inv.Email
		auditIn.Actor.Role = inv.Role
	}
	if _, err := m.appendAuditLocked(auditIn); err != nil {
		return AcceptInvitationTxResult{}, err
	}
	return AcceptInvitationTxResult{Invitation: inv, Member: mem}, nil
}

// InsertLicense stores a verified license record.
func (m *MemoryRepository) InsertLicense(_ context.Context, rec LicenseRecord) (LicenseRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, list := range m.licenses {
		for _, existing := range list {
			if existing.LicenseID == rec.LicenseID {
				return LicenseRecord{}, ErrConflict
			}
		}
	}
	if rec.InstalledAt.IsZero() {
		rec.InstalledAt = m.now().UTC()
	}
	m.licenses[rec.OrgID] = append([]LicenseRecord{rec}, m.licenses[rec.OrgID]...)
	return rec, nil
}

// GetLatestActiveLicense returns the newest non-revoked license for orgID.
func (m *MemoryRepository) GetLatestActiveLicense(_ context.Context, orgID string) (LicenseRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, rec := range m.licenses[orgID] {
		if rec.RevokedAt == nil {
			return rec, nil
		}
	}
	return LicenseRecord{}, ErrNotFound
}

// GetLicenseState loads persisted license watermark state.
func (m *MemoryRepository) GetLicenseState(_ context.Context, orgID string) (LicenseState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	st, ok := m.licenseStates[orgID]
	if !ok {
		return LicenseState{}, ErrNotFound
	}
	return st, nil
}

// UpsertLicenseState updates the monotonic high-water mark and license state.
func (m *MemoryRepository) UpsertLicenseState(_ context.Context, state LicenseState) (LicenseState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	if existing, ok := m.licenseStates[state.OrgID]; ok {
		if existing.HighWaterMarkAt.After(state.HighWaterMarkAt) {
			state.HighWaterMarkAt = existing.HighWaterMarkAt
		}
		if state.ClockRollbackDetectedAt == nil {
			state.ClockRollbackDetectedAt = existing.ClockRollbackDetectedAt
		}
		if existing.ClockRollbackSeconds > state.ClockRollbackSeconds {
			state.ClockRollbackSeconds = existing.ClockRollbackSeconds
		}
	}
	state.UpdatedAt = now
	m.licenseStates[state.OrgID] = state
	return state, nil
}

package service

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

// ListSSOProviders lists all SSO providers for orgID.
func (m *MemoryRepository) ListSSOProviders(_ context.Context, orgID string) ([]SSOProvider, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []SSOProvider
	for _, p := range m.ssoProviders {
		if p.OrgID == orgID {
			out = append(out, cloneSSOProvider(p))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Slug != out[j].Slug {
			return out[i].Slug < out[j].Slug
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// ListEnabledSSOProvidersPublic lists enabled SSO providers for login screens.
func (m *MemoryRepository) ListEnabledSSOProvidersPublic(_ context.Context) ([]PublicSSOProvider, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []PublicSSOProvider
	for _, p := range m.ssoProviders {
		if !p.Enabled {
			continue
		}
		out = append(out, PublicSSOProvider{
			ID:             p.ID,
			OrgID:          p.OrgID,
			Slug:           p.Slug,
			DisplayName:    p.DisplayName,
			Protocol:       p.Protocol,
			EnforceSSOOnly: p.EnforceSSOOnly,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Slug != out[j].Slug {
			return out[i].Slug < out[j].Slug
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// GetSSOProviderByID loads a provider by orgID and providerID.
func (m *MemoryRepository) GetSSOProviderByID(_ context.Context, orgID, providerID string) (SSOProvider, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.ssoProviders[providerID]
	if !ok || p.OrgID != orgID {
		return SSOProvider{}, ErrNotFound
	}
	return cloneSSOProvider(p), nil
}

// GetSSOProviderByIDGlobal loads an enabled provider by ID.
func (m *MemoryRepository) GetSSOProviderByIDGlobal(_ context.Context, providerID string) (SSOProvider, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.ssoProviders[providerID]
	if !ok || !p.Enabled {
		return SSOProvider{}, ErrNotFound
	}
	return cloneSSOProvider(p), nil
}

// GetSSOProviderBySlug loads an enabled provider by slug.
func (m *MemoryRepository) GetSSOProviderBySlug(_ context.Context, slug string) (SSOProvider, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.ssoProviders {
		if p.Slug == slug && p.Enabled {
			return cloneSSOProvider(p), nil
		}
	}
	return SSOProvider{}, ErrNotFound
}

// CreateSSOProvider inserts a new SSO provider.
func (m *MemoryRepository) CreateSSOProvider(_ context.Context, provider SSOProvider) (SSOProvider, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.ssoProviders {
		if p.OrgID == provider.OrgID && p.Slug == provider.Slug {
			return SSOProvider{}, ErrConflict
		}
	}
	now := m.now().UTC()
	provider.CreatedAt = now
	provider.UpdatedAt = now
	provider.HasClientSecret = strings.TrimSpace(provider.ClientSecretEncrypted) != ""
	m.ssoProviders[provider.ID] = cloneSSOProvider(provider)
	return cloneSSOProvider(provider), nil
}

// UpdateSSOProvider updates an existing SSO provider.
func (m *MemoryRepository) UpdateSSOProvider(_ context.Context, provider SSOProvider) (SSOProvider, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.ssoProviders[provider.ID]
	if !ok || cur.OrgID != provider.OrgID {
		return SSOProvider{}, ErrNotFound
	}
	provider.CreatedAt = cur.CreatedAt
	provider.UpdatedAt = m.now().UTC()
	provider.HasClientSecret = strings.TrimSpace(provider.ClientSecretEncrypted) != ""
	m.ssoProviders[provider.ID] = cloneSSOProvider(provider)
	return cloneSSOProvider(provider), nil
}

// DeleteSSOProvider deletes an SSO provider.
func (m *MemoryRepository) DeleteSSOProvider(_ context.Context, orgID, providerID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.ssoProviders[providerID]
	if !ok || p.OrgID != orgID {
		return false, nil
	}
	delete(m.ssoProviders, providerID)
	return true, nil
}

// CreateOIDCState persists a single-use OIDC state entry.
func (m *MemoryRepository) CreateOIDCState(_ context.Context, st OIDCState) (OIDCState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := hex.EncodeToString(st.StateHash)
	if _, exists := m.oidcStates[key]; exists {
		return OIDCState{}, ErrConflict
	}
	st.CreatedAt = m.now().UTC()
	st.StateHash = bytes.Clone(st.StateHash)
	m.oidcStates[key] = st
	return st, nil
}

// ConsumeOIDCState atomically consumes an unexpired, unconsumed OIDC state.
func (m *MemoryRepository) ConsumeOIDCState(_ context.Context, stateHash []byte) (OIDCState, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := hex.EncodeToString(stateHash)
	st, ok := m.oidcStates[key]
	now := m.now().UTC()
	if !ok || st.ConsumedAt != nil || !st.ExpiresAt.After(now) {
		return OIDCState{}, ErrOIDCStateInvalid
	}
	st.ConsumedAt = &now
	m.oidcStates[key] = st
	return st, nil
}

// ProvisionSSOSessionTx atomically resolves or JIT-provisions a member and mints an auth session.
func (m *MemoryRepository) ProvisionSSOSessionTx(_ context.Context, params ProvisionSSOSessionTxParams) (AuthSessionResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	email := normalizeEmail(params.Email)

	if !params.EmailVerified {
		return AuthSessionResult{}, ErrEmailNotVerified
	}

	var (
		existing               *Member
		matchedBySubject       bool
		existingAccountByEmail bool
	)
	for _, mem := range m.members {
		if mem.OrgID == params.OrgID && mem.SSOProviderID == params.ProviderID && mem.SSOSubject == params.Subject {
			cp := mem
			existing = &cp
			matchedBySubject = true
			break
		}
	}
	if existing == nil && email != "" {
		if accID, ok := m.accountsByEmail[email]; ok {
			existingAccountByEmail = true
			for _, mem := range m.members {
				if mem.OrgID == params.OrgID && mem.AccountID == accID {
					cp := mem
					existing = &cp
					break
				}
			}
		}
	}

	var member Member
	if existing != nil {
		switch existing.Status {
		case MemberStatusOffboarded:
			return AuthSessionResult{}, ErrMemberOffboarded
		case MemberStatusSuspended:
			return AuthSessionResult{}, ErrMemberSuspended
		}
		if !matchedBySubject {
			if strings.TrimSpace(existing.SSOSubject) != "" || strings.TrimSpace(existing.SSOProviderID) != "" {
				return AuthSessionResult{}, fmt.Errorf("%w: account is already bound to a different SSO subject", ErrSSOAccountLinkDenied)
			}
			if isPrivilegedEnterpriseRole(existing.Role) {
				return AuthSessionResult{}, fmt.Errorf("%w: privileged role %q cannot be auto-linked by SSO email", ErrSSOAccountLinkDenied, existing.Role)
			}
		}
		member = *existing
		if params.MappedRole != "" && member.Role != RoleOwner {
			member.Role = params.MappedRole
		}
		member.SSOProviderID = params.ProviderID
		member.SSOSubject = params.Subject
		member.Status = MemberStatusActive
		member.SeatOccupied = true
		member.UpdatedAt = now
		m.members[member.ID] = member
	} else {
		if existingAccountByEmail {
			return AuthSessionResult{}, fmt.Errorf("%w: pre-existing local account cannot be claimed via SSO JIT", ErrSSOAccountLinkDenied)
		}
		if !params.JITProvisioningEnabled {
			return AuthSessionResult{}, ErrJITDisabled
		}
		if !params.AllowNewSeats {
			return AuthSessionResult{}, ErrLicenseExpiredReadOnly
		}
		if params.SeatCap > 0 && m.countOccupiedSeatsLocked(params.OrgID)+1 > params.SeatCap {
			return AuthSessionResult{}, ErrSeatCapExceeded
		}
		accID, actorID := m.ensureAccountAndActorLocked(params.TenantID, email, params.DisplayName)
		role := params.MappedRole
		if !IsValidRole(role) {
			role = RoleMember
		}
		member = Member{
			ID:            idgen.New("member"),
			OrgID:         params.OrgID,
			TenantID:      params.TenantID,
			AccountID:     accID,
			ActorID:       actorID,
			Email:         email,
			Role:          role,
			Status:        MemberStatusActive,
			SeatOccupied:  true,
			SSOProviderID: params.ProviderID,
			SSOSubject:    params.Subject,
			JoinedAt:      &now,
			CreatedAt:     now,
			UpdatedAt:     now,
		}
		m.members[member.ID] = member
	}

	displayName := m.accountDisplayNames[member.AccountID]
	if displayName == "" {
		displayName = params.DisplayName
	}
	sessID := idgen.New("session")
	sessRec := &MemorySessionRecord{
		ID:               sessID,
		AccountID:        member.AccountID,
		Email:            member.Email,
		AccountCreatedAt: m.accountCreatedAt[member.AccountID],
		HumanActorID:     member.ActorID,
		HumanTenantID:    params.TenantID,
		HumanDisplayName: displayName,
		TokenHash:        bytes.Clone(params.SessionTokenHash),
		CreatedAt:        now,
		ExpiresAt:        params.SessionExpiresAt.UTC(),
	}
	m.sessions[hex.EncodeToString(params.SessionTokenHash)] = sessRec

	auditIn := params.Audit
	auditIn.OrgID = params.OrgID
	auditIn.TenantID = params.TenantID
	auditIn.Actor.AccountID = member.AccountID
	auditIn.Actor.ActorID = member.ActorID
	auditIn.Actor.Email = member.Email
	auditIn.Actor.Role = member.Role
	auditIn.TargetType = "auth_session"
	auditIn.TargetID = sessID
	if _, err := m.appendAuditLocked(auditIn); err != nil {
		return AuthSessionResult{}, err
	}

	return AuthSessionResult{
		SessionID:        sessID,
		AccountID:        member.AccountID,
		Email:            member.Email,
		AccountCreatedAt: sessRec.AccountCreatedAt,
		HumanActorID:     member.ActorID,
		HumanTenantID:    params.TenantID,
		HumanDisplayName: displayName,
		CreatedAt:        now,
		ExpiresAt:        sessRec.ExpiresAt,
		Member:           member,
	}, nil
}

// GetSecurityPolicyByOrgID loads a security policy by orgID.
func (m *MemoryRepository) GetSecurityPolicyByOrgID(_ context.Context, orgID string) (SecurityPolicy, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	pol, ok := m.policies[orgID]
	if !ok {
		return SecurityPolicy{}, ErrNotFound
	}
	return cloneSecurityPolicy(pol), nil
}

// GetSecurityPolicyByTenantID loads a security policy by tenantID.
func (m *MemoryRepository) GetSecurityPolicyByTenantID(_ context.Context, tenantID string) (SecurityPolicy, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, pol := range m.policies {
		if pol.TenantID == tenantID {
			return cloneSecurityPolicy(pol), nil
		}
	}
	return SecurityPolicy{}, ErrNotFound
}

// UpsertSecurityPolicy inserts or updates the security policy with monotonic policy_version.
func (m *MemoryRepository) UpsertSecurityPolicy(_ context.Context, pol SecurityPolicy) (SecurityPolicy, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	if cur, ok := m.policies[pol.OrgID]; ok {
		pol.PolicyVersion = cur.PolicyVersion + 1
		pol.CreatedAt = cur.CreatedAt
	} else {
		pol.PolicyVersion = 1
		pol.CreatedAt = now
	}
	pol.UpdatedAt = now
	m.policies[pol.OrgID] = cloneSecurityPolicy(pol)
	return cloneSecurityPolicy(pol), nil
}

// AppendAuditEvent appends a SHA-256 hash-chained audit event.
func (m *MemoryRepository) AppendAuditEvent(_ context.Context, in AppendAuditInput) (AuditEventRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.appendAuditLocked(in)
}

func (m *MemoryRepository) appendAuditLocked(in AppendAuditInput) (AuditEventRecord, error) {
	events := m.auditEvents[in.OrgID]
	nextSeq := int64(len(events) + 1)
	prevHash := license.GenesisEventHash
	if len(events) > 0 {
		prevHash = events[len(events)-1].EventHash
	}
	occurredAt := in.OccurredAt.UTC().Truncate(time.Microsecond)
	if occurredAt.IsZero() {
		occurredAt = m.now().UTC().Truncate(time.Microsecond)
	}
	eventID := idgen.New("audit")
	severity := in.Severity
	if severity == "" {
		severity = "info"
	}
	metaRaw := MarshalJSONObject(in.Metadata)

	hashInput := license.AuditEventRecord{
		ID:             eventID,
		OrgID:          in.OrgID,
		TenantID:       in.TenantID,
		ChainSeq:       nextSeq,
		OccurredAt:     occurredAt,
		Category:       in.Category,
		Action:         in.Action,
		Outcome:        in.Outcome,
		Severity:       severity,
		ActorAccountID: in.Actor.AccountID,
		ActorActorID:   in.Actor.ActorID,
		ActorEmail:     in.Actor.Email,
		ActorRole:      in.Actor.Role,
		TargetType:     in.TargetType,
		TargetID:       in.TargetID,
		RequestID:      in.Actor.RequestID,
		ClientIP:       in.Actor.ClientIP,
		UserAgent:      in.Actor.UserAgent,
		Metadata:       json.RawMessage(metaRaw),
		PrevHash:       prevHash,
	}
	eventHash, err := license.ComputeAuditEventHash(hashInput)
	if err != nil {
		return AuditEventRecord{}, err
	}
	rec := AuditEventRecord{
		ID:             eventID,
		OrgID:          in.OrgID,
		TenantID:       in.TenantID,
		ChainSeq:       nextSeq,
		OccurredAt:     occurredAt,
		Category:       in.Category,
		Action:         in.Action,
		Outcome:        in.Outcome,
		Severity:       severity,
		ActorAccountID: in.Actor.AccountID,
		ActorActorID:   in.Actor.ActorID,
		ActorEmail:     in.Actor.Email,
		ActorRole:      in.Actor.Role,
		TargetType:     in.TargetType,
		TargetID:       in.TargetID,
		RequestID:      in.Actor.RequestID,
		ClientIP:       in.Actor.ClientIP,
		UserAgent:      in.Actor.UserAgent,
		Metadata:       UnmarshalJSONObject(metaRaw),
		PrevHash:       prevHash,
		EventHash:      eventHash,
	}
	m.auditEvents[in.OrgID] = append(events, rec)
	return rec, nil
}

// ListAuditEvents lists audit events in descending chain_seq order.
func (m *MemoryRepository) ListAuditEvents(_ context.Context, orgID string, filter AuditListFilter) ([]AuditEventRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	all := m.auditEvents[orgID]
	out := make([]AuditEventRecord, 0, min(len(all), filter.Limit))
	for i := len(all) - 1; i >= 0; i-- {
		ev := all[i]
		if filter.Category != "" && ev.Category != filter.Category {
			continue
		}
		if filter.Action != "" && ev.Action != filter.Action {
			continue
		}
		if filter.Outcome != "" && ev.Outcome != filter.Outcome {
			continue
		}
		if filter.ActorAccountID != "" && ev.ActorAccountID != filter.ActorAccountID {
			continue
		}
		if filter.BeforeSeq > 0 && ev.ChainSeq >= filter.BeforeSeq {
			continue
		}
		out = append(out, ev)
		if filter.Limit > 0 && len(out) >= filter.Limit {
			break
		}
	}
	return out, nil
}

// ListAuditEventsRange lists audit events in ascending chain_seq order.
func (m *MemoryRepository) ListAuditEventsRange(_ context.Context, orgID string, fromSeq, toSeq int64, maxRows int) ([]AuditEventRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	all := m.auditEvents[orgID]
	var out []AuditEventRecord
	for _, ev := range all {
		if ev.ChainSeq < fromSeq {
			continue
		}
		if toSeq > 0 && ev.ChainSeq > toSeq {
			continue
		}
		out = append(out, ev)
		if maxRows > 0 && len(out) >= maxRows {
			break
		}
	}
	return out, nil
}

// CountAuditEvents returns total audit event count for orgID.
func (m *MemoryRepository) CountAuditEvents(_ context.Context, orgID string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return int64(len(m.auditEvents[orgID])), nil
}

// AggregateAgentUsage returns seeded agent_usage_buckets totals for tenantID.
func (m *MemoryRepository) AggregateAgentUsage(_ context.Context, tenantID string, _, _ time.Time) (AgentUsageTotals, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.agentUsage[tenantID], nil
}

// AggregateInferenceUsage sums daily inference pool usage for orgID.
func (m *MemoryRepository) AggregateInferenceUsage(_ context.Context, orgID string, from, to time.Time) (InferenceUsageTotals, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var totals InferenceUsageTotals
	for _, rec := range m.usageDaily {
		if rec.OrgID != orgID {
			continue
		}
		if !from.IsZero() && rec.UsageDate.Before(dayStartUTC(from)) {
			continue
		}
		if !to.IsZero() && rec.UsageDate.After(dayStartUTC(to)) {
			continue
		}
		totals.RequestCount += rec.RequestCount
		totals.ErrorCount += rec.ErrorCount
		totals.PromptTokens += rec.PromptTokens
		totals.CompletionTokens += rec.CompletionTokens
		totals.TotalTokens += rec.TotalTokens
	}
	return totals, nil
}

// ListInferenceNodes lists all inference nodes for orgID.
func (m *MemoryRepository) ListInferenceNodes(_ context.Context, orgID string) ([]InferenceNode, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []InferenceNode
	for _, n := range m.nodes {
		if n.OrgID == orgID {
			out = append(out, cloneInferenceNode(n))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Weight != out[j].Weight {
			return out[i].Weight > out[j].Weight
		}
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// ListActiveInferenceNodes lists active non-unhealthy nodes for orgID.
func (m *MemoryRepository) ListActiveInferenceNodes(_ context.Context, orgID string) ([]InferenceNode, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []InferenceNode
	for _, n := range m.nodes {
		if n.OrgID == orgID && n.Status == "active" && n.HealthStatus != "unhealthy" {
			out = append(out, cloneInferenceNode(n))
		}
	}
	return out, nil
}

// GetInferenceNode loads a single node by ID.
func (m *MemoryRepository) GetInferenceNode(_ context.Context, orgID, nodeID string) (InferenceNode, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, ok := m.nodes[nodeID]
	if !ok || n.OrgID != orgID {
		return InferenceNode{}, ErrNotFound
	}
	return cloneInferenceNode(n), nil
}

// CreateInferenceNode inserts a new node.
func (m *MemoryRepository) CreateInferenceNode(_ context.Context, node InferenceNode) (InferenceNode, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, existing := range m.nodes {
		if existing.OrgID == node.OrgID && existing.Name == node.Name {
			return InferenceNode{}, ErrConflict
		}
	}
	now := m.now().UTC()
	if node.HealthStatus == "" {
		node.HealthStatus = "unknown"
	}
	node.HasAPIKey = strings.TrimSpace(node.APIKeyEncrypted) != ""
	node.CreatedAt = now
	node.UpdatedAt = now
	m.nodes[node.ID] = cloneInferenceNode(node)
	return cloneInferenceNode(node), nil
}

// UpdateInferenceNode updates an existing node.
func (m *MemoryRepository) UpdateInferenceNode(_ context.Context, node InferenceNode) (InferenceNode, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.nodes[node.ID]
	if !ok || cur.OrgID != node.OrgID {
		return InferenceNode{}, ErrNotFound
	}
	for _, existing := range m.nodes {
		if existing.OrgID == node.OrgID && existing.ID != node.ID && existing.Name == node.Name {
			return InferenceNode{}, ErrConflict
		}
	}
	node.HealthStatus = cur.HealthStatus
	node.LastHealthCheckAt = cur.LastHealthCheckAt
	node.LastLatencyMs = cur.LastLatencyMs
	node.LastError = cur.LastError
	node.CreatedAt = cur.CreatedAt
	node.UpdatedAt = m.now().UTC()
	node.HasAPIKey = strings.TrimSpace(node.APIKeyEncrypted) != ""
	m.nodes[node.ID] = cloneInferenceNode(node)
	return cloneInferenceNode(node), nil
}

// UpdateInferenceNodeHealth records probe health metadata.
func (m *MemoryRepository) UpdateInferenceNodeHealth(_ context.Context, orgID, nodeID, healthStatus string, latencyMs *int, lastErr string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.nodes[nodeID]
	if !ok || cur.OrgID != orgID {
		return nil
	}
	now := m.now().UTC()
	cur.HealthStatus = healthStatus
	cur.LastHealthCheckAt = &now
	cur.LastLatencyMs = latencyMs
	cur.LastError = lastErr
	cur.UpdatedAt = now
	m.nodes[nodeID] = cur
	return nil
}

// DeleteInferenceNode removes a node.
func (m *MemoryRepository) DeleteInferenceNode(_ context.Context, orgID, nodeID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, ok := m.nodes[nodeID]
	if !ok || n.OrgID != orgID {
		return false, nil
	}
	delete(m.nodes, nodeID)
	return true, nil
}

// CountInferenceNodes returns the node count for orgID.
func (m *MemoryRepository) CountInferenceNodes(_ context.Context, orgID string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	count := 0
	for _, n := range m.nodes {
		if n.OrgID == orgID {
			count++
		}
	}
	return count, nil
}

// ListInferenceQuotas lists quota rules for orgID.
func (m *MemoryRepository) ListInferenceQuotas(_ context.Context, orgID string) ([]InferenceQuota, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []InferenceQuota
	for _, q := range m.quotas {
		if q.OrgID == orgID {
			out = append(out, cloneInferenceQuota(q))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ScopeType != out[j].ScopeType {
			return out[i].ScopeType < out[j].ScopeType
		}
		return out[i].ScopeID < out[j].ScopeID
	})
	return out, nil
}

// UpsertInferenceQuota inserts or replaces a quota rule for (org, scope_type, scope_id).
func (m *MemoryRepository) UpsertInferenceQuota(_ context.Context, quota InferenceQuota) (InferenceQuota, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now().UTC()
	for id, existing := range m.quotas {
		if existing.OrgID == quota.OrgID && existing.ScopeType == quota.ScopeType && existing.ScopeID == quota.ScopeID {
			quota.ID = id
			quota.CreatedAt = existing.CreatedAt
			quota.UpdatedAt = now
			m.quotas[id] = cloneInferenceQuota(quota)
			return cloneInferenceQuota(quota), nil
		}
	}
	quota.CreatedAt = now
	quota.UpdatedAt = now
	m.quotas[quota.ID] = cloneInferenceQuota(quota)
	return cloneInferenceQuota(quota), nil
}

// DeleteInferenceQuota deletes a quota rule by ID.
func (m *MemoryRepository) DeleteInferenceQuota(_ context.Context, orgID, quotaID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	q, ok := m.quotas[quotaID]
	if !ok || q.OrgID != orgID {
		return false, nil
	}
	delete(m.quotas, quotaID)
	return true, nil
}

// CreateInferenceToken stores a hashed bearer token.
func (m *MemoryRepository) CreateInferenceToken(_ context.Context, tok InferenceToken, tokenHash []byte) (InferenceToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	hashKey := hex.EncodeToString(tokenHash)
	if _, exists := m.tokenHashToID[hashKey]; exists {
		return InferenceToken{}, ErrConflict
	}
	tok.CreatedAt = m.now().UTC()
	tok.AllowedModels = cloneStrings(tok.AllowedModels)
	m.tokens[tok.ID] = tok
	m.tokenHashToID[hashKey] = tok.ID
	return tok, nil
}

// GetInferenceTokenByHash loads an active, unexpired inference token by hash.
func (m *MemoryRepository) GetInferenceTokenByHash(_ context.Context, tokenHash []byte) (InferenceToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	id, ok := m.tokenHashToID[hex.EncodeToString(tokenHash)]
	if !ok {
		return InferenceToken{}, ErrNotFound
	}
	tok := m.tokens[id]
	if tok.RevokedAt != nil {
		return InferenceToken{}, ErrNotFound
	}
	if tok.ExpiresAt != nil && !tok.ExpiresAt.After(m.now().UTC()) {
		return InferenceToken{}, ErrNotFound
	}
	return tok, nil
}

// GetInferenceTokenByID loads an inference token by ID.
func (m *MemoryRepository) GetInferenceTokenByID(_ context.Context, orgID, tokenID string) (InferenceToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	tok, ok := m.tokens[tokenID]
	if !ok || tok.OrgID != orgID {
		return InferenceToken{}, ErrNotFound
	}
	return tok, nil
}

// ListInferenceTokens lists tokens for orgID with optional account filter.
func (m *MemoryRepository) ListInferenceTokens(_ context.Context, orgID, accountIDFilter string) ([]InferenceToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []InferenceToken
	for _, tok := range m.tokens {
		if tok.OrgID != orgID {
			continue
		}
		if accountIDFilter != "" && tok.AccountID != accountIDFilter {
			continue
		}
		out = append(out, tok)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	return out, nil
}

// TouchInferenceTokenUsed records last_used_at.
func (m *MemoryRepository) TouchInferenceTokenUsed(_ context.Context, tokenID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	tok, ok := m.tokens[tokenID]
	if !ok || tok.RevokedAt != nil {
		return nil
	}
	now := m.now().UTC()
	tok.LastUsedAt = &now
	m.tokens[tokenID] = tok
	return nil
}

// RevokeInferenceToken marks an inference token revoked.
func (m *MemoryRepository) RevokeInferenceToken(_ context.Context, orgID, tokenID, revokedByAccountID, reason string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	tok, ok := m.tokens[tokenID]
	if !ok || tok.OrgID != orgID || tok.RevokedAt != nil {
		return false, nil
	}
	now := m.now().UTC()
	tok.RevokedAt = &now
	tok.RevokedByAccountID = revokedByAccountID
	tok.RevokedReason = reason
	m.tokens[tokenID] = tok
	return true, nil
}

// AddInferenceUsageDaily increments daily inference usage aggregates.
func (m *MemoryRepository) AddInferenceUsageDaily(_ context.Context, rec InferenceUsageDaily) (InferenceUsageDaily, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	day := dayStartUTC(rec.UsageDate)
	key := fmt.Sprintf("%s|%s|%s|%s|%s", rec.OrgID, day.Format("2006-01-02"), rec.AccountID, rec.NodeID, rec.Model)
	cur := m.usageDaily[key]
	cur.OrgID = rec.OrgID
	cur.TenantID = rec.TenantID
	cur.UsageDate = day
	cur.AccountID = rec.AccountID
	cur.NodeID = rec.NodeID
	cur.Model = rec.Model
	cur.RequestCount += rec.RequestCount
	cur.ErrorCount += rec.ErrorCount
	cur.PromptTokens += rec.PromptTokens
	cur.CompletionTokens += rec.CompletionTokens
	cur.TotalTokens += rec.TotalTokens
	cur.TotalLatencyMs += rec.TotalLatencyMs
	cur.UpdatedAt = m.now().UTC()
	m.usageDaily[key] = cur
	return cur, nil
}

// GetInferenceUsageDailyForAccount returns one account's totals for a UTC day.
func (m *MemoryRepository) GetInferenceUsageDailyForAccount(_ context.Context, orgID, accountID string, day time.Time) (InferenceUsageTotals, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	want := dayStartUTC(day)
	var totals InferenceUsageTotals
	for _, rec := range m.usageDaily {
		if rec.OrgID == orgID && rec.AccountID == accountID && rec.UsageDate.Equal(want) {
			totals.RequestCount += rec.RequestCount
			totals.ErrorCount += rec.ErrorCount
			totals.PromptTokens += rec.PromptTokens
			totals.CompletionTokens += rec.CompletionTokens
			totals.TotalTokens += rec.TotalTokens
		}
	}
	return totals, nil
}

// GetInferenceUsageRangeForAccount returns one account's totals across a UTC date range.
func (m *MemoryRepository) GetInferenceUsageRangeForAccount(_ context.Context, orgID, accountID string, from, to time.Time) (InferenceUsageTotals, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	fromDay := dayStartUTC(from)
	toDay := dayStartUTC(to)
	var totals InferenceUsageTotals
	for _, rec := range m.usageDaily {
		if rec.OrgID != orgID || rec.AccountID != accountID {
			continue
		}
		if rec.UsageDate.Before(fromDay) || rec.UsageDate.After(toDay) {
			continue
		}
		totals.RequestCount += rec.RequestCount
		totals.ErrorCount += rec.ErrorCount
		totals.PromptTokens += rec.PromptTokens
		totals.CompletionTokens += rec.CompletionTokens
		totals.TotalTokens += rec.TotalTokens
	}
	return totals, nil
}

// ListInferenceUsageDaily queries daily inference usage aggregates with filters.
func (m *MemoryRepository) ListInferenceUsageDaily(_ context.Context, orgID string, from, to time.Time, accountID, nodeID, model string, limit int) ([]InferenceUsageDaily, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	fromDay := dayStartUTC(from)
	toDay := dayStartUTC(to)
	var out []InferenceUsageDaily
	for _, rec := range m.usageDaily {
		if rec.OrgID != orgID {
			continue
		}
		if rec.UsageDate.Before(fromDay) || rec.UsageDate.After(toDay) {
			continue
		}
		if accountID != "" && rec.AccountID != accountID {
			continue
		}
		if nodeID != "" && rec.NodeID != nodeID {
			continue
		}
		if model != "" && rec.Model != model {
			continue
		}
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].UsageDate.Equal(out[j].UsageDate) {
			return out[i].UsageDate.After(out[j].UsageDate)
		}
		if out[i].AccountID != out[j].AccountID {
			return out[i].AccountID < out[j].AccountID
		}
		return out[i].Model < out[j].Model
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *MemoryRepository) ensureAccountAndActorLocked(tenantID, email, displayName string) (accountID, actorID string) {
	norm := normalizeEmail(email)
	now := m.now().UTC()
	accountID, ok := m.accountsByEmail[norm]
	if !ok {
		accountID = idgen.New("account")
		m.accountsByEmail[norm] = accountID
		m.accountEmails[accountID] = norm
		m.accountCreatedAt[accountID] = now
	}
	key := tenantID + "|" + accountID
	actorID, ok = m.accountActors[key]
	if !ok {
		actorID = idgen.New("actor")
		m.accountActors[key] = actorID
	}
	if strings.TrimSpace(displayName) != "" {
		m.accountDisplayNames[accountID] = strings.TrimSpace(displayName)
	} else if m.accountDisplayNames[accountID] == "" {
		if at := strings.IndexByte(norm, '@'); at > 0 {
			m.accountDisplayNames[accountID] = norm[:at]
		} else {
			m.accountDisplayNames[accountID] = norm
		}
	}
	return accountID, actorID
}

func dayStartUTC(t time.Time) time.Time {
	u := t.UTC()
	return time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC)
}

func cloneSSOProvider(p SSOProvider) SSOProvider {
	cp := p
	cp.Scopes = cloneStrings(p.Scopes)
	cp.AllowedEmailDomains = cloneStrings(p.AllowedEmailDomains)
	cp.RoleMapping = maps.Clone(p.RoleMapping)
	if cp.RoleMapping == nil {
		cp.RoleMapping = map[string]string{}
	}
	cp.ExtraConfig = UnmarshalJSONObject(MarshalJSONObject(p.ExtraConfig))
	return cp
}

func cloneSecurityPolicy(p SecurityPolicy) SecurityPolicy {
	cp := p
	cp.AllowedModelProviders = cloneStrings(p.AllowedModelProviders)
	cp.AllowedEgressCIDRs = cloneStrings(p.AllowedEgressCIDRs)
	cp.AllowedMCPServers = cloneStrings(p.AllowedMCPServers)
	cp.LockedFields = cloneStrings(p.LockedFields)
	cp.CustomRules = UnmarshalJSONObject(MarshalJSONObject(p.CustomRules))
	return cp
}

func cloneInferenceNode(n InferenceNode) InferenceNode {
	cp := n
	cp.Models = cloneStrings(n.Models)
	cp.HardwareInfo = UnmarshalJSONObject(MarshalJSONObject(n.HardwareInfo))
	if n.LastHealthCheckAt != nil {
		t := *n.LastHealthCheckAt
		cp.LastHealthCheckAt = &t
	}
	if n.LastLatencyMs != nil {
		v := *n.LastLatencyMs
		cp.LastLatencyMs = &v
	}
	return cp
}

func cloneInferenceQuota(q InferenceQuota) InferenceQuota {
	cp := q
	cp.AllowedModels = slices.Clone(q.AllowedModels)
	if cp.AllowedModels == nil {
		cp.AllowedModels = []string{}
	}
	return cp
}

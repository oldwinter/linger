package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
)

// ListSSOProviders lists all SSO providers for orgID.
func (r *PostgresRepository) ListSSOProviders(ctx context.Context, orgID string) ([]SSOProvider, error) {
	rows, err := r.queries.ListEnterpriseSSOProviders(ctx, orgID)
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]SSOProvider, 0, len(rows))
	for _, row := range rows {
		out = append(out, ssoProviderFromStore(row))
	}
	return out, nil
}

// ListEnabledSSOProvidersPublic lists enabled SSO providers for unauthenticated login screens.
func (r *PostgresRepository) ListEnabledSSOProvidersPublic(ctx context.Context) ([]PublicSSOProvider, error) {
	rows, err := r.queries.ListEnabledEnterpriseSSOProvidersPublic(ctx)
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]PublicSSOProvider, 0, len(rows))
	for _, row := range rows {
		out = append(out, PublicSSOProvider{
			ID:             row.ID,
			OrgID:          row.OrgID,
			Slug:           row.Slug,
			DisplayName:    row.DisplayName,
			Protocol:       row.Protocol,
			EnforceSSOOnly: row.EnforceSsoOnly,
		})
	}
	return out, nil
}

// GetSSOProviderByID loads a provider scoped to orgID.
func (r *PostgresRepository) GetSSOProviderByID(ctx context.Context, orgID, providerID string) (SSOProvider, error) {
	row, err := r.queries.GetEnterpriseSSOProviderByID(ctx, store.GetEnterpriseSSOProviderByIDParams{
		OrgID: orgID,
		ID:    providerID,
	})
	if err != nil {
		return SSOProvider{}, mapPGError(err)
	}
	return ssoProviderFromStore(row), nil
}

// GetSSOProviderByIDGlobal loads an enabled provider by global provider ID.
func (r *PostgresRepository) GetSSOProviderByIDGlobal(ctx context.Context, providerID string) (SSOProvider, error) {
	var row store.EnterpriseSsoProvider
	err := r.pool.QueryRow(ctx, `
		SELECT id, org_id, tenant_id, slug, display_name, protocol, enabled,
		       issuer_url, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
		       client_id, client_secret_encrypted, scopes, allowed_email_domains,
		       default_role, role_claim_name, role_mapping_json,
		       jit_provisioning_enabled, enforce_sso_only, extra_config_json,
		       created_by_account_id, created_at, updated_at
		FROM enterprise_sso_providers
		WHERE id = $1 AND enabled = true`, providerID).Scan(
		&row.ID, &row.OrgID, &row.TenantID, &row.Slug, &row.DisplayName, &row.Protocol, &row.Enabled,
		&row.IssuerUrl, &row.AuthorizationEndpoint, &row.TokenEndpoint, &row.UserinfoEndpoint, &row.JwksUri,
		&row.ClientID, &row.ClientSecretEncrypted, &row.Scopes, &row.AllowedEmailDomains,
		&row.DefaultRole, &row.RoleClaimName, &row.RoleMappingJson,
		&row.JitProvisioningEnabled, &row.EnforceSsoOnly, &row.ExtraConfigJson,
		&row.CreatedByAccountID, &row.CreatedAt, &row.UpdatedAt,
	)
	if err != nil {
		return SSOProvider{}, mapPGError(err)
	}
	return ssoProviderFromStore(row), nil
}

// GetSSOProviderBySlug loads an enabled SSO provider by slug.
func (r *PostgresRepository) GetSSOProviderBySlug(ctx context.Context, slug string) (SSOProvider, error) {
	row, err := r.queries.GetEnterpriseSSOProviderBySlug(ctx, slug)
	if err != nil {
		return SSOProvider{}, mapPGError(err)
	}
	return ssoProviderFromStore(row), nil
}

// CreateSSOProvider inserts a new enterprise SSO provider.
func (r *PostgresRepository) CreateSSOProvider(ctx context.Context, provider SSOProvider) (SSOProvider, error) {
	roleMappingRaw, err := json.Marshal(nonNilStringMap(provider.RoleMapping))
	if err != nil {
		return SSOProvider{}, err
	}
	row, err := r.queries.CreateEnterpriseSSOProvider(ctx, store.CreateEnterpriseSSOProviderParams{
		ID:                     provider.ID,
		OrgID:                  provider.OrgID,
		TenantID:               provider.TenantID,
		Slug:                   provider.Slug,
		DisplayName:            provider.DisplayName,
		Protocol:               provider.Protocol,
		Enabled:                provider.Enabled,
		IssuerUrl:              provider.IssuerURL,
		AuthorizationEndpoint:  provider.AuthorizationEndpoint,
		TokenEndpoint:          provider.TokenEndpoint,
		UserinfoEndpoint:       provider.UserinfoEndpoint,
		JwksUri:                provider.JWKSUri,
		ClientID:               provider.ClientID,
		ClientSecretEncrypted:  provider.ClientSecretEncrypted,
		Scopes:                 nonNilStrings(provider.Scopes),
		AllowedEmailDomains:    nonNilStrings(provider.AllowedEmailDomains),
		DefaultRole:            provider.DefaultRole,
		RoleClaimName:          provider.RoleClaimName,
		RoleMappingJson:        roleMappingRaw,
		JitProvisioningEnabled: provider.JITProvisioningEnabled,
		EnforceSsoOnly:         provider.EnforceSSOOnly,
		ExtraConfigJson:        MarshalJSONObject(provider.ExtraConfig),
		CreatedByAccountID:     toPGText(provider.CreatedByAccountID),
	})
	if err != nil {
		return SSOProvider{}, mapPGError(err)
	}
	return ssoProviderFromStore(row), nil
}

// UpdateSSOProvider updates an existing enterprise SSO provider.
func (r *PostgresRepository) UpdateSSOProvider(ctx context.Context, provider SSOProvider) (SSOProvider, error) {
	roleMappingRaw, err := json.Marshal(nonNilStringMap(provider.RoleMapping))
	if err != nil {
		return SSOProvider{}, err
	}
	row, err := r.queries.UpdateEnterpriseSSOProvider(ctx, store.UpdateEnterpriseSSOProviderParams{
		OrgID:                  provider.OrgID,
		ID:                     provider.ID,
		DisplayName:            provider.DisplayName,
		Enabled:                provider.Enabled,
		IssuerUrl:              provider.IssuerURL,
		AuthorizationEndpoint:  provider.AuthorizationEndpoint,
		TokenEndpoint:          provider.TokenEndpoint,
		UserinfoEndpoint:       provider.UserinfoEndpoint,
		JwksUri:                provider.JWKSUri,
		ClientID:               provider.ClientID,
		ClientSecretEncrypted:  provider.ClientSecretEncrypted,
		Scopes:                 nonNilStrings(provider.Scopes),
		AllowedEmailDomains:    nonNilStrings(provider.AllowedEmailDomains),
		DefaultRole:            provider.DefaultRole,
		RoleClaimName:          provider.RoleClaimName,
		RoleMappingJson:        roleMappingRaw,
		JitProvisioningEnabled: provider.JITProvisioningEnabled,
		EnforceSsoOnly:         provider.EnforceSSOOnly,
		ExtraConfigJson:        MarshalJSONObject(provider.ExtraConfig),
	})
	if err != nil {
		return SSOProvider{}, mapPGError(err)
	}
	return ssoProviderFromStore(row), nil
}

// DeleteSSOProvider deletes an SSO provider by orgID and providerID.
func (r *PostgresRepository) DeleteSSOProvider(ctx context.Context, orgID, providerID string) (bool, error) {
	affected, err := r.queries.DeleteEnterpriseSSOProvider(ctx, store.DeleteEnterpriseSSOProviderParams{
		OrgID: orgID,
		ID:    providerID,
	})
	return affected > 0, mapPGError(err)
}

// CreateOIDCState persists a single-use OIDC PKCE state entry.
func (r *PostgresRepository) CreateOIDCState(ctx context.Context, st OIDCState) (OIDCState, error) {
	row, err := r.queries.CreateEnterpriseOIDCState(ctx, store.CreateEnterpriseOIDCStateParams{
		StateHash:             st.StateHash,
		OrgID:                 st.OrgID,
		ProviderID:            st.ProviderID,
		Nonce:                 st.Nonce,
		PkceVerifierEncrypted: st.PKCEVerifierEncrypted,
		RedirectUri:           st.RedirectURI,
		PostLoginPath:         st.PostLoginPath,
		ClientIp:              st.ClientIP,
		ExpiresAt:             toPGTimestamptz(st.ExpiresAt),
	})
	if err != nil {
		return OIDCState{}, mapPGError(err)
	}
	return oidcStateFromStore(row), nil
}

// ConsumeOIDCState atomically marks an unexpired unconsumed state as consumed.
func (r *PostgresRepository) ConsumeOIDCState(ctx context.Context, stateHash []byte) (OIDCState, error) {
	row, err := r.queries.ConsumeEnterpriseOIDCState(ctx, stateHash)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return OIDCState{}, ErrOIDCStateInvalid
		}
		return OIDCState{}, mapPGError(err)
	}
	return oidcStateFromStore(row), nil
}

// ProvisionSSOSessionTx atomically resolves or JIT-provisions the SSO member
// under tenantmembership.Lock, enforces seat cap, mints an auth_sessions row,
// and appends the auth.sso_login audit event.
func (r *PostgresRepository) ProvisionSSOSessionTx(ctx context.Context, params ProvisionSSOSessionTxParams) (AuthSessionResult, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return AuthSessionResult{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err := tenantmembership.Lock(ctx, q, params.TenantID); err != nil {
		return AuthSessionResult{}, err
	}

	if !params.EmailVerified {
		return AuthSessionResult{}, ErrEmailNotVerified
	}

	var (
		existingMember         *Member
		matchedBySubject       bool
		existingAccountByEmail bool
	)
	if row, err := q.GetEnterpriseMembershipBySSOSubject(ctx, store.GetEnterpriseMembershipBySSOSubjectParams{
		OrgID:         params.OrgID,
		SsoProviderID: toPGText(params.ProviderID),
		SsoSubject:    toPGText(params.Subject),
	}); err == nil {
		m := memberFromJoinRow(
			row.ID, row.OrgID, row.TenantID, row.AccountID, row.ActorID, row.AccountEmail,
			row.Role, row.Status, row.SeatOccupied, row.SsoProviderID, row.SsoSubject,
			row.Department, row.InvitedByAccountID, row.JoinedAt, row.OffboardedAt,
			row.OffboardedByAccountID, row.OffboardReason, row.CreatedAt, row.UpdatedAt,
		)
		existingMember = &m
		matchedBySubject = true
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return AuthSessionResult{}, mapPGError(err)
	}

	email := normalizeEmail(params.Email)
	if existingMember == nil && email != "" {
		if acc, err := q.GetAccountByEmail(ctx, email); err == nil {
			existingAccountByEmail = true
			if row, mErr := q.GetEnterpriseMembershipByOrgAndAccount(ctx, store.GetEnterpriseMembershipByOrgAndAccountParams{
				OrgID:     params.OrgID,
				AccountID: acc.ID,
			}); mErr == nil {
				m := memberFromJoinRow(
					row.ID, row.OrgID, row.TenantID, row.AccountID, row.ActorID, row.AccountEmail,
					row.Role, row.Status, row.SeatOccupied, row.SsoProviderID, row.SsoSubject,
					row.Department, row.InvitedByAccountID, row.JoinedAt, row.OffboardedAt,
					row.OffboardedByAccountID, row.OffboardReason, row.CreatedAt, row.UpdatedAt,
				)
				existingMember = &m
			} else if !errors.Is(mErr, pgx.ErrNoRows) {
				return AuthSessionResult{}, mapPGError(mErr)
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return AuthSessionResult{}, mapPGError(err)
		}
	}

	var (
		accountID        string
		actorID          string
		accountEmail     string
		accountCreatedAt time.Time
		humanDisplayName string
		finalMember      Member
	)

	if existingMember != nil {
		switch existingMember.Status {
		case MemberStatusOffboarded:
			return AuthSessionResult{}, ErrMemberOffboarded
		case MemberStatusSuspended:
			return AuthSessionResult{}, ErrMemberSuspended
		}
		if !matchedBySubject {
			if linkErr := validateSSOEmailFallbackLink(*existingMember); linkErr != nil {
				return AuthSessionResult{}, linkErr
			}
		}
		accountID = existingMember.AccountID
		actorID = existingMember.ActorID
		accountEmail = existingMember.Email

		role := existingMember.Role
		if params.MappedRole != "" && existingMember.Role != RoleOwner {
			role = params.MappedRole
		}
		now := time.Now().UTC()
		finalMember, err = upsertAndLoadMemberTx(ctx, q, store.UpsertEnterpriseMembershipParams{
			ID:            existingMember.ID,
			OrgID:         params.OrgID,
			TenantID:      params.TenantID,
			AccountID:     accountID,
			ActorID:       toPGText(actorID),
			Role:          role,
			Status:        MemberStatusActive,
			SeatOccupied:  true,
			SsoProviderID: toPGText(params.ProviderID),
			SsoSubject:    toPGText(params.Subject),
			Department:    existingMember.Department,
			JoinedAt:      toPGTimestamptz(now),
		})
		if err != nil {
			return AuthSessionResult{}, err
		}
	} else {
		if existingAccountByEmail {
			return AuthSessionResult{}, errSSOJITExistingAccountDenied()
		}
		if !params.JITProvisioningEnabled {
			return AuthSessionResult{}, ErrJITDisabled
		}
		if !params.AllowNewSeats {
			return AuthSessionResult{}, ErrLicenseExpiredReadOnly
		}
		if params.SeatCap > 0 {
			occupied, err := q.CountOccupiedEnterpriseSeats(ctx, params.OrgID)
			if err != nil {
				return AuthSessionResult{}, mapPGError(err)
			}
			if int(occupied)+1 > params.SeatCap {
				return AuthSessionResult{}, ErrSeatCapExceeded
			}
		}
		accountEmail = email
		accountID, actorID, err = ensureEnterpriseAccountAndActorTx(ctx, tx, params.TenantID, accountEmail, params.DisplayName, params.PasswordHash)
		if err != nil {
			return AuthSessionResult{}, err
		}
		role := params.MappedRole
		if !IsValidRole(role) {
			role = RoleMember
		}
		now := time.Now().UTC()
		finalMember, err = upsertAndLoadMemberTx(ctx, q, store.UpsertEnterpriseMembershipParams{
			ID:            idgen.New("member"),
			OrgID:         params.OrgID,
			TenantID:      params.TenantID,
			AccountID:     accountID,
			ActorID:       toPGText(actorID),
			Role:          role,
			Status:        MemberStatusActive,
			SeatOccupied:  true,
			SsoProviderID: toPGText(params.ProviderID),
			SsoSubject:    toPGText(params.Subject),
			JoinedAt:      toPGTimestamptz(now),
		})
		if err != nil {
			return AuthSessionResult{}, err
		}
	}

	// Load joined account/actor details.
	if err := tx.QueryRow(ctx, `SELECT email, created_at FROM accounts WHERE id = $1`, accountID).Scan(&accountEmail, &accountCreatedAt); err != nil {
		return AuthSessionResult{}, mapPGError(err)
	}
	if err := tx.QueryRow(ctx, `SELECT id, display_name FROM actors WHERE tenant_id = $1 AND account_id = $2 AND kind = 'human' LIMIT 1`, params.TenantID, accountID).Scan(&actorID, &humanDisplayName); err != nil {
		return AuthSessionResult{}, mapPGError(err)
	}

	maxLife := params.SessionMaxLifetime
	if maxLife <= 0 {
		maxLife = 30 * 24 * time.Hour
	}
	strictestHours, err := q.GetStrictestEnterpriseMaxSessionTTLHours(ctx, store.GetStrictestEnterpriseMaxSessionTTLHoursParams{
		TenantIds: []string{params.TenantID},
		AccountID: accountID,
	})
	if err != nil {
		return AuthSessionResult{}, mapPGError(err)
	}
	if policyMax := sessionTTLHoursDuration(int(strictestHours)); policyMax > 0 && policyMax < maxLife {
		maxLife = policyMax
	}
	createdSess, err := q.CreateSession(ctx, store.CreateSessionParams{
		ID:          idgen.New("session"),
		AccountID:   accountID,
		TokenHash:   params.SessionTokenHash,
		ExpiresAt:   toPGTimestamptz(params.SessionExpiresAt),
		MaxLifetime: pgtype.Interval{Microseconds: maxLife.Microseconds(), Valid: true},
	})
	if err != nil {
		return AuthSessionResult{}, mapPGError(err)
	}

	auditIn := params.Audit
	auditIn.OrgID = params.OrgID
	auditIn.TenantID = params.TenantID
	auditIn.Actor.AccountID = accountID
	auditIn.Actor.ActorID = actorID
	auditIn.Actor.Email = accountEmail
	auditIn.Actor.Role = finalMember.Role
	auditIn.TargetType = "auth_session"
	auditIn.TargetID = createdSess.ID
	if _, err := appendAuditEventTx(ctx, q, auditIn); err != nil {
		return AuthSessionResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return AuthSessionResult{}, err
	}
	return AuthSessionResult{
		SessionID:        createdSess.ID,
		AccountID:        accountID,
		Email:            accountEmail,
		AccountCreatedAt: accountCreatedAt.UTC(),
		HumanActorID:     actorID,
		HumanTenantID:    params.TenantID,
		HumanDisplayName: humanDisplayName,
		CreatedAt:        createdSess.CreatedAt.Time.UTC(),
		ExpiresAt:        createdSess.ExpiresAt.Time.UTC(),
		Member:           finalMember,
	}, nil
}

// ListMembershipsByAccount loads all enterprise memberships for accountID in
// deterministic order.
func (r *PostgresRepository) ListMembershipsByAccount(ctx context.Context, accountID string) ([]Member, error) {
	if r == nil || r.pool == nil {
		return nil, errors.New("database pool is not configured")
	}
	rows, err := r.pool.Query(ctx, `
		SELECT m.id, m.org_id, m.tenant_id, m.account_id, m.actor_id, a.email,
		       m.role, m.status, m.seat_occupied, m.sso_provider_id, m.sso_subject,
		       m.department, m.invited_by_account_id, m.joined_at, m.offboarded_at,
		       m.offboarded_by_account_id, m.offboard_reason, m.created_at, m.updated_at
		FROM enterprise_memberships m
		JOIN accounts a ON a.id = m.account_id
		WHERE m.account_id = $1
		ORDER BY m.tenant_id ASC, m.id ASC`, accountID)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()
	var out []Member
	for rows.Next() {
		mem, scanErr := scanJoinedMember(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, mem)
	}
	if err := rows.Err(); err != nil {
		return nil, mapPGError(err)
	}
	return out, nil
}

// GetSecurityPolicyByOrgID loads the organization security policy by orgID.
func (r *PostgresRepository) GetSecurityPolicyByOrgID(ctx context.Context, orgID string) (SecurityPolicy, error) {
	row, err := r.queries.GetEnterpriseSecurityPolicyByOrgID(ctx, orgID)
	if err != nil {
		return SecurityPolicy{}, mapPGError(err)
	}
	return securityPolicyFromStore(row), nil
}

// GetSecurityPolicyByTenantID loads the organization security policy by tenantID.
func (r *PostgresRepository) GetSecurityPolicyByTenantID(ctx context.Context, tenantID string) (SecurityPolicy, error) {
	row, err := r.queries.GetEnterpriseSecurityPolicyByTenantID(ctx, tenantID)
	if err != nil {
		return SecurityPolicy{}, mapPGError(err)
	}
	return securityPolicyFromStore(row), nil
}

// GetStrictestMaxSessionTTLHours resolves the strictest positive
// max_session_ttl_hours cap across tenantIDs and accountID's active enterprise
// memberships or non-inactive actor tenants in one indexed query.
func (r *PostgresRepository) GetStrictestMaxSessionTTLHours(ctx context.Context, accountID string, tenantIDs []string) (int, bool, error) {
	if r == nil || r.queries == nil {
		return 0, false, errors.New("database pool is not configured")
	}
	hours, err := r.queries.GetStrictestEnterpriseMaxSessionTTLHours(ctx, store.GetStrictestEnterpriseMaxSessionTTLHoursParams{
		TenantIds: nonNilStrings(tenantIDs),
		AccountID: strings.TrimSpace(accountID),
	})
	if err != nil {
		return 0, false, mapPGError(err)
	}
	if hours <= 0 {
		return 0, false, nil
	}
	if hours > maxEnterpriseSessionTTLHours {
		hours = maxEnterpriseSessionTTLHours
	}
	return int(hours), true, nil
}

// UpsertSecurityPolicy inserts or updates the organization security policy and bumps policy_version.
func (r *PostgresRepository) UpsertSecurityPolicy(ctx context.Context, pol SecurityPolicy) (SecurityPolicy, error) {
	row, err := r.queries.UpsertEnterpriseSecurityPolicy(ctx, upsertEnterpriseSecurityPolicyParams(pol))
	if err != nil {
		return SecurityPolicy{}, mapPGError(err)
	}
	return securityPolicyFromStore(row), nil
}

// UpsertSecurityPolicyAndClampSessions atomically persists the organization
// security policy and clamps active auth_sessions (browser and paired-phone)
// belonging to pol.TenantID to the updated max_session_ttl_hours cap.
func (r *PostgresRepository) UpsertSecurityPolicyAndClampSessions(ctx context.Context, pol SecurityPolicy) (UpsertSecurityPolicyResult, error) {
	if r == nil || r.pool == nil {
		return UpsertSecurityPolicyResult{}, errors.New("database pool is not configured")
	}
	const maxAttempts = 3
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		res, err := r.upsertSecurityPolicyAndClampSessionsOnce(ctx, pol)
		if err == nil {
			return res, nil
		}
		lastErr = err
		if !pgutil.IsRetryableTransaction(err) || attempt == maxAttempts-1 || ctx.Err() != nil {
			break
		}
		timer := time.NewTimer(time.Duration(attempt+1) * 5 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return UpsertSecurityPolicyResult{}, ctx.Err()
		case <-timer.C:
		}
	}
	if pgutil.IsRetryableTransaction(lastErr) {
		return UpsertSecurityPolicyResult{}, fmt.Errorf("%w: concurrent security policy update conflict", ErrConflict)
	}
	return UpsertSecurityPolicyResult{}, mapPGError(lastErr)
}

func (r *PostgresRepository) upsertSecurityPolicyAndClampSessionsOnce(ctx context.Context, pol SecurityPolicy) (UpsertSecurityPolicyResult, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return UpsertSecurityPolicyResult{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)

	row, err := q.UpsertEnterpriseSecurityPolicy(ctx, upsertEnterpriseSecurityPolicyParams(pol))
	if err != nil {
		return UpsertSecurityPolicyResult{}, err
	}

	var clamped []ClampedSession
	if maxLife := sessionTTLHoursDuration(int(row.MaxSessionTtlHours)); maxLife > 0 {
		clampedRows, clampErr := q.ClampTenantAuthSessions(ctx, store.ClampTenantAuthSessionsParams{
			TenantID:    row.TenantID,
			MaxLifetime: pgtype.Interval{Microseconds: maxLife.Microseconds(), Valid: true},
		})
		if clampErr != nil {
			return UpsertSecurityPolicyResult{}, clampErr
		}
		clamped = make([]ClampedSession, 0, len(clampedRows))
		affectedAccounts := make([]string, 0, len(clampedRows))
		seenAccounts := make(map[string]struct{}, len(clampedRows))
		for _, cr := range clampedRows {
			clamped = append(clamped, ClampedSession{
				SessionID:  cr.ID,
				AccountID:  cr.AccountID,
				TokenHash:  append([]byte(nil), cr.TokenHash...),
				ExpiresAt:  cr.ExpiresAt.Time.UTC(),
				ExpiredNow: cr.ExpiredNow,
			})
			if cr.AccountID != "" {
				if _, seen := seenAccounts[cr.AccountID]; !seen {
					seenAccounts[cr.AccountID] = struct{}{}
					affectedAccounts = append(affectedAccounts, cr.AccountID)
				}
			}
		}
		if len(affectedAccounts) > 0 {
			if revokeErr := document.RevokeTenantAccountsDocumentCollaborationTx(
				ctx, tx, row.TenantID, affectedAccounts, pol.UpdatedByAccountID,
			); revokeErr != nil {
				return UpsertSecurityPolicyResult{}, revokeErr
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return UpsertSecurityPolicyResult{}, err
	}
	return UpsertSecurityPolicyResult{
		Policy:          securityPolicyFromStore(row),
		ClampedSessions: clamped,
	}, nil
}

func upsertEnterpriseSecurityPolicyParams(pol SecurityPolicy) store.UpsertEnterpriseSecurityPolicyParams {
	return store.UpsertEnterpriseSecurityPolicyParams{
		OrgID:                     pol.OrgID,
		TenantID:                  pol.TenantID,
		AirgapZeroEgress:          pol.AirgapZeroEgress,
		BlockPublicCloudModels:    pol.BlockPublicCloudModels,
		AllowedModelProviders:     nonNilStrings(pol.AllowedModelProviders),
		AllowedEgressCidrs:        nonNilStrings(pol.AllowedEgressCIDRs),
		AllowExternalMcp:          pol.AllowExternalMCP,
		AllowedMcpServers:         nonNilStrings(pol.AllowedMCPServers),
		AllowWebSearch:            pol.AllowWebSearch,
		AllowMobileRelay:          pol.AllowMobileRelay,
		AllowSkillExternalInstall: pol.AllowSkillExternalInstall,
		RequireSsoLogin:           pol.RequireSSOLogin,
		MaxSessionTtlHours:        int32(pol.MaxSessionTTLHours),
		AuditRetentionDays:        int32(pol.AuditRetentionDays),
		DlpRedactSecrets:          pol.DLPRedactSecrets,
		CustomRulesJson:           MarshalJSONObject(pol.CustomRules),
		LockedFields:              nonNilStrings(pol.LockedFields),
		UpdatedByAccountID:        toPGText(pol.UpdatedByAccountID),
	}
}

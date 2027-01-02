package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
)

// PostgresRepository persists enterprise domain state and transactions in PostgreSQL.
type PostgresRepository struct {
	pool    *pgxpool.Pool
	queries *store.Queries
}

// NewPostgresRepository creates a PostgresRepository backed by pool.
func NewPostgresRepository(pool *pgxpool.Pool) *PostgresRepository {
	var q *store.Queries
	if pool != nil {
		q = store.New(pool)
	}
	return &PostgresRepository{pool: pool, queries: q}
}

func mapPGError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.ConstraintName)
		case "23514", "22P02", "22021", "22P05":
			return fmt.Errorf("%w: %s", ErrInvalidInput, pgErr.Message)
		}
	}
	return err
}

func toPGText(s string) pgtype.Text {
	return pgtype.Text{String: s, Valid: s != ""}
}

func toPGTimestamptz(t time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: t.UTC(), Valid: !t.IsZero()}
}

func toPGTimestamptzPtr(t *time.Time) pgtype.Timestamptz {
	if t == nil || t.IsZero() {
		return pgtype.Timestamptz{}
	}
	return pgtype.Timestamptz{Time: t.UTC(), Valid: true}
}

func fromPGTimestamptzPtr(ts pgtype.Timestamptz) *time.Time {
	if !ts.Valid {
		return nil
	}
	v := ts.Time.UTC()
	return &v
}

func toPGDate(t time.Time) pgtype.Date {
	u := t.UTC()
	return pgtype.Date{
		Time:  time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC),
		Valid: !t.IsZero(),
	}
}

func toPGInt4Ptr(v *int) pgtype.Int4 {
	if v == nil {
		return pgtype.Int4{}
	}
	return pgtype.Int4{Int32: int32(*v), Valid: true}
}

func fromPGInt4Ptr(v pgtype.Int4) *int {
	if !v.Valid {
		return nil
	}
	out := int(v.Int32)
	return &out
}

func auditLockKey(tenantID string) string {
	return "enterprise-audit|" + tenantID
}

// EnsureOrganization returns the existing organization for tenantID or creates one idempotently.
func (r *PostgresRepository) EnsureOrganization(ctx context.Context, tenantID, defaultSlug, defaultName, fingerprint string) (Organization, error) {
	if r == nil || r.pool == nil {
		return Organization{}, errors.New("database pool is not configured")
	}
	existing, err := r.queries.GetEnterpriseOrganizationByTenantID(ctx, tenantID)
	if err == nil {
		return orgFromStore(existing), nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Organization{}, mapPGError(err)
	}

	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return Organization{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err := tenantmembership.Lock(ctx, q, tenantID); err != nil {
		return Organization{}, err
	}
	if existing, err := q.GetEnterpriseOrganizationByTenantID(ctx, tenantID); err == nil {
		return orgFromStore(existing), nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return Organization{}, mapPGError(err)
	}

	slug := sanitizeOrgSlug(defaultSlug, tenantID)
	displayName := strings.TrimSpace(defaultName)
	if displayName == "" {
		displayName = "Enterprise Organization"
	}
	if len([]rune(displayName)) > 120 {
		displayName = string([]rune(displayName)[:120])
	}

	created, err := q.CreateEnterpriseOrganization(ctx, store.CreateEnterpriseOrganizationParams{
		ID:                    idgen.New("org"),
		TenantID:              tenantID,
		Slug:                  slug,
		DisplayName:           displayName,
		DeploymentFingerprint: strings.TrimSpace(fingerprint),
		Status:                "active",
	})
	if err != nil {
		// Retry once with tenant-suffixed slug on slug collision across multi-tenant tests.
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return Organization{}, ErrConflict
		}
		return Organization{}, mapPGError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Organization{}, err
	}
	return orgFromStore(created), nil
}

// GetOrganizationByTenantID loads the organization bound to tenantID.
func (r *PostgresRepository) GetOrganizationByTenantID(ctx context.Context, tenantID string) (Organization, error) {
	row, err := r.queries.GetEnterpriseOrganizationByTenantID(ctx, tenantID)
	if err != nil {
		return Organization{}, mapPGError(err)
	}
	return orgFromStore(row), nil
}

// GetOrganizationByID loads an organization by primary ID.
func (r *PostgresRepository) GetOrganizationByID(ctx context.Context, orgID string) (Organization, error) {
	row, err := r.queries.GetEnterpriseOrganizationByID(ctx, orgID)
	if err != nil {
		return Organization{}, mapPGError(err)
	}
	return orgFromStore(row), nil
}

// GetOrganizationBySlug loads an organization by URL slug.
func (r *PostgresRepository) GetOrganizationBySlug(ctx context.Context, slug string) (Organization, error) {
	row, err := r.queries.GetEnterpriseOrganizationBySlug(ctx, slug)
	if err != nil {
		return Organization{}, mapPGError(err)
	}
	return orgFromStore(row), nil
}

// UpdateOrganization persists updates to an existing organization.
func (r *PostgresRepository) UpdateOrganization(ctx context.Context, org Organization) (Organization, error) {
	row, err := r.queries.UpdateEnterpriseOrganization(ctx, store.UpdateEnterpriseOrganizationParams{
		ID:                    org.ID,
		Slug:                  org.Slug,
		DisplayName:           org.DisplayName,
		DeploymentFingerprint: org.DeploymentFingerprint,
		Status:                org.Status,
	})
	if err != nil {
		return Organization{}, mapPGError(err)
	}
	return orgFromStore(row), nil
}

// ListOrganizations lists all organizations in creation order.
func (r *PostgresRepository) ListOrganizations(ctx context.Context) ([]Organization, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT id, tenant_id, slug, display_name, deployment_fingerprint, status, created_at, updated_at
		FROM enterprise_organizations
		ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()
	out := make([]Organization, 0)
	for rows.Next() {
		var row store.EnterpriseOrganization
		if err := rows.Scan(
			&row.ID, &row.TenantID, &row.Slug, &row.DisplayName,
			&row.DeploymentFingerprint, &row.Status, &row.CreatedAt, &row.UpdatedAt,
		); err != nil {
			return nil, mapPGError(err)
		}
		out = append(out, orgFromStore(row))
	}
	return out, mapPGError(rows.Err())
}

// GetMembershipByOrgAndAccount loads one membership by orgID and accountID.
func (r *PostgresRepository) GetMembershipByOrgAndAccount(ctx context.Context, orgID, accountID string) (Member, error) {
	row, err := r.queries.GetEnterpriseMembershipByOrgAndAccount(ctx, store.GetEnterpriseMembershipByOrgAndAccountParams{
		OrgID:     orgID,
		AccountID: accountID,
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	return memberFromJoinRow(
		row.ID, row.OrgID, row.TenantID, row.AccountID, row.ActorID, row.AccountEmail,
		row.Role, row.Status, row.SeatOccupied, row.SsoProviderID, row.SsoSubject,
		row.Department, row.InvitedByAccountID, row.JoinedAt, row.OffboardedAt,
		row.OffboardedByAccountID, row.OffboardReason, row.CreatedAt, row.UpdatedAt,
	), nil
}

// GetMembershipByTenantAndAccount loads a membership by tenantID and accountID.
func (r *PostgresRepository) GetMembershipByTenantAndAccount(ctx context.Context, tenantID, accountID string) (Member, error) {
	row := r.pool.QueryRow(ctx, `
		SELECT m.id, m.org_id, m.tenant_id, m.account_id, m.actor_id, a.email,
		       m.role, m.status, m.seat_occupied, m.sso_provider_id, m.sso_subject,
		       m.department, m.invited_by_account_id, m.joined_at, m.offboarded_at,
		       m.offboarded_by_account_id, m.offboard_reason, m.created_at, m.updated_at
		FROM enterprise_memberships m
		JOIN accounts a ON a.id = m.account_id
		WHERE m.tenant_id = $1 AND m.account_id = $2
		LIMIT 1`, tenantID, accountID)
	return scanJoinedMember(row)
}

// GetMembershipByAccount loads the first membership for accountID.
func (r *PostgresRepository) GetMembershipByAccount(ctx context.Context, accountID string) (Member, error) {
	row := r.pool.QueryRow(ctx, `
		SELECT m.id, m.org_id, m.tenant_id, m.account_id, m.actor_id, a.email,
		       m.role, m.status, m.seat_occupied, m.sso_provider_id, m.sso_subject,
		       m.department, m.invited_by_account_id, m.joined_at, m.offboarded_at,
		       m.offboarded_by_account_id, m.offboard_reason, m.created_at, m.updated_at
		FROM enterprise_memberships m
		JOIN accounts a ON a.id = m.account_id
		WHERE m.account_id = $1
		ORDER BY m.created_at ASC, m.id ASC
		LIMIT 1`, accountID)
	return scanJoinedMember(row)
}

// GetMembershipByID loads a membership by orgID and memberID.
func (r *PostgresRepository) GetMembershipByID(ctx context.Context, orgID, memberID string) (Member, error) {
	row, err := r.queries.GetEnterpriseMembershipByID(ctx, store.GetEnterpriseMembershipByIDParams{
		OrgID: orgID,
		ID:    memberID,
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	return memberFromJoinRow(
		row.ID, row.OrgID, row.TenantID, row.AccountID, row.ActorID, row.AccountEmail,
		row.Role, row.Status, row.SeatOccupied, row.SsoProviderID, row.SsoSubject,
		row.Department, row.InvitedByAccountID, row.JoinedAt, row.OffboardedAt,
		row.OffboardedByAccountID, row.OffboardReason, row.CreatedAt, row.UpdatedAt,
	), nil
}

// GetMembershipBySSOSubject loads a membership bound to an SSO provider subject.
func (r *PostgresRepository) GetMembershipBySSOSubject(ctx context.Context, orgID, providerID, subject string) (Member, error) {
	row, err := r.queries.GetEnterpriseMembershipBySSOSubject(ctx, store.GetEnterpriseMembershipBySSOSubjectParams{
		OrgID:         orgID,
		SsoProviderID: toPGText(providerID),
		SsoSubject:    toPGText(subject),
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	return memberFromJoinRow(
		row.ID, row.OrgID, row.TenantID, row.AccountID, row.ActorID, row.AccountEmail,
		row.Role, row.Status, row.SeatOccupied, row.SsoProviderID, row.SsoSubject,
		row.Department, row.InvitedByAccountID, row.JoinedAt, row.OffboardedAt,
		row.OffboardedByAccountID, row.OffboardReason, row.CreatedAt, row.UpdatedAt,
	), nil
}

// ListMemberships lists memberships matching optional status and role filters.
func (r *PostgresRepository) ListMemberships(ctx context.Context, orgID, statusFilter, roleFilter string, limit, offset int) ([]Member, error) {
	rows, err := r.queries.ListEnterpriseMemberships(ctx, store.ListEnterpriseMembershipsParams{
		OrgID:        orgID,
		StatusFilter: statusFilter,
		RoleFilter:   roleFilter,
		PageLimit:    int32(limit),
		PageOffset:   int32(offset),
	})
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]Member, 0, len(rows))
	for _, row := range rows {
		out = append(out, memberFromJoinRow(
			row.ID, row.OrgID, row.TenantID, row.AccountID, row.ActorID, row.AccountEmail,
			row.Role, row.Status, row.SeatOccupied, row.SsoProviderID, row.SsoSubject,
			row.Department, row.InvitedByAccountID, row.JoinedAt, row.OffboardedAt,
			row.OffboardedByAccountID, row.OffboardReason, row.CreatedAt, row.UpdatedAt,
		))
	}
	return out, nil
}

// CountOccupiedSeats returns the count of memberships occupying a seat in orgID.
func (r *PostgresRepository) CountOccupiedSeats(ctx context.Context, orgID string) (int, error) {
	count, err := r.queries.CountOccupiedEnterpriseSeats(ctx, orgID)
	if err != nil {
		return 0, mapPGError(err)
	}
	return int(count), nil
}

// CountActiveOwners returns the count of active owner memberships in orgID.
func (r *PostgresRepository) CountActiveOwners(ctx context.Context, orgID string) (int, error) {
	var count int
	err := r.pool.QueryRow(ctx, `
		SELECT COUNT(*)::int
		FROM enterprise_memberships
		WHERE org_id = $1 AND role = 'owner' AND status = 'active'`, orgID).Scan(&count)
	return count, mapPGError(err)
}

// EnsureOwnerMembership creates an active owner membership for accountID if the
// organization has no membership for accountID and no active owner yet.
func (r *PostgresRepository) EnsureOwnerMembership(ctx context.Context, orgID, tenantID, accountID string) (Member, error) {
	if m, err := r.GetMembershipByOrgAndAccount(ctx, orgID, accountID); err == nil {
		return m, nil
	} else if !errors.Is(err, ErrNotFound) {
		return Member{}, err
	}

	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return Member{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err := tenantmembership.Lock(ctx, q, tenantID); err != nil {
		return Member{}, err
	}
	if existing, err := q.GetEnterpriseMembershipByOrgAndAccount(ctx, store.GetEnterpriseMembershipByOrgAndAccountParams{
		OrgID:     orgID,
		AccountID: accountID,
	}); err == nil {
		return memberFromJoinRow(
			existing.ID, existing.OrgID, existing.TenantID, existing.AccountID, existing.ActorID, existing.AccountEmail,
			existing.Role, existing.Status, existing.SeatOccupied, existing.SsoProviderID, existing.SsoSubject,
			existing.Department, existing.InvitedByAccountID, existing.JoinedAt, existing.OffboardedAt,
			existing.OffboardedByAccountID, existing.OffboardReason, existing.CreatedAt, existing.UpdatedAt,
		), nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return Member{}, mapPGError(err)
	}

	var activeOwners int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*)::int FROM enterprise_memberships WHERE org_id = $1 AND role = 'owner' AND status = 'active'`, orgID).Scan(&activeOwners); err != nil {
		return Member{}, mapPGError(err)
	}
	role := RoleMember
	if activeOwners == 0 {
		role = RoleOwner
	}

	actor, err := q.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: toPGText(accountID),
	})
	var actorID string
	if err == nil {
		actorID = actor.ID
	}

	now := time.Now().UTC()
	_, err = q.UpsertEnterpriseMembership(ctx, store.UpsertEnterpriseMembershipParams{
		ID:           idgen.New("member"),
		OrgID:        orgID,
		TenantID:     tenantID,
		AccountID:    accountID,
		ActorID:      toPGText(actorID),
		Role:         role,
		Status:       MemberStatusActive,
		SeatOccupied: true,
		JoinedAt:     toPGTimestamptz(now),
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	joined, err := q.GetEnterpriseMembershipByOrgAndAccount(ctx, store.GetEnterpriseMembershipByOrgAndAccountParams{
		OrgID:     orgID,
		AccountID: accountID,
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Member{}, err
	}
	return memberFromJoinRow(
		joined.ID, joined.OrgID, joined.TenantID, joined.AccountID, joined.ActorID, joined.AccountEmail,
		joined.Role, joined.Status, joined.SeatOccupied, joined.SsoProviderID, joined.SsoSubject,
		joined.Department, joined.InvitedByAccountID, joined.JoinedAt, joined.OffboardedAt,
		joined.OffboardedByAccountID, joined.OffboardReason, joined.CreatedAt, joined.UpdatedAt,
	), nil
}

// UpsertMembership inserts or updates an enterprise membership.
func (r *PostgresRepository) UpsertMembership(ctx context.Context, member Member) (Member, error) {
	id := member.ID
	if id == "" {
		id = idgen.New("member")
	}
	_, err := r.queries.UpsertEnterpriseMembership(ctx, store.UpsertEnterpriseMembershipParams{
		ID:                 id,
		OrgID:              member.OrgID,
		TenantID:           member.TenantID,
		AccountID:          member.AccountID,
		ActorID:            toPGText(member.ActorID),
		Role:               member.Role,
		Status:             member.Status,
		SeatOccupied:       member.SeatOccupied,
		SsoProviderID:      toPGText(member.SSOProviderID),
		SsoSubject:         toPGText(member.SSOSubject),
		Department:         member.Department,
		InvitedByAccountID: toPGText(member.InvitedByAccountID),
		JoinedAt:           toPGTimestamptzPtr(member.JoinedAt),
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	return r.GetMembershipByOrgAndAccount(ctx, member.OrgID, member.AccountID)
}

// UpdateMembershipTx atomically validates last-owner protection and seat cap
// under tenantmembership.Lock, updates the membership, and records an audit event.
func (r *PostgresRepository) UpdateMembershipTx(ctx context.Context, params UpdateMembershipTxParams) (Member, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return Member{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err := tenantmembership.Lock(ctx, q, params.TenantID); err != nil {
		return Member{}, err
	}

	current, err := q.GetEnterpriseMembershipByID(ctx, store.GetEnterpriseMembershipByIDParams{
		OrgID: params.OrgID,
		ID:    params.MemberID,
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}

	// Last-owner protection: never demote or deactivate the sole active owner.
	if current.Role == RoleOwner && current.Status == MemberStatusActive &&
		(params.Role != RoleOwner || params.Status != MemberStatusActive) {
		var ownerCount int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*)::int FROM enterprise_memberships WHERE org_id = $1 AND role = 'owner' AND status = 'active'`, params.OrgID).Scan(&ownerCount); err != nil {
			return Member{}, mapPGError(err)
		}
		if ownerCount <= 1 {
			return Member{}, ErrLastOwnerProtected
		}
	}

	// Seat cap enforcement when transitioning from unoccupied to occupied seat.
	if !current.SeatOccupied && params.SeatOccupied && params.SeatCap > 0 {
		occupied, err := q.CountOccupiedEnterpriseSeats(ctx, params.OrgID)
		if err != nil {
			return Member{}, mapPGError(err)
		}
		if int(occupied)+1 > params.SeatCap {
			return Member{}, ErrSeatCapExceeded
		}
	}

	_, err = q.UpdateEnterpriseMembership(ctx, store.UpdateEnterpriseMembershipParams{
		OrgID:        params.OrgID,
		ID:           params.MemberID,
		Role:         params.Role,
		Status:       params.Status,
		SeatOccupied: params.SeatOccupied,
		Department:   params.Department,
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}

	// When suspending a member, atomically revoke all active auth_sessions and
	// agent run tokens so live browser/mobile sessions and SSE streams sever immediately.
	var suspendedTokenHashes [][]byte
	if params.Status == MemberStatusSuspended {
		sessionRows, sessErr := tx.Query(ctx, `
			UPDATE auth_sessions
			SET revoked_at = COALESCE(revoked_at, now()),
			    revoked_reason = CASE WHEN revoked_at IS NULL THEN 'admin_revoked' ELSE revoked_reason END
			WHERE account_id = $1 AND revoked_at IS NULL
			RETURNING token_hash`, current.AccountID)
		if sessErr != nil {
			return Member{}, mapPGError(sessErr)
		}
		for sessionRows.Next() {
			var digest []byte
			if scanErr := sessionRows.Scan(&digest); scanErr != nil {
				sessionRows.Close()
				return Member{}, mapPGError(scanErr)
			}
			suspendedTokenHashes = append(suspendedTokenHashes, digest)
		}
		if err := sessionRows.Err(); err != nil {
			sessionRows.Close()
			return Member{}, mapPGError(err)
		}
		sessionRows.Close()

		targetHumanActorIDs, actorErr := resolveEnterpriseTargetHumanActorIDsTx(
			ctx, tx, params.TenantID, current.AccountID, current.ActorID,
		)
		if actorErr != nil {
			return Member{}, mapPGError(actorErr)
		}
		if _, revErr := revokeEnterpriseMemberComputeAndAgentsTx(
			ctx, tx, params.TenantID, targetHumanActorIDs,
		); revErr != nil {
			return Member{}, mapPGError(revErr)
		}
		initiatedByAccountID := ""
		if params.Audit != nil {
			initiatedByAccountID = params.Audit.Actor.AccountID
		}
		if err := document.RevokeEnterpriseMemberDocumentAccessTx(
			ctx, tx, params.TenantID, current.AccountID, current.ActorID.String, initiatedByAccountID,
		); err != nil {
			return Member{}, mapPGError(err)
		}
		if params.RevokedSessionTokenHashes != nil {
			*params.RevokedSessionTokenHashes = suspendedTokenHashes
		}
	}

	if params.Audit != nil {
		if _, err := appendAuditEventTx(ctx, q, *params.Audit); err != nil {
			return Member{}, err
		}
	}

	updated, err := q.GetEnterpriseMembershipByID(ctx, store.GetEnterpriseMembershipByIDParams{
		OrgID: params.OrgID,
		ID:    params.MemberID,
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Member{}, err
	}
	return memberFromJoinRow(
		updated.ID, updated.OrgID, updated.TenantID, updated.AccountID, updated.ActorID, updated.AccountEmail,
		updated.Role, updated.Status, updated.SeatOccupied, updated.SsoProviderID, updated.SsoSubject,
		updated.Department, updated.InvitedByAccountID, updated.JoinedAt, updated.OffboardedAt,
		updated.OffboardedByAccountID, updated.OffboardReason, updated.CreatedAt, updated.UpdatedAt,
	), nil
}

// OffboardMemberTx atomically enforces last-owner protection, marks the member
// offboarded (releasing their seat), revokes all active auth_sessions, revokes
// all paired_phones and enterprise_inference_tokens, invalidates local_computers
// credential generations, and appends the member.offboarded audit event.
func (r *PostgresRepository) OffboardMemberTx(ctx context.Context, params OffboardMemberTxParams) (OffboardResult, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return OffboardResult{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err := tenantmembership.Lock(ctx, q, params.TenantID); err != nil {
		return OffboardResult{}, err
	}

	target, err := q.GetEnterpriseMembershipByID(ctx, store.GetEnterpriseMembershipByIDParams{
		OrgID: params.OrgID,
		ID:    params.MemberID,
	})
	if err != nil {
		return OffboardResult{}, mapPGError(err)
	}

	// 1. Last-owner protection.
	if target.Role == RoleOwner && target.Status == MemberStatusActive {
		var activeOwners int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*)::int FROM enterprise_memberships WHERE org_id = $1 AND role = 'owner' AND status = 'active'`, params.OrgID).Scan(&activeOwners); err != nil {
			return OffboardResult{}, mapPGError(err)
		}
		if activeOwners <= 1 {
			return OffboardResult{}, ErrLastOwnerProtected
		}
	}

	// 2. Mark offboarded and release seat.
	if _, err := q.OffboardEnterpriseMembership(ctx, store.OffboardEnterpriseMembershipParams{
		OrgID:                 params.OrgID,
		ID:                    params.MemberID,
		OffboardedByAccountID: toPGText(params.ActorAccountID),
		OffboardReason:        params.Reason,
	}); err != nil {
		return OffboardResult{}, mapPGError(err)
	}

	// 3. Revoke all active auth_sessions with reason='offboarded' and capture token digests for instant SSE severing.
	sessionRows, err := tx.Query(ctx, `
		UPDATE auth_sessions
		SET revoked_at = COALESCE(revoked_at, now()),
		    revoked_reason = CASE WHEN revoked_at IS NULL THEN 'offboarded' ELSE revoked_reason END
		WHERE account_id = $1 AND revoked_at IS NULL
		RETURNING token_hash`, target.AccountID)
	if err != nil {
		return OffboardResult{}, mapPGError(err)
	}
	var tokenHashes [][]byte
	for sessionRows.Next() {
		var digest []byte
		if scanErr := sessionRows.Scan(&digest); scanErr != nil {
			sessionRows.Close()
			return OffboardResult{}, mapPGError(scanErr)
		}
		tokenHashes = append(tokenHashes, digest)
	}
	if err := sessionRows.Err(); err != nil {
		sessionRows.Close()
		return OffboardResult{}, mapPGError(err)
	}
	sessionRows.Close()

	// 4. Revoke all paired phones for the account.
	phoneTag, err := tx.Exec(ctx, `
		UPDATE paired_phones
		SET removed_at = now(),
		    push_grant = NULL,
		    push_service_url = NULL,
		    push_to_start_grant = '',
		    active_activity_grant = '',
		    activity_id = '',
		    live_activity_updated_at = now()
		WHERE account_id = $1 AND removed_at IS NULL`, target.AccountID)
	if err != nil {
		return OffboardResult{}, mapPGError(err)
	}

	// 5. Revoke all enterprise shared inference pool tokens.
	revokedTokens, err := q.RevokeAccountEnterpriseInferenceTokens(ctx, store.RevokeAccountEnterpriseInferenceTokensParams{
		OrgID:              params.OrgID,
		AccountID:          target.AccountID,
		RevokedByAccountID: toPGText(params.ActorAccountID),
		RevokedReason:      toPGText("offboarded"),
	})
	if err != nil {
		return OffboardResult{}, mapPGError(err)
	}

	// 6. Invalidate all local_computers credential generations owned by the
	// member's resolved human actors, revoke all agent_access_credentials and
	// agent_run_tokens, and deactivate agent_registrations.
	targetHumanActorIDs, err := resolveEnterpriseTargetHumanActorIDsTx(
		ctx, tx, params.TenantID, target.AccountID, target.ActorID,
	)
	if err != nil {
		return OffboardResult{}, mapPGError(err)
	}
	revCounts, err := revokeEnterpriseMemberComputeAndAgentsTx(ctx, tx, params.TenantID, targetHumanActorIDs)
	if err != nil {
		return OffboardResult{}, mapPGError(err)
	}
	invalidatedComputers := revCounts.invalidatedComputers
	revokedAgentCreds := revCounts.revokedAgentCreds
	revokedAgentRegs := revCounts.revokedAgentRegs

	// 6b. Revoke all pending enterprise_member_invitations for the offboarded email so
	// unredeemed links can never be used to self-reinstate.
	var revokedInvitations int64
	if strings.TrimSpace(target.AccountEmail) != "" {
		invTag, err := tx.Exec(ctx, `
			UPDATE enterprise_member_invitations
			SET status = 'revoked',
			    revoked_at = COALESCE(revoked_at, now())
			WHERE org_id = $1
			  AND lower(email) = lower($2)
			  AND status = 'pending'`,
			params.OrgID, target.AccountEmail)
		if err != nil {
			return OffboardResult{}, mapPGError(err)
		}
		revokedInvitations = invTag.RowsAffected()
	}

	// 6c. Atomically invalidate Document collaboration credentials and enqueue
	// Hocuspocus runtime disconnects for all active Documents accessible to the
	// offboarded member and their Agents.
	if err := document.RevokeEnterpriseMemberDocumentAccessTx(
		ctx, tx, params.TenantID, target.AccountID, target.ActorID.String, params.ActorAccountID,
	); err != nil {
		return OffboardResult{}, mapPGError(err)
	}

	// 7. Write member.offboarded audit event into the tamper-evident hash chain inside the same transaction.
	auditIn := params.Audit
	if auditIn.Metadata == nil {
		auditIn.Metadata = map[string]any{}
	}
	auditIn.Metadata["revoked_sessions_count"] = len(tokenHashes)
	auditIn.Metadata["revoked_inference_tokens_count"] = revokedTokens
	auditIn.Metadata["revoked_paired_phones_count"] = phoneTag.RowsAffected()
	auditIn.Metadata["invalidated_computers_count"] = invalidatedComputers
	auditIn.Metadata["revoked_agent_credentials_count"] = revokedAgentCreds
	auditIn.Metadata["revoked_agent_registrations_count"] = revokedAgentRegs
	auditIn.Metadata["revoked_pending_invitations_count"] = revokedInvitations
	if _, err := appendAuditEventTx(ctx, q, auditIn); err != nil {
		return OffboardResult{}, err
	}

	updated, err := q.GetEnterpriseMembershipByID(ctx, store.GetEnterpriseMembershipByIDParams{
		OrgID: params.OrgID,
		ID:    params.MemberID,
	})
	if err != nil {
		return OffboardResult{}, mapPGError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return OffboardResult{}, err
	}

	return OffboardResult{
		Member: memberFromJoinRow(
			updated.ID, updated.OrgID, updated.TenantID, updated.AccountID, updated.ActorID, updated.AccountEmail,
			updated.Role, updated.Status, updated.SeatOccupied, updated.SsoProviderID, updated.SsoSubject,
			updated.Department, updated.InvitedByAccountID, updated.JoinedAt, updated.OffboardedAt,
			updated.OffboardedByAccountID, updated.OffboardReason, updated.CreatedAt, updated.UpdatedAt,
		),
		RevokedSessionsCount:        int64(len(tokenHashes)),
		RevokedInferenceTokensCount: revokedTokens,
		RevokedPairedPhonesCount:    phoneTag.RowsAffected(),
		InvalidatedComputersCount:   invalidatedComputers,
		RevokedSessionTokenHashes:   tokenHashes,
	}, nil
}

// CreateInvitation creates a pending enterprise member invitation.
func (r *PostgresRepository) CreateInvitation(ctx context.Context, params CreateInvitationParams) (Invitation, error) {
	row, err := r.queries.CreateEnterpriseMemberInvitation(ctx, store.CreateEnterpriseMemberInvitationParams{
		ID:                 params.ID,
		OrgID:              params.OrgID,
		TenantID:           params.TenantID,
		Email:              params.Email,
		Role:               params.Role,
		TokenHash:          params.TokenHash,
		InvitedByAccountID: params.InvitedByAccountID,
		ExpiresAt:          toPGTimestamptz(params.ExpiresAt),
	})
	if err != nil {
		return Invitation{}, mapPGError(err)
	}
	return invitationFromFields(
		row.ID, row.OrgID, row.TenantID, row.Email, row.Role, row.Status,
		row.InvitedByAccountID, row.AcceptedByAccountID, row.ExpiresAt,
		row.AcceptedAt, row.RevokedAt, row.CreatedAt,
	), nil
}

// ListInvitations lists invitations for orgID filtered optionally by status.
func (r *PostgresRepository) ListInvitations(ctx context.Context, orgID, statusFilter string, limit int) ([]Invitation, error) {
	rows, err := r.queries.ListEnterpriseMemberInvitations(ctx, store.ListEnterpriseMemberInvitationsParams{
		OrgID:        orgID,
		StatusFilter: statusFilter,
		PageLimit:    int32(limit),
	})
	if err != nil {
		return nil, mapPGError(err)
	}
	out := make([]Invitation, 0, len(rows))
	for _, row := range rows {
		out = append(out, invitationFromFields(
			row.ID, row.OrgID, row.TenantID, row.Email, row.Role, row.Status,
			row.InvitedByAccountID, row.AcceptedByAccountID, row.ExpiresAt,
			row.AcceptedAt, row.RevokedAt, row.CreatedAt,
		))
	}
	return out, nil
}

// GetInvitationByTokenHash loads an invitation by its SHA-256 token hash.
func (r *PostgresRepository) GetInvitationByTokenHash(ctx context.Context, tokenHash []byte) (Invitation, error) {
	row, err := r.queries.GetEnterpriseMemberInvitationByTokenHash(ctx, tokenHash)
	if err != nil {
		return Invitation{}, mapPGError(err)
	}
	return invitationFromFields(
		row.ID, row.OrgID, row.TenantID, row.Email, row.Role, row.Status,
		row.InvitedByAccountID, row.AcceptedByAccountID, row.ExpiresAt,
		row.AcceptedAt, row.RevokedAt, row.CreatedAt,
	), nil
}

// RevokeInvitation revokes a pending invitation.
func (r *PostgresRepository) RevokeInvitation(ctx context.Context, orgID, invitationID string) (Invitation, error) {
	row, err := r.queries.RevokeEnterpriseMemberInvitation(ctx, store.RevokeEnterpriseMemberInvitationParams{
		OrgID: orgID,
		ID:    invitationID,
	})
	if err != nil {
		return Invitation{}, mapPGError(err)
	}
	return invitationFromFields(
		row.ID, row.OrgID, row.TenantID, row.Email, row.Role, row.Status,
		row.InvitedByAccountID, row.AcceptedByAccountID, row.ExpiresAt,
		row.AcceptedAt, row.RevokedAt, row.CreatedAt,
	), nil
}

// AcceptInvitationTx atomically consumes an invitation token, checks seat cap,
// provisions the account and human actor in the org's tenant Space if needed,
// activates the membership, and records an audit event.
func (r *PostgresRepository) AcceptInvitationTx(ctx context.Context, params AcceptInvitationTxParams) (AcceptInvitationTxResult, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return AcceptInvitationTxResult{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)

	inv, err := q.GetEnterpriseMemberInvitationByTokenHash(ctx, params.TokenHash)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AcceptInvitationTxResult{}, ErrInvalidInviteToken
		}
		return AcceptInvitationTxResult{}, mapPGError(err)
	}
	if inv.Status != InvitationStatusPending || !inv.ExpiresAt.Time.After(time.Now().UTC()) {
		return AcceptInvitationTxResult{}, ErrInvalidInviteToken
	}

	if err := tenantmembership.Lock(ctx, q, inv.TenantID); err != nil {
		return AcceptInvitationTxResult{}, err
	}

	accountID, actorID, err := ensureEnterpriseAccountAndActorTx(ctx, tx, inv.TenantID, inv.Email, params.DisplayName, params.PasswordHash)
	if err != nil {
		return AcceptInvitationTxResult{}, err
	}

	// Check existing membership and seat cap: refuse self-reinstating offboarded or suspended members.
	alreadyOccupied := false
	if existing, err := q.GetEnterpriseMembershipByOrgAndAccount(ctx, store.GetEnterpriseMembershipByOrgAndAccountParams{
		OrgID:     inv.OrgID,
		AccountID: accountID,
	}); err == nil {
		if existing.Status == MemberStatusOffboarded {
			return AcceptInvitationTxResult{}, ErrMemberOffboarded
		}
		if existing.Status == MemberStatusSuspended {
			return AcceptInvitationTxResult{}, ErrMemberSuspended
		}
		alreadyOccupied = existing.SeatOccupied
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return AcceptInvitationTxResult{}, mapPGError(err)
	}
	if !alreadyOccupied && params.SeatCap > 0 {
		occupied, err := q.CountOccupiedEnterpriseSeats(ctx, inv.OrgID)
		if err != nil {
			return AcceptInvitationTxResult{}, mapPGError(err)
		}
		if int(occupied)+1 > params.SeatCap {
			return AcceptInvitationTxResult{}, ErrSeatCapExceeded
		}
	}

	acceptedInv, err := q.AcceptEnterpriseMemberInvitation(ctx, store.AcceptEnterpriseMemberInvitationParams{
		ID:                  inv.ID,
		AcceptedByAccountID: toPGText(accountID),
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AcceptInvitationTxResult{}, ErrInvalidInviteToken
		}
		return AcceptInvitationTxResult{}, mapPGError(err)
	}

	now := time.Now().UTC()
	joinedMember, err := upsertAndLoadMemberTx(ctx, q, store.UpsertEnterpriseMembershipParams{
		ID:                 idgen.New("member"),
		OrgID:              inv.OrgID,
		TenantID:           inv.TenantID,
		AccountID:          accountID,
		ActorID:            toPGText(actorID),
		Role:               inv.Role,
		Status:             MemberStatusActive,
		SeatOccupied:       true,
		InvitedByAccountID: toPGText(inv.InvitedByAccountID),
		JoinedAt:           toPGTimestamptz(now),
	})
	if err != nil {
		return AcceptInvitationTxResult{}, err
	}

	auditIn := params.Audit
	auditIn.OrgID = inv.OrgID
	auditIn.TenantID = inv.TenantID
	auditIn.TargetType = "enterprise_membership"
	auditIn.TargetID = joinedMember.ID
	if auditIn.Actor.AccountID == "" {
		auditIn.Actor.AccountID = accountID
		auditIn.Actor.ActorID = actorID
		auditIn.Actor.Email = inv.Email
		auditIn.Actor.Role = inv.Role
	}
	if _, err := appendAuditEventTx(ctx, q, auditIn); err != nil {
		return AcceptInvitationTxResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return AcceptInvitationTxResult{}, err
	}
	return AcceptInvitationTxResult{
		Invitation: invitationFromFields(
			acceptedInv.ID, acceptedInv.OrgID, acceptedInv.TenantID, acceptedInv.Email,
			acceptedInv.Role, acceptedInv.Status, acceptedInv.InvitedByAccountID,
			acceptedInv.AcceptedByAccountID, acceptedInv.ExpiresAt, acceptedInv.AcceptedAt,
			acceptedInv.RevokedAt, acceptedInv.CreatedAt,
		),
		Member: joinedMember,
	}, nil
}

func upsertAndLoadMemberTx(ctx context.Context, q *store.Queries, params store.UpsertEnterpriseMembershipParams) (Member, error) {
	if _, err := q.UpsertEnterpriseMembership(ctx, params); err != nil {
		return Member{}, mapPGError(err)
	}
	joined, err := q.GetEnterpriseMembershipByOrgAndAccount(ctx, store.GetEnterpriseMembershipByOrgAndAccountParams{
		OrgID:     params.OrgID,
		AccountID: params.AccountID,
	})
	if err != nil {
		return Member{}, mapPGError(err)
	}
	return memberFromJoinRow(
		joined.ID, joined.OrgID, joined.TenantID, joined.AccountID, joined.ActorID, joined.AccountEmail,
		joined.Role, joined.Status, joined.SeatOccupied, joined.SsoProviderID, joined.SsoSubject,
		joined.Department, joined.InvitedByAccountID, joined.JoinedAt, joined.OffboardedAt,
		joined.OffboardedByAccountID, joined.OffboardReason, joined.CreatedAt, joined.UpdatedAt,
	), nil
}

// InsertLicense stores a verified offline license envelope in enterprise_licenses.
func (r *PostgresRepository) InsertLicense(ctx context.Context, rec LicenseRecord) (LicenseRecord, error) {
	modulesRaw, err := json.Marshal(rec.Modules)
	if err != nil {
		return LicenseRecord{}, err
	}
	row, err := r.queries.InsertEnterpriseLicense(ctx, store.InsertEnterpriseLicenseParams{
		ID:                    rec.ID,
		OrgID:                 rec.OrgID,
		LicenseID:             rec.LicenseID,
		EnvelopeVersion:       rec.EnvelopeVersion,
		KeyID:                 rec.KeyID,
		CustomerName:          rec.CustomerName,
		CustomerOrgID:         rec.CustomerOrgID,
		Edition:               rec.Edition,
		SeatCap:               int32(rec.SeatCap),
		MaxInferenceNodes:     int32(rec.MaxInferenceNodes),
		IssuedAt:              toPGTimestamptz(rec.IssuedAt),
		NotBefore:             toPGTimestamptz(rec.NotBefore),
		ExpiresAt:             toPGTimestamptz(rec.ExpiresAt),
		GracePeriodDays:       int32(rec.GracePeriodDays),
		ModulesJson:           modulesRaw,
		DeploymentFingerprint: rec.DeploymentFingerprint,
		EnvelopeJson:          rec.EnvelopeJSON,
		PayloadSha256:         rec.PayloadSHA256,
		InstalledByAccountID:  toPGText(rec.InstalledByAccountID),
	})
	if err != nil {
		return LicenseRecord{}, mapPGError(err)
	}
	return licenseRecordFromStore(row), nil
}

// GetLatestActiveLicense returns the newest non-revoked license for orgID.
func (r *PostgresRepository) GetLatestActiveLicense(ctx context.Context, orgID string) (LicenseRecord, error) {
	rows, err := r.queries.ListEnterpriseLicensesByOrg(ctx, orgID)
	if err != nil {
		return LicenseRecord{}, mapPGError(err)
	}
	for _, row := range rows {
		if !row.RevokedAt.Valid {
			return licenseRecordFromStore(row), nil
		}
	}
	return LicenseRecord{}, ErrNotFound
}

// GetLicenseState loads persisted license watermark state for orgID.
func (r *PostgresRepository) GetLicenseState(ctx context.Context, orgID string) (LicenseState, error) {
	row, err := r.queries.GetEnterpriseLicenseState(ctx, orgID)
	if err != nil {
		return LicenseState{}, mapPGError(err)
	}
	return licenseStateFromStore(row), nil
}

// UpsertLicenseState updates the monotonic license evaluation state for orgID.
func (r *PostgresRepository) UpsertLicenseState(ctx context.Context, state LicenseState) (LicenseState, error) {
	modulesRaw, err := json.Marshal(state.EffectiveModules)
	if err != nil {
		return LicenseState{}, err
	}
	row, err := r.queries.UpsertEnterpriseLicenseState(ctx, store.UpsertEnterpriseLicenseStateParams{
		OrgID:                      state.OrgID,
		ActiveLicenseID:            toPGText(state.ActiveLicenseID),
		Status:                     state.Status,
		EffectiveEdition:           state.EffectiveEdition,
		EffectiveSeatCap:           int32(state.EffectiveSeatCap),
		EffectiveMaxInferenceNodes: int32(state.EffectiveMaxInferenceNodes),
		EffectiveModulesJson:       modulesRaw,
		HighWaterMarkAt:            toPGTimestamptz(state.HighWaterMarkAt),
		ClockRollbackDetectedAt:    toPGTimestamptzPtr(state.ClockRollbackDetectedAt),
		ClockRollbackSeconds:       state.ClockRollbackSeconds,
		LastEvaluatedAt:            toPGTimestamptz(state.LastEvaluatedAt),
	})
	if err != nil {
		return LicenseState{}, mapPGError(err)
	}
	return licenseStateFromStore(row), nil
}

// revokeEnterpriseMemberComputeAndAgentsTx bumps local_computers credential
// generations and revokes agent_access_credentials, agent_run_tokens, and
// agent_registrations across the full resolved human Actor ID set.
func revokeEnterpriseMemberComputeAndAgentsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	actorIDs []string,
) (enterpriseAgentRevocationCounts, error) {
	if len(actorIDs) == 0 {
		return enterpriseAgentRevocationCounts{}, nil
	}
	var counts enterpriseAgentRevocationCounts
	compTag, err := tx.Exec(ctx, `
		UPDATE local_computers
		SET credential_generation = credential_generation + 1, updated_at = clock_timestamp()
		WHERE owner_tenant_id = $1 AND owner_actor_id = ANY($2::text[]) AND status <> 'removed'`,
		tenantID, actorIDs)
	if err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}
	counts.invalidatedComputers = compTag.RowsAffected()

	const affectedAgentsSQL = `SELECT actor_id FROM agent_registrations
		WHERE tenant_id = $1
		  AND (created_by_actor_id = ANY($2::text[])
		    OR represented_human_actor_id = ANY($2::text[])
		    OR user_artifact_owner_actor_id = ANY($2::text[])
		    OR computer_id IN (SELECT computer_id FROM local_computers WHERE owner_tenant_id = $1 AND owner_actor_id = ANY($2::text[])))`

	credTag, err := tx.Exec(ctx, `
		UPDATE agent_access_credentials
		SET expires_at = LEAST(COALESCE(expires_at, clock_timestamp()), clock_timestamp())
		WHERE tenant_id = $1 AND (expires_at IS NULL OR expires_at > clock_timestamp())
		  AND agent_actor_id IN (`+affectedAgentsSQL+`)`,
		tenantID, actorIDs)
	if err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}
	counts.revokedAgentCreds = credTag.RowsAffected()

	if _, err := tx.Exec(ctx, `
		UPDATE agent_run_tokens
		SET revoked_at = COALESCE(revoked_at, clock_timestamp())
		WHERE tenant_id = $1 AND revoked_at IS NULL
		  AND agent_actor_id IN (`+affectedAgentsSQL+`)`,
		tenantID, actorIDs); err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}

	regTag, err := tx.Exec(ctx, `
		UPDATE agent_registrations
		SET status = 'revoked', archived_at = NULL, archived_by_actor_id = NULL,
		    assignment_revision = assignment_revision + 1, updated_at = clock_timestamp()
		WHERE tenant_id = $1 AND status IN ('active', 'archived')
		  AND (created_by_actor_id = ANY($2::text[])
		    OR represented_human_actor_id = ANY($2::text[])
		    OR user_artifact_owner_actor_id = ANY($2::text[])
		    OR computer_id IN (SELECT computer_id FROM local_computers WHERE owner_tenant_id = $1 AND owner_actor_id = ANY($2::text[])))`,
		tenantID, actorIDs)
	if err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}
	counts.revokedAgentRegs = regTag.RowsAffected()
	return counts, nil
}

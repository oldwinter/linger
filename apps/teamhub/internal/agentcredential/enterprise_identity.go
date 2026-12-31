package agentcredential

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

const enterpriseRoleAuditor = "auditor"

// ErrAuditorForbidden reports that an active enterprise auditor attempted to
// authenticate or revalidate an Agent credential or Run Token. It wraps
// ErrForbidden so callers that only match ErrForbidden still fail closed.
var ErrAuditorForbidden = fmt.Errorf("%w: enterprise auditor cannot use Agent credentials", ErrForbidden)

type rowQuerier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// hydrateEnterpriseIdentityInTx populates the strictest active enterprise
// membership linked to p's sponsor, owner, creator, or hosting Computer owner.
// Any active auditor membership in that chain returns ErrAuditorForbidden
// while keeping the hydrated Principal fields intact for audit logging.
func hydrateEnterpriseIdentityInTx(
	ctx context.Context,
	tx rowQuerier,
	p *Principal,
	representedHumanActorID, createdByActorID, computerID string,
) error {
	if tx == nil || p == nil || strings.TrimSpace(p.TenantID) == "" {
		return nil
	}
	var orgID, role, accountID, email string
	err := tx.QueryRow(ctx, `SELECT em.org_id, em.role, em.account_id, COALESCE(acc.email, '')
 FROM enterprise_memberships em
 LEFT JOIN accounts acc ON acc.id = em.account_id
 WHERE em.tenant_id = $1
   AND em.status = 'active'
   AND (
     em.actor_id IN ($2, $3, $4, $5)
     OR em.account_id IN (
       SELECT a.account_id FROM actors a
       WHERE a.tenant_id = $1
         AND a.id IN ($2, $3, $4, $5)
         AND a.account_id IS NOT NULL
     )
     OR ($6 <> '' AND (
       em.actor_id IN (
         SELECT lc.owner_actor_id FROM local_computers lc
         WHERE lc.computer_id = $6 AND lc.owner_tenant_id = $1
       )
       OR em.account_id IN (
         SELECT a.account_id FROM local_computers lc
         JOIN actors a ON a.tenant_id = lc.owner_tenant_id AND a.id = lc.owner_actor_id
         WHERE lc.computer_id = $6 AND lc.owner_tenant_id = $1 AND a.account_id IS NOT NULL
       )
     ))
   )
 ORDER BY CASE em.role
   WHEN 'auditor' THEN 1
   WHEN 'member' THEN 2
   WHEN 'security_admin' THEN 3
   WHEN 'admin' THEN 4
   WHEN 'owner' THEN 5
   ELSE 0
 END ASC,
 CASE
   WHEN em.actor_id = $2 THEN 0
   ELSE 1
 END ASC,
 em.created_at ASC
 LIMIT 1`,
		p.TenantID,
		strings.TrimSpace(p.SponsorActorID),
		strings.TrimSpace(p.UserArtifactOwnerActorID),
		strings.TrimSpace(representedHumanActorID),
		strings.TrimSpace(createdByActorID),
		strings.TrimSpace(computerID),
	).Scan(&orgID, &role, &accountID, &email)
	if err == nil {
		p.EnterpriseOrgID = orgID
		p.EnterpriseRole = role
		p.EnterpriseAccountID = accountID
		p.EnterpriseEmail = email
		if p.SponsorAccountID == "" {
			p.SponsorAccountID = accountID
		}
		if role == enterpriseRoleAuditor {
			return ErrAuditorForbidden
		}
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if strings.TrimSpace(p.SponsorActorID) == "" {
		return nil
	}
	var sponsorAccountID string
	acctErr := tx.QueryRow(ctx, `SELECT COALESCE(account_id, '')
 FROM actors
 WHERE tenant_id = $1 AND id = $2 AND kind = 'human'`,
		p.TenantID, strings.TrimSpace(p.SponsorActorID),
	).Scan(&sponsorAccountID)
	if acctErr == nil {
		p.SponsorAccountID = strings.TrimSpace(sponsorAccountID)
		return nil
	}
	if errors.Is(acctErr, pgx.ErrNoRows) {
		return nil
	}
	return acctErr
}

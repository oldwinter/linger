package service

import (
	"context"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

type enterpriseAgentRevocationCounts struct {
	invalidatedComputers int64
	revokedAgentCreds    int64
	revokedAgentRegs     int64
}

// resolveEnterpriseTargetHumanActorIDsTx resolves all human Actor IDs belonging
// to an enterprise membership inside tenantID by merging membership.actor_id
// (when valid and non-empty) with all human actors mapped to accountID in
// deterministic ASC order.
func resolveEnterpriseTargetHumanActorIDsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, accountID string,
	actorID pgtype.Text,
) ([]string, error) {
	resolved := make([]string, 0, 2)
	if actorID.Valid {
		if trimmed := strings.TrimSpace(actorID.String); trimmed != "" {
			resolved = append(resolved, trimmed)
		}
	}
	if trimmedAccount := strings.TrimSpace(accountID); trimmedAccount != "" {
		rows, err := tx.Query(ctx, `SELECT id
			FROM actors
			WHERE tenant_id = $1 AND account_id = $2 AND kind = 'human'
			ORDER BY id ASC`, tenantID, trimmedAccount)
		if err != nil {
			return nil, err
		}
		accountActorIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return nil, err
		}
		for _, id := range accountActorIDs {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				resolved = append(resolved, trimmed)
			}
		}
	}
	return slices.Compact(slices.Sorted(slices.Values(resolved))), nil
}

// revokeEnterpriseMemberComputeAndAgentsTx atomically bumps local_computers
// credential generations and revokes agent_access_credentials, agent_run_tokens,
// and agent_registrations across the full resolved human Actor ID set.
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
		SET credential_generation = credential_generation + 1,
		    updated_at = clock_timestamp()
		WHERE owner_tenant_id = $1
		  AND owner_actor_id = ANY($2::text[])
		  AND status <> 'removed'`,
		tenantID, actorIDs)
	if err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}
	counts.invalidatedComputers = compTag.RowsAffected()

	credTag, err := tx.Exec(ctx, `
		UPDATE agent_access_credentials
		SET expires_at = LEAST(COALESCE(expires_at, clock_timestamp()), clock_timestamp())
		WHERE tenant_id = $1
		  AND (expires_at IS NULL OR expires_at > clock_timestamp())
		  AND agent_actor_id IN (
		      SELECT actor_id FROM agent_registrations
		      WHERE tenant_id = $1
		        AND (created_by_actor_id = ANY($2::text[])
		          OR represented_human_actor_id = ANY($2::text[])
		          OR user_artifact_owner_actor_id = ANY($2::text[])
		          OR computer_id IN (
		              SELECT computer_id
		              FROM local_computers
		              WHERE owner_tenant_id = $1
		                AND owner_actor_id = ANY($2::text[])
		          ))
		  )`,
		tenantID, actorIDs)
	if err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}
	counts.revokedAgentCreds = credTag.RowsAffected()

	if _, err := tx.Exec(ctx, `
		UPDATE agent_run_tokens
		SET revoked_at = COALESCE(revoked_at, clock_timestamp())
		WHERE tenant_id = $1
		  AND revoked_at IS NULL
		  AND agent_actor_id IN (
		      SELECT actor_id FROM agent_registrations
		      WHERE tenant_id = $1
		        AND (created_by_actor_id = ANY($2::text[])
		          OR represented_human_actor_id = ANY($2::text[])
		          OR user_artifact_owner_actor_id = ANY($2::text[])
		          OR computer_id IN (
		              SELECT computer_id
		              FROM local_computers
		              WHERE owner_tenant_id = $1
		                AND owner_actor_id = ANY($2::text[])
		          ))
		  )`,
		tenantID, actorIDs); err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}

	regTag, err := tx.Exec(ctx, `
		UPDATE agent_registrations
		SET status = 'revoked',
		    archived_at = NULL,
		    archived_by_actor_id = NULL,
		    assignment_revision = assignment_revision + 1,
		    updated_at = clock_timestamp()
		WHERE tenant_id = $1
		  AND status IN ('active', 'archived')
		  AND (created_by_actor_id = ANY($2::text[])
		    OR represented_human_actor_id = ANY($2::text[])
		    OR user_artifact_owner_actor_id = ANY($2::text[])
		    OR computer_id IN (
		        SELECT computer_id
		        FROM local_computers
		        WHERE owner_tenant_id = $1
		          AND owner_actor_id = ANY($2::text[])
		    ))`,
		tenantID, actorIDs)
	if err != nil {
		return enterpriseAgentRevocationCounts{}, err
	}
	counts.revokedAgentRegs = regTag.RowsAffected()

	return counts, nil
}

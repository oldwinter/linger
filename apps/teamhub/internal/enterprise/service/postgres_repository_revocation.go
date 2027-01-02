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

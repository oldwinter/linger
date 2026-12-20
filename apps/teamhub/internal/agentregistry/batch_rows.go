package agentregistry

import (
	"context"
	"net/http"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// BatchRevision also gates access to a saved local table, even if inference is offline.
func (s *Service) BatchRevision(ctx context.Context, accountID, tenantID, actorID string) (int64, error) {
	_, reg, err := requireSponsorHelperInTx(ctx, s.queries, accountID, tenantID, actorID, false)
	return reg.ConfigurationRevision, err
}

// ClaimBatchRow commits only a spent-attempt marker before inference. No prompt
// or generated text is written to command replay. A lost response must never
// lead to a second generation, including after a TeamHub restart.
func (s *Service) ClaimBatchRow(ctx context.Context, accountID, tenantID, actorID, key string, revision int64, model, prompt string) (string, error) {
	var instructions string
	input := struct {
		Tenant, Agent, Model, Prompt string
		Revision                     int64
	}{tenantID, actorID, model, prompt, revision}
	result, err := idempotency.AccountWrite(ctx, s.pool, accountID, "claim_batch_row", key, input, func(q *store.Queries) (string, int, []byte, error) {
		_, reg, err := requireSponsorHelperInTx(ctx, q, accountID, tenantID, actorID, false)
		if err != nil {
			return "", 0, nil, err
		}
		if reg.ConfigurationRevision != revision {
			return "", 0, nil, ErrAgentConfigurationConflict
		}
		actor, err := loadTenantActorByID(ctx, q, tenantID, actorID)
		if err != nil {
			return "", 0, nil, err
		}
		instructions = actor.DisplayName + "\n" + reg.Instructions + "\n" + reg.HelperRule
		return actorID, http.StatusNoContent, nil, nil
	})
	if err != nil {
		return "", err
	}
	if result.Replay {
		return "", idempotency.ErrConflict
	}
	return instructions, nil
}

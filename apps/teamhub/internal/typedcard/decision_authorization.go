package typedcard

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Acquire the Run lock before the Room lock, in the same order as message
// writes. The persisted input must still match the admission-time binding.
func (command DecisionCommand) lockRunInbox(ctx context.Context, tx pgx.Tx, roomID, idempotencyKey string) error {
	if bound := command.RunInbox; bound != nil {
		q := store.New(tx)
		if err := q.LockAgentLocalRunForVisibility(ctx, bound.RunID); err != nil {
			return err
		}
		current, err := agentauth.ResolveRunInbox(ctx, q, command.Principal)
		if err != nil {
			return err
		}
		if current != *bound || command.Question == nil || roomID != current.RoomID || command.RunID != current.RunID ||
			idempotencyKey != current.ReceiptKey("decision").Key || command.DeciderActorID != command.Principal.SponsorActorID {
			return ErrForbidden
		}
	}

	return nil
}

func (command DecisionCommand) revalidatePrincipal(ctx context.Context, tx pgx.Tx, authority store.GetRoomAgentMessageAuthorityRow, agentManagementID string, found bool) error {
	if p := command.Principal; p != nil {
		if p.AgentID != agentManagementID ||
			(!found && (p.AgentActorID != authority.AgentID || p.TenantID != authority.TenantID)) {
			return ErrForbidden
		}
		// Admission committed before this transaction. Recheck after the Room
		// and operation locks, then hold credential validity through the write.
		if err := agentcredential.RevalidateInTx(ctx, tx, *p); err != nil {
			if errors.Is(err, agentcredential.ErrInvalid) {
				return ErrForbidden
			}
			return err
		}
	}

	return nil
}

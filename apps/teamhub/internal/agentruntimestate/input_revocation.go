package agentruntimestate

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Membership revocation already holds its authority and Context locks and
// closes the Room's Meta Context, so every queued Input and Run is canceled.
// The caller owns the transaction, including Runtime terminal intent.
func closeContextInputsForMembershipRevocation(ctx context.Context, queries *store.Queries, contextKey string) error {
	if queries == nil || strings.TrimSpace(contextKey) == "" {
		return ErrInvalid
	}
	runIDs, err := queries.ListUnfinishedAgentContextLocalRuns(ctx, contextKey)
	if err != nil {
		return err
	}
	terminated, err := TerminateLocalRuns(ctx, queries, runIDs, json.RawMessage(`{"type":"canceled","reason":"room_membership_revoked"}`))
	if err != nil {
		return err
	}
	settledInputs, err := queries.SettleAgentContextInputsForMembershipRevocation(ctx, contextKey)
	if err != nil {
		return err
	}
	if len(settledInputs) > 0 {
		contextRow, ctxErr := queries.GetAgentExecutionContext(ctx, contextKey)
		if ctxErr != nil {
			return ctxErr
		}
		msgIDs := revokedSteeringInputMessageIDs(settledInputs)
		if len(msgIDs) > 0 {
			if err := queries.CompleteRoutineRunsForLocalRun(ctx, store.CompleteRoutineRunsForLocalRunParams{
				Status:       "canceled",
				Summary:      "room_membership_revoked",
				ErrorMessage: "",
				TenantID:     contextRow.TenantID,
				RunSessionID: "",
				MessageIds:   msgIDs,
			}); err != nil {
				return err
			}
		}
	}
	return scheduleAgentLocalWorkSettledAfterTx(ctx, queries, contextKey, terminated)
}

func revokedSteeringInputMessageIDs(rows []store.SettleAgentContextInputsForMembershipRevocationRow) []string {
	seen := make(map[string]struct{}, len(rows))
	out := make([]string, 0, len(rows))
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if _, exists := seen[id]; exists {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	for _, row := range rows {
		if row.SourceMessageID.Valid {
			add(row.SourceMessageID.String)
		}
		var payload struct {
			InvocationMessageIDs []string `json:"invocationMessageIds"`
		}
		if json.Unmarshal(row.Payload, &payload) == nil {
			for _, id := range payload.InvocationMessageIDs {
				add(id)
			}
		}
	}
	return out
}

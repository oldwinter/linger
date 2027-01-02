package agentruntimestate

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// EnsurePerRoomMetaContexts applies the default per-Room topology to every
// current Room membership. Existing Contexts are rebound only for a new
// membership epoch, preserving their RuntimeSession and native thread.
// A Task work Room is not a per-Room Meta: an existing Context there is
// terminated so store sync stops activating it.
func EnsurePerRoomMetaContexts(ctx context.Context, queries *store.Queries, agentActorID string) error {
	_, err := ensurePerRoomMetaContexts(ctx, queries, agentActorID, nil)
	return err
}

// EnsurePerRoomMetaContextsForRooms materializes missing per-Room meta
// Contexts strictly for roomIDs without touching unrelated Rooms or retiring
// work-room Contexts outside the caller's held Room lock set.
func EnsurePerRoomMetaContextsForRooms(
	ctx context.Context,
	queries *store.Queries,
	agentActorID string,
	roomIDs []string,
) error {
	if len(roomIDs) == 0 {
		return nil
	}
	scope := make(map[string]struct{}, len(roomIDs))
	for _, roomID := range roomIDs {
		if trimmed := strings.TrimSpace(roomID); trimmed != "" {
			scope[trimmed] = struct{}{}
		}
	}
	if len(scope) == 0 {
		return nil
	}
	_, err := ensurePerRoomMetaContexts(ctx, queries, agentActorID, scope)
	return err
}

func ensurePerRoomMetaContexts(
	ctx context.Context,
	queries *store.Queries,
	agentActorID string,
	roomScope map[string]struct{},
) ([]EnsureContextResult, error) {
	if queries == nil || strings.TrimSpace(agentActorID) == "" {
		return nil, ErrInvalid
	}
	if roomScope == nil {
		if err := retireWorkRoomPerRoomMetaContexts(ctx, queries, agentActorID); err != nil {
			return nil, err
		}
	}
	candidates, err := queries.ListAgentPerRoomMetaContextCandidates(ctx, agentActorID)
	if err != nil {
		return nil, err
	}
	results := make([]EnsureContextResult, 0, len(candidates))
	for _, candidate := range candidates {
		if roomScope != nil {
			if _, ok := roomScope[candidate.RoomID]; !ok {
				continue
			}
		}
		if !candidate.AgentManagementID.Valid {
			return nil, ErrConflict
		}
		contextKey, err := EncodeContextRef(ContextRef{
			Kind: "meta", AgentID: candidate.AgentManagementID.String, RoomID: candidate.RoomID,
		})
		if err != nil {
			return nil, err
		}
		row, err := queries.GetAgentExecutionContext(ctx, contextKey)
		if err != nil && !isNoRows(err) {
			return nil, err
		}
		inserted := int64(0)
		// Existing Contexts with the current membership epoch need only a read.
		// Even a no-op INSERT/UPSERT contends with Runtime writes under MVCC.
		if isNoRows(err) || !row.MembershipEpochID.Valid || row.MembershipEpochID.String != candidate.MembershipEpochID {
			inserted, err = queries.InsertAgentExecutionContext(ctx, store.InsertAgentExecutionContextParams{
				ContextKey: contextKey, ContextKind: "meta", TaskID: optionalText(""),
				TargetResidency: "suspended", AgentManagementID: candidate.AgentManagementID.String,
				RoomID: optionalText(candidate.RoomID),
			})
			if err != nil {
				return nil, err
			}
			if inserted == 0 {
				_, err = queries.UpsertAgentPerRoomMetaContext(ctx, store.UpsertAgentPerRoomMetaContextParams{
					ContextKey: contextKey, TenantID: candidate.TenantID,
					AgentActorID: candidate.AgentActorID, AgentManagementID: candidate.AgentManagementID.String,
					RoomID: candidate.RoomID, MembershipEpochID: candidate.MembershipEpochID,
				})
				if err != nil {
					return nil, err
				}
			}
			row, err = queries.GetAgentExecutionContext(ctx, contextKey)
			if isNoRows(err) {
				return nil, ErrNotFound
			}
			if err != nil {
				return nil, err
			}
		}
		if row.TenantID != candidate.TenantID || row.AgentActorID != candidate.AgentActorID ||
			row.AgentManagementID != candidate.AgentManagementID.String || row.ContextKind != "meta" ||
			row.TaskID.Valid || !row.RoomID.Valid || row.RoomID.String != candidate.RoomID ||
			!row.MembershipEpochID.Valid || row.MembershipEpochID.String != candidate.MembershipEpochID {
			return nil, ErrConflict
		}
		converted, err := contextFromRow(ctx, queries, row)
		if err != nil {
			return nil, err
		}
		results = append(results, EnsureContextResult{Created: inserted == 1, Context: converted})
	}
	return results, nil
}

func retireWorkRoomPerRoomMetaContexts(
	ctx context.Context,
	queries *store.Queries,
	agentActorID string,
) error {
	contextKeys, err := queries.ListRetirableWorkRoomPerRoomMetaContexts(ctx, agentActorID)
	if err != nil {
		return err
	}
	for _, contextKey := range contextKeys {
		terminated, err := queries.TerminateWorkRoomPerRoomMetaContext(ctx, contextKey)
		if err != nil {
			if isNoRows(err) {
				continue
			}
			return err
		}
		if err := terminateContextRuntimeForDeletion(ctx, queries, terminated); err != nil {
			return err
		}
	}
	return nil
}

package agentruntimestate

import (
	"context"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type ensuredMetaContext struct {
	Created    bool
	ContextKey string
}

type perRoomMetaContextCandidate struct {
	TenantID                  string
	AgentActorID              string
	AgentManagementID         pgtype.Text
	RoomID                    string
	MembershipEpochID         string
	ExistingContextKey        pgtype.Text
	ExistingTenantID          pgtype.Text
	ExistingAgentActorID      pgtype.Text
	ExistingAgentManagementID pgtype.Text
	ExistingContextKind       pgtype.Text
	ExistingTaskID            pgtype.Text
	ExistingRoomID            pgtype.Text
	ExistingMembershipEpochID pgtype.Text
}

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
	scopedRoomIDs := make([]string, 0, len(roomIDs))
	for _, roomID := range roomIDs {
		if trimmed := strings.TrimSpace(roomID); trimmed != "" {
			scopedRoomIDs = append(scopedRoomIDs, trimmed)
		}
	}
	if len(scopedRoomIDs) == 0 {
		return nil
	}
	slices.Sort(scopedRoomIDs)
	scopedRoomIDs = slices.Compact(scopedRoomIDs)
	_, err := ensurePerRoomMetaContexts(ctx, queries, agentActorID, scopedRoomIDs)
	return err
}

func listPerRoomMetaContextCandidates(
	ctx context.Context,
	queries *store.Queries,
	agentActorID string,
	scopedRoomIDs []string,
) ([]perRoomMetaContextCandidate, error) {
	if scopedRoomIDs == nil {
		rows, err := queries.ListAgentPerRoomMetaContextCandidates(ctx, agentActorID)
		if err != nil {
			return nil, err
		}
		candidates := make([]perRoomMetaContextCandidate, len(rows))
		for i, row := range rows {
			candidates[i] = perRoomMetaContextCandidate(row)
		}
		return candidates, nil
	}
	rows, err := queries.ListAgentPerRoomMetaContextCandidatesForRooms(ctx, store.ListAgentPerRoomMetaContextCandidatesForRoomsParams{
		AgentActorID: agentActorID,
		RoomIds:      scopedRoomIDs,
	})
	if err != nil {
		return nil, err
	}
	candidates := make([]perRoomMetaContextCandidate, 0, len(rows))
	for _, row := range rows {
		if _, ok := slices.BinarySearch(scopedRoomIDs, row.RoomID); !ok {
			continue
		}
		candidates = append(candidates, perRoomMetaContextCandidate(row))
	}
	return candidates, nil
}

func candidateExistingContextMatchesInvariants(candidate perRoomMetaContextCandidate) bool {
	return candidate.ExistingTenantID.Valid &&
		candidate.ExistingTenantID.String == candidate.TenantID &&
		candidate.ExistingAgentActorID.Valid &&
		candidate.ExistingAgentActorID.String == candidate.AgentActorID &&
		candidate.ExistingAgentManagementID.Valid &&
		candidate.ExistingAgentManagementID.String == candidate.AgentManagementID.String &&
		candidate.ExistingContextKind.Valid &&
		candidate.ExistingContextKind.String == "meta" &&
		!candidate.ExistingTaskID.Valid &&
		candidate.ExistingRoomID.Valid &&
		candidate.ExistingRoomID.String == candidate.RoomID &&
		candidate.ExistingMembershipEpochID.Valid &&
		candidate.ExistingMembershipEpochID.String == candidate.MembershipEpochID
}

func ensurePerRoomMetaContexts(
	ctx context.Context,
	queries *store.Queries,
	agentActorID string,
	scopedRoomIDs []string,
) ([]ensuredMetaContext, error) {
	if queries == nil || strings.TrimSpace(agentActorID) == "" {
		return nil, ErrInvalid
	}
	if scopedRoomIDs == nil {
		if err := retireWorkRoomPerRoomMetaContexts(ctx, queries, agentActorID); err != nil {
			return nil, err
		}
	}
	candidates, err := listPerRoomMetaContextCandidates(ctx, queries, agentActorID, scopedRoomIDs)
	if err != nil {
		return nil, err
	}
	results := make([]ensuredMetaContext, 0, len(candidates))
	for _, candidate := range candidates {
		if !candidate.AgentManagementID.Valid {
			return nil, ErrConflict
		}
		contextKey, err := EncodeContextRef(ContextRef{
			Kind: "meta", AgentID: candidate.AgentManagementID.String, RoomID: candidate.RoomID,
		})
		if err != nil {
			return nil, err
		}
		// Existing Contexts already bound to the canonical key and current
		// membership epoch require zero per-room follow-up queries. Even a
		// no-op INSERT/UPSERT contends with Runtime writes under MVCC.
		if candidate.ExistingContextKey.Valid &&
			candidate.ExistingContextKey.String == contextKey &&
			candidate.ExistingMembershipEpochID.Valid &&
			candidate.ExistingMembershipEpochID.String == candidate.MembershipEpochID {
			if !candidateExistingContextMatchesInvariants(candidate) {
				return nil, ErrConflict
			}
			results = append(results, ensuredMetaContext{Created: false, ContextKey: contextKey})
			continue
		}
		inserted, err := queries.InsertAgentExecutionContext(ctx, store.InsertAgentExecutionContextParams{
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
		row, err := queries.GetAgentExecutionContext(ctx, contextKey)
		if isNoRows(err) {
			return nil, ErrNotFound
		}
		if err != nil {
			return nil, err
		}
		if row.TenantID != candidate.TenantID || row.AgentActorID != candidate.AgentActorID ||
			row.AgentManagementID != candidate.AgentManagementID.String || row.ContextKind != "meta" ||
			row.TaskID.Valid || !row.RoomID.Valid || row.RoomID.String != candidate.RoomID ||
			!row.MembershipEpochID.Valid || row.MembershipEpochID.String != candidate.MembershipEpochID {
			return nil, ErrConflict
		}
		results = append(results, ensuredMetaContext{Created: inserted == 1, ContextKey: contextKey})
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

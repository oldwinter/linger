package agentregistry

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type runtimeTargetSnapshot struct {
	RuntimeType     string
	Model           string
	ModelLabel      string
	ReasoningEffort string
}

type runtimeSwitchedNoticeParams struct {
	TenantID     string
	Author       store.Actor
	AgentActorID string
	SourceRoomID string
	From         runtimeTargetSnapshot
	To           runtimeTargetSnapshot
	Scope        string
}

func runtimeTargetChanged(from, to runtimeTargetSnapshot) bool {
	fromRT := strings.TrimSpace(from.RuntimeType)
	toRT := strings.TrimSpace(to.RuntimeType)
	fromModel := NormalizeLocalPiModel(from.Model)
	toModel := NormalizeLocalPiModel(to.Model)
	fromEffort := strings.TrimSpace(from.ReasoningEffort)
	toEffort := strings.TrimSpace(to.ReasoningEffort)
	if fromRT == "" && fromModel == "" {
		return false
	}
	return fromRT != toRT || fromModel != toModel || fromEffort != toEffort
}

func resolveDiagnosticModelLabel(rawDiagnostics []byte, runtimeType, modelID string) string {
	runtimeType = strings.TrimSpace(runtimeType)
	modelID = strings.TrimSpace(modelID)
	if runtimeType == "" || modelID == "" || len(rawDiagnostics) == 0 {
		return ""
	}
	active, err := agentruntimestate.ActiveLocalRuntimeDiagnostics(rawDiagnostics)
	if err != nil {
		return ""
	}
	var entries []storedRuntimeDiagnostic
	if json.Unmarshal(active, &entries) != nil {
		return ""
	}
	normalizedTarget := NormalizeLocalPiModel(modelID)
	for _, entry := range entries {
		if entry.Type != runtimeType || entry.Models == nil {
			continue
		}
		for _, candidate := range *entry.Models {
			if candidate.ID == modelID ||
				(runtimeType == "pi" && normalizedTarget != "" && NormalizeLocalPiModel(candidate.ID) == normalizedTarget) {
				return strings.TrimSpace(candidate.Label)
			}
		}
		break
	}
	return ""
}

func lookupComputerDiagnosticsTx(ctx context.Context, queries *store.Queries, computerID string) []byte {
	computerID = strings.TrimSpace(computerID)
	if computerID == "" {
		return nil
	}
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if err != nil {
		return nil
	}
	return computer.RuntimeDiagnostics
}

// postRuntimeSwitchedNoticeTx records a non-waking runtime_switched Room notice
// when an Agent's effective Runtime, model, or reasoning effort actually
// changed. When SourceRoomID is supplied and active with both Human and Agent
// as members, the notice lands there; otherwise it lands in the Sponsor-Agent
// Direct Room only if that Room is active and already has conversation history,
// preventing spam across untouched helper chats or unrelated group Rooms.
func postRuntimeSwitchedNoticeTx(
	ctx context.Context,
	queries *store.Queries,
	params runtimeSwitchedNoticeParams,
) error {
	if !runtimeTargetChanged(params.From, params.To) {
		return nil
	}
	agentActor, err := queries.GetActor(ctx, store.GetActorParams{
		ID:       params.AgentActorID,
		TenantID: params.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}

	roomID, err := resolveRuntimeSwitchNoticeRoomTx(
		ctx,
		queries,
		params.TenantID,
		params.Author.ID,
		params.AgentActorID,
		strings.TrimSpace(params.SourceRoomID),
	)
	if err != nil || roomID == "" {
		return err
	}

	notice := messagecreation.RuntimeSwitched(messagecreation.RuntimeSwitchedInput{
		Agent:               agentActor,
		FromRuntimeType:     params.From.RuntimeType,
		FromModel:           params.From.Model,
		FromModelLabel:      params.From.ModelLabel,
		FromReasoningEffort: params.From.ReasoningEffort,
		ToRuntimeType:       params.To.RuntimeType,
		ToModel:             params.To.Model,
		ToModelLabel:        params.To.ModelLabel,
		ToReasoningEffort:   params.To.ReasoningEffort,
		Scope:               params.Scope,
	})
	_, err = messagecreation.CreateNotice(ctx, queries, params.TenantID, roomID, params.Author, notice)
	return err
}

func resolveRuntimeSwitchNoticeRoomTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, humanActorID, agentActorID, sourceRoomID string,
) (string, error) {
	if sourceRoomID != "" {
		room, err := queries.GetRoomByID(ctx, sourceRoomID)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		if room.TenantID == tenantID && !room.DeletionStartedAt.Valid && !room.DeletedAt.Valid && !room.ArchivedAt.Valid {
			if _, err := queries.GetRoomActorMember(ctx, store.GetRoomActorMemberParams{
				RoomID: sourceRoomID, ActorID: humanActorID,
			}); err == nil {
				if _, err := queries.GetRoomActorMember(ctx, store.GetRoomActorMemberParams{
					RoomID: sourceRoomID, ActorID: agentActorID,
				}); err == nil {
					return sourceRoomID, nil
				} else if !errors.Is(err, pgx.ErrNoRows) {
					return "", err
				}
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return "", err
			}
		}
	}

	directRoom, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		AgentActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if directRoom.DeletionStartedAt.Valid || directRoom.DeletedAt.Valid || directRoom.ArchivedAt.Valid {
		return "", nil
	}
	hasConversation, err := queries.HasRoomConversationMessages(ctx, store.HasRoomConversationMessagesParams{
		TenantID: tenantID,
		RoomID:   directRoom.ID,
	})
	if err != nil || !hasConversation {
		return "", err
	}
	return directRoom.ID, nil
}

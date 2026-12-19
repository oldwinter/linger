package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

// DelegatedTaskInput is one Task a Room's Meta delegates to its own AlterEgo
// or to a Sponsor-owned specialist Agent. The caller has already authorized
// both Agents and the origin Room.
type DelegatedTaskInput struct {
	TenantID          string
	OriginRoomID      string
	Agent             store.Actor
	AgentManagementID string
	// Coordinator and CoordinatorManagementID identify the originating Meta
	// that coordinates this Task and receives its taskmeta:<task-id>
	// callbacks. When zero, the executing Agent coordinates its own Task.
	Coordinator             store.Actor
	CoordinatorManagementID string
	// Sponsor owns the Work Room; it must be a Human with an Account.
	Sponsor     store.Actor
	Name        string
	Requirement string
	// ExecutionRequirement optionally supplies the runtime-only Task brief
	// (such as Sponsor-private Personal Wiki excerpts) delivered exclusively to
	// the Sponsor-owned Work Room and executing Agent without writing private
	// excerpts into tenant-shared work_items.description.
	ExecutionRequirement string
	SelectedSkills       []taskexecution.TaskSkillSpec
	ThinkingEffort       string
	SourceKey            string
	Hidden               bool
	// Quiet marks a Task started during a proactive wake or a Routine that
	// serves a Tracking Item.
	Quiet bool
}

// DelegatedTaskResult reports the created Task and its Work Room.
type DelegatedTaskResult struct {
	TaskID     string
	WorkRoomID string
}

// CreateDelegatedTaskInTx creates the Task, its Work Room and the first
// execution generation in the caller's transaction. The AlterEgo is the only
// participant, and the origin Room's Meta is the frozen coordinator.
func CreateDelegatedTaskInTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	input DelegatedTaskInput,
) (DelegatedTaskResult, error) {
	coordinator := input.Coordinator
	if coordinator.ID == "" {
		coordinator = input.Agent
	}
	coordinatorManagementID := input.CoordinatorManagementID
	if coordinatorManagementID == "" {
		coordinatorManagementID = input.AgentManagementID
	}
	if input.TenantID == "" || input.OriginRoomID == "" || input.Agent.ID == "" || input.Agent.Kind != "agent" ||
		input.AgentManagementID == "" || coordinator.ID == "" || coordinator.Kind != "agent" ||
		coordinatorManagementID == "" || input.Sponsor.ID == "" || !input.Sponsor.AccountID.Valid ||
		strings.TrimSpace(input.Name) == "" || strings.TrimSpace(input.Requirement) == "" || input.SourceKey == "" {
		return DelegatedTaskResult{}, ErrInvalid
	}
	coordinatorContextKey, err := agentruntimestate.EncodeContextRef(agentruntimestate.ContextRef{
		Kind: "meta", AgentID: coordinatorManagementID, RoomID: input.OriginRoomID,
	})
	if err != nil {
		return DelegatedTaskResult{}, ErrInvalid
	}
	originRoomID := input.OriginRoomID
	if input.Hidden {
		originRoomID = ""
	}
	parentID, err := queries.TaskBudgetParentRoom(ctx, store.TaskBudgetParentRoomParams{TenantID: input.TenantID, RoomID: input.OriginRoomID})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return DelegatedTaskResult{}, err
	}
	if parentID != "" {
		if err := queries.LockWorkItemHierarchy(ctx, input.TenantID); err != nil {
			return DelegatedTaskResult{}, err
		}
	}
	item, err := workitem.CreateTaskForApprovedCreation(ctx, tx, queries, coordinator, workitem.CreateInput{
		Kind: "task", Title: input.Name, Description: input.Requirement, Priority: "medium",
		AssigneeActorIDs: []string{input.Agent.ID}, OriginRoomID: originRoomID,
	})
	if err != nil {
		return DelegatedTaskResult{}, mapCreationDecisionError(err)
	}
	executionRequirement := strings.TrimSpace(input.ExecutionRequirement)
	if executionRequirement == "" {
		executionRequirement = input.Requirement
	}
	content, err := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: executionRequirement}})
	if err != nil {
		return DelegatedTaskResult{}, ErrInvalid
	}
	workRoom, err := createTaskWorkRoom(
		ctx, queries, input.TenantID, item.ID, input.Name, "", content.Segments,
		coordinator, input.Sponsor, []string{input.Agent.ID},
	)
	if err != nil {
		return DelegatedTaskResult{}, mapCreationDecisionError(err)
	}
	executionContextRef, err := json.Marshal(map[string]string{
		"kind": "alter_ego", "agentId": input.AgentManagementID, "taskId": item.ID,
	})
	if err != nil {
		return DelegatedTaskResult{}, err
	}
	inputID := "task_description_" + item.ID
	inputManifest, err := json.Marshal(map[string]any{
		"kind": "task_creation", "room_id": workRoom.ID, "input_id": inputID,
		"raw_message": content.RawMessage, "segments": content.Segments,
	})
	if err != nil {
		return DelegatedTaskResult{}, err
	}
	segments, err := json.Marshal(content.Segments)
	if err != nil {
		return DelegatedTaskResult{}, err
	}
	if _, err := taskexecution.CreateManagedGeneration(ctx, tx, queries, taskexecution.CreateManagedGenerationInput{
		TaskID: item.ID, TenantID: input.TenantID, WorkItemVersion: item.Version,
		SourceKey: input.SourceKey, Quiet: input.Quiet,
		RunSpec: taskexecution.RunSpecV1{
			SchemaVersion: 1, ResultAgentActorID: input.Agent.ID,
			AttemptPolicy:  taskexecution.DelegatedAttemptPolicyV1(),
			SelectedSkills: input.SelectedSkills,
			ThinkingEffort: input.ThinkingEffort,
		},
		Participant: taskexecution.ParticipantInput{
			ActorID: input.Agent.ID, AgentManagementID: input.AgentManagementID,
			ExecutionContextRef: executionContextRef,
		},
		InitialInputManifest: inputManifest,
		InitialMessage: taskexecution.TurnMessageInput{
			MessageID: inputID, RawMessage: content.RawMessage, Segments: segments,
			Author: &taskexecution.TurnMessageAuthor{
				ActorID: coordinator.ID, Kind: coordinator.Kind, DisplayName: coordinator.DisplayName,
			},
		},
		CausedByActorID:    coordinator.ID,
		CoordinatorActorID: coordinator.ID, CoordinatorContextKey: coordinatorContextKey,
	}); err != nil {
		return DelegatedTaskResult{}, mapCreationDecisionError(err)
	}
	if parentID != "" {
		if err := taskexecution.InheritTaskBudget(ctx, queries, parentID, item.ID); err != nil {
			return DelegatedTaskResult{}, mapCreationDecisionError(err)
		}
	}
	if err := workitem.InitializeTaskWorkRoomInboxCursors(ctx, tx, input.TenantID, item.ID); err != nil {
		return DelegatedTaskResult{}, mapCreationDecisionError(err)
	}
	refreshed, err := queries.GetTypedCardWorkItem(ctx, item.ID)
	if err != nil {
		return DelegatedTaskResult{}, err
	}
	item, err = workitem.LoadItem(ctx, queries, refreshed)
	if err != nil {
		return DelegatedTaskResult{}, err
	}
	// A hidden Task is not linked to its Room, but the Room still hears it
	// started, so the indicator above its composer lists it.
	announced := item
	if input.Hidden {
		announced.OriginRoomID = &input.OriginRoomID
	}
	if err := appendWorkItemChangedEvent(ctx, queries, announced, coordinator.ID); err != nil {
		return DelegatedTaskResult{}, err
	}
	return DelegatedTaskResult{TaskID: item.ID, WorkRoomID: workRoom.ID}, nil
}

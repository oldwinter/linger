package taskdelegation

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

const (
	checkTaskTool  = "check_task"
	sendTaskTool   = "send_task"
	stopTaskTool   = "stop_task"
	updateTaskTool = "update_task"
)

var (
	// ErrNotFound hides a Task that does not exist, belongs to another Agent
	// or was delegated from another Room: only the origin Room's Meta sees it.
	ErrNotFound = errors.New("Task was not found")
	ErrConflict = errors.New("Task changed concurrently")
)

// TaskSummary is a compact list entry for one delegated Task.
type TaskSummary struct {
	TaskID          string
	Name            string
	AssigneeAgentID string
	Status          string
	ReasonCode      string
	State           string
	WaitReason      *string
	WakeSource      *string
	SnoozedUntil    *time.Time
	ExternalLinks   []workitem.ExternalLink
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// TaskDetail holds full execution state and orchestration metadata for one delegated Task.
type TaskDetail struct {
	TaskID          string
	Name            string
	AssigneeAgentID string
	OriginRoomID    string
	WorkRoomID      string
	State           string
	WaitReason      *string
	WakeSource      *string
	SnoozedUntil    *time.Time
	ExternalLinks   []workitem.ExternalLink
	CreatedAt       time.Time
	taskexecution.TaskView
}

// UpdateInput carries waiting-state metadata and external links updates for a delegated Task.
type UpdateInput struct {
	InvocationID  string
	TaskID        string
	State         *string
	WaitReason    *string
	WakeSource    *string
	ExternalLinks *[]workitem.ExternalLink
}

// UpdateResult reports the updated waiting-state metadata and external links for a delegated Task.
type UpdateResult struct {
	TaskID        string
	State         string
	WaitReason    *string
	WakeSource    *string
	ExternalLinks []workitem.ExternalLink
	Replay        bool
}

// CheckResult holds one Task's detail, or the Room's Tasks when no Task was named.
type CheckResult struct {
	Task  *TaskDetail
	Tasks []TaskSummary
}

// Check shows one delegated Task, or lists the Tasks the caller's Room
// delegated, newest first.
func (s *Service) Check(
	ctx context.Context,
	token string,
	taskID string,
) (CheckResult, error) {
	taskID = strings.TrimSpace(taskID)
	if len(taskID) > 255 {
		return CheckResult{}, ErrInvalid
	}
	if s == nil || s.pool == nil || s.contexts == nil {
		return CheckResult{}, ErrUnavailable
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CheckResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	authorization, err := s.authorizeRoomMeta(ctx, tx, token, checkTaskTool)
	if err != nil {
		return CheckResult{}, err
	}
	if authorization.ExternalAttribution.ExternalNonOwner {
		return CheckResult{}, ErrForbidden
	}
	queries := store.New(tx)
	var result CheckResult
	if taskID == "" {
		rows, err := queries.ListDelegatedTasksForCoordinator(ctx, store.ListDelegatedTasksForCoordinatorParams{
			AgentActorID: authorization.AgentActorID, OriginRoomID: authorization.RoomID, TenantID: authorization.TenantID,
		})
		if err != nil {
			return CheckResult{}, err
		}
		result.Tasks = make([]TaskSummary, 0, len(rows))
		for _, row := range rows {
			result.Tasks = append(result.Tasks, TaskSummary{
				TaskID:          row.TaskID,
				Name:            row.Title,
				AssigneeAgentID: row.AssigneeAgentID,
				Status:          row.Status,
				ReasonCode:      row.ReasonCode,
				State:           row.State,
				WaitReason:      optionalTextPtr(row.WaitReason),
				WakeSource:      optionalTextPtr(row.WakeSource),
				SnoozedUntil:    optionalTimePtr(row.SnoozedUntil),
				ExternalLinks:   workitem.DecodeExternalLinks(row.ExternalLinks),
				CreatedAt:       row.CreatedAt.Time,
				UpdatedAt:       row.UpdatedAt.Time,
			})
		}
	} else {
		task, err := coordinatedTask(ctx, queries, authorization, taskID)
		if err != nil {
			return CheckResult{}, err
		}
		view, err := taskexecution.ReadTask(ctx, queries, taskID)
		if err != nil {
			return CheckResult{}, err
		}
		result.Task = &TaskDetail{
			TaskID:          task.TaskID,
			Name:            task.Title,
			AssigneeAgentID: task.AssigneeAgentID,
			OriginRoomID:    task.OriginRoomID,
			WorkRoomID:      task.WorkRoomID,
			State:           task.State,
			WaitReason:      optionalTextPtr(task.WaitReason),
			WakeSource:      optionalTextPtr(task.WakeSource),
			SnoozedUntil:    optionalTimePtr(task.SnoozedUntil),
			ExternalLinks:   workitem.DecodeExternalLinks(task.ExternalLinks),
			CreatedAt:       task.CreatedAt.Time,
			TaskView:        view,
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return CheckResult{}, err
	}
	return result, nil
}

type SendInput struct {
	InvocationID string
	TaskID       string
	Message      string
	Steer        bool
}

type ChangeResult struct {
	TaskID   string
	Status   string
	Delivery string
	Replay   bool
	// ExecutionRevision is the committed Task revision to announce; 0 when
	// nothing changed.
	ExecutionRevision int64
}

type persistedChange struct {
	TaskID   string `json:"task_id"`
	Status   string `json:"status"`
	Delivery string `json:"delivery,omitempty"`
}

// Send gives a delegated Task's AlterEgo one Meta message: it wakes an idle,
// waiting, failed or canceled Task, queues behind a running turn, or with
// Steer asks to join the running turn.
func (s *Service) Send(
	ctx context.Context,
	token string,
	input SendInput,
) (ChangeResult, error) {
	input.TaskID = strings.TrimSpace(input.TaskID)
	input.Message = strings.TrimSpace(input.Message)
	if !invocationPattern.MatchString(input.InvocationID) || input.TaskID == "" || len(input.TaskID) > 255 ||
		input.Message == "" || utf8.RuneCountInString(input.Message) > taskexecution.MaxTaskInputRunes {
		return ChangeResult{}, ErrInvalid
	}
	requestHash, err := hashParts(input.TaskID, input.Message, boolText(input.Steer))
	if err != nil {
		return ChangeResult{}, err
	}
	return s.change(ctx, token, sendTaskTool, input.InvocationID, input.TaskID, requestHash, true,
		func(tx pgx.Tx, queries *store.Queries, authorization agentauth.Authorization, task store.GetDelegatedTaskForCoordinatorRow) (ChangeResult, error) {
			if authorization.ExternalAttribution.ExternalNonOwner {
				return ChangeResult{}, ErrForbidden
			}
			if task.AssigneeAgentID != "" && task.AssigneeAgentID != authorization.AgentActorID {
				if _, err := resolveSponsorSpecialistInTx(ctx, queries, authorization, task.AssigneeAgentID); err != nil {
					return ChangeResult{}, err
				}
			}
			status, err := queries.LockTaskExecutionSnapshot(ctx, input.TaskID)
			if err != nil {
				return ChangeResult{}, err
			}
			if status.TaskExecutionStatus.String != "running" {
				// Waking a Task counts toward the executing Agent's running cap; a queued message does not.
				if err := checkRunningCap(ctx, queries, authorization.TenantID, task.AssigneeAgentID, s.effectiveMaxRunningTasks()); err != nil {
					return ChangeResult{}, err
				}
			}
			result, err := taskexecution.AppendTaskInput(ctx, queries, taskexecution.TaskInput{
				TaskID: input.TaskID, Cause: taskexecution.TaskInputMetaMessage, Body: input.Message, Steer: input.Steer,
			})
			if err != nil {
				return ChangeResult{}, err
			}
			return ChangeResult{
				TaskID: input.TaskID, Status: result.Status, Delivery: result.Delivery,
				ExecutionRevision: result.ExecutionRevision,
			}, nil
		})
}

// Stop cancels a delegated Task's current turn and leaves it canceled with
// reason stopped; its session and playground stay for a later Send.
func (s *Service) Stop(
	ctx context.Context,
	token string,
	invocationID, taskID string,
) (ChangeResult, error) {
	taskID = strings.TrimSpace(taskID)
	if !invocationPattern.MatchString(invocationID) || taskID == "" || len(taskID) > 255 {
		return ChangeResult{}, ErrInvalid
	}
	requestHash, err := hashParts(taskID)
	if err != nil {
		return ChangeResult{}, err
	}
	return s.change(ctx, token, stopTaskTool, invocationID, taskID, requestHash, false,
		func(tx pgx.Tx, queries *store.Queries, authorization agentauth.Authorization, _ store.GetDelegatedTaskForCoordinatorRow) (ChangeResult, error) {
			if authorization.ExternalAttribution.ExternalNonOwner {
				return ChangeResult{}, ErrForbidden
			}
			revision, err := StopTask(ctx, tx, queries, authorization.TenantID, taskID, authorization.AgentActorID)
			if err != nil {
				return ChangeResult{}, err
			}
			return ChangeResult{TaskID: taskID, Status: "canceled", ExecutionRevision: revision}, nil
		})
}

type persistedTaskUpdate struct {
	TaskID        string                  `json:"task_id"`
	State         string                  `json:"state"`
	WaitReason    *string                 `json:"wait_reason,omitempty"`
	WakeSource    *string                 `json:"wake_source,omitempty"`
	ExternalLinks []workitem.ExternalLink `json:"external_links"`
}

// Update updates a delegated Task's waiting-state metadata and structured external links.
func (s *Service) Update(
	ctx context.Context,
	token string,
	input UpdateInput,
) (UpdateResult, error) {
	input.TaskID = strings.TrimSpace(input.TaskID)
	if !invocationPattern.MatchString(input.InvocationID) || input.TaskID == "" || len(input.TaskID) > 255 {
		return UpdateResult{}, ErrInvalid
	}
	if input.State == nil && input.WaitReason == nil && input.WakeSource == nil && input.ExternalLinks == nil {
		return UpdateResult{}, ErrInvalid
	}
	if input.State != nil {
		state := strings.TrimSpace(*input.State)
		if state != "in_progress" && state != "waiting" && state != "resolved" {
			return UpdateResult{}, ErrInvalid
		}
		input.State = &state
	}
	if input.WaitReason != nil {
		normalized, err := workitem.NormalizeWaitReason(*input.WaitReason)
		if err != nil {
			return UpdateResult{}, ErrInvalid
		}
		input.WaitReason = &normalized
	}
	if input.WakeSource != nil {
		normalized, err := workitem.NormalizeWakeSource(*input.WakeSource)
		if err != nil {
			return UpdateResult{}, ErrInvalid
		}
		input.WakeSource = &normalized
	}
	if input.ExternalLinks != nil {
		normalized, err := workitem.NormalizeExternalLinks(*input.ExternalLinks)
		if err != nil {
			return UpdateResult{}, ErrInvalid
		}
		input.ExternalLinks = &normalized
	}
	if s == nil || s.pool == nil || s.contexts == nil {
		return UpdateResult{}, ErrUnavailable
	}
	hashInput, err := json.Marshal(struct {
		TaskID        string                   `json:"task_id"`
		State         *string                  `json:"state,omitempty"`
		WaitReason    *string                  `json:"wait_reason,omitempty"`
		WakeSource    *string                  `json:"wake_source,omitempty"`
		ExternalLinks *[]workitem.ExternalLink `json:"external_links,omitempty"`
	}{
		TaskID:        input.TaskID,
		State:         input.State,
		WaitReason:    input.WaitReason,
		WakeSource:    input.WakeSource,
		ExternalLinks: input.ExternalLinks,
	})
	if err != nil {
		return UpdateResult{}, err
	}
	digest := sha256.Sum256(hashInput)
	requestHash := digest[:]

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return UpdateResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	authorization, err := s.authorizeRoomMeta(ctx, tx, token, updateTaskTool)
	if err != nil {
		return UpdateResult{}, err
	}
	if authorization.ExternalAttribution.ExternalNonOwner {
		return UpdateResult{}, ErrForbidden
	}
	receipt, replay, err := agentauth.LookupReceipt(ctx, tx, authorization.Principal, updateTaskTool, input.InvocationID, requestHash)
	if errors.Is(err, agentauth.ErrReceiptConflict) {
		return UpdateResult{}, ErrIdempotencyConflict
	}
	if err != nil {
		return UpdateResult{}, err
	}
	if replay {
		var stored persistedTaskUpdate
		if err := json.Unmarshal(receipt.Body, &stored); err != nil || stored.TaskID == "" {
			return UpdateResult{}, ErrUnavailable
		}
		if err := tx.Commit(ctx); err != nil {
			return UpdateResult{}, err
		}
		return UpdateResult{
			TaskID:        stored.TaskID,
			State:         stored.State,
			WaitReason:    stored.WaitReason,
			WakeSource:    stored.WakeSource,
			ExternalLinks: stored.ExternalLinks,
			Replay:        true,
		}, nil
	}
	queries := store.New(tx)
	if _, err := coordinatedTask(ctx, queries, authorization, input.TaskID); err != nil {
		return UpdateResult{}, err
	}
	// Lock the Task row before reading mutable state/status/links so concurrent
	// Send, Stop, or Update commits cannot produce lost updates or resolve a
	// Task that just transitioned back to running.
	if _, err := queries.LockTaskExecutionSnapshot(ctx, input.TaskID); errors.Is(err, pgx.ErrNoRows) {
		return UpdateResult{}, ErrNotFound
	} else if err != nil {
		return UpdateResult{}, err
	}
	task, err := coordinatedTask(ctx, queries, authorization, input.TaskID)
	if err != nil {
		return UpdateResult{}, err
	}
	nextState := task.State
	if input.State != nil {
		nextState = *input.State
	}
	if nextState != "in_progress" && nextState != "waiting" && nextState != "resolved" {
		return UpdateResult{}, ErrConflict
	}
	var nextResolution pgtype.Text
	if nextState == "resolved" {
		if task.State != "resolved" {
			requiresReview, err := queries.HasWorkItemAcceptance(ctx, store.HasWorkItemAcceptanceParams{
				WorkItemID: input.TaskID, TenantID: authorization.TenantID,
			})
			if err != nil {
				return UpdateResult{}, err
			}
			if requiresReview {
				return UpdateResult{}, ErrConflict
			}
		}
		if task.Status == "running" || task.Status == "waiting_for_approval" {
			return UpdateResult{}, ErrConflict
		}
		nextResolution = task.Resolution
		if !nextResolution.Valid {
			nextResolution = pgtype.Text{String: "completed", Valid: true}
		}
	}
	nextWaitReason := task.WaitReason
	nextWakeSource := task.WakeSource
	if nextState != "waiting" {
		if (input.WaitReason != nil && *input.WaitReason != "") || (input.WakeSource != nil && *input.WakeSource != "") {
			return UpdateResult{}, ErrInvalid
		}
		nextWaitReason = pgtype.Text{}
		nextWakeSource = pgtype.Text{}
	} else {
		if input.WaitReason != nil {
			nextWaitReason = pgtype.Text{String: *input.WaitReason, Valid: *input.WaitReason != ""}
		}
		if input.WakeSource != nil {
			nextWakeSource = pgtype.Text{String: *input.WakeSource, Valid: *input.WakeSource != ""}
		}
	}
	nextLinksJSON := task.ExternalLinks
	if len(nextLinksJSON) == 0 {
		nextLinksJSON = []byte("[]")
	}
	if input.ExternalLinks != nil {
		nextLinksJSON, err = workitem.EncodeExternalLinks(*input.ExternalLinks)
		if err != nil {
			return UpdateResult{}, err
		}
	}
	updated, err := queries.UpdateDelegatedTaskStateAndLinks(ctx, store.UpdateDelegatedTaskStateAndLinksParams{
		State:            nextState,
		Resolution:       nextResolution,
		WaitReason:       nextWaitReason,
		WakeSource:       nextWakeSource,
		ExternalLinks:    nextLinksJSON,
		UpdatedByActorID: authorization.AgentActorID,
		ID:               input.TaskID,
		TenantID:         authorization.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return UpdateResult{}, ErrNotFound
	}
	if err != nil {
		return UpdateResult{}, err
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: authorization.TenantID,
		Resource: realtime.InvalidateWorkItems,
		ID:       authorization.TenantID,
	}); err != nil {
		return UpdateResult{}, err
	}
	result := UpdateResult{
		TaskID:        input.TaskID,
		State:         updated.State,
		WaitReason:    optionalTextPtr(updated.WaitReason),
		WakeSource:    optionalTextPtr(updated.WakeSource),
		ExternalLinks: workitem.DecodeExternalLinks(updated.ExternalLinks),
	}
	body, err := json.Marshal(persistedTaskUpdate{
		TaskID:        result.TaskID,
		State:         result.State,
		WaitReason:    result.WaitReason,
		WakeSource:    result.WakeSource,
		ExternalLinks: result.ExternalLinks,
	})
	if err != nil {
		return UpdateResult{}, err
	}
	if err := agentauth.SaveReceipt(ctx, tx, authorization.Principal, updateTaskTool, input.InvocationID, requestHash,
		agentauth.Receipt{ResourceID: input.TaskID, Body: body}); err != nil {
		return UpdateResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return UpdateResult{}, err
	}
	return result, nil
}

// StopTask stops a delegated Task's current turn and expires the approval
// cards its AlterEgo was waiting on; every stop, by a Meta, Live or a Human,
// goes through here so the two never come apart. Stopping a canceled Task
// changes nothing and returns revision 0.
func StopTask(ctx context.Context, tx pgx.Tx, queries *store.Queries, tenantID, taskID, actorID string) (int64, error) {
	revision, err := taskexecution.StopTask(ctx, queries, taskID, actorID)
	if err != nil {
		return 0, err
	}
	if err := jobs.InsertTx(ctx, tx, typedcard.StoppedTaskApprovalsArgs{TenantID: tenantID, TaskID: taskID}, nil); err != nil {
		return 0, err
	}
	return revision, nil
}

// SendSystemInput wakes a delegated Task's AlterEgo with a system notice,
// such as the result of one of its approval cards, through the same input
// path as a Meta message. A canceled Task ignores system notices
// (Delivery: "ignored") instead of restarting. The Agent must be the Task's
// participant.
func (s *Service) SendSystemInput(ctx context.Context, agentManagementID, taskID, body string) (ChangeResult, error) {
	if s == nil || s.pool == nil {
		return ChangeResult{}, ErrUnavailable
	}
	agentManagementID = strings.TrimSpace(agentManagementID)
	taskID = strings.TrimSpace(taskID)
	body = strings.TrimSpace(body)
	if agentManagementID == "" || taskID == "" || body == "" {
		return ChangeResult{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ChangeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if _, err := queries.GetDelegatedTaskForAlterEgo(ctx, store.GetDelegatedTaskForAlterEgoParams{
		AgentManagementID: agentManagementID, TaskID: taskID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return ChangeResult{}, ErrNotFound
	} else if err != nil {
		return ChangeResult{}, err
	}
	if runes := []rune(body); len(runes) > taskexecution.MaxTaskInputRunes {
		body = string(runes[:taskexecution.MaxTaskInputRunes-len("\n[truncated]")]) + "\n[truncated]"
	}
	result, err := taskexecution.AppendTaskInput(ctx, queries, taskexecution.TaskInput{
		TaskID: taskID, Cause: taskexecution.TaskInputSystem, Body: body,
	})
	if err != nil {
		return ChangeResult{}, mapTaskExecutionError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return ChangeResult{}, err
	}
	return ChangeResult{
		TaskID: taskID, Status: result.Status, Delivery: result.Delivery, ExecutionRevision: result.ExecutionRevision,
	}, nil
}

// SendDecisionSystemInput wakes a delegated Task's AlterEgo with one decision
// notice at most once per decisionID by recording an atomic idempotency receipt
// in command_replays inside the same transaction as AppendTaskInput.
func (s *Service) SendDecisionSystemInput(ctx context.Context, decisionID, agentManagementID, taskID, body string) (ChangeResult, error) {
	decisionID = strings.TrimSpace(decisionID)
	if decisionID == "" {
		return s.SendSystemInput(ctx, agentManagementID, taskID, body)
	}
	if s == nil || s.pool == nil {
		return ChangeResult{}, ErrUnavailable
	}
	agentManagementID = strings.TrimSpace(agentManagementID)
	taskID = strings.TrimSpace(taskID)
	body = strings.TrimSpace(body)
	if agentManagementID == "" || taskID == "" || body == "" {
		return ChangeResult{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ChangeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	idemKey := idempotency.AgentKey(agentManagementID, "deliverDecisionNotice:"+taskID, decisionID)
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return ChangeResult{}, err
	}
	if _, _, found, err := idempotency.Stored(ctx, tx, idemKey); err != nil {
		return ChangeResult{}, err
	} else if found {
		if err := tx.Commit(ctx); err != nil {
			return ChangeResult{}, err
		}
		return ChangeResult{TaskID: taskID, Delivery: "replayed", Replay: true}, nil
	}
	queries := store.New(tx)
	if _, err := queries.GetDelegatedTaskForAlterEgo(ctx, store.GetDelegatedTaskForAlterEgoParams{
		AgentManagementID: agentManagementID, TaskID: taskID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return ChangeResult{}, ErrNotFound
	} else if err != nil {
		return ChangeResult{}, err
	}
	if runes := []rune(body); len(runes) > taskexecution.MaxTaskInputRunes {
		body = string(runes[:taskexecution.MaxTaskInputRunes-len("\n[truncated]")]) + "\n[truncated]"
	}
	result, err := taskexecution.AppendTaskInput(ctx, queries, taskexecution.TaskInput{
		TaskID: taskID, Cause: taskexecution.TaskInputSystem, Body: body,
	})
	if err != nil {
		return ChangeResult{}, mapTaskExecutionError(err)
	}
	reqHash := idempotency.HashRequest(map[string]string{
		"decision_id": decisionID,
		"task_id":     taskID,
	})
	if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
		ResourceID: taskID,
		Status:     http.StatusOK,
		Body:       []byte(`{"delivered":true}`),
	}); err != nil {
		return ChangeResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ChangeResult{}, err
	}
	return ChangeResult{
		TaskID: taskID, Status: result.Status, Delivery: result.Delivery, ExecutionRevision: result.ExecutionRevision,
	}, nil
}

// change runs one idempotent Meta command on a Task its Room delegated.
func (s *Service) change(
	ctx context.Context,
	token string,
	tool, invocationID, taskID string,
	requestHash []byte,
	lockDelegation bool,
	apply func(pgx.Tx, *store.Queries, agentauth.Authorization, store.GetDelegatedTaskForCoordinatorRow) (ChangeResult, error),
) (ChangeResult, error) {
	if s == nil || s.pool == nil || s.contexts == nil {
		return ChangeResult{}, ErrUnavailable
	}
	var lockedCallerActorID, lockedAssigneeActorID string
	if lockDelegation {
		preflight, err := s.contexts.Authorize(ctx, token, tool)
		if err != nil {
			return ChangeResult{}, err
		}
		if isForbiddenRoomMetaAuthorization(preflight) {
			return ChangeResult{}, ErrForbidden
		}
		lockedCallerActorID = preflight.AgentActorID
		lockedAssigneeActorID = preflight.AgentActorID
		row, err := store.New(s.pool).GetDelegatedTaskForCoordinator(ctx, store.GetDelegatedTaskForCoordinatorParams{
			AgentActorID: preflight.AgentActorID, OriginRoomID: preflight.RoomID,
			TaskID: taskID, TenantID: preflight.TenantID,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return ChangeResult{}, err
		}
		if err == nil && row.AssigneeAgentID != "" {
			lockedAssigneeActorID = row.AssigneeAgentID
		}
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ChangeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if lockedAssigneeActorID != "" {
		// Take per-Agent authority locks in sorted order before the delegation
		// cap lock and row locks so waking a specialist Task serializes cleanly
		// with Agent deletion/revocation and matches Create/Dispatch lock order.
		if err := tenantmembership.LockAgents(ctx, queries, lockedCallerActorID, lockedAssigneeActorID); err != nil {
			return ChangeResult{}, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "task-delegation|"+lockedAssigneeActorID); err != nil {
			return ChangeResult{}, err
		}
	}
	authorization, err := s.authorizeRoomMeta(ctx, tx, token, tool)
	if err != nil {
		return ChangeResult{}, err
	}
	if lockedCallerActorID != "" && authorization.AgentActorID != lockedCallerActorID {
		return ChangeResult{}, ErrForbidden
	}
	receipt, replay, err := agentauth.LookupReceipt(ctx, tx, authorization.Principal, tool, invocationID, requestHash)
	if errors.Is(err, agentauth.ErrReceiptConflict) {
		return ChangeResult{}, ErrIdempotencyConflict
	}
	if err != nil {
		return ChangeResult{}, err
	}
	if replay {
		var stored persistedChange
		if err := json.Unmarshal(receipt.Body, &stored); err != nil || stored.TaskID == "" {
			return ChangeResult{}, ErrUnavailable
		}
		if err := tx.Commit(ctx); err != nil {
			return ChangeResult{}, err
		}
		return ChangeResult{TaskID: stored.TaskID, Status: stored.Status, Delivery: stored.Delivery, Replay: true}, nil
	}
	task, err := coordinatedTask(ctx, queries, authorization, taskID)
	if err != nil {
		return ChangeResult{}, err
	}
	if lockedAssigneeActorID != "" && task.AssigneeAgentID != lockedAssigneeActorID {
		return ChangeResult{}, ErrConflict
	}
	result, err := apply(tx, queries, authorization, task)
	if err != nil {
		return ChangeResult{}, mapTaskExecutionError(err)
	}
	body, err := json.Marshal(persistedChange{TaskID: result.TaskID, Status: result.Status, Delivery: result.Delivery})
	if err != nil {
		return ChangeResult{}, err
	}
	if err := agentauth.SaveReceipt(ctx, tx, authorization.Principal, tool, invocationID, requestHash,
		agentauth.Receipt{ResourceID: taskID, Body: body}); err != nil {
		return ChangeResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ChangeResult{}, err
	}
	return result, nil
}

// authorizeRoomMeta admits only a Room Context: a Task's AlterEgo cannot
// manage Tasks, and a Meta manages only what its own Room delegated.
func (s *Service) authorizeRoomMeta(
	ctx context.Context,
	tx pgx.Tx,
	token, tool string,
) (agentauth.Authorization, error) {
	authorization, err := s.contexts.AuthorizeInTx(ctx, tx, token, tool)
	if err != nil {
		return agentauth.Authorization{}, err
	}
	if isForbiddenRoomMetaAuthorization(authorization) {
		return agentauth.Authorization{}, ErrForbidden
	}
	return authorization, nil
}

func isForbiddenRoomMetaAuthorization(auth agentauth.Authorization) bool {
	return auth.Target.Kind != "room" ||
		auth.RoomID == "" ||
		auth.ParticipantTaskID != "" ||
		auth.ExternalAttribution.ExternalNonOwner
}

func coordinatedTask(
	ctx context.Context,
	queries *store.Queries,
	authorization agentauth.Authorization,
	taskID string,
) (store.GetDelegatedTaskForCoordinatorRow, error) {
	task, err := queries.GetDelegatedTaskForCoordinator(ctx, store.GetDelegatedTaskForCoordinatorParams{
		AgentActorID: authorization.AgentActorID, OriginRoomID: authorization.RoomID,
		TaskID: taskID, TenantID: authorization.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.GetDelegatedTaskForCoordinatorRow{}, ErrNotFound
	}
	return task, err
}

// checkRunningCap enforces the effective running-Task cap for an executing
// Agent. Callers must already hold the per-Agent "task-delegation|<agentActorID>"
// advisory transaction lock acquired before row locks.
func checkRunningCap(ctx context.Context, queries *store.Queries, tenantID, assigneeActorID string, maxRunningTasks int64) error {
	running, err := queries.CountRunningDelegatedTasksForAgent(ctx, store.CountRunningDelegatedTasksForAgentParams{
		TenantID: tenantID, AgentActorID: assigneeActorID,
	})
	if err != nil {
		return err
	}
	if running >= effectiveMaxRunningTasks(maxRunningTasks) {
		return ErrLimitReached
	}
	return nil
}

func mapTaskExecutionError(err error) error {
	switch {
	case errors.Is(err, taskexecution.ErrNotFound):
		return ErrNotFound
	case errors.Is(err, taskexecution.ErrInvalid):
		return ErrInvalid
	case errors.Is(err, taskexecution.ErrConflict):
		return ErrConflict
	}
	return err
}

func hashParts(parts ...string) ([]byte, error) {
	encoded, err := json.Marshal(parts)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	return digest[:], nil
}

func boolText(value bool) string {
	if value {
		return "true"
	}
	return "false"
}

func optionalTextPtr(value pgtype.Text) *string {
	if !value.Valid {
		return nil
	}
	v := value.String
	return &v
}

func optionalTimePtr(value pgtype.Timestamptz) *time.Time {
	if !value.Valid {
		return nil
	}
	t := value.Time
	return &t
}

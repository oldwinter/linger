package workitem

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

const maxForceCloseReasonRunes = 500

// BlockingChildItem identifies one unresolved child Work Item blocking a parent close.
type BlockingChildItem struct {
	ID     string
	Number int64
	Title  string
	State  string
}

// OpenWorkError is returned when the transactional Close Guard refuses to
// resolve a Work Item that still has pending decisions, unresolved child items,
// or an active delegated Task execution.
type OpenWorkError struct {
	WorkItemID               string
	BlockingDecisionIDs      []string
	BlockingChildren         []BlockingChildItem
	HiddenBlockingChildCount int
	ActiveTaskStatus         string
}

// Error summarizes all open blockers preventing this Work Item from closing.
func (e *OpenWorkError) Error() string {
	parts := make([]string, 0, 3)
	if len(e.BlockingDecisionIDs) > 0 {
		parts = append(parts, fmt.Sprintf("%d open decision(s)", len(e.BlockingDecisionIDs)))
	}
	if totalChildren := len(e.BlockingChildren) + e.HiddenBlockingChildCount; totalChildren > 0 {
		parts = append(parts, fmt.Sprintf("%d unresolved child item(s)", totalChildren))
	}
	if e.ActiveTaskStatus != "" {
		parts = append(parts, fmt.Sprintf("active task execution (%s)", e.ActiveTaskStatus))
	}
	if len(parts) == 0 {
		return "work item has open work blocking close"
	}
	return "work item has open work blocking close: " + strings.Join(parts, ", ")
}

// Is allows callers checking errors.Is(err, workitem.ErrConflict) to match close-guard rejections.
func (e *OpenWorkError) Is(target error) bool {
	return target == ErrConflict
}

// HasBlockers reports whether any open work blocker was found.
func (e *OpenWorkError) HasBlockers() bool {
	return e != nil && (len(e.BlockingDecisionIDs) > 0 || len(e.BlockingChildren) > 0 || e.HiddenBlockingChildCount > 0 || e.ActiveTaskStatus != "")
}

// BlockingChildIDs returns the IDs of all caller-visible unresolved child Work Items.
func (e *OpenWorkError) BlockingChildIDs() []string {
	if e == nil || len(e.BlockingChildren) == 0 {
		return nil
	}
	ids := make([]string, 0, len(e.BlockingChildren))
	for _, child := range e.BlockingChildren {
		ids = append(ids, child.ID)
	}
	return ids
}

func visibleCloseGuardChildIDs(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	childIDs []string,
	caller store.Actor,
) (map[string]struct{}, error) {
	visible := make(map[string]struct{}, len(childIDs))
	if len(childIDs) == 0 {
		return visible, nil
	}
	switch caller.Kind {
	case "agent":
		rows, err := queries.ListVisibleWorkItemSummariesByIDsForAgent(ctx, store.ListVisibleWorkItemSummariesByIDsForAgentParams{
			TenantID:     tenantID,
			WorkItemIds:  childIDs,
			AgentActorID: caller.ID,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			visible[row.ID] = struct{}{}
		}
	case "human":
		rows, err := queries.ListVisibleWorkItemSummariesByIDsForHuman(ctx, store.ListVisibleWorkItemSummariesByIDsForHumanParams{
			TenantID:     tenantID,
			WorkItemIds:  childIDs,
			HumanActorID: caller.ID,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			visible[row.ID] = struct{}{}
		}
	}
	return visible, nil
}

func checkCloseGuardInTx(
	ctx context.Context,
	queries *store.Queries,
	item store.WorkItem,
	caller store.Actor,
) (*OpenWorkError, error) {
	decisions, err := queries.ListOpenBlockingDecisionsForWorkItem(ctx, store.ListOpenBlockingDecisionsForWorkItemParams{
		TenantID:   item.TenantID,
		WorkItemID: item.ID,
	})
	if err != nil {
		return nil, err
	}
	children, err := queries.ListUnresolvedChildWorkItems(ctx, store.ListUnresolvedChildWorkItemsParams{
		TenantID:         item.TenantID,
		ParentWorkItemID: item.ID,
	})
	if err != nil {
		return nil, err
	}
	blocker := &OpenWorkError{WorkItemID: item.ID}
	for _, decision := range decisions {
		blocker.BlockingDecisionIDs = append(blocker.BlockingDecisionIDs, decision.ID)
	}
	if len(children) > 0 {
		childIDs := make([]string, 0, len(children))
		for _, child := range children {
			childIDs = append(childIDs, child.ID)
		}
		visibleIDs, err := visibleCloseGuardChildIDs(ctx, queries, item.TenantID, childIDs, caller)
		if err != nil {
			return nil, err
		}
		for _, child := range children {
			if _, ok := visibleIDs[child.ID]; ok {
				blocker.BlockingChildren = append(blocker.BlockingChildren, BlockingChildItem{
					ID:     child.ID,
					Number: child.Number,
					Title:  child.Title,
					State:  child.State,
				})
			} else {
				blocker.HiddenBlockingChildCount++
			}
		}
	}
	if item.TaskExecutionStatus.Valid {
		switch item.TaskExecutionStatus.String {
		case "running", "waiting_for_approval":
			blocker.ActiveTaskStatus = item.TaskExecutionStatus.String
		}
	}
	if !blocker.HasBlockers() {
		return nil, nil
	}
	return blocker, nil
}

func recordForceCloseAuditInTx(
	ctx context.Context,
	queries *store.Queries,
	record store.WorkItem,
	actor store.Actor,
	fromState, forceReason string,
	blockers *OpenWorkError,
) error {
	details := map[string]any{
		"force":        true,
		"force_reason": forceReason,
	}
	if blockers != nil {
		if len(blockers.BlockingDecisionIDs) > 0 {
			details["blocking_decision_ids"] = blockers.BlockingDecisionIDs
		}
		if childIDs := blockers.BlockingChildIDs(); len(childIDs) > 0 {
			details["blocking_child_work_item_ids"] = childIDs
		}
		if blockers.ActiveTaskStatus != "" {
			details["active_task_status"] = blockers.ActiveTaskStatus
		}
	}
	detailsJSON, err := json.Marshal(details)
	if err != nil {
		return err
	}
	if err := createActivityWithDetails(ctx, queries, record.ID, record.TenantID, "state_transitioned", actor.ID, fromState, "resolved", detailsJSON); err != nil {
		return err
	}
	body := "Force-closed: " + forceReason
	segmentsJSON, err := json.Marshal([]CommentSegment{{Type: "text", Content: body}})
	if err != nil {
		return err
	}
	_, err = queries.CreateWorkItemComment(ctx, store.CreateWorkItemCommentParams{
		ID:            idgen.New("wicmt"),
		WorkItemID:    record.ID,
		TenantID:      record.TenantID,
		AuthorActorID: actor.ID,
		Body:          body,
		Segments:      segmentsJSON,
	})
	return err
}

func recordTransitionActivityInTx(
	ctx context.Context,
	queries *store.Queries,
	record store.WorkItem,
	actor store.Actor,
	fromState string,
	input TransitionInput,
	blockers *OpenWorkError,
) error {
	if input.State == "resolved" && input.Force {
		return recordForceCloseAuditInTx(ctx, queries, record, actor, fromState, input.ForceReason, blockers)
	}
	return createActivity(ctx, queries, record.ID, record.TenantID, "state_transitioned", actor.ID, fromState, input.State, "")
}

func createActivityWithDetails(
	ctx context.Context,
	queries *store.Queries,
	workItemID, tenantID, kind, actorID, fromState, toState string,
	detailsJSON []byte,
) error {
	_, err := queries.CreateWorkItemActivityWithDetails(ctx, store.CreateWorkItemActivityWithDetailsParams{
		ID:         idgen.New("wiact"),
		WorkItemID: workItemID,
		TenantID:   tenantID,
		Kind:       kind,
		ActorID:    actorID,
		FromState:  optionalText(fromState),
		ToState:    optionalText(toState),
		Details:    detailsJSON,
	})
	return err
}

func isActiveManagedTask(item store.WorkItem) bool {
	return item.Kind == "task" && item.TaskExecutionGeneration.Valid
}

func enforceTransitionCloseGuardInTx(
	ctx context.Context,
	queries *store.Queries,
	item store.WorkItem,
	actor store.Actor,
	input TransitionInput,
	allowManagedHumanTransition bool,
) (*OpenWorkError, error) {
	if isActiveManagedTask(item) {
		if input.State == "resolved" && (item.State == "in_progress" || item.State == "waiting") {
			closeBlockers, err := checkCloseGuardInTx(ctx, queries, item, actor)
			if err != nil {
				return nil, err
			}
			if closeBlockers != nil && !input.Force {
				return nil, closeBlockers
			}
			if input.Force && closeBlockers != nil && closeBlockers.ActiveTaskStatus != "" {
				if _, stopErr := taskexecution.StopTask(ctx, queries, item.ID, actor.ID); stopErr != nil {
					return nil, stopErr
				}
			}
			return closeBlockers, nil
		}
		if allowManagedHumanTransition && managedTaskHumanTransitionAllowed(item, input.State) {
			return nil, nil
		}
		return nil, ErrConflict
	}
	if !transitionAllowed(item.State, input.State) {
		return nil, ErrConflict
	}
	if input.State != "resolved" {
		return nil, nil
	}
	closeBlockers, err := checkCloseGuardInTx(ctx, queries, item, actor)
	if err != nil {
		return nil, err
	}
	if closeBlockers != nil && !input.Force {
		return nil, closeBlockers
	}
	return closeBlockers, nil
}

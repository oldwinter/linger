package workitem

import (
	"context"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Require the dedicated human command even for forced closes. Only unsuccessful
// terminal outcomes (e.g. not planned) may bypass an enabled checklist.
func guardOrdinaryTransitionInTx(
	ctx context.Context,
	queries *store.Queries,
	item store.WorkItem,
	actorID string,
	input TransitionInput,
	allowManagedHumanTransition bool,
) (*OpenWorkError, error) {
	if input.State == "resolved" && (input.Resolution == nil || *input.Resolution == "completed") {
		enabled, err := queries.HasWorkItemAcceptance(ctx, store.HasWorkItemAcceptanceParams{WorkItemID: item.ID, TenantID: item.TenantID})
		if err != nil {
			return nil, err
		}
		if enabled {
			return nil, ErrAcceptanceRequired
		}
	}
	return enforceTransitionCloseGuardInTx(ctx, queries, item, actorID, input, allowManagedHumanTransition)
}

func (cmd humanItemCommand) acceptDelivery(ctx context.Context) error {
	archived, err := cmd.queries.WorkItemHasArchivedAssignedAgent(ctx, store.WorkItemHasArchivedAssignedAgentParams{
		WorkItemID: cmd.item.ID, TenantID: cmd.item.TenantID,
	})
	if err != nil {
		return err
	}
	if archived {
		return ErrConflict
	}
	completed := "completed"
	input := TransitionInput{ExpectedVersion: cmd.item.Version, State: "resolved", Resolution: &completed}
	blockers, err := enforceTransitionCloseGuardInTx(ctx, cmd.queries, cmd.item, cmd.actor.ID, input, true)
	if err != nil {
		return err
	}
	record, err := applyWorkItemTransitionInTx(ctx, cmd.tx, cmd.queries, cmd.item, cmd.actor, input, blockers, true)
	if err != nil {
		return err
	}
	_, err = itemCommandResult(ctx, cmd.queries, record, cmd.actor)
	return err
}

func (review *Acceptance) requestRework(ctx context.Context, cmd humanItemCommand, input AcceptanceChange) error {
	if !input.Confirmed || review.OpenRework || review.AgentID == "" || review.AgentID != input.AgentID {
		return ErrConflict
	}
	var missing []string
	var firstLabel string
	for _, row := range review.Rows {
		if row.Status == "missing" {
			if len(missing) == 0 {
				firstLabel = row.Label
			}
			missing = append(missing, fmt.Sprintf("- %s\n  %s", row.Label, row.Note))
		}
	}
	if len(missing) == 0 {
		return ErrConflict
	}
	// A normal assigned child, without a runtime, room grants or copied
	// evidence. Only the human-authored missing criteria go to the assignee.
	create, err := normalizeCreate(CreateInput{
		Kind: "task", ParentWorkItemID: cmd.item.ID, Priority: cmd.item.Priority,
		Title:            fmt.Sprintf("#%d · %s", cmd.item.Number, firstLabel),
		Description:      fmt.Sprintf("#%d\n\n%s", cmd.item.Number, strings.Join(missing, "\n\n")),
		AssigneeActorIDs: []string{review.AgentID},
	})
	if err != nil {
		return err
	}
	child, err := createHumanItemInTx(ctx, cmd.tx, cmd.actor.AccountID.String, cmd.item.TenantID, create)
	if err != nil {
		return err
	}
	for i, row := range review.Rows {
		if row.Status != "missing" {
			continue
		}
		row.ReworkID = child.ID
		review.record("rework", row)
		row.Status, row.EvidenceKey, row.Note = "pending", "", ""
		review.Rows[i] = row
	}
	return nil
}

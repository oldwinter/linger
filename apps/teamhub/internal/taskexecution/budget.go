package taskexecution

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func budgetOwner(ctx context.Context, q *store.Queries, accountID, taskID string) (string, error) {
	owner, err := q.TaskBudgetOwner(ctx, store.TaskBudgetOwnerParams{TaskID: taskID, AccountID: accountID})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	return owner, err
}

func budgetTree(ctx context.Context, q *store.Queries, b store.TaskBudget, taskID string) ([]string, error) {
	return q.ListTaskBudgetTree(ctx, store.ListTaskBudgetTreeParams{TenantID: b.TenantID, OwnerActorID: b.OwnerActorID, TaskID: taskID})
}

// BudgetForHuman returns a snapshot. Writes take the hierarchy lock before
// locking member Tasks in ID order, then the budget, as in worker dispatch.
// A nil change is a read and never creates a budget.
func (s *Service) BudgetForHuman(ctx context.Context, accountID, taskID string, change *httpapi.TaskBudgetChange) (httpapi.TaskBudget, error) {
	var empty httpapi.TaskBudget
	opts := pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
	if change != nil {
		if change.ExpectedRevision < 0 || !change.Unit.Valid() || change.Limit < 1 || change.Limit > 1_000_000_000_000 {
			return empty, ErrInvalid
		}
		opts = pgx.TxOptions{}
	}
	tx, err := s.pool.BeginTx(ctx, opts)
	if err != nil {
		return empty, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	item, err := authorizeTaskReadForHuman(ctx, q, accountID, taskID)
	if err != nil {
		return empty, err
	}
	if change != nil {
		if err := q.LockWorkItemHierarchy(ctx, item.TenantID); err != nil {
			return empty, err
		}
	}
	owner, err := budgetOwner(ctx, q, accountID, taskID)
	if err != nil {
		return empty, err
	}
	b, err := q.GetTaskBudget(ctx, taskID)
	var members []string
	var candidates []httpapi.TaskBudgetCandidate
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		b = store.TaskBudget{RootTaskID: taskID, TenantID: item.TenantID, OwnerActorID: owner, Unit: "tokens"}
		members, candidates, err = initialBudgetScope(ctx, q, b, change)
	case err != nil:
		return empty, err
	case b.OwnerActorID != owner:
		return empty, ErrNotFound
	default:
		members, err = q.ListTaskBudgetMembers(ctx, b.RootTaskID)
	}
	if err != nil {
		return empty, err
	}
	if !slices.Contains(members, taskID) {
		return empty, ErrNotFound
	}
	if change != nil {
		if taskID != b.RootTaskID {
			return empty, ErrForbidden
		}
		if _, err = q.LockTaskBudgetItems(ctx, store.LockTaskBudgetItemsParams{TenantID: item.TenantID, Ids: members}); err != nil {
			return empty, err
		}
	}
	for _, id := range members {
		current, err := budgetOwner(ctx, q, accountID, id)
		if err != nil {
			return empty, err
		}
		if current != owner {
			return empty, ErrNotFound
		}
		if change != nil {
			member, err := authorizeTaskReadForHuman(ctx, q, accountID, id)
			if err != nil {
				return empty, err
			}
			if !change.Ended && (member.ArchivedAt.Valid || agentcredential.ParseExternalTaintJSON(member.ExternalTaint).Tainted) {
				return empty, ErrForbidden
			}
		}
	}
	if change != nil {
		b, err = applyBudgetChange(ctx, q, b, members, *change)
		if err != nil {
			return empty, err
		}
	}
	view, err := budgetUsage(ctx, q, b, members)
	if err != nil {
		return empty, err
	}
	if len(candidates) > 0 && change == nil {
		view.Candidates = &candidates
	}
	if err = tx.Commit(ctx); err != nil {
		return empty, err
	}
	return view, nil
}

func initialBudgetScope(ctx context.Context, q *store.Queries, b store.TaskBudget, req *httpapi.TaskBudgetChange) ([]string, []httpapi.TaskBudgetCandidate, error) {
	members, err := budgetTree(ctx, q, b, b.RootTaskID)
	if err != nil {
		return nil, nil, err
	}
	if req != nil && req.IncludeTaskIds == nil {
		return members, nil, nil
	}
	rows, err := q.TaskBudgetCandidates(ctx, store.TaskBudgetCandidatesParams{TaskID: b.RootTaskID, OwnerActorID: b.OwnerActorID, Excluded: members})
	if err != nil {
		return nil, nil, err
	}
	eligible := make(map[string]bool, len(rows))
	candidates := make([]httpapi.TaskBudgetCandidate, 0, len(rows))
	for _, r := range rows {
		eligible[r.ID] = true
		candidates = append(candidates, httpapi.TaskBudgetCandidate{TaskId: r.ID, Number: r.Number, Title: r.Title})
	}
	if req == nil {
		return members, candidates, nil
	}
	for _, id := range *req.IncludeTaskIds {
		if !eligible[id] {
			return nil, nil, ErrConflict
		}
		delete(eligible, id)
		children, err := budgetTree(ctx, q, b, id)
		if err != nil {
			return nil, nil, err
		}
		members = append(members, children...)
	}
	slices.Sort(members)
	return slices.Compact(members), nil, nil
}

func applyBudgetChange(ctx context.Context, q *store.Queries, b store.TaskBudget, members []string, req httpapi.TaskBudgetChange) (store.TaskBudget, error) {
	if req.IncludeTaskIds != nil {
		if req.ExpectedRevision != 0 || len(*req.IncludeTaskIds) > 16 {
			return b, ErrInvalid
		}
		for _, id := range *req.IncludeTaskIds {
			if !slices.Contains(members, id) {
				return b, ErrConflict
			}
		}
	}
	// An absolute limit plus a revision makes a lost-response retry harmless.
	if b.Revision == req.ExpectedRevision+1 && b.Ceiling == req.Limit && b.Ended == req.Ended && b.Unit == string(req.Unit) {
		return b, nil
	}
	if req.ExpectedRevision != b.Revision || b.Ended {
		return b, ErrConflict
	}
	if b.Revision == 0 {
		if req.Ended {
			return b, ErrInvalid
		}
		created, err := q.CreateTaskBudget(ctx, store.CreateTaskBudgetParams{RootTaskID: b.RootTaskID, TenantID: b.TenantID, OwnerActorID: b.OwnerActorID, Unit: string(req.Unit), Ceiling: req.Limit})
		if err != nil {
			return b, err
		}
		return created, bindBudgetMembers(ctx, q, created, members)
	}
	if b.Unit != string(req.Unit) || (req.Ended && b.Ceiling != req.Limit) || (!req.Ended && req.Limit <= b.Ceiling) {
		return b, ErrInvalid
	}
	updated, err := q.ChangeTaskBudget(ctx, store.ChangeTaskBudgetParams{RootTaskID: b.RootTaskID, Revision: b.Revision, Ceiling: req.Limit, Ended: req.Ended})
	if err != nil {
		return b, err
	}
	if !updated.Ended {
		view, err := budgetUsage(ctx, q, updated, members)
		if err != nil {
			return b, err
		}
		if view.State == "exhausted" {
			return updated, nil
		}
	}
	for _, id := range members {
		if !updated.Ended {
			resume, err := q.ClearTaskBudgetPause(ctx, id)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return b, err
			}
			if !resume {
				continue
			}
		}
		snap, err := q.LockTaskExecutionSnapshot(ctx, id)
		if err != nil {
			return b, err
		}
		if updated.Ended {
			if isActiveDelegatedStatus(snap.TaskExecutionStatus.String) {
				if _, err = StopTask(ctx, q, id, b.OwnerActorID); err != nil {
					return b, err
				}
			}
		} else if snap.TaskExecutionStatus.String == "running" {
			if _, err = setDelegatedTaskStatus(ctx, q, snap, "running", "running", "", "budget_resumed", b.OwnerActorID, map[string]any{"budget_revision": updated.Revision}); err != nil {
				return b, err
			}
		}
	}
	return updated, nil
}

func bindBudgetMembers(ctx context.Context, q *store.Queries, b store.TaskBudget, ids []string) error {
	n, err := q.BindTaskBudgetMembers(ctx, store.BindTaskBudgetMembersParams{RootTaskID: b.RootTaskID, TenantID: b.TenantID, Ids: ids})
	if err != nil {
		return err
	}
	if int(n) != len(ids) {
		return ErrConflict
	}
	return nil
}

// InheritTaskBudget runs under the same hierarchy lock as budget creation.
// Membership is sticky. Reparenting cannot reset the meter.
func InheritTaskBudget(ctx context.Context, q *store.Queries, parentID, taskID string) error {
	b, err := q.GetTaskBudget(ctx, parentID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	ids, err := budgetTree(ctx, q, b, taskID)
	if err != nil || len(ids) == 0 {
		return err
	}
	if b.Ended {
		return ErrConflict
	}
	existing, err := q.ListTaskBudgetMembers(ctx, b.RootTaskID)
	if err != nil {
		return err
	}
	fresh := slices.DeleteFunc(ids, func(id string) bool { return slices.Contains(existing, id) })
	if len(fresh) == 0 {
		return nil
	}
	if _, err = q.LockTaskBudgetItems(ctx, store.LockTaskBudgetItemsParams{TenantID: b.TenantID, Ids: fresh}); err != nil {
		return err
	}
	return bindBudgetMembers(ctx, q, b, fresh)
}

// gateTaskDispatch runs with the member Work Item locked. The lock on the
// shared budget serializes sibling admissions with top-ups. Take a fresh
// READ COMMITTED snapshot of usage after acquiring it. A turn already marked
// dispatching is in flight, so recovery must keep its original effect ID.
func gateTaskDispatch(ctx context.Context, q *store.Queries, item store.WorkItem, effectID string) (bool, error) {
	b, err := q.LockTaskBudget(ctx, item.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if b.Ended {
		_, err = StopTask(ctx, q, item.ID, b.OwnerActorID)
		return true, err
	}
	members, err := q.ListTaskBudgetMembers(ctx, b.RootTaskID)
	if err != nil {
		return false, err
	}
	view, err := budgetUsage(ctx, q, b, members)
	if err != nil || view.State != "exhausted" {
		return false, err
	}
	snap, err := q.LockTaskExecutionSnapshot(ctx, item.ID)
	if err != nil {
		return false, err
	}
	// Keep the running Attempt, inputs and pending effect intact. Use a
	// scheduling fence instead of consuming a retry or fabricating new input.
	if _, err = setDelegatedTaskStatus(ctx, q, snap, "running", "running", "budget_exhausted", "budget_exhausted", b.OwnerActorID, map[string]any{
		"effect_id": effectID, "budget_revision": b.Revision, "used": view.Used, "unit": b.Unit,
	}); err != nil {
		return false, err
	}
	_, err = q.ParkTaskForBudget(ctx, store.ParkTaskForBudgetParams{TaskID: item.ID, Generation: snap.TaskExecutionGeneration.Int64})
	return true, err
}

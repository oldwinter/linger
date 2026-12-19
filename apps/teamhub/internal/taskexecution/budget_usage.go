package taskexecution

import (
	"context"
	"encoding/json"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Saturate above every supported ceiling, before summing provider counters.
// This also keeps the public counters safe for JavaScript integers.
func budgetSum(x, y int64) int64 {
	const maximum = 1<<53 - 1
	if y < 0 || y > maximum-x {
		return maximum
	}
	return x + y
}

func budgetUsage(ctx context.Context, q *store.Queries, b store.TaskBudget, members []string) (httpapi.TaskBudget, error) {
	rows, err := q.ListTaskBudgetUsage(ctx, store.ListTaskBudgetUsageParams{TenantID: b.TenantID, Ids: members})
	if err != nil {
		return httpapi.TaskBudget{}, err
	}
	return summarizeBudget(b, rows)
}

func summarizeBudget(b store.TaskBudget, rows []store.ListTaskBudgetUsageRow) (httpapi.TaskBudget, error) {
	view := httpapi.TaskBudget{RootTaskId: b.RootTaskID, Revision: b.Revision, Unit: httpapi.TaskBudgetUnit(b.Unit), Limit: b.Ceiling, State: "active", Sources: []httpapi.TaskBudgetSource{}}
	var elapsed, tokens int64
	for _, r := range rows {
		if len(view.Sources) == 0 || view.Sources[len(view.Sources)-1].TaskId != r.ID {
			view.Sources = append(view.Sources, httpapi.TaskBudgetSource{TaskId: r.ID, Number: r.Number, Paused: r.Paused})
		}
		if r.RunID == "" {
			continue
		}
		src := &view.Sources[len(view.Sources)-1]
		elapsed = budgetSum(elapsed, r.ElapsedMs)
		src.ElapsedMs = budgetSum(src.ElapsedMs, r.ElapsedMs)
		var ops map[string][]agentruntimestate.RunUsage
		if err := json.Unmarshal(r.Usage, &ops); err != nil {
			return httpapi.TaskBudget{}, err
		}
		reported := false
		for _, models := range ops {
			for _, m := range models {
				// Reasoning is included in output. Last is a subset of the operation.
				measured := budgetSum(budgetSum(m.Input, m.Output), budgetSum(m.CacheRead, m.CacheWrite))
				src.Tokens = budgetSum(src.Tokens, measured)
				tokens = budgetSum(tokens, measured)
				reported = true
			}
		}
		if r.RunStatus == "queued" || r.RunStatus == "running" {
			src.InFlight++
			var est agentruntimestate.EstimatedContextBreakdown
			if json.Unmarshal(r.Estimate, &est) == nil && est.Estimated {
				src.EstimatedTokens = budgetSum(src.EstimatedTokens, est.TotalEstimatedTokens)
			}
		} else if !reported {
			src.Unmetered++
		}
	}
	view.Used = tokens
	if b.Unit == "seconds" {
		view.Used = elapsed / 1000
	}
	view.Remaining = max(0, b.Ceiling-view.Used)
	switch {
	case b.Ended:
		view.State = "ended"
	case b.Revision == 0:
		view.State = "unlimited"
	case view.Remaining == 0:
		view.State = "exhausted"
	case view.Used*5 >= view.Limit*4:
		view.State = "near_limit"
	}
	return view, nil
}

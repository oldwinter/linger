package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) backtestRoutine(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	var request httpapi.RoutineBacktestRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20), &request, "request body must contain one JSON object") != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid backtest request")
		return
	}
	draft, err := reminderCadence(request.Draft)
	if a.writeReminderError(c, "parse Automation draft", err) {
		return
	}
	result, err := a.reminders.BacktestForHuman(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("routineId"), reminder.BacktestInput{
		Revision: request.ExpectedRevision, Start: request.Start, End: request.End, Draft: draft, WaitInstruction: request.WaitInstruction,
	}, proactive.ReadBacktestHistory)
	if a.writeReminderError(c, "backtest Automation", err) {
		return
	}
	decision := func(d reminder.BacktestDecision) httpapi.RoutineBacktestDecision {
		return httpapi.RoutineBacktestDecision{Reason: httpapi.RoutineBacktestDecisionReason(d.Reason), Rule: d.Rule}
	}
	items := make([]httpapi.RoutineBacktestItem, 0, len(result.Items))
	for _, item := range result.Items {
		items = append(items, httpapi.RoutineBacktestItem{
			At: item.At, Source: item.Source, Event: item.Event,
			Saved: decision(item.Saved), Draft: decision(item.Draft), DuplicateOf: item.DuplicateOf,
		})
	}
	c.JSON(http.StatusOK, httpapi.RoutineBacktest{
		Items: items, Truncated: result.Truncated, ScheduledRuns: result.ScheduledRuns,
		MissingSources: append([]string{}, result.MissingSources...),
	})
}

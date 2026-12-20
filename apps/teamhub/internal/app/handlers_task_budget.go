package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) taskBudget(c *gin.Context) {
	var change *httpapi.TaskBudgetChange
	if c.Request.Method == http.MethodPut {
		// Distinguish a new budget (revision zero) from an omitted revision.
		var body struct {
			httpapi.TaskBudgetChange
			Revision *int64 `json:"expected_revision"`
			End      *bool  `json:"ended"`
		}
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4<<10), &body, "one Task budget change required"); err != nil || body.Revision == nil || body.End == nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid Task budget change")
			return
		}
		change = &body.TaskBudgetChange
		change.ExpectedRevision = *body.Revision
		change.Ended = *body.End
	}
	view, err := a.taskExecutions.BudgetForHuman(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("taskId"), change)
	if a.writeTaskExecutionError(c, "access Task budget", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

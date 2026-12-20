package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

func (a *App) getWorkItemAcceptance(c *gin.Context) {
	review, err := a.workItems.AcceptanceForHuman(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("workItemId"))
	if a.writeWorkItemError(c, "get Work Item acceptance", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, review)
}

func (a *App) changeWorkItemAcceptance(c *gin.Context) {
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var input workitem.AcceptanceChange
	if decodeJSON(c, &input) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Work Item acceptance input is invalid")
		return
	}
	result, err := a.workItems.ChangeAcceptanceForHuman(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("workItemId"), key, input)
	if a.writeWorkItemError(c, "change Work Item acceptance", err) {
		return
	}
	writeWorkItemNoContent(c, result.Replay)
}

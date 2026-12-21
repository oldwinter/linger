package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

func (a *App) executeInternalIMChannelRunCommand(c *gin.Context) {
	var request teamhubinternal.InternalIMChannelRunCommandRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "IM channel command is invalid")
		return
	}
	gateway, _ := a.agentManagement.(roomagent.RunManagement)
	runs, err := a.imChannels.ExecuteRunCommand(c.Request.Context(), c.Param("bindingId"), request, gateway)
	if a.writeIMChannelError(c, "execute IM channel run command", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubinternal.InternalIMChannelRunCommandResponse{Runs: runs})
}

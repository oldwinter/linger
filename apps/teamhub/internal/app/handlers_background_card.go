package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getAgentBackgroundCard(c *gin.Context) {
	tenantID := c.Param("tenantId")
	caller, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	card, err := a.agents.GetAgentBackgroundCard(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, caller, c.Param("agentId"))
	if !a.writeHelperError(c, "read Agent background card", err) {
		c.JSON(http.StatusOK, card)
	}
}

func (a *App) putAgentBackgroundCard(c *gin.Context) {
	tenantID := c.Param("tenantId")
	caller, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var request httpapi.AgentBackgroundCardUpdate
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "background card input is invalid")
		return
	}
	card, err := a.agents.PutAgentBackgroundCard(c.Request.Context(), tenantID, caller, c.Param("agentId"), request)
	if errors.Is(err, agentregistry.ErrAgentConfigurationConflict) {
		a.writeError(c, http.StatusConflict, "AGENT_CONFIGURATION_CONFLICT", "The background card has changed")
		return
	}
	if !a.writeHelperError(c, "save Agent background card", err) {
		c.JSON(http.StatusOK, card)
	}
}

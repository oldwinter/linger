package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/runcommunication"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func (a *App) communicateAgentRun(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	grants := c.Request.Header.Values("X-TeamHub-Run-Grant")
	if len(grants) != 1 || !agentcredential.ValidCommunicationGrant(c.Request.Context(), token, grants[0], a.permissionReviewEnabled()) {
		a.writeAgentAuthError(c, "Run communication", agentauth.ErrForbidden)
		return
	}
	var req runcommunication.Request
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if a.runCommunication == nil {
		a.writeAgentAuthError(c, "Run communication", agentauth.ErrForbidden)
		return
	}
	confirmed, err := a.runCommunication.Execute(c.Request.Context(), token, req)
	switch {
	case err == nil:
		state := "unknown"
		if confirmed {
			state = "confirmed"
		}
		c.JSON(http.StatusOK, gin.H{"state": state})
	case errors.Is(err, agentsendmessage.ErrIdempotencyConflict), errors.Is(err, typedcard.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeIdempotencyConflict, "The Run already used this action with different content")
	case errors.Is(err, agentsendmessage.ErrInvalid), errors.Is(err, typedcard.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Invalid Run action")
	case errors.Is(err, agentsendmessage.ErrForbidden), errors.Is(err, typedcard.ErrForbidden), errors.Is(err, typedcard.ErrAssigneeNotMember),
		errors.Is(err, pgx.ErrNoRows), errors.Is(err, messagecreation.ErrInvalidReference), errors.Is(err, agentsendmessage.ErrReplySourceUnavailable):
		a.writeAgentAuthError(c, "Run communication", agentauth.ErrForbidden)
	default:
		a.writeAgentAuthError(c, "Run communication", err)
	}
}

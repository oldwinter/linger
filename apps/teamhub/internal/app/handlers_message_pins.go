package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

func (a *App) putMessagePin(c *gin.Context) {
	roomID, messageID := c.Param("roomId"), c.Param("messageId")
	if !isValidAgentIdentifier(roomID) || !isValidAgentIdentifier(messageID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "room_id and message_id must be valid identifiers")
		return
	}
	err := a.collaboration.PutMessagePin(c.Request.Context(), currentPrincipal(c).Session.AccountID,
		roomID, messageID)
	if a.notFoundOrError(c, "pin Message", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) deleteMessagePin(c *gin.Context) {
	roomID, messageID := c.Param("roomId"), c.Param("messageId")
	if !isValidAgentIdentifier(roomID) || !isValidAgentIdentifier(messageID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "room_id and message_id must be valid identifiers")
		return
	}
	err := a.collaboration.DeleteMessagePin(c.Request.Context(), currentPrincipal(c).Session.AccountID,
		roomID, messageID)
	if a.notFoundOrError(c, "unpin Message", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) listMessagePins(c *gin.Context) {
	roomID := c.Param("roomId")
	if !isValidAgentIdentifier(roomID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "room_id must be a valid identifier")
		return
	}
	pins, err := a.collaboration.ListMessagePins(c.Request.Context(), currentPrincipal(c).Session.AccountID,
		roomID)
	if a.notFoundOrError(c, "list Message Pins", err) {
		return
	}
	c.JSON(http.StatusOK, pins)
}

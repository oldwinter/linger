package app

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type agentMessagePinsService interface {
	GetRoom(ctx context.Context, accountID, roomID string) (httpapi.Room, error)
	ListMessagePins(ctx context.Context, accountID, roomID string) (httpapi.MessagePinList, error)
	PutMessagePin(ctx context.Context, accountID, roomID, messageID string) error
	DeleteMessagePin(ctx context.Context, accountID, roomID, messageID string) error
}

func (a *App) messagePinsService() agentMessagePinsService {
	if a.agentMessagePins != nil {
		return a.agentMessagePins
	}
	if a.collaboration != nil {
		return a.collaboration
	}
	return nil
}

func (a *App) listAgentMessagePins(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "message_pins_list", "Message pins")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMessagePinsListRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	svc := a.messagePinsService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Message pins service is unavailable")
		return
	}
	if _, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, roomID); a.writeAgentMessagePinError(c, "verify message pins room tenant", err) {
		return
	}
	pins, err := svc.ListMessagePins(c.Request.Context(), auth.SponsorAccountID, roomID)
	if a.writeAgentMessagePinError(c, "list agent message pins", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentMessagePinsList(roomID, pins))
}

func (a *App) pinAgentMessage(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "message_pin_add", "Message pin")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMessagePinMutationRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	messageID := strings.TrimSpace(req.MessageId)
	if messageID == "" || len(messageID) > 128 || strings.ContainsAny(messageID, " \t\r\n") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "message_id is required")
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	svc := a.messagePinsService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Message pins service is unavailable")
		return
	}
	if _, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, roomID); a.writeAgentMessagePinError(c, "verify message pin room tenant", err) {
		return
	}
	if err := svc.PutMessagePin(c.Request.Context(), auth.SponsorAccountID, roomID, messageID); a.writeAgentMessagePinError(c, "pin agent message", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentMessagePinMutationResponse{
		RoomId:    roomID,
		MessageId: messageID,
		Pinned:    true,
	})
}

func (a *App) unpinAgentMessage(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "message_pin_remove", "Message unpin")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentMessagePinMutationRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	messageID := strings.TrimSpace(req.MessageId)
	if messageID == "" || len(messageID) > 128 || strings.ContainsAny(messageID, " \t\r\n") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "message_id is required")
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	svc := a.messagePinsService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Message pins service is unavailable")
		return
	}
	if _, err := verifyAgentRoomInTenant(c.Request.Context(), svc, auth.SponsorAccountID, auth.TenantID, roomID); a.writeAgentMessagePinError(c, "verify message unpin room tenant", err) {
		return
	}
	if err := svc.DeleteMessagePin(c.Request.Context(), auth.SponsorAccountID, roomID, messageID); a.writeAgentMessagePinError(c, "unpin agent message", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentMessagePinMutationResponse{
		RoomId:    roomID,
		MessageId: messageID,
		Pinned:    false,
	})
}

func (a *App) writeAgentMessagePinError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, pgx.ErrNoRows) {
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room or message was not found")
		return true
	}
	if a.logger != nil {
		a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
	}
	a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Message pin operation could not complete")
	return true
}

func projectAgentMessagePinsList(roomID string, list httpapi.MessagePinList) teamhubagentapi.AgentMessagePinsListResponse {
	items := make([]teamhubagentapi.AgentMessagePinItem, 0, len(list.Items))
	for _, pin := range list.Items {
		var seq int64
		if pin.Message.RoomSeq != nil {
			seq = *pin.Message.RoomSeq
		}
		var messageKind *string
		if string(pin.Message.MessageKind) != "" {
			val := string(pin.Message.MessageKind)
			messageKind = &val
		}
		items = append(items, teamhubagentapi.AgentMessagePinItem{
			MessageId:        pin.Message.Id,
			RoomId:           pin.Message.RoomId,
			RoomSeq:          seq,
			Body:             pin.Message.RawMessage,
			MessageKind:      messageKind,
			ReplyToMessageId: pin.Message.ReplyToMessageId,
			Author: teamhubagentapi.AgentMessagePinAuthor{
				Id:          pin.Message.Author.Id,
				Kind:        string(pin.Message.Author.Kind),
				DisplayName: pin.Message.Author.DisplayName,
			},
			PinnedByActorId: pin.PinnedByActorId,
			PinnedAt:        pin.PinnedAt,
			CreatedAt:       pin.Message.CreatedAt,
		})
	}
	return teamhubagentapi.AgentMessagePinsListResponse{
		RoomId: roomID,
		Items:  items,
	}
}

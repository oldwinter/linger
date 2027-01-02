package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func decodeOptionalJSON(c *gin.Context, target any) error {
	if c.Request.Body == nil || c.Request.ContentLength == 0 {
		return nil
	}
	err := decodeJSON(c, target)
	if errors.Is(err, io.EOF) {
		return nil
	}
	return err
}

func (a *App) listTenantSideChats(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	params := contractParams[httpapi.ListTenantSideChatsParams](c)
	includeArchived := params.IncludeArchived != nil && *params.IncludeArchived
	ephemeralFilter := ""
	if params.Ephemeral != nil {
		ephemeralFilter = string(*params.Ephemeral)
	}
	result, err := a.collaboration.ListTenantSideChats(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
		includeArchived,
		ephemeralFilter,
	)
	switch {
	case errors.Is(err, collaboration.ErrSideChatInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat filter is invalid")
	case err != nil:
		a.notFoundOrError(c, "list tenant Side Chats", err)
	default:
		c.JSON(http.StatusOK, result)
	}
}

func (a *App) listRoomSideChats(c *gin.Context) {
	params := contractParams[httpapi.ListRoomSideChatsParams](c)
	includeArchived := params.IncludeArchived != nil && *params.IncludeArchived
	ephemeralFilter := ""
	if params.Ephemeral != nil {
		ephemeralFilter = string(*params.Ephemeral)
	}
	kindFilter := ""
	if params.Kind != nil {
		kindFilter = string(*params.Kind)
	}
	result, err := a.collaboration.ListSideChats(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("roomId"),
		includeArchived,
		ephemeralFilter,
		kindFilter,
	)
	switch {
	case errors.Is(err, collaboration.ErrSideChatInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat filter is invalid")
	case errors.Is(err, collaboration.ErrSideChatParentNotDirect):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for top-level Direct or Group Rooms")
	case err != nil:
		a.notFoundOrError(c, "list Side Chats", err)
	default:
		c.JSON(http.StatusOK, result)
	}
}

func (a *App) createRoomSideChat(c *gin.Context) {
	var request httpapi.SideChatCreateRequest
	if err := decodeOptionalJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat creation request is invalid")
		return
	}
	result, err := a.collaboration.CreateSideChat(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("roomId"),
		request,
	)
	switch {
	case errors.Is(err, collaboration.ErrSideChatInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat creation request is invalid")
	case errors.Is(err, collaboration.ErrSideChatParentNotDirect):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for top-level Direct or Group Rooms")
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive):
		a.writeError(c, http.StatusConflict, "DIRECT_ROOM_PEER_INACTIVE", "The target Agent is unavailable")
	case errors.Is(err, collaboration.ErrSideChatTargetAgentUnavailable):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_TARGET_AGENT_UNAVAILABLE", "No active Agent is available for a /btw Side Cabin in this Room")
	case errors.Is(err, collaboration.ErrSideChatTargetAgentNotFound):
		a.writeError(c, http.StatusNotFound, "AGENT_NOT_FOUND", "Target Agent was not found")
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusConflict, "ROOM_PARTICIPATION_LEFT", "Rejoin this Room before opening a Side Chat")
	case errors.Is(err, collaboration.ErrRoomArchived):
		a.writeError(c, http.StatusConflict, "ROOM_ARCHIVED", "Restore this Room before opening a Side Chat")
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "This branch request ID was already used with different input")
	case errors.Is(err, collaboration.ErrSideChatForkMessageNotFound):
		a.writeError(c, http.StatusNotFound, "MESSAGE_NOT_FOUND", "Forked source Message was not found")
	case errors.Is(err, collaboration.ErrSideChatWorkItemNotFound):
		a.writeError(c, http.StatusNotFound, "WORK_ITEM_NOT_FOUND", "Bound Work Item was not found")
	case errors.Is(err, collaboration.ErrSideChatWorkItemAlreadyBound):
		a.writeError(c, http.StatusConflict, "WORK_ITEM_ALREADY_BOUND", "Work Item is already bound to a dedicated Room")
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Room was not found")
	case err != nil:
		a.notFoundOrError(c, "create Side Chat", err)
	default:
		c.JSON(http.StatusCreated, result)
	}
}

func (a *App) updateRoomSideChat(c *gin.Context) {
	var request httpapi.SideChatUpdateRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat update request is invalid")
		return
	}
	result, err := a.collaboration.UpdateSideChat(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("roomId"),
		c.Param("sideChatId"),
		request,
	)
	switch {
	case errors.Is(err, collaboration.ErrSideChatInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat update request is invalid")
	case errors.Is(err, collaboration.ErrSideChatNotIdle):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_NOT_IDLE", "This Side Chat is no longer idle")
	case errors.Is(err, collaboration.ErrSideChatParentNotDirect):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for top-level Direct or Group Rooms")
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusForbidden, "ROOM_LEFT", "Rejoin this Room before updating a Side Chat.")
	case errors.Is(err, collaboration.ErrRoomArchived):
		a.writeError(c, http.StatusConflict, "ROOM_ARCHIVED", "Restore the parent Room before restoring this Side Chat")
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "SIDE_CHAT_NOT_FOUND", "Side Chat was not found")
	case err != nil:
		a.notFoundOrError(c, "update Side Chat", err)
	default:
		c.JSON(http.StatusOK, result)
	}
}

func (a *App) deleteRoomSideChat(c *gin.Context) {
	err := a.collaboration.DeleteSideChat(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("roomId"),
		c.Param("sideChatId"),
	)
	switch {
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusForbidden, "ROOM_LEFT", "Rejoin this Room before deleting a Side Chat.")
	case errors.Is(err, collaboration.ErrDirectRoomImmutable):
		a.writeError(c, http.StatusConflict, "DIRECT_ROOM_IMMUTABLE", "Standard Side Chats can be archived rather than deleted")
	case errors.Is(err, collaboration.ErrPendingCardDecision):
		a.writeError(c, http.StatusConflict, "PENDING_CARD_DECISION", "Resolve pending decisions before deleting this Side Cabin")
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "SIDE_CHAT_NOT_FOUND", "Side Chat was not found")
	case err != nil:
		a.notFoundOrError(c, "delete Side Chat", err)
	default:
		c.Status(http.StatusNoContent)
	}
}

func (a *App) recapRoomSideChat(c *gin.Context) {
	var request httpapi.SideChatRecapRequest
	if err := decodeOptionalJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat recap request is invalid")
		return
	}
	result, err := a.collaboration.RecapSideChat(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("roomId"),
		c.Param("sideChatId"),
		request,
	)
	switch {
	case errors.Is(err, collaboration.ErrSideChatInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat recap request is invalid")
	case errors.Is(err, collaboration.ErrSideChatParentNotDirect):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for top-level Direct or Group Rooms")
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive):
		a.writeError(c, http.StatusConflict, "DIRECT_ROOM_PEER_INACTIVE", "The Direct Room Agent is unavailable")
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusConflict, "ROOM_PARTICIPATION_LEFT", "Rejoin this Room before posting a recap")
	case errors.Is(err, collaboration.ErrRoomArchived):
		a.writeError(c, http.StatusConflict, "ROOM_ARCHIVED", "Restore this Room before posting a recap")
	case errors.Is(err, collaboration.ErrSideChatEmpty):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_EMPTY", "Side Chat has no messages to summarize")
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "SIDE_CHAT_NOT_FOUND", "Side Chat was not found")
	case err != nil:
		a.notFoundOrError(c, "recap Side Chat", err)
	default:
		c.JSON(http.StatusCreated, result)
	}
}

func (a *App) compareRoomSideChat(c *gin.Context) {
	result, err := a.collaboration.CompareSideChat(c.Request.Context(), currentPrincipal(c).Session.AccountID,
		c.Param("roomId"), c.Param("sideChatId"))
	if err != nil {
		a.notFoundOrError(c, "compare Side Chat", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

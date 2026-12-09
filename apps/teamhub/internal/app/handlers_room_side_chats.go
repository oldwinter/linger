package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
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
	result, err := a.collaboration.ListSideChats(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("roomId"),
		includeArchived,
		ephemeralFilter,
	)
	switch {
	case errors.Is(err, collaboration.ErrSideChatInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Side Chat filter is invalid")
	case errors.Is(err, collaboration.ErrSideChatParentNotDirect):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for 1:1 Direct Rooms")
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
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for 1:1 Direct Rooms")
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive):
		a.writeError(c, http.StatusConflict, "DIRECT_ROOM_PEER_INACTIVE", "The Direct Room Agent is unavailable")
	case errors.Is(err, collaboration.ErrSideChatForkMessageNotFound):
		a.writeError(c, http.StatusNotFound, "MESSAGE_NOT_FOUND", "Forked source Message was not found")
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Direct Room was not found")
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
	case errors.Is(err, collaboration.ErrSideChatParentNotDirect):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for 1:1 Direct Rooms")
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "SIDE_CHAT_NOT_FOUND", "Side Chat was not found")
	case err != nil:
		a.notFoundOrError(c, "update Side Chat", err)
	default:
		c.JSON(http.StatusOK, result)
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
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_PARENT_NOT_DIRECT", "Side Chats are only available for 1:1 Direct Rooms")
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive):
		a.writeError(c, http.StatusConflict, "DIRECT_ROOM_PEER_INACTIVE", "The Direct Room Agent is unavailable")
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

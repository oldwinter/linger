package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
)

// updateRoomArchive archives or restores a Room for its owner. Repeating the
// current archive state keeps the existing archived_at timestamp.
func (a *App) updateRoomArchive(c *gin.Context) {
	roomID := c.Param("roomId")
	if !isValidAgentIdentifier(roomID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "room_id is invalid")
		return
	}
	// A pointer distinguishes an omitted `archived` field from false so an
	// empty body cannot silently restore an archived Room.
	var request struct {
		Archived           *bool           `json:"archived"`
		KeepChildSideChats json.RawMessage `json:"keep_child_side_chats"`
		PauseRoutineIDs    json.RawMessage `json:"pause_routine_ids"`
	}
	if decodeJSON(c, &request) != nil || request.Archived == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "archived must be a boolean")
		return
	}
	var keep bool
	if raw := request.KeepChildSideChats; raw != nil {
		if string(raw) == "null" || json.Unmarshal(raw, &keep) != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "keep_child_side_chats must be a boolean")
			return
		}
	}
	var pauseRoutineIDs []string
	if raw := request.PauseRoutineIDs; raw != nil {
		if string(raw) == "null" || json.Unmarshal(raw, &pauseRoutineIDs) != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "pause_routine_ids must be an array of routine IDs")
			return
		}
		normalized, normErr := collaboration.NormalizePauseRoutineIDs(pauseRoutineIDs)
		if normErr != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", normErr.Error())
			return
		}
		pauseRoutineIDs = normalized
	}
	if *request.Archived && len(pauseRoutineIDs) > 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", collaboration.ErrPauseRoutinesOnArchive.Error())
		return
	}
	room, err := a.collaboration.SetRoomArchiveWithOptions(
		c.Request.Context(), currentPrincipal(c).Session.AccountID, "", roomID,
		collaboration.SetRoomArchiveOptions{
			Archived:           *request.Archived,
			KeepChildSideChats: keep,
			PauseRoutineIDs:    pauseRoutineIDs,
		},
	)
	switch {
	case errors.Is(err, collaboration.ErrInvalidPauseRoutineIDs),
		errors.Is(err, collaboration.ErrPauseRoutinesOnArchive):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "room was not found")
	case errors.Is(err, collaboration.ErrRoomOwnerRequired):
		a.writeError(c, http.StatusForbidden, "ROOM_OWNER_REQUIRED", "only a Room owner can archive or restore the Room")
	case errors.Is(err, collaboration.ErrSideChatMembershipRequired):
		a.writeError(c, http.StatusConflict, "SIDE_CHAT_MEMBERSHIP_REQUIRED", "keeping Side Chats requires existing membership in each one")
	case errors.Is(err, collaboration.ErrRoomIsWorkRoom):
		a.writeError(c, http.StatusConflict, "ROOM_IS_MANAGED", "a Work Room cannot be archived independently from its Work Item")
	case errors.Is(err, collaboration.ErrDirectRoomImmutable):
		a.writeError(c, http.StatusConflict, "DIRECT_ROOM_IMMUTABLE", "Direct Room cannot be archived")
	case errors.Is(err, collaboration.ErrThreadImmutable):
		a.writeError(c, http.StatusConflict, "THREAD_ROOM_IMMUTABLE", "Thread room cannot be archived independently")
	case err != nil:
		a.internalError(c, "update Room archive", err)
	default:
		c.JSON(http.StatusOK, room)
	}
}

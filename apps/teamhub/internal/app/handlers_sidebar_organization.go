package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type putRoomSidebarOrganizationBody struct {
	Organization *httpapi.RoomSidebarOrganization `json:"organization"`
}

// getRoomSidebarOrganization returns the caller's sidebar room ordering and
// custom sections for one Tenant.
func (a *App) getRoomSidebarOrganization(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	state, err := a.collaboration.RoomSidebarOrganization(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
	)
	if err != nil {
		a.internalError(c, "read sidebar organization", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, state)
}

// putRoomSidebarOrganization validates, normalizes, and saves the caller's
// sidebar room ordering and custom sections for one Tenant.
func (a *App) putRoomSidebarOrganization(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	var body putRoomSidebarOrganizationBody
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, collaboration.MaxSidebarOrganizationBodyBytes),
		&body,
		"request body must contain one JSON object",
	); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Sidebar organization request exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Sidebar organization request must be a valid JSON object")
		return
	}
	if body.Organization == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Sidebar organization payload is required")
		return
	}
	state, err := a.collaboration.PutRoomSidebarOrganization(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		tenantID,
		*body.Organization,
	)
	if errors.Is(err, collaboration.ErrInvalidSidebarOrganization) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Sidebar organization settings are invalid")
		return
	}
	if err != nil {
		a.internalError(c, "save sidebar organization", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, state)
}

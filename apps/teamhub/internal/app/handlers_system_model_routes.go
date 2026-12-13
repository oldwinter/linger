package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) listSystemModelRoutes(c *gin.Context) {
	result, err := a.agents.ListSystemModelRoutes(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
	)
	if errors.Is(err, pgx.ErrNoRows) {
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Space was not found")
		return
	}
	if err != nil {
		a.internalError(c, "list system model routes", err)
		return
	}
	c.JSON(http.StatusOK, result)
}

func (a *App) putSystemModelRoute(c *gin.Context) {
	if !a.requireEnterpriseOrgAdmin(c, "system_model_route_write_denied", "only organization administrators can modify system model routes") {
		return
	}
	workloadKind := httpapi.SystemWorkloadKind(c.Param("workloadKind"))
	if !workloadKind.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "System workload kind is invalid")
		return
	}
	var request httpapi.UpdateSystemModelRouteRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "System model route request is invalid")
		return
	}
	result, err := a.agents.UpdateSystemModelRoute(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		workloadKind,
		request,
	)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Space was not found")
	case errors.Is(err, agentregistry.ErrInvalidSystemModelRoute):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "System model route configuration is invalid")
	case errors.Is(err, agentregistry.ErrSystemModelRouteComputerNotFound):
		a.writeError(c, http.StatusNotFound, "COMPUTER_NOT_FOUND", "Local Computer was not found")
	case err != nil:
		a.internalError(c, "update system model route", err)
	default:
		c.JSON(http.StatusOK, result)
	}
}

func (a *App) applySystemModelRoutePreset(c *gin.Context) {
	if !a.requireEnterpriseOrgAdmin(c, "system_model_route_preset_denied", "only organization administrators can apply system model route presets") {
		return
	}
	var request httpapi.ApplySystemModelRoutePresetRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "System model route preset request is invalid")
		return
	}
	result, err := a.agents.ApplySystemModelRoutePreset(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		request,
	)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Space was not found")
	case errors.Is(err, agentregistry.ErrInvalidSystemModelRoute):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "System model route preset configuration is invalid")
	case errors.Is(err, agentregistry.ErrSystemModelRouteComputerNotFound):
		a.writeError(c, http.StatusNotFound, "COMPUTER_NOT_FOUND", "Local Computer was not found")
	case err != nil:
		a.internalError(c, "apply system model route preset", err)
	default:
		c.JSON(http.StatusOK, result)
	}
}

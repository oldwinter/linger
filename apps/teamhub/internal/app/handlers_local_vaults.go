package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var publicLocalVaultIDPattern = regexp.MustCompile(`^lvlt_[A-Za-z0-9_-]{8,64}$`)

func mapLocalVaultErrorStatus(upstreamStatus int, code string) int {
	switch code {
	case "VAULT_NOT_FOUND", "VAULT_FILE_NOT_FOUND":
		return http.StatusNotFound
	case "VAULT_INVALID_PATH", "VAULT_SENSITIVE_PATH", "VAULT_INVALID_INPUT", "VAULT_AMBIGUOUS_REFERENCE":
		return http.StatusBadRequest
	case "VAULT_READ_ONLY", "VAULT_SYMLINK_ESCAPE", "VAULT_WRITE_OUTSIDE_INBOX":
		return http.StatusForbidden
	case "VAULT_DUPLICATE", "VAULT_FILE_ALREADY_EXISTS", "LOCAL_COMPUTER_OFFLINE":
		return http.StatusConflict
	case "LOCAL_VAULTS_UNAVAILABLE", "LOCAL_AI_CONTROL_UNSUPPORTED", "LOCAL_AI_CONTROL_SERVICE_UNAVAILABLE", "SERVICE_UNAVAILABLE":
		return http.StatusServiceUnavailable
	default:
		return mapLocalGatewayErrorStatus(upstreamStatus, code)
	}
}

func (a *App) writeLocalVaultComputerOffline(c *gin.Context) {
	a.writeError(
		c,
		http.StatusConflict,
		"LOCAL_COMPUTER_OFFLINE",
		"Local Computer is offline.",
	)
}

func (a *App) writeLocalVaultError(c *gin.Context, err error) {
	var upErr *localGatewayUpstreamError
	if errors.As(err, &upErr) {
		a.writeError(c, mapLocalVaultErrorStatus(upErr.Status, upErr.Code), upErr.Code, upErr.Message)
		return
	}
	a.internalError(c, "local vault control", err)
}

func (a *App) listLocalComputerLocalVaults(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, map[string]any{
			"computer_id":     computer.ComputerID,
			"viewer_is_owner": true,
			"online":          false,
			"items":           []any{},
		})
		return
	}
	result, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_vault_list", nil)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, map[string]any{
				"computer_id":     computer.ComputerID,
				"viewer_is_owner": true,
				"online":          true,
				"supported":       false,
				"items":           []any{},
			})
			return
		}
		a.writeLocalVaultError(c, err)
		return
	}
	items, ok := result["items"]
	if !ok || items == nil {
		items = []any{}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, map[string]any{
		"computer_id":     computer.ComputerID,
		"viewer_is_owner": true,
		"online":          true,
		"supported":       true,
		"items":           items,
	})
}

func (a *App) searchLocalComputerLocalVaults(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeLocalVaultComputerOffline(c)
		return
	}
	var req struct {
		httpapi.LocalVaultSearchRequest
		Mode string `json:"mode,omitempty"`
	}
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid local vault search request.")
		return
	}
	payload := map[string]any{
		"query": req.Query,
		"caller": map[string]string{
			"tenant_id":      tenantID,
			"owner_actor_id": computer.Owner.OwnerActorID,
		},
	}
	switch req.Mode {
	case "":
	case "all", "filename", "content":
		payload["mode"] = req.Mode
	default:
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid local vault search mode.")
		return
	}
	if req.Vault != nil && strings.TrimSpace(*req.Vault) != "" {
		payload["vault"] = strings.TrimSpace(*req.Vault)
	}
	if req.Tags != nil && len(*req.Tags) > 0 {
		payload["tags"] = *req.Tags
	}
	if req.PathPrefix != nil && strings.TrimSpace(*req.PathPrefix) != "" {
		payload["path_prefix"] = strings.TrimSpace(*req.PathPrefix)
	}
	if req.Limit != nil {
		payload["limit"] = *req.Limit
	}
	result, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_vault_search", payload)
	if err != nil {
		a.writeLocalVaultError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) reindexLocalComputerLocalVaults(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeLocalVaultComputerOffline(c)
		return
	}
	var req httpapi.LocalVaultReindexRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		raw, readErr := io.ReadAll(io.LimitReader(c.Request.Body, 16<<10))
		if readErr != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Could not read reindex request body.")
			return
		}
		if len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&req); err != nil {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid local vault reindex payload.")
				return
			}
		}
	}
	payload := map[string]any{}
	if req.Vault != nil && strings.TrimSpace(*req.Vault) != "" {
		payload["vault"] = strings.TrimSpace(*req.Vault)
	}
	if req.Full != nil {
		payload["full"] = *req.Full
	}
	result, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_vault_reindex", payload)
	if err != nil {
		a.writeLocalVaultError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) updateLocalComputerLocalVaultAccess(c *gin.Context) {
	tenantID, computerID, vaultID := c.Param("tenantId"), c.Param("computerId"), strings.TrimSpace(c.Param("vaultId"))
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	if !publicLocalVaultIDPattern.MatchString(vaultID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "vaultId is invalid.")
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeLocalVaultComputerOffline(c)
		return
	}
	var req httpapi.LocalVaultAccessUpdateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid local vault access payload.")
		return
	}
	payload := map[string]any{
		"vault_id":    vaultID,
		"access_mode": string(req.AccessMode),
	}
	if req.WritableSubpath != nil {
		payload["writable_subpath"] = strings.TrimSpace(*req.WritableSubpath)
	}
	if req.Label != nil {
		payload["label"] = strings.TrimSpace(*req.Label)
	}
	result, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_vault_update_access", payload)
	if err != nil {
		a.writeLocalVaultError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

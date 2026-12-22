package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Fork-only independent handlers for Phase 2 DeepSeek Harness managed
// extensions (`Settings > Extensions > Tools / MCP / Skills`).

func (a *App) getLocalComputerDshExtensions(c *gin.Context) {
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
		c.JSON(http.StatusOK, httpapi.LocalDshExtensionsView{
			ComputerId: computer.ComputerID,
			Online:     false,
		})
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_extensions_list", nil)
	if err != nil {
		if isNodeServicesUnsupportedControl(err) {
			unsupported := true
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, httpapi.LocalDshExtensionsView{
				ComputerId:  computer.ComputerID,
				Online:      true,
				Unsupported: &unsupported,
			})
			return
		}
		a.writeDshExtensionsUpstreamError(c, err, "Failed to read DeepSeek extensions from this Computer")
		return
	}
	view, valid := projectLocalDshExtensionsView(computer.ComputerID, true, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek extensions payload")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) toggleLocalComputerDshExtension(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req struct {
		PackageName string `json:"package_name"`
		Enabled     *bool  `json:"enabled"`
	}
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid DeepSeek extension toggle payload.") {
		return
	}
	if strings.TrimSpace(req.PackageName) == "" || req.Enabled == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "package_name and enabled are required")
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "COMPUTER_OFFLINE", "Computer must be online to change DeepSeek extensions")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_extensions_set_enabled", map[string]any{
		"package_name": strings.TrimSpace(req.PackageName),
		"enabled":      *req.Enabled,
	})
	if err != nil {
		a.writeDshExtensionsUpstreamError(c, err, "Failed to update DeepSeek extension on this Computer")
		return
	}
	resp, valid := projectDshExtensionToggleResponse(computer.ComputerID, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek extension toggle response")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) installLocalComputerDshExtension(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.LocalDshExtensionInstallRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid DeepSeek extension install payload.") {
		return
	}
	pkgName := ""
	if req.PackageName != nil {
		pkgName = strings.TrimSpace(*req.PackageName)
	}
	spec := ""
	if req.Spec != nil {
		spec = strings.TrimSpace(*req.Spec)
	}
	if pkgName == "" && spec == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "package_name or spec is required")
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "COMPUTER_OFFLINE", "Computer must be online to install DeepSeek extensions")
		return
	}

	payload := map[string]any{}
	if pkgName != "" {
		payload["package_name"] = pkgName
	}
	if spec != "" {
		payload["spec"] = spec
	}
	if req.Version != nil && strings.TrimSpace(*req.Version) != "" {
		payload["version"] = strings.TrimSpace(*req.Version)
	}
	if req.SourceType != nil && strings.TrimSpace(*req.SourceType) != "" {
		payload["source_type"] = strings.TrimSpace(*req.SourceType)
	}
	if req.Registry != nil && strings.TrimSpace(*req.Registry) != "" {
		payload["registry"] = strings.TrimSpace(*req.Registry)
	}
	if req.ConfirmRisks != nil {
		payload["confirm_risks"] = *req.ConfirmRisks
	}
	if req.ApproveBuildScripts != nil {
		payload["approve_build_scripts"] = *req.ApproveBuildScripts
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_extensions_install", payload)
	if err != nil {
		a.writeDshExtensionsUpstreamError(c, err, "Failed to install DeepSeek extension on this Computer")
		return
	}
	resp, valid := projectDshExtensionInstallResponse(computer.ComputerID, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek extension install response")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) uninstallLocalComputerDshExtension(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.LocalDshExtensionUninstallRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid DeepSeek extension uninstall payload.") {
		return
	}
	if strings.TrimSpace(req.PackageName) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "package_name is required")
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "COMPUTER_OFFLINE", "Computer must be online to remove DeepSeek extensions")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_extensions_uninstall", map[string]any{
		"package_name": strings.TrimSpace(req.PackageName),
	})
	if err != nil {
		a.writeDshExtensionsUpstreamError(c, err, "Failed to remove DeepSeek extension on this Computer")
		return
	}
	resp, valid := projectDshExtensionUninstallResponse(computer.ComputerID, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek extension uninstall response")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) probeLocalComputerDshExtensions(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.LocalDshExtensionProbeRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if !a.decodeLocalAiLabJSON(c, &req, "Invalid DeepSeek extension check payload.") {
			return
		}
	}
	if !online {
		a.writeError(c, http.StatusConflict, "COMPUTER_OFFLINE", "Computer must be online to verify DeepSeek extensions")
		return
	}

	payload := map[string]any{}
	if req.PackageName != nil && strings.TrimSpace(*req.PackageName) != "" {
		payload["package_name"] = strings.TrimSpace(*req.PackageName)
	}
	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_extensions_probe", payload)
	if err != nil {
		a.writeDshExtensionsUpstreamError(c, err, "Failed to verify DeepSeek extensions on this Computer")
		return
	}
	resp, valid := projectDshExtensionProbeResponse(computer.ComputerID, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek extension check response")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) refreshLocalComputerDshMarket(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.LocalDshMarketRefreshRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid DeepSeek extension catalog refresh payload.") {
		return
	}
	if strings.TrimSpace(req.IndexUrl) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "index_url is required")
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "COMPUTER_OFFLINE", "Computer must be online to refresh extension catalog")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "dsh_extensions_refresh_market", map[string]any{
		"index_url": strings.TrimSpace(req.IndexUrl),
	})
	if err != nil {
		a.writeDshExtensionsUpstreamError(c, err, "Failed to refresh DeepSeek extension catalog on this Computer")
		return
	}
	resp, valid := projectDshMarketRefreshResponse(computer.ComputerID, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid DeepSeek extension catalog response")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func isNodeServicesUnsupportedControl(err error) bool {
	var statusErr *nodeServicesStatusError
	if !errors.As(err, &statusErr) {
		return false
	}
	return statusErr.StatusCode == http.StatusConflict &&
		(statusErr.Code == "LOCAL_AI_CONTROL_UNSUPPORTED" || statusErr.Code == "CAPABILITY_UNAVAILABLE")
}

func (a *App) writeDshExtensionsUpstreamError(c *gin.Context, err error, fallbackMsg string) {
	var statusErr *nodeServicesStatusError
	if errors.As(err, &statusErr) {
		code := statusErr.Code
		msg := statusErr.Message
		if msg == "" {
			msg = fallbackMsg
		}
		switch statusErr.StatusCode {
		case http.StatusBadRequest:
			if code == "" {
				code = "INVALID_REQUEST"
			}
			a.writeError(c, http.StatusBadRequest, code, msg)
			return
		case http.StatusForbidden:
			if code == "" {
				code = "FORBIDDEN"
			}
			a.writeError(c, http.StatusForbidden, code, msg)
			return
		case http.StatusConflict:
			if code == "" {
				code = "CONFLICT"
			}
			a.writeError(c, http.StatusConflict, code, msg)
			return
		case http.StatusServiceUnavailable:
			if code == "" {
				code = "COMPUTER_OFFLINE"
			}
			a.writeError(c, http.StatusServiceUnavailable, code, msg)
			return
		case http.StatusGatewayTimeout:
			if code == "" {
				code = "DAEMON_REQUEST_TIMEOUT"
			}
			a.writeError(c, http.StatusBadGateway, code, msg)
			return
		}
	}
	a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", fallbackMsg)
}

func projectLocalDshExtensionsView(computerID string, online bool, raw map[string]any) (httpapi.LocalDshExtensionsView, bool) {
	if raw == nil {
		return httpapi.LocalDshExtensionsView{}, false
	}
	// Require explicit boolean presence of dsh_installed so empty/corrupt daemon
	// responses are never silently treated as an empty list.
	if _, ok := raw["dsh_installed"].(bool); !ok {
		return httpapi.LocalDshExtensionsView{}, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return httpapi.LocalDshExtensionsView{}, false
	}
	var view httpapi.LocalDshExtensionsView
	if err := json.Unmarshal(encoded, &view); err != nil {
		return httpapi.LocalDshExtensionsView{}, false
	}
	view.ComputerId = computerID
	view.Online = online
	return view, true
}

func projectDshExtensionToggleResponse(computerID string, raw map[string]any) (httpapi.LocalDshExtensionToggleResponse, bool) {
	if raw == nil {
		return httpapi.LocalDshExtensionToggleResponse{}, false
	}
	pkgName, ok := raw["package_name"].(string)
	if !ok || strings.TrimSpace(pkgName) == "" {
		return httpapi.LocalDshExtensionToggleResponse{}, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return httpapi.LocalDshExtensionToggleResponse{}, false
	}
	var resp httpapi.LocalDshExtensionToggleResponse
	if err := json.Unmarshal(encoded, &resp); err != nil {
		return httpapi.LocalDshExtensionToggleResponse{}, false
	}
	resp.ComputerId = computerID
	if snapRaw, ok := raw["snapshot"].(map[string]any); ok {
		if snap, valid := projectLocalDshExtensionsView(computerID, true, snapRaw); valid {
			resp.Snapshot = &snap
		}
	}
	return resp, true
}

func projectDshExtensionInstallResponse(computerID string, raw map[string]any) (httpapi.LocalDshExtensionInstallResponse, bool) {
	if raw == nil {
		return httpapi.LocalDshExtensionInstallResponse{}, false
	}
	pkgName, ok := raw["package_name"].(string)
	if !ok || strings.TrimSpace(pkgName) == "" {
		return httpapi.LocalDshExtensionInstallResponse{}, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return httpapi.LocalDshExtensionInstallResponse{}, false
	}
	var resp httpapi.LocalDshExtensionInstallResponse
	if err := json.Unmarshal(encoded, &resp); err != nil {
		return httpapi.LocalDshExtensionInstallResponse{}, false
	}
	resp.ComputerId = computerID
	if snapRaw, ok := raw["snapshot"].(map[string]any); ok {
		if snap, valid := projectLocalDshExtensionsView(computerID, true, snapRaw); valid {
			resp.Snapshot = &snap
		}
	}
	return resp, true
}

func projectDshExtensionUninstallResponse(computerID string, raw map[string]any) (httpapi.LocalDshExtensionUninstallResponse, bool) {
	if raw == nil {
		return httpapi.LocalDshExtensionUninstallResponse{}, false
	}
	pkgName, ok := raw["package_name"].(string)
	if !ok || strings.TrimSpace(pkgName) == "" {
		return httpapi.LocalDshExtensionUninstallResponse{}, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return httpapi.LocalDshExtensionUninstallResponse{}, false
	}
	var resp httpapi.LocalDshExtensionUninstallResponse
	if err := json.Unmarshal(encoded, &resp); err != nil {
		return httpapi.LocalDshExtensionUninstallResponse{}, false
	}
	resp.ComputerId = computerID
	if snapRaw, ok := raw["snapshot"].(map[string]any); ok {
		if snap, valid := projectLocalDshExtensionsView(computerID, true, snapRaw); valid {
			resp.Snapshot = &snap
		}
	}
	return resp, true
}

func projectDshExtensionProbeResponse(computerID string, raw map[string]any) (httpapi.LocalDshExtensionProbeResponse, bool) {
	if raw == nil {
		return httpapi.LocalDshExtensionProbeResponse{}, false
	}
	if _, ok := raw["passed"].(bool); !ok {
		return httpapi.LocalDshExtensionProbeResponse{}, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return httpapi.LocalDshExtensionProbeResponse{}, false
	}
	var resp httpapi.LocalDshExtensionProbeResponse
	if err := json.Unmarshal(encoded, &resp); err != nil {
		return httpapi.LocalDshExtensionProbeResponse{}, false
	}
	resp.ComputerId = computerID
	if snapRaw, ok := raw["snapshot"].(map[string]any); ok {
		if snap, valid := projectLocalDshExtensionsView(computerID, true, snapRaw); valid {
			resp.Snapshot = &snap
		}
	}
	return resp, true
}

func projectDshMarketRefreshResponse(computerID string, raw map[string]any) (httpapi.LocalDshMarketRefreshResponse, bool) {
	if raw == nil {
		return httpapi.LocalDshMarketRefreshResponse{}, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return httpapi.LocalDshMarketRefreshResponse{}, false
	}
	var resp httpapi.LocalDshMarketRefreshResponse
	if err := json.Unmarshal(encoded, &resp); err != nil {
		return httpapi.LocalDshMarketRefreshResponse{}, false
	}
	resp.ComputerId = computerID
	if snapRaw, ok := raw["snapshot"].(map[string]any); ok {
		if snap, valid := projectLocalDshExtensionsView(computerID, true, snapRaw); valid {
			resp.Snapshot = &snap
		}
	}
	return resp, true
}

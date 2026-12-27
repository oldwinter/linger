package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	cuaBlockedAppsGetAction         = "cua_blocked_apps_get"
	cuaBlockedAppsSetAction         = "cua_blocked_apps_set"
	cuaBlockedAppsListRunningAction = "cua_blocked_apps_list_running"
	maxCuaBlockedAppsEntries        = 200
)

func (a *App) getLocalComputerCuaBlockedApps(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		c.JSON(http.StatusOK, httpapi.LocalCuaBlockedAppsView{
			ComputerId:    computer.ComputerID,
			Online:        false,
			FailClosed:    false,
			SystemEntries: []httpapi.CuaBlockedAppEntry{},
			Entries:       []httpapi.CuaBlockedAppEntry{},
		})
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, cuaBlockedAppsGetAction, nil)
	if err != nil {
		if isNodeServicesUnsupportedControl(err) {
			unsupported := true
			c.JSON(http.StatusOK, httpapi.LocalCuaBlockedAppsView{
				ComputerId:    computer.ComputerID,
				Online:        true,
				Unsupported:   &unsupported,
				FailClosed:    false,
				SystemEntries: []httpapi.CuaBlockedAppEntry{},
				Entries:       []httpapi.CuaBlockedAppEntry{},
			})
			return
		}
		a.writeCuaBlockedAppsUpstreamError(c, err, "Failed to read blocked apps from this Computer")
		return
	}
	view, valid := projectLocalCuaBlockedAppsView(computer.ComputerID, true, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid blocked apps payload")
		return
	}
	c.JSON(http.StatusOK, view)
}

func (a *App) setLocalComputerCuaBlockedApps(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.LocalCuaBlockedAppsUpdateRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid blocked apps update payload.") {
		return
	}
	if req.Entries == nil || len(req.Entries) > maxCuaBlockedAppsEntries {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "entries must be an array of at most 200 items")
		return
	}
	entriesPayload := make([]map[string]any, 0, len(req.Entries))
	for _, entry := range req.Entries {
		if !entry.MatchKind.Valid() || strings.TrimSpace(entry.Pattern) == "" {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "each blocked app requires a valid match_kind and non-empty pattern")
			return
		}
		if entry.Source != nil && !entry.Source.Valid() {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid blocked app source")
			return
		}
		item := map[string]any{
			"match_kind": string(entry.MatchKind),
			"pattern":    strings.TrimSpace(entry.Pattern),
		}
		if entry.Id != nil && strings.TrimSpace(*entry.Id) != "" {
			item["id"] = strings.TrimSpace(*entry.Id)
		}
		if entry.Label != nil && strings.TrimSpace(*entry.Label) != "" {
			item["label"] = strings.TrimSpace(*entry.Label)
		}
		if entry.Source != nil {
			item["source"] = string(*entry.Source)
		}
		entriesPayload = append(entriesPayload, item)
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "COMPUTER_OFFLINE", "Computer must be online to update blocked apps")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, cuaBlockedAppsSetAction, map[string]any{
		"entries": entriesPayload,
	})
	if err != nil {
		a.writeCuaBlockedAppsUpstreamError(c, err, "Failed to save blocked apps on this Computer")
		return
	}
	view, valid := projectLocalCuaBlockedAppsView(computer.ComputerID, true, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid blocked apps save response")
		return
	}
	c.JSON(http.StatusOK, view)
}

func (a *App) listLocalComputerCuaRunningApps(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "COMPUTER_OFFLINE", "Computer must be online to list running apps")
		return
	}

	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, cuaBlockedAppsListRunningAction, nil)
	if err != nil {
		a.writeCuaBlockedAppsUpstreamError(c, err, "Failed to read running apps from this Computer")
		return
	}
	view, valid := projectLocalCuaRunningAppsView(computer.ComputerID, raw)
	if !valid {
		a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned an invalid running apps payload")
		return
	}
	c.JSON(http.StatusOK, view)
}

func (a *App) writeCuaBlockedAppsUpstreamError(c *gin.Context, err error, fallbackMsg string) {
	var upstream *nodeServicesStatusError
	if errors.As(err, &upstream) {
		code := upstream.Code
		msg := upstream.Message
		if msg == "" {
			msg = fallbackMsg
		}
		switch upstream.StatusCode {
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
			a.writeError(c, http.StatusGatewayTimeout, code, msg)
			return
		default:
			if code != "" {
				a.writeError(c, http.StatusBadGateway, code, msg)
				return
			}
		}
	}
	a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", fallbackMsg)
}

func projectCuaBlockedAppEntries(raw any) ([]httpapi.CuaBlockedAppEntry, bool) {
	arr, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	encoded, err := json.Marshal(arr)
	if err != nil {
		return nil, false
	}
	var items []httpapi.CuaBlockedAppEntry
	if err := json.Unmarshal(encoded, &items); err != nil {
		return nil, false
	}
	if items == nil {
		items = []httpapi.CuaBlockedAppEntry{}
	}
	for _, item := range items {
		if strings.TrimSpace(item.Id) == "" ||
			strings.TrimSpace(item.Label) == "" ||
			strings.TrimSpace(item.Pattern) == "" ||
			!item.MatchKind.Valid() ||
			!item.Source.Valid() {
			return nil, false
		}
	}
	return items, true
}

func projectLocalCuaBlockedAppsView(computerID string, online bool, raw map[string]any) (httpapi.LocalCuaBlockedAppsView, bool) {
	if raw == nil {
		return httpapi.LocalCuaBlockedAppsView{}, false
	}
	failClosed, ok := raw["fail_closed"].(bool)
	if !ok {
		return httpapi.LocalCuaBlockedAppsView{}, false
	}
	systemEntries, ok := projectCuaBlockedAppEntries(raw["system_entries"])
	if !ok {
		return httpapi.LocalCuaBlockedAppsView{}, false
	}
	userEntries, ok := projectCuaBlockedAppEntries(raw["entries"])
	if !ok {
		return httpapi.LocalCuaBlockedAppsView{}, false
	}
	view := httpapi.LocalCuaBlockedAppsView{
		ComputerId:    computerID,
		Online:        online,
		FailClosed:    failClosed,
		SystemEntries: systemEntries,
		Entries:       userEntries,
	}
	if updatedAt, ok := raw["updated_at"].(string); ok && strings.TrimSpace(updatedAt) != "" {
		v := strings.TrimSpace(updatedAt)
		view.UpdatedAt = &v
	}
	if reason, ok := raw["fail_closed_reason"].(string); ok && strings.TrimSpace(reason) != "" {
		v := strings.TrimSpace(reason)
		view.FailClosedReason = &v
	}
	return view, true
}

func projectLocalCuaRunningAppsView(computerID string, raw map[string]any) (httpapi.LocalCuaRunningAppsView, bool) {
	if raw == nil {
		return httpapi.LocalCuaRunningAppsView{}, false
	}
	platform, _ := raw["platform"].(string)
	platform = strings.TrimSpace(platform)
	if platform == "" {
		return httpapi.LocalCuaRunningAppsView{}, false
	}
	rawApps, ok := raw["apps"].([]any)
	if !ok {
		return httpapi.LocalCuaRunningAppsView{}, false
	}
	apps := make([]httpapi.RunningCuaApp, 0, len(rawApps))
	for _, item := range rawApps {
		m, ok := item.(map[string]any)
		if !ok {
			return httpapi.LocalCuaRunningAppsView{}, false
		}
		label, _ := m["label"].(string)
		pattern, _ := m["pattern"].(string)
		matchKindRaw, _ := m["match_kind"].(string)
		mk := httpapi.CuaBlockedAppMatchKind(strings.TrimSpace(matchKindRaw))
		if strings.TrimSpace(label) == "" || strings.TrimSpace(pattern) == "" || !mk.Valid() {
			return httpapi.LocalCuaRunningAppsView{}, false
		}
		// Explicitly project ONLY label, match_kind, and pattern so unexpected
		// fields (such as window titles) can never pass through TeamHub.
		apps = append(apps, httpapi.RunningCuaApp{
			Label:     strings.TrimSpace(label),
			MatchKind: mk,
			Pattern:   strings.TrimSpace(pattern),
		})
	}
	return httpapi.LocalCuaRunningAppsView{
		ComputerId: computerID,
		Platform:   platform,
		Apps:       apps,
	}, true
}

package daemon

import (
	"context"
	"encoding/json"
	"runtime"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const (
	actionCuaBlockedAppsGet         = "cua_blocked_apps_get"
	actionCuaBlockedAppsSet         = "cua_blocked_apps_set"
	actionCuaBlockedAppsListRunning = "cua_blocked_apps_list_running"
)

// CuaBlockedAppsStore returns the live user-blocked Computer Use apps store
// owned by this controller.
func (c *LocalAiController) CuaBlockedAppsStore() *permission.CuaBlockedAppsStore {
	if c == nil {
		return nil
	}
	c.mu.RLock()
	store := c.cuaBlockedApps
	c.mu.RUnlock()
	return store
}

// SetRunningCuaAppsLister registers the read-only host running-apps enumerator
// used by cua_blocked_apps_list_running.
func (c *LocalAiController) SetRunningCuaAppsLister(fn func(context.Context) ([]permission.RunningCuaApp, error)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.listRunningCuaApps = fn
	c.mu.Unlock()
}

func (c *LocalAiController) cuaBlockedAppsGet() (map[string]any, error) {
	store := c.CuaBlockedAppsStore()
	if store == nil {
		store = permission.NewCuaBlockedAppsStore("")
	}
	return marshalToJSONMap(store.Snapshot())
}

func (c *LocalAiController) cuaBlockedAppsSet(raw json.RawMessage) (map[string]any, error) {
	var req struct {
		Entries []permission.CuaBlockedAppEntry `json:"entries"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &req) != nil || req.Entries == nil {
		return nil, &permission.CuaBlockedAppsError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid cua_blocked_apps_set payload; entries array is required.",
		}
	}
	store := c.CuaBlockedAppsStore()
	if store == nil {
		return nil, &permission.CuaBlockedAppsError{
			Code:    "INTERNAL_ERROR",
			Message: "Blocked apps store is unavailable.",
		}
	}
	snap, err := store.Save(req.Entries)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(snap)
}

func (c *LocalAiController) cuaBlockedAppsListRunning(ctx context.Context) (map[string]any, error) {
	c.mu.RLock()
	lister := c.listRunningCuaApps
	c.mu.RUnlock()
	apps := []permission.RunningCuaApp{}
	if lister != nil {
		listed, err := lister(ctx)
		if err != nil {
			return nil, err
		}
		if listed != nil {
			apps = listed
		}
	}
	return marshalToJSONMap(struct {
		Platform string                     `json:"platform"`
		Apps     []permission.RunningCuaApp `json:"apps"`
	}{
		Platform: runtime.GOOS,
		Apps:     apps,
	})
}

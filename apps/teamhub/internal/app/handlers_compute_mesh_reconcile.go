package app

import (
	"context"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
)

func (a *App) reconcileComputeMeshGameMode(
	c *gin.Context,
	computer agentruntimestate.LocalComputer,
	cfg localailab.ComputeMeshConfig,
	result map[string]any,
) {
	if len(result) == 0 {
		return
	}
	gmMap, _ := result["game_mode"].(map[string]any)
	liveEnabled, hasEnabled := gmMap["enabled"].(bool)
	if hasEnabled && liveEnabled == cfg.GameModeEnabled {
		return
	}
	syncCtx, cancel := context.WithTimeout(c.Request.Context(), 4*time.Second)
	defer cancel()
	synced, syncErr := a.dispatchDaemonLocalAiControl(syncCtx, computer, "set_game_mode", map[string]any{
		"enabled": cfg.GameModeEnabled,
	})
	if syncErr == nil && len(synced) > 0 {
		result["game_mode"] = synced
		return
	}
	if a.logger != nil && syncErr != nil {
		a.logger.Warn("local_ai_lab.daemon_sync_failed", "action", "set_game_mode", "computer_id", computer.ComputerID, "error", syncErr)
	}
	c.Header("X-Mesh-Daemon-Synced", "false")
	if syncErr != nil {
		result["daemon_sync_error"] = syncErr.Error()
	}
	result["game_mode"] = map[string]any{
		"enabled":       cfg.GameModeEnabled,
		"state":         gameModeStateForEnabled(cfg.GameModeEnabled),
		"active_action": "none",
	}
}

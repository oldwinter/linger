package daemon

import (
	"encoding/json"
	"errors"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// The caller has already verified the Computer owner. Resolve the profile
// locally so an HTTP client cannot select a directory or edit personal Pi.
func (d *Daemon) piCompactionThreshold(payload json.RawMessage) (map[string]any, error) {
	var req struct {
		ContextKey string `json:"context_key"`
		Model      string `json:"model"`
		Window     int    `json:"context_window"`
		Percent    *int   `json:"threshold_percent"`
	}
	if json.Unmarshal(payload, &req) != nil || req.Window < 4 || req.Window > 1<<30 || req.Model == "" {
		return nil, errors.New("invalid Pi threshold request")
	}
	dir, model := d.managedPiDirForModel("pi", req.Model)
	if dir == "" || d.localModelsStateDir == "" {
		return map[string]any{"status": "unavailable"}, nil
	}
	window := d.resolveLocalModelContextWindow("pi", model, req.Window)
	if window != req.Window {
		return map[string]any{"status": "unavailable"}, nil
	}
	status := "inspected"
	if req.Percent != nil {
		d.activeMu.Lock()
		busy := len(d.activeOperations) > 0
		d.activeMu.Unlock()
		if busy {
			return map[string]any{"status": "busy"}, nil
		}
		const reason = "context_compaction_threshold"
		if *req.Percent == 0 {
			if _, err := native.RevertPiCompactionTuningOverrideAndRecycle(dir, model, window, reason, d.localModelsStateDir); err != nil {
				return nil, err
			}
		} else {
			ov, err := native.PiThresholdOverride(model, window, *req.Percent)
			if err != nil {
				return nil, err
			}
			if _, err = native.ApplyPiCompactionTuningOverrideAndRecycle(dir, model, ov, reason, d.localModelsStateDir); err != nil {
				return nil, err
			}
		}
		status = "configured"
	}
	pct, tokens, err := native.ReadPiThreshold(dir, model, window, d.localModelsStateDir)
	if err != nil {
		return nil, err
	}
	if req.Percent != nil && pct != *req.Percent {
		return map[string]any{"status": "unavailable"}, nil
	}
	result := map[string]any{"status": status, "threshold_percent": pct, "compaction_threshold_tokens": tokens}
	if remaining := native.PiCompactionCooldownMillis(req.ContextKey); remaining > 0 {
		result["cooldown_ms"] = remaining
	}
	return result, nil
}

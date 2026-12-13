package native

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// PiCompactionTuningOverride holds an explicit health-tuning override for one
// Pi model's soft-compaction thresholds that routine syncs must preserve.
type PiCompactionTuningOverride struct {
	ReserveTokens    int `json:"reserve_tokens"`
	KeepRecentTokens int `json:"keep_recent_tokens"`
}

var (
	piCompactionTuningMu        sync.RWMutex
	piCompactionTuningOverrides = make(map[string]PiCompactionTuningOverride)
)

// SetPiCompactionTuningOverride registers a persistent tuning override so
// SyncPiCompactionModelOverrides preserves it across routine refreshes.
func SetPiCompactionTuningOverride(modelID string, override PiCompactionTuningOverride) {
	key := strings.TrimSpace(modelID)
	if key == "" || override.ReserveTokens <= 0 || override.KeepRecentTokens <= 0 {
		return
	}
	piCompactionTuningMu.Lock()
	piCompactionTuningOverrides[key] = override
	piCompactionTuningMu.Unlock()
}

// DeletePiCompactionTuningOverride removes a registered tuning override so
// subsequent syncs fall back to PiCompactionThresholdsForModel.
func DeletePiCompactionTuningOverride(modelID string) {
	key := strings.TrimSpace(modelID)
	if key == "" {
		return
	}
	piCompactionTuningMu.Lock()
	delete(piCompactionTuningOverrides, key)
	piCompactionTuningMu.Unlock()
}

// GetPiCompactionTuningOverride returns the registered tuning override for
// modelID (matching exact key or "<provider>/<suffix>" suffix match).
func GetPiCompactionTuningOverride(modelID string) (PiCompactionTuningOverride, bool) {
	key := strings.TrimSpace(modelID)
	if key == "" {
		return PiCompactionTuningOverride{}, false
	}
	piCompactionTuningMu.RLock()
	defer piCompactionTuningMu.RUnlock()
	if ov, ok := piCompactionTuningOverrides[key]; ok {
		return ov, true
	}
	if _, bare, ok := strings.Cut(key, "/"); ok && bare != "" {
		if ov, ok := piCompactionTuningOverrides[bare]; ok {
			return ov, true
		}
	}
	for k, ov := range piCompactionTuningOverrides {
		if _, bare, ok := strings.Cut(k, "/"); ok && bare == key {
			return ov, true
		}
	}
	return PiCompactionTuningOverride{}, false
}

// ClearAllPiCompactionTuningOverrides clears all in-memory compaction overrides (for tests).
func ClearAllPiCompactionTuningOverrides() {
	piCompactionTuningMu.Lock()
	clear(piCompactionTuningOverrides)
	piCompactionTuningMu.Unlock()
}

func effectivePiCompactionThresholds(modelID string, contextWindow int) (reserveTokens, keepRecentTokens int) {
	if ov, ok := GetPiCompactionTuningOverride(modelID); ok {
		return ov.ReserveTokens, ov.KeepRecentTokens
	}
	return PiCompactionThresholdsForModel(modelID, contextWindow)
}

// ApplyPiCompactionTuningOverrideAndRecycle persists a tuning override into
// <managed-agentDir>/settings.json atomically (preserving 0600 mode and lock
// discipline) and recycles parked idle Pi residents so the next turn picks up
// the new thresholds immediately.
func ApplyPiCompactionTuningOverrideAndRecycle(
	agentDir, modelID string,
	override PiCompactionTuningOverride,
	reason string,
	stateDirs ...string,
) (int, error) {
	trimmed := strings.TrimSpace(modelID)
	if !piValidOverrideModelKey(trimmed) {
		return 0, fmt.Errorf("invalid Pi compaction override model key: %q", modelID)
	}
	if override.ReserveTokens <= 0 || override.KeepRecentTokens <= 0 {
		return 0, errors.New("pi compaction override thresholds must be positive")
	}
	SetPiCompactionTuningOverride(trimmed, override)
	if err := writeSinglePiCompactionOverride(agentDir, trimmed, override.ReserveTokens, override.KeepRecentTokens, stateDirs...); err != nil {
		return 0, err
	}
	if strings.TrimSpace(reason) == "" {
		reason = "local_health_compaction_tuning"
	}
	return StopParkedPiResidentsForManagedDir(agentDir, reason)
}

// RevertPiCompactionTuningOverrideAndRecycle removes a tuning override,
// restores the default formula thresholds in settings.json when contextWindow > 0,
// and recycles parked idle Pi residents.
func RevertPiCompactionTuningOverrideAndRecycle(
	agentDir, modelID string,
	contextWindow int,
	reason string,
	stateDirs ...string,
) (int, error) {
	trimmed := strings.TrimSpace(modelID)
	DeletePiCompactionTuningOverride(trimmed)
	if piValidOverrideModelKey(trimmed) && contextWindow > 0 {
		reserve, keep := PiCompactionThresholdsForModel(trimmed, contextWindow)
		if err := writeSinglePiCompactionOverride(agentDir, trimmed, reserve, keep, stateDirs...); err != nil {
			return 0, err
		}
	}
	if strings.TrimSpace(reason) == "" {
		reason = "local_health_compaction_rollback"
	}
	return StopParkedPiResidentsForManagedDir(agentDir, reason)
}

func writeSinglePiCompactionOverride(agentDir, modelID string, reserveTokens, keepRecentTokens int, stateDirs ...string) error {
	if !IsManagedPiAgentDir(agentDir, stateDirs...) {
		return fmt.Errorf("%w: %s", ErrUnmanagedPiAgentDir, agentDir)
	}
	cleanAgentDir := filepath.Clean(agentDir)
	settingsPath := filepath.Join(cleanAgentDir, "settings.json")

	piSettingsSyncMu.Lock()
	defer piSettingsSyncMu.Unlock()

	if err := os.MkdirAll(cleanAgentDir, 0o700); err != nil {
		return err
	}
	unlock, err := acquirePiSettingsLock(settingsPath)
	if err != nil {
		return err
	}
	defer unlock()

	info, err := os.Lstat(settingsPath)
	if err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: settings.json is a symlink", ErrUnmanagedPiAgentDir)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	root, err := piReadSettingsMapForMerge(settingsPath)
	if err != nil {
		return err
	}
	compaction, err := piEnsureNestedObject(root, "compaction")
	if err != nil {
		return err
	}
	overrides, err := piEnsureNestedObject(compaction, "modelOverrides")
	if err != nil {
		return err
	}
	entry, err := piEnsureNestedObject(overrides, modelID)
	if err != nil {
		return err
	}
	changed := false
	if !piJSONIntEquals(entry["reserveTokens"], reserveTokens) {
		entry["reserveTokens"] = reserveTokens
		changed = true
	}
	if !piJSONIntEquals(entry["keepRecentTokens"], keepRecentTokens) {
		entry["keepRecentTokens"] = keepRecentTokens
		changed = true
	}
	modeFix := info == nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600)
	if !changed && !modeFix {
		return nil
	}
	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return piWritePrivate(settingsPath, encoded)
}

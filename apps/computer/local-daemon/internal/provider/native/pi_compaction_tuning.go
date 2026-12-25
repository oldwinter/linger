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
	ThresholdPercent int `json:"threshold_percent,omitempty"`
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

// PiCompactionOverrideSnapshot captures both the in-memory Pi compaction
// override and the exact managed settings.json modelOverrides entry (including
// reserveTokens, keepRecentTokens, lingerThresholdPercent, and prior existence)
// so fail-closed reset rollbacks can restore every layer faithfully.
type PiCompactionOverrideSnapshot struct {
	ModelKey         string
	InMemoryExisted  bool
	InMemoryOverride PiCompactionTuningOverride
	SettingsExisted  bool
	EntryExisted     bool
	RawEntry         map[string]any
}

func clonePiJSONMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	raw, err := json.Marshal(in)
	if err != nil {
		out := make(map[string]any, len(in))
		for k, v := range in {
			out[k] = v
		}
		return out
	}
	var out map[string]any
	if json.Unmarshal(raw, &out) != nil {
		return nil
	}
	return out
}

// SnapshotPiCompactionOverride reads the exact in-memory override and managed
// settings.json entry for modelKey before a reset mutation runs.
func SnapshotPiCompactionOverride(agentDir, modelKey string, stateDirs ...string) (PiCompactionOverrideSnapshot, error) {
	trimmed := strings.TrimSpace(modelKey)
	snap := PiCompactionOverrideSnapshot{ModelKey: trimmed}
	if trimmed == "" {
		return snap, nil
	}
	piCompactionTuningMu.RLock()
	if ov, ok := piCompactionTuningOverrides[trimmed]; ok {
		snap.InMemoryExisted = true
		snap.InMemoryOverride = ov
	}
	piCompactionTuningMu.RUnlock()

	if strings.TrimSpace(agentDir) == "" || !piValidOverrideModelKey(trimmed) {
		return snap, nil
	}
	if !IsManagedPiAgentDir(agentDir, stateDirs...) {
		return snap, fmt.Errorf("%w: %s", ErrUnmanagedPiAgentDir, agentDir)
	}
	cleanAgentDir := filepath.Clean(agentDir)
	settingsPath := filepath.Join(cleanAgentDir, "settings.json")

	piSettingsSyncMu.Lock()
	defer piSettingsSyncMu.Unlock()

	info, err := os.Lstat(settingsPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return snap, nil
		}
		return snap, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return snap, fmt.Errorf("%w: settings.json is a symlink", ErrUnmanagedPiAgentDir)
	}
	snap.SettingsExisted = true
	root, err := piReadSettingsMapForMerge(settingsPath)
	if err != nil {
		return snap, err
	}
	compaction, _ := root["compaction"].(map[string]any)
	overrides, _ := compaction["modelOverrides"].(map[string]any)
	if entry, ok := overrides[trimmed].(map[string]any); ok {
		snap.EntryExisted = true
		snap.RawEntry = clonePiJSONMap(entry)
	}
	return snap, nil
}

// RestorePiCompactionOverride restores both the in-memory Pi compaction
// override and the managed settings.json modelOverrides entry captured by
// SnapshotPiCompactionOverride, recycling parked Pi residents when managed
// settings change.
func RestorePiCompactionOverride(agentDir string, snap PiCompactionOverrideSnapshot, reason string, stateDirs ...string) error {
	trimmed := strings.TrimSpace(snap.ModelKey)
	if trimmed == "" {
		return nil
	}
	if strings.TrimSpace(agentDir) == "" || !piValidOverrideModelKey(trimmed) {
		if snap.InMemoryExisted {
			SetPiCompactionTuningOverride(trimmed, snap.InMemoryOverride)
		} else {
			DeletePiCompactionTuningOverride(trimmed)
		}
		return nil
	}
	if !IsManagedPiAgentDir(agentDir, stateDirs...) {
		return fmt.Errorf("%w: %s", ErrUnmanagedPiAgentDir, agentDir)
	}
	if err := restorePiCompactionSettingsEntry(agentDir, trimmed, snap); err != nil {
		return err
	}
	if snap.InMemoryExisted {
		SetPiCompactionTuningOverride(trimmed, snap.InMemoryOverride)
	} else {
		DeletePiCompactionTuningOverride(trimmed)
	}
	if strings.TrimSpace(reason) == "" {
		reason = "local_health_compaction_rollback"
	}
	_, err := StopParkedPiResidentsForManagedDir(agentDir, reason)
	return err
}

func restorePiCompactionSettingsEntry(agentDir, modelID string, snap PiCompactionOverrideSnapshot) error {
	cleanAgentDir := filepath.Clean(agentDir)
	settingsPath := filepath.Join(cleanAgentDir, "settings.json")

	piSettingsSyncMu.Lock()
	defer piSettingsSyncMu.Unlock()

	if !snap.EntryExisted && !snap.InMemoryExisted {
		info, err := os.Lstat(settingsPath)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: settings.json is a symlink", ErrUnmanagedPiAgentDir)
		}
		unlock, err := acquirePiSettingsLock(settingsPath)
		if err != nil {
			return err
		}
		defer unlock()
		root, err := piReadSettingsMapForMerge(settingsPath)
		if err != nil {
			return err
		}
		compaction, _ := root["compaction"].(map[string]any)
		overrides, _ := compaction["modelOverrides"].(map[string]any)
		if overrides != nil {
			if _, ok := overrides[modelID]; ok {
				delete(overrides, modelID)
				encoded, err := json.MarshalIndent(root, "", "  ")
				if err != nil {
					return err
				}
				encoded = append(encoded, '\n')
				return piWritePrivate(settingsPath, encoded)
			}
		}
		return nil
	}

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
	if snap.EntryExisted && snap.RawEntry != nil {
		overrides[modelID] = clonePiJSONMap(snap.RawEntry)
	} else {
		entry := map[string]any{
			"reserveTokens":    snap.InMemoryOverride.ReserveTokens,
			"keepRecentTokens": snap.InMemoryOverride.KeepRecentTokens,
		}
		if snap.InMemoryOverride.ThresholdPercent > 0 {
			entry["lingerThresholdPercent"] = snap.InMemoryOverride.ThresholdPercent
		}
		overrides[modelID] = entry
	}
	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return piWritePrivate(settingsPath, encoded)
}

// PiThresholdOverride uses the current effective window so a posture change
// does not silently change the selected percentage.
func PiThresholdOverride(model string, window, percent int) (PiCompactionTuningOverride, error) {
	if (percent != 60 && percent != 75 && percent != 85) || window < 4 || window > 1<<30 {
		return PiCompactionTuningOverride{}, errors.New("invalid Pi threshold")
	}
	trigger := int(int64(window) * int64(percent) / 100)
	_, keep := PiCompactionThresholdsForModel(model, window)
	return PiCompactionTuningOverride{ThresholdPercent: percent, ReserveTokens: window - trigger, KeepRecentTokens: min(keep, trigger/2)}, nil
}

func storedPiPercent(entry map[string]any) int {
	for _, pct := range []int{60, 75, 85} {
		if piJSONIntEquals(entry["lingerThresholdPercent"], pct) {
			return pct
		}
	}
	return 0
}

func effectivePiCompactionThresholds(modelID string, contextWindow int, entry map[string]any) (reserveTokens, keepRecentTokens int) {
	if ov, err := PiThresholdOverride(modelID, contextWindow, storedPiPercent(entry)); err == nil {
		return ov.ReserveTokens, ov.KeepRecentTokens
	}
	if ov, ok := GetPiCompactionTuningOverride(modelID); ok && ov.ThresholdPercent == 0 {
		return ov.ReserveTokens, ov.KeepRecentTokens
	}
	return PiCompactionThresholdsForModel(modelID, contextWindow)
}

// ReadPiThreshold reads only the managed profile. Never run a model or a sync for inspection.
func ReadPiThreshold(dir, model string, window int, stateDir string) (int, int, error) {
	if !IsManagedPiAgentDir(dir, stateDir) || !piValidOverrideModelKey(model) {
		return 0, 0, ErrUnmanagedPiAgentDir
	}
	path := filepath.Join(dir, "settings.json")
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return 0, 0, ErrUnmanagedPiAgentDir
	}
	root, err := piReadSettingsMapForMerge(path)
	if err != nil {
		return 0, 0, err
	}
	compaction, _ := root["compaction"].(map[string]any)
	overrides, _ := compaction["modelOverrides"].(map[string]any)
	entry, _ := overrides[model].(map[string]any)
	reserve, _ := effectivePiCompactionThresholds(model, window, entry)
	return storedPiPercent(entry), window - reserve, nil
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
	if err := writeSinglePiCompactionOverride(agentDir, trimmed, override.ReserveTokens, override.KeepRecentTokens, override.ThresholdPercent, stateDirs...); err != nil {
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
	if piValidOverrideModelKey(trimmed) && contextWindow > 0 {
		reserve, keep := PiCompactionThresholdsForModel(trimmed, contextWindow)
		if err := writeSinglePiCompactionOverride(agentDir, trimmed, reserve, keep, -1, stateDirs...); err != nil {
			return 0, err
		}
	} else {
		DeletePiCompactionTuningOverride(trimmed)
	}
	if strings.TrimSpace(reason) == "" {
		reason = "local_health_compaction_rollback"
	}
	return StopParkedPiResidentsForManagedDir(agentDir, reason)
}

func writeSinglePiCompactionOverride(agentDir, modelID string, reserveTokens, keepRecentTokens, percent int, stateDirs ...string) error {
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
	if percent > 0 {
		if !piJSONIntEquals(entry["lingerThresholdPercent"], percent) {
			entry["lingerThresholdPercent"] = percent
			changed = true
		}
	} else if _, ok := entry["lingerThresholdPercent"]; ok {
		delete(entry, "lingerThresholdPercent")
		changed = true
	}
	if !piJSONIntEquals(entry["reserveTokens"], reserveTokens) {
		entry["reserveTokens"] = reserveTokens
		changed = true
	}
	if !piJSONIntEquals(entry["keepRecentTokens"], keepRecentTokens) {
		entry["keepRecentTokens"] = keepRecentTokens
		changed = true
	}
	modeFix := info == nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600)
	if changed || modeFix {
		encoded, err := json.MarshalIndent(root, "", "  ")
		if err != nil {
			return err
		}
		encoded = append(encoded, '\n')
		if err := piWritePrivate(settingsPath, encoded); err != nil {
			return err
		}
	}
	if percent < 0 {
		DeletePiCompactionTuningOverride(modelID)
	} else {
		SetPiCompactionTuningOverride(modelID, PiCompactionTuningOverride{ReserveTokens: reserveTokens, KeepRecentTokens: keepRecentTokens, ThresholdPercent: percent})
	}
	return nil
}

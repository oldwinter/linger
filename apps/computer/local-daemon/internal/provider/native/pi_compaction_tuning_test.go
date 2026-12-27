package native

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestMatrixC_PiCompactionTuningOverrideSurvivesSyncAndReverts(t *testing.T) {
	t.Parallel()
	t.Cleanup(ClearAllPiCompactionTuningOverrides)
	stateDir := t.TempDir()
	agentDir := filepath.Join(stateDir, "pi-home", ".pi", "agent")
	modelKey := "localmodels-omlx-qwen3/qwen3-8b"

	// 1. Routine sync writes formula defaults.
	if err := SyncPiCompactionModelOverrides(agentDir, map[string]int{modelKey: 32768}, stateDir); err != nil {
		t.Fatalf("initial sync: %v", err)
	}
	defReserve, defKeep := PiCompactionThresholdsForModel(modelKey, 32768)
	gotR, gotK := readCompactionPair(t, filepath.Join(agentDir, "settings.json"), modelKey)
	if gotR != defReserve || gotK != defKeep {
		t.Fatalf("expected default (%d,%d), got (%d,%d)", defReserve, defKeep, gotR, gotK)
	}

	// 2. Apply explicit health tuning override -> atomic 0600 JSON + recycled residents call succeeds.
	if _, err := ApplyPiCompactionTuningOverrideAndRecycle(
		agentDir,
		modelKey,
		PiCompactionTuningOverride{ReserveTokens: 12000, KeepRecentTokens: 6000},
		"test_apply",
		stateDir,
	); err != nil {
		t.Fatalf("apply tuning override: %v", err)
	}
	settingsPath := filepath.Join(agentDir, "settings.json")
	if runtime.GOOS != "windows" {
		info, err := os.Stat(settingsPath)
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 mode on settings.json, got err=%v mode=%v", err, info.Mode().Perm())
		}
	}
	gotR, gotK = readCompactionPair(t, settingsPath, modelKey)
	if gotR != 12000 || gotK != 6000 {
		t.Fatalf("expected tuned override (12000,6000), got (%d,%d)", gotR, gotK)
	}

	// 3. Subsequent routine SyncPiCompactionModelOverrides MUST NOT clobber the applied override!
	if err := SyncPiCompactionModelOverrides(agentDir, map[string]int{modelKey: 32768}, stateDir); err != nil {
		t.Fatalf("routine resync: %v", err)
	}
	gotR, gotK = readCompactionPair(t, settingsPath, modelKey)
	if gotR != 12000 || gotK != 6000 {
		t.Fatalf("routine sync clobbered tuning override! got (%d,%d)", gotR, gotK)
	}

	// 4. Revert restores exact default formula thresholds.
	if _, err := RevertPiCompactionTuningOverrideAndRecycle(agentDir, modelKey, 32768, "test_revert", stateDir); err != nil {
		t.Fatalf("revert tuning override: %v", err)
	}
	gotR, gotK = readCompactionPair(t, settingsPath, modelKey)
	if gotR != defReserve || gotK != defKeep {
		t.Fatalf("expected reverted defaults (%d,%d), got (%d,%d)", defReserve, defKeep, gotR, gotK)
	}
}

func readCompactionPair(t *testing.T, path, modelKey string) (int, int) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read settings.json: %v", err)
	}
	var doc struct {
		Compaction struct {
			ModelOverrides map[string]struct {
				ReserveTokens    int `json:"reserveTokens"`
				KeepRecentTokens int `json:"keepRecentTokens"`
			} `json:"modelOverrides"`
		} `json:"compaction"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse settings.json: %v", err)
	}
	ov := doc.Compaction.ModelOverrides[modelKey]
	return ov.ReserveTokens, ov.KeepRecentTokens
}

package main

import (
	"context"
	"math"
	"os"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	rmmodels "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	rmwireproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	rmnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/resourcemanager"
)

func newDaemonResourceManager(
	stateDir string,
	localDaemon *daemon.Daemon,
	localModels *rmmodels.Library,
	localSpeech *rmmodels.SpeechLibrary,
	localTts *rmmodels.TtsLibrary,
) *resourcemanager.Service {
	return resourcemanager.NewService(resourcemanager.Dependencies{
		StateDirectory:       stateDir,
		DaemonPID:            os.Getpid(),
		DaemonInstanceID:     rmwireproc.CurrentDaemonInstanceID(),
		IsRecentlyFinishedOp: daemon.IsRecentlyFinishedOperation,
		ActiveOperations: func() []resourcemanager.ActiveOperation {
			if localDaemon == nil {
				return nil
			}
			raw := localDaemon.ActiveOperationsSnapshot()
			out := make([]resourcemanager.ActiveOperation, 0, len(raw))
			for _, op := range raw {
				out = append(out, resourcemanager.ActiveOperation{
					OperationID: op.OperationID,
					AgentID:     op.AgentID,
					RunnerID:    op.RunnerID,
					RuntimeType: op.RuntimeType,
					TenantID:    op.TenantID,
					QueueWaitMs: op.QueueWaitMs,
				})
			}
			return out
		},
		CancelOperation: func(opID, reason string) (bool, rmwireproc.ReapReport, error) {
			if localDaemon == nil {
				return false, rmwireproc.ReapReport{}, nil
			}
			return localDaemon.CancelOperationByID(opID, reason)
		},
		LoadedModels: func() []resourcemanager.LoadedModel {
			return collectLoadedModels(localModels, localSpeech, localTts)
		},
		UnloadIdleModels: func(ctx context.Context, modelID string) (int, int64, error) {
			return unloadDaemonModels(ctx, localModels, localSpeech, localTts, modelID)
		},
		EvictIdleResidents: rmnative.EvictIdleResidents,
		ParkedResidentCount: func() int {
			return len(rmnative.ParkedResidentSnapshots())
		},
		ParkedResidentOpIDs: func() map[string]bool {
			snaps := rmnative.ParkedResidentSnapshots()
			out := make(map[string]bool, len(snaps))
			for _, snap := range snaps {
				if snap.LineageOpID != "" {
					out[snap.LineageOpID] = true
				}
			}
			return out
		},
		ParkedResidentHomes: func() []string {
			snaps := rmnative.ParkedResidentSnapshots()
			out := make([]string, 0, len(snaps))
			for _, snap := range snaps {
				if snap.RuntimeHome != "" {
					out = append(out, snap.RuntimeHome)
				}
			}
			return out
		},
		ApplyChildGuardPolicy: rmnative.SetChildResourceGuardOverride,
		ApplyResidentTTL:      rmnative.SetResidentIdleTTL,
		ApplyResidentCap: func(limit int) {
			rmnative.SetSharedResidentIdleCap(limit)
		},
		ApplyPressurePolicy: func(staggerEnabled bool, swapWarnBytes, swapCritBytes int64, ramWarnPct, ramCritPct float64) {
			daemon.SetMemoryPressurePolicy(daemon.MemoryPressurePolicy{
				StaggerEnabled:      staggerEnabled,
				SwapWarningBytes:    swapWarnBytes,
				SwapCriticalBytes:   swapCritBytes,
				RAMWarningAvailPct:  ramWarnPct,
				RAMCriticalAvailPct: ramCritPct,
			})
		},
	})
}

func collectLoadedModels(
	localModels *rmmodels.Library,
	localSpeech *rmmodels.SpeechLibrary,
	localTts *rmmodels.TtsLibrary,
) []resourcemanager.LoadedModel {
	var out []resourcemanager.LoadedModel
	if localModels != nil {
		if snap := localModels.Snapshot(); snap != nil {
			for _, m := range snap.Models {
				if m.State != "loaded" && m.State != "loading" {
					continue
				}
				mem := uint64ToInt64(m.MemoryBytes)
				engine := "local-llm"
				if strings.TrimSpace(m.Pool) != "" {
					engine = m.Pool
				}
				out = append(out, resourcemanager.LoadedModel{
					ModelID:     m.ID,
					Name:        m.Name,
					Kind:        "llm",
					Engine:      engine,
					MemoryBytes: mem,
					State:       m.State,
					CanUnload:   m.State == "loaded",
				})
			}
		}
	}
	if localSpeech != nil {
		if snap := localSpeech.Snapshot(); snap != nil && snap.Runtime != nil && snap.Runtime.ActiveModel != "" {
			mem := uint64ToInt64(snap.Runtime.VramUsedBytes + snap.Runtime.RamUsedBytes)
			out = append(out, resourcemanager.LoadedModel{
				ModelID:     "speech:" + snap.Runtime.ActiveModel,
				Name:        snap.Runtime.ActiveModel,
				Kind:        "stt",
				Engine:      "local-speech",
				MemoryBytes: mem,
				State:       "loaded",
				CanUnload:   true,
			})
		}
	}
	if localTts != nil {
		if snap := localTts.Snapshot(); snap != nil && snap.Runtime != nil && snap.Runtime.ActiveModel != "" {
			mem := uint64ToInt64(snap.Runtime.VramUsedBytes + snap.Runtime.RamUsedBytes)
			out = append(out, resourcemanager.LoadedModel{
				ModelID:     "tts:" + snap.Runtime.ActiveModel,
				Name:        snap.Runtime.ActiveModel,
				Kind:        "tts",
				Engine:      "local-tts",
				MemoryBytes: mem,
				State:       "loaded",
				CanUnload:   true,
			})
		}
	}
	return out
}

func unloadDaemonModels(
	ctx context.Context,
	localModels *rmmodels.Library,
	localSpeech *rmmodels.SpeechLibrary,
	localTts *rmmodels.TtsLibrary,
	targetID string,
) (int, int64, error) {
	before := collectLoadedModels(localModels, localSpeech, localTts)
	if len(before) == 0 {
		return 0, 0, nil
	}
	deadline := time.Now().Add(15 * time.Second)
	unloaded := 0
	var reclaimed int64

	if targetID != "" {
		if strings.HasPrefix(targetID, "speech:") {
			if localSpeech != nil {
				_, _ = localSpeech.Act(ctx, rmmodels.SpeechAction{Name: rmmodels.SpeechActionUnload}, deadline)
				unloaded = 1
			}
		} else if strings.HasPrefix(targetID, "tts:") {
			if localTts != nil {
				_, _ = localTts.Act(ctx, rmmodels.TtsAction{Name: rmmodels.TtsActionUnload}, deadline)
				unloaded = 1
			}
		} else if localModels != nil {
			_, _ = localModels.Act(ctx, rmmodels.Action{Name: rmmodels.ActionUnload, Model: targetID}, deadline)
			unloaded = 1
		}
		for _, m := range before {
			if m.ModelID == targetID {
				reclaimed += m.MemoryBytes
			}
		}
		return unloaded, reclaimed, nil
	}

	if localModels != nil {
		llmCount := 0
		for _, m := range before {
			if m.Kind == "llm" && m.CanUnload {
				llmCount++
				reclaimed += m.MemoryBytes
			}
		}
		if llmCount > 0 {
			localModels.UnloadAllLoaded(ctx)
			unloaded += llmCount
		}
	}
	if localSpeech != nil {
		for _, m := range before {
			if m.Kind == "stt" && m.CanUnload {
				_, _ = localSpeech.Act(ctx, rmmodels.SpeechAction{Name: rmmodels.SpeechActionUnload}, deadline)
				unloaded++
				reclaimed += m.MemoryBytes
			}
		}
	}
	if localTts != nil {
		for _, m := range before {
			if m.Kind == "tts" && m.CanUnload {
				_, _ = localTts.Act(ctx, rmmodels.TtsAction{Name: rmmodels.TtsActionUnload}, deadline)
				unloaded++
				reclaimed += m.MemoryBytes
			}
		}
	}
	return unloaded, reclaimed, nil
}

func uint64ToInt64(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v)
}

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
	svc := resourcemanager.NewService(resourcemanager.Dependencies{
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
		UnloadIdleModelsDetailed: func(ctx context.Context, modelID string) resourcemanager.ModelUnloadReport {
			return unloadDaemonModels(ctx, localModels, localSpeech, localTts, modelID)
		},
		EvictIdleResidents:         rmnative.EvictIdleResidents,
		EvictIdleResidentsDetailed: rmnative.EvictIdleResidentsDetailed,
		ParkedResidentCount: func() int {
			return len(rmnative.ParkedResidentSnapshots())
		},
		LiveResidents: func() []resourcemanager.LiveResident {
			snaps := rmnative.LiveResidentSnapshots()
			out := make([]resourcemanager.LiveResident, 0, len(snaps))
			for _, snap := range snaps {
				out = append(out, resourcemanager.LiveResident{
					PID:          snap.PID,
					Provider:     snap.Provider,
					AgentID:      snap.AgentID,
					ContextKey:   snap.ContextKey,
					LineageOpID:  snap.LineageOpID,
					ConsumerOpID: snap.ConsumerOpID,
					RuntimeHome:  snap.RuntimeHome,
					Parked:       snap.Parked,
					Prestart:     snap.Prestart,
				})
			}
			return out
		},
		ResolveDefaultChildGuard: func() string {
			return rmnative.ResolveChildResourceGuardMode(nil)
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
			if localDaemon != nil {
				localDaemon.NotifyHeartbeat()
			}
		},
	})
	daemon.SetOperationHygieneObserver(svc.RecordOperationHygieneReport)
	return svc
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
					CanUnload:   localModels.CanUnloadIdle(m.ID),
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
				CanUnload:   !localSpeech.IsBusy(),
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
				CanUnload:   !localTts.IsBusy(),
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
) resourcemanager.ModelUnloadReport {
	var report resourcemanager.ModelUnloadReport
	targetID = strings.TrimSpace(targetID)
	deadline := time.Now().Add(15 * time.Second)

	unloadSpeech := func(exactModel string) {
		if localSpeech == nil {
			if exactModel != "" {
				report.Requested++
				report.Failed++
				report.Failures = append(report.Failures, resourcemanager.ActionFailure{
					Target: "speech:" + exactModel,
					Code:   "model_not_found",
					Reason: "Local speech runtime is unavailable",
				})
			}
			return
		}
		snap := localSpeech.Snapshot()
		if snap == nil || snap.Runtime == nil || snap.Runtime.ActiveModel == "" {
			if exactModel != "" {
				report.Requested++
				report.Failed++
				report.Failures = append(report.Failures, resourcemanager.ActionFailure{
					Target: "speech:" + exactModel,
					Code:   "model_not_found",
					Reason: "Target local speech model is not loaded",
				})
			}
			return
		}
		if exactModel != "" && snap.Runtime.ActiveModel != exactModel {
			report.Requested++
			report.Failed++
			report.Failures = append(report.Failures, resourcemanager.ActionFailure{
				Target: "speech:" + exactModel,
				Code:   "model_not_found",
				Reason: "Target local speech model does not match active model",
			})
			return
		}
		report.Requested++
		if localSpeech.IsBusy() {
			report.SkippedBusy++
			if exactModel != "" {
				report.Failed++
				report.Failures = append(report.Failures, resourcemanager.ActionFailure{
					Target: "speech:" + snap.Runtime.ActiveModel,
					Code:   "model_busy",
					Reason: "Local speech model is currently busy",
				})
			}
			return
		}
		memBytes := uint64ToInt64(snap.Runtime.VramUsedBytes + snap.Runtime.RamUsedBytes)
		refusal, answered := localSpeech.Act(ctx, rmmodels.SpeechAction{Name: rmmodels.SpeechActionUnload}, deadline)
		if !answered || refusal != nil {
			report.Failed++
			code := "model_unload_failed"
			reason := "Local speech unload failed or timed out"
			if refusal != nil {
				if refusal.Code != "" {
					code = refusal.Code
				}
				if strings.TrimSpace(refusal.Detail) != "" {
					reason = strings.TrimSpace(refusal.Detail)
				}
			}
			report.Failures = append(report.Failures, resourcemanager.ActionFailure{
				Target: "speech:" + snap.Runtime.ActiveModel,
				Code:   code,
				Reason: reason,
			})
			return
		}
		report.Confirmed++
		report.ReclaimedBytes += memBytes
	}

	unloadTts := func(exactModel string) {
		if localTts == nil {
			if exactModel != "" {
				report.Requested++
				report.Failed++
				report.Failures = append(report.Failures, resourcemanager.ActionFailure{
					Target: "tts:" + exactModel,
					Code:   "model_not_found",
					Reason: "Local TTS runtime is unavailable",
				})
			}
			return
		}
		snap := localTts.Snapshot()
		if snap == nil || snap.Runtime == nil || snap.Runtime.ActiveModel == "" {
			if exactModel != "" {
				report.Requested++
				report.Failed++
				report.Failures = append(report.Failures, resourcemanager.ActionFailure{
					Target: "tts:" + exactModel,
					Code:   "model_not_found",
					Reason: "Target local TTS model is not loaded",
				})
			}
			return
		}
		if exactModel != "" && snap.Runtime.ActiveModel != exactModel {
			report.Requested++
			report.Failed++
			report.Failures = append(report.Failures, resourcemanager.ActionFailure{
				Target: "tts:" + exactModel,
				Code:   "model_not_found",
				Reason: "Target local TTS model does not match active model",
			})
			return
		}
		report.Requested++
		if localTts.IsBusy() {
			report.SkippedBusy++
			if exactModel != "" {
				report.Failed++
				report.Failures = append(report.Failures, resourcemanager.ActionFailure{
					Target: "tts:" + snap.Runtime.ActiveModel,
					Code:   "model_busy",
					Reason: "Local TTS model is currently busy",
				})
			}
			return
		}
		memBytes := uint64ToInt64(snap.Runtime.VramUsedBytes + snap.Runtime.RamUsedBytes)
		refusal, answered := localTts.Act(ctx, rmmodels.TtsAction{Name: rmmodels.TtsActionUnload}, deadline)
		if !answered || refusal != nil {
			report.Failed++
			code := "model_unload_failed"
			reason := "Local TTS unload failed or timed out"
			if refusal != nil {
				if refusal.Code != "" {
					code = refusal.Code
				}
				if strings.TrimSpace(refusal.Detail) != "" {
					reason = strings.TrimSpace(refusal.Detail)
				}
			}
			report.Failures = append(report.Failures, resourcemanager.ActionFailure{
				Target: "tts:" + snap.Runtime.ActiveModel,
				Code:   code,
				Reason: reason,
			})
			return
		}
		report.Confirmed++
		report.ReclaimedBytes += memBytes
	}

	mergeLLMReport := func(llmRep rmmodels.IdleModelUnloadReport) {
		report.Requested += llmRep.Requested
		report.Confirmed += llmRep.Confirmed
		report.SkippedBusy += llmRep.SkippedBusy
		report.Failed += llmRep.Failed
		report.ReclaimedBytes += llmRep.ReclaimedBytes
		for _, f := range llmRep.Failures {
			report.Failures = append(report.Failures, resourcemanager.ActionFailure{
				Target: f.ModelID,
				Code:   f.Code,
				Reason: f.Reason,
			})
		}
	}

	if targetID != "" {
		if exactSpeech, ok := strings.CutPrefix(targetID, "speech:"); ok {
			unloadSpeech(exactSpeech)
			return report
		}
		if exactTts, ok := strings.CutPrefix(targetID, "tts:"); ok {
			unloadTts(exactTts)
			return report
		}
		if localModels != nil {
			mergeLLMReport(localModels.UnloadIdleModels(ctx, targetID))
		} else {
			report.Requested = 1
			report.Failed = 1
			report.Failures = append(report.Failures, resourcemanager.ActionFailure{
				Target: targetID,
				Code:   "model_not_found",
				Reason: "Local model library is unavailable",
			})
		}
		return report
	}

	if localModels != nil {
		mergeLLMReport(localModels.UnloadIdleModels(ctx, ""))
	}
	unloadSpeech("")
	unloadTts("")
	return report
}

func uint64ToInt64(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v)
}

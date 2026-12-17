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
	if localDaemon != nil {
		rmwireproc.SetActiveOperationsProvider(func() map[string]bool {
			raw := localDaemon.ActiveOperationsSnapshot()
			if len(raw) == 0 {
				return nil
			}
			active := make(map[string]bool, len(raw))
			for _, op := range raw {
				if id := strings.TrimSpace(op.OperationID); id != "" {
					active[id] = true
				}
			}
			return active
		})
	}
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

	mergeSidecarResult := func(prefix string, res rmmodels.SidecarIdleUnloadResult) {
		report.Requested += res.Requested
		report.Confirmed += res.Confirmed
		report.SkippedBusy += res.SkippedBusy
		report.Failed += res.Failed
		report.ReclaimedBytes += res.ReclaimedBytes
		if res.Failed > 0 {
			target := prefix
			if res.ActiveModel != "" {
				target = prefix + ":" + res.ActiveModel
			}
			code := res.FailureCode
			if code == "" {
				code = "model_unload_failed"
			}
			report.Failures = append(report.Failures, resourcemanager.ActionFailure{
				Target: target,
				Code:   code,
				Reason: res.FailureReason,
			})
		}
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
			mergeSidecarResult("speech", localSpeech.UnloadIdleByID(ctx, exactSpeech, true, deadline))
			return report
		}
		if exactTts, ok := strings.CutPrefix(targetID, "tts:"); ok {
			mergeSidecarResult("tts", localTts.UnloadIdleByID(ctx, exactTts, true, deadline))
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
	if localSpeech != nil {
		mergeSidecarResult("speech", localSpeech.UnloadIdleByID(ctx, "", false, deadline))
	}
	if localTts != nil {
		mergeSidecarResult("tts", localTts.UnloadIdleByID(ctx, "", false, deadline))
	}
	return report
}

func uint64ToInt64(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v)
}

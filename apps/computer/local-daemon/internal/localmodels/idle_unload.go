package localmodels

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"strings"

	lmredact "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// IdleModelUnloadFailure records why one target model could not be unloaded.
type IdleModelUnloadFailure struct {
	ModelID string
	Code    string
	Reason  string
}

// IdleModelUnloadReport summarizes a safe lock-checked idle model unload pass.
type IdleModelUnloadReport struct {
	Requested      int
	Confirmed      int
	SkippedBusy    int
	Failed         int
	ReclaimedBytes int64
	Failures       []IdleModelUnloadFailure
}

func (l *Library) rowByIDLocked(modelID string) *wire.LocalModel {
	return l.rowLocked(func(item wire.LocalModel) bool { return item.ID == modelID })
}

func isUnloadTimeoutError(ctx context.Context, err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded)
}

// CanUnloadIdle reports whether modelID is currently loaded, unpinned, and free
// of active use leases or in-flight lifecycle work.
func (l *Library) CanUnloadIdle(modelID string) bool {
	if l == nil || strings.TrimSpace(modelID) == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.current == nil {
		return false
	}
	row := l.rowByIDLocked(modelID)
	if row == nil || row.State != "loaded" {
		return false
	}
	return l.idleUnloadBlockReasonLocked(modelID) == ""
}

func (l *Library) idleUnloadBlockReasonLocked(id string) string {
	if l.isModelPinnedByBackend(id) {
		return "model_pinned"
	}
	if _, running := l.jobs[id]; running {
		return "model_busy"
	}
	if _, probing := l.probes[id]; probing {
		return "model_busy"
	}
	if _, warming := l.prefixWarmups[id]; warming {
		return "model_busy"
	}
	if _, unloading := l.unloading[id]; unloading {
		return "model_busy"
	}
	if l.hasPendingOrActiveEngineUpgradeLocked(id) {
		return "model_busy"
	}
	if act := l.activity[id]; act != nil && act.activeLeases > 0 {
		return "model_busy"
	}
	return ""
}

// UnloadIdleModels unloads either one exact targetModelID (when non-empty) or
// every currently loaded idle model under lock protection, strictly skipping
// pinned models and models with active use leases (including standalone
// model_invoke leases) or in-flight load/probe/warmup/upgrade work.
func (l *Library) UnloadIdleModels(ctx context.Context, targetModelID string) IdleModelUnloadReport {
	var report IdleModelUnloadReport
	if l == nil {
		return report
	}
	targetModelID = strings.TrimSpace(targetModelID)
	tool := l.currentTool()
	hasLegacyTool := tool != nil && tool.installed()
	if !hasLegacyTool && !l.hasIdleUnloadableBackend() {
		if targetModelID != "" {
			report.Requested = 1
			report.Failed = 1
			report.Failures = append(report.Failures, IdleModelUnloadFailure{
				ModelID: targetModelID,
				Code:    "backend_unavailable",
				Reason:  "No local model unload backend available",
			})
		}
		return report
	}

	l.mu.Lock()
	if l.closed || l.current == nil {
		l.mu.Unlock()
		return report
	}
	var candidateIDs []string
	for _, m := range l.current.Models {
		if targetModelID != "" {
			if m.ID == targetModelID {
				candidateIDs = append(candidateIDs, m.ID)
				break
			}
			continue
		}
		if m.State == "loaded" {
			candidateIDs = append(candidateIDs, m.ID)
		}
	}
	l.mu.Unlock()

	if targetModelID != "" && len(candidateIDs) == 0 {
		report.Requested = 1
		report.Failed = 1
		report.Failures = append(report.Failures, IdleModelUnloadFailure{
			ModelID: targetModelID,
			Code:    "model_not_found",
			Reason:  "Target local model is not loaded",
		})
		return report
	}
	if len(candidateIDs) == 0 {
		return report
	}

	unloadedIDs := make(map[string]struct{}, len(candidateIDs))
	for _, modelID := range candidateIDs {
		report.Requested++

		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			break
		}
		ensure := l.ensures[modelID]
		if ensure == nil {
			ensure = &ensureLoad{turn: make(chan struct{}, 1)}
			l.ensures[modelID] = ensure
		}
		l.mu.Unlock()

		// Never block behind or tear down an incoming EnsureLoaded turn.
		select {
		case ensure.turn <- struct{}{}:
		default:
			report.SkippedBusy++
			if targetModelID != "" {
				report.Failed++
				report.Failures = append(report.Failures, IdleModelUnloadFailure{
					ModelID: modelID,
					Code:    "model_busy",
					Reason:  "Model is currently loading or in active use",
				})
			}
			continue
		}

		l.mu.Lock()
		if l.closed || l.current == nil {
			l.mu.Unlock()
			<-ensure.turn
			break
		}
		row := l.rowByIDLocked(modelID)
		if row == nil || row.State != "loaded" {
			l.mu.Unlock()
			<-ensure.turn
			if targetModelID != "" {
				report.Failed++
				report.Failures = append(report.Failures, IdleModelUnloadFailure{
					ModelID: modelID,
					Code:    "model_not_loaded",
					Reason:  "Model is not currently loaded",
				})
			}
			continue
		}
		if blockCode := l.idleUnloadBlockReasonLocked(modelID); blockCode != "" {
			l.mu.Unlock()
			<-ensure.turn
			report.SkippedBusy++
			if targetModelID != "" {
				report.Failed++
				reason := "Model is currently in active use"
				if blockCode == "model_pinned" {
					reason = "Model is pinned and cannot be unloaded as idle"
				}
				report.Failures = append(report.Failures, IdleModelUnloadFailure{
					ModelID: modelID,
					Code:    blockCode,
					Reason:  reason,
				})
			}
			continue
		}
		targetRow := *row
		l.unloading[modelID] = struct{}{}
		l.mu.Unlock()

		backend := l.idleUnloadBackendFor(targetRow)
		if backend == nil && !hasLegacyTool {
			l.mu.Lock()
			delete(l.unloading, modelID)
			l.mu.Unlock()
			<-ensure.turn
			report.Failed++
			report.Failures = append(report.Failures, IdleModelUnloadFailure{
				ModelID: modelID,
				Code:    "backend_unavailable",
				Reason:  "No unload backend for model",
			})
			continue
		}

		unloadCtx, cancel := context.WithTimeout(ctx, l.actionTimeout)
		var (
			stdout   []byte
			exitCode int
			err      error
		)
		if backend != nil {
			err = backend.UnloadModel(unloadCtx, modelID)
		} else {
			stdout, exitCode, err = l.runOnceWithTool(unloadCtx, tool, Action{Name: ActionUnload, Model: modelID})
		}
		cancel()

		l.mu.Lock()
		delete(l.unloading, modelID)
		l.mu.Unlock()
		<-ensure.turn

		var refusal *wire.LocalModelActionRefusal
		if backend == nil {
			refusal = documentRefusal(stdout, exitCode, err)
		}
		if err == nil && exitCode == 0 && refusal == nil {
			unloadedIDs[modelID] = struct{}{}
			report.Confirmed++
			if targetRow.MemoryBytes <= math.MaxInt64 {
				report.ReclaimedBytes += int64(targetRow.MemoryBytes)
			}
		} else {
			report.Failed++
			code := "model_unload_failed"
			reason := "Failed to unload local model"
			if isUnloadTimeoutError(ctx, err) {
				code = "model_unload_timeout"
				reason = "Timed out waiting for local model unload"
			} else if refusal != nil {
				if refusal.Code != "" {
					code = refusal.Code
				}
				if strings.TrimSpace(refusal.Detail) != "" {
					reason = clip(lmredact.Text(strings.TrimSpace(refusal.Detail)), 200)
				}
			} else if err != nil {
				reason = clip(lmredact.Text(err.Error()), 200)
			}
			report.Failures = append(report.Failures, IdleModelUnloadFailure{
				ModelID: modelID,
				Code:    code,
				Reason:  reason,
			})
			slog.Warn("local_models.idle_unload_action_failed", "model", modelID, "code", code, "exit_code", exitCode, "error", err)
		}
	}

	if len(unloadedIDs) > 0 {
		l.finalizeUnloadedModels(unloadedIDs)
		l.scheduleBackgroundRefresh()
	}
	return report
}

// ActiveJobCount reports the number of active speech CLI download, load, or
// adopted jobs. Active loopback transcription requests are intentionally
// excluded.
func (s *SpeechLibrary) ActiveJobCount() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for _, active := range s.jobs {
		if active > 0 {
			count += active
		}
	}
	if s.activeLoad != nil && s.jobs[s.activeLoad.model] == 0 {
		count++
	}
	if s.current != nil && s.current.Available {
		for _, model := range s.current.Models {
			if model.State != "downloading" && model.State != "loading" {
				continue
			}
			if s.jobs[model.ID] == 0 {
				count++
			}
		}
	}
	return count
}

// IsBusy reports whether local speech has any active download/load job or
// in-flight transcription request and should not be unloaded as idle.
func (s *SpeechLibrary) IsBusy() bool {
	if s == nil {
		return false
	}
	if s.ActiveJobCount() > 0 {
		return true
	}
	s.mu.Lock()
	busy := s.activeTranscribes > 0
	s.mu.Unlock()
	return busy
}

func (s *SpeechLibrary) trackActiveTranscribe() func() {
	s.mu.Lock()
	s.activeTranscribes++
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		if s.activeTranscribes > 0 {
			s.activeTranscribes--
		}
		s.mu.Unlock()
	}
}

// ActiveJobCount reports the number of active TTS CLI download, load, or
// adopted jobs. Active loopback synthesis requests are intentionally excluded.
func (t *TtsLibrary) ActiveJobCount() int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	count := 0
	for _, active := range t.jobs {
		if active > 0 {
			count += active
		}
	}
	if t.activeLoad != nil && t.jobs[t.activeLoad.model] == 0 {
		count++
	}
	if t.current != nil && t.current.Available {
		for _, model := range t.current.Models {
			if model.State != "downloading" && model.State != "loading" {
				continue
			}
			if t.jobs[model.ID] == 0 {
				count++
			}
		}
	}
	return count
}

// IsBusy reports whether local TTS has any active download/load job or
// in-flight synthesis request and should not be unloaded as idle.
func (t *TtsLibrary) IsBusy() bool {
	if t == nil {
		return false
	}
	if t.ActiveJobCount() > 0 {
		return true
	}
	t.mu.Lock()
	busy := t.activeSynthesizes > 0
	t.mu.Unlock()
	return busy
}

func (t *TtsLibrary) trackActiveSynthesize() func() {
	t.mu.Lock()
	t.activeSynthesizes++
	t.mu.Unlock()
	return func() {
		t.mu.Lock()
		if t.activeSynthesizes > 0 {
			t.activeSynthesizes--
		}
		t.mu.Unlock()
	}
}

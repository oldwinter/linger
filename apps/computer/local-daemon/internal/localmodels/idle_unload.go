package localmodels

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"strings"
	"time"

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
		l.markUnloadingLocked(modelID)
		l.mu.Unlock()

		backend := l.idleUnloadBackendFor(targetRow)
		if backend == nil && !hasLegacyTool {
			l.mu.Lock()
			l.clearUnloadingLocked(modelID)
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

		var refusal *wire.LocalModelActionRefusal
		if backend == nil {
			refusal = documentRefusal(stdout, exitCode, err)
		}
		if err == nil && exitCode == 0 && refusal == nil {
			// Retain l.unloading[modelID] AND ensure.turn across final state
			// writeback and pi-profile sync so a concurrent EnsureLoaded cannot
			// reload modelID and then be overwritten by stale unloaded state.
			l.finalizeUnloadedModels(map[string]struct{}{modelID: {}})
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

		l.mu.Lock()
		l.clearUnloadingLocked(modelID)
		l.mu.Unlock()
		<-ensure.turn
	}

	if len(unloadedIDs) > 0 {
		l.scheduleBackgroundRefresh()
	}
	return report
}

// SidecarIdleUnloadResult summarizes an atomic idle unload attempt against the
// local Speech (STT) or TTS library.
type SidecarIdleUnloadResult struct {
	ActiveModel    string
	Requested      int
	Confirmed      int
	SkippedBusy    int
	Failed         int
	ReclaimedBytes int64
	FailureCode    string
	FailureReason  string
}

func clampedUint64Bytes(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v)
}

func (s *SpeechLibrary) activeJobCountLocked() int {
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

func (s *SpeechLibrary) isBusyLocked() bool {
	return s.activeJobCountLocked() > 0 || s.activeTranscribes > 0 || s.unloading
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
	return s.activeJobCountLocked()
}

// IsBusy reports whether local speech has any active download/load job,
// in-flight transcription request, or unload in progress.
func (s *SpeechLibrary) IsBusy() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.isBusyLocked()
}

// UnloadIdleByID atomically verifies exact model identity and idle state under
// the speech library's locks before executing the unload so concurrent loads,
// transcriptions, or unloads cannot race between check and act.
func (s *SpeechLibrary) UnloadIdleByID(ctx context.Context, exactModelID string, requireExact bool, deadline time.Time) SidecarIdleUnloadResult {
	exactModelID = strings.TrimSpace(exactModelID)
	if requireExact && exactModelID == "" {
		return SidecarIdleUnloadResult{
			Requested:     1,
			Failed:        1,
			FailureCode:   "invalid_model_id",
			FailureReason: "Target local speech model ID is required",
		}
	}
	if s == nil {
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Local speech runtime is unavailable",
			}
		}
		return SidecarIdleUnloadResult{}
	}

	s.startMu.Lock()
	defer s.startMu.Unlock()

	s.mu.Lock()
	if s.closed || s.current == nil || s.current.Runtime == nil || strings.TrimSpace(s.current.Runtime.ActiveModel) == "" {
		s.mu.Unlock()
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Target local speech model is not loaded",
			}
		}
		return SidecarIdleUnloadResult{}
	}
	activeModel := strings.TrimSpace(s.current.Runtime.ActiveModel)
	if requireExact && activeModel != exactModelID {
		s.mu.Unlock()
		return SidecarIdleUnloadResult{
			ActiveModel:   exactModelID,
			Requested:     1,
			Failed:        1,
			FailureCode:   "model_not_found",
			FailureReason: "Target local speech model does not match active model",
		}
	}
	if s.isBusyLocked() {
		s.mu.Unlock()
		res := SidecarIdleUnloadResult{
			ActiveModel: activeModel,
			Requested:   1,
			SkippedBusy: 1,
		}
		if requireExact {
			res.Failed = 1
			res.FailureCode = "model_busy"
			res.FailureReason = "Local speech model is currently busy"
		}
		return res
	}
	memBytes := clampedUint64Bytes(s.current.Runtime.VramUsedBytes + s.current.Runtime.RamUsedBytes)
	s.unloading = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.unloading = false
		s.mu.Unlock()
	}()

	refusal, answered := s.unloadWhileHoldingStartMu(ctx, deadline)
	if !answered || refusal != nil {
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
		return SidecarIdleUnloadResult{
			ActiveModel:   activeModel,
			Requested:     1,
			Failed:        1,
			FailureCode:   code,
			FailureReason: reason,
		}
	}
	return SidecarIdleUnloadResult{
		ActiveModel:    activeModel,
		Requested:      1,
		Confirmed:      1,
		ReclaimedBytes: memBytes,
	}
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

func (t *TtsLibrary) activeJobCountLocked() int {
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

func (t *TtsLibrary) isBusyLocked() bool {
	return t.activeJobCountLocked() > 0 || t.activeSynthesizes > 0 || t.unloading
}

// ActiveJobCount reports the number of active TTS CLI download, load, or
// adopted jobs. Active loopback synthesis requests are intentionally excluded.
func (t *TtsLibrary) ActiveJobCount() int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.activeJobCountLocked()
}

// IsBusy reports whether local TTS has any active download/load job,
// in-flight synthesis request, or unload in progress.
func (t *TtsLibrary) IsBusy() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.isBusyLocked()
}

// UnloadIdleByID atomically verifies exact model identity and idle state under
// the TTS library's locks before executing the unload so concurrent loads,
// syntheses, or unloads cannot race between check and act.
func (t *TtsLibrary) UnloadIdleByID(ctx context.Context, exactModelID string, requireExact bool, deadline time.Time) SidecarIdleUnloadResult {
	exactModelID = strings.TrimSpace(exactModelID)
	if requireExact && exactModelID == "" {
		return SidecarIdleUnloadResult{
			Requested:     1,
			Failed:        1,
			FailureCode:   "invalid_model_id",
			FailureReason: "Target local TTS model ID is required",
		}
	}
	if t == nil {
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Local TTS runtime is unavailable",
			}
		}
		return SidecarIdleUnloadResult{}
	}

	t.startMu.Lock()
	defer t.startMu.Unlock()

	t.mu.Lock()
	if t.closed || t.current == nil || t.current.Runtime == nil || strings.TrimSpace(t.current.Runtime.ActiveModel) == "" {
		t.mu.Unlock()
		if requireExact {
			return SidecarIdleUnloadResult{
				ActiveModel:   exactModelID,
				Requested:     1,
				Failed:        1,
				FailureCode:   "model_not_found",
				FailureReason: "Target local TTS model is not loaded",
			}
		}
		return SidecarIdleUnloadResult{}
	}
	activeModel := strings.TrimSpace(t.current.Runtime.ActiveModel)
	if requireExact && activeModel != exactModelID {
		t.mu.Unlock()
		return SidecarIdleUnloadResult{
			ActiveModel:   exactModelID,
			Requested:     1,
			Failed:        1,
			FailureCode:   "model_not_found",
			FailureReason: "Target local TTS model does not match active model",
		}
	}
	if t.isBusyLocked() {
		t.mu.Unlock()
		res := SidecarIdleUnloadResult{
			ActiveModel: activeModel,
			Requested:   1,
			SkippedBusy: 1,
		}
		if requireExact {
			res.Failed = 1
			res.FailureCode = "model_busy"
			res.FailureReason = "Local TTS model is currently busy"
		}
		return res
	}
	memBytes := clampedUint64Bytes(t.current.Runtime.VramUsedBytes + t.current.Runtime.RamUsedBytes)
	t.unloading = true
	t.mu.Unlock()
	defer func() {
		t.mu.Lock()
		t.unloading = false
		t.mu.Unlock()
	}()

	refusal, answered := t.unloadWhileHoldingStartMu(ctx, deadline)
	if !answered || refusal != nil {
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
		return SidecarIdleUnloadResult{
			ActiveModel:   activeModel,
			Requested:     1,
			Failed:        1,
			FailureCode:   code,
			FailureReason: reason,
		}
	}
	return SidecarIdleUnloadResult{
		ActiveModel:    activeModel,
		Requested:      1,
		Confirmed:      1,
		ReclaimedBytes: memBytes,
	}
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

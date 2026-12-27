package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// ReloadAndWaitLoaded triggers an explicit load/reload action for modelID and
// verifies BOTH that the exact reload job itself exited cleanly with zero
// error (exit code 0, terminal "result" event, no refusal or error event) AND
// that the subsequent post-job snapshot refresh confirms a fresh terminal
// "loaded" state. Any refusal, error event, missing result event, non-zero
// exit code, a "result" event with explicit ok:false, or a "result" naming a
// different model fails closed even if status.json still reports a stale
// "loaded" row.
func (l *Library) ReloadAndWaitLoaded(ctx context.Context, modelID string, timeout time.Duration) error {
	_, err := l.reloadAndWaitLoadedInternal(ctx, modelID, timeout, nil, false, false, 0)
	return err
}

// ReloadAndWaitLoadedWithPreset behaves like ReloadAndWaitLoaded but binds an
// immutable candidate preset (or nil for clean defaults) directly to this
// reload attempt instead of re-reading disk after waiting on any prior load
// reservation.
func (l *Library) ReloadAndWaitLoadedWithPreset(ctx context.Context, modelID string, timeout time.Duration, preset *ModelPreset) error {
	_, err := l.ReloadAndWaitLoadedWithPresetResult(ctx, modelID, timeout, preset)
	return err
}

// ReloadAndWaitLoadedWithPresetResult behaves like ReloadAndWaitLoadedWithPreset
// and returns the exact generation and per-backend tuning/context tokens
// produced by this attempt (even on error) for CAS transaction compensation.
func (l *Library) ReloadAndWaitLoadedWithPresetResult(ctx context.Context, modelID string, timeout time.Duration, preset *ModelPreset) (PresetReloadResult, error) {
	return l.reloadAndWaitLoadedInternal(ctx, modelID, timeout, cloneModelPresetPtr(preset), true, false, 0)
}

func (l *Library) reloadAndWaitLoadedWithPreApplied(
	ctx context.Context,
	modelID string,
	timeout time.Duration,
	preset *ModelPreset,
	preAppliedOMLX bool,
	preAppliedOMLXEpoch uint64,
) (PresetReloadResult, error) {
	return l.reloadAndWaitLoadedInternal(ctx, modelID, timeout, cloneModelPresetPtr(preset), true, preAppliedOMLX, preAppliedOMLXEpoch)
}

func (l *Library) reloadAndWaitLoadedInternal(
	ctx context.Context,
	modelID string,
	timeout time.Duration,
	explicitPreset *ModelPreset,
	useExplicitPreset bool,
	preAppliedOMLX bool,
	preAppliedOMLXEpoch uint64,
) (PresetReloadResult, error) {
	if l == nil {
		return PresetReloadResult{}, &LocalModelLoadError{Code: CodeLoadFailed, ModelID: strings.TrimSpace(modelID)}
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return PresetReloadResult{}, nil
	}
	if timeout <= 0 {
		timeout = l.ensureLoadTimeout
		if timeout <= 0 {
			timeout = 25 * time.Second
		}
	}

	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return PresetReloadResult{}, errLibraryClosed
	}
	if l.hasPendingOrActiveEngineUpgradeLocked(id) || (l.jobs[id] != nil && l.jobs[id].action.Name == ActionUpgradeEngine) {
		l.mu.Unlock()
		return PresetReloadResult{}, &LocalModelLoadError{Code: CodeModelBusy, ModelID: id}
	}
	since := l.commits
	known := l.current != nil
	// Explicit reload fences any pending automatic restart at admission.
	startLogs := l.crashAutoRestartOnManualLoadStartLocked(id)
	l.mu.Unlock()
	emitCrashLogEntries(startLogs)

	budget, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Managed backends (for example oMLX) execute LoadModel synchronously inside
	// runBackendLoadAction and only answer nil after LoadModel returns nil and
	// Refresh completes.
	if backend, engine := l.backendForModelLoad(id); backend != nil {
		return l.reloadViaManagedBackend(ctx, budget, id, backend, engine, since, timeout, explicitPreset, useExplicitPreset, preAppliedOMLX, preAppliedOMLXEpoch)
	}
	if !known && l.hasLoadableBackend() {
		l.Refresh(budget)
		if backend, engine := l.backendForModelLoad(id); backend != nil {
			return l.reloadViaManagedBackend(ctx, budget, id, backend, engine, since, timeout, explicitPreset, useExplicitPreset, preAppliedOMLX, preAppliedOMLXEpoch)
		}
	}

	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return PresetReloadResult{}, &LocalModelLoadError{Code: CodeToolNotInstalled, ModelID: id}
	}
	return l.runSupervisedReload(ctx, budget, id, since, explicitPreset, useExplicitPreset)
}

func (l *Library) reloadViaManagedBackend(
	ctx, budget context.Context,
	id string,
	backend LoadableBackend,
	engine string,
	since uint64,
	timeout time.Duration,
	explicitPreset *ModelPreset,
	useExplicitPreset bool,
	preAppliedOMLX bool,
	preAppliedOMLXEpoch uint64,
) (PresetReloadResult, error) {
	reloadCtx, reloadCancel := context.WithCancel(budget)
	defer reloadCancel()
	presetGen := l.BeginPresetReload(id)
	capture := &presetReloadCapture{}
	res := PresetReloadResult{
		PresetGen:    presetGen,
		GenAllocated: true,
	}
	refusal, answered := l.runBackendLoadActionWithOptions(
		budget,
		id,
		backend,
		engine,
		time.Now().Add(timeout),
		backendLoadOptions{
			attemptCtx:          reloadCtx,
			presetGen:           presetGen,
			usePresetGen:        true,
			explicitPreset:      cloneModelPresetPtr(explicitPreset),
			useExplicitPreset:   useExplicitPreset,
			preAppliedOMLX:      preAppliedOMLX,
			preAppliedOMLXEpoch: preAppliedOMLXEpoch,
			reloadCapture:       capture,
		},
	)
	finalizeFailure := func() {
		reloadCancel()
		nextGen, ok := l.invalidatePresetGenerationIfWithNext(id, presetGen)
		capInvalidated, capPostGen, capSuperseded := capture.copyInto(&res)
		switch {
		case ok:
			res.PresetGen = nextGen
			res.Superseded = false
		case capInvalidated:
			res.PresetGen = capPostGen
			res.Superseded = capSuperseded
		default:
			res.PresetGen = 0
			res.Superseded = true
		}
	}
	if !answered {
		finalizeFailure()
		if err := ctx.Err(); err != nil {
			return res, err
		}
		return res, &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: id}
	}
	if refusal != nil {
		finalizeFailure()
		return res, l.reloadRefusalError(id, refusal)
	}
	if err := l.waitLoaded(ctx, budget, id, since, true); err != nil {
		finalizeFailure()
		return res, err
	}
	capture.copyInto(&res)
	return res, nil
}

func (l *Library) reloadRefusalError(id string, refusal *wire.LocalModelActionRefusal) error {
	if l.ctx.Err() != nil {
		return errLibraryClosed
	}
	code := CodeLoadFailed
	if refusal != nil && strings.TrimSpace(refusal.Code) != "" {
		code = strings.TrimSpace(refusal.Code)
	}
	return &LocalModelLoadError{Code: code, ModelID: id}
}

func (l *Library) runSupervisedReload(ctx, budget context.Context, id string, since uint64, explicitPreset *ModelPreset, useExplicitPreset bool) (PresetReloadResult, error) {
	defer l.beginUserPrefetchPreemption()()

	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		return PresetReloadResult{}, l.reloadRefusalError(id, refusal)
	}

	attemptCtx, attemptCancel := context.WithCancel(budget)
	defer attemptCancel()
	stopWatchLaunch := context.AfterFunc(launchCtx, attemptCancel)
	defer stopWatchLaunch()

	action := Action{Name: ActionLoad, Model: id}
	presetGen := l.BeginPresetReload(id)
	res := PresetReloadResult{
		PresetGen:    presetGen,
		GenAllocated: true,
	}
	l.mu.Lock()
	reservation, reservationOK := l.tryAcquireLoadReservationForModelLocked(id, "manual")
	l.mu.Unlock()
	reservationWait := !reservationOK
	outcomeCh := make(chan error, 1)
	var finishOnce sync.Once
	finish := func(err error) {
		finishOnce.Do(func() {
			outcomeCh <- err
		})
	}
	checkAttemptCancelled := func() error {
		if err := attemptCtx.Err(); err != nil {
			if l.ctx.Err() != nil {
				return errLibraryClosed
			}
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			return &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: id}
		}
		if !l.isPresetGenerationCurrent(id, presetGen) {
			return context.Canceled
		}
		return nil
	}

	go func() {
		defer l.wg.Done()
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.reload_worker_panic", "model", id, "panic", redact.Text(fmt.Sprint(r)))
				finish(&LocalModelLoadError{Code: CodeLoadFailed, ModelID: id})
			}
		}()
		defer l.leavePreLaunch()
		reservationTransferred := false
		defer func() {
			if !reservationTransferred {
				l.releaseLoadReservation(reservation)
			}
		}()
		if reservationWait {
			if !l.waitForLoadReservationAndUnload(attemptCtx, id, "manual", &reservation) {
				if err := checkAttemptCancelled(); err != nil {
					finish(err)
					return
				}
				finish(&LocalModelLoadError{Code: CodeLoadTimeout, ModelID: id})
				return
			}
		}
		if err := checkAttemptCancelled(); err != nil {
			finish(err)
			return
		}

		if !l.settled() {
			if err := l.awaitSettled(attemptCtx); err != nil {
				if fenced := l.checkLaunchAllowed(gen); fenced != nil {
					finish(l.reloadRefusalError(id, fenced))
					return
				}
				if cancelErr := checkAttemptCancelled(); cancelErr != nil {
					finish(cancelErr)
					return
				}
				finish(errLibraryClosed)
				return
			}
		}

		l.mu.Lock()
		known := l.current != nil
		settleWaited := l.settleWaited
		snapshotTrusted := !settleWaited || l.postSettleSnapshot
		l.mu.Unlock()
		if !known || !snapshotTrusted {
			l.Refresh(attemptCtx)
			if fenced := l.checkLaunchAllowed(gen); fenced != nil {
				finish(l.reloadRefusalError(id, fenced))
				return
			}
		}

		if fenced := l.checkLaunchAllowed(gen); fenced != nil {
			finish(l.reloadRefusalError(id, fenced))
			return
		}
		if err := checkAttemptCancelled(); err != nil {
			finish(err)
			return
		}

		// Strictly parse and validate presets BEFORE unloading any running
		// model or spawning a localmodels load child so a 0-byte or corrupt
		// presets file fails closed with zero child spawns. When the caller
		// bound an immutable explicit candidate preset, keep that candidate
		// instead of re-reading later deferred disk writes.
		var validatedPreset *ModelPreset
		if useExplicitPreset {
			validatedPreset = cloneModelPresetPtr(explicitPreset)
		} else {
			var presetErr error
			validatedPreset, presetErr = l.validateAndResolvePresetForToolLoad(id)
			if presetErr != nil {
				slog.Warn("local_models.preset_pre_load_apply_failed", "model", id, "error", redact.Text(presetErr.Error()))
				finish(fmt.Errorf("validate preset for %s: %w", id, presetErr))
				return
			}
		}

		refreshOnRefusal := false
		const forceBypassLeases = false
		var (
			needsReset        bool
			releaseReload     func()
			reloadInvalidated []string
			reloadCancels     []context.CancelFunc
			busyErr           error
		)
		reloadTransitionTransferred := false
		clearReloadTransition := func() {
			if releaseReload != nil {
				fn := releaseReload
				releaseReload = nil
				fn()
			}
		}
		defer func() {
			if !reloadTransitionTransferred {
				clearReloadTransition()
			}
		}()
		func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			if l.hasPendingOrActiveEngineUpgradeLocked(action.Model) || l.jobs[action.Model] != nil {
				busyErr = &LocalModelLoadError{Code: CodeModelBusy, ModelID: id}
				return
			}
			needsReset = l.needsUnloadBeforeLoadLocked(action.Model)
			var reserveErr error
			releaseReload, reserveErr = l.tryReserveUnloadWithOwnedReservationLocked([]string{action.Model}, forceBypassLeases, reservation)
			if reserveErr != nil {
				busyErr = &LocalModelLoadError{Code: CodeModelBusy, ModelID: id}
				return
			}
			if probeCancel := l.detachProbeCancelLocked(action.Model); probeCancel != nil {
				reloadCancels = append(reloadCancels, probeCancel)
			}
			var warmupCancels []context.CancelFunc
			reloadInvalidated, warmupCancels = l.cancelPrefixWarmupLocked(action.Model)
			reloadCancels = append(reloadCancels, warmupCancels...)
		}()
		if busyErr != nil {
			finish(busyErr)
			return
		}

		invokeCancelFuncs(reloadCancels)
		l.notifyBeforeModelTeardown()
		l.notifyPrefixWarmupInvalidatedModels(reloadInvalidated)

		if needsReset {
			l.cancelProbeOutsideLock(action.Model)
			unloadCtx, cancel := context.WithTimeout(attemptCtx, l.actionTimeout)
			stdout, exitCode, err := l.runOnce(unloadCtx, Action{Name: ActionUnload, Model: action.Model})
			cancel()
			if fenced := l.checkLaunchAllowed(gen); fenced != nil {
				finish(l.reloadRefusalError(id, fenced))
				return
			}
			if cancelErr := checkAttemptCancelled(); cancelErr != nil {
				finish(cancelErr)
				return
			}
			unloadRefusal := documentRefusal(stdout, exitCode, err)
			slog.Info("local_models.action_finished", "action", ActionUnload, "model", action.Model,
				"exit_code", exitCode, "refused", unloadRefusal != nil, "reason", "reset_before_reload")
			if unloadRefusal != nil {
				if attemptCtx.Err() == nil {
					l.refreshAfterModelTransition(attemptCtx, action.Model)
				}
				clearReloadTransition()
				finish(l.reloadRefusalError(id, unloadRefusal))
				return
			}
			// Clear the prior loaded session without deleting this reload
			// attempt's own presetGen token so internal health-failure pre-unload
			// cleanup never self-cancels the reload while still honoring
			// external cancellation, explicit unload, and StopAll.
			l.finalizeUnloadedModelsForReload(action.Model, presetGen)
			refreshOnRefusal = true
		}

		if err := checkAttemptCancelled(); err != nil {
			finish(err)
			return
		}

		output, err := l.jobOutput()
		if err != nil {
			slog.Warn("local_models.job_output_failed", "action", action.Name, "error", err)
			if refreshOnRefusal && attemptCtx.Err() == nil {
				l.refreshAfterModelTransition(attemptCtx, action.Model)
			}
			clearReloadTransition()
			if refreshOnRefusal && attemptCtx.Err() == nil {
				l.runtimeChanged()
			}
			finish(&LocalModelLoadError{Code: CodeToolFailed, ModelID: id})
			return
		}

		if err := checkAttemptCancelled(); err != nil {
			_ = output.Close()
			_ = os.Remove(output.Name())
			finish(err)
			return
		}

		if fenced := l.reserveLaunch(gen); fenced != nil {
			_ = output.Close()
			_ = os.Remove(output.Name())
			finish(l.reloadRefusalError(id, fenced))
			return
		}
		if err := checkAttemptCancelled(); err != nil {
			l.wg.Add(-2)
			_ = output.Close()
			_ = os.Remove(output.Name())
			finish(err)
			return
		}
		tool := l.currentTool()
		if tool == nil {
			l.wg.Add(-2)
			_ = output.Close()
			_ = os.Remove(output.Name())
			finish(&LocalModelLoadError{Code: CodeToolNotInstalled, ModelID: id})
			return
		}
		cmd := tool.command(l.environment, action)
		cmd.Stdout, cmd.Stderr = output, output
		process.Prepare(cmd)
		if err := cmd.Start(); err != nil {
			l.wg.Add(-2)
			_ = output.Close()
			_ = os.Remove(output.Name())
			slog.Warn("local_models.job_start_failed", "action", action.Name, "error", err)
			if refreshOnRefusal && attemptCtx.Err() == nil {
				l.refreshAfterModelTransition(attemptCtx, action.Model)
			}
			clearReloadTransition()
			if refreshOnRefusal && attemptCtx.Err() == nil {
				l.runtimeChanged()
			}
			finish(&LocalModelLoadError{Code: CodeToolFailed, ModelID: id})
			return
		}
		_ = output.Close()

		l.mu.Lock()
		fencedByStop := l.stoppingCount > 0 || l.stopGen != gen
		fencedByAttempt := !fencedByStop && (attemptCtx.Err() != nil || !l.isPresetGenerationCurrentLocked(id, presetGen))
		l.mu.Unlock()
		if fencedByStop || fencedByAttempt {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			_ = os.Remove(output.Name())
			l.wg.Add(-2)
			if fencedByStop {
				ref := stoppingRefusal
				finish(l.reloadRefusalError(id, &ref))
			} else if cancelErr := checkAttemptCancelled(); cancelErr != nil {
				finish(cancelErr)
			} else {
				finish(context.Canceled)
			}
			return
		}

		slog.Info("local_models.job_started", "action", action.Name, "model", action.Model, "pid", cmd.Process.Pid)
		exited := make(chan int, 1)
		go func() {
			_ = cmd.Wait()
			exited <- cmd.ProcessState.ExitCode()
		}()
		events := make(chan libraryEvent, 64)
		ended := make(chan jobTailResult, 1)
		go func() {
			defer l.wg.Done()
			ended <- l.tail(action, output.Name(), exited, events)
		}()
		reservationTransferred = true
		reloadTransitionTransferred = true
		go func() {
			defer l.wg.Done()
			defer func() {
				if r := recover(); r != nil {
					slog.Error("local_models.reload_supervisor_panic", "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
					finish(&LocalModelLoadError{Code: CodeLoadFailed, ModelID: action.Model})
				}
			}()
			l.superviseReloadJob(action, events, ended, refreshOnRefusal, finish, reservation, releaseReload, presetGen, validatedPreset)
		}()
	}()

	invalidateFailure := func() {
		attemptCancel()
		nextGen, ok := l.invalidatePresetGenerationIfWithNext(id, presetGen)
		if ok {
			res.PresetGen = nextGen
			res.Superseded = false
		} else {
			res.PresetGen = 0
			res.Superseded = true
		}
	}

	select {
	case jobErr := <-outcomeCh:
		if jobErr != nil {
			invalidateFailure()
			return res, jobErr
		}
		if err := l.waitLoaded(ctx, budget, id, since, true); err != nil {
			invalidateFailure()
			return res, err
		}
		return res, nil
	case <-budget.Done():
		invalidateFailure()
		if err := ctx.Err(); err != nil {
			return res, err
		}
		return res, &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: id}
	case <-l.ctx.Done():
		invalidateFailure()
		return res, errLibraryClosed
	}
}

// reloadResultEventFailure reports whether a terminal "result" event must be
// rejected as a reload failure: an explicit ok:false, or a returned model
// (string form or object .id) that does not match the model the reload was
// asked for. The returned code is the tool's own error code when present.
func reloadResultEventFailure(event libraryEvent, wantModel string) (failed bool, code string) {
	code = strings.TrimSpace(event.Code)
	if code == "" {
		code = CodeLoadFailed
	}
	if event.OK != nil && !*event.OK {
		return true, code
	}
	if got := reloadResultModelID(event); got != "" && got != wantModel {
		return true, code
	}
	return false, code
}

// reloadResultModelID extracts the model ID a result event names, accepting
// both the string form ("model":"<id>") and the object form
// ("model":{"id":"<id>"}). It returns "" when the event names no model.
func reloadResultModelID(event libraryEvent) string {
	if len(event.Model) == 0 {
		return ""
	}
	var id string
	if json.Unmarshal(event.Model, &id) == nil {
		return strings.TrimSpace(id)
	}
	var obj struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(event.Model, &obj) == nil {
		return strings.TrimSpace(obj.ID)
	}
	return ""
}

func (l *Library) superviseReloadJob(
	action Action,
	events <-chan libraryEvent,
	ended <-chan jobTailResult,
	refreshOnRefusal bool,
	finish func(error),
	reservation *loadReservation,
	releaseReload func(),
	presetGen uint64,
	validatedPreset *ModelPreset,
) {
	clearReloadTransition := func() {
		if releaseReload != nil {
			fn := releaseReload
			releaseReload = nil
			fn()
		}
	}
	releaseReservation := func() {
		if reservation != nil {
			res := reservation
			reservation = nil
			l.releaseLoadReservation(res)
		}
	}
	var (
		jobPtr           *job
		reaped           bool
		callbackPanicked bool
		finalErr         error
	)
	clearOwnedJobLocked := func() {
		if jobPtr == nil {
			return
		}
		if l.jobs[action.Model] == jobPtr {
			delete(l.jobs, action.Model)
			l.jobEnded[action.Model] = l.commits
		}
		jobPtr = nil
	}
	// Defer #1 (runs LAST): release owned job, reload lease barrier, load
	// reservation, and notify finish ONLY AFTER Defer #2 has drained child
	// events, reaped the child, and committed final post-reap Refresh.
	defer func() {
		if jobPtr != nil {
			l.mu.Lock()
			clearOwnedJobLocked()
			l.mu.Unlock()
		}
		clearReloadTransition()
		releaseReservation()
		if finalErr != nil {
			finish(finalErr)
		}
	}()
	// Defer #2 (runs FIRST on any unexpected panic): keep the reload lease
	// barrier held while draining events, reaping the child, clearing ONLY the
	// owned job, and running the final post-reap Refresh so leases never reopen
	// while the child is running or against stale cached state.
	defer func() {
		r := recover()
		if r == nil {
			return
		}
		slog.Error("local_models.reload_supervisor_panic", "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
		if !reaped {
			for range events {
			}
			<-ended
			reaped = true
		}
		l.mu.Lock()
		clearOwnedJobLocked()
		l.downloadTracker.clear(action.Model)
		l.jobEnded[action.Model] = l.commits
		l.evictThinkingControlsForModelLocked(action.Model)
		probeCancel := l.detachProbeCancelLocked(action.Model)
		l.mu.Unlock()
		invokeHookSafely("local_models.reload_panic_probe_cancel_panic", action.Model, probeCancel)
		if l.ctx.Err() == nil {
			_, _ = l.commitAfterModelTransition(l.ctx, action.Model, "local_models.reload_panic_refresh_panic")
		}
		finalErr = &LocalModelLoadError{Code: CodeLoadFailed, ModelID: action.Model}
	}()
	answered := false
	accepted := false
	var initialRefusal *wire.LocalModelActionRefusal
	markOutcome := func(refusal *wire.LocalModelActionRefusal) {
		if answered {
			return
		}
		answered = true
		accepted = refusal == nil
		initialRefusal = refusal
		if accepted {
			candidate := &job{action: action}
			l.mu.Lock()
			var warmupCancels []context.CancelFunc
			if probeCancel := l.detachProbeCancelLocked(action.Model); probeCancel != nil {
				warmupCancels = append(warmupCancels, probeCancel)
			}
			_, prefixCancels := l.cancelPrefixWarmupLocked(action.Model)
			warmupCancels = append(warmupCancels, prefixCancels...)
			if l.jobs[action.Model] == nil {
				l.jobs[action.Model] = candidate
				jobPtr = candidate
			}
			delete(l.causes, action.Model)
			l.mu.Unlock()
			if invokeHookSafely("local_models.reload_cancel_panic", action.Model, func() {
				invokeCancelFuncs(warmupCancels)
			}) {
				callbackPanicked = true
			}
		}
	}

	var final *libraryEvent
	var errorEvent *libraryEvent
	phaseGroup := ""
	for event := range events {
		switch event.Event {
		case "progress":
			markOutcome(nil)
			nextGroup := libraryEventPhaseGroup(event)
			if nextGroup != phaseGroup {
				phaseGroup = nextGroup
				if invokeHookSafely("local_models.reload_phase_panic", action.Model, func() {
					l.phaseStarted(event)
				}) {
					callbackPanicked = true
				}
			} else {
				if invokeHookSafely("local_models.reload_progress_panic", action.Model, func() {
					l.progress(event)
				}) {
					callbackPanicked = true
				}
			}
		case "result":
			ev := event
			if failed, code := reloadResultEventFailure(event, action.Model); failed {
				// A terminal "result" that reports ok:false or names a
				// different model never counts as reload success: latch it
				// as an error event (carrying the tool's own error code,
				// mirroring setup_cli's prepare forwarding) BEFORE the
				// post-job snapshot is trusted, so an unchanged stale
				// "loaded" row cannot complete the reset.
				markOutcome(nil)
				ev.Code = code
				errorEvent = &ev
				final = &ev
			} else {
				markOutcome(nil)
				final = &ev
			}
		case "error":
			markOutcome(event.refusal())
			ev := event
			errorEvent = &ev
			final = &ev
		}
	}

	tailRes := <-ended
	reaped = true
	exitCode := tailRes.exitCode
	if l.ctx.Err() != nil {
		finalErr = errLibraryClosed
		return
	}
	if !answered {
		noEventAttrs := []any{"action", action.Name, "model", action.Model, "exit_code", exitCode}
		if len(tailRes.stderrTail) > 0 {
			noEventAttrs = append(noEventAttrs, "stderr_tail", clipTail(strings.Join(tailRes.stderrTail, "\n"), 1000))
		}
		if tailRes.suppressed > 0 {
			noEventAttrs = append(noEventAttrs, "stderr_suppressed", tailRes.suppressed)
		}
		slog.Warn("local_models.job_without_events", noEventAttrs...)
		markOutcome(&wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels exited without a result"})
	}

	// Only accept the reload job as succeeded when it was accepted, emitted no
	// error event, produced a terminal "result" event, and exited with code 0.
	succeeded := accepted && errorEvent == nil && final != nil && final.Event == "result" && exitCode == 0
	var jobErr error
	if !succeeded {
		switch {
		case !accepted && initialRefusal != nil:
			jobErr = l.reloadRefusalError(action.Model, initialRefusal)
		case errorEvent != nil:
			code := strings.TrimSpace(errorEvent.Code)
			if code == "" {
				code = CodeLoadFailed
			}
			jobErr = &LocalModelLoadError{Code: code, ModelID: action.Model}
		default:
			jobErr = &LocalModelLoadError{Code: CodeToolFailed, ModelID: action.Model}
		}
	} else if callbackPanicked {
		jobErr = &LocalModelLoadError{Code: CodeLoadFailed, ModelID: action.Model}
	}

	outcome := "failed"
	if succeeded {
		outcome = "succeeded"
	} else if errorEvent != nil && errorEvent.Code != "" {
		outcome = errorEvent.Code
	} else if final != nil && final.Code != "" {
		outcome = final.Code
	}
	attrs := []any{"action", action.Name, "model", action.Model,
		"exit_code", exitCode, "outcome", outcome, "accepted", accepted}
	if errorEvent != nil && strings.TrimSpace(errorEvent.Detail) != "" {
		attrs = append(attrs, "detail", redact.Text(clip(strings.TrimSpace(errorEvent.Detail), 500)))
	}
	if !succeeded && len(tailRes.stderrTail) > 0 {
		attrs = append(attrs, "stderr_tail", clipTail(strings.Join(tailRes.stderrTail, "\n"), 1000))
	}
	if tailRes.suppressed > 0 {
		attrs = append(attrs, "stderr_suppressed", tailRes.suppressed)
	}
	slog.Info("local_models.job_finished", attrs...)

	if !accepted {
		if refreshOnRefusal {
			_, _ = l.commitAfterModelTransition(l.ctx, action.Model, "local_models.reload_refresh_panic")
		}
		clearReloadTransition()
		releaseReservation()
		if refreshOnRefusal {
			invokeHookSafely("local_models.reload_runtime_changed_panic", action.Model, l.runtimeChanged)
		}
		finish(jobErr)
		return
	}

	l.mu.Lock()
	clearOwnedJobLocked()
	l.downloadTracker.clear(action.Model)
	l.jobEnded[action.Model] = l.commits
	l.evictThinkingControlsForModelLocked(action.Model)
	probeCancel := l.detachProbeCancelLocked(action.Model)
	prober := l.prober
	if succeeded {
		delete(l.piInstances, action.Model)
		l.touchActivityLocked(action.Model)
		l.bumpLoadCommitEpochLocked(action.Model)
	}
	if errorEvent != nil {
		if cause := errorEvent.cause(); cause != nil {
			l.causes[action.Model] = cause
		}
	}
	l.mu.Unlock()
	if invokeHookSafely("local_models.reload_probe_cancel_panic", action.Model, probeCancel) {
		callbackPanicked = true
		if jobErr == nil {
			jobErr = &LocalModelLoadError{Code: CodeLoadFailed, ModelID: action.Model}
		}
	}
	if prober != nil && prober.cache != nil {
		prober.cache.delete(action.Model)
	}

	if succeeded {
		l.FreezeLoadedPresetIfGeneration(action.Model, presetGen, validatedPreset)
		if tool := l.currentTool(); tool != nil {
			if models, exists := ReadResumeLocalModels(tool.StateDirectory); exists && len(models) == 0 {
				if err := ClearResumeLocalModels(tool.StateDirectory); err != nil {
					slog.Warn("local_models.standby_resume_clear_failed", "error", err)
				}
			}
		}
	}
	snap, refreshPanicked := l.commitAfterModelTransition(l.ctx, action.Model, "local_models.reload_refresh_panic")
	if refreshPanicked {
		callbackPanicked = true
		if jobErr == nil {
			jobErr = &LocalModelLoadError{Code: CodeLoadFailed, ModelID: action.Model}
		}
	}
	clearReloadTransition()
	releaseReservation()
	// Explicit reload success resets the crash breaker only after the
	// settled refresh confirms "loaded" (the helper re-checks under mu).
	if succeeded && jobErr == nil {
		l.mu.Lock()
		resetLogs := l.crashAutoRestartOnManualLoadSuccessLocked(action.Model)
		l.mu.Unlock()
		emitCrashLogEntries(resetLogs)
		if snap.Available {
			invokeHookSafely("local_models.reload_warmup_panic", action.Model, func() {
				l.reconcilePostTransitionPrefixWarmup(action.Model)
			})
		}
	}
	invokeHookSafely("local_models.reload_runtime_changed_panic", action.Model, l.runtimeChanged)
	finish(jobErr)
}

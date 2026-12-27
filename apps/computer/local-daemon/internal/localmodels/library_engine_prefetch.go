package localmodels

import (
	"context"
	"log/slog"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultEnginePrefetchPerModelTimeout = 10 * time.Minute
	enginePrefetchYieldPollInterval      = 250 * time.Millisecond
	enginePrefetchYieldJoinTimeout       = 50 * time.Millisecond
	maxEnginePrefetchOutputBytes         = 1 << 20
)

// EnginePrefetchReport summarizes one background --stage-only engine pre-warming pass.
type EnginePrefetchReport struct {
	Staged    []string
	Skipped   []string
	Failed    []string
	Preempted bool
}

func (l *Library) hasActiveInferenceLeasesLocked() bool {
	for _, act := range l.activity {
		if act != nil && act.activeLeases > 0 {
			return true
		}
	}
	return false
}

func (l *Library) hasActiveJobsLocked() bool {
	if len(l.jobs) > 0 || l.activePreLaunch > 0 || l.activeUpgradeLaunches > 0 || len(l.activeUpgradeModels) > 0 || len(l.unloading) > 0 || len(l.engineUpgrades) > 0 {
		return true
	}
	if l.current != nil {
		for i := range l.current.Models {
			if l.isAdoptedJobLocked(&l.current.Models[i]) {
				return true
			}
		}
	}
	return false
}

func safeShouldYield(shouldYield func() bool) (yield bool) {
	if shouldYield == nil {
		return false
	}
	defer func() {
		if recover() != nil {
			slog.Warn("local_models.engine_prefetch.should_yield_panicked", "recovered", true)
			yield = true
		}
	}()
	return shouldYield()
}

func (l *Library) enterPrefetchYield() {
	l.mu.Lock()
	l.prefetchYieldInFlight++
	l.mu.Unlock()
}

func (l *Library) leavePrefetchYield() {
	l.mu.Lock()
	if l.prefetchYieldInFlight > 0 {
		l.prefetchYieldInFlight--
	}
	l.mu.Unlock()
}

func (l *Library) evalShouldYield(ctx context.Context, shouldYield func() bool) bool {
	if shouldYield == nil {
		return false
	}
	if ctx.Err() != nil {
		return true
	}
	l.enterPrefetchYield()
	resCh := make(chan bool, 1)
	go func() {
		yield := true
		defer func() {
			l.leavePrefetchYield()
			resCh <- yield
		}()
		if ctx.Err() != nil {
			return
		}
		yield = safeShouldYield(shouldYield)
	}()
	select {
	case yield := <-resCh:
		return yield
	case <-ctx.Done():
		timer := time.NewTimer(enginePrefetchYieldJoinTimeout)
		defer timer.Stop()
		select {
		case <-resCh:
		case <-timer.C:
		}
		return true
	}
}

func (l *Library) isBackgroundPrefetchBlockedLocked() bool {
	return l.closed ||
		l.stoppingCount > 0 ||
		l.prefetchUserPreempt > 0 ||
		l.hasActiveJobsLocked() ||
		l.hasActiveInferenceLeasesLocked()
}

// StageDriftedEnginesBackground runs sequential, low-priority `--stage-only`
// engine pre-warming for installed models whose inference engine drifted after
// a localmodels kit swap.
//
// Invariants:
//   - Processes at most one model at a time (never parallel).
//   - Never restarts a loaded inference server and never emits user-facing
//     engine-upgrade failure notices.
//   - Yields immediately when a user library action starts, active CLI jobs or
//     inference leases are present, `shouldYield()` returns true, or the
//     Library/context is shutting down.
//   - Skips loaded Windows PolyStrata models to avoid locked-binary contention
//     on Windows.
func (l *Library) StageDriftedEnginesBackground(
	ctx context.Context,
	goos string,
	shouldYield func() bool,
) EnginePrefetchReport {
	var report EnginePrefetchReport
	if l == nil {
		return report
	}
	if ctx == nil {
		ctx = l.ctx
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if goos == "" {
		goos = runtime.GOOS
	}

	tool := l.currentTool()
	if tool == nil || !tool.installed() || !tool.SupportsEngineUpgrade() {
		return report
	}

	if ctx.Err() != nil {
		report.Preempted = true
		return report
	}

	l.mu.Lock()
	if l.prefetchActive || l.prefetchYieldInFlight > 0 || l.isBackgroundPrefetchBlockedLocked() || (l.ctx != nil && l.ctx.Err() != nil) {
		l.mu.Unlock()
		report.Preempted = true
		return report
	}
	runCtx, cancel := context.WithCancel(ctx)
	stopWatch := func() bool { return false }
	if l.ctx != nil {
		stopWatch = context.AfterFunc(l.ctx, cancel)
	}
	l.prefetchCancel = cancel
	l.prefetchActive = true
	if l.stagedPrefetchTargets == nil {
		l.stagedPrefetchTargets = make(map[string]string)
	}
	l.mu.Unlock()

	defer func() {
		stopWatch()
		cancel()
		l.mu.Lock()
		l.prefetchActive = false
		l.prefetchCancel = nil
		l.mu.Unlock()
	}()

	isBusy := func() bool {
		if runCtx.Err() != nil {
			return true
		}
		l.mu.Lock()
		blocked := l.isBackgroundPrefetchBlockedLocked()
		l.mu.Unlock()
		if blocked {
			return true
		}
		return l.evalShouldYield(runCtx, shouldYield)
	}

	if isBusy() {
		report.Preempted = true
		return report
	}

	snap := l.Snapshot()
	if snap == nil || !snap.Available {
		refreshed := l.Refresh(runCtx)
		snap = &refreshed
	}
	if snap == nil || !snap.Available {
		if runCtx.Err() != nil || isBusy() {
			report.Preempted = true
		}
		return report
	}

	type candidate struct {
		id            string
		state         string
		engine        string
		targetVersion string
	}
	var candidates []candidate
	for _, model := range snap.Models {
		if model.State != "idle" && model.State != "loaded" {
			continue
		}
		if model.EngineUpdate == nil || !model.EngineUpdate.Available || !model.EngineUpdate.Upgradeable {
			continue
		}
		candidates = append(candidates, candidate{
			id:            model.ID,
			state:         model.State,
			engine:        model.Engine,
			targetVersion: strings.TrimSpace(model.EngineUpdate.TargetVersion),
		})
	}
	if len(candidates) == 0 {
		return report
	}

	for _, cand := range candidates {
		if isBusy() {
			report.Preempted = true
			return report
		}

		if shouldSkipBackgroundPrefetchForModel(goos, cand.state, cand.engine) {
			report.Skipped = append(report.Skipped, cand.id)
			continue
		}

		l.mu.Lock()
		_, jobRunning := l.jobs[cand.id]
		hasUpgrade := l.hasPendingOrActiveEngineUpgradeLocked(cand.id)
		unloading := l.isUnloadingLocked(cand.id)
		alreadyStaged := cand.targetVersion != "" && l.stagedPrefetchTargets[cand.id] == cand.targetVersion
		l.mu.Unlock()
		if jobRunning || hasUpgrade || unloading || alreadyStaged {
			report.Skipped = append(report.Skipped, cand.id)
			continue
		}

		currentTool := l.currentTool()
		if currentTool == nil || !currentTool.installed() || !currentTool.SupportsEngineUpgrade() {
			report.Preempted = true
			return report
		}

		stageAction := Action{
			Name:      ActionUpgradeEngine,
			Model:     cand.id,
			StageOnly: true,
		}
		stageCtx, stageCancel := context.WithTimeout(runCtx, defaultEnginePrefetchPerModelTimeout)
		var stopYieldWatcher func() bool
		var yieldedByWatcher atomic.Bool
		if shouldYield != nil {
			watchDone := make(chan struct{})
			watcherExited := make(chan struct{})
			l.enterPrefetchYield()
			go func() {
				defer close(watcherExited)
				defer l.leavePrefetchYield()
				ticker := time.NewTicker(enginePrefetchYieldPollInterval)
				defer ticker.Stop()
				for {
					select {
					case <-watchDone:
						return
					case <-stageCtx.Done():
						return
					case <-ticker.C:
						select {
						case <-watchDone:
							return
						case <-stageCtx.Done():
							return
						default:
						}
						if runCtx.Err() != nil {
							return
						}
						if safeShouldYield(shouldYield) {
							yieldedByWatcher.Store(true)
							stageCancel()
							return
						}
						select {
						case <-watchDone:
							return
						case <-stageCtx.Done():
							return
						default:
						}
						if runCtx.Err() != nil {
							return
						}
					}
				}
			}()
			stopYieldWatcher = func() bool {
				close(watchDone)
				stageCancel()
				timer := time.NewTimer(enginePrefetchYieldJoinTimeout)
				defer timer.Stop()
				select {
				case <-watcherExited:
					return false
				case <-timer.C:
					return true
				}
			}
		}
		_, stderr, exitCode, err := currentTool.runBuffered(
			stageCtx,
			l.environment,
			"",
			"engine-prefetch",
			maxEnginePrefetchOutputBytes,
			currentTool.arguments(stageAction),
			nil,
		)
		watcherDetached := false
		if stopYieldWatcher != nil {
			watcherDetached = stopYieldWatcher()
		}
		stageCancel()

		if runCtx.Err() != nil || yieldedByWatcher.Load() || watcherDetached || isBusy() {
			report.Preempted = true
			return report
		}
		if err != nil || exitCode != 0 {
			slog.Warn("local_models.engine_prefetch.stage_failed",
				"model", cand.id,
				"exit_code", exitCode,
				"error", err,
				"stderr", summarizeSmokeStderr(stderr),
			)
			report.Failed = append(report.Failed, cand.id)
			continue
		}

		l.mu.Lock()
		if cand.targetVersion != "" && l.stagedPrefetchTargets != nil {
			l.stagedPrefetchTargets[cand.id] = cand.targetVersion
		}
		l.mu.Unlock()
		report.Staged = append(report.Staged, cand.id)
		slog.Info("local_models.engine_prefetch.staged",
			"model", cand.id,
			"target_version", cand.targetVersion,
		)
	}

	return report
}

// shouldSkipBackgroundPrefetchForModel enforces the Windows PolyStrata guard so
// background --stage-only prefetch never contends with loaded Windows executables.
func shouldSkipBackgroundPrefetchForModel(goos, state, engine string) bool {
	return goos == "windows" && state == "loaded" && isPolyStrataEngine(normalizeEngineName(engine))
}

// Compile-time check that wire.LocalModel stays imported for snapshot fields.
var _ wire.LocalModel

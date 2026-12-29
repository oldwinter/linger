package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultPrefixWarmupRetryBaseDelay = 15 * time.Second
	defaultPrefixWarmupMaxRetries     = 3

	// PrefixWarmupModeNone disables post-load prefix warm-up for unsupported engines.
	PrefixWarmupModeNone = ""
	// PrefixWarmupModeStrataPin warms up and pins static prefixes via managed Kit plans.
	PrefixWarmupModeStrataPin = "strata_pin"
	// PrefixWarmupModeOMLXPrefill warms up oMLX/MLX models via direct prompt prefill.
	PrefixWarmupModeOMLXPrefill = "omlx_prefill"
)

// PrefixWarmupModeForEngine returns the prefix warm-up strategy for engine.
func PrefixWarmupModeForEngine(engine string) string {
	switch normalizeEngineName(engine) {
	case "polystrata", "strata":
		return PrefixWarmupModeStrataPin
	case EngineOMLX, EngineMLX:
		return PrefixWarmupModeOMLXPrefill
	default:
		return PrefixWarmupModeNone
	}
}

// PrefixWarmupTarget identifies a loaded local model eligible for post-load
// static system-prompt prefix warm-up and KV pinning.
type PrefixWarmupTarget struct {
	Plan            *PrefixWarmupPlan
	Efforts         []string
	DefaultEffort   string
	EngineFamily    string
	Engine          string
	EngineLabel     string
	WarmupMode      string
	ModelID         string
	PiModel         string
	Pool            string
	PoolTotalBytes  uint64
	EndpointBaseURL string
	EndpointAPIKey  string
	ContextTokens   uint64
	// BeginIdleStep waits (until waitCtx expires) until the model has no active
	// user leases and atomically registers a preemption handle derived from
	// stepParentCtx that is cancelled immediately if AcquireUse takes a lease
	// while the low-priority step is running.
	BeginIdleStep func(stepParentCtx, waitCtx context.Context) (stepCtx context.Context, preempted func() bool, release func(), err error)
}

type idleWarmupHandle struct {
	preempted atomic.Bool
	cancel    context.CancelFunc
}

type prefixWarmupFingerprint struct {
	ModelID         string
	PiModel         string
	Engine          string
	EngineLabel     string
	WarmupMode      string
	Pool            string
	InstanceID      string
	Plan            string
	ContextTokens   uint64
	EndpointBaseURL string
	EffortsKey      string
	DefaultEffort   string
	ToolVersion     string
}

func prefixWarmupFingerprintFor(toolVersion string, target PrefixWarmupTarget) prefixWarmupFingerprint {
	plan := ""
	if target.Plan != nil {
		if encoded, err := json.Marshal(target.Plan.Steps); err == nil {
			plan = string(encoded)
		}
	}
	return prefixWarmupFingerprint{
		ModelID:         target.ModelID,
		PiModel:         NormalizeLocalPiModel(target.PiModel),
		Engine:          target.Engine,
		EngineLabel:     target.EngineLabel,
		WarmupMode:      target.WarmupMode,
		Pool:            target.Pool,
		Plan:            plan,
		ContextTokens:   target.ContextTokens,
		EndpointBaseURL: target.EndpointBaseURL,
		EffortsKey:      strings.Join(normalizedLocalEfforts(target.Efforts), ","),
		DefaultEffort:   CanonicalReasoningEffort(target.DefaultEffort),
		ToolVersion:     toolVersion,
	}
}

type prefixWarmupRetryState struct {
	fp           prefixWarmupFingerprint
	attempts     int
	nextRetryAt  time.Time
	timer        *time.Timer
	stopGen      uint64
	awaitingIdle bool
}

type activePrefixWarmup struct {
	fp     prefixWarmupFingerprint
	cancel context.CancelFunc
	done   chan struct{}
}

func (l *Library) broadcastLeaseIdleLocked() {
	if l.leaseChanged != nil {
		close(l.leaseChanged)
	}
	l.leaseChanged = make(chan struct{})
}

func (l *Library) takeIdlePreemptLocked(modelID string) []context.CancelFunc {
	handles := l.idlePreempt[modelID]
	if len(handles) == 0 {
		return nil
	}
	delete(l.idlePreempt, modelID)
	cancels := make([]context.CancelFunc, 0, len(handles))
	for _, h := range handles {
		h.preempted.Store(true)
		cancels = append(cancels, h.cancel)
	}
	return cancels
}

func (l *Library) beginIdleWarmupStep(stepParentCtx, waitCtx context.Context, modelID string) (context.Context, func() bool, func(), error) {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, nil, nil, context.Canceled
		}
		if !IsRemoteKitModel(modelID) && !l.allowSpeculativeWarmup() {
			l.mu.Unlock()
			return nil, nil, nil, context.Canceled
		}
		if err := stepParentCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		if err := waitCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		act := l.activity[modelID]
		if act == nil || act.activeLeases == 0 {
			stepCtx, stepCancel := context.WithCancel(stepParentCtx)
			handle := &idleWarmupHandle{cancel: stepCancel}
			if l.idlePreempt == nil {
				l.idlePreempt = make(map[string][]*idleWarmupHandle)
			}
			l.idlePreempt[modelID] = append(l.idlePreempt[modelID], handle)
			l.mu.Unlock()

			var once sync.Once
			release := func() {
				once.Do(func() {
					l.mu.Lock()
					list := l.idlePreempt[modelID]
					for i, item := range list {
						if item == handle {
							list = append(list[:i], list[i+1:]...)
							break
						}
					}
					if len(list) == 0 {
						delete(l.idlePreempt, modelID)
					} else {
						l.idlePreempt[modelID] = list
					}
					l.mu.Unlock()
					stepCancel()
				})
			}
			return stepCtx, handle.preempted.Load, release, nil
		}
		ch := l.leaseChanged
		if ch == nil {
			ch = make(chan struct{})
			l.leaseChanged = ch
		}
		l.mu.Unlock()
		select {
		case <-stepParentCtx.Done():
			return nil, nil, nil, stepParentCtx.Err()
		case <-waitCtx.Done():
			return nil, nil, nil, waitCtx.Err()
		case <-ch:
		}
	}
}

// reconcilePrefixWarmups schedules one-shot background prefix warm-ups for
// loaded Kit-managed and oMLX models without delaying availability or changing
// model.State.
func (l *Library) reconcilePrefixWarmups(snapshot *wire.LocalModelsSnapshot, expectedStopGen uint64) {
	l.reconcilePrefixWarmupsWithOpts(snapshot, expectedStopGen, false, nil, nil, nil)
}

func (l *Library) reconcilePrefixWarmupsForRefresh(snapshot *wire.LocalModelsSnapshot, expectedStopGen uint64, fence unloadFenceSnapshot) {
	l.reconcilePrefixWarmupsWithOpts(snapshot, expectedStopGen, false, nil, nil, &fence)
}

// reconcilePostTransitionPrefixWarmup reconciles prefix warm-up strictly for
// modelID against the live committed snapshot and current unload fence after a
// swap or reload transition releases its barrier. Already-unloaded models and
// unrelated peer models are never warmed or invalidated.
func (l *Library) reconcilePostTransitionPrefixWarmup(modelID string) {
	id := strings.TrimSpace(modelID)
	if id == "" || (l.warmupPrefix == nil && l.warmupOMLXPrefix == nil && l.onPrefixWarmupInvalidated == nil) {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	row := l.rowByIDLocked(id)
	if row == nil || row.State != "loaded" {
		l.mu.Unlock()
		return
	}
	if l.isUnloadingLocked(id) || l.isEngineRestartingLocked(id) || l.jobs[id] != nil || l.hasPendingOrActiveEngineUpgradeLocked(id) {
		l.mu.Unlock()
		return
	}
	snap := cloneSnapshot(*l.current)
	stopGen := l.stopGen
	fence := l.unloadFenceAtReadStartLocked()
	l.mu.Unlock()
	l.reconcilePrefixWarmupsWithOpts(&snap, stopGen, true, nil, map[string]struct{}{id: {}}, &fence)
}

func (l *Library) canLaunchPrefixWarmupLocked(id string, fp prefixWarmupFingerprint, verifyLive bool) bool {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 {
		return false
	}
	if !IsRemoteKitModel(id) && !l.allowSpeculativeWarmup() {
		return false
	}
	if l.isUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
		return false
	}
	if _, runningJob := l.jobs[id]; runningJob {
		return false
	}
	if _, pendingUpgrade := l.pendingEngineUpgrades[id]; pendingUpgrade {
		return false
	}
	if verifyLive {
		if IsRemoteKitModel(id) {
			load := l.remote[id]
			if load == nil || load.spec.kit == nil || !isRemoteKitOriginAllowedByAirgap(load.spec.kit.origin) {
				return false
			}
			obs := load.spec.runtime
			if obs.warmup == nil ||
				obs.instanceID != fp.InstanceID ||
				NormalizeLocalPiModel(obs.piModel) != fp.PiModel ||
				obs.engineFamily != fp.Engine ||
				obs.baseURL != fp.EndpointBaseURL ||
				load.spec.ContextTokens != fp.ContextTokens {
				return false
			}
			return true
		}
		if l.current == nil || !l.current.Available {
			return false
		}
		if l.current.ToolVersion != fp.ToolVersion {
			return false
		}
		row := l.rowByIDLocked(id)
		if row == nil || row.State != "loaded" {
			return false
		}
		if observed := l.runtimeByModel[id]; observed.matches(*row) {
			if observed.warmup == nil ||
				observed.instanceID != fp.InstanceID ||
				NormalizeLocalPiModel(observed.piModel) != fp.PiModel ||
				observed.engineFamily != fp.Engine ||
				observed.baseURL != fp.EndpointBaseURL ||
				effectiveContextTokens(*row) != fp.ContextTokens {
				return false
			}
			return true
		}
		endpointURL := ""
		if row.Endpoint != nil {
			endpointURL = strings.TrimSpace(row.Endpoint.BaseURL)
		}
		if NormalizeLocalPiModel(row.PiModel) != fp.PiModel ||
			normalizeModelTelemetryEngine(row.Engine) != normalizeModelTelemetryEngine(fp.Engine) ||
			row.EngineLabel != fp.EngineLabel ||
			row.Pool != fp.Pool ||
			effectiveContextTokens(*row) != fp.ContextTokens ||
			endpointURL != fp.EndpointBaseURL {
			return false
		}
	}
	return true
}

func (l *Library) reconcilePrefixWarmupsWithOpts(
	snapshot *wire.LocalModelsSnapshot,
	expectedStopGen uint64,
	verifyLive bool,
	retryTargets map[string]prefixWarmupFingerprint,
	onlyModels map[string]struct{},
	unloadFence *unloadFenceSnapshot,
) {
	if (l.warmupPrefix == nil && l.warmupOMLXPrefix == nil && l.onPrefixWarmupInvalidated == nil) || snapshot == nil {
		return
	}
	if retryTargets != nil && !snapshot.Available {
		return
	}
	inScope := func(id string) bool {
		if onlyModels == nil {
			return true
		}
		_, ok := onlyModels[id]
		return ok
	}

	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	if verifyLive && (l.current == nil || !l.current.Available) {
		l.mu.Unlock()
		return
	}
	var (
		invalidated  []string
		staleCancels []context.CancelFunc
		toLaunch     []preparedPrefixWarmupLaunch
	)
	if retryTargets == nil && !snapshot.Available && onlyModels == nil {
		invalidated = append(invalidated, "")
	}
	type pendingOMLXWarmup struct {
		model     wire.LocalModel
		engine    string
		endpoint  string
		ctxTokens uint64
		fp        prefixWarmupFingerprint
	}
	var omlxCandidates []pendingOMLXWarmup
	desired := make(map[string]bool)
	desiredFP := make(map[string]prefixWarmupFingerprint)
	now := l.now()
	maxRetries := l.prefixWarmupRetryLimit()
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		modelID := model.ID
		if !inScope(modelID) {
			continue
		}
		if retryTargets == nil && model.State != "loaded" && model.PiModel != "" {
			invalidated = append(invalidated, model.PiModel)
		}
		if !snapshot.Available || model.State != "loaded" || model.PiModel == "" {
			continue
		}
		if unloadFence != nil && l.isUnloadConfirmedSinceLocked(modelID, *unloadFence) {
			if retryTargets == nil {
				invalidated = append(invalidated, model.PiModel)
			}
			continue
		}
		if retryTargets != nil {
			if _, wanted := retryTargets[modelID]; !wanted {
				continue
			}
		}
		observed := l.runtimeByModel[modelID]
		if observed.matches(*model) {
			if observed.warmup != nil && l.probes[modelID] == nil {
				desired[modelID] = true
				target, fp := l.kitPrefixWarmupTargetAndFPLocked(modelID, observed, effectiveContextTokens(*model), snapshot.ToolVersion)
				desiredFP[modelID] = fp
				if unloadFence == nil || !l.isUnloadStartedOrActiveSinceLocked(modelID, *unloadFence) {
					launch, repInv, repCancels := l.preparePrefixWarmupLaunchLocked(target, fp, l.warmupPrefix, expectedStopGen, verifyLive, retryTargets)
					invalidated = append(invalidated, repInv...)
					staleCancels = append(staleCancels, repCancels...)
					if launch != nil {
						toLaunch = append(toLaunch, *launch)
					}
				}
			}
			// A managed load without a plan must not fall back to direct prefill.
			continue
		}
		if l.warmupOMLXPrefix != nil && isOMLXOrMLXEngine(model.Engine) && model.Endpoint != nil && strings.TrimSpace(model.Endpoint.BaseURL) != "" {
			desired[modelID] = true
			engine := normalizeModelTelemetryEngine(model.Engine)
			endpoint := strings.TrimSpace(model.Endpoint.BaseURL)
			ctxTokens := effectiveContextTokens(*model)
			_, fp := l.omlxPrefixWarmupTargetAndFPLocked(snapshot, *model, engine, endpoint, "", ctxTokens, snapshot.ToolVersion)
			desiredFP[modelID] = fp
			if retryTargets != nil {
				wantFP, ok := retryTargets[modelID]
				if !ok || wantFP != fp {
					continue
				}
				retry, ok := l.prefixWarmupRetries[modelID]
				if !ok || retry.fp != wantFP || retry.stopGen != expectedStopGen || retry.attempts > maxRetries {
					continue
				}
			}
			if unloadFence != nil && l.isUnloadStartedOrActiveSinceLocked(modelID, *unloadFence) {
				continue
			}
			if !l.canLaunchPrefixWarmupLocked(modelID, fp, verifyLive) {
				if retryTargets != nil {
					if retry, hasRetry := l.prefixWarmupRetries[modelID]; hasRetry && retry.fp == fp && l.shouldPreserveAwaitingIdleLocked(modelID, retry) {
						retry.awaitingIdle = true
						l.prefixWarmupRetries[modelID] = retry
					}
				}
				continue
			}
			if warmed, ok := l.prefixWarmed[modelID]; ok && warmed == fp {
				continue
			}
			if active := l.prefixWarmups[modelID]; active != nil && active.fp == fp {
				continue
			}
			// Never launch a competing oMLX background prefill while an active user
			// Run or model_invoke holds a lease on this model. Record or update an
			// awaitingIdle retry entry so releasing the final lease triggers warmup
			// cleanly without leaving a dead timer-less entry or losing attempt #1.
			if act := l.activity[modelID]; act != nil && act.activeLeases > 0 {
				l.deferOMLXPrefixWarmupUntilIdleLocked(modelID, fp, expectedStopGen, now, true)
				continue
			}
			if retry, ok := l.prefixWarmupRetries[modelID]; ok && retry.fp == fp {
				if retry.attempts > maxRetries || now.Before(retry.nextRetryAt) {
					continue
				}
			}
			omlxCandidates = append(omlxCandidates, pendingOMLXWarmup{
				model:     *model,
				engine:    engine,
				endpoint:  endpoint,
				ctxTokens: ctxTokens,
				fp:        fp,
			})
		}
	}
	if retryTargets == nil {
		// A refresh of on-device deployments cannot evict independent Kit loads.
		for id, retry := range l.prefixWarmupRetries {
			if !inScope(id) || IsRemoteKitModel(id) {
				continue
			}
			if !desired[id] || (desiredFP[id].ModelID != "" && retry.fp != desiredFP[id]) {
				l.clearPrefixWarmupRetryLocked(id)
			}
		}
		for id, fp := range l.prefixWarmed {
			if !inScope(id) || IsRemoteKitModel(id) {
				continue
			}
			if !desired[id] || (desiredFP[id].ModelID != "" && fp != desiredFP[id]) {
				inv, cancels := l.cancelPrefixWarmupLocked(id)
				invalidated = append(invalidated, inv...)
				staleCancels = append(staleCancels, cancels...)
			}
		}
		for id, active := range l.prefixWarmups {
			if !inScope(id) || IsRemoteKitModel(id) {
				continue
			}
			if !desired[id] || (desiredFP[id].ModelID != "" && active.fp != desiredFP[id]) {
				inv, cancels := l.cancelPrefixWarmupLocked(id)
				invalidated = append(invalidated, inv...)
				staleCancels = append(staleCancels, cancels...)
			}
		}
		// Evict any disk-persisted pins left behind by offline unloads, engine
		// switches, or machine reboots when a catalog row is not an active desired
		// warm-up target.
		for i := range snapshot.Models {
			model := &snapshot.Models[i]
			if !inScope(model.ID) {
				continue
			}
			if !desired[model.ID] && strings.TrimSpace(model.PiModel) != "" {
				invalidated = append(invalidated, model.PiModel)
			}
		}
	}
	l.mu.Unlock()
	l.dispatchPreparedPrefixWarmups(toLaunch, staleCancels, invalidated)

	for _, cand := range omlxCandidates {
		_, apiKey, _ := l.lookupProbeAuth(cand.model, cand.endpoint)
		l.mu.Lock()
		if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
			l.mu.Unlock()
			return
		}
		if verifyLive && (l.current == nil || !l.current.Available) {
			l.mu.Unlock()
			return
		}
		if unloadFence != nil && l.isUnloadStartedOrActiveSinceLocked(cand.model.ID, *unloadFence) {
			l.mu.Unlock()
			continue
		}
		target, fp := l.omlxPrefixWarmupTargetAndFPLocked(snapshot, cand.model, cand.engine, cand.endpoint, apiKey, cand.ctxTokens, snapshot.ToolVersion)
		launch, repInv, repCancels := l.preparePrefixWarmupLaunchLocked(target, fp, l.warmupOMLXPrefix, expectedStopGen, verifyLive, retryTargets)
		l.mu.Unlock()
		var batch []preparedPrefixWarmupLaunch
		if launch != nil {
			batch = []preparedPrefixWarmupLaunch{*launch}
		}
		l.dispatchPreparedPrefixWarmups(batch, repCancels, repInv)
	}
}

type preparedPrefixWarmupLaunch struct {
	runner          func(context.Context, PrefixWarmupTarget) (bool, error)
	ctx             context.Context
	active          *activePrefixWarmup
	waitFor         []<-chan struct{}
	target          PrefixWarmupTarget
	fp              prefixWarmupFingerprint
	expectedStopGen uint64
	verifyLive      bool
}

func (l *Library) dispatchPreparedPrefixWarmups(
	toLaunch []preparedPrefixWarmupLaunch,
	staleCancels []context.CancelFunc,
	invalidated []string,
) {
	launched := make([]bool, len(toLaunch))
	defer func() {
		var aborted []preparedPrefixWarmupLaunch
		for i, item := range toLaunch {
			if !launched[i] {
				aborted = append(aborted, item)
			}
		}
		if len(aborted) == 0 {
			return
		}
		l.mu.Lock()
		for _, item := range aborted {
			if cur, ok := l.prefixWarmups[item.target.ModelID]; ok && cur == item.active {
				delete(l.prefixWarmups, item.target.ModelID)
			}
			if item.active != nil {
				l.unlinkPrefixWarmupInFlightLocked(item.target.ModelID, item.active.done)
			}
		}
		l.mu.Unlock()
		for _, item := range aborted {
			if item.active != nil && item.active.cancel != nil {
				invokeHookSafely("local_models.prefix_warmup_abort_cancel_panic", item.target.ModelID, item.active.cancel)
			}
			if item.active != nil && item.active.done != nil {
				close(item.active.done)
			}
			l.wg.Done()
		}
	}()
	// Run stale warm-up cancellations and invalidate superseded pins before
	// launching replacement warm-ups so a fast replacement cannot
	// Reserve/Commit before stale cancellation and invalidation complete.
	invokeCancelFuncs(staleCancels)
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
	for i, item := range toLaunch {
		launched[i] = true
		go l.runPrefixWarmup(item.ctx, item.active, item.waitFor, item.target, item.fp, item.runner, item.expectedStopGen, item.verifyLive)
	}
}

func (l *Library) unlinkPrefixWarmupInFlightLocked(modelID string, done <-chan struct{}) {
	if done == nil || l.prefixWarmupInFlight == nil {
		return
	}
	list := l.prefixWarmupInFlight[modelID]
	for i, ch := range list {
		if ch == done {
			list = append(list[:i], list[i+1:]...)
			break
		}
	}
	if len(list) == 0 {
		delete(l.prefixWarmupInFlight, modelID)
	} else {
		l.prefixWarmupInFlight[modelID] = list
	}
}

func (l *Library) omlxPrefixWarmupTargetAndFPLocked(
	snapshot *wire.LocalModelsSnapshot,
	model wire.LocalModel,
	engine, endpointURL, apiKey string,
	window uint64,
	version string,
) (PrefixWarmupTarget, prefixWarmupFingerprint) {
	key := model.ID
	poolTotalBytes, _ := unifiedPoolTotalBytes(snapshot, &model, l.hostTotalMemoryBytes)
	target := PrefixWarmupTarget{
		EngineFamily:    engine,
		Engine:          engine,
		EngineLabel:     model.EngineLabel,
		WarmupMode:      PrefixWarmupModeOMLXPrefill,
		ModelID:         key,
		PiModel:         NormalizeLocalPiModel(model.PiModel),
		Pool:            model.Pool,
		PoolTotalBytes:  poolTotalBytes,
		EndpointBaseURL: endpointURL,
		EndpointAPIKey:  apiKey,
		ContextTokens:   window,
		BeginIdleStep: func(stepParentCtx, waitCtx context.Context) (context.Context, func() bool, func(), error) {
			return l.beginIdleWarmupStep(stepParentCtx, waitCtx, key)
		},
	}
	for _, spec := range l.specs {
		if sameLocalPiModel(spec.PiModel, model.PiModel) {
			target.Efforts = normalizedLocalEfforts(spec.Efforts)
			target.DefaultEffort = ResolveLocalDefaultEffort(spec.Efforts, spec.DefaultEffort)
			break
		}
	}
	return target, prefixWarmupFingerprintFor(version, target)
}

func (l *Library) kitPrefixWarmupTargetAndFPLocked(
	key string,
	observed runtimeObservation,
	window uint64,
	version string,
) (PrefixWarmupTarget, prefixWarmupFingerprint) {
	target := PrefixWarmupTarget{
		ModelID: key, PiModel: observed.piModel, Plan: observed.warmup, EngineFamily: observed.engineFamily,
		Engine: observed.engineFamily, WarmupMode: PrefixWarmupModeStrataPin,
		EndpointBaseURL: observed.baseURL,
		ContextTokens:   window,
		BeginIdleStep: func(stepParentCtx, waitCtx context.Context) (context.Context, func() bool, func(), error) {
			return l.beginIdleWarmupStep(stepParentCtx, waitCtx, key)
		},
	}
	fp := prefixWarmupFingerprintFor(version, target)
	fp.InstanceID = observed.instanceID
	return target, fp
}

// key is a local library ID or a fully qualified remote selector. Two servers
// may serve the same library ID with unrelated idle leases and cache state.
func (l *Library) schedulePrefixWarmupLocked(key string, observed runtimeObservation, window uint64, version string) {
	l.schedulePrefixWarmupWithOptsLocked(key, observed, window, version, false, nil)
}

func (l *Library) schedulePrefixWarmupWithOptsLocked(
	key string,
	observed runtimeObservation,
	window uint64,
	version string,
	verifyLive bool,
	retryTargets map[string]prefixWarmupFingerprint,
) {
	if l.warmupPrefix == nil || l.closed || l.stoppingCount > 0 {
		return
	}
	if observed.warmup == nil {
		if retryTargets == nil {
			_, cancels := l.cancelPrefixWarmupLocked(key)
			if len(cancels) > 0 {
				l.wg.Add(1)
				go func() {
					defer l.wg.Done()
					invokeHookSafely("local_models.prefix_warmup_remote_cancel_panic", key, func() {
						invokeCancelFuncs(cancels)
					})
				}()
			}
		}
		return
	}
	target, fp := l.kitPrefixWarmupTargetAndFPLocked(key, observed, window, version)
	launch, repInv, repCancels := l.preparePrefixWarmupLaunchLocked(target, fp, l.warmupPrefix, l.stopGen, verifyLive, retryTargets)
	if launch == nil {
		if len(repCancels) > 0 || len(repInv) > 0 {
			l.wg.Add(1)
			go func() {
				defer l.wg.Done()
				invokeHookSafely("local_models.prefix_warmup_remote_cancel_panic", key, func() {
					invokeCancelFuncs(repCancels)
				})
				invokeHookSafely("local_models.prefix_warmup_remote_invalidation_panic", key, func() {
					l.notifyPrefixWarmupInvalidatedModels(repInv)
				})
			}()
		}
		return
	}
	item := *launch
	go func() {
		invokeHookSafely("local_models.prefix_warmup_remote_cancel_panic", key, func() {
			invokeCancelFuncs(repCancels)
		})
		invokeHookSafely("local_models.prefix_warmup_remote_invalidation_panic", key, func() {
			l.notifyPrefixWarmupInvalidatedModels(repInv)
		})
		l.runPrefixWarmup(item.ctx, item.active, item.waitFor, item.target, item.fp, item.runner, item.expectedStopGen, item.verifyLive)
	}()
}

func (l *Library) preparePrefixWarmupLaunchLocked(
	target PrefixWarmupTarget,
	fp prefixWarmupFingerprint,
	runner func(context.Context, PrefixWarmupTarget) (bool, error),
	expectedStopGen uint64,
	verifyLive bool,
	retryTargets map[string]prefixWarmupFingerprint,
) (*preparedPrefixWarmupLaunch, []string, []context.CancelFunc) {
	if runner == nil || l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		return nil, nil, nil
	}
	key := target.ModelID
	maxRetries := l.prefixWarmupRetryLimit()
	if retryTargets != nil {
		wantFP, ok := retryTargets[key]
		if !ok || wantFP != fp {
			return nil, nil, nil
		}
		retry, ok := l.prefixWarmupRetries[key]
		if !ok || retry.fp != wantFP || retry.stopGen != expectedStopGen || retry.attempts > maxRetries {
			return nil, nil, nil
		}
	}
	if !l.canLaunchPrefixWarmupLocked(key, fp, verifyLive) {
		if retryTargets != nil {
			if retry, hasRetry := l.prefixWarmupRetries[key]; hasRetry && retry.fp == fp && l.shouldPreserveAwaitingIdleLocked(key, retry) {
				retry.awaitingIdle = true
				l.prefixWarmupRetries[key] = retry
			}
		}
		return nil, nil, nil
	}
	if warmed, ok := l.prefixWarmed[key]; ok && warmed == fp {
		return nil, nil, nil
	}
	if active := l.prefixWarmups[key]; active != nil && active.fp == fp {
		return nil, nil, nil
	}
	now := l.now()
	if target.WarmupMode == PrefixWarmupModeOMLXPrefill {
		if act := l.activity[key]; act != nil && act.activeLeases > 0 {
			l.deferOMLXPrefixWarmupUntilIdleLocked(key, fp, expectedStopGen, now, true)
			return nil, nil, nil
		}
	}
	if retry, ok := l.prefixWarmupRetries[key]; ok {
		if retry.fp != fp {
			l.clearPrefixWarmupRetryLocked(key)
		} else {
			if retry.attempts > maxRetries || now.Before(retry.nextRetryAt) {
				return nil, nil, nil
			}
			if retry.timer != nil || retry.awaitingIdle {
				if retry.timer != nil {
					retry.timer.Stop()
					retry.timer = nil
				}
				retry.awaitingIdle = false
				l.prefixWarmupRetries[key] = retry
			}
		}
	}
	var (
		replaced        []string
		replacedCancels []context.CancelFunc
	)
	if _, ok := l.prefixWarmed[key]; ok || l.prefixWarmups[key] != nil {
		replaced, replacedCancels = l.cancelPrefixWarmupLocked(key)
	}
	parentCtx := l.launchCtx
	if parentCtx == nil || IsRemoteKitModel(key) {
		parentCtx = l.ctx
	}
	warmupCtx, cancel := context.WithCancel(parentCtx)
	done := make(chan struct{})
	active := &activePrefixWarmup{fp: fp, cancel: cancel, done: done}
	if l.prefixWarmupInFlight == nil {
		l.prefixWarmupInFlight = make(map[string][]<-chan struct{})
	}
	live := l.prefixWarmupInFlight[key][:0]
	for _, ch := range l.prefixWarmupInFlight[key] {
		select {
		case <-ch:
		default:
			live = append(live, ch)
		}
	}
	waitFor := append([]<-chan struct{}(nil), live...)
	l.prefixWarmupInFlight[key] = append(live, done)
	l.prefixWarmups[key] = active
	l.wg.Add(1)
	return &preparedPrefixWarmupLaunch{
		runner:          runner,
		ctx:             warmupCtx,
		active:          active,
		waitFor:         waitFor,
		target:          target,
		fp:              fp,
		expectedStopGen: expectedStopGen,
		verifyLive:      verifyLive,
	}, replaced, replacedCancels
}
func (l *Library) canExecutePrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	target PrefixWarmupTarget,
	fp prefixWarmupFingerprint,
	expectedStopGen uint64,
	verifyLive bool,
) bool {
	if ctx.Err() != nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		return false
	}
	if l.prefixWarmups[target.ModelID] != active {
		return false
	}
	if !IsRemoteKitModel(target.ModelID) && !l.allowSpeculativeWarmup() {
		return false
	}
	if !l.canLaunchPrefixWarmupLocked(target.ModelID, fp, verifyLive) {
		return false
	}
	if target.WarmupMode == PrefixWarmupModeOMLXPrefill {
		if act := l.activity[target.ModelID]; act != nil && act.activeLeases > 0 {
			return false
		}
	}
	return true
}

func (l *Library) runPrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	waitFor []<-chan struct{},
	target PrefixWarmupTarget,
	fp prefixWarmupFingerprint,
	runner func(ctx context.Context, target PrefixWarmupTarget) (bool, error),
	expectedStopGen uint64,
	verifyLive bool,
) {
	defer l.wg.Done()
	defer active.cancel()
	defer close(active.done)
	defer func() {
		l.mu.Lock()
		if l.prefixWarmups[target.ModelID] == active {
			delete(l.prefixWarmups, target.ModelID)
		}
		l.unlinkPrefixWarmupInFlightLocked(target.ModelID, active.done)
		l.mu.Unlock()
	}()

	for _, prevDone := range waitFor {
		select {
		case <-prevDone:
		case <-ctx.Done():
			return
		}
	}
	if !l.canExecutePrefixWarmup(ctx, active, target, fp, expectedStopGen, verifyLive) {
		return
	}
	done, err := runner(ctx, target)

	var retryAttempt int
	var retryDelay time.Duration
	recordedWarmed := false
	skippedContention := false
	l.mu.Lock()
	current := l.prefixWarmups[target.ModelID]
	if current == active {
		delete(l.prefixWarmups, target.ModelID)
		if ctx.Err() == nil && !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen {
			switch {
			case done && err == nil:
				if l.canRecordPrefixWarmedLocked(target.ModelID, fp, verifyLive) {
					l.clearPrefixWarmupRetryLocked(target.ModelID)
					l.prefixWarmed[target.ModelID] = fp
					recordedWarmed = true
				}
			case err != nil:
				if !IsRemoteKitModel(target.ModelID) && (!l.allowSpeculativeWarmup() || func() bool { _, _, ok := IsMemoryArbiterError(err); return ok }()) {
					skippedContention = true
				} else {
					retryAttempt, retryDelay = l.recordPrefixWarmupFailureLocked(target.ModelID, fp, expectedStopGen)
				}
			}
		}
	}
	l.mu.Unlock()

	if ctx.Err() != nil {
		return
	}
	if skippedContention {
		slog.Debug("local_models.prefix_warmup_skipped_arbiter_contention",
			"model", target.ModelID,
			"pi_model", target.PiModel,
		)
		return
	}
	if err != nil {
		slog.Warn("local_models.prefix_warmup_failed",
			"model", target.ModelID,
			"pi_model", target.PiModel,
			"attempt", retryAttempt,
			"next_retry_in", retryDelay,
			"error", err,
		)
		return
	}
	if recordedWarmed {
		slog.Info("local_models.prefix_warmed", "model", target.ModelID, "pi_model", target.PiModel)
	}
}

func (l *Library) canRecordPrefixWarmedLocked(id string, fp prefixWarmupFingerprint, verifyLive bool) bool {
	if verifyLive {
		return l.canLaunchPrefixWarmupLocked(id, fp, true)
	}
	if l.isUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
		return false
	}
	if l.current != nil {
		if !l.current.Available {
			return false
		}
		row := l.rowByIDLocked(id)
		if row == nil || row.State != "loaded" {
			return false
		}
	}
	return true
}

func (l *Library) prefixWarmupRetryLimit() int {
	if l.prefixWarmupMaxRetries > 0 {
		return l.prefixWarmupMaxRetries
	}
	return defaultPrefixWarmupMaxRetries
}

func (l *Library) prefixWarmupRetryDelay(failureCount int) time.Duration {
	base := l.prefixWarmupRetryBaseDelay
	if base <= 0 {
		base = defaultPrefixWarmupRetryBaseDelay
	}
	shift := max(failureCount-1, 0)
	if shift > 10 {
		shift = 10
	}
	return base << shift
}

func (l *Library) clearPrefixWarmupRetryLocked(modelID string) {
	if retry, ok := l.prefixWarmupRetries[modelID]; ok {
		if retry.timer != nil {
			retry.timer.Stop()
		}
		delete(l.prefixWarmupRetries, modelID)
	}
}

func (l *Library) recordPrefixWarmupFailureLocked(modelID string, fp prefixWarmupFingerprint, expectedStopGen uint64) (int, time.Duration) {
	if l.prefixWarmupRetries == nil {
		l.prefixWarmupRetries = make(map[string]prefixWarmupRetryState)
	}
	prev := l.prefixWarmupRetries[modelID]
	if prev.timer != nil {
		prev.timer.Stop()
		prev.timer = nil
	}
	attempts := 1
	if prev.fp == fp {
		attempts = prev.attempts + 1
	}
	state := prefixWarmupRetryState{
		fp:       fp,
		attempts: attempts,
		stopGen:  expectedStopGen,
	}
	var delay time.Duration
	if attempts <= l.prefixWarmupRetryLimit() {
		delay = l.prefixWarmupRetryDelay(attempts)
		state.nextRetryAt = l.now().Add(delay)
		state.timer = time.AfterFunc(delay, func() {
			l.triggerPrefixWarmupRetry(modelID, fp, expectedStopGen)
		})
	}
	l.prefixWarmupRetries[modelID] = state
	return attempts, delay
}

func (l *Library) triggerPrefixWarmupRetry(modelID string, fp prefixWarmupFingerprint, expectedStopGen uint64) {
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	retry, ok := l.prefixWarmupRetries[modelID]
	if !ok || retry.fp != fp || retry.attempts > l.prefixWarmupRetryLimit() || l.now().Before(retry.nextRetryAt) {
		l.mu.Unlock()
		return
	}
	// Independent Kit loads are absent from the on-device snapshot.
	if IsRemoteKitModel(modelID) {
		if l.canLaunchPrefixWarmupLocked(modelID, fp, true) {
			if load := l.remote[modelID]; load != nil && load.spec.kit != nil && isRemoteKitOriginAllowedByAirgap(load.spec.kit.origin) {
				l.schedulePrefixWarmupWithOptsLocked(modelID, load.spec.runtime, load.spec.ContextTokens, "", true, map[string]prefixWarmupFingerprint{modelID: fp})
			}
		}
		l.mu.Unlock()
		return
	}
	if !l.canLaunchPrefixWarmupLocked(modelID, fp, true) {
		retry.timer = nil
		if l.shouldPreserveAwaitingIdleLocked(modelID, retry) {
			retry.awaitingIdle = true
			l.prefixWarmupRetries[modelID] = retry
		}
		l.mu.Unlock()
		return
	}
	snap := cloneSnapshot(*l.current)
	l.wg.Add(1)
	l.mu.Unlock()
	defer l.wg.Done()
	l.reconcilePrefixWarmupsWithOpts(&snap, expectedStopGen, true, map[string]prefixWarmupFingerprint{modelID: fp}, nil, nil)
}

// shouldPreserveAwaitingIdleLocked reports whether a deferred idle warmup retry
// whose live snapshot check failed (for example because l.current still holds
// a pre-commit endpoint while a Refresh commit is in flight) should preserve
// awaitingIdle=true so the subsequent snapshot commit resumes it cleanly.
// Caller holds l.mu.
func (l *Library) shouldPreserveAwaitingIdleLocked(modelID string, retry prefixWarmupRetryState) bool {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || retry.stopGen != l.stopGen {
		return false
	}
	if retry.timer != nil || retry.attempts > l.prefixWarmupRetryLimit() {
		return false
	}
	if l.isUnloadingLocked(modelID) || l.isEngineRestartingLocked(modelID) || l.jobs[modelID] != nil {
		return false
	}
	if _, pendingUpgrade := l.pendingEngineUpgrades[modelID]; pendingUpgrade {
		return false
	}
	if l.current != nil && !l.current.Available {
		return false
	}
	return true
}

func (l *Library) collectReadyIdlePrefixWarmupRetriesLocked() (map[string]prefixWarmupFingerprint, uint64, bool) {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.current == nil || !l.current.Available || len(l.prefixWarmupRetries) == 0 {
		return nil, 0, false
	}
	now := l.now()
	var targets map[string]prefixWarmupFingerprint
	for id, retry := range l.prefixWarmupRetries {
		if !retry.awaitingIdle {
			continue
		}
		if _, running := l.prefixWarmups[id]; running {
			continue
		}
		if warmedFP, ok := l.prefixWarmed[id]; ok && warmedFP == retry.fp {
			continue
		}
		if act := l.activity[id]; act != nil && act.activeLeases > 0 {
			continue
		}
		fp, ok := l.takeIdleDeferredPrefixWarmupRetryLocked(id, now)
		if !ok {
			continue
		}
		if targets == nil {
			targets = make(map[string]prefixWarmupFingerprint)
		}
		targets[id] = fp
	}
	if len(targets) == 0 {
		return nil, 0, false
	}
	l.wg.Add(1)
	return targets, l.stopGen, true
}

func (l *Library) reconcileIdleDeferredPrefixWarmupRetries(
	targets map[string]prefixWarmupFingerprint,
	expectedStopGen uint64,
) {
	if len(targets) == 0 {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	if l.current == nil || !l.current.Available {
		for id, wantFP := range targets {
			if retry, ok := l.prefixWarmupRetries[id]; ok && retry.fp == wantFP && l.shouldPreserveAwaitingIdleLocked(id, retry) {
				retry.awaitingIdle = true
				l.prefixWarmupRetries[id] = retry
			}
		}
		l.mu.Unlock()
		return
	}
	liveTargets := make(map[string]prefixWarmupFingerprint, len(targets))
	maxRetries := l.prefixWarmupRetryLimit()
	for id, wantFP := range targets {
		retry, ok := l.prefixWarmupRetries[id]
		if !ok || retry.fp != wantFP || retry.stopGen != expectedStopGen || retry.attempts > maxRetries {
			continue
		}
		if !l.canLaunchPrefixWarmupLocked(id, wantFP, true) {
			if l.shouldPreserveAwaitingIdleLocked(id, retry) {
				retry.awaitingIdle = true
				l.prefixWarmupRetries[id] = retry
			}
			continue
		}
		liveTargets[id] = wantFP
	}
	if len(liveTargets) == 0 {
		l.mu.Unlock()
		return
	}
	snap := cloneSnapshot(*l.current)
	l.mu.Unlock()
	l.reconcilePrefixWarmupsWithOpts(&snap, expectedStopGen, true, liveTargets, nil, nil)
}

// deferOMLXPrefixWarmupUntilIdleLocked records or updates a pending retry
// entry with awaitingIdle=true so an oMLX Layer-1 warmup preempted or deferred
// by an active use lease resumes automatically once activeLeases drains to 0.
// Caller holds l.mu.
func (l *Library) deferOMLXPrefixWarmupUntilIdleLocked(modelID string, fp prefixWarmupFingerprint, stopGen uint64, now time.Time, requireDue bool) {
	if l.prefixWarmupRetries == nil {
		l.prefixWarmupRetries = make(map[string]prefixWarmupRetryState)
	}
	maxRetries := l.prefixWarmupRetryLimit()
	if retry, hasRetry := l.prefixWarmupRetries[modelID]; hasRetry && retry.fp == fp {
		if retry.attempts > maxRetries {
			return
		}
		if requireDue && now.Before(retry.nextRetryAt) {
			return
		}
		if retry.timer != nil {
			retry.timer.Stop()
			retry.timer = nil
		}
		if !requireDue {
			retry.nextRetryAt = time.Time{}
		}
		retry.awaitingIdle = true
		retry.stopGen = stopGen
		l.prefixWarmupRetries[modelID] = retry
		return
	}
	if prev, hasPrev := l.prefixWarmupRetries[modelID]; hasPrev && prev.timer != nil {
		prev.timer.Stop()
	}
	l.prefixWarmupRetries[modelID] = prefixWarmupRetryState{
		fp:           fp,
		attempts:     0,
		awaitingIdle: true,
		stopGen:      stopGen,
	}
}

func (l *Library) takeIdleDeferredPrefixWarmupRetryLocked(modelID string, now time.Time) (prefixWarmupFingerprint, bool) {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.current == nil || !l.current.Available {
		return prefixWarmupFingerprint{}, false
	}
	if l.isUnloadingLocked(modelID) || l.isEngineRestartingLocked(modelID) || l.jobs[modelID] != nil {
		return prefixWarmupFingerprint{}, false
	}
	retry, ok := l.prefixWarmupRetries[modelID]
	if !ok || !retry.awaitingIdle || retry.stopGen != l.stopGen || retry.attempts > l.prefixWarmupRetryLimit() {
		return prefixWarmupFingerprint{}, false
	}
	if now.Before(retry.nextRetryAt) {
		return prefixWarmupFingerprint{}, false
	}
	if !l.canLaunchPrefixWarmupLocked(modelID, retry.fp, true) {
		return prefixWarmupFingerprint{}, false
	}
	retry.awaitingIdle = false
	l.prefixWarmupRetries[modelID] = retry
	return retry.fp, true
}

func (l *Library) notifyBeforeModelTeardown() {
	if l == nil || l.beforeModelTeardown == nil {
		return
	}
	l.beforeModelTeardown()
}

func (l *Library) notifyPrefixWarmupInvalidated(piModel string) {
	if l != nil && l.onPrefixWarmupInvalidated != nil {
		l.onPrefixWarmupInvalidated(piModel)
	}
}

func (l *Library) notifyPrefixWarmupInvalidatedModels(piModels []string) {
	if l == nil || l.onPrefixWarmupInvalidated == nil || len(piModels) == 0 {
		return
	}
	seen := make(map[string]struct{}, len(piModels))
	for _, piModel := range piModels {
		if _, dup := seen[piModel]; dup {
			continue
		}
		seen[piModel] = struct{}{}
		l.onPrefixWarmupInvalidated(piModel)
	}
}

// invokeHookSafely runs a lifecycle, cancellation, or snapshot callback while
// containing any panic so a throwing callback inside a running supervisor
// cannot skip child event draining, child reaping, or post-transition refresh.
func invokeHookSafely(event, modelID string, fn func()) (panicked bool) {
	if fn == nil {
		return false
	}
	defer func() {
		if r := recover(); r != nil {
			panicked = true
			slog.Error(event, "model", modelID, "panic", redact.Text(fmt.Sprint(r)))
		}
	}()
	fn()
	return false
}

// invokeCancelFuncs invokes every non-nil cancellation function outside l.mu.
// If an earlier cancellation callback panics, remaining cancellations still
// run safely before the original panic propagates to the caller.
func invokeCancelFuncs(cancels []context.CancelFunc) {
	for i, cancel := range cancels {
		if cancel == nil {
			continue
		}
		if i+1 < len(cancels) {
			rest := cancels[i+1:]
			completed := false
			func() {
				defer func() {
					if !completed {
						for _, next := range rest {
							invokeHookSafely("local_models.prefix_warmup_cancel_followup_panic", "", next)
						}
					}
				}()
				cancel()
				completed = true
			}()
		} else {
			cancel()
		}
	}
}

func (l *Library) cancelPrefixWarmup(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	invalidated, cancels := l.cancelPrefixWarmupLocked(modelID)
	l.mu.Unlock()
	invokeCancelFuncs(cancels)
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
}

// cancelPrefixWarmupLocked detaches in-flight warm-ups and clears warmed state
// for modelID under l.mu, returning both the invalidated PiModel selectors and
// the cancellation callbacks for the caller to invoke AFTER releasing l.mu.
func (l *Library) cancelPrefixWarmupLocked(modelID string) ([]string, []context.CancelFunc) {
	if modelID == "" {
		return nil, nil
	}
	var piModels []string
	var cancels []context.CancelFunc
	if fp, ok := l.prefixWarmed[modelID]; ok {
		if fp.PiModel != "" {
			piModels = append(piModels, fp.PiModel)
		}
		delete(l.prefixWarmed, modelID)
	}
	l.clearPrefixWarmupRetryLocked(modelID)
	if active, ok := l.prefixWarmups[modelID]; ok {
		if active.fp.PiModel != "" && !slices.Contains(piModels, active.fp.PiModel) {
			piModels = append(piModels, active.fp.PiModel)
		}
		delete(l.prefixWarmups, modelID)
		if active.cancel != nil {
			cancels = append(cancels, active.cancel)
		}
	}
	cancels = append(cancels, l.takeIdlePreemptLocked(modelID)...)
	if len(piModels) == 0 {
		if l.current != nil {
			for i := range l.current.Models {
				if l.current.Models[i].ID == modelID && l.current.Models[i].PiModel != "" {
					piModels = append(piModels, l.current.Models[i].PiModel)
					break
				}
			}
		} else {
			// Before the first Refresh populates l.current, modelID cannot be
			// mapped to its PiModel key, so cold-startup load/unload/remove
			// fails closed rather than leaving stale on-disk pins behind.
			piModels = append(piModels, "")
		}
	}
	return piModels, cancels
}

func (l *Library) cancelAllPrefixWarmups() {
	l.mu.Lock()
	cancels := l.stopAllPrefixWarmupsLocked()
	l.mu.Unlock()
	invokeCancelFuncs(cancels)
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidated("")
}

// stopAllPrefixWarmupsLocked detaches in-flight warm-up goroutines and clears
// in-memory warm-up state without triggering semantic disk-pin invalidation
// (used directly by Library.Close where model servers keep running across
// Daemon restarts), returning cancellation callbacks to invoke AFTER releasing
// l.mu.
func (l *Library) stopAllPrefixWarmupsLocked() []context.CancelFunc {
	var cancels []context.CancelFunc
	for id, active := range l.prefixWarmups {
		delete(l.prefixWarmups, id)
		if active.cancel != nil {
			cancels = append(cancels, active.cancel)
		}
	}
	for id := range l.idlePreempt {
		cancels = append(cancels, l.takeIdlePreemptLocked(id)...)
	}
	for id := range l.prefixWarmupRetries {
		l.clearPrefixWarmupRetryLocked(id)
	}
	clear(l.prefixWarmed)
	return cancels
}

// HostRAMBytes returns the latest reported host total RAM in bytes.
func (l *Library) HostRAMBytes() uint64 {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || l.current.Host == nil {
		return 0
	}
	return l.current.Host.RamTotalBytes
}

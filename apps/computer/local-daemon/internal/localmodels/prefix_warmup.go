package localmodels

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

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
	l.reconcilePrefixWarmupsWithOpts(snapshot, expectedStopGen, false, nil)
}

func (l *Library) canLaunchPrefixWarmupLocked(id string, fp prefixWarmupFingerprint, verifyLive bool) bool {
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 {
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
) {
	if (l.warmupPrefix == nil && l.warmupOMLXPrefix == nil && l.onPrefixWarmupInvalidated == nil) || snapshot == nil {
		return
	}
	if retryTargets != nil && !snapshot.Available {
		return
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
	var invalidated []string
	if retryTargets == nil && !snapshot.Available {
		invalidated = append(invalidated, "")
	}
	type pendingOMLXWarmup struct {
		model     wire.LocalModel
		engine    string
		endpoint  string
		ctxTokens uint64
	}
	var omlxCandidates []pendingOMLXWarmup
	desired := make(map[string]bool)
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if retryTargets == nil && model.State != "loaded" && model.PiModel != "" {
			invalidated = append(invalidated, model.PiModel)
		}
		if !snapshot.Available || model.State != "loaded" || model.PiModel == "" {
			continue
		}
		modelID := model.ID
		if retryTargets != nil {
			if _, wanted := retryTargets[modelID]; !wanted {
				continue
			}
		}
		observed := l.runtimeByModel[modelID]
		if observed.matches(*model) {
			if observed.warmup != nil && l.probes[modelID] == nil {
				desired[modelID] = true
				l.schedulePrefixWarmupWithOptsLocked(modelID, observed, effectiveContextTokens(*model), snapshot.ToolVersion, verifyLive, retryTargets)
			}
			// A managed load without a plan must not fall back to direct prefill.
			continue
		}
		if l.warmupOMLXPrefix != nil && isOMLXOrMLXEngine(model.Engine) && model.Endpoint != nil && strings.TrimSpace(model.Endpoint.BaseURL) != "" {
			desired[modelID] = true
			if l.deferOMLXWarmupLocked(modelID) {
				continue
			}
			omlxCandidates = append(omlxCandidates, pendingOMLXWarmup{
				model:     *model,
				engine:    normalizeModelTelemetryEngine(model.Engine),
				endpoint:  strings.TrimSpace(model.Endpoint.BaseURL),
				ctxTokens: effectiveContextTokens(*model),
			})
		}
	}
	if retryTargets == nil {
		// A refresh of on-device deployments cannot evict independent Kit loads.
		for id := range l.prefixWarmupRetries {
			if !desired[id] && !IsRemoteKitModel(id) {
				l.clearPrefixWarmupRetryLocked(id)
			}
		}
		for id := range l.prefixWarmed {
			if !desired[id] && !IsRemoteKitModel(id) {
				invalidated = append(invalidated, l.cancelPrefixWarmupLocked(id)...)
			}
		}
		for id := range l.prefixWarmups {
			if !desired[id] && !IsRemoteKitModel(id) {
				invalidated = append(invalidated, l.cancelPrefixWarmupLocked(id)...)
			}
		}
	}
	l.mu.Unlock()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)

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
		if l.deferOMLXWarmupLocked(cand.model.ID) {
			l.mu.Unlock()
			continue
		}
		l.scheduleOMLXPrefixWarmupLocked(snapshot, cand.model, cand.engine, cand.endpoint, apiKey, cand.ctxTokens, snapshot.ToolVersion, verifyLive, retryTargets)
		l.mu.Unlock()
	}
}

// A retry due during a user lease resumes as soon as the final lease ends.
func (l *Library) deferOMLXWarmupLocked(id string) bool {
	if act := l.activity[id]; act == nil || act.activeLeases == 0 {
		return false
	}
	if retry, ok := l.prefixWarmupRetries[id]; ok && retry.attempts <= l.prefixWarmupRetryLimit() && !l.now().Before(retry.nextRetryAt) {
		if retry.timer != nil {
			retry.timer.Stop()
			retry.timer = nil
		}
		retry.awaitingIdle = true
		l.prefixWarmupRetries[id] = retry
	}
	return true
}

func (l *Library) scheduleOMLXPrefixWarmupLocked(
	snapshot *wire.LocalModelsSnapshot,
	model wire.LocalModel,
	engine, endpointURL, apiKey string,
	window uint64,
	version string,
	verifyLive bool,
	retryTargets map[string]prefixWarmupFingerprint,
) {
	if l.warmupOMLXPrefix == nil || l.closed || l.stoppingCount > 0 {
		return
	}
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
	fp := prefixWarmupFingerprintFor(version, target)
	if retryTargets != nil {
		if wantFP, ok := retryTargets[key]; !ok || wantFP != fp {
			return
		}
	}
	l.launchPrefixWarmupLocked(target, fp, l.warmupOMLXPrefix, verifyLive)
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
			l.cancelPrefixWarmupLocked(key)
		}
		return
	}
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
	if retryTargets != nil {
		if wantFP, ok := retryTargets[key]; !ok || wantFP != fp {
			return
		}
	}
	l.launchPrefixWarmupLocked(target, fp, l.warmupPrefix, verifyLive)
}

func (l *Library) launchPrefixWarmupLocked(
	target PrefixWarmupTarget,
	fp prefixWarmupFingerprint,
	runner func(context.Context, PrefixWarmupTarget) (bool, error),
	verifyLive bool,
) {
	key := target.ModelID
	if !l.canLaunchPrefixWarmupLocked(key, fp, verifyLive) {
		return
	}
	if retry, ok := l.prefixWarmupRetries[key]; ok {
		if retry.fp != fp {
			l.clearPrefixWarmupRetryLocked(key)
		} else {
			if retry.attempts > l.prefixWarmupRetryLimit() || l.now().Before(retry.nextRetryAt) {
				return
			}
			if retry.timer != nil {
				retry.timer.Stop()
				retry.timer = nil
			}
			retry.awaitingIdle = false
			l.prefixWarmupRetries[key] = retry
		}
	}
	if warmed, ok := l.prefixWarmed[key]; ok && warmed == fp {
		return
	}
	if active := l.prefixWarmups[key]; active != nil && active.fp == fp {
		return
	}
	var replaced []string
	if _, ok := l.prefixWarmed[key]; ok || l.prefixWarmups[key] != nil {
		replaced = l.cancelPrefixWarmupLocked(key)
	}
	warmupCtx, cancel := context.WithCancel(l.ctx)
	waitFor := slices.Clone(l.prefixWarmupInFlight[key])
	active := &activePrefixWarmup{fp: fp, cancel: cancel, done: make(chan struct{})}
	l.prefixWarmupInFlight[key] = append(l.prefixWarmupInFlight[key], active.done)
	l.prefixWarmups[key] = active
	l.wg.Add(1)
	stopGen := l.stopGen
	go func() {
		l.notifyPrefixWarmupInvalidatedModels(replaced)
		l.runPrefixWarmup(warmupCtx, active, waitFor, target, fp, runner, stopGen, verifyLive)
	}()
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
		list := l.prefixWarmupInFlight[target.ModelID]
		for i, ch := range list {
			if ch == active.done {
				list = append(list[:i], list[i+1:]...)
				break
			}
		}
		if len(list) == 0 {
			delete(l.prefixWarmupInFlight, target.ModelID)
		} else {
			l.prefixWarmupInFlight[target.ModelID] = list
		}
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
	l.mu.Lock()
	current := l.prefixWarmups[target.ModelID]
	if current == active {
		delete(l.prefixWarmups, target.ModelID)
		if ctx.Err() == nil && !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen {
			switch {
			case done && err == nil:
				l.clearPrefixWarmupRetryLocked(target.ModelID)
				l.prefixWarmed[target.ModelID] = fp
			case err != nil:
				retryAttempt, retryDelay = l.recordPrefixWarmupFailureLocked(target.ModelID, fp, expectedStopGen)
			}
		}
	}
	l.mu.Unlock()

	if ctx.Err() != nil {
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
	if done {
		slog.Info("local_models.prefix_warmed", "model", target.ModelID, "pi_model", target.PiModel)
	}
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
		l.mu.Unlock()
		return
	}
	snap := cloneSnapshot(*l.current)
	l.wg.Add(1)
	l.mu.Unlock()
	defer l.wg.Done()
	l.reconcilePrefixWarmupsWithOpts(&snap, expectedStopGen, true, map[string]prefixWarmupFingerprint{modelID: fp})
}

func (l *Library) reconcileIdleDeferredPrefixWarmupRetries(
	targets map[string]prefixWarmupFingerprint,
	expectedStopGen uint64,
) {
	if len(targets) == 0 {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen || l.current == nil || !l.current.Available {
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
	l.reconcilePrefixWarmupsWithOpts(&snap, expectedStopGen, true, liveTargets)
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

func (l *Library) cancelPrefixWarmup(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	invalidated := l.cancelPrefixWarmupLocked(modelID)
	l.mu.Unlock()
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)
}

// cancelPrefixWarmupLocked cancels in-flight warm-ups and clears warmed state
// for modelID under l.mu, returning the invalidated PiModel selectors for the
// caller to notify after releasing l.mu.
func (l *Library) cancelPrefixWarmupLocked(modelID string) []string {
	if modelID == "" {
		return nil
	}
	var piModels []string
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
			active.cancel()
		}
	}
	for _, cancel := range l.takeIdlePreemptLocked(modelID) {
		cancel()
	}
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
	return piModels
}

func (l *Library) cancelAllPrefixWarmups() {
	l.mu.Lock()
	l.stopAllPrefixWarmupsLocked()
	l.mu.Unlock()
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidated("")
}

// stopAllPrefixWarmupsLocked cancels in-flight warm-up goroutines and clears
// in-memory warm-up state without triggering semantic disk-pin invalidation
// (used directly by Library.Close where model servers keep running across
// Daemon restarts).
func (l *Library) stopAllPrefixWarmupsLocked() {
	for id, active := range l.prefixWarmups {
		delete(l.prefixWarmups, id)
		if active.cancel != nil {
			active.cancel()
		}
	}
	for id := range l.idlePreempt {
		for _, cancel := range l.takeIdlePreemptLocked(id) {
			cancel()
		}
	}
	for id := range l.prefixWarmupRetries {
		l.clearPrefixWarmupRetryLocked(id)
	}
	clear(l.prefixWarmed)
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

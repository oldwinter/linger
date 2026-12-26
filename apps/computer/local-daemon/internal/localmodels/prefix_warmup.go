package localmodels

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Supported prefix warm-up modes selected from a model's inference engine.
const (
	PrefixWarmupModeNone        = ""
	PrefixWarmupModeStrataPin   = "strata_pin"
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
	EngineFamily    string
	Engine          string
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
	InstanceID, PiModel, EndpointBaseURL, ToolVersion, Plan, Engine, WarmupMode string
	ContextTokens                                                               uint64
}

type activePrefixWarmup struct {
	fp     prefixWarmupFingerprint
	cancel context.CancelFunc
	done   chan struct{}
}

func isPolyStrataEngine(engine string) bool {
	norm := strings.ToLower(strings.TrimSpace(engine))
	return norm == "polystrata" || norm == "strata"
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
	if l.warmupPrefix == nil && l.warmupOMLXPrefix == nil && l.onPrefixWarmupInvalidated == nil {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	var invalidated []string
	if !snapshot.Available {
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
		if model.State != "loaded" && model.PiModel != "" {
			invalidated = append(invalidated, model.PiModel)
		}
		if !snapshot.Available || model.State != "loaded" || model.PiModel == "" {
			continue
		}
		modelID := model.ID
		observed := l.runtimeByModel[modelID]
		if observed.matches(*model) && observed.warmup != nil && l.probes[modelID] == nil {
			desired[modelID] = true
			l.schedulePrefixWarmupLocked(modelID, observed, effectiveContextTokens(*model), snapshot.ToolVersion)
			continue
		}
		if l.warmupOMLXPrefix != nil && isOMLXOrMLXEngine(model.Engine) && model.Endpoint != nil && strings.TrimSpace(model.Endpoint.BaseURL) != "" {
			desired[modelID] = true
			// Never launch a competing oMLX background prefill while an active user
			// Run or model_invoke holds a lease on this model; leave it unmarked so
			// the next idle Refresh warms cleanly without blocking first-token TTFT.
			if act := l.activity[modelID]; act != nil && act.activeLeases > 0 {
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
	// A refresh of on-device deployments cannot evict independent Kit loads.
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
	l.mu.Unlock()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)

	for _, cand := range omlxCandidates {
		_, apiKey, _ := l.lookupProbeAuth(cand.model, cand.endpoint)
		l.mu.Lock()
		if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
			l.mu.Unlock()
			return
		}
		if act := l.activity[cand.model.ID]; act != nil && act.activeLeases > 0 {
			l.mu.Unlock()
			continue
		}
		l.scheduleOMLXPrefixWarmupLocked(snapshot, cand.model, cand.engine, cand.endpoint, apiKey, cand.ctxTokens, snapshot.ToolVersion)
		l.mu.Unlock()
	}
}

func (l *Library) scheduleOMLXPrefixWarmupLocked(
	snapshot *wire.LocalModelsSnapshot,
	model wire.LocalModel,
	engine, endpointURL, apiKey string,
	window uint64,
	version string,
) {
	if l.warmupOMLXPrefix == nil || l.closed || l.stoppingCount > 0 {
		return
	}
	key := model.ID
	poolTotalBytes, _ := unifiedPoolTotalBytes(snapshot, &model, l.hostTotalMemoryBytes)
	target := PrefixWarmupTarget{
		EngineFamily:    engine,
		Engine:          engine,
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
	fp := prefixWarmupFingerprint{
		PiModel:         target.PiModel,
		EndpointBaseURL: endpointURL,
		ToolVersion:     version,
		Engine:          engine,
		WarmupMode:      PrefixWarmupModeOMLXPrefill,
		ContextTokens:   window,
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
	runner := l.warmupOMLXPrefix
	go func() {
		l.notifyPrefixWarmupInvalidatedModels(replaced)
		l.runPrefixWarmup(warmupCtx, active, waitFor, target, fp, runner, stopGen)
	}()
}

// key is a local library ID or a fully qualified remote selector. Two servers
// may serve the same library ID with unrelated idle leases and cache state.
func (l *Library) schedulePrefixWarmupLocked(key string, observed runtimeObservation, window uint64, version string) {
	if l.warmupPrefix == nil || l.closed || l.stoppingCount > 0 {
		return
	}
	if observed.warmup == nil {
		l.cancelPrefixWarmupLocked(key)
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
	encoded, _ := json.Marshal(target.Plan.Steps)
	fp := prefixWarmupFingerprint{
		InstanceID: observed.instanceID, PiModel: target.PiModel, EndpointBaseURL: observed.baseURL,
		ContextTokens: window, ToolVersion: version, Plan: string(encoded), Engine: target.EngineFamily,
		WarmupMode: PrefixWarmupModeStrataPin,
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
	runner := l.warmupPrefix
	go func() {
		l.notifyPrefixWarmupInvalidatedModels(replaced)
		l.runPrefixWarmup(warmupCtx, active, waitFor, target, fp, runner, stopGen)
	}()
}

func (l *Library) runPrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	waitFor []<-chan struct{},
	target PrefixWarmupTarget,
	fp prefixWarmupFingerprint,
	runner func(ctx context.Context, target PrefixWarmupTarget) (bool, error),
	expectedStopGen uint64,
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
	if ctx.Err() != nil {
		return
	}
	done, err := runner(ctx, target)

	l.mu.Lock()
	current := l.prefixWarmups[target.ModelID]
	if current == active {
		delete(l.prefixWarmups, target.ModelID)
		if ctx.Err() == nil && !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen && (done || err != nil) {
			l.prefixWarmed[target.ModelID] = fp
		}
	}
	l.mu.Unlock()

	if ctx.Err() != nil {
		return
	}
	if err != nil {
		slog.Warn("local_models.prefix_warmup_failed", "model", target.ModelID, "pi_model", target.PiModel, "error", err)
		return
	}
	if done {
		slog.Info("local_models.prefix_warmed", "model", target.ModelID, "pi_model", target.PiModel)
	}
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
	if active, ok := l.prefixWarmups[modelID]; ok {
		if active.fp.PiModel != "" && !slices.Contains(piModels, active.fp.PiModel) {
			piModels = append(piModels, active.fp.PiModel)
		}
		active.cancel()
		delete(l.prefixWarmups, modelID)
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
		active.cancel()
		delete(l.prefixWarmups, id)
	}
	for id := range l.idlePreempt {
		for _, cancel := range l.takeIdlePreemptLocked(id) {
			cancel()
		}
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

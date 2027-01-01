package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type probeTarget struct{ instanceID, key string }
type activeProbe struct {
	target probeTarget
	cancel context.CancelFunc
}

// A pending key after an inconclusive measurement keeps this load at one slot.
// The Kit can still supply a measured capacity on a later status read.
func (l *Library) reconcileProbes(ctx context.Context, snapshot *wire.LocalModelsSnapshot, specs []DirectPiModelSpec) {
	observed := make(map[string]runtimeObservation, len(specs))
	for _, spec := range specs {
		if spec.runtime.instanceID != "" {
			observed[spec.libraryID] = spec.runtime
		}
	}
	var unifiedMem concurrencyProbeUnifiedMemory
	if ctx.Err() == nil && snapshotHasOMLXOrMLXModel(snapshot) {
		unifiedMem = l.effectiveConcurrencyProbeUnifiedMemory()
	}
	replaced := false
	var warmupCancels []context.CancelFunc
	l.mu.Lock()
	defer func() {
		l.mu.Unlock()
		invokeCancelFuncs(warmupCancels)
		if replaced {
			l.notifyBeforeModelTeardown()
		}
	}()
	if ctx.Err() != nil || l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 {
		return
	}
	pending := make(map[string]probeTarget)
	for i := range snapshot.Models {
		row := &snapshot.Models[i]
		// oMLX/MLX enforce concurrency server-side; apply the Apple Silicon
		// unified-memory safety cap immediately without probing the engine.
		if isOMLXOrMLXEngine(row.Engine) {
			configured := uint64(1)
			if row.Concurrency != nil {
				configured = *row.Concurrency
			}
			if safeCap, ok := unifiedMem.maxSafeConcurrency(snapshot, row, configured); ok {
				if safeCap <= 1 && (row.State == "loaded" || (row.Concurrency != nil && *row.Concurrency > 1)) {
					one := uint64(1)
					row.Concurrency = &one
				} else if row.Concurrency != nil && safeCap > 0 && *row.Concurrency > safeCap {
					capped := safeCap
					row.Concurrency = &capped
				}
			}
			// Preserve matching Kit runtime metadata (e.g. warmup opt-out and
			// reload identity) while keeping the unified-memory concurrency cap
			// in effect and skipping capacity probing.
			if o := observed[row.ID]; !o.matches(*row) {
				delete(observed, row.ID)
			} else if row.Concurrency != nil && o.concurrency > *row.Concurrency {
				o.concurrency = *row.Concurrency
				observed[row.ID] = o
			}
			continue
		}
		o := observed[row.ID]
		if !o.matches(*row) {
			delete(observed, row.ID)
			continue
		}
		if o.probeKey != "" {
			pending[row.ID] = probeTarget{o.instanceID, o.probeKey}
		}
	}
	for id, old := range l.runtimeByModel {
		if next := observed[id]; next.instanceID != old.instanceID {
			replaced = true
			_, cancels := l.cancelPrefixWarmupLocked(id)
			warmupCancels = append(warmupCancels, cancels...)
			// A replacement can reuse both the Pi selector and the endpoint.
			delete(l.piInstances, id)
			if next.instanceID != "" {
				l.observePiModelLocked(id, next.piModel, next.baseURL)
			}
		}
	}
	l.runtimeByModel = observed
	for id, active := range l.probes {
		if target, ok := pending[id]; !ok || active.target != target {
			active.cancel()
			delete(l.probes, id)
		}
	}
	for id, done := range l.probeAttempts {
		if pending[id] != done {
			delete(l.probeAttempts, id)
		}
	}
	for i := range snapshot.Models {
		row := &snapshot.Models[i]
		id := row.ID
		target, ok := pending[id]
		if !ok {
			continue
		}
		// Serve immediately, one request at a time until Kit confirms more slots.
		row.Concurrency = new(uint64(1))
		if l.probeAttempts[id] == target {
			continue
		}
		if _, running := l.probes[id]; !running {
			l.wg.Add(1)
			probeCtx, cancel := context.WithCancel(l.ctx)
			active := &activeProbe{target: target, cancel: cancel}
			l.probes[id] = active
			go l.runConcurrencyProbe(probeCtx, active, id)
		}
	}
}

func (l *Library) runConcurrencyProbe(ctx context.Context, probe *activeProbe, modelID string) {
	defer l.wg.Done()
	defer probe.cancel()
	started := time.Now()
	run, cancel := context.WithTimeout(ctx, 75*time.Second)
	defer cancel()
	tool, gen := l.toolHandle.Snapshot()
	client, err := l.modelClient(run, tool, gen)
	if err == nil && client != nil && client.capacity {
		// Kit deduplicates measurements. Only the background refresh waits.
		var data []byte
		data, err = client.readInstance(run, modelID, probe.target.instanceID, "capacity", 4096)
		var report struct {
			Usage [][2]uint64 `json:"probe_usage"`
		}
		if err == nil && json.Unmarshal(data, &report) == nil {
			for _, pair := range report.Usage {
				recordConcurrencyProbeObservation(modelID, pair[0], pair[1])
			}
		}
	} else if err == nil {
		err = errors.New("Kit capacity probe unavailable")
	}
	if err != nil && ctx.Err() == nil {
		slog.Warn("local_models.capacity_unavailable", "model", modelID, "error", err)
	}
	l.mu.Lock()
	if l.probes[modelID] != probe || ctx.Err() != nil || l.closed {
		l.mu.Unlock()
		return
	}
	delete(l.probes, modelID)
	l.probeAttempts[modelID] = probe.target
	l.mu.Unlock()
	l.Refresh(l.ctx)
	slog.Info("local_models.capacity_check_finished", "duration_ms", time.Since(started).Milliseconds())
}

func snapshotHasOMLXOrMLXModel(snapshot *wire.LocalModelsSnapshot) bool {
	if snapshot == nil {
		return false
	}
	for i := range snapshot.Models {
		if isOMLXOrMLXEngine(snapshot.Models[i].Engine) {
			return true
		}
	}
	return false
}

type concurrencyProbeUnifiedMemory struct {
	hostTotalBytes        uint64
	hostMetalBytes        uint64
	backendTotalBytes     uint64
	backendMetalBytes     uint64
	liveTotalBytes        uint64
	liveMetalBytes        uint64
	suppressLiveHostProbe bool
}

func (m concurrencyProbeUnifiedMemory) maxSafeConcurrency(snapshot *wire.LocalModelsSnapshot, row *wire.LocalModel, configured uint64) (uint64, bool) {
	baseTotal, hasBase := unifiedPoolTotalBytes(snapshot, row, m.hostTotalBytes)
	combinedTotal := tightenPositiveUint64(baseTotal, m.backendTotalBytes)
	if combinedTotal == 0 {
		return configured, false
	}
	safeCap := configured
	var baseMetal uint64
	if hasBase {
		baseMetal = m.hostMetalBytes
		if baseMetal == 0 && !m.suppressLiveHostProbe {
			baseMetal = liveHostMetalForTotal(baseTotal, m.liveTotalBytes, m.liveMetalBytes)
		}
		safeCap = min(safeCap, ComputeUnifiedMemoryBudget(baseTotal, baseMetal).MaxSafeConcurrency(row.MemoryBytes, configured))
	}
	combinedMetal := tightenPositiveUint64(tightenPositiveUint64(m.hostMetalBytes, baseMetal), m.backendMetalBytes)
	if combinedMetal == 0 && !m.suppressLiveHostProbe {
		combinedMetal = liveHostMetalForTotal(combinedTotal, m.liveTotalBytes, m.liveMetalBytes)
	}
	safeCap = min(safeCap, ComputeUnifiedMemoryBudget(combinedTotal, combinedMetal).MaxSafeConcurrency(row.MemoryBytes, configured))
	if m.backendTotalBytes > 0 {
		safeCap = min(safeCap, ComputeUnifiedMemoryBudget(m.backendTotalBytes, m.backendMetalBytes).MaxSafeConcurrency(row.MemoryBytes, configured))
	}
	return safeCap, true
}

func (l *Library) effectiveConcurrencyProbeUnifiedMemory() concurrencyProbeUnifiedMemory {
	if l == nil {
		return concurrencyProbeUnifiedMemory{}
	}
	resolved := resolveOMLXBackendsUnifiedMemory(l.registeredOMLXBackends())
	out := concurrencyProbeUnifiedMemory{
		hostTotalBytes:        l.hostTotalMemoryBytes,
		hostMetalBytes:        l.hostMetalWorkingSetBytes,
		backendTotalBytes:     resolved.totalBytes,
		backendMetalBytes:     resolved.metalWorkingSetBytes,
		suppressLiveHostProbe: resolved.suppressLiveHostProbe,
	}
	if out.hostMetalBytes == 0 && !out.suppressLiveHostProbe {
		out.liveTotalBytes, out.liveMetalBytes = detectLiveHostUnifiedMemory()
	}
	return out
}

func unifiedPoolTotalBytes(snapshot *wire.LocalModelsSnapshot, model *wire.LocalModel, hostTotalBytes uint64) (uint64, bool) {
	if model == nil || (model.Pool != "unified" && !isOMLXOrMLXEngine(model.Engine)) {
		return 0, false
	}
	// Prefer explicit Apple Silicon host unified memory reported by the daemon.
	if hostTotalBytes > 0 {
		return hostTotalBytes, true
	}
	// For oMLX/MLX backends, the unified/system pool's TotalBytes reflects the
	// backend-reported host unified memory even when Library.Options omits it.
	if isOMLXOrMLXEngine(model.Engine) && snapshot != nil {
		for _, pool := range snapshot.Pools {
			if (pool.ID == model.Pool || pool.Kind == "unified" || pool.Kind == "system") && pool.TotalBytes > 0 {
				return pool.TotalBytes, true
			}
		}
	}
	return 0, false
}

func (l *Library) cancelAllProbes() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for id, active := range l.probes {
		active.cancel()
		delete(l.probes, id)
	}
	clear(l.probeAttempts)
	clear(l.runtimeByModel)
}

package localmodels

import (
	"context"
	"sort"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const defaultJITIdleUnloadTTL = 60 * time.Second

type jitModelOrigin uint8

const (
	jitModelOriginManual jitModelOrigin = iota + 1
	jitModelOriginAuto
)

// noteJITModelOriginLocked records the source that admitted a model. The
// caller holds Library.mu. A settled snapshot only fills an unknown source so
// it cannot turn a JIT model back into a manual model during Refresh.
func (l *Library) noteJITModelOriginLocked(id string, automatic bool) {
	if l == nil || id == "" {
		return
	}
	if l.jitOrigins == nil {
		l.jitOrigins = make(map[string]jitModelOrigin)
	}
	if automatic {
		l.jitOrigins[id] = jitModelOriginAuto
	} else if _, exists := l.jitOrigins[id]; !exists {
		l.jitOrigins[id] = jitModelOriginManual
	}
}

func (l *Library) setJITModelOriginLocked(id string, automatic bool) {
	if l == nil || id == "" {
		return
	}
	if l.jitOrigins == nil {
		l.jitOrigins = make(map[string]jitModelOrigin)
	}
	if automatic {
		l.jitOrigins[id] = jitModelOriginAuto
	} else {
		l.jitOrigins[id] = jitModelOriginManual
	}
}

func (l *Library) clearJITModelOriginLocked(id string) { delete(l.jitOrigins, id) }

func (l *Library) prepareJITLoadAction(action Action, automatic bool) (Action, []string) {
	if action.Name != ActionLoad {
		return action, nil
	}
	l.mu.Lock()
	if automatic && len(action.UnloadFirst) == 0 {
		action.UnloadFirst = l.jitIdleReplacementCandidatesLocked(action.Model)
	}
	replacement := append([]string(nil), action.UnloadFirst...)
	l.mu.Unlock()
	return action, replacement
}

func (l *Library) modelJITOriginLocked(id string) jitModelOrigin {
	if l == nil || l.jitOrigins == nil {
		return jitModelOriginManual
	}
	origin := l.jitOrigins[id]
	if origin == 0 {
		return jitModelOriginManual
	}
	return origin
}

func (l *Library) idleTTLForModelLocked(id string) time.Duration {
	if preset := l.activeLoadedPresets[id]; preset != nil && preset.IdleTTLSeconds != nil {
		if *preset.IdleTTLSeconds > 0 {
			return time.Duration(*preset.IdleTTLSeconds) * time.Second
		}
	}
	if l.modelJITOriginLocked(id) == jitModelOriginAuto {
		return defaultJITIdleUnloadTTL
	}
	return l.idleUnloadTTL
}

// HasIdleTTLOverride reports whether a loaded model owns an explicit idle
// policy. Daemon-wide reset/default fan-out uses this to leave that model's
// backend TTL untouched while changing the fallback for other models.
func (l *Library) HasIdleTTLOverride(id string) bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	preset := l.activeLoadedPresets[id]
	return preset != nil && preset.IdleTTLSeconds != nil && *preset.IdleTTLSeconds > 0
}

// IsJITModelOriginAuto reports whether a model was admitted by automatic JIT loading.
func (l *Library) IsJITModelOriginAuto(id string) bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.modelJITOriginLocked(id) == jitModelOriginAuto
}

func (l *Library) idlePolicyExpiredLocked(id string, now time.Time) bool {
	act := l.activity[id]
	if act == nil || act.activeLeases > 0 || act.lastUsedAt.IsZero() {
		return false
	}
	ttl := l.idleTTLForModelLocked(id)
	return ttl > 0 && now.Sub(act.lastUsedAt) >= ttl
}

func (l *Library) modelHasActiveBenchmarkLocked(row wire.LocalModel) bool {
	for _, reservation := range l.omlxBenchReservations {
		if reservation == nil || reservation.backend == nil {
			continue
		}
		if reservation.backend.HandlesModel(row) {
			return true
		}
	}
	return false
}

// jitIdleReplacementCandidatesLocked returns the oldest idle automatic model.
// It intentionally excludes manual, pinned, leased, benchmarked, and in-flight
// models. The caller holds Library.mu.
func (l *Library) jitIdleReplacementCandidatesLocked(target string) []string {
	if l.current == nil {
		return nil
	}
	type candidate struct {
		id   string
		last time.Time
	}
	candidates := make([]candidate, 0, len(l.current.Models))
	for _, model := range l.current.Models {
		if model.ID == target || model.State != "loaded" || l.modelJITOriginLocked(model.ID) != jitModelOriginAuto {
			continue
		}
		if l.isModelPinnedByBackend(model.ID) || l.modelHasActiveBenchmarkLocked(model) || l.hasActiveLeasesLocked(model.ID) {
			continue
		}
		if l.loadReservationHeldLocked(model.ID) || l.unloading[model.ID] > 0 || l.jobs[model.ID] != nil || l.hasPendingOrActiveEngineUpgradeLocked(model.ID) {
			continue
		}
		act := l.activity[model.ID]
		if act == nil || act.activeLeases > 0 {
			continue
		}
		candidates = append(candidates, candidate{id: model.ID, last: act.lastUsedAt})
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].last.Equal(candidates[j].last) {
			return candidates[i].id < candidates[j].id
		}
		return candidates[i].last.Before(candidates[j].last)
	})
	if len(candidates) == 0 {
		return nil
	}
	return []string{candidates[0].id}
}

func (l *Library) unloadJITReplacementModels(ctx context.Context, ids []string) error {
	for _, id := range ids {
		l.mu.Lock()
		row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
		if row == nil || row.State != "loaded" || l.modelJITOriginLocked(id) != jitModelOriginAuto || l.hasActiveLeasesLocked(id) || l.isModelPinnedByBackend(id) || l.modelHasActiveBenchmarkLocked(*row) || l.jobs[id] != nil || l.probes[id] != nil || l.prefixWarmups[id] != nil || l.hasPendingOrActiveEngineUpgradeLocked(id) {
			l.mu.Unlock()
			continue
		}
		release, err := l.tryReserveUnloadLocked([]string{id}, false)
		if err != nil {
			l.mu.Unlock()
			continue
		}
		invalidated, warmupCancels := l.cancelPrefixWarmupLocked(id)
		logs := l.crashAutoRestartDisarmModelLocked(id, "lru_eviction")
		target := *row
		epoch := l.loadCommitEpoch[id]
		l.mu.Unlock()
		invokeCancelFuncs(warmupCancels)
		emitCrashLogEntries(logs)
		l.notifyBeforeModelTeardown()
		l.notifyPrefixWarmupInvalidatedModels(invalidated)
		backend := l.idleUnloadBackendFor(target)
		if backend == nil {
			release()
			continue
		}
		if err := backend.UnloadModel(ctx, id); err != nil {
			l.Refresh(ctx)
			release()
			return err
		}
		l.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{id: epoch})
		l.Refresh(ctx)
		l.runtimeChanged()
		release()
	}
	return nil
}

package telemetry

import (
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func localModelTelemetryAliases(model wire.LocalModel) []string {
	aliases := make([]string, 0, 3)
	appendUnique := func(raw string) {
		key := normalizeTelemetryModelKey(raw)
		if key == "" {
			return
		}
		for _, existing := range aliases {
			if existing == key {
				return
			}
		}
		aliases = append(aliases, key)
	}
	appendUnique(model.ID)
	appendUnique(model.PiModel)
	appendUnique(model.Name)
	return aliases
}

func sumTrackedModelTokens(byModel map[string]uint64, aliases []string) uint64 {
	var total uint64
	for _, key := range aliases {
		total += byModel[key]
	}
	return total
}

func trackerHasActiveForLocalModel(summary TrackerSummary, aliases []string) bool {
	for _, activeKey := range summary.ActiveModelIDs {
		if activeKey == "pi" || activeKey == "local-model" {
			return true
		}
		for _, alias := range aliases {
			if activeKey == alias {
				return true
			}
		}
	}
	return false
}

func (c *Collector) diffMetrics(
	modelID string,
	current LlamaCounters,
	trackedForModel uint64,
	modelActive bool,
	now time.Time,
) (prefillTokS, decodeTokS float64, externalTokensDelta uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prev, ok := c.prevMetrics[modelID]
	if !ok {
		c.prevMetrics[modelID] = metricsObservation{
			counters:      current,
			observedAt:    now,
			trackedTokens: trackedForModel,
		}
		return 0, 0, 0
	}
	dPromptTok := current.PromptTokens - prev.counters.PromptTokens
	dPromptSec := current.PromptSeconds - prev.counters.PromptSeconds
	dPredTok := current.PredictedTokens - prev.counters.PredictedTokens
	dPredSec := current.PredictedSeconds - prev.counters.PredictedSeconds
	if dPromptTok < 0 || dPredTok < 0 {
		// Server restarted; counters reset.
		c.prevMetrics[modelID] = metricsObservation{
			counters:      current,
			observedAt:    now,
			trackedTokens: trackedForModel,
		}
		return 0, 0, 0
	}
	if dPromptTok > 0 && dPromptSec > 0 {
		prefillTokS = dPromptTok / dPromptSec
	}
	if dPredTok > 0 && dPredSec > 0 {
		decodeTokS = dPredTok / dPredSec
	}

	llamaDelta := uint64(dPromptTok + dPredTok)
	var trackedDelta uint64
	if trackedForModel >= prev.trackedTokens {
		trackedDelta = trackedForModel - prev.trackedTokens
	}
	pendingLlama := prev.pendingLlamaTokens + llamaDelta
	pendingTracked := prev.pendingTrackedTokens + trackedDelta
	matched := min(pendingLlama, pendingTracked)
	pendingLlama -= matched
	pendingTracked -= matched

	idleTicks := prev.pendingTrackedIdleTicks
	if !modelActive {
		if pendingLlama > 0 {
			externalTokensDelta = pendingLlama
			pendingLlama = 0
		}
		if pendingTracked > 0 {
			if trackedDelta > 0 {
				idleTicks = 0
			} else {
				idleTicks++
				if idleTicks >= 1 {
					pendingTracked = 0
					idleTicks = 0
				}
			}
		} else {
			idleTicks = 0
		}
	} else {
		idleTicks = 0
	}

	c.prevMetrics[modelID] = metricsObservation{
		counters:                current,
		observedAt:              now,
		trackedTokens:           trackedForModel,
		pendingLlamaTokens:      pendingLlama,
		pendingTrackedTokens:    pendingTracked,
		pendingTrackedIdleTicks: idleTicks,
	}
	return prefillTokS, decodeTokS, externalTokensDelta
}

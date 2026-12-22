package main

import (
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	mm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	systel "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type speechSnapshotProvider interface {
	Snapshot() *wire.LocalSpeechSnapshot
}

type ttsSnapshotProvider interface {
	Snapshot() *wire.LocalTtsSnapshot
}

func newDaemonTelemetryCollector(
	snapshotLocalModels func() *wire.LocalModelsSnapshot,
	scrapeEngineTelemetry systel.EngineTelemetryScraper,
	daemonProvider func() *daemon.Daemon,
	localSpeech speechSnapshotProvider,
	localTts ttsSnapshotProvider,
	stateDir string,
	localModelsStateDir string,
	localModelsBaseDir string,
) (*systel.Collector, func()) {
	perfRollupPath := ""
	if trimmed := strings.TrimSpace(stateDir); trimmed != "" {
		perfRollupPath = filepath.Join(trimmed, "telemetry", "perf-rollup.sqlite")
	}
	collector := systel.NewCollector(systel.Options{
		SnapshotLocalModels:   snapshotLocalModels,
		ScrapeEngineTelemetry: scrapeEngineTelemetry,
		PerfRollupPath:        perfRollupPath,
		SnapshotCompanionMemory: func() systel.CompanionMemorySample {
			var sample systel.CompanionMemorySample
			if daemonProvider != nil {
				if localDaemon := daemonProvider(); localDaemon != nil {
					if localMediaSvc := localDaemon.LocalMedia(); localMediaSvc != nil {
						sample.OMLXRunning = localMediaSvc.OMLXRunning()
						if arb, ok := localMediaSvc.ArbiterStatus(); ok {
							sample.MultimodalBytes = arb.ActiveMultimodalBytes
						}
						if onnxRetBytes, _ := localMediaSvc.ONNXRetrievalResidentMemory(); onnxRetBytes > 0 {
							sample.PinnedRetrievalBytes += onnxRetBytes
							sample.PinnedRetrievalSource = "estimated"
						}
						if onnxOtherBytes := localMediaSvc.ONNXNonRetrievalResidentMemory(); onnxOtherBytes > 0 {
							sample.MultimodalBytes += onnxOtherBytes
						}
					}
				}
			}
			if localSpeech != nil {
				if speechSnap := localSpeech.Snapshot(); speechSnap != nil && speechSnap.Runtime != nil {
					sample.VoiceVRAMBytes += speechSnap.Runtime.VramUsedBytes
					sample.VoiceRAMBytes += speechSnap.Runtime.RamUsedBytes
				}
			}
			if localTts != nil {
				if ttsSnap := localTts.Snapshot(); ttsSnap != nil && ttsSnap.Runtime != nil {
					sample.VoiceVRAMBytes += ttsSnap.Runtime.VramUsedBytes
					sample.VoiceRAMBytes += ttsSnap.Runtime.RamUsedBytes
				}
			}
			return sample
		},
		SnapshotVoiceFallbacks: func() []systel.VoiceFallbackState {
			var out []systel.VoiceFallbackState
			if localSpeech != nil {
				if speechSnap := localSpeech.Snapshot(); speechSnap != nil && speechSnap.Runtime != nil {
					out = append(out, systel.VoiceFallbackState{
						Subsystem:       "speech",
						ModelID:         speechSnap.Runtime.ActiveModel,
						RequestedDevice: speechSnap.Runtime.RequestedDevice,
						EffectiveDevice: speechSnap.Runtime.EffectiveDevice,
						FallbackReason:  speechSnap.Runtime.FallbackReason,
					})
				}
			}
			if localTts != nil {
				if ttsSnap := localTts.Snapshot(); ttsSnap != nil && ttsSnap.Runtime != nil {
					out = append(out, systel.VoiceFallbackState{
						Subsystem:       "tts",
						ModelID:         ttsSnap.Runtime.ActiveModel,
						RequestedDevice: ttsSnap.Runtime.RequestedDevice,
						EffectiveDevice: ttsSnap.Runtime.EffectiveDevice,
						FallbackReason:  ttsSnap.Runtime.FallbackReason,
					})
				}
			}
			return out
		},
		LocalModelsStateDir: localModelsStateDir,
		LocalModelsBaseDir:  localModelsBaseDir,
	})
	stopFn := func() {
		if daemonProvider != nil {
			if localDaemon := daemonProvider(); localDaemon != nil {
				if ctrl := localDaemon.LocalAiControl(); ctrl != nil {
					ctrl.CloseBenchmark()
				}
				localDaemon.CloseLocalHealth()
			}
		}
		_ = collector.Close()
	}
	return collector, stopFn
}

func wireDaemonTelemetryIncidentSinks(collector *systel.Collector, localDaemon *daemon.Daemon) {
	if collector == nil || localDaemon == nil {
		return
	}
	if localMediaSvc := localDaemon.LocalMedia(); localMediaSvc != nil {
		localMediaSvc.SetArbiterEventSink(func(ev mm.ArbiterEvent) {
			summary := fmt.Sprintf("MemoryArbiter %s granted for %s", ev.Kind, ev.Modality)
			if len(ev.YieldedModels) > 0 {
				summary = fmt.Sprintf("MemoryArbiter %s yielded %d LLM(s) for %s", ev.Kind, len(ev.YieldedModels), ev.Modality)
			}
			collector.RecordEvent(systel.IncidentEventInput{
				Timestamp: ev.Timestamp,
				Kind:      ev.Kind,
				Severity:  systel.EventSeverityInfo,
				ModelID:   ev.ModelID,
				Subsystem: "multimodal",
				Summary:   summary,
				Detail: map[string]any{
					"modality":             string(ev.Modality),
					"yielded_models":       ev.YieldedModels,
					"estimated_peak_bytes": ev.EstimatedPeakBytes,
				},
			})
			for _, yieldedModel := range ev.YieldedModels {
				collector.RecordModelEviction(yieldedModel, "")
			}
		})
	}
	if ctrl := localDaemon.LocalAiControl(); ctrl != nil {
		ctrl.SetOnIncidentEvent(collector.RecordEvent)
	}
	if ttlProvider := localDaemon.LocalModelsIdleUnloadTTLProvider(); ttlProvider != nil {
		collector.SetIdleUnloadTTLProvider(ttlProvider)
	}
	if err := localDaemon.InitLocalHealth(collector); err != nil {
		slog.Warn("localhealth.init_failed", "error", err)
	}
}

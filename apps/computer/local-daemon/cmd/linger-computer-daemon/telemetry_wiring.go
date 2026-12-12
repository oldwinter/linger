package main

import (
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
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
	localDaemon *daemon.Daemon,
	localSpeech speechSnapshotProvider,
	localTts ttsSnapshotProvider,
	localModelsStateDir string,
	localModelsBaseDir string,
) *systel.Collector {
	return systel.NewCollector(systel.Options{
		SnapshotLocalModels:   snapshotLocalModels,
		ScrapeEngineTelemetry: scrapeEngineTelemetry,
		SnapshotCompanionMemory: func() systel.CompanionMemorySample {
			var sample systel.CompanionMemorySample
			if localDaemon != nil {
				if localMediaSvc := localDaemon.LocalMedia(); localMediaSvc != nil {
					if arb, ok := localMediaSvc.ArbiterStatus(); ok {
						if arb.HostTotalMemoryBytes > 0 {
							sample.PinnedRetrievalBytes = arb.PinnedBytes
						}
						sample.MultimodalBytes = arb.ActiveMultimodalBytes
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
		LocalModelsStateDir: localModelsStateDir,
		LocalModelsBaseDir:  localModelsBaseDir,
	})
}

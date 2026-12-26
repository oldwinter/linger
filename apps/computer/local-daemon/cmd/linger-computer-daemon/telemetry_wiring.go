package main

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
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

type selectedOMLXEngineTelemetryScraper interface {
	ScrapeEngineTelemetryWithSelectedOMLX(ctx context.Context, selected *localmodels.OMLXBackend) (localmodels.EngineTelemetrySnapshot, error)
}

type omlxRuntimeController struct {
	stateMu   sync.Mutex
	controlMu sync.Mutex
	backend   *localmodels.OMLXBackend
	mode      localmodels.OMLXDiscoveryMode
	discover  func(ctx context.Context, opts localmodels.OMLXDiscoveryOptions) (localmodels.OMLXDiscoveryResult, error)
	baseEnv   map[string]string
	stateDir  string
	hostBytes uint64
}

func newOMLXRuntimeController(
	initialBackend *localmodels.OMLXBackend,
	initialMode localmodels.OMLXDiscoveryMode,
	baseEnv map[string]string,
	stateDir string,
	hostBytes uint64,
) *omlxRuntimeController {
	return &omlxRuntimeController{
		backend:   initialBackend,
		mode:      initialMode,
		discover:  localmodels.DiscoverOrCreateOMLXBackend,
		baseEnv:   maps.Clone(baseEnv),
		stateDir:  stateDir,
		hostBytes: hostBytes,
	}
}

func (c *omlxRuntimeController) CurrentBackend() *localmodels.OMLXBackend {
	if c == nil {
		return nil
	}
	c.stateMu.Lock()
	b := c.backend
	c.stateMu.Unlock()
	return b
}

func (c *omlxRuntimeController) Running() bool {
	return c.RunningContext(context.Background())
}

func (c *omlxRuntimeController) RunningContext(ctx context.Context) bool {
	b := c.CurrentBackend()
	if b == nil {
		return false
	}
	if b.Running() {
		return true
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, 600*time.Millisecond)
	defer cancel()
	return b.Healthy(probeCtx)
}

func (c *omlxRuntimeController) Control(ctrlCtx context.Context, action string) error {
	if c == nil {
		return nil
	}
	c.controlMu.Lock()
	defer c.controlMu.Unlock()

	c.stateMu.Lock()
	b := c.backend
	mode := c.mode
	c.stateMu.Unlock()

	switch action {
	case "start":
		if b != nil {
			if b.Running() {
				return nil
			}
			probeCtx, cancelProbe := context.WithTimeout(ctrlCtx, 600*time.Millisecond)
			healthy := b.Healthy(probeCtx)
			cancelProbe()
			if healthy {
				return nil
			}
			if mode == localmodels.OMLXDiscoveryManaged {
				return b.Start(ctrlCtx, c.baseEnv)
			}
		}
		startEnv := maps.Clone(c.baseEnv)
		if startEnv == nil {
			startEnv = make(map[string]string)
		}
		startEnv[localmodels.OMLXAutoStartEnvKey] = "1"
		discoverFn := c.discover
		if discoverFn == nil {
			discoverFn = localmodels.DiscoverOrCreateOMLXBackend
		}
		res, discErr := discoverFn(ctrlCtx, localmodels.OMLXDiscoveryOptions{
			Environment:      startEnv,
			StateDirectory:   c.stateDir,
			TotalMemoryBytes: c.hostBytes,
		})
		if discErr != nil {
			return discErr
		}
		if res.Backend == nil {
			return &mm.ManagerActionError{
				Code:    "ENGINE_NOT_INSTALLED",
				Message: "oMLX binary is not installed yet. Install oMLX first.",
			}
		}
		c.stateMu.Lock()
		c.backend = res.Backend
		c.mode = res.Mode
		c.stateMu.Unlock()
		return nil
	case "stop":
		if b == nil {
			return nil
		}
		if mode != localmodels.OMLXDiscoveryManaged {
			return &mm.ManagerActionError{
				Code:    "EXTERNAL_ENGINE_UNMANAGED",
				Message: "oMLX is running as an external application; stop it from the oMLX app.",
			}
		}
		return b.Stop(ctrlCtx)
	default:
		return &mm.ManagerActionError{
			Code:    "ACTION_UNSUPPORTED",
			Message: fmt.Sprintf("Unsupported oMLX action: %s", action),
		}
	}
}

func (c *omlxRuntimeController) DynamicEngineTelemetryScraper(lib selectedOMLXEngineTelemetryScraper) systel.EngineTelemetryScraper {
	return func(ctx context.Context) (localmodels.EngineTelemetrySnapshot, error) {
		live := c.CurrentBackend()
		if lib != nil {
			return lib.ScrapeEngineTelemetryWithSelectedOMLX(ctx, live)
		}
		if live != nil {
			return localmodels.ScrapeOMLXBackendsTelemetry(ctx, live)
		}
		return localmodels.ScrapeOMLXBackendsTelemetry(ctx)
	}
}

func newDaemonTelemetryCollector(
	snapshotLocalModels func() *wire.LocalModelsSnapshot,
	scrapeEngineTelemetry systel.EngineTelemetryScraper,
	omlxConfigured func() bool,
	daemonProvider func() *daemon.Daemon,
	localSpeech speechSnapshotProvider,
	localTts ttsSnapshotProvider,
	stateDir string,
	localModelsStateDir string,
	localModelsBaseDir string,
) (*systel.Collector, func()) {
	var localMediaProvider func() *daemon.LocalMediaService
	if daemonProvider != nil {
		localMediaProvider = func() *daemon.LocalMediaService {
			if localDaemon := daemonProvider(); localDaemon != nil {
				return localDaemon.LocalMedia()
			}
			return nil
		}
	}
	collector, stopCollector := newDaemonTelemetryCollectorWithLocalMedia(
		snapshotLocalModels,
		scrapeEngineTelemetry,
		omlxConfigured,
		localMediaProvider,
		localSpeech,
		localTts,
		stateDir,
		localModelsStateDir,
		localModelsBaseDir,
	)
	stopFn := func() {
		if daemonProvider != nil {
			if localDaemon := daemonProvider(); localDaemon != nil {
				localDaemon.StopManagedIdleMemorySweeper()
				if ctrl := localDaemon.LocalAiControl(); ctrl != nil {
					ctrl.CloseBenchmark()
				}
				localDaemon.CloseLocalHealth()
			}
		}
		stopCollector()
	}
	return collector, stopFn
}

func newDaemonTelemetryCollectorWithLocalMedia(
	snapshotLocalModels func() *wire.LocalModelsSnapshot,
	scrapeEngineTelemetry systel.EngineTelemetryScraper,
	omlxConfigured func() bool,
	localMediaProvider func() *daemon.LocalMediaService,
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
		SnapshotCompanionMemoryContext: func(ctx context.Context) systel.CompanionMemorySample {
			var sample systel.CompanionMemorySample
			if omlxConfigured != nil {
				sample.OMLXConfigured = omlxConfigured()
			}
			if localMediaProvider != nil {
				if localMediaSvc := localMediaProvider(); localMediaSvc != nil {
					// When OMLXConfigured is true and a scraper is wired,
					// Collector already performs a single caller-context-bound
					// scrape; skip the redundant preliminary health probe.
					if !sample.OMLXConfigured || scrapeEngineTelemetry == nil {
						sample.OMLXRunning = localMediaSvc.OMLXRunningContext(ctx)
					}
					if arb, ok := localMediaSvc.ArbiterStatus(); ok {
						sample.MultimodalBytes = arb.ActiveMultimodalBytes
					}
					onnxBreakdown := localMediaSvc.ONNXResidentMemoryBreakdown()
					sample.ONNXRetrievalBytes = onnxBreakdown.RetrievalBytes
					if onnxBreakdown.NonRetrievalBytes > 0 {
						sample.MultimodalBytes += onnxBreakdown.NonRetrievalBytes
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
	localDaemon.StartManagedIdleMemorySweeper(context.Background(), 0)
}

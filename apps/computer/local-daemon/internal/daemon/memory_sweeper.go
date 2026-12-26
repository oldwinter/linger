// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package daemon

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const (
	defaultIdleMemorySweepInterval  = 5 * time.Minute
	defaultScanKeepIdleTTL          = 5 * time.Minute
	defaultPaneHealthScreenIdleTTL  = 2 * time.Minute
	defaultStaticLogCacheIdleTTL    = 10 * time.Minute
	defaultTelemetryActivityIdleTTL = 24 * time.Hour
)

// IdleMemorySweepStats reports how many idle or expired in-process items were
// reclaimed across one SweepIdleMemory pass.
type IdleMemorySweepStats struct {
	PrivacyVaultSessionsEvicted int
	LedgerOperationsPruned      int
	TranscriptScanKeepEvicted   int
	TranscriptDirCacheEvicted   int
	PaneHealthScreensCleared    int
	PaneHealthEntriesRemoved    int
	StaticLogCacheEvicted       int
	TelemetryModelsEvicted      int
}

// TotalReclaimed returns the sum of all reclaimed entries across subsystems.
func (s IdleMemorySweepStats) TotalReclaimed() int {
	return s.PrivacyVaultSessionsEvicted +
		s.LedgerOperationsPruned +
		s.TranscriptScanKeepEvicted +
		s.TranscriptDirCacheEvicted +
		s.PaneHealthScreensCleared +
		s.PaneHealthEntriesRemoved +
		s.StaticLogCacheEvicted +
		s.TelemetryModelsEvicted
}

type prunableOperationLedger interface {
	Prune() int
}

type managedIdleMemorySweeper struct {
	stop         func()
	ownerDone    <-chan struct{}
	processOwned bool
}

func (s *managedIdleMemorySweeper) active() bool {
	if s == nil {
		return false
	}
	select {
	case <-s.ownerDone:
		return false
	default:
		return true
	}
}

type idleMemorySweepConfig struct {
	scanKeepIdleTTL          time.Duration
	paneHealthScreenIdleTTL  time.Duration
	staticLogCacheIdleTTL    time.Duration
	telemetryActivityIdleTTL time.Duration
}

func defaultIdleMemorySweepConfig() idleMemorySweepConfig {
	return idleMemorySweepConfig{
		scanKeepIdleTTL:          defaultScanKeepIdleTTL,
		paneHealthScreenIdleTTL:  defaultPaneHealthScreenIdleTTL,
		staticLogCacheIdleTTL:    defaultStaticLogCacheIdleTTL,
		telemetryActivityIdleTTL: defaultTelemetryActivityIdleTTL,
	}
}

// SweepIdleMemory performs one deterministic pass releasing idle or expired
// in-process caches across the privacy vault, operation ledger, herdr-core
// transcript engine, pane health evaluator, static metrics log cache, and
// inference telemetry tracker. Every subsystem reference is nil-safe.
func (d *Daemon) SweepIdleMemory() IdleMemorySweepStats {
	return d.sweepIdleMemoryWithConfig(defaultIdleMemorySweepConfig())
}

func (d *Daemon) sweepIdleMemoryWithConfig(cfg idleMemorySweepConfig) IdleMemorySweepStats {
	if d == nil {
		return IdleMemorySweepStats{}
	}
	var stats IdleMemorySweepStats

	if d.localAiControl != nil {
		if vault := d.localAiControl.Vault(); vault != nil {
			stats.PrivacyVaultSessionsEvicted = vault.SweepExpired()
		}
	}

	if d.ledger != nil {
		if prunable, ok := d.ledger.(prunableOperationLedger); ok {
			stats.LedgerOperationsPruned = prunable.Prune()
		}
	}

	d.herdrCoreMu.Lock()
	transcriptEng := d.herdrCoreTranscript
	paneHealth := d.herdrCorePaneHealth
	d.herdrCoreMu.Unlock()

	if transcriptEng != nil {
		stats.TranscriptScanKeepEvicted, stats.TranscriptDirCacheEvicted = transcriptEng.SweepIdle(cfg.scanKeepIdleTTL)
	}
	if paneHealth != nil {
		stats.PaneHealthScreensCleared, stats.PaneHealthEntriesRemoved = paneHealth.SweepIdle(cfg.paneHealthScreenIdleTTL)
	}

	stats.StaticLogCacheEvicted = localmodels.SweepStaticLogCacheIdle(cfg.staticLogCacheIdleTTL)

	if d.telemetryTracker != nil {
		stats.TelemetryModelsEvicted = d.telemetryTracker.SweepIdle(cfg.telemetryActivityIdleTTL)
	}

	if stats.TotalReclaimed() > 0 {
		slog.Debug(
			"daemon.idle_memory_swept",
			"privacy_vault_sessions", stats.PrivacyVaultSessionsEvicted,
			"ledger_operations", stats.LedgerOperationsPruned,
			"transcript_scankeep", stats.TranscriptScanKeepEvicted,
			"transcript_dircache", stats.TranscriptDirCacheEvicted,
			"pane_health_screens", stats.PaneHealthScreensCleared,
			"pane_health_entries", stats.PaneHealthEntriesRemoved,
			"static_log_cache", stats.StaticLogCacheEvicted,
			"telemetry_models", stats.TelemetryModelsEvicted,
		)
	}
	return stats
}

// StartIdleMemorySweeper launches a background goroutine that invokes
// SweepIdleMemory on every interval tick (defaulting to 5 minutes when
// interval <= 0) until ctx is cancelled or the returned idempotent stop
// function is called.
func (d *Daemon) StartIdleMemorySweeper(ctx context.Context, interval time.Duration) func() {
	if d == nil {
		return func() {}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if interval <= 0 {
		interval = defaultIdleMemorySweepInterval
	}
	sweepCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-sweepCtx.Done():
				return
			case <-ticker.C:
				d.SweepIdleMemory()
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			<-done
		})
	}
}

// StartManagedIdleMemorySweeper starts a process-scoped idle memory sweeper for
// this Daemon if one is not already active. Process-scoped sweepers survive
// reversible full <-> gateway_only mode transitions and terminate cleanly when
// StopManagedIdleMemorySweeper is called on shutdown.
func (d *Daemon) StartManagedIdleMemorySweeper(ctx context.Context, interval time.Duration) {
	if ctx == nil {
		ctx = context.Background()
	}
	d.ensureIdleMemorySweeper(ctx, interval, true)
}

func (d *Daemon) ensureRunScopedIdleMemorySweeper(ctx context.Context) {
	d.ensureIdleMemorySweeper(ctx, defaultIdleMemorySweepInterval, false)
}

func (d *Daemon) ensureIdleMemorySweeper(ctx context.Context, interval time.Duration, processOwned bool) {
	if d == nil || ctx == nil || ctx.Err() != nil {
		return
	}
	d.idleSweeperMu.Lock()
	defer d.idleSweeperMu.Unlock()
	if current := d.idleSweeper; current != nil {
		if current.active() && (current.processOwned || !processOwned) {
			return
		}
		// Join the old loop before replacing a canceled or run-scoped owner.
		current.stop()
	}
	d.idleSweeper = &managedIdleMemorySweeper{
		stop:         d.StartIdleMemorySweeper(ctx, interval),
		ownerDone:    ctx.Done(),
		processOwned: processOwned,
	}
}

// StopManagedIdleMemorySweeper terminates any managed idle memory sweeper
// associated with this Daemon and waits for its goroutine to exit.
func (d *Daemon) StopManagedIdleMemorySweeper() {
	d.stopIdleMemorySweeper(false)
}

func (d *Daemon) stopRunScopedIdleMemorySweeper() {
	d.stopIdleMemorySweeper(true)
}

func (d *Daemon) stopIdleMemorySweeper(runOnly bool) {
	if d == nil {
		return
	}
	d.idleSweeperMu.Lock()
	defer d.idleSweeperMu.Unlock()
	if current := d.idleSweeper; current != nil && (!runOnly || !current.processOwned) {
		current.stop()
		d.idleSweeper = nil
	}
}

func (d *Daemon) hasActiveManagedIdleMemorySweeper() bool {
	if d == nil {
		return false
	}
	d.idleSweeperMu.Lock()
	defer d.idleSweeperMu.Unlock()
	return d.idleSweeper.active()
}

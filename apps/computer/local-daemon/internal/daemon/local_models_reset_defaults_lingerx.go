package daemon

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	pinative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var (
	resetDefaultsReloadWaitTimeout  = 25 * time.Second
	resetDefaultsReloadPollInterval = 100 * time.Millisecond
)

// cancellableMutex is a zero-value-safe mutual exclusion lock whose
// LockContext respects caller context cancellation while preserving lock
// ordering.
type cancellableMutex struct {
	mu      sync.Mutex
	held    bool
	changed chan struct{}
}

func (m *cancellableMutex) LockContext(ctx context.Context) (func(), error) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		m.mu.Lock()
		if !m.held {
			m.held = true
			m.mu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					m.mu.Lock()
					m.held = false
					if m.changed != nil {
						close(m.changed)
						m.changed = nil
					}
					m.mu.Unlock()
				})
			}, nil
		}
		if m.changed == nil {
			m.changed = make(chan struct{})
		}
		ch := m.changed
		m.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func findSnapshotModel(snap *wire.LocalModelsSnapshot, modelID string) (wire.LocalModel, bool) {
	if snap == nil {
		return wire.LocalModel{}, false
	}
	for _, m := range snap.Models {
		if m.ID == modelID {
			return m, true
		}
	}
	return wire.LocalModel{}, false
}

type localModelReloadWaiter interface {
	ReloadAndWaitLoaded(ctx context.Context, modelID string, timeout time.Duration) error
}

type localModelPresetReloadWaiter interface {
	ReloadAndWaitLoadedWithPresetResult(ctx context.Context, modelID string, timeout time.Duration, preset *localmodels.ModelPreset) (localmodels.PresetReloadResult, error)
}

type localModelPresetStoreProvider interface {
	PresetStore() *localmodels.ModelPresetStore
}

type localModelPresetSessionController interface {
	ClearLoadedPreset(modelID string)
	FreezeLoadedPreset(modelID string, preset *localmodels.ModelPreset)
	EnsureLoadedPresetFrozenWithGen(modelID string, preset *localmodels.ModelPreset) uint64
	SnapshotLoadedPresetsWithGen() map[string]localmodels.LoadedPresetSnapshot
	SnapshotLoadedPresetEntryWithGen(modelID string) (localmodels.LoadedPresetSnapshot, bool)
	RestoreLoadedPresetEntryIfGen(modelID string, expectedGen uint64, expectAbsent bool, preset *localmodels.ModelPreset, tracked bool) bool
}

type localModelPresetResolver interface {
	ResolveClampedPresetForModel(modelID string) (*localmodels.ModelPreset, localmodels.ModelPresetCapabilities, error)
}

type localModelMultiOMLXProvider interface {
	OMLXBackends() []*localmodels.OMLXBackend
}

type localModelStrictPiSyncer interface {
	SyncPiProfileStrict() error
}

type localModelConcurrencySnapshotter interface {
	SnapshotMaxConcurrencyOverrides() map[string]int
}

type localModelAmbiguousChecker interface {
	IsAmbiguousModelID(modelID string) bool
}

func cloneUint64Ptr(in *uint64) *uint64 {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

func uint64PtrEqual(a, b *uint64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

// applyOMLXIdleTTLAllLoaded updates Library idle TTL and fans out the change to
// every loaded model on the managed oMLX backend. If a mid-loop remote update
// fails, it restores both the Library TTL and every model that already accepted
// the new TTL before returning the combined error.
func applyOMLXIdleTTLAllLoaded(
	ctx context.Context,
	library LocalModelLibrary,
	tunable localModelTuningLibrary,
	targetTTL time.Duration,
	prevTTL time.Duration,
	opLabel string,
) error {
	tunable.SetIdleUnloadTTL(targetTTL)
	omlx := tunable.OMLXBackend()
	if omlx == nil || !omlx.IsManaged() {
		return nil
	}
	sp, ok := library.(localModelSnapshotProvider)
	if !ok {
		return nil
	}
	snap := sp.Snapshot()
	if snap == nil {
		return nil
	}
	var updatedModels []string
	overrides, _ := library.(localModelIdleTTLOverrideProvider)
	jitOrigins, _ := library.(localModelJITOriginProvider)
	for _, m := range snap.Models {
		if m.State != "loaded" || !omlx.HandlesModel(m) {
			continue
		}
		if (overrides != nil && overrides.HasIdleTTLOverride(m.ID)) || (jitOrigins != nil && jitOrigins.IsJITModelOriginAuto(m.ID)) {
			continue
		}
		if err := omlx.ConfigureModelIdleTTL(ctx, m.ID, targetTTL); err != nil {
			tunable.SetIdleUnloadTTL(prevTTL)
			var rbErrs []error
			if len(updatedModels) > 0 {
				rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
				for _, doneID := range updatedModels {
					if rbErr := omlx.ConfigureModelIdleTTL(rbCtx, doneID, prevTTL); rbErr != nil {
						rbErrs = append(rbErrs, fmt.Errorf("rollback oMLX idle TTL for %s: %w", doneID, rbErr))
					}
				}
				rbCancel()
			}
			if len(rbErrs) > 0 {
				return fmt.Errorf("%s for %s: %w (rollback failed: %w)", opLabel, m.ID, err, errors.Join(rbErrs...))
			}
			return fmt.Errorf("%s for %s: %w", opLabel, m.ID, err)
		}
		updatedModels = append(updatedModels, m.ID)
	}
	return nil
}

func isManagedResetReloadRow(row wire.LocalModel, omlxBackends []*localmodels.OMLXBackend, ambChecker localModelAmbiguousChecker) bool {
	if ambChecker != nil && ambChecker.IsAmbiguousModelID(row.ID) {
		return false
	}
	var matchedOMLX *localmodels.OMLXBackend
	for _, omlx := range omlxBackends {
		if omlx != nil && omlx.HandlesModel(row) {
			if matchedOMLX != nil {
				// Ambiguous multi-oMLX ownership: fail closed.
				return false
			}
			matchedOMLX = omlx
		}
	}
	if matchedOMLX != nil {
		return matchedOMLX.IsManaged()
	}
	switch localmodels.NormalizePresetEngine(row.Engine) {
	case "llama.cpp", "polystrata", "strata", localmodels.EngineMLX:
		return true
	case localmodels.EngineOMLX:
		return len(omlxBackends) == 1 && omlxBackends[0] != nil && omlxBackends[0].IsManaged()
	default:
		return false
	}
}

// waitForReloadTerminalLoaded waits until target modelID genuinely reaches
// terminal "loaded" state after Act(ActionLoad) accepts the request. When the
// model was already "loaded" before Act, a stale pre-reload "loaded" snapshot
// with an unchanged ObservedAt (and no loading transition) is NOT accepted as
// completion of the newly triggered reload.
func waitForReloadTerminalLoaded(
	ctx context.Context,
	sp localModelSnapshotProvider,
	modelID string,
	preObservedAt string,
	preState string,
	timeout time.Duration,
	pollInterval time.Duration,
) error {
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	if pollInterval <= 0 {
		pollInterval = 100 * time.Millisecond
	}
	sawLoading := preState == "loading"
	checkOnce := func() (done bool, err error) {
		snap := sp.Snapshot()
		row, found := findSnapshotModel(snap, modelID)
		if !found {
			return false, nil
		}
		if row.State == "loading" {
			sawLoading = true
			return false, nil
		}
		fresh := preObservedAt == "" || snap.ObservedAt != preObservedAt || row.State != preState
		if row.State == "loaded" {
			if preState == "loaded" && !sawLoading && !fresh {
				return false, nil
			}
			return true, nil
		}
		if !fresh && !sawLoading {
			return false, nil
		}
		if row.State == "failed" {
			if row.Error != nil && row.Error.Code != "" {
				return true, fmt.Errorf("reload %s failed (%s): %s", modelID, row.Error.Code, row.Error.Detail)
			}
			return true, fmt.Errorf("reload %s entered failed state", modelID)
		}
		if sawLoading && (row.State == "idle" || row.State == "absent" || row.State == "unavailable") {
			return true, fmt.Errorf("reload %s ended in state %s instead of loaded", modelID, row.State)
		}
		return false, nil
	}

	if done, err := checkOnce(); done {
		return err
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			if done, err := checkOnce(); done {
				return err
			}
			return fmt.Errorf("reload %s timed out waiting to reach loaded state", modelID)
		case <-ticker.C:
			if done, err := checkOnce(); done {
				return err
			}
		}
	}
}

// ResetLocalModelDefaults serializes one-click recovery, restores controllable
// local-model runtime parameters (real startup idle TTL, foreground quiet
// window, standby policy, oMLX context ceiling & adaptive memory guard) to
// factory defaults strictly inside the canonical lock & after conflict checks,
// confirms oMLX restart, model reload, and strict Pi profile sync BEFORE
// clearing persisted localhealth overrides, and compensates all mutated state
// fail-closed on any downstream or SQLite commit error.
func (d *Daemon) ResetLocalModelDefaults(ctx context.Context, modelID string) (localmodels.ResetDefaultsResponse, error) {
	resp := localmodels.ResetDefaultsResponse{
		RestoredKeys: []string{},
	}
	if d == nil {
		resp.Noop = true
		return resp, nil
	}

	releaseResetMu, lockErr := d.resetDefaultsMu.LockContext(ctx)
	if lockErr != nil {
		return resp, lockErr
	}
	defer releaseResetMu()

	trimmedModel := strings.TrimSpace(modelID)

	// Acquire the shared immediate preset transaction lock BEFORE the crash
	// auto-restart fence (strict lock order: resetDefaultsMu -> presetTx ->
	// crashFence -> Library/OMLX/Store/Pi locks) so single-model immediate
	// preset writes and global/targeted resets never interleave or deadlock.
	var presetStore *localmodels.ModelPresetStore
	if psp, ok := d.localModels.(localModelPresetStoreProvider); ok {
		presetStore = psp.PresetStore()
	}
	if presetStore != nil {
		var (
			releaseTx func()
			txErr     error
		)
		if trimmedModel == "" {
			releaseTx, txErr = presetStore.AcquireGlobalImmediateTx(ctx)
		} else {
			releaseTx, txErr = presetStore.AcquireModelImmediateTx(ctx, trimmedModel)
		}
		if txErr != nil {
			return resp, txErr
		}
		defer releaseTx()
	}

	// Fence and drain crash auto-restart for the whole reset (oMLX tuning
	// restart and the final reload) so no automatic load can race either.
	releaseFence, fenceErr := fenceCrashAutoRestartsForTuning(d.localModels, "reset_to_defaults")
	if fenceErr != nil {
		return resp, fenceErr
	}
	defer releaseFence()

	addRestored := func(key string) {
		if key != "" && !slices.Contains(resp.RestoredKeys, key) {
			resp.RestoredKeys = append(resp.RestoredKeys, key)
		}
	}

	defaultTTL := d.defaultIdleUnloadTTL
	if defaultTTL < 0 {
		defaultTTL = 0
	}
	defaultTTLSec := int(defaultTTL / time.Second)

	tunable, _ := d.localModels.(localModelTuningLibrary)
	var omlxBackend *localmodels.OMLXBackend
	var omlxBackends []*localmodels.OMLXBackend
	if multi, ok := d.localModels.(localModelMultiOMLXProvider); ok {
		omlxBackends = multi.OMLXBackends()
	}
	if tunable != nil {
		omlxBackend = tunable.OMLXBackend()
		if len(omlxBackends) == 0 && omlxBackend != nil {
			omlxBackends = []*localmodels.OMLXBackend{omlxBackend}
		}
	}
	ambChecker, _ := d.localModels.(localModelAmbiguousChecker)

	// Snapshot pre-reset global and hot runtime knobs so any downstream failure
	// (including partial multi-model reload failures, strict Pi sync errors, or
	// SQLite commit errors) compensates every mutated parameter.
	var (
		prevIdleTTL              time.Duration
		prevQuietMs              *uint64
		prevStandbyPolicy        string
		prevMaxConcurrency       map[string]int
		prevA8Models             map[string]bool
		prevPiCompaction         map[string]pinative.PiCompactionOverrideSnapshot
		prevPiCompactionAgentDir string
		prevOMLXMaxCtx           uint64
		omlxTuningTxs            = make(map[*localmodels.OMLXBackend]*localmodels.OMLXTuningTx, len(omlxBackends))
		persistedOMLXMaxCtxKnob  bool
		restartedOMLXGlobal      bool
		reloadedAny              bool
		liveKnobsRestored        bool
		refreshedInVerify        bool
	)
	recordOMLXTuning := func(b *localmodels.OMLXBackend, res localmodels.OMLXTuningApplyResult) {
		if b == nil || !res.Mutated {
			return
		}
		tx := omlxTuningTxs[b]
		if tx == nil {
			tx = &localmodels.OMLXTuningTx{}
			omlxTuningTxs[b] = tx
		}
		tx.Record(res)
	}
	snapshotLiveKnobs := func() {
		if tunable != nil {
			prevIdleTTL = tunable.IdleUnloadTTL()
			prevQuietMs = cloneUint64Ptr(tunable.ForegroundQuietMs())
			prevStandbyPolicy = tunable.StandbyPolicy()
		}
		if cs, ok := d.localModels.(localModelConcurrencySnapshotter); ok {
			prevMaxConcurrency = cs.SnapshotMaxConcurrencyOverrides()
		}
		if omlxBackend != nil {
			prevOMLXMaxCtx = omlxBackend.MaxContextTokens()
			prevA8Models = omlxBackend.SnapshotTunedA8Models()
		}
	}
	snapshotLiveKnobs()

	beforeHotRestore := func(_ context.Context, localKeys []string) error {
		// Re-snapshot live knobs strictly inside localhealth's canonical lock
		// (after conflict checks, before Phase 1a mutations) so compensation
		// always captures the exact pre-restore runtime and managed Pi config.
		snapshotLiveKnobs()
		adapter := &daemonHealthAdapter{daemon: d}
		agentDir := adapter.managedPiAgentDir()
		var snappedPiCompaction map[string]pinative.PiCompactionOverrideSnapshot
		for _, key := range localKeys {
			if key == lh.KnobOMLXMaxContextTokens {
				persistedOMLXMaxCtxKnob = true
			}
			if strings.HasPrefix(key, lh.KnobPiCompactionPrefix) {
				target := strings.TrimPrefix(key, lh.KnobPiCompactionPrefix)
				piKey := adapter.resolvePiCompactionModelKey(target)
				if piKey == "" {
					piKey = target
				}
				snap, snapErr := pinative.SnapshotPiCompactionOverride(agentDir, piKey, d.localModelsStateDir)
				if snapErr != nil {
					return fmt.Errorf("snapshot Pi compaction override for %s: %w", piKey, snapErr)
				}
				if snappedPiCompaction == nil {
					snappedPiCompaction = make(map[string]pinative.PiCompactionOverrideSnapshot)
				}
				snappedPiCompaction[piKey] = snap
			}
		}
		prevPiCompactionAgentDir = agentDir
		prevPiCompaction = snappedPiCompaction
		return nil
	}

	// Runs strictly inside localhealth's canonical lock & after conflict checks.
	restoreDriftedLiveKnobs := func(rctx context.Context) ([]string, error) {
		if tunable == nil {
			return nil, nil
		}
		var restored []string
		if tunable.IdleUnloadTTL() != defaultTTL {
			prevTTL := tunable.IdleUnloadTTL()
			if err := applyOMLXIdleTTLAllLoaded(rctx, d.localModels, tunable, defaultTTL, prevTTL, "restore oMLX idle TTL"); err != nil {
				return nil, err
			}
			restored = append(restored, lh.KnobIdleUnloadTTLSec)
		}
		if tunable.ForegroundQuietMs() != nil {
			tunable.SetForegroundQuietMs(nil)
			restored = append(restored, lh.KnobForegroundQuietMs)
		}
		if p := tunable.StandbyPolicy(); p != "" && p != lh.StandbyPolicySkipWhenStandby {
			if err := tunable.SetStandbyPolicy(lh.StandbyPolicySkipWhenStandby); err != nil {
				return nil, fmt.Errorf("restore standby policy: %w", err)
			}
			restored = append(restored, lh.KnobStandbyPolicy)
		}
		if omlx := tunable.OMLXBackend(); omlx != nil && omlx.MaxContextTokens() != 0 {
			omlx.SetMaxContextTokens(0)
			restored = append(restored, lh.KnobOMLXMaxContextTokens)
		}
		if len(restored) > 0 {
			liveKnobsRestored = true
		}
		return restored, nil
	}

	restartOMLX := func(rctx context.Context, requireRestart bool) (bool, error) {
		if tunable == nil {
			if requireRestart {
				return false, errors.New("local models library is unavailable to confirm default oMLX parameters")
			}
			return false, nil
		}
		omlx := tunable.OMLXBackend()
		if omlx == nil || !omlx.IsManaged() {
			if requireRestart {
				return false, errors.New("managed oMLX backend is unavailable to restart with default parameters")
			}
			return false, nil
		}
		cfg := omlx.Config()
		adaptive := localmodels.AdaptiveOMLXMemoryGuard(cfg.TotalMemoryBytes)
		current := omlx.CurrentRestartTuning()
		baseline := omlx.DefaultMemoryGuard()
		needsRestart := !omlx.Healthy(rctx) ||
			current.MaxConcurrentRequests != adaptive.MaxConcurrentRequests ||
			current.MemoryGuardGB != adaptive.LimitGB ||
			current.HotCacheMaxSize != adaptive.HotCacheMaxSize ||
			current.PagedSSDCacheMaxSize != adaptive.PagedSSDCacheMaxSize ||
			baseline.MaxConcurrentRequests != adaptive.MaxConcurrentRequests ||
			baseline.LimitGB != adaptive.LimitGB ||
			baseline.HotCacheMaxSize != adaptive.HotCacheMaxSize ||
			baseline.PagedSSDCacheMaxSize != adaptive.PagedSSDCacheMaxSize
		if !needsRestart {
			return false, nil
		}
		maxConc := adaptive.MaxConcurrentRequests
		memGuard := adaptive.LimitGB
		hotCache := adaptive.HotCacheMaxSize
		ssdCache := adaptive.PagedSSDCacheMaxSize
		restartCtx, cancel := context.WithTimeout(rctx, 35*time.Second)
		defer cancel()
		applyRes, err := omlx.ApplyRuntimeRestartTuningWithToken(restartCtx, d.downloadSourceEnv, localmodels.OMLXRestartTuningPatch{
			MaxConcurrentRequests: &maxConc,
			MemoryGuardGB:         &memGuard,
			HotCacheMaxSize:       &hotCache,
			PagedSSDCacheMaxSize:  &ssdCache,
		}, localmodels.OMLXRestartTuningOptions{})
		if err != nil {
			return false, fmt.Errorf("restart oMLX with default parameters: %w", err)
		}
		recordOMLXTuning(omlx, applyRes)
		restartedOMLXGlobal = true
		addRestored(lh.KnobOMLXMaxConcurrentReqs)
		addRestored(lh.KnobOMLXMemoryGuardGB)
		return true, nil
	}

	// Single transaction owner for preset reset:
	// 1) Snapshot and clear persisted disk presets using an active-tx-pinned
	//    rollback closure (immune to unrelated keySeq pruning).
	// 2) Capture per-key session and oMLX context generation tokens so failed
	//    rollbacks compare-and-restore ONLY entries still owned by this
	//    transaction (never overwriting a subsequent unload/fresh load or a
	//    non-participating sibling's deferred freeze).
	// 3) Reload targeted or preset-affected loaded managed models using an
	//    immutable nil candidate so each completed reload publishes clean
	//    defaults atomically and records its exact tuning/context/session
	//    generation tokens.
	// 4) Refresh and verify strict Pi profile sync BEFORE SQLite commits
	//    persisted override deletion.
	// 5) On any error (including SQLite commit error), restore disk presets
	//    FIRST, then global/hot knobs, epoch-checked oMLX tuning, gen-checked
	//    frozen sessions and oMLX contexts, then refresh and re-sync Pi.
	type frozenRestoreEntry struct {
		preset       *localmodels.ModelPreset
		tracked      bool
		expectedGen  uint64
		expectAbsent bool
		superseded   bool
	}
	type ctxRestoreEntry struct {
		prevCtx     uint64
		expectedGen uint64
	}
	var (
		clearedDiskIDs      []string
		presetsCleared      bool
		restorePresets      = func() (bool, error) { return false, nil }
		hadFrozenPresets    bool
		prevFrozenAll       map[string]localmodels.LoadedPresetSnapshot
		singleFrozen        frozenRestoreEntry
		hasSingleFrozen     bool
		prevEffectiveSingle *localmodels.ModelPreset
		preClearEffective   = make(map[string]*localmodels.ModelPreset)
		touchedFrozen       = make(map[string]frozenRestoreEntry)
		prevOMLXCtxByTarget = make(map[*localmodels.OMLXBackend]map[string]uint64, len(omlxBackends))
		prevOMLXCtxSingle   = make(map[*localmodels.OMLXBackend]uint64, len(omlxBackends))
		touchedOMLXCtx      = make(map[*localmodels.OMLXBackend]map[string]ctxRestoreEntry, len(omlxBackends))
		hadOMLXModelCtx     bool
	)
	presetCtrl, hasPresetCtrl := d.localModels.(localModelPresetSessionController)
	presetResolver, hasPresetResolver := d.localModels.(localModelPresetResolver)

	// Capture pre-clear clamped effective presets BEFORE mutating disk so
	// rollbacks can restore ONLY participating models without touching
	// concurrent deferred freezes on non-participating sibling models.
	if hasPresetCtrl {
		if trimmedModel == "" {
			prevFrozenAll = presetCtrl.SnapshotLoadedPresetsWithGen()
			for _, snap := range prevFrozenAll {
				if snap.Preset != nil && !snap.Preset.IsEmpty() {
					hadFrozenPresets = true
					break
				}
			}
			if hasPresetResolver {
				if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
					if snap := sp.Snapshot(); snap != nil {
						for _, row := range snap.Models {
							if row.State != "loaded" {
								continue
							}
							if _, tracked := prevFrozenAll[row.ID]; tracked {
								continue
							}
							if clamped, _, resolveErr := presetResolver.ResolveClampedPresetForModel(row.ID); resolveErr == nil && clamped != nil {
								preClearEffective[row.ID] = clamped
							}
						}
					}
				}
			}
		} else {
			prevSnap, prevFrozenTracked := presetCtrl.SnapshotLoadedPresetEntryWithGen(trimmedModel)
			if prevFrozenTracked {
				if prevSnap.Preset != nil && !prevSnap.Preset.IsEmpty() {
					hadFrozenPresets = true
					copied := *prevSnap.Preset
					prevEffectiveSingle = &copied
				}
			} else if hasPresetResolver {
				if clamped, _, resolveErr := presetResolver.ResolveClampedPresetForModel(trimmedModel); resolveErr == nil && clamped != nil {
					prevEffectiveSingle = clamped
				}
			}
			// Preserve the currently loaded session snapshot (including
			// explicit nil) during targeted reload so concurrent deferred edits
			// on the same model never bump activePresetGen and self-cancel the
			// reload.
			gen := presetCtrl.EnsureLoadedPresetFrozenWithGen(trimmedModel, prevEffectiveSingle)
			restoreSingle := prevEffectiveSingle
			if prevFrozenTracked {
				restoreSingle = prevSnap.Preset
			}
			singleFrozen = frozenRestoreEntry{
				preset:       restoreSingle,
				tracked:      true,
				expectedGen:  gen,
				expectAbsent: gen == 0,
			}
			hasSingleFrozen = true
		}
	}
	if presetStore != nil {
		var (
			finishPresetsTx func()
			clearErr        error
		)
		clearedDiskIDs, restorePresets, finishPresetsTx, clearErr = presetStore.SnapshotAndClearWithTx(trimmedModel)
		if clearErr != nil {
			return resp, fmt.Errorf("clear saved model presets: %w", clearErr)
		}
		defer finishPresetsTx()
		presetsCleared = len(clearedDiskIDs) > 0
	}
	for _, b := range omlxBackends {
		if b == nil {
			continue
		}
		if trimmedModel == "" {
			snapCtx := b.SnapshotModelContextPresets()
			prevOMLXCtxByTarget[b] = snapCtx
			for _, v := range snapCtx {
				if v > 0 {
					hadOMLXModelCtx = true
					break
				}
			}
		} else {
			v, ok := b.ModelContextPreset(trimmedModel)
			prevOMLXCtxSingle[b] = v
			if ok && v > 0 {
				hadOMLXModelCtx = true
			}
		}
	}

	presetsAffected := presetsCleared || hadFrozenPresets || hadOMLXModelCtx

	var globalReloadTargets []string
	globalReloadTargetSet := make(map[string]struct{})
	if trimmedModel == "" {
		affected := make(map[string]struct{}, len(clearedDiskIDs)+len(prevFrozenAll))
		for _, id := range clearedDiskIDs {
			affected[id] = struct{}{}
		}
		for id, snap := range prevFrozenAll {
			if snap.Preset != nil && !snap.Preset.IsEmpty() {
				affected[id] = struct{}{}
			}
		}
		for _, snapCtx := range prevOMLXCtxByTarget {
			for id, v := range snapCtx {
				if v > 0 {
					affected[id] = struct{}{}
				}
			}
		}
		if len(affected) > 0 {
			if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
				if snap := sp.Snapshot(); snap != nil {
					for _, row := range snap.Models {
						if row.State != "loaded" {
							continue
						}
						if _, ok := affected[row.ID]; !ok {
							continue
						}
						if !isManagedResetReloadRow(row, omlxBackends, ambChecker) {
							continue
						}
						globalReloadTargets = append(globalReloadTargets, row.ID)
						globalReloadTargetSet[row.ID] = struct{}{}
					}
				}
			}
			slices.Sort(globalReloadTargets)
		}
	}

	// Clear ONLY stale non-empty pre-reset frozen entries that will not be
	// reloaded below, and record per-key generation tokens so a rollback
	// compare-and-restores ONLY models still owned by this transaction (never
	// overwriting a model unloaded/reloaded after reset or a non-participating
	// sibling's deferred freeze).
	if hasPresetCtrl && trimmedModel == "" {
		for id, snap := range prevFrozenAll {
			if snap.Preset == nil || snap.Preset.IsEmpty() {
				continue
			}
			if _, willReload := globalReloadTargetSet[id]; !willReload {
				presetCtrl.ClearLoadedPreset(id)
				touchedFrozen[id] = frozenRestoreEntry{
					preset:       snap.Preset,
					tracked:      true,
					expectedGen:  0,
					expectAbsent: true,
				}
				continue
			}
			touchedFrozen[id] = frozenRestoreEntry{
				preset:       snap.Preset,
				tracked:      true,
				expectedGen:  snap.Gen,
				expectAbsent: snap.Gen == 0,
			}
		}
		for _, targetID := range globalReloadTargets {
			if _, recorded := touchedFrozen[targetID]; recorded {
				continue
			}
			if snap, wasFrozen := prevFrozenAll[targetID]; wasFrozen {
				touchedFrozen[targetID] = frozenRestoreEntry{
					preset:       nil,
					tracked:      true,
					expectedGen:  snap.Gen,
					expectAbsent: snap.Gen == 0,
				}
				continue
			}
			gen := presetCtrl.EnsureLoadedPresetFrozenWithGen(targetID, preClearEffective[targetID])
			touchedFrozen[targetID] = frozenRestoreEntry{
				preset:       preClearEffective[targetID],
				tracked:      true,
				expectedGen:  gen,
				expectAbsent: gen == 0,
			}
		}
	}
	for _, b := range omlxBackends {
		if b == nil {
			continue
		}
		if trimmedModel == "" {
			if len(prevOMLXCtxByTarget[b]) == 0 {
				continue
			}
			perModel := make(map[string]ctxRestoreEntry, len(prevOMLXCtxByTarget[b]))
			for id, prevVal := range prevOMLXCtxByTarget[b] {
				ctxGen := b.SetModelContextPresetWithToken(id, 0)
				perModel[id] = ctxRestoreEntry{
					prevCtx:     prevVal,
					expectedGen: ctxGen,
				}
			}
			touchedOMLXCtx[b] = perModel
		} else {
			ctxGen := b.SetModelContextPresetWithToken(trimmedModel, 0)
			touchedOMLXCtx[b] = map[string]ctxRestoreEntry{
				trimmedModel: {
					prevCtx:     prevOMLXCtxSingle[b],
					expectedGen: ctxGen,
				},
			}
		}
	}

	reloadOneModel := func(rctx context.Context, targetID string) error {
		if d.localModels == nil {
			return fmt.Errorf("local model engine is unavailable to reload %s", targetID)
		}
		// Prefer Library's immutable-candidate preset reload waiter so each
		// completed target atomically freezes clean defaults (nil) and returns
		// exact session, context, and oMLX tuning tokens for CAS compensation.
		if prw, ok := d.localModels.(localModelPresetReloadWaiter); ok {
			reloadRes, err := prw.ReloadAndWaitLoadedWithPresetResult(rctx, targetID, resetDefaultsReloadWaitTimeout, nil)
			for b, tok := range reloadRes.OMLXTuning {
				recordOMLXTuning(b, tok)
			}
			for b, ctxGen := range reloadRes.OMLXCtxGen {
				if ctxGen == 0 {
					continue
				}
				if perModel := touchedOMLXCtx[b]; perModel != nil {
					if entry, ok := perModel[targetID]; ok {
						entry.expectedGen = ctxGen
						perModel[targetID] = entry
					}
				}
			}
			if reloadRes.GenAllocated {
				if trimmedModel == "" {
					if entry, ok := touchedFrozen[targetID]; ok {
						if reloadRes.Superseded {
							entry.superseded = true
						} else {
							entry.expectedGen = reloadRes.PresetGen
							entry.expectAbsent = reloadRes.PresetGen == 0
						}
						touchedFrozen[targetID] = entry
					}
				} else if hasSingleFrozen {
					if reloadRes.Superseded {
						singleFrozen.superseded = true
					} else {
						singleFrozen.expectedGen = reloadRes.PresetGen
						singleFrozen.expectAbsent = reloadRes.PresetGen == 0
					}
				}
			}
			if err != nil {
				return err
			}
			reloadedAny = true
			if resp.ReloadedModelID == "" {
				resp.ReloadedModelID = targetID
			}
			return nil
		}
		if rw, ok := d.localModels.(localModelReloadWaiter); ok {
			if err := rw.ReloadAndWaitLoaded(rctx, targetID, resetDefaultsReloadWaitTimeout); err != nil {
				return err
			}
			if hasPresetCtrl {
				presetCtrl.FreezeLoadedPreset(targetID, nil)
			}
			reloadedAny = true
			if resp.ReloadedModelID == "" {
				resp.ReloadedModelID = targetID
			}
			return nil
		}
		sp, hasSnap := d.localModels.(localModelSnapshotProvider)
		if !hasSnap {
			return fmt.Errorf("local model snapshot provider is unavailable to confirm reload of %s", targetID)
		}
		preObservedAt := ""
		preState := ""
		if preSnap := sp.Snapshot(); preSnap != nil {
			preObservedAt = preSnap.ObservedAt
			if preRow, ok := findSnapshotModel(preSnap, targetID); ok {
				preState = preRow.State
			}
		}
		refusal, answered := d.localModels.Act(rctx, localmodels.Action{
			Name:  localmodels.ActionLoad,
			Model: targetID,
		}, time.Now().Add(15*time.Second))
		if !answered {
			return fmt.Errorf("reload %s did not receive confirmation from local model engine", targetID)
		}
		if refusal != nil {
			return fmt.Errorf("reload %s refused (%s): %s", targetID, refusal.Code, refusal.Detail)
		}
		if err := waitForReloadTerminalLoaded(
			rctx,
			sp,
			targetID,
			preObservedAt,
			preState,
			resetDefaultsReloadWaitTimeout,
			resetDefaultsReloadPollInterval,
		); err != nil {
			return err
		}
		if hasPresetCtrl {
			presetCtrl.FreezeLoadedPreset(targetID, nil)
		}
		reloadedAny = true
		if resp.ReloadedModelID == "" {
			resp.ReloadedModelID = targetID
		}
		return nil
	}

	// Confirm target model reload reaches terminal "loaded" state strictly
	// BEFORE deleting persisted overrides or cancelling collecting verifications.
	var confirmReload func(rctx context.Context) error
	if trimmedModel != "" {
		confirmReload = func(rctx context.Context) error {
			return reloadOneModel(rctx, trimmedModel)
		}
	} else if len(globalReloadTargets) > 0 {
		confirmReload = func(rctx context.Context) error {
			for _, targetID := range globalReloadTargets {
				if err := reloadOneModel(rctx, targetID); err != nil {
					return err
				}
			}
			return nil
		}
	}

	// Verify final runtime snapshot and strict Pi sync BEFORE LocalHealth
	// commits deletion of persisted overrides — covering BOTH per-model preset
	// changes AND global Pi-affecting overrides (such as global oMLX
	// MaxContextTokens with zero per-model presets and zero reloads).
	isPiCatalogAffected := func() bool {
		return presetsAffected ||
			prevOMLXMaxCtx != 0 ||
			persistedOMLXMaxCtxKnob ||
			restartedOMLXGlobal ||
			reloadedAny ||
			(omlxBackend != nil && omlxBackend.MaxContextTokens() != prevOMLXMaxCtx)
	}
	verifyBeforeCommit := func(rctx context.Context) error {
		piAffected := isPiCatalogAffected()
		if trimmedModel == "" && d.localModels != nil && (piAffected || liveKnobsRestored) {
			refreshCtx, cancel := context.WithTimeout(rctx, 15*time.Second)
			_ = d.localModels.Refresh(refreshCtx)
			cancel()
			refreshedInVerify = true
		}
		if piAffected {
			if syncer, ok := d.localModels.(localModelStrictPiSyncer); ok {
				if piErr := syncer.SyncPiProfileStrict(); piErr != nil {
					return fmt.Errorf("sync Pi profile after reset: %w", piErr)
				}
			}
		}
		return nil
	}

	rollbackPresetsOnErr := func(err error) (localmodels.ResetDefaultsResponse, error) {
		var compErrs []error
		// 1. Restore persisted disk presets FIRST so no subsequent Refresh or
		// Pi sync can observe the cleared state.
		if presetsCleared {
			if _, rbErr := restorePresets(); rbErr != nil {
				slog.Warn("local_models.reset_defaults_preset_rollback_failed", "error", rbErr)
				compErrs = append(compErrs, fmt.Errorf("restore saved model presets: %w", rbErr))
			}
		}
		// 2. Compensate mutated global and hot runtime knobs (MaxContextTokens,
		// ForegroundQuietMs, StandbyPolicy, MaxConcurrencyOverride, A8 prefill,
		// Pi compaction overrides + settings.json, IdleUnloadTTL, and global
		// oMLX restart tuning).
		rbCtx, rbCancel := context.WithTimeout(context.WithoutCancel(ctx), 35*time.Second)
		defer rbCancel()
		if omlxBackend != nil && omlxBackend.MaxContextTokens() != prevOMLXMaxCtx {
			omlxBackend.SetMaxContextTokens(prevOMLXMaxCtx)
		}
		if tunable != nil && !uint64PtrEqual(tunable.ForegroundQuietMs(), prevQuietMs) {
			tunable.SetForegroundQuietMs(cloneUint64Ptr(prevQuietMs))
		}
		if tunable != nil && prevStandbyPolicy != "" && tunable.StandbyPolicy() != prevStandbyPolicy {
			if rbErr := tunable.SetStandbyPolicy(prevStandbyPolicy); rbErr != nil {
				compErrs = append(compErrs, fmt.Errorf("restore standby policy: %w", rbErr))
			}
		}
		if tunable != nil && len(prevMaxConcurrency) > 0 {
			for id, prevLimit := range prevMaxConcurrency {
				if curLimit, hasCur := tunable.MaxConcurrencyOverride(id); !hasCur || curLimit != prevLimit {
					tunable.SetMaxConcurrencyOverride(id, prevLimit)
				}
			}
		}
		if omlxBackend != nil && omlxBackend.IsManaged() && len(prevA8Models) > 0 {
			for id, prevEnabled := range prevA8Models {
				if curEnabled, ok := omlxBackend.ModelA8PrefillEnabled(id); ok && curEnabled != prevEnabled {
					if rbErr := omlxBackend.ConfigureModelA8Prefill(rbCtx, id, prevEnabled); rbErr != nil {
						compErrs = append(compErrs, fmt.Errorf("restore oMLX A8 prefill for %s: %w", id, rbErr))
					}
				}
			}
		}
		if len(prevPiCompaction) > 0 {
			compKeys := make([]string, 0, len(prevPiCompaction))
			for k := range prevPiCompaction {
				compKeys = append(compKeys, k)
			}
			slices.Sort(compKeys)
			for _, piKey := range compKeys {
				if rbErr := pinative.RestorePiCompactionOverride(prevPiCompactionAgentDir, prevPiCompaction[piKey], "local_health_reset_rollback", d.localModelsStateDir); rbErr != nil {
					compErrs = append(compErrs, fmt.Errorf("restore Pi compaction override for %s: %w", piKey, rbErr))
				}
			}
		}
		if tunable != nil && tunable.IdleUnloadTTL() != prevIdleTTL {
			tunable.SetIdleUnloadTTL(prevIdleTTL)
			if omlxBackend != nil && omlxBackend.IsManaged() {
				if sp, ok := d.localModels.(localModelSnapshotProvider); ok {
					if snap := sp.Snapshot(); snap != nil {
						for _, m := range snap.Models {
							if m.State == "loaded" && omlxBackend.HandlesModel(m) {
								jitOrigins, jitOK := d.localModels.(localModelJITOriginProvider)
								idleOverrides, overrideOK := d.localModels.(localModelIdleTTLOverrideProvider)
								if (overrideOK && idleOverrides.HasIdleTTLOverride(m.ID)) || (jitOK && jitOrigins.IsJITModelOriginAuto(m.ID)) {
									continue
								}
								if rbErr := omlxBackend.ConfigureModelIdleTTL(rbCtx, m.ID, prevIdleTTL); rbErr != nil {
									compErrs = append(compErrs, fmt.Errorf("restore oMLX idle TTL for %s: %w", m.ID, rbErr))
								}
							}
						}
					}
				}
			}
		}
		for _, b := range omlxBackends {
			if b == nil || !b.IsManaged() {
				continue
			}
			tx := omlxTuningTxs[b]
			if !tx.HasMutation() {
				continue
			}
			if _, rbErr := b.RollbackTuningTx(rbCtx, d.downloadSourceEnv, tx, localmodels.OMLXRestartTuningOptions{}); rbErr != nil {
				compErrs = append(compErrs, fmt.Errorf("restore oMLX global tuning: %w", rbErr))
			}
		}
		// 3. Restore ONLY frozen active preset sessions and per-model oMLX
		// contexts still owned by this reset transaction (matching generation
		// tokens) so neither concurrent deferred freezes on non-participating
		// siblings nor freshly unloaded/reloaded models are overwritten.
		if hasPresetCtrl {
			if trimmedModel == "" {
				for id, entry := range touchedFrozen {
					if entry.superseded {
						continue
					}
					presetCtrl.RestoreLoadedPresetEntryIfGen(id, entry.expectedGen, entry.expectAbsent, entry.preset, entry.tracked)
				}
			} else if hasSingleFrozen && !singleFrozen.superseded {
				presetCtrl.RestoreLoadedPresetEntryIfGen(trimmedModel, singleFrozen.expectedGen, singleFrozen.expectAbsent, singleFrozen.preset, singleFrozen.tracked)
			}
		}
		for b, perModel := range touchedOMLXCtx {
			if b == nil {
				continue
			}
			for id, entry := range perModel {
				b.RestoreModelContextPresetIfGen(id, entry.expectedGen, entry.prevCtx)
			}
		}
		// 4. Refresh snapshot if any model reloaded, global context changed, or
		// pre-commit verify synced Pi, then strictly sync Pi so partially-
		// reloaded models or pre-commit Pi writes revert in models.json too.
		if (isPiCatalogAffected() || liveKnobsRestored) && d.localModels != nil {
			refreshCtx, cancel := context.WithTimeout(rbCtx, 10*time.Second)
			_ = d.localModels.Refresh(refreshCtx)
			cancel()
		}
		if syncer, ok := d.localModels.(localModelStrictPiSyncer); ok {
			if piErr := syncer.SyncPiProfileStrict(); piErr != nil {
				compErrs = append(compErrs, fmt.Errorf("sync Pi profile after rollback: %w", piErr))
			}
		}
		if len(compErrs) > 0 {
			err = fmt.Errorf("%w (rollback compensation failed: %w)", err, errors.Join(compErrs...))
		}
		return resp, err
	}

	// 1. Run serialized localhealth override reset + in-lock pre-restore
	// snapshot + drifted knob restoration + batched oMLX restart + reload
	// confirmation + strict Pi pre-commit verification. Any error fails closed
	// and leaves persisted overrides and collecting verifications intact.
	if svc := d.LocalHealth(); svc != nil {
		lhRes, err := svc.ResetToDefaults(ctx, d.computerID, lh.ResetDefaultsOptions{
			DefaultIdleUnloadTTLSec: defaultTTLSec,
			BeforeHotRestore:        beforeHotRestore,
			RestoreDriftedLiveKnobs: restoreDriftedLiveKnobs,
			RestartOMLX:             restartOMLX,
			ConfirmReload:           confirmReload,
			VerifyBeforeCommit:      verifyBeforeCommit,
		})
		if err != nil {
			return rollbackPresetsOnErr(err)
		}
		resp.RestartedOMLX = lhRes.RestartedOMLX
		for _, k := range lhRes.RestoredKeys {
			addRestored(k)
		}
	} else {
		liveKeys, err := restoreDriftedLiveKnobs(ctx)
		if err != nil {
			return rollbackPresetsOnErr(err)
		}
		for _, k := range liveKeys {
			addRestored(k)
		}
		restarted, err := restartOMLX(ctx, false)
		if err != nil {
			return rollbackPresetsOnErr(err)
		}
		resp.RestartedOMLX = restarted
		if confirmReload != nil {
			if err := confirmReload(ctx); err != nil {
				return rollbackPresetsOnErr(err)
			}
		}
		if err := verifyBeforeCommit(ctx); err != nil {
			return rollbackPresetsOnErr(err)
		}
	}
	if presetsAffected {
		addRestored("local_models.model_presets")
	}

	// 2. Refresh library snapshot after a successful non-reload parameter reset
	// when VerifyBeforeCommit did not already refresh it.
	if !refreshedInVerify && trimmedModel == "" && d.localModels != nil && (len(resp.RestoredKeys) > 0 || resp.RestartedOMLX) {
		refreshCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		_ = d.localModels.Refresh(refreshCtx)
		cancel()
	}

	for b, perModel := range touchedOMLXCtx {
		if b == nil {
			continue
		}
		for id, entry := range perModel {
			b.ReleaseZeroContextPresetToken(id, entry.expectedGen)
		}
	}

	slices.Sort(resp.RestoredKeys)
	if len(resp.RestoredKeys) == 0 && !resp.RestartedOMLX && resp.ReloadedModelID == "" {
		resp.Noop = true
		resp.Summary = "Already at default parameters; no reset needed."
	} else {
		resp.Summary = fmt.Sprintf("Restored %d parameter override(s) to defaults.", len(resp.RestoredKeys))
	}
	slog.Info("local_models.reset_defaults_completed",
		"restored_count", len(resp.RestoredKeys),
		"restarted_omlx", resp.RestartedOMLX,
		"reloaded_model_id", resp.ReloadedModelID,
		"noop", resp.Noop,
	)
	return resp, nil
}

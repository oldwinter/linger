package localmodels

import (
	"cmp"
	"math"
	"strings"
	"sync/atomic"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var detectHostUnifiedMemoryOverride atomic.Pointer[func() (uint64, uint64)]

func detectLiveHostUnifiedMemory() (uint64, uint64) {
	if fn := detectHostUnifiedMemoryOverride.Load(); fn != nil {
		return (*fn)()
	}
	return DetectHostUnifiedMemory()
}

func liveHostMetalForTotal(targetTotal, detTotal, detMetal uint64) uint64 {
	if targetTotal > 0 && detTotal > 0 && detTotal == targetTotal && detMetal > 0 {
		return detMetal
	}
	return 0
}

func saturatingAddOMLXBytes(a, b uint64) uint64 {
	if a > math.MaxUint64-b {
		return math.MaxUint64
	}
	return a + b
}

// resolveOMLXUnifiedMemory resolves the effective physical unified-memory
// total and Metal working-set ceiling for an OMLXBackend snapshot.
//
// Resolution priority:
//  1. When cfg.DetectUnifiedMemory is injected, it supplies fallback values
//     for any unset TotalMemoryBytes or MetalWorkingSetBytes so cross-platform
//     tests run deterministically on macOS, Linux, and Windows.
//  2. Otherwise, when cfg.TotalMemoryBytes > 0 and cfg.MetalWorkingSetBytes == 0,
//     DetectHostUnifiedMemory is consulted and its Metal working-set ceiling
//     (including live iogpu.wired_limit_mb caps on Darwin) is adopted whenever
//     the live host physical memory matches cfg.TotalMemoryBytes.
//  3. When the resolved physical total is 0 (for example non-Apple-Silicon
//     hosts, unconfigured test fixtures, or partial zero-RAM samples), zeros
//     are returned so safeBudget == 0 graceful behavior is preserved and
//     unpaired Metal limits are never adopted.
func resolveOMLXUnifiedMemory(cfg OMLXConfig) (totalBytes, metalWorkingSetBytes uint64) {
	totalBytes = cfg.TotalMemoryBytes
	metalWorkingSetBytes = cfg.MetalWorkingSetBytes
	if cfg.DetectUnifiedMemory != nil {
		detTotal, detMetal := cfg.DetectUnifiedMemory()
		if totalBytes == 0 {
			totalBytes = detTotal
		}
		if metalWorkingSetBytes == 0 {
			metalWorkingSetBytes = liveHostMetalForTotal(totalBytes, detTotal, detMetal)
		}
		if totalBytes == 0 {
			return 0, 0
		}
		return totalBytes, metalWorkingSetBytes
	}
	if totalBytes == 0 {
		return 0, 0
	}
	if metalWorkingSetBytes == 0 {
		detTotal, detMetal := detectLiveHostUnifiedMemory()
		if liveMetal := liveHostMetalForTotal(totalBytes, detTotal, detMetal); liveMetal > 0 {
			metalWorkingSetBytes = liveMetal
		}
	}
	return totalBytes, metalWorkingSetBytes
}

type omlxBackendsUnifiedMemory struct {
	totalBytes, metalWorkingSetBytes, safeBudgetBytes uint64
	guard                                             OMLXMemoryGuard
	hasGuard, suppressLiveHostProbe                   bool
}

func tightenPositiveUint64(cur, cand uint64) uint64 {
	if cand > 0 && (cur == 0 || cand < cur) {
		return cand
	}
	return cur
}

func omlxGuardPrecedes(aSafe uint64, a OMLXMemoryGuard, bSafe uint64, b OMLXMemoryGuard) bool {
	// x-1 maps positive uint64 values ascending ahead of 0 (MaxUint64).
	cmpPos := func(x, y uint64) int { return cmp.Compare(x-1, y-1) }
	return cmp.Or(
		cmpPos(aSafe, bSafe), cmpPos(uint64(max(0, a.LimitGB)), uint64(max(0, b.LimitGB))), cmpPos(uint64(max(0, a.MaxConcurrentRequests)), uint64(max(0, b.MaxConcurrentRequests))),
		cmp.Compare(a.Mode, b.Mode), cmp.Compare(a.HotCacheMaxSize, b.HotCacheMaxSize), cmp.Compare(a.PagedSSDCacheMaxSize, b.PagedSSDCacheMaxSize),
	) < 0
}

func resolveOMLXBackendsUnifiedMemory(backends []*OMLXBackend) omlxBackendsUnifiedMemory {
	res, allInjected := omlxBackendsUnifiedMemory{}, true
	for _, b := range backends {
		if b == nil {
			continue
		}
		cfg := b.Config()
		allInjected = allInjected && cfg.DetectUnifiedMemory != nil
		bTotal, bMetal := resolveOMLXUnifiedMemory(cfg)
		if bTotal > 0 {
			res.totalBytes, res.metalWorkingSetBytes = tightenPositiveUint64(res.totalBytes, bTotal), tightenPositiveUint64(res.metalWorkingSetBytes, bMetal)
		}
		cfg.TotalMemoryBytes = bTotal
		candGuard, candSafe := cfg.EffectiveMemoryGuard(), computeOMLXSafeBudgetBytes(bTotal, bMetal)
		if !res.hasGuard || omlxGuardPrecedes(candSafe, candGuard, res.safeBudgetBytes, res.guard) {
			res.guard, res.hasGuard, res.safeBudgetBytes = candGuard, true, candSafe
		}
	}
	res.suppressLiveHostProbe = res.hasGuard && allInjected
	return res
}

// computeOMLXSafeBudgetBytes computes the overflow-safe Apple Silicon unified
// memory admission redline in bytes:
//   - 0 when totalBytes == 0 (preserving non-Apple-Silicon graceful fallback).
//   - ComputeUnifiedMemoryBudget.SafeCeiling on <= 16 GiB and > 24 GiB hosts
//     (respecting 85% of Metal recommendedMaxWorkingSetSize when lower).
//   - UnifiedMemory24GiBSafeRedlineBytes (15.5 GiB) capped by floor(90% of
//     metalWorkingSetBytes) on 24 GiB Apple Silicon hosts, matching
//     MemoryArbiter without uint64 multiplication overflow.
func computeOMLXSafeBudgetBytes(totalBytes, metalWorkingSetBytes uint64) uint64 {
	if totalBytes == 0 {
		return 0
	}
	switch {
	case totalBytes <= UnifiedMemory16GiBThresholdBytes:
		return ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	case totalBytes <= UnifiedMemory24GiBThresholdBytes:
		safe := UnifiedMemory24GiBSafeRedlineBytes
		if metalWorkingSetBytes > 0 {
			metalBound := mulPercentFloor(metalWorkingSetBytes, 90)
			if metalBound > 0 && metalBound < safe {
				safe = metalBound
			}
		}
		return safe
	default:
		return ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	}
}

// computeOMLXConfirmedResidentBytes sums the resident bytes of all confirmed
// loaded chat and auxiliary models in an oMLX status catalog by exact served
// model identity (combining duplicate observations of the same served ID
// conservatively via max, independent of lossy wire-ID normalization) and takes
// the maximum against statusPoolUsedBytes (live engine pool / KV cache usage).
// Legacy /v1/models listings without load-state flags (hasLoadedFlag == false)
// return 0 because they enumerate standby and loaded models indistinguishably.
func computeOMLXConfirmedResidentBytes(
	entries []omlxCatalogEntry,
	statusPoolUsedBytes uint64,
	hasLoadedFlag bool,
) uint64 {
	if !hasLoadedFlag {
		return 0
	}
	loadedByServedID := make(map[string]uint64, len(entries))
	for _, entry := range entries {
		servedID := strings.TrimSpace(entry.ID)
		if servedID == "" || !entry.Loaded {
			continue
		}
		memBytes := entry.effectiveMemoryBytes(true)
		if prev, exists := loadedByServedID[servedID]; !exists || memBytes > prev {
			loadedByServedID[servedID] = memBytes
		}
	}
	var sum uint64
	for _, memBytes := range loadedByServedID {
		sum = saturatingAddOMLXBytes(sum, memBytes)
	}
	if statusPoolUsedBytes > sum {
		return statusPoolUsedBytes
	}
	return sum
}

func mergeUniqueOMLXStrings(dst, src []string) []string {
	if len(src) == 0 {
		return dst
	}
	seen := make(map[string]struct{}, len(dst)+len(src))
	out := make([]string, 0, len(dst)+len(src))
	for _, s := range dst {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			if _, ok := seen[trimmed]; !ok {
				seen[trimmed] = struct{}{}
				out = append(out, s)
			}
		}
	}
	for _, s := range src {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			if _, ok := seen[trimmed]; !ok {
				seen[trimmed] = struct{}{}
				out = append(out, s)
			}
		}
	}
	return out
}

// consolidateOMLXCatalogEntries merges duplicate observations sharing the exact
// trimmed served model ID in an order-independent manner before row rendering
// and FitsNow projection, preferring confirmed loaded residency and conservative
// max memory footprints while keeping distinct served IDs separate even when
// their normalized wire IDs collide.
func consolidateOMLXCatalogEntries(entries []omlxCatalogEntry) []omlxCatalogEntry {
	if len(entries) <= 1 {
		return entries
	}
	idxByServedID := make(map[string]int, len(entries))
	out := make([]omlxCatalogEntry, 0, len(entries))
	loadedMaxBytes := make([]uint64, 0, len(entries))
	anyMaxBytes := make([]uint64, 0, len(entries))
	merged := make([]bool, 0, len(entries))
	for _, cur := range entries {
		servedID := strings.TrimSpace(cur.ID)
		if servedID == "" {
			continue
		}
		idx, exists := idxByServedID[servedID]
		if !exists {
			idxByServedID[servedID] = len(out)
			out = append(out, cur)
			var lm uint64
			if cur.Loaded {
				lm = cur.effectiveMemoryBytes(true)
			}
			loadedMaxBytes = append(loadedMaxBytes, lm)
			anyMaxBytes = append(anyMaxBytes, cur.effectiveMemoryBytes(false))
			merged = append(merged, false)
			continue
		}
		merged[idx] = true
		if cur.Loaded {
			loadedMaxBytes[idx] = max(loadedMaxBytes[idx], cur.effectiveMemoryBytes(true))
		}
		anyMaxBytes[idx] = max(anyMaxBytes[idx], cur.effectiveMemoryBytes(false))
		dst := &out[idx]
		prevLoaded := dst.Loaded
		switch {
		case cur.Loaded:
			dst.Loaded = true
			dst.IsLoading = false
			dst.Failed = false
		case cur.IsLoading && !dst.Loaded:
			dst.IsLoading = true
			dst.Failed = false
		case cur.Failed && !dst.Loaded && !dst.IsLoading:
			dst.Failed = true
		}
		dst.HasLoadState = dst.HasLoadState || cur.HasLoadState
		dst.Pinned = dst.Pinned || cur.Pinned
		dst.Vision = dst.Vision || cur.Vision
		dst.ActualSize = max(dst.ActualSize, cur.ActualSize)
		dst.ResidentEstimatedSize = max(dst.ResidentEstimatedSize, cur.ResidentEstimatedSize)
		dst.MemoryBytes = max(dst.MemoryBytes, cur.MemoryBytes)
		dst.EstimatedSize = max(dst.EstimatedSize, cur.EstimatedSize)
		dst.DiskSize = max(dst.DiskSize, cur.DiskSize)
		dst.ContextLength = max(dst.ContextLength, cur.ContextLength)
		dst.MaxModelLen = max(dst.MaxModelLen, cur.MaxModelLen)
		dst.EmbeddingDimensions = max(dst.EmbeddingDimensions, cur.EmbeddingDimensions)
		preferCur := cur.Loaded && !prevLoaded
		if cur.OwnedBy != "" && (dst.OwnedBy == "" || preferCur) {
			dst.OwnedBy = cur.OwnedBy
		}
		if cur.ModelType != "" && (dst.ModelType == "" || preferCur) {
			dst.ModelType = cur.ModelType
		}
		if cur.EngineType != "" && (dst.EngineType == "" || preferCur) {
			dst.EngineType = cur.EngineType
		}
		if cur.ConfigModelType != "" && (dst.ConfigModelType == "" || preferCur) {
			dst.ConfigModelType = cur.ConfigModelType
		}
		if cur.Quantization != "" && (dst.Quantization == "" || preferCur) {
			dst.Quantization = cur.Quantization
		}
		if cur.Parameters != "" && (dst.Parameters == "" || preferCur) {
			dst.Parameters = cur.Parameters
		}
		dst.Modalities = mergeUniqueOMLXStrings(dst.Modalities, cur.Modalities)
		dst.SupportedModalities = mergeUniqueOMLXStrings(dst.SupportedModalities, cur.SupportedModalities)
		dst.InputModalities = mergeUniqueOMLXStrings(dst.InputModalities, cur.InputModalities)
		dst.Capabilities = mergeUniqueOMLXStrings(dst.Capabilities, cur.Capabilities)
		dst.AdditionalAliases = mergeUniqueOMLXStrings(dst.AdditionalAliases, cur.AdditionalAliases)
	}
	for i := range out {
		if !merged[i] {
			continue
		}
		dst := &out[i]
		if dst.Loaded {
			want := loadedMaxBytes[i]
			if want == 0 {
				want = anyMaxBytes[i]
			}
			if want > 0 && dst.effectiveMemoryBytes(true) < want {
				dst.ActualSize = want
			}
		} else if anyMaxBytes[i] > 0 && dst.effectiveMemoryBytes(false) < anyMaxBytes[i] {
			dst.EstimatedSize = anyMaxBytes[i]
		}
	}
	return out
}

// evaluateOMLXModelFitAndConcurrency evaluates safe request concurrency,
// FitsNow admission against remaining Metal / UMA safe budget headroom, and
// loaded-model MemoryPressureWarning for one oMLX catalog row.
func evaluateOMLXModelFitAndConcurrency(
	memBudget UnifiedMemoryBudget,
	safeBudget uint64,
	confirmedResidentBytes uint64,
	memBytes uint64,
	baseConcurrency uint64,
	loaded bool,
	hasLoadedFlag bool,
	poolID string,
) (rowConcurrency uint64, fitsNow *bool, pressureWarning *wire.LocalModelPressureWarning) {
	projectedBytes := memBytes
	if memBytes > 0 && hasLoadedFlag {
		if loaded {
			if confirmedResidentBytes > projectedBytes {
				projectedBytes = confirmedResidentBytes
			}
		} else {
			projectedBytes = saturatingAddOMLXBytes(confirmedResidentBytes, memBytes)
		}
	}

	rowConcurrency = memBudget.MaxSafeConcurrency(projectedBytes, baseConcurrency)
	if rowConcurrency == 0 {
		rowConcurrency = 1
	}

	if safeBudget == 0 || memBytes == 0 {
		return rowConcurrency, nil, nil
	}

	budgetCopy := min(safeBudget, maxWireInteger)
	if projectedBytes > safeBudget {
		fits := false
		fitsNow = &fits
		if loaded {
			pressureWarning = &wire.LocalModelPressureWarning{
				Level:       "high",
				Pool:        poolID,
				BudgetBytes: &budgetCopy,
			}
		}
		return rowConcurrency, fitsNow, pressureWarning
	}

	fits := true
	fitsNow = &fits
	if loaded && memBudget.Constrained24GB && saturatingAddOMLXBytes(projectedBytes, UnifiedMemoryConcurrencyReserveBytes) > safeBudget {
		pressureWarning = &wire.LocalModelPressureWarning{
			Level:       "soft",
			Pool:        poolID,
			BudgetBytes: &budgetCopy,
		}
	}
	return rowConcurrency, fitsNow, pressureWarning
}

package localmodels

const (
	// UnifiedMemory16GiBThresholdBytes identifies <=16 GiB unified memory Macs
	// that must stay strictly single-concurrency for local LLMs.
	UnifiedMemory16GiBThresholdBytes = uint64(18) << 30
	// UnifiedMemory24GiBThresholdBytes identifies <=24 GiB unified memory Macs
	// (with headroom for reported GiB vs decimal GB) governed by the 15 GiB
	// safety ceiling.
	UnifiedMemory24GiBThresholdBytes = uint64(26) << 30
	// UnifiedMemory24GiBSafeCeilingBytes is the safe local-model memory ceiling
	// on a 24 GiB Apple Silicon host, reserving ~9 GiB for macOS, LingerX
	// Desktop, and PostgreSQL/pgvector.
	UnifiedMemory24GiBSafeCeilingBytes = uint64(15) << 30
	// UnifiedMemoryConcurrencyReserveBytes is the minimum free headroom above a
	// loaded model's footprint required before permitting 2 concurrent requests
	// on constrained unified memory.
	UnifiedMemoryConcurrencyReserveBytes = uint64(3) << 30
	// UnifiedMemory24GiBDefaultIdleUnloadMinutes is the default idle unload TTL
	// on <=24 GiB Apple Silicon hosts so inactive heavy models release unified
	// RAM while oMLX preserves paged SSD KV blocks on disk.
	UnifiedMemory24GiBDefaultIdleUnloadMinutes = 10
)

// UnifiedMemoryBudget summarizes safe local-model memory bounds derived from
// host unified RAM and optional Metal recommendedMaxWorkingSetSize.
type UnifiedMemoryBudget struct {
	TotalBytes      uint64
	MetalWorkingSet uint64
	SafeCeiling     uint64
	Constrained24GB bool
}

// ComputeUnifiedMemoryBudget computes the safe local-model memory ceiling for a
// unified-memory Apple Silicon host.
func ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes uint64) UnifiedMemoryBudget {
	budget := UnifiedMemoryBudget{
		TotalBytes:      totalBytes,
		MetalWorkingSet: metalWorkingSetBytes,
	}
	if totalBytes == 0 {
		return budget
	}
	switch {
	case totalBytes <= UnifiedMemory16GiBThresholdBytes:
		budget.Constrained24GB = true
		if totalBytes > uint64(6)<<30 {
			budget.SafeCeiling = totalBytes - (uint64(6) << 30)
		} else {
			budget.SafeCeiling = totalBytes / 2
		}
	case totalBytes <= UnifiedMemory24GiBThresholdBytes:
		budget.Constrained24GB = true
		budget.SafeCeiling = UnifiedMemory24GiBSafeCeilingBytes
	default:
		if totalBytes > uint64(8)<<30 {
			budget.SafeCeiling = totalBytes - (uint64(8) << 30)
		} else {
			budget.SafeCeiling = totalBytes / 2
		}
	}
	if metalWorkingSetBytes > 0 {
		// Leave a 15% safety margin under Metal's recommendedMaxWorkingSetSize
		// so concurrent KV allocations and activations never trigger Metal OOM.
		metalSafe := mulPercentFloor(metalWorkingSetBytes, 85)
		if metalSafe > 0 && (budget.SafeCeiling == 0 || metalSafe < budget.SafeCeiling) {
			budget.SafeCeiling = metalSafe
		}
	}
	return budget
}

// mulPercentFloor computes floor(v * pct / 100) without uint64 overflow for any
// v in [0, math.MaxUint64] and pct in [0, 100].
func mulPercentFloor(v, pct uint64) uint64 {
	if pct > 100 {
		pct = 100
	}
	return (v/100)*pct + ((v%100)*pct)/100
}

// MaxSafeConcurrency returns the maximum safe request concurrency for a model
// with footprint modelBytes on this unified-memory host, bounded by configured.
func (b UnifiedMemoryBudget) MaxSafeConcurrency(modelBytes, configured uint64) uint64 {
	if configured <= 1 {
		return configured
	}
	if b.TotalBytes == 0 {
		return configured
	}
	if b.TotalBytes <= UnifiedMemory16GiBThresholdBytes {
		return 1
	}
	if b.Constrained24GB {
		if b.SafeCeiling > 0 {
			if b.SafeCeiling <= UnifiedMemoryConcurrencyReserveBytes {
				return 1
			}
			if modelBytes > 0 && modelBytes > b.SafeCeiling-UnifiedMemoryConcurrencyReserveBytes {
				return 1
			}
		}
		return min(configured, uint64(OMLXDefaultMaxConcurrentRequests))
	}
	return configured
}

// DetectHostUnifiedMemory returns the host's physical unified memory size and
// optional Metal recommendedMaxWorkingSetSize on Darwin, or zeros elsewhere.
func DetectHostUnifiedMemory() (totalBytes, metalWorkingSetBytes uint64) {
	return detectHostUnifiedMemory()
}

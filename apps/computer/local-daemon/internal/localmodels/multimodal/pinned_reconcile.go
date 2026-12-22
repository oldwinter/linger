package multimodal

import (
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

// OMLXRetrievalObservation captures the scraped oMLX retrieval runtime state
// normalized for pinned-retrieval residency reconciliation.
type OMLXRetrievalObservation struct {
	Known    bool
	Bytes    uint64
	Measured bool
	Models   []string
}

// ObserveOMLXRetrievalFromStatus extracts an OMLXRetrievalObservation from an
// EngineOMLXRuntimeStatus snapshot. Only a healthy scrape with complete
// retrieval telemetry or an explicit dial-refused stopped state (with no
// running managed process handle) yields Known=true.
func ObserveOMLXRetrievalFromStatus(status *localmodels.EngineOMLXRuntimeStatus) OMLXRetrievalObservation {
	if status == nil {
		return OMLXRetrievalObservation{Known: false}
	}
	models := slices.Clone(status.LoadedRetrievalModels)
	switch {
	case status.Running && status.Healthy && status.RetrievalTelemetryKnown:
		return OMLXRetrievalObservation{
			Known:    true,
			Bytes:    status.LoadedRetrievalBytes,
			Measured: status.LoadedRetrievalMeasured,
			Models:   models,
		}
	case status.Configured && !status.Running && status.Reason == localmodels.OMLXHealthReasonUnreachable:
		return OMLXRetrievalObservation{
			Known:    true,
			Bytes:    0,
			Measured: true,
			Models:   models,
		}
	default:
		return OMLXRetrievalObservation{
			Known:  false,
			Models: models,
		}
	}
}

// ReconciledPinnedRetrieval is the single authoritative reconciliation result
// shared by /local-models status and System Hardware Monitor.
type ReconciledPinnedRetrieval struct {
	ResidentBytes      *uint64
	Basis              string
	ActiveModels       []string
	ONNXOverlapBytes   uint64
	ONNXUnclaimedBytes uint64
}

// ReconcilePinnedRetrieval combines an oMLX retrieval observation with an
// atomic ONNX resident memory breakdown.
//
// When oMLX retrieval is unavailable (omlx.Known == false), combined retrieval
// is reported as unavailable with nil bytes, zero ONNX overlap deduction, and
// ONNXUnclaimedBytes = onnx.RetrievalBytes so callers keep ONNX retrieval
// weights in the general ONNX/multimodal bucket once without double-counting
// or presenting a partial ONNX subtotal as complete retrieval.
func ReconcilePinnedRetrieval(
	omlx OMLXRetrievalObservation,
	onnx ONNXResidentMemoryBreakdown,
) ReconciledPinnedRetrieval {
	combinedModels := mergeSortedUniqueStrings(omlx.Models, onnx.RetrievalModels)
	if !omlx.Known {
		return ReconciledPinnedRetrieval{
			ResidentBytes:      nil,
			Basis:              PinnedResidentBasisUnavailable,
			ActiveModels:       combinedModels,
			ONNXOverlapBytes:   0,
			ONNXUnclaimedBytes: onnx.RetrievalBytes,
		}
	}
	combinedBytes := omlx.Bytes + onnx.RetrievalBytes
	var basis string
	switch {
	case combinedBytes == 0:
		basis = PinnedResidentBasisMeasured
	case onnx.RetrievalBytes > 0:
		// Any contributing ONNX retrieval runtime uses estimated bytes, so the
		// combined provenance must stay estimated rather than measured.
		basis = PinnedResidentBasisEstimated
	case omlx.Measured:
		basis = PinnedResidentBasisMeasured
	default:
		basis = PinnedResidentBasisEstimated
	}
	return ReconciledPinnedRetrieval{
		ResidentBytes:      &combinedBytes,
		Basis:              basis,
		ActiveModels:       combinedModels,
		ONNXOverlapBytes:   onnx.RetrievalBytes,
		ONNXUnclaimedBytes: 0,
	}
}

func mergeSortedUniqueStrings(lists ...[]string) []string {
	total := 0
	for _, list := range lists {
		total += len(list)
	}
	if total == 0 {
		return nil
	}
	seen := make(map[string]struct{}, total)
	out := make([]string, 0, total)
	for _, list := range lists {
		for _, item := range list {
			trimmed := strings.TrimSpace(item)
			if trimmed == "" {
				continue
			}
			if _, ok := seen[trimmed]; ok {
				continue
			}
			seen[trimmed] = struct{}{}
			out = append(out, trimmed)
		}
	}
	if len(out) == 0 {
		return nil
	}
	slices.Sort(out)
	return out
}

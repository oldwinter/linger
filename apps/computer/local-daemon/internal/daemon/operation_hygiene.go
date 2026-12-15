package daemon

import (
	"log/slog"
	"sync"
	"time"

	opproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	opprov "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	opnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

var (
	recentlyFinishedOpsMu sync.Mutex
	recentlyFinishedOps   = map[string]time.Time{}

	operationHygieneObserverMu sync.RWMutex
	operationHygieneObserver   func(opID string, report opproc.ReapReport)
)

// SetOperationHygieneObserver registers a callback notified after an operation
// finishes its lineage hygiene sweep so Resource Manager can track surviving
// orphans without performing full-host process scans on health checks.
func SetOperationHygieneObserver(fn func(opID string, report opproc.ReapReport)) {
	operationHygieneObserverMu.Lock()
	operationHygieneObserver = fn
	operationHygieneObserverMu.Unlock()
}

// RecordRecentlyFinishedOperation remembers when opID finished so Resource
// Manager orphan attribution respects the 5-second settlement grace window.
func RecordRecentlyFinishedOperation(opID string, finishedAt time.Time) {
	if opID == "" {
		return
	}
	if finishedAt.IsZero() {
		finishedAt = time.Now()
	}
	cutoff := finishedAt.Add(-60 * time.Second)
	recentlyFinishedOpsMu.Lock()
	recentlyFinishedOps[opID] = finishedAt
	for id, ts := range recentlyFinishedOps {
		if ts.Before(cutoff) {
			delete(recentlyFinishedOps, id)
		}
	}
	recentlyFinishedOpsMu.Unlock()
}

// IsRecentlyFinishedOperation reports whether opID finished within the grace
// duration prior to now.
func IsRecentlyFinishedOperation(opID string, now time.Time, grace time.Duration) bool {
	if opID == "" || grace <= 0 {
		return false
	}
	if now.IsZero() {
		now = time.Now()
	}
	recentlyFinishedOpsMu.Lock()
	ts, ok := recentlyFinishedOps[opID]
	recentlyFinishedOpsMu.Unlock()
	if !ok {
		return false
	}
	return now.Sub(ts) <= grace
}

func reapFinishedOperationLineage(operationID string, spec opprov.OperationSpec) {
	RecordRecentlyFinishedOperation(operationID, time.Now())
	if operationID == "" || opnative.HasLiveResidentWithLineageOpID(operationID) {
		return
	}
	worktreePath := spec.WorkingDirectory
	if spec.WorktreeIsolation != nil && spec.WorktreeIsolation.Path != "" {
		worktreePath = spec.WorktreeIsolation.Path
	}
	report := opproc.ReapOperationLineage(operationID, worktreePath)
	if report.Matched > 0 {
		slog.Info("runner.operation.lineage_reaped",
			"operation_id", operationID,
			"matched", report.Matched,
			"signaled", report.Signaled,
			"killed", report.Killed,
			"remaining", report.Remaining,
		)
	}
	operationHygieneObserverMu.RLock()
	observer := operationHygieneObserver
	operationHygieneObserverMu.RUnlock()
	if observer != nil && report.Remaining > 0 {
		observer(operationID, report)
	}
}

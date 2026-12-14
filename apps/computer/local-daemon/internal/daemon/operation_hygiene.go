package daemon

import (
	"log/slog"

	opproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	opprov "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	opnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func reapFinishedOperationLineage(operationID string, spec opprov.OperationSpec) {
	if operationID == "" || opnative.HasLiveResidentWithLineageOpID(operationID) {
		return
	}
	worktreePath := spec.WorkingDirectory
	if spec.WorktreeIsolation != nil && spec.WorktreeIsolation.Path != "" {
		worktreePath = spec.WorktreeIsolation.Path
	}
	if report := opproc.ReapOperationLineage(operationID, worktreePath); report.Matched > 0 {
		slog.Info("runner.operation.lineage_reaped",
			"operation_id", operationID,
			"matched", report.Matched,
			"signaled", report.Signaled,
			"killed", report.Killed,
			"remaining", report.Remaining,
		)
	}
}

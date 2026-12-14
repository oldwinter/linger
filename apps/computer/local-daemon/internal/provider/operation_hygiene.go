package provider

import (
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	execproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	execnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func injectOperationLineageEnv(environment map[string]string, spec OperationSpec) map[string]string {
	lineageOpID := strings.TrimSpace(spec.TaskID)
	if lineageOpID == "" {
		lineageOpID = stableEventID("op", fmt.Sprintf("%s\x00%s\x00%s\x00%d", spec.Provider, spec.ScopeID, spec.OperationKind, time.Now().UTC().UnixNano()))
	}
	worktreeCandidate := ""
	if spec.WorktreeIsolation != nil {
		worktreeCandidate = spec.WorktreeIsolation.Path
	}
	return execproc.InjectLineageEnv(environment, execproc.LineageTags{
		DaemonInstance: execproc.CurrentDaemonInstanceID(),
		DaemonPID:      os.Getpid(),
		OperationID:    lineageOpID,
		AgentID:        spec.AgentID,
		WorkitemID:     execproc.ExtractWorkitemID(spec.ScopeID, worktreeCandidate, spec.WorkingDirectory, spec.CLIWorkspaceDirectory),
	})
}

func appendV8HeapOOMDiagnosticHint(logger *slog.Logger, environment map[string]string, spec OperationSpec, result *Result) {
	if result == nil || result.Status != "failed" {
		return
	}
	if !execnative.DetectV8HeapOOM(result.Error, result.PublicDetail, result.Output) {
		return
	}
	hint := execnative.V8HeapOOMHint(environment)
	if hint == "" {
		return
	}
	logger.Warn("runtime.operation.v8_heap_oom_hint",
		"operation_id", spec.TaskID,
		"provider", spec.Provider,
		"guard_mode", execnative.ResolveChildResourceGuardMode(environment),
	)
	if !strings.Contains(result.Error, execnative.EnvChildResourceGuard) {
		if result.Error == "" {
			result.Error = hint
		} else {
			result.Error = result.Error + " (" + hint + ")"
		}
	}
	if result.PublicDetail != "" && !strings.Contains(result.PublicDetail, execnative.EnvChildResourceGuard) {
		result.PublicDetail = result.PublicDetail + " (" + hint + ")"
	}
}

package provider

import (
	"os"
	"path/filepath"
)

// WorktreeBinding identifies an isolated Git worktree allocated for a native
// Agent Task Operation.
type WorktreeBinding struct {
	TaskID   string
	RepoPath string
	Path     string
	Branch   string
	BaseRef  string
}

// ContextWorkspaceDir returns the Daemon Context View workspace holding
// `.teamhub/cli/`, `.agents/skills/`, and playground state. When the Operation
// runs inside an isolated Git worktree, this remains the Context View path so
// worktree checkouts stay clean of Linger runtime files.
func (spec OperationSpec) ContextWorkspaceDir() string {
	if spec.CLIWorkspaceDirectory != "" {
		return spec.CLIWorkspaceDirectory
	}
	return spec.WorkingDirectory
}

func appendContextWorkspaceReadOnlyPaths(readOnlyPaths []string, spec OperationSpec, readOnlySweep bool) []string {
	contextWorkspace := spec.ContextWorkspaceDir()
	if spec.WorkingDirectory != "" && filepath.IsAbs(spec.WorkingDirectory) && readOnlySweep {
		readOnlyPaths = append(readOnlyPaths, spec.WorkingDirectory)
	}
	if contextWorkspace != "" && filepath.IsAbs(contextWorkspace) {
		if readOnlySweep && contextWorkspace != spec.WorkingDirectory {
			readOnlyPaths = append(readOnlyPaths, contextWorkspace)
		}
		teamhubCLIDir := filepath.Join(contextWorkspace, ".teamhub", "cli")
		if _, err := os.Lstat(teamhubCLIDir); err == nil {
			readOnlyPaths = append(readOnlyPaths, teamhubCLIDir)
		}
	}
	return readOnlyPaths
}

func appendWorktreeWritablePaths(writablePaths []string, spec OperationSpec) []string {
	contextWorkspace := spec.ContextWorkspaceDir()
	if contextWorkspace != "" && filepath.IsAbs(contextWorkspace) && contextWorkspace != spec.WorkingDirectory {
		writablePaths = append(writablePaths, contextWorkspace)
	}
	if spec.SharedTask.WritableTaskRoot != "" && filepath.IsAbs(spec.SharedTask.WritableTaskRoot) {
		writablePaths = append(writablePaths, spec.SharedTask.WritableTaskRoot)
	}
	if spec.WorktreeIsolation != nil && spec.WorktreeIsolation.RepoPath != "" && filepath.IsAbs(spec.WorktreeIsolation.RepoPath) {
		gitDir := filepath.Join(spec.WorktreeIsolation.RepoPath, ".git")
		if _, err := os.Lstat(gitDir); err == nil {
			writablePaths = append(writablePaths, gitDir)
		}
	}
	return writablePaths
}

func appendContextReadablePaths(spec OperationSpec) []string {
	if spec.SharedTask.ReadableTasksRoot != "" && filepath.IsAbs(spec.SharedTask.ReadableTasksRoot) {
		return []string{spec.SharedTask.ReadableTasksRoot}
	}
	return nil
}

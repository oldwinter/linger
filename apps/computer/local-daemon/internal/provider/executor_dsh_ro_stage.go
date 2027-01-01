package provider

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const dshReadOnlyStagePrefix = "linger-dsh-ro-*"

// dshReadOnlyStage owns an ephemeral, owner-only staging directory allocated
// strictly outside OperationTemp ($TMPDIR) and RuntimeHome ($DSH_HOME) for
// DSH's declarative overlay patch and @lingerx/dsh-bridge module. Because it
// is a sibling rather than a descendant of $TMPDIR, Linux Landlock can seal
// the staging directory and its files read-only without stripping
// writeDir | readDir from $TMPDIR through ancestor exclusion.
type dshReadOnlyStage struct {
	temp *localworkspace.OperationTemp
}

func prepareDSHReadOnlyStage(operationTempPath, tempBase, stateDirectory string) (*dshReadOnlyStage, error) {
	stageBase := resolveDSHReadOnlyStageBase(operationTempPath, tempBase, stateDirectory)
	temp, err := localworkspace.PreparePrivateTemp(stageBase, dshReadOnlyStagePrefix)
	if err != nil {
		return nil, err
	}
	return &dshReadOnlyStage{temp: temp}, nil
}

// resolveDSHReadOnlyStageBase chooses a parent directory for the DSH read-only
// staging sibling so the created directory is never inside operationTempPath.
func resolveDSHReadOnlyStageBase(operationTempPath, tempBase, stateDirectory string) string {
	if cleanOpTemp, ok := cleanAbsoluteSandboxCandidate(operationTempPath); ok {
		if parent, parentOK := cleanAbsoluteSandboxCandidate(filepath.Dir(cleanOpTemp)); parentOK && parent != cleanOpTemp {
			return parent
		}
	}
	if cleanTempBase, ok := cleanAbsoluteSandboxCandidate(tempBase); ok {
		return cleanTempBase
	}
	if trimmedState := strings.TrimSpace(stateDirectory); trimmedState != "" {
		candidate := filepath.Join(trimmedState, "operation-tmp")
		if cleanCandidate, ok := cleanAbsoluteSandboxCandidate(candidate); ok {
			return cleanCandidate
		}
	}
	return ""
}

func (s *dshReadOnlyStage) Path() string {
	if s == nil || s.temp == nil {
		return ""
	}
	return s.temp.Path
}

func (s *dshReadOnlyStage) Retain() (func() error, error) {
	if s == nil || s.temp == nil {
		return func() error { return nil }, nil
	}
	return s.temp.Retain()
}

func (s *dshReadOnlyStage) Close() error {
	if s == nil || s.temp == nil {
		return nil
	}
	return s.temp.Close()
}

// hardenDSHReadOnlyStageFiles tightens the staged overlay patch and bridge
// module to owner read-only mode on Unix as defense in depth alongside OS
// sandbox ReadOnlyPaths sealing. On Windows, OS sandbox DACLs enforce
// read-only protection because setting FILE_ATTRIBUTE_READONLY interferes
// with post-run directory removal.
func hardenDSHReadOnlyStageFiles(paths ...string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	for _, raw := range paths {
		clean, ok := cleanAbsoluteSandboxCandidate(raw)
		if !ok {
			continue
		}
		if err := os.Chmod(clean, 0o400); err != nil {
			return err
		}
	}
	return nil
}

// sealDSHReadOnlyStagePaths adds the DSH staging directory and materialized
// overlay patch and bridge module to ReadOnlyPaths so OS sandboxes enforce
// read-only protection on the files and prevent creating or replacing entries
// inside the staging directory.
func sealDSHReadOnlyStagePaths(policy *sandbox.Policy, stage *dshReadOnlyStage, patchPath, bridgePath string) {
	if policy == nil {
		return
	}
	if stageDir := stage.Path(); stageDir != "" {
		policy.ReadOnlyPaths = appendUniqueSandboxPath(policy.ReadOnlyPaths, stageDir)
	}
	if patchPath != "" {
		policy.ReadOnlyPaths = appendUniqueSandboxPath(policy.ReadOnlyPaths, patchPath)
	}
	if bridgePath != "" {
		policy.ReadOnlyPaths = appendUniqueSandboxPath(policy.ReadOnlyPaths, bridgePath)
	}
}

// combineRetainProcessTemps returns a single RetainProcessTemp callback that
// retains both operationTemp and dshStage together and releases them
// idempotently when the native process tree exits.
func combineRetainProcessTemps(operationTemp *localworkspace.OperationTemp, dshStage *dshReadOnlyStage) func() (func() error, error) {
	switch {
	case operationTemp == nil && (dshStage == nil || dshStage.temp == nil):
		return nil
	case dshStage == nil || dshStage.temp == nil:
		return operationTemp.Retain
	case operationTemp == nil:
		return dshStage.Retain
	default:
		return func() (func() error, error) {
			releaseOpTemp, err := operationTemp.Retain()
			if err != nil {
				return nil, err
			}
			releaseStage, err := dshStage.Retain()
			if err != nil {
				_ = releaseOpTemp()
				return nil, err
			}
			var once sync.Once
			var releaseErr error
			return func() error {
				once.Do(func() {
					releaseErr = errors.Join(releaseOpTemp(), releaseStage())
				})
				return releaseErr
			}, nil
		}
	}
}

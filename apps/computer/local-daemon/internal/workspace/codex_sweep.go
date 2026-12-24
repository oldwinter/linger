package workspace

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

type codexSweepClaim struct {
	scopePath, scopeID, agentID string
	dir                         os.FileInfo
}

// CodexSweepScopePath returns the persistent home only while this exact
// one-shot projection is leased for the given Agent and ScopeID. Diagnostics
// belong to that scope, while the app-server must use the disposable home.
func CodexSweepScopePath(path, agentID, scopeID string) string {
	runtimeHomeMu.Lock()
	state := runtimeHomeStates[path]
	runtimeHomeMu.Unlock()
	if state == nil || state.sweep == nil || state.sweep.scopeID != scopeID || state.sweep.agentID != agentID {
		return ""
	}
	if info, err := os.Lstat(path); err != nil || !os.SameFile(state.sweep.dir, info) {
		return ""
	}
	return state.sweep.scopePath
}

// Keep the ScopeID claim and place the projection outside every writable
// resident home, including a resident of this same ScopeID. Publish it under
// the existing eviction prefix only after locking it. A crash thus leaves
// sensitive projections eligible for the normal abandoned-directory sweep.
func (h *RuntimeHome) prepareCodexSweep(identity RuntimeHomeIdentity, logger *slog.Logger) error {
	root := filepath.Dir(h.claimPath)
	if resolved, err := filepath.EvalSymlinks(root); err != nil || resolved != root {
		return errors.New("Codex sweep requires a canonical runtime home root")
	}
	staging, err := os.MkdirTemp(root, "codex-sweep-")
	if err != nil {
		return err
	}
	info, err := os.Lstat(staging)
	if err != nil || !info.IsDir() {
		_ = os.Remove(staging)
		return errors.New("Codex sweep requires a private directory")
	}
	lock, err := acquireVerifiedHomeLock(staging, runtimeHomeLockFile)
	if err != nil {
		_ = os.RemoveAll(staging)
		return err
	}
	path := filepath.Join(root, runtimeHomeEvictingPrefix+filepath.Base(staging)+"-"+randomRuntimeHomeSuffix())
	if err := os.Rename(staging, path); err != nil {
		privatefs.ReleaseLock(lock)
		_ = os.RemoveAll(staging)
		return err
	}
	claim := &codexSweepClaim{scopePath: h.claimPath, scopeID: identity.ScopeID, agentID: identity.AgentID, dir: info}
	runtimeHomeMu.Lock()
	runtimeHomeStates[path] = &runtimeHomeState{sweep: claim}
	runtimeHomeMu.Unlock()
	h.Path = path
	h.onClose = append(h.onClose, func() {
		runtimeHomeMu.Lock()
		delete(runtimeHomeStates, path)
		runtimeHomeMu.Unlock()
		defer privatefs.ReleaseLock(lock)
		if current, err := os.Lstat(path); err == nil && os.SameFile(info, current) {
			if err := removeWithMarkerLast(path, runtimeHomeLockFile); err != nil && logger != nil {
				logger.Warn("Codex sweep home cleanup failed", "error", err)
			}
		}
	})
	return nil
}

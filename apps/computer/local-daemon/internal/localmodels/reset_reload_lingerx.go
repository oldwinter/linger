package localmodels

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// ReloadAndWaitLoaded triggers an explicit load/reload action for modelID and
// waits on Library's commit-generation, active-job, and post-job refresh
// invariants (waitLoaded with requireSettled=true). Because Library.Act answers
// as soon as a supervised job emits its first progress line, requiring the
// supervised job to exit and a subsequent post-job Refresh to commit guarantees
// a stale pre-reload "loaded" snapshot is never accepted as completion of the
// newly triggered reload.
func (l *Library) ReloadAndWaitLoaded(ctx context.Context, modelID string, timeout time.Duration) error {
	if l == nil {
		return fmt.Errorf("local model library is unavailable to reload %s", modelID)
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil
	}
	if timeout <= 0 {
		timeout = l.ensureLoadTimeout
		if timeout <= 0 {
			timeout = 25 * time.Second
		}
	}

	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return errLibraryClosed
	}
	since := l.commits
	l.mu.Unlock()

	budget, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	actionWait := min(15*time.Second, timeout)
	refusal, answered := l.Act(budget, Action{
		Name:  ActionLoad,
		Model: id,
	}, l.now().Add(actionWait))
	if !answered {
		if err := ctx.Err(); err != nil {
			return err
		}
		return fmt.Errorf("reload %s did not receive confirmation from local model engine", id)
	}
	if refusal != nil {
		if l.ctx.Err() != nil {
			return errLibraryClosed
		}
		return fmt.Errorf("reload %s refused (%s): %s", id, refusal.Code, refusal.Detail)
	}
	return l.waitLoaded(ctx, budget, id, since, true)
}

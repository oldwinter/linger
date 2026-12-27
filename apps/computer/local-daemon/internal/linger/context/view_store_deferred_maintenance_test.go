package lingercontext

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestRunStartupMaintenanceConcurrentWithMaterializeHasNoENOENT(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "views.db")
	root := filepath.Join(dir, "views")
	store, err := OpenViewStoreDeferredMaintenance(dbPath, root, nil)
	if err != nil {
		t.Fatalf("OpenViewStoreDeferredMaintenance: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			if ctx.Err() != nil {
				return
			}
			store.RunStartupMaintenance(ctx)
		}
	}()

	for i := 0; i < 40; i++ {
		key := fmt.Sprintf("tenant-1/agent-1/ctx-race-%d", i)
		store.markEnsureInFlight(key, 1)
		staged, lease, _, matErr := store.materialize(ctx, View{
			TenantID:            "tenant-1",
			RunnerID:            "runner-1",
			AgentID:             "agent-1",
			ExecutionContextKey: key,
			ViewDigest:          "sha256:0000000000000000000000000000000000000000000000000000000000000001",
		}, ViewRecord{}, "")
		store.markEnsureInFlight(key, -1)
		if matErr != nil {
			cancel()
			wg.Wait()
			t.Fatalf("iteration %d: materialize raced with RunStartupMaintenance: %v", i, matErr)
		}
		privatefs.ReleaseLock(lease)
		_ = os.RemoveAll(staged)
	}

	cancel()
	wg.Wait()
}

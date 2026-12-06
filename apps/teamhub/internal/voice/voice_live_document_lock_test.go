package voice

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

func TestVoiceLiveDocumentLockSerializesSameDocumentAndRunsDistinctInParallel(t *testing.T) {
	t.Parallel()
	svc := &Service{}

	// Distinct document IDs must run concurrently without blocking each other
	// and without requiring a database pool.
	unlockA, err := svc.acquireVoiceLiveDocumentLock(t.Context(), "doc_a")
	if err != nil {
		t.Fatalf("acquire doc_a: %v", err)
	}
	unlockB, err := svc.acquireVoiceLiveDocumentLock(t.Context(), "doc_b")
	if err != nil {
		t.Fatalf("acquire doc_b while doc_a held: %v", err)
	}

	// A second caller on doc_a must wait and honor context cancellation.
	waitCtx, cancelWait := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancelWait()
	if _, err := svc.acquireVoiceLiveDocumentLock(waitCtx, "doc_a"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("canceled waiter err=%v want DeadlineExceeded", err)
	}

	// Releasing doc_a unblocks a waiting goroutine on doc_a.
	secondAcquired := make(chan struct{})
	secondDone := make(chan struct{})
	var active atomic.Int32
	active.Store(1)
	go func() {
		defer close(secondDone)
		unlockA2, err := svc.acquireVoiceLiveDocumentLock(t.Context(), "doc_a")
		if err != nil {
			t.Errorf("second acquire doc_a: %v", err)
			return
		}
		if cur := active.Add(1); cur != 1 {
			t.Errorf("concurrent holders on doc_a=%d want 1", cur)
		}
		close(secondAcquired)
		active.Add(-1)
		unlockA2()
	}()

	time.Sleep(15 * time.Millisecond)
	select {
	case <-secondAcquired:
		t.Fatal("second caller acquired doc_a before first released it")
	default:
	}

	active.Add(-1)
	unlockA()
	// Repeated unlock must be a safe no-op.
	unlockA()

	select {
	case <-secondAcquired:
	case <-time.After(5 * time.Second):
		t.Fatal("second caller did not acquire doc_a after release")
	}
	<-secondDone
	unlockB()

	// All lock entries must be evicted once no holders or waiters remain.
	svc.documentLocksMu.Lock()
	remaining := len(svc.documentLocks)
	svc.documentLocksMu.Unlock()
	if remaining != 0 {
		t.Fatalf("documentLocks leaked %d entries", remaining)
	}
}

func TestVoiceLiveDocumentLockHighContentionRaceFree(t *testing.T) {
	t.Parallel()
	svc := &Service{}
	var wg sync.WaitGroup
	var active atomic.Int32
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			unlock, err := svc.acquireVoiceLiveDocumentLock(t.Context(), "doc_shared")
			if err != nil {
				t.Errorf("acquire: %v", err)
				return
			}
			if cur := active.Add(1); cur != 1 {
				t.Errorf("concurrent holders=%d want 1", cur)
			}
			time.Sleep(time.Millisecond)
			active.Add(-1)
			unlock()
		}()
	}
	wg.Wait()
	svc.documentLocksMu.Lock()
	remaining := len(svc.documentLocks)
	svc.documentLocksMu.Unlock()
	if remaining != 0 {
		t.Fatalf("documentLocks leaked %d entries", remaining)
	}
}

func TestExecuteVoiceLiveToolOnDoesNotTouchDatabasePool(t *testing.T) {
	t.Parallel()
	// With a nil pool, executeVoiceLiveToolOn with a document_id would panic if
	// it tried to open a database transaction for advisory locking.
	svc := &Service{}
	output, err := svc.executeVoiceLiveToolOn(
		t.Context(),
		voicelive.Session{},
		teamhubinternal.VoiceLiveToolCall{Name: "nonexistent_tool", Arguments: `{"document_id":"doc_1"}`},
		"doc_1",
	)
	if err != nil {
		t.Fatalf("executeVoiceLiveToolOn err=%v", err)
	}
	var parsed map[string]string
	if err := json.Unmarshal([]byte(output), &parsed); err != nil || parsed["error"] != "unknown_tool" {
		t.Fatalf("unexpected output=%q err=%v", output, err)
	}
}

package daemon

import (
	"sync/atomic"
	"testing"
)

func TestActiveExecutingOperationCountExcludesWaitingForHuman(t *testing.T) {
	t.Parallel()

	d := &Daemon{
		activeOperations: make(map[string]*activeOperation),
	}

	var op1Waiting atomic.Bool
	op1Waiting.Store(true)

	// 1. Single operation waiting for human approval -> total active=1, executing=0.
	d.activeOperations["op-approval"] = &activeOperation{
		waitingForHuman: op1Waiting.Load,
	}
	if got := d.ActiveOperationCount(); got != 1 {
		t.Fatalf("ActiveOperationCount() = %d, want 1", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 0 when sole operation waits for human", got)
	}

	// 2. Concurrent 1 waiting + 1 executing -> total active=2, executing=1.
	d.activeOperations["op-running"] = &activeOperation{}
	if got := d.ActiveOperationCount(); got != 2 {
		t.Fatalf("ActiveOperationCount() = %d, want 2", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 1", got)
	}

	// 3. Executing operation completes while waiting operation remains -> executing=0.
	delete(d.activeOperations, "op-running")
	if got := d.ActiveOperationCount(); got != 1 {
		t.Fatalf("ActiveOperationCount() = %d, want 1", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 0 after executing finishes", got)
	}

	// 4. Waiting operation resumes execution after approval -> executing=1.
	op1Waiting.Store(false)
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 1 after human approves", got)
	}
}

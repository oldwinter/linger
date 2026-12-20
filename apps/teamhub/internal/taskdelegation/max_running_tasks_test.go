package taskdelegation

import (
	"sync"
	"testing"
)

func TestServiceMaxRunningTasks(t *testing.T) {
	if DefaultMaxRunningTasks != 30 {
		t.Fatalf("DefaultMaxRunningTasks = %d, want 30", DefaultMaxRunningTasks)
	}
	if MaxRunningTasks != DefaultMaxRunningTasks {
		t.Fatalf("MaxRunningTasks = %d, want %d", MaxRunningTasks, DefaultMaxRunningTasks)
	}

	var nilSvc *Service
	if got := nilSvc.MaxRunningTasks(); got != DefaultMaxRunningTasks {
		t.Fatalf("nil Service MaxRunningTasks = %d, want %d", got, DefaultMaxRunningTasks)
	}
	nilSvc.SetMaxRunningTasks(12)

	svc := New(nil, nil)
	if got := svc.MaxRunningTasks(); got != DefaultMaxRunningTasks {
		t.Fatalf("default Service MaxRunningTasks = %d, want %d", got, DefaultMaxRunningTasks)
	}

	svc.SetMaxRunningTasks(45)
	if got := svc.MaxRunningTasks(); got != 45 {
		t.Fatalf("configured MaxRunningTasks = %d, want 45", got)
	}

	svc.SetMaxRunningTasks(0)
	if got := svc.MaxRunningTasks(); got != DefaultMaxRunningTasks {
		t.Fatalf("zero reset MaxRunningTasks = %d, want %d", got, DefaultMaxRunningTasks)
	}

	svc.SetMaxRunningTasks(-7)
	if got := svc.MaxRunningTasks(); got != DefaultMaxRunningTasks {
		t.Fatalf("negative reset MaxRunningTasks = %d, want %d", got, DefaultMaxRunningTasks)
	}

	// Verify concurrent updates and reads remain race-free under -race.
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(limit int) {
			defer wg.Done()
			for range 50 {
				svc.SetMaxRunningTasks(limit)
				if got := svc.MaxRunningTasks(); got <= 0 {
					t.Errorf("concurrent MaxRunningTasks = %d, want > 0", got)
				}
			}
		}(10 + i)
	}
	wg.Wait()
}

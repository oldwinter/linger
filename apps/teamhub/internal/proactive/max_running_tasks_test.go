package proactive

import (
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
)

func TestServiceMaxRunningTasks(t *testing.T) {
	var nilSvc *Service
	if got := nilSvc.MaxRunningTasks(); got != taskdelegation.DefaultMaxRunningTasks {
		t.Fatalf("nil Service MaxRunningTasks = %d, want %d", got, taskdelegation.DefaultMaxRunningTasks)
	}
	nilSvc.SetMaxRunningTasks(15)

	svc := New(nil, nil, nil)
	if got := svc.MaxRunningTasks(); got != taskdelegation.DefaultMaxRunningTasks {
		t.Fatalf("default Service MaxRunningTasks = %d, want %d", got, taskdelegation.DefaultMaxRunningTasks)
	}

	svc.SetMaxRunningTasks(18)
	if got := svc.MaxRunningTasks(); got != 18 {
		t.Fatalf("configured MaxRunningTasks = %d, want 18", got)
	}

	clocked := svc.WithClock(func() time.Time { return time.Unix(0, 0).UTC() })
	if got := clocked.MaxRunningTasks(); got != 18 {
		t.Fatalf("WithClock MaxRunningTasks = %d, want 18", got)
	}

	svc.SetMaxRunningTasks(0)
	if got := svc.MaxRunningTasks(); got != taskdelegation.DefaultMaxRunningTasks {
		t.Fatalf("zero reset MaxRunningTasks = %d, want %d", got, taskdelegation.DefaultMaxRunningTasks)
	}
}

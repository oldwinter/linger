package voice

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
)

func TestServiceMaxRunningTasks(t *testing.T) {
	var nilSvc *Service
	if got := nilSvc.MaxRunningTasks(); got != taskdelegation.DefaultMaxRunningTasks {
		t.Fatalf("nil Service MaxRunningTasks = %d, want %d", got, taskdelegation.DefaultMaxRunningTasks)
	}

	defaultSvc := New(Deps{})
	defer defaultSvc.Close()
	if got := defaultSvc.MaxRunningTasks(); got != taskdelegation.DefaultMaxRunningTasks {
		t.Fatalf("default Service MaxRunningTasks = %d, want %d", got, taskdelegation.DefaultMaxRunningTasks)
	}

	customSvc := New(Deps{MaxRunningTasks: 22})
	defer customSvc.Close()
	if got := customSvc.MaxRunningTasks(); got != 22 {
		t.Fatalf("configured Service MaxRunningTasks = %d, want 22", got)
	}

	negativeSvc := New(Deps{MaxRunningTasks: -3})
	defer negativeSvc.Close()
	if got := negativeSvc.MaxRunningTasks(); got != taskdelegation.DefaultMaxRunningTasks {
		t.Fatalf("non-positive Service MaxRunningTasks = %d, want %d", got, taskdelegation.DefaultMaxRunningTasks)
	}
}

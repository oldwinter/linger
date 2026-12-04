package daemon

import (
	"context"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestWrapToolReviewerForReadOnlySweep(t *testing.T) {
	spec := provider.OperationSpec{
		Environment: map[string]string{
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
	}
	if !isReadOnlySweepOperation(spec) {
		t.Fatal("expected read_only_sweep operation to be detected")
	}

	wrapped := wrapToolReviewerForPolicyMode(spec, nil)
	if wrapped == nil {
		t.Fatal("expected non-nil reviewer wrapper")
	}
	if _, err := wrapped(nil); err == nil {
		t.Fatal("expected error when reviewer is nil in read_only_sweep mode")
	}

	reviewer := &permission.Reviewer{}
	release, err := wrapped(reviewer)
	if err != nil {
		t.Fatalf("unexpected error registering reviewer: %v", err)
	}
	defer release()

	if reviewer.PolicyMode() != permission.PolicyModeReadOnlySweep {
		t.Fatalf("reviewer policy mode = %q, want %q", reviewer.PolicyMode(), permission.PolicyModeReadOnlySweep)
	}
	if verdict := reviewer.Review(context.Background(), permission.Request{
		Action: permission.Action{Tool: "Write", Input: `{"file_path":"a.txt"}`},
	}); verdict.Decision != permission.Deny {
		t.Fatalf("expected Write tool to be denied, got %+v", verdict)
	}
	if verdict := reviewer.Review(context.Background(), permission.Request{
		Action: permission.Action{Tool: "Bash", Command: "git status"},
	}); verdict.Decision != permission.Allow {
		t.Fatalf("expected git status to be allowed, got %+v", verdict)
	}
}

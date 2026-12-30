package app

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

func TestPublicOpenWorkErrorDetailsRedactsHiddenChildren(t *testing.T) {
	t.Parallel()

	t.Run("hidden only single child", func(t *testing.T) {
		details := publicOpenWorkErrorDetails(&workitem.OpenWorkError{
			WorkItemID:               "wi_parent",
			HiddenBlockingChildCount: 1,
		})
		if len(details) != 1 || details[0].Field != "children" || details[0].Reason != "1 unresolved private child work item" {
			t.Fatalf("unexpected details for 1 hidden child: %+v", details)
		}
	})

	t.Run("hidden only multiple children", func(t *testing.T) {
		details := publicOpenWorkErrorDetails(&workitem.OpenWorkError{
			WorkItemID:               "wi_parent",
			HiddenBlockingChildCount: 3,
		})
		if len(details) != 1 || details[0].Field != "children" || details[0].Reason != "3 unresolved private child work items" {
			t.Fatalf("unexpected details for 3 hidden children: %+v", details)
		}
	})

	t.Run("mixed visible and hidden children", func(t *testing.T) {
		details := publicOpenWorkErrorDetails(&workitem.OpenWorkError{
			WorkItemID: "wi_parent",
			BlockingChildren: []workitem.BlockingChildItem{
				{ID: "wi_visible", Number: 42, Title: "Visible Child", State: "open"},
			},
			HiddenBlockingChildCount: 2,
		})
		if len(details) != 2 {
			t.Fatalf("len(details) = %d, want 2: %+v", len(details), details)
		}
		if !strings.Contains(details[0].Reason, "#42 Visible Child [open] (wi_visible)") {
			t.Fatalf("visible child detail mismatch: %+v", details[0])
		}
		if details[1].Reason != "2 unresolved private child work items" {
			t.Fatalf("hidden child detail mismatch: %+v", details[1])
		}
	})
}

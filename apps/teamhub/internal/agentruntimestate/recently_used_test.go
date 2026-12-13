package agentruntimestate

import (
	"context"
	"errors"
	"testing"
)

func TestListRecentlyUsedContextsNilGuardsAndConstants(t *testing.T) {
	t.Parallel()

	var nilSvc *Service
	if _, err := nilSvc.ListRecentlyUsedContexts(context.Background()); !errors.Is(err, ErrInvalid) {
		t.Fatalf("nil service ListRecentlyUsedContexts err = %v, want ErrInvalid", err)
	}
	if _, err := New(nil).ListRecentlyUsedContexts(context.Background()); !errors.Is(err, ErrInvalid) {
		t.Fatalf("nil pool ListRecentlyUsedContexts err = %v, want ErrInvalid", err)
	}
	if recentlyUsedWindowSeconds != 24*60*60 {
		t.Fatalf("recentlyUsedWindowSeconds = %d, want 86400", recentlyUsedWindowSeconds)
	}
	if recentlyUsedRowLimit != 200 {
		t.Fatalf("recentlyUsedRowLimit = %d, want 200", recentlyUsedRowLimit)
	}
}

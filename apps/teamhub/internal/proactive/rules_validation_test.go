package proactive

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestUpsertHumanRuleRejectsNULAndOverlongChangeNote(t *testing.T) {
	t.Parallel()

	svc := &Service{}
	owner := Owner{TenantID: "ten_1", ActorID: "act_1"}

	if _, err := svc.UpsertHumanRuleReplacing(context.Background(), owner, "", "Always summarize risks first", "bad\x00note"); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("expected ErrInvalidRule for NUL changeNote, got %v", err)
	}
	if _, err := svc.UpsertHumanRuleReplacing(context.Background(), owner, "", "Always summarize risks first", strings.Repeat("n", 4001)); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("expected ErrInvalidRule for 4001-rune changeNote, got %v", err)
	}
	if _, err := svc.UpsertHumanRuleReplacing(context.Background(), owner, "pr_\x00bad", "Always summarize risks first", "clean note"); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("expected ErrInvalidRule for NUL replaceRuleID, got %v", err)
	}
}

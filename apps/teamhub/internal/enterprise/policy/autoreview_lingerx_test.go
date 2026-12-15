package policy

import (
	"errors"
	"testing"
)

func TestAutoReviewEnterprisePolicyLockValidation(t *testing.T) {
	lock := NormalizeAutoReviewLock(AutoReviewLock{
		Locked:                   true,
		PolicyVersion:            "v4",
		AskFirstCategories:       []string{"automation.*"},
		DisableGraduatedAutonomy: true,
		RequireLocalModel:        true,
		MaxOutboundRPM:           10,
		MaxOutboundRPH:           60,
		MaxConsecutiveErrors:     3,
	})

	if !lock.IsCategoryLocked("automation.mutation") {
		t.Fatalf("expected automation.mutation to be locked")
	}
	if err := ValidateAutoReviewConfigUpdate(lock, false, true, true, 10, 60, 3); !errors.Is(err, ErrPolicyLocked) {
		t.Fatalf("expected ErrPolicyLocked when disabling autoreview, got %v", err)
	}
	if err := ValidateAutoReviewConfigUpdate(lock, true, false, true, 10, 60, 3); !errors.Is(err, ErrPolicyLocked) {
		t.Fatalf("expected ErrPolicyLocked when disabling local model, got %v", err)
	}
	if err := ValidateAutoReviewConfigUpdate(lock, true, true, true, 25, 60, 3); !errors.Is(err, ErrPolicyLocked) {
		t.Fatalf("expected ErrPolicyLocked when exceeding rpm ceiling, got %v", err)
	}
	if err := ValidateAutoReviewConfigUpdate(lock, true, true, true, 8, 50, 2); err != nil {
		t.Fatalf("expected tightening within ceiling to succeed, got %v", err)
	}
}

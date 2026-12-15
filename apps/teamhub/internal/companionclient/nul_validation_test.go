package companionclient

import (
	"context"
	"errors"
	"testing"
)

func TestCompanionServiceRejectsNULInputsBeforePersistence1409(t *testing.T) {
	t.Parallel()
	// Nil repo ensures validation rejects NUL bytes before any DB query or
	// pre-rollback snapshot creation can execute.
	svc := &Service{}
	ctx := context.Background()
	badName := "mac\x00evil"

	if _, err := svc.UpdateConfig(ctx, "tenant_1", "acct_1", UpdateConfigInput{DeviceName: &badName}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("UpdateConfig(nul device_name) err = %v, want ErrInvalidConfig", err)
	}
	if _, err := svc.ResolveConflict(ctx, "tenant_1", "acct_1", "c\x00evil", ResolutionKeepLocal, ""); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("ResolveConflict(nul conflictID) err = %v, want ErrInvalidConfig", err)
	}
	if _, err := svc.RollbackToSnapshot(ctx, "tenant_1", "acct_1", "s\x00evil"); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("RollbackToSnapshot(nul snapshotID) err = %v, want ErrInvalidConfig", err)
	}
}

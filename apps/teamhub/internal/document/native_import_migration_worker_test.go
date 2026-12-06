package document

import (
	"errors"
	"testing"
	"time"
)

func TestNativeImportRetryPolicyIsBounded(t *testing.T) {
	t.Parallel()
	if nativeImportRetryDelay(1) != time.Second || nativeImportRetryDelay(9) != 256*time.Second ||
		nativeImportRetryDelay(100) != 256*time.Second {
		t.Fatal("native import retry delay is not bounded")
	}
	for _, terminal := range []error{ErrInvalidInput, ErrAssetContentMismatch, ErrAssetQuarantined, ErrAssetQuotaExceeded, ErrRecoveryBudgetExceeded} {
		if !terminalNativeImportFailure(terminal) {
			t.Fatalf("%v should be terminal", terminal)
		}
	}
	for _, retryable := range []error{ErrRuntimeUnavailable, ErrRuntimeResultInvalid, ErrObjectStoreUnavailable, ErrAssetUnavailable, ErrAssetStorageCapacity} {
		if terminalNativeImportFailure(retryable) {
			t.Fatalf("%v should be retryable", retryable)
		}
	}
	if terminalNativeImportFailure(errors.New("unknown")) {
		t.Fatal("unknown errors should use the bounded retry path")
	}
}

func TestNativeImportInProcessClaimCoordinatesWithoutPool(t *testing.T) {
	t.Parallel()
	service := &Service{}

	releaseA, ok := service.tryClaimNativeImport("doc_a")
	if !ok {
		t.Fatal("first claim on doc_a should succeed")
	}
	if _, ok := service.tryClaimNativeImport("doc_a"); ok {
		t.Fatal("duplicate concurrent claim on doc_a should be rejected")
	}
	releaseB, ok := service.tryClaimNativeImport("doc_b")
	if !ok {
		t.Fatal("claim on distinct doc_b should succeed concurrently")
	}
	releaseA()
	// Repeated release must be idempotent and not drop another claim.
	releaseA()
	releaseA2, ok := service.tryClaimNativeImport("doc_a")
	if !ok {
		t.Fatal("re-claim on doc_a after release should succeed")
	}
	releaseA2()
	releaseB()

	service.nativeImportMu.Lock()
	remaining := len(service.nativeImportInFlight)
	service.nativeImportMu.Unlock()
	if remaining != 0 {
		t.Fatalf("nativeImportInFlight leaked %d entries", remaining)
	}
}

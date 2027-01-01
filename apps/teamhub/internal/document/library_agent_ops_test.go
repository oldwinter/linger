package document

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestLibraryAgentOpsValidationAndDeterministicStateVersions(t *testing.T) {
	t.Parallel()

	if op := LibraryTrashAgentIdempotencyOperation("tenant_1"); op != "agentLibraryTrash:tenant_1" {
		t.Fatalf("unexpected idempotency operation: %q", op)
	}

	vcErr := &VersionConflictError{CurrentStateVersion: "ltrashv1:abc"}
	if !errors.Is(vcErr, ErrVersionConflict) {
		t.Fatalf("VersionConflictError must unwrap to ErrVersionConflict")
	}
	var unwrapped *VersionConflictError
	if !errors.As(vcErr, &unwrapped) || unwrapped.CurrentStateVersion != "ltrashv1:abc" {
		t.Fatalf("errors.As failed to extract CurrentStateVersion: %+v", unwrapped)
	}

	sorted, err := NormalizeUniqueDocumentIDs([]string{"doc_b", "doc_a", "doc_c"})
	if err != nil {
		t.Fatalf("NormalizeUniqueDocumentIDs valid: %v", err)
	}
	if strings.Join(sorted, ",") != "doc_a,doc_b,doc_c" {
		t.Fatalf("expected sorted IDs, got %v", sorted)
	}

	if _, err := NormalizeUniqueDocumentIDs(nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty IDs: got %v want ErrInvalidInput", err)
	}
	if _, err := NormalizeUniqueDocumentIDs([]string{"doc_a", "doc_a"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("duplicate IDs: got %v want ErrInvalidInput", err)
	}
	if _, err := NormalizeUniqueDocumentIDs([]string{" bad_id"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid ID: got %v want ErrInvalidInput", err)
	}
	tooMany := make([]string, MaxBatchDocumentIDs+1)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("doc_%03d", i)
	}
	if _, err := NormalizeUniqueDocumentIDs(tooMany); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf(">200 IDs: got %v want ErrInvalidInput", err)
	}

	ts := time.Date(2026, 12, 30, 10, 0, 0, 123456000, time.UTC)
	vMove1 := computeLibraryTrashMoveStateVersion("acct_1", "tenant_1", []libraryTrashMoveDocRow{
		{ID: "doc_1", Status: "active", UpdatedAt: ts, Accessible: true},
		{ID: "doc_2", Accessible: false},
	})
	vMove2 := computeLibraryTrashMoveStateVersion("acct_1", "tenant_1", []libraryTrashMoveDocRow{
		{ID: "doc_1", Status: "active", UpdatedAt: ts, Accessible: true},
		{ID: "doc_2", Accessible: false},
	})
	vMoveDrifted := computeLibraryTrashMoveStateVersion("acct_1", "tenant_1", []libraryTrashMoveDocRow{
		{ID: "doc_1", Status: "trashed", UpdatedAt: ts.Add(time.Microsecond), Accessible: true},
		{ID: "doc_2", Accessible: false},
	})
	if !strings.HasPrefix(vMove1, "ltrashv1:") || vMove1 != vMove2 || vMove1 == vMoveDrifted {
		t.Fatalf("unexpected move state versions: v1=%q v2=%q drifted=%q", vMove1, vMove2, vMoveDrifted)
	}

	vRestore1 := computeLibraryTrashRestoreStateVersion("acct_1", "tenant_1", "doc_1", "trashed", ts)
	vRestore2 := computeLibraryTrashRestoreStateVersion("acct_1", "tenant_1", "doc_1", "active", ts.Add(time.Microsecond))
	if !strings.HasPrefix(vRestore1, "ltrashv1:") || vRestore1 == vRestore2 {
		t.Fatalf("unexpected restore state versions: v1=%q v2=%q", vRestore1, vRestore2)
	}

	eligDigest1 := ComputePurgeEligibleDigest([]string{"doc_1"})
	eligDigest2 := ComputePurgeEligibleDigest([]string{"doc_1", "doc_2"})
	if !strings.HasPrefix(eligDigest1, "eligv1:") || eligDigest1 == eligDigest2 {
		t.Fatalf("unexpected eligible digests: d1=%q d2=%q", eligDigest1, eligDigest2)
	}
	if !purgeEligibleDigestMatches([]string{"doc_1"}, eligDigest1) || purgeEligibleDigestMatches([]string{"doc_1", "doc_2"}, eligDigest1) {
		t.Fatalf("purgeEligibleDigestMatches mismatch")
	}

	vPurgeAll1 := computePurgeAllStateVersion("trash_abc", eligDigest1)
	vPurgeAllDrift := computePurgeAllStateVersion("trash_abc", eligDigest2)
	if !strings.HasPrefix(vPurgeAll1, "lpurgeallv1:") || vPurgeAll1 == vPurgeAllDrift {
		t.Fatalf("purge_all state version must bind eligible digest: v1=%q drift=%q", vPurgeAll1, vPurgeAllDrift)
	}

	vPurge1 := computeSelectivePurgeStateVersion([]trashSnapshotEntry{
		{ID: "doc_1", TrashedAt: ts},
		{ID: "doc_2", TrashedAt: ts.Add(time.Second)},
	}, eligDigest1)
	vPurgeRetrashed := computeSelectivePurgeStateVersion([]trashSnapshotEntry{
		{ID: "doc_1", TrashedAt: ts.Add(time.Microsecond)},
		{ID: "doc_2", TrashedAt: ts.Add(time.Second)},
	}, eligDigest1)
	vPurgeEligDrift := computeSelectivePurgeStateVersion([]trashSnapshotEntry{
		{ID: "doc_1", TrashedAt: ts},
		{ID: "doc_2", TrashedAt: ts.Add(time.Second)},
	}, eligDigest2)
	if !strings.HasPrefix(vPurge1, "lpurgev1:") || vPurge1 == vPurgeRetrashed || vPurge1 == vPurgeEligDrift {
		t.Fatalf("unexpected selective purge state versions: v1=%q retrash=%q eligDrift=%q", vPurge1, vPurgeRetrashed, vPurgeEligDrift)
	}
}

func TestDocumentLifecycleTenantIDInputValidation(t *testing.T) {
	t.Parallel()

	svc := &Service{}
	ctx := context.Background()

	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: "acct_1", DocumentID: "doc_1", TenantID: "bad tenant"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Trash invalid TenantID: got %v want ErrInvalidInput", err)
	}
	if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: "acct_1", DocumentID: "doc_1", TenantID: "tenant\x001"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Restore NUL TenantID: got %v want ErrInvalidInput", err)
	}
	if _, err := svc.BatchTrash(ctx, BatchTrashInput{AccountID: "acct_1", TenantID: "bad tenant", DocumentIDs: []string{"doc_1"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("BatchTrash invalid TenantID: got %v want ErrInvalidInput", err)
	}
	if _, err := svc.PlanMoveLibraryDocumentsToTrash(ctx, PlanMoveLibraryDocumentsToTrashInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentIDs: []string{"doc_1"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PlanMove nil pool: got %v want ErrInvalidInput", err)
	}
	if _, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, MoveAgentLibraryDocumentsToTrashInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentIDs: []string{"doc_1"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Move nil pool: got %v want ErrInvalidInput", err)
	}
	if _, err := svc.InspectLibraryTrashRestoreDocument(ctx, InspectLibraryTrashRestoreInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentID: "doc_1"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("InspectRestore nil pool: got %v want ErrInvalidInput", err)
	}
	if _, err := svc.RestoreAgentLibraryTrashDocument(ctx, RestoreAgentLibraryTrashInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentID: "doc_1"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RestoreAgent nil pool: got %v want ErrInvalidInput", err)
	}
	if _, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{AccountID: "acct_1", TenantID: "tenant_1", PurgeAll: true, DocumentIDs: []string{"doc_1"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PlanPurge conflicting modes: got %v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "acct_1", TenantID: "tenant_1", PurgeAll: true, ExpectedSnapshotToken: "trash_abc", ExpectedEligibleDigest: "bad digest"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash invalid ExpectedEligibleDigest: got %v want ErrInvalidInput", err)
	}
}

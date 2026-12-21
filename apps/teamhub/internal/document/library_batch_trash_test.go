package document

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestLibraryBatchTrashAndFolderInputValidation(t *testing.T) {
	svc := New(nil)
	ctx := context.Background()

	if _, err := svc.GetFolderSummary(ctx, FolderSummaryInput{AccountID: "", TenantID: "t1", PlacementID: "p1"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetFolderSummary empty account err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.GetFolderSummary(ctx, FolderSummaryInput{AccountID: "a1", TenantID: "t1", PlacementID: "p\x001"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetFolderSummary nul placement err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.GetFolderSummary(ctx, FolderSummaryInput{AccountID: "a1", TenantID: " t1", PlacementID: "p1"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetFolderSummary whitespace-padded tenant err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.GetSharedFolderSummary(ctx, SharedFolderSummaryInput{AccountID: "a1", TenantID: "", FolderID: "f1"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetSharedFolderSummary empty tenant err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.DeleteSharedFolderWithResult(ctx, DeleteSharedFolderInput{
		AccountID: "a1", TenantID: "t1", FolderID: "f1", Recursive: true, Mode: SharedFolderDeleteMode("bad_mode"),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteSharedFolderWithResult bad mode err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.BatchTrash(ctx, BatchTrashInput{AccountID: "a1", DocumentIDs: nil}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("BatchTrash empty ids err=%v want ErrInvalidInput", err)
	}
	tooMany := make([]string, MaxBatchDocumentIDs+1)
	for i := range tooMany {
		tooMany[i] = "doc_" + strings.Repeat("a", 4)
	}
	if _, err := svc.BatchTrash(ctx, BatchTrashInput{AccountID: "a1", DocumentIDs: tooMany}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("BatchTrash >200 ids err=%v want ErrInvalidInput", err)
	}
	for _, badID := range []string{
		"",
		" doc_1",
		"doc_1 ",
		" doc_1 ",
		"-leading_dash",
		"_leading_underscore",
		"doc/slash",
		"doc\x00evil",
		"d" + strings.Repeat("a", 64),
	} {
		if _, err := svc.BatchTrash(ctx, BatchTrashInput{AccountID: "a1", DocumentIDs: []string{badID}}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("BatchTrash bad id %q err=%v want ErrInvalidInput", badID, err)
		}
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1", DocumentIDs: []string{badID}, DocumentIDsPresent: true}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("PurgeTrash bad id %q err=%v want ErrInvalidInput", badID, err)
		}
	}
	if _, err := svc.ListTrash(ctx, ListTrashInput{AccountID: "a1", TenantID: "t1", Limit: 0}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListTrash limit=0 err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.ListTrash(ctx, ListTrashInput{AccountID: "a1", TenantID: "t1", Limit: 101}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListTrash limit=101 err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash neither ids nor purge_all err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1", PurgeAll: true}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash purge_all without snapshot token err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1", PurgeAll: true, ExpectedSnapshotToken: " trash_bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash purge_all invalid snapshot token err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1", PurgeAll: true, ExpectedSnapshotToken: "trash_abc", DocumentIDs: []string{"doc_1"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash both purge_all and ids err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1", PurgeAll: true, ExpectedSnapshotToken: "trash_abc", DocumentIDsPresent: true}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash purge_all with empty document_ids key present err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1", DocumentIDs: []string{"doc_1"}, ExpectedSnapshotToken: "trash_abc"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash selected ids with snapshot token err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: "a1", TenantID: "t1", DocumentIDs: tooMany}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash >200 ids err=%v want ErrInvalidInput", err)
	}
	now := time.Now().UTC()
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID: "a1", TenantID: "t1", TargetsPresent: true,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash empty targets err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID: "a1", TenantID: "t1", Targets: []PurgeTrashTarget{{DocumentID: "doc_1"}}, TargetsPresent: true,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash target missing trashed_at err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID: "a1", TenantID: "t1",
		Targets: []PurgeTrashTarget{
			{DocumentID: "doc_1", ExpectedTrashedAt: now},
			{DocumentID: "doc_1", ExpectedTrashedAt: now.Add(time.Second)},
		},
		TargetsPresent: true,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash conflicting duplicate target timestamps err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID: "a1", TenantID: "t1",
		Targets:            []PurgeTrashTarget{{DocumentID: "doc_1", ExpectedTrashedAt: now}},
		TargetsPresent:     true,
		DocumentIDs:        []string{"doc_1"},
		DocumentIDsPresent: true,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash targets combined with document_ids err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID: "a1", TenantID: "t1",
		Targets:               []PurgeTrashTarget{{DocumentID: "doc_1", ExpectedTrashedAt: now}},
		TargetsPresent:        true,
		PurgeAll:              true,
		ExpectedSnapshotToken: "trash_abc",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PurgeTrash targets combined with purge_all err=%v want ErrInvalidInput", err)
	}
}

func TestRestoreRetryExhaustionMapsToErrConflict(t *testing.T) {
	ctx := context.Background()
	attempts := 0
	rawErr := retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		attempts++
		return &pgconn.PgError{Code: "40001", Message: "could not serialize access due to concurrent update"}
	})
	if attempts != documentTransactionAttempts {
		t.Fatalf("attempts=%d want %d", attempts, documentTransactionAttempts)
	}
	if !errors.Is(normalizeDocumentTransactionError(rawErr), ErrConflict) {
		t.Fatalf("normalizeDocumentTransactionError(40001)=%v want ErrConflict", normalizeDocumentTransactionError(rawErr))
	}
	deadlockErr := &pgconn.PgError{Code: "40P01", Message: "deadlock detected"}
	if !errors.Is(normalizeDocumentTransactionError(deadlockErr), ErrConflict) {
		t.Fatalf("normalizeDocumentTransactionError(40P01)=%v want ErrConflict", normalizeDocumentTransactionError(deadlockErr))
	}
	otherErr := errors.New("unexpected db error")
	if !errors.Is(normalizeDocumentTransactionError(otherErr), otherErr) {
		t.Fatalf("non-retryable error altered: %v", normalizeDocumentTransactionError(otherErr))
	}
}

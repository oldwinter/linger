package document

import (
	"context"
	"errors"
	"testing"
)

func TestDocumentServiceRejectsNULInputs1409(t *testing.T) {
	t.Parallel()
	svc := &Service{}
	ctx := context.Background()
	parentNUL := "parent\x00evil"

	if _, err := svc.Get(ctx, "acct_1", "doc\x00evil"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Get(nul doc) err = %v, want ErrInvalidInput", err)
	}
	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: "acct_1", DocumentID: "doc\x00evil"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Trash(nul doc) err = %v, want ErrInvalidInput", err)
	}
	if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: "acct_1", DocumentID: "doc\x00evil"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Restore(nul doc) err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.Create(ctx, CreateDocumentInput{AccountID: "acct_1", TenantID: "tenant_1", ParentID: &parentNUL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Create(nul parent) err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: "acct_1", TenantID: "tenant_1", Name: "Valid Folder", ParentID: &parentNUL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("CreateFolder(nul parent) err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.UpdatePlacement(ctx, UpdatePlacementInput{AccountID: "acct_1", TenantID: "tenant_1", PlacementID: "pl\x00evil", Name: "Valid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdatePlacement(nul placement) err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.UpdatePlacement(ctx, UpdatePlacementInput{AccountID: "acct_1", TenantID: "tenant_1", PlacementID: "pl_1", ParentID: &parentNUL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdatePlacement(nul parent) err = %v, want ErrInvalidInput", err)
	}
	if err := svc.DeleteFolder(ctx, DeleteFolderInput{AccountID: "acct_1", TenantID: "tenant_1", PlacementID: "pl\x00evil"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteFolder(nul placement) err = %v, want ErrInvalidInput", err)
	}
}

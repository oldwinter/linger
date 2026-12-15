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

func TestSharedTreeServiceRejectsNULAndInvalidUTF8Inputs1611(t *testing.T) {
	t.Parallel()
	svc := &Service{}
	ctx := context.Background()

	emptyParent := ""
	nulParent := "folder\x00evil"
	badUTF8Parent := "folder\xffbad"

	for _, tc := range []struct {
		name string
		err  error
	}{
		{"GetSharedTree/nul account", func() error { _, err := svc.GetSharedTree(ctx, "acct\x00evil", "tenant_1"); return err }()},
		{"GetSharedTree/nul tenant", func() error { _, err := svc.GetSharedTree(ctx, "acct_1", "tenant\x00evil"); return err }()},
		{"CreateSharedFolder/nul parent", func() error {
			_, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", Name: "Shared", ParentID: &nulParent})
			return err
		}()},
		{"CreateSharedFolder/empty parent", func() error {
			_, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", Name: "Shared", ParentID: &emptyParent})
			return err
		}()},
		{"CreateSharedFolder/bad utf8 parent", func() error {
			_, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", Name: "Shared", ParentID: &badUTF8Parent})
			return err
		}()},
		{"CreateSharedFolder/nul tenant", func() error {
			_, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: "acct_1", TenantID: "tenant\x00evil", Name: "Shared"})
			return err
		}()},
		{"UpdateSharedFolder/nul parent", func() error {
			_, err := svc.UpdateSharedFolder(ctx, UpdateSharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", FolderID: "sf_1", ParentID: &nulParent})
			return err
		}()},
		{"UpdateSharedFolder/empty parent", func() error {
			_, err := svc.UpdateSharedFolder(ctx, UpdateSharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", FolderID: "sf_1", ParentID: &emptyParent})
			return err
		}()},
		{"UpdateSharedFolder/bad utf8 parent", func() error {
			_, err := svc.UpdateSharedFolder(ctx, UpdateSharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", FolderID: "sf_1", ParentID: &badUTF8Parent})
			return err
		}()},
		{"UpdateSharedFolder/nul folderId", func() error {
			_, err := svc.UpdateSharedFolder(ctx, UpdateSharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", FolderID: "sf\x00evil", Name: "Renamed"})
			return err
		}()},
		{"UpdateSharedFolder/nul tenant", func() error {
			_, err := svc.UpdateSharedFolder(ctx, UpdateSharedFolderInput{AccountID: "acct_1", TenantID: "tenant\x00evil", FolderID: "sf_1", Name: "Renamed"})
			return err
		}()},
		{"DeleteSharedFolder/nul folderId", func() error {
			return svc.DeleteSharedFolder(ctx, DeleteSharedFolderInput{AccountID: "acct_1", TenantID: "tenant_1", FolderID: "sf\x00evil"})
		}()},
		{"DeleteSharedFolder/nul tenant", func() error {
			return svc.DeleteSharedFolder(ctx, DeleteSharedFolderInput{AccountID: "acct_1", TenantID: "tenant\x00evil", FolderID: "sf_1"})
		}()},
		{"MoveSharedDocument/nul parent", func() error {
			_, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentID: "doc_1", ParentID: &nulParent})
			return err
		}()},
		{"MoveSharedDocument/empty parent", func() error {
			_, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentID: "doc_1", ParentID: &emptyParent})
			return err
		}()},
		{"MoveSharedDocument/bad utf8 parent", func() error {
			_, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentID: "doc_1", ParentID: &badUTF8Parent})
			return err
		}()},
		{"MoveSharedDocument/nul documentId", func() error {
			_, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: "acct_1", TenantID: "tenant_1", DocumentID: "doc\x00evil", MoveToRoot: true})
			return err
		}()},
		{"MoveSharedDocument/nul tenant", func() error {
			_, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: "acct_1", TenantID: "tenant\x00evil", DocumentID: "doc_1", MoveToRoot: true})
			return err
		}()},
	} {
		if !errors.Is(tc.err, ErrInvalidInput) {
			t.Fatalf("%s: err = %v, want ErrInvalidInput", tc.name, tc.err)
		}
	}
}

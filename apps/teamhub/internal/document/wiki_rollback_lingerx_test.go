package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

func TestWikiRollbackSourceInvocationRoundTrip(t *testing.T) {
	tag, err := FormatWikiRollbackSourceInvocationID(3)
	if err != nil {
		t.Fatalf("format valid version: %v", err)
	}
	if tag != "wiki_rollback_v3" {
		t.Fatalf("got %q, want wiki_rollback_v3", tag)
	}
	versionNumber, ok := ParseWikiRollbackSourceInvocationID(tag)
	if !ok || versionNumber != 3 {
		t.Fatalf("parse(%q) = (%d, %v), want (3, true)", tag, versionNumber, ok)
	}

	if _, err := FormatWikiRollbackSourceInvocationID(0); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("version 0 error = %v, want ErrInvalidInput", err)
	}
	for _, invalid := range []string{"", "wiki_rollback_v0", "wiki_rollback_v-1", "wiki_rollback_v2_extra", "manual_edit"} {
		if n, ok := ParseWikiRollbackSourceInvocationID(invalid); ok || n != 0 {
			t.Fatalf("parse(%q) = (%d, %v), want (0, false)", invalid, n, ok)
		}
	}
}

func TestValidateRollbackWikiInput(t *testing.T) {
	valid := RollbackWikiDocumentVersionInput{
		AccountID:                "acct_1",
		TenantID:                 "tenant_1",
		DocumentID:               "doc_1",
		TargetVersionID:          "ver_1",
		ExpectedCurrentVersionID: "ver_3",
		IdempotencyKey:           "rollback-key-0001",
	}
	if err := validateRollbackWikiInput(valid); err != nil {
		t.Fatalf("valid input rejected: %v", err)
	}

	cases := []struct {
		name   string
		mutate func(*RollbackWikiDocumentVersionInput)
	}{
		{name: "blank account", mutate: func(in *RollbackWikiDocumentVersionInput) { in.AccountID = "  " }},
		{name: "blank tenant", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TenantID = "" }},
		{name: "blank document", mutate: func(in *RollbackWikiDocumentVersionInput) { in.DocumentID = "" }},
		{name: "blank target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "" }},
		{name: "blank expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "" }},
		{name: "short idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "short" }},
		{name: "overlong idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = string(bytes.Repeat([]byte("a"), 129)) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := valid
			tc.mutate(&in)
			if err := validateRollbackWikiInput(in); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("got %v, want ErrInvalidInput", err)
			}
		})
	}
}

func TestRollbackWikiDocumentVersionGuardsNilServiceAndObjectStore(t *testing.T) {
	valid := RollbackWikiDocumentVersionInput{
		AccountID:                "acct_1",
		TenantID:                 "tenant_1",
		DocumentID:               "doc_1",
		TargetVersionID:          "ver_1",
		ExpectedCurrentVersionID: "ver_3",
		IdempotencyKey:           "rollback-key-0002",
	}
	var nilSvc *Service
	if _, err := nilSvc.RollbackWikiDocumentVersion(context.Background(), valid); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil service err = %v, want ErrInvalidInput", err)
	}
	noPool := &Service{}
	if _, err := noPool.RollbackWikiDocumentVersion(context.Background(), valid); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil pool err = %v, want ErrInvalidInput", err)
	}
}

func TestWikiRollbackRequestHashDistinguishesFields(t *testing.T) {
	base := RollbackWikiDocumentVersionInput{
		AccountID:                "acct_1",
		TenantID:                 "tenant_1",
		DocumentID:               "doc_1",
		TargetVersionID:          "ver_1",
		ExpectedCurrentVersionID: "ver_3",
		IdempotencyKey:           "rollback-key-0003",
	}
	baseHash := wikiRollbackRequestHash(base)
	if wikiRollbackRequestHash(base) != baseHash {
		t.Fatalf("request hash is not deterministic")
	}

	variants := []struct {
		name   string
		mutate func(*RollbackWikiDocumentVersionInput)
	}{
		{name: "tenant", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TenantID = "tenant_2" }},
		{name: "document", mutate: func(in *RollbackWikiDocumentVersionInput) { in.DocumentID = "doc_2" }},
		{name: "target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_2" }},
		{name: "expected current version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_4" }},
	}
	for _, tc := range variants {
		t.Run(tc.name, func(t *testing.T) {
			other := base
			tc.mutate(&other)
			if wikiRollbackRequestHash(other) == baseHash {
				t.Fatalf("changing %s produced identical request hash", tc.name)
			}
		})
	}
}

func TestWikiVersionConflictErrorUnwrapsToErrVersionConflict(t *testing.T) {
	err := &WikiVersionConflictError{
		CurrentVersionID:     "ver_9",
		CurrentVersionNumber: 9,
	}
	if !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("expected WikiVersionConflictError to unwrap to ErrVersionConflict")
	}
	if err.Error() == "" {
		t.Fatalf("expected non-empty error message")
	}
}

func TestVerifyWikiRollbackObject(t *testing.T) {
	store, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatalf("new local store: %v", err)
	}
	payload := []byte("# Personal Wiki\n\nRestored content.\n")
	obj, err := store.Put(context.Background(), bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("put object: %v", err)
	}
	digest := sha256.Sum256(payload)
	row := wikiVersionRow{
		ObjectKey: obj.Key,
		Version: Version{
			ID:        "ver_1",
			SHA256:    hex.EncodeToString(digest[:]),
			SizeBytes: obj.Size,
		},
	}

	if err := verifyWikiRollbackObject(context.Background(), store, row); err != nil {
		t.Fatalf("expected valid object verification, got %v", err)
	}

	if err := verifyWikiRollbackObject(context.Background(), nil, row); !errors.Is(err, ErrObjectStoreUnavailable) {
		t.Fatalf("nil store err = %v, want ErrObjectStoreUnavailable", err)
	}

	tampered := row
	tampered.Version.SizeBytes = obj.Size + 1
	if err := verifyWikiRollbackObject(context.Background(), store, tampered); !errors.Is(err, ErrObjectStoreUnavailable) {
		t.Fatalf("size mismatch err = %v, want ErrObjectStoreUnavailable", err)
	}

	if err := store.Delete(context.Background(), obj.Key); err != nil {
		t.Fatalf("delete object: %v", err)
	}
	if err := verifyWikiRollbackObject(context.Background(), store, row); !errors.Is(err, ErrNotFound) {
		t.Fatalf("pruned/missing object err = %v, want ErrNotFound", err)
	}
}

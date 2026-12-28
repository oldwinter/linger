package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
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
	validKeys := []struct {
		name string
		key  string
	}{
		{name: "standard key", key: "rollback-key-0001"},
		{name: "min length 8", key: "a1234567"},
		{name: "max length 128", key: "a" + strings.Repeat("b", 127)},
		{name: "canonical punctuation", key: "A0_b.c:d-e9"},
		{name: "web uuid key", key: "wiki-rb-550e8400-e29b-41d4-a716-446655440000"},
	}
	for _, tc := range validKeys {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			in := valid
			in.IdempotencyKey = tc.key
			if err := validateRollbackWikiInput(in); err != nil {
				t.Fatalf("valid key %q rejected: %v", tc.key, err)
			}
		})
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
		{name: "short idempotency key 5", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "short" }},
		{name: "short idempotency key 7", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "1234567" }},
		{name: "overlong idempotency key 129", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = strings.Repeat("a", 129) }},
		{name: "whitespace only idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "        " }},
		{name: "leading space idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = " rollback-key-0001" }},
		{name: "trailing space idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback-key-0001 " }},
		{name: "interior space idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback key-0001" }},
		{name: "tab idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\tkey-0001" }},
		{name: "lf idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\nkey-0001" }},
		{name: "crlf idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\r\nkey-0001" }},
		{name: "nul idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\x00key-0001" }},
		{name: "c0 soh idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\x01key-0001" }},
		{name: "c0 us idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\x1fkey-0001" }},
		{name: "del idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\x7fkey-0001" }},
		{name: "unicode c1 nel idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\u0085key-0001" }},
		{name: "unicode c1 apc idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\u009fkey-0001" }},
		{name: "unicode zero-width idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\u200bkey-0001" }},
		{name: "invalid utf8 idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback\xffkey-0001" }},
		{name: "non-alnum leading idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "-rollback-key-0001" }},
		{name: "pipe delimiter idempotency key", mutate: func(in *RollbackWikiDocumentVersionInput) { in.IdempotencyKey = "rollback|key-0001" }},
		{name: "nul in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_1\x00ver_2" }},
		{name: "c0 in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_1\x01" }},
		{name: "tab in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_1\t" }},
		{name: "newline in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_1\n" }},
		{name: "del in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_1\x7f" }},
		{name: "unicode control in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_1\u0085" }},
		{name: "leading space in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = " ver_1" }},
		{name: "trailing space in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_1 " }},
		{name: "invalid utf8 in target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_\xff" }},
		{name: "nul in expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_2\x00ver_3" }},
		{name: "c0 in expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_3\x1f" }},
		{name: "newline in expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_3\r\n" }},
		{name: "del in expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_3\x7f" }},
		{name: "unicode control in expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_3\u009f" }},
		{name: "unicode non-printable in expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_3\u200b" }},
		{name: "whitespace in expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver 3" }},
		{name: "nul in account id", mutate: func(in *RollbackWikiDocumentVersionInput) { in.AccountID = "acct_1\x00" }},
		{name: "newline in tenant id", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TenantID = "tenant_1\n" }},
		{name: "del in document id", mutate: func(in *RollbackWikiDocumentVersionInput) { in.DocumentID = "doc_1\x7f" }},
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
	whitespaceKey := valid
	whitespaceKey.IdempotencyKey = "        "
	if _, err := noPool.RollbackWikiDocumentVersion(context.Background(), whitespaceKey); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("whitespace idempotency key err = %v, want ErrInvalidInput", err)
	}
	nulTarget := valid
	nulTarget.TargetVersionID = "ver_1\x00ver_2"
	if _, err := noPool.RollbackWikiDocumentVersion(context.Background(), nulTarget); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nul target version err = %v, want ErrInvalidInput", err)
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
	if baseHash == ([sha256.Size]byte{}) {
		t.Fatalf("request hash is unexpectedly zero")
	}
	if wikiRollbackRequestHash(base) != baseHash {
		t.Fatalf("request hash is not deterministic")
	}
	samePayload := base
	samePayload.IdempotencyKey = "rollback-key-9999"
	if wikiRollbackRequestHash(samePayload) != baseHash {
		t.Fatalf("identical rollback payload with different idempotency key changed request hash")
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

func TestWikiRollbackRequestHashPreventsDelimiterCollisions(t *testing.T) {
	base := RollbackWikiDocumentVersionInput{
		AccountID:                "acct_1",
		TenantID:                 "tenant_1",
		DocumentID:               "doc_1",
		TargetVersionID:          "ver_1",
		ExpectedCurrentVersionID: "ver_3",
		IdempotencyKey:           "rollback-key-0003",
	}

	collisionPairs := []struct {
		name string
		a    func(*RollbackWikiDocumentVersionInput)
		b    func(*RollbackWikiDocumentVersionInput)
	}{
		{
			name: "nul split between target and expected versions",
			a: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = "ver_1\x00ver_2"
				in.ExpectedCurrentVersionID = "ver_3"
			},
			b: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = "ver_1"
				in.ExpectedCurrentVersionID = "ver_2\x00ver_3"
			},
		},
		{
			name: "nul split between tenant and document",
			a: func(in *RollbackWikiDocumentVersionInput) {
				in.TenantID = "tenant_1\x00doc_1"
				in.DocumentID = "doc_2"
			},
			b: func(in *RollbackWikiDocumentVersionInput) {
				in.TenantID = "tenant_1"
				in.DocumentID = "doc_1\x00doc_2"
			},
		},
		{
			name: "nul split between document and target version",
			a: func(in *RollbackWikiDocumentVersionInput) {
				in.DocumentID = "doc_1\x00ver_1"
				in.TargetVersionID = "ver_2"
			},
			b: func(in *RollbackWikiDocumentVersionInput) {
				in.DocumentID = "doc_1"
				in.TargetVersionID = "ver_1\x00ver_2"
			},
		},
		{
			name: "adjacent concatenation boundary shift",
			a: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = "ver_1"
				in.ExpectedCurrentVersionID = "2ver_3"
			},
			b: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = "ver_12"
				in.ExpectedCurrentVersionID = "ver_3"
			},
		},
		{
			name: "empty field boundary swap",
			a: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = ""
				in.ExpectedCurrentVersionID = "ver_1"
			},
			b: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = "ver_1"
				in.ExpectedCurrentVersionID = ""
			},
		},
		{
			name: "distinct invalid utf8 byte sequences",
			a: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = "ver_\xff"
			},
			b: func(in *RollbackWikiDocumentVersionInput) {
				in.TargetVersionID = "ver_\xfe"
			},
		},
	}

	for _, tc := range collisionPairs {
		t.Run(tc.name, func(t *testing.T) {
			left := base
			right := base
			tc.a(&left)
			tc.b(&right)
			leftHash := wikiRollbackRequestHash(left)
			if wikiRollbackRequestHash(left) != leftHash {
				t.Fatalf("left hash is not deterministic")
			}
			rightHash := wikiRollbackRequestHash(right)
			if leftHash == rightHash {
				t.Fatalf("distinct inputs collided on identical request hash %x", leftHash)
			}
		})
	}
}

func TestWikiRollbackRequestHashMatchesDualRead(t *testing.T) {
	base := RollbackWikiDocumentVersionInput{
		AccountID:                "acct_1",
		TenantID:                 "tenant_1",
		DocumentID:               "doc_1",
		TargetVersionID:          "ver_1",
		ExpectedCurrentVersionID: "ver_3",
		IdempotencyKey:           "rollback-key-0004",
	}
	canonicalHash := wikiRollbackRequestHash(base)
	legacyHash := legacyWikiRollbackRequestHash(base)
	wantLegacy := sha256.Sum256([]byte("tenant_1\x00doc_1\x00ver_1\x00ver_3"))
	if legacyHash != wantLegacy {
		t.Fatalf("legacy hash = %x, want %x", legacyHash, wantLegacy)
	}
	if canonicalHash == legacyHash {
		t.Fatalf("canonical length-prefixed hash unexpectedly matched legacy NUL-joined hash")
	}

	if !wikiRollbackRequestHashMatches(canonicalHash[:], base, canonicalHash) {
		t.Fatalf("canonical stored hash should match identical input")
	}
	if !wikiRollbackRequestHashMatches(legacyHash[:], base, canonicalHash) {
		t.Fatalf("legacy stored hash should match identical validated input")
	}

	mutations := []struct {
		name   string
		mutate func(*RollbackWikiDocumentVersionInput)
	}{
		{name: "different tenant", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TenantID = "tenant_2" }},
		{name: "different document", mutate: func(in *RollbackWikiDocumentVersionInput) { in.DocumentID = "doc_2" }},
		{name: "different target version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.TargetVersionID = "ver_2" }},
		{name: "different expected version", mutate: func(in *RollbackWikiDocumentVersionInput) { in.ExpectedCurrentVersionID = "ver_4" }},
	}
	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			mutated := base
			tc.mutate(&mutated)
			mutatedCanonical := wikiRollbackRequestHash(mutated)
			if wikiRollbackRequestHashMatches(canonicalHash[:], mutated, mutatedCanonical) {
				t.Fatalf("canonical stored hash matched mutated input (%s)", tc.name)
			}
			if wikiRollbackRequestHashMatches(legacyHash[:], mutated, mutatedCanonical) {
				t.Fatalf("legacy stored hash matched mutated input (%s)", tc.name)
			}
		})
	}

	t.Run("legacy fallback refuses unvalidated NUL-bearing collision inputs", func(t *testing.T) {
		left := base
		left.TargetVersionID = "ver_1\x00ver_2"
		left.ExpectedCurrentVersionID = "ver_3"
		right := base
		right.TargetVersionID = "ver_1"
		right.ExpectedCurrentVersionID = "ver_2\x00ver_3"

		storedLegacyCollision := legacyWikiRollbackRequestHash(left)
		if wikiRollbackRequestHashMatches(storedLegacyCollision[:], right, wikiRollbackRequestHash(right)) {
			t.Fatalf("legacy fallback matched unvalidated NUL-bearing colliding input")
		}
		if wikiRollbackRequestHashMatches(storedLegacyCollision[:], left, wikiRollbackRequestHash(left)) {
			t.Fatalf("legacy fallback matched unvalidated NUL-bearing input")
		}
	})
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

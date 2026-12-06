package secretbox

import (
	"bytes"
	"encoding/base64"
	"errors"
	"testing"
)

func TestSealOpenRoundTrip(t *testing.T) {
	box, err := New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := box.Seal([]byte("secret"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(sealed, []byte("secret")) {
		t.Fatal("sealed value contains the plaintext")
	}
	opened, err := box.Open(sealed)
	if err != nil || string(opened) != "secret" {
		t.Fatalf("Open() = %q, %v", opened, err)
	}
	sealed[len(sealed)-1] ^= 1
	if _, err := box.Open(sealed); err == nil {
		t.Fatal("Open() accepted a modified value")
	}
}

func TestNewRejectsWrongKeySize(t *testing.T) {
	for _, key := range []string{"", "not base64", base64.StdEncoding.EncodeToString([]byte("short"))} {
		if _, err := New(key); err == nil {
			t.Fatalf("New(%q) accepted an invalid key", key)
		}
	}
}

func TestBuildAADValidationAndCanonicalFormat(t *testing.T) {
	aad, err := BuildAAD("webhooks", "tenant_a", "wh_01", "signing_secret")
	if err != nil {
		t.Fatalf("BuildAAD failed: %v", err)
	}
	if string(aad) != "v1:webhooks:tenant_a:wh_01:signing_secret" {
		t.Fatalf("BuildAAD = %q", aad)
	}
	for _, parts := range [][4]string{
		{"", "tenant_a", "wh_01", "signing_secret"},
		{"webhooks", "", "wh_01", "signing_secret"},
		{"webhooks", "tenant_a", "", "signing_secret"},
		{"webhooks", "tenant_a", "wh_01", ""},
		{"web:hooks", "tenant_a", "wh_01", "signing_secret"},
		{"webhooks", "tenant:a", "wh_01", "signing_secret"},
		{"webhooks", "tenant_a", "wh:01", "signing_secret"},
		{"webhooks", "tenant_a", "wh_01", "signing:secret"},
		{"webhooks\n", "tenant_a", "wh_01", "signing_secret"},
		{"webhooks", " tenant_a", "wh_01", "signing_secret"},
		{"webhooks", "tenant_a", "wh\x0001", "signing_secret"},
	} {
		if _, err := BuildAAD(parts[0], parts[1], parts[2], parts[3]); !errors.Is(err, ErrInvalidAADComponent) {
			t.Errorf("BuildAAD(%q) err = %v, want ErrInvalidAADComponent", parts, err)
		}
	}
}

func TestSealWithAADRejectsTamperedFieldsAndDowngrade(t *testing.T) {
	box, err := New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	aad, err := BuildAAD("webhooks", "tenant_alpha", "wh_1234", "signing_secret")
	if err != nil {
		t.Fatal(err)
	}

	sealed, err := box.SealWithAAD([]byte("top-secret-token"), aad)
	if err != nil {
		t.Fatalf("SealWithAAD failed: %v", err)
	}
	if !IsVersioned(sealed) {
		t.Fatal("SealWithAAD output must be flagged by IsVersioned")
	}
	if bytes.Contains(sealed, []byte("top-secret-token")) {
		t.Fatal("SealWithAAD output contains plaintext")
	}

	// Exact AAD decrypts cleanly through both OpenWithAAD and OpenWithAADOrLegacy.
	opened, err := box.OpenWithAAD(sealed, aad)
	if err != nil || string(opened) != "top-secret-token" {
		t.Fatalf("OpenWithAAD() = (%q, %v)", opened, err)
	}
	opened2, legacy, err := box.OpenWithAADOrLegacy(sealed, aad)
	if err != nil || legacy || string(opened2) != "top-secret-token" {
		t.Fatalf("OpenWithAADOrLegacy() = (%q, legacy=%v, %v)", opened2, legacy, err)
	}

	// Tampering any single AAD field (table, tenant_id, entity_id, field) MUST fail decryption.
	tamperedCases := []struct {
		name                             string
		table, tenantID, entityID, field string
	}{
		{"wrong table", "external_channels", "tenant_alpha", "wh_1234", "signing_secret"},
		{"wrong tenant_id", "webhooks", "tenant_beta", "wh_1234", "signing_secret"},
		{"wrong entity_id", "webhooks", "tenant_alpha", "wh_9999", "signing_secret"},
		{"wrong field", "webhooks", "tenant_alpha", "wh_1234", "api_key"},
	}
	for _, tc := range tamperedCases {
		wrongAAD, err := BuildAAD(tc.table, tc.tenantID, tc.entityID, tc.field)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := box.OpenWithAAD(sealed, wrongAAD); err == nil {
			t.Errorf("OpenWithAAD accepted %s", tc.name)
		}
		if _, _, err := box.OpenWithAADOrLegacy(sealed, wrongAAD); err == nil {
			t.Errorf("OpenWithAADOrLegacy accepted %s", tc.name)
		}
	}

	// Stripping the v1 header to force legacy path MUST fail authentication.
	stripped := append([]byte(nil), sealed[len(sealedV1Header):]...)
	if _, err := box.Open(stripped); err == nil {
		t.Fatal("legacy Open accepted v1 ciphertext with stripped version header")
	}
	if _, _, err := box.OpenWithAADOrLegacy(stripped, aad); err == nil {
		t.Fatal("OpenWithAADOrLegacy accepted v1 ciphertext with stripped version header")
	}

	// Empty AAD is rejected on every AAD-aware API.
	if _, err := box.SealWithAAD([]byte("x"), nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("SealWithAAD(empty AAD) err = %v, want ErrEmptyAAD", err)
	}
	if _, err := box.OpenWithAAD(sealed, nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("OpenWithAAD(empty AAD) err = %v, want ErrEmptyAAD", err)
	}
	if _, _, err := box.OpenWithAADOrLegacy(sealed, nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("OpenWithAADOrLegacy(empty AAD) err = %v, want ErrEmptyAAD", err)
	}

	// Modifying ciphertext bytes fails authentication.
	mutated := append([]byte(nil), sealed...)
	mutated[len(mutated)-1] ^= 0xff
	if _, err := box.OpenWithAAD(mutated, aad); err == nil {
		t.Fatal("OpenWithAAD accepted mutated ciphertext")
	}
}

func TestOpenWithAADOrLegacyDualReadAndUpgradeMigration(t *testing.T) {
	box, err := New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{11}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	aad, err := BuildAAD("direct_google", "tenant_1", "acct_1", "client_secret")
	if err != nil {
		t.Fatal(err)
	}

	// Legacy unversioned ciphertext created by Seal().
	legacySealed, err := box.Seal([]byte("legacy-oauth-secret"))
	if err != nil {
		t.Fatal(err)
	}
	if IsVersioned(legacySealed) {
		t.Fatal("unexpected version header collision on legacy ciphertext")
	}
	// Strict OpenWithAAD rejects legacy ciphertext.
	if _, err := box.OpenWithAAD(legacySealed, aad); !errors.Is(err, ErrUnsupportedVersion) {
		t.Fatalf("OpenWithAAD(legacy) err = %v, want ErrUnsupportedVersion", err)
	}
	// Transitional OpenWithAADOrLegacy reads legacy ciphertext and flags legacy=true.
	pt, isLegacy, err := box.OpenWithAADOrLegacy(legacySealed, aad)
	if err != nil || !isLegacy || string(pt) != "legacy-oauth-secret" {
		t.Fatalf("OpenWithAADOrLegacy(legacy) = (%q, legacy=%v, %v)", pt, isLegacy, err)
	}

	// Re-encrypt and upgrade to v1 AAD-bound format.
	upgraded, err := box.SealWithAAD(pt, aad)
	if err != nil {
		t.Fatal(err)
	}
	pt2, isLegacy2, err := box.OpenWithAADOrLegacy(upgraded, aad)
	if err != nil || isLegacy2 || string(pt2) != "legacy-oauth-secret" {
		t.Fatalf("OpenWithAADOrLegacy(upgraded) = (%q, legacy=%v, %v)", pt2, isLegacy2, err)
	}
	otherTenantAAD, _ := BuildAAD("direct_google", "tenant_2", "acct_1", "client_secret")
	if _, _, err := box.OpenWithAADOrLegacy(upgraded, otherTenantAAD); err == nil {
		t.Fatal("upgraded ciphertext decrypted under different tenant AAD")
	}
}

package config

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

// Covers commit: d696855a7
// Bug class:
// - relay-ed25519-identity-key-parsing-and-permissions

func TestProperty_Ed25519IdentityKeyParsingAndTLSEnabled_d696855a7(t *testing.T) {
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa key: %v", err)
	}
	ecPKCS8, err := x509.MarshalPKCS8PrivateKey(ecKey)
	if err != nil {
		t.Fatalf("marshal ecdsa pkcs8: %v", err)
	}
	nonEdPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: ecPKCS8})

	rapid.Check(t, func(t *rapid.T) {
		seed := rapid.SliceOfN(rapid.Byte(), ed25519.SeedSize, ed25519.SeedSize).Draw(t, "seed")
		expected := ed25519.NewKeyFromSeed(seed)

		pkcs8DER, err := x509.MarshalPKCS8PrivateKey(expected)
		if err != nil {
			t.Fatalf("marshal ed25519 pkcs8: %v", err)
		}
		pemEncoded := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8DER})

		wsLead := strings.Repeat(" ", rapid.IntRange(0, 3).Draw(t, "wsLead"))
		wsTrail := strings.Repeat("\n", rapid.IntRange(0, 2).Draw(t, "wsTrail"))

		formats := [][]byte{
			pemEncoded,
			[]byte(base64.RawURLEncoding.EncodeToString(seed)),
			[]byte(base64.RawURLEncoding.EncodeToString(expected)),
			[]byte(base64.StdEncoding.EncodeToString(seed)),
			[]byte(base64.StdEncoding.EncodeToString(expected)),
			[]byte(hex.EncodeToString(seed)),
			[]byte(hex.EncodeToString(expected)),
		}
		for i, encoded := range formats {
			raw := append([]byte(wsLead), encoded...)
			raw = append(raw, wsTrail...)
			got, parseErr := parseEd25519PrivateKey(raw)
			if parseErr != nil {
				t.Fatalf("format %d failed to parse valid Ed25519 key: %v", i, parseErr)
			}
			if !bytes.Equal(got, expected) {
				t.Fatalf("format %d parsed key mismatch", i)
			}
		}

		// Empty/whitespace, non-Ed25519 PKCS#8, wrong byte lengths, and corrupted encodings must fail.
		if _, err := parseEd25519PrivateKey([]byte(wsLead + wsTrail)); err == nil {
			t.Fatalf("expected error on empty/whitespace input")
		}
		if _, err := parseEd25519PrivateKey(nonEdPEM); err == nil {
			t.Fatalf("expected error on non-Ed25519 PKCS#8 PEM")
		}
		badLen := rapid.IntRange(1, 80).Filter(func(n int) bool {
			return n != ed25519.SeedSize && n != ed25519.PrivateKeySize
		}).Draw(t, "badLen")
		badBytes := rapid.SliceOfN(rapid.Byte(), badLen, badLen).Draw(t, "badBytes")
		if _, err := parseEd25519PrivateKey([]byte(hex.EncodeToString(badBytes))); err == nil {
			t.Fatalf("expected error for wrong-length hex key (%d bytes)", badLen)
		}

		// Explicitly verify 86-char all-zero hex (43 bytes) is rejected rather than
		// mis-decoded by base64.RawURLEncoding into a 64-byte all-zero key.
		if _, err := parseEd25519PrivateKey([]byte(strings.Repeat("00", 43))); err == nil {
			t.Fatalf("expected error for 86-char zero hex string")
		}

		// 64-byte raw Ed25519 private key with a corrupted public-key half must be rejected
		// across base64url, standard base64, and hex encodings.
		corrupted := append([]byte(nil), expected...)
		flipIdx := rapid.IntRange(ed25519.SeedSize, ed25519.PrivateKeySize-1).Draw(t, "flipIdx")
		corrupted[flipIdx] ^= 0xff
		for i, encoded := range [][]byte{
			[]byte(base64.RawURLEncoding.EncodeToString(corrupted)),
			[]byte(base64.StdEncoding.EncodeToString(corrupted)),
			[]byte(hex.EncodeToString(corrupted)),
		} {
			if _, err := parseEd25519PrivateKey(encoded); err == nil {
				t.Fatalf("corrupted format %d accepted mismatched Ed25519 public-key half", i)
			}
		}

		// TLSEnabled is true iff both TLSCertFile and TLSKeyFile are non-empty.
		certFile := rapid.OneOf(rapid.Just(""), rapid.StringMatching(`[a-z0-9/._-]{1,24}`)).Draw(t, "certFile")
		keyFile := rapid.OneOf(rapid.Just(""), rapid.StringMatching(`[a-z0-9/._-]{1,24}`)).Draw(t, "keyFile")
		cfg := Config{TLSCertFile: certFile, TLSKeyFile: keyFile}
		wantTLS := certFile != "" && keyFile != ""
		if cfg.TLSEnabled() != wantTLS {
			t.Fatalf("TLSEnabled()=%v want %v for cert=%q key=%q", cfg.TLSEnabled(), wantTLS, certFile, keyFile)
		}
	})
}

func TestProperty_LoadIdentityKeyFilePermissionsAndBounds_d696855a7(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix permission checks apply on non-Windows OSes")
	}
	dir := t.TempDir()

	// Directories must be rejected.
	if _, err := loadIdentityKeyFile(dir); err == nil {
		t.Fatalf("expected error when identity key path is a directory")
	}

	// Oversized file must be rejected even with 0600 permissions.
	oversizedPath := filepath.Join(dir, "oversized.key")
	oversized := bytes.Repeat([]byte("a"), maxPrivateKeyFileBytes+1)
	if err := os.WriteFile(oversizedPath, oversized, 0o600); err != nil {
		t.Fatalf("write oversized: %v", err)
	}
	if _, err := loadIdentityKeyFile(oversizedPath); err == nil {
		t.Fatalf("expected error on oversized identity key file")
	}

	rapid.Check(t, func(t *rapid.T) {
		seed := rapid.SliceOfN(rapid.Byte(), ed25519.SeedSize, ed25519.SeedSize).Draw(t, "seed")
		expected := ed25519.NewKeyFromSeed(seed)
		content := []byte(base64.RawURLEncoding.EncodeToString(seed))

		// Test arbitrary Unix permission bits that include owner-read (0o400).
		extraPerm := os.FileMode(rapid.IntRange(0, 0o377).Draw(t, "extraPerm"))
		mode := os.FileMode(0o400) | extraPerm
		path := filepath.Join(dir, "id.key")
		_ = os.Remove(path)
		if err := os.WriteFile(path, content, 0o600); err != nil {
			t.Fatalf("write key file: %v", err)
		}
		if err := os.Chmod(path, mode); err != nil {
			t.Fatalf("chmod %04o: %v", mode, err)
		}
		got, err := loadIdentityKeyFile(path)
		if mode&0o077 != 0 {
			if err == nil {
				t.Fatalf("loadIdentityKeyFile accepted insecure mode %04o", mode)
			}
		} else {
			if err != nil {
				t.Fatalf("loadIdentityKeyFile rejected secure mode %04o: %v", mode, err)
			}
			if !bytes.Equal(got, expected) {
				t.Fatalf("loaded key mismatch for mode %04o", mode)
			}
		}
	})
}

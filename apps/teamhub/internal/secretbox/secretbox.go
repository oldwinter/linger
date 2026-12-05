// Package secretbox encrypts deployment secrets saved in the database and
// signs the short-lived capabilities TeamHub hands to browsers.
package secretbox

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"strings"
)

// sealedV1Header prefixes versioned AES-256-GCM ciphertexts that bind
// context-specific Associated Authenticated Data (AAD) into the tag.
var sealedV1Header = []byte{'s', 'b', 'x', 0x01}

var (
	// ErrEmptyAAD reports a missing or empty AAD context on an AAD-bound operation.
	ErrEmptyAAD = errors.New("associated data (AAD) must not be empty")
	// ErrInvalidAADComponent reports an empty or delimiter-containing AAD field.
	ErrInvalidAADComponent = errors.New("AAD component must be non-empty without ':' or control characters")
	// ErrUnsupportedVersion reports a ciphertext missing a supported version header.
	ErrUnsupportedVersion = errors.New("sealed secret does not carry a supported AAD version header")
)

// BuildAAD constructs the canonical context-binding AAD string for a database
// secret column: "v1:<table>:<tenant_id>:<entity_id>:<field>". Every component
// must be non-empty and free of ":" and control characters so distinct record
// contexts can never collide.
func BuildAAD(table, tenantID, entityID, field string) ([]byte, error) {
	for _, part := range []string{table, tenantID, entityID, field} {
		if !validAADComponent(part) {
			return nil, ErrInvalidAADComponent
		}
	}
	return []byte("v1:" + table + ":" + tenantID + ":" + entityID + ":" + field), nil
}

func validAADComponent(part string) bool {
	if part == "" || strings.TrimSpace(part) != part {
		return false
	}
	for i := 0; i < len(part); i++ {
		c := part[i]
		if c == ':' || c < 0x20 || c == 0x7f {
			return false
		}
	}
	return true
}

// IsVersioned reports whether sealed begins with the v1 AAD envelope header.
func IsVersioned(sealed []byte) bool {
	return bytes.HasPrefix(sealed, sealedV1Header)
}

func versionedAAD(aad []byte) []byte {
	full := make([]byte, 0, len(sealedV1Header)+1+len(aad))
	full = append(full, sealedV1Header...)
	full = append(full, 0x00)
	full = append(full, aad...)
	return full
}

// Box seals values with AES-256-GCM. The nonce is stored before the ciphertext.
type Box struct {
	aead cipher.AEAD
}

func New(encodedKey string) (*Box, error) {
	key, err := base64.StdEncoding.DecodeString(encodedKey)
	if err != nil || len(key) != 32 {
		return nil, errors.New("secret encryption key must be 32 bytes in standard base64")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Box{aead: aead}, nil
}

func (b *Box) Seal(plaintext []byte) ([]byte, error) {
	nonce := make([]byte, b.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return b.aead.Seal(nonce, nonce, plaintext, nil), nil
}

func (b *Box) Open(sealed []byte) ([]byte, error) {
	if len(sealed) < b.aead.NonceSize() {
		return nil, errors.New("sealed secret is too short")
	}
	nonce, ciphertext := sealed[:b.aead.NonceSize()], sealed[b.aead.NonceSize():]
	return b.aead.Open(nil, nonce, ciphertext, nil)
}

// SealWithAAD encrypts plaintext with AES-256-GCM using a versioned header
// (sealedV1Header || nonce || ciphertext) and authenticates aad to prevent
// cross-table, cross-tenant, cross-row, or cross-column ciphertext substitution.
func (b *Box) SealWithAAD(plaintext, aad []byte) ([]byte, error) {
	if len(aad) == 0 {
		return nil, ErrEmptyAAD
	}
	nonceSize := b.aead.NonceSize()
	nonce := make([]byte, nonceSize)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(sealedV1Header)+nonceSize+len(plaintext)+b.aead.Overhead())
	out = append(out, sealedV1Header...)
	out = append(out, nonce...)
	return b.aead.Seal(out, nonce, plaintext, versionedAAD(aad)), nil
}

// OpenWithAAD decrypts and verifies a versioned ciphertext produced by
// SealWithAAD against the exact expected aad context.
func (b *Box) OpenWithAAD(sealed, aad []byte) ([]byte, error) {
	if len(aad) == 0 {
		return nil, ErrEmptyAAD
	}
	if !bytes.HasPrefix(sealed, sealedV1Header) {
		return nil, ErrUnsupportedVersion
	}
	nonceSize := b.aead.NonceSize()
	headerAndNonce := len(sealedV1Header) + nonceSize
	if len(sealed) < headerAndNonce+b.aead.Overhead() {
		return nil, errors.New("sealed secret is too short")
	}
	nonce := sealed[len(sealedV1Header):headerAndNonce]
	ciphertext := sealed[headerAndNonce:]
	return b.aead.Open(nil, nonce, ciphertext, versionedAAD(aad))
}

// OpenWithAADOrLegacy opens a versioned AAD-bound ciphertext first and falls
// back to unversioned legacy Seal ciphertexts during gradual migration. The
// legacy boolean reports true when sealed came from the legacy unversioned
// format so callers can re-encrypt it with SealWithAAD. A tampered or
// cross-context v1 ciphertext is always rejected.
func (b *Box) OpenWithAADOrLegacy(sealed, aad []byte) (plaintext []byte, legacy bool, err error) {
	if len(aad) == 0 {
		return nil, false, ErrEmptyAAD
	}
	if bytes.HasPrefix(sealed, sealedV1Header) {
		opened, openErr := b.OpenWithAAD(sealed, aad)
		if openErr == nil {
			return opened, false, nil
		}
		// Guard against the 1-in-2^32 chance a legacy random nonce starts with
		// sealedV1Header; a v1 ciphertext with wrong/tampered AAD will also fail
		// legacy GCM tag verification.
		if legacyOpened, legacyErr := b.Open(sealed); legacyErr == nil {
			return legacyOpened, true, nil
		}
		return nil, false, openErr
	}
	opened, openErr := b.Open(sealed)
	if openErr != nil {
		return nil, false, openErr
	}
	return opened, true, nil
}

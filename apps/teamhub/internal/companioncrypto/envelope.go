package companioncrypto

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	// Argon2Time is the Argon2id iteration count (t=3).
	Argon2Time uint32 = 3
	// Argon2MemoryKiB is the Argon2id memory cost in KiB (m=64 MiB).
	Argon2MemoryKiB uint32 = 64 * 1024
	// Argon2Threads is the Argon2id parallelism parameter (p=4).
	Argon2Threads uint8 = 4
	// MasterKeyBytes is the 256-bit key size for vault master and derived subkeys.
	MasterKeyBytes = 32
	// SaltBytes is the recommended 256-bit Argon2id salt length.
	SaltBytes = 32
	// MinSaltBytes is the minimum accepted salt length for Argon2id derivation.
	MinSaltBytes = 16
	// NonceBytes is the XChaCha20-Poly1305 192-bit random nonce size.
	NonceBytes = chacha20poly1305.NonceSizeX

	envelopeVersion1 byte = 0x01
)

const (
	hkdfSalt              = "lingerx-companion/v1/hkdf-salt"
	hkdfInfoBlobEnc       = "lingerx-companion/v1/K_blob_enc"
	hkdfInfoChunkMAC      = "lingerx-companion/v1/K_chunk_mac"
	hkdfInfoMetaEnc       = "lingerx-companion/v1/K_meta_enc"
	hkdfInfoSyncVerify    = "lingerx-companion/v1/K_sync_verify"
	hkdfInfoRelayBackup   = "lingerx-companion/v1/K_relay_backup"
	verifyTagDomainPrefix = "lingerx-companion/v1/vault-verify:"
)

var (
	// ErrInvalidSaltLength reports an Argon2id salt shorter than MinSaltBytes.
	ErrInvalidSaltLength = errors.New("salt must be at least 16 bytes")
	// ErrInvalidKDFParams reports invalid or below-floor Argon2id work parameters.
	ErrInvalidKDFParams = errors.New("invalid argon2id KDF parameters")
	// ErrInvalidKeyLength reports a key that is not 32 bytes.
	ErrInvalidKeyLength = errors.New("key must be exactly 32 bytes")
	// ErrEmptyAAD reports an attempt to encrypt or decrypt without AAD binding.
	ErrEmptyAAD = errors.New("associated data (AAD) must not be empty")
	// ErrCiphertextTooShort reports a truncated XChaCha20-Poly1305 envelope.
	ErrCiphertextTooShort = errors.New("ciphertext is too short")
	// ErrUnsupportedEnvelopeVersion reports an unrecognized envelope version byte.
	ErrUnsupportedEnvelopeVersion = errors.New("unsupported companion ciphertext version")
	// ErrDecryptFailed reports AEAD authentication or key mismatch failure.
	ErrDecryptFailed = errors.New("companion decryption failed")
)

// KeySet holds the five HKDF-SHA256 domain-separated 256-bit subkeys derived
// from a vault's master key.
type KeySet struct {
	BlobEnc     [MasterKeyBytes]byte
	ChunkMAC    [MasterKeyBytes]byte
	MetaEnc     [MasterKeyBytes]byte
	SyncVerify  [MasterKeyBytes]byte
	RelayBackup [MasterKeyBytes]byte
}

// Zeroize overwrites all subkey material in memory.
func (k *KeySet) Zeroize() {
	if k == nil {
		return
	}
	clear(k.BlobEnc[:])
	clear(k.ChunkMAC[:])
	clear(k.MetaEnc[:])
	clear(k.SyncVerify[:])
	clear(k.RelayBackup[:])
}

// NewSalt returns 32 cryptographically random bytes for Argon2id key derivation.
func NewSalt() ([]byte, error) {
	salt := make([]byte, SaltBytes)
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("generate salt: %w", err)
	}
	return salt, nil
}

// NewMasterKey returns a cryptographically random 32-byte vault master key.
func NewMasterKey() ([]byte, error) {
	key := make([]byte, MasterKeyBytes)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("generate master key: %w", err)
	}
	return key, nil
}

// DeriveWrappingKey derives the Layer-1 32-byte key-wrapping key from a valid
// 24-word BIP-39 recovery phrase and salt using Argon2id (t=3, m=64MiB, p=4).
func DeriveWrappingKey(mnemonic string, salt []byte) ([]byte, error) {
	return DeriveWrappingKeyWithParams(mnemonic, salt, Argon2Time, Argon2MemoryKiB, Argon2Threads)
}

// DeriveWrappingKeyWithParams derives a 32-byte wrapping key using explicit
// Argon2id parameters. Production binaries enforce the Argon2Time /
// Argon2MemoryKiB / Argon2Threads minimum floor; lowered work factors are
// permitted only under `go test`.
func DeriveWrappingKeyWithParams(mnemonic string, salt []byte, timeCost, memoryKiB uint32, threads uint8) ([]byte, error) {
	if timeCost == 0 || memoryKiB == 0 || threads == 0 {
		return nil, ErrInvalidKDFParams
	}
	if flag.Lookup("test.v") == nil && (timeCost < Argon2Time || memoryKiB < Argon2MemoryKiB || threads < Argon2Threads) {
		return nil, ErrInvalidKDFParams
	}
	if len(salt) < MinSaltBytes {
		return nil, ErrInvalidSaltLength
	}
	if err := ValidateMnemonic24(mnemonic); err != nil {
		return nil, err
	}
	normalized := NormalizeMnemonic(mnemonic)
	key := argon2.IDKey(
		[]byte(normalized),
		salt,
		timeCost,
		memoryKiB,
		threads,
		MasterKeyBytes,
	)
	return key, nil
}

// DeriveKeySet expands a 32-byte vault master key into five domain-separated
// subkeys (K_blob_enc, K_chunk_mac, K_meta_enc, K_sync_verify, K_relay_backup)
// using HKDF-SHA256.
func DeriveKeySet(masterKey []byte) (*KeySet, error) {
	if len(masterKey) != MasterKeyBytes {
		return nil, ErrInvalidKeyLength
	}
	ks := &KeySet{}
	targets := []struct {
		dst  *[MasterKeyBytes]byte
		info string
	}{
		{&ks.BlobEnc, hkdfInfoBlobEnc},
		{&ks.ChunkMAC, hkdfInfoChunkMAC},
		{&ks.MetaEnc, hkdfInfoMetaEnc},
		{&ks.SyncVerify, hkdfInfoSyncVerify},
		{&ks.RelayBackup, hkdfInfoRelayBackup},
	}
	for _, target := range targets {
		derived, err := hkdf.Key(sha256.New, masterKey, []byte(hkdfSalt), target.info, MasterKeyBytes)
		if err != nil {
			ks.Zeroize()
			return nil, fmt.Errorf("derive %s: %w", target.info, err)
		}
		copy(target.dst[:], derived)
		clear(derived)
	}
	return ks, nil
}

// SealXChaCha encrypts plaintext with XChaCha20-Poly1305 using a fresh random
// 192-bit nonce and mandatory non-empty AAD. Wire layout:
// version(0x01) || nonce(24 bytes) || ciphertext || tag(16 bytes).
func SealXChaCha(key [MasterKeyBytes]byte, plaintext, aad []byte) ([]byte, error) {
	if len(aad) == 0 {
		return nil, ErrEmptyAAD
	}
	aead, err := chacha20poly1305.NewX(key[:])
	if err != nil {
		return nil, fmt.Errorf("init xchacha20poly1305: %w", err)
	}
	nonce := make([]byte, NonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return nil, fmt.Errorf("generate xchacha nonce: %w", err)
	}
	headerAAD := versionedCompanionAAD(aad)
	out := make([]byte, 0, 1+NonceBytes+len(plaintext)+aead.Overhead())
	out = append(out, envelopeVersion1)
	out = append(out, nonce...)
	return aead.Seal(out, nonce, plaintext, headerAAD), nil
}

// OpenXChaCha authenticates and decrypts an XChaCha20-Poly1305 envelope
// created by SealXChaCha against the exact expected non-empty AAD.
func OpenXChaCha(key [MasterKeyBytes]byte, sealed, aad []byte) ([]byte, error) {
	if len(aad) == 0 {
		return nil, ErrEmptyAAD
	}
	aead, err := chacha20poly1305.NewX(key[:])
	if err != nil {
		return nil, fmt.Errorf("init xchacha20poly1305: %w", err)
	}
	minLen := 1 + NonceBytes + aead.Overhead()
	if len(sealed) < minLen {
		return nil, ErrCiphertextTooShort
	}
	if sealed[0] != envelopeVersion1 {
		return nil, ErrUnsupportedEnvelopeVersion
	}
	nonce := sealed[1 : 1+NonceBytes]
	ciphertext := sealed[1+NonceBytes:]
	plaintext, err := aead.Open(nil, nonce, ciphertext, versionedCompanionAAD(aad))
	if err != nil {
		return nil, ErrDecryptFailed
	}
	return plaintext, nil
}

// WrapMasterKey seals a 32-byte vault master key under a 32-byte Argon2id
// wrapping key using XChaCha20-Poly1305 and mandatory vault-scoped AAD.
func WrapMasterKey(masterKey, wrappingKey, aad []byte) ([]byte, error) {
	if len(masterKey) != MasterKeyBytes || len(wrappingKey) != MasterKeyBytes {
		return nil, ErrInvalidKeyLength
	}
	var wk [MasterKeyBytes]byte
	copy(wk[:], wrappingKey)
	defer clear(wk[:])
	return SealXChaCha(wk, masterKey, aad)
}

// UnwrapMasterKey decrypts a wrapped 32-byte vault master key using the
// Argon2id wrapping key and exact vault-scoped AAD.
func UnwrapMasterKey(sealed, wrappingKey, aad []byte) ([]byte, error) {
	if len(wrappingKey) != MasterKeyBytes {
		return nil, ErrInvalidKeyLength
	}
	var wk [MasterKeyBytes]byte
	copy(wk[:], wrappingKey)
	defer clear(wk[:])
	masterKey, err := OpenXChaCha(wk, sealed, aad)
	if err != nil {
		return nil, err
	}
	if len(masterKey) != MasterKeyBytes {
		clear(masterKey)
		return nil, ErrInvalidKeyLength
	}
	return masterKey, nil
}

// ChunkID computes a vault-scoped convergent content identifier for a
// plaintext chunk using HMAC-SHA256(K_chunk_mac, plaintextChunk), preventing
// cross-tenant plaintext hash disclosure while preserving per-vault dedup.
func ChunkID(chunkMACKey [MasterKeyBytes]byte, plaintextChunk []byte) string {
	mac := hmac.New(sha256.New, chunkMACKey[:])
	_, _ = mac.Write(plaintextChunk)
	return hex.EncodeToString(mac.Sum(nil))
}

// VerifyTag computes a deterministic vault key-verification tag from
// K_sync_verify and vaultID so a new device can confirm recovery phrase
// validity against the vault header without exposing key material.
func VerifyTag(syncVerifyKey [MasterKeyBytes]byte, vaultID string) string {
	mac := hmac.New(sha256.New, syncVerifyKey[:])
	_, _ = mac.Write([]byte(verifyTagDomainPrefix))
	_, _ = mac.Write([]byte(vaultID))
	return hex.EncodeToString(mac.Sum(nil))
}

func versionedCompanionAAD(aad []byte) []byte {
	full := make([]byte, 0, 2+len(aad))
	full = append(full, envelopeVersion1, 0x00)
	full = append(full, aad...)
	return full
}

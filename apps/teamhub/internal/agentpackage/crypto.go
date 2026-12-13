package agentpackage

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

const (
	// EncryptedEnvelopeMagic identifies an Argon2id + AES-256-GCM encrypted Linger backup envelope.
	EncryptedEnvelopeMagic = "LGRENC01"
	// EncryptedArchiveExtension is the conventional suffix for passphrase-encrypted backups.
	EncryptedArchiveExtension = ".linger-backup.enc"

	encryptedEnvelopeVersion = byte(1)
	encryptedSaltBytes       = 16
	encryptedNonceBytes      = 12
	encryptedHeaderBytes     = len(EncryptedEnvelopeMagic) + 1 + 4 + 4 + 1 + encryptedSaltBytes + encryptedNonceBytes

	defaultArgon2Time      uint32 = 3
	defaultArgon2MemoryKiB uint32 = 64 * 1024 // 64 MiB
	defaultArgon2Threads   uint8  = 4
	argon2KeyLen           uint32 = 32

	minArgon2Time      uint32 = 1
	maxArgon2Time      uint32 = 10
	minArgon2MemoryKiB uint32 = 8 * 1024
	maxArgon2MemoryKiB uint32 = 128 * 1024
	minArgon2Threads   uint8  = 1
	maxArgon2Threads   uint8  = 16

	// MinPassphraseRunes enforces a minimum passphrase length for encrypted migration bundles.
	MinPassphraseRunes = 8
	// MaxPassphraseRunes caps passphrase length to bound KDF input size.
	MaxPassphraseRunes = 256
)

// IsEncryptedEnvelope reports whether data starts with the LGRENC01 encrypted backup magic header.
func IsEncryptedEnvelope(data []byte) bool {
	return len(data) >= len(EncryptedEnvelopeMagic) &&
		bytes.Equal(data[:len(EncryptedEnvelopeMagic)], []byte(EncryptedEnvelopeMagic))
}

// ValidatePassphrase enforces length and UTF-8 rules on a user-supplied backup passphrase.
func ValidatePassphrase(passphrase string) error {
	if passphrase == "" {
		return ErrPassphraseRequired
	}
	if !utf8.ValidString(passphrase) || strings.ContainsRune(passphrase, '\x00') {
		return fmt.Errorf("%w: passphrase must be valid UTF-8 without NUL bytes", ErrWeakPassphrase)
	}
	runeCount := utf8.RuneCountInString(passphrase)
	if runeCount < MinPassphraseRunes || runeCount > MaxPassphraseRunes {
		return fmt.Errorf("%w: passphrase must be between %d and %d characters", ErrWeakPassphrase, MinPassphraseRunes, MaxPassphraseRunes)
	}
	if strings.TrimSpace(passphrase) == "" {
		return fmt.Errorf("%w: passphrase must not be only whitespace", ErrWeakPassphrase)
	}
	return nil
}

// EncryptArchiveEnvelope wraps plaintext archive bytes inside an authenticated
// LGRENC01 envelope using Argon2id key derivation and AES-256-GCM with the
// envelope header bound as associated authenticated data (AAD).
func EncryptArchiveEnvelope(plaintext []byte, passphrase string) ([]byte, error) {
	if err := ValidatePassphrase(passphrase); err != nil {
		return nil, err
	}
	if len(plaintext) == 0 {
		return nil, fmt.Errorf("%w: cannot encrypt empty archive", ErrInvalidArchive)
	}

	var salt [encryptedSaltBytes]byte
	if _, err := rand.Read(salt[:]); err != nil {
		return nil, fmt.Errorf("generate encryption salt: %w", err)
	}
	var nonce [encryptedNonceBytes]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, fmt.Errorf("generate encryption nonce: %w", err)
	}

	header := make([]byte, encryptedHeaderBytes)
	offset := 0
	copy(header[offset:], EncryptedEnvelopeMagic)
	offset += len(EncryptedEnvelopeMagic)
	header[offset] = encryptedEnvelopeVersion
	offset++
	binary.BigEndian.PutUint32(header[offset:], defaultArgon2Time)
	offset += 4
	binary.BigEndian.PutUint32(header[offset:], defaultArgon2MemoryKiB)
	offset += 4
	header[offset] = defaultArgon2Threads
	offset++
	copy(header[offset:], salt[:])
	offset += encryptedSaltBytes
	copy(header[offset:], nonce[:])

	key := argon2.IDKey([]byte(passphrase), salt[:], defaultArgon2Time, defaultArgon2MemoryKiB, defaultArgon2Threads, argon2KeyLen)
	defer clear(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("init AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init AES-GCM: %w", err)
	}

	out := make([]byte, encryptedHeaderBytes, encryptedHeaderBytes+len(plaintext)+gcm.Overhead())
	copy(out, header)
	out = gcm.Seal(out, nonce[:], plaintext, header)
	return out, nil
}

// DecryptArchiveEnvelope verifies the LGRENC01 header and decrypts the enclosed
// archive bytes with passphrase. Missing passphrases return ErrPassphraseRequired
// and wrong passphrases or tampered bytes return ErrInvalidPassphrase.
func DecryptArchiveEnvelope(envelope []byte, passphrase string) ([]byte, error) {
	if !IsEncryptedEnvelope(envelope) {
		return nil, fmt.Errorf("%w: not an encrypted backup envelope", ErrInvalidArchive)
	}
	if len(envelope) < encryptedHeaderBytes+16 {
		return nil, fmt.Errorf("%w: encrypted backup envelope is truncated", ErrInvalidArchive)
	}
	header := envelope[:encryptedHeaderBytes]
	offset := len(EncryptedEnvelopeMagic)
	version := header[offset]
	offset++
	if version != encryptedEnvelopeVersion {
		return nil, fmt.Errorf("%w: unsupported encrypted envelope version %d", ErrUnsupportedSchemaVersion, version)
	}
	kdfTime := binary.BigEndian.Uint32(header[offset : offset+4])
	offset += 4
	kdfMemory := binary.BigEndian.Uint32(header[offset : offset+4])
	offset += 4
	kdfThreads := header[offset]
	offset++
	if kdfTime < minArgon2Time || kdfTime > maxArgon2Time ||
		kdfMemory < minArgon2MemoryKiB || kdfMemory > maxArgon2MemoryKiB ||
		kdfThreads < minArgon2Threads || kdfThreads > maxArgon2Threads {
		return nil, fmt.Errorf("%w: encrypted envelope KDF parameters out of safe bounds", ErrInvalidArchive)
	}
	if passphrase == "" {
		return nil, ErrPassphraseRequired
	}
	if utf8.RuneCountInString(passphrase) > MaxPassphraseRunes {
		return nil, ErrInvalidPassphrase
	}

	salt := header[offset : offset+encryptedSaltBytes]
	offset += encryptedSaltBytes
	nonce := header[offset : offset+encryptedNonceBytes]
	ciphertext := envelope[encryptedHeaderBytes:]

	key := argon2.IDKey([]byte(passphrase), salt, kdfTime, kdfMemory, kdfThreads, argon2KeyLen)
	defer clear(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("init AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init AES-GCM: %w", err)
	}
	plaintext, err := gcm.Open(nil, nonce, ciphertext, header)
	if err != nil {
		return nil, ErrInvalidPassphrase
	}
	return plaintext, nil
}

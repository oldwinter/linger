// Package companioncrypto implements LingerX Companion client-side E2EE
// primitives: BIP-39 24-word recovery phrases, two-layer Argon2id +
// HKDF-SHA256 + XChaCha20-Poly1305 key envelopes with mandatory AAD binding,
// and offline Ed25519 LGRENT1 entitlement token verification.
package companioncrypto

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"strings"
	"sync"

	"golang.org/x/text/unicode/norm"
)

const (
	// Mnemonic24EntropyBytes is the 256-bit entropy size for a 24-word BIP-39 phrase.
	Mnemonic24EntropyBytes = 32
	// Mnemonic24WordCount is the exact word count of a 256-bit BIP-39 phrase.
	Mnemonic24WordCount = 24
)

var (
	// ErrInvalidEntropyLength reports entropy that is not 32 bytes (256 bits).
	ErrInvalidEntropyLength = errors.New("BIP-39 24-word mnemonic requires exactly 32 bytes of entropy")
	// ErrInvalidMnemonicWordCount reports a recovery phrase without 24 words.
	ErrInvalidMnemonicWordCount = errors.New("recovery phrase must contain exactly 24 words")
	// ErrUnknownMnemonicWord reports a word absent from the BIP-39 English wordlist.
	ErrUnknownMnemonicWord = errors.New("recovery phrase contains an unknown BIP-39 word")
	// ErrInvalidMnemonicChecksum reports a BIP-39 checksum verification failure.
	ErrInvalidMnemonicChecksum = errors.New("recovery phrase checksum is invalid")
)

var (
	wordIndexOnce sync.Once
	wordIndexMap  map[string]int
)

func englishWordIndex() map[string]int {
	wordIndexOnce.Do(func() {
		wordIndexMap = make(map[string]int, len(EnglishWordlist))
		for i, w := range EnglishWordlist {
			wordIndexMap[w] = i
		}
	})
	return wordIndexMap
}

// NormalizeMnemonic applies NFKD Unicode normalization, lowercases ASCII
// letters, and collapses whitespace into single ASCII spaces.
func NormalizeMnemonic(mnemonic string) string {
	nfkd := norm.NFKD.String(mnemonic)
	fields := strings.Fields(strings.ToLower(nfkd))
	return strings.Join(fields, " ")
}

// GenerateMnemonic24 generates a cryptographically random 256-bit BIP-39
// 24-word English recovery phrase.
func GenerateMnemonic24() (string, error) {
	entropy := make([]byte, Mnemonic24EntropyBytes)
	if _, err := rand.Read(entropy); err != nil {
		return "", fmt.Errorf("generate mnemonic entropy: %w", err)
	}
	return EntropyToMnemonic24(entropy)
}

// EntropyToMnemonic24 encodes exactly 32 bytes (256 bits) of entropy into a
// canonical 24-word BIP-39 English recovery phrase with an 8-bit SHA-256
// checksum.
func EntropyToMnemonic24(entropy []byte) (string, error) {
	if len(entropy) != Mnemonic24EntropyBytes {
		return "", ErrInvalidEntropyLength
	}
	sum := sha256.Sum256(entropy)
	// 256 bits of entropy + 8 bits of checksum = 264 bits = 24 * 11 bits.
	var bits [33]byte
	copy(bits[:32], entropy)
	bits[32] = sum[0]

	words := make([]string, Mnemonic24WordCount)
	for i := 0; i < Mnemonic24WordCount; i++ {
		idx := read11Bits(bits[:], i*11)
		words[i] = EnglishWordlist[idx]
	}
	return strings.Join(words, " "), nil
}

// MnemonicToEntropy24 validates a 24-word BIP-39 English recovery phrase and
// returns its original 32-byte entropy.
func MnemonicToEntropy24(mnemonic string) ([]byte, error) {
	normalized := NormalizeMnemonic(mnemonic)
	if normalized == "" {
		return nil, ErrInvalidMnemonicWordCount
	}
	words := strings.Split(normalized, " ")
	if len(words) != Mnemonic24WordCount {
		return nil, ErrInvalidMnemonicWordCount
	}
	index := englishWordIndex()
	var bits [33]byte
	for i, w := range words {
		wordIdx, ok := index[w]
		if !ok {
			return nil, fmt.Errorf("%w: word %d", ErrUnknownMnemonicWord, i+1)
		}
		write11Bits(bits[:], i*11, wordIdx)
	}
	entropy := make([]byte, Mnemonic24EntropyBytes)
	copy(entropy, bits[:32])
	expected := sha256.Sum256(entropy)
	if subtle.ConstantTimeByteEq(bits[32], expected[0]) != 1 {
		return nil, ErrInvalidMnemonicChecksum
	}
	return entropy, nil
}

// ValidateMnemonic24 verifies that mnemonic is a syntactically and
// checksum-valid 24-word BIP-39 English recovery phrase.
func ValidateMnemonic24(mnemonic string) error {
	_, err := MnemonicToEntropy24(mnemonic)
	return err
}

func read11Bits(buf []byte, bitOffset int) int {
	val := 0
	for i := 0; i < 11; i++ {
		pos := bitOffset + i
		byteIdx := pos / 8
		bitInByte := uint(7 - (pos % 8))
		bit := (buf[byteIdx] >> bitInByte) & 1
		val = (val << 1) | int(bit)
	}
	return val
}

func write11Bits(buf []byte, bitOffset int, val int) {
	for i := 0; i < 11; i++ {
		pos := bitOffset + i
		byteIdx := pos / 8
		bitInByte := uint(7 - (pos % 8))
		if (val>>uint(10-i))&1 == 1 {
			buf[byteIdx] |= 1 << bitInByte
		}
	}
}

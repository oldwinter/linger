package account

// Password hashing and verification for local Account credentials.

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"

	"golang.org/x/crypto/argon2"
)

// An Account password is PasswordMinBytes to PasswordMaxBytes bytes. Login and
// the current password in a change accept any non-empty password up to
// PasswordMaxBytes. Bytes, not characters, bound the Argon2id input.
const (
	PasswordMinBytes = 8
	PasswordMaxBytes = 1024
)

// ValidNewPassword reports whether password may become an Account password.
func ValidNewPassword(password string) bool {
	return len(password) >= PasswordMinBytes && len(password) <= PasswordMaxBytes
}

const (
	argonMemory         = 64 * 1024
	argonIterations     = 1
	argonParallelism    = 4
	argonSaltLength     = 16
	argonKeyLength      = 32
	argonMinSaltLength  = 8
	argonMaxSaltLength  = 64
	argonMinKeyLength   = 16
	argonMaxKeyLength   = 64
	maxEncodedHashBytes = 512
)

// HashPassword produces an encoded hash with a random salt, using the service's current Argon2id parameters.
func HashPassword(password string) (string, error) {
	if len(password) == 0 || len(password) > PasswordMaxBytes {
		return "", errors.New("password length is out of bounds")
	}
	salt := make([]byte, argonSaltLength)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("generate password salt: %w", err)
	}
	key := argon2.IDKey([]byte(password), salt, argonIterations, argonMemory, argonParallelism, argonKeyLength)
	defer clear(key)
	encoding := base64.RawStdEncoding
	return fmt.Sprintf("$argon2id$v=19$m=%d,t=%d,p=%d$%s$%s", argonMemory, argonIterations, argonParallelism, encoding.EncodeToString(salt), encoding.EncodeToString(key)), nil
}

// VerifyPassword verifies an encoded Argon2id hash.
// The verifier caps the m/t/p cost that an external hash declares; changing the caps affects compatibility with existing hashes.
func VerifyPassword(password, encoded string) (bool, error) {
	if len(password) > PasswordMaxBytes {
		return false, errors.New("password exceeds maximum length")
	}
	if len(encoded) == 0 || len(encoded) > maxEncodedHashBytes {
		return false, errors.New("invalid Argon2id hash")
	}
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" || parts[2] != "v=19" {
		return false, errors.New("invalid Argon2id hash")
	}
	var memory, iterations uint32
	var parallelism uint8
	n, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &iterations, &parallelism)
	if err != nil || n != 3 || fmt.Sprintf("m=%d,t=%d,p=%d", memory, iterations, parallelism) != parts[3] {
		return false, errors.New("invalid Argon2id parameters")
	}
	if memory == 0 || iterations == 0 || parallelism == 0 {
		return false, errors.New("invalid Argon2id parameters")
	}
	if memory > argonMemory || iterations > 10 || parallelism > 16 {
		return false, errors.New("Argon2id parameters exceed verifier limits")
	}
	if strings.ContainsAny(parts[4], "\r\n") || strings.ContainsAny(parts[5], "\r\n") {
		return false, errors.New("invalid Argon2id hash encoding")
	}
	salt, err := base64.RawStdEncoding.Strict().DecodeString(parts[4])
	if err != nil || len(salt) < argonMinSaltLength || len(salt) > argonMaxSaltLength {
		return false, errors.New("decode Argon2id salt")
	}
	expected, err := base64.RawStdEncoding.Strict().DecodeString(parts[5])
	if err != nil || len(expected) < argonMinKeyLength || len(expected) > argonMaxKeyLength {
		return false, errors.New("decode Argon2id key")
	}
	defer clear(expected)
	actual := argon2.IDKey([]byte(password), salt, iterations, memory, parallelism, uint32(len(expected)))
	defer clear(actual)
	// The constant-time comparison covers only the content comparison of the two derived keys; it does not make the whole verification or login flow constant-time.
	return subtle.ConstantTimeCompare(actual, expected) == 1, nil
}

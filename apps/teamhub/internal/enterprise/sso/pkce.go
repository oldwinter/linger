package sso

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
)

const (
	// PKCECodeChallengeMethodS256 is the RFC 7636 SHA-256 PKCE transform method.
	PKCECodeChallengeMethodS256 = "S256"

	defaultRandomTokenBytes = 32
	minPKCEVerifierLen      = 43
	maxPKCEVerifierLen      = 128
)

// PKCEChallenge holds an RFC 7636 S256 PKCE verifier/challenge pair.
type PKCEChallenge struct {
	CodeVerifier        string
	CodeChallenge       string
	CodeChallengeMethod string
}

// GenerateState returns a cryptographically random URL-safe OAuth2 state token.
func GenerateState() (string, error) {
	return generateRandomToken(defaultRandomTokenBytes)
}

// GenerateNonce returns a cryptographically random URL-safe OIDC nonce token.
func GenerateNonce() (string, error) {
	return generateRandomToken(defaultRandomTokenBytes)
}

// GeneratePKCE generates a cryptographically random RFC 7636 code verifier and
// its corresponding S256 code challenge.
func GeneratePKCE() (PKCEChallenge, error) {
	verifier, err := generateRandomToken(defaultRandomTokenBytes)
	if err != nil {
		return PKCEChallenge{}, err
	}
	return PKCEChallenge{
		CodeVerifier:        verifier,
		CodeChallenge:       ComputePKCES256(verifier),
		CodeChallengeMethod: PKCECodeChallengeMethodS256,
	}, nil
}

// ComputePKCES256 computes BASE64URL-ENCODE(SHA256(ASCII(verifier))) per RFC 7636.
func ComputePKCES256(verifier string) string {
	digest := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

// VerifyPKCES256 verifies that verifier conforms to RFC 7636 syntax rules and
// hashes to challenge using constant-time comparison.
func VerifyPKCES256(verifier, challenge string) error {
	if !isValidPKCEVerifier(verifier) {
		return fmt.Errorf("%w: verifier does not meet RFC 7636 format requirements", ErrInvalidPKCE)
	}
	if challenge == "" {
		return fmt.Errorf("%w: empty challenge", ErrInvalidPKCE)
	}
	computed := ComputePKCES256(verifier)
	if subtle.ConstantTimeCompare([]byte(computed), []byte(challenge)) != 1 {
		return ErrInvalidPKCE
	}
	return nil
}

// VerifyState compares expected and actual OAuth2 state parameters in constant
// time, rejecting empty values.
func VerifyState(expected, actual string) error {
	if expected == "" || actual == "" {
		return fmt.Errorf("%w: empty state", ErrInvalidState)
	}
	if subtle.ConstantTimeCompare([]byte(expected), []byte(actual)) != 1 {
		return ErrInvalidState
	}
	return nil
}

// VerifyNonce compares expected and actual OIDC nonce values in constant time,
// rejecting empty values.
func VerifyNonce(expected, actual string) error {
	if expected == "" || actual == "" {
		return fmt.Errorf("%w: empty nonce", ErrInvalidNonce)
	}
	if subtle.ConstantTimeCompare([]byte(expected), []byte(actual)) != 1 {
		return ErrInvalidNonce
	}
	return nil
}

func generateRandomToken(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("sso: generate random bytes: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func isValidPKCEVerifier(v string) bool {
	if len(v) < minPKCEVerifierLen || len(v) > maxPKCEVerifierLen {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		isAlpha := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
		isDigit := c >= '0' && c <= '9'
		isUnreserved := c == '-' || c == '.' || c == '_' || c == '~'
		if !isAlpha && !isDigit && !isUnreserved {
			return false
		}
	}
	return true
}

//go:build !darwin

package gitgateway

import (
	"context"
	"errors"
)

// KeychainPATSource is a fail-closed stub on non-macOS hosts until native OS
// secret storage is configured. Callers on non-macOS hosts may pass a
// StaticPATSource or future GitHub App TokenSource.
type KeychainPATSource struct {
	Service string
	Account string
}

// NewKeychainPATSource returns an unavailable host Keychain TokenSource on
// non-macOS platforms.
func NewKeychainPATSource(account string) *KeychainPATSource {
	return &KeychainPATSource{Service: KeychainServiceName, Account: account}
}

// Token returns ErrTokenUnavailable on non-macOS platforms.
func (k *KeychainPATSource) Token(_ context.Context, _ string) (string, error) {
	return "", ErrTokenUnavailable
}

// Store returns an unsupported error on non-macOS platforms.
func (k *KeychainPATSource) Store(_ context.Context, _ string) error {
	return errors.New("macOS Keychain storage is unavailable on this platform")
}

// Delete returns an unsupported error on non-macOS platforms.
func (k *KeychainPATSource) Delete(_ context.Context) error {
	return errors.New("macOS Keychain storage is unavailable on this platform")
}

// Kind reports "fine_grained_pat".
func (k *KeychainPATSource) Kind() string { return "fine_grained_pat" }

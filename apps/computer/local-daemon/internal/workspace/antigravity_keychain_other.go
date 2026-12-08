//go:build !darwin

package workspace

import (
	"context"
	"errors"
)

func probeAntigravityKeychainMetadataPlatform(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, nil
}

func readAntigravityKeychainSecretPlatform(context.Context) ([]byte, bool, error) {
	return nil, false, errors.New("antigravity macOS Keychain is not supported on this platform")
}

func writeAntigravityKeychainSecretPlatform(context.Context, []byte) error {
	return errors.New("antigravity macOS Keychain is not supported on this platform")
}

func deleteAntigravityKeychainSecretPlatform(context.Context) error {
	return errors.New("antigravity macOS Keychain is not supported on this platform")
}

//go:build !darwin

package workspace

import "context"

func probeAntigravityKeychainMetadataForAccountPlatform(context.Context, string) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, nil
}

func readAntigravityKeychainSecretForAccountPlatform(context.Context, string) ([]byte, error) {
	return nil, ErrAntigravityKeychainSecretUnavailable
}

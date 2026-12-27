//go:build !darwin

package workspace

import "context"

func probeAntigravityKeychainMetadataPlatform(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, nil
}

func readAntigravityKeychainSecretForLaunchPlatform(context.Context) ([]byte, error) {
	return nil, ErrAntigravityKeychainSecretUnavailable
}

package workspace

import (
	"crypto/sha256"
	"encoding/hex"
)

// AntigravityAccountIdentityFingerprintChecked returns the stable Antigravity
// account identity fingerprint along with inconclusive=true when the macOS
// Keychain metadata probe returned AntigravityKeychainUnavailable or a
// previously reachable Orca IPC lookup transiently timed out after a Keychain
// update. Unlike AntigravityKeychainNotFound, an inconclusive probe must never
// be interpreted as an account switch or logout by callers.
func AntigravityAccountIdentityFingerprintChecked(environment map[string]string) (fingerprint string, inconclusive bool) {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return "", false
	}
	sum := sha256.New()
	if writeAntigravityStableKeychainIdentityHashChecked(sum, environment, sourceDir, true) {
		return "", true
	}

	writeAntigravityKeyringMarkerHash(sum, environment, sourceDir)
	writeAntigravityStableTokenIdentityHash(sum, environment, sourceDir)
	return hex.EncodeToString(sum.Sum(nil)), false
}

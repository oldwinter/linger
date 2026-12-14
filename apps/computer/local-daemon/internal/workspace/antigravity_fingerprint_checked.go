package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// AntigravityAccountIdentityFingerprintChecked returns the stable Antigravity
// account identity fingerprint along with inconclusive=true when the macOS
// Keychain metadata probe returned AntigravityKeychainUnavailable (for example
// due to a transient timeout under host memory pressure). Unlike
// AntigravityKeychainNotFound, an unavailable probe must never be interpreted
// as an account switch or logout by callers.
func AntigravityAccountIdentityFingerprintChecked(environment map[string]string) (fingerprint string, inconclusive bool) {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return "", false
	}
	sum := sha256.New()
	goos := currentAntigravityGOOS()
	eligible, baseline := AntigravityKeychainEligibility(goos, environment, sourceDir)
	if eligible {
		timeout := antigravityKeychainTimeout
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		meta, status, _ := probeAntigravityKeychainMetadata(ctx)
		cancel()
		switch status {
		case AntigravityKeychainFound:
			_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00found\x00%s\n",
				AntigravityStorageKeychain, meta.StableIdentityFingerprint())
		case AntigravityKeychainNotFound:
			_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00not_found\n",
				AntigravityStorageFileStore)
		default:
			return "", true
		}
	} else {
		_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00skipped\n", baseline)
	}

	writeAntigravityKeyringMarkerHash(sum, environment, sourceDir)
	writeAntigravityStableTokenIdentityHash(sum, environment, sourceDir)
	return hex.EncodeToString(sum.Sum(nil)), false
}

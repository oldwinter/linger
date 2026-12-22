package workspace

import (
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// DSHBridgeFileName is the filename of the embedded @lingerx/dsh-bridge
	// Cordis ESM module materialized beside Linger's declarative --patch file.
	DSHBridgeFileName = "lingerx-dsh-bridge.mjs"
	// DSHBridgePackageName is the canonical package identifier advertised by
	// @lingerx/dsh-bridge in its live JSON-RPC readiness notification.
	DSHBridgePackageName = "@lingerx/dsh-bridge"
	// DSHBridgeVersion is the semantic version of the embedded @lingerx/dsh-bridge module.
	DSHBridgeVersion = "1.0.0"
	// DSHBridgeProtocolVersion is the required live handshake protocol version
	// negotiated with @lingerx/dsh-bridge before allowing read_only_sweep.
	DSHBridgeProtocolVersion = 1
	// DSHBridgeReadyMethod is the JSON-RPC 2.0 notification emitted by
	// @lingerx/dsh-bridge inside a live DSH subprocess to prove registration.
	DSHBridgeReadyMethod = "lingerx/bridge_ready"
	// DSHBridgeModuleEnvKey carries the materialized bridge script path so
	// OS sandboxes can seal it read-only alongside the overlay patch.
	DSHBridgeModuleEnvKey = "LINGER_DSH_BRIDGE_PATH"
	// DSHBridgeReadOnlyEnvKey marks that the declarative overlay patch mounts
	// @lingerx/dsh-bridge with readOnlySweep=true hard enforcement.
	DSHBridgeReadOnlyEnvKey = "LINGER_DSH_READ_ONLY_BRIDGE"
	// DSHBridgeNonceEnvKey carries the per-process cryptographic handshake nonce
	// embedded into --patch so the parent verifies the live subprocess handshake.
	DSHBridgeNonceEnvKey = "LINGER_DSH_BRIDGE_NONCE"
	// DSHProfileNameEnvKey selects the dsh profile to boot (defaults to "acp",
	// or "linger-acp" when managed DeepSeek extensions are enabled).
	DSHProfileNameEnvKey = "LINGER_DSH_PROFILE"
)

//go:embed dsh_bridge.mjs
var embeddedDSHBridgeSource []byte

// DSHBridgeVerification records the live subprocess handshake result proving
// whether @lingerx/dsh-bridge actually loaded, matched the required protocol
// version, activated read-only policy, and registered tools/pre-execute inside
// a real DeepSeek Harness process.
type DSHBridgeVerification struct {
	BinaryPath           string `json:"binary_path,omitempty"`
	DSHVersion           string `json:"dsh_version,omitempty"`
	BridgeVersion        string `json:"bridge_version,omitempty"`
	ProtocolVersion      int    `json:"protocol_version,omitempty"`
	ReadOnlySweep        bool   `json:"read_only_sweep,omitempty"`
	PreExecuteRegistered bool   `json:"pre_execute_registered,omitempty"`
	ToolsGuardRegistered bool   `json:"tools_guard_registered,omitempty"`
	Verified             bool   `json:"verified"`
	FailureReason        string `json:"failure_reason,omitempty"`
	VerifiedAt           string `json:"verified_at,omitempty"`
}

// IsReadOnlyReady returns true only when every required live registration
// invariant passed.
func (v DSHBridgeVerification) IsReadOnlyReady() bool {
	return v.Verified &&
		v.ReadOnlySweep &&
		v.PreExecuteRegistered &&
		v.ProtocolVersion == DSHBridgeProtocolVersion &&
		strings.TrimSpace(v.BridgeVersion) != ""
}

type dshBridgeVerifyKey struct {
	binaryPath string
	dshVersion string
}

var (
	dshBridgeVerifyMu     sync.RWMutex
	dshBridgeVerifyByPath = map[string]DSHBridgeVerification{}
	dshBridgeVerifyByKey  = map[dshBridgeVerifyKey]DSHBridgeVerification{}
	dshBridgeVerifyLatest *DSHBridgeVerification
)

func normalizeDSHBridgeBinaryKey(binaryPath string) string {
	trimmed := strings.TrimSpace(binaryPath)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil && strings.TrimSpace(resolved) != "" {
		return filepath.Clean(resolved)
	}
	return cleaned
}

// RecordDSHBridgeVerification records the live handshake outcome for a DSH
// subprocess (either a probe or a real run) keyed by (binaryPath, dshVersion).
// Passing Verified=false or any non-ready record immediately revokes all cached
// read-only readiness entries for that executable path until a subsequent full
// live handshake succeeds.
func RecordDSHBridgeVerification(v DSHBridgeVerification) {
	if strings.TrimSpace(v.VerifiedAt) == "" {
		v.VerifiedAt = time.Now().UTC().Format(time.RFC3339)
	}
	key := normalizeDSHBridgeBinaryKey(v.BinaryPath)
	if key != "" {
		v.BinaryPath = key
	}
	ver := strings.TrimSpace(v.DSHVersion)
	v.DSHVersion = ver
	dshBridgeVerifyMu.Lock()
	if !v.IsReadOnlyReady() {
		if key != "" {
			for k := range dshBridgeVerifyByKey {
				if k.binaryPath == key {
					delete(dshBridgeVerifyByKey, k)
				}
			}
			dshBridgeVerifyByPath[key] = v
		} else {
			clear(dshBridgeVerifyByKey)
			clear(dshBridgeVerifyByPath)
		}
	} else {
		if key != "" {
			dshBridgeVerifyByPath[key] = v
			if ver != "" {
				dshBridgeVerifyByKey[dshBridgeVerifyKey{binaryPath: key, dshVersion: ver}] = v
			}
		}
	}
	copied := v
	dshBridgeVerifyLatest = &copied
	dshBridgeVerifyMu.Unlock()
}

// RevokeDSHBridgeVerification immediately revokes all in-memory live read-only
// readiness entries for binaryPath after a failed start, probe, initialize, or
// session setup.
func RevokeDSHBridgeVerification(binaryPath, runtimeVersion, reason string) {
	trimmedReason := strings.TrimSpace(reason)
	if trimmedReason == "" {
		trimmedReason = "DeepSeek Harness startup or verification failed"
	}
	RecordDSHBridgeVerification(DSHBridgeVerification{
		BinaryPath:    binaryPath,
		DSHVersion:    strings.TrimSpace(runtimeVersion),
		Verified:      false,
		FailureReason: trimmedReason,
	})
}

// LookupDSHBridgeVerification returns the live bridge verification record for
// binaryPath (or the most recent live verification when binaryPath is empty).
func LookupDSHBridgeVerification(binaryPath string) (DSHBridgeVerification, bool) {
	key := normalizeDSHBridgeBinaryKey(binaryPath)
	dshBridgeVerifyMu.RLock()
	defer dshBridgeVerifyMu.RUnlock()
	if key != "" {
		v, ok := dshBridgeVerifyByPath[key]
		return v, ok
	}
	if dshBridgeVerifyLatest == nil {
		return DSHBridgeVerification{}, false
	}
	return *dshBridgeVerifyLatest, true
}

// LookupDSHBridgeVerificationForVersion returns the live bridge verification
// record strictly scoped to (binaryPath, runtimeVersion). Empty or whitespace
// binaryPath ALWAYS returns false and NEVER falls back to the global latest
// verification record (use LookupDSHBridgeVerification("") solely for
// read-only summary/display views).
func LookupDSHBridgeVerificationForVersion(binaryPath, runtimeVersion string) (DSHBridgeVerification, bool) {
	key := normalizeDSHBridgeBinaryKey(binaryPath)
	if key == "" {
		return DSHBridgeVerification{}, false
	}
	ver := strings.TrimSpace(runtimeVersion)
	dshBridgeVerifyMu.RLock()
	defer dshBridgeVerifyMu.RUnlock()
	if ver != "" {
		v, ok := dshBridgeVerifyByKey[dshBridgeVerifyKey{binaryPath: key, dshVersion: ver}]
		return v, ok
	}
	v, ok := dshBridgeVerifyByPath[key]
	return v, ok
}

// DSHBridgeReadOnlyVerified reports whether @lingerx/dsh-bridge is packaged AND
// has passed live subprocess handshake verification proving protocol version,
// read-only policy activation, and tools/pre-execute interceptor registration.
// Embedded JS presence alone NEVER counts as verified. Passing an empty
// binaryPath is restricted to read-only summary/display checks; preflight gates
// must use DSHBridgeReadOnlyVerifiedForVersion with a concrete executable path.
func DSHBridgeReadOnlyVerified(binaryPath string) (bool, string) {
	if !DSHBridgeAvailable() {
		return false, "embedded @lingerx/dsh-bridge module is unavailable"
	}
	v, ok := LookupDSHBridgeVerification(binaryPath)
	if !ok {
		return false, "DeepSeek Harness read-only bridge handshake has not been verified for this runtime"
	}
	if !v.IsReadOnlyReady() {
		reason := strings.TrimSpace(v.FailureReason)
		if reason == "" {
			reason = "DeepSeek Harness read-only bridge failed live tools/pre-execute registration or protocol version check"
		}
		return false, reason
	}
	return true, ""
}

// DSHBridgeReadOnlyVerifiedForVersion reports whether @lingerx/dsh-bridge is
// packaged AND has passed full live subprocess handshake verification strictly
// for the target (binaryPath, runtimeVersion). Empty or whitespace binaryPath
// ALWAYS fails closed and never borrows a global latest verification record.
func DSHBridgeReadOnlyVerifiedForVersion(binaryPath, runtimeVersion string) (bool, string) {
	if !DSHBridgeAvailable() {
		return false, "embedded @lingerx/dsh-bridge module is unavailable"
	}
	if strings.TrimSpace(binaryPath) == "" {
		return false, "DeepSeek Harness executable path is required to verify read-only bridge readiness"
	}
	v, ok := LookupDSHBridgeVerificationForVersion(binaryPath, runtimeVersion)
	if !ok {
		return false, "DeepSeek Harness read-only bridge handshake has not been verified for this runtime"
	}
	if !v.IsReadOnlyReady() {
		reason := strings.TrimSpace(v.FailureReason)
		if reason == "" {
			reason = "DeepSeek Harness read-only bridge failed live tools/pre-execute registration or protocol version check"
		}
		return false, reason
	}
	return true, ""
}

// ResetDSHBridgeVerificationForTest clears recorded live bridge verification
// state so tests can assert unverified, verified, and revoked transitions
// deterministically.
func ResetDSHBridgeVerificationForTest() {
	dshBridgeVerifyMu.Lock()
	clear(dshBridgeVerifyByPath)
	clear(dshBridgeVerifyByKey)
	dshBridgeVerifyLatest = nil
	dshBridgeVerifyMu.Unlock()
}

// NewDSHBridgeNonce generates a fresh per-subprocess 128-bit hex handshake
// nonce embedded into `--patch` so the parent process can prove a received
// `lingerx/bridge_ready` frame originated from the active subprocess overlay.
func NewDSHBridgeNonce() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

// DSHBridgeAvailable reports whether the embedded @lingerx/dsh-bridge Cordis
// module source is packaged in this Local Computer Daemon binary. Callers must
// NOT treat this alone as proof that read_only_sweep enforcement is active in a
// running DSH subprocess; use DSHBridgeReadOnlyVerified and per-process live
// handshake verification before session/prompt.
func DSHBridgeAvailable() bool {
	return len(embeddedDSHBridgeSource) > 0
}

// DSHBridgeSource returns a defensive copy of the embedded @lingerx/dsh-bridge
// ESM module source.
func DSHBridgeSource() []byte {
	out := make([]byte, len(embeddedDSHBridgeSource))
	copy(out, embeddedDSHBridgeSource)
	return out
}

// WriteDSHBridgeModule atomically writes the embedded @lingerx/dsh-bridge
// module into dir with owner-only permissions and returns its absolute path.
func WriteDSHBridgeModule(dir string) (string, error) {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return "", errors.New("target directory is required to write @lingerx/dsh-bridge")
	}
	if !DSHBridgeAvailable() {
		return "", errors.New("embedded @lingerx/dsh-bridge module is unavailable")
	}
	if err := privatefs.EnsureDir(trimmed); err != nil {
		return "", err
	}
	dst := filepath.Join(filepath.Clean(trimmed), DSHBridgeFileName)
	if err := privatefs.WriteFile(dst, embeddedDSHBridgeSource, false); err != nil {
		return "", err
	}
	return dst, nil
}

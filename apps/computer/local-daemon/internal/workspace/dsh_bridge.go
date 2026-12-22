package workspace

import (
	_ "embed"
	"errors"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// DSHBridgeFileName is the filename of the embedded @lingerx/dsh-bridge
	// Cordis ESM module materialized beside Linger's declarative --patch file.
	DSHBridgeFileName = "lingerx-dsh-bridge.mjs"
	// DSHBridgeModuleEnvKey carries the materialized bridge script path so
	// OS sandboxes can seal it read-only alongside the overlay patch.
	DSHBridgeModuleEnvKey = "LINGER_DSH_BRIDGE_PATH"
	// DSHBridgeReadOnlyEnvKey marks that the declarative overlay patch mounts
	// @lingerx/dsh-bridge with readOnlySweep=true hard enforcement.
	DSHBridgeReadOnlyEnvKey = "LINGER_DSH_READ_ONLY_BRIDGE"
	// DSHProfileNameEnvKey selects the dsh profile to boot (defaults to "acp",
	// or "linger-acp" when managed DeepSeek extensions are enabled).
	DSHProfileNameEnvKey = "LINGER_DSH_PROFILE"
)

//go:embed dsh_bridge.mjs
var embeddedDSHBridgeSource []byte

// DSHBridgeAvailable reports whether the embedded @lingerx/dsh-bridge Cordis
// module is packaged in this Local Computer Daemon binary.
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

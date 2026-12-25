//go:build !windows

package lifecycle

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// RestScriptName is the lightweight POSIX /bin/sh helper installed under
// $XDG_STATE_HOME/linger/herdr-core/ for Tier 2 idle shell replacement.
const RestScriptName = "linger-rest.sh"

// RestShellCommand describes the Tier 2 lightweight /bin/sh invocation.
type RestShellCommand struct {
	ScriptPath string
	Argv       []string
	Env        map[string]string
}

func computeRestBeaconHMAC(key []byte, paneAddr, state, nonce string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte("osc7577\x00"))
	_, _ = mac.Write([]byte(paneAddr))
	_, _ = mac.Write([]byte("\x00"))
	_, _ = mac.Write([]byte(state))
	_, _ = mac.Write([]byte("\x00"))
	_, _ = mac.Write([]byte(nonce))
	return hex.EncodeToString(mac.Sum(nil))
}

func verifyRestBeaconHMAC(key []byte, paneAddr, state, nonce, macHex string) bool {
	provided, err := hex.DecodeString(strings.ToLower(strings.TrimSpace(macHex)))
	if err != nil || len(provided) != sha256.Size {
		return false
	}
	expectedHex := computeRestBeaconHMAC(key, paneAddr, state, nonce)
	expected, err := hex.DecodeString(expectedHex)
	if err != nil {
		return false
	}
	return hmac.Equal(provided, expected)
}

func extractOSC7577Body(raw string) (string, bool) {
	const prefix = "\x1b]7577;"
	idx := strings.Index(raw, prefix)
	if idx < 0 {
		return "", false
	}
	rest := raw[idx+len(prefix):]
	for i := 0; i < len(rest); i++ {
		if rest[i] == 0x07 {
			return rest[:i], true
		}
		if rest[i] == 0x1b && i+1 < len(rest) && rest[i+1] == '\\' {
			return rest[:i], true
		}
		if rest[i] == '\n' || rest[i] == '\r' {
			return "", false
		}
	}
	return "", false
}

func parseOSC7577Fields(body string) map[string]string {
	out := make(map[string]string, 4)
	for _, part := range strings.Split(body, ";") {
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			continue
		}
		out[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return out
}

// POSIXShellQuote wraps raw in POSIX single quotes, escaping embedded single
// quotes as '\”. Returns ("", false) if raw contains NUL or CR/LF characters.
func POSIXShellQuote(raw string) (string, bool) {
	if raw == "" || strings.ContainsAny(raw, "\x00\r\n") {
		return "", false
	}
	return "'" + strings.ReplaceAll(raw, "'", `'\''`) + "'", true
}

// EnsureRestScript writes the lightweight POSIX /bin/sh linger-rest.sh helper
// atomically under stateDir with mode 0700.
func EnsureRestScript(stateDir string) (string, error) {
	if strings.TrimSpace(stateDir) == "" || strings.ContainsAny(stateDir, "\x00\r\n") {
		return "", errors.New("stateDir is required and must not contain control characters")
	}
	scriptPath := filepath.Join(stateDir, RestScriptName)
	content := `#!/bin/sh
# Lightweight Tier 2 idle rest shell (~2 MB RSS) for Linger herdr-core.
# Emits a per-pane HMAC-SHA256-authenticated OSC 7577 beacon and waits for wake.
set -eu
PANE="${LINGER_REST_PANE:-}"
REST_BEACON="${LINGER_REST_BEACON:-}"
WAKE_BEACON="${LINGER_WAKE_BEACON:-}"
if [ -n "$REST_BEACON" ]; then
  printf '%s' "$REST_BEACON"
fi
trap 'if [ -n "$WAKE_BEACON" ]; then printf "%s" "$WAKE_BEACON"; fi; exit 0' INT TERM HUP USR1
while IFS= read -r _line; do
  if [ -n "$WAKE_BEACON" ]; then
    printf '%s' "$WAKE_BEACON"
  fi
  exit 0
done
`
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(stateDir, ".linger-rest-*.sh")
	if err != nil {
		return "", err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0700); err != nil {
		_ = tmp.Close()
		return "", err
	}
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(tmpName, scriptPath); err != nil {
		return "", err
	}
	cleanup = false
	return scriptPath, nil
}

// PrepareRestShellCommand prepares a Tier 2 /bin/sh linger-rest.sh command with
// freshly signed per-pane resting and waking OSC 7577 beacons.
func (m *SleepManager) PrepareRestShellCommand(paneAddr string) (RestShellCommand, error) {
	if m == nil {
		return RestShellCommand{}, errors.New("sleep manager is nil")
	}
	scriptPath, err := EnsureRestScript(m.stateDir)
	if err != nil {
		return RestShellCommand{}, err
	}
	restBeacon, err := m.SignRestBeacon(paneAddr, "resting", "")
	if err != nil {
		return RestShellCommand{}, err
	}
	wakeBeacon, err := m.SignRestBeacon(paneAddr, "waking", "")
	if err != nil {
		return RestShellCommand{}, err
	}
	return RestShellCommand{
		ScriptPath: scriptPath,
		Argv:       []string{"/bin/sh", scriptPath},
		Env: map[string]string{
			"LINGER_REST_PANE":   paneAddr,
			"LINGER_REST_BEACON": restBeacon,
			"LINGER_WAKE_BEACON": wakeBeacon,
		},
	}, nil
}

// RestShellExecLine returns a POSIX-single-quoted shell command line replacing
// an idle shell with linger-rest.sh via exec, immune to $() and backtick expansion.
func RestShellExecLine(cmd RestShellCommand) string {
	quoted, ok := POSIXShellQuote(cmd.ScriptPath)
	if !ok {
		return ""
	}
	return fmt.Sprintf("exec /bin/sh %s", quoted)
}

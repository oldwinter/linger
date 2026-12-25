//go:build windows

package lifecycle

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
)

// RestScriptName is the POSIX rest script filename (unused on Windows).
const RestScriptName = "linger-rest.sh"

// RestShellCommand describes a Tier 2 rest-shell invocation (unsupported on Windows).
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

// POSIXShellQuote wraps raw in POSIX single quotes, rejecting NUL and CR/LF.
func POSIXShellQuote(raw string) (string, bool) {
	if raw == "" || strings.ContainsAny(raw, "\x00\r\n") {
		return "", false
	}
	return "'" + strings.ReplaceAll(raw, "'", `'\''`) + "'", true
}

// EnsureRestScript returns an unsupported error on Windows where POSIX /bin/sh
// rest-shell replacement is not used.
func EnsureRestScript(_ string) (string, error) {
	return "", errors.New("rest shell is only supported on Unix platforms")
}

// PrepareRestShellCommand returns an unsupported error on Windows.
func (m *SleepManager) PrepareRestShellCommand(_ string) (RestShellCommand, error) {
	return RestShellCommand{}, errors.New("rest shell is only supported on Unix platforms")
}

// RestShellExecLine returns an empty string on Windows.
func RestShellExecLine(_ RestShellCommand) string {
	return ""
}

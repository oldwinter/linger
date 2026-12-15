package corebridge

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// validateSafePathID validates a CoreBridge resource identifier before demo or
// HTTP dispatch so dot-segment traversal ("." / ".."), path separators,
// percent-encoding, whitespace, NUL bytes, and control characters are rejected
// with INVALID_PAYLOAD.
func validateSafePathID(field, raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("corebridge: invalid %s: malformed UTF-8", field)
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", fmt.Errorf("corebridge: invalid %s: control byte rejected", field)
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("corebridge: %s is required", field)
	}
	if trimmed == "." || trimmed == ".." {
		return "", fmt.Errorf("corebridge: invalid %s: dot segment rejected", field)
	}
	if strings.ContainsAny(trimmed, "/\\%?#\x00") {
		return "", fmt.Errorf("corebridge: invalid %s: reserved path character rejected", field)
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", fmt.Errorf("corebridge: invalid %s: whitespace or control rune rejected", field)
		}
	}
	return trimmed, nil
}

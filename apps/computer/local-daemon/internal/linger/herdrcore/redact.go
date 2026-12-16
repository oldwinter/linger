package herdrcore

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// maxTailBytes keeps a terminal tail comfortably within the Runner Gateway payload budget.
const maxTailBytes = 6000

// RedactSecrets strips ANSI terminal escape sequences and removes obvious secret
// values and private keys from text without truncating from the front, suitable
// for bounded single-value fields such as OSC 7501 status messages and terminal
// titles.
func RedactSecrets(text string) string {
	return strings.TrimRight(redact.Text(stripANSI(text)), " \t\r\n")
}

// Redact strips ANSI terminal escape sequences, removes obvious secret values
// and private keys from terminal text, and bounds the retained tail to
// maxTailBytes on a UTF-8 line boundary.
func Redact(text string) string {
	tail, _ := redactTail(text)
	return tail
}

func redactTail(text string) (string, bool) {
	clean := RedactSecrets(text)
	return redact.Tail(clean, maxTailBytes), len(clean) > maxTailBytes
}

// stripANSI removes ANSI CSI/SGR, OSC, DCS/SOS/PM/APC, and 2-byte ESC sequences
// (including 8-bit C1 CSI U+009B) before credential scanning so terminal color or
// cursor formatting cannot split or mask secret tokens.
func stripANSI(input string) string {
	if strings.IndexByte(input, 0x1b) < 0 && !strings.Contains(input, "\u009b") {
		return input
	}
	var out strings.Builder
	out.Grow(len(input))
	for i := 0; i < len(input); {
		if input[i] == 0x1b {
			i = skipESCSequence(input, i)
			continue
		}
		// 8-bit C1 CSI encoded in UTF-8 as 0xC2 0x9B.
		if input[i] == 0xc2 && i+1 < len(input) && input[i+1] == 0x9b {
			i = skipCSIBody(input, i+2)
			continue
		}
		out.WriteByte(input[i])
		i++
	}
	return out.String()
}

func skipESCSequence(s string, start int) int {
	i := start + 1
	if i >= len(s) {
		return i
	}
	switch s[i] {
	case '[':
		return skipCSIBody(s, i+1)
	case ']', 'P', 'X', '^', '_':
		return skipStringTerminatedSequence(s, i+1)
	case '(', ')', '*', '+', '-', '.', '/':
		// G0-G3 character set designators consume one final byte when present.
		if i+1 < len(s) {
			return i + 2
		}
		return i + 1
	default:
		// Standard ESC intermediate bytes (0x20-0x2F) followed by final byte (0x30-0x7E).
		for i < len(s) && s[i] >= 0x20 && s[i] <= 0x2f {
			i++
		}
		if i < len(s) && s[i] >= 0x30 && s[i] <= 0x7e {
			return i + 1
		}
		return i
	}
}

func skipCSIBody(s string, i int) int {
	for i < len(s) && s[i] >= 0x30 && s[i] <= 0x3f {
		i++
	}
	for i < len(s) && s[i] >= 0x20 && s[i] <= 0x2f {
		i++
	}
	if i < len(s) && s[i] >= 0x40 && s[i] <= 0x7e {
		return i + 1
	}
	return i
}

func skipStringTerminatedSequence(s string, i int) int {
	for i < len(s) {
		if s[i] == 0x07 {
			return i + 1
		}
		if s[i] == 0x1b && i+1 < len(s) && s[i+1] == '\\' {
			return i + 2
		}
		// 8-bit C1 ST encoded in UTF-8 as 0xC2 0x9C.
		if s[i] == 0xc2 && i+1 < len(s) && s[i+1] == 0x9c {
			return i + 2
		}
		// Never let an unterminated OSC/DCS sequence swallow subsequent lines.
		if s[i] == '\n' {
			return i
		}
		i++
	}
	return i
}

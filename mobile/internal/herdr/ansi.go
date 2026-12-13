package herdr

// SanitizeTerminalText strips ANSI/VT escape sequences (CSI, OSC, DCS, and
// two-byte ESC codes) and normalizes carriage returns while preserving UTF-8
// runes, tabs, and newlines for readable monospace rendering on mobile.
func SanitizeTerminalText(raw string) string {
	if raw == "" {
		return ""
	}
	out := make([]byte, 0, len(raw))
	lineStart := 0

	n := len(raw)
	for i := 0; i < n; {
		b := raw[i]
		if b == 0x1b {
			i = skipEscapeSequence(raw, i)
			continue
		}
		if b == '\r' {
			if i+1 < n && raw[i+1] == '\n' {
				out = append(out, '\n')
				lineStart = len(out)
				i += 2
				continue
			}
			// Standalone CR overwrites the current line in O(1) without reallocating
			// prior scrollback (e.g. spinner/progress bar updates).
			out = out[:lineStart]
			i++
			continue
		}
		if b == '\n' {
			out = append(out, '\n')
			lineStart = len(out)
			i++
			continue
		}
		// Drop non-printable C0 control bytes except newline and tab.
		if b < 0x20 && b != '\t' {
			i++
			continue
		}
		if b == 0x7f {
			i++
			continue
		}
		out = append(out, b)
		i++
	}
	return string(out)
}

func skipEscapeSequence(s string, start int) int {
	n := len(s)
	if start+1 >= n {
		return n
	}
	next := s[start+1]
	switch next {
	case '[':
		// CSI: ESC [ params intermediates final(0x40..0x7E)
		i := start + 2
		for i < n {
			c := s[i]
			i++
			if c >= 0x40 && c <= 0x7e {
				return i
			}
		}
		return n
	case ']', 'P', '^', '_':
		// OSC / DCS / PM / APC: terminated by BEL (0x07) or ST (ESC \)
		i := start + 2
		for i < n {
			if s[i] == 0x07 {
				return i + 1
			}
			if s[i] == 0x1b && i+1 < n && s[i+1] == '\\' {
				return i + 2
			}
			i++
		}
		return n
	case '(', ')', '*', '+':
		// Character set designation: ESC ( X
		if start+3 <= n {
			return start + 3
		}
		return n
	default:
		// Standard 2-byte ESC sequence.
		return start + 2
	}
}

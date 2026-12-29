package storagemanager

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxDropPromptFieldRunes        = 512
	maxDropPromptSHA256Runes       = 128
	maxDropPromptSanitizeFixedPass = 8
)

var reDropPromptFenceTag = regexp.MustCompile(
	`(?i)[<\x{ff1c}\x{fe64}][\s\p{Z}]*(?:[/\x{ff0f}\x{2044}\x{2215}][\s\p{Z}]*)?external_untrusted_files(?:[^<\x{ff1c}\x{fe64}>\x{ff1e}\x{fe65}]*[>\x{ff1e}\x{fe65}])?`,
)

func isDropPromptOpenAngle(r rune) bool {
	return r == '<' || r == '\uFF1C' || r == '\uFE64'
}

func isDropPromptCloseAngle(r rune) bool {
	return r == '>' || r == '\uFF1E' || r == '\uFE65'
}

func escapeAllDropAngleBrackets(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		switch {
		case isDropPromptOpenAngle(r):
			b.WriteString("&lt;")
		case isDropPromptCloseAngle(r):
			b.WriteString("&gt;")
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// sanitizeDropPromptUntrustedField neutralizes untrusted drop metadata so it
// stays single-line, strips BiDi/format and control characters, escapes all
// ASCII and compatibility angle brackets, and caps output length without
// breaking escape tokens or fixed-point idempotency.
func sanitizeDropPromptUntrustedField(raw string, maxRunes int) string {
	return sanitizeDropPromptField(raw, maxRunes, false)
}

// sanitizeDropPromptToken applies the same fence-hardening sanitization as
// sanitizeDropPromptUntrustedField and also strips whitespace so token fields
// such as SHA-256 digests stay single-token on one line.
func sanitizeDropPromptToken(raw string, maxRunes int) string {
	return sanitizeDropPromptField(raw, maxRunes, true)
}

func sanitizeDropPromptField(raw string, maxRunes int, stripSpace bool) string {
	if raw == "" {
		return ""
	}
	if maxRunes <= 0 {
		maxRunes = maxDropPromptFieldRunes
	}
	var b strings.Builder
	b.Grow(min(len(raw), maxRunes*4))
	outRunes := 0
	ellipsisBudget := 3
	if maxRunes <= ellipsisBudget {
		ellipsisBudget = 0
	}
	safeLimit := maxRunes - ellipsisBudget
	safeByteLen := 0

	for len(raw) > 0 {
		r, size := utf8.DecodeRuneInString(raw)
		raw = raw[size:]
		if r == utf8.RuneError && size == 1 {
			continue
		}
		if unicode.Is(unicode.Cf, r) {
			continue
		}

		var piece string
		var pieceRunes int
		switch {
		case r == '\r' || r == '\n' || r == '\t' || r == '\u2028' || r == '\u2029':
			if stripSpace {
				continue
			}
			piece = " "
			pieceRunes = 1
		case unicode.IsControl(r):
			continue
		case stripSpace && unicode.IsSpace(r):
			continue
		case isDropPromptOpenAngle(r):
			piece = "&lt;"
			pieceRunes = 4
		case isDropPromptCloseAngle(r):
			piece = "&gt;"
			pieceRunes = 4
		default:
			pieceRunes = 1
		}

		// Truncate only at a complete piece boundary that leaves room for "..."
		// so escape tokens are never split and re-sanitizing is a fixed point.
		if outRunes+pieceRunes > maxRunes {
			if ellipsisBudget > 0 {
				return b.String()[:safeByteLen] + "..."
			}
			return b.String()
		}
		if piece != "" {
			b.WriteString(piece)
		} else {
			b.WriteRune(r)
		}
		outRunes += pieceRunes
		if outRunes <= safeLimit {
			safeByteLen = b.Len()
		}
	}

	return b.String()
}

// sanitizeDropPromptInstructions preserves trusted Markdown formatting while
// stripping BiDi/format and unsafe control characters and neutralizing any
// embedded <external_untrusted_files> or </external_untrusted_files> tags to a
// fixed point so the prompt envelope retains strictly one fence pair.
func sanitizeDropPromptInstructions(raw string) string {
	if raw == "" {
		return ""
	}
	var cleaned strings.Builder
	cleaned.Grow(len(raw))
	for i := 0; i < len(raw); {
		r, size := utf8.DecodeRuneInString(raw[i:])
		i += size
		if r == utf8.RuneError && size == 1 {
			continue
		}
		if unicode.Is(unicode.Cf, r) {
			continue
		}
		switch {
		case r == '\r':
			if i < len(raw) && raw[i] == '\n' {
				i++
			}
			cleaned.WriteByte('\n')
		case r == '\u2028' || r == '\u2029':
			cleaned.WriteByte('\n')
		case r == '\n' || r == '\t':
			cleaned.WriteRune(r)
		case unicode.IsControl(r):
			continue
		default:
			cleaned.WriteRune(r)
		}
	}

	cur := cleaned.String()
	for range maxDropPromptSanitizeFixedPass {
		next := reDropPromptFenceTag.ReplaceAllStringFunc(cur, escapeAllDropAngleBrackets)
		if next == cur {
			break
		}
		cur = next
	}
	if reDropPromptFenceTag.MatchString(cur) {
		return escapeAllDropAngleBrackets(cur)
	}
	return cur
}

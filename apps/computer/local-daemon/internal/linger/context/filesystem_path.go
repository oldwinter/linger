package lingercontext

import (
	"errors"
	"strings"
	"unicode"
)

// asciiToUpper folds only ASCII lowercase bytes ('a'..'z') to uppercase so
// non-ASCII Unicode letters such as Turkish dotless i (U+0131) never alias
// reserved ASCII Windows DOS device names.
func asciiToUpper(s string) string {
	var b strings.Builder
	for i := range len(s) {
		c := s[i]
		if c >= 'a' && c <= 'z' {
			if b.Len() == 0 {
				b.Grow(len(s))
				b.WriteString(s[:i])
			}
			b.WriteByte(c - ('a' - 'A'))
		} else if b.Len() > 0 {
			b.WriteByte(c)
		}
	}
	if b.Len() == 0 {
		return s
	}
	return b.String()
}

// isWindowsReservedDeviceName reports whether a path segment matches a
// reserved Windows DOS device name (CON, PRN, AUX, NUL, CONIN, CONOUT,
// CONIN$, CONOUT$, COM0-COM9, LPT0-LPT9, including Win32 superscript digits
// 1-3), bare or with extensions, colons, or trailing ASCII spaces/dots before
// the stem.
func isWindowsReservedDeviceName(segment string) bool {
	trimmed := strings.TrimRight(strings.TrimSpace(segment), ". ")
	if trimmed == "" {
		return false
	}
	stem, _, _ := strings.Cut(trimmed, ".")
	stem, _, _ = strings.Cut(stem, ":")
	stem = strings.TrimRight(stem, " ")
	upper := asciiToUpper(stem)
	switch upper {
	case "CON", "PRN", "AUX", "NUL", "CONIN", "CONOUT", "CONIN$", "CONOUT$":
		return true
	}
	runes := []rune(upper)
	if len(runes) == 4 && (strings.HasPrefix(upper, "COM") || strings.HasPrefix(upper, "LPT")) {
		d := runes[3]
		return (d >= '0' && d <= '9') || d == '\u00b9' || d == '\u00b2' || d == '\u00b3'
	}
	return false
}

// validateWindowsRelativePath checks that every slash-separated segment of a
// relative Context path is representable on Windows and does not resolve to a
// reserved Win32 DOS device name.
func validateWindowsRelativePath(relative string) error {
	for _, segment := range strings.Split(relative, "/") {
		if segment == "" || segment == "." || segment == ".." ||
			strings.TrimRight(segment, ". ") != segment ||
			strings.ContainsAny(segment, `<>:"\|?*`) ||
			strings.IndexFunc(segment, unicode.IsControl) >= 0 {
			return errors.New("Context path is not representable on Windows")
		}
		if isWindowsReservedDeviceName(segment) {
			return errors.New("Context path uses a reserved Windows name")
		}
	}
	return nil
}

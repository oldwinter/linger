package permission

import (
	"strings"
	"unicode"
)

func trimCuaWrappingQuotesAndSpace(raw string) string {
	s := strings.TrimSpace(raw)
	for {
		next := strings.Trim(strings.TrimSpace(s), `"'`)
		if next == s {
			return s
		}
		s = next
	}
}

func trimWin32TrailingDotsAndSpace(s string) string {
	return strings.TrimRightFunc(s, func(r rune) bool {
		return r == '.' || unicode.IsSpace(r)
	})
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// ExtractWindowsShellAppsFolderAUMID extracts the AUMID from a Windows
// shell:AppsFolder\<AUMID> or AppsFolder CLSID GUID launch target, or returns "".
func ExtractWindowsShellAppsFolderAUMID(raw string) string {
	s := trimCuaWrappingQuotesAndSpace(raw)
	if s == "" {
		return ""
	}
	var rest string
	for _, prefix := range []string{
		"shell:appsfolder",
		"shell:::{4234d49b-0245-4df3-b780-3893943456e1}",
	} {
		if len(s) > len(prefix)+1 && strings.EqualFold(s[:len(prefix)], prefix) {
			sep := s[len(prefix)]
			if sep == '\\' || sep == '/' {
				rest = s[len(prefix)+1:]
				break
			}
		}
	}
	if rest == "" {
		return ""
	}
	rest = trimCuaWrappingQuotesAndSpace(rest)
	rest = strings.TrimLeft(rest, `\/`)
	if colon := strings.IndexByte(rest, ':'); colon >= 0 {
		rest = rest[:colon]
	}
	return strings.TrimSpace(trimWin32TrailingDotsAndSpace(rest))
}

// NormalizeWindowsAppPathBase normalizes a Windows executable path, UNC path,
// drive-relative path, quoted path, NTFS Alternate Data Stream reference, or
// bare process name into its canonical Win32 basename without trailing Win32
// dots/spaces or ADS suffixes.
func NormalizeWindowsAppPathBase(raw string) string {
	s := trimCuaWrappingQuotesAndSpace(raw)
	if s == "" {
		return ""
	}
	if aumid := ExtractWindowsShellAppsFolderAUMID(s); aumid != "" {
		return aumid
	}
	normalized := strings.ReplaceAll(s, `\`, "/")
	normalized = strings.TrimRight(normalized, "/")
	if normalized == "" {
		return ""
	}
	base := normalized
	if idx := strings.LastIndex(normalized, "/"); idx >= 0 {
		base = normalized[idx+1:]
	} else if len(base) >= 2 && isASCIIAlpha(base[0]) && base[1] == ':' {
		// Handle drive-relative paths like "C:1Password.exe" without stripping
		// the drive letter as an ADS colon.
		base = base[2:]
	}
	base = trimCuaWrappingQuotesAndSpace(base)
	// Strip NTFS Alternate Data Stream suffixes (e.g. "1Password.exe::$DATA").
	if colon := strings.IndexByte(base, ':'); colon >= 0 {
		base = base[:colon]
	}
	return strings.TrimSpace(trimWin32TrailingDotsAndSpace(base))
}

func normalizeAUMIDCandidate(raw string) string {
	if extracted := ExtractWindowsShellAppsFolderAUMID(raw); extracted != "" {
		return strings.ToLower(extracted)
	}
	s := trimWin32TrailingDotsAndSpace(trimCuaWrappingQuotesAndSpace(raw))
	return strings.ToLower(strings.TrimSpace(s))
}

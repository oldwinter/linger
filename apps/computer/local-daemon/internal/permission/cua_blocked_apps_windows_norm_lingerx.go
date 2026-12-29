package permission

import (
	"net/url"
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

func isASCIIDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

var cuaAppExecutableSuffixes = []string{
	".appref-ms",
	".desktop",
	".exe",
	".app",
	".lnk",
	".url",
	".com",
	".scr",
	".pif",
	".bat",
	".cmd",
	".msi",
	".vbs",
	".vbe",
	".ps1",
	".hta",
	".wsf",
	".wsh",
	".js",
	".jse",
}

func stripAppSuffixNormalized(lower string) string {
	s := trimWin32TrailingDotsAndSpace(strings.ToLower(trimCuaWrappingQuotesAndSpace(lower)))
	for {
		stripped := false
		for _, suffix := range cuaAppExecutableSuffixes {
			if strings.HasSuffix(s, suffix) {
				s = trimWin32TrailingDotsAndSpace(strings.TrimSuffix(s, suffix))
				stripped = true
				break
			}
		}
		if !stripped {
			return strings.TrimSpace(s)
		}
	}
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

func isValidWindowsURIScheme(scheme string) bool {
	if len(scheme) < 2 {
		return false
	}
	if !isASCIIAlpha(scheme[0]) && !isASCIIDigit(scheme[0]) {
		return false
	}
	hasAlpha := false
	for i := 0; i < len(scheme); i++ {
		b := scheme[i]
		switch {
		case isASCIIAlpha(b):
			hasAlpha = true
		case isASCIIDigit(b), b == '+', b == '-', b == '.':
		default:
			return false
		}
	}
	return hasAlpha
}

func isExcludedGenericURIScheme(lowerScheme string) bool {
	switch lowerScheme {
	case "http", "https", "file", "about", "data", "mailto",
		"ws", "wss", "ftp", "ftps", "blob", "javascript", "vbscript", "shell", "urn", "tel":
		return true
	default:
		return false
	}
}

// IsGenericWebURI reports whether raw is an http://, https://, about:, data:,
// or mailto: URI whose authority/host should not be treated as a Windows binary.
func IsGenericWebURI(raw string) bool {
	s := strings.ToLower(trimCuaWrappingQuotesAndSpace(raw))
	return strings.HasPrefix(s, "http://") ||
		strings.HasPrefix(s, "https://") ||
		strings.HasPrefix(s, "about:") ||
		strings.HasPrefix(s, "data:") ||
		strings.HasPrefix(s, "mailto:")
}

// ExtractGenericWebURIExeBase inspects an http(s) URI path (ignoring the host)
// and returns the basename only when the path explicitly ends with a Windows
// executable or shortcut extension.
func ExtractGenericWebURIExeBase(raw string) string {
	s := trimCuaWrappingQuotesAndSpace(raw)
	low := strings.ToLower(s)
	if !strings.HasPrefix(low, "http://") && !strings.HasPrefix(low, "https://") {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || strings.TrimSpace(u.Path) == "" {
		return ""
	}
	base := NormalizeWindowsAppPathBase(u.Path)
	if base == "" {
		return ""
	}
	lowBase := strings.ToLower(base)
	for _, suffix := range []string{
		".exe", ".lnk", ".url", ".appref-ms", ".com", ".scr", ".pif", ".bat", ".cmd", ".msi",
		".vbs", ".vbe", ".ps1", ".hta", ".wsf", ".wsh", ".js", ".jse",
	} {
		if strings.HasSuffix(lowBase, suffix) {
			return base
		}
	}
	return ""
}

// ExtractWindowsFileURIPath decodes a file:// URI into its local or UNC path,
// or returns "" when raw is not a file URI.
func ExtractWindowsFileURIPath(raw string) string {
	s := trimCuaWrappingQuotesAndSpace(raw)
	if len(s) < 7 || !strings.EqualFold(s[:7], "file://") {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	pathVal := u.Path
	if unescaped, unescErr := url.PathUnescape(pathVal); unescErr == nil {
		pathVal = unescaped
	}
	if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
		return `\\` + u.Host + strings.ReplaceAll(pathVal, "/", `\`)
	}
	if len(pathVal) >= 3 && pathVal[0] == '/' && isASCIIAlpha(pathVal[1]) && pathVal[2] == ':' {
		pathVal = pathVal[1:]
	}
	return strings.TrimSpace(pathVal)
}

// ExtractWindowsCustomURIScheme extracts a non-generic application protocol
// scheme from URIs such as "1password://open" or "ms-settings:about", or
// returns "" for generic web schemes, file URIs, drive paths, and NTFS ADS.
func ExtractWindowsCustomURIScheme(raw string) string {
	s := trimCuaWrappingQuotesAndSpace(raw)
	if s == "" || ExtractWindowsShellAppsFolderAUMID(s) != "" {
		return ""
	}
	if scheme, _, ok := strings.Cut(s, "://"); ok {
		if !isValidWindowsURIScheme(scheme) {
			return ""
		}
		lowerScheme := strings.ToLower(scheme)
		if isExcludedGenericURIScheme(lowerScheme) {
			return ""
		}
		return lowerScheme
	}
	colon := strings.IndexByte(s, ':')
	if colon < 2 {
		return ""
	}
	scheme := s[:colon]
	// Reject path prefixes, NTFS ADS ("1Password.exe::$DATA"), and dotted names.
	if strings.ContainsAny(scheme, `/\. `) || !isValidWindowsURIScheme(scheme) {
		return ""
	}
	lowerScheme := strings.ToLower(scheme)
	if isExcludedGenericURIScheme(lowerScheme) {
		return ""
	}
	return lowerScheme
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
	if filePath := ExtractWindowsFileURIPath(s); filePath != "" {
		s = filePath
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

func isValidWindows83Char(b byte) bool {
	if isASCIIAlpha(b) || isASCIIDigit(b) {
		return true
	}
	switch b {
	case '$', '%', '\'', '-', '_', '@', '!', '(', ')', '{', '}', '^', '#', '&':
		return true
	default:
		return false
	}
}

func parseWindows83ShortStem(stem string) (prefix string, maxPrefixLen int, ok bool) {
	idx := strings.LastIndexByte(stem, '~')
	if idx < 1 || idx+1 >= len(stem) {
		return "", 0, false
	}
	prefix = stem[:idx]
	digits := stem[idx+1:]
	if len(digits) < 1 || len(digits) > 4 || len(prefix) > 6 || len(prefix)+1+len(digits) > 8 {
		return "", 0, false
	}
	nonZero := false
	for i := 0; i < len(digits); i++ {
		if !isASCIIDigit(digits[i]) {
			return "", 0, false
		}
		if digits[i] != '0' {
			nonZero = true
		}
	}
	if !nonZero {
		return "", 0, false
	}
	hasAlphaNum := false
	for i := 0; i < len(prefix); i++ {
		b := prefix[i]
		if !isValidWindows83Char(b) {
			return "", 0, false
		}
		if isASCIIAlpha(b) || isASCIIDigit(b) {
			hasAlphaNum = true
		}
	}
	if !hasAlphaNum {
		return "", 0, false
	}
	return prefix, 8 - 1 - len(digits), true
}

func normalizeWindows83Stem(stem string) (clean string, hadStripped bool) {
	var b strings.Builder
	b.Grow(len(stem))
	for i := 0; i < len(stem); i++ {
		ch := stem[i]
		if ch >= 'A' && ch <= 'Z' {
			ch += 'a' - 'A'
		}
		if isValidWindows83Char(ch) {
			b.WriteByte(ch)
		} else {
			hadStripped = true
		}
	}
	return b.String(), hadStripped
}

func matchesWindows83ShortName(patStem, candStem string) bool {
	prefix, maxPrefixLen, ok := parseWindows83ShortStem(candStem)
	if !ok {
		return false
	}
	patClean, hadStripped := normalizeWindows83Stem(patStem)
	if patClean == "" {
		return false
	}
	if len(prefix) == maxPrefixLen {
		return (len(patClean) > maxPrefixLen || hadStripped) && strings.HasPrefix(patClean, prefix)
	}
	return hadStripped && patClean == prefix
}

func matchesWindowsProcessNameCandidate(patNorm, patStem, cand string) bool {
	if strings.TrimSpace(cand) == "" {
		return false
	}
	if IsGenericWebURI(cand) {
		exeBase := strings.ToLower(ExtractGenericWebURIExeBase(cand))
		if exeBase == "" {
			return false
		}
		exeStem := stripAppSuffix(exeBase)
		return exeBase == patNorm || exeStem == patStem || matchesWindows83ShortName(patStem, exeStem)
	}
	if filePath := ExtractWindowsFileURIPath(cand); filePath != "" {
		if matchesWindowsProcessNameCandidate(patNorm, patStem, filePath) {
			return true
		}
	}
	if scheme := ExtractWindowsCustomURIScheme(cand); scheme != "" {
		if scheme == patNorm || stripAppSuffix(scheme) == patStem {
			return true
		}
	}
	cTrim := strings.ToLower(strings.TrimSpace(trimWin32TrailingDotsAndSpace(trimCuaWrappingQuotesAndSpace(cand))))
	if cTrim != "" {
		cStem := stripAppSuffix(cTrim)
		if cTrim == patNorm || cStem == patStem || matchesWindows83ShortName(patStem, cStem) {
			return true
		}
	}
	if base := strings.ToLower(NormalizeWindowsAppPathBase(cand)); base != "" && base != cTrim {
		bStem := stripAppSuffix(base)
		if base == patNorm || bStem == patStem || matchesWindows83ShortName(patStem, bStem) {
			return true
		}
	}
	return false
}

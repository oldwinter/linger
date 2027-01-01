package localskills

import (
	"errors"
	"path"
	"path/filepath"
	"strings"
	"unicode"
)

// windowsIllegalFilenameChars lists the ASCII characters disallowed in Windows
// filenames and path segments (including NTFS ADS separator ':' and both path
// separators '/' and '\').
const windowsIllegalFilenameChars = "<>:\"/\\|?*"

// hasWindowsIllegalFilenameChar reports whether a single path segment contains
// any character disallowed in Windows filenames (< > : " / \ | ? *) or any
// Unicode control character (ASCII 0x00..0x1f, 0x7f, and C1 controls).
func hasWindowsIllegalFilenameChar(seg string) bool {
	return strings.ContainsAny(seg, windowsIllegalFilenameChars) || strings.IndexFunc(seg, unicode.IsControl) >= 0
}

// isUnsafeSkillPathSegment reports whether a single path segment is unsafe
// across platforms due to empty/dot traversal names, Windows-illegal filename
// characters, Unicode control characters, trailing ASCII spaces or dots, or
// reserved Windows DOS device names.
func isUnsafeSkillPathSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return true
	}
	return hasWindowsIllegalFilenameChar(seg) || hasWin32TrailingSpaceOrDotSegment(seg) || isWindowsReservedDeviceName(seg)
}

// hasWindowsIllegalFilenameCharInRelPath checks every OS-separated segment in a
// relative path for Windows-illegal filename characters (including literal '\'
// on Unix and literal '/' on Windows) and Unicode control characters.
func hasWindowsIllegalFilenameCharInRelPath(rel string) bool {
	for _, seg := range strings.Split(rel, string(filepath.Separator)) {
		if hasWindowsIllegalFilenameChar(seg) {
			return true
		}
	}
	return false
}

// hasUnsafeSkillPathInRelPath checks every segment of a relative Skill path for
// trailing ASCII spaces/dots, reserved Windows DOS device names,
// Windows-illegal filename characters, or Unicode control characters.
func hasUnsafeSkillPathInRelPath(rel string) bool {
	return hasWin32TrailingSpaceOrDotInPath(rel) || hasWindowsReservedDeviceNameInPath(rel) || hasWindowsIllegalFilenameCharInRelPath(rel)
}

func hasWin32DrivePrefix(s string) bool {
	return len(s) >= 2 && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z')) && s[1] == ':'
}

// hasWin32TrailingSpaceOrDotSegment reports whether a single path segment ends
// in an ASCII space or dot (excluding exact "." and ".."). Win32 non-extended
// APIs strip trailing spaces and dots on the final segment, allowing a literal
// `\\?\...\sub ` or `\\?\...\sub.` entry to alias a harmless sibling `sub`.
func hasWin32TrailingSpaceOrDotSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	return strings.TrimRight(seg, " .") != seg
}

// hasWin32TrailingSpaceOrDotInPath checks every raw segment in a path (split on
// both '/' and '\' before path cleaning) for trailing ASCII spaces or dots.
func hasWin32TrailingSpaceOrDotInPath(raw string) bool {
	rest := strings.ReplaceAll(raw, "/", `\`)
	if strings.HasPrefix(rest, `\\?\`) {
		rest = rest[4:]
		if len(rest) >= 4 && strings.EqualFold(rest[:4], `UNC\`) {
			rest = rest[4:]
		}
	}
	if hasWin32DrivePrefix(rest) {
		rest = rest[2:]
	}
	for _, seg := range strings.Split(rest, `\`) {
		if hasWin32TrailingSpaceOrDotSegment(seg) {
			return true
		}
	}
	return false
}

// isWindowsReservedDeviceName reports whether a path segment matches a
// reserved Windows DOS device name (CON, PRN, AUX, NUL, CONIN, CONOUT,
// CONIN$, CONOUT$, COM0-COM9, LPT0-LPT9, and superscript COM/LPT digits
// U+00B9..U+00B3), case-insensitively, bare or with extensions, ADS colons,
// leading whitespace, or trailing ASCII spaces/dots before the stem (e.g.,
// "CON.txt", "NUL.a.b", "CON .txt", " CON", "COM0.txt", "CONIN.md",
// "CONIN$.md", "COM\u00b9.txt").
func isWindowsReservedDeviceName(segment string) bool {
	trimmed := strings.TrimRight(strings.TrimSpace(segment), ". ")
	if trimmed == "" {
		return false
	}
	stem, _, _ := strings.Cut(trimmed, ".")
	stem, _, _ = strings.Cut(stem, ":")
	stem = strings.TrimRight(stem, " ")
	switch len(stem) {
	case 3:
		return strings.EqualFold(stem, "CON") ||
			strings.EqualFold(stem, "PRN") ||
			strings.EqualFold(stem, "AUX") ||
			strings.EqualFold(stem, "NUL")
	case 4:
		d := stem[3]
		if d < '0' || d > '9' {
			return false
		}
		prefix := stem[:3]
		return strings.EqualFold(prefix, "COM") || strings.EqualFold(prefix, "LPT")
	case 5:
		if strings.EqualFold(stem, "CONIN") {
			return true
		}
		prefix := stem[:3]
		if !strings.EqualFold(prefix, "COM") && !strings.EqualFold(prefix, "LPT") {
			return false
		}
		switch stem[3:] {
		case "\u00b9", "\u00b2", "\u00b3":
			return true
		default:
			return false
		}
	case 6:
		return strings.EqualFold(stem, "CONOUT") || strings.EqualFold(stem, "CONIN$")
	case 7:
		return strings.EqualFold(stem, "CONOUT$")
	default:
		return false
	}
}

// hasWindowsReservedDeviceNameInPath checks every raw segment in a path (split
// on both '/' and '\' before path cleaning) for reserved Windows DOS device
// names.
func hasWindowsReservedDeviceNameInPath(raw string) bool {
	rest := strings.ReplaceAll(raw, "/", `\`)
	if strings.HasPrefix(rest, `\\?\`) {
		rest = rest[4:]
		if len(rest) >= 4 && strings.EqualFold(rest[:4], `UNC\`) {
			rest = rest[4:]
		}
	}
	if hasWin32DrivePrefix(rest) {
		rest = rest[2:]
	}
	for _, seg := range strings.Split(rest, `\`) {
		if isWindowsReservedDeviceName(seg) {
			return true
		}
	}
	return false
}

// formatWin32ExtendedPath unconditionally converts any absolute Windows drive
// or UNC path (regardless of length: < 248, == 248, or > 248) into a canonical
// literal extended-length NT path (`\\?\C:\...` or `\\?\UNC\server\share...`).
// It normalizes slashes and dot segments while preserving literal trailing
// spaces and dots, and fails closed on empty, NUL, device (`\\.\`), stream
// separator (`:`), relative, or malformed paths.
func formatWin32ExtendedPath(raw string) (string, error) {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return "", errors.New("invalid Windows path")
	}
	norm := strings.ReplaceAll(raw, "/", `\`)
	if strings.HasPrefix(norm, `\\?\`) {
		rest := norm[4:]
		if len(rest) >= 4 && strings.EqualFold(rest[:4], `UNC\`) {
			return formatWin32ExtendedUNCTail(rest[4:])
		}
		if len(rest) >= 3 && hasWin32DrivePrefix(rest) && rest[2] == '\\' {
			if strings.Contains(rest[2:], ":") {
				return "", errors.New("unsafe Windows stream separator")
			}
			return `\\?\` + rest[:2] + cleanWin32PathTail(rest[2:]), nil
		}
		return "", errors.New("unsupported Windows extended path format")
	}
	if strings.HasPrefix(norm, `\\`) {
		if strings.HasPrefix(norm, `\\.\`) || norm == `\\.` || norm == `\\?` || strings.HasPrefix(norm, `\\\`) {
			return "", errors.New("unsafe Windows device namespace path")
		}
		return formatWin32ExtendedUNCTail(norm[2:])
	}
	if len(norm) >= 3 && hasWin32DrivePrefix(norm) && norm[2] == '\\' {
		if strings.Contains(norm[2:], ":") {
			return "", errors.New("unsafe Windows stream separator")
		}
		return `\\?\` + norm[:2] + cleanWin32PathTail(norm[2:]), nil
	}
	return "", errors.New("Windows extended path requires an absolute drive or UNC path")
}

func formatWin32ExtendedUNCTail(rest string) (string, error) {
	if strings.Contains(rest, ":") {
		return "", errors.New("unsafe Windows stream separator")
	}
	slashed := strings.ReplaceAll(rest, `\`, "/")
	parts := strings.SplitN(slashed, "/", 3)
	if len(parts) < 2 {
		return "", errors.New("incomplete Windows UNC path")
	}
	server, share := parts[0], parts[1]
	if server == "" || server == "." || server == ".." || strings.ContainsAny(server, `:?*`) {
		return "", errors.New("invalid Windows UNC server name")
	}
	if share == "" || share == "." || share == ".." || strings.ContainsAny(share, `:?*`) {
		return "", errors.New("invalid Windows UNC share name")
	}
	prefix := `\\?\UNC\` + server + `\` + share
	if len(parts) == 2 || parts[2] == "" {
		return prefix, nil
	}
	cleaned := path.Clean("/" + parts[2])
	if cleaned == "/" {
		return prefix, nil
	}
	return prefix + strings.ReplaceAll(cleaned, "/", `\`), nil
}

func cleanWin32PathTail(tail string) string {
	slashed := strings.ReplaceAll(tail, `\`, "/")
	cleaned := path.Clean(slashed)
	if cleaned == "/" || cleaned == "." || cleaned == "" {
		return `\`
	}
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	return strings.ReplaceAll(cleaned, "/", `\`)
}

func win32ExtendedRootPrefix(extWD string) (string, error) {
	if rest, ok := strings.CutPrefix(extWD, `\\?\UNC\`); ok {
		parts := strings.SplitN(rest, `\`, 3)
		if len(parts) < 2 || parts[0] == "" || parts[1] == "" {
			return "", errors.New("invalid Windows UNC working directory")
		}
		return `\\?\UNC\` + parts[0] + `\` + parts[1], nil
	}
	if len(extWD) >= 7 && strings.HasPrefix(extWD, `\\?\`) && hasWin32DrivePrefix(extWD[4:]) && extWD[6] == '\\' {
		return extWD[:6], nil
	}
	return "", errors.New("unsupported Windows working directory")
}

// resolveWin32ExtendedPathWithWD resolves raw into an unconditional `\\?\`
// extended-length path without passing user path segments through Win32
// GetFullPathNameW (which strips trailing spaces and dots on the final
// segment). Relative paths are combined in string space against getwd/driveWD.
func resolveWin32ExtendedPathWithWD(raw string, getwd func() (string, error), driveWD func(string) (string, error)) (string, error) {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return "", errors.New("invalid Windows path")
	}
	norm := strings.ReplaceAll(raw, "/", `\`)
	if strings.HasPrefix(norm, `\\`) || (len(norm) >= 3 && hasWin32DrivePrefix(norm) && norm[2] == '\\') {
		return formatWin32ExtendedPath(norm)
	}
	if strings.HasPrefix(norm, `\`) {
		if getwd == nil {
			return "", errors.New("working directory resolver unavailable")
		}
		wd, err := getwd()
		if err != nil {
			return "", err
		}
		extWD, err := formatWin32ExtendedPath(wd)
		if err != nil {
			return "", err
		}
		rootPrefix, err := win32ExtendedRootPrefix(extWD)
		if err != nil {
			return "", err
		}
		return formatWin32ExtendedPath(rootPrefix + norm)
	}
	if hasWin32DrivePrefix(norm) {
		if driveWD == nil {
			return "", errors.New("drive working directory resolver unavailable")
		}
		wd, err := driveWD(norm[:2] + ".")
		if err != nil {
			return "", err
		}
		extWD, err := formatWin32ExtendedPath(wd)
		if err != nil {
			return "", err
		}
		if len(norm) == 2 {
			return extWD, nil
		}
		return formatWin32ExtendedPath(extWD + `\` + norm[2:])
	}
	if getwd == nil {
		return "", errors.New("working directory resolver unavailable")
	}
	wd, err := getwd()
	if err != nil {
		return "", err
	}
	extWD, err := formatWin32ExtendedPath(wd)
	if err != nil {
		return "", err
	}
	return formatWin32ExtendedPath(extWD + `\` + norm)
}

// win32LocalAncestorsFromExtended validates that extPath is a local DOS drive
// extended path (`\\?\X:\...`), returning its top-down ancestor paths (`X:\`,
// `X:\a`, ...) and cleaned local path (`X:\a\b`). UNC and non-DOS extended
// paths fail closed.
func win32LocalAncestorsFromExtended(extPath string) ([]string, string, error) {
	rest, ok := strings.CutPrefix(extPath, `\\?\`)
	if !ok || len(rest) < 3 || !hasWin32DrivePrefix(rest) || rest[2] != '\\' {
		return nil, "", errors.New("local Windows drive path required")
	}
	if strings.Contains(rest[2:], ":") {
		return nil, "", errors.New("unsafe Windows stream separator")
	}
	localPath := rest[:2] + cleanWin32PathTail(rest[2:])
	if len(localPath) == 3 {
		return nil, localPath, nil
	}
	segments := strings.Split(localPath[3:], `\`)
	ancestors := make([]string, 0, len(segments))
	ancestors = append(ancestors, localPath[:3])
	for i := 0; i < len(segments)-1; i++ {
		ancestors = append(ancestors, localPath[:3]+strings.Join(segments[:i+1], `\`))
	}
	return ancestors, localPath, nil
}

func win32LocalBaseSegment(localPath string) string {
	if len(localPath) <= 3 {
		return ""
	}
	idx := strings.LastIndexByte(localPath, '\\')
	if idx < 0 || idx+1 >= len(localPath) {
		return ""
	}
	return localPath[idx+1:]
}

func win32LocalParentDir(localPath string) string {
	if len(localPath) <= 3 {
		return localPath
	}
	idx := strings.LastIndexByte(localPath, '\\')
	if idx <= 2 {
		return localPath[:3]
	}
	return localPath[:idx]
}

// normalizeWin32FinalPath accepts only canonical DOS (`\\?\C:\...`) or UNC
// (`\\?\UNC\server\share...`) prefixes from GetFinalPathNameByHandle.
func normalizeWin32FinalPath(raw string) (string, error) {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return "", errors.New("invalid Windows final path")
	}
	if rest, ok := strings.CutPrefix(raw, `\\?\UNC\`); ok {
		server, after, hasSlash := strings.Cut(rest, `\`)
		share, _, _ := strings.Cut(after, `\`)
		if hasSlash && server != "" && server != "." && server != ".." && !strings.ContainsAny(server, `/?*:`) && share != "" && share != "." && share != ".." && !strings.ContainsAny(share, `/?*:`) && !strings.Contains(after, ":") {
			return `\\` + rest, nil
		}
	} else if rest, ok := strings.CutPrefix(raw, `\\?\`); ok && len(rest) >= 3 && hasWin32DrivePrefix(rest) && rest[2] == '\\' && !strings.Contains(rest[2:], ":") {
		return rest, nil
	}
	return "", errors.New("unsupported Windows final path prefix")
}

// isConsistentWin32FinalPath verifies that an opened handle's canonical final
// path is a local DOS drive path free of stream separators and trailing
// space/dot segments, and matches the requested leaf segment name (when the
// requested leaf is neither a drive root nor an 8.3 short alias).
func isConsistentWin32FinalPath(expectedLocalPath, finalPath string) bool {
	if len(finalPath) < 3 || !hasWin32DrivePrefix(finalPath) || finalPath[2] != '\\' || strings.Contains(finalPath[2:], ":") {
		return false
	}
	if hasWin32TrailingSpaceOrDotInPath(finalPath) || hasWindowsReservedDeviceNameInPath(finalPath) {
		return false
	}
	expectedBase := win32LocalBaseSegment(expectedLocalPath)
	if expectedBase == "" {
		return true
	}
	if hasWin32TrailingSpaceOrDotSegment(expectedBase) || isWindowsReservedDeviceName(expectedBase) || hasWindowsIllegalFilenameChar(expectedBase) {
		return false
	}
	if strings.Contains(expectedBase, "~") {
		return true
	}
	return strings.EqualFold(win32LocalBaseSegment(finalPath), expectedBase)
}

// isConsistentWin32ChildFinalPath verifies that a child handle opened relative
// to a pinned parent directory resolves directly beneath parentFinalPath with
// the exact requested child segment name (case-insensitively on NTFS).
func isConsistentWin32ChildFinalPath(parentFinalPath, childName, childFinalPath string) bool {
	if parentFinalPath == "" || isUnsafeSkillPathSegment(childName) {
		return false
	}
	if len(childFinalPath) < 3 || !hasWin32DrivePrefix(childFinalPath) || childFinalPath[2] != '\\' || strings.Contains(childFinalPath[2:], ":") {
		return false
	}
	if hasWin32TrailingSpaceOrDotInPath(childFinalPath) || hasWindowsReservedDeviceNameInPath(childFinalPath) {
		return false
	}
	return strings.EqualFold(win32LocalParentDir(childFinalPath), parentFinalPath) &&
		strings.EqualFold(win32LocalBaseSegment(childFinalPath), childName)
}

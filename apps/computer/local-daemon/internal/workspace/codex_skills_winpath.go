package workspace

import (
	"errors"
	"path"
	"strings"
	"unicode"
)

const windowsIllegalSkillFilenameChars = "<>:\"/\\|?*"

func hasWin32DrivePrefix(s string) bool {
	return len(s) >= 2 && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z')) && s[1] == ':'
}

// hasWin32TrailingSpaceOrDotSegment reports whether a single path segment ends
// in an ASCII space or dot (excluding exact "." and ".."). Win32 non-extended
// APIs strip trailing spaces and dots on the final segment for < 248-char
// paths, allowing a literal `\\?\...\sub ` or `\\?\...\sub.` entry to alias a
// harmless sibling `sub`.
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

// validateWindowsProjectionLinkPath rejects link paths whose raw segments
// could alias a sibling, DOS device, or alternate data stream under Win32
// path normalization (trailing ASCII spaces/dots, reserved DOS device names,
// NUL bytes, non-drive colons, or Win32 device namespaces such as `\\.\`).
func validateWindowsProjectionLinkPath(raw string) error {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return errors.New("unsafe Windows projection link path")
	}
	norm := strings.ReplaceAll(raw, "/", `\`)
	if strings.HasPrefix(norm, `\\.\`) || norm == `\\.` || norm == `\\?` || strings.HasPrefix(norm, `\\\`) {
		return errors.New("unsafe Windows projection link path")
	}
	if hasWin32TrailingSpaceOrDotInPath(norm) || hasWindowsReservedDeviceNameInPath(norm) {
		return errors.New("unsafe Windows projection link path")
	}
	rest := norm
	if strings.HasPrefix(rest, `\\?\`) {
		rest = rest[4:]
		if len(rest) >= 4 && strings.EqualFold(rest[:4], `UNC\`) {
			rest = rest[4:]
		} else if len(rest) < 3 || !hasWin32DrivePrefix(rest) || rest[2] != '\\' {
			return errors.New("unsafe Windows projection link path")
		}
	}
	if hasWin32DrivePrefix(rest) {
		rest = rest[2:]
	}
	if strings.Contains(rest, ":") {
		return errors.New("unsafe Windows projection link path")
	}
	return nil
}

// isUnsafeWindowsSkillEntryName reports whether a directory entry name can
// alias a sibling or DOS device under Win32 path normalization.
func isUnsafeWindowsSkillEntryName(name string) bool {
	return hasWin32TrailingSpaceOrDotSegment(name) || isWindowsReservedDeviceName(name)
}

// isUnsafeSkillEntryNameForOS evaluates Windows directory entry name safety
// parameterized by OS so cross-platform tests can exercise Windows guard paths
// without relaxing Unix trailing-space compatibility.
func isUnsafeSkillEntryNameForOS(goos, name string) bool {
	if goos != "windows" {
		return false
	}
	return isUnsafeWindowsSkillEntryName(name)
}

// IsUnsafeWindowsPathSegment reports whether a single path segment is unsafe
// across platforms due to empty/dot traversal names, Windows-illegal filename
// characters (< > : " / \ | ? *), control characters, trailing ASCII spaces or
// dots, or reserved Windows DOS device names.
func IsUnsafeWindowsPathSegment(segment string) bool {
	if segment == "" || segment == "." || segment == ".." {
		return true
	}
	if strings.ContainsAny(segment, windowsIllegalSkillFilenameChars) || strings.IndexFunc(segment, unicode.IsControl) >= 0 {
		return true
	}
	return hasWin32TrailingSpaceOrDotSegment(segment) || isWindowsReservedDeviceName(segment)
}

// safeSkillDiscoveryComponent validates a Skill directory entry or frontmatter
// name across platforms by enforcing safeSkillComponent plus rejecting hidden
// dot-prefixed names and all Windows-illegal filename characters.
func safeSkillDiscoveryComponent(value string) bool {
	if strings.HasPrefix(value, ".") || strings.ContainsAny(value, windowsIllegalSkillFilenameChars) {
		return false
	}
	return safeSkillComponent(value)
}

// formatWin32ExtendedPath unconditionally converts any absolute Windows drive
// or UNC path (regardless of length: < 248, == 248, or > 248) into a canonical
// literal extended-length NT path (`\\?\C:\...` or `\\?\UNC\server\share...`).
// It normalizes slashes and dot segments while preserving literal trailing
// spaces and dots, without double-prefixing existing `\\?\` paths, and fails
// closed on empty, NUL, device (`\\.\`), stream separator (`:`), relative, or
// malformed paths.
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

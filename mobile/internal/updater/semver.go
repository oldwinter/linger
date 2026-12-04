package updater

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Version represents a parsed Semantic Version 2.0.0 value.
type Version struct {
	Major      int
	Minor      int
	Patch      int
	Prerelease []string
	Build      string
	Raw        string
}

// String formats the canonical SemVer string without a leading "v" or build metadata.
func (v Version) String() string {
	base := fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch)
	if len(v.Prerelease) > 0 {
		base += "-" + strings.Join(v.Prerelease, ".")
	}
	return base
}

// IsPrerelease reports whether the version carries prerelease identifiers.
func (v Version) IsPrerelease() bool {
	return len(v.Prerelease) > 0
}

// ParseVersion parses a SemVer 2.0.0 version string with an optional leading "v"/"V".
func ParseVersion(raw string) (Version, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return Version{}, errors.New("updater: empty version string")
	}
	s := trimmed
	if s[0] == 'v' || s[0] == 'V' {
		s = s[1:]
	}
	if s == "" {
		return Version{}, fmt.Errorf("updater: invalid version %q", raw)
	}

	var build string
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		build = s[idx+1:]
		s = s[:idx]
		if build == "" || !validDotSeparatedIdentifiers(strings.Split(build, "."), false) {
			return Version{}, fmt.Errorf("updater: invalid build metadata in %q", raw)
		}
	}

	var prerelease []string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre := s[idx+1:]
		s = s[:idx]
		if pre == "" {
			return Version{}, fmt.Errorf("updater: empty prerelease in %q", raw)
		}
		parts := strings.Split(pre, ".")
		if !validDotSeparatedIdentifiers(parts, true) {
			return Version{}, fmt.Errorf("updater: invalid prerelease in %q", raw)
		}
		prerelease = parts
	}

	core := strings.Split(s, ".")
	if len(core) != 3 {
		return Version{}, fmt.Errorf("updater: version %q must have major.minor.patch", raw)
	}
	major, err := parseCoreNumber(core[0])
	if err != nil {
		return Version{}, fmt.Errorf("updater: invalid major in %q: %w", raw, err)
	}
	minor, err := parseCoreNumber(core[1])
	if err != nil {
		return Version{}, fmt.Errorf("updater: invalid minor in %q: %w", raw, err)
	}
	patch, err := parseCoreNumber(core[2])
	if err != nil {
		return Version{}, fmt.Errorf("updater: invalid patch in %q: %w", raw, err)
	}

	return Version{
		Major:      major,
		Minor:      minor,
		Patch:      patch,
		Prerelease: prerelease,
		Build:      build,
		Raw:        trimmed,
	}, nil
}

// CompareVersions compares two SemVer 2.0.0 versions, returning -1, 0, or +1.
// Build metadata is ignored for precedence per SemVer 2.0.0 section 10.
func CompareVersions(a, b Version) int {
	if a.Major != b.Major {
		return cmpInt(a.Major, b.Major)
	}
	if a.Minor != b.Minor {
		return cmpInt(a.Minor, b.Minor)
	}
	if a.Patch != b.Patch {
		return cmpInt(a.Patch, b.Patch)
	}
	aPre := len(a.Prerelease) > 0
	bPre := len(b.Prerelease) > 0
	switch {
	case !aPre && !bPre:
		return 0
	case !aPre && bPre:
		return 1
	case aPre && !bPre:
		return -1
	}

	n := min(len(a.Prerelease), len(b.Prerelease))
	for i := range n {
		if c := comparePrereleaseIdent(a.Prerelease[i], b.Prerelease[i]); c != 0 {
			return c
		}
	}
	return cmpInt(len(a.Prerelease), len(b.Prerelease))
}

// IsNewer reports whether candidate is strictly newer than current under SemVer 2.0.0.
func IsNewer(candidate, current string) (bool, error) {
	cand, err := ParseVersion(candidate)
	if err != nil {
		return false, err
	}
	curr, err := ParseVersion(current)
	if err != nil {
		return false, err
	}
	return CompareVersions(cand, curr) > 0, nil
}

// NormalizeVersion returns the canonical SemVer string without leading "v" when parseable,
// or a trimmed string stripped of a leading "v"/"V" otherwise.
func NormalizeVersion(raw string) string {
	if v, err := ParseVersion(raw); err == nil {
		return v.String()
	}
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	return strings.TrimSpace(s)
}

func parseCoreNumber(part string) (int, error) {
	if part == "" {
		return 0, errors.New("empty numeric component")
	}
	if len(part) > 1 && part[0] == '0' {
		return 0, errors.New("leading zero not allowed")
	}
	for i := 0; i < len(part); i++ {
		if part[i] < '0' || part[i] > '9' {
			return 0, fmt.Errorf("non-digit %q", part)
		}
	}
	n, err := strconv.Atoi(part)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("invalid integer %q", part)
	}
	return n, nil
}

func validDotSeparatedIdentifiers(parts []string, forbidLeadingZeroNumeric bool) bool {
	if len(parts) == 0 {
		return false
	}
	for _, p := range parts {
		if p == "" {
			return false
		}
		allDigits := true
		for i := 0; i < len(p); i++ {
			ch := p[i]
			isDigit := ch >= '0' && ch <= '9'
			isAlpha := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '-'
			if !isDigit && !isAlpha {
				return false
			}
			if !isDigit {
				allDigits = false
			}
		}
		if forbidLeadingZeroNumeric && allDigits && len(p) > 1 && p[0] == '0' {
			return false
		}
	}
	return true
}

func isASCIIAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func comparePrereleaseIdent(a, b string) int {
	if a == b {
		return 0
	}
	aNum := isASCIIAllDigits(a)
	bNum := isASCIIAllDigits(b)
	switch {
	case aNum && bNum:
		// Compare unsigned numeric strings without int overflow.
		if len(a) != len(b) {
			return cmpInt(len(a), len(b))
		}
		if a < b {
			return -1
		}
		return 1
	case aNum && !bNum:
		return -1
	case !aNum && bNum:
		return 1
	default:
		if a < b {
			return -1
		}
		return 1
	}
}

func cmpInt(a, b int) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	default:
		return 0
	}
}

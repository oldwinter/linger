package sandbox

import "strings"

const (
	// Win32 TOKEN_GROUPS SE_GROUP_* attribute bits (winnt.h).
	winSEGroupEnabled        uint32 = 0x00000004
	winSEGroupOwner          uint32 = 0x00000008
	winSEGroupUseForDenyOnly uint32 = 0x00000010
)

type windowsTokenGroup struct {
	SID        string
	Attributes uint32
}

type windowsTokenOwnerIdentity struct {
	UserSID        string
	UserAttributes uint32
	Groups         []windowsTokenGroup
}

// isEffectiveWindowsOwnerToken reports whether a process running under token
// receives NTFS implicit Owner READ_CONTROL | WRITE_DAC rights for an object
// owned by ownerSID.
//
// Windows grants implicit Owner rights only when ownerSID matches either:
//   - the token's TokenUser SID (when not marked SE_GROUP_USE_FOR_DENY_ONLY), or
//   - a TokenGroups entry that has both SE_GROUP_ENABLED and SE_GROUP_OWNER set
//     and does NOT carry SE_GROUP_USE_FOR_DENY_ONLY.
//
// Under a UAC Medium Integrity (filtered Administrator) token,
// BUILTIN\Administrators (S-1-5-32-544) carries SE_GROUP_USE_FOR_DENY_ONLY
// without SE_GROUP_ENABLED, so this returns false and prevents sealing from
// stripping the caller's only WRITE_DAC right.
func isEffectiveWindowsOwnerToken(ownerSID string, token windowsTokenOwnerIdentity) bool {
	owner := strings.TrimSpace(ownerSID)
	if owner == "" {
		return false
	}
	user := strings.TrimSpace(token.UserSID)
	if user != "" && token.UserAttributes&winSEGroupUseForDenyOnly == 0 && strings.EqualFold(owner, user) {
		return true
	}
	const requiredGroupMask = winSEGroupEnabled | winSEGroupOwner
	for _, g := range token.Groups {
		if g.Attributes&winSEGroupUseForDenyOnly != 0 {
			continue
		}
		if g.Attributes&requiredGroupMask != requiredGroupMask {
			continue
		}
		if strings.EqualFold(owner, strings.TrimSpace(g.SID)) {
			return true
		}
	}
	return false
}

// extractWindowsSDDLDACLSection isolates the "D:..." DACL section from an SDDL
// string that may also contain "O:", "G:", or "S:" sections (for example when
// GetSecurityInfo queried OWNER_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION
// or on Windows Server 2025 where DACL-only queries may still emit O:/G:).
func extractWindowsSDDLDACLSection(sddl string) string {
	depth := 0
	start := -1
	for i := 0; i < len(sddl); i++ {
		switch sddl[i] {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		default:
			if depth != 0 || i+1 >= len(sddl) || sddl[i+1] != ':' {
				continue
			}
			if start < 0 && sddl[i] == 'D' {
				start = i
			} else if start >= 0 && sddl[i] == 'S' {
				return sddl[start:i]
			}
		}
	}
	if start >= 0 {
		return sddl[start:]
	}
	return sddl
}

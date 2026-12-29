package sandbox

import (
	"sort"
	"strings"
)

// windowsPinnedParentAncestors returns every writable ancestor directory on
// Windows that must receive a split parent-pin DACL (stripping
// FILE_DELETE_CHILD, DELETE, WRITE_DAC, and WRITE_OWNER on the folder itself
// while preserving inherit-only child rights) so a restricted child cannot
// unlink, rename, or directory-swap an existing sealed ReadOnlyPaths target.
//
// Ancestors are scoped strictly to non-root WritablePaths (mirroring macOS
// Seatbelt's readOnlyWritableAncestors), exclude any directory already covered
// by a ReadOnlyPaths entry (which receives a strictly stronger read-only seal),
// never include drive or UNC volume roots, are deduplicated case-insensitively,
// and are ordered deepest-first for sealing (shallowest-first on reverse
// restore).
func windowsPinnedParentAncestors(writablePaths, sealedReadOnlyPaths []string) []string {
	if len(writablePaths) == 0 || len(sealedReadOnlyPaths) == 0 {
		return nil
	}

	normWritables := make([]string, 0, len(writablePaths))
	for _, raw := range writablePaths {
		clean, norm, ok := cleanWindowsPathPortable(raw)
		if !ok {
			continue
		}
		if _, hasRest := windowsVolumePrefixPortable(clean); !hasRest {
			continue
		}
		normWritables = append(normWritables, norm)
	}
	if len(normWritables) == 0 {
		return nil
	}

	type cleanPair struct {
		clean string
		norm  string
	}
	roEntries := make([]cleanPair, 0, len(sealedReadOnlyPaths))
	for _, raw := range sealedReadOnlyPaths {
		clean, norm, ok := cleanWindowsPathPortable(raw)
		if !ok {
			continue
		}
		roEntries = append(roEntries, cleanPair{clean: clean, norm: norm})
	}
	if len(roEntries) == 0 {
		return nil
	}

	isWithinWritable := func(candidateNorm string) bool {
		for _, w := range normWritables {
			if isWindowsSameOrDescendant(w, candidateNorm) {
				return true
			}
		}
		return false
	}
	isCoveredByReadOnly := func(candidateNorm string) bool {
		for _, ro := range roEntries {
			if isWindowsSameOrDescendant(ro.norm, candidateNorm) {
				return true
			}
		}
		return false
	}

	type ancestorCandidate struct {
		clean string
		norm  string
		depth int
	}
	seen := make(map[string]struct{}, len(roEntries)*2)
	var ancestors []ancestorCandidate
	for _, ro := range roEntries {
		cur := ro.clean
		for {
			parent, ok := windowsParentDirPortable(cur)
			if !ok {
				break
			}
			if _, hasRest := windowsVolumePrefixPortable(parent); !hasRest {
				break
			}
			parentNorm := strings.ToLower(parent)
			if isWithinWritable(parentNorm) && !isCoveredByReadOnly(parentNorm) {
				if _, dup := seen[parentNorm]; !dup {
					seen[parentNorm] = struct{}{}
					ancestors = append(ancestors, ancestorCandidate{
						clean: parent,
						norm:  parentNorm,
						depth: windowsPathDepthPortable(parentNorm),
					})
				}
			}
			cur = parent
		}
	}
	if len(ancestors) == 0 {
		return nil
	}

	sort.Slice(ancestors, func(i, j int) bool {
		if ancestors[i].depth != ancestors[j].depth {
			return ancestors[i].depth > ancestors[j].depth
		}
		if len(ancestors[i].norm) != len(ancestors[j].norm) {
			return len(ancestors[i].norm) > len(ancestors[j].norm)
		}
		return ancestors[i].norm < ancestors[j].norm
	})

	out := make([]string, len(ancestors))
	for i, anc := range ancestors {
		out[i] = anc.clean
	}
	return out
}

func cleanWindowsPathPortable(raw string) (clean string, norm string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", "", false
	}
	p := strings.ReplaceAll(trimmed, "/", `\`)
	if len(p) >= 8 && strings.EqualFold(p[:8], `\\?\UNC\`) {
		p = `\\` + p[8:]
	} else if strings.HasPrefix(p, `\\?\`) {
		p = p[4:]
	}

	var vol, rest string
	isDrive := false
	switch {
	case len(p) >= 3 && isASCIIAlpha(p[0]) && p[1] == ':' && p[2] == '\\':
		vol = p[:2]
		rest = p[2:]
		isDrive = true
	case strings.HasPrefix(p, `\\`):
		trimmedUNC := strings.TrimPrefix(p, `\\`)
		parts := strings.SplitN(trimmedUNC, `\`, 3)
		if len(parts) < 2 || parts[0] == "" || parts[1] == "" ||
			parts[0] == "." || parts[0] == ".." || parts[1] == "." || parts[1] == ".." {
			return "", "", false
		}
		vol = `\\` + parts[0] + `\` + parts[1]
		if len(parts) == 3 {
			rest = `\` + parts[2]
		}
	default:
		return "", "", false
	}

	var segs []string
	for _, seg := range strings.Split(rest, `\`) {
		switch seg {
		case "", ".":
			continue
		case "..":
			if len(segs) > 0 {
				segs = segs[:len(segs)-1]
			}
		default:
			segs = append(segs, seg)
		}
	}

	if len(segs) == 0 {
		if isDrive {
			clean = vol + `\`
		} else {
			clean = vol
		}
	} else {
		clean = vol + `\` + strings.Join(segs, `\`)
	}
	return clean, strings.ToLower(clean), true
}

func windowsVolumePrefixPortable(clean string) (vol string, hasRest bool) {
	if len(clean) >= 3 && isASCIIAlpha(clean[0]) && clean[1] == ':' && clean[2] == '\\' {
		return clean[:2], len(clean) > 3
	}
	if strings.HasPrefix(clean, `\\`) {
		trimmed := clean[2:]
		sep1 := strings.IndexByte(trimmed, '\\')
		if sep1 <= 0 {
			return "", false
		}
		afterServer := trimmed[sep1+1:]
		sep2 := strings.IndexByte(afterServer, '\\')
		if sep2 < 0 {
			if afterServer == "" {
				return "", false
			}
			return clean, false
		}
		if sep2 == 0 {
			return "", false
		}
		volEnd := 2 + sep1 + 1 + sep2
		return clean[:volEnd], len(clean) > volEnd+1
	}
	return "", false
}

func windowsParentDirPortable(clean string) (string, bool) {
	vol, hasRest := windowsVolumePrefixPortable(clean)
	if !hasRest {
		return "", false
	}
	lastSlash := strings.LastIndexByte(clean, '\\')
	if lastSlash < len(vol) {
		return "", false
	}
	if lastSlash == len(vol) {
		if len(vol) == 2 && vol[1] == ':' {
			return vol + `\`, true
		}
		return vol, true
	}
	return clean[:lastSlash], true
}

func windowsPathDepthPortable(norm string) int {
	trimmed := strings.TrimRight(norm, `\`)
	return strings.Count(trimmed, `\`)
}

func isWindowsSameOrDescendant(ancestorNorm, candidateNorm string) bool {
	if ancestorNorm == "" || candidateNorm == "" {
		return false
	}
	if candidateNorm == ancestorNorm {
		return true
	}
	if strings.HasSuffix(ancestorNorm, `\`) {
		return strings.HasPrefix(candidateNorm, ancestorNorm)
	}
	return strings.HasPrefix(candidateNorm, ancestorNorm+`\`)
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

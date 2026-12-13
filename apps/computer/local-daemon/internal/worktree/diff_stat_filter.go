package worktree

import (
	"path/filepath"
	"regexp"
	"strings"
)

var diffStatSummaryPattern = regexp.MustCompile(`^\s*\d+\s+files?\s+changed(?:,\s+\d+\s+insertions?\(\+\))?(?:,\s+\d+\s+deletions?\(-\))?\s*$`)

type diffNameStatusEntry struct {
	oldPath string
	newPath string
}

func parseDiffNameStatusZ(raw string) []diffNameStatusEntry {
	if raw == "" {
		return nil
	}
	tokens := strings.Split(raw, "\x00")
	entries := make([]diffNameStatusEntry, 0, len(tokens)/2)
	for i := 0; i < len(tokens); i++ {
		status := tokens[i]
		if status == "" {
			continue
		}
		if status[0] == 'R' || status[0] == 'C' {
			if i+2 >= len(tokens) {
				break
			}
			entries = append(entries, diffNameStatusEntry{
				oldPath: filepath.ToSlash(strings.TrimSpace(tokens[i+1])),
				newPath: filepath.ToSlash(strings.TrimSpace(tokens[i+2])),
			})
			i += 2
			continue
		}
		if i+1 >= len(tokens) {
			break
		}
		entries = append(entries, diffNameStatusEntry{
			newPath: filepath.ToSlash(strings.TrimSpace(tokens[i+1])),
		})
		i++
	}
	return entries
}

func isSensitiveOrGitPath(relPath string) bool {
	if relPath == "" {
		return false
	}
	return HasGitInternalSegment(relPath) || IsSensitiveFilePath(relPath)
}

func filterDiffStatLines(raw string) string {
	return filterDiffStatLinesWithBlocked(raw, nil)
}

func filterDiffStatLinesWithBlocked(raw string, blockedPaths map[string]struct{}) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	var kept []string
	droppedCount := 0
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimRight(line, "\r")
		stripped := strings.TrimSpace(trimmed)
		if stripped == "" {
			continue
		}
		if strings.HasPrefix(stripped, "* Unmerged path ") {
			rawPath := strings.TrimSpace(stripped[len("* Unmerged path "):])
			unmerged, ok := parseSingleDiffPathToken(rawPath)
			if !ok || isBlockedDiffStatCandidate(unmerged, blockedPaths) {
				droppedCount++
				continue
			}
			kept = append(kept, trimmed)
			continue
		}
		pipeIdx := strings.LastIndex(trimmed, " | ")
		if pipeIdx < 0 {
			pipeIdx = strings.LastIndex(trimmed, "|")
		}
		if pipeIdx >= 0 {
			rawField := strings.TrimSpace(trimmed[:pipeIdx])
			candidates, ok := extractDiffStatPaths(rawField)
			if !ok || len(candidates) == 0 {
				droppedCount++
				continue
			}
			blocked := false
			for _, candidate := range candidates {
				if isBlockedDiffStatCandidate(candidate, blockedPaths) {
					blocked = true
					break
				}
			}
			if blocked {
				droppedCount++
				continue
			}
			kept = append(kept, trimmed)
			continue
		}
		if diffStatSummaryPattern.MatchString(trimmed) {
			if droppedCount > 0 {
				continue
			}
			kept = append(kept, trimmed)
			continue
		}
		kept = append(kept, trimmed)
	}
	return strings.Join(kept, "\n")
}

func isBlockedDiffStatCandidate(candidate string, blockedPaths map[string]struct{}) bool {
	clean := strings.TrimSpace(candidate)
	if clean == "" {
		return false
	}
	if isSensitiveOrGitPath(clean) {
		return true
	}
	if _, blocked := blockedPaths[clean]; blocked {
		return true
	}
	if strings.HasPrefix(clean, "...") {
		withoutDots := strings.TrimPrefix(clean, "...")
		withoutSlash := strings.TrimPrefix(withoutDots, "/")
		if withoutSlash != "" && isSensitiveOrGitPath(withoutSlash) {
			return true
		}
		for blocked := range blockedPaths {
			if blocked == clean {
				return true
			}
			if withoutDots != "" && strings.HasSuffix(blocked, withoutDots) {
				return true
			}
			if withoutSlash != "" && strings.HasSuffix(blocked, "/"+withoutSlash) {
				return true
			}
		}
	}
	return false
}

// extractDiffStatPaths parses a git diff --stat path column, expanding both
// plain renames ("left => right") and brace-abbreviated renames
// ("prefix{left => right}suffix") while handling C-quoted paths and leading
// ellipsis truncation. Returns ok=false on malformed quoted tokens so callers
// fail closed.
func extractDiffStatPaths(rawField string) ([]string, bool) {
	field := strings.TrimSpace(rawField)
	if field == "" {
		return nil, false
	}
	if strings.HasPrefix(field, `"`) {
		leftVal, nextIdx, ok := parseCQuotedToken(field, 0)
		if !ok {
			return nil, false
		}
		if nextIdx == len(field) {
			out := []string{leftVal}
			if expanded, expOK := expandDiffStatRename(leftVal); expOK {
				out = append(out, expanded...)
			}
			return out, true
		}
		rest := field[nextIdx:]
		if !strings.HasPrefix(rest, " => ") {
			return nil, false
		}
		rightRaw := strings.TrimSpace(rest[len(" => "):])
		if rightRaw == "" {
			return []string{leftVal}, true
		}
		rightPaths, rightOK := extractDiffStatPaths(rightRaw)
		if !rightOK {
			return nil, false
		}
		return append([]string{leftVal}, rightPaths...), true
	}
	return expandDiffStatRename(field)
}

func expandDiffStatRename(field string) ([]string, bool) {
	if openIdx, closeIdx, ok := findBraceRenameSpan(field); ok {
		prefix := field[:openIdx]
		inner := field[openIdx+1 : closeIdx]
		suffix := field[closeIdx+1:]
		arrowPositions := findUnquotedArrowIndices(inner)
		if len(arrowPositions) > 0 {
			out := make([]string, 0, len(arrowPositions)*2)
			for _, pos := range arrowPositions {
				leftSide, okL := unquoteDiffStatSide(strings.TrimSpace(inner[:pos]))
				rightSide, okR := unquoteDiffStatSide(strings.TrimSpace(inner[pos+len(" => "):]))
				if !okL || !okR {
					return nil, false
				}
				if p := joinBraceRenamePath(prefix, leftSide, suffix); p != "" {
					out = append(out, p)
				}
				if p := joinBraceRenamePath(prefix, rightSide, suffix); p != "" {
					out = append(out, p)
				}
			}
			if len(out) > 0 {
				return out, true
			}
		}
	}

	arrowPositions := findUnquotedArrowIndices(field)
	if len(arrowPositions) == 0 {
		val, ok := unquoteDiffStatSide(field)
		if !ok || val == "" {
			return nil, false
		}
		return []string{val}, true
	}
	out := make([]string, 0, len(arrowPositions)*2)
	for _, pos := range arrowPositions {
		leftSide, okL := unquoteDiffStatSide(strings.TrimSpace(field[:pos]))
		rightSide, okR := unquoteDiffStatSide(strings.TrimSpace(field[pos+len(" => "):]))
		if !okL || !okR {
			return nil, false
		}
		if leftSide != "" {
			out = append(out, leftSide)
		}
		if rightSide != "" {
			out = append(out, rightSide)
		}
	}
	return out, len(out) > 0
}

func findBraceRenameSpan(input string) (int, int, bool) {
	var stack []int
	inQuote := false
	escaped := false
	for i := 0; i < len(input); i++ {
		ch := input[i]
		if inQuote {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				inQuote = false
			}
			continue
		}
		switch ch {
		case '"':
			inQuote = true
		case '{':
			stack = append(stack, i)
		case '}':
			if len(stack) == 0 {
				continue
			}
			openIdx := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if len(findUnquotedArrowIndices(input[openIdx+1:i])) > 0 {
				return openIdx, i, true
			}
		}
	}
	return 0, 0, false
}

func findUnquotedArrowIndices(input string) []int {
	const sep = " => "
	var positions []int
	inQuote := false
	escaped := false
	for i := 0; i < len(input); i++ {
		ch := input[i]
		if inQuote {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				inQuote = false
			}
			continue
		}
		if ch == '"' {
			inQuote = true
			continue
		}
		if strings.HasPrefix(input[i:], sep) {
			positions = append(positions, i)
		}
	}
	return positions
}

func unquoteDiffStatSide(side string) (string, bool) {
	if side == "" {
		return "", true
	}
	if strings.HasPrefix(side, `"`) {
		val, nextIdx, ok := parseCQuotedToken(side, 0)
		if !ok || nextIdx != len(side) {
			return "", false
		}
		return val, true
	}
	return side, true
}

func joinBraceRenamePath(prefix, mid, suffix string) string {
	cleanPrefix := prefix
	if cleanPrefix == "..." {
		cleanPrefix = ""
	}
	if mid == "" {
		if strings.HasSuffix(cleanPrefix, "/") && strings.HasPrefix(suffix, "/") {
			return cleanPrefix + strings.TrimPrefix(suffix, "/")
		}
		return cleanPrefix + suffix
	}
	return cleanPrefix + mid + suffix
}

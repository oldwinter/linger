package skill

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Skill review action and allowed-tools classification constants.
const (
	ReviewActionPublish = "publish"
	ReviewActionInstall = "install"

	AllowedToolsStatusDeclared = "declared"
	AllowedToolsStatusEmpty    = "empty"
	AllowedToolsStatusElevated = "elevated"

	maxAllowedToolsCount                = 100
	maxAllowedToolRunes                 = 120
	maxTrackedUniqueTools               = 4096
	maxSkillSourceRunes                 = 240
	malformedAllowedToolMarker          = "[malformed-allowed-tool]"
	allowedToolsCanonicalDigestV2Prefix = "\x00allowed-tools-v2\x00"
)

var (
	sourceURLCredentialPattern = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)([^/\s@]+)@`)
	sourceBearerPattern        = regexp.MustCompile(`(?i)\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	sourceTokenPattern         = regexp.MustCompile(`\b(?:th_agent_|mcp_ctx_|cli_ctx_|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})[A-Za-z0-9._-]*`)
	sourceUnixPathPattern      = regexp.MustCompile(`/(?:Users|home|etc|var|private|tmp|root|opt|srv|workspace|mnt)/[^\s'"<>)}\]]+`)
	sourceWindowsPathPattern   = regexp.MustCompile(`[A-Za-z]:\\[^\s'"<>)}\]]+`)
)

type allowedToolDisplayEntry struct {
	text     string
	elevated bool
}

func isASCIIWhitespace(r rune) bool {
	return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '\v' || r == '\f'
}

func trimASCIIWhitespace(s string) string {
	start := 0
	for start < len(s) {
		r, width := utf8.DecodeRuneInString(s[start:])
		if !isASCIIWhitespace(r) {
			break
		}
		start += width
	}
	end := len(s)
	for end > start {
		r, width := utf8.DecodeLastRuneInString(s[:end])
		if !isASCIIWhitespace(r) {
			break
		}
		end -= width
	}
	return s[start:end]
}

func hasTopLevelComma(raw string) bool {
	depth := 0
	for i := 0; i < len(raw); {
		r, width := utf8.DecodeRuneInString(raw[i:])
		switch r {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				return true
			}
		}
		i += width
	}
	return false
}

func runHasClosedParen(token string) bool {
	depth := 0
	sawOpen := false
	for i := 0; i < len(token); {
		r, width := utf8.DecodeRuneInString(token[i:])
		switch r {
		case '(':
			depth++
			sawOpen = true
		case ')':
			if depth > 0 {
				depth--
				if depth == 0 && sawOpen {
					return true
				}
			}
		}
		i += width
	}
	return false
}

func isKnownBenignAllowedToolBase(base string) bool {
	switch base {
	case "Read", "Grep", "Glob", "LS",
		"NotebookRead", "TodoRead", "TodoWrite",
		"ToolSearch", "Skill",
		"ListMcpResourcesTool", "ReadMcpResourceTool":
		return true
	}
	lower := strings.ToLower(base)
	switch lower {
	case "read", "grep", "glob", "notebookread", "todoread", "todowrite", "toolsearch":
		return true
	}
	return strings.HasPrefix(lower, "mcp__") && len(base) > len("mcp__") &&
		!strings.ContainsAny(base, "\"'`\\;|&$<>")
}

func isRecognizedNextAllowedTool(token string) bool {
	if token == "" {
		return false
	}
	base := token
	if openIdx := strings.IndexByte(token, '('); openIdx >= 0 {
		base = token[:openIdx]
	}
	if base == "" {
		return false
	}
	if isElevatedAllowedToolBase(base) || isKnownBenignAllowedToolBase(base) {
		return true
	}
	if colonIdx := strings.IndexByte(base, ':'); colonIdx > 0 && colonIdx < len(base)-1 {
		prefix := base[:colonIdx]
		if isElevatedAllowedToolBase(prefix) || isKnownBenignAllowedToolBase(prefix) {
			return true
		}
	}
	return false
}

func isSuspiciousAllowedToolRune(r rune) bool {
	if r == utf8.RuneError || r < 0x20 || r == 0x7f {
		return true
	}
	if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Zl, r) || unicode.Is(unicode.Zp, r) {
		return true
	}
	return r > 0x7f && unicode.IsSpace(r)
}

func forEachCommaDelimitedAllowedToolToken(raw string, visit func(token string)) {
	depth := 0
	segStart := 0
	emitSegment := func(seg string) {
		trimmed := trimASCIIWhitespace(seg)
		if trimmed == "" {
			return
		}
		segDepth := 0
		start := -1
		sawCloseInToken := false
		for i := 0; i < len(trimmed); {
			r, width := utf8.DecodeRuneInString(trimmed[i:])
			if segDepth == 0 && isASCIIWhitespace(r) {
				// Within a comma-delimited item, any non-whitespace text after
				// a scoped tool's closing ')' stays attached so classification
				// fails closed as elevated rather than splitting trailing junk.
				if start >= 0 && !sawCloseInToken {
					visit(trimmed[start:i])
					start = -1
				}
				i += width
				continue
			}
			if start < 0 {
				start = i
			}
			switch r {
			case '(':
				segDepth++
			case ')':
				if segDepth > 0 {
					segDepth--
				}
				if segDepth == 0 {
					sawCloseInToken = true
				}
			}
			i += width
		}
		if start >= 0 {
			visit(trimmed[start:])
		}
	}
	for i := 0; i < len(raw); {
		r, width := utf8.DecodeRuneInString(raw[i:])
		switch r {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				emitSegment(raw[segStart:i])
				segStart = i + width
			}
		}
		i += width
	}
	emitSegment(raw[segStart:])
}

func forEachWhitespaceDelimitedAllowedToolToken(raw string, visit func(token string)) {
	pendingStart := -1
	pendingEnd := -1
	pendingSawClose := false

	pos := 0
	for pos < len(raw) {
		crossedNewline := false
		for pos < len(raw) {
			r, width := utf8.DecodeRuneInString(raw[pos:])
			if !isASCIIWhitespace(r) {
				break
			}
			if r == '\n' || r == '\r' {
				crossedNewline = true
			}
			pos += width
		}
		if pos >= len(raw) {
			break
		}

		runStart := pos
		depth := 0
		for pos < len(raw) {
			r, width := utf8.DecodeRuneInString(raw[pos:])
			if depth == 0 && isASCIIWhitespace(r) {
				break
			}
			switch r {
			case '(':
				depth++
			case ')':
				if depth > 0 {
					depth--
				}
			}
			pos += width
		}
		runEnd := pos

		if pendingStart < 0 {
			pendingStart = runStart
			pendingEnd = runEnd
			pendingSawClose = runHasClosedParen(raw[runStart:runEnd])
			continue
		}
		// On the same line after a scoped tool closes with ')', keep
		// unrecognized trailing text attached so it fails closed as elevated,
		// while splitting valid recognized next tools cleanly.
		if pendingSawClose && !crossedNewline && !isRecognizedNextAllowedTool(raw[runStart:runEnd]) {
			pendingEnd = runEnd
			continue
		}
		visit(raw[pendingStart:pendingEnd])
		pendingStart = runStart
		pendingEnd = runEnd
		pendingSawClose = runHasClosedParen(raw[runStart:runEnd])
	}
	if pendingStart >= 0 {
		visit(raw[pendingStart:pendingEnd])
	}
}

// forEachRawAllowedToolToken splits a SKILL.md allowed-tools frontmatter value
// while preserving delimiter context (comma-delimited items vs whitespace-
// separated scalars) so ambiguous post-scope text stays attached and fails
// closed, while valid next tools remain separated without truncation or loss.
func forEachRawAllowedToolToken(raw string, visit func(token string)) {
	if hasTopLevelComma(raw) {
		forEachCommaDelimitedAllowedToolToken(raw, visit)
		return
	}
	forEachWhitespaceDelimitedAllowedToolToken(raw, visit)
}

func truncateAllowedToolDisplay(raw string) string {
	if utf8.RuneCountInString(raw) <= maxAllowedToolRunes {
		return raw
	}
	runes := []rune(raw)
	return string(runes[:maxAllowedToolRunes-3]) + "..."
}

func formatAllowedToolDisplay(raw string) string {
	needsEscape := false
	for i := 0; i < len(raw); {
		r, width := utf8.DecodeRuneInString(raw[i:])
		if (r == utf8.RuneError && width == 1) || isSuspiciousAllowedToolRune(r) {
			needsEscape = true
			break
		}
		i += width
	}
	formatted := raw
	if needsEscape {
		var b strings.Builder
		b.Grow(len(raw) + 8)
		for i := 0; i < len(raw); {
			r, width := utf8.DecodeRuneInString(raw[i:])
			switch {
			case r == utf8.RuneError && width == 1:
				fmt.Fprintf(&b, "\\x%02x", raw[i])
			case r == '\n':
				b.WriteString(`\n`)
			case r == '\r':
				b.WriteString(`\r`)
			case r == '\t':
				b.WriteString(`\t`)
			case r < 0x20 || r == 0x7f:
				fmt.Fprintf(&b, "\\x%02x", r)
			case isSuspiciousAllowedToolRune(r):
				if r <= 0xffff {
					fmt.Fprintf(&b, "\\u%04x", r)
				} else {
					fmt.Fprintf(&b, "\\U%08x", r)
				}
			default:
				b.WriteRune(r)
			}
			i += width
		}
		formatted = b.String()
	}
	formatted = strings.TrimSpace(formatted)
	if formatted == "" {
		return malformedAllowedToolMarker
	}
	return truncateAllowedToolDisplay(formatted)
}

func formatAllowedToolsOverflowMarker(omittedCount, totalCount int) string {
	if omittedCount < 1 {
		omittedCount = 1
	}
	unit := "tools"
	if omittedCount == 1 {
		unit = "tool"
	}
	return truncateAllowedToolDisplay(fmt.Sprintf(
		"[+%d %s omitted; %d total exceed %d-tool limit]",
		omittedCount,
		unit,
		totalCount,
		maxAllowedToolsCount,
	))
}

// isLegacyDigestSafeToken reports whether rawToken can participate in the
// baseline NUL-terminated digest format without ambiguity or collision risk.
// Any control/suspicious rune, unbalanced/malformed syntax, or quote/shell
// metacharacter forces the domain-separated v2 length-prefixed digest.
func isLegacyDigestSafeToken(rawToken string) bool {
	if rawToken == "" || rawToken != strings.TrimSpace(rawToken) {
		return false
	}
	if strings.ContainsAny(rawToken, "\"'`\\;|&$<>") {
		return false
	}
	openIdx := -1
	closeIdx := -1
	depth := 0
	for i := 0; i < len(rawToken); {
		r, width := utf8.DecodeRuneInString(rawToken[i:])
		if (r == utf8.RuneError && width == 1) || isSuspiciousAllowedToolRune(r) {
			return false
		}
		switch r {
		case '(':
			if depth > 0 || closeIdx >= 0 {
				return false
			}
			depth = 1
			openIdx = i
		case ')':
			if depth == 0 {
				return false
			}
			depth = 0
			closeIdx = i
		}
		i += width
	}
	if depth != 0 {
		return false
	}
	if openIdx >= 0 {
		if openIdx == 0 || closeIdx != len(rawToken)-1 {
			return false
		}
		if strings.TrimSpace(rawToken[openIdx+1:closeIdx]) == "" {
			return false
		}
	}
	return true
}

// ParseAllowedTools splits a SKILL.md allowed-tools frontmatter value into a
// bounded, deduplicated list of display tool patterns, preserving parenthesized
// scopes such as "Bash(git status)" and surfacing overflow or elevated grants
// when the declaration exceeds the display budget.
func ParseAllowedTools(raw string) []string {
	displayTools, _, _, _ := ParseAndClassifyAllowedTools(raw)
	return displayTools
}

// ParseAndClassifyAllowedTools parses all raw allowed-tools tokens without
// silent truncation, classifies every raw token fail-closed before display
// formatting (treating wildcards, oversized tokens, unbalanced or malformed
// syntax, and declarations exceeding the tool budget as elevated), and returns
// bounded display strings plus a canonical digest over the complete raw token
// stream. Unchanged clean declarations within the 100-occurrence budget
// (including repeated tools) keep exact digest compatibility with pre-hardening
// idempotency records, while overflow past the budget and malformed or
// suspicious syntax switch to a domain-separated, length-prefixed digest over
// every raw occurrence.
func ParseAndClassifyAllowedTools(raw string) (displayTools []string, status string, elevated []string, canonicalDigest string) {
	hLegacy := sha256.New()
	hV2 := sha256.New()
	_, _ = hV2.Write([]byte(allowedToolsCanonicalDigestV2Prefix))
	var lenBuf [8]byte

	seenRaw := make(map[string]struct{})
	ordered := make([]allowedToolDisplayEntry, 0)
	orderedIdx := make(map[string]int)
	elevatedList := make([]string, 0)
	seenElevated := make(map[string]struct{})

	totalRawCount := 0
	overflow := false
	legacyCompatible := true

	forEachRawAllowedToolToken(raw, func(rawToken string) {
		totalRawCount++
		if totalRawCount > maxAllowedToolsCount {
			overflow = true
			legacyCompatible = false
		}

		// Frame and hash every raw occurrence BEFORE display deduplication so
		// duplicate tokens past the cap and embedded NUL bytes never go
		// unhashed or collide with token boundaries.
		binary.BigEndian.PutUint64(lenBuf[:], uint64(len(rawToken)))
		_, _ = hV2.Write(lenBuf[:])
		_, _ = hV2.Write([]byte(rawToken))

		if _, dup := seenRaw[rawToken]; dup {
			return
		}
		if len(seenRaw) < maxTrackedUniqueTools {
			seenRaw[rawToken] = struct{}{}
		}

		if legacyCompatible {
			if !isLegacyDigestSafeToken(rawToken) {
				legacyCompatible = false
			} else {
				_, _ = hLegacy.Write([]byte(rawToken))
				_, _ = hLegacy.Write([]byte{0})
			}
		}

		tokenElevated := isElevatedAllowedTool(rawToken)
		display := formatAllowedToolDisplay(rawToken)

		if idx, exists := orderedIdx[display]; exists {
			if tokenElevated {
				ordered[idx].elevated = true
			}
		} else if len(ordered) < maxAllowedToolsCount {
			orderedIdx[display] = len(ordered)
			ordered = append(ordered, allowedToolDisplayEntry{
				text:     display,
				elevated: tokenElevated,
			})
		}

		if tokenElevated {
			if _, exists := seenElevated[display]; !exists && len(elevatedList) < maxAllowedToolsCount {
				seenElevated[display] = struct{}{}
				elevatedList = append(elevatedList, display)
			}
		}
	})

	if legacyCompatible {
		canonicalDigest = hex.EncodeToString(hLegacy.Sum(nil))
	} else {
		canonicalDigest = hex.EncodeToString(hV2.Sum(nil))
	}
	if totalRawCount == 0 {
		return []string{}, AllowedToolsStatusEmpty, nil, canonicalDigest
	}

	if !overflow {
		displayTools = make([]string, 0, len(ordered))
		for _, entry := range ordered {
			displayTools = append(displayTools, entry.text)
			if entry.elevated {
				elevated = append(elevated, entry.text)
			}
		}
		if len(elevated) > 0 {
			return displayTools, AllowedToolsStatusElevated, elevated, canonicalDigest
		}
		return displayTools, AllowedToolsStatusDeclared, nil, canonicalDigest
	}

	// Declarations past maxAllowedToolsCount always fail closed as elevated.
	// Reserve one display slot for the overflow marker and prioritize elevated
	// grants so trailing dangerous tools remain visible inside the card cap and
	// elevated stays a unique subset of displayTools.
	maxToolSlots := maxAllowedToolsCount - 1
	shownElevated := elevatedList
	if len(shownElevated) > maxToolSlots {
		shownElevated = shownElevated[:maxToolSlots]
	}
	shownElevatedSet := make(map[string]struct{}, len(shownElevated))
	for _, item := range shownElevated {
		shownElevatedSet[item] = struct{}{}
	}

	benignBudget := maxToolSlots - len(shownElevated)
	shownBenign := make([]string, 0, benignBudget)
	for _, entry := range ordered {
		if len(shownBenign) >= benignBudget {
			break
		}
		if entry.elevated {
			continue
		}
		if _, dup := shownElevatedSet[entry.text]; dup {
			continue
		}
		shownBenign = append(shownBenign, entry.text)
	}

	omittedCount := totalRawCount - (len(shownElevated) + len(shownBenign))
	overflowMarker := formatAllowedToolsOverflowMarker(omittedCount, totalRawCount)

	displayTools = make([]string, 0, 1+len(shownElevated)+len(shownBenign))
	elevated = make([]string, 0, 1+len(shownElevated))
	if _, exists := shownElevatedSet[overflowMarker]; !exists {
		displayTools = append(displayTools, overflowMarker)
		elevated = append(elevated, overflowMarker)
	}
	displayTools = append(displayTools, shownElevated...)
	elevated = append(elevated, shownElevated...)
	displayTools = append(displayTools, shownBenign...)

	return displayTools, AllowedToolsStatusElevated, elevated, canonicalDigest
}

// ClassifyAllowedTools distinguishes empty, scoped/declared, and elevated or
// unbounded tool grants for explicit owner security review.
func ClassifyAllowedTools(tools []string) (string, []string) {
	if len(tools) == 0 {
		return AllowedToolsStatusEmpty, nil
	}
	seenRaw := make(map[string]struct{})
	seenElevated := make(map[string]struct{})
	var elevated []string
	totalRaw := 0
	for _, tool := range tools {
		if strings.Trim(tool, " ") == "" {
			continue
		}
		totalRaw++
		if _, dup := seenRaw[tool]; dup {
			continue
		}
		if len(seenRaw) < maxTrackedUniqueTools {
			seenRaw[tool] = struct{}{}
		}
		if isElevatedAllowedTool(tool) {
			display := formatAllowedToolDisplay(tool)
			if _, dup := seenElevated[display]; !dup && len(elevated) < maxAllowedToolsCount {
				seenElevated[display] = struct{}{}
				elevated = append(elevated, display)
			}
		}
	}
	if totalRaw == 0 {
		return AllowedToolsStatusEmpty, nil
	}
	if totalRaw > maxAllowedToolsCount {
		maxToolSlots := maxAllowedToolsCount - 1
		if len(elevated) > maxToolSlots {
			elevated = elevated[:maxToolSlots]
		}
		omittedCount := totalRaw - maxToolSlots
		marker := formatAllowedToolsOverflowMarker(omittedCount, totalRaw)
		if !slices.Contains(elevated, marker) {
			elevated = append([]string{marker}, elevated...)
		}
		return AllowedToolsStatusElevated, elevated
	}
	if len(elevated) > 0 {
		return AllowedToolsStatusElevated, elevated
	}
	return AllowedToolsStatusDeclared, nil
}

func isValidAllowedToolBaseChar(b byte, first bool) bool {
	if (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') {
		return true
	}
	if first {
		return false
	}
	return b == '_' || b == '.' || b == ':' || b == '/' || b == '-'
}

func isValidAllowedToolBase(base string) bool {
	if base == "" {
		return false
	}
	for i := 0; i < len(base); i++ {
		if !isValidAllowedToolBaseChar(base[i], i == 0) {
			return false
		}
	}
	return true
}

func isElevatedAllowedToolBase(base string) bool {
	normalized := strings.ToLower(base)
	switch normalized {
	case "bash", "shell", "sh", "zsh", "cmd", "powershell", "terminal",
		"computer", "browser", "ui_exec", "run_command",
		"write", "edit", "multiedit", "notebookedit", "apply_patch",
		"webfetch", "websearch", "agent", "task":
		return true
	}
	return strings.HasPrefix(normalized, "mcp__computer") || strings.HasPrefix(normalized, "mcp__browser")
}

func isElevatedAllowedTool(tool string) bool {
	trimmed := strings.Trim(tool, " ")
	if trimmed == "" {
		return false
	}
	// Fail closed on oversized tokens so truncation can never downgrade an
	// expression whose trailing wildcard, scope, or syntax error was cut off.
	if utf8.RuneCountInString(trimmed) > maxAllowedToolRunes {
		return true
	}
	// Reject wildcards, globs, quotes, escapes, and shell separators fail-closed
	// so parser divergence across runtimes cannot hide elevated tools.
	if strings.ContainsAny(trimmed, "*?[]\"'`\\;|&$<>") {
		return true
	}
	openIdx := -1
	closeIdx := -1
	depth := 0
	for i := 0; i < len(trimmed); {
		r, width := utf8.DecodeRuneInString(trimmed[i:])
		if (r == utf8.RuneError && width == 1) || isSuspiciousAllowedToolRune(r) {
			return true
		}
		switch r {
		case '(':
			if depth > 0 || closeIdx >= 0 {
				return true
			}
			depth = 1
			openIdx = i
		case ')':
			if depth == 0 {
				return true
			}
			depth = 0
			closeIdx = i
		}
		i += width
	}
	if depth != 0 {
		return true
	}

	base := trimmed
	rawScope := ""
	if openIdx >= 0 {
		if openIdx == 0 || closeIdx != len(trimmed)-1 {
			return true
		}
		base = trimmed[:openIdx]
		rawScope = trimmed[openIdx+1 : closeIdx]
		if strings.TrimSpace(rawScope) == "" {
			return true
		}
	}
	if !isValidAllowedToolBase(base) {
		return true
	}
	if isElevatedAllowedToolBase(base) {
		return true
	}
	if colonIdx := strings.IndexByte(base, ':'); colonIdx >= 0 && isElevatedAllowedToolBase(base[:colonIdx]) {
		return true
	}
	// A parenthesized scope containing whitespace or commas can be split into
	// independent tokens by delimiter-only runtimes; fail closed if any inner
	// word names an elevated tool.
	if rawScope != "" && strings.ContainsAny(rawScope, " ,") {
		parts := strings.FieldsFunc(rawScope, func(r rune) bool {
			return r == ' ' || r == ','
		})
		for _, part := range parts {
			candidate := part
			if colonIdx := strings.IndexByte(candidate, ':'); colonIdx >= 0 {
				candidate = candidate[:colonIdx]
			}
			if isElevatedAllowedToolBase(candidate) {
				return true
			}
		}
	}
	return false
}

// ExtractFrontmatterSource inspects optional SKILL.md metadata/extra fields for
// a declared origin or repository reference.
func ExtractFrontmatterSource(matter PackageFrontmatter) string {
	for _, key := range []string{"source", "repository", "repo", "origin", "url"} {
		if matter.Metadata != nil {
			if value, ok := matter.Metadata[key].(string); ok && strings.TrimSpace(value) != "" {
				return value
			}
		}
	}
	if len(matter.FrontmatterExtra) > 0 {
		var extra map[string]any
		if json.Unmarshal(matter.FrontmatterExtra, &extra) == nil {
			for _, key := range []string{"source", "repository", "repo", "origin", "url"} {
				if value, ok := extra[key].(string); ok && strings.TrimSpace(value) != "" {
					return value
				}
			}
		}
	}
	return ""
}

// SanitizeSkillSource strips credentials, query tokens, and sensitive local
// paths from a Skill source label so confirmation cards remain safe to display.
func SanitizeSkillSource(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "local-folder"
	}
	// Drop query string and fragment when the source looks like a URL.
	if idx := strings.IndexAny(trimmed, "?#"); idx >= 0 && (strings.Contains(trimmed[:idx], "://") || strings.Contains(trimmed[:idx], "/")) {
		trimmed = trimmed[:idx]
	}
	text := sourceURLCredentialPattern.ReplaceAllString(trimmed, "$1")
	text = sourceBearerPattern.ReplaceAllString(text, "[redacted]")
	text = sourceTokenPattern.ReplaceAllString(text, "[redacted]")
	text = sourceUnixPathPattern.ReplaceAllString(text, "[local-path]")
	text = sourceWindowsPathPattern.ReplaceAllString(text, "[local-path]")

	var b strings.Builder
	b.Grow(len(text))
	pendingSpace := false
	for _, r := range text {
		if unicode.IsSpace(r) {
			if b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		if pendingSpace {
			b.WriteByte(' ')
			pendingSpace = false
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimSpace(b.String())
	if cleaned == "" {
		return "local-folder"
	}
	if utf8.RuneCountInString(cleaned) > maxSkillSourceRunes {
		runes := []rune(cleaned)
		cleaned = string(runes[:maxSkillSourceRunes-3]) + "..."
	}
	return cleaned
}

// ResolveSkillReviewAction determines whether a Skill confirmation represents
// an install from an external source or a publish of a local Skill.
func ResolveSkillReviewAction(headerAction, sanitizedSource string) string {
	switch strings.ToLower(strings.TrimSpace(headerAction)) {
	case ReviewActionInstall:
		return ReviewActionInstall
	case ReviewActionPublish:
		return ReviewActionPublish
	}
	lower := strings.ToLower(strings.TrimSpace(sanitizedSource))
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") ||
		strings.HasPrefix(lower, "github.com/") || strings.HasPrefix(lower, "gitlab.com/") ||
		strings.HasPrefix(lower, "git@") {
		return ReviewActionInstall
	}
	return ReviewActionPublish
}
